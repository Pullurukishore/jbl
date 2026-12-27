const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'TEST_JWT_SECRET_12345';

const apiCallPath = require.resolve('../utils/api-call');
const apiCallModule = require(apiCallPath);

let mockUpdateBoardHistory = async () => 'Pass';

const stubApi = {
    getBoardHistory: async (serialNumber) => ({
        data: [{ Test_Process: 'BIRTH / BIRTH', Number: 'SA005157', StartDateTime: new Date().toISOString(), SerialNumber: serialNumber }],
    }),
    getPVStatusCheck: async () => 'PASS',
    getWipBySerialNumber: async () => ({ data: { Part_Number: 'SA005157', CurrentlyOnHold: false } }),
    updateBoardHistory: (...args) => mockUpdateBoardHistory(...args),
    extractBoardMetadata: apiCallModule.extractBoardMetadata,
};

const origApiExports = { ...apiCallModule };
Object.assign(apiCallModule, stubApi);

const db = require('../models');
const huController = require('../controllers/hu');
const pickController = require('../controllers/pick');
const holdExcelSync = require('../utils/holdExcelSync');

function createSseRes() {
    const events = [];
    return {
        events,
        locals: {},
        writableEnded: false,
        destroyed: false,
        headers: {},
        setHeader(k, v) {
            this.headers[k] = v;
        },
        flushHeaders() {},
        write(chunk) {
            const text = String(chunk);
            for (const line of text.split('\n')) {
                if (line.startsWith('data:')) {
                    events.push(JSON.parse(line.slice(5).trim()));
                }
            }
        },
        end() {
            this.writableEnded = true;
        },
    };
}

function createMockRes() {
    return {
        statusCode: 200,
        body: undefined,
        status(code) {
            this.statusCode = code;
            return this;
        },
        json(payload) {
            this.body = payload;
            return this;
        },
    };
}

test.after(async () => {
    Object.assign(apiCallModule, origApiExports);
    await db.sequelize.close().catch(() => {});
});

test('pickScanGet completes cleanly without ReferenceError and clears compartment status', async () => {
    const tmpPickDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kardex-pick-scan-'));
    const origPickDir = process.env.Pick_Text_File_Path;
    process.env.Pick_Text_File_Path = tmpPickDir;

    const origHuFindOne = db.handling_unit.findOne;
    const origHuUpdate = db.handling_unit.update;
    const origCompFindOne = db.compartment.findOne;
    const origCompCount = db.compartment.count;
    const origCompFindAll = db.compartment.findAll;
    const origFilesCount = db.files.count;
    const origFilesCreate = db.files.create;
    const origPutFindOne = db.put.findOne;
    const origPutUpdate = db.put.update;
    const origKtCreate = db.kanban_transaction.create;
    const origLogCreate = db.log.create;
    const origHoldFindOne = db.hold_serial.findOne;

    let compUpdatedPayload = null;
    const createdUploadFiles = [];

    try {
        db.handling_unit.findOne = async () => ({
            id: 10,
            hu_id: 'BIN-00001',
            update: async () => ({}),
        });
        db.handling_unit.update = async () => [1];
        db.compartment.findOne = async () => ({
            id: 101,
            handling_unit_id: 10,
            compartment_number: 3,
            status: 'OCCUPIED',
            serial_number: 'SN-SCAN-1',
            material_name: 'SA005157',
            update: async (payload) => {
                compUpdatedPayload = payload;
                return payload;
            },
        });
        db.compartment.findAll = async () => [
            { id: 101, status: 'EMPTY' },
        ];
        db.compartment.count = async () => 0;
        db.files.count = async () => 0;
        db.files.create = async (payload) => {
            if (payload?.path) createdUploadFiles.push(payload.path);
            return { id: 55, ...payload };
        };
        db.put.findOne = async () => ({
            id: 201,
            serial_number: 'SN-SCAN-1',
            model_number: 'SA005157',
            pick_status: 'AVAILABLE',
        });
        db.put.update = async () => [1];
        db.kanban_transaction.create = async (row) => row;
        db.log.create = async (row) => row;
        db.hold_serial.findOne = async () => null;
        holdExcelSync._internals.holdCacheMap?.clear?.();

        const res = createSseRes();
        await huController.pickScanGet(
            {
                params: { huId: 'BIN-00001', serialNumber: 'SN-SCAN-1' },
                query: { compartment_number: '3' },
                user: { id: 1, user_id: 'op1' },
            },
            res,
            (err) => {
                throw err;
            }
        );

        const finalEvt = res.events[res.events.length - 1];
        assert.equal(finalEvt.activity, 'FILE_GENERATED');
        assert.equal(finalEvt.status, 'SUCCESS');
        assert.equal(compUpdatedPayload?.status, 'EMPTY');
    } finally {
        for (const fp of createdUploadFiles) {
            fs.rmSync(fp, { force: true });
        }
        fs.rmSync(tmpPickDir, { recursive: true, force: true });
        if (origPickDir === undefined) delete process.env.Pick_Text_File_Path;
        else process.env.Pick_Text_File_Path = origPickDir;

        db.handling_unit.findOne = origHuFindOne;
        db.handling_unit.update = origHuUpdate;
        db.compartment.findOne = origCompFindOne;
        db.compartment.count = origCompCount;
        db.compartment.findAll = origCompFindAll;
        db.files.count = origFilesCount;
        db.files.create = origFilesCreate;
        db.put.findOne = origPutFindOne;
        db.put.update = origPutUpdate;
        db.kanban_transaction.create = origKtCreate;
        db.log.create = origLogCreate;
        db.hold_serial.findOne = origHoldFindOne;
    }
});

