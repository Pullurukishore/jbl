const asyncHandler = require('express-async-handler');
const crypto = require('crypto');
const db = require('../models');
const { Op } = require('sequelize');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { createUserSession, revokeSessionBySid, resolveValidExpiryDate } = require('../utils/sessionManager');

const DUMMY_BCRYPT_HASH = '$2b$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy';

exports.authenticate = asyncHandler(async (req, res) => {
    const rawUserId = req.body?.user_id;
    const password = req.body?.password;
    const user_id = typeof rawUserId === 'string' ? rawUserId.trim() : '';

    // Validate the request
    if (!user_id || typeof password !== 'string' || !password) {
        return res.status(400).json('User ID and password are required');
    }

    // Find the user by user_id
    const user = await db.user.findOne({ where: { user_id } });

    // Constant-time password comparison (prevents timing-based user enumeration & event-loop stall)
    const targetHash = user?.password || DUMMY_BCRYPT_HASH;
    const isPasswordValid = await bcrypt.compare(password, targetHash);

    // Return identical error for missing user and wrong password to prevent user enumeration
    if (!user || !isPasswordValid) {
        return res.status(401).json('Invalid User ID or password.');
    }

    // Check if the user account is active (checked only after password succeeds)
    if (user.is_active === false) {
        return res.status(403).json('Account is deactivated. Please contact an administrator.');
    }

    // Sign a JWT token with per-login sid (device logout isolation) and token_version (global password-reset revocation)
    const userData = user.get();
    delete userData.password;
    userData.token_version = user.token_version ?? 1;

    const rawCookieDays = parseInt(process.env.JWT_COOKIE_EXPIRE, 10);
    const cookieExpireDays = Number.isFinite(rawCookieDays) && rawCookieDays > 0 && rawCookieDays <= 3650
        ? rawCookieDays
        : 30;
    const rawJwtExpire = typeof process.env.JWT_EXPIRE === 'string' ? process.env.JWT_EXPIRE.trim() : '';
    const jwtExpireOption = rawJwtExpire || '30d';

    const sid = crypto.randomUUID();
    let id_token;
    try {
        id_token = jwt.sign({ ...userData, sid }, process.env.JWT_SECRET, {
            expiresIn: jwtExpireOption,
        });
    } catch {
        id_token = jwt.sign({ ...userData, sid }, process.env.JWT_SECRET, {
            expiresIn: `${cookieExpireDays}d`,
        });
    }

    const decodedToken = jwt.decode(id_token);
    const expiresAt = resolveValidExpiryDate(
        decodedToken?.exp ? Number(decodedToken.exp) * 1000 : null,
        cookieExpireDays
    );

    await createUserSession({ sid, userId: user.id, expiresAt, req });

    // Set secure HttpOnly cookie (auto-detect HTTPS / reverse proxy so plain HTTP LAN doesn't reject cookie)
    const isHttps = Boolean(req.secure || req.headers['x-forwarded-proto'] === 'https' || process.env.COOKIE_SECURE === 'true');
    res.cookie('id_token', id_token, {
        httpOnly: true,
        secure: isHttps,
        sameSite: 'lax',
        maxAge: cookieExpireDays * 24 * 60 * 60 * 1000,
        path: '/'
    });

    res.json({ success: true, data: { ...userData, id_token } });
});

// POST /api/auth/logout - Revoke only the current login session (or fallback to token_version for legacy tokens)
exports.logout = asyncHandler(async (req, res) => {
    if (req.user?.sid) {
        await revokeSessionBySid(req.user.sid, 'USER_LOGOUT').catch(() => {});
    } else if (req.user?.id) {
        await db.user.increment('token_version', { by: 1, where: { id: req.user.id } }).catch(() => {});
    }
    const isHttps = Boolean(req.secure || req.headers['x-forwarded-proto'] === 'https' || process.env.COOKIE_SECURE === 'true');
    res.clearCookie('id_token', {
        httpOnly: true,
        secure: isHttps,
        sameSite: 'lax',
        path: '/',
    });
    res.json({ success: true, message: 'Logged out successfully.' });
});

// GET /api/auth/me - Verify current session
exports.getMe = asyncHandler(async (req, res) => {
    if (!req.user?.id) {
        return res.status(401).json({ success: false, error: 'Not authenticated.' });
    }
    const user = await db.user.findByPk(req.user.id, {
        attributes: { exclude: ['password'] }
    });
    if (!user) {
        return res.status(404).json({ success: false, error: 'User not found.' });
    }
    if (user.is_active === false) {
        return res.status(401).json({ success: false, error: 'Account is deactivated. Please contact an administrator.' });
    }
    res.json({ success: true, data: user });
});