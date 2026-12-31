const asyncHandler = require('express-async-handler');
const crypto = require('crypto');
const { once } = require('events');
const ExcelJS = require('exceljs');
const db = require('../models');
const { Op } = require('sequelize');
const { exactCaseInsensitiveWhere } = require('../utils/sqlSecurity');

/**
 * Helper to calculate age in days and hours
 */
function calculateAge(fromDate, toDate = new Date()) {
    if (!fromDate) return { days: 0, hours: 0, minutes: 0, totalHours: 0 };
    const fromMs = new Date(fromDate).getTime();
    const toMs = (toDate instanceof Date ? toDate : new Date(toDate)).getTime();
    if (isNaN(fromMs) || isNaN(toMs)) return { days: 0, hours: 0, minutes: 0, totalHours: 0 };
    const diffMs = Math.max(0, toMs - fromMs);
    const totalHours = Math.floor(diffMs / (1000 * 60 * 60));
    const days = Math.floor(diffMs / (1000 * 60 * 60 * 24));
    const hours = Math.floor((diffMs % (1000 * 60 * 60 * 24)) / (1000 * 60 * 60));
    const minutes = Math.floor((diffMs % (1000 * 60 * 60)) / (1000 * 60));
    return { days, hours, minutes, totalHours };
}

/**
 * Classify inventory age into standard buckets
 */
function getAgeBucket(days, totalHours) {
    if (totalHours !== undefined && totalHours < 24) return '<24h';
    if (days <= 3) return '1-3';
    if (days <= 7) return '4-7';
    if (days <= 15) return '8-15';
    if (days <= 30) return '16-30';
    if (days <= 60) return '31-60';
    if (days <= 120) return '61-120';
    return '120+';
}

/**
 * Classify Kanban dwell time into SLA status
 */
function getKanbanSlaStatus(totalHours) {
    if (totalHours < 24) return 'NORMAL';       // < 24 hrs
    if (totalHours < 48) return 'ATTENTION';    // 24 - 48 hrs
    if (totalHours < 72) return 'WARNING';      // 48 - 72 hrs
    return 'OVERDUE';                           // > 72 hrs (3+ days)
}

/**
 * Safely parse a date or date-time filter boundary (supporting hours, minutes, seconds)
 * Handles:
 *  - Date-only: YYYY-MM-DD (parsed in server local calendar time, avoiding UTC shift)
 *  - Naive date-time: YYYY-MM-DDTHH:mm[:ss[.sss]] or space separator
 *  - Full ISO 8601 with timezone offset / Z (passed directly from browser local -> UTC ISO)
 * @param {string|Date} dateStr
 * @param {boolean} isEnd - If true and no time/ms specified, extends to end of day/minute/second
 */
function parseFilterDate(dateStr, isEnd = false) {
    if (!dateStr) return null;
    if (dateStr instanceof Date) {
        if (isNaN(dateStr.getTime())) return null;
        const y = dateStr.getFullYear();
        return y >= 1900 && y <= 2100 ? dateStr : null;
    }

    const str = String(dateStr).trim();
    if (!str) return null;

    // 1. Date-only format: YYYY-MM-DD
    const dateOnlyMatch = str.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (dateOnlyMatch) {
        const y = parseInt(dateOnlyMatch[1], 10);
        const m = parseInt(dateOnlyMatch[2], 10);
        const d = parseInt(dateOnlyMatch[3], 10);
        if (y < 1900 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return null;
        const parsed = isEnd
            ? new Date(y, m - 1, d, 23, 59, 59, 999)
            : new Date(y, m - 1, d, 0, 0, 0, 0);
        if (parsed.getFullYear() !== y || parsed.getMonth() !== m - 1 || parsed.getDate() !== d) return null;
        return parsed;
    }

    // 2. Naive date-time without timezone suffix: YYYY-MM-DD[T ]HH:mm[:ss[.sss]]
    const naiveDtMatch = str.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/);
    if (naiveDtMatch) {
        const y = parseInt(naiveDtMatch[1], 10);
        const m = parseInt(naiveDtMatch[2], 10);
        const d = parseInt(naiveDtMatch[3], 10);
        const hh = parseInt(naiveDtMatch[4], 10);
        const mm = parseInt(naiveDtMatch[5], 10);
        const hasSeconds = naiveDtMatch[6] !== undefined;
        const ss = hasSeconds ? parseInt(naiveDtMatch[6], 10) : (isEnd ? 59 : 0);
        const hasMs = naiveDtMatch[7] !== undefined;
        const ms = hasMs ? parseInt(naiveDtMatch[7].padEnd(3, '0'), 10) : (isEnd ? 999 : 0);
        if (y < 1900 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31 || hh > 23 || mm > 59 || ss > 59) {
            return null;
        }
        const parsed = new Date(y, m - 1, d, hh, mm, ss, ms);
        if (parsed.getFullYear() !== y || parsed.getMonth() !== m - 1 || parsed.getDate() !== d) return null;
        return parsed;
    }

    // 3. ISO 8601 with Z / timezone offset or other standard date strings
    const parsed = new Date(str);
    if (isNaN(parsed.getTime())) return null;
    const yr = parsed.getUTCFullYear();
    if (yr < 1900 || yr > 2100) return null;
    return parsed;
}

const SHIFT_WINDOWS = {
    '1': { start: '06:15:00', end: '14:15:00', crossesMidnight: false },
    '2': { start: '14:15:00', end: '22:15:00', crossesMidnight: false },
    '3': { start: '22:15:00', end: '06:15:00', crossesMidnight: true }
};

function normalizeShift(rawShift) {
    if (rawShift === null || rawShift === undefined) return null;
    const normalized = String(rawShift).trim().toUpperCase();
    if (!normalized || normalized === 'ALL') return null;
    if (normalized === '1' || normalized === '1ST' || normalized === 'SHIFT_1' || normalized === 'SHIFT-1') return '1';
    if (normalized === '2' || normalized === '2ND' || normalized === 'SHIFT_2' || normalized === 'SHIFT-2') return '2';
    if (normalized === '3' || normalized === '3RD' || normalized === 'SHIFT_3' || normalized === 'SHIFT-3') return '3';
    return null;
}

function sanitizeTimeZone(rawTz) {
    const fallback = 'Asia/Kolkata';
    if (!rawTz || typeof rawTz !== 'string') return fallback;
    const candidate = rawTz.trim();
    if (!/^[A-Za-z0-9_+\-/]{1,64}$/.test(candidate)) return fallback;
    try {
        new Intl.DateTimeFormat('en-US', { timeZone: candidate });
        return candidate;
    } catch {
        return fallback;
    }
}

function quoteTableColumn(tableAlias, colName, dialect) {
    if (dialect === 'mysql' || dialect === 'mariadb') {
        return `\`${tableAlias}\`.\`${colName}\``;
    }
    return `"${tableAlias}"."${colName}"`;
}

function buildShiftCondition(tableAlias, colName, shiftKey, dialect, timeZone) {
    const window = SHIFT_WINDOWS[shiftKey];
    if (!window) return null;
    const colSql = quoteTableColumn(tableAlias, colName, dialect);

    let timeExpr;
    if (dialect === 'postgres') {
        const escapedTz = db.sequelize.escape(sanitizeTimeZone(timeZone));
        timeExpr = `(${colSql} AT TIME ZONE ${escapedTz})::time`;
    } else if (dialect === 'sqlite') {
        timeExpr = `time(${colSql}, 'localtime')`;
    } else {
        timeExpr = `TIME(${colSql})`;
    }

    const timeLit = (t) => (dialect === 'postgres' ? `TIME '${t}'` : `'${t}'`);
    if (window.crossesMidnight) {
        return db.sequelize.literal(
            `(${colSql} IS NOT NULL AND (${timeExpr} >= ${timeLit(window.start)} OR ${timeExpr} < ${timeLit(window.end)}))`
        );
    }
    return db.sequelize.literal(
        `(${colSql} IS NOT NULL AND ${timeExpr} >= ${timeLit(window.start)} AND ${timeExpr} < ${timeLit(window.end)})`
    );
}

/**
 * Shared filter & sort builder for Aging reports, Kanban aging, Excel export, and CSV stream.
 * Ensures 100% parity across table views and exports.
 */
