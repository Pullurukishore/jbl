const test = require('node:test');
const assert = require('node:assert/strict');
const { Op } = require('sequelize');
const db = require('../models');
const { _internals } = require('../controllers/report');

const {
    SHIFT_WINDOWS,
    normalizeShift,
    sanitizeTimeZone,
    buildShiftCondition,
    parseFilterDate,
    buildAgingQueryOptions,
    formatHoldReasonExport,
    formatExportRowValues
} = _internals;

function generateSelectSql(body, { forceKanban = false } = {}) {
    const {
        whereClause,
        huWhere,
        huRequired,
        compWhere,
        compRequired,
        pickWhere,
        pickRequired,
        orderClause
    } = buildAgingQueryOptions(body, { forceKanban });

    const opts = {
        where: whereClause,
        include: [
            {
                model: db.handling_unit,
                attributes: ['id', 'hu_id'],
                ...(huWhere ? { where: huWhere, required: huRequired } : {})
            },
            {
                model: db.compartment,
                attributes: ['id', 'compartment_number'],
                ...(compWhere ? { where: compWhere, required: compRequired } : {})
            },
            {
                model: db.pick,
                attributes: ['id', 'scanned_at'],
                ...(pickWhere ? { where: pickWhere, required: pickRequired } : { required: false })
            }
        ],
        order: orderClause,
        limit: 50,
        offset: 0
    };

    db.put._validateIncludedElements(opts);
    return db.sequelize.dialect.queryGenerator.selectQuery('put', opts, db.put);
}

test('SHIFT_WINDOWS defines exact 3 shift boundaries', () => {
    assert.deepEqual(SHIFT_WINDOWS['1'], { start: '06:15:00', end: '14:15:00', crossesMidnight: false });
    assert.deepEqual(SHIFT_WINDOWS['2'], { start: '14:15:00', end: '22:15:00', crossesMidnight: false });
    assert.deepEqual(SHIFT_WINDOWS['3'], { start: '22:15:00', end: '06:15:00', crossesMidnight: true });
});

test('normalizeShift accepts expected aliases and rejects invalid values', () => {
    assert.equal(normalizeShift('1'), '1');
    assert.equal(normalizeShift('1st'), '1');
    assert.equal(normalizeShift('SHIFT_1'), '1');
    assert.equal(normalizeShift('2'), '2');
    assert.equal(normalizeShift('2nd'), '2');
    assert.equal(normalizeShift('3'), '3');
    assert.equal(normalizeShift('3rd'), '3');
    assert.equal(normalizeShift('shift-3'), '3');
    assert.equal(normalizeShift('ALL'), null);
    assert.equal(normalizeShift(''), null);
    assert.equal(normalizeShift(null), null);
    assert.equal(normalizeShift('4'), null);
});

test('sanitizeTimeZone validates IANA timezones and blocks unsafe input', () => {
    assert.equal(sanitizeTimeZone('Asia/Kolkata'), 'Asia/Kolkata');
    assert.equal(sanitizeTimeZone('UTC'), 'UTC');
    assert.equal(sanitizeTimeZone('America/New_York'), 'America/New_York');
    assert.equal(sanitizeTimeZone(''), 'Asia/Kolkata');
    assert.equal(sanitizeTimeZone(null), 'Asia/Kolkata');
    assert.equal(sanitizeTimeZone("Asia/Kolkata'; DROP TABLE put; --"), 'Asia/Kolkata');
    assert.equal(sanitizeTimeZone('Invalid/Zone_Name'), 'Asia/Kolkata');
});

test('parseFilterDate respects isEnd=true vs isEnd=false for date-only and naive timestamps', () => {
    const startOnly = parseFilterDate('2026-12-24', false);
    const endOnly = parseFilterDate('2026-12-24', true);
    assert.equal(startOnly.getHours(), 0);
    assert.equal(startOnly.getMinutes(), 0);
    assert.equal(startOnly.getSeconds(), 0);
    assert.equal(startOnly.getMilliseconds(), 0);
    assert.equal(endOnly.getHours(), 23);
    assert.equal(endOnly.getMinutes(), 59);
    assert.equal(endOnly.getSeconds(), 59);
    assert.equal(endOnly.getMilliseconds(), 999);

    assert.equal(parseFilterDate('2026-02-30', false), null);
    assert.equal(parseFilterDate('1899-01-01', false), null);
});

