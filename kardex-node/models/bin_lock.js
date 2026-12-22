'use strict';

module.exports = (sequelize, DataTypes) => {
    const model = sequelize.define('bin_lock', {
        hu_id: {
            type: DataTypes.STRING,
            allowNull: false,
            unique: true,
        },
        locked_by_id: {
            type: DataTypes.STRING,
            allowNull: false,
        },
        locked_by_user_id: {
            type: DataTypes.STRING,
            allowNull: true,
        },
        locked_by_name: {
            type: DataTypes.STRING,
            allowNull: true,
        },
        model_number: {
            type: DataTypes.STRING,
            allowNull: true,
        },
        lock_mode: {
            type: DataTypes.STRING,
            allowNull: false,
            defaultValue: 'layout',
        },
        expires_at: {
            type: DataTypes.DATE,
            allowNull: false,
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
            { name: 'idx_bin_lock_expires_at', fields: ['expires_at'] },
            { name: 'idx_bin_lock_locked_by_id', fields: ['locked_by_id'] },
        ],
    });

    return model;
};
