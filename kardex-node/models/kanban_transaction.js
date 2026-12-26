'use strict';

module.exports = (sequelize, DataTypes) => {
    const model = sequelize.define('kanban_transaction', {
        event_type: {
            type: DataTypes.STRING(24),
            allowNull: false,
            validate: {
                isIn: [['KANBAN-IN', 'KANBAN-OUT', 'KANBAN-RTN']],
            },
        },
        event_at: {
            type: DataTypes.DATE,
            allowNull: false,
            defaultValue: DataTypes.NOW,
        },
        serial_number: {
            type: DataTypes.STRING,
            allowNull: false,
        },
        model_number: {
            type: DataTypes.STRING,
            allowNull: false,
        },
        revision: {
            type: DataTypes.STRING,
            allowNull: true,
        },
        batch_id: {
            type: DataTypes.STRING,
            allowNull: true,
        },
        family_text: {
            type: DataTypes.STRING,
            allowNull: true,
        },
        hu_id: {
            type: DataTypes.STRING,
            allowNull: true,
        },
        compartment_number: {
            type: DataTypes.INTEGER,
            allowNull: true,
        },
        operator_id: {
            type: DataTypes.STRING,
            allowNull: false,
            defaultValue: 'SYSTEM',
        },
        put_id: {
            type: DataTypes.INTEGER,
            allowNull: true,
        },
        pick_id: {
            type: DataTypes.INTEGER,
            allowNull: true,
        },
        source_flow: {
            type: DataTypes.STRING(50),
            allowNull: true,
        },
        legacy_key: {
            type: DataTypes.STRING(120),
            allowNull: true,
            unique: true,
        },
    }, {
        engine: 'InnoDB',
        charset: 'utf8',
        underscored: false,
        paranoid: false,
        timestamps: false,
        freezeTableName: true,
        indexes: [
            { name: 'idx_kt_event_at', fields: ['event_at'] },
            { name: 'idx_kt_event_type_at', fields: ['event_type', 'event_at'] },
            { name: 'idx_kt_model_event_at', fields: ['model_number', 'event_at'] },
            { name: 'idx_kt_serial_number', fields: ['serial_number'] },
            { name: 'idx_kt_put_id', fields: ['put_id'] },
            { name: 'idx_kt_pick_id', fields: ['pick_id'] },
            { name: 'idx_kt_hu_id', fields: ['hu_id'] },
        ],
    });

    return model;
};
