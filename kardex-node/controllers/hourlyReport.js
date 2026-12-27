'use strict';

const asyncHandler = require('express-async-handler');
const crypto = require('crypto');
const { once } = require('events');
const ExcelJS = require('exceljs');
const { Op } = require('sequelize');
const db = require('../models');
const {
    awaitKanbanBackfillWithinBudget,
    normalizeKanbanEventType,
} = require('../utils/kanbanTransaction');
const { exactCaseInsensitiveWhere } = require('../utils/sqlSecurity');
const {
    SHIFT_WINDOWS,
    normalizeShift,
    sanitizeTimeZone,
    buildShiftCondition,
    parseFilterDate,
} = require('./report')._internals;

function pad2(n) {
    return String(n).padStart(2, '0');
}

function normalizeHourMode(raw) {
    return String(raw || '').trim().toLowerCase() === 'shift' ? 'shift' : 'clock';
}

function normalizeGroupMode(raw) {
    return String(raw || '').trim().toLowerCase() === 'timeofday' ? 'timeofday' : 'timeline';
}

/**
 * Format a Date into { dateStr: 'YYYY-MM-DD', hour: 0..23, minute: 0..59 } in the target IANA timeZone.
 */
function getZonedDateParts(date, timeZone) {
    const safeTz = sanitizeTimeZone(timeZone);
    const fmt = new Intl.DateTimeFormat('en-CA', {
        timeZone: safeTz,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hourCycle: 'h23',
    });
    const parts = {};
    for (const part of fmt.formatToParts(date)) {
        parts[part.type] = part.value;
    }
    const hour = parseInt(parts.hour, 10) % 24;
    const minute = parseInt(parts.minute, 10);
    return {
        dateStr: `${parts.year}-${parts.month}-${parts.day}`,
        hour,
        minute,
    };
}

function addHoursToLocalKey(dateStr, hour, deltaHours) {
    const [y, m, d] = dateStr.split('-').map((v) => parseInt(v, 10));
    const dt = new Date(Date.UTC(y, m - 1, d, hour + deltaHours, 0, 0));
    return {
        dateStr: `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`,
        hour: dt.getUTCHours(),
    };
}

/**
 * Resolve which production shift owns an hour slot.
 */
function resolveSlotShiftLabel(hour, hourMode) {
    if (hourMode === 'shift') {
        if (hour >= 6 && hour < 14) return '1st';
        if (hour >= 14 && hour < 22) return '2nd';
        return '3rd';
    }
    if (hour === 6) return '3rd / 1st';
    if (hour === 14) return '1st / 2nd';
    if (hour === 22) return '2nd / 3rd';
    if (hour > 6 && hour < 14) return '1st';
    if (hour > 14 && hour < 22) return '2nd';
    return '3rd';
}

function doesSlotMatchShiftFilter(hour, hourMode, normalizedShift) {
    if (!normalizedShift) return true;
    if (hourMode === 'shift') {
        if (normalizedShift === '1') return hour >= 6 && hour < 14;
        if (normalizedShift === '2') return hour >= 14 && hour < 22;
        return hour >= 22 || hour < 6;
    }
    // Clock hours that straddle :15 boundaries belong to both bordering shifts
    if (normalizedShift === '1') return hour >= 6 && hour <= 14;
    if (normalizedShift === '2') return hour >= 14 && hour <= 22;
    return hour >= 22 || hour <= 6;
}

function formatHourRangeLabel(hour, minute) {
    const startLabel = `${pad2(hour)}:${pad2(minute)}`;
    const nextHour = (hour + 1) % 24;
    const endLabel = `${pad2(nextHour)}:${pad2(minute)}`;
    return `${startLabel} – ${endLabel}`;
}

/**
 * Compute bucket start key (in target timezone) for a given Date.
 * Useful for JS/SQLite fallback and unit tests to guarantee 100% parity with PostgreSQL SQL.
 */
function computeBucketInfoForDate(date, { timeZone = 'Asia/Kolkata', hourMode = 'clock', groupMode = 'timeline' } = {}) {
    const safeTz = sanitizeTimeZone(timeZone);
    const offsetMins = hourMode === 'shift' ? 15 : 0;
    const shiftedDate = new Date(date.getTime() - offsetMins * 60 * 1000);
    const { dateStr, hour } = getZonedDateParts(shiftedDate, safeTz);
    const minute = offsetMins;

    if (groupMode === 'timeofday') {
        const key = `${pad2(hour)}:${pad2(minute)}`;
        return {
            bucketKey: key,
            bucketDate: null,
            bucketHour: hour,
            bucketMinute: minute,
            slotLabel: formatHourRangeLabel(hour, minute),
            shiftLabel: resolveSlotShiftLabel(hour, hourMode),
        };
    }

    const key = `${dateStr} ${pad2(hour)}:${pad2(minute)}`;
    return {
        bucketKey: key,
        bucketDate: dateStr,
        bucketHour: hour,
        bucketMinute: minute,
        slotLabel: formatHourRangeLabel(hour, minute),
        shiftLabel: resolveSlotShiftLabel(hour, hourMode),
    };
}

/**
 * Generate an ordered scaffold of hour buckets so zero-activity hours are still shown cleanly.
 */
function buildExpectedHourScaffold({
    startBoundary,
    endBoundary,
    endExclusive = false,
    timeZone = 'Asia/Kolkata',
    hourMode = 'clock',
    groupMode = 'timeline',
    normalizedShift = null,
}) {
    const minute = hourMode === 'shift' ? 15 : 0;
    const slots = [];

    if (groupMode === 'timeofday') {
        // Order starting from 06:00/06:15 in shift mode, or 00:00 in clock mode
        const startHour = hourMode === 'shift' ? 6 : 0;
        for (let i = 0; i < 24; i++) {
            const hour = (startHour + i) % 24;
            if (!doesSlotMatchShiftFilter(hour, hourMode, normalizedShift)) continue;
            slots.push({
                bucketKey: `${pad2(hour)}:${pad2(minute)}`,
                bucketDate: null,
                bucketHour: hour,
                bucketMinute: minute,
                slotLabel: formatHourRangeLabel(hour, minute),
                shiftLabel: resolveSlotShiftLabel(hour, hourMode),
            });
        }
        return slots;
    }

    if (!startBoundary || !endBoundary) {
        return slots;
    }

    // Cap scaffold generation at 14 days (336 hours) to keep timeline crisp; longer multi-day windows display active hours
    const maxSpanMs = 14 * 24 * 60 * 60 * 1000;
    const spanMs = endBoundary.getTime() - startBoundary.getTime();
    if (spanMs < 0 || spanMs > maxSpanMs) {
        return slots;
    }

    const effectiveEndMs = endExclusive ? Math.max(startBoundary.getTime(), endBoundary.getTime() - 1) : endBoundary.getTime();
    const startBucket = computeBucketInfoForDate(startBoundary, { timeZone, hourMode, groupMode: 'timeline' });
    const endBucket = computeBucketInfoForDate(new Date(effectiveEndMs), { timeZone, hourMode, groupMode: 'timeline' });

    let cursorDate = startBucket.bucketDate;
    let cursorHour = startBucket.bucketHour;
    const endKey = `${endBucket.bucketDate} ${pad2(endBucket.bucketHour)}:${pad2(minute)}`;

    for (let guard = 0; guard < 360; guard++) {
        const key = `${cursorDate} ${pad2(cursorHour)}:${pad2(minute)}`;
        if (doesSlotMatchShiftFilter(cursorHour, hourMode, normalizedShift)) {
            slots.push({
                bucketKey: key,
                bucketDate: cursorDate,
                bucketHour: cursorHour,
                bucketMinute: minute,
                slotLabel: formatHourRangeLabel(cursorHour, minute),
                shiftLabel: resolveSlotShiftLabel(cursorHour, hourMode),
            });
        }
        if (key >= endKey) break;
        const next = addHoursToLocalKey(cursorDate, cursorHour, 1);
        cursorDate = next.dateStr;
        cursorHour = next.hour;
    }

    return slots;
}

/**
 * Shared Sequelize WHERE builder for kanban_transaction queries (used by summary, drilldown, and tests).
 */
