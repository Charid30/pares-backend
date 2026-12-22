// src/services/numeroConvention.service.js
// Numéro de convention AA-MMNNN (ex. 27-01001) : année et mois du début de stage + ordre dans le mois.
const { sequelize, CompteurConvention } = require('../models');

const prochainOrdre = async (periode, transaction) => {
  // Écriture atomique : deux conventions jointes en même temps ne peuvent pas recevoir le même ordre
  const siExiste = sequelize.getDialect() === 'mysql'
    ? 'ON DUPLICATE KEY UPDATE dernier = dernier + 1'
    : 'ON CONFLICT(periode) DO UPDATE SET dernier = dernier + 1';
  await sequelize.query(`INSERT INTO compteur_convention (periode, dernier) VALUES (?, 1) ${siExiste}`, {
    replacements: [periode],
    transaction,
  });
  const compteur = await CompteurConvention.findByPk(periode, { transaction });
  return compteur.dernier;
};

/**
 * @param {string|Date} [dateDebut] - début du stage (à défaut : aujourd'hui)
 * @param {object} [transaction] - transaction en cours, sinon le compteur a la sienne
 */
const attribuerNumeroConvention = async (dateDebut, transaction = null) => {
  const jour = dateDebut ? new Date(dateDebut) : new Date();
  const [annee, mois] = jour.toISOString().slice(0, 7).split('-');
  const periode = `${annee.slice(2)}-${mois}`;

  const ordre = transaction
    ? await prochainOrdre(periode, transaction)
    : await sequelize.transaction((t) => prochainOrdre(periode, t));

  return `${periode}${String(ordre).padStart(3, '0')}`;
};

module.exports = { attribuerNumeroConvention };
