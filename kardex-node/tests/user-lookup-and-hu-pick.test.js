const test = require('node:test');
const assert = require('node:assert/strict');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'TEST_JWT_SECRET_12345';

const apiCallPath = require.resolve('../utils/api-call');
const apiCallModule = require(apiCallPath);
const kanbanTxPath = require.resolve('../utils/kanbanTransaction');
const kanbanTxModule = require(kanbanTxPath);
const holdExcelSyncPath = require.resolve('../utils/holdExcelSync');
const holdExcelSync = require(holdExcelSyncPath);

let mockUpdateBoardHistory = async () => 'Pass';
const origUpdateBoardHistory = apiCallModule.updateBoardHistory;
apiCallModule.updateBoardHistory = (...args) => mockUpdateBoardHistory(...args);

const origRecordBulk = kanbanTxModule.recordKanbanTransactionsBulk;
kanbanTxModule.recordKanbanTransactionsBulk = async () => [];

const origLookupHold = holdExcelSync.lookupHoldSerial;
holdExcelSync.lookupHoldSerial = async () => null;

const db = require('../models');
const { attachUserFields } = require('../utils/userLookup');
const huController = require('../controllers/hu');

function createMockRes() {
    return {
        statusCode: 200,
        body: null,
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

test('attachUserFields handles empty input without querying DB', async () => {
    const origFindAll = db.user.findAll;
    let calls = 0;
    db.user.findAll = async () => {
        calls += 1;
        return [];
    };
    try {
        assert.deepEqual(await attachUserFields([], 'logged_by'), []);
        assert.equal(calls, 0);
    } finally {
        db.user.findAll = origFindAll;
    }
});

test('attachUserFields batches numeric IDs, string user_ids, plain & Sequelize rows in 1 DB query', async () => {
    const origFindAll = db.user.findAll;
    let calls = 0;
    db.user.findAll = async () => {
        calls += 1;
        return [
            { id: 10, user_id: 'OP10', first_name: 'Alice', last_name: 'Smith' },
            { id: 20, user_id: 'JBL002', first_name: 'Bob', last_name: 'Jones' },
        ];
    };
    try {
        const rows = [
            { id: 1, logged_by: '10', message: 'by numeric string id' },
            { id: 2, get: () => ({ id: 2, logged_by: 'JBL002', message: 'by string user_id' }) },
            { id: 3, logged_by: '999', message: 'unknown user' },
            { id: 4, logged_by: null, message: 'null user' },
        ];

        const result = await attachUserFields(rows, 'logged_by');
        assert.equal(calls, 1);
        assert.equal(result.length, 4);

        assert.equal(result[0].user_first_name, 'Alice');
        assert.equal(result[0].user_last_name, 'Smith');
        assert.equal(result[0].user_id, 'OP10');

        assert.equal(result[1].user_first_name, 'Bob');
        assert.equal(result[1].user_last_name, 'Jones');
        assert.equal(result[1].user_id, 'JBL002');

        assert.equal(result[2].user_first_name, null);
        assert.equal(result[2].user_last_name, null);
        assert.equal(result[2].user_id, null);

        assert.equal(result[3].user_first_name, null);
        assert.equal(result[3].user_last_name, null);
        assert.equal(result[3].user_id, null);
    } finally {
        db.user.findAll = origFindAll;
    }
});

test('pickAllCompartments logs warning on MES error, non-Pass string, and exception without breaking pick', async () => {
    const origHuFindOne = db.handling_unit.findOne;
    const origHuUpdate = db.handling_unit.update;
    const origPutFindAll = db.put.findAll;
    const origPutUpdate = db.put.update;
    const origCompUpdate = db.compartment.update;
    const origCompFindAll = db.compartment.findAll;
    const origWarn = console.warn;

    const warnings = [];
    console.warn = (...args) => warnings.push(args.join(' '));

    let huUpdated = null;
    let putUpdatedArgs = null;
    let compUpdatedArgs = null;

    db.handling_unit.findOne = async () => ({
        id: 1,
        hu_id: 'BIN-TEST-01',
        compartments: [
            { id: 101, compartment_number: 1, status: 'OCCUPIED', serial_number: 'SN-OK', material_name: 'MOD1' },
            { id: 102, compartment_number: 2, status: 'OCCUPIED', serial_number: 'SN-ERR', material_name: 'MOD1' },
            { id: 103, compartment_number: 3, status: 'OCCUPIED', serial_number: 'SN-FAIL', material_name: 'MOD1' },
            { id: 104, compartment_number: 4, status: 'OCCUPIED', serial_number: 'SN-THROW', material_name: 'MOD1' },
        ],
        update: async (payload) => {
            huUpdated = payload;
        },
    });
    db.handling_unit.update = async () => [1];
    db.put.findAll = async () => [
        { id: 1, compartment_id: 101, serial_number: 'SN-OK', model_number: 'MOD1', pick_status: 'AVAILABLE' },
        { id: 2, compartment_id: 102, serial_number: 'SN-ERR', model_number: 'MOD1', pick_status: 'AVAILABLE' },
        { id: 3, compartment_id: 103, serial_number: 'SN-FAIL', model_number: 'MOD1', pick_status: 'AVAILABLE' },
        { id: 4, compartment_id: 104, serial_number: 'SN-THROW', model_number: 'MOD1', pick_status: 'AVAILABLE' },
    ];
    db.put.update = async (...args) => {
        putUpdatedArgs = args;
        return [4];
    };
    db.compartment.update = async (...args) => {
        compUpdatedArgs = args;
        return [4];
    };
    db.compartment.findAll = async () => [
        { id: 101, status: 'EMPTY' },
        { id: 102, status: 'EMPTY' },
        { id: 103, status: 'EMPTY' },
        { id: 104, status: 'EMPTY' },
    ];

    mockUpdateBoardHistory = async ({ serialNumber }) => {
        if (serialNumber === 'SN-OK') return 'Pass';
        if (serialNumber === 'SN-ERR') return { isError: true, error: { message: 'MES timeout' } };
        if (serialNumber === 'SN-FAIL') return 'FAIL_REASON';
        if (serialNumber === 'SN-THROW') throw new Error('Network dropped');
        return 'Pass';
    };

    try {
        const req = {
            params: { huId: 'BIN-TEST-01' },
            user: { id: 1, user_id: 'OP1' },
        };
        const res = createMockRes();
        await huController.pickAllCompartments(req, res, (err) => {
            throw err;
        });

        assert.equal(res.statusCode, 200);
        assert.equal(res.body.pickedCount, 4);
        assert.equal(huUpdated.hu_status, 'EMPTY');
        assert.equal(huUpdated.storage_status, 'OUTSIDE_KARDEX');
        assert.ok(putUpdatedArgs);
        assert.ok(compUpdatedArgs);

        assert.equal(warnings.length, 3);
        assert.match(warnings[0], /SN-ERR.*MES timeout/);
        assert.match(warnings[1], /SN-FAIL.*FAIL_REASON/);
        assert.match(warnings[2], /SN-THROW.*Network dropped/);
    } finally {
        db.handling_unit.findOne = origHuFindOne;
        db.handling_unit.update = origHuUpdate;
        db.put.findAll = origPutFindAll;
        db.put.update = origPutUpdate;
        db.compartment.update = origCompUpdate;
        db.compartment.findAll = origCompFindAll;
        console.warn = origWarn;
    }
});

test.after(() => {
    apiCallModule.updateBoardHistory = origUpdateBoardHistory;
    kanbanTxModule.recordKanbanTransactionsBulk = origRecordBulk;
    holdExcelSync.lookupHoldSerial = origLookupHold;
});