function buildHourlyWhereOptions(body = {}) {
    const {
        startDate = null,
        endDate = null,
        endExclusive = false,
        shift = 'ALL',
        timeZone = 'Asia/Kolkata',
        hourMode = 'clock',
        groupMode = 'timeline',
        modelNumber = '',
        family = '',
        processType = 'ALL',
        operatorId = '',
        huId = '',
        search = '',
    } = body || {};

    const dialect = db.sequelize.getDialect();
    const likeOp = dialect === 'postgres' ? Op.iLike : Op.like;
    const safeTz = sanitizeTimeZone(timeZone);
    const normalizedHourMode = normalizeHourMode(hourMode);
    const normalizedGroupMode = normalizeGroupMode(groupMode);
    const normalizedShift = normalizeShift(shift);

    const whereClause = {};
    const andClauses = [];

    // 1. Date range filter
    const parsedStart = startDate ? parseFilterDate(startDate, false) : null;
    const isEndExclusive = Boolean(endExclusive);
    const parsedEnd = endDate ? parseFilterDate(endDate, !isEndExclusive) : null;

    if (parsedStart || parsedEnd) {
        const eventAtRange = {};
        if (parsedStart) eventAtRange[Op.gte] = parsedStart;
        if (parsedEnd) {
            if (isEndExclusive) eventAtRange[Op.lt] = parsedEnd;
            else eventAtRange[Op.lte] = parsedEnd;
        }
        whereClause.event_at = eventAtRange;
    }

    // 2. Shift filter
    if (normalizedShift) {
        const shiftCond = buildShiftCondition('kanban_transaction', 'event_at', normalizedShift, dialect, safeTz);
        if (shiftCond) andClauses.push(shiftCond);
    }

    // 3. Event type (IN / OUT / RTN)
    const normalizedType = normalizeKanbanEventType(processType);
    if (normalizedType) {
        whereClause.event_type = normalizedType;
    }

    // 4. Model Number filter
    if (modelNumber && String(modelNumber).trim() !== '') {
        whereClause.model_number = { [likeOp]: `%${String(modelNumber).trim()}%` };
    }

    // 4b. Family filter
    if (family && String(family).trim() !== '' && String(family).trim().toUpperCase() !== 'ALL') {
        const rawFamily = String(family).trim();
        const upperFamily = rawFamily.toUpperCase();
        if (upperFamily === '__UNASSIGNED__' || upperFamily === 'UNASSIGNED' || upperFamily === 'NO FAMILY') {
            andClauses.push({
                [Op.or]: [
                    { family_text: { [Op.is]: null } },
                    db.sequelize.where(db.sequelize.fn('TRIM', db.sequelize.col('kanban_transaction.family_text')), ''),
                ],
            });
        } else {
            andClauses.push(exactCaseInsensitiveWhere(db.sequelize, 'kanban_transaction.family_text', rawFamily));
        }
    }

    // 5. Operator filter
    if (operatorId && String(operatorId).trim() !== '') {
        const opTrimmed = String(operatorId).trim();
        whereClause.operator_id = { [likeOp]: `%${opTrimmed}%` };
    }

    // 6. Bin / Handling Unit filter
    if (huId && String(huId).trim() !== '' && String(huId).trim().toUpperCase() !== 'ALL') {
        const rawBin = String(huId).trim();
        const upperBin = rawBin.toUpperCase();
        if (upperBin === '__UNASSIGNED__' || upperBin === 'UNASSIGNED' || upperBin === 'NO BIN') {
            whereClause.hu_id = { [Op.is]: null };
        } else {
            whereClause.hu_id = { [likeOp]: `%${rawBin}%` };
        }
    }

    // 7. General Search across serial, model, rev, batch, family, hu_id, operator
    if (search && String(search).trim() !== '') {
        const term = String(search).trim();
        whereClause[Op.or] = [
            { serial_number: { [likeOp]: `%${term}%` } },
            { model_number: { [likeOp]: `%${term}%` } },
            { revision: { [likeOp]: `%${term}%` } },
            { batch_id: { [likeOp]: `%${term}%` } },
            { family_text: { [likeOp]: `%${term}%` } },
            { hu_id: { [likeOp]: `%${term}%` } },
            { operator_id: { [likeOp]: `%${term}%` } },
        ];
    }

    if (andClauses.length > 0) {
        whereClause[Op.and] = andClauses;
    }

    return {
        whereClause,
        parsedStart,
        parsedEnd,
        isEndExclusive,
        normalizedShift,
        safeTz,
        hourMode: normalizedHourMode,
        groupMode: normalizedGroupMode,
    };
}

function calcAvgTimeSec(effectiveSeconds, count) {
    if (!count || count <= 0 || !effectiveSeconds || effectiveSeconds <= 0) return null;
    return Number((effectiveSeconds / count).toFixed(1));
}

function getZonedTimestampFromLocalParts(dateStr, hour, minute, timeZone) {
    const match = typeof dateStr === 'string' && dateStr.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!match) return null;
    const y = parseInt(match[1], 10);
    const m = parseInt(match[2], 10);
    const d = parseInt(match[3], 10);
    const safeTz = sanitizeTimeZone(timeZone);
    const targetAsUtc = Date.UTC(y, m - 1, d, hour, minute, 0, 0);

    const toZonedAsUtc = (ms) => {
        const fmt = new Intl.DateTimeFormat('en-CA', {
            timeZone: safeTz,
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
            hourCycle: 'h23',
        });
        const parts = {};
        for (const p of fmt.formatToParts(new Date(ms))) {
            parts[p.type] = p.value;
        }
        return Date.UTC(
            parseInt(parts.year, 10),
            parseInt(parts.month, 10) - 1,
            parseInt(parts.day, 10),
            parseInt(parts.hour, 10) % 24,
            parseInt(parts.minute, 10),
            parseInt(parts.second, 10)
        );
    };

    const guess1 = targetAsUtc - (toZonedAsUtc(targetAsUtc) - targetAsUtc);
    const offset2 = toZonedAsUtc(guess1) - targetAsUtc;
    return guess1 - offset2;
}

function getShiftClippedSecondsForClockHour(hour, hourMode, normalizedShift) {
    if (!normalizedShift || hourMode === 'shift') {
        return { startOffsetSec: 0, endOffsetSec: 3600 };
    }
    if (normalizedShift === '1') {
        if (hour === 6) return { startOffsetSec: 15 * 60, endOffsetSec: 3600 };
        if (hour === 14) return { startOffsetSec: 0, endOffsetSec: 15 * 60 };
    } else if (normalizedShift === '2') {
        if (hour === 14) return { startOffsetSec: 15 * 60, endOffsetSec: 3600 };
        if (hour === 22) return { startOffsetSec: 0, endOffsetSec: 15 * 60 };
    } else if (normalizedShift === '3') {
        if (hour === 22) return { startOffsetSec: 15 * 60, endOffsetSec: 3600 };
        if (hour === 6) return { startOffsetSec: 0, endOffsetSec: 15 * 60 };
    }
    return { startOffsetSec: 0, endOffsetSec: 3600 };
}

function resolveTimelineSlotWindow(slot, { parsedStart, parsedEnd, isEndExclusive, safeTz, nowMs, hourMode, normalizedShift }) {
    const defaultStartMs = getZonedTimestampFromLocalParts(
        slot.bucketDate,
        slot.bucketHour,
        slot.bucketMinute,
        safeTz
    );
    const clip = getShiftClippedSecondsForClockHour(slot.bucketHour, hourMode, normalizedShift);
    const baseClippedSeconds = Math.max(60, clip.endOffsetSec - clip.startOffsetSec);

    if (defaultStartMs === null) {
        return { slotDurationSeconds: baseClippedSeconds, elapsedDurationSeconds: baseClippedSeconds, isLiveHour: false, isFutureHour: false };
    }

    let effectiveStartMs = defaultStartMs + clip.startOffsetSec * 1000;
    let effectiveEndMs = defaultStartMs + clip.endOffsetSec * 1000;

    if (parsedStart && parsedStart.getTime() > effectiveStartMs) {
        effectiveStartMs = parsedStart.getTime();
    }
    if (parsedEnd) {
        const parsedEndMs = parsedEnd.getTime() + (isEndExclusive ? 0 : 1);
        if (parsedEndMs < effectiveEndMs) {
            effectiveEndMs = parsedEndMs;
        }
    }

    if (effectiveEndMs <= effectiveStartMs) {
        return { slotDurationSeconds: baseClippedSeconds, elapsedDurationSeconds: 0, isLiveHour: false, isFutureHour: false };
    }

    const isFutureHour = nowMs <= effectiveStartMs;
    const isLiveHour = nowMs > effectiveStartMs && nowMs < effectiveEndMs;
    const fullWindowSeconds = Math.max(60, Math.min(baseClippedSeconds, Math.round((effectiveEndMs - effectiveStartMs) / 1000)));
    const elapsedDurationSeconds = isFutureHour
        ? 0
        : isLiveHour
            ? Math.max(60, Math.min(fullWindowSeconds, Math.round((nowMs - effectiveStartMs) / 1000)))
            : fullWindowSeconds;
    const slotDurationSeconds = isLiveHour ? elapsedDurationSeconds : fullWindowSeconds;
    return { slotDurationSeconds, elapsedDurationSeconds, isLiveHour, isFutureHour };
}

