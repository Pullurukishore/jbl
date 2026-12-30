const fs = require('fs');
const path = require('path');
const ExcelJS = require('exceljs');
const nodemailer = require('nodemailer');
const { Op } = require('sequelize');
const db = require('../models');

const CONFIG_PATH = path.join(__dirname, '..', 'config', 'email.config.json');

const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const DEFAULT_CONFIG = {
    enabled: true,
    timezone: 'Asia/Kolkata',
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
            description: 'Daily summary & Excel dump of AVAILABLE serial numbers with birth aging above the configured days threshold.',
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
            description: 'Daily summary & Excel dump of all AVAILABLE serial numbers grouped by Family and Model Number.',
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
    return d.toISOString().replace('T', ' ').slice(0, 19);
}

function escapeHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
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
            fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
            fs.writeFileSync(CONFIG_PATH, JSON.stringify(DEFAULT_CONFIG, null, 2), 'utf8');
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

        // Retain any extra custom reports added directly to the JSON file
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

    // Preserve existing password if UI sends masked placeholder or leaves untouched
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
        smtp: {
            host: smtpHost,
            port: smtpPort,
            secure: Boolean(nextConfig?.smtp?.secure ?? current.smtp.secure),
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

    fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(sanitized, null, 2), 'utf8');
    return sanitized;
}

function updateReportRunStatus(reportId, statusUpdate) {
    try {
        const current = loadEmailConfig();
        const target = current.reports.find((r) => r.id === reportId);
        if (!target) return;
        Object.assign(target, statusUpdate);
        fs.writeFileSync(CONFIG_PATH, JSON.stringify(current, null, 2), 'utf8');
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
    // Port 465 always requires implicit SSL/TLS
    const secure = port === 465 ? true : Boolean(smtpConfig.secure);
    const transportOptions = {
        host: smtpConfig.host,
        port,
        secure,
        connectionTimeout: 15000,
        greetingTimeout: 15000,
        socketTimeout: 30000,
        tls: {
            rejectUnauthorized: Boolean(smtpConfig.rejectUnauthorized)
        }
    };

    // Only include auth when credentials are actually provided (required for unauthenticated corporate relays)
    if (smtpConfig.user && smtpConfig.pass) {
        transportOptions.auth = {
            user: smtpConfig.user,
            pass: smtpConfig.pass
        };
    }

    return nodemailer.createTransport(transportOptions);
}

/**
 * Determine 100-day bucket label for birth aging (e.g., 300-399, 400-499, 500-599, 700-799).
 */
function getAgingHundredBucket(days) {
    const start = Math.floor(days / 100) * 100;
    const end = start + 99;
    return `${start}-${end}`;
}

function calculateDaysSince(dateValue, now = new Date()) {
    if (!dateValue) return null;
    const ms = new Date(dateValue).getTime();
    if (isNaN(ms)) return null;
    const diffMs = now.getTime() - ms;
    return Math.floor(diffMs / (1000 * 60 * 60 * 24));
}

function normalizeText(value, fallback = 'UNKNOWN') {
    const s = String(value ?? '').trim();
    return s || fallback;
}

/**
 * Pure aggregation helper for Report 1: AVAILABLE serial numbers with birth aging > thresholdDays.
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
            hu_id: row.handling_unit?.hu_id || row.hu_id || '',
            compartment_number: row.compartment?.compartment_number ?? row.compartment_number ?? ''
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
        for (const b of buckets) {
            bucketTotals[b] += r.buckets[b] || 0;
        }
    }

    detailRows.sort((a, b) => b.birth_age_days - a.birth_age_days);

    return {
        thresholdDays,
        buckets,
        summaryRows,
        bucketTotals,
        grandTotal,
        detailRows
    };
}

/**
 * Pure aggregation helper for Report 2: all AVAILABLE serial numbers grouped by FAMILY & MODEL NUMBER.
 */
function aggregateWipDumpRows(records, { now = new Date() } = {}) {
    const groupMap = new Map();
    const detailRows = [];

    for (const row of records) {
        const family = normalizeText(row.family_text, 'UNASSIGNED');
        const modelNumber = normalizeText(row.model_number, 'UNKNOWN');
        const key = `${family}||${modelNumber}`;

        if (!groupMap.has(key)) {
            groupMap.set(key, {
                family,
                model_number: modelNumber,
                serial_count: 0
            });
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
            hu_id: row.handling_unit?.hu_id || row.hu_id || '',
            compartment_number: row.compartment?.compartment_number ?? row.compartment_number ?? ''
        });
    }

    const summaryRows = Array.from(groupMap.values()).sort((a, b) => {
        const fCmp = a.family.localeCompare(b.family);
        if (fCmp !== 0) return fCmp;
        return a.model_number.localeCompare(b.model_number);
    });

    const grandTotal = summaryRows.reduce((acc, r) => acc + r.serial_count, 0);

    return {
        summaryRows,
        grandTotal,
        detailRows
    };
}

