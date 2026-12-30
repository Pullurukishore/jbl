const test = require('node:test');
const assert = require('node:assert/strict');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'unit-test-auth-cache-secret';

const db = require('../models');
const authMw = require('../middleware/auth');
const holdExcelSync = require('../utils/holdExcelSync');

test('auth cache helpers clear and expose cache size safely', () => {
    authMw.clearAuthCache();
    assert.equal(authMw._internals.AUTH_CACHE_TTL_MS, 15000);
    assert.equal(authMw._internals.getUserCacheSize(), 0);
    assert.equal(authMw._internals.getSessionCacheSize(), 0);
    authMw.evictAuthSession('nonexistent');
    authMw.evictAuthUser(999);
});

test('applyPutUpdatesBulk executes parameterized bulk UPDATE grouped by HOLD, AVAILABLE, and metadata-only', async () => {
    const origDialect = db.sequelize.getDialect;
    const origQuery = db.sequelize.query;
    const executed = [];

    db.sequelize.getDialect = () => 'postgres';
    db.sequelize.query = async (sql, opts) => {
        executed.push({ sql, opts });
        return [];
    };

    try {
        const now = new Date('2026-12-31T00:00:00.000Z');
        const updates = [
            {
                id: 1,
                payload: {
                    pick_status: 'HOLD',
                    hold_reason: 'Defect A',
                    hold_source: 'EXCEL',
                    hold_excel_status: 'On Hold',
                    hold_type: 'QA',
                    hold_file_name: 'hold.xlsx',
                    hold_updated_at: now,
                },
            },
            {
                id: 2,
                payload: {
                    pick_status: 'HOLD',
                    hold_reason: 'Defect B',
                    hold_source: 'EXCEL+MES',
                    hold_excel_status: 'On Hold',
                    hold_type: 'ENG',
                    hold_file_name: 'hold.xlsx',
                    hold_updated_at: now,
                },
            },
            {
                id: 3,
                payload: {
                    pick_status: 'AVAILABLE',
                    hold_reason: null,
                    hold_source: null,
                    hold_excel_status: 'Off Hold',
                    hold_type: null,
                    hold_file_name: 'hold.xlsx',
                    hold_updated_at: now,
                },
            },
            {
                id: 4,
                payload: {
                    hold_excel_status: 'Off Hold',
                    hold_file_name: 'hold.xlsx',
                    hold_updated_at: now,
                },
            },
        ];

        const fakeTx = { id: 'tx-1' };
        await holdExcelSync._internals.applyPutUpdatesBulk(updates, fakeTx);

        assert.equal(executed.length, 3); // 1 HOLD batch + 1 AVAILABLE batch + 1 meta-only batch

        const holdQuery = executed[0];
        assert.match(holdQuery.sql, /SET pick_status = 'HOLD'/);
        assert.match(holdQuery.sql, /FROM \(VALUES \(:id_0/);
        assert.equal(holdQuery.opts.replacements.id_0, 1);
        assert.equal(holdQuery.opts.replacements.reason_0, 'Defect A');
        assert.equal(holdQuery.opts.replacements.id_1, 2);
        assert.equal(holdQuery.opts.replacements.source_1, 'EXCEL+MES');
        assert.equal(holdQuery.opts.transaction, fakeTx);

        const availQuery = executed[1];
        assert.match(availQuery.sql, /SET pick_status = 'AVAILABLE'/);
        assert.equal(availQuery.opts.replacements.id_0, 3);
        assert.equal(availQuery.opts.replacements.reason_0, null);
        assert.equal(availQuery.opts.transaction, fakeTx);

        const metaQuery = executed[2];
        assert.doesNotMatch(metaQuery.sql, /pick_status\s*=/);
        assert.match(metaQuery.sql, /hold_excel_status = v\.hold_excel_status/);
        assert.equal(metaQuery.opts.replacements.id_0, 4);
        assert.equal(metaQuery.opts.transaction, fakeTx);
    } finally {
        db.sequelize.getDialect = origDialect;
        db.sequelize.query = origQuery;
    }
});
