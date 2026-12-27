// src/controllers/stage.controller.js
const stageService = require('../services/stage.service');
const { dispositionFichier } = require('../utils/contentDisposition.util');
const { updateAllStageStatuses } = require('../jobs/stageStatusJob');
const { success, error } = require('../utils/response.util');
const auditService = require('../services/audit.service');
const { Role, Permission } = require('../models');
const { Op } = require('sequelize');


// Rôles dont la portée d'ACTION (approuver/valider/rejeter/évaluer) ET de lecture
// n'est pas limitée à une direction (administration globale).
const ACTION_SYSTEM_ROLES = ['ADMIN', 'AGENT_RH', 'AGENT_FINANCIER', 'AGENT_COMMERCIAL'];

const getUserRoles = (user) =>
  (Array.isArray(user.roles) && user.roles.length) ? user.roles : (user.role ? [user.role] : []);

const getAgentContext = (user) => {
  const userRoles = getUserRoles(user);
  const hasSystemRole = userRoles.some(r => ACTION_SYSTEM_ROLES.includes(r));
  // Un rôle lectureGlobale (sous-admin) bypass aussi la restriction de direction pour les ACTIONS.
  // Les permissions (VALIDER, REJETER…) restent vérifiées normalement par authorizeAction/authorizeAnyAction.
  const hasLectureGlobaleRole = (Array.isArray(user.roles) ? user.roles : [])
    .some(r => r.lectureGlobale);
  return {
    agentId: user.agentId,
    isSystemRole: hasSystemRole || hasLectureGlobaleRole,
  };
};

/**
 * Un agent voit TOUS les stages (toutes directions) si :
 * - il a un rôle système (ADMIN, AGENT_RH, ...), OU
 * - il a un rôle marqué "lecture globale" qui a la permission Consulter sur le module STAGE.
 * Ce bypass ne s'applique qu'à la LECTURE — jamais aux actions (voir getAgentContext).
 */
const hasGlobalReadAccess = async (user, module) => {
  const userRoles = getUserRoles(user);
  if (userRoles.some(r => ACTION_SYSTEM_ROLES.includes(r))) return true;

  const roleIds = Array.isArray(user.roleIds) ? user.roleIds : (user.roleId ? [user.roleId] : []);
  if (!roleIds.length) return false;

  const count = await Role.count({
    where: { idrole: { [Op.in]: roleIds }, lectureGlobale: true, del: 0 },
    include: [{
      model: Permission,
      as: 'permissions',
      where: { module, action: 'CONSULTER', del: 0 },
      required: true,
    }],
  });
  return count > 0;
};

/**
 * Un agent peut AGIR sur tous les stages (toutes directions) pour une ou plusieurs actions
 * données si un de ses rôles "lecture globale" possède cette permission précise sur le module
 * (ex. Admin_RH avec lectureGlobale + VALIDER sur STAGE). Contrairement à hasGlobalReadAccess,
 * ceci porte sur des actions (pas seulement CONSULTER) — utilisé uniquement par les écrans
 * dédiés "Vue globale" pour ne jamais élargir la portée des rôles d'action classiques.
 */
const hasGlobalActionAccess = async (user, module, actions) => {
  const roleIds = Array.isArray(user.roleIds) ? user.roleIds : (user.roleId ? [user.roleId] : []);
  if (!roleIds.length) return false;

  const count = await Role.count({
    where: { idrole: { [Op.in]: roleIds }, lectureGlobale: true, del: 0 },
    include: [{
      model: Permission,
      as: 'permissions',
      where: { module, action: { [Op.in]: actions }, del: 0 },
      required: true,
    }],
  });
  return count > 0;
};

// =====================================================
// STAGES
// =====================================================

/**
 * Créer une demande de stage
 * POST /api/stages
 */
const createStage = async (req, res) => {
  try {
    const stage = await stageService.createStage(
      req.user.candidatId,
      req.body,
      req.files
    );
    return success(res, stage, 'Demande de stage créée avec succès', 201);
  } catch (err) {
    return error(res, err.message, 400);
  }
};

/**
 * Obtenir tous les stages (pour agents)
 * GET /api/stages
 */
// Actions de validation de stage pouvant être accordées globalement (toutes directions)
// à un rôle "lecture globale" (ex. Admin_RH), via les écrans dédiés "Vue globale".
// CREER est inclus pour joindre une convention ; ATTESTER pour joindre une attestation
// à un stage terminé hors de la direction du sous-admin.
const STAGE_GLOBAL_ACTIONS = ['APPROUVER', 'VALIDER', 'REJETER', 'CREER', 'ATTESTER'];

// Associe chaque action globale à LA SEULE transition de statut qu'elle autorise hors
// direction. Évite qu'une permission VALIDER accordée pour l'écran "Stage Approuvé"
// (joindre la convention = ACCEPTE) ne donne accidentellement accès à d'autres transitions
// gérées par le même endpoint (SUSPENDU, EN_COURS, ANNULE) sur des stages hors direction.
const STAGE_GLOBAL_ACTION_STATUS = { VALIDER: 'ACCEPTE', REJETER: 'REJETE' };

const getAllStages = async (req, res) => {
  try {
    // scope=direction : force le filtrage par direction même si l'agent a un rôle
    // "lecture globale" — utilisé par le menu d'action "Stage [DIRECTION]" pour ne
    // jamais mélanger les demandes hors direction avec les demandes actionnables.
    const forceDirectionScope = req.query.scope === 'direction';
    const isGlobalScope = req.query.scope === 'global';
    const isSystemRole = forceDirectionScope ? false : await hasGlobalReadAccess(req.user, 'STAGE');
    const isActionSystemRole = getAgentContext(req.user).isSystemRole
      || await hasGlobalActionAccess(req.user, 'STAGE', STAGE_GLOBAL_ACTIONS);
    const stages = await stageService.getAllStages(req.query, {
      agentId: req.user.agentId,
      isSystemRole,
      isActionSystemRole,
      // Sur l'écran "Vue globale", peutAgir ne doit refléter QUE l'accès global (sous-admin) —
      // jamais le fait que l'agent possède par ailleurs cette direction via un autre rôle
      // (ex. "Approbateur de stage"), sinon les permissions de ce rôle local "fuiteraient"
      // sur l'écran global au lieu de rester confinées à l'écran "Stage [DIRECTION]".
      ignoreOwnDirection: isGlobalScope,
    });
    return success(res, stages, 'Stages récupérés avec succès');
  } catch (err) {
    return error(res, err.message, 500);
  }
};

/**
 * Stages archivés (EXPIRE + sans parent)
 * GET /api/stages/archives
 */
const getStagesArchives = async (req, res) => {
  try {
    const isSystemRole = await hasGlobalReadAccess(req.user, 'STAGE');
    const archives = await stageService.getStagesArchives(req.query, {
      agentId: req.user.agentId,
      isSystemRole,
    });
    return success(res, archives, 'Archives récupérées avec succès');
  } catch (err) {
    return error(res, err.message, 500);
  }
};