async function fetchAvailablePutRecords({ requireBirthDate = false, birthCutoffDate = null } = {}) {
    const whereClause = {
        pick_status: 'AVAILABLE'
    };

    if (requireBirthDate) {
        whereClause.birth_date = birthCutoffDate
            ? { [Op.ne]: null, [Op.lt]: birthCutoffDate }
            : { [Op.ne]: null };
    }

    return db.put.findAll({
        where: whereClause,
        attributes: [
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
            {
                model: db.handling_unit,
                attributes: ['hu_id'],
                required: false
            },
            {
                model: db.compartment,
                attributes: ['compartment_number'],
                required: false
            }
        ],
        order: [['model_number', 'ASC'], ['serial_number', 'ASC']]
    });
}

function buildAging300Html(agg) {
    const headerCols = ['MODEL NUMBER', 'FAMILY', ...agg.buckets, 'Grand Total'];
    const thStyle = 'background-color:#cfe2f3;color:#000000;font-weight:bold;border:1px solid #999999;padding:5px 10px;text-align:center;font-size:12px;white-space:nowrap;';
    const tdTextStyle = 'border:1px solid #999999;padding:4px 10px;text-align:center;font-size:12px;font-weight:bold;color:#000000;';
    const tdNumStyle = 'border:1px solid #999999;padding:4px 10px;text-align:center;font-size:12px;color:#000000;';
    const totalStyle = 'background-color:#e8f1fa;border:1px solid #999999;padding:5px 10px;text-align:center;font-size:12px;font-weight:bold;color:#000000;';

    let tableBody = '';
    if (agg.summaryRows.length === 0) {
        tableBody = `<tr><td colspan="${headerCols.length}" style="${tdNumStyle}padding:12px;">No AVAILABLE serial numbers found with birth aging above ${agg.thresholdDays} days.</td></tr>`;
    } else {
        for (const row of agg.summaryRows) {
            const bucketCells = agg.buckets
                .map((b) => `<td style="${tdNumStyle}">${row.buckets[b] ? row.buckets[b] : ''}</td>`)
                .join('');
            tableBody += `<tr>
                <td style="${tdTextStyle}">${escapeHtml(row.model_number)}</td>
                <td style="${tdTextStyle}">${escapeHtml(row.family)}</td>
                ${bucketCells}
                <td style="${tdNumStyle}font-weight:bold;">${row.grand_total}</td>
            </tr>`;
        }
        const totalBucketCells = agg.buckets
            .map((b) => `<td style="${totalStyle}">${agg.bucketTotals[b] || 0}</td>`)
            .join('');
        tableBody += `<tr>
            <td style="${totalStyle}" colspan="2">Grand Total</td>
            ${totalBucketCells}
            <td style="${totalStyle}">${agg.grandTotal}</td>
        </tr>`;
    }

    return `<!DOCTYPE html>
<html>
<body style="font-family:Calibri,Arial,sans-serif;font-size:13px;color:#111111;">
  <p>Hi Team,</p>
  <p>Please refer the below Adapter above ${agg.thresholdDays} days aging report.</p>
  <table cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin-top:10px;min-width:520px;">
    <thead>
      <tr>${headerCols.map((c) => `<th style="${thStyle}">${escapeHtml(c)}</th>`).join('')}</tr>
    </thead>
    <tbody>
      ${tableBody}
    </tbody>
  </table>
  <p style="margin-top:14px;font-size:11px;color:#666666;">Note: Complete serial number details are attached in the Excel report.<br/><strong>This is a system-generated email. Please do not reply to this email.</strong></p>
</body>
</html>`;
}

