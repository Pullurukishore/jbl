'use client';

import React, { useState, useEffect, useCallback, useMemo } from 'react';
import Link from 'next/link';
import { apiGet, apiPost, getApiBase } from '@/lib/api';
import { getToken } from '@/lib/auth';
import { copyToClipboard } from '@/lib/clipboard';
import { formatIndianDateTime } from '@/lib/date';
import { parseFailureMessage, getStepMeta } from '@/lib/failureReason';
import { Pagination } from '@/components/shared/Pagination';
import { Loader } from '@/components/shared/Loader';
import XLSX from 'xlsx-js-style';
import {
  ArrowLeft,
  AlertTriangle,
  Search,
  RefreshCw,
  FileSpreadsheet,
  Copy,
  Check,
  ExternalLink,
  Clock,
  User as UserIcon,
  Calendar,
  X,
  ShieldAlert,
  Activity,
  Layers,
  CheckCircle2,
  Code2,
} from 'lucide-react';

interface InvalidScanLog {
  id: number;
  entity_number: string;
  activity: string;
  status: 'FAILED' | 'SUCCESS';
  message: string;
  log_date_time: string;
  logged_by: string;
  process_id: string;
  log_type: 'PUT_PROCESS' | 'PICK_PROCESS';
  hu_id?: string | null;
  compartment_number?: number | null;
  user_first_name?: string;
  user_last_name?: string;
  user_id?: string;
  resolved_later?: boolean;
  resolved_at?: string | null;
}

interface InvalidScansResponse {
  data: InvalidScanLog[];
  totalItems: number;
  totalPages: number;
  currentPage: number;
  summary: {
    totalFailed: number;
    uniqueFailedSerials: number;
    todayFailed: number;
    unresolvedFailed?: number;
  };
}

const PAGE_SIZE_OPTIONS = [25, 50, 100, 200, 500];

const PRESET_ACTIVITIES = [
  { value: 'ALL', label: 'All Failure Steps' },
  { value: 'FETCH_DETAILS', label: 'MES History (FETCH_DETAILS)' },
  { value: 'CHECK_STATUS', label: 'Status Check (CHECK_STATUS)' },
  { value: 'PASS_FAIL', label: 'PV / Route (PASS_FAIL)' },
  { value: 'FIND_CSV', label: 'PO File (FIND_CSV)' },
  { value: 'FIND_MODEL', label: 'PO Model (FIND_MODEL)' },
  { value: 'MODEL_FOUND/NOTFOUND', label: 'Model Match (MODEL_FOUND/NOTFOUND)' },
  { value: 'CHECKING_AVAILABILITY', label: 'PO / Slot (CHECKING_AVAILABILITY)' },
  { value: 'CHECK_QTY', label: 'Pick Qty (CHECK_QTY)' },
  { value: 'ALLOCATE', label: 'Tray Slot (ALLOCATE)' },
  { value: 'FILE_GENERATED', label: 'Order File (FILE_GENERATED)' },
];

