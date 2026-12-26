'use client';

import React, { useState, useEffect, useCallback } from 'react';
import Link from 'next/link';
import { apiPost } from '@/lib/api';
import { copyToClipboard } from '@/lib/clipboard';
import { formatIndianDateTime } from '@/lib/date';
import { Modal } from '@/components/shared/Modal';
import { Pagination } from '@/components/shared/Pagination';
import { Loader } from '@/components/shared/Loader';
import { EmptyState } from '@/components/shared/EmptyState';
import {
  HourlyDrilldownResponse,
  HourlyProcessType,
  HourlyTransactionItem,
  KanbanEventType,
} from '@/types/report';
import {
  Copy,
  Check,
  ExternalLink,
  Box,
  Clock,
  User,
  Layers,
} from 'lucide-react';

export interface DrilldownTarget {
  bucketKey: string | null;
  slotLabel: string;
  bucketDate: string | null;
  exactModel: string | null;
  exactEventType: HourlyProcessType;
}

interface HourlySerialDrilldownModalProps {
  isOpen: boolean;
  onClose: () => void;
  target: DrilldownTarget | null;
  baseFilters: Record<string, unknown>;
}

function renderEventBadge(eventType: KanbanEventType) {
  if (eventType === 'KANBAN-RTN') {
    return (
      <span
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: '4px',
          backgroundColor: '#faf5ff',
          color: '#7e22ce',
          border: '1px solid #d8b4fe',
          borderRadius: '999px',
          fontWeight: 700,
          fontSize: '11px',
          padding: '2px 8px',
        }}
      >
        <span style={{ width: 6, height: 6, borderRadius: '50%', background: '#9333ea' }} />
        KANBAN-RTN
      </span>
    );
  }
  if (eventType === 'KANBAN-OUT') {
    return (
      <span
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: '4px',
          backgroundColor: '#fff7ed',
          color: '#c2410c',
          border: '1px solid #fed7aa',
          borderRadius: '999px',
          fontWeight: 700,
          fontSize: '11px',
          padding: '2px 8px',
        }}
      >
        <span style={{ width: 6, height: 6, borderRadius: '50%', background: '#ea580c' }} />
        KANBAN-OUT
      </span>
    );
  }
  return (
    <span
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: '4px',
        backgroundColor: '#eff6ff',
        color: '#1d4ed8',
        border: '1px solid #bfdbfe',
        borderRadius: '999px',
        fontWeight: 700,
        fontSize: '11px',
        padding: '2px 8px',
      }}
    >
      <span style={{ width: 6, height: 6, borderRadius: '50%', background: '#2563eb' }} />
      KANBAN-IN
    </span>
  );
}

