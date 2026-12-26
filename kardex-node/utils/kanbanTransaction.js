'use strict';

const db = require('../models');

const VALID_EVENT_TYPES = new Set(['KANBAN-IN', 'KANBAN-OUT', 'KANBAN-RTN']);
const BACKFILL_SETTING_KEY = 'KANBAN_TX_BACKFILLED_V1';

let backfillInFlight = null;
let backfillVerifiedThisProcess = false;

/**
 * Normalize process step variants (e.g. KANBAN_IN, kanban-in) into canonical KANBAN-IN / KANBAN-OUT / KANBAN-RTN.
 */
function normalizeKanbanEventType(raw) {
    if (!raw) return null;
    const normalized = String(raw).trim().toUpperCase().replace(/_/g, '-');
    if (VALID_EVENT_TYPES.has(normalized)) return normalized;
    if (normalized.includes('KANBAN-RTN')) return 'KANBAN-RTN';
    if (normalized.includes('KANBAN-OUT')) return 'KANBAN-OUT';
    if (normalized.includes('KANBAN-IN')) return 'KANBAN-IN';
    return null;
}

function cleanOptionalText(val, maxLen = 255) {
    if (val === null || val === undefined) return null;
    const str = String(val).trim();
    if (!str) return null;
    return str.length > maxLen ? str.slice(0, maxLen) : str;
}

function parseValidDate(val) {
    if (!val) return new Date();
    const dt = val instanceof Date ? val : new Date(val);
    return Number.isNaN(dt.getTime()) ? new Date() : dt;
}

function buildTransactionRow(payload = {}) {
    const event_type = normalizeKanbanEventType(payload.event_type || payload.process_status);
    const serial_number = cleanOptionalText(payload.serial_number);
    if (!event_type || !serial_number) return null;

    const model_number = cleanOptionalText(payload.model_number) || 'N/A';
    const operator_id = cleanOptionalText(payload.operator_id || payload.scanned_by) || 'SYSTEM';
    const parsedComp = payload.compartment_number != null && payload.compartment_number !== ''
        ? parseInt(payload.compartment_number, 10)
        : null;

    return {
        event_type,
        event_at: parseValidDate(payload.event_at),
        serial_number,
        model_number,
        revision: cleanOptionalText(payload.revision),
        batch_id: cleanOptionalText(payload.batch_id),
        family_text: cleanOptionalText(payload.family_text),
        hu_id: cleanOptionalText(payload.hu_id),
        compartment_number: Number.isInteger(parsedComp) ? parsedComp : null,
        operator_id,
        put_id: Number.isInteger(Number(payload.put_id)) && Number(payload.put_id) > 0 ? Number(payload.put_id) : null,
        pick_id: Number.isInteger(Number(payload.pick_id)) && Number(payload.pick_id) > 0 ? Number(payload.pick_id) : null,
        source_flow: cleanOptionalText(payload.source_flow, 50),
        legacy_key: cleanOptionalText(payload.legacy_key, 120),
    };
}

/**
 * Record a single immutable Kanban movement event.
 * Never throws when called outside an explicit Sequelize transaction unless throwOnError is true.
 */
async function recordKanbanTransaction(payload, { transaction = undefined, throwOnError = false } = {}) {
    if (!db.kanban_transaction) return null;
    const row = buildTransactionRow(payload);
    if (!row) return null;

    try {
        return await db.kanban_transaction.create(row, transaction ? { transaction } : undefined);
    } catch (err) {
        if (throwOnError) throw err;
        console.warn('[KanbanTx] Failed to record transaction:', err.message);
        return null;
    }
}

/**
 * Record a batch of immutable Kanban movement events (e.g. multi-unit Picks).
 */
async function recordKanbanTransactionsBulk(payloads, { transaction = undefined, throwOnError = false } = {}) {
    if (!db.kanban_transaction || !Array.isArray(payloads) || payloads.length === 0) return [];
    const rows = payloads.map(buildTransactionRow).filter(Boolean);
    if (rows.length === 0) return [];

    try {
        return await db.kanban_transaction.bulkCreate(rows, transaction ? { transaction } : undefined);
    } catch (err) {
        if (throwOnError) throw err;
        console.warn('[KanbanTx] Failed to bulk record transactions:', err.message);
        return [];
    }
}

/**
 * Fast single-pass PostgreSQL SQL for backfilling historical KANBAN-IN / KANBAN-RTN events.
 * Uses window functions (`LAG`) and pre-filtered `"log"` CTEs so PostgreSQL executes hash/sort passes
 * instead of per-row correlated OR subqueries across `"put"` and `"log"`.
 */
