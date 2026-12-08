// src/models/InterimDroitAjoute.js — droits ajoutés par un intérim à un agent existant, retirés à la fin
const { DataTypes } = require('sequelize');

module.exports = (sequelize) => sequelize.define('interim_droit_ajoute', {
  id:             { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  agent_idagents: { type: DataTypes.INTEGER, allowNull: false },
  nature:         { type: DataTypes.STRING(10), allowNull: false }, // ROLE | DIRECTION
  valeur:         { type: DataTypes.INTEGER, allowNull: false },
}, {
  tableName: 'interim_droit_ajoute',
  timestamps: false,
  indexes: [{ unique: true, fields: ['agent_idagents', 'nature', 'valeur'] }],
});
