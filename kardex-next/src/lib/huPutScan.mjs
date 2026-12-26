export const MAX_BIN_ID_LENGTH = 9;
export const STANDARD_BIN_ID_REGEX = /^BIN-[A-Z0-9]{5}$/i;

/**
 * Clamp Bin ID input to the fixed maximum length (9 characters, e.g. BIN-00001).
 */
export function clampBinIdInput(value) {
  if (typeof value !== 'string') return '';
  return value.slice(0, MAX_BIN_ID_LENGTH);
}

/**
 * Determines whether input in the HUPutModal should automatically trigger
 * bin lookup + navigation without requiring an extra click/Enter.
 *
 * Returns `{ shouldTrigger, delayMs }`:
 * - Pasted or rapid barcode scanner burst (>= 3 chars within 60ms/char): 180ms settle delay.
 * - Full standard 9-char Bin ID (`BIN-XXXXX`): 260ms debounce delay.
 */
export function getAutoLookupDecision(
  value,
  { isPasted = false, rapidBurstCount = 0 } = {}
) {
  const clean = clampBinIdInput(typeof value === 'string' ? value.trim() : '');
  if (!clean) {
    return { shouldTrigger: false, delayMs: 0 };
  }

  if ((isPasted || rapidBurstCount >= 3) && clean.length >= 3) {
    return { shouldTrigger: true, delayMs: 180 };
  }

  if (STANDARD_BIN_ID_REGEX.test(clean)) {
    return { shouldTrigger: true, delayMs: 260 };
  }

  return { shouldTrigger: false, delayMs: 0 };
}
