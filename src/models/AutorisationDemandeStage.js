// src/models/AutorisationDemandeStage.js
// Autorisation exceptionnelle accordée par l'admin à UN candidat pour déposer une nouvelle demande de stage
// (table créée par migrations/migration_prod_autorisation_demande_stage.sql). Voir autorisationDemande.service.js.
const { DataTypes } = require('sequelize');

module.exports = (sequelize) => sequelize.define('autorisation_demande_stage', {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  candidat_id: { type: DataTypes.INTEGER, allowNull: false },
  leverLimites: { type: DataTypes.TINYINT, allowNull: false, defaultValue: 0 },
  motif: { type: DataTypes.STRING(500), allowNull: true },
  autoriseParNom: { type: DataTypes.STRING(150), allowNull: true },
  expiresAt: { type: DataTypes.DATE, allowNull: false },
  usedAt: { type: DataTypes.DATE, allowNull: true, defaultValue: null },
  stage_idstage: { type: DataTypes.INTEGER, allowNull: true, defaultValue: null },
  del: { type: DataTypes.TINYINT, allowNull: false, defaultValue: 0 },
}, {
  tableName: 'autorisation_demande_stage',
  timestamps: true,
  createdAt: 'createdDate',
  updatedAt: 'lastmodifiedDate',
});