/**
 * Obtenir les statistiques des stages
 * GET /api/stages/stats
 */
const getStagesStats = async (req, res) => {
  try {
    const stats = await stageService.getStagesStats();
    return success(res, stats, 'Statistiques des stages récupérées avec succès');
  } catch (err) {
    return error(res, err.message, 500);
  }
};

const getDomainesDistincts = async (req, res) => {
  try {
    const domaines = await stageService.getDomainesDistincts();
    return success(res, domaines, 'Domaines récupérés avec succès');
  } catch (err) {
    return error(res, err.message, 500);
  }
};

/**
 * Declencher manuellement la verification des statuts
 * POST /api/stages/check-status
 */
const checkAndUpdateStatuses = async (req, res) => {
  try {
    const result = await updateAllStageStatuses();
    return success(res, result, `Verification terminee: ${result.activated} active(s), ${result.expired} expire(s)`);
  } catch (err) {
    return error(res, err.message, 500);
  }
};

/**
 * Obtenir les stages du candidat connecté
 * GET /api/stages/mes-stages
 */
const getMesStages = async (req, res) => {
  try {
    const stages = await stageService.getStagesByCandidat(req.user.candidatId);
    return success(res, stages, 'Vos stages récupérés avec succès');
  } catch (err) {
    return error(res, err.message, 500);
  }
};

/**
 * Obtenir un stage par ID
 * GET /api/stages/:id
 */
const getStageById = async (req, res) => {
  try {
    const stage = await stageService.getStageById(req.params.id, await buildDocumentStageAccess(req.user));
    return success(res, stage, 'Stage récupéré avec succès');
  } catch (err) {
    return error(res, err.message, 404);
  }
};

/**
 * Mettre à jour le statut d'un stage (pour agents)
 * PUT /api/stages/:id/statut
 */
const updateStatusStage = async (req, res) => {
  try {
    // req.file contient la convention si uploade
    // req.user.agentId contient l'ID de l'agent connecte
    const agentId = req.user.agentId || null;
    const agentContext = getAgentContext(req.user);
    // Un rôle "lecture globale" avec VALIDER/REJETER (ex. Admin_RH) peut traiter un stage
    // hors de sa direction UNIQUEMENT pour la transition exacte associée à cette permission
    // (ACCEPTE pour VALIDER, REJETE pour REJETER) — c'est-à-dire exactement ce que fait
    // l'écran dédié "Stage Approuvé". Toute autre transition (SUSPENDU, EN_COURS, ANNULE)
    // reste soumise au contrôle de direction normal, même pour ce rôle.
    if (!agentContext.isSystemRole) {
      const requestedStatus = req.body.statusStage;
      const matchingAction = Object.keys(STAGE_GLOBAL_ACTION_STATUS)
        .find(action => STAGE_GLOBAL_ACTION_STATUS[action] === requestedStatus);
      if (matchingAction && await hasGlobalActionAccess(req.user, 'STAGE', [matchingAction])) {
        agentContext.isSystemRole = true;
      }
    }
    const stage = await stageService.updateStatusStage(req.params.id, req.body, req.file, agentId, agentContext);
    // Audit log
    const statusStage = req.body.statusStage;
    const actionMap = {
      ACCEPTE:                'STAGE_ACCEPTE',
      REJETE:                 'STAGE_REJETE',
      EN_COURS_DE_TRAITEMENT: 'STAGE_EN_TRAITEMENT',
    };
    await auditService.log({
      agentId:  req.user.agentId,
      agentNom: req.user.username,
      action:   actionMap[statusStage] || `STAGE_${statusStage}`,
      module:   'STAGE',
      entityId: parseInt(req.params.id),
      details: {
        objet: `Stage ${stage.typeStage === 'SOUTENANCE' ? 'soutenance' : 'perfectionnement'} — ${stage.domaineStage || ''}`,
        nom:    stage.candidat?.nom    || null,
        prenom: stage.candidat?.prenom || null,
        statusStage,
        motifRefus:          req.body.motifRefus          || null,
        dateDebutEffective:  req.body.dateDebutEffective  || null,
      },
      ip: req.ip,
    });
    return success(res, stage, 'Statut du stage mis à jour avec succès');
  } catch (err) {
    return error(res, err.message, 400);
  }
};

/**
 * Fusionner tous les documents d'un dossier de stage en un seul PDF
 * GET /api/stages/:id/documents/print-all
 */
