'use client';

import React, { useState, useMemo, useCallback } from 'react';
import {
  MAX_OPEN_LAYOUT_BINS,
  BinLockInfo,
  PickPlanResponse,
  PickPlanBin,
  PickPlanItem,
  PickedBinRecord,
  isLayoutBinId,
} from '@/lib/pickSession';
import {
  Search,
  ArrowUpDown,
  Layers,
  PackageMinus,
  Check,
  CheckSquare,
  Square,
  Boxes,
  Copy,
  ChevronDown,
  ChevronUp,
  Loader2,
  CheckCheck,
  CheckCircle2,
  ArrowRight,
  Lock,
  MapPin,
} from 'lucide-react';

interface BinAllocationPlanCardProps {
  title?: string;
  plan: PickPlanResponse;
  lockedExternalBins?: PickPlanBin[];
  pickedBins: Record<string, PickedBinRecord>;
  partialPickedSerialsByBin: Record<string, string[]>;
  selectedBinHuIds: string[];
  onToggleBinSelect: (huId: string) => void;
  onSelectNextTenBins: (visibleBins: PickPlanBin[]) => void;
  onClearSelectedBins: () => void;
  onOpenSelectedBinsLayout: (selectedBins: PickPlanBin[]) => void;
  onDirectPickBin: (bin: PickPlanBin) => void;
  onFinishEarly: (pickedUnitsCount: number) => void;
  onResumePicking: () => void;
  onResetWorkstation: () => void;
  isProcessing: boolean;
  isSessionFinished: boolean;
  isPickingBin: string | null;
  pickingBinHuIds: string[];
  selectionLimitNotice: string;
  onDismissSelectionLimitNotice: () => void;
  copiedKey: string | null;
  onCopyText: (text: string, key: string) => void;
  sortFifoLabel?: string;
  lockedBinsByOther?: Record<string, BinLockInfo>;
}