export default function InvalidScansPage() {
  // Filters & Search
  const [search, setSearch] = useState('');
  const [searchInput, setSearchInput] = useState('');
  const [activityFilter, setActivityFilter] = useState('ALL');
  const [logTypeFilter, setLogTypeFilter] = useState<'ALL' | 'PUT_PROCESS' | 'PICK_PROCESS'>('ALL');
  const [resolutionFilter, setResolutionFilter] = useState<'ALL' | 'UNRESOLVED' | 'RESOLVED'>('ALL');

  // Exact Date & Time Filter state matching Reports page
  const [startDate, setStartDate] = useState('');
  const [startTime, setStartTime] = useState('');
  const [endDate, setEndDate] = useState('');
  const [endTime, setEndTime] = useState('');

  // Table & Pagination state
  const [data, setData] = useState<InvalidScanLog[]>([]);
  const [totalItems, setTotalItems] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<number>(50);
  const [loading, setLoading] = useState(true);

  // Summary counts
  const [summary, setSummary] = useState({
    totalFailed: 0,
    uniqueFailedSerials: 0,
    todayFailed: 0,
  });

  // UI state
  const [copiedSerial, setCopiedSerial] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [expandedRawIds, setExpandedRawIds] = useState<Record<number, boolean>>({});

  const toggleRawMessage = (id: number) => {
    setExpandedRawIds((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  // Combine Start/End Date + Time
  const startDateTime = useMemo(() => {
    if (!startDate) return '';
    return `${startDate}T${startTime || '00:00:00'}`;
  }, [startDate, startTime]);

  const endDateTime = useMemo(() => {
    if (!endDate) return '';
    return `${endDate}T${endTime || '23:59:59'}`;
  }, [endDate, endTime]);

  // Live Date Range Validation & Duration Label (exact match with Reports)
  const dateRangeInfo = useMemo(() => {
    if (!startDate && !endDate) return null;
    if (startDate && endDate) {
      const startMs = new Date(startDateTime).getTime();
      const endMs = new Date(endDateTime).getTime();
      if (isNaN(startMs) || isNaN(endMs)) {
        return { isValid: false, text: 'Invalid date/time format' };
      }
      if (startMs > endMs) {
        return { isValid: false, text: 'Start cannot be after End' };
      }
      const diffMs = endMs - startMs;
      const diffMins = Math.round(diffMs / (1000 * 60));
      const diffHours = (diffMs / (1000 * 60 * 60)).toFixed(1);
      const diffDays = (diffMs / (1000 * 60 * 60 * 24)).toFixed(1);

      if (diffMins < 60) {
        return { isValid: true, text: `${diffMins} min${diffMins !== 1 ? 's' : ''} interval` };
      }
      if (Number(diffHours) < 24) {
        return { isValid: true, text: `${diffHours} hrs interval` };
      }
      return { isValid: true, text: `${diffHours} hrs (${diffDays} days)` };
    }
    if (startDate && !endDate) {
      return { isValid: true, text: `From ${startDate} ${startTime || '00:00:00'} onwards` };
    }
    if (!startDate && endDate) {
      return { isValid: true, text: `Up to ${endDate} ${endTime || '23:59:59'}` };
    }
    return null;
  }, [startDate, startTime, startDateTime, endDate, endTime, endDateTime]);

  // Fetch paginated data
  const fetchData = useCallback(
    async (targetPage = page, targetSize = pageSize, silent = false) => {
      if (dateRangeInfo && !dateRangeInfo.isValid) {
        return;
      }
      try {
        if (!silent) setLoading(true);
        const params = new URLSearchParams();
        params.append('page', String(targetPage));
        params.append('size', String(targetSize));
        if (search) params.append('search', search);
        if (activityFilter !== 'ALL') params.append('activity', activityFilter);
        if (logTypeFilter !== 'ALL') params.append('logType', logTypeFilter);
        if (resolutionFilter !== 'ALL') params.append('resolution', resolutionFilter);
        if (startDateTime) {
          const startParsed = new Date(startDateTime);
          params.append('startDate', isNaN(startParsed.getTime()) ? startDateTime : startParsed.toISOString());
        }
        if (endDateTime) {
          const endParsed = new Date(endDateTime);
          params.append('endDate', isNaN(endParsed.getTime()) ? endDateTime : endParsed.toISOString());
        }

        const res = await apiGet<InvalidScansResponse>(`/log/invalid-scans?${params.toString()}`);
        setData(res.data || []);
        setTotalItems(res.totalItems || 0);
        setTotalPages(res.totalPages || 1);
        if (res.summary) {
          setSummary(res.summary);
        }
      } catch (err) {
        console.error('Failed to fetch invalid scans:', err);
      } finally {
        setLoading(false);
      }
    },
    [page, pageSize, search, activityFilter, logTypeFilter, resolutionFilter, startDateTime, endDateTime, dateRangeInfo]
  );

  // Live debounced search when typing
  useEffect(() => {
    const trimmed = searchInput.trim();
    if (trimmed === search) return;
    const timer = setTimeout(() => {
      setSearch(trimmed);
      setPage(1);
    }, 350);
    return () => clearTimeout(timer);
  }, [searchInput, search]);

  useEffect(() => {
    fetchData(page, pageSize);
  }, [fetchData, page, pageSize]);

  // Search input handler
  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setSearch(searchInput.trim());
    setPage(1);
  };

  const handleClearSearch = () => {
    setSearchInput('');
    setSearch('');
    setPage(1);
  };

  const handleCopySerial = (serial: string, e: React.MouseEvent) => {
    e.stopPropagation();
    copyToClipboard(serial);
    setCopiedSerial(serial);
    setTimeout(() => setCopiedSerial(null), 1500);
  };

  // Full Export to Excel — NO LIMIT (exports all records matching current filter)
  const handleExportExcel = async () => {
    try {
      if (startDateTime && endDateTime && new Date(startDateTime) > new Date(endDateTime)) {
        alert('Invalid date range: Start date/time cannot be after End date/time.');
        return;
      }

      setExporting(true);

      // For large datasets (>10,000 failed scans), stream directly from PostgreSQL cursor to disk
      if (totalItems > 10000) {
        const startParsed = startDateTime ? new Date(startDateTime) : null;
        const endParsed = endDateTime ? new Date(endDateTime) : null;
        const sessionRes = await apiPost<{ downloadId: string; fileName: string }>(
          '/log/invalid-scans/export-session',
          {
            search: search || undefined,
            activity: activityFilter !== 'ALL' ? activityFilter : undefined,
            logType: logTypeFilter,
            resolution: resolutionFilter,
            startDate: startDateTime
              ? (startParsed && !isNaN(startParsed.getTime()) ? startParsed.toISOString() : startDateTime)
              : undefined,
            endDate: endDateTime
              ? (endParsed && !isNaN(endParsed.getTime()) ? endParsed.toISOString() : endDateTime)
              : undefined,
            format: 'xlsx',
          }
        );

        const token = getToken();
        const baseUrl = `${getApiBase()}/log/invalid-scans/download/${encodeURIComponent(sessionRes.downloadId)}`;
        const downloadUrl = token ? `${baseUrl}?id_token=${encodeURIComponent(token)}` : baseUrl;

        const anchor = document.createElement('a');
        anchor.href = downloadUrl;
        anchor.download = sessionRes.fileName;
        anchor.style.display = 'none';
        document.body.appendChild(anchor);
        anchor.click();
        document.body.removeChild(anchor);
        return;
      }

      const params = new URLSearchParams();
      params.append('page', '1');
      params.append('size', 'ALL'); // NO LIMIT: instructs backend to return all matching records!
      if (search) params.append('search', search);
      if (activityFilter !== 'ALL') params.append('activity', activityFilter);
      if (logTypeFilter !== 'ALL') params.append('logType', logTypeFilter);
      if (resolutionFilter !== 'ALL') params.append('resolution', resolutionFilter);
      if (startDateTime) {
        const startParsed = new Date(startDateTime);
        params.append('startDate', isNaN(startParsed.getTime()) ? startDateTime : startParsed.toISOString());
      }
      if (endDateTime) {
        const endParsed = new Date(endDateTime);
        params.append('endDate', isNaN(endParsed.getTime()) ? endDateTime : endParsed.toISOString());
      }

      const res = await apiGet<InvalidScansResponse>(`/log/invalid-scans?${params.toString()}`);
      const logsToExport = res.data || [];

      if (logsToExport.length === 0) {
        alert('No invalid scan records found to export for the selected criteria.');
        return;
      }

      const rows = logsToExport.map((item, idx) => {
        const parsed = parseFailureMessage(item.message, item.activity, item.entity_number);
        const stepMeta = getStepMeta(item.activity);
        const detailParts = [
          parsed.title,
          parsed.summary,
          parsed.missingSteps?.length ? `Steps: ${parsed.missingSteps.join(', ')}` : '',
          parsed.detailChips?.length ? parsed.detailChips.join(' | ') : '',
        ].filter(Boolean);

        return {
          '#': idx + 1,
          'Serial Number': item.entity_number,
          Bin: item.hu_id || '',
          Slot: item.compartment_number != null ? `#${item.compartment_number}` : '',
          'Process Type': item.log_type === 'PUT_PROCESS' ? 'PUT' : 'PICK',
          'Current Status': item.resolved_later ? 'Passed Later' : 'Unresolved',
          'Resolved Date & Time': item.resolved_at ? formatIndianDateTime(item.resolved_at) : '',
          'Failed Verification Step': `${stepMeta.label} (${stepMeta.code})`,
          'Failure Reason (Summary)': detailParts.join(' — '),
          'Recommended Action': parsed.actionHint || '',
          'Raw Failure Message': item.message,
          'Operator ID': item.user_id || item.logged_by,
          'Operator Name': `${item.user_first_name || ''} ${item.user_last_name || ''}`.trim() || 'SYSTEM',
          'Scan Date & Time': formatIndianDateTime(item.log_date_time),
          'Process UUID': item.process_id,
        };
      });

      const workbook = XLSX.utils.book_new();
      const worksheet = XLSX.utils.json_to_sheet(rows);

      // Auto-fit column widths
      worksheet['!cols'] = [
        { wch: 6 },
        { wch: 24 },
        { wch: 14 },
        { wch: 10 },
        { wch: 14 },
        { wch: 16 },
        { wch: 24 },
        { wch: 30 },
        { wch: 56 },
        { wch: 44 },
        { wch: 58 },
        { wch: 16 },
        { wch: 22 },
        { wch: 24 },
        { wch: 38 },
      ];

      XLSX.utils.book_append_sheet(workbook, worksheet, 'Invalid Scans');
      const now = new Date();
      const pad = (n: number) => String(n).padStart(2, '0');
      const dateTag = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}`;
      XLSX.writeFile(workbook, `JBL_Kardex_Invalid_Scans_Full_${dateTag}.xlsx`);
    } catch (err: any) {
      console.error('Export error:', err);
      alert('Failed to generate Excel export.');
    } finally {
      setExporting(false);
    }
  };

  return (
    <div className="invalid-scans-container">
      <style jsx>{`
        .invalid-scans-container {
          padding: 1.5rem 2rem;
          background: #f8fafc;
          min-height: 100vh;
        }

        /* Top Header */
        .page-header {
          display: flex;
          align-items: center;
          justify-content: space-between;
          flex-wrap: wrap;
          gap: 1rem;
          margin-bottom: 1.5rem;
        }

        .header-title-group {
          display: flex;
          align-items: center;
          gap: 1rem;
        }

        .btn-back {
          display: inline-flex;
          align-items: center;
          gap: 6px;
          background: #ffffff;
          border: 1px solid #e2e8f0;
          color: #475569;
          padding: 6px 12px;
          border-radius: 8px;
          font-size: 13px;
          font-weight: 700;
          text-decoration: none;
          transition: all 0.15s ease;
        }

        .btn-back:hover {
          background: #f1f5f9;
          color: #0f172a;
          border-color: #cbd5e1;
        }

        .page-title {
          font-size: 22px;
          font-weight: 800;
          color: #0f172a;
          letter-spacing: -0.3px;
          margin: 0;
          display: flex;
          align-items: center;
          gap: 8px;
        }

        .page-subtitle {
          font-size: 13px;
          color: #64748b;
          margin-top: 2px;
        }

        .header-actions {
          display: flex;
          align-items: center;
          gap: 8px;
        }

        .btn-action {
          display: inline-flex;
          align-items: center;
          gap: 6px;
          padding: 7px 14px;
          border-radius: 8px;
          font-size: 13px;
          font-weight: 700;
          cursor: pointer;
          transition: all 0.15s ease;
        }

        .btn-refresh {
          background: #ffffff;
          border: 1px solid #e2e8f0;
          color: #475569;
        }

        .btn-refresh:hover {
          background: #f1f5f9;
          color: #0f172a;
        }

        .btn-excel {
          background: linear-gradient(135deg, #059669 0%, #047857 100%);
          border: 1px solid #047857;
          color: #ffffff;
          box-shadow: 0 2px 4px rgba(5, 150, 105, 0.2);
        }

        .btn-excel:hover {
          background: linear-gradient(135deg, #047857 0%, #065f46 100%);
        }

        /* KPI Cards Grid */
        .kpi-grid {
          display: grid;
          grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
          gap: 1rem;
          margin-bottom: 1.5rem;
        }

        .kpi-card {
          background: #ffffff;
          border: 1.5px solid #e2e8f0;
          border-radius: 12px;
          padding: 1.15rem 1.25rem;
          display: flex;
          align-items: center;
          justify-content: space-between;
          box-shadow: 0 1px 3px rgba(0, 0, 0, 0.04);
        }

        .kpi-label {
          font-size: 12px;
          font-weight: 700;
          color: #64748b;
          text-transform: uppercase;
          letter-spacing: 0.5px;
        }

        .kpi-value {
          font-size: 28px;
          font-weight: 800;
          margin-top: 4px;
          line-height: 1;
        }

        .kpi-icon-pill {
          width: 44px;
          height: 44px;
          border-radius: 10px;
          display: flex;
          align-items: center;
          justify-content: center;
        }

        /* Filter Toolbar Card */
        .filter-card {
          background: #ffffff;
          border: 1.5px solid #e2e8f0;
          border-radius: 12px;
          padding: 1.1rem 1.25rem;
          margin-bottom: 1.25rem;
          box-shadow: 0 1px 3px rgba(0, 0, 0, 0.04);
          display: flex;
          flex-direction: column;
          gap: 12px;
        }

        .filter-row-1 {
          display: flex;
          align-items: center;
          justify-content: space-between;
          flex-wrap: wrap;
          gap: 12px;
        }

        .search-box {
          position: relative;
          flex: 1;
          max-width: 420px;
          min-width: 240px;
        }

        .search-icon-pos {
          position: absolute;
          left: 12px;
          top: 50%;
          transform: translateY(-50%);
          color: #94a3b8;
        }

        .search-input {
          width: 100%;
          padding: 8px 36px 8px 36px;
          border-radius: 8px;
          border: 1.5px solid #cbd5e1;
          font-size: 13px;
          font-weight: 600;
          color: #0f172a;
          outline: none;
          transition: border-color 0.15s ease;
        }

        .search-input:focus {
          border-color: #2563eb;
          box-shadow: 0 0 0 3px rgba(37, 99, 235, 0.12);
        }

        .search-clear-btn {
          position: absolute;
          right: 10px;
          top: 50%;
          transform: translateY(-50%);
          border: none;
          background: transparent;
          color: #94a3b8;
          cursor: pointer;
        }

        .filter-selects-group {
          display: flex;
          align-items: center;
          gap: 8px;
          flex-wrap: wrap;
        }

        .filter-select {
          padding: 7px 12px;
          border-radius: 8px;
          border: 1.5px solid #cbd5e1;
          font-size: 12.5px;
          font-weight: 600;
          color: #334155;
          background: #ffffff;
          outline: none;
        }

        /* Date & Time Range Filter styling matching Reports */
        .datetime-filter-row {
          display: flex;
          align-items: center;
          flex-wrap: wrap;
          gap: 10px;
          padding-top: 10px;
          border-top: 1px dashed #e2e8f0;
        }

        .datetime-filter-label {
          display: inline-flex;
          align-items: center;
          gap: 5px;
          font-size: 12px;
          font-weight: 700;
          color: #475569;
          white-space: nowrap;
        }

        .datetime-filter-container {
          display: flex;
          align-items: center;
          gap: 8px;
          flex-wrap: wrap;
        }

        .datetime-slot {
          display: flex;
          align-items: center;
          background: #ffffff;
          border: 1px solid #cbd5e1;
          border-radius: 8px;
          height: 33px;
          overflow: hidden;
          box-shadow: 0 1px 2px rgba(0, 0, 0, 0.04);
        }

        .datetime-slot:focus-within {
          border-color: #2563eb;
          box-shadow: 0 0 0 2px rgba(37, 99, 235, 0.15);
        }

        .datetime-slot-tag {
          font-size: 0.65rem;
          font-weight: 800;
          color: #64748b;
          background: #f1f5f9;
          padding: 0 7px;
          height: 100%;
          display: flex;
          align-items: center;
          border-right: 1px solid #e2e8f0;
          letter-spacing: 0.5px;
          user-select: none;
        }

        .dt-date-input {
          border: none;
          outline: none;
          font-family: inherit;
          font-size: 0.775rem;
          font-weight: 600;
          color: #0f172a;
          background: transparent;
          padding: 0 6px;
          cursor: pointer;
          color-scheme: light;
        }

        .dt-time-divider {
          display: flex;
          align-items: center;
          padding: 0 4px;
          border-left: 1px solid #e2e8f0;
          background: #fafafa;
          height: 100%;
        }

        .dt-time-input {
          border: none;
          outline: none;
          font-family: inherit;
          font-size: 0.725rem;
          font-weight: 600;
          color: #334155;
          background: transparent;
          padding: 0 4px;
          cursor: pointer;
          color-scheme: light;
          font-variant-numeric: tabular-nums;
          width: 90px;
          min-width: 86px;
        }

        .dt-now-btn {
          background: #eff6ff;
          border: none;
          border-left: 1px solid #bfdbfe;
          color: #1d4ed8;
          font-size: 0.68rem;
          font-weight: 700;
          padding: 0 8px;
          height: 100%;
          cursor: pointer;
          transition: all 0.15s ease;
          display: flex;
          align-items: center;
          white-space: nowrap;
        }

        .dt-now-btn:hover {
          background: #dbeafe;
          color: #1e40af;
        }

        .datetime-range-arrow {
          color: #94a3b8;
          font-size: 0.85rem;
          font-weight: 700;
          user-select: none;
        }

        .dt-clear-btn {
          background: #f8fafc;
          border: 1px solid #e2e8f0;
          color: #64748b;
          font-size: 0.725rem;
          font-weight: 600;
          padding: 0 8px;
          height: 33px;
          border-radius: 7px;
          cursor: pointer;
          display: flex;
          align-items: center;
          gap: 4px;
          transition: all 0.15s ease;
          white-space: nowrap;
        }

        .dt-clear-btn:hover {
          background: #fef2f2;
          border-color: #fecaca;
          color: #dc2626;
        }

        .date-range-badge {
          display: inline-flex;
          align-items: center;
          gap: 4px;
          font-size: 0.725rem;
          font-weight: 600;
          padding: 3px 8px;
          border-radius: 6px;
          height: 28px;
          box-sizing: border-box;
          white-space: nowrap;
        }

        .date-range-badge.valid {
          background: #ecfdf5;
          color: #047857;
          border: 1px solid #a7f3d0;
        }

        .date-range-badge.invalid {
          background: #fff1f2;
          color: #be123c;
          border: 1px solid #fecdd3;
        }

        .records-count-chip {
          font-size: 0.75rem;
          color: #64748b;
          font-weight: 700;
          margin-left: auto;
          background: #f1f5f9;
          padding: 5px 10px;
          border-radius: 6px;
        }

        /* Table Card */
        .table-card {
          background: #ffffff;
          border: 1.5px solid #e2e8f0;
          border-radius: 12px;
          overflow: hidden;
          box-shadow: 0 1px 3px rgba(0, 0, 0, 0.04);
        }

        .table-responsive {
          width: 100%;
          overflow-x: auto;
        }

        .data-table {
          width: 100%;
          border-collapse: collapse;
          text-align: left;
        }

        .data-table thead tr {
          background: #f8fafc;
          border-bottom: 1.5px solid #e2e8f0;
        }

        .data-table th {
          padding: 10px 14px;
          font-size: 11.5px;
          font-weight: 800;
          text-transform: uppercase;
          color: #475569;
          letter-spacing: 0.4px;
          white-space: nowrap;
        }

        .data-table tbody tr {
          border-bottom: 1px solid #f1f5f9;
          transition: background 0.12s ease;
        }

        .data-table tbody tr:hover {
          background: #f8fafc;
        }

        .data-table td {
          padding: 11px 14px;
          font-size: 13px;
          vertical-align: middle;
        }

        .serial-text {
          font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
          font-weight: 800;
          font-size: 13.5px;
          color: #0f172a;
          text-decoration: none;
        }

        .serial-text:hover {
          color: #2563eb;
          text-decoration: underline;
        }

        :global(a.bin-chip) {
          display: inline-flex;
          align-items: center;
          padding: 3px 8px;
          border-radius: 6px;
          background: #eff6ff;
          border: 1px solid #bfdbfe;
          color: #1d4ed8;
          font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
          font-size: 11.5px;
          font-weight: 800;
          text-decoration: none;
          white-space: nowrap;
        }

        :global(a.bin-chip:hover) {
          background: #dbeafe;
          border-color: #93c5fd;
          color: #1e40af;
        }

        .slot-chip {
          display: inline-flex;
          align-items: center;
          padding: 3px 8px;
          border-radius: 6px;
          background: #f1f5f9;
          border: 1px solid #cbd5e1;
          color: #0f172a;
          font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
          font-size: 11.5px;
          font-weight: 800;
          white-space: nowrap;
        }

        /* Step Badges */
        .step-badge {
          display: inline-flex;
          align-items: center;
          gap: 4px;
          padding: 3px 8px;
          border-radius: 6px;
          font-size: 11px;
          font-weight: 800;
          letter-spacing: 0.3px;
        }

        .step-status {
          background: #fee2e2;
          color: #b91c1c;
          border: 1px solid #fca5a5;
        }

        .step-passfail {
          background: #fef3c7;
          color: #b45309;
          border: 1px solid #fcd34d;
        }

        .step-csv {
          background: #e0e7ff;
          color: #4338ca;
          border: 1px solid #c7d2fe;
        }

        .step-model {
          background: #ffedd5;
          color: #c2410c;
          border: 1px solid #fed7aa;
        }

        .step-avail {
          background: #f3e8ff;
          color: #7e22ce;
          border: 1px solid #e9d5ff;
        }

        .step-default {
          background: #f1f5f9;
          color: #475569;
          border: 1px solid #cbd5e1;
        }

        .message-cell {
          max-width: 440px;
          min-width: 260px;
          display: flex;
          flex-direction: column;
          gap: 4px;
          word-break: break-word;
        }

        .reason-top-line {
          display: flex;
          align-items: center;
          flex-wrap: wrap;
          gap: 6px;
          line-height: 1.35;
        }

        .reason-title {
          font-size: 12.5px;
          font-weight: 800;
          color: #991b1b;
        }

        .reason-summary {
          font-size: 12px;
          font-weight: 500;
          color: #475569;
        }

        .missing-step-chip {
          display: inline-flex;
          align-items: center;
          padding: 1px 7px;
          border-radius: 5px;
          background: #fef2f2;
          border: 1px solid #fecaca;
          color: #b91c1c;
          font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
          font-size: 11px;
          font-weight: 700;
        }

        .detail-chip {
          display: inline-flex;
          align-items: center;
          padding: 1px 7px;
          border-radius: 5px;
          background: #f1f5f9;
          border: 1px solid #cbd5e1;
          color: #334155;
          font-size: 11px;
          font-weight: 700;
        }

        .raw-toggle-btn {
          display: inline-flex;
          align-items: center;
          gap: 3px;
          margin-left: auto;
          padding: 1px 6px;
          border-radius: 4px;
          border: 1px solid #e2e8f0;
          background: #f8fafc;
          color: #64748b;
          font-size: 10.5px;
          font-weight: 700;
          cursor: pointer;
          transition: all 0.12s ease;
        }

        .raw-toggle-btn:hover {
          background: #f1f5f9;
          color: #0f172a;
          border-color: #cbd5e1;
        }

        .raw-message-box {
          margin-top: 2px;
          padding: 5px 8px;
          border-radius: 6px;
          background: #f8fafc;
          border: 1px dashed #cbd5e1;
          font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
          font-size: 11px;
          color: #475569;
          line-height: 1.35;
          word-break: break-all;
        }

        .outcome-badge {
          display: inline-flex;
          align-items: center;
          gap: 4px;
          padding: 2px 8px;
          border-radius: 999px;
          font-size: 11px;
          font-weight: 800;
          white-space: nowrap;
        }

        .outcome-resolved {
          background: #dcfce7;
          color: #15803d;
          border: 1px solid #bbf7d0;
        }

        .outcome-unresolved {
          background: #fee2e2;
          color: #b91c1c;
          border: 1px solid #fecaca;
        }

        .log-link-btn {
          display: inline-flex;
          align-items: center;
          gap: 4px;
          padding: 4px 9px;
          border-radius: 6px;
          border: 1px solid #cbd5e1;
          background: #ffffff;
          color: #0f172a;
          font-size: 11.5px;
          font-weight: 700;
          text-decoration: none;
          white-space: nowrap;
          flex-shrink: 0;
          transition: all 0.15s ease;
        }

        .log-link-btn:hover {
          background: #f1f5f9;
          border-color: #94a3b8;
          color: #2563eb;
        }

        .empty-box {
          padding: 3.5rem 1rem;
          text-align: center;
          color: #64748b;
        }
      `}</style>

      {/* Header */}
      <div className="page-header">
        <div className="header-title-group">
          <Link href="/app/dashboard" className="btn-back">
            <ArrowLeft size={15} /> Dashboard
          </Link>
          <div>
            <h1 className="page-title">
              <ShieldAlert size={24} className="text-danger" /> Invalid &amp; Failed Scans Audit
            </h1>
            <div className="page-subtitle">
              Trace log of all serial numbers rejected during MES trace routing, PO verification, or Kardex checks
            </div>
          </div>
        </div>

        <div className="header-actions">
          <button
            type="button"
            className="btn-action btn-refresh"
            onClick={() => fetchData(page, pageSize)}
            disabled={loading}
          >
            <RefreshCw size={14} className={loading ? 'spin' : ''} /> Refresh
          </button>

          <button
            type="button"
            className="btn-action btn-excel"
            onClick={handleExportExcel}
            disabled={exporting || totalItems === 0}
            title="Download full Excel report with no row limits"
          >
            <FileSpreadsheet size={15} />
            {exporting
              ? 'Exporting All Records...'
              : totalItems > 0
              ? `Export All (${totalItems.toLocaleString()} records)`
              : 'Export Excel (.xlsx)'}
          </button>
        </div>
      </div>

      {/* KPI Cards */}
      <div className="kpi-grid">
        <div className="kpi-card">
          <div>
            <div className="kpi-label">Total Invalid Scans</div>
            <div className="kpi-value text-danger">{summary.totalFailed.toLocaleString()}</div>
          </div>
          <div className="kpi-icon-pill" style={{ background: '#fee2e2', color: '#dc2626' }}>
            <AlertTriangle size={22} />
          </div>
        </div>

        <div className="kpi-card">
          <div>
            <div className="kpi-label">Unique Failed Serials</div>
            <div className="kpi-value" style={{ color: '#d97706' }}>
              {summary.uniqueFailedSerials.toLocaleString()}
            </div>
          </div>
          <div className="kpi-icon-pill" style={{ background: '#fef3c7', color: '#d97706' }}>
            <Layers size={22} />
          </div>
        </div>

        <div className="kpi-card">
          <div>
            <div className="kpi-label">Failed Today</div>
            <div className="kpi-value" style={{ color: summary.todayFailed > 0 ? '#e11d48' : '#64748b' }}>
              {summary.todayFailed.toLocaleString()}
            </div>
          </div>
          <div className="kpi-icon-pill" style={{ background: '#ffe4e6', color: '#e11d48' }}>
            <Clock size={22} />
          </div>
        </div>

        <div className="kpi-card">
          <div>
            <div className="kpi-label">Current Page Count</div>
            <div className="kpi-value text-primary">{data.length}</div>
          </div>
          <div className="kpi-icon-pill" style={{ background: '#eff6ff', color: '#2563eb' }}>
            <Activity size={22} />
          </div>
        </div>
      </div>

      {/* Filter Card */}
      <div className="filter-card">
        {/* Row 1: Search + Process Type + Step Filter */}
        <div className="filter-row-1">
          {/* Search Box */}
          <form onSubmit={handleSearchSubmit} className="search-box">
            <Search size={16} className="search-icon-pos" />
            <input
              type="text"
              className="search-input"
              placeholder="Search Serial, Bin ID, or Failure message..."
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
            />
            {searchInput && (
              <button type="button" className="search-clear-btn" onClick={handleClearSearch}>
                <X size={14} />
              </button>
            )}
          </form>

          {/* Filter Selects */}
          <div className="filter-selects-group">
            {/* Process Filter */}
            <select
              className="filter-select"
              value={logTypeFilter}
              onChange={(e) => {
                setLogTypeFilter(e.target.value as 'ALL' | 'PUT_PROCESS' | 'PICK_PROCESS');
                setPage(1);
              }}
            >
              <option value="ALL">All Processes (PUT &amp; PICK)</option>
              <option value="PUT_PROCESS">PUT Process Only</option>
              <option value="PICK_PROCESS">PICK Process Only</option>
            </select>

            {/* Activity Step Filter */}
            <select
              className="filter-select"
              value={activityFilter}
              onChange={(e) => {
                setActivityFilter(e.target.value);
                setPage(1);
              }}
            >
              {PRESET_ACTIVITIES.map((act) => (
                <option key={act.value} value={act.value}>
                  {act.label}
                </option>
              ))}
            </select>

            {/* Current Resolution Status Filter */}
            <select
              className="filter-select"
              value={resolutionFilter}
              onChange={(e) => {
                setResolutionFilter(e.target.value as 'ALL' | 'UNRESOLVED' | 'RESOLVED');
                setPage(1);
              }}
            >
              <option value="ALL">All Status (Audit Log)</option>
              <option value="UNRESOLVED">Unresolved Only</option>
              <option value="RESOLVED">Passed Later Only</option>
            </select>
          </div>
        </div>

        {/* Row 2: Exact Date & Time Range Controls (matching Reports page) */}
        <div className="datetime-filter-row">
          <span className="datetime-filter-label">
            <Calendar size={13} className="text-secondary" />
            <span>Scan Date &amp; Time:</span>
          </span>

          <div className="datetime-filter-container">
            {/* FROM BLOCK */}
            <div className="datetime-slot">
              <span className="datetime-slot-tag">FROM</span>
              <input
                type="date"
                className="dt-date-input"
                value={startDate}
                onChange={(e) => {
                  const val = e.target.value;
                  setStartDate(val);
                  if (val && !startTime) setStartTime('00:00:00');
                  if (!val) setStartTime('');
                  setPage(1);
                }}
                title="Scan Start Date"
              />
              <div className="dt-time-divider">
                <input
                  type="time"
                  step="1"
                  className="dt-time-input"
                  value={startTime}
                  onChange={(e) => {
                    setStartTime(e.target.value);
                    setPage(1);
                  }}
                  title="Scan Start Time (HH:MM:SS)"
                />
              </div>
            </div>

            <span className="datetime-range-arrow">→</span>

            {/* TO BLOCK */}
            <div className="datetime-slot">
              <span className="datetime-slot-tag">TO</span>
              <input
                type="date"
                className="dt-date-input"
                value={endDate}
                onChange={(e) => {
                  const val = e.target.value;
                  setEndDate(val);
                  if (val && !endTime) setEndTime('23:59:59');
                  if (!val) setEndTime('');
                  setPage(1);
                }}
                title="Scan End Date"
              />
              <div className="dt-time-divider">
                <input
                  type="time"
                  step="1"
                  className="dt-time-input"
                  value={endTime}
                  onChange={(e) => {
                    setEndTime(e.target.value);
                    setPage(1);
                  }}
                  title="Scan End Time (HH:MM:SS)"
                />
              </div>
              <button
                type="button"
                className="dt-now-btn"
                onClick={() => {
                  const now = new Date();
                  const pad = (n: number) => String(n).padStart(2, '0');
                  const todayStr = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
                  const nowTimeStr = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
                  setEndDate(todayStr);
                  setEndTime(nowTimeStr);
                  if (!startDate) {
                    setStartDate(todayStr);
                    setStartTime('00:00:00');
                  }
                  setPage(1);
                }}
                title="Set End Date & Time to Right Now"
              >
                Now
              </button>
            </div>

            {(startDate || endDate) && (
              <button
                type="button"
                className="dt-clear-btn"
                onClick={() => {
                  setStartDate('');
                  setStartTime('');
                  setEndDate('');
                  setEndTime('');
                  setPage(1);
                }}
                title="Clear Date & Time Filter"
              >
                <X size={12} />
                <span>Clear</span>
              </button>
            )}

            {dateRangeInfo && (
              <span className={`date-range-badge ${dateRangeInfo.isValid ? 'valid' : 'invalid'}`}>
                {dateRangeInfo.isValid ? <Clock size={11} /> : <AlertTriangle size={11} />}
                <span>{dateRangeInfo.text}</span>
              </span>
            )}
          </div>

          <span className="records-count-chip">
            Showing {data.length} of {totalItems.toLocaleString()} records
          </span>
        </div>
      </div>

      {/* Data Table */}
      <div className="table-card">
        {loading ? (
          <div className="empty-box">
            <Loader />
            <div className="mt-2 text-muted fw-bold">Loading invalid scans data...</div>
          </div>
        ) : data.length === 0 ? (
          <div className="empty-box">
            <CheckCircle2 size={40} className="text-success mb-2" />
            <div style={{ fontSize: '16px', fontWeight: 800, color: '#0f172a' }}>
              No Invalid Scans Found
            </div>
            <div style={{ fontSize: '13px', color: '#64748b', marginTop: '4px' }}>
              All scans matching the current criteria were successfully validated or no failures have occurred.
            </div>
          </div>
        ) : (
          <div className="table-responsive">
            <table className="data-table">
              <thead>
                <tr>
                  <th style={{ width: '45px' }}>#</th>
                  <th>Serial Number</th>
                  <th>Bin</th>
                  <th>Slot</th>
                  <th>Process</th>
                  <th>Failed Step</th>
                  <th>Failure Reason &amp; Error Details</th>
                  <th>Status</th>
                  <th>Scanned By</th>
                  <th>Date &amp; Time</th>
                  <th className="text-end">Actions</th>
                </tr>
              </thead>
              <tbody>
                {data.map((item, idx) => {
                  const rowNumber = (page - 1) * pageSize + idx + 1;
                  const operatorName =
                    `${item.user_first_name || ''} ${item.user_last_name || ''}`.trim() ||
                    item.user_id ||
                    item.logged_by ||
                    'SYSTEM';
                  const stepMeta = getStepMeta(item.activity);
                  const parsedReason = parseFailureMessage(item.message, item.activity, item.entity_number);
                  const isRawExpanded = !!expandedRawIds[item.id];
                  const showRawToggle =
                    !!item.message &&
                    parsedReason.rawMessage.toLowerCase() !== parsedReason.summary.toLowerCase();

                  return (
                    <tr key={item.id}>
                      <td style={{ color: '#94a3b8', fontWeight: 600, fontSize: '12px' }}>
                        {rowNumber}
                      </td>

                      {/* Serial Number */}
                      <td>
                        <div className="d-flex align-items-center gap-1">
                          <Link
                            href={`/app/logs/${encodeURIComponent(item.entity_number)}`}
                            className="serial-text"
                            title="Click to view full serial lifecycle log"
                          >
                            {item.entity_number}
                          </Link>
                          <button
                            type="button"
                            className="btn btn-sm p-1 border-0 text-muted"
                            onClick={(e) => handleCopySerial(item.entity_number, e)}
                            title={copiedSerial === item.entity_number ? 'Copied!' : 'Copy Serial'}
                          >
                            {copiedSerial === item.entity_number ? (
                              <Check size={13} className="text-success" />
                            ) : (
                              <Copy size={13} className="text-secondary" />
                            )}
                          </button>
                        </div>
                      </td>

                      {/* Bin */}
                      <td>
                        {item.hu_id ? (
                          <Link
                            href={`/app/bins/${encodeURIComponent(item.hu_id)}`}
                            className="bin-chip"
                            title={`Open layout for Bin ${item.hu_id}`}
                          >
                            {item.hu_id}
                          </Link>
                        ) : (
                          <span className="text-muted" style={{ fontSize: '12px' }}>—</span>
                        )}
                      </td>

                      {/* Slot */}
                      <td>
                        {item.compartment_number != null ? (
                          <span className="slot-chip" title={`Compartment / Slot #${item.compartment_number}`}>
                            #{item.compartment_number}
                          </span>
                        ) : (
                          <span className="text-muted" style={{ fontSize: '12px' }}>—</span>
                        )}
                      </td>

                      {/* Process Type */}
                      <td>
                        <span
                          className="badge"
                          style={{
                            background: item.log_type === 'PUT_PROCESS' ? '#eff6ff' : '#fffbeb',
                            color: item.log_type === 'PUT_PROCESS' ? '#1d4ed8' : '#b45309',
                            border: `1px solid ${item.log_type === 'PUT_PROCESS' ? '#bfdbfe' : '#fde68a'}`,
                            fontSize: '11px',
                            fontWeight: 800,
                          }}
                        >
                          {item.log_type === 'PUT_PROCESS' ? 'PUT' : 'PICK'}
                        </span>
                      </td>

                      {/* Failed Step */}
                      <td>
                        <span
                          className={`step-badge ${stepMeta.badgeClass}`}
                          title={`Raw Step: ${stepMeta.code}`}
                        >
                          <AlertTriangle size={11} />
                          <span>{stepMeta.label}</span>
                        </span>
                      </td>

                      {/* Failure Reason */}
                      <td>
                        <div className="message-cell" title={parsedReason.actionHint || undefined}>
                          <div className="reason-top-line">
                            <span className="reason-title">{parsedReason.title}</span>
                            {parsedReason.missingSteps?.map((step) => (
                              <span key={step} className="missing-step-chip" title="Pending or failed MES step">
                                {step}
                              </span>
                            ))}
                            {parsedReason.detailChips?.map((chip) => (
                              <span key={chip} className="detail-chip">
                                {chip}
                              </span>
                            ))}
                            {!parsedReason.missingSteps?.length && !parsedReason.detailChips?.length && (
                              <span className="reason-summary">— {parsedReason.summary}</span>
                            )}
                            {showRawToggle && (
                              <button
                                type="button"
                                className="raw-toggle-btn"
                                onClick={() => toggleRawMessage(item.id)}
                                title="Toggle original raw MES/API log message"
                              >
                                <Code2 size={10} />
                                <span>{isRawExpanded ? 'Hide' : 'Raw'}</span>
                              </button>
                            )}
                          </div>

                          {isRawExpanded && (
                            <div className="raw-message-box">{parsedReason.rawMessage}</div>
                          )}
                        </div>
                      </td>

                      {/* Current Status */}
                      <td>
                        {item.resolved_later ? (
                          <span
                            className="outcome-badge outcome-resolved"
                            title={
                              item.resolved_at
                                ? `Passed on retry at ${formatIndianDateTime(item.resolved_at)}`
                                : 'Passed on a subsequent scan'
                            }
                          >
                            <CheckCircle2 size={11} />
                            <span>Passed Later</span>
                          </span>
                        ) : (
                          <span
                            className="outcome-badge outcome-unresolved"
                            title="No successful retry recorded after this failure"
                          >
                            <AlertTriangle size={11} />
                            <span>Unresolved</span>
                          </span>
                        )}
                      </td>

                      {/* Operator */}
                      <td>
                        <div className="d-flex align-items-center gap-1" style={{ fontSize: '12.5px', fontWeight: 600 }}>
                          <UserIcon size={13} className="text-secondary flex-shrink-0" />
                          <span className="text-dark">{operatorName}</span>
                        </div>
                      </td>

                      {/* Date & Time */}
                      <td style={{ whiteSpace: 'nowrap' }}>
                        <div className="d-flex align-items-center gap-1" style={{ fontSize: '12px', fontWeight: 600 }}>
                          <Clock size={12} className="text-muted flex-shrink-0" />
                          <span className="text-dark">{formatIndianDateTime(item.log_date_time)}</span>
                        </div>
                      </td>

                      {/* Action Link */}
                      <td className="text-end">
                        <Link
                          href={`/app/logs/${encodeURIComponent(item.entity_number)}?processId=${encodeURIComponent(item.process_id)}`}
                          className="log-link-btn"
                          title="View logs for this specific invalid scan"
                        >
                          <span>Full Log</span>
                          <ExternalLink size={11} />
                        </Link>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Pagination Bar with Page Size selection matching Reports */}
      <div className="mt-3">
        <Pagination
          currentPage={page}
          totalPages={totalPages}
          onPageChange={(p) => setPage(p)}
          totalItems={totalItems}
          pageSize={pageSize}
          onPageSizeChange={(newSize) => {
            setPageSize(newSize);
            setPage(1);
          }}
          pageSizeOptions={PAGE_SIZE_OPTIONS}
          showQuickJumper={true}
        />
      </div>
    </div>
  );
}
