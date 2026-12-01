export type FailureCategory =
  | 'MES_PV'
  | 'MES_HOLD'
  | 'MES_HISTORY'
  | 'MES_API'
  | 'DUPLICATE'
  | 'COOLDOWN'
  | 'PO_CHECK'
  | 'CAPACITY'
  | 'AGE_LIMIT'
  | 'PICK_QTY'
  | 'CONCURRENCY'
  | 'SYSTEM';

export interface ParsedFailureReason {
  title: string;
  summary: string;
  category: FailureCategory;
  missingSteps?: string[];
  detailChips?: string[];
  actionHint?: string;
  rawMessage: string;
}

export interface StepMeta {
  code: string;
  label: string;
  badgeClass: string;
}

const STEP_META_MAP: Record<string, Omit<StepMeta, 'code'>> = {
  FETCH_DETAILS: { label: 'MES History', badgeClass: 'step-default' },
  CHECK_STATUS: { label: 'Status Check', badgeClass: 'step-status' },
  PASS_FAIL: { label: 'PV / Route', badgeClass: 'step-passfail' },
  FIND_CSV: { label: 'PO File', badgeClass: 'step-csv' },
  FIND_MODEL: { label: 'PO Model', badgeClass: 'step-model' },
  'MODEL_FOUND/NOTFOUND': { label: 'Model Match', badgeClass: 'step-model' },
  CHECKING_AVAILABILITY: { label: 'PO / Slot', badgeClass: 'step-avail' },
  CHECK_QTY: { label: 'Pick Qty', badgeClass: 'step-model' },
  ALLOCATE: { label: 'Tray Slot', badgeClass: 'step-avail' },
  FILE_GENERATED: { label: 'Order File', badgeClass: 'step-csv' },
};

