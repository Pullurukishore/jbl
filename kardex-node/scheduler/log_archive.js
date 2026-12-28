'use strict';

const cron = require('node-cron');
const path = require('path');

require('dotenv').config({ path: path.join(__dirname, '..', 'config', 'config.env') });

const { archiveLogs } = require('../scripts/archive-logs');

const CRON_SCHEDULE = process.env.LOG_ARCHIVE_CRON || '30 2 1 * *'; // Default: 1st of every month at 02:30 AM
const ARCHIVE_MONTHS = Math.max(1, parseInt(process.env.LOG_ARCHIVE_MONTHS, 10) || 6);
const ARCHIVE_BATCH_SIZE = Math.max(500, parseInt(process.env.LOG_ARCHIVE_BATCH_SIZE, 10) || 10000);

let isRunning = false;

async function runScheduledArchive() {
    if (isRunning) {
        console.warn('[LOG ARCHIVE] Previous archive run is still in progress; skipping overlap.');
        return null;
    }

    isRunning = true;
    try {
        return await archiveLogs({
            months: ARCHIVE_MONTHS,
            batchSize: ARCHIVE_BATCH_SIZE,
            dryRun: false,
        });
    } catch (err) {
        console.error('[LOG ARCHIVE] Scheduled archive failed:', err?.message || err);
        return null;
    } finally {
        isRunning = false;
    }
}

if (process.env.ENABLE_LOG_ARCHIVE !== 'false') {
    if (cron.validate(CRON_SCHEDULE)) {
        cron.schedule(CRON_SCHEDULE, () => {
            void runScheduledArchive();
        });
        console.log(
            `[LOG ARCHIVE] Scheduled monthly archive job active (Schedule: "${CRON_SCHEDULE}", Keep hot: ${ARCHIVE_MONTHS} months, Batch: ${ARCHIVE_BATCH_SIZE})`
        );
    } else {
        console.error(`[LOG ARCHIVE] Invalid LOG_ARCHIVE_CRON expression: "${CRON_SCHEDULE}". Monthly archive was NOT scheduled.`);
    }
}

module.exports = {
    runScheduledArchive,
};
