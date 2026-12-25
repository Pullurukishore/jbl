export type AgeBucket =
  | '<24h'
  | '0-1'
  | '1-3'
  | '4-7'
  | '0-7'
  | '8-15'
  | '16-30'
  | '31-60'
  | '61-120'
  | '60+'
  | '120+'
  | '30+'
  | 'ALL';
export type KanbanSlaStatus = 'NORMAL' | 'ATTENTION' | 'WARNING' | 'OVERDUE' | 'ALL';

export interface OldestUnit {
  serial_number: string;
  model_number: string;
  scanned_at: string;
  age_days?: number;
  age_hours?: number;
  process_status?: string;
  dwell_days?: number;
  dwell_hours?: number;
}

export interface AgingStats {
  inventory: {
    totalActive: number;
    totalAvailable: number;
    totalHold: number;
    totalPicked: number;
    oldestUnit: OldestUnit | null;
    buckets: {
      '0-7': number;
      '8-15': number;
      '16-30': number;
      '31-60': number;
      '60+': number;
    };
  };
  kanban: {
    totalActive: number;
    returnsCount: number;
    oldestUnit: OldestUnit | null;
    sla: {
      normal: number;
      attention: number;
      warning: number;
      overdue: number;
    };
  };
}

export interface SerialAgingItem {
  id: number;
  serial_number: string;
  model_number: string;
  revision?: string | null;
  batch_id?: string | null;
  family_text?: string | null;
  process_status: string;
  pick_status: string;
  hold_reason?: string | null;
  hold_source?: string | null;
  hold_type?: string | null;
  pv_status: string;
  scanned_at: string;
  birth_date: string | null;
  scanned_by: string;
  hu_id: string | null;
  bin_type?: string | null;
  storage_status: string | null;
  compartment_number: number | null;
  compartment_status?: string | null;
  birth_to_in_days?: number | null;
  birth_to_in_formatted?: string | null;
  kanban_in_out_days?: number;
  kanban_in_out_hours?: number;
  kanban_in_out_minutes?: number;
  kanban_in_out_formatted?: string;
  is_picked?: boolean;
  pick_date?: string | null;
  kardex_age_days: number;
  kardex_age_hours: number;
  kardex_age_minutes?: number;
  kardex_total_hours: number;
  birth_age_days: number | null;
  age_bucket: '<24h' | '0-1' | '1-3' | '4-7' | '0-7' | '8-15' | '16-30' | '31-60' | '61-120' | '120+' | '60+' | '30+';
  is_kanban?: boolean;
  kanban_dwell_hours?: number | null;
  kanban_dwell_days?: number | null;
  kanban_dwell_minutes?: number | null;
  kanban_sla_status?: 'NORMAL' | 'ATTENTION' | 'WARNING' | 'OVERDUE' | null;
}

export interface KanbanAgingItem {
  id: number;
  serial_number: string;
  model_number: string;
  revision?: string | null;
  batch_id?: string | null;
  family_text?: string | null;
  process_status: string;
  pick_status: string;
  hold_reason?: string | null;
  hold_source?: string | null;
  hold_type?: string | null;
  pv_status: string;
  scanned_at: string;
  birth_date: string | null;
  scanned_by: string;
  hu_id: string | null;
  bin_type?: string | null;
  storage_status: string | null;
  compartment_number: number | null;
  compartment_status?: string | null;
  dwell_days: number;
  dwell_hours: number;
  dwell_total_hours: number;
  birth_age_days: number | null;
  sla_status: 'NORMAL' | 'ATTENTION' | 'WARNING' | 'OVERDUE';
}

export interface SerialAgingResponse {
  data: SerialAgingItem[];
  totalItems: number;
  totalPages: number;
  page: number;
  size: number;
}

export interface KanbanAgingResponse {
  data: KanbanAgingItem[];
  totalItems: number;
  totalPages: number;
  page: number;
  size: number;
}

export interface BinFilterOption {
  id: number;
  hu_id: string;
  hu_status: 'EMPTY' | 'PARTIALLY_FILLED' | 'FULL';
  storage_status: 'DRAFT' | 'IN_KARDEX' | 'OUTSIDE_KARDEX';
  bin_name: string | null;
  bin_type_name: string | null;
  compartment_count: number;
  active_count: number;
  total_count: number;
}

export interface AgingBinsResponse {
  bins: BinFilterOption[];
  unassignedActiveCount: number;
  unassignedTotalCount: number;
}

export interface ExportRecord {
  serial_number: string;
  model_number: string;
  revision?: string;
  batch_id?: string;
  family_text?: string;
  hu_id: string;
  compartment_number: number | string;
  storage_status: string;
  process_status: string;
  pick_status: string;
  pv_status: string;
  scanned_at: string;
  birth_date: string;
  kardex_age_days: number;
  kardex_age_hours: number;
  kardex_total_hours: number;
  birth_age_days: number | string;
  age_bucket: string;
  sla_status: string;
  scanned_by: string;
}
