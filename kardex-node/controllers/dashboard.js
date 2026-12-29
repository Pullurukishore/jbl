const asyncHandler = require('express-async-handler');
const db = require('../models');
const { Op } = require('sequelize');
const {
    syncHoldExcelToDatabase,
    getHoldSyncStatus,
} = require('../utils/holdExcelSync');
const { parseDayBoundaryDate } = require('../utils/dateFilter');

const COUNTS_CACHE_TTL_MS = 20000;
const MAX_COUNTS_CACHE_ENTRIES = 50;
const countsCache = new Map();
const pendingCountsRequests = new Map();

const origPutFindOne = db.put.findOne;
const origLogFindOne = db.log.findOne;
const origHuFindOne = db.handling_unit.findOne;
const origHuCount = db.handling_unit.count;

function isUsingNativeModels() {
    return (
        db.put.findOne === origPutFindOne &&
        db.log.findOne === origLogFindOne &&
        db.handling_unit.findOne === origHuFindOne &&
        db.handling_unit.count === origHuCount
    );
}

function clearDashboardCountsCache() {
    countsCache.clear();
}

exports.getAllCounts = asyncHandler(async (req, res) => {
    try {
        const { startDate, endDate } = req.body || {};

        // If dates are provided, parse them safely into full day boundary timestamps
        const parsedStartDate = parseDayBoundaryDate(startDate, false);
        const parsedEndDate = parseDayBoundaryDate(endDate, true);

        const cacheKey = `${parsedStartDate ? parsedStartDate.toISOString() : ''}|${parsedEndDate ? parsedEndDate.toISOString() : ''}`;
        const canUseCache = isUsingNativeModels() && req.body?.forceRefresh !== true;
        if (canUseCache) {
            const cached = countsCache.get(cacheKey);
            if (cached && cached.expiresAt > Date.now()) {
                return res.json(cached.payload);
            }
            const inFlight = pendingCountsRequests.get(cacheKey);
            if (inFlight) {
                const payload = await inFlight;
                return res.json(payload);
            }
        }

        const dateFilter = {};
        const logDateFilter = {};

        if (parsedStartDate && parsedEndDate) {
            dateFilter.scanned_at = { [Op.gte]: parsedStartDate, [Op.lte]: parsedEndDate };
            logDateFilter.log_date_time = { [Op.gte]: parsedStartDate, [Op.lte]: parsedEndDate };
        } else if (parsedStartDate) {
            dateFilter.scanned_at = { [Op.gte]: parsedStartDate };
            logDateFilter.log_date_time = { [Op.gte]: parsedStartDate };
        } else if (parsedEndDate) {
            dateFilter.scanned_at = { [Op.lte]: parsedEndDate };
            logDateFilter.log_date_time = { [Op.lte]: parsedEndDate };
        }

        // Read Hold Excel sync status directly (synced every 1 min by backend scheduler or Manual Sync)
        const computeCounts = async () => {
            const [putRow, logRow, huRow, verticalHUs, holdSync] = await Promise.all([
                db.put.findOne({
                    attributes: [
                        [db.sequelize.fn('COUNT', db.sequelize.col('id')), 'putValidScans'],
                        [db.sequelize.literal("COALESCE(SUM(CASE WHEN pick_status = 'AVAILABLE' THEN 1 ELSE 0 END), 0)"), 'availablePartsCount'],
                        [db.sequelize.literal("COALESCE(SUM(CASE WHEN pick_status = 'PICKED' THEN 1 ELSE 0 END), 0)"), 'pickedPartsCount'],
                        [db.sequelize.literal("COALESCE(SUM(CASE WHEN pick_status = 'HOLD' THEN 1 ELSE 0 END), 0)"), 'holdPartsCount'],
                        [db.sequelize.literal("COALESCE(SUM(CASE WHEN pick_status = 'HOLD' AND pick_id IS NULL THEN 1 ELSE 0 END), 0)"), 'activeHoldPartsCount'],
                        [db.sequelize.literal("COALESCE(SUM(CASE WHEN pick_status = 'HOLD' AND pick_id IS NULL AND hold_source IN ('EXCEL', 'EXCEL+MES') THEN 1 ELSE 0 END), 0)"), 'holdExcelCount'],
                        [db.sequelize.literal("COALESCE(SUM(CASE WHEN pick_status = 'HOLD' AND pick_id IS NULL AND hold_source = 'MES' THEN 1 ELSE 0 END), 0)"), 'holdMesCount'],
                        [db.sequelize.literal("COALESCE(SUM(CASE WHEN pick_status = 'HOLD' AND pick_id IS NULL AND (hold_source IS NULL OR hold_source NOT IN ('EXCEL', 'EXCEL+MES', 'MES')) THEN 1 ELSE 0 END), 0)"), 'holdOtherCount'],
                    ],
                    where: dateFilter,
                    raw: true,
                }),
                db.log.findOne({
                    attributes: [
                        [db.sequelize.literal("COUNT(DISTINCT CASE WHEN status = 'SUCCESS' AND activity IN ('CHECKING_AVAILABILITY', 'FILE_GENERATED') THEN process_id ELSE NULL END)"), 'logValidScans'],
                        [db.sequelize.literal("COUNT(DISTINCT CASE WHEN status = 'FAILED' THEN process_id ELSE NULL END)"), 'invalidScanCount'],
                    ],
                    where: {
                        log_type: 'PUT_PROCESS',
                        [Op.or]: [
                            { status: 'FAILED' },
                            { status: 'SUCCESS', activity: { [Op.in]: ['CHECKING_AVAILABILITY', 'FILE_GENERATED'] } }
                        ],
                        ...logDateFilter,
                    },
                    raw: true,
                }),
                db.handling_unit.findOne({
                    attributes: [
                        [db.sequelize.fn('COUNT', db.sequelize.col('id')), 'totalHUs'],
                        [db.sequelize.literal("COALESCE(SUM(CASE WHEN storage_status = 'IN_KARDEX' THEN 1 ELSE 0 END), 0)"), 'inKardexHUs'],
                        [db.sequelize.literal("COALESCE(SUM(CASE WHEN hu_status = 'EMPTY' THEN 1 ELSE 0 END), 0)"), 'emptyHUs'],
                        [db.sequelize.literal("COALESCE(SUM(CASE WHEN hu_status = 'PARTIALLY_FILLED' THEN 1 ELSE 0 END), 0)"), 'partialHUs'],
                        [db.sequelize.literal("COALESCE(SUM(CASE WHEN hu_status = 'FULL' THEN 1 ELSE 0 END), 0)"), 'fullHUs'],
                        [db.sequelize.literal("COALESCE(SUM(CASE WHEN storage_status = 'DRAFT' THEN 1 ELSE 0 END), 0)"), 'draftHUs'],
                    ],
                    raw: true,
                }),
                db.handling_unit.count({
                    include: [{
                        model: db.bin_type,
                        where: {
                            [Op.or]: [
                                { bin_name: 'CON_BIND' },
                                { name: { [Op.like]: '%Vertical%' } }
                            ]
                        }
                    }]
                }).catch(() => 0),
                getHoldSyncStatus().catch(() => null)
            ]);

            const putValidScans = parseInt(putRow?.putValidScans || 0, 10) || 0;
            const availablePartsCount = parseInt(putRow?.availablePartsCount || 0, 10) || 0;
            const pickedPartsCount = parseInt(putRow?.pickedPartsCount || 0, 10) || 0;
            const holdPartsCount = parseInt(putRow?.holdPartsCount || 0, 10) || 0;
            const activeHoldPartsCount = parseInt(putRow?.activeHoldPartsCount || 0, 10) || 0;
            const holdExcelCount = parseInt(putRow?.holdExcelCount || 0, 10) || 0;
            const holdMesCount = parseInt(putRow?.holdMesCount || 0, 10) || 0;
            const holdOtherCount = parseInt(putRow?.holdOtherCount || 0, 10) || 0;

            const logValidScans = parseInt(logRow?.logValidScans || 0, 10) || 0;
            const invalidScanCount = parseInt(logRow?.invalidScanCount || 0, 10) || 0;

            const totalHUs = parseInt(huRow?.totalHUs || 0, 10) || 0;
            const inKardexHUs = parseInt(huRow?.inKardexHUs || 0, 10) || 0;
            const emptyHUs = parseInt(huRow?.emptyHUs || 0, 10) || 0;
            const partialHUs = parseInt(huRow?.partialHUs || 0, 10) || 0;
            const fullHUs = parseInt(huRow?.fullHUs || 0, 10) || 0;
            const draftHUs = parseInt(huRow?.draftHUs || 0, 10) || 0;

            // Valid scans: highest between actual recorded put operations and successful logs for this date range
            const validScanCount = Math.max(putValidScans, logValidScans);
            const totalPartsCount = availablePartsCount + pickedPartsCount + holdPartsCount;
            const regularHUs = Math.max(0, totalHUs - verticalHUs);

            return {
                validScanCount,
                invalidScanCount,
                totalPartsCount,
                holdPartsCount,
                activeHoldPartsCount,
                holdExcelCount,
                holdMesCount,
                holdOtherCount,
                pickedPartsCount,
                availablePartsCount,
                totalHUs,
                inKardexHUs,
                emptyHUs,
                partialHUs,
                fullHUs,
                draftHUs,
                regularHUs,
                verticalHUs,
                holdSync
            };
        };

        let responsePayload;
        if (canUseCache) {
            const promise = computeCounts();
            pendingCountsRequests.set(cacheKey, promise);
            try {
                responsePayload = await promise;
                if (countsCache.size >= MAX_COUNTS_CACHE_ENTRIES) {
                    const oldestKey = countsCache.keys().next().value;
                    if (oldestKey !== undefined) countsCache.delete(oldestKey);
                }
                countsCache.set(cacheKey, {
                    payload: responsePayload,
                    expiresAt: Date.now() + COUNTS_CACHE_TTL_MS,
                });
            } finally {
                pendingCountsRequests.delete(cacheKey);
            }
        } else {
            responsePayload = await computeCounts();
        }

        res.json(responsePayload);

    } catch (err) {
        console.error('Dashboard getAllCounts error:', err);
        res.status(500).json({ error: err.message });
    }
});

exports.getHoldSyncStatus = asyncHandler(async (req, res) => {
    try {
        const status = await getHoldSyncStatus();
        res.status(200).json(status);
    } catch (err) {
        res.status(500).json({ error: err.message || 'Failed to get hold sync status.' });
    }
});

exports.syncHoldExcel = asyncHandler(async (req, res) => {
    try {
        const force = req.body?.force !== false;
        const triggeredBy = req.user?.user_id || req.user?.first_name || 'DASHBOARD_MANUAL';
        const summary = await syncHoldExcelToDatabase({ force, triggeredBy });
        clearDashboardCountsCache();
        res.status(200).json(summary);
    } catch (err) {
        res.status(500).json({ error: err.message || 'Failed to sync Hold Serial Excel.' });
    }
});

exports._internals = {
    clearDashboardCountsCache,
};
