const asyncHandler = require('express-async-handler');
const db = require('../models');
const { Op } = require('sequelize');
const {
    maybeSyncHoldExcelIfStale,
    syncHoldExcelToDatabase,
    getHoldSyncStatus,
} = require('../utils/holdExcelSync');

exports.getAllCounts = asyncHandler(async (req, res) => {
    try {
        const { startDate, endDate } = req.body || {};

        // If dates are provided, parse them into full day boundary timestamps
        const parsedStartDate = startDate
            ? new Date(new Date(startDate).setHours(0, 0, 0, 0))
            : null;

        const parsedEndDate = endDate
            ? new Date(new Date(endDate).setHours(23, 59, 59, 999))
            : null;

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

        // Check Excel directly on Dashboard load/refresh (throttled & time-bounded) before querying totals
        const syncedHoldStatus = await maybeSyncHoldExcelIfStale({
            maxAgeMs: 5000,
            smbTimeoutMs: 2500,
            triggeredBy: 'DASHBOARD_REFRESH',
        }).catch(() => null);

        const [putRow, logRow, huRow, verticalHUs, fallbackHoldSync] = await Promise.all([
            db.put.findOne({
                attributes: [
                    [db.sequelize.fn('COUNT', db.sequelize.col('id')), 'putValidScans'],
                    [db.sequelize.literal("COALESCE(SUM(CASE WHEN pick_status = 'AVAILABLE' THEN 1 ELSE 0 END), 0)"), 'availablePartsCount'],
                    [db.sequelize.literal("COALESCE(SUM(CASE WHEN pick_status = 'PICKED' THEN 1 ELSE 0 END), 0)"), 'pickedPartsCount'],
                    [db.sequelize.literal("COALESCE(SUM(CASE WHEN pick_status = 'HOLD' THEN 1 ELSE 0 END), 0)"), 'holdPartsCount'],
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

        const holdSync = syncedHoldStatus || fallbackHoldSync;

        const putValidScans = parseInt(putRow?.putValidScans || 0, 10) || 0;
        const availablePartsCount = parseInt(putRow?.availablePartsCount || 0, 10) || 0;
        const pickedPartsCount = parseInt(putRow?.pickedPartsCount || 0, 10) || 0;
        const holdPartsCount = parseInt(putRow?.holdPartsCount || 0, 10) || 0;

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

        res.json({
            validScanCount,
            invalidScanCount,
            totalPartsCount,
            holdPartsCount,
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
        });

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
        res.status(200).json(summary);
    } catch (err) {
        res.status(500).json({ error: err.message || 'Failed to sync Hold Serial Excel.' });
    }
});
