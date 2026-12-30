const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { Readable } = require('stream');
const ExcelJS = require('exceljs');
const Papa = require('papaparse');
const db = require('../models');
const { Op } = require('sequelize');
const { setAppSetting, getAppSetting } = require('./appSettings');

const HOLD_SERIAL_EXCEL_DIR = '\\\\rjnfile01\\Mellanox\\Hold Serial No';
const HOLD_SYNC_SETTING_KEY = 'LAST_HOLD_SERIAL_SYNC';
const DEFAULT_SYNC_INTERVAL_MS = 60000;
const STALE_CHECK_THROTTLE_MS = 60000;
const LIVE_SMB_TIMEOUT_MS = 2500;
const NET_USE_RETRY_COOLDOWN_MS = 300000;
const BULK_UPDATE_CHUNK_SIZE = 250;
const origPutUpdateFn = db.put.update;

let holdCacheMap = new Map();
let lastFileSignature = null;
let lastStatCheckAt = 0;
let lastNetUseAttemptAt = 0;
let activeSyncPromise = null;
let lastSyncSummary = null;

function withTimeout(promise, ms) {
    let timer = null;
    const timeoutPromise = new Promise((resolve) => {
        timer = setTimeout(() => resolve({ timedOut: true }), ms);
        if (typeof timer.unref === 'function') timer.unref();
    });
    return Promise.race([
        promise.then((value) => ({ timedOut: false, value })),
        timeoutPromise,
    ]).finally(() => {
        if (timer) clearTimeout(timer);
    });
}

function normalizeSerial(val) {
    return String(val ?? '').trim().toUpperCase();
}

function normalizeHeader(val) {
    return String(val ?? '')
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .trim();
}

function extractCellText(val) {
    if (val === null || val === undefined) return '';
    if (val instanceof Date) {
        return Number.isNaN(val.getTime()) ? '' : val.toISOString();
    }
    if (typeof val === 'object') {
        if (Array.isArray(val.richText)) {
            return val.richText.map((part) => part?.text || '').join('').trim();
        }
        if (val.text !== undefined) {
            return extractCellText(val.text);
        }
        if (val.result !== undefined) {
            return extractCellText(val.result);
        }
        if (val.hyperlink && val.text === undefined) {
            return String(val.hyperlink).trim();
        }
        return String(val).trim();
    }
    return String(val).trim();
}

