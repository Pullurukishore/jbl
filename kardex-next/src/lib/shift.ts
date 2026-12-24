export type ShiftId = 'ALL' | '1' | '2' | '3';
export type ConcreteShiftId = Exclude<ShiftId, 'ALL'>;
export type DatePreset = 'all' | 'today' | 'yesterday' | '7d' | '30d' | 'custom';

export interface ShiftDefinition {
  id: ConcreteShiftId;
  label: string;
  shortLabel: string;
  timeLabel: string;
  displayRange: string;
  startTime: string;
  endTime: string;
  crossesMidnight: boolean;
}

export const SHIFT_DEFINITIONS: Record<ConcreteShiftId, ShiftDefinition> = {
  '1': {
    id: '1',
    label: '1st Shift',
    shortLabel: '1st',
    timeLabel: '06:15 AM – 02:15 PM',
    displayRange: '06:15:00 AM to 02:15:00 PM',
    startTime: '06:15:00',
    endTime: '14:15:00',
    crossesMidnight: false,
  },
  '2': {
    id: '2',
    label: '2nd Shift',
    shortLabel: '2nd',
    timeLabel: '02:15 PM – 10:15 PM',
    displayRange: '02:15:00 PM to 10:15:00 PM',
    startTime: '14:15:00',
    endTime: '22:15:00',
    crossesMidnight: false,
  },
  '3': {
    id: '3',
    label: '3rd Shift',
    shortLabel: '3rd',
    timeLabel: '10:15 PM – 06:15 AM (+1d)',
    displayRange: '10:15:00 PM to 06:15:00 AM (Next Day)',
    startTime: '22:15:00',
    endTime: '06:15:00',
    crossesMidnight: true,
  },
};

export const SHIFT_OPTIONS: ShiftDefinition[] = [
  SHIFT_DEFINITIONS['1'],
  SHIFT_DEFINITIONS['2'],
  SHIFT_DEFINITIONS['3'],
];