function buildPostgresInboundBackfillSql() {
    return `
        WITH put_serial_prev AS (
            SELECT
                id,
                LAG(id) OVER (
                    PARTITION BY UPPER(TRIM(serial_number))
                    ORDER BY id ASC
                ) AS prev_put_id
            FROM "put"
        ),
        rtn_log_hits AS (
            SELECT put_id, entity_number
            FROM "log"
            WHERE log_type = 'PUT_PROCESS'
              AND message ILIKE '%KANBAN-RTN%'
        ),
        rtn_log_put_ids AS (
            SELECT DISTINCT put_id
            FROM rtn_log_hits
            WHERE put_id IS NOT NULL
        ),
        rtn_log_entities AS (
            SELECT DISTINCT entity_number
            FROM rtn_log_hits
            WHERE entity_number IS NOT NULL
        )
        INSERT INTO "kanban_transaction" (
            "event_type", "event_at", "serial_number", "model_number",
            "revision", "batch_id", "family_text", "hu_id", "compartment_number",
            "operator_id", "put_id", "pick_id", "source_flow", "legacy_key"
        )
        SELECT
            CASE
                WHEN UPPER(REPLACE(COALESCE(p.process_status::text, ''), '_', '-')) = 'KANBAN-RTN' THEN 'KANBAN-RTN'
                WHEN UPPER(REPLACE(COALESCE(p.process_status::text, ''), '_', '-')) = 'KANBAN-IN' THEN 'KANBAN-IN'
                WHEN p.serial_number IS NOT NULL AND psp.prev_put_id IS NOT NULL THEN 'KANBAN-RTN'
                WHEN rlp.put_id IS NOT NULL OR rle.entity_number IS NOT NULL THEN 'KANBAN-RTN'
                ELSE 'KANBAN-IN'
            END AS event_type,
            COALESCE(p.scanned_at, NOW()) AS event_at,
            p.serial_number,
            COALESCE(NULLIF(TRIM(p.model_number), ''), 'N/A') AS model_number,
            p.revision,
            p.batch_id,
            p.family_text,
            hu.hu_id,
            comp.compartment_number,
            COALESCE(NULLIF(TRIM(p.scanned_by), ''), 'SYSTEM') AS operator_id,
            p.id AS put_id,
            NULL::integer AS pick_id,
            'BACKFILL_IN' AS source_flow,
            'PUT:' || p.id || ':IN' AS legacy_key
        FROM "put" p
        LEFT JOIN put_serial_prev psp ON psp.id = p.id
        LEFT JOIN rtn_log_put_ids rlp ON rlp.put_id = p.id
        LEFT JOIN rtn_log_entities rle ON rle.entity_number = p.serial_number
        LEFT JOIN "handling_unit" hu ON hu.id = p.handling_unit_id
        LEFT JOIN "compartment" comp ON comp.id = p.compartment_id
        WHERE p.scanned_at IS NOT NULL
          AND (
            p.process_status IS NULL
            OR UPPER(REPLACE(COALESCE(p.process_status::text, ''), '_', '-')) IN ('KANBAN-IN', 'KANBAN-RTN', 'KANBAN-OUT')
          )
          AND NOT EXISTS (
            SELECT 1 FROM "kanban_transaction" kt
            WHERE kt.legacy_key = 'PUT:' || p.id || ':IN'
          )
        ON CONFLICT ("legacy_key") DO NOTHING;
    `;
}

/**
 * Fast PostgreSQL SQL for backfilling historical KANBAN-OUT events.
 * Uses short-circuit `CASE` and split indexed `"user"` joins to avoid OR-join scans.
 */
