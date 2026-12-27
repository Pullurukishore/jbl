const test = require('node:test');
const assert = require('node:assert/strict');
const db = require('../models');
const {
    normalizeKanbanEventType,
    buildTransactionRow,
    awaitKanbanBackfillWithinBudget,
    _internals: kanbanTxInternals,
} = require('../utils/kanbanTransaction');
const hourlyController = require('../controllers/hourlyReport');
const reportRouter = require('../routes/report');

const {
    normalizeHourMode,
    normalizeGroupMode,
    resolveSlotShiftLabel,
    doesSlotMatchShiftFilter,
    formatHourRangeLabel,
    computeBucketInfoForDate,
    buildExpectedHourScaffold,
    buildHourlyWhereOptions,
    assembleHourlyReportPayload,
    buildBucketKeyCondition,
    fetchGroupedHourlyRows,
} = hourlyController._internals;

test.after(async () => {
    await db.sequelize.close().catch(() => { });
});

test('normalizeKanbanEventType normalizes process status variants', () => {
    assert.equal(normalizeKanbanEventType('KANBAN-IN'), 'KANBAN-IN');
    assert.equal(normalizeKanbanEventType('kanban_in'), 'KANBAN-IN');
    assert.equal(normalizeKanbanEventType('KANBAN-OUT'), 'KANBAN-OUT');
    assert.equal(normalizeKanbanEventType('KANBAN_OUT'), 'KANBAN-OUT');
    assert.equal(normalizeKanbanEventType('KANBAN-RTN'), 'KANBAN-RTN');
    assert.equal(normalizeKanbanEventType('kanban_rtn'), 'KANBAN-RTN');
    assert.equal(normalizeKanbanEventType('STANDARD_PUT'), null);
    assert.equal(normalizeKanbanEventType(null), null);
});

test('buildTransactionRow sanitizes valid rows and drops invalid events', () => {
    const valid = buildTransactionRow({
        event_type: 'KANBAN_IN',
        event_at: '2026-12-25T04:45:00.000Z',
        serial_number: ' SN-001 ',
        model_number: ' SFG613658 ',
        hu_id: ' BIN-00001 ',
        compartment_number: '12',
        operator_id: ' op1 ',
        put_id: 42,
        source_flow: 'PUT_SCAN',
    });

    assert.equal(valid.event_type, 'KANBAN-IN');
    assert.equal(valid.serial_number, 'SN-001');
    assert.equal(valid.model_number, 'SFG613658');
    assert.equal(valid.hu_id, 'BIN-00001');
    assert.equal(valid.compartment_number, 12);
    assert.equal(valid.operator_id, 'op1');
    assert.equal(valid.put_id, 42);
    assert.equal(valid.pick_id, null);

    assert.equal(buildTransactionRow({ event_type: 'UNKNOWN', serial_number: 'SN-1' }), null);
    assert.equal(buildTransactionRow({ event_type: 'KANBAN-IN', serial_number: '  ' }), null);
});

test('computeBucketInfoForDate buckets accurately in clock and shift (:15) modes for Asia/Kolkata', () => {
    // 2026-12-25T00:44:59Z == 2026-12-25 06:14:59 IST (last second of 3rd Shift)
    const beforeShift1 = new Date('2026-12-25T00:44:59.000Z');
    // 2026-12-25T00:45:00Z == 2026-12-25 06:15:00 IST (first second of 1st Shift)
    const atShift1 = new Date('2026-12-25T00:45:00.000Z');

    const clockBefore = computeBucketInfoForDate(beforeShift1, { timeZone: 'Asia/Kolkata', hourMode: 'clock', groupMode: 'timeline' });
    const clockAt = computeBucketInfoForDate(atShift1, { timeZone: 'Asia/Kolkata', hourMode: 'clock', groupMode: 'timeline' });
    assert.equal(clockBefore.bucketKey, '2026-12-25 06:00');
    assert.equal(clockAt.bucketKey, '2026-12-25 06:00');
    assert.equal(clockAt.slotLabel, '06:00 – 07:00');
    assert.equal(clockAt.shiftLabel, '3rd / 1st');

    const shiftBefore = computeBucketInfoForDate(beforeShift1, { timeZone: 'Asia/Kolkata', hourMode: 'shift', groupMode: 'timeline' });
    const shiftAt = computeBucketInfoForDate(atShift1, { timeZone: 'Asia/Kolkata', hourMode: 'shift', groupMode: 'timeline' });
    assert.equal(shiftBefore.bucketKey, '2026-12-25 05:15');
    assert.equal(shiftBefore.slotLabel, '05:15 – 06:15');
    assert.equal(shiftBefore.shiftLabel, '3rd');
    assert.equal(shiftAt.bucketKey, '2026-12-25 06:15');
    assert.equal(shiftAt.slotLabel, '06:15 – 07:15');
    assert.equal(shiftAt.shiftLabel, '1st');

    const todShift = computeBucketInfoForDate(atShift1, { timeZone: 'Asia/Kolkata', hourMode: 'shift', groupMode: 'timeofday' });
    assert.equal(todShift.bucketKey, '06:15');
    assert.equal(todShift.bucketDate, null);
});

