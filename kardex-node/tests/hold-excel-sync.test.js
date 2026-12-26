const fs = require('node:fs');
const test = require('node:test');
const assert = require('node:assert/strict');
const ExcelJS = require('exceljs');
const db = require('../models');
const {
    HOLD_SERIAL_EXCEL_DIR,
    DEFAULT_SYNC_INTERVAL_MS,
    STALE_CHECK_THROTTLE_MS,
    _internals,
} = require('../utils/holdExcelSync');
const dashboardController = require('../controllers/dashboard');

const {
    classifyHoldStatus,
    detectColumnIndices,
    resolveHoldRecords,
    parseHoldXlsxBuffer,
    parseHoldCsvText,
    applyHoldMapToActivePuts,
} = _internals;

test('classifyHoldStatus maps On Hold / Hold vs Off Hold / Release accurately', () => {
    assert.equal(classifyHoldStatus('On Hold'), true);
    assert.equal(classifyHoldStatus('HOLD'), true);
    assert.equal(classifyHoldStatus('Active'), true);
    assert.equal(classifyHoldStatus('Off Hold'), false);
    assert.equal(classifyHoldStatus('Release'), false);
    assert.equal(classifyHoldStatus('Released'), false);
    assert.equal(classifyHoldStatus('PASS'), false);
    assert.equal(classifyHoldStatus(''), null);
});

test('detectColumnIndices finds BoardHoldDetail header row with blank action col and merged headers', () => {
    const row8 = [
        undefined,
        null,
        'Serial Number',
        'Customer',
        'Customer',
        'Customer',
        'Customer',
        'Assembly',
        'Hold Type',
        'Hold Status',
        'Hold Status',
        '',
        'Date',
        'Date',
        'Date',
        'User',
        'User',
        'Reason',
    ];
    const cols = detectColumnIndices(row8);
    assert.deepEqual(cols, {
        serialCol: 2,
        statusCol: 9,
        actionCol: 11,
        reasonCol: 17,
        typeCol: 8,
        dateCol: 12,
        userCol: 15,
    });
});

test('resolveHoldRecords keeps ON HOLD if any row for serial is On Hold despite newer Off Hold rows', () => {
    const { records, uniqueSerials, activeOnHoldCount, offHoldCount } = resolveHoldRecords(
        [
            {
                serial_number: '2641f6002gdm01',
                hold_status: 'Off Hold',
                hold_type: 'Max_Rework',
                hold_reason: 'Max rework with serial number MTL21',
                hold_user: 'Raju',
                hold_date: new Date('2026-12-25T03:00:00Z'),
                rowOrder: 10,
            },
            {
                serial_number: '2641F6002GDM01',
                hold_status: 'On Hold',
                hold_type: 'ENGR',
                hold_reason: 'Board exceeded loop limit',
                hold_user: 'Bansha',
                hold_date: new Date('2026-12-24T16:00:00Z'),
                rowOrder: 12,
            },
            {
                serial_number: '2534V687042601',
                hold_status: 'Off Hold',
                hold_type: 'Max_Rework',
                hold_reason: 'Max rework with serial number MTL21',
                hold_user: 'Mayur',
                hold_date: new Date('2026-12-24T08:22:00Z'),
                rowOrder: 14,
            },
        ],
        'BoardHoldDetail.xlsx'
    );

    assert.equal(uniqueSerials, 2);
    assert.equal(activeOnHoldCount, 1);
    assert.equal(offHoldCount, 1);

    const activeSn = records.get('2641F6002GDM01');
    assert.equal(activeSn.is_hold, true);
    assert.equal(activeSn.hold_status, 'On Hold');
    assert.equal(activeSn.hold_type, 'ENGR');
    assert.equal(activeSn.hold_reason, 'Board exceeded loop limit');

    const releasedSn = records.get('2534V687042601');
    assert.equal(releasedSn.is_hold, false);
    assert.equal(releasedSn.hold_status, 'Off Hold');
    assert.equal(releasedSn.hold_reason, 'Max rework with serial number MTL21');
});

