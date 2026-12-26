'use client';

import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import Link from 'next/link';
import { apiGet, apiPost, getApiBase } from '@/lib/api';
import { getToken } from '@/lib/auth';
import { copyToClipboard as copyUtil } from '@/lib/clipboard';
import { formatIndianDate, formatIndianDateTime } from '@/lib/date';
import {
  ShiftId,
  DatePreset,
  SHIFT_DEFINITIONS,
  SHIFT_OPTIONS,
  formatDateInputValue,
  formatTimeInputValue,
  parseLocalDateInput,
  isSingleShiftWindow,
  computePresetSelection,
  computeShiftSelection,
  computeCurrentShiftSelection,
  getClientTimeZone,
} from '@/lib/shift';
import {
  AgingStats,
  SerialAgingItem,
  SerialAgingResponse,
  AgeBucket,
  KanbanSlaStatus,
  BinFilterOption,
  AgingBinsResponse,
} from '@/types/report';
import { BinFilterCombobox, BinMatchMode } from '@/components/reports/BinFilterCombobox';
import { ReportsTabBar } from '@/components/reports/ReportsTabBar';
import { Pagination } from '@/components/shared/Pagination';
import { Loader } from '@/components/shared/Loader';
import { EmptyState } from '@/components/shared/EmptyState';
import {
  FileBarChart,
  Search,
  RefreshCw,
  Download,
  Clock,
  CheckCircle2,
  Copy,
  Check,
  Calendar,
  Box,
  ExternalLink,
  Package,
  Boxes,
  RotateCcw,
  AlertCircle,
  AlertTriangle,
  ShieldAlert,
  X,
  ArrowUpDown,
  Filter,
  ShieldCheck,
  Zap,
  Barcode,
  Tag,
  ArrowDownRight,
  ArrowUpRight,
  User,
  ChevronDown,
  FileSpreadsheet,
  FileText,
} from 'lucide-react';
import XLSX from 'xlsx-js-style';

function renderProcessBadge(status?: string | null) {
  if (!status) return <span className="text-muted">-</span>;
  const s = status.toUpperCase().replace('_', '-');

  if (s.includes('RTN')) {
    return (
      <span
        className="badge rounded-pill d-inline-flex align-items-center gap-1 shadow-sm"
        style={{
          backgroundColor: '#fef2f2',
          color: '#b91c1c',
          border: '1px solid #fecaca',
          fontWeight: 700,
          fontSize: '11px',
          letterSpacing: '0.3px',
          padding: '3px 8px',
        }}
        title="Kanban Return Flow"
      >
        <span
          style={{
            width: '6px',
            height: '6px',
            borderRadius: '50%',
            backgroundColor: '#dc2626',
            display: 'inline-block',
          }}
        />
        {status}
      </span>
    );
  }

  if (s.includes('OUT')) {
    return (
      <span
        className="badge rounded-pill d-inline-flex align-items-center gap-1 shadow-sm"
        style={{
          backgroundColor: '#fff7ed',
          color: '#c2410c',
          border: '1px solid #fed7aa',
          fontWeight: 700,
          fontSize: '11px',
          letterSpacing: '0.3px',
          padding: '3px 8px',
        }}
        title="Kanban Outbound Flow"
      >
        <span
          style={{
            width: '6px',
            height: '6px',
            borderRadius: '50%',
            backgroundColor: '#ea580c',
            display: 'inline-block',
          }}
        />
        {status}
      </span>
    );
  }

  if (s.includes('KANBAN') || s.includes('IN')) {
    return (
      <span
        className="badge rounded-pill d-inline-flex align-items-center gap-1 shadow-sm"
        style={{
          backgroundColor: '#eff6ff',
          color: '#1d4ed8',
          border: '1px solid #bfdbfe',
          fontWeight: 700,
          fontSize: '11px',
          letterSpacing: '0.3px',
          padding: '3px 8px',
        }}
        title="Kanban Inbound Flow"
      >
        <span
          style={{
            width: '6px',
            height: '6px',
            borderRadius: '50%',
            backgroundColor: '#2563eb',
            display: 'inline-block',
          }}
        />
        {status}
      </span>
    );
  }

  return (
    <span
      className="badge rounded-pill d-inline-flex align-items-center gap-1 shadow-sm"
      style={{
        backgroundColor: '#f1f5f9',
        color: '#475569',
        border: '1px solid #cbd5e1',
        fontWeight: 600,
        fontSize: '11px',
        padding: '3px 8px',
      }}
      title="Standard Put Flow"
    >
      <span
        style={{
          width: '6px',
          height: '6px',
          borderRadius: '50%',
          backgroundColor: '#64748b',
          display: 'inline-block',
        }}
      />
      {status || 'PUT'}
    </span>
  );
}

