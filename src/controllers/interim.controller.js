// src/controllers/interim.controller.js
// Intérim des agents (route /api/admin/interims, ADMIN seul) — voir interim.service.js.
const interimService = require('../services/interim.service');
const auditService = require('../services/audit.service');
const { success, error } = require('../utils/response.util');

const auteur = (req) => req.user?.username || 'Administrateur';

const journal = (req, action, interim, details = {}) => auditService.log({
  agentId: req.user?.agentId ?? null,
  agentNom: req.user?.username,
  action,
  module: 'INTERIM',
  entityId: interim.idinterim,
  details: {
    objet: `Intérim de ${interim.titulaire?.prenom || ''} ${interim.titulaire?.nom || ''}`.trim(),
    interimaire: `${interim.interimaire?.prenom || ''} ${interim.interimaire?.nom || ''}`.trim(),
    type: interim.type,
    dateDebut: interim.dateDebut,
    dateFin: interim.dateFin,
    ...details,
  },
  ip: req.ip,
});

/** GET / : tous les intérims (à venir, en cours, terminés, arrêtés). */
const lister = async (req, res) => {
  try {
    return success(res, await interimService.lister());
  } catch (err) {
    return error(res, err.message, 500);
  }
};

/** POST / : nouvel intérim (nouveau compte, agent existant ou réactivation d'un compte d'intérim). */
const creer = async (req, res) => {
  try {
    const interim = await interimService.creer(req.body, auteur(req));
    await journal(req, req.body?.mode === 'COMPTE_INTERIM' ? 'INTERIM_COMPTE_REACTIVE' : 'INTERIM_CREE', interim, {
      compteCree: req.body?.mode === 'NOUVEAU_COMPTE',
    });
    return success(res, interim, 'Intérim enregistré', 201);
  } catch (err) {
    return error(res, err.message, 400);
  }
};

/** PUT /:id : période ou motif. */
const modifier = async (req, res) => {
  try {
    const interim = await interimService.modifier(parseInt(req.params.id, 10), req.body, auteur(req));
    await journal(req, 'INTERIM_MODIFIE', interim);
    return success(res, interim, 'Intérim modifié');
  } catch (err) {
    return error(res, err.message, 400);
  }
};

/** PUT /:id/arreter : fin anticipée. */
const arreter = async (req, res) => {
  try {
    const interim = await interimService.arreter(parseInt(req.params.id, 10), auteur(req));
    await journal(req, 'INTERIM_ARRETE', interim);
    return success(res, interim, 'Intérim arrêté');
  } catch (err) {
    return error(res, err.message, 400);
  }
};

module.exports = { lister, creer, modifier, arreter };
