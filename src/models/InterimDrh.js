// src/models/InterimDrh.js
// Intérim du profil DRH sur une période précise (dateDebut → dateFin incluses) ; pendant la période,
// seul l'intérimaire signe, avec sa propre signature et le cachet de la DRH.
const { DataTypes } = require('sequelize');

module.exports = (sequelize) => {
  const InterimDrh = sequelize.define('interim_drh', {
    id: {
      type: DataTypes.INTEGER,
      primaryKey: true,
      autoIncrement: true,
    },
    agent_idagents: { type: DataTypes.INTEGER, allowNull: false },
    dateDebut: { type: DataTypes.DATEONLY, allowNull: false },
    dateFin: { type: DataTypes.DATEONLY, allowNull: false },
    signature_path: { type: DataTypes.STRING(500), allowNull: true },
    signatureDeposeeLe: { type: DataTypes.DATE, allowNull: true },
    nommePar: { type: DataTypes.STRING(255), allowNull: true },
    arreteLe: { type: DataTypes.DATE, allowNull: true },
    arretePar: { type: DataTypes.STRING(255), allowNull: true },
  }, {
    tableName: 'interim_drh',
    timestamps: true,
    createdAt: 'createdDate',
    updatedAt: 'lastmodifiedDate',
  });

  return InterimDrh;
};