/**
 * Aggregate raw (bucket, model_number) rows into hourly summary, material-wise breakdown, matrix totals, and KPIs.
 */
function assembleHourlyReportPayload(groupedRows, context, options = {}) {
    const {
        parsedStart,
        parsedEnd,
        isEndExclusive,
        safeTz,
        hourMode,
        groupMode,
        normalizedShift,
    } = context;

    const nowDate = options?.now instanceof Date && !Number.isNaN(options.now.getTime())
        ? options.now
        : new Date();
    const nowMs = nowDate.getTime();
    const liveTimelineBucket = computeBucketInfoForDate(nowDate, {
        timeZone: safeTz,
        hourMode,
        groupMode: 'timeline',
    });

    const scaffold = buildExpectedHourScaffold({
        startBoundary: parsedStart,
        endBoundary: parsedEnd,
        endExclusive: isEndExclusive,
        timeZone: safeTz,
        hourMode,
        groupMode,
        normalizedShift,
    });

    const hourMap = new Map();
    const slotDateTracker = new Map();

    const ensureBucketTracker = (bucketKey) => {
        if (!slotDateTracker.has(bucketKey)) {
            slotDateTracker.set(bucketKey, {
                inDates: new Set(),
                outDates: new Set(),
                rtnDates: new Set(),
                allDates: new Set(),
            });
        }
        return slotDateTracker.get(bucketKey);
    };

    for (const slot of scaffold) {
        hourMap.set(slot.bucketKey, {
            ...slot,
            inCount: 0,
            outCount: 0,
            rtnCount: 0,
            totalCount: 0,
            netFlow: 0,
            activeMaterialsCount: 0,
            materials: [],
        });
        ensureBucketTracker(slot.bucketKey);
    }

    const materialTotalMap = new Map();
    const materialEffectiveSecMap = new Map();
    const materialHourDatesMap = new Map();
    const allDatesGlobal = new Set();
    const flatRows = [];

    for (const raw of groupedRows) {
        const bucketKey = raw.bucket_key;
        const bucketDate = raw.bucket_date || null;
        const bucketHour = parseInt(raw.bucket_hour, 10) || 0;
        const bucketMinute = parseInt(raw.bucket_minute, 10) || (hourMode === 'shift' ? 15 : 0);
        const modelNumber = raw.model_number || 'N/A';
        const familyText = raw.family_text || null;
        const revision = raw.revision || null;
        const inCount = parseInt(raw.in_count, 10) || 0;
        const outCount = parseInt(raw.out_count, 10) || 0;
        const rtnCount = parseInt(raw.rtn_count, 10) || 0;
        const totalCount = parseInt(raw.total_count, 10) || (inCount + outCount + rtnCount);
        const netFlow = inCount + rtnCount - outCount;
        const binCount = parseInt(raw.bin_count, 10) || 0;
        const operatorCount = parseInt(raw.operator_count, 10) || 0;

        if (!hourMap.has(bucketKey)) {
            hourMap.set(bucketKey, {
                bucketKey,
                bucketDate,
                bucketHour,
                bucketMinute,
                slotLabel: formatHourRangeLabel(bucketHour, bucketMinute),
                shiftLabel: resolveSlotShiftLabel(bucketHour, hourMode),
                inCount: 0,
                outCount: 0,
                rtnCount: 0,
                totalCount: 0,
                netFlow: 0,
                activeMaterialsCount: 0,
                materials: [],
            });
        }

        const tracker = ensureBucketTracker(bucketKey);
        const mhKey = `${bucketKey}::${modelNumber}`;
        if (!materialHourDatesMap.has(mhKey)) {
            materialHourDatesMap.set(mhKey, {
                inDates: new Set(),
                outDates: new Set(),
                rtnDates: new Set(),
                allDates: new Set(),
            });
        }
        const mhTracker = materialHourDatesMap.get(mhKey);

        if (groupMode === 'timeofday') {
            if (Array.isArray(raw.in_dates)) {
                raw.in_dates.forEach((d) => { if (d) { tracker.inDates.add(d); mhTracker.inDates.add(d); } });
            }
            if (Array.isArray(raw.out_dates)) {
                raw.out_dates.forEach((d) => { if (d) { tracker.outDates.add(d); mhTracker.outDates.add(d); } });
            }
            if (Array.isArray(raw.rtn_dates)) {
                raw.rtn_dates.forEach((d) => { if (d) { tracker.rtnDates.add(d); mhTracker.rtnDates.add(d); } });
            }
            if (Array.isArray(raw.all_dates)) {
                raw.all_dates.forEach((d) => { if (d) { tracker.allDates.add(d); mhTracker.allDates.add(d); allDatesGlobal.add(d); } });
            }
        } else if (bucketDate) {
            if (inCount > 0) { tracker.inDates.add(bucketDate); mhTracker.inDates.add(bucketDate); }
            if (outCount > 0) { tracker.outDates.add(bucketDate); mhTracker.outDates.add(bucketDate); }
            if (rtnCount > 0) { tracker.rtnDates.add(bucketDate); mhTracker.rtnDates.add(bucketDate); }
            if (totalCount > 0) { tracker.allDates.add(bucketDate); mhTracker.allDates.add(bucketDate); allDatesGlobal.add(bucketDate); }
        }

        const hourBucket = hourMap.get(bucketKey);
        hourBucket.inCount += inCount;
        hourBucket.outCount += outCount;
        hourBucket.rtnCount += rtnCount;
        hourBucket.totalCount += totalCount;
        hourBucket.netFlow += netFlow;
        hourBucket.materials.push({
            bucketKey,
            bucketDate,
            bucketHour,
            bucketMinute,
            slotLabel: hourBucket.slotLabel,
            shiftLabel: hourBucket.shiftLabel,
            modelNumber,
            familyText,
            revision,
            inCount,
            outCount,
            rtnCount,
            totalCount,
            netFlow,
            binCount,
            operatorCount,
        });

        flatRows.push({
            bucketKey,
            bucketDate,
            bucketHour,
            bucketMinute,
            slotLabel: hourBucket.slotLabel,
            shiftLabel: hourBucket.shiftLabel,
            modelNumber,
            familyText,
            revision,
            inCount,
            outCount,
            rtnCount,
            totalCount,
            netFlow,
            binCount,
            operatorCount,
        });

        if (!materialTotalMap.has(modelNumber)) {
            materialTotalMap.set(modelNumber, {
                modelNumber,
                familyText,
                revision,
                inCount: 0,
                outCount: 0,
                rtnCount: 0,
                totalCount: 0,
                netFlow: 0,
                activeHoursCount: 0,
                byHour: {},
            });
            materialEffectiveSecMap.set(modelNumber, { inSec: 0, outSec: 0, rtnSec: 0, totalSec: 0 });
        }
        const matTotal = materialTotalMap.get(modelNumber);
        if (!matTotal.familyText && familyText) matTotal.familyText = familyText;
        if (!matTotal.revision && revision) matTotal.revision = revision;
        matTotal.inCount += inCount;
        matTotal.outCount += outCount;
        matTotal.rtnCount += rtnCount;
        matTotal.totalCount += totalCount;
        matTotal.netFlow += netFlow;
        matTotal.activeHoursCount += 1;
        matTotal.byHour[bucketKey] = {
            inCount,
            outCount,
            rtnCount,
            totalCount,
            netFlow,
        };
    }

    const hourlyTotals = Array.from(hourMap.values()).sort((a, b) => {
        if (groupMode === 'timeofday') {
            const startHour = hourMode === 'shift' ? 6 : 0;
            const orderA = (a.bucketHour - startHour + 24) % 24;
            const orderB = (b.bucketHour - startHour + 24) % 24;
            return orderA - orderB;
        }
        return a.bucketKey.localeCompare(b.bucketKey);
    });

    const resolveEffectiveDaySeconds = (dateSet, count, perDayFullSec, liveSlotWindow) => {
        if (!count || count <= 0) return 0;
        const days = dateSet && dateSet.size > 0 ? dateSet.size : 1;
        let totalSec = days * perDayFullSec;
        if (
            liveSlotWindow &&
            liveSlotWindow.isLiveHour &&
            dateSet &&
            dateSet.has(liveTimelineBucket.bucketDate)
        ) {
            totalSec = (days - 1) * perDayFullSec + liveSlotWindow.slotDurationSeconds;
        }
        return Math.max(60, totalSec);
    };

    const slotDurationByKey = new Map();

    // Compute calendar day span for timeofday windows (e.g., 7 Days)
    let todWindowDays = Math.max(1, allDatesGlobal.size);
    let todIncludesLiveDate = allDatesGlobal.has(liveTimelineBucket.bucketDate);
    if (groupMode === 'timeofday' && parsedStart && parsedEnd) {
        const startDayKey = computeBucketInfoForDate(parsedStart, { timeZone: safeTz, hourMode, groupMode: 'timeline' }).bucketDate;
        const effectiveEndMs = Math.min(nowMs, isEndExclusive ? parsedEnd.getTime() - 1 : parsedEnd.getTime());
        const endDayKey = computeBucketInfoForDate(new Date(Math.max(parsedStart.getTime(), effectiveEndMs)), { timeZone: safeTz, hourMode, groupMode: 'timeline' }).bucketDate;
        if (startDayKey && endDayKey) {
            const [sy, sm, sd] = startDayKey.split('-').map((n) => parseInt(n, 10));
            const [ey, em, ed] = endDayKey.split('-').map((n) => parseInt(n, 10));
            const diffDays = Math.floor((Date.UTC(ey, em - 1, ed) - Date.UTC(sy, sm - 1, sd)) / 86400000) + 1;
            if (diffDays > 0) {
                todWindowDays = diffDays;
                todIncludesLiveDate = liveTimelineBucket.bucketDate >= startDayKey && liveTimelineBucket.bucketDate <= endDayKey;
            }
        }
    }

    for (const h of hourlyTotals) {
        h.materials.sort((a, b) => (b.totalCount - a.totalCount) || a.modelNumber.localeCompare(b.modelNumber));
        h.activeMaterialsCount = h.materials.length;

        const tracker = ensureBucketTracker(h.bucketKey);
        const clip = getShiftClippedSecondsForClockHour(h.bucketHour, hourMode, normalizedShift);
        const basePerDaySec = Math.max(60, clip.endOffsetSec - clip.startOffsetSec);

        let effInSec = 0;
        let effOutSec = 0;
        let effRtnSec = 0;
        let effAllSec = 0;
        let slotDurationSeconds = basePerDaySec;
        let elapsedDurationSeconds = basePerDaySec;
        let isLiveHour = false;
        let isFutureHour = false;
        let todLiveWindow = null;

        if (groupMode === 'timeofday') {
            const todMatch =
                h.bucketHour === liveTimelineBucket.bucketHour &&
                h.bucketMinute === liveTimelineBucket.bucketMinute;
            todLiveWindow = todMatch
                ? resolveTimelineSlotWindow(liveTimelineBucket, {
                    parsedStart,
                    parsedEnd,
                    isEndExclusive,
                    safeTz,
                    nowMs,
                    hourMode,
                    normalizedShift,
                })
                : null;

            // For timeofday slots, elapsed seconds across all days in window
            let slotWindowTotalSec = todWindowDays * basePerDaySec;
            if (todIncludesLiveDate) {
                const todaySlotWin = resolveTimelineSlotWindow(
                    { bucketDate: liveTimelineBucket.bucketDate, bucketHour: h.bucketHour, bucketMinute: h.bucketMinute },
                    { parsedStart, parsedEnd, isEndExclusive, safeTz, nowMs, hourMode, normalizedShift }
                );
                slotWindowTotalSec = Math.max(0, (todWindowDays - 1) * basePerDaySec + todaySlotWin.elapsedDurationSeconds);
                isLiveHour = todaySlotWin.isLiveHour;
                isFutureHour = todWindowDays === 1 && todaySlotWin.isFutureHour;
            }

            effAllSec = slotWindowTotalSec > 0 ? slotWindowTotalSec : (h.totalCount > 0 ? resolveEffectiveDaySeconds(tracker.allDates, h.totalCount, basePerDaySec, todLiveWindow) : 0);
            effInSec = h.inCount > 0 ? effAllSec : 0;
            effOutSec = h.outCount > 0 ? effAllSec : 0;
            effRtnSec = h.rtnCount > 0 ? effAllSec : 0;
            slotDurationSeconds = effAllSec > 0 ? effAllSec : basePerDaySec;
            elapsedDurationSeconds = effAllSec;
        } else {
            const win = resolveTimelineSlotWindow(h, {
                parsedStart,
                parsedEnd,
                isEndExclusive,
                safeTz,
                nowMs,
                hourMode,
                normalizedShift,
            });
            slotDurationSeconds = win.slotDurationSeconds;
            elapsedDurationSeconds = win.elapsedDurationSeconds;
            isLiveHour = win.isLiveHour;
            isFutureHour = win.isFutureHour;
            effInSec = h.inCount > 0 ? slotDurationSeconds : 0;
            effOutSec = h.outCount > 0 ? slotDurationSeconds : 0;
            effRtnSec = h.rtnCount > 0 ? slotDurationSeconds : 0;
            effAllSec = h.totalCount > 0 ? slotDurationSeconds : 0;
        }

        h.isLiveHour = isLiveHour;
        h.isFutureHour = isFutureHour;
        h.slotDurationSeconds = slotDurationSeconds;
        h.elapsedDurationSeconds = elapsedDurationSeconds;
        h.avgTimeInSec = calcAvgTimeSec(effInSec, h.inCount);
        h.avgTimeOutSec = calcAvgTimeSec(effOutSec, h.outCount);
        h.avgTimeRtnSec = calcAvgTimeSec(effRtnSec, h.rtnCount);
        h.avgTimeOverallSec = calcAvgTimeSec(effAllSec, h.totalCount);

        slotDurationByKey.set(h.bucketKey, {
            elapsedDurationSeconds,
            slotDurationSeconds,
        });

        for (const m of h.materials) {
            const mEff = materialEffectiveSecMap.get(m.modelNumber);
            if (!mEff) continue;
            if (groupMode === 'timeofday') {
                const mhTracker = materialHourDatesMap.get(`${h.bucketKey}::${m.modelNumber}`);
                if (m.inCount > 0) mEff.inSec += resolveEffectiveDaySeconds(mhTracker?.inDates, m.inCount, basePerDaySec, todLiveWindow);
                if (m.outCount > 0) mEff.outSec += resolveEffectiveDaySeconds(mhTracker?.outDates, m.outCount, basePerDaySec, todLiveWindow);
                if (m.rtnCount > 0) mEff.rtnSec += resolveEffectiveDaySeconds(mhTracker?.rtnDates, m.rtnCount, basePerDaySec, todLiveWindow);
                if (m.totalCount > 0) mEff.totalSec += resolveEffectiveDaySeconds(mhTracker?.allDates, m.totalCount, basePerDaySec, todLiveWindow);
            } else {
                if (m.inCount > 0) mEff.inSec += slotDurationSeconds;
                if (m.outCount > 0) mEff.outSec += slotDurationSeconds;
                if (m.rtnCount > 0) mEff.rtnSec += slotDurationSeconds;
                if (m.totalCount > 0) mEff.totalSec += slotDurationSeconds;
            }
        }
    }

    const materialTotals = Array.from(materialTotalMap.values()).sort(
        (a, b) => (b.totalCount - a.totalCount) || a.modelNumber.localeCompare(b.modelNumber)
    );

    flatRows.sort((a, b) => {
        const bucketCmp = groupMode === 'timeofday'
            ? ((a.bucketHour - (hourMode === 'shift' ? 6 : 0) + 24) % 24) - ((b.bucketHour - (hourMode === 'shift' ? 6 : 0) + 24) % 24)
            : a.bucketKey.localeCompare(b.bucketKey);
        if (bucketCmp !== 0) return bucketCmp;
        return (b.totalCount - a.totalCount) || a.modelNumber.localeCompare(b.modelNumber);
    });

    let totalIn = 0;
    let totalOut = 0;
    let totalRtn = 0;
    let activeHours = 0;
    let activeHoursIn = 0;
    let activeHoursOut = 0;
    let activeHoursRtn = 0;
    let totalElapsedSecAll = 0;

    let peakHourOverall = null;
    let peakHourIn = null;
    let peakHourOut = null;
    let peakHourRtn = null;

    for (const h of hourlyTotals) {
        const durs = slotDurationByKey.get(h.bucketKey) || { elapsedDurationSeconds: 0 };
        totalIn += h.inCount;
        totalOut += h.outCount;
        totalRtn += h.rtnCount;
        totalElapsedSecAll += durs.elapsedDurationSeconds;

        if (h.totalCount > 0) activeHours += 1;
        if (h.inCount > 0) activeHoursIn += 1;
        if (h.outCount > 0) activeHoursOut += 1;
        if (h.rtnCount > 0) activeHoursRtn += 1;

        if (h.totalCount > 0 && (!peakHourOverall || h.totalCount > peakHourOverall.count)) {
            peakHourOverall = { bucketKey: h.bucketKey, slotLabel: h.slotLabel, count: h.totalCount };
        }
        if (h.inCount > 0 && (!peakHourIn || h.inCount > peakHourIn.count)) {
            peakHourIn = { bucketKey: h.bucketKey, slotLabel: h.slotLabel, count: h.inCount };
        }
        if (h.outCount > 0 && (!peakHourOut || h.outCount > peakHourOut.count)) {
            peakHourOut = { bucketKey: h.bucketKey, slotLabel: h.slotLabel, count: h.outCount };
        }
        if (h.rtnCount > 0 && (!peakHourRtn || h.rtnCount > peakHourRtn.count)) {
            peakHourRtn = { bucketKey: h.bucketKey, slotLabel: h.slotLabel, count: h.rtnCount };
        }
    }

    const grandTotal = totalIn + totalOut + totalRtn;
    const netFlow = totalIn + totalRtn - totalOut;
    const inPct = grandTotal > 0 ? Number(((totalIn / grandTotal) * 100).toFixed(1)) : 0;
    const outPct = grandTotal > 0 ? Number(((totalOut / grandTotal) * 100).toFixed(1)) : 0;
    const rtnPct = grandTotal > 0 ? Number(((totalRtn / grandTotal) * 100).toFixed(1)) : 0;

    for (const mat of materialTotals) {
        mat.sharePct = grandTotal > 0 ? Number(((mat.totalCount / grandTotal) * 100).toFixed(1)) : 0;
        const mEff = materialEffectiveSecMap.get(mat.modelNumber) || { inSec: 0, outSec: 0, rtnSec: 0, totalSec: 0 };
        mat.avgTimeInSec = calcAvgTimeSec(mEff.inSec, mat.inCount);
        mat.avgTimeOutSec = calcAvgTimeSec(mEff.outSec, mat.outCount);
        mat.avgTimeRtnSec = calcAvgTimeSec(mEff.rtnSec, mat.rtnCount);
        mat.avgTimeOverallSec = calcAvgTimeSec(mEff.totalSec, mat.totalCount);
    }

    const avgTimeInSec = calcAvgTimeSec(totalElapsedSecAll, totalIn);
    const avgTimeOutSec = calcAvgTimeSec(totalElapsedSecAll, totalOut);
    const avgTimeRtnSec = calcAvgTimeSec(totalElapsedSecAll, totalRtn);
    const avgTimeOverallSec = calcAvgTimeSec(totalElapsedSecAll, grandTotal);

    const ratePerHourIn = totalElapsedSecAll > 0 ? Number(((totalIn * 3600) / totalElapsedSecAll).toFixed(1)) : 0;
    const ratePerHourOut = totalElapsedSecAll > 0 ? Number(((totalOut * 3600) / totalElapsedSecAll).toFixed(1)) : 0;
    const ratePerHourRtn = totalElapsedSecAll > 0 ? Number(((totalRtn * 3600) / totalElapsedSecAll).toFixed(1)) : 0;
    const ratePerHourOverall = totalElapsedSecAll > 0 ? Number(((grandTotal * 3600) / totalElapsedSecAll).toFixed(1)) : 0;
    const evaluatedHours = totalElapsedSecAll > 0 ? Number((totalElapsedSecAll / 3600).toFixed(1)) : 0;

    const topMaterial = materialTotals.length > 0
        ? {
            modelNumber: materialTotals[0].modelNumber,
            totalCount: materialTotals[0].totalCount,
            inCount: materialTotals[0].inCount,
            outCount: materialTotals[0].outCount,
            rtnCount: materialTotals[0].rtnCount,
            sharePct: materialTotals[0].sharePct,
        }
        : null;

    return {
        kpis: {
            totalIn,
            totalOut,
            totalRtn,
            grandTotal,
            netFlow,
            inPct,
            outPct,
            rtnPct,
            activeMaterials: materialTotals.length,
            activeHours,
            activeHoursIn,
            activeHoursOut,
            activeHoursRtn,
            evaluatedHours,
            totalSlotSeconds: totalElapsedSecAll,
            totalHourSlots: hourlyTotals.length,
            avgTimeInSec,
            avgTimeOutSec,
            avgTimeRtnSec,
            avgTimeOverallSec,
            ratePerHourIn,
            ratePerHourOut,
            ratePerHourRtn,
            ratePerHourOverall,
            peakHourOverall,
            peakHourIn,
            peakHourOut,
            peakHourRtn,
            topMaterial,
        },
        hourlyTotals,
        materialTotals,
        flatRows,
        meta: {
            hourMode,
            groupMode,
            timeZone: safeTz,
            shift: normalizedShift || 'ALL',
        },
    };
}

