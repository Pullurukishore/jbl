const test = require('node:test');
const assert = require('node:assert/strict');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'TEST_JWT_SECRET_12345';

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

function runMiddleware(mw, req, res) {
    return new Promise((resolve) => {
        let settled = false;
        const done = (err) => {
            if (!settled) {
                settled = true;
                resolve(err || null);
            }
        };
        Promise.resolve(mw(req, res, done)).catch(done);
    });
}

function getRouteStack(router, method, routePath) {
    const layer = router.stack.find(
        (l) => l.route && l.route.path === routePath && l.route.methods[method.toLowerCase()]
    );
    return layer ? layer.route.stack.map((s) => s.handle) : null;
}

const putRouter = require('../routes/put');
const db = require('../models');
const {
    MAX_ROWS_PER_REQUEST,
    normalizeSerialKey,
    normalizeModelKey,
    normalizeMetadataValue,
    isMissingDbMetadata,
    deduplicateMetadataRows,
    importSerialMetadataBatch,
    getMissingSerialMetadataRows,
} = require('../utils/serialMetadataImport');

test('put /import-metadata routes strictly enforce ADMIN role', async () => {
    for (const [method, routePath] of [
        ['post', '/import-metadata'],
        ['get', '/import-metadata/summary'],
        ['get', '/import-metadata/missing-serials'],
    ]) {
        const stack = getRouteStack(putRouter, method, routePath);
        assert.ok(stack && stack.length >= 2, `Missing middleware on put ${method} ${routePath}`);

        const errUser = await runMiddleware(
            stack[0],
            { user: { id: 2, role: 'USER', access_type: 'BOTH' } },
            createMockRes()
        );
        assert.equal(errUser?.statusCode, 403);

        const errAdmin = await runMiddleware(
            stack[0],
            { user: { id: 1, role: 'ADMIN', access_type: 'BOTH' } },
            createMockRes()
        );
        assert.equal(errAdmin, null);
    }
});

test('normalizeMetadataValue and isMissingDbMetadata ignore N/A, blanks, and placeholders', () => {
    assert.equal(normalizeSerialKey('  abc123  '), 'ABC123');
    assert.equal(normalizeModelKey(' sa002586 '), 'SA002586');
    assert.equal(normalizeModelKey('N/A'), null);

    assert.equal(normalizeMetadataValue('  A01  '), 'A01');
    assert.equal(normalizeMetadataValue('N/A'), null);
    assert.equal(normalizeMetadataValue('n/a'), null);
    assert.equal(normalizeMetadataValue('-'), null);
    assert.equal(normalizeMetadataValue('Not Applicable'), null);
    assert.equal(normalizeMetadataValue(''), null);
    assert.equal(normalizeMetadataValue(null), null);

    assert.equal(isMissingDbMetadata(null), true);
    assert.equal(isMissingDbMetadata(''), true);
    assert.equal(isMissingDbMetadata(' N/A '), true);
    assert.equal(isMissingDbMetadata('REV-B'), false);
});

test('deduplicateMetadataRows supports Excel header aliases and merges duplicate serials cleanly', () => {
    const result = deduplicateMetadataRows([
        {
            'SERIAL NUMBER': ' sn001 ',
            'MODEL NUMBER': 'sa002586',
            REVISION: 'N/A',
            'BATCH ID': 'BATCH-1',
            FAMILY: '',
        },
        {
            'SERIAL NUMBER': 'SN001',
            'MODEL NUMBER': 'SA002586',
            REVISION: 'A2',
            'BATCH ID': '',
            FAMILY: 'GB200',
        },
        {
            'SERIAL NUMBER': 'SN002',
            'MODEL NUMBER': 'SA002586',
            REVISION: 'N/A',
            'BATCH ID': '-',
            FAMILY: 'N/A',
        },
        {
            'SERIAL NUMBER': '   ',
            REVISION: 'B1',
        },
    ]);

    assert.equal(result.totalRowsReceived, 4);
    assert.equal(result.rowsSkippedMissingSerial, 1);
    assert.equal(result.rowsSkippedNoMetadata, 1);
    assert.equal(result.uniqueSerials, 1);
    assert.deepEqual(result.entries, [
        {
            serial_key: 'SN001',
            model_key: 'SA002586',
            revision: 'A2',
            batch_id: 'BATCH-1',
            family_text: 'GB200',
        },
    ]);

    assert.throws(
        () => deduplicateMetadataRows(new Array(MAX_ROWS_PER_REQUEST + 1).fill({ 'SERIAL NUMBER': 'X' })),
        /maximum/i
    );
});