const printAllStageDocuments = async (req, res) => {
  try {
    const mergedBuffer = await stageService.mergeStageDocuments(req.params.id, req.user);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="dossier_stage_${req.params.id}.pdf"`);
    res.send(mergedBuffer);
  } catch (err) {
    console.error('[printAllStageDocuments] Erreur:', err.message, err.stack);
    return error(res, err.message, 404);
  }
};

/**
 * Télécharger un document de stage (CV, CNIB, etc.)
 * GET /api/stages/:id/documents/:type
 */
const downloadStageDocument = async (req, res) => {
  try {
    const document = await stageService.downloadStageDocument(
      req.params.id,
      req.params.type,
      await buildDocumentStageAccess(req.user)
    );

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', dispositionFichier('attachment', document.filename));
    res.send(document.buffer);
  } catch (err) {
    return error(res, err.message, 404);
  }
};

/**
 * Telecharger la convention de stage
 * GET /api/stages/:id/convention
 */
const downloadConventionStage = async (req, res) => {
  try {
    const document = await stageService.downloadConventionStage(req.params.id, await buildDocumentStageAccess(req.user));

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', dispositionFichier('attachment', document.filename));
    res.send(document.buffer);
  } catch (err) {
    return error(res, err.message, 404);
  }
};

const remplacerConventionStage = async (req, res) => {
  try {
    const agentId = req.user.agentId || null;
    // Un agent ne remplace la convention que d'un stage de sa direction (sauf accès global CREER)
    const agentContext = getAgentContext(req.user);
    if (!agentContext.isSystemRole && await hasGlobalActionAccess(req.user, req.permissionModule || 'STAGE', ['CREER'])) {
      agentContext.isSystemRole = true;
    }
    const doc = await stageService.remplacerConventionStage(req.params.id, agentId, req.file, agentContext);
    await auditService.log({
      userId: req.user.id,
      action: 'REMPLACER_CONVENTION',
      entity: 'stage',
      entityId: req.params.id,
      details: { filename: doc.document_filename },
      ipAddress: req.ip,
    });
    return success(res, { iddocument: doc.iddocument }, 'Convention remplacée avec succès');
  } catch (err) {
    return error(res, err.message, 400);
  }
};

// =====================================================
// SUIVI DES STAGES
// =====================================================

/**
 * Stages en cours ou suspendus avec durée cumulée : admin et rôles à lecture globale sur SUIVI_STAGE → tous ;
 * agent → ceux de ses directions
 * GET /api/stages/suivi
 */
const getStagesSuivi = async (req, res) => {
  try {
    const stages = await stageService.getStagesSuivi(req.query, {
      agentId: req.user.agentId,
      isSystemRole: await hasGlobalReadAccess(req.user, 'SUIVI_STAGE'),
    });
    return success(res, stages, 'Suivi des stages récupéré avec succès');
  } catch (err) {
    return error(res, err.message, 500);
  }
};

// =====================================================
// RENOUVELLEMENTS
// =====================================================


/**
 * Obtenir tous les renouvellements (pour agents)
 * GET /api/stages/renouvellements
 */
const getAllRenouvellements = async (req, res) => {
  try {
    // Même portée que la liste des stages : rôle système / lecture globale → toutes les
    // directions, sinon uniquement les directions de l'agent.
    // scope=direction (écran agent, comme « Stage [DIRECTION] ») : toujours limité aux
    // directions de l'agent, même avec un rôle lecture globale.
    const isSystemRole = req.query.scope === 'direction' ? false : await hasGlobalReadAccess(req.user, 'RENOUVELLEMENT');
    const isActionSystemRole = getAgentContext(req.user).isSystemRole
      || await hasGlobalActionAccess(req.user, 'RENOUVELLEMENT', STAGE_GLOBAL_ACTIONS);
    const renouvellements = await stageService.getAllRenouvellements(req.query, {
      agentId: req.user.agentId,
      isSystemRole,
      isActionSystemRole,
    });
    return success(res, renouvellements, 'Renouvellements récupérés avec succès');
  } catch (err) {
    console.error('[getAllRenouvellements] ERREUR:', err.message);
    return error(res, err.message, 500);
  }
};

/**
 * Évaluer un renouvellement (pour agents)
 * PUT /api/stages/renouvellements/:id/evaluer
 */
const approuverRenouvellement = async (req, res) => {
  try {
    const agentContext = getAgentContext(req.user);
    // Un rôle "lecture globale" avec APPROUVER sur RENOUVELLEMENT peut approuver hors de sa direction
    if (!agentContext.isSystemRole && await hasGlobalActionAccess(req.user, 'RENOUVELLEMENT', ['APPROUVER'])) {
      agentContext.isSystemRole = true;
    }
    const renouvellement = await stageService.approuverRenouvellement(req.params.id, agentContext);
    await auditService.log({
      agentId:  req.user.agentId,
      agentNom: req.user.username,
      action:   'RENOUVELLEMENT_APPROUVE',
      module:   'STAGE',
      entityId: parseInt(req.params.id),
      details:  { objet: 'Approbation demande de renouvellement de stage' },
      ip: req.ip,
    });
    return success(res, renouvellement, 'Renouvellement approuvé avec succès');
  } catch (err) {
    return error(res, err.message, 400);
  }
};

const evaluateRenouvellement = async (req, res) => {
  try {
    const agentContext = getAgentContext(req.user);
    // L'administration (ADMIN) peut accepter dès EN_ATTENTE, comme pour une demande de stage
    agentContext.isAdmin = getUserRoles(req.user).includes('ADMIN');
    // Comme pour les stages : VALIDER global → accepter hors direction, REJETER global → rejeter
    const matchingAction = Object.keys(STAGE_GLOBAL_ACTION_STATUS)
      .find(action => STAGE_GLOBAL_ACTION_STATUS[action] === req.body.statusRenouvellement);
    if (!agentContext.isSystemRole && matchingAction
        && await hasGlobalActionAccess(req.user, 'RENOUVELLEMENT', [matchingAction])) {
      agentContext.isSystemRole = true;
    }
    const renouvellement = await stageService.evaluateRenouvellement(req.params.id, req.body, agentContext, req.file);
    const statut = req.body.statut || req.body.statusRenouvellement;
    await auditService.log({
      agentId:  req.user.agentId,
      agentNom: req.user.username,
      action:   statut === 'ACCEPTE' ? 'RENOUVELLEMENT_ACCEPTE' : 'RENOUVELLEMENT_REJETE',
      module:   'STAGE',
      entityId: parseInt(req.params.id),
      details:  {
        objet:  'Demande de renouvellement de stage',
        nom:    renouvellement.stageNouveau?.candidat?.nom    || null,
        prenom: renouvellement.stageNouveau?.candidat?.prenom || null,
        statut,
        motifRefus: req.body.motifRefus || null,
      },
      ip: req.ip,
    });
    return success(res, renouvellement, 'Renouvellement évalué avec succès');
  } catch (err) {
    return error(res, err.message, 400);
  }
};

/**
 * Télécharger la lettre de demande de renouvellement
 * GET /api/stages/renouvellements/:id/lettre
 */
const downloadLettreRenouvellement = async (req, res) => {
  try {
    const document = await stageService.downloadLettreRenouvellement(req.params.id);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', dispositionFichier('attachment', document.filename));
    res.send(document.buffer);
  } catch (err) {
    return error(res, err.message, 404);
  }
};

/**
 * Télécharger la convention du stage en cours (copiée dans le renouvellement)
 * GET /api/stages/renouvellements/:id/convention
 */
const downloadConventionRenouvellement = async (req, res) => {
  try {
    const document = await stageService.downloadConventionRenouvellement(req.params.id);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', dispositionFichier('attachment', document.filename));
    res.send(document.buffer);
  } catch (err) {
    return error(res, err.message, 404);
  }
};

/**
 * Télécharger la convention de la demande de stage rattachée au renouvellement (stage actuel)
 * GET /api/stages/renouvellements/:id/convention-demande
 */
const downloadConventionDemandeRenouvellement = async (req, res) => {
  try {
    const document = await stageService.downloadConventionDemandeRenouvellement(req.params.id);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', dispositionFichier('attachment', document.filename));
    res.send(document.buffer);
  } catch (err) {
    return error(res, err.message, 404);
  }
};

// =====================================================
// RAPPORTS
// =====================================================

/**
 * Créer un rapport de stage
 * POST /api/stages/rapports
 */
const createRapport = async (req, res) => {
  try {
    if (!req.file) {
      return error(res, 'Le fichier PDF du rapport est requis', 400);
    }
    
    // Point d'entrée unique du rapport : même règle que POST /api/candidat/stages/:id/rapport
    // (un rapport par chaîne stage + renouvellements, après la fin du dernier stage ou sur
    // autorisation de l'administration).
    const candidatService = require('../services/candidat.service');
    const rapport = await candidatService.soumettreRapportStage(
      req.user.candidatId,
      req.body.stage_idstage,
      req.body,
      req.file
    );
    return success(res, rapport, 'Rapport de stage soumis avec succès', 201);
  } catch (err) {
    return error(res, err.message, 400);
  }
};

/**
 * Obtenir tous les rapports (pour agents)
 * GET /api/stages/rapports
 */
const getAllRapports = async (req, res) => {
  try {
    const rapports = await stageService.getAllRapports(req.query);
    return success(res, rapports, 'Rapports récupérés avec succès');
  } catch (err) {
    return error(res, err.message, 500);
  }
};

/**
 * Obtenir un rapport par ID
 * GET /api/stages/rapports/:id
 */
const getRapportById = async (req, res) => {
  try {
    const rapport = await stageService.getRapportById(req.params.id, await buildDocumentStageAccess(req.user));
    return success(res, rapport, 'Rapport récupéré avec succès');
  } catch (err) {
    return error(res, err.message, 404);
  }
};

/**
 * Évaluer un rapport (pour agents)
 * PUT /api/stages/rapports/:id/evaluer
 */
/**
 * Supprimer un rapport de stage (ADMIN) — DELETE /api/stages/rapports/:id, motif facultatif.
 */
const supprimerRapport = async (req, res) => {
  try {
    const motif = (req.body?.motif || '').trim() || null;
    const resultat = await stageService.supprimerRapport(parseInt(req.params.id, 10), motif);
    await auditService.log({
      agentId: req.user.agentId,
      agentNom: req.user.username,
      action: 'RAPPORT_SUPPRIME',
      module: 'STAGE',
      entityId: resultat.idrapport,
      details: { objet: 'Rapport de stage', stageId: resultat.stageId, motif, attestationsRetirees: resultat.attestationsRetirees },
      ip: req.ip,
    });
    return success(res, resultat, 'Rapport supprimé');
  } catch (err) {
    return error(res, err.message, err.message === 'Rapport non trouvé' ? 404 : 400);
  }
};

const evaluateRapport = async (req, res) => {
  try {
    const agentContext = getAgentContext(req.user);
    // Un rôle "lecture globale" avec VALIDER/REJETER sur STAGE (ex. sous-admin "Stage Terminé")
    // peut évaluer un rapport hors de sa direction, au même titre qu'il peut accepter/rejeter
    // un stage sur l'écran "Stage Approuvé".
    if (!agentContext.isSystemRole && await hasGlobalActionAccess(req.user, 'STAGE', ['VALIDER', 'REJETER'])) {
      agentContext.isSystemRole = true;
    }
    const rapport = await stageService.evaluateRapport(
      req.params.id,
      req.body,
      req.user.username,
      agentContext
    );
    const statutRapport = req.body.statutRapport || req.body.statusRapport;
    await auditService.log({
      agentId:  req.user.agentId,
      agentNom: req.user.username,
      action:   statutRapport === 'VALIDE' ? 'RAPPORT_VALIDE' : 'RAPPORT_REJETE',
      module:   'STAGE',
      entityId: parseInt(req.params.id),
      details:  {
        objet:  'Rapport de stage',
        nom:    rapport.stage?.candidat?.nom    || null,
        prenom: rapport.stage?.candidat?.prenom || null,
        statutRapport,
        motifRefus: req.body.motifRefus || null,
      },
      ip: req.ip,
    });
    return success(res, rapport, 'Rapport évalué avec succès');
  } catch (err) {
    return error(res, err.message, 400);
  }
};

/**
 * Télécharger le PDF d'un rapport
 * GET /api/stages/rapports/:id/download
 */
const downloadRapport = async (req, res) => {
  try {
    const document = await stageService.downloadRapport(req.params.id, await buildDocumentStageAccess(req.user));
    
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', dispositionFichier('attachment', document.filename));
    res.send(document.buffer);
  } catch (err) {
    return error(res, err.message, 404);
  }
};

// =====================================================
// DOCUMENTS (Conventions / Attestations)
// =====================================================

/**
 * Créer un document de stage (pour agents)
 * POST /api/stages/documents
 * Garde : authorizeAnyAction('STAGE', ['CREER', 'ATTESTER'])
 * - CREER  → conventions ET attestations
 * - ATTESTER → attestations uniquement (rapport VALIDE requis par le service)
 */
const createDocumentStage = async (req, res) => {
  try {
    if (!req.file) {
      return error(res, 'Le fichier PDF est requis', 400);
    }

    // Un agent avec uniquement ATTESTER ne peut pas joindre une convention
    if (req.body.typeDocument === 'CONVENTION') {
      const userRoles = getUserRoles(req.user);
      const isAdmin = userRoles.some(r => ACTION_SYSTEM_ROLES.includes(r));
      if (!isAdmin) {
        const roleIds = Array.isArray(req.user.roleIds)
          ? req.user.roleIds
          : (req.user.roleId ? [req.user.roleId] : []);
        const hasCreer = await Permission.count({
          where: { role_idrole: { [Op.in]: roleIds }, module: 'STAGE', action: 'CREER', del: 0 },
        });
        if (!hasCreer) {
          return error(res, 'Permission STAGE / CREER requise pour joindre une convention', 403);
        }
      }
    }

    const agentContext = getAgentContext(req.user);
    if (!agentContext.isSystemRole && await hasGlobalActionAccess(req.user, 'STAGE', ['CREER', 'ATTESTER'])) {
      agentContext.isSystemRole = true;
    }

    const agentId = req.user.agentId || null;
    const document = await stageService.createDocumentStage(agentId, req.body, req.file, agentContext);
    return success(res, document, 'Document créé avec succès', 201);
  } catch (err) {
    return error(res, err.message, 400);
  }
};

/**
 * Contexte d'accès en lecture aux documents_stage (IDOR) :
 * - ADMIN → accès global
 * - CANDIDAT (sans compte agent) → uniquement ses propres stages
 * - Agent → permission sur le module STAGE requise, puis cloisonnement par direction
 *   sauf rôle système / lecture globale (hasGlobalReadAccess)
 * Retourne null si l'utilisateur n'a pas accès au module STAGE.
 */
const buildDocumentStageAccess = async (user) => {
  const userRoles = getUserRoles(user);
  if (userRoles.includes('ADMIN')) return { agentContext: { agentId: user.agentId, isSystemRole: true } };
  if (userRoles.includes('CANDIDAT') && !user.agentId) return { candidatId: user.candidatId || null };

  const roleIds = Array.isArray(user.roleIds) && user.roleIds.length
    ? user.roleIds
    : (user.roleId ? [user.roleId] : []);
  if (!roleIds.length) return null;
  // STAGE ou RENOUVELLEMENT : un stage de renouvellement se consulte avec l'un ou l'autre module
  const hasModule = await Permission.count({
    where: { role_idrole: { [Op.in]: roleIds }, module: { [Op.in]: ['STAGE', 'RENOUVELLEMENT'] }, del: 0 },
  });
  if (!hasModule) return null;

  const agentContext = getAgentContext(user);
  if (!agentContext.isSystemRole
    && (await hasGlobalReadAccess(user, 'STAGE') || await hasGlobalReadAccess(user, 'RENOUVELLEMENT'))) {
    agentContext.isSystemRole = true;
  }
  return { agentContext };
};

/**
 * Obtenir un document de stage par ID
 * GET /api/stages/documents/:id
 */
const getDocumentStageById = async (req, res) => {
  try {
    const access = await buildDocumentStageAccess(req.user);
    if (!access) return error(res, 'Accès refusé : permissions insuffisantes', 403);
    const document = await stageService.getDocumentStageById(req.params.id, access);
    return success(res, document, 'Document récupéré avec succès');
  } catch (err) {
    return error(res, err.message, 404);
  }
};

/**
 * Télécharger un document de stage
 * GET /api/stages/documents/:id/download
 */
const downloadDocumentStage = async (req, res) => {
  try {
    const access = await buildDocumentStageAccess(req.user);
    if (!access) return error(res, 'Accès refusé : permissions insuffisantes', 403);
    const document = await stageService.downloadDocumentStage(req.params.id, access);
    
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', dispositionFichier('attachment', document.filename));
    res.send(document.buffer);
  } catch (err) {
    return error(res, err.message, 404);
  }
};

// ── Exports Excel / PDF de la liste des stages ─────────────────
// Les compteurs suivent les règles du tableau de bord : les demandes ne comptent
// que les stages racines (pas les renouvellements) ; une demande n'est acceptée
// que lorsque sa convention est jointe (accepté, en cours, suspendu, expiré,
// rapport soumis, terminé) — « En cours de programmation » n'en fait pas partie.
const STATUTS_EXPORT_ACCEPTES = ['ACCEPTE', 'EN_COURS', 'SUSPENDU', 'EXPIRE', 'RAPPORT_SOUMIS', 'TERMINE'];
const STATUTS_EXPORT_A_EXAMINER = ['EN_ATTENTE', 'EN_COURS_DE_TRAITEMENT'];
const LIBELLES_TYPE_STAGE = { SOUTENANCE: 'Soutenance', PERFECTIONNEMENT: 'Perfectionnement' };

const chargerStagesExport = async (query) => {
  const { Stage, Candidat, Direction } = require('../models');
  const where = { del: 0 };
  if (query.statusStage) where.statusStage = query.statusStage;
  if (query.typeStage)   where.typeStage   = query.typeStage;
  return Stage.findAll({
    where,
    include: [
      { model: Candidat,  as: 'candidat',  attributes: ['nom', 'prenom', 'email', 'telephone'], required: false },
      { model: Direction, as: 'direction', attributes: ['nom', 'accronyme'],                     required: false },
    ],
    // Colonnes utiles seulement : pas les pièces stockées en base (BLOB)
    attributes: [
      'idstage', 'stage_parent_idstage', 'typeStage', 'typeEtablissement', 'niveau', 'domaineStage',
      'dureeStage', 'dateDebutSouhaitee', 'dateDebutEffective', 'dateFinEffective',
      'statusStage', 'motifRefus', 'createdDate',
    ],
    order: [['createdDate', 'DESC']],
  });
};

const statistiquesExportStages = (stages) => {
  const { calcParMois, calcParStatut, calcParDirection } = require('../services/pdf.service');
  const demandes = stages.filter(s => !s.stage_parent_idstage);
  const compter = (statuts) => demandes.filter(s => statuts.includes(s.statusStage)).length;
  return {
    statsCards: [
      { label: 'Demandes de stage',             val: demandes.length,                     color: '#0f172a' },
      { label: 'À examiner',                    val: compter(STATUTS_EXPORT_A_EXAMINER), color: '#f59e0b' },
      { label: 'Acceptées (convention jointe)', val: compter(STATUTS_EXPORT_ACCEPTES),   color: '#16a34a' },
      { label: 'Rejetées',                      val: compter(['REJETE']),                color: '#dc2626' },
    ],
    parStatut:    calcParStatut(demandes, 'statusStage'),
    parDirection: calcParDirection(demandes),
    parMois:      calcParMois(demandes, 'createdDate'),
  };
};

const fmtDateExport = (d) => (d ? new Date(d).toLocaleDateString('fr-FR') : '');
const libelleTypeStage = (t) => LIBELLES_TYPE_STAGE[t] || t || '';

/**
 * Exporter les stages en Excel (.xlsx) — mise en forme, police et
 * graphiques ne sont pas possibles en CSV, d'où le passage à un vrai
 * classeur Excel.
 * GET /api/stages/export
 */
const exportStages = async (req, res) => {
  try {
    const { genererRapportExcel } = require('../services/excel.service');
    const stages = await chargerStagesExport(req.query);

    const excelBuffer = await genererRapportExcel({
      titre: 'Rapport des Demandes de Stage',
      module: 'STAGES',
      ...statistiquesExportStages(stages),
      colonnes: [
        { label: 'N°',                    key: 'num',               width: 30 },
        { label: 'Nom',                   key: 'nom',               width: 90 },
        { label: 'Prénom',                key: 'prenom',            width: 90 },
        { label: 'Email',                 key: 'email',             width: 140 },
        { label: 'Téléphone',             key: 'telephone',         width: 80 },
        { label: 'Type stage',            key: 'typeStage',         width: 90 },
        { label: 'Établissement',         key: 'typeEtablissement', width: 70 },
        { label: 'Niveau',                key: 'niveau',            width: 60 },
        { label: 'Direction',             key: 'direction',         width: 60 },
        { label: 'Domaine',               key: 'domaine',           width: 130 },
        { label: 'Durée (mois)',          key: 'duree',             width: 60 },
        { label: 'Date soumission',       key: 'dateSoumission',    width: 70 },
        { label: 'Date début souhaitée',  key: 'dateDebut',         width: 80 },
        { label: 'Date début effective',  key: 'dateDebutEff',      width: 80 },
        { label: 'Date fin effective',    key: 'dateFinEff',        width: 80 },
        { label: 'Statut',                key: 'statusStage',       width: 90 },
        { label: 'Motif refus',           key: 'motifRefus',        width: 200 },
        { label: 'Renouvellement',        key: 'renouvellement',    width: 60 },
      ],
      lignes: stages.map((s, i) => ({
        num:               i + 1,
        nom:               s.candidat?.nom        || '',
        prenom:            s.candidat?.prenom     || '',
        email:             s.candidat?.email      || '',
        telephone:         s.candidat?.telephone  || '',
        typeStage:         libelleTypeStage(s.typeStage),
        typeEtablissement: s.typeEtablissement    || '',
        niveau:            s.niveau               || '',
        direction:         s.direction?.accronyme || s.direction?.nom || '',
        domaine:           s.domaineStage         || '',
        duree:             s.dureeStage           || '',
        dateSoumission:    fmtDateExport(s.createdDate),
        dateDebut:         fmtDateExport(s.dateDebutSouhaitee),
        dateDebutEff:      fmtDateExport(s.dateDebutEffective),
        dateFinEff:        fmtDateExport(s.dateFinEffective),
        statusStage:       s.statusStage          || '',
        motifRefus:        s.motifRefus           || '',
        renouvellement:    s.stage_parent_idstage ? 'Oui' : 'Non',
      })),
    });

    const today = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="stages_${today}.xlsx"`);
    return res.send(Buffer.from(excelBuffer));
  } catch (err) {
    return error(res, err.message, 500);
  }
};