function buildPostgresOutboundBackfillSql() {
    return `
        INSERT INTO "kanban_transaction" (
            "event_type", "event_at", "serial_number", "model_number",
            "revision", "batch_id", "family_text", "hu_id", "compartment_number",
            "operator_id", "put_id", "pick_id", "source_flow", "legacy_key"
        )
        SELECT
            'KANBAN-OUT' AS event_type,
            CASE
                WHEN pk.scanned_at IS NOT NULL THEN pk.scanned_at
                WHEN f.created_date_time IS NOT NULL THEN f.created_date_time
                ELSE COALESCE(
                    (
                        SELECT l.log_date_time
                        FROM "log" l
                        WHERE l.log_type = 'PICK_PROCESS'
                          AND l.status = 'SUCCESS'
                          AND l.entity_number = p.serial_number
                          AND l.log_date_time >= p.scanned_at
                        ORDER BY l.log_date_time ASC
                        LIMIT 1
                    ),
                    p.scanned_at,
                    NOW()
                )
            END AS event_at,
            p.serial_number,
            COALESCE(NULLIF(TRIM(p.model_number), ''), 'N/A') AS model_number,
            p.revision,
            p.batch_id,
            p.family_text,
            hu.hu_id,
            NULL::integer AS compartment_number,
            COALESCE(u_uid.user_id, u_pk.user_id, NULLIF(TRIM(pk.entered_by), ''), NULLIF(TRIM(p.scanned_by), ''), 'SYSTEM') AS operator_id,
            p.id AS put_id,
            pk.id AS pick_id,
            'BACKFILL_OUT' AS source_flow,
            'PUT:' || p.id || ':OUT' AS legacy_key
        FROM "put" p
        LEFT JOIN "pick" pk ON pk.id = p.pick_id
        LEFT JOIN "user" u_uid ON u_uid.user_id = pk.entered_by
        LEFT JOIN "user" u_pk ON u_uid.id IS NULL AND pk.entered_by ~ '^[0-9]{1,9}$' AND u_pk.id = pk.entered_by::integer
        LEFT JOIN "files" f ON f.id = p.text_file_id
        LEFT JOIN "handling_unit" hu ON hu.id = p.handling_unit_id
        WHERE (
              p.pick_status = 'PICKED'
           OR p.pick_id IS NOT NULL
           OR UPPER(REPLACE(COALESCE(p.process_status::text, ''), '_', '-')) = 'KANBAN-OUT'
        )
          AND NOT EXISTS (
            SELECT 1 FROM "kanban_transaction" kt
            WHERE kt.legacy_key = 'PUT:' || p.id || ':OUT'
          )
        ON CONFLICT ("legacy_key") DO NOTHING;
    `;
}

/**
 * Idempotently backfill historical KANBAN-IN, KANBAN-RTN, and KANBAN-OUT events
 * from existing put, pick, files, and log tables using unique legacy_key protection.
 */
async function backfillKanbanTransactions() {
    if (!db.kanban_transaction || !db.put) {
        return { insertedInbound: 0, insertedOutbound: 0 };
    }

    const dialect = db.sequelize.getDialect();

    if (dialect === 'postgres') {
        const inboundSql = buildPostgresInboundBackfillSql();
        const outboundSql = buildPostgresOutboundBackfillSql();

        const [, inboundMeta] = await db.sequelize.query(inboundSql);
        const [, outboundMeta] = await db.sequelize.query(outboundSql);

        return {
            insertedInbound: inboundMeta?.rowCount ?? 0,
            insertedOutbound: outboundMeta?.rowCount ?? 0,
        };
    }

    // Portable JS fallback for SQLite/MySQL (used in tests or non-Postgres environments)
    const puts = await db.put.findAll({
        include: [
            { model: db.handling_unit, attributes: ['hu_id'], required: false },
            { model: db.compartment, attributes: ['compartment_number'], required: false },
            { model: db.pick, attributes: ['id', 'scanned_at', 'entered_by'], required: false },
            { model: db.files, as: 'put_text_file', attributes: ['created_date_time'], required: false },
        ],
        order: [['id', 'ASC']],
    });

    const seenSerials = new Set();
    const toInsert = [];

    for (const p of puts) {
        const snKey = String(p.serial_number || '').trim().toUpperCase();
        const rawStatus = normalizeKanbanEventType(p.process_status);
        const isFirstSeen = !seenSerials.has(snKey);
        if (snKey) seenSerials.add(snKey);

        let inboundType = 'KANBAN-IN';
        if (rawStatus === 'KANBAN-RTN') inboundType = 'KANBAN-RTN';
        else if (rawStatus === 'KANBAN-IN') inboundType = 'KANBAN-IN';
        else if (!isFirstSeen) inboundType = 'KANBAN-RTN';

        if (p.scanned_at) {
            const row = buildTransactionRow({
                event_type: inboundType,
                event_at: p.scanned_at,
                serial_number: p.serial_number,
                model_number: p.model_number,
                revision: p.revision,
                batch_id: p.batch_id,
                family_text: p.family_text,
                hu_id: p.handling_unit?.hu_id || null,
                compartment_number: p.compartment?.compartment_number ?? null,
                operator_id: p.scanned_by || 'SYSTEM',
                put_id: p.id,
                pick_id: null,
                source_flow: 'BACKFILL_IN',
                legacy_key: `PUT:${p.id}:IN`,
            });
            if (row) toInsert.push(row);
        }

        const isPicked = p.pick_status === 'PICKED' || Boolean(p.pick_id) || rawStatus === 'KANBAN-OUT';
        if (isPicked) {
            const outAt = p.pick?.scanned_at || p.put_text_file?.created_date_time || p.scanned_at || new Date();
            const row = buildTransactionRow({
                event_type: 'KANBAN-OUT',
                event_at: outAt,
                serial_number: p.serial_number,
                model_number: p.model_number,
                revision: p.revision,
                batch_id: p.batch_id,
                family_text: p.family_text,
                hu_id: p.handling_unit?.hu_id || null,
                compartment_number: null,
                operator_id: p.pick?.entered_by || p.scanned_by || 'SYSTEM',
                put_id: p.id,
                pick_id: p.pick_id || null,
                source_flow: 'BACKFILL_OUT',
                legacy_key: `PUT:${p.id}:OUT`,
            });
            if (row) toInsert.push(row);
        }
    }

    let inserted = 0;
    if (toInsert.length > 0) {
        const res = await db.kanban_transaction.bulkCreate(toInsert, { ignoreDuplicates: true });
        inserted = Array.isArray(res) ? res.length : 0;
    }

    return { insertedInbound: inserted, insertedOutbound: 0 };
}