export default function ReportsPage() {
  // Stats
  const [stats, setStats] = useState<AgingStats | null>(null);
  const [statsLoading, setStatsLoading] = useState(true);
  const [lastRefreshed, setLastRefreshed] = useState<string>('');

  // Table Data
  const [data, setData] = useState<SerialAgingItem[]>([]);
  const [tableLoading, setTableLoading] = useState(true);
  const [tableError, setTableError] = useState<string | null>(null);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(100);
  const [totalPages, setTotalPages] = useState(1);
  const [totalItems, setTotalItems] = useState(0);
  const reqSeqRef = useRef(0);

  // Filters
  const [searchQuery, setSearchQuery] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [modelNumber, setModelNumber] = useState('');
  const [debouncedModel, setDebouncedModel] = useState('');
  const [binId, setBinId] = useState('');
  const [debouncedBinId, setDebouncedBinId] = useState('');
  const [binMatchMode, setBinMatchMode] = useState<BinMatchMode>('partial');
  const [binsList, setBinsList] = useState<BinFilterOption[]>([]);
  const [binsLoading, setBinsLoading] = useState(false);
  const [unassignedTotalCount, setUnassignedTotalCount] = useState(0);
  const [unassignedActiveCount, setUnassignedActiveCount] = useState(0);
  const [scannedBy, setScannedBy] = useState('');
  const [debouncedScannedBy, setDebouncedScannedBy] = useState('');
  const [operatorsList, setOperatorsList] = useState<string[]>(['Admin']);
  const [pickStatus, setPickStatus] = useState<string>('ALL'); // Default: 'ALL' (All Statuses)
  const [processStatus, setProcessStatus] = useState<string>('ALL'); // 'ALL', 'KANBAN-IN', 'KANBAN-RTN', 'KANBAN-OUT'
  const [ageBucket, setAgeBucket] = useState<AgeBucket>('ALL');
  const [startDate, setStartDate] = useState('');
  const [startTime, setStartTime] = useState('');
  const [endDate, setEndDate] = useState('');
  const [endTime, setEndTime] = useState('');
  const [datePreset, setDatePreset] = useState<DatePreset>('all');
  const [shiftFilter, setShiftFilter] = useState<ShiftId>('ALL');

  // Sorting
  const [sortField, setSortField] = useState<string>('scanned_at');
  const [sortDirection, setSortDirection] = useState<'ASC' | 'DESC'>('ASC');

  // UI helpers
  const [copiedSerial, setCopiedSerial] = useState<string | null>(null);
  const [copiedModel, setCopiedModel] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [exportFormat, setExportFormat] = useState<'xlsx' | 'csv'>('xlsx');
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const exportMenuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const handleOutsideClick = (e: MouseEvent) => {
      if (exportMenuRef.current && !exportMenuRef.current.contains(e.target as Node)) {
        setExportMenuOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setExportMenuOpen(false);
    };
    document.addEventListener('mousedown', handleOutsideClick);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleOutsideClick);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, []);

  // Debounce search, model, and operator queries
  useEffect(() => {
    if (
      searchQuery === debouncedSearch &&
      modelNumber === debouncedModel &&
      scannedBy === debouncedScannedBy
    ) {
      return;
    }
    const timer = setTimeout(() => {
      setDebouncedSearch(searchQuery);
      setDebouncedModel(modelNumber);
      setDebouncedScannedBy(scannedBy);
      setPage(1);
    }, 300);
    return () => clearTimeout(timer);
  }, [searchQuery, modelNumber, scannedBy, debouncedSearch, debouncedModel, debouncedScannedBy]);

  // Debounce partial bin typing (exact selections update immediately)
  useEffect(() => {
    if (binId === debouncedBinId) return;
    const timer = setTimeout(() => {
      setDebouncedBinId(binId);
      setPage(1);
    }, 300);
    return () => clearTimeout(timer);
  }, [binId, debouncedBinId]);

  const handleBinFilterChange = useCallback(
    (nextBin: string, nextMode: BinMatchMode, immediate = false) => {
      setBinId(nextBin);
      setBinMatchMode(nextMode);
      if (immediate) {
        setDebouncedBinId(nextBin);
        setPage(1);
      }
    },
    []
  );

  // Fetch KPI Stats
  const fetchStats = useCallback(async () => {
    try {
      setStatsLoading(true);
      const res = await apiGet<AgingStats>('/report/aging/stats');
      setStats(res);
      const now = new Date();
      setLastRefreshed(
        now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
      );
    } catch (err) {
      console.error('Failed to fetch aging stats:', err);
    } finally {
      setStatsLoading(false);
    }
  }, []);

  // Fetch Registered & Active Operators List
  const fetchOperators = useCallback(async () => {
    try {
      const res = await apiGet<{ operators: string[] }>('/report/aging/operators');
      if (res?.operators && Array.isArray(res.operators) && res.operators.length > 0) {
        setOperatorsList(res.operators);
      }
    } catch (err) {
      console.error('Failed to fetch operators list:', err);
    }
  }, []);

  // Fetch All Registered Bins & Item Counts
  const fetchBins = useCallback(async () => {
    try {
      setBinsLoading(true);
      const res = await apiGet<AgingBinsResponse>('/report/aging/bins');
      setBinsList(res?.bins || []);
      setUnassignedTotalCount(res?.unassignedTotalCount || 0);
      setUnassignedActiveCount(res?.unassignedActiveCount || 0);
    } catch (err) {
      console.error('Failed to fetch bins list:', err);
    } finally {
      setBinsLoading(false);
    }
  }, []);

  const isSingleShift = useMemo(
    () => isSingleShiftWindow(startDate, startTime, endDate, endTime, shiftFilter),
    [startDate, startTime, endDate, endTime, shiftFilter]
  );

  const clientTimeZone = useMemo(() => getClientTimeZone(), []);
  const activeBackendShift = !isSingleShift && shiftFilter !== 'ALL' ? shiftFilter : 'ALL';

  // Parsed local Date boundaries (only valid once complete YYYY-MM-DD with year 1900..2100 is entered)
  const startBoundary = useMemo(
    () => parseLocalDateInput(startDate, startTime, false),
    [startDate, startTime]
  );

  const endBoundary = useMemo(
    () => parseLocalDateInput(endDate, endTime, true, isSingleShift),
    [endDate, endTime, isSingleShift]
  );

  const startDateIso = useMemo(
    () => (startBoundary ? startBoundary.toISOString() : null),
    [startBoundary]
  );

  const endDateIso = useMemo(
    () => (endBoundary ? endBoundary.toISOString() : null),
    [endBoundary]
  );

  const hasInvalidDateInput = useMemo(() => {
    if (startDate && !startBoundary) return true;
    if (endDate && !endBoundary) return true;
    if (startBoundary && endBoundary && startBoundary.getTime() > endBoundary.getTime()) return true;
    return false;
  }, [startDate, startBoundary, endDate, endBoundary]);

  const activeExportFilters = useMemo(
    () => ({
      search: debouncedSearch,
      ageBucket,
      slaStatus: 'ALL',
      processStatus,
      pickStatus,
      modelNumber: debouncedModel,
      binId: debouncedBinId,
      binMatchMode,
      scannedBy: debouncedScannedBy,
      startDate: startDateIso,
      endDate: endDateIso,
      endExclusive: isSingleShift,
      shift: activeBackendShift,
      timeZone: clientTimeZone,
      sortField,
      sortDirection,
    }),
    [
      debouncedSearch,
      ageBucket,
      processStatus,
      pickStatus,
      debouncedModel,
      debouncedBinId,
      binMatchMode,
      debouncedScannedBy,
      startDateIso,
      endDateIso,
      isSingleShift,
      activeBackendShift,
      clientTimeZone,
      sortField,
      sortDirection,
    ]
  );

  // Fetch Table Data (guarded against race conditions)
  const fetchAgingData = useCallback(
    async (currentPage = page, currentSize = pageSize) => {
      const seq = ++reqSeqRef.current;

      if (hasInvalidDateInput) {
        setData([]);
        setTableError(null);
        setTotalPages(1);
        setTotalItems(0);
        setTableLoading(false);
        return;
      }

      try {
        setTableLoading(true);
        setTableError(null);

        const res = await apiPost<SerialAgingResponse>('/report/aging/serial', {
          ...activeExportFilters,
          page: currentPage,
          size: currentSize,
        });

        if (seq !== reqSeqRef.current) return;
        const nextTotalPages = Math.max(1, res.totalPages || 1);
        setData(res.data || []);
        setTotalPages(nextTotalPages);
        setTotalItems(res.totalItems || 0);
        setPage(Math.min(res.page || 1, nextTotalPages));
      } catch (err) {
        if (seq !== reqSeqRef.current) return;
        console.error('Failed to fetch aging report data:', err);
        setData([]);
        setTotalItems(0);
        setTableError(
          err instanceof Error && err.message
            ? err.message
            : 'Failed to load inventory report records. Please try again.'
        );
      } finally {
        if (seq === reqSeqRef.current) {
          setTableLoading(false);
        }
      }
    },
    [activeExportFilters, hasInvalidDateInput, page, pageSize]
  );

  useEffect(() => {
    fetchStats();
    fetchOperators();
    fetchBins();
  }, [fetchStats, fetchOperators, fetchBins]);

  useEffect(() => {
    fetchAgingData(page, pageSize);
  }, [fetchAgingData, page, pageSize]);

  // Handle Storage Age Bucket change
  const handleAgeBucketChange = (bucket: AgeBucket) => {
    setAgeBucket(bucket);
    if (bucket !== 'ALL') {
      setStartDate('');
      setStartTime('');
      setEndDate('');
      setEndTime('');
      setDatePreset('all');
      setShiftFilter('ALL');
    }
    setPage(1);
  };

  // Handle Quick Inbound Date Presets
  const handleInboundPreset = (preset: Exclude<DatePreset, 'custom'>) => {
    const next = computePresetSelection(preset, shiftFilter);
    setDatePreset(next.datePreset);
    setShiftFilter(next.shiftFilter);
    setStartDate(next.startDate);
    setStartTime(next.startTime);
    setEndDate(next.endDate);
    setEndTime(next.endTime);
    if (preset !== 'all') {
      setAgeBucket('ALL');
    }
    setPage(1);
  };

  // Handle Shift Selection
  const handleShiftSelect = (nextShift: ShiftId) => {
    const next = computeShiftSelection(nextShift, {
      datePreset,
      shiftFilter,
      startDate,
      startTime,
      endDate,
      endTime,
    });
    setDatePreset(next.datePreset);
    setShiftFilter(next.shiftFilter);
    setStartDate(next.startDate);
    setStartTime(next.startTime);
    setEndDate(next.endDate);
    setEndTime(next.endTime);
    setAgeBucket('ALL');
    setPage(1);
  };

  // Jump directly to currently active operational shift
  const handleCurrentShiftSelect = () => {
    const next = computeCurrentShiftSelection();
    setDatePreset(next.datePreset);
    setShiftFilter(next.shiftFilter);
    setStartDate(next.startDate);
    setStartTime(next.startTime);
    setEndDate(next.endDate);
    setEndTime(next.endTime);
    setAgeBucket('ALL');
    setPage(1);
  };

  // Calculated duration and validity of the selected date/time window
  const dateRangeInfo = useMemo(() => {
    if (!startDate && !endDate) return null;
    if ((startDate && !startBoundary) || (endDate && !endBoundary)) {
      return { isValid: false, text: 'Enter complete valid date (YYYY-MM-DD)' };
    }
    if (startBoundary && endBoundary) {
      const startMs = startBoundary.getTime();
      const endMs = endBoundary.getTime();
      if (startMs > endMs) {
        return { isValid: false, text: 'Start date/time cannot be after End date/time' };
      }
      const diffMs = endMs - startMs;
      const diffMins = Math.floor(diffMs / (1000 * 60));
      const hours = Math.floor(diffMins / 60);
      const mins = diffMins % 60;
      const days = Math.floor(hours / 24);
      const remHours = hours % 24;

      let duration = '';
      if (days > 0) {
        duration = `${days}d ${remHours}h`;
      } else if (hours > 0) {
        duration = `${hours}h ${mins}m`;
      } else {
        duration = `${Math.max(1, mins)}m`;
      }
      return { isValid: true, text: `${duration} window` };
    }
    if (startBoundary && !endBoundary) {
      return { isValid: true, text: `From ${startDate} ${startTime || '00:00:00'} onwards` };
    }
    if (!startBoundary && endBoundary) {
      return { isValid: true, text: `Up to ${endDate} ${endTime || '23:59:59'}` };
    }
    return null;
  }, [startDate, startTime, startBoundary, endDate, endTime, endBoundary]);

  // Keep Pick Status, Process & Sort mutually compatible
  const handlePickStatusSelect = useCallback(
    (nextPick: string) => {
      setPickStatus(nextPick);
      if (nextPick === 'PICKED') {
        if (processStatus === 'KANBAN-IN' || processStatus === 'KANBAN-RTN') {
          setProcessStatus('ALL');
        }
        setAgeBucket('ALL');
        if (sortField === 'scanned_at' && sortDirection === 'ASC') {
          setSortField('pick_scanned_at');
          setSortDirection('DESC');
        }
      } else if (nextPick === 'ACTIVE' || nextPick === 'AVAILABLE' || nextPick === 'HOLD') {
        if (processStatus === 'KANBAN-OUT') {
          setProcessStatus('ALL');
        }
        if (sortField === 'pick_scanned_at') {
          setSortField('scanned_at');
          setSortDirection('ASC');
        }
      } else if (nextPick === 'ALL' && processStatus !== 'KANBAN-OUT') {
        if (sortField === 'pick_scanned_at') {
          setSortField('scanned_at');
          setSortDirection('ASC');
        }
      }
      setPage(1);
    },
    [processStatus, sortField, sortDirection]
  );

  const handleProcessStatusSelect = useCallback(
    (nextProcess: string) => {
      setProcessStatus(nextProcess);
      if (nextProcess === 'KANBAN-OUT') {
        if (pickStatus === 'ACTIVE' || pickStatus === 'AVAILABLE' || pickStatus === 'HOLD') {
          setPickStatus('PICKED');
        }
        setAgeBucket('ALL');
        if (sortField === 'scanned_at' && sortDirection === 'ASC') {
          setSortField('pick_scanned_at');
          setSortDirection('DESC');
        }
      } else if (
        nextProcess === 'KANBAN-IN' ||
        nextProcess === 'KANBAN-RTN'
      ) {
        if (pickStatus === 'PICKED') {
          setPickStatus('ALL');
        }
        if (sortField === 'pick_scanned_at') {
          setSortField('scanned_at');
          setSortDirection('ASC');
        }
      } else if (nextProcess === 'ALL' && pickStatus !== 'PICKED') {
        if (sortField === 'pick_scanned_at') {
          setSortField('scanned_at');
          setSortDirection('ASC');
        }
      }
      setPage(1);
    },
    [pickStatus, sortField, sortDirection]
  );

  // Reset Filters
  const handleResetFilters = () => {
    setSearchQuery('');
    setDebouncedSearch('');
    setModelNumber('');
    setDebouncedModel('');
    setBinId('');
    setDebouncedBinId('');
    setBinMatchMode('partial');
    setScannedBy('');
    setDebouncedScannedBy('');
    setPickStatus('ALL');
    setProcessStatus('ALL');
    setAgeBucket('ALL');
    setStartDate('');
    setStartTime('');
    setEndDate('');
    setEndTime('');
    setDatePreset('all');
    setShiftFilter('ALL');
    setTableError(null);
    setSortField('scanned_at');
    setSortDirection('ASC');
    setPage(1);
  };

  // Calculate Active Filters Count
  const activeFiltersCount = useMemo(() => {
    let count = 0;
    if (debouncedSearch) count++;
    if (debouncedModel) count++;
    if (debouncedBinId) count++;
    if (debouncedScannedBy) count++;
    if (pickStatus !== 'ALL') count++;
    if (processStatus !== 'ALL') count++;
    if (ageBucket !== 'ALL') count++;
    if (startDate || endDate) count++;
    if (shiftFilter !== 'ALL') count++;
    if (sortField !== 'scanned_at' || sortDirection !== 'ASC') count++;
    return count;
  }, [
    debouncedSearch,
    debouncedModel,
    debouncedBinId,
    debouncedScannedBy,
    pickStatus,
    processStatus,
    ageBucket,
    startDate,
    endDate,
    shiftFilter,
    sortField,
    sortDirection,
  ]);

  // Clipboard copy
  const copyToClipboard = (text: string) => {
    copyUtil(text);
    setCopiedSerial(text);
    setTimeout(() => setCopiedSerial(null), 1800);
  };

  // Native browser disk-streamed export (handles 10 Lakhs+ records with zero browser RAM buffering)
  const triggerNativeStreamExport = async (format: 'xlsx' | 'csv') => {
    const sessionRes = await apiPost<{ downloadId: string; fileName: string }>(
      '/report/aging/export-session',
      {
        ...activeExportFilters,
        format,
      }
    );

    const token = getToken();
    const baseUrl = `${getApiBase()}/report/aging/download/${encodeURIComponent(sessionRes.downloadId)}`;
    const downloadUrl = token ? `${baseUrl}?id_token=${encodeURIComponent(token)}` : baseUrl;

    const anchor = document.createElement('a');
    anchor.href = downloadUrl;
    anchor.download = sessionRes.fileName;
    anchor.style.display = 'none';
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
  };

  // Excel / CSV Export: Styled .xlsx up to 10k rows; cursor-streamed multi-sheet .xlsx or .csv for 10L+ rows
  const handleExport = async (requestedFormat: 'xlsx' | 'csv' = 'xlsx') => {
    try {
      if (hasInvalidDateInput) {
        alert(dateRangeInfo?.text || 'Invalid Inbound Date range.');
        return;
      }
      if (totalItems === 0) {
        alert('No records found to export for the active filter criteria.');
        return;
      }

      setExportMenuOpen(false);
      setExportFormat(requestedFormat);
      setExporting(true);

      // For CSV or massive datasets (> 10,000 records, supporting 10 Lakhs+ across sheets):
      // Stream directly from PostgreSQL cursor to disk without browser RAM spikes
      if (requestedFormat === 'csv' || totalItems > 10000) {
        await triggerNativeStreamExport(requestedFormat);
        return;
      }

      const res = await apiPost<{ data: any[]; count: number }>('/report/aging/export', activeExportFilters);

      const records = res.data || [];
      if (records.length === 0) {
        alert('No records found to export for the active filter criteria.');
        return;
      }

      // Guardrail if table grew past 10k since last refresh: switch seamlessly to multi-sheet stream
      if (records.length >= 15000) {
        await triggerNativeStreamExport('xlsx');
        return;
      }

      const now = new Date();
      const pad = (n: number) => String(n).padStart(2, '0');
      const timestampStr = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`;

      // Smart, compact column widths to eliminate wasted space in Excel
      const autoFitCols = (rows: Record<string, any>[]) => {
        if (!rows.length) return [];
        return Object.keys(rows[0]).map((key) => {
          const maxValLen = rows.slice(0, 200).reduce((max, r) => {
            const val = r[key];
            const strLen = val !== null && val !== undefined ? String(val).length : 0;
            return Math.max(max, strLen);
          }, key.length);
          // Tight, elegant fit (+2 padding) with sensible minimums
          const minW = key === '#' ? 5 : (key === 'COMPT' || key === 'PV' ? 6 : 8);
          const maxW = key === 'HOLD REASON' ? 40 : 32;
          return { wch: Math.min(Math.max(maxValLen + 2, minW), maxW) };
        });
      };

      // Clean, professional inventory data table matching UI columns compactly
      const tableRows = records.map((r, index) => {
        const isKanban = r.is_kanban === 'YES' || r.is_kanban === true || String(r.process_status || '').toUpperCase().includes('KANBAN');
        const scannedDate = r.scanned_at ? new Date(r.scanned_at) : null;
        const birthDate = r.birth_date && r.birth_date !== 'N/A' ? new Date(r.birth_date) : null;
        const ageDays = typeof r.kardex_age_days === 'number' ? r.kardex_age_days : (parseInt(r.kardex_age_days, 10) || 0);
        const ageHours = typeof r.kardex_age_hours === 'number' ? r.kardex_age_hours : (parseInt(r.kardex_age_hours, 10) || 0);
        const ageMinutes = typeof r.kardex_age_minutes === 'number'
          ? r.kardex_age_minutes
          : (r.scanned_at ? Math.floor((Math.max(0, Date.now() - new Date(r.scanned_at).getTime()) % (1000 * 60 * 60)) / (1000 * 60)) : 0);
        const birthAgeDays =
          r.birth_age_days !== null &&
          r.birth_age_days !== undefined &&
          r.birth_age_days !== 'N/A' &&
          !isNaN(Number(r.birth_age_days))
            ? Number(r.birth_age_days)
            : 'N/A';
        const birthToInDays =
          typeof r.birth_to_in_days === 'number'
            ? r.birth_to_in_days
            : birthDate && scannedDate
              ? Math.max(0, Math.floor((scannedDate.getTime() - birthDate.getTime()) / (1000 * 60 * 60 * 24)))
              : 'N/A';
        const isPicked = r.is_picked === 'YES' || r.is_picked === true || r.pick_status === 'PICKED';
        const inOutDays = typeof r.kanban_in_out_days === 'number' ? r.kanban_in_out_days : ageDays;
        const inOutFormatted = r.kanban_in_out_formatted || (isKanban ? `${ageDays}d ${ageHours}h ${ageMinutes}m` : `${ageDays}d ${ageHours}h ${ageMinutes}m`);

        // Resolve Outbound Pick display cleanly:
        const pickDateRaw = r.pick_date || r.picked_at;
        let outboundPickDisplay = 'IN KARDEX';
        if (isPicked) {
          if (pickDateRaw && pickDateRaw !== 'N/A' && pickDateRaw !== 'null' && pickDateRaw !== 'undefined') {
            const formatted = formatIndianDateTime(pickDateRaw);
            outboundPickDisplay = formatted !== 'N/A' ? formatted : 'PICKED';
          } else {
            outboundPickDisplay = 'PICKED';
          }
        }

        const directHoldReason =
          r.hold_reason && r.hold_reason !== 'N/A' ? String(r.hold_reason).trim() : '';
        const excelHoldReason =
          r.hold_excel_reason && r.hold_excel_reason !== 'N/A'
            ? String(r.hold_excel_reason).trim()
            : '';
        const holdReasonDisplay =
          directHoldReason ||
          (excelHoldReason
            ? `${excelHoldReason} (Excel: ${r.hold_excel_status || 'Release'})`
            : 'N/A');

        return {
          '#': index + 1,
          'SERIAL NUMBER': r.serial_number || 'N/A',
          'MODEL NUMBER': r.model_number || 'N/A',
          'REVISION': r.revision || 'N/A',
          'BATCH ID': r.batch_id || 'N/A',
          'FAMILY': r.family_text || 'N/A',
          'HU ID': r.hu_id || 'N/A',
          'COMPT': r.compartment_number !== null && r.compartment_number !== undefined ? r.compartment_number : 'N/A',
          'PROCESS': r.process_status || 'N/A',
          'PV': r.pv_status || 'PASS',
          'BIRTH → IN (DAYS)': birthToInDays,
          'IN → OUT (DAYS)': inOutDays,
          'IN → OUT DURATION': inOutFormatted,
          'DWELL STATUS': isPicked ? 'PICKED' : 'IN KARDEX',
          'SMT AGE (DAYS)': birthAgeDays,
          'SMT BIRTH': birthDate ? formatIndianDate(birthDate) : 'N/A',
          'INBOUND TIME': scannedDate ? formatIndianDateTime(scannedDate) : 'N/A',
          'OUTBOUND PICK': outboundPickDisplay,
          'STATUS': r.pick_status || 'AVAILABLE',
          'HOLD REASON': holdReasonDisplay,
          'SCANNED BY': r.scanned_by || 'SYSTEM',
        };
      });

      const workbook = XLSX.utils.book_new();
      const masterSheet = XLSX.utils.json_to_sheet(tableRows);

      // Auto-fit column widths
      masterSheet['!cols'] = autoFitCols(tableRows);

      // Freeze top header row so it stays sticked at the top while scrolling
      masterSheet['!freeze'] = { ySplit: 1, topLeftCell: 'A2' };
      masterSheet['!views'] = [{ state: 'frozen', ySplit: 1, topLeftCell: 'A2', activePane: 'bottomLeft' }];

      // Enable Excel AutoFilter dropdowns on the header row
      if (masterSheet['!ref']) {
        masterSheet['!autofilter'] = { ref: masterSheet['!ref'] };
      }

      // Apply elegant styling, colors, zebra striping and badges
      const range = XLSX.utils.decode_range(masterSheet['!ref'] || 'A1');
      const headerKeys = Object.keys(tableRows[0] || {});

      // Header row height (30pt) + data row heights (22pt)
      const rowHeights = [{ hpt: 30 }];
      for (let r = 1; r <= tableRows.length; r++) {
        rowHeights.push({ hpt: 22 });
      }
      masterSheet['!rows'] = rowHeights;

      for (let R = range.s.r; R <= range.e.r; ++R) {
        const isHeader = R === 0;
        const rowIndex = R - 1; // 0-based for data
        const isEvenDataRow = rowIndex % 2 === 0;

        for (let C = range.s.c; C <= range.e.c; ++C) {
          const cellRef = XLSX.utils.encode_cell({ c: C, r: R });
          if (!masterSheet[cellRef]) continue;

          const colName = headerKeys[C] || '';

          if (isHeader) {
            // Elegant Navy Blue Header Styling
            masterSheet[cellRef].s = {
              fill: { fgColor: { rgb: '1E3A8A' } }, // Deep JBL / Executive Navy
              font: {
                name: 'Calibri',
                sz: 11,
                bold: true,
                color: { rgb: 'FFFFFF' },
              },
              alignment: {
                horizontal: 'center',
                vertical: 'center',
                wrapText: false,
              },
              border: {
                top: { style: 'thin', color: { rgb: '3B82F6' } },
                bottom: { style: 'medium', color: { rgb: '0F172A' } },
                left: { style: 'thin', color: { rgb: '2563EB' } },
                right: { style: 'thin', color: { rgb: '2563EB' } },
              },
            };
          } else {
            // Data row styling
            const cellValue = String(masterSheet[cellRef].v ?? '');

            let bgColor = isEvenDataRow ? 'FFFFFF' : 'F8FAFC'; // Alternating clean zebra striping
            let fontColor = '0F172A';
            let isBold = false;
            let alignH: 'left' | 'center' | 'right' = 'left';

            // Center align for numbers, IDs, dates, and status badges
            const centerColumns = [
              '#',
              'REVISION',
              'BATCH ID',
              'FAMILY',
              'HU ID',
              'COMPT',
              'PROCESS',
              'PV',
              'BIRTH → IN (DAYS)',
              'IN → OUT (DAYS)',
              'IN → OUT DURATION',
              'DWELL STATUS',
              'SMT AGE (DAYS)',
              'INBOUND TIME',
              'OUTBOUND PICK',
              'SMT BIRTH',
              'STATUS',
              'SCANNED BY',
            ];
            if (centerColumns.includes(colName)) {
              alignH = 'center';
            }

            // Status Badge Highlight Colors
            if (colName === 'STATUS') {
              if (cellValue === 'AVAILABLE') {
                bgColor = 'DCFCE7'; // Soft Emerald Green
                fontColor = '166534';
                isBold = true;
              } else if (cellValue === 'HOLD') {
                bgColor = 'FEF3C7'; // Soft Amber
                fontColor = '92400E';
                isBold = true;
              } else if (cellValue === 'PICKED') {
                bgColor = 'F1F5F9'; // Soft Slate
                fontColor = '475569';
                isBold = true;
              }
            } else if (colName === 'HOLD REASON') {
              if (cellValue !== 'N/A' && cellValue !== '') {
                const rowStatus = String(tableRows[rowIndex]?.['STATUS'] ?? '');
                if (rowStatus === 'HOLD') {
                  bgColor = 'FEF3C7'; // Soft Amber matching Hold Status
                  fontColor = '92400E';
                  isBold = true;
                } else {
                  bgColor = 'F8FAFC';
                  fontColor = '475569';
                }
              }
            } else if (colName === 'DWELL STATUS') {
              if (cellValue === 'IN KARDEX') {
                bgColor = 'DCFCE7'; // Soft green live
                fontColor = '166534';
                isBold = true;
              } else {
                bgColor = 'F1F5F9';
                fontColor = '475569';
              }
            } else if (colName === 'PV') {
              if (cellValue === 'PASS') {
                bgColor = 'DCFCE7';
                fontColor = '166534';
                isBold = true;
              } else if (cellValue === 'FAIL') {
                bgColor = 'FEE2E2';
                fontColor = '991B1B';
                isBold = true;
              }
            } else if (colName === 'BIRTH → IN (DAYS)') {
              if (cellValue !== 'N/A' && cellValue !== '') {
                bgColor = 'F0FDF4'; // Mint green
                fontColor = '15803D';
                isBold = true;
              }
            } else if (colName === 'IN → OUT (DAYS)' || colName === 'IN → OUT DURATION') {
              bgColor = 'FAF5FF'; // Soft purple for dwell/Kanban age
              fontColor = '7E22CE';
              isBold = true;
            } else if (colName === 'SMT AGE (DAYS)') {
              if (cellValue !== 'N/A' && cellValue !== 'No Birth Date' && cellValue !== '' && !isNaN(Number(cellValue))) {
                bgColor = 'EFF6FF'; // Soft Tech Blue
                fontColor = '1D4ED8';
                isBold = true;
              }
            } else if (colName === 'PROCESS') {
              if (cellValue.includes('RTN')) {
                bgColor = 'F3E8FF'; // Soft Violet for Return
                fontColor = '7E22CE';
                isBold = true;
              } else if (cellValue.includes('OUT')) {
                bgColor = 'FFEDD5'; // Warm Amber/Orange for Kanban Out
                fontColor = 'C2410C';
                isBold = true;
              } else if (cellValue.includes('KANBAN') || cellValue.includes('IN')) {
                bgColor = 'DCFCE7'; // Fresh Mint Green for Kanban In
                fontColor = '15803D';
                isBold = true;
              } else {
                bgColor = 'EFF6FF'; // Tech Blue for Standard Put
                fontColor = '1D4ED8';
                isBold = true;
              }
            } else if (colName === 'HU ID') {
              bgColor = 'F1F5F9'; // Cool Slate
              fontColor = '0F172A';
              isBold = true;
            } else if (colName === 'COMPT') {
              bgColor = 'ECFDF5'; // Light Emerald
              fontColor = '047857';
              isBold = true;
            }

            masterSheet[cellRef].s = {
              fill: { fgColor: { rgb: bgColor } },
              font: {
                name: 'Calibri',
                sz: 10,
                bold: isBold,
                color: { rgb: fontColor },
              },
              alignment: {
                horizontal: alignH,
                vertical: 'center',
                wrapText: false,
              },
              border: {
                top: { style: 'thin', color: { rgb: 'E2E8F0' } },
                bottom: { style: 'thin', color: { rgb: 'E2E8F0' } },
                left: { style: 'thin', color: { rgb: 'E2E8F0' } },
                right: { style: 'thin', color: { rgb: 'E2E8F0' } },
              },
            };
          }
        }
      }

      // Single clean sheet
      XLSX.utils.book_append_sheet(workbook, masterSheet, 'Inventory');

      // Generate timestamped file name
      const dateTag = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}`;
      const fileName = `JBL_Kardex_Inventory_${dateTag}.xlsx`;
      XLSX.writeFile(workbook, fileName);
    } catch (err) {
      console.error('Excel Export Failed:', err);
      alert('Failed to export Excel report. Please try again.');
    } finally {
      setExporting(false);
    }
  };

  return (
    <div className="reports-container">
      <style jsx>{`
        .reports-container {
          padding-bottom: 2rem;
          color: #0f172a;
          width: 100%;
          max-width: 100%;
          box-sizing: border-box;
        }

        /* Top Header */
        .page-header {
          display: flex;
          align-items: center;
          justify-content: space-between;
          flex-wrap: wrap;
          gap: 1rem;
          margin-bottom: 1.25rem;
        }

        .header-title-box {
          display: flex;
          align-items: center;
          gap: 0.85rem;
        }

        .header-icon-pill {
          width: 44px;
          height: 44px;
          border-radius: 12px;
          background: linear-gradient(135deg, #eff6ff 0%, #dbeafe 100%);
          color: #2563eb;
          display: flex;
          align-items: center;
          justify-content: center;
          box-shadow: 0 2px 6px rgba(37, 99, 235, 0.12);
        }

        .page-title {
          font-size: 1.35rem;
          font-weight: 800;
          color: #0f172a;
          margin: 0;
          letter-spacing: -0.02em;
          line-height: 1.2;
        }

        .page-subtitle {
          font-size: 0.825rem;
          color: #64748b;
          margin: 3px 0 0 0;
        }

        .header-actions {
          display: flex;
          align-items: center;
          gap: 0.6rem;
        }

        .last-refreshed-text {
          font-size: 0.75rem;
          color: #94a3b8;
          margin-right: 0.25rem;
        }

        /* Tab Navigation Bar */
        .tabs-nav-bar {
          display: flex;
          align-items: center;
          gap: 0.5rem;
          background: #f1f5f9;
          padding: 4px;
          border-radius: 10px;
          margin-bottom: 1.25rem;
          border: 1px solid #e2e8f0;
          overflow-x: auto;
        }

        .tab-btn {
          flex: 1;
          min-width: 180px;
          display: flex;
          align-items: center;
          justify-content: center;
          gap: 0.5rem;
          padding: 8px 16px;
          border-radius: 8px;
          font-size: 0.825rem;
          font-weight: 700;
          color: #64748b;
          background: transparent;
          border: none;
          cursor: pointer;
          transition: all 0.18s ease;
          white-space: nowrap;
        }

        .tab-btn:hover:not(.active) {
          color: #1e293b;
          background: rgba(255, 255, 255, 0.6);
        }

        .tab-btn.active {
          background: #ffffff;
          color: #2563eb;
          box-shadow: 0 1px 4px rgba(15, 23, 42, 0.08);
        }

        .tab-badge {
          background: #eff6ff;
          color: #2563eb;
          padding: 1px 7px;
          border-radius: 12px;
          font-size: 0.725rem;
          font-weight: 700;
        }

        .tab-badge-alert {
          background: #fef2f2;
          color: #dc2626;
        }

        /* KPI Cards Grid */
        .kpi-grid {
          display: grid;
          grid-template-columns: repeat(5, minmax(0, 1fr));
          gap: 0.6rem;
          margin-bottom: 0.85rem;
        }

        @media (max-width: 1100px) {
          .kpi-grid {
            grid-template-columns: repeat(3, minmax(0, 1fr));
          }
        }

        @media (max-width: 640px) {
          .kpi-grid {
            grid-template-columns: repeat(2, minmax(0, 1fr));
          }
        }

        .kpi-card {
          border: 1px solid #e2e8f0;
          border-radius: 10px;
          padding: 0.55rem 0.8rem;
          box-shadow: 0 1px 3px rgba(15, 23, 42, 0.04);
          transition: transform 0.15s ease, box-shadow 0.15s ease, border-color 0.15s ease;
          display: flex;
          align-items: center;
          gap: 10px;
          cursor: pointer;
          user-select: none;
          position: relative;
        }

        .kpi-card:hover {
          transform: translateY(-2px);
        }

        /* 1. Total Parts - Sky Blue Theme */
        .kpi-card-blue {
          background: linear-gradient(135deg, #f0f7ff 0%, #e0effe 100%);
          border-color: #bfdbfe;
        }
        .kpi-card-blue:hover {
          border-color: #60a5fa;
          background: linear-gradient(135deg, #e8f3fe 0%, #d5e9fe 100%);
          box-shadow: 0 4px 12px rgba(37, 99, 235, 0.12);
        }
        .kpi-card-blue.active {
          border-color: #2563eb;
          box-shadow: 0 0 0 2px #2563eb, 0 4px 12px rgba(37, 99, 235, 0.18);
        }
        .kpi-card-blue .kpi-label { color: #1e40af; }
        .kpi-card-blue .kpi-value { color: #1d4ed8; }
        .kpi-card-blue .kpi-subtext { color: #3b82f6; }
        .kpi-card-blue .kpi-icon-box {
          background: #ffffff;
          color: #2563eb;
          box-shadow: 0 2px 5px rgba(37, 99, 235, 0.15);
        }

        /* 2. Available - Fresh Mint Green Theme */
        .kpi-card-emerald {
          background: linear-gradient(135deg, #f0fdf4 0%, #dcfce7 100%);
          border-color: #bbf7d0;
        }
        .kpi-card-emerald:hover {
          border-color: #4ade80;
          background: linear-gradient(135deg, #e6fced 0%, #d0f9dc 100%);
          box-shadow: 0 4px 12px rgba(16, 185, 129, 0.12);
        }
        .kpi-card-emerald.active {
          border-color: #059669;
          box-shadow: 0 0 0 2px #059669, 0 4px 12px rgba(5, 150, 105, 0.18);
        }
        .kpi-card-emerald .kpi-label { color: #166534; }
        .kpi-card-emerald .kpi-value { color: #15803d; }
        .kpi-card-emerald .kpi-subtext { color: #16a34a; }
        .kpi-card-emerald .kpi-icon-box {
          background: #ffffff;
          color: #059669;
          box-shadow: 0 2px 5px rgba(16, 185, 129, 0.15);
        }

        /* 3. Hold - Warm Amber Gold Theme */
        .kpi-card-amber {
          background: linear-gradient(135deg, #fffbeb 0%, #fef3c7 100%);
          border-color: #fde68a;
        }
        .kpi-card-amber:hover {
          border-color: #fbbf24;
          background: linear-gradient(135deg, #fef8dd 0%, #fdeebc 100%);
          box-shadow: 0 4px 12px rgba(217, 119, 6, 0.12);
        }
        .kpi-card-amber.active {
          border-color: #d97706;
          box-shadow: 0 0 0 2px #d97706, 0 4px 12px rgba(217, 119, 6, 0.18);
        }
        .kpi-card-amber .kpi-label { color: #92400e; }
        .kpi-card-amber .kpi-value { color: #b45309; }
        .kpi-card-amber .kpi-subtext { color: #d97706; }
        .kpi-card-amber .kpi-icon-box {
          background: #ffffff;
          color: #d97706;
          box-shadow: 0 2px 5px rgba(217, 119, 6, 0.15);
        }

        /* 4. Picked - Cool Slate Gray Theme */
        .kpi-card-slate {
          background: linear-gradient(135deg, #f8fafc 0%, #f1f5f9 100%);
          border-color: #cbd5e1;
        }
        .kpi-card-slate:hover {
          border-color: #94a3b8;
          background: linear-gradient(135deg, #f1f5f9 0%, #e2e8f0 100%);
          box-shadow: 0 4px 12px rgba(71, 85, 105, 0.12);
        }
        .kpi-card-slate.active {
          border-color: #475569;
          box-shadow: 0 0 0 2px #475569, 0 4px 12px rgba(71, 85, 105, 0.18);
        }
        .kpi-card-slate .kpi-label { color: #475569; }
        .kpi-card-slate .kpi-value { color: #1e293b; }
        .kpi-card-slate .kpi-subtext { color: #64748b; }
        .kpi-card-slate .kpi-icon-box {
          background: #ffffff;
          color: #475569;
          box-shadow: 0 2px 5px rgba(71, 85, 105, 0.15);
        }

        /* 5. Returns - Royal Purple Theme */
        .kpi-card-purple {
          background: linear-gradient(135deg, #faf5ff 0%, #f3e8ff 100%);
          border-color: #e9d5ff;
        }
        .kpi-card-purple:hover {
          border-color: #c084fc;
          background: linear-gradient(135deg, #f5e8ff 0%, #ebd5ff 100%);
          box-shadow: 0 4px 12px rgba(124, 58, 237, 0.12);
        }
        .kpi-card-purple.active {
          border-color: #7c3aed;
          box-shadow: 0 0 0 2px #7c3aed, 0 4px 12px rgba(124, 58, 237, 0.18);
        }
        .kpi-card-purple .kpi-label { color: #6b21a8; }
        .kpi-card-purple .kpi-value { color: #7e22ce; }
        .kpi-card-purple .kpi-subtext { color: #9333ea; }
        .kpi-card-purple .kpi-icon-box {
          background: #ffffff;
          color: #7c3aed;
          box-shadow: 0 2px 5px rgba(124, 58, 237, 0.15);
        }

        .kpi-icon-box {
          width: 32px;
          height: 32px;
          border-radius: 8px;
          display: flex;
          align-items: center;
          justify-content: center;
          flex-shrink: 0;
        }

        .kpi-icon-blue { background: #eff6ff; color: #2563eb; }
        .kpi-icon-amber { background: #fffbeb; color: #d97706; }
        .kpi-icon-purple { background: #faf5ff; color: #7c3aed; }
        .kpi-icon-slate { background: #f1f5f9; color: #475569; }
        .kpi-icon-rose { background: #fef2f2; color: #dc2626; }
        .kpi-icon-emerald { background: #ecfdf5; color: #059669; }

        .kpi-content {
          min-width: 0;
          flex: 1;
        }

        .kpi-label {
          font-size: 0.65rem;
          font-weight: 700;
          text-transform: uppercase;
          letter-spacing: 0.04em;
          color: #64748b;
          margin-bottom: 1px;
        }

        .kpi-value {
          font-size: 1.1rem;
          font-weight: 700;
          color: #0f172a;
          margin: 0;
          line-height: 1.15;
          letter-spacing: -0.01em;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }

        .kpi-subtext {
          font-size: 0.675rem;
          color: #64748b;
          margin-top: 1px;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }

        /* Filter Controls Box */
        .filters-container {
          background: #ffffff;
          border: 1px solid #e2e8f0;
          border-radius: 12px;
          padding: 0.85rem 1rem;
          margin-bottom: 1.15rem;
          box-shadow: 0 1px 3px rgba(15, 23, 42, 0.03);
          display: flex;
          flex-direction: column;
          gap: 0.75rem;
        }

        .filters-primary-row {
          display: grid;
          grid-template-columns: 1.45fr 1fr 1.35fr 0.95fr 1.1fr 1.1fr 1fr 1.3fr;
          gap: 0.6rem;
          align-items: center;
        }

        @media (max-width: 1440px) {
          .filters-primary-row {
            grid-template-columns: repeat(4, minmax(0, 1fr));
          }
        }

        @media (max-width: 900px) {
          .filters-primary-row {
            grid-template-columns: repeat(auto-fit, minmax(175px, 1fr));
          }
        }

        .search-box {
          display: flex;
          align-items: center;
          gap: 8px;
          background: #ffffff;
          border: 1px solid #cbd5e1;
          border-radius: 8px;
          padding: 0 10px;
          height: 36px;
          box-sizing: border-box;
          transition: border-color 0.15s ease, box-shadow 0.15s ease;
        }

        .search-box:focus-within {
          border-color: #2563eb;
          box-shadow: 0 0 0 2px rgba(37, 99, 235, 0.1);
        }

        .search-input {
          border: none;
          outline: none;
          font-size: 0.8rem;
          width: 100%;
          background: transparent;
          color: #1e293b;
          padding: 0;
        }

        .search-clear-btn {
          background: transparent;
          border: none;
          color: #94a3b8;
          cursor: pointer;
          padding: 2px;
          display: flex;
          align-items: center;
          justify-content: center;
          flex-shrink: 0;
        }

        .search-clear-btn:hover {
          color: #475569;
        }

        .filter-input {
          height: 36px;
          padding: 0 10px;
          border: 1px solid #cbd5e1;
          border-radius: 8px;
          font-size: 0.8rem;
          background: #ffffff;
          color: #334155;
          outline: none;
          box-sizing: border-box;
          width: 100%;
          transition: border-color 0.15s ease;
        }

        .filter-input:focus {
          border-color: #2563eb;
          box-shadow: 0 0 0 2px rgba(37, 99, 235, 0.1);
        }

        .filter-select {
          height: 36px;
          padding: 0 10px;
          border: 1px solid #cbd5e1;
          border-radius: 8px;
          font-size: 0.8rem;
          background: #ffffff;
          color: #334155;
          outline: none;
          box-sizing: border-box;
          width: 100%;
          cursor: pointer;
          transition: border-color 0.15s ease;
        }

        .filter-select:focus {
          border-color: #2563eb;
          box-shadow: 0 0 0 2px rgba(37, 99, 235, 0.1);
        }

        /* Secondary Row: Dates & Actions */
        .filters-secondary-row {
          display: flex;
          align-items: center;
          justify-content: space-between;
          flex-wrap: wrap;
          gap: 0.6rem;
          padding-top: 0.65rem;
          border-top: 1px solid #f1f5f9;
        }

        .date-section {
          display: flex;
          align-items: center;
          flex-wrap: wrap;
          gap: 0.5rem;
        }

        .filter-label {
          font-size: 0.75rem;
          font-weight: 700;
          color: #64748b;
          display: flex;
          align-items: center;
          gap: 4px;
        }

        .date-preset-group {
          display: inline-flex;
          align-items: center;
          background: #f1f5f9;
          border: 1px solid #e2e8f0;
          border-radius: 7px;
          padding: 2px;
          gap: 2px;
          height: 32px;
          box-sizing: border-box;
        }

        .date-preset-btn {
          border: none;
          background: transparent;
          color: #64748b;
          font-size: 0.7rem;
          font-weight: 700;
          padding: 0 8px;
          height: 26px;
          border-radius: 5px;
          cursor: pointer;
          transition: all 0.15s ease;
          white-space: nowrap;
        }

        .date-preset-btn:hover {
          color: #0f172a;
          background: rgba(255, 255, 255, 0.75);
        }

        .date-preset-btn.active {
          background: #2563eb;
          color: #ffffff;
          box-shadow: 0 1px 3px rgba(37, 99, 235, 0.28);
        }

        .datetime-filter-container {
          display: flex;
          align-items: center;
          gap: 6px;
          flex-wrap: wrap;
        }

        .datetime-slot {
          display: flex;
          align-items: center;
          background: #ffffff;
          border: 1px solid #cbd5e1;
          border-radius: 7px;
          height: 32px;
          box-sizing: border-box;
          transition: all 0.15s ease;
        }

        .datetime-slot.invalid {
          border-color: #f43f5e;
          box-shadow: 0 0 0 2px rgba(244, 63, 94, 0.12);
        }

        .datetime-slot:focus-within {
          border-color: #2563eb;
          box-shadow: 0 0 0 2px rgba(37, 99, 235, 0.12);
        }

        .datetime-slot-tag {
          font-size: 0.68rem;
          font-weight: 700;
          letter-spacing: 0.04em;
          color: #64748b;
          background: #f8fafc;
          padding: 0 8px;
          height: 100%;
          display: flex;
          align-items: center;
          border-right: 1px solid #e2e8f0;
          border-top-left-radius: 6px;
          border-bottom-left-radius: 6px;
          user-select: none;
        }

        .dt-date-input {
          border: none;
          outline: none;
          font-family: inherit;
          font-size: 0.75rem;
          font-weight: 500;
          color: #1e293b;
          background: transparent;
          padding: 0 6px;
          cursor: pointer;
          color-scheme: light;
          font-variant-numeric: tabular-nums;
          width: 132px;
          min-width: 126px;
        }

        .dt-time-divider {
          display: flex;
          align-items: center;
          padding: 0 4px;
          border-left: 1px solid #e2e8f0;
          background: #fafafa;
          height: 100%;
          border-top-right-radius: 6px;
          border-bottom-right-radius: 6px;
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
          width: 118px;
          min-width: 112px;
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
          border-top-right-radius: 6px;
          border-bottom-right-radius: 6px;
          white-space: nowrap;
        }

        .dt-now-btn:hover {
          background: #dbeafe;
          color: #1e40af;
        }

        .datetime-range-arrow {
          color: #94a3b8;
          font-size: 0.8rem;
          font-weight: 700;
          user-select: none;
        }

        .dt-clear-btn {
          background: #f8fafc;
          border: 1px solid #e2e8f0;
          color: #64748b;
          font-size: 0.7rem;
          font-weight: 600;
          padding: 0 8px;
          height: 32px;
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
          font-size: 0.7rem;
          font-weight: 600;
          padding: 3px 8px;
          border-radius: 6px;
          height: 26px;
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

        .filters-shift-row {
          display: flex;
          align-items: center;
          justify-content: space-between;
          flex-wrap: wrap;
          gap: 0.6rem;
          padding-top: 0.6rem;
          border-top: 1px dashed #e2e8f0;
        }

        .shift-section {
          display: flex;
          align-items: center;
          flex-wrap: wrap;
          gap: 0.5rem;
        }

        .shift-preset-group {
          display: inline-flex;
          align-items: center;
          flex-wrap: wrap;
          background: #f1f5f9;
          border: 1px solid #e2e8f0;
          border-radius: 7px;
          padding: 2px;
          gap: 2px;
          min-height: 32px;
          box-sizing: border-box;
        }

        .shift-preset-btn {
          border: none;
          background: transparent;
          color: #475569;
          font-size: 0.72rem;
          font-weight: 700;
          padding: 4px 9px;
          min-height: 26px;
          border-radius: 5px;
          cursor: pointer;
          transition: all 0.15s ease;
          white-space: nowrap;
          display: inline-flex;
          align-items: center;
          gap: 5px;
        }

        .shift-preset-btn:hover {
          color: #0f172a;
          background: rgba(255, 255, 255, 0.8);
        }

        .shift-preset-btn.active {
          background: #2563eb;
          color: #ffffff;
          box-shadow: 0 1px 3px rgba(37, 99, 235, 0.28);
        }

        .shift-time-tag {
          font-size: 0.66rem;
          font-weight: 600;
          color: #64748b;
          font-variant-numeric: tabular-nums;
        }

        .shift-preset-btn.active .shift-time-tag {
          color: #dbeafe;
        }

        .shift-current-btn {
          display: inline-flex;
          align-items: center;
          gap: 5px;
          background: #eff6ff;
          border: 1px solid #bfdbfe;
          color: #1d4ed8;
          font-size: 0.71rem;
          font-weight: 700;
          padding: 0 10px;
          height: 32px;
          border-radius: 7px;
          cursor: pointer;
          transition: all 0.15s ease;
          white-space: nowrap;
        }

        .shift-current-btn:hover {
          background: #dbeafe;
          border-color: #93c5fd;
          color: #1e40af;
        }

        .shift-info-badge {
          display: inline-flex;
          align-items: center;
          gap: 4px;
          font-size: 0.7rem;
          font-weight: 600;
          padding: 3px 9px;
          border-radius: 6px;
          height: 26px;
          box-sizing: border-box;
          background: #eff6ff;
          color: #1d4ed8;
          border: 1px solid #bfdbfe;
          white-space: nowrap;
        }

        .secondary-actions {
          display: flex;
          align-items: center;
          gap: 0.75rem;
          margin-left: auto;
        }

        .records-count-chip {
          font-size: 0.75rem;
          color: #64748b;
          font-weight: 600;
        }

        .btn-reset-filters {
          background: #fef2f2;
          color: #dc2626;
          border: 1px solid #fecaca;
          padding: 0 10px;
          height: 32px;
          border-radius: 7px;
          font-size: 0.75rem;
          font-weight: 600;
          display: inline-flex;
          align-items: center;
          gap: 5px;
          cursor: pointer;
          transition: all 0.15s ease;
          white-space: nowrap;
        }

        .btn-reset-filters:hover:not(:disabled) {
          background: #fee2e2;
          border-color: #fca5a5;
        }

        .btn-reset-filters:disabled,
        .btn-reset-filters.disabled {
          background: #f8fafc;
          color: #94a3b8;
          border-color: #e2e8f0;
          cursor: not-allowed;
          opacity: 0.65;
        }

        .btn-brand-solid {
          background: #2563eb;
          color: #ffffff;
          border: none;
          padding: 7px 15px;
          border-radius: 8px;
          font-size: 0.8rem;
          font-weight: 700;
          display: inline-flex;
          align-items: center;
          gap: 0.45rem;
          cursor: pointer;
          transition: all 0.18s ease;
          box-shadow: 0 1px 3px rgba(37, 99, 235, 0.2);
        }

        .btn-brand-solid:hover:not(:disabled) {
          background: #1d4ed8;
          box-shadow: 0 2px 6px rgba(37, 99, 235, 0.3);
        }

        .btn-brand-solid:disabled {
          opacity: 0.65;
          cursor: not-allowed;
        }

        .export-split-wrapper {
          position: relative;
          display: inline-flex;
          align-items: stretch;
        }

        .export-main-btn {
          border-top-right-radius: 0;
          border-bottom-right-radius: 0;
          border-right: 1px solid rgba(255, 255, 255, 0.25);
        }

        .export-toggle-btn {
          background: #2563eb;
          color: #ffffff;
          border: none;
          padding: 0 9px;
          border-top-right-radius: 8px;
          border-bottom-right-radius: 8px;
          display: inline-flex;
          align-items: center;
          justify-content: center;
          cursor: pointer;
          transition: all 0.18s ease;
          box-shadow: 0 1px 3px rgba(37, 99, 235, 0.2);
        }

        .export-toggle-btn:hover:not(:disabled) {
          background: #1d4ed8;
        }

        .export-toggle-btn:disabled {
          opacity: 0.65;
          cursor: not-allowed;
        }

        .export-dropdown-menu {
          position: absolute;
          top: calc(100% + 6px);
          right: 0;
          width: 270px;
          background: #ffffff;
          border: 1px solid #cbd5e1;
          border-radius: 10px;
          box-shadow: 0 12px 28px rgba(15, 23, 42, 0.15), 0 2px 6px rgba(15, 23, 42, 0.06);
          padding: 5px;
          z-index: 70;
        }

        .export-menu-item {
          width: 100%;
          display: flex;
          align-items: flex-start;
          gap: 9px;
          padding: 8px 10px;
          border: none;
          background: transparent;
          border-radius: 7px;
          cursor: pointer;
          text-align: left;
          transition: background 0.14s ease;
        }

        .export-menu-item:hover:not(:disabled) {
          background: #f1f5f9;
        }

        .export-menu-item-title {
          font-size: 0.78rem;
          font-weight: 700;
          color: #0f172a;
          line-height: 1.2;
        }

        .export-menu-item-desc {
          font-size: 0.69rem;
          color: #64748b;
          margin-top: 2px;
          line-height: 1.25;
        }

        .btn-outline-action {
          background: #ffffff;
          color: #475569;
          border: 1px solid #cbd5e1;
          padding: 6px 12px;
          border-radius: 7px;
          font-size: 0.8rem;
          font-weight: 600;
          display: inline-flex;
          align-items: center;
          gap: 0.4rem;
          cursor: pointer;
          transition: all 0.15s ease;
        }

        .btn-outline-action:hover {
          background: #f8fafc;
          border-color: #94a3b8;
          color: #0f172a;
        }

        .loc-filter-btn {
          display: inline-flex;
          align-items: center;
          justify-content: center;
          width: 20px;
          height: 20px;
          border-radius: 4px;
          border: 1px solid transparent;
          background: transparent;
          color: #94a3b8;
          cursor: pointer;
          padding: 0;
          transition: all 0.15s ease;
          flex-shrink: 0;
        }

        .loc-filter-btn:hover {
          background: #eff6ff;
          border-color: #bfdbfe;
          color: #2563eb;
        }

        .loc-filter-btn.active {
          background: #2563eb;
          border-color: #2563eb;
          color: #ffffff;
        }

        /* High-Density Modern Data Table */
        .table-card {
          background: #ffffff;
          border: 1px solid #dee2e6;
          border-radius: 10px;
          overflow: hidden;
          box-shadow: 0 1px 3px rgba(0, 0, 0, 0.05), 0 4px 12px rgba(0, 0, 0, 0.03);
          margin-bottom: 1.25rem;
          width: 100%;
        }

        .table-responsive {
          width: 100%;
          overflow-x: auto;
        }

        .aging-table {
          width: 100%;
          border-collapse: separate;
          border-spacing: 0;
          font-size: 13px;
          text-align: left;
          min-width: 1840px;
        }

        .aging-table thead tr {
          background-color: #f8fafc;
          border-bottom: 2px solid #dee2e6;
        }

        .aging-table th {
          color: #1e293b;
          font-weight: 700;
          font-size: 11.5px;
          text-transform: uppercase;
          letter-spacing: 0.03em;
          padding: 10px 10px;
          white-space: nowrap;
          border-bottom: 2px solid #dee2e6;
        }

        .aging-table th.sortable-th {
          cursor: pointer;
          user-select: none;
          transition: color 0.15s ease;
        }

        .aging-table th.sortable-th:hover {
          color: #2563eb;
        }

        .aging-table tbody tr {
          transition: background-color 0.15s ease;
          border-bottom: 1px solid #e9ecef;
        }

        .aging-table tbody tr:nth-child(even) {
          background-color: #fafbfc;
        }

        .aging-table tbody tr:hover {
          background-color: #f8fafc !important;
        }

        .aging-table td {
          padding: 9px 10px;
          border-bottom: 1px solid #e9ecef;
          color: #212529;
          vertical-align: middle;
          font-size: 13px;
        }

        /* Serial Pill */
        .serial-pill {
          display: inline-flex;
          align-items: center;
          gap: 3.5px;
          background: #ffffff;
          border: 1.5px solid #cbd5e1;
          padding: 2px 5px;
          border-radius: 5px;
          font-family: 'JetBrains Mono', 'Fira Code', monospace;
          font-size: 0.73rem;
          font-weight: 700;
          color: #0f172a;
          cursor: pointer;
          transition: all 0.18s ease;
          box-shadow: 0 1px 2px rgba(15, 23, 42, 0.04);
          white-space: nowrap;
        }

        .serial-pill:hover {
          background: #f8fafc;
          border-color: #2563eb;
          color: #2563eb;
          transform: translateY(-1px);
          box-shadow: 0 2px 5px rgba(37, 99, 235, 0.12);
        }

        /* Model Badge */
        .model-chip {
          display: inline-flex;
          align-items: center;
          background: #eff6ff;
          color: #1e40af;
          border: 1px solid #bfdbfe;
          font-weight: 700;
          border-radius: 4px;
          padding: 1.5px 5px;
          font-size: 0.7rem;
          letter-spacing: 0.01em;
          white-space: nowrap;
        }

        /* Operator Chip */
        .operator-chip {
          display: inline-flex;
          align-items: center;
          gap: 4px;
          background: #f1f5f9;
          color: #334155;
          border: 1px solid #cbd5e1;
          font-weight: 600;
          border-radius: 4px;
          padding: 1.5px 6px;
          font-size: 0.72rem;
          white-space: nowrap;
        }

        .operator-chip svg {
          color: #64748b;
          flex-shrink: 0;
        }

        /* Location Chips */
        .location-container {
          display: inline-flex;
          align-items: center;
          gap: 2.5px;
          white-space: nowrap;
        }

        .hu-chip {
          display: inline-flex;
          align-items: center;
          gap: 2.5px;
          background: #0f172a;
          color: #38bdf8;
          padding: 1.5px 4px;
          border-radius: 4px;
          font-size: 0.675rem;
          font-weight: 700;
          text-decoration: none;
          transition: all 0.15s ease;
          border: 1px solid #1e293b;
          box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08);
          white-space: nowrap;
        }

        .hu-chip:hover {
          background: #1e293b;
          color: #7dd3fc;
          transform: translateY(-1px);
        }

        .bin-chip {
          display: inline-flex;
          align-items: center;
          gap: 2.5px;
          background: #fef3c7;
          color: #92400e;
          border: 1px solid #fde68a;
          padding: 1.5px 5px;
          border-radius: 4px;
          font-size: 0.675rem;
          font-weight: 700;
          letter-spacing: 0.02em;
          white-space: nowrap;
        }

        .slot-chip {
          display: inline-flex;
          align-items: center;
          background: #ecfdf5;
          color: #047857;
          border: 1px solid #a7f3d0;
          padding: 1px 3px;
          border-radius: 3.5px;
          font-size: 0.675rem;
          font-weight: 800;
          font-family: 'JetBrains Mono', 'Fira Code', monospace;
          white-space: nowrap;
        }

        .unassigned-chip {
          color: #94a3b8;
          font-style: italic;
          font-size: 0.7rem;
        }

        /* Badges */
        .badge {
          display: inline-flex;
          align-items: center;
          gap: 3px;
          padding: 1.5px 5px;
          border-radius: 4px;
          font-size: 0.7rem;
          font-weight: 700;
          white-space: nowrap;
          box-shadow: 0 1px 2px rgba(0, 0, 0, 0.03);
        }

        .badge-available {
          background: #ecfdf5;
          color: #047857;
          border: 1px solid #a7f3d0;
        }

        .badge-hold {
          background: #fffbeb;
          color: #b45309;
          border: 1px solid #fde68a;
        }

        .badge-picked {
          background: #f1f5f9;
          color: #64748b;
          border: 1px solid #cbd5e1;
        }

        /* Distinct Process Flow Badges */
        .badge-kanban-in {
          background: linear-gradient(135deg, #ecfdf5 0%, #d1fae5 100%);
          color: #047857;
          border: 1px solid #6ee7b7;
        }

        .badge-kanban-out {
          background: linear-gradient(135deg, #fff7ed 0%, #ffedd5 100%);
          color: #c2410c;
          border: 1px solid #fdba74;
        }

        .badge-kanban-rtn {
          background: linear-gradient(135deg, #faf5ff 0%, #f3e8ff 100%);
          color: #7e22ce;
          border: 1px solid #d8b4fe;
        }

        .badge-put {
          background: linear-gradient(135deg, #eff6ff 0%, #dbeafe 100%);
          color: #1d4ed8;
          border: 1px solid #bfdbfe;
        }

        .pv-pass {
          background: #ecfdf5;
          color: #047857;
          border: 1px solid #a7f3d0;
        }

        .pv-fail {
          background: #fef2f2;
          color: #dc2626;
          border: 1px solid #fecaca;
        }

        .badge-storage-age {
          background: #f8fafc;
          color: #334155;
          border: 1px solid #cbd5e1;
          font-weight: 600;
        }

        .badge-birth-to-in {
          background: #f0fdf4;
          color: #15803d;
          border: 1px solid #bbf7d0;
          font-weight: 700;
        }

        .badge-kanban-age {
          background: #faf5ff;
          color: #7c3aed;
          border: 1px solid #e9d5ff;
          font-weight: 700;
        }

        .badge-birth-age {
          background: #eff6ff;
          color: #1d4ed8;
          border: 1px solid #bfdbfe;
          font-weight: 700;
        }

        .inbound-date-subtext {
          font-size: 0.66rem;
          color: #64748b;
          margin-top: 1.5px;
          font-weight: 500;
          white-space: nowrap;
        }

        .no-birth-chip {
          color: #94a3b8;
          font-size: 0.72rem;
          font-style: italic;
        }

        .status-dot {
          width: 5px;
          height: 5px;
          border-radius: 50%;
          display: inline-block;
        }

        .status-dot-green { background: #10b981; box-shadow: 0 0 0 2px rgba(16, 185, 129, 0.2); }
        .status-dot-amber { background: #f59e0b; box-shadow: 0 0 0 2px rgba(245, 158, 11, 0.2); }
        .status-dot-slate { background: #94a3b8; }

        .audit-btn {
          color: #2563eb;
          text-decoration: none;
          display: inline-flex;
          align-items: center;
          justify-content: center;
          width: 24px;
          height: 24px;
          border-radius: 5px;
          background: #ffffff;
          border: 1.5px solid #dbeafe;
          transition: all 0.18s ease;
          box-shadow: 0 1px 2px rgba(37, 99, 235, 0.05);
        }

        .audit-btn:hover {
          color: #ffffff;
          background: #2563eb;
          border-color: #2563eb;
          transform: translateY(-1px);
          box-shadow: 0 3px 8px rgba(37, 99, 235, 0.25);
        }

        @keyframes pulse {
          0%, 100% { opacity: 1; }
          50% { opacity: 0.65; }
        }

        .location-link {
          display: inline-flex;
          align-items: center;
          gap: 4px;
          color: #2563eb;
          text-decoration: none;
          font-weight: 600;
        }

        .location-link:hover {
          text-decoration: underline;
        }

        .audit-link-btn {
          color: #475569;
          text-decoration: none;
          display: inline-flex;
          align-items: center;
          gap: 3px;
          font-size: 0.75rem;
          font-weight: 600;
          padding: 3px 7px;
          border-radius: 5px;
          background: #f8fafc;
          border: 1px solid #e2e8f0;
          transition: all 0.15s ease;
        }

        .audit-link-btn:hover {
          color: #2563eb;
          background: #eff6ff;
          border-color: #bfdbfe;
        }

        .spin {
          animation: spin 1s linear infinite;
        }

        @keyframes spin {
          from { transform: rotate(0deg); }
          to { transform: rotate(360deg); }
        }
      `}</style>

      {/* Top Reports Navigation Tabs */}
      <ReportsTabBar activeTab="aging" />

      {/* Top Header */}
      <div className="page-header">
        <div className="header-title-box">
          <div className="header-icon-pill">
            <FileBarChart size={24} />
          </div>
          <div>
            <h1 className="page-title">Inventory Aging & Dwell Analytics</h1>
            <p className="page-subtitle">
              Real-time FIFO storage duration and component birth aging
            </p>
          </div>
        </div>

        <div className="header-actions">
          {lastRefreshed && (
            <span className="last-refreshed-text">Updated {lastRefreshed}</span>
          )}

          <button
            className="btn-outline-action"
            onClick={() => {
              fetchStats();
              fetchBins();
              fetchAgingData(page, pageSize);
            }}
            title="Refresh statistics and records"
          >
            <RefreshCw size={13} className={tableLoading ? 'spin' : ''} /> Refresh
          </button>

          <div className="export-split-wrapper" ref={exportMenuRef}>
            <button
              type="button"
              className="btn-brand-solid export-main-btn"
              onClick={() => handleExport('xlsx')}
              disabled={exporting || tableLoading}
              title={
                totalItems > 10000
                  ? `Stream multi-sheet Excel (.xlsx) report (${totalItems.toLocaleString()} records, supports 10L+ across sheets)`
                  : 'Download styled Excel (.xlsx) report'
              }
            >
              <Download size={13} />
              {exporting
                ? (exportFormat === 'csv'
                    ? 'Starting CSV Stream...'
                    : (totalItems > 10000 ? 'Starting Excel (.xlsx) Stream...' : 'Generating Excel...'))
                : (totalItems > 10000
                    ? `Export Excel (${totalItems.toLocaleString()})`
                    : 'Export Excel (.xlsx)')}
            </button>
            <button
              type="button"
              className="export-toggle-btn"
              onClick={() => setExportMenuOpen((prev) => !prev)}
              disabled={exporting || tableLoading}
              title="Choose Excel (.xlsx) or Fast CSV (.csv) format"
              aria-label="Export format options"
              aria-expanded={exportMenuOpen}
            >
              <ChevronDown size={14} />
            </button>

            {exportMenuOpen && (
              <div className="export-dropdown-menu" role="menu">
                <button
                  type="button"
                  className="export-menu-item"
                  onClick={() => handleExport('xlsx')}
                  role="menuitem"
                >
                  <FileSpreadsheet size={16} color="#15803d" style={{ marginTop: 2, flexShrink: 0 }} />
                  <div>
                    <div className="export-menu-item-title">Excel Workbook (.xlsx)</div>
                    <div className="export-menu-item-desc">
                      {totalItems > 10000
                        ? `Multi-sheet stream (10L rows/sheet) for all ${totalItems.toLocaleString()} records`
                        : 'Styled Excel sheet with color badges & AutoFilter'}
                    </div>
                  </div>
                </button>

                <button
                  type="button"
                  className="export-menu-item"
                  onClick={() => handleExport('csv')}
                  role="menuitem"
                >
                  <FileText size={16} color="#2563eb" style={{ marginTop: 2, flexShrink: 0 }} />
                  <div>
                    <div className="export-menu-item-title">Fast CSV Stream (.csv)</div>
                    <div className="export-menu-item-desc">
                      Excel-ready UTF-8 CSV stream — fastest download for 10L+ records
                    </div>
                  </div>
                </button>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* KPI Summary Cards */}
      <div className="kpi-grid">
        {/* 1. Total Parts */}
        <div
          className={`kpi-card kpi-card-blue ${
            pickStatus === 'ACTIVE' && processStatus === 'ALL'
              ? 'active'
              : ''
          }`}
          onClick={() => {
            if (pickStatus === 'ACTIVE' && processStatus === 'ALL') {
              handlePickStatusSelect('ALL');
            } else {
              setProcessStatus('ALL');
              setPickStatus('ACTIVE');
              if (sortField === 'pick_scanned_at') {
                setSortField('scanned_at');
                setSortDirection('ASC');
              }
              setPage(1);
            }
          }}
          title="Click to filter active stock in Kardex (click again for All Statuses)"
        >
          <div className="kpi-icon-box">
            <Package size={17} />
          </div>
          <div className="kpi-content">
            <div className="kpi-label">Total Parts</div>
            <div className="kpi-value">{stats?.inventory.totalActive ?? 0}</div>
            <div className="kpi-subtext">
              Oldest: {stats?.inventory.oldestUnit ? `${stats.inventory.oldestUnit.age_days}d` : '0d'} in Kardex
            </div>
          </div>
        </div>

        {/* 2. Available */}
        <div
          className={`kpi-card kpi-card-emerald ${pickStatus === 'AVAILABLE' ? 'active' : ''}`}
          onClick={() => {
            handlePickStatusSelect(pickStatus === 'AVAILABLE' ? 'ALL' : 'AVAILABLE');
          }}
          title="Click to filter by Available stock"
        >
          <div className="kpi-icon-box">
            <CheckCircle2 size={17} />
          </div>
          <div className="kpi-content">
            <div className="kpi-label">Available</div>
            <div className="kpi-value">{stats?.inventory.totalAvailable ?? 0}</div>
            <div className="kpi-subtext">Ready for pick</div>
          </div>
        </div>

        {/* 3. Hold */}
        <div
          className={`kpi-card kpi-card-amber ${pickStatus === 'HOLD' ? 'active' : ''}`}
          onClick={() => {
            handlePickStatusSelect(pickStatus === 'HOLD' ? 'ALL' : 'HOLD');
          }}
          title="Click to filter by Hold / QA stock"
        >
          <div className="kpi-icon-box">
            <AlertTriangle size={17} />
          </div>
          <div className="kpi-content">
            <div className="kpi-label">Hold</div>
            <div className="kpi-value">{stats?.inventory.totalHold ?? 0}</div>
            <div className="kpi-subtext">QA / Quarantined</div>
          </div>
        </div>

        {/* 4. Picked */}
        <div
          className={`kpi-card kpi-card-slate ${pickStatus === 'PICKED' ? 'active' : ''}`}
          onClick={() => {
            handlePickStatusSelect(pickStatus === 'PICKED' ? 'ALL' : 'PICKED');
          }}
          title="Click to filter by Picked orders"
        >
          <div className="kpi-icon-box">
            <Boxes size={17} />
          </div>
          <div className="kpi-content">
            <div className="kpi-label">Picked</div>
            <div className="kpi-value">{stats?.inventory.totalPicked ?? 0}</div>
            <div className="kpi-subtext">Retrieved units</div>
          </div>
        </div>

        {/* 5. Kanban In */}
        <div
          className={`kpi-card kpi-card-purple ${
            processStatus === 'KANBAN-IN' && pickStatus !== 'PICKED'
              ? 'active'
              : ''
          }`}
          onClick={() => {
            const isKanban = processStatus === 'KANBAN-IN' && pickStatus !== 'PICKED';
            if (isKanban) {
              setProcessStatus('ALL');
              setPickStatus('ALL');
            } else {
              setProcessStatus('KANBAN-IN');
              setPickStatus('ACTIVE');
              if (sortField === 'pick_scanned_at') {
                setSortField('scanned_at');
                setSortDirection('ASC');
              }
            }
            setPage(1);
          }}
          title="Click to filter by Kanban In parts"
        >
          <div className="kpi-icon-box">
            <Boxes size={17} />
          </div>
          <div className="kpi-content">
            <div className="kpi-label">Kanban In</div>
            <div className="kpi-value">{stats?.kanban.totalActive ?? 0}</div>
            <div className="kpi-subtext">
              Oldest: {stats?.kanban.oldestUnit ? `${stats.kanban.oldestUnit.age_days}d` : 'None'} | {stats?.kanban.returnsCount ?? 0} RTN
            </div>
          </div>
        </div>
      </div>

      {/* Advanced Filters Toolbar */}
      <div className="filters-container">
        {/* Row 1: Search & Core Facets */}
        <div className="filters-primary-row">
          {/* Integrated Serial Search Box */}
          <div className="search-box">
            <Search size={15} color="#64748b" style={{ flexShrink: 0 }} />
            <input
              type="text"
              className="search-input"
              placeholder="Search serial, model, rev, batch, family, hold reason..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
            {searchQuery && (
              <button
                type="button"
                className="search-clear-btn"
                onClick={() => setSearchQuery('')}
                title="Clear Search"
              >
                <X size={13} />
              </button>
            )}
          </div>

          {/* Model Filter with Icon & Clear */}
          <div className="search-box">
            <Tag size={14} color="#64748b" style={{ flexShrink: 0 }} />
            <input
              type="text"
              className="search-input"
              placeholder="Model Number..."
              value={modelNumber}
              onChange={(e) => setModelNumber(e.target.value)}
            />
            {modelNumber && (
              <button
                type="button"
                className="search-clear-btn"
                onClick={() => setModelNumber('')}
                title="Clear Model"
              >
                <X size={13} />
              </button>
            )}
          </div>

          {/* Searchable Bin / Handling Unit Filter */}
          <BinFilterCombobox
            bins={binsList}
            unassignedTotalCount={unassignedTotalCount}
            unassignedActiveCount={unassignedActiveCount}
            value={binId}
            matchMode={binMatchMode}
            onChange={handleBinFilterChange}
            loading={binsLoading}
          />

          {/* Scanned By Filter Dropdown */}
          <select
            className="filter-select"
            value={scannedBy}
            onChange={(e) => {
              const val = e.target.value;
              setScannedBy(val);
              setDebouncedScannedBy(val);
              setPage(1);
            }}
            title="Filter by operator who scanned the serial number"
          >
            <option value="">All Scanned By</option>
            {operatorsList.map((op) => (
              <option key={op} value={op}>
                {op}
              </option>
            ))}
            {scannedBy && !operatorsList.includes(scannedBy) && (
              <option value={scannedBy}>{scannedBy}</option>
            )}
          </select>

          {/* Pick Status Filter */}
          <select
            className="filter-select"
            value={pickStatus}
            onChange={(e) => handlePickStatusSelect(e.target.value)}
            title="Filter by Kardex pick/stock status"
          >
            <option value="ALL">All Statuses</option>
            <option value="ACTIVE">In Stock (Available + Hold)</option>
            <option value="AVAILABLE">Available Only</option>
            <option value="HOLD">Hold Only</option>
            <option value="PICKED">Picked Only</option>
          </select>

          {/* MES & KANBAN IN Duration Filter */}
          <select
            className="filter-select"
            value={ageBucket}
            onChange={(e) => handleAgeBucketChange(e.target.value as AgeBucket)}
            title="Filter by MES & KANBAN IN duration"
          >
            <option value="ALL">All MES & KANBAN IN Ages</option>
            <option value="<24h">&lt; 24 Hours (New Today)</option>
            <option value="1-3">1 - 3 Days</option>
            <option value="4-7">4 - 7 Days</option>
            <option value="8-15">8 - 15 Days</option>
            <option value="16-30">16 - 30 Days</option>
            <option value="31-60">31 - 60 Days</option>
            <option value="61-120">61 - 120 Days</option>
            <option value="120+">120+ Days</option>
            <option value="30+">30+ Days (All Critical)</option>
            <option value="60+">60+ Days (Severe Overdue)</option>
          </select>

          {/* Process Filter */}
          <select
            className="filter-select"
            value={processStatus}
            onChange={(e) => handleProcessStatusSelect(e.target.value)}
            title="Filter by process flow (Kanban-In, Kanban-Out, Returns)"
          >
            <option value="ALL">All Processes</option>
            <option value="KANBAN-IN">KANBAN-IN</option>
            <option value="KANBAN-RTN">KANBAN-RTN (Returns)</option>
            <option value="KANBAN-OUT">KANBAN-OUT (Picked)</option>
          </select>

          {/* Sort Control */}
          <select
            className="filter-select"
            value={`${sortField}:${sortDirection}`}
            onChange={(e) => {
              const [f, d] = e.target.value.split(':');
              setSortField(f);
              setSortDirection(d as 'ASC' | 'DESC');
              setPage(1);
            }}
            title="Sort records"
          >
            <option value="scanned_at:ASC">FIFO Priority (Oldest Inbound First)</option>
            <option value="scanned_at:DESC">Newest Inbound First</option>
            <option value="pick_scanned_at:DESC">Newest Outbound Pick First</option>
            <option value="pick_scanned_at:ASC">Oldest Outbound Pick First</option>
            <option value="birth_date:ASC">Oldest PCB (SMT Birth Date)</option>
            <option value="birth_date:DESC">Newest PCB (SMT Birth Date)</option>
            <option value="serial_number:ASC">Serial Number (A → Z)</option>
            <option value="serial_number:DESC">Serial Number (Z → A)</option>
            <option value="model_number:ASC">Model Number (A → Z)</option>
            <option value="model_number:DESC">Model Number (Z → A)</option>
          </select>
        </div>

        {/* Row 2: Timeline Filter, Active Counter & Reset */}
        <div className="filters-secondary-row">
          <div className="date-section">
            <span className="filter-label" title="Automatically filters by Pick date for Picked / KANBAN-OUT, Inbound date for In-Stock / KANBAN-IN, or either date when All is selected">
              <Calendar size={13} />
              <span>Date:</span>
            </span>

            {/* Quick Date Presets */}
            <div className="date-preset-group" role="group" aria-label="Date Quick Presets">
              {[
                { key: 'all' as const, label: 'All' },
                { key: 'today' as const, label: 'Today' },
                { key: 'yesterday' as const, label: 'Yesterday' },
                { key: '7d' as const, label: '7D' },
                { key: '30d' as const, label: '30D' },
              ].map((preset) => (
                <button
                  key={preset.key}
                  type="button"
                  className={`date-preset-btn ${datePreset === preset.key ? 'active' : ''}`}
                  onClick={() => handleInboundPreset(preset.key)}
                >
                  {preset.label}
                </button>
              ))}
            </div>

            {/* Segmented Clean Date & Time Range Controls */}
            <div className="datetime-filter-container">
              {/* FROM BLOCK */}
              <div className={`datetime-slot ${startDate && !startBoundary ? 'invalid' : ''}`}>
                <span className="datetime-slot-tag">FROM</span>
                <input
                  type="date"
                  className="dt-date-input"
                  value={startDate}
                  max={endDate || undefined}
                  onChange={(e) => {
                    const val = e.target.value;
                    setStartDate(val);
                    if (val && !startTime) setStartTime('00:00:00');
                    if (!val) setStartTime('');
                    setDatePreset(val || endDate ? 'custom' : 'all');
                    setAgeBucket('ALL');
                    setPage(1);
                  }}
                  title="Inbound Start Date"
                />
                <div className="dt-time-divider">
                  <input
                    type="time"
                    step="1"
                    className="dt-time-input"
                    value={startTime}
                    onChange={(e) => {
                      const nextTime = e.target.value;
                      setStartTime(nextTime);
                      if (nextTime && !startDate) {
                        setStartDate(formatDateInputValue(new Date()));
                      }
                      setDatePreset('custom');
                      setShiftFilter('ALL');
                      setAgeBucket('ALL');
                      setPage(1);
                    }}
                    title="Inbound Start Time (HH:MM:SS)"
                  />
                </div>
              </div>

              <span className="datetime-range-arrow">→</span>

              {/* TO BLOCK */}
              <div
                className={`datetime-slot ${
                  (endDate && !endBoundary) || (dateRangeInfo && !dateRangeInfo.isValid) ? 'invalid' : ''
                }`}
              >
                <span className="datetime-slot-tag">TO</span>
                <input
                  type="date"
                  className="dt-date-input"
                  value={endDate}
                  min={startDate || undefined}
                  onChange={(e) => {
                    const val = e.target.value;
                    setEndDate(val);
                    if (val && !endTime) setEndTime('23:59:59');
                    if (!val) setEndTime('');
                    setDatePreset(startDate || val ? 'custom' : 'all');
                    setAgeBucket('ALL');
                    setPage(1);
                  }}
                  title="Inbound End Date"
                />
                <div className="dt-time-divider">
                  <input
                    type="time"
                    step="1"
                    className="dt-time-input"
                    value={endTime}
                    onChange={(e) => {
                      const nextTime = e.target.value;
                      setEndTime(nextTime);
                      if (nextTime && !endDate) {
                        setEndDate(formatDateInputValue(new Date()));
                      }
                      setDatePreset('custom');
                      setShiftFilter('ALL');
                      setAgeBucket('ALL');
                      setPage(1);
                    }}
                    title="Inbound End Time (HH:MM:SS)"
                  />
                </div>
                <button
                  type="button"
                  className="dt-now-btn"
                  onClick={() => {
                    const now = new Date();
                    const todayStr = formatDateInputValue(now);
                    const nowTimeStr = formatTimeInputValue(now);
                    setEndDate(todayStr);
                    setEndTime(nowTimeStr);
                    if (!startDate) {
                      setStartDate(todayStr);
                      setStartTime('00:00:00');
                    }
                    setDatePreset('custom');
                    setShiftFilter('ALL');
                    setAgeBucket('ALL');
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
                  onClick={() => handleInboundPreset('all')}
                  title="Clear Inbound Date Filter"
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
          </div>
        </div>

        {/* Row 3: Shift Filter, Record Summary & Reset */}
        <div className="filters-shift-row">
          <div className="shift-section">
            <span
              className="filter-label"
              title="Filter by production shift. Single-day dates auto-fill the exact shift window (including Next Day for 3rd shift); All / 7D / 30D / multi-day ranges filter shift hours across all selected days."
            >
              <Clock size={13} />
              <span>Shift:</span>
            </span>

            <div className="shift-preset-group" role="group" aria-label="Shift Filter Options">
              <button
                type="button"
                className={`shift-preset-btn ${shiftFilter === 'ALL' ? 'active' : ''}`}
                onClick={() => handleShiftSelect('ALL')}
              >
                All Shifts
              </button>
              {SHIFT_OPTIONS.map((shiftDef) => (
                <button
                  key={shiftDef.id}
                  type="button"
                  className={`shift-preset-btn ${shiftFilter === shiftDef.id ? 'active' : ''}`}
                  onClick={() => handleShiftSelect(shiftDef.id)}
                  title={`${shiftDef.label}: ${shiftDef.displayRange}`}
                >
                  <span>{shiftDef.label}</span>
                  <span className="shift-time-tag">{shiftDef.timeLabel}</span>
                </button>
              ))}
            </div>

            <button
              type="button"
              className="shift-current-btn"
              onClick={handleCurrentShiftSelect}
              title="Select the currently running shift right now"
            >
              <Zap size={12} />
              <span>Current Shift</span>
            </button>

            {shiftFilter !== 'ALL' && (
              <span className="shift-info-badge">
                <Clock size={11} />
                <span>
                  {isSingleShift
                    ? `${SHIFT_DEFINITIONS[shiftFilter].label} Window${
                        SHIFT_DEFINITIONS[shiftFilter].crossesMidnight ? ' (Next Day)' : ''
                      }`
                    : `${SHIFT_DEFINITIONS[shiftFilter].label} Hours (${
                        datePreset === 'all' && !startDate && !endDate ? 'All Dates' : 'Multi-Day'
                      })`}
                </span>
              </span>
            )}
          </div>

          <div className="secondary-actions">
            <span className="records-count-chip">
              Showing {data.length} of {totalItems} records
            </span>

            {/* Always-Visible Reset Filters */}
            <button
              type="button"
              className={`btn-reset-filters ${activeFiltersCount === 0 ? 'disabled' : ''}`}
              onClick={handleResetFilters}
              disabled={activeFiltersCount === 0}
              title={activeFiltersCount > 0 ? 'Clear all active filters' : 'Default filters applied'}
            >
              <RotateCcw size={12} /> Reset {activeFiltersCount > 0 ? `(${activeFiltersCount})` : ''}
            </button>
          </div>
        </div>
      </div>

      {/* Main Data Table */}
      <div className="table-card">
        {tableLoading ? (
          <div style={{ padding: '3.5rem 0' }}>
            <Loader message="Loading aging records..." />
          </div>
        ) : tableError ? (
          <div style={{ padding: '2rem 1rem' }}>
            <EmptyState
              title="Failed to load report records"
              description={tableError}
              action={
                <button
                  className="btn-outline-action"
                  onClick={() => fetchAgingData(page, pageSize)}
                  style={{ marginTop: '0.5rem' }}
                >
                  <RefreshCw size={12} /> Retry
                </button>
              }
            />
          </div>
        ) : data.length === 0 ? (
          <div style={{ padding: '2rem 1rem' }}>
            <EmptyState
              title={hasInvalidDateInput ? 'Invalid Date range' : 'No records found'}
              description={
                hasInvalidDateInput
                  ? dateRangeInfo?.text || 'Please enter a valid date range where Start is before End.'
                  : 'No serial numbers match the selected criteria. Try adjusting your search query, bin filter, date range, or clearing active filters.'
              }
              action={
                <button className="btn-outline-action" onClick={handleResetFilters} style={{ marginTop: '0.5rem' }}>
                  <RotateCcw size={12} /> Clear All Filters
                </button>
              }
            />
          </div>
        ) : (
          <div className="table-responsive">
            <table className="aging-table">
              <thead>
                <tr>
                  <th
                    className="sortable-th"
                    onClick={() => {
                      if (sortField === 'serial_number') {
                        setSortDirection(sortDirection === 'ASC' ? 'DESC' : 'ASC');
                      } else {
                        setSortField('serial_number');
                        setSortDirection('ASC');
                      }
                      setPage(1);
                    }}
                  >
                    Serial {sortField === 'serial_number' && (sortDirection === 'ASC' ? '↑' : '↓')}
                  </th>
                  <th
                    className="sortable-th"
                    onClick={() => {
                      if (sortField === 'model_number') {
                        setSortDirection(sortDirection === 'ASC' ? 'DESC' : 'ASC');
                      } else {
                        setSortField('model_number');
                        setSortDirection('ASC');
                      }
                      setPage(1);
                    }}
                  >
                    Model {sortField === 'model_number' && (sortDirection === 'ASC' ? '↑' : '↓')}
                  </th>
                  <th
                    className="sortable-th text-center"
                    onClick={() => {
                      if (sortField === 'revision') {
                        setSortDirection(sortDirection === 'ASC' ? 'DESC' : 'ASC');
                      } else {
                        setSortField('revision');
                        setSortDirection('ASC');
                      }
                      setPage(1);
                    }}
                  >
                    Revision {sortField === 'revision' && (sortDirection === 'ASC' ? '↑' : '↓')}
                  </th>
                  <th
                    className="sortable-th text-center"
                    onClick={() => {
                      if (sortField === 'batch_id') {
                        setSortDirection(sortDirection === 'ASC' ? 'DESC' : 'ASC');
                      } else {
                        setSortField('batch_id');
                        setSortDirection('ASC');
                      }
                      setPage(1);
                    }}
                  >
                    Batch ID {sortField === 'batch_id' && (sortDirection === 'ASC' ? '↑' : '↓')}
                  </th>
                  <th
                    className="sortable-th text-center"
                    onClick={() => {
                      if (sortField === 'family_text') {
                        setSortDirection(sortDirection === 'ASC' ? 'DESC' : 'ASC');
                      } else {
                        setSortField('family_text');
                        setSortDirection('ASC');
                      }
                      setPage(1);
                    }}
                  >
                    Family {sortField === 'family_text' && (sortDirection === 'ASC' ? '↑' : '↓')}
                  </th>
                  <th>Location</th>
                  <th className="text-center">Process</th>
                  <th className="text-center">PV</th>
                  {/* Birth Date */}
                  <th
                    className="sortable-th text-center"
                    onClick={() => {
                      if (sortField === 'birth_date') {
                        setSortDirection(sortDirection === 'ASC' ? 'DESC' : 'ASC');
                      } else {
                        setSortField('birth_date');
                        setSortDirection('ASC');
                      }
                      setPage(1);
                    }}
                    title="SMT Board Birth Date"
                  >
                    Birth Date {sortField === 'birth_date' && (sortDirection === 'ASC' ? '↑' : '↓')}
                  </th>
                  {/* IN Date & Time */}
                  <th
                    className="sortable-th text-center"
                    onClick={() => {
                      if (sortField === 'scanned_at') {
                        setSortDirection(sortDirection === 'ASC' ? 'DESC' : 'ASC');
                      } else {
                        setSortField('scanned_at');
                        setSortDirection('ASC');
                      }
                      setPage(1);
                    }}
                    title="Inbound Scan Date & Time"
                  >
                    IN Date & Time {sortField === 'scanned_at' && (sortDirection === 'ASC' ? '↑' : '↓')}
                  </th>
                  {/* OUT Date & Time */}
                  <th
                    className="sortable-th text-center"
                    onClick={() => {
                      if (sortField === 'pick_scanned_at') {
                        setSortDirection(sortDirection === 'ASC' ? 'DESC' : 'ASC');
                      } else {
                        setSortField('pick_scanned_at');
                        setSortDirection('DESC');
                      }
                      setPage(1);
                    }}
                    title="Outbound Pick Date & Time"
                  >
                    OUT Date & Time {sortField === 'pick_scanned_at' && (sortDirection === 'ASC' ? '↑' : '↓')}
                  </th>
                  {/* 1. Birth to Kanban IN */}
                  <th title="Pre-Storage Dwell: Birth to Kanban IN">Birth → IN</th>

                  {/* 2. Aging (Kanban IN to OUT) */}
                  <th
                    className="sortable-th"
                    onClick={() => {
                      if (sortField === 'scanned_at') {
                        setSortDirection(sortDirection === 'ASC' ? 'DESC' : 'ASC');
                      } else {
                        setSortField('scanned_at');
                        setSortDirection('ASC');
                      }
                      setPage(1);
                    }}
                    title="Storage Dwell: Aging from Kanban IN to OUT (or to Present if still in Kardex)"
                  >
                    IN → OUT (Aging) {sortField === 'scanned_at' && (sortDirection === 'ASC' ? '↑' : '↓')}
                  </th>

                  {/* 3. Total SMT Birth Aging */}
                  <th
                    className="sortable-th"
                    onClick={() => {
                      if (sortField === 'birth_date') {
                        setSortDirection(sortDirection === 'ASC' ? 'DESC' : 'ASC');
                      } else {
                        setSortField('birth_date');
                        setSortDirection('ASC');
                      }
                      setPage(1);
                    }}
                    title="Total Board Lifespan since SMT Birth"
                  >
                    SMT Age {sortField === 'birth_date' && (sortDirection === 'ASC' ? '↑' : '↓')}
                  </th>
                  <th>Status</th>
                  <th
                    className="sortable-th"
                    onClick={() => {
                      if (sortField === 'hold_reason') {
                        setSortDirection(sortDirection === 'ASC' ? 'DESC' : 'ASC');
                      } else {
                        setSortField('hold_reason');
                        setSortDirection('ASC');
                      }
                      setPage(1);
                    }}
                    title="Hold reason from Hold Excel sync or operator entry"
                  >
                    Hold Reason {sortField === 'hold_reason' && (sortDirection === 'ASC' ? '↑' : '↓')}
                  </th>
                  <th
                    className="sortable-th"
                    onClick={() => {
                      if (sortField === 'scanned_by') {
                        setSortDirection(sortDirection === 'ASC' ? 'DESC' : 'ASC');
                      } else {
                        setSortField('scanned_by');
                        setSortDirection('ASC');
                      }
                      setPage(1);
                    }}
                    title="Operator who scanned this unit"
                  >
                    Scanned By {sortField === 'scanned_by' && (sortDirection === 'ASC' ? '↑' : '↓')}
                  </th>
                  <th style={{ width: '45px', textAlign: 'center', padding: '8px 4px' }}>Audit</th>
                </tr>
              </thead>
              <tbody>
                {data.map((row) => {
                  const isCopied = copiedSerial === row.serial_number;

                  return (
                    <tr key={row.id}>
                      {/* Serial Number with Copy */}
                      <td>
                        <div className="d-flex align-items-center justify-content-between gap-1">
                          <Link
                            href={`/app/logs/${encodeURIComponent(row.serial_number)}`}
                            className="text-decoration-none fw-bold"
                            style={{
                              fontFamily: 'SFMono-Regular, Menlo, Monaco, Consolas, monospace',
                              fontSize: '13px',
                              color: '#2563eb',
                            }}
                            title={`View Audit Log for ${row.serial_number}`}
                          >
                            {row.serial_number}
                          </Link>
                          <button
                            type="button"
                            className="btn btn-sm p-1 border-0 text-muted ms-1"
                            onClick={(e) => {
                              e.stopPropagation();
                              copyToClipboard(row.serial_number);
                            }}
                            title={isCopied ? 'Copied!' : 'Copy Serial Number'}
                            style={{ lineHeight: 1 }}
                          >
                            {isCopied ? (
                              <Check size={14} className="text-success" />
                            ) : (
                              <Copy size={13} className="text-secondary" />
                            )}
                          </button>
                        </div>
                      </td>

                      {/* Model Number */}
                      <td>
                        <div className="d-flex align-items-center justify-content-between gap-1" style={{ maxWidth: '170px' }}>
                          <span className="fw-semibold text-dark" style={{ fontSize: '13px' }}>
                            {row.model_number || '-'}
                          </span>
                          {row.model_number && (
                            <button
                              type="button"
                              className="btn btn-sm p-1 border-0 text-muted ms-1"
                              onClick={(e) => {
                                e.stopPropagation();
                                copyToClipboard(row.model_number);
                                setCopiedModel(row.model_number);
                                setTimeout(() => setCopiedModel(null), 1800);
                              }}
                              title={copiedModel === row.model_number ? 'Copied Model!' : 'Copy Model Number'}
                              style={{ lineHeight: 1 }}
                            >
                              {copiedModel === row.model_number ? (
                                <Check size={14} className="text-success" />
                              ) : (
                                <Copy size={13} className="text-secondary" />
                              )}
                            </button>
                          )}
                        </div>
                      </td>

                      {/* Revision */}
                      <td className="text-center" style={{ whiteSpace: 'nowrap' }}>
                        {row.revision ? (
                          <span
                            className="badge"
                            style={{
                              background: '#f1f5f9',
                              color: '#334155',
                              border: '1px solid #cbd5e1',
                              fontSize: '11px',
                              fontWeight: 700,
                              padding: '3px 7px',
                            }}
                          >
                            {row.revision}
                          </span>
                        ) : (
                          <span className="text-muted" style={{ fontSize: '12px' }}>N/A</span>
                        )}
                      </td>

                      {/* Batch ID */}
                      <td className="text-center" style={{ whiteSpace: 'nowrap' }}>
                        {row.batch_id ? (
                          <span
                            className="badge font-monospace"
                            style={{
                              background: '#ecfeff',
                              color: '#0e7490',
                              border: '1px solid #a5f3fc',
                              fontSize: '11px',
                              fontWeight: 700,
                              padding: '3px 7px',
                            }}
                          >
                            {row.batch_id}
                          </span>
                        ) : (
                          <span className="text-muted" style={{ fontSize: '12px' }}>N/A</span>
                        )}
                      </td>

                      {/* Family */}
                      <td className="text-center" style={{ whiteSpace: 'nowrap' }}>
                        {row.family_text ? (
                          <span
                            className="badge"
                            style={{
                              background: '#f0fdf4',
                              color: '#15803d',
                              border: '1px solid #bbf7d0',
                              fontSize: '11px',
                              fontWeight: 700,
                              padding: '3px 7px',
                            }}
                          >
                            {row.family_text}
                          </span>
                        ) : (
                          <span className="text-muted" style={{ fontSize: '12px' }}>N/A</span>
                        )}
                      </td>

                      {/* Location (Handling Unit & Slot) */}
                      <td>
                        {row.hu_id ? (
                          <div className="location-container">
                            <Link href={`/app/bins/${row.hu_id}`} className="hu-chip" title="View Handling Unit Details">
                              <Box size={12} />
                              <span>{row.hu_id}</span>
                            </Link>
                            {row.compartment_number !== null && row.compartment_number !== undefined && (
                              <span className="slot-chip" title="Compartment Socket">
                                #{String(row.compartment_number).padStart(2, '0')}
                              </span>
                            )}
                            <button
                              type="button"
                              className={`loc-filter-btn ${
                                binMatchMode === 'exact' &&
                                debouncedBinId.trim().toUpperCase() === row.hu_id.toUpperCase()
                                  ? 'active'
                                  : ''
                              }`}
                              onClick={() => {
                                const isSame =
                                  binMatchMode === 'exact' &&
                                  debouncedBinId.trim().toUpperCase() === row.hu_id!.toUpperCase();
                                handleBinFilterChange(isSame ? '' : row.hu_id!, isSame ? 'partial' : 'exact', true);
                              }}
                              title={
                                binMatchMode === 'exact' &&
                                debouncedBinId.trim().toUpperCase() === row.hu_id.toUpperCase()
                                  ? `Clear ${row.hu_id} filter`
                                  : `Filter report by ${row.hu_id}`
                              }
                            >
                              <Filter size={11} />
                            </button>
                          </div>
                        ) : (
                          <div className="location-container">
                            <span className="unassigned-chip">Unassigned</span>
                            <button
                              type="button"
                              className={`loc-filter-btn ${debouncedBinId === '__UNASSIGNED__' ? 'active' : ''}`}
                              onClick={() => {
                                const isSame = debouncedBinId === '__UNASSIGNED__';
                                handleBinFilterChange(isSame ? '' : '__UNASSIGNED__', 'exact', true);
                              }}
                              title={
                                debouncedBinId === '__UNASSIGNED__'
                                  ? 'Clear Unassigned filter'
                                  : 'Filter Unassigned records'
                              }
                            >
                              <Filter size={11} />
                            </button>
                          </div>
                        )}
                      </td>

                      {/* Process Flow Badge */}
                      <td className="text-center">
                        {renderProcessBadge(row.process_status)}
                      </td>

                      {/* PV Validation Status */}
                      <td className="text-center">
                        <span
                          className={`badge ${
                            row.pv_status === 'PASS'
                              ? 'bg-success'
                              : row.pv_status === 'FAIL'
                              ? 'bg-danger'
                              : 'bg-secondary'
                          }`}
                          style={{
                            fontSize: '11px',
                            fontWeight: 700,
                            letterSpacing: '0.3px',
                            padding: '4px 8px',
                          }}
                        >
                          {row.pv_status || 'PASS'}
                        </span>
                      </td>

                      {/* Birth Date */}
                      <td className="text-center" style={{ whiteSpace: 'nowrap' }}>
                        {row.birth_date && row.birth_date !== 'N/A' ? (
                          <span className="text-dark fw-semibold" style={{ fontSize: '12.5px' }}>
                            <Calendar size={12} className="me-1 text-secondary" style={{ verticalAlign: '-1px' }} />
                            {formatIndianDate(row.birth_date)}
                          </span>
                        ) : (
                          <span className="text-muted" style={{ fontSize: '12px' }}>-</span>
                        )}
                      </td>

                      {/* IN Date & Time */}
                      <td className="text-center" style={{ whiteSpace: 'nowrap' }}>
                        {row.scanned_at ? (
                          <span className="text-dark fw-semibold" style={{ fontSize: '12.5px' }} title={`Inbound: ${formatIndianDateTime(row.scanned_at)}`}>
                            <Clock size={12} className="me-1 text-primary" style={{ verticalAlign: '-1px' }} />
                            {formatIndianDateTime(row.scanned_at)}
                          </span>
                        ) : (
                          <span className="text-muted" style={{ fontSize: '12px' }}>-</span>
                        )}
                      </td>

                      {/* OUT Date & Time */}
                      <td className="text-center" style={{ whiteSpace: 'nowrap' }}>
                        {row.pick_status === 'PICKED' || row.is_picked ? (
                          row.pick_date ? (
                            <span className="text-dark fw-semibold" style={{ fontSize: '12.5px' }} title={`Outbound Pick: ${formatIndianDateTime(row.pick_date)}`}>
                              <Clock size={12} className="me-1 text-warning" style={{ verticalAlign: '-1px' }} />
                              {formatIndianDateTime(row.pick_date)}
                            </span>
                          ) : (
                            <span className="badge bg-warning text-dark" style={{ fontSize: '11px', fontWeight: 600 }}>PICKED</span>
                          )
                        ) : (
                          <span
                            className="badge"
                            style={{
                              background: '#dcfce7',
                              color: '#166534',
                              border: '1px solid #bbf7d0',
                              fontSize: '11px',
                              fontWeight: 700,
                              padding: '3px 7px',
                            }}
                          >
                            In Kardex
                          </span>
                        )}
                      </td>

                      {/* 1. Birth to Kanban IN (Days) */}
                      <td>
                        {(() => {
                          const birthDate = row.birth_date && row.birth_date !== 'N/A' ? new Date(row.birth_date) : null;
                          const scannedDate = row.scanned_at ? new Date(row.scanned_at) : null;
                          const bToInDays =
                            typeof row.birth_to_in_days === 'number'
                              ? row.birth_to_in_days
                              : birthDate && scannedDate
                                ? Math.max(0, Math.floor((scannedDate.getTime() - birthDate.getTime()) / (1000 * 60 * 60 * 24)))
                                : null;

                          return bToInDays !== null ? (
                            <span
                              className="badge badge-birth-to-in"
                              title={`Pre-Storage Buffer: ${bToInDays} Days from SMT Birth to Kanban IN`}
                            >
                              <Clock size={10} />
                              <strong>{bToInDays}d</strong>
                            </span>
                          ) : (
                            <span className="no-birth-chip">N/A</span>
                          );
                        })()}
                      </td>

                      {/* 2. Aging (Kanban IN to OUT / Present) Days */}
                      <td>
                        {(() => {
                          const inOutDays = typeof row.kanban_in_out_days === 'number' ? row.kanban_in_out_days : row.kardex_age_days;
                          const inOutHours = typeof row.kanban_in_out_hours === 'number' ? row.kanban_in_out_hours : row.kardex_age_hours;
                          const mins = typeof row.kardex_age_minutes === 'number'
                            ? row.kardex_age_minutes
                            : (row.scanned_at ? Math.floor((Math.max(0, Date.now() - new Date(row.scanned_at).getTime()) % (1000 * 60 * 60)) / (1000 * 60)) : 0);

                          const isPicked = row.is_picked && row.pick_date;

                          return (
                            <div>
                              <span
                                className={`badge ${row.is_kanban ? 'badge-kanban-age' : 'badge-storage-age'}`}
                                title={
                                  isPicked
                                    ? `Completed Aging (Kanban IN to OUT): ${inOutDays} Days (${inOutHours}h ${mins}m)`
                                    : `Live Storage Aging (IN to Present): ${inOutDays} Days (${inOutHours}h ${mins}m) currently sitting in Kardex`
                                }
                              >
                                <Zap size={10} />
                                <strong>{inOutDays}d</strong>
                                <span style={{ opacity: 0.85, fontWeight: 500, fontSize: '9px' }}>({inOutHours}h)</span>
                              </span>
                              {row.scanned_at && (
                                <div
                                  className="inbound-date-subtext"
                                  title={`IN: ${formatIndianDateTime(row.scanned_at)}${isPicked ? ` → OUT: ${formatIndianDateTime(row.pick_date!)}` : ' (Still in Kardex)'}`}
                                >
                                  {formatIndianDate(row.scanned_at)}
                                  {isPicked ? (
                                    <> → {formatIndianDate(row.pick_date!)}</>
                                  ) : (
                                    <span style={{ color: '#059669', fontWeight: 600 }}> (In Kardex)</span>
                                  )}
                                </div>
                              )}
                            </div>
                          );
                        })()}
                      </td>

                      {/* 3. Total SMT Birth Aging */}
                      <td>
                        {row.birth_date && row.birth_date !== 'N/A' && row.birth_age_days !== null && row.birth_age_days !== undefined ? (
                          <div>
                            <span className="badge badge-birth-age" title={`Total Board Lifespan since SMT Birth: ${row.birth_age_days} Days Old`}>
                              <Calendar size={10} /> <strong>{row.birth_age_days}d</strong>
                            </span>
                            <div className="inbound-date-subtext">
                              {formatIndianDate(row.birth_date)}
                            </div>
                          </div>
                        ) : (
                          <span className="no-birth-chip">N/A</span>
                        )}
                      </td>

                      {/* Inventory / Pick Status */}
                      <td>
                        <span
                          className={`badge ${
                            row.pick_status === 'AVAILABLE'
                              ? 'badge-available'
                              : row.pick_status === 'HOLD'
                              ? 'badge-hold'
                              : 'badge-picked'
                          }`}
                        >
                          <span
                            className={`status-dot ${
                              row.pick_status === 'AVAILABLE'
                                ? 'status-dot-green'
                                : row.pick_status === 'HOLD'
                                ? 'status-dot-amber'
                                : 'status-dot-slate'
                            }`}
                          />
                          {row.pick_status}
                        </span>
                      </td>

                      {/* Hold Reason */}
                      <td style={{ minWidth: '160px', maxWidth: '240px' }}>
                        {row.hold_reason ? (
                          <div
                            className="d-flex flex-column gap-1"
                            title={`${row.hold_source ? `[${row.hold_source}] ` : ''}${row.hold_type ? `${row.hold_type}: ` : ''}${row.hold_reason}`}
                          >
                            <span
                              style={{
                                display: 'inline-block',
                                backgroundColor: row.pick_status === 'HOLD' ? '#fffbeb' : '#f8fafc',
                                color: row.pick_status === 'HOLD' ? '#92400e' : '#475569',
                                border: row.pick_status === 'HOLD' ? '1px solid #fde68a' : '1px solid #cbd5e1',
                                borderRadius: '4px',
                                fontSize: '11.5px',
                                fontWeight: 600,
                                lineHeight: 1.35,
                                padding: '3px 7px',
                                whiteSpace: 'normal',
                                wordBreak: 'break-word',
                              }}
                            >
                              {row.hold_reason}
                            </span>
                            {(row.hold_source || row.hold_type) && (
                              <span className="text-muted" style={{ fontSize: '10.5px', fontWeight: 600 }}>
                                {[row.hold_source, row.hold_type].filter(Boolean).join(' · ')}
                              </span>
                            )}
                          </div>
                        ) : row.pick_status === 'HOLD' ? (
                          <span className="badge badge-hold">On Hold</span>
                        ) : (row.hold_excel_status || row.hold_excel_reason) ? (
                          <div
                            className="d-flex flex-column gap-1"
                            title={`Matched in Hold Excel (${row.hold_excel_status || 'Release'})${row.hold_excel_type ? ` · ${row.hold_excel_type}` : ''}${row.hold_excel_reason ? `: ${row.hold_excel_reason}` : ''}`}
                          >
                            <span
                              style={{
                                display: 'inline-block',
                                backgroundColor: '#ecfdf5',
                                color: '#047857',
                                border: '1px solid #a7f3d0',
                                borderRadius: '4px',
                                fontSize: '10.5px',
                                fontWeight: 700,
                                padding: '1px 6px',
                                width: 'fit-content',
                              }}
                            >
                              Excel: {row.hold_excel_status || 'Release'}
                            </span>
                            {row.hold_excel_reason && (
                              <span
                                style={{
                                  display: 'inline-block',
                                  backgroundColor: '#f8fafc',
                                  color: '#475569',
                                  border: '1px solid #cbd5e1',
                                  borderRadius: '4px',
                                  fontSize: '11px',
                                  fontWeight: 600,
                                  lineHeight: 1.3,
                                  padding: '3px 6px',
                                  whiteSpace: 'normal',
                                  wordBreak: 'break-word',
                                }}
                              >
                                {row.hold_excel_reason}
                              </span>
                            )}
                          </div>
                        ) : (
                          <span className="no-birth-chip">-</span>
                        )}
                      </td>

                      {/* Scanned By Operator */}
                      <td>
                        <span className="operator-chip" title={`Scanned by ${row.scanned_by || 'SYSTEM'}`}>
                          <User size={11} />
                          <span>{row.scanned_by || 'SYSTEM'}</span>
                        </span>
                      </td>

                      {/* Audit Log Link */}
                      <td style={{ textAlign: 'center' }}>
                        <Link
                          href={`/app/logs/${encodeURIComponent(row.serial_number)}`}
                          className="audit-btn"
                          title={`View audit log for ${row.serial_number}`}
                        >
                          <ExternalLink size={13} />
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

      {/* Pagination Bar */}
      <Pagination
        currentPage={page}
        totalPages={totalPages}
        totalItems={totalItems}
        pageSize={pageSize}
        onPageChange={(newPage) => setPage(newPage)}
        onPageSizeChange={(newSize) => {
          setPageSize(newSize);
          setPage(1);
        }}
        pageSizeOptions={[25, 50, 100, 200]}
      />
    </div>
  );
}
