const asyncHandler = require('express-async-handler');
const fs = require('fs');
const path = require('path');
const db = require('../models');
const { Op } = require('sequelize');
const uuid4 = require('uuid4');
const moment = require('moment');
const { getBoardHistory, getPVStatusCheck, getWipBySerialNumber, updateBoardHistory, extractBoardMetadata } = require('../utils/api-call');
const { APP_SETTING_KEYS, DEFAULT_APP_SETTINGS, getAppSetting, setAppSetting } = require('../utils/appSettings');
const { lookupHoldSerial } = require('../utils/holdExcelSync');
const { recordKanbanTransaction, recordKanbanTransactionsBulk } = require('../utils/kanbanTransaction');
const { exactCaseInsensitiveWhere, getMonthlyUploadDir } = require('../utils/sqlSecurity');

const EMPTY_BIN_MATERIAL_SETTING_KEY = APP_SETTING_KEYS.EMPTY_BIN_MATERIAL;
const DEFAULT_EMPTY_BIN_MATERIAL = DEFAULT_APP_SETTINGS[EMPTY_BIN_MATERIAL_SETTING_KEY];

/**
 * Read the effective placeholder material from PostgreSQL `app_setting`,
 * falling back to DEFAULT_EMPTY_BIN_MATERIAL ('SFG613658').
 */
async function getEffectiveEmptyBinMaterial() {
    try {
        const setting = await getAppSetting(EMPTY_BIN_MATERIAL_SETTING_KEY);
        const configured = setting?.value ? String(setting.value).trim() : '';
        if (configured) {
            return {
                materialName: configured,
                updatedBy: setting.updated_by || null,
                updatedAt: setting.updated_at || null,
            };
        }
    } catch (_) { }

    return {
        materialName: DEFAULT_EMPTY_BIN_MATERIAL,
        updatedBy: null,
        updatedAt: null,
    };
}

/**
 * Resolve the placeholder material name required by Kardex Power Pick CEU
 * when generating a Quantity = 0 empty Handling Unit PUT order.
 */
async function resolveEmptyBinMaterialName(explicitMaterial) {
    const manual = typeof explicitMaterial === 'string' ? explicitMaterial.trim() : '';
    if (manual) return manual;

    const { materialName } = await getEffectiveEmptyBinMaterial();
    return materialName;
}

// ─────────────────────────────────────────────────────────────────────────────
// Helper: parse optional positive bin count limit (null/empty = unlimited)
// ─────────────────────────────────────────────────────────────────────────────
function parseMaxBinCount(rawValue) {
    if (rawValue === null || rawValue === undefined || String(rawValue).trim() === '') {
        return { ok: true, value: null };
    }
    const num = Number(rawValue);
    if (!Number.isInteger(num) || num < 1 || num > 1000000) {
        return {
            ok: false,
            error: 'Bin count limit must be a whole number of at least 1 (or leave empty for unlimited).',
        };
    }
    return { ok: true, value: num };
}

/**
 * Acquires a row-level lock on `bin_type` inside an active transaction when supported
 * so concurrent registrations cannot exceed `max_bin_count`.
 */
async function lockBinTypeRow(binType, transaction) {
    if (!binType || !db.bin_type || typeof db.bin_type.findByPk !== 'function') {
        return binType;
    }
    const options = transaction ? { transaction } : {};
    if (transaction?.LOCK?.UPDATE) {
        options.lock = transaction.LOCK.UPDATE;
    }
    return (await db.bin_type.findByPk(binType.id, options)) || binType;
}

/**
 * Verifies that creating or reassigning a bin to `binType` stays within `max_bin_count`.
 */
async function ensureBinTypeCapacity(binType, transaction) {
    const locked = await lockBinTypeRow(binType, transaction);
    if (!locked || locked.max_bin_count === null || locked.max_bin_count === undefined) {
        return { ok: true, binType: locked };
    }

    const currentCount = await db.handling_unit.count({
        where: { bin_type_id: locked.id },
        ...(transaction ? { transaction } : {}),
    });

    if (currentCount >= locked.max_bin_count) {
        return {
            ok: false,
            status: 409,
            body: {
                error: `Bin type creation limit reached for "${locked.name}" (${currentCount}/${locked.max_bin_count} bins registered).`,
                code: 'BIN_TYPE_LIMIT_REACHED',
                binTypeId: locked.id,
                binTypeName: locked.name,
                binName: locked.bin_name,
                currentCount,
                maxBinCount: locked.max_bin_count,
            },
        };
    }

    return { ok: true, binType: locked, currentCount };
}

/**
 * Runs work inside a Sequelize transaction when available (or runs inline in lightweight mocks).
 */
async function runInHuTransaction(work) {
    if (db.sequelize && typeof db.sequelize.transaction === 'function') {
        return db.sequelize.transaction((transaction) => work(transaction));
    }
    return work(undefined);
}

// ─────────────────────────────────────────────────────────────────────────────
// Helper: recalculate hu_status based on compartment states
// ─────────────────────────────────────────────────────────────────────────────
async function recalcHUStatus(huId, transaction) {
    const txOpt = transaction ? { transaction } : {};
    const compartments = await db.compartment.findAll({ where: { handling_unit_id: huId }, ...txOpt });
    if (!compartments || compartments.length === 0) {
        await db.handling_unit.update({ hu_status: 'EMPTY' }, { where: { id: huId }, ...txOpt });
        return 'EMPTY';
    }
    const allEmpty = compartments.every(c => c.status === 'EMPTY');
    const allOccupied = compartments.every(c => c.status === 'OCCUPIED');
    let newStatus = 'PARTIALLY_FILLED';
    if (allEmpty) newStatus = 'EMPTY';
    else if (allOccupied) newStatus = 'FULL';
    await db.handling_unit.update({ hu_status: newStatus }, { where: { id: huId }, ...txOpt });
    return newStatus;
}

// ─────────────────────────────────────────────────────────────────────────────
// Standard include config for HU queries
// ─────────────────────────────────────────────────────────────────────────────
function huIncludes() {
    return [
        { model: db.bin_type },
        { model: db.compartment, order: [['compartment_number', 'ASC']] }
    ];
}