/**
 * Ensures backfill runs once when migrating or if kanban_transaction is empty while put has data.
 */
async function ensureKanbanTransactionsBackfilled({ force = false } = {}) {
    if (backfillInFlight) return backfillInFlight;
    if (backfillVerifiedThisProcess && !force) return null;
    if (force) backfillVerifiedThisProcess = false;

    backfillInFlight = (async () => {
        try {
            if (!db.kanban_transaction || !db.put) return null;

            const [txCount, putCount, setting] = await Promise.all([
                db.kanban_transaction.count().catch(() => 0),
                db.put.count().catch(() => 0),
                db.app_setting
                    ? db.app_setting.findOne({ where: { key: BACKFILL_SETTING_KEY } }).catch(() => null)
                    : Promise.resolve(null),
            ]);

            const needsBackfill = force || (!setting && putCount > 0) || (txCount === 0 && putCount > 0);
            if (!needsBackfill) {
                backfillVerifiedThisProcess = true;
                return { skipped: true, txCount };
            }

            const result = await backfillKanbanTransactions();

            if (db.app_setting) {
                const summaryVal = JSON.stringify({
                    completedAt: new Date().toISOString(),
                    ...result,
                });
                if (setting) {
                    await setting.update({ value: summaryVal, updated_by: 'SYSTEM_BACKFILL' }).catch(() => {});
                } else {
                    await db.app_setting.create({
                        key: BACKFILL_SETTING_KEY,
                        value: summaryVal,
                        updated_by: 'SYSTEM_BACKFILL',
                    }).catch(() => {});
                }
            }

            backfillVerifiedThisProcess = true;
            return result;
        } finally {
            backfillInFlight = null;
        }
    })();

    return backfillInFlight;
}

/**
 * Bounded wait for historical backfill so Hourly Report endpoints return fast
 * even if a massive first-time backfill is still executing in the background.
 */
async function awaitKanbanBackfillWithinBudget(maxWaitMs = 2500, { force = false } = {}) {
    if (!backfillInFlight && backfillVerifiedThisProcess && !force) {
        return { completed: true, inProgress: false, timedOut: false };
    }

    const backfillPromise = ensureKanbanTransactionsBackfilled({ force });
    if (!maxWaitMs || maxWaitMs <= 0) {
        const result = await backfillPromise;
        return { completed: true, inProgress: false, timedOut: false, result };
    }

    let timer = null;
    let settled = false;
    const tracked = Promise.resolve(backfillPromise)
        .then((result) => {
            settled = true;
            return { completed: true, inProgress: false, timedOut: false, result };
        })
        .catch(() => {
            settled = true;
            return { completed: false, inProgress: false, timedOut: false, result: null };
        });

    try {
        const timeoutPromise = new Promise((resolve) => {
            timer = setTimeout(() => {
                resolve({ completed: false, inProgress: !settled, timedOut: !settled, result: null });
            }, maxWaitMs);
        });
        return await Promise.race([tracked, timeoutPromise]);
    } finally {
        if (timer) clearTimeout(timer);
    }
}

module.exports = {
    VALID_EVENT_TYPES,
    BACKFILL_SETTING_KEY,
    normalizeKanbanEventType,
    buildTransactionRow,
    recordKanbanTransaction,
    recordKanbanTransactionsBulk,
    backfillKanbanTransactions,
    ensureKanbanTransactionsBackfilled,
    awaitKanbanBackfillWithinBudget,
    _internals: {
        buildPostgresInboundBackfillSql,
        buildPostgresOutboundBackfillSql,
    },
};
