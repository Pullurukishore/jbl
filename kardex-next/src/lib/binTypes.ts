import type { BinType } from '../types/hu';

const DEFAULT_CON_BINC: BinType = {
  id: 0,
  name: 'Type-C (30 Compartments)',
  compartment_count: 30,
  bin_name: 'CON_BINC',
  description: 'Horizontal 2×15 (1–15 & 16–30)',
  max_bin_count: null,
  registered_count: 0,
};

const DEFAULT_CON_BIND: BinType = {
  id: 0,
  name: 'Type-D (30 Compartments)',
  compartment_count: 30,
  bin_name: 'CON_BIND',
  description: 'Vertical 2×15 (1–15 Up & 16–30 Up)',
  max_bin_count: null,
  registered_count: 0,
};

/**
 * Normalizes backend `/hu/bin-types` results into selectable tray specifications,
 * keeping Type-C (CON_BINC) and Type-D (CON_BIND) first while preserving custom types.
 */
export function getSelectableBinTypes(binTypes: BinType[]): BinType[] {
  const byCode = new Map(binTypes.map((bt) => [bt.bin_name, bt]));
  const defaults: BinType[] = [
    byCode.get('CON_BINC') || DEFAULT_CON_BINC,
    byCode.get('CON_BIND') || DEFAULT_CON_BIND,
  ];
  const extras = binTypes.filter(
    (bt) =>
      bt.bin_name !== 'CON_BINC' &&
      bt.bin_name !== 'CON_BIND' &&
      bt.bin_name !== 'CON_BINA' &&
      bt.bin_name !== 'CON_BINB'
  );
  return [...defaults, ...extras];
}

/**
 * Returns whether the given bin type currently has a finite limit that is reached or exceeded.
 */
export function isBinTypeLimitReached(binType: BinType | null | undefined): boolean {
  if (!binType || binType.max_bin_count === null || binType.max_bin_count === undefined) {
    return false;
  }
  return (binType.registered_count ?? 0) >= binType.max_bin_count;
}

/**
 * Builds the standardized operator-facing error message when a bin type reaches its bin count limit.
 */
export function formatBinTypeLimitError(binType: BinType): string {
  return `Bin type creation limit reached for "${binType.name}" (${binType.registered_count ?? 0}/${binType.max_bin_count} bins registered).`;
}

/**
 * Validates an Admin's limit input before saving, rejecting values below already-registered bins.
 */
export function validateBinCountLimitInput(
  rawLimit: string | null,
  registeredCount: number,
  binTypeName: string
): { ok: true; value: number | null } | { ok: false; error: string } {
  if (rawLimit === null || rawLimit.trim() === '') {
    return { ok: true, value: null };
  }
  const parsed = Number(rawLimit.trim());
  if (!Number.isInteger(parsed) || parsed < 1) {
    return {
      ok: false,
      error: 'Bin count limit must be a whole number of at least 1 (or Unlimited).',
    };
  }
  if (parsed < registeredCount) {
    return {
      ok: false,
      error: `Cannot set limit to ${parsed}. ${registeredCount} bin(s) are already registered for "${binTypeName}". Limit cannot be less than ${registeredCount}.`,
    };
  }
  return { ok: true, value: parsed };
}