test('parseHoldXlsxBuffer parses SSRS BoardHoldDetail.xlsx format with header at row 8 and blank release rows', async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('BoardHoldDetail');
    ws.getRow(1).getCell(1).value = 'Board Hold Detail';
    ws.getRow(6).getCell(2).value = 'Site';
    ws.getRow(6).getCell(5).value = 'Pune';

    const headerRow = ws.getRow(8);
    headerRow.getCell(2).value = 'Serial Number';
    headerRow.getCell(3).value = 'Customer';
    headerRow.getCell(7).value = 'Assembly';
    headerRow.getCell(8).value = 'Hold Type';
    headerRow.getCell(9).value = 'Hold Status';
    headerRow.getCell(12).value = 'Date';
    headerRow.getCell(15).value = 'User';
    headerRow.getCell(17).value = 'Reason';

    // Row 10: Off Hold serial with child release row 11 (blank serial)
    const r10 = ws.getRow(10);
    r10.getCell(2).value = 'SN-OFF-001';
    r10.getCell(8).value = 'Max_Rework';
    r10.getCell(9).value = 'Off Hold';
    r10.getCell(11).value = 'Hold';
    r10.getCell(12).value = 46380.5;
    r10.getCell(15).value = 'Operator1';
    r10.getCell(17).value = 'Old rework';

    const r11 = ws.getRow(11);
    r11.getCell(11).value = 'Release';
    r11.getCell(17).value = 'ok';

    // Row 12: Active On Hold serial
    const r12 = ws.getRow(12);
    r12.getCell(2).value = 'SN-HOLD-002';
    r12.getCell(8).value = 'QE hold';
    r12.getCell(9).value = 'On Hold';
    r12.getCell(11).value = 'Hold';
    r12.getCell(12).value = 46381.25;
    r12.getCell(15).value = 'Onkar';
    r12.getCell(17).value = 'J20 Damaged Issue';

    const buf = await wb.xlsx.writeBuffer();
    const parsed = await parseHoldXlsxBuffer(Buffer.from(buf), 'BoardHoldDetail.xlsx');

    assert.equal(parsed.totalExcelRows, 2);
    assert.equal(parsed.activeOnHoldCount, 1);
    assert.equal(parsed.offHoldCount, 1);
    assert.equal(parsed.records.get('SN-OFF-001').is_hold, false);
    assert.equal(parsed.records.get('SN-OFF-001').hold_status, 'Release');
    assert.equal(parsed.records.get('SN-OFF-001').hold_reason, 'ok (Hold: Old rework)');
    assert.equal(parsed.records.get('SN-HOLD-002').is_hold, true);
    assert.equal(parsed.records.get('SN-HOLD-002').hold_reason, 'J20 Damaged Issue');
    assert.equal(parsed.records.get('SN-HOLD-002').hold_type, 'QE hold');
    assert.ok(parsed.records.get('SN-HOLD-002').hold_date instanceof Date);
});

test('parseHoldCsvText parses CSV hold sheets cleanly', () => {
    const csv = [
        'Serial Number,Hold Type,Hold Status,Reason',
        'SN-CSV-1,ENGR,On Hold,Crypto Error',
        'SN-CSV-2,Max_Rework,Off Hold,ok',
    ].join('\n');
    const parsed = parseHoldCsvText(csv, 'hold.csv');
    assert.equal(parsed.activeOnHoldCount, 1);
    assert.equal(parsed.records.get('SN-CSV-1').is_hold, true);
    assert.equal(parsed.records.get('SN-CSV-1').hold_reason, 'Crypto Error');
    assert.equal(parsed.records.get('SN-CSV-2').is_hold, false);
});