export function formatDateInputValue(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function formatTimeInputValue(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

export function addDaysToDateInput(dateStr: string, days: number): string {
  const match = dateStr.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return '';
  const y = parseInt(match[1], 10);
  const m = parseInt(match[2], 10);
  const d = parseInt(match[3], 10);
  const dt = new Date(y, m - 1, d + days);
  if (isNaN(dt.getTime())) return '';
  return formatDateInputValue(dt);
}

export function parseLocalDateInput(
  dateStr: string,
  timeStr: string,
  isEnd: boolean,
  endExclusive = false
): Date | null {
  if (!dateStr) return null;
  const dateMatch = dateStr.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!dateMatch) return null;

  const y = parseInt(dateMatch[1], 10);
  const m = parseInt(dateMatch[2], 10);
  const d = parseInt(dateMatch[3], 10);
  if (y < 1900 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return null;

  let hh = isEnd ? 23 : 0;
  let mm = isEnd ? 59 : 0;
  let ss = isEnd ? 59 : 0;
  let ms = isEnd ? 999 : 0;

  if (timeStr && timeStr.trim() !== '') {
    const timeMatch = timeStr.trim().match(/^(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?$/);
    if (!timeMatch) return null;
    hh = parseInt(timeMatch[1], 10);
    mm = parseInt(timeMatch[2], 10);
    ss = timeMatch[3] !== undefined ? parseInt(timeMatch[3], 10) : (isEnd ? 59 : 0);
    if (hh > 23 || mm > 59 || ss > 59) return null;
    if (isEnd && endExclusive) {
      ms = 0;
    }
  }

  const parsed = new Date(y, m - 1, d, hh, mm, ss, ms);
  if (parsed.getFullYear() !== y || parsed.getMonth() !== m - 1 || parsed.getDate() !== d) {
    return null;
  }
  return parsed;
}

export interface DateTimeWindow {
  startDate: string;
  startTime: string;
  endDate: string;
  endTime: string;
}

export function getShiftWindowForDate(
  baseDateStr: string,
  shiftId: ConcreteShiftId
): DateTimeWindow {
  const def = SHIFT_DEFINITIONS[shiftId];
  const endDate = def.crossesMidnight ? addDaysToDateInput(baseDateStr, 1) : baseDateStr;
  return {
    startDate: baseDateStr,
    startTime: def.startTime,
    endDate,
    endTime: def.endTime,
  };
}

export function isSingleShiftWindow(
  startDate: string,
  startTime: string,
  endDate: string,
  endTime: string,
  shiftId: ShiftId
): boolean {
  if (shiftId === 'ALL' || !startDate) return false;
  const expected = getShiftWindowForDate(startDate, shiftId);
  return (
    expected.startDate === startDate &&
    expected.startTime === startTime &&
    expected.endDate === endDate &&
    expected.endTime === endTime
  );
}

export function getCurrentOperationalShift(now: Date = new Date()): {
  shift: ConcreteShiftId;
  baseDate: string;
} {
  const secs = now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds();
  const s1Start = 6 * 3600 + 15 * 60; // 06:15:00
  const s2Start = 14 * 3600 + 15 * 60; // 14:15:00
  const s3Start = 22 * 3600 + 15 * 60; // 22:15:00

  if (secs >= s1Start && secs < s2Start) {
    return { shift: '1', baseDate: formatDateInputValue(now) };
  }
  if (secs >= s2Start && secs < s3Start) {
    return { shift: '2', baseDate: formatDateInputValue(now) };
  }
  if (secs >= s3Start) {
    return { shift: '3', baseDate: formatDateInputValue(now) };
  }
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  return { shift: '3', baseDate: formatDateInputValue(yesterday) };
}

export interface ShiftFilterState extends DateTimeWindow {
  datePreset: DatePreset;
  shiftFilter: ShiftId;
}

export function computePresetSelection(
  preset: Exclude<DatePreset, 'custom'>,
  currentShift: ShiftId,
  now: Date = new Date()
): ShiftFilterState {
  if (preset === 'all') {
    return {
      datePreset: 'all',
      shiftFilter: currentShift,
      startDate: '',
      startTime: '',
      endDate: '',
      endTime: '',
    };
  }

  const todayStr = formatDateInputValue(now);

  if (preset === 'today' || preset === 'yesterday') {
    const targetDate =
      preset === 'today'
        ? todayStr
        : formatDateInputValue(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1));

    if (currentShift !== 'ALL') {
      const win = getShiftWindowForDate(targetDate, currentShift);
      return {
        datePreset: preset,
        shiftFilter: currentShift,
        ...win,
      };
    }

    return {
      datePreset: preset,
      shiftFilter: 'ALL',
      startDate: targetDate,
      startTime: '00:00:00',
      endDate: targetDate,
      endTime: '23:59:59',
    };
  }

  const daysBack = preset === '7d' ? 6 : 29;
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysBack);
  return {
    datePreset: preset,
    shiftFilter: currentShift,
    startDate: formatDateInputValue(start),
    startTime: '00:00:00',
    endDate: todayStr,
    endTime: '23:59:59',
  };
}

export function computeShiftSelection(
  nextShift: ShiftId,
  current: ShiftFilterState,
  now: Date = new Date()
): ShiftFilterState {
  const { datePreset, shiftFilter, startDate, startTime, endDate, endTime } = current;
  const wasSingleShift = isSingleShiftWindow(startDate, startTime, endDate, endTime, shiftFilter);

  if (nextShift === 'ALL') {
    if (datePreset === 'today' || datePreset === 'yesterday') {
      const targetDate =
        datePreset === 'today'
          ? formatDateInputValue(now)
          : formatDateInputValue(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1));
      return {
        datePreset,
        shiftFilter: 'ALL',
        startDate: targetDate,
        startTime: '00:00:00',
        endDate: targetDate,
        endTime: '23:59:59',
      };
    }
    if (datePreset === 'custom' && wasSingleShift && startDate) {
      return {
        datePreset: 'custom',
        shiftFilter: 'ALL',
        startDate,
        startTime: '00:00:00',
        endDate: startDate,
        endTime: '23:59:59',
      };
    }
    return {
      ...current,
      shiftFilter: 'ALL',
    };
  }

  if (datePreset === 'today') {
    const win = getShiftWindowForDate(formatDateInputValue(now), nextShift);
    return { datePreset: 'today', shiftFilter: nextShift, ...win };
  }

  if (datePreset === 'yesterday') {
    const yestStr = formatDateInputValue(
      new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1)
    );
    const win = getShiftWindowForDate(yestStr, nextShift);
    return { datePreset: 'yesterday', shiftFilter: nextShift, ...win };
  }

  const isCustomSingleDay =
    datePreset === 'custom' &&
    (wasSingleShift ||
      (Boolean(startDate) && !endDate) ||
      (!startDate && Boolean(endDate)) ||
      (Boolean(startDate) && startDate === endDate));

  if (isCustomSingleDay) {
    const baseDate = startDate || endDate;
    const win = getShiftWindowForDate(baseDate, nextShift);
    return { datePreset: 'custom', shiftFilter: nextShift, ...win };
  }

  // Multi-day ('7d', '30d', multi-day 'custom') or 'all' dates: backend filters shift hours across range
  return {
    ...current,
    shiftFilter: nextShift,
  };
}

export function computeCurrentShiftSelection(now: Date = new Date()): ShiftFilterState {
  const { shift, baseDate } = getCurrentOperationalShift(now);
  const todayStr = formatDateInputValue(now);
  const yestStr = formatDateInputValue(
    new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1)
  );
  const datePreset: DatePreset =
    baseDate === todayStr ? 'today' : baseDate === yestStr ? 'yesterday' : 'custom';
  const win = getShiftWindowForDate(baseDate, shift);
  return {
    datePreset,
    shiftFilter: shift,
    ...win,
  };
}

export function getClientTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Kolkata';
  } catch {
    return 'Asia/Kolkata';
  }
}