test('buildExpectedHourScaffold generates exact 24h day and 8h cross-midnight shift windows', () => {
    // Full IST calendar day (2026-12-25 00:00:00 to 23:59:59.999 IST)
    const dayStart = new Date('2026-12-24T18:30:00.000Z');
    const dayEnd = new Date('2026-12-25T18:29:59.999Z');
    const daySlots = buildExpectedHourScaffold({
        startBoundary: dayStart,
        endBoundary: dayEnd,
        endExclusive: false,
        timeZone: 'Asia/Kolkata',
        hourMode: 'clock',
        groupMode: 'timeline',
    });
    assert.equal(daySlots.length, 24);
    assert.equal(daySlots[0].bucketKey, '2026-12-25 00:00');
    assert.equal(daySlots[23].bucketKey, '2026-12-25 23:00');

    // 3rd Shift window: 2026-12-24 22:15 IST -> 2026-12-25 06:15 IST (exclusive)
    const shift3Start = new Date('2026-12-24T16:45:00.000Z');
    const shift3End = new Date('2026-12-25T00:45:00.000Z');
    const shift3Slots = buildExpectedHourScaffold({
        startBoundary: shift3Start,
        endBoundary: shift3End,
        endExclusive: true,
        timeZone: 'Asia/Kolkata',
        hourMode: 'shift',
        groupMode: 'timeline',
        normalizedShift: '3',
    });
    assert.equal(shift3Slots.length, 8);
    assert.equal(shift3Slots[0].bucketKey, '2026-12-24 22:15');
    assert.equal(shift3Slots[7].bucketKey, '2026-12-25 05:15');
    assert.ok(shift3Slots.every((s) => s.shiftLabel === '3rd'));

    // Time-of-day shift 1 scaffold has 8 slots in shift mode (06:15..13:15)
    const todShift1 = buildExpectedHourScaffold({
        hourMode: 'shift',
        groupMode: 'timeofday',
        normalizedShift: '1',
    });
    assert.equal(todShift1.length, 8);
    assert.equal(todShift1[0].bucketKey, '06:15');
    assert.equal(todShift1[7].bucketKey, '13:15');
});