test('buildShiftCondition builds half-open SQL predicates including overnight 3rd shift', () => {
    const cond1 = buildShiftCondition('put', 'scanned_at', '1', 'postgres', 'Asia/Kolkata');
    assert.equal(
        cond1.val,
        `("put"."scanned_at" IS NOT NULL AND ("put"."scanned_at" AT TIME ZONE 'Asia/Kolkata')::time >= TIME '06:15:00' AND ("put"."scanned_at" AT TIME ZONE 'Asia/Kolkata')::time < TIME '14:15:00')`
    );

    const cond2 = buildShiftCondition('put', 'scanned_at', '2', 'postgres', 'Asia/Kolkata');
    assert.equal(
        cond2.val,
        `("put"."scanned_at" IS NOT NULL AND ("put"."scanned_at" AT TIME ZONE 'Asia/Kolkata')::time >= TIME '14:15:00' AND ("put"."scanned_at" AT TIME ZONE 'Asia/Kolkata')::time < TIME '22:15:00')`
    );

    const cond3 = buildShiftCondition('put', 'scanned_at', '3', 'postgres', 'Asia/Kolkata');
    assert.equal(
        cond3.val,
        `("put"."scanned_at" IS NOT NULL AND (("put"."scanned_at" AT TIME ZONE 'Asia/Kolkata')::time >= TIME '22:15:00' OR ("put"."scanned_at" AT TIME ZONE 'Asia/Kolkata')::time < TIME '06:15:00'))`
    );
});

test('buildAgingQueryOptions uses Op.lt when endExclusive=true and Op.lte by default', () => {
    const startIso = '2026-12-24T00:45:00.000Z';
    const endIso = '2026-12-24T08:45:00.000Z';

    const exclOpts = buildAgingQueryOptions({
        pickStatus: 'ACTIVE',
        startDate: startIso,
        endDate: endIso,
        endExclusive: true
    });
    assert.ok(exclOpts.whereClause.scanned_at[Op.gte] instanceof Date);
    assert.ok(exclOpts.whereClause.scanned_at[Op.lt] instanceof Date);
    assert.equal(exclOpts.whereClause.scanned_at[Op.lte], undefined);

    const exclSql = generateSelectSql({
        startDate: startIso,
        endDate: endIso,
        endExclusive: true
    });
    assert.match(exclSql, /"put"\."scanned_at" >= '2026-12-24 00:45:00\.000 \+00:00'/);
    assert.match(exclSql, /"put"\."scanned_at" < '2026-12-24 08:45:00\.000 \+00:00'/);
    assert.doesNotMatch(exclSql, /"put"\."scanned_at" <=/);

    const inclOpts = buildAgingQueryOptions({
        pickStatus: 'ACTIVE',
        startDate: startIso,
        endDate: endIso,
        endExclusive: false
    });
    assert.ok(inclOpts.whereClause.scanned_at[Op.lte] instanceof Date);
    assert.equal(inclOpts.whereClause.scanned_at[Op.lt], undefined);
});

