const jwt = require('jsonwebtoken');
const asyncHandler = require('./async');
const ErrorResponse = require('../utils/errorResponse');
const db = require('../models');
const { isSessionActive } = require('../utils/sessionManager');

const AUTH_CACHE_TTL_MS = 15000;
const MAX_AUTH_CACHE_ENTRIES = 1000;
const userCache = new Map();
const sessionCache = new Map();

const origUserFindByPk = db.user.findByPk;

function setBoundedCache(map, key, value, ttlMs = AUTH_CACHE_TTL_MS) {
    if (map.size >= MAX_AUTH_CACHE_ENTRIES) {
        const oldestKey = map.keys().next().value;
        if (oldestKey !== undefined) map.delete(oldestKey);
    }
    map.set(key, { value, expiresAt: Date.now() + ttlMs });
}

function getCachedValue(map, key) {
    const entry = map.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= Date.now()) {
        map.delete(key);
        return undefined;
    }
    return entry.value;
}

function clearAuthCache() {
    userCache.clear();
    sessionCache.clear();
}

function evictAuthSession(sid) {
    if (sid) sessionCache.delete(String(sid));
}

function evictAuthUser(userId) {
    if (userId != null) userCache.delete(String(userId));
}

function isUsingNativeUserLookup() {
    return db.user.findByPk === origUserFindByPk;
}

function verifyJwtToken(token, options = {}) {
    return new Promise((resolve, reject) => {
        jwt.verify(token, process.env.JWT_SECRET, options, (err, decoded) => {
            if (err) {
                reject(err);
            } else {
                resolve(decoded);
            }
        });
    });
}

function normalizeRequestPath(req) {
    const raw = (req.originalUrl || req.url || '').split('?')[0].replace(/\/+/g, '/').replace(/\/+$/, '').toLowerCase();
    return raw || '/';
}

function extractRequestToken(req) {
    if (typeof req.headers?.authorization === 'string') {
        const match = req.headers.authorization.trim().match(/^Bearer\s+(.+)$/i);
        if (match && match[1]) {
            const bearer = match[1].trim();
            if (bearer && bearer !== 'null' && bearer !== 'undefined') {
                return bearer;
            }
        }
    }
    if (req.cookies && req.cookies.id_token) {
        const cookieToken = String(req.cookies.id_token).trim();
        if (cookieToken && cookieToken !== 'null' && cookieToken !== 'undefined') {
            return cookieToken;
        }
    }
    if (req.query?.id_token) {
        const queryToken = String(req.query.id_token).trim();
        if (queryToken && queryToken !== 'null' && queryToken !== 'undefined') {
            return queryToken;
        }
    }
    return null;
}

