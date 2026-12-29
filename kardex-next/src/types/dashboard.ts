export interface HoldSyncSummary {
  excelDir: string;
  fileName: string | null;
  fileModifiedAt: string | null;
  lastSyncAt: string | null;
  lastAttemptAt?: string | null;
  totalExcelRows: number;
  uniqueSerials: number;
  activeOnHoldInExcel: number;
  offHoldInExcel: number;
  matchedActiveInDb: number;
  matchedHoldInDb?: number;
  matchedOffHoldInDb?: number;
  newlyHeldCount: number;
  updatedReasonCount: number;
  releasedCount: number;
  cacheSize?: number;
  skippedUnchanged?: boolean;
  error: string | null;
}

export interface DashboardCounts {
  validScanCount: number;
  invalidScanCount: number;
  totalPartsCount: number;
  holdPartsCount: number;
  activeHoldPartsCount?: number;
  holdExcelCount?: number;
  holdMesCount?: number;
  holdOtherCount?: number;
  pickedPartsCount: number;
  availablePartsCount: number;
  // HU stats
  totalHUs: number;
  inKardexHUs: number;
  emptyHUs: number;
  partialHUs: number;
  fullHUs: number;
  draftHUs: number;
  regularHUs?: number;
  verticalHUs?: number;
  holdSync?: HoldSyncSummary | null;
}
