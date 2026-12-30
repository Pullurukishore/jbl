const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
    parseArgs,
    computeCutoffMs,
    buildDefaultTargets,
    cleanupOldFiles,
    _internals,
} = require('../scripts/cleanup-old-files');

async function makeTempFile(filePath, content, ageDays, nowMs) {
    await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
    await fs.promises.writeFile(filePath, content, 'utf8');
    const mtime = new Date(nowMs - ageDays * 24 * 60 * 60 * 1000);
    await fs.promises.utimes(filePath, mtime, mtime);
}

test('parseArgs parses flags and clamps retention days safely', () => {
    const parsed = parseArgs(['--days=45', '--dry-run', '--include-kardex-paths']);
    assert.deepEqual(parsed, {
        days: 45,
        dryRun: true,
        includeKardexPaths: true,
    });

    const invalid = parseArgs(['--days=0']);
    assert.equal(invalid.days, _internals.DEFAULT_RETENTION_DAYS);
});

test('computeCutoffMs subtracts the requested number of days', () => {
    const nowMs = Date.parse('2026-12-30T00:00:00.000Z');
    const cutoff = computeCutoffMs(30, nowMs);
    assert.equal(new Date(cutoff).toISOString(), '2026-11-30T00:00:00.000Z');
});

test('buildDefaultTargets includes uploads/put, pick, and source-po (keepLatest=true)', () => {
    const targets = buildDefaultTargets({ rootDir: '/fake/root', includeKardexPaths: false });
    assert.equal(targets.length, 3);
    assert.equal(targets[0].keepLatest, false);
    assert.equal(targets[1].keepLatest, false);
    assert.equal(targets[2].label, 'uploads/files/source-po');
    assert.equal(targets[2].keepLatest, true);
});

test('cleanupOldFiles dry-run reports eligible files without deleting anything', async () => {
    const tmpRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'kardex-cleanup-dry-'));
    try {
        const nowMs = Date.now();
        const putDir = path.join(tmpRoot, 'uploads', 'files', 'put');
        const oldFile = path.join(putDir, '2026-10', 'old.txt');
        const newFile = path.join(putDir, '2026-12', 'new.txt');

        await makeTempFile(oldFile, 'old-content', 45, nowMs);
        await makeTempFile(newFile, 'new-content', 5, nowMs);

        const result = await cleanupOldFiles(
            { rootDir: tmpRoot, days: 30, dryRun: true, nowMs },
            { logger: { log() {}, warn() {} } }
        );

        assert.equal(result.dryRun, true);
        assert.equal(result.totalEligible, 1);
        assert.equal(result.totalDeleted, 0);
        assert.ok(result.totalBytes > 0);
        assert.equal(fs.existsSync(oldFile), true);
        assert.equal(fs.existsSync(newFile), true);
    } finally {
        await fs.promises.rm(tmpRoot, { recursive: true, force: true });
    }
});

test('cleanupOldFiles deletes old files, removes empty subdirs, and ALWAYS keeps latest PO file', async () => {
    const tmpRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'kardex-cleanup-run-'));
    try {
        const nowMs = Date.now();
        const putDir = path.join(tmpRoot, 'uploads', 'files', 'put');
        const poDir = path.join(tmpRoot, 'uploads', 'files', 'source-po');

        const oldPutFile = path.join(putDir, '2026-10', 'old_put.txt');
        const dotPutFile = path.join(putDir, '.keep');
        const recentPutFile = path.join(putDir, '2026-12', 'recent_put.txt');

        // Both PO files are >30 days old — newest one MUST still be kept!
        const olderPoFile = path.join(poDir, 'PO_old.txt');
        const newestPoFile = path.join(poDir, 'PO_newest.txt');

        await makeTempFile(oldPutFile, 'old-put', 60, nowMs);
        await makeTempFile(dotPutFile, '', 90, nowMs);
        await makeTempFile(recentPutFile, 'recent-put', 2, nowMs);
        await makeTempFile(olderPoFile, 'older-po', 90, nowMs);
        await makeTempFile(newestPoFile, 'newest-po', 40, nowMs);

        const result = await cleanupOldFiles(
            { rootDir: tmpRoot, days: 30, dryRun: false, nowMs },
            { logger: { log() {}, warn() {} } }
        );

        assert.equal(result.totalEligible, 2); // old_put.txt + PO_old.txt
        assert.equal(result.totalDeleted, 2);
        assert.equal(result.totalErrors, 0);
        assert.equal(result.totalRemovedDirs, 1); // uploads/files/put/2026-10

        assert.equal(fs.existsSync(oldPutFile), false);
        assert.equal(fs.existsSync(path.join(putDir, '2026-10')), false);
        assert.equal(fs.existsSync(dotPutFile), true);
        assert.equal(fs.existsSync(recentPutFile), true);
        assert.equal(fs.existsSync(olderPoFile), false);
        assert.equal(fs.existsSync(newestPoFile), true);
        assert.equal(fs.existsSync(path.join(tmpRoot, 'uploads', 'files', 'pick')), false); // missing dir skipped gracefully
    } finally {
        await fs.promises.rm(tmpRoot, { recursive: true, force: true });
    }
});
