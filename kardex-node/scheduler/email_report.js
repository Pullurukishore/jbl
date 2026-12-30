const cron = require('node-cron');
const { loadEmailConfig, sendScheduledReport } = require('../utils/emailReportService');

const activeTasks = new Map();

function timeToCronExpression(sendTime) {
    const match = String(sendTime || '').trim().match(/^(\d{1,2}):(\d{2})$/);
    if (!match) return null;
    const hh = parseInt(match[1], 10);
    const mm = parseInt(match[2], 10);
    if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return null;
    return `${mm} ${hh} * * *`;
}

function stopEmailReportScheduler() {
    for (const [, task] of activeTasks.entries()) {
        try {
            task.stop();
        } catch {
            // ignore stop errors
        }
    }
    activeTasks.clear();
}

function startEmailReportScheduler() {
    stopEmailReportScheduler();

    const config = loadEmailConfig();
    if (!config.enabled) {
        console.log('[EMAIL SCHEDULER] Disabled in config/email.config.json.'.gray);
        return getActiveScheduleStatus();
    }

    const timezone = config.timezone || 'Asia/Kolkata';

    for (const report of config.reports) {
        if (!report.enabled) {
            continue;
        }
        const cronExpr = timeToCronExpression(report.sendTime);
        if (!cronExpr) {
            console.warn(`[EMAIL SCHEDULER] Skipping "${report.id}" — invalid sendTime: ${report.sendTime}`);
            continue;
        }

        const task = cron.schedule(
            cronExpr,
            () => {
                sendScheduledReport(report.id, { triggeredBy: 'CRON' }).catch((err) => {
                    console.error(`[EMAIL SCHEDULER] Cron run failed for "${report.id}":`, err.message);
                });
            },
            {
                scheduled: true,
                timezone
            }
        );

        activeTasks.set(report.id, {
            stop: () => task.stop(),
            cronExpr,
            sendTime: report.sendTime,
            timezone
        });
    }

    const count = activeTasks.size;
    console.log(`[EMAIL SCHEDULER] Scheduled ${count} daily email report(s) (timezone: ${timezone}).`.cyan);
    return getActiveScheduleStatus();
}

function reloadEmailReportScheduler() {
    return startEmailReportScheduler();
}

function getActiveScheduleStatus() {
    const status = {};
    for (const [id, info] of activeTasks.entries()) {
        status[id] = {
            active: true,
            cronExpr: info.cronExpr,
            sendTime: info.sendTime,
            timezone: info.timezone
        };
    }
    return status;
}

module.exports = {
    startEmailReportScheduler,
    reloadEmailReportScheduler,
    stopEmailReportScheduler,
    getActiveScheduleStatus
};
