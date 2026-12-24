import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SHIFT_DEFINITIONS,
  addDaysToDateInput,
  parseLocalDateInput,
  getShiftWindowForDate,
  isSingleShiftWindow,
  getCurrentOperationalShift,
  computePresetSelection,
  computeShiftSelection,
  computeCurrentShiftSelection,
} from '../src/lib/shift.ts';

test('SHIFT_DEFINITIONS matches exact 1st, 2nd, and 3rd shift schedules', () => {
  assert.equal(SHIFT_DEFINITIONS['1'].startTime, '06:15:00');
  assert.equal(SHIFT_DEFINITIONS['1'].endTime, '14:15:00');
  assert.equal(SHIFT_DEFINITIONS['1'].crossesMidnight, false);

  assert.equal(SHIFT_DEFINITIONS['2'].startTime, '14:15:00');
  assert.equal(SHIFT_DEFINITIONS['2'].endTime, '22:15:00');
  assert.equal(SHIFT_DEFINITIONS['2'].crossesMidnight, false);

  assert.equal(SHIFT_DEFINITIONS['3'].startTime, '22:15:00');
  assert.equal(SHIFT_DEFINITIONS['3'].endTime, '06:15:00');
  assert.equal(SHIFT_DEFINITIONS['3'].crossesMidnight, true);
});

test('addDaysToDateInput handles month, year, and leap-day rollovers', () => {
  assert.equal(addDaysToDateInput('2026-12-24', 1), '2026-12-25');
  assert.equal(addDaysToDateInput('2026-12-31', 1), '2027-01-01');
  assert.equal(addDaysToDateInput('2024-02-28', 1), '2024-02-29');
  assert.equal(addDaysToDateInput('2026-02-28', 1), '2026-03-01');
  assert.equal(addDaysToDateInput('invalid', 1), '');
});

test('getShiftWindowForDate maps Shift 3 endDate to Next Day and creates continuous non-overlapping boundaries', () => {
  const s1 = getShiftWindowForDate('2026-12-24', '1');
  const s2 = getShiftWindowForDate('2026-12-24', '2');
  const s3 = getShiftWindowForDate('2026-12-24', '3');
  const nextDayS1 = getShiftWindowForDate('2026-12-25', '1');

  assert.deepEqual(s1, {
    startDate: '2026-12-24',
    startTime: '06:15:00',
    endDate: '2026-12-24',
    endTime: '14:15:00',
  });
  assert.deepEqual(s2, {
    startDate: '2026-12-24',
    startTime: '14:15:00',
    endDate: '2026-12-24',
    endTime: '22:15:00',
  });
  assert.deepEqual(s3, {
    startDate: '2026-12-24',
    startTime: '22:15:00',
    endDate: '2026-12-25',
    endTime: '06:15:00',
  });

  const s1Start = parseLocalDateInput(s1.startDate, s1.startTime, false);
  const s1End = parseLocalDateInput(s1.endDate, s1.endTime, true, true);
  const s2Start = parseLocalDateInput(s2.startDate, s2.startTime, false);
  const s2End = parseLocalDateInput(s2.endDate, s2.endTime, true, true);
  const s3Start = parseLocalDateInput(s3.startDate, s3.startTime, false);
  const s3End = parseLocalDateInput(s3.endDate, s3.endTime, true, true);
  const nextS1Start = parseLocalDateInput(nextDayS1.startDate, nextDayS1.startTime, false);

  assert.equal(s1End.getTime() - s1Start.getTime(), 8 * 3600 * 1000);
  assert.equal(s2End.getTime() - s2Start.getTime(), 8 * 3600 * 1000);
  assert.equal(s3End.getTime() - s3Start.getTime(), 8 * 3600 * 1000);
  assert.equal(s1End.getTime(), s2Start.getTime());
  assert.equal(s2End.getTime(), s3Start.getTime());
  assert.equal(s3End.getTime(), nextS1Start.getTime());
});

test('getCurrentOperationalShift resolves exact boundary seconds including post-midnight 3rd shift', () => {
  assert.deepEqual(getCurrentOperationalShift(new Date(2026, 11, 24, 6, 14, 59)), {
    shift: '3',
    baseDate: '2026-12-23',
  });
  assert.deepEqual(getCurrentOperationalShift(new Date(2026, 11, 24, 6, 15, 0)), {
    shift: '1',
    baseDate: '2026-12-24',
  });
  assert.deepEqual(getCurrentOperationalShift(new Date(2026, 11, 24, 14, 14, 59)), {
    shift: '1',
    baseDate: '2026-12-24',
  });
  assert.deepEqual(getCurrentOperationalShift(new Date(2026, 11, 24, 14, 15, 0)), {
    shift: '2',
    baseDate: '2026-12-24',
  });
  assert.deepEqual(getCurrentOperationalShift(new Date(2026, 11, 24, 22, 14, 59)), {
    shift: '2',
    baseDate: '2026-12-24',
  });
  assert.deepEqual(getCurrentOperationalShift(new Date(2026, 11, 24, 22, 15, 0)), {
    shift: '3',
    baseDate: '2026-12-24',
  });
  assert.deepEqual(getCurrentOperationalShift(new Date(2026, 11, 25, 0, 0, 0)), {
    shift: '3',
    baseDate: '2026-12-24',
  });
});

