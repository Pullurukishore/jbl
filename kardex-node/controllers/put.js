const asyncHandler = require('express-async-handler');
const fs = require("fs");
const path = require("path");
const db = require('../models');
const { Op } = require('sequelize');
const uuid4 = require('uuid4');
const ExcelJS = require("exceljs");
const { parseTextFile, mountNetworkDrive, getLatestTxtFromNetworkDrive } = require('../utils/file.utils');
const moment = require('moment');
const { getPVStatusCheck, updateBoardHistory, getBoardHistory, getWipBySerialNumber, extractBoardMetadata } = require('../utils/api-call');
const { safeOrder, exactCaseInsensitiveWhere } = require('../utils/sqlSecurity');
const { getLockedHandlingUnitPksForOtherUsers } = require('../utils/binLock');
const { lookupHoldSerial, getHoldSerialMetadataMap } = require('../utils/holdExcelSync');
const { recordKanbanTransaction } = require('../utils/kanbanTransaction');
const { parseDayBoundaryDate } = require('../utils/dateFilter');
const {
    importSerialMetadataBatch,
    getSerialMetadataImportSummary,
    getMissingSerialMetadataRows,
    saveSerialMetadataImportSummary,
} = require('../utils/serialMetadataImport');


// In-memory cache for parsed PO files to eliminate redundant parsing
let cachedPoFileName = null;
let cachedPoMtime = null;
let cachedPoResults = null;

// In-flight locks to prevent concurrent double-scans of the same serial or bin slot
const activeSerialScans = new Set();
const activeSlotScans = new Set();

// Short TTL cache for unfiltered total row count in compact searchAll polling
const origPutCountFn = db.put.count;
const UNFILTERED_COUNT_TTL_MS = 15000;
let cachedUnfilteredPutCount = null;
let cachedUnfilteredPutCountAt = 0;
let pendingUnfilteredPutCount = null;

async function getFastUnfilteredPutCount() {
    if (db.put.count !== origPutCountFn) {
        return db.put.count({ where: {} });
    }
    const now = Date.now();
    if (cachedUnfilteredPutCount !== null && now - cachedUnfilteredPutCountAt < UNFILTERED_COUNT_TTL_MS) {
        return cachedUnfilteredPutCount;
    }
    if (pendingUnfilteredPutCount) {
        return pendingUnfilteredPutCount;
    }
    pendingUnfilteredPutCount = db.put.count({ where: {} })
        .then((cnt) => {
            cachedUnfilteredPutCount = cnt;
            cachedUnfilteredPutCountAt = Date.now();
            return cnt;
        })
        .finally(() => {
            pendingUnfilteredPutCount = null;
        });
    return pendingUnfilteredPutCount;
}

function safeWriteSSE(res, data) {
    if (res && !res.writableEnded && !res.destroyed) {
        try {
            res.write("data: " + JSON.stringify(data) + "\n\n");
            if (typeof res.flush === 'function') res.flush();
        } catch (_) { }
    }
}

