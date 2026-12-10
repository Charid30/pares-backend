// src/models/DocumentGenere.js
// Convention ou attestation dans le circuit de signature (voir services/documentGenere.service.js).
const { DataTypes } = require('sequelize');

module.exports = (sequelize) => {
  const DocumentGenere = sequelize.define('document_genere', {
    id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
    stage_idstage: { type: DataTypes.INTEGER, allowNull: false },
    rapport_idrapport: { type: DataTypes.INTEGER, allowNull: true },
    typeDocument: { type: DataTypes.ENUM('CONVENTION', 'ATTESTATION'), allowNull: false },
    statut: {
      type: DataTypes.ENUM('SIGNATURE_CANDIDAT', 'VERIFICATION_RH', 'SIGNATURE_DRH', 'A_CORRIGER', 'SIGNE', 'ANNULE'),
      allowNull: false,
    },
    diplome: { type: DataTypes.STRING(255), allowNull: true },
    optionDiplome: { type: DataTypes.STRING(255), allowNull: true },
    telephone: { type: DataTypes.STRING(50), allowNull: true },
    maitreStage: { type: DataTypes.STRING(150), allowNull: true },
    genreMaitre: { type: DataTypes.ENUM('HOMME', 'FEMME'), allowNull: true },
    fonctionMaitre: { type: DataTypes.STRING(255), allowNull: true },
    numeroAttestation: { type: DataTypes.STRING(100), allowNull: true },
    dateDebut: { type: DataTypes.DATEONLY, allowNull: false },
    dateFin: { type: DataTypes.DATEONLY, allowNull: false },
    dureeMois: { type: DataTypes.INTEGER, allowNull: true },
    signatureCandidat_path: { type: DataTypes.STRING(500), allowNull: true },
    signatureCandidatLe: { type: DataTypes.DATE, allowNull: true },
    motifRetour: { type: DataTypes.TEXT, allowNull: true },
    preparePar: { type: DataTypes.STRING(255), allowNull: true },
    verifiePar: { type: DataTypes.STRING(255), allowNull: true },
    signePar: { type: DataTypes.STRING(255), allowNull: true },
    signeLe: { type: DataTypes.DATE, allowNull: true },
    document_iddocument: { type: DataTypes.INTEGER, allowNull: true },
  }, {
    tableName: 'document_genere',
    timestamps: true,
    createdAt: 'createdDate',
    updatedAt: 'lastmodifiedDate',
  });

  return DocumentGenere;
};