function buildAgingQueryOptions(body = {}, { forceKanban = false } = {}) {
    const {
        search = '',
        ageBucket = 'ALL',
        slaStatus = 'ALL',
        processStatus = 'ALL',
        pickStatus = 'ALL',
        modelNumber = '',
        scannedBy = '',
        binId = '',
        binMatchMode = 'partial',
        startDate = null,
        endDate = null,
        endExclusive = false,
        shift = 'ALL',
        timeZone = 'Asia/Kolkata',
        sortField = 'scanned_at',
        sortDirection = 'ASC'
    } = body || {};

    const now = new Date();
    const dialect = db.sequelize.getDialect();
    const likeOp = dialect === 'postgres' ? Op.iLike : Op.like;
    const whereClause = {};
    const andClauses = [];

    let huWhere = null;
    let huRequired = false;
    let compWhere = null;
    let compRequired = false;
    let pickWhere = null;
    let pickRequired = false;

    // 1. Pick Status filter
    if (pickStatus === 'ACTIVE') {
        whereClause.pick_status = { [Op.in]: ['AVAILABLE', 'HOLD'] };
    } else if (pickStatus && pickStatus !== 'ALL') {
        whereClause.pick_status = pickStatus;
    }

    // 2. Process Status filter
    if (forceKanban) {
        if (processStatus === 'KANBAN-IN') {
            whereClause.process_status = { [Op.in]: ['KANBAN-IN', 'KANBAN_IN'] };
        } else if (processStatus === 'KANBAN-RTN') {
            whereClause.process_status = { [Op.in]: ['KANBAN-RTN', 'KANBAN_RTN'] };
        } else if (processStatus === 'KANBAN-OUT') {
            whereClause.process_status = { [Op.in]: ['KANBAN-OUT', 'KANBAN_OUT'] };
        } else {
            whereClause.process_status = { [Op.in]: ['KANBAN-IN', 'KANBAN_IN', 'KANBAN-RTN', 'KANBAN_RTN', 'KANBAN-OUT', 'KANBAN_OUT'] };
        }
    } else if (processStatus === 'KANBAN_ONLY') {
        whereClause.process_status = { [Op.in]: ['KANBAN-IN', 'KANBAN_IN', 'KANBAN-RTN', 'KANBAN_RTN', 'KANBAN-OUT', 'KANBAN_OUT'] };
    } else if (processStatus === 'KANBAN-IN') {
        whereClause.process_status = { [Op.in]: ['KANBAN-IN', 'KANBAN_IN'] };
    } else if (processStatus === 'KANBAN-RTN') {
        whereClause.process_status = { [Op.in]: ['KANBAN-RTN', 'KANBAN_RTN'] };
    } else if (processStatus === 'KANBAN-OUT') {
        whereClause.process_status = { [Op.in]: ['KANBAN-OUT', 'KANBAN_OUT'] };
    } else if (processStatus === 'STANDARD_PUT') {
        whereClause.process_status = {
            [Op.or]: [
                { [Op.is]: null },
                { [Op.notIn]: ['KANBAN-IN', 'KANBAN_IN', 'KANBAN-RTN', 'KANBAN_RTN', 'KANBAN-OUT', 'KANBAN_OUT'] }
            ]
        };
    }

    // 3. Model Number filter
    if (modelNumber && String(modelNumber).trim() !== '') {
        whereClause.model_number = { [likeOp]: `%${String(modelNumber).trim()}%` };
    }

    // 4. Scanned By filter
    if (scannedBy && String(scannedBy).trim() !== '') {
        whereClause.scanned_by = { [likeOp]: `%${String(scannedBy).trim()}%` };
    }

    // 5. Bin / Handling Unit filter (supports exact selection, partial search, __UNASSIGNED__, and optional #slot)
    if (binId && String(binId).trim() !== '' && String(binId).trim().toUpperCase() !== 'ALL') {
        const rawBin = String(binId).trim();
        const upperBin = rawBin.toUpperCase();

        if (
            upperBin === '__UNASSIGNED__' ||
            upperBin === 'UNASSIGNED' ||
            upperBin === 'UNASSIGNED (NO BIN)' ||
            upperBin === 'NO BIN'
        ) {
            whereClause.handling_unit_id = { [Op.is]: null };
        } else {
            // Optional compartment syntax: BIN-00001#05 or BIN-00001:05 or #05
            const slotMatch = rawBin.match(/^(.*?)(?:\s*[#:]\s*(\d+))$/);
            const huPart = slotMatch ? slotMatch[1].trim() : rawBin;
            const slotNum = slotMatch ? parseInt(slotMatch[2], 10) : null;

            if (huPart) {
                if (binMatchMode === 'exact') {
                    huWhere = db.sequelize.where(
                        db.sequelize.fn('UPPER', db.sequelize.col('handling_unit.hu_id')),
                        huPart.toUpperCase()
                    );
                } else {
                    huWhere = { hu_id: { [likeOp]: `%${huPart}%` } };
                }
                huRequired = true;
            }

            if (slotNum !== null && !isNaN(slotNum) && slotNum > 0) {
                compWhere = { compartment_number: slotNum };
                compRequired = true;
            }
        }
    }

    // 6. Search filter (serial, model, revision, batch, family, or hold reason)
    if (search && String(search).trim() !== '') {
        const trimmed = String(search).trim();
        whereClause[Op.or] = [
            { serial_number: { [likeOp]: `%${trimmed}%` } },
            { model_number: { [likeOp]: `%${trimmed}%` } },
            { revision: { [likeOp]: `%${trimmed}%` } },
            { batch_id: { [likeOp]: `%${trimmed}%` } },
            { family_text: { [likeOp]: `%${trimmed}%` } },
            { hold_reason: { [likeOp]: `%${trimmed}%` } }
        ];
    }

    // 7. Automatic Date range & Shift filter:
    //    - PICKED / KANBAN-OUT -> Outbound Pick time (pick.scanned_at)
    //    - In-stock / Inbound process -> Inbound PUT time (put.scanned_at)
    //    - ALL statuses & ALL / Any Kanban -> either Inbound OR Outbound Pick time in range
    const dateFilter = {};
    if (startDate) {
        const parsedStart = parseFilterDate(startDate, false);
        if (parsedStart) dateFilter[Op.gte] = parsedStart;
    }
    if (endDate) {
        const isEndExclusive = Boolean(endExclusive);
        const parsedEnd = parseFilterDate(endDate, !isEndExclusive);
        if (parsedEnd) {
            if (isEndExclusive) {
                dateFilter[Op.lt] = parsedEnd;
            } else {
                dateFilter[Op.lte] = parsedEnd;
            }
        }
    }

    const hasDateFilter = Reflect.ownKeys(dateFilter).length > 0;
    const normalizedShift = normalizeShift(shift);
    const safeTz = normalizedShift ? sanitizeTimeZone(timeZone) : null;

    if (hasDateFilter || normalizedShift) {
        const isOutboundOnly = pickStatus === 'PICKED' || processStatus === 'KANBAN-OUT';
        const isInboundOnly =
            ['ACTIVE', 'AVAILABLE', 'HOLD'].includes(pickStatus) ||
            ['KANBAN-IN', 'KANBAN-RTN', 'STANDARD_PUT'].includes(processStatus);

        const putDateCond = hasDateFilter ? { scanned_at: dateFilter } : null;
        const pickDateCond = hasDateFilter
            ? db.sequelize.where(db.sequelize.col('pick.scanned_at'), dateFilter)
            : null;
        const putShiftCond = normalizedShift
            ? buildShiftCondition('put', 'scanned_at', normalizedShift, dialect, safeTz)
            : null;
        const pickShiftCond = normalizedShift
            ? buildShiftCondition('pick', 'scanned_at', normalizedShift, dialect, safeTz)
            : null;

        if (isOutboundOnly) {
            const pickConds = [];
            if (hasDateFilter) pickConds.push({ scanned_at: dateFilter });
            if (pickShiftCond) pickConds.push(pickShiftCond);
            pickWhere = pickConds.length === 1 ? pickConds[0] : { [Op.and]: pickConds };
            pickRequired = true;
        } else if (isInboundOnly || forceKanban) {
            if (putDateCond) andClauses.push(putDateCond);
            if (putShiftCond) andClauses.push(putShiftCond);
        } else {
            const putBranch = [putDateCond, putShiftCond].filter(Boolean);
            const pickBranch = [pickDateCond, pickShiftCond].filter(Boolean);
            andClauses.push({
                [Op.or]: [
                    putBranch.length === 1 ? putBranch[0] : { [Op.and]: putBranch },
                    pickBranch.length === 1 ? pickBranch[0] : { [Op.and]: pickBranch }
                ]
            });
        }
    }

    // 8. Age Bucket filter (aligned with getAgeBucket integer-day boundaries)
    if (ageBucket && ageBucket !== 'ALL') {
        const DAY_MS = 24 * 60 * 60 * 1000;
        const h24 = new Date(now.getTime() - DAY_MS);
        const d1 = h24;
        const d4 = new Date(now.getTime() - 4 * DAY_MS);
        const d8 = new Date(now.getTime() - 8 * DAY_MS);
        const d16 = new Date(now.getTime() - 16 * DAY_MS);
        const d30 = new Date(now.getTime() - 30 * DAY_MS);
        const d31 = new Date(now.getTime() - 31 * DAY_MS);
        const d60 = new Date(now.getTime() - 60 * DAY_MS);
        const d61 = new Date(now.getTime() - 61 * DAY_MS);
        const d120 = new Date(now.getTime() - 120 * DAY_MS);
        const d121 = new Date(now.getTime() - 121 * DAY_MS);

        let bucketRange = null;
        if (ageBucket === '<24h' || ageBucket === '0-1') {
            bucketRange = { [Op.gt]: h24 };
        } else if (ageBucket === '1-3') {
            bucketRange = { [Op.lte]: d1, [Op.gt]: d4 };
        } else if (ageBucket === '4-7') {
            bucketRange = { [Op.lte]: d4, [Op.gt]: d8 };
        } else if (ageBucket === '0-7') {
            bucketRange = { [Op.gt]: d8 };
        } else if (ageBucket === '8-15') {
            bucketRange = { [Op.lte]: d8, [Op.gt]: d16 };
        } else if (ageBucket === '16-30') {
            bucketRange = { [Op.lte]: d16, [Op.gt]: d31 };
        } else if (ageBucket === '31-60') {
            bucketRange = { [Op.lte]: d31, [Op.gt]: d61 };
        } else if (ageBucket === '61-120') {
            bucketRange = { [Op.lte]: d61, [Op.gt]: d121 };
        } else if (ageBucket === '120+') {
            bucketRange = { [Op.lte]: d120 };
        } else if (ageBucket === '60+') {
            bucketRange = { [Op.lte]: d60 };
        } else if (ageBucket === '30+' || ageBucket === 'CRITICAL_30_PLUS') {
            bucketRange = { [Op.lte]: d30 };
        }

        if (bucketRange) {
            andClauses.push({ scanned_at: bucketRange });
        }
    }

    // 9. SLA Status filter (applies to Kanban items)
    if (slaStatus && slaStatus !== 'ALL') {
        const h24 = new Date(now.getTime() - 24 * 60 * 60 * 1000);
        const h48 = new Date(now.getTime() - 48 * 60 * 60 * 1000);
        const h72 = new Date(now.getTime() - 72 * 60 * 60 * 1000);

        if (!forceKanban && !whereClause.process_status) {
            whereClause.process_status = { [Op.in]: ['KANBAN-IN', 'KANBAN_IN', 'KANBAN-RTN', 'KANBAN_RTN'] };
        }

        let slaRange = null;
        if (slaStatus === 'NORMAL') {
            slaRange = { [Op.gte]: h24 };
        } else if (slaStatus === 'ATTENTION') {
            slaRange = { [Op.lt]: h24, [Op.gte]: h48 };
        } else if (slaStatus === 'WARNING') {
            slaRange = { [Op.lt]: h48, [Op.gte]: h72 };
        } else if (slaStatus === 'OVERDUE') {
            slaRange = { [Op.lt]: h72 };
        }

        if (slaRange) {
            andClauses.push({ scanned_at: slaRange });
        }
    }

    if (andClauses.length === 1 && andClauses[0].scanned_at) {
        whereClause.scanned_at = andClauses[0].scanned_at;
    } else if (andClauses.length > 0) {
        whereClause[Op.and] = andClauses;
    }

    // 10. Sorting mapping
    const allowedSort = ['scanned_at', 'pick_scanned_at', 'birth_date', 'serial_number', 'model_number', 'revision', 'batch_id', 'family_text', 'pick_status', 'hold_reason', 'scanned_by'];
    const safeSortField = allowedSort.includes(sortField) ? sortField : 'scanned_at';
    const safeSortDir = sortDirection?.toUpperCase() === 'DESC' ? 'DESC' : 'ASC';
    const isPostgres = dialect === 'postgres';
    let orderClause;
    if (safeSortField === 'pick_scanned_at') {
        orderClause = isPostgres
            ? [[db.pick, 'scanned_at', `${safeSortDir} NULLS LAST`]]
            : [[db.pick, 'scanned_at', safeSortDir]];
    } else if (safeSortField === 'birth_date' || safeSortField === 'hold_reason') {
        orderClause = isPostgres
            ? [[safeSortField, `${safeSortDir} NULLS LAST`]]
            : [[safeSortField, safeSortDir]];
    } else {
        orderClause = [[safeSortField, safeSortDir]];
    }

    return {
        whereClause,
        huWhere,
        huRequired,
        compWhere,
        compRequired,
        pickWhere,
        pickRequired,
        orderClause,
        now
    };
}

const AGING_STATS_CACHE_TTL_MS = 30000;
let agingStatsCache = null;
let pendingAgingStatsRequest = null;

const origPutFindOneForAging = db.put.findOne;
const origPutCountForAging = db.put.count;
const origSequelizeQueryForAging = db.sequelize.query;

function isUsingNativeAgingModels() {
    return (
        db.put.findOne === origPutFindOneForAging &&
        db.put.count === origPutCountForAging &&
        db.sequelize.query === origSequelizeQueryForAging
    );
}

function clearAgingStatsCache() {
    agingStatsCache = null;
}

/**
 * GET /api/report/aging/stats
 * Overview KPIs for Serial Number Aging & Kanban In Aging Check
 */
exports.getAgingStats = asyncHandler(async (req, res) => {
    try {
        const forceRefresh = req.query?.forceRefresh === 'true' || req.body?.forceRefresh === true;
        const canUseCache = isUsingNativeAgingModels() && !forceRefresh;
        if (canUseCache) {
            if (agingStatsCache && agingStatsCache.expiresAt > Date.now()) {
                return res.status(200).json(agingStatsCache.payload);
            }
            if (pendingAgingStatsRequest) {
                const payload = await pendingAgingStatsRequest;
                return res.status(200).json(payload);
            }
        }

        const computeAgingStats = async () => {
            const now = new Date();
            const d7 = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
            const d15 = new Date(now.getTime() - 15 * 24 * 60 * 60 * 1000);
            const d30 = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
            const d60 = new Date(now.getTime() - 60 * 24 * 60 * 60 * 1000);

            const h24 = new Date(now.getTime() - 24 * 60 * 60 * 1000);
            const h48 = new Date(now.getTime() - 48 * 60 * 60 * 1000);
            const h72 = new Date(now.getTime() - 72 * 60 * 60 * 1000);

            const activeFilter = { pick_status: { [Op.in]: ['AVAILABLE', 'HOLD'] } };
            const kanbanFilter = {
                ...activeFilter,
                process_status: { [Op.in]: ['KANBAN-IN', 'KANBAN_IN', 'KANBAN-RTN', 'KANBAN_RTN'] }
            };

            const tableName = db.sequelize.getDialect() === 'postgres' ? '"put"' : 'put';
            const aggSql = `
                SELECT
                    COALESCE(SUM(CASE WHEN pick_status IN ('AVAILABLE', 'HOLD') THEN 1 ELSE 0 END), 0) AS "totalActive",
                    COALESCE(SUM(CASE WHEN pick_status = 'AVAILABLE' THEN 1 ELSE 0 END), 0) AS "totalAvailable",
                    COALESCE(SUM(CASE WHEN pick_status = 'HOLD' THEN 1 ELSE 0 END), 0) AS "totalHold",
                    COALESCE(SUM(CASE WHEN pick_status = 'PICKED' THEN 1 ELSE 0 END), 0) AS "totalPicked",
                    COALESCE(SUM(CASE WHEN pick_status IN ('AVAILABLE', 'HOLD') AND scanned_at >= :d7 THEN 1 ELSE 0 END), 0) AS "bucket0to7",
                    COALESCE(SUM(CASE WHEN pick_status IN ('AVAILABLE', 'HOLD') AND scanned_at < :d7 AND scanned_at >= :d15 THEN 1 ELSE 0 END), 0) AS "bucket8to15",
                    COALESCE(SUM(CASE WHEN pick_status IN ('AVAILABLE', 'HOLD') AND scanned_at < :d15 AND scanned_at >= :d30 THEN 1 ELSE 0 END), 0) AS "bucket16to30",
                    COALESCE(SUM(CASE WHEN pick_status IN ('AVAILABLE', 'HOLD') AND scanned_at < :d30 AND scanned_at >= :d60 THEN 1 ELSE 0 END), 0) AS "bucket31to60",
                    COALESCE(SUM(CASE WHEN pick_status IN ('AVAILABLE', 'HOLD') AND scanned_at < :d60 THEN 1 ELSE 0 END), 0) AS "bucket60plus",
                    COALESCE(SUM(CASE WHEN pick_status IN ('AVAILABLE', 'HOLD') AND process_status IN ('KANBAN-IN', 'KANBAN_IN', 'KANBAN-RTN', 'KANBAN_RTN') THEN 1 ELSE 0 END), 0) AS "totalKanbanActive",
                    COALESCE(SUM(CASE WHEN pick_status IN ('AVAILABLE', 'HOLD') AND process_status IN ('KANBAN-RTN', 'KANBAN_RTN') THEN 1 ELSE 0 END), 0) AS "kanbanReturnsActive",
                    COALESCE(SUM(CASE WHEN pick_status IN ('AVAILABLE', 'HOLD') AND process_status IN ('KANBAN-IN', 'KANBAN_IN', 'KANBAN-RTN', 'KANBAN_RTN') AND scanned_at >= :h24 THEN 1 ELSE 0 END), 0) AS "kanbanSlaNormal",
                    COALESCE(SUM(CASE WHEN pick_status IN ('AVAILABLE', 'HOLD') AND process_status IN ('KANBAN-IN', 'KANBAN_IN', 'KANBAN-RTN', 'KANBAN_RTN') AND scanned_at < :h24 AND scanned_at >= :h48 THEN 1 ELSE 0 END), 0) AS "kanbanSlaAttention",
                    COALESCE(SUM(CASE WHEN pick_status IN ('AVAILABLE', 'HOLD') AND process_status IN ('KANBAN-IN', 'KANBAN_IN', 'KANBAN-RTN', 'KANBAN_RTN') AND scanned_at < :h48 AND scanned_at >= :h72 THEN 1 ELSE 0 END), 0) AS "kanbanSlaWarning",
                    COALESCE(SUM(CASE WHEN pick_status IN ('AVAILABLE', 'HOLD') AND process_status IN ('KANBAN-IN', 'KANBAN_IN', 'KANBAN-RTN', 'KANBAN_RTN') AND scanned_at < :h72 THEN 1 ELSE 0 END), 0) AS "kanbanSlaOverdue"
                FROM ${tableName}
            `;

            const [aggRows, oldestActiveUnit, oldestKanbanUnit] = await Promise.all([
                db.sequelize.query(aggSql, {
                    replacements: { d7, d15, d30, d60, h24, h48, h72 },
                    type: db.Sequelize.QueryTypes.SELECT,
                }),
                db.put.findOne({
                    where: activeFilter,
                    order: [['scanned_at', 'ASC']],
                    attributes: ['id', 'serial_number', 'model_number', 'scanned_at', 'birth_date']
                }),
                db.put.findOne({
                    where: kanbanFilter,
                    order: [['scanned_at', 'ASC']],
                    attributes: ['id', 'serial_number', 'model_number', 'scanned_at', 'process_status']
                })
            ]);

            const agg = aggRows?.[0] || {};
            const toInt = (val) => parseInt(val || 0, 10) || 0;

            let oldestActiveFormatted = null;
            if (oldestActiveUnit) {
                const age = calculateAge(oldestActiveUnit.scanned_at, now);
                oldestActiveFormatted = {
                    serial_number: oldestActiveUnit.serial_number,
                    model_number: oldestActiveUnit.model_number,
                    scanned_at: oldestActiveUnit.scanned_at,
                    age_days: age.days,
                    age_hours: age.hours
                };
            }

            let oldestKanbanFormatted = null;
            if (oldestKanbanUnit) {
                const age = calculateAge(oldestKanbanUnit.scanned_at, now);
                oldestKanbanFormatted = {
                    serial_number: oldestKanbanUnit.serial_number,
                    model_number: oldestKanbanUnit.model_number,
                    scanned_at: oldestKanbanUnit.scanned_at,
                    process_status: oldestKanbanUnit.process_status,
                    dwell_hours: age.totalHours,
                    dwell_days: age.days
                };
            }

            return {
                inventory: {
                    totalActive: toInt(agg.totalActive),
                    totalAvailable: toInt(agg.totalAvailable),
                    totalHold: toInt(agg.totalHold),
                    totalPicked: toInt(agg.totalPicked),
                    oldestUnit: oldestActiveFormatted,
                    buckets: {
                        '0-7': toInt(agg.bucket0to7),
                        '8-15': toInt(agg.bucket8to15),
                        '16-30': toInt(agg.bucket16to30),
                        '31-60': toInt(agg.bucket31to60),
                        '60+': toInt(agg.bucket60plus)
                    }
                },
                kanban: {
                    totalActive: toInt(agg.totalKanbanActive),
                    returnsCount: toInt(agg.kanbanReturnsActive),
                    oldestUnit: oldestKanbanFormatted,
                    sla: {
                        normal: toInt(agg.kanbanSlaNormal),
                        attention: toInt(agg.kanbanSlaAttention),
                        warning: toInt(agg.kanbanSlaWarning),
                        overdue: toInt(agg.kanbanSlaOverdue)
                    }
                }
            };
        };

        let responsePayload;
        if (canUseCache) {
            const promise = computeAgingStats();
            pendingAgingStatsRequest = promise;
            try {
                responsePayload = await promise;
                agingStatsCache = {
                    payload: responsePayload,
                    expiresAt: Date.now() + AGING_STATS_CACHE_TTL_MS,
                };
            } finally {
                pendingAgingStatsRequest = null;
            }
        } else {
            responsePayload = await computeAgingStats();
        }

        return res.status(200).json(responsePayload);
    } catch (err) {
        console.error('getAgingStats error:', err);
        return res.status(500).json({ error: err.message || 'Failed to fetch aging stats.' });
    }
});

/**
 * Execute findAndCountAll with page clamping so shrinking datasets never strand users on empty pages.
 */
async function findPaginatedPuts(baseQueryOptions, pageNum, pageSize) {
    let effectivePage = pageNum;
    let queryResult = await db.put.findAndCountAll({
        ...baseQueryOptions,
        limit: pageSize,
        offset: (effectivePage - 1) * pageSize
    });

    const totalPages = Math.max(1, Math.ceil(queryResult.count / pageSize));
    if (queryResult.count > 0 && effectivePage > totalPages) {
        effectivePage = totalPages;
        queryResult = await db.put.findAndCountAll({
            ...baseQueryOptions,
            limit: pageSize,
            offset: (effectivePage - 1) * pageSize
        });
    }

    return {
        count: queryResult.count,
        rows: queryResult.rows,
        effectivePage
    };
}

async function loadHoldMetaMapForRows(rows) {
    if (!Array.isArray(rows) || rows.length === 0) return new Map();
    const { getHoldSerialMetadataMap } = require('../utils/holdExcelSync');
    return getHoldSerialMetadataMap(rows.map((r) => r.serial_number)).catch(() => new Map());
}

function resolveHoldMetaFields(row, excelMetaMap) {
    const snUpper = row?.serial_number ? String(row.serial_number).trim().toUpperCase() : '';
    const excelMeta = snUpper && excelMetaMap ? excelMetaMap.get(snUpper) : null;
    const directReason = row?.hold_reason && String(row.hold_reason).trim() !== '' ? String(row.hold_reason).trim() : null;
    const excelReason = excelMeta?.hold_reason && String(excelMeta.hold_reason).trim() !== '' ? String(excelMeta.hold_reason).trim() : null;
    return {
        hold_reason: directReason || (row?.pick_status === 'HOLD' ? excelReason : null) || null,
        hold_source: row?.hold_source || null,
        hold_type: row?.hold_type || null,
        hold_excel_status: row?.hold_excel_status || excelMeta?.hold_status || null,
        hold_excel_reason: excelReason,
        hold_excel_type: row?.hold_type || excelMeta?.hold_type || null
    };
}

function formatHoldReasonExport(row, excelMetaMap) {
    const holdFields = resolveHoldMetaFields(row, excelMetaMap);
    if (holdFields.hold_reason && holdFields.hold_reason !== 'N/A') {
        return holdFields.hold_reason;
    }
    if (holdFields.hold_excel_reason && holdFields.hold_excel_reason !== 'N/A') {
        return `${holdFields.hold_excel_reason} (Excel: ${holdFields.hold_excel_status || 'Release'})`;
    }
    return 'N/A';
}

/**
 * POST /api/report/aging/serial
 * Paginated report for Unified Serial Number & Kanban In Aging
 */
exports.getSerialAgingList = asyncHandler(async (req, res) => {
    try {
        const {
            page = 1,
            size = 100
        } = req.body || {};

        const pageNum = Math.max(1, parseInt(page, 10) || 1);
        const pageSize = Math.max(1, parseInt(size, 10) || 100);

        const {
            whereClause,
            huWhere,
            huRequired,
            compWhere,
            compRequired,
            pickWhere,
            pickRequired,
            orderClause,
            now
        } = buildAgingQueryOptions(req.body || {});

        const { count, rows, effectivePage } = await findPaginatedPuts(
            {
                where: whereClause,
                include: [
                    {
                        model: db.handling_unit,
                        attributes: ['id', 'hu_id', 'storage_status', 'bin_type_id'],
                        ...(huWhere ? { where: huWhere, required: huRequired } : {}),
                        include: [{ model: db.bin_type, attributes: ['bin_name', 'name'] }]
                    },
                    {
                        model: db.compartment,
                        attributes: ['id', 'compartment_number', 'status'],
                        ...(compWhere ? { where: compWhere, required: compRequired } : {})
                    },
                    {
                        model: db.pick,
                        attributes: ['id', 'scanned_at'],
                        ...(pickWhere ? { where: pickWhere, required: pickRequired } : { required: false })
                    }
                ],
                order: orderClause
            },
            pageNum,
            pageSize
        );

        const excelMetaMap = await loadHoldMetaMapForRows(rows);

        // Enrich items with both Serial Aging and Kanban Aging calculations
        const items = rows.map(r => {
            const inDate = r.scanned_at || r.createdAt;
            const isPicked = r.pick_status === 'PICKED' || Boolean(r.pick_id);
            const pickTimestamp = isPicked ? (r.pick?.scanned_at || r.updatedAt || null) : null;
            const outDate = isPicked ? (pickTimestamp || now) : now;
            const inOutAge = calculateAge(inDate, outDate);
            const kardexAge = calculateAge(r.scanned_at, now);
            const birthAge = r.birth_date ? calculateAge(r.birth_date, now) : null;
            const birthToInAge = (r.birth_date && r.scanned_at) ? calculateAge(r.birth_date, new Date(r.scanned_at)) : null;
            const bucket = getAgeBucket(inOutAge.days, inOutAge.totalHours);

            const isKanban = ['KANBAN-IN', 'KANBAN_IN', 'KANBAN-OUT', 'KANBAN_OUT', 'KANBAN-RTN', 'KANBAN_RTN'].some(k =>
                r.process_status?.toUpperCase()?.includes(k)
            );
            const kanbanSla = isKanban ? getKanbanSlaStatus(inOutAge.totalHours) : null;
            const holdFields = resolveHoldMetaFields(r, excelMetaMap);

            return {
                id: r.id,
                serial_number: r.serial_number,
                model_number: r.model_number,
                revision: r.revision || null,
                batch_id: r.batch_id || null,
                family_text: r.family_text || null,
                process_status: r.process_status,
                pick_status: r.pick_status,
                ...holdFields,
                pv_status: r.pv_status,
                scanned_at: r.scanned_at,
                birth_date: r.birth_date,
                scanned_by: r.scanned_by,
                hu_id: r.handling_unit?.hu_id || null,
                bin_type: r.handling_unit?.bin_type?.bin_name || r.handling_unit?.bin_type?.name || null,
                storage_status: r.handling_unit?.storage_status || null,
                compartment_number: r.compartment?.compartment_number || null,
                compartment_status: r.compartment?.status || (r.compartment?.compartment_number ? 'OCCUPIED' : null),
                birth_to_in_days: birthToInAge ? birthToInAge.days : null,
                birth_to_in_hours: birthToInAge ? birthToInAge.hours : null,
                birth_to_in_formatted: birthToInAge ? `${birthToInAge.days}d ${birthToInAge.hours}h` : 'N/A',
                kanban_in_out_days: inOutAge.days,
                kanban_in_out_hours: inOutAge.hours,
                kanban_in_out_minutes: inOutAge.minutes,
                kanban_in_out_formatted: `${inOutAge.days}d ${inOutAge.hours}h ${inOutAge.minutes}m`,
                is_picked: isPicked,
                pick_date: isPicked ? outDate : null,
                kardex_age_days: inOutAge.days,
                kardex_age_hours: inOutAge.hours,
                kardex_age_minutes: inOutAge.minutes,
                kardex_total_hours: inOutAge.totalHours,
                birth_age_days: birthAge ? birthAge.days : null,
                age_bucket: bucket,
                is_kanban: isKanban,
                kanban_dwell_hours: isKanban ? inOutAge.totalHours : null,
                kanban_dwell_days: isKanban ? inOutAge.days : null,
                kanban_dwell_minutes: isKanban ? inOutAge.minutes : null,
                kanban_sla_status: kanbanSla
            };
        });

        return res.status(200).json({
            data: items,
            totalItems: count,
            totalPages: Math.ceil(count / pageSize),
            page: effectivePage,
            size: pageSize
        });
    } catch (err) {
        console.error('getSerialAgingList error:', err);
        return res.status(500).json({ error: err.message || 'Failed to fetch serial aging list.' });
    }
});

/**
 * POST /api/report/aging/kanban
 * Paginated report for Kanban In Aging Check
 */
exports.getKanbanAgingList = asyncHandler(async (req, res) => {
    try {
        const {
            page = 1,
            size = 100
        } = req.body || {};

        const pageNum = Math.max(1, parseInt(page, 10) || 1);
        const pageSize = Math.max(1, parseInt(size, 10) || 100);

        const {
            whereClause,
            huWhere,
            huRequired,
            compWhere,
            compRequired,
            pickWhere,
            pickRequired,
            orderClause,
            now
        } = buildAgingQueryOptions(req.body || {}, { forceKanban: true });

        const { count, rows, effectivePage } = await findPaginatedPuts(
            {
                where: whereClause,
                include: [
                    {
                        model: db.handling_unit,
                        attributes: ['id', 'hu_id', 'storage_status'],
                        ...(huWhere ? { where: huWhere, required: huRequired } : {})
                    },
                    {
                        model: db.compartment,
                        attributes: ['id', 'compartment_number', 'status'],
                        ...(compWhere ? { where: compWhere, required: compRequired } : {})
                    },
                    {
                        model: db.pick,
                        attributes: ['id', 'scanned_at'],
                        ...(pickWhere ? { where: pickWhere, required: pickRequired } : { required: false })
                    }
                ],
                order: orderClause
            },
            pageNum,
            pageSize
        );

        const items = rows.map(r => {
            const age = calculateAge(r.scanned_at, now);
            const birthAge = r.birth_date ? calculateAge(r.birth_date, now) : null;
            const sla = getKanbanSlaStatus(age.totalHours);

            return {
                id: r.id,
                serial_number: r.serial_number,
                model_number: r.model_number,
                revision: r.revision || null,
                batch_id: r.batch_id || null,
                family_text: r.family_text || null,
                process_status: r.process_status,
                pick_status: r.pick_status,
                hold_reason: r.hold_reason || null,
                hold_source: r.hold_source || null,
                hold_type: r.hold_type || null,
                pv_status: r.pv_status,
                scanned_at: r.scanned_at,
                birth_date: r.birth_date,
                scanned_by: r.scanned_by,
                hu_id: r.handling_unit?.hu_id || null,
                storage_status: r.handling_unit?.storage_status || null,
                compartment_number: r.compartment?.compartment_number || null,
                dwell_days: age.days,
                dwell_hours: age.hours,
                dwell_minutes: age.minutes,
                dwell_total_hours: age.totalHours,
                birth_age_days: birthAge ? birthAge.days : null,
                sla_status: sla
            };
        });

        return res.status(200).json({
            data: items,
            totalItems: count,
            totalPages: Math.ceil(count / pageSize),
            page: effectivePage,
            size: pageSize
        });
    } catch (err) {
        console.error('getKanbanAgingList error:', err);
        return res.status(500).json({ error: err.message || 'Failed to fetch kanban aging list.' });
    }
});

/**
 * Builds Sequelize filter/sort options on kanban_transaction so every IN, RTN, and OUT event
 * exports as its own separate row in a single sheet.
 */
function buildTransactionExportQueryOptions(body = {}) {
    const {
        search = '',
        ageBucket = 'ALL',
        slaStatus = 'ALL',
        processStatus = 'ALL',
        pickStatus = 'ALL',
        modelNumber = '',
        scannedBy = '',
        binId = '',
        binMatchMode = 'partial',
        startDate = null,
        endDate = null,
        endExclusive = false,
        shift = 'ALL',
        timeZone = 'Asia/Kolkata',
        sortField = 'scanned_at',
        sortDirection = 'ASC'
    } = body || {};

    const now = new Date();
    const dialect = db.sequelize.getDialect();
    const likeOp = dialect === 'postgres' ? Op.iLike : Op.like;
    const whereClause = {};
    const andClauses = [];
    const putWhere = {};
    let putRequired = false;

    // 0. Pick Status filter on joined put record (ACTIVE = AVAILABLE + HOLD, AVAILABLE, HOLD, PICKED)
    if (pickStatus === 'ACTIVE') {
        putWhere.pick_status = { [Op.in]: ['AVAILABLE', 'HOLD'] };
        putRequired = true;
    } else if (pickStatus && pickStatus !== 'ALL') {
        putWhere.pick_status = pickStatus;
        putRequired = true;
    }

    // 0b. Age Bucket filter on joined put.scanned_at
    if (ageBucket && ageBucket !== 'ALL') {
        const DAY_MS = 24 * 60 * 60 * 1000;
        const h24 = new Date(now.getTime() - DAY_MS);
        const d1 = h24;
        const d4 = new Date(now.getTime() - 4 * DAY_MS);
        const d8 = new Date(now.getTime() - 8 * DAY_MS);
        const d16 = new Date(now.getTime() - 16 * DAY_MS);
        const d30 = new Date(now.getTime() - 30 * DAY_MS);
        const d31 = new Date(now.getTime() - 31 * DAY_MS);
        const d60 = new Date(now.getTime() - 60 * DAY_MS);
        const d61 = new Date(now.getTime() - 61 * DAY_MS);
        const d120 = new Date(now.getTime() - 120 * DAY_MS);
        const d121 = new Date(now.getTime() - 121 * DAY_MS);

        let bucketRange = null;
        if (ageBucket === '<24h' || ageBucket === '0-1') {
            bucketRange = { [Op.gt]: h24 };
        } else if (ageBucket === '1-3') {
            bucketRange = { [Op.lte]: d1, [Op.gt]: d4 };
        } else if (ageBucket === '4-7') {
            bucketRange = { [Op.lte]: d4, [Op.gt]: d8 };
        } else if (ageBucket === '0-7') {
            bucketRange = { [Op.gt]: d8 };
        } else if (ageBucket === '8-15') {
            bucketRange = { [Op.lte]: d8, [Op.gt]: d16 };
        } else if (ageBucket === '16-30') {
            bucketRange = { [Op.lte]: d16, [Op.gt]: d31 };
        } else if (ageBucket === '31-60') {
            bucketRange = { [Op.lte]: d31, [Op.gt]: d61 };
        } else if (ageBucket === '61-120') {
            bucketRange = { [Op.lte]: d61, [Op.gt]: d121 };
        } else if (ageBucket === '120+') {
            bucketRange = { [Op.lte]: d120 };
        } else if (ageBucket === '60+') {
            bucketRange = { [Op.lte]: d60 };
        } else if (ageBucket === '30+' || ageBucket === 'CRITICAL_30_PLUS') {
            bucketRange = { [Op.lte]: d30 };
        }

        if (bucketRange) {
            putWhere.scanned_at = bucketRange;
            putRequired = true;
        }
    }

    // 0c. SLA Status filter on joined put.scanned_at
    if (slaStatus && slaStatus !== 'ALL') {
        const h24 = new Date(now.getTime() - 24 * 60 * 60 * 1000);
        const h48 = new Date(now.getTime() - 48 * 60 * 60 * 1000);
        const h72 = new Date(now.getTime() - 72 * 60 * 60 * 1000);

        let slaRange = null;
        if (slaStatus === 'NORMAL') {
            slaRange = { [Op.gte]: h24 };
        } else if (slaStatus === 'ATTENTION') {
            slaRange = { [Op.lt]: h24, [Op.gte]: h48 };
        } else if (slaStatus === 'WARNING') {
            slaRange = { [Op.lt]: h48, [Op.gte]: h72 };
        } else if (slaStatus === 'OVERDUE') {
            slaRange = { [Op.lt]: h72 };
        }

        if (slaRange) {
            putWhere.scanned_at = putWhere.scanned_at
                ? { [Op.and]: [putWhere.scanned_at, slaRange] }
                : slaRange;
            putRequired = true;
        }
    }

    // 1. Event Type filter (KANBAN-IN / KANBAN-RTN / KANBAN-OUT)
    //    When Pick Status is PICKED and no specific inbound process is chosen, export only KANBAN-OUT rows
    //    so picked serials don't appear twice (IN/RTN + OUT) and counts match the UI table 1:1.
    if (processStatus === 'KANBAN-IN') {
        whereClause.event_type = 'KANBAN-IN';
    } else if (processStatus === 'KANBAN-RTN') {
        whereClause.event_type = 'KANBAN-RTN';
    } else if (processStatus === 'KANBAN-OUT' || pickStatus === 'PICKED') {
        whereClause.event_type = 'KANBAN-OUT';
    } else {
        whereClause.event_type = { [Op.in]: ['KANBAN-IN', 'KANBAN-RTN', 'KANBAN-OUT'] };
    }

    // 2. Model Number filter
    if (modelNumber && String(modelNumber).trim() !== '') {
        whereClause.model_number = { [likeOp]: `%${String(modelNumber).trim()}%` };
    }

    // 3. Operator filter
    if (scannedBy && String(scannedBy).trim() !== '') {
        whereClause.operator_id = { [likeOp]: `%${String(scannedBy).trim()}%` };
    }

    // 4. Bin / Handling Unit filter (supports exact, partial, __UNASSIGNED__, and optional #slot)
    if (binId && String(binId).trim() !== '' && String(binId).trim().toUpperCase() !== 'ALL') {
        const rawBin = String(binId).trim();
        const upperBin = rawBin.toUpperCase();

        if (
            upperBin === '__UNASSIGNED__' ||
            upperBin === 'UNASSIGNED' ||
            upperBin === 'UNASSIGNED (NO BIN)' ||
            upperBin === 'NO BIN'
        ) {
            whereClause.hu_id = { [Op.is]: null };
        } else {
            const slotMatch = rawBin.match(/^(.*?)(?:\s*[#:]\s*(\d+))$/);
            const huPart = slotMatch ? slotMatch[1].trim() : rawBin;
            const slotNum = slotMatch ? parseInt(slotMatch[2], 10) : null;

            if (huPart) {
                if (binMatchMode === 'exact') {
                    andClauses.push(
                        db.sequelize.where(
                            db.sequelize.fn('UPPER', db.sequelize.col('kanban_transaction.hu_id')),
                            huPart.toUpperCase()
                        )
                    );
                } else {
                    whereClause.hu_id = { [likeOp]: `%${huPart}%` };
                }
            }

            if (slotNum !== null && !isNaN(slotNum) && slotNum > 0) {
                whereClause.compartment_number = slotNum;
            }
        }
    }

    // 5. Search filter (serial, model, revision, batch, family, or hu_id)
    if (search && String(search).trim() !== '') {
        const trimmed = String(search).trim();
        whereClause[Op.or] = [
            { serial_number: { [likeOp]: `%${trimmed}%` } },
            { model_number: { [likeOp]: `%${trimmed}%` } },
            { revision: { [likeOp]: `%${trimmed}%` } },
            { batch_id: { [likeOp]: `%${trimmed}%` } },
            { family_text: { [likeOp]: `%${trimmed}%` } },
            { hu_id: { [likeOp]: `%${trimmed}%` } }
        ];
    }

    // 6. Date range & Shift filter on event_at
    const dateFilter = {};
    if (startDate) {
        const parsedStart = parseFilterDate(startDate, false);
        if (parsedStart) dateFilter[Op.gte] = parsedStart;
    }
    if (endDate) {
        const isEndExclusive = Boolean(endExclusive);
        const parsedEnd = parseFilterDate(endDate, !isEndExclusive);
        if (parsedEnd) {
            if (isEndExclusive) {
                dateFilter[Op.lt] = parsedEnd;
            } else {
                dateFilter[Op.lte] = parsedEnd;
            }
        }
    }

    if (Reflect.ownKeys(dateFilter).length > 0) {
        andClauses.push({ event_at: dateFilter });
    }

    const normalizedShift = normalizeShift(shift);
    if (normalizedShift) {
        const safeTz = sanitizeTimeZone(timeZone);
        const shiftCond = buildShiftCondition('kanban_transaction', 'event_at', normalizedShift, dialect, safeTz);
        if (shiftCond) andClauses.push(shiftCond);
    }

    if (andClauses.length > 0) {
        whereClause[Op.and] = andClauses;
    }

    // 7. Sorting mapping
    const sortMap = {
        scanned_at: 'event_at',
        pick_scanned_at: 'event_at',
        event_at: 'event_at',
        event_type: 'event_type',
        serial_number: 'serial_number',
        model_number: 'model_number',
        revision: 'revision',
        batch_id: 'batch_id',
        family_text: 'family_text',
        scanned_by: 'operator_id',
        operator_id: 'operator_id'
    };
    const safeSortCol = sortMap[sortField] || 'event_at';
    const safeSortDir = sortDirection?.toUpperCase() === 'DESC' ? 'DESC' : 'ASC';
    const orderClause = [[safeSortCol, safeSortDir], ['id', safeSortDir]];

    return { whereClause, putWhere, putRequired, orderClause, now };
}

function buildTransactionExportInclude(putWhere = null, putRequired = false) {
    const hasPutWhere = putWhere && Reflect.ownKeys(putWhere).length > 0;
    return [
        {
            model: db.put,
            attributes: [
                'id',
                'pv_status',
                'pick_status',
                'hold_reason',
                'hold_source',
                'hold_type',
                'hold_excel_status',
                'birth_date',
                'scanned_at',
                'scanned_by',
                'pick_id'
            ],
            ...(hasPutWhere ? { where: putWhere, required: true } : { required: Boolean(putRequired) }),
            include: [
                {
                    model: db.pick,
                    attributes: ['id', 'scanned_at'],
                    required: false
                }
            ]
        },
        {
            model: db.pick,
            attributes: ['id', 'scanned_at'],
            required: false
        }
    ];
}

function buildTransactionExportItem(r, now = new Date(), excelMetaMap = null) {
    const putData = r.put || null;
    const birthDate = putData?.birth_date ?? r['put.birth_date'] ?? null;
    const scannedAt = putData?.scanned_at ?? r['put.scanned_at'] ?? null;
    const pickStatus = putData?.pick_status ?? r['put.pick_status'] ?? 'AVAILABLE';
    const putPickId = putData?.pick_id ?? r['put.pick_id'] ?? null;
    const directPickAt = r.pick?.scanned_at ?? r['pick.scanned_at'] ?? null;
    const putPickAt = putData?.pick?.scanned_at ?? r['put.pick.scanned_at'] ?? null;
    const eventTypeUpper = String(r.event_type || '').toUpperCase();
    const isPicked = pickStatus === 'PICKED' || Boolean(putPickId) || Boolean(r.pick_id) || eventTypeUpper.includes('OUT');
    const pickTimestamp = isPicked
        ? (directPickAt || putPickAt || (eventTypeUpper.includes('OUT') ? r.event_at : null))
        : null;
    const outDate = isPicked ? (pickTimestamp ? new Date(pickTimestamp) : now) : now;
    const inOutAge = scannedAt ? calculateAge(scannedAt, outDate) : { days: 0, hours: 0, minutes: 0, totalHours: 0 };
    const birthAge = birthDate ? calculateAge(birthDate, now) : null;
    const birthToInAge = (birthDate && scannedAt) ? calculateAge(birthDate, new Date(scannedAt)) : null;

    const holdSourceRow = {
        serial_number: r.serial_number,
        pick_status: pickStatus,
        hold_reason: putData?.hold_reason ?? r['put.hold_reason'] ?? null,
        hold_source: putData?.hold_source ?? r['put.hold_source'] ?? null,
        hold_type: putData?.hold_type ?? r['put.hold_type'] ?? null,
        hold_excel_status: putData?.hold_excel_status ?? r['put.hold_excel_status'] ?? null
    };
    const holdFields = resolveHoldMetaFields(holdSourceRow, excelMetaMap);

    return {
        id: r.id,
        event_type: r.event_type || 'N/A',
        event_at: r.event_at || null,
        serial_number: r.serial_number || 'N/A',
        model_number: r.model_number || 'N/A',
        revision: r.revision || 'N/A',
        batch_id: r.batch_id || 'N/A',
        family_text: r.family_text || 'N/A',
        hu_id: r.hu_id || 'N/A',
        compartment_number: r.compartment_number !== null && r.compartment_number !== undefined ? r.compartment_number : 'N/A',
        pv_status: putData?.pv_status ?? r['put.pv_status'] ?? 'PASS',
        birth_to_in_days: birthToInAge ? birthToInAge.days : 'N/A',
        in_out_days: inOutAge.days,
        in_out_duration: `${inOutAge.days}d ${inOutAge.hours}h ${inOutAge.minutes}m`,
        dwell_status: isPicked ? 'PICKED' : 'IN KARDEX',
        birth_age_days: birthAge ? birthAge.days : 'N/A',
        birth_date: birthDate || 'N/A',
        scanned_at: scannedAt || null,
        is_picked: isPicked ? 'YES' : 'NO',
        pick_date: pickTimestamp || null,
        pick_status: pickStatus,
        hold_reason: holdFields.hold_reason || 'N/A',
        hold_excel_status: holdFields.hold_excel_status,
        hold_excel_reason: holdFields.hold_excel_reason,
        operator_id: r.operator_id || 'SYSTEM',
        scanned_by: putData?.scanned_by ?? r['put.scanned_by'] ?? r.operator_id ?? 'SYSTEM',
        source_flow: r.source_flow || 'N/A'
    };
}

exports.getAgingExportData = asyncHandler(async (req, res) => {
    try {
        const { whereClause, putWhere, putRequired, orderClause, now } = buildTransactionExportQueryOptions(req.body || {});

        const rows = await db.kanban_transaction.findAll({
            attributes: [
                'id',
                'event_type',
                'event_at',
                'serial_number',
                'model_number',
                'revision',
                'batch_id',
                'family_text',
                'hu_id',
                'compartment_number',
                'operator_id',
                'source_flow',
                'put_id',
                'pick_id'
            ],
            where: whereClause,
            include: buildTransactionExportInclude(putWhere, putRequired),
            order: orderClause,
            limit: 15000
        });

        const excelMetaMap = await loadHoldMetaMapForRows(rows);
        const items = rows.map(r => buildTransactionExportItem(r, now, excelMetaMap));

        return res.status(200).json({ data: items, count: items.length });
    } catch (err) {
        console.error('getAgingExportData error:', err);
        return res.status(500).json({ error: err.message || 'Failed to export transaction data.' });
    }
});

const EXPORT_FETCH_BATCH = 5000;
const XLSX_MAX_ROWS_PER_SHEET = 1000000; // 10 lakh data rows + 1 header row = 1,000,001 (< Excel's 1,048,576 sheet limit)
const EXPORT_SESSION_TTL_MS = 5 * 60 * 1000;
const exportSessions = new Map();

function cleanupExpiredExportSessions() {
    const nowMs = Date.now();
    for (const [id, entry] of exportSessions.entries()) {
        if (entry.expiresAt <= nowMs) {
            exportSessions.delete(id);
        }
    }
    while (exportSessions.size > 200) {
        const oldestKey = exportSessions.keys().next().value;
        if (!oldestKey) break;
        exportSessions.delete(oldestKey);
    }
}

const EXPORT_COLUMNS = [
    { header: '#', key: 'row_num', width: 8 },
    { header: 'SERIAL NUMBER', key: 'serial_number', width: 22 },
    { header: 'MODEL NUMBER', key: 'model_number', width: 22 },
    { header: 'REVISION', key: 'revision', width: 12 },
    { header: 'BATCH ID', key: 'batch_id', width: 14 },
    { header: 'FAMILY', key: 'family_text', width: 16 },
    { header: 'HU ID', key: 'hu_id', width: 13 },
    { header: 'COMPT', key: 'compt', width: 8 },
    { header: 'PROCESS', key: 'process', width: 14 },
    { header: 'PV', key: 'pv', width: 8 },
    { header: 'BIRTH → IN (DAYS)', key: 'birth_to_in_days', width: 16 },
    { header: 'IN → OUT (DAYS)', key: 'in_out_days', width: 15 },
    { header: 'IN → OUT DURATION', key: 'in_out_duration', width: 18 },
    { header: 'DWELL STATUS', key: 'dwell_status', width: 13 },
    { header: 'SMT AGE (DAYS)', key: 'smt_age_days', width: 14 },
    { header: 'SMT BIRTH', key: 'smt_birth', width: 13 },
    { header: 'INBOUND TIME', key: 'inbound_time', width: 20 },
    { header: 'OUTBOUND PICK', key: 'outbound_pick', width: 20 },
    { header: 'STATUS', key: 'status', width: 12 },
    { header: 'HOLD REASON', key: 'hold_reason', width: 32 },
    { header: 'SCANNED BY', key: 'scanned_by', width: 15 }
];

function pad2(n) {
    return String(n).padStart(2, '0');
}

function formatExportDate(d) {
    if (!d || d === 'N/A') return 'N/A';
    const dt = d instanceof Date ? d : new Date(d);
    if (isNaN(dt.getTime())) return 'N/A';
    return `${pad2(dt.getDate())}-${pad2(dt.getMonth() + 1)}-${dt.getFullYear()}`;
}

function formatExportDateTime(d) {
    if (!d || d === 'N/A') return 'N/A';
    const dt = d instanceof Date ? d : new Date(d);
    if (isNaN(dt.getTime())) return 'N/A';
    return `${pad2(dt.getDate())}-${pad2(dt.getMonth() + 1)}-${dt.getFullYear()} ${pad2(dt.getHours())}:${pad2(dt.getMinutes())}:${pad2(dt.getSeconds())}`;
}

const TRANSACTION_EXPORT_COLUMNS = [
    { header: '#', key: 'row_num', width: 8 },
    { header: 'EVENT TYPE', key: 'event_type', width: 15 },
    { header: 'EVENT TIME', key: 'event_at', width: 22 },
    { header: 'SERIAL NUMBER', key: 'serial_number', width: 24 },
    { header: 'MODEL NUMBER', key: 'model_number', width: 22 },
    { header: 'REVISION', key: 'revision', width: 12 },
    { header: 'BATCH ID', key: 'batch_id', width: 15 },
    { header: 'FAMILY', key: 'family_text', width: 16 },
    { header: 'HU ID', key: 'hu_id', width: 14 },
    { header: 'COMPT', key: 'compartment_number', width: 8 },
    { header: 'PV', key: 'pv', width: 8 },
    { header: 'BIRTH → IN (DAYS)', key: 'birth_to_in_days', width: 16 },
    { header: 'IN → OUT (DAYS)', key: 'in_out_days', width: 15 },
    { header: 'IN → OUT DURATION', key: 'in_out_duration', width: 18 },
    { header: 'DWELL STATUS', key: 'dwell_status', width: 13 },
    { header: 'SMT AGE (DAYS)', key: 'smt_age_days', width: 14 },
    { header: 'SMT BIRTH', key: 'smt_birth', width: 13 },
    { header: 'INBOUND TIME', key: 'inbound_time', width: 20 },
    { header: 'OUTBOUND PICK', key: 'outbound_pick', width: 20 },
    { header: 'STATUS', key: 'status', width: 12 },
    { header: 'HOLD REASON', key: 'hold_reason', width: 32 },
    { header: 'OPERATOR', key: 'operator_id', width: 16 },
    { header: 'SCANNED BY', key: 'scanned_by', width: 16 },
    { header: 'SOURCE FLOW', key: 'source_flow', width: 16 }
];

function formatTransactionExportRowValues(r, rowIndex, now = new Date(), excelMetaMap = null) {
    const item = buildTransactionExportItem(r, now, excelMetaMap);
    let outboundPick = 'IN KARDEX';
    if (item.is_picked === 'YES') {
        outboundPick = item.pick_date ? formatExportDateTime(item.pick_date) : 'PICKED';
    }
    const holdReasonDisplay =
        item.hold_reason && item.hold_reason !== 'N/A'
            ? item.hold_reason
            : (item.hold_excel_reason && item.hold_excel_reason !== 'N/A'
                ? `${item.hold_excel_reason} (Excel: ${item.hold_excel_status || 'Release'})`
                : 'N/A');

    return [
        rowIndex,
        item.event_type,
        formatExportDateTime(item.event_at),
        item.serial_number,
        item.model_number,
        item.revision,
        item.batch_id,
        item.family_text,
        item.hu_id,
        item.compartment_number,
        item.pv_status,
        item.birth_to_in_days,
        item.in_out_days,
        item.in_out_duration,
        item.dwell_status,
        item.birth_age_days,
        formatExportDate(item.birth_date),
        formatExportDateTime(item.scanned_at),
        outboundPick,
        item.pick_status,
        holdReasonDisplay,
        item.operator_id,
        item.scanned_by,
        item.source_flow
    ];
}

function buildExportFilename(format, now = new Date()) {
    const stamp = `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}_${pad2(now.getHours())}${pad2(now.getMinutes())}`;
    return format === 'xlsx'
        ? `JBL_Kardex_Transactions_${stamp}.xlsx`
        : `JBL_Kardex_Transactions_${stamp}.csv`;
}

function formatExportRowValues(r, rowIndex, now, excelMetaMap = null) {
    const scannedAt = r.scanned_at || null;
    const birthDate = r.birth_date || null;
    const pickStatus = r.pick_status || 'AVAILABLE';
    const isPicked = pickStatus === 'PICKED' || Boolean(r.pick_id);
    const pickTimestamp = isPicked ? (r['pick.scanned_at'] ?? r.pick?.scanned_at ?? null) : null;
    const parsedPickDate = pickTimestamp ? new Date(pickTimestamp) : null;
    const validPickDate = parsedPickDate && !isNaN(parsedPickDate.getTime()) ? parsedPickDate : null;
    const outDate = isPicked ? (validPickDate || now) : now;
    const inOutAge = scannedAt ? calculateAge(scannedAt, outDate) : { days: 0, hours: 0, minutes: 0 };
    const birthAge = birthDate ? calculateAge(birthDate, now) : null;
    const birthToInAge = (birthDate && scannedAt) ? calculateAge(birthDate, new Date(scannedAt)) : null;

    let outboundPick = 'IN KARDEX';
    if (isPicked) {
        outboundPick = pickTimestamp ? formatExportDateTime(pickTimestamp) : 'PICKED';
    }

    const compNum = r['compartment.compartment_number'] ?? r.compartment?.compartment_number;

    return [
        rowIndex,
        r.serial_number || 'N/A',
        r.model_number || 'N/A',
        r.revision || 'N/A',
        r.batch_id || 'N/A',
        r.family_text || 'N/A',
        r['handling_unit.hu_id'] ?? r.handling_unit?.hu_id ?? 'N/A',
        compNum !== null && compNum !== undefined ? compNum : 'N/A',
        r.process_status || 'N/A',
        r.pv_status || 'PASS',
        birthToInAge ? birthToInAge.days : 'N/A',
        inOutAge.days,
        `${inOutAge.days}d ${inOutAge.hours}h ${inOutAge.minutes}m`,
        isPicked ? 'PICKED' : 'IN KARDEX',
        birthAge ? birthAge.days : 'N/A',
        formatExportDate(birthDate),
        formatExportDateTime(scannedAt),
        outboundPick,
        pickStatus,
        formatHoldReasonExport(r, excelMetaMap),
        r.scanned_by || 'SYSTEM'
    ];
}

/**
 * Streams matching rows in constant O(1) batches using a PostgreSQL server-side cursor
 * (no OFFSET rescanning, no Sequelize model instantiation overhead).
 */
async function streamAgingRows(queryOptions, isClientConnected, onBatch) {
    const {
        whereClause,
        huWhere,
        huRequired,
        compWhere,
        compRequired,
        pickWhere,
        pickRequired,
        orderClause
    } = queryOptions;

    const queryOpts = {
        attributes: [
            'id',
            'serial_number',
            'model_number',
            'revision',
            'batch_id',
            'family_text',
            'process_status',
            'pick_status',
            'hold_reason',
            'hold_source',
            'hold_type',
            'hold_excel_status',
            'pv_status',
            'scanned_at',
            'birth_date',
            'scanned_by',
            'pick_id'
        ],
        where: whereClause,
        include: [
            {
                model: db.handling_unit,
                attributes: ['hu_id', 'storage_status'],
                ...(huWhere ? { where: huWhere, required: huRequired } : {})
            },
            {
                model: db.compartment,
                attributes: ['compartment_number'],
                ...(compWhere ? { where: compWhere, required: compRequired } : {})
            },
            {
                model: db.pick,
                attributes: ['id', 'scanned_at'],
                ...(pickWhere ? { where: pickWhere, required: pickRequired } : { required: false })
            }
        ],
        order: orderClause
    };

    const dialect = db.sequelize.getDialect();

    if (dialect === 'postgres') {
        db.put._validateIncludedElements(queryOpts);
        const selectSql = db.sequelize.dialect.queryGenerator
            .selectQuery('put', queryOpts, db.put)
            .replace(/;\s*$/, '');

        await db.sequelize.transaction(async (transaction) => {
            await db.sequelize.query('SET LOCAL TRANSACTION READ ONLY', { transaction });
            await db.sequelize.query(`DECLARE aging_export_cursor NO SCROLL CURSOR FOR ${selectSql}`, { transaction });

            try {
                while (isClientConnected()) {
                    const [rows] = await db.sequelize.query(
                        `FETCH ${EXPORT_FETCH_BATCH} FROM aging_export_cursor`,
                        { transaction }
                    );
                    if (!rows || rows.length === 0) break;
                    await onBatch(rows);
                    if (rows.length < EXPORT_FETCH_BATCH) break;
                }
            } finally {
                await db.sequelize.query('CLOSE aging_export_cursor', { transaction }).catch(() => {});
            }
        });
        return;
    }

    // Portable fallback for non-PostgreSQL dialects
    let offset = 0;
    while (isClientConnected()) {
        const rows = await db.put.findAll({
            ...queryOpts,
            raw: true,
            limit: EXPORT_FETCH_BATCH,
            offset
        });
        if (!rows || rows.length === 0) break;
        await onBatch(rows);
        offset += rows.length;
        if (rows.length < EXPORT_FETCH_BATCH) break;
    }
}

async function streamTransactionRows(queryOptions, isClientConnected, onBatch) {
    const { whereClause, putWhere, putRequired, orderClause } = queryOptions;

    const queryOpts = {
        attributes: [
            'id',
            'event_type',
            'event_at',
            'serial_number',
            'model_number',
            'revision',
            'batch_id',
            'family_text',
            'hu_id',
            'compartment_number',
            'operator_id',
            'source_flow',
            'put_id',
            'pick_id'
        ],
        where: whereClause,
        include: buildTransactionExportInclude(putWhere, putRequired),
        order: orderClause
    };

    const dialect = db.sequelize.getDialect();

    if (dialect === 'postgres') {
        db.kanban_transaction._validateIncludedElements(queryOpts);
        const selectSql = db.sequelize.dialect.queryGenerator
            .selectQuery('kanban_transaction', queryOpts, db.kanban_transaction)
            .replace(/;\s*$/, '');

        await db.sequelize.transaction(async (transaction) => {
            await db.sequelize.query('SET LOCAL TRANSACTION READ ONLY', { transaction });
            await db.sequelize.query(`DECLARE tx_export_cursor NO SCROLL CURSOR FOR ${selectSql}`, { transaction });

            try {
                while (isClientConnected()) {
                    const [rows] = await db.sequelize.query(
                        `FETCH ${EXPORT_FETCH_BATCH} FROM tx_export_cursor`,
                        { transaction }
                    );
                    if (!rows || rows.length === 0) break;
                    await onBatch(rows);
                    if (rows.length < EXPORT_FETCH_BATCH) break;
                }
            } finally {
                await db.sequelize.query('CLOSE tx_export_cursor', { transaction }).catch(() => {});
            }
        });
        return;
    }

    let offset = 0;
    while (isClientConnected()) {
        const rows = await db.kanban_transaction.findAll({
            ...queryOpts,
            raw: true,
            limit: EXPORT_FETCH_BATCH,
            offset
        });
        if (!rows || rows.length === 0) break;
        await onBatch(rows);
        offset += rows.length;
        if (rows.length < EXPORT_FETCH_BATCH) break;
    }
}

async function executeAgingStreamResponse(req, res, filters = {}, format = 'csv') {
    const queryOptions = buildTransactionExportQueryOptions(filters);
    const { now } = queryOptions;
    const normalizedFormat = format === 'xlsx' ? 'xlsx' : 'csv';
    const filename = buildExportFilename(normalizedFormat, now);

    // Disable timeouts for large (10L+) streaming downloads
    if (typeof req.setTimeout === 'function') req.setTimeout(0);
    if (typeof res.setTimeout === 'function') res.setTimeout(0);
    if (res.socket && typeof res.socket.setTimeout === 'function') {
        res.socket.setTimeout(0);
    }

    let isClientConnected = true;
    res.on('close', () => {
        if (!res.writableFinished) {
            isClientConnected = false;
        }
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
            useStyles: false
        });

        const createSheet = (sheetNum) => {
            const ws = workbook.addWorksheet(sheetNum === 1 ? 'Transactions' : `Transactions_${sheetNum}`, {
                views: [{ state: 'frozen', ySplit: 1 }]
            });
            ws.columns = TRANSACTION_EXPORT_COLUMNS;
            return ws;
        };

        let sheetIndex = 1;
        let sheetRowCount = 0;
        let rowIndex = 1;
        let activeSheet = createSheet(sheetIndex);

        await streamTransactionRows(queryOptions, () => isClientConnected, async (rows) => {
            const excelMetaMap = await loadHoldMetaMapForRows(rows);
            for (const r of rows) {
                if (!isClientConnected) return;
                if (sheetRowCount >= XLSX_MAX_ROWS_PER_SHEET) {
                    await activeSheet.commit();
                    sheetIndex += 1;
                    sheetRowCount = 0;
                    activeSheet = createSheet(sheetIndex);
                }
                activeSheet.addRow(formatTransactionExportRowValues(r, rowIndex++, now, excelMetaMap)).commit();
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

    // Ultra-fast UTF-8 BOM CSV stream
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('File-Name', encodeURIComponent(filename));
    res.setHeader('X-Accel-Buffering', 'no');
    res.setHeader('Cache-Control', 'no-store');
    res.flushHeaders();

    res.write('\uFEFF');
    res.write(TRANSACTION_EXPORT_COLUMNS.map((c) => `"${c.header}"`).join(',') + '\r\n');

    const csvEscape = (val) => {
        if (val === null || val === undefined) return '""';
        const s = String(val);
        if (s.includes('"') || s.includes(',') || s.includes('\n') || s.includes('\r')) {
            return `"${s.replace(/"/g, '""')}"`;
        }
        return `"${s}"`;
    };

    let rowIndex = 1;
    await streamTransactionRows(queryOptions, () => isClientConnected, async (rows) => {
        const excelMetaMap = await loadHoldMetaMapForRows(rows);
        let buffer = '';
        for (const r of rows) {
            if (!isClientConnected) return;
            const vals = formatTransactionExportRowValues(r, rowIndex++, now, excelMetaMap);
            buffer += vals.map(csvEscape).join(',') + '\r\n';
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

/**
 * POST /api/report/aging/export-session
 * Creates a short-lived export session so the browser can stream huge files directly to disk via GET.
 */
exports.createAgingExportSession = asyncHandler(async (req, res) => {
    try {
        cleanupExpiredExportSessions();
        const body = req.body || {};
        const format = body.format === 'csv' ? 'csv' : 'xlsx';
        const downloadId = crypto.randomBytes(24).toString('hex');
        const userId = req.user?.id || 'ANON';

        exportSessions.set(downloadId, {
            filters: body,
            format,
            userId,
            expiresAt: Date.now() + EXPORT_SESSION_TTL_MS
        });

        return res.status(200).json({
            downloadId,
            format,
            fileName: buildExportFilename(format)
        });
    } catch (err) {
        console.error('createAgingExportSession error:', err);
        return res.status(500).json({ error: err.message || 'Failed to initiate export download.' });
    }
});

/**
 * GET /api/report/aging/download/:downloadId
 * Streams multi-sheet XLSX or CSV directly to the browser's disk download manager.
 */
exports.downloadAgingExportSession = asyncHandler(async (req, res) => {
    try {
        cleanupExpiredExportSessions();
        const { downloadId } = req.params;
        const session = exportSessions.get(downloadId);
        const userId = req.user?.id || 'ANON';

        if (!session || session.expiresAt <= Date.now()) {
            exportSessions.delete(downloadId);
            return res.status(404).json({ error: 'Export session expired or not found. Please try exporting again.' });
        }

        if (session.userId !== userId) {
            return res.status(403).json({ error: 'You are not authorized to download this export.' });
        }

        // Single-use token: consume immediately before streaming begins
        exportSessions.delete(downloadId);
        await executeAgingStreamResponse(req, res, session.filters, session.format);
    } catch (err) {
        console.error('downloadAgingExportSession error:', err);
        if (!res.headersSent) {
            return res.status(500).json({ error: err.message || 'Export download failed.' });
        }
        if (!res.writableEnded) {
            res.end();
        }
    }
});

/**
 * POST /api/report/aging/stream
 * Direct stream endpoint supporting 10 Lakhs+ records in CSV or multi-sheet XLSX
 */
exports.streamAgingExport = asyncHandler(async (req, res) => {
    try {
        const format = req.body?.format === 'xlsx' ? 'xlsx' : 'csv';
        await executeAgingStreamResponse(req, res, req.body || {}, format);
    } catch (err) {
        console.error('streamAgingExport error:', err);
        if (!res.headersSent) {
            res.status(500).json({ error: err.message || 'Stream export failed.' });
        } else if (!res.writableEnded) {
            res.end();
        }
    }
});

/**
 * GET /api/report/aging/bins
 * Returns all registered Handling Units (Bins) with active/total item counts and unassigned count
 */
exports.getAgingBins = asyncHandler(async (req, res) => {
    try {
        const [hus, putCounts, unassignedActiveCount, unassignedTotalCount] = await Promise.all([
            db.handling_unit.findAll({
                attributes: ['id', 'hu_id', 'hu_status', 'storage_status'],
                include: [{ model: db.bin_type, attributes: ['bin_name', 'name', 'compartment_count'] }],
                order: [['hu_id', 'ASC']]
            }),
            db.put.findAll({
                attributes: [
                    'handling_unit_id',
                    [db.sequelize.fn('COUNT', db.sequelize.col('id')), 'total_count'],
                    [
                        db.sequelize.literal("COUNT(CASE WHEN pick_status IN ('AVAILABLE', 'HOLD') THEN 1 ELSE NULL END)"),
                        'active_count'
                    ]
                ],
                where: {
                    handling_unit_id: { [Op.ne]: null }
                },
                group: ['handling_unit_id'],
                raw: true
            }),
            db.put.count({
                where: {
                    handling_unit_id: { [Op.is]: null },
                    pick_status: { [Op.in]: ['AVAILABLE', 'HOLD'] }
                }
            }),
            db.put.count({
                where: {
                    handling_unit_id: { [Op.is]: null }
                }
            })
        ]);

        const countMap = new Map();
        putCounts.forEach((row) => {
            countMap.set(Number(row.handling_unit_id), {
                active_count: parseInt(row.active_count || 0, 10),
                total_count: parseInt(row.total_count || 0, 10)
            });
        });

        const bins = hus.map((hu) => {
            const stats = countMap.get(Number(hu.id)) || { active_count: 0, total_count: 0 };
            return {
                id: hu.id,
                hu_id: hu.hu_id,
                hu_status: hu.hu_status,
                storage_status: hu.storage_status,
                bin_name: hu.bin_type?.bin_name || null,
                bin_type_name: hu.bin_type?.name || null,
                compartment_count: hu.bin_type?.compartment_count || 30,
                active_count: stats.active_count,
                total_count: stats.total_count
            };
        });

        return res.status(200).json({
            bins,
            unassignedActiveCount: unassignedActiveCount || 0,
            unassignedTotalCount: unassignedTotalCount || 0
        });
    } catch (err) {
        console.error('getAgingBins error:', err);
        return res.status(200).json({ bins: [], unassignedActiveCount: 0, unassignedTotalCount: 0 });
    }
});

/**
 * GET /api/report/aging/operators
 * Returns distinct operators who scanned items into Kardex + registered active users
 */
exports.getAgingOperators = asyncHandler(async (req, res) => {
    try {
        const putOperators = await db.put.findAll({
            attributes: [[db.sequelize.fn('DISTINCT', db.sequelize.col('scanned_by')), 'scanned_by']],
            where: {
                scanned_by: { [Op.ne]: null }
            },
            raw: true
        });

        const users = await db.user.findAll({
            attributes: ['user_id', 'first_name'],
            where: { is_active: true },
            raw: true
        }).catch(() => []);

        const set = new Set();
        putOperators.forEach(p => {
            if (p.scanned_by && String(p.scanned_by).trim()) {
                set.add(String(p.scanned_by).trim());
            }
        });
        users.forEach(u => {
            if (u.user_id && String(u.user_id).trim()) {
                set.add(String(u.user_id).trim());
            }
        });

        // Ensure Admin is always available
        set.add('Admin');

        const operators = Array.from(set).filter(Boolean).sort();
        return res.status(200).json({ operators });
    } catch (err) {
        console.error('getAgingOperators error:', err);
        return res.status(200).json({ operators: ['Admin'] });
    }
});

/**
 * GET /api/report/serial-audit/:serialNumber
 * Returns complete database record and audit history for a single serial number
 */
exports.getSerialAuditDetails = asyncHandler(async (req, res) => {
    try {
        const rawSerial = req.params.serialNumber;
        if (!rawSerial || rawSerial.trim() === '') {
            return res.status(400).json({ error: 'Serial number is required.' });
        }
        const serialNumber = decodeURIComponent(rawSerial).trim();
        const now = new Date();

        // 1. Find the latest put record for this serial number
        const put = await db.put.findOne({
            where: exactCaseInsensitiveWhere(db.sequelize, 'put.serial_number', serialNumber),
            order: [['id', 'DESC']],
            include: [
                {
                    model: db.handling_unit,
                    include: [{ model: db.bin_type, required: false }]
                },
                {
                    model: db.compartment
                },
                {
                    model: db.pick,
                    include: [{ model: db.files, as: 'pick_text_file' }]
                },
                { model: db.files, as: 'put_text_file' },
                { model: db.files, as: 'put_po_file' }
            ]
        });

        // 2. Fetch all logs for this serial number (by entity_number or put_id)
        const logWhere = {
            [Op.or]: [
                { entity_number: serialNumber },
                ...(put?.id ? [{ put_id: put.id }] : []),
                ...(put?.pick_id ? [{ pick_id: put.pick_id }] : [])
            ]
        };

        const dialect = db.sequelize.getDialect();
        const uTable = dialect === 'postgres' ? '"user"' : 'user';
        const castText = dialect === 'postgres' ? '::TEXT' : '';

        const logs = await db.log.findAll({
            where: logWhere,
            order: [['log_date_time', 'ASC']],
            attributes: {
                include: [
                    [
                        db.sequelize.literal(
                            `(SELECT first_name FROM ${uTable} AS creator WHERE creator.id${castText} = log.logged_by OR creator.user_id = log.logged_by)`
                        ),
                        'user_first_name'
                    ],
                    [
                        db.sequelize.literal(
                            `(SELECT last_name FROM ${uTable} AS creator WHERE creator.id${castText} = log.logged_by OR creator.user_id = log.logged_by)`
                        ),
                        'user_last_name'
                    ],
                    [
                        db.sequelize.literal(
                            `(SELECT user_id FROM ${uTable} AS creator WHERE creator.id${castText} = log.logged_by OR creator.user_id = log.logged_by)`
                        ),
                        'operator_user_id'
                    ]
                ]
            }
        });

        // 3. Calculate exact aging metrics
        let aging = null;
        if (put) {
            const inDate = put.scanned_at || put.createdAt;
            const isPicked = put.pick_status === 'PICKED' || Boolean(put.pick_id);
            const outDate = isPicked ? (put.pick?.scanned_at || put.updatedAt || now) : now;
            const inOutAge = calculateAge(inDate, outDate);
            const kardexAge = calculateAge(put.scanned_at, now);
            const birthAge = put.birth_date ? calculateAge(put.birth_date, now) : null;
            const birthToInAge = (put.birth_date && put.scanned_at) ? calculateAge(put.birth_date, new Date(put.scanned_at)) : null;
            const isKanban = ['KANBAN-IN', 'KANBAN_IN', 'KANBAN-OUT', 'KANBAN_OUT', 'KANBAN-RTN', 'KANBAN_RTN'].some(k =>
                put.process_status?.toUpperCase()?.includes(k)
            );

            aging = {
                storage_age_days: inOutAge.days,
                storage_age_hours: inOutAge.hours,
                storage_age_minutes: inOutAge.minutes,
                storage_total_hours: inOutAge.totalHours,
                storage_formatted: `${inOutAge.days}d ${inOutAge.hours}h ${inOutAge.minutes}m`,
                birth_to_in_days: birthToInAge ? birthToInAge.days : null,
                birth_to_in_hours: birthToInAge ? birthToInAge.hours : null,
                birth_to_in_formatted: birthToInAge ? `${birthToInAge.days}d ${birthToInAge.hours}h` : 'N/A',
                kanban_in_out_days: inOutAge.days,
                kanban_in_out_hours: inOutAge.hours,
                kanban_in_out_minutes: inOutAge.minutes,
                kanban_in_out_formatted: `${inOutAge.days}d ${inOutAge.hours}h ${inOutAge.minutes}m`,
                is_picked: isPicked,
                in_date: inDate,
                out_date: isPicked ? outDate : null,
                birth_date: put.birth_date,
                birth_age_days: birthAge ? birthAge.days : null,
                is_kanban: isKanban,
                kanban_dwell_hours: isKanban ? inOutAge.totalHours : null,
                kanban_dwell_days: isKanban ? inOutAge.days : null,
                kanban_dwell_minutes: isKanban ? inOutAge.minutes : null
            };
        }

        const { getHoldSerialMetadataMap } = require('../utils/holdExcelSync');
        const excelMap = put?.serial_number
            ? await getHoldSerialMetadataMap([put.serial_number]).catch(() => new Map())
            : new Map();
        const snUpper = put?.serial_number ? String(put.serial_number).trim().toUpperCase() : '';
        const excelMeta = snUpper ? excelMap.get(snUpper) : null;
        const plainPut = put ? (typeof put.get === 'function' ? put.get({ plain: true }) : put) : null;
        if (plainPut && excelMeta) {
            plainPut.hold_excel_status = plainPut.hold_excel_status || excelMeta.hold_status || null;
            plainPut.hold_excel_reason = excelMeta.hold_reason || null;
            plainPut.hold_excel_type = plainPut.hold_type || excelMeta.hold_type || null;
        }

        return res.status(200).json({
            serialNumber,
            put: plainPut || null,
            aging: aging || null,
            logs: logs || []
        });
    } catch (err) {
        console.error('getSerialAuditDetails error:', err);
        return res.status(500).json({ error: err.message || 'Failed to fetch serial audit details.' });
    }
});

exports._internals = {
    SHIFT_WINDOWS,
    normalizeShift,
    sanitizeTimeZone,
    buildShiftCondition,
    parseFilterDate,
    buildAgingQueryOptions,
    buildTransactionExportQueryOptions,
    resolveHoldMetaFields,
    formatHoldReasonExport,
    formatExportRowValues,
    formatTransactionExportRowValues,
    clearAgingStatsCache
};
