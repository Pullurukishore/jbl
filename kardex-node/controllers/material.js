const asyncHandler = require('express-async-handler');
const db = require('../models');
const { Op } = require('sequelize');

const MATERIAL_STATS_CACHE_TTL_MS = 30000;
let materialStatsCache = null;
let pendingMaterialStatsRequest = null;

const origPutFindOne = db.put.findOne;
const origPutAggregate = db.put.aggregate;

function isUsingNativeMaterialModels() {
    return db.put.findOne === origPutFindOne && db.put.aggregate === origPutAggregate;
}

function clearMaterialStatsCache() {
    materialStatsCache = null;
}

/**
 * GET /api/material/stats
 * Aggregate overview KPIs for Materials
 */
exports.getMaterialStats = asyncHandler(async (req, res) => {
    try {
        const forceRefresh = req.query?.forceRefresh === 'true' || req.body?.forceRefresh === true;
        const canUseCache = isUsingNativeMaterialModels() && !forceRefresh;
        if (canUseCache) {
            if (materialStatsCache && materialStatsCache.expiresAt > Date.now()) {
                return res.status(200).json(materialStatsCache.payload);
            }
            if (pendingMaterialStatsRequest) {
                const payload = await pendingMaterialStatsRequest;
                return res.status(200).json(payload);
            }
        }

        const computeStats = async () => {
            const [summaryRow, activeBinsCount] = await Promise.all([
                db.put.findOne({
                    attributes: [
                        [db.sequelize.fn('COUNT', db.sequelize.fn('DISTINCT', db.sequelize.col('model_number'))), 'totalMaterials'],
                        [db.sequelize.fn('COUNT', db.sequelize.col('id')), 'totalUnits'],
                        [db.sequelize.literal("COALESCE(SUM(CASE WHEN pick_status = 'AVAILABLE' THEN 1 ELSE 0 END), 0)"), 'totalAvailable'],
                        [db.sequelize.literal("COALESCE(SUM(CASE WHEN pick_status = 'HOLD' THEN 1 ELSE 0 END), 0)"), 'totalHold'],
                        [db.sequelize.literal("COALESCE(SUM(CASE WHEN pick_status = 'PICKED' THEN 1 ELSE 0 END), 0)"), 'totalPicked'],
                    ],
                    raw: true,
                }),
                db.put.aggregate('handling_unit_id', 'count', {
                    distinct: true,
                    where: {
                        handling_unit_id: { [Op.ne]: null },
                        pick_status: { [Op.in]: ['AVAILABLE', 'HOLD'] }
                    }
                }),
            ]);

            return {
                totalMaterials: parseInt(summaryRow?.totalMaterials || 0, 10) || 0,
                totalAvailable: parseInt(summaryRow?.totalAvailable || 0, 10) || 0,
                totalHold: parseInt(summaryRow?.totalHold || 0, 10) || 0,
                totalPicked: parseInt(summaryRow?.totalPicked || 0, 10) || 0,
                totalUnits: parseInt(summaryRow?.totalUnits || 0, 10) || 0,
                activeBinsCount: parseInt(activeBinsCount || 0, 10) || 0
            };
        };

        let responsePayload;
        if (canUseCache) {
            const promise = computeStats();
            pendingMaterialStatsRequest = promise;
            try {
                responsePayload = await promise;
                materialStatsCache = {
                    payload: responsePayload,
                    expiresAt: Date.now() + MATERIAL_STATS_CACHE_TTL_MS,
                };
            } finally {
                pendingMaterialStatsRequest = null;
            }
        } else {
            responsePayload = await computeStats();
        }

        return res.status(200).json(responsePayload);
    } catch (err) {
        console.error('getMaterialStats error:', err);
        return res.status(500).json({ error: err.message || 'Failed to fetch material stats.' });
    }
});

/**
 * POST /api/material/summary
 * Search & paginated aggregation by material/model_number
 */