const exportStagesPDF = async (req, res) => {
  try {
    const { genererRapportPDF } = require('../services/pdf.service');
    // Mêmes filtres que l'export Excel (statut, type)
    const stages = await chargerStagesExport(req.query);

    const pdf = await genererRapportPDF({
      titre:        'Rapport des Demandes de Stage',
      module:       'STAGES',
      ...statistiquesExportStages(stages),
      // Largeurs : 495 pt au total (zone imprimable A4).
      colonnes: [
        { label: 'N°',          key: 'num',         width: 24 },
        { label: 'Nom',         key: 'nom',         width: 60 },
        { label: 'Prénom',      key: 'prenom',      width: 58 },
        { label: 'Type',        key: 'typeStage',   width: 66 },
        { label: 'Domaine',     key: 'domaine',     width: 76 },
        { label: 'Durée',       key: 'duree',       width: 30 },
        { label: 'Dép. souh.',  key: 'dateDebut',   width: 50 },
        { label: 'Statut',      key: 'statusStage', width: 81 },
        { label: 'Soumission',  key: 'soumission',  width: 50 },
      ],
      lignes: stages.map((s, i) => ({
        num:         i + 1,
        nom:         s.candidat?.nom     || '',
        prenom:      s.candidat?.prenom  || '',
        typeStage:   s.stage_parent_idstage ? 'Renouvellement' : libelleTypeStage(s.typeStage),
        domaine:     s.domaineStage      || '',
        duree:       s.dureeStage ? `${s.dureeStage} mois` : '',
        dateDebut:   fmtDateExport(s.dateDebutSouhaitee),
        statusStage: s.statusStage,
        soumission:  fmtDateExport(s.createdDate),
      })),
    });

    const today = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="rapport_stages_${today}.pdf"`);
    return res.send(pdf);
  } catch (err) {
    console.error('[Stage] exportStagesPDF:', err.message);
    return error(res, err.message || 'Erreur export PDF', 500);
  }
};

/**
 * Modifier un stage (dates effectives, commentaire)
 * PUT /api/stages/:id
 */
const updateStage = async (req, res) => {
  try {
    const agentContext = getAgentContext(req.user);
    // Accès global (rôle « lecture globale » avec MODIFIER) : pas de cloisonnement par direction
    // pour les dates — l'affectation direction/service reste réservée aux rôles système.
    const accesGlobalModifier = !agentContext.isSystemRole && await hasGlobalActionAccess(req.user, req.permissionModule || 'STAGE', ['MODIFIER']);
    const stage = await stageService.updateStage(req.params.id, req.body,
      accesGlobalModifier ? { ...agentContext, isSystemRole: true, accesGlobalModifier: true } : agentContext);
    return success(res, stage, 'Stage modifié avec succès');
  } catch (err) {
    return error(res, err.message, 400);
  }
};

/**
 * Transférer un stage vers une autre direction
 * PUT /api/stages/:id/transferer
 * Requiert permission TRANSFERER sur STAGE + propriété de la direction d'origine
 * (sauf rôle système / lecture-globale avec accès global sur cette action).
 */
const transfererStage = async (req, res) => {
  try {
    const agentContext = getAgentContext(req.user);
    if (!agentContext.isSystemRole && await hasGlobalActionAccess(req.user, 'STAGE', ['TRANSFERER'])) {
      agentContext.isSystemRole = true;
    }
    const stage = await stageService.transfererStage(req.params.id, req.body.direction_iddirection, agentContext);
    return success(res, stage, 'Stage transféré avec succès');
  } catch (err) {
    return error(res, err.message, 400);
  }
};

/**
 * Remplacer un document signalé comme non conforme sur une demande rejetée
 * PUT /api/stages/:id/documents/:type
 * @access Private (CANDIDAT — propriétaire du stage)
 */
const remplacerDocumentStage = async (req, res) => {
  try {
    const stage = await stageService.remplacerDocumentStage(
      req.params.id,
      req.params.type,
      req.file,
      req.user.candidatId
    );
    return success(res, stage, 'Document remplacé avec succès');
  } catch (err) {
    return error(res, err.message, 400);
  }
};

/**
 * Exiger le remplacement d'un ou plusieurs documents sur une demande de stage,
 * sans la rejeter — la demande garde son statut courant.
 * PUT /api/stages/:id/exiger-document
 * @access Private (AGENT — direction propriétaire du stage)
 */
const exigerDocuments = async (req, res) => {
  try {
    const types = Array.isArray(req.body.types)
      ? req.body.types
      : (req.body.types || '').split(',').map((t) => t.trim()).filter(Boolean);

    const stage = await stageService.exigerDocuments(req.params.id, types, getAgentContext(req.user));

    await auditService.log({
      agentId:  req.user.agentId,
      agentNom: req.user.username,
      action:   'STAGE_DOCUMENT_EXIGE',
      module:   'STAGE',
      entityId: Number(req.params.id),
      details:  {
        objet:  'Demande de stage',
        nom:    stage.candidat?.nom    || null,
        prenom: stage.candidat?.prenom || null,
        types,
      },
      ip:       req.ip,
    });

    return success(res, stage, 'Remplacement de document exigé avec succès');
  } catch (err) {
    return error(res, err.message, 400);
  }
};

/**
 * Resoumettre une demande de stage rejetée (après remplacement des documents non conformes)
 * PUT /api/stages/:id/resoumettre
 * @access Private (CANDIDAT — propriétaire du stage)
 */
const resoumettreStage = async (req, res) => {
  try {
    const stage = await stageService.resoumettreStage(req.params.id, req.user.candidatId);
    return success(res, stage, 'Demande resoumise avec succès');
  } catch (err) {
    return error(res, err.message, 400);
  }
};

/**
 * Supprimer un stage (soft delete)
 * DELETE /api/stages/:id
 */
const deleteStage = async (req, res) => {
  try {
    const result = await stageService.deleteStage(req.params.id, req.user.username || 'Admin');
    await auditService.log({
      agentId:  req.user.agentId,
      agentNom: req.user.username,
      action:   'STAGE_SUPPRIME',
      module:   'STAGE',
      entityId: parseInt(req.params.id),
      details:  { objet: 'Suppression d\'une demande de stage', stagesSupprimes: result.stagesSupprimes },
      ip: req.ip,
    });
    return success(res, result, 'Stage supprimé avec succès');
  } catch (err) {
    return error(res, err.message, 400);
  }
};

/**
 * Suppression définitive d'un stage (irréversible)
 * DELETE /api/stages/:id/permanent
 */
const hardDeleteStage = async (req, res) => {
  try {
    const result = await stageService.hardDeleteStage(req.params.id);
    await auditService.log({
      action: 'STAGE_SUPPRIME_DEFINITIF',
      module: 'STAGE',
      targetId: req.params.id,
      userId: req.user?.id,
      details: `Suppression définitive du stage #${req.params.id}`,
    });
    return success(res, result, 'Stage supprimé définitivement');
  } catch (err) {
    return error(res, err.message, 400);
  }
};

