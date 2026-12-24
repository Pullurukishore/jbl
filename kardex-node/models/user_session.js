'use strict';

module.exports = (sequelize, DataTypes) => {
    const model = sequelize.define('user_session', {
        sid: {
            type: DataTypes.STRING(64),
            allowNull: false,
            unique: true,
        },
        user_id: {
            type: DataTypes.INTEGER,
            allowNull: false,
        },
        expires_at: {
            type: DataTypes.DATE,
            allowNull: false,
        },
        revoked_at: {
            type: DataTypes.DATE,
            allowNull: true,
        },
        revoked_reason: {
            type: DataTypes.STRING(120),
            allowNull: true,
        },
        user_agent: {
            type: DataTypes.STRING(255),
            allowNull: true,
        },
        ip_address: {
            type: DataTypes.STRING(64),
            allowNull: true,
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
            { name: 'idx_user_session_user_id', fields: ['user_id'] },
            { name: 'idx_user_session_expires_at', fields: ['expires_at'] },
        ],
    });

    return model;
};