/**
 * Query grouped (bucket, model_number) rows in PostgreSQL (using indexed range + DATE_TRUNC),
 * or fallback to JS bucketing on non-Postgres dialects.
 */
async function fetchGroupedHourlyRows(context) {
    const { whereClause, safeTz, hourMode, groupMode } = context;
    const dialect = db.sequelize.getDialect();

    if (dialect === 'postgres') {
        const opts = {
            attributes: ['id'],
            where: whereClause,
        };
        const fullSelect = db.sequelize.dialect.queryGenerator
            .selectQuery('kanban_transaction', opts, db.kanban_transaction)
            .replace(/;\s*$/, '');
        const fromWhereMatch = fullSelect.match(/\bFROM\b[\s\S]*$/i);
        const fromWhereSql = fromWhereMatch ? fromWhereMatch[0] : 'FROM "kanban_transaction"';

        const escapedTz = db.sequelize.escape(safeTz);
        const shiftMins = hourMode === 'shift' ? 15 : 0;
        const localExpr = `(kanban_transaction.event_at AT TIME ZONE ${escapedTz})`;
        const shiftedLocalExpr = shiftMins > 0
            ? `(${localExpr} - INTERVAL '${shiftMins} minutes')`
            : localExpr;
        const bucketStartExpr = shiftMins > 0
            ? `(DATE_TRUNC('hour', ${shiftedLocalExpr}) + INTERVAL '${shiftMins} minutes')`
            : `DATE_TRUNC('hour', ${shiftedLocalExpr})`;

        const bucketHourExpr = `EXTRACT(HOUR FROM ${bucketStartExpr})::int`;
        const bucketMinuteExpr = `EXTRACT(MINUTE FROM ${bucketStartExpr})::int`;
        const bucketKeySelect = groupMode === 'timeofday'
            ? `TO_CHAR(${bucketStartExpr}, 'HH24:MI')`
            : `TO_CHAR(${bucketStartExpr}, 'YYYY-MM-DD HH24:MI')`;
        const bucketDateSelect = groupMode === 'timeofday'
            ? `NULL::text`
            : `TO_CHAR(${bucketStartExpr}, 'YYYY-MM-DD')`;
        const groupByExpr = groupMode === 'timeofday'
            ? `${bucketKeySelect}, ${bucketHourExpr}, ${bucketMinuteExpr}`
            : bucketStartExpr;
        const activeDatesSelect = groupMode === 'timeofday'
            ? `,
                COALESCE(ARRAY_AGG(DISTINCT TO_CHAR(${bucketStartExpr}, 'YYYY-MM-DD')) FILTER (WHERE kanban_transaction.event_type = 'KANBAN-IN'), ARRAY[]::text[]) AS in_dates,
                COALESCE(ARRAY_AGG(DISTINCT TO_CHAR(${bucketStartExpr}, 'YYYY-MM-DD')) FILTER (WHERE kanban_transaction.event_type = 'KANBAN-OUT'), ARRAY[]::text[]) AS out_dates,
                COALESCE(ARRAY_AGG(DISTINCT TO_CHAR(${bucketStartExpr}, 'YYYY-MM-DD')) FILTER (WHERE kanban_transaction.event_type = 'KANBAN-RTN'), ARRAY[]::text[]) AS rtn_dates,
                COALESCE(ARRAY_AGG(DISTINCT TO_CHAR(${bucketStartExpr}, 'YYYY-MM-DD')), ARRAY[]::text[]) AS all_dates`
            : '';

        const sql = `
            SELECT
                ${bucketKeySelect} AS bucket_key,
                ${bucketDateSelect} AS bucket_date,
                ${bucketHourExpr} AS bucket_hour,
                ${bucketMinuteExpr} AS bucket_minute,
                kanban_transaction.model_number AS model_number,
                MAX(kanban_transaction.family_text) AS family_text,
                MAX(kanban_transaction.revision) AS revision,
                COUNT(*) FILTER (WHERE kanban_transaction.event_type = 'KANBAN-IN')::int AS in_count,
                COUNT(*) FILTER (WHERE kanban_transaction.event_type = 'KANBAN-OUT')::int AS out_count,
                COUNT(*) FILTER (WHERE kanban_transaction.event_type = 'KANBAN-RTN')::int AS rtn_count,
                COUNT(*)::int AS total_count,
                COUNT(DISTINCT kanban_transaction.hu_id)::int AS bin_count,
                COUNT(DISTINCT kanban_transaction.operator_id)::int AS operator_count${activeDatesSelect}
            ${fromWhereSql}
            GROUP BY ${groupByExpr}, kanban_transaction.model_number
            ORDER BY bucket_key ASC, total_count DESC, kanban_transaction.model_number ASC
        `;

        const [rows] = await db.sequelize.query(sql);
        return rows || [];
    }

    // Portable JS fallback for SQLite / MySQL / unit tests
    const rows = await db.kanban_transaction.findAll({
        where: whereClause,
        attributes: ['event_type', 'event_at', 'model_number', 'family_text', 'revision', 'hu_id', 'operator_id'],
        raw: true,
    });

    const grouped = new Map();
    for (const r of rows) {
        const dt = new Date(r.event_at);
        if (Number.isNaN(dt.getTime())) continue;
        const b = computeBucketInfoForDate(dt, { timeZone: safeTz, hourMode, groupMode });
        const timelineDate = b.bucketDate || computeBucketInfoForDate(dt, { timeZone: safeTz, hourMode, groupMode: 'timeline' }).bucketDate;
        const model = r.model_number || 'N/A';
        const gKey = `${b.bucketKey}::${model}`;
        if (!grouped.has(gKey)) {
            grouped.set(gKey, {
                bucket_key: b.bucketKey,
                bucket_date: b.bucketDate,
                bucket_hour: b.bucketHour,
                bucket_minute: b.bucketMinute,
                model_number: model,
                family_text: r.family_text || null,
                revision: r.revision || null,
                in_count: 0,
                out_count: 0,
                rtn_count: 0,
                total_count: 0,
                _bins: new Set(),
                _ops: new Set(),
                _inDates: new Set(),
                _outDates: new Set(),
                _rtnDates: new Set(),
                _allDates: new Set(),
            });
        }
        const entry = grouped.get(gKey);
        if (r.event_type === 'KANBAN-IN') {
            entry.in_count += 1;
            if (timelineDate) entry._inDates.add(timelineDate);
        } else if (r.event_type === 'KANBAN-OUT') {
            entry.out_count += 1;
            if (timelineDate) entry._outDates.add(timelineDate);
        } else if (r.event_type === 'KANBAN-RTN') {
            entry.rtn_count += 1;
            if (timelineDate) entry._rtnDates.add(timelineDate);
        }
        entry.total_count += 1;
        if (timelineDate) entry._allDates.add(timelineDate);
        if (!entry.family_text && r.family_text) entry.family_text = r.family_text;
        if (!entry.revision && r.revision) entry.revision = r.revision;
        if (r.hu_id) entry._bins.add(r.hu_id);
        if (r.operator_id) entry._ops.add(r.operator_id);
    }

    return Array.from(grouped.values()).map((e) => ({
        bucket_key: e.bucket_key,
        bucket_date: e.bucket_date,
        bucket_hour: e.bucket_hour,
        bucket_minute: e.bucket_minute,
        model_number: e.model_number,
        family_text: e.family_text,
        revision: e.revision,
        in_count: e.in_count,
        out_count: e.out_count,
        rtn_count: e.rtn_count,
        total_count: e.total_count,
        bin_count: e._bins.size,
        operator_count: e._ops.size,
        in_dates: Array.from(e._inDates),
        out_dates: Array.from(e._outDates),
        rtn_dates: Array.from(e._rtnDates),
        all_dates: Array.from(e._allDates),
    }));
}

