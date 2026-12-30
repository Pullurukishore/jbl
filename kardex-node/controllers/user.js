const asyncHandler = require('express-async-handler');
const db = require('../models');
const bcrypt = require('bcryptjs');
const { Op, where } = require('sequelize');
const { safeOrder } = require('../utils/sqlSecurity');
const { revokeAllUserSessions } = require('../utils/sessionManager');


const VALID_ACCESS_TYPES = ['PUT_ONLY', 'PICK_ONLY', 'BOTH', 'VIEW_ONLY'];

function normalizeAccessType(role, accessType) {
    if (role === 'ADMIN') return 'BOTH';
    return VALID_ACCESS_TYPES.includes(accessType) ? accessType : 'BOTH';
}

function parseBooleanInput(val, fallback) {
    if (val === undefined || val === null) return fallback;
    if (typeof val === 'boolean') return val;
    if (typeof val === 'string') {
        const lower = val.trim().toLowerCase();
        if (lower === 'true' || lower === '1') return true;
        if (lower === 'false' || lower === '0') return false;
    }
    return Boolean(val);
}

function sanitizeUser(user) {
    if (!user) return user;
    const plain = typeof user.get === 'function' ? user.get({ plain: true }) : { ...user };
    delete plain.password;
    return plain;
}

function validatePasswordStrength(pwd) {
    if (!pwd || typeof pwd !== 'string') {
        return 'Password is required.';
    }
    if (pwd.length < 8) {
        return 'Password must be at least 8 characters long.';
    }
    if (!/[A-Za-z]/.test(pwd) || !/[0-9]/.test(pwd)) {
        return 'Password must contain at least one letter and one number.';
    }
    return null;
}

exports.createUser = asyncHandler(async (req, res) => {
    try {
        const role = req.body.role || 'USER';
        const access_type = normalizeAccessType(role, req.body.access_type);
        const email = req.body.email && String(req.body.email).trim() ? String(req.body.email).trim() : null;
        const first_name = typeof req.body.first_name === 'string' ? req.body.first_name.trim() : req.body.first_name;
        const last_name = typeof req.body.last_name === 'string' ? req.body.last_name.trim() : req.body.last_name;
        const user_id = typeof req.body.user_id === 'string' ? req.body.user_id.trim() : req.body.user_id;
        const is_active = parseBooleanInput(req.body.is_active, true);

        const pwdError = validatePasswordStrength(req.body.password);
        if (pwdError) {
            return res.status(400).json({ error: pwdError });
        }

        const hashedPassword = await bcrypt.hash(req.body.password, 10);
        const user = await db.user.create({
            first_name,
            last_name,
            user_id,
            email,
            password: hashedPassword,
            role,
            access_type,
            is_active,
            token_version: 1,
            created_by: req.user?.id,
            updated_by: req.user?.id
        });
        res.status(201).json(sanitizeUser(user));
    } catch (err) {
        const errorMsg = err.errors && err.errors.length > 0
            ? err.errors.map(e => e.message).join(', ')
            : err.message;
        res.status(400).json({ error: errorMsg });
    }
});

exports.changePassword = asyncHandler(async (req, res) => {
    try {
        const { id, password } = req.body;
        if (!id || !password) {
            return res.status(400).json({ success: false, error: 'id and password are required.' });
        }
        const pwdError = validatePasswordStrength(password);
        if (pwdError) {
            return res.status(400).json({ success: false, error: pwdError });
        }

        const user = await db.user.findByPk(id);
        if (!user) {
            return res.status(404).json({ success: false, error: 'User not found.' });
        }

        const hashedPassword = await bcrypt.hash(password, 10);
        const nextVersion = (user.token_version || 1) + 1;

        // Invalidate all existing sessions by incrementing token_version and marking active sessions revoked
        await user.update({
            password: hashedPassword,
            token_version: nextVersion,
            updated_by: req.user?.id
        });
        await revokeAllUserSessions(user.id, 'PASSWORD_CHANGED').catch(() => {});

        res.status(200).json({ success: true, message: 'Password updated and previous sessions revoked.' });
    } catch (err) {
        res.status(400).json({ success: false, error: err.message });
    }
});

