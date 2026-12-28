// src/controllers/demandeAudience.controller.js
const demandeAudienceService = require('../services/demandeAudience.service');
const { dispositionFichier } = require('../utils/contentDisposition.util');
const { versCsv } = require('../utils/csv.util');
const auditService = require('../services/audit.service');
const { Agent, AgentDirection, Role, Permission, DemandeAudience } = require('../models');
const { resolveAgentDirectionIds } = require('../utils/agentDirections.util');
const { Op } = require('sequelize');

const getUserRoles = (user) =>
  (Array.isArray(user.roles) && user.roles.length) ? user.roles : (user.role ? [user.role] : []);

// Vrai si l'utilisateur voit TOUTES les demandes (ADMIN ou rôle lectureGlobale sur DEMANDE_AUDIENCE)
const hasGlobalReadAccess = async (user) => {
  const roles = getUserRoles(user);
  if (roles.includes('ADMIN')) return true;
  const roleIds = Array.isArray(user.roleIds) ? user.roleIds : (user.roleId ? [user.roleId] : []);
  if (!roleIds.length) return false;
  const count = await Role.count({
    where: { idrole: { [Op.in]: roleIds }, lectureGlobale: true, del: 0 },
    include: [{ model: Permission, as: 'permissions', where: { module: 'DEMANDE_AUDIENCE', action: 'CONSULTER', del: 0 }, required: true }],
  });
  return count > 0;
};

// Retourne le tableau des directions de l'agent ([] = aucune restriction)
// Directions de l'agent : règle commune (directions cochées, sinon celles de son service) — agentDirections.util
const resolveAgentDirection = resolveAgentDirectionIds;

/**
 * Un agent ne valide, rejette ou redirige que les demandes de ses directions (2026-11-05) ; l'admin et les rôles à
 * lecture globale partout. Agent sans direction : comme pour la liste, aucune restriction.
 */
const assertAgitSurDirection = async (req, directionId) => {
  if (await hasGlobalReadAccess(req.user)) return;
  const directionIds = await resolveAgentDirection(req.user.agentId);
  if (directionIds.length && !directionIds.includes(directionId)) {
    throw new Error('Cette demande n\'appartient pas à votre direction');
  }
};

// ─────────────────────────────────────────────────────────────
// HELPERS RÉPONSE
// ─────────────────────────────────────────────────────────────
const success = (res, data, message = 'Succès', statusCode = 200) =>
  res.status(statusCode).json({ success: true, message, data });

const error = (res, message = 'Erreur', statusCode = 400) =>
  res.status(statusCode).json({ success: false, message });

// ─────────────────────────────────────────────────────────────
// POST /api/demandes-audience/candidat
// Candidat — créer une demande
// ─────────────────────────────────────────────────────────────
const createDemande = async (req, res) => {
  try {
    const candidatId = req.user.candidatId;
    const file = req.file || null; // Fourni par multer si mode FICHIER
    const demande = await demandeAudienceService.createDemandeByCandidat(candidatId, req.body, file);
    return success(res, demande, 'Demande d\'audience soumise avec succès', 201);
  } catch (err) {
    console.error('[DemandeAudience] createDemande:', err.message);
    return error(res, err.message, 400);
  }
};

// ─────────────────────────────────────────────────────────────
// GET /api/demandes-audience/mes-demandes
// Candidat — lister ses propres demandes
// ─────────────────────────────────────────────────────────────
const getMesDemandes = async (req, res) => {
  try {
    const candidatId = req.user.candidatId;
    const result = await demandeAudienceService.getMesDemandesByCandidat(candidatId, req.query);
    return res.status(200).json({
      success: true,
      message: 'Demandes récupérées avec succès',
      data: result.data,
      pagination: result.pagination,
    });
  } catch (err) {
    console.error('[DemandeAudience] getMesDemandes:', err.message);
    return error(res, err.message, 500);
  }
};

// ─────────────────────────────────────────────────────────────
// PUT /api/demandes-audience/:id/annuler
// Candidat — annuler sa demande (seulement si EN_ATTENTE)
// ─────────────────────────────────────────────────────────────
const annulerDemande = async (req, res) => {
  try {
    const candidatId = req.user.candidatId;
    const demandeId = parseInt(req.params.id);
    const demande = await demandeAudienceService.annulerDemandeByCandidat(candidatId, demandeId);
    return success(res, demande, 'Demande annulée avec succès');
  } catch (err) {
    console.error('[DemandeAudience] annulerDemande:', err.message);
    return error(res, err.message, 400);
  }
};