/**
 * Build exact SQL predicate matching a specific bucketKey (for serial-level drilldown).
 */
function buildBucketKeyCondition(bucketKey, { timeZone = 'Asia/Kolkata', hourMode = 'clock', groupMode = 'timeline' } = {}) {
    if (!bucketKey || typeof bucketKey !== 'string') return null;
    const trimmed = bucketKey.trim();
    const dialect = db.sequelize.getDialect();
    const safeTz = sanitizeTimeZone(timeZone);
    const shiftMins = hourMode === 'shift' ? 15 : 0;

    if (groupMode === 'timeofday') {
        const m = trimmed.match(/^(\d{2}):(\d{2})$/);
        if (!m) return null;
        const targetHour = parseInt(m[1], 10);
        const targetMin = parseInt(m[2], 10);
        if (targetHour > 23 || targetMin > 59) return null;

        if (dialect === 'postgres') {
            const escapedTz = db.sequelize.escape(safeTz);
            const localExpr = `(kanban_transaction.event_at AT TIME ZONE ${escapedTz})`;
            const shiftedExpr = shiftMins > 0 ? `(${localExpr} - INTERVAL '${shiftMins} minutes')` : localExpr;
            return db.sequelize.literal(`EXTRACT(HOUR FROM ${shiftedExpr})::int = ${targetHour}`);
        }
        return null;
    }

    // Timeline mode: YYYY-MM-DD HH:MM -> exact 1-hour half-open interval [start, start + 1h)
    const m = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})\s+(\d{2}):(\d{2})$/);
    if (!m) return null;
    const y = parseInt(m[1], 10);
    const mo = parseInt(m[2], 10);
    const d = parseInt(m[3], 10);
    const hh = parseInt(m[4], 10);
    const mm = parseInt(m[5], 10);
    if (mo < 1 || mo > 12 || d < 1 || d > 31 || hh > 23 || mm > 59) return null;

    if (dialect === 'postgres') {
        const escapedTz = db.sequelize.escape(safeTz);
        const localStamp = `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}:00`;
        const escapedLocal = db.sequelize.escape(localStamp);
        const startExpr = `(${escapedLocal}::timestamp AT TIME ZONE ${escapedTz})`;
        const endExpr = `((${escapedLocal}::timestamp + INTERVAL '1 hour') AT TIME ZONE ${escapedTz})`;
        return db.sequelize.literal(
            `(kanban_transaction.event_at >= ${startExpr} AND kanban_transaction.event_at < ${endExpr})`
        );
    }

    // Local/UTC fallback for non-postgres
    const startDt = new Date(y, mo - 1, d, hh, mm, 0, 0);
    const endDt = new Date(startDt.getTime() + 60 * 60 * 1000);
    return {
        event_at: {
            [Op.gte]: startDt,
            [Op.lt]: endDt,
        },
    };
}

