const jwt = require('jsonwebtoken');
const asyncHandler = require('./async');
const ErrorResponse = require('../utils/errorResponse');
const db = require('../models');
const { isSessionActive } = require('../utils/sessionManager');

function verifyJwtToken(token) {
    return new Promise((resolve, reject) => {
        jwt.verify(token, process.env.JWT_SECRET, (err, decoded) => {
            if (err) {
                reject(err);
            } else {
                resolve(decoded);
            }
        });
    });
}

function extractRequestToken(req) {
    if (req.headers.authorization && req.headers.authorization.startsWith('Bearer')) {
        const bearer = req.headers.authorization.slice(6).trim();
        if (bearer && bearer !== 'null' && bearer !== 'undefined') {
            return bearer;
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
    // Normalize request path without query parameters to prevent auth bypass via query injection
    const rawPath = (req.originalUrl || req.url || '').split('?')[0].replace(/\/+/g, '/').toLowerCase();
    const openEndpoints = ['/api/auth/authenticate'];

    if (openEndpoints.some(endpoint => rawPath === endpoint || rawPath.endsWith(endpoint))) {
        return next();
    }

    const token = extractRequestToken(req);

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

    const dbUser = await db.user.findByPk(decoded.id, {
        attributes: ['id', 'role', 'access_type', 'user_id', 'first_name', 'last_name', 'is_active', 'token_version']
    });
    if (!dbUser) {
        return next(new ErrorResponse(`Session Is Terminated`, 401));
    }
    if (dbUser.is_active === false) {
        return next(new ErrorResponse(`Account is deactivated. Please contact an administrator.`, 401));
    }

    // Global revocation check: normalize null DB token_version to 1 to avoid false mismatches
    if (decoded.token_version !== undefined && decoded.token_version !== null) {
        const dbTokenVersion = dbUser.token_version ?? 1;
        if (Number(decoded.token_version) !== Number(dbTokenVersion)) {
            return next(new ErrorResponse(`Session Terminated: Password changed by administrator`, 401));
        }
    }

    // Per-device session check: ensures logging out on one system only revokes that system's session
    if (decoded.sid) {
        const sessionStatus = await isSessionActive(decoded.sid);
        if (!sessionStatus.valid) {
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