const rouvrirRenouvellement = async (req, res) => {
  try {
    const result = await stageService.rouvrirRenouvellement(req.params.id);
    return success(res, result, 'Renouvellement rouvert avec succès');
  } catch (err) {
    return error(res, err.message, 400);
  }
};

const expirerRenouvellement = async (req, res) => {
  try {
    const agentCtx = req.user?.agentId
      ? { id: req.user.agentId, nom: req.user.nom || req.user.username, prenom: req.user.prenom || '' }
      : null;
    const result = await stageService.expirerRenouvellement(req.params.id, agentCtx);
    return success(res, result, 'Renouvellement marqué expiré');
  } catch (err) {
    return error(res, err.message, 400);
  }
};

const annulerApprobationRenouvellement = async (req, res) => {
  try {
    const result = await stageService.annulerApprobationRenouvellement(req.params.id, req.user);
    await auditService.log({
      agentId:  req.user.agentId,
      agentNom: req.user.username,
      action:   'RENOUVELLEMENT_APPROBATION_ANNULEE',
      module:   'STAGE',
      entityId: parseInt(req.params.id),
      details:  { objet: 'Annulation de l\'approbation du renouvellement' },
      ip: req.ip,
    });
    return success(res, result, 'Approbation annulée avec succès');
  } catch (err) {
    return error(res, err.message, 400);
  }
};