/**
 * GET /api/report/hourly/families
 * Returns distinct non-empty family_text values from kanban_transaction plus unassigned count.
 */
exports.getHourlyFamilies = asyncHandler(async (req, res) => {
    try {
        const dialect = db.sequelize.getDialect();
        if (dialect === 'postgres') {
            const [familyRows] = await db.sequelize.query(`
                SELECT MIN(TRIM(family_text)) AS family_text
                FROM "kanban_transaction"
                WHERE family_text IS NOT NULL AND TRIM(family_text) <> ''
                GROUP BY LOWER(TRIM(family_text))
                ORDER BY LOWER(TRIM(family_text)) ASC
            `);
            const [unassignedRows] = await db.sequelize.query(`
                SELECT COUNT(*)::int AS cnt
                FROM "kanban_transaction"
                WHERE family_text IS NULL OR TRIM(family_text) = ''
            `);
            const families = (familyRows || []).map((r) => r.family_text).filter(Boolean);
            const unassignedCount = Number(unassignedRows?.[0]?.cnt || 0);
            return res.status(200).json({ families, unassignedCount });
        }

        const rows = await db.kanban_transaction.findAll({
            attributes: ['family_text'],
            raw: true,
        });
        const familyMap = new Map();
        let unassignedCount = 0;
        for (const r of rows || []) {
            const trimmed = r.family_text ? String(r.family_text).trim() : '';
            if (!trimmed) {
                unassignedCount += 1;
            } else {
                const key = trimmed.toLowerCase();
                if (!familyMap.has(key)) familyMap.set(key, trimmed);
            }
        }
        const families = Array.from(familyMap.values()).sort((a, b) =>
            a.localeCompare(b, undefined, { sensitivity: 'base' })
        );
        return res.status(200).json({ families, unassignedCount });
    } catch (err) {
        console.error('getHourlyFamilies error:', err);
        return res.status(200).json({ families: [], unassignedCount: 0 });
    }
});

