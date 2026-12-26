'use strict';

/**
 * Parse a filter date into local start-of-day (00:00:00.000) or end-of-day (23:59:59.999).
 * Returns null if the input is empty, unparseable, or produces an Invalid Date so Postgres
 * never receives `"Invalid date"`.
 */
function parseDayBoundaryDate(rawDate, isEnd = false) {
    if (!rawDate) return null;
    const d = rawDate instanceof Date ? new Date(rawDate.getTime()) : new Date(rawDate);
    if (Number.isNaN(d.getTime())) return null;
    const year = d.getFullYear();
    if (year < 1900 || year > 2100) return null;
    if (isEnd) {
        d.setHours(23, 59, 59, 999);
    } else {
        d.setHours(0, 0, 0, 0);
    }
    return Number.isNaN(d.getTime()) ? null : d;
}

module.exports = {
    parseDayBoundaryDate,
};