function buildWipDumpHtml(agg, reportDate = new Date()) {
    const longDate = formatLongDate(reportDate);
    const thStyle = 'background-color:#cfe2f3;color:#000000;font-weight:bold;border:1px solid #999999;padding:5px 12px;text-align:center;font-size:12px;white-space:nowrap;';
    const tdFamilyStyle = 'border:1px solid #999999;padding:4px 12px;text-align:center;font-size:12px;font-weight:bold;color:#000000;';
    const tdStyle = 'border:1px solid #999999;padding:4px 12px;text-align:center;font-size:12px;color:#000000;';
    const totalStyle = 'background-color:#e8f1fa;border:1px solid #999999;padding:5px 12px;text-align:center;font-size:12px;font-weight:bold;color:#000000;';

    let tableBody = '';
    if (agg.summaryRows.length === 0) {
        tableBody = `<tr><td colspan="3" style="${tdStyle}padding:12px;">No AVAILABLE serial numbers currently in stock.</td></tr>`;
    } else {
        let prevFamily = null;
        for (const row of agg.summaryRows) {
            const displayFamily = row.family === prevFamily ? '' : row.family;
            prevFamily = row.family;
            tableBody += `<tr>
                <td style="${tdFamilyStyle}">${escapeHtml(displayFamily)}</td>
                <td style="${tdStyle}">${escapeHtml(row.model_number)}</td>
                <td style="${tdStyle}">${row.serial_count}</td>
            </tr>`;
        }
        tableBody += `<tr>
            <td style="${totalStyle}" colspan="2">Grand Total</td>
            <td style="${totalStyle}">${agg.grandTotal}</td>
        </tr>`;
    }

    return `<!DOCTYPE html>
<html>
<body style="font-family:Calibri,Arial,sans-serif;font-size:13px;color:#111111;">
  <p>Hi Team,</p>
  <p>Please refer the below Todays Adapter SFG kanban WIP Dump &nbsp;${escapeHtml(longDate)}</p>
  <table cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin-top:10px;min-width:420px;">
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
  <p style="margin-top:14px;font-size:11px;color:#666666;">Note: Complete serial number details are attached in the Excel report.<br/><strong>This is a system-generated email. Please do not reply to this email.</strong></p>
</body>
</html>`;
}

