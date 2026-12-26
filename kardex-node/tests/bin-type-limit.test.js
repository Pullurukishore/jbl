const test = require('node:test');
const assert = require('node:assert/strict');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'TEST_JWT_SECRET_12345';

const db = require('../models');
const huController = require('../controllers/hu');
const huRouter = require('../routes/hu');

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
        send(payload) {
            this.body = payload;
            return this;
        },
    };
}

function getRouteMiddleware(router, method, routePath) {
    const layer = router.stack.find(
        (item) => item.route && item.route.path === routePath && item.route.methods[method]
    );
    assert.ok(layer, `Expected route ${method.toUpperCase()} ${routePath} to exist`);
    return layer.route.stack.map((s) => s.handle);
}

test('PUT /bin-types/:id/limit enforces ADMIN role', () => {
    const handlers = getRouteMiddleware(huRouter, 'put', '/bin-types/:id/limit');
    const authMw = handlers[0];

    let operatorErr = null;
    authMw({ user: { role: 'OPERATOR', access_type: 'BOTH' } }, createMockRes(), (err) => {
        operatorErr = err;
    });
    assert.ok(operatorErr, 'Expected ErrorResponse for non-admin user');
    assert.equal(operatorErr.statusCode, 403);

    let adminErr = 'UNSET';
    authMw({ user: { role: 'ADMIN', access_type: 'BOTH' } }, createMockRes(), (err) => {
        adminErr = err;
    });
    assert.equal(adminErr, undefined);
});

test('getBinTypes enriches each bin type with registered_count and max_bin_count', async () => {
    const origBinFindAll = db.bin_type.findAll;
    const origHuFindAll = db.handling_unit.findAll;

    db.bin_type.findAll = async () => [
        { id: 3, name: 'Type-C (30 Compartments)', compartment_count: 30, bin_name: 'CON_BINC', max_bin_count: 10 },
        { id: 4, name: 'Type-D (30 Compartments - Vertical)', compartment_count: 30, bin_name: 'CON_BIND', max_bin_count: null },
    ];
    db.handling_unit.findAll = async () => [
        { bin_type_id: 3, registered_count: '10' },
        { bin_type_id: 4, registered_count: '3' },
    ];

    try {
        const res = createMockRes();
        await huController.getBinTypes({}, res, (err) => { throw err; });
        assert.equal(res.statusCode, 200);
        assert.equal(res.body.length, 2);
        assert.equal(res.body[0].max_bin_count, 10);
        assert.equal(res.body[0].registered_count, 10);
        assert.equal(res.body[1].max_bin_count, null);
        assert.equal(res.body[1].registered_count, 3);
    } finally {
        db.bin_type.findAll = origBinFindAll;
        db.handling_unit.findAll = origHuFindAll;
    }
});

test('createBinType validates max_bin_count and stores positive integer or null', async () => {
    const origFindOne = db.bin_type.findOne;
    const origCreate = db.bin_type.create;

    try {
        const badRes = createMockRes();
        await huController.createBinType(
            { body: { name: 'Custom Tray', compartment_count: 30, bin_name: 'CON_BINE', max_bin_count: 0 } },
            badRes,
            (err) => { throw err; }
        );
        assert.equal(badRes.statusCode, 400);

        let createdPayload = null;
        db.bin_type.findOne = async () => null;
        db.bin_type.create = async (payload) => {
            createdPayload = payload;
            return {
                toJSON: () => ({ id: 9, ...payload }),
            };
        };

        const okRes = createMockRes();
        await huController.createBinType(
            { body: { name: 'Custom Tray', compartment_count: 30, bin_name: 'CON_BINE', max_bin_count: 10 } },
            okRes,
            (err) => { throw err; }
        );
        assert.equal(okRes.statusCode, 201);
        assert.equal(createdPayload.max_bin_count, 10);
        assert.equal(okRes.body.max_bin_count, 10);
        assert.equal(okRes.body.registered_count, 0);
    } finally {
        db.bin_type.findOne = origFindOne;
        db.bin_type.create = origCreate;
    }
});

