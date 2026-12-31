const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const ExcelJS = require('exceljs');
const nodemailer = require('nodemailer');
const { Op } = require('sequelize');
const db = require('../models');

const CONFIG_PATH = path.join(__dirname, '..', 'config', 'email.config.json');
const EXPORT_DIR = path.join(__dirname, '..', 'exports', 'email-reports');
const MAX_ATTACHMENT_MB = 15;
const MAX_ROWS_PER_SHEET = 1000000;
const STREAM_BATCH_SIZE = 5000;
const FILE_RETENTION_DAYS = 10;

const inFlightReports = new Set();

const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const DEFAULT_CONFIG = {
    enabled: true,
    timezone: 'Asia/Kolkata',
    publicBaseUrl: '',
    smtp: {
        host: 'corimc04.corp.jabil.org',
        port: 25,
        secure: false,
        rejectUnauthorized: false,
        user: '',
        pass: ''
    },
    from: {
        name: 'Adapter Kanban Aging',
        address: 'adapter-kanban-aging@jabil.com'
    },
    reports: [
        {
            id: 'aging_300_plus',
            name: 'Adapter Kanban Above 300 Days Aging Report',
            description: 'Daily summary & Excel dump of AVAILABLE & HOLD serial numbers with birth aging above the configured days threshold.',
            enabled: true,
            sendTime: '08:00',
            thresholdDays: 300,
            subject: 'Adapter_Kanban Above 300 Days Aging Report',
            to: [],
            cc: [],
            lastRunAt: null,
            lastStatus: null,
            lastError: null,
            lastRowCount: 0,
            lastTriggeredBy: null
        },
        {
            id: 'wip_dump_all',
            name: 'Adapter SFG Kanban WIP Dump',
            description: 'Daily summary & Excel dump of all AVAILABLE & HOLD serial numbers grouped by Family and Model Number.',
            enabled: true,
            sendTime: '08:15',
            subject: 'Adapter_SFG_Kanban_WIP_Dump',
            to: [],
            cc: [],
            lastRunAt: null,
            lastStatus: null,
            lastError: null,
            lastRowCount: 0,
            lastTriggeredBy: null
        }
    ]
};

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function writeJsonAtomic(filePath, data) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmpPath, filePath);
}

function getSigningSecret() {
    return process.env.JWT_SECRET || 'KARDEX_EMAIL_EXPORT_DEFAULT_SECRET';
}

function signDownloadToken(fileName, expiresAtMs) {
    const payload = `${fileName}.${expiresAtMs}`;
    const sig = crypto
        .createHmac('sha256', getSigningSecret())
        .update(payload)
        .digest('hex');
    return `${expiresAtMs}.${sig}`;
}

