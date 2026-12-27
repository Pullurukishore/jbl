import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import XLSX from 'xlsx-js-style';
import { buildHourlyExcelWorkbook } from '../src/lib/hourlyReportExport.ts';
import { formatCycleDuration } from '../src/lib/cycleDuration.mjs';

function readZipEntries(buf) {
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65558); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  assert.notEqual(eocdOffset, -1, 'Valid ZIP EOCD signature expected');
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const files = {};
  let pos = cdOffset;
  for (let i = 0; i < totalEntries; i++) {
    assert.equal(buf.readUInt32LE(pos), 0x02014b50);
    const method = buf.readUInt16LE(pos + 10);
    const compSize = buf.readUInt32LE(pos + 20);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localHeaderOffset = buf.readUInt32LE(pos + 42);
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    pos += 46 + nameLen + extraLen + commentLen;

    const lfhNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const lfhExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lfhNameLen + lfhExtraLen;
    const raw = buf.subarray(dataStart, dataStart + compSize);
    files[name] = (method === 8 ? zlib.inflateRawSync(raw) : raw).toString('utf8');
  }
  return files;
}

function makeSampleReport(materialCount = 3) {
  const materials = [];
  const materialTotals = [];
  const flatRows = [];
  let totalIn = 0;
  let totalOut = 0;
  let totalRtn = 0;

  for (let i = 1; i <= materialCount; i++) {
    const model = `SFG6136${String(i).padStart(2, '0')}`;
    const inC = (i % 7) + 2;
    const outC = (i % 5) + 1;
    const rtnC = i % 3 === 0 ? 1 : 0;
    const tot = inC + outC + rtnC;
    const net = inC + rtnC - outC;
    totalIn += inC;
    totalOut += outC;
    totalRtn += rtnC;

    const matRow = {
      bucketKey: '2026-12-25 10:00',
      bucketDate: '2026-12-25',
      bucketHour: 10,
      bucketMinute: 0,
      slotLabel: '10:00 – 11:00',
      shiftLabel: '1st',
      modelNumber: model,
      familyText: 'ADAPTER',
      revision: 'R1',
      inCount: inC,
      outCount: outC,
      rtnCount: rtnC,
      totalCount: tot,
      netFlow: net,
      binCount: 2,
      operatorCount: 1,
    };
    materials.push(matRow);
    flatRows.push(matRow);
    materialTotals.push({
      modelNumber: model,
      familyText: 'ADAPTER',
      revision: 'R1',
      inCount: inC,
      outCount: outC,
      rtnCount: rtnC,
      totalCount: tot,
      netFlow: net,
      activeHoursCount: 1,
      sharePct: 0,
      byHour: {
        '2026-12-25 10:00': {
          inCount: inC,
          outCount: outC,
          rtnCount: rtnC,
          totalCount: tot,
          netFlow: net,
        },
      },
    });
  }

  const grandTotal = totalIn + totalOut + totalRtn;
  for (const m of materialTotals) {
    m.sharePct = Number(((m.totalCount / grandTotal) * 100).toFixed(1));
  }

  return {
    kpis: {
      totalIn,
      totalOut,
      totalRtn,
      grandTotal,
      netFlow: totalIn + totalRtn - totalOut,
      inPct: Number(((totalIn / grandTotal) * 100).toFixed(1)),
      outPct: Number(((totalOut / grandTotal) * 100).toFixed(1)),
      rtnPct: Number(((totalRtn / grandTotal) * 100).toFixed(1)),
      activeMaterials: materialCount,
      activeHours: 1,
      totalHourSlots: 24,
      peakHourOverall: { bucketKey: '2026-12-25 10:00', slotLabel: '10:00 – 11:00', count: grandTotal },
      peakHourIn: { bucketKey: '2026-12-25 10:00', slotLabel: '10:00 – 11:00', count: totalIn },
      peakHourOut: { bucketKey: '2026-12-25 10:00', slotLabel: '10:00 – 11:00', count: totalOut },
      peakHourRtn: totalRtn > 0 ? { bucketKey: '2026-12-25 10:00', slotLabel: '10:00 – 11:00', count: totalRtn } : null,
      topMaterial: {
        modelNumber: materialTotals[0].modelNumber,
        totalCount: materialTotals[0].totalCount,
        inCount: materialTotals[0].inCount,
        outCount: materialTotals[0].outCount,
        rtnCount: materialTotals[0].rtnCount,
        sharePct: materialTotals[0].sharePct,
      },
    },
    hourlyTotals: [
      {
        bucketKey: '2026-12-25 10:00',
        bucketDate: '2026-12-25',
        bucketHour: 10,
        bucketMinute: 0,
        slotLabel: '10:00 – 11:00',
        shiftLabel: '1st',
        inCount: totalIn,
        outCount: totalOut,
        rtnCount: totalRtn,
        totalCount: grandTotal,
        netFlow: totalIn + totalRtn - totalOut,
        activeMaterialsCount: materialCount,
        materials,
      },
    ],
    materialTotals,
    flatRows,
    meta: {
      hourMode: 'clock',
      groupMode: 'timeline',
      timeZone: 'Asia/Kolkata',
      shift: 'ALL',
    },
  };
}