exports.getMaterialSummary = asyncHandler(async (req, res) => {
    try {
        const {
            search = '',
            statusFilter = 'ALL',
            page = 1,
            size = 15,
            sortField = 'model_number',
            sortDirection = 'ASC'
        } = req.body || {};

        const pageNum = Math.max(1, parseInt(page, 10));
        const pageSize = Math.max(1, parseInt(size, 10));
        const offset = (pageNum - 1) * pageSize;

        // Base where condition for puts
        const whereClause = {};
        if (search && search.trim() !== '') {
            const trimmed = search.trim();
            const likeOp = Op.iLike ? Op.iLike : Op.like;
            whereClause[Op.or] = [
                { model_number: { [likeOp]: `%${trimmed}%` } },
                { serial_number: { [likeOp]: `%${trimmed}%` } },
                { revision: { [likeOp]: `%${trimmed}%` } },
                { batch_id: { [likeOp]: `%${trimmed}%` } },
                { family_text: { [likeOp]: `%${trimmed}%` } }
            ];
        }

        const dialect = db.sequelize.getDialect();
        const safeDir = String(sortDirection || 'ASC').toUpperCase() === 'DESC' ? 'DESC' : 'ASC';
        let pagedData = [];
        let totalItems = 0;

        if (dialect === 'postgres') {
            const opts = {
                attributes: ['id'],
                where: whereClause,
            };
            const fullSelect = db.sequelize.dialect.queryGenerator
                .selectQuery('put', opts, db.put)
                .replace(/;\s*$/, '');
            const fromWhereMatch = fullSelect.match(/\bFROM\b[\s\S]*$/i);
            const fromWhereSql = fromWhereMatch ? fromWhereMatch[0] : 'FROM "put"';

            let havingSql = '';
            if (statusFilter && statusFilter !== 'ALL') {
                if (statusFilter === 'HOLD') {
                    havingSql = `HAVING COUNT(CASE WHEN pick_status = 'HOLD' THEN 1 ELSE NULL END) > 0`;
                } else if (statusFilter === 'OUT_OF_STOCK') {
                    havingSql = `HAVING COUNT(CASE WHEN pick_status = 'AVAILABLE' THEN 1 ELSE NULL END) = 0`;
                } else if (statusFilter === 'LOW_STOCK') {
                    havingSql = `HAVING COUNT(CASE WHEN pick_status = 'AVAILABLE' THEN 1 ELSE NULL END) > 0 AND COUNT(CASE WHEN pick_status = 'AVAILABLE' THEN 1 ELSE NULL END) <= 5`;
                } else if (statusFilter === 'IN_STOCK') {
                    havingSql = `HAVING COUNT(CASE WHEN pick_status = 'AVAILABLE' THEN 1 ELSE NULL END) > 5`;
                } else {
                    havingSql = 'HAVING FALSE';
                }
            }

            const orderMap = {
                model_number: `LOWER(g.model_number) ${safeDir}, g.model_number ${safeDir}`,
                total_count: `g.total_count ${safeDir}, LOWER(g.model_number) ASC`,
                available_count: `g.available_count ${safeDir}, LOWER(g.model_number) ASC`,
                hold_count: `g.hold_count ${safeDir}, LOWER(g.model_number) ASC`,
                picked_count: `g.picked_count ${safeDir}, LOWER(g.model_number) ASC`,
                last_scanned_at: `g.last_scanned_at ${safeDir} NULLS LAST, LOWER(g.model_number) ASC`,
                first_scanned_at: `g.first_scanned_at ${safeDir} NULLS LAST, LOWER(g.model_number) ASC`,
                status: `(CASE WHEN g.available_count = 0 THEN 'OUT_OF_STOCK' WHEN g.available_count <= 5 THEN 'LOW_STOCK' ELSE 'IN_STOCK' END) ${safeDir}, LOWER(g.model_number) ASC`,
            };
            const orderBySql = orderMap[sortField] || orderMap.model_number;

            const groupedCteSql = `
                WITH grouped AS (
                    SELECT
                        model_number,
                        COUNT(id)::int AS total_count,
                        COUNT(CASE WHEN pick_status = 'AVAILABLE' THEN 1 ELSE NULL END)::int AS available_count,
                        COUNT(CASE WHEN pick_status = 'HOLD' THEN 1 ELSE NULL END)::int AS hold_count,
                        COUNT(CASE WHEN pick_status = 'PICKED' THEN 1 ELSE NULL END)::int AS picked_count,
                        MAX(scanned_at) AS last_scanned_at,
                        MIN(scanned_at) AS first_scanned_at
                    ${fromWhereSql}
                    GROUP BY model_number
                    ${havingSql}
                )
            `;

            const [pgRows] = await db.sequelize.query(
                `
                    ${groupedCteSql},
                    counted AS (
                        SELECT COUNT(*)::int AS total_items FROM grouped
                    )
                    SELECT g.*, c.total_items
                    FROM grouped g
                    CROSS JOIN counted c
                    ORDER BY ${orderBySql}
                    LIMIT :limit OFFSET :offset
                `,
                {
                    replacements: { limit: pageSize, offset },
                }
            );

            if (pgRows && pgRows.length > 0) {
                totalItems = parseInt(pgRows[0].total_items || 0, 10) || 0;
                pagedData = pgRows.map((r) => {
                    const available = parseInt(r.available_count || 0, 10);
                    const hold = parseInt(r.hold_count || 0, 10);
                    const picked = parseInt(r.picked_count || 0, 10);
                    const total = parseInt(r.total_count || 0, 10);
                    let status = 'IN_STOCK';
                    if (available === 0) status = 'OUT_OF_STOCK';
                    else if (available <= 5) status = 'LOW_STOCK';

                    return {
                        model_number: r.model_number,
                        total_count: total,
                        available_count: available,
                        hold_count: hold,
                        picked_count: picked,
                        last_scanned_at: r.last_scanned_at,
                        first_scanned_at: r.first_scanned_at,
                        status,
                    };
                });
            } else if (pageNum > 1) {
                const [countRows] = await db.sequelize.query(
                    `
                        ${groupedCteSql}
                        SELECT COUNT(*)::int AS total_items FROM grouped
                    `
                );
                totalItems = parseInt(countRows?.[0]?.total_items || 0, 10) || 0;
            }
        } else {
            // Portable JS fallback for non-PostgreSQL dialects (SQLite / MySQL)
            const rows = await db.put.findAll({
                attributes: [
                    'model_number',
                    [db.sequelize.fn('COUNT', db.sequelize.col('id')), 'total_count'],
                    [
                        db.sequelize.literal("COUNT(CASE WHEN pick_status = 'AVAILABLE' THEN 1 ELSE NULL END)"),
                        'available_count'
                    ],
                    [
                        db.sequelize.literal("COUNT(CASE WHEN pick_status = 'HOLD' THEN 1 ELSE NULL END)"),
                        'hold_count'
                    ],
                    [
                        db.sequelize.literal("COUNT(CASE WHEN pick_status = 'PICKED' THEN 1 ELSE NULL END)"),
                        'picked_count'
                    ],
                    [db.sequelize.fn('MAX', db.sequelize.col('scanned_at')), 'last_scanned_at'],
                    [db.sequelize.fn('MIN', db.sequelize.col('scanned_at')), 'first_scanned_at']
                ],
                where: whereClause,
                group: ['model_number'],
                raw: true
            });

            let enriched = rows.map(r => {
                const available = parseInt(r.available_count || 0, 10);
                const hold = parseInt(r.hold_count || 0, 10);
                const picked = parseInt(r.picked_count || 0, 10);
                const total = parseInt(r.total_count || 0, 10);

                let status = 'IN_STOCK';
                if (available === 0) {
                    status = 'OUT_OF_STOCK';
                } else if (available > 0 && available <= 5) {
                    status = 'LOW_STOCK';
                }

                return {
                    model_number: r.model_number,
                    total_count: total,
                    available_count: available,
                    hold_count: hold,
                    picked_count: picked,
                    last_scanned_at: r.last_scanned_at,
                    first_scanned_at: r.first_scanned_at,
                    status
                };
            });

            if (statusFilter && statusFilter !== 'ALL') {
                if (statusFilter === 'HOLD') {
                    enriched = enriched.filter(m => m.hold_count > 0);
                } else {
                    enriched = enriched.filter(m => m.status === statusFilter);
                }
            }

            enriched.sort((a, b) => {
                let valA = a[sortField];
                let valB = b[sortField];

                if (typeof valA === 'string') {
                    valA = valA.toLowerCase();
                    valB = (valB || '').toLowerCase();
                    return safeDir === 'DESC'
                        ? valB.localeCompare(valA)
                        : valA.localeCompare(valB);
                }

                if (valA instanceof Date || (typeof valA === 'string' && Date.parse(valA))) {
                    valA = new Date(valA).getTime();
                    valB = new Date(valB).getTime();
                }

                valA = valA || 0;
                valB = valB || 0;
                return safeDir === 'DESC' ? valB - valA : valA - valB;
            });

            totalItems = enriched.length;
            pagedData = enriched.slice(offset, offset + pageSize);
        }

        const totalPages = Math.ceil(totalItems / pageSize) || 1;

        // Fetch active Handling Units for these model numbers on this page
        const pagedModelNumbers = pagedData.map(d => d.model_number);
        if (pagedModelNumbers.length > 0) {
            const activeHUs = await db.put.findAll({
                attributes: ['model_number'],
                where: {
                    model_number: { [Op.in]: pagedModelNumbers },
                    pick_status: { [Op.in]: ['AVAILABLE', 'HOLD'] },
                    handling_unit_id: { [Op.ne]: null }
                },
                include: [{
                    model: db.handling_unit,
                    attributes: ['id', 'hu_id', 'storage_status']
                }],
                group: ['put.model_number', 'handling_unit.id', 'handling_unit.hu_id', 'handling_unit.storage_status'],
                raw: true,
                nest: true
            });

            // Group HUs by model_number
            const huMap = {};
            activeHUs.forEach(item => {
                if (!huMap[item.model_number]) {
                    huMap[item.model_number] = [];
                }
                const huId = item.handling_unit?.hu_id;
                if (huId && !huMap[item.model_number].includes(huId)) {
                    huMap[item.model_number].push(huId);
                }
            });

            pagedData.forEach(item => {
                item.handling_units = huMap[item.model_number] || [];
                item.hu_count = item.handling_units.length;
            });

            // Fetch distinct Revision, Batch ID, and Family Text per model on this page
            const metaRows = await db.put.findAll({
                attributes: ['model_number', 'revision', 'batch_id', 'family_text'],
                where: {
                    model_number: { [Op.in]: pagedModelNumbers },
                    [Op.or]: [
                        { revision: { [Op.ne]: null } },
                        { batch_id: { [Op.ne]: null } },
                        { family_text: { [Op.ne]: null } }
                    ]
                },
                group: ['model_number', 'revision', 'batch_id', 'family_text'],
                raw: true
            });

            const metaMap = {};
            metaRows.forEach(r => {
                if (!metaMap[r.model_number]) {
                    metaMap[r.model_number] = { rev: new Set(), batch: new Set(), family: new Set() };
                }
                if (r.revision && String(r.revision).trim()) metaMap[r.model_number].rev.add(String(r.revision).trim());
                if (r.batch_id && String(r.batch_id).trim()) metaMap[r.model_number].batch.add(String(r.batch_id).trim());
                if (r.family_text && String(r.family_text).trim()) metaMap[r.model_number].family.add(String(r.family_text).trim());
            });

            pagedData.forEach(item => {
                const m = metaMap[item.model_number];
                const revisions = m ? Array.from(m.rev) : [];
                const batch_ids = m ? Array.from(m.batch) : [];
                const families = m ? Array.from(m.family) : [];
                item.revisions = revisions;
                item.batch_ids = batch_ids;
                item.families = families;
                item.revision = revisions.length > 0 ? revisions.join(', ') : null;
                item.batch_id = batch_ids.length > 0 ? batch_ids.join(', ') : null;
                item.family_text = families.length > 0 ? families.join(', ') : null;
            });
        }

        return res.status(200).json({
            data: pagedData,
            totalItems,
            totalPages,
            page: pageNum,
            size: pageSize
        });
    } catch (err) {
        console.error('getMaterialSummary error:', err);
        return res.status(500).json({ error: err.message || 'Failed to fetch material summary.' });
    }
});

