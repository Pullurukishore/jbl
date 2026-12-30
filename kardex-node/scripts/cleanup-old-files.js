'use strict';

/**
 * Safe, non-blocking disk file cleanup utility.
 *
 * Removes physical files older than `--days` (default 30) from:
 *   - uploads/files/put
 *   - uploads/files/pick
 *   - uploads/files/source-po  (ALWAYS keeps the newest file, regardless of age)
 *
 * Optional (opt-in via `--include-kardex-paths` or FILE_CLEANUP_INCLUDE_KARDEX_PATHS=true):
 *   - Put_Text_File_Path
 *   - Pick_Text_File_Path
 *
 * Safety guarantees:
 *   - Does NOT delete any rows from the database `files` table (preserves all FK links & reports).
 *   - Does NOT touch `NetworkDirectoryPath` (external SMB share).
 *   - Always keeps the newest PO file in `source-po`.
 *
 * Usage:
 *   node scripts/cleanup-old-files.js --dry-run
 *   node scripts/cleanup-old-files.js --days=30
 *   node scripts/cleanup-old-files.js --days=30 --include-kardex-paths
 */

const fs = require('fs');
const path = require('path');

require('dotenv').config({ path: path.join(__dirname, '..', 'config', 'config.env') });

const PROJECT_ROOT = path.join(__dirname, '..');
const DEFAULT_RETENTION_DAYS = 30;
const MIN_RETENTION_DAYS = 1;
const MAX_SAMPLE_PATHS = 20;

function parseArgs(argv = process.argv.slice(2)) {
    let days = DEFAULT_RETENTION_DAYS;
    let dryRun = false;
    let includeKardexPaths = process.env.FILE_CLEANUP_INCLUDE_KARDEX_PATHS === 'true';

    for (const arg of argv) {
        if (arg === '--dry-run') {
            dryRun = true;
        } else if (arg === '--include-kardex-paths') {
            includeKardexPaths = true;
        } else if (arg.startsWith('--days=')) {
            const parsed = parseInt(arg.split('=')[1], 10);
            if (Number.isFinite(parsed) && parsed >= MIN_RETENTION_DAYS) {
                days = parsed;
            }
        }
    }

    return { days, dryRun, includeKardexPaths };
}

function computeCutoffMs(days, nowMs = Date.now()) {
    const safeDays = Math.max(MIN_RETENTION_DAYS, parseInt(days, 10) || DEFAULT_RETENTION_DAYS);
    return nowMs - safeDays * 24 * 60 * 60 * 1000;
}

function buildDefaultTargets({ rootDir = PROJECT_ROOT, includeKardexPaths = false } = {}) {
    const targets = [
        { dir: path.resolve(rootDir, 'uploads', 'files', 'put'), keepLatest: false, label: 'uploads/files/put' },
        { dir: path.resolve(rootDir, 'uploads', 'files', 'pick'), keepLatest: false, label: 'uploads/files/pick' },
        { dir: path.resolve(rootDir, 'uploads', 'files', 'source-po'), keepLatest: true, label: 'uploads/files/source-po' },
    ];

    if (includeKardexPaths) {
        const seen = new Set(targets.map((t) => path.normalize(t.dir).toLowerCase()));
        const extras = [
            { envVal: process.env.Put_Text_File_Path, label: 'Put_Text_File_Path' },
            { envVal: process.env.Pick_Text_File_Path, label: 'Pick_Text_File_Path' },
        ];
        for (const extra of extras) {
            const trimmed = String(extra.envVal || '').trim();
            if (!trimmed) continue;
            const resolved = path.resolve(trimmed);
            const key = path.normalize(resolved).toLowerCase();
            if (seen.has(key)) continue;
            seen.add(key);
            targets.push({ dir: resolved, keepLatest: false, label: extra.label });
        }
    }

    return targets;
}

async function collectFilesAndDirs(rootDir) {
    const files = [];
    const subdirs = [];

    async function walk(currentDir, isRoot) {
        let entries;
        try {
            entries = await fs.promises.readdir(currentDir, { withFileTypes: true });
        } catch (err) {
            if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
                return false;
            }
            throw err;
        }

        for (const entry of entries) {
            const name = entry.name;
            if (!name || name.startsWith('.') || name.startsWith('~$')) {
                continue;
            }
            const fullPath = path.join(currentDir, name);
            if (entry.isDirectory()) {
                await walk(fullPath, false);
                subdirs.push(fullPath);
            } else if (entry.isFile()) {
                try {
                    const stat = await fs.promises.stat(fullPath);
                    files.push({ fullPath, mtimeMs: stat.mtimeMs, size: stat.size });
                } catch {
                    // File may have been removed or locked concurrently; skip safely
                }
            }
        }

        if (!isRoot) {
            // Tracked via caller after recursion so deepest dirs are removed first
        }
        return true;
    }

    const exists = await walk(rootDir, true);
    return { exists, files, subdirs };
}

