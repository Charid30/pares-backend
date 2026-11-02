// src/controllers/documentGenere.controller.js
// Circuit des conventions et attestations générées (voir services/documentGenere.service.js).
// Les droits sont contrôlés dans le service : ils dépendent du type de document et de la direction du dossier.
const service = require('../services/documentGenere.service');
const { success, error } = require('../utils/response.util');

const auteurDe = (req) => req.user?.username || 'inconnu';
const envoyer = (fn) => async (req, res) => {
  try {
    return await fn(req, res);
  } catch (err) {
    return error(res, err.message, err.statusCode || 400);
  }
};

const lister = envoyer(async (req, res) => success(res, await service.listerPourAgent({ user: req.user })));

const listerDrh = envoyer(async (req, res) => success(res, await service.listerPourDrh({ user: req.user })));

const listerCandidat = envoyer(async (req, res) =>
  success(res, await service.listerPourCandidat({ candidatId: req.user.candidatId })));

const preparer = envoyer(async (req, res) => {
  const { typeDocument, stageId, rapportId, ...champs } = req.body || {};
  const document = await service.preparer({
    user: req.user, auteur: auteurDe(req), ip: req.ip, typeDocument, stageId: Number(stageId), rapportId: Number(rapportId) || null, champs,
  });
  return success(res, { id: document.id }, 'Document préparé', 201);
});

const corriger = envoyer(async (req, res) => {
  await service.corriger({ id: Number(req.params.id), user: req.user, auteur: auteurDe(req), champs: req.body });
  return success(res, null, 'Document corrigé');
});

const deposerSignature = envoyer(async (req, res) => {
  await service.deposerSignature({ id: Number(req.params.id), candidatId: req.user.candidatId, fichier: req.file });
  return success(res, null, 'Signature envoyée');
});

const verifier = envoyer(async (req, res) => {
  await service.verifier({
    id: Number(req.params.id), user: req.user, auteur: auteurDe(req), accepter: !!req.body?.accepter, motif: req.body?.motif,
  });
  return success(res, null, req.body?.accepter ? 'Envoyé au DRH' : 'Photo refusée');
});

const signer = envoyer(async (req, res) => {
  await service.signer({ id: Number(req.params.id), user: req.user, auteur: auteurDe(req), ip: req.ip });
  return success(res, null, 'Document signé');
});

const retourner = envoyer(async (req, res) => {
  await service.retourner({ id: Number(req.params.id), user: req.user, auteur: auteurDe(req), motif: req.body?.motif, ip: req.ip });
  return success(res, null, 'Document renvoyé aux agents RH');
});

const apercu = envoyer(async (req, res) => {
  const pdf = await service.apercu({ id: Number(req.params.id), user: req.user });
  res.set('Content-Type', 'application/pdf');
  res.set('Cache-Control', 'no-store');
  return res.send(pdf);
});

module.exports = { lister, listerDrh, listerCandidat, preparer, corriger, deposerSignature, verifier, signer, retourner, apercu };
