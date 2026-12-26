'use strict';

const { Op } = require('sequelize');
const db = require('../models');

let ensureSchemaPromise = null;
let lastCleanupAt = 0;
const CLEANUP_INTERVAL_MS = 15 * 60 * 1000;

/**
 * Validates/normalizes a session expiry value into a finite Date, falling back
 * to `fallbackDays` from now so Sequelize never sends `"Invalid date"` to Postgres.
 */
function resolveValidExpiryDate(candidate, fallbackDays = 30) {
    const numDays = Number(fallbackDays);
    const safeDays = Number.isFinite(numDays) && numDays > 0 && numDays <= 3650 ? numDays : 30;
    const fallback = new Date(Date.now() + safeDays * 24 * 60 * 60 * 1000);

    if (candidate instanceof Date) {
        if (Number.isNaN(candidate.getTime())) return fallback;
        const yr = candidate.getUTCFullYear();
        return yr >= 1970 && yr <= 2100 ? candidate : fallback;
    }
    if (typeof candidate === 'number') {
        if (!Number.isFinite(candidate) || candidate <= 0) return fallback;
        const dt = new Date(candidate);
        if (Number.isNaN(dt.getTime())) return fallback;
        const yr = dt.getUTCFullYear();
        return yr >= 1970 && yr <= 2100 ? dt : fallback;
    }
    if (typeof candidate === 'string' && candidate.trim()) {
        const dt = new Date(candidate.trim());
        if (Number.isNaN(dt.getTime())) return fallback;
        const yr = dt.getUTCFullYear();
        return yr >= 1970 && yr <= 2100 ? dt : fallback;
    }
    return fallback;
}

/**
 * Ensures the `user_session` table and indexes exist before querying.
 */
async function ensureUserSessionSchema() {
    if (!db.user_session || !db.sequelize) return;
    if (!ensureSchemaPromise) {
        ensureSchemaPromise = (async () => {
            await db.user_session.sync();
            if (db.sequelize.getDialect() === 'postgres') {
                await db.sequelize.query('CREATE INDEX IF NOT EXISTS idx_user_session_sid ON "user_session" (sid);');
                await db.sequelize.query('CREATE INDEX IF NOT EXISTS idx_user_session_user_id ON "user_session" (user_id);');
                await db.sequelize.query('CREATE INDEX IF NOT EXISTS idx_user_session_expires_at ON "user_session" (expires_at);');
            }
        })().catch((err) => {
            ensureSchemaPromise = null;
            throw err;
        });
    }
    return ensureSchemaPromise;
}

/**
 * Periodically removes already-expired session rows so the table stays bounded.
 */
function cleanupExpiredSessionsInBackground() {
    if (!db.user_session) return;
    const now = Date.now();
    if (now - lastCleanupAt < CLEANUP_INTERVAL_MS) return;
    lastCleanupAt = now;

    db.user_session.destroy({
        where: {
            expires_at: { [Op.lte]: new Date(now) },
        },
    }).catch(() => {});
}

/**
 * Persists a newly issued per-device login session so logout only revokes that session.
 */
async function createUserSession({ sid, userId, expiresAt, req = null }) {
    if (!db.user_session || !sid || !userId) return null;
    await ensureUserSessionSchema();
    cleanupExpiredSessionsInBackground();

    const rawIp = req
        ? (req.ip ||
            (req.headers?.['x-forwarded-for']
                ? String(req.headers['x-forwarded-for']).split(',')[0].trim()
                : '') ||
            req.connection?.remoteAddress ||
            null)
        : null;
    const userAgent = req?.headers?.['user-agent']
        ? String(req.headers['user-agent']).slice(0, 255)
        : null;

    const safeExpiresAt = resolveValidExpiryDate(expiresAt);
    return db.user_session.create({
        sid: String(sid),
        user_id: userId,
        expires_at: safeExpiresAt,
        revoked_at: null,
        revoked_reason: null,
        user_agent: userAgent,
        ip_address: rawIp ? String(rawIp).slice(0, 64) : null,
    });
}

/**
 * Validates whether a token's `sid` is still active and unrevoked.
 */
async function isSessionActive(sid) {
    if (!db.user_session || !sid) {
        return { valid: false, reason: 'Invalid Session' };
    }
    await ensureUserSessionSchema();

    const session = await db.user_session.findOne({
        where: { sid: String(sid) },
        attributes: ['id', 'revoked_at', 'revoked_reason', 'expires_at'],
    });

    if (!session) {
        return { valid: false, reason: 'Session Is Terminated: Session not found' };
    }
    if (session.revoked_at) {
        if (session.revoked_reason === 'PASSWORD_CHANGED') {
            return { valid: false, reason: 'Session Terminated: Password changed by administrator' };
        }
        if (session.revoked_reason === 'ACCOUNT_DEACTIVATED') {
            return { valid: false, reason: 'Account is deactivated. Please contact an administrator.' };
        }
        return { valid: false, reason: 'Session Terminated: User logged out' };
    }
    if (session.expires_at) {
        const expMs = new Date(session.expires_at).getTime();
        if (Number.isFinite(expMs) && expMs <= Date.now()) {
            return { valid: false, reason: 'Session Is Expired' };
        }
    }
    return { valid: true };
}

/**
 * Revokes only the single login session identified by `sid`.
 */
async function revokeSessionBySid(sid, reason = 'USER_LOGOUT') {
    if (!db.user_session || !sid) return 0;
    await ensureUserSessionSchema();
    const [updated] = await db.user_session.update(
        {
            revoked_at: new Date(),
            revoked_reason: reason,
        },
        {
            where: {
                sid: String(sid),
                revoked_at: null,
            },
        }
    );
    return updated;
}

/**
 * Revokes all active sessions for a user (used on password reset or deactivation).
 */
async function revokeAllUserSessions(userId, reason = 'ADMIN_REVOCATION') {
    if (!db.user_session || !userId) return 0;
    await ensureUserSessionSchema();
    const [updated] = await db.user_session.update(
        {
            revoked_at: new Date(),
            revoked_reason: reason,
        },
        {
            where: {
                user_id: userId,
                revoked_at: null,
            },
        }
    );
    return updated;
}

module.exports = {
    resolveValidExpiryDate,
    ensureUserSessionSchema,
    createUserSession,
    isSessionActive,
    revokeSessionBySid,
    revokeAllUserSessions,
};
