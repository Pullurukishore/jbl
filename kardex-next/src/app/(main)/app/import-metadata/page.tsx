'use client';

import React, { useState, useEffect, useRef, useCallback } from 'react';
import XLSX from 'xlsx-js-style';
import { useRouter } from 'next/navigation';
import { useAuth } from '@/context/AuthContext';
import { apiGet, apiPost } from '@/lib/api';
import { formatIndianDateTime } from '@/lib/date';
import {
  FileSpreadsheet,
  Upload,
  CheckCircle2,
  AlertTriangle,
  AlertCircle,
  Loader2,
  ShieldCheck,
  Database,
  Play,
  Eye,
  Download,
  RefreshCw,
  ArrowLeft,
} from 'lucide-react';

interface ParsedMetadataRow {
  serial_number: string;
  model_number: string | null;
  revision: string | null;
  batch_id: string | null;
  family_text: string | null;
}

interface ParsedFilePreview {
  fileName: string;
  sheetNames: string[];
  sheetName: string;
  totalRows: number;
  uniqueSerials: number;
  withRevision: number;
  withBatchId: number;
  withFamily: number;
  skippedNoMetadata: number;
  hasModelColumn: boolean;
  sampleRows: ParsedMetadataRow[];
  rows: ParsedMetadataRow[];
}

interface NotFoundSampleItem {
  serial_number: string;
  excel_model: string | null;
}

interface MismatchSampleItem {
  serial_number: string;
  excel_model: string | null;
  db_model: string | null;
}

interface ImportBatchResponse {
  dryRun: boolean;
  onlyFillEmpty: boolean;
  requireModelMatch: boolean;
  totalRowsReceived: number;
  uniqueSerials: number;
  rowsSkippedMissingSerial: number;
  rowsSkippedNoMetadata: number;
  matchedPutRows: number;
  matchedUniqueSerials: number;
  notFoundCount: number;
  modelMismatchRows: number;
  eligiblePutRows: number;
  eligibleUniqueSerials: number;
  updatedPutRows: number;
  alreadyPopulatedRows: number;
  revisionFilledCount: number;
  batchFilledCount: number;
  familyFilledCount: number;
  notFoundSample: NotFoundSampleItem[];
  mismatchSample: MismatchSampleItem[];
}

interface ImportSummaryResponse {
  totalPuts: number;
  missingMetadataRows: number;
  lastImport: {
    fileName: string;
    importedAt: string;
    importedBy: string;
    onlyFillEmpty: boolean;
    requireModelMatch: boolean;
    updatedPutRows: number;
    eligibleUniqueSerials: number;
    revisionFilledCount: number;
    batchFilledCount: number;
    familyFilledCount: number;
    notFoundCount: number;
    modelMismatchRows: number;
  } | null;
}

const BATCH_SIZE = 25000;

