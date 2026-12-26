/**
 * SQL Security Utilities
 * Protects against SQL injection in dynamic sorting / ordering clauses.
 */

/**
 * Safely normalizes and validates sort parameters for Sequelize order clauses.
 * Prevents raw SQL injection into order clauses.
 * 
 * @param {Array<string>|string} sort - Sort query parameter, e.g. ['id', 'DESC']
 * @param {Array<string>} [allowedColumns] - Optional whitelist of allowed column names
 * @param {string} [defaultCol='id'] - Fallback column name
 * @param {string} [defaultDir='DESC'] - Fallback sort direction
 * @returns {Array<[string, string]>} Safe order clause for Sequelize
 */
function safeOrder(sort, allowedColumns = [], defaultCol = 'id', defaultDir = 'DESC') {
    let col = defaultCol;
    let dir = defaultDir;

    if (Array.isArray(sort) && sort.length > 0) {
        const rawCol = String(sort[0] || '').trim();
        const rawDir = String(sort[1] || '').trim().toUpperCase();

        if (allowedColumns.length > 0) {
            if (allowedColumns.includes(rawCol)) {
                col = rawCol;
            }
        } else if (/^[a-zA-Z0-9_]+$/.test(rawCol)) {
            // Only allow strict alphanumeric and underscores if no whitelist given
            col = rawCol;
        }

        if (rawDir === 'ASC' || rawDir === 'DESC') {
            dir = rawDir;
        }
    } else if (typeof sort === 'string') {
        const rawCol = sort.trim();
        if (allowedColumns.length > 0) {
            if (allowedColumns.includes(rawCol)) {
                col = rawCol;
            }
        } else if (/^[a-zA-Z0-9_]+$/.test(rawCol)) {
            col = rawCol;
        }
    }

    return [[col, dir]];
}

const path = require('path');

/**
 * Builds a case-insensitive exact-match WHERE clause for `columnName = value`
 * that uses `UPPER(TRIM(column))` on PostgreSQL so functional B-tree indexes
 * (such as `idx_put_serial_upper_trim` and `idx_comp_serial_upper_trim`) are hit
 * instead of `ILIKE` sequential scans.
 *
 * @param {object} sequelize - Sequelize instance
 * @param {string} columnName - Column name (optionally table-qualified)
 * @param {string} value - Raw lookup value
 * @returns {object} Sequelize where condition
 */
function exactCaseInsensitiveWhere(sequelize, columnName, value) {
    const clean = String(value ?? '').trim();
    if (!clean) {
        return { [columnName]: '' };
    }
    const dialect = typeof sequelize?.getDialect === 'function' ? sequelize.getDialect() : 'postgres';
    if (dialect === 'postgres') {
        return sequelize.where(
            sequelize.fn('UPPER', sequelize.fn('TRIM', sequelize.col(columnName))),
            clean.toUpperCase()
        );
    }
    const { Op } = require('sequelize');
    const likeOp = Op.iLike || Op.like;
    return { [columnName]: { [likeOp]: clean } };
}

/**
 * Returns a monthly archive folder under `baseDir` (e.g. `uploads/files/pick/2026-12`)
 * so high-volume Kardex text files do not accumulate millions of entries in a single NTFS directory.
 *
 * @param {string} baseDir - Base upload directory
 * @param {Date} [date=new Date()] - Timestamp used to derive YYYY-MM subfolder
 * @returns {string} Path including YYYY-MM subfolder
 */
function getMonthlyUploadDir(baseDir, date = new Date()) {
    const dt = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
    const yyyy = dt.getFullYear();
    const mm = String(dt.getMonth() + 1).padStart(2, '0');
    return path.join(baseDir, `${yyyy}-${mm}`);
}

module.exports = {
    safeOrder,
    exactCaseInsensitiveWhere,
    getMonthlyUploadDir,
};
