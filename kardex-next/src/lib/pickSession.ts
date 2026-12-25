import { Compartment } from '@/types/hu';

export const MAX_OPEN_LAYOUT_BINS = 10;
const PICK_SESSION_STORAGE_KEY = 'kardex_pick_workstation_session_v1';

export interface BinLockInfo {
  hu_id: string;
  handling_unit_id?: number | null;
  locked_by_id: number | string;
  locked_by_user_id?: string | null;
  locked_by_name?: string | null;
  model_number?: string | null;
  lock_mode?: 'select' | 'layout' | string | null;
  expires_at: string;
  updated_at?: string | null;
  is_own?: boolean;
  is_mine?: boolean;
}

export interface AvailableInventoryItem {
  id: number;
  serial_number: string;
  model_number: string;
  revision?: string | null;
  batch_id?: string | null;
  family_text?: string | null;
  birth_date?: string | null;
  process_status?: string | null;
  pick_status?: string | null;
  hold_reason?: string | null;
  hold_source?: string | null;
  hold_type?: string | null;
  compartment_id?: number | null;
  handling_unit_id?: number | null;
  bin_lock?: BinLockInfo | null;
  compartment?: {
    compartment_number?: number | null;
  } | null;
  handling_unit?: {
    hu_id?: string | null;
    storage_status?: string | null;
    vlm_name?: string | null;
    location_code?: string | null;
  } | null;
}

export interface PickPlanItem {
  id: number;
  serial_number: string;
  model_number: string;
  revision?: string | null;
  batch_id?: string | null;
  family_text?: string | null;
  compartment_number: number | null;
  compartment_id?: number | null;
  birth_date?: string | null;
  process_status?: string | null;
  pick_status?: string | null;
  hold_reason?: string | null;
  hold_source?: string | null;
  hold_type?: string | null;
}

export interface PickPlanBin {
  hu_id: string;
  handling_unit_id: number | null;
  storage_status?: string;
  vlm_name?: string | null;
  location_code?: string | null;
  qty: number;
  serials: string[];
  compartments: number[];
  items: PickPlanItem[];
}

export interface PickPlanResponse {
  resolvedModelNumber: string;
  requestedQuantity: number;
  totalAvailable: number;
  allocatedQuantity: number;
  bins: PickPlanBin[];
  totalBins: number;
  message?: string;
}

export interface PickedBinRecord {
  fileName?: string | null;
  pickId?: number | null;
  lineCount: number;
  pickedSerials: string[];
  pickedAt: string;
}

export interface BatchBinAllocation {
  huId: string;
  serials: string[];
  qty: number;
  fifoRank?: number;
}

export interface SavedPickWorkstationSession {
  pickMode?: 'quick' | 'select';
  barcodeInput: string;
  detectedModel: string | null;
  availableStock: number | null;
  quantity: number;
  selectModelInput?: string;
  resolvedSelectModel?: string | null;
  selectTargetQty?: number;
  inventoryList?: AvailableInventoryItem[];
  needsInventoryReload?: boolean;
  selectedSerialNumbers?: string[];
  pickPlan: PickPlanResponse;
  lockedExternalBins?: PickPlanBin[];
  pickedBins: Record<string, PickedBinRecord>;
  partialPickedSerialsByBin: Record<string, string[]>;
  selectedBinHuIds: string[];
  batchAllocations?: Record<string, BatchBinAllocation>;
  updatedAt: number;
}

/**
 * Groups an ordered list of inventory rows into a bin-wise PickPlanResponse,
 * sorting items inside each bin by compartment slot number ascending.
 */
