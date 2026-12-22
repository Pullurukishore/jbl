const { Op } = require('sequelize');
const db = require('../models');

const SELECTION_LOCK_TTL_MS = 2 * 60 * 1000; // 2 minutes idle TTL while selecting bins
const BIN_LOCK_TTL_MS = 5 * 60 * 1000; // 5 minutes idle TTL while picking in layout

function resolveLockConfig(mode = 'layout') {
    const normalizedMode = mode === 'select' ? 'select' : 'layout';
    return {
        lockMode: normalizedMode,
        ttlMs: normalizedMode === 'select' ? SELECTION_LOCK_TTL_MS : BIN_LOCK_TTL_MS,
    };
}

function getLockActor(user) {
    const id = String(user?.id ?? user?.user_id ?? 'SYSTEM');
    const userId = String(user?.user_id || id);
    const fullName = [user?.first_name, user?.last_name]
        .filter(Boolean)
        .join(' ')
        .trim();
    const name = fullName ? `${fullName} (${userId})` : userId;
    return { id, userId, name };
}

function normalizeHuIds(huIds) {
    if (!Array.isArray(huIds)) return [];
    const seen = new Set();
    const result = [];
    for (const raw of huIds) {
        const clean = String(raw || '').trim().toUpperCase();
        if (!clean || clean === 'NO_BIN' || clean === 'STANDALONE' || seen.has(clean)) {
            continue;
        }
        seen.add(clean);
        result.push(clean);
    }
    return result;
}

function formatLockRow(row, currentActorId = null) {
    const data = typeof row.get === 'function' ? row.get({ plain: true }) : row;
    const isOwn = currentActorId !== null && String(data.locked_by_id) === String(currentActorId);
    return {
        hu_id: String(data.hu_id || '').toUpperCase(),
        locked_by_id: String(data.locked_by_id || ''),
        locked_by_user_id: data.locked_by_user_id || null,
        locked_by_name: data.locked_by_name || data.locked_by_user_id || 'Another Operator',
        model_number: data.model_number || null,
        lock_mode: data.lock_mode === 'select' ? 'select' : 'layout',
        expires_at: data.expires_at,
        updated_at: data.updated_at,
        is_own: isOwn,
        is_mine: isOwn,
    };
}

let ensureSchemaPromise = null;
async function ensureBinLockSchema() {
    if (!db.bin_lock || !db.sequelize) return;
    if (!ensureSchemaPromise) {
        ensureSchemaPromise = (async () => {
            await db.bin_lock.sync();
            if (db.sequelize.getDialect() === 'postgres') {
                await db.sequelize.query('ALTER TABLE "bin_lock" ADD COLUMN IF NOT EXISTS "locked_by_user_id" VARCHAR(255);');
                await db.sequelize.query('ALTER TABLE "bin_lock" ADD COLUMN IF NOT EXISTS "locked_by_name" VARCHAR(255);');
                await db.sequelize.query('ALTER TABLE "bin_lock" ADD COLUMN IF NOT EXISTS "model_number" VARCHAR(255);');
                await db.sequelize.query('ALTER TABLE "bin_lock" ADD COLUMN IF NOT EXISTS "lock_mode" VARCHAR(255) NOT NULL DEFAULT \'layout\';');
                await db.sequelize.query('CREATE INDEX IF NOT EXISTS idx_bin_lock_expires_at ON "bin_lock" (expires_at);');
                await db.sequelize.query('CREATE INDEX IF NOT EXISTS idx_bin_lock_locked_by_id ON "bin_lock" (locked_by_id);');
            }
        })().catch((err) => {
            ensureSchemaPromise = null;
            throw err;
        });
    }
    return ensureSchemaPromise;
}

async function cleanupExpiredLocks(transaction = null) {
    if (!db.bin_lock) return;
    await db.bin_lock.destroy({
        where: { expires_at: { [Op.lte]: new Date() } },
        ...(transaction ? { transaction } : {}),
    });
}

async function getActiveBinLocks(user = null) {
    if (!db.bin_lock) return { locks: [], lockMap: {}, otherLockMap: {} };
    await ensureBinLockSchema();
    await cleanupExpiredLocks();
    const actorId = user ? getLockActor(user).id : null;
    const rows = await db.bin_lock.findAll({
        where: { expires_at: { [Op.gt]: new Date() } },
        order: [['hu_id', 'ASC']],
    });

    const locks = rows.map((r) => formatLockRow(r, actorId));
    const lockMap = {};
    const otherLockMap = {};
    for (const lock of locks) {
        lockMap[lock.hu_id] = lock;
        if (!lock.is_own) {
            otherLockMap[lock.hu_id] = lock;
        }
    }
    return { locks, lockMap, otherLockMap };
}

/**
 * Resolves handling_unit primary keys actively locked by OTHER users so queries
 * can filter out locked bins before applying FIFO LIMIT.
 */
async function getLockedHandlingUnitPksForOtherUsers(user) {
    const { locks, otherLockMap } = await getActiveBinLocks(user);
    const otherHuIds = Object.keys(otherLockMap);
    if (otherHuIds.length === 0) {
        return { locks, otherLockMap, lockedHuPkIds: [] };
    }

    const hus = await db.handling_unit.findAll({
        attributes: ['id', 'hu_id'],
        where: { hu_id: { [Op.in]: otherHuIds } },
        raw: true,
    });

    return {
        locks,
        otherLockMap,
        lockedHuPkIds: hus.map((h) => h.id),
    };
}