test('updateBinTypeLimit rejects limits below already-registered bin count and allows >= registered or null', async () => {
    const origTx = db.sequelize.transaction;
    const origFindByPk = db.bin_type.findByPk;
    const origHuCount = db.handling_unit.count;

    db.sequelize.transaction = async (cb) => cb({ LOCK: { UPDATE: 'UPDATE' } });

    let updatedWith = null;
    const mockRow = {
        id: 3,
        name: 'Type-C (30 Compartments)',
        bin_name: 'CON_BINC',
        compartment_count: 30,
        max_bin_count: null,
        async update(patch) {
            updatedWith = patch;
            this.max_bin_count = patch.max_bin_count;
            return this;
        },
        toJSON() {
            return {
                id: this.id,
                name: this.name,
                bin_name: this.bin_name,
                compartment_count: this.compartment_count,
                max_bin_count: this.max_bin_count,
            };
        },
    };

    db.bin_type.findByPk = async () => mockRow;
    db.handling_unit.count = async () => 1300;

    try {
        // Attempt setting limit 1 when 1300 bins already exist -> blocked cleanly with 400
        const lowRes = createMockRes();
        await huController.updateBinTypeLimit(
            { params: { id: '3' }, body: { max_bin_count: 1 } },
            lowRes,
            (err) => { throw err; }
        );
        assert.equal(lowRes.statusCode, 400);
        assert.equal(lowRes.body.code, 'LIMIT_BELOW_EXISTING_COUNT');
        assert.equal(lowRes.body.registeredCount, 1300);
        assert.equal(updatedWith, null);
        assert.match(lowRes.body.error, /1300 bin\(s\) are already registered.*Limit cannot be less than 1300/);

        // Attempt setting exact registered count 1300 -> succeeds and locks at 1300
        const exactRes = createMockRes();
        await huController.updateBinTypeLimit(
            { params: { id: '3' }, body: { max_bin_count: 1300 } },
            exactRes,
            (err) => { throw err; }
        );
        assert.equal(exactRes.statusCode, 200);
        assert.deepEqual(updatedWith, { max_bin_count: 1300 });
        assert.equal(exactRes.body.max_bin_count, 1300);
        assert.equal(exactRes.body.registered_count, 1300);

        // Clearing back to Unlimited (null) -> succeeds
        const clearRes = createMockRes();
        await huController.updateBinTypeLimit(
            { params: { id: '3' }, body: { max_bin_count: null } },
            clearRes,
            (err) => { throw err; }
        );
        assert.equal(clearRes.statusCode, 200);
        assert.equal(clearRes.body.max_bin_count, null);
    } finally {
        db.sequelize.transaction = origTx;
        db.bin_type.findByPk = origFindByPk;
        db.handling_unit.count = origHuCount;
    }
});

test('registerHU locks bin_type row, allows up to N bins, blocks N+1 with 409, and allows same-type DRAFT re-register', async () => {
    const origTx = db.sequelize.transaction;
    const origBtFindOne = db.bin_type.findOne;
    const origBtFindByPk = db.bin_type.findByPk;
    const origHuFindOne = db.handling_unit.findOne;
    const origHuCount = db.handling_unit.count;
    const origHuCreate = db.handling_unit.create;
    const origHuFindByPk = db.handling_unit.findByPk;
    const origCompCount = db.compartment.count;
    const origCompFindAll = db.compartment.findAll;
    const origCompDestroy = db.compartment.destroy;
    const origCompBulk = db.compartment.bulkCreate;
    const origPutCount = db.put.count;

    let observedLock = null;
    const fakeTx = { LOCK: { UPDATE: 'UPDATE' } };
    db.sequelize.transaction = async (cb) => cb(fakeTx);

    const typeCRow = { id: 3, name: 'Type-C (30 Compartments)', bin_name: 'CON_BINC', compartment_count: 30, max_bin_count: 10 };
    db.bin_type.findOne = async () => typeCRow;
    db.bin_type.findByPk = async (_id, opts) => {
        if (opts?.lock) observedLock = opts.lock;
        return typeCRow;
    };

    try {
        // Case 1: 9/10 registered -> allows registering the 10th bin
        db.handling_unit.findOne = async () => null;
        db.handling_unit.count = async () => 9;
        db.handling_unit.create = async (payload) => ({ id: 101, ...payload });
        db.compartment.bulkCreate = async () => [];
        db.handling_unit.findByPk = async (id) => ({ id, hu_id: 'BIN-00010', bin_type_id: 3 });

        const okRes = createMockRes();
        await huController.registerHU(
            { body: { hu_id: 'BIN-00010', bin_name: 'CON_BINC' }, user: { user_id: 'ADMIN' } },
            okRes,
            (err) => { throw err; }
        );
        assert.equal(observedLock, 'UPDATE');
        assert.equal(okRes.statusCode, 201);
        assert.equal(okRes.body.hu_id, 'BIN-00010');

        // Case 2: 10/10 registered -> blocks the 11th bin with 409
        db.handling_unit.count = async () => 10;
        let createCalled = false;
        db.handling_unit.create = async () => {
            createCalled = true;
            return { id: 102 };
        };

        const blockedRes = createMockRes();
        await huController.registerHU(
            { body: { hu_id: 'BIN-00011', bin_name: 'CON_BINC' }, user: { user_id: 'ADMIN' } },
            blockedRes,
            (err) => { throw err; }
        );
        assert.equal(createCalled, false);
        assert.equal(blockedRes.statusCode, 409);
        assert.equal(blockedRes.body.code, 'BIN_TYPE_LIMIT_REACHED');
        assert.match(blockedRes.body.error, /Bin type creation limit reached/);

        // Case 3: Re-registering empty DRAFT bin with SAME bin_type_id (Type-C) succeeds at 10/10
        let existingUpdated = false;
        db.handling_unit.findOne = async () => ({
            id: 50,
            hu_id: 'BIN-00005',
            bin_type_id: 3,
            storage_status: 'DRAFT',
            async update() {
                existingUpdated = true;
                return this;
            },
        });
        db.compartment.count = async () => 0;
        db.put.count = async () => 0;
        db.compartment.findAll = async () => [];
        db.compartment.destroy = async () => 0;
        db.handling_unit.findByPk = async (id) => ({ id, hu_id: 'BIN-00005', bin_type_id: 3 });

        const reregSameRes = createMockRes();
        await huController.registerHU(
            { body: { hu_id: 'BIN-00005', bin_name: 'CON_BINC' }, user: { user_id: 'ADMIN' } },
            reregSameRes,
            (err) => { throw err; }
        );
        assert.equal(existingUpdated, true);
        assert.equal(reregSameRes.statusCode, 201);

        // Case 4: Switching empty DRAFT bin from Type-D (id=4) into full Type-C (id=3, 10/10) is blocked
        db.handling_unit.findOne = async () => ({
            id: 51,
            hu_id: 'BIN-00020',
            bin_type_id: 4,
            storage_status: 'DRAFT',
        });
        const switchBlockedRes = createMockRes();
        await huController.registerHU(
            { body: { hu_id: 'BIN-00020', bin_name: 'CON_BINC' }, user: { user_id: 'ADMIN' } },
            switchBlockedRes,
            (err) => { throw err; }
        );
        assert.equal(switchBlockedRes.statusCode, 409);
        assert.equal(switchBlockedRes.body.code, 'BIN_TYPE_LIMIT_REACHED');
    } finally {
        db.sequelize.transaction = origTx;
        db.bin_type.findOne = origBtFindOne;
        db.bin_type.findByPk = origBtFindByPk;
        db.handling_unit.findOne = origHuFindOne;
        db.handling_unit.count = origHuCount;
        db.handling_unit.create = origHuCreate;
        db.handling_unit.findByPk = origHuFindByPk;
        db.compartment.count = origCompCount;
        db.compartment.findAll = origCompFindAll;
        db.compartment.destroy = origCompDestroy;
        db.compartment.bulkCreate = origCompBulk;
        db.put.count = origPutCount;
    }
});

