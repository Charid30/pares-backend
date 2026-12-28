// src/controllers/decoration.controller.js
// Décorations de fêtes : lecture publique de la fête du jour, réglages par l'admin.
const decorationService = require('../services/decoration.service');
const auditService = require('../services/audit.service');
const { success, error } = require('../utils/response.util');

/** GET /decorations/du-jour : la fête à afficher, ou null (public : la page d'accueil est décorée aussi). */
const duJour = async (req, res) => {
  try {
    return success(res, await decorationService.decorationDuJour());
  } catch (err) {
    // Purement décoratif : une erreur (table absente…) ne doit rien afficher de rouge à l'écran
    console.error('[Décorations]', err.message);
    return success(res, null);
  }
};

const lister = async (req, res) => {
  try {
    return success(res, await decorationService.lister());
  } catch (err) {
    return error(res, err.message, err.statusCode || 500);
  }
};

const enregistrer = async (req, res) => {
  try {
    const fete = await decorationService.enregistrer(req.params.code, req.body || {}, req.user?.username || 'Administrateur');
    await auditService.log({
      agentId: req.user?.agentId ?? null,
      agentNom: req.user?.username,
      action: 'DECORATION_MODIFIEE',
      module: 'DECORATION',
      details: { objet: `Décoration « ${fete.nom} »`, active: fete.active, du: fete.dateDebut, au: fete.dateFin, portee: fete.portee },
      ip: req.ip,
    });
    return success(res, fete, 'Décoration enregistrée');
  } catch (err) {
    return error(res, err.message, err.statusCode || 500);
  }
};

module.exports = { duJour, lister, enregistrer };