function normalizeHeader(value: unknown): string {
  return String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function cleanMetadataCell(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  const trimmed = String(value).trim();
  if (!trimmed || /^(n\/?a|none|null|-+|not\s+applicable)$/i.test(trimmed)) {
    return null;
  }
  return trimmed.slice(0, 255);
}

function findColumnIndex(normalizedHeaders: string[], candidates: string[]): number {
  for (const candidate of candidates) {
    const idx = normalizedHeaders.indexOf(candidate);
    if (idx !== -1) return idx;
  }
  return -1;
}

function parseSheetRows(
  workbook: XLSX.WorkBook,
  sheetName: string,
  fileName: string,
  allSheetNames: string[]
): ParsedFilePreview {
  const sheet = workbook.Sheets[sheetName];
  if (!sheet) {
    throw new Error(`Worksheet "${sheetName}" could not be read.`);
  }

  const aoa = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, defval: '' });
  if (!aoa || aoa.length === 0) {
    throw new Error(`Worksheet "${sheetName}" is empty.`);
  }

  const serialAliases = new Set(['serial number', 'serialno', 'serial no', 'serial', 'sn']);
  const metaAliases = new Set([
    'revision',
    'rev',
    'assemblyrevision',
    'assembly revision',
    'batch id',
    'batch',
    'batchid',
    'family',
    'family text',
    'family name',
  ]);

  let headerRowIndex = 0;
  for (let i = 0; i < Math.min(aoa.length, 15); i++) {
    const cells = (aoa[i] || []).map(normalizeHeader);
    if (cells.some((c) => serialAliases.has(c)) && cells.some((c) => metaAliases.has(c))) {
      headerRowIndex = i;
      break;
    }
  }

  const headerRow = (aoa[headerRowIndex] || []).map(normalizeHeader);
  const serialIdx = findColumnIndex(headerRow, ['serial number', 'serialno', 'serial no', 'serial', 'sn']);
  const modelIdx = findColumnIndex(headerRow, ['model number', 'modelno', 'model no', 'model', 'assembly', 'part number']);
  const revisionIdx = findColumnIndex(headerRow, ['revision', 'rev', 'assemblyrevision', 'assembly revision']);
  const batchIdx = findColumnIndex(headerRow, ['batch id', 'batchid', 'batch', 'batch no']);
  const familyIdx = findColumnIndex(headerRow, ['family', 'family text', 'family name', 'product family']);

  if (serialIdx === -1) {
    throw new Error('Could not find a "SERIAL NUMBER" column in this Excel sheet.');
  }
  if (revisionIdx === -1 && batchIdx === -1 && familyIdx === -1) {
    throw new Error('Could not find any metadata columns ("REVISION", "BATCH ID", or "FAMILY") in this Excel sheet.');
  }

  const deduped = new Map<string, ParsedMetadataRow>();
  let totalRows = 0;
  let skippedNoMetadata = 0;

  for (let i = headerRowIndex + 1; i < aoa.length; i++) {
    const raw = aoa[i];
    if (!Array.isArray(raw)) continue;

    const snRaw = String(raw[serialIdx] ?? '').trim().toUpperCase();
    if (!snRaw) continue;

    totalRows += 1;
    const modelVal = modelIdx !== -1 ? cleanMetadataCell(raw[modelIdx])?.toUpperCase() ?? null : null;
    const revVal = revisionIdx !== -1 ? cleanMetadataCell(raw[revisionIdx]) : null;
    const batchVal = batchIdx !== -1 ? cleanMetadataCell(raw[batchIdx]) : null;
    const familyVal = familyIdx !== -1 ? cleanMetadataCell(raw[familyIdx]) : null;

    if (!revVal && !batchVal && !familyVal) {
      skippedNoMetadata += 1;
      continue;
    }

    const existing = deduped.get(snRaw);
    if (!existing) {
      deduped.set(snRaw, {
        serial_number: snRaw,
        model_number: modelVal,
        revision: revVal,
        batch_id: batchVal,
        family_text: familyVal,
      });
    } else {
      deduped.set(snRaw, {
        serial_number: snRaw,
        model_number: modelVal || existing.model_number,
        revision: revVal || existing.revision,
        batch_id: batchVal || existing.batch_id,
        family_text: familyVal || existing.family_text,
      });
    }
  }

  if (deduped.size === 0) {
    throw new Error('No serial numbers with valid Revision, Batch ID, or Family values were found.');
  }

  const rows = Array.from(deduped.values());
  let withRevision = 0;
  let withBatchId = 0;
  let withFamily = 0;

  for (const r of rows) {
    if (r.revision) withRevision += 1;
    if (r.batch_id) withBatchId += 1;
    if (r.family_text) withFamily += 1;
  }

  return {
    fileName,
    sheetNames: allSheetNames,
    sheetName,
    totalRows,
    uniqueSerials: rows.length,
    withRevision,
    withBatchId,
    withFamily,
    skippedNoMetadata,
    hasModelColumn: modelIdx !== -1,
    sampleRows: rows.slice(0, 8),
    rows,
  };
}

