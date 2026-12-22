'use client';

import React, { useState, useRef, useEffect, useMemo } from 'react';
import { Box, ChevronDown, X, Check, Layers, PackageX } from 'lucide-react';
import { BinFilterOption } from '@/types/report';

export type BinMatchMode = 'partial' | 'exact';

interface BinFilterComboboxProps {
  bins: BinFilterOption[];
  unassignedTotalCount: number;
  unassignedActiveCount: number;
  value: string;
  matchMode: BinMatchMode;
  onChange: (value: string, mode: BinMatchMode, immediate?: boolean) => void;
  loading?: boolean;
}

const STORAGE_BADGE: Record<
  BinFilterOption['storage_status'],
  { label: string; bg: string; color: string; border: string }
> = {
  IN_KARDEX: {
    label: 'IN KARDEX',
    bg: '#ecfdf5',
    color: '#047857',
    border: '#a7f3d0',
  },
  OUTSIDE_KARDEX: {
    label: 'OUTSIDE',
    bg: '#fffbeb',
    color: '#b45309',
    border: '#fde68a',
  },
  DRAFT: {
    label: 'DRAFT',
    bg: '#f1f5f9',
    color: '#475569',
    border: '#cbd5e1',
  },
};

export const BinFilterCombobox: React.FC<BinFilterComboboxProps> = ({
  bins,
  unassignedTotalCount,
  unassignedActiveCount,
  value,
  matchMode,
  onChange,
  loading = false,
}) => {
  const [isOpen, setIsOpen] = useState(false);
  const [highlightedIdx, setHighlightedIdx] = useState<number>(0);
  const containerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const isUnassignedSelected = value === '__UNASSIGNED__';
  const displayValue = isUnassignedSelected ? 'Unassigned (No Bin)' : value;

  // Close dropdown on outside click
  useEffect(() => {
    const handleOutside = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setIsOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutside);
    return () => document.removeEventListener('mousedown', handleOutside);
  }, []);

  // Build filtered option list
  const filteredBins = useMemo(() => {
    const sorted = [...bins].sort((a, b) =>
      a.hu_id.localeCompare(b.hu_id, undefined, { numeric: true, sensitivity: 'base' })
    );

    if (!value || isUnassignedSelected) return sorted;

    // If user typed BIN-00001#05, match against BIN part in dropdown
    const rawTerm = value.trim();
    const slotMatch = rawTerm.match(/^(.*?)(?:\s*[#:]\s*\d+)$/);
    const searchPart = (slotMatch ? slotMatch[1].trim() : rawTerm).toLowerCase();

    if (!searchPart) return sorted;

    return sorted.filter((b) => {
      if (b.hu_id.toLowerCase().includes(searchPart)) return true;
      if (b.storage_status.toLowerCase().includes(searchPart)) return true;
      if (b.bin_name && b.bin_name.toLowerCase().includes(searchPart)) return true;
      if (b.bin_type_name && b.bin_type_name.toLowerCase().includes(searchPart)) return true;
      return false;
    });
  }, [bins, value, isUnassignedSelected]);

  // Flat list of selectable actions for keyboard navigation:
  // index 0: All Bins
  // index 1: Unassigned (No Bin)
  // index 2+: filteredBins
  const totalSelectableCount = 2 + filteredBins.length;
  const safeHighlightedIdx = highlightedIdx < totalSelectableCount ? highlightedIdx : 0;

  // Scroll highlighted item into view
  useEffect(() => {
    if (!isOpen || !listRef.current) return;
    const activeEl = listRef.current.querySelector(`[data-option-idx="${safeHighlightedIdx}"]`) as HTMLElement | null;
    if (activeEl) {
      activeEl.scrollIntoView({ block: 'nearest' });
    }
  }, [safeHighlightedIdx, isOpen]);

  const selectAllBins = () => {
    onChange('', 'partial', true);
    setIsOpen(false);
  };

  const selectUnassigned = () => {
    onChange('__UNASSIGNED__', 'exact', true);
    setIsOpen(false);
  };

  const selectBin = (huId: string) => {
    onChange(huId, 'exact', true);
    setIsOpen(false);
  };

  const handleInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const next = e.target.value;
    onChange(next, 'partial', false);
    if (!isOpen) setIsOpen(true);
    setHighlightedIdx(0);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (!isOpen) {
        setIsOpen(true);
        setHighlightedIdx(0);
      } else {
        setHighlightedIdx((safeHighlightedIdx + 1) % totalSelectableCount);
      }
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (!isOpen) {
        setIsOpen(true);
        setHighlightedIdx(Math.max(0, totalSelectableCount - 1));
      } else {
        setHighlightedIdx((safeHighlightedIdx - 1 + totalSelectableCount) % totalSelectableCount);
      }
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (isOpen) {
        if (safeHighlightedIdx === 0 && !value.trim()) {
          selectAllBins();
        } else if (safeHighlightedIdx === 1) {
          selectUnassigned();
        } else if (safeHighlightedIdx >= 2 && filteredBins[safeHighlightedIdx - 2]) {
          selectBin(filteredBins[safeHighlightedIdx - 2].hu_id);
        } else {
          // User typed partial query like BIN-001 or BIN-00001#05 -> apply immediately
          onChange(value, matchMode, true);
          setIsOpen(false);
        }
      } else {
        onChange(value, matchMode, true);
      }
    } else if (e.key === 'Escape') {
      setIsOpen(false);
      inputRef.current?.blur();
    }
  };

  const selectedBinMeta = useMemo(() => {
    if (!value || isUnassignedSelected || matchMode !== 'exact') return null;
    return bins.find((b) => b.hu_id.toUpperCase() === value.trim().toUpperCase()) || null;
  }, [bins, value, isUnassignedSelected, matchMode]);

  return (
    <div ref={containerRef} className="bin-combo-wrapper">
      <style jsx>{`
        .bin-combo-wrapper {
          position: relative;
          width: 100%;
        }

        .bin-input-box {
          display: flex;
          align-items: center;
          gap: 6px;
          background: #ffffff;
          border: 1px solid #cbd5e1;
          border-radius: 8px;
          padding: 0 8px 0 10px;
          height: 36px;
          box-sizing: border-box;
          transition: border-color 0.15s ease, box-shadow 0.15s ease;
        }

        .bin-input-box.active-filter {
          border-color: #93c5fd;
          background: #f8fbff;
        }

        .bin-input-box:focus-within,
        .bin-input-box.open {
          border-color: #2563eb;
          box-shadow: 0 0 0 2px rgba(37, 99, 235, 0.1);
          background: #ffffff;
        }

        .bin-text-input {
          border: none;
          outline: none;
          font-size: 0.8rem;
          font-weight: 500;
          width: 100%;
          min-width: 0;
          background: transparent;
          color: #1e293b;
          padding: 0;
        }

        .bin-text-input.selected-exact {
          font-weight: 700;
          color: #0f172a;
          font-family: 'JetBrains Mono', 'Fira Code', monospace;
          font-size: 0.775rem;
        }

        .bin-text-input::placeholder {
          color: #64748b;
          font-weight: 400;
          font-family: inherit;
        }

        .bin-icon-btn {
          background: transparent;
          border: none;
          color: #94a3b8;
          cursor: pointer;
          padding: 2px;
          display: flex;
          align-items: center;
          justify-content: center;
          flex-shrink: 0;
          border-radius: 4px;
          transition: color 0.15s ease, background 0.15s ease;
        }

        .bin-icon-btn:hover {
          color: #334155;
          background: #f1f5f9;
        }

        .bin-selected-pill {
          font-size: 0.65rem;
          font-weight: 700;
          padding: 1px 5px;
          border-radius: 4px;
          white-space: nowrap;
          flex-shrink: 0;
        }

        .bin-dropdown {
          position: absolute;
          top: calc(100% + 5px);
          left: 0;
          min-width: 100%;
          width: 310px;
          max-width: min(340px, 90vw);
          background: #ffffff;
          border: 1px solid #cbd5e1;
          border-radius: 10px;
          box-shadow: 0 10px 28px rgba(15, 23, 42, 0.14), 0 2px 6px rgba(15, 23, 42, 0.06);
          z-index: 60;
          overflow: hidden;
        }

        .bin-dropdown-header {
          padding: 6px 10px;
          background: #f8fafc;
          border-bottom: 1px solid #e2e8f0;
          display: flex;
          align-items: center;
          justify-content: space-between;
          font-size: 0.68rem;
          font-weight: 700;
          color: #64748b;
          text-transform: uppercase;
          letter-spacing: 0.04em;
        }

        .bin-dropdown-list {
          max-height: 270px;
          overflow-y: auto;
          padding: 4px;
        }

        .bin-option {
          width: 100%;
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 8px;
          padding: 7px 9px;
          border: none;
          background: transparent;
          border-radius: 7px;
          cursor: pointer;
          text-align: left;
          transition: background 0.12s ease;
        }

        .bin-option:hover,
        .bin-option.highlighted {
          background: #f1f5f9;
        }

        .bin-option.selected {
          background: #eff6ff;
        }

        .bin-option-left {
          display: flex;
          align-items: center;
          gap: 7px;
          min-width: 0;
        }

        .bin-option-id {
          font-family: 'JetBrains Mono', 'Fira Code', monospace;
          font-size: 0.76rem;
          font-weight: 700;
          color: #0f172a;
          white-space: nowrap;
        }

        .bin-option-label {
          font-size: 0.775rem;
          font-weight: 600;
          color: #334155;
        }

        .bin-option-right {
          display: flex;
          align-items: center;
          gap: 5px;
          flex-shrink: 0;
        }

        .bin-storage-tag {
          font-size: 0.62rem;
          font-weight: 700;
          padding: 1px 5px;
          border-radius: 4px;
          white-space: nowrap;
        }

        .bin-count-tag {
          font-size: 0.68rem;
          font-weight: 600;
          color: #64748b;
          background: #f1f5f9;
          padding: 1px 6px;
          border-radius: 999px;
          white-space: nowrap;
        }

        .bin-divider {
          height: 1px;
          background: #e2e8f0;
          margin: 4px 6px;
        }

        .bin-empty-hint {
          padding: 12px 10px;
          font-size: 0.75rem;
          color: #64748b;
          text-align: center;
        }

        .bin-dropdown-footer {
          padding: 5px 10px;
          background: #f8fafc;
          border-top: 1px solid #e2e8f0;
          font-size: 0.67rem;
          color: #64748b;
        }
      `}</style>

      <div
        className={`bin-input-box ${isOpen ? 'open' : ''} ${value ? 'active-filter' : ''}`}
      >
        <Box
          size={14}
          color={value ? '#2563eb' : '#64748b'}
          style={{ flexShrink: 0 }}
        />

        <input
          ref={inputRef}
          type="text"
          className={`bin-text-input ${
            value && matchMode === 'exact' && !isUnassignedSelected ? 'selected-exact' : ''
          }`}
          placeholder="All Bins (BIN-00001 or #slot)..."
          value={displayValue}
          onFocus={() => setIsOpen(true)}
          onChange={(e) => {
            if (isUnassignedSelected) {
              const rawVal = e.target.value;
              const nextVal = rawVal.length < displayValue.length
                ? ''
                : rawVal.startsWith(displayValue)
                  ? rawVal.slice(displayValue.length)
                  : rawVal;
              onChange(nextVal, 'partial', false);
              if (!isOpen) setIsOpen(true);
              setHighlightedIdx(0);
              return;
            }
            handleInputChange(e);
          }}
          onKeyDown={handleKeyDown}
          title="Filter by Bin ID (e.g. BIN-00001), partial ID, Unassigned, or Bin#Slot (e.g. BIN-00001#05)"
          aria-label="Filter by Bin"
          aria-expanded={isOpen}
          aria-controls="bin-filter-listbox"
          role="combobox"
          aria-autocomplete="list"
        />

        {selectedBinMeta && (
          <span
            className="bin-selected-pill"
            style={{
              backgroundColor: (STORAGE_BADGE[selectedBinMeta.storage_status] || STORAGE_BADGE.DRAFT).bg,
              color: (STORAGE_BADGE[selectedBinMeta.storage_status] || STORAGE_BADGE.DRAFT).color,
              border: `1px solid ${(STORAGE_BADGE[selectedBinMeta.storage_status] || STORAGE_BADGE.DRAFT).border}`,
            }}
            title={`Bin status: ${selectedBinMeta.storage_status} (${selectedBinMeta.active_count} in stock)`}
          >
            {selectedBinMeta.active_count}
          </span>
        )}

        {value && (
          <button
            type="button"
            className="bin-icon-btn"
            onClick={(e) => {
              e.stopPropagation();
              selectAllBins();
              inputRef.current?.focus();
            }}
            title="Clear Bin filter"
            aria-label="Clear Bin filter"
          >
            <X size={13} />
          </button>
        )}

        <button
          type="button"
          className="bin-icon-btn"
          onClick={() => {
            setIsOpen((prev) => !prev);
            if (!isOpen) inputRef.current?.focus();
          }}
          title="Browse all bins"
          aria-label="Toggle Bin list"
        >
          <ChevronDown
            size={14}
            style={{
              transform: isOpen ? 'rotate(180deg)' : 'rotate(0deg)',
              transition: 'transform 0.15s ease',
            }}
          />
        </button>
      </div>

      {isOpen && (
        <div id="bin-filter-listbox" className="bin-dropdown" role="listbox">
          <div className="bin-dropdown-header">
            <span>Select or Search Bin</span>
            <span>{loading ? 'Loading...' : `${bins.length} Bins`}</span>
          </div>

          <div ref={listRef} className="bin-dropdown-list">
            {/* Option 0: All Bins */}
            <button
              type="button"
              data-option-idx={0}
              className={`bin-option ${safeHighlightedIdx === 0 ? 'highlighted' : ''} ${
                !value ? 'selected' : ''
              }`}
              onClick={selectAllBins}
              role="option"
              aria-selected={!value}
            >
              <span className="bin-option-left">
                <Layers size={13} color="#2563eb" />
                <span className="bin-option-label">All Bins</span>
              </span>
              <span className="bin-option-right">
                {!value && <Check size={13} color="#2563eb" />}
              </span>
            </button>

            {/* Option 1: Unassigned */}
            <button
              type="button"
              data-option-idx={1}
              className={`bin-option ${safeHighlightedIdx === 1 ? 'highlighted' : ''} ${
                isUnassignedSelected ? 'selected' : ''
              }`}
              onClick={selectUnassigned}
              role="option"
              aria-selected={isUnassignedSelected}
            >
              <span className="bin-option-left">
                <PackageX size={13} color="#64748b" />
                <span className="bin-option-label">Unassigned (No Bin)</span>
              </span>
              <span className="bin-option-right">
                <span
                  className="bin-count-tag"
                  title={`${unassignedActiveCount} active / ${unassignedTotalCount} total`}
                >
                  {unassignedTotalCount}
                </span>
                {isUnassignedSelected && <Check size={13} color="#2563eb" />}
              </span>
            </button>

            <div className="bin-divider" />

            {filteredBins.length === 0 ? (
              <div className="bin-empty-hint">
                No registered bin matches &ldquo;{value}&rdquo;.
                <div style={{ marginTop: 3, fontSize: '0.7rem', color: '#94a3b8' }}>
                  Table still searches partial Bin IDs or Bin#Slot live.
                </div>
              </div>
            ) : (
              filteredBins.map((bin, i) => {
                const idx = i + 2;
                const isSelected =
                  !isUnassignedSelected &&
                  value.trim().toUpperCase() === bin.hu_id.toUpperCase();
                const badge = STORAGE_BADGE[bin.storage_status] || STORAGE_BADGE.DRAFT;
                const isVertical =
                  bin.bin_name === 'CON_BIND' ||
                  (bin.bin_type_name || '').toLowerCase().includes('vertical');

                return (
                  <button
                    key={bin.id}
                    type="button"
                    data-option-idx={idx}
                    className={`bin-option ${safeHighlightedIdx === idx ? 'highlighted' : ''} ${
                      isSelected ? 'selected' : ''
                    }`}
                    onClick={() => selectBin(bin.hu_id)}
                    role="option"
                    aria-selected={isSelected}
                  >
                    <span className="bin-option-left">
                      <Box size={13} color={isSelected ? '#2563eb' : '#475569'} />
                      <span className="bin-option-id">{bin.hu_id}</span>
                      {isVertical && (
                        <span
                          className="bin-storage-tag"
                          style={{
                            background: '#eef2ff',
                            color: '#4338ca',
                            border: '1px solid #c7d2fe',
                          }}
                        >
                          V
                        </span>
                      )}
                    </span>

                    <span className="bin-option-right">
                      <span
                        className="bin-storage-tag"
                        style={{
                          background: badge.bg,
                          color: badge.color,
                          border: `1px solid ${badge.border}`,
                        }}
                      >
                        {badge.label}
                      </span>
                      <span
                        className="bin-count-tag"
                        title={`${bin.active_count} in stock / ${bin.total_count} total`}
                      >
                        {bin.active_count}/{bin.total_count}
                      </span>
                      {isSelected && <Check size={13} color="#2563eb" />}
                    </span>
                  </button>
                );
              })
            )}
          </div>

          <div className="bin-dropdown-footer">
            Tip: Type partial Bin ID (e.g. <code>001</code>) or slot (e.g. <code>BIN-00001#05</code>)
          </div>
        </div>
      )}
    </div>
  );
};
