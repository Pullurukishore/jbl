const test = require('node:test');
const assert = require('node:assert/strict');
const ExcelJS = require('exceljs');
const svc = require('../utils/emailReportService');
const {
    aggregateAging300Rows,
    aggregateWipDumpRows,
    normalizeEmailList,
    normalizeSendTime,
    formatShortDate,
    formatLongDate
} = svc._internals;

test('normalizeEmailList deduplicates, splits on comma/semicolon, and rejects invalid emails', () => {
    const cleaned = normalizeEmailList('Alice@jabil.com; bob@jabil.com, alice@jabil.com ,  charlie@jabil.com ');
    assert.deepEqual(cleaned, ['Alice@jabil.com', 'bob@jabil.com', 'charlie@jabil.com']);
    assert.deepEqual(normalizeEmailList([]), []);
    assert.throws(() => normalizeEmailList('bad-email@'), /Invalid email address/);
    assert.throws(() => normalizeEmailList('hescaresmemore123@gmil'), /Invalid email address/);
});

test('normalizeSendTime formats valid times and falls back on invalid inputs', () => {
    assert.equal(normalizeSendTime('8:05'), '08:05');
    assert.equal(normalizeSendTime('23:59'), '23:59');
    assert.equal(normalizeSendTime('25:99', '09:00'), '09:00');
    assert.equal(normalizeSendTime('invalid', '07:30'), '07:30');
});

test('formatShortDate and formatLongDate match report format', () => {
    const d = new Date(2026, 11, 30); // 30 Dec 2026 local
    assert.equal(formatShortDate(d), "30_Dec'26");
    assert.equal(formatLongDate(d), "30_Dec'2026");
});

test('aggregateAging300Rows filters strictly > threshold and handles raw flat keys', () => {
    const now = new Date('2026-12-30T00:00:00Z');
    const daysAgo = (d) => new Date(now.getTime() - d * 86400000);
    const records = [
        { serial_number: 'SN1', model_number: 'M1', family_text: 'FAM-A', birth_date: daysAgo(300), pick_status: 'AVAILABLE' },
        { serial_number: 'SN2', model_number: 'M1', family_text: 'FAM-A', birth_date: daysAgo(301), pick_status: 'AVAILABLE', 'handling_unit.hu_id': 'BIN-01', 'compartment.compartment_number': 4 },
        { serial_number: 'SN3', model_number: 'M1', family_text: 'FAM-A', birth_date: daysAgo(450), pick_status: 'AVAILABLE' },
        { serial_number: 'SN4', model_number: 'M2', family_text: 'FAM-B', birth_date: daysAgo(720), pick_status: 'AVAILABLE', handling_unit: { hu_id: 'BIN-02' }, compartment: { compartment_number: 2 } },
        { serial_number: 'SN5', model_number: 'M2', family_text: null, birth_date: null, pick_status: 'AVAILABLE' }
    ];

    const agg = aggregateAging300Rows(records, { thresholdDays: 300, now });
    assert.equal(agg.grandTotal, 3);
    assert.deepEqual(agg.buckets, ['300-399', '400-499', '700-799']);
    assert.equal(agg.bucketTotals['300-399'], 1);
    assert.equal(agg.bucketTotals['400-499'], 1);
    assert.equal(agg.bucketTotals['700-799'], 1);
    assert.equal(agg.detailRows[0].serial_number, 'SN4');
    assert.equal(agg.detailRows[0].hu_id, 'BIN-02');
    assert.equal(agg.detailRows[2].hu_id, 'BIN-01');
    assert.equal(agg.detailRows[2].compartment_number, 4);
});

test('aggregateAging300Rows and aggregateWipDumpRows handle empty input cleanly', () => {
    const a = aggregateAging300Rows([], { thresholdDays: 300 });
    assert.equal(a.grandTotal, 0);
    assert.deepEqual(a.summaryRows, []);
    assert.deepEqual(a.buckets, []);

    const w = aggregateWipDumpRows([]);
    assert.equal(w.grandTotal, 0);
    assert.deepEqual(w.summaryRows, []);
});