//Protect routes
exports.authMiddleware = asyncHandler(async (req, res, next) => {
    // Normalize request path without query parameters or trailing slashes to prevent auth bypass
    const rawPath = normalizeRequestPath(req);

    if (rawPath === '/api/auth/authenticate') {
        return next();
    }

    // Signed Excel download links for large email reports verify HMAC token in controller
    if (rawPath.startsWith('/api/email-scheduler/download/')) {
        return next();
    }

    const token = extractRequestToken(req);

    // Allow logout to revoke any valid/expired session and always clear the HttpOnly cookie
    if (rawPath === '/api/auth/logout') {
        if (token) {
            try {
                const decodedLogout = await verifyJwtToken(token, { ignoreExpiration: true });
                if (decodedLogout?.id || decodedLogout?.sid) {
                    evictAuthSession(decodedLogout.sid);
                    evictAuthUser(decodedLogout.id);
                    req.user = {
                        id: decodedLogout.id || null,
                        sid: decodedLogout.sid || null,
                    };
                }
            } catch (_) {
                // Ignore invalid/malformed tokens on logout and still proceed to clear cookie
            }
        }
        return next();
    }

    if (!token) {
        return next(new ErrorResponse(`Invalid Session`, 401));
    }

    let decoded;
    try {
        decoded = await verifyJwtToken(token);
    } catch (err) {
        if (err && err.name === 'TokenExpiredError') {
            return next(new ErrorResponse(`Session Is Expired`, 401));
        }
        return next(new ErrorResponse(`Invalid Session`, 401));
    }

    if (!decoded?.id) {
        return next(new ErrorResponse(`Session Is Terminated`, 401));
    }

    const useCache = isUsingNativeUserLookup();
    const userCacheKey = String(decoded.id);
    let dbUser = useCache ? getCachedValue(userCache, userCacheKey) : undefined;
    if (dbUser === undefined) {
        dbUser = await db.user.findByPk(decoded.id, {
            attributes: ['id', 'role', 'access_type', 'user_id', 'first_name', 'last_name', 'is_active', 'token_version']
        });
        if (useCache && dbUser) {
            setBoundedCache(userCache, userCacheKey, dbUser);
        }
    }
    if (!dbUser) {
        return next(new ErrorResponse(`Session Is Terminated`, 401));
    }
    if (dbUser.is_active === false) {
        return next(new ErrorResponse(`Account is deactivated. Please contact an administrator.`, 401));
    }

    // Global revocation check (backward-compatible with pre-deployment tokens while honoring token_version bumps)
    const dbTokenVersion = Number(dbUser.token_version ?? 1);
    if (decoded.token_version !== undefined && decoded.token_version !== null) {
        if (Number(decoded.token_version) !== dbTokenVersion) {
            return next(new ErrorResponse(`Session Terminated: Password changed by administrator`, 401));
        }
    } else if (dbTokenVersion > 1) {
        return next(new ErrorResponse(`Session Terminated: Please sign in again`, 401));
    }

    // Per-device session check when token carries `sid`; legacy pre-ea3e55e2 tokens stay active until logout/expiry
    if (decoded.sid) {
        const sidKey = String(decoded.sid);
        let sessionStatus = useCache ? getCachedValue(sessionCache, sidKey) : undefined;
        if (sessionStatus === undefined) {
            sessionStatus = await isSessionActive(decoded.sid);
            if (useCache && sessionStatus?.valid) {
                setBoundedCache(sessionCache, sidKey, sessionStatus);
            }
        }
        if (!sessionStatus.valid) {
            if (useCache) evictAuthSession(sidKey);
            return next(new ErrorResponse(sessionStatus.reason, 401));
        }
    }

    req.user = {
        ...decoded,
        sid: decoded.sid || null,
        user_id: dbUser.user_id,
        first_name: dbUser.first_name,
        last_name: dbUser.last_name,
        role: dbUser.role,
        access_type: dbUser.role === 'ADMIN' ? 'BOTH' : (dbUser.access_type || 'BOTH')
    };
    return next();
});

exports.authorize = (...roles) => {
    return (req, res, next) => {
        if (!req.user) {
            return next(new ErrorResponse(`Authentication required`, 401));
        }
        if (!roles.includes(req.user.role)) {
            return next(new ErrorResponse(`User role ${req.user.role} is not authorized to access this route`, 403));
        }
        next();
    }
}

exports.requireAccess = (operation) => {
    return (req, res, next) => {
        if (!req.user) {
            return next(new ErrorResponse(`Authentication required`, 401));
        }
        if (req.user.role === 'ADMIN') {
            return next();
        }
        const access = req.user.access_type || 'BOTH';
        const allowed =
            access === 'BOTH' ||
            (operation === 'PUT' && access === 'PUT_ONLY') ||
            (operation === 'PICK' && access === 'PICK_ONLY');

        if (!allowed) {
            return next(new ErrorResponse(`Access denied: ${operation} permission required.`, 403));
        }
        next();
    };
};

exports.requireAnyAccess = (...operations) => {
    return (req, res, next) => {
        if (!req.user) {
            return next(new ErrorResponse(`Authentication required`, 401));
        }
        if (req.user.role === 'ADMIN') {
            return next();
        }
        const access = req.user.access_type || 'BOTH';
        const allowed =
            access === 'BOTH' ||
            operations.some((op) => (op === 'PUT' && access === 'PUT_ONLY') || (op === 'PICK' && access === 'PICK_ONLY'));

        if (!allowed) {
            return next(new ErrorResponse(`Access denied: ${operations.join(' or ')} permission required.`, 403));
        }
        next();
    };
};

exports.clearAuthCache = clearAuthCache;
exports.evictAuthSession = evictAuthSession;
exports.evictAuthUser = evictAuthUser;

exports._internals = {
    normalizeRequestPath,
    extractRequestToken,
    verifyJwtToken,
    AUTH_CACHE_TTL_MS,
    getUserCacheSize: () => userCache.size,
    getSessionCacheSize: () => sessionCache.size,
};