test('assembleHourlyReportPayload computes material-wise and overall hourly totals and KPIs', () => {
    const context = buildHourlyWhereOptions({
        startDate: '2026-12-24T18:30:00.000Z',
        endDate: '2026-12-25T18:29:59.999Z',
        timeZone: 'Asia/Kolkata',
        hourMode: 'clock',
        groupMode: 'timeline',
    });

    const groupedRows = [
        {
            bucket_key: '2026-12-25 09:00',
            bucket_date: '2026-12-25',
            bucket_hour: 9,
            bucket_minute: 0,
            model_number: 'MOD-A',
            family_text: 'FAM-1',
            revision: 'R1',
            in_count: 10,
            out_count: 4,
            rtn_count: 2,
            total_count: 16,
            bin_count: 2,
            operator_count: 1,
        },
        {
            bucket_key: '2026-12-25 09:00',
            bucket_date: '2026-12-25',
            bucket_hour: 9,
            bucket_minute: 0,
            model_number: 'MOD-B',
            family_text: 'FAM-2',
            revision: 'R2',
            in_count: 5,
            out_count: 7,
            rtn_count: 0,
            total_count: 12,
            bin_count: 1,
            operator_count: 2,
        },
        {
            bucket_key: '2026-12-25 10:00',
            bucket_date: '2026-12-25',
            bucket_hour: 10,
            bucket_minute: 0,
            model_number: 'MOD-A',
            family_text: 'FAM-1',
            revision: 'R1',
            in_count: 3,
            out_count: 15,
            rtn_count: 1,
            total_count: 19,
            bin_count: 1,
            operator_count: 1,
        },
    ];

    const report = assembleHourlyReportPayload(groupedRows, context);

    assert.equal(report.kpis.totalIn, 18);
    assert.equal(report.kpis.totalOut, 26);
    assert.equal(report.kpis.totalRtn, 3);
    assert.equal(report.kpis.grandTotal, 47);
    assert.equal(report.kpis.netFlow, -5); // 18 + 3 - 26
    assert.equal(report.kpis.activeMaterials, 2);
    assert.equal(report.kpis.activeHours, 2);
    assert.equal(report.kpis.totalHourSlots, 24);
    assert.equal(report.kpis.peakHourOverall.bucketKey, '2026-12-25 09:00');
    assert.equal(report.kpis.peakHourOverall.count, 28);
    assert.equal(report.kpis.peakHourIn.bucketKey, '2026-12-25 09:00');
    assert.equal(report.kpis.peakHourOut.bucketKey, '2026-12-25 10:00');
    assert.equal(report.kpis.peakHourOut.count, 15);
    assert.equal(report.kpis.topMaterial.modelNumber, 'MOD-A');
    assert.equal(report.kpis.topMaterial.totalCount, 35);

    const hour09 = report.hourlyTotals.find((h) => h.bucketKey === '2026-12-25 09:00');
    assert.equal(hour09.inCount, 15);
    assert.equal(hour09.outCount, 11);
    assert.equal(hour09.rtnCount, 2);
    assert.equal(hour09.totalCount, 28);
    assert.equal(hour09.netFlow, 6);
    assert.equal(hour09.activeMaterialsCount, 2);
    assert.equal(hour09.materials[0].modelNumber, 'MOD-A');
    assert.equal(hour09.materials[1].modelNumber, 'MOD-B');

    const modATotal = report.materialTotals.find((m) => m.modelNumber === 'MOD-A');
    assert.equal(modATotal.inCount, 13);
    assert.equal(modATotal.outCount, 19);
    assert.equal(modATotal.rtnCount, 3);
    assert.equal(modATotal.totalCount, 35);
    assert.equal(modATotal.activeHoursCount, 2);
    assert.equal(modATotal.byHour['2026-12-25 09:00'].inCount, 10);
    assert.equal(modATotal.byHour['2026-12-25 10:00'].outCount, 15);
    assert.equal(report.kpis.inPct, Number(((18 / 47) * 100).toFixed(1)));
    assert.equal(report.kpis.outPct, Number(((26 / 47) * 100).toFixed(1)));
    assert.equal(report.kpis.rtnPct, Number(((3 / 47) * 100).toFixed(1)));
    assert.equal(modATotal.sharePct, Number(((35 / 47) * 100).toFixed(1)));
});