function verifyDownloadToken(fileName, token) {
    if (!fileName || !token || typeof token !== 'string') return false;
    const parts = token.split('.');
    if (parts.length !== 2) return false;
    const expiresAtMs = Number(parts[0]);
    const sig = parts[1];
    if (!Number.isFinite(expiresAtMs) || Date.now() > expiresAtMs) return false;
    const expected = crypto
        .createHmac('sha256', getSigningSecret())
        .update(`${fileName}.${expiresAtMs}`)
        .digest('hex');
    const a = Buffer.from(sig, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
}

function cleanupOldExportFiles(retentionDays = FILE_RETENTION_DAYS) {
    try {
        if (!fs.existsSync(EXPORT_DIR)) return;
        const cutoffMs = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
        for (const entry of fs.readdirSync(EXPORT_DIR)) {
            if (!entry.toLowerCase().endsWith('.xlsx')) continue;
            const fullPath = path.join(EXPORT_DIR, entry);
            try {
                const stat = fs.statSync(fullPath);
                if (stat.isFile() && stat.mtimeMs < cutoffMs) {
                    fs.unlinkSync(fullPath);
                }
            } catch {
                // ignore individual cleanup errors
            }
        }
    } catch {
        // ignore directory cleanup errors
    }
}

function formatShortDate(date = new Date()) {
    const d = String(date.getDate()).padStart(2, '0');
    const m = MONTHS_SHORT[date.getMonth()];
    const y = String(date.getFullYear()).slice(-2);
    return `${d}_${m}'${y}`;
}

function formatLongDate(date = new Date()) {
    const d = String(date.getDate()).padStart(2, '0');
    const m = MONTHS_SHORT[date.getMonth()];
    const y = date.getFullYear();
    return `${d}_${m}'${y}`;
}

function formatFileDate(date = new Date()) {
    const d = String(date.getDate()).padStart(2, '0');
    const m = MONTHS_SHORT[date.getMonth()];
    const y = String(date.getFullYear()).slice(-2);
    return `${d}_${m}_${y}`;
}

function formatDateTimeDisplay(value) {
    if (!value) return '';
    const d = new Date(value);
    if (isNaN(d.getTime())) return '';
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function escapeHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function fmtNum(n) {
    return Number(n || 0).toLocaleString('en-US');
}

function normalizeEmailList(input) {
    if (!input) return [];
    const rawItems = Array.isArray(input) ? input : String(input).split(/[;,]+/);
    const seen = new Set();
    const cleaned = [];
    for (const item of rawItems) {
        const email = String(item || '').trim();
        if (!email) continue;
        const lower = email.toLowerCase();
        if (seen.has(lower)) continue;
        if (!EMAIL_REGEX.test(email)) {
            throw new Error(`Invalid email address: "${email}"`);
        }
        seen.add(lower);
        cleaned.push(email);
    }
    return cleaned;
}

function normalizeSendTime(rawTime, fallback = '08:00') {
    const str = String(rawTime || '').trim();
    const match = str.match(/^(\d{1,2}):(\d{2})$/);
    if (!match) return fallback;
    const hh = parseInt(match[1], 10);
    const mm = parseInt(match[2], 10);
    if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return fallback;
    return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

function loadEmailConfig() {
    try {
        if (!fs.existsSync(CONFIG_PATH)) {
            writeJsonAtomic(CONFIG_PATH, DEFAULT_CONFIG);
            return JSON.parse(JSON.stringify(DEFAULT_CONFIG));
        }
        const raw = fs.readFileSync(CONFIG_PATH, 'utf8');
        const parsed = JSON.parse(raw);

        const defaultReportsById = new Map(DEFAULT_CONFIG.reports.map((r) => [r.id, r]));
        const incomingReports = Array.isArray(parsed.reports) ? parsed.reports : [];
        const mergedReports = DEFAULT_CONFIG.reports.map((def) => {
            const match = incomingReports.find((r) => r && r.id === def.id);
            if (!match) return { ...def };
            return {
                ...def,
                ...match,
                id: def.id,
                name: match.name || def.name,
                description: def.description,
                sendTime: normalizeSendTime(match.sendTime, def.sendTime),
                thresholdDays: def.id === 'aging_300_plus'
                    ? Math.max(1, parseInt(match.thresholdDays, 10) || 300)
                    : undefined,
                to: Array.isArray(match.to) ? match.to : [],
                cc: Array.isArray(match.cc) ? match.cc : []
            };
        });

        for (const extra of incomingReports) {
            if (extra && extra.id && !defaultReportsById.has(extra.id)) {
                mergedReports.push(extra);
            }
        }

        return {
            enabled: parsed.enabled !== false,
            timezone: typeof parsed.timezone === 'string' && parsed.timezone.trim()
                ? parsed.timezone.trim()
                : DEFAULT_CONFIG.timezone,
            publicBaseUrl: typeof parsed.publicBaseUrl === 'string' ? parsed.publicBaseUrl.trim() : '',
            smtp: {
                ...DEFAULT_CONFIG.smtp,
                ...(parsed.smtp || {}),
                port: parseInt(parsed.smtp?.port, 10) || 25,
                secure: Boolean(parsed.smtp?.secure),
                rejectUnauthorized: Boolean(parsed.smtp?.rejectUnauthorized)
            },
            from: {
                ...DEFAULT_CONFIG.from,
                ...(parsed.from || {})
            },
            reports: mergedReports
        };
    } catch (err) {
        console.error('[EMAIL CONFIG] Failed to read email.config.json, using defaults:', err.message);
        return JSON.parse(JSON.stringify(DEFAULT_CONFIG));
    }
}

function saveEmailConfig(nextConfig) {
    const current = loadEmailConfig();

    const smtpHost = String(nextConfig?.smtp?.host ?? current.smtp.host).trim();
    if (!smtpHost) {
        throw new Error('SMTP host is required.');
    }

    const smtpPort = parseInt(nextConfig?.smtp?.port ?? current.smtp.port, 10) || 25;
    if (smtpPort < 1 || smtpPort > 65535) {
        throw new Error('SMTP port must be between 1 and 65535.');
    }

    const fromName = String(nextConfig?.from?.name ?? current.from.name).trim();
    const fromAddress = String(nextConfig?.from?.address ?? current.from.address).trim();
    if (!fromAddress || !EMAIL_REGEX.test(fromAddress)) {
        throw new Error('From Email Address must be a valid email format (e.g., adapter-kanban-aging@jabil.com).');
    }

    const incomingPass = nextConfig?.smtp?.pass;
    const resolvedPass = (incomingPass === undefined || incomingPass === '********')
        ? (current.smtp.pass || '')
        : String(incomingPass);

    const incomingReports = Array.isArray(nextConfig?.reports) ? nextConfig.reports : current.reports;
    const updatedReports = current.reports.map((existing) => {
        const patch = incomingReports.find((r) => r && r.id === existing.id);
        if (!patch) return existing;

        const timeStr = String(patch.sendTime ?? existing.sendTime).trim();
        if (!/^([01]?\d|2[0-3]):[0-5]\d$/.test(timeStr)) {
            throw new Error(`Invalid send time "${timeStr}" for ${existing.name}. Use HH:mm (24-hour).`);
        }

        const toList = normalizeEmailList(patch.to ?? existing.to);
        const ccList = normalizeEmailList(patch.cc ?? existing.cc);

        const nextReport = {
            ...existing,
            enabled: Boolean(patch.enabled),
            sendTime: normalizeSendTime(timeStr, existing.sendTime),
            subject: String(patch.subject ?? existing.subject).trim() || existing.subject,
            to: toList,
            cc: ccList
        };

        if (existing.id === 'aging_300_plus') {
            nextReport.thresholdDays = Math.max(1, parseInt(patch.thresholdDays ?? existing.thresholdDays, 10) || 300);
        }

        return nextReport;
    });

    const sanitized = {
        enabled: Boolean(nextConfig?.enabled ?? current.enabled),
        timezone: String(nextConfig?.timezone ?? current.timezone).trim() || 'Asia/Kolkata',
        publicBaseUrl: String(nextConfig?.publicBaseUrl ?? current.publicBaseUrl ?? '').trim(),
        smtp: {
            host: smtpHost,
            port: smtpPort,
            secure: smtpPort === 465 ? true : Boolean(nextConfig?.smtp?.secure ?? current.smtp.secure),
            rejectUnauthorized: Boolean(nextConfig?.smtp?.rejectUnauthorized ?? current.smtp.rejectUnauthorized),
            user: String(nextConfig?.smtp?.user ?? current.smtp.user).trim(),
            pass: resolvedPass
        },
        from: {
            name: fromName,
            address: fromAddress
        },
        reports: updatedReports
    };

    writeJsonAtomic(CONFIG_PATH, sanitized);
    return sanitized;
}

function updateReportRunStatus(reportId, statusUpdate) {
    try {
        const current = loadEmailConfig();
        const target = current.reports.find((r) => r.id === reportId);
        if (!target) return;
        Object.assign(target, statusUpdate);
        writeJsonAtomic(CONFIG_PATH, current);
    } catch (err) {
        console.error('[EMAIL CONFIG] Failed to persist run status:', err.message);
    }
}

function getPublicEmailConfig() {
    const cfg = loadEmailConfig();
    return {
        ...cfg,
        smtp: {
            ...cfg.smtp,
            pass: cfg.smtp.pass ? '********' : '',
            hasPassword: Boolean(cfg.smtp.pass)
        }
    };
}

function createTransporter(smtpConfig) {
    const port = Number(smtpConfig.port) || 25;
    const secure = port === 465 ? true : Boolean(smtpConfig.secure);
    const transportOptions = {
        host: smtpConfig.host,
        port,
        secure,
        connectionTimeout: 15000,
        greetingTimeout: 15000,
        socketTimeout: 60000,
        tls: {
            rejectUnauthorized: Boolean(smtpConfig.rejectUnauthorized)
        }
    };

    if (smtpConfig.user && smtpConfig.pass) {
        transportOptions.auth = {
            user: smtpConfig.user,
            pass: smtpConfig.pass
        };
    }

    return nodemailer.createTransport(transportOptions);
}

function getAgingHundredBucket(days) {
    const start = Math.floor(days / 100) * 100;
    return `${start}-${start + 99}`;
}

function calculateDaysSince(dateValue, now = new Date()) {
    if (!dateValue) return null;
    const ms = new Date(dateValue).getTime();
    if (isNaN(ms)) return null;
    return Math.floor((now.getTime() - ms) / (1000 * 60 * 60 * 24));
}

function normalizeText(value, fallback = 'UNKNOWN') {
    const s = String(value ?? '').trim();
    return s || fallback;
}

/**
 * Pure aggregation helper (kept for unit testing & compatibility)
 */
function aggregateAging300Rows(records, { thresholdDays = 300, now = new Date() } = {}) {
    const bucketSet = new Set();
    const bucketStarts = new Map();
    const groupMap = new Map();
    const detailRows = [];

    for (const row of records) {
        const birthDays = calculateDaysSince(row.birth_date, now);
        if (birthDays === null || birthDays <= thresholdDays) continue;

        const bucketStart = Math.floor(birthDays / 100) * 100;
        const bucketLabel = `${bucketStart}-${bucketStart + 99}`;
        bucketSet.add(bucketLabel);
        bucketStarts.set(bucketLabel, bucketStart);

        const modelNumber = normalizeText(row.model_number, 'UNKNOWN');
        const family = normalizeText(row.family_text, 'UNASSIGNED');
        const key = `${modelNumber}||${family}`;

        if (!groupMap.has(key)) {
            groupMap.set(key, {
                model_number: modelNumber,
                family,
                buckets: {},
                grand_total: 0
            });
        }
        const entry = groupMap.get(key);
        entry.buckets[bucketLabel] = (entry.buckets[bucketLabel] || 0) + 1;
        entry.grand_total += 1;

        detailRows.push({
            serial_number: row.serial_number || '',
            model_number: modelNumber,
            family,
            revision: row.revision || '',
            batch_id: row.batch_id || '',
            process_status: row.process_status || '',
            pick_status: row.pick_status || 'AVAILABLE',
            birth_date: row.birth_date || null,
            birth_age_days: birthDays,
            aging_bucket: bucketLabel,
            scanned_at: row.scanned_at || null,
            hu_id: row['handling_unit.hu_id'] || row.handling_unit?.hu_id || row.hu_id || '',
            compartment_number: row['compartment.compartment_number'] ?? row.compartment?.compartment_number ?? row.compartment_number ?? ''
        });
    }

    const buckets = Array.from(bucketSet).sort((a, b) => (bucketStarts.get(a) || 0) - (bucketStarts.get(b) || 0));
    const summaryRows = Array.from(groupMap.values()).sort((a, b) => {
        const mCmp = a.model_number.localeCompare(b.model_number);
        if (mCmp !== 0) return mCmp;
        return a.family.localeCompare(b.family);
    });

    const bucketTotals = {};
    let grandTotal = 0;
    for (const b of buckets) bucketTotals[b] = 0;
    for (const r of summaryRows) {
        grandTotal += r.grand_total;
        for (const b of buckets) bucketTotals[b] += r.buckets[b] || 0;
    }

    detailRows.sort((a, b) => b.birth_age_days - a.birth_age_days);
    return { thresholdDays, buckets, summaryRows, bucketTotals, grandTotal, detailRows };
}

function aggregateWipDumpRows(records, { now = new Date() } = {}) {
    const groupMap = new Map();
    const detailRows = [];

    for (const row of records) {
        const family = normalizeText(row.family_text, 'UNASSIGNED');
        const modelNumber = normalizeText(row.model_number, 'UNKNOWN');
        const key = `${family}||${modelNumber}`;

        if (!groupMap.has(key)) {
            groupMap.set(key, { family, model_number: modelNumber, serial_count: 0 });
        }
        groupMap.get(key).serial_count += 1;

        const birthDays = calculateDaysSince(row.birth_date, now);
        detailRows.push({
            serial_number: row.serial_number || '',
            family,
            model_number: modelNumber,
            revision: row.revision || '',
            batch_id: row.batch_id || '',
            process_status: row.process_status || '',
            pick_status: row.pick_status || 'AVAILABLE',
            birth_date: row.birth_date || null,
            birth_age_days: birthDays !== null ? birthDays : '',
            scanned_at: row.scanned_at || null,
            hu_id: row['handling_unit.hu_id'] || row.handling_unit?.hu_id || row.hu_id || '',
            compartment_number: row['compartment.compartment_number'] ?? row.compartment?.compartment_number ?? row.compartment_number ?? ''
        });
    }

    const summaryRows = Array.from(groupMap.values()).sort((a, b) => {
        const fCmp = a.family.localeCompare(b.family);
        if (fCmp !== 0) return fCmp;
        return a.model_number.localeCompare(b.model_number);
    });
    const grandTotal = summaryRows.reduce((acc, r) => acc + r.serial_count, 0);
    return { summaryRows, grandTotal, detailRows };
}

/**
 * Fast SQL GROUP BY summary for Report 1 — handles 10 lakh+ rows in milliseconds
 */
async function fetchAging300Summary(thresholdDays = 300, now = new Date()) {
    const dialect = db.sequelize.getDialect();
    let rows;

    if (dialect === 'postgres') {
        const sql = `
            SELECT
                COALESCE(NULLIF(TRIM("model_number"), ''), 'UNKNOWN') AS model_number,
                COALESCE(NULLIF(TRIM("family_text"), ''), 'UNASSIGNED') AS family,
                (FLOOR(FLOOR(EXTRACT(EPOCH FROM (:now::timestamptz - "birth_date")) / 86400) / 100) * 100)::int AS bucket_start,
                COUNT(*)::int AS cnt
            FROM "put"
            WHERE "pick_status" IN ('AVAILABLE', 'HOLD')
              AND "birth_date" IS NOT NULL
              AND FLOOR(EXTRACT(EPOCH FROM (:now::timestamptz - "birth_date")) / 86400) > :thresholdDays
            GROUP BY 1, 2, 3
            ORDER BY 1 ASC, 2 ASC, 3 ASC
        `;
        rows = await db.sequelize.query(sql, {
            replacements: { now: now.toISOString(), thresholdDays },
            type: db.Sequelize.QueryTypes.SELECT
        });
    } else {
        const cutoff = new Date(now.getTime() - thresholdDays * 86400000);
        const recs = await db.put.findAll({
            where: { pick_status: { [Op.in]: ['AVAILABLE', 'HOLD'] }, birth_date: { [Op.ne]: null, [Op.lt]: cutoff } },
            attributes: ['model_number', 'family_text', 'birth_date'],
            raw: true
        });
        return aggregateAging300Rows(recs, { thresholdDays, now });
    }

    const bucketSet = new Set();
    const bucketStarts = new Map();
    const groupMap = new Map();

    for (const r of rows) {
        const bStart = Number(r.bucket_start);
        const bLabel = `${bStart}-${bStart + 99}`;
        const cnt = Number(r.cnt) || 0;
        bucketSet.add(bLabel);
        bucketStarts.set(bLabel, bStart);

        const key = `${r.model_number}||${r.family}`;
        if (!groupMap.has(key)) {
            groupMap.set(key, {
                model_number: r.model_number,
                family: r.family,
                buckets: {},
                grand_total: 0
            });
        }
        const entry = groupMap.get(key);
        entry.buckets[bLabel] = (entry.buckets[bLabel] || 0) + cnt;
        entry.grand_total += cnt;
    }

    const buckets = Array.from(bucketSet).sort((a, b) => (bucketStarts.get(a) || 0) - (bucketStarts.get(b) || 0));
    const summaryRows = Array.from(groupMap.values()).sort((a, b) => {
        const mCmp = a.model_number.localeCompare(b.model_number);
        if (mCmp !== 0) return mCmp;
        return a.family.localeCompare(b.family);
    });

    const bucketTotals = {};
    let grandTotal = 0;
    for (const b of buckets) bucketTotals[b] = 0;
    for (const r of summaryRows) {
        grandTotal += r.grand_total;
        for (const b of buckets) bucketTotals[b] += r.buckets[b] || 0;
    }

    return { thresholdDays, buckets, summaryRows, bucketTotals, grandTotal };
}

/**
 * Fast SQL GROUP BY summary for Report 2 — handles 10 lakh+ rows in milliseconds
 */
async function fetchWipDumpSummary() {
    const dialect = db.sequelize.getDialect();
    if (dialect === 'postgres') {
        const sql = `
            SELECT
                COALESCE(NULLIF(TRIM("family_text"), ''), 'UNASSIGNED') AS family,
                COALESCE(NULLIF(TRIM("model_number"), ''), 'UNKNOWN') AS model_number,
                COUNT(*)::int AS serial_count
            FROM "put"
            WHERE "pick_status" IN ('AVAILABLE', 'HOLD')
            GROUP BY 1, 2
            ORDER BY 1 ASC, 2 ASC
        `;
        const rows = await db.sequelize.query(sql, { type: db.Sequelize.QueryTypes.SELECT });
        const summaryRows = rows.map((r) => ({
            family: r.family,
            model_number: r.model_number,
            serial_count: Number(r.serial_count) || 0
        }));
        const grandTotal = summaryRows.reduce((acc, r) => acc + r.serial_count, 0);
        return { summaryRows, grandTotal };
    }

    const recs = await db.put.findAll({
        where: { pick_status: { [Op.in]: ['AVAILABLE', 'HOLD'] } },
        attributes: ['model_number', 'family_text'],
        raw: true
    });
    return aggregateWipDumpRows(recs);
}

/**
 * Stream rows to an Excel .xlsx file on disk using WorkbookWriter + keyset pagination.
 * Auto-splits Serial Details into multiple sheets at 1,000,000 rows per sheet.
 * Constant low RAM even for 10 lakh+ rows.
 */
async function streamReportWorkbookToFile({ reportId, agg, filePath, thresholdDays = 300, now = new Date() }) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const workbook = new ExcelJS.stream.xlsx.WorkbookWriter({
        filename: filePath,
        useStyles: true,
        useSharedStrings: false
    });

    const isAging = reportId === 'aging_300_plus';
    const headerFill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFCFE2F3' } };
    const totalFill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE8F1FA' } };
    const thinBorder = {
        top: { style: 'thin' }, left: { style: 'thin' },
        bottom: { style: 'thin' }, right: { style: 'thin' }
    };

    // Sheet 1: Summary pivot
    const summarySheet = workbook.addWorksheet(isAging ? 'Aging Summary' : 'WIP Summary');
    if (isAging) {
        const headers = ['MODEL NUMBER', 'FAMILY', ...agg.buckets, 'Grand Total'];
        summarySheet.columns = headers.map((_, i) => ({ width: i === 0 ? 24 : i === 1 ? 18 : 13 }));
        const hRow = summarySheet.addRow(headers);
        hRow.eachCell((cell) => {
            cell.font = { bold: true };
            cell.fill = headerFill;
            cell.alignment = { horizontal: 'center', vertical: 'middle' };
            cell.border = thinBorder;
        });
        hRow.commit();

        for (const r of agg.summaryRows) {
            const row = summarySheet.addRow([
                r.model_number,
                r.family,
                ...agg.buckets.map((b) => r.buckets[b] || ''),
                r.grand_total
            ]);
            row.eachCell((cell, colNum) => {
                cell.alignment = { horizontal: 'center' };
                if (colNum <= 2 || colNum === headers.length) cell.font = { bold: true };
                cell.border = thinBorder;
            });
            row.commit();
        }

        if (agg.summaryRows.length > 0) {
            const totalRow = summarySheet.addRow([
                'Grand Total',
                '',
                ...agg.buckets.map((b) => agg.bucketTotals[b] || 0),
                agg.grandTotal
            ]);
            totalRow.eachCell((cell) => {
                cell.font = { bold: true };
                cell.fill = totalFill;
                cell.alignment = { horizontal: 'center' };
                cell.border = thinBorder;
            });
            totalRow.commit();
        }
    } else {
        summarySheet.columns = [{ width: 20 }, { width: 24 }, { width: 22 }];
        const hRow = summarySheet.addRow(['FAMILY', 'MODEL NUMBER', 'Count of SERIAL NUMBER']);
        hRow.eachCell((cell) => {
            cell.font = { bold: true };
            cell.fill = headerFill;
            cell.alignment = { horizontal: 'center', vertical: 'middle' };
            cell.border = thinBorder;
        });
        hRow.commit();

        for (const r of agg.summaryRows) {
            const row = summarySheet.addRow([r.family, r.model_number, r.serial_count]);
            row.eachCell((cell, colNum) => {
                cell.alignment = { horizontal: 'center' };
                if (colNum === 1) cell.font = { bold: true };
                cell.border = thinBorder;
            });
            row.commit();
        }

        if (agg.summaryRows.length > 0) {
            const totalRow = summarySheet.addRow(['Grand Total', '', agg.grandTotal]);
            totalRow.eachCell((cell) => {
                cell.font = { bold: true };
                cell.fill = totalFill;
                cell.alignment = { horizontal: 'center' };
                cell.border = thinBorder;
            });
            totalRow.commit();
        }
    }
    summarySheet.commit();

    // Sheet 2+: Serial Details (auto-split at 1,000,000 rows per sheet)
    const createDetailSheet = (sheetIndex) => {
        const name = sheetIndex === 1 ? 'Serial Details' : `Serial Details ${sheetIndex}`;
        const ws = workbook.addWorksheet(name);
        ws.columns = isAging
            ? [
                { header: 'Serial Number', key: 'serial_number', width: 22 },
                { header: 'Model Number', key: 'model_number', width: 22 },
                { header: 'Family', key: 'family', width: 16 },
                { header: 'Revision', key: 'revision', width: 12 },
                { header: 'Batch ID', key: 'batch_id', width: 16 },
                { header: 'Process Status', key: 'process_status', width: 15 },
                { header: 'Pick Status', key: 'pick_status', width: 13 },
                { header: 'Birth Date', key: 'birth_date', width: 20 },
                { header: 'Birth Age (Days)', key: 'birth_age_days', width: 16 },
                { header: 'Aging Bucket', key: 'aging_bucket', width: 14 },
                { header: 'HU / Bin ID', key: 'hu_id', width: 16 },
                { header: 'Compartment', key: 'compartment_number', width: 13 },
                { header: 'PUT Scanned At', key: 'scanned_at', width: 20 }
            ]
            : [
                { header: 'Serial Number', key: 'serial_number', width: 22 },
                { header: 'Family', key: 'family', width: 16 },
                { header: 'Model Number', key: 'model_number', width: 22 },
                { header: 'Revision', key: 'revision', width: 12 },
                { header: 'Batch ID', key: 'batch_id', width: 16 },
                { header: 'Process Status', key: 'process_status', width: 15 },
                { header: 'Pick Status', key: 'pick_status', width: 13 },
                { header: 'Birth Date', key: 'birth_date', width: 20 },
                { header: 'Birth Age (Days)', key: 'birth_age_days', width: 16 },
                { header: 'HU / Bin ID', key: 'hu_id', width: 16 },
                { header: 'Compartment', key: 'compartment_number', width: 13 },
                { header: 'PUT Scanned At', key: 'scanned_at', width: 20 }
            ];
        ws.getRow(1).eachCell((cell) => {
            cell.font = { bold: true };
            cell.fill = headerFill;
        });
        ws.getRow(1).commit();
        return ws;
    };

    let sheetIndex = 1;
    let rowsInCurrentSheet = 0;
    let detailSheet = createDetailSheet(sheetIndex);
    let lastId = 0;
    let totalWritten = 0;

    const cutoffDate = isAging ? new Date(now.getTime() - thresholdDays * 86400000) : null;

    while (true) {
        const whereClause = {
            pick_status: { [Op.in]: ['AVAILABLE', 'HOLD'] },
            id: { [Op.gt]: lastId }
        };
        if (isAging) {
            whereClause.birth_date = { [Op.ne]: null, [Op.lt]: cutoffDate };
        }

        const batch = await db.put.findAll({
            where: whereClause,
            attributes: [
                'id',
                'serial_number',
                'model_number',
                'family_text',
                'revision',
                'batch_id',
                'process_status',
                'pick_status',
                'birth_date',
                'scanned_at'
            ],
            include: [
                { model: db.handling_unit, attributes: ['hu_id'], required: false },
                { model: db.compartment, attributes: ['compartment_number'], required: false }
            ],
            order: [['id', 'ASC']],
            limit: STREAM_BATCH_SIZE,
            raw: true,
            nest: false
        });

        if (!batch || batch.length === 0) break;

        for (const r of batch) {
            lastId = r.id;
            const birthDays = calculateDaysSince(r.birth_date, now);
            if (isAging && (birthDays === null || birthDays <= thresholdDays)) continue;

            if (rowsInCurrentSheet >= MAX_ROWS_PER_SHEET) {
                detailSheet.commit();
                sheetIndex += 1;
                rowsInCurrentSheet = 0;
                detailSheet = createDetailSheet(sheetIndex);
            }

            const rowObj = {
                serial_number: r.serial_number || '',
                model_number: normalizeText(r.model_number, 'UNKNOWN'),
                family: normalizeText(r.family_text, 'UNASSIGNED'),
                revision: r.revision || '',
                batch_id: r.batch_id || '',
                process_status: r.process_status || '',
                pick_status: r.pick_status || 'AVAILABLE',
                birth_date: formatDateTimeDisplay(r.birth_date),
                birth_age_days: birthDays !== null ? birthDays : '',
                hu_id: r['handling_unit.hu_id'] || '',
                compartment_number: r['compartment.compartment_number'] ?? '',
                scanned_at: formatDateTimeDisplay(r.scanned_at)
            };
            if (isAging) {
                rowObj.aging_bucket = getAgingHundredBucket(birthDays);
            }

            detailSheet.addRow(rowObj).commit();
            rowsInCurrentSheet += 1;
            totalWritten += 1;
        }

        if (batch.length < STREAM_BATCH_SIZE) break;
    }

    detailSheet.commit();
    await workbook.commit();

    const stat = fs.statSync(filePath);
    return {
        filePath,
        fileSizeBytes: stat.size,
        fileSizeMb: stat.size / (1024 * 1024),
        sheetCount: sheetIndex,
        rowsWritten: totalWritten
    };
}

function buildLargeFileNoticeHtml({ fileName, fileSizeMb, downloadUrl, filePath, sheetCount }) {
    const sheetNote = sheetCount > 1
        ? ` (split across ${sheetCount} sheets due to Excel's 1M row-per-sheet limit)`
        : '';
    return `<div style="margin-top:14px;padding:12px 14px;border:1px solid #f59e0b;background-color:#fffbeb;border-radius:6px;font-size:12.5px;color:#78350f;">
  <strong>Large Excel Report (${fileSizeMb.toFixed(2)} MB)</strong>${escapeHtml(sheetNote)}<br/>
  The Excel file exceeds the ${MAX_ATTACHMENT_MB} MB email attachment limit, so it was saved on the server instead of attached directly.<br/>
  ${downloadUrl ? `<div style="margin-top:8px;"><a href="${escapeHtml(downloadUrl)}" style="display:inline-block;padding:6px 14px;background-color:#2563eb;color:#ffffff;text-decoration:none;border-radius:4px;font-weight:bold;">Download ${escapeHtml(fileName)}</a></div>` : ''}
  <div style="margin-top:6px;font-size:11px;color:#92400e;">Server path: <code>${escapeHtml(filePath)}</code> (available for ${FILE_RETENTION_DAYS} days)</div>
</div>`;
}

function buildFooterHtml(attached = true) {
    const note = attached
        ? 'Note: Complete serial number details are attached in the Excel report.'
        : 'Note: Complete serial number details are available via the download link above.';
    return `<p style="margin-top:14px;font-size:11px;color:#666666;">${note}<br/><strong>This is a system-generated email. Please do not reply to this email.</strong></p>`;
}

function buildAging300Html(agg, extraNoticeHtml = '', attached = true) {
    const headerCols = ['MODEL NUMBER', 'FAMILY', ...agg.buckets, 'Grand Total'];
    const thStyle = 'background-color:#cfe2f3;color:#000000;font-weight:bold;border:1px solid #999999;padding:6px 10px;text-align:center;font-size:12px;white-space:nowrap;';
    const totalStyle = 'background-color:#e8f1fa;border:1px solid #999999;padding:6px 10px;text-align:center;font-size:12px;font-weight:bold;color:#000000;';
    const reportDateLabel = formatLongDate(new Date());

    let tableBody = '';
    if (agg.summaryRows.length === 0) {
        tableBody = `<tr><td colspan="${headerCols.length}" style="border:1px solid #999999;padding:12px;text-align:center;font-size:12px;">No AVAILABLE or HOLD serial numbers found with birth aging above ${agg.thresholdDays} days.</td></tr>`;
    } else {
        agg.summaryRows.forEach((row, idx) => {
            const bg = idx % 2 === 1 ? '#f8fafc' : '#ffffff';
            const tdTextStyle = `background-color:${bg};border:1px solid #999999;padding:5px 10px;text-align:center;font-size:12px;font-weight:bold;color:#000000;`;
            const tdNumStyle = `background-color:${bg};border:1px solid #999999;padding:5px 10px;text-align:center;font-size:12px;color:#000000;`;
            const bucketCells = agg.buckets
                .map((b) => `<td style="${tdNumStyle}">${row.buckets[b] ? fmtNum(row.buckets[b]) : ''}</td>`)
                .join('');
            tableBody += `<tr>
                <td style="${tdTextStyle}">${escapeHtml(row.model_number)}</td>
                <td style="${tdTextStyle}">${escapeHtml(row.family)}</td>
                ${bucketCells}
                <td style="${tdNumStyle}font-weight:bold;">${fmtNum(row.grand_total)}</td>
            </tr>`;
        });
        const totalBucketCells = agg.buckets
            .map((b) => `<td style="${totalStyle}">${fmtNum(agg.bucketTotals[b] || 0)}</td>`)
            .join('');
        tableBody += `<tr>
            <td style="${totalStyle}" colspan="2">Grand Total</td>
            ${totalBucketCells}
            <td style="${totalStyle}">${fmtNum(agg.grandTotal)}</td>
        </tr>`;
    }

    return `<!DOCTYPE html>
<html>
<body style="font-family:Calibri,Arial,sans-serif;font-size:13px;color:#111111;">
  <p>Hi Team,</p>
  <p>Please refer to the Adapter Kanban above ${agg.thresholdDays} days aging report below.</p>
  <p style="margin:8px 0 6px;padding:6px 10px;background-color:#f1f5f9;border-left:3px solid #2563eb;font-size:12px;color:#1e293b;display:inline-block;">
    <strong>Report Date:</strong> ${escapeHtml(reportDateLabel)} &nbsp;|&nbsp;
    <strong>Total Serials (&gt;${agg.thresholdDays}d):</strong> ${fmtNum(agg.grandTotal)} &nbsp;|&nbsp;
    <strong>Groups:</strong> ${fmtNum(agg.summaryRows.length)}
  </p>
  <table cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin-top:6px;min-width:520px;">
    <thead>
      <tr>${headerCols.map((c) => `<th style="${thStyle}">${escapeHtml(c)}</th>`).join('')}</tr>
    </thead>
    <tbody>
      ${tableBody}
    </tbody>
  </table>
  ${extraNoticeHtml}
  ${buildFooterHtml(attached)}
</body>
</html>`;
}

function buildWipDumpHtml(agg, reportDate = new Date(), extraNoticeHtml = '', attached = true) {
    const longDate = formatLongDate(reportDate);
    const thStyle = 'background-color:#cfe2f3;color:#000000;font-weight:bold;border:1px solid #999999;padding:6px 12px;text-align:center;font-size:12px;white-space:nowrap;';
    const totalStyle = 'background-color:#e8f1fa;border:1px solid #999999;padding:6px 12px;text-align:center;font-size:12px;font-weight:bold;color:#000000;';

    let tableBody = '';
    if (agg.summaryRows.length === 0) {
        tableBody = `<tr><td colspan="3" style="border:1px solid #999999;padding:12px;text-align:center;font-size:12px;">No AVAILABLE or HOLD serial numbers currently in stock.</td></tr>`;
    } else {
        let prevFamily = null;
        agg.summaryRows.forEach((row, idx) => {
            const bg = idx % 2 === 1 ? '#f8fafc' : '#ffffff';
            const tdFamilyStyle = `background-color:${bg};border:1px solid #999999;padding:5px 12px;text-align:center;font-size:12px;font-weight:bold;color:#000000;`;
            const tdStyle = `background-color:${bg};border:1px solid #999999;padding:5px 12px;text-align:center;font-size:12px;color:#000000;`;
            const displayFamily = row.family === prevFamily ? '' : row.family;
            prevFamily = row.family;
            tableBody += `<tr>
                <td style="${tdFamilyStyle}">${escapeHtml(displayFamily)}</td>
                <td style="${tdStyle}">${escapeHtml(row.model_number)}</td>
                <td style="${tdStyle}">${fmtNum(row.serial_count)}</td>
            </tr>`;
        });
        tableBody += `<tr>
            <td style="${totalStyle}" colspan="2">Grand Total</td>
            <td style="${totalStyle}">${fmtNum(agg.grandTotal)}</td>
        </tr>`;
    }

    return `<!DOCTYPE html>
<html>
<body style="font-family:Calibri,Arial,sans-serif;font-size:13px;color:#111111;">
  <p>Hi Team,</p>
  <p>Please refer to today's Adapter SFG Kanban WIP Dump (${escapeHtml(longDate)}) below.</p>
  <p style="margin:8px 0 6px;padding:6px 10px;background-color:#f1f5f9;border-left:3px solid #2563eb;font-size:12px;color:#1e293b;display:inline-block;">
    <strong>Report Date:</strong> ${escapeHtml(longDate)} &nbsp;|&nbsp;
    <strong>Total Available &amp; Hold Serials:</strong> ${fmtNum(agg.grandTotal)} &nbsp;|&nbsp;
    <strong>Groups:</strong> ${fmtNum(agg.summaryRows.length)}
  </p>
  <table cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin-top:6px;min-width:420px;">
    <thead>
      <tr>
        <th style="${thStyle}">FAMILY</th>
        <th style="${thStyle}">MODEL NUMBER</th>
        <th style="${thStyle}">Count of SERIAL NUMBER</th>
      </tr>
    </thead>
    <tbody>
      ${tableBody}
    </tbody>
  </table>
  ${extraNoticeHtml}
  ${buildFooterHtml(attached)}
</body>
</html>`;
}

function buildDownloadUrl(fileName, config) {
    const expiresAtMs = Date.now() + FILE_RETENTION_DAYS * 24 * 60 * 60 * 1000;
    const token = signDownloadToken(fileName, expiresAtMs);
    const base = config.publicBaseUrl
        ? config.publicBaseUrl.replace(/\/+$/, '')
        : `http://${process.env.SERVER_IP || 'localhost'}:${process.env.PORT || 5005}`;
    return `${base}/api/email-scheduler/download/${encodeURIComponent(fileName)}?token=${encodeURIComponent(token)}`;
}

async function generateReportPayload(reportConfig, { includeAttachment = true, config = null } = {}) {
    const now = new Date();
    const effectiveConfig = config || loadEmailConfig();

    if (reportConfig.id === 'aging_300_plus') {
        const thresholdDays = Math.max(1, parseInt(reportConfig.thresholdDays, 10) || 300);
        const agg = await fetchAging300Summary(thresholdDays, now);
        const baseSubject = (reportConfig.subject || `Adapter_Kanban Above ${thresholdDays} Days Aging Report`).trim();
        const subject = `${baseSubject} ${formatShortDate(now)}`;
        const fileName = `Adapter_Kanban_Above_${thresholdDays}_Days_Aging_Report_${formatFileDate(now)}.xlsx`;

        let fileInfo = null;
        let extraNoticeHtml = '';
        let attachFile = true;

        if (includeAttachment) {
            cleanupOldExportFiles();
            const filePath = path.join(EXPORT_DIR, fileName);
            fileInfo = await streamReportWorkbookToFile({
                reportId: reportConfig.id,
                agg,
                filePath,
                thresholdDays,
                now
            });
            if (fileInfo.fileSizeMb > MAX_ATTACHMENT_MB) {
                attachFile = false;
                extraNoticeHtml = buildLargeFileNoticeHtml({
                    fileName,
                    fileSizeMb: fileInfo.fileSizeMb,
                    downloadUrl: buildDownloadUrl(fileName, effectiveConfig),
                    filePath: fileInfo.filePath,
                    sheetCount: fileInfo.sheetCount
                });
            }
        }

        const html = buildAging300Html(agg, extraNoticeHtml, attachFile);
        return {
            reportId: reportConfig.id,
            subject,
            html,
            fileName,
            filePath: fileInfo?.filePath || null,
            fileSizeMb: fileInfo?.fileSizeMb || 0,
            sheetCount: fileInfo?.sheetCount || 1,
            attached: attachFile && Boolean(fileInfo),
            rowCount: agg.grandTotal,
            summaryGroupCount: agg.summaryRows.length,
            generatedAt: now.toISOString()
        };
    }

    if (reportConfig.id === 'wip_dump_all') {
        const agg = await fetchWipDumpSummary();
        const baseSubject = (reportConfig.subject || 'Adapter_SFG_Kanban_WIP_Dump').trim();
        const subject = `${baseSubject} ${formatShortDate(now)}`;
        const fileName = `Adapter_SFG_Kanban_WIP_Dump_${formatFileDate(now)}.xlsx`;

        let fileInfo = null;
        let extraNoticeHtml = '';
        let attachFile = true;

        if (includeAttachment) {
            cleanupOldExportFiles();
            const filePath = path.join(EXPORT_DIR, fileName);
            fileInfo = await streamReportWorkbookToFile({
                reportId: reportConfig.id,
                agg,
                filePath,
                now
            });
            if (fileInfo.fileSizeMb > MAX_ATTACHMENT_MB) {
                attachFile = false;
                extraNoticeHtml = buildLargeFileNoticeHtml({
                    fileName,
                    fileSizeMb: fileInfo.fileSizeMb,
                    downloadUrl: buildDownloadUrl(fileName, effectiveConfig),
                    filePath: fileInfo.filePath,
                    sheetCount: fileInfo.sheetCount
                });
            }
        }

        const html = buildWipDumpHtml(agg, now, extraNoticeHtml, attachFile);
        return {
            reportId: reportConfig.id,
            subject,
            html,
            fileName,
            filePath: fileInfo?.filePath || null,
            fileSizeMb: fileInfo?.fileSizeMb || 0,
            sheetCount: fileInfo?.sheetCount || 1,
            attached: attachFile && Boolean(fileInfo),
            rowCount: agg.grandTotal,
            summaryGroupCount: agg.summaryRows.length,
            generatedAt: now.toISOString()
        };
    }

    throw new Error(`Unknown report ID: ${reportConfig.id}`);
}

async function previewScheduledReport(reportId) {
    const config = loadEmailConfig();
    const reportConfig = config.reports.find((r) => r.id === reportId);
    if (!reportConfig) {
        throw new Error(`Report "${reportId}" not found.`);
    }
    return generateReportPayload(reportConfig, { includeAttachment: false, config });
}

async function sendScheduledReport(reportId, { triggeredBy = 'CRON', ignoreDisabled = false } = {}) {
    const config = loadEmailConfig();
    const reportConfig = config.reports.find((r) => r.id === reportId);
    if (!reportConfig) {
        throw new Error(`Report "${reportId}" not found.`);
    }

    if (!ignoreDisabled && (!config.enabled || !reportConfig.enabled)) {
        return { skipped: true, reason: 'Report or global email scheduler is disabled.' };
    }

    const toList = normalizeEmailList(reportConfig.to);
    const ccList = normalizeEmailList(reportConfig.cc);
    if (toList.length === 0) {
        const errMsg = 'No "To" recipients configured for this report.';
        updateReportRunStatus(reportId, {
            lastRunAt: new Date().toISOString(),
            lastStatus: 'FAILED',
            lastError: errMsg,
            lastTriggeredBy: triggeredBy
        });
        throw new Error(errMsg);
    }

    if (inFlightReports.has(reportId)) {
        throw new Error(`Report "${reportConfig.name}" is already being generated and sent. Please wait a moment.`);
    }

    inFlightReports.add(reportId);
    let tempAttachedFilePath = null;
    try {
        const payload = await generateReportPayload(reportConfig, { includeAttachment: true, config });
        if (payload.attached && payload.filePath) {
            tempAttachedFilePath = payload.filePath;
        }
        const transporter = createTransporter(config.smtp);

        const fromHeader = config.from.name
            ? `"${config.from.name.replace(/"/g, '')}" <${config.from.address}>`
            : config.from.address;

        const mailOptions = {
            from: fromHeader,
            to: toList.join(', '),
            cc: ccList.length > 0 ? ccList.join(', ') : undefined,
            subject: payload.subject,
            html: payload.html
        };

        if (payload.attached && payload.filePath) {
            mailOptions.attachments = [
                {
                    filename: payload.fileName,
                    path: payload.filePath,
                    contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
                }
            ];
        }

        const info = await transporter.sendMail(mailOptions);

        updateReportRunStatus(reportId, {
            lastRunAt: new Date().toISOString(),
            lastStatus: 'SUCCESS',
            lastError: null,
            lastRowCount: payload.rowCount,
            lastTriggeredBy: triggeredBy
        });

        const deliveryNote = payload.attached
            ? `attached (${payload.fileSizeMb.toFixed(2)} MB)`
            : `download link (${payload.fileSizeMb.toFixed(2)} MB, ${payload.sheetCount} sheet(s))`;
        console.log(
            `[EMAIL SCHEDULER] Sent "${reportConfig.name}" (${payload.rowCount} serials, ${deliveryNote}) to ${toList.length} recipient(s) [msgId: ${info.messageId}].`
        );

        return {
            success: true,
            reportId,
            subject: payload.subject,
            rowCount: payload.rowCount,
            fileName: payload.fileName,
            fileSizeMb: Number(payload.fileSizeMb.toFixed(2)),
            attached: payload.attached,
            sheetCount: payload.sheetCount,
            to: toList,
            cc: ccList,
            messageId: info.messageId
        };
    } catch (err) {
        updateReportRunStatus(reportId, {
            lastRunAt: new Date().toISOString(),
            lastStatus: 'FAILED',
            lastError: err.message || String(err),
            lastTriggeredBy: triggeredBy
        });
        console.error(`[EMAIL SCHEDULER] Failed to send "${reportConfig.name}":`, err.message);
        throw err;
    } finally {
        // Delete temp .xlsx immediately once attached & sent (keep >15 MB files for download links)
        if (tempAttachedFilePath) {
            try {
                if (fs.existsSync(tempAttachedFilePath)) {
                    fs.unlinkSync(tempAttachedFilePath);
                }
            } catch {
                // ignore cleanup errors
            }
        }
        inFlightReports.delete(reportId);
    }
}

async function verifySmtpConnection() {
    const config = loadEmailConfig();
    const transporter = createTransporter(config.smtp);
    await transporter.verify();
    return {
        success: true,
        host: config.smtp.host,
        port: config.smtp.port,
        secure: config.smtp.secure
    };
}

module.exports = {
    CONFIG_PATH,
    EXPORT_DIR,
    MAX_ATTACHMENT_MB,
    MAX_ROWS_PER_SHEET,
    loadEmailConfig,
    saveEmailConfig,
    getPublicEmailConfig,
    generateReportPayload,
    previewScheduledReport,
    sendScheduledReport,
    verifySmtpConnection,
    verifyDownloadToken,
    signDownloadToken,
    _internals: {
        aggregateAging300Rows,
        aggregateWipDumpRows,
        normalizeEmailList,
        normalizeSendTime,
        getAgingHundredBucket,
        formatShortDate,
        formatLongDate,
        buildLargeFileNoticeHtml
    }
};