export function buildPickPlanFromItems(
  candidates: AvailableInventoryItem[],
  modelNum: string,
  requestedQuantity: number,
  totalAvailable: number
): PickPlanResponse {
  const binMap = new Map<string, PickPlanBin>();

  for (const item of candidates) {
    const huId =
      item.handling_unit?.hu_id ||
      (item.handling_unit_id ? `HU-${item.handling_unit_id}` : 'Standalone');

    if (!binMap.has(huId)) {
      binMap.set(huId, {
        hu_id: huId,
        handling_unit_id: item.handling_unit_id ?? null,
        storage_status: item.handling_unit?.storage_status || 'IN_KARDEX',
        vlm_name: item.handling_unit?.vlm_name || null,
        location_code: item.handling_unit?.location_code || null,
        qty: 0,
        serials: [],
        compartments: [],
        items: [],
      });
    }

    const binEntry = binMap.get(huId)!;
    binEntry.qty += 1;
    binEntry.serials.push(item.serial_number);
    const compNum = item.compartment?.compartment_number ?? null;
    if (compNum !== null) binEntry.compartments.push(compNum);

    binEntry.items.push({
      id: item.id,
      serial_number: item.serial_number,
      model_number: item.model_number || modelNum,
      revision: item.revision ?? null,
      batch_id: item.batch_id ?? null,
      family_text: item.family_text ?? null,
      compartment_number: compNum,
      compartment_id: item.compartment_id ?? null,
      birth_date: item.birth_date ?? null,
      process_status: item.process_status ?? null,
      pick_status: item.pick_status || 'AVAILABLE',
      hold_reason: item.hold_reason ?? null,
      hold_source: item.hold_source ?? null,
      hold_type: item.hold_type ?? null,
    });
  }

  const bins = Array.from(binMap.values()).map((b) => ({
    ...b,
    items: [...b.items].sort((a, c) => {
      const sa = a.compartment_number ?? Number.MAX_SAFE_INTEGER;
      const sc = c.compartment_number ?? Number.MAX_SAFE_INTEGER;
      if (sa !== sc) return sa - sc;
      return a.serial_number.localeCompare(c.serial_number);
    }),
  }));

  return {
    resolvedModelNumber: modelNum,
    requestedQuantity,
    totalAvailable,
    allocatedQuantity: candidates.length,
    bins,
    totalBins: bins.length,
  };
}

export interface PickQueueItem {
  compartment_number: number;
  serial_number: string;
  model_number: string;
  revision?: string | null;
  batch_id?: string | null;
  family_text?: string | null;
  birth_date?: string | null;
  scanned_at?: string | null;
  pick_status?: string | null;
  hold_reason?: string | null;
  hold_source?: string | null;
  hold_type?: string | null;
  fifoRank: number;
}

export interface CompletedPickRecord {
  compartment_number: number;
  serial_number: string;
  model_number: string;
  pickedAt: string;
}

interface CompartmentPutDetails {
  serial_number?: string;
  model_number?: string;
  revision?: string | null;
  batch_id?: string | null;
  family_text?: string | null;
  birth_date?: string | null;
  scanned_at?: string | null;
  pick_status?: string | null;
  hold_reason?: string | null;
  hold_source?: string | null;
  hold_type?: string | null;
}

export function isLayoutBinId(huId: string | null | undefined): boolean {
  if (!huId) return false;
  const trimmed = huId.trim();
  return trimmed.length > 0 && trimmed !== 'NO_BIN' && trimmed !== 'Standalone';
}

export function getTimeSortValue(item: Compartment): number {
  const putDetails = item.put as CompartmentPutDetails | undefined;
  const rawDate = putDetails?.birth_date || putDetails?.scanned_at || item.allocated_at;
  if (!rawDate) return Number.MAX_SAFE_INTEGER;
  const ts = new Date(rawDate).getTime();
  return Number.isNaN(ts) ? Number.MAX_SAFE_INTEGER : ts;
}

/**
 * Classifies bin compartments into eligible FIFO-sorted units, hold items, and non-matching models.
 */