test('fetchGroupedHourlyRows builds safe Postgres DATE_TRUNC + shift SQL with filters', async () => {
    const originalQuery = db.sequelize.query;
    const capturedSqls = [];
    db.sequelize.query = async (sql) => {
        capturedSqls.push(sql);
        return [[]];
    };

    try {
        const ctx = buildHourlyWhereOptions({
            startDate: '2026-12-25T00:00:00.000Z',
            endDate: '2026-12-25T23:59:59.999Z',
            shift: '2',
            timeZone: 'Asia/Kolkata',
            hourMode: 'shift',
            groupMode: 'timeline',
            modelNumber: 'SFG613',
            family: 'ADAPTER',
            processType: 'KANBAN-IN',
            operatorId: 'op1',
            huId: 'BIN-00001',
        });

        await fetchGroupedHourlyRows(ctx);
        assert.equal(capturedSqls.length, 1);
        const sql = capturedSqls[0];
        assert.match(sql, /FROM "kanban_transaction" AS "kanban_transaction"/);
        assert.match(sql, /DATE_TRUNC\('hour', \(\(kanban_transaction\.event_at AT TIME ZONE 'Asia\/Kolkata'\) - INTERVAL '15 minutes'\)\) \+ INTERVAL '15 minutes'/);
        assert.match(sql, /TIME '14:15:00' AND .* < TIME '22:15:00'/);
        assert.match(sql, /"kanban_transaction"\."event_type" = 'KANBAN-IN'/);
        assert.match(sql, /"kanban_transaction"\."model_number" ILIKE '%SFG613%'/);
        assert.match(sql, /UPPER\(TRIM\("kanban_transaction"\."family_text"\)\) = 'ADAPTER'/);
        assert.match(sql, /"kanban_transaction"\."operator_id" ILIKE '%op1%'/);
        assert.match(sql, /"kanban_transaction"\."hu_id" ILIKE '%BIN-00001%'/);
        assert.match(sql, /GROUP BY .* kanban_transaction\.model_number/);

        // Unassigned family filter check
        const unassignedCtx = buildHourlyWhereOptions({
            family: '__UNASSIGNED__',
            timeZone: 'Asia/Kolkata',
            hourMode: 'clock',
            groupMode: 'timeline',
        });
        await fetchGroupedHourlyRows(unassignedCtx);
        assert.equal(capturedSqls.length, 2);
        const unassignedSql = capturedSqls[1];
        assert.match(unassignedSql, /"kanban_transaction"\."family_text" IS NULL OR TRIM\("kanban_transaction"\."family_text"\) = ''/);

        // Regression check for timeofday mode (All / 7d): bucket_key TO_CHAR must also be in GROUP BY
        const todCtx = buildHourlyWhereOptions({
            timeZone: 'Asia/Kolkata',
            hourMode: 'clock',
            groupMode: 'timeofday',
        });
        await fetchGroupedHourlyRows(todCtx);
        assert.equal(capturedSqls.length, 3);
        const todSql = capturedSqls[2];
        assert.match(todSql, /GROUP BY\s+TO_CHAR\(.*'HH24:MI'\),\s*EXTRACT\(HOUR FROM .*\)::int,\s*EXTRACT\(MINUTE FROM .*\)::int,\s*kanban_transaction\.model_number/);
    } finally {
        db.sequelize.query = originalQuery;
    }
});

test('buildBucketKeyCondition creates half-open timezone interval for timeline and hour extraction for timeofday', () => {
    const timelineCond = buildBucketKeyCondition('2026-12-25 10:00', {
        timeZone: 'Asia/Kolkata',
        hourMode: 'clock',
        groupMode: 'timeline',
    });
    assert.match(timelineCond.val, /'2026-12-25 10:00:00'::timestamp AT TIME ZONE 'Asia\/Kolkata'/);
    assert.match(timelineCond.val, /\+ INTERVAL '1 hour'\) AT TIME ZONE 'Asia\/Kolkata'/);

    const todShiftCond = buildBucketKeyCondition('06:15', {
        timeZone: 'Asia/Kolkata',
        hourMode: 'shift',
        groupMode: 'timeofday',
    });
    assert.match(todShiftCond.val, /- INTERVAL '15 minutes'/);
    assert.match(todShiftCond.val, /= 6/);

    assert.equal(buildBucketKeyCondition('invalid-key', { groupMode: 'timeline' }), null);
});

