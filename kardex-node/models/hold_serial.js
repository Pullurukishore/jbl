'use strict';

module.exports = (sequelize, DataTypes) => {
    const model = sequelize.define('hold_serial', {
        serial_number: {
            type: DataTypes.STRING,
            allowNull: false,
            unique: true,
        },
        hold_status: {
            type: DataTypes.STRING(50),
            allowNull: false,
            defaultValue: 'Off Hold',
        },
        is_hold: {
            type: DataTypes.BOOLEAN,
            allowNull: false,
            defaultValue: false,
        },
        hold_type: {
            type: DataTypes.STRING(100),
            allowNull: true,
        },
        hold_reason: {
            type: DataTypes.TEXT,
            allowNull: true,
        },
        hold_user: {
            type: DataTypes.STRING(255),
            allowNull: true,
        },
        hold_date: {
            type: DataTypes.DATE,
            allowNull: true,
        },
        source_file: {
            type: DataTypes.STRING(255),
            allowNull: true,
        },
        synced_at: {
            type: DataTypes.DATE,
            allowNull: false,
            defaultValue: DataTypes.NOW,
        },
    }, {
        engine: 'InnoDB',
        charset: 'utf8',
        underscored: false,
        paranoid: false,
        timestamps: true,
        createdAt: 'created_at',
        updatedAt: 'updated_at',
        freezeTableName: true,
        indexes: [
            { name: 'idx_hold_serial_sn', fields: ['serial_number'] },
            { name: 'idx_hold_serial_is_hold', fields: ['is_hold'] },
        ],
    });

    return model;
};