test('applyHoldMapToActivePuts updates matched serials, updates reasons, and safely releases EXCEL-only holds', async () => {
    const origFindAll = db.put.findAll;
    const origUpdate = db.put.update;
    const origTx = db.sequelize.transaction;

    const appliedUpdates = [];
    db.put.findAll = async () => [
        // 1. AVAILABLE -> should move to HOLD with Excel reason
        {
            id: 1,
            serial_number: 'SN-100',
            pick_status: 'AVAILABLE',
            pv_status: 'PASS',
            hold_reason: null,
            hold_source: null,
            hold_excel_status: null,
            hold_type: null,
            hold_file_name: null,
        },
        // 2. HOLD by EXCEL -> now Off Hold -> should release to AVAILABLE
        {
            id: 2,
            serial_number: 'SN-200',
            pick_status: 'HOLD',
            pv_status: 'PASS',
            hold_reason: 'Old reason',
            hold_source: 'EXCEL',
            hold_excel_status: 'On Hold',
            hold_type: 'ENGR',
            hold_file_name: 'BoardHoldDetail.xlsx',
        },
        // 3. HOLD by EXCEL+MES -> Excel now Off Hold -> stays HOLD with MES source
        {
            id: 3,
            serial_number: 'SN-300',
            pick_status: 'HOLD',
            pv_status: 'PASS',
            hold_reason: 'Excel reason',
            hold_source: 'EXCEL+MES',
            hold_excel_status: 'On Hold',
            hold_type: 'QE hold',
            hold_file_name: 'BoardHoldDetail.xlsx',
        },
        // 4. HOLD by legacy MES (hold_source: null) -> stays HOLD untouched
        {
            id: 4,
            serial_number: 'SN-400',
            pick_status: 'HOLD',
            pv_status: 'PASS',
            hold_reason: null,
            hold_source: null,
            hold_excel_status: null,
            hold_type: null,
            hold_file_name: null,
        },
    ];
    db.sequelize.transaction = async (cb) => cb({ mockTx: true });
    db.put.update = async (payload, opts) => {
        appliedUpdates.push({ id: opts.where.id, payload });
        return [1];
    };

    try {
        const { records } = resolveHoldRecords(
            [
                { serial_number: 'SN-100', hold_status: 'On Hold', hold_type: 'QE hold', hold_reason: 'J20 Damaged Issue' },
                { serial_number: 'SN-200', hold_status: 'Off Hold', hold_type: 'ENGR', hold_reason: 'ok' },
                { serial_number: 'SN-300', hold_status: 'Off Hold', hold_type: 'QE hold', hold_reason: 'ok' },
                { serial_number: 'SN-400', hold_status: 'Off Hold', hold_type: 'Max_Rework', hold_reason: 'ok' },
            ],
            'BoardHoldDetail.xlsx'
        );

        const stats = await applyHoldMapToActivePuts(records, new Date('2026-12-25T10:00:00Z'));

        assert.equal(stats.matchedActiveInDb, 4);
        assert.equal(stats.matchedHoldInDb, 1);
        assert.equal(stats.matchedOffHoldInDb, 3);
        assert.equal(stats.newlyHeldCount, 1);
        assert.equal(stats.releasedCount, 1);

        assert.equal(appliedUpdates.length, 3);
        const u1 = appliedUpdates.find((u) => u.id === 1);
        assert.equal(u1.payload.pick_status, 'HOLD');
        assert.equal(u1.payload.hold_reason, 'J20 Damaged Issue');
        assert.equal(u1.payload.hold_source, 'EXCEL');

        const u2 = appliedUpdates.find((u) => u.id === 2);
        assert.equal(u2.payload.pick_status, 'AVAILABLE');
        assert.equal(u2.payload.hold_reason, null);
        assert.equal(u2.payload.hold_source, null);

        const u3 = appliedUpdates.find((u) => u.id === 3);
        assert.equal(u3.payload.pick_status, 'HOLD');
        assert.equal(u3.payload.hold_source, 'MES');
    } finally {
        db.put.findAll = origFindAll;
        db.put.update = origUpdate;
        db.sequelize.transaction = origTx;
    }
});

test('HOLD_SERIAL_EXCEL_DIR points directly to configured UNC folder in code', () => {
    assert.equal(HOLD_SERIAL_EXCEL_DIR, '\\\\rjnfile01\\Mellanox\\Hold Serial No');
});

test('parseHoldXlsxBuffer uses Column K Hold/Release rules over Column I', async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('BoardHoldDetail');
    const headerRow = ws.getRow(8);
    headerRow.getCell(2).value = 'Serial Number';
    headerRow.getCell(8).value = 'Hold Type';
    headerRow.getCell(9).value = 'Hold Status';
    headerRow.getCell(12).value = 'Date';
    headerRow.getCell(15).value = 'User';
    headerRow.getCell(17).value = 'Reason';

    // 1. Col I says Off Hold, but Col K says Hold with no child Release -> ON HOLD
    const r10 = ws.getRow(10);
    r10.getCell(2).value = 'SN-K-HOLD';
    r10.getCell(8).value = 'ENGR';
    r10.getCell(9).value = 'Off Hold';
    r10.getCell(11).value = 'Hold';
    r10.getCell(17).value = 'Loop Limit';

    // 2. Col I says On Hold, Col K says Hold followed by child Release row -> Released (not hold)
    const r12 = ws.getRow(12);
    r12.getCell(2).value = 'SN-K-REL-CHILD';
    r12.getCell(8).value = 'ENGR';
    r12.getCell(9).value = 'On Hold';
    r12.getCell(11).value = 'Hold';
    r12.getCell(17).value = 'Old hold';

    const r13 = ws.getRow(13);
    r13.getCell(11).value = 'Release';
    r13.getCell(17).value = 'ok';

    // 3. Direct Release on Serial row in Col K -> Released
    const r15 = ws.getRow(15);
    r15.getCell(2).value = 'SN-K-REL-DIRECT';
    r15.getCell(8).value = 'QE hold';
    r15.getCell(9).value = 'On Hold';
    r15.getCell(11).value = 'Release';
    r15.getCell(17).value = 'Cleared';

    const buf = await wb.xlsx.writeBuffer();
    const parsed = await parseHoldXlsxBuffer(Buffer.from(buf), 'colk.xlsx');

    assert.equal(parsed.activeOnHoldCount, 1);
    assert.equal(parsed.offHoldCount, 2);
    assert.equal(parsed.records.get('SN-K-HOLD').is_hold, true);
    assert.equal(parsed.records.get('SN-K-HOLD').hold_reason, 'Loop Limit');
    assert.equal(parsed.records.get('SN-K-REL-CHILD').is_hold, false);
    assert.equal(parsed.records.get('SN-K-REL-CHILD').hold_status, 'Release');
    assert.equal(parsed.records.get('SN-K-REL-CHILD').hold_reason, 'ok (Hold: Old hold)');
    assert.equal(parsed.records.get('SN-K-REL-DIRECT').is_hold, false);
    assert.equal(parsed.records.get('SN-K-REL-DIRECT').hold_status, 'Release');
    assert.equal(parsed.records.get('SN-K-REL-DIRECT').hold_reason, 'Cleared');
});

