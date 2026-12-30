// src/controllers/drh.controller.js
// Profil DRH (voir services/drh.service.js) : espace du DRH / de son intérimaire et administration.
const drhService = require('../services/drh.service');
const { success, error } = require('../utils/response.util');

const auteurDe = (req) => req.user?.username || 'inconnu';
const envoyer = (fn) => async (req, res) => {
  try {
    return await fn(req, res);
  } catch (err) {
    return error(res, err.message, err.statusCode || 400);
  }
};

// ── Espace du DRH (titulaire ou intérimaire) ────────────────────────────────

const etatDe = (req) => drhService.getEtat({ userId: req.user.id, agentId: req.user.agentId });

const getMonEtat = envoyer(async (req, res) => success(res, await etatDe(req)));

const getVueDrh = envoyer(async (req, res) => {
  const etat = await etatDe(req);
  if (!etat?.estTitulaire) return error(res, 'Réservé au DRH titulaire', 403);
  return success(res, await drhService.getVue());
});

const deposerImage = (type) => envoyer(async (req, res) =>
  success(res, await drhService.deposerImage({
    type,
    fichier: req.file,
    agentId: req.user.agentId,
    userId: req.user.id,
    motDePasse: req.body?.motDePasse,
    auteur: auteurDe(req),
    ip: req.ip,
  }), type === 'CACHET' ? 'Cachet enregistré' : 'Signature enregistrée'));

const supprimerImage = (type, parAdmin) => envoyer(async (req, res) =>
  success(res, await drhService.supprimerImage({
    type, parAdmin, agentId: req.user.agentId, userId: req.user.id, motDePasse: req.body?.motDePasse, auteur: auteurDe(req), ip: req.ip,
  }), type === 'CACHET' ? 'Cachet supprimé' : 'Signature supprimée'));

const lireImage = (type) => envoyer(async (req, res) => {
  const contenu = await drhService.lireImage({ type, userId: req.user.id, agentId: req.user.agentId });
  res.set('Content-Type', 'image/png');
  res.set('Cache-Control', 'no-store');
  return res.send(contenu);
});

const listerAgents = envoyer(async (req, res) => success(res, await drhService.listerAgents()));

const listerAgentsPourDrh = envoyer(async (req, res) => {
  const etat = await etatDe(req);
  if (!etat?.estTitulaire) return error(res, 'Réservé au DRH titulaire', 403);
  return success(res, await drhService.listerAgents());
});

const nommerInterim = (parAdmin) => envoyer(async (req, res) =>
  success(res, await drhService.nommerInterim({
    agentId: Number(req.body?.agentId),
    dateDebut: req.body?.dateDebut,
    dateFin: req.body?.dateFin,
    auteur: auteurDe(req),
    auteurAgentId: req.user.agentId,
    auteurUserId: req.user.id,
    parAdmin,
    ip: req.ip,
  }), 'Intérim enregistré'));

const arreterInterim = (parAdmin) => envoyer(async (req, res) =>
  success(res, await drhService.arreterInterim({
    id: Number(req.params.id), auteur: auteurDe(req), auteurAgentId: req.user.agentId, auteurUserId: req.user.id, parAdmin, ip: req.ip,
  }), 'Intérim arrêté'));

// ── Administration ──────────────────────────────────────────────────────────

const getVueAdmin = envoyer(async (req, res) => success(res, await drhService.getVue()));

const creerCompteTitulaire = envoyer(async (req, res) =>
  success(res, await drhService.creerCompteTitulaire({
    ...req.body, auteur: auteurDe(req), auteurAgentId: req.user.agentId, ip: req.ip,
  }), 'Compte du DRH créé'));

const listerComptes = envoyer(async (req, res) => success(res, await drhService.listerComptes()));

const nommerTitulaireExistant = envoyer(async (req, res) =>
  success(res, await drhService.nommerTitulaireExistant({
    agentId: Number(req.body?.agentId), titre: req.body?.titre, auteur: auteurDe(req), auteurAgentId: req.user.agentId, ip: req.ip,
  }), 'DRH titulaire nommé'));

const modifierIdentite = envoyer(async (req, res) =>
  success(res, await drhService.modifierIdentite({
    ...req.body, auteur: auteurDe(req), auteurAgentId: req.user.agentId, ip: req.ip,
  }), 'Identité enregistrée'));

const retirerTitulaire = envoyer(async (req, res) =>
  success(res, await drhService.retirerTitulaire({
    auteur: auteurDe(req), auteurAgentId: req.user.agentId, ip: req.ip,
  }), 'DRH retiré'));

module.exports = {
  getMonEtat,
  getVueDrh,
  deposerImage,
  supprimerImage,
  lireImage,
  listerAgents,
  listerAgentsPourDrh,
  nommerInterim,
  arreterInterim,
  getVueAdmin,
  creerCompteTitulaire,
  listerComptes,
  nommerTitulaireExistant,
  modifierIdentite,
  retirerTitulaire,
};
