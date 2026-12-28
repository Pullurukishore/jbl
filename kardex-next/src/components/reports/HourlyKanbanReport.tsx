'use client';

import React, { useState, useEffect, useCallback, useMemo, useRef, useSyncExternalStore } from 'react';
import Link from 'next/link';
import { apiGet, apiPost } from '@/lib/api';
import {
  ShiftId,
  DatePreset,
  SHIFT_DEFINITIONS,
  SHIFT_OPTIONS,
  formatDateInputValue,
  parseLocalDateInput,
  isSingleShiftWindow,
  computePresetSelection,
  computeShiftSelection,
  getClientTimeZone,
} from '@/lib/shift';
import {
  HourlyMode,
  HourlyGroupMode,
  HourlyProcessType,
  HourlyKanbanSummaryResponse,
  HourlyBucketRow,
  HourlyMaterialTotalRow,
  BinFilterOption,
  AgingBinsResponse,
  HourlyFamiliesResponse,
} from '@/types/report';
import { BinFilterCombobox, BinMatchMode } from '@/components/reports/BinFilterCombobox';
import { ReportsTabBar } from '@/components/reports/ReportsTabBar';
import {
  HourlySerialDrilldownModal,
  DrilldownTarget,
} from '@/components/reports/HourlySerialDrilldownModal';
import { exportHourlyReportToExcel, HourlyExportContext } from '@/lib/hourlyReportExport';
import { Pagination } from '@/components/shared/Pagination';
import { Loader } from '@/components/shared/Loader';
import { EmptyState } from '@/components/shared/EmptyState';
import { formatCycleDuration } from '@/lib/date';
import {
  ResponsiveContainer,
  BarChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  Legend,
  LabelList,
} from 'recharts';
import {
  Clock,
  Search,
  RefreshCw,
  Calendar,
  X,
  RotateCcw,
  ArrowDownRight,
  ArrowUpRight,
  Activity,
  Layers,
  FileSpreadsheet,
  BarChart3,
} from 'lucide-react';

const emptySubscribe = () => () => { };

interface HourlyChartTooltipProps {
  active?: boolean;
  payload?: Array<{
    payload?: {
      slotLabel: string;
      bucketDate: string | null;
      shiftLabel: string;
      inCount: number;
      outCount: number;
      rtnCount: number;
      totalCount: number;
      netFlow: number;
      activeMaterialsCount: number;
      isLiveHour?: boolean;
      slotDurationSeconds?: number;
      avgTimeInSec?: number | null;
      avgTimeOutSec?: number | null;
      avgTimeRtnSec?: number | null;
      avgTimeOverallSec?: number | null;
      materials?: Array<{
        modelNumber: string;
        familyText?: string | null;
        inCount: number;
        outCount: number;
        rtnCount: number;
        totalCount: number;
      }>;
    };
  }>;
}

const formatBarCountLabel = (value: unknown): string => {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? String(num) : '';
};

const formatBarDurationLabel = (value: unknown): string => {
  if (value === null || value === undefined || value === '') return '';
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? formatCycleDuration(num) : '';
};

const HourlyChartTooltip: React.FC<HourlyChartTooltipProps> = ({ active, payload }) => {
  if (!active || !payload || payload.length === 0 || !payload[0]?.payload) return null;
  const d = payload[0].payload;
  const mats = (d.materials || []).slice(0, 3);
  return (
    <div
      style={{
        background: 'rgba(255, 255, 255, 0.96)',
        border: '1px solid #cbd5e1',
        borderRadius: '8px',
        padding: '6px 9px',
        boxShadow: '0 6px 16px rgba(15, 23, 42, 0.12)',
        fontSize: '11px',
        lineHeight: 1.4,
        pointerEvents: 'none',
        whiteSpace: 'nowrap',
      }}
    >
      <div
        style={{
          fontWeight: 800,
          color: '#0f172a',
          marginBottom: '3px',
          display: 'flex',
          justifyContent: 'space-between',
          gap: '10px',
        }}
      >
        <span>
          {d.bucketDate ? `${d.bucketDate.slice(5)} · ${d.slotLabel}` : d.slotLabel}
          {d.isLiveHour ? (
            <span
              style={{
                marginLeft: 5,
                padding: '0 4px',
                borderRadius: 4,
                background: '#dcfce7',
                color: '#15803d',
                fontSize: '9.5px',
                fontWeight: 800,
              }}
            >
              LIVE ({Math.round((d.slotDurationSeconds || 0) / 60)}m)
            </span>
          ) : null}
        </span>
        <span style={{ color: '#2563eb' }}>Shift {d.shiftLabel}</span>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontWeight: 700 }}>
        <span style={{ color: '#1d4ed8' }}>IN {d.inCount}</span>
        <span style={{ color: '#c2410c' }}>OUT {d.outCount}</span>
        <span style={{ color: '#7e22ce' }}>RTN {d.rtnCount}</span>
        <span>Tot {d.totalCount}</span>
      </div>
      {d.totalCount > 0 && (
        <div
          style={{
            marginTop: '2px',
            display: 'flex',
            alignItems: 'center',
            gap: '8px',
            fontWeight: 700,
            fontSize: '10.5px',
            color: '#475569',
          }}
        >
          <span>Avg/Kanban:</span>
          <span style={{ color: '#1d4ed8' }}>IN {formatCycleDuration(d.avgTimeInSec)}</span>
          <span style={{ color: '#c2410c' }}>OUT {formatCycleDuration(d.avgTimeOutSec)}</span>
          <span style={{ color: '#7e22ce' }}>RTN {formatCycleDuration(d.avgTimeRtnSec)}</span>
          <span style={{ color: '#0f172a' }}>All {formatCycleDuration(d.avgTimeOverallSec)}</span>
        </div>
      )}
      {mats.length > 0 && (
        <div
          style={{
            marginTop: '3px',
            paddingTop: '3px',
            borderTop: '1px solid #f1f5f9',
            color: '#475569',
            fontWeight: 600,
            fontSize: '10.5px',
          }}
        >
          {mats
            .map(
              (m) =>
                `${m.modelNumber}${m.familyText ? ` [${m.familyText}]` : ''} (${m.inCount}/${m.outCount}/${m.rtnCount})`
            )
            .join(' · ')}
          {(d.materials?.length || 0) > 3 ? ` +${(d.materials?.length || 0) - 3}` : ''}
        </div>
      )}
    </div>
  );
};

