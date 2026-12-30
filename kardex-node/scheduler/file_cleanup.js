'use strict';

const cron = require('node-cron');
const path = require('path');

require('dotenv').config({ path: path.join(__dirname, '..', 'config', 'config.env') });

const { cleanupOldFiles } = require('../scripts/cleanup-old-files');

const CRON_SCHEDULE = process.env.FILE_CLEANUP_CRON || '0 3 * * *'; // Default: daily at 03:00 AM
const RETENTION_DAYS = 30;
const INCLUDE_KARDEX_PATHS = process.env.FILE_CLEANUP_INCLUDE_KARDEX_PATHS === 'true';

let isRunning = false;

async function runScheduledFileCleanup() {
    if (isRunning) {
        console.warn('[FILE CLEANUP] Previous cleanup run is still in progress; skipping overlap.');
        return null;
    }

    isRunning = true;
    try {
        return await cleanupOldFiles({
            days: RETENTION_DAYS,
            includeKardexPaths: INCLUDE_KARDEX_PATHS,
            dryRun: false,
        });
    } catch (err) {
        console.error('[FILE CLEANUP] Scheduled cleanup failed:', err?.message || err);
        return null;
    } finally {
        isRunning = false;
    }
}

if (process.env.ENABLE_FILE_CLEANUP !== 'false') {
    if (cron.validate(CRON_SCHEDULE)) {
        cron.schedule(CRON_SCHEDULE, () => {
            void runScheduledFileCleanup();
        });
        console.log(
            `[FILE CLEANUP] Scheduled daily file cleanup active (Schedule: "${CRON_SCHEDULE}", Retention: ${RETENTION_DAYS} days, IncludeKardexPaths: ${INCLUDE_KARDEX_PATHS})`
        );
    } else {
        console.error(`[FILE CLEANUP] Invalid FILE_CLEANUP_CRON expression: "${CRON_SCHEDULE}". Daily cleanup was NOT scheduled.`);
    }
}

module.exports = {
    runScheduledFileCleanup,
};
