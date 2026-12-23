'use client';

import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useRouter } from 'next/navigation';
import { apiGet, apiPost } from '@/lib/api';
import { copyToClipboard } from '@/lib/clipboard';
import { useAuth } from '@/context/AuthContext';
import { HandlingUnit, Compartment } from '@/types/hu';
import { HUStatusBadge } from '@/components/bins/HUStatusBadge';
import { CompartmentGrid } from '@/components/bins/CompartmentGrid';
import { BinPickScanPanel } from '@/components/pick/BinPickScanPanel';
import {
  BinLockInfo,
  PickQueueItem,
  CompletedPickRecord,
  classifyCompartments,
  recordLayoutSerialPickInSession,
  clearPickWorkstationSession,
  cancelPendingLockRelease,
  scheduleLockRelease,
} from '@/lib/pickSession';
import { Loader } from '@/components/shared/Loader';
import {
  ArrowLeft,
  AlertCircle,
  RefreshCw,
  Copy,
  Check,
  CheckCheck,
  Layers,
  Barcode,
  PackageMinus,
  Eye,
  Boxes,
  Zap,
  CheckCircle2,
  X,
  MapPin,
} from 'lucide-react';

export interface BinTargetConfig {
  huId: string;
  modelFilter?: string;
  requestedQty?: number;
  allocatedSerials?: string[];
  fifoRank?: number;
  vlmName?: string | null;
  locationCode?: string | null;
}

interface PickBinLayoutWorkspaceProps {
  bins: BinTargetConfig[];
  initialActiveHuId?: string;
  isBatchMode?: boolean;
}

interface ComputedBinState {
  config: BinTargetConfig;
  hu: HandlingUnit | null;
  error: string;
  compartments: Compartment[];
  allEligibleItems: PickQueueItem[];
  holdItems: PickQueueItem[];
  otherModelItems: PickQueueItem[];
  totalOccupiedCount: number;
  otherModelCount: number;
  pickableQueue: PickQueueItem[];
  completedHistory: CompletedPickRecord[];
  totalTargetCount: number;
  remainingNeededCount: number;
  showAllModels: boolean;
  fifoOrderMap: Record<number, number>;
}

