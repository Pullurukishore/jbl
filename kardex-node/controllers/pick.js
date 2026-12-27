const asyncHandler = require('express-async-handler');
const db = require('../models');
const fs = require("fs");
const uuid4 = require('uuid4');
const path = require('path');
const { Op } = require('sequelize');
const { getPVStatusCheck, getWipBySerialNumber, updateBoardHistory } = require('../utils/api-call');
const moment = require('moment');
const { safeOrder, getMonthlyUploadDir } = require('../utils/sqlSecurity');
const { lookupHoldSerial } = require('../utils/holdExcelSync');
const {
    SELECTION_LOCK_TTL_MS,
    BIN_LOCK_TTL_MS,
    getActiveBinLocks,
    getLockedHandlingUnitPksForOtherUsers,
    acquireBinLocks,
    heartbeatBinLocks,
    releaseBinLocks,
} = require('../utils/binLock');
const { APP_SETTING_KEYS, DEFAULT_APP_SETTINGS, getAppSetting, setAppSetting } = require('../utils/appSettings');
const { recordKanbanTransactionsBulk } = require('../utils/kanbanTransaction');

const HARD_MAX_PICK_QUANTITY = 10000;
const MAX_PICK_SETTING_KEY = APP_SETTING_KEYS.MAX_PICK_QUANTITY;

function getDefaultMaxPickQuantity() {
    const fallback = parseInt(DEFAULT_APP_SETTINGS[MAX_PICK_SETTING_KEY], 10);
    if (!Number.isInteger(fallback) || fallback < 1) return HARD_MAX_PICK_QUANTITY;
    return Math.min(HARD_MAX_PICK_QUANTITY, fallback);
}

async function getEffectiveMaxPickQuantity() {
    const fallback = getDefaultMaxPickQuantity();
    try {
        const row = await getAppSetting(MAX_PICK_SETTING_KEY);
        if (row && row.value != null) {
            const parsed = parseInt(String(row.value).trim(), 10);
            if (Number.isInteger(parsed) && parsed >= 1 && parsed <= HARD_MAX_PICK_QUANTITY) {
                return {
                    maxQuantity: parsed,
                    updatedBy: row.updated_by || null,
                    updatedAt: row.updated_at || null,
                };
            }
        }
    } catch (err) {
        console.warn('Failed to read MAX_PICK_QUANTITY setting, using default:', err.message);
    }
    return { maxQuantity: fallback, updatedBy: null, updatedAt: null };
}

function safeWriteSSE(res, data) {
    if (res && !res.writableEnded && !res.destroyed) {
        try {
            res.write("data: " + JSON.stringify(data) + "\n\n");
            if (typeof res.flush === 'function') res.flush();
        } catch (_) { }
    }
}

/**
 * Syncs and resolves Hold metadata for Pick workflows without blocking execution.
 * Hold serials are allowed for Pick while preserving Hold Reason/Source/Type on the record and logs.
 */
async function syncAndFormatHoldForPick(putRecord, excelHold, isMesHold) {
    const isExcelHold = Boolean(excelHold?.isHold);
    const isDbHold = putRecord?.pick_status === 'HOLD';
    const isHold = Boolean(isMesHold || isExcelHold || isDbHold);
    if (!isHold) {
        return { isHold: false, holdReason: null, holdSource: null, holdType: null };
    }

    const holdReason = isExcelHold
        ? (excelHold.holdReason || 'On Hold in Excel')
        : (putRecord?.hold_reason || (isMesHold ? 'Serial Number is On Hold in MES' : 'On Hold'));
    const holdSource =
        isExcelHold && isMesHold
            ? 'EXCEL+MES'
            : isExcelHold
                ? 'EXCEL'
                : isMesHold
                    ? 'MES'
                    : (putRecord?.hold_source || null);
    const holdType = isExcelHold ? (excelHold.holdType || null) : (putRecord?.hold_type || null);

    if (putRecord && (isMesHold || isExcelHold)) {
        await putRecord.update({
            hold_reason: holdReason,
            hold_source: holdSource,
            ...(excelHold ? {
                hold_excel_status: excelHold.holdStatus || 'On Hold',
                hold_type: holdType,
                hold_file_name: excelHold.sourceFile || null,
            } : {}),
            hold_updated_at: new Date(),
        });
    }

    return { isHold: true, holdReason, holdSource, holdType };
}