exports.createPut = asyncHandler(async (req, res) => {
    const startTime = moment().format('MM/DD/YYYY hh:mm:ss A');
    const progressTimeline = ['FETCH_DETAILS', 'CHECK_STATUS', 'PASS_FAIL', 'FIND_CSV', 'FIND_MODEL', 'MODEL_FOUND/NOTFOUND', 'CHECKING_AVAILABILITY'];
    let activeProgressStep = 0;
    const serialNumber = req.params?.serialNumber?.trim();
    const process_id = uuid4();
    const serialKey = serialNumber ? serialNumber.toUpperCase() : null;
    const requestedHuId = req.query?.hu_id ? String(req.query.hu_id).trim() : null;
    const parsedReqComp = req.query?.compartment_number != null && String(req.query.compartment_number).trim() !== ''
        ? parseInt(req.query.compartment_number, 10)
        : null;
    const logContext = {
        hu_id: requestedHuId,
        compartment_number: Number.isInteger(parsedReqComp) ? parsedReqComp : null,
    };
    if (res) {
        res.locals = res.locals || {};
        res.locals.logContext = logContext;
    }
    const slotKey = (req.query?.hu_id && req.query?.compartment_number)
        ? `${String(req.query.hu_id).trim().toUpperCase()}#${parseInt(req.query.compartment_number, 10)}`
        : null;
    let acquiredSerialLock = false;
    let acquiredSlotLock = false;

    try {
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');
        res.flushHeaders();

        // Immediate initial progress event to establish live SSE connection without lag
        safeWriteSSE(res, {
            entity_number: serialNumber,
            activity: 'FETCH_DETAILS',
            status: 'IN_PROGRESS',
            message: 'Fetching board details & checking status...',
            completed: false,
            process_id
        });

        const logs = [];

        if (!serialKey) {
            logs.push(await createAndSendLog({
                entity_number: serialNumber || 'UNKNOWN',
                activity: 'FETCH_DETAILS',
                status: 'FAILED',
                message: 'Serial number is required.',
                logged_by: req.user?.id,
                log_type: 'PUT_PROCESS',
                user_first_name: req.user?.first_name,
                user_last_name: req.user?.last_name,
                user_id: req.user?.user_id,
                process_id
            }, res));
            return res.end();
        }

        if (activeSerialScans.has(serialKey)) {
            logs.push(await createAndSendLog({
                entity_number: serialNumber,
                activity: 'CHECK_STATUS',
                status: 'FAILED',
                message: `Serial number ${serialNumber} is already being processed. Please wait.`,
                logged_by: req.user?.id,
                log_type: 'PUT_PROCESS',
                user_first_name: req.user?.first_name,
                user_last_name: req.user?.last_name,
                user_id: req.user?.user_id,
                process_id
            }, res));
            return res.end();
        }
        if (slotKey && activeSlotScans.has(slotKey)) {
            logs.push(await createAndSendLog({
                entity_number: serialNumber,
                activity: 'FETCH_DETAILS',
                status: 'FAILED',
                message: `Compartment #${parseInt(req.query.compartment_number, 10)} in ${req.query.hu_id} is currently being scanned. Please wait.`,
                logged_by: req.user?.id,
                log_type: 'PUT_PROCESS',
                user_first_name: req.user?.first_name,
                user_last_name: req.user?.last_name,
                user_id: req.user?.user_id,
                process_id
            }, res));
            return res.end();
        }

        activeSerialScans.add(serialKey);
        acquiredSerialLock = true;
        if (slotKey) {
            activeSlotScans.add(slotKey);
            acquiredSlotLock = true;
        }

        // Validate Handling Unit capacity upfront if hu_id is provided
        let targetHU = null;
        let targetComp = null;
        if (req.query?.hu_id) {
            targetHU = await db.handling_unit.findOne({
                where: { hu_id: req.query.hu_id },
                include: [{ model: db.compartment }]
            });
            if (!targetHU) {
                logs.push(await createAndSendLog({
                    entity_number: serialNumber,
                    activity: 'FETCH_DETAILS',
                    status: 'FAILED',
                    message: `Handling Unit ${req.query.hu_id} not found.`,
                    logged_by: req.user?.id,
                    log_type: 'PUT_PROCESS',
                    user_first_name: req.user?.first_name,
                    user_last_name: req.user?.last_name,
                    user_id: req.user?.user_id,
                    process_id
                }, res));
                return res.end();
            }

            const huComps = targetHU.compartments || [];
            const emptyComps = huComps.filter(c => c.status === 'EMPTY');
            if (emptyComps.length === 0) {
                const msg = huComps.length === 0
                    ? `Handling Unit ${req.query.hu_id} has no compartments configured.`
                    : `Handling Unit ${req.query.hu_id} is completely full (all ${huComps.length} compartments occupied). Further scanning is not allowed.`;
                logs.push(await createAndSendLog({
                    entity_number: serialNumber,
                    activity: 'FETCH_DETAILS',
                    status: 'FAILED',
                    message: msg,
                    logged_by: req.user?.id,
                    log_type: 'PUT_PROCESS',
                    user_first_name: req.user?.first_name,
                    user_last_name: req.user?.last_name,
                    user_id: req.user?.user_id,
                    process_id
                }, res));
                return res.end();
            }

            if (req.query?.compartment_number) {
                const compNum = parseInt(req.query.compartment_number, 10);
                targetComp = huComps.find(c => c.compartment_number === compNum);
                if (!targetComp) {
                    logs.push(await createAndSendLog({
                        entity_number: serialNumber,
                        activity: 'FETCH_DETAILS',
                        status: 'FAILED',
                        message: `Compartment #${compNum} not found in Handling Unit ${req.query.hu_id}.`,
                        logged_by: req.user?.id,
                        log_type: 'PUT_PROCESS',
                        user_first_name: req.user?.first_name,
                        user_last_name: req.user?.last_name,
                        user_id: req.user?.user_id,
                        process_id
                    }, res));
                    return res.end();
                }
                if (targetComp.status === 'OCCUPIED') {
                    logs.push(await createAndSendLog({
                        entity_number: serialNumber,
                        activity: 'FETCH_DETAILS',
                        status: 'FAILED',
                        message: `Compartment #${compNum} in Handling Unit ${req.query.hu_id} is already occupied.`,
                        logged_by: req.user?.id,
                        log_type: 'PUT_PROCESS',
                        user_first_name: req.user?.first_name,
                        user_last_name: req.user?.last_name,
                        user_id: req.user?.user_id,
                        process_id
                    }, res));
                    return res.end();
                }
            } else {
                targetComp = emptyComps.sort((a, b) => a.compartment_number - b.compartment_number)[0];
            }
            if (targetHU?.hu_id) logContext.hu_id = targetHU.hu_id;
            if (targetComp?.compartment_number != null) {
                logContext.compartment_number = targetComp.compartment_number;
            }
        }

        const boardHistoryResponse = await getBoardHistory(serialNumber);
        if (boardHistoryResponse?.isError) {
            logs.push(await createAndSendLog({
                entity_number: serialNumber,
                activity: 'FETCH_DETAILS',
                status: 'FAILED',
                message: `Board History Api Failed. ${boardHistoryResponse?.error?.message ? `(${boardHistoryResponse?.error?.message})` : ''}`,
                logged_by: req.user?.id,
                log_type: 'PUT_PROCESS',
                user_first_name: req.user?.first_name,
                user_last_name: req.user?.last_name,
                user_id: req.user?.user_id,
                process_id
            }, res));
            return res.end();
        }

        const historyData = Array.isArray(boardHistoryResponse?.data) ? boardHistoryResponse.data : [];
        if (historyData.length === 0) {
            logs.push(await createAndSendLog({
                entity_number: serialNumber,
                activity: 'FETCH_DETAILS',
                status: 'FAILED',
                message: `No board history records found in MES for serial ${serialNumber}.`,
                logged_by: req.user?.id,
                log_type: 'PUT_PROCESS',
                user_first_name: req.user?.first_name,
                user_last_name: req.user?.last_name,
                user_id: req.user?.user_id,
                process_id
            }, res));
            return res.end();
        }

        const isKanbanIn = historyData.some((part) => (
            ['KANBAN-IN', 'KANBAN_IN'].some(step => part.Test_Process?.toUpperCase()?.trim()?.includes(step))
        ));
        const isKanbanOut = historyData.some((part) => (
            ['KANBAN-OUT', 'KANBAN_OUT'].some(step => part.Test_Process?.toUpperCase()?.trim()?.includes(step))
        ));

        if (isKanbanIn && !isKanbanOut) {
            logs.push(await createAndSendLog({
                entity_number: serialNumber,
                activity: 'FETCH_DETAILS',
                status: 'FAILED',
                message: 'Only Kanban IN found, hence not allowed.',
                logged_by: req.user?.id,
                log_type: 'PUT_PROCESS',
                user_first_name: req.user?.first_name,
                user_last_name: req.user?.last_name,
                user_id: req.user?.user_id,
                process_id
            }, res));
            return res.end();
        }

        let existingPart = await db.put.findOne({
            where: exactCaseInsensitiveWhere(db.sequelize, 'serial_number', serialNumber),
            order: [['id', 'DESC']]
        });
        let testProcess = process.env.KanbanInProcessStep || 'KANBAN-IN';

        if (isKanbanIn && isKanbanOut) {
            testProcess = process.env.KanbanRtnProcessStep || 'KANBAN-RTN';

            const cooldownHours = parseFloat(process.env.KANBAN_RETURN_COOLDOWN_HOURS || '24');
            const isOverride = (req.body?.override_cooldown === true || req.query?.override_cooldown === 'true') && req.user?.role === 'ADMIN';

            if (cooldownHours > 0 && !isOverride) {
                // Find latest KANBAN-OUT in MES board history
                const kanbanOutSteps = historyData.filter(part =>
                    ['KANBAN-OUT', 'KANBAN_OUT'].some(step => part.Test_Process?.toUpperCase()?.trim()?.includes(step))
                );

                let lastOutTime = null;
                if (kanbanOutSteps.length > 0) {
                    kanbanOutSteps.sort((a, b) => {
                        const dateB = moment(b.EndDateTime || b.StartDateTime).valueOf() || 0;
                        const dateA = moment(a.EndDateTime || a.StartDateTime).valueOf() || 0;
                        return dateB - dateA;
                    });
                    const rawTime = kanbanOutSteps[0].EndDateTime || kanbanOutSteps[0].StartDateTime;
                    if (rawTime && moment(rawTime).isValid()) {
                        lastOutTime = moment(rawTime);
                    }
                }

                // Fallback to local DB if no timestamp found in MES data
                if (!lastOutTime || !lastOutTime.isValid()) {
                    const lastPickedPut = await db.put.findOne({
                        where: {
                            [Op.and]: [
                                exactCaseInsensitiveWhere(db.sequelize, 'serial_number', serialNumber),
                                { pick_status: 'PICKED' },
                            ],
                        },
                        order: [['updatedAt', 'DESC']]
                    });
                    if (lastPickedPut && lastPickedPut.updatedAt && moment(lastPickedPut.updatedAt).isValid()) {
                        lastOutTime = moment(lastPickedPut.updatedAt);
                    }
                }

                if (lastOutTime && lastOutTime.isValid()) {
                    const now = moment();
                    const diffHours = now.diff(lastOutTime, 'hours', true);

                    if (diffHours < cooldownHours) {
                        const remainingMs = (cooldownHours * 3600 * 1000) - now.diff(lastOutTime);
                        const remHours = Math.floor(remainingMs / (3600 * 1000));
                        const remMins = Math.ceil((remainingMs % (3600 * 1000)) / (60 * 1000));
                        const eligibleTime = lastOutTime.clone().add(cooldownHours, 'hours');

                        logs.push(await createAndSendLog({
                            entity_number: serialNumber,
                            activity: 'FETCH_DETAILS',
                            status: 'FAILED',
                            message: `Return not allowed yet: Kanban-Out occurred at ${lastOutTime.format('YYYY-MM-DD hh:mm A')}. Requires ${cooldownHours}h cooldown (${remHours}h ${remMins}m remaining, allowed after ${eligibleTime.format('YYYY-MM-DD hh:mm A')}).`,
                            logged_by: req.user?.id,
                            log_type: 'PUT_PROCESS',
                            user_first_name: req.user?.first_name,
                            user_last_name: req.user?.last_name,
                            user_id: req.user?.user_id,
                            process_id
                        }, res));
                        return res.end();
                    }
                }
            }
        }

        const birthProcess = historyData.find(
            prt => prt?.Test_Process?.toUpperCase()?.trim() === 'BIRTH / BIRTH' || prt?.Test_Process?.toUpperCase()?.trim() === 'MTL_ASSEMBLY & LINKING / MTL_ASSEMBLY & LINKING'
        );
        const assemblyNumber = birthProcess?.Number || '';

        const pvStatusResponse = await getPVStatusCheck(serialNumber, testProcess, assemblyNumber);
        if (pvStatusResponse?.isError) {
            logs.push(await createAndSendLog({
                entity_number: serialNumber,
                activity: 'FETCH_DETAILS',
                status: 'FAILED',
                message: `PV Status Api Failed. ${pvStatusResponse?.error?.message ? `(${pvStatusResponse?.error?.message})` : ''}`,
                logged_by: req.user?.id,
                log_type: 'PUT_PROCESS',
                user_first_name: req.user?.first_name,
                user_last_name: req.user?.last_name,
                user_id: req.user?.user_id,
                process_id
            }, res));
            return res.end();
        }
        //Fetch Details Success
        logs.push(await createAndSendLog({
            entity_number: serialNumber,
            activity: 'FETCH_DETAILS',
            status: 'SUCCESS',
            logged_by: req.user?.id,
            user_first_name: req.user?.first_name,
            user_last_name: req.user?.last_name,
            user_id: req.user?.user_id,
            log_type: 'PUT_PROCESS',
            process_id
        }, res));
        activeProgressStep++;

        // Reject if serial number is already in storage as AVAILABLE
        if (existingPart && existingPart.pick_status === 'AVAILABLE') {
            logs.push(await createAndSendLog({
                entity_number: serialNumber,
                activity: 'CHECK_STATUS',
                status: 'FAILED',
                message: 'Serial number is already available in Kardex storage.',
                logged_by: req.user?.id,
                log_type: 'PUT_PROCESS',
                user_first_name: req.user?.first_name,
                user_last_name: req.user?.last_name,
                user_id: req.user?.user_id,
                process_id
            }, res));
            return res.end();
        }

        // Reject if serial number is already allocated to ANY occupied bin compartment
        const existingCompartment = await db.compartment.findOne({
            where: {
                [Op.and]: [
                    exactCaseInsensitiveWhere(db.sequelize, 'compartment.serial_number', serialNumber),
                    { status: 'OCCUPIED' },
                ],
            },
            include: [{ model: db.handling_unit }]
        });
        if (existingCompartment) {
            const huName = existingCompartment.handling_unit?.hu_id || 'a bin';
            logs.push(await createAndSendLog({
                entity_number: serialNumber,
                activity: 'CHECK_STATUS',
                status: 'FAILED',
                message: `Serial number is already allocated in ${huName} (Slot #${existingCompartment.compartment_number}).`,
                logged_by: req.user?.id,
                log_type: 'PUT_PROCESS',
                user_first_name: req.user?.first_name,
                user_last_name: req.user?.last_name,
                user_id: req.user?.user_id,
                process_id
            }, res));
            return res.end();
        }

        //check status success
        logs.push(await createAndSendLog({
            entity_number: serialNumber,
            activity: 'CHECK_STATUS',
            status: 'SUCCESS',
            logged_by: req.user?.id,
            log_type: 'PUT_PROCESS',
            user_first_name: req.user?.first_name,
            user_last_name: req.user?.last_name,
            user_id: req.user?.user_id,
            process_id
        }, res));
        activeProgressStep++;

        if (existingPart?.id && existingPart.pick_status !== 'PICKED') {
            await existingPart.update({ pv_status: pvStatusResponse === 'PASS' ? 'PASS' : 'FAIL' });
        }
        if (pvStatusResponse !== 'PASS') {
            //pv_status status not passed.
            logs.push(await createAndSendLog({
                entity_number: serialNumber,
                activity: 'PASS_FAIL',
                status: 'FAILED',
                message: pvStatusResponse,
                logged_by: req.user?.id,
                log_type: 'PUT_PROCESS',
                user_first_name: req.user?.first_name,
                user_last_name: req.user?.last_name,
                user_id: req.user?.user_id,
                process_id
            }, res));
            return res.end();
        }

        const [getWipSerialRespone, excelHold] = await Promise.all([
            getWipBySerialNumber(serialNumber),
            lookupHoldSerial(serialNumber, { refreshIfStale: true }),
        ]);
        if (getWipSerialRespone?.isError) {
            logs.push(await createAndSendLog({
                entity_number: serialNumber,
                activity: 'PASS_FAIL',
                status: 'FAILED',
                message: `Get WIP By serial Api Failed. ${getWipSerialRespone?.error?.message ? `(${getWipSerialRespone?.error?.message})` : ''}`,
                logged_by: req.user?.id,
                log_type: 'PUT_PROCESS',
                user_first_name: req.user?.first_name,
                user_last_name: req.user?.last_name,
                user_id: req.user?.user_id,
                process_id
            }, res));
            return res.end();
        }
        const isMesHold = Boolean(getWipSerialRespone.data?.CurrentlyOnHold);
        const isExcelHold = Boolean(excelHold?.isHold);
        const isOnHold = isMesHold || isExcelHold;
        const holdSource = isExcelHold && isMesHold ? 'EXCEL+MES' : isExcelHold ? 'EXCEL' : isMesHold ? 'MES' : null;
        const holdReason = isExcelHold
            ? (excelHold.holdReason || 'On Hold in Excel')
            : isMesHold
                ? 'Serial Number is On Hold in MES'
                : null;
        const holdExcelStatus = excelHold ? (excelHold.holdStatus || null) : null;
        const holdType = isExcelHold ? (excelHold.holdType || null) : null;
        const holdFileName = excelHold ? (excelHold.sourceFile || null) : null;
        const targetPickStatus = isOnHold ? 'HOLD' : 'AVAILABLE';

        if (existingPart?.id && existingPart.pick_status !== 'PICKED' && isOnHold) {
            await existingPart.update({
                pick_status: 'HOLD',
                hold_reason: holdReason,
                hold_source: holdSource,
                hold_excel_status: holdExcelStatus,
                hold_type: holdType,
                hold_file_name: holdFileName,
                hold_updated_at: new Date(),
            });
        }


        // const boardHistoryResponse = await getBoardHistory(serialNumber);
        // if (boardHistoryResponse?.isError) {
        //     logs.push(await createAndSendLog({
        //         entity_number: serialNumber,
        //         activity: 'PASS_FAIL',
        //         status: 'FAILED',
        //         message: 'Board History Api Failed.',
        //         logged_by: req.user?.id,
        //         log_type: 'PUT_PROCESS',
        //         process_id
        //     }, res));
        //     return res.end();
        // }

        if (!birthProcess) {
            logs.push(await createAndSendLog({
                entity_number: serialNumber,
                activity: 'PASS_FAIL',
                status: 'FAILED',
                message: 'Birth Process not found in Board history response.',
                logged_by: req.user?.id,
                log_type: 'PUT_PROCESS',
                user_first_name: req.user?.first_name,
                user_last_name: req.user?.last_name,
                user_id: req.user?.user_id,
                process_id
            }, res));
            return res.end();
        }

        if (existingPart?.id && existingPart.pick_status !== 'PICKED') {
            await existingPart.update({ birth_date: createDateFromString(birthProcess?.StartDateTime) });
        }

        const partBirth = new Date(birthProcess?.StartDateTime);
        let dtToChk1 = new Date();
        dtToChk1.setFullYear(dtToChk1.getFullYear() - 2);
        if (!partBirth || partBirth < dtToChk1) {
            logs.push(await createAndSendLog({
                entity_number: serialNumber,
                activity: 'PASS_FAIL',
                status: 'FAILED',
                message: 'Birth Time of serial number is 2 years old.',
                logged_by: req.user?.id,
                log_type: 'PUT_PROCESS',
                user_first_name: req.user?.first_name,
                user_last_name: req.user?.last_name,
                user_id: req.user?.user_id,
                process_id
            }, res));
            return res.end();
        }

        //status success (Hold serials are allowed for PUT and flagged for operator visibility)
        logs.push(await createAndSendLog({
            entity_number: serialNumber,
            activity: 'PASS_FAIL',
            status: 'SUCCESS',
            message: isOnHold
                ? `HOLD serial allowed for PUT (${holdSource}): ${holdReason}`
                : undefined,
            is_hold: isOnHold,
            pick_status: targetPickStatus,
            hold_reason: holdReason,
            hold_source: holdSource,
            hold_type: holdType,
            logged_by: req.user?.id,
            log_type: 'PUT_PROCESS',
            user_first_name: req.user?.first_name,
            user_last_name: req.user?.last_name,
            user_id: req.user?.user_id,
            process_id
        }, res));
        activeProgressStep++;

        let latestFile = null;
        let results = [];
        const isOffline = process.env.IS_OFFLINE === 'true';
        const isKanbanReturn = testProcess === 'KANBAN-RTN' || testProcess === 'KANBAN_RTN' || (isKanbanIn && isKanbanOut);

        safeWriteSSE(res, {
            entity_number: serialNumber,
            activity: 'FIND_CSV',
            status: 'IN_PROGRESS',
            message: isKanbanReturn
                ? 'KANBAN-RTN detected: Bypassing PO file check (Internal return)...'
                : 'Searching PO file in network drive...',
            completed: false,
            process_id
        });

        if (isKanbanReturn) {
            // KANBAN-RTN Return: Skip PO file discovery (already owned stock returning after 24h cooldown)
            logs.push(await createAndSendLog({
                entity_number: serialNumber,
                activity: 'FIND_CSV',
                status: 'SUCCESS',
                message: 'KANBAN-RTN: PO CSV check bypassed (Internal return after 24h cooldown).',
                logged_by: req.user?.id,
                log_type: 'PUT_PROCESS',
                user_first_name: req.user?.first_name,
                user_last_name: req.user?.last_name,
                user_id: req.user?.user_id,
                process_id
            }, res));
            activeProgressStep++;
        } else if (!isOffline) {
            // Mount the network drive
            const result = await mountNetworkDrive();
            if (result?.isError) {
                logs.push(await createAndSendLog({
                    entity_number: serialNumber,
                    activity: 'FIND_CSV',
                    status: 'FAILED',
                    message: 'Failed to connect shared network drive.',
                    logged_by: req.user?.id,
                    log_type: 'PUT_PROCESS',
                    user_first_name: req.user?.first_name,
                    user_last_name: req.user?.last_name,
                    user_id: req.user?.user_id,
                    process_id
                }, res));
                return res.end();
            }

            latestFile = await getLatestTxtFromNetworkDrive();
            //const latestFile = await getLatestTxtFromNetworkDriveonDirectory('C:\\Users\\\Administrator\\Desktop\\New folder');

            if (!latestFile) {
                logs.push(await createAndSendLog({
                    entity_number: serialNumber,
                    activity: 'FIND_CSV',
                    status: 'FAILED',
                    message: 'No PO File found in the shared network drive.',
                    logged_by: req.user?.id,
                    log_type: 'PUT_PROCESS',
                    user_first_name: req.user?.first_name,
                    user_last_name: req.user?.last_name,
                    user_id: req.user?.user_id,
                    process_id
                }, res));
                return res.end();
            }

            logs.push(await createAndSendLog({
                entity_number: serialNumber,
                activity: 'FIND_CSV',
                status: 'SUCCESS',
                logged_by: req.user?.id,
                log_type: 'PUT_PROCESS',
                user_first_name: req.user?.first_name,
                user_last_name: req.user?.last_name,
                user_id: req.user?.user_id,
                process_id
            }, res));
            activeProgressStep++;

            let fileMtime = 0;
            try {
                fileMtime = fs.statSync(latestFile.path).mtimeMs;
            } catch (e) {
                fileMtime = 0;
            }

            if (cachedPoFileName === latestFile.name && cachedPoMtime === fileMtime && cachedPoResults) {
                results = cachedPoResults;
            } else {
                results = await parseTextFile(latestFile.path);
                if (results?.isError) {
                    logs.push(await createAndSendLog({
                        entity_number: serialNumber,
                        activity: 'FIND_MODEL',
                        status: 'FAILED',
                        message: 'Error while parsing PO file. ' + (results.error?.message ? '(' + results.error.message + ')' : ''),
                        logged_by: req.user?.id,
                        log_type: 'PUT_PROCESS',
                        user_first_name: req.user?.first_name,
                        user_last_name: req.user?.last_name,
                        user_id: req.user?.user_id,
                        process_id
                    }, res));
                    return res.end();
                }
                cachedPoFileName = latestFile.name;
                cachedPoMtime = fileMtime;
                cachedPoResults = results;
            }
        } else {
            // Offline Mode: Skip network discovery
            logs.push(await createAndSendLog({
                entity_number: serialNumber,
                activity: 'FIND_CSV',
                status: 'SUCCESS',
                message: 'Offline Mode: Skipping PO file discovery.',
                logged_by: req.user?.id,
                log_type: 'PUT_PROCESS',
                user_first_name: req.user?.first_name,
                user_last_name: req.user?.last_name,
                user_id: req.user?.user_id,
                process_id
            }, res));
            activeProgressStep++;
        }

        const partFrmCsv = isKanbanReturn || results?.some(prt =>
            prt?.['Short text']?.trim()?.toUpperCase() == birthProcess?.Number?.trim()?.toUpperCase() &&
            Number(prt['Open GR'] || prt['OPEN GR'] || 0) > 0
        );

        if (isKanbanReturn) {
            console.log('KANBAN-RTN: Bypassing PO Open GR check for internal return.');
        } else if (process.env.IS_OFFLINE === 'true') {
            console.log('Offline Mode: Bypassing model availability check.');
        } else if (!partFrmCsv) {
            logs.push(await createAndSendLog({
                entity_number: serialNumber,
                activity: 'FIND_MODEL',
                status: 'SUCCESS',
                logged_by: req.user?.id,
                log_type: 'PUT_PROCESS',
                user_first_name: req.user?.first_name,
                user_last_name: req.user?.last_name,
                user_id: req.user?.user_id,
                process_id
            }, res));
            activeProgressStep++;

            logs.push(await createAndSendLog({
                entity_number: serialNumber,
                activity: 'MODEL_FOUND/NOTFOUND',
                status: 'SUCCESS',
                logged_by: req.user?.id,
                log_type: 'PUT_PROCESS',
                user_first_name: req.user?.first_name,
                user_last_name: req.user?.last_name,
                user_id: req.user?.user_id,
                process_id
            }, res));
            activeProgressStep++;


            logs.push(await createAndSendLog({
                entity_number: serialNumber,
                activity: 'CHECKING_AVAILABILITY',
                status: 'FAILED',
                message: `Model number NOT available in PO File. (Part Model: ${birthProcess?.Number || 'N/A'})`,
                logged_by: req.user?.id,
                log_type: 'PUT_PROCESS',
                user_first_name: req.user?.first_name,
                user_last_name: req.user?.last_name,
                user_id: req.user?.user_id,
                process_id
            }, res));
            return res.end();
        }

        logs.push(await createAndSendLog({
            entity_number: serialNumber,
            activity: 'FIND_MODEL',
            status: 'SUCCESS',
            message: isKanbanReturn
                ? `KANBAN-RTN: Model verified from MES (${birthProcess?.Number || 'N/A'}).`
                : `Model found: ${birthProcess?.Number || 'N/A'}.`,
            logged_by: req.user?.id,
            log_type: 'PUT_PROCESS',
            user_first_name: req.user?.first_name,
            user_last_name: req.user?.last_name,
            user_id: req.user?.user_id,
            process_id
        }, res));
        activeProgressStep++;

        logs.push(await createAndSendLog({
            entity_number: serialNumber,
            activity: 'MODEL_FOUND/NOTFOUND',
            status: 'SUCCESS',
            message: isKanbanReturn
                ? 'KANBAN-RTN: PO availability check bypassed for returned unit.'
                : 'Model verified and available in PO File.',
            logged_by: req.user?.id,
            log_type: 'PUT_PROCESS',
            user_first_name: req.user?.first_name,
            user_last_name: req.user?.last_name,
            user_id: req.user?.user_id,
            process_id
        }, res));
        activeProgressStep++;

        safeWriteSSE(res, {
            entity_number: serialNumber,
            activity: 'CHECKING_AVAILABILITY',
            status: 'IN_PROGRESS',
            message: isKanbanReturn
                ? 'Updating MES Kanban history to KANBAN-RTN...'
                : 'Updating Kanban board history & allocating inventory...',
            completed: false,
            process_id
        });

        const updateResponse = await updateBoardHistory({
            serialNumber,
            processName: testProcess,
            userId: req.user?.user_id,
            startTime: startTime,
            endTime: moment().format('MM/DD/YYYY hh:mm:ss A'),
            result: 'P'
        });
        if (updateResponse?.isError) {
            logs.push(await createAndSendLog({
                entity_number: birthProcess?.SerialNumber,
                activity: 'CHECKING_AVAILABILITY',
                status: 'FAILED',
                message: `Board History Update Failed. ${updateResponse?.error?.message ? `(${updateResponse?.error?.message})` : ''}`,
                logged_by: req.user?.id,
                log_type: 'PUT_PROCESS',
                user_first_name: req.user?.first_name,
                user_last_name: req.user?.last_name,
                user_id: req.user?.user_id,
                process_id
            }, res));
            return res.end();
        }

        if (typeof updateResponse === 'string' && updateResponse.toLowerCase() !== 'pass') {
            logs.push(await createAndSendLog({
                entity_number: birthProcess?.SerialNumber,
                activity: 'CHECKING_AVAILABILITY',
                status: 'FAILED',
                message: `Board History Update Failed. ${updateResponse ? `(${updateResponse})` : ''}`,
                logged_by: req.user?.id,
                log_type: 'PUT_PROCESS',
                user_first_name: req.user?.first_name,
                user_last_name: req.user?.last_name,
                user_id: req.user?.user_id,
                process_id
            }, res));
            return res.end();
        }

        /**Latest Source CSV File upload */
        let savedCsvFile = null;
        if (!isOffline && latestFile) {
            try {
                const poUploadPath = path.join('uploads', 'files', 'source-po', latestFile.name);

                // Reuse existing file record if this exact PO was already uploaded
                savedCsvFile = await db.files.findOne({ where: { name: latestFile.name } });

                if (!savedCsvFile) {
                    const poUploadDir = path.dirname(poUploadPath);
                    if (!fs.existsSync(poUploadDir)) {
                        fs.mkdirSync(poUploadDir, { recursive: true });
                    }
                    if (path.resolve(latestFile.path) !== path.resolve(poUploadPath)) {
                        fs.copyFileSync(latestFile.path, poUploadPath);
                    }
                    const poFileStats = fs.statSync(poUploadPath);
                    savedCsvFile = await db.files.create({
                        name: latestFile.name,
                        size: poFileStats.size,
                        type: 'text',
                        path: poUploadPath,
                        created_by: 'SYSTEM',
                        updated_by: 'SYSTEM'
                    });
                }
            } catch (fileErr) {
                console.error('Warning: Failed to copy/save PO file record:', fileErr.message);
            }
        }
        /**Latest Source CSV File upload */

        const isBinScan = !!req.query?.hu_id;
        // Always fall back to the scanned parameter to prevent undefined serial_number in real production
        const finalSerial = serialNumber || birthProcess?.SerialNumber;
        const finalModel = birthProcess?.Number || 'N/A';
        const finalUserId = req?.user?.user_id || (req?.user?.id ? String(req.user.id) : 'SYSTEM');
        const boardMeta = extractBoardMetadata(historyData, birthProcess, getWipSerialRespone?.data);

        if (isBinScan && (!targetHU || !targetComp)) {
            logs.push(await createAndSendLog({
                entity_number: finalSerial,
                activity: 'CHECKING_AVAILABILITY',
                status: 'FAILED',
                message: `No available compartment found in Bin ${req.query.hu_id}.`,
                logged_by: req.user?.id,
                log_type: 'PUT_PROCESS',
                user_first_name: req.user?.first_name,
                user_last_name: req.user?.last_name,
                user_id: req.user?.user_id,
                process_id
            }, res));
            return res.end();
        }

        const putEntry = await db.sequelize.transaction(async (transaction) => {
            // Re-verify inside transaction so concurrent processes cannot duplicate an AVAILABLE serial or overwrite a compartment
            const latestPart = await db.put.findOne({
                where: exactCaseInsensitiveWhere(db.sequelize, 'serial_number', finalSerial),
                order: [['id', 'DESC']],
                transaction
            });
            if (latestPart && latestPart.pick_status === 'AVAILABLE') {
                throw new Error('Serial number is already available in Kardex storage.');
            }

            let entry = null;
            if (latestPart?.id && latestPart.pick_status !== 'PICKED') {
                entry = latestPart;
                await entry.update({
                    serial_number: finalSerial,
                    process_status: testProcess,
                    pick_status: targetPickStatus,
                    hold_reason: holdReason,
                    hold_source: holdSource,
                    hold_excel_status: holdExcelStatus,
                    hold_type: holdType,
                    hold_file_name: holdFileName,
                    hold_updated_at: isOnHold || excelHold ? new Date() : null,
                    po_file_id: savedCsvFile?.id,
                    text_file_id: null,
                    pick_id: null,
                    scanned_by: finalUserId,
                    scanned_at: new Date(),
                    text_file_downloaded: false,
                    ...(boardMeta.revision ? { revision: boardMeta.revision } : {}),
                    ...(boardMeta.batch_id ? { batch_id: boardMeta.batch_id } : {}),
                    ...(boardMeta.family_text ? { family_text: boardMeta.family_text } : {})
                }, { transaction });
            } else {
                entry = await db.put.create({
                    serial_number: finalSerial,
                    birth_date: createDateFromString(birthProcess?.StartDateTime),
                    pv_status: 'PASS',
                    process_status: testProcess,
                    po_file_id: savedCsvFile?.id,
                    model_number: finalModel,
                    revision: boardMeta.revision,
                    batch_id: boardMeta.batch_id,
                    family_text: boardMeta.family_text,
                    scanned_by: finalUserId,
                    text_file_id: null,
                    pick_status: targetPickStatus,
                    hold_reason: holdReason,
                    hold_source: holdSource,
                    hold_excel_status: holdExcelStatus,
                    hold_type: holdType,
                    hold_file_name: holdFileName,
                    hold_updated_at: isOnHold || excelHold ? new Date() : null,
                    scanned_at: new Date()
                }, { transaction });
            }

            // Link to Handling Unit & Compartment atomically before sending completion event
            if (targetHU && targetComp) {
                const freshComp = await db.compartment.findByPk(targetComp.id, { transaction });
                if (!freshComp || freshComp.status === 'OCCUPIED') {
                    throw new Error(`Compartment #${targetComp.compartment_number} in Handling Unit ${req.query.hu_id} is already occupied.`);
                }

                // Unlink any stale PICKED put rows still pointing to this compartment
                await db.put.update(
                    { compartment_id: null },
                    {
                        where: { compartment_id: freshComp.id, pick_status: 'PICKED' },
                        transaction
                    }
                );

                // Ensure no other compartment remains occupied with the same serial number
                await db.compartment.update(
                    {
                        status: 'EMPTY',
                        serial_number: null,
                        material_name: null,
                        allocated_at: null,
                        allocated_by: null
                    },
                    {
                        where: {
                            [Op.and]: [
                                exactCaseInsensitiveWhere(db.sequelize, 'serial_number', finalSerial),
                                { id: { [Op.ne]: freshComp.id } },
                            ],
                        },
                        transaction
                    }
                );

                await freshComp.update({
                    status: 'OCCUPIED',
                    serial_number: finalSerial,
                    material_name: finalModel,
                    allocated_at: new Date(),
                    allocated_by: finalUserId
                }, { transaction });

                await entry.update({
                    handling_unit_id: targetHU.id,
                    compartment_id: freshComp.id
                }, { transaction });

                const allComps = await db.compartment.findAll({
                    where: { handling_unit_id: targetHU.id },
                    transaction
                });
                const allFilled = allComps.length > 0 && allComps.every(c => c.status === 'OCCUPIED');
                const allEmpty = allComps.every(c => c.status === 'EMPTY');
                const nextStatus = allFilled ? 'FULL' : (allEmpty ? 'EMPTY' : 'PARTIALLY_FILLED');
                await targetHU.update({ hu_status: nextStatus }, { transaction });
            }

            return entry;
        });

        await recordKanbanTransaction({
            event_type: testProcess,
            event_at: putEntry.scanned_at || new Date(),
            serial_number: finalSerial,
            model_number: finalModel,
            revision: boardMeta.revision,
            batch_id: boardMeta.batch_id,
            family_text: boardMeta.family_text,
            hu_id: targetHU?.hu_id || null,
            compartment_number: targetComp?.compartment_number ?? null,
            operator_id: finalUserId,
            put_id: putEntry.id,
            source_flow: 'PUT_SCAN',
        });

        const successMessage = isOnHold
            ? (isBinScan
                ? `HOLD Serial ${finalSerial} allowed and allocated to Bin ${req.query.hu_id} (${holdReason}).`
                : `HOLD Serial ${finalSerial} allowed and processed (${holdReason}).`)
            : (isBinScan
                ? `Serial Number ${finalSerial} verified and allocated to Bin ${req.query.hu_id}.`
                : `Serial Number ${finalSerial} verified and processed successfully.`);

        logs.push(await createAndSendLog({
            entity_number: finalSerial,
            activity: 'CHECKING_AVAILABILITY',
            status: 'SUCCESS',
            message: successMessage,
            success: true,
            is_hold: isOnHold,
            pick_status: targetPickStatus,
            hold_reason: holdReason,
            hold_source: holdSource,
            hold_type: holdType,
            model_number: finalModel,
            logged_by: req.user?.id,
            log_type: 'PUT_PROCESS',
            user_first_name: req.user?.first_name,
            user_last_name: req.user?.last_name,
            user_id: req.user?.user_id,
            process_id
        }, res));

        await putEntry.setLogs(logs);
        return res.end();
    }
    catch (err) {
        const activeStep = progressTimeline[activeProgressStep];
        if (activeStep) {
            await createAndSendLog({
                entity_number: serialNumber,
                activity: activeStep,
                status: 'FAILED',
                message: err?.message || err,
                logged_by: req.user?.id,
                log_type: 'PUT_PROCESS',
                user_first_name: req.user?.first_name,
                user_last_name: req.user?.last_name,
                user_id: req.user?.user_id,
                process_id
            }, res);
        }
        res.end();
    }
    finally {
        if (acquiredSerialLock && serialKey) activeSerialScans.delete(serialKey);
        if (acquiredSlotLock && slotKey) activeSlotScans.delete(slotKey);
    }
});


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
                        whereConditions[column][Op.like] = `%${filters[key]}%`;
                        break;
                    case 'equals':
                        whereConditions[column][Op.eq] = filters[key];
                        break;
                    default:
                        throw new Error(`Unsupported filter operation: ${operation}`);
                }
            }
        });

        // Calculate pagination values
        const offset = (page - 1) * size;
        const limit = parseInt(size, 10);

        // Perform the query
        const { rows, count } = await db.put.findAndCountAll({
            where: whereConditions,
            order: safeOrder(sort, ['id', 'serial_number', 'model_number', 'revision', 'batch_id', 'family_text', 'scanned_at', 'scanned_by', 'pv_status', 'process_status', 'pick_status', 'createdAt', 'updatedAt'], 'id', 'DESC'),
            limit,
            offset,
            include: [
                {
                    model: db.pick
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


exports.findByModelAndQty = asyncHandler(async (req, res) => {
    try {
        const {
            page = 1,
            size = 5,
            partNumber,
            quantity = 0,
            compact = false,
            includeMeta = false,
            searchMode = 'model_or_serial',
        } = req.body;

        const useCompact = compact === true || compact === 'true';
        const reqQty = Number(quantity) || 0;
        const includeMetadata =
            includeMeta === true || includeMeta === 'true' || reqQty === 0;
        const isSerialOrBatchOnly = searchMode === 'serial_or_batch';
        const cleanInput = String(partNumber || '').trim();
        const isPg = db.sequelize.getDialect() === 'postgres';
        let resolvedModelNumber = cleanInput;
        let isFromSerial = false;
        let isFromBatch = false;
        let seedSerial = null;
        let seedSerialStatus = null;
        let resolvedBatchId = null;
        let lookupWhere = null;
        let customNotFoundMessage = null;

        if (cleanInput) {
            const cleanUpper = cleanInput.toUpperCase();
            // Check if input is a serial number (raw attribute lookup; prioritizes active AVAILABLE/HOLD over PICKED)
            const serialCheck = await db.put.findOne({
                attributes: ['serial_number', 'model_number', 'pick_status'],
                where: isPg
                    ? db.sequelize.where(
                        db.sequelize.fn('UPPER', db.sequelize.fn('TRIM', db.sequelize.col('serial_number'))),
                        cleanUpper
                    )
                    : { serial_number: { [Op.iLike]: cleanInput } },
                order: [
                    [
                        db.sequelize.literal(
                            `CASE WHEN pick_id IS NULL AND pick_status IN ('AVAILABLE', 'HOLD') THEN 0 ELSE 1 END`
                        ),
                        'ASC',
                    ],
                    ['id', 'DESC'],
                ],
                raw: true
            });
            if (serialCheck && serialCheck.model_number) {
                resolvedModelNumber = serialCheck.model_number;
                isFromSerial = true;
                seedSerial = serialCheck.serial_number || cleanInput;
                seedSerialStatus = serialCheck.pick_status || null;
                if (isSerialOrBatchOnly) {
                    lookupWhere = {
                        serial_number: seedSerial,
                        pick_id: null,
                        pick_status: { [Op.in]: ['AVAILABLE', 'HOLD'] },
                    };
                    if (seedSerialStatus === 'PICKED') {
                        customNotFoundMessage = `Serial ${seedSerial} (Model: ${resolvedModelNumber}) is already PICKED.`;
                    }
                }
            } else if (isSerialOrBatchOnly) {
                const isPlaceholder = /^(N\/?A|NONE|NULL|-+)$/i.test(cleanInput);
                const batchCheck = !isPlaceholder
                    ? await db.put.findOne({
                        attributes: ['batch_id', 'model_number', 'pick_status'],
                        where: isPg
                            ? db.sequelize.where(
                                db.sequelize.fn('UPPER', db.sequelize.fn('TRIM', db.sequelize.col('batch_id'))),
                                cleanUpper
                            )
                            : { batch_id: { [Op.iLike]: cleanInput } },
                        order: [
                            [
                                db.sequelize.literal(
                                    `CASE WHEN pick_id IS NULL AND pick_status IN ('AVAILABLE', 'HOLD') THEN 0 ELSE 1 END`
                                ),
                                'ASC',
                            ],
                            ['id', 'DESC'],
                        ],
                        raw: true,
                    })
                    : null;

                if (batchCheck && batchCheck.batch_id) {
                    isFromBatch = true;
                    resolvedBatchId = batchCheck.batch_id;
                    resolvedModelNumber = batchCheck.model_number || cleanInput;
                    lookupWhere = {
                        ...(isPg
                            ? {
                                [Op.and]: [
                                    db.sequelize.where(
                                        db.sequelize.fn('UPPER', db.sequelize.fn('TRIM', db.sequelize.col('batch_id'))),
                                        cleanUpper
                                    ),
                                ],
                            }
                            : { batch_id: resolvedBatchId }),
                        pick_id: null,
                        pick_status: { [Op.in]: ['AVAILABLE', 'HOLD'] },
                    };
                    customNotFoundMessage = `No available units left in Batch ID "${resolvedBatchId}".`;
                } else {
                    lookupWhere = { id: -1 };
                    customNotFoundMessage = `No available inventory found for Serial Number or Batch ID "${cleanInput}". (Use Auto Pick tab for picking by Model Number.)`;
                }
            } else {
                // Mode 1 default: support case-insensitive model input while keeping exact DB casing for idx_put_model_number
                const modelCheck = await db.put.findOne({
                    attributes: ['model_number'],
                    where: isPg
                        ? db.sequelize.where(
                            db.sequelize.fn('UPPER', db.sequelize.fn('TRIM', db.sequelize.col('model_number'))),
                            cleanUpper
                        )
                        : { model_number: { [Op.iLike]: cleanInput } },
                    raw: true,
                });
                if (modelCheck && modelCheck.model_number) {
                    resolvedModelNumber = modelCheck.model_number;
                }
            }
        }

        const where = lookupWhere || {
            model_number: resolvedModelNumber,
            pick_id: null,
            pick_status: { [Op.in]: ['AVAILABLE', 'HOLD'] }
        };

        const { otherLockMap, lockedHuPkIds } = await getLockedHandlingUnitPksForOtherUsers(req.user);

        const unlockedWhere = lockedHuPkIds.length > 0
            ? {
                ...where,
                [Op.or]: [
                    { handling_unit_id: { [Op.is]: null } },
                    { handling_unit_id: { [Op.notIn]: lockedHuPkIds } }
                ]
            }
            : where;

        // Mode 1 (quantity > 0): skip bins actively locked by other operators when allocating FIFO stock
        // Mode 2 (quantity === 0): return full list so UI can badge & disable locked bins cleanly
        const effectiveWhere = reqQty > 0 ? unlockedWhere : where;

        const maxQueryLimit = 10000;
        const limit = Math.min(Math.max(Number(size) || 20, 1), maxQueryLimit);
        const offset = (Number(page) - 1) * limit;

        // Fetch paginated rows (scanned seedSerial first, then AVAILABLE FIFO, then HOLD FIFO)
        const putSerialCol = isPg ? '"put"."serial_number"' : 'put.serial_number';
        const putStatusCol = isPg ? '"put"."pick_status"' : 'put.pick_status';
        const holdLastOrder = [
            db.sequelize.literal(`CASE WHEN ${putStatusCol} = 'HOLD' THEN 1 ELSE 0 END`),
            'ASC',
        ];
        const orderClause = seedSerial
            ? [
                [db.sequelize.literal(`CASE WHEN ${putSerialCol} = ${db.sequelize.escape(seedSerial)} THEN 0 ELSE 1 END`), 'ASC'],
                holdLastOrder,
                ['birth_date', 'ASC']
            ]
            : [holdLastOrder, ['birth_date', 'ASC']];

        const compactAttributes = [
            'id',
            'serial_number',
            'model_number',
            ...(includeMetadata ? ['revision', 'batch_id', 'family_text'] : []),
            'birth_date',
            'process_status',
            'pick_status',
            'hold_reason',
            'hold_source',
            'hold_type',
            'handling_unit_id',
            'compartment_id'
        ];

        const queryOptions = useCompact
            ? {
                attributes: compactAttributes,
                include: [
                    { model: db.compartment, attributes: ['compartment_number'], required: false },
                    { model: db.handling_unit, attributes: ['hu_id', 'storage_status', 'vlm_name', 'location_code'], required: false }
                ]
            }
            : {
                include: [
                    { model: db.compartment, required: false },
                    { model: db.handling_unit, required: false }
                ]
            };

        const formatInventoryRow = (r) => {
            const hasCompartment = r.compartment && (
                useCompact ? r.compartment.compartment_number != null : r.compartment.id != null
            );
            const hasHandlingUnit = r.handling_unit && (
                useCompact ? Boolean(r.handling_unit.hu_id) : r.handling_unit.id != null
            );
            const huObj = hasHandlingUnit ? r.handling_unit : null;
            const huKey = huObj?.hu_id ? String(huObj.hu_id).trim().toUpperCase() : null;
            const lockInfo = huKey ? otherLockMap[huKey] || null : null;

            const base = {
                ...r,
                compartment: hasCompartment ? r.compartment : null,
                handling_unit: huObj,
            };
            if (!useCompact || lockInfo) {
                base.bin_lock = lockInfo;
            }
            return base;
        };

        const [totalStockCount, unlockedCount, rows, rawLockedRows] = await Promise.all([
            db.put.count({ where }),
            lockedHuPkIds.length > 0 ? db.put.count({ where: unlockedWhere }) : Promise.resolve(null),
            db.put.findAll({
                ...queryOptions,
                where: effectiveWhere,
                order: orderClause,
                limit,
                offset,
                raw: true,
                nest: true
            }),
            reqQty > 0 && lockedHuPkIds.length > 0
                ? db.put.findAll({
                    ...queryOptions,
                    where: {
                        ...where,
                        handling_unit_id: { [Op.in]: lockedHuPkIds }
                    },
                    order: [['birth_date', 'ASC']],
                    raw: true,
                    nest: true
                })
                : Promise.resolve([])
        ]);

        const effectiveUnlockedCount = unlockedCount === null ? totalStockCount : unlockedCount;
        const skippedLockedUnits = Math.max(0, totalStockCount - effectiveUnlockedCount);
        const totalCount = reqQty > 0 ? effectiveUnlockedCount : totalStockCount;

        const enrichedRows = rows.map(formatInventoryRow);
        const lockedData = rawLockedRows.map(formatInventoryRow);

        let message = null;
        if (totalStockCount === 0) {
            message = customNotFoundMessage || `No available inventory found for model "${resolvedModelNumber}".`;
        } else if (reqQty > 0 && effectiveUnlockedCount === 0 && skippedLockedUnits > 0) {
            message = `All ${totalStockCount} unit(s) for model "${resolvedModelNumber}" are currently locked by other operators.`;
        } else if (reqQty > 0 && skippedLockedUnits > 0 && totalCount < reqQty) {
            message = `Only ${totalCount} unlocked unit(s) available (${skippedLockedUnits} locked by other operators).`;
        } else if (reqQty > totalCount) {
            message = `Only ${totalCount} available in stock (requested ${reqQty}).`;
        }

        res.status(200).json({
            resolvedModelNumber,
            isFromSerial,
            isFromBatch,
            resolvedBatchId,
            seedSerial,
            seedSerialStatus,
            message,
            data: enrichedRows,
            lockedData,
            page: Number(page),
            totalPages: Math.ceil(totalCount / limit) || 1,
            totalItems: totalCount,
            availableCount: totalCount,
            totalStockCount,
            unlockedCount: effectiveUnlockedCount,
            skippedLockedUnits,
            lockedBins: Object.values(otherLockMap)
        });

    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});


exports.searchAll = asyncHandler(async (req, res) => {
    try {
        const { search, isExport = false, compact = false, page = 1, size = 100, sort = ['id', 'DESC'], startDate, endDate, pickStatus } = req.body;
        const useCompact = (compact === true || compact === 'true') && !isExport;

        const dialect = db.sequelize.getDialect();
        const uTable = dialect === 'postgres' ? '"user"' : 'user';
        const pTable = dialect === 'postgres' ? '"put"' : 'put';
        const castText = dialect === 'postgres' ? '::TEXT' : '';

        // Parse page and size into integers
        const pageNumber = parseInt((page - 1), 10);
        const pageSize = parseInt(size, 10);

        const parsedStartDate = parseDayBoundaryDate(startDate, false);
        const parsedEndDate = parseDayBoundaryDate(endDate, true);


        // Validate sort input

        // Clean search string to prevent SQL injection & syntax crashes in raw literals
        const cleanSearch = String(search || '').trim().replace(/'/g, "''");
        const likeOp = dialect === 'postgres' ? Op.iLike : Op.like;
        const iLikeText = dialect === 'postgres' ? 'ILIKE' : 'LIKE';

        const cleanPickStatus = String(pickStatus || '').trim().toUpperCase();

        // Dynamic search conditions for all columns
        const searchConditions = {
            ...(cleanPickStatus === 'ACTIVE' && {
                pick_status: { [Op.in]: ['AVAILABLE', 'HOLD'] },
            }),
            ...(['AVAILABLE', 'HOLD', 'PICKED'].includes(cleanPickStatus) && {
                pick_status: cleanPickStatus,
            }),
            // Apply date range filter
            ...(parsedStartDate && parsedEndDate && {
                scanned_at: { [Op.between]: [parsedStartDate, parsedEndDate] },
            }),
            ...(parsedStartDate && !parsedEndDate && {
                scanned_at: { [Op.gte]: parsedStartDate },
            }),
            ...(!parsedStartDate && parsedEndDate && {
                scanned_at: { [Op.lte]: parsedEndDate },
            }),
            ...(cleanSearch && {
                [Op.or]: [
                    { serial_number: { [likeOp]: `%${cleanSearch}%` } },
                    { model_number: { [likeOp]: `%${cleanSearch}%` } },
                    { revision: { [likeOp]: `%${cleanSearch}%` } },
                    { batch_id: { [likeOp]: `%${cleanSearch}%` } },
                    { family_text: { [likeOp]: `%${cleanSearch}%` } },
                    { scanned_by: { [likeOp]: `%${cleanSearch}%` } },
                    { hold_reason: { [likeOp]: `%${cleanSearch}%` } },
                    { hold_excel_status: { [likeOp]: `%${cleanSearch}%` } },
                    { hold_type: { [likeOp]: `%${cleanSearch}%` } },
                    { hold_source: { [likeOp]: `%${cleanSearch}%` } },
                    db.sequelize.literal(
                        `EXISTS (SELECT 1 FROM hold_serial hs
                          WHERE hs.serial_number = UPPER(TRIM(${pTable}.serial_number))
                          AND (hs.hold_reason ${iLikeText} '%${cleanSearch}%'
                            OR hs.hold_status ${iLikeText} '%${cleanSearch}%'
                            OR hs.hold_type ${iLikeText} '%${cleanSearch}%'))`
                    ),
                    db.sequelize.literal(`CAST(${pTable}.pv_status AS TEXT) ${iLikeText} '%${cleanSearch}%'`),
                    db.sequelize.literal(`CAST(${pTable}.process_status AS TEXT) ${iLikeText} '%${cleanSearch}%'`),
                    db.sequelize.literal(`CAST(${pTable}.pick_status AS TEXT) ${iLikeText} '%${cleanSearch}%'`),
                    db.sequelize.literal(
                        `EXISTS (SELECT 1 FROM ${uTable} u
                          WHERE (u.id${castText} = ${pTable}.scanned_by OR u.user_id = ${pTable}.scanned_by)
                          AND (u.first_name ${iLikeText} '%${cleanSearch}%' 
                            OR u.last_name ${iLikeText} '%${cleanSearch}%'
                            OR u.user_id ${iLikeText} '%${cleanSearch}%'))`
                    ),
                    db.sequelize.literal(
                        `EXISTS (SELECT 1 FROM files f 
                          WHERE f.id = ${pTable}.po_file_id 
                          AND f.name ${iLikeText} '%${cleanSearch}%')`
                    ),
                    db.sequelize.literal(
                        `EXISTS (SELECT 1 FROM files f 
                          WHERE f.id = ${pTable}.text_file_id 
                          AND f.name ${iLikeText} '%${cleanSearch}%')`
                    ),
                    db.sequelize.literal(
                        `EXISTS (SELECT 1 FROM handling_unit hu 
                          WHERE hu.id = ${pTable}.handling_unit_id 
                          AND hu.hu_id ${iLikeText} '%${cleanSearch}%')`
                    ),
                    db.sequelize.literal(
                        `EXISTS (SELECT 1 FROM compartment comp 
                          WHERE comp.id = ${pTable}.compartment_id 
                          AND comp.compartment_number${castText} ${iLikeText} '%${cleanSearch}%')`
                    ),
                    db.sequelize.literal(
                        `EXISTS (SELECT 1 FROM pick p 
                          LEFT JOIN files pf ON pf.id = p.text_file_id 
                          WHERE p.id = ${pTable}.pick_id 
                          AND pf.name ${iLikeText} '%${cleanSearch}%')`
                    ),
                    ...(cleanSearch.includes(' ')
                        ? (() => {
                            const parts = cleanSearch.split(/\s+/).filter(Boolean).map(s => String(s || '').replace(/'/g, "''"));
                            if (parts.length >= 2) {
                                return [
                                    db.sequelize.literal(
                                        `EXISTS (SELECT 1 FROM ${uTable} u
                                          WHERE u.id${castText} = ${pTable}.scanned_by 
                                          AND u.first_name ${iLikeText} '%${parts[0]}%'
                                          AND u.last_name ${iLikeText} '%${parts[1]}%')`
                                    ),
                                ];
                            }
                            return [];
                        })()
                        : []),
                ],
            }),
        };


        const orderClause = safeOrder(sort, ['id', 'serial_number', 'model_number', 'revision', 'batch_id', 'family_text', 'scanned_at', 'scanned_by', 'pv_status', 'process_status', 'pick_status', 'createdAt', 'updatedAt'], 'id', 'DESC');

        if (useCompact) {
            const hasActiveSearchFilters = Reflect.ownKeys(searchConditions).length > 0;
            const [totalCount, rawRows, allUsers] = await Promise.all([
                hasActiveSearchFilters ? db.put.count({ where: searchConditions }) : getFastUnfilteredPutCount(),
                db.put.findAll({
                    where: searchConditions,
                    order: orderClause,
                    offset: pageNumber * pageSize,
                    limit: pageSize,
                    attributes: [
                        'id',
                        'serial_number',
                        'model_number',
                        'revision',
                        'batch_id',
                        'family_text',
                        'pv_status',
                        'process_status',
                        'birth_date',
                        'scanned_at',
                        'pick_status',
                        'hold_reason',
                        'hold_source',
                        'hold_excel_status',
                        'hold_type',
                        'hold_updated_at',
                        'scanned_by',
                        'pick_id',
                    ],
                    include: [
                        {
                            model: db.pick,
                            attributes: ['id', 'scanned_at', 'updated_at'],
                            required: false,
                        },
                    ],
                    raw: true,
                    nest: true,
                }),
                db.user.findAll({
                    attributes: ['id', 'user_id', 'first_name', 'last_name'],
                    raw: true,
                }).catch(() => []),
            ]);

            const userByKey = new Map();
            for (const u of allUsers) {
                if (u.id != null) userByKey.set(String(u.id), u);
                if (u.user_id) userByKey.set(String(u.user_id), u);
            }

            const excelMetaMap = await getHoldSerialMetadataMap(rawRows.map((r) => r.serial_number));

            const compactRows = rawRows.map((row) => {
                const matchedUser = row.scanned_by ? userByKey.get(String(row.scanned_by)) : null;
                const snUpper = String(row.serial_number || '').trim().toUpperCase();
                const excelMeta = snUpper ? excelMetaMap.get(snUpper) : null;
                return {
                    ...row,
                    hold_excel_status: row.hold_excel_status || excelMeta?.hold_status || null,
                    hold_excel_reason: excelMeta?.hold_reason || null,
                    hold_excel_type: row.hold_type || excelMeta?.hold_type || null,
                    pick: row.pick?.id != null ? row.pick : null,
                    user_first_name: matchedUser?.first_name ?? null,
                    user_last_name: matchedUser?.last_name ?? null,
                    user_id: matchedUser?.user_id ?? null,
                };
            });

            return res.json({
                totalItems: totalCount,
                totalPages: Math.ceil(totalCount / (pageSize || 10)),
                page: parseInt(page, 10),
                data: compactRows,
            });
        }

        const query = {
            where: searchConditions,
            order: orderClause,
            include: [
                {
                    model: db.pick,
                    include: [
                        {
                            model: db.files,
                            as: 'pick_text_file'
                        },
                    ],
                },
                { model: db.files, as: 'put_text_file', foreignKey: 'text_file_id' },
                { model: db.files, as: 'put_po_file', foreignKey: 'po_file_id' },
                { model: db.handling_unit, required: false, include: [{ model: db.bin_type, required: false }] },
                { model: db.compartment, required: false }
            ],
            attributes: {
                include: [
                    [
                        db.sequelize.literal(
                            `(SELECT first_name FROM ${uTable} u WHERE u.id${castText} = ${pTable}.scanned_by OR u.user_id = ${pTable}.scanned_by)`
                        ),
                        'user_first_name',
                    ],
                    [
                        db.sequelize.literal(
                            `(SELECT last_name FROM ${uTable} u WHERE u.id${castText} = ${pTable}.scanned_by OR u.user_id = ${pTable}.scanned_by)`
                        ),
                        'user_last_name',
                    ],
                    [
                        db.sequelize.literal(
                            `(SELECT user_id FROM ${uTable} u WHERE u.id${castText} = ${pTable}.scanned_by OR u.user_id = ${pTable}.scanned_by)`
                        ),
                        'user_id',
                    ],
                ],
            }
        }

        if (!isExport) {
            query.offset = pageNumber * pageSize;
            query.limit = pageSize;
        } else {
            query.limit = Math.min(Number(size) || 10000, 10000);
        }

        // Query the database with search, pagination, and sorting
        const results = await db.put.findAndCountAll(query);

        if (isExport && (req.headers['accept']?.includes('spreadsheetml') || req.body?.format === 'excel')) {
            // Generate Excel File for direct binary download if specifically requested
            const workbook = new ExcelJS.Workbook();
            const worksheet = workbook.addWorksheet('Data Sheet');

            const exportExcelMap = await getHoldSerialMetadataMap(results.rows.map((e) => e?.serial_number));

            if (results?.rows?.length > 0) {
                const data = results.rows.map((entry) => {
                    const snUpper = String(entry?.serial_number || '').trim().toUpperCase();
                    const excelMeta = snUpper ? exportExcelMap.get(snUpper) : null;
                    return {
                        serial_number: entry?.serial_number,
                        model_number: entry?.model_number,
                        revision: entry?.revision || 'N/A',
                        batch_id: entry?.batch_id || 'N/A',
                        family_text: entry?.family_text || 'N/A',
                        scanned_at: entry?.scanned_at ? moment(entry.scanned_at).format('DD-MM-YYYY HH:mm:ss') : 'N/A',
                        scanned_by: entry?.scanned_by,
                        birth_date: entry?.birth_date ? moment(entry.birth_date).format('DD-MM-YYYY') : 'N/A',
                        pick_status: entry?.pick_status,
                        hold_reason: entry?.hold_reason || excelMeta?.hold_reason || '',
                        hold_excel_status: entry?.hold_excel_status || excelMeta?.hold_status || '',
                        hold_type: entry?.hold_type || excelMeta?.hold_type || '',
                        hold_source: entry?.hold_source || '',
                        put_po_file: entry?.put_po_file?.name,
                        pv_status: entry?.pv_status,
                        put_text_file: entry?.put_text_file?.name,
                        pick_text_file: entry.pick?.pick_text_file?.name,
                    };
                });

                const columns = Object.keys(data[0]);

                worksheet.columns = columns.map((col) => ({
                    key: col.trim(),
                    header: col.trim(),
                }));

                data?.forEach((row) => {
                    worksheet.addRow(row);
                });
            }

            const buffer = await workbook.xlsx.writeBuffer();
            // Set headers and send the file
            res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
            res.setHeader('Content-Disposition', 'attachment; filename=DataSheet.xlsx');

            return res.send(buffer);
        }

        // Prepare response with pagination metadata (returns full records array when isExport is true)
        res.json({
            totalItems: results.count,
            totalPages: Math.ceil(results.count / (pageSize || 10)),
            page: parseInt(page, 10),
            data: results.rows,
        });
    } catch (error) {
        console.error('Error in search API:', error);
        res.status(500).json({ error: 'Internal server error', message: error.message, sql: error.sql });
    }

})


exports.updatePut = asyncHandler(async (req, res) => {
    try {
        const put = await db.put.findByPk(req.params.id);
        if (!put) return res.status(404).json({ error: 'Put not found' });
        await put.update(req.body);
        res.status(200).json(put);
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});


exports.deletePut = asyncHandler(async (req, res) => {
    try {
        const put = await db.put.findByPk(req.params.id);
        if (!put) return res.status(404).json({ error: 'Put not found' });
        await put.destroy();
        res.status(204).send();
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

exports.getPut = asyncHandler(async (req, res) => {
    try {
        const put = await db.put.findByPk(req.params.id);
        if (!put) return res.status(404).json({ error: 'Put not found' });
        res.status(200).json(put);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

exports.getUndownloadedPuts = asyncHandler(async (req, res) => {
    const { quantity } = req.body;

    if (!quantity || isNaN(quantity) || quantity <= 0) {
        return res.status(400).json({ message: 'Invalid quantity.' });
    }

    try {
        // Fetch the first 'quantity' records where 'text_file_downloaded' is false, sorted by 'scanned_at' DESC
        const puts = await db.put.findAll({
            where: { text_file_downloaded: false, text_file_id: { [Op.ne]: null } },
            include: [{ model: db.handling_unit }],
            order: [['scanned_at', 'DESC']],
            limit: Number(quantity),
        });

        if (quantity > puts?.length) {
            return res.status(400).json({ message: `Only ${puts?.length}/${quantity} files is availbale to download.` });
        }

        if (!puts || puts.length === 0) {
            return res.status(404).json({ message: 'No files found to download.' });
        }

        const content = `${puts.map((pt) => (`Put_Order${pt.id}|${pt?.serial_number}|${pt?.model_number}|1|${pt?.handling_unit?.hu_id || ''}`))?.join('\n')}`;

        res.setHeader('Content-Disposition', 'attachment; filename="orders.txt"');
        res.setHeader('Content-Type', 'text/plain');

        for (const pt of puts) {
            await pt.update({ text_file_downloaded: true });
        }

        // Send the text content as a response
        return res.send(content);
    } catch (error) {
        console.error(error);
        res.status(500).json({ message: 'Internal Server Error' });
    }
});


function createDateFromString(dateString) {
    // Try to create a Date object from the string
    const date = new Date(dateString);

    // Check if the Date object is valid
    if (isNaN(date.getTime())) {
        return null
    }

    return date;
}

exports.downloadFile = asyncHandler(async (req, res) => {
    const { id } = req.body;

    if (!id) {
        return res.status(400).json({ message: 'Invalid quantity.' });
    }
    const put = await db.put.findByPk(id, { include: { model: db.files, foreignKey: 'text_file_id', as: 'put_text_file' } });

    if (!put) {
        return res.status(404).json({ message: 'Put not found' });
    }

    if (!put.put_text_file) {
        return res.status(404).json({ message: 'No file found for this put.' });
    }

    const fileName = put.put_text_file?.name;

    // Search all candidate locations where the file may reside
    const candidatePaths = [
        put.put_text_file?.path ? path.resolve(put.put_text_file.path) : null,
        path.resolve(`uploads/files/put/${fileName}`),
        path.resolve(`uploads/files/pick/${fileName}`),
        path.resolve('uploads', 'files', 'put', fileName),
        path.resolve('uploads', 'files', 'pick', fileName),
        process.env.Put_Text_File_Path ? path.resolve(process.env.Put_Text_File_Path, fileName) : null,
        process.env.Pick_Text_File_Path ? path.resolve(process.env.Pick_Text_File_Path, fileName) : null,
    ].filter(Boolean);

    const filePath = candidatePaths.find(p => fs.existsSync(p));

    if (!filePath) {
        return res.status(404).send({ error: 'File cannot be downloaded' });
    }

    await put.update({ text_file_downloaded: true });

    res.setHeader('File-Name', encodeURIComponent(fileName));

    // Send the file for download
    res.download(filePath, fileName, (err) => {
        if (err) {
            res.status(500).send({ error: 'Error downloading file' });
        }
    });
});

exports.getImportMetadataSummary = asyncHandler(async (req, res) => {
    const summary = await getSerialMetadataImportSummary();
    return res.status(200).json(summary);
});

exports.exportMissingMetadataSerials = asyncHandler(async (req, res) => {
    const rows = await getMissingSerialMetadataRows();
    return res.status(200).json({
        totalCount: rows.length,
        rows,
    });
});

exports.importSerialMetadata = asyncHandler(async (req, res) => {
    const {
        rows,
        fileName,
        onlyFillEmpty = true,
        requireModelMatch = false,
        dryRun = false,
        persistSummary = true,
        cumulativeStats = null,
    } = req.body || {};

    const importedBy = req.user?.user_id || req.user?.first_name || 'ADMIN';

    if (!dryRun && persistSummary && cumulativeStats && (!Array.isArray(rows) || rows.length === 0)) {
        const saved = await saveSerialMetadataImportSummary({
            fileName,
            importedBy,
            onlyFillEmpty: Boolean(onlyFillEmpty),
            requireModelMatch: Boolean(requireModelMatch),
            stats: cumulativeStats,
        });
        return res.status(200).json({ saved });
    }

    try {
        const result = await importSerialMetadataBatch({
            rows,
            onlyFillEmpty: Boolean(onlyFillEmpty),
            requireModelMatch: Boolean(requireModelMatch),
            dryRun: Boolean(dryRun),
            fileName,
            importedBy,
            persistSummary: Boolean(persistSummary) && !cumulativeStats,
        });

        if (!dryRun && persistSummary && cumulativeStats) {
            await saveSerialMetadataImportSummary({
                fileName,
                importedBy,
                onlyFillEmpty: Boolean(onlyFillEmpty),
                requireModelMatch: Boolean(requireModelMatch),
                stats: cumulativeStats,
            });
        }

        return res.status(200).json(result);
    } catch (err) {
        const statusCode = err?.statusCode || 500;
        return res.status(statusCode).json({ error: err?.message || 'Failed to import serial metadata.' });
    }
});