test('computePresetSelection and computeShiftSelection handle single-day, next-day, and multi-day transitions', () => {
  const now = new Date(2026, 11, 24, 20, 4, 30);

  // 1. Today -> 3rd shift sets Dec 24 22:15 -> Dec 25 06:15
  const todayState = computePresetSelection('today', 'ALL', now);
  const todayShift3 = computeShiftSelection('3', todayState, now);
  assert.deepEqual(todayShift3, {
    datePreset: 'today',
    shiftFilter: '3',
    startDate: '2026-12-24',
    startTime: '22:15:00',
    endDate: '2026-12-25',
    endTime: '06:15:00',
  });
  assert.equal(
    isSingleShiftWindow(
      todayShift3.startDate,
      todayShift3.startTime,
      todayShift3.endDate,
      todayShift3.endTime,
      todayShift3.shiftFilter
    ),
    true
  );

  // 2. Switching 3rd -> 1st keeps baseDate Dec 24 and restores endDate to Dec 24
  const todayShift1 = computeShiftSelection('1', todayShift3, now);
  assert.deepEqual(todayShift1, {
    datePreset: 'today',
    shiftFilter: '1',
    startDate: '2026-12-24',
    startTime: '06:15:00',
    endDate: '2026-12-24',
    endTime: '14:15:00',
  });

  // 3. Clearing Shift back to ALL restores full Today 00:00:00..23:59:59
  const backToAllShifts = computeShiftSelection('ALL', todayShift3, now);
  assert.deepEqual(backToAllShifts, {
    datePreset: 'today',
    shiftFilter: 'ALL',
    startDate: '2026-12-24',
    startTime: '00:00:00',
    endDate: '2026-12-24',
    endTime: '23:59:59',
  });

  // 4. All dates + 2nd Shift remains recurring multi-day filter
  const allDatesShift2 = computeShiftSelection(
    '2',
    computePresetSelection('all', 'ALL', now),
    now
  );
  assert.deepEqual(allDatesShift2, {
    datePreset: 'all',
    shiftFilter: '2',
    startDate: '',
    startTime: '',
    endDate: '',
    endTime: '',
  });
  assert.equal(
    isSingleShiftWindow(
      allDatesShift2.startDate,
      allDatesShift2.startTime,
      allDatesShift2.endDate,
      allDatesShift2.endTime,
      allDatesShift2.shiftFilter
    ),
    false
  );

  // 5. 7D + 3rd Shift keeps 7D range and shift='3'
  const sevenDaysShift3 = computePresetSelection('7d', '3', now);
  assert.deepEqual(sevenDaysShift3, {
    datePreset: '7d',
    shiftFilter: '3',
    startDate: '2026-12-18',
    startTime: '00:00:00',
    endDate: '2026-12-24',
    endTime: '23:59:59',
  });

  // 6. Custom single day 2026-12-31 + 3rd shift rolls over year to 2027-01-01, and ALL restores 2026-12-31
  const customSingleShift3 = computeShiftSelection(
    '3',
    {
      datePreset: 'custom',
      shiftFilter: 'ALL',
      startDate: '2026-12-31',
      startTime: '00:00:00',
      endDate: '2026-12-31',
      endTime: '23:59:59',
    },
    now
  );
  assert.deepEqual(customSingleShift3, {
    datePreset: 'custom',
    shiftFilter: '3',
    startDate: '2026-12-31',
    startTime: '22:15:00',
    endDate: '2027-01-01',
    endTime: '06:15:00',
  });
  const customBackToAll = computeShiftSelection('ALL', customSingleShift3, now);
  assert.deepEqual(customBackToAll, {
    datePreset: 'custom',
    shiftFilter: 'ALL',
    startDate: '2026-12-31',
    startTime: '00:00:00',
    endDate: '2026-12-31',
    endTime: '23:59:59',
  });
});

test('computeCurrentShiftSelection selects yesterday preset during early-morning 3rd shift', () => {
  const earlyMorning = new Date(2026, 11, 25, 2, 30, 0);
  assert.deepEqual(computeCurrentShiftSelection(earlyMorning), {
    datePreset: 'yesterday',
    shiftFilter: '3',
    startDate: '2026-12-24',
    startTime: '22:15:00',
    endDate: '2026-12-25',
    endTime: '06:15:00',
  });

  const evening = new Date(2026, 11, 24, 20, 4, 30);
  assert.deepEqual(computeCurrentShiftSelection(evening), {
    datePreset: 'today',
    shiftFilter: '2',
    startDate: '2026-12-24',
    startTime: '14:15:00',
    endDate: '2026-12-24',
    endTime: '22:15:00',
  });
});
