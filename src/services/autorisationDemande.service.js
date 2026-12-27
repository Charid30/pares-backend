// src/services/autorisationDemande.service.js
// Autorisation exceptionnelle de nouvelle demande de stage (2026-12-27), accordée par l'ADMIN à un candidat précis.
// Elle lève la pause après le dernier stage et le blocage « rapport en cours d'évaluation » (attestation pas encore
// délivrée) ; avec `leverLimites`, aussi les limites de 6 mois par service et par année. Une seule demande, 30 jours.
// Ne lève jamais une demande déjà en attente / en traitement ni un stage accepté ou en cours.
const { Op } = require('sequelize');
const { AutorisationDemandeStage, Candidat } = require('../models');

const DUREE_JOURS = 30;

/** Autorisation utilisable du candidat (ni utilisée, ni expirée, ni retirée), ou null. */
const getAutorisationActive = (candidatId, maintenant = new Date()) => AutorisationDemandeStage.findOne({
  where: { candidat_id: candidatId, del: 0, usedAt: null, expiresAt: { [Op.gt]: maintenant } },
  order: [['id', 'DESC']],
});

/** Les limites de durée ont-elles été levées pour cette demande ? (correction du service après le dépôt) */
const limitesLeveesPourStage = async (stageId) => (await AutorisationDemandeStage.count({
  where: { stage_idstage: stageId, leverLimites: 1, del: 0 },
})) > 0;

/** L'autorisation a servi : elle est rattachée à la demande déposée. */
const consommer = (autorisation, stageId) => autorisation.update({ usedAt: new Date(), stage_idstage: stageId });

const chargerCandidat = async (candidatId) => {
  const candidat = await Candidat.findOne({
    where: { idcandidats: candidatId, del: 0 }, attributes: ['idcandidats', 'nom', 'prenom'],
  });
  if (!candidat) throw new Error('Candidat non trouvé');
  return candidat;
};

const versJson = (a) => a && {
  id: a.id, leverLimites: !!a.leverLimites, motif: a.motif, autoriseParNom: a.autoriseParNom,
  expiresAt: a.expiresAt, createdDate: a.createdDate,
};

/** Situation du candidat pour l'écran admin : peut-il déposer, sinon pourquoi, et autorisation en cours. */
const getSituation = async (candidatId) => {
  await chargerCandidat(candidatId);
  const { getEligibiliteNouvelleDemande } = require('./candidat.service');
  const { derogation, ...eligibilite } = await getEligibiliteNouvelleDemande(candidatId);
  return {
    eligibilite,
    // Seuls ces blocages peuvent être levés ; une demande ou un stage en cours doit d'abord aboutir
    autorisable: eligibilite.raison !== 'STAGE_ACTIF' || eligibilite.statutBloquant === 'RAPPORT_SOUMIS',
    autorisation: versJson(await getAutorisationActive(candidatId)),
  };
};

const accorder = async (candidatId, { leverLimites = false, motif = null } = {}, autoriseParNom = null) => {
  const candidat = await chargerCandidat(candidatId);
  const { eligibilite, autorisable, autorisation } = await getSituation(candidatId);
  if (autorisation) throw new Error('Ce candidat a déjà une autorisation en cours');
  if (!autorisable) throw new Error('Impossible : ce candidat a déjà une demande ou un stage en cours');
  if (eligibilite.peutDeposer && !leverLimites) {
    throw new Error('Ce candidat peut déjà déposer une demande : l\'autorisation n\'est utile que pour lever les limites de durée');
  }

  const expiresAt = new Date();
  expiresAt.setDate(expiresAt.getDate() + DUREE_JOURS);
  const creee = await AutorisationDemandeStage.create({
    candidat_id: candidatId,
    leverLimites: leverLimites ? 1 : 0,
    motif: motif?.trim() || null,
    autoriseParNom,
    expiresAt,
  });

  const jusquau = expiresAt.toLocaleDateString('fr-FR', { day: '2-digit', month: 'long', year: 'numeric' });
  await require('./inapp.service').push({
    recipientType: 'CANDIDAT',
    recipientId: candidatId,
    type: 'STAGE',
    titre: 'Nouvelle demande de stage autorisée',
    message: `L'administration vous autorise à déposer une nouvelle demande de stage dès maintenant, jusqu'au ${jusquau}.`,
    link: '/dashboard/candidat/stages',
  });
  return { candidat, autorisation: versJson(creee) };
};

/** Retire l'autorisation tant qu'elle n'a pas servi. */
const retirer = async (candidatId) => {
  const candidat = await chargerCandidat(candidatId);
  const active = await getAutorisationActive(candidatId);
  if (!active) throw new Error('Aucune autorisation en cours pour ce candidat');
  await active.update({ del: 1 });
  return { candidat };
};

module.exports = { DUREE_JOURS, getAutorisationActive, limitesLeveesPourStage, consommer, getSituation, accorder, retirer };
