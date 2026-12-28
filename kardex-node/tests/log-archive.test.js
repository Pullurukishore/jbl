const test = require('node:test');
const assert = require('node:assert/strict');

const {
    parseArgs,
    computeCutoffDate,
    archiveLogs,
    _internals,
} = require('../scripts/archive-logs');

test('parseArgs parses flags and clamps batch size safely', () => {
    const parsed = parseArgs(['--months=6', '--batch=999999', '--dry-run', '--max-batches=3', '--pause-ms=50']);
    assert.deepEqual(parsed, {
        months: 6,
        batchSize: _internals.MAX_BATCH_SIZE,
        dryRun: true,
        maxBatches: 3,
        pauseMs: 50,
    });

    const tiny = parseArgs(['--batch=10']);
    assert.equal(tiny.batchSize, _internals.MIN_BATCH_SIZE);
});

test('computeCutoffDate subtracts the requested number of months', () => {
    const now = new Date('2026-12-28T00:00:00.000Z');
    const cutoff = computeCutoffDate(12, now);
    assert.equal(cutoff.getUTCFullYear(), 2025);
    assert.equal(cutoff.getUTCMonth(), 11);
});

test('MOVE_BATCH_SQL uses non-blocking SKIP LOCKED and idempotent ON CONFLICT', () => {
    assert.match(_internals.MOVE_BATCH_SQL, /DELETE FROM "log"/);
    assert.match(_internals.MOVE_BATCH_SQL, /FOR UPDATE SKIP LOCKED/);
    assert.match(_internals.MOVE_BATCH_SQL, /RETURNING \*/);
    assert.match(_internals.MOVE_BATCH_SQL, /INSERT INTO "log_archive"/);
    assert.match(_internals.MOVE_BATCH_SQL, /ON CONFLICT \(id\) DO NOTHING/);
});

test('ARCHIVE_SETUP_STATEMENTS avoids heavy pg_trgm GIN indexes on archive table', () => {
    const joined = _internals.ARCHIVE_SETUP_STATEMENTS.join('\n');
    assert.match(joined, /LIKE "log" INCLUDING DEFAULTS/);
    assert.match(joined, /CREATE UNIQUE INDEX IF NOT EXISTS idx_log_archive_id/);
    assert.doesNotMatch(joined, /pg_trgm|gin_trgm_ops/i);
});

test('archiveLogs dry-run performs zero writes or deletes', async () => {
    const queries = [];
    const fakeSequelize = {
        getDialect: () => 'postgres',
        query: async (sql) => {
            queries.push(sql);
            return [{ eligible_count: '25000' }];
        },
        transaction: async () => {
            throw new Error('transaction must not be called during dry-run');
        },
    };

    const result = await archiveLogs(
        { months: 12, batchSize: 10000, dryRun: true },
        { sequelize: fakeSequelize, logger: { log() {} } }
    );

    assert.equal(result.dryRun, true);
    assert.equal(result.eligibleCount, 25000);
    assert.equal(result.movedTotal, 0);
    assert.equal(result.batchesRun, 0);
    assert.equal(queries.length, 1);
    assert.match(queries[0], /SELECT COUNT/);
});

test('archiveLogs moves rows in atomic batches and commits cleanly', async () => {
    let batchCall = 0;
    let commits = 0;
    let rollbacks = 0;
    const queries = [];

    const fakeSequelize = {
        getDialect: () => 'postgres',
        query: async (sql) => {
            queries.push(sql);
            if (sql.includes('eligible_count')) {
                return [{ eligible_count: '1200' }];
            }
            if (sql.includes('WITH moved AS')) {
                batchCall += 1;
                return [{ moved_count: batchCall === 1 ? '1000' : '200' }];
            }
            return [];
        },
        transaction: async () => ({
            commit: async () => { commits += 1; },
            rollback: async () => { rollbacks += 1; },
        }),
    };

    const result = await archiveLogs(
        { months: 12, batchSize: 1000, dryRun: false, pauseMs: 0 },
        { sequelize: fakeSequelize, sleep: async () => {}, logger: { log() {} } }
    );

    assert.equal(result.eligibleCount, 1200);
    assert.equal(result.movedTotal, 1200);
    assert.equal(result.batchesRun, 2);
    assert.equal(commits, 2);
    assert.equal(rollbacks, 0);
    assert.ok(queries.some((q) => q.includes('CREATE TABLE IF NOT EXISTS "log_archive"')));
});