export const HourlyKanbanReport: React.FC = () => {
  const mounted = useSyncExternalStore(emptySubscribe, () => true, () => false);

  // Primary clean filter controls
  const [datePreset, setDatePreset] = useState<DatePreset>('today');
  const [startDate, setStartDate] = useState('');
  const [startTime, setStartTime] = useState('');
  const [endDate, setEndDate] = useState('');
  const [endTime, setEndTime] = useState('');
  const [shiftFilter, setShiftFilter] = useState<ShiftId>('ALL');
  const [searchQuery, setSearchQuery] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');

  // Secondary filter controls (always visible)
  const [processType, setProcessType] = useState<HourlyProcessType>('ALL');
  const [familyFilter, setFamilyFilter] = useState('');
  const [familiesList, setFamiliesList] = useState<string[]>([]);
  const [unassignedFamilyCount, setUnassignedFamilyCount] = useState(0);
  const [operatorId, setOperatorId] = useState('');
  const [operatorsList, setOperatorsList] = useState<string[]>(['Admin']);
  const [binId, setBinId] = useState('');
  const [debouncedBinId, setDebouncedBinId] = useState('');
  const [binMatchMode, setBinMatchMode] = useState<BinMatchMode>('partial');
  const [binsList, setBinsList] = useState<BinFilterOption[]>([]);
  const [binsLoading, setBinsLoading] = useState(false);
  const [unassignedTotalCount, setUnassignedTotalCount] = useState(0);
  const [unassignedActiveCount, setUnassignedActiveCount] = useState(0);
  const [hourMode, setHourMode] = useState<HourlyMode>('shift');
  const [groupMode, setGroupMode] = useState<HourlyGroupMode>('timeline');
  const [autoRefreshSec, setAutoRefreshSec] = useState<number>(3);

  // Table pagination & chart mode state
  const [tablePage, setTablePage] = useState(1);
  const [tablePageSize, setTablePageSize] = useState(25);
  const [chartMetricMode, setChartMetricMode] = useState<'count' | 'avgTime'>('count');

  // Data state
  const [report, setReport] = useState<HourlyKanbanSummaryResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [lastRefreshed, setLastRefreshed] = useState('');
  const reqSeqRef = useRef(0);
  const summaryAbortRef = useRef<AbortController | null>(null);
  const inFlightSummaryRef = useRef(false);

  // Drilldown modal
  const [drilldownOpen, setDrilldownOpen] = useState(false);
  const [drilldownTarget, setDrilldownTarget] = useState<DrilldownTarget | null>(null);

  // Client mount: initialize Today safely without static SSR build date mismatch
  useEffect(() => {
    const todayWin = computePresetSelection('today', 'ALL');
    setStartDate(todayWin.startDate);
    setStartTime(todayWin.startTime);
    setEndDate(todayWin.endDate);
    setEndTime(todayWin.endTime);
  }, []);

  // Load operator & bin metadata once
  useEffect(() => {
    apiGet<{ operators: string[] }>('/report/aging/operators')
      .then((res) => {
        if (Array.isArray(res?.operators) && res.operators.length > 0) {
          setOperatorsList(res.operators);
        }
      })
      .catch(() => { });

    apiGet<AgingBinsResponse>('/report/aging/bins')
      .then((res) => {
        setBinsList(res?.bins || []);
        setUnassignedTotalCount(res?.unassignedTotalCount || 0);
        setUnassignedActiveCount(res?.unassignedActiveCount || 0);
      })
      .catch(() => { })
      .finally(() => setBinsLoading(false));

    apiGet<HourlyFamiliesResponse>('/report/hourly/families')
      .then((res) => {
        if (Array.isArray(res?.families)) {
          setFamiliesList(res.families);
        }
        setUnassignedFamilyCount(res?.unassignedCount || 0);
      })
      .catch(() => { });
  }, []);

  // Debounce search
  useEffect(() => {
    if (searchQuery === debouncedSearch) return;
    const t = setTimeout(() => {
      setDebouncedSearch(searchQuery.trim());
      setTablePage(1);
    }, 250);
    return () => clearTimeout(t);
  }, [searchQuery, debouncedSearch]);

  useEffect(() => {
    if (binId === debouncedBinId) return;
    const t = setTimeout(() => {
      setDebouncedBinId(binId);
      setTablePage(1);
    }, 250);
    return () => clearTimeout(t);
  }, [binId, debouncedBinId]);

  const handleBinFilterChange = useCallback(
    (nextBin: string, nextMode: BinMatchMode, immediate = false) => {
      setBinId(nextBin);
      setBinMatchMode(nextMode);
      if (immediate) {
        setDebouncedBinId(nextBin);
        setTablePage(1);
      }
    },
    []
  );

  const clientTimeZone = useMemo(() => getClientTimeZone(), []);
  const isSingleShift = useMemo(
    () => isSingleShiftWindow(startDate, startTime, endDate, endTime, shiftFilter),
    [startDate, startTime, endDate, endTime, shiftFilter]
  );
  const activeBackendShift = !isSingleShift && shiftFilter !== 'ALL' ? shiftFilter : 'ALL';

  const startBoundary = useMemo(
    () => parseLocalDateInput(startDate, startTime, false),
    [startDate, startTime]
  );
  const endBoundary = useMemo(
    () => parseLocalDateInput(endDate, endTime, true, isSingleShift),
    [endDate, endTime, isSingleShift]
  );

  const hasInvalidDateInput = useMemo(() => {
    if (startDate && !startBoundary) return true;
    if (endDate && !endBoundary) return true;
    if (startBoundary && endBoundary && startBoundary.getTime() > endBoundary.getTime()) return true;
    return false;
  }, [startDate, startBoundary, endDate, endBoundary]);

  const activeFiltersPayload = useMemo(() => {
    if (datePreset === 'today' && !startDate) return null;
    return {
      startDate: startBoundary ? startBoundary.toISOString() : null,
      endDate: endBoundary ? endBoundary.toISOString() : null,
      endExclusive: isSingleShift,
      shift: activeBackendShift,
      timeZone: clientTimeZone,
      hourMode,
      groupMode,
      processType,
      family: familyFilter,
      operatorId,
      huId: debouncedBinId,
      search: debouncedSearch,
    };
  }, [
    datePreset,
    startDate,
    startBoundary,
    endBoundary,
    isSingleShift,
    activeBackendShift,
    clientTimeZone,
    hourMode,
    groupMode,
    processType,
    familyFilter,
    operatorId,
    debouncedBinId,
    debouncedSearch,
  ]);

  const fetchSummary = useCallback(async (options?: { silent?: boolean }) => {
    const isSilent = Boolean(options?.silent);
    if (!activeFiltersPayload) return;
    if (hasInvalidDateInput) {
      setLoading(false);
      return;
    }
    if (isSilent && inFlightSummaryRef.current) {
      return;
    }

    summaryAbortRef.current?.abort();
    const controller = new AbortController();
    summaryAbortRef.current = controller;
    inFlightSummaryRef.current = true;
    const seq = ++reqSeqRef.current;
    let timedOut = false;
    const timeoutId = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, 45000);

    try {
      if (!isSilent) {
        setLoading(true);
      }
      setError(null);
      const res = await apiPost<HourlyKanbanSummaryResponse>('/report/hourly/summary', activeFiltersPayload, {
        signal: controller.signal,
      });
      if (seq !== reqSeqRef.current) return;
      setReport(res);
      const now = new Date();
      setLastRefreshed(now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }));
    } catch (err) {
      if (controller.signal.aborted && !timedOut) return;
      if (seq !== reqSeqRef.current) return;
      if (!isSilent) {
        setError(
          timedOut
            ? 'Hourly report request timed out. Please retry.'
            : err instanceof Error
              ? err.message
              : 'Unable to load hourly report.'
        );
        setReport(null);
      }
    } finally {
      clearTimeout(timeoutId);
      if (seq === reqSeqRef.current) {
        inFlightSummaryRef.current = false;
        setLoading(false);
      }
    }
  }, [activeFiltersPayload, hasInvalidDateInput]);

  useEffect(() => {
    fetchSummary();
  }, [fetchSummary]);

  useEffect(() => {
    return () => {
      summaryAbortRef.current?.abort();
    };
  }, []);

  // Auto-refresh interval when enabled
  useEffect(() => {
    if (!autoRefreshSec) return;
    const timer = setInterval(() => {
      void fetchSummary({ silent: true });
    }, autoRefreshSec * 1000);
    return () => clearInterval(timer);
  }, [autoRefreshSec, fetchSummary]);

  // Date & Shift handlers
  const handlePresetChange = (preset: Exclude<DatePreset, 'custom'>) => {
    const next = computePresetSelection(preset, shiftFilter);
    setDatePreset(next.datePreset);
    setShiftFilter(next.shiftFilter);
    setStartDate(next.startDate);
    setStartTime(next.startTime);
    setEndDate(next.endDate);
    setEndTime(next.endTime);
    setGroupMode(preset === '7d' || preset === '30d' || preset === 'all' ? 'timeofday' : 'timeline');
    setTablePage(1);
  };

  const handleSingleDayChange = (dateVal: string) => {
    if (!dateVal) return;
    const today = formatDateInputValue(new Date());
    const yDt = new Date();
    yDt.setDate(yDt.getDate() - 1);
    const yesterday = formatDateInputValue(yDt);

    if (dateVal === today) setDatePreset('today');
    else if (dateVal === yesterday) setDatePreset('yesterday');
    else setDatePreset('custom');

    const next = computeShiftSelection(shiftFilter, {
      datePreset: 'custom',
      shiftFilter: 'ALL',
      startDate: dateVal,
      startTime: '00:00:00',
      endDate: dateVal,
      endTime: '23:59:59',
    });
    setStartDate(next.startDate);
    setStartTime(next.startTime);
    setEndDate(next.endDate);
    setEndTime(next.endTime);
    setGroupMode('timeline');
    setTablePage(1);
  };

  const handleShiftChange = (nextShift: ShiftId) => {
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
    setTablePage(1);
  };

  const handleReset = () => {
    const todayWin = computePresetSelection('today', 'ALL');
    setDatePreset(todayWin.datePreset);
    setShiftFilter(todayWin.shiftFilter);
    setStartDate(todayWin.startDate);
    setStartTime(todayWin.startTime);
    setEndDate(todayWin.endDate);
    setEndTime(todayWin.endTime);
    setSearchQuery('');
    setDebouncedSearch('');
    setProcessType('ALL');
    setFamilyFilter('');
    setOperatorId('');
    setBinId('');
    setDebouncedBinId('');
    setBinMatchMode('partial');
    setHourMode('shift');
    setGroupMode('timeline');
    setAutoRefreshSec(3);
    setTablePage(1);
  };

  const openDrilldown = (
    hour: { bucketKey: string | null; slotLabel: string; bucketDate: string | null },
    exactModel: string | null,
    exactEventType: HourlyProcessType
  ) => {
    setDrilldownTarget({
      bucketKey: hour.bucketKey,
      slotLabel: hour.slotLabel,
      bucketDate: hour.bucketDate,
      exactModel,
      exactEventType,
    });
    setDrilldownOpen(true);
  };

  const exportContext: HourlyExportContext = useMemo(() => {
    const dateLabel =
      startDate && endDate
        ? startDate === endDate
          ? startDate
          : `${startDate} to ${endDate}`
        : 'All Dates';
    const shiftLabel =
      shiftFilter === 'ALL'
        ? 'All Shifts'
        : `${SHIFT_DEFINITIONS[shiftFilter].label} (${SHIFT_DEFINITIONS[shiftFilter].timeLabel})`;
    return {
      dateLabel,
      shiftLabel,
      searchFilter: debouncedSearch,
      processFilter: processType,
      familyFilter,
      operatorFilter: operatorId,
      binFilter: debouncedBinId,
    };
  }, [startDate, endDate, shiftFilter, debouncedSearch, processType, familyFilter, operatorId, debouncedBinId]);

  // Computed data views
  const allHours: HourlyBucketRow[] = useMemo(() => report?.hourlyTotals || [], [report]);
  const activeHours: HourlyBucketRow[] = useMemo(
    () => allHours.filter((h) => h.totalCount > 0),
    [allHours]
  );

  const chartData = useMemo(() => {
    const src = allHours.length > 24 ? (activeHours.length > 0 ? activeHours.slice(0, 24) : allHours.slice(0, 24)) : allHours;
    return src.map((h) => {
      const startH = String(h.bucketHour).padStart(2, '0');
      const endH = String((h.bucketHour + 1) % 24).padStart(2, '0');
      const min = String(h.bucketMinute).padStart(2, '0');
      const fullRange = `${startH}:${min}-${endH}:${min}`;
      return {
        ...h,
        fullRangeLabel:
          h.bucketDate && allHours.length > 24
            ? `${h.bucketDate.slice(5)} ${fullRange}`
            : fullRange,
      };
    });
  }, [allHours, activeHours]);

  const materialTotals: HourlyMaterialTotalRow[] = useMemo(
    () => report?.materialTotals || [],
    [report]
  );

  const tableTotalPages = Math.max(1, Math.ceil(materialTotals.length / tablePageSize));
  const pagedMaterialRows = useMemo(() => {
    const safePage = Math.min(tablePage, tableTotalPages);
    const start = (safePage - 1) * tablePageSize;
    return materialTotals.slice(start, start + tablePageSize);
  }, [materialTotals, tablePage, tablePageSize, tableTotalPages]);

  const hasMultiDateActive = useMemo(() => {
    if (allHours.length <= 1) return false;
    const first = allHours[0]?.bucketDate;
    return Boolean(first && allHours.some((h) => h.bucketDate && h.bucketDate !== first));
  }, [allHours]);

  const tableHours: HourlyBucketRow[] = useMemo(() => {
    if (allHours.length <= 24) return allHours;
    return activeHours.length > 0 ? activeHours.slice(0, 24) : allHours.slice(0, 24);
  }, [allHours, activeHours]);

  const windowHourCtx = useMemo(
    () => ({ bucketKey: null, slotLabel: exportContext.dateLabel, bucketDate: null }),
    [exportContext.dateLabel]
  );

  const renderCountCell = (
    key: string,
    val: number,
    color: string,
    onClick: () => void,
    isGroupEnd = false,
    isBoldTotal = false,
    altTint = false,
    inFooter = false
  ) => (
    <td
      key={key}
      style={{
        textAlign: 'center',
        padding: inFooter ? '9px 4px' : '7px 4px',
        borderTop: inFooter ? '1.5px solid #cbd5e1' : undefined,
        borderBottom: inFooter ? 'none' : '1px solid #f1f5f9',
        borderRight: isGroupEnd ? '1.5px solid #cbd5e1' : undefined,
        background: inFooter
          ? '#f1f5f9'
          : (altTint ? 'rgba(241, 245, 249, 0.55)' : undefined),
      }}
    >
      {val > 0 ? (
        <button
          type="button"
          style={{
            color,
            fontWeight: isBoldTotal ? 900 : 800,
            border: 'none',
            outline: 'none',
            background: 'transparent',
            appearance: 'none',
            WebkitAppearance: 'none',
            padding: '2px 5px',
            borderRadius: '6px',
            fontSize: '12.5px',
            fontVariantNumeric: 'tabular-nums',
            cursor: 'pointer',
            transition: 'background-color 0.12s ease',
          }}
          onMouseEnter={(e) => {
            e.currentTarget.style.background = '#e2e8f0';
          }}
          onMouseLeave={(e) => {
            e.currentTarget.style.background = 'transparent';
          }}
          onClick={onClick}
        >
          {val}
        </button>
      ) : (
        <span style={{ color: '#cbd5e1', fontSize: '12px', fontWeight: 600 }}>-</span>
      )}
    </td>
  );

  const kpis = report?.kpis;

  const extraFiltersCount = useMemo(() => {
    let c = 0;
    if (processType !== 'ALL') c++;
    if (familyFilter) c++;
    if (operatorId) c++;
    if (debouncedBinId) c++;
    if (hourMode !== 'shift') c++;
    if (groupMode !== 'timeline' && datePreset !== '7d' && datePreset !== '30d' && datePreset !== 'all') c++;
    if (autoRefreshSec !== 3) c++;
    return c;
  }, [processType, familyFilter, operatorId, debouncedBinId, hourMode, groupMode, datePreset, autoRefreshSec]);

  return (
    <div className="modern-hourly-report">
      <style jsx>{`
        .modern-hourly-report {
          padding-bottom: 2.25rem;
          color: #0f172a;
          width: 100%;
          box-sizing: border-box;
        }

        .page-header {
          display: flex;
          align-items: center;
          justify-content: space-between;
          flex-wrap: wrap;
          gap: 0.75rem;
          margin-bottom: 0.7rem;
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
          background: linear-gradient(135deg, #2563eb 0%, #1d4ed8 100%);
          color: #ffffff;
          display: flex;
          align-items: center;
          justify-content: center;
          box-shadow: 0 4px 10px rgba(37, 99, 235, 0.25);
        }

        .page-title {
          font-size: 1.35rem;
          font-weight: 800;
          color: #0f172a;
          margin: 0;
          letter-spacing: -0.02em;
        }

        .page-subtitle {
          font-size: 0.82rem;
          color: #64748b;
          margin: 2px 0 0 0;
        }

        .header-actions {
          display: flex;
          align-items: center;
          gap: 0.5rem;
          flex-wrap: wrap;
        }

        .btn-action {
          background: #ffffff;
          color: #334155;
          border: 1px solid #cbd5e1;
          padding: 0 12px;
          height: 36px;
          border-radius: 8px;
          font-size: 0.8rem;
          font-weight: 700;
          display: inline-flex;
          align-items: center;
          gap: 6px;
          cursor: pointer;
          transition: all 0.15s ease;
        }

        .btn-action:hover:not(:disabled) {
          background: #f8fafc;
          border-color: #94a3b8;
          color: #0f172a;
        }

        .btn-action:disabled {
          opacity: 0.55;
          cursor: not-allowed;
        }

        .btn-excel {
          background: linear-gradient(135deg, #16a34a 0%, #15803d 100%);
          color: #ffffff;
          border: none;
          padding: 0 14px;
          height: 36px;
          border-radius: 8px;
          font-size: 0.8rem;
          font-weight: 700;
          display: inline-flex;
          align-items: center;
          gap: 6px;
          cursor: pointer;
          box-shadow: 0 2px 6px rgba(21, 128, 61, 0.25);
        }

        .btn-excel:hover:not(:disabled) {
          filter: brightness(1.06);
        }

        .btn-excel:disabled {
          opacity: 0.55;
          cursor: not-allowed;
        }

        /* Clean Filter Card */
        .filter-card {
          background: #ffffff;
          border: 1px solid #e2e8f0;
          border-radius: 12px;
          padding: 0.6rem 0.9rem;
          margin-bottom: 0.75rem;
          box-shadow: 0 1px 3px rgba(15, 23, 42, 0.03);
        }

        .filter-main-row {
          display: flex;
          align-items: center;
          justify-content: space-between;
          flex-wrap: wrap;
          gap: 0.65rem;
        }

        .filter-group {
          display: flex;
          align-items: center;
          flex-wrap: wrap;
          gap: 0.5rem;
        }

        .pill-group {
          display: inline-flex;
          align-items: center;
          background: #f1f5f9;
          border: 1px solid #e2e8f0;
          border-radius: 8px;
          padding: 3px;
          gap: 2px;
        }

        .pill-btn {
          border: none;
          background: transparent;
          color: #64748b;
          font-size: 0.76rem;
          font-weight: 700;
          padding: 5px 10px;
          border-radius: 6px;
          cursor: pointer;
          white-space: nowrap;
        }

        .pill-btn:hover {
          color: #0f172a;
        }

        .pill-btn.active {
          background: #2563eb;
          color: #ffffff;
          box-shadow: 0 1px 3px rgba(37, 99, 235, 0.25);
        }

        .date-box {
          display: inline-flex;
          align-items: center;
          gap: 6px;
          border: 1px solid #cbd5e1;
          border-radius: 8px;
          padding: 0 9px;
          height: 34px;
          background: #ffffff;
        }

        .date-input {
          border: none;
          outline: none;
          font-size: 0.78rem;
          font-weight: 600;
          color: #0f172a;
          background: transparent;
          cursor: pointer;
        }

        .search-box {
          display: inline-flex;
          align-items: center;
          gap: 7px;
          border: 1px solid #cbd5e1;
          border-radius: 8px;
          padding: 0 10px;
          height: 34px;
          min-width: 230px;
          background: #ffffff;
        }

        .search-input {
          border: none;
          outline: none;
          font-size: 0.79rem;
          color: #0f172a;
          width: 100%;
          background: transparent;
        }

        .more-filters-row {
          display: grid;
          grid-template-columns: repeat(6, minmax(0, 1fr));
          gap: 0.6rem;
          padding-top: 0.7rem;
          margin-top: 0.7rem;
          border-top: 1px dashed #e2e8f0;
        }

        @media (max-width: 1360px) {
          .more-filters-row {
            grid-template-columns: repeat(3, minmax(0, 1fr));
          }
        }

        @media (max-width: 780px) {
          .more-filters-row {
            grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
          }
        }

        .filter-select {
          height: 34px;
          padding: 0 10px;
          border: 1px solid #cbd5e1;
          border-radius: 8px;
          font-size: 0.78rem;
          background: #ffffff;
          color: #334155;
          width: 100%;
        }

        /* 4 Modern KPI Cards */
        .kpi-grid {
          display: grid;
          grid-template-columns: repeat(4, minmax(0, 1fr));
          gap: 0.65rem;
          margin-bottom: 0.75rem;
        }

        @media (max-width: 960px) {
          .kpi-grid {
            grid-template-columns: repeat(2, minmax(0, 1fr));
          }
        }

        .kpi-card {
          border: 1px solid #e2e8f0;
          border-radius: 12px;
          padding: 0.65rem 0.9rem;
          display: flex;
          align-items: center;
          gap: 10px;
          box-shadow: 0 1px 3px rgba(15, 23, 42, 0.04);
        }

        .kpi-in { background: linear-gradient(135deg, #eff6ff 0%, #dbeafe 100%); border-color: #bfdbfe; }
        .kpi-out { background: linear-gradient(135deg, #fff7ed 0%, #ffedd5 100%); border-color: #fed7aa; }
        .kpi-rtn { background: linear-gradient(135deg, #faf5ff 0%, #f3e8ff 100%); border-color: #e9d5ff; }
        .kpi-tot { background: linear-gradient(135deg, #f8fafc 0%, #f1f5f9 100%); border-color: #cbd5e1; }

        .kpi-icon {
          width: 40px;
          height: 40px;
          border-radius: 10px;
          background: #ffffff;
          display: flex;
          align-items: center;
          justify-content: center;
          flex-shrink: 0;
          box-shadow: 0 2px 6px rgba(15, 23, 42, 0.08);
        }

        .kpi-label {
          font-size: 0.7rem;
          font-weight: 800;
          text-transform: uppercase;
          letter-spacing: 0.04em;
          color: #475569;
          display: flex;
          align-items: center;
          gap: 6px;
        }

        .kpi-share-pill {
          font-size: 0.65rem;
          padding: 1px 6px;
          border-radius: 999px;
          background: rgba(255, 255, 255, 0.85);
          color: #0f172a;
          font-weight: 800;
        }

        .kpi-num {
          font-size: 1.45rem;
          font-weight: 800;
          line-height: 1.15;
          color: #0f172a;
        }

        .kpi-sub {
          font-size: 0.71rem;
          color: #475569;
          font-weight: 600;
          margin-top: 2px;
        }

        .visual-card {
          background: #ffffff;
          border: 1px solid #e2e8f0;
          border-radius: 12px;
          padding: 0.75rem 0.95rem 0.65rem;
          margin-bottom: 0.75rem;
          box-shadow: 0 1px 3px rgba(15, 23, 42, 0.04);
        }

        .visual-card-header {
          display: flex;
          align-items: center;
          justify-content: space-between;
          flex-wrap: wrap;
          gap: 0.5rem;
          margin-bottom: 0.3rem;
        }

        .panel-card {
          background: #ffffff;
          border: 1px solid #e2e8f0;
          border-radius: 14px;
          overflow: hidden;
          box-shadow: 0 2px 8px rgba(15, 23, 42, 0.04);
        }

        .kpi-clickable {
          cursor: pointer;
          transition: transform 0.14s ease, box-shadow 0.14s ease;
        }

        .kpi-clickable:hover {
          transform: translateY(-1px);
          box-shadow: 0 6px 16px rgba(15, 23, 42, 0.08);
        }

        .table-card {
          background: #ffffff;
          border: 1px solid #e2e8f0;
          border-radius: 12px;
          overflow: hidden;
          box-shadow: 0 1px 3px rgba(15, 23, 42, 0.04);
        }

        .table-card-header {
          background: #f8fafc;
          border-bottom: 1px solid #e2e8f0;
          padding: 0.7rem 1rem;
          display: flex;
          align-items: center;
          justify-content: space-between;
          flex-wrap: wrap;
          gap: 0.5rem;
        }

        .table-count-badge {
          font-size: 0.72rem;
          font-weight: 700;
          padding: 2px 9px;
          border-radius: 999px;
          background: #eff6ff;
          color: #1d4ed8;
          border: 1px solid #bfdbfe;
        }

        .clean-hourly-table {
          width: 100%;
          border-collapse: separate;
          border-spacing: 0;
          font-size: 13px;
        }

        .clean-hourly-table thead tr.hdr-top th {
          background: #f8fafc;
          color: #0f172a;
          font-size: 11px;
          font-weight: 800;
          padding: 7px 6px 4px;
          border-bottom: 1px solid #e2e8f0;
          white-space: nowrap;
          text-align: center;
        }

        .clean-hourly-table thead tr.hdr-sub th {
          background: #f8fafc;
          font-size: 10px;
          font-weight: 800;
          text-transform: uppercase;
          letter-spacing: 0.03em;
          padding: 4px 5px;
          border-bottom: 1.5px solid #cbd5e1;
          white-space: nowrap;
          text-align: center;
          min-width: 30px;
        }

        .matrix-sticky-col {
          position: sticky;
          left: 0;
          z-index: 3;
          background: #ffffff;
          border-right: 1.5px solid #cbd5e1;
          min-width: 120px;
          text-align: left !important;
          padding: 8px 12px !important;
          white-space: nowrap;
        }

        .clean-hourly-table thead th.matrix-sticky-col {
          z-index: 5;
          background: #f8fafc;
          vertical-align: middle;
        }

        .family-col-hdr {
          background: #f8fafc !important;
          border-right: 1.5px solid #cbd5e1;
          border-bottom: 1.5px solid #cbd5e1 !important;
          min-width: 110px;
          text-align: left !important;
          padding: 8px 10px !important;
          vertical-align: middle;
          white-space: nowrap;
        }

        .family-col-cell {
          border-right: 1.5px solid #cbd5e1;
          padding: 7px 10px !important;
          white-space: nowrap;
          text-align: left !important;
        }

        .family-badge {
          display: inline-block;
          background: #f0fdf4;
          color: #15803d;
          border: 1px solid #bbf7d0;
          border-radius: 6px;
          font-size: 11px;
          font-weight: 700;
          padding: 2px 7px;
        }

        .family-col-foot {
          border-right: 1.5px solid #cbd5e1;
          background: #f1f5f9;
        }

        .family-col-foot.avg-foot {
          background: #f8fafc;
        }

        .hour-group-end {
          border-right: 1.5px solid #cbd5e1;
        }

        .hdr-hour-tot {
          font-size: 10px;
          font-weight: 800;
          padding: 1px 6px;
          border-radius: 999px;
          background: #e2e8f0;
          color: #0f172a;
          margin-left: 5px;
        }

        .clean-hourly-table tbody td {
          border-bottom: 1px solid #f1f5f9;
          vertical-align: middle;
        }

        .clean-hourly-table.pace-table tbody td,
        .clean-hourly-table.pace-table tfoot td {
          padding: 7px 8px;
        }

        .clean-hourly-table tbody tr:hover td,
        .clean-hourly-table tbody tr:hover td.matrix-sticky-col {
          background: #eff6ff !important;
        }

        .clean-hourly-table tfoot td {
          background: #f1f5f9;
          border-top: 1.5px solid #cbd5e1;
          padding: 9px 12px;
          font-weight: 800;
          font-size: 12.5px;
          color: #0f172a;
        }

        .clean-hourly-table tfoot td.matrix-sticky-col {
          background: #f1f5f9;
        }

        .clean-hourly-table tfoot tr.avg-footer-row td {
          background: #f8fafc;
          border-top: 1px dashed #cbd5e1;
          padding: 7px 4px;
          font-size: 11.5px;
          font-weight: 800;
          font-variant-numeric: tabular-nums;
          text-align: center;
        }

        .clean-hourly-table tfoot tr.avg-footer-row td.matrix-sticky-col {
          background: #f8fafc;
          padding: 7px 12px !important;
          font-size: 11.5px;
          color: #334155;
        }

        .spin { animation: spin 1s linear infinite; }
        @keyframes spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
      `}</style>

      <ReportsTabBar activeTab="hourly" />

      {/* Top Executive Header */}
      <div className="page-header">
        <div className="header-title-box">
          <div className="header-icon-pill">
            <Clock size={22} />
          </div>
          <div>
            <h1 className="page-title">Hourly Kanban Report</h1>
            <p className="page-subtitle">
              {exportContext.dateLabel} · {exportContext.shiftLabel} · Material-wise &amp; overall hourly IN, OUT, and RTN
            </p>
          </div>
        </div>

        <div className="header-actions">
          {lastRefreshed && (
            <span style={{ fontSize: '0.74rem', color: '#64748b', marginRight: 4 }}>
              Updated {lastRefreshed}
            </span>
          )}

          <button type="button" className="btn-action" onClick={() => fetchSummary()} title="Refresh report">
            <RefreshCw size={14} className={loading ? 'spin' : ''} /> Refresh
          </button>

          <button
            type="button"
            className="btn-excel"
            disabled={loading || !report}
            onClick={() => report && exportHourlyReportToExcel(report, exportContext)}
            title="Download single-sheet executive Excel report"
          >
            <FileSpreadsheet size={14} /> Export Excel
          </button>
        </div>
      </div>

      {/* Clean Filter Bar + Progressive "More Filters" */}
      <div className="filter-card">
        <div className="filter-main-row">
          <div className="filter-group">
            <div className="pill-group">
              {[
                { key: 'all' as const, label: 'All' },
                { key: 'today' as const, label: 'Today' },
                { key: 'yesterday' as const, label: 'Yesterday' },
                { key: '7d' as const, label: '7 Days' },
              ].map((p) => (
                <button
                  key={p.key}
                  type="button"
                  className={`pill-btn ${datePreset === p.key ? 'active' : ''}`}
                  onClick={() => handlePresetChange(p.key)}
                >
                  {p.label}
                </button>
              ))}
            </div>

            {datePreset !== '7d' && datePreset !== 'all' && (
              <div className="date-box">
                <Calendar size={13} color="#64748b" />
                <input
                  type="date"
                  className="date-input"
                  value={startDate}
                  onChange={(e) => handleSingleDayChange(e.target.value)}
                  aria-label="Report Date"
                />
              </div>
            )}

            <div className="pill-group" title="Filter by Shift">
              <button
                type="button"
                className={`pill-btn ${shiftFilter === 'ALL' ? 'active' : ''}`}
                onClick={() => handleShiftChange('ALL')}
              >
                All Shifts
              </button>
              {SHIFT_OPTIONS.map((s) => (
                <button
                  key={s.id}
                  type="button"
                  className={`pill-btn ${shiftFilter === s.id ? 'active' : ''}`}
                  onClick={() => handleShiftChange(s.id)}
                  title={s.displayRange}
                >
                  {s.label}
                </button>
              ))}
            </div>
          </div>

          <div className="filter-group">
            <div className="search-box">
              <Search size={14} color="#64748b" />
              <input
                type="text"
                className="search-input"
                placeholder="Search Material, Family, Serial..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery('')}
                  style={{ border: 'none', background: 'transparent', cursor: 'pointer', color: '#94a3b8', padding: 2 }}
                >
                  <X size={14} />
                </button>
              )}
            </div>

            {(datePreset !== 'today' || shiftFilter !== 'ALL' || searchQuery || extraFiltersCount > 0) && (
              <button
                type="button"
                className="btn-action"
                onClick={handleReset}
                style={{ height: 34, color: '#dc2626', borderColor: '#fecaca', background: '#fef2f2' }}
              >
                <RotateCcw size={13} /> Reset
              </button>
            )}
          </div>
        </div>

        {/* All Filters Always Visible */}
        <div className="more-filters-row">
          <select
            className="filter-select"
            value={processType}
            onChange={(e) => {
              setProcessType(e.target.value as HourlyProcessType);
            }}
          >
            <option value="ALL">All Flows (IN + OUT + RTN)</option>
            <option value="KANBAN-IN">KANBAN-IN Only</option>
            <option value="KANBAN-OUT">KANBAN-OUT Only</option>
            <option value="KANBAN-RTN">KANBAN-RTN Only</option>
          </select>

          <select
            className="filter-select"
            value={familyFilter}
            onChange={(e) => {
              setFamilyFilter(e.target.value);
              setTablePage(1);
            }}
            aria-label="Filter by Family"
          >
            <option value="">All Families</option>
            {familiesList.map((fam) => (
              <option key={fam} value={fam}>{fam}</option>
            ))}
            {(unassignedFamilyCount > 0 || familyFilter === '__UNASSIGNED__') && (
              <option value="__UNASSIGNED__">
                No Family ({unassignedFamilyCount.toLocaleString()})
              </option>
            )}
          </select>

          <select
            className="filter-select"
            value={operatorId}
            onChange={(e) => {
              setOperatorId(e.target.value);
            }}
          >
            <option value="">All Operators</option>
            {operatorsList.map((op) => (
              <option key={op} value={op}>{op}</option>
            ))}
          </select>

          <BinFilterCombobox
            bins={binsList}
            unassignedTotalCount={unassignedTotalCount}
            unassignedActiveCount={unassignedActiveCount}
            value={binId}
            matchMode={binMatchMode}
            onChange={handleBinFilterChange}
            loading={binsLoading}
          />

          <select
            className="filter-select"
            value={`${hourMode}:${groupMode}`}
            onChange={(e) => {
              const [hm, gm] = e.target.value.split(':');
              setHourMode(hm as HourlyMode);
              setGroupMode(gm as HourlyGroupMode);
            }}
          >
            <option value="clock:timeline">Clock Hours (00:00) · Timeline</option>
            <option value="shift:timeline">Shift Hours (:15) · Timeline</option>
            <option value="clock:timeofday">Clock Hours (00:00) · 24h Pattern</option>
            <option value="shift:timeofday">Shift Hours (:15) · 24h Pattern</option>
          </select>

          <select
            className="filter-select"
            value={autoRefreshSec}
            onChange={(e) => setAutoRefreshSec(Number(e.target.value))}
          >
            <option value={0}>Auto-Refresh: Off</option>
            <option value={1}>Auto-Refresh: 1s</option>
            <option value={3}>Auto-Refresh: 3s</option>
            <option value={30}>Auto-Refresh: 30s</option>
            <option value={60}>Auto-Refresh: 60s</option>
          </select>
        </div>
      </div>

      {/* 4 Modern KPI Cards */}
      <div className="kpi-grid">
        <div
          className="kpi-card kpi-in kpi-clickable"
          onClick={() =>
            (kpis?.totalIn ?? 0) > 0 &&
            openDrilldown({ bucketKey: null, slotLabel: exportContext.dateLabel, bucketDate: null }, null, 'KANBAN-IN')
          }
          title="Click to view Kanban IN serial details"
        >
          <div className="kpi-icon" style={{ color: '#2563eb' }}>
            <ArrowDownRight size={20} />
          </div>
          <div style={{ minWidth: 0 }}>
            <div className="kpi-label">
              <span>Kanban IN</span>
              <span className="kpi-share-pill">{kpis?.inPct ?? 0}%</span>
            </div>
            <div className="kpi-num" style={{ color: '#1d4ed8' }}>{kpis?.totalIn ?? 0}</div>
          </div>
        </div>

        <div
          className="kpi-card kpi-out kpi-clickable"
          onClick={() =>
            (kpis?.totalOut ?? 0) > 0 &&
            openDrilldown({ bucketKey: null, slotLabel: exportContext.dateLabel, bucketDate: null }, null, 'KANBAN-OUT')
          }
          title="Click to view Kanban OUT serial details"
        >
          <div className="kpi-icon" style={{ color: '#ea580c' }}>
            <ArrowUpRight size={20} />
          </div>
          <div style={{ minWidth: 0 }}>
            <div className="kpi-label">
              <span>Kanban OUT</span>
              <span className="kpi-share-pill">{kpis?.outPct ?? 0}%</span>
            </div>
            <div className="kpi-num" style={{ color: '#c2410c' }}>{kpis?.totalOut ?? 0}</div>
          </div>
        </div>

        <div
          className="kpi-card kpi-rtn kpi-clickable"
          onClick={() =>
            (kpis?.totalRtn ?? 0) > 0 &&
            openDrilldown({ bucketKey: null, slotLabel: exportContext.dateLabel, bucketDate: null }, null, 'KANBAN-RTN')
          }
          title="Click to view Kanban RTN serial details"
        >
          <div className="kpi-icon" style={{ color: '#7c3aed' }}>
            <RotateCcw size={19} />
          </div>
          <div style={{ minWidth: 0 }}>
            <div className="kpi-label">
              <span>Kanban RTN</span>
              <span className="kpi-share-pill">{kpis?.rtnPct ?? 0}%</span>
            </div>
            <div className="kpi-num" style={{ color: '#7e22ce' }}>{kpis?.totalRtn ?? 0}</div>
          </div>
        </div>

        <div
          className="kpi-card kpi-tot kpi-clickable"
          onClick={() =>
            (kpis?.grandTotal ?? 0) > 0 &&
            openDrilldown({ bucketKey: null, slotLabel: exportContext.dateLabel, bucketDate: null }, null, 'ALL')
          }
          title="Click to view all serial details"
        >
          <div className="kpi-icon" style={{ color: '#0f172a' }}>
            <Activity size={20} />
          </div>
          <div style={{ minWidth: 0 }}>
            <div className="kpi-label">
              <span>Overall Total</span>
            </div>
            <div className="kpi-num">{kpis?.grandTotal ?? 0}</div>
            <div className="kpi-sub">
              {kpis?.activeMaterials ?? 0} Material(s)
            </div>
          </div>
        </div>
      </div>

      {report?.meta?.backfillInProgress && (
        <div
          style={{
            marginBottom: '0.85rem',
            padding: '0.6rem 0.9rem',
            borderRadius: '10px',
            background: '#eff6ff',
            border: '1px solid #bfdbfe',
            color: '#1e40af',
            fontSize: '0.8rem',
            fontWeight: 600,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '10px',
            flexWrap: 'wrap',
          }}
        >
          <span>Historical Kanban backfill is finishing in the background — click Refresh in a moment if older records are still syncing.</span>
          <button type="button" className="btn-action" onClick={() => fetchSummary()} style={{ height: 28, fontSize: '0.75rem' }}>
            <RefreshCw size={12} /> Refresh Now
          </button>
        </div>
      )}

      {/* Full-Width Clean Hourly Kanban Trend Chart (All Hours 00:00-01:00 .. 23:00-00:00) */}
      {loading && !report ? (
        <div className="panel-card" style={{ padding: '3.5rem 0' }}>
          <Loader message="Generating hourly Kanban report..." />
        </div>
      ) : error ? (
        <div className="panel-card" style={{ padding: '2rem 1rem' }}>
          <EmptyState
            title="Unable to load hourly report"
            description={error}
            action={
              <button type="button" className="btn-action" onClick={() => fetchSummary()}>
                <RefreshCw size={14} /> Retry
              </button>
            }
          />
        </div>
      ) : report && chartData.length > 0 ? (
        <>
          <div className="visual-card">
            <div className="visual-card-header">
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <BarChart3 size={17} color="#2563eb" />
                <strong style={{ fontSize: '0.94rem', color: '#0f172a' }}>
                  {chartMetricMode === 'count'
                    ? 'Hourly Kanban Trend (IN / OUT / RTN)'
                    : 'Hourly Avg Completion Time per Kanban (IN / OUT / RTN)'}
                </strong>
                <span style={{ fontSize: '0.74rem', color: '#64748b' }}>
                  {chartMetricMode === 'count'
                    ? 'Hover for qty & avg time · Click any active bar to inspect serials'
                    : 'Lower bar = faster completion · Live hour uses elapsed seconds'}
                </span>
              </div>

              <div className="pill-group" title="Switch chart between completed quantities and avg completion time per unit">
                <button
                  type="button"
                  className={`pill-btn ${chartMetricMode === 'count' ? 'active' : ''}`}
                  onClick={() => setChartMetricMode('count')}
                >
                  Qty (Units)
                </button>
                <button
                  type="button"
                  className={`pill-btn ${chartMetricMode === 'avgTime' ? 'active' : ''}`}
                  onClick={() => setChartMetricMode('avgTime')}
                >
                  Avg Time / Kanban
                </button>
              </div>
            </div>

            <div style={{ width: '100%', height: 245 }}>
              {mounted && (
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart
                    data={chartData}
                    margin={{ top: 24, right: 12, left: -14, bottom: 4 }}
                    barGap={3}
                    barCategoryGap="16%"
                    onClick={(state) => {
                      const rawIdx = state?.activeTooltipIndex;
                      const idx = typeof rawIdx === 'number' ? rawIdx : Number(rawIdx);
                      if (Number.isInteger(idx) && idx >= 0 && chartData[idx]) {
                        const clicked = chartData[idx];
                        if (clicked.totalCount > 0) {
                          openDrilldown(clicked, null, 'ALL');
                        }
                      }
                    }}
                  >
                    <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" vertical={false} />
                    <XAxis
                      dataKey="fullRangeLabel"
                      interval={0}
                      angle={-35}
                      textAnchor="end"
                      height={54}
                      tick={{ fontSize: 10.5, fill: '#334155', fontWeight: 600 }}
                      tickLine={false}
                    />
                    <YAxis
                      allowDecimals={false}
                      domain={
                        chartMetricMode === 'count'
                          ? [0, (dataMax: number) => Math.max(2, Math.ceil(dataMax * 1.24))]
                          : [0, (dataMax: number) => Math.max(10, Math.ceil(dataMax * 1.24))]
                      }
                      tickFormatter={
                        chartMetricMode === 'avgTime'
                          ? (v: number) => (v > 0 ? formatCycleDuration(v) : '0s')
                          : undefined
                      }
                      tick={{ fontSize: 11, fill: '#475569', fontWeight: 600 }}
                      axisLine={false}
                      tickLine={false}
                    />
                    <Tooltip
                      content={<HourlyChartTooltip />}
                      cursor={{ fill: 'rgba(37, 99, 235, 0.06)' }}
                      wrapperStyle={{ pointerEvents: 'none', zIndex: 20 }}
                      allowEscapeViewBox={{ x: false, y: true }}
                    />
                    <Legend verticalAlign="top" height={24} wrapperStyle={{ fontSize: '12px', fontWeight: 700 }} />
                    <Bar
                      dataKey={chartMetricMode === 'count' ? 'inCount' : 'avgTimeInSec'}
                      name={chartMetricMode === 'count' ? 'Kanban IN' : 'IN Avg Time'}
                      fill="#2563eb"
                      barSize={9}
                      radius={[3, 3, 0, 0]}
                      isAnimationActive={false}
                      style={{ cursor: 'pointer' }}
                    >
                      <LabelList
                        dataKey={chartMetricMode === 'count' ? 'inCount' : 'avgTimeInSec'}
                        position="top"
                        offset={4}
                        formatter={chartMetricMode === 'count' ? formatBarCountLabel : formatBarDurationLabel}
                        style={{ fontSize: '9.5px', fontWeight: 800, fill: '#1d4ed8' }}
                      />
                    </Bar>
                    <Bar
                      dataKey={chartMetricMode === 'count' ? 'outCount' : 'avgTimeOutSec'}
                      name={chartMetricMode === 'count' ? 'Kanban OUT' : 'OUT Avg Time'}
                      fill="#ea580c"
                      barSize={9}
                      radius={[3, 3, 0, 0]}
                      isAnimationActive={false}
                      style={{ cursor: 'pointer' }}
                    >
                      <LabelList
                        dataKey={chartMetricMode === 'count' ? 'outCount' : 'avgTimeOutSec'}
                        position="top"
                        offset={4}
                        formatter={chartMetricMode === 'count' ? formatBarCountLabel : formatBarDurationLabel}
                        style={{ fontSize: '9.5px', fontWeight: 800, fill: '#c2410c' }}
                      />
                    </Bar>
                    <Bar
                      dataKey={chartMetricMode === 'count' ? 'rtnCount' : 'avgTimeRtnSec'}
                      name={chartMetricMode === 'count' ? 'Kanban RTN' : 'RTN Avg Time'}
                      fill="#7c3aed"
                      barSize={9}
                      radius={[3, 3, 0, 0]}
                      isAnimationActive={false}
                      style={{ cursor: 'pointer' }}
                    >
                      <LabelList
                        dataKey={chartMetricMode === 'count' ? 'rtnCount' : 'avgTimeRtnSec'}
                        position="top"
                        offset={4}
                        formatter={chartMetricMode === 'count' ? formatBarCountLabel : formatBarDurationLabel}
                        style={{ fontSize: '9.5px', fontWeight: 800, fill: '#7e22ce' }}
                      />
                    </Bar>
                  </BarChart>
                </ResponsiveContainer>
              )}
            </div>
          </div>

          {/* Clean User-Friendly Material-Wise Hourly Table (Times across Header) */}
          <div className="table-card">
            <div className="table-card-header">
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <Layers size={17} color="#059669" />
                <strong style={{ fontSize: '0.94rem', color: '#0f172a' }}>
                  Material-Wise Hourly Breakdown
                </strong>
                <span className="table-count-badge">
                  {tableHours.length} Hour Slot(s) · {materialTotals.length} Material(s)
                </span>
              </div>

              <span style={{ fontSize: '0.73rem', color: '#64748b' }}>
                Click any count to inspect serial numbers · Bottom row shows Avg Time / Kanban
              </span>
            </div>

            {pagedMaterialRows.length === 0 || tableHours.length === 0 ? (
              <div style={{ padding: '2rem 1rem' }}>
                <EmptyState
                  title="No material-wise hourly movements"
                  description="No Kanban IN, OUT, or RTN movements occurred in the selected period."
                />
              </div>
            ) : (
              <div style={{ overflowX: 'auto' }}>
                <table className="clean-hourly-table">
                  <thead>
                    <tr className="hdr-top">
                      <th rowSpan={2} className="matrix-sticky-col">
                        Material
                      </th>
                      <th rowSpan={2} className="family-col-hdr">
                        Family
                      </th>
                      {tableHours.map((hour, hIdx) => {
                        const headerLabel =
                          hasMultiDateActive && hour.bucketDate
                            ? `${hour.bucketDate.slice(5)} · ${hour.slotLabel}`
                            : hour.slotLabel;
                        const hdrBg = hIdx % 2 === 1 ? '#f1f5f9' : '#f8fafc';
                        return (
                          <th
                            key={hour.bucketKey}
                            colSpan={3}
                            className="hour-group-end"
                            style={{ background: hdrBg }}
                          >
                            <div>
                              <span style={{ color: hour.totalCount > 0 ? '#0f172a' : '#64748b' }}>
                                {headerLabel}
                              </span>
                              <span
                                className="hdr-hour-tot"
                                style={{
                                  background: hour.totalCount > 0 ? '#e2e8f0' : '#f1f5f9',
                                  color: hour.totalCount > 0 ? '#0f172a' : '#94a3b8',
                                }}
                              >
                                {hour.totalCount}
                              </span>
                            </div>
                            <div style={{ fontSize: '10px', color: '#64748b', fontWeight: 600 }}>
                              Shift {hour.shiftLabel}
                            </div>
                          </th>
                        );
                      })}
                      <th colSpan={4} style={{ background: '#e2e8f0' }}>
                        Overall Total
                      </th>
                    </tr>
                    <tr className="hdr-sub">
                      {tableHours.map((hour, hIdx) => {
                        const subBg = hIdx % 2 === 1 ? '#f1f5f9' : '#f8fafc';
                        return (
                          <React.Fragment key={hour.bucketKey}>
                            <th style={{ color: '#1d4ed8', background: subBg }}>IN</th>
                            <th style={{ color: '#c2410c', background: subBg }}>OUT</th>
                            <th className="hour-group-end" style={{ color: '#7e22ce', background: subBg }}>RTN</th>
                          </React.Fragment>
                        );
                      })}
                      <th style={{ background: '#e2e8f0', color: '#1d4ed8' }}>IN</th>
                      <th style={{ background: '#e2e8f0', color: '#c2410c' }}>OUT</th>
                      <th style={{ background: '#e2e8f0', color: '#7e22ce' }}>RTN</th>
                      <th style={{ background: '#e2e8f0', color: '#0f172a' }}>Total</th>
                    </tr>
                  </thead>
                  <tbody>
                    {pagedMaterialRows.map((mat) => (
                      <tr key={mat.modelNumber}>
                        <td className="matrix-sticky-col">
                          <Link
                            href={`/app/materials/${encodeURIComponent(mat.modelNumber)}`}
                            style={{ fontWeight: 800, color: '#1e40af', textDecoration: 'none' }}
                          >
                            {mat.modelNumber}
                          </Link>
                        </td>
                        <td className="family-col-cell">
                          {mat.familyText ? (
                            <span className="family-badge">{mat.familyText}</span>
                          ) : (
                            <span style={{ color: '#94a3b8', fontSize: '11.5px', fontWeight: 600 }}>—</span>
                          )}
                        </td>

                        {tableHours.map((hour, hIdx) => {
                          const cell = mat.byHour?.[hour.bucketKey];
                          const altTint = hIdx % 2 === 1;
                          return (
                            <React.Fragment key={hour.bucketKey}>
                              {renderCountCell(
                                `${mat.modelNumber}-${hour.bucketKey}-in`,
                                cell?.inCount ?? 0,
                                '#1d4ed8',
                                () => openDrilldown(hour, mat.modelNumber, 'KANBAN-IN'),
                                false,
                                false,
                                altTint
                              )}
                              {renderCountCell(
                                `${mat.modelNumber}-${hour.bucketKey}-out`,
                                cell?.outCount ?? 0,
                                '#c2410c',
                                () => openDrilldown(hour, mat.modelNumber, 'KANBAN-OUT'),
                                false,
                                false,
                                altTint
                              )}
                              {renderCountCell(
                                `${mat.modelNumber}-${hour.bucketKey}-rtn`,
                                cell?.rtnCount ?? 0,
                                '#7e22ce',
                                () => openDrilldown(hour, mat.modelNumber, 'KANBAN-RTN'),
                                true,
                                false,
                                altTint
                              )}
                            </React.Fragment>
                          );
                        })}

                        {renderCountCell(
                          `${mat.modelNumber}-tot-in`,
                          mat.inCount,
                          '#1d4ed8',
                          () => openDrilldown(windowHourCtx, mat.modelNumber, 'KANBAN-IN'),
                          false,
                          false,
                          true
                        )}
                        {renderCountCell(
                          `${mat.modelNumber}-tot-out`,
                          mat.outCount,
                          '#c2410c',
                          () => openDrilldown(windowHourCtx, mat.modelNumber, 'KANBAN-OUT'),
                          false,
                          false,
                          true
                        )}
                        {renderCountCell(
                          `${mat.modelNumber}-tot-rtn`,
                          mat.rtnCount,
                          '#7e22ce',
                          () => openDrilldown(windowHourCtx, mat.modelNumber, 'KANBAN-RTN'),
                          false,
                          false,
                          true
                        )}
                        {renderCountCell(
                          `${mat.modelNumber}-tot-all`,
                          mat.totalCount,
                          '#0f172a',
                          () => openDrilldown(windowHourCtx, mat.modelNumber, 'ALL'),
                          false,
                          true,
                          true
                        )}
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr>
                      <td className="matrix-sticky-col">
                        OVERALL HOURLY TOTAL
                      </td>
                      <td className="family-col-foot" />
                      {tableHours.map((hour) => (
                        <React.Fragment key={hour.bucketKey}>
                          {renderCountCell(
                            `foot-${hour.bucketKey}-in`,
                            hour.inCount,
                            '#1d4ed8',
                            () => openDrilldown(hour, null, 'KANBAN-IN'),
                            false,
                            true,
                            false,
                            true
                          )}
                          {renderCountCell(
                            `foot-${hour.bucketKey}-out`,
                            hour.outCount,
                            '#c2410c',
                            () => openDrilldown(hour, null, 'KANBAN-OUT'),
                            false,
                            true,
                            false,
                            true
                          )}
                          {renderCountCell(
                            `foot-${hour.bucketKey}-rtn`,
                            hour.rtnCount,
                            '#7e22ce',
                            () => openDrilldown(hour, null, 'KANBAN-RTN'),
                            true,
                            true,
                            false,
                            true
                          )}
                        </React.Fragment>
                      ))}
                      {renderCountCell(
                        'foot-grand-in',
                        kpis?.totalIn ?? 0,
                        '#1d4ed8',
                        () => openDrilldown(windowHourCtx, null, 'KANBAN-IN'),
                        false,
                        true,
                        false,
                        true
                      )}
                      {renderCountCell(
                        'foot-grand-out',
                        kpis?.totalOut ?? 0,
                        '#c2410c',
                        () => openDrilldown(windowHourCtx, null, 'KANBAN-OUT'),
                        false,
                        true,
                        false,
                        true
                      )}
                      {renderCountCell(
                        'foot-grand-rtn',
                        kpis?.totalRtn ?? 0,
                        '#7e22ce',
                        () => openDrilldown(windowHourCtx, null, 'KANBAN-RTN'),
                        false,
                        true,
                        false,
                        true
                      )}
                      {renderCountCell(
                        'foot-grand-all',
                        kpis?.grandTotal ?? 0,
                        '#0f172a',
                        () => openDrilldown(windowHourCtx, null, 'ALL'),
                        false,
                        true,
                        false,
                        true
                      )}
                    </tr>
                    <tr className="avg-footer-row" title="Avg time per completed single Kanban = Effective Hour Seconds ÷ Completed Qty">
                      <td className="matrix-sticky-col">
                        AVG TIME / KANBAN
                      </td>
                      <td className="family-col-foot avg-foot" />
                      {tableHours.map((hour) => (
                        <React.Fragment key={`avg-${hour.bucketKey}`}>
                          <td style={{ color: hour.inCount > 0 ? '#1d4ed8' : '#cbd5e1' }}>
                            {formatCycleDuration(hour.avgTimeInSec)}
                          </td>
                          <td style={{ color: hour.outCount > 0 ? '#c2410c' : '#cbd5e1' }}>
                            {formatCycleDuration(hour.avgTimeOutSec)}
                          </td>
                          <td
                            className="hour-group-end"
                            style={{ color: hour.rtnCount > 0 ? '#7e22ce' : '#cbd5e1' }}
                          >
                            {formatCycleDuration(hour.avgTimeRtnSec)}
                          </td>
                        </React.Fragment>
                      ))}
                      <td style={{ color: (kpis?.totalIn ?? 0) > 0 ? '#1d4ed8' : '#cbd5e1' }}>
                        {formatCycleDuration(kpis?.avgTimeInSec)}
                      </td>
                      <td style={{ color: (kpis?.totalOut ?? 0) > 0 ? '#c2410c' : '#cbd5e1' }}>
                        {formatCycleDuration(kpis?.avgTimeOutSec)}
                      </td>
                      <td style={{ color: (kpis?.totalRtn ?? 0) > 0 ? '#7e22ce' : '#cbd5e1' }}>
                        {formatCycleDuration(kpis?.avgTimeRtnSec)}
                      </td>
                      <td style={{ color: (kpis?.grandTotal ?? 0) > 0 ? '#0f172a' : '#cbd5e1', fontWeight: 900 }}>
                        {formatCycleDuration(kpis?.avgTimeOverallSec)}
                      </td>
                    </tr>
                  </tfoot>
                </table>
              </div>
            )}

            {materialTotals.length > 25 && (
              <div style={{ padding: '0.55rem 0.9rem', borderTop: '1px solid #e2e8f0', background: '#f8fafc' }}>
                <Pagination
                  currentPage={Math.min(tablePage, tableTotalPages)}
                  totalPages={tableTotalPages}
                  totalItems={materialTotals.length}
                  pageSize={tablePageSize}
                  onPageChange={setTablePage}
                  onPageSizeChange={(s) => {
                    setTablePageSize(s);
                    setTablePage(1);
                  }}
                  pageSizeOptions={[25, 50, 100, 200]}
                />
              </div>
            )}
          </div>

          {/* Vertical Hourly Pace Summary Card (Always Shows All Slots Including 0) */}
          <div className="table-card" style={{ marginTop: '0.75rem' }}>
            <div className="table-card-header">
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <Clock size={17} color="#2563eb" />
                <strong style={{ fontSize: '0.94rem', color: '#0f172a' }}>
                  Hourly Pace Summary (Avg Time per Kanban)
                </strong>
                <span className="table-count-badge">
                  {allHours.length} Hour Slot(s)
                </span>
              </div>

              <span style={{ fontSize: '0.73rem', color: '#64748b' }}>
                Avg Time = Slot Seconds ÷ Completed Qty · Overall calculates all {kpis?.evaluatedHours ?? allHours.length} elapsed hr(s)
              </span>
            </div>

            {allHours.length === 0 ? (
              <div style={{ padding: '2rem 1rem' }}>
                <EmptyState
                  title="No hourly pace data"
                  description="No hour slots available for the selected filters."
                />
              </div>
            ) : (
              <div style={{ overflowX: 'auto' }}>
                <table className="clean-hourly-table pace-table">
                  <thead>
                    <tr className="hdr-top">
                      <th rowSpan={2} className="matrix-sticky-col">Hour Slot</th>
                      <th rowSpan={2} style={{ borderRight: '1.5px solid #cbd5e1', minWidth: 74 }}>Shift</th>
                      <th colSpan={2} className="hour-group-end" style={{ color: '#1d4ed8' }}>Kanban IN</th>
                      <th colSpan={2} className="hour-group-end" style={{ color: '#c2410c' }}>Kanban OUT</th>
                      <th colSpan={2} className="hour-group-end" style={{ color: '#7e22ce' }}>Kanban RTN</th>
                      <th colSpan={3} style={{ background: '#e2e8f0' }}>Overall Hour Pace</th>
                    </tr>
                    <tr className="hdr-sub">
                      <th style={{ color: '#1d4ed8' }}>Done</th>
                      <th className="hour-group-end" style={{ color: '#1d4ed8' }}>Avg / Unit</th>
                      <th style={{ color: '#c2410c' }}>Done</th>
                      <th className="hour-group-end" style={{ color: '#c2410c' }}>Avg / Unit</th>
                      <th style={{ color: '#7e22ce' }}>Done</th>
                      <th className="hour-group-end" style={{ color: '#7e22ce' }}>Avg / Unit</th>
                      <th style={{ background: '#e2e8f0', color: '#0f172a' }}>Total</th>
                      <th style={{ background: '#e2e8f0', color: '#0f172a' }}>Avg / Unit</th>
                      <th style={{ background: '#e2e8f0', color: '#475569' }}>Units / Hr</th>
                    </tr>
                  </thead>
                  <tbody>
                    {allHours.map((hour) => {
                      const slotTitle = hasMultiDateActive && hour.bucketDate
                        ? `${hour.bucketDate.slice(5)} · ${hour.slotLabel}`
                        : hour.slotLabel;
                      const effHrs = (hour.slotDurationSeconds || 3600) / 3600;
                      const rateHr = hour.totalCount > 0 && effHrs > 0
                        ? Number((hour.totalCount / effHrs).toFixed(1))
                        : 0;
                      return (
                        <tr key={`pace-row-${hour.bucketKey}`}>
                          <td className="matrix-sticky-col" style={{ fontWeight: 700, color: hour.totalCount > 0 ? '#0f172a' : '#64748b' }}>
                            <span>{slotTitle}</span>
                            {hour.isLiveHour && (
                              <span
                                style={{
                                  marginLeft: 6,
                                  padding: '1px 6px',
                                  borderRadius: 999,
                                  background: '#dcfce7',
                                  color: '#15803d',
                                  fontSize: '10px',
                                  fontWeight: 800,
                                }}
                                title={`Live hour (${Math.round((hour.slotDurationSeconds || 0) / 60)}m elapsed)`}
                              >
                                LIVE
                              </span>
                            )}
                          </td>
                          <td style={{ textAlign: 'center', fontWeight: 600, color: '#64748b', borderRight: '1.5px solid #cbd5e1' }}>
                            {hour.shiftLabel}
                          </td>
                          {renderCountCell(`pace-${hour.bucketKey}-in`, hour.inCount, '#1d4ed8', () => openDrilldown(hour, null, 'KANBAN-IN'))}
                          <td className="hour-group-end" style={{ textAlign: 'center', fontWeight: 800, color: hour.inCount > 0 ? '#1e40af' : '#cbd5e1', fontVariantNumeric: 'tabular-nums' }}>
                            {formatCycleDuration(hour.avgTimeInSec)}
                          </td>
                          {renderCountCell(`pace-${hour.bucketKey}-out`, hour.outCount, '#c2410c', () => openDrilldown(hour, null, 'KANBAN-OUT'))}
                          <td className="hour-group-end" style={{ textAlign: 'center', fontWeight: 800, color: hour.outCount > 0 ? '#9a3412' : '#cbd5e1', fontVariantNumeric: 'tabular-nums' }}>
                            {formatCycleDuration(hour.avgTimeOutSec)}
                          </td>
                          {renderCountCell(`pace-${hour.bucketKey}-rtn`, hour.rtnCount, '#7e22ce', () => openDrilldown(hour, null, 'KANBAN-RTN'))}
                          <td className="hour-group-end" style={{ textAlign: 'center', fontWeight: 800, color: hour.rtnCount > 0 ? '#6b21a8' : '#cbd5e1', fontVariantNumeric: 'tabular-nums' }}>
                            {formatCycleDuration(hour.avgTimeRtnSec)}
                          </td>
                          {renderCountCell(`pace-${hour.bucketKey}-tot`, hour.totalCount, '#0f172a', () => openDrilldown(hour, null, 'ALL'), false, true, true)}
                          <td style={{ textAlign: 'center', fontWeight: 900, color: hour.totalCount > 0 ? '#0f172a' : '#cbd5e1', background: 'rgba(241, 245, 249, 0.55)', fontVariantNumeric: 'tabular-nums' }}>
                            {formatCycleDuration(hour.avgTimeOverallSec)}
                          </td>
                          <td style={{ textAlign: 'center', fontWeight: 700, color: rateHr > 0 ? '#334155' : '#cbd5e1', background: 'rgba(241, 245, 249, 0.55)', fontVariantNumeric: 'tabular-nums' }}>
                            {rateHr > 0 ? `${rateHr} units/hr` : '—'}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                  <tfoot>
                    <tr>
                      <td className="matrix-sticky-col">OVERALL / WEIGHTED AVG</td>
                      <td style={{ textAlign: 'center', borderRight: '1.5px solid #cbd5e1' }}>
                        {kpis?.evaluatedHours ?? allHours.length} Hr(s)
                      </td>
                      {renderCountCell('pace-foot-in', kpis?.totalIn ?? 0, '#1d4ed8', () => openDrilldown(windowHourCtx, null, 'KANBAN-IN'), false, true, false, true)}
                      <td className="hour-group-end" style={{ textAlign: 'center', color: (kpis?.totalIn ?? 0) > 0 ? '#1e40af' : '#94a3b8', fontVariantNumeric: 'tabular-nums' }}>
                        {formatCycleDuration(kpis?.avgTimeInSec)}
                      </td>
                      {renderCountCell('pace-foot-out', kpis?.totalOut ?? 0, '#c2410c', () => openDrilldown(windowHourCtx, null, 'KANBAN-OUT'), false, true, false, true)}
                      <td className="hour-group-end" style={{ textAlign: 'center', color: (kpis?.totalOut ?? 0) > 0 ? '#9a3412' : '#94a3b8', fontVariantNumeric: 'tabular-nums' }}>
                        {formatCycleDuration(kpis?.avgTimeOutSec)}
                      </td>
                      {renderCountCell('pace-foot-rtn', kpis?.totalRtn ?? 0, '#7e22ce', () => openDrilldown(windowHourCtx, null, 'KANBAN-RTN'), false, true, false, true)}
                      <td className="hour-group-end" style={{ textAlign: 'center', color: (kpis?.totalRtn ?? 0) > 0 ? '#6b21a8' : '#94a3b8', fontVariantNumeric: 'tabular-nums' }}>
                        {formatCycleDuration(kpis?.avgTimeRtnSec)}
                      </td>
                      {renderCountCell('pace-foot-tot', kpis?.grandTotal ?? 0, '#0f172a', () => openDrilldown(windowHourCtx, null, 'ALL'), false, true, false, true)}
                      <td style={{ textAlign: 'center', color: (kpis?.grandTotal ?? 0) > 0 ? '#0f172a' : '#94a3b8', fontVariantNumeric: 'tabular-nums' }}>
                        {formatCycleDuration(kpis?.avgTimeOverallSec)}
                      </td>
                      <td style={{ textAlign: 'center', color: '#334155', fontVariantNumeric: 'tabular-nums' }}>
                        {(kpis?.ratePerHourOverall ?? 0) > 0 ? `${kpis?.ratePerHourOverall} units/hr` : '—'}
                      </td>
                    </tr>
                  </tfoot>
                </table>
              </div>
            )}
          </div>
        </>
      ) : report ? (
        <div className="panel-card" style={{ padding: '2.5rem 1rem' }}>
          <EmptyState
            title="No hourly activity found"
            description="No Kanban IN, OUT, or RTN events matched the selected filters."
          />
        </div>
      ) : null}

      {/* Serial-level drilldown modal */}
      <HourlySerialDrilldownModal
        isOpen={drilldownOpen}
        onClose={() => setDrilldownOpen(false)}
        target={drilldownTarget}
        baseFilters={activeFiltersPayload || {}}
      />
    </div>
  );
};