test('updateHUSpecification blocks switching into a full bin type while allowing same-type rename', async () => {
    const origTx = db.sequelize.transaction;
    const origHuFindOne = db.handling_unit.findOne;
    const origHuCount = db.handling_unit.count;
    const origHuFindByPk = db.handling_unit.findByPk;
    const origBtFindOne = db.bin_type.findOne;
    const origBtFindByPk = db.bin_type.findByPk;

    db.sequelize.transaction = async (cb) => cb({ LOCK: { UPDATE: 'UPDATE' } });

    const typeC = { id: 3, name: 'Type-C (30 Compartments)', bin_name: 'CON_BINC', compartment_count: 30, max_bin_count: 10 };
    db.bin_type.findOne = async () => typeC;
    db.bin_type.findByPk = async () => typeC;
    db.handling_unit.count = async () => 10;

    try {
        // Blocking swap from Type-D (id=4) -> full Type-C (id=3)
        db.handling_unit.findOne = async ({ where }) => {
            if (where.hu_id === 'BIN-00020') {
                return { id: 20, hu_id: 'BIN-00020', bin_type_id: 4 };
            }
            return null;
        };

        const blockedRes = createMockRes();
        await huController.updateHUSpecification(
            { params: { huId: 'BIN-00020' }, body: { bin_name: 'CON_BINC', new_hu_id: 'BIN-00020' } },
            blockedRes,
            (err) => { throw err; }
        );
        assert.equal(blockedRes.statusCode, 409);
        assert.equal(blockedRes.body.code, 'BIN_TYPE_LIMIT_REACHED');

        // Allowing rename within SAME Type-C (id=3) even at 10/10
        let renamedTo = null;
        db.handling_unit.findOne = async ({ where }) => {
            if (where.hu_id === 'BIN-00001') {
                return {
                    id: 1,
                    hu_id: 'BIN-00001',
                    bin_type_id: 3,
                    async update(patch) {
                        renamedTo = patch.hu_id;
                        return this;
                    },
                };
            }
            return null;
        };
        db.handling_unit.findByPk = async () => ({ id: 1, hu_id: 'BIN-00099', bin_type_id: 3 });

        const renameRes = createMockRes();
        await huController.updateHUSpecification(
            { params: { huId: 'BIN-00001' }, body: { bin_name: 'CON_BINC', new_hu_id: 'BIN-00099' } },
            renameRes,
            (err) => { throw err; }
        );
        assert.equal(renameRes.statusCode, 200);
        assert.equal(renamedTo, 'BIN-00099');
    } finally {
        db.sequelize.transaction = origTx;
        db.handling_unit.findOne = origHuFindOne;
        db.handling_unit.count = origHuCount;
        db.handling_unit.findByPk = origHuFindByPk;
        db.bin_type.findOne = origBtFindOne;
        db.bin_type.findByPk = origBtFindByPk;
    }
});
