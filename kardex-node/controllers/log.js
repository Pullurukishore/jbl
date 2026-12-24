const asyncHandler = require('express-async-handler');
const db = require('../models');
const { Op } = require('sequelize');
const { safeOrder } = require('../utils/sqlSecurity');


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

exports.getInvalidScans = asyncHandler(async (req, res) => {
    try {
        const {
            page = 1,
            size = 25,
            search = '',
            startDate,
            endDate,
            activity,
            logType = 'PUT_PROCESS',
            resolution = 'ALL',
            sort = 'id',
            order = 'DESC'
        } = req.query;

        const dialect = db.sequelize.getDialect();
        const uTable = dialect === 'postgres' ? '"user"' : 'user';
        const castText = dialect === 'postgres' ? '::TEXT' : '';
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

        const binLookupSql = `(
            COALESCE(
                NULLIF(TRIM(log.hu_id), ''),
                (
                    SELECT hu.hu_id
                    FROM put AS p
                    INNER JOIN handling_unit AS hu ON hu.id = p.handling_unit_id
                    WHERE p.id = log.put_id
                    LIMIT 1
                ),
                (
                    SELECT hu.hu_id
                    FROM compartment AS c
                    INNER JOIN handling_unit AS hu ON hu.id = c.handling_unit_id
                    WHERE c.serial_number = log.entity_number
                      AND c.status = 'OCCUPIED'
                    ORDER BY c.id DESC
                    LIMIT 1
                ),
                (
                    SELECT hu.hu_id
                    FROM put AS p
                    INNER JOIN handling_unit AS hu ON hu.id = p.handling_unit_id
                    WHERE p.serial_number = log.entity_number
                    ORDER BY p.id DESC
                    LIMIT 1
                )
            )
        )`;

        const slotLookupSql = `(
            COALESCE(
                log.compartment_number,
                (
                    SELECT c.compartment_number
                    FROM put AS p
                    INNER JOIN compartment AS c ON c.id = p.compartment_id
                    WHERE p.id = log.put_id
                    LIMIT 1
                ),
                (
                    SELECT c.compartment_number
                    FROM compartment AS c
                    WHERE c.serial_number = log.entity_number
                      AND c.status = 'OCCUPIED'
                    ORDER BY c.id DESC
                    LIMIT 1
                ),
                (
                    SELECT c.compartment_number
                    FROM put AS p
                    INNER JOIN compartment AS c ON c.id = p.compartment_id
                    WHERE p.serial_number = log.entity_number
                    ORDER BY p.id DESC
                    LIMIT 1
                )
            )
        )`;

        const where = {
            status: 'FAILED'
        };

        if (logType && logType !== 'ALL') {
            where.log_type = logType;
        }

        if (activity && activity !== 'ALL') {
            where.activity = activity;
        }

        if (search && search.trim()) {
            const term = search.trim();
            const slotSearchMatch = term.match(/^#?(\d+)$/);
            const orConditions = [
                { entity_number: { [likeOp]: `%${term}%` } },
                { message: { [likeOp]: `%${term}%` } },
                { hu_id: { [likeOp]: `%${term}%` } },
                db.sequelize.where(db.sequelize.literal(binLookupSql), { [likeOp]: `%${term}%` }),
            ];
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

        const isAll = size === 'ALL' || size === '-1' || parseInt(size, 10) <= 0;
        const parsedPage = Math.max(1, parseInt(page, 10) || 1);
        const parsedLimit = Math.max(1, parseInt(size, 10) || 25);
        const limit = isAll ? null : parsedLimit;
        const offset = isAll ? null : (parsedPage - 1) * limit;

        const { rows, count } = await db.log.findAndCountAll({
            where,
            order: safeOrder([sort, order], ['id', 'entity_number', 'hu_id', 'compartment_number', 'activity', 'log_date_time'], 'id', 'DESC'),
            ...(limit ? { limit, offset } : {}),
            attributes: {
                include: [
                    [
                        db.sequelize.literal(
                            `(SELECT first_name FROM ${uTable} AS creator WHERE creator.id${castText} = log.logged_by OR creator.user_id = log.logged_by LIMIT 1)`
                        ),
                        'user_first_name',
                    ],
                    [
                        db.sequelize.literal(
                            `(SELECT last_name FROM ${uTable} AS creator WHERE creator.id${castText} = log.logged_by OR creator.user_id = log.logged_by LIMIT 1)`
                        ),
                        'user_last_name',
                    ],
                    [
                        db.sequelize.literal(
                            `(SELECT user_id FROM ${uTable} AS creator WHERE creator.id${castText} = log.logged_by OR creator.user_id = log.logged_by LIMIT 1)`
                        ),
                        'user_id',
                    ],
                    [db.sequelize.literal(resolvedExistsSql), 'resolved_later'],
                    [db.sequelize.literal(resolvedAtSql), 'resolved_at'],
                    [db.sequelize.literal(binLookupSql), 'resolved_hu_id'],
                    [db.sequelize.literal(slotLookupSql), 'resolved_compartment_number'],
                ],
            }
        });

        const formattedRows = rows.map((r) => {
            const json = typeof r.toJSON === 'function' ? r.toJSON() : { ...r };
            const fromMsg = extractBinSlotFromMessage(json.message);
            json.hu_id = json.resolved_hu_id || json.hu_id || fromMsg.hu_id || null;
            json.compartment_number =
                json.resolved_compartment_number != null
                    ? Number(json.resolved_compartment_number)
                    : json.compartment_number != null
                        ? Number(json.compartment_number)
                        : fromMsg.compartment_number;
            return json;
        });

        // Summary statistics consistent with active filters
        const todayStart = new Date();
        todayStart.setHours(0, 0, 0, 0);

        const todayWhere = {
            ...where,
            log_date_time: {
                [Op.gte]: todayStart
            }
        };

        const unresolvedWhere = resolution === 'RESOLVED'
            ? null
            : {
                ...where,
                ...(where[Op.and]
                    ? {}
                    : { [Op.and]: [db.sequelize.literal(`NOT ${resolvedExistsSql}`)] })
            };

        const [uniqueCount, todayCount, unresolvedCount] = await Promise.all([
            db.log.count({
                where,
                distinct: true,
                col: 'entity_number'
            }).catch(() => 0),
            db.log.count({
                where: todayWhere
            }).catch(() => 0),
            unresolvedWhere
                ? db.log.count({ where: unresolvedWhere }).catch(() => 0)
                : Promise.resolve(0)
        ]);

        res.status(200).json({
            data: formattedRows,
            totalItems: count,
            totalPages: isAll ? 1 : Math.ceil(count / limit) || 1,
            currentPage: isAll ? 1 : parsedPage,
            summary: {
                totalFailed: count,
                uniqueFailedSerials: uniqueCount,
                todayFailed: todayCount,
                unresolvedFailed: unresolvedCount
            }
        });
    } catch (err) {
        console.error('getInvalidScans error:', err);
        res.status(500).json({ error: err.message });
    }
});






