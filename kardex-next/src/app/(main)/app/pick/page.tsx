'use client';

import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { useRouter } from 'next/navigation';
import { useAuth } from '@/context/AuthContext';
import { TimelineProgress } from '@/components/shared/TimelineProgress';
import { Modal } from '@/components/shared/Modal';
import { connectSSE, connectPostSSE, apiGet, apiPost, apiPut, apiDownloadFile, downloadBlob } from '@/lib/api';
import {
  MAX_OPEN_LAYOUT_BINS,
  PickPlanItem,
  PickPlanBin,
  PickPlanResponse,
  PickedBinRecord,
  BatchBinAllocation,
  isLayoutBinId,
  savePickWorkstationSession,
  loadPickWorkstationSession,
  clearPickWorkstationSession,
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
  Boxes,
  Barcode,
  Download,
  Loader2,
  Clock,
  ArrowRight,
  ShieldCheck,
  MapPin,
  Check,
  Zap,
  ListChecks,
  CheckSquare,
  Square,
  Layers,
  CheckCheck,
  ChevronDown,
  ChevronUp,
  ArrowUpDown,
  Copy,
  Sliders,
  Edit2,
} from 'lucide-react';

interface AvailableInventoryItem {
  id: number;
  serial_number: string;
  model_number: string;
  birth_date?: string | null;
  process_status?: string | null;
  pick_status?: string | null;
  compartment?: {
    compartment_number?: number | null;
  } | null;
  handling_unit?: {
    hu_id?: string | null;
  } | null;
}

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

  // Mode 1 Bin-Wise Allocation & Scanning State
  const [pickPlan, setPickPlan] = useState<PickPlanResponse | null>(null);
  const [isLoadingPlan, setIsLoadingPlan] = useState(false);
  const [pickedBins, setPickedBins] = useState<Record<string, PickedBinRecord>>({});
  const pickedBinsRef = useRef<Record<string, PickedBinRecord>>({});
  const [isPickingBin, setIsPickingBin] = useState<string | null>(null);
  const [pickingBinHuIds, setPickingBinHuIds] = useState<string[]>([]);
  const [isSessionFinished, setIsSessionFinished] = useState(false);
  const [selectedBinHuIds, setSelectedBinHuIds] = useState<string[]>([]);
  const [partialPickedSerialsByBin, setPartialPickedSerialsByBin] = useState<Record<string, string[]>>({});
  const [selectionLimitNotice, setSelectionLimitNotice] = useState('');
  const [completedBinFiles, setCompletedBinFiles] = useState<
    { fileName: string; pickId: number; lineCount: number; huId: string }[]
  >([]);

  // 40+ Bins Scalability Controls
  const [binSearchQuery, setBinSearchQuery] = useState('');
  const [binSortBy, setBinSortBy] = useState<'FIFO' | 'QTY_DESC' | 'QTY_ASC' | 'HU_ASC'>('FIFO');
  const [binStatusFilter, setBinStatusFilter] = useState<'ALL' | 'UNPICKED' | 'SELECTED' | 'PICKED'>('ALL');
  const [expandedBinHuIds, setExpandedBinHuIds] = useState<string[]>([]);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  // ==========================================
  // MODE 2: Select Specific Serials from Inventory
  // ==========================================
  const [selectModelInput, setSelectModelInput] = useState('');
  const [resolvedSelectModel, setResolvedSelectModel] = useState<string | null>(null);
  const [selectTargetQty, setSelectTargetQty] = useState<number>(1);
  const [selectTargetInput, setSelectTargetInput] = useState<string>('1');
  const [isLoadingInventory, setIsLoadingInventory] = useState(false);
  const [inventoryList, setInventoryList] = useState<AvailableInventoryItem[]>([]);
  const [selectedSerialNumbers, setSelectedSerialNumbers] = useState<string[]>([]);
  const [inventorySearch, setInventorySearch] = useState('');

  // Universal Feedback & Error
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);
  const [errorMsg, setErrorMsg] = useState('');

  // SSE & Execution State
  const [logs, setLogs] = useState<Log[]>([]);
  const [isProcessing, setIsProcessing] = useState(false);
  const [isCompleted, setIsCompleted] = useState(false);
  const [completedInfo, setCompletedInfo] = useState<{
    fileName?: string;
    pickId?: number;
    lineCount?: number;
    label?: string;
  } | null>(null);
  const [isDownloading, setIsDownloading] = useState(false);

  // Refs
  const barcodeInputRef = useRef<HTMLInputElement>(null);
  const selectModelInputRef = useRef<HTMLInputElement>(null);
  const logsEndRef = useRef<HTMLDivElement>(null);
  const autoCheckTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const selectTargetQtyRef = useRef<number>(1);
  const copyTimerRef = useRef<NodeJS.Timeout | null>(null);
  const lastLoadedPlanKeyRef = useRef<string | null>(null);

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

  // Restore saved Mode 1 session when returning from bin layout workspace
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

      setBarcodeInput(saved.barcodeInput);
      setDetectedModel(saved.detectedModel);
      setAvailableStock(saved.availableStock);
      setQuantity(saved.quantity);
      setQuantityInput(String(saved.quantity));
      setPickPlan(saved.pickPlan);
      pickedBinsRef.current = restoredPicked;
      setPickedBins(restoredPicked);
      setPartialPickedSerialsByBin(restoredPartial);
      setCompletedBinFiles(saved.completedBinFiles || []);
      setSelectedBinHuIds(restoredSelected);
      lastLoadedPlanKeyRef.current = `${saved.barcodeInput.trim().toUpperCase()}::${saved.quantity}`;

      const allDone =
        saved.pickPlan.bins.length > 0 &&
        saved.pickPlan.bins.every((b) => Boolean(restoredPicked[b.hu_id]));
      if (allDone) {
        setIsSessionFinished(true);
        setIsCompleted(true);
      }
    });
    return () => {
      cancelled = true;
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
    setSelectionLimitNotice('');
    setIsPickingBin(null);
    setPickingBinHuIds([]);
    setIsSessionFinished(false);
    setCompletedBinFiles([]);
    setBinSearchQuery('');
    setBinSortBy('FIFO');
    setBinStatusFilter('ALL');
    setExpandedBinHuIds([]);
    setCopiedKey(null);

    setSelectModelInput('');
    setResolvedSelectModel(null);
    selectTargetQtyRef.current = 1;
    setSelectTargetQty(1);
    setSelectTargetInput('1');
    setInventoryList([]);
    setSelectedSerialNumbers([]);
    setInventorySearch('');

    setFeedback(null);
    setErrorMsg('');
    setLogs([]);
    setIsProcessing(false);
    setIsCompleted(false);
    setCompletedInfo(null);
    setIsDownloading(false);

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

      // Call reliable native endpoint that returns available stock and FIFO inventory rows
      const res = await apiPost<{
        resolvedModelNumber?: string;
        totalItems?: number;
        availableCount?: number;
        data?: any[];
      }>('/put/find-by-model-and-qty', {
        partNumber: clean,
        quantity: qty,
        page: 1,
        size: Math.min(maxPickQuantityRef.current, Math.max(1, qty)),
      });

      const totalItems = res?.totalItems ?? res?.availableCount ?? 0;
      const modelNum = res?.resolvedModelNumber || clean;
      setDetectedModel(modelNum);
      setAvailableStock(totalItems);

      if (totalItems > 0 && qty > totalItems) {
        const clampedQty = Math.min(totalItems, maxPickQuantityRef.current);
        setQuantity(clampedQty);
        setQuantityInput(String(clampedQty));
      }

      if (totalItems > 0 && Array.isArray(res.data) && res.data.length > 0) {
        // Take the top `qty` FIFO candidates
        const candidates = res.data.slice(0, Math.max(1, qty));
        const binMap = new Map<string, PickPlanBin>();

        candidates.forEach((item: any) => {
          const huId =
            item.handling_unit?.hu_id ||
            (item.handling_unit_id ? `HU-${item.handling_unit_id}` : 'Standalone');

          if (!binMap.has(huId)) {
            binMap.set(huId, {
              hu_id: huId,
              handling_unit_id: item.handling_unit_id || null,
              storage_status: item.handling_unit?.storage_status || 'IN_KARDEX',
              qty: 0,
              serials: [],
              compartments: [],
              items: [],
            });
          }

          const binEntry = binMap.get(huId)!;
          binEntry.qty += 1;
          binEntry.serials.push(item.serial_number);
          const compNum = item.compartment?.compartment_number || null;
          if (compNum) binEntry.compartments.push(compNum);

          binEntry.items.push({
            id: item.id,
            serial_number: item.serial_number,
            model_number: item.model_number || modelNum,
            compartment_number: compNum,
            compartment_id: item.compartment_id || null,
            birth_date: item.birth_date,
            process_status: item.process_status || null,
            pick_status: item.pick_status || 'AVAILABLE',
          });
        });

        const planBins = Array.from(binMap.values()).map((b) => ({
          ...b,
          items: [...b.items].sort((a, c) => {
            const sa = a.compartment_number ?? Number.MAX_SAFE_INTEGER;
            const sc = c.compartment_number ?? Number.MAX_SAFE_INTEGER;
            if (sa !== sc) return sa - sc;
            return a.serial_number.localeCompare(c.serial_number);
          }),
        }));
        const plan: PickPlanResponse = {
          resolvedModelNumber: modelNum,
          requestedQuantity: qty,
          totalAvailable: totalItems,
          allocatedQuantity: candidates.length,
          bins: planBins,
          totalBins: planBins.length,
        };

        setPickPlan(plan);
        lastLoadedPlanKeyRef.current = `${clean.toUpperCase()}::${qty}`;
        pickedBinsRef.current = {};
        setPickedBins({});
        setPartialPickedSerialsByBin({});
        setSelectionLimitNotice('');
        setIsSessionFinished(false);
        setSelectedBinHuIds([]);
        setPickingBinHuIds([]);
        setBinStatusFilter('ALL');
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
      setSelectedBinHuIds([]);
      setPartialPickedSerialsByBin({});
      setSelectionLimitNotice('');
      setPickingBinHuIds([]);
    } finally {
      setIsCheckingStock(false);
      setIsLoadingPlan(false);
    }
  }, []);

  const toggleBinExpand = (huId: string) => {
    setExpandedBinHuIds((prev) =>
      prev.includes(huId) ? prev.filter((id) => id !== huId) : [...prev, huId]
    );
  };

  const fifoRankMap = useMemo(() => {
    const map = new Map<string, number>();
    if (!pickPlan) return map;
    pickPlan.bins.forEach((b, idx) => {
      map.set(b.hu_id, idx + 1);
    });
    return map;
  }, [pickPlan]);

  const filteredPlanBins = useMemo(() => {
    if (!pickPlan) return [];
    const q = binSearchQuery.trim().toLowerCase();

    const filtered = pickPlan.bins.filter((b) => {
      const isPicked = Boolean(pickedBins[b.hu_id]);
      const isSelected = selectedBinHuIds.includes(b.hu_id);

      if (binStatusFilter === 'UNPICKED' && isPicked) return false;
      if (binStatusFilter === 'SELECTED' && (isPicked || !isSelected)) return false;
      if (binStatusFilter === 'PICKED' && !isPicked) return false;

      if (!q) return true;
      return (
        b.hu_id.toLowerCase().includes(q) ||
        b.serials.some((s) => s.toLowerCase().includes(q)) ||
        b.compartments.some((c) => `#${c}`.includes(q) || String(c).includes(q))
      );
    });

    if (binSortBy === 'QTY_DESC') {
      return [...filtered].sort((a, b) => b.qty - a.qty || (fifoRankMap.get(a.hu_id) || 0) - (fifoRankMap.get(b.hu_id) || 0));
    }
    if (binSortBy === 'QTY_ASC') {
      return [...filtered].sort((a, b) => a.qty - b.qty || (fifoRankMap.get(a.hu_id) || 0) - (fifoRankMap.get(b.hu_id) || 0));
    }
    if (binSortBy === 'HU_ASC') {
      return [...filtered].sort((a, b) =>
        a.hu_id.localeCompare(b.hu_id, undefined, { numeric: true, sensitivity: 'base' })
      );
    }
    return filtered;
  }, [pickPlan, binSearchQuery, binStatusFilter, binSortBy, pickedBins, selectedBinHuIds, fifoRankMap]);

  const getRemainingBinSerials = useCallback(
    (bin: PickPlanBin) => {
      const alreadyPicked = new Set(
        (partialPickedSerialsByBin[bin.hu_id] || []).map((s) => s.toUpperCase())
      );
      return bin.serials.filter((sn) => !alreadyPicked.has(sn.toUpperCase()));
    },
    [partialPickedSerialsByBin]
  );

  const planSelectionSummary = useMemo(() => {
    if (!pickPlan) {
      return {
        unpickedCount: 0,
        unpickedLayoutCount: 0,
        pickedCount: 0,
        selectedBins: [] as PickPlanBin[],
        selectedUnitsCount: 0,
      };
    }
    const unpicked = pickPlan.bins.filter((b) => !pickedBins[b.hu_id]);
    const unpickedLayoutBins = unpicked.filter((b) => isLayoutBinId(b.hu_id));
    const binById = new Map(unpickedLayoutBins.map((b) => [b.hu_id, b]));
    const selectedBins = selectedBinHuIds
      .map((id) => binById.get(id))
      .filter((b): b is PickPlanBin => Boolean(b));
    const selectedUnitsCount = selectedBins.reduce(
      (sum, b) => sum + getRemainingBinSerials(b).length,
      0
    );
    return {
      unpickedCount: unpicked.length,
      unpickedLayoutCount: unpickedLayoutBins.length,
      pickedCount: pickPlan.bins.length - unpicked.length,
      selectedBins,
      selectedUnitsCount,
    };
  }, [pickPlan, pickedBins, selectedBinHuIds, getRemainingBinSerials]);

  const handleBarcodeInput = (val: string) => {
    clearPickWorkstationSession();
    lastLoadedPlanKeyRef.current = null;
    setBarcodeInput(val);
    pickedBinsRef.current = {};
    setPickedBins({});
    setPartialPickedSerialsByBin({});
    setSelectedBinHuIds([]);
    setSelectionLimitNotice('');
    setCompletedBinFiles([]);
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

  const handleQuantityChange = useCallback((newQty: number) => {
    clearPickWorkstationSession();
    lastLoadedPlanKeyRef.current = null;
    const validQty = Math.max(1, Math.min(maxAllowedQty, newQty));
    setQuantity(validQty);
    setQuantityInput(String(validQty));
    pickedBinsRef.current = {};
    setPickedBins({});
    setPartialPickedSerialsByBin({});
    setSelectedBinHuIds([]);
    setSelectionLimitNotice('');
    setCompletedBinFiles([]);
    setIsSessionFinished(false);
    setIsCompleted(false);
    if (barcodeInput.trim()) {
      if (autoCheckTimeoutRef.current) clearTimeout(autoCheckTimeoutRef.current);
      autoCheckTimeoutRef.current = setTimeout(() => {
        fetchPickPlanInBackground(barcodeInput, validQty);
      }, 250);
    }
  }, [maxAllowedQty, barcodeInput, fetchPickPlanInBackground]);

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
    // Only accept whole numbers
    if (!/^\d*$/.test(rawVal)) return;

    let num = parseInt(rawVal, 10);
    if (isNaN(num)) return;

    // Strict ceiling: Max is maxPickQuantity (up to 10,000) - no entry allowed above limit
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

  // Mode 1: Execute Pick for a Specific Bin via SSE
  const executeBinPick = (bin: PickPlanBin) => {
    if (isProcessing) return;
    const rawModel = detectedModel || barcodeInput.trim();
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
      (data: any) => {
        if (data && typeof data === 'object') {
          setLogs((prev) => {
            const index = prev.findIndex((l) => l.activity === data.activity);
            if (index >= 0) {
              const updated = [...prev];
              updated[index] = data;
              return updated;
            }
            return [...prev, data];
          });

          if (data.status === 'FAILED') {
            setErrorMsg(data.message || `Pick failed for Bin ${bin.hu_id}.`);
            setIsProcessing(false);
            setIsPickingBin(null);
            setPickingBinHuIds([]);
          }

          if (
            (data.activity === 'PICK_COMPLETED' || data.activity === 'FILE_GENERATED') &&
            data.status === 'SUCCESS'
          ) {
            setIsProcessing(false);
            setIsPickingBin(null);
            setPickingBinHuIds([]);

            const result: PickedBinRecord = {
              fileName: data.fileName,
              pickId: data.pick_id,
              lineCount: data.lineCount || bin.qty,
              pickedSerials: data.picked_serials || bin.serials,
              pickedAt: new Date().toLocaleTimeString(),
            };

            const nextPickedBins = {
              ...pickedBinsRef.current,
              [bin.hu_id]: result,
            };
            pickedBinsRef.current = nextPickedBins;
            setPickedBins(nextPickedBins);

            const newFile = {
              fileName: data.fileName,
              pickId: data.pick_id,
              lineCount: data.lineCount || bin.qty,
              huId: bin.hu_id,
            };
            setCompletedBinFiles((prev) => [...prev, newFile]);

            setFeedback({
              type: 'success',
              message: `Bin ${bin.hu_id} successfully picked (${bin.qty} units). MES Kanban-Out completed.`,
            });

            setCompletedInfo({
              fileName: data.fileName,
              pickId: data.pick_id,
              lineCount: data.lineCount || bin.qty,
              label: `Bin ${bin.hu_id}`,
            });

            // Clear checked state for the picked bin
            if (pickPlan) {
              const remainingBins = pickPlan.bins.filter((b) => !nextPickedBins[b.hu_id]);
              setSelectedBinHuIds((prev) => prev.filter((id) => id !== bin.hu_id));
              if (remainingBins.length === 0) {
                setIsCompleted(true);
                setIsSessionFinished(true);
              } else {
                setIsSessionFinished(false);
                setIsCompleted(false);
              }
            }
          }
        }
      },
      (err) => {
        setIsProcessing(false);
        setIsPickingBin(null);
        setPickingBinHuIds([]);
        if (err?.message) {
          setErrorMsg(err.message);
        }
      },
      () => {
        setIsProcessing(false);
        setIsPickingBin(null);
        setPickingBinHuIds([]);
      }
    );
  };

  // Mode 1: Multi-bin checkbox selection (max 10 layout bins at a time)
  const handleToggleBinSelect = (huId: string) => {
    if (pickedBinsRef.current[huId] || isProcessing) return;
    if (!isLayoutBinId(huId)) {
      setSelectionLimitNotice('Outside / unassigned units do not have a bin layout — use Direct Pick on that row.');
      return;
    }
    setIsSessionFinished(false);
    setSelectedBinHuIds((prev) => {
      if (prev.includes(huId)) {
        setSelectionLimitNotice('');
        return prev.filter((id) => id !== huId);
      }
      if (prev.length >= MAX_OPEN_LAYOUT_BINS) {
        setSelectionLimitNotice(
          `Maximum ${MAX_OPEN_LAYOUT_BINS} bins can be selected to open layout at once. Open these ${MAX_OPEN_LAYOUT_BINS} bins or uncheck one first.`
        );
        return prev;
      }
      setSelectionLimitNotice('');
      return [...prev, huId];
    });
  };

  const handleSelectNextTenBins = () => {
    if (!pickPlan || isProcessing) return;
    setIsSessionFinished(false);
    const candidates = filteredPlanBins
      .filter((b) => !pickedBinsRef.current[b.hu_id] && isLayoutBinId(b.hu_id))
      .slice(0, MAX_OPEN_LAYOUT_BINS)
      .map((b) => b.hu_id);
    setSelectedBinHuIds(candidates);
    setSelectionLimitNotice('');
  };

  const handleClearSelectedBins = () => {
    if (isProcessing) return;
    setSelectedBinHuIds([]);
    setSelectionLimitNotice('');
  };

  // Navigate to dedicated Pick Bin Layout workspace (1 to 10 selected bins, pick any bin in any order)
  const openSelectedBinsLayout = (binsToOpen: PickPlanBin[]) => {
    if (isProcessing || binsToOpen.length === 0) return;

    const layoutBins = binsToOpen.filter((b) => isLayoutBinId(b.hu_id));
    if (layoutBins.length === 0) {
      if (binsToOpen.length === 1) {
        executeBinPick(binsToOpen[0]);
      }
      return;
    }

    const cappedBins = layoutBins.slice(0, MAX_OPEN_LAYOUT_BINS);
    const model = detectedModel || pickPlan?.resolvedModelNumber || barcodeInput.trim();

    if (pickPlan) {
      const batchAllocations: Record<string, BatchBinAllocation> = {};
      for (const b of cappedBins) {
        const remainingSerials = getRemainingBinSerials(b);
        batchAllocations[b.hu_id] = {
          huId: b.hu_id,
          serials: remainingSerials.length > 0 ? remainingSerials : b.serials,
          qty: remainingSerials.length > 0 ? remainingSerials.length : b.qty,
          fifoRank: fifoRankMap.get(b.hu_id),
        };
      }

      savePickWorkstationSession({
        barcodeInput,
        detectedModel,
        availableStock,
        quantity,
        pickPlan,
        pickedBins: pickedBinsRef.current,
        partialPickedSerialsByBin,
        completedBinFiles,
        selectedBinHuIds: cappedBins.map((b) => b.hu_id),
        batchAllocations,
        updatedAt: Date.now(),
      });
    }

    const params = new URLSearchParams();
    params.set('bins', cappedBins.map((b) => b.hu_id).join(','));
    if (model) params.set('model', model);
    router.push(`/app/pick/batch?${params.toString()}`);
  };

  // Mode 1: Open Bin Layout for currently checked bins (1 to 10)
  const executeSelectedBinPick = () => {
    if (isProcessing || planSelectionSummary.selectedBins.length === 0) {
      if (!isProcessing) setErrorMsg(`Please select 1 to ${MAX_OPEN_LAYOUT_BINS} bins to open layout.`);
      return;
    }
    openSelectedBinsLayout(planSelectionSummary.selectedBins);
  };

  // Copy Bin ID, Qty, and Serial Numbers & Slots (with secure-context + HTTP LAN fallback)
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

  const sessionPickedSummary = useMemo(() => {
    if (!pickPlan) return { units: 0, bins: 0, allDone: false };
    let units = 0;
    let bins = 0;
    for (const b of pickPlan.bins) {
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
      pickPlan.bins.length > 0 &&
      pickPlan.bins.every((b) => Boolean(pickedBins[b.hu_id]));
    return { units, bins, allDone };
  }, [pickPlan, pickedBins, partialPickedSerialsByBin]);

  // Mode 1: Finish Session Early ("Take Half Only")
  const handleFinishEarly = () => {
    const totalUnitsPicked = sessionPickedSummary.units;
    if (totalUnitsPicked === 0) {
      handleResetAll();
      return;
    }
    setIsSessionFinished(true);
    setIsCompleted(true);
    setFeedback({
      type: 'success',
      message: `Pick session completed early: ${totalUnitsPicked} units picked from Kardex. Unpicked units are untouched in stock with zero false Kanban-Out in MES.`,
    });
  };

  // Download individual file by pick id
  const handleDownloadFileById = async (pickId: number) => {
    try {
      setIsDownloading(true);
      const { blob, fileName } = await apiDownloadFile('/pick/download-text-file', {
        id: pickId,
      });
      downloadBlob(blob, fileName);
    } catch (err: any) {
      alert(err.message || 'Error downloading pick file');
    } finally {
      setIsDownloading(false);
    }
  };

  // Mode 1: Direct Execute Auto-Pick (FIFO all at once)
  const handleExecuteQuickPick = (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    const raw = barcodeInput.trim();
    if (!raw || isProcessing) return;

    if (quantity <= 0) {
      setErrorMsg('Please enter a valid quantity to pick.');
      return;
    }

    const endpoint = `/pick/create/${encodeURIComponent(raw)}/${quantity}`;
    executeSSEPick(
      endpoint,
      quantity,
      `${quantity} units of ${detectedModel || raw}`,
      undefined,
      { skipFile: true }
    );
  };

  // -------------------------------------------------------------
  // Mode 2: Auto-Load Inventory Checklist (No "Load Stock" button)
  // -------------------------------------------------------------
  const loadInventoryAuto = useCallback(async (raw: string) => {
    const clean = raw.trim();
    if (!clean || clean.length < 2) {
      setInventoryList([]);
      setResolvedSelectModel(null);
      setSelectedSerialNumbers([]);
      return;
    }

    try {
      setIsLoadingInventory(true);
      setErrorMsg('');
      setFeedback(null);

      const res = await apiPost<any>('/put/find-by-model-and-qty', {
        partNumber: clean,
        quantity: 0,
        page: 1,
        size: HARD_MAX_PICK_QUANTITY,
      });

      const model = res?.resolvedModelNumber || clean;
      setResolvedSelectModel(model);
      setSelectedSerialNumbers([]);

      if (res?.data && res.data.length > 0) {
        setInventoryList(res.data);
        const maxAllowed = Math.min(maxPickQuantityRef.current, res.data.length);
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
  }, []);

  const handleSelectModelInputChange = (val: string) => {
    setSelectModelInput(val);
    if (autoCheckTimeoutRef.current) clearTimeout(autoCheckTimeoutRef.current);
    autoCheckTimeoutRef.current = setTimeout(() => {
      loadInventoryAuto(val);
    }, 400);
  };

  const maxSelectTargetQty = Math.min(maxPickQuantity, Math.max(1, inventoryList.length));

  const openMaxQtyModal = () => {
    if (!isAdmin || isProcessing) return;
    setMaxQtyDraftInput(String(maxPickQuantity));
    setMaxQtyModalError('');
    setIsMaxQtyModalOpen(true);
  };

  const handleMaxQtyDraftChange = (rawVal: string) => {
    if (rawVal === '') {
      setMaxQtyDraftInput('');
      setMaxQtyModalError(`Enter a whole number between 1 and ${HARD_MAX_PICK_QUANTITY.toLocaleString()}.`);
      return;
    }
    if (!/^\d*$/.test(rawVal)) return;
    setMaxQtyDraftInput(rawVal);
    const parsed = parseInt(rawVal, 10);
    if (isNaN(parsed) || parsed < 1) {
      setMaxQtyModalError('Max quantity must be at least 1.');
    } else if (parsed > HARD_MAX_PICK_QUANTITY) {
      setMaxQtyModalError(`Maximum allowed limit is ${HARD_MAX_PICK_QUANTITY.toLocaleString()}.`);
    } else {
      setMaxQtyModalError('');
    }
  };

  const handleSaveMaxQuantity = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (!isAdmin || isSavingMaxQty) return;

    const clean = maxQtyDraftInput.trim();
    if (!/^\d+$/.test(clean)) {
      setMaxQtyModalError(`Enter a whole number between 1 and ${HARD_MAX_PICK_QUANTITY.toLocaleString()}.`);
      return;
    }
    const parsed = parseInt(clean, 10);
    if (isNaN(parsed) || parsed < 1 || parsed > HARD_MAX_PICK_QUANTITY) {
      setMaxQtyModalError(`Max quantity must be between 1 and ${HARD_MAX_PICK_QUANTITY.toLocaleString()}.`);
      return;
    }

    try {
      setIsSavingMaxQty(true);
      setMaxQtyModalError('');
      const res = await apiPut<{
        maxQuantity: number;
        updatedBy?: string | null;
        message?: string;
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

      const nextSelectCap = Math.min(savedMax, Math.max(1, inventoryList.length));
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
      const msg = err instanceof Error ? err.message : 'Failed to update Max Pick Quantity.';
      setMaxQtyModalError(msg);
    } finally {
      setIsSavingMaxQty(false);
    }
  };

  const updateSelectTargetQty = (rawNext: number) => {
    const nextTarget = Math.max(1, Math.min(maxSelectTargetQty, rawNext));
    selectTargetQtyRef.current = nextTarget;
    setSelectTargetQty(nextTarget);
    setSelectTargetInput(String(nextTarget));
    setSelectedSerialNumbers((prev) => (prev.length > nextTarget ? prev.slice(0, nextTarget) : prev));
  };

  const handleToggleSelectSerial = (serial: string) => {
    if (isProcessing) return;
    if (selectedSerialNumbers.includes(serial)) {
      setSelectedSerialNumbers((prev) => prev.filter((s) => s !== serial));
      return;
    }
    if (selectedSerialNumbers.length >= selectTargetQty) {
      return;
    }
    setSelectedSerialNumbers((prev) =>
      prev.includes(serial) || prev.length >= selectTargetQty ? prev : [...prev, serial]
    );
  };

  const handleSelectFirstN = () => {
    if (isProcessing) return;
    const toSelect = filteredInventory.slice(0, selectTargetQty).map((item) => item.serial_number);
    setSelectedSerialNumbers(toSelect);
  };

  const handleDeselectAll = () => {
    setSelectedSerialNumbers([]);
  };

  const filteredInventory = inventoryList.filter((item) => {
    if (!inventorySearch.trim()) return true;
    const query = inventorySearch.toLowerCase();
    return (
      item.serial_number.toLowerCase().includes(query) ||
      (item.process_status && item.process_status.toLowerCase().includes(query)) ||
      (item.pick_status && item.pick_status.toLowerCase().includes(query)) ||
      (item.handling_unit?.hu_id && item.handling_unit.hu_id.toLowerCase().includes(query)) ||
      (item.compartment?.compartment_number && String(item.compartment.compartment_number).includes(query))
    );
  });

  // Mode 2: Direct Execute Selected Serials Pick
  const handleExecuteSelectedPick = () => {
    if (!resolvedSelectModel || selectedSerialNumbers.length === 0 || isProcessing) return;

    const count = selectedSerialNumbers.length;
    const endpoint = `/pick/create/${encodeURIComponent(resolvedSelectModel)}/${count}`;

    executeSSEPick(
      endpoint,
      count,
      `${count} selected serials (${resolvedSelectModel})`,
      undefined,
      { serials: selectedSerialNumbers, skipFile: true }
    );
  };

  // -------------------------------------------------------------
  // Universal SSE Execution (MES Validation & Stock Completion)
  // -------------------------------------------------------------
  const executeSSEPick = (
    endpoint: string,
    expectedLineCount: number,
    label: string,
    targetBinHuIds?: string[],
    postBody?: { serials?: string[]; skipFile?: boolean }
  ) => {
    setLogs([]);
    setIsProcessing(true);
    setPickingBinHuIds(targetBinHuIds && targetBinHuIds.length > 0 ? targetBinHuIds : []);
    setIsCompleted(false);
    setCompletedInfo(null);
    setErrorMsg('');

    const onMessage = (data: any) => {
        if (data && typeof data === 'object') {
          setLogs((prev) => {
            const index = prev.findIndex((l) => l.activity === data.activity);
            if (index >= 0) {
              const updated = [...prev];
              updated[index] = data;
              return updated;
            }
            return [...prev, data];
          });

          if (data.status === 'FAILED') {
            setErrorMsg(data.message || 'Pick process failed.');
            setIsProcessing(false);
            setPickingBinHuIds([]);
          }

          if (
            (data.activity === 'PICK_COMPLETED' || data.activity === 'FILE_GENERATED') &&
            data.status === 'SUCCESS'
          ) {
            setIsProcessing(false);
            setPickingBinHuIds([]);
            const lineCount = data.lineCount || expectedLineCount;
            setCompletedInfo({
              fileName: data.fileName,
              pickId: data.pick_id,
              lineCount: lineCount,
              label: label,
            });

            // If explicit target bin IDs were passed
            const targeted =
              targetBinHuIds && targetBinHuIds.length > 0
                ? targetBinHuIds
                : [];

            if (pickPlan && targeted.length > 0) {
              const affectedBins = pickPlan.bins.filter((b) => targeted.includes(b.hu_id));
              const currentPicked = pickedBinsRef.current;
              const updatedBinsMap: Record<string, PickedBinRecord> = { ...currentPicked };
              for (const bin of affectedBins) {
                updatedBinsMap[bin.hu_id] = {
                  fileName: data.fileName,
                  pickId: data.pick_id,
                  lineCount: bin.qty,
                  pickedSerials: bin.serials,
                  pickedAt: new Date().toLocaleTimeString(),
                };
              }
              pickedBinsRef.current = updatedBinsMap;
              setPickedBins(updatedBinsMap);

              setCompletedBinFiles((prev) => [
                ...prev,
                {
                  fileName: data.fileName,
                  pickId: data.pick_id,
                  lineCount: lineCount,
                  huId: affectedBins.map((b) => b.hu_id).join(', '),
                },
              ]);

              const remaining = pickPlan.bins.filter((b) => !updatedBinsMap[b.hu_id]);
              const isAllDone = remaining.length === 0;
              setIsSessionFinished(isAllDone);
              setIsCompleted(isAllDone);
              setSelectedBinHuIds((prev) => prev.filter((id) => !targeted.includes(id)));
            } else {
              setIsCompleted(true);
              setIsSessionFinished(true);
            }
          }
        }
      };

    const onError = (err: unknown) => {
      setIsProcessing(false);
      setPickingBinHuIds([]);
      if (err instanceof Error && err.message) {
        setErrorMsg(err.message);
      }
    };
    const onComplete = () => {
      setIsProcessing(false);
      setPickingBinHuIds([]);
    };

    if (postBody) {
      connectPostSSE(endpoint, postBody, onMessage, onError, onComplete);
    } else {
      connectSSE(endpoint, onMessage, onError, onComplete);
    }
  };

  const handleDownloadFile = async () => {
    if (!completedInfo?.pickId) return;
    try {
      setIsDownloading(true);
      const { blob, fileName } = await apiDownloadFile('/pick/download-text-file', {
        id: completedInfo.pickId,
      });
      downloadBlob(blob, fileName);
    } catch (err: any) {
      alert(err.message || 'Error downloading pick file');
    } finally {
      setIsDownloading(false);
    }
  };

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

        /* Two-Column Split: Main workspace & Bin Allocation Plan get maximum width, Live MES monitor stays compact */
        .workstation-split {
          display: grid;
          grid-template-columns: minmax(0, 1fr) 360px;
          gap: 1.25rem;
          align-items: flex-start;
        }

        .workstation-split.single-col {
          grid-template-columns: minmax(0, 1fr);
        }

        @media (max-width: 1280px) {
          .workstation-split {
            grid-template-columns: minmax(0, 1fr) 330px;
          }
        }

        @media (max-width: 1024px) {
          .workstation-split {
            grid-template-columns: 1fr;
          }
          .panel-card.monitor-panel {
            position: static !important;
          }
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

        .panel-card.monitor-panel {
          position: sticky;
          top: 1rem;
        }

        /* 2-Segment Mode Toggle inside Workstation Header */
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

        /* Stepper */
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

        .stepper-btn:active:not(:disabled) {
          background: #cbd5e1;
          transform: scale(0.95);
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

        .inventory-row.limit-disabled {
          opacity: 0.5;
          cursor: not-allowed;
        }

        .inventory-row.limit-disabled:hover {
          background: transparent;
        }

        /* Primary Pick Button */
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

        /* Bin Plan & Bin Breakdown Cards */
        .bin-plan-container {
          background: #f8fafc;
          border: 1px solid #e2e8f0;
          border-radius: 10px;
          padding: 14px 16px;
          display: flex;
          flex-direction: column;
          gap: 12px;
        }

        .bin-card {
          background: #ffffff;
          border: 1.5px solid #e2e8f0;
          border-radius: 9px;
          padding: 11px 13px;
          display: flex;
          flex-direction: column;
          gap: 6px;
          transition: all 0.15s ease;
        }

        .bin-card.active {
          border-color: #d97706;
          background: #fffdf7;
          box-shadow: 0 0 0 3px rgba(217, 119, 6, 0.12);
        }

        .bin-card.completed {
          border-color: #86efac;
          background: #f0fdf4;
        }

        .serial-chips-grid {
          display: flex;
          flex-wrap: wrap;
          gap: 6px;
          margin-top: 5px;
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

        /* 40+ Bins Scalable Table Container */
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
          min-width: 620px;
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
          background: #fffbeb;
          box-shadow: inset 3px 0 0 #d97706;
        }

        .bin-dense-table tbody tr.active-row:hover {
          background: #fef3c7;
        }

        .bin-dense-table tbody tr.completed-row {
          background: #f0fdf4;
          box-shadow: inset 3px 0 0 #16a34a;
        }

        .bin-dense-table td {
          padding: 7px 10px;
          vertical-align: middle;
        }

        .bin-controls-grid {
          display: grid;
          grid-template-columns: minmax(190px, 1fr) auto auto;
          gap: 8px;
          align-items: center;
        }

        @media (max-width: 900px) {
          .bin-controls-grid {
            grid-template-columns: 1fr;
          }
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

        .view-mode-pill {
          border: 1px solid #e2e8f0;
          background: #ffffff;
          padding: 3px 8px;
          border-radius: 6px;
          font-size: 11px;
          font-weight: 600;
          color: #64748b;
          cursor: pointer;
          display: inline-flex;
          align-items: center;
          gap: 4px;
          transition: all 0.15s ease;
        }

        .view-mode-pill.active {
          background: #0f172a;
          color: #ffffff;
          border-color: #0f172a;
        }

        .bin-scan-box {
          background: #fffbeb;
          border: 1.5px solid #fde68a;
          border-radius: 9px;
          padding: 12px;
          display: flex;
          flex-direction: column;
          gap: 8px;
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

        /* State-aware Pick Action button per row */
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

        .btn-row-pick.unchecked.dimmed-unselected {
          background: #f8fafc;
          color: #64748b;
          border-color: #cbd5e1;
        }

        .btn-row-pick.unchecked.dimmed-unselected:hover:not(:disabled) {
          background: #fffbeb;
          color: #b45309;
          border-color: #f59e0b;
        }

        .btn-row-pick.checked {
          background: linear-gradient(135deg, #d97706 0%, #b45309 100%);
          color: #ffffff;
          border-color: #b45309;
          box-shadow: 0 2px 6px rgba(217, 119, 6, 0.28);
        }

        .btn-row-pick.checked:hover:not(:disabled) {
          background: linear-gradient(135deg, #b45309 0%, #92400e 100%);
          transform: translateY(-1px);
          box-shadow: 0 3px 8px rgba(217, 119, 6, 0.35);
        }

        .btn-row-pick.picking {
          background: #eff6ff;
          color: #1d4ed8;
          border-color: #93c5fd;
          cursor: wait;
        }

        .btn-row-pick.picked {
          background: #f0fdf4;
          color: #15803d;
          border-color: #86efac;
        }

        .btn-row-pick.picked:hover:not(:disabled) {
          background: #16a34a;
          border-color: #16a34a;
          color: #ffffff;
        }

        .btn-row-pick:disabled:not(.picking) {
          opacity: 0.55;
          cursor: not-allowed;
          transform: none;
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
          border: 1px solid #cbd5e1;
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
          background: #f8fafc;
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

        .bin-bottom-action-bar.is-sticky {
          position: sticky;
          bottom: 8px;
          z-index: 5;
          box-shadow: 0 6px 18px rgba(15, 23, 42, 0.12);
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

        /* Right Monitor Section */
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

        .download-btn {
          background: #2563eb;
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

        .logs-wrapper {
          border: 1px solid #e2e8f0;
          border-radius: 10px;
          padding: 1.1rem;
          background: #ffffff;
          min-height: 220px;
          max-height: 480px;
          overflow-y: auto;
          box-shadow: inset 0 1px 2px rgba(0, 0, 0, 0.02);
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
              Auto FIFO pick by quantity, or select specific serial numbers from Kardex storage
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
                setPickMode('quick');
                setFeedback(null);
                setErrorMsg('');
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
                setPickMode('select');
                setFeedback(null);
                setErrorMsg('');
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

      {/* Two-Column Split (Select Specific Serials) / Full-Width (Auto FIFO) */}
      <div className={`workstation-split ${pickMode === 'quick' ? 'single-col' : ''}`}>
        {/* Left Column: Command & Selection */}
        <div className="panel-card">

          {/* Feedback banner */}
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

          {/* Inline Error Banner in Auto FIFO mode (since right monitor card is only for Specific Serials) */}
          {pickMode === 'quick' && errorMsg && (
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

          {/* Inline Completion Banner in Auto FIFO mode when a direct pick finishes without a plan */}
          {pickMode === 'quick' && !pickPlan && isCompleted && completedInfo && (
            <div className="success-banner">
              <div className="d-flex align-items-center gap-3">
                <CheckCircle2 size={24} className="text-success flex-shrink-0" />
                <div>
                  <div className="fw-bold text-dark" style={{ fontSize: '13.5px' }}>
                    Pick Completed Successfully!
                  </div>
                  <div style={{ fontSize: '12px', color: '#15803d' }}>
                    Confirmed <strong>{completedInfo.lineCount || 1} unit{(completedInfo.lineCount || 1) > 1 ? 's' : ''}</strong> ({completedInfo.label}) and updated MES Kanban-Out.
                  </div>
                </div>
              </div>
              <button type="button" className="success-btn" onClick={handleResetAll}>
                <span>Pick Next</span>
                <ArrowRight size={14} />
              </button>
            </div>
          )}

          {/* Inline Live Timeline in Auto FIFO mode only when a direct SSE pick (e.g. Outside/NO_BIN) runs */}
          {pickMode === 'quick' && (isProcessing || logs.length > 0) && (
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
              <TimelineProgress
                logs={logs}
                steps={PICK_STEPS}
                isProcessing={isProcessing}
              />
              <div ref={logsEndRef} />
            </div>
          )}

          {/* =========================================================================
              MODE 1: AUTO PICK (FIFO BY QUANTITY) - BIN-WISE STAGED FLOW
             ========================================================================= */}
          {pickMode === 'quick' && (
            <div className="d-flex flex-column gap-3">
              {/* Side-by-Side: Scan Input + Quantity to Pick */}
              <div className="scan-qty-grid">
                {/* Barcode Input */}
                <div>
                  <div className="d-flex justify-content-between align-items-center mb-1" style={{ minHeight: '22px' }}>
                    <label className="field-label mb-0">
                      Scan Model Number or Serial Number
                    </label>
                    {isCheckingStock && (
                      <span className="text-muted d-flex align-items-center gap-1" style={{ fontSize: '11px' }}>
                        <Loader2 size={11} className="spin-animation" /> Checking stock &amp; bins...
                      </span>
                    )}
                    {availableStock !== null && !isCheckingStock && (
                      <span
                        className={`badge ${availableStock > 0 ? 'bg-success-subtle text-success border border-success-subtle' : 'bg-danger-subtle text-danger'}`}
                        style={{ fontSize: '11px' }}
                      >
                        {availableStock > 0 ? `${availableStock} available in Kardex` : 'No available stock'}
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

                {/* Quantity to Pick Control */}
                <div>
                  <div className="d-flex justify-content-between align-items-center mb-1 gap-2" style={{ minHeight: '22px' }}>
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
                          style={{ fontSize: '11px', fontWeight: 700, padding: '3px 8px', cursor: 'pointer' }}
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
                        title={quantity >= maxAllowedQty ? `Maximum reached (${maxAllowedQty})` : 'Increase Quantity'}
                      >
                        <Plus size={15} />
                      </button>
                    </div>

                    {/* Pick All / Pick Max Button */}
                    {availableStock !== null && availableStock > 1 && (
                      <button
                        type="button"
                        className="btn btn-sm btn-outline-secondary d-inline-flex align-items-center gap-1"
                        style={{ height: '44px', fontSize: '12px', fontWeight: 600, borderRadius: '8px', padding: '0 12px', whiteSpace: 'nowrap' }}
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

              {/* Quick Pick Action Button - Only shown when plan is not yet loaded */}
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

              {/* BIN ALLOCATION PLAN & BIN-WISE PICKING SECTION */}
              {isLoadingPlan && (
                <div className="text-center py-4 text-muted bg-light rounded border">
                  <Loader2 size={18} className="spin-animation mx-auto mb-1 text-warning" />
                  <div style={{ fontSize: '12px' }}>Analyzing FIFO inventory & bin distribution...</div>
                </div>
              )}

              {pickPlan && !isLoadingPlan && (
                <div className="bin-plan-container">
                  {/* Plan Summary Bar */}
                  <div className="d-flex align-items-center justify-content-between pb-2 border-bottom flex-wrap gap-2">
                    <div className="d-flex align-items-center gap-2">
                      <Layers size={17} className="text-warning" />
                      <strong style={{ fontSize: '13px', color: '#0f172a' }}>
                        Bin Allocation Plan ({pickPlan.allocatedQuantity} Units in {pickPlan.bins.length} Bins)
                      </strong>
                    </div>

                    <div className="d-flex align-items-center gap-2 flex-wrap">
                      <span className="badge bg-secondary-subtle text-secondary border" style={{ fontSize: '11px' }}>
                        {Object.keys(pickedBins).length} / {pickPlan.bins.length} Bins Picked
                      </span>
                    </div>
                  </div>

                  {/* Multi-Bin Search, Sort & Manual Selection Toolbar */}
                  <div className="d-flex flex-column gap-2 p-2 bg-white rounded border">
                    {/* Search + Sort + Status Filter */}
                    <div className="bin-controls-grid">
                      <div className="field-input-box" style={{ height: '32px' }}>
                        <Search size={14} className="field-icon" />
                        <input
                          type="text"
                          className="field-input"
                          placeholder={`Search ${pickPlan.bins.length} bins by Bin ID, serial, or #slot...`}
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

                      <div className="d-inline-flex align-items-center gap-1">
                        <ArrowUpDown size={13} color="#64748b" />
                        <select
                          className="bin-sort-select"
                          value={binSortBy}
                          onChange={(e) => setBinSortBy(e.target.value as 'FIFO' | 'QTY_DESC' | 'QTY_ASC' | 'HU_ASC')}
                          title="Sort bins"
                        >
                          <option value="FIFO">Sort: FIFO Priority</option>
                          <option value="QTY_DESC">Sort: Highest Qty First</option>
                          <option value="QTY_ASC">Sort: Lowest Qty First</option>
                          <option value="HU_ASC">Sort: Bin ID (A → Z)</option>
                        </select>
                      </div>

                      <div className="bin-filter-pills" role="group" aria-label="Filter bins by status">
                        {[
                          { key: 'ALL' as const, label: `All (${pickPlan.bins.length})` },
                          { key: 'UNPICKED' as const, label: `Pending (${planSelectionSummary.unpickedCount})` },
                          { key: 'SELECTED' as const, label: `Selected (${planSelectionSummary.selectedBins.length})` },
                          { key: 'PICKED' as const, label: `Picked (${planSelectionSummary.pickedCount})` },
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

                    {/* Multi-Bin Selection (Max 10) & Quick Execute */}
                    <div className="d-flex align-items-center justify-content-between flex-wrap gap-2 pt-1 border-top">
                      <div className="d-flex align-items-center gap-2 flex-wrap">
                        <span className="text-muted" style={{ fontSize: '11.5px', fontWeight: 600 }}>
                          Select up to {MAX_OPEN_LAYOUT_BINS} bins to open layout &amp; pick any bin in any order
                        </span>

                        {planSelectionSummary.unpickedLayoutCount > 0 && (
                          <button
                            type="button"
                            className="btn btn-sm btn-outline-primary py-0 px-2"
                            style={{ fontSize: '11px', height: '24px' }}
                            onClick={handleSelectNextTenBins}
                            disabled={isProcessing}
                            title={`Select up to ${MAX_OPEN_LAYOUT_BINS} unpicked bins from the current view`}
                          >
                            Select {Math.min(MAX_OPEN_LAYOUT_BINS, planSelectionSummary.unpickedLayoutCount)} Bins
                          </button>
                        )}

                        {planSelectionSummary.selectedBins.length > 0 && (
                          <button
                            type="button"
                            className="btn btn-sm btn-outline-secondary py-0 px-2"
                            style={{ fontSize: '11px', height: '24px' }}
                            onClick={handleClearSelectedBins}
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
                            onClick={executeSelectedBinPick}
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
                          onClick={() => setSelectionLimitNotice('')}
                          style={{ fontSize: '11px', textDecoration: 'none' }}
                        >
                          Dismiss
                        </button>
                      </div>
                    )}
                  </div>

                  {/* Dense Bin Table */}
                  {(() => {
                    const showActionColumn = pickPlan.bins.some(
                      (b) => !isLayoutBinId(b.hu_id) || Boolean(pickedBins[b.hu_id]?.fileName)
                    );
                    return (
                  <div className="bin-table-wrapper">
                      <table className="bin-dense-table">
                        <thead>
                          <tr>
                            <th style={{ width: '36px', textAlign: 'center' }} title={`Select up to ${MAX_OPEN_LAYOUT_BINS} bins to open layout`}>
                              Sel
                            </th>
                            <th style={{ width: '176px' }}>Bin ID</th>
                            <th style={{ width: '58px', textAlign: 'center' }}>Qty</th>
                            <th>Serial Numbers &amp; Slots</th>
                            <th style={{ width: '115px', textAlign: 'center' }}>Status</th>
                            {showActionColumn && (
                              <th style={{ width: '140px', textAlign: 'right' }}>Pick Action</th>
                            )}
                          </tr>
                        </thead>
                        <tbody>
                          {filteredPlanBins.length === 0 && (
                            <tr>
                              <td colSpan={showActionColumn ? 6 : 5} className="text-center py-4 text-muted">
                                {binSearchQuery
                                  ? `No bins match "${binSearchQuery}".`
                                  : 'No bins match the selected status filter.'}
                              </td>
                            </tr>
                          )}
                          {filteredPlanBins.map((bin: PickPlanBin) => {
                            const isPicked = Boolean(pickedBins[bin.hu_id]);
                            const selectionIdx = selectedBinHuIds.indexOf(bin.hu_id);
                            const isSelected = selectionIdx >= 0;
                            const hasLayout = isLayoutBinId(bin.hu_id);
                            const atSelectionLimit =
                              !isSelected && selectedBinHuIds.length >= MAX_OPEN_LAYOUT_BINS;
                            const partialSerialSet = new Set(
                              (partialPickedSerialsByBin[bin.hu_id] || []).map((s) =>
                                s.toUpperCase()
                              )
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
                            const fifoRank = fifoRankMap.get(bin.hu_id);
                            const holdCount = bin.items.filter((it) => it.pick_status === 'HOLD').length;
                            const rtnCount = bin.items.filter(
                              (it) => it.pick_status !== 'HOLD' && it.process_status?.toUpperCase().includes('RTN')
                            ).length;

                            return (
                              <tr
                                key={bin.hu_id}
                                className={`${isPicked ? 'completed-row' : isSelected || isCurrentlyPicking ? 'active-row' : ''}`}
                                onClick={() => {
                                  if (!isPicked) handleToggleBinSelect(bin.hu_id);
                                }}
                                style={{
                                  cursor: !isPicked && hasLayout ? 'pointer' : 'default',
                                  userSelect: 'none',
                                }}
                              >
                                {/* Checkbox */}
                                <td style={{ textAlign: 'center' }}>
                                  {!isPicked ? (
                                    hasLayout ? (
                                      <div
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          handleToggleBinSelect(bin.hu_id);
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

                                {/* Bin ID + FIFO Rank + HOLD/RTN Alerts */}
                                <td>
                                  <div className="d-flex flex-column gap-1">
                                    <div className="d-flex align-items-center gap-1">
                                      {fifoRank && (
                                        <span className="fifo-rank-tag" title={`FIFO Priority #${fifoRank}`}>
                                          #{fifoRank}
                                        </span>
                                      )}
                                      <Boxes size={13} className={isPicked ? 'text-success' : isSelected ? 'text-warning' : 'text-secondary'} />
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

                                {/* Quantity */}
                                <td style={{ textAlign: 'center' }}>
                                  <span className="badge bg-primary-subtle text-primary border border-primary-subtle">
                                    {partialPickedCount > 0 && !isPicked ? `${remainingQty}/${bin.qty}` : bin.qty}
                                  </span>
                                </td>

                                {/* Serials & Slots (Sorted by Slot #) */}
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
                                              : {})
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

                                {/* Status */}
                                <td style={{ textAlign: 'center' }}>
                                  {isPicked ? (
                                    <span className="bin-status-pill picked">
                                      <Check size={10} />
                                      <span>Picked ({pickedData?.lineCount})</span>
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
                                    <span className="bin-status-pill selected">
                                      <span>{partialPickedCount}/{bin.qty} Done</span>
                                    </span>
                                  ) : (
                                    <span className="bin-status-pill pending">
                                      <span>Pending</span>
                                    </span>
                                  )}
                                </td>

                                {/* Optional Action (only shown when Outside/NO_BIN or Pick File download exists) */}
                                {showActionColumn && (
                                  <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                                    <div className="d-inline-flex align-items-center justify-content-end gap-1">
                                      {isPicked && pickedData?.pickId && pickedData?.fileName ? (
                                        <button
                                          type="button"
                                          className="btn-row-pick picked"
                                          onClick={(e) => {
                                            e.stopPropagation();
                                            if (pickedData.pickId) {
                                              handleDownloadFileById(pickedData.pickId);
                                            }
                                          }}
                                          disabled={isDownloading}
                                          title={`Download generated pick file (${pickedData.fileName})`}
                                        >
                                          <Download size={12} />
                                          <span>Pick File</span>
                                        </button>
                                      ) : isCurrentlyPicking ? (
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
                                            executeBinPick(bin);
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
                    );
                  })()}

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
                          onClick={executeSelectedBinPick}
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
                            Taking half only? ({sessionPickedSummary.units} of {pickPlan.allocatedQuantity} units picked)
                          </div>
                          <div className="text-muted" style={{ fontSize: '11px' }}>
                            Stopping now keeps unpicked bins safe in Kardex with zero false Kanban-Out.
                          </div>
                        </div>

                        <button
                          type="button"
                          className="btn-finish-early"
                          onClick={handleFinishEarly}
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
                            onClick={() => {
                              setIsSessionFinished(false);
                              setSelectedBinHuIds([]);
                              setSelectionLimitNotice('');
                            }}
                          >
                            Resume Picking
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn btn-sm btn-success d-inline-flex align-items-center gap-1"
                          onClick={handleResetAll}
                        >
                          <span>Pick Next Model</span>
                          <ArrowRight size={13} />
                        </button>
                      </div>
                    </div>
                  )}


                </div>
              )}
            </div>
          )}

          {/* =========================================================================
              MODE 2: SELECT SPECIFIC SERIALS (AUTO-LOADS AS YOU TYPE/SCAN)
             ========================================================================= */}
          {pickMode === 'select' && (
            <div className="d-flex flex-column gap-3">
              {/* Model Input with Auto-Load */}
              <div>
                <div className="d-flex justify-content-between align-items-center mb-1">
                  <label className="field-label mb-0">
                    Scan or Enter Model Number
                  </label>
                  {isLoadingInventory && (
                    <span className="text-muted d-flex align-items-center gap-1" style={{ fontSize: '11px' }}>
                      <Loader2 size={11} className="spin-animation" /> Loading available stock...
                    </span>
                  )}
                  {inventoryList.length > 0 && (
                    <span className="badge bg-success-subtle text-success border border-success-subtle" style={{ fontSize: '11px' }}>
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

              {/* Target Quantity Stepper */}
              {inventoryList.length > 0 && (
                <div className="d-flex align-items-center justify-content-between p-2 rounded bg-light border">
                  <div>
                    <strong style={{ fontSize: '13px', color: '#0f172a' }}>
                      Model: {resolvedSelectModel}
                    </strong>
                    <div style={{ fontSize: '11px', color: '#64748b' }}>
                      Available in Kardex: {inventoryList.length} units
                    </div>
                  </div>

                  <div className="d-flex align-items-center gap-2">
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

                    {inventoryList.length > 1 && (
                      <button
                        type="button"
                        className="btn btn-sm btn-outline-secondary py-0 px-2"
                        style={{ height: '34px', fontSize: '11.5px', fontWeight: 600, borderRadius: '6px', whiteSpace: 'nowrap' }}
                        onClick={() => updateSelectTargetQty(maxSelectTargetQty)}
                        disabled={isProcessing || selectTargetQty === maxSelectTargetQty}
                        title={`Pick up to ${maxSelectTargetQty.toLocaleString()} units`}
                      >
                        {inventoryList.length > maxPickQuantity
                          ? `Max (${maxPickQuantity.toLocaleString()})`
                          : `All (${inventoryList.length})`}
                      </button>
                    )}

                    {isAdmin ? (
                      <button
                        type="button"
                        className="badge bg-primary-subtle text-primary border border-primary-subtle d-inline-flex align-items-center gap-1"
                        style={{ fontSize: '11px', fontWeight: 700, padding: '4px 8px', cursor: 'pointer', height: '34px' }}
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
                        style={{ fontSize: '11px', fontWeight: 600, padding: '4px 8px', height: '34px' }}
                        title={`Maximum allowable quantity per pick session is ${maxPickQuantity.toLocaleString()}`}
                      >
                        Max: {maxPickQuantity.toLocaleString()}
                      </span>
                    )}
                  </div>
                </div>
              )}

              {/* Serials Checklist */}
              {inventoryList.length > 0 && (
                <div className="p-2 rounded bg-light border d-flex flex-column gap-2">
                  {/* Toolbar */}
                  <div className="d-flex align-items-center justify-content-between flex-wrap gap-2">
                    <div className="d-flex align-items-center gap-2 flex-wrap">
                      <span
                        className={`badge ${
                          selectedSerialNumbers.length >= selectTargetQty ? 'bg-success' : 'bg-primary'
                        } text-white`}
                      >
                        Selected: {selectedSerialNumbers.length} / {selectTargetQty}
                      </span>

                      {selectedSerialNumbers.length >= selectTargetQty && (
                        <span
                          className="text-success fw-semibold"
                          style={{ fontSize: '11px' }}
                        >
                          Target reached — uncheck one or increase Target to pick more
                        </span>
                      )}
                    </div>

                    <div className="d-flex align-items-center gap-1">
                      <button
                        type="button"
                        className="btn btn-sm btn-outline-secondary py-1 px-2"
                        style={{ fontSize: '11.5px' }}
                        onClick={handleSelectFirstN}
                        disabled={isProcessing}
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

                  {/* Filter Search */}
                  <div className="field-input-box">
                    <Search size={14} className="field-icon" />
                    <input
                      type="text"
                      className="field-input"
                      placeholder="Filter serials, status (HOLD / RTN) or slot..."
                      value={inventorySearch}
                      onChange={(e) => setInventorySearch(e.target.value)}
                      style={{ height: '34px', fontSize: '12px' }}
                    />
                  </div>

                  {/* Serials List */}
                  <div className="inventory-table-container">
                    {filteredInventory.map((item) => {
                      const isSelected = selectedSerialNumbers.includes(item.serial_number);
                      const isHold = item.pick_status === 'HOLD';
                      const isLockedAtLimit = !isSelected && selectedSerialNumbers.length >= selectTargetQty;
                      return (
                        <div
                          key={item.serial_number}
                          className={`inventory-row ${isSelected ? 'selected' : ''} ${
                            isLockedAtLimit ? 'limit-disabled' : ''
                          } ${isHold ? 'border-danger-subtle' : ''}`}
                          onClick={() => handleToggleSelectSerial(item.serial_number)}
                          title={
                            isLockedAtLimit
                              ? `Target limit reached (${selectTargetQty}). Uncheck a serial or increase Target.`
                              : undefined
                          }
                        >
                          <div className={`${isLockedAtLimit ? 'text-secondary' : 'text-primary'} flex-shrink-0`}>
                            {isSelected ? <CheckSquare size={16} /> : <Square size={16} />}
                          </div>

                          <div className="d-flex align-items-center gap-1 flex-1 flex-wrap">
                            <span className="font-monospace fw-bold text-dark">
                              {item.serial_number}
                            </span>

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

                            {item.process_status && item.process_status.toUpperCase().includes('RTN') && (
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

                          <div className="d-flex align-items-center gap-1 text-muted" style={{ fontSize: '11px' }}>
                            <MapPin size={11} />
                            <span>
                              {item.handling_unit?.hu_id || 'Bin'} (Slot #{item.compartment?.compartment_number || '-'})
                            </span>
                            {item.handling_unit?.hu_id && (
                              <button
                                type="button"
                                className={`btn-inline-copy ${copiedKey === `m2-bin:${item.serial_number}` ? 'copied' : ''}`}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  handleCopyBinName(item.handling_unit!.hu_id!, `m2-bin:${item.serial_number}`);
                                }}
                                title={`Copy Bin ID (${item.handling_unit.hu_id})`}
                                aria-label={`Copy Bin ID ${item.handling_unit.hu_id}`}
                              >
                                {copiedKey === `m2-bin:${item.serial_number}` ? <Check size={11} /> : <Copy size={11} />}
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Execute Selected Pick Button */}
              <button
                type="button"
                className="btn-pick-execute mt-1"
                onClick={handleExecuteSelectedPick}
                disabled={isProcessing || selectedSerialNumbers.length === 0}
              >
                <PackageMinus size={18} />
                <span>
                  {isProcessing
                    ? 'Validating & Processing Selected Serials...'
                    : selectedSerialNumbers.length === 0
                    ? selectModelInput.trim()
                      ? 'Select Serial Numbers from List Above'
                      : 'Scan or Enter Model Number to View Serials'
                    : `Pick ${selectedSerialNumbers.length} Selected Serials → Confirm Pick`}
                </span>
              </button>
            </div>
          )}
        </div>

        {/* Right Column: Live MES Verification & Status Monitor (Only for Select Specific Serials) */}
        {pickMode === 'select' && (
          <div className="panel-card monitor-panel">
            <div className="d-flex align-items-center justify-content-between pb-2 border-bottom">
              <h2 className="panel-title d-flex align-items-center gap-2 m-0" style={{ fontSize: '15px' }}>
                <ShieldCheck size={18} className="text-success" />
                <span>Live MES Verification &amp; Pick Status</span>
              </h2>

              {isProcessing && (
                <span className="badge bg-primary-subtle text-primary border border-primary-subtle d-inline-flex align-items-center gap-1 py-1 px-2">
                  <Loader2 size={12} className="spin-animation" /> Processing Live
                </span>
              )}
            </div>

            {/* Success Banner */}
            {isCompleted && (
              <div className="success-banner">
                <div className="d-flex align-items-center gap-3">
                  <CheckCircle2 size={26} className="text-success flex-shrink-0" />
                  <div>
                    <div className="fw-bold text-dark" style={{ fontSize: '14px' }}>
                      Pick Completed Successfully!
                    </div>
                    <div style={{ fontSize: '12.5px', color: '#15803d' }}>
                      Confirmed{' '}
                      <strong>
                        {completedInfo?.lineCount || 1} unit{completedInfo?.lineCount && completedInfo.lineCount > 1 ? 's' : ''}
                      </strong>{' '}
                      ({completedInfo?.label}) and updated MES Kanban-Out.
                      {completedInfo?.fileName ? (
                        <>
                          {' '}
                          File: <span className="font-monospace fw-bold">{completedInfo.fileName}</span>
                        </>
                      ) : null}
                    </div>
                  </div>
                </div>

                <div className="d-flex align-items-center gap-2">
                  {completedInfo?.pickId && completedInfo?.fileName && (
                    <button
                      type="button"
                      className="download-btn"
                      onClick={handleDownloadFile}
                      disabled={isDownloading}
                    >
                      <Download size={14} />
                      <span>{isDownloading ? 'Downloading...' : 'Download Pick File'}</span>
                    </button>
                  )}

                  <button type="button" className="success-btn" onClick={handleResetAll}>
                    <span>Pick Next</span>
                    <ArrowRight size={14} />
                  </button>
                </div>
              </div>
            )}

            {/* Bin Pick Files Generated List */}
            {completedBinFiles.length > 0 && (
              <div
                style={{
                  background: '#f8fafc',
                  border: '1px solid #e2e8f0',
                  borderRadius: '10px',
                  padding: '12px',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '8px',
                }}
              >
                <div className="d-flex align-items-center justify-content-between">
                  <strong style={{ fontSize: '13px', color: '#0f172a' }}>
                    Generated Bin Pick Files ({completedBinFiles.length}):
                  </strong>
                  <span className="badge bg-success-subtle text-success border border-success-subtle" style={{ fontSize: '11px' }}>
                    {completedBinFiles.reduce((acc, f) => acc + f.lineCount, 0)} Units Picked
                  </span>
                </div>

                <div className="d-flex flex-column gap-2">
                  {completedBinFiles.map((file, idx) => (
                    <div
                      key={idx}
                      className="p-2 rounded bg-white border d-flex flex-column gap-1"
                      style={{ fontSize: '12px' }}
                    >
                      <div className="d-flex align-items-center justify-content-between flex-wrap gap-1">
                        <span className="badge bg-secondary-subtle text-secondary border font-monospace">
                          Bin {file.huId}
                        </span>
                        <span className="badge bg-success-subtle text-success border border-success-subtle" style={{ fontSize: '11px' }}>
                          {file.lineCount} unit{file.lineCount > 1 ? 's' : ''}
                        </span>
                      </div>

                      <div className="d-flex align-items-center justify-content-between gap-2 mt-1">
                        <span
                          className="font-monospace fw-bold text-dark text-truncate"
                          title={file.fileName}
                          style={{ fontSize: '11.5px', maxWidth: '250px' }}
                        >
                          {file.fileName}
                        </span>

                        <button
                          type="button"
                          className="btn btn-sm btn-outline-primary py-1 px-2 d-inline-flex align-items-center gap-1 flex-shrink-0"
                          style={{ fontSize: '11.5px', borderRadius: '6px' }}
                          onClick={() => handleDownloadFileById(file.pickId)}
                          disabled={isDownloading}
                        >
                          <Download size={12} />
                          <span>Download</span>
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Error Banner */}
            {errorMsg && (
              <div
                style={{
                  background: '#fef2f2',
                  border: '1px solid #fecaca',
                  borderRadius: '10px',
                  padding: '0.85rem 1.1rem',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '10px',
                  color: '#991b1b',
                  fontSize: '13px',
                }}
              >
                <AlertCircle size={20} className="flex-shrink-0" />
                <div className="flex-1">
                  <strong>Error: </strong> {errorMsg}
                </div>
                <button
                  type="button"
                  className="btn btn-sm btn-outline-danger ms-auto"
                  style={{ fontSize: '12px', padding: '3px 8px' }}
                  onClick={() => setErrorMsg('')}
                >
                  Dismiss
                </button>
              </div>
            )}

            {/* Timeline Logs Section */}
            <div className="logs-wrapper">
              {logs.length === 0 && !isProcessing && !isCompleted && (
                <div className="text-center py-5 text-muted" style={{ fontSize: '13px' }}>
                  <Clock size={32} className="text-secondary opacity-50 mb-2 d-block mx-auto" />
                  Select serials on the left and click Pick. Live MES validation will stream here.
                </div>
              )}

              {(isProcessing || logs.length > 0) && (
                <>
                  <TimelineProgress
                    logs={logs}
                    steps={PICK_STEPS}
                    isProcessing={isProcessing}
                  />
                  <div ref={logsEndRef} />
                </>
              )}
            </div>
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
