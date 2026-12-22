'use strict';

module.exports = (sequelize, DataTypes) => {
    const model = sequelize.define('app_setting', {
        key: {
            type: DataTypes.STRING,
            allowNull: false,
            unique: true,
        },
        value: {
            type: DataTypes.STRING,
            allowNull: false,
        },
        updated_by: {
            type: DataTypes.STRING,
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
    });

    return model;
};