/**
 * GET /api/material/:modelNumber/details
 * Deep breakdown of a specific material: stock counts, bin locations, and compartments
 */
exports.getMaterialDetails = asyncHandler(async (req, res) => {
    try {
        const { modelNumber } = req.params;
        if (!modelNumber) {
            return res.status(400).json({ error: 'Model number is required.' });
        }

        // 1. Fast SQL aggregation for counts (never loads thousands of historical picked rows into memory)
        const counts = await db.put.findAll({
            where: { model_number: modelNumber },
            attributes: [
                [db.sequelize.fn('COUNT', db.sequelize.col('id')), 'total_count'],
                [db.sequelize.literal("COUNT(CASE WHEN pick_status = 'AVAILABLE' THEN 1 END)"), 'available_count'],
                [db.sequelize.literal("COUNT(CASE WHEN pick_status = 'HOLD' THEN 1 END)"), 'hold_count'],
                [db.sequelize.literal("COUNT(CASE WHEN pick_status = 'PICKED' THEN 1 END)"), 'picked_count']
            ],
            raw: true
        });

        const totalCount = parseInt(counts[0]?.total_count || 0, 10);
        if (totalCount === 0) {
            return res.status(404).json({ error: `Material ${modelNumber} not found.` });
        }

        const availableCount = parseInt(counts[0]?.available_count || 0, 10);
        const holdCount = parseInt(counts[0]?.hold_count || 0, 10);
        const pickedCount = parseInt(counts[0]?.picked_count || 0, 10);

        // 2. Fetch only ACTIVE units (AVAILABLE or HOLD) with bin and compartment locations
        const activeUnits = await db.put.findAll({
            where: {
                model_number: modelNumber,
                pick_status: { [Op.in]: ['AVAILABLE', 'HOLD'] }
            },
            include: [
                {
                    model: db.handling_unit,
                    attributes: ['id', 'hu_id', 'storage_status', 'hu_status']
                },
                {
                    model: db.compartment,
                    attributes: ['id', 'compartment_number', 'status']
                }
            ],
            order: [['scanned_at', 'DESC']],
            raw: true,
            nest: true
        });

        const binMap = {};
        activeUnits.forEach(p => {
            if (p.handling_unit?.hu_id) {
                const huId = p.handling_unit.hu_id;
                if (!binMap[huId]) {
                    binMap[huId] = {
                        hu_id: huId,
                        storage_status: p.handling_unit.storage_status,
                        hu_status: p.handling_unit.hu_status,
                        units: []
                    };
                }
                binMap[huId].units.push({
                    serial_number: p.serial_number,
                    revision: p.revision || null,
                    batch_id: p.batch_id || null,
                    family_text: p.family_text || null,
                    compartment_number: p.compartment?.compartment_number || 'N/A',
                    pick_status: p.pick_status,
                    hold_reason: p.hold_reason || null,
                    hold_source: p.hold_source || null,
                    pv_status: p.pv_status
                });
            }
        });

        const locations = Object.values(binMap);

        // 3. Fetch top 100 most recent serials for the preview sample
        const sampleUnits = await db.put.findAll({
            where: { model_number: modelNumber },
            include: [
                { model: db.handling_unit, attributes: ['hu_id'] },
                { model: db.compartment, attributes: ['compartment_number'] }
            ],
            order: [['scanned_at', 'DESC']],
            limit: 100,
            raw: true,
            nest: true
        });

        return res.status(200).json({
            model_number: modelNumber,
            total_count: totalCount,
            available_count: availableCount,
            hold_count: holdCount,
            picked_count: pickedCount,
            locations,
            serials_sample: sampleUnits.map(p => ({
                id: p.id,
                serial_number: p.serial_number,
                revision: p.revision || null,
                batch_id: p.batch_id || null,
                family_text: p.family_text || null,
                pv_status: p.pv_status,
                process_status: p.process_status,
                pick_status: p.pick_status,
                hold_reason: p.hold_reason || null,
                hold_source: p.hold_source || null,
                scanned_by: p.scanned_by,
                scanned_at: p.scanned_at,
                birth_date: p.birth_date,
                hu_id: p.handling_unit?.hu_id || null,
                compartment_number: p.compartment?.compartment_number || null
            }))
        });
    } catch (err) {
        console.error('getMaterialDetails error:', err);
        return res.status(500).json({ error: err.message || 'Failed to fetch material details.' });
    }
});