/**
 * POST /api/user/change-own-password
 * Allows any authenticated user to change their own password.
 * - Operators/USER must verify their current (old) password.
 * - ADMIN can change password without providing the old password.
 */
exports.changeOwnPassword = asyncHandler(async (req, res) => {
    try {
        const userId = req.user?.id;
        if (!userId) {
            return res.status(401).json({ success: false, error: 'Authentication required.' });
        }

        const { old_password, new_password, confirm_password } = req.body || {};
        const isAdmin = req.user?.role === 'ADMIN';

        if (!new_password) {
            return res.status(400).json({ success: false, error: 'New password is required.' });
        }
        if (confirm_password !== undefined && new_password !== confirm_password) {
            return res.status(400).json({ success: false, error: 'New password and confirm password do not match.' });
        }

        const pwdError = validatePasswordStrength(new_password);
        if (pwdError) {
            return res.status(400).json({ success: false, error: pwdError });
        }

        const user = await db.user.findByPk(userId);
        if (!user) {
            return res.status(404).json({ success: false, error: 'User not found.' });
        }

        if (!isAdmin) {
            if (!old_password || typeof old_password !== 'string') {
                return res.status(400).json({ success: false, error: 'Current (old) password is required.' });
            }
            const isMatch = await bcrypt.compare(old_password, user.password);
            if (!isMatch) {
                return res.status(400).json({ success: false, error: 'Current password is incorrect.' });
            }
            if (old_password === new_password) {
                return res.status(400).json({ success: false, error: 'New password must be different from your current password.' });
            }
        }

        const hashedPassword = await bcrypt.hash(new_password, 10);
        const nextVersion = (user.token_version || 1) + 1;

        await user.update({
            password: hashedPassword,
            token_version: nextVersion,
            updated_by: user.id
        });
        await revokeAllUserSessions(user.id, 'PASSWORD_CHANGED').catch(() => {});

        return res.status(200).json({
            success: true,
            message: 'Password changed successfully. Please sign in again with your new password.'
        });
    } catch (err) {
        return res.status(400).json({ success: false, error: err.message });
    }
});

exports.updateUser = asyncHandler(async (req, res) => {
    try {
        const user = await db.user.findByPk(req.params.id);
        if (!user) return res.status(404).json({ error: 'User not found' });
        const role = req.body.role || user.role;
        const access_type = normalizeAccessType(role, req.body.access_type || user.access_type);
        const is_active = req.body.is_active !== undefined
            ? parseBooleanInput(req.body.is_active, user.is_active)
            : user.is_active;
        const email = req.body.email !== undefined
            ? (req.body.email && String(req.body.email).trim() ? String(req.body.email).trim() : null)
            : user.email;
        const first_name = req.body.first_name !== undefined
            ? String(req.body.first_name).trim()
            : user.first_name;
        const last_name = req.body.last_name !== undefined
            ? String(req.body.last_name).trim()
            : user.last_name;
        const user_id = req.body.user_id !== undefined
            ? String(req.body.user_id).trim()
            : user.user_id;

        await user.update({
            first_name,
            last_name,
            user_id,
            email,
            role,
            access_type,
            is_active,
            updated_by: req.user?.id
        });
        if (is_active === false) {
            await revokeAllUserSessions(user.id, 'ACCOUNT_DEACTIVATED').catch(() => {});
        }
        res.status(200).json(sanitizeUser(user));
    } catch (err) {
        const errorMsg = err.errors && err.errors.length > 0
            ? err.errors.map(e => e.message).join(', ')
            : err.message;
        res.status(400).json({ error: errorMsg });
    }
});

