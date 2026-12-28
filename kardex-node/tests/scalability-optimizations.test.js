const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'TEST_JWT_SECRET_12345';

const db = require('../models');
const { exactCaseInsensitiveWhere, getMonthlyUploadDir } = require('../utils/sqlSecurity');
const { getStepMeta, parseFailureMessage } = require('../utils/failureReason');
const materialController = require('../controllers/material');
const logController = require('../controllers/log');
const dashboardController = require('../controllers/dashboard');
const reportController = require('../controllers/report');

function createMockRes() {
    return {
        statusCode: 200,
        body: undefined,
        headers: {},
        setHeader(k, v) {
            this.headers[k] = v;
        },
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

test('exactCaseInsensitiveWhere uses UPPER(TRIM(col)) on postgres and LIKE/iLike on other dialects', () => {
    const pgClause = exactCaseInsensitiveWhere(db.sequelize, 'serial_number', '  sn-123abc  ');
    const sql = db.sequelize.dialect.queryGenerator.selectQuery(
        'put',
        { attributes: ['id'], where: pgClause },
        db.put
    );
    assert.match(sql, /UPPER\(TRIM\("serial_number"\)\)\s*=\s*'SN-123ABC'/);

    const fakeSqlite = {
        getDialect: () => 'sqlite',
    };
    const sqliteClause = exactCaseInsensitiveWhere(fakeSqlite, 'serial_number', '  sn-123abc  ');
    assert.equal(typeof sqliteClause, 'object');
    const sym = Object.getOwnPropertySymbols(sqliteClause.serial_number)[0];
    assert.equal(sqliteClause.serial_number[sym], 'sn-123abc');
});

test('getMonthlyUploadDir creates YYYY-MM subdirectories safely inside uploads', () => {
    const baseDir = path.join('uploads', 'files', 'pick');
    const dir = getMonthlyUploadDir(baseDir, new Date(2026, 11, 26, 12, 0, 0));
    assert.equal(dir, path.join('uploads', 'files', 'pick', '2026-12'));
    assert.ok(path.resolve(dir).startsWith(path.resolve('uploads')));
});

test('failureReason backend helper mirrors frontend step metadata and message parsing', () => {
    const step = getStepMeta('CHECK_STATUS');
    assert.equal(step.label, 'Status Check');
    assert.equal(step.code, 'CHECK_STATUS');

    const pv = parseFailureMessage(
        'Previous User Defined Step Result: AOI_TOP_INSP\nPrevious User Defined Step Result: ICT_TEST',
        'PASS_FAIL',
        'SN001'
    );
    assert.equal(pv.title, 'Pending MES Step');
    assert.deepEqual(pv.missingSteps, ['AOI_TOP_INSP', 'ICT_TEST']);

    const dup = parseFailureMessage('Serial number is already available in Kardex storage.');
    assert.equal(dup.title, 'Already in Kardex');
    assert.equal(dup.category, 'DUPLICATE');
});

test('getMaterialStats computes all counts cleanly in parallel', async () => {
    const origFindOne = db.put.findOne;
    const origAggregate = db.put.aggregate;

    db.put.findOne = async () => ({
        totalMaterials: '42',
        totalUnits: '1000',
        totalAvailable: '600',
        totalHold: '50',
        totalPicked: '350',
    });
    db.put.aggregate = async () => 18;

    try {
        const res = createMockRes();
        await materialController.getMaterialStats({}, res, () => {});
        assert.equal(res.statusCode, 200);
        assert.deepEqual(res.body, {
            totalMaterials: 42,
            totalAvailable: 600,
            totalHold: 50,
            totalPicked: 350,
            totalUnits: 1000,
            activeBinsCount: 18,
        });
    } finally {
        db.put.findOne = origFindOne;
        db.put.aggregate = origAggregate;
    }
});

test('getMaterialSummary executes SQL-level HAVING, ORDER BY, and LIMIT/OFFSET on postgres', async () => {
    const origQuery = db.sequelize.query;
    const origFindAll = db.put.findAll;

    const executedSql = [];
    db.sequelize.query = async (sql, opts) => {
        executedSql.push({ sql, opts });
        return [[{
            model_number: 'SFG100',
            total_count: 15,
            available_count: 3,
            hold_count: 2,
            picked_count: 10,
            last_scanned_at: '2026-12-26T10:00:00.000Z',
            first_scanned_at: '2026-12-01T10:00:00.000Z',
            total_items: 1,
        }]];
    };
    db.put.findAll = async (opts) => {
        if (opts.include) {
            assert.ok(Array.isArray(opts.group), 'activeHUs query must GROUP BY to avoid fetching duplicate rows');
            return [{ model_number: 'SFG100', handling_unit: { hu_id: 'BIN-00001' } }];
        }
        return [{ model_number: 'SFG100', revision: 'A1', batch_id: 'B10', family_text: 'GB200' }];
    };

    try {
        const res = createMockRes();
        await materialController.getMaterialSummary(
            {
                body: {
                    search: 'SFG',
                    statusFilter: 'LOW_STOCK',
                    page: 1,
                    size: 15,
                    sortField: 'available_count',
                    sortDirection: 'DESC',
                },
            },
            res,
            () => {}
        );
        assert.equal(res.statusCode, 200);
        assert.equal(executedSql.length, 1);
        assert.match(executedSql[0].sql, /HAVING COUNT\(CASE WHEN pick_status = 'AVAILABLE' THEN 1 ELSE NULL END\) > 0 AND COUNT\(CASE WHEN pick_status = 'AVAILABLE' THEN 1 ELSE NULL END\) <= 5/);
        assert.match(executedSql[0].sql, /ORDER BY g\.available_count DESC/);
        assert.match(executedSql[0].sql, /LIMIT :limit OFFSET :offset/);
        assert.equal(res.body.totalItems, 1);
        assert.equal(res.body.data[0].status, 'LOW_STOCK');
        assert.deepEqual(res.body.data[0].handling_units, ['BIN-00001']);
        assert.equal(res.body.data[0].revision, 'A1');
    } finally {
        db.sequelize.query = origQuery;
        db.put.findAll = origFindAll;
    }
});

test('getInvalidScans resolves users and missing bin/slot in batched queries and skips redundant unresolved count', async () => {
    const origFindAndCountAll = db.log.findAndCountAll;
    const origLogCount = db.log.count;
    const origUserFindAll = db.user.findAll;
    const origPutFindAll = db.put.findAll;
    const origCompFindAll = db.compartment.findAll;
    const origHuFindAll = db.handling_unit.findAll;

    let logCountCalls = 0;
    let capturedSelectIncludes = null;

    db.handling_unit.findAll = async () => [];
    db.log.findAndCountAll = async (opts) => {
        capturedSelectIncludes = opts.attributes.include;
        return {
            count: 2,
            rows: [
                {
                    id: 101,
                    entity_number: 'SN-AAA',
                    activity: 'PASS_FAIL',
                    status: 'FAILED',
                    message: 'FAIL - Previous User Defined Step Result: AOI',
                    log_date_time: '2026-12-26T08:00:00.000Z',
                    logged_by: '7',
                    process_id: 'proc-1',
                    log_type: 'PUT_PROCESS',
                    hu_id: 'BIN-00005',
                    compartment_number: 4,
                    put_id: null,
                    resolved_later: false,
                    resolved_at: null,
                },
                {
                    id: 102,
                    entity_number: 'SN-BBB',
                    activity: 'FETCH_DETAILS',
                    status: 'FAILED',
                    message: 'Board History Api Failed',
                    log_date_time: '2026-12-26T09:00:00.000Z',
                    logged_by: 'op2',
                    process_id: 'proc-2',
                    log_type: 'PUT_PROCESS',
                    hu_id: null,
                    compartment_number: null,
                    put_id: 55,
                    resolved_later: true,
                    resolved_at: '2026-12-26T09:30:00.000Z',
                },
            ],
        };
    };
    db.log.count = async () => {
        logCountCalls += 1;
        return 1;
    };
    db.user.findAll = async () => [
        { id: 7, user_id: 'op1', first_name: 'Alice', last_name: 'K' },
        { id: 8, user_id: 'op2', first_name: 'Bob', last_name: 'M' },
    ];
    db.put.findAll = async (opts) => {
        if (opts.where?.id) {
            return [{ id: 55, handling_unit: { hu_id: 'BIN-00009' }, compartment: { compartment_number: 12 } }];
        }
        return [];
    };
    db.compartment.findAll = async () => [];

    try {
        const res = createMockRes();
        await logController.getInvalidScans(
            { query: { page: '1', size: '25', resolution: 'UNRESOLVED', logType: 'ALL' } },
            res,
            () => {}
        );
        assert.equal(res.statusCode, 200);
        // Must only include resolved_later & resolved_at (no per-row user or bin/slot subqueries)
        assert.equal(capturedSelectIncludes.length, 2);
        // resolution=UNRESOLVED skips the extra unresolved count query (only unique + today = 2 calls)
        assert.equal(logCountCalls, 2);
        assert.equal(res.body.data.length, 2);
        assert.equal(res.body.data[0].user_first_name, 'Alice');
        assert.equal(res.body.data[0].hu_id, 'BIN-00005');
        assert.equal(res.body.data[0].compartment_number, 4);
        assert.equal(res.body.data[1].user_first_name, 'Bob');
        assert.equal(res.body.data[1].hu_id, 'BIN-00009');
        assert.equal(res.body.data[1].compartment_number, 12);
        assert.equal(res.body.summary.unresolvedFailed, 2);
    } finally {
        db.log.findAndCountAll = origFindAndCountAll;
        db.log.count = origLogCount;
        db.user.findAll = origUserFindAll;
        db.put.findAll = origPutFindAll;
        db.compartment.findAll = origCompFindAll;
        db.handling_unit.findAll = origHuFindAll;
    }
});

test('invalid-scans export SQL generates valid postgres query without subquery errors', async () => {
    const origHuFindAll = db.handling_unit.findAll;
    db.handling_unit.findAll = async () => [{ id: 3, hu_id: 'BIN-00003' }];

    try {
        const parts = await logController._internals.buildInvalidScansQueryParts({
            search: 'BIN-00003',
            logType: 'ALL',
            resolution: 'UNRESOLVED',
            startDate: '2026-12-01T00:00:00.000Z',
            endDate: '2026-12-26T23:59:59.000Z',
        });

        const queryOpts = logController._internals.buildInvalidScansExportQueryOptions(parts);
        const sql = db.sequelize.dialect.queryGenerator.selectQuery('log', queryOpts, db.log);

        assert.match(sql, /FROM "log" AS "log"/);
        assert.match(sql, /p\.handling_unit_id IN \(3\)/);
        assert.match(sql, /resolved_later/);
    } finally {
        db.handling_unit.findAll = origHuFindAll;
    }
});

test('invalid-scans export session enforces user ownership on download', async () => {
    const createRes = createMockRes();
    await logController.createInvalidScansExportSession(
        { body: { format: 'xlsx', logType: 'ALL' }, user: { id: 10 } },
        createRes,
        () => {}
    );
    assert.equal(createRes.statusCode, 200);
    assert.ok(createRes.body.downloadId);
    assert.match(createRes.body.fileName, /^JBL_Kardex_Invalid_Scans_Full_.*\.xlsx$/);

    const forbiddenRes = createMockRes();
    await logController.downloadInvalidScansExportSession(
        { params: { downloadId: createRes.body.downloadId }, user: { id: 99 } },
        forbiddenRes,
        () => {}
    );
    assert.equal(forbiddenRes.statusCode, 403);
});

test('getSerialAuditDetails uses index-backed UPPER(TRIM(serial_number)) lookup', async () => {
    const origFindOne = db.put.findOne;
    const origLogFindAll = db.log.findAll;
    let capturedWhere = null;
    db.put.findOne = async (opts) => {
        capturedWhere = opts.where;
        return null;
    };
    db.log.findAll = async () => [];

    try {
        const res = createMockRes();
        await reportController.getSerialAuditDetails(
            { params: { serialNumber: '  sn-audit-1  ' } },
            res,
            () => {}
        );
        assert.equal(res.statusCode, 200);
        const sql = db.sequelize.dialect.queryGenerator.selectQuery(
            'put',
            { attributes: ['id'], where: capturedWhere },
            db.put
        );
        assert.match(sql, /UPPER\(TRIM\("put"\."serial_number"\)\)\s*=\s*'SN-AUDIT-1'/);
    } finally {
        db.put.findOne = origFindOne;
        db.log.findAll = origLogFindAll;
    }
});

test('dashboard clearDashboardCountsCache clears cleanly without error', () => {
    assert.equal(typeof dashboardController._internals?.clearDashboardCountsCache, 'function');
    dashboardController._internals.clearDashboardCountsCache();
});

test('getAgingStats uses single-pass SUM(CASE) query and preserves exact response shape', async () => {
    const origQuery = db.sequelize.query;
    const origFindOne = db.put.findOne;
    const origCount = db.put.count;

    let queryCalls = 0;
    let countCalls = 0;
    let capturedSql = '';

    db.sequelize.query = async (sql, opts) => {
        queryCalls += 1;
        capturedSql = sql;
        assert.ok(opts?.replacements?.d7 instanceof Date);
        assert.ok(opts?.replacements?.h72 instanceof Date);
        return [{
            totalActive: '120',
            totalAvailable: '100',
            totalHold: '20',
            totalPicked: '500',
            bucket0to7: '40',
            bucket8to15: '30',
            bucket16to30: '25',
            bucket31to60: '15',
            bucket60plus: '10',
            totalKanbanActive: '80',
            kanbanReturnsActive: '5',
            kanbanSlaNormal: '50',
            kanbanSlaAttention: '15',
            kanbanSlaWarning: '10',
            kanbanSlaOverdue: '5',
        }];
    };
    db.put.count = async () => {
        countCalls += 1;
        return 0;
    };
    db.put.findOne = async (opts) => {
        if (opts?.where?.process_status) {
            return {
                id: 2,
                serial_number: 'SN-K1',
                model_number: 'M1',
                scanned_at: new Date(Date.now() - 10 * 60 * 60 * 1000),
                process_status: 'KANBAN-IN',
            };
        }
        return {
            id: 1,
            serial_number: 'SN-A1',
            model_number: 'M1',
            scanned_at: new Date(Date.now() - 48 * 60 * 60 * 1000),
        };
    };

    try {
        const res = createMockRes();
        await reportController.getAgingStats({}, res, () => {});
        assert.equal(res.statusCode, 200);
        assert.equal(queryCalls, 1);
        assert.equal(countCalls, 0);
        assert.match(capturedSql, /COALESCE\(SUM\(CASE WHEN/);
        assert.equal(res.body.inventory.totalActive, 120);
        assert.equal(res.body.inventory.totalAvailable, 100);
        assert.equal(res.body.inventory.totalHold, 20);
        assert.equal(res.body.inventory.totalPicked, 500);
        assert.deepEqual(res.body.inventory.buckets, {
            '0-7': 40,
            '8-15': 30,
            '16-30': 25,
            '31-60': 15,
            '60+': 10,
        });
        assert.equal(res.body.inventory.oldestUnit.serial_number, 'SN-A1');
        assert.equal(res.body.kanban.totalActive, 80);
        assert.equal(res.body.kanban.returnsCount, 5);
        assert.deepEqual(res.body.kanban.sla, {
            normal: 50,
            attention: 15,
            warning: 10,
            overdue: 5,
        });
        assert.equal(res.body.kanban.oldestUnit.serial_number, 'SN-K1');
        assert.equal(typeof reportController._internals?.clearAgingStatsCache, 'function');
        assert.equal(typeof materialController._internals?.clearMaterialStatsCache, 'function');
        reportController._internals.clearAgingStatsCache();
        materialController._internals.clearMaterialStatsCache();
    } finally {
        db.sequelize.query = origQuery;
        db.put.findOne = origFindOne;
        db.put.count = origCount;
    }
});