test('assembleHourlyReportPayload computes weighted avg completion times for completed, live, and timeofday buckets', () => {
    // Completed day (2026-12-25) evaluated after day ends -> every slot is 3600s
    const context = buildHourlyWhereOptions({
        startDate: '2026-12-24T18:30:00.000Z',
        endDate: '2026-12-25T18:29:59.999Z',
        timeZone: 'Asia/Kolkata',
        hourMode: 'clock',
        groupMode: 'timeline',
    });

    const groupedRows = [
        {
            bucket_key: '2026-12-25 09:00',
            bucket_date: '2026-12-25',
            bucket_hour: 9,
            bucket_minute: 0,
            model_number: 'MOD-A',
            in_count: 60, // 3600 / 60 = 60.0s
            out_count: 120, // 3600 / 120 = 30.0s
            rtn_count: 10, // 3600 / 10 = 360.0s
            total_count: 190,
        },
        {
            bucket_key: '2026-12-25 10:00',
            bucket_date: '2026-12-25',
            bucket_hour: 10,
            bucket_minute: 0,
            model_number: 'MOD-A',
            in_count: 30, // 3600 / 30 = 120.0s
            out_count: 0,
            rtn_count: 0,
            total_count: 30,
        },
    ];

    const pastNow = new Date('2026-12-26T00:00:00.000Z');
    const completedReport = assembleHourlyReportPayload(groupedRows, context, { now: pastNow });
    const h09 = completedReport.hourlyTotals.find((h) => h.bucketKey === '2026-12-25 09:00');
    const h10 = completedReport.hourlyTotals.find((h) => h.bucketKey === '2026-12-25 10:00');
    const h11 = completedReport.hourlyTotals.find((h) => h.bucketKey === '2026-12-25 11:00');

    assert.equal(h09.isLiveHour, false);
    assert.equal(h09.slotDurationSeconds, 3600);
    assert.equal(h09.avgTimeInSec, 60);
    assert.equal(h09.avgTimeOutSec, 30);
    assert.equal(h09.avgTimeRtnSec, 360);
    assert.equal(h09.avgTimeOverallSec, Number((3600 / 190).toFixed(1)));

    assert.equal(h10.avgTimeInSec, 120);
    assert.equal(h10.avgTimeOutSec, null);
    assert.equal(h10.avgTimeRtnSec, null);
    assert.equal(h11.avgTimeOverallSec, null);

    // Overall KPI avg calculated across ALL elapsed hours (not active-only):
    // 24 completed hours = 24 * 3600 = 86400s
    // IN: 86400s / 90 units = 960.0s
    // OUT: 86400s / 120 units = 720.0s
    // RTN: 86400s / 10 units = 8640.0s
    // Overall: 86400s / 220 units = 392.7s
    assert.equal(completedReport.kpis.activeHoursIn, 2);
    assert.equal(completedReport.kpis.activeHoursOut, 1);
    assert.equal(completedReport.kpis.activeHoursRtn, 1);
    assert.equal(completedReport.kpis.evaluatedHours, 24);
    assert.equal(completedReport.kpis.totalSlotSeconds, 86400);
    assert.equal(completedReport.kpis.avgTimeInSec, 960);
    assert.equal(completedReport.kpis.avgTimeOutSec, 720);
    assert.equal(completedReport.kpis.avgTimeRtnSec, 8640);
    assert.equal(completedReport.kpis.avgTimeOverallSec, Number((86400 / 220).toFixed(1)));
    assert.equal(completedReport.kpis.ratePerHourIn, Number(((90 * 3600) / 86400).toFixed(1)));
    assert.equal(completedReport.kpis.ratePerHourOut, Number(((120 * 3600) / 86400).toFixed(1)));

    // Live current hour (10:15 IST == 04:45Z -> 10 completed hrs + 900s live elapsed = 36900s total; future hours = 0s)
    const liveNow = new Date('2026-12-25T04:45:00.000Z');
    const liveReport = assembleHourlyReportPayload(groupedRows, context, { now: liveNow });
    const liveH10 = liveReport.hourlyTotals.find((h) => h.bucketKey === '2026-12-25 10:00');
    const futureH12 = liveReport.hourlyTotals.find((h) => h.bucketKey === '2026-12-25 12:00');
    assert.equal(liveH10.isLiveHour, true);
    assert.equal(liveH10.slotDurationSeconds, 900);
    assert.equal(liveH10.avgTimeInSec, 30); // 900 / 30 = 30s
    assert.equal(futureH12.isFutureHour, true);
    assert.equal(futureH12.elapsedDurationSeconds, 0);
    // Overall IN across elapsed hours so far today: 36900 / 90 = 410.0s
    assert.equal(liveReport.kpis.totalSlotSeconds, 36900);
    assert.equal(liveReport.kpis.avgTimeInSec, 410);

    // Multi-day timeofday scaling: 210 IN at 09:00 across 7 days; slot 09:00 = 7*3600 / 210 = 120s;
    // overall across all 24*7 = 168 hrs (604800s): 604800 / 210 = 2880.0s
    const todContext = buildHourlyWhereOptions({
        timeZone: 'Asia/Kolkata',
        hourMode: 'clock',
        groupMode: 'timeofday',
    });
    const todRows = [
        {
            bucket_key: '09:00',
            bucket_date: null,
            bucket_hour: 9,
            bucket_minute: 0,
            model_number: 'MOD-A',
            in_count: 210,
            out_count: 70,
            rtn_count: 0,
            total_count: 280,
            in_dates: ['2026-12-18', '2026-12-19', '2026-12-20', '2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24'],
            out_dates: ['2026-12-23', '2026-12-24'],
            rtn_dates: [],
            all_dates: ['2026-12-18', '2026-12-19', '2026-12-20', '2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24'],
        },
    ];
    const todReport = assembleHourlyReportPayload(todRows, todContext, { now: pastNow });
    const todH09 = todReport.hourlyTotals.find((h) => h.bucketKey === '09:00');
    assert.equal(todH09.avgTimeInSec, 120); // (7 * 3600) / 210
    assert.equal(todH09.avgTimeOutSec, 360); // (7 * 3600) / 70
    assert.equal(todH09.avgTimeRtnSec, null);
    assert.equal(todReport.kpis.evaluatedHours, 168);
    assert.equal(todReport.kpis.avgTimeInSec, 2880);
});