test('sendToKardex fails with 502 if writing to Put_Text_File_Path fails and filters put.update by pick_id: null', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kardex-send-put-'));
    const blockingFile = path.join(tmpRoot, 'blocked-target');
    fs.writeFileSync(blockingFile, 'file-instead-of-dir');

    const origPutDir = process.env.Put_Text_File_Path;
    const origHuFindOne = db.handling_unit.findOne;
    const origFilesCreate = db.files.create;
    const origPutUpdate = db.put.update;
    const createdUploadFiles = [];

    try {
        process.env.Put_Text_File_Path = blockingFile;
        let huUpdatePayload = null;
        db.handling_unit.findOne = async () => ({
            id: 12,
            hu_id: 'BIN-00012',
            put_order_seq: 1,
            bin_type: { bin_name: 'CON_BINC' },
            compartments: [{ id: 1, compartment_number: 1, status: 'OCCUPIED', material_name: 'SA005157', serial_number: 'SN1' }],
            update: async (payload) => {
                huUpdatePayload = payload;
                return payload;
            },
        });

        const failRes = createMockRes();
        await huController.sendToKardex({ params: { huId: 'BIN-00012' }, body: {}, user: { user_id: 'op1' } }, failRes, (err) => {
            throw err;
        });
        assert.equal(failRes.statusCode, 502);
        assert.equal(failRes.body.transaction_status, 'FAILED');
        assert.equal(huUpdatePayload.transaction_status, 'FAILED');

        const validPutDir = path.join(tmpRoot, 'valid-put-dir');
        process.env.Put_Text_File_Path = validPutDir;
        let capturedPutWhere = null;
        db.files.create = async (payload) => {
            if (payload?.path) createdUploadFiles.push(payload.path);
            return { id: 99, ...payload };
        };
        db.put.update = async (_payload, opts) => {
            capturedPutWhere = opts.where;
            return [1];
        };

        const okRes = createMockRes();
        await huController.sendToKardex({ params: { huId: 'BIN-00012' }, body: {}, user: { user_id: 'op1' } }, okRes, (err) => {
            throw err;
        });
        assert.equal(okRes.statusCode, 200);
        assert.equal(capturedPutWhere.pick_id, null);
    } finally {
        for (const fp of createdUploadFiles) {
            fs.rmSync(fp, { force: true });
        }
        const failUploadMatches = fs.existsSync(path.join('uploads', 'files', 'put'))
            ? fs.readdirSync(path.join('uploads', 'files', 'put'), { recursive: true })
                .filter((f) => String(f).includes('PUT_BIN-00012_2_'))
                .map((f) => path.join('uploads', 'files', 'put', String(f)))
            : [];
        for (const fp of failUploadMatches) {
            fs.rmSync(fp, { force: true });
        }
        fs.rmSync(tmpRoot, { recursive: true, force: true });
        if (origPutDir === undefined) delete process.env.Put_Text_File_Path;
        else process.env.Put_Text_File_Path = origPutDir;
        db.handling_unit.findOne = origHuFindOne;
        db.files.create = origFilesCreate;
        db.put.update = origPutUpdate;
    }
});