test('parseHoldXlsxBuffer and parseHoldCsvText reject workbooks missing Hold header columns', async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Sheet1');
    ws.getRow(1).getCell(1).value = 'Unrelated Column';
    ws.getRow(2).getCell(1).value = 'Value';
    const buf = await wb.xlsx.writeBuffer();

    await assert.rejects(
        () => parseHoldXlsxBuffer(Buffer.from(buf), 'broken.xlsx'),
        /Valid Hold header columns/
    );

    assert.throws(
        () => parseHoldCsvText('ColA,ColB\n1,2\n', 'broken.csv'),
        /Valid Hold header columns/
    );
});

test('Hold Excel sync scheduler and scan throttle both use 1-minute (60s) intervals', () => {
    assert.equal(DEFAULT_SYNC_INTERVAL_MS, 60000);
    assert.equal(STALE_CHECK_THROTTLE_MS, 60000);
});

test('syncHoldExcelToDatabase skips UNC SMB share cleanly when IS_OFFLINE=true', async () => {
    const origOffline = process.env.IS_OFFLINE;
    const origStat = fs.promises.stat;
    const origAppSetting = db.app_setting;

    let statCalls = 0;
    process.env.IS_OFFLINE = 'true';
    _internals.resetCache();
    fs.promises.stat = async () => {
        statCalls += 1;
        throw new Error('SMB stat must not run in offline mode for UNC share');
    };
    db.app_setting = { findOne: async () => null };

    try {
        const summary = await require('../utils/holdExcelSync').syncHoldExcelToDatabase({ force: true });
        assert.equal(statCalls, 0);
        assert.equal(summary.offlineSkipped, true);
        assert.equal(summary.error, null);
    } finally {
        if (origOffline === undefined) delete process.env.IS_OFFLINE;
        else process.env.IS_OFFLINE = origOffline;
        fs.promises.stat = origStat;
        db.app_setting = origAppSetting;
        _internals.resetCache();
    }
});

test('dashboard getAllCounts does not trigger SMB stat checks on reload', async () => {
    const origStat = fs.promises.stat;
    const origPutFindOne = db.put.findOne;
    const origLogFindOne = db.log.findOne;
    const origHuFindOne = db.handling_unit.findOne;
    const origHuCount = db.handling_unit.count;
    const origAppSetting = db.app_setting;

    let smbStatCalls = 0;
    _internals.resetCache();
    fs.promises.stat = async () => {
        smbStatCalls += 1;
        throw new Error('SMB should not be called on dashboard reload');
    };
    db.put.findOne = async () => ({ putValidScans: 5, availablePartsCount: 3, pickedPartsCount: 1, holdPartsCount: 1 });
    db.log.findOne = async () => ({ logValidScans: 5, invalidScanCount: 0 });
    db.handling_unit.findOne = async () => ({ totalHUs: 2, inKardexHUs: 1, emptyHUs: 0, partialHUs: 1, fullHUs: 0, draftHUs: 1 });
    db.handling_unit.count = async () => 0;
    db.app_setting = {
        findOne: async () => ({
            value: JSON.stringify({
                excelDir: HOLD_SERIAL_EXCEL_DIR,
                fileName: 'BoardHoldDetail.xlsx',
                lastSyncAt: '2026-12-26T03:00:00.000Z',
                activeOnHoldInExcel: 2,
                error: null,
            }),
        }),
    };

    try {
        let jsonBody = null;
        const req = { body: {} };
        const res = {
            status() { return this; },
            json(payload) { jsonBody = payload; return this; },
        };
        await dashboardController.getAllCounts(req, res, () => {});

        assert.equal(smbStatCalls, 0);
        assert.equal(jsonBody.validScanCount, 5);
        assert.equal(jsonBody.holdPartsCount, 1);
        assert.equal(jsonBody.holdSync.fileName, 'BoardHoldDetail.xlsx');
    } finally {
        fs.promises.stat = origStat;
        db.put.findOne = origPutFindOne;
        db.log.findOne = origLogFindOne;
        db.handling_unit.findOne = origHuFindOne;
        db.handling_unit.count = origHuCount;
        db.app_setting = origAppSetting;
        _internals.resetCache();
    }
});
