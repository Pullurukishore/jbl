export interface Mode1FetchPlanParams {
  requestedQty: number;
  maxPickQuantity: number;
  hasUserEditedQty: boolean;
}

export interface ResolveMode1QtyParams {
  requestedQty: number;
  availableStock: number;
  maxPickQuantity: number;
  isFromSerial: boolean;
  hasUserEditedQty: boolean;
}

/**
 * Determines how many rows to request from `/put/find-by-model-and-qty` in Mode 1.
 * When the operator has not manually overridden the quantity, requests up to
 * `maxPickQuantity` so a model scan can populate the full default allocation plan
 * in a single round-trip.
 */
export function getMode1FetchQuantity({
  requestedQty,
  maxPickQuantity,
  hasUserEditedQty,
}: Mode1FetchPlanParams): number {
  const safeMax = Math.max(1, Math.floor(maxPickQuantity) || 1);
  if (!hasUserEditedQty) {
    return safeMax;
  }
  const safeReq = Math.max(1, Math.floor(requestedQty) || 1);
  return Math.min(safeMax, safeReq);
}

/**
 * Resolves the effective Mode 1 pick quantity after stock availability is known:
 * - If the operator manually set a quantity, preserves it (clamped to `[1, min(max, available)]`).
 * - If the scan matched a specific serial number (`isFromSerial`), defaults to `1`.
 * - Otherwise (model scan), defaults to `Math.min(maxPickQuantity, availableStock)` (or `1` if out of stock).
 */
export function resolveMode1PickQuantity({
  requestedQty,
  availableStock,
  maxPickQuantity,
  isFromSerial,
  hasUserEditedQty,
}: ResolveMode1QtyParams): number {
  const safeMax = Math.max(1, Math.floor(maxPickQuantity) || 1);
  const safeAvailable = Math.max(0, Math.floor(availableStock) || 0);

  if (hasUserEditedQty) {
    const safeReq = Math.max(1, Math.floor(requestedQty) || 1);
    if (safeAvailable > 0) {
      return Math.max(1, Math.min(safeMax, safeAvailable, safeReq));
    }
    return Math.max(1, Math.min(safeMax, safeReq));
  }

  if (isFromSerial) {
    return 1;
  }

  if (safeAvailable > 0) {
    return Math.min(safeMax, safeAvailable);
  }

  return 1;
}
