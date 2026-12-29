'use client';

import React, { useEffect, useState, useCallback, memo, useMemo } from 'react';
import Link from 'next/link';
import dynamic from 'next/dynamic';
import { useRouter } from 'next/navigation';
import { DateRangePicker } from '@/components/shared/DateRangePicker';

const PartScanLogsModal = dynamic(
  () => import('@/components/dashboard/PartScanLogsModal').then((m) => m.PartScanLogsModal),
  { ssr: false }
);
const ScanModal = dynamic(
  () => import('@/components/dashboard/ScanModal').then((m) => m.ScanModal),
  { ssr: false }
);
const ScanAndStoreModal = dynamic(
  () => import('@/components/dashboard/ScanAndStoreModal').then((m) => m.ScanAndStoreModal),
  { ssr: false }
);
const HUPutModal = dynamic(
  () => import('@/components/dashboard/HUPutModal').then((m) => m.HUPutModal),
  { ssr: false }
);
const DumpHULocationsModal = dynamic(
  () => import('@/components/bins/DumpHULocationsModal').then((m) => m.DumpHULocationsModal),
  { ssr: false }
);
import { Pagination } from '@/components/shared/Pagination';
import { Loader } from '@/components/shared/Loader';
import { EmptyState } from '@/components/shared/EmptyState';
import { apiPost } from '@/lib/api';
import { copyToClipboard } from '@/lib/clipboard';
import { formatIndianDate, formatIndianDateTime } from '@/lib/date';
import { useAuth } from '@/context/AuthContext';
import { DashboardCounts, HoldSyncSummary, Put, PaginatedResponse } from '@/types';
import { PieChart, Pie, Cell, ResponsiveContainer, Tooltip } from 'recharts';
import {
  Calendar,
  Clock,
  Search,
  PackagePlus,
  PackageMinus,
  PackageSearch,
  Copy,
  Check,
  Package,
  CheckCircle2,
  Layers,
  Box,
  X,
  Loader2,
  Eye,
  ExternalLink,
  FileSpreadsheet,
  AlertTriangle,
} from 'lucide-react';

function renderProcessStatusBadge(status?: string | null) {
  if (!status) return <span className="text-muted">-</span>;
  const s = status.toUpperCase().replace('_', '-');

  if (s.includes('IN')) {
    return (
      <span
        className="badge rounded-pill d-inline-flex align-items-center gap-1 shadow-sm"
        style={{
          backgroundColor: '#eff6ff',
          color: '#1d4ed8',
          border: '1px solid #bfdbfe',
          fontWeight: 700,
          fontSize: '11px',
          letterSpacing: '0.4px',
          padding: '4px 10px',
        }}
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
          letterSpacing: '0.4px',
          padding: '4px 10px',
        }}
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
          letterSpacing: '0.4px',
          padding: '4px 10px',
        }}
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

  return (
    <span
      className="badge rounded-pill d-inline-flex align-items-center gap-1 shadow-sm"
      style={{
        backgroundColor: '#f1f5f9',
        color: '#475569',
        border: '1px solid #cbd5e1',
        fontSize: '11px',
        padding: '4px 10px',
      }}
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
      {status}
    </span>
  );
}

const NO_SCANS_PIE = [{ name: 'No Scans', value: 1, color: '#e2e8f0' }];

interface DashboardTableProps {
  puts: Put[];
  tableLoading: boolean;
  debouncedSearch: string;
  copiedSerial: string | null;
  copiedModel: string | null;
  onCopySerial: (serial: string) => void;
  onCopyModel: (model: string) => void;
  onClearSearch: () => void;
}