test('createPick aborts cleanly on MES updateBoardHistory failure and clears compartments inside DB transaction on success', async () => {
    const origMockUpdateBoard = mockUpdateBoardHistory;
    const origPutFindOne = db.put.findOne;
    const origPutFindAll = db.put.findAll;
    const origPutCount = db.put.count;
    const origPutUpdate = db.put.update;
    const origPickCreate = db.pick.create;
    const origCompUpdate = db.compartment.update;
    const origCompFindAll = db.compartment.findAll;
    const origHuUpdate = db.handling_unit.update;
    const origTx = db.sequelize.transaction;
    const origQuery = db.sequelize.query;
    const origAppSetting = db.app_setting.findOne;
    const origBinLockSync = db.bin_lock.sync;
    const origBinLockDestroy = db.bin_lock.destroy;
    const origBinLockFindAll = db.bin_lock.findAll;
    const origHoldFindOne = db.hold_serial.findOne;
    const origLogCreate = db.log.create;
    const origKtBulkCreate = db.kanban_transaction.bulkCreate;

    try {
        db.sequelize.query = async () => [];
        db.app_setting.findOne = async () => null;
        db.bin_lock.sync = async () => {};
        db.bin_lock.destroy = async () => 0;
        db.bin_lock.findAll = async () => [];
        db.hold_serial.findOne = async () => null;
        db.log.create = async (row) => ({ ...row, get: () => row });
        db.kanban_transaction.bulkCreate = async (rows) => rows;

        db.put.findOne = async () => ({ model_number: 'SA005157' });
        db.put.findAll = async () => [
            {
                id: 501,
                serial_number: 'SN-PICK-1',
                model_number: 'SA005157',
                pick_status: 'AVAILABLE',
                handling_unit_id: 20,
                compartment_id: 301,
                handling_unit: { hu_id: 'BIN-00020' },
                compartment: { compartment_number: 4 },
                update: async () => ({}),
            },
        ];

        let pickCreatedCount = 0;
        let compClearedInTx = false;
        const fakeTx = { id: 'tx-1' };
        db.sequelize.transaction = async (fn) => fn(fakeTx);
        db.put.count = async () => 1;
        db.pick.create = async (payload) => {
            pickCreatedCount += 1;
            return { id: 700, ...payload, setLogs: async () => {} };
        };
        db.put.update = async () => [1];
        db.compartment.update = async (_payload, opts) => {
            if (opts.transaction === fakeTx) compClearedInTx = true;
            return [1];
        };
        db.compartment.findAll = async () => [{ handling_unit_id: 20, status: 'EMPTY' }];
        db.handling_unit.update = async () => [1];

        mockUpdateBoardHistory = async () => ({ isError: true, error: { message: 'MES unreachable' } });
        const failRes = createSseRes();
        await pickController.createPick(
            { params: { modelNumber: 'SA005157', qty: '1' }, body: { serials: ['SN-PICK-1'], skipFile: true }, query: {}, user: { id: 1, user_id: 'op1' } },
            failRes,
            (err) => { throw err; }
        );
        assert.equal(pickCreatedCount, 0);
        assert.equal(failRes.events.at(-1).status, 'FAILED');
        assert.match(failRes.events.at(-1).message, /MES unreachable/);

        mockUpdateBoardHistory = async () => 'Pass';
        const okRes = createSseRes();
        await pickController.createPick(
            { params: { modelNumber: 'SA005157', qty: '1' }, body: { serials: ['SN-PICK-1'], skipFile: true }, query: {}, user: { id: 1, user_id: 'op1' } },
            okRes,
            (err) => { throw err; }
        );
        assert.equal(pickCreatedCount, 1);
        assert.equal(compClearedInTx, true);
        assert.equal(okRes.events.at(-1).status, 'SUCCESS');
        assert.equal(okRes.events.at(-1).activity, 'PICK_COMPLETED');
    } finally {
        mockUpdateBoardHistory = origMockUpdateBoard;
        db.put.findOne = origPutFindOne;
        db.put.findAll = origPutFindAll;
        db.put.count = origPutCount;
        db.put.update = origPutUpdate;
        db.pick.create = origPickCreate;
        db.compartment.update = origCompUpdate;
        db.compartment.findAll = origCompFindAll;
        db.handling_unit.update = origHuUpdate;
        db.sequelize.transaction = origTx;
        db.sequelize.query = origQuery;
        db.app_setting.findOne = origAppSetting;
        db.bin_lock.sync = origBinLockSync;
        db.bin_lock.destroy = origBinLockDestroy;
        db.bin_lock.findAll = origBinLockFindAll;
        db.hold_serial.findOne = origHoldFindOne;
        db.log.create = origLogCreate;
        db.kanban_transaction.bulkCreate = origKtBulkCreate;
    }
});