test('hourly report routes including streaming exports are registered on report router', () => {
    const hasFamilies = reportRouter.stack.some(
        (l) => l.route && l.route.path === '/hourly/families' && l.route.methods.get
    );
    const hasSummary = reportRouter.stack.some(
        (l) => l.route && l.route.path === '/hourly/summary' && l.route.methods.post
    );
    const hasDrilldown = reportRouter.stack.some(
        (l) => l.route && l.route.path === '/hourly/drilldown' && l.route.methods.post
    );
    const hasStream = reportRouter.stack.some(
        (l) => l.route && l.route.path === '/hourly/stream' && l.route.methods.post
    );
    const hasExportSession = reportRouter.stack.some(
        (l) => l.route && l.route.path === '/hourly/export-session' && l.route.methods.post
    );
    const hasDownload = reportRouter.stack.some(
        (l) => l.route && l.route.path === '/hourly/download/:downloadId' && l.route.methods.get
    );
    assert.equal(hasFamilies, true);
    assert.equal(hasSummary, true);
    assert.equal(hasDrilldown, true);
    assert.equal(hasStream, true);
    assert.equal(hasExportSession, true);
    assert.equal(hasDownload, true);
});

test('getHourlyFamilies returns distinct sorted families and unassigned count', async () => {
    const origQuery = db.sequelize.query;
    let callIdx = 0;
    db.sequelize.query = async () => {
        callIdx += 1;
        if (callIdx === 1) {
            return [[{ family_text: 'ADAPTER' }, { family_text: 'CHARGER' }]];
        }
        return [[{ cnt: 7 }]];
    };

    let statusCode = 200;
    let payload = null;
    const res = {
        status(c) { statusCode = c; return this; },
        json(p) { payload = p; return this; },
    };

    try {
        await hourlyController.getHourlyFamilies({}, res);
        assert.equal(statusCode, 200);
        assert.deepEqual(payload.families, ['ADAPTER', 'CHARGER']);
        assert.equal(payload.unassignedCount, 7);
    } finally {
        db.sequelize.query = origQuery;
    }
});

test('hourly export session validates user ownership and returns 404 for unknown token', async () => {
    const createReq = { body: { format: 'csv' }, user: { id: 10 } };
    let createCode = 200;
    let createPayload = null;
    const createRes = {
        status(c) { createCode = c; return this; },
        json(p) { createPayload = p; return this; },
    };

    await hourlyController.createHourlyExportSession(createReq, createRes);
    assert.equal(createCode, 200);
    assert.ok(createPayload.downloadId);
    assert.match(createPayload.fileName, /\.csv$/);

    // Wrong user gets 403
    let dlCode = 200;
    let dlPayload = null;
    const wrongUserRes = {
        headersSent: false,
        writableEnded: false,
        status(c) { dlCode = c; return this; },
        json(p) { dlPayload = p; return this; },
    };
    await hourlyController.downloadHourlyExportSession(
        { params: { downloadId: createPayload.downloadId }, user: { id: 99 } },
        wrongUserRes
    );
    assert.equal(dlCode, 403);
    assert.match(dlPayload.error, /Not authorized/i);

    // Missing token gets 404
    let missCode = 200;
    const missRes = {
        headersSent: false,
        writableEnded: false,
        status(c) { missCode = c; return this; },
        json() { return this; },
    };
    await hourlyController.downloadHourlyExportSession(
        { params: { downloadId: 'nonexistent' }, user: { id: 10 } },
        missRes
    );
    assert.equal(missCode, 404);
});

