const fs = require('fs');
const path = require('path');
const asyncHandler = require('express-async-handler');
const {
    EXPORT_DIR,
    getPublicEmailConfig,
    saveEmailConfig,
    previewScheduledReport,
    sendScheduledReport,
    verifySmtpConnection,
    verifyDownloadToken
} = require('../utils/emailReportService');
const {
    reloadEmailReportScheduler,
    getActiveScheduleStatus
} = require('../scheduler/email_report');

/**
 * GET /api/email-scheduler/config
 * Retrieve email scheduler configuration & live cron status
 */
exports.getConfig = asyncHandler(async (req, res) => {
    const config = getPublicEmailConfig();
    const activeSchedules = getActiveScheduleStatus();
    return res.status(200).json({
        success: true,
        config,
        activeSchedules
    });
});

/**
 * PUT /api/email-scheduler/config
 * Save updated configuration to config/email.config.json and reload cron jobs
 */
exports.updateConfig = asyncHandler(async (req, res) => {
    try {
        saveEmailConfig(req.body || {});
        const activeSchedules = reloadEmailReportScheduler();
        const config = getPublicEmailConfig();
        return res.status(200).json({
            success: true,
            message: 'Email scheduler configuration saved and schedules reloaded.',
            config,
            activeSchedules
        });
    } catch (err) {
        return res.status(400).json({
            success: false,
            error: err.message || 'Failed to save email scheduler configuration.'
        });
    }
});

/**
 * POST /api/email-scheduler/preview/:reportId
 * Generate HTML preview & counts without sending an email
 */
exports.previewReport = asyncHandler(async (req, res) => {
    try {
        const { reportId } = req.params;
        const payload = await previewScheduledReport(reportId);
        return res.status(200).json({
            success: true,
            reportId: payload.reportId,
            subject: payload.subject,
            html: payload.html,
            fileName: payload.fileName,
            rowCount: payload.rowCount,
            summaryGroupCount: payload.summaryGroupCount,
            generatedAt: payload.generatedAt
        });
    } catch (err) {
        return res.status(400).json({
            success: false,
            error: err.message || 'Failed to preview report.'
        });
    }
});

/**
 * POST /api/email-scheduler/send/:reportId
 * Manually trigger sending a report immediately to all configured recipients
 */
exports.sendNow = asyncHandler(async (req, res) => {
    try {
        const { reportId } = req.params;
        const triggeredBy = req.user?.user_id || req.user?.first_name || 'ADMIN_MANUAL';
        const result = await sendScheduledReport(reportId, {
            triggeredBy: `MANUAL (${triggeredBy})`,
            ignoreDisabled: true
        });
        const config = getPublicEmailConfig();
        return res.status(200).json({
            success: true,
            message: `Report sent successfully (${result.rowCount} serials) to ${result.to.length} recipient(s).`,
            result,
            config
        });
    } catch (err) {
        return res.status(500).json({
            success: false,
            error: err.message || 'Failed to send report email.',
            config: getPublicEmailConfig()
        });
    }
});

/**
 * POST /api/email-scheduler/test-connection
 * Verify connectivity to the configured SMTP relay
 */
exports.testConnection = asyncHandler(async (req, res) => {
    try {
        const result = await verifySmtpConnection();
        return res.status(200).json({
            success: true,
            message: `SMTP connection verified successfully (${result.host}:${result.port}).`,
            result
        });
    } catch (err) {
        return res.status(500).json({
            success: false,
            error: `SMTP connection failed: ${err.message || err}`
        });
    }
});

/**
 * GET /api/email-scheduler/download/:fileName?token=...
 * Streams a saved large Excel report using a signed HMAC link (no traversal allowed)
 */
exports.downloadExportFile = asyncHandler(async (req, res) => {
    const safeName = path.basename(String(req.params.fileName || ''));
    const token = String(req.query.token || '');

    if (!safeName || !safeName.toLowerCase().endsWith('.xlsx')) {
        return res.status(400).json({ success: false, error: 'Invalid file name.' });
    }

    if (!verifyDownloadToken(safeName, token)) {
        return res.status(403).json({ success: false, error: 'Download link is invalid or has expired.' });
    }

    const fullPath = path.resolve(EXPORT_DIR, safeName);
    const resolvedBase = path.resolve(EXPORT_DIR);
    if (!fullPath.startsWith(resolvedBase + path.sep) || !fs.existsSync(fullPath)) {
        return res.status(404).json({ success: false, error: 'Report file not found (may have expired).' });
    }

    return res.download(fullPath, safeName);
});
