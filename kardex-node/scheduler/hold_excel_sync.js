const {
    DEFAULT_SYNC_INTERVAL_MS,
    syncHoldExcelToDatabase,
} = require('../utils/holdExcelSync');

let syncTimer = null;

function startHoldExcelSyncScheduler() {
    if (syncTimer) return syncTimer;

    const intervalMs = Math.max(15000, DEFAULT_SYNC_INTERVAL_MS);

    // Run initial sync shortly after server boot without blocking startup
    setTimeout(() => {
        syncHoldExcelToDatabase({ force: false, triggeredBy: 'STARTUP_SYNC' })
            .then((summary) => {
                if (summary?.offlineSkipped) {
                    console.log(`[HOLD SYNC] Offline mode enabled; skipped SMB check (${summary.excelDir}).`.gray);
                } else if (summary?.error) {
                    console.warn(`[HOLD SYNC] Initial sync warning: ${summary.error}`.yellow);
                } else {
                    console.log(
                        `[HOLD SYNC] Synced ${summary.fileName || 'Excel'}: ${summary.activeOnHoldInExcel} active holds in Excel, ${summary.newlyHeldCount} held / ${summary.releasedCount} released in Kardex.`.cyan
                    );
                }
            })
            .catch((err) => {
                console.warn('[HOLD SYNC] Initial sync failed:', err.message);
            });
    }, 1500);

    syncTimer = setInterval(() => {
        syncHoldExcelToDatabase({ force: false, triggeredBy: 'INTERVAL_SYNC' })
            .catch((err) => {
                console.warn('[HOLD SYNC] Periodic sync error:', err.message);
            });
    }, intervalMs);

    if (typeof syncTimer.unref === 'function') {
        syncTimer.unref();
    }

    return syncTimer;
}

function stopHoldExcelSyncScheduler() {
    if (syncTimer) {
        clearInterval(syncTimer);
        syncTimer = null;
    }
}

module.exports = {
    startHoldExcelSyncScheduler,
    stopHoldExcelSyncScheduler,
};