test('Postgres backfill SQL avoids correlated OR log scans and unsafe integer casts', () => {
    const inboundSql = kanbanTxInternals.buildPostgresInboundBackfillSql();
    assert.match(inboundSql, /WITH\s+put_serial_prev\s+AS/i);
    assert.match(inboundSql, /LAG\(id\)\s+OVER\s*\(\s*PARTITION BY UPPER\(TRIM\(serial_number\)\)/i);
    assert.match(inboundSql, /rtn_log_put_ids\s+AS/i);
    assert.match(inboundSql, /rtn_log_entities\s+AS/i);
    assert.doesNotMatch(inboundSql, /WHERE\s*\(\s*l\.put_id\s*=\s*p\.id\s+OR\s+l\.entity_number\s*=\s*p\.serial_number/i);
    assert.match(inboundSql, /kt\.legacy_key\s*=\s*'PUT:'\s*\|\|\s*p\.id\s*\|\|\s*':IN'/i);

    const outboundSql = kanbanTxInternals.buildPostgresOutboundBackfillSql();
    assert.match(outboundSql, /u_uid\.user_id\s*=\s*pk\.entered_by/i);
    assert.match(outboundSql, /pk\.entered_by\s*~\s*'\^\[0-9\]\{1,9\}\$'/i);
    assert.doesNotMatch(outboundSql, /u\.id::text\s*=\s*pk\.entered_by\s+OR/i);
    assert.match(outboundSql, /CASE\s+WHEN\s+pk\.scanned_at\s+IS\s+NOT\s+NULL/i);
    assert.match(outboundSql, /kt\.legacy_key\s*=\s*'PUT:'\s*\|\|\s*p\.id\s*\|\|\s*':OUT'/i);
});

test('awaitKanbanBackfillWithinBudget returns promptly instead of hanging HTTP endpoints when backfill stalls', async () => {
    const origCount = db.kanban_transaction.count;
    const origPutCount = db.put.count;
    const origAppSetting = db.app_setting;
    const origQuery = db.sequelize.query;

    let releaseCount = null;
    db.kanban_transaction.count = () => new Promise((resolve) => { releaseCount = resolve; });
    db.put.count = async () => 0;
    db.app_setting = null;
    db.sequelize.query = async () => [[], { rowCount: 0 }];

    try {
        const start = Date.now();
        const state = await awaitKanbanBackfillWithinBudget(40, { force: true });
        const elapsedMs = Date.now() - start;

        assert.equal(state.timedOut, true);
        assert.equal(state.inProgress, true);
        assert.equal(state.completed, false);
        assert.ok(elapsedMs < 1000, `Expected bounded return within budget, got ${elapsedMs}ms`);
    } finally {
        if (typeof releaseCount === 'function') releaseCount(0);
        // Wait briefly for tracked backfill promise to clear backfillInFlight
        await new Promise((r) => setTimeout(r, 30));
        db.kanban_transaction.count = origCount;
        db.put.count = origPutCount;
        db.app_setting = origAppSetting;
        db.sequelize.query = origQuery;
    }
});

test('getHourlyKanbanSummary sets meta.backfillInProgress=true and returns 200 if backfill exceeds wait budget', async () => {
    const origCount = db.kanban_transaction.count;
    const origPutCount = db.put.count;
    const origAppSetting = db.app_setting;
    const origQuery = db.sequelize.query;

    let releaseCount = null;
    db.kanban_transaction.count = () => new Promise((resolve) => { releaseCount = resolve; });
    db.put.count = async () => 0;
    db.app_setting = null;
    db.sequelize.query = async () => [[], { rowCount: 0 }];

    // Force an in-flight backfill before calling getHourlyKanbanSummary
    await awaitKanbanBackfillWithinBudget(10, { force: true });

    let statusCode = 200;
    let payload = null;
    const req = {
        body: {
            startDate: '2026-12-25T00:00:00.000Z',
            endDate: '2026-12-25T23:59:59.999Z',
            timeZone: 'Asia/Kolkata',
            hourMode: 'clock',
            groupMode: 'timeline',
        },
    };
    const res = {
        status(c) { statusCode = c; return this; },
        json(p) { payload = p; return this; },
    };

    try {
        // Reuses single in-flight backfill and returns within budget (or wait deadline)
        await hourlyController.getHourlyKanbanSummary(req, res);
        assert.equal(statusCode, 200);
        assert.equal(payload?.meta?.backfillInProgress, true);
        assert.ok(Array.isArray(payload?.hourlyTotals));
    } finally {
        if (typeof releaseCount === 'function') releaseCount(0);
        await awaitKanbanBackfillWithinBudget(1000, { force: false }).catch(() => { });
        db.kanban_transaction.count = origCount;
        db.put.count = origPutCount;
        db.app_setting = origAppSetting;
        db.sequelize.query = origQuery;
    }
});