async function cleanupTargetDirectory(target, { cutoffMs, dryRun, logger }) {
    const { exists, files, subdirs } = await collectFilesAndDirs(target.dir);
    if (!exists) {
        logger.log(`[FILE CLEANUP] Skip missing directory: ${target.label} (${target.dir})`);
        return {
            label: target.label,
            dir: target.dir,
            skippedMissing: true,
            scannedFiles: 0,
            keptLatestFile: null,
            eligibleFiles: 0,
            deletedFiles: 0,
            deletedBytes: 0,
            removedDirs: 0,
            errors: 0,
            samplePaths: [],
        };
    }

    let keptLatestFile = null;
    if (target.keepLatest && files.length > 0) {
        let newest = files[0];
        for (let i = 1; i < files.length; i++) {
            if (files[i].mtimeMs > newest.mtimeMs) {
                newest = files[i];
            }
        }
        keptLatestFile = newest.fullPath;
    }

    let eligibleFiles = 0;
    let deletedFiles = 0;
    let deletedBytes = 0;
    let errors = 0;
    const samplePaths = [];

    for (const file of files) {
        if (keptLatestFile && file.fullPath === keptLatestFile) {
            continue;
        }
        if (file.mtimeMs >= cutoffMs) {
            continue;
        }

        eligibleFiles += 1;
        deletedBytes += file.size;
        if (samplePaths.length < MAX_SAMPLE_PATHS) {
            samplePaths.push(file.fullPath);
        }

        if (!dryRun) {
            try {
                await fs.promises.unlink(file.fullPath);
                deletedFiles += 1;
            } catch (err) {
                errors += 1;
                logger.warn(`[FILE CLEANUP] Could not delete ${file.fullPath}: ${err?.message || err}`);
            }
        }
    }

    let removedDirs = 0;
    if (!dryRun && subdirs.length > 0) {
        // Subdirs are already in post-order (deepest first)
        for (const subdir of subdirs) {
            try {
                const remaining = await fs.promises.readdir(subdir);
                if (remaining.length === 0) {
                    await fs.promises.rmdir(subdir);
                    removedDirs += 1;
                }
            } catch {
                // Skip non-empty or concurrently modified subdirectory
            }
        }
    }

    const sizeMB = (deletedBytes / (1024 * 1024)).toFixed(2);
    logger.log(
        `[FILE CLEANUP] ${target.label}: scanned=${files.length}, eligible=${eligibleFiles}, deleted=${dryRun ? 0 : deletedFiles}, freed=${sizeMB} MB` +
        (keptLatestFile ? ` (kept latest: ${path.basename(keptLatestFile)})` : '') +
        (removedDirs > 0 ? `, removedEmptyDirs=${removedDirs}` : '')
    );

    return {
        label: target.label,
        dir: target.dir,
        skippedMissing: false,
        scannedFiles: files.length,
        keptLatestFile,
        eligibleFiles,
        deletedFiles: dryRun ? 0 : deletedFiles,
        deletedBytes,
        removedDirs,
        errors,
        samplePaths,
    };
}

async function cleanupOldFiles(options = {}, deps = {}) {
    const logger = deps.logger || console;
    const days = Math.max(MIN_RETENTION_DAYS, parseInt(options.days, 10) || DEFAULT_RETENTION_DAYS);
    const dryRun = Boolean(options.dryRun);
    const includeKardexPaths = Boolean(options.includeKardexPaths);
    const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
    const cutoffMs = Number.isFinite(options.cutoffMs) ? options.cutoffMs : computeCutoffMs(days, nowMs);

    const targets = Array.isArray(options.targets)
        ? options.targets
        : buildDefaultTargets({
            rootDir: options.rootDir || PROJECT_ROOT,
            includeKardexPaths,
        });

    logger.log(
        `[FILE CLEANUP] Starting${dryRun ? ' (DRY RUN)' : ''} | Retention: ${days} day(s) | Cutoff: ${new Date(cutoffMs).toISOString()} | Targets: ${targets.length}`
    );

    const startedAt = Date.now();
    const results = [];
    let totalScanned = 0;
    let totalEligible = 0;
    let totalDeleted = 0;
    let totalBytes = 0;
    let totalRemovedDirs = 0;
    let totalErrors = 0;

    for (const target of targets) {
        const summary = await cleanupTargetDirectory(target, { cutoffMs, dryRun, logger });
        results.push(summary);
        totalScanned += summary.scannedFiles;
        totalEligible += summary.eligibleFiles;
        totalDeleted += summary.deletedFiles;
        totalBytes += summary.deletedBytes;
        totalRemovedDirs += summary.removedDirs;
        totalErrors += summary.errors;
    }

    const durationSec = Number(((Date.now() - startedAt) / 1000).toFixed(2));
    logger.log(
        `[FILE CLEANUP] Done${dryRun ? ' (DRY RUN — no files deleted)' : ''}: eligible=${totalEligible}, deleted=${totalDeleted}, space=${(totalBytes / (1024 * 1024)).toFixed(2)} MB, emptyDirsRemoved=${totalRemovedDirs}, errors=${totalErrors} (${durationSec}s)`
    );

    return {
        dryRun,
        days,
        cutoff: new Date(cutoffMs),
        totalScanned,
        totalEligible,
        totalDeleted,
        totalBytes,
        totalRemovedDirs,
        totalErrors,
        durationSec,
        targets: results,
    };
}

if (require.main === module) {
    const opts = parseArgs(process.argv.slice(2));
    cleanupOldFiles(opts)
        .then(() => {
            process.exit(0);
        })
        .catch((err) => {
            console.error('[FILE CLEANUP ERROR]', err?.message || err);
            process.exit(1);
        });
}

module.exports = {
    parseArgs,
    computeCutoffMs,
    buildDefaultTargets,
    cleanupOldFiles,
    _internals: {
        DEFAULT_RETENTION_DAYS,
        MIN_RETENTION_DAYS,
        PROJECT_ROOT,
    },
};