// ─────────────────────────────────────────────────────────────────────────────
// POST /register
// ─────────────────────────────────────────────────────────────────────────────
exports.registerHU = asyncHandler(async (req, res) => {
    const { hu_id, bin_type_id, bin_name } = req.body;
    if (!hu_id || typeof hu_id !== 'string') {
        return res.status(400).json({ error: 'hu_id is required.' });
    }
    const cleanHuId = hu_id.trim().toUpperCase();

    // Validation 1: First 4 characters must be 'BIN-'
    if (!cleanHuId.startsWith('BIN-')) {
        return res.status(400).json({ error: "Bin ID must start with prefix 'BIN-' (e.g. BIN-00001)." });
    }

    // Validation 2: Total length must be exactly 9 characters
    if (cleanHuId.length !== 9) {
        return res.status(400).json({ error: `Bin ID must be exactly 9 characters long. You entered ${cleanHuId.length} characters (e.g. BIN-00001).` });
    }

    if (!/^BIN-[A-Z0-9_\-]+$/.test(cleanHuId)) {
        return res.status(400).json({ error: 'Invalid hu_id. Only alphanumeric characters, dashes, and underscores are allowed.' });
    }

    // Resolve bin specification (supporting both CON_BINC regular 30-slot and CON_BIND side vertical 30-slot)
    let binType = null;
    if (bin_type_id) {
        binType = await db.bin_type.findByPk(bin_type_id);
    }
    if (!binType && bin_name) {
        binType = await db.bin_type.findOne({ where: { bin_name } });
    }
    if (!binType && bin_name === 'CON_BIND') {
        binType = await db.bin_type.create({
            name: 'Type-D (30 Compartments - Vertical)',
            compartment_count: 30,
            bin_name: 'CON_BIND',
            description: 'Side bin vertical (30 Compartments)'
        });
    }
    if (!binType && (!bin_name || bin_name === 'CON_BINC')) {
        binType = await db.bin_type.findOne({ where: { bin_name: 'CON_BINC' } });
    }
    if (!binType) {
        binType = await db.bin_type.findOne({ where: { compartment_count: 30 } });
    }
    if (!binType) {
        // Auto-create standard 30-compartment profile if it doesn't exist yet
        binType = await db.bin_type.create({
            name: 'Type-C (30 Compartments)',
            compartment_count: 30,
            bin_name: 'CON_BINC',
            description: 'Standard 30-compartment bin'
        });
    }

    const effectiveBinTypeId = binType.id;

    const txOutcome = await runInHuTransaction(async (transaction) => {
        const txOpt = transaction ? { transaction } : {};
        const lockedBinType = await lockBinTypeRow(binType, transaction);
        const existing = await db.handling_unit.findOne({ where: { hu_id: cleanHuId }, ...txOpt });

        if (existing && existing.storage_status !== 'DRAFT') {
            return {
                status: 409,
                body: { error: 'Bin already registered and cannot be re-registered.' }
            };
        }

        let hu;
        if (existing && existing.storage_status === 'DRAFT') {
            const occupiedCompCount = await db.compartment.count({
                where: { handling_unit_id: existing.id, status: 'OCCUPIED' },
                ...txOpt
            });
            const activePutCount = await db.put.count({
                where: {
                    handling_unit_id: existing.id,
                    pick_status: { [Op.in]: ['AVAILABLE', 'HOLD'] }
                },
                ...txOpt
            });
            if (occupiedCompCount > 0 || activePutCount > 0) {
                return {
                    status: 409,
                    body: {
                        error: `Bin "${cleanHuId}" already contains ${occupiedCompCount || activePutCount} scanned part(s) and cannot be re-registered.`
                    }
                };
            }

            // Changing a DRAFT bin into a different bin type counts as +1 against the target type's limit
            if (existing.bin_type_id !== effectiveBinTypeId) {
                const cap = await ensureBinTypeCapacity(lockedBinType, transaction);
                if (!cap.ok) {
                    return { status: cap.status, body: cap.body };
                }
            }

            // Unlink only historical (e.g. PICKED) put records referencing these compartments before destroying
            const oldComps = await db.compartment.findAll({
                where: { handling_unit_id: existing.id },
                attributes: ['id'],
                ...txOpt
            });
            const oldCompIds = oldComps.map(c => c.id);
            if (oldCompIds.length > 0) {
                await db.put.update(
                    { compartment_id: null },
                    { where: { compartment_id: { [Op.in]: oldCompIds } }, ...txOpt }
                ).catch(() => { });
            }

            // Delete old compartments and re-register
            await db.compartment.destroy({ where: { handling_unit_id: existing.id }, ...txOpt });
            await existing.update({
                bin_type_id: effectiveBinTypeId,
                hu_status: 'EMPTY',
                storage_status: 'DRAFT',
                last_transaction: null,
                transaction_status: null,
                registered_by: req.user?.user_id || 'SYSTEM'
            }, txOpt);
            hu = existing;
        } else {
            const cap = await ensureBinTypeCapacity(lockedBinType, transaction);
            if (!cap.ok) {
                return { status: cap.status, body: cap.body };
            }

            hu = await db.handling_unit.create({
                hu_id: cleanHuId,
                bin_type_id: effectiveBinTypeId,
                hu_status: 'EMPTY',
                storage_status: 'DRAFT',
                registered_by: req.user?.user_id || 'SYSTEM'
            }, txOpt);
        }

        const compartmentRows = [];
        for (let i = 1; i <= lockedBinType.compartment_count; i++) {
            compartmentRows.push({ handling_unit_id: hu.id, compartment_number: i, status: 'EMPTY' });
        }
        await db.compartment.bulkCreate(compartmentRows, txOpt);

        return { status: 201, huId: hu.id };
    });

    if (txOutcome.status !== 201) {
        return res.status(txOutcome.status).json(txOutcome.body);
    }

    const result = await db.handling_unit.findByPk(txOutcome.huId, { include: huIncludes() });
    return res.status(201).json(result);
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /:huId/layout
// ─────────────────────────────────────────────────────────────────────────────
exports.getLayout = asyncHandler(async (req, res) => {
    const { huId } = req.params;
    const hu = await db.handling_unit.findOne({
        where: { hu_id: huId },
        include: [
            { model: db.bin_type },
            {
                model: db.compartment,
                include: [{ model: db.put, required: false }]
            }
        ],
        order: [[db.compartment, 'compartment_number', 'ASC']]
    });
    if (!hu) return res.status(404).json({ error: 'Handling unit not found.' });
    return res.status(200).json(hu);
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /draft
// ─────────────────────────────────────────────────────────────────────────────
exports.getDraftHUs = asyncHandler(async (req, res) => {
    const data = await db.handling_unit.findAll({
        where: { storage_status: { [Op.in]: ['DRAFT', 'OUTSIDE_KARDEX'] } },
        include: huIncludes()
    });
    return res.status(200).json(data);
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /in-kardex
// ─────────────────────────────────────────────────────────────────────────────
exports.getInKardexHUs = asyncHandler(async (req, res) => {
    const data = await db.handling_unit.findAll({
        where: { storage_status: 'IN_KARDEX' },
        include: huIncludes()
    });
    return res.status(200).json(data);
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /empty
// ─────────────────────────────────────────────────────────────────────────────
exports.getEmptyHUs = asyncHandler(async (req, res) => {
    const data = await db.handling_unit.findAll({
        where: { hu_status: 'EMPTY', storage_status: 'IN_KARDEX' },
        include: huIncludes()
    });
    return res.status(200).json(data);
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /partial
// ─────────────────────────────────────────────────────────────────────────────
exports.getPartialHUs = asyncHandler(async (req, res) => {
    const data = await db.handling_unit.findAll({
        where: { hu_status: 'PARTIALLY_FILLED', storage_status: 'IN_KARDEX' },
        include: huIncludes()
    });
    return res.status(200).json(data);
});

const HU_LOCATION_DUMP_SETTING_KEY = 'LAST_HU_LOCATION_DUMP';

// ─────────────────────────────────────────────────────────────────────────────
// Helper: parse VLM machine name & Location from Excel dump values
// Examples:
//   "B1600_K09-035-3B-" -> { location_code: "B1600_K09-035-3B-", vlm_name: "K09" }
//   "Not applicable"    -> { location_code: null, vlm_name: null }
// ─────────────────────────────────────────────────────────────────────────────
function extractVlmAndLocation(rawLocation, rawVlm) {
    const locTrimmed = String(rawLocation ?? '').trim();
    const isNaLoc = !locTrimmed || /^(not\s*applicable|n\/?a|none|-)$/i.test(locTrimmed);
    const location_code = isNaLoc ? null : locTrimmed;

    const vlmTrimmed = String(rawVlm ?? '').trim().toUpperCase();
    const isNaVlm = !vlmTrimmed || /^(NOT\s*APPLICABLE|N\/?A|NONE|-)$/i.test(vlmTrimmed);
    let vlm_name = isNaVlm ? null : vlmTrimmed;

    if (!vlm_name && location_code) {
        const underscoreIdx = location_code.indexOf('_');
        if (underscoreIdx >= 0 && underscoreIdx < location_code.length - 1) {
            const afterWarehouse = location_code.slice(underscoreIdx + 1);
            const dashIdx = afterWarehouse.indexOf('-');
            const candidate = (dashIdx >= 0 ? afterWarehouse.slice(0, dashIdx) : afterWarehouse).trim().toUpperCase();
            if (candidate) vlm_name = candidate;
        }
        if (!vlm_name) {
            const match = location_code.match(/(?:^|[_-])([A-Z]+\d+)(?:-|_|$)/i);
            if (match && match[1]) {
                vlm_name = match[1].toUpperCase();
            }
        }
        if (!vlm_name) {
            const firstSeg = location_code.split('-')[0].trim().toUpperCase();
            if (firstSeg && /^[A-Z0-9]+$/.test(firstSeg)) {
                vlm_name = firstSeg;
            }
        }
    }

    return { location_code, vlm_name };
}

// ─────────────────────────────────────────────────────────────────────────────
// POST /dump-locations
// Matches dumped Excel Handling Unit bin IDs against existing registered bins
// and updates their VLM machine name and Location code.
// ─────────────────────────────────────────────────────────────────────────────
exports.dumpLocations = asyncHandler(async (req, res) => {
    const { rows, fileName } = req.body || {};

    if (!Array.isArray(rows) || rows.length === 0) {
        return res.status(400).json({ error: 'Excel rows are required. Please upload a valid Handling Unit Excel file.' });
    }
    if (rows.length > 50000) {
        return res.status(400).json({ error: 'Excel file exceeds maximum 50,000 rows per upload.' });
    }

    // Deduplicate rows by normalized HU ID:
    // 1. Prefer rows with a real VLM/Location over "Not applicable"
    // 2. Break ties by higher #Contents / Total quantity
    const dedupedMap = new Map();
    let validRowsCount = 0;

    for (const rawRow of rows) {
        if (!rawRow || typeof rawRow !== 'object') continue;
        const huId = String(rawRow.hu_id ?? rawRow['Handling Unit'] ?? '').trim().toUpperCase();
        if (!huId) continue;

        validRowsCount += 1;
        const { location_code, vlm_name } = extractVlmAndLocation(
            rawRow.location_code ?? rawRow.Location,
            rawRow.vlm_name ?? rawRow.VLM
        );
        const contentsCount = Number(rawRow.contents_count ?? rawRow['#Contents'] ?? rawRow['Total quantity'] ?? 0) || 0;
        const hasLocation = Boolean(vlm_name || location_code);

        const existing = dedupedMap.get(huId);
        if (!existing) {
            dedupedMap.set(huId, { hu_id: huId, location_code, vlm_name, contents_count: contentsCount, hasLocation });
        } else if (hasLocation && !existing.hasLocation) {
            dedupedMap.set(huId, { hu_id: huId, location_code, vlm_name, contents_count: contentsCount, hasLocation });
        } else if (hasLocation === existing.hasLocation && contentsCount > existing.contents_count) {
            dedupedMap.set(huId, { hu_id: huId, location_code, vlm_name, contents_count: contentsCount, hasLocation });
        }
    }

    if (dedupedMap.size === 0) {
        return res.status(400).json({ error: 'No valid Handling Unit / Bin ID rows found in the uploaded Excel file.' });
    }

    const existingHus = await db.handling_unit.findAll({
        attributes: ['id', 'hu_id'],
        raw: true
    });

    const dbHuMap = new Map();
    for (const h of existingHus) {
        if (h.hu_id) {
            dbHuMap.set(String(h.hu_id).trim().toUpperCase(), h.id);
        }
    }

    const matchedUpdates = [];
    const unmatchedIds = [];
    const vlmCountMap = new Map();
    let locatedCount = 0;
    let notApplicableCount = 0;

    for (const entry of dedupedMap.values()) {
        const dbId = dbHuMap.get(entry.hu_id);
        if (!dbId) {
            unmatchedIds.push(entry.hu_id);
            continue;
        }
        matchedUpdates.push({
            id: dbId,
            hu_id: entry.hu_id,
            vlm_name: entry.vlm_name,
            location_code: entry.location_code
        });
        if (entry.vlm_name || entry.location_code) {
            locatedCount += 1;
            const vlmKey = entry.vlm_name || 'UNKNOWN';
            vlmCountMap.set(vlmKey, (vlmCountMap.get(vlmKey) || 0) + 1);
        } else {
            notApplicableCount += 1;
        }
    }

    const now = new Date();
    const updatedBy = req.user?.user_id || req.user?.first_name || 'SYSTEM';
    const isPostgres = db.sequelize.getDialect() === 'postgres';

    if (matchedUpdates.length > 0) {
        await db.sequelize.transaction(async (transaction) => {
            if (isPostgres) {
                const CHUNK_SIZE = 1000;
                for (let i = 0; i < matchedUpdates.length; i += CHUNK_SIZE) {
                    const chunk = matchedUpdates.slice(i, i + CHUNK_SIZE);
                    const binds = [now, updatedBy];
                    const valuePlaceholders = chunk.map((row) => {
                        const idIdx = binds.push(row.id);
                        const vlmIdx = binds.push(row.vlm_name);
                        const locIdx = binds.push(row.location_code);
                        return `($${idIdx}::integer, $${vlmIdx}::text, $${locIdx}::text)`;
                    });
                    const sql = `
                        UPDATE "handling_unit" AS hu
                        SET
                            "vlm_name" = v.vlm_name,
                            "location_code" = v.location_code,
                            "location_updated_at" = $1,
                            "location_updated_by" = $2
                        FROM (VALUES ${valuePlaceholders.join(', ')}) AS v(id, vlm_name, location_code)
                        WHERE hu.id = v.id
                    `;
                    await db.sequelize.query(sql, { bind: binds, transaction });
                }
            } else {
                for (const row of matchedUpdates) {
                    await db.handling_unit.update(
                        {
                            vlm_name: row.vlm_name,
                            location_code: row.location_code,
                            location_updated_at: now,
                            location_updated_by: updatedBy
                        },
                        { where: { id: row.id }, transaction }
                    );
                }
            }
        });
    }

    const vlmBreakdown = Array.from(vlmCountMap.entries())
        .map(([vlm, count]) => ({ vlm, count }))
        .sort((a, b) => a.vlm.localeCompare(b.vlm, undefined, { numeric: true }));

    const summaryMeta = {
        fileName: String(fileName || 'Excel Dump').slice(0, 200),
        dumpedAt: now.toISOString(),
        dumpedBy: updatedBy,
        totalRowsInFile: validRowsCount,
        uniqueBinsInFile: dedupedMap.size,
        matchedCount: matchedUpdates.length,
        locatedCount,
        notApplicableCount,
        unmatchedCount: unmatchedIds.length,
        vlmBreakdown
    };

    try {
        if (db.app_setting) {
            const existingSetting = await db.app_setting.findOne({ where: { key: HU_LOCATION_DUMP_SETTING_KEY } });
            const serialized = JSON.stringify(summaryMeta);
            if (existingSetting) {
                await existingSetting.update({ value: serialized, updated_by: updatedBy });
            } else {
                await db.app_setting.create({
                    key: HU_LOCATION_DUMP_SETTING_KEY,
                    value: serialized,
                    updated_by: updatedBy
                });
            }
        }
    } catch (settingErr) {
        console.warn('Could not persist LAST_HU_LOCATION_DUMP summary:', settingErr.message);
    }

    return res.status(200).json({
        message: matchedUpdates.length > 0
            ? `Matched ${matchedUpdates.length} bin(s): ${locatedCount} assigned VLM locations${notApplicableCount > 0 ? `, ${notApplicableCount} marked Not applicable` : ''}.`
            : `No matching bins found in system out of ${dedupedMap.size} unique bin(s) in Excel.`,
        ...summaryMeta,
        unmatchedSample: unmatchedIds.slice(0, 25)
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /dump-summary
// Returns live VLM location sync counts across registered bins & last dump info
// ─────────────────────────────────────────────────────────────────────────────
exports.getDumpSummary = asyncHandler(async (req, res) => {
    const [totalBins, locatedBins, vlmRows, lastSetting] = await Promise.all([
        db.handling_unit.count().catch(() => 0),
        db.handling_unit.count({ where: { vlm_name: { [Op.ne]: null } } }).catch(() => 0),
        db.handling_unit.findAll({
            attributes: [
                'vlm_name',
                [db.sequelize.fn('COUNT', db.sequelize.col('id')), 'count']
            ],
            where: { vlm_name: { [Op.ne]: null } },
            group: ['vlm_name'],
            raw: true
        }).catch(() => []),
        db.app_setting
            ? db.app_setting.findOne({ where: { key: HU_LOCATION_DUMP_SETTING_KEY } }).catch(() => null)
            : Promise.resolve(null)
    ]);

    let lastDump = null;
    if (lastSetting?.value) {
        try {
            lastDump = JSON.parse(lastSetting.value);
        } catch (_) {
            lastDump = null;
        }
    }

    const vlmCounts = vlmRows
        .filter((r) => r.vlm_name)
        .map((r) => ({ vlm: r.vlm_name, count: parseInt(r.count, 10) || 0 }))
        .sort((a, b) => a.vlm.localeCompare(b.vlm, undefined, { numeric: true }));

    return res.status(200).json({
        totalBins,
        locatedBins,
        unlocatedBins: Math.max(0, totalBins - locatedBins),
        vlmCounts,
        lastDump
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /empty-bin-material
// Returns configured empty-bin placeholder material stored in app_setting
// ─────────────────────────────────────────────────────────────────────────────
exports.getEmptyBinMaterial = asyncHandler(async (req, res) => {
    const { materialName, updatedBy, updatedAt } = await getEffectiveEmptyBinMaterial();
    return res.status(200).json({
        materialName,
        defaultMaterial: DEFAULT_EMPTY_BIN_MATERIAL,
        updatedBy,
        updatedAt,
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// PUT /empty-bin-material  (ADMIN ONLY)
// Updates the empty-bin placeholder material stored in app_setting
// ─────────────────────────────────────────────────────────────────────────────
exports.updateEmptyBinMaterial = asyncHandler(async (req, res) => {
    if (req.user?.role !== 'ADMIN') {
        return res.status(403).json({ error: 'Only Admin can change Empty Bin Material.' });
    }

    const materialName = String(req.body?.materialName ?? '').trim();
    if (!materialName) {
        return res.status(400).json({ error: 'Material name is required.' });
    }
    if (materialName.length > 64) {
        return res.status(400).json({ error: 'Material name must be 64 characters or fewer.' });
    }
    if (/[|\r\n]/.test(materialName)) {
        return res.status(400).json({ error: 'Material name cannot contain "|" or line breaks.' });
    }

    const updatedBy = req.user?.user_id || req.user?.first_name || 'ADMIN';
    const savedRow = await setAppSetting(EMPTY_BIN_MATERIAL_SETTING_KEY, materialName, updatedBy);

    return res.status(200).json({
        materialName,
        defaultMaterial: DEFAULT_EMPTY_BIN_MATERIAL,
        updatedBy: savedRow.updated_by || updatedBy,
        updatedAt: savedRow.updated_at || new Date().toISOString(),
        message: `Empty bin placeholder material updated to ${materialName}.`,
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /list  (paginated)
// ─────────────────────────────────────────────────────────────────────────────
exports.getAllHUs = asyncHandler(async (req, res) => {
    const { page = 1, size = 20, search = '', hu_status, storage_status, vlm_name, has_hold } = req.body;
    const where = {};
    if (hu_status) {
        if (Array.isArray(hu_status)) where.hu_status = { [Op.in]: hu_status };
        else where.hu_status = hu_status;
    }
    if (storage_status) {
        if (Array.isArray(storage_status)) where.storage_status = { [Op.in]: storage_status };
        else where.storage_status = storage_status;
    }
    if (vlm_name && vlm_name !== 'ALL') {
        if (vlm_name === '__UNASSIGNED__') {
            where.vlm_name = { [Op.is]: null };
        } else {
            where.vlm_name = String(vlm_name).trim().toUpperCase();
        }
    }
    if (has_hold === true || has_hold === 'true') {
        const holdHuRows = await db.put.findAll({
            attributes: [[db.sequelize.fn('DISTINCT', db.sequelize.col('handling_unit_id')), 'handling_unit_id']],
            where: {
                pick_status: 'HOLD',
                pick_id: null,
                handling_unit_id: { [Op.ne]: null }
            },
            raw: true
        });
        const holdHuIds = holdHuRows.map((r) => r.handling_unit_id).filter(Boolean);
        if (holdHuIds.length === 0) {
            return res.status(200).json({
                data: [],
                totalItems: 0,
                totalPages: 1,
                page: parseInt(page, 10),
                vlmCounts: [],
                stats: {
                    total: await db.handling_unit.count().catch(() => 0),
                    inKardex: await db.handling_unit.count({ where: { storage_status: 'IN_KARDEX' } }).catch(() => 0),
                    draft: await db.handling_unit.count({ where: { storage_status: 'DRAFT' } }).catch(() => 0),
                    outsideKardex: await db.handling_unit.count({ where: { storage_status: 'OUTSIDE_KARDEX' } }).catch(() => 0),
                    empty: await db.handling_unit.count({ where: { hu_status: 'EMPTY' } }).catch(() => 0),
                    partial: await db.handling_unit.count({ where: { hu_status: 'PARTIALLY_FILLED' } }).catch(() => 0),
                    full: await db.handling_unit.count({ where: { hu_status: 'FULL' } }).catch(() => 0),
                    holdUnits: 0,
                    holdBins: 0,
                }
            });
        }
        where.id = { [Op.in]: holdHuIds };
    }
    if (search && search.trim()) {
        const likeOp = Op.iLike || Op.like;
        const term = `%${search.trim()}%`;
        where[Op.or] = [
            { hu_id: { [likeOp]: term } },
            { vlm_name: { [likeOp]: term } },
            { location_code: { [likeOp]: term } }
        ];
    }

    const offset = (page - 1) * size;
    const limit = parseInt(size, 10);

    const [{ rows, count }, inKardexCount, draftCount, outsideKardexCount, emptyCount, partialCount, fullCount, totalAll, vlmRows, holdUnitCount, holdBinRows] = await Promise.all([
        db.handling_unit.findAndCountAll({
            where,
            include: huIncludes(),
            order: [['id', 'DESC']],
            limit,
            offset,
            distinct: true
        }),
        db.handling_unit.count({ where: { storage_status: 'IN_KARDEX' } }).catch(() => 0),
        db.handling_unit.count({ where: { storage_status: 'DRAFT' } }).catch(() => 0),
        db.handling_unit.count({ where: { storage_status: 'OUTSIDE_KARDEX' } }).catch(() => 0),
        db.handling_unit.count({ where: { hu_status: 'EMPTY' } }).catch(() => 0),
        db.handling_unit.count({ where: { hu_status: 'PARTIALLY_FILLED' } }).catch(() => 0),
        db.handling_unit.count({ where: { hu_status: 'FULL' } }).catch(() => 0),
        db.handling_unit.count().catch(() => 0),
        db.handling_unit.findAll({
            attributes: [
                'vlm_name',
                [db.sequelize.fn('COUNT', db.sequelize.col('id')), 'count']
            ],
            where: { vlm_name: { [Op.ne]: null } },
            group: ['vlm_name'],
            raw: true
        }).catch(() => []),
        db.put.count({ where: { pick_status: 'HOLD', pick_id: null, handling_unit_id: { [Op.ne]: null } } }).catch(() => 0),
        db.put.findAll({
            attributes: [[db.sequelize.fn('DISTINCT', db.sequelize.col('handling_unit_id')), 'handling_unit_id']],
            where: { pick_status: 'HOLD', pick_id: null, handling_unit_id: { [Op.ne]: null } },
            raw: true
        }).catch(() => [])
    ]);

    const pageHuIds = rows.map((r) => r.id).filter(Boolean);
    const holdByHuId = new Map();
    if (pageHuIds.length > 0) {
        const holdPuts = await db.put.findAll({
            attributes: ['handling_unit_id', 'serial_number', 'model_number', 'hold_reason', 'hold_source', 'hold_type'],
            where: {
                handling_unit_id: { [Op.in]: pageHuIds },
                pick_status: 'HOLD',
                pick_id: null
            },
            include: [{ model: db.compartment, attributes: ['compartment_number'], required: false }],
            order: [['id', 'ASC']],
            raw: true,
            nest: true
        }).catch(() => []);

        for (const hp of holdPuts) {
            if (!holdByHuId.has(hp.handling_unit_id)) {
                holdByHuId.set(hp.handling_unit_id, []);
            }
            holdByHuId.get(hp.handling_unit_id).push({
                serial_number: hp.serial_number,
                model_number: hp.model_number || null,
                compartment_number: hp.compartment?.compartment_number ?? null,
                hold_reason: hp.hold_reason || null,
                hold_source: hp.hold_source || null,
                hold_type: hp.hold_type || null,
            });
        }
    }

    const enrichedRows = rows.map((hu) => {
        const plain = typeof hu.get === 'function' ? hu.get({ plain: true }) : hu;
        const holdSerials = holdByHuId.get(plain.id) || [];
        return {
            ...plain,
            holdCount: holdSerials.length,
            holdSerials,
        };
    });

    const vlmCounts = vlmRows
        .filter((r) => r.vlm_name)
        .map((r) => ({ vlm: r.vlm_name, count: parseInt(r.count, 10) || 0 }))
        .sort((a, b) => a.vlm.localeCompare(b.vlm, undefined, { numeric: true }));

    return res.status(200).json({
        data: enrichedRows,
        totalItems: count,
        totalPages: Math.ceil(count / size),
        page: parseInt(page, 10),
        vlmCounts,
        stats: {
            total: totalAll,
            inKardex: inKardexCount,
            draft: draftCount,
            outsideKardex: outsideKardexCount,
            empty: emptyCount,
            partial: partialCount,
            full: fullCount,
            holdUnits: holdUnitCount,
            holdBins: holdBinRows.length
        }
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// DELETE /:huId/compartment/:num/clear
// ─────────────────────────────────────────────────────────────────────────────
exports.clearCompartment = asyncHandler(async (req, res) => {
    const { huId, num } = req.params;
    const hu = await db.handling_unit.findOne({ where: { hu_id: huId } });
    if (!hu) return res.status(404).json({ error: 'Handling unit not found.' });

    const compartment = await db.compartment.findOne({
        where: { handling_unit_id: hu.id, compartment_number: parseInt(num, 10) }
    });
    if (!compartment) return res.status(404).json({ error: 'Compartment not found.' });
    if (compartment.status === 'EMPTY') return res.status(400).json({ error: 'Compartment is already empty.' });

    // Collect linked put IDs first, unlink logs, then delete the put records by ID
    const linkedPuts = await db.put.findAll({
        where: { compartment_id: compartment.id },
        attributes: ['id']
    });
    const linkedPutIds = linkedPuts.map(p => p.id);
    if (linkedPutIds.length > 0) {
        await db.log.update({ put_id: null }, { where: { put_id: { [Op.in]: linkedPutIds } } }).catch(() => { });
        await db.put.destroy({ where: { id: { [Op.in]: linkedPutIds } } }).catch(() => { });
    }

    await compartment.update({
        status: 'EMPTY',
        serial_number: null,
        material_name: null,
        allocated_at: null,
        allocated_by: null
    });

    const newHuStatus = await recalcHUStatus(hu.id);
    if (newHuStatus === 'EMPTY') {
        await hu.update({ storage_status: 'DRAFT' });
    }

    return res.status(200).json(compartment);
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /:huId/scan/:compartmentNumber/:serialNumber  (SSE via browser EventSource)
// ─────────────────────────────────────────────────────────────────────────────
exports.scanCompartmentGet = asyncHandler(async (req, res) => {
    const { huId, compartmentNumber, serialNumber: serialNumberParam } = req.params;
    req.body = { compartment_number: compartmentNumber, serial_number: decodeURIComponent(serialNumberParam) };
    return exports.scanCompartment(req, res);
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /:huId/scan  (SSE)
// ─────────────────────────────────────────────────────────────────────────────
exports.scanCompartment = asyncHandler(async (req, res) => {
    const { huId } = req.params;
    const { compartment_number, serial_number } = req.body;
    const process_id = uuid4();
    const parsedSlot = compartment_number != null && String(compartment_number).trim() !== ''
        ? parseInt(compartment_number, 10)
        : null;
    const resolvedSlotFallback = Number.isInteger(parsedSlot) ? parsedSlot : null;
    let hu = null;
    let compartment = null;

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();

    const logScanEvent = async (payload) => {
        try {
            if (payload.status === 'FAILED' || (payload.activity === 'COMPLETE' && payload.status === 'SUCCESS')) {
                await db.log.create({
                    entity_number: payload.entity_number || serial_number || 'UNKNOWN',
                    activity: payload.activity || 'SCAN',
                    status: payload.status,
                    message: typeof payload.message === 'string' ? payload.message.slice(0, 250) : (payload.activity || ''),
                    logged_by: req.user?.user_id || req.user?.id || 'SYSTEM',
                    log_date_time: new Date(),
                    process_id,
                    log_type: 'PUT_PROCESS',
                    hu_id: hu?.hu_id || (huId ? String(huId).trim() : null),
                    compartment_number: compartment?.compartment_number ?? resolvedSlotFallback,
                });
            }
        } catch (_) { }
    };

    const sendEvent = (payload) => {
        if (!res.writableEnded && !res.destroyed) {
            try {
                res.write('data: ' + JSON.stringify({ process_id, ...payload }) + '\n\n');
                if (typeof res.flush === 'function') res.flush();
            } catch (_) { }
        }
        logScanEvent(payload);
    };

    try {
        // ── 1. Validate inputs ────────────────────────────────────────────
        if (!compartment_number || !serial_number) {
            sendEvent({ activity: 'VALIDATE', status: 'FAILED', message: 'compartment_number and serial_number are required.' });
            return res.end();
        }
        const serialNumber = serial_number.trim();
        const startTime = moment().format('MM/DD/YYYY hh:mm:ss A');

        // ── 2. Find HU and compartment ────────────────────────────────────
        hu = await db.handling_unit.findOne({ where: { hu_id: huId } });
        if (!hu) {
            sendEvent({ activity: 'VALIDATE', status: 'FAILED', message: 'Handling unit not found.' });
            return res.end();
        }

        compartment = await db.compartment.findOne({
            where: { handling_unit_id: hu.id, compartment_number: parseInt(compartment_number, 10) }
        });
        if (!compartment) {
            sendEvent({ activity: 'VALIDATE', status: 'FAILED', message: 'Compartment not found.' });
            return res.end();
        }
        if (compartment.status === 'OCCUPIED') {
            sendEvent({ activity: 'VALIDATE', status: 'FAILED', message: 'Compartment is already occupied.' });
            return res.end();
        }

        // ── 3. Check serial not already in another compartment ────────────
        const existingCompartment = await db.compartment.findOne({
            where: {
                [Op.and]: [
                    exactCaseInsensitiveWhere(db.sequelize, 'serial_number', serialNumber),
                    { status: 'OCCUPIED' },
                ],
            }
        });
        if (existingCompartment) {
            sendEvent({ activity: 'VALIDATE', status: 'FAILED', message: `Serial number is already allocated to compartment #${existingCompartment.compartment_number}.` });
            return res.end();
        }

        const existingPut = await db.put.findOne({
            where: exactCaseInsensitiveWhere(db.sequelize, 'serial_number', serialNumber),
            order: [['id', 'DESC']]
        });
        if (existingPut && existingPut.pick_status === 'AVAILABLE') {
            sendEvent({ activity: 'CHECK_STATUS', status: 'FAILED', message: 'Serial number is already available in Kardex storage.' });
            return res.end();
        }

        // ── 4. FETCH_DETAILS – Board History ──────────────────────────────
        sendEvent({ entity_number: serialNumber, activity: 'FETCH_DETAILS', status: 'IN_PROGRESS', message: 'Fetching board details & checking status...', completed: false });

        const boardHistoryResponse = await getBoardHistory(serialNumber);
        if (boardHistoryResponse?.isError) {
            sendEvent({ entity_number: serialNumber, activity: 'FETCH_DETAILS', status: 'FAILED', message: `Board History Api Failed. ${boardHistoryResponse?.error?.message ? `(${boardHistoryResponse?.error?.message})` : ''}` });
            return res.end();
        }

        const historyData = Array.isArray(boardHistoryResponse?.data) ? boardHistoryResponse.data : [];
        if (historyData.length === 0) {
            sendEvent({ entity_number: serialNumber, activity: 'FETCH_DETAILS', status: 'FAILED', message: `No board history records found in MES for serial ${serialNumber}.` });
            return res.end();
        }

        const isKanbanIn = historyData.some(part =>
            ['KANBAN-IN', 'KANBAN_IN'].some(step => part.Test_Process?.toUpperCase()?.trim()?.includes(step))
        );
        const isKanbanOut = historyData.some(part =>
            ['KANBAN-OUT', 'KANBAN_OUT'].some(step => part.Test_Process?.toUpperCase()?.trim()?.includes(step))
        );

        if (isKanbanIn && !isKanbanOut) {
            sendEvent({ entity_number: serialNumber, activity: 'FETCH_DETAILS', status: 'FAILED', message: 'Only Kanban IN found, hence not allowed.' });
            return res.end();
        }

        let testProcess = process.env.KanbanInProcessStep || 'KANBAN-IN';
        if (isKanbanIn && isKanbanOut) {
            testProcess = process.env.KanbanRtnProcessStep || 'KANBAN-RTN';

            const cooldownHours = parseFloat(process.env.KANBAN_RETURN_COOLDOWN_HOURS || '24');
            const isOverride = (req.body?.override_cooldown === true || req.query?.override_cooldown === 'true') && req.user?.role === 'ADMIN';

            if (cooldownHours > 0 && !isOverride) {
                // Find latest KANBAN-OUT in MES board history
                const kanbanOutSteps = historyData.filter(part =>
                    ['KANBAN-OUT', 'KANBAN_OUT'].some(step => part.Test_Process?.toUpperCase()?.trim()?.includes(step))
                );

                let lastOutTime = null;
                if (kanbanOutSteps.length > 0) {
                    kanbanOutSteps.sort((a, b) => {
                        const dateB = moment(b.EndDateTime || b.StartDateTime).valueOf() || 0;
                        const dateA = moment(a.EndDateTime || a.StartDateTime).valueOf() || 0;
                        return dateB - dateA;
                    });
                    const rawTime = kanbanOutSteps[0].EndDateTime || kanbanOutSteps[0].StartDateTime;
                    if (rawTime && moment(rawTime).isValid()) {
                        lastOutTime = moment(rawTime);
                    }
                }

                // Fallback to local DB if no timestamp found in MES data
                if (!lastOutTime || !lastOutTime.isValid()) {
                    const lastPickedPut = await db.put.findOne({
                        where: {
                            [Op.and]: [
                                exactCaseInsensitiveWhere(db.sequelize, 'serial_number', serialNumber),
                                { pick_status: 'PICKED' },
                            ],
                        },
                        order: [['updatedAt', 'DESC']]
                    });
                    if (lastPickedPut && lastPickedPut.updatedAt && moment(lastPickedPut.updatedAt).isValid()) {
                        lastOutTime = moment(lastPickedPut.updatedAt);
                    }
                }

                if (lastOutTime && lastOutTime.isValid()) {
                    const now = moment();
                    const diffHours = now.diff(lastOutTime, 'hours', true);

                    if (diffHours < cooldownHours) {
                        const remainingMs = (cooldownHours * 3600 * 1000) - now.diff(lastOutTime);
                        const remHours = Math.floor(remainingMs / (3600 * 1000));
                        const remMins = Math.ceil((remainingMs % (3600 * 1000)) / (60 * 1000));
                        const eligibleTime = lastOutTime.clone().add(cooldownHours, 'hours');

                        sendEvent({
                            entity_number: serialNumber,
                            activity: 'FETCH_DETAILS',
                            status: 'FAILED',
                            message: `Return not allowed yet: Kanban-Out occurred at ${lastOutTime.format('YYYY-MM-DD hh:mm A')}. Requires ${cooldownHours}h cooldown (${remHours}h ${remMins}m remaining, allowed after ${eligibleTime.format('YYYY-MM-DD hh:mm A')}).`
                        });
                        return res.end();
                    }
                }
            }
        }

        const birthProcess = historyData.find(
            prt => prt?.Test_Process?.toUpperCase()?.trim() === 'BIRTH / BIRTH' || prt?.Test_Process?.toUpperCase()?.trim() === 'MTL_ASSEMBLY & LINKING / MTL_ASSEMBLY & LINKING'
        );
        if (!birthProcess) {
            sendEvent({ entity_number: serialNumber, activity: 'FETCH_DETAILS', status: 'FAILED', message: 'Birth Process not found in Board history response.' });
            return res.end();
        }

        const partBirth = new Date(birthProcess?.StartDateTime);
        let dtToChk = new Date();
        dtToChk.setFullYear(dtToChk.getFullYear() - 2);
        if (!partBirth || partBirth < dtToChk) {
            sendEvent({ entity_number: serialNumber, activity: 'FETCH_DETAILS', status: 'FAILED', message: 'Birth Time of serial number is 2 years old.' });
            return res.end();
        }

        sendEvent({ entity_number: serialNumber, activity: 'FETCH_DETAILS', status: 'SUCCESS', completed: true });

        // ── 5. CHECK_STATUS – PV Status ───────────────────────────────────
        sendEvent({ entity_number: serialNumber, activity: 'CHECK_STATUS', status: 'IN_PROGRESS', message: 'Checking PV status...', completed: false });

        const pvStatusResponse = await getPVStatusCheck(serialNumber, testProcess, birthProcess?.Number);
        if (pvStatusResponse?.isError) {
            sendEvent({ entity_number: serialNumber, activity: 'CHECK_STATUS', status: 'FAILED', message: `PV Status Api Failed. ${pvStatusResponse?.error?.message ? `(${pvStatusResponse?.error?.message})` : ''}` });
            return res.end();
        }

        const pvStatus = pvStatusResponse === 'PASS' ? 'PASS' : 'FAIL';

        if (pvStatusResponse !== 'PASS') {
            sendEvent({ entity_number: serialNumber, activity: 'CHECK_STATUS', status: 'FAILED', message: `PV Status check failed: ${pvStatusResponse}` });
            return res.end();
        }

        sendEvent({ entity_number: serialNumber, activity: 'CHECK_STATUS', status: 'SUCCESS', completed: true });

        // ── 6. FIND_MODEL – WIP lookup ────────────────────────────────────
        sendEvent({ entity_number: serialNumber, activity: 'FIND_MODEL', status: 'IN_PROGRESS', message: 'Fetching model number from MES...', completed: false });

        const [wipResponse, excelHold] = await Promise.all([
            getWipBySerialNumber(serialNumber),
            lookupHoldSerial(serialNumber, { refreshIfStale: true }),
        ]);
        if (wipResponse?.isError) {
            sendEvent({ entity_number: serialNumber, activity: 'FIND_MODEL', status: 'FAILED', message: `Get WIP By Serial Api Failed. ${wipResponse?.error?.message ? `(${wipResponse?.error?.message})` : ''}` });
            return res.end();
        }

        const isMesHold = Boolean(wipResponse.data?.CurrentlyOnHold);
        const isExcelHold = Boolean(excelHold?.isHold);
        const isOnHold = isMesHold || isExcelHold;
        const holdSource = isExcelHold && isMesHold ? 'EXCEL+MES' : isExcelHold ? 'EXCEL' : isMesHold ? 'MES' : null;
        const holdReason = isExcelHold
            ? (excelHold.holdReason || 'On Hold in Excel')
            : isMesHold
                ? 'Serial Number is On Hold in MES'
                : null;
        const holdExcelStatus = excelHold ? (excelHold.holdStatus || null) : null;
        const holdType = isExcelHold ? (excelHold.holdType || null) : null;
        const holdFileName = excelHold ? (excelHold.sourceFile || null) : null;
        const targetPickStatus = isOnHold ? 'HOLD' : 'AVAILABLE';

        const modelNumber = wipResponse.data?.Part_Number
            || wipResponse.data?.PartNumber
            || wipResponse.data?.MaterialName
            || birthProcess?.Number
            || serialNumber;
        const boardMeta = extractBoardMetadata(historyData, birthProcess, wipResponse?.data);

        sendEvent({
            entity_number: serialNumber,
            activity: 'FIND_MODEL',
            status: 'SUCCESS',
            model_number: modelNumber,
            is_hold: isOnHold,
            pick_status: targetPickStatus,
            hold_reason: holdReason,
            hold_source: holdSource,
            hold_type: holdType,
            message: isOnHold ? `HOLD serial allowed (${holdSource}): ${holdReason}` : undefined,
            completed: true
        });

        // ── 7. ALLOCATE ───────────────────────────────────────────────────
        sendEvent({ entity_number: serialNumber, activity: 'ALLOCATE', status: 'IN_PROGRESS', message: `Updating MES Kanban history to ${testProcess}...`, completed: false });

        // Update MES Kanban Board History (matches production Kardex.zip put.js line 402)
        const updateResponse = await updateBoardHistory({
            serialNumber,
            processName: testProcess,
            userId: req.user?.user_id || 'SYSTEM',
            startTime: startTime,
            endTime: moment().format('MM/DD/YYYY hh:mm:ss A'),
            result: 'P'
        });

        if (updateResponse?.isError || (typeof updateResponse === 'string' && updateResponse.toLowerCase() !== 'pass')) {
            const errMsg = updateResponse?.error?.message || (typeof updateResponse === 'string' ? updateResponse : 'Failed to update MES Kanban history.');
            sendEvent({ entity_number: serialNumber, activity: 'ALLOCATE', status: 'FAILED', message: `MES Board History Update to ${testProcess} Failed: ${errMsg}` });
            return res.end();
        }

        // Unlink any historical PICKED put rows still pointing to this compartment
        await db.put.update(
            { compartment_id: null },
            { where: { compartment_id: compartment.id, pick_status: 'PICKED' } }
        ).catch(() => { });

        await compartment.update({
            status: 'OCCUPIED',
            serial_number: serialNumber,
            material_name: modelNumber,
            allocated_at: new Date(),
            allocated_by: req.user?.user_id || 'SYSTEM'
        });

        let putRecord = null;
        if (existingPut?.id && existingPut.pick_status !== 'PICKED') {
            await existingPut.update({
                serial_number: serialNumber,
                birth_date: birthProcess?.StartDateTime ? new Date(birthProcess.StartDateTime) : existingPut.birth_date,
                pv_status: pvStatus,
                process_status: testProcess,
                model_number: modelNumber,
                revision: boardMeta.revision || existingPut.revision,
                batch_id: boardMeta.batch_id || existingPut.batch_id,
                family_text: boardMeta.family_text || existingPut.family_text,
                pick_status: targetPickStatus,
                hold_reason: holdReason,
                hold_source: holdSource,
                hold_excel_status: holdExcelStatus,
                hold_type: holdType,
                hold_file_name: holdFileName,
                hold_updated_at: isOnHold || excelHold ? new Date() : null,
                scanned_by: req.user?.user_id || 'SYSTEM',
                scanned_at: new Date(),
                handling_unit_id: hu.id,
                compartment_id: compartment.id
            });
            putRecord = existingPut;
        } else {
            putRecord = await db.put.create({
                serial_number: serialNumber,
                birth_date: birthProcess?.StartDateTime ? new Date(birthProcess.StartDateTime) : null,
                pv_status: pvStatus,
                process_status: testProcess,
                model_number: modelNumber,
                revision: boardMeta.revision,
                batch_id: boardMeta.batch_id,
                family_text: boardMeta.family_text,
                pick_status: targetPickStatus,
                hold_reason: holdReason,
                hold_source: holdSource,
                hold_excel_status: holdExcelStatus,
                hold_type: holdType,
                hold_file_name: holdFileName,
                hold_updated_at: isOnHold || excelHold ? new Date() : null,
                scanned_by: req.user?.user_id || 'SYSTEM',
                handling_unit_id: hu.id,
                compartment_id: compartment.id
            });
        }

        const newHuStatus = await recalcHUStatus(hu.id);

        await recordKanbanTransaction({
            event_type: testProcess,
            event_at: putRecord?.scanned_at || new Date(),
            serial_number: serialNumber,
            model_number: modelNumber,
            revision: putRecord?.revision || boardMeta.revision || null,
            batch_id: putRecord?.batch_id || boardMeta.batch_id || null,
            family_text: putRecord?.family_text || boardMeta.family_text || null,
            hu_id: hu.hu_id,
            compartment_number: compartment.compartment_number,
            operator_id: req.user?.user_id || (req.user?.id ? String(req.user.id) : 'SYSTEM'),
            put_id: putRecord?.id || null,
            source_flow: 'HU_SCAN',
        });

        const updatedCompartment = await db.compartment.findByPk(compartment.id);

        // ── 8. COMPLETE ───────────────────────────────────────────────────
        sendEvent({
            entity_number: serialNumber,
            activity: 'COMPLETE',
            status: 'SUCCESS',
            message: isOnHold
                ? `HOLD Serial ${serialNumber} allowed and allocated to compartment #${compartment.compartment_number} (${holdReason}).`
                : 'Compartment allocated successfully.',
            completed: true,
            is_hold: isOnHold,
            pick_status: targetPickStatus,
            hold_reason: holdReason,
            hold_source: holdSource,
            hold_type: holdType,
            material_name: modelNumber,
            model_number: modelNumber,
            compartment: updatedCompartment,
            put: putRecord,
            hu_status: newHuStatus
        });

        return res.end();
    } catch (err) {
        try {
            res.write('data: ' + JSON.stringify({ process_id, activity: 'ERROR', status: 'FAILED', message: err?.message || String(err) }) + '\n\n');
        } catch (_) { }
        return res.end();
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /:huId/send-to-kardex
// ─────────────────────────────────────────────────────────────────────────────
exports.sendToKardex = asyncHandler(async (req, res) => {
    const { huId } = req.params;
    const hu = await db.handling_unit.findOne({
        where: { hu_id: huId },
        include: [
            { model: db.bin_type },
            { model: db.compartment, where: { status: 'OCCUPIED' }, required: false }
        ]
    });
    if (!hu) return res.status(404).json({ error: 'Handling unit not found.' });

    const occupiedCompartments = (hu.compartments || [])
        .filter(c => c.status === 'OCCUPIED')
        .sort((a, b) => a.compartment_number - b.compartment_number);
    const isEmptyPut = occupiedCompartments.length === 0;

    if (isEmptyPut && !hu.bin_type?.bin_name) {
        return res.status(400).json({ error: 'Bin specification PPS code (bin_name) is required to send an empty bin to Kardex.' });
    }

    // Sequence number for this bin PUT order batch
    const nextSeq = (hu.put_order_seq || 0) + 1;
    const orderNumber = isEmptyPut ? `${hu.hu_id}-PUT-EMPTY-BIN` : `${hu.hu_id}-PUT`;
    const totalCount = isEmptyPut ? 1 : occupiedCompartments.length;

    let placeholderMaterial = null;
    let lines;
    if (isEmptyPut) {
        // Power Pick allows Quantity = 0 PUT when PutLocation has HU=<hu>@1 and creates an empty Handling Unit with no stock added
        placeholderMaterial = await resolveEmptyBinMaterialName(req.body?.materialName);
        lines = [`${orderNumber}|${hu.hu_id}@1|${placeholderMaterial}|0|${hu.bin_type.bin_name}||${hu.hu_id}|1`];
    } else {
        // Build file content: all rows in this PUT batch share <BIN>-PUT with total batch count
        lines = occupiedCompartments.map((c) => {
            return `${orderNumber}|${hu.hu_id}@${c.compartment_number}|${c.material_name || ''}|1|${hu.bin_type ? hu.bin_type.bin_name : ''}|${c.serial_number || ''}|${hu.hu_id}|${totalCount}`;
        });
    }
    const fileContent = lines.join('\r\n');
    const timestamp = Date.now();
    const fileName = `PUT_${hu.hu_id}_${nextSeq}_${timestamp}.txt`;

    // Save a local copy in uploads first to ensure data persistence
    const uploadDir = getMonthlyUploadDir(path.join('uploads', 'files', 'put'));
    fs.mkdirSync(uploadDir, { recursive: true });
    const uploadFilePath = path.join(uploadDir, fileName);
    fs.writeFileSync(uploadFilePath, fileContent, 'ascii');

    // Write to configured Kardex PPS path if set; fail the dispatch if the shared drop fails so UI does not show false success
    if (process.env.Put_Text_File_Path) {
        try {
            fs.mkdirSync(process.env.Put_Text_File_Path, { recursive: true });
            fs.writeFileSync(path.join(process.env.Put_Text_File_Path, fileName), fileContent, 'ascii');
        } catch (netErr) {
            console.error(`[KARDEX] Failed to write PUT order to Put_Text_File_Path: ${netErr.message}`);
            await hu.update({ transaction_status: 'FAILED' }).catch(() => { });
            return res.status(502).json({
                error: `Failed to write PUT order to Kardex path (${process.env.Put_Text_File_Path}): ${netErr.message}`,
                transaction_status: 'FAILED',
            });
        }
    }
    const fileStats = fs.statSync(uploadFilePath);

    const fileRecord = await db.files.create({
        name: fileName,
        size: fileStats.size,
        type: 'text/plain',
        path: uploadFilePath,
        created_by: req.user?.user_id || 'SYSTEM',
        updated_by: req.user?.user_id || 'SYSTEM'
    });

    await hu.update({
        storage_status: 'IN_KARDEX',
        transaction_status: 'SUCCESSFUL',
        last_transaction: 'PUT',
        put_order_seq: nextSeq
    });

    // Update all associated active put records for this HU
    const compartmentIds = occupiedCompartments.map(c => c.id);
    if (compartmentIds.length > 0) {
        await db.put.update(
            { text_file_downloaded: false, text_file_id: fileRecord.id },
            { where: { compartment_id: { [Op.in]: compartmentIds }, pick_id: null } }
        );
    }

    return res.status(200).json({
        message: isEmptyPut ? 'Empty HU sent to Kardex successfully.' : 'HU sent to Kardex successfully.',
        orderNumber,
        orderRange: orderNumber,
        file: { name: fileName, path: uploadFilePath, id: fileRecord.id },
        lineCount: lines.length,
        isEmpty: isEmptyPut,
        ...(isEmptyPut ? { placeholderMaterial } : {})
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /:huId/confirm-put
// ─────────────────────────────────────────────────────────────────────────────
exports.confirmPut = asyncHandler(async (req, res) => {
    const { huId } = req.params;
    const { status } = req.body;
    if (!['SUCCESSFUL', 'FAILED'].includes(status)) {
        return res.status(400).json({ error: 'status must be SUCCESSFUL or FAILED.' });
    }
    const hu = await db.handling_unit.findOne({ where: { hu_id: huId } });
    if (!hu) return res.status(404).json({ error: 'Handling unit not found.' });

    const updateData = { transaction_status: status };
    if (status === 'FAILED') {
        updateData.storage_status = 'DRAFT';
    }
    await hu.update(updateData);
    return res.status(200).json(hu);
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /:huId/hu-pick
// ─────────────────────────────────────────────────────────────────────────────
exports.generateHUPick = asyncHandler(async (req, res) => {
    const { huId } = req.params;
    const hu = await db.handling_unit.findOne({
        where: { hu_id: huId },
        include: [{ model: db.bin_type }]
    });
    if (!hu) return res.status(404).json({ error: 'Handling unit not found.' });
    if (hu.storage_status !== 'IN_KARDEX') {
        return res.status(400).json({ error: 'HU is not currently in Kardex. Cannot generate HU pick.' });
    }

    const fileContent = `${hu.hu_id}|${hu.hu_id}|5|1`;
    const timestamp = Date.now();
    const fileName = `HU_PICK_${hu.hu_id}_${timestamp}.txt`;

    // Save a local copy in uploads first to ensure data persistence
    const uploadDir = getMonthlyUploadDir(path.join('uploads', 'files', 'pick'));
    fs.mkdirSync(uploadDir, { recursive: true });
    const uploadFilePath = path.join(uploadDir, fileName);
    fs.writeFileSync(uploadFilePath, fileContent, 'ascii');

    // Also write to configured network drive path if available (with fallback protection)
    if (process.env.Pick_Text_File_Path) {
        try {
            fs.mkdirSync(process.env.Pick_Text_File_Path, { recursive: true });
            fs.writeFileSync(path.join(process.env.Pick_Text_File_Path, fileName), fileContent, 'ascii');
        } catch (netErr) {
            console.warn(`[KARDEX] Could not write to network Pick_Text_File_Path: ${netErr.message}. Local copy preserved.`);
        }
    }
    const fileStats = fs.statSync(uploadFilePath);

    const fileRecord = await db.files.create({
        name: fileName,
        size: fileStats.size,
        type: 'text/plain',
        path: uploadFilePath,
        created_by: req.user?.user_id || 'SYSTEM',
        updated_by: req.user?.user_id || 'SYSTEM'
    });

    await hu.update({
        storage_status: 'OUTSIDE_KARDEX',
        transaction_status: 'PENDING',
        last_transaction: 'HU_PICK'
    });

    return res.status(200).json({
        message: 'HU pick file generated successfully.',
        file: { name: fileName, path: uploadFilePath, id: fileRecord.id }
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /:huId/confirm-retrieval
// ─────────────────────────────────────────────────────────────────────────────
exports.confirmRetrieval = asyncHandler(async (req, res) => {
    const { huId } = req.params;
    const { status } = req.body;
    if (!['SUCCESSFUL', 'FAILED'].includes(status)) {
        return res.status(400).json({ error: 'status must be SUCCESSFUL or FAILED.' });
    }
    const hu = await db.handling_unit.findOne({ where: { hu_id: huId } });
    if (!hu) return res.status(404).json({ error: 'Handling unit not found.' });

    const updateData = { transaction_status: status };
    if (status === 'SUCCESSFUL') {
        updateData.storage_status = 'OUTSIDE_KARDEX';
        updateData.last_transaction = 'HU_PICK';
    } else if (status === 'FAILED') {
        updateData.storage_status = 'IN_KARDEX';
    }
    await hu.update(updateData);
    return res.status(200).json(hu);
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /bin-types
// ─────────────────────────────────────────────────────────────────────────────
exports.getBinTypes = asyncHandler(async (req, res) => {
    const [binTypes, countRows] = await Promise.all([
        db.bin_type.findAll({ order: [['id', 'ASC']], raw: true }),
        db.handling_unit.findAll({
            attributes: [
                'bin_type_id',
                [db.Sequelize.fn('COUNT', db.Sequelize.col('id')), 'registered_count'],
            ],
            group: ['bin_type_id'],
            raw: true,
        }),
    ]);

    const countByTypeId = new Map(
        (countRows || []).map((row) => [Number(row.bin_type_id), Number(row.registered_count || 0)])
    );

    const enriched = (binTypes || []).map((bt) => ({
        ...bt,
        max_bin_count: bt.max_bin_count ?? null,
        registered_count: countByTypeId.get(Number(bt.id)) || 0,
    }));

    return res.status(200).json(enriched);
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /bin-types
// ─────────────────────────────────────────────────────────────────────────────
exports.createBinType = asyncHandler(async (req, res) => {
    const { name, compartment_count, bin_name, description, max_bin_count } = req.body;
    if (!name || !compartment_count || !bin_name) {
        return res.status(400).json({ error: 'name, compartment_count, and bin_name are required.' });
    }
    const count = parseInt(compartment_count, 10);
    if (isNaN(count) || count <= 0) {
        return res.status(400).json({ error: 'compartment_count must be a positive integer.' });
    }
    const parsedLimit = parseMaxBinCount(max_bin_count);
    if (!parsedLimit.ok) {
        return res.status(400).json({ error: parsedLimit.error });
    }
    const cleanBinName = bin_name.trim().toUpperCase();
    const existing = await db.bin_type.findOne({ where: { bin_name: cleanBinName } });
    if (existing) {
        return res.status(400).json({ error: `Bin type with PPS code "${cleanBinName}" already exists.` });
    }
    const binType = await db.bin_type.create({
        name: name.trim(),
        compartment_count: count,
        bin_name: cleanBinName,
        description: description ? description.trim() : null,
        max_bin_count: parsedLimit.value
    });
    const payload = typeof binType.toJSON === 'function' ? binType.toJSON() : { ...binType };
    return res.status(201).json({
        ...payload,
        max_bin_count: payload.max_bin_count ?? null,
        registered_count: 0,
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// Helper: validate that a non-null limit is not lower than already-registered bins
// ─────────────────────────────────────────────────────────────────────────────
async function validateLimitAgainstRegistered(binType, nextLimit, transaction) {
    const txOpt = transaction ? { transaction } : {};
    const registeredCount = await db.handling_unit.count({
        where: { bin_type_id: binType.id },
        ...txOpt,
    });

    if (nextLimit !== null && nextLimit < registeredCount) {
        return {
            ok: false,
            status: 400,
            registeredCount,
            body: {
                error: `Cannot set limit to ${nextLimit}. ${registeredCount} bin(s) are already registered for "${binType.name}". Limit cannot be less than ${registeredCount}.`,
                code: 'LIMIT_BELOW_EXISTING_COUNT',
                binTypeId: binType.id,
                binTypeName: binType.name,
                registeredCount,
                maxBinCount: nextLimit,
            },
        };
    }

    return { ok: true, registeredCount };
}

// ─────────────────────────────────────────────────────────────────────────────
// PUT /bin-types/:id/limit - Update only max_bin_count without touching fixed fields
// ─────────────────────────────────────────────────────────────────────────────
exports.updateBinTypeLimit = asyncHandler(async (req, res) => {
    const { id } = req.params;
    const parsedLimit = parseMaxBinCount(req.body?.max_bin_count);
    if (!parsedLimit.ok) {
        return res.status(400).json({ error: parsedLimit.error });
    }

    const txOutcome = await runInHuTransaction(async (transaction) => {
        const txOpt = transaction ? { transaction } : {};
        const existing = await db.bin_type.findByPk(id, txOpt);
        if (!existing) {
            return { status: 404, body: { error: 'Bin type not found.' } };
        }

        const binType = await lockBinTypeRow(existing, transaction);
        const check = await validateLimitAgainstRegistered(binType, parsedLimit.value, transaction);
        if (!check.ok) {
            return { status: check.status, body: check.body };
        }

        await binType.update({ max_bin_count: parsedLimit.value }, txOpt);
        const payload = typeof binType.toJSON === 'function' ? binType.toJSON() : { ...binType };
        return {
            status: 200,
            body: {
                ...payload,
                max_bin_count: parsedLimit.value,
                registered_count: check.registeredCount,
            },
        };
    });

    return res.status(txOutcome.status).json(txOutcome.body);
});

// ─────────────────────────────────────────────────────────────────────────────
// PUT /bin-types/:id
// ─────────────────────────────────────────────────────────────────────────────
exports.updateBinType = asyncHandler(async (req, res) => {
    const { id } = req.params;
    const { name, compartment_count, bin_name, description, max_bin_count } = req.body;
    if (!name || !compartment_count || !bin_name) {
        return res.status(400).json({ error: 'name, compartment_count, and bin_name are required.' });
    }
    const count = parseInt(compartment_count, 10);
    if (isNaN(count) || count <= 0) {
        return res.status(400).json({ error: 'compartment_count must be a positive integer.' });
    }

    const binType = await db.bin_type.findByPk(id);
    if (!binType) return res.status(404).json({ error: 'Bin type not found.' });

    let nextLimit = binType.max_bin_count ?? null;
    if (max_bin_count !== undefined) {
        const parsedLimit = parseMaxBinCount(max_bin_count);
        if (!parsedLimit.ok) {
            return res.status(400).json({ error: parsedLimit.error });
        }
        nextLimit = parsedLimit.value;
    }

    if (nextLimit !== null) {
        const check = await validateLimitAgainstRegistered(binType, nextLimit);
        if (!check.ok) {
            return res.status(check.status).json(check.body);
        }
    }

    const cleanBinName = bin_name.trim().toUpperCase();
    if (cleanBinName !== binType.bin_name) {
        const existing = await db.bin_type.findOne({ where: { bin_name: cleanBinName } });
        if (existing && existing.id !== binType.id) {
            return res.status(400).json({ error: `Bin type with PPS code "${cleanBinName}" already exists.` });
        }
    }
    await binType.update({
        name: name.trim(),
        compartment_count: count,
        bin_name: cleanBinName,
        description: description ? description.trim() : null,
        max_bin_count: nextLimit
    });
    return res.status(200).json(binType);
});

// ─────────────────────────────────────────────────────────────────────────────
// DELETE /bin-types/:id
// ─────────────────────────────────────────────────────────────────────────────
exports.deleteBinType = asyncHandler(async (req, res) => {
    const { id } = req.params;
    const binType = await db.bin_type.findByPk(id);
    if (!binType) return res.status(404).json({ error: 'Bin type not found.' });

    // Check if any handling units are currently using this bin type
    const inUseCount = await db.handling_unit.count({ where: { bin_type_id: id } });
    if (inUseCount > 0) {
        return res.status(400).json({
            error: `Cannot delete "${binType.name}". It is currently assigned to ${inUseCount} handling unit(s). Please reassign or remove those bins first.`
        });
    }

    await binType.destroy();
    return res.status(204).send();
});

// ─────────────────────────────────────────────────────────────────────────────
// PUT /:huId/specification - Update handling unit's bin specification
// ─────────────────────────────────────────────────────────────────────────────
exports.updateHUSpecification = asyncHandler(async (req, res) => {
    const { huId } = req.params;
    const { bin_type_id, bin_name, new_hu_id, hu_id } = req.body;

    const proposedHuId = (new_hu_id || hu_id)?.trim().toUpperCase();
    if (proposedHuId && proposedHuId !== huId) {
        if (!proposedHuId.startsWith('BIN-')) {
            return res.status(400).json({ error: "Bin ID must start with prefix 'BIN-' (e.g. BIN-00001)." });
        }
        if (proposedHuId.length !== 9) {
            return res.status(400).json({ error: `Bin ID must be exactly 9 characters long. You entered ${proposedHuId.length} characters (e.g. BIN-00001).` });
        }
        if (!/^BIN-[A-Z0-9_\-]+$/.test(proposedHuId)) {
            return res.status(400).json({ error: 'Invalid Bin ID format. Only alphanumeric characters, dashes, and underscores are allowed.' });
        }
    }

    const txOutcome = await runInHuTransaction(async (transaction) => {
        const txOpt = transaction ? { transaction } : {};
        const hu = await db.handling_unit.findOne({ where: { hu_id: huId }, ...txOpt });
        if (!hu) return { status: 404, body: { error: 'Handling Unit not found.' } };

        if (proposedHuId && proposedHuId !== hu.hu_id) {
            const existingWithId = await db.handling_unit.findOne({ where: { hu_id: proposedHuId }, ...txOpt });
            if (existingWithId && existingWithId.id !== hu.id) {
                return { status: 409, body: { error: `Bin ID "${proposedHuId}" already exists. Please choose a different ID.` } };
            }
        }

        let binType = null;
        if (bin_type_id) {
            binType = await db.bin_type.findByPk(bin_type_id, txOpt);
        }
        if (!binType && bin_name) {
            binType = await db.bin_type.findOne({ where: { bin_name }, ...txOpt });
        }
        if (!binType) {
            binType = await db.bin_type.findByPk(hu.bin_type_id, txOpt);
        }

        if (!binType || hu.bin_type_id === binType.id) {
            if (proposedHuId && proposedHuId !== hu.hu_id) {
                await hu.update({ hu_id: proposedHuId }, txOpt);
            }
            return { status: 200, huId: hu.id };
        }

        // Switching to a different bin type counts against the target type's bin limit
        const cap = await ensureBinTypeCapacity(binType, transaction);
        if (!cap.ok) {
            return { status: cap.status, body: cap.body };
        }
        const targetBinType = cap.binType;

        // Check existing compartments
        const currentComps = await db.compartment.findAll({
            where: { handling_unit_id: hu.id },
            order: [['compartment_number', 'ASC']],
            ...txOpt
        });

        const occupiedComps = currentComps.filter(c => c.status === 'OCCUPIED');
        if (occupiedComps.length > targetBinType.compartment_count) {
            return {
                status: 400,
                body: {
                    error: `Cannot change specification to "${targetBinType.name}". Bin has ${occupiedComps.length} occupied slots, which exceeds new capacity of ${targetBinType.compartment_count}.`
                }
            };
        }

        const currentCount = currentComps.length;
        const newCount = targetBinType.compartment_count;

        if (newCount > currentCount) {
            const newRows = [];
            for (let i = currentCount + 1; i <= newCount; i++) {
                newRows.push({
                    handling_unit_id: hu.id,
                    compartment_number: i,
                    status: 'EMPTY'
                });
            }
            await db.compartment.bulkCreate(newRows, txOpt);
        } else if (newCount < currentCount) {
            const toRemove = currentComps.filter(c => c.compartment_number > newCount);
            const occupiedToRemove = toRemove.filter(c => c.status === 'OCCUPIED');
            if (occupiedToRemove.length > 0) {
                return {
                    status: 400,
                    body: {
                        error: `Cannot reduce compartments to ${newCount}. Compartments beyond slot ${newCount} currently contain occupied parts.`
                    }
                };
            }
            const idsToRemove = toRemove.map(c => c.id);
            if (idsToRemove.length > 0) {
                await db.put.update({ compartment_id: null }, { where: { compartment_id: { [Op.in]: idsToRemove } }, ...txOpt }).catch(() => { });
                await db.compartment.destroy({ where: { id: { [Op.in]: idsToRemove } }, ...txOpt });
            }
        }

        const updatePayload = { bin_type_id: targetBinType.id };
        if (proposedHuId && proposedHuId !== hu.hu_id) {
            updatePayload.hu_id = proposedHuId;
        }
        await hu.update(updatePayload, txOpt);
        await recalcHUStatus(hu.id, transaction);

        return { status: 200, huId: hu.id };
    });

    if (txOutcome.status !== 200) {
        return res.status(txOutcome.status).json(txOutcome.body);
    }

    const result = await db.handling_unit.findByPk(txOutcome.huId, { include: huIncludes() });
    return res.status(200).json(result);
});

// ─────────────────────────────────────────────────────────────────────────────
// DELETE /:huId - Delete handling unit (Admin only)
// ─────────────────────────────────────────────────────────────────────────────
exports.deleteHU = asyncHandler(async (req, res) => {
    const { huId } = req.params;
    const hu = await db.handling_unit.findOne({ where: { hu_id: huId } });
    if (!hu) return res.status(404).json({ error: 'Handling Unit not found.' });

    if (hu.storage_status === 'IN_KARDEX') {
        return res.status(400).json({ error: `Cannot delete ${hu.hu_id}. Bin is currently stored inside Kardex shuttle.` });
    }

    const occupiedCount = await db.compartment.count({
        where: { handling_unit_id: hu.id, status: 'OCCUPIED' }
    });
    if (occupiedCount > 0) {
        return res.status(400).json({
            error: `Cannot delete ${hu.hu_id}. It currently contains ${occupiedCount} occupied part(s). Please pick or clear parts first.`
        });
    }

    const comps = await db.compartment.findAll({
        where: { handling_unit_id: hu.id },
        attributes: ['id']
    });
    const compIds = comps.map(c => c.id);
    if (compIds.length > 0) {
        await db.put.update({ compartment_id: null }, { where: { compartment_id: { [Op.in]: compIds } } }).catch(() => { });
        await db.compartment.destroy({ where: { handling_unit_id: hu.id } });
    }
    await db.put.update({ handling_unit_id: null }, { where: { handling_unit_id: hu.id } }).catch(() => { });
    await hu.destroy();

    return res.status(204).send();
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /confirm-material-pick
// ─────────────────────────────────────────────────────────────────────────────
exports.confirmMaterialPick = asyncHandler(async (req, res) => {
    const { pick_id } = req.body;
    if (!pick_id) return res.status(400).json({ error: 'pick_id is required.' });

    const pick = await db.pick.findByPk(pick_id);
    if (!pick) return res.status(404).json({ error: 'Pick not found.' });

    const puts = await db.put.findAll({ where: { pick_id } });
    const affectedHUIds = new Set();

    for (const putRecord of puts) {
        if (putRecord.compartment_id) {
            const compartment = await db.compartment.findByPk(putRecord.compartment_id);
            if (compartment) {
                await compartment.update({
                    status: 'EMPTY',
                    serial_number: null,
                    material_name: null,
                    allocated_at: null,
                    allocated_by: null
                });
                if (compartment.handling_unit_id) {
                    affectedHUIds.add(compartment.handling_unit_id);
                }
            }
        }
    }

    // Recalculate hu_status for all affected HUs
    for (const huId of affectedHUIds) {
        const newStatus = await recalcHUStatus(huId);
        if (newStatus === 'EMPTY') {
            await db.handling_unit.update(
                { last_transaction: 'MATERIAL_PICK', storage_status: 'OUTSIDE_KARDEX' },
                { where: { id: huId } }
            );
        } else {
            await db.handling_unit.update(
                { last_transaction: 'MATERIAL_PICK' },
                { where: { id: huId } }
            );
        }
    }

    await pick.update({ updated_at: new Date() });

    return res.status(200).json({ message: 'Material pick confirmed. Compartments cleared.', cleared: puts.length });
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /:huId/compartment/:num/pick
// ─────────────────────────────────────────────────────────────────────────────
exports.pickCompartment = asyncHandler(async (req, res) => {
    const { huId, num } = req.params;
    const hu = await db.handling_unit.findOne({ where: { hu_id: huId } });
    if (!hu) return res.status(404).json({ error: 'Handling unit not found.' });

    const compartment = await db.compartment.findOne({
        where: { handling_unit_id: hu.id, compartment_number: parseInt(num, 10) }
    });
    if (!compartment) return res.status(404).json({ error: 'Compartment not found.' });
    if (compartment.status === 'EMPTY') return res.status(400).json({ error: 'Compartment is already empty.' });

    const serialNumber = compartment.serial_number;
    const pickProcessStep = process.env.KanbanOutProcessStep || 'KANBAN-OUT';

    const putRecord = await db.put.findOne({ where: { compartment_id: compartment.id } });
    const excelHold = serialNumber ? await lookupHoldSerial(serialNumber, { refreshIfStale: true }) : null;
    const isCompHold = putRecord?.pick_status === 'HOLD' || Boolean(excelHold?.isHold);
    const compHoldReason = isCompHold ? (excelHold?.holdReason || putRecord?.hold_reason || 'On Hold') : null;
    if (isCompHold && putRecord && excelHold?.isHold) {
        await putRecord.update({
            hold_reason: compHoldReason,
            hold_source: putRecord.hold_source === 'MES' ? 'EXCEL+MES' : (putRecord.hold_source || 'EXCEL'),
            hold_excel_status: excelHold.holdStatus || 'On Hold',
            hold_type: excelHold.holdType || null,
            hold_file_name: excelHold.sourceFile || null,
            hold_updated_at: new Date(),
        });
    }
    const modelNumber = putRecord?.model_number || compartment.material_name || 'MODEL';

    // Update MES board history if serial exists
    if (serialNumber) {
        try {
            await updateBoardHistory({
                serialNumber,
                processName: pickProcessStep,
                userId: req.user?.user_id || 'SYSTEM',
                startTime: moment().format('MM/DD/YYYY hh:mm:ss A'),
                endTime: moment().format('MM/DD/YYYY hh:mm:ss A'),
                result: 'P'
            });
        } catch (_) { }
    }

    // Generate Kardex Pick Order File for this specific serial
    const existingPickCount = await db.files.count({
        where: { name: { [Op.like]: `PICK_${modelNumber}_%` } }
    });
    const pickSeq = String(existingPickCount + 1).padStart(2, '0');
    const pickOrderNumber = `${modelNumber}-PICK-${pickSeq}`;
    const genFileName = `PICK_${modelNumber}_${pickSeq}_${Date.now()}.txt`;
    const dirPath = process.env.Pick_Text_File_Path || path.join('uploads', 'files', 'pick');
    if (!fs.existsSync(dirPath)) {
        fs.mkdirSync(dirPath, { recursive: true });
    }
    const filePath = path.join(dirPath, genFileName);
    const uploadDir = getMonthlyUploadDir(path.join('uploads', 'files', 'pick'));
    if (!fs.existsSync(uploadDir)) {
        fs.mkdirSync(uploadDir, { recursive: true });
    }
    const uploadFilePath = path.join(uploadDir, genFileName);
    const content = `${pickOrderNumber}|${serialNumber}|${modelNumber}|1|${hu.hu_id}|1`;

    fs.writeFileSync(filePath, content, 'ascii');
    fs.writeFileSync(uploadFilePath, content, 'ascii');
    const fileStats = fs.statSync(uploadFilePath);

    const newFile = await db.files.create({
        name: genFileName,
        size: fileStats.size,
        type: 'text/plain',
        path: uploadFilePath,
        created_by: req.user?.id,
        updated_by: req.user?.id
    });

    const savedPickEntry = await db.pick.create({
        model_number: modelNumber,
        quantity: 1,
        process_status: pickProcessStep,
        entered_by: req.user?.id,
        text_file_id: newFile.id
    });

    if (putRecord) {
        await savedPickEntry.setPuts([putRecord]);
    }

    // Update put record to PICKED
    await db.put.update(
        {
            pick_status: 'PICKED',
            process_status: pickProcessStep,
            compartment_id: null,
            pick_id: savedPickEntry.id,
            text_file_id: newFile.id
        },
        { where: { compartment_id: compartment.id } }
    );

    await recordKanbanTransaction({
        event_type: pickProcessStep,
        event_at: savedPickEntry.scanned_at || new Date(),
        serial_number: serialNumber,
        model_number: modelNumber,
        revision: putRecord?.revision || null,
        batch_id: putRecord?.batch_id || null,
        family_text: putRecord?.family_text || null,
        hu_id: hu.hu_id,
        compartment_number: compartment.compartment_number,
        operator_id: req.user?.user_id || (req.user?.id ? String(req.user.id) : 'SYSTEM'),
        put_id: putRecord?.id || null,
        pick_id: savedPickEntry.id,
        source_flow: 'HU_COMPT_PICK',
    });

    await compartment.update({
        status: 'EMPTY',
        serial_number: null,
        material_name: null,
        allocated_at: null,
        allocated_by: null
    });

    const newHuStatus = await recalcHUStatus(hu.id);

    if (newHuStatus === 'EMPTY') {
        await hu.update({
            last_transaction: 'MATERIAL_PICK',
            storage_status: 'OUTSIDE_KARDEX'
        });
    } else {
        await hu.update({
            last_transaction: 'MATERIAL_PICK'
        });
    }

    return res.status(200).json({
        message: isCompHold
            ? `HOLD Serial ${serialNumber} allowed and picked from compartment #${num} (${compHoldReason}). File ${genFileName} generated.`
            : `Serial ${serialNumber} picked successfully from compartment #${num}. File ${genFileName} generated.`,
        is_hold: isCompHold,
        hold_reason: compHoldReason,
        compartment,
        hu_status: newHuStatus,
        fileName: genFileName,
        pickId: savedPickEntry.id
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /:huId/pick-all
// ─────────────────────────────────────────────────────────────────────────────
exports.pickAllCompartments = asyncHandler(async (req, res) => {
    const { huId } = req.params;
    const hu = await db.handling_unit.findOne({
        where: { hu_id: huId },
        include: [{ model: db.compartment }]
    });
    if (!hu) return res.status(404).json({ error: 'Handling unit not found.' });

    const occupiedCompartments = (hu.compartments || []).filter(c => c.status === 'OCCUPIED');
    if (occupiedCompartments.length === 0) {
        return res.status(400).json({ error: 'No parts to pick in this handling unit.' });
    }

    const occCompIds = occupiedCompartments.map(c => c.id);
    const putRows = await db.put.findAll({ where: { compartment_id: { [Op.in]: occCompIds } } });
    const putByCompId = new Map(putRows.map(p => [p.compartment_id, p]));

    const eligibleCompartments = [];
    const pickedHoldSerials = [];
    for (const comp of occupiedCompartments) {
        const putRec = putByCompId.get(comp.id);
        const excelHold = comp.serial_number ? await lookupHoldSerial(comp.serial_number, { refreshIfStale: true }) : null;
        const isCompHold = putRec?.pick_status === 'HOLD' || Boolean(excelHold?.isHold);
        if (isCompHold) {
            const holdReason = excelHold?.holdReason || putRec?.hold_reason || 'On Hold';
            if (putRec && excelHold?.isHold) {
                await putRec.update({
                    hold_reason: holdReason,
                    hold_source: putRec.hold_source === 'MES' ? 'EXCEL+MES' : (putRec.hold_source || 'EXCEL'),
                    hold_excel_status: excelHold.holdStatus || 'On Hold',
                    hold_type: excelHold.holdType || null,
                    hold_file_name: excelHold.sourceFile || null,
                    hold_updated_at: new Date(),
                });
            }
            pickedHoldSerials.push(comp.serial_number);
        }
        eligibleCompartments.push(comp);
    }

    const pickProcessStep = process.env.KanbanOutProcessStep || 'KANBAN-OUT';
    const compIds = eligibleCompartments.map(c => c.id);

    // Update MES board history for all eligible serials
    for (const comp of eligibleCompartments) {
        if (comp.serial_number) {
            try {
                const mesRes = await updateBoardHistory({
                    serialNumber: comp.serial_number,
                    processName: pickProcessStep,
                    userId: req.user?.user_id || 'SYSTEM',
                    startTime: moment().format('MM/DD/YYYY hh:mm:ss A'),
                    endTime: moment().format('MM/DD/YYYY hh:mm:ss A'),
                    result: 'P'
                });
                if (mesRes?.isError || (typeof mesRes === 'string' && mesRes.toLowerCase() !== 'pass')) {
                    const reason = mesRes?.error?.message || (typeof mesRes === 'string' ? mesRes : 'Unknown MES error');
                    console.warn(`[HU PICK] MES ${pickProcessStep} update failed for serial ${comp.serial_number}: ${reason}`);
                }
            } catch (err) {
                console.warn(`[HU PICK] MES ${pickProcessStep} update exception for serial ${comp.serial_number}: ${err?.message || err}`);
            }
        }
    }

    // Update put records
    await db.put.update(
        { pick_status: 'PICKED', process_status: pickProcessStep, compartment_id: null },
        { where: { compartment_id: { [Op.in]: compIds } } }
    );

    const pickAllTimestamp = new Date();
    const pickAllOperatorId = req.user?.user_id || (req.user?.id ? String(req.user.id) : 'SYSTEM');
    await recordKanbanTransactionsBulk(
        eligibleCompartments.map((comp) => {
            const putRec = putByCompId.get(comp.id);
            return {
                event_type: pickProcessStep,
                event_at: pickAllTimestamp,
                serial_number: comp.serial_number || putRec?.serial_number,
                model_number: putRec?.model_number || comp.material_name || 'N/A',
                revision: putRec?.revision || null,
                batch_id: putRec?.batch_id || null,
                family_text: putRec?.family_text || null,
                hu_id: hu.hu_id,
                compartment_number: comp.compartment_number,
                operator_id: pickAllOperatorId,
                put_id: putRec?.id || null,
                source_flow: 'HU_PICK_ALL',
            };
        })
    );

    // Empty all compartments
    await db.compartment.update({
        status: 'EMPTY',
        serial_number: null,
        material_name: null,
        allocated_at: null,
        allocated_by: null
    }, {
        where: { id: { [Op.in]: compIds } }
    });

    const newHuStatus = await recalcHUStatus(hu.id);

    await hu.update({
        hu_status: newHuStatus,
        last_transaction: 'MATERIAL_PICK',
        ...(newHuStatus === 'EMPTY' ? { storage_status: 'OUTSIDE_KARDEX' } : {})
    });

    return res.status(200).json({
        message: pickedHoldSerials.length > 0
            ? `Successfully picked all ${eligibleCompartments.length} parts from ${hu.hu_id} (including ${pickedHoldSerials.length} HOLD serial(s): ${pickedHoldSerials.join(', ')}).`
            : `Successfully picked and unloaded all ${eligibleCompartments.length} parts from ${hu.hu_id}.`,
        pickedCount: eligibleCompartments.length,
        pickedHoldSerials
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /:huId/pick-scan/:serialNumber (SSE)
// Supports one-by-one scanning and validation during pick
// ─────────────────────────────────────────────────────────────────────────────
exports.pickScanGet = asyncHandler(async (req, res) => {
    const { huId, serialNumber: serialNumberParam } = req.params;
    const compartmentNumber = req.query?.compartment_number;
    const serial_number = decodeURIComponent(serialNumberParam || '').trim();
    const process_id = uuid4();
    const startTime = moment().format('MM/DD/YYYY hh:mm:ss A');
    const pickProcessStep = process.env.KanbanOutProcessStep || 'KANBAN-OUT';
    const parsedPickSlot = compartmentNumber != null && String(compartmentNumber).trim() !== ''
        ? parseInt(compartmentNumber, 10)
        : null;
    const resolvedPickSlotFallback = Number.isInteger(parsedPickSlot) ? parsedPickSlot : null;
    let hu = null;
    let compartment = null;

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();

    const logPickScanFailure = async (payload) => {
        try {
            if (payload.status === 'FAILED') {
                await db.log.create({
                    entity_number: payload.entity_number || serial_number || 'UNKNOWN',
                    activity: payload.activity || 'FETCH_DETAILS',
                    status: 'FAILED',
                    message: typeof payload.message === 'string' ? payload.message.slice(0, 250) : (payload.activity || ''),
                    logged_by: req.user?.user_id || req.user?.id || 'SYSTEM',
                    log_date_time: new Date(),
                    process_id,
                    log_type: 'PICK_PROCESS',
                    hu_id: hu?.hu_id || (huId ? String(huId).trim() : null),
                    compartment_number: compartment?.compartment_number ?? resolvedPickSlotFallback,
                });
            }
        } catch (_) { }
    };

    const sendEvent = (payload) => {
        if (!res.writableEnded && !res.destroyed) {
            try {
                res.write('data: ' + JSON.stringify({ process_id, entity_number: serial_number, ...payload }) + '\n\n');
                if (typeof res.flush === 'function') res.flush();
            } catch (_) { }
        }
        logPickScanFailure(payload);
    };

    try {
        if (!serial_number) {
            sendEvent({ activity: 'FETCH_DETAILS', status: 'FAILED', message: 'Serial number is required.' });
            return res.end();
        }

        hu = await db.handling_unit.findOne({ where: { hu_id: huId } });
        if (!hu) {
            sendEvent({ activity: 'FETCH_DETAILS', status: 'FAILED', message: `Handling unit ${huId} not found.` });
            return res.end();
        }

        // Find compartment by compartmentNumber or by serialNumber
        if (compartmentNumber) {
            compartment = await db.compartment.findOne({
                where: { handling_unit_id: hu.id, compartment_number: parseInt(compartmentNumber, 10) }
            });
            if (!compartment) {
                sendEvent({ activity: 'FETCH_DETAILS', status: 'FAILED', message: `Compartment #${compartmentNumber} not found in this bin.` });
                return res.end();
            }
            if (compartment.status !== 'OCCUPIED') {
                sendEvent({ activity: 'FETCH_DETAILS', status: 'FAILED', message: `Compartment #${compartmentNumber} is already EMPTY.` });
                return res.end();
            }
            if (compartment.serial_number && compartment.serial_number.toLowerCase() !== serial_number.toLowerCase()) {
                sendEvent({ activity: 'FETCH_DETAILS', status: 'FAILED', message: `Scanned serial ${serial_number} does not match serial seated in compartment #${compartmentNumber} (${compartment.serial_number}).` });
                return res.end();
            }
        } else {
            compartment = await db.compartment.findOne({
                where: {
                    handling_unit_id: hu.id,
                    serial_number: serial_number,
                    status: 'OCCUPIED'
                }
            });
            if (!compartment) {
                sendEvent({ activity: 'FETCH_DETAILS', status: 'FAILED', message: `Serial ${serial_number} not found in any occupied compartment of this bin.` });
                return res.end();
            }
        }

        // Step 1: FETCH_DETAILS (Verify Board in MES)
        sendEvent({ activity: 'FETCH_DETAILS', status: 'IN_PROGRESS', message: `Verifying board history for serial ${serial_number}...`, completed: false });
        const boardHistoryResponse = await getBoardHistory(serial_number);
        if (boardHistoryResponse?.isError) {
            sendEvent({ activity: 'FETCH_DETAILS', status: 'FAILED', message: `Board History API Failed. ${boardHistoryResponse?.error?.message ? `(${boardHistoryResponse?.error?.message})` : ''}` });
            return res.end();
        }
        sendEvent({ activity: 'FETCH_DETAILS', status: 'SUCCESS', message: `Board history verified in MES.`, completed: true });

        // Step 2: CHECK_STATUS (PV Status Check for KANBAN-OUT)
        sendEvent({ activity: 'CHECK_STATUS', status: 'IN_PROGRESS', message: `Checking PV status for ${pickProcessStep}...`, completed: false });
        const pvStatusResponse = await getPVStatusCheck(serial_number, pickProcessStep);
        if (pvStatusResponse?.isError) {
            sendEvent({ activity: 'CHECK_STATUS', status: 'FAILED', message: `PV Status API Failed: ${pvStatusResponse?.error?.message || ''}` });
            return res.end();
        }
        if (pvStatusResponse !== 'PASS') {
            sendEvent({ activity: 'CHECK_STATUS', status: 'FAILED', message: `PV Status check failed: ${pvStatusResponse}` });
            return res.end();
        }
        sendEvent({ activity: 'CHECK_STATUS', status: 'SUCCESS', message: `PV Status check PASSED.`, completed: true });

        // Step 3: PASS_FAIL (MES WIP & Hold Excel Status)
        sendEvent({ activity: 'PASS_FAIL', status: 'IN_PROGRESS', message: `Checking MES WIP & Hold status...`, completed: false });
        const [wipResponse, excelHold, compPutRecord] = await Promise.all([
            getWipBySerialNumber(serial_number),
            lookupHoldSerial(serial_number, { refreshIfStale: true }),
            db.put.findOne({ where: { compartment_id: compartment.id } }),
        ]);
        if (wipResponse?.isError) {
            sendEvent({ activity: 'PASS_FAIL', status: 'FAILED', message: `WIP API Failed: ${wipResponse?.error?.message || ''}` });
            return res.end();
        }
        const isMesHold = Boolean(wipResponse.data?.CurrentlyOnHold);
        const isExcelHold = Boolean(excelHold?.isHold);
        const isDbHold = compPutRecord?.pick_status === 'HOLD';
        const isPickHold = isMesHold || isExcelHold || isDbHold;
        const pickHoldReason = isPickHold
            ? (isExcelHold
                ? (excelHold.holdReason || 'On Hold in Excel')
                : (compPutRecord?.hold_reason || (isMesHold ? 'On Hold in MES' : 'On Hold')))
            : null;
        const pickHoldSource = isPickHold
            ? (isExcelHold && isMesHold ? 'EXCEL+MES' : isExcelHold ? 'EXCEL' : isMesHold ? 'MES' : (compPutRecord?.hold_source || null))
            : null;
        const pickHoldType = isPickHold ? (isExcelHold ? (excelHold.holdType || null) : (compPutRecord?.hold_type || null)) : null;

        if (isPickHold && compPutRecord && (isMesHold || isExcelHold)) {
            await compPutRecord.update({
                hold_reason: pickHoldReason,
                hold_source: pickHoldSource,
                ...(excelHold ? {
                    hold_excel_status: excelHold.holdStatus || 'On Hold',
                    hold_type: pickHoldType,
                    hold_file_name: excelHold.sourceFile || null,
                } : {}),
                hold_updated_at: new Date(),
            });
        }
        const modelNumber = wipResponse.data?.Part_Number || wipResponse.data?.PartNumber || compartment.material_name || serial_number;
        sendEvent({
            activity: 'PASS_FAIL',
            status: 'SUCCESS',
            is_hold: isPickHold,
            hold_reason: pickHoldReason,
            hold_source: pickHoldSource,
            hold_type: pickHoldType,
            message: isPickHold
                ? `HOLD serial allowed for PICK (${pickHoldSource}): ${pickHoldReason}. Model: ${modelNumber}`
                : `WIP Hold check PASSED. Model: ${modelNumber}`,
            completed: true
        });

        // Step 4: FILE_GENERATED (Update MES Kanban & Pick from Bin)
        sendEvent({ activity: 'FILE_GENERATED', status: 'IN_PROGRESS', message: `Updating MES Kanban board history to ${pickProcessStep}...`, completed: false });
        const updateResponse = await updateBoardHistory({
            serialNumber: serial_number,
            processName: pickProcessStep,
            userId: req.user?.user_id || 'SYSTEM',
            startTime: startTime,
            endTime: moment().format('MM/DD/YYYY hh:mm:ss A'),
            result: 'P'
        });
        if (updateResponse?.isError) {
            sendEvent({ activity: 'FILE_GENERATED', status: 'FAILED', message: `Failed to update MES Kanban history: ${updateResponse?.error?.message || ''}` });
            return res.end();
        }

        // Calculate 2-digit sequential order run for this model (e.g. SFG001970-PICK-01, SFG001970-PICK-02...)
        const existingPickCount = await db.files.count({
            where: {
                name: { [Op.like]: `PICK_${modelNumber}_%` }
            }
        });
        const pickSeq = String(existingPickCount + 1).padStart(2, '0');
        const pickOrderNumber = `${modelNumber}-PICK-${pickSeq}`;

        // Generate Kardex pick order text file in model-centric format: <MODEL>-PICK-<01>|serial|model|1
        const genFileName = `PICK_${modelNumber}_${pickSeq}_${Date.now()}.txt`;
        const dirPath = process.env.Pick_Text_File_Path || path.join('uploads', 'files', 'pick');
        fs.mkdirSync(dirPath, { recursive: true });
        const filePath = path.join(dirPath, genFileName);
        const fileContent = `${pickOrderNumber}|${serial_number}|${modelNumber}|1|${hu.hu_id}|1`;
        fs.writeFileSync(filePath, fileContent, 'ascii');

        const uploadDir = getMonthlyUploadDir(path.join('uploads', 'files', 'pick'));
        fs.mkdirSync(uploadDir, { recursive: true });
        const uploadFilePath = path.join(uploadDir, genFileName);
        if (path.resolve(filePath) !== path.resolve(uploadFilePath)) {
            fs.writeFileSync(uploadFilePath, fileContent, 'ascii');
        }
        const fileStats = fs.statSync(uploadFilePath);

        const newFile = await db.files.create({
            name: genFileName,
            size: fileStats.size,
            type: 'text/plain',
            path: uploadFilePath,
            created_by: req.user?.id,
            updated_by: req.user?.id
        });

        // Update put record to PICKED
        await db.put.update(
            { pick_status: 'PICKED', process_status: pickProcessStep },
            { where: { compartment_id: compartment.id } }
        );

        const compNumber = compartment.compartment_number;

        await recordKanbanTransaction({
            event_type: pickProcessStep,
            event_at: new Date(),
            serial_number,
            model_number: modelNumber,
            revision: compPutRecord?.revision || null,
            batch_id: compPutRecord?.batch_id || null,
            family_text: compPutRecord?.family_text || null,
            hu_id: hu.hu_id,
            compartment_number: compNumber,
            operator_id: req.user?.user_id || (req.user?.id ? String(req.user.id) : 'SYSTEM'),
            put_id: compPutRecord?.id || null,
            source_flow: 'HU_PICK_SCAN',
        });

        // Preserve serial_number and material_name so the UI and Kardex pick order show the PICKED parts
        await compartment.update({
            status: 'EMPTY',
            serial_number: serial_number,
            material_name: modelNumber,
            allocated_at: new Date(),
            allocated_by: req.user?.id || 'SYSTEM'
        });

        const newHuStatus = await recalcHUStatus(hu.id);

        const remainingOccupied = await db.compartment.count({
            where: { handling_unit_id: hu.id, status: 'OCCUPIED' }
        });

        if (remainingOccupied === 0) {
            await hu.update({
                last_transaction: 'MATERIAL_PICK',
                storage_status: 'OUTSIDE_KARDEX'
            });
        } else {
            await hu.update({
                last_transaction: 'MATERIAL_PICK'
            });
        }

        // Log transaction
        await db.log.create({
            entity_number: serial_number,
            activity: 'FILE_GENERATED',
            status: 'SUCCESS',
            message: `Serial ${serial_number} picked from compartment #${compNumber} of Bin ${hu.hu_id}.`,
            log_type: 'PICK_PROCESS',
            process_id,
            hu_id: hu.hu_id,
            compartment_number: compNumber,
        }).catch(() => { });

        sendEvent({
            activity: 'FILE_GENERATED',
            status: 'SUCCESS',
            message: isPickHold
                ? `HOLD Serial ${serial_number} allowed & picked from compartment #${compNumber} (${pickHoldReason}).`
                : `Serial ${serial_number} successfully validated & picked from compartment #${compNumber}.`,
            completed: true,
            is_hold: isPickHold,
            hold_reason: pickHoldReason,
            hold_source: pickHoldSource,
            hold_type: pickHoldType,
            compartment_number: compNumber,
            serial_number,
            model_number: modelNumber,
            remaining_occupied: remainingOccupied,
            hu_status: newHuStatus,
            all_empty: remainingOccupied === 0
        });

        return res.end();
    } catch (err) {
        sendEvent({
            activity: 'FILE_GENERATED',
            status: 'FAILED',
            message: err?.message || String(err)
        });
        return res.end();
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /:huId/send-pick-to-kardex
// Generates Kardex pick file for all picked parts in this HU and finalizes them
// ─────────────────────────────────────────────────────────────────────────────
exports.sendPickToKardex = asyncHandler(async (req, res) => {
    const { huId } = req.params;
    const hu = await db.handling_unit.findOne({
        where: { hu_id: huId },
        include: [{ model: db.bin_type }]
    });
    if (!hu) return res.status(404).json({ error: 'Handling unit not found.' });

    // Find all picked puts for this HU that have not yet had a Kardex pick file generated (active compartment still assigned)
    const pickedPuts = await db.put.findAll({
        where: {
            handling_unit_id: hu.id,
            pick_status: 'PICKED',
            compartment_id: { [Op.ne]: null }
        }
    });

    if (!pickedPuts || pickedPuts.length === 0) {
        return res.status(400).json({ error: 'No picked parts found in this Handling Unit to send to Kardex.' });
    }

    // Build Kardex Pick Order content: <MODEL>-PICK-<01>|serial|model|1|binName|totalCount
    const modelOrderMap = new Map();
    const totalCount = pickedPuts.length;
    const lines = [];
    for (const pt of pickedPuts) {
        const mNum = pt.model_number || 'MODEL';
        if (!modelOrderMap.has(mNum)) {
            const existingPickCount = await db.files.count({
                where: {
                    name: { [Op.like]: `PICK_${mNum}_%` }
                }
            });
            const pickSeq = String(existingPickCount + 1).padStart(2, '0');
            modelOrderMap.set(mNum, `${mNum}-PICK-${pickSeq}`);
        }
        const pickOrderNumber = modelOrderMap.get(mNum);
        lines.push(`${pickOrderNumber}|${pt.serial_number}|${mNum}|1|${hu.hu_id}|${totalCount}`);
    }
    const fileContent = lines.join('\r\n');
    const timestamp = Date.now();
    const fileName = `KARDEX_PICK_${hu.hu_id}_${timestamp}.txt`;

    // Save a local copy in uploads first to ensure data persistence
    const uploadDir = getMonthlyUploadDir(path.join('uploads', 'files', 'pick'));
    fs.mkdirSync(uploadDir, { recursive: true });
    const uploadFilePath = path.join(uploadDir, fileName);
    fs.writeFileSync(uploadFilePath, fileContent, 'ascii');

    // Also write to configured network drive path if available (with fallback protection)
    if (process.env.Pick_Text_File_Path) {
        try {
            fs.mkdirSync(process.env.Pick_Text_File_Path, { recursive: true });
            fs.writeFileSync(path.join(process.env.Pick_Text_File_Path, fileName), fileContent, 'ascii');
        } catch (netErr) {
            console.warn(`[KARDEX] Could not write to network Pick_Text_File_Path: ${netErr.message}. Local copy preserved.`);
        }
    }
    const fileStats = fs.statSync(uploadFilePath);

    const fileRecord = await db.files.create({
        name: fileName,
        size: fileStats.size,
        type: 'text/plain',
        path: uploadFilePath,
        created_by: req.user?.id || 'SYSTEM',
        updated_by: req.user?.id || 'SYSTEM'
    });

    // Mark puts as downloaded with this file AND unlink compartment_id so compartment is completely free
    const putIds = pickedPuts.map(p => p.id);
    await db.put.update(
        { text_file_downloaded: true, text_file_id: fileRecord.id, compartment_id: null },
        { where: { id: putIds } }
    );

    // Finalize the picked compartments by clearing serials now that Kardex file is generated
    const compIds = pickedPuts.map(p => p.compartment_id).filter(Boolean);
    const pickedSerials = pickedPuts.map(p => p.serial_number).filter(Boolean);
    const compConditions = [];
    if (compIds.length > 0) compConditions.push({ id: { [Op.in]: compIds } });
    if (pickedSerials.length > 0) compConditions.push({ handling_unit_id: hu.id, serial_number: { [Op.in]: pickedSerials } });

    if (compConditions.length > 0) {
        await db.compartment.update({
            status: 'EMPTY',
            serial_number: null,
            material_name: null,
            allocated_at: null,
            allocated_by: null
        }, {
            where: { [Op.or]: compConditions }
        });
    }

    const newHuStatus = await recalcHUStatus(hu.id);
    if (newHuStatus === 'EMPTY') {
        await hu.update({
            last_transaction: 'MATERIAL_PICK',
            storage_status: 'OUTSIDE_KARDEX'
        });
    } else {
        await hu.update({
            last_transaction: 'MATERIAL_PICK'
        });
    }

    return res.status(200).json({
        message: `Successfully generated Kardex Pick Order file for ${pickedPuts.length} part(s).`,
        fileName,
        lineCount: pickedPuts.length,
        fileId: fileRecord.id
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// GET or POST /:huId/hu-pick-download
// Downloads the generated HU Pick text file for a handling unit
// ─────────────────────────────────────────────────────────────────────────────
exports.downloadHUPickFile = asyncHandler(async (req, res) => {
    const { huId } = req.params;
    const hu = await db.handling_unit.findOne({ where: { hu_id: huId } });
    if (!hu) return res.status(404).json({ error: 'Handling unit not found.' });

    // Look up the most recent HU pick file in db.files
    const file = await db.files.findOne({
        where: {
            name: { [Op.like]: `HU_PICK_${hu.hu_id}_%` }
        },
        order: [['created_date_time', 'DESC']]
    });

    const fileName = file?.name || `HU_PICK_${hu.hu_id}.txt`;
    const candidatePaths = [
        file?.path ? path.resolve(file.path) : null,
        path.resolve('uploads', 'files', 'pick', fileName),
        process.env.Pick_Text_File_Path ? path.resolve(process.env.Pick_Text_File_Path, fileName) : null
    ].filter(Boolean);

    const filePath = candidatePaths.find(p => fs.existsSync(p));
    if (!filePath) {
        return res.status(404).json({ error: 'HU pick file not found on server.' });
    }

    res.setHeader('File-Name', encodeURIComponent(fileName));
    res.download(filePath, fileName, (err) => {
        if (err && !res.headersSent) {
            res.status(500).json({ error: 'Error downloading HU pick file.' });
        }
    });
});