exports.getAll = asyncHandler(async (req, res) => {
    try {
        const {
            page = 1,
            size = 10,
            sort = ['id', 'DESC'],
            ...filters
        } = req.query;

        const dialect = db.sequelize.getDialect();
        const uTable = dialect === 'postgres' ? '"user"' : 'user';
        const castText = dialect === 'postgres' ? '::TEXT' : '';

        // Build filtering conditions
        const whereConditions = {};
        Object.keys(filters).forEach((key) => {
            const [column, operation] = key.split('.');
            if (operation) {
                if (!whereConditions[column]) whereConditions[column] = {};
                let val = filters[key];
                if (val === 'true') val = true;
                else if (val === 'false') val = false;

                switch (operation) {
                    case 'greaterThan':
                        whereConditions[column][Op.gt] = val;
                        break;
                    case 'lessThan':
                        whereConditions[column][Op.lt] = val;
                        break;
                    case 'contains':
                        whereConditions[column][Op.like] = `%${val}%`;
                        break;
                    case 'equals':
                        whereConditions[column][Op.eq] = val;
                        break;
                    default:
                        throw new Error(`Unsupported filter operation: ${operation}`);
                }
            }
        });

        if (req.query.search && req.query.search.trim()) {
            const s = req.query.search.trim();
            const likeOp = dialect === 'postgres' ? Op.iLike : Op.like;
            whereConditions[Op.or] = [
                { user_id: { [likeOp]: `%${s}%` } },
                { first_name: { [likeOp]: `%${s}%` } },
                { last_name: { [likeOp]: `%${s}%` } },
                { email: { [likeOp]: `%${s}%` } }
            ];
        }

        // Calculate pagination values
        const offset = (page - 1) * size;
        const limit = parseInt(size, 10);

        // Perform the query
        const { rows, count } = await db.user.findAndCountAll({
            attributes: {
                exclude: ['password'],
                include: [
                    [
                        db.sequelize.literal(
                            `(SELECT first_name FROM ${uTable} AS creator WHERE creator.id${castText} = ${uTable}.created_by)`
                        ),
                        'created_user_first_name',
                    ],
                    [
                        db.sequelize.literal(
                            `(SELECT last_name FROM ${uTable} AS creator WHERE creator.id${castText} = ${uTable}.created_by)`
                        ),
                        'created_user_last_name',
                    ],
                    [
                        db.sequelize.literal(
                            `(SELECT user_id FROM ${uTable} AS creator WHERE creator.id${castText} = ${uTable}.created_by)`
                        ),
                        'created_user_id',
                    ],
                ],
            },
            where: whereConditions,
            order: safeOrder(sort, ['id', 'user_id', 'first_name', 'last_name', 'email', 'role', 'access_type', 'is_active', 'createdAt', 'updatedAt'], 'id', 'DESC'),
            limit,
            offset,
        });

        // Return paginated results
        res.status(200).json({
            data: rows,
            totalItems: count,
            totalPages: Math.ceil(count / size),
            page: parseInt(page, 10),
        });

    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});


exports.toggleStatus = asyncHandler(async (req, res) => {
    try {
        const user = await db.user.findByPk(req.params.id);
        if (!user) return res.status(404).json({ error: 'User not found' });
        if (req.user?.id == user.id) {
            return res.status(400).json({ error: 'You cannot change your own active status.' });
        }
        const is_active = req.body.is_active !== undefined
            ? parseBooleanInput(req.body.is_active, !user.is_active)
            : !user.is_active;
        await user.update({ is_active, updated_by: req.user?.id });
        if (is_active === false) {
            await revokeAllUserSessions(user.id, 'ACCOUNT_DEACTIVATED').catch(() => {});
        }
        res.status(200).json({
            success: true,
            is_active,
            message: `User is now ${is_active ? 'ACTIVE' : 'INACTIVE'}.`
        });
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});

exports.deleteUser = asyncHandler(async (req, res) => {
    try {
        const user = await db.user.findByPk(req.params.id);
        if (!user) return res.status(404).json({ error: 'User not found' });
        if (req.user?.id == user.id) {
            return res.status(400).json({ error: 'You cannot delete your own account.' });
        }
        if (user.is_active !== false) {
            return res.status(400).json({
                error: 'Active users cannot be deleted. Please set user to INACTIVE first before deleting.'
            });
        }
        await revokeAllUserSessions(user.id, 'USER_DELETED').catch(() => {});
        await user.destroy();
        res.status(204).send();
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

exports.getUser = asyncHandler(async (req, res) => {
    try {
        const user = await db.user.findByPk(req.params.id, {
            attributes: { exclude: ['password'] }
        });
        if (!user) return res.status(404).json({ error: 'User not found' });
        res.status(200).json(sanitizeUser(user));
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

exports._internals = {
    normalizeAccessType,
    parseBooleanInput,
    sanitizeUser,
    validatePasswordStrength,
};






