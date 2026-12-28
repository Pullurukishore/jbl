'use strict';

/**
 * Safe, non-blocking PostgreSQL log archival utility.
 *
 * Moves rows older than `--months` (default 12) from `"log"` into `"log_archive"`
 * in small atomic batches using `FOR UPDATE SKIP LOCKED`, so live Put/Pick traffic
 * is never blocked and no rows are ever lost.
 *
 * Usage:
 *   node scripts/archive-logs.js --dry-run
 *   node scripts/archive-logs.js --months=12 --batch=10000
 *   node scripts/archive-logs.js --months=6 --batch=5000 --max-batches=20
 *
 * Does NOT alter `"log"` schema or any active API endpoints.
 */

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', 'config', 'config.env') });

const db = require('../models');

const DEFAULT_MONTHS = Math.max(1, parseInt(process.env.LOG_ARCHIVE_MONTHS, 10) || 6);
const DEFAULT_BATCH_SIZE = 10000;
const MIN_BATCH_SIZE = 500;
const MAX_BATCH_SIZE = 50000;
const DEFAULT_PAUSE_MS = 100;

function parseArgs(argv = process.argv.slice(2)) {
    let months = DEFAULT_MONTHS;
    let batchSize = DEFAULT_BATCH_SIZE;
    let dryRun = false;
    let maxBatches = Infinity;
    let pauseMs = DEFAULT_PAUSE_MS;

    for (const arg of argv) {
        if (arg === '--dry-run') {
            dryRun = true;
        } else if (arg.startsWith('--months=')) {
            const parsed = parseInt(arg.split('=')[1], 10);
            if (Number.isFinite(parsed) && parsed >= 1) {
                months = parsed;
            }
        } else if (arg.startsWith('--batch=')) {
            const parsed = parseInt(arg.split('=')[1], 10);
            if (Number.isFinite(parsed)) {
                batchSize = Math.min(MAX_BATCH_SIZE, Math.max(MIN_BATCH_SIZE, parsed));
            }
        } else if (arg.startsWith('--max-batches=')) {
            const parsed = parseInt(arg.split('=')[1], 10);
            if (Number.isFinite(parsed) && parsed >= 1) {
                maxBatches = parsed;
            }
        } else if (arg.startsWith('--pause-ms=')) {
            const parsed = parseInt(arg.split('=')[1], 10);
            if (Number.isFinite(parsed) && parsed >= 0) {
                pauseMs = Math.min(5000, parsed);
            }
        }
    }

    return { months, batchSize, dryRun, maxBatches, pauseMs };
}

function computeCutoffDate(months, now = new Date()) {
    const cutoff = new Date(now.getTime());
    cutoff.setMonth(cutoff.getMonth() - Math.max(1, months));
    return cutoff;
}

const ARCHIVE_SETUP_STATEMENTS = [
    'CREATE TABLE IF NOT EXISTS "log_archive" (LIKE "log" INCLUDING DEFAULTS);',
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_log_archive_id ON "log_archive" (id);',
    'CREATE INDEX IF NOT EXISTS idx_log_archive_date_time ON "log_archive" (log_date_time);',
    'CREATE INDEX IF NOT EXISTS idx_log_archive_entity_number ON "log_archive" (entity_number);',
    'CREATE INDEX IF NOT EXISTS idx_log_archive_process_id ON "log_archive" (process_id);',
];

const MOVE_BATCH_SQL = `
WITH moved AS (
    DELETE FROM "log"
    WHERE id IN (
        SELECT id FROM "log"
        WHERE log_date_time < :cutoff
        ORDER BY log_date_time ASC, id ASC
        LIMIT :batchSize
        FOR UPDATE SKIP LOCKED
    )
    RETURNING *
),
inserted AS (
    INSERT INTO "log_archive"
    SELECT * FROM moved
    ON CONFLICT (id) DO NOTHING
)
SELECT COUNT(*)::INTEGER AS moved_count FROM moved;
`.trim();

async function ensureArchiveTable(sequelizeInstance = db.sequelize) {
    for (const sql of ARCHIVE_SETUP_STATEMENTS) {
        await sequelizeInstance.query(sql);
    }
}

async function countEligibleRows(cutoff, sequelizeInstance = db.sequelize) {
    const rows = await sequelizeInstance.query(
        'SELECT COUNT(*)::BIGINT AS eligible_count FROM "log" WHERE log_date_time < :cutoff',
        {
            replacements: { cutoff },
            type: db.Sequelize.QueryTypes.SELECT,
        }
    );
    return parseInt(rows?.[0]?.eligible_count || 0, 10) || 0;
}

