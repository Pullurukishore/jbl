'use client';

import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { useRouter } from 'next/navigation';
import { useAuth } from '@/context/AuthContext';
import { TimelineProgress } from '@/components/shared/TimelineProgress';
import { Modal } from '@/components/shared/Modal';
import { BinAllocationPlanCard } from '@/components/pick/BinAllocationPlanCard';
import { connectSSE, connectPostSSE, apiGet, apiPost, apiPut } from '@/lib/api';
import {
  MAX_OPEN_LAYOUT_BINS,
  BinLockInfo,
  AvailableInventoryItem,
  PickPlanBin,
  PickPlanResponse,
  PickedBinRecord,
  BatchBinAllocation,
  isLayoutBinId,
  buildPickPlanFromItems,
  savePickWorkstationSession,
  loadPickWorkstationSession,
  clearPickWorkstationSession,
  cancelPendingLockRelease,
  scheduleLockRelease,
} from '@/lib/pickSession';
import { Log } from '@/types';
import {
  PackageMinus,
  Search,
  CheckCircle2,
  AlertCircle,
  RotateCcw,
  Minus,
  Plus,
  Barcode,
  Loader2,
  ArrowRight,
  MapPin,
  Check,
  Zap,
  ListChecks,
  CheckSquare,
  Square,
  Copy,
  Sliders,
  Edit2,
  Lock,
} from 'lucide-react';

const PICK_STEPS = [
  { key: 'FETCH_DETAILS', label: '1. Verify Stock & MES Status' },
  { key: 'CHECK_QTY', label: '2. Verify Required Quantity' },
  { key: 'CHECK_STATUS', label: '3. Update MES Kanban History' },
  { key: 'PICK_COMPLETED', label: '4. Complete Pick & Update Stock' },
];

const HARD_MAX_PICK_QUANTITY = 10000;