/**
 * POST /api/report/hourly/summary
 * Returns hourly overall totals, material-wise hourly breakdown, matrix data, and KPIs.
 */
exports.getHourlyKanbanSummary = asyncHandler(async (req, res) => {
    try {
        const backfillState = await awaitKanbanBackfillWithinBudget(2500).catch(() => ({ inProgress: false }));

        const context = buildHourlyWhereOptions(req.body || {});
        const groupedRows = await fetchGroupedHourlyRows(context);
        const payload = assembleHourlyReportPayload(groupedRows, context);
        if (backfillState?.inProgress) {
            payload.meta.backfillInProgress = true;
        }

        return res.status(200).json(payload);
    } catch (err) {
        console.error('getHourlyKanbanSummary error:', err);
        return res.status(500).json({ error: err.message || 'Failed to generate hourly kanban summary.' });
    }
});

/**
 * POST /api/report/hourly/drilldown
 * Returns paginated serial-level transactions for a clicked (hour, model, processType) cell.
 */
exports.getHourlyKanbanDrilldown = asyncHandler(async (req, res) => {
    try {
        await awaitKanbanBackfillWithinBudget(2500).catch(() => { });

        const body = req.body || {};
        const {
            bucketKey = null,
            exactModel = null,
            exactEventType = null,
            page = 1,
            size = 50,
            sortDirection = 'DESC',
        } = body;

        const pageNum = Math.max(1, parseInt(page, 10) || 1);
        const pageSize = Math.min(500, Math.max(1, parseInt(size, 10) || 50));
        const safeDir = String(sortDirection).toUpperCase() === 'ASC' ? 'ASC' : 'DESC';

        const context = buildHourlyWhereOptions(body);
        const { whereClause, safeTz, hourMode, groupMode } = context;

        if (exactModel && String(exactModel).trim() !== '') {
            whereClause.model_number = String(exactModel).trim();
        }
        const normalizedExactType = normalizeKanbanEventType(exactEventType);
        if (normalizedExactType) {
            whereClause.event_type = normalizedExactType;
        }

        const bucketCond = bucketKey
            ? buildBucketKeyCondition(bucketKey, { timeZone: safeTz, hourMode, groupMode })
            : null;

        if (bucketCond) {
            if (whereClause[Op.and]) {
                whereClause[Op.and].push(bucketCond);
            } else {
                whereClause[Op.and] = [bucketCond];
            }
        }

        const { count, rows } = await db.kanban_transaction.findAndCountAll({
            where: whereClause,
            order: [['event_at', safeDir], ['id', safeDir]],
            limit: pageSize,
            offset: (pageNum - 1) * pageSize,
            raw: true,
        });

        const totalPages = Math.max(1, Math.ceil(count / pageSize));
        return res.status(200).json({
            data: rows,
            totalItems: count,
            totalPages,
            page: Math.min(pageNum, totalPages),
            size: pageSize,
        });
    } catch (err) {
        console.error('getHourlyKanbanDrilldown error:', err);
        return res.status(500).json({ error: err.message || 'Failed to fetch hourly serial drilldown.' });
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// Scalable Cursor-Streamed Raw Serial Transaction Export (10L+ records)
// ─────────────────────────────────────────────────────────────────────────────
const HOURLY_EXPORT_FETCH_BATCH = 5000;
const HOURLY_XLSX_MAX_ROWS = 1000000;
const HOURLY_EXPORT_SESSION_TTL_MS = 5 * 60 * 1000;
const hourlyExportSessions = new Map();

function cleanupHourlyExportSessions() {
    const nowMs = Date.now();
    for (const [id, entry] of hourlyExportSessions.entries()) {
        if (entry.expiresAt <= nowMs) {
            hourlyExportSessions.delete(id);
        }
    }
    while (hourlyExportSessions.size > 150) {
        const oldestKey = hourlyExportSessions.keys().next().value;
        if (!oldestKey) break;
        hourlyExportSessions.delete(oldestKey);
    }
}

function formatIsoToIndianDateTime(val, timeZone) {
    if (!val) return 'N/A';
    const dt = val instanceof Date ? val : new Date(val);
    if (Number.isNaN(dt.getTime())) return 'N/A';
    const safeTz = sanitizeTimeZone(timeZone);
    try {
        const fmt = new Intl.DateTimeFormat('en-GB', {
            timeZone: safeTz,
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
            hourCycle: 'h23',
        });
        const parts = {};
        for (const p of fmt.formatToParts(dt)) parts[p.type] = p.value;
        return `${parts.day}-${parts.month}-${parts.year} ${parts.hour}:${parts.minute}:${parts.second}`;
    } catch {
        return dt.toISOString();
    }
}

async function streamHourlyTransactionRows(context, isClientConnected, onBatch) {
    const { whereClause, safeTz, hourMode, groupMode } = context;
    const bucketKey = context.bucketKey || null;
    const bucketCond = bucketKey
        ? buildBucketKeyCondition(bucketKey, { timeZone: safeTz, hourMode, groupMode })
        : null;

    if (bucketCond) {
        if (whereClause[Op.and]) {
            whereClause[Op.and].push(bucketCond);
        } else {
            whereClause[Op.and] = [bucketCond];
        }
    }

    const queryOpts = {
        attributes: [
            'id',
            'event_type',
            'event_at',
            'serial_number',
            'model_number',
            'revision',
            'batch_id',
            'family_text',
            'hu_id',
            'compartment_number',
            'operator_id',
            'source_flow',
        ],
        where: whereClause,
        order: [['event_at', 'ASC'], ['id', 'ASC']],
    };

    const dialect = db.sequelize.getDialect();
    if (dialect === 'postgres') {
        const selectSql = db.sequelize.dialect.queryGenerator
            .selectQuery('kanban_transaction', queryOpts, db.kanban_transaction)
            .replace(/;\s*$/, '');

        await db.sequelize.transaction(async (transaction) => {
            await db.sequelize.query('SET LOCAL TRANSACTION READ ONLY', { transaction });
            await db.sequelize.query(`DECLARE hourly_tx_export_cursor NO SCROLL CURSOR FOR ${selectSql}`, { transaction });
            try {
                while (isClientConnected()) {
                    const [rows] = await db.sequelize.query(
                        `FETCH ${HOURLY_EXPORT_FETCH_BATCH} FROM hourly_tx_export_cursor`,
                        { transaction }
                    );
                    if (!rows || rows.length === 0) break;
                    await onBatch(rows);
                    if (rows.length < HOURLY_EXPORT_FETCH_BATCH) break;
                }
            } finally {
                await db.sequelize.query('CLOSE hourly_tx_export_cursor', { transaction }).catch(() => { });
            }
        });
        return;
    }

    let offset = 0;
    while (isClientConnected()) {
        const rows = await db.kanban_transaction.findAll({
            ...queryOpts,
            raw: true,
            limit: HOURLY_EXPORT_FETCH_BATCH,
            offset,
        });
        if (!rows || rows.length === 0) break;
        await onBatch(rows);
        offset += rows.length;
        if (rows.length < HOURLY_EXPORT_FETCH_BATCH) break;
    }
}

async function executeHourlyTxStream(req, res, body = {}, format = 'csv') {
    await awaitKanbanBackfillWithinBudget(2500).catch(() => { });
    const context = buildHourlyWhereOptions(body);
    context.bucketKey = body?.bucketKey || null;
    if (body?.exactModel && String(body.exactModel).trim()) {
        context.whereClause.model_number = String(body.exactModel).trim();
    }
    const exactType = normalizeKanbanEventType(body?.exactEventType);
    if (exactType) {
        context.whereClause.event_type = exactType;
    }

    const normalizedFormat = format === 'xlsx' ? 'xlsx' : 'csv';
    const now = new Date();
    const stamp = `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}_${pad2(now.getHours())}${pad2(now.getMinutes())}`;
    const filename = normalizedFormat === 'xlsx'
        ? `JBL_Kardex_Hourly_Transactions_${stamp}.xlsx`
        : `JBL_Kardex_Hourly_Transactions_${stamp}.csv`;

    if (typeof req.setTimeout === 'function') req.setTimeout(0);
    if (typeof res.setTimeout === 'function') res.setTimeout(0);

    let isClientConnected = true;
    res.on('close', () => { if (!res.writableFinished) isClientConnected = false; });
    res.on('error', () => { isClientConnected = false; });

    const columns = [
        { header: '#', key: 'row_num', width: 8 },
        { header: 'EVENT TIME', key: 'event_time', width: 21 },
        { header: 'HOUR SLOT', key: 'hour_slot', width: 16 },
        { header: 'PROCESS', key: 'process', width: 14 },
        { header: 'MATERIAL', key: 'material', width: 20 },
        { header: 'SERIAL NUMBER', key: 'serial', width: 22 },
        { header: 'FAMILY', key: 'family', width: 16 },
        { header: 'REVISION', key: 'revision', width: 11 },
        { header: 'BATCH ID', key: 'batch_id', width: 14 },
        { header: 'HU BIN', key: 'hu_id', width: 13 },
        { header: 'COMPT', key: 'compt', width: 8 },
        { header: 'OPERATOR', key: 'operator', width: 15 },
        { header: 'FLOW SOURCE', key: 'source_flow', width: 15 },
    ];

    const mapRow = (r, rowNum) => {
        const dt = r.event_at ? new Date(r.event_at) : null;
        const bucket = dt && !Number.isNaN(dt.getTime())
            ? computeBucketInfoForDate(dt, { timeZone: context.safeTz, hourMode: context.hourMode, groupMode: 'timeline' })
            : null;
        return [
            rowNum,
            formatIsoToIndianDateTime(r.event_at, context.safeTz),
            bucket ? bucket.slotLabel : 'N/A',
            r.event_type || 'N/A',
            r.model_number || 'N/A',
            r.serial_number || 'N/A',
            r.family_text || 'N/A',
            r.revision || 'N/A',
            r.batch_id || 'N/A',
            r.hu_id || 'N/A',
            r.compartment_number != null ? r.compartment_number : 'N/A',
            r.operator_id || 'SYSTEM',
            r.source_flow || 'LIVE',
        ];
    };

    if (normalizedFormat === 'xlsx') {
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        res.setHeader('File-Name', encodeURIComponent(filename));
        res.setHeader('X-No-Compression', '1');
        res.setHeader('Cache-Control', 'no-store');
        res.flushHeaders();

        const workbook = new ExcelJS.stream.xlsx.WorkbookWriter({
            stream: res,
            useSharedStrings: false,
            useStyles: false,
        });
        const createSheet = (idx) => {
            const ws = workbook.addWorksheet(`Transactions_${idx}`, { views: [{ state: 'frozen', ySplit: 1 }] });
            ws.columns = columns;
            return ws;
        };

        let sheetIdx = 1;
        let sheetRows = 0;
        let rowNum = 1;
        let sheet = createSheet(sheetIdx);

        await streamHourlyTransactionRows(context, () => isClientConnected, async (rows) => {
            for (const r of rows) {
                if (!isClientConnected) return;
                if (sheetRows >= HOURLY_XLSX_MAX_ROWS) {
                    await sheet.commit();
                    sheetIdx += 1;
                    sheetRows = 0;
                    sheet = createSheet(sheetIdx);
                }
                sheet.addRow(mapRow(r, rowNum++)).commit();
                sheetRows += 1;
            }
            if (isClientConnected && res.writableNeedDrain) {
                await Promise.race([once(res, 'drain'), once(res, 'close')]);
            }
        });

        if (isClientConnected) {
            await sheet.commit();
            await workbook.commit();
        } else if (!res.writableEnded) {
            res.end();
        }
        return;
    }

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('File-Name', encodeURIComponent(filename));
    res.setHeader('Cache-Control', 'no-store');
    res.flushHeaders();
    res.write('\uFEFF');
    res.write(columns.map((c) => `"${c.header}"`).join(',') + '\r\n');

    const csvEscape = (v) => {
        if (v === null || v === undefined) return '""';
        const s = String(v);
        return s.includes('"') || s.includes(',') || s.includes('\n') || s.includes('\r')
            ? `"${s.replace(/"/g, '""')}"`
            : `"${s}"`;
    };

    let rowNum = 1;
    await streamHourlyTransactionRows(context, () => isClientConnected, async (rows) => {
        let buf = '';
        for (const r of rows) {
            if (!isClientConnected) return;
            buf += mapRow(r, rowNum++).map(csvEscape).join(',') + '\r\n';
        }
        if (buf && isClientConnected) {
            const ok = res.write(buf);
            if (typeof res.flush === 'function') res.flush();
            if (!ok && isClientConnected) {
                await Promise.race([once(res, 'drain'), once(res, 'close')]);
            }
        }
    });

    if (!res.writableEnded) res.end();
}

exports.createHourlyExportSession = asyncHandler(async (req, res) => {
    cleanupHourlyExportSessions();
    const body = req.body || {};
    const format = body.format === 'xlsx' ? 'xlsx' : 'csv';
    const downloadId = crypto.randomBytes(24).toString('hex');
    const userId = req.user?.id || 'ANON';
    const now = new Date();
    const stamp = `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}_${pad2(now.getHours())}${pad2(now.getMinutes())}`;
    const fileName = format === 'xlsx'
        ? `JBL_Kardex_Hourly_Transactions_${stamp}.xlsx`
        : `JBL_Kardex_Hourly_Transactions_${stamp}.csv`;

    hourlyExportSessions.set(downloadId, {
        filters: body,
        format,
        userId,
        expiresAt: Date.now() + HOURLY_EXPORT_SESSION_TTL_MS,
    });

    return res.status(200).json({ downloadId, format, fileName });
});

exports.downloadHourlyExportSession = asyncHandler(async (req, res) => {
    try {
        cleanupHourlyExportSessions();
        const { downloadId } = req.params;
        const session = hourlyExportSessions.get(downloadId);
        const userId = req.user?.id || 'ANON';
        if (!session || session.expiresAt <= Date.now()) {
            hourlyExportSessions.delete(downloadId);
            return res.status(404).json({ error: 'Hourly export session expired or not found.' });
        }
        if (session.userId !== userId) {
            return res.status(403).json({ error: 'Not authorized to download this export.' });
        }
        hourlyExportSessions.delete(downloadId);
        await executeHourlyTxStream(req, res, session.filters, session.format);
    } catch (err) {
        console.error('downloadHourlyExportSession error:', err);
        if (!res.headersSent) {
            return res.status(500).json({ error: err.message || 'Hourly export download failed.' });
        }
        if (!res.writableEnded) res.end();
    }
});

exports.streamHourlyExport = asyncHandler(async (req, res) => {
    const format = req.body?.format === 'xlsx' ? 'xlsx' : 'csv';
    await executeHourlyTxStream(req, res, req.body || {}, format);
});

exports._internals = {
    SHIFT_WINDOWS,
    normalizeHourMode,
    normalizeGroupMode,
    resolveSlotShiftLabel,
    doesSlotMatchShiftFilter,
    formatHourRangeLabel,
    calcAvgTimeSec,
    getShiftClippedSecondsForClockHour,
    resolveTimelineSlotWindow,
    computeBucketInfoForDate,
    buildExpectedHourScaffold,
    buildHourlyWhereOptions,
    assembleHourlyReportPayload,
    buildBucketKeyCondition,
    fetchGroupedHourlyRows,
};