exports.createPick = asyncHandler(async (req, res) => {
    const startTime = moment().format('MM/DD/YYYY hh:mm:ss A');
    const skipFile = req.body?.skipFile === true || req.body?.skipFile === 'true' || req.query?.skipFile === 'true';
    const targetHuId = String(req.body?.huId ?? req.query?.huId ?? '').trim();
    const targetCompartmentNumber = req.body?.compartmentNumber != null ? parseInt(req.body.compartmentNumber, 10) : null;
    if (res) {
        res.locals = res.locals || {};
        res.locals.logContext = {
            hu_id: targetHuId || null,
            compartment_number: Number.isInteger(targetCompartmentNumber) ? targetCompartmentNumber : null,
        };
    }
    const progressTimeline = ['FETCH_DETAILS', 'CHECK_QTY', 'CHECK_STATUS', skipFile ? 'PICK_COMPLETED' : 'FILE_GENERATED'];
    let activeProgressStep = 0;
    const process_id = uuid4();
    const { modelNumber: rawModelParam, qty } = req.params;
    const quantity = Number(qty);
    const pickProcessStep = process.env.KanbanOutProcessStep || 'KANBAN-OUT';
    const serialsInput = req.body?.serials ?? req.query?.serials; // optional array or comma-separated list of manually scanned serials
    const hasManualSerials = Array.isArray(serialsInput)
        ? serialsInput.length > 0
        : Boolean(typeof serialsInput === 'string' && serialsInput.trim());
    const manualSerialList = Array.isArray(serialsInput)
        ? serialsInput.map(s => String(s).trim()).filter(Boolean)
        : (typeof serialsInput === 'string'
            ? serialsInput.split(',').map(s => {
                try { return decodeURIComponent(s).trim(); } catch (_) { return s.trim(); }
            }).filter(Boolean)
            : []);
    const logs = [];

    const rawInput = decodeURIComponent(rawModelParam || '').trim();

    try {
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');
        res.flushHeaders();
        if (typeof req.setTimeout === 'function') req.setTimeout(0);
        if (typeof res.setTimeout === 'function') res.setTimeout(0);

        // 1. Resolve Model Number if a Serial Number was scanned instead
        let resolvedModelNumber = rawInput;
        let seedSerial = null;
        const matchedSerial = await db.put.findOne({
            where: { serial_number: rawInput }
        });
        if (matchedSerial && matchedSerial.model_number) {
            resolvedModelNumber = matchedSerial.model_number;
            seedSerial = rawInput;
        }

        // Immediate initial progress event to establish live SSE connection without lag
        safeWriteSSE(res, {
            entity_number: resolvedModelNumber,
            activity: 'FETCH_DETAILS',
            status: 'IN_PROGRESS',
            message: `Fetching available stock for model ${resolvedModelNumber} (Target: ${quantity} units)...`,
            completed: false,
            process_id
        });

        if (!quantity || isNaN(quantity) || quantity <= 0) {
            logs.push(await createAndSendLog({
                entity_number: resolvedModelNumber,
                activity: 'CHECK_QTY',
                status: 'FAILED',
                message: `Invalid quantity requested (${quantity}). Quantity must be at least 1.`,
                logged_by: req.user?.id,
                log_type: 'PICK_PROCESS',
                user_first_name: req.user?.first_name,
                user_last_name: req.user?.last_name,
                user_id: req.user?.user_id,
                process_id
            }, res));
            return res.end();
        }

        const { maxQuantity: maxPickLimit } = await getEffectiveMaxPickQuantity();
        if (quantity > maxPickLimit) {
            logs.push(await createAndSendLog({
                entity_number: resolvedModelNumber,
                activity: 'CHECK_QTY',
                status: 'FAILED',
                message: `Requested quantity (${quantity}) exceeds maximum safety limit of ${maxPickLimit}.`,
                logged_by: req.user?.id,
                log_type: 'PICK_PROCESS',
                user_first_name: req.user?.first_name,
                user_last_name: req.user?.last_name,
                user_id: req.user?.user_id,
                process_id
            }, res));
            return res.end();
        }

        let candidates = [];

        if (hasManualSerials) {
            // Mode B: Manual Specific Serials list
            if (manualSerialList.length < quantity) {
                logs.push(await createAndSendLog({
                    entity_number: resolvedModelNumber,
                    activity: 'CHECK_QTY',
                    status: 'FAILED',
                    message: `Provided serial count (${manualSerialList.length}) is less than required quantity (${quantity}).`,
                    logged_by: req.user?.id,
                    log_type: 'PICK_PROCESS',
                    user_first_name: req.user?.first_name,
                    user_last_name: req.user?.last_name,
                    user_id: req.user?.user_id,
                    process_id
                }, res));
                return res.end();
            }

            candidates = await db.put.findAll({
                where: {
                    serial_number: { [Op.in]: manualSerialList },
                    pick_id: null
                },
                include: [
                    { model: db.handling_unit },
                    { model: db.compartment, required: false }
                ]
            }) || [];

            if (candidates.length < manualSerialList.length) {
                const foundSerials = new Set(candidates.map(c => c.serial_number));
                const missing = manualSerialList.filter(s => !foundSerials.has(s));
                logs.push(await createAndSendLog({
                    entity_number: resolvedModelNumber,
                    activity: 'FETCH_DETAILS',
                    status: 'FAILED',
                    message: `Some scanned serials are not available in inventory or already picked: ${missing.join(', ')}`,
                    logged_by: req.user?.id,
                    log_type: 'PICK_PROCESS',
                    user_first_name: req.user?.first_name,
                    user_last_name: req.user?.last_name,
                    user_id: req.user?.user_id,
                    process_id
                }, res));
                return res.end();
            }

            if (targetHuId) {
                const wrongBin = candidates.find(
                    (c) => (c.handling_unit?.hu_id || '').toLowerCase() !== targetHuId.toLowerCase()
                );
                if (wrongBin) {
                    logs.push(await createAndSendLog({
                        entity_number: wrongBin.serial_number || resolvedModelNumber,
                        activity: 'FETCH_DETAILS',
                        status: 'FAILED',
                        message: `Serial ${wrongBin.serial_number} is seated in "${wrongBin.handling_unit?.hu_id || 'Unassigned'}", not Bin ${targetHuId}.`,
                        ...entryBinSlot(wrongBin, targetHuId, targetCompartmentNumber),
                        logged_by: req.user?.id,
                        log_type: 'PICK_PROCESS',
                        user_first_name: req.user?.first_name,
                        user_last_name: req.user?.last_name,
                        user_id: req.user?.user_id,
                        process_id
                    }, res));
                    return res.end();
                }
            }

            if (targetCompartmentNumber !== null && !isNaN(targetCompartmentNumber)) {
                const wrongSlot = candidates.find(
                    (c) => c.compartment?.compartment_number !== targetCompartmentNumber
                );
                if (wrongSlot) {
                    logs.push(await createAndSendLog({
                        entity_number: wrongSlot.serial_number || resolvedModelNumber,
                        activity: 'FETCH_DETAILS',
                        status: 'FAILED',
                        message: `Serial ${wrongSlot.serial_number} is not currently seated in compartment #${targetCompartmentNumber}.`,
                        ...entryBinSlot(wrongSlot, targetHuId, targetCompartmentNumber),
                        logged_by: req.user?.id,
                        log_type: 'PICK_PROCESS',
                        user_first_name: req.user?.first_name,
                        user_last_name: req.user?.last_name,
                        user_id: req.user?.user_id,
                        process_id
                    }, res));
                    return res.end();
                }
            }

            const { otherLockMap } = await getActiveBinLocks(req.user);
            const lockedCandidate = candidates.find((c) => {
                const huKey = c.handling_unit?.hu_id ? String(c.handling_unit.hu_id).trim().toUpperCase() : '';
                return huKey && Boolean(otherLockMap[huKey]);
            });
            if (lockedCandidate) {
                const huKey = String(lockedCandidate.handling_unit.hu_id).trim().toUpperCase();
                const lockOwner = otherLockMap[huKey]?.locked_by_name || 'another operator';
                logs.push(await createAndSendLog({
                    entity_number: lockedCandidate.serial_number || resolvedModelNumber,
                    activity: 'FETCH_DETAILS',
                    status: 'FAILED',
                    message: `Bin ${huKey} (serial ${lockedCandidate.serial_number}) is currently in use by ${lockOwner}.`,
                    ...entryBinSlot(lockedCandidate, targetHuId, targetCompartmentNumber),
                    logged_by: req.user?.id,
                    log_type: 'PICK_PROCESS',
                    user_first_name: req.user?.first_name,
                    user_last_name: req.user?.last_name,
                    user_id: req.user?.user_id,
                    process_id
                }, res));
                return res.end();
            }
        } else {
            // Mode A: FIFO Auto-Selection (AVAILABLE first, then HOLD allowed; skip bins locked by other operators)
            const { otherLockMap } = await getActiveBinLocks(req.user);
            const isPgPick = db.sequelize.getDialect() === 'postgres';
            const putStatusCol = isPgPick ? '"put"."pick_status"' : 'put.pick_status';
            const allCandidates = await db.put.findAll({
                where: {
                    model_number: resolvedModelNumber,
                    pick_id: null,
                    pick_status: { [Op.in]: ['AVAILABLE', 'HOLD'] }
                },
                include: [
                    { model: db.handling_unit },
                    { model: db.compartment, required: false }
                ],
                order: [
                    [db.sequelize.literal(`CASE WHEN ${putStatusCol} = 'HOLD' THEN 1 ELSE 0 END`), 'ASC'],
                    ['birth_date', 'ASC']
                ]
            }) || [];

            candidates = allCandidates.filter((c) => {
                const huKey = c.handling_unit?.hu_id ? String(c.handling_unit.hu_id).trim().toUpperCase() : '';
                return !huKey || !otherLockMap[huKey];
            });

            // If a specific serial was scanned to initiate, place it first in line
            if (seedSerial) {
                const seedIdx = candidates.findIndex(c => c.serial_number === seedSerial);
                if (seedIdx > 0) {
                    const [seedItem] = candidates.splice(seedIdx, 1);
                    candidates.unshift(seedItem);
                }
            }

            if (candidates.length < quantity) {
                logs.push(await createAndSendLog({
                    entity_number: resolvedModelNumber,
                    activity: 'FETCH_DETAILS',
                    status: 'FAILED',
                    message: `Insufficient unlocked inventory for model ${resolvedModelNumber}. Available: ${candidates.length}, Requested: ${quantity}.`,
                    logged_by: req.user?.id,
                    log_type: 'PICK_PROCESS',
                    user_first_name: req.user?.first_name,
                    user_last_name: req.user?.last_name,
                    user_id: req.user?.user_id,
                    process_id
                }, res));
                return res.end();
            }
        }

        // Loop and validate candidates against MES until target quantity is reached
        let validSerialNumbers = [];
        const holdMetaByPutId = new Map();

        for (let i = 0; i < candidates.length; i++) {
            const putEntry = candidates[i];
            safeWriteSSE(res, {
                entity_number: resolvedModelNumber,
                activity: 'FETCH_DETAILS',
                status: 'IN_PROGRESS',
                message: `Verifying MES status for serial ${putEntry.serial_number} (${validSerialNumbers.length}/${quantity} confirmed)...`,
                completed: false,
                process_id
            });

            // 1. Concurrent MES PV Status, WIP Hold, & Excel Hold Checks
            const [pvStatusResponse, getWipSerialResponse, excelHold] = await Promise.all([
                getPVStatusCheck(putEntry.serial_number, pickProcessStep),
                getWipBySerialNumber(putEntry.serial_number),
                lookupHoldSerial(putEntry.serial_number, { refreshIfStale: true }),
            ]);

            if (pvStatusResponse?.isError) {
                if (hasManualSerials) {
                    logs.push(await createAndSendLog({
                        entity_number: putEntry.serial_number,
                        activity: 'FETCH_DETAILS',
                        status: 'FAILED',
                        message: `PV Status API check failed for serial ${putEntry.serial_number}: ${pvStatusResponse?.error?.message || 'Error'}`,
                        ...entryBinSlot(putEntry, targetHuId, targetCompartmentNumber),
                        logged_by: req.user?.id,
                        log_type: 'PICK_PROCESS',
                        user_first_name: req.user?.first_name,
                        user_last_name: req.user?.last_name,
                        user_id: req.user?.user_id,
                        process_id
                    }, res));
                    return res.end();
                }
                // In auto mode, skip to next candidate
                continue;
            }

            await putEntry.update({ pv_status: pvStatusResponse === 'PASS' ? 'PASS' : 'FAIL' });
            if (pvStatusResponse !== 'PASS') {
                if (hasManualSerials) {
                    logs.push(await createAndSendLog({
                        entity_number: putEntry.serial_number,
                        activity: 'CHECK_STATUS',
                        status: 'FAILED',
                        message: `Serial ${putEntry.serial_number} failed PV Status check (Result: ${pvStatusResponse}).`,
                        ...entryBinSlot(putEntry, targetHuId, targetCompartmentNumber),
                        logged_by: req.user?.id,
                        log_type: 'PICK_PROCESS',
                        user_first_name: req.user?.first_name,
                        user_last_name: req.user?.last_name,
                        user_id: req.user?.user_id,
                        process_id
                    }, res));
                    return res.end();
                }
                continue;
            }

            // 2. Process WIP Hold Check Result
            if (getWipSerialResponse?.isError) {
                if (hasManualSerials) {
                    logs.push(await createAndSendLog({
                        entity_number: putEntry.serial_number,
                        activity: 'FETCH_DETAILS',
                        status: 'FAILED',
                        message: `Get WIP API failed for serial ${putEntry.serial_number}.`,
                        ...entryBinSlot(putEntry, targetHuId, targetCompartmentNumber),
                        logged_by: req.user?.id,
                        log_type: 'PICK_PROCESS',
                        user_first_name: req.user?.first_name,
                        user_last_name: req.user?.last_name,
                        user_id: req.user?.user_id,
                        process_id
                    }, res));
                    return res.end();
                }
                continue;
            }

            const isMesHold = Boolean(getWipSerialResponse.data?.CurrentlyOnHold);
            const holdMeta = await syncAndFormatHoldForPick(putEntry, excelHold, isMesHold);
            if (holdMeta.isHold) {
                holdMetaByPutId.set(putEntry.id, holdMeta);
            }

            validSerialNumbers.push(putEntry);
            if (validSerialNumbers.length === quantity) {
                break;
            }
        }

        if (validSerialNumbers.length < quantity) {
            logs.push(await createAndSendLog({
                entity_number: resolvedModelNumber,
                activity: 'CHECK_QTY',
                status: 'FAILED',
                message: `Insufficient valid parts meeting MES criteria (${validSerialNumbers.length}/${quantity} passed).`,
                logged_by: req.user?.id,
                log_type: 'PICK_PROCESS',
                user_first_name: req.user?.first_name,
                user_last_name: req.user?.last_name,
                user_id: req.user?.user_id,
                process_id
            }, res));
            return res.end();
        }

        logs.push(await createAndSendLog({
            entity_number: resolvedModelNumber,
            activity: 'FETCH_DETAILS',
            status: 'SUCCESS',
            message: `Successfully verified ${validSerialNumbers.length} serial numbers for model ${resolvedModelNumber}.`,
            logged_by: req.user?.id,
            log_type: 'PICK_PROCESS',
            user_first_name: req.user?.first_name,
            user_last_name: req.user?.last_name,
            user_id: req.user?.user_id,
            process_id
        }, res));
        activeProgressStep++;

        logs.push(await createAndSendLog({
            entity_number: resolvedModelNumber,
            activity: 'CHECK_QTY',
            status: 'SUCCESS',
            message: `Required quantity (${quantity}/${quantity}) verified and confirmed.`,
            logged_by: req.user?.id,
            log_type: 'PICK_PROCESS',
            user_first_name: req.user?.first_name,
            user_last_name: req.user?.last_name,
            user_id: req.user?.user_id,
            process_id
        }, res));
        activeProgressStep++;

        // Update Board History for all verified units
        let updatedEntries = [];
        const failedBoardUpdates = [];
        for (let i = 0; i < validSerialNumbers.length; i++) {
            const putEntry = validSerialNumbers[i];
            safeWriteSSE(res, {
                entity_number: resolvedModelNumber,
                activity: 'CHECK_STATUS',
                status: 'IN_PROGRESS',
                message: `Updating board history in MES for serial ${putEntry.serial_number} (${i + 1}/${validSerialNumbers.length})...`,
                completed: false,
                process_id
            });

            const updateResponse = await updateBoardHistory({
                serialNumber: putEntry.serial_number,
                processName: pickProcessStep,
                userId: req.user?.user_id || 'SYSTEM',
                startTime: startTime,
                endTime: moment().format('MM/DD/YYYY hh:mm:ss A'),
                result: 'P'
            });

            const updateFailed =
                Boolean(updateResponse?.isError) ||
                (typeof updateResponse === 'string' && updateResponse.toLowerCase() !== 'pass');

            if (!updateFailed) {
                updatedEntries.push(putEntry);
            } else {
                const reason = updateResponse?.error?.message || (typeof updateResponse === 'string' ? updateResponse : 'Board History Update Failed.');
                failedBoardUpdates.push({ putEntry, reason });
                if (updatedEntries.length === 0) {
                    logs.push(await createAndSendLog({
                        entity_number: putEntry.serial_number,
                        activity: 'CHECK_STATUS',
                        status: 'FAILED',
                        message: `MES Kanban-Out update failed for serial ${putEntry.serial_number}: ${reason}`,
                        ...entryBinSlot(putEntry, targetHuId, targetCompartmentNumber),
                        logged_by: req.user?.id,
                        log_type: 'PICK_PROCESS',
                        user_first_name: req.user?.first_name,
                        user_last_name: req.user?.last_name,
                        user_id: req.user?.user_id,
                        process_id
                    }, res));
                    return res.end();
                }
                break;
            }
        }

        const pickedHoldEntries = updatedEntries.filter((e) => holdMetaByPutId.has(e.id));
        const holdSummarySuffix = pickedHoldEntries.length > 0
            ? ` (HOLD serials allowed: ${pickedHoldEntries.map((e) => `${e.serial_number}${holdMetaByPutId.get(e.id)?.holdReason ? `: ${holdMetaByPutId.get(e.id).holdReason}` : ''}`).join('; ')})`
            : '';

        if (failedBoardUpdates.length === 0) {
            logs.push(await createAndSendLog({
                entity_number: resolvedModelNumber,
                activity: 'CHECK_STATUS',
                status: 'SUCCESS',
                message: `MES Kanban board history updated for all ${updatedEntries.length} serial numbers.${holdSummarySuffix}`,
                ...(pickedHoldEntries.length > 0 ? {
                    is_hold: true,
                    hold_reason: holdMetaByPutId.get(pickedHoldEntries[0].id)?.holdReason || null,
                    hold_source: holdMetaByPutId.get(pickedHoldEntries[0].id)?.holdSource || null,
                    hold_type: holdMetaByPutId.get(pickedHoldEntries[0].id)?.holdType || null,
                } : {}),
                logged_by: req.user?.id,
                log_type: 'PICK_PROCESS',
                user_first_name: req.user?.first_name,
                user_last_name: req.user?.last_name,
                user_id: req.user?.user_id,
                process_id
            }, res));
            activeProgressStep++;
        }

        const finalActivity = skipFile ? 'PICK_COMPLETED' : 'FILE_GENERATED';
        const pickedCompartmentNumbers = updatedEntries
            .map(pt => pt.compartment?.compartment_number)
            .filter((n) => typeof n === 'number');

        safeWriteSSE(res, {
            entity_number: resolvedModelNumber,
            activity: finalActivity,
            status: 'IN_PROGRESS',
            message: skipFile
                ? `Finalizing pick & updating compartment status for ${updatedEntries.length} item(s)...`
                : `Generating pick order text file for ${updatedEntries.length} line items...`,
            completed: false,
            process_id
        });

        let genFileName = null;
        let newFile = null;

        if (!skipFile) {
            // Calculate 2-digit sequential order run for this model (e.g. SA005157-PICK-01)
            const existingPickCount = await db.files.count({
                where: {
                    name: { [Op.like]: `PICK_${resolvedModelNumber}_%` }
                }
            });
            const pickSeq = String(existingPickCount + 1).padStart(2, '0');
            genFileName = `PICK_${resolvedModelNumber}_${pickSeq}_${Date.now()}.txt`;
            const dirPath = process.env.Pick_Text_File_Path || path.join('uploads', 'files', 'pick');
            if (!fs.existsSync(dirPath)) {
                fs.mkdirSync(dirPath, { recursive: true });
            }
            const filePath = path.join(dirPath, genFileName);

            const uploadDir = getMonthlyUploadDir(path.join('uploads', 'files', 'pick'));
            if (!fs.existsSync(uploadDir)) {
                fs.mkdirSync(uploadDir, { recursive: true });
            }
            const uploadFilePath = path.join(uploadDir, genFileName);

            // Build Kardex Pick Order content: <MODEL>-PICK-<01>|serial|model|1|binName|totalCount
            const pickOrderNumber = `${resolvedModelNumber}-PICK-${pickSeq}`;
            const totalCount = updatedEntries.length;
            const content = updatedEntries.map((pt) => {
                const binName = pt?.handling_unit?.hu_id || '';
                return `${pickOrderNumber}|${pt?.serial_number}|${pt?.model_number || resolvedModelNumber}|1|${binName}|${totalCount}`;
            }).join('\r\n');

            fs.writeFileSync(filePath, content, 'ascii');
            fs.writeFileSync(uploadFilePath, content, 'ascii');
            const fileStats = fs.statSync(uploadFilePath);

            newFile = await db.files.create({
                name: genFileName,
                size: fileStats.size,
                type: 'text/plain',
                path: uploadFilePath,
                created_by: req.user?.id,
                updated_by: req.user?.id
            });
        }

        const entryIds = updatedEntries.map(e => e.id);
        let latestHuStatus = null;
        const savedPickEntry = await db.sequelize.transaction(async (transaction) => {
            if (entryIds.length > 0) {
                const availableCount = await db.put.count({
                    where: { id: entryIds, pick_id: null },
                    transaction
                });
                if (availableCount < entryIds.length) {
                    throw new Error('One or more serials were already picked by another operator just now.');
                }
            }

            const createdPick = await db.pick.create(
                {
                    model_number: resolvedModelNumber,
                    quantity: updatedEntries.length,
                    process_status: pickProcessStep,
                    entered_by: req.user?.id || 'SYSTEM',
                    text_file_id: newFile ? newFile.id : null
                },
                { transaction }
            );

            if (entryIds.length > 0) {
                const [claimedRows] = await db.put.update(
                    {
                        pick_status: 'PICKED',
                        process_status: pickProcessStep,
                        compartment_id: null,
                        pick_id: createdPick.id
                    },
                    { where: { id: entryIds, pick_id: null }, transaction }
                );
                if (claimedRows < entryIds.length) {
                    throw new Error('Concurrent pick conflict: serial was just picked by another operator.');
                }

                const compartmentIds = updatedEntries.map(pt => pt.compartment_id).filter(Boolean);
                if (compartmentIds.length > 0) {
                    await db.compartment.update(
                        { status: 'EMPTY', serial_number: null, material_name: null, allocated_at: null, allocated_by: null },
                        { where: { id: compartmentIds }, transaction }
                    );
                }

                const affectedHUIds = Array.from(new Set(updatedEntries.map(pt => pt.handling_unit_id).filter(Boolean)));
                if (affectedHUIds.length > 0) {
                    const allComps = await db.compartment.findAll({
                        where: { handling_unit_id: affectedHUIds },
                        transaction
                    });
                    const compsByHu = new Map();
                    for (const comp of allComps) {
                        if (!compsByHu.has(comp.handling_unit_id)) compsByHu.set(comp.handling_unit_id, []);
                        compsByHu.get(comp.handling_unit_id).push(comp);
                    }
                    const huIdsByStatus = { EMPTY: [], FULL: [], PARTIALLY_FILLED: [] };
                    for (const [, compartments] of compsByHu.entries()) {
                        if (compartments.length > 0) {
                            const allEmpty = compartments.every(c => c.status === 'EMPTY');
                            const allOccupied = compartments.every(c => c.status === 'OCCUPIED');
                            const nextStatus = allEmpty ? 'EMPTY' : (allOccupied ? 'FULL' : 'PARTIALLY_FILLED');
                            huIdsByStatus[nextStatus].push(compartments[0].handling_unit_id);
                            latestHuStatus = nextStatus;
                        }
                    }
                    for (const [nextStatus, ids] of Object.entries(huIdsByStatus)) {
                        if (ids.length > 0) {
                            const updatePayload = {
                                hu_status: nextStatus,
                                last_transaction: 'MATERIAL_PICK',
                                ...(nextStatus === 'EMPTY' ? { storage_status: 'OUTSIDE_KARDEX' } : {})
                            };
                            await db.handling_unit.update(updatePayload, { where: { id: ids }, transaction });
                        }
                    }
                }
            }

            return createdPick;
        });

        const pickOperatorId = req.user?.user_id || (req.user?.id ? String(req.user.id) : 'SYSTEM');
        await recordKanbanTransactionsBulk(
            updatedEntries.map((pt) => ({
                event_type: pickProcessStep,
                event_at: savedPickEntry.scanned_at || new Date(),
                serial_number: pt.serial_number,
                model_number: pt.model_number || resolvedModelNumber,
                revision: pt.revision || null,
                batch_id: pt.batch_id || null,
                family_text: pt.family_text || null,
                hu_id: pt.handling_unit?.hu_id || targetHuId || null,
                compartment_number: pt.compartment?.compartment_number ?? null,
                operator_id: pickOperatorId,
                put_id: pt.id,
                pick_id: savedPickEntry.id,
                source_flow: 'PICK_CREATE',
            }))
        );

        if (failedBoardUpdates.length > 0) {
            const firstFail = failedBoardUpdates[0];
            logs.push(await createAndSendLog({
                entity_number: firstFail.putEntry.serial_number,
                activity: 'CHECK_STATUS',
                status: 'FAILED',
                message: `Partial pick saved (${updatedEntries.length}/${quantity}); MES Kanban-Out failed on ${firstFail.putEntry.serial_number}: ${firstFail.reason}`,
                ...entryBinSlot(firstFail.putEntry, targetHuId, targetCompartmentNumber),
                pick_id: savedPickEntry.id,
                logged_by: req.user?.id,
                log_type: 'PICK_PROCESS',
                user_first_name: req.user?.first_name,
                user_last_name: req.user?.last_name,
                user_id: req.user?.user_id,
                process_id
            }, res));
            await savedPickEntry.setLogs(logs);
            return res.end();
        }

        logs.push(await createAndSendLog({
            entity_number: resolvedModelNumber,
            activity: finalActivity,
            status: 'SUCCESS',
            message: skipFile
                ? `Pick completed for ${updatedEntries.length} unit(s) (${updatedEntries.map(e => e.serial_number).join(', ')}). MES Kanban-Out updated.${holdSummarySuffix}`
                : `File ${genFileName} generated successfully with ${updatedEntries.length} line items.${holdSummarySuffix}`,
            success: true,
            is_hold: pickedHoldEntries.length > 0,
            ...(pickedHoldEntries.length > 0 ? {
                hold_reason: holdMetaByPutId.get(pickedHoldEntries[0].id)?.holdReason || null,
                hold_source: holdMetaByPutId.get(pickedHoldEntries[0].id)?.holdSource || null,
                hold_type: holdMetaByPutId.get(pickedHoldEntries[0].id)?.holdType || null,
            } : {}),
            fileName: genFileName,
            file_id: newFile ? newFile.id : null,
            pick_id: savedPickEntry.id,
            lineCount: updatedEntries.length,
            serial_number: updatedEntries[0]?.serial_number || null,
            compartment_number: pickedCompartmentNumbers[0] ?? null,
            picked_serials: updatedEntries.map(e => e.serial_number),
            hu_status: latestHuStatus,
            logged_by: req.user?.id,
            log_type: 'PICK_PROCESS',
            user_first_name: req.user?.first_name,
            user_last_name: req.user?.last_name,
            user_id: req.user?.user_id,
            process_id
        }, res));

        await savedPickEntry.setLogs(logs);
        return res.end();
    }
    catch (err) {
        const activeStep = progressTimeline[activeProgressStep] || 'FETCH_DETAILS';
        await createAndSendLog({
            entity_number: rawInput,
            activity: activeStep,
            status: 'FAILED',
            message: err?.message || String(err),
            logged_by: req.user?.id,
            log_type: 'PICK_PROCESS',
            user_first_name: req.user?.first_name,
            user_last_name: req.user?.last_name,
            user_id: req.user?.user_id,
            process_id
        }, res);
        return res.end();
    }
});