async function buildAging300WorkbookBuffer(agg) {
    const workbook = new ExcelJS.Workbook();
    workbook.creator = 'Jabil Kardex Adapter Validation';
    workbook.created = new Date();

    // Sheet 1: Summary Pivot
    const summarySheet = workbook.addWorksheet('Aging Summary');
    const summaryHeaders = ['MODEL NUMBER', 'FAMILY', ...agg.buckets, 'Grand Total'];
    const headerRow = summarySheet.addRow(summaryHeaders);
    headerRow.eachCell((cell) => {
        cell.font = { bold: true };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFCFE2F3' } };
        cell.alignment = { horizontal: 'center', vertical: 'middle' };
        cell.border = {
            top: { style: 'thin' }, left: { style: 'thin' },
            bottom: { style: 'thin' }, right: { style: 'thin' }
        };
    });

    for (const row of agg.summaryRows) {
        const values = [row.model_number, row.family, ...agg.buckets.map((b) => row.buckets[b] || ''), row.grand_total];
        const r = summarySheet.addRow(values);
        r.eachCell((cell, colNumber) => {
            cell.alignment = { horizontal: 'center' };
            if (colNumber <= 2 || colNumber === summaryHeaders.length) {
                cell.font = { bold: true };
            }
            cell.border = {
                top: { style: 'thin' }, left: { style: 'thin' },
                bottom: { style: 'thin' }, right: { style: 'thin' }
            };
        });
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
            cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE8F1FA' } };
            cell.alignment = { horizontal: 'center' };
            cell.border = {
                top: { style: 'thin' }, left: { style: 'thin' },
                bottom: { style: 'thin' }, right: { style: 'thin' }
            };
        });
    }

    summarySheet.columns = summaryHeaders.map((h, i) => ({ width: i === 0 ? 24 : i === 1 ? 18 : 13 }));

    // Sheet 2: Serial Details
    const detailSheet = workbook.addWorksheet('Serial Details');
    detailSheet.columns = [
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
    ];
    detailSheet.getRow(1).eachCell((cell) => {
        cell.font = { bold: true };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFCFE2F3' } };
    });

    for (const d of agg.detailRows) {
        detailSheet.addRow({
            ...d,
            birth_date: formatDateTimeDisplay(d.birth_date),
            scanned_at: formatDateTimeDisplay(d.scanned_at)
        });
    }

    return workbook.xlsx.writeBuffer();
}