export function classifyCompartments(
  rawCompartments: Compartment[],
  justPickedSlots: Record<number, { serial_number: string; model_number?: string }>,
  modelFilter: string,
  showAllModels: boolean
) {
  const sortedBySlot = [...rawCompartments].sort(
    (a, b) => a.compartment_number - b.compartment_number
  );

  const occupied = sortedBySlot.filter((c) => {
    const putDetails = c.put as CompartmentPutDetails | undefined;
    if (justPickedSlots[c.compartment_number]) return false;
    return c.status === 'OCCUPIED' && putDetails?.pick_status !== 'PICKED';
  });

  const normalizedFilter = modelFilter.toUpperCase();
  const matching: Compartment[] = [];
  const nonMatching: Compartment[] = [];

  for (const c of occupied) {
    if (!normalizedFilter || showAllModels) {
      matching.push(c);
    } else {
      const putDetails = c.put as CompartmentPutDetails | undefined;
      const mod = (putDetails?.model_number || c.material_name || '').toUpperCase();
      if (mod === normalizedFilter) {
        matching.push(c);
      } else {
        nonMatching.push(c);
      }
    }
  }

  const sorted = [...matching].sort((a, b) => {
    const aStatus = (a.put as CompartmentPutDetails | undefined)?.pick_status || 'AVAILABLE';
    const bStatus = (b.put as CompartmentPutDetails | undefined)?.pick_status || 'AVAILABLE';
    const aHoldRank = aStatus === 'HOLD' ? 1 : 0;
    const bHoldRank = bStatus === 'HOLD' ? 1 : 0;
    if (aHoldRank !== bHoldRank) return aHoldRank - bHoldRank;
    const ta = getTimeSortValue(a);
    const tb = getTimeSortValue(b);
    if (ta !== tb) return ta - tb;
    return a.compartment_number - b.compartment_number;
  });

  const availableList: PickQueueItem[] = [];
  const holdList: PickQueueItem[] = [];
  const otherList: PickQueueItem[] = [];
  let rankCounter = 1;

  for (const comp of sorted) {
    const putDetails = comp.put as CompartmentPutDetails | undefined;
    const serial = comp.serial_number || putDetails?.serial_number || '';
    if (!serial) continue;

    const model = putDetails?.model_number || comp.material_name || modelFilter || 'MODEL';
    const pickStatus = putDetails?.pick_status || 'AVAILABLE';
    const queueItem: PickQueueItem = {
      compartment_number: comp.compartment_number,
      serial_number: serial,
      model_number: model,
      revision: putDetails?.revision ?? null,
      batch_id: putDetails?.batch_id ?? null,
      family_text: putDetails?.family_text ?? null,
      birth_date: putDetails?.birth_date || null,
      scanned_at: putDetails?.scanned_at || null,
      pick_status: pickStatus,
      hold_reason: putDetails?.hold_reason ?? null,
      hold_source: putDetails?.hold_source ?? null,
      hold_type: putDetails?.hold_type ?? null,
      fifoRank: rankCounter++,
    };

    availableList.push(queueItem);
    if (pickStatus === 'HOLD') {
      holdList.push(queueItem);
    }
  }

  for (const comp of nonMatching) {
    const putDetails = comp.put as CompartmentPutDetails | undefined;
    const serial = comp.serial_number || putDetails?.serial_number || '';
    if (!serial) continue;
    otherList.push({
      compartment_number: comp.compartment_number,
      serial_number: serial,
      model_number: putDetails?.model_number || comp.material_name || 'OTHER',
      revision: putDetails?.revision ?? null,
      batch_id: putDetails?.batch_id ?? null,
      family_text: putDetails?.family_text ?? null,
      birth_date: putDetails?.birth_date || null,
      scanned_at: putDetails?.scanned_at || null,
      pick_status: putDetails?.pick_status || 'AVAILABLE',
      fifoRank: 0,
    });
  }

  return {
    allEligibleItems: availableList,
    holdItems: holdList,
    otherModelItems: otherList,
    totalOccupiedCount: occupied.length,
    otherModelCount: nonMatching.length,
  };
}