export function getStepMeta(activity?: string | null): StepMeta {
  const code = (activity || 'UNKNOWN').trim();
  const mapped = STEP_META_MAP[code];
  if (mapped) {
    return { code, ...mapped };
  }
  return {
    code,
    label: code.replace(/_/g, ' '),
    badgeClass: 'step-default',
  };
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractParenDetail(msg: string): string | null {
  const match = msg.match(/\(([^()]+)\)\s*\.?\s*$/);
  return match ? match[1].trim() : null;
}

function deduplicateStepTokens(segment: string): string {
  const tokens = segment
    .trim()
    .split(/\s+/)
    .map((t) => t.replace(/^[,;:]+|[,;:]+$/g, ''))
    .filter(Boolean);

  const unique: string[] = [];
  for (const token of tokens) {
    if (!unique.some((u) => u.toUpperCase() === token.toUpperCase())) {
      unique.push(token);
    }
  }
  return unique.join(' ');
}

function unwrapPvWrapper(msg: string, serialNumber?: string): string {
  let cleaned = msg.trim();
  cleaned = cleaned.replace(/^PV Status check failed:\s*/i, '');
  const pickPvMatch = cleaned.match(/^Serial\s+\S+\s+failed PV Status check\s*\(Result:\s*(.+?)\)\.?$/i);
  if (pickPvMatch) {
    cleaned = pickPvMatch[1].trim();
  }
  if (serialNumber) {
    const snRegex = new RegExp(`\\b${escapeRegExp(serialNumber)}\\b`, 'gi');
    cleaned = cleaned.replace(snRegex, ' ').replace(/[ \t]+/g, ' ').trim();
  }
  return cleaned;
}

/**
 * Extracts deduplicated MES step names from "Previous User Defined Step Result:"
 * lines, safely ignoring trailing fragments caused by DB 255-char truncation.
 */
function extractPreviousStepNames(raw: string, serialNumber?: string | null): string[] {
  const unwrapped = unwrapPvWrapper(raw, serialNumber || undefined);
  const lines = unwrapped
    .split(/\r?\n/)
    .flatMap((line) => line.split(/(?=(?:\b[A-Z0-9_-]{6,}\b\s+)?Previous User Defined Step Result:)/i))
    .map((l) => l.trim())
    .filter(Boolean);

  const steps: string[] = [];
  for (const line of lines) {
    // Only parse lines that actually contain the complete "Previous User Defined Step Result:" marker
    const match = line.match(/Previous User Defined Step Result:\s*(.+)$/i);
    if (!match) {
      continue;
    }
    let stepPart = match[1].trim();
    // Remove any trailing serial + truncated "Previ..." fragment if present on same line
    stepPart = stepPart.replace(/\s+\b[A-Z0-9_-]{6,}\b\s+P[a-z]*$/i, '').trim();
    const deduped = deduplicateStepTokens(stepPart);
    if (deduped && !steps.some((existing) => existing.toUpperCase() === deduped.toUpperCase())) {
      steps.push(deduped);
    }
  }

  return steps;
}

/**
 * Translates raw MES / Kardex backend failure messages into short,
 * operator-friendly failure reasons while preserving the raw string for audit.
 */
export function parseFailureMessage(
  rawMessage?: string | null,
  _activity?: string | null,
  serialNumber?: string | null
): ParsedFailureReason {
  const raw = (rawMessage || '').trim();

  if (!raw) {
    return {
      title: 'Validation Rejected',
      summary: 'Rejected without details.',
      category: 'SYSTEM',
      rawMessage: 'Validation rejected.',
    };
  }

  // 1. MES TIS "Previous User Defined Step Result" PV failures
  if (/Previous User Defined Step Result:/i.test(raw)) {
    const steps = extractPreviousStepNames(raw, serialNumber);

    return {
      title: 'Pending MES Step',
      summary: steps.length > 0 ? 'Previous step not passed:' : 'Failed MES routing / PV check.',
      category: 'MES_PV',
      missingSteps: steps.length > 0 ? steps : undefined,
      actionHint: 'Complete and pass the pending MES step(s) before scanning into Kardex.',
      rawMessage: raw,
    };
  }

  // 2. Other MES TIS PV failures ("FAIL - ..." or "PV Status check failed: ...")
  if (/^(?:FAIL\s*-|PV Status check failed:)/i.test(raw) || /failed PV Status check/i.test(raw)) {
    const unwrapped = unwrapPvWrapper(raw, serialNumber || undefined)
      .replace(/^FAIL\s*-\s*/i, '')
      .replace(/\s+/g, ' ')
      .trim();

    return {
      title: 'MES PV Failed',
      summary: unwrapped || 'Failed MES Process Verification (OKToTest).',
      category: 'MES_PV',
      actionHint: 'Check board routing and test status in MES before retrying.',
      rawMessage: raw,
    };
  }

  // 3. Only Kanban IN found
  if (/Only Kanban IN found/i.test(raw)) {
    return {
      title: 'Already Kanban-IN',
      summary: 'Checked in already (no Kanban-OUT found).',
      category: 'MES_HISTORY',
      actionHint: 'Pick (Kanban-Out) this board before scanning it back in.',
      rawMessage: raw,
    };
  }

  // 4. Return cooldown active
  if (/Return not allowed yet:/i.test(raw)) {
    const rem = raw.match(/\(([^()]*remaining)[^()]*\)/i)?.[1]?.trim();
    const allowedAfter = raw.match(/allowed after ([^)]+)\)/i)?.[1]?.trim();
    const chips: string[] = [];
    if (rem) chips.push(rem);
    if (allowedAfter) chips.push(`After ${allowedAfter}`);

    return {
      title: 'Return Cooldown Active',
      summary: 'Wait period not finished after last Pick.',
      category: 'COOLDOWN',
      detailChips: chips.length > 0 ? chips : undefined,
      actionHint: 'Wait until the cooldown window ends or use Admin override.',
      rawMessage: raw,
    };
  }

  // 5. No board history in MES (or Board History 404)
  if (/No board history records found in MES/i.test(raw)) {
    return {
      title: 'Not Found in MES',
      summary: 'No board history in MES.',
      category: 'MES_HISTORY',
      actionHint: 'Verify barcode and confirm MES birth exists.',
      rawMessage: raw,
    };
  }

  if (/Board History Api Failed.*404/i.test(raw)) {
    return {
      title: 'Not Found in MES (404)',
      summary: 'Invalid barcode or serial not recognized by MES.',
      category: 'MES_HISTORY',
      actionHint: 'Check the scanned barcode label (e.g. extra characters) and rescan.',
      rawMessage: raw,
    };
  }

  // 6. Duplicate in Kardex storage
  if (/already available in Kardex storage/i.test(raw)) {
    return {
      title: 'Already in Kardex',
      summary: 'Serial is currently AVAILABLE in storage.',
      category: 'DUPLICATE',
      actionHint: 'No PUT needed; pick the existing unit first.',
      rawMessage: raw,
    };
  }

  // 7. Duplicate in Bin / Compartment
  if (/already allocated in/i.test(raw)) {
    const allocMatch = raw.match(/already allocated in\s+(.+?)\s*\(Slot\s*#(\d+)\)/i);
    const chips = allocMatch ? [allocMatch[1].trim(), `Slot #${allocMatch[2]}`] : undefined;
    return {
      title: 'Already in Tray',
      summary: 'Serial is already seated in a bin.',
      category: 'DUPLICATE',
      detailChips: chips,
      actionHint: 'Check the assigned tray slot before rescanning.',
      rawMessage: raw,
    };
  }

  // 8. Compartment already occupied during bin scan
  const occupiedSlotMatch = raw.match(/Compartment #(\d+)\s+in Handling Unit\s+(\S+)\s+is already occupied/i);
  if (occupiedSlotMatch) {
    return {
      title: 'Slot Already Occupied',
      summary: 'Selected tray compartment already holds a unit.',
      category: 'CAPACITY',
      detailChips: [occupiedSlotMatch[2], `Slot #${occupiedSlotMatch[1]}`],
      actionHint: 'Scan into an empty slot in the tray.',
      rawMessage: raw,
    };
  }

  // 9. WIP Hold in MES
  if (/on hold/i.test(raw)) {
    return {
      title: 'MES WIP Hold',
      summary: 'Unit is currently ON HOLD in MES.',
      category: 'MES_HOLD',
      actionHint: 'Release the WIP hold in MES before scanning.',
      rawMessage: raw,
    };
  }

  // 10. Missing Birth Process
  if (/Birth Process not found/i.test(raw)) {
    return {
      title: 'Missing MES Birth',
      summary: 'No BIRTH record found in MES history.',
      category: 'MES_HISTORY',
      actionHint: 'Verify board birth registration in MES.',
      rawMessage: raw,
    };
  }

  // 11. Board Birth Age > 2 years
  if (/2 years old/i.test(raw)) {
    return {
      title: 'Expired (> 2 Years)',
      summary: 'Board birth date exceeds 2-year limit.',
      category: 'AGE_LIMIT',
      actionHint: 'Route board for quality review / recertification.',
      rawMessage: raw,
    };
  }

  // 12. Model not in PO / PO file errors
  if (/Model number NOT available in PO File/i.test(raw)) {
    const model = raw.match(/Part Model:\s*([^)]+)\)/i)?.[1]?.trim();
    return {
      title: 'Model Not in Open PO',
      summary: 'No open GR qty in PO file.',
      category: 'PO_CHECK',
      detailChips: model && model !== 'N/A' ? [model] : undefined,
      actionHint: 'Refresh or update PO file with open GR for this model.',
      rawMessage: raw,
    };
  }

  if (/Failed to connect shared network drive/i.test(raw)) {
    return {
      title: 'PO Drive Offline',
      summary: 'Cannot connect to shared PO folder.',
      category: 'PO_CHECK',
      actionHint: 'Check shared drive network connectivity.',
      rawMessage: raw,
    };
  }

  if (/No PO File found/i.test(raw)) {
    return {
      title: 'PO File Missing',
      summary: 'No PO file found in network drive.',
      category: 'PO_CHECK',
      actionHint: 'Place the latest PO export file in the shared folder.',
      rawMessage: raw,
    };
  }

  if (/Error while parsing PO file/i.test(raw)) {
    const detail = extractParenDetail(raw);
    return {
      title: 'PO File Read Error',
      summary: detail || 'Failed to parse PO file.',
      category: 'PO_CHECK',
      actionHint: 'Verify PO file format and columns.',
      rawMessage: raw,
    };
  }

  // 13. MES API Connection / Update Failures
  if (/(?:Board History|PV Status|WIP|Kanban history).*(?:Failed|error)/i.test(raw)) {
    const detail = extractParenDetail(raw) || raw.match(/Failed:\s*(.+)$/i)?.[1]?.trim();
    let apiLabel = 'MES API Error';
    if (/Board History Update|Kanban history/i.test(raw)) apiLabel = 'MES Update Error';
    else if (/Board History/i.test(raw)) apiLabel = 'MES History API Error';
    else if (/PV Status/i.test(raw)) apiLabel = 'MES PV API Error';
    else if (/WIP/i.test(raw)) apiLabel = 'MES WIP API Error';

    return {
      title: apiLabel,
      summary: detail || 'MES connection failed or timed out.',
      category: 'MES_API',
      actionHint: 'Check MES / TIS service availability and retry.',
      rawMessage: raw,
    };
  }

  // 14. Handling Unit / Compartment / Tray Errors
  if (/Handling [Uu]nit .* is completely full|no compartments configured|No available compartment/i.test(raw)) {
    return {
      title: 'Tray Full',
      summary: raw,
      category: 'CAPACITY',
      actionHint: 'Select another tray with empty slots.',
      rawMessage: raw,
    };
  }

  if (/Compartment #\d+ is already EMPTY|not found in this bin|does not match serial seated|not found in any occupied compartment|Handling [Uu]nit .* not found/i.test(raw)) {
    return {
      title: 'Tray / Slot Error',
      summary: raw,
      category: 'CAPACITY',
      actionHint: 'Verify scanned tray ID, slot number, and serial.',
      rawMessage: raw,
    };
  }

  // 15. Pick quantity / availability errors
  if (/Insufficient inventory|Insufficient valid parts|not available in inventory or already picked|exceeds maximum safety limit|Provided serial count|Invalid quantity/i.test(raw)) {
    return {
      title: 'Stock / Qty Mismatch',
      summary: raw,
      category: 'PICK_QTY',
      actionHint: 'Check available Kardex stock or MES status.',
      rawMessage: raw,
    };
  }

  // 16. Concurrency lock
  if (/already being processed|currently being scanned/i.test(raw)) {
    return {
      title: 'Scan In Progress',
      summary: 'Already being processed — wait a moment.',
      category: 'CONCURRENCY',
      actionHint: 'Wait a few seconds before rescanning.',
      rawMessage: raw,
    };
  }

  return {
    title: 'Validation Failed',
    summary: raw,
    category: 'SYSTEM',
    rawMessage: raw,
  };
}
