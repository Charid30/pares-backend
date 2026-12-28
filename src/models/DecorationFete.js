// src/models/DecorationFete.js
// Décorations de fêtes du portail, programmées par l'admin (une ligne par fête).
// Table créée par migrations/migration_prod_decorations_fetes.sql
const { DataTypes } = require('sequelize');

module.exports = (sequelize) => sequelize.define('DecorationFete', {
  code: { type: DataTypes.STRING(20), primaryKey: true }, // NOEL | FIN_ANNEE | TABASKI
  active: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
  dateDebut: { type: DataTypes.DATEONLY, allowNull: true },
  dateFin: { type: DataTypes.DATEONLY, allowNull: true },
  portee: { type: DataTypes.STRING(20), allowNull: false, defaultValue: 'PARTOUT' }, // PARTOUT | ACCUEIL
  message: { type: DataTypes.STRING(80), allowNull: true },
  updatedBy: { type: DataTypes.STRING(255), allowNull: true },
  updatedDate: { type: DataTypes.DATE, allowNull: true },
}, {
  tableName: 'decoration_fete',
  timestamps: false,
});
