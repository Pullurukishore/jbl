import XLSX from 'xlsx-js-style';
import type { HourlyKanbanSummaryResponse } from '../types/report';
import { formatCycleDuration } from './cycleDuration.mjs';

export interface HourlyExportContext {
  dateLabel: string;
  shiftLabel: string;
  searchFilter?: string;
  processFilter?: string;
  familyFilter?: string;
  operatorFilter?: string;
  binFilter?: string;
}

type CellStyle = Record<string, unknown>;

function formatNowStamp(): { display: string; fileTag: string } {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const display = `${pad(now.getDate())}-${pad(now.getMonth() + 1)}-${now.getFullYear()} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
  const fileTag = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}`;
  return { display, fileTag };
}

function makeBorder(
  top = 'E2E8F0',
  bottom = 'E2E8F0',
  left = 'E2E8F0',
  right = 'E2E8F0',
  bottomStyle = 'thin',
  rightStyle = 'thin'
) {
  return {
    top: { style: 'thin', color: { rgb: top } },
    bottom: { style: bottomStyle, color: { rgb: bottom } },
    left: { style: 'thin', color: { rgb: left } },
    right: { style: rightStyle, color: { rgb: right } },
  };
}

function writeCell(
  ws: XLSX.WorkSheet,
  r: number,
  c: number,
  value: string | number,
  style: CellStyle
) {
  const ref = XLSX.utils.encode_cell({ r, c });
  ws[ref] = {
    v: value,
    t: typeof value === 'number' ? 'n' : 's',
    s: style,
  };
}

function writeMergedBlock(
  ws: XLSX.WorkSheet,
  rStart: number,
  cStart: number,
  rEnd: number,
  cEnd: number,
  value: string | number,
  style: CellStyle
) {
  if (rStart !== rEnd || cStart !== cEnd) {
    ws['!merges'] = [
      ...(ws['!merges'] || []),
      { s: { r: rStart, c: cStart }, e: { r: rEnd, c: cEnd } },
    ];
  }
  for (let r = rStart; r <= rEnd; r++) {
    for (let c = cStart; c <= cEnd; c++) {
      writeCell(ws, r, c, r === rStart && c === cStart ? value : '', style);
    }
  }
}

function calcRateAvgSec(effSec: number, count: number): number | null {
  if (!count || count <= 0 || !effSec || effSec <= 0) return null;
  return Number((effSec / count).toFixed(1));
}

