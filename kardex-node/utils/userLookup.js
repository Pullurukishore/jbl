'use strict';

const { Op } = require('sequelize');
const db = require('../models');

/**
 * Attaches `user_first_name`, `user_last_name`, and `user_id` to each row
 * using a single batched lookup against `db.user` instead of correlated
 * per-row SQL subqueries (`SELECT ... FROM "user" WHERE u.id::TEXT = ...`).
 */
async function attachUserFields(rows, keyField = 'logged_by') {
    if (!Array.isArray(rows) || rows.length === 0) {
        return Array.isArray(rows) ? rows : [];
    }

    const numericIds = new Set();
    const stringUserIds = new Set();

    const plainRows = rows.map((row) =>
        row && typeof row.get === 'function' ? row.get({ plain: true }) : row
    );

    for (const row of plainRows) {
        const raw = row?.[keyField];
        if (raw === null || raw === undefined) continue;
        const val = String(raw).trim();
        if (!val) continue;
        if (/^\d+$/.test(val)) {
            numericIds.add(parseInt(val, 10));
        }
        stringUserIds.add(val);
    }

    const userByKey = new Map();
    if (numericIds.size > 0 || stringUserIds.size > 0) {
        const orConditions = [];
        if (numericIds.size > 0) {
            orConditions.push({ id: { [Op.in]: Array.from(numericIds) } });
        }
        if (stringUserIds.size > 0) {
            orConditions.push({ user_id: { [Op.in]: Array.from(stringUserIds) } });
        }

        const users = await db.user.findAll({
            attributes: ['id', 'user_id', 'first_name', 'last_name'],
            where: { [Op.or]: orConditions },
            raw: true,
        }).catch(() => []);

        for (const u of users) {
            if (u.id != null) userByKey.set(String(u.id), u);
            if (u.user_id) userByKey.set(String(u.user_id), u);
        }
    }

    return plainRows.map((row) => {
        const key = row?.[keyField] != null ? String(row[keyField]).trim() : '';
        const matched = key ? userByKey.get(key) : null;
        return {
            ...row,
            user_first_name: matched?.first_name ?? null,
            user_last_name: matched?.last_name ?? null,
            user_id: matched?.user_id ?? null,
        };
    });
}

module.exports = {
    attachUserFields,
};