function parseExcelDateValue(val) {
    if (val === null || val === undefined || val === '') return null;
    if (val instanceof Date) {
        return Number.isNaN(val.getTime()) ? null : val;
    }
    if (typeof val === 'object' && val.result !== undefined) {
        return parseExcelDateValue(val.result);
    }
    if (typeof val === 'number' && Number.isFinite(val)) {
        // Excel serial date (days since 1899-12-30 UTC)
        if (val > 20000 && val < 90000) {
            const ms = Math.round((val - 25569) * 86400 * 1000);
            const dt = new Date(ms);
            return Number.isNaN(dt.getTime()) ? null : dt;
        }
        return null;
    }
    const str = extractCellText(val);
    if (!str) return null;
    const num = Number(str);
    if (!Number.isNaN(num) && num > 20000 && num < 90000) {
        const ms = Math.round((num - 25569) * 86400 * 1000);
        const dt = new Date(ms);
        return Number.isNaN(dt.getTime()) ? null : dt;
    }
    const parsed = new Date(str);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function classifyHoldStatus(rawStatus) {
    const clean = String(rawStatus ?? '')
        .trim()
        .toLowerCase()
        .replace(/[_-]+/g, ' ')
        .replace(/\s+/g, ' ');

    if (!clean) return null;

    if (
        clean === 'on hold' ||
        clean === 'hold' ||
        clean === 'active' ||
        clean === 'blocked' ||
        clean === 'quarantine' ||
        clean === 'yes' ||
        clean === 'true' ||
        clean === '1'
    ) {
        return true;
    }

    if (
        clean === 'off hold' ||
        clean === 'release' ||
        clean === 'released' ||
        clean === 'unhold' ||
        clean === 'open' ||
        clean === 'pass' ||
        clean === 'ok' ||
        clean === 'inactive' ||
        clean === 'closed' ||
        clean === 'no' ||
        clean === 'false' ||
        clean === '0'
    ) {
        return false;
    }

    if (clean.includes('off hold') || clean.includes('release') || clean.includes('unhold')) {
        return false;
    }
    if (clean.includes('on hold') || clean.includes('hold')) {
        return true;
    }
    return null;
}

function detectColumnIndices(rowValues) {
    if (!Array.isArray(rowValues)) return null;

    const serialAliases = new Set(['serial number', 'serial no', 'serial_number', 'serial', 'sn', 'board serial']);
    const statusAliases = new Set(['hold status', 'status', 'hold state', 'state']);
    const actionAliases = new Set(['action', 'hold action', 'hold release', 'hold release status', 'hold_action']);
    const reasonAliases = new Set(['reason', 'hold reason', 'hold_reason', 'remarks', 'comment', 'comments']);
    const typeAliases = new Set(['hold type', 'hold_type', 'type', 'category']);
    const dateAliases = new Set(['date', 'hold date', 'updated at', 'timestamp', 'datetime']);
    const userAliases = new Set(['user', 'hold user', 'operator', 'created by', 'updated by']);

    let serialCol = -1;
    let statusCol = -1;
    let actionCol = -1;
    let reasonCol = -1;
    let typeCol = -1;
    let dateCol = -1;
    let userCol = -1;

    for (let i = 0; i < rowValues.length; i++) {
        const header = normalizeHeader(extractCellText(rowValues[i]));
        if (!header) continue;

        if (serialCol === -1 && serialAliases.has(header)) {
            serialCol = i;
        } else if (statusCol === -1 && statusAliases.has(header)) {
            statusCol = i;
        } else if (actionCol === -1 && actionAliases.has(header)) {
            actionCol = i;
        } else if (reasonCol === -1 && reasonAliases.has(header)) {
            reasonCol = i;
        } else if (typeCol === -1 && typeAliases.has(header)) {
            typeCol = i;
        } else if (dateCol === -1 && dateAliases.has(header)) {
            dateCol = i;
        } else if (userCol === -1 && userAliases.has(header)) {
            userCol = i;
        }
    }

    // Jabil SSRS BoardHoldDetail.xlsx places the unnamed Hold/Release action in Column K (right before Date)
    if (actionCol === -1 && serialCol !== -1) {
        if (dateCol > serialCol + 1 && !extractCellText(rowValues[dateCol - 1])) {
            actionCol = dateCol - 1;
        } else if (statusCol === 9 && rowValues.length > 11 && !extractCellText(rowValues[11])) {
            actionCol = 11;
        }
    }

    if (serialCol === -1 || (statusCol === -1 && actionCol === -1)) {
        return null;
    }

    return {
        serialCol,
        statusCol,
        actionCol,
        reasonCol,
        typeCol,
        dateCol,
        userCol,
    };
}

/**
 * Accumulates parent Serial Number rows and child Column K (Hold / Release) rows.
 * When Column K has Hold/Release values, Column K takes priority over Column I (Hold Status).
 */
function createRowBlockAccumulator(cols) {
    const entries = [];
    let totalDataRows = 0;
    let currentBlock = null;
    let sawActionValue = false;

    function pushRow(values, rowOrder) {
        const serialNumber = extractCellText(values[cols.serialCol]);
        const actionText = cols.actionCol >= 0 ? extractCellText(values[cols.actionCol]) : '';
        const statusText = cols.statusCol >= 0 ? extractCellText(values[cols.statusCol]) : '';
        const reasonText = cols.reasonCol >= 0 ? extractCellText(values[cols.reasonCol]) : '';
        const typeText = cols.typeCol >= 0 ? extractCellText(values[cols.typeCol]) : '';
        const userText = cols.userCol >= 0 ? extractCellText(values[cols.userCol]) : '';
        const dateVal = cols.dateCol >= 0 ? parseExcelDateValue(values[cols.dateCol]) : null;

        const actionIsHold = actionText ? classifyHoldStatus(actionText) : null;
        const statusIsHold = statusText ? classifyHoldStatus(statusText) : null;
        if (actionIsHold !== null) {
            sawActionValue = true;
        }

        if (serialNumber) {
            if (actionIsHold === null && statusIsHold === null) {
                currentBlock = null;
                return;
            }
            totalDataRows += 1;
            const resolvedAction = actionIsHold !== null ? actionText : null;
            const resolvedStatus = statusIsHold !== null ? statusText : null;
            currentBlock = {
                serial_number: serialNumber,
                action_status: resolvedAction,
                column_status: resolvedStatus,
                hold_status: resolvedAction || resolvedStatus,
                hold_reason: reasonText,
                release_reason: actionIsHold === false || (actionIsHold === null && statusIsHold === false) ? reasonText : '',
                hold_type: typeText,
                hold_date: dateVal,
                release_date: actionIsHold === false ? dateVal : null,
                hold_user: userText,
                rowOrder,
            };
            entries.push(currentBlock);
            return;
        }

        // Indented child row under active Hold block (Column K = 'Release' with blank Serial Number)
        if (currentBlock && actionIsHold !== null) {
            currentBlock.action_status = actionText;
            currentBlock.hold_status = actionText;
            if (actionIsHold === false) {
                if (reasonText) currentBlock.release_reason = reasonText;
                if (dateVal) currentBlock.release_date = dateVal;
                if (userText) currentBlock.hold_user = userText;
            }
            sawActionValue = true;
            return;
        }

        // Blank separator row closes the current block cleanly
        if (!serialNumber && !actionText && !statusText && !reasonText && !typeText) {
            currentBlock = null;
        }
    }

    function finalize() {
        for (const entry of entries) {
            if (sawActionValue && entry.action_status) {
                entry.hold_status = entry.action_status;
            } else if (entry.column_status) {
                entry.hold_status = entry.column_status;
            }
        }
        return { totalDataRows, rawEntries: entries };
    }

    return { pushRow, finalize };
}

/**
 * Aggregates raw parsed rows per serial number.
 * A serial is treated as ON HOLD if ANY of its rows in the workbook has Hold Status = On Hold
 * (matching Jabil BoardHoldDetail.xlsx where multiple Hold Types can exist on one serial).
 */
function resolveHoldRecords(rawEntries, sourceFileName) {
    const grouped = new Map();

    for (const entry of rawEntries) {
        const sn = normalizeSerial(entry.serial_number);
        if (!sn) continue;

        const isHold = classifyHoldStatus(entry.hold_status);
        if (isHold === null) continue;

        if (!grouped.has(sn)) {
            grouped.set(sn, []);
        }
        grouped.get(sn).push({
            serial_number: sn,
            is_hold: isHold,
            hold_status: extractCellText(entry.hold_status) || (isHold ? 'On Hold' : 'Off Hold'),
            hold_type: extractCellText(entry.hold_type) || null,
            hold_reason: extractCellText(entry.hold_reason) || null,
            release_reason: extractCellText(entry.release_reason) || null,
            hold_user: extractCellText(entry.hold_user) || null,
            hold_date: entry.hold_date instanceof Date && !Number.isNaN(entry.hold_date.getTime()) ? entry.hold_date : null,
            release_date: entry.release_date instanceof Date && !Number.isNaN(entry.release_date.getTime()) ? entry.release_date : null,
            rowOrder: entry.rowOrder || 0,
        });
    }

    const resolved = new Map();
    let activeOnHoldCount = 0;
    let offHoldCount = 0;

    for (const [sn, rows] of grouped.entries()) {
        const onHoldRows = rows.filter((r) => r.is_hold);
        const sortNewestFirst = (a, b) => {
            const ta = a.release_date ? a.release_date.getTime() : a.hold_date ? a.hold_date.getTime() : 0;
            const tb = b.release_date ? b.release_date.getTime() : b.hold_date ? b.hold_date.getTime() : 0;
            if (tb !== ta) return tb - ta;
            return (b.rowOrder || 0) - (a.rowOrder || 0);
        };

        if (onHoldRows.length > 0) {
            onHoldRows.sort(sortNewestFirst);
            activeOnHoldCount += 1;

            const uniqueReasons = [];
            const seenReasons = new Set();
            const uniqueTypes = [];
            const seenTypes = new Set();

            for (const r of onHoldRows) {
                if (r.hold_reason) {
                    const key = r.hold_reason.toLowerCase();
                    if (!seenReasons.has(key)) {
                        seenReasons.add(key);
                        uniqueReasons.push(r.hold_reason);
                    }
                }
                if (r.hold_type) {
                    const tKey = r.hold_type.toLowerCase();
                    if (!seenTypes.has(tKey)) {
                        seenTypes.add(tKey);
                        uniqueTypes.push(r.hold_type);
                    }
                }
            }

            const newest = onHoldRows[0];
            resolved.set(sn, {
                serial_number: sn,
                is_hold: true,
                hold_status: 'On Hold',
                hold_type: uniqueTypes.length > 0 ? uniqueTypes.join(', ') : null,
                hold_reason: uniqueReasons.length > 0 ? uniqueReasons.join(' | ') : 'On Hold in Excel',
                hold_user: newest.hold_user || null,
                hold_date: newest.hold_date || null,
                source_file: sourceFileName,
            });
        } else {
            const offRows = [...rows].sort(sortNewestFirst);
            offHoldCount += 1;
            const newest = offRows[0];
            const relReason = newest?.release_reason || null;
            const origHoldReason = newest?.hold_reason || null;
            const combinedReleaseReason =
                relReason && origHoldReason && relReason.toLowerCase() !== origHoldReason.toLowerCase()
                    ? `${relReason} (Hold: ${origHoldReason})`
                    : relReason || origHoldReason || null;
            resolved.set(sn, {
                serial_number: sn,
                is_hold: false,
                hold_status: newest?.hold_status || 'Off Hold',
                hold_type: newest?.hold_type || null,
                hold_reason: combinedReleaseReason,
                hold_user: newest?.hold_user || null,
                hold_date: newest?.release_date || newest?.hold_date || null,
                source_file: sourceFileName,
            });
        }
    }

    return {
        records: resolved,
        uniqueSerials: resolved.size,
        activeOnHoldCount,
        offHoldCount,
    };
}

function createWorksheetScanner() {
    let foundValidHeaders = false;
    let totalDataRows = 0;
    let rawEntries = [];

    return {
        async scanAsyncRows(rowAsyncIterable) {
            let cols = null;
            let accumulator = null;
            let rowCounter = 0;

            for await (const row of rowAsyncIterable) {
                rowCounter += 1;
                const rowIdx = Number(row?.number) || rowCounter;
                const values = Array.isArray(row?.values) ? row.values : [];

                if (!cols) {
                    if (rowIdx <= 35) {
                        const detected = detectColumnIndices(values);
                        if (detected) {
                            cols = detected;
                            foundValidHeaders = true;
                            accumulator = createRowBlockAccumulator(cols);
                        }
                    }
                    continue;
                }

                accumulator.pushRow(values, rowIdx);
            }

            if (cols && accumulator) {
                const finalized = accumulator.finalize();
                totalDataRows = finalized.totalDataRows;
                rawEntries = finalized.rawEntries;
                return true;
            }
            return false;
        },
        getResult(sourceFileName) {
            if (!foundValidHeaders) {
                throw new Error(`Valid Hold header columns (Serial Number, Hold Action/Status) were not found in ${sourceFileName}`);
            }
            const resolved = resolveHoldRecords(rawEntries, sourceFileName);
            return {
                totalExcelRows: totalDataRows,
                ...resolved,
            };
        },
    };
}

async function parseHoldXlsxBuffer(buffer, sourceFileName) {
    const scanner = createWorksheetScanner();

    try {
        const reader = new ExcelJS.stream.xlsx.WorkbookReader(Readable.from(buffer), {
            entries: 'emit',
            worksheets: 'emit',
            sharedStrings: 'cache',
            styles: 'ignore',
        });

        for await (const worksheet of reader) {
            const matched = await scanner.scanAsyncRows(worksheet);
            if (matched) break;
        }
    } catch (streamErr) {
        // ExcelJS WorkbookReader crashes when xl/worksheets/sheet*.xml appears before xl/workbook.xml in the ZIP archive
        const msg = String(streamErr?.message || '');
        if (!msg.includes("reading 'sheets'") && !msg.includes('sheets')) {
            throw streamErr;
        }

        const fallbackScanner = createWorksheetScanner();
        const workbook = new ExcelJS.Workbook();
        await workbook.xlsx.load(buffer);

        for (const worksheet of workbook.worksheets) {
            const rows = [];
            worksheet.eachRow({ includeEmpty: false }, (row) => {
                rows.push({ number: row.number, values: row.values });
            });
            const matched = await fallbackScanner.scanAsyncRows(rows);
            if (matched) break;
        }

        return fallbackScanner.getResult(sourceFileName);
    }

    return scanner.getResult(sourceFileName);
}

function parseHoldCsvText(csvText, sourceFileName) {
    const parsed = Papa.parse(csvText, {
        header: false,
        skipEmptyLines: true,
    });
    const rows = Array.isArray(parsed.data) ? parsed.data : [];
    let cols = null;
    let foundValidHeaders = false;
    let accumulator = null;

    for (let idx = 0; idx < rows.length; idx++) {
        const values = Array.isArray(rows[idx]) ? rows[idx] : [];
        if (!cols) {
            if (idx < 35) {
                const detected = detectColumnIndices(values);
                if (detected) {
                    cols = detected;
                    foundValidHeaders = true;
                    accumulator = createRowBlockAccumulator(cols);
                }
            }
            continue;
        }
        accumulator.pushRow(values, idx + 1);
    }

    if (!foundValidHeaders || !accumulator) {
        throw new Error(`Valid Hold header columns (Serial Number, Hold Action/Status) were not found in ${sourceFileName}`);
    }

    const { totalDataRows, rawEntries } = accumulator.finalize();
    const resolved = resolveHoldRecords(rawEntries, sourceFileName);
    return {
        totalExcelRows: totalDataRows,
        ...resolved,
    };
}

function runNetUse(args, timeoutMs = 10000) {
    return new Promise((resolve) => {
        execFile('net', args, { timeout: timeoutMs }, (err) => {
            resolve(!err);
        });
    });
}

async function ensureHoldShareConnected(targetDir) {
    try {
        await fs.promises.stat(targetDir);
        return true;
    } catch {
        // Attempt credentialed SMB connection on Windows if service credentials exist
        const now = Date.now();
        if (
            process.platform !== 'win32' ||
            now - lastNetUseAttemptAt < NET_USE_RETRY_COOLDOWN_MS ||
            !process.env.NetworkDriveUsername ||
            !process.env.NetworkDrivePassword
        ) {
            return false;
        }

        lastNetUseAttemptAt = now;
        // Connect to the share root (\\server\share) so subfolders under it resolve cleanly
        const uncMatch = String(targetDir).match(/^(\\\\[^\\]+\\[^\\]+)/);
        const shareRoot = uncMatch ? uncMatch[1] : targetDir;
        const connectArgs = [
            'use',
            shareRoot,
            `/user:${process.env.NetworkDriveUsername}`,
            process.env.NetworkDrivePassword,
        ];

        const ok = await runNetUse(connectArgs, 10000);
        if (!ok) {
            // Recover from stale/conflicting Windows SMB sessions (e.g. Error 1219 overnight)
            await runNetUse(['use', shareRoot, '/delete', '/y'], 5000);
            await runNetUse(connectArgs, 10000);
        }

        try {
            await fs.promises.stat(targetDir);
            return true;
        } catch {
            return false;
        }
    }
}

async function findLatestHoldWorkbook(targetDir = HOLD_SERIAL_EXCEL_DIR) {
    if (process.env.IS_OFFLINE === 'true' && String(targetDir || '').startsWith('\\\\')) {
        return { offlineSkipped: true };
    }
    const accessible = await ensureHoldShareConnected(targetDir);
    if (!accessible) {
        return { error: `Hold Excel path is not accessible: ${targetDir}` };
    }

    const dirStat = await fs.promises.stat(targetDir);
    if (dirStat.isFile()) {
        return {
            filePath: targetDir,
            fileName: path.basename(targetDir),
            mtimeMs: dirStat.mtimeMs,
            size: dirStat.size,
        };
    }

    const entries = await fs.promises.readdir(targetDir, { withFileTypes: true });
    const supportedExts = new Set(['.xlsx', '.xlsm', '.csv']);
    const candidates = [];

    for (const entry of entries) {
        if (!entry.isFile()) continue;
        const name = entry.name;
        if (name.startsWith('~$') || name.startsWith('.')) continue;
        const ext = path.extname(name).toLowerCase();
        if (!supportedExts.has(ext)) continue;

        const fullPath = path.join(targetDir, name);
        try {
            const st = await fs.promises.stat(fullPath);
            candidates.push({
                filePath: fullPath,
                fileName: name,
                ext,
                mtimeMs: st.mtimeMs,
                size: st.size,
            });
        } catch {
            // Skip unreadable file
        }
    }

    if (candidates.length === 0) {
        return { error: `No .xlsx or .csv file found in ${targetDir}` };
    }

    candidates.sort((a, b) => {
        if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
        const aPref = a.fileName.toLowerCase() === 'boardholddetail.xlsx' ? 1 : 0;
        const bPref = b.fileName.toLowerCase() === 'boardholddetail.xlsx' ? 1 : 0;
        return bPref - aPref;
    });

    return candidates[0];
}

async function readFileWithRetry(filePath, retries = 2) {
    let lastErr = null;
    for (let attempt = 0; attempt <= retries; attempt++) {
        try {
            return await fs.promises.readFile(filePath);
        } catch (err) {
            lastErr = err;
            if (attempt < retries && (err.code === 'EBUSY' || err.code === 'EACCES')) {
                await new Promise((res) => setTimeout(res, 250 * (attempt + 1)));
            } else {
                break;
            }
        }
    }
    throw lastErr;
}

async function persistHoldRegistryToDb(recordsMap, now) {
    if (!db.hold_serial || recordsMap.size === 0) return;
    const rows = [];
    for (const item of recordsMap.values()) {
        rows.push({
            serial_number: item.serial_number,
            hold_status: item.hold_status,
            is_hold: item.is_hold,
            hold_type: item.hold_type,
            hold_reason: item.hold_reason,
            hold_user: item.hold_user,
            hold_date: item.hold_date,
            source_file: item.source_file,
            synced_at: now,
        });
    }

    const CHUNK = 500;
    for (let i = 0; i < rows.length; i += CHUNK) {
        const slice = rows.slice(i, i + CHUNK);
        await db.hold_serial.bulkCreate(slice, {
            conflictAttributes: ['serial_number'],
            updateOnDuplicate: [
                'hold_status',
                'is_hold',
                'hold_type',
                'hold_reason',
                'hold_user',
                'hold_date',
                'source_file',
                'synced_at',
                'updated_at',
            ],
        });
    }
}

async function applyPutUpdatesBulk(updates, transaction) {
    const canUsePgBulk =
        db.sequelize.getDialect() === 'postgres' &&
        db.put.update === origPutUpdateFn;

    if (!canUsePgBulk) {
        const CHUNK = 100;
        for (let i = 0; i < updates.length; i += CHUNK) {
            const batch = updates.slice(i, i + CHUNK);
            await Promise.all(
                batch.map((u) =>
                    db.put.update(u.payload, { where: { id: u.id }, transaction })
                )
            );
        }
        return;
    }

    // Group full hold/release updates by literal pick_status to avoid assuming PostgreSQL enum type names
    const fullByStatus = new Map();
    const metaOnly = [];

    for (const u of updates) {
        if (u.payload && Object.prototype.hasOwnProperty.call(u.payload, 'pick_status')) {
            const st = u.payload.pick_status;
            if (!fullByStatus.has(st)) fullByStatus.set(st, []);
            fullByStatus.get(st).push(u);
        } else {
            metaOnly.push(u);
        }
    }

    for (const [pickStatusValue, group] of fullByStatus.entries()) {
        if (!['AVAILABLE', 'HOLD', 'PICKED'].includes(pickStatusValue)) continue;
        for (let i = 0; i < group.length; i += BULK_UPDATE_CHUNK_SIZE) {
            const chunk = group.slice(i, i + BULK_UPDATE_CHUNK_SIZE);
            const valuePlaceholders = [];
            const replacements = [];

            chunk.forEach((u, idx) => {
                const p = u.payload;
                valuePlaceholders.push(
                    `(:id_${idx}, :reason_${idx}, :source_${idx}, :excel_status_${idx}, :type_${idx}, :file_name_${idx}, :updated_at_${idx})`
                );
                replacements.push({
                    [`id_${idx}`]: u.id,
                    [`reason_${idx}`]: p.hold_reason ?? null,
                    [`source_${idx}`]: p.hold_source ?? null,
                    [`excel_status_${idx}`]: p.hold_excel_status ?? null,
                    [`type_${idx}`]: p.hold_type ?? null,
                    [`file_name_${idx}`]: p.hold_file_name ?? null,
                    [`updated_at_${idx}`]: p.hold_updated_at ?? new Date(),
                });
            });

            const flatReplacements = Object.assign({}, ...replacements);
            await db.sequelize.query(
                `UPDATE "put" AS p
                 SET pick_status = '${pickStatusValue}',
                     hold_reason = v.hold_reason::text,
                     hold_source = v.hold_source::varchar(50),
                     hold_excel_status = v.hold_excel_status::varchar(100),
                     hold_type = v.hold_type::varchar(100),
                     hold_file_name = v.hold_file_name::varchar(255),
                     hold_updated_at = v.hold_updated_at::timestamptz
                 FROM (VALUES ${valuePlaceholders.join(', ')})
                     AS v(id, hold_reason, hold_source, hold_excel_status, hold_type, hold_file_name, hold_updated_at)
                 WHERE p.id = v.id::integer`,
                { replacements: flatReplacements, transaction }
            );
        }
    }

    for (let i = 0; i < metaOnly.length; i += BULK_UPDATE_CHUNK_SIZE) {
        const chunk = metaOnly.slice(i, i + BULK_UPDATE_CHUNK_SIZE);
        const valuePlaceholders = [];
        const flatReplacements = {};

        chunk.forEach((u, idx) => {
            const p = u.payload;
            valuePlaceholders.push(`(:id_${idx}, :excel_status_${idx}, :file_name_${idx}, :updated_at_${idx})`);
            flatReplacements[`id_${idx}`] = u.id;
            flatReplacements[`excel_status_${idx}`] = p.hold_excel_status ?? null;
            flatReplacements[`file_name_${idx}`] = p.hold_file_name ?? null;
            flatReplacements[`updated_at_${idx}`] = p.hold_updated_at ?? new Date();
        });

        await db.sequelize.query(
            `UPDATE "put" AS p
             SET hold_excel_status = v.hold_excel_status::varchar(100),
                 hold_file_name = v.hold_file_name::varchar(255),
                 hold_updated_at = v.hold_updated_at::timestamptz
             FROM (VALUES ${valuePlaceholders.join(', ')})
                 AS v(id, hold_excel_status, hold_file_name, hold_updated_at)
             WHERE p.id = v.id::integer`,
            { replacements: flatReplacements, transaction }
        );
    }
}

async function applyHoldMapToActivePuts(recordsMap, now) {
    const activePuts = await db.put.findAll({
        attributes: [
            'id',
            'serial_number',
            'pick_status',
            'pv_status',
            'hold_reason',
            'hold_source',
            'hold_excel_status',
            'hold_type',
            'hold_file_name',
        ],
        where: {
            pick_id: null,
            pick_status: { [Op.in]: ['AVAILABLE', 'HOLD'] },
        },
        raw: true,
    });

    let matchedActiveInDb = 0;
    let matchedHoldInDb = 0;
    let matchedOffHoldInDb = 0;
    let newlyHeldCount = 0;
    let updatedReasonCount = 0;
    let releasedCount = 0;

    const updates = [];

    for (const putRow of activePuts) {
        const snUpper = normalizeSerial(putRow.serial_number);
        const excelEntry = snUpper ? recordsMap.get(snUpper) : null;

        if (excelEntry) {
            matchedActiveInDb += 1;
            if (excelEntry.is_hold) {
                matchedHoldInDb += 1;
            } else {
                matchedOffHoldInDb += 1;
            }
        }

        if (excelEntry && excelEntry.is_hold) {
            const hasMesHold = putRow.hold_source === 'MES' || putRow.hold_source === 'EXCEL+MES';
            const nextSource = hasMesHold ? 'EXCEL+MES' : 'EXCEL';
            const nextReason = excelEntry.hold_reason || 'On Hold in Excel';
            const nextType = excelEntry.hold_type || null;
            const nextExcelStatus = excelEntry.hold_status || 'On Hold';
            const nextFile = excelEntry.source_file || null;

            const changed =
                putRow.pick_status !== 'HOLD' ||
                (putRow.hold_reason || null) !== nextReason ||
                (putRow.hold_source || null) !== nextSource ||
                (putRow.hold_excel_status || null) !== nextExcelStatus ||
                (putRow.hold_type || null) !== nextType ||
                (putRow.hold_file_name || null) !== nextFile;

            if (changed) {
                if (putRow.pick_status !== 'HOLD') newlyHeldCount += 1;
                else updatedReasonCount += 1;

                updates.push({
                    id: putRow.id,
                    payload: {
                        pick_status: 'HOLD',
                        hold_reason: nextReason,
                        hold_source: nextSource,
                        hold_excel_status: nextExcelStatus,
                        hold_type: nextType,
                        hold_file_name: nextFile,
                        hold_updated_at: now,
                    },
                });
            }
        } else if (
            putRow.pick_status === 'HOLD' &&
            (putRow.hold_source === 'EXCEL' || putRow.hold_source === 'EXCEL+MES')
        ) {
            const nextExcelStatus = excelEntry ? excelEntry.hold_status : 'Removed from Hold';
            const nextFile = excelEntry?.source_file || putRow.hold_file_name || null;

            if (putRow.hold_source === 'EXCEL') {
                if (putRow.pv_status !== 'FAIL') {
                    releasedCount += 1;
                    updates.push({
                        id: putRow.id,
                        payload: {
                            pick_status: 'AVAILABLE',
                            hold_reason: null,
                            hold_source: null,
                            hold_excel_status: nextExcelStatus,
                            hold_type: null,
                            hold_file_name: nextFile,
                            hold_updated_at: now,
                        },
                    });
                }
            } else if (putRow.hold_source === 'EXCEL+MES') {
                // Keep HOLD because MES hold is still recorded, drop EXCEL source
                updates.push({
                    id: putRow.id,
                    payload: {
                        pick_status: 'HOLD',
                        hold_reason: 'Serial Number is On Hold in MES',
                        hold_source: 'MES',
                        hold_excel_status: nextExcelStatus,
                        hold_type: null,
                        hold_file_name: nextFile,
                        hold_updated_at: now,
                    },
                });
            }
        } else if (excelEntry && !excelEntry.is_hold && putRow.pick_status === 'AVAILABLE') {
            const nextExcelStatus = excelEntry.hold_status || 'Off Hold';
            const nextFile = excelEntry.source_file || null;
            if (
                (putRow.hold_excel_status || null) !== nextExcelStatus ||
                (putRow.hold_file_name || null) !== nextFile
            ) {
                updates.push({
                    id: putRow.id,
                    payload: {
                        hold_excel_status: nextExcelStatus,
                        hold_file_name: nextFile,
                        hold_updated_at: now,
                    },
                });
            }
        }
    }

    if (updates.length > 0) {
        await db.sequelize.transaction(async (transaction) => {
            await applyPutUpdatesBulk(updates, transaction);
        });
    }

    return {
        totalActiveChecked: activePuts.length,
        matchedActiveInDb,
        matchedHoldInDb,
        matchedOffHoldInDb,
        newlyHeldCount,
        updatedReasonCount,
        releasedCount,
    };
}

async function saveSyncSummary(summary, updatedBy = 'SYSTEM_HOLD_SYNC') {
    lastSyncSummary = summary;
    try {
        await setAppSetting(HOLD_SYNC_SETTING_KEY, JSON.stringify(summary), updatedBy);
    } catch (_) {
        // Non-fatal if app_setting is unavailable during isolated tests
    }
}

async function getHoldSyncStatus() {
    if (lastSyncSummary) {
        return {
            ...lastSyncSummary,
            excelDir: HOLD_SERIAL_EXCEL_DIR,
            cacheSize: holdCacheMap.size,
        };
    }

    try {
        const row = await getAppSetting(HOLD_SYNC_SETTING_KEY);
        if (row?.value) {
            const parsed = JSON.parse(row.value);
            lastSyncSummary = parsed;
            return {
                ...parsed,
                excelDir: HOLD_SERIAL_EXCEL_DIR,
                cacheSize: holdCacheMap.size,
            };
        }
    } catch (_) { }

    return {
        excelDir: HOLD_SERIAL_EXCEL_DIR,
        fileName: null,
        lastSyncAt: null,
        fileModifiedAt: null,
        totalExcelRows: 0,
        uniqueSerials: 0,
        activeOnHoldInExcel: 0,
        offHoldInExcel: 0,
        matchedActiveInDb: 0,
        matchedHoldInDb: 0,
        matchedOffHoldInDb: 0,
        newlyHeldCount: 0,
        updatedReasonCount: 0,
        releasedCount: 0,
        cacheSize: holdCacheMap.size,
        error: null,
    };
}

async function syncHoldExcelToDatabase({
    force = false,
    dirPath = HOLD_SERIAL_EXCEL_DIR,
    triggeredBy = 'SYSTEM_SCHEDULER',
} = {}) {
    if (activeSyncPromise) {
        return activeSyncPromise;
    }

    activeSyncPromise = (async () => {
        const now = new Date();
        lastStatCheckAt = Date.now();

        try {
            const fileInfo = await findLatestHoldWorkbook(dirPath);
            if (fileInfo?.offlineSkipped) {
                const prev = await getHoldSyncStatus();
                return {
                    ...prev,
                    excelDir: dirPath,
                    lastAttemptAt: now.toISOString(),
                    skippedUnchanged: true,
                    offlineSkipped: true,
                    error: null,
                };
            }
            if (fileInfo?.error) {
                const prev = await getHoldSyncStatus();
                const errSummary = {
                    ...prev,
                    excelDir: dirPath,
                    lastAttemptAt: now.toISOString(),
                    error: fileInfo.error,
                };
                await saveSyncSummary(errSummary, triggeredBy);
                return errSummary;
            }

            const sig = `${fileInfo.filePath}|${fileInfo.mtimeMs}|${fileInfo.size}`;
            if (!force && lastFileSignature === sig && holdCacheMap.size > 0) {
                const prev = await getHoldSyncStatus();
                return {
                    ...prev,
                    skippedUnchanged: true,
                    error: null,
                };
            }

            const buffer = await readFileWithRetry(fileInfo.filePath);
            const ext = path.extname(fileInfo.fileName).toLowerCase();
            const parsed =
                ext === '.csv'
                    ? parseHoldCsvText(buffer.toString('utf8'), fileInfo.fileName)
                    : await parseHoldXlsxBuffer(buffer, fileInfo.fileName);

            holdCacheMap = parsed.records;
            lastFileSignature = sig;

            await persistHoldRegistryToDb(parsed.records, now).catch((regErr) => {
                console.warn('[HOLD SYNC] Registry persist warning:', regErr.message);
            });

            const dbStats = await applyHoldMapToActivePuts(parsed.records, now);

            const summary = {
                excelDir: dirPath,
                fileName: fileInfo.fileName,
                fileModifiedAt: new Date(fileInfo.mtimeMs).toISOString(),
                lastSyncAt: now.toISOString(),
                lastAttemptAt: now.toISOString(),
                totalExcelRows: parsed.totalExcelRows,
                uniqueSerials: parsed.uniqueSerials,
                activeOnHoldInExcel: parsed.activeOnHoldCount,
                offHoldInExcel: parsed.offHoldCount,
                ...dbStats,
                skippedUnchanged: false,
                error: null,
            };

            await saveSyncSummary(summary, triggeredBy);
            return summary;
        } catch (err) {
            const prev = await getHoldSyncStatus();
            const errSummary = {
                ...prev,
                excelDir: dirPath,
                lastAttemptAt: now.toISOString(),
                error: err?.message || String(err),
            };
            await saveSyncSummary(errSummary, triggeredBy);
            return errSummary;
        } finally {
            activeSyncPromise = null;
        }
    })();

    return activeSyncPromise;
}

/**
 * Checks SMB file state if stale (throttled and time-bounded) so Dashboard opens/refreshes
 * stay directly synced with Excel without blocking UI or live barcode scans if SMB stalls.
 */
async function maybeSyncHoldExcelIfStale({
    maxAgeMs = STALE_CHECK_THROTTLE_MS,
    smbTimeoutMs = LIVE_SMB_TIMEOUT_MS,
    dirPath = HOLD_SERIAL_EXCEL_DIR,
    triggeredBy = 'DASHBOARD_REFRESH',
} = {}) {
    if (activeSyncPromise) {
        const outcome = await withTimeout(activeSyncPromise, smbTimeoutMs);
        if (!outcome.timedOut && outcome.value) {
            return outcome.value;
        }
        return getHoldSyncStatus();
    }

    if (Date.now() - lastStatCheckAt <= maxAgeMs && (holdCacheMap.size > 0 || lastSyncSummary)) {
        return getHoldSyncStatus();
    }

    lastStatCheckAt = Date.now();
    const outcome = await withTimeout(
        syncHoldExcelToDatabase({ force: false, dirPath, triggeredBy }),
        smbTimeoutMs
    );
    if (!outcome.timedOut && outcome.value) {
        return outcome.value;
    }
    return getHoldSyncStatus();
}

/**
 * Looks up a serial number against the Hold Excel registry.
 * Checks file mtime (throttled and time-bounded) so freshly updated Excel rows apply immediately during PUT/PICK.
 */
async function lookupHoldSerial(
    serialNumber,
    { refreshIfStale = true, dirPath = HOLD_SERIAL_EXCEL_DIR, smbTimeoutMs = LIVE_SMB_TIMEOUT_MS } = {}
) {
    const snUpper = normalizeSerial(serialNumber);
    if (!snUpper) return null;

    if (refreshIfStale) {
        try {
            await maybeSyncHoldExcelIfStale({
                maxAgeMs: STALE_CHECK_THROTTLE_MS,
                smbTimeoutMs,
                dirPath,
                triggeredBy: 'LIVE_SCAN_CHECK',
            });
        } catch (_) { }
    }

    const cached = holdCacheMap.get(snUpper);
    if (cached) {
        return {
            isHold: Boolean(cached.is_hold),
            holdStatus: cached.hold_status,
            holdType: cached.hold_type,
            holdReason: cached.hold_reason,
            holdUser: cached.hold_user,
            holdDate: cached.hold_date,
            sourceFile: cached.source_file,
        };
    }

    // Fallback to DB registry if in-memory cache is not yet loaded
    if (holdCacheMap.size === 0 && db.hold_serial) {
        try {
            const dbRow = await db.hold_serial.findOne({
                where: { serial_number: snUpper },
                raw: true,
            });
            if (dbRow) {
                return {
                    isHold: Boolean(dbRow.is_hold),
                    holdStatus: dbRow.hold_status,
                    holdType: dbRow.hold_type,
                    holdReason: dbRow.hold_reason,
                    holdUser: dbRow.hold_user,
                    holdDate: dbRow.hold_date,
                    sourceFile: dbRow.source_file,
                };
            }
        } catch (_) { }
    }

    return null;
}

/**
 * Batch lookup of Hold/Release Excel metadata for serial numbers (reads in-memory cache first,
 * falling back to hold_serial table when cache is not populated yet).
 */
async function getHoldSerialMetadataMap(serialNumbers) {
    const out = new Map();
    if (!Array.isArray(serialNumbers) || serialNumbers.length === 0) {
        return out;
    }

    const missing = [];
    const seen = new Set();
    for (const rawSn of serialNumbers) {
        const snUpper = normalizeSerial(rawSn);
        if (!snUpper || seen.has(snUpper)) continue;
        seen.add(snUpper);

        const cached = holdCacheMap.get(snUpper);
        if (cached) {
            out.set(snUpper, cached);
        } else if (holdCacheMap.size === 0) {
            missing.push(snUpper);
        }
    }

    if (missing.length > 0 && db.hold_serial) {
        try {
            const rows = await db.hold_serial.findAll({
                where: { serial_number: { [Op.in]: missing } },
                raw: true,
            });
            for (const r of rows) {
                if (r?.serial_number) {
                    out.set(normalizeSerial(r.serial_number), r);
                }
            }
        } catch (_) { }
    }

    return out;
}

module.exports = {
    HOLD_SERIAL_EXCEL_DIR,
    HOLD_SYNC_SETTING_KEY,
    DEFAULT_SYNC_INTERVAL_MS,
    STALE_CHECK_THROTTLE_MS,
    LIVE_SMB_TIMEOUT_MS,
    syncHoldExcelToDatabase,
    maybeSyncHoldExcelIfStale,
    getHoldSyncStatus,
    lookupHoldSerial,
    getHoldSerialMetadataMap,
    _internals: {
        normalizeSerial,
        normalizeHeader,
        extractCellText,
        parseExcelDateValue,
        classifyHoldStatus,
        detectColumnIndices,
        resolveHoldRecords,
        parseHoldXlsxBuffer,
        parseHoldCsvText,
        applyPutUpdatesBulk,
        applyHoldMapToActivePuts,
        resetCache: () => {
            holdCacheMap = new Map();
            lastFileSignature = null;
            lastStatCheckAt = 0;
            lastSyncSummary = null;
        },
        setCacheForTest: (map) => {
            holdCacheMap = map;
            lastFileSignature = 'TEST';
            lastStatCheckAt = Date.now();
        },
    },
};
