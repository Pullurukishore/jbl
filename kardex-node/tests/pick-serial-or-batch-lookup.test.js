const test = require('node:test');
const assert = require('node:assert/strict');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'TEST_JWT_SECRET_12345';

const db = require('../models');
const putController = require('../controllers/put');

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

test('findByModelAndQty searchMode=serial_or_batch handles Serial Number, Batch ID, and rejects raw Model Number', async () => {
    const origSync = db.bin_lock.sync;
    const origDestroy = db.bin_lock.destroy;
    const origLockFindAll = db.bin_lock.findAll;
    const origQuery = db.sequelize.query;
    const origFindOne = db.put.findOne;
    const origCount = db.put.count;
    const origFindAll = db.put.findAll;

    db.bin_lock.sync = async () => {};
    db.bin_lock.destroy = async () => 0;
    db.bin_lock.findAll = async () => [];
    db.sequelize.query = async () => [];

    let scenario = 'serial';
    let capturedWhere = null;

    db.put.findOne = async (opts) => {
        const attrs = opts?.attributes || [];
        if (scenario === 'serial' && attrs.includes('serial_number')) {
            return { serial_number: '2647V737141710', model_number: 'SA002586', pick_status: 'AVAILABLE' };
        }
        if (scenario === 'batch' && attrs.includes('serial_number')) {
            return null;
        }
        if (scenario === 'batch' && attrs.includes('batch_id')) {
            return { batch_id: '756036', model_number: 'SFG103498', pick_status: 'AVAILABLE' };
        }
        if (scenario === 'modelOnlyInBatchMode') {
            return null;
        }
        if (scenario === 'mode1Model' && attrs.includes('serial_number')) {
            return null;
        }
        if (scenario === 'mode1Model' && attrs.includes('model_number')) {
            return { model_number: 'SA002586' };
        }
        return null;
    };

    db.put.count = async ({ where }) => {
        capturedWhere = where;
        return where?.id === -1 ? 0 : 2;
    };

    db.put.findAll = async ({ where }) => {
        if (where?.id === -1) return [];
        if (scenario === 'serial') {
            return [
                {
                    id: 1,
                    serial_number: '2647V737141710',
                    model_number: 'SA002586',
                    pick_status: 'AVAILABLE',
                    compartment: null,
                    handling_unit: null,
                },
            ];
        }
        return [
            {
                id: 10,
                serial_number: '648J7560367015',
                model_number: 'SFG103498',
                batch_id: '756036',
                pick_status: 'AVAILABLE',
                compartment: null,
                handling_unit: null,
            },
            {
                id: 11,
                serial_number: '648J7560367016',
                model_number: 'SFG103498',
                batch_id: '756036',
                pick_status: 'AVAILABLE',
                compartment: null,
                handling_unit: null,
            },
        ];
    };

    try {
        // Case 1: Serial Number match in serial_or_batch mode returns only that serial
        scenario = 'serial';
        const resSerial = createMockRes();
        await putController.findByModelAndQty(
            { body: { partNumber: ' 2647v737141710 ', quantity: 0, searchMode: 'serial_or_batch' }, user: { id: 1 } },
            resSerial,
            () => {}
        );
        assert.equal(resSerial.statusCode, 200);
        assert.equal(resSerial.body.isFromSerial, true);
        assert.equal(resSerial.body.isFromBatch, false);
        assert.equal(resSerial.body.seedSerial, '2647V737141710');
        assert.equal(capturedWhere.serial_number, '2647V737141710');
        assert.equal(resSerial.body.data.length, 1);

        // Case 2: Batch ID match in serial_or_batch mode resolves batch_id + returns batch items
        scenario = 'batch';
        const resBatch = createMockRes();
        await putController.findByModelAndQty(
            { body: { partNumber: '756036', quantity: 0, searchMode: 'serial_or_batch' }, user: { id: 1 } },
            resBatch,
            () => {}
        );
        assert.equal(resBatch.statusCode, 200);
        assert.equal(resBatch.body.isFromSerial, false);
        assert.equal(resBatch.body.isFromBatch, true);
        assert.equal(resBatch.body.resolvedBatchId, '756036');
        assert.equal(resBatch.body.resolvedModelNumber, 'SFG103498');
        assert.equal(resBatch.body.data.length, 2);

        // Case 3: Raw Model Number in serial_or_batch mode does NOT return model stock
        scenario = 'modelOnlyInBatchMode';
        const resModelBlocked = createMockRes();
        await putController.findByModelAndQty(
            { body: { partNumber: 'SA002586', quantity: 0, searchMode: 'serial_or_batch' }, user: { id: 1 } },
            resModelBlocked,
            () => {}
        );
        assert.equal(resModelBlocked.statusCode, 200);
        assert.equal(resModelBlocked.body.totalItems, 0);
        assert.equal(resModelBlocked.body.data.length, 0);
        assert.match(resModelBlocked.body.message, /Serial Number or Batch ID/i);

        // Case 4: Default mode (Mode 1 Auto Pick) still supports raw Model Number
        scenario = 'mode1Model';
        const resMode1 = createMockRes();
        await putController.findByModelAndQty(
            { body: { partNumber: 'sa002586', quantity: 1 }, user: { id: 1 } },
            resMode1,
            () => {}
        );
        assert.equal(resMode1.statusCode, 200);
        assert.equal(resMode1.body.resolvedModelNumber, 'SA002586');
        assert.equal(capturedWhere.model_number, 'SA002586');
    } finally {
        db.bin_lock.sync = origSync;
        db.bin_lock.destroy = origDestroy;
        db.bin_lock.findAll = origLockFindAll;
        db.sequelize.query = origQuery;
        db.put.findOne = origFindOne;
        db.put.count = origCount;
        db.put.findAll = origFindAll;
    }
});