/**
 * POST /api/material/:modelNumber/serials
 * Paginated / searchable list of all serials for a material
 */
exports.getMaterialSerials = asyncHandler(async (req, res) => {
    try {
        const { modelNumber } = req.params;
        const {
            search = '',
            status = 'ALL',
            page = 1,
            size = 20
        } = req.body || {};

        const pageNum = Math.max(1, parseInt(page, 10));
        const pageSize = Math.max(1, parseInt(size, 10));
        const offset = (pageNum - 1) * pageSize;

        const where = {
            model_number: modelNumber
        };

        if (status && status !== 'ALL') {
            where.pick_status = status;
        }

        if (search && search.trim() !== '') {
            const trimmed = search.trim();
            const likeOp = Op.iLike ? Op.iLike : Op.like;
            where[Op.or] = [
                { serial_number: { [likeOp]: `%${trimmed}%` } },
                { revision: { [likeOp]: `%${trimmed}%` } },
                { batch_id: { [likeOp]: `%${trimmed}%` } },
                { family_text: { [likeOp]: `%${trimmed}%` } }
            ];
        }

        const { count, rows } = await db.put.findAndCountAll({
            where,
            include: [
                {
                    model: db.handling_unit,
                    attributes: ['id', 'hu_id', 'storage_status']
                },
                {
                    model: db.compartment,
                    attributes: ['id', 'compartment_number']
                }
            ],
            order: [['scanned_at', 'DESC']],
            limit: pageSize,
            offset,
            raw: true,
            nest: true
        });

        const formattedRows = rows.map(p => ({
            id: p.id,
            serial_number: p.serial_number,
            revision: p.revision || null,
            batch_id: p.batch_id || null,
            family_text: p.family_text || null,
            pv_status: p.pv_status,
            process_status: p.process_status,
            pick_status: p.pick_status,
            hold_reason: p.hold_reason || null,
            hold_source: p.hold_source || null,
            scanned_by: p.scanned_by,
            scanned_at: p.scanned_at,
            birth_date: p.birth_date,
            hu_id: p.handling_unit?.hu_id || null,
            compartment_number: p.compartment?.compartment_number || null
        }));

        return res.status(200).json({
            data: formattedRows,
            totalItems: count,
            totalPages: Math.ceil(count / pageSize) || 1,
            page: pageNum,
            size: pageSize
        });
    } catch (err) {
        console.error('getMaterialSerials error:', err);
        return res.status(500).json({ error: err.message || 'Failed to fetch material serials.' });
    }
});

exports._internals = {
    clearMaterialStatsCache,
};

