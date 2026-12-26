export declare const MAX_BIN_ID_LENGTH: number;
export declare const STANDARD_BIN_ID_REGEX: RegExp;

export interface AutoLookupDecision {
  shouldTrigger: boolean;
  delayMs: number;
}

export function clampBinIdInput(value: string): string;

export function getAutoLookupDecision(
  value: string,
  options?: { isPasted?: boolean; rapidBurstCount?: number }
): AutoLookupDecision;