// ─────────────────────────────────────────────────────────────
// GET /api/demandes-audience/stats
// Admin / Agents — compteurs réels par statut (respecte le filtre direction)
// ─────────────────────────────────────────────────────────────
const getStats = async (req, res) => {
  try {
    const roles = getUserRoles(req.user);
    const globalAccess = roles.includes('ADMIN');
    const directionIds = globalAccess ? null : await resolveAgentDirection(req.user.agentId);
    const stats = await demandeAudienceService.getStats(directionIds);
    return success(res, stats, 'Statistiques récupérées');
  } catch (err) {
    console.error('[DemandeAudience] getStats:', err.message);
    return error(res, err.message, 500);
  }
};

// ─────────────────────────────────────────────────────────────
// GET /api/demandes-audience
// Admin / Agents — lister toutes les demandes
// ─────────────────────────────────────────────────────────────
const getAllDemandes = async (req, res) => {
  try {
    // ADMIN → accès global. Agent → toujours filtré par sa direction (lectureGlobale ignoré).
    const roles = getUserRoles(req.user);
    const globalAccess = roles.includes('ADMIN');
    const directionIds = globalAccess ? null : await resolveAgentDirection(req.user.agentId);
    const result = await demandeAudienceService.getAllDemandes(req.query, directionIds);
    return res.status(200).json({
      success: true,
      message: 'Demandes récupérées avec succès',
      data: result.data,
      pagination: result.pagination,
    });
  } catch (err) {
    console.error('[DemandeAudience] getAllDemandes:', err.message);
    return error(res, err.message, 500);
  }
};

// ─────────────────────────────────────────────────────────────
// PUT /api/demandes-audience/:id/statut
// Admin / Agents — changer le statut (ACCEPTE ou REJETE)
// ─────────────────────────────────────────────────────────────
const updateStatut = async (req, res) => {
  try {
    const demandeId = parseInt(req.params.id);
    const { status, commentaireAdmin, dateAudienceConfirmee, heureAudienceConfirmee } = req.body;
    if (!status) return error(res, 'Le statut est requis', 400);
    const actuelle = await DemandeAudience.findOne({ where: { iddemande: demandeId, del: 0 }, attributes: ['direction_iddirection'] });
    if (!actuelle) return error(res, 'Demande introuvable', 404);
    await assertAgitSurDirection(req, actuelle.direction_iddirection);
    const demande = await demandeAudienceService.updateStatut(
      demandeId, status, commentaireAdmin,
      dateAudienceConfirmee || null, heureAudienceConfirmee || null
    );

    await auditService.log({
      agentId:  req.user?.agentId,
      agentNom: req.user?.username,
      action:   status === 'ACCEPTE' ? 'AUDIENCE_ACCEPTEE' : status === 'EN_ATTENTE' ? 'AUDIENCE_EN_ATTENTE' : 'AUDIENCE_REJETEE',
      module:   'AUDIENCE',
      entityId: demandeId,
      details:  { objet: "Demande d'audience", nom: demande.candidat?.nom || null, prenom: demande.candidat?.prenom || null, status, commentaireAdmin: commentaireAdmin || null, dateAudienceConfirmee: dateAudienceConfirmee || null, heureAudienceConfirmee: heureAudienceConfirmee || null },
      ip: req.ip,
    });

    // ── Notification in-app au candidat ────────────────────────────────────
    try {
      const { Notification, DemandeAudience, Candidat, User } = require('../models');
      const d = await DemandeAudience.findByPk(demandeId, {
        include: [{ model: Candidat, as: 'candidat', include: [{ model: User, as: 'user' }] }],
      });
      if (d?.candidat?.user) {
        const accepte = status === 'ACCEPTE';
        const remise = status === 'EN_ATTENTE';
        await Notification.create({
          user_id:   d.candidat.user.idusers,
          type:      accepte ? 'AUDIENCE_ACCEPTEE' : remise ? 'AUDIENCE_EN_ATTENTE' : 'AUDIENCE_REJETEE',
          title:     accepte ? 'Audience acceptée' : remise ? 'Audience remise en attente' : 'Audience rejetée',
          message:   accepte
            ? 'Votre demande d\'audience a été acceptée.'
            : remise ? 'Votre demande d\'audience est de nouveau à l\'étude.'
            : `Votre demande d\'audience a été rejetée.${commentaireAdmin ? ' Motif : ' + commentaireAdmin : ''}`,
          link:      '/dashboard/candidat/audiences',
          read:      0,
        });
      }
    } catch (notifErr) {
      console.error('[DemandeAudience] Erreur notification:', notifErr.message);
    }

    return success(res, demande, 'Statut mis à jour avec succès');
  } catch (err) {
    console.error('[DemandeAudience] updateStatut:', err.message);
    return error(res, err.message, 400);
  }
};