test('importSerialMetadataBatch skips UPDATE in dryRun and runs transactional temp-table update otherwise', async () => {
    const origTx = db.sequelize.transaction;
    const origQuery = db.sequelize.query;
    const origSettingFindOne = db.app_setting.findOne;
    const origSettingCreate = db.app_setting.create;

    const executedSql = [];
    const savedSettings = [];

    db.sequelize.transaction = async (fn) => fn({ id: 'mock-tx' });
    db.sequelize.query = async (sql, opts) => {
        executedSql.push({ sql, bindLen: opts?.bind?.length || 0 });
        if (sql.includes('AS "matchedPutRows"')) {
            return [
                {
                    matchedPutRows: 2,
                    matchedUniqueSerials: 1,
                    notFoundCount: 0,
                    modelMismatchRows: 0,
                    eligiblePutRows: 2,
                    eligibleUniqueSerials: 1,
                    alreadyPopulatedRows: 0,
                    revisionFilledCount: 2,
                    batchFilledCount: 2,
                    familyFilledCount: 1,
                    notFoundSample: [],
                    mismatchSample: [],
                },
            ];
        }
        if (sql.includes('AS "updatedCount"')) {
            return [{ updatedCount: 2 }];
        }
        return [];
    };
    db.app_setting.findOne = async () => null;
    db.app_setting.create = async (payload) => {
        savedSettings.push(payload);
        return payload;
    };

    try {
        const dryRes = await importSerialMetadataBatch({
            rows: [
                {
                    'SERIAL NUMBER': 'SN100',
                    'MODEL NUMBER': 'MOD1',
                    REVISION: 'R1',
                    'BATCH ID': 'B1',
                    FAMILY: 'FAM1',
                },
            ],
            dryRun: true,
        });

        assert.equal(dryRes.dryRun, true);
        assert.equal(dryRes.requireModelMatch, false);
        assert.equal(dryRes.eligiblePutRows, 2);
        assert.equal(dryRes.updatedPutRows, 0);
        assert.equal(executedSql.some((q) => q.sql.includes('UPDATE "put"')), false);
        assert.equal(savedSettings.length, 0);

        executedSql.length = 0;

        const liveRes = await importSerialMetadataBatch({
            rows: [
                {
                    'SERIAL NUMBER': 'SN100',
                    'MODEL NUMBER': 'MOD1',
                    REVISION: 'R1',
                    'BATCH ID': 'B1',
                    FAMILY: 'FAM1',
                },
            ],
            dryRun: false,
            fileName: 'hist_serials.xlsx',
            importedBy: 'admin',
        });

        assert.equal(liveRes.dryRun, false);
        assert.equal(liveRes.requireModelMatch, false);
        assert.equal(liveRes.updatedPutRows, 2);
        assert.equal(executedSql.some((q) => q.sql.includes('UPDATE "put"')), true);
        assert.equal(savedSettings.length, 1);
        const parsedSetting = JSON.parse(savedSettings[0].value);
        assert.equal(parsedSetting.fileName, 'hist_serials.xlsx');
        assert.equal(parsedSetting.updatedPutRows, 2);
    } finally {
        db.sequelize.transaction = origTx;
        db.sequelize.query = origQuery;
        db.app_setting.findOne = origSettingFindOne;
        db.app_setting.create = origSettingCreate;
    }
});

test('getMissingSerialMetadataRows returns put rows missing revision, batch_id, or family_text', async () => {
    const origFindAll = db.put.findAll;
    const sampleRows = [
        { serial_number: 'SN1', model_number: 'M1', pick_status: 'AVAILABLE', revision: null, batch_id: null, family_text: null },
    ];
    db.put.findAll = async (opts) => {
        assert.ok(opts.where);
        return sampleRows;
    };
    try {
        const res = await getMissingSerialMetadataRows();
        assert.deepEqual(res, sampleRows);
    } finally {
        db.put.findAll = origFindAll;
    }
});