const supprimerRenouvellement = async (req, res) => {
  try {
    await stageService.supprimerRenouvellement(req.params.id, req.user);
    await auditService.log({
      agentId:  req.user.agentId,
      agentNom: req.user.username,
      action:   'RENOUVELLEMENT_SUPPRIME',
      module:   'STAGE',
      entityId: parseInt(req.params.id),
      details:  { objet: 'Suppression demande de renouvellement' },
      ip: req.ip,
    });
    return success(res, null, 'Renouvellement supprimé avec succès');
  } catch (err) {
    return error(res, err.message, 400);
  }
};

// =====================================================
// APPROBATION DE STAGE
// =====================================================

/**
 * Approuver un stage (EN_ATTENTE → PROGRAMMATION_EN_COURS)
 * PUT /api/stages/:id/approuver
 */
const approuverStage = async (req, res) => {
  try {
    const stage = await stageService.approuverStage(
      req.params.id,
      req.user.username,
      getAgentContext(req.user),
      req.body.dateDebutProposee || null,
      req.body.nomMaitreStage || null
    );
    await auditService.log({
      agentId:  req.user.agentId,
      agentNom: req.user.username,
      action:   'STAGE_APPROUVE',
      module:   'STAGE',
      entityId: parseInt(req.params.id),
      details:  {
        objet:  'Demande de stage',
        nom:    stage.candidat?.nom    || null,
        prenom: stage.candidat?.prenom || null,
        statusStage: 'PROGRAMMATION_EN_COURS',
        dateDebutProposee: req.body.dateDebutProposee || null,
        nomMaitreStage: req.body.nomMaitreStage || null,
      },
      ip: req.ip,
    });
    return success(res, stage, 'Stage approuvé avec succès');
  } catch (err) {
    return error(res, err.message, 400);
  }
};