// ─────────────────────────────────────────────────────────────
// PUT /api/demandes-audience/:id
// Admin — affecter une direction à une demande
// ─────────────────────────────────────────────────────────────
const updateDemande = async (req, res) => {
  try {
    const demandeId = parseInt(req.params.id);
    const demande = await demandeAudienceService.updateDemande(demandeId, req.body);

    await auditService.log({
      agentId:  req.user?.agentId,
      agentNom: req.user?.username,
      action:   'AUDIENCE_AFFECTATION',
      module:   'AUDIENCE',
      entityId: demandeId,
      details:  { objet: "Demande d'audience", nom: demande.candidat?.nom || null, prenom: demande.candidat?.prenom || null, direction_iddirection: req.body.direction_iddirection ?? null },
      ip: req.ip,
    });

    return success(res, demande, 'Affectation mise à jour avec succès');
  } catch (err) {
    console.error('[DemandeAudience] updateDemande:', err.message);
    return error(res, err.message, 400);
  }
};

// ─────────────────────────────────────────────────────────────
// GET /api/demandes-audience/:id/fichier
// Admin / Agents — télécharger le fichier joint
// ─────────────────────────────────────────────────────────────
const getFichier = async (req, res) => {
  try {
    const demandeId = parseInt(req.params.id);
    const { buffer, filename, size } = await demandeAudienceService.getFichierDemande(demandeId);
    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': dispositionFichier('inline', filename),
      'Content-Length': size,
    });
    return res.send(buffer);
  } catch (err) {
    console.error('[DemandeAudience] getFichier:', err.message);
    return error(res, err.message, 404);
  }
};

// ─────────────────────────────────────────────────────────────
// GET /api/demandes-audience/export
// Admin / Agents — exporter toutes les demandes en CSV
// ─────────────────────────────────────────────────────────────
/** Mêmes demandes que dans la liste : toutes pour l'admin, celles de ses directions pour un agent. */
const filtreExport = async (req) => {
  const where = { del: 0 };
  if (!getUserRoles(req.user).includes('ADMIN')) {
    const directionIds = await resolveAgentDirection(req.user.agentId);
    if (directionIds.length) where.direction_iddirection = { [Op.in]: directionIds };
  }
  return where;
};

