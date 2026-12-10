// src/models/CompteurConvention.js
// Dernier ordre attribué par mois de début de stage (numéro de convention AA-MMNNN).
const { DataTypes } = require('sequelize');

module.exports = (sequelize) => {
  const CompteurConvention = sequelize.define('compteur_convention', {
    periode: {
      type: DataTypes.STRING(5),
      primaryKey: true,
    },
    dernier: {
      type: DataTypes.INTEGER,
      allowNull: false,
      defaultValue: 0,
    },
  }, {
    tableName: 'compteur_convention',
    timestamps: false,
  });

  return CompteurConvention;
};