/**
 * Ramener une demande « En cours de programmation » au statut « En traitement » (ADMIN)
 * PUT /api/stages/:id/annuler-approbation
 */
const annulerApprobationStage = async (req, res) => {
  try {
    const stage = await stageService.annulerApprobationStage(parseInt(req.params.id));
    await auditService.log({
      agentId:  req.user.agentId,
      agentNom: req.user.username,
      action:   'STAGE_APPROBATION_ANNULEE',
      module:   'STAGE',
      entityId: parseInt(req.params.id),
      details:  { objet: 'Demande de stage', ancienStatut: 'PROGRAMMATION_EN_COURS', nouveauStatut: 'EN_COURS_DE_TRAITEMENT' },
      ip: req.ip,
    });
    return success(res, stage, 'La demande est revenue « En traitement »');
  } catch (err) {
    return error(res, err.message, 400);
  }
};

// =====================================================
// AUTORISATION DE RENOUVELLEMENT
// =====================================================

/**
 * Accorder une autorisation de renouvellement pour un stage terminé/expiré
 * PUT /api/stages/:id/autoriser-renouvellement
 */
/**
 * Autoriser la soumission anticipée du rapport (avant la fin du dernier stage de la chaîne)
 * PUT /api/stages/:id/autoriser-rapport
 */
const autoriserRapport = async (req, res) => {
  try {
    const agentContext = getAgentContext(req.user);
    if (!agentContext.isSystemRole && await hasGlobalActionAccess(req.user, 'STAGE', ['VALIDER'])) {
      agentContext.isSystemRole = true;
    }
    const autorisation = await stageService.autoriserRapportStage(req.params.id, req.user.agentId, agentContext);
    await auditService.log({
      agentId:  req.user.agentId,
      agentNom: req.user.username,
      action:   'STAGE_RAPPORT_AUTORISE',
      module:   'STAGE',
      entityId: parseInt(req.params.id),
      details:  {
        objet:  'Autorisation de soumission anticipée du rapport de stage',
        nom:    autorisation.candidat?.nom    || null,
        prenom: autorisation.candidat?.prenom || null,
        expiresAt: autorisation.expiresAt,
      },
      ip: req.ip,
    });
    return success(res, autorisation, 'Autorisation de rapport accordée (7 jours)');
  } catch (err) {
    return error(res, err.message, 400);
  }
};

const autoriserRenouvellement = async (req, res) => {
  try {
    const autorisation = await stageService.autoriserRenouvellementStage(
      req.params.id,
      req.user.agentId
    );
    await auditService.log({
      agentId:  req.user.agentId,
      agentNom: req.user.username,
      action:   'STAGE_RENOUVELLEMENT_AUTORISE',
      module:   'STAGE',
      entityId: parseInt(req.params.id),
      details:  {
        objet:  'Autorisation de renouvellement de stage',
        nom:    autorisation.candidat?.nom    || null,
        prenom: autorisation.candidat?.prenom || null,
        expiresAt: autorisation.expiresAt,
      },
      ip: req.ip,
    });
    return success(res, autorisation, 'Autorisation de renouvellement accordée (7 jours)');
  } catch (err) {
    return error(res, err.message, 400);
  }
};

// =====================================================
// DEMANDES DE MODIFICATION
// =====================================================

/**
 * Créer une demande de modification (candidat)
 * POST /api/stages/:id/demandes-modification
 */
const createDemandeModification = async (req, res) => {
  try {
    const demande = await stageService.createDemandeModification(
      req.user.candidatId,
      req.params.id,
      req.body,
      req.files
    );
    return success(res, demande, 'Demande de modification soumise avec succès', 201);
  } catch (err) {
    return error(res, err.message, 400);
  }
};

/**
 * Annuler sa propre demande de modification (candidat), tant qu'elle est EN_ATTENTE
 * PUT /api/stages/demandes-modification/:id/annuler
 */
const annulerDemandeModification = async (req, res) => {
  try {
    const demande = await stageService.annulerDemandeModification(
      req.user.candidatId,
      req.params.id
    );
    return success(res, demande, 'Demande de modification annulée avec succès');
  } catch (err) {
    return error(res, err.message, 400);
  }
};