const exportAudiences = async (req, res) => {
  try {
    const { DemandeAudience, Candidat } = require('../models');

    const demandes = await DemandeAudience.findAll({
      where: await filtreExport(req),
      include: [{
        model: Candidat,
        as: 'candidat',
        attributes: ['nom', 'prenom', 'email', 'telephone'],
        required: false,
      }],
      attributes: ['iddemande', 'modeSoumission', 'pourM', 'motif', 'dateAudience', 'status', 'createdDate'],
      order: [['createdDate', 'DESC']],
    });

    const fmt = (d) => d ? new Date(d).toLocaleDateString('fr-FR') : '';
    const statusLabels = { EN_ATTENTE: 'En attente', ACCEPTE: 'Accepté', REJETE: 'Rejeté', ANNULE: 'Annulé' };

    const headers = ['N°', 'Nom', 'Prénom', 'Email', 'Téléphone', 'Destinataire', 'Motif', 'Date audience', 'Statut', 'Date soumission'];
    const rows = demandes.map((d, i) => [
      i + 1,
      d.candidat?.nom        || '',
      d.candidat?.prenom     || '',
      d.candidat?.email      || '',
      d.candidat?.telephone  || '',
      d.pourM                || '',
      d.motif ? String(d.motif).substring(0, 150) : '',
      fmt(d.dateAudience),
      statusLabels[d.status] || d.status || '',
      fmt(d.createdDate),
    ]);

    const csv = versCsv(headers, rows);
    const today = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="audiences_${today}.csv"`);
    return res.send(csv);
  } catch (err) {
    console.error('[DemandeAudience] exportAudiences:', err.message);
    return error(res, err.message || 'Erreur export CSV', 500);
  }
};

const exportAudiencesPDF = async (req, res) => {
  try {
    const { DemandeAudience, Candidat, Direction } = require('../models');
    const { genererRapportPDF, calcParMois, calcParStatut, calcParDirection } = require('../services/pdf.service');

    const demandes = await DemandeAudience.findAll({
      where: await filtreExport(req),
      attributes: { exclude: ['fichier'] },
      include: [
        { model: Candidat,  as: 'candidat',  attributes: ['nom', 'prenom', 'email', 'telephone'], required: false },
        { model: Direction, as: 'direction', attributes: ['nom', 'accronyme'], required: false },
      ],
      order: [['createdDate', 'DESC']],
    });

    const fmt = (d) => d ? new Date(d).toLocaleDateString('fr-FR') : '';
    const total     = demandes.length;
    const enAttente = demandes.filter(d => d.status === 'EN_ATTENTE').length;
    const acceptes  = demandes.filter(d => d.status === 'ACCEPTE').length;
    const rejetes   = demandes.filter(d => d.status === 'REJETE').length;

    const pdf = await genererRapportPDF({
      titre:        'Rapport des Demandes d\'Audience',
      module:       'AUDIENCES',
      statsCards: [
        { label: 'Total demandes',  val: total,     color: '#0f172a' },
        { label: 'En attente',      val: enAttente, color: '#f59e0b' },
        { label: 'Acceptées',       val: acceptes,  color: '#16a34a' },
        { label: 'Rejetées',        val: rejetes,   color: '#dc2626' },
      ],
      parStatut:    calcParStatut(demandes, 'status'),
      parDirection: calcParDirection(demandes),
      parMois:      calcParMois(demandes, 'createdDate'),
      colonnes: [
        { label: 'N°',         key: 'num',        width: 28 },
        { label: 'Nom',        key: 'nom',        width: 80 },
        { label: 'Prénom',     key: 'prenom',     width: 80 },
        { label: 'Téléphone',  key: 'telephone',  width: 70 },
        { label: 'Destinat.',  key: 'pourM',      width: 70 },
        { label: 'Date aud.',  key: 'dateAud',    width: 55 },
        { label: 'Statut',     key: 'status',     width: 65 },
        { label: 'Soumission', key: 'soumission', width: 55 },
      ],
      lignes: demandes.map((d, i) => ({
        num:        i + 1,
        nom:        d.candidat?.nom       || '',
        prenom:     d.candidat?.prenom    || '',
        telephone:  d.candidat?.telephone || '',
        pourM:      d.pourM               || '',
        dateAud:    fmt(d.dateAudience),
        status:     d.status,
        soumission: fmt(d.createdDate),
      })),
    });

    const today = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="rapport_audiences_${today}.pdf"`);
    return res.send(pdf);
  } catch (err) {
    console.error('[DemandeAudience] exportAudiencesPDF:', err.message);
    return error(res, err.message || 'Erreur export PDF', 500);
  }
};

const transfererDemande = async (req, res) => {
  try {
    const demandeId = parseInt(req.params.id);
    const { direction_iddirection } = req.body;
    if (!direction_iddirection) return error(res, 'La direction cible est requise', 400);
    const actuelle = await DemandeAudience.findOne({ where: { iddemande: demandeId, del: 0 }, attributes: ['direction_iddirection'] });
    if (!actuelle) return error(res, 'Demande introuvable', 404);
    await assertAgitSurDirection(req, actuelle.direction_iddirection);
    const demande = await demandeAudienceService.transfererDemande(
      demandeId,
      direction_iddirection,
      req.user?.agentId ?? null,
      req.user?.username ?? null,
    );
    await auditService.log({
      agentId:  req.user?.agentId,
      agentNom: req.user?.username,
      action:   'AUDIENCE_TRANSFEREE',
      module:   'AUDIENCE',
      entityId: demandeId,
      details:  { objet: "Demande d'audience", nom: demande.candidat?.nom || null, prenom: demande.candidat?.prenom || null, direction_iddirection },
      ip: req.ip,
    });
    return success(res, demande, 'Demande transférée avec succès');
  } catch (err) {
    console.error('[DemandeAudience] transfererDemande:', err.message);
    return error(res, err.message, 400);
  }
};

module.exports = {
  createDemande,
  getMesDemandes,
  annulerDemande,
  getStats,
  getAllDemandes,
  updateStatut,
  updateDemande,
  transfererDemande,
  getFichier,
  exportAudiences,
  exportAudiencesPDF,
};
