const db = require('../models');

const APP_SETTING_KEYS = {
    EMPTY_BIN_MATERIAL: 'EMPTY_BIN_PLACEHOLDER_MATERIAL',
    MAX_PICK_QUANTITY: 'MAX_PICK_QUANTITY',
};

const DEFAULT_APP_SETTINGS = {
    [APP_SETTING_KEYS.EMPTY_BIN_MATERIAL]: 'SFG613658',
    [APP_SETTING_KEYS.MAX_PICK_QUANTITY]: '10000',
};

/**
 * Read a setting row from the database `app_setting` table.
 */
async function getAppSetting(key) {
    if (!db.app_setting) return null;
    return db.app_setting.findOne({ where: { key } });
}

/**
 * Create or update a setting row in the database `app_setting` table.
 */
async function setAppSetting(key, value, updatedBy) {
    if (!db.app_setting) {
        throw new Error('app_setting model is unavailable.');
    }
    const strValue = String(value);
    const existing = await db.app_setting.findOne({ where: { key } });
    if (existing) {
        return existing.update({
            value: strValue,
            updated_by: updatedBy,
        });
    }
    return db.app_setting.create({
        key,
        value: strValue,
        updated_by: updatedBy,
    });
}

/**
 * Seed default operational settings into `app_setting` if missing.
 * Preserves any values already saved by an Admin.
 */
async function seedDefaultAppSettings() {
    if (!db.app_setting) return;
    for (const [key, value] of Object.entries(DEFAULT_APP_SETTINGS)) {
        await db.app_setting.findOrCreate({
            where: { key },
            defaults: {
                value,
                updated_by: 'SYSTEM_DEFAULT',
            },
        });
    }
}

module.exports = {
    APP_SETTING_KEYS,
    DEFAULT_APP_SETTINGS,
    getAppSetting,
    setAppSetting,
    seedDefaultAppSettings,
};