export function buildHourlyExcelWorkbook(
  report: HourlyKanbanSummaryResponse,
  context: HourlyExportContext
): { workbook: XLSX.WorkBook; fileName: string } {
  const { display: generatedAt, fileTag } = formatNowStamp();
  const workbook = XLSX.utils.book_new();
  const ws: XLSX.WorkSheet = {};
  const kpis = report.kpis;

  const allHours = report.hourlyTotals || [];
  const activeHours = allHours.filter((h) => h.totalCount > 0);
  const tableHours = allHours.length <= 24
    ? allHours
    : (activeHours.length > 0 ? activeHours.slice(0, 48) : allHours.slice(0, 24));

  const hasMultiDateActive = tableHours.length > 1 &&
    Boolean(tableHours[0]?.bucketDate && tableHours.some((h) => h.bucketDate && h.bucketDate !== tableHours[0]?.bucketDate));

  const paceRows = allHours;

  // Material matrix has 1 (Material) + 1 (Family) + tableHours * 3 (IN/OUT/RTN) + 4 (IN/OUT/RTN/Total) columns.
  // Hourly Pace Summary below has 11 columns (A..K). Ensure sheet width accommodates both cleanly.
  const matrixTotalCols = 2 + tableHours.length * 3 + 4;
  const totalCols = Math.max(11, matrixTotalCols);
  const lastColIdx = totalCols - 1;

  const fallbackTotalSec = kpis.totalSlotSeconds ?? (
    paceRows.reduce((sum, h) => sum + (h.elapsedDurationSeconds ?? h.slotDurationSeconds ?? 3600), 0) ||
    Math.max(1, paceRows.length) * 3600
  );
  const evaluatedHrs = kpis.evaluatedHours ?? Number((fallbackTotalSec / 3600).toFixed(1));
  const fallbackRate = fallbackTotalSec > 0 ? Number(((kpis.grandTotal * 3600) / fallbackTotalSec).toFixed(1)) : 0;
  const avgRate = kpis.ratePerHourOverall ?? fallbackRate;
  const kpiAvgIn = kpis.avgTimeInSec ?? calcRateAvgSec(fallbackTotalSec, kpis.totalIn);
  const kpiAvgOut = kpis.avgTimeOutSec ?? calcRateAvgSec(fallbackTotalSec, kpis.totalOut);
  const kpiAvgRtn = kpis.avgTimeRtnSec ?? calcRateAvgSec(fallbackTotalSec, kpis.totalRtn);
  const kpiAvgOverall = kpis.avgTimeOverallSec ?? calcRateAvgSec(fallbackTotalSec, kpis.grandTotal);

  const filterParts = [
    context.searchFilter ? `Search: ${context.searchFilter}` : null,
    context.processFilter && context.processFilter !== 'ALL' ? `Flow: ${context.processFilter}` : null,
    context.familyFilter
      ? `Family: ${context.familyFilter === '__UNASSIGNED__' ? 'No Family' : context.familyFilter}`
      : null,
    context.operatorFilter ? `Operator: ${context.operatorFilter}` : null,
    context.binFilter ? `Bin: ${context.binFilter}` : null,
  ].filter(Boolean);
  const filterSuffix = filterParts.length > 0 ? `  |  ${filterParts.join(' · ')}` : '';
  const subtitle = `${context.dateLabel}  ·  ${context.shiftLabel}${filterSuffix}  |  Generated: ${generatedAt}`;

  // ── 1. TOP BANNER (Rows 0..1) ────────────────────────────────────────────
  writeMergedBlock(ws, 0, 0, 0, lastColIdx, 'JABIL KARDEX — HOURLY KANBAN REPORT', {
    fill: { fgColor: { rgb: '0F172A' } },
    font: { name: 'Calibri', sz: 14, bold: true, color: { rgb: 'FFFFFF' } },
    alignment: { horizontal: 'left', vertical: 'center', indent: 1 },
  });
  writeMergedBlock(ws, 1, 0, 1, lastColIdx, subtitle, {
    fill: { fgColor: { rgb: '1E3A8A' } },
    font: { name: 'Calibri', sz: 10, bold: false, color: { rgb: 'DBEAFE' } },
    alignment: { horizontal: 'left', vertical: 'center', indent: 1 },
  });

  // ── 2. 4 KPI CARDS STRIP (Rows 3..5, matching page KPI cards) ─────────────
  // Cards span A..K (0..10): IN (0..1), OUT (2..4), RTN (5..7), Overall (8..10)
  const kpiCards: Array<{
    cStart: number;
    cEnd: number;
    label: string;
    value: number;
    sub: string;
    bg: string;
    hdrBg: string;
    accent: string;
  }> = [
    {
      cStart: 0,
      cEnd: 1,
      label: `KANBAN IN  (${kpis.inPct ?? 0}%)`,
      value: kpis.totalIn,
      sub: `${kpis.inPct ?? 0}% of total`,
      bg: 'EFF6FF',
      hdrBg: 'DBEAFE',
      accent: '1D4ED8',
    },
    {
      cStart: 2,
      cEnd: 4,
      label: `KANBAN OUT  (${kpis.outPct ?? 0}%)`,
      value: kpis.totalOut,
      sub: `${kpis.outPct ?? 0}% of total`,
      bg: 'FFF7ED',
      hdrBg: 'FFEDD5',
      accent: 'C2410C',
    },
    {
      cStart: 5,
      cEnd: 7,
      label: `KANBAN RTN  (${kpis.rtnPct ?? 0}%)`,
      value: kpis.totalRtn,
      sub: `${kpis.rtnPct ?? 0}% of total`,
      bg: 'FAF5FF',
      hdrBg: 'F3E8FF',
      accent: '7E22CE',
    },
    {
      cStart: 8,
      cEnd: 10,
      label: 'OVERALL TOTAL',
      value: kpis.grandTotal,
      sub: `${kpis.activeMaterials} Material(s)`,
      bg: 'F8FAFC',
      hdrBg: 'E2E8F0',
      accent: '0F172A',
    },
  ];

  kpiCards.forEach((card) => {
    writeMergedBlock(ws, 3, card.cStart, 3, card.cEnd, card.label, {
      fill: { fgColor: { rgb: card.hdrBg } },
      font: { name: 'Calibri', sz: 9.5, bold: true, color: { rgb: '334155' } },
      alignment: { horizontal: 'center', vertical: 'center' },
      border: makeBorder('CBD5E1', 'E2E8F0', 'CBD5E1', 'CBD5E1'),
    });
    writeMergedBlock(ws, 4, card.cStart, 4, card.cEnd, card.value, {
      fill: { fgColor: { rgb: card.bg } },
      font: { name: 'Calibri', sz: 15, bold: true, color: { rgb: card.label.startsWith('OVERALL') ? '0F172A' : card.accent } },
      alignment: { horizontal: 'center', vertical: 'center' },
      border: makeBorder('E2E8F0', 'E2E8F0', 'CBD5E1', 'CBD5E1'),
    });
    writeMergedBlock(ws, 5, card.cStart, 5, card.cEnd, card.sub, {
      fill: { fgColor: { rgb: card.bg } },
      font: { name: 'Calibri', sz: 9, bold: true, color: { rgb: card.label.startsWith('OVERALL') ? card.accent : '475569' } },
      alignment: { horizontal: 'center', vertical: 'center' },
      border: makeBorder('E2E8F0', 'CBD5E1', 'CBD5E1', 'CBD5E1', 'medium', 'thin'),
    });
  });

  // ── 3. MATERIAL-WISE HOURLY BREAKDOWN (Mirrors Top Table on Page) ─────────
  const matrixBannerRow = 7;
  writeMergedBlock(
    ws,
    matrixBannerRow,
    0,
    matrixBannerRow,
    lastColIdx,
    `MATERIAL-WISE HOURLY BREAKDOWN (${tableHours.length} Hour Slot(s) · ${report.materialTotals.length} Material(s))`,
    {
      fill: { fgColor: { rgb: '1E3A8A' } },
      font: { name: 'Calibri', sz: 10.5, bold: true, color: { rgb: 'FFFFFF' } },
      alignment: { horizontal: 'left', vertical: 'center', indent: 1 },
    }
  );

  const hdrTopRow = matrixBannerRow + 1;
  const hdrSubRow = matrixBannerRow + 2;

  writeMergedBlock(ws, hdrTopRow, 0, hdrSubRow, 0, 'MATERIAL', {
    fill: { fgColor: { rgb: '0F172A' } },
    font: { name: 'Calibri', sz: 10, bold: true, color: { rgb: 'FFFFFF' } },
    alignment: { horizontal: 'left', vertical: 'center', indent: 1 },
    border: makeBorder('334155', '0F172A', '334155', '475569', 'medium', 'thin'),
  });
  writeMergedBlock(ws, hdrTopRow, 1, hdrSubRow, 1, 'FAMILY', {
    fill: { fgColor: { rgb: '0F172A' } },
    font: { name: 'Calibri', sz: 10, bold: true, color: { rgb: 'FFFFFF' } },
    alignment: { horizontal: 'left', vertical: 'center', indent: 1 },
    border: makeBorder('334155', '0F172A', '475569', '94A3B8', 'medium', 'medium'),
  });

  tableHours.forEach((hour, hIdx) => {
    const cStart = 2 + hIdx * 3;
    const cEnd = cStart + 2;
    const hdrBg = hIdx % 2 === 1 ? '1E293B' : '334155';
    const subBg = hIdx % 2 === 1 ? 'F1F5F9' : 'F8FAFC';
    const slotPrefix = hasMultiDateActive && hour.bucketDate ? `${hour.bucketDate.slice(5)} · ` : '';
    const slotTitle = `${slotPrefix}${hour.slotLabel} (${hour.totalCount}) · Shift ${hour.shiftLabel}`;

    writeMergedBlock(ws, hdrTopRow, cStart, hdrTopRow, cEnd, slotTitle, {
      fill: { fgColor: { rgb: hdrBg } },
      font: { name: 'Calibri', sz: 9, bold: true, color: { rgb: hour.totalCount > 0 ? 'FFFFFF' : '94A3B8' } },
      alignment: { horizontal: 'center', vertical: 'center' },
      border: makeBorder('475569', 'CBD5E1', '475569', '94A3B8', 'thin', 'medium'),
    });

    const subDefs: Array<[string, string, boolean]> = [
      ['IN', '1D4ED8', false],
      ['OUT', 'C2410C', false],
      ['RTN', '7E22CE', true],
    ];
    subDefs.forEach(([lbl, fg, isEnd], off) => {
      writeCell(ws, hdrSubRow, cStart + off, lbl, {
        fill: { fgColor: { rgb: subBg } },
        font: { name: 'Calibri', sz: 9.5, bold: true, color: { rgb: fg } },
        alignment: { horizontal: 'center', vertical: 'center' },
        border: makeBorder('CBD5E1', '0F172A', 'E2E8F0', isEnd ? '94A3B8' : 'E2E8F0', 'medium', isEnd ? 'medium' : 'thin'),
      });
    });
  });

  const totColStart = 2 + tableHours.length * 3;
  writeMergedBlock(ws, hdrTopRow, totColStart, hdrTopRow, totColStart + 3, 'OVERALL TOTAL', {
    fill: { fgColor: { rgb: '0F172A' } },
    font: { name: 'Calibri', sz: 10, bold: true, color: { rgb: 'FFFFFF' } },
    alignment: { horizontal: 'center', vertical: 'center' },
    border: makeBorder('334155', 'CBD5E1', '94A3B8', '0F172A', 'thin', 'thin'),
  });
  const totSubDefs: Array<[string, string]> = [
    ['IN', '1D4ED8'],
    ['OUT', 'C2410C'],
    ['RTN', '7E22CE'],
    ['TOTAL', '0F172A'],
  ];
  totSubDefs.forEach(([lbl, fg], off) => {
    writeCell(ws, hdrSubRow, totColStart + off, lbl, {
      fill: { fgColor: { rgb: 'E2E8F0' } },
      font: { name: 'Calibri', sz: 9.5, bold: true, color: { rgb: fg } },
      alignment: { horizontal: 'center', vertical: 'center' },
      border: makeBorder('CBD5E1', '0F172A', 'CBD5E1', 'CBD5E1', 'medium', 'thin'),
    });
  });

  const dataStartRow = hdrSubRow + 1;
  const matList = report.materialTotals || [];

  const writeNumericCell = (
    r: number,
    c: number,
    val: number,
    activeFg: string,
    activeBg: string | null,
    baseBg: string,
    isGroupEnd: boolean,
    boldTotal = false
  ) => {
    const active = val > 0;
    writeCell(
      ws,
      r,
      c,
      val,
      {
        fill: { fgColor: { rgb: active && activeBg ? activeBg : baseBg } },
        font: {
          name: 'Calibri',
          sz: 10,
          bold: active || boldTotal,
          color: { rgb: active || boldTotal ? activeFg : 'CBD5E1' },
        },
        alignment: { horizontal: 'center', vertical: 'center' },
        border: makeBorder('E2E8F0', 'E2E8F0', 'F1F5F9', isGroupEnd ? 'CBD5E1' : 'F1F5F9', 'thin', isGroupEnd ? 'medium' : 'thin'),
      }
    );
  };

  if (matList.length === 0) {
    writeMergedBlock(ws, dataStartRow, 0, dataStartRow, matrixTotalCols - 1, 'No material-wise hourly movements in selected period.', {
      fill: { fgColor: { rgb: 'FFFFFF' } },
      font: { name: 'Calibri', sz: 10, italic: true, color: { rgb: '64748B' } },
      alignment: { horizontal: 'center', vertical: 'center' },
      border: makeBorder(),
    });
  } else {
    matList.forEach((mat, mIdx) => {
      const r = dataStartRow + mIdx;
      const rowBg = mIdx % 2 === 0 ? 'FFFFFF' : 'FAFBFD';

      writeCell(ws, r, 0, mat.modelNumber, {
        fill: { fgColor: { rgb: rowBg } },
        font: { name: 'Calibri', sz: 10, bold: true, color: { rgb: '1E40AF' } },
        alignment: { horizontal: 'left', vertical: 'center' },
        border: makeBorder('E2E8F0', 'E2E8F0', 'E2E8F0', 'E2E8F0', 'thin', 'thin'),
      });
      writeCell(ws, r, 1, mat.familyText || '—', {
        fill: { fgColor: { rgb: mat.familyText ? 'F0FDF4' : rowBg } },
        font: {
          name: 'Calibri',
          sz: 9.5,
          bold: Boolean(mat.familyText),
          color: { rgb: mat.familyText ? '15803D' : '94A3B8' },
        },
        alignment: { horizontal: 'left', vertical: 'center' },
        border: makeBorder('E2E8F0', 'E2E8F0', 'E2E8F0', '94A3B8', 'thin', 'medium'),
      });

      tableHours.forEach((hour, hIdx) => {
        const cStart = 2 + hIdx * 3;
        const cell = mat.byHour?.[hour.bucketKey];
        const colBg = hIdx % 2 === 1 ? 'F8FAFC' : rowBg;

        writeNumericCell(r, cStart, cell?.inCount ?? 0, '1D4ED8', 'EFF6FF', colBg, false);
        writeNumericCell(r, cStart + 1, cell?.outCount ?? 0, 'C2410C', 'FFF7ED', colBg, false);
        writeNumericCell(r, cStart + 2, cell?.rtnCount ?? 0, '7E22CE', 'FAF5FF', colBg, true);
      });

      writeNumericCell(r, totColStart, mat.inCount, '1D4ED8', 'EFF6FF', 'F8FAFC', false);
      writeNumericCell(r, totColStart + 1, mat.outCount, 'C2410C', 'FFF7ED', 'F8FAFC', false);
      writeNumericCell(r, totColStart + 2, mat.rtnCount, '7E22CE', 'FAF5FF', 'F8FAFC', false);
      writeNumericCell(r, totColStart + 3, mat.totalCount, '0F172A', null, 'F1F5F9', false, true);
    });
  }

  // Matrix Footer Row 1: OVERALL HOURLY TOTAL
  const footRow = dataStartRow + Math.max(1, matList.length);
  const footStyleBase: CellStyle = {
    fill: { fgColor: { rgb: 'F1F5F9' } },
    font: { name: 'Calibri', sz: 10, bold: true, color: { rgb: '0F172A' } },
    alignment: { horizontal: 'center', vertical: 'center' },
    border: makeBorder('94A3B8', 'CBD5E1', 'E2E8F0', 'E2E8F0', 'thin', 'thin'),
  };

  writeCell(ws, footRow, 0, 'OVERALL HOURLY TOTAL', {
    ...footStyleBase,
    alignment: { horizontal: 'left', vertical: 'center' },
    border: makeBorder('94A3B8', 'CBD5E1', 'E2E8F0', 'E2E8F0', 'thin', 'thin'),
  });
  writeCell(ws, footRow, 1, '', {
    ...footStyleBase,
    border: makeBorder('94A3B8', 'CBD5E1', 'E2E8F0', '94A3B8', 'thin', 'medium'),
  });

  tableHours.forEach((hour, hIdx) => {
    const cStart = 2 + hIdx * 3;
    writeCell(ws, footRow, cStart, hour.inCount, {
      ...footStyleBase,
      font: { name: 'Calibri', sz: 10, bold: true, color: { rgb: hour.inCount > 0 ? '1D4ED8' : '94A3B8' } },
    });
    writeCell(ws, footRow, cStart + 1, hour.outCount, {
      ...footStyleBase,
      font: { name: 'Calibri', sz: 10, bold: true, color: { rgb: hour.outCount > 0 ? 'C2410C' : '94A3B8' } },
    });
    writeCell(ws, footRow, cStart + 2, hour.rtnCount, {
      ...footStyleBase,
      font: { name: 'Calibri', sz: 10, bold: true, color: { rgb: hour.rtnCount > 0 ? '7E22CE' : '94A3B8' } },
      border: makeBorder('94A3B8', 'CBD5E1', 'E2E8F0', '94A3B8', 'thin', 'medium'),
    });
  });

  writeCell(ws, footRow, totColStart, kpis.totalIn, {
    ...footStyleBase,
    font: { name: 'Calibri', sz: 10, bold: true, color: { rgb: '1D4ED8' } },
  });
  writeCell(ws, footRow, totColStart + 1, kpis.totalOut, {
    ...footStyleBase,
    font: { name: 'Calibri', sz: 10, bold: true, color: { rgb: 'C2410C' } },
  });
  writeCell(ws, footRow, totColStart + 2, kpis.totalRtn, {
    ...footStyleBase,
    font: { name: 'Calibri', sz: 10, bold: true, color: { rgb: '7E22CE' } },
  });
  writeCell(ws, footRow, totColStart + 3, kpis.grandTotal, footStyleBase);

  // Matrix Footer Row 2: AVG TIME / KANBAN
  const avgFootRow = footRow + 1;
  const avgFootBase: CellStyle = {
    fill: { fgColor: { rgb: 'F8FAFC' } },
    font: { name: 'Calibri', sz: 9.5, bold: true, color: { rgb: '334155' } },
    alignment: { horizontal: 'center', vertical: 'center' },
    border: makeBorder('CBD5E1', '0F172A', 'E2E8F0', 'E2E8F0', 'medium', 'thin'),
  };
  writeCell(ws, avgFootRow, 0, 'AVG TIME / KANBAN', {
    ...avgFootBase,
    alignment: { horizontal: 'left', vertical: 'center' },
    border: makeBorder('CBD5E1', '0F172A', 'E2E8F0', 'E2E8F0', 'medium', 'thin'),
  });
  writeCell(ws, avgFootRow, 1, '', {
    ...avgFootBase,
    border: makeBorder('CBD5E1', '0F172A', 'E2E8F0', '94A3B8', 'medium', 'medium'),
  });

  tableHours.forEach((hour, hIdx) => {
    const cStart = 2 + hIdx * 3;
    const slotSec = hour.slotDurationSeconds && hour.slotDurationSeconds > 0 ? hour.slotDurationSeconds : 3600;
    const inAvg = hour.avgTimeInSec ?? calcRateAvgSec(slotSec, hour.inCount);
    const outAvg = hour.avgTimeOutSec ?? calcRateAvgSec(slotSec, hour.outCount);
    const rtnAvg = hour.avgTimeRtnSec ?? calcRateAvgSec(slotSec, hour.rtnCount);
    writeCell(ws, avgFootRow, cStart, formatCycleDuration(inAvg), {
      ...avgFootBase,
      font: { name: 'Calibri', sz: 9.5, bold: hour.inCount > 0, color: { rgb: hour.inCount > 0 ? '1D4ED8' : '94A3B8' } },
    });
    writeCell(ws, avgFootRow, cStart + 1, formatCycleDuration(outAvg), {
      ...avgFootBase,
      font: { name: 'Calibri', sz: 9.5, bold: hour.outCount > 0, color: { rgb: hour.outCount > 0 ? 'C2410C' : '94A3B8' } },
    });
    writeCell(ws, avgFootRow, cStart + 2, formatCycleDuration(rtnAvg), {
      ...avgFootBase,
      font: { name: 'Calibri', sz: 9.5, bold: hour.rtnCount > 0, color: { rgb: hour.rtnCount > 0 ? '7E22CE' : '94A3B8' } },
      border: makeBorder('CBD5E1', '0F172A', 'E2E8F0', '94A3B8', 'medium', 'medium'),
    });
  });

  writeCell(ws, avgFootRow, totColStart, formatCycleDuration(kpiAvgIn), {
    ...avgFootBase,
    font: { name: 'Calibri', sz: 9.5, bold: kpis.totalIn > 0, color: { rgb: kpis.totalIn > 0 ? '1D4ED8' : '94A3B8' } },
  });
  writeCell(ws, avgFootRow, totColStart + 1, formatCycleDuration(kpiAvgOut), {
    ...avgFootBase,
    font: { name: 'Calibri', sz: 9.5, bold: kpis.totalOut > 0, color: { rgb: kpis.totalOut > 0 ? 'C2410C' : '94A3B8' } },
  });
  writeCell(ws, avgFootRow, totColStart + 2, formatCycleDuration(kpiAvgRtn), {
    ...avgFootBase,
    font: { name: 'Calibri', sz: 9.5, bold: kpis.totalRtn > 0, color: { rgb: kpis.totalRtn > 0 ? '7E22CE' : '94A3B8' } },
  });
  writeCell(ws, avgFootRow, totColStart + 3, formatCycleDuration(kpiAvgOverall), {
    ...avgFootBase,
    font: { name: 'Calibri', sz: 9.5, bold: true, color: { rgb: '0F172A' } },
  });

  // ── 4. HOURLY PACE SUMMARY (Directly Below Matrix, Mirrors Page Bottom Card) ──
  const paceBannerRow = avgFootRow + 2;
  writeMergedBlock(
    ws,
    paceBannerRow,
    0,
    paceBannerRow,
    10,
    `HOURLY PACE SUMMARY (AVG TIME PER KANBAN) · ${paceRows.length} Slot(s)`,
    {
      fill: { fgColor: { rgb: '1E3A8A' } },
      font: { name: 'Calibri', sz: 10.5, bold: true, color: { rgb: 'FFFFFF' } },
      alignment: { horizontal: 'left', vertical: 'center', indent: 1 },
    }
  );

  const paceHdrTop = paceBannerRow + 1;
  const paceHdrSub = paceBannerRow + 2;

  writeMergedBlock(ws, paceHdrTop, 0, paceHdrSub, 0, 'HOUR SLOT', {
    fill: { fgColor: { rgb: '0F172A' } },
    font: { name: 'Calibri', sz: 10, bold: true, color: { rgb: 'FFFFFF' } },
    alignment: { horizontal: 'left', vertical: 'center', indent: 1 },
    border: makeBorder('334155', '0F172A', '334155', '94A3B8', 'medium', 'medium'),
  });
  writeMergedBlock(ws, paceHdrTop, 1, paceHdrSub, 1, 'SHIFT', {
    fill: { fgColor: { rgb: '0F172A' } },
    font: { name: 'Calibri', sz: 10, bold: true, color: { rgb: 'FFFFFF' } },
    alignment: { horizontal: 'center', vertical: 'center' },
    border: makeBorder('334155', '0F172A', '94A3B8', '94A3B8', 'medium', 'medium'),
  });

  const paceGroups: Array<[number, number, string, string, string]> = [
    [2, 3, 'KANBAN IN', '1E3A8A', '1D4ED8'],
    [4, 5, 'KANBAN OUT', '9A3412', 'C2410C'],
    [6, 7, 'KANBAN RTN', '6B21A8', '7E22CE'],
  ];
  paceGroups.forEach(([cs, ce, title, topBg, subFg]) => {
    writeMergedBlock(ws, paceHdrTop, cs, paceHdrTop, ce, title, {
      fill: { fgColor: { rgb: topBg } },
      font: { name: 'Calibri', sz: 9.5, bold: true, color: { rgb: 'FFFFFF' } },
      alignment: { horizontal: 'center', vertical: 'center' },
      border: makeBorder('334155', 'CBD5E1', '94A3B8', '94A3B8', 'thin', 'medium'),
    });
    writeCell(ws, paceHdrSub, cs, 'DONE', {
      fill: { fgColor: { rgb: 'F8FAFC' } },
      font: { name: 'Calibri', sz: 9.5, bold: true, color: { rgb: subFg } },
      alignment: { horizontal: 'center', vertical: 'center' },
      border: makeBorder('CBD5E1', '0F172A', 'E2E8F0', 'E2E8F0', 'medium', 'thin'),
    });
    writeCell(ws, paceHdrSub, ce, 'AVG / UNIT', {
      fill: { fgColor: { rgb: 'F8FAFC' } },
      font: { name: 'Calibri', sz: 9.5, bold: true, color: { rgb: subFg } },
      alignment: { horizontal: 'center', vertical: 'center' },
      border: makeBorder('CBD5E1', '0F172A', 'E2E8F0', '94A3B8', 'medium', 'medium'),
    });
  });

  writeMergedBlock(ws, paceHdrTop, 8, paceHdrTop, 10, 'OVERALL HOUR PACE', {
    fill: { fgColor: { rgb: '0F172A' } },
    font: { name: 'Calibri', sz: 9.5, bold: true, color: { rgb: 'FFFFFF' } },
    alignment: { horizontal: 'center', vertical: 'center' },
    border: makeBorder('334155', 'CBD5E1', '94A3B8', '0F172A', 'thin', 'thin'),
  });
  ['TOTAL', 'AVG / UNIT', 'UNITS / HR'].forEach((lbl, off) => {
    writeCell(ws, paceHdrSub, 8 + off, lbl, {
      fill: { fgColor: { rgb: 'E2E8F0' } },
      font: { name: 'Calibri', sz: 9.5, bold: true, color: { rgb: off === 2 ? '475569' : '0F172A' } },
      alignment: { horizontal: 'center', vertical: 'center' },
      border: makeBorder('CBD5E1', '0F172A', 'CBD5E1', 'CBD5E1', 'medium', 'thin'),
    });
  });

  const paceDataStart = paceHdrSub + 1;
  if (paceRows.length === 0) {
    writeMergedBlock(ws, paceDataStart, 0, paceDataStart, 10, 'No hourly pace data available.', {
      fill: { fgColor: { rgb: 'FFFFFF' } },
      font: { name: 'Calibri', sz: 10, italic: true, color: { rgb: '64748B' } },
      alignment: { horizontal: 'center', vertical: 'center' },
      border: makeBorder(),
    });
  } else {
    paceRows.forEach((hour, idx) => {
      const r = paceDataStart + idx;
      const bg = idx % 2 === 0 ? 'FFFFFF' : 'FAFBFD';
      const slotPrefix = hasMultiDateActive && hour.bucketDate ? `${hour.bucketDate.slice(5)} · ` : '';
      const slotLabel = `${slotPrefix}${hour.slotLabel}${hour.isLiveHour ? ' (LIVE)' : ''}`;
      const slotSec = hour.slotDurationSeconds && hour.slotDurationSeconds > 0 ? hour.slotDurationSeconds : 3600;
      const inAvg = hour.avgTimeInSec ?? calcRateAvgSec(slotSec, hour.inCount);
      const outAvg = hour.avgTimeOutSec ?? calcRateAvgSec(slotSec, hour.outCount);
      const rtnAvg = hour.avgTimeRtnSec ?? calcRateAvgSec(slotSec, hour.rtnCount);
      const totAvg = hour.avgTimeOverallSec ?? calcRateAvgSec(slotSec, hour.totalCount);
      const rateHr = hour.totalCount > 0 ? Number(((hour.totalCount * 3600) / slotSec).toFixed(1)) : 0;

      writeCell(ws, r, 0, slotLabel, {
        fill: { fgColor: { rgb: bg } },
        font: { name: 'Calibri', sz: 10, bold: true, color: { rgb: hour.totalCount > 0 ? '0F172A' : '94A3B8' } },
        alignment: { horizontal: 'left', vertical: 'center' },
        border: makeBorder('E2E8F0', 'E2E8F0', 'E2E8F0', '94A3B8', 'thin', 'medium'),
      });
      writeCell(ws, r, 1, hour.shiftLabel, {
        fill: { fgColor: { rgb: bg } },
        font: { name: 'Calibri', sz: 9.5, color: { rgb: '64748B' } },
        alignment: { horizontal: 'center', vertical: 'center' },
        border: makeBorder('E2E8F0', 'E2E8F0', 'E2E8F0', '94A3B8', 'thin', 'medium'),
      });

      const writePacePair = (cDone: number, count: number, avgVal: number | null, fg: string) => {
        writeCell(
          ws,
          r,
          cDone,
          count,
          {
            fill: { fgColor: { rgb: bg } },
            font: { name: 'Calibri', sz: 10, bold: count > 0, color: { rgb: count > 0 ? fg : 'CBD5E1' } },
            alignment: { horizontal: 'center', vertical: 'center' },
            border: makeBorder('E2E8F0', 'E2E8F0', 'F1F5F9', 'F1F5F9'),
          }
        );
        writeCell(ws, r, cDone + 1, formatCycleDuration(avgVal), {
          fill: { fgColor: { rgb: bg } },
          font: { name: 'Calibri', sz: 10, bold: count > 0, color: { rgb: count > 0 ? fg : 'CBD5E1' } },
          alignment: { horizontal: 'center', vertical: 'center' },
          border: makeBorder('E2E8F0', 'E2E8F0', 'F1F5F9', 'CBD5E1', 'thin', 'medium'),
        });
      };

      writePacePair(2, hour.inCount, inAvg, '1D4ED8');
      writePacePair(4, hour.outCount, outAvg, 'C2410C');
      writePacePair(6, hour.rtnCount, rtnAvg, '7E22CE');

      writeCell(
        ws,
        r,
        8,
        hour.totalCount,
        {
          fill: { fgColor: { rgb: 'F8FAFC' } },
          font: { name: 'Calibri', sz: 10, bold: hour.totalCount > 0, color: { rgb: hour.totalCount > 0 ? '0F172A' : 'CBD5E1' } },
          alignment: { horizontal: 'center', vertical: 'center' },
          border: makeBorder(),
        }
      );
      writeCell(ws, r, 9, formatCycleDuration(totAvg), {
        fill: { fgColor: { rgb: 'F8FAFC' } },
        font: { name: 'Calibri', sz: 10, bold: hour.totalCount > 0, color: { rgb: hour.totalCount > 0 ? '0F172A' : 'CBD5E1' } },
        alignment: { horizontal: 'center', vertical: 'center' },
        border: makeBorder(),
      });
      writeCell(ws, r, 10, rateHr > 0 ? `${rateHr} units/hr` : '—', {
        fill: { fgColor: { rgb: 'F8FAFC' } },
        font: { name: 'Calibri', sz: 9.5, bold: rateHr > 0, color: { rgb: rateHr > 0 ? '334155' : 'CBD5E1' } },
        alignment: { horizontal: 'center', vertical: 'center' },
        border: makeBorder(),
      });
    });
  }

  const paceFootRow = paceDataStart + Math.max(1, paceRows.length);
  const paceFootBase: CellStyle = {
    fill: { fgColor: { rgb: 'F1F5F9' } },
    font: { name: 'Calibri', sz: 10, bold: true, color: { rgb: '0F172A' } },
    alignment: { horizontal: 'center', vertical: 'center' },
    border: makeBorder('94A3B8', '0F172A', 'E2E8F0', 'E2E8F0', 'medium', 'thin'),
  };
  writeCell(ws, paceFootRow, 0, 'OVERALL / WEIGHTED AVG', {
    ...paceFootBase,
    alignment: { horizontal: 'left', vertical: 'center' },
    border: makeBorder('94A3B8', '0F172A', 'E2E8F0', '94A3B8', 'medium', 'medium'),
  });
  writeCell(ws, paceFootRow, 1, `${evaluatedHrs} Hr(s)`, {
    ...paceFootBase,
    border: makeBorder('94A3B8', '0F172A', 'E2E8F0', '94A3B8', 'medium', 'medium'),
  });

  const paceFootPairs: Array<[number, number, number | null, string]> = [
    [2, kpis.totalIn, kpiAvgIn, '1D4ED8'],
    [4, kpis.totalOut, kpiAvgOut, 'C2410C'],
    [6, kpis.totalRtn, kpiAvgRtn, '7E22CE'],
  ];
  paceFootPairs.forEach(([cIdx, qty, avgVal, fg]) => {
    writeCell(ws, paceFootRow, cIdx, qty, {
      ...paceFootBase,
      font: { name: 'Calibri', sz: 10, bold: true, color: { rgb: qty > 0 ? fg : '94A3B8' } },
    });
    writeCell(ws, paceFootRow, cIdx + 1, formatCycleDuration(avgVal), {
      ...paceFootBase,
      font: { name: 'Calibri', sz: 10, bold: true, color: { rgb: qty > 0 ? fg : '94A3B8' } },
      border: makeBorder('94A3B8', '0F172A', 'E2E8F0', '94A3B8', 'medium', 'medium'),
    });
  });

  writeCell(ws, paceFootRow, 8, kpis.grandTotal, paceFootBase);
  writeCell(ws, paceFootRow, 9, formatCycleDuration(kpiAvgOverall), paceFootBase);
  writeCell(ws, paceFootRow, 10, avgRate > 0 ? `${avgRate} units/hr` : '—', paceFootBase);

  // ── SHEET LAYOUT & SIZING ────────────────────────────────────────────────
  const cols: Array<{ wch: number }> = [{ wch: 24 }, { wch: 16 }];
  for (let c = 2; c < totalCols; c++) {
    cols.push({ wch: c <= 10 ? 10 : 8.5 });
  }
  ws['!cols'] = cols;
  ws['!rows'] = [
    { hpt: 28 },
    { hpt: 20 },
    { hpt: 8 },
    { hpt: 20 },
    { hpt: 26 },
    { hpt: 18 },
    { hpt: 10 },
  ];
  ws['!freeze'] = { xSplit: 2, ySplit: 0, topLeftCell: 'C1' };
  ws['!views'] = [{ state: 'frozen', xSplit: 2, ySplit: 0, topLeftCell: 'C1', activePane: 'topRight' }];

  const endColLetter = XLSX.utils.encode_col(lastColIdx);
  ws['!ref'] = `A1:${endColLetter}${paceFootRow + 1}`;

  XLSX.utils.book_append_sheet(workbook, ws, 'Hourly Kanban Report');

  return {
    workbook,
    fileName: `JBL_Kardex_Hourly_Kanban_Report_${fileTag}.xlsx`,
  };
}

export function exportHourlyReportToExcel(
  report: HourlyKanbanSummaryResponse,
  context: HourlyExportContext
) {
  const { workbook, fileName } = buildHourlyExcelWorkbook(report, context);
  XLSX.writeFile(workbook, fileName);
}