/**
 * Télécharger un fichier joint d'une demande de modification
 * (justification ou lettre manuscrite) — factory qui retourne un handler Express.
 * GET /api/stages/demandes-modification/:id/justification | /lettre
 */
const getDemandeModificationFichier = (field) => async (req, res) => {
  try {
    const { buffer, filename, mimetype } = await stageService.getDemandeModificationFichier(
      req.params.id,
      field
    );
    res.set({
      'Content-Type': mimetype || 'application/octet-stream',
      'Content-Disposition': dispositionFichier('inline', filename),
    });
    return res.send(buffer);
  } catch (err) {
    return error(res, err.message, 404);
  }
};

/**
 * Suspensions / annulations : seuls l'admin et les agents RH (rôle à lecture globale avec
 * VALIDER ou REJETER sur SUSPENSION_STAGE) décident ; la direction du stage est informée.
 */
const peutDeciderModification = async (user) => {
  if (getUserRoles(user).includes('ADMIN')) return true;
  return hasGlobalActionAccess(user, 'SUSPENSION_STAGE', ['VALIDER', 'REJETER']);
};

/**
 * Obtenir toutes les demandes de modification (agents)
 * GET /api/stages/demandes-modification
 */
const getAllDemandesModification = async (req, res) => {
  try {
    const agentContext = getAgentContext(req.user);
    if (!agentContext.isSystemRole && await hasGlobalReadAccess(req.user, 'SUSPENSION_STAGE')) {
      agentContext.isSystemRole = true;
    }
    const [demandes, peutDecider] = await Promise.all([
      stageService.getAllDemandesModification(req.query, agentContext),
      peutDeciderModification(req.user),
    ]);
    // Le droit de décider (agents RH / admin) accompagne chaque ligne pour les écrans
    const data = demandes.map(d => ({ ...d.toJSON(), peutDecider }));
    return success(res, data, 'Demandes de modification récupérées avec succès');
  } catch (err) {
    return error(res, err.message, 500);
  }
};

/**
 * Évaluer une demande de modification (agents)
 * PUT /api/stages/demandes-modification/:id/evaluer
 */
const evaluerDemandeModification = async (req, res) => {
  try {
    if (!(await peutDeciderModification(req.user))) {
      return error(res, 'Seuls les agents RH et l\'administrateur décident des suspensions et des annulations', 403);
    }
    const demande = await stageService.evaluerDemandeModification(
      req.params.id,
      req.body,
      req.user.username,
      getAgentContext(req.user)
    );
    await auditService.log({
      agentId:  req.user.agentId,
      agentNom: req.user.username,
      action:   req.body.status === 'APPROUVEE' ? 'DEMANDE_MODIF_APPROUVEE' : 'DEMANDE_MODIF_REJETEE',
      module:   'SUSPENSION_STAGE',
      entityId: parseInt(req.params.id),
      details:  {
        status: req.body.status,
        reponse_drh: req.body.reponse_drh || null,
        type: demande.type,
        dateDebutRetenue: demande.dateDebutRetenue,
        dateRepriseRetenue: demande.dateRepriseRetenue,
      },
      ip: req.ip,
    });
    return success(res, demande, 'Demande de modification évaluée avec succès');
  } catch (err) {
    return error(res, err.message, 400);
  }
};

/**
 * Rapport de programmation des stagiaires (modèle de la DRH), en Excel ou en PDF.
 * GET /api/stages/rapport-programmation?annee=2027&periode=ANNEE|S1|T2|M3…&format=xlsx|pdf
 * Admin et rôles à lecture globale sur STAGE (agents RH) : toutes les directions.
 */
const rapportProgrammation = async (req, res) => {
  try {
    if (!(await hasGlobalReadAccess(req.user, 'STAGE'))) {
      return error(res, 'Accès refusé : rapport réservé à l\'administrateur et aux agents RH', 403);
    }
    const anneeCourante = new Date().getFullYear();
    const annee = req.query.annee ? Number(req.query.annee) : anneeCourante;
    if (!Number.isInteger(annee) || annee < 2020 || annee > anneeCourante + 1) {
      return error(res, 'Année invalide', 400);
    }
    const format = req.query.format === 'pdf' ? 'pdf' : 'xlsx';
    const service = require('../services/rapportProgrammation.service');
    const periode = service.lirePeriode(annee, req.query.periode);
    if (!periode) return error(res, 'Période invalide', 400);
    const rapport = await service.calculerRapport(annee, periode.code);
    const nom = `rapport_activite_stagiaires_${annee}${periode.entiere ? '' : `_${periode.code}`}.${format}`;
    let fichier;
    try {
      fichier = format === 'pdf' ? await service.genererPdf(rapport) : await service.genererExcel(rapport);
    } catch (e) {
      console.error('[Rapport programmation]', e);
      return error(res, format === 'pdf'
        ? 'Le PDF n\'a pas pu être généré (Chrome indisponible sur le serveur ?). Le rapport Excel reste disponible.'
        : 'Le fichier Excel n\'a pas pu être généré', 500);
    }
    res.setHeader('Content-Type', format === 'pdf'
      ? 'application/pdf'
      : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', dispositionFichier('attachment', nom));
    return res.send(fichier);
  } catch (err) {
    return error(res, err.message, 500);
  }
};

module.exports = {
  rapportProgrammation,
  supprimerRapport,
  // Permissions "lecture globale" (exportées pour les tests unitaires)
  hasGlobalReadAccess,
  hasGlobalActionAccess,
  buildDocumentStageAccess,

  // Stages
  createStage,
  getAllStages,
  getStagesArchives,
  getStagesStats,
  getDomainesDistincts,
  checkAndUpdateStatuses,
  getMesStages,
  getStageById,
  updateStage,
  transfererStage,
  updateStatusStage,
  remplacerDocumentStage,
  exigerDocuments,
  resoumettreStage,
  deleteStage,
  hardDeleteStage,
  rouvrirRenouvellement,
  downloadConventionDemandeRenouvellement,
  expirerRenouvellement,
  annulerApprobationRenouvellement,
  supprimerRenouvellement,
  printAllStageDocuments,
  downloadStageDocument,
  downloadConventionStage,
  remplacerConventionStage,
  exportStages,
  exportStagesPDF,

  // Suivi
  getStagesSuivi,

  // Renouvellements
  getAllRenouvellements,
  approuverRenouvellement,
  evaluateRenouvellement,
  downloadLettreRenouvellement,
  downloadConventionRenouvellement,

  // Rapports
  createRapport,
  getAllRapports,
  getRapportById,
  evaluateRapport,
  downloadRapport,

  // Documents
  createDocumentStage,
  getDocumentStageById,
  downloadDocumentStage,

  // Approbation
  approuverStage,
  annulerApprobationStage,

  // Autorisation de renouvellement
  autoriserRenouvellement,
  autoriserRapport,

  // Demandes de modification
  createDemandeModification,
  annulerDemandeModification,
  getDemandeModificationFichier,
  getAllDemandesModification,
  evaluerDemandeModification,
};