function entryBinSlot(putEntry, fallbackHuId = null, fallbackSlot = null) {
    const huId = putEntry?.handling_unit?.hu_id || fallbackHuId || null;
    const rawSlot = putEntry?.compartment?.compartment_number;
    const compNum = rawSlot != null ? rawSlot : (Number.isInteger(fallbackSlot) ? fallbackSlot : null);
    return {
        hu_id: huId ? String(huId).trim() : null,
        compartment_number: compNum,
    };
}

async function createAndSendLog(log, res) {
    const entry = {
        ...(res?.locals?.logContext || {}),
        ...log,
    };
    let saved = null;
    try {
        saved = await db.log.create(entry);
    } catch (dbErr) {
        if (entry?.message && typeof entry.message === 'string') {
            try {
                saved = await db.log.create({
                    ...entry,
                    message: entry.message.slice(0, 250)
                });
            } catch (e) {
                console.error('Failed to persist log in DB:', e.message);
            }
        }
    }
    const payload = {
        ...entry,
        ...(saved ? saved.get() : {}),
        message: entry.message,
        completed: true
    };
    safeWriteSSE(res, payload);
    return saved || { id: null, ...entry };
}

// ─────────────────────────────────────────────────────────────────────────────
// POST /pick/plan
// Calculates FIFO inventory allocation across Handling Units (Bins)
// Returns bin breakdown with quantities without executing Kanban-Out or altering DB
// ─────────────────────────────────────────────────────────────────────────────
exports.getPickPlan = asyncHandler(async (req, res) => {
    try {
        const { modelNumber: rawModelParam, quantity = 1 } = req.body;
        const cleanInput = String(rawModelParam || '').trim();
        const { maxQuantity: maxPickLimit } = await getEffectiveMaxPickQuantity();
        const reqQty = Math.min(Math.max(1, parseInt(quantity, 10) || 1), maxPickLimit);

        if (!cleanInput) {
            return res.status(400).json({ error: 'Model number or serial number is required.' });
        }

        // 1. Resolve model number if a serial number was scanned instead
        let resolvedModelNumber = cleanInput;
        let seedSerial = null;
        const matchedSerial = await db.put.findOne({
            where: { serial_number: cleanInput }
        });
        if (matchedSerial && matchedSerial.model_number) {
            resolvedModelNumber = matchedSerial.model_number;
            seedSerial = cleanInput;
        }

        // 2. Count total pickable units (AVAILABLE + HOLD) in Kardex for this model
        const [totalAvailable, holdCount] = await Promise.all([
            db.put.count({
                where: {
                    model_number: resolvedModelNumber,
                    pick_id: null,
                    pick_status: { [Op.in]: ['AVAILABLE', 'HOLD'] }
                }
            }),
            db.put.count({
                where: {
                    model_number: resolvedModelNumber,
                    pick_id: null,
                    pick_status: 'HOLD'
                }
            })
        ]);

        if (totalAvailable === 0) {
            return res.status(200).json({
                resolvedModelNumber,
                requestedQuantity: reqQty,
                totalAvailable: 0,
                holdCount,
                allocatedQuantity: 0,
                bins: [],
                message: `No available inventory found for model "${resolvedModelNumber}".`
            });
        }

        // 3. Find unlocked candidates according to FIFO (scanned seedSerial first, AVAILABLE before HOLD, birth_date ASC)
        const { otherLockMap, lockedHuPkIds } = await getLockedHandlingUnitPksForOtherUsers(req.user);
        const planWhere = lockedHuPkIds.length > 0
            ? {
                model_number: resolvedModelNumber,
                pick_id: null,
                pick_status: { [Op.in]: ['AVAILABLE', 'HOLD'] },
                [Op.or]: [
                    { handling_unit_id: { [Op.is]: null } },
                    { handling_unit_id: { [Op.notIn]: lockedHuPkIds } }
                ]
            }
            : {
                model_number: resolvedModelNumber,
                pick_id: null,
                pick_status: { [Op.in]: ['AVAILABLE', 'HOLD'] }
            };

        const isPg = db.sequelize.getDialect() === 'postgres';
        const putSerialCol = isPg ? '"put"."serial_number"' : 'put.serial_number';
        const putStatusCol = isPg ? '"put"."pick_status"' : 'put.pick_status';
        const holdLastOrder = [
            db.sequelize.literal(`CASE WHEN ${putStatusCol} = 'HOLD' THEN 1 ELSE 0 END`),
            'ASC'
        ];
        const orderClause = seedSerial
            ? [
                [db.sequelize.literal(`CASE WHEN ${putSerialCol} = ${db.sequelize.escape(seedSerial)} THEN 0 ELSE 1 END`), 'ASC'],
                holdLastOrder,
                ['birth_date', 'ASC']
            ]
            : [holdLastOrder, ['birth_date', 'ASC']];

        const candidates = await db.put.findAll({
            where: planWhere,
            include: [
                { model: db.compartment, required: false },
                { model: db.handling_unit, required: false }
            ],
            order: orderClause,
            limit: reqQty
        });

        // 4. Group candidates by Handling Unit (Bin)
        const binMap = new Map();

        for (const item of candidates) {
            const huId = item.handling_unit?.hu_id || 'NO_BIN';
            const huPk = item.handling_unit_id || null;

            if (!binMap.has(huId)) {
                binMap.set(huId, {
                    hu_id: huId,
                    handling_unit_id: huPk,
                    storage_status: item.handling_unit?.storage_status || 'UNKNOWN',
                    vlm_name: item.handling_unit?.vlm_name || null,
                    location_code: item.handling_unit?.location_code || null,
                    qty: 0,
                    serials: [],
                    compartments: [],
                    items: []
                });
            }

            const binEntry = binMap.get(huId);
            binEntry.qty += 1;
            binEntry.serials.push(item.serial_number);
            if (item.compartment?.compartment_number) {
                binEntry.compartments.push(item.compartment.compartment_number);
            }
            binEntry.items.push({
                id: item.id,
                serial_number: item.serial_number,
                model_number: item.model_number,
                compartment_number: item.compartment?.compartment_number || null,
                compartment_id: item.compartment_id,
                birth_date: item.birth_date,
                process_status: item.process_status || null,
                pick_status: item.pick_status || 'AVAILABLE',
                hold_reason: item.hold_reason || null,
                hold_source: item.hold_source || null,
                hold_type: item.hold_type || null
            });
        }

        const bins = Array.from(binMap.values());

        return res.status(200).json({
            resolvedModelNumber,
            requestedQuantity: reqQty,
            totalAvailable,
            holdCount,
            allocatedQuantity: candidates.length,
            bins,
            totalBins: bins.length,
            lockedBins: Object.values(otherLockMap)
        });

    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /pick/create-bin/:huId/:modelNumber/:qty?serials=...
// Isolated Bin-Wise Pick Execution with SSE live stream:
// Only performs MES Kanban-Out and compartment clearing for units in the scanned bin.
// ─────────────────────────────────────────────────────────────────────────────
exports.createBinPick = asyncHandler(async (req, res) => {
    const startTime = moment().format('MM/DD/YYYY hh:mm:ss A');
    const process_id = uuid4();
    const { huId: rawHuId, modelNumber: rawModelParam, qty: rawQty } = req.params;
    const targetHuId = decodeURIComponent(rawHuId || '').trim();
    const resolvedModelNumber = decodeURIComponent(rawModelParam || '').trim();
    const quantity = Number(rawQty) || 1;
    const pickProcessStep = process.env.KanbanOutProcessStep || 'KANBAN-OUT';
    const serialsQuery = req.query?.serials;
    const logs = [];
    if (res) {
        res.locals = res.locals || {};
        res.locals.logContext = {
            hu_id: targetHuId && targetHuId !== 'NO_BIN' ? targetHuId : null,
            compartment_number: null,
        };
    }

    try {
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');
        res.flushHeaders();

        // 1. Initial SSE event
        safeWriteSSE(res, {
            entity_number: `${targetHuId} (${resolvedModelNumber})`,
            activity: 'FETCH_DETAILS',
            status: 'IN_PROGRESS',
            message: `Starting pick validation for Bin ${targetHuId} (${resolvedModelNumber}, ${quantity} units)...`,
            completed: false,
            process_id
        });

        // 2. Resolve candidates for this specific bin
        let candidates = [];
        let huRecord = null;
        if (targetHuId !== 'NO_BIN') {
            huRecord = await db.handling_unit.findOne({ where: { hu_id: targetHuId } });
        }

        const isPgBin = db.sequelize.getDialect() === 'postgres';
        const binStatusCol = isPgBin ? '"put"."pick_status"' : 'put.pick_status';
        const whereCondition = {
            model_number: resolvedModelNumber,
            pick_id: null,
            pick_status: { [Op.in]: ['AVAILABLE', 'HOLD'] }
        };
        if (huRecord) {
            whereCondition.handling_unit_id = huRecord.id;
        }

        if (serialsQuery) {
            const manualSerialList = serialsQuery.split(',').map(s => decodeURIComponent(s).trim()).filter(Boolean);
            if (manualSerialList.length > 0) {
                whereCondition.serial_number = { [Op.in]: manualSerialList };
            }
        }

        candidates = await db.put.findAll({
            where: whereCondition,
            include: [{ model: db.compartment, required: false }],
            order: [
                [db.sequelize.literal(`CASE WHEN ${binStatusCol} = 'HOLD' THEN 1 ELSE 0 END`), 'ASC'],
                ['birth_date', 'ASC']
            ],
            limit: quantity
        });

        if (!candidates || candidates.length === 0) {
            logs.push(await createAndSendLog({
                entity_number: targetHuId,
                activity: 'FETCH_DETAILS',
                status: 'FAILED',
                message: `No available inventory found in Bin ${targetHuId} for model ${resolvedModelNumber}.`,
                logged_by: req.user?.id,
                log_type: 'PICK_PROCESS',
                user_first_name: req.user?.first_name,
                user_last_name: req.user?.last_name,
                user_id: req.user?.user_id,
                process_id
            }, res));
            return res.end();
        }

        // 3. MES Validation per serial in this bin
        let validSerialNumbers = [];
        const binHoldMetaByPutId = new Map();
        for (let i = 0; i < candidates.length; i++) {
            const putEntry = candidates[i];
            safeWriteSSE(res, {
                entity_number: putEntry.serial_number,
                activity: 'FETCH_DETAILS',
                status: 'IN_PROGRESS',
                message: `[Bin ${targetHuId}] Verifying MES status for serial ${putEntry.serial_number} (${validSerialNumbers.length}/${candidates.length})...`,
                completed: false,
                process_id
            });

            const [pvStatusResponse, getWipSerialResponse, excelHold] = await Promise.all([
                getPVStatusCheck(putEntry.serial_number, pickProcessStep),
                getWipBySerialNumber(putEntry.serial_number),
                lookupHoldSerial(putEntry.serial_number, { refreshIfStale: true }),
            ]);

            if (pvStatusResponse?.isError || pvStatusResponse !== 'PASS') {
                logs.push(await createAndSendLog({
                    entity_number: putEntry.serial_number,
                    activity: 'CHECK_STATUS',
                    status: 'FAILED',
                    message: `[Bin ${targetHuId}] Serial ${putEntry.serial_number} failed PV Status check (${pvStatusResponse?.error?.message || pvStatusResponse}).`,
                    ...entryBinSlot(putEntry, huRecord?.hu_id || (targetHuId !== 'NO_BIN' ? targetHuId : null)),
                    logged_by: req.user?.id,
                    log_type: 'PICK_PROCESS',
                    user_first_name: req.user?.first_name,
                    user_last_name: req.user?.last_name,
                    user_id: req.user?.user_id,
                    process_id
                }, res));
                return res.end();
            }

            const isMesHold = Boolean(getWipSerialResponse?.data?.CurrentlyOnHold);
            const holdMeta = await syncAndFormatHoldForPick(putEntry, excelHold, isMesHold);
            if (holdMeta.isHold) {
                binHoldMetaByPutId.set(putEntry.id, holdMeta);
            }

            validSerialNumbers.push(putEntry);
        }

        // 4. Update Board History (Kanban-Out) for verified units in this bin
        let updatedEntries = [];
        for (let i = 0; i < validSerialNumbers.length; i++) {
            const putEntry = validSerialNumbers[i];
            safeWriteSSE(res, {
                entity_number: putEntry.serial_number,
                activity: 'CHECK_STATUS',
                status: 'IN_PROGRESS',
                message: `[Bin ${targetHuId}] Updating Kanban-Out in MES for serial ${putEntry.serial_number} (${i + 1}/${validSerialNumbers.length})...`,
                completed: false,
                process_id
            });

            await updateBoardHistory({
                serialNumber: putEntry.serial_number,
                processName: pickProcessStep,
                userId: req.user?.user_id || 'SYSTEM',
                startTime: startTime,
                endTime: moment().format('MM/DD/YYYY hh:mm:ss A'),
                result: 'P'
            });

            updatedEntries.push(putEntry);
        }

        logs.push(await createAndSendLog({
            entity_number: targetHuId,
            activity: 'CHECK_STATUS',
            status: 'SUCCESS',
            message: `[Bin ${targetHuId}] MES Kanban-Out completed for ${updatedEntries.length} serial numbers.`,
            logged_by: req.user?.id,
            log_type: 'PICK_PROCESS',
            user_first_name: req.user?.first_name,
            user_last_name: req.user?.last_name,
            user_id: req.user?.user_id,
            process_id
        }, res));

        // 5. Generate Kardex Pick text file for this bin
        const existingPickCount = await db.files.count({
            where: {
                name: { [Op.like]: `PICK_${resolvedModelNumber}_%` }
            }
        });
        const pickSeq = String(existingPickCount + 1).padStart(2, '0');
        const cleanHuForFile = targetHuId.replace(/[^a-zA-Z0-9_-]/g, '_');
        const genFileName = `PICK_${resolvedModelNumber}_${cleanHuForFile}_${pickSeq}_${Date.now()}.txt`;
        const dirPath = process.env.Pick_Text_File_Path || path.join('uploads', 'files', 'pick');
        if (!fs.existsSync(dirPath)) {
            fs.mkdirSync(dirPath, { recursive: true });
        }
        const filePath = path.join(dirPath, genFileName);

        const uploadDir = getMonthlyUploadDir(path.join('uploads', 'files', 'pick'));
        if (!fs.existsSync(uploadDir)) {
            fs.mkdirSync(uploadDir, { recursive: true });
        }
        const uploadFilePath = path.join(uploadDir, genFileName);

        const pickOrderNumber = `${resolvedModelNumber}-PICK-${pickSeq}`;
        const totalCount = updatedEntries.length;
        const content = updatedEntries.map((pt) => {
            const binName = targetHuId || pt?.handling_unit?.hu_id || '';
            return `${pickOrderNumber}|${pt?.serial_number}|${pt?.model_number || resolvedModelNumber}|1|${binName}|${totalCount}`;
        }).join('\r\n');

        fs.writeFileSync(filePath, content, 'ascii');
        fs.writeFileSync(uploadFilePath, content, 'ascii');
        const fileStats = fs.statSync(uploadFilePath);

        const newFile = await db.files.create({
            name: genFileName,
            size: fileStats.size,
            type: 'text/plain',
            path: uploadFilePath,
            created_by: req.user?.id,
            updated_by: req.user?.id
        });

        const savedPickEntry = await db.pick.create({
            model_number: resolvedModelNumber,
            quantity: updatedEntries.length,
            process_status: pickProcessStep,
            entered_by: req.user?.id,
            text_file_id: newFile.id
        });
        await savedPickEntry.setPuts(updatedEntries);

        // 6. Update puts and clear compartments for this bin
        const entryIds = updatedEntries.map(e => e.id);
        await db.put.update(
            {
                pick_status: 'PICKED',
                process_status: pickProcessStep,
                compartment_id: null,
                pick_id: savedPickEntry.id
            },
            { where: { id: entryIds } }
        );

        const binPickOperatorId = req.user?.user_id || (req.user?.id ? String(req.user.id) : 'SYSTEM');
        await recordKanbanTransactionsBulk(
            updatedEntries.map((pt) => ({
                event_type: pickProcessStep,
                event_at: savedPickEntry.scanned_at || new Date(),
                serial_number: pt.serial_number,
                model_number: pt.model_number || resolvedModelNumber,
                revision: pt.revision || null,
                batch_id: pt.batch_id || null,
                family_text: pt.family_text || null,
                hu_id: targetHuId && targetHuId !== 'NO_BIN' ? targetHuId : null,
                compartment_number: pt.compartment?.compartment_number ?? null,
                operator_id: binPickOperatorId,
                put_id: pt.id,
                pick_id: savedPickEntry.id,
                source_flow: 'PICK_BIN',
            }))
        );

        if (huRecord) {
            for (const pt of updatedEntries) {
                if (pt.compartment_id) {
                    await db.compartment.update(
                        { status: 'EMPTY', serial_number: null, material_name: null, allocated_at: null, allocated_by: null },
                        { where: { id: pt.compartment_id } }
                    );
                }
            }
            // Clear any compartments matching picked serials in this HU as well
            const pickedSerials = updatedEntries.map(e => e.serial_number);
            await db.compartment.update(
                { status: 'EMPTY', serial_number: null, material_name: null, allocated_at: null, allocated_by: null },
                {
                    where: {
                        handling_unit_id: huRecord.id,
                        serial_number: { [Op.in]: pickedSerials }
                    }
                }
            );

            // Recalculate HU status
            const compartments = await db.compartment.findAll({ where: { handling_unit_id: huRecord.id } });
            if (compartments && compartments.length > 0) {
                const allEmpty = compartments.every(c => c.status === 'EMPTY');
                const allOccupied = compartments.every(c => c.status === 'OCCUPIED');
                const nextStatus = allEmpty ? 'EMPTY' : (allOccupied ? 'FULL' : 'PARTIALLY_FILLED');
                await db.handling_unit.update({ hu_status: nextStatus }, { where: { id: huRecord.id } });
            }
        }

        const pickedBinHoldEntries = updatedEntries.filter((e) => binHoldMetaByPutId.has(e.id));
        const binHoldSuffix = pickedBinHoldEntries.length > 0
            ? ` (HOLD serials allowed: ${pickedBinHoldEntries.map((e) => `${e.serial_number}${binHoldMetaByPutId.get(e.id)?.holdReason ? `: ${binHoldMetaByPutId.get(e.id).holdReason}` : ''}`).join('; ')})`
            : '';

        // 7. Send final success event
        logs.push(await createAndSendLog({
            entity_number: targetHuId,
            activity: 'FILE_GENERATED',
            status: 'SUCCESS',
            message: `[Bin ${targetHuId}] File ${genFileName} generated for ${updatedEntries.length} picked items.${binHoldSuffix}`,
            success: true,
            is_hold: pickedBinHoldEntries.length > 0,
            ...(pickedBinHoldEntries.length > 0 ? {
                hold_reason: binHoldMetaByPutId.get(pickedBinHoldEntries[0].id)?.holdReason || null,
                hold_source: binHoldMetaByPutId.get(pickedBinHoldEntries[0].id)?.holdSource || null,
                hold_type: binHoldMetaByPutId.get(pickedBinHoldEntries[0].id)?.holdType || null,
            } : {}),
            fileName: genFileName,
            file_id: newFile.id,
            pick_id: savedPickEntry.id,
            lineCount: updatedEntries.length,
            hu_id: targetHuId,
            picked_serials: updatedEntries.map(e => e.serial_number),
            logged_by: req.user?.id,
            log_type: 'PICK_PROCESS',
            user_first_name: req.user?.first_name,
            user_last_name: req.user?.last_name,
            user_id: req.user?.user_id,
            process_id
        }, res));

        return res.end();

    } catch (err) {
        await createAndSendLog({
            entity_number: targetHuId,
            activity: 'FILE_GENERATED',
            status: 'FAILED',
            message: err?.message || String(err),
            logged_by: req.user?.id,
            log_type: 'PICK_PROCESS',
            user_first_name: req.user?.first_name,
            user_last_name: req.user?.last_name,
            user_id: req.user?.user_id,
            process_id
        }, res);
        return res.end();
    }
});

exports.getAll = asyncHandler(async (req, res) => {
    try {
        const {
            page = 1,
            size = 10,
            sort = ['id', 'DESC'],
            ...filters
        } = req.query;
        // Build filtering conditions
        const whereConditions = {};
        Object.keys(filters).forEach((key) => {
            const [column, operation] = key.split('.');
            if (operation) {
                if (!whereConditions[column]) whereConditions[column] = {};
                switch (operation) {
                    case 'greaterThan':
                        whereConditions[column][Op.gt] = filters[key];
                        break;
                    case 'lessThan':
                        whereConditions[column][Op.lt] = filters[key];
                        break;
                    case 'contains':
                        whereConditions[column][Op.like] = `% ${filters[key]}% `;
                        break;
                    case 'equals':
                        whereConditions[column][Op.eq] = filters[key];
                        break;
                    default:
                        throw new Error(`Unsupported filter operation: ${operation} `);
                }
            }
        });

        // Calculate pagination values
        const offset = (page - 1) * size;
        const limit = parseInt(size, 10);

        // Perform the query
        const { rows, count } = await db.pick.findAndCountAll({
            where: whereConditions,
            order: safeOrder(sort, ['id', 'model_number', 'quantity', 'scanned_at', 'updated_at'], 'id', 'DESC'),
            limit,
            offset,
            include: [
                {
                    model: db.files,
                    as: 'pick_text_file',
                },
                {
                    model: db.put,
                },
            ],
        });

        // Return paginated results
        res.status(200).json({
            data: rows,
            totalItems: count,
            totalPages: Math.ceil(count / size),
            page: parseInt(page, 10),
        });

    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});


exports.updatePick = asyncHandler(async (req, res) => {
    try {
        const pick = await db.pick.findByPk(req.params.id);
        if (!pick) return res.status(404).json({ error: 'Pick not found' });
        await pick.update(req.body);
        res.status(200).json(pick);
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});


exports.deletePick = asyncHandler(async (req, res) => {
    try {
        const pick = await db.pick.findByPk(req.params.id);
        if (!pick) return res.status(404).json({ error: 'Pick not found' });
        await pick.destroy();
        res.status(204).send();
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

exports.getPick = asyncHandler(async (req, res) => {
    try {
        const pick = await db.pick.findByPk(req.params.id);
        if (!pick) return res.status(404).json({ error: 'Pick not found' });
        res.status(200).json(pick);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

exports.getUndownloadedPicks = asyncHandler(async (req, res) => {
    const { quantity } = req.body;


    if (!quantity || isNaN(quantity) || quantity <= 0) {
        return res.status(400).json({ message: 'Invalid quantity.' });
    }

    try {

        const puts = await db.put.findAll({
            where: {
                pick_id: { [Op.ne]: null },
                pick_file_downloaded: false,
                //'$pick.text_file_downloaded$': false,
                '$pick.text_file_id$': { [Op.ne]: null },
            },
            include: [
                {
                    model: db.pick
                },
                {
                    model: db.handling_unit
                }
            ],
            order: [['scanned_at', 'DESC']],
            limit: Number(quantity),
        })

        if (quantity > puts?.length) {
            return res.status(400).json({
                message: `Only ${puts?.length}/${quantity} files are availbale to download.`
            });
        }

        if (!puts || puts.length === 0) {
            return res.status(404).json({ message: 'No files found to download.' });
        }

        const totalCount = puts.length;
        const content = puts.map((pt) => {
            const m = pt?.model_number || 'MODEL';
            const s = String(pt.pick_id || puts[0]?.pick_id || 1).padStart(2, '0');
            const binName = pt?.handling_unit?.hu_id || '';
            const pickOrderNumber = `${m}-PICK-${s}`;
            return `${pickOrderNumber}|${pt?.serial_number}|${m}|1|${binName}|${totalCount}`;
        }).join('\r\n');

        res.setHeader('Content-Disposition', 'attachment; filename="orders.txt"');
        res.setHeader('Content-Type', 'text/plain');

        for (const pt of puts) {
            await pt.update({ pick_file_downloaded: true });
        }

        const pickIds = new Set(puts.map((pt) => (pt?.pick_id)));
        for (const pickId of pickIds) {
            await db.pick.update({ text_file_downloaded: true }, { where: { id: pickId } })
        }


        // Send the text content as a response
        return res.send(content);

    } catch (error) {
        console.error(error);
        res.status(500).json({ message: 'Internal Server Error' });
    }

});

exports.downloadFile = asyncHandler(async (req, res) => {
    const { id } = req.body;

    if (!id) {
        return res.status(400).json({ message: 'Invalid quantity.' });
    }
    const pick = await db.pick.findByPk(id, { include: [{ model: db.files, foreignKey: 'text_file_id', as: 'pick_text_file' }, { model: db.put }] });

    if (!pick) {
        return res.status(404).json({ message: 'Pick not found' });
    }

    if (!pick.pick_text_file) {
        return res.status(404).json({ message: 'No file found for this pick.' });
    }

    const fileName = pick.pick_text_file?.name;

    const candidatePaths = [
        pick.pick_text_file?.path ? path.resolve(pick.pick_text_file.path) : null,
        path.resolve(`uploads/files/pick/${fileName}`),
        path.resolve(`uploads/files/put/${fileName}`),
        path.resolve('uploads', 'files', 'pick', fileName),
        path.resolve('uploads', 'files', 'put', fileName),
        process.env.Pick_Text_File_Path ? path.resolve(process.env.Pick_Text_File_Path, fileName) : null,
        process.env.Put_Text_File_Path ? path.resolve(process.env.Put_Text_File_Path, fileName) : null,
    ].filter(Boolean);

    const filePath = candidatePaths.find(p => fs.existsSync(p));

    if (!filePath) {
        return res.status(404).send({ error: 'File cannot be downloaded' });
    }

    await pick.update({ text_file_downloaded: true });
    if (pick?.puts) {
        for (const put of pick.puts) {
            await put.update({ pick_file_downloaded: true });
        }
    }

    res.setHeader('File-Name', encodeURIComponent(fileName));
    // Send the file for download
    res.download(filePath, fileName, (err) => {
        if (err) {
            res.status(500).send({ error: 'Error downloading file' });
        }
    });
});

exports.validateSerialForPick = asyncHandler(async (req, res) => {
    const { serialNumber, modelNumber } = req.body;
    if (!serialNumber) {
        return res.status(400).json({ error: 'Serial number is required.' });
    }
    const cleanSerial = String(serialNumber).trim();
    const pickProcessStep = process.env.KanbanOutProcessStep || 'KANBAN-OUT';

    // 1. Check if serial exists in stock and is available
    const putRecord = await db.put.findOne({
        where: {
            serial_number: cleanSerial,
            pick_id: null
        },
        include: [
            { model: db.compartment },
            { model: db.handling_unit }
        ]
    });

    if (!putRecord) {
        const alreadyPicked = await db.put.findOne({ where: { serial_number: cleanSerial } });
        if (alreadyPicked) {
            return res.status(400).json({
                error: `Serial ${cleanSerial} was already picked${alreadyPicked.scanned_at ? ` on ${moment(alreadyPicked.scanned_at).format('MM/DD/YYYY')}` : ''}.`
            });
        }
        return res.status(404).json({ error: `Serial ${cleanSerial} not found in available Kardex inventory.` });
    }

    // 2. Check model match if modelNumber was specified
    if (modelNumber && putRecord.model_number && putRecord.model_number.toUpperCase() !== String(modelNumber).trim().toUpperCase()) {
        return res.status(400).json({
            error: `Serial ${cleanSerial} belongs to model "${putRecord.model_number}", but required model is "${modelNumber}".`
        });
    }

    // 3. PV Status Check (KANBAN-OUT)
    const pvStatusResponse = await getPVStatusCheck(cleanSerial, pickProcessStep);
    if (pvStatusResponse?.isError) {
        return res.status(400).json({
            error: `PV Status API check failed: ${pvStatusResponse?.error?.message || 'Unknown MES error'}`
        });
    }
    await putRecord.update({ pv_status: pvStatusResponse === 'PASS' ? 'PASS' : 'FAIL' });
    if (pvStatusResponse !== 'PASS') {
        return res.status(400).json({
            error: `Serial ${cleanSerial} failed PV Status check (Result: ${pvStatusResponse}). Cannot be picked.`
        });
    }

    // 4. WIP & Excel Hold Check
    const [wipResponse, excelHold] = await Promise.all([
        getWipBySerialNumber(cleanSerial),
        lookupHoldSerial(cleanSerial, { refreshIfStale: true }),
    ]);
    if (wipResponse?.isError) {
        return res.status(400).json({
            error: `WIP Status check failed: ${wipResponse?.error?.message || 'Unknown MES error'}`
        });
    }
    const isMesHold = Boolean(wipResponse?.data?.CurrentlyOnHold);
    const holdMeta = await syncAndFormatHoldForPick(putRecord, excelHold, isMesHold);

    return res.status(200).json({
        success: true,
        message: holdMeta.isHold
            ? `Serial ${cleanSerial} is ON HOLD (${holdMeta.holdReason}) — allowed for PICK.`
            : `Serial ${cleanSerial} verified successfully.`,
        data: {
            id: putRecord.id,
            serial_number: putRecord.serial_number,
            model_number: putRecord.model_number,
            revision: putRecord.revision || null,
            batch_id: putRecord.batch_id || null,
            family_text: putRecord.family_text || null,
            pv_status: 'PASS',
            is_hold: holdMeta.isHold,
            pick_status: putRecord.pick_status || 'AVAILABLE',
            hold_reason: holdMeta.holdReason,
            hold_source: holdMeta.holdSource,
            hold_type: holdMeta.holdType,
            compartment_number: putRecord.compartment?.compartment_number || null,
            handling_unit_id: putRecord.handling_unit_id,
            bin_hu_id: putRecord.handling_unit?.hu_id || null,
            birth_date: putRecord.birth_date
        }
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /pick/max-quantity
// Returns configured Max Pick Quantity (capped at 10,000)
// ─────────────────────────────────────────────────────────────────────────────
exports.getMaxPickQuantity = asyncHandler(async (req, res) => {
    const { maxQuantity, updatedBy, updatedAt } = await getEffectiveMaxPickQuantity();
    return res.status(200).json({
        maxQuantity,
        hardCap: HARD_MAX_PICK_QUANTITY,
        updatedBy,
        updatedAt,
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// PUT /pick/max-quantity  (ADMIN ONLY)
// Allows Admin to change Max Pick Quantity to any integer from 1 to 10,000
// ─────────────────────────────────────────────────────────────────────────────
exports.updateMaxPickQuantity = asyncHandler(async (req, res) => {
    if (req.user?.role !== 'ADMIN') {
        return res.status(403).json({ error: 'Only Admin can change Max Pick Quantity.' });
    }

    const raw = String(req.body?.maxQuantity ?? '').trim();
    if (!/^\d+$/.test(raw)) {
        return res.status(400).json({
            error: `Max quantity must be a whole number between 1 and ${HARD_MAX_PICK_QUANTITY.toLocaleString()}.`,
        });
    }

    const parsed = parseInt(raw, 10);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > HARD_MAX_PICK_QUANTITY) {
        return res.status(400).json({
            error: `Max quantity must be between 1 and ${HARD_MAX_PICK_QUANTITY.toLocaleString()}.`,
        });
    }

    const updatedBy = req.user?.user_id || req.user?.first_name || 'ADMIN';
    const savedRow = await setAppSetting(MAX_PICK_SETTING_KEY, parsed, updatedBy);

    return res.status(200).json({
        maxQuantity: parsed,
        hardCap: HARD_MAX_PICK_QUANTITY,
        updatedBy: savedRow.updated_by || updatedBy,
        updatedAt: savedRow.updated_at || new Date().toISOString(),
        message: `Max pick quantity updated to ${parsed.toLocaleString()}.`,
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// Bin Reservation / Soft-Lock Endpoints (Multi-Operator Concurrency Control)
// ─────────────────────────────────────────────────────────────────────────────
exports.getBinLocks = asyncHandler(async (req, res) => {
    const { locks, lockMap, otherLockMap } = await getActiveBinLocks(req.user);
    return res.status(200).json({
        selectionTtlMs: SELECTION_LOCK_TTL_MS,
        ttlMs: BIN_LOCK_TTL_MS,
        locks,
        lockMap,
        otherLockMap,
    });
});

exports.acquireBinLocksHandler = asyncHandler(async (req, res) => {
    const huIds = req.body?.huIds;
    const modelNumber = req.body?.modelNumber || null;
    const mode = req.body?.mode === 'select' ? 'select' : 'layout';

    if (!Array.isArray(huIds) || huIds.length === 0) {
        return res.status(400).json({ error: 'huIds array is required.' });
    }

    const result = await acquireBinLocks({
        huIds,
        user: req.user,
        modelNumber,
        mode,
    });

    if (!result.ok) {
        const conflictSummary = result.conflicts
            .map((c) => `${c.hu_id} (${c.locked_by_name})`)
            .join(', ');
        return res.status(409).json({
            error: `Others are working on ${conflictSummary}. Select other available bins.`,
            conflicts: result.conflicts,
        });
    }

    return res.status(200).json({
        ok: true,
        ttlMs: result.ttlMs,
        locks: result.locks,
    });
});

exports.heartbeatBinLocksHandler = asyncHandler(async (req, res) => {
    const huIds = req.body?.huIds;
    const modelNumber = req.body?.modelNumber || null;
    const mode = req.body?.mode === 'select' ? 'select' : 'layout';

    if (!Array.isArray(huIds) || huIds.length === 0) {
        return res.status(200).json({ ok: true, locks: [], conflicts: [] });
    }

    const result = await heartbeatBinLocks({
        huIds,
        user: req.user,
        modelNumber,
        mode,
    });

    return res.status(200).json({
        ok: result.ok,
        ttlMs: result.ttlMs,
        locks: result.locks,
        conflicts: result.conflicts,
    });
});

exports.releaseBinLocksHandler = asyncHandler(async (req, res) => {
    const huIds = Array.isArray(req.body?.huIds) ? req.body.huIds : null;
    const releasedCount = await releaseBinLocks({
        huIds,
        user: req.user,
        force: false,
    });
    return res.status(200).json({
        ok: true,
        releasedCount,
    });
});
