const test = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'unit-test-jwt-secret-12345';
process.env.JWT_EXPIRE = '1h';

const db = require('../models');
const authMiddlewareModule = require('../middleware/auth');
const authController = require('../controllers/auth');
const userController = require('../controllers/user');
const logRouter = require('../routes/log');
const putRouter = require('../routes/put');
const pickRouter = require('../routes/pick');

function createMockRes() {
    const res = {
        statusCode: 200,
        body: undefined,
        cookies: {},
        clearedCookies: [],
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
        cookie(name, val, opts) {
            this.cookies[name] = { val, opts };
            return this;
        },
        clearCookie(name, opts) {
            this.clearedCookies.push({ name, opts });
            return this;
        },
    };
    return res;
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

test.after(async () => {
    await db.sequelize.close().catch(() => {});
});

test('authMiddleware path normalization and bearer token extraction', () => {
    const { normalizeRequestPath, extractRequestToken } = authMiddlewareModule._internals;

    assert.equal(normalizeRequestPath({ originalUrl: '/api/auth/authenticate/' }), '/api/auth/authenticate');
    assert.equal(normalizeRequestPath({ originalUrl: '/API/Auth/Authenticate?x=1' }), '/api/auth/authenticate');
    assert.equal(normalizeRequestPath({ originalUrl: '/api/put/create/ABC/api/auth/authenticate' }), '/api/put/create/abc/api/auth/authenticate');

    assert.equal(extractRequestToken({ headers: { authorization: 'Bearer abc.def.ghi' } }), 'abc.def.ghi');
    assert.equal(extractRequestToken({ headers: { authorization: 'bearer   tok123  ' } }), 'tok123');
    assert.equal(extractRequestToken({ headers: { authorization: 'BearerNoSpace' } }), null);
    assert.equal(extractRequestToken({ headers: { authorization: 'Bearer null' } }), null);
    assert.equal(extractRequestToken({ headers: {}, cookies: { id_token: 'cookie-jwt' } }), 'cookie-jwt');
    assert.equal(extractRequestToken({ headers: {}, query: { id_token: 'query-jwt' } }), 'query-jwt');
});

test('authMiddleware preserves active legacy production tokens while blocking suffix injection and bumped token_version', async () => {
    const { authMiddleware } = authMiddlewareModule;

    // 1. Open endpoint with trailing slash passes
    const errOpen = await runMiddleware(
        authMiddleware,
        { originalUrl: '/api/auth/authenticate/', headers: {} },
        createMockRes()
    );
    assert.equal(errOpen, null);

    // 2. Suffix injection does NOT bypass auth
    const errSuffix = await runMiddleware(
        authMiddleware,
        { originalUrl: '/api/put/create/test/api/auth/authenticate', headers: {} },
        createMockRes()
    );
    assert.equal(errSuffix?.statusCode, 401);

    const origFindByPk = db.user.findByPk;
    let currentDbTokenVersion = 1;
    db.user.findByPk = async () => ({
        id: 1,
        role: 'USER',
        access_type: 'BOTH',
        user_id: 'op1',
        first_name: 'Op',
        last_name: 'One',
        is_active: true,
        token_version: currentDbTokenVersion,
    });
    try {
        // 3. Pre-ea3e55e2 active token without `sid` (token_version = 1) stays logged in on deploy
        const legacyToken = jwt.sign({ id: 1, token_version: 1 }, process.env.JWT_SECRET, { expiresIn: '1h' });
        const legacyReq = { originalUrl: '/api/hu/list', headers: { authorization: `Bearer ${legacyToken}` } };
        const errLegacy = await runMiddleware(authMiddleware, legacyReq, createMockRes());
        assert.equal(errLegacy, null);
        assert.equal(legacyReq.user?.user_id, 'op1');
        assert.equal(legacyReq.user?.sid, null);

        // 4. Legacy token without token_version stays active while DB token_version === 1, and rejects once bumped
        const ultraLegacyToken = jwt.sign({ id: 1 }, process.env.JWT_SECRET, { expiresIn: '1h' });
        const errUltra1 = await runMiddleware(
            authMiddleware,
            { originalUrl: '/api/hu/list', headers: { authorization: `Bearer ${ultraLegacyToken}` } },
            createMockRes()
        );
        assert.equal(errUltra1, null);

        currentDbTokenVersion = 2;
        const errLegacyRevoked = await runMiddleware(
            authMiddleware,
            { originalUrl: '/api/hu/list', headers: { authorization: `Bearer ${legacyToken}` } },
            createMockRes()
        );
        assert.equal(errLegacyRevoked?.statusCode, 401);

        const errUltraRevoked = await runMiddleware(
            authMiddleware,
            { originalUrl: '/api/hu/list', headers: { authorization: `Bearer ${ultraLegacyToken}` } },
            createMockRes()
        );
        assert.equal(errUltraRevoked?.statusCode, 401);
    } finally {
        db.user.findByPk = origFindByPk;
    }
});

test('authMiddleware allows /api/auth/logout with expired, legacy, or missing token and revokes appropriately', async () => {
    const { authMiddleware } = authMiddlewareModule;
    const origUpdate = db.user_session.update;
    const origSync = db.user_session.sync;
    const origQuery = db.sequelize.query;
    const origIncrement = db.user.increment;
    const revokedSids = [];
    const incrementedUsers = [];

    db.user_session.sync = async () => {};
    db.sequelize.query = async () => [];
    db.user_session.update = async (values, opts) => {
        revokedSids.push({ values, where: opts.where });
        return [1];
    };
    db.user.increment = async (field, opts) => {
        incrementedUsers.push({ field, where: opts.where });
        return [1];
    };

    try {
        // Case A: expired sid token still revokes sid and clears cookie
        const expiredToken = jwt.sign(
            { id: 7, sid: 'expired-sid-123', token_version: 1 },
            process.env.JWT_SECRET,
            { expiresIn: -10 }
        );
        const reqA = {
            originalUrl: '/api/auth/logout',
            headers: { authorization: `Bearer ${expiredToken}` },
        };
        const resA = createMockRes();
        const mwErrA = await runMiddleware(authMiddleware, reqA, resA);
        assert.equal(mwErrA, null);
        assert.equal(reqA.user?.sid, 'expired-sid-123');

        await authController.logout(reqA, resA, () => {});
        assert.equal(resA.body?.success, true);
        assert.equal(resA.clearedCookies.length, 1);
        assert.equal(resA.clearedCookies[0].name, 'id_token');
        assert.equal(revokedSids.length, 1);
        assert.equal(revokedSids[0].where.sid, 'expired-sid-123');
        assert.equal(incrementedUsers.length, 0);

        // Case B: legacy token without sid falls back to incrementing token_version on logout
        const legacyToken = jwt.sign({ id: 9, token_version: 1 }, process.env.JWT_SECRET, { expiresIn: '1h' });
        const reqB = {
            originalUrl: '/api/auth/logout',
            headers: { authorization: `Bearer ${legacyToken}` },
        };
        const resB = createMockRes();
        const mwErrB = await runMiddleware(authMiddleware, reqB, resB);
        assert.equal(mwErrB, null);
        assert.equal(reqB.user?.id, 9);
        assert.equal(reqB.user?.sid, null);

        await authController.logout(reqB, resB, () => {});
        assert.equal(resB.body?.success, true);
        assert.equal(resB.clearedCookies.length, 1);
        assert.equal(incrementedUsers.length, 1);
        assert.equal(incrementedUsers[0].where.id, 9);

        // Case C: missing/invalid token on logout still clears cookie and returns 200
        const reqC = { originalUrl: '/api/auth/logout', headers: {} };
        const resC = createMockRes();
        const mwErrC = await runMiddleware(authMiddleware, reqC, resC);
        assert.equal(mwErrC, null);
        await authController.logout(reqC, resC, () => {});
        assert.equal(resC.body?.success, true);
        assert.equal(resC.clearedCookies.length, 1);
    } finally {
        db.user_session.update = origUpdate;
        db.user_session.sync = origSync;
        db.sequelize.query = origQuery;
        db.user.increment = origIncrement;
    }
});

test('authenticate returns unified 401 for missing user and wrong password, and 403 only for deactivated valid password', async () => {
    const origFindOne = db.user.findOne;
    const validHash = await bcrypt.hash('Secret123', 10);

    try {
        // Missing user -> 401 unified message
        db.user.findOne = async () => null;
        const resMissing = createMockRes();
        await authController.authenticate({ body: { user_id: 'unknown', password: 'any' } }, resMissing, () => {});
        assert.equal(resMissing.statusCode, 401);
        assert.equal(resMissing.body, 'Invalid User ID or password.');

        // Existing user + wrong password -> identical 401 message
        db.user.findOne = async () => ({
            id: 2,
            user_id: 'op1',
            password: validHash,
            is_active: true,
        });
        const resWrongPwd = createMockRes();
        await authController.authenticate({ body: { user_id: 'op1', password: 'WrongPassword1' } }, resWrongPwd, () => {});
        assert.equal(resWrongPwd.statusCode, 401);
        assert.equal(resWrongPwd.body, 'Invalid User ID or password.');

        // Deactivated user + valid password -> 403 deactivated notice
        db.user.findOne = async () => ({
            id: 2,
            user_id: 'op1',
            password: validHash,
            is_active: false,
        });
        const resInactive = createMockRes();
        await authController.authenticate({ body: { user_id: 'op1', password: 'Secret123' } }, resInactive, () => {});
        assert.equal(resInactive.statusCode, 403);
    } finally {
        db.user.findOne = origFindOne;
    }
});

test('user controller excludes password hashes, blocks mass assignment, and parses string booleans', async () => {
    const { parseBooleanInput, sanitizeUser } = userController._internals;
    assert.equal(parseBooleanInput('false', true), false);
    assert.equal(parseBooleanInput('true', false), true);
    assert.equal(parseBooleanInput(false, true), false);
    assert.equal(parseBooleanInput(undefined, true), true);

    const sanitized = sanitizeUser({
        get() {
            return { id: 1, user_id: 'admin', password: '$2a$10$secrethash', role: 'ADMIN' };
        },
    });
    assert.equal('password' in sanitized, false);

    // getUser passes attributes exclude password and strips password
    const origFindByPk = db.user.findByPk;
    let capturedOpts = null;
    try {
        db.user.findByPk = async (_id, opts) => {
            capturedOpts = opts;
            return {
                get() {
                    return { id: 5, user_id: 'op5', role: 'USER', password: '$2a$10$shouldnotleak' };
                },
            };
        };
        const resGet = createMockRes();
        await userController.getUser({ params: { id: 5 } }, resGet, () => {});
        assert.equal(resGet.statusCode, 200);
        assert.deepEqual(capturedOpts?.attributes?.exclude, ['password']);
        assert.equal('password' in resGet.body, false);

        // updateUser ignores token_version/created_by in body, respects "false" string, and strips password
        let updatedPayload = null;
        const origSessionUpdate = db.user_session.update;
        const origSync = db.user_session.sync;
        const origQuery = db.sequelize.query;
        db.user_session.sync = async () => {};
        db.sequelize.query = async () => [];
        db.user_session.update = async () => [1];

        db.user.findByPk = async () => ({
            id: 5,
            first_name: 'Old',
            last_name: 'Name',
            user_id: 'op5',
            email: null,
            role: 'USER',
            access_type: 'BOTH',
            is_active: true,
            token_version: 4,
            password: '$2a$10$hashedvalue',
            async update(data) {
                updatedPayload = data;
                Object.assign(this, data);
                return this;
            },
            get() {
                return {
                    id: this.id,
                    first_name: this.first_name,
                    last_name: this.last_name,
                    user_id: this.user_id,
                    role: this.role,
                    access_type: this.access_type,
                    is_active: this.is_active,
                    password: this.password,
                };
            },
        });

        const resUpdate = createMockRes();
        await userController.updateUser(
            {
                params: { id: 5 },
                user: { id: 1 },
                body: {
                    first_name: 'New',
                    is_active: 'false',
                    token_version: 999,
                    created_by: 'ATTACKER',
                    password: 'plain_override',
                },
            },
            resUpdate,
            () => {}
        );
        db.user_session.update = origSessionUpdate;
        db.user_session.sync = origSync;
        db.sequelize.query = origQuery;

        assert.equal(resUpdate.statusCode, 200);
        assert.equal(updatedPayload.is_active, false);
        assert.equal('token_version' in updatedPayload, false);
        assert.equal('created_by' in updatedPayload, false);
        assert.equal('password' in updatedPayload, false);
        assert.equal('password' in resUpdate.body, false);
    } finally {
        db.user.findByPk = origFindByPk;
    }
});

test('log mutations require ADMIN and get-undownloaded routes enforce PUT/PICK access', async () => {
    // Log mutation routes must reject USER role
    for (const [method, path] of [
        ['post', '/create'],
        ['put', '/update/:id'],
        ['delete', '/delete/:id'],
    ]) {
        const stack = getRouteStack(logRouter, method, path);
        assert.ok(stack && stack.length >= 2, `Missing middleware on log ${method} ${path}`);
        const errUser = await runMiddleware(stack[0], { user: { id: 2, role: 'USER' } }, createMockRes());
        assert.equal(errUser?.statusCode, 403);
        const errAdmin = await runMiddleware(stack[0], { user: { id: 1, role: 'ADMIN' } }, createMockRes());
        assert.equal(errAdmin, null);
    }

    // PUT get-undownloaded must block PICK_ONLY / VIEW_ONLY and allow PUT_ONLY / ADMIN
    for (const path of ['/get-undownloaded', '/get-undownoaded']) {
        const stack = getRouteStack(putRouter, 'post', path);
        assert.ok(stack && stack.length >= 2, `Missing middleware on put ${path}`);
        const errView = await runMiddleware(stack[0], { user: { role: 'USER', access_type: 'VIEW_ONLY' } }, createMockRes());
        assert.equal(errView?.statusCode, 403);
        const errPick = await runMiddleware(stack[0], { user: { role: 'USER', access_type: 'PICK_ONLY' } }, createMockRes());
        assert.equal(errPick?.statusCode, 403);
        const okPut = await runMiddleware(stack[0], { user: { role: 'USER', access_type: 'PUT_ONLY' } }, createMockRes());
        assert.equal(okPut, null);
    }

    // PICK get-undownloaded must block PUT_ONLY / VIEW_ONLY and allow PICK_ONLY / ADMIN
    for (const path of ['/get-undownloaded', '/get-undownoaded']) {
        const stack = getRouteStack(pickRouter, 'post', path);
        assert.ok(stack && stack.length >= 2, `Missing middleware on pick ${path}`);
        const errView = await runMiddleware(stack[0], { user: { role: 'USER', access_type: 'VIEW_ONLY' } }, createMockRes());
        assert.equal(errView?.statusCode, 403);
        const errPut = await runMiddleware(stack[0], { user: { role: 'USER', access_type: 'PUT_ONLY' } }, createMockRes());
        assert.equal(errPut?.statusCode, 403);
        const okPick = await runMiddleware(stack[0], { user: { role: 'USER', access_type: 'PICK_ONLY' } }, createMockRes());
        assert.equal(okPick, null);
    }
});

test('authenticate and sessionManager never persist Invalid Date even with extreme/invalid JWT_EXPIRE', async () => {
    const { resolveValidExpiryDate } = require('../utils/sessionManager');
    const badFallback = resolveValidExpiryDate(new Date('Invalid'), 30);
    assert.ok(badFallback instanceof Date && !Number.isNaN(badFallback.getTime()));
    const overflowFallback = resolveValidExpiryDate(1e20, 30);
    assert.ok(overflowFallback instanceof Date && !Number.isNaN(overflowFallback.getTime()));

    const origFindOne = db.user.findOne;
    const origSync = db.user_session.sync;
    const origQuery = db.sequelize.query;
    const origCreate = db.user_session.create;
    const origDestroy = db.user_session.destroy;
    const origJwtExpire = process.env.JWT_EXPIRE;
    const origCookieExpire = process.env.JWT_COOKIE_EXPIRE;

    let capturedSession = null;
    const validHash = await bcrypt.hash('Secret123', 4);
    process.env.JWT_EXPIRE = '999999999d';
    process.env.JWT_COOKIE_EXPIRE = 'NaN';

    try {
        db.user.findOne = async () => ({
            id: 7,
            user_id: 'op7',
            first_name: 'Test',
            last_name: 'User',
            role: 'USER',
            access_type: 'BOTH',
            is_active: true,
            token_version: 1,
            password: validHash,
            get() {
                return {
                    id: this.id,
                    user_id: this.user_id,
                    first_name: this.first_name,
                    last_name: this.last_name,
                    role: this.role,
                    access_type: this.access_type,
                    is_active: this.is_active,
                    token_version: this.token_version,
                    password: this.password,
                };
            },
        });
        db.user_session.sync = async () => {};
        db.sequelize.query = async () => [];
        db.user_session.destroy = async () => 0;
        db.user_session.create = async (payload) => {
            capturedSession = payload;
            return { id: 1, ...payload };
        };

        const res = createMockRes();
        await authController.authenticate({ body: { user_id: 'op7', password: 'Secret123' }, headers: {} }, res, () => {});
        assert.equal(res.statusCode, 200);
        assert.equal(res.body.success, true);
        assert.ok(capturedSession.expires_at instanceof Date);
        assert.equal(Number.isNaN(capturedSession.expires_at.getTime()), false);
    } finally {
        db.user.findOne = origFindOne;
        db.user_session.sync = origSync;
        db.sequelize.query = origQuery;
        db.user_session.create = origCreate;
        db.user_session.destroy = origDestroy;
        if (origJwtExpire === undefined) delete process.env.JWT_EXPIRE;
        else process.env.JWT_EXPIRE = origJwtExpire;
        if (origCookieExpire === undefined) delete process.env.JWT_COOKIE_EXPIRE;
        else process.env.JWT_COOKIE_EXPIRE = origCookieExpire;
    }
});

test('parseDayBoundaryDate rejects Invalid date strings cleanly without producing Invalid Date', () => {
    const { parseDayBoundaryDate } = require('../utils/dateFilter');
    assert.equal(parseDayBoundaryDate('Invalid date', false), null);
    assert.equal(parseDayBoundaryDate('not-a-date', true), null);
    assert.equal(parseDayBoundaryDate('', false), null);
    const valid = parseDayBoundaryDate('2026-12-26T04:00:00.000Z', false);
    assert.ok(valid instanceof Date && !Number.isNaN(valid.getTime()));
    assert.equal(valid.getHours(), 0);
});
