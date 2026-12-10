// src/models/ProfilDrh.js
// Profil DRH unique (une seule ligne, id = 1) : titulaire, sa signature et le cachet de la DRH.
// Voir migration_prod_profil_drh.sql et services/drh.service.js.
const { DataTypes } = require('sequelize');

module.exports = (sequelize) => {
  const ProfilDrh = sequelize.define('profil_drh', {
    id: {
      type: DataTypes.INTEGER,
      primaryKey: true,
    },
    user_idusers: { type: DataTypes.INTEGER, allowNull: true, comment: 'Compte du DRH titulaire' },
    nom: { type: DataTypes.STRING(255), allowNull: true },
    prenom: { type: DataTypes.STRING(255), allowNull: true },
    email: { type: DataTypes.STRING(255), allowNull: true },
    titre: { type: DataTypes.STRING(255), allowNull: true },
    nommePar: { type: DataTypes.STRING(255), allowNull: true },
    nommeLe: { type: DataTypes.DATE, allowNull: true },
    signature_path: { type: DataTypes.STRING(500), allowNull: true },
    signatureDeposeeLe: { type: DataTypes.DATE, allowNull: true },
    cachet_path: { type: DataTypes.STRING(500), allowNull: true },
    cachetDeposeLe: { type: DataTypes.DATE, allowNull: true },
  }, {
    tableName: 'profil_drh',
    timestamps: true,
    createdAt: 'createdDate',
    updatedAt: 'lastmodifiedDate',
  });

  return ProfilDrh;
};