export const HourlySerialDrilldownModal: React.FC<HourlySerialDrilldownModalProps> = ({
  isOpen,
  onClose,
  target,
  baseFilters,
}) => {
  const [activeEventType, setActiveEventType] = useState<HourlyProcessType>('ALL');
  const [items, setItems] = useState<HourlyTransactionItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [totalItems, setTotalItems] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  const [copiedSerial, setCopiedSerial] = useState<string | null>(null);

  useEffect(() => {
    if (isOpen && target) {
      setActiveEventType(target.exactEventType || 'ALL');
      setPage(1);
    }
  }, [isOpen, target]);

  const fetchDrilldown = useCallback(async () => {
    if (!isOpen || !target) return;
    try {
      setLoading(true);
      setError(null);
      const res = await apiPost<HourlyDrilldownResponse>('/report/hourly/drilldown', {
        ...baseFilters,
        bucketKey: target.bucketKey,
        exactModel: target.exactModel,
        exactEventType: activeEventType,
        page,
        size: pageSize,
      });
      setItems(res.data || []);
      setTotalItems(res.totalItems || 0);
      setTotalPages(Math.max(1, res.totalPages || 1));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load serial movements.');
      setItems([]);
      setTotalItems(0);
    } finally {
      setLoading(false);
    }
  }, [isOpen, target, baseFilters, activeEventType, page, pageSize]);

  useEffect(() => {
    fetchDrilldown();
  }, [fetchDrilldown]);

  const handleCopy = (sn: string) => {
    copyToClipboard(sn);
    setCopiedSerial(sn);
    setTimeout(() => setCopiedSerial(null), 1500);
  };

  if (!target) return null;

  const titleNode = (
    <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
        <Clock size={18} color="#2563eb" />
        <span>
          {target.bucketDate ? `${target.bucketDate} · ` : ''}
          {target.slotLabel}
        </span>
      </span>
      <span
        style={{
          fontSize: '0.75rem',
          fontWeight: 700,
          background: '#eff6ff',
          color: '#1d4ed8',
          border: '1px solid #bfdbfe',
          padding: '2px 9px',
          borderRadius: '999px',
          display: 'inline-flex',
          alignItems: 'center',
          gap: '4px',
        }}
      >
        <Layers size={12} />
        {target.exactModel || 'All Materials'}
      </span>
      <span style={{ fontSize: '0.78rem', fontWeight: 600, color: '#64748b' }}>
        ({totalItems.toLocaleString()} events)
      </span>
    </div>
  );

  return (
    <Modal isOpen={isOpen} onClose={onClose} title={titleNode} maxWidth="1040px">
      <div style={{ display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
        {/* Process switcher */}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.5rem' }}>
          <div
            style={{
              display: 'inline-flex',
              background: '#f1f5f9',
              border: '1px solid #e2e8f0',
              borderRadius: '8px',
              padding: '3px',
              gap: '3px',
            }}
          >
            {(['ALL', 'KANBAN-IN', 'KANBAN-OUT', 'KANBAN-RTN'] as HourlyProcessType[]).map((evt) => {
              const isActive = activeEventType === evt;
              return (
                <button
                  key={evt}
                  type="button"
                  onClick={() => {
                    setActiveEventType(evt);
                    setPage(1);
                  }}
                  style={{
                    border: 'none',
                    background: isActive ? '#2563eb' : 'transparent',
                    color: isActive ? '#ffffff' : '#475569',
                    fontWeight: 700,
                    fontSize: '0.75rem',
                    padding: '5px 11px',
                    borderRadius: '6px',
                    cursor: 'pointer',
                  }}
                >
                  {evt === 'ALL' ? 'All Events' : evt}
                </button>
              );
            })}
          </div>
          <span style={{ fontSize: '0.78rem', color: '#64748b', fontWeight: 600 }}>
            Showing {items.length} of {totalItems} serial movement(s)
          </span>
        </div>

        {loading ? (
          <div style={{ padding: '2rem 0' }}>
            <Loader message="Loading serial movements..." />
          </div>
        ) : error ? (
          <EmptyState title="Unable to load serial details" description={error} />
        ) : items.length === 0 ? (
          <EmptyState
            title="No serial events found"
            description="No Kanban events matched this hour and filter selection."
          />
        ) : (
          <div style={{ overflowX: 'auto', border: '1px solid #e2e8f0', borderRadius: '8px' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '12.5px' }}>
              <thead>
                <tr style={{ background: '#f8fafc', borderBottom: '1.5px solid #e2e8f0', textAlign: 'left' }}>
                  <th style={{ padding: '9px 10px', color: '#475569', fontWeight: 700 }}>#</th>
                  <th style={{ padding: '9px 10px', color: '#475569', fontWeight: 700 }}>Serial Number</th>
                  <th style={{ padding: '9px 10px', color: '#475569', fontWeight: 700 }}>Material</th>
                  <th style={{ padding: '9px 10px', color: '#475569', fontWeight: 700 }}>Process</th>
                  <th style={{ padding: '9px 10px', color: '#475569', fontWeight: 700 }}>Event Time</th>
                  <th style={{ padding: '9px 10px', color: '#475569', fontWeight: 700 }}>Bin / Slot</th>
                  <th style={{ padding: '9px 10px', color: '#475569', fontWeight: 700 }}>Operator</th>
                  <th style={{ padding: '9px 10px', color: '#475569', fontWeight: 700 }}>Metadata</th>
                  <th style={{ padding: '9px 10px', color: '#475569', fontWeight: 700, textAlign: 'center' }}>Audit</th>
                </tr>
              </thead>
              <tbody>
                {items.map((row, idx) => (
                  <tr key={row.id} style={{ borderBottom: '1px solid #f1f5f9' }}>
                    <td style={{ padding: '8px 10px', color: '#64748b', fontWeight: 600 }}>
                      {(page - 1) * pageSize + idx + 1}
                    </td>
                    <td style={{ padding: '8px 10px', whiteSpace: 'nowrap' }}>
                      <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                        <Link
                          href={`/app/logs/${encodeURIComponent(row.serial_number)}`}
                          style={{
                            fontFamily: 'SFMono-Regular, Menlo, Monaco, Consolas, monospace',
                            fontWeight: 700,
                            color: '#2563eb',
                            textDecoration: 'none',
                          }}
                        >
                          {row.serial_number}
                        </Link>
                        <button
                          type="button"
                          onClick={() => handleCopy(row.serial_number)}
                          style={{
                            border: 'none',
                            background: 'transparent',
                            padding: 2,
                            cursor: 'pointer',
                            color: '#64748b',
                          }}
                          title="Copy serial number"
                        >
                          {copiedSerial === row.serial_number ? (
                            <Check size={13} color="#059669" />
                          ) : (
                            <Copy size={13} />
                          )}
                        </button>
                      </div>
                    </td>
                    <td style={{ padding: '8px 10px', fontWeight: 700, color: '#0f172a', whiteSpace: 'nowrap' }}>
                      {row.model_number}
                    </td>
                    <td style={{ padding: '8px 10px', whiteSpace: 'nowrap' }}>
                      {renderEventBadge(row.event_type)}
                    </td>
                    <td style={{ padding: '8px 10px', whiteSpace: 'nowrap', color: '#334155', fontWeight: 600 }}>
                      {formatIndianDateTime(row.event_at)}
                    </td>
                    <td style={{ padding: '8px 10px', whiteSpace: 'nowrap' }}>
                      {row.hu_id ? (
                        <div style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                          <Link
                            href={`/app/bins/${encodeURIComponent(row.hu_id)}`}
                            style={{
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '3px',
                              background: '#0f172a',
                              color: '#38bdf8',
                              padding: '2px 6px',
                              borderRadius: '4px',
                              fontSize: '11px',
                              fontWeight: 700,
                              textDecoration: 'none',
                            }}
                          >
                            <Box size={11} />
                            {row.hu_id}
                          </Link>
                          {row.compartment_number != null && (
                            <span
                              style={{
                                background: '#ecfdf5',
                                color: '#047857',
                                border: '1px solid #a7f3d0',
                                padding: '1px 5px',
                                borderRadius: '4px',
                                fontSize: '11px',
                                fontWeight: 700,
                              }}
                            >
                              #{String(row.compartment_number).padStart(2, '0')}
                            </span>
                          )}
                        </div>
                      ) : (
                        <span style={{ color: '#94a3b8', fontStyle: 'italic' }}>—</span>
                      )}
                    </td>
                    <td style={{ padding: '8px 10px', whiteSpace: 'nowrap' }}>
                      <span
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '4px',
                          background: '#f1f5f9',
                          color: '#334155',
                          border: '1px solid #cbd5e1',
                          padding: '2px 7px',
                          borderRadius: '4px',
                          fontSize: '11px',
                          fontWeight: 600,
                        }}
                      >
                        <User size={11} />
                        {row.operator_id || 'SYSTEM'}
                      </span>
                    </td>
                    <td style={{ padding: '8px 10px', color: '#475569', fontSize: '11.5px', whiteSpace: 'nowrap' }}>
                      {[row.family_text, row.revision, row.batch_id].filter(Boolean).join(' · ') || '—'}
                    </td>
                    <td style={{ padding: '8px 10px', textAlign: 'center' }}>
                      <Link
                        href={`/app/logs/${encodeURIComponent(row.serial_number)}`}
                        title="Open full serial audit"
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          width: 24,
                          height: 24,
                          borderRadius: '5px',
                          border: '1px solid #dbeafe',
                          color: '#2563eb',
                        }}
                      >
                        <ExternalLink size={13} />
                      </Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        <Pagination
          currentPage={page}
          totalPages={totalPages}
          totalItems={totalItems}
          pageSize={pageSize}
          onPageChange={setPage}
          onPageSizeChange={(next) => {
            setPageSize(next);
            setPage(1);
          }}
          pageSizeOptions={[25, 50, 100, 200]}
        />
      </div>
    </Modal>
  );
};