export const BinAllocationPlanCard: React.FC<BinAllocationPlanCardProps> = ({
  title = 'Bin Allocation Plan',
  plan,
  lockedExternalBins = [],
  pickedBins,
  partialPickedSerialsByBin,
  selectedBinHuIds,
  onToggleBinSelect,
  onSelectNextTenBins,
  onClearSelectedBins,
  onOpenSelectedBinsLayout,
  onDirectPickBin,
  onFinishEarly,
  onResumePicking,
  onResetWorkstation,
  isProcessing,
  isSessionFinished,
  isPickingBin,
  pickingBinHuIds,
  selectionLimitNotice,
  onDismissSelectionLimitNotice,
  copiedKey,
  onCopyText,
  sortFifoLabel = 'Sort: FIFO Priority',
  lockedBinsByOther = {},
}) => {
  const [binSearchQuery, setBinSearchQuery] = useState('');
  const [binSortBy, setBinSortBy] = useState<'FIFO' | 'QTY_DESC' | 'QTY_ASC' | 'HU_ASC' | 'VLM_ASC'>('FIFO');
  const [binVlmFilter, setBinVlmFilter] = useState<string>('ALL');
  const [binStatusFilter, setBinStatusFilter] = useState<'ALL' | 'UNPICKED' | 'SELECTED' | 'PICKED' | 'LOCKED'>('ALL');
  const [expandedBinHuIds, setExpandedBinHuIds] = useState<string[]>([]);

  const toggleBinExpand = (huId: string) => {
    setExpandedBinHuIds((prev) =>
      prev.includes(huId) ? prev.filter((id) => id !== huId) : [...prev, huId]
    );
  };

  const fifoRankMap = useMemo(() => {
    const map = new Map<string, number>();
    plan.bins.forEach((b, idx) => {
      map.set(b.hu_id, idx + 1);
    });
    return map;
  }, [plan]);

  const getRemainingBinSerials = useMemo(
    () => (bin: PickPlanBin) => {
      const alreadyPicked = new Set(
        (partialPickedSerialsByBin[bin.hu_id] || []).map((s) => s.toUpperCase())
      );
      return bin.serials.filter((sn) => !alreadyPicked.has(sn.toUpperCase()));
    },
    [partialPickedSerialsByBin]
  );

  const getLockForBin = useCallback(
    (huId: string): BinLockInfo | null => {
      const key = String(huId || '').trim().toUpperCase();
      if (!key || key === 'NO_BIN') return null;
      return lockedBinsByOther[key] || lockedBinsByOther[huId] || null;
    },
    [lockedBinsByOther]
  );

  const activeExternalLockedBins = useMemo(() => {
    if (!lockedExternalBins || lockedExternalBins.length === 0) return [];
    const planIds = new Set(plan.bins.map((b) => b.hu_id.toUpperCase()));
    return lockedExternalBins.filter(
      (b) =>
        !planIds.has(b.hu_id.toUpperCase()) &&
        !pickedBins[b.hu_id] &&
        Boolean(getLockForBin(b.hu_id))
    );
  }, [lockedExternalBins, plan.bins, pickedBins, getLockForBin]);

  const combinedPlanBins = useMemo(
    () => [...plan.bins, ...activeExternalLockedBins],
    [plan.bins, activeExternalLockedBins]
  );

  const availableVlms = useMemo(() => {
    const counts = new Map<string, number>();
    for (const b of combinedPlanBins) {
      if (b.vlm_name) {
        counts.set(b.vlm_name, (counts.get(b.vlm_name) || 0) + 1);
      }
    }
    return Array.from(counts.entries())
      .map(([vlm, count]) => ({ vlm, count }))
      .sort((a, b) => a.vlm.localeCompare(b.vlm, undefined, { numeric: true }));
  }, [combinedPlanBins]);

  const effectiveVlmFilter =
    binVlmFilter !== 'ALL' && !availableVlms.some((v) => v.vlm === binVlmFilter)
      ? 'ALL'
      : binVlmFilter;

  const getEarliestBirthMs = useCallback((bin: PickPlanBin) => {
    let minMs = Number.MAX_SAFE_INTEGER;
    for (const item of bin.items) {
      if (!item.birth_date) continue;
      const ms = Date.parse(item.birth_date);
      if (!Number.isNaN(ms) && ms < minMs) {
        minMs = ms;
      }
    }
    return minMs;
  }, []);

  const filteredPlanBins = useMemo(() => {
    const q = binSearchQuery.trim().toLowerCase();

    const filtered = combinedPlanBins.filter((b) => {
      const isExternalLocked = !fifoRankMap.has(b.hu_id);
      const isPicked = !isExternalLocked && Boolean(pickedBins[b.hu_id]);
      const isLockedByOther = !isPicked && Boolean(getLockForBin(b.hu_id));
      const isSelected = !isPicked && !isLockedByOther && selectedBinHuIds.includes(b.hu_id);

      if (binStatusFilter === 'UNPICKED' && (isPicked || isLockedByOther)) return false;
      if (binStatusFilter === 'SELECTED' && (isPicked || isLockedByOther || !isSelected)) return false;
      if (binStatusFilter === 'PICKED' && !isPicked) return false;
      if (binStatusFilter === 'LOCKED' && !isLockedByOther) return false;
      if (effectiveVlmFilter !== 'ALL' && (b.vlm_name || '') !== effectiveVlmFilter) return false;

      if (!q) return true;
      return (
        b.hu_id.toLowerCase().includes(q) ||
        (b.vlm_name || '').toLowerCase().includes(q) ||
        (b.location_code || '').toLowerCase().includes(q) ||
        b.serials.some((s) => s.toLowerCase().includes(q)) ||
        b.compartments.some((c) => `#${c}`.includes(q) || String(c).includes(q))
      );
    });

    if (binSortBy === 'VLM_ASC') {
      return [...filtered].sort((a, b) => {
        const va = a.vlm_name || 'ZZZ_UNMAPPED';
        const vb = b.vlm_name || 'ZZZ_UNMAPPED';
        const vlmCmp = va.localeCompare(vb, undefined, { numeric: true, sensitivity: 'base' });
        if (vlmCmp !== 0) return vlmCmp;
        const la = a.location_code || a.hu_id;
        const lb = b.location_code || b.hu_id;
        const locCmp = la.localeCompare(lb, undefined, { numeric: true, sensitivity: 'base' });
        if (locCmp !== 0) return locCmp;
        return (
          (fifoRankMap.get(a.hu_id) ?? Number.MAX_SAFE_INTEGER) -
          (fifoRankMap.get(b.hu_id) ?? Number.MAX_SAFE_INTEGER)
        );
      });
    }
    if (binSortBy === 'QTY_DESC') {
      return [...filtered].sort(
        (a, b) =>
          b.qty - a.qty ||
          (fifoRankMap.get(a.hu_id) ?? Number.MAX_SAFE_INTEGER) -
            (fifoRankMap.get(b.hu_id) ?? Number.MAX_SAFE_INTEGER)
      );
    }
    if (binSortBy === 'QTY_ASC') {
      return [...filtered].sort(
        (a, b) =>
          a.qty - b.qty ||
          (fifoRankMap.get(a.hu_id) ?? Number.MAX_SAFE_INTEGER) -
            (fifoRankMap.get(b.hu_id) ?? Number.MAX_SAFE_INTEGER)
      );
    }
    if (binSortBy === 'HU_ASC') {
      return [...filtered].sort((a, b) =>
        a.hu_id.localeCompare(b.hu_id, undefined, { numeric: true, sensitivity: 'base' })
      );
    }
    return [...filtered].sort((a, b) => {
      const rankA = fifoRankMap.get(a.hu_id);
      const rankB = fifoRankMap.get(b.hu_id);
      if (rankA !== undefined && rankB !== undefined) {
        return rankA - rankB;
      }
      const timeDiff = getEarliestBirthMs(a) - getEarliestBirthMs(b);
      if (timeDiff !== 0) return timeDiff;
      return rankA === undefined ? -1 : 1;
    });
  }, [
    combinedPlanBins,
    binSearchQuery,
    binStatusFilter,
    binSortBy,
    pickedBins,
    selectedBinHuIds,
    fifoRankMap,
    effectiveVlmFilter,
    getLockForBin,
    getEarliestBirthMs,
  ]);

  const planSelectionSummary = useMemo(() => {
    const unpicked = plan.bins.filter((b) => !pickedBins[b.hu_id]);
    const lockedCount = combinedPlanBins.filter(
      (b) => (!fifoRankMap.has(b.hu_id) || !pickedBins[b.hu_id]) && Boolean(getLockForBin(b.hu_id))
    ).length;
    const unpickedUnlockedCount = unpicked.filter((b) => !getLockForBin(b.hu_id)).length;
    const unpickedLayoutBins = unpicked.filter(
      (b) => isLayoutBinId(b.hu_id) && !getLockForBin(b.hu_id)
    );
    const binById = new Map(unpickedLayoutBins.map((b) => [b.hu_id, b]));
    const selectedBins = selectedBinHuIds
      .map((id) => binById.get(id))
      .filter((b): b is PickPlanBin => Boolean(b));
    const selectedUnitsCount = selectedBins.reduce(
      (sum, b) => sum + getRemainingBinSerials(b).length,
      0
    );
    const visibleUnpickedLayoutCount = filteredPlanBins.filter(
      (b) =>
        fifoRankMap.has(b.hu_id) &&
        !pickedBins[b.hu_id] &&
        isLayoutBinId(b.hu_id) &&
        !getLockForBin(b.hu_id)
    ).length;
    return {
      unpickedCount: unpickedUnlockedCount,
      lockedCount,
      unpickedLayoutCount: unpickedLayoutBins.length,
      visibleUnpickedLayoutCount,
      pickedCount: plan.bins.length - unpicked.length,
      selectedBins,
      selectedUnitsCount,
    };
  }, [
    plan,
    combinedPlanBins,
    filteredPlanBins,
    fifoRankMap,
    pickedBins,
    selectedBinHuIds,
    getRemainingBinSerials,
    getLockForBin,
  ]);

  const sessionPickedSummary = useMemo(() => {
    let units = 0;
    let bins = 0;
    for (const b of plan.bins) {
      if (pickedBins[b.hu_id]) {
        units += pickedBins[b.hu_id].lineCount;
        bins += 1;
      } else {
        const partialCount = partialPickedSerialsByBin[b.hu_id]?.length || 0;
        if (partialCount > 0) {
          units += partialCount;
          bins += 1;
        }
      }
    }
    const allDone =
      plan.bins.length > 0 && plan.bins.every((b) => Boolean(pickedBins[b.hu_id]));
    return { units, bins, allDone };
  }, [plan, pickedBins, partialPickedSerialsByBin]);

  const showActionColumn = plan.bins.some((b) => !isLayoutBinId(b.hu_id));

  const formatBinSupplyRow = (bin: PickPlanBin) => {
    const cleanCell = (val: string) => val.replace(/[\t\r\n]+/g, ' ').trim();
    const binLabel = cleanCell(bin.hu_id === 'NO_BIN' ? 'Outside' : bin.hu_id);
    const serialsText = bin.items
      .map((it) => {
        const slotTag = it.compartment_number ? `#${it.compartment_number}` : 'D';
        const statusTag =
          it.pick_status === 'HOLD'
            ? ' (HOLD)'
            : it.process_status?.toUpperCase().includes('RTN')
            ? ' (RTN)'
            : '';
        return cleanCell(`${slotTag} ${it.serial_number}${statusTag}`);
      })
      .join(', ');
    return `${binLabel}\t${bin.qty}\t${serialsText}`;
  };

  const handleCopyBinName = (rawHuId: string) => {
    const label = rawHuId === 'NO_BIN' ? 'Outside' : rawHuId;
    onCopyText(label, `bin:${rawHuId}`);
  };

  const handleCopyBinRow = (bin: PickPlanBin) => {
    onCopyText(formatBinSupplyRow(bin), `row:${bin.hu_id}`);
  };

  const handleCopyAllBins = () => {
    if (filteredPlanBins.length === 0) return;
    const header = 'Bin ID\tQty\tSerial Numbers & Slots';
    const body = filteredPlanBins.map(formatBinSupplyRow).join('\n');
    onCopyText(`${header}\n${body}`, 'table:all');
  };

  return (
    <div className="bin-plan-container">
      <style jsx>{`
        .bin-plan-container {
          background: #f8fafc;
          border: 1px solid #e2e8f0;
          border-radius: 10px;
          padding: 14px 16px;
          display: flex;
          flex-direction: column;
          gap: 12px;
        }

        .field-input-box {
          position: relative;
          display: flex;
          align-items: center;
        }

        .field-input {
          width: 100%;
          border: 1.5px solid #e2e8f0;
          border-radius: 8px;
          padding: 0 12px 0 34px;
          font-weight: 600;
          color: #0f172a;
          outline: none;
          transition: all 0.2s ease;
        }

        .field-input:focus {
          border-color: #d97706;
          box-shadow: 0 0 0 3px rgba(217, 119, 6, 0.15);
        }

        .field-icon {
          position: absolute;
          left: 11px;
          color: #94a3b8;
        }

        .bin-controls-grid {
          display: flex;
          flex-wrap: wrap;
          gap: 8px;
          align-items: center;
        }

        .bin-controls-search {
          flex: 1 1 220px;
          min-width: 190px;
        }

        .bin-sort-select {
          height: 32px;
          padding: 0 8px;
          border: 1.5px solid #e2e8f0;
          border-radius: 7px;
          font-size: 11.5px;
          font-weight: 600;
          color: #334155;
          background: #ffffff;
          outline: none;
          cursor: pointer;
        }

        .bin-sort-select:focus {
          border-color: #d97706;
        }

        .bin-filter-pills {
          display: inline-flex;
          align-items: center;
          background: #f1f5f9;
          border: 1px solid #e2e8f0;
          border-radius: 7px;
          padding: 2px;
          gap: 2px;
          height: 32px;
        }

        .bin-filter-pill {
          border: none;
          background: transparent;
          color: #64748b;
          font-size: 11px;
          font-weight: 700;
          padding: 0 8px;
          height: 26px;
          border-radius: 5px;
          cursor: pointer;
          white-space: nowrap;
          transition: all 0.14s ease;
        }

        .bin-filter-pill:hover {
          color: #0f172a;
        }

        .bin-filter-pill.active {
          background: #ffffff;
          color: #0f172a;
          box-shadow: 0 1px 2px rgba(15, 23, 42, 0.08);
        }

        .bin-table-wrapper {
          max-height: clamp(460px, 60vh, 720px);
          overflow-y: auto;
          overflow-x: auto;
          -webkit-overflow-scrolling: touch;
          border: 1px solid #e2e8f0;
          border-radius: 9px;
          background: #ffffff;
        }

        .bin-dense-table {
          width: 100%;
          min-width: 740px;
          border-collapse: collapse;
          font-size: 12.5px;
        }

        .bin-dense-table thead th {
          position: sticky;
          top: 0;
          background: #f8fafc;
          border-bottom: 1.5px solid #e2e8f0;
          padding: 9px 11px;
          font-weight: 700;
          color: #475569;
          font-size: 11.5px;
          z-index: 2;
        }

        .bin-dense-table tbody tr {
          border-bottom: 1.5px solid #e2e8f0;
          transition: background 0.12s ease, box-shadow 0.12s ease;
        }

        .bin-dense-table tbody tr:hover {
          background: #f8fafc;
        }

        .bin-dense-table tbody tr.active-row {
          background: #eff6ff;
          box-shadow: inset 3px 0 0 #2563eb;
        }

        .bin-dense-table tbody tr.active-row:hover {
          background: #dbeafe;
        }

        .bin-dense-table tbody tr.completed-row {
          background: #f0fdf4;
          box-shadow: inset 3px 0 0 #16a34a;
        }

        .bin-dense-table tbody tr.locked-row {
          background: #f8fafc;
          opacity: 0.85;
          box-shadow: inset 3px 0 0 #e11d48;
        }

        .bin-dense-table tbody tr.locked-row:hover {
          background: #f1f5f9;
        }

        .bin-dense-table td {
          padding: 7px 10px;
          vertical-align: middle;
        }

        .fifo-rank-tag {
          font-size: 10px;
          font-weight: 700;
          color: #64748b;
          background: #f1f5f9;
          border: 1px solid #e2e8f0;
          border-radius: 4px;
          padding: 0 4px;
          line-height: 16px;
          flex-shrink: 0;
        }

        .btn-inline-copy {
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

        .btn-inline-copy:hover {
          background: #eff6ff;
          border-color: #bfdbfe;
          color: #1d4ed8;
        }

        .btn-inline-copy.copied {
          background: #dcfce7;
          border-color: #86efac;
          color: #15803d;
        }

        .btn-copy-table {
          height: 28px;
          padding: 0 10px;
          border-radius: 6px;
          font-size: 11.5px;
          font-weight: 700;
          display: inline-flex;
          align-items: center;
          gap: 5px;
          background: #ffffff;
          color: #334155;
          border: 1.5px solid #cbd5e1;
          cursor: pointer;
          transition: all 0.14s ease;
        }

        .btn-copy-table:hover:not(:disabled) {
          background: #f8fafc;
          border-color: #94a3b8;
          color: #0f172a;
        }

        .btn-copy-table.copied {
          background: #dcfce7;
          border-color: #86efac;
          color: #166534;
        }

        .btn-copy-table:disabled {
          opacity: 0.5;
          cursor: not-allowed;
        }

        .btn-row-copy {
          width: 30px;
          height: 30px;
          padding: 0;
          border-radius: 7px;
          display: inline-flex;
          align-items: center;
          justify-content: center;
          background: #ffffff;
          color: #475569;
          border: 1.5px solid #cbd5e1;
          cursor: pointer;
          transition: all 0.14s ease;
          flex-shrink: 0;
        }

        .btn-row-copy:hover {
          background: #eff6ff;
          border-color: #93c5fd;
          color: #1d4ed8;
        }

        .btn-row-copy.copied {
          background: #dcfce7;
          border-color: #86efac;
          color: #15803d;
        }

        .serial-chip {
          display: inline-flex;
          align-items: center;
          gap: 6px;
          background: #f1f5f9;
          border: 1px solid #e2e8f0;
          border-radius: 6px;
          padding: 3px 8px;
          font-size: 11px;
        }

        .serial-slot-tag {
          background: #0f172a;
          color: #ffffff;
          padding: 1px 5px;
          border-radius: 4px;
          font-size: 10px;
          font-weight: 700;
          letter-spacing: 0.2px;
        }

        .serial-num-text {
          font-family: monospace;
          font-weight: 700;
          color: #0f172a;
        }

        .bin-status-pill {
          display: inline-flex;
          align-items: center;
          gap: 4px;
          padding: 2px 8px;
          border-radius: 999px;
          font-size: 10.5px;
          font-weight: 700;
          white-space: nowrap;
        }

        .bin-status-pill.picked {
          background: #dcfce7;
          color: #166534;
          border: 1px solid #bbf7d0;
        }

        .bin-status-pill.selected {
          background: #dbeafe;
          color: #1e40af;
          border: 1px solid #93c5fd;
        }

        .bin-status-pill.partial {
          background: #fef3c7;
          color: #92400e;
          border: 1px solid #fde68a;
        }

        .bin-status-pill.picking {
          background: #eff6ff;
          color: #1d4ed8;
          border: 1px solid #bfdbfe;
        }

        .bin-status-pill.pending {
          background: #f8fafc;
          color: #64748b;
          border: 1px solid #e2e8f0;
        }

        .bin-status-pill.locked {
          background: #ffe4e6;
          color: #be123c;
          border: 1px solid #fda4af;
        }

        .btn-pick-bin {
          background: #d97706;
          color: #ffffff;
          border: none;
          padding: 6px 14px;
          border-radius: 6px;
          font-size: 12px;
          font-weight: 700;
          cursor: pointer;
          display: inline-flex;
          align-items: center;
          gap: 5px;
          transition: background 0.15s ease;
        }

        .btn-pick-bin:hover:not(:disabled) {
          background: #b45309;
        }

        .btn-pick-bin:disabled {
          opacity: 0.6;
          cursor: not-allowed;
        }

        .btn-row-pick {
          height: 30px;
          padding: 0 11px;
          border-radius: 7px;
          font-size: 11.5px;
          font-weight: 700;
          display: inline-flex;
          align-items: center;
          justify-content: center;
          gap: 5px;
          white-space: nowrap;
          cursor: pointer;
          border: 1.5px solid transparent;
          transition: all 0.14s ease;
        }

        .btn-row-pick.unchecked {
          background: #fffbeb;
          color: #b45309;
          border-color: #f59e0b;
        }

        .btn-row-pick.unchecked:hover:not(:disabled) {
          background: #d97706;
          border-color: #d97706;
          color: #ffffff;
        }

        .btn-row-pick.picking {
          background: #eff6ff;
          color: #1d4ed8;
          border-color: #93c5fd;
          cursor: wait;
        }

        .bin-bottom-action-bar.is-sticky {
          position: sticky;
          bottom: 8px;
          z-index: 5;
          box-shadow: 0 6px 18px rgba(15, 23, 42, 0.12);
        }

        .btn-pick-execute {
          background: linear-gradient(135deg, #d97706 0%, #b45309 100%);
          color: #ffffff;
          border: none;
          height: 48px;
          border-radius: 9px;
          font-size: 15px;
          font-weight: 700;
          cursor: pointer;
          display: flex;
          align-items: center;
          justify-content: center;
          gap: 8px;
          box-shadow: 0 2px 6px rgba(217, 119, 6, 0.25);
          transition: all 0.2s ease;
        }

        .btn-pick-execute:hover:not(:disabled) {
          background: linear-gradient(135deg, #b45309 0%, #92400e 100%);
          box-shadow: 0 4px 12px rgba(217, 119, 6, 0.35);
          transform: translateY(-1px);
        }

        .btn-pick-execute:disabled {
          opacity: 0.6;
          cursor: not-allowed;
        }

        .btn-finish-early {
          background: #ffffff;
          border: 1.5px solid #f59e0b;
          color: #b45309;
          padding: 8px 14px;
          border-radius: 8px;
          font-size: 13px;
          font-weight: 700;
          cursor: pointer;
          display: inline-flex;
          align-items: center;
          justify-content: center;
          gap: 6px;
          transition: all 0.15s ease;
        }

        .btn-finish-early:hover:not(:disabled) {
          background: #fffbeb;
          border-color: #d97706;
          color: #92400e;
        }
      `}</style>

      {/* Plan Summary Bar */}
      <div className="d-flex align-items-center justify-content-between pb-2 border-bottom flex-wrap gap-2">
        <div className="d-flex align-items-center gap-2">
          <Layers size={17} className="text-warning" />
          <strong style={{ fontSize: '13px', color: '#0f172a' }}>
            {title} ({plan.allocatedQuantity} Units in {plan.bins.length} {plan.bins.length === 1 ? 'Bin' : 'Bins'})
          </strong>
        </div>

        <div className="d-flex align-items-center gap-2 flex-wrap">
          <button
            type="button"
            className={`btn-copy-table ${copiedKey === 'table:all' ? 'copied' : ''}`}
            onClick={handleCopyAllBins}
            disabled={filteredPlanBins.length === 0}
            title={`Copy Bin ID, Qty & Serial Numbers for ${filteredPlanBins.length} displayed bin(s) (Excel/TSV format)`}
          >
            {copiedKey === 'table:all' ? <Check size={13} /> : <Copy size={13} />}
            <span>
              {copiedKey === 'table:all'
                ? `Copied ${filteredPlanBins.length} Bin${filteredPlanBins.length > 1 ? 's' : ''}!`
                : `Copy Table (${filteredPlanBins.length})`}
            </span>
          </button>

          <span className="badge bg-secondary-subtle text-secondary border" style={{ fontSize: '11px' }}>
            {Object.keys(pickedBins).length} / {plan.bins.length} Bins Picked
          </span>
        </div>
      </div>

      {/* Multi-Bin Search, Sort & Manual Selection Toolbar */}
      <div className="d-flex flex-column gap-2 p-2 bg-white rounded border">
        <div className="bin-controls-grid">
          <div className="field-input-box bin-controls-search" style={{ height: '32px' }}>
            <Search size={14} className="field-icon" />
            <input
              type="text"
              className="field-input"
              placeholder={`Search ${combinedPlanBins.length} bins by Bin ID, VLM, serial, or #slot...`}
              value={binSearchQuery}
              onChange={(e) => setBinSearchQuery(e.target.value)}
              style={{ height: '32px', fontSize: '12px' }}
            />
            {binSearchQuery && (
              <button
                type="button"
                className="btn btn-sm btn-link text-muted p-0 me-2"
                onClick={() => setBinSearchQuery('')}
                style={{ fontSize: '11px', textDecoration: 'none' }}
              >
                Clear
              </button>
            )}
          </div>

          {availableVlms.length > 0 && (
            <div className="d-inline-flex align-items-center gap-1">
              <MapPin size={13} color="#2563eb" />
              <select
                className="bin-sort-select"
                value={effectiveVlmFilter}
                onChange={(e) => setBinVlmFilter(e.target.value)}
                title="Filter bins by VLM Machine"
              >
                <option value="ALL">All VLMs ({availableVlms.length})</option>
                {availableVlms.map((item) => (
                  <option key={item.vlm} value={item.vlm}>
                    VLM {item.vlm} ({item.count})
                  </option>
                ))}
              </select>
            </div>
          )}

          <div className="d-inline-flex align-items-center gap-1">
            <ArrowUpDown size={13} color="#64748b" />
            <select
              className="bin-sort-select"
              value={binSortBy}
              onChange={(e) =>
                setBinSortBy(
                  e.target.value as 'FIFO' | 'QTY_DESC' | 'QTY_ASC' | 'HU_ASC' | 'VLM_ASC'
                )
              }
              title="Sort bins"
            >
              <option value="FIFO">{sortFifoLabel}</option>
              {availableVlms.length > 0 && (
                <option value="VLM_ASC">Sort: VLM Machine &amp; Location</option>
              )}
              <option value="QTY_DESC">Sort: Highest Qty First</option>
              <option value="QTY_ASC">Sort: Lowest Qty First</option>
              <option value="HU_ASC">Sort: Bin ID (A → Z)</option>
            </select>
          </div>

          <div className="bin-filter-pills" role="group" aria-label="Filter bins by status">
            {[
              { key: 'ALL' as const, label: `All (${combinedPlanBins.length})` },
              { key: 'UNPICKED' as const, label: `Pending (${planSelectionSummary.unpickedCount})` },
              { key: 'SELECTED' as const, label: `Selected (${planSelectionSummary.selectedBins.length})` },
              { key: 'PICKED' as const, label: `Picked (${planSelectionSummary.pickedCount})` },
              ...(planSelectionSummary.lockedCount > 0
                ? [{ key: 'LOCKED' as const, label: `In Use (${planSelectionSummary.lockedCount})` }]
                : []),
            ].map((pill) => (
              <button
                key={pill.key}
                type="button"
                className={`bin-filter-pill ${binStatusFilter === pill.key ? 'active' : ''}`}
                onClick={() => setBinStatusFilter(pill.key)}
              >
                {pill.label}
              </button>
            ))}
          </div>
        </div>

        <div className="d-flex align-items-center justify-content-between flex-wrap gap-2 pt-1 border-top">
          <div className="d-flex align-items-center gap-2 flex-wrap">
            <span className="text-muted" style={{ fontSize: '11.5px', fontWeight: 600 }}>
              Select up to {MAX_OPEN_LAYOUT_BINS} bins to open layout &amp; pick any bin in any order
            </span>

            {planSelectionSummary.visibleUnpickedLayoutCount > 0 && (
              <button
                type="button"
                className="btn btn-sm btn-outline-primary py-0 px-2"
                style={{ fontSize: '11px', height: '24px' }}
                onClick={() => onSelectNextTenBins(filteredPlanBins)}
                disabled={isProcessing}
                title={`Select up to ${MAX_OPEN_LAYOUT_BINS} unpicked bins from the current view`}
              >
                Select {Math.min(MAX_OPEN_LAYOUT_BINS, planSelectionSummary.visibleUnpickedLayoutCount)} Bins
              </button>
            )}

            {planSelectionSummary.selectedBins.length > 0 && (
              <button
                type="button"
                className="btn btn-sm btn-outline-secondary py-0 px-2"
                style={{ fontSize: '11px', height: '24px' }}
                onClick={onClearSelectedBins}
                disabled={isProcessing}
              >
                Clear
              </button>
            )}
          </div>

          <div className="d-flex align-items-center gap-2 flex-wrap">
            <div className="d-flex align-items-center gap-1" style={{ fontSize: '12px' }}>
              <span className="text-muted">Selected:</span>
              {planSelectionSummary.selectedBins.length > 0 ? (
                <span className="badge bg-primary text-white">
                  {planSelectionSummary.selectedBins.length} / {MAX_OPEN_LAYOUT_BINS} Bins ({planSelectionSummary.selectedUnitsCount} Units)
                </span>
              ) : (
                <span className="badge bg-secondary-subtle text-secondary border">
                  0 / {MAX_OPEN_LAYOUT_BINS} Bins
                </span>
              )}
            </div>

            {planSelectionSummary.selectedBins.length > 0 && !isSessionFinished && (
              <button
                type="button"
                className="btn-pick-bin"
                style={{ padding: '4px 11px', fontSize: '11.5px' }}
                onClick={() => onOpenSelectedBinsLayout(planSelectionSummary.selectedBins)}
                disabled={isProcessing}
              >
                <PackageMinus size={12} />
                <span>
                  Open Layout ({planSelectionSummary.selectedBins.length}{' '}
                  {planSelectionSummary.selectedBins.length === 1 ? 'Bin' : 'Bins'})
                </span>
              </button>
            )}
          </div>
        </div>

        {selectionLimitNotice && (
          <div
            className="px-2 py-1 rounded border d-flex align-items-center justify-content-between gap-2"
            style={{
              background: '#fffbeb',
              borderColor: '#fde68a',
              color: '#92400e',
              fontSize: '11.5px',
              fontWeight: 600,
            }}
          >
            <span>{selectionLimitNotice}</span>
            <button
              type="button"
              className="btn btn-sm btn-link p-0 text-warning-emphasis"
              onClick={onDismissSelectionLimitNotice}
              style={{ fontSize: '11px', textDecoration: 'none' }}
            >
              Dismiss
            </button>
          </div>
        )}
      </div>

      {/* Dense Bin Table */}
      <div className="bin-table-wrapper">
        <table className="bin-dense-table">
          <thead>
            <tr>
              <th style={{ width: '36px', textAlign: 'center' }} title={`Select up to ${MAX_OPEN_LAYOUT_BINS} bins to open layout`}>
                Sel
              </th>
              <th style={{ width: '176px' }}>Bin ID</th>
              <th style={{ width: '150px' }}>VLM / Location</th>
              <th style={{ width: '58px', textAlign: 'center' }}>Qty</th>
              <th>Serial Numbers &amp; Slots</th>
              <th style={{ width: '115px', textAlign: 'center' }}>Status</th>
              <th style={{ width: '52px', textAlign: 'center' }}>Copy</th>
              {showActionColumn && (
                <th style={{ width: '140px', textAlign: 'right' }}>Pick Action</th>
              )}
            </tr>
          </thead>
          <tbody>
            {filteredPlanBins.length === 0 && (
              <tr>
                <td colSpan={showActionColumn ? 8 : 7} className="text-center py-4 text-muted">
                  {binSearchQuery
                    ? `No bins match "${binSearchQuery}".`
                    : 'No bins match the selected filter.'}
                </td>
              </tr>
            )}
            {filteredPlanBins.map((bin: PickPlanBin) => {
              const fifoRank = fifoRankMap.get(bin.hu_id);
              const isPicked = fifoRank !== undefined && Boolean(pickedBins[bin.hu_id]);
              const otherLock = !isPicked ? getLockForBin(bin.hu_id) : null;
              const isLockedByOther = Boolean(otherLock);
              const lockOwnerName =
                otherLock?.locked_by_name || otherLock?.locked_by_user_id || 'Another user';
              const selectionIdx = selectedBinHuIds.indexOf(bin.hu_id);
              const isSelected = !isLockedByOther && selectionIdx >= 0;
              const hasLayout = isLayoutBinId(bin.hu_id);
              const atSelectionLimit =
                !isSelected && selectedBinHuIds.length >= MAX_OPEN_LAYOUT_BINS;
              const partialSerialSet = new Set(
                (partialPickedSerialsByBin[bin.hu_id] || []).map((s) => s.toUpperCase())
              );
              const partialPickedCount = bin.serials.filter((sn) =>
                partialSerialSet.has(sn.toUpperCase())
              ).length;
              const remainingQty = Math.max(0, bin.qty - partialPickedCount);
              const isCurrentlyPicking =
                isProcessing &&
                (isPickingBin === bin.hu_id || pickingBinHuIds.includes(bin.hu_id));
              const isExpanded = expandedBinHuIds.includes(bin.hu_id);
              const pickedData = pickedBins[bin.hu_id];
              const holdCount = bin.items.filter((it) => it.pick_status === 'HOLD').length;
              const rtnCount = bin.items.filter(
                (it) => it.pick_status !== 'HOLD' && it.process_status?.toUpperCase().includes('RTN')
              ).length;

              return (
                <tr
                  key={bin.hu_id}
                  className={`${
                    isPicked
                      ? 'completed-row'
                      : isLockedByOther
                      ? 'locked-row'
                      : isSelected || isCurrentlyPicking
                      ? 'active-row'
                      : ''
                  }`}
                  onClick={() => {
                    if (!isPicked && !isLockedByOther) onToggleBinSelect(bin.hu_id);
                  }}
                  style={{
                    cursor: !isPicked && !isLockedByOther && hasLayout ? 'pointer' : 'default',
                    userSelect: 'none',
                  }}
                >
                  <td style={{ textAlign: 'center' }}>
                    {!isPicked ? (
                      isLockedByOther ? (
                        <span
                          className="d-inline-flex align-items-center justify-content-center"
                          style={{ color: '#e11d48' }}
                          title={`Others working: ${lockOwnerName}`}
                        >
                          <Lock size={14} />
                        </span>
                      ) : hasLayout ? (
                        <div
                          onClick={(e) => {
                            e.stopPropagation();
                            onToggleBinSelect(bin.hu_id);
                          }}
                          style={{
                            cursor: atSelectionLimit ? 'not-allowed' : 'pointer',
                            opacity: atSelectionLimit ? 0.45 : 1,
                            display: 'inline-flex',
                          }}
                          title={
                            atSelectionLimit
                              ? `Max ${MAX_OPEN_LAYOUT_BINS} bins selected`
                              : isSelected
                              ? `Selected (#${selectionIdx + 1})`
                              : 'Select bin for layout'
                          }
                        >
                          {isSelected ? (
                            <CheckSquare size={16} className="text-primary" />
                          ) : (
                            <Square size={16} className="text-secondary" />
                          )}
                        </div>
                      ) : (
                        <span className="text-muted" style={{ fontSize: '10px' }} title="Outside bin">
                          —
                        </span>
                      )
                    ) : (
                      <Check size={14} className="text-success" />
                    )}
                  </td>

                  <td>
                    <div className="d-flex flex-column gap-1">
                      <div className="d-flex align-items-center gap-1">
                        {fifoRank ? (
                          <span className="fifo-rank-tag" title={`Priority #${fifoRank}`}>
                            #{fifoRank}
                          </span>
                        ) : (
                          <span
                            className="fifo-rank-tag"
                            style={{
                              background: '#ffe4e6',
                              color: '#be123c',
                              borderColor: '#fda4af',
                            }}
                            title={`Currently in use by ${lockOwnerName}`}
                          >
                            IN USE
                          </span>
                        )}
                        <Boxes size={13} className={isPicked ? 'text-success' : isSelected ? 'text-primary' : 'text-secondary'} />
                        <span className="fw-bold font-monospace text-dark" style={{ fontSize: '12px' }}>
                          {bin.hu_id === 'NO_BIN' ? 'Outside' : bin.hu_id}
                        </span>
                        <button
                          type="button"
                          className={`btn-inline-copy ${copiedKey === `bin:${bin.hu_id}` ? 'copied' : ''}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            handleCopyBinName(bin.hu_id);
                          }}
                          title={`Copy Bin ID (${bin.hu_id === 'NO_BIN' ? 'Outside' : bin.hu_id})`}
                          aria-label={`Copy Bin ID ${bin.hu_id === 'NO_BIN' ? 'Outside' : bin.hu_id}`}
                        >
                          {copiedKey === `bin:${bin.hu_id}` ? <Check size={11} /> : <Copy size={11} />}
                        </button>
                      </div>
                      {(holdCount > 0 || rtnCount > 0) && (
                        <div className="d-flex align-items-center gap-1 flex-wrap">
                          {holdCount > 0 && (
                            <span
                              className="badge"
                              style={{
                                fontSize: '9.5px',
                                padding: '1px 5px',
                                background: '#fef2f2',
                                color: '#b91c1c',
                                border: '1px solid #fecaca',
                                fontWeight: 700,
                              }}
                              title={`${holdCount} unit(s) in this bin are ON HOLD`}
                            >
                              {holdCount} HOLD
                            </span>
                          )}
                          {rtnCount > 0 && (
                            <span
                              className="badge"
                              style={{
                                fontSize: '9.5px',
                                padding: '1px 5px',
                                background: '#faf5ff',
                                color: '#7e22ce',
                                border: '1px solid #e9d5ff',
                                fontWeight: 700,
                              }}
                              title={`${rtnCount} Kanban Return unit(s)`}
                            >
                              {rtnCount} RTN
                            </span>
                          )}
                        </div>
                      )}
                    </div>
                  </td>

                  <td>
                    {bin.vlm_name || bin.location_code ? (
                      <div className="d-flex flex-column gap-0.5">
                        {bin.vlm_name && (
                          <div>
                            <span
                              className="badge d-inline-flex align-items-center gap-1"
                              style={{
                                fontSize: '11px',
                                padding: '2px 7px',
                                background: '#eff6ff',
                                color: '#1d4ed8',
                                border: '1px solid #bfdbfe',
                                fontWeight: 800,
                              }}
                              title={bin.location_code ? `VLM ${bin.vlm_name} (${bin.location_code})` : `VLM ${bin.vlm_name}`}
                            >
                              <MapPin size={10} />
                              <span>{bin.vlm_name}</span>
                            </span>
                          </div>
                        )}
                        {bin.location_code && (
                          <span
                            className="font-monospace text-muted"
                            style={{ fontSize: '10px', lineHeight: 1.25 }}
                            title={bin.location_code}
                          >
                            {bin.location_code}
                          </span>
                        )}
                      </div>
                    ) : (
                      <span className="text-muted" style={{ fontSize: '11px' }}>
                        —
                      </span>
                    )}
                  </td>

                  <td style={{ textAlign: 'center' }}>
                    <span className="badge bg-primary-subtle text-primary border border-primary-subtle">
                      {partialPickedCount > 0 && !isPicked ? `${remainingQty}/${bin.qty}` : bin.qty}
                    </span>
                  </td>

                  <td>
                    <div className="d-flex flex-wrap gap-1 align-items-center">
                      {(isExpanded ? bin.items : bin.items.slice(0, 6)).map((item: PickPlanItem) => {
                        const isHold = item.pick_status === 'HOLD';
                        const isRtn = item.process_status && item.process_status.toUpperCase().includes('RTN');
                        const isItemPicked = isPicked || partialSerialSet.has(item.serial_number.toUpperCase());
                        return (
                          <span
                            key={item.serial_number}
                            className={`serial-chip py-0 px-1 ${isHold ? 'border-danger' : isRtn ? 'border-purple' : ''}`}
                            style={{
                              fontSize: '10.5px',
                              ...(isItemPicked
                                ? { borderColor: '#86efac', backgroundColor: '#f0fdf4' }
                                : isHold
                                ? { borderColor: '#fca5a5', backgroundColor: '#fef2f2' }
                                : isRtn
                                ? { borderColor: '#d8b4fe', backgroundColor: '#faf5ff' }
                                : {}),
                            }}
                            title={
                              isItemPicked
                                ? 'Already picked'
                                : isHold
                                ? 'Serial is ON HOLD'
                                : isRtn
                                ? 'Kanban Return Unit'
                                : undefined
                            }
                          >
                            <span className="serial-slot-tag" style={{ fontSize: '9px', padding: '0 3px' }}>
                              {item.compartment_number ? `#${item.compartment_number}` : 'D'}
                            </span>
                            <span
                              className="serial-num-text"
                              style={{
                                color: isItemPicked
                                  ? '#15803d'
                                  : isHold
                                  ? '#b91c1c'
                                  : isRtn
                                  ? '#7e22ce'
                                  : undefined,
                                fontWeight: isHold || isRtn || isItemPicked ? 700 : undefined,
                                textDecoration: isItemPicked ? 'line-through' : undefined,
                              }}
                            >
                              {item.serial_number}
                              {isHold && ' (HOLD)'}
                              {!isHold && isRtn && ' (RTN)'}
                            </span>
                          </span>
                        );
                      })}

                      {bin.items.length > 6 && (
                        <button
                          type="button"
                          className="btn btn-sm btn-link p-0 text-muted d-inline-flex align-items-center gap-1"
                          style={{ fontSize: '10.5px', textDecoration: 'none' }}
                          onClick={(e) => {
                            e.stopPropagation();
                            toggleBinExpand(bin.hu_id);
                          }}
                        >
                          {isExpanded ? (
                            <>
                              <ChevronUp size={11} />
                              <span>Less</span>
                            </>
                          ) : (
                            <>
                              <ChevronDown size={11} />
                              <span>+{bin.items.length - 6} more</span>
                            </>
                          )}
                        </button>
                      )}
                    </div>
                  </td>

                  <td style={{ textAlign: 'center' }}>
                    {isPicked ? (
                      <span className="bin-status-pill picked">
                        <Check size={10} />
                        <span>Picked ({pickedData?.lineCount})</span>
                      </span>
                    ) : isLockedByOther ? (
                      <span
                        className="bin-status-pill locked"
                        title={`${lockOwnerName} is currently working on ${bin.hu_id}`}
                      >
                        <Lock size={10} />
                        <span>Working: {lockOwnerName}</span>
                      </span>
                    ) : isCurrentlyPicking ? (
                      <span className="bin-status-pill picking">
                        <Loader2 size={10} className="spin-animation" />
                        <span>Picking</span>
                      </span>
                    ) : isSelected ? (
                      <span className="bin-status-pill selected">
                        <CheckSquare size={10} />
                        <span>#{selectionIdx + 1} Selected</span>
                      </span>
                    ) : partialPickedCount > 0 ? (
                      <span className="bin-status-pill partial">
                        <span>{partialPickedCount}/{bin.qty} Done</span>
                      </span>
                    ) : (
                      <span className="bin-status-pill pending">
                        <span>Pending</span>
                      </span>
                    )}
                  </td>

                  <td style={{ textAlign: 'center', whiteSpace: 'nowrap' }}>
                    <button
                      type="button"
                      className={`btn-row-copy ${copiedKey === `row:${bin.hu_id}` ? 'copied' : ''}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        handleCopyBinRow(bin);
                      }}
                      title={`Copy Bin ID, Qty & all ${bin.items.length} Serial(s) for ${bin.hu_id === 'NO_BIN' ? 'Outside' : bin.hu_id}`}
                      aria-label={`Copy ${bin.hu_id} supply details`}
                    >
                      {copiedKey === `row:${bin.hu_id}` ? <Check size={13} /> : <Copy size={13} />}
                    </button>
                  </td>

                  {showActionColumn && (
                    <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                      <div className="d-inline-flex align-items-center justify-content-end gap-1">
                        {isCurrentlyPicking ? (
                          <button
                            type="button"
                            className="btn-row-pick picking"
                            disabled={true}
                          >
                            <Loader2 size={12} className="spin-animation" />
                            <span>Picking...</span>
                          </button>
                        ) : !isPicked && !hasLayout ? (
                          <button
                            type="button"
                            className="btn-row-pick unchecked"
                            onClick={(e) => {
                              e.stopPropagation();
                              onDirectPickBin(bin);
                            }}
                            disabled={isProcessing}
                            title="Pick outside/unassigned items directly"
                          >
                            <PackageMinus size={12} />
                            <span>{`Direct Pick (${remainingQty})`}</span>
                          </button>
                        ) : (
                          <span className="text-muted" style={{ fontSize: '11px' }}>—</span>
                        )}
                      </div>
                    </td>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {/* STICKY BOTTOM ACTION BAR: OPEN SELECTED BIN LAYOUTS (MAX 10 BINS) */}
      {planSelectionSummary.unpickedCount > 0 && !isSessionFinished && (
        planSelectionSummary.selectedBins.length > 0 ? (
          <div className="bin-bottom-action-bar is-sticky d-flex align-items-center justify-content-between p-2 rounded bg-white border mt-1 flex-wrap gap-2">
            <div className="d-flex align-items-center gap-2 flex-wrap">
              <span className="fw-bold text-dark" style={{ fontSize: '12.5px' }}>
                Selected ({planSelectionSummary.selectedBins.length}/{MAX_OPEN_LAYOUT_BINS}):
              </span>
              <div className="d-flex align-items-center gap-1 flex-wrap">
                {planSelectionSummary.selectedBins.slice(0, 4).map((b) => (
                  <span key={b.hu_id} className="badge bg-primary-subtle text-primary border border-primary-subtle font-monospace">
                    {b.hu_id} ({getRemainingBinSerials(b).length})
                  </span>
                ))}
                {planSelectionSummary.selectedBins.length > 4 && (
                  <span className="badge bg-primary text-white">
                    +{planSelectionSummary.selectedBins.length - 4} more
                  </span>
                )}
              </div>
            </div>

            <button
              type="button"
              className="btn-pick-execute"
              style={{ width: 'auto', minWidth: '250px', height: '42px', fontSize: '13px', padding: '0 16px' }}
              onClick={() => onOpenSelectedBinsLayout(planSelectionSummary.selectedBins)}
              disabled={isProcessing}
            >
              <PackageMinus size={16} />
              <span>
                {isProcessing
                  ? 'Opening Bin Layout...'
                  : `Open Layout (${planSelectionSummary.selectedBins.length} ${
                      planSelectionSummary.selectedBins.length === 1 ? 'Bin' : 'Bins'
                    } · ${planSelectionSummary.selectedUnitsCount} Units) →`}
              </span>
            </button>
          </div>
        ) : (
          <div className="d-flex align-items-center justify-content-between p-2 rounded bg-light border mt-1 flex-wrap gap-2">
            <div className="d-flex align-items-center gap-2 flex-wrap">
              <span className="fw-bold text-muted" style={{ fontSize: '12.5px' }}>
                Ready to Pick:
              </span>
              <span className="badge bg-secondary text-white">
                {planSelectionSummary.unpickedCount} Unpicked Bin{planSelectionSummary.unpickedCount > 1 ? 's' : ''}
              </span>
              <span className="text-muted" style={{ fontSize: '11.5px' }}>
                (Select up to {MAX_OPEN_LAYOUT_BINS} bins above, then open layout to pick any bin)
              </span>
            </div>

            <button
              type="button"
              className="btn btn-secondary disabled"
              style={{ width: 'auto', minWidth: '240px', height: '42px', fontSize: '13px', opacity: 0.65, cursor: 'not-allowed', padding: '0 16px' }}
              disabled={true}
            >
              <PackageMinus size={16} />
              <span>Select 1–{MAX_OPEN_LAYOUT_BINS} Bins to Open Layout</span>
            </button>
          </div>
        )
      )}

      {/* PARTIAL PICK ACTION ("Take Half Only") */}
      {sessionPickedSummary.units > 0 && !sessionPickedSummary.allDone && !isSessionFinished && (
        <div className="p-2 rounded bg-warning-subtle border border-warning-subtle d-flex flex-column gap-2 mt-1">
          <div className="d-flex align-items-center justify-content-between flex-wrap gap-2">
            <div>
              <div className="fw-bold text-dark" style={{ fontSize: '12px' }}>
                Taking half only? ({sessionPickedSummary.units} of {plan.allocatedQuantity} units picked)
              </div>
              <div className="text-muted" style={{ fontSize: '11px' }}>
                Stopping now keeps unpicked bins safe in Kardex with zero false Kanban-Out.
              </div>
            </div>

            <button
              type="button"
              className="btn-finish-early"
              onClick={() => onFinishEarly(sessionPickedSummary.units)}
              disabled={isProcessing}
            >
              <CheckCheck size={14} />
              <span>Finish Pick Session</span>
            </button>
          </div>
        </div>
      )}

      {/* ALL BINS COMPLETED OR USER FINISHED EARLY */}
      {(sessionPickedSummary.allDone || (isSessionFinished && sessionPickedSummary.units > 0)) && (
        <div className="p-3 rounded bg-success-subtle border border-success-subtle d-flex align-items-center justify-content-between flex-wrap gap-2 mt-1">
          <div>
            <div className="fw-bold text-success d-flex align-items-center gap-1" style={{ fontSize: '13px' }}>
              <CheckCircle2 size={16} /> Pick Session Finished!
            </div>
            <div className="text-muted" style={{ fontSize: '11.5px' }}>
              {sessionPickedSummary.units} units picked across {sessionPickedSummary.bins} bin(s).
              {!sessionPickedSummary.allDone && ' (Session ended early)'}
            </div>
          </div>

          <div className="d-flex align-items-center gap-2">
            {!sessionPickedSummary.allDone && (
              <button
                type="button"
                className="btn btn-sm btn-outline-success"
                onClick={onResumePicking}
              >
                Resume Picking
              </button>
            )}
            <button
              type="button"
              className="btn btn-sm btn-success d-inline-flex align-items-center gap-1"
              onClick={onResetWorkstation}
            >
              <span>Pick Next Model</span>
              <ArrowRight size={13} />
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