export function savePickWorkstationSession(session: SavedPickWorkstationSession): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.setItem(PICK_SESSION_STORAGE_KEY, JSON.stringify(session));
  } catch {
    // Retry without full inventoryList if storage quota is exceeded
    if (session.inventoryList && session.inventoryList.length > 0) {
      try {
        const slimSession: SavedPickWorkstationSession = {
          ...session,
          inventoryList: [],
          needsInventoryReload: true,
        };
        window.sessionStorage.setItem(PICK_SESSION_STORAGE_KEY, JSON.stringify(slimSession));
      } catch {
        // Ignore storage quota errors
      }
    }
  }
}

export function loadPickWorkstationSession(): SavedPickWorkstationSession | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.sessionStorage.getItem(PICK_SESSION_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as SavedPickWorkstationSession;
    if (!parsed || !parsed.pickPlan || !Array.isArray(parsed.pickPlan.bins)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function clearPickWorkstationSession(): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.removeItem(PICK_SESSION_STORAGE_KEY);
  } catch {
    // Ignore storage errors
  }
}

/**
 * Persists a single serial pick completed in a bin layout screen back into the saved
 * Pick Workstation session so partial/full progress is preserved on return.
 */
export function recordLayoutSerialPickInSession(
  huId: string,
  serialNumber: string,
  pickId?: number | null
): void {
  const session = loadPickWorkstationSession();
  if (!session) return;

  const targetBin = session.pickPlan.bins.find((b) => b.hu_id === huId);
  if (!targetBin) return;

  const existingPicked = session.partialPickedSerialsByBin?.[huId] || [];
  const nextPickedSet = new Set(existingPicked.map((s) => s.toUpperCase()));
  nextPickedSet.add(serialNumber.toUpperCase());

  const mergedSerials = Array.from(
    new Set([...existingPicked, serialNumber])
  );

  const nextPartialMap: Record<string, string[]> = {
    ...(session.partialPickedSerialsByBin || {}),
    [huId]: mergedSerials,
  };

  const nextPickedBins: Record<string, PickedBinRecord> = {
    ...(session.pickedBins || {}),
  };

  const pickablePlanSerials = targetBin.items.map((item) =>
    item.serial_number.toUpperCase()
  );
  const expectedTargetSerials =
    pickablePlanSerials.length > 0
      ? pickablePlanSerials
      : targetBin.serials.map((s) => s.toUpperCase());

  const allTargetsPicked =
    expectedTargetSerials.length > 0 &&
    expectedTargetSerials.every((s) => nextPickedSet.has(s));

  let nextSelectedIds = session.selectedBinHuIds || [];
  if (allTargetsPicked) {
    nextPickedBins[huId] = {
      fileName: null,
      pickId: pickId ?? nextPickedBins[huId]?.pickId ?? null,
      lineCount: mergedSerials.length,
      pickedSerials: mergedSerials,
      pickedAt: new Date().toLocaleTimeString(),
    };
    nextSelectedIds = nextSelectedIds.filter((id) => id !== huId);
  }

  savePickWorkstationSession({
    ...session,
    partialPickedSerialsByBin: nextPartialMap,
    pickedBins: nextPickedBins,
    selectedBinHuIds: nextSelectedIds,
    updatedAt: Date.now(),
  });
}

let pendingLockReleaseTimer: ReturnType<typeof setTimeout> | null = null;

export function cancelPendingLockRelease() {
  if (pendingLockReleaseTimer) {
    clearTimeout(pendingLockReleaseTimer);
    pendingLockReleaseTimer = null;
  }
}

export function scheduleLockRelease(releaseFn: () => void, delayMs = 300) {
  cancelPendingLockRelease();
  pendingLockReleaseTimer = setTimeout(() => {
    pendingLockReleaseTimer = null;
    releaseFn();
  }, delayMs);
}