test('large dataset stress test: 50,000 serials aggregate quickly without error', async () => {
    const now = new Date('2026-12-30T00:00:00Z');
    const families = ['CENTAUR 8', 'CENTAUR 9', 'DIABLO', 'GALE 7', 'GARNET 6LX', 'SIROCCO'];
    const models = ['699-9XAX6-0000-000', 'SFG004081', 'SFG004082', 'SFG073892', 'SFG103498', 'SFG303643'];
    const count = 50000;
    const records = new Array(count);

    for (let i = 0; i < count; i++) {
        const ageDays = 10 + (i % 780);
        records[i] = {
            serial_number: `SN${String(i).padStart(7, '0')}`,
            model_number: models[i % models.length],
            family_text: families[i % families.length],
            revision: 'A0',
            batch_id: `BATCH-${i % 100}`,
            process_status: 'KANBAN-IN',
            pick_status: 'AVAILABLE',
            birth_date: new Date(now.getTime() - ageDays * 86400000),
            scanned_at: new Date(now.getTime() - (i % 90) * 86400000),
            'handling_unit.hu_id': `BIN-${String(i % 500).padStart(4, '0')}`,
            'compartment.compartment_number': (i % 30) + 1
        };
    }

    const t0 = Date.now();
    const agingAgg = aggregateAging300Rows(records, { thresholdDays: 300, now });
    const wipAgg = aggregateWipDumpRows(records, { now });
    const aggMs = Date.now() - t0;

    assert.equal(wipAgg.grandTotal, count);
    assert.ok(agingAgg.grandTotal > 25000);
    assert.ok(agingAgg.buckets.includes('300-399'));
    assert.ok(agingAgg.buckets.includes('700-799'));
    assert.ok(aggMs < 5000, `Aggregation took too long: ${aggMs}ms`);

    // Verify Excel generation for 50,000 rows (small workbook check)
    const wb = new ExcelJS.Workbook();
    const sheet = wb.addWorksheet('WIP Summary');
    sheet.addRow(['FAMILY', 'MODEL NUMBER', 'Count of SERIAL NUMBER']);
    for (const r of wipAgg.summaryRows) {
        sheet.addRow([r.family, r.model_number, r.serial_count]);
    }
    const buf = await wb.xlsx.writeBuffer();
    assert.ok(buf.byteLength > 1000);
    console.log(`[STRESS TEST] 50,000 rows aggregated in ${aggMs}ms | aging>300=${agingAgg.grandTotal} | wip=${wipAgg.grandTotal} | summaryGroups=${wipAgg.summaryRows.length}`);
});

test('config loads with valid structure', () => {
    const cfg = svc.loadEmailConfig();
    assert.equal(typeof cfg.enabled, 'boolean');
    assert.ok(cfg.smtp.host);
    assert.ok(cfg.smtp.port > 0);
    assert.equal(cfg.reports.length, 2);
    assert.equal(svc.MAX_ROWS_PER_SHEET, 1000000);
    assert.equal(svc.MAX_ATTACHMENT_MB, 15);
});

test('signed download tokens validate correctly and reject tampering/expiry', () => {
    const file = 'Adapter_SFG_Kanban_WIP_Dump_30_Dec_26.xlsx';
    const valid = svc.signDownloadToken(file, Date.now() + 60000);
    assert.equal(svc.verifyDownloadToken(file, valid), true);
    assert.equal(svc.verifyDownloadToken('other.xlsx', valid), false);

    const expired = svc.signDownloadToken(file, Date.now() - 1000);
    assert.equal(svc.verifyDownloadToken(file, expired), false);
    assert.equal(svc.verifyDownloadToken(file, 'bad-token'), false);
});

test('large file notice HTML includes link and multi-sheet note when split', () => {
    const html = svc._internals.buildLargeFileNoticeHtml({
        fileName: 'big.xlsx',
        fileSizeMb: 42.5,
        downloadUrl: 'http://localhost:5005/api/email-scheduler/download/big.xlsx?token=abc',
        filePath: 'C:\\exports\\big.xlsx',
        sheetCount: 2
    });
    assert.ok(html.includes('42.50 MB'));
    assert.ok(html.includes('split across 2 sheets'));
    assert.ok(html.includes('Download big.xlsx'));
});