async function archiveLogs(options = {}, deps = {}) {
    const sequelizeInstance = deps.sequelize || db.sequelize;
    const sleep = deps.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    const logger = deps.logger || console;

    const dialect = sequelizeInstance.getDialect();
    if (dialect !== 'postgres') {
        throw new Error(`archive-logs only supports PostgreSQL (current dialect: ${dialect}).`);
    }

    const months = Math.max(1, parseInt(options.months, 10) || DEFAULT_MONTHS);
    const batchSize = Math.min(
        MAX_BATCH_SIZE,
        Math.max(MIN_BATCH_SIZE, parseInt(options.batchSize, 10) || DEFAULT_BATCH_SIZE)
    );
    const dryRun = Boolean(options.dryRun);
    const maxBatches = Number.isFinite(options.maxBatches) ? options.maxBatches : Infinity;
    const pauseMs = Number.isFinite(options.pauseMs) ? Math.max(0, options.pauseMs) : DEFAULT_PAUSE_MS;
    const cutoff = options.cutoff instanceof Date ? options.cutoff : computeCutoffDate(months);

    const eligibleCount = await countEligibleRows(cutoff, sequelizeInstance);
    logger.log(
        `[LOG ARCHIVE] Cutoff: ${cutoff.toISOString()} (older than ${months} months) | Eligible rows: ${eligibleCount.toLocaleString()}`
    );

    if (dryRun) {
        logger.log('[LOG ARCHIVE] Dry run enabled — no rows were moved or modified.');
        return {
            dryRun: true,
            cutoff,
            months,
            batchSize,
            eligibleCount,
            movedTotal: 0,
            batchesRun: 0,
        };
    }

    if (eligibleCount === 0) {
        logger.log('[LOG ARCHIVE] Nothing to archive.');
        return {
            dryRun: false,
            cutoff,
            months,
            batchSize,
            eligibleCount: 0,
            movedTotal: 0,
            batchesRun: 0,
        };
    }

    await ensureArchiveTable(sequelizeInstance);

    const startedAt = Date.now();
    let movedTotal = 0;
    let batchesRun = 0;

    while (batchesRun < maxBatches) {
        const transaction = await sequelizeInstance.transaction();
        let movedCount = 0;
        try {
            const resultRows = await sequelizeInstance.query(MOVE_BATCH_SQL, {
                replacements: { cutoff, batchSize },
                type: db.Sequelize.QueryTypes.SELECT,
                transaction,
            });
            movedCount = parseInt(resultRows?.[0]?.moved_count || 0, 10) || 0;
            await transaction.commit();
        } catch (err) {
            await transaction.rollback().catch(() => { });
            throw err;
        }

        if (movedCount === 0) {
            break;
        }

        batchesRun += 1;
        movedTotal += movedCount;
        logger.log(
            `[LOG ARCHIVE] Batch ${batchesRun}: moved ${movedCount.toLocaleString()} rows (total: ${movedTotal.toLocaleString()})`
        );

        if (movedCount < batchSize) {
            break;
        }
        if (pauseMs > 0 && batchesRun < maxBatches) {
            await sleep(pauseMs);
        }
    }

    const durationSec = ((Date.now() - startedAt) / 1000).toFixed(2);
    logger.log(
        `[LOG ARCHIVE] Complete: moved ${movedTotal.toLocaleString()} rows in ${batchesRun} batch(es) (${durationSec}s).`
    );

    return {
        dryRun: false,
        cutoff,
        months,
        batchSize,
        eligibleCount,
        movedTotal,
        batchesRun,
        durationSec: Number(durationSec),
    };
}

if (require.main === module) {
    const opts = parseArgs(process.argv.slice(2));
    archiveLogs(opts)
        .then(async () => {
            await db.sequelize.close().catch(() => { });
            process.exit(0);
        })
        .catch(async (err) => {
            console.error('[LOG ARCHIVE ERROR]', err?.message || err);
            await db.sequelize.close().catch(() => { });
            process.exit(1);
        });
}

module.exports = {
    parseArgs,
    computeCutoffDate,
    ensureArchiveTable,
    countEligibleRows,
    archiveLogs,
    _internals: {
        ARCHIVE_SETUP_STATEMENTS,
        MOVE_BATCH_SQL,
        DEFAULT_MONTHS,
        DEFAULT_BATCH_SIZE,
        MIN_BATCH_SIZE,
        MAX_BATCH_SIZE,
    },
};
