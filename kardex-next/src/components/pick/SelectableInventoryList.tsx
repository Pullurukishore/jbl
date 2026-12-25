'use client';

import React, { useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  CheckSquare,
  Copy,
  Lock,
  MapPin,
  RotateCcw,
  Square,
} from 'lucide-react';
import { AvailableInventoryItem, BinLockInfo } from '@/lib/pickSession';

const ROW_HEIGHT = 42;
const CONTAINER_MAX_HEIGHT = 280;
const VISIBLE_ROWS = Math.ceil(CONTAINER_MAX_HEIGHT / ROW_HEIGHT);
const OVERSCAN = 8;

interface InventoryRowProps {
  item: AvailableInventoryItem;
  isSelected: boolean;
  isAlreadyPicked: boolean;
  otherLock: BinLockInfo | null;
  isAtTargetLimit: boolean;
  isCopiedSerial: boolean;
  isCopiedBin: boolean;
  selectTargetQty: number;
  onToggleSelect: (item: AvailableInventoryItem) => void;
  onCopySerial: (serialNumber: string) => void;
  onCopyBin: (huId: string, scopeKey: string) => void;
}

const InventoryRow = React.memo<InventoryRowProps>(function InventoryRow({
  item,
  isSelected,
  isAlreadyPicked,
  otherLock,
  isAtTargetLimit,
  isCopiedSerial,
  isCopiedBin,
  selectTargetQty,
  onToggleSelect,
  onCopySerial,
  onCopyBin,
}) {
  const isHold = item.pick_status === 'HOLD';
  const isLockedByOther = Boolean(otherLock);
  const lockOwnerName =
    otherLock?.locked_by_name || otherLock?.locked_by_user_id || 'Another operator';
  const isLockedAtLimit =
    !isSelected && !isAlreadyPicked && (isLockedByOther || isAtTargetLimit);
  const upperProcess = item.process_status ? item.process_status.toUpperCase() : '';
  const huId = item.handling_unit?.hu_id || '';
  const revisionVal = item.revision?.trim() || '';
  const batchVal = item.batch_id?.trim() || '';
  const familyVal = item.family_text?.trim() || '';
  const revisionLabel = revisionVal || 'N/A';
  const batchLabel = batchVal || 'N/A';
  const familyLabel = familyVal || 'N/A';

  return (
    <div
      className={`v-inventory-row ${
        isAlreadyPicked ? 'picked-done' : isSelected ? 'selected' : ''
      } ${isLockedAtLimit ? 'limit-disabled' : ''} ${isHold ? 'is-hold' : ''} ${
        isLockedByOther && !isAlreadyPicked ? 'is-locked-other' : ''
      }`}
      onClick={() => onToggleSelect(item)}
      title={
        isAlreadyPicked
          ? 'Already picked in this session'
          : isLockedByOther
          ? `Bin ${huId} is currently being worked on by ${lockOwnerName}`
          : isHold
          ? `Serial is ON HOLD${item.hold_reason ? ` (${item.hold_reason})` : ''} — Pick allowed (click to select)`
          : isLockedAtLimit
          ? `Target limit reached (${selectTargetQty}). Uncheck a serial or increase Target.`
          : undefined
      }
    >
      <div
        className={`${
          isAlreadyPicked
            ? 'text-success'
            : isLockedAtLimit
            ? 'text-secondary'
            : 'text-primary'
        } flex-shrink-0`}
      >
        {isAlreadyPicked ? (
          <Check size={16} />
        ) : isLockedByOther ? (
          <Lock size={15} style={{ color: '#c2410c' }} />
        ) : isSelected ? (
          <CheckSquare size={16} />
        ) : (
          <Square size={16} />
        )}
      </div>

      <div className="v-row-main">
        <span
          className="font-monospace fw-bold text-dark flex-shrink-0"
          style={
            isAlreadyPicked
              ? { textDecoration: 'line-through', color: '#15803d' }
              : undefined
          }
        >
          {item.serial_number}
        </span>

        <button
          type="button"
          className={`v-btn-inline-copy ${isCopiedSerial ? 'copied' : ''}`}
          onClick={(e) => {
            e.stopPropagation();
            onCopySerial(item.serial_number);
          }}
          title={`Copy Serial (${item.serial_number})`}
          aria-label={`Copy Serial ${item.serial_number}`}
        >
          {isCopiedSerial ? <Check size={11} /> : <Copy size={11} />}
        </button>

        {isAlreadyPicked && (
          <span
            className="badge bg-success-subtle text-success border border-success-subtle py-0 px-1 flex-shrink-0"
            style={{ fontSize: '10px', fontWeight: 700 }}
          >
            PICKED ✓
          </span>
        )}

        {isLockedByOther && !isAlreadyPicked && (
          <span
            className="badge d-inline-flex align-items-center gap-1 py-0 px-1 flex-shrink-0"
            style={{
              fontSize: '10px',
              backgroundColor: '#ffedd5',
              color: '#c2410c',
              border: '1px solid #fdba74',
              borderRadius: '4px',
              fontWeight: 700,
              maxWidth: '170px',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
            }}
            title={`${lockOwnerName} is working on ${huId}`}
          >
            <Lock size={10} className="flex-shrink-0" />
            <span className="text-truncate">Working: {lockOwnerName}</span>
          </span>
        )}

        {isHold && (
          <span
            className="badge d-inline-flex align-items-center gap-1 py-0 px-1 flex-shrink-0"
            style={{
              fontSize: '10px',
              backgroundColor: '#fee2e2',
              color: '#b91c1c',
              border: '1px solid #fca5a5',
              borderRadius: '4px',
              fontWeight: 700,
              maxWidth: '220px',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
            }}
            title={item.hold_reason ? `ON HOLD: ${item.hold_reason}` : 'Serial is currently on HOLD'}
          >
            <AlertCircle size={10} className="flex-shrink-0" />
            <span className="text-truncate">
              ON HOLD{item.hold_reason ? ` · ${item.hold_reason}` : ''}
            </span>
          </span>
        )}

        {upperProcess.includes('RTN') && (
          <span
            className="badge d-inline-flex align-items-center gap-1 py-0 px-1 flex-shrink-0"
            style={{
              fontSize: '10px',
              backgroundColor: '#f3e8ff',
              color: '#7e22ce',
              border: '1px solid #d8b4fe',
              borderRadius: '4px',
              fontWeight: 600,
            }}
            title="Kanban Return Flow"
          >
            <RotateCcw size={10} />
            KANBAN-RTN
          </span>
        )}

        {(upperProcess === 'KANBAN_IN' || upperProcess === 'KANBAN-IN') && !isHold && (
          <span
            className="badge d-inline-flex align-items-center gap-1 py-0 px-1 flex-shrink-0"
            style={{
              fontSize: '10px',
              backgroundColor: '#eff6ff',
              color: '#1d4ed8',
              border: '1px solid #bfdbfe',
              borderRadius: '4px',
              fontWeight: 500,
            }}
          >
            KANBAN-IN
          </span>
        )}

        <span
          className={`v-meta-pill ${revisionVal ? 'has-value' : 'is-empty'}`}
          title={`Revision: ${revisionLabel}`}
        >
          <span className="v-meta-key">Rev:</span> {revisionLabel}
        </span>

        <span
          className={`v-meta-pill ${batchVal ? 'has-value' : 'is-empty'}`}
          title={`Batch ID: ${batchLabel}`}
        >
          <span className="v-meta-key">Batch:</span> {batchLabel}
        </span>

        <span
          className={`v-meta-pill v-meta-family ${familyVal ? 'has-value' : 'is-empty'}`}
          title={`Family: ${familyLabel}`}
        >
          <span className="v-meta-key">Family:</span> {familyLabel}
        </span>
      </div>

      <div className="v-row-loc text-muted">
        <MapPin size={11} className="flex-shrink-0" />
        <span>
          {huId || 'Outside'} (Slot #{item.compartment?.compartment_number || '-'})
        </span>
        {item.handling_unit?.vlm_name && (
          <span
            className="badge flex-shrink-0"
            style={{
              fontSize: '9.5px',
              padding: '1px 5px',
              background: '#eff6ff',
              color: '#1d4ed8',
              border: '1px solid #bfdbfe',
              fontWeight: 800,
            }}
            title={item.handling_unit.location_code || item.handling_unit.vlm_name}
          >
            {item.handling_unit.vlm_name}
          </span>
        )}
        {huId && (
          <button
            type="button"
            className={`v-btn-inline-copy ${isCopiedBin ? 'copied' : ''}`}
            onClick={(e) => {
              e.stopPropagation();
              onCopyBin(huId, `m2-bin:${item.serial_number}`);
            }}
            title={`Copy Bin ID (${huId})`}
            aria-label={`Copy Bin ID ${huId}`}
          >
            {isCopiedBin ? <Check size={11} /> : <Copy size={11} />}
          </button>
        )}
      </div>
    </div>
  );
});

export interface SelectableInventoryListProps {
  items: AvailableInventoryItem[];
  selectedSerialSet: Set<string>;
  pickedSerialSet: Set<string>;
  lockedBinsByOther: Record<string, BinLockInfo>;
  selectTargetQty: number;
  copiedKey: string | null;
  searchQuery: string;
  onToggleSelect: (item: AvailableInventoryItem) => void;
  onCopySerial: (serialNumber: string) => void;
  onCopyBin: (huId: string, scopeKey: string) => void;
}

/**
 * Virtualized scrollable checklist for Mode 2 specific serial selection.
 * Keeps DOM size constant (~23 mounted rows) even for models with 10,000+ units.
 */
export const SelectableInventoryList: React.FC<SelectableInventoryListProps> = React.memo(
  function SelectableInventoryList({
    items,
    selectedSerialSet,
    pickedSerialSet,
    lockedBinsByOther,
    selectTargetQty,
    copiedKey,
    searchQuery,
    onToggleSelect,
    onCopySerial,
    onCopyBin,
  }) {
    const containerRef = useRef<HTMLDivElement>(null);
    const [scrollRow, setScrollRow] = useState(0);

    const handleScroll = (e: React.UIEvent<HTMLDivElement>) => {
      const nextRow = Math.floor(e.currentTarget.scrollTop / ROW_HEIGHT);
      if (nextRow !== scrollRow) {
        setScrollRow(nextRow);
      }
    };

    const isAtTargetLimit = selectedSerialSet.size >= selectTargetQty;
    const totalCount = items.length;
    const safeScrollRow = Math.min(scrollRow, Math.max(0, totalCount - 1));
    const startIndex = Math.max(0, safeScrollRow - OVERSCAN);
    const endIndex = Math.min(totalCount, safeScrollRow + VISIBLE_ROWS + OVERSCAN);

    const visibleItems = useMemo(
      () => items.slice(startIndex, endIndex),
      [items, startIndex, endIndex]
    );

    const totalHeight = totalCount * ROW_HEIGHT;
    const containerHeight =
      totalCount === 0 ? 64 : Math.min(CONTAINER_MAX_HEIGHT, totalHeight + 2);

    return (
      <div
        ref={containerRef}
        className="pick-v-inventory-list"
        style={{ height: `${containerHeight}px`, boxSizing: 'border-box' }}
        onScroll={handleScroll}
      >
        <style jsx global>{`
          .pick-v-inventory-list {
            overflow-y: auto;
            overflow-x: auto;
            border: 1px solid #e2e8f0;
            border-radius: 8px;
            background: #ffffff;
            position: relative;
          }

          .pick-v-inventory-list .v-inventory-row {
            height: ${ROW_HEIGHT}px;
            box-sizing: border-box;
            display: flex;
            align-items: center;
            padding: 0 12px;
            border-bottom: 1px solid #f1f5f9;
            gap: 10px;
            font-size: 12.5px;
            cursor: pointer;
            white-space: nowrap;
            transition: background 0.1s ease;
          }

          .pick-v-inventory-list .v-inventory-row:hover {
            background: #f8fafc;
          }

          .pick-v-inventory-list .v-inventory-row.selected {
            background: #fffbeb;
            border-left: 3px solid #d97706;
          }

          .pick-v-inventory-list .v-inventory-row.picked-done {
            background: #f0fdf4;
            border-left: 3px solid #16a34a;
            cursor: default;
          }

          .pick-v-inventory-list .v-inventory-row.limit-disabled {
            opacity: 0.55;
            cursor: not-allowed;
          }

          .pick-v-inventory-list .v-inventory-row.limit-disabled:hover {
            background: transparent;
          }

          .pick-v-inventory-list .v-inventory-row.is-hold {
            border-bottom-color: #fee2e2;
            background: #fff5f5;
          }

          .pick-v-inventory-list .v-inventory-row.is-hold:hover:not(.picked-done):not(.limit-disabled) {
            background: #fee2e2;
          }

          .pick-v-inventory-list .v-inventory-row.is-locked-other {
            border-left: 3px solid #ea580c;
            background: #fff7ed;
          }

          .pick-v-inventory-list .v-row-main {
            display: flex;
            align-items: center;
            gap: 6px;
            flex: 1 1 0%;
            min-width: 0;
            overflow: hidden;
          }

          .pick-v-inventory-list .v-row-loc {
            display: flex;
            align-items: center;
            gap: 6px;
            flex-shrink: 0;
            font-size: 11px;
          }

          .pick-v-inventory-list .v-btn-inline-copy {
            width: 22px;
            height: 22px;
            padding: 0;
            border-radius: 5px;
            display: inline-flex;
            align-items: center;
            justify-content: center;
            background: transparent;
            color: #64748b;
            border: 1px solid transparent;
            cursor: pointer;
            transition: all 0.12s ease;
            flex-shrink: 0;
          }

          .pick-v-inventory-list .v-btn-inline-copy:hover {
            background: #eff6ff;
            border-color: #bfdbfe;
            color: #1d4ed8;
          }

          .pick-v-inventory-list .v-btn-inline-copy.copied {
            background: #dcfce7;
            border-color: #86efac;
            color: #15803d;
          }

          .pick-v-inventory-list .v-meta-pill {
            display: inline-flex;
            align-items: center;
            gap: 3px;
            font-size: 10.5px;
            padding: 1px 6px;
            border-radius: 4px;
            border: 1px solid #e2e8f0;
            background: #f8fafc;
            color: #334155;
            font-weight: 600;
            flex-shrink: 0;
            white-space: nowrap;
          }

          .pick-v-inventory-list .v-meta-pill.has-value {
            border-color: #cbd5e1;
            background: #f1f5f9;
            color: #0f172a;
          }

          .pick-v-inventory-list .v-meta-pill.is-empty {
            color: #94a3b8;
            font-weight: 500;
          }

          .pick-v-inventory-list .v-meta-key {
            color: #64748b;
            font-weight: 500;
          }

          .pick-v-inventory-list .v-meta-family {
            max-width: 150px;
            overflow: hidden;
            text-overflow: ellipsis;
          }
        `}</style>

        {totalCount === 0 ? (
          <div className="d-flex align-items-center justify-content-center h-100 text-muted" style={{ fontSize: '12px' }}>
            {searchQuery.trim()
              ? `No serials match "${searchQuery.trim()}".`
              : 'No available serials found.'}
          </div>
        ) : (
          <div style={{ height: `${totalHeight}px`, position: 'relative', minWidth: '720px', width: '100%' }}>
            <div
              style={{
                position: 'absolute',
                top: `${startIndex * ROW_HEIGHT}px`,
                left: 0,
                right: 0,
              }}
            >
              {visibleItems.map((item) => {
                const sn = item.serial_number;
                const huKey = item.handling_unit?.hu_id
                  ? item.handling_unit.hu_id.trim().toUpperCase()
                  : '';
                const otherLock =
                  huKey && huKey !== 'NO_BIN' ? lockedBinsByOther[huKey] || null : null;

                return (
                  <InventoryRow
                    key={sn}
                    item={item}
                    isSelected={selectedSerialSet.has(sn)}
                    isAlreadyPicked={pickedSerialSet.has(sn.toUpperCase())}
                    otherLock={otherLock}
                    isAtTargetLimit={isAtTargetLimit}
                    isCopiedSerial={copiedKey === `m2-sn:${sn}`}
                    isCopiedBin={copiedKey === `m2-bin:${sn}`}
                    selectTargetQty={selectTargetQty}
                    onToggleSelect={onToggleSelect}
                    onCopySerial={onCopySerial}
                    onCopyBin={onCopyBin}
                  />
                );
              })}
            </div>
          </div>
        )}
      </div>
    );
  }
);