test('buildHourlyExcelWorkbook mirrors page KPI cards, Material Matrix, and Hourly Pace Summary', () => {
  const report = makeSampleReport(4);
  const { workbook, fileName } = buildHourlyExcelWorkbook(report, {
    dateLabel: '2026-12-25',
    shiftLabel: 'All Shifts',
    familyFilter: 'ADAPTER',
  });

  assert.match(fileName, /^JBL_Kardex_Hourly_Kanban_Report_\d{8}_\d{4}\.xlsx$/);
  assert.deepEqual(workbook.SheetNames, ['Hourly Kanban Report']);
  const ws = workbook.Sheets['Hourly Kanban Report'];
  assert.equal(ws['A1'].v, 'JABIL KARDEX — HOURLY KANBAN REPORT');
  assert.match(String(ws['A2'].v), /Family: ADAPTER/);
  assert.equal(String(ws['A2'].v).includes('Timezone:'), false);
  assert.equal(String(ws['A2'].v).includes('Asia/Kolkata'), false);
  assert.match(String(ws['A4'].v), /^KANBAN IN/);
  assert.match(String(ws['C4'].v), /^KANBAN OUT/);
  assert.match(String(ws['F4'].v), /^KANBAN RTN/);
  assert.equal(ws['I4'].v, 'OVERALL TOTAL');
  assert.match(String(ws['A8'].v), /^MATERIAL-WISE HOURLY BREAKDOWN/);
  assert.equal(ws['A9'].v, 'MATERIAL');
  assert.equal(ws['B9'].v, 'FAMILY');
  assert.equal(ws['B11'].v, 'ADAPTER');
  assert.equal(ws['A15'].v, 'OVERALL HOURLY TOTAL');
  assert.equal(ws['A16'].v, 'AVG TIME / KANBAN');
  assert.match(String(ws['A18'].v), /^HOURLY PACE SUMMARY/);
  assert.equal(ws['A19'].v, 'HOUR SLOT');
  assert.equal(ws['K20'].v, 'UNITS / HR');
  assert.equal(ws['A22'].v, 'OVERALL / WEIGHTED AVG');
});

test('formatCycleDuration formats seconds, minutes, hours, and empty states cleanly', () => {
  assert.equal(formatCycleDuration(null), '—');
  assert.equal(formatCycleDuration(0), '—');
  assert.equal(formatCycleDuration(8.44), '8.4s');
  assert.equal(formatCycleDuration(45.2), '45s');
  assert.equal(formatCycleDuration(95), '1m 35s');
  assert.equal(formatCycleDuration(3600), '1h 00m');
});

test('multi-slot 24h day Excel export always includes all 24 pace rows even with 0 activity', () => {
  const base = makeSampleReport(2);
  const fullDayHours = Array.from({ length: 24 }, (_, h) => {
    const start = String(h).padStart(2, '0');
    const end = String((h + 1) % 24).padStart(2, '0');
    const key = `2026-12-25 ${start}:00`;
    const active = h === 10;
    return {
      bucketKey: key,
      bucketDate: '2026-12-25',
      bucketHour: h,
      bucketMinute: 0,
      slotLabel: `${start}:00 – ${end}:00`,
      shiftLabel: h >= 6 && h < 14 ? '1st' : (h >= 14 && h < 22 ? '2nd' : '3rd'),
      inCount: active ? base.kpis.totalIn : 0,
      outCount: active ? base.kpis.totalOut : 0,
      rtnCount: active ? base.kpis.totalRtn : 0,
      totalCount: active ? base.kpis.grandTotal : 0,
      netFlow: active ? base.kpis.netFlow : 0,
      activeMaterialsCount: active ? 2 : 0,
      avgTimeInSec: active ? 360 : null,
      avgTimeOutSec: active ? 600 : null,
      avgTimeRtnSec: null,
      avgTimeOverallSec: active ? 225 : null,
      materials: active ? base.hourlyTotals[0].materials : [],
    };
  });
  const fullDayReport = { ...base, hourlyTotals: fullDayHours };

  const { workbook } = buildHourlyExcelWorkbook(fullDayReport, {
    dateLabel: '2026-12-25',
    shiftLabel: 'All Shifts',
  });
  const ws = workbook.Sheets['Hourly Kanban Report'];
  assert.match(String(ws['A16'].v), /^HOURLY PACE SUMMARY.*24 Slot/);
  assert.equal(ws['A43'].v, 'OVERALL / WEIGHTED AVG');
  assert.equal(ws['B43'].v, '24 Hr(s)');
});

test('serialized hourly XLSX emits valid OOXML column-freeze pane and zero custom numFmt bloat', () => {
  const report = makeSampleReport(2);
  const { workbook } = buildHourlyExcelWorkbook(report, {
    dateLabel: '2026-12-25',
    shiftLabel: 'All Shifts',
  });
  const xlsxBuf = XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' });
  const zipFiles = readZipEntries(Buffer.from(xlsxBuf));
  const sheetXml = zipFiles['xl/worksheets/sheet1.xml'];
  const stylesXml = zipFiles['xl/styles.xml'];

  assert.ok(sheetXml.includes('<pane xSplit="2" topLeftCell="C1" activePane="topRight" state="frozen"/>'));
  assert.equal(sheetXml.includes('ySplit="1" topLeftCell="C1"'), false);
  assert.ok(stylesXml.includes('<numFmts count="0"/>'));

  // Ensure standard row-freeze sheets (e.g. Inventory export) continue emitting valid ySplit panes
  const wbRow = XLSX.utils.book_new();
  const wsRow = XLSX.utils.json_to_sheet([{ A: 1 }]);
  wsRow['!freeze'] = { ySplit: 1, topLeftCell: 'A2' };
  XLSX.utils.book_append_sheet(wbRow, wsRow, 'RowFreeze');
  const rowBuf = XLSX.write(wbRow, { type: 'buffer', bookType: 'xlsx' });
  const rowZip = readZipEntries(Buffer.from(rowBuf));
  assert.ok(rowZip['xl/worksheets/sheet1.xml'].includes('<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>'));
});