test('buildAgingQueryOptions filters multi-day shift across ALL statuses (paired put OR pick)', () => {
    const sql = generateSelectSql({
        pickStatus: 'ALL',
        processStatus: 'ALL',
        startDate: '2026-12-18',
        endDate: '2026-12-24',
        shift: '3',
        timeZone: 'Asia/Kolkata'
    });

    assert.match(sql, /LEFT OUTER JOIN "pick" AS "pick"/);
    assert.match(sql, /\("put"\."scanned_at" >= .* AND "put"\."scanned_at" <= .*\) AND \("put"\."scanned_at" IS NOT NULL/);
    assert.match(sql, /\("pick"\."scanned_at" >= .* AND "pick"\."scanned_at" <= .*\) AND \("pick"\."scanned_at" IS NOT NULL/);
    assert.match(sql, /TIME '22:15:00' OR .* < TIME '06:15:00'/);
});

test('buildAgingQueryOptions filters outbound PICKED/KANBAN-OUT strictly via pickWhere', () => {
    const opts = buildAgingQueryOptions({
        pickStatus: 'PICKED',
        shift: '2',
        timeZone: 'Asia/Kolkata'
    });
    assert.equal(opts.pickRequired, true);
    assert.ok(opts.pickWhere);

    const sql = generateSelectSql({
        pickStatus: 'PICKED',
        startDate: '2026-12-18',
        endDate: '2026-12-24',
        shift: '2',
        timeZone: 'Asia/Kolkata'
    });
    assert.match(sql, /INNER JOIN "pick" AS "pick"/);
    assert.match(sql, /"pick"\."scanned_at" AT TIME ZONE 'Asia\/Kolkata'\)::time >= TIME '14:15:00'/);
    assert.doesNotMatch(sql, /\("put"\."scanned_at" AT TIME ZONE/);
});

test('buildAgingQueryOptions filters inbound ACTIVE/KANBAN-IN strictly via put.scanned_at', () => {
    const sql = generateSelectSql({
        pickStatus: 'AVAILABLE',
        processStatus: 'KANBAN-IN',
        shift: '1',
        timeZone: 'Asia/Kolkata',
        ageBucket: '1-3'
    });
    assert.match(sql, /"put"\."scanned_at" AT TIME ZONE 'Asia\/Kolkata'\)::time >= TIME '06:15:00'/);
    assert.doesNotMatch(sql, /"pick"\."scanned_at" AT TIME ZONE/);
});

test('findAndCountAll includes LEFT OUTER JOIN pick for both COUNT and SELECT when shift is active on ALL', async () => {
    const originalQuery = db.sequelize.query;
    const executedSqls = [];
    db.sequelize.query = async (sql, options) => {
        executedSqls.push(sql);
        return options && options.plain ? { count: 0 } : [];
    };

    try {
        const { whereClause, pickWhere, pickRequired, orderClause } = buildAgingQueryOptions({
            shift: '1',
            timeZone: 'Asia/Kolkata'
        });

        const result = await db.put.findAndCountAll({
            where: whereClause,
            include: [
                { model: db.handling_unit, attributes: ['id', 'hu_id'] },
                { model: db.compartment, attributes: ['id', 'compartment_number'] },
                {
                    model: db.pick,
                    attributes: ['id', 'scanned_at'],
                    ...(pickWhere ? { where: pickWhere, required: pickRequired } : { required: false })
                }
            ],
            order: orderClause,
            limit: 25,
            offset: 0
        });

        assert.equal(result.count, 0);
        assert.equal(executedSqls.length, 2);
        for (const sql of executedSqls) {
            assert.match(sql, /LEFT OUTER JOIN "pick" AS "pick"/);
            assert.match(sql, /TIME '06:15:00'/);
            assert.match(sql, /TIME '14:15:00'/);
        }
    } finally {
        db.sequelize.query = originalQuery;
    }
});

test('buildAgingQueryOptions supports searching and sorting by hold_reason', () => {
    const sql = generateSelectSql({
        search: 'Board exceeded',
        sortField: 'hold_reason',
        sortDirection: 'ASC'
    });
    assert.match(sql, /"put"\."hold_reason" ILIKE '%Board exceeded%'/);
    assert.match(sql, /ORDER BY "put"\."hold_reason" ASC NULLS LAST/);
});

test('formatExportRowValues places resolved Hold Reason between Status and Scanned By', () => {
    const now = new Date('2026-12-25T12:00:00Z');
    const excelMetaMap = new Map([
        ['SN-HOLD-EXCEL', { hold_reason: 'Synced HOLD reason', hold_status: 'Hold' }],
        ['SN-RELEASED', { hold_reason: 'Previously held for test', hold_status: 'Release' }]
    ]);

    const directRow = formatExportRowValues(
        {
            serial_number: 'SN-DIRECT',
            model_number: 'MOD-1',
            pick_status: 'HOLD',
            hold_reason: 'Loop limit exceeded',
            scanned_by: 'OP1'
        },
        1,
        now,
        excelMetaMap
    );
    assert.equal(directRow[18], 'HOLD');
    assert.equal(directRow[19], 'Loop limit exceeded');
    assert.equal(directRow[20], 'OP1');

    const activeExcelFallback = formatExportRowValues(
        {
            serial_number: 'SN-HOLD-EXCEL',
            model_number: 'MOD-1',
            pick_status: 'HOLD',
            hold_reason: null,
            scanned_by: 'OP2'
        },
        2,
        now,
        excelMetaMap
    );
    assert.equal(activeExcelFallback[19], 'Synced HOLD reason');

    assert.equal(
        formatHoldReasonExport(
            { serial_number: 'SN-RELEASED', pick_status: 'AVAILABLE', hold_reason: null },
            excelMetaMap
        ),
        'Previously held for test (Excel: Release)'
    );
    assert.equal(
        formatHoldReasonExport(
            { serial_number: 'SN-CLEAN', pick_status: 'AVAILABLE', hold_reason: null },
            excelMetaMap
        ),
        'N/A'
    );
});