const DashboardRowsTable = memo(function DashboardRowsTable({
  puts,
  tableLoading,
  debouncedSearch,
  copiedSerial,
  copiedModel,
  onCopySerial,
  onCopyModel,
  onClearSearch,
}: DashboardTableProps) {
  if (tableLoading && puts.length === 0) {
    return <Loader message="Loading inventory..." />;
  }

  if (!tableLoading && puts.length === 0) {
    return (
      <EmptyState
        title={debouncedSearch ? 'No matching records found' : 'No records found'}
        description={
          debouncedSearch
            ? `No serial records matched "${debouncedSearch}". Try a different serial, model, or bin.`
            : 'No scan records available.'
        }
        action={
          debouncedSearch ? (
            <button className="btn btn-outline-secondary btn-sm mt-2" onClick={onClearSearch}>
              Clear Search
            </button>
          ) : undefined
        }
      />
    );
  }

  return (
    <>
      <style jsx>{`
        .table th {
          font-size: 13px;
          font-weight: 600;
          color: #495057;
          background-color: #f8f9fa;
          border-color: #d0d5dd;
        }
        .table td {
          font-size: 13px;
          vertical-align: middle;
          border-color: #d0d5dd;
        }
        .table {
          border-color: #d0d5dd;
        }
        .table-bordered {
          border: 1.5px solid #d0d5dd;
        }
        .table-bordered th,
        .table-bordered td {
          border: 1px solid #d0d5dd;
        }
        :global(a.btn-link-custom),
        .btn-link-custom {
          color: #0d6efd;
          text-decoration: underline;
          cursor: pointer;
          font-weight: 600;
        }
      `}</style>
      <table
        className="table table-hover table-bordered align-middle"
        style={{ minWidth: '1660px', opacity: tableLoading ? 0.6 : 1, transition: 'opacity 0.15s ease' }}
      >
      <thead>
        <tr>
          <th>Serial Number</th>
          <th>Model Number</th>
          <th className="text-center">Revision</th>
          <th className="text-center">Batch ID</th>
          <th className="text-center">Family</th>
          <th className="text-center">PV</th>
          <th className="text-center">Process</th>
          <th className="text-center">Birth Date</th>
          <th className="text-center">IN Date & Time</th>
          <th className="text-center">OUT Date & Time</th>
          <th className="text-center">Pick Status</th>
          <th>Hold Reason</th>
          <th>Scanned By</th>
        </tr>
      </thead>
      <tbody>
        {puts.map((row) => (
          <tr
            key={row.id}
            style={
              row.pick_status === 'HOLD'
                ? { backgroundColor: '#fff5f5' }
                : undefined
            }
          >
            <td>
              <div className="d-flex align-items-center justify-content-between gap-1">
                <Link
                  href={`/app/logs/${encodeURIComponent(row.serial_number)}?putId=${row.id}`}
                  className="btn-link-custom text-decoration-none fw-semibold"
                  title="Click to view complete PUT & PICK process page"
                >
                  {row.serial_number}
                </Link>

                <button
                  className="btn btn-sm p-1 border-0 text-muted ms-1"
                  onClick={(e) => {
                    e.stopPropagation();
                    if (row.serial_number) {
                      onCopySerial(row.serial_number);
                    }
                  }}
                  title={copiedSerial === row.serial_number ? 'Copied!' : 'Copy Serial Number'}
                  style={{ lineHeight: 1 }}
                >
                  {copiedSerial === row.serial_number ? (
                    <Check size={14} className="text-success" />
                  ) : (
                    <Copy size={13} className="text-secondary" />
                  )}
                </button>
              </div>
            </td>
            <td>
              {row.model_number ? (
                <div className="d-flex align-items-center justify-content-between gap-1" style={{ maxWidth: '160px' }}>
                  <span className="fw-semibold text-dark" style={{ fontSize: '13px' }}>
                    {row.model_number}
                  </span>
                  <button
                    type="button"
                    className="btn btn-sm p-1 border-0 text-muted flex-shrink-0 ms-1"
                    onClick={(e) => {
                      e.stopPropagation();
                      if (row.model_number) {
                        onCopyModel(row.model_number);
                      }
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
                </div>
              ) : (
                'N/A'
              )}
            </td>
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
            <td className="text-center">
              <span
                className={`badge ${row.pv_status === 'PASS'
                  ? 'bg-success'
                  : row.pv_status === 'FAIL'
                    ? 'bg-danger'
                    : 'bg-secondary'
                  }`}
              >
                {row.pv_status || '-'}
              </span>
            </td>
            <td className="text-center">{renderProcessStatusBadge(row.process_status)}</td>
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
            <td className="text-center" style={{ whiteSpace: 'nowrap' }}>
              {row.pick_status === 'PICKED' ? (
                (row.pick?.scanned_at || row.pick?.updated_at) ? (
                  <span className="text-dark fw-semibold" style={{ fontSize: '12.5px' }} title={`Outbound Pick: ${formatIndianDateTime(row.pick?.scanned_at || row.pick?.updated_at)}`}>
                    <Clock size={12} className="me-1 text-warning" style={{ verticalAlign: '-1px' }} />
                    {formatIndianDateTime(row.pick?.scanned_at || row.pick?.updated_at)}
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
                    padding: '3px 7px'
                  }}
                >
                  In Kardex
                </span>
              )}
            </td>
            <td className="text-center">
              <span
                className={`badge ${row.pick_status === 'AVAILABLE'
                  ? 'bg-success'
                  : row.pick_status === 'PICKED'
                    ? 'bg-warning text-dark'
                    : 'bg-danger'
                  }`}
              >
                {row.pick_status}
              </span>
            </td>
            <td style={{ maxWidth: '280px' }}>
              {row.hold_reason ? (
                <div className="d-flex flex-column gap-1" title={`${row.hold_source ? `[${row.hold_source}] ` : ''}${row.hold_type ? `${row.hold_type}: ` : ''}${row.hold_reason}`}>
                  <span
                    className="badge text-start text-wrap"
                    style={{
                      backgroundColor: row.pick_status === 'HOLD' ? '#fee2e2' : '#f8fafc',
                      color: row.pick_status === 'HOLD' ? '#991b1b' : '#475569',
                      border: row.pick_status === 'HOLD' ? '1px solid #fca5a5' : '1px solid #cbd5e1',
                      fontSize: '11.5px',
                      fontWeight: 600,
                      lineHeight: 1.35,
                      padding: '4px 8px',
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
                <span className="badge bg-danger-subtle text-danger border border-danger-subtle" style={{ fontSize: '11px' }}>
                  On Hold
                </span>
              ) : (row.hold_excel_status || row.hold_excel_reason) ? (
                <div
                  className="d-flex flex-column gap-1"
                  title={`Matched in Hold Excel (${row.hold_excel_status || 'Release'})${row.hold_excel_type ? ` · ${row.hold_excel_type}` : ''}${row.hold_excel_reason ? `: ${row.hold_excel_reason}` : ''}`}
                >
                  <div className="d-flex align-items-center gap-1 flex-wrap">
                    <span
                      className="badge bg-success-subtle text-success border border-success-subtle"
                      style={{ fontSize: '10.5px', fontWeight: 700 }}
                    >
                      Excel: {row.hold_excel_status || 'Release'}
                    </span>
                    {row.hold_excel_type && (
                      <span className="text-muted" style={{ fontSize: '10.5px', fontWeight: 600 }}>
                        {row.hold_excel_type}
                      </span>
                    )}
                  </div>
                  {row.hold_excel_reason && (
                    <span
                      className="badge text-start text-wrap"
                      style={{
                        backgroundColor: '#f8fafc',
                        color: '#334155',
                        border: '1px solid #cbd5e1',
                        fontSize: '11px',
                        fontWeight: 600,
                        lineHeight: 1.35,
                        padding: '4px 8px',
                      }}
                    >
                      {row.hold_excel_reason}
                    </span>
                  )}
                </div>
              ) : (
                <span className="text-muted" style={{ fontSize: '12px' }}>-</span>
              )}
            </td>
            <td style={{ whiteSpace: 'nowrap' }}>
              {row.user_first_name
                ? `${row.user_first_name} ${row.user_last_name || ''}`
                : (row.scanned_by || 'SYSTEM')}
            </td>
          </tr>
        ))}
      </tbody>
      </table>
    </>
  );
});

export default function DashboardPage() {
  const router = useRouter();
  const { canPut, canPick } = useAuth();
  const [counts, setCounts] = useState<DashboardCounts | null>(null);
  const [countsLoading, setCountsLoading] = useState(true);

  const [puts, setPuts] = useState<Put[]>([]);
  const [tableLoading, setTableLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const searchInputRef = React.useRef<HTMLInputElement>(null);
  const reqSeqRef = React.useRef(0);
  const [copiedSerial, setCopiedSerial] = useState<string | null>(null);
  const [copiedModel, setCopiedModel] = useState<string | null>(null);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(100);
  const [totalPages, setTotalPages] = useState(1);
  const [totalItems, setTotalItems] = useState(0);

  const [startDate, setStartDate] = useState<Date | null>(null);
  const [endDate, setEndDate] = useState<Date | null>(null);
  const [pickStatusFilter, setPickStatusFilter] = useState<'ALL' | 'AVAILABLE' | 'HOLD' | 'PICKED'>('ALL');
  const [holdSync, setHoldSync] = useState<HoldSyncSummary | null>(null);
  const refreshCurrentPutsRef = React.useRef<() => Promise<void>>(async () => {});

  // Debounce search input by 300ms to prevent lag and race conditions
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedSearch(search.trim());
    }, 300);
    return () => clearTimeout(timer);
  }, [search]);

  // Modals
  const [isHUPutModalOpen, setIsHUPutModalOpen] = useState(false);
  const [isDumpExcelModalOpen, setIsDumpExcelModalOpen] = useState(false);
  const [isPutModalOpen, setIsPutModalOpen] = useState(false);
  const [isPickModalOpen, setIsPickModalOpen] = useState(false);
  const [partLogSerial, setPartLogSerial] = useState<string | undefined>(undefined);
  const [isPartLogModalOpen, setIsPartLogModalOpen] = useState(false);

  // Fetch Counts (Hold sync status comes from the 1-min background scheduler or Manual Sync)
  const fetchCounts = useCallback(async () => {
    try {
      setCountsLoading(true);
      const res = await apiPost<DashboardCounts>('/dashboard/get-all-counts', {
        startDate: startDate ? startDate.toISOString() : undefined,
        endDate: endDate ? endDate.toISOString() : undefined,
      });
      setCounts(res);
      if (res?.holdSync) {
        setHoldSync(res.holdSync);
        const appliedDbChanges =
          (res.holdSync.newlyHeldCount || 0) +
          (res.holdSync.releasedCount || 0) +
          (res.holdSync.updatedReasonCount || 0);
        if (!res.holdSync.skippedUnchanged && appliedDbChanges > 0) {
          void refreshCurrentPutsRef.current();
        }
      }
    } catch {
      setCounts(null);
    } finally {
      setCountsLoading(false);
    }
  }, [startDate, endDate]);

  // Fetch Puts
  const fetchPuts = useCallback(
    async (pageNum = 1, currentSize = pageSize, query = debouncedSearch, status = pickStatusFilter) => {
      const seq = ++reqSeqRef.current;
      try {
        setTableLoading(true);
        const res = await apiPost<PaginatedResponse<Put>>('/put/search-all', {
          search: query,
          compact: true,
          page: pageNum,
          size: currentSize,
          sort: ['id', 'DESC'],
          startDate: startDate ? startDate.toISOString() : undefined,
          endDate: endDate ? endDate.toISOString() : undefined,
          pickStatus: status !== 'ALL' ? status : undefined,
        });
        if (seq === reqSeqRef.current) {
          setPuts(res.data || []);
          setTotalPages(res.totalPages || 1);
          setTotalItems(res.totalItems || 0);
          setPage(pageNum);
        }
      } catch {
        if (seq === reqSeqRef.current) {
          setPuts([]);
        }
      } finally {
        if (seq === reqSeqRef.current) {
          setTableLoading(false);
        }
      }
    },
    [debouncedSearch, startDate, endDate, pageSize, pickStatusFilter]
  );

  useEffect(() => {
    refreshCurrentPutsRef.current = () => fetchPuts(page, pageSize, debouncedSearch, pickStatusFilter);
  }, [fetchPuts, page, pageSize, debouncedSearch, pickStatusFilter]);

  useEffect(() => {
    fetchCounts();
  }, [fetchCounts]);

  useEffect(() => {
    fetchPuts(1);
  }, [fetchPuts]);

  // Keep Dashboard automatically updated via direct auto-sync every 60s when tab is visible
  useEffect(() => {
    let lastRefreshAt = Date.now();
    const runRefresh = async () => {
      lastRefreshAt = Date.now();
      await fetchCounts();
      await fetchPuts(page, pageSize, debouncedSearch, pickStatusFilter);
    };
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        return;
      }
      void runRefresh();
    }, 60000);
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible' && Date.now() - lastRefreshAt >= 60000) {
        void runRefresh();
      }
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilityChange);
    }
    return () => {
      clearInterval(timer);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibilityChange);
      }
    };
  }, [fetchCounts, fetchPuts, page, pageSize, debouncedSearch, pickStatusFilter]);

  const handleClearSearch = useCallback(() => {
    setSearch('');
    setDebouncedSearch('');
    searchInputRef.current?.focus();
  }, []);

  const handleSearchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      const trimmed = search.trim();
      if (trimmed === debouncedSearch) {
        fetchPuts(1, pageSize, trimmed);
      } else {
        setDebouncedSearch(trimmed);
      }
    }
  };

  const handleCopySerial = useCallback((serial: string) => {
    copyToClipboard(serial);
    setCopiedSerial(serial);
    setTimeout(() => setCopiedSerial(null), 1500);
  }, []);

  const handleCopyModel = useCallback((model: string) => {
    copyToClipboard(model);
    setCopiedModel(model);
    setTimeout(() => setCopiedModel(null), 1500);
  }, []);

  const handleDateApply = useCallback((s: Date | null, e: Date | null) => {
    setStartDate(s);
    setEndDate(e);
  }, []);

  const handleDateClear = useCallback(() => {
    setStartDate(null);
    setEndDate(null);
  }, []);

  const totalPartsCount = counts
    ? (counts.totalPartsCount && counts.totalPartsCount === ((counts.availablePartsCount || 0) + (counts.pickedPartsCount || 0) + (counts.holdPartsCount || 0))
      ? counts.totalPartsCount
      : ((counts.availablePartsCount || 0) + (counts.pickedPartsCount || 0) + (counts.holdPartsCount || 0)))
    : 0;

  const validScans = counts?.validScanCount || 0;
  const invalidScans = counts?.invalidScanCount || 0;
  const totalScans = validScans + invalidScans;
  const passRate = totalScans > 0 ? Math.round((validScans / totalScans) * 100) : 100;

  const pickedParts = counts?.pickedPartsCount || 0;
  const availableParts = counts?.availablePartsCount || 0;
  const holdParts = counts?.holdPartsCount || 0;
  const totalInventory = totalPartsCount || (pickedParts + availableParts + holdParts);
  const pickedPct = totalInventory > 0 ? Math.round((pickedParts / totalInventory) * 100) : 0;
  const availPct = totalInventory > 0 ? Math.round((availableParts / totalInventory) * 100) : 0;
  const holdPct = totalInventory > 0 ? Math.round((holdParts / totalInventory) * 100) : 0;

  const pieData = useMemo(
    () => [
      { name: 'Valid Scans', value: validScans, color: '#16a34a' },
      { name: 'Invalid Scans', value: invalidScans, color: '#ef4444' },
    ],
    [validScans, invalidScans]
  );

  return (
    <div className="dashboard-wrapper">
      <style jsx>{`
        .stat-metric-card {
          background-color: #fff;
          border-radius: 8px;
          border: 1.5px solid #d0d5dd;
          box-shadow: 0 1px 2px rgba(0, 0, 0, 0.06), 0 3px 8px rgba(0, 0, 0, 0.08), 0 0 0 1px rgba(0, 0, 0, 0.03);
          min-height: 102px;
          transition: transform 0.15s ease, box-shadow 0.15s ease;
        }
        .stat-metric-card:hover {
          box-shadow: 0 2px 4px rgba(0, 0, 0, 0.08), 0 6px 16px rgba(0, 0, 0, 0.12), 0 0 0 1px rgba(0, 0, 0, 0.05);
          transform: translateY(-1px);
        }
        .stat-metric-card small {
          font-weight: 600;
          color: #64748b;
          font-size: 13px;
        }
        .stat-icon-pill {
          width: 32px;
          height: 32px;
          border-radius: 6px;
          display: flex;
          align-items: center;
          justify-content: center;
          flex-shrink: 0;
        }
        .bg-sky-light {
          background-color: #e0f2fe;
          color: #0284c7;
        }
        .bg-emerald-light {
          background-color: #ecfdf5;
          color: #059669;
        }
        .bg-amber-light {
          background-color: #fef3c7;
          color: #d97706;
        }
        .bg-blue-light {
          background-color: #dbeafe;
          color: #2563eb;
        }
        .bg-slate-light {
          background-color: #f1f5f9;
          color: #64748b;
        }
        .bg-green-dark-light {
          background-color: #dcfce7;
          color: #15803d;
        }
        .map-card {
          background-image: url('/assets/images/dashboard-matched-map.jpg');
          background-size: contain;
          background-repeat: no-repeat;
          background-position: center;
          border-radius: 8px;
          background-color: #ffffff;
        }
        .bottom-stat {
          border-top: 1px solid #e9ecef;
          padding-top: 10px;
        }
        .border-r {
          border-right: 1px solid #e9ecef;
        }
        .scan-action-btn {
          display: inline-flex;
          align-items: center;
          gap: 9px;
          padding: 6px 14px 6px 8px;
          border-radius: 9px;
          font-size: 13px;
          font-weight: 600;
          cursor: pointer;
          border: 1px solid transparent;
          transition: all 0.2s cubic-bezier(0.4, 0, 0.2, 1);
          color: #ffffff;
          user-select: none;
        }
        .scan-action-btn:active {
          transform: scale(0.98);
        }
        .scan-btn-put {
          background: linear-gradient(135deg, #091e3a 0%, #0f172a 100%);
          border: 1px solid rgba(56, 189, 248, 0.28);
          box-shadow: 0 1px 3px rgba(0, 0, 0, 0.12), 0 1px 2px rgba(56, 189, 248, 0.08);
        }
        .scan-btn-put:hover {
          background: linear-gradient(135deg, #0c274c 0%, #172554 100%);
          border-color: rgba(56, 189, 248, 0.55);
          box-shadow: 0 4px 14px -1px rgba(56, 189, 248, 0.28);
          transform: translateY(-1px);
        }
        .scan-btn-pick {
          background: linear-gradient(135deg, #241804 0%, #0f172a 100%);
          border: 1px solid rgba(245, 158, 11, 0.28);
          box-shadow: 0 1px 3px rgba(0, 0, 0, 0.12), 0 1px 2px rgba(245, 158, 11, 0.08);
        }
        .scan-btn-pick:hover {
          background: linear-gradient(135deg, #382404 0%, #1e1b15 100%);
          border-color: rgba(245, 158, 11, 0.55);
          box-shadow: 0 4px 14px -1px rgba(245, 158, 11, 0.28);
          transform: translateY(-1px);
        }
        .scan-btn-dump {
          background: linear-gradient(135deg, #062b1e 0%, #0f172a 100%);
          border: 1px solid rgba(16, 185, 129, 0.32);
          box-shadow: 0 1px 3px rgba(0, 0, 0, 0.12), 0 1px 2px rgba(16, 185, 129, 0.08);
        }
        .scan-btn-dump:hover {
          background: linear-gradient(135deg, #0a3c2a 0%, #132520 100%);
          border-color: rgba(16, 185, 129, 0.6);
          box-shadow: 0 4px 14px -1px rgba(16, 185, 129, 0.28);
          transform: translateY(-1px);
        }
        .scan-icon-pill {
          width: 28px;
          height: 28px;
          border-radius: 7px;
          display: flex;
          align-items: center;
          justify-content: center;
          flex-shrink: 0;
        }
        .put-pill {
          background: rgba(56, 189, 248, 0.16);
          color: #38bdf8;
          border: 1px solid rgba(56, 189, 248, 0.25);
        }
        .pick-pill {
          background: rgba(245, 158, 11, 0.16);
          color: #fbbf24;
          border: 1px solid rgba(245, 158, 11, 0.25);
        }
        .dump-pill {
          background: rgba(16, 185, 129, 0.16);
          color: #34d399;
          border: 1px solid rgba(16, 185, 129, 0.25);
        }
        .scan-btn-title {
          color: #f8fafc;
          font-size: 13px;
          font-weight: 600;
          letter-spacing: -0.01em;
        }
        .scan-type-badge {
          font-size: 10px;
          font-weight: 700;
          padding: 2px 7px;
          border-radius: 9999px;
          letter-spacing: 0.6px;
          text-transform: uppercase;
        }
        .put-badge {
          background: rgba(56, 189, 248, 0.18);
          color: #7dd3fc;
          border: 1px solid rgba(56, 189, 248, 0.35);
        }
        .pick-badge {
          background: rgba(245, 158, 11, 0.18);
          color: #fcd34d;
          border: 1px solid rgba(245, 158, 11, 0.35);
        }
        .dump-badge {
          background: rgba(16, 185, 129, 0.18);
          color: #6ee7b7;
          border: 1px solid rgba(16, 185, 129, 0.35);
        }
        .table-card {
          background: #ffffff;
          border-radius: 8px;
          border: 1.5px solid #d0d5dd;
          box-shadow: 0 1px 2px rgba(0, 0, 0, 0.06), 0 3px 8px rgba(0, 0, 0, 0.08), 0 0 0 1px rgba(0, 0, 0, 0.03);
          padding: 20px;
        }
        .table th {
          font-size: 13px;
          font-weight: 600;
          color: #495057;
          background-color: #f8f9fa;
          border-color: #d0d5dd;
        }
        .table td {
          font-size: 13px;
          vertical-align: middle;
          border-color: #d0d5dd;
        }
        .table {
          border-color: #d0d5dd;
        }
        .table-bordered {
          border: 1.5px solid #d0d5dd;
        }
        .table-bordered th,
        .table-bordered td {
          border: 1px solid #d0d5dd;
        }
        .btn-link-custom {
          color: #0d6efd;
          text-decoration: underline;
          cursor: pointer;
          font-weight: 600;
        }
        .hu-section-title {
          font-size: 15px;
          font-weight: 700;
          color: #0f172a;
          display: flex;
          align-items: center;
          gap: 8px;
          padding-bottom: 10px;
          border-bottom: 1.5px solid #e2e8f0;
          margin-bottom: 0;
        }
        .all-metrics-one-line {
          display: grid;
          grid-template-columns: repeat(6, minmax(0, 1fr));
          gap: 10px;
          margin-top: 4px;
          margin-bottom: 18px;
        }
        @media (max-width: 1279px) {
          .all-metrics-one-line {
            grid-template-columns: repeat(3, minmax(0, 1fr));
          }
        }
        @media (max-width: 640px) {
          .all-metrics-one-line {
            grid-template-columns: repeat(2, minmax(0, 1fr));
            gap: 8px;
            margin-bottom: 14px;
          }
          .table-card {
            padding: 12px !important;
          }
          .scan-action-btn {
            flex: 1 1 auto;
            min-width: 140px;
            padding: 7px 10px;
          }
          .scan-btn-title {
            font-size: 12px !important;
          }
        }
        @media (max-width: 380px) {
          .all-metrics-one-line {
            grid-template-columns: 1fr;
          }
        }
        .hu-stat-card {
          background: linear-gradient(180deg, #ffffff 0%, #f8fafc 100%);
          border-radius: 12px;
          border: 1px solid #e2e8f0;
          box-shadow: 0 1px 2px rgba(15, 23, 42, 0.04), 0 4px 10px rgba(15, 23, 42, 0.03);
          padding: 12px 13px 11px;
          min-height: 98px;
          display: flex;
          flex-direction: column;
          justify-content: space-between;
          transition: transform 0.18s cubic-bezier(0.4, 0, 0.2, 1), box-shadow 0.18s ease, border-color 0.18s ease;
          min-width: 0;
          position: relative;
          overflow: hidden;
        }
        .hu-stat-card:hover {
          transform: translateY(-2px);
          border-color: #cbd5e1;
          box-shadow: 0 10px 20px -6px rgba(15, 23, 42, 0.12), 0 2px 6px rgba(15, 23, 42, 0.05);
        }
        .hu-stat-accent-bar {
          position: absolute;
          top: 0;
          left: 0;
          right: 0;
          height: 3px;
          opacity: 0.9;
        }
        .hu-stat-header {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 6px;
        }
        .hu-stat-label {
          font-size: 11px;
          font-weight: 700;
          color: #475569;
          letter-spacing: 0.1px;
          line-height: 1.2;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }
        .hu-stat-icon {
          width: 28px;
          height: 28px;
          border-radius: 8px;
          display: flex;
          align-items: center;
          justify-content: center;
          flex-shrink: 0;
          border: 1px solid rgba(15, 23, 42, 0.05);
        }
        .hu-stat-body {
          display: flex;
          flex-direction: column;
          gap: 2px;
          margin-top: 8px;
        }
        .hu-stat-value {
          font-size: 24px;
          font-weight: 800;
          line-height: 1.05;
          letter-spacing: -0.5px;
          font-variant-numeric: tabular-nums;
        }
        .hu-stat-sub {
          font-size: 10.5px;
          font-weight: 600;
          color: #94a3b8;
          line-height: 1.2;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }
      `}</style>

      {/* Top Action Header */}
      <div className="d-flex justify-content-between align-items-center mb-3 flex-wrap gap-3">
        <DateRangePicker
          initialStartDate={startDate}
          initialEndDate={endDate}
          onApply={handleDateApply}
          onClear={handleDateClear}
        />

        <div className="d-flex align-items-center gap-2 flex-wrap">
          {canPut && (
            <button
              type="button"
              className="scan-action-btn scan-btn-put"
              onClick={() => setIsHUPutModalOpen(true)}
              title="Handling Unit PUT: Select floor bin to scan parts or send to Kardex"
            >
              <div className="scan-icon-pill put-pill">
                <PackagePlus size={16} />
              </div>
              <span className="scan-btn-title">Handling Unit PUT</span>
              <span className="scan-type-badge put-badge">PUT</span>
            </button>
          )}

          {canPick && (
            <button
              type="button"
              className="scan-action-btn scan-btn-pick"
              onClick={() => router.push('/app/pick')}
              title="Open Pick Workstation: Pick specific serials or batch allocate orders"
            >
              <div className="scan-icon-pill pick-pill">
                <PackageMinus size={16} />
              </div>
              <span className="scan-btn-title">Pick Workstation</span>
              <span className="scan-type-badge pick-badge">PICK</span>
            </button>
          )}

          {(canPut || canPick) && (
            <button
              type="button"
              className="scan-action-btn scan-btn-dump"
              onClick={() => setIsDumpExcelModalOpen(true)}
              title="Dump HU Excel (.xls / .xlsx) to match bins with VLM machine & location"
            >
              <div className="scan-icon-pill dump-pill">
                <FileSpreadsheet size={16} />
              </div>
              <span className="scan-btn-title">Dump HU Excel</span>
              <span className="scan-type-badge dump-badge">VLM</span>
            </button>
          )}

          {!canPut && !canPick && (
            <div
              className="d-inline-flex align-items-center gap-2 px-3 py-2 rounded-3"
              style={{ background: '#f1f5f9', border: '1px solid #cbd5e1', color: '#475569', fontSize: '12px', fontWeight: 700 }}
              title="You are in View-Only mode (No PUT or PICK permissions)"
            >
              <Eye size={15} />
              <span>View-Only Mode</span>
            </div>
          )}
        </div>
      </div>

      {/* All Analytics + Handling Unit Overview Cards in One Line */}
      <div className="all-metrics-one-line">
        {[
          {
            label: 'Total Parts',
            value: countsLoading ? '...' : totalPartsCount,
            sub: 'tracked units',
            color: '#0f172a',
            accent: 'linear-gradient(90deg, #059669, #34d399)',
            iconBg: '#ecfdf5',
            iconColor: '#059669',
            icon: <Package size={14} />,
          },
          {
            label: 'Total Bins',
            value: countsLoading ? '—' : counts?.totalHUs ?? 0,
            sub: countsLoading ? (
              'registered'
            ) : counts?.regularHUs !== undefined && counts?.verticalHUs !== undefined ? (
              <span
                className="d-inline-flex align-items-center gap-1"
                title={`Regular: ${counts.regularHUs} | Vertical Side: ${counts.verticalHUs}`}
              >
                <span>Regular: <strong style={{ color: '#334155' }}>{counts.regularHUs}</strong></span>
                <span style={{ opacity: 0.5 }}>•</span>
                <span>Vertical: <strong style={{ color: '#334155' }}>{counts.verticalHUs}</strong></span>
              </span>
            ) : (
              'registered'
            ),
            color: '#0f172a',
            accent: 'linear-gradient(90deg, #334155, #64748b)',
            iconBg: '#f1f5f9',
            iconColor: '#334155',
            icon: <Layers size={14} />,
          },
          {
            label: 'Empty',
            value: countsLoading ? '—' : counts?.emptyHUs ?? 0,
            sub: '0% loaded',
            color: '#16a34a',
            accent: 'linear-gradient(90deg, #16a34a, #4ade80)',
            iconBg: '#dcfce7',
            iconColor: '#16a34a',
            icon: <Box size={14} />,
          },
          {
            label: 'Partial',
            value: countsLoading ? '—' : counts?.partialHUs ?? 0,
            sub: 'partially filled',
            color: '#d97706',
            accent: 'linear-gradient(90deg, #d97706, #fbbf24)',
            iconBg: '#fef3c7',
            iconColor: '#d97706',
            icon: <PackageSearch size={14} />,
          },
          {
            label: 'Full',
            value: countsLoading ? '—' : counts?.fullHUs ?? 0,
            sub: '100% capacity',
            color: '#059669',
            accent: 'linear-gradient(90deg, #059669, #10b981)',
            iconBg: '#d1fae5',
            iconColor: '#059669',
            icon: <CheckCircle2 size={14} />,
          },
          {
            label: 'Date Range',
            value: startDate ? formatIndianDate(startDate) : 'All Time',
            sub: endDate ? `to ${formatIndianDate(endDate)}` : 'to Now',
            isDate: true,
            color: '#0f172a',
            accent: 'linear-gradient(90deg, #f59e0b, #fbbf24)',
            iconBg: '#fef3c7',
            iconColor: '#d97706',
            icon: <Calendar size={14} />,
          },
        ].map((card) => (
          <div key={card.label} className="hu-stat-card">
            <div className="hu-stat-accent-bar" style={{ background: card.accent }} />
            <div className="hu-stat-header">
              <div className="hu-stat-label" title={card.label}>
                {card.label}
              </div>
              <div
                className="hu-stat-icon"
                style={{ backgroundColor: card.iconBg, color: card.iconColor }}
              >
                {card.icon}
              </div>
            </div>
            <div className="hu-stat-body">
              <div
                className="hu-stat-value"
                style={{
                  color: card.color,
                  fontSize: card.isDate ? '16px' : '24px',
                  lineHeight: card.isDate ? '1.35' : '1.05',
                }}
                title={String(card.value)}
              >
                {card.value}
              </div>
              <div className="hu-stat-sub">{card.sub}</div>
            </div>
          </div>
        ))}
      </div>

      {/* Visual Analytics Row */}
      <div className="row mb-4 g-3">
        {/* Left Column: Part Scan Status */}
        <div className="col-lg-5 col-md-6 col-12">
          <div
            className="card shadow-sm p-3 h-100 d-flex flex-column justify-content-between"
            style={{ minHeight: '235px', backgroundColor: '#ffffff', borderRadius: '8px', border: '1.5px solid #d0d5dd', boxShadow: '0 1px 2px rgba(0,0,0,0.06), 0 3px 8px rgba(0,0,0,0.08), 0 0 0 1px rgba(0,0,0,0.03)' }}
          >
            {/* Header matching other cards */}
            <div className="d-flex justify-content-between align-items-center mb-1">
              <small className="text-muted fw-semibold" style={{ fontSize: '13px' }}>
                Part Scan Status
              </small>
              <div className="stat-icon-pill bg-emerald-light">
                <CheckCircle2 size={16} />
              </div>
            </div>

            {/* Middle: Centered Donut Chart with Center Number */}
            <div className="position-relative d-flex align-items-center justify-content-center my-auto" style={{ height: '115px' }}>
              <ResponsiveContainer width="100%" height="100%">
                <PieChart>
                  <Pie
                    data={totalScans === 0 ? NO_SCANS_PIE : pieData}
                    cx="50%"
                    cy="50%"
                    innerRadius={36}
                    outerRadius={52}
                    paddingAngle={totalScans > 0 ? 3 : 0}
                    dataKey="value"
                    isAnimationActive={false}
                  >
                    {(totalScans === 0 ? NO_SCANS_PIE : pieData).map((entry, index) => (
                      <Cell key={`cell-${index}`} fill={entry.color} />
                    ))}
                  </Pie>
                  {totalScans > 0 && <Tooltip />}
                </PieChart>
              </ResponsiveContainer>
              {/* Center text */}
              <div className="position-absolute text-center" style={{ pointerEvents: 'none' }}>
                <div className="fw-bold text-dark" style={{ fontSize: '18px', lineHeight: 1 }}>
                  {countsLoading ? '...' : totalScans}
                </div>
                <div className="text-muted" style={{ fontSize: '9px', textTransform: 'uppercase', letterSpacing: '0.5px' }}>
                  Scans
                </div>
              </div>
            </div>

            {/* Bottom Stat Row */}
            <div className="row bottom-stat pt-2">
              <div className="col-6 border-r text-center">
                <h4 className="text-dark mb-0" style={{ fontSize: '13px', fontWeight: 600 }}>
                  Valid Scans
                </h4>
                <h3 className="text-success fw-bold mb-0">
                  {countsLoading ? '...' : validScans}
                </h3>
              </div>

              <Link
                href="/app/invalid-scans"
                className="col-6 text-center text-decoration-none"
                title="Click to view detailed breakdown of all invalid scans"
                style={{ cursor: 'pointer' }}
              >
                <div className="d-inline-flex align-items-center gap-1 justify-content-center">
                  <h4 className="text-dark mb-0" style={{ fontSize: '13px', fontWeight: 600 }}>
                    Invalid Scans
                  </h4>
                  <ExternalLink size={12} className="text-danger opacity-75" />
                </div>
                <h3 className={`fw-bold mb-0 ${invalidScans > 0 ? 'text-danger' : 'text-muted'}`}>
                  {countsLoading ? '...' : invalidScans}
                </h3>
              </Link>
            </div>
          </div>
        </div>

        {/* Right Column: Picked Parts Map Card */}
        <div className="col-lg-7 col-md-6 col-12">
          <div className="card shadow-sm map-card p-3 h-100 d-flex flex-column justify-content-between" style={{ minHeight: '235px', borderRadius: '8px', border: '1.5px solid #d0d5dd', boxShadow: '0 1px 2px rgba(0,0,0,0.06), 0 3px 8px rgba(0,0,0,0.08), 0 0 0 1px rgba(0,0,0,0.03)' }}>
            {/* Header matching other cards */}
            <div className="d-flex justify-content-between align-items-center mb-1">
              <small className="text-muted fw-semibold" style={{ fontSize: '13px' }}>
                Picked Parts
              </small>
              <div className="stat-icon-pill bg-sky-light">
                <PackageMinus size={16} />
              </div>
            </div>

            {/* Middle: Big Blue Count over the Map */}
            <div className="text-center my-auto">
              <h4 className="text-dark mb-1" style={{ fontSize: '13px', fontWeight: 600 }}>
                Picked Parts
              </h4>
              <h3 className="text-primary fw-bold mb-0" style={{ fontSize: '36px', lineHeight: 1.1 }}>
                {countsLoading ? '...' : counts?.pickedPartsCount || 0}
              </h3>
            </div>

            {/* Bottom Stat Row */}
            <div className="row bottom-stat pt-2">
              <div
                className="col-6 border-r text-center"
                role="button"
                onClick={() => setPickStatusFilter((prev) => (prev === 'HOLD' ? 'ALL' : 'HOLD'))}
                title="Click to filter Serial Numbers table by HOLD status"
                style={{
                  cursor: 'pointer',
                  borderRadius: '6px',
                  backgroundColor: pickStatusFilter === 'HOLD' ? 'rgba(239, 68, 68, 0.08)' : 'transparent',
                }}
              >
                <h4 className="text-dark mb-0" style={{ fontSize: '13px', fontWeight: 600 }}>
                  Hold {pickStatusFilter === 'HOLD' && <span className="badge bg-danger ms-1" style={{ fontSize: '9px' }}>Filtered</span>}
                </h4>
                <h3 className="text-danger fw-bold mb-0">
                  {countsLoading ? '...' : counts?.holdPartsCount || 0}
                </h3>
                {!countsLoading && (counts?.holdPartsCount ?? 0) > 0 && (
                  <div className="text-muted mt-1" style={{ fontSize: '10.5px', fontWeight: 600 }}>
                    Excel: {counts?.holdExcelCount ?? 0}
                    {(counts?.holdMesCount ?? 0) > 0 ? ` · MES: ${counts?.holdMesCount}` : ''}
                    {(counts?.holdOtherCount ?? 0) > 0 ? ` · Other: ${counts?.holdOtherCount}` : ''}
                  </div>
                )}
              </div>

              <div
                className="col-6 text-center"
                role="button"
                onClick={() => setPickStatusFilter((prev) => (prev === 'AVAILABLE' ? 'ALL' : 'AVAILABLE'))}
                title="Click to filter Serial Numbers table by AVAILABLE status"
                style={{
                  cursor: 'pointer',
                  borderRadius: '6px',
                  backgroundColor: pickStatusFilter === 'AVAILABLE' ? 'rgba(22, 163, 74, 0.08)' : 'transparent',
                }}
              >
                <h4 className="text-dark mb-0" style={{ fontSize: '13px', fontWeight: 600 }}>
                  Available {pickStatusFilter === 'AVAILABLE' && <span className="badge bg-success ms-1" style={{ fontSize: '9px' }}>Filtered</span>}
                </h4>
                <h3 className="text-success fw-bold mb-0">
                  {countsLoading ? '...' : counts?.availablePartsCount || 0}
                </h3>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Hold Excel Compact Auto-Sync Status Strip */}
      <div
        className="d-flex align-items-center justify-content-between flex-wrap gap-2 mb-3 px-3 py-2 rounded-3 bg-white"
        style={{
          border: holdSync?.error ? '1.5px solid #fecaca' : '1.5px solid #d0d5dd',
          backgroundColor: holdSync?.error ? '#fff5f5' : '#ffffff',
          fontSize: '12px',
        }}
      >
        <div className="d-flex align-items-center gap-2 flex-wrap">
          {holdSync?.error ? (
            <AlertTriangle size={15} className="text-danger flex-shrink-0" />
          ) : (
            <FileSpreadsheet size={15} className="text-success flex-shrink-0" />
          )}
          <span className="fw-bold text-dark">Hold Serial Excel Sync:</span>
          {!holdSync?.error && (
            <span className="badge bg-success-subtle text-success border border-success-subtle fw-semibold">
              Auto-Sync Active
            </span>
          )}
          <span className="font-monospace text-muted" style={{ fontSize: '11.5px' }}>
            {holdSync?.fileName || '\\\\rjnfile01\\Mellanox\\Hold Serial No'}
          </span>
        </div>

        <div className="d-flex align-items-center gap-2 flex-wrap">
          {!holdSync?.error && (
            <span className="badge bg-danger-subtle text-danger border border-danger-subtle">
              {holdSync?.activeOnHoldInExcel ?? 0} On Hold in Excel · {holdSync?.matchedHoldInDb ?? 0} Held in Kardex
            </span>
          )}
          {!holdSync?.error && (holdSync?.matchedOffHoldInDb ?? 0) > 0 && (
            <span
              className="badge bg-success-subtle text-success border border-success-subtle"
              title="Active serial(s) matched in Excel with Column K Release / Off Hold, so Pick Status stays AVAILABLE"
            >
              {holdSync?.matchedOffHoldInDb} Released in Kardex
            </span>
          )}
          {holdSync?.lastSyncAt && (
            <span className="badge bg-light text-dark border">
              Synced: {formatIndianDateTime(holdSync.lastSyncAt)}
            </span>
          )}
          {holdSync?.error && (
            <span className="text-danger fw-semibold">{holdSync.error}</span>
          )}
        </div>
      </div>

      {/* Serial Numbers Data Table Card */}
      <div className="card table-card">
        <div className="d-flex justify-content-between align-items-center mb-3 flex-wrap gap-2">
          <div className="d-flex align-items-center gap-2 flex-wrap">
            <h5 className="fw-bold mb-0">Serial Numbers</h5>
            {pickStatusFilter !== 'ALL' && (
              <span className="badge bg-danger-subtle text-danger border border-danger-subtle d-inline-flex align-items-center gap-1" style={{ fontSize: '11.5px', fontWeight: 700 }}>
                <span>Status: {pickStatusFilter}</span>
                <button
                  type="button"
                  onClick={() => setPickStatusFilter('ALL')}
                  className="btn btn-link p-0 text-danger ms-1"
                  style={{ lineHeight: 1 }}
                  title="Clear status filter"
                >
                  <X size={12} />
                </button>
              </span>
            )}
            {debouncedSearch && (
              <span className="badge bg-light text-secondary border d-inline-flex align-items-center gap-1.5" style={{ fontSize: '11.5px', fontWeight: 600 }}>
                <span>Searching: &ldquo;{debouncedSearch}&rdquo;</span>
                <span className="text-primary fw-bold">({totalItems})</span>
                <button
                  type="button"
                  onClick={handleClearSearch}
                  className="btn btn-link p-0 text-muted ms-1"
                  style={{ lineHeight: 1 }}
                  title="Clear search filter"
                >
                  <X size={12} />
                </button>
              </span>
            )}
          </div>

          <div className="d-flex align-items-center gap-2 flex-wrap" style={{ width: 'auto' }}>
            <select
              className="form-select form-select-sm"
              value={pickStatusFilter}
              onChange={(e) => setPickStatusFilter(e.target.value as 'ALL' | 'AVAILABLE' | 'HOLD' | 'PICKED')}
              style={{ width: '140px', fontSize: '12.5px', fontWeight: 600 }}
              title="Filter by Pick Status"
            >
              <option value="ALL">All Statuses</option>
              <option value="HOLD">HOLD Only</option>
              <option value="AVAILABLE">Available Only</option>
              <option value="PICKED">Picked Only</option>
            </select>
            <div className="position-relative" style={{ width: '300px', maxWidth: '100%' }}>
              <Search
                size={14}
                className="position-absolute text-muted"
                style={{ left: '10px', top: '50%', transform: 'translateY(-50%)', pointerEvents: 'none' }}
              />
              <input
                ref={searchInputRef}
                type="text"
                className="form-control form-control-sm"
                placeholder="Search serial, model, reason, rev, batch, bin..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                onKeyDown={handleSearchKeyDown}
                style={{ paddingLeft: '32px', paddingRight: search ? '30px' : '10px' }}
              />
              {tableLoading && (
                <Loader2
                  size={13}
                  className="position-absolute text-primary spin-animation"
                  style={{ right: search ? '28px' : '10px', top: '50%', transform: 'translateY(-50%)', pointerEvents: 'none' }}
                />
              )}
              {search && (
                <button
                  type="button"
                  onClick={handleClearSearch}
                  className="btn btn-link p-0 text-muted position-absolute"
                  style={{ right: '8px', top: '50%', transform: 'translateY(-50%)' }}
                  title="Clear search"
                >
                  <X size={14} />
                </button>
              )}
            </div>
          </div>
        </div>

        {/* Table */}
        <div className="table-responsive">
          <DashboardRowsTable
            puts={puts}
            tableLoading={tableLoading}
            debouncedSearch={debouncedSearch}
            copiedSerial={copiedSerial}
            copiedModel={copiedModel}
            onCopySerial={handleCopySerial}
            onCopyModel={handleCopyModel}
            onClearSearch={handleClearSearch}
          />
        </div>

        {/* Pagination */}
        <div className="mt-3">
          <Pagination
            currentPage={page}
            totalPages={totalPages}
            onPageChange={(p) => {
              setPage(p);
              fetchPuts(p, pageSize);
            }}
            totalItems={totalItems}
            pageSize={pageSize}
            onPageSizeChange={(newSize) => {
              setPageSize(newSize);
              setPage(1);
            }}
            pageSizeOptions={[20, 50, 100, 200]}
          />
        </div>
      </div>

      {/* Modals (lazy-loaded & mounted only when opened) */}
      {isHUPutModalOpen && (
        <HUPutModal
          isOpen={isHUPutModalOpen}
          onClose={() => setIsHUPutModalOpen(false)}
          onSuccess={() => {
            fetchCounts();
            fetchPuts(1);
          }}
        />
      )}

      {isDumpExcelModalOpen && (
        <DumpHULocationsModal
          isOpen={isDumpExcelModalOpen}
          onClose={() => setIsDumpExcelModalOpen(false)}
          onSuccess={() => {
            fetchCounts();
            fetchPuts(1);
          }}
        />
      )}

      {isPutModalOpen && (
        <ScanModal
          isOpen={isPutModalOpen}
          onClose={() => setIsPutModalOpen(false)}
          onSuccess={() => {
            fetchCounts();
            fetchPuts(1);
          }}
        />
      )}

      {isPickModalOpen && (
        <ScanAndStoreModal
          isOpen={isPickModalOpen}
          onClose={() => setIsPickModalOpen(false)}
          onSuccess={() => {
            fetchCounts();
            fetchPuts(1);
          }}
        />
      )}

      {isPartLogModalOpen && (
        <PartScanLogsModal
          isOpen={isPartLogModalOpen}
          onClose={() => setIsPartLogModalOpen(false)}
          serialNumber={partLogSerial}
        />
      )}
    </div>
  );
}
