export type HUStatus = 'EMPTY' | 'PARTIALLY_FILLED' | 'FULL';
export type StorageStatus = 'DRAFT' | 'IN_KARDEX' | 'OUTSIDE_KARDEX';
export type LastTransaction = 'PUT' | 'MATERIAL_PICK' | 'HU_PICK';
export type TransactionStatus = 'PENDING' | 'SUCCESSFUL' | 'FAILED';
export type CompartmentStatus = 'OCCUPIED' | 'EMPTY';

export interface BinType {
  id: number;
  name: string;
  compartment_count: number;
  bin_name: string;
  description: string | null;
  max_bin_count?: number | null;
  registered_count?: number;
}

export interface Compartment {
  id: number;
  handling_unit_id: number;
  compartment_number: number;
  status: CompartmentStatus;
  serial_number: string | null;
  material_name: string | null;
  allocated_at: string | null;
  allocated_by: string | null;
  put?: any;
}

export interface HoldBinSerialItem {
  serial_number: string;
  model_number?: string | null;
  compartment_number?: number | null;
  hold_reason?: string | null;
  hold_source?: string | null;
  hold_type?: string | null;
}

export interface HandlingUnit {
  id: number;
  hu_id: string;
  bin_type_id: number;
  hu_status: HUStatus;
  storage_status: StorageStatus;
  last_transaction: LastTransaction | null;
  transaction_status: TransactionStatus | null;
  registered_by: string;
  created_at: string;
  updated_at: string;
  put_order_seq?: number;
  vlm_name?: string | null;
  location_code?: string | null;
  location_updated_at?: string | null;
  location_updated_by?: string | null;
  bin_type?: BinType;
  compartments?: Compartment[];
  holdCount?: number;
  holdSerials?: HoldBinSerialItem[];
}

export interface VlmCountItem {
  vlm: string;
  count: number;
}

export interface HUDumpSummary {
  totalBins: number;
  locatedBins: number;
  unlocatedBins: number;
  vlmCounts: VlmCountItem[];
  lastDump: {
    fileName: string;
    dumpedAt: string;
    dumpedBy: string;
    totalRowsInFile: number;
    uniqueBinsInFile: number;
    matchedCount: number;
    locatedCount: number;
    notApplicableCount: number;
    unmatchedCount: number;
    vlmBreakdown: VlmCountItem[];
  } | null;
}

export interface HUDumpResponse {
  message: string;
  fileName: string;
  dumpedAt: string;
  dumpedBy: string;
  totalRowsInFile: number;
  uniqueBinsInFile: number;
  matchedCount: number;
  locatedCount: number;
  notApplicableCount: number;
  unmatchedCount: number;
  unmatchedSample: string[];
  vlmBreakdown: VlmCountItem[];
}

export interface HUStats {
  total: number;
  inKardex: number;
  draft: number;
  outsideKardex: number;
  empty: number;
  partial: number;
  full: number;
  holdUnits?: number;
  holdBins?: number;
}

export interface HUListResponse {
  data: HandlingUnit[];
  totalItems: number;
  totalPages: number;
  page: number;
  vlmCounts?: VlmCountItem[];
  stats?: HUStats;
}

