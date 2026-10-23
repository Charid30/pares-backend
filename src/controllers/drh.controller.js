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

const getMonEtat = envoyer(async (req, res) =>
  success(res, await drhService.getEtatAgent(req.user.agentId)));

const getVueDrh = envoyer(async (req, res) => {
  const etat = await drhService.getEtatAgent(req.user.agentId);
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

const lireImage = (type) => envoyer(async (req, res) => {
  const contenu = await drhService.lireImage({ type, agentId: req.user.agentId });
  res.set('Content-Type', 'image/png');
  res.set('Cache-Control', 'no-store');
  return res.send(contenu);
});

const listerAgents = envoyer(async (req, res) => success(res, await drhService.listerAgents()));

const listerAgentsPourDrh = envoyer(async (req, res) => {
  const etat = await drhService.getEtatAgent(req.user.agentId);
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
    parAdmin,
    ip: req.ip,
  }), 'Intérim enregistré'));

const arreterInterim = (parAdmin) => envoyer(async (req, res) =>
  success(res, await drhService.arreterInterim({
    id: Number(req.params.id), auteur: auteurDe(req), auteurAgentId: req.user.agentId, parAdmin, ip: req.ip,
  }), 'Intérim arrêté'));

// ── Administration ──────────────────────────────────────────────────────────

const getVueAdmin = envoyer(async (req, res) => success(res, await drhService.getVue()));

const nommerTitulaire = envoyer(async (req, res) =>
  success(res, await drhService.nommerTitulaire({
    agentId: Number(req.body?.agentId), auteur: auteurDe(req), auteurAgentId: req.user.agentId, ip: req.ip,
  }), 'DRH titulaire nommé'));

const retirerTitulaire = envoyer(async (req, res) =>
  success(res, await drhService.retirerTitulaire({
    auteur: auteurDe(req), auteurAgentId: req.user.agentId, ip: req.ip,
  }), 'Profil DRH retiré'));

module.exports = {
  getMonEtat,
  getVueDrh,
  deposerImage,
  lireImage,
  listerAgents,
  listerAgentsPourDrh,
  nommerInterim,
  arreterInterim,
  getVueAdmin,
  nommerTitulaire,
  retirerTitulaire,
};