async function buildWipDumpWorkbookBuffer(agg) {
    const workbook = new ExcelJS.Workbook();
    workbook.creator = 'Jabil Kardex Adapter Validation';
    workbook.created = new Date();

    // Sheet 1: Summary
    const summarySheet = workbook.addWorksheet('WIP Summary');
    const headerRow = summarySheet.addRow(['FAMILY', 'MODEL NUMBER', 'Count of SERIAL NUMBER']);
    headerRow.eachCell((cell) => {
        cell.font = { bold: true };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFCFE2F3' } };
        cell.alignment = { horizontal: 'center', vertical: 'middle' };
        cell.border = {
            top: { style: 'thin' }, left: { style: 'thin' },
            bottom: { style: 'thin' }, right: { style: 'thin' }
        };
    });

    for (const row of agg.summaryRows) {
        const r = summarySheet.addRow([row.family, row.model_number, row.serial_count]);
        r.eachCell((cell, colNumber) => {
            cell.alignment = { horizontal: 'center' };
            if (colNumber === 1) cell.font = { bold: true };
            cell.border = {
                top: { style: 'thin' }, left: { style: 'thin' },
                bottom: { style: 'thin' }, right: { style: 'thin' }
            };
        });
    }

    if (agg.summaryRows.length > 0) {
        const totalRow = summarySheet.addRow(['Grand Total', '', agg.grandTotal]);
        totalRow.eachCell((cell) => {
            cell.font = { bold: true };
            cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE8F1FA' } };
            cell.alignment = { horizontal: 'center' };
            cell.border = {
                top: { style: 'thin' }, left: { style: 'thin' },
                bottom: { style: 'thin' }, right: { style: 'thin' }
            };
        });
    }

    summarySheet.columns = [{ width: 20 }, { width: 24 }, { width: 22 }];

    // Sheet 2: Serial Details
    const detailSheet = workbook.addWorksheet('Serial Details');
    detailSheet.columns = [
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
    detailSheet.getRow(1).eachCell((cell) => {
        cell.font = { bold: true };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFCFE2F3' } };
    });

    for (const d of agg.detailRows) {
        detailSheet.addRow({
            ...d,
            birth_date: formatDateTimeDisplay(d.birth_date),
            scanned_at: formatDateTimeDisplay(d.scanned_at)
        });
    }

    return workbook.xlsx.writeBuffer();
}

async function generateReportPayload(reportConfig, { includeAttachment = true } = {}) {
    const now = new Date();

    if (reportConfig.id === 'aging_300_plus') {
        const thresholdDays = Math.max(1, parseInt(reportConfig.thresholdDays, 10) || 300);
        // Cutoff slightly looser so DB filters fast, exact day filter runs in aggregateAging300Rows
        const cutoff = new Date(now.getTime() - (thresholdDays * 24 * 60 * 60 * 1000));
        const records = await fetchAvailablePutRecords({ requireBirthDate: true, birthCutoffDate: cutoff });
        const agg = aggregateAging300Rows(records, { thresholdDays, now });
        const html = buildAging300Html(agg);
        const baseSubject = (reportConfig.subject || `Adapter_Kanban Above ${thresholdDays} Days Aging Report`).trim();
        const subject = `${baseSubject} ${formatShortDate(now)}`;
        const fileName = `Adapter_Kanban_Above_${thresholdDays}_Days_Aging_Report_${formatFileDate(now)}.xlsx`;
        const attachmentBuffer = includeAttachment ? await buildAging300WorkbookBuffer(agg) : null;

        return {
            reportId: reportConfig.id,
            subject,
            html,
            fileName,
            attachmentBuffer,
            rowCount: agg.grandTotal,
            summaryGroupCount: agg.summaryRows.length,
            generatedAt: now.toISOString()
        };
    }

    if (reportConfig.id === 'wip_dump_all') {
        const records = await fetchAvailablePutRecords({ requireBirthDate: false });
        const agg = aggregateWipDumpRows(records, { now });
        const html = buildWipDumpHtml(agg, now);
        const baseSubject = (reportConfig.subject || 'Adapter_SFG_Kanban_WIP_Dump').trim();
        const subject = `${baseSubject} ${formatShortDate(now)}`;
        const fileName = `Adapter_SFG_Kanban_WIP_Dump_${formatFileDate(now)}.xlsx`;
        const attachmentBuffer = includeAttachment ? await buildWipDumpWorkbookBuffer(agg) : null;

        return {
            reportId: reportConfig.id,
            subject,
            html,
            fileName,
            attachmentBuffer,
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
    return generateReportPayload(reportConfig, { includeAttachment: false });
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

    try {
        const payload = await generateReportPayload(reportConfig, { includeAttachment: true });
        const transporter = createTransporter(config.smtp);

        const fromHeader = config.from.name
            ? `"${config.from.name.replace(/"/g, '')}" <${config.from.address}>`
            : config.from.address;

        const info = await transporter.sendMail({
            from: fromHeader,
            to: toList.join(', '),
            cc: ccList.length > 0 ? ccList.join(', ') : undefined,
            subject: payload.subject,
            html: payload.html,
            attachments: [
                {
                    filename: payload.fileName,
                    content: payload.attachmentBuffer,
                    contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
                }
            ]
        });

        updateReportRunStatus(reportId, {
            lastRunAt: new Date().toISOString(),
            lastStatus: 'SUCCESS',
            lastError: null,
            lastRowCount: payload.rowCount,
            lastTriggeredBy: triggeredBy
        });

        console.log(
            `[EMAIL SCHEDULER] Sent "${reportConfig.name}" (${payload.rowCount} serials) to ${toList.length} recipient(s) [msgId: ${info.messageId}].`
        );

        return {
            success: true,
            reportId,
            subject: payload.subject,
            rowCount: payload.rowCount,
            fileName: payload.fileName,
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
    loadEmailConfig,
    saveEmailConfig,
    getPublicEmailConfig,
    generateReportPayload,
    previewScheduledReport,
    sendScheduledReport,
    verifySmtpConnection,
    _internals: {
        aggregateAging300Rows,
        aggregateWipDumpRows,
        normalizeEmailList,
        normalizeSendTime,
        getAgingHundredBucket,
        formatShortDate,
        formatLongDate
    }
};