export default function AdminImportMetadataPage() {
  const { isAdmin, isLoading } = useAuth();
  const router = useRouter();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const fileBufferRef = useRef<ArrayBuffer | null>(null);
  const sheetNamesRef = useRef<string[]>([]);

  const [dbSummary, setDbSummary] = useState<ImportSummaryResponse | null>(null);
  const [summaryLoading, setSummaryLoading] = useState(false);

  const [isDragging, setIsDragging] = useState(false);
  const [parsing, setParsing] = useState(false);
  const [running, setRunning] = useState(false);
  const [exportingMissing, setExportingMissing] = useState(false);
  const [progressText, setProgressText] = useState('');
  const [progressPct, setProgressPct] = useState(0);
  const [error, setError] = useState('');

  const [onlyFillEmpty, setOnlyFillEmpty] = useState(true);
  const [requireModelMatch, setRequireModelMatch] = useState(false);

  const [preview, setPreview] = useState<ParsedFilePreview | null>(null);
  const [runResult, setRunResult] = useState<ImportBatchResponse | null>(null);

  const loadDbSummary = useCallback(async () => {
    setSummaryLoading(true);
    try {
      const data = await apiGet<ImportSummaryResponse>('/put/import-metadata/summary');
      setDbSummary(data);
    } catch {
      // ignore silent summary load errors
    } finally {
      setSummaryLoading(false);
    }
  }, []);

  useEffect(() => {
    if (isLoading) return;
    if (!isAdmin) {
      router.replace('/error/403');
      return;
    }
    let active = true;
    Promise.resolve().then(() => {
      if (active) {
        void loadDbSummary();
      }
    });
    return () => {
      active = false;
    };
  }, [isAdmin, isLoading, router, loadDbSummary]);

  if (isLoading || !isAdmin) {
    return null;
  }

  const parseFile = async (file: File) => {
    try {
      setParsing(true);
      setError('');
      setRunResult(null);
      await new Promise((resolve) => setTimeout(resolve, 20));
      const buffer = await file.arrayBuffer();
      const metaWb = XLSX.read(buffer, { type: 'array', bookSheets: true });
      if (!metaWb.SheetNames.length) {
        throw new Error('The selected Excel file has no worksheets.');
      }

      // Skip hidden sheets on initial parse (avoids doubling work on workbooks with a hidden backup sheet)
      const firstVisibleSheet =
        metaWb.SheetNames.find((_, idx) => !metaWb.Workbook?.Sheets?.[idx]?.Hidden) ||
        metaWb.SheetNames[0];

      fileBufferRef.current = buffer;
      sheetNamesRef.current = metaWb.SheetNames;

      const workbook = XLSX.read(buffer, {
        type: 'array',
        sheets: [firstVisibleSheet],
        dense: true,
        cellFormula: false,
        cellHTML: false,
        cellNF: false,
        cellStyles: false,
      });
      const parsed = parseSheetRows(workbook, firstVisibleSheet, file.name, metaWb.SheetNames);
      setPreview(parsed);
    } catch (err: unknown) {
      fileBufferRef.current = null;
      sheetNamesRef.current = [];
      setPreview(null);
      setError(err instanceof Error ? err.message : 'Failed to parse Excel file.');
    } finally {
      setParsing(false);
    }
  };

  const handleSheetChange = async (nextSheet: string) => {
    if (!fileBufferRef.current || !preview) return;
    try {
      setParsing(true);
      setError('');
      setRunResult(null);
      await new Promise((resolve) => setTimeout(resolve, 20));
      const workbook = XLSX.read(fileBufferRef.current, {
        type: 'array',
        sheets: [nextSheet],
        dense: true,
        cellFormula: false,
        cellHTML: false,
        cellNF: false,
        cellStyles: false,
      });
      const parsed = parseSheetRows(workbook, nextSheet, preview.fileName, sheetNamesRef.current);
      setPreview(parsed);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to switch worksheet.');
    } finally {
      setParsing(false);
    }
  };

  const handleFileInput = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      void parseFile(file);
    }
    e.target.value = '';
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDragging(false);
    if (parsing || running) return;
    const file = e.dataTransfer.files?.[0];
    if (file) {
      void parseFile(file);
    }
  };

  const executeImport = async (dryRun: boolean) => {
    if (!preview || running) return;

    const totalBatches = Math.ceil(preview.rows.length / BATCH_SIZE);
    const aggregated: ImportBatchResponse = {
      dryRun,
      onlyFillEmpty,
      requireModelMatch,
      totalRowsReceived: 0,
      uniqueSerials: preview.uniqueSerials,
      rowsSkippedMissingSerial: 0,
      rowsSkippedNoMetadata: preview.skippedNoMetadata,
      matchedPutRows: 0,
      matchedUniqueSerials: 0,
      notFoundCount: 0,
      modelMismatchRows: 0,
      eligiblePutRows: 0,
      eligibleUniqueSerials: 0,
      updatedPutRows: 0,
      alreadyPopulatedRows: 0,
      revisionFilledCount: 0,
      batchFilledCount: 0,
      familyFilledCount: 0,
      notFoundSample: [],
      mismatchSample: [],
    };

    try {
      setRunning(true);
      setError('');
      setProgressPct(0);

      for (let i = 0; i < totalBatches; i++) {
        const start = i * BATCH_SIZE;
        const end = Math.min(start + BATCH_SIZE, preview.rows.length);
        const batchRows = preview.rows.slice(start, end);
        const isLastBatch = i === totalBatches - 1;

        setProgressText(
          `${dryRun ? 'Dry-run scanning' : 'Importing'} batch ${i + 1} of ${totalBatches} (${end.toLocaleString()} / ${preview.rows.length.toLocaleString()} serials)...`
        );

        const batchRes = await apiPost<ImportBatchResponse>('/put/import-metadata', {
          fileName: preview.fileName,
          rows: batchRows,
          onlyFillEmpty,
          requireModelMatch,
          dryRun,
          persistSummary: isLastBatch && !dryRun && totalBatches === 1,
        });

        aggregated.totalRowsReceived += batchRes.totalRowsReceived;
        aggregated.rowsSkippedMissingSerial += batchRes.rowsSkippedMissingSerial;
        aggregated.matchedPutRows += batchRes.matchedPutRows;
        aggregated.matchedUniqueSerials += batchRes.matchedUniqueSerials;
        aggregated.notFoundCount += batchRes.notFoundCount;
        aggregated.modelMismatchRows += batchRes.modelMismatchRows;
        aggregated.eligiblePutRows += batchRes.eligiblePutRows;
        aggregated.eligibleUniqueSerials += batchRes.eligibleUniqueSerials;
        aggregated.updatedPutRows += batchRes.updatedPutRows;
        aggregated.alreadyPopulatedRows += batchRes.alreadyPopulatedRows;
        aggregated.revisionFilledCount += batchRes.revisionFilledCount;
        aggregated.batchFilledCount += batchRes.batchFilledCount;
        aggregated.familyFilledCount += batchRes.familyFilledCount;

        if (aggregated.notFoundSample.length < 50 && batchRes.notFoundSample?.length) {
          const remaining = 50 - aggregated.notFoundSample.length;
          aggregated.notFoundSample.push(...batchRes.notFoundSample.slice(0, remaining));
        }
        if (aggregated.mismatchSample.length < 50 && batchRes.mismatchSample?.length) {
          const remaining = 50 - aggregated.mismatchSample.length;
          aggregated.mismatchSample.push(...batchRes.mismatchSample.slice(0, remaining));
        }

        if (isLastBatch && !dryRun && totalBatches > 1) {
          await apiPost('/put/import-metadata', {
            fileName: preview.fileName,
            rows: [],
            onlyFillEmpty,
            requireModelMatch,
            dryRun: false,
            persistSummary: true,
            cumulativeStats: {
              updatedPutRows: aggregated.updatedPutRows,
              eligibleUniqueSerials: aggregated.eligibleUniqueSerials,
              revisionFilledCount: aggregated.revisionFilledCount,
              batchFilledCount: aggregated.batchFilledCount,
              familyFilledCount: aggregated.familyFilledCount,
              notFoundCount: aggregated.notFoundCount,
              modelMismatchRows: aggregated.modelMismatchRows,
            },
          }).catch(() => { });
        }

        setProgressPct(Math.round(((i + 1) / totalBatches) * 100));
      }

      setRunResult(aggregated);
      setProgressText('');
      if (!dryRun) {
        void loadDbSummary();
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed during metadata import.');
    } finally {
      setRunning(false);
    }
  };

  const handleDownloadMissingSerials = async () => {
    if (exportingMissing) return;
    try {
      setExportingMissing(true);
      setError('');
      const res = await apiGet<{
        totalCount: number;
        rows: Array<{
          serial_number: string;
          model_number: string;
          pick_status: string;
          revision: string | null;
          batch_id: string | null;
          family_text: string | null;
          scanned_at: string | null;
        }>;
      }>('/put/import-metadata/missing-serials');

      if (!res.rows || res.rows.length === 0) {
        setError('No serials are currently missing Revision, Batch ID, or Family.');
        return;
      }

      const exportRows = res.rows.map((r) => ({
        'SERIAL NUMBER': r.serial_number,
        'MODEL NUMBER': r.model_number,
        STATUS: r.pick_status,
        'CURRENT REVISION': r.revision || 'N/A',
        'CURRENT BATCH ID': r.batch_id || 'N/A',
        'CURRENT FAMILY': r.family_text || 'N/A',
        'SCANNED AT': r.scanned_at ? formatIndianDateTime(r.scanned_at) : 'N/A',
      }));
      const sheet = XLSX.utils.json_to_sheet(exportRows);
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, sheet, 'Missing Metadata');
      XLSX.writeFile(wb, `Kardex_Missing_Metadata_Serials_${Date.now()}.xlsx`);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to export missing serial numbers.');
    } finally {
      setExportingMissing(false);
    }
  };

  const handleDownloadExceptions = (type: 'not_found' | 'mismatch') => {
    if (!runResult) return;
    const rows =
      type === 'not_found'
        ? runResult.notFoundSample.map((item) => ({
            'Serial Number': item.serial_number,
            'Excel Model': item.excel_model || 'N/A',
            Reason: 'Serial Number not found in Kardex',
          }))
        : runResult.mismatchSample.map((item) => ({
            'Serial Number': item.serial_number,
            'Excel Model': item.excel_model || 'N/A',
            'Kardex Model': item.db_model || 'N/A',
            Reason: 'Model Number mismatch',
          }));
    const sheet = XLSX.utils.json_to_sheet(rows);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, sheet, type === 'not_found' ? 'Not Found' : 'Model Mismatch');
    XLSX.writeFile(wb, `Serial_Metadata_${type}_${Date.now()}.xlsx`);
  };

  return (
    <div className="container-fluid py-3 px-3 px-md-4" style={{ maxWidth: '1120px' }}>
      <style jsx>{`
        @keyframes spinIcon {
          from {
            transform: rotate(0deg);
          }
          to {
            transform: rotate(360deg);
          }
        }
        .spin-icon {
          animation: spinIcon 1s linear infinite;
        }
      `}</style>
      <div className="d-flex flex-wrap align-items-center justify-content-between gap-2 mb-3">
        <div>
          <div className="d-flex align-items-center gap-2 mb-1">
            <span className="badge bg-dark-subtle text-dark border d-inline-flex align-items-center gap-1">
              <ShieldCheck size={12} /> ADMIN ONLY · DIRECT URL UTILITY
            </span>
          </div>
          <h4 className="fw-bold text-dark mb-0">Historical Serial Metadata Import</h4>
          <small className="text-muted">
            One-time backfill for <strong>Revision</strong>, <strong>Batch ID</strong>, and <strong>Family</strong> on existing Kardex serial numbers.
          </small>
        </div>

        <button
          type="button"
          className="btn btn-outline-secondary btn-sm d-inline-flex align-items-center gap-1"
          onClick={() => router.push('/app/dashboard')}
        >
          <ArrowLeft size={14} /> Back to Dashboard
        </button>
      </div>

      {/* Live Kardex DB Status */}
      <div className="card border shadow-sm mb-3">
        <div className="card-body py-2.5 px-3 d-flex flex-wrap align-items-center justify-content-between gap-3">
          <div className="d-flex flex-wrap align-items-center gap-3">
            <div className="d-flex align-items-center gap-2">
              <Database size={16} className="text-primary" />
              <span className="small text-muted">Total Tracked Records:</span>
              <strong className="font-monospace">
                {summaryLoading ? '...' : (dbSummary?.totalPuts ?? 0).toLocaleString()}
              </strong>
            </div>
            <div className="d-flex align-items-center gap-2">
              <span className="small text-muted">Rows Still Missing Revision / Batch / Family:</span>
              <strong className="font-monospace text-warning-emphasis">
                {summaryLoading ? '...' : (dbSummary?.missingMetadataRows ?? 0).toLocaleString()}
              </strong>
            </div>
          </div>

          <div className="d-flex flex-wrap align-items-center gap-2">
            <button
              type="button"
              className="btn btn-sm btn-outline-warning text-dark d-inline-flex align-items-center gap-1 fw-semibold"
              onClick={() => void handleDownloadMissingSerials()}
              disabled={exportingMissing || summaryLoading || (dbSummary?.missingMetadataRows ?? 0) === 0}
              title="Download all Kardex serial numbers that still have N/A or blank Revision / Batch ID / Family"
            >
              {exportingMissing ? <Loader2 size={13} className="spin-icon" /> : <Download size={13} />}
              {exportingMissing
                ? 'Exporting...'
                : `Download Missing Serials (${(dbSummary?.missingMetadataRows ?? 0).toLocaleString()})`}
            </button>
            <button
              type="button"
              className="btn btn-sm btn-outline-secondary d-inline-flex align-items-center gap-1"
              onClick={() => void loadDbSummary()}
              disabled={summaryLoading}
            >
              <RefreshCw size={13} className={summaryLoading ? 'spin-icon' : ''} /> Refresh Count
            </button>
          </div>
        </div>

        {dbSummary?.lastImport && (
          <div className="card-footer bg-light py-2 px-3 small text-muted d-flex flex-wrap align-items-center gap-2">
            <CheckCircle2 size={14} className="text-success" />
            <span>
              Last import: <strong>{dbSummary.lastImport.fileName}</strong> on{' '}
              <strong>{formatIndianDateTime(dbSummary.lastImport.importedAt)}</strong> by{' '}
              <strong>{dbSummary.lastImport.importedBy}</strong> — Updated{' '}
              <strong>{dbSummary.lastImport.updatedPutRows.toLocaleString()}</strong> row(s)
              {' '}({dbSummary.lastImport.revisionFilledCount.toLocaleString()} Rev,{' '}
              {dbSummary.lastImport.batchFilledCount.toLocaleString()} Batch,{' '}
              {dbSummary.lastImport.familyFilledCount.toLocaleString()} Family).
            </span>
          </div>
        )}
      </div>

      {/* Excel Dropzone */}
      <div className="card border shadow-sm mb-3">
        <div className="card-body">
          <div
            onDragOver={(e) => {
              e.preventDefault();
              if (!parsing && !running) setIsDragging(true);
            }}
            onDragLeave={() => setIsDragging(false)}
            onDrop={handleDrop}
            onClick={() => {
              if (!parsing && !running) fileInputRef.current?.click();
            }}
            className="rounded-3 p-4 text-center"
            style={{
              border: `2px dashed ${isDragging ? '#2563eb' : '#cbd5e1'}`,
              background: isDragging ? '#eff6ff' : '#f8fafc',
              cursor: parsing || running ? 'not-allowed' : 'pointer',
              transition: 'all 0.15s ease',
            }}
          >
            <input
              ref={fileInputRef}
              type="file"
              accept=".xlsx,.xlsm,.xls,.csv"
              className="d-none"
              onChange={handleFileInput}
            />
            {parsing ? (
              <div className="d-flex flex-column align-items-center gap-2 py-2">
                <Loader2 size={28} className="text-primary spin-icon" />
                <span className="fw-semibold">Reading Excel rows...</span>
              </div>
            ) : (
              <div className="d-flex flex-column align-items-center gap-2 py-1">
                <div className="p-2 rounded-circle bg-primary-subtle text-primary">
                  <Upload size={22} />
                </div>
                <div className="fw-bold text-dark">
                  Click to choose or drag &amp; drop Serial Metadata Excel (.xlsx / .xls / .csv)
                </div>
                <div className="small text-muted">
                  Expected headers: <code>SERIAL NUMBER</code> · <code>MODEL NUMBER</code> · <code>REVISION</code> ·{' '}
                  <code>BATCH ID</code> · <code>FAMILY</code>
                </div>
              </div>
            )}
          </div>

          {error && (
            <div className="alert alert-danger d-flex align-items-center gap-2 mt-3 mb-0 py-2">
              <AlertCircle size={16} className="flex-shrink-0" />
              <span className="small fw-semibold">{error}</span>
            </div>
          )}

          {/* Parsed File Preview & Options */}
          {preview && (
            <div className="mt-3">
              <div className="d-flex flex-wrap align-items-center justify-content-between gap-2 mb-2">
                <div className="d-flex align-items-center gap-2">
                  <FileSpreadsheet size={18} className="text-success" />
                  <span className="fw-bold">{preview.fileName}</span>
                  {preview.sheetNames.length > 1 && (
                    <select
                      className="form-select form-select-sm w-auto"
                      value={preview.sheetName}
                      onChange={(e) => handleSheetChange(e.target.value)}
                      disabled={running}
                    >
                      {preview.sheetNames.map((name) => (
                        <option key={name} value={name}>
                          Sheet: {name}
                        </option>
                      ))}
                    </select>
                  )}
                </div>

                <div className="d-flex flex-wrap gap-2 small">
                  <span className="badge bg-primary-subtle text-primary border border-primary-subtle">
                    {preview.uniqueSerials.toLocaleString()} Unique Serials
                  </span>
                  <span className="badge bg-success-subtle text-success border border-success-subtle">
                    Rev: {preview.withRevision.toLocaleString()}
                  </span>
                  <span className="badge bg-info-subtle text-info-emphasis border border-info-subtle">
                    Batch: {preview.withBatchId.toLocaleString()}
                  </span>
                  <span className="badge bg-warning-subtle text-warning-emphasis border border-warning-subtle">
                    Family: {preview.withFamily.toLocaleString()}
                  </span>
                  {preview.skippedNoMetadata > 0 && (
                    <span className="badge bg-secondary-subtle text-secondary border">
                      {preview.skippedNoMetadata.toLocaleString()} blank/N/A rows skipped
                    </span>
                  )}
                </div>
              </div>

              {/* Sample Table */}
              <div className="table-responsive border rounded-2 mb-3">
                <table className="table table-sm table-striped mb-0" style={{ fontSize: '12px' }}>
                  <thead className="table-light">
                    <tr>
                      <th>SERIAL NUMBER</th>
                      <th>MODEL NUMBER</th>
                      <th>REVISION</th>
                      <th>BATCH ID</th>
                      <th>FAMILY</th>
                    </tr>
                  </thead>
                  <tbody>
                    {preview.sampleRows.map((row) => (
                      <tr key={row.serial_number}>
                        <td className="font-monospace fw-semibold">{row.serial_number}</td>
                        <td className="font-monospace">{row.model_number || '—'}</td>
                        <td className="font-monospace">{row.revision || '—'}</td>
                        <td className="font-monospace">{row.batch_id || '—'}</td>
                        <td>{row.family_text || '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {/* Import Guardrails */}
              <div className="d-flex flex-wrap align-items-center justify-content-between gap-3 p-3 rounded-2 bg-light border">
                <div className="d-flex flex-column gap-2">
                  <label className="form-check-label d-flex align-items-center gap-2 small fw-semibold">
                    <input
                      type="checkbox"
                      className="form-check-input m-0"
                      checked={onlyFillEmpty}
                      onChange={(e) => setOnlyFillEmpty(e.target.checked)}
                      disabled={running}
                    />
                    Only fill missing (N/A or blank) values in Kardex (keeps last 2 days live MES data untouched)
                  </label>
                  <label className="form-check-label d-flex align-items-center gap-2 small fw-semibold">
                    <input
                      type="checkbox"
                      className="form-check-input m-0"
                      checked={requireModelMatch}
                      onChange={(e) => setRequireModelMatch(e.target.checked)}
                      disabled={running || !preview.hasModelColumn}
                    />
                    Also require MODEL NUMBER match (leave unchecked to match by unique SERIAL NUMBER only)
                  </label>
                </div>

                <div className="d-flex flex-wrap gap-2">
                  <button
                    type="button"
                    className="btn btn-outline-primary d-inline-flex align-items-center gap-2"
                    onClick={() => void executeImport(true)}
                    disabled={running}
                  >
                    <Eye size={16} /> Preview DB Match (Dry Run)
                  </button>
                  <button
                    type="button"
                    className="btn btn-success fw-semibold d-inline-flex align-items-center gap-2"
                    onClick={() => void executeImport(false)}
                    disabled={running}
                  >
                    {running ? <Loader2 size={16} className="spin-icon" /> : <Play size={16} />}
                    Import &amp; Update Database
                  </button>
                </div>
              </div>

              {running && (
                <div className="mt-3">
                  <div className="d-flex justify-content-between small fw-semibold mb-1">
                    <span>{progressText}</span>
                    <span>{progressPct}%</span>
                  </div>
                  <div className="progress" style={{ height: '8px' }}>
                    <div
                      className="progress-bar progress-bar-striped progress-bar-animated"
                      style={{ width: `${progressPct}%` }}
                    />
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Results Report */}
      {runResult && (
        <div className="card border shadow-sm">
          <div className="card-header bg-white d-flex flex-wrap align-items-center justify-content-between gap-2">
            <div className="d-flex align-items-center gap-2 fw-bold">
              {runResult.dryRun ? (
                <>
                  <Eye size={18} className="text-primary" />
                  <span>Dry-Run Match Preview (No Changes Written Yet)</span>
                </>
              ) : (
                <>
                  <CheckCircle2 size={18} className="text-success" />
                  <span>Metadata Import Completed</span>
                </>
              )}
            </div>
            {runResult.dryRun && runResult.eligiblePutRows > 0 && (
              <button
                type="button"
                className="btn btn-sm btn-success fw-semibold d-inline-flex align-items-center gap-1"
                onClick={() => void executeImport(false)}
                disabled={running}
              >
                <Play size={14} /> Apply {runResult.eligiblePutRows.toLocaleString()} Update(s) Now
              </button>
            )}
          </div>

          <div className="card-body">
            <div className="row g-2 mb-3">
              <div className="col-6 col-md-3">
                <div className="p-2.5 rounded border bg-light">
                  <div className="small text-muted">Matched Kardex Rows</div>
                  <div className="fs-5 fw-bold font-monospace">{runResult.matchedPutRows.toLocaleString()}</div>
                </div>
              </div>
              <div className="col-6 col-md-3">
                <div className="p-2.5 rounded border bg-success-subtle border-success-subtle">
                  <div className="small text-success-emphasis">
                    {runResult.dryRun ? 'Ready to Update Rows' : 'Updated Kardex Rows'}
                  </div>
                  <div className="fs-5 fw-bold font-monospace text-success">
                    {(runResult.dryRun ? runResult.eligiblePutRows : runResult.updatedPutRows).toLocaleString()}
                  </div>
                </div>
              </div>
              <div className="col-6 col-md-3">
                <div className="p-2.5 rounded border bg-light">
                  <div className="small text-muted">Already Populated (Skipped)</div>
                  <div className="fs-5 fw-bold font-monospace">{runResult.alreadyPopulatedRows.toLocaleString()}</div>
                </div>
              </div>
              <div className="col-6 col-md-3">
                <div className="p-2.5 rounded border bg-warning-subtle border-warning-subtle">
                  <div className="small text-warning-emphasis">Not Found in Kardex</div>
                  <div className="fs-5 fw-bold font-monospace text-warning-emphasis">
                    {runResult.notFoundCount.toLocaleString()}
                  </div>
                </div>
              </div>
            </div>

            <div className="d-flex flex-wrap gap-3 small mb-3">
              <span>
                Revision fields filled: <strong>{runResult.revisionFilledCount.toLocaleString()}</strong>
              </span>
              <span>
                Batch ID fields filled: <strong>{runResult.batchFilledCount.toLocaleString()}</strong>
              </span>
              <span>
                Family fields filled: <strong>{runResult.familyFilledCount.toLocaleString()}</strong>
              </span>
              {runResult.modelMismatchRows > 0 && (
                <span className="text-danger fw-semibold d-inline-flex align-items-center gap-1">
                  <AlertTriangle size={14} /> Model Mismatches Skipped: {runResult.modelMismatchRows.toLocaleString()}
                </span>
              )}
            </div>

            {(runResult.notFoundSample.length > 0 || runResult.mismatchSample.length > 0) && (
              <div className="d-flex flex-wrap gap-2">
                {runResult.notFoundSample.length > 0 && (
                  <button
                    type="button"
                    className="btn btn-sm btn-outline-secondary d-inline-flex align-items-center gap-1"
                    onClick={() => handleDownloadExceptions('not_found')}
                  >
                    <Download size={14} /> Download Not-Found Sample ({runResult.notFoundSample.length})
                  </button>
                )}
                {runResult.mismatchSample.length > 0 && (
                  <button
                    type="button"
                    className="btn btn-sm btn-outline-danger d-inline-flex align-items-center gap-1"
                    onClick={() => handleDownloadExceptions('mismatch')}
                  >
                    <Download size={14} /> Download Model Mismatch Sample ({runResult.mismatchSample.length})
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
