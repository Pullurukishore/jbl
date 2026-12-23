'use client';

import React, { useState, useEffect, useRef, useCallback } from 'react';
import XLSX from 'xlsx-js-style';
import { Modal } from '@/components/shared/Modal';
import { apiGet, apiPost } from '@/lib/api';
import { formatIndianDateTime } from '@/lib/date';
import { HUDumpResponse, HUDumpSummary, VlmCountItem } from '@/types/hu';
import {
  FileSpreadsheet,
  Upload,
  CheckCircle2,
  AlertCircle,
  Loader2,
  Server,
  MapPin,
  X,
  RefreshCw,
  Check,
  Info,
} from 'lucide-react';

interface DumpHULocationsModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSuccess?: (result: HUDumpResponse) => void;
}

interface ParsedDumpRow {
  hu_id: string;
  location_code: string | null;
  vlm_name: string | null;
  contents_count: number;
}

interface ParsedExcelPreview {
  fileName: string;
  sheetName: string;
  totalRows: number;
  uniqueBins: number;
  locatedCount: number;
  notApplicableCount: number;
  vlmBreakdown: VlmCountItem[];
  sampleRows: ParsedDumpRow[];
  rows: ParsedDumpRow[];
}

function normalizeHeader(h: unknown): string {
  return String(h ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function extractClientVlmAndLocation(
  rawLocation: unknown,
  rawVlm?: unknown
): { location_code: string | null; vlm_name: string | null } {
  const locTrimmed = String(rawLocation ?? '').trim();
  const isNaLoc = !locTrimmed || /^(not\s*applicable|n\/?a|none|-)$/i.test(locTrimmed);
  const location_code = isNaLoc ? null : locTrimmed;

  const vlmTrimmed = String(rawVlm ?? '').trim().toUpperCase();
  const isNaVlm = !vlmTrimmed || /^(NOT\s*APPLICABLE|N\/?A|NONE|-)$/i.test(vlmTrimmed);
  let vlm_name: string | null = isNaVlm ? null : vlmTrimmed;

  if (!vlm_name && location_code) {
    const underscoreIdx = location_code.indexOf('_');
    if (underscoreIdx >= 0 && underscoreIdx < location_code.length - 1) {
      const afterWarehouse = location_code.slice(underscoreIdx + 1);
      const dashIdx = afterWarehouse.indexOf('-');
      const candidate = (dashIdx >= 0 ? afterWarehouse.slice(0, dashIdx) : afterWarehouse)
        .trim()
        .toUpperCase();
      if (candidate) vlm_name = candidate;
    }
    if (!vlm_name) {
      const match = location_code.match(/(?:^|[_-])([A-Z]+\d+)(?:-|_|$)/i);
      if (match && match[1]) {
        vlm_name = match[1].toUpperCase();
      }
    }
    if (!vlm_name) {
      const firstSeg = location_code.split('-')[0].trim().toUpperCase();
      if (firstSeg && /^[A-Z0-9]+$/.test(firstSeg)) {
        vlm_name = firstSeg;
      }
    }
  }

  return { location_code, vlm_name };
}

function findColumnKey(headers: string[], candidates: string[]): string | null {
  const normalizedMap = new Map<string, string>();
  for (const h of headers) {
    normalizedMap.set(normalizeHeader(h), h);
  }
  for (const cand of candidates) {
    const match = normalizedMap.get(cand);
    if (match) return match;
  }
  return null;
}

export const DumpHULocationsModal: React.FC<DumpHULocationsModalProps> = ({
  isOpen,
  onClose,
  onSuccess,
}) => {
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [summary, setSummary] = useState<HUDumpSummary | null>(null);
  const [summaryLoading, setSummaryLoading] = useState(false);

  const [isDragging, setIsDragging] = useState(false);
  const [parsing, setParsing] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState('');

  const [preview, setPreview] = useState<ParsedExcelPreview | null>(null);
  const [result, setResult] = useState<HUDumpResponse | null>(null);
  const [showUnmatched, setShowUnmatched] = useState(false);

  const fetchSummary = useCallback(async () => {
    setSummaryLoading(true);
    try {
      const data = await apiGet<HUDumpSummary>('/hu/dump-summary');
      setSummary(data);
    } catch {
      // Ignore silent failure
    } finally {
      setSummaryLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    let active = true;
    Promise.resolve().then(() => {
      if (!active) return;
      setError('');
      setPreview(null);
      setResult(null);
      setShowUnmatched(false);
      setParsing(false);
      setUploading(false);
      void fetchSummary();
    });
    return () => {
      active = false;
    };
  }, [isOpen, fetchSummary]);

  const parseExcelFile = async (file: File) => {
    try {
      setParsing(true);
      setError('');
      setResult(null);
      setPreview(null);

      const buffer = await file.arrayBuffer();
      const workbook = XLSX.read(buffer, { type: 'array' });
      const sheetName = workbook.SheetNames[0];
      if (!sheetName) {
        throw new Error('The uploaded Excel file has no worksheets.');
      }

      const sheet = workbook.Sheets[sheetName];
      const aoa = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, defval: '' });
      let headerRowIndex = 0;
      const huAliases = new Set(['handling unit', 'handlingunit', 'hu', 'hu id', 'bin id', 'bin name']);
      const locAliases = new Set(['location', 'storage location', 'vlm location', 'bin location', 'loc', 'vlm', 'vlm machine', 'machine']);

      for (let i = 0; i < Math.min(aoa.length, 15); i++) {
        const rowCells = (aoa[i] || []).map(normalizeHeader);
        if (rowCells.some((c) => huAliases.has(c)) && rowCells.some((c) => locAliases.has(c))) {
          headerRowIndex = i;
          break;
        }
      }

      const rawRows = XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, {
        defval: '',
        range: headerRowIndex,
      });
      if (!rawRows || rawRows.length === 0) {
        throw new Error('The selected worksheet is empty.');
      }

      const headers = Object.keys(rawRows[0] || {});
      const huCol =
        findColumnKey(headers, [
          'handling unit',
          'handlingunit',
          'hu',
          'hu id',
          'bin id',
          'bin name',
        ]) ||
        findColumnKey(headers, ['bin']);

      const locCol = findColumnKey(headers, [
        'location',
        'storage location',
        'vlm location',
        'bin location',
        'loc',
      ]);

      const vlmCol = findColumnKey(headers, [
        'vlm',
        'vlm name',
        'vlm machine',
        'machine',
        'kardex machine',
      ]);

      const contentsCol = findColumnKey(headers, [
        'contents',
        'total quantity',
        'total qty',
        'qty',
      ]);

      if (!huCol) {
        throw new Error(
          'Could not find a "Handling Unit" (or "Bin ID") column in this Excel sheet.'
        );
      }
      if (!locCol && !vlmCol) {
        throw new Error(
          'Could not find a "Location" (or "VLM") column in this Excel sheet.'
        );
      }

      const deduped = new Map<string, ParsedDumpRow & { hasLocation: boolean }>();
      let validRowCount = 0;

      for (const r of rawRows) {
        const huId = String(r[huCol] ?? '').trim().toUpperCase();
        if (!huId) continue;

        validRowCount += 1;
        const rawLoc = locCol ? r[locCol] : '';
        const rawVlm = vlmCol ? r[vlmCol] : '';
        const { location_code, vlm_name } = extractClientVlmAndLocation(rawLoc, rawVlm);
        const contentsCount = contentsCol ? Number(r[contentsCol]) || 0 : 0;
        const hasLocation = Boolean(vlm_name || location_code);

        const existing = deduped.get(huId);
        if (!existing) {
          deduped.set(huId, {
            hu_id: huId,
            location_code,
            vlm_name,
            contents_count: contentsCount,
            hasLocation,
          });
        } else if (hasLocation && !existing.hasLocation) {
          deduped.set(huId, {
            hu_id: huId,
            location_code,
            vlm_name,
            contents_count: contentsCount,
            hasLocation,
          });
        } else if (
          hasLocation === existing.hasLocation &&
          contentsCount > existing.contents_count
        ) {
          deduped.set(huId, {
            hu_id: huId,
            location_code,
            vlm_name,
            contents_count: contentsCount,
            hasLocation,
          });
        }
      }

      if (deduped.size === 0) {
        throw new Error('No valid Handling Unit rows found in the Excel sheet.');
      }

      const vlmCountMap = new Map<string, number>();
      let locatedCount = 0;
      let notApplicableCount = 0;
      const cleanRows: ParsedDumpRow[] = [];

      for (const entry of deduped.values()) {
        cleanRows.push({
          hu_id: entry.hu_id,
          location_code: entry.location_code,
          vlm_name: entry.vlm_name,
          contents_count: entry.contents_count,
        });
        if (entry.vlm_name || entry.location_code) {
          locatedCount += 1;
          const vlmKey = entry.vlm_name || 'UNKNOWN';
          vlmCountMap.set(vlmKey, (vlmCountMap.get(vlmKey) || 0) + 1);
        } else {
          notApplicableCount += 1;
        }
      }

      const vlmBreakdown = Array.from(vlmCountMap.entries())
        .map(([vlm, count]) => ({ vlm, count }))
        .sort((a, b) => a.vlm.localeCompare(b.vlm, undefined, { numeric: true }));

      setPreview({
        fileName: file.name,
        sheetName,
        totalRows: validRowCount,
        uniqueBins: cleanRows.length,
        locatedCount,
        notApplicableCount,
        vlmBreakdown,
        sampleRows: cleanRows.slice(0, 6),
        rows: cleanRows,
      });
    } catch (err: unknown) {
      const msg =
        err instanceof Error ? err.message : 'Failed to read Excel file. Check the file format.';
      setError(msg);
      setPreview(null);
    } finally {
      setParsing(false);
    }
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      void parseExcelFile(file);
    }
    e.target.value = '';
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDragging(false);
    if (parsing || uploading) return;
    const file = e.dataTransfer.files?.[0];
    if (file) {
      void parseExcelFile(file);
    }
  };

  const handleConfirmDump = async () => {
    if (!preview || uploading) return;
    try {
      setUploading(true);
      setError('');
      const res = await apiPost<HUDumpResponse>('/hu/dump-locations', {
        fileName: preview.fileName,
        rows: preview.rows,
      });
      setResult(res);
      setPreview(null);
      void fetchSummary();
      if (onSuccess) onSuccess(res);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to sync HU locations.';
      setError(msg);
    } finally {
      setUploading(false);
    }
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={() => {
        if (!uploading) onClose();
      }}
      maxWidth="680px"
      title={
        <div className="d-flex align-items-center gap-3">
          <div
            style={{
              width: '38px',
              height: '38px',
              borderRadius: '10px',
              background: 'linear-gradient(135deg, #059669 0%, #047857 100%)',
              color: '#ffffff',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              boxShadow: '0 3px 8px rgba(5, 150, 105, 0.28)',
              flexShrink: 0,
            }}
          >
            <FileSpreadsheet size={20} />
          </div>
          <div>
            <div
              style={{
                fontSize: '16.5px',
                fontWeight: 800,
                color: '#0f172a',
                letterSpacing: '-0.2px',
              }}
            >
              Dump HU Location Excel (VLM Sync)
            </div>
            <div style={{ fontSize: '12px', color: '#64748b', marginTop: '1px' }}>
              Upload Handling Unit Excel (.xls / .xlsx / .csv) to match system bins with VLM machine &amp; location
            </div>
          </div>
        </div>
      }
      footer={
        <div className="d-flex align-items-center justify-content-between w-100 gap-2 flex-wrap">
          <div className="text-muted" style={{ fontSize: '11.5px' }}>
            Matches existing bins in software only (unmatched Excel rows are skipped).
          </div>
          <div className="d-flex align-items-center gap-2">
            <button
              type="button"
              className="btn btn-sm btn-outline-secondary"
              onClick={onClose}
              disabled={uploading}
            >
              {result ? 'Close' : 'Cancel'}
            </button>
            {preview && !result && (
              <button
                type="button"
                className="btn btn-sm btn-success fw-bold d-inline-flex align-items-center gap-1.5 px-3"
                onClick={() => void handleConfirmDump()}
                disabled={uploading}
              >
                {uploading ? (
                  <>
                    <Loader2 size={14} className="spin-animation" />
                    <span>Matching &amp; Syncing...</span>
                  </>
                ) : (
                  <>
                    <Check size={14} />
                    <span>Dump &amp; Match ({preview.uniqueBins.toLocaleString()} Bins)</span>
                  </>
                )}
              </button>
            )}
          </div>
        </div>
      }
    >
      <div className="d-flex flex-column gap-3">
        <style jsx>{`
          .dropzone-area {
            border: 2px dashed #cbd5e1;
            border-radius: 12px;
            background: #f8fafc;
            padding: 1.4rem 1.2rem;
            text-align: center;
            cursor: pointer;
            transition: all 0.18s ease;
          }
          .dropzone-area:hover,
          .dropzone-area.dragging {
            border-color: #059669;
            background: #ecfdf5;
          }
          .summary-stat-pill {
            background: #ffffff;
            border: 1px solid #e2e8f0;
            border-radius: 8px;
            padding: 8px 10px;
            display: flex;
            flex-direction: column;
            gap: 2px;
          }
          .vlm-chip {
            display: inline-flex;
            align-items: center;
            gap: 5px;
            padding: 3px 8px;
            border-radius: 6px;
            background: #eff6ff;
            border: 1px solid #bfdbfe;
            color: #1e40af;
            font-size: 11px;
            font-weight: 700;
          }
        `}</style>

        {/* Current System VLM Sync Status */}
        <div
          className="p-2.5 rounded-3 border d-flex flex-column gap-2"
          style={{ background: '#f8fafc', borderColor: '#e2e8f0' }}
        >
          <div className="d-flex align-items-center justify-content-between flex-wrap gap-2">
            <div className="d-flex align-items-center gap-2">
              <Server size={14} className="text-primary" />
              <strong style={{ fontSize: '12.5px', color: '#0f172a' }}>
                Current System VLM Mapping
              </strong>
            </div>
            <div className="d-flex align-items-center gap-2">
              {summaryLoading ? (
                <Loader2 size={13} className="spin-animation text-muted" />
              ) : (
                <span className="badge bg-primary-subtle text-primary border border-primary-subtle" style={{ fontSize: '11px' }}>
                  {summary?.locatedBins ?? 0} / {summary?.totalBins ?? 0} Bins Mapped
                </span>
              )}
              <button
                type="button"
                className="btn btn-sm btn-link p-0 text-muted"
                onClick={() => void fetchSummary()}
                disabled={summaryLoading}
                title="Refresh current sync summary"
              >
                <RefreshCw size={12} className={summaryLoading ? 'spin-animation' : ''} />
              </button>
            </div>
          </div>

          {summary?.lastDump ? (
            <div style={{ fontSize: '11.5px', color: '#475569' }}>
              Last dump: <strong>{summary.lastDump.fileName}</strong> by{' '}
              <strong>{summary.lastDump.dumpedBy}</strong> on{' '}
              <strong>{formatIndianDateTime(summary.lastDump.dumpedAt)}</strong> (
              {summary.lastDump.matchedCount.toLocaleString()} matched)
            </div>
          ) : (
            <div style={{ fontSize: '11.5px', color: '#64748b' }}>
              No Excel dump has been imported yet. Upload an HU list below to map bins to VLMs.
            </div>
          )}

          {summary && summary.vlmCounts.length > 0 && (
            <div className="d-flex flex-wrap gap-1">
              {summary.vlmCounts.map((item) => (
                <span key={item.vlm} className="vlm-chip">
                  <span>{item.vlm}</span>
                  <span className="badge bg-white text-primary border border-primary-subtle" style={{ fontSize: '10px', padding: '1px 5px' }}>
                    {item.count}
                  </span>
                </span>
              ))}
            </div>
          )}
        </div>

        {/* Upload Dropzone */}
        <input
          ref={fileInputRef}
          type="file"
          accept=".xls,.xlsx,.xlsm,.xlsb,.csv,.ods"
          className="d-none"
          onChange={handleFileChange}
        />

        <div
          className={`dropzone-area ${isDragging ? 'dragging' : ''}`}
          onClick={() => {
            if (!parsing && !uploading) fileInputRef.current?.click();
          }}
          onDragOver={(e) => {
            e.preventDefault();
            if (!parsing && !uploading) setIsDragging(true);
          }}
          onDragLeave={() => setIsDragging(false)}
          onDrop={handleDrop}
        >
          {parsing ? (
            <div className="d-flex flex-column align-items-center gap-2 py-2">
              <Loader2 size={26} className="spin-animation text-success" />
              <div className="fw-bold text-dark" style={{ fontSize: '13.5px' }}>
                Reading Excel workbook...
              </div>
            </div>
          ) : (
            <div className="d-flex flex-column align-items-center gap-1">
              <div
                style={{
                  width: '42px',
                  height: '42px',
                  borderRadius: '10px',
                  background: '#dcfce7',
                  color: '#15803d',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  marginBottom: '4px',
                }}
              >
                <Upload size={20} />
              </div>
              <div className="fw-bold text-dark" style={{ fontSize: '13.5px' }}>
                {preview
                  ? `Selected: ${preview.fileName} (click to choose a different file)`
                  : 'Click to select or drag & drop HU List Excel (.xls / .xlsx / .csv)'}
              </div>
              <div className="text-muted" style={{ fontSize: '11.5px' }}>
                Expected columns: <code>Handling Unit</code> &amp; <code>Location</code> (e.g.{' '}
                <code>B1600_K09-035-3B-</code> → VLM <code>K09</code>)
              </div>
            </div>
          )}
        </div>

        {/* Error Alert */}
        {error && (
          <div
            className="p-2.5 rounded-3 border d-flex align-items-center gap-2"
            style={{ background: '#fef2f2', borderColor: '#fecaca', color: '#b91c1c', fontSize: '12.5px' }}
          >
            <AlertCircle size={16} className="flex-shrink-0" />
            <span className="flex-1">{error}</span>
            <button
              type="button"
              className="btn btn-sm btn-link p-0 text-danger"
              onClick={() => setError('')}
            >
              <X size={14} />
            </button>
          </div>
        )}

        {/* Pre-Upload Preview */}
        {preview && !result && (
          <div
            className="p-3 rounded-3 border d-flex flex-column gap-2.5"
            style={{ background: '#ffffff', borderColor: '#bbf7d0' }}
          >
            <div className="d-flex align-items-center justify-content-between flex-wrap gap-2">
              <div className="d-flex align-items-center gap-2">
                <Info size={15} className="text-success" />
                <strong style={{ fontSize: '13px', color: '#0f172a' }}>
                  Excel Ready to Dump: {preview.fileName}
                </strong>
              </div>
              <span className="badge bg-light text-secondary border" style={{ fontSize: '11px' }}>
                Sheet: {preview.sheetName}
              </span>
            </div>

            <div className="row g-2">
              <div className="col-6 col-sm-3">
                <div className="summary-stat-pill">
                  <span className="text-muted" style={{ fontSize: '10.5px', fontWeight: 700 }}>
                    EXCEL ROWS
                  </span>
                  <strong style={{ fontSize: '16px', color: '#0f172a' }}>
                    {preview.totalRows.toLocaleString()}
                  </strong>
                </div>
              </div>
              <div className="col-6 col-sm-3">
                <div className="summary-stat-pill">
                  <span className="text-muted" style={{ fontSize: '10.5px', fontWeight: 700 }}>
                    UNIQUE BINS
                  </span>
                  <strong style={{ fontSize: '16px', color: '#2563eb' }}>
                    {preview.uniqueBins.toLocaleString()}
                  </strong>
                </div>
              </div>
              <div className="col-6 col-sm-3">
                <div className="summary-stat-pill">
                  <span className="text-muted" style={{ fontSize: '10.5px', fontWeight: 700 }}>
                    WITH VLM LOC
                  </span>
                  <strong style={{ fontSize: '16px', color: '#059669' }}>
                    {preview.locatedCount.toLocaleString()}
                  </strong>
                </div>
              </div>
              <div className="col-6 col-sm-3">
                <div className="summary-stat-pill">
                  <span className="text-muted" style={{ fontSize: '10.5px', fontWeight: 700 }}>
                    NOT APPLICABLE
                  </span>
                  <strong style={{ fontSize: '16px', color: '#64748b' }}>
                    {preview.notApplicableCount.toLocaleString()}
                  </strong>
                </div>
              </div>
            </div>

            {preview.vlmBreakdown.length > 0 && (
              <div className="d-flex flex-column gap-1">
                <span style={{ fontSize: '11px', fontWeight: 700, color: '#475569' }}>
                  Detected VLM Machines in Excel ({preview.vlmBreakdown.length}):
                </span>
                <div className="d-flex flex-wrap gap-1">
                  {preview.vlmBreakdown.map((item) => (
                    <span key={item.vlm} className="vlm-chip">
                      <span>{item.vlm}</span>
                      <span className="badge bg-white text-primary border border-primary-subtle" style={{ fontSize: '10px', padding: '1px 5px' }}>
                        {item.count}
                      </span>
                    </span>
                  ))}
                </div>
              </div>
            )}

            {preview.sampleRows.length > 0 && (
              <div className="table-responsive rounded border">
                <table className="table table-sm mb-0" style={{ fontSize: '11.5px' }}>
                  <thead className="table-light">
                    <tr>
                      <th>Bin ID</th>
                      <th>VLM Machine</th>
                      <th>Location</th>
                    </tr>
                  </thead>
                  <tbody>
                    {preview.sampleRows.map((row) => (
                      <tr key={row.hu_id}>
                        <td className="font-monospace fw-bold">{row.hu_id}</td>
                        <td>
                          {row.vlm_name ? (
                            <span className="badge bg-primary-subtle text-primary border border-primary-subtle">
                              {row.vlm_name}
                            </span>
                          ) : (
                            <span className="text-muted">—</span>
                          )}
                        </td>
                        <td className="font-monospace text-muted">
                          {row.location_code || 'Not applicable'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}

        {/* Post-Upload Result Summary */}
        {result && (
          <div
            className="p-3 rounded-3 border d-flex flex-column gap-2.5"
            style={{ background: '#f0fdf4', borderColor: '#86efac' }}
          >
            <div className="d-flex align-items-center gap-2 text-success">
              <CheckCircle2 size={18} />
              <strong style={{ fontSize: '13.5px' }}>{result.message}</strong>
            </div>

            <div className="row g-2">
              <div className="col-6 col-sm-3">
                <div className="summary-stat-pill">
                  <span className="text-muted" style={{ fontSize: '10.5px', fontWeight: 700 }}>
                    MATCHED BINS
                  </span>
                  <strong style={{ fontSize: '16px', color: '#059669' }}>
                    {result.matchedCount.toLocaleString()}
                  </strong>
                </div>
              </div>
              <div className="col-6 col-sm-3">
                <div className="summary-stat-pill">
                  <span className="text-muted" style={{ fontSize: '10.5px', fontWeight: 700 }}>
                    VLM ASSIGNED
                  </span>
                  <strong style={{ fontSize: '16px', color: '#2563eb' }}>
                    {result.locatedCount.toLocaleString()}
                  </strong>
                </div>
              </div>
              <div className="col-6 col-sm-3">
                <div className="summary-stat-pill">
                  <span className="text-muted" style={{ fontSize: '10.5px', fontWeight: 700 }}>
                    NOT APPLICABLE
                  </span>
                  <strong style={{ fontSize: '16px', color: '#64748b' }}>
                    {result.notApplicableCount.toLocaleString()}
                  </strong>
                </div>
              </div>
              <div className="col-6 col-sm-3">
                <div className="summary-stat-pill">
                  <span className="text-muted" style={{ fontSize: '10.5px', fontWeight: 700 }}>
                    UNMATCHED
                  </span>
                  <strong style={{ fontSize: '16px', color: '#d97706' }}>
                    {result.unmatchedCount.toLocaleString()}
                  </strong>
                </div>
              </div>
            </div>

            {result.vlmBreakdown.length > 0 && (
              <div className="d-flex flex-column gap-1">
                <span style={{ fontSize: '11px', fontWeight: 700, color: '#166534' }}>
                  Matched Bins by VLM Machine:
                </span>
                <div className="d-flex flex-wrap gap-1">
                  {result.vlmBreakdown.map((item) => (
                    <span key={item.vlm} className="vlm-chip">
                      <MapPin size={10} />
                      <span>{item.vlm}</span>
                      <span className="badge bg-white text-primary border border-primary-subtle" style={{ fontSize: '10px', padding: '1px 5px' }}>
                        {item.count}
                      </span>
                    </span>
                  ))}
                </div>
              </div>
            )}

            {result.unmatchedCount > 0 && result.unmatchedSample?.length > 0 && (
              <div>
                <button
                  type="button"
                  className="btn btn-sm btn-link p-0 text-warning-emphasis fw-semibold"
                  style={{ fontSize: '11.5px', textDecoration: 'none' }}
                  onClick={() => setShowUnmatched((v) => !v)}
                >
                  {showUnmatched
                    ? 'Hide unmatched Excel bin sample'
                    : `Show sample of ${result.unmatchedCount.toLocaleString()} Excel bins not in system`}
                </button>
                {showUnmatched && (
                  <div
                    className="mt-1 p-2 rounded border bg-white font-monospace text-muted"
                    style={{ fontSize: '11px', maxHeight: '90px', overflowY: 'auto' }}
                  >
                    {result.unmatchedSample.join(', ')}
                    {result.unmatchedCount > result.unmatchedSample.length
                      ? ` ... (+${result.unmatchedCount - result.unmatchedSample.length} more)`
                      : ''}
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </Modal>
  );
};