export const PickBinLayoutWorkspace: React.FC<PickBinLayoutWorkspaceProps> = ({
  bins,
  initialActiveHuId,
  isBatchMode = false,
}) => {
  const router = useRouter();
  const { canPick, isLoading: authLoading } = useAuth();

  const [selectedActiveHuId, setSelectedActiveHuId] = useState<string>(
    initialActiveHuId || bins[0]?.huId || ''
  );

  const activeHuId = useMemo(() => {
    if (selectedActiveHuId && bins.some((b) => b.huId === selectedActiveHuId)) {
      return selectedActiveHuId;
    }
    if (initialActiveHuId && bins.some((b) => b.huId === initialActiveHuId)) {
      return initialActiveHuId;
    }
    return bins[0]?.huId || '';
  }, [selectedActiveHuId, bins, initialActiveHuId]);
  const [huById, setHuById] = useState<Record<string, HandlingUnit>>({});
  const [errorById, setErrorById] = useState<Record<string, string>>({});
  const [lockErrorById, setLockErrorById] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const explicitExitRef = useRef(false);
  const releasedCompletedBinsRef = useRef<Set<string>>(new Set());
  const [refreshingHuId, setRefreshingHuId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const [showAllModelsByBin, setShowAllModelsByBin] = useState<Record<string, boolean>>({});
  const [selectedSlotByBin, setSelectedSlotByBin] = useState<Record<string, number | null>>({});
  const [selectionNoticeByBin, setSelectionNoticeByBin] = useState<Record<string, string>>({});
  const [lockedSerialsByBin, setLockedSerialsByBin] = useState<Record<string, string[] | null>>({});
  const [justPickedSlotsByBin, setJustPickedSlotsByBin] = useState<
    Record<string, Record<number, { serial_number: string; model_number?: string }>>
  >({});
  const [completedHistoryByBin, setCompletedHistoryByBin] = useState<
    Record<string, CompletedPickRecord[]>
  >({});

  const [isScanProcessing, setIsScanProcessing] = useState(false);
  const [isFinishingPick, setIsFinishingPick] = useState(false);
  const [autoSwitchOnScan, setAutoSwitchOnScan] = useState(true);
  const [switchBanner, setSwitchBanner] = useState<string | null>(null);
  const [binScanQuery, setBinScanQuery] = useState('');
  const [binScanError, setBinScanError] = useState<string | null>(null);
  const [pendingAutoPick, setPendingAutoPick] = useState<{
    huId: string;
    serialNumber: string;
    nonce: number;
  } | null>(null);

  const binsSignature = useMemo(
    () =>
      bins
        .map(
          (b) =>
            `${b.huId}:${b.modelFilter || ''}:${b.requestedQty || 0}:${(b.allocatedSerials || []).join(',')}`
        )
        .join('|'),
    [bins]
  );

  useEffect(() => {
    if (!authLoading && !canPick) {
      router.replace('/error/403');
    }
  }, [authLoading, canPick, router]);

  const computeInitialLockedSerials = useCallback(
    (config: BinTargetConfig, hu: HandlingUnit): string[] | null => {
      if (config.allocatedSerials && config.allocatedSerials.length > 0) {
        return config.allocatedSerials.map((s) => s.toUpperCase());
      }
      const reqQty = config.requestedQty ?? 0;
      if (reqQty > 0) {
        const modelFilter = (config.modelFilter || '').trim();
        const { allEligibleItems } = classifyCompartments(
          hu.compartments || [],
          {},
          modelFilter,
          !modelFilter
        );
        if (allEligibleItems.length === 0) return null;
        return allEligibleItems
          .slice(0, reqQty)
          .map((item) => item.serial_number.toUpperCase());
      }
      return null;
    },
    []
  );

  useEffect(() => {
    if (!canPick || bins.length === 0) return;
    let active = true;
    const allHuIds = bins.map((b) => b.huId).filter(Boolean);
    const modelForLock = bins.find((b) => b.modelFilter)?.modelFilter?.trim() || null;

    Promise.all([
      Promise.allSettled(
        bins.map((b) => apiGet<HandlingUnit>(`/hu/${encodeURIComponent(b.huId)}/layout`))
      ),
      (async () => {
        if (allHuIds.length === 0) return {} as Record<string, string>;
        try {
          await apiPost('/pick/bin-locks/acquire', {
            huIds: allHuIds,
            modelNumber: modelForLock,
            mode: 'layout',
          });
          return {} as Record<string, string>;
        } catch (err: unknown) {
          const nextLockErrors: Record<string, string> = {};
          try {
            const locksRes = await apiGet<{ otherLockMap?: Record<string, BinLockInfo> }>(
              '/pick/bin-locks'
            );
            const otherMap = locksRes?.otherLockMap || {};
            const unlockedHuIds: string[] = [];
            for (const huId of allHuIds) {
              const other = otherMap[huId.toUpperCase()];
              if (other) {
                const owner =
                  other.locked_by_name || other.locked_by_user_id || 'another operator';
                nextLockErrors[huId] = `Bin ${huId} is currently being worked on by ${owner}.`;
              } else {
                unlockedHuIds.push(huId);
              }
            }
            if (unlockedHuIds.length > 0) {
              await apiPost('/pick/bin-locks/acquire', {
                huIds: unlockedHuIds,
                modelNumber: modelForLock,
                mode: 'layout',
              }).catch(() => { });
            }
          } catch {
            const fallbackMsg =
              err instanceof Error
                ? err.message
                : 'Bin is currently locked by another operator.';
            for (const huId of allHuIds) {
              nextLockErrors[huId] = fallbackMsg;
            }
          }
          return nextLockErrors;
        }
      })(),
    ]).then(([results, initialLockErrors]) => {
      if (!active) return;

      const nextHuMap: Record<string, HandlingUnit> = {};
      const nextErrMap: Record<string, string> = {};
      const computedLocks: Record<string, string[] | null> = {};

      results.forEach((result, idx) => {
        const config = bins[idx];
        if (!config) return;
        if (result.status === 'fulfilled') {
          nextHuMap[config.huId] = result.value;
          computedLocks[config.huId] = computeInitialLockedSerials(config, result.value);
        } else {
          const msg =
            result.reason instanceof Error
              ? result.reason.message
              : `Failed to load bin ${config.huId} layout`;
          nextErrMap[config.huId] = msg;
        }
      });

      setHuById(nextHuMap);
      setErrorById(nextErrMap);
      setLockErrorById(initialLockErrors);
      setLockedSerialsByBin((prev) => {
        const merged: Record<string, string[] | null> = { ...prev };
        for (const [huId, lockList] of Object.entries(computedLocks)) {
          if (merged[huId] === undefined) {
            merged[huId] = lockList;
          }
        }
        return merged;
      });
      setLoading(false);
    });

    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canPick, binsSignature, computeInitialLockedSerials]);

  // Mount/unmount lock release guard (handles sidebar exit or browser back without breaking StrictMode)
  useEffect(() => {
    if (!canPick || bins.length === 0) return;
    cancelPendingLockRelease();
    explicitExitRef.current = false;
    const huIdsToRelease = bins.map((b) => b.huId).filter(Boolean);

    return () => {
      if (explicitExitRef.current || huIdsToRelease.length === 0) return;
      scheduleLockRelease(() => {
        void apiPost('/pick/bin-locks/release', { huIds: huIdsToRelease }).catch(() => { });
      });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canPick, binsSignature]);

  const fetchSingleLayout = useCallback(
    async (huId: string, silent = false) => {
      const config = bins.find((b) => b.huId === huId);
      try {
        if (!silent) setRefreshingHuId(huId);
        const res = await apiGet<HandlingUnit>(`/hu/${encodeURIComponent(huId)}/layout`);
        setHuById((prev) => ({ ...prev, [huId]: res }));
        setErrorById((prev) => {
          if (!prev[huId]) return prev;
          const next = { ...prev };
          delete next[huId];
          return next;
        });
        if (config) {
          setLockedSerialsByBin((prev) => {
            if (prev[huId] !== undefined) return prev;
            return { ...prev, [huId]: computeInitialLockedSerials(config, res) };
          });
        }
      } catch (err: unknown) {
        const message =
          err instanceof Error ? err.message : `Failed to load bin ${huId} layout`;
        setErrorById((prev) => ({ ...prev, [huId]: message }));
      } finally {
        if (!silent) setRefreshingHuId(null);
      }
    },
    [bins, computeInitialLockedSerials]
  );

  const computedByBin = useMemo(() => {
    const map: Record<string, ComputedBinState> = {};

    for (const config of bins) {
      const hu = huById[config.huId] || null;
      const error = lockErrorById[config.huId] || errorById[config.huId] || '';
      const compartments = hu?.compartments
        ? [...hu.compartments].sort((a, b) => a.compartment_number - b.compartment_number)
        : [];

      const modelFilter = (config.modelFilter || '').trim();
      const showAllModels = showAllModelsByBin[config.huId] ?? !modelFilter;
      const justPickedSlots = justPickedSlotsByBin[config.huId] || {};

      const {
        allEligibleItems,
        holdItems,
        otherModelItems,
        totalOccupiedCount,
        otherModelCount,
      } = classifyCompartments(compartments, justPickedSlots, modelFilter, showAllModels);

      const lockedSerials = lockedSerialsByBin[config.huId];
      let pickableQueue: PickQueueItem[];
      if (lockedSerials !== undefined && lockedSerials !== null) {
        const allowedSet = new Set(lockedSerials);
        pickableQueue = allEligibleItems.filter((item) =>
          allowedSet.has(item.serial_number.toUpperCase())
        );
      } else if ((config.requestedQty ?? 0) > 0) {
        pickableQueue = allEligibleItems.slice(0, config.requestedQty);
      } else {
        pickableQueue = allEligibleItems;
      }

      const completedHistory = completedHistoryByBin[config.huId] || [];
      const remainingNeededCount = pickableQueue.length;
      const totalTargetCount = remainingNeededCount + completedHistory.length;

      const fifoOrderMap: Record<number, number> = {};
      for (const item of pickableQueue) {
        fifoOrderMap[item.compartment_number] = item.fifoRank;
      }

      map[config.huId] = {
        config,
        hu,
        error,
        compartments,
        allEligibleItems,
        holdItems,
        otherModelItems,
        totalOccupiedCount,
        otherModelCount,
        pickableQueue,
        completedHistory,
        totalTargetCount,
        remainingNeededCount,
        showAllModels,
        fifoOrderMap,
      };
    }

    return map;
  }, [
    bins,
    huById,
    errorById,
    lockErrorById,
    showAllModelsByBin,
    justPickedSlotsByBin,
    lockedSerialsByBin,
    completedHistoryByBin,
  ]);

  // Immediately release each bin's lock as soon as its allocated targets complete
  const completedReleaseIdsKey = useMemo(() => {
    return bins
      .filter((b) => {
        const st = computedByBin[b.huId];
        return Boolean(
          st &&
          st.hu &&
          !st.error &&
          st.remainingNeededCount === 0 &&
          (st.completedHistory.length > 0 || st.totalTargetCount === 0)
        );
      })
      .map((b) => b.huId)
      .join(',');
  }, [bins, computedByBin]);

  useEffect(() => {
    if (!canPick || !completedReleaseIdsKey) return;
    const finishedHuIds = completedReleaseIdsKey.split(',').filter(Boolean);
    const toRelease = finishedHuIds.filter(
      (id) => !releasedCompletedBinsRef.current.has(id.toUpperCase())
    );
    if (toRelease.length === 0) return;
    for (const id of toRelease) {
      releasedCompletedBinsRef.current.add(id.toUpperCase());
    }
    void apiPost('/pick/bin-locks/release', { huIds: toRelease }).catch(() => { });
  }, [canPick, completedReleaseIdsKey]);

  // Heartbeat 5-min layout locks every 25s for bins with remaining targets
  const activeLockedLayoutBinsKey = useMemo(() => {
    return bins
      .filter((b) => {
        const st = computedByBin[b.huId];
        return Boolean(st && st.hu && !st.error && st.remainingNeededCount > 0);
      })
      .map((b) => b.huId)
      .join(',');
  }, [bins, computedByBin]);

  const layoutModelForHeartbeat =
    bins.find((b) => b.modelFilter)?.modelFilter?.trim() || null;

  useEffect(() => {
    if (!canPick || !activeLockedLayoutBinsKey) return;
    const huIds = activeLockedLayoutBinsKey.split(',').filter(Boolean);
    if (huIds.length === 0) return;

    const sendHeartbeat = async () => {
      try {
        const res = await apiPost<{ conflicts?: BinLockInfo[] }>('/pick/bin-locks/heartbeat', {
          huIds,
          modelNumber: layoutModelForHeartbeat,
          mode: 'layout',
        });
        if (res?.conflicts && res.conflicts.length > 0) {
          const conflictUpdates: Record<string, string> = {};
          for (const c of res.conflicts) {
            const matchedHuId =
              huIds.find((id) => id.toUpperCase() === String(c.hu_id || '').toUpperCase()) ||
              c.hu_id;
            const owner = c.locked_by_name || c.locked_by_user_id || 'another operator';
            conflictUpdates[matchedHuId] =
              `Bin ${matchedHuId} lock was transferred to ${owner}.`;
          }
          setLockErrorById((prev) => ({ ...prev, ...conflictUpdates }));
        }
      } catch {
        // Ignore transient network errors
      }
    };

    const timer = setInterval(() => {
      void sendHeartbeat();
    }, 25000);
    return () => clearInterval(timer);
  }, [canPick, activeLockedLayoutBinsKey, layoutModelForHeartbeat]);

  const navigateBackToPlan = useCallback(async () => {
    explicitExitRef.current = true;
    cancelPendingLockRelease();
    const allHuIds = bins.map((b) => b.huId).filter(Boolean);
    if (allHuIds.length > 0) {
      try {
        await apiPost('/pick/bin-locks/release', { huIds: allHuIds });
      } catch {
        // Ignore release errors when returning
      }
    }
    router.push('/app/pick');
  }, [bins, router]);

  const handleFinishPickNow = useCallback(async () => {
    if (isFinishingPick || isScanProcessing) return;
    setIsFinishingPick(true);
    explicitExitRef.current = true;
    cancelPendingLockRelease();
    const allHuIds = bins.map((b) => b.huId).filter(Boolean);
    if (allHuIds.length > 0) {
      try {
        await apiPost('/pick/bin-locks/release', { huIds: allHuIds });
      } catch {
        // Ignore release errors when finishing pick
      }
    }
    clearPickWorkstationSession();
    router.push('/app/pick');
  }, [bins, isFinishingPick, isScanProcessing, router]);

  const activeBinState = computedByBin[activeHuId] || computedByBin[bins[0]?.huId];

  const batchSummary = useMemo(() => {
    let totalPickedUnits = 0;
    let totalUnits = 0;
    let completedBinsCount = 0;
    const remainingBins: ComputedBinState[] = [];

    for (const b of bins) {
      const st = computedByBin[b.huId];
      if (!st) continue;
      totalPickedUnits += st.completedHistory.length;
      totalUnits += st.totalTargetCount;
      if (st.hu && st.remainingNeededCount === 0) {
        completedBinsCount += 1;
      } else if (!st.error) {
        remainingBins.push(st);
      }
    }

    const otherRemainingBins = remainingBins.filter((st) => st.config.huId !== activeHuId);
    const nextRemainingBinHuId = otherRemainingBins[0]?.config.huId ?? null;
    const batchPct = totalUnits > 0 ? Math.round((totalPickedUnits / totalUnits) * 100) : 0;

    return {
      totalBins: bins.length,
      completedBinsCount,
      remainingBinsCount: remainingBins.length,
      nextRemainingBinHuId,
      totalPickedUnits,
      totalUnits,
      batchPct,
    };
  }, [bins, computedByBin, activeHuId]);

  const otherOpenedBinSerials = useMemo(() => {
    const list: string[] = [];
    for (const b of bins) {
      if (b.huId === activeHuId) continue;
      const st = computedByBin[b.huId];
      if (!st) continue;
      for (const item of st.pickableQueue) list.push(item.serial_number);
      for (const h of st.holdItems) list.push(h.serial_number);
    }
    return list;
  }, [bins, activeHuId, computedByBin]);

  const activeSelectedSlot = activeBinState
    ? selectedSlotByBin[activeBinState.config.huId] ?? null
    : null;

  const activeTarget = useMemo(() => {
    if (!activeBinState || activeBinState.remainingNeededCount <= 0 || activeSelectedSlot === null) {
      return null;
    }
    return (
      activeBinState.pickableQueue.find(
        (item) => item.compartment_number === activeSelectedSlot
      ) ?? null
    );
  }, [activeBinState, activeSelectedSlot]);

  const handleSelectCompartmentForPick = useCallback(
    (comp: Compartment) => {
      if (!activeBinState || activeBinState.remainingNeededCount <= 0) return;
      const huId = activeBinState.config.huId;
      const modelFilter = (activeBinState.config.modelFilter || '').trim();

      const held = activeBinState.holdItems.find(
        (h) => h.compartment_number === comp.compartment_number
      );
      if (held) {
        setSelectionNoticeByBin((prev) => ({
          ...prev,
          [huId]: `Slot #${comp.compartment_number} (${held.serial_number}) is ON HOLD and cannot be picked.`,
        }));
        return;
      }

      const targetItem = activeBinState.pickableQueue.find(
        (item) => item.compartment_number === comp.compartment_number
      );
      if (targetItem) {
        setSelectionNoticeByBin((prev) => ({ ...prev, [huId]: '' }));
        setSelectedSlotByBin((prev) => ({
          ...prev,
          [huId]: prev[huId] === comp.compartment_number ? null : comp.compartment_number,
        }));
        return;
      }

      const inBinOtherSlot = activeBinState.allEligibleItems.find(
        (item) => item.compartment_number === comp.compartment_number
      );
      if (inBinOtherSlot) {
        setSelectionNoticeByBin((prev) => ({
          ...prev,
          [huId]: `Slot #${comp.compartment_number} (${inBinOtherSlot.serial_number}) is outside the ${activeBinState.totalTargetCount} allocated pick unit(s) for this bin.`,
        }));
        return;
      }

      const other = activeBinState.otherModelItems.find(
        (item) => item.compartment_number === comp.compartment_number
      );
      if (other) {
        setSelectionNoticeByBin((prev) => ({
          ...prev,
          [huId]: `Slot #${comp.compartment_number} contains model ${other.model_number} (filtered to ${modelFilter}).`,
        }));
      }
    },
    [activeBinState]
  );

  const handleCopyId = async (huId: string) => {
    const ok = await copyToClipboard(huId);
    if (!ok) return;
    setCopiedId(huId);
    setTimeout(() => setCopiedId((prev) => (prev === huId ? null : prev)), 1800);
  };

  const handleSerialPickCompleted = useCallback(
    (huId: string, item: PickQueueItem, pickId?: number | null) => {
      setSelectedSlotByBin((prev) => ({ ...prev, [huId]: null }));
      setSelectionNoticeByBin((prev) => ({ ...prev, [huId]: '' }));
      setJustPickedSlotsByBin((prev) => ({
        ...prev,
        [huId]: {
          ...(prev[huId] || {}),
          [item.compartment_number]: {
            serial_number: item.serial_number,
            model_number: item.model_number,
          },
        },
      }));
      setCompletedHistoryByBin((prev) => ({
        ...prev,
        [huId]: [
          {
            compartment_number: item.compartment_number,
            serial_number: item.serial_number,
            model_number: item.model_number,
            pickedAt: new Date().toLocaleTimeString(),
          },
          ...(prev[huId] || []),
        ],
      }));

      recordLayoutSerialPickInSession(huId, item.serial_number, pickId);
      void fetchSingleLayout(huId, true);
    },
    [fetchSingleLayout]
  );

  const handleFindAndPickInOtherBin = useCallback(
    (rawSerial: string): { handled: boolean; message?: string } => {
      if (bins.length <= 1) return { handled: false };
      const clean = rawSerial.trim();
      if (!clean) return { handled: false };
      const lower = clean.toLowerCase();

      for (const b of bins) {
        if (b.huId === activeHuId) continue;
        const st = computedByBin[b.huId];
        if (!st) continue;

        const match = st.pickableQueue.find(
          (item) => item.serial_number.toLowerCase() === lower
        );
        if (match) {
          if (!autoSwitchOnScan) {
            return {
              handled: false,
              message: `Serial ${match.serial_number} belongs to ${b.huId} (Slot #${match.compartment_number}). Click ${b.huId} above or turn ON Auto-Switch.`,
            };
          }
          setSelectedActiveHuId(b.huId);
          setSelectedSlotByBin((prev) => ({
            ...prev,
            [b.huId]: match.compartment_number,
          }));
          setSwitchBanner(
            `Auto-switched to ${b.huId} (Slot #${match.compartment_number}) for serial ${match.serial_number}`
          );
          setPendingAutoPick({
            huId: b.huId,
            serialNumber: match.serial_number,
            nonce: Date.now(),
          });
          return { handled: true };
        }

        const held = st.holdItems.find(
          (h) => h.serial_number.toLowerCase() === lower
        );
        if (held) {
          return {
            handled: false,
            message: `Serial ${held.serial_number} in ${b.huId} (Slot #${held.compartment_number}) is ON HOLD and cannot be picked.`,
          };
        }
      }

      return { handled: false };
    },
    [bins, activeHuId, computedByBin, autoSwitchOnScan]
  );

  const handleConsumeAutoPick = useCallback(() => {
    setPendingAutoPick(null);
  }, []);

  const openedBinIds = useMemo(() => bins.map((b) => b.huId), [bins]);

  const resolveOpenedBinMatch = useCallback(
    (rawInput: string, allowUniqueSuffix = false) => {
      const clean = rawInput.trim();
      if (!clean) return null;
      const upper = clean.toUpperCase();
      const compact = upper.replace(/[^A-Z0-9]/g, '');

      const exact = bins.find((b) => {
        const bUpper = b.huId.toUpperCase();
        const bCompact = bUpper.replace(/[^A-Z0-9]/g, '');
        return bUpper === upper || bCompact === compact;
      });
      if (exact) return exact;

      if (!allowUniqueSuffix || clean.length < 2) return null;
      const strippedQuery = clean.replace(/^0+/, '');
      const suffixMatches = bins.filter((b) => {
        const bUpper = b.huId.toUpperCase();
        const bNumeric = bUpper.replace(/^.*?(\d+)$/, '$1').replace(/^0+/, '');
        return (
          bUpper.endsWith(upper) ||
          (strippedQuery.length > 0 && bNumeric === strippedQuery)
        );
      });
      return suffixMatches.length === 1 ? suffixMatches[0] : null;
    },
    [bins]
  );

  const openMatchedBinByScan = useCallback(
    (rawInput: string, allowUniqueSuffix = false): { handled: boolean; message?: string } => {
      if (bins.length <= 1 || isScanProcessing) return { handled: false };
      const matched = resolveOpenedBinMatch(rawInput, allowUniqueSuffix);
      if (!matched) {
        return { handled: false };
      }
      const st = computedByBin[matched.huId];
      const pickedCount = st?.completedHistory.length ?? 0;
      const totalCount =
        st?.totalTargetCount ??
        (matched.allocatedSerials?.length || matched.requestedQty || 0);
      setSelectedActiveHuId(matched.huId);
      setBinScanError(null);
      setBinScanQuery('');
      setSwitchBanner(
        matched.huId === activeHuId
          ? `Bin ${matched.huId} is already open (${pickedCount}/${totalCount} picked)`
          : `Switched to Bin ${matched.huId} (${pickedCount}/${totalCount} picked)`
      );
      return { handled: true };
    },
    [bins.length, isScanProcessing, resolveOpenedBinMatch, computedByBin, activeHuId]
  );

  const handleBinScanInputChange = (val: string) => {
    setBinScanQuery(val);
    if (binScanError) setBinScanError(null);
    if (isScanProcessing || !val.trim()) return;
    // Auto-open immediately when barcode/input matches an exact opened Bin ID
    const exactMatch = resolveOpenedBinMatch(val, false);
    if (exactMatch) {
      openMatchedBinByScan(val, false);
    }
  };

  const handleBinScanSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (isScanProcessing) return;
    const clean = binScanQuery.trim();
    if (!clean) return;
    const res = openMatchedBinByScan(clean, true);
    if (!res.handled) {
      setBinScanError(`Bin "${clean}" is not in these ${bins.length} opened bins.`);
    }
  };

  if (authLoading || loading) {
    return (
      <Loader
        message={
          bins.length > 1
            ? `Loading ${bins.length} selected bins for Pick...`
            : `Loading bin ${bins[0]?.huId || ''} for Pick...`
        }
      />
    );
  }

  if (!canPick) {
    return null;
  }

  if (bins.length === 0 || !activeBinState) {
    return (
      <div className="d-flex flex-column align-items-center justify-content-center py-5">
        <AlertCircle size={44} className="text-danger mb-3" />
        <h4 className="fw-bold text-dark">No bins selected for layout</h4>
        <p className="text-muted" style={{ fontSize: '14px' }}>
          Select 1 to 10 bins on the Pick Workstation first.
        </p>
        <button
          type="button"
          onClick={() => void navigateBackToPlan()}
          className="btn btn-sm btn-primary mt-2"
        >
          Back to Pick Workstation
        </button>
      </div>
    );
  }

  const showBatchStrip = isBatchMode || bins.length > 1;
  const currentHu = activeBinState.hu;
  const currentHuId = activeBinState.config.huId;
  const currentModelFilter = (activeBinState.config.modelFilter || '').trim();
  const currentRequestedQty = activeBinState.config.requestedQty ?? 0;
  const hasLockedTargets = Boolean(
    activeBinState.config.allocatedSerials && activeBinState.config.allocatedSerials.length > 0
  );
  const currentPct =
    activeBinState.totalTargetCount > 0
      ? Math.round(
        (activeBinState.completedHistory.length / activeBinState.totalTargetCount) * 100
      )
      : 0;
  const canFinishPartialPick =
    batchSummary.totalPickedUnits > 0 &&
    batchSummary.totalPickedUnits < batchSummary.totalUnits;

  return (
    <div className="pick-bin-layout-page">
      <style jsx>{`
        .pick-bin-layout-page {
          width: 100%;
          display: flex;
          flex-direction: column;
          gap: 0.5rem;
          flex: 1;
        }

        .batch-switcher-card {
          width: 100%;
          background: #ffffff;
          border: 1px solid #e2e8f0;
          border-radius: 10px;
          padding: 8px 12px;
          display: flex;
          flex-direction: column;
          gap: 8px;
          box-shadow: 0 1px 3px rgba(0, 0, 0, 0.04);
        }

        .batch-switcher-header {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 10px;
          flex-wrap: wrap;
        }

        .bin-quick-scan-form {
          display: inline-flex;
          align-items: center;
          gap: 4px;
          background: #f8fafc;
          border: 1.5px solid #cbd5e1;
          border-radius: 7px;
          padding: 2px 4px 2px 8px;
          transition: border-color 0.14s ease, box-shadow 0.14s ease;
        }

        .bin-quick-scan-form:focus-within {
          border-color: #d97706;
          background: #ffffff;
          box-shadow: 0 0 0 2px rgba(217, 119, 6, 0.15);
        }

        .bin-quick-scan-input {
          border: none;
          outline: none;
          background: transparent;
          width: 158px;
          font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
          font-size: 12px;
          font-weight: 700;
          color: #0f172a;
        }

        .bin-quick-scan-input::placeholder {
          font-family: inherit;
          font-weight: 500;
          color: #94a3b8;
        }

        .bin-quick-scan-btn {
          border: none;
          background: #d97706;
          color: #ffffff;
          font-size: 11px;
          font-weight: 700;
          padding: 3px 9px;
          border-radius: 5px;
          cursor: pointer;
          transition: background 0.14s ease;
        }

        .bin-quick-scan-btn:hover:not(:disabled) {
          background: #b45309;
        }

        .bin-quick-scan-btn:disabled {
          opacity: 0.5;
          cursor: not-allowed;
        }

        .batch-tabs-grid {
          display: grid;
          grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
          gap: 6px;
        }

        .batch-bin-tab {
          border: 1.5px solid #e2e8f0;
          background: #f8fafc;
          border-radius: 8px;
          padding: 6px 9px;
          display: flex;
          flex-direction: column;
          gap: 3px;
          text-align: left;
          cursor: pointer;
          transition: all 0.14s ease;
          min-width: 0;
        }

        .batch-bin-tab:hover:not(:disabled) {
          border-color: #f59e0b;
          background: #fffbeb;
        }

        .batch-bin-tab:disabled {
          opacity: 0.65;
          cursor: not-allowed;
        }

        .batch-bin-tab.is-active {
          border-color: #d97706;
          background: #fffbeb;
          box-shadow: 0 0 0 2px rgba(217, 119, 6, 0.18);
        }

        .batch-bin-tab.is-done {
          border-color: #86efac;
          background: #f0fdf4;
        }

        .batch-bin-tab.is-done.is-active {
          border-color: #16a34a;
          box-shadow: 0 0 0 2px rgba(22, 163, 74, 0.2);
        }

        .batch-bin-tab.is-error {
          border-color: #fca5a5;
          background: #fef2f2;
        }

        .auto-switch-pill {
          border: 1px solid #cbd5e1;
          background: #f8fafc;
          color: #475569;
          font-size: 11px;
          font-weight: 700;
          border-radius: 7px;
          padding: 4px 9px;
          display: inline-flex;
          align-items: center;
          gap: 5px;
          cursor: pointer;
          transition: all 0.14s ease;
        }

        .auto-switch-pill.enabled {
          background: #fffbeb;
          border-color: #f59e0b;
          color: #92400e;
        }

        .top-command-bar {
          width: 100%;
          background: #ffffff;
          border: 1px solid #e2e8f0;
          border-radius: 10px;
          padding: 7px 12px;
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 10px;
          box-shadow: 0 1px 3px rgba(0, 0, 0, 0.04);
          flex-wrap: wrap;
        }

        .cmd-left {
          display: flex;
          align-items: center;
          gap: 8px;
          flex-wrap: wrap;
        }

        .cmd-right {
          display: flex;
          align-items: center;
          gap: 8px;
          flex-wrap: wrap;
        }

        .btn-nav-chip {
          display: inline-flex;
          align-items: center;
          gap: 5px;
          background: #f8fafc;
          border: 1px solid #cbd5e1;
          color: #334155;
          font-size: 12px;
          font-weight: 700;
          padding: 4px 10px;
          border-radius: 7px;
          text-decoration: none;
          cursor: pointer;
        }

        .btn-nav-chip:hover {
          background: #f1f5f9;
          color: #0f172a;
        }

        .hu-id-box {
          display: inline-flex;
          align-items: center;
          gap: 5px;
          background: #fff7ed;
          border: 1px solid #fed7aa;
          color: #c2410c;
          font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
          font-size: 12.5px;
          font-weight: 800;
          padding: 4px 9px;
          border-radius: 7px;
        }

        .copy-btn-mini {
          border: none;
          background: transparent;
          padding: 2px;
          display: inline-flex;
          align-items: center;
          color: #9a3412;
          cursor: pointer;
        }

        .meta-chip {
          display: inline-flex;
          align-items: center;
          gap: 4px;
          font-size: 11.5px;
          color: #475569;
          background: #f8fafc;
          border: 1px solid #e2e8f0;
          padding: 3px 8px;
          border-radius: 6px;
        }

        .progress-compact-block {
          min-width: 190px;
          display: flex;
          flex-direction: column;
          gap: 3px;
        }

        .progress-compact-labels {
          display: flex;
          justify-content: space-between;
          font-size: 11px;
          color: #334155;
        }

        .progress-compact-track {
          height: 6px;
          border-radius: 999px;
          background: #e2e8f0;
          overflow: hidden;
        }

        .progress-compact-fill {
          height: 100%;
          border-radius: 999px;
          background: linear-gradient(90deg, #f59e0b 0%, #16a34a 100%);
          transition: width 0.25s ease;
        }

        .workspace-split-row {
          display: flex;
          gap: 12px;
          align-items: stretch;
          flex: 1;
        }

        .scan-panel-column {
          flex: 0 0 365px;
          width: 365px;
          max-width: 100%;
          min-width: 320px;
          display: flex;
          flex-direction: column;
          position: sticky;
          top: 0.75rem;
        }

        @media (max-width: 1080px) {
          .workspace-split-row {
            flex-direction: column;
            align-items: stretch;
          }
          .scan-panel-column {
            flex: 1 1 auto;
            width: 100%;
            position: static;
          }
        }

        .layout-card {
          background: #ffffff;
          border: 1px solid #e2e8f0;
          border-radius: 10px;
          padding: 10px 12px;
          display: flex;
          flex-direction: column;
          gap: 8px;
          box-shadow: 0 1px 3px rgba(0, 0, 0, 0.04);
        }

        .layout-toolbar {
          display: flex;
          align-items: center;
          justify-content: space-between;
          flex-wrap: wrap;
          gap: 8px;
        }

        .toolbar-title {
          font-size: 13.5px;
          font-weight: 800;
          color: #0f172a;
          margin: 0;
        }

        .legend-group {
          display: flex;
          align-items: center;
          gap: 10px;
          flex-wrap: wrap;
          font-size: 11px;
          color: #475569;
          font-weight: 600;
        }

        .legend-item {
          display: inline-flex;
          align-items: center;
          gap: 4px;
        }

        .legend-indicator {
          width: 8px;
          height: 8px;
          border-radius: 50%;
          display: inline-block;
        }
      `}</style>

      {/* Multi-Bin Selector Strip (up to 10 bins — pick any bin in any order) */}
      {showBatchStrip && (
        <div className="batch-switcher-card">
          <div className="batch-switcher-header">
            <div className="d-flex align-items-center gap-2 flex-wrap">
              <button
                type="button"
                onClick={() => void navigateBackToPlan()}
                className="btn-nav-chip"
                title="Back to Pick Workstation"
              >
                <ArrowLeft size={13} />
                <span>Pick Workstation</span>
              </button>

              {canFinishPartialPick && (
                <button
                  type="button"
                  onClick={() => void handleFinishPickNow()}
                  disabled={isScanProcessing || isFinishingPick}
                  className="btn btn-sm btn-success fw-bold d-inline-flex align-items-center gap-1"
                  style={{ fontSize: '12px', padding: '4px 10px', borderRadius: '7px' }}
                  title={`Finish now with ${batchSummary.totalPickedUnits} picked unit(s), release unpicked bins & pick next`}
                >
                  <CheckCheck size={13} />
                  <span>
                    {isFinishingPick
                      ? 'Finishing...'
                      : `Finish Pick (${batchSummary.totalPickedUnits} Picked)`}
                  </span>
                </button>
              )}

              <div className="d-flex align-items-center gap-2">
                <Boxes size={15} className="text-warning" />
                <strong style={{ fontSize: '12.5px', color: '#0f172a' }}>
                  Opened Bins ({batchSummary.totalBins}) — Pick Any Bin You Wish
                </strong>
              </div>

              <span
                className={`badge ${batchSummary.completedBinsCount === batchSummary.totalBins &&
                  batchSummary.totalBins > 0
                  ? 'bg-success text-white'
                  : 'bg-warning-subtle text-warning-emphasis border border-warning-subtle'
                  }`}
                style={{ fontSize: '11px' }}
              >
                {batchSummary.completedBinsCount} / {batchSummary.totalBins} Bins Completed
              </span>
            </div>

            <div className="d-flex align-items-center gap-3 flex-wrap">
              {bins.length > 1 && (
                <form
                  onSubmit={handleBinScanSubmit}
                  className="bin-quick-scan-form"
                  title="Scan or enter a Bin ID (e.g. BIN-00504 or 504) to open its layout immediately"
                >
                  <Barcode size={14} className="text-warning flex-shrink-0" />
                  <input
                    type="text"
                    className="bin-quick-scan-input"
                    placeholder="Scan / Enter Bin ID..."
                    value={binScanQuery}
                    onChange={(e) => handleBinScanInputChange(e.target.value)}
                    disabled={isScanProcessing}
                    aria-label="Scan or enter Bin ID to open"
                  />
                  <button
                    type="submit"
                    className="bin-quick-scan-btn"
                    disabled={isScanProcessing || !binScanQuery.trim()}
                  >
                    Open
                  </button>
                </form>
              )}

              {bins.length > 1 && (
                <button
                  type="button"
                  className={`auto-switch-pill ${autoSwitchOnScan ? 'enabled' : ''}`}
                  onClick={() => setAutoSwitchOnScan((v) => !v)}
                  disabled={isScanProcessing}
                  title="When ON, scanning any serial automatically switches to that bin and picks it"
                >
                  <Zap size={12} />
                  <span>Auto-Switch Bin on Scan: {autoSwitchOnScan ? 'ON' : 'OFF'}</span>
                </button>
              )}

              <div className="progress-compact-block" style={{ minWidth: '175px' }}>
                <div className="progress-compact-labels">
                  <span>
                    Batch: <strong>{batchSummary.totalPickedUnits}</strong> / {batchSummary.totalUnits} ({batchSummary.batchPct}%)
                  </span>
                </div>
                <div className="progress-compact-track">
                  <div
                    className="progress-compact-fill"
                    style={{ width: `${batchSummary.batchPct}%` }}
                  />
                </div>
              </div>
            </div>
          </div>

          <div className="batch-tabs-grid" role="tablist" aria-label="Selected Bins">
            {bins.map((b, idx) => {
              const st = computedByBin[b.huId];
              const isActive = b.huId === currentHuId;
              const isError = Boolean(st?.error);
              const isDone = Boolean(st?.hu && st.remainingNeededCount === 0);
              const pickedCount = st?.completedHistory.length ?? 0;
              const totalCount = st?.totalTargetCount ?? (b.allocatedSerials?.length || b.requestedQty || 0);

              return (
                <button
                  key={b.huId}
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  disabled={isScanProcessing}
                  onClick={() => {
                    setSelectedActiveHuId(b.huId);
                    setSwitchBanner(null);
                  }}
                  className={`batch-bin-tab ${isActive ? 'is-active' : ''} ${isDone ? 'is-done' : ''} ${isError ? 'is-error' : ''}`}
                  title={
                    isScanProcessing
                      ? 'Wait for current serial validation to finish'
                      : `Switch to ${b.huId} (${pickedCount}/${totalCount} picked)`
                  }
                >
                  <div className="d-flex align-items-center justify-content-between gap-1">
                    <span className="font-monospace fw-bold text-dark text-truncate" style={{ fontSize: '12px' }}>
                      {b.fifoRank ? `#${b.fifoRank} ` : `${idx + 1}. `}
                      {b.huId}
                    </span>
                    <div className="d-flex align-items-center gap-1 flex-shrink-0">
                      {(st?.hu?.vlm_name || b.vlmName) && (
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
                          title={st?.hu?.location_code || b.locationCode || st?.hu?.vlm_name || b.vlmName || undefined}
                        >
                          {st?.hu?.vlm_name || b.vlmName}
                        </span>
                      )}
                      {isDone ? (
                        <CheckCircle2 size={13} className="text-success flex-shrink-0" />
                      ) : isError ? (
                        <AlertCircle size={13} className="text-danger flex-shrink-0" />
                      ) : null}
                    </div>
                  </div>
                  <div className="d-flex align-items-center justify-content-between gap-1" style={{ fontSize: '10.5px' }}>
                    <span
                      className={
                        isError
                          ? 'text-danger fw-bold'
                          : isDone
                            ? 'text-success fw-bold'
                            : isActive
                              ? 'text-warning-emphasis fw-bold'
                              : 'text-muted'
                      }
                    >
                      {isError
                        ? 'Load error'
                        : isDone
                          ? `Done (${pickedCount}/${totalCount})`
                          : `${pickedCount}/${totalCount} picked`}
                    </span>
                    {isActive && (
                      <span
                        className="badge"
                        style={{
                          fontSize: '9px',
                          padding: '1px 4px',
                          background: isDone ? '#16a34a' : '#d97706',
                          color: '#ffffff',
                        }}
                      >
                        OPEN
                      </span>
                    )}
                  </div>
                </button>
              );
            })}
          </div>

          {binScanError && (
            <div
              className="px-2 py-1 rounded border d-flex align-items-center justify-content-between gap-2"
              style={{
                background: '#fef2f2',
                borderColor: '#fecaca',
                color: '#991b1b',
                fontSize: '11.5px',
                fontWeight: 600,
              }}
            >
              <span className="d-inline-flex align-items-center gap-2">
                <AlertCircle size={13} />
                {binScanError}
              </span>
              <button
                type="button"
                className="btn btn-sm btn-link p-0 text-danger"
                onClick={() => setBinScanError(null)}
                aria-label="Dismiss bin scan error"
              >
                <X size={13} />
              </button>
            </div>
          )}

          {switchBanner && (
            <div
              className="px-2 py-1 rounded border d-flex align-items-center justify-content-between gap-2"
              style={{
                background: '#eff6ff',
                borderColor: '#bfdbfe',
                color: '#1e40af',
                fontSize: '11.5px',
                fontWeight: 600,
              }}
            >
              <span className="d-inline-flex align-items-center gap-2">
                <Zap size={13} />
                {switchBanner}
              </span>
              <button
                type="button"
                className="btn btn-sm btn-link p-0 text-primary"
                onClick={() => setSwitchBanner(null)}
                aria-label="Dismiss notice"
              >
                <X size={13} />
              </button>
            </div>
          )}
        </div>
      )}

      {/* Top Pick Command Bar for Active Bin */}
      <div className="top-command-bar">
        <div className="cmd-left">
          {!showBatchStrip && (
            <>
              <button
                type="button"
                onClick={() => void navigateBackToPlan()}
                className="btn-nav-chip"
                title="Back to Pick Workstation"
              >
                <ArrowLeft size={13} />
                <span>Pick Workstation</span>
              </button>

              {canFinishPartialPick && (
                <button
                  type="button"
                  onClick={() => void handleFinishPickNow()}
                  disabled={isScanProcessing || isFinishingPick}
                  className="btn btn-sm btn-success fw-bold d-inline-flex align-items-center gap-1"
                  style={{ fontSize: '12px', padding: '4px 10px', borderRadius: '7px' }}
                  title={`Finish now with ${batchSummary.totalPickedUnits} picked unit(s), release unpicked bins & pick next`}
                >
                  <CheckCheck size={13} />
                  <span>
                    {isFinishingPick
                      ? 'Finishing...'
                      : `Finish Pick (${batchSummary.totalPickedUnits} Picked)`}
                  </span>
                </button>
              )}
            </>
          )}

          <div className="hu-id-box">
            <PackageMinus size={13} />
            <span>{currentHu?.hu_id || currentHuId}</span>
            <button
              type="button"
              className="copy-btn-mini"
              onClick={() => void handleCopyId(currentHu?.hu_id || currentHuId)}
              title="Copy Bin ID"
            >
              {copiedId === (currentHu?.hu_id || currentHuId) ? (
                <Check size={11} className="text-success" />
              ) : (
                <Copy size={11} />
              )}
            </button>
          </div>

          {currentHu && (
            <>
              <span className="meta-chip">
                <Barcode size={12} className="text-secondary" />
                <strong>{currentHu.bin_type?.bin_name || 'CON_BINC'}</strong>
              </span>

              <span className="meta-chip">
                <Layers size={12} className="text-primary" />
                <span>{currentHu.bin_type?.name || 'Bin Carrier'}</span>
              </span>

              <HUStatusBadge status={currentHu.hu_status} />
            </>
          )}

          {(currentHu?.vlm_name || currentHu?.location_code || activeBinState.config.vlmName || activeBinState.config.locationCode) && (
            <span
              className="meta-chip"
              style={{
                background: '#eff6ff',
                borderColor: '#bfdbfe',
                color: '#1d4ed8',
              }}
              title={
                currentHu?.location_code ||
                activeBinState.config.locationCode ||
                currentHu?.vlm_name ||
                activeBinState.config.vlmName ||
                undefined
              }
            >
              <MapPin size={12} />
              <strong>{currentHu?.vlm_name || activeBinState.config.vlmName || 'VLM'}</strong>
              {(currentHu?.location_code || activeBinState.config.locationCode) && (
                <span className="font-monospace" style={{ fontSize: '11px', color: '#334155' }}>
                  · {currentHu?.location_code || activeBinState.config.locationCode}
                </span>
              )}
            </span>
          )}

          {currentModelFilter && (
            <button
              type="button"
              className="btn btn-sm py-0 px-2 d-inline-flex align-items-center gap-1"
              style={{
                height: '24px',
                fontSize: '11px',
                fontWeight: 700,
                background: activeBinState.showAllModels ? '#f1f5f9' : '#fffbeb',
                color: activeBinState.showAllModels ? '#334155' : '#b45309',
                border: `1px solid ${activeBinState.showAllModels ? '#cbd5e1' : '#fcd34d'}`,
              }}
              onClick={() => {
                setSelectedSlotByBin((prev) => ({ ...prev, [currentHuId]: null }));
                setSelectionNoticeByBin((prev) => ({ ...prev, [currentHuId]: '' }));
                if (currentRequestedQty === 0 && !hasLockedTargets) {
                  setShowAllModelsByBin((prev) => ({
                    ...prev,
                    [currentHuId]: !activeBinState.showAllModels,
                  }));
                }
              }}
              disabled={currentRequestedQty > 0 || hasLockedTargets}
              title={
                currentRequestedQty > 0 || hasLockedTargets
                  ? `Picking ${activeBinState.totalTargetCount} allocated unit(s) of ${currentModelFilter}`
                  : activeBinState.showAllModels
                    ? `Showing all models in bin (${activeBinState.totalOccupiedCount}). Click to filter to ${currentModelFilter}.`
                    : `Filtered to ${currentModelFilter}. Click to show all occupied parts in bin.`
              }
            >
              <Eye size={11} />
              <span>
                {activeBinState.showAllModels
                  ? `All Models (${activeBinState.totalOccupiedCount})`
                  : `Model: ${currentModelFilter}${activeBinState.otherModelCount > 0
                    ? ` (+${activeBinState.otherModelCount} other)`
                    : ''
                  }`}
              </span>
            </button>
          )}
        </div>

        <div className="cmd-right">
          <div className="progress-compact-block">
            <div className="progress-compact-labels">
              <span>
                <strong>{activeBinState.completedHistory.length}</strong> /{' '}
                {activeBinState.totalTargetCount} Picked ({currentPct}%)
              </span>
              <span className="text-muted">
                {activeBinState.remainingNeededCount} remaining
              </span>
            </div>
            <div className="progress-compact-track">
              <div className="progress-compact-fill" style={{ width: `${currentPct}%` }} />
            </div>
          </div>

          <button
            type="button"
            className="btn btn-sm btn-light border text-muted p-1 rounded-circle"
            onClick={() => void fetchSingleLayout(currentHuId)}
            disabled={refreshingHuId === currentHuId || isScanProcessing}
            title="Refresh Active Bin Layout"
            style={{
              width: '28px',
              height: '28px',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            <RefreshCw
              size={12}
              className={refreshingHuId === currentHuId ? 'spin-animation' : ''}
            />
          </button>
        </div>
      </div>

      {/* Main Split Workspace: Physical Bin Layout (Left) + Unordered Target Scan Panel (Right) */}
      {activeBinState.error || !currentHu ? (
        <div className="layout-card py-5 align-items-center text-center">
          <AlertCircle size={38} className="text-danger mb-2" />
          <h5 className="fw-bold text-dark mb-1">
            {activeBinState.error || `Bin ${currentHuId} not found`}
          </h5>
          <p className="text-muted mb-2" style={{ fontSize: '13px' }}>
            Could not load layout for {currentHuId}. You can retry or switch to another selected bin above.
          </p>
          <div className="d-flex gap-2">
            <button
              type="button"
              className="btn btn-sm btn-outline-primary"
              onClick={() => void fetchSingleLayout(currentHuId)}
            >
              Retry Load
            </button>
            <button
              type="button"
              onClick={() => void navigateBackToPlan()}
              className="btn btn-sm btn-secondary"
            >
              Back to Pick Workstation
            </button>
          </div>
        </div>
      ) : (
        <div className="workspace-split-row">
          <div
            className="layout-card"
            style={{
              flex: '1 1 auto',
              minWidth: 0,
              overflow: 'hidden',
            }}
          >
            <div className="layout-toolbar">
              <div className="d-flex align-items-center gap-3 flex-wrap">
                <h2 className="toolbar-title">
                  Physical Compartment Layout — {currentHu.hu_id} (Pick Targets)
                </h2>
                <div className="legend-group">
                  <span className="legend-item" style={{ color: '#92400e', fontWeight: 800 }}>
                    <span
                      className="legend-indicator"
                      style={{
                        width: '10px',
                        height: '10px',
                        background: '#fde047',
                        border: '1.5px solid #ca8a04',
                        boxShadow: '0 0 6px rgba(250, 204, 21, 0.7)',
                      }}
                    />
                    Pick Targets ({activeBinState.pickableQueue.length})
                  </span>
                  <span className="legend-item">
                    <span className="legend-indicator" style={{ background: '#475569' }} />
                    Other Stored (
                    {Math.max(
                      0,
                      activeBinState.totalOccupiedCount - activeBinState.pickableQueue.length
                    )}
                    )
                  </span>
                  <span className="legend-item">
                    <span className="legend-indicator" style={{ background: '#10b981' }} />
                    Picked ({activeBinState.completedHistory.length})
                  </span>
                  <span className="legend-item">
                    <span className="legend-indicator" style={{ background: '#1e293b' }} />
                    Empty (
                    {Math.max(
                      0,
                      activeBinState.compartments.length -
                      activeBinState.totalOccupiedCount -
                      activeBinState.completedHistory.length
                    )}
                    )
                  </span>
                </div>
              </div>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', flex: 1 }}>
              <CompartmentGrid
                compartments={activeBinState.compartments}
                selectedCompartment={activeTarget?.compartment_number ?? null}
                onSelectOccupied={handleSelectCompartmentForPick}
                huId={currentHu.hu_id}
                binName={currentHu.bin_type?.bin_name || 'CON_BINC'}
                binType={currentHu.bin_type?.name}
                mode="pick"
                enforceOrder={false}
                fifoOrderMap={activeBinState.fifoOrderMap}
                justPickedSlots={justPickedSlotsByBin[currentHu.hu_id]}
              />
            </div>
          </div>

          <div className="scan-panel-column">
            <BinPickScanPanel
              key={currentHu.hu_id}
              huId={currentHu.hu_id}
              pickableQueue={activeBinState.pickableQueue}
              allEligibleItems={activeBinState.allEligibleItems}
              activeTarget={activeTarget}
              holdItems={activeBinState.holdItems}
              otherModelItems={activeBinState.otherModelItems}
              completedHistory={activeBinState.completedHistory}
              totalTargetCount={activeBinState.totalTargetCount}
              remainingNeededCount={activeBinState.remainingNeededCount}
              selectionNotice={selectionNoticeByBin[currentHu.hu_id] || ''}
              onClearSelectionNotice={() =>
                setSelectionNoticeByBin((prev) => ({ ...prev, [currentHu.hu_id]: '' }))
              }
              onSelectSlot={(slotNum) =>
                setSelectedSlotByBin((prev) => ({ ...prev, [currentHu.hu_id]: slotNum }))
              }
              onSerialPickCompleted={(item, pickId) =>
                handleSerialPickCompleted(currentHu.hu_id, item, pickId)
              }
              onBackToPlan={() => void navigateBackToPlan()}
              onProcessingChange={setIsScanProcessing}
              otherOpenedBinSerials={otherOpenedBinSerials}
              openedBinIds={bins.length > 1 ? openedBinIds : undefined}
              onSwitchToBinHuId={
                bins.length > 1
                  ? (raw) => openMatchedBinByScan(raw, false)
                  : undefined
              }
              onFindAndPickInOtherBin={
                bins.length > 1 ? handleFindAndPickInOtherBin : undefined
              }
              pendingAutoPick={
                pendingAutoPick && pendingAutoPick.huId === currentHu.hu_id
                  ? {
                    serialNumber: pendingAutoPick.serialNumber,
                    nonce: pendingAutoPick.nonce,
                  }
                  : null
              }
              onConsumeAutoPick={handleConsumeAutoPick}
              nextRemainingBinHuId={batchSummary.nextRemainingBinHuId}
              totalBatchRemainingBins={batchSummary.remainingBinsCount}
              totalOpenedBins={batchSummary.totalBins}
              onSwitchToNextBin={() => {
                if (batchSummary.nextRemainingBinHuId) {
                  setSelectedActiveHuId(batchSummary.nextRemainingBinHuId);
                  setSwitchBanner(null);
                }
              }}
            />
          </div>
        </div>
      )}
    </div>
  );
};