export default function PickWorkstationPage() {
  const router = useRouter();
  const { canPick, isAdmin, isLoading: authLoading } = useAuth();

  // Admin-configurable Max Pick Quantity (hard cap: 10,000)
  const [maxPickQuantity, setMaxPickQuantity] = useState<number>(HARD_MAX_PICK_QUANTITY);
  const maxPickQuantityRef = useRef<number>(HARD_MAX_PICK_QUANTITY);
  const [maxQtyUpdatedBy, setMaxQtyUpdatedBy] = useState<string | null>(null);
  const [isMaxQtyModalOpen, setIsMaxQtyModalOpen] = useState(false);
  const [maxQtyDraftInput, setMaxQtyDraftInput] = useState<string>(String(HARD_MAX_PICK_QUANTITY));
  const [maxQtyModalError, setMaxQtyModalError] = useState('');
  const [isSavingMaxQty, setIsSavingMaxQty] = useState(false);

  // Mode Selection: 'quick' (Auto FIFO by Quantity) vs 'select' (Select Specific Serials)
  const [pickMode, setPickMode] = useState<'quick' | 'select'>('quick');

  // ==========================================
  // MODE 1: Auto FIFO Pick by Quantity & Bin Allocation
  // ==========================================
  const [barcodeInput, setBarcodeInput] = useState('');
  const [detectedModel, setDetectedModel] = useState<string | null>(null);
  const [availableStock, setAvailableStock] = useState<number | null>(null);
  const [isCheckingStock, setIsCheckingStock] = useState(false);
  const [quantity, setQuantity] = useState<number>(1);
  const [quantityInput, setQuantityInput] = useState<string>('1');

  const [pickPlan, setPickPlan] = useState<PickPlanResponse | null>(null);
  const [isLoadingPlan, setIsLoadingPlan] = useState(false);
  const [pickedBins, setPickedBins] = useState<Record<string, PickedBinRecord>>({});
  const pickedBinsRef = useRef<Record<string, PickedBinRecord>>({});
  const [selectedBinHuIds, setSelectedBinHuIds] = useState<string[]>([]);
  const [partialPickedSerialsByBin, setPartialPickedSerialsByBin] = useState<Record<string, string[]>>({});
  const [isSessionFinished, setIsSessionFinished] = useState(false);

  // ==========================================
  // MODE 2: Select Specific Serials -> Bin Allocation & Layout
  // ==========================================
  const [selectModelInput, setSelectModelInput] = useState('');
  const [resolvedSelectModel, setResolvedSelectModel] = useState<string | null>(null);
  const [selectTargetQty, setSelectTargetQty] = useState<number>(1);
  const [selectTargetInput, setSelectTargetInput] = useState<string>('1');
  const [isLoadingInventory, setIsLoadingInventory] = useState(false);
  const [inventoryList, setInventoryList] = useState<AvailableInventoryItem[]>([]);
  const [selectedSerialNumbers, setSelectedSerialNumbers] = useState<string[]>([]);
  const [inventorySearch, setInventorySearch] = useState('');

  const [selectPickedBins, setSelectPickedBins] = useState<Record<string, PickedBinRecord>>({});
  const selectPickedBinsRef = useRef<Record<string, PickedBinRecord>>({});
  const [selectSelectedBinHuIds, setSelectSelectedBinHuIds] = useState<string[]>([]);
  const [selectPartialSerialsByBin, setSelectPartialSerialsByBin] = useState<Record<string, string[]>>({});
  const [selectSessionFinished, setSelectSessionFinished] = useState(false);

  // Shared UI & Direct Pick Execution State
  const [selectionLimitNotice, setSelectionLimitNotice] = useState('');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [isPickingBin, setIsPickingBin] = useState<string | null>(null);
  const [pickingBinHuIds, setPickingBinHuIds] = useState<string[]>([]);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);
  const [errorMsg, setErrorMsg] = useState('');
  const [logs, setLogs] = useState<Log[]>([]);
  const [isProcessing, setIsProcessing] = useState(false);
  const [isCompleted, setIsCompleted] = useState(false);
  const [completedInfo, setCompletedInfo] = useState<{
    lineCount?: number;
    label?: string;
  } | null>(null);

  // Multi-Operator Soft Bin Locks
  const [lockedBinsByOther, setLockedBinsByOther] = useState<Record<string, BinLockInfo>>({});
  const [lockedExternalBins, setLockedExternalBins] = useState<PickPlanBin[]>([]);

  // Refs
  const barcodeInputRef = useRef<HTMLInputElement>(null);
  const selectModelInputRef = useRef<HTMLInputElement>(null);
  const logsEndRef = useRef<HTMLDivElement>(null);
  const autoCheckTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const selectTargetQtyRef = useRef<number>(1);
  const copyTimerRef = useRef<NodeJS.Timeout | null>(null);
  const lastLoadedPlanKeyRef = useRef<string | null>(null);
  const isNavigatingToLayoutRef = useRef(false);
  const pickModeRef = useRef<'quick' | 'select'>('quick');
  const selectedBinHuIdsRef = useRef<string[]>([]);
  const selectSelectedBinHuIdsRef = useRef<string[]>([]);
  const inventoryListRef = useRef<AvailableInventoryItem[]>([]);
  const lockedBinsByOtherRef = useRef<Record<string, BinLockInfo>>({});

  useEffect(() => {
    pickModeRef.current = pickMode;
    selectedBinHuIdsRef.current = selectedBinHuIds;
    selectSelectedBinHuIdsRef.current = selectSelectedBinHuIds;
    inventoryListRef.current = inventoryList;
    lockedBinsByOtherRef.current = lockedBinsByOther;
  }, [pickMode, selectedBinHuIds, selectSelectedBinHuIds, inventoryList, lockedBinsByOther]);

  const getOtherLockForHuId = useCallback(
    (huId?: string | null, sourceMap?: Record<string, BinLockInfo>): BinLockInfo | null => {
      const key = String(huId || '').trim().toUpperCase();
      if (!key || key === 'NO_BIN') return null;
      const map = sourceMap || lockedBinsByOtherRef.current;
      return map[key] || null;
    },
    []
  );

  const applyOtherLockMap = useCallback((rawMap?: Record<string, BinLockInfo> | null) => {
    const normalized: Record<string, BinLockInfo> = {};
    if (rawMap && typeof rawMap === 'object') {
      for (const [k, v] of Object.entries(rawMap)) {
        if (!v) continue;
        const upper = String(v.hu_id || k).trim().toUpperCase();
        if (upper) normalized[upper] = v;
      }
    }
    lockedBinsByOtherRef.current = normalized;
    setLockedBinsByOther(normalized);

    if (Object.keys(normalized).length > 0) {
      setSelectedBinHuIds((prev) =>
        prev.some((id) => Boolean(normalized[id.toUpperCase()]))
          ? prev.filter((id) => !normalized[id.toUpperCase()])
          : prev
      );
      setSelectSelectedBinHuIds((prev) =>
        prev.some((id) => Boolean(normalized[id.toUpperCase()]))
          ? prev.filter((id) => !normalized[id.toUpperCase()])
          : prev
      );
      const currentInv = inventoryListRef.current;
      if (currentInv.length > 0) {
        const lockedSerialSet = new Set<string>();
        for (const item of currentInv) {
          const binId = item.handling_unit?.hu_id?.trim().toUpperCase();
          if (binId && normalized[binId]) {
            lockedSerialSet.add(item.serial_number.toUpperCase());
          }
        }
        if (lockedSerialSet.size > 0) {
          setSelectedSerialNumbers((prev) =>
            prev.some((sn) => lockedSerialSet.has(sn.toUpperCase()))
              ? prev.filter((sn) => !lockedSerialSet.has(sn.toUpperCase()))
              : prev
          );
        }
      }
    }
  }, []);

  const fetchActiveBinLocks = useCallback(async () => {
    try {
      const res = await apiGet<{ otherLockMap?: Record<string, BinLockInfo> }>('/pick/bin-locks');
      applyOtherLockMap(res?.otherLockMap || {});
    } catch {
      // Ignore polling failures when offline/reconnecting
    }
  }, [applyOtherLockMap]);

  const releaseSelectionLocks = useCallback(async (huIds?: string[]) => {
    try {
      const payload =
        huIds && huIds.length > 0
          ? { huIds: huIds.filter((id) => isLayoutBinId(id)) }
          : {};
      if (huIds && Array.isArray(payload.huIds) && payload.huIds.length === 0) return;
      await apiPost('/pick/bin-locks/release', payload);
    } catch {
      // Best-effort release
    }
  }, []);

  const acquireSelectionLocks = useCallback(
    async (
      huIds: string[],
      modelNum?: string | null,
      mode: 'select' | 'layout' = 'select'
    ): Promise<{ ok: boolean; error?: string }> => {
      const cleanIds = huIds.filter((id) => isLayoutBinId(id));
      if (cleanIds.length === 0) return { ok: true };
      try {
        await apiPost('/pick/bin-locks/acquire', {
          huIds: cleanIds,
          modelNumber: modelNum || null,
          mode,
        });
        return { ok: true };
      } catch (err: unknown) {
        await fetchActiveBinLocks();
        const message =
          err instanceof Error
            ? err.message
            : 'One or more selected bins are currently locked by another operator.';
        return { ok: false, error: message };
      }
    },
    [fetchActiveBinLocks]
  );

  const pruneAndReleaseUnrepresentedSelectBins = useCallback(
    (nextSerials: string[]) => {
      const currentSelectedBins = selectSelectedBinHuIdsRef.current;
      if (currentSelectedBins.length === 0) return;
      const serialSet = new Set(nextSerials.map((s) => s.toUpperCase()));
      const activeBins = new Set<string>();
      for (const item of inventoryListRef.current) {
        if (serialSet.has(item.serial_number.toUpperCase())) {
          const hu = item.handling_unit?.hu_id || 'NO_BIN';
          activeBins.add(hu);
        }
      }
      const removed = currentSelectedBins.filter((id) => !activeBins.has(id));
      if (removed.length > 0) {
        setSelectSelectedBinHuIds((prev) => prev.filter((id) => activeBins.has(id)));
        void releaseSelectionLocks(removed);
      }
    },
    [releaseSelectionLocks]
  );

  useEffect(() => {
    if (!authLoading && !canPick) {
      router.replace('/error/403');
    }
  }, [authLoading, canPick, router]);

  // Load configured Max Pick Quantity (Admin-controlled, 1 to 10,000)
  useEffect(() => {
    if (authLoading || !canPick) return;
    let cancelled = false;
    apiGet<{ maxQuantity?: number; updatedBy?: string | null }>('/pick/max-quantity')
      .then((res) => {
        if (cancelled) return;
        const raw = Number(res?.maxQuantity);
        const effective =
          Number.isInteger(raw) && raw >= 1 && raw <= HARD_MAX_PICK_QUANTITY
            ? raw
            : HARD_MAX_PICK_QUANTITY;
        maxPickQuantityRef.current = effective;
        setMaxPickQuantity(effective);
        setMaxQtyUpdatedBy(res?.updatedBy ?? null);
        setQuantity((prev) => {
          const clamped = Math.min(prev, effective);
          if (clamped !== prev) setQuantityInput(String(clamped));
          return clamped;
        });
        setSelectTargetQty((prev) => {
          const clamped = Math.min(prev, effective);
          selectTargetQtyRef.current = clamped;
          if (clamped !== prev) setSelectTargetInput(String(clamped));
          return clamped;
        });
        setSelectedSerialNumbers((prev) =>
          prev.length > effective ? prev.slice(0, effective) : prev
        );
      })
      .catch(() => {
        // Keep default 10,000 if endpoint is unavailable
      });
    return () => {
      cancelled = true;
    };
  }, [authLoading, canPick]);

  // Restore saved session (Mode 1 or Mode 2) when returning from bin layout workspace
  useEffect(() => {
    let cancelled = false;
    Promise.resolve().then(() => {
      if (cancelled) return;
      const saved = loadPickWorkstationSession();
      if (!saved) return;

      const restoredPicked = saved.pickedBins || {};
      const restoredPartial = saved.partialPickedSerialsByBin || {};
      const planBinIds = new Set(saved.pickPlan.bins.map((b) => b.hu_id));
      const restoredSelected = (saved.selectedBinHuIds || [])
        .filter((id) => planBinIds.has(id) && !restoredPicked[id] && isLayoutBinId(id))
        .slice(0, MAX_OPEN_LAYOUT_BINS);
      const allDone =
        saved.pickPlan.bins.length > 0 &&
        saved.pickPlan.bins.every((b) => Boolean(restoredPicked[b.hu_id]));

      if (saved.pickMode === 'select') {
        setPickMode('select');
        setSelectModelInput(saved.selectModelInput || '');
        setResolvedSelectModel(saved.resolvedSelectModel ?? null);
        const restoredTarget = Math.max(1, saved.selectTargetQty ?? 1);
        selectTargetQtyRef.current = restoredTarget;
        setSelectTargetQty(restoredTarget);
        setSelectTargetInput(String(restoredTarget));
        setInventoryList(saved.inventoryList || []);
        setSelectedSerialNumbers(saved.selectedSerialNumbers || []);
        selectPickedBinsRef.current = restoredPicked;
        setSelectPickedBins(restoredPicked);
        setSelectPartialSerialsByBin(restoredPartial);
        setSelectSelectedBinHuIds(restoredSelected);
        if (allDone) setSelectSessionFinished(true);
      } else {
        setPickMode('quick');
        setBarcodeInput(saved.barcodeInput);
        setDetectedModel(saved.detectedModel);
        setAvailableStock(saved.availableStock);
        setQuantity(saved.quantity);
        setQuantityInput(String(saved.quantity));
        setPickPlan(saved.pickPlan);
        setLockedExternalBins(saved.lockedExternalBins || []);
        pickedBinsRef.current = restoredPicked;
        setPickedBins(restoredPicked);
        setPartialPickedSerialsByBin(restoredPartial);
        setSelectedBinHuIds(restoredSelected);
        lastLoadedPlanKeyRef.current = `${saved.barcodeInput.trim().toUpperCase()}::${saved.quantity}`;
        if (allDone) {
          setIsSessionFinished(true);
          setIsCompleted(true);
        }
      }

      if (restoredSelected.length > 0 && !allDone) {
        const modelForRestore =
          saved.pickMode === 'select'
            ? saved.resolvedSelectModel || saved.selectModelInput
            : saved.detectedModel || saved.barcodeInput;
        void acquireSelectionLocks(restoredSelected, modelForRestore || null, 'select');
      } else {
        void fetchActiveBinLocks();
      }
    });
    return () => {
      cancelled = true;
    };
  }, [acquireSelectionLocks, fetchActiveBinLocks]);

  // Mount/unmount lifecycle: release select-time locks when navigating away from /app/pick
  // (skipped when intentionally navigating into /app/pick/batch)
  useEffect(() => {
    cancelPendingLockRelease();
    isNavigatingToLayoutRef.current = false;

    return () => {
      if (isNavigatingToLayoutRef.current) return;
      scheduleLockRelease(() => {
        void apiPost('/pick/bin-locks/release', {}).catch(() => {});
      });
    };
  }, []);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (pickMode === 'quick') {
      setTimeout(() => barcodeInputRef.current?.focus(), 100);
    } else {
      setTimeout(() => selectModelInputRef.current?.focus(), 100);
    }
  }, [pickMode]);

  useEffect(() => {
    if ((isProcessing || logs.length > 0) && logsEndRef.current) {
      logsEndRef.current.scrollIntoView({ behavior: 'smooth' });
    }
  }, [isProcessing, logs]);

  const handleResetAll = () => {
    clearPickWorkstationSession();
    lastLoadedPlanKeyRef.current = null;
    void releaseSelectionLocks();
    setLockedExternalBins([]);

    setBarcodeInput('');
    setDetectedModel(null);
    setAvailableStock(null);
    setIsCheckingStock(false);
    setQuantity(1);
    setQuantityInput('1');
    setPickPlan(null);
    setIsLoadingPlan(false);
    pickedBinsRef.current = {};
    setPickedBins({});
    setSelectedBinHuIds([]);
    setPartialPickedSerialsByBin({});
    setIsSessionFinished(false);

    setSelectModelInput('');
    setResolvedSelectModel(null);
    selectTargetQtyRef.current = 1;
    setSelectTargetQty(1);
    setSelectTargetInput('1');
    setInventoryList([]);
    setSelectedSerialNumbers([]);
    setInventorySearch('');
    selectPickedBinsRef.current = {};
    setSelectPickedBins({});
    setSelectSelectedBinHuIds([]);
    setSelectPartialSerialsByBin({});
    setSelectSessionFinished(false);

    setSelectionLimitNotice('');
    setCopiedKey(null);
    setIsPickingBin(null);
    setPickingBinHuIds([]);
    setFeedback(null);
    setErrorMsg('');
    setLogs([]);
    setIsProcessing(false);
    setIsCompleted(false);
    setCompletedInfo(null);

    if (pickMode === 'quick') {
      setTimeout(() => barcodeInputRef.current?.focus(), 50);
    } else {
      setTimeout(() => selectModelInputRef.current?.focus(), 50);
    }
  };

  // -------------------------------------------------------------
  // Mode 1: Automatic Background Stock Detection & Bin Allocation
  // -------------------------------------------------------------
  const fetchPickPlanInBackground = useCallback(async (raw: string, qty: number) => {
    const clean = raw.trim();
    if (!clean || clean.length < 2) {
      setDetectedModel(null);
      setAvailableStock(null);
      setPickPlan(null);
      return;
    }

    try {
      setIsCheckingStock(true);
      setIsLoadingPlan(true);

      const res = await apiPost<{
        resolvedModelNumber?: string;
        totalItems?: number;
        availableCount?: number;
        totalStockCount?: number;
        unlockedCount?: number;
        skippedLockedUnits?: number;
        lockedBins?: BinLockInfo[];
        data?: AvailableInventoryItem[];
        lockedData?: AvailableInventoryItem[];
      }>('/put/find-by-model-and-qty', {
        partNumber: clean,
        quantity: qty,
        page: 1,
        size: Math.min(maxPickQuantityRef.current, Math.max(1, qty)),
      });

      const totalItems = res?.totalItems ?? res?.availableCount ?? 0;
      const modelNum = res?.resolvedModelNumber || clean;
      const lockedRows = Array.isArray(res?.lockedData) ? res.lockedData : [];
      const extLockedBins =
        lockedRows.length > 0
          ? buildPickPlanFromItems(lockedRows, modelNum, lockedRows.length, lockedRows.length).bins
          : [];
      setDetectedModel(modelNum);
      setAvailableStock(totalItems);
      setLockedExternalBins(extLockedBins);
      void fetchActiveBinLocks();

      if (totalItems > 0 && qty > totalItems) {
        const clampedQty = Math.min(totalItems, maxPickQuantityRef.current);
        setQuantity(clampedQty);
        setQuantityInput(String(clampedQty));
      }

      if (totalItems > 0 && Array.isArray(res.data) && res.data.length > 0) {
        const candidates = res.data.slice(0, Math.max(1, qty));
        const plan = buildPickPlanFromItems(candidates, modelNum, qty, totalItems);
        setPickPlan(plan);
        lastLoadedPlanKeyRef.current = `${clean.toUpperCase()}::${qty}`;
        pickedBinsRef.current = {};
        setPickedBins({});
        setPartialPickedSerialsByBin({});
        setSelectionLimitNotice('');
        setIsSessionFinished(false);
        setSelectedBinHuIds([]);
        setPickingBinHuIds([]);
      } else if (extLockedBins.length > 0) {
        setPickPlan({
          resolvedModelNumber: modelNum,
          requestedQuantity: qty,
          totalAvailable: 0,
          allocatedQuantity: 0,
          bins: [],
          totalBins: 0,
        });
        lastLoadedPlanKeyRef.current = `${clean.toUpperCase()}::${qty}`;
        pickedBinsRef.current = {};
        setPickedBins({});
        setPartialPickedSerialsByBin({});
        setSelectionLimitNotice('');
        setIsSessionFinished(false);
        setSelectedBinHuIds([]);
        setPickingBinHuIds([]);
      } else {
        lastLoadedPlanKeyRef.current = null;
        setPickPlan(null);
        setSelectedBinHuIds([]);
        setPartialPickedSerialsByBin({});
        setSelectionLimitNotice('');
        setPickingBinHuIds([]);
      }
    } catch (err) {
      console.error('Error fetching stock plan:', err);
      lastLoadedPlanKeyRef.current = null;
      setAvailableStock(0);
      setPickPlan(null);
      setLockedExternalBins([]);
      setSelectedBinHuIds([]);
      setPartialPickedSerialsByBin({});
      setSelectionLimitNotice('');
      setPickingBinHuIds([]);
    } finally {
      setIsCheckingStock(false);
      setIsLoadingPlan(false);
    }
  }, [fetchActiveBinLocks]);

  const handleBarcodeInput = (val: string) => {
    clearPickWorkstationSession();
    lastLoadedPlanKeyRef.current = null;
    if (selectedBinHuIdsRef.current.length > 0) {
      void releaseSelectionLocks(selectedBinHuIdsRef.current);
    }
    setLockedExternalBins([]);
    setBarcodeInput(val);
    pickedBinsRef.current = {};
    setPickedBins({});
    setPartialPickedSerialsByBin({});
    setSelectedBinHuIds([]);
    setSelectionLimitNotice('');
    setIsSessionFinished(false);
    setIsCompleted(false);
    setFeedback(null);
    setErrorMsg('');
    if (autoCheckTimeoutRef.current) clearTimeout(autoCheckTimeoutRef.current);
    autoCheckTimeoutRef.current = setTimeout(() => {
      fetchPickPlanInBackground(val, quantity);
    }, 350);
  };

  const maxAllowedQty =
    availableStock !== null && availableStock > 0
      ? Math.min(maxPickQuantity, availableStock)
      : maxPickQuantity;

  const handleQuantityChange = useCallback(
    (newQty: number) => {
      clearPickWorkstationSession();
      lastLoadedPlanKeyRef.current = null;
      if (selectedBinHuIdsRef.current.length > 0) {
        void releaseSelectionLocks(selectedBinHuIdsRef.current);
      }
      const validQty = Math.max(1, Math.min(maxAllowedQty, newQty));
      setQuantity(validQty);
      setQuantityInput(String(validQty));
      pickedBinsRef.current = {};
      setPickedBins({});
      setPartialPickedSerialsByBin({});
      setSelectedBinHuIds([]);
      setSelectionLimitNotice('');
      setIsSessionFinished(false);
      setIsCompleted(false);
      if (barcodeInput.trim()) {
        if (autoCheckTimeoutRef.current) clearTimeout(autoCheckTimeoutRef.current);
        autoCheckTimeoutRef.current = setTimeout(() => {
          fetchPickPlanInBackground(barcodeInput, validQty);
        }, 250);
      }
    },
    [maxAllowedQty, barcodeInput, fetchPickPlanInBackground, releaseSelectionLocks]
  );

  const stepQuantity = (delta: number) => {
    const current = parseInt(quantityInput, 10) || quantity || 1;
    const next = Math.max(1, Math.min(maxAllowedQty, current + delta));
    handleQuantityChange(next);
  };

  const handleQuantityInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const rawVal = e.target.value;
    if (rawVal === '') {
      setQuantityInput('');
      return;
    }
    if (!/^\d*$/.test(rawVal)) return;

    let num = parseInt(rawVal, 10);
    if (isNaN(num)) return;

    if (num > maxPickQuantity) {
      num = maxPickQuantity;
    }
    if (availableStock !== null && availableStock > 0 && num > availableStock) {
      num = Math.min(maxPickQuantity, availableStock);
    }

    setQuantityInput(String(num));
    if (num >= 1) {
      handleQuantityChange(num);
    }
  };

  const handleQuantityInputBlur = () => {
    const num = parseInt(quantityInput, 10);
    if (isNaN(num) || num < 1) {
      setQuantityInput('1');
      handleQuantityChange(1);
    } else {
      const clamped = Math.max(1, Math.min(maxAllowedQty, num));
      setQuantityInput(String(clamped));
      if (clamped !== quantity) {
        handleQuantityChange(clamped);
      }
    }
  };

  const handleQuantityInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      handleQuantityInputBlur();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      stepQuantity(1);
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      stepQuantity(-1);
    }
  };

  // -------------------------------------------------------------
  // Mode 2: Auto-Load Inventory Checklist & Derived Selected-Bins Plan
  // -------------------------------------------------------------
  const loadInventoryAuto = useCallback(async (raw: string) => {
    const clean = raw.trim();
    if (!clean || clean.length < 2) {
      setInventoryList([]);
      setResolvedSelectModel(null);
      setSelectedSerialNumbers([]);
      selectPickedBinsRef.current = {};
      setSelectPickedBins({});
      setSelectPartialSerialsByBin({});
      setSelectSelectedBinHuIds([]);
      setSelectSessionFinished(false);
      return;
    }

    try {
      setIsLoadingInventory(true);
      setErrorMsg('');
      setFeedback(null);

      const res = await apiPost<{
        resolvedModelNumber?: string;
        data?: AvailableInventoryItem[];
      }>('/put/find-by-model-and-qty', {
        partNumber: clean,
        quantity: 0,
        page: 1,
        size: HARD_MAX_PICK_QUANTITY,
      });

      const model = res?.resolvedModelNumber || clean;
      setResolvedSelectModel(model);
      setSelectedSerialNumbers([]);
      selectPickedBinsRef.current = {};
      setSelectPickedBins({});
      setSelectPartialSerialsByBin({});
      setSelectSelectedBinHuIds([]);
      setSelectSessionFinished(false);

      if (res?.data && res.data.length > 0) {
        setInventoryList(res.data);
        const seedMap: Record<string, BinLockInfo> = {};
        for (const row of res.data) {
          if (row.bin_lock && !row.bin_lock.is_mine && row.bin_lock.hu_id) {
            seedMap[row.bin_lock.hu_id.toUpperCase()] = row.bin_lock;
          }
        }
        applyOtherLockMap(seedMap);
        void fetchActiveBinLocks();

        const eligibleCount = res.data.filter(
          (it) =>
            it.pick_status !== 'HOLD' &&
            !(it.bin_lock && !it.bin_lock.is_mine)
        ).length;
        const maxAllowed = Math.min(maxPickQuantityRef.current, Math.max(1, eligibleCount));
        const clampedTarget = Math.min(Math.max(1, selectTargetQtyRef.current), maxAllowed);
        selectTargetQtyRef.current = clampedTarget;
        setSelectTargetQty(clampedTarget);
        setSelectTargetInput(String(clampedTarget));
      } else {
        setInventoryList([]);
        selectTargetQtyRef.current = 1;
        setSelectTargetQty(1);
        setSelectTargetInput('1');
      }
    } catch {
      setInventoryList([]);
    } finally {
      setIsLoadingInventory(false);
    }
  }, [applyOtherLockMap, fetchActiveBinLocks]);

  const handleSelectModelInputChange = (val: string) => {
    clearPickWorkstationSession();
    if (selectSelectedBinHuIdsRef.current.length > 0) {
      void releaseSelectionLocks(selectSelectedBinHuIdsRef.current);
    }
    setSelectModelInput(val);
    if (autoCheckTimeoutRef.current) clearTimeout(autoCheckTimeoutRef.current);
    autoCheckTimeoutRef.current = setTimeout(() => {
      loadInventoryAuto(val);
    }, 400);
  };

  const eligibleInventoryCount = useMemo(
    () =>
      inventoryList.filter(
        (item) =>
          item.pick_status !== 'HOLD' &&
          !getOtherLockForHuId(item.handling_unit?.hu_id, lockedBinsByOther)
      ).length,
    [inventoryList, lockedBinsByOther, getOtherLockForHuId]
  );

  const maxSelectTargetQty = Math.min(
    maxPickQuantity,
    Math.max(1, eligibleInventoryCount || inventoryList.length)
  );

  const selectPickedSerialSet = useMemo(() => {
    const set = new Set<string>();
    Object.values(selectPickedBins).forEach((rec) =>
      rec.pickedSerials.forEach((s) => set.add(s.toUpperCase()))
    );
    Object.values(selectPartialSerialsByBin).forEach((arr) =>
      arr.forEach((s) => set.add(s.toUpperCase()))
    );
    return set;
  }, [selectPickedBins, selectPartialSerialsByBin]);

  const selectPickPlan = useMemo<PickPlanResponse | null>(() => {
    if (!resolvedSelectModel || selectedSerialNumbers.length === 0) return null;
    const selectedSet = new Set(selectedSerialNumbers.map((s) => s.toUpperCase()));
    const selectedItems = inventoryList.filter((it) =>
      selectedSet.has(it.serial_number.toUpperCase())
    );
    if (selectedItems.length === 0) return null;
    return buildPickPlanFromItems(
      selectedItems,
      resolvedSelectModel,
      selectedItems.length,
      inventoryList.length
    );
  }, [resolvedSelectModel, selectedSerialNumbers, inventoryList]);

  const effectiveSelectSelectedBinHuIds = useMemo(() => {
    if (!selectPickPlan) return [];
    const validIds = new Set(selectPickPlan.bins.map((b) => b.hu_id));
    return selectSelectedBinHuIds.filter(
      (id) => validIds.has(id) && !selectPickedBins[id]
    );
  }, [selectPickPlan, selectSelectedBinHuIds, selectPickedBins]);

  // Poll active bin locks every 4 seconds while a plan or serial list is visible
  const hasActiveWorkSurface = Boolean(pickPlan || selectPickPlan || inventoryList.length > 0);
  useEffect(() => {
    if (authLoading || !canPick || !hasActiveWorkSurface) return;
    let cancelled = false;
    Promise.resolve().then(() => {
      if (!cancelled) void fetchActiveBinLocks();
    });
    const interval = setInterval(() => {
      if (!cancelled) void fetchActiveBinLocks();
    }, 4000);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [authLoading, canPick, hasActiveWorkSurface, fetchActiveBinLocks]);

  // Heartbeat select-mode locks every 25s (keeps 2-min select lock alive while checked on /app/pick)
  const activeSelectedBinsForHeartbeat = useMemo(() => {
    return pickMode === 'quick' ? selectedBinHuIds : effectiveSelectSelectedBinHuIds;
  }, [pickMode, selectedBinHuIds, effectiveSelectSelectedBinHuIds]);

  const activeSelectedBinsKey = activeSelectedBinsForHeartbeat.join(',');
  const activeModelForHeartbeat =
    pickMode === 'quick'
      ? detectedModel || pickPlan?.resolvedModelNumber || barcodeInput.trim() || null
      : resolvedSelectModel || selectPickPlan?.resolvedModelNumber || selectModelInput.trim() || null;

  useEffect(() => {
    if (authLoading || !canPick || !activeSelectedBinsKey) return;
    const huIds = activeSelectedBinsKey.split(',').filter(Boolean);
    if (huIds.length === 0) return;

    const sendHeartbeat = async () => {
      try {
        const res = await apiPost<{ conflicts?: BinLockInfo[] }>('/pick/bin-locks/heartbeat', {
          huIds,
          modelNumber: activeModelForHeartbeat,
          mode: 'select',
        });
        if (res?.conflicts && res.conflicts.length > 0) {
          await fetchActiveBinLocks();
        }
      } catch {
        // Ignore transient heartbeat failures
      }
    };

    const timer = setInterval(() => {
      void sendHeartbeat();
    }, 25000);
    return () => clearInterval(timer);
  }, [authLoading, canPick, activeSelectedBinsKey, activeModelForHeartbeat, fetchActiveBinLocks]);

  const updateSelectTargetQty = (rawNext: number) => {
    const nextTarget = Math.max(1, Math.min(maxSelectTargetQty, rawNext));
    selectTargetQtyRef.current = nextTarget;
    setSelectTargetQty(nextTarget);
    setSelectTargetInput(String(nextTarget));
    setSelectedSerialNumbers((prev) => {
      const next = prev.length > nextTarget ? prev.slice(0, nextTarget) : prev;
      if (next.length !== prev.length) {
        pruneAndReleaseUnrepresentedSelectBins(next);
      }
      return next;
    });
  };

  const handleToggleSelectSerial = (item: AvailableInventoryItem) => {
    if (isProcessing) return;
    if (item.pick_status === 'HOLD') {
      setErrorMsg(`Serial ${item.serial_number} is ON HOLD in MES and cannot be picked.`);
      return;
    }
    const otherLock = getOtherLockForHuId(item.handling_unit?.hu_id);
    if (otherLock) {
      const owner = otherLock.locked_by_name || otherLock.locked_by_user_id || 'another operator';
      setErrorMsg(
        `Bin ${item.handling_unit?.hu_id} is currently being worked on by ${owner} — select serials from another bin.`
      );
      return;
    }
    if (selectPickedSerialSet.has(item.serial_number.toUpperCase())) {
      return;
    }
    setSelectSessionFinished(false);
    setErrorMsg('');
    setSelectedSerialNumbers((prev) => {
      if (prev.includes(item.serial_number)) {
        const next = prev.filter((s) => s !== item.serial_number);
        pruneAndReleaseUnrepresentedSelectBins(next);
        return next;
      }
      if (prev.length >= selectTargetQty) {
        return prev;
      }
      return [...prev, item.serial_number];
    });
  };

  const filteredInventory = useMemo(() => {
    if (!inventorySearch.trim()) return inventoryList;
    const query = inventorySearch.toLowerCase();
    return inventoryList.filter(
      (item) =>
        item.serial_number.toLowerCase().includes(query) ||
        (item.process_status && item.process_status.toLowerCase().includes(query)) ||
        (item.pick_status && item.pick_status.toLowerCase().includes(query)) ||
        (item.handling_unit?.hu_id && item.handling_unit.hu_id.toLowerCase().includes(query)) ||
        (item.handling_unit?.vlm_name && item.handling_unit.vlm_name.toLowerCase().includes(query)) ||
        (item.handling_unit?.location_code &&
          item.handling_unit.location_code.toLowerCase().includes(query)) ||
        (item.compartment?.compartment_number &&
          String(item.compartment.compartment_number).includes(query))
    );
  }, [inventoryList, inventorySearch]);

  const handleSelectFirstN = () => {
    if (isProcessing) return;
    setSelectSessionFinished(false);
    const toSelect = filteredInventory
      .filter(
        (item) =>
          item.pick_status !== 'HOLD' &&
          !getOtherLockForHuId(item.handling_unit?.hu_id) &&
          !selectPickedSerialSet.has(item.serial_number.toUpperCase())
      )
      .slice(0, selectTargetQty)
      .map((item) => item.serial_number);
    pruneAndReleaseUnrepresentedSelectBins(toSelect);
    setSelectedSerialNumbers(toSelect);
  };

  const handleDeselectAll = () => {
    if (isProcessing) return;
    if (selectSelectedBinHuIdsRef.current.length > 0) {
      void releaseSelectionLocks(selectSelectedBinHuIdsRef.current);
    }
    setSelectedSerialNumbers([]);
    setSelectSelectedBinHuIds([]);
    selectPickedBinsRef.current = {};
    setSelectPickedBins({});
    setSelectPartialSerialsByBin({});
    setSelectSessionFinished(false);
    setSelectionLimitNotice('');
  };

  // -------------------------------------------------------------
  // Shared Bin Selection & Open Layout Handlers (Mode 1 & Mode 2)
  // -------------------------------------------------------------
  const activePlan = pickMode === 'quick' ? pickPlan : selectPickPlan;
  const activePickedBins = pickMode === 'quick' ? pickedBins : selectPickedBins;
  const activePartialMap =
    pickMode === 'quick' ? partialPickedSerialsByBin : selectPartialSerialsByBin;

  const setActiveSelectedBinHuIds = (updater: (prev: string[]) => string[]) => {
    if (pickMode === 'quick') {
      setSelectedBinHuIds(updater);
    } else {
      setSelectSelectedBinHuIds(updater);
    }
  };

  const handleToggleBinSelect = async (huId: string) => {
    const pickedRef = pickMode === 'quick' ? pickedBinsRef.current : selectPickedBinsRef.current;
    if (pickedRef[huId] || isProcessing) return;
    if (!isLayoutBinId(huId)) {
      setSelectionLimitNotice(
        'Outside / unassigned units do not have a bin layout — use Direct Pick on that row.'
      );
      return;
    }

    const otherLock = getOtherLockForHuId(huId);
    if (otherLock) {
      const owner = otherLock.locked_by_name || otherLock.locked_by_user_id || 'another operator';
      setSelectionLimitNotice(`${huId} is currently being worked on by ${owner}.`);
      return;
    }

    if (pickMode === 'quick') setIsSessionFinished(false);
    else setSelectSessionFinished(false);

    const currentSelected =
      pickMode === 'quick' ? selectedBinHuIdsRef.current : selectSelectedBinHuIdsRef.current;

    if (currentSelected.includes(huId)) {
      setActiveSelectedBinHuIds((prev) => prev.filter((id) => id !== huId));
      setSelectionLimitNotice('');
      void releaseSelectionLocks([huId]);
      return;
    }

    if (currentSelected.length >= MAX_OPEN_LAYOUT_BINS) {
      setSelectionLimitNotice(
        `Maximum ${MAX_OPEN_LAYOUT_BINS} bins can be selected to open layout at once. Open these ${MAX_OPEN_LAYOUT_BINS} bins or uncheck one first.`
      );
      return;
    }

    const modelNum =
      pickMode === 'quick'
        ? detectedModel || pickPlan?.resolvedModelNumber || barcodeInput.trim()
        : resolvedSelectModel || selectPickPlan?.resolvedModelNumber || selectModelInput.trim();

    const lockRes = await acquireSelectionLocks([huId], modelNum, 'select');
    if (!lockRes.ok) {
      setSelectionLimitNotice(
        lockRes.error || `${huId} was just selected by another operator.`
      );
      return;
    }

    setActiveSelectedBinHuIds((prev) => {
      if (prev.includes(huId)) return prev;
      if (prev.length >= MAX_OPEN_LAYOUT_BINS) {
        void releaseSelectionLocks([huId]);
        return prev;
      }
      return [...prev, huId];
    });
    setSelectionLimitNotice('');
  };

  const handleSelectNextTenBins = async (visibleBins: PickPlanBin[]) => {
    if (!activePlan || isProcessing) return;
    const pickedRef = pickMode === 'quick' ? pickedBinsRef.current : selectPickedBinsRef.current;
    if (pickMode === 'quick') setIsSessionFinished(false);
    else setSelectSessionFinished(false);

    const prevSelected =
      pickMode === 'quick' ? selectedBinHuIdsRef.current : selectSelectedBinHuIdsRef.current;

    const candidates = visibleBins
      .filter(
        (b) =>
          !pickedRef[b.hu_id] &&
          isLayoutBinId(b.hu_id) &&
          !getOtherLockForHuId(b.hu_id)
      )
      .slice(0, MAX_OPEN_LAYOUT_BINS)
      .map((b) => b.hu_id);

    if (candidates.length === 0) {
      setSelectionLimitNotice(
        'All remaining bins in this view are currently being worked on by other operators.'
      );
      return;
    }

    const toRelease = prevSelected.filter((id) => !candidates.includes(id));
    if (toRelease.length > 0) {
      setActiveSelectedBinHuIds((prev) => prev.filter((id) => !toRelease.includes(id)));
      await releaseSelectionLocks(toRelease);
    }

    const modelNum =
      pickMode === 'quick'
        ? detectedModel || pickPlan?.resolvedModelNumber || barcodeInput.trim()
        : resolvedSelectModel || selectPickPlan?.resolvedModelNumber || selectModelInput.trim();

    const lockRes = await acquireSelectionLocks(candidates, modelNum, 'select');
    if (!lockRes.ok) {
      const retryCandidates = visibleBins
        .filter(
          (b) =>
            !pickedRef[b.hu_id] &&
            isLayoutBinId(b.hu_id) &&
            !getOtherLockForHuId(b.hu_id)
        )
        .slice(0, MAX_OPEN_LAYOUT_BINS)
        .map((b) => b.hu_id);

      if (retryCandidates.length > 0) {
        const retryRes = await acquireSelectionLocks(retryCandidates, modelNum, 'select');
        if (retryRes.ok) {
          setActiveSelectedBinHuIds(() => retryCandidates);
          setSelectionLimitNotice(
            `Skipped locked bin(s); selected ${retryCandidates.length} available bin(s).`
          );
          return;
        }
      }

      setSelectionLimitNotice(
        lockRes.error || 'One or more bins were locked by another operator.'
      );
      return;
    }

    setActiveSelectedBinHuIds(() => candidates);
    setSelectionLimitNotice('');
  };

  const handleClearSelectedBins = () => {
    if (isProcessing) return;
    const prevSelected =
      pickMode === 'quick' ? selectedBinHuIdsRef.current : selectSelectedBinHuIdsRef.current;
    setActiveSelectedBinHuIds(() => []);
    setSelectionLimitNotice('');
    if (prevSelected.length > 0) {
      void releaseSelectionLocks(prevSelected);
    }
  };

  // Direct SSE pick for NO_BIN / Outside units (no layout)
  const executeBinPick = (bin: PickPlanBin) => {
    if (isProcessing) return;
    const rawModel =
      pickMode === 'quick'
        ? detectedModel || barcodeInput.trim()
        : resolvedSelectModel || selectModelInput.trim();
    if (!rawModel) return;

    setLogs([]);
    setIsProcessing(true);
    setIsPickingBin(bin.hu_id);
    setPickingBinHuIds([bin.hu_id]);
    setErrorMsg('');
    setFeedback(null);

    const endpoint = `/pick/create/${encodeURIComponent(rawModel)}/${bin.qty}`;

    connectPostSSE(
      endpoint,
      { serials: bin.serials, skipFile: true },
      (data: unknown) => {
        if (!data || typeof data !== 'object') return;
        const payload = data as Log & {
          lineCount?: number;
          picked_serials?: string[];
        };
        setLogs((prev) => {
          const index = prev.findIndex((l) => l.activity === payload.activity);
          if (index >= 0) {
            const updated = [...prev];
            updated[index] = payload;
            return updated;
          }
          return [...prev, payload];
        });

        if (payload.status === 'FAILED') {
          setErrorMsg(payload.message || `Pick failed for Bin ${bin.hu_id}.`);
          setIsProcessing(false);
          setIsPickingBin(null);
          setPickingBinHuIds([]);
          return;
        }

        if (
          (payload.activity === 'PICK_COMPLETED' || payload.activity === 'FILE_GENERATED') &&
          payload.status === 'SUCCESS'
        ) {
          setIsProcessing(false);
          setIsPickingBin(null);
          setPickingBinHuIds([]);

          const result: PickedBinRecord = {
            fileName: null,
            pickId: payload.pick_id ?? null,
            lineCount: payload.lineCount || bin.qty,
            pickedSerials: payload.picked_serials || bin.serials,
            pickedAt: new Date().toLocaleTimeString(),
          };

          if (pickMode === 'quick') {
            const nextPickedBins = {
              ...pickedBinsRef.current,
              [bin.hu_id]: result,
            };
            pickedBinsRef.current = nextPickedBins;
            setPickedBins(nextPickedBins);
            setSelectedBinHuIds((prev) => prev.filter((id) => id !== bin.hu_id));
            if (pickPlan && pickPlan.bins.every((b) => Boolean(nextPickedBins[b.hu_id]))) {
              setIsCompleted(true);
              setIsSessionFinished(true);
            }
          } else {
            const nextPickedBins = {
              ...selectPickedBinsRef.current,
              [bin.hu_id]: result,
            };
            selectPickedBinsRef.current = nextPickedBins;
            setSelectPickedBins(nextPickedBins);
            setSelectSelectedBinHuIds((prev) => prev.filter((id) => id !== bin.hu_id));
            if (selectPickPlan && selectPickPlan.bins.every((b) => Boolean(nextPickedBins[b.hu_id]))) {
              setSelectSessionFinished(true);
            }
          }

          setFeedback({
            type: 'success',
            message: `${bin.hu_id === 'NO_BIN' ? 'Outside units' : `Bin ${bin.hu_id}`} successfully picked (${bin.qty} units). MES Kanban-Out completed.`,
          });
        }
      },
      (err) => {
        setIsProcessing(false);
        setIsPickingBin(null);
        setPickingBinHuIds([]);
        if (err?.message) setErrorMsg(err.message);
      },
      () => {
        setIsProcessing(false);
        setIsPickingBin(null);
        setPickingBinHuIds([]);
      }
    );
  };

  // Navigate to dedicated Bin Pick Layout workspace (1 to 10 selected bins, works for Mode 1 & Mode 2)
  const openSelectedBinsLayout = async (binsToOpen: PickPlanBin[]) => {
    if (isProcessing || binsToOpen.length === 0) return;

    const layoutBins = binsToOpen.filter((b) => isLayoutBinId(b.hu_id));
    if (layoutBins.length === 0) {
      if (binsToOpen.length === 1) {
        executeBinPick(binsToOpen[0]);
      }
      return;
    }

    const cappedBins = layoutBins.slice(0, MAX_OPEN_LAYOUT_BINS);
    const model =
      pickMode === 'quick'
        ? detectedModel || pickPlan?.resolvedModelNumber || barcodeInput.trim()
        : resolvedSelectModel || selectPickPlan?.resolvedModelNumber || selectModelInput.trim();

    const huIdsToLock = cappedBins.map((b) => b.hu_id);
    const lockRes = await acquireSelectionLocks(huIdsToLock, model, 'layout');
    if (!lockRes.ok) {
      setSelectionLimitNotice(
        lockRes.error ||
          'One or more selected bins are currently locked by another operator.'
      );
      return;
    }

    if (activePlan) {
      const rankMap = new Map(activePlan.bins.map((b, idx) => [b.hu_id, idx + 1]));
      const batchAllocations: Record<string, BatchBinAllocation> = {};

      for (const b of cappedBins) {
        const pickedSet = new Set(
          (activePartialMap[b.hu_id] || []).map((s) => s.toUpperCase())
        );
        const remainingSerials = b.serials.filter(
          (sn) => !pickedSet.has(sn.toUpperCase())
        );
        batchAllocations[b.hu_id] = {
          huId: b.hu_id,
          serials: remainingSerials.length > 0 ? remainingSerials : b.serials,
          qty: remainingSerials.length > 0 ? remainingSerials.length : b.qty,
          fifoRank: rankMap.get(b.hu_id),
        };
      }

      savePickWorkstationSession({
        pickMode,
        barcodeInput,
        detectedModel,
        availableStock,
        quantity,
        selectModelInput,
        resolvedSelectModel,
        selectTargetQty,
        inventoryList,
        selectedSerialNumbers,
        pickPlan: activePlan,
        lockedExternalBins: pickMode === 'quick' ? lockedExternalBins : [],
        pickedBins: activePickedBins,
        partialPickedSerialsByBin: activePartialMap,
        selectedBinHuIds: cappedBins.map((b) => b.hu_id),
        batchAllocations,
        updatedAt: Date.now(),
      });
    }

    isNavigatingToLayoutRef.current = true;
    const params = new URLSearchParams();
    params.set('bins', cappedBins.map((b) => b.hu_id).join(','));
    if (model) params.set('model', model);
    router.push(`/app/pick/batch?${params.toString()}`);
  };

  // Copy Bin ID helper
  const copyTextToClipboard = async (text: string, key: string) => {
    let copied = false;
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        copied = true;
      }
    } catch {
      copied = false;
    }

    if (!copied && typeof document !== 'undefined') {
      const textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.setAttribute('readonly', '');
      textarea.style.position = 'fixed';
      textarea.style.top = '-9999px';
      textarea.style.left = '-9999px';
      document.body.appendChild(textarea);
      textarea.select();
      try {
        copied = document.execCommand('copy');
      } catch {
        copied = false;
      }
      document.body.removeChild(textarea);
    }

    if (copied) {
      setCopiedKey(key);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopiedKey(null), 1800);
    } else {
      setErrorMsg('Clipboard copy failed in this browser.');
    }
  };

  const handleCopyBinName = (rawHuId: string, scopeKey?: string) => {
    const label = rawHuId === 'NO_BIN' ? 'Outside' : rawHuId;
    void copyTextToClipboard(label, scopeKey || `bin:${rawHuId}`);
  };

  const handleCopyFilteredInventory = () => {
    if (filteredInventory.length === 0) return;
    const cleanCell = (val: string) => val.replace(/[\t\r\n]+/g, ' ').trim();
    const header = 'Serial Number\tModel\tBin ID\tSlot\tStatus';
    const rows = filteredInventory.map((item) => {
      const binLabel = item.handling_unit?.hu_id || 'Outside';
      const slotLabel = item.compartment?.compartment_number
        ? `#${item.compartment.compartment_number}`
        : '-';
      const statusLabel = selectPickedSerialSet.has(item.serial_number.toUpperCase())
        ? 'PICKED'
        : item.pick_status === 'HOLD'
        ? 'HOLD'
        : item.process_status || 'AVAILABLE';
      return [
        cleanCell(item.serial_number),
        cleanCell(item.model_number || resolvedSelectModel || ''),
        cleanCell(binLabel),
        cleanCell(slotLabel),
        cleanCell(statusLabel),
      ].join('\t');
    });
    void copyTextToClipboard(`${header}\n${rows.join('\n')}`, 'm2:list');
  };

  const handleFinishEarly = (totalUnitsPicked: number) => {
    if (totalUnitsPicked === 0) {
      handleResetAll();
      return;
    }
    void releaseSelectionLocks();
    if (pickMode === 'quick') {
      setSelectedBinHuIds([]);
      setIsSessionFinished(true);
      setIsCompleted(true);
    } else {
      setSelectSelectedBinHuIds([]);
      setSelectSessionFinished(true);
    }
    setFeedback({
      type: 'success',
      message: `Pick session completed early: ${totalUnitsPicked} units picked from Kardex. Unpicked units remain safe in stock.`,
    });
  };

  // Mode 1 fallback direct auto-pick when plan is not loaded
  const handleExecuteQuickPick = (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    const raw = barcodeInput.trim();
    if (!raw || isProcessing) return;

    if (quantity <= 0) {
      setErrorMsg('Please enter a valid quantity to pick.');
      return;
    }

    const endpoint = `/pick/create/${encodeURIComponent(raw)}/${quantity}`;
    setLogs([]);
    setIsProcessing(true);
    setPickingBinHuIds([]);
    setIsCompleted(false);
    setCompletedInfo(null);
    setErrorMsg('');

    connectPostSSE(
      endpoint,
      { skipFile: true },
      (data: unknown) => {
        if (!data || typeof data !== 'object') return;
        const payload = data as Log & { lineCount?: number };
        setLogs((prev) => {
          const index = prev.findIndex((l) => l.activity === payload.activity);
          if (index >= 0) {
            const updated = [...prev];
            updated[index] = payload;
            return updated;
          }
          return [...prev, payload];
        });
        if (payload.status === 'FAILED') {
          setErrorMsg(payload.message || 'Pick process failed.');
          setIsProcessing(false);
        }
        if (
          (payload.activity === 'PICK_COMPLETED' || payload.activity === 'FILE_GENERATED') &&
          payload.status === 'SUCCESS'
        ) {
          setIsProcessing(false);
          setIsCompleted(true);
          setIsSessionFinished(true);
          setCompletedInfo({
            lineCount: payload.lineCount || quantity,
            label: `${quantity} units of ${detectedModel || raw}`,
          });
        }
      },
      (err) => {
        setIsProcessing(false);
        if (err instanceof Error && err.message) setErrorMsg(err.message);
      },
      () => {
        setIsProcessing(false);
      }
    );
  };

  // Admin Max Pick Quantity Modal handlers
  const openMaxQtyModal = () => {
    if (!isAdmin || isProcessing) return;
    setMaxQtyDraftInput(String(maxPickQuantity));
    setMaxQtyModalError('');
    setIsMaxQtyModalOpen(true);
  };

  const handleMaxQtyDraftChange = (rawVal: string) => {
    if (rawVal === '') {
      setMaxQtyDraftInput('');
      setMaxQtyModalError(
        `Enter a whole number between 1 and ${HARD_MAX_PICK_QUANTITY.toLocaleString()}.`
      );
      return;
    }
    if (!/^\d*$/.test(rawVal)) return;
    setMaxQtyDraftInput(rawVal);
    const parsed = parseInt(rawVal, 10);
    if (isNaN(parsed) || parsed < 1) {
      setMaxQtyModalError('Max quantity must be at least 1.');
    } else if (parsed > HARD_MAX_PICK_QUANTITY) {
      setMaxQtyModalError(
        `Maximum allowed limit is ${HARD_MAX_PICK_QUANTITY.toLocaleString()}.`
      );
    } else {
      setMaxQtyModalError('');
    }
  };

  const handleSaveMaxQuantity = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (!isAdmin || isSavingMaxQty) return;

    const clean = maxQtyDraftInput.trim();
    if (!/^\d+$/.test(clean)) {
      setMaxQtyModalError(
        `Enter a whole number between 1 and ${HARD_MAX_PICK_QUANTITY.toLocaleString()}.`
      );
      return;
    }
    const parsed = parseInt(clean, 10);
    if (isNaN(parsed) || parsed < 1 || parsed > HARD_MAX_PICK_QUANTITY) {
      setMaxQtyModalError(
        `Max quantity must be between 1 and ${HARD_MAX_PICK_QUANTITY.toLocaleString()}.`
      );
      return;
    }

    try {
      setIsSavingMaxQty(true);
      setMaxQtyModalError('');
      const res = await apiPut<{
        maxQuantity: number;
        updatedBy?: string | null;
      }>('/pick/max-quantity', { maxQuantity: parsed });

      const savedMax =
        Number.isInteger(res?.maxQuantity) &&
        res.maxQuantity >= 1 &&
        res.maxQuantity <= HARD_MAX_PICK_QUANTITY
          ? res.maxQuantity
          : parsed;

      maxPickQuantityRef.current = savedMax;
      setMaxPickQuantity(savedMax);
      setMaxQtyUpdatedBy(res?.updatedBy ?? null);

      if (quantity > savedMax) {
        handleQuantityChange(savedMax);
      }

      const nextSelectCap = Math.min(savedMax, Math.max(1, eligibleInventoryCount || inventoryList.length));
      if (selectTargetQtyRef.current > nextSelectCap) {
        selectTargetQtyRef.current = nextSelectCap;
        setSelectTargetQty(nextSelectCap);
        setSelectTargetInput(String(nextSelectCap));
        setSelectedSerialNumbers((prev) =>
          prev.length > nextSelectCap ? prev.slice(0, nextSelectCap) : prev
        );
      }

      setIsMaxQtyModalOpen(false);
      setFeedback({
        type: 'success',
        message: `Max pick quantity updated to ${savedMax.toLocaleString()} (allowed range: 1 – ${HARD_MAX_PICK_QUANTITY.toLocaleString()}).`,
      });
    } catch (err: unknown) {
      const msg =
        err instanceof Error ? err.message : 'Failed to update Max Pick Quantity.';
      setMaxQtyModalError(msg);
    } finally {
      setIsSavingMaxQty(false);
    }
  };

  // Ensure `connectSSE` remains unused-free if not needed
  void connectSSE;

  return (
    <div className="pick-page-layout">
      <style jsx>{`
        .pick-page-layout {
          width: 100%;
          display: flex;
          flex-direction: column;
          gap: 1.25rem;
          min-height: calc(100vh - 90px);
        }

        .workstation-header {
          background: #ffffff;
          border: 1px solid #e2e8f0;
          border-radius: 12px;
          padding: 12px 18px;
          display: flex;
          align-items: center;
          justify-content: space-between;
          flex-wrap: wrap;
          gap: 12px;
          box-shadow: 0 1px 3px rgba(0, 0, 0, 0.04);
        }

        .header-left {
          display: flex;
          align-items: center;
          gap: 12px;
          min-width: 0;
        }

        .header-right-controls {
          display: flex;
          align-items: center;
          gap: 10px;
          flex-wrap: wrap;
        }

        .header-icon {
          width: 42px;
          height: 42px;
          border-radius: 10px;
          background: rgba(245, 158, 11, 0.14);
          color: #d97706;
          border: 1px solid rgba(245, 158, 11, 0.3);
          display: flex;
          align-items: center;
          justify-content: center;
        }

        .header-title {
          font-size: 18px;
          font-weight: 800;
          color: #0f172a;
          margin: 0;
        }

        .header-sub {
          font-size: 12.5px;
          color: #64748b;
          margin-top: 2px;
        }

        @media (max-width: 640px) {
          .workstation-header {
            padding: 10px 14px;
            flex-direction: column;
            align-items: flex-start;
            gap: 8px;
          }
          .panel-card {
            padding: 1rem 0.85rem !important;
          }
        }

        .panel-card {
          background: #ffffff;
          border: 1px solid #e2e8f0;
          border-radius: 12px;
          padding: 1.25rem;
          display: flex;
          flex-direction: column;
          gap: 1.15rem;
          box-shadow: 0 1px 3px rgba(0, 0, 0, 0.04);
        }

        .mode-toggle-bar {
          display: inline-flex;
          align-items: center;
          background: #f1f5f9;
          border: 1px solid #e2e8f0;
          padding: 3px;
          border-radius: 9px;
          gap: 3px;
        }

        .mode-tab-btn {
          border: none;
          background: transparent;
          padding: 6px 12px;
          border-radius: 7px;
          font-size: 12.5px;
          font-weight: 700;
          color: #64748b;
          cursor: pointer;
          display: inline-flex;
          align-items: center;
          justify-content: center;
          gap: 6px;
          white-space: nowrap;
          transition: all 0.15s ease;
        }

        .mode-tab-btn.active {
          background: #ffffff;
          color: #0f172a;
          box-shadow: 0 1px 3px rgba(0, 0, 0, 0.08);
        }

        .field-label {
          display: block;
          font-size: 12px;
          font-weight: 600;
          color: #475569;
          margin-bottom: 5px;
        }

        .field-input-box {
          position: relative;
          display: flex;
          align-items: center;
        }

        .field-input {
          width: 100%;
          height: 44px;
          border: 1.5px solid #e2e8f0;
          border-radius: 8px;
          padding: 0 12px 0 38px;
          font-size: 14.5px;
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
          left: 12px;
          color: #94a3b8;
        }

        .scan-qty-grid {
          display: grid;
          grid-template-columns: minmax(220px, 1fr) auto;
          gap: 1rem;
          align-items: start;
        }

        @media (max-width: 960px) {
          .scan-qty-grid {
            grid-template-columns: 1fr;
          }
        }

        .stepper-box {
          display: flex;
          align-items: center;
          border: 1.5px solid #e2e8f0;
          border-radius: 8px;
          height: 44px;
          overflow: hidden;
          background: #ffffff;
          transition: border-color 0.15s ease, box-shadow 0.15s ease;
        }

        .stepper-box:focus-within {
          border-color: #2563eb;
          box-shadow: 0 0 0 3px rgba(37, 99, 235, 0.14);
        }

        .stepper-btn {
          width: 40px;
          height: 100%;
          background: #f8fafc;
          border: none;
          color: #64748b;
          display: flex;
          align-items: center;
          justify-content: center;
          cursor: pointer;
          transition: all 0.12s ease;
          user-select: none;
        }

        .stepper-btn:hover:not(:disabled) {
          background: #e2e8f0;
          color: #0f172a;
        }

        .stepper-btn:disabled {
          opacity: 0.35;
          cursor: not-allowed;
        }

        .stepper-input {
          flex: 1;
          width: 100%;
          border: none;
          text-align: center;
          font-size: 16px;
          font-weight: 800;
          color: #0f172a;
          outline: none;
          -moz-appearance: textfield;
        }

        .stepper-input::-webkit-outer-spin-button,
        .stepper-input::-webkit-inner-spin-button {
          -webkit-appearance: none;
          margin: 0;
        }

        .preset-chip {
          padding: 4px 9px;
          border-radius: 6px;
          border: 1px solid #e2e8f0;
          background: #f8fafc;
          font-size: 11.5px;
          font-weight: 700;
          color: #475569;
          cursor: pointer;
        }

        .preset-chip:hover {
          background: #e2e8f0;
        }

        .preset-chip.selected {
          background: #d97706;
          color: #ffffff;
          border-color: #d97706;
        }

        .inventory-table-container {
          max-height: 280px;
          overflow-y: auto;
          border: 1px solid #e2e8f0;
          border-radius: 8px;
          background: #ffffff;
        }

        .inventory-row {
          display: flex;
          align-items: center;
          padding: 8px 12px;
          border-bottom: 1px solid #f1f5f9;
          gap: 10px;
          font-size: 12.5px;
          cursor: pointer;
          transition: background 0.1s ease;
        }

        .inventory-row:hover {
          background: #f8fafc;
        }

        .inventory-row.selected {
          background: #fffbeb;
          border-left: 3px solid #d97706;
        }

        .inventory-row.picked-done {
          background: #f0fdf4;
          border-left: 3px solid #16a34a;
          cursor: default;
        }

        .inventory-row.limit-disabled {
          opacity: 0.55;
          cursor: not-allowed;
        }

        .inventory-row.limit-disabled:hover {
          background: transparent;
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
          width: 100%;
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

        .success-banner {
          background: #f0fdf4;
          border: 1px solid #bbf7d0;
          border-radius: 10px;
          padding: 1rem 1.2rem;
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 14px;
          flex-wrap: wrap;
        }

        .success-btn {
          background: #16a34a;
          color: #ffffff;
          border: none;
          padding: 7px 15px;
          border-radius: 7px;
          font-size: 13px;
          font-weight: 600;
          cursor: pointer;
          display: inline-flex;
          align-items: center;
          gap: 6px;
        }
      `}</style>

      {/* Top Header */}
      <div className="workstation-header">
        <div className="header-left">
          <div className="header-icon">
            <PackageMinus size={22} />
          </div>
          <div>
            <h1 className="header-title">PICK Workstation</h1>
            <div className="header-sub">
              Select up to {MAX_OPEN_LAYOUT_BINS} bins in Auto FIFO or Specific Serials mode and open Bin Layout
            </div>
          </div>
        </div>

        <div className="header-right-controls">
          {/* Mode Switcher */}
          <div className="mode-toggle-bar" role="tablist" aria-label="Pick Mode">
            <button
              type="button"
              role="tab"
              aria-selected={pickMode === 'quick'}
              className={`mode-tab-btn ${pickMode === 'quick' ? 'active' : ''}`}
              onClick={() => {
                if (pickMode !== 'quick' && selectSelectedBinHuIdsRef.current.length > 0) {
                  void releaseSelectionLocks(selectSelectedBinHuIdsRef.current);
                  setSelectSelectedBinHuIds([]);
                }
                setPickMode('quick');
                setFeedback(null);
                setErrorMsg('');
                setSelectionLimitNotice('');
                setLogs([]);
                setIsCompleted(false);
                setCompletedInfo(null);
              }}
              disabled={isProcessing}
            >
              <Zap size={14} className={pickMode === 'quick' ? 'text-warning' : 'text-muted'} />
              <span>Auto Pick (FIFO by Qty)</span>
            </button>

            <button
              type="button"
              role="tab"
              aria-selected={pickMode === 'select'}
              className={`mode-tab-btn ${pickMode === 'select' ? 'active' : ''}`}
              onClick={() => {
                if (pickMode !== 'select' && selectedBinHuIdsRef.current.length > 0) {
                  void releaseSelectionLocks(selectedBinHuIdsRef.current);
                  setSelectedBinHuIds([]);
                }
                setPickMode('select');
                setFeedback(null);
                setErrorMsg('');
                setSelectionLimitNotice('');
                setLogs([]);
                setIsCompleted(false);
                setCompletedInfo(null);
              }}
              disabled={isProcessing}
            >
              <ListChecks size={14} className={pickMode === 'select' ? 'text-primary' : 'text-muted'} />
              <span>Select Specific Serials</span>
            </button>
          </div>

          {isAdmin && (
            <button
              type="button"
              className="btn btn-outline-primary btn-sm d-inline-flex align-items-center gap-1"
              onClick={openMaxQtyModal}
              disabled={isProcessing}
              style={{ fontSize: '12px', height: '36px', fontWeight: 600 }}
              title={`Admin Only: Change Max Pick Quantity (1 to ${HARD_MAX_PICK_QUANTITY.toLocaleString()})`}
            >
              <Sliders size={13} />
              <span>Max Qty: {maxPickQuantity.toLocaleString()}</span>
            </button>
          )}

          <button
            type="button"
            className="btn btn-outline-secondary btn-sm d-inline-flex align-items-center gap-1"
            onClick={handleResetAll}
            disabled={isProcessing}
            style={{ fontSize: '12px', height: '36px' }}
          >
            <RotateCcw size={12} />
            <span>Reset Workstation</span>
          </button>
        </div>
      </div>

      {/* Full-Width Single Panel */}
      <div className="panel-card">
        {feedback && (
          <div
            style={{
              fontSize: '12.5px',
              padding: '8px 12px',
              borderRadius: '7px',
              background: feedback.type === 'success' ? '#f0fdf4' : '#fef2f2',
              border: `1px solid ${feedback.type === 'success' ? '#bbf7d0' : '#fecaca'}`,
              color: feedback.type === 'success' ? '#15803d' : '#991b1b',
              display: 'flex',
              alignItems: 'center',
              gap: '8px',
            }}
          >
            {feedback.type === 'success' ? <Check size={14} /> : <AlertCircle size={14} />}
            <span>{feedback.message}</span>
          </div>
        )}

        {errorMsg && (
          <div
            style={{
              background: '#fef2f2',
              border: '1px solid #fecaca',
              borderRadius: '8px',
              padding: '8px 12px',
              display: 'flex',
              alignItems: 'center',
              gap: '8px',
              color: '#991b1b',
              fontSize: '12.5px',
            }}
          >
            <AlertCircle size={16} className="flex-shrink-0" />
            <div className="flex-1">
              <strong>Error: </strong> {errorMsg}
            </div>
            <button
              type="button"
              className="btn btn-sm btn-outline-danger ms-auto"
              style={{ fontSize: '11.5px', padding: '2px 8px' }}
              onClick={() => setErrorMsg('')}
            >
              Dismiss
            </button>
          </div>
        )}

        {pickMode === 'quick' && !pickPlan && isCompleted && completedInfo && (
          <div className="success-banner">
            <div className="d-flex align-items-center gap-3">
              <CheckCircle2 size={24} className="text-success flex-shrink-0" />
              <div>
                <div className="fw-bold text-dark" style={{ fontSize: '13.5px' }}>
                  Pick Completed Successfully!
                </div>
                <div style={{ fontSize: '12px', color: '#15803d' }}>
                  Confirmed{' '}
                  <strong>
                    {completedInfo.lineCount || 1} unit{(completedInfo.lineCount || 1) > 1 ? 's' : ''}
                  </strong>{' '}
                  ({completedInfo.label}) and updated MES Kanban-Out.
                </div>
              </div>
            </div>
            <button type="button" className="success-btn" onClick={handleResetAll}>
              <span>Pick Next</span>
              <ArrowRight size={14} />
            </button>
          </div>
        )}

        {(isProcessing || logs.length > 0) && (
          <div className="p-3 rounded border bg-light d-flex flex-column gap-2">
            <div className="d-flex align-items-center justify-content-between">
              <strong style={{ fontSize: '13px', color: '#0f172a' }}>
                Direct Pick Validation Progress
              </strong>
              {isProcessing && (
                <span className="badge bg-primary-subtle text-primary border border-primary-subtle d-inline-flex align-items-center gap-1">
                  <Loader2 size={11} className="spin-animation" /> Processing
                </span>
              )}
            </div>
            <TimelineProgress logs={logs} steps={PICK_STEPS} isProcessing={isProcessing} />
            <div ref={logsEndRef} />
          </div>
        )}

        {/* =========================================================================
            MODE 1: AUTO PICK (FIFO BY QUANTITY) - MULTI-BIN LAYOUT FLOW
           ========================================================================= */}
        {pickMode === 'quick' && (
          <div className="d-flex flex-column gap-3">
            <div className="scan-qty-grid">
              <div>
                <div
                  className="d-flex justify-content-between align-items-center mb-1"
                  style={{ minHeight: '22px' }}
                >
                  <label className="field-label mb-0">Scan Model Number or Serial Number</label>
                  {isCheckingStock && (
                    <span
                      className="text-muted d-flex align-items-center gap-1"
                      style={{ fontSize: '11px' }}
                    >
                      <Loader2 size={11} className="spin-animation" /> Checking stock &amp; bins...
                    </span>
                  )}
                  {availableStock !== null && !isCheckingStock && (
                    <span
                      className={`badge ${
                        availableStock > 0
                          ? 'bg-success-subtle text-success border border-success-subtle'
                          : lockedExternalBins.length > 0
                          ? 'bg-warning-subtle text-warning-emphasis border border-warning-subtle'
                          : 'bg-danger-subtle text-danger'
                      }`}
                      style={{ fontSize: '11px' }}
                    >
                      {availableStock > 0
                        ? `${availableStock} unlocked in Kardex`
                        : lockedExternalBins.length > 0
                        ? `0 unlocked (${lockedExternalBins.reduce((s, b) => s + b.qty, 0)} in use)`
                        : 'No available stock'}
                    </span>
                  )}
                </div>

                <div className="field-input-box">
                  <Barcode size={18} className="field-icon" />
                  <input
                    ref={barcodeInputRef}
                    type="text"
                    className="field-input"
                    placeholder="Scan barcode (e.g. SA005157 or S1)..."
                    value={barcodeInput}
                    onChange={(e) => handleBarcodeInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        if (barcodeInput.trim()) {
                          fetchPickPlanInBackground(barcodeInput, quantity);
                        }
                      }
                    }}
                    onBlur={() => {
                      const clean = barcodeInput.trim();
                      if (!clean) return;
                      const currentKey = `${clean.toUpperCase()}::${quantity}`;
                      if (lastLoadedPlanKeyRef.current !== currentKey) {
                        fetchPickPlanInBackground(barcodeInput, quantity);
                      }
                    }}
                    disabled={isProcessing}
                    required
                    autoFocus
                  />
                </div>

                {detectedModel && detectedModel !== barcodeInput.trim() && (
                  <div className="mt-1" style={{ fontSize: '11.5px', color: '#15803d' }}>
                    ✓ Auto-detected Model: <strong>{detectedModel}</strong>
                  </div>
                )}
              </div>

              <div>
                <div
                  className="d-flex justify-content-between align-items-center mb-1 gap-2"
                  style={{ minHeight: '22px' }}
                >
                  <label className="field-label mb-0">Quantity to Pick</label>
                  <div className="d-flex align-items-center gap-2">
                    {availableStock !== null && availableStock > 0 && (
                      <span className="text-muted" style={{ fontSize: '11.5px' }}>
                        Available: <strong>{availableStock.toLocaleString()} units</strong>
                      </span>
                    )}
                    {isAdmin ? (
                      <button
                        type="button"
                        className="badge bg-primary-subtle text-primary border border-primary-subtle d-inline-flex align-items-center gap-1"
                        style={{
                          fontSize: '11px',
                          fontWeight: 700,
                          padding: '3px 8px',
                          cursor: 'pointer',
                        }}
                        onClick={openMaxQtyModal}
                        disabled={isProcessing}
                        title={`Admin: Click to change Max Pick Quantity (1 to ${HARD_MAX_PICK_QUANTITY.toLocaleString()})`}
                      >
                        <span>Max: {maxPickQuantity.toLocaleString()}</span>
                        <Edit2 size={10} />
                      </button>
                    ) : (
                      <span
                        className="badge bg-light text-secondary border d-inline-flex align-items-center"
                        style={{ fontSize: '11px', fontWeight: 600, padding: '3px 7px' }}
                        title={`Maximum allowable quantity per pick session is ${maxPickQuantity.toLocaleString()}`}
                      >
                        Max: {maxPickQuantity.toLocaleString()}
                      </span>
                    )}
                  </div>
                </div>

                <div className="d-flex align-items-center gap-2 flex-wrap">
                  <div className="stepper-box" style={{ width: '162px' }}>
                    <button
                      type="button"
                      className="stepper-btn"
                      onClick={() => stepQuantity(-1)}
                      disabled={isProcessing || quantity <= 1}
                      title="Decrease Quantity"
                    >
                      <Minus size={15} />
                    </button>
                    <input
                      type="text"
                      inputMode="numeric"
                      pattern="[0-9]*"
                      className="stepper-input"
                      value={quantityInput}
                      onChange={handleQuantityInputChange}
                      onBlur={handleQuantityInputBlur}
                      onKeyDown={handleQuantityInputKeyDown}
                      onFocus={(e) => e.target.select()}
                      disabled={isProcessing}
                      title={`Enter quantity (1 to ${maxPickQuantity.toLocaleString()})`}
                      placeholder="1"
                    />
                    <button
                      type="button"
                      className="stepper-btn"
                      onClick={() => stepQuantity(1)}
                      disabled={isProcessing || quantity >= maxAllowedQty}
                      title={
                        quantity >= maxAllowedQty
                          ? `Maximum reached (${maxAllowedQty})`
                          : 'Increase Quantity'
                      }
                    >
                      <Plus size={15} />
                    </button>
                  </div>

                  {availableStock !== null && availableStock > 1 && (
                    <button
                      type="button"
                      className="btn btn-sm btn-outline-secondary d-inline-flex align-items-center gap-1"
                      style={{
                        height: '44px',
                        fontSize: '12px',
                        fontWeight: 600,
                        borderRadius: '8px',
                        padding: '0 12px',
                        whiteSpace: 'nowrap',
                      }}
                      onClick={() => {
                        const target = Math.min(maxPickQuantity, availableStock);
                        handleQuantityChange(target);
                      }}
                      disabled={isProcessing || quantity >= Math.min(maxPickQuantity, availableStock)}
                      title={`Pick up to max ${Math.min(maxPickQuantity, availableStock).toLocaleString()} units`}
                    >
                      <span>
                        {availableStock > maxPickQuantity
                          ? `Pick Max (${maxPickQuantity.toLocaleString()})`
                          : `Pick All (${availableStock.toLocaleString()})`}
                      </span>
                    </button>
                  )}
                </div>
              </div>
            </div>

            {!pickPlan && (
              <button
                type="button"
                className="btn-pick-execute mt-1"
                onClick={handleExecuteQuickPick}
                disabled={isProcessing || !barcodeInput.trim()}
              >
                <PackageMinus size={18} />
                <span>
                  {isProcessing
                    ? 'Validating & Processing Pick Order...'
                    : !barcodeInput.trim()
                    ? 'Scan Model or Serial to Start'
                    : `Auto-Pick ${quantity} Unit${quantity > 1 ? 's' : ''}${
                        detectedModel ? ` (${detectedModel})` : ` (${barcodeInput.trim()})`
                      } → Confirm Pick`}
                </span>
              </button>
            )}

            {isLoadingPlan && (
              <div className="text-center py-4 text-muted bg-light rounded border">
                <Loader2 size={18} className="spin-animation mx-auto mb-1 text-warning" />
                <div style={{ fontSize: '12px' }}>
                  Analyzing FIFO inventory &amp; bin distribution...
                </div>
              </div>
            )}

            {pickPlan && !isLoadingPlan && (
              <BinAllocationPlanCard
                key="quick-plan"
                title="Bin Allocation Plan"
                plan={pickPlan}
                lockedExternalBins={lockedExternalBins}
                pickedBins={pickedBins}
                partialPickedSerialsByBin={partialPickedSerialsByBin}
                selectedBinHuIds={selectedBinHuIds}
                onToggleBinSelect={handleToggleBinSelect}
                onSelectNextTenBins={handleSelectNextTenBins}
                onClearSelectedBins={handleClearSelectedBins}
                onOpenSelectedBinsLayout={openSelectedBinsLayout}
                onDirectPickBin={executeBinPick}
                onFinishEarly={handleFinishEarly}
                onResumePicking={() => {
                  setIsSessionFinished(false);
                  setSelectedBinHuIds([]);
                  setSelectionLimitNotice('');
                }}
                onResetWorkstation={handleResetAll}
                isProcessing={isProcessing}
                isSessionFinished={isSessionFinished}
                isPickingBin={isPickingBin}
                pickingBinHuIds={pickingBinHuIds}
                selectionLimitNotice={selectionLimitNotice}
                onDismissSelectionLimitNotice={() => setSelectionLimitNotice('')}
                copiedKey={copiedKey}
                onCopyText={copyTextToClipboard}
                sortFifoLabel="Sort: FIFO Priority"
                lockedBinsByOther={lockedBinsByOther}
              />
            )}
          </div>
        )}

        {/* =========================================================================
            MODE 2: SELECT SPECIFIC SERIALS -> BIN ALLOCATION & OPEN LAYOUT
           ========================================================================= */}
        {pickMode === 'select' && (
          <div className="d-flex flex-column gap-3">
            <div>
              <div className="d-flex justify-content-between align-items-center mb-1">
                <label className="field-label mb-0">Scan or Enter Model Number</label>
                {isLoadingInventory && (
                  <span
                    className="text-muted d-flex align-items-center gap-1"
                    style={{ fontSize: '11px' }}
                  >
                    <Loader2 size={11} className="spin-animation" /> Loading available stock...
                  </span>
                )}
                {inventoryList.length > 0 && (
                  <span
                    className="badge bg-success-subtle text-success border border-success-subtle"
                    style={{ fontSize: '11px' }}
                  >
                    {inventoryList.length} serials in stock
                  </span>
                )}
              </div>

              <div className="field-input-box">
                <Search size={18} className="field-icon" />
                <input
                  ref={selectModelInputRef}
                  type="text"
                  className="field-input"
                  placeholder="Enter model number (e.g. SA005157)..."
                  value={selectModelInput}
                  onChange={(e) => handleSelectModelInputChange(e.target.value)}
                  disabled={isProcessing}
                  autoFocus
                />
              </div>
            </div>

            {inventoryList.length > 0 && (
              <div className="d-flex align-items-center justify-content-between p-2 rounded bg-light border flex-wrap gap-2">
                <div>
                  <strong style={{ fontSize: '13px', color: '#0f172a' }}>
                    Model: {resolvedSelectModel}
                  </strong>
                  <div style={{ fontSize: '11px', color: '#64748b' }}>
                    Available in Kardex: {inventoryList.length} units
                    {eligibleInventoryCount < inventoryList.length
                      ? ` (${eligibleInventoryCount} pickable)`
                      : ''}
                  </div>
                </div>

                <div className="d-flex align-items-center gap-2 flex-wrap">
                  <span style={{ fontSize: '12px', fontWeight: 600 }}>Target:</span>
                  <div className="stepper-box" style={{ width: '142px', height: '34px' }}>
                    <button
                      type="button"
                      className="stepper-btn"
                      onClick={() => updateSelectTargetQty(selectTargetQty - 1)}
                      disabled={isProcessing || selectTargetQty <= 1}
                      title="Decrease Target"
                    >
                      <Minus size={12} />
                    </button>
                    <input
                      type="text"
                      inputMode="numeric"
                      pattern="[0-9]*"
                      className="stepper-input"
                      value={selectTargetInput}
                      onChange={(e) => {
                        const rawVal = e.target.value;
                        if (rawVal === '') {
                          setSelectTargetInput('');
                          return;
                        }
                        if (!/^\d*$/.test(rawVal)) return;
                        const parsed = parseInt(rawVal, 10);
                        if (!isNaN(parsed) && parsed >= 1) {
                          updateSelectTargetQty(parsed);
                        } else {
                          setSelectTargetInput(rawVal);
                        }
                      }}
                      onBlur={() => {
                        const parsed = parseInt(selectTargetInput, 10);
                        updateSelectTargetQty(isNaN(parsed) || parsed < 1 ? 1 : parsed);
                      }}
                      onFocus={(e) => e.target.select()}
                      disabled={isProcessing}
                      style={{ fontSize: '13px' }}
                      title={`Enter target quantity (1 to ${maxSelectTargetQty.toLocaleString()})`}
                    />
                    <button
                      type="button"
                      className="stepper-btn"
                      onClick={() => updateSelectTargetQty(selectTargetQty + 1)}
                      disabled={isProcessing || selectTargetQty >= maxSelectTargetQty}
                      title={
                        selectTargetQty >= maxSelectTargetQty
                          ? `Maximum target reached (${maxSelectTargetQty.toLocaleString()})`
                          : 'Increase Target'
                      }
                    >
                      <Plus size={12} />
                    </button>
                  </div>

                  {eligibleInventoryCount > 1 && (
                    <button
                      type="button"
                      className="btn btn-sm btn-outline-secondary py-0 px-2"
                      style={{
                        height: '34px',
                        fontSize: '11.5px',
                        fontWeight: 600,
                        borderRadius: '6px',
                        whiteSpace: 'nowrap',
                      }}
                      onClick={() => updateSelectTargetQty(maxSelectTargetQty)}
                      disabled={isProcessing || selectTargetQty === maxSelectTargetQty}
                      title={`Pick up to ${maxSelectTargetQty.toLocaleString()} units`}
                    >
                      {eligibleInventoryCount > maxPickQuantity
                        ? `Max (${maxPickQuantity.toLocaleString()})`
                        : `All (${eligibleInventoryCount})`}
                    </button>
                  )}

                  {isAdmin ? (
                    <button
                      type="button"
                      className="badge bg-primary-subtle text-primary border border-primary-subtle d-inline-flex align-items-center gap-1"
                      style={{
                        fontSize: '11px',
                        fontWeight: 700,
                        padding: '4px 8px',
                        cursor: 'pointer',
                        height: '34px',
                      }}
                      onClick={openMaxQtyModal}
                      disabled={isProcessing}
                      title={`Admin: Click to change Max Pick Quantity (1 to ${HARD_MAX_PICK_QUANTITY.toLocaleString()})`}
                    >
                      <span>Max: {maxPickQuantity.toLocaleString()}</span>
                      <Edit2 size={10} />
                    </button>
                  ) : (
                    <span
                      className="badge bg-light text-secondary border d-inline-flex align-items-center"
                      style={{
                        fontSize: '11px',
                        fontWeight: 600,
                        padding: '4px 8px',
                        height: '34px',
                      }}
                      title={`Maximum allowable quantity per pick session is ${maxPickQuantity.toLocaleString()}`}
                    >
                      Max: {maxPickQuantity.toLocaleString()}
                    </span>
                  )}
                </div>
              </div>
            )}

            {inventoryList.length > 0 && (
              <div className="p-2 rounded bg-light border d-flex flex-column gap-2">
                <div className="d-flex align-items-center justify-content-between flex-wrap gap-2">
                  <div className="d-flex align-items-center gap-2 flex-wrap">
                    <span
                      className={`badge ${
                        selectedSerialNumbers.length >= selectTargetQty
                          ? 'bg-success'
                          : 'bg-primary'
                      } text-white`}
                    >
                      Selected: {selectedSerialNumbers.length} / {selectTargetQty}
                    </span>

                    {selectedSerialNumbers.length >= selectTargetQty ? (
                      <span className="text-success fw-semibold" style={{ fontSize: '11px' }}>
                        Target reached — select up to {MAX_OPEN_LAYOUT_BINS} bins below to open Bin Layout
                      </span>
                    ) : (
                      <span className="text-muted" style={{ fontSize: '11px' }}>
                        Check serials below to group them by bin &amp; open Bin Layout
                      </span>
                    )}
                  </div>

                  <div className="d-flex align-items-center gap-1 flex-wrap">
                    <button
                      type="button"
                      className={`btn-copy-table ${copiedKey === 'm2:list' ? 'copied' : ''}`}
                      onClick={handleCopyFilteredInventory}
                      disabled={isProcessing || filteredInventory.length === 0}
                      title={`Copy ${filteredInventory.length} serial(s) with Bin ID & Slot (Excel/TSV format)`}
                    >
                      {copiedKey === 'm2:list' ? <Check size={12} /> : <Copy size={12} />}
                      <span>
                        {copiedKey === 'm2:list'
                          ? `Copied ${filteredInventory.length}!`
                          : `Copy List (${filteredInventory.length})`}
                      </span>
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm btn-outline-secondary py-1 px-2"
                      style={{ fontSize: '11.5px' }}
                      onClick={handleSelectFirstN}
                      disabled={isProcessing || eligibleInventoryCount === 0}
                    >
                      Select First {selectTargetQty}
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm btn-outline-secondary py-1 px-2"
                      style={{ fontSize: '11.5px' }}
                      onClick={handleDeselectAll}
                      disabled={isProcessing || selectedSerialNumbers.length === 0}
                    >
                      Clear
                    </button>
                  </div>
                </div>

                <div className="field-input-box">
                  <Search size={14} className="field-icon" />
                  <input
                    type="text"
                    className="field-input"
                    placeholder="Filter serials, bin ID, VLM (K09), status (HOLD / RTN) or slot..."
                    value={inventorySearch}
                    onChange={(e) => setInventorySearch(e.target.value)}
                    style={{ height: '34px', fontSize: '12px' }}
                  />
                </div>

                <div className="inventory-table-container">
                  {filteredInventory.map((item) => {
                    const isSelected = selectedSerialNumbers.includes(item.serial_number);
                    const isAlreadyPicked = selectPickedSerialSet.has(
                      item.serial_number.toUpperCase()
                    );
                    const isHold = item.pick_status === 'HOLD';
                    const otherLock = getOtherLockForHuId(item.handling_unit?.hu_id);
                    const isLockedByOther = Boolean(otherLock);
                    const lockOwnerName =
                      otherLock?.locked_by_name || otherLock?.locked_by_user_id || 'Another operator';
                    const isLockedAtLimit =
                      !isSelected &&
                      !isAlreadyPicked &&
                      (isHold || isLockedByOther || selectedSerialNumbers.length >= selectTargetQty);

                    return (
                      <div
                        key={item.serial_number}
                        className={`inventory-row ${
                          isAlreadyPicked ? 'picked-done' : isSelected ? 'selected' : ''
                        } ${isLockedAtLimit ? 'limit-disabled' : ''} ${
                          isHold ? 'border-danger-subtle' : ''
                        }`}
                        style={
                          isLockedByOther && !isAlreadyPicked
                            ? { borderLeft: '3px solid #ea580c', background: '#fff7ed' }
                            : undefined
                        }
                        onClick={() => handleToggleSelectSerial(item)}
                        title={
                          isAlreadyPicked
                            ? 'Already picked in this session'
                            : isLockedByOther
                            ? `Bin ${item.handling_unit?.hu_id} is currently being worked on by ${lockOwnerName}`
                            : isHold
                            ? 'Serial is ON HOLD in MES and cannot be picked'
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

                        <div className="d-flex align-items-center gap-1 flex-1 flex-wrap">
                          <span
                            className="font-monospace fw-bold text-dark"
                            style={isAlreadyPicked ? { textDecoration: 'line-through', color: '#15803d' } : undefined}
                          >
                            {item.serial_number}
                          </span>
                          <button
                            type="button"
                            className={`btn-inline-copy ${
                              copiedKey === `m2-sn:${item.serial_number}` ? 'copied' : ''
                            }`}
                            onClick={(e) => {
                              e.stopPropagation();
                              void copyTextToClipboard(
                                item.serial_number,
                                `m2-sn:${item.serial_number}`
                              );
                            }}
                            title={`Copy Serial (${item.serial_number})`}
                            aria-label={`Copy Serial ${item.serial_number}`}
                          >
                            {copiedKey === `m2-sn:${item.serial_number}` ? (
                              <Check size={11} />
                            ) : (
                              <Copy size={11} />
                            )}
                          </button>

                          {isAlreadyPicked && (
                            <span
                              className="badge bg-success-subtle text-success border border-success-subtle py-0 px-1"
                              style={{ fontSize: '10px', fontWeight: 700 }}
                            >
                              PICKED ✓
                            </span>
                          )}

                          {isLockedByOther && !isAlreadyPicked && (
                            <span
                              className="badge d-inline-flex align-items-center gap-1 py-0 px-1"
                              style={{
                                fontSize: '10px',
                                backgroundColor: '#ffedd5',
                                color: '#c2410c',
                                border: '1px solid #fdba74',
                                borderRadius: '4px',
                                fontWeight: 700,
                              }}
                              title={`${lockOwnerName} is working on ${item.handling_unit?.hu_id}`}
                            >
                              <Lock size={10} />
                              Working: {lockOwnerName}
                            </span>
                          )}

                          {isHold && (
                            <span
                              className="badge d-inline-flex align-items-center gap-1 py-0 px-1"
                              style={{
                                fontSize: '10px',
                                backgroundColor: '#fee2e2',
                                color: '#b91c1c',
                                border: '1px solid #fca5a5',
                                borderRadius: '4px',
                                fontWeight: 700,
                              }}
                              title="Serial is currently on HOLD in MES"
                            >
                              <AlertCircle size={10} />
                              ON HOLD
                            </span>
                          )}

                          {item.process_status &&
                            item.process_status.toUpperCase().includes('RTN') && (
                              <span
                                className="badge d-inline-flex align-items-center gap-1 py-0 px-1"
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

                          {item.process_status &&
                            (item.process_status.toUpperCase() === 'KANBAN_IN' ||
                              item.process_status.toUpperCase() === 'KANBAN-IN') &&
                            !isHold && (
                              <span
                                className="badge d-inline-flex align-items-center gap-1 py-0 px-1"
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
                        </div>

                        <div
                          className="d-flex align-items-center gap-1 text-muted"
                          style={{ fontSize: '11px' }}
                        >
                          <MapPin size={11} />
                          <span>
                            {item.handling_unit?.hu_id || 'Outside'} (Slot #
                            {item.compartment?.compartment_number || '-'})
                          </span>
                          {item.handling_unit?.vlm_name && (
                            <span
                              className="badge"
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
                          {item.handling_unit?.hu_id && (
                            <button
                              type="button"
                              className={`btn-inline-copy ${
                                copiedKey === `m2-bin:${item.serial_number}` ? 'copied' : ''
                              }`}
                              onClick={(e) => {
                                e.stopPropagation();
                                handleCopyBinName(
                                  item.handling_unit!.hu_id!,
                                  `m2-bin:${item.serial_number}`
                                );
                              }}
                              title={`Copy Bin ID (${item.handling_unit.hu_id})`}
                              aria-label={`Copy Bin ID ${item.handling_unit.hu_id}`}
                            >
                              {copiedKey === `m2-bin:${item.serial_number}` ? (
                                <Check size={11} />
                              ) : (
                                <Copy size={11} />
                              )}
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {selectPickPlan && (
              <BinAllocationPlanCard
                key="select-plan"
                title="Selected Serials — Bin Allocation Plan"
                plan={selectPickPlan}
                pickedBins={selectPickedBins}
                partialPickedSerialsByBin={selectPartialSerialsByBin}
                selectedBinHuIds={effectiveSelectSelectedBinHuIds}
                onToggleBinSelect={handleToggleBinSelect}
                onSelectNextTenBins={handleSelectNextTenBins}
                onClearSelectedBins={handleClearSelectedBins}
                onOpenSelectedBinsLayout={openSelectedBinsLayout}
                onDirectPickBin={executeBinPick}
                onFinishEarly={handleFinishEarly}
                onResumePicking={() => {
                  setSelectSessionFinished(false);
                  setSelectSelectedBinHuIds([]);
                  setSelectionLimitNotice('');
                }}
                onResetWorkstation={handleResetAll}
                isProcessing={isProcessing}
                isSessionFinished={selectSessionFinished}
                isPickingBin={isPickingBin}
                pickingBinHuIds={pickingBinHuIds}
                selectionLimitNotice={selectionLimitNotice}
                onDismissSelectionLimitNotice={() => setSelectionLimitNotice('')}
                copiedKey={copiedKey}
                onCopyText={copyTextToClipboard}
                sortFifoLabel="Sort: Default Order"
                lockedBinsByOther={lockedBinsByOther}
              />
            )}
          </div>
        )}
      </div>

      {/* Admin Only: Max Pick Quantity Settings Modal */}
      {isAdmin && (
        <Modal
          isOpen={isMaxQtyModalOpen}
          onClose={() => {
            if (!isSavingMaxQty) setIsMaxQtyModalOpen(false);
          }}
          title={
            <div className="d-flex align-items-center gap-2">
              <Sliders size={18} className="text-primary" />
              <span>Change Max Pick Quantity (Admin Only)</span>
            </div>
          }
          maxWidth="440px"
          footer={
            <div className="d-flex align-items-center justify-content-end gap-2 w-100">
              <button
                type="button"
                className="btn btn-sm btn-outline-secondary"
                onClick={() => setIsMaxQtyModalOpen(false)}
                disabled={isSavingMaxQty}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-sm btn-primary fw-bold d-inline-flex align-items-center gap-1"
                onClick={() => void handleSaveMaxQuantity()}
                disabled={
                  isSavingMaxQty ||
                  Boolean(maxQtyModalError) ||
                  !/^\d+$/.test(maxQtyDraftInput.trim())
                }
              >
                {isSavingMaxQty ? (
                  <>
                    <Loader2 size={13} className="spin-animation" />
                    <span>Saving...</span>
                  </>
                ) : (
                  <>
                    <Check size={13} />
                    <span>Save Max Quantity</span>
                  </>
                )}
              </button>
            </div>
          }
        >
          <form onSubmit={(e) => void handleSaveMaxQuantity(e)} className="d-flex flex-column gap-3">
            <div style={{ fontSize: '12.5px', color: '#475569', lineHeight: 1.5 }}>
              Set the maximum units allowed per pick session for all operators on the Pick page.
              You can choose any number from <strong>1</strong> up to{' '}
              <strong>{HARD_MAX_PICK_QUANTITY.toLocaleString()}</strong> (10K hard limit).
            </div>

            <div>
              <label className="field-label" htmlFor="admin-max-pick-qty-input">
                Max Pick Quantity (1 – {HARD_MAX_PICK_QUANTITY.toLocaleString()})
              </label>
              <input
                id="admin-max-pick-qty-input"
                type="text"
                inputMode="numeric"
                pattern="[0-9]*"
                className={`form-control fw-bold ${maxQtyModalError ? 'is-invalid' : ''}`}
                value={maxQtyDraftInput}
                onChange={(e) => handleMaxQtyDraftChange(e.target.value)}
                disabled={isSavingMaxQty}
                placeholder={`1 to ${HARD_MAX_PICK_QUANTITY}`}
                autoFocus
              />
              {maxQtyModalError ? (
                <div className="invalid-feedback d-block" style={{ fontSize: '11.5px' }}>
                  {maxQtyModalError}
                </div>
              ) : (
                <div className="text-muted mt-1" style={{ fontSize: '11px' }}>
                  Current active limit: <strong>{maxPickQuantity.toLocaleString()}</strong>
                  {maxQtyUpdatedBy ? ` (last updated by ${maxQtyUpdatedBy})` : ''}
                </div>
              )}
            </div>

            <div className="d-flex flex-column gap-1">
              <span className="text-muted" style={{ fontSize: '11px', fontWeight: 600 }}>
                Quick Presets:
              </span>
              <div className="d-flex flex-wrap gap-1">
                {[100, 500, 1000, 5000, 10000].map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    className={`preset-chip ${maxQtyDraftInput === String(preset) ? 'selected' : ''}`}
                    onClick={() => handleMaxQtyDraftChange(String(preset))}
                    disabled={isSavingMaxQty}
                  >
                    {preset.toLocaleString()}
                  </button>
                ))}
              </div>
            </div>
          </form>
        </Modal>
      )}
    </div>
  );
}
