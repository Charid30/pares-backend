// src/models/InterimAgent.js — intérim d'un agent (migration_prod_interim_agents.sql)
// Pendant [dateDebut, dateFin] (jours inclus), l'intérimaire reçoit les rôles et directions du titulaire.
const { DataTypes } = require('sequelize');

module.exports = (sequelize) => sequelize.define('interim_agent', {
  idinterim:            { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  titulaire_idagents:   { type: DataTypes.INTEGER, allowNull: false },
  interimaire_idagents: { type: DataTypes.INTEGER, allowNull: false },
  type:                 { type: DataTypes.STRING(20), allowNull: false }, // COMPTE_DEDIE | AGENT_EXISTANT
  dateDebut:            { type: DataTypes.DATEONLY, allowNull: false },
  dateFin:              { type: DataTypes.DATEONLY, allowNull: false },
  motif:                { type: DataTypes.STRING(255), allowNull: true },
  arrete:               { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
  arretePar:            { type: DataTypes.STRING(255), allowNull: true },
  arreteDate:           { type: DataTypes.DATE, allowNull: true },
  debutNotifie:         { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
  finNotifiee:          { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
  createdBy:            { type: DataTypes.STRING(255), allowNull: true },
  createdDate:          { type: DataTypes.DATE, allowNull: false, defaultValue: DataTypes.NOW },
  lastModifiedBy:       { type: DataTypes.STRING(255), allowNull: true },
  lastModifiedDate:     { type: DataTypes.DATE, allowNull: true },
}, {
  tableName: 'interim_agent',
  timestamps: false,
});
