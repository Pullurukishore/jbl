const asyncHandler = require('express-async-handler');
const crypto = require('crypto');
const { once } = require('events');
const ExcelJS = require('exceljs');
const db = require('../models');
const { Op } = require('sequelize');
const { safeOrder } = require('../utils/sqlSecurity');
const { getStepMeta, parseFailureMessage } = require('../utils/failureReason');


exports.createLog = asyncHandler(async (req, res) => {
    try {
        const log = await db.log.create(req.body);
        res.status(201).json(log);
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});

exports.getByPutId = asyncHandler(async (req, res) => {
    const dialect = db.sequelize.getDialect();
    const uTable = dialect === 'postgres' ? '"user"' : 'user';
    const castText = dialect === 'postgres' ? '::TEXT' : '';

    const { putId } = req.body;
    const logs = await db.log.findAll({
        where: { put_id: putId, log_type: 'PUT_PROCESS' }, order: [['id', 'ASC']],
        attributes: {
            include: [
                [
                    db.sequelize.literal(
                        `(SELECT first_name FROM ${uTable} AS creator WHERE creator.id${castText} = log.logged_by)`
                    ),
                    'user_first_name',
                ],
                [
                    db.sequelize.literal(
                        `(SELECT last_name FROM ${uTable} AS creator WHERE creator.id${castText} = log.logged_by)`
                    ),
                    'user_last_name',
                ],
                [
                    db.sequelize.literal(
                        `(SELECT user_id FROM ${uTable} AS creator WHERE creator.id${castText} = log.logged_by)`
                    ),
                    'user_id',
                ],
            ],
        }
    });
    res.status(201).json(logs);
});

exports.getByPickId = asyncHandler(async (req, res) => {
    const dialect = db.sequelize.getDialect();
    const uTable = dialect === 'postgres' ? '"user"' : 'user';
    const castText = dialect === 'postgres' ? '::TEXT' : '';

    const { pickId } = req.body;
    const logs = await db.log.findAll({
        where: { pick_id: pickId, log_type: 'PICK_PROCESS' }, order: [['id', 'ASC']],
        attributes: {
            include: [
                [
                    db.sequelize.literal(
                        `(SELECT first_name FROM ${uTable} AS creator WHERE creator.id${castText} = log.logged_by)`
                    ),
                    'user_first_name',
                ],
                [
                    db.sequelize.literal(
                        `(SELECT last_name FROM ${uTable} AS creator WHERE creator.id${castText} = log.logged_by)`
                    ),
                    'user_last_name',
                ],
                [
                    db.sequelize.literal(
                        `(SELECT user_id FROM ${uTable} AS creator WHERE creator.id${castText} = log.logged_by)`
                    ),
                    'user_id',
                ],
            ],
        }
    });
    res.status(201).json(logs);
});

exports.getLastLogsByType = asyncHandler(async (req, res) => {
    try {
        const { entity_number, log_type } = req.body;

        if (!entity_number || !log_type) {
            return res.status(400).json({ error: 'No payload.' });
        }

        const latestLog = await db.log.findOne({
            where: {
                log_type,
                entity_number,
            },
            order: [['log_date_time', 'DESC']],
        });

        if (!latestLog?.id) {
            res.status(200).json([]);
        }

        const logs = await db.log.findAll({
            where: {
                log_type,
                entity_number,
                process_id: latestLog.process_id
            },
            order: [['log_date_time', 'ASC']],
        });
        return res.status(200).json(logs);
    } catch (error) {
        return res.status(500).json({ error: error.message });
    }
});

exports.getLogsByForPart = asyncHandler(async (req, res) => {
    try {
        const {
            page = 1,
            size = 10,
            sort = ['id', 'DESC'],
            serialNumber,
            log_type,
            modelNumber,
        } = req.body;

        const dialect = db.sequelize.getDialect();
        const uTable = dialect === 'postgres' ? '"user"' : 'user';
        const castText = dialect === 'postgres' ? '::TEXT' : '';

        // Calculate pagination values
        const offset = (page - 1) * size;
        const limit = parseInt(size, 10);

        const orConditions = [];
        if (serialNumber) {
            orConditions.push({ entity_number: serialNumber });
        }
        if (modelNumber) {
            orConditions.push({ entity_number: modelNumber });
        }

        // Perform the query
        const { rows, count } = await db.log.findAndCountAll({
            where: { [Op.or]: orConditions, ...(log_type && { log_type }) },
            order: safeOrder(sort, ['id', 'log_type', 'entity_number', 'status', 'createdAt', 'updatedAt'], 'id', 'DESC'),
            limit,
            offset,
            attributes: {
                include: [
                    [
                        db.sequelize.literal(
                            `(SELECT first_name FROM ${uTable} AS creator WHERE creator.id${castText} = log.logged_by OR creator.user_id = log.logged_by)`
                        ),
                        'user_first_name',
                    ],
                    [
                        db.sequelize.literal(
                            `(SELECT last_name FROM ${uTable} AS creator WHERE creator.id${castText} = log.logged_by OR creator.user_id = log.logged_by)`
                        ),
                        'user_last_name',
                    ],
                    [
                        db.sequelize.literal(
                            `(SELECT user_id FROM ${uTable} AS creator WHERE creator.id${castText} = log.logged_by OR creator.user_id = log.logged_by)`
                        ),
                        'user_id',
                    ],
                ],
            }
        });

        // Return paginated results
        res.status(200).json({
            data: formattedRows,
            totalItems: count,
            totalPages: Math.ceil(count / size),
            page: parseInt(page, 10),
        });

    } catch (err) {
        res.status(400).json({ error: err.message });
    }
})


exports.getAll = asyncHandler(async (req, res) => {
    try {
        const {
            page = 1,
            size = 10,
            sort = ['id', 'DESC'],
            ...filters
        } = req.body;

        const dialect = db.sequelize.getDialect();
        const uTable = dialect === 'postgres' ? '"user"' : 'user';
        const castText = dialect === 'postgres' ? '::TEXT' : '';

        // Build filtering conditions
        const whereConditions = {};
        Object.keys(filters).forEach((key) => {
            const [column, operation] = key.split('.');
            if (operation) {
                if (!whereConditions[column]) whereConditions[column] = {};
                switch (operation) {
                    case 'greaterThan':
                        whereConditions[column][Op.gt] = filters[key];
                        break;
                    case 'lessThan':
                        whereConditions[column][Op.lt] = filters[key];
                        break;
                    case 'contains':
                        whereConditions[column][Op.like] = `%${filters[key]}%`;
                        break;
                    case 'equals':
                        whereConditions[column][Op.eq] = filters[key];
                        break;
                    default:
                        throw new Error(`Unsupported filter operation: ${operation}`);
                }
            }
        });

        // Calculate pagination values
        const offset = (page - 1) * size;
        const limit = parseInt(size, 10);

        // Perform the query
        const { rows, count } = await db.log.findAndCountAll({
            where: whereConditions,
            order: safeOrder(sort, ['id', 'log_type', 'entity_number', 'status', 'createdAt', 'updatedAt'], 'id', 'DESC'),
            limit,
            offset,
            attributes: {
                include: [
                    [
                        db.sequelize.literal(
                            `(SELECT first_name FROM ${uTable} AS creator WHERE creator.id${castText} = log.logged_by OR creator.user_id = log.logged_by)`
                        ),
                        'user_first_name',
                    ],
                    [
                        db.sequelize.literal(
                            `(SELECT last_name FROM ${uTable} AS creator WHERE creator.id${castText} = log.logged_by OR creator.user_id = log.logged_by)`
                        ),
                        'user_last_name',
                    ],
                    [
                        db.sequelize.literal(
                            `(SELECT user_id FROM ${uTable} AS creator WHERE creator.id${castText} = log.logged_by OR creator.user_id = log.logged_by)`
                        ),
                        'user_id',
                    ],
                ],
            }
        });

        // Return paginated results
        res.status(200).json({
            data: formattedRows,
            totalItems: count,
            totalPages: Math.ceil(count / size),
            page: parseInt(page, 10),
        });

    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});

exports.getChartData = asyncHandler(async (req, res) => {
    try {
        const {
            page = 1,
            size = 10,
            status
        } = req.body;

        const dialect = db.sequelize.getDialect();
        const uTable = dialect === 'postgres' ? '"user"' : 'user';
        const castText = dialect === 'postgres' ? '::TEXT' : '';

        // Build filtering conditions
        const whereConditions = {
            status,
            log_type: 'PUT_PROCESS'
        };

        // Calculate pagination values
        const offset = (page - 1) * size;
        const limit = parseInt(size, 10);

        // Perform the query
        const { rows, count } = await db.log.findAndCountAll({
            where: whereConditions,
            order: [['log_date_time', 'DESC']],
            limit,
            offset,
            group: ['process_id'],
            attributes: {
                include: [
                    [
                        db.sequelize.literal(
                            `(SELECT first_name FROM ${uTable} AS creator WHERE creator.id${castText} = log.logged_by OR creator.user_id = log.logged_by)`
                        ),
                        'user_first_name',
                    ],
                    [
                        db.sequelize.literal(
                            `(SELECT last_name FROM ${uTable} AS creator WHERE creator.id${castText} = log.logged_by OR creator.user_id = log.logged_by)`
                        ),
                        'user_last_name',
                    ],
                    [
                        db.sequelize.literal(
                            `(SELECT user_id FROM ${uTable} AS creator WHERE creator.id${castText} = log.logged_by OR creator.user_id = log.logged_by)`
                        ),
                        'user_id',
                    ],
                ],
            }
        });

        // Return paginated results
        res.status(200).json({
            data: formattedRows,
            totalItems: count,
            totalPages: Math.ceil(count / size),
            page: parseInt(page, 10),
        });

    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});

exports.updateLog = asyncHandler(async (req, res) => {
    try {
        const log = await db.log.findByPk(req.params.id);
        if (!log) return res.status(404).json({ error: 'Log not found' });
        await log.update(req.body);
        res.status(200).json(log);
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});


exports.deleteLog = asyncHandler(async (req, res) => {
    try {
        const log = await db.log.findByPk(req.params.id);
        if (!log) return res.status(404).json({ error: 'Log not found' });
        await log.destroy();
        res.status(204).send();
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

exports.getLog = asyncHandler(async (req, res) => {
    try {
        const log = await db.log.findByPk(req.params.id);
        if (!log) return res.status(404).json({ error: 'Log not found' });
        res.status(200).json(log);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

/**
 * Fallback extractor for legacy log messages created before hu_id / compartment_number
 * were stored as first-class columns on the log table.
 */
function extractBinSlotFromMessage(message) {
    if (!message || typeof message !== 'string') {
        return { hu_id: null, compartment_number: null };
    }

    let slot = null;
    const slotMatch = message.match(/\b(?:compartment|slot)\s*#?\s*(\d+)\b/i);
    if (slotMatch) {
        const parsed = parseInt(slotMatch[1], 10);
        if (Number.isInteger(parsed) && parsed > 0) {
            slot = parsed;
        }
    }

    let binId = null;
    const ignoredBins = new Set(['NOT', 'OR', 'IS', 'THIS', 'THE', 'A', 'AN', 'UNASSIGNED', 'EMPTY']);
    const binPatterns = [
        /\[Bin\s+([A-Za-z0-9_-]+)\]/i,
        /\bHandling Unit\s+([A-Za-z0-9_-]+)/i,
        /\b(?:in|from|not)\s+Bin\s+"?([A-Za-z0-9_-]+)"?/i,
        /\bseated in\s+"([A-Za-z0-9_-]+)"/i,
        /\bBin\s+([A-Za-z0-9_-]+)\b/i,
    ];
    for (const pattern of binPatterns) {
        const m = message.match(pattern);
        if (m && m[1] && !ignoredBins.has(m[1].toUpperCase())) {
            binId = m[1].trim();
            break;
        }
    }

    return { hu_id: binId, compartment_number: slot };
}

async function loadUserLookupMap() {
    const allUsers = await db.user.findAll({
        attributes: ['id', 'user_id', 'first_name', 'last_name'],
        raw: true,
    }).catch(() => []);
    const userByKey = new Map();
    for (const u of allUsers) {
        if (u.id != null) userByKey.set(String(u.id), u);
        if (u.user_id) userByKey.set(String(u.user_id), u);
    }
    return userByKey;
}

async function batchResolveMissingBinSlots(rows) {
    const byPutId = new Map();
    const occupiedCompBySerial = new Map();
    const latestPutBySerial = new Map();

    if (!Array.isArray(rows) || rows.length === 0) {
        return { byPutId, occupiedCompBySerial, latestPutBySerial };
    }

    const missingRows = rows.filter((r) => !String(r.hu_id || '').trim() || r.compartment_number == null);
    if (missingRows.length === 0) {
        return { byPutId, occupiedCompBySerial, latestPutBySerial };
    }

    const putIds = Array.from(new Set(missingRows.map((r) => r.put_id).filter((id) => Number.isInteger(Number(id)) && Number(id) > 0)));
    const serials = Array.from(new Set(missingRows.map((r) => String(r.entity_number || '').trim()).filter(Boolean)));

    const [putsById, occComps] = await Promise.all([
        putIds.length > 0 && db.put
            ? db.put.findAll({
                attributes: ['id', 'handling_unit_id', 'compartment_id'],
                where: { id: { [Op.in]: putIds } },
                include: [
                    { model: db.handling_unit, attributes: ['hu_id'], required: false },
                    { model: db.compartment, attributes: ['compartment_number'], required: false },
                ],
                raw: true,
                nest: true,
            }).catch(() => [])
            : Promise.resolve([]),
        serials.length > 0 && db.compartment
            ? db.compartment.findAll({
                attributes: ['id', 'serial_number', 'compartment_number'],
                where: { serial_number: { [Op.in]: serials }, status: 'OCCUPIED' },
                include: [{ model: db.handling_unit, attributes: ['hu_id'], required: false }],
                order: [['id', 'DESC']],
                raw: true,
                nest: true,
            }).catch(() => [])
            : Promise.resolve([]),
    ]);

    for (const p of putsById) {
        byPutId.set(p.id, {
            hu_id: p.handling_unit?.hu_id || null,
            compartment_number: p.compartment?.compartment_number ?? null,
        });
    }

    for (const c of occComps) {
        if (!c.serial_number || occupiedCompBySerial.has(c.serial_number)) continue;
        occupiedCompBySerial.set(c.serial_number, {
            hu_id: c.handling_unit?.hu_id || null,
            compartment_number: c.compartment_number ?? null,
        });
    }

    const stillMissingSerials = [];
    for (const r of missingRows) {
        const putHit = r.put_id ? byPutId.get(r.put_id) : null;
        const compHit = r.entity_number ? occupiedCompBySerial.get(r.entity_number) : null;
        const hasHu = Boolean(String(r.hu_id || '').trim() || putHit?.hu_id || compHit?.hu_id);
        const hasSlot = r.compartment_number != null || putHit?.compartment_number != null || compHit?.compartment_number != null;
        if ((!hasHu || !hasSlot) && r.entity_number) {
            stillMissingSerials.push(r.entity_number);
        }
    }

    const uniqueFallbackSerials = Array.from(new Set(stillMissingSerials));
    if (uniqueFallbackSerials.length > 0 && db.put) {
        const latestPuts = await db.put.findAll({
            attributes: ['id', 'serial_number'],
            where: { serial_number: { [Op.in]: uniqueFallbackSerials } },
            include: [
                { model: db.handling_unit, attributes: ['hu_id'], required: false },
                { model: db.compartment, attributes: ['compartment_number'], required: false },
            ],
            order: [['id', 'DESC']],
            raw: true,
            nest: true,
        }).catch(() => []);

        for (const p of latestPuts) {
            if (!p.serial_number || latestPutBySerial.has(p.serial_number)) continue;
            latestPutBySerial.set(p.serial_number, {
                hu_id: p.handling_unit?.hu_id || null,
                compartment_number: p.compartment?.compartment_number ?? null,
            });
        }
    }

    return { byPutId, occupiedCompBySerial, latestPutBySerial };
}

function formatInvalidScanRow(rawRow, userByKey, binSlotMaps) {
    const json = typeof rawRow.toJSON === 'function' ? rawRow.toJSON() : { ...rawRow };
    const matchedUser = json.logged_by != null ? userByKey.get(String(json.logged_by)) : null;
    if (matchedUser) {
        json.user_first_name = matchedUser.first_name ?? null;
        json.user_last_name = matchedUser.last_name ?? null;
        json.user_id = matchedUser.user_id ?? null;
    }

    const directHu = String(json.hu_id || '').trim() || null;
    const putHit = json.put_id ? binSlotMaps.byPutId.get(json.put_id) : null;
    const compHit = json.entity_number ? binSlotMaps.occupiedCompBySerial.get(json.entity_number) : null;
    const latestPutHit = json.entity_number ? binSlotMaps.latestPutBySerial.get(json.entity_number) : null;
    const fromMsg = extractBinSlotFromMessage(json.message);

    json.hu_id =
        directHu ||
        putHit?.hu_id ||
        compHit?.hu_id ||
        latestPutHit?.hu_id ||
        fromMsg.hu_id ||
        null;

    const resolvedSlot =
        json.compartment_number != null
            ? Number(json.compartment_number)
            : putHit?.compartment_number != null
                ? Number(putHit.compartment_number)
                : compHit?.compartment_number != null
                    ? Number(compHit.compartment_number)
                    : latestPutHit?.compartment_number != null
                        ? Number(latestPutHit.compartment_number)
                        : fromMsg.compartment_number;

    json.compartment_number = resolvedSlot != null && !Number.isNaN(resolvedSlot) ? resolvedSlot : null;
    return json;
}

async function buildInvalidScansQueryParts(params = {}) {
    const {
        search = '',
        startDate,
        endDate,
        activity,
        logType = 'PUT_PROCESS',
        resolution = 'ALL',
        sort = 'id',
        order = 'DESC',
    } = params;

    const dialect = db.sequelize.getDialect();
    const likeOp = dialect === 'postgres' ? Op.iLike : Op.like;

    const resolvedExistsSql = `(
        EXISTS (
            SELECT 1 FROM log AS succ
            WHERE succ.entity_number = log.entity_number
              AND succ.log_type = log.log_type
              AND succ.status = 'SUCCESS'
              AND succ.activity IN ('CHECKING_AVAILABILITY', 'FILE_GENERATED')
              AND succ.log_date_time > log.log_date_time
        )
        OR (
            log.log_type = 'PUT_PROCESS'
            AND EXISTS (
                SELECT 1 FROM put AS p
                WHERE p.serial_number = log.entity_number
                  AND p.scanned_at >= log.log_date_time
            )
        )
    )`;

    const resolvedAtSql = `(
        COALESCE(
            (
                SELECT MAX(succ.log_date_time) FROM log AS succ
                WHERE succ.entity_number = log.entity_number
                  AND succ.log_type = log.log_type
                  AND succ.status = 'SUCCESS'
                  AND succ.activity IN ('CHECKING_AVAILABILITY', 'FILE_GENERATED')
                  AND succ.log_date_time > log.log_date_time
            ),
            CASE
                WHEN log.log_type = 'PUT_PROCESS' THEN (
                    SELECT MAX(p.scanned_at) FROM put AS p
                    WHERE p.serial_number = log.entity_number
                      AND p.scanned_at >= log.log_date_time
                )
                ELSE NULL
            END
        )
    )`;

    const where = {
        status: 'FAILED',
    };

    if (logType && logType !== 'ALL') {
        where.log_type = logType;
    }

    if (activity && activity !== 'ALL') {
        where.activity = activity;
    }

    if (search && String(search).trim()) {
        const term = String(search).trim();
        const slotSearchMatch = term.match(/^#?(\d+)$/);
        const orConditions = [
            { entity_number: { [likeOp]: `%${term}%` } },
            { message: { [likeOp]: `%${term}%` } },
            { hu_id: { [likeOp]: `%${term}%` } },
        ];

        // Resolve matching physical bins once (small table) instead of running nested subqueries per log row
        const matchedHus = db.handling_unit
            ? await db.handling_unit.findAll({
                attributes: ['id', 'hu_id'],
                where: { hu_id: { [likeOp]: `%${term}%` } },
                raw: true,
            }).catch(() => [])
            : [];
        const matchedHuPkIds = matchedHus.map((h) => parseInt(h.id, 10)).filter(Number.isInteger);
        if (matchedHuPkIds.length > 0) {
            const pkList = matchedHuPkIds.join(',');
            orConditions.push(
                db.sequelize.literal(
                    `EXISTS (SELECT 1 FROM put AS p WHERE p.id = log.put_id AND p.handling_unit_id IN (${pkList}))`
                ),
                db.sequelize.literal(
                    `EXISTS (SELECT 1 FROM compartment AS c WHERE c.serial_number = log.entity_number AND c.status = 'OCCUPIED' AND c.handling_unit_id IN (${pkList}))`
                ),
                db.sequelize.literal(
                    `EXISTS (SELECT 1 FROM put AS p WHERE p.serial_number = log.entity_number AND p.handling_unit_id IN (${pkList}))`
                )
            );
        }

        if (slotSearchMatch) {
            const slotNum = parseInt(slotSearchMatch[1], 10);
            if (Number.isInteger(slotNum) && slotNum > 0 && slotNum <= 1000) {
                orConditions.push({ compartment_number: slotNum });
            }
        }
        where[Op.or] = orConditions;
    }

    if (startDate || endDate) {
        where.log_date_time = {};
        if (startDate) {
            const start = new Date(startDate);
            if (!isNaN(start.getTime())) {
                where.log_date_time[Op.gte] = start;
            }
        }
        if (endDate) {
            const end = new Date(endDate);
            if (!isNaN(end.getTime())) {
                if (!String(endDate).includes('T') && !String(endDate).includes(':')) {
                    end.setHours(23, 59, 59, 999);
                }
                where.log_date_time[Op.lte] = end;
            }
        }
        if (Object.keys(where.log_date_time).length === 0) {
            delete where.log_date_time;
        }
    }

    if (resolution === 'UNRESOLVED') {
        where[Op.and] = [db.sequelize.literal(`NOT ${resolvedExistsSql}`)];
    } else if (resolution === 'RESOLVED') {
        where[Op.and] = [db.sequelize.literal(resolvedExistsSql)];
    }

    const orderClause = safeOrder(
        [sort, order],
        ['id', 'entity_number', 'hu_id', 'compartment_number', 'activity', 'log_date_time'],
        'id',
        'DESC'
    );

    return {
        where,
        orderClause,
        resolvedExistsSql,
        resolvedAtSql,
        resolution,
    };
}

exports.getInvalidScans = asyncHandler(async (req, res) => {
    try {
        const {
            page = 1,
            size = 25,
        } = req.query;

        const {
            where,
            orderClause,
            resolvedExistsSql,
            resolvedAtSql,
            resolution,
        } = await buildInvalidScansQueryParts(req.query);

        const isAll = size === 'ALL' || size === '-1' || parseInt(size, 10) <= 0;
        const parsedPage = Math.max(1, parseInt(page, 10) || 1);
        const parsedLimit = Math.max(1, parseInt(size, 10) || 25);
        const limit = isAll ? null : parsedLimit;
        const offset = isAll ? null : (parsedPage - 1) * limit;

        const todayStart = new Date();
        todayStart.setHours(0, 0, 0, 0);

        const todayWhere = {
            ...where,
            log_date_time: where.log_date_time
                ? { ...where.log_date_time, [Op.gte]: todayStart }
                : { [Op.gte]: todayStart },
        };
        if (where.log_date_time?.[Op.gte] && new Date(where.log_date_time[Op.gte]) > todayStart) {
            todayWhere.log_date_time[Op.gte] = where.log_date_time[Op.gte];
        }

        const unresolvedWhere = resolution === 'ALL'
            ? {
                ...where,
                [Op.and]: [
                    ...(where[Op.and] || []),
                    db.sequelize.literal(`NOT ${resolvedExistsSql}`),
                ],
            }
            : null;

        const [{ rows, count }, userByKey, uniqueCount, todayCount, unresolvedCount] = await Promise.all([
            db.log.findAndCountAll({
                where,
                order: orderClause,
                ...(limit ? { limit, offset } : {}),
                attributes: {
                    include: [
                        [db.sequelize.literal(resolvedExistsSql), 'resolved_later'],
                        [db.sequelize.literal(resolvedAtSql), 'resolved_at'],
                    ],
                },
            }),
            loadUserLookupMap(),
            db.log.count({
                where,
                distinct: true,
                col: 'entity_number',
            }).catch(() => 0),
            db.log.count({
                where: todayWhere,
            }).catch(() => 0),
            unresolvedWhere
                ? db.log.count({ where: unresolvedWhere }).catch(() => 0)
                : Promise.resolve(null),
        ]);

        const plainRows = rows.map((r) => (typeof r.toJSON === 'function' ? r.toJSON() : { ...r }));
        const binSlotMaps = await batchResolveMissingBinSlots(plainRows);
        const formattedRows = plainRows.map((row) => formatInvalidScanRow(row, userByKey, binSlotMaps));

        const unresolvedFailed =
            resolution === 'RESOLVED'
                ? 0
                : resolution === 'UNRESOLVED'
                    ? count
                    : (unresolvedCount ?? 0);

        res.status(200).json({
            data: formattedRows,
            totalItems: count,
            totalPages: isAll ? 1 : Math.ceil(count / limit) || 1,
            currentPage: isAll ? 1 : parsedPage,
            summary: {
                totalFailed: count,
                uniqueFailedSerials: uniqueCount,
                todayFailed: todayCount,
                unresolvedFailed,
            },
        });
    } catch (err) {
        console.error('getInvalidScans error:', err);
        res.status(500).json({ error: err.message });
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// Scalable Cursor-Streamed Invalid Scans Export (10L+ records)
// ─────────────────────────────────────────────────────────────────────────────
const INVALID_EXPORT_FETCH_BATCH = 5000;
const INVALID_XLSX_MAX_ROWS_PER_SHEET = 1000000;
const INVALID_EXPORT_SESSION_TTL_MS = 5 * 60 * 1000;
const invalidExportSessions = new Map();

function cleanupInvalidExportSessions() {
    const nowMs = Date.now();
    for (const [id, entry] of invalidExportSessions.entries()) {
        if (entry.expiresAt <= nowMs) {
            invalidExportSessions.delete(id);
        }
    }
    while (invalidExportSessions.size > 150) {
        const oldestKey = invalidExportSessions.keys().next().value;
        if (!oldestKey) break;
        invalidExportSessions.delete(oldestKey);
    }
}

function pad2(n) {
    return String(n).padStart(2, '0');
}

function formatIndianDateTimeExport(val) {
    if (!val) return '';
    const dt = val instanceof Date ? val : new Date(val);
    if (Number.isNaN(dt.getTime())) return '';
    return `${pad2(dt.getDate())}-${pad2(dt.getMonth() + 1)}-${dt.getFullYear()} ${pad2(dt.getHours())}:${pad2(dt.getMinutes())}:${pad2(dt.getSeconds())}`;
}

function buildInvalidExportFilename(format, now = new Date()) {
    const tag = `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}_${pad2(now.getHours())}${pad2(now.getMinutes())}`;
    return format === 'csv'
        ? `JBL_Kardex_Invalid_Scans_Full_${tag}.csv`
        : `JBL_Kardex_Invalid_Scans_Full_${tag}.xlsx`;
}

const INVALID_EXPORT_COLUMNS = [
    { header: '#', key: 'row_num', width: 8 },
    { header: 'Serial Number', key: 'entity_number', width: 24 },
    { header: 'Bin', key: 'hu_id', width: 14 },
    { header: 'Slot', key: 'slot', width: 10 },
    { header: 'Process Type', key: 'process_type', width: 14 },
    { header: 'Current Status', key: 'current_status', width: 16 },
    { header: 'Resolved Date & Time', key: 'resolved_at', width: 24 },
    { header: 'Failed Verification Step', key: 'failed_step', width: 30 },
    { header: 'Failure Reason (Summary)', key: 'failure_summary', width: 56 },
    { header: 'Recommended Action', key: 'action_hint', width: 44 },
    { header: 'Raw Failure Message', key: 'raw_message', width: 58 },
    { header: 'Operator ID', key: 'operator_id', width: 16 },
    { header: 'Operator Name', key: 'operator_name', width: 22 },
    { header: 'Scan Date & Time', key: 'scan_time', width: 24 },
    { header: 'Process UUID', key: 'process_id', width: 38 },
];

function formatInvalidExportRowValues(item, rowIndex) {
    const parsed = parseFailureMessage(item.message, item.activity, item.entity_number);
    const stepMeta = getStepMeta(item.activity);
    const detailParts = [
        parsed.title,
        parsed.summary,
        parsed.missingSteps?.length ? `Steps: ${parsed.missingSteps.join(', ')}` : '',
        parsed.detailChips?.length ? parsed.detailChips.join(' | ') : '',
    ].filter(Boolean);

    return [
        rowIndex,
        item.entity_number || '',
        item.hu_id || '',
        item.compartment_number != null ? `#${item.compartment_number}` : '',
        item.log_type === 'PUT_PROCESS' ? 'PUT' : 'PICK',
        item.resolved_later ? 'Passed Later' : 'Unresolved',
        item.resolved_at ? formatIndianDateTimeExport(item.resolved_at) : '',
        `${stepMeta.label} (${stepMeta.code})`,
        detailParts.join(' — '),
        parsed.actionHint || '',
        item.message || '',
        item.user_id || item.logged_by || '',
        `${item.user_first_name || ''} ${item.user_last_name || ''}`.trim() || 'SYSTEM',
        formatIndianDateTimeExport(item.log_date_time),
        item.process_id || '',
    ];
}

function buildInvalidScansExportQueryOptions(queryParts) {
    const { where, orderClause, resolvedExistsSql, resolvedAtSql } = queryParts;
    return {
        attributes: [
            'id',
            'entity_number',
            'activity',
            'status',
            'message',
            'log_date_time',
            'logged_by',
            'process_id',
            'log_type',
            'hu_id',
            'compartment_number',
            'put_id',
            'pick_id',
            [db.sequelize.literal(resolvedExistsSql), 'resolved_later'],
            [db.sequelize.literal(resolvedAtSql), 'resolved_at'],
        ],
        where,
        order: orderClause,
    };
}

async function streamInvalidScansRows(queryParts, isClientConnected, onBatch) {
    const queryOpts = buildInvalidScansExportQueryOptions(queryParts);

    const dialect = db.sequelize.getDialect();
    if (dialect === 'postgres') {
        const selectSql = db.sequelize.dialect.queryGenerator
            .selectQuery('log', queryOpts, db.log)
            .replace(/;\s*$/, '');

        await db.sequelize.transaction(async (transaction) => {
            await db.sequelize.query('SET LOCAL TRANSACTION READ ONLY', { transaction });
            await db.sequelize.query(`DECLARE invalid_scans_export_cursor NO SCROLL CURSOR FOR ${selectSql}`, { transaction });
            try {
                while (isClientConnected()) {
                    const [rows] = await db.sequelize.query(
                        `FETCH ${INVALID_EXPORT_FETCH_BATCH} FROM invalid_scans_export_cursor`,
                        { transaction }
                    );
                    if (!rows || rows.length === 0) break;
                    await onBatch(rows);
                    if (rows.length < INVALID_EXPORT_FETCH_BATCH) break;
                }
            } finally {
                await db.sequelize.query('CLOSE invalid_scans_export_cursor', { transaction }).catch(() => { });
            }
        });
        return;
    }

    let offset = 0;
    while (isClientConnected()) {
        const rows = await db.log.findAll({
            ...queryOpts,
            raw: true,
            limit: INVALID_EXPORT_FETCH_BATCH,
            offset,
        });
        if (!rows || rows.length === 0) break;
        await onBatch(rows);
        offset += rows.length;
        if (rows.length < INVALID_EXPORT_FETCH_BATCH) break;
    }
}

async function executeInvalidScansStream(req, res, params = {}, format = 'xlsx') {
    const queryParts = await buildInvalidScansQueryParts(params);
    const userByKey = await loadUserLookupMap();
    const normalizedFormat = format === 'csv' ? 'csv' : 'xlsx';
    const filename = buildInvalidExportFilename(normalizedFormat);

    if (typeof req.setTimeout === 'function') req.setTimeout(0);
    if (typeof res.setTimeout === 'function') res.setTimeout(0);
    if (res.socket && typeof res.socket.setTimeout === 'function') {
        res.socket.setTimeout(0);
    }

    let isClientConnected = true;
    res.on('close', () => {
        if (!res.writableFinished) isClientConnected = false;
    });
    res.on('error', () => {
        isClientConnected = false;
    });

    if (normalizedFormat === 'xlsx') {
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        res.setHeader('File-Name', encodeURIComponent(filename));
        res.setHeader('X-Accel-Buffering', 'no');
        res.setHeader('X-No-Compression', '1');
        res.setHeader('Cache-Control', 'no-store');
        res.flushHeaders();

        const workbook = new ExcelJS.stream.xlsx.WorkbookWriter({
            stream: res,
            useSharedStrings: false,
            useStyles: false,
        });

        const createSheet = (sheetNum) => {
            const name = sheetNum === 1 ? 'Invalid Scans' : `Invalid Scans_${sheetNum}`;
            const ws = workbook.addWorksheet(name, {
                views: [{ state: 'frozen', ySplit: 1 }],
            });
            ws.columns = INVALID_EXPORT_COLUMNS;
            return ws;
        };

        let sheetIndex = 1;
        let sheetRowCount = 0;
        let rowIndex = 1;
        let activeSheet = createSheet(sheetIndex);

        await streamInvalidScansRows(queryParts, () => isClientConnected, async (rawRows) => {
            const binSlotMaps = await batchResolveMissingBinSlots(rawRows);
            for (const rawRow of rawRows) {
                if (!isClientConnected) return;
                if (sheetRowCount >= INVALID_XLSX_MAX_ROWS_PER_SHEET) {
                    await activeSheet.commit();
                    sheetIndex += 1;
                    sheetRowCount = 0;
                    activeSheet = createSheet(sheetIndex);
                }
                const formatted = formatInvalidScanRow(rawRow, userByKey, binSlotMaps);
                activeSheet.addRow(formatInvalidExportRowValues(formatted, rowIndex++)).commit();
                sheetRowCount += 1;
            }
            if (isClientConnected && res.writableNeedDrain) {
                await Promise.race([once(res, 'drain'), once(res, 'close')]);
            }
        });

        if (isClientConnected) {
            await activeSheet.commit();
            await workbook.commit();
        } else if (!res.writableEnded) {
            res.end();
        }
        return;
    }

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('File-Name', encodeURIComponent(filename));
    res.setHeader('X-Accel-Buffering', 'no');
    res.setHeader('Cache-Control', 'no-store');
    res.flushHeaders();

    res.write('\uFEFF');
    res.write(INVALID_EXPORT_COLUMNS.map((c) => `"${c.header}"`).join(',') + '\r\n');

    const csvEscape = (val) => {
        if (val === null || val === undefined) return '""';
        const s = String(val);
        return s.includes('"') || s.includes(',') || s.includes('\n') || s.includes('\r')
            ? `"${s.replace(/"/g, '""')}"`
            : `"${s}"`;
    };

    let rowIndex = 1;
    await streamInvalidScansRows(queryParts, () => isClientConnected, async (rawRows) => {
        const binSlotMaps = await batchResolveMissingBinSlots(rawRows);
        let buffer = '';
        for (const rawRow of rawRows) {
            if (!isClientConnected) return;
            const formatted = formatInvalidScanRow(rawRow, userByKey, binSlotMaps);
            buffer += formatInvalidExportRowValues(formatted, rowIndex++).map(csvEscape).join(',') + '\r\n';
        }
        if (buffer && isClientConnected) {
            const ok = res.write(buffer);
            if (typeof res.flush === 'function') res.flush();
            if (!ok && isClientConnected) {
                await Promise.race([once(res, 'drain'), once(res, 'close')]);
            }
        }
    });

    if (!res.writableEnded) {
        res.end();
    }
}

exports.createInvalidScansExportSession = asyncHandler(async (req, res) => {
    cleanupInvalidExportSessions();
    const body = req.body || {};
    const format = body.format === 'csv' ? 'csv' : 'xlsx';
    const downloadId = crypto.randomBytes(24).toString('hex');
    const userId = req.user?.id || 'ANON';

    invalidExportSessions.set(downloadId, {
        filters: body,
        format,
        userId,
        expiresAt: Date.now() + INVALID_EXPORT_SESSION_TTL_MS,
    });

    return res.status(200).json({
        downloadId,
        format,
        fileName: buildInvalidExportFilename(format),
    });
});

exports.downloadInvalidScansExportSession = asyncHandler(async (req, res) => {
    try {
        cleanupInvalidExportSessions();
        const { downloadId } = req.params;
        const session = invalidExportSessions.get(downloadId);
        const userId = req.user?.id || 'ANON';

        if (!session || session.expiresAt <= Date.now()) {
            invalidExportSessions.delete(downloadId);
            return res.status(404).json({ error: 'Export session expired or not found. Please try exporting again.' });
        }

        if (session.userId !== userId) {
            return res.status(403).json({ error: 'You are not authorized to download this export.' });
        }

        invalidExportSessions.delete(downloadId);
        await executeInvalidScansStream(req, res, session.filters, session.format);
    } catch (err) {
        console.error('downloadInvalidScansExportSession error:', err);
        if (!res.headersSent) {
            return res.status(500).json({ error: err.message || 'Export download failed.' });
        }
        if (!res.writableEnded) res.end();
    }
});

exports.streamInvalidScansExport = asyncHandler(async (req, res) => {
    try {
        const format = req.body?.format === 'csv' ? 'csv' : 'xlsx';
        await executeInvalidScansStream(req, res, req.body || {}, format);
    } catch (err) {
        console.error('streamInvalidScansExport error:', err);
        if (!res.headersSent) {
            return res.status(500).json({ error: err.message || 'Stream export failed.' });
        }
        if (!res.writableEnded) res.end();
    }
});

exports._internals = {
    extractBinSlotFromMessage,
    buildInvalidScansQueryParts,
    buildInvalidScansExportQueryOptions,
    batchResolveMissingBinSlots,
    formatInvalidScanRow,
    formatInvalidExportRowValues,
};






