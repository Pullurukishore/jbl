'use client';

import React, { useState } from 'react';
import { Modal } from '@/components/shared/Modal';
import { apiPut } from '@/lib/api';
import { BinType } from '@/types/hu';
import { validateBinCountLimitInput } from '@/lib/binTypes';
import {
  Layers,
  Package,
  Search,
  X,
  Hash,
  Check,
  AlertCircle,
  Loader2,
} from 'lucide-react';

interface ManageBinTypesModalProps {
  isOpen: boolean;
  onClose: () => void;
  binTypes: BinType[];
  onRefresh: () => void;
}

export const ManageBinTypesModal: React.FC<ManageBinTypesModalProps> = ({
  isOpen,
  onClose,
  binTypes,
  onRefresh,
}) => {
  const [search, setSearch] = useState('');
  const [editingLimitId, setEditingLimitId] = useState<number | null>(null);
  const [limitInput, setLimitInput] = useState('');
  const [savingLimit, setSavingLimit] = useState(false);
  const [limitError, setLimitError] = useState('');

  const filtered = binTypes.filter((bt) => {
    const q = search.trim().toLowerCase();
    if (!q) return true;
    return (
      bt.name.toLowerCase().includes(q) ||
      bt.bin_name.toLowerCase().includes(q) ||
      (bt.description && bt.description.toLowerCase().includes(q))
    );
  });

  const handleStartEditLimit = (bt: BinType) => {
    setEditingLimitId(bt.id);
    setLimitInput(
      bt.max_bin_count !== null && bt.max_bin_count !== undefined
        ? String(bt.max_bin_count)
        : ''
    );
    setLimitError('');
  };

  const handleCancelEditLimit = () => {
    setEditingLimitId(null);
    setLimitInput('');
    setLimitError('');
  };

  const saveBinTypeLimit = async (bt: BinType, rawLimit: string | null) => {
    const validated = validateBinCountLimitInput(rawLimit, bt.registered_count ?? 0, bt.name);
    if (!validated.ok) {
      setLimitError(validated.error);
      return;
    }

    try {
      setSavingLimit(true);
      setLimitError('');
      await apiPut(`/hu/bin-types/${bt.id}/limit`, { max_bin_count: validated.value });
      setEditingLimitId(null);
      setLimitInput('');
      onRefresh();
    } catch (err: unknown) {
      setLimitError(err instanceof Error ? err.message : 'Failed to update bin limit.');
    } finally {
      setSavingLimit(false);
    }
  };

  return (
    <>
      <Modal
        isOpen={isOpen}
        onClose={onClose}
        title={
          <div className="d-flex align-items-center gap-3">
            <div
              style={{
                width: '38px',
                height: '38px',
                borderRadius: '10px',
                background: 'linear-gradient(135deg, #0284c7 0%, #2563eb 100%)',
                color: '#ffffff',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                boxShadow: '0 3px 8px rgba(37, 99, 235, 0.25)',
                flexShrink: 0,
              }}
            >
              <Layers size={19} />
            </div>
            <div>
              <div style={{ fontSize: '16.5px', fontWeight: 800, color: '#0f172a', letterSpacing: '-0.2px' }}>
                Bin Specifications & Types
              </div>
              <div style={{ fontSize: '12px', color: '#64748b', marginTop: '1px' }}>
                Configure physical tray profiles, compartment counts, and Kardex PPS codes
              </div>
            </div>
          </div>
        }
        maxWidth="720px"
        footer={
          <div className="d-flex justify-content-between align-items-center w-100">
            <span style={{ fontSize: '12.5px', color: '#64748b', fontWeight: 600 }}>
              {binTypes.length} {binTypes.length === 1 ? 'type' : 'types'} configured
            </span>
            <button type="button" className="btn-cancel" onClick={onClose}>
              Close
            </button>
          </div>
        }
      >
        <div className="manage-bintypes-content">
          <style jsx>{`
            .manage-bintypes-content {
              display: flex;
              flex-direction: column;
              gap: 1.15rem;
              padding: 4px 0;
            }

            .toolbar-row {
              display: flex;
              align-items: center;
              justify-content: space-between;
              gap: 12px;
              flex-wrap: wrap;
            }

            .search-box {
              position: relative;
              flex: 1;
              min-width: 200px;
            }

            .search-input {
              width: 100%;
              padding: 7px 32px 7px 32px;
              font-size: 13px;
              border-radius: 8px;
              border: 1.5px solid #e2e8f0;
              background: #f8fafc;
              outline: none;
              transition: all 0.15s ease;
            }

            .search-input:focus {
              background: #ffffff;
              border-color: #2563eb;
              box-shadow: 0 0 0 3px rgba(37, 99, 235, 0.12);
            }

            .search-icon {
              position: absolute;
              left: 10px;
              top: 50%;
              transform: translateY(-50%);
              color: #94a3b8;
              pointer-events: none;
            }

            .search-clear {
              position: absolute;
              right: 8px;
              top: 50%;
              transform: translateY(-50%);
              background: transparent;
              border: none;
              color: #94a3b8;
              cursor: pointer;
            }

            .types-list {
              display: flex;
              flex-direction: column;
              gap: 9px;
              max-height: 420px;
              overflow-y: auto;
              padding-right: 4px;
            }

            .type-item-card {
              background: #ffffff;
              border: 1.5px solid #e2e8f0;
              border-radius: 10px;
              padding: 12px 14px;
              display: flex;
              align-items: center;
              justify-content: space-between;
              gap: 12px;
              transition: all 0.15s ease;
            }

            .type-item-card:hover {
              border-color: #cbd5e1;
              box-shadow: 0 2px 8px rgba(0, 0, 0, 0.04);
            }

            .type-main-info {
              display: flex;
              flex-direction: column;
              gap: 4px;
              min-width: 0;
            }

            .type-header-row {
              display: flex;
              align-items: center;
              gap: 8px;
              flex-wrap: wrap;
            }

            .type-name-text {
              font-size: 13.5px;
              font-weight: 700;
              color: #0f172a;
            }

            .type-pps-badge {
              background: #eff6ff;
              border: 1px solid #bfdbfe;
              color: #1d4ed8;
              font-size: 11px;
              font-weight: 700;
              padding: 2px 7px;
              border-radius: 5px;
              font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
            }

            .type-meta-row {
              display: flex;
              align-items: center;
              gap: 8px;
              font-size: 12px;
              color: #64748b;
              flex-wrap: wrap;
            }

            .type-slots-badge {
              background: #f1f5f9;
              border: 1px solid #e2e8f0;
              color: #334155;
              font-size: 11px;
              font-weight: 700;
              padding: 1px 7px;
              border-radius: 5px;
            }

            .type-usage-badge {
              font-size: 11px;
              font-weight: 700;
              padding: 1px 7px;
              border-radius: 5px;
              border: 1px solid #e2e8f0;
              background: #f8fafc;
              color: #475569;
            }

            .type-usage-badge.limited {
              background: #eff6ff;
              border-color: #bfdbfe;
              color: #1d4ed8;
            }

            .type-usage-badge.full {
              background: #fef2f2;
              border-color: #fecaca;
              color: #dc2626;
            }

            .btn-limit-trigger {
              background: #ffffff;
              border: 1px solid #cbd5e1;
              color: #1e293b;
              padding: 6px 11px;
              border-radius: 7px;
              font-size: 12px;
              font-weight: 700;
              display: inline-flex;
              align-items: center;
              gap: 5px;
              cursor: pointer;
              flex-shrink: 0;
              transition: all 0.15s ease;
            }

            .btn-limit-trigger:hover {
              background: #eff6ff;
              border-color: #93c5fd;
              color: #1d4ed8;
            }

            .limit-inline-editor {
              display: flex;
              align-items: center;
              gap: 6px;
              flex-wrap: wrap;
              flex-shrink: 0;
            }

            .limit-number-input {
              width: 92px;
              padding: 5px 8px;
              border-radius: 7px;
              border: 1.5px solid #cbd5e1;
              font-size: 12.5px;
              font-weight: 700;
              color: #0f172a;
              outline: none;
            }

            .limit-number-input:focus {
              border-color: #2563eb;
              box-shadow: 0 0 0 2px rgba(37, 99, 235, 0.15);
            }

            .btn-limit-save {
              background: #2563eb;
              border: none;
              color: #ffffff;
              padding: 6px 10px;
              border-radius: 7px;
              font-size: 12px;
              font-weight: 700;
              display: inline-flex;
              align-items: center;
              gap: 4px;
              cursor: pointer;
            }

            .btn-limit-save:disabled {
              opacity: 0.6;
              cursor: not-allowed;
            }

            .btn-limit-secondary {
              background: #f8fafc;
              border: 1px solid #cbd5e1;
              color: #475569;
              padding: 6px 9px;
              border-radius: 7px;
              font-size: 12px;
              font-weight: 600;
              cursor: pointer;
            }

            .btn-limit-secondary:hover:not(:disabled) {
              background: #e2e8f0;
              color: #0f172a;
            }

            .feedback-banner {
              display: flex;
              align-items: center;
              gap: 8px;
              padding: 9px 12px;
              border-radius: 8px;
              font-size: 12px;
              font-weight: 600;
            }

            .feedback-banner.error {
              background: #fef2f2;
              border: 1px solid #fecaca;
              color: #b91c1c;
            }

            .empty-state-box {
              padding: 2.5rem 1rem;
              text-align: center;
              background: #f8fafc;
              border: 1px dashed #cbd5e1;
              border-radius: 10px;
              color: #64748b;
              display: flex;
              flex-direction: column;
              align-items: center;
              gap: 8px;
            }
          `}</style>

          <div className="toolbar-row">
            <div className="search-box">
              <Search size={14} className="search-icon" />
              <input
                type="text"
                className="search-input"
                placeholder="Search specifications by name or PPS code..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
              {search && (
                <button
                  className="search-clear"
                  onClick={() => setSearch('')}
                  title="Clear search"
                >
                  <X size={14} />
                </button>
              )}
            </div>
          </div>

          {limitError && (
            <div className="feedback-banner error">
              <AlertCircle size={15} className="flex-shrink-0" />
              <span>{limitError}</span>
            </div>
          )}

          <div className="types-list">
            {filtered.length === 0 ? (
              <div className="empty-state-box">
                <Package size={28} className="text-muted" />
                <span style={{ fontSize: '13.5px', fontWeight: 600 }}>
                  {search ? 'No bin specifications match your search.' : 'No bin specifications found.'}
                </span>
              </div>
            ) : (
              filtered.map((bt) => {
                const used = bt.registered_count ?? 0;
                const hasLimit = bt.max_bin_count !== null && bt.max_bin_count !== undefined;
                const isFull = hasLimit && used >= (bt.max_bin_count as number);
                const isEditingThis = editingLimitId === bt.id;

                return (
                <div key={bt.id} className="type-item-card">
                  <div className="type-main-info">
                    <div className="type-header-row">
                      <span className="type-name-text">{bt.name}</span>
                      <span className="type-pps-badge">PPS: {bt.bin_name}</span>
                      <span className="type-slots-badge">{bt.compartment_count} Slots</span>
                      <span
                        className={`type-usage-badge ${isFull ? 'full' : hasLimit ? 'limited' : ''}`}
                      >
                        {hasLimit
                          ? `${used} / ${bt.max_bin_count} Bins${isFull ? ' • Limit Reached' : ''}`
                          : `${used} Bins • Unlimited`}
                      </span>
                    </div>
                    {bt.description && (
                      <div className="type-meta-row">
                        <span>{bt.description}</span>
                      </div>
                    )}
                  </div>

                  {isEditingThis ? (
                    <div className="limit-inline-editor">
                      <input
                        type="number"
                        min={1}
                        step={1}
                        className="limit-number-input"
                        placeholder="Limit"
                        value={limitInput}
                        onChange={(e) => {
                          setLimitInput(e.target.value);
                          setLimitError('');
                        }}
                        disabled={savingLimit}
                        aria-label={`Max bin count limit for ${bt.name}`}
                      />
                      <button
                        type="button"
                        className="btn-limit-save"
                        onClick={() => saveBinTypeLimit(bt, limitInput)}
                        disabled={savingLimit}
                        title="Save bin count limit"
                      >
                        {savingLimit ? <Loader2 size={13} className="spin-inline" /> : <Check size={13} />}
                        <span>Save</span>
                      </button>
                      <button
                        type="button"
                        className="btn-limit-secondary"
                        onClick={() => saveBinTypeLimit(bt, null)}
                        disabled={savingLimit}
                        title="Remove limit (set Unlimited)"
                      >
                        Unlimited
                      </button>
                      <button
                        type="button"
                        className="btn-limit-secondary"
                        onClick={handleCancelEditLimit}
                        disabled={savingLimit}
                      >
                        Cancel
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      className="btn-limit-trigger"
                      onClick={() => handleStartEditLimit(bt)}
                      title={`Set bin creation count limit for ${bt.name}`}
                    >
                      <Hash size={13} />
                      <span>{hasLimit ? `Limit: ${bt.max_bin_count}` : 'Set Limit'}</span>
                    </button>
                  )}
                </div>
                );
              })
            )}
          </div>
        </div>
      </Modal>
    </>
  );
};