async function acquireBinLocks({ huIds, user, modelNumber = null, mode = 'layout' }) {
    const normalized = normalizeHuIds(huIds);
    const { lockMode, ttlMs } = resolveLockConfig(mode);
    if (normalized.length === 0 || !db.bin_lock) {
        return { ok: true, ttlMs, locks: [], conflicts: [] };
    }

    await ensureBinLockSchema();
    const actor = getLockActor(user);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + ttlMs);
    const cleanModel = modelNumber ? String(modelNumber).trim() : null;

    try {
        return await db.sequelize.transaction(async (transaction) => {
            await cleanupExpiredLocks(transaction);

            const existingRows = await db.bin_lock.findAll({
                where: { hu_id: { [Op.in]: normalized } },
                lock: transaction.LOCK ? transaction.LOCK.UPDATE : undefined,
                transaction,
            });

            const existingMap = new Map(
                existingRows.map((r) => [String(r.hu_id).toUpperCase(), r])
            );

            const conflicts = [];
            for (const huId of normalized) {
                const row = existingMap.get(huId);
                if (row && String(row.locked_by_id) !== actor.id) {
                    conflicts.push(formatLockRow(row, actor.id));
                }
            }

            if (conflicts.length > 0) {
                return { ok: false, ttlMs, conflicts, locks: [] };
            }

            const savedLocks = [];
            for (const huId of normalized) {
                const row = existingMap.get(huId);
                if (row) {
                    const updated = await row.update(
                        {
                            locked_by_id: actor.id,
                            locked_by_user_id: actor.userId,
                            locked_by_name: actor.name,
                            model_number: cleanModel || row.model_number,
                            lock_mode: lockMode,
                            expires_at: expiresAt,
                        },
                        { transaction }
                    );
                    savedLocks.push(formatLockRow(updated, actor.id));
                } else {
                    const created = await db.bin_lock.create(
                        {
                            hu_id: huId,
                            locked_by_id: actor.id,
                            locked_by_user_id: actor.userId,
                            locked_by_name: actor.name,
                            model_number: cleanModel,
                            lock_mode: lockMode,
                            expires_at: expiresAt,
                        },
                        { transaction }
                    );
                    savedLocks.push(formatLockRow(created, actor.id));
                }
            }

            return { ok: true, ttlMs, locks: savedLocks, conflicts: [] };
        });
    } catch (err) {
        if (err?.name === 'SequelizeUniqueConstraintError') {
            const { otherLockMap } = await getActiveBinLocks(user);
            const conflicts = normalized
                .map((id) => otherLockMap[id])
                .filter(Boolean);
            return { ok: false, ttlMs, conflicts, locks: [] };
        }
        throw err;
    }
}

async function heartbeatBinLocks({ huIds, user, modelNumber = null, mode = 'layout' }) {
    const normalized = normalizeHuIds(huIds);
    const { lockMode, ttlMs } = resolveLockConfig(mode);
    if (normalized.length === 0 || !db.bin_lock) {
        return { ok: true, ttlMs, locks: [], conflicts: [] };
    }

    await ensureBinLockSchema();
    const actor = getLockActor(user);
    const expiresAt = new Date(Date.now() + ttlMs);
    const cleanModel = modelNumber ? String(modelNumber).trim() : null;

    return db.sequelize.transaction(async (transaction) => {
        await cleanupExpiredLocks(transaction);

        const existingRows = await db.bin_lock.findAll({
            where: { hu_id: { [Op.in]: normalized } },
            lock: transaction.LOCK ? transaction.LOCK.UPDATE : undefined,
            transaction,
        });

        const existingMap = new Map(
            existingRows.map((r) => [String(r.hu_id).toUpperCase(), r])
        );

        const locks = [];
        const conflicts = [];

        for (const huId of normalized) {
            const row = existingMap.get(huId);
            if (row && String(row.locked_by_id) !== actor.id) {
                conflicts.push(formatLockRow(row, actor.id));
                continue;
            }
            if (row) {
                const updated = await row.update(
                    {
                        locked_by_user_id: actor.userId,
                        locked_by_name: actor.name,
                        lock_mode: lockMode,
                        ...(cleanModel ? { model_number: cleanModel } : {}),
                        expires_at: expiresAt,
                    },
                    { transaction }
                );
                locks.push(formatLockRow(updated, actor.id));
            } else {
                const created = await db.bin_lock.create(
                    {
                        hu_id: huId,
                        locked_by_id: actor.id,
                        locked_by_user_id: actor.userId,
                        locked_by_name: actor.name,
                        model_number: cleanModel,
                        lock_mode: lockMode,
                        expires_at: expiresAt,
                    },
                    { transaction }
                );
                locks.push(formatLockRow(created, actor.id));
            }
        }

        return { ok: conflicts.length === 0, ttlMs, locks, conflicts };
    });
}

async function releaseBinLocks({ huIds = null, user, force = false }) {
    if (!db.bin_lock) return 0;
    await ensureBinLockSchema();
    const actor = getLockActor(user);
    const normalized = normalizeHuIds(huIds);

    if (force) {
        if (normalized.length === 0) return 0;
        return db.bin_lock.destroy({
            where: { hu_id: { [Op.in]: normalized } },
        });
    }

    const where = { locked_by_id: actor.id };
    if (normalized.length > 0) {
        where.hu_id = { [Op.in]: normalized };
    }
    return db.bin_lock.destroy({ where });
}

module.exports = {
    SELECTION_LOCK_TTL_MS,
    BIN_LOCK_TTL_MS,
    resolveLockConfig,
    getLockActor,
    normalizeHuIds,
    getActiveBinLocks,
    getLockedHandlingUnitPksForOtherUsers,
    acquireBinLocks,
    heartbeatBinLocks,
    releaseBinLocks,
};
