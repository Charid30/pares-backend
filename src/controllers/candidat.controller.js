// src/controllers/candidat.controller.js
const candidatService = require('../services/candidat.service');
const { dispositionFichier } = require('../utils/contentDisposition.util');
const stageService = require('../services/stage.service');
const auditService = require('../services/audit.service');
const { success, error } = require('../utils/response.util');

// =====================================================
// PROFIL
// =====================================================

/**
 * Chiffres du profil (demandes de stage : total, validées, en attente)
 * GET /api/candidat/stats
 */
const getStats = async (req, res) => {
  try {
    return success(res, await candidatService.getStatsCandidat(req.user.candidatId), 'Statistiques récupérées');
  } catch (err) {
    return error(res, err.message, 500);
  }
};

/**
 * Récupérer le profil du candidat
 * GET /api/candidat/profil
 */
const getProfil = async (req, res) => {
  try {
    const profil = await candidatService.getProfilCandidat(req.user.candidatId);

    // Aplatir la réponse pour inclure le username directement
    const data = {
      idcandidats: profil.idcandidats,
      nom: profil.nom,
      prenom: profil.prenom,
      genre: profil.genre || null,
      email: profil.email,
      telephone: profil.telephone,
      nip: profil.nip,
      passeport: profil.passeport || null,
      ifu: profil.ifu || null,
      recipisse: profil.recipisse || null,
      createdDate: profil.createdDate,
      username: profil.user?.username || null,
      lastUsernameChange: profil.user?.lastUsernameChange || null,
    };

    return success(res, data, 'Profil récupéré avec succès');
  } catch (err) {
    return error(res, err.message, 404);
  }
};

/**
 * Mettre à jour le profil du candidat
 * PUT /api/candidat/profil
 */
const updateProfil = async (req, res) => {
  try {
    const profil = await candidatService.updateProfilCandidat(
      req.user.candidatId,
      req.body
    );
    return success(res, profil, 'Profil mis à jour avec succès');
  } catch (err) {
    return error(res, err.message, 400);
  }
};

// =====================================================
// DOCUMENTS / STAGES-RAPPORTS
// =====================================================

/**
 * Récupérer les documents du candidat (ancienne route, garde pour compatibilité)
 * GET /api/candidat/documents
 */
const getDocuments = async (req, res) => {
  try {
    const documents = await candidatService.getDocumentsCandidat(req.user.candidatId);
    return success(res, documents, 'Documents récupérés avec succès');
  } catch (err) {
    return error(res, err.message, 500);
  }
};

/**
 * Récupérer les stages avec rapports et attestations du candidat
 * GET /api/candidat/stages-rapports
 */
const getStagesRapports = async (req, res) => {
  try {
    const stagesRapports = await candidatService.getStagesRapportsCandidat(req.user.candidatId);
    return success(res, stagesRapports, 'Stages et rapports récupérés avec succès');
  } catch (err) {
    return error(res, err.message, 500);
  }
};

/**
 * Télécharger une attestation de stage
 * GET /api/candidat/attestations/:id/download
 */
const downloadAttestation = async (req, res) => {
  try {
    const attestation = await candidatService.getAttestationStage(
      req.user.candidatId,
      req.params.id
    );

    // Définir les headers pour le téléchargement
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', dispositionFichier('attachment', attestation.filename));
    res.setHeader('Content-Length', attestation.size);

    // Envoyer le fichier
    return res.send(attestation.data);
  } catch (err) {
    return error(res, err.message, 404);
  }
};

/**
 * Uploader un document
 * POST /api/candidat/documents
 */
const uploadDocument = async (req, res) => {
  try {
    if (!req.file) {
      return error(res, 'Aucun fichier fourni', 400);
    }

    const fileData = {
      type: req.body.type,
      file: req.file.buffer,
      filename: req.file.originalname,
      size: req.file.size,
    };

    const result = await candidatService.uploadDocumentCandidat(
      req.user.candidatId,
      fileData
    );

    return success(res, result, 'Document uploadé avec succès', 201);
  } catch (err) {
    return error(res, err.message, 400);
  }
};

/**
 * Récupérer les demandes de stage du candidat
 * GET /api/candidat/mes-demandes-stage
 */
const getMesDemandesStage = async (req, res) => {
  try {
    const demandes = await candidatService.getMesDemandesStage(req.user.candidatId);
    return success(res, demandes, 'Demandes de stage récupérées avec succès');
  } catch (err) {
    return error(res, err.message, 500);
  }
};

/**
 * Changer le type de sa demande de stage (soutenance ↔ perfectionnement), avant l'approbation
 * PUT /api/candidat/stages/:id/type — FormData : typeStage, niveau, lettreRecommandation (vers soutenance)
 */
const changerTypeStage = async (req, res) => {
  try {
    const lettre = req.files?.lettreRecommandation?.[0] || null;
    const { stage, ancienType } = await candidatService.changerTypeStage(
      req.user.candidatId, parseInt(req.params.id, 10), req.body, lettre
    );
    await auditService.log({
      agentNom: req.user.username || 'Candidat',
      action: 'STAGE_TYPE_MODIFIE',
      module: 'STAGE',
      entityId: stage.idstage,
      details: { candidatId: req.user.candidatId, ancienType, nouveauType: stage.typeStage, niveau: stage.niveau },
      ip: req.ip,
    });
    return success(res, stage, 'Type de la demande de stage modifié');
  } catch (err) {
    return error(res, err.message, 400);
  }
};

/**
 * Corriger la direction et / ou le service de sa demande de stage, avant l'approbation
 * PUT /api/candidat/stages/:id/direction — JSON : direction_iddirection, service_idservice
 */
const changerDirectionServiceStage = async (req, res) => {
  try {
    const { stage, avant } = await candidatService.changerDirectionServiceStage(
      req.user.candidatId, parseInt(req.params.id, 10), req.body
    );
    await auditService.log({
      agentNom: req.user.username || 'Candidat',
      action: 'STAGE_DIRECTION_MODIFIEE',
      module: 'STAGE',
      entityId: stage.idstage,
      details: {
        candidatId: req.user.candidatId,
        ancienneDirection: avant.directionId, ancienService: avant.serviceId,
        nouvelleDirection: stage.direction_iddirection, nouveauService: stage.service_idservice,
      },
      ip: req.ip,
    });
    return success(res, stage, 'Direction et service de la demande modifiés');
  } catch (err) {
    return error(res, err.message, 400);
  }
};

/**
 * Le candidat peut-il déposer une nouvelle demande de stage ? (avis flottant de l'espace candidat)
 * GET /api/candidat/eligibilite-stage
 */
const getEligibiliteStage = async (req, res) => {
  try {
    const data = await candidatService.getEligibiliteNouvelleDemande(req.user.candidatId);
    return success(res, data, 'Éligibilité calculée');
  } catch (err) {
    return error(res, err.message, 400);
  }
};

/**
 * Soumettre une demande de stage
 * POST /api/candidat/demande-stage
 */
const soumettreDemandeStage = async (req, res) => {
  try {
    // Préparer les fichiers
    const files = {};
    if (req.files) {
      if (req.files.cv && req.files.cv[0]) files.cv = req.files.cv[0];
      if (req.files.cnib && req.files.cnib[0]) files.cnib = req.files.cnib[0];
      if (req.files.casierJudiciaire && req.files.casierJudiciaire[0]) {
        files.casierJudiciaire = req.files.casierJudiciaire[0];
      }
      if (req.files.lettreMotivation && req.files.lettreMotivation[0]) {
        files.lettreMotivation = req.files.lettreMotivation[0];
      }
      if (req.files.lettreRecommandation && req.files.lettreRecommandation[0]) {
        files.lettreRecommandation = req.files.lettreRecommandation[0];
      }
      if (req.files.dernierDiplome && req.files.dernierDiplome[0]) {
        files.dernierDiplome = req.files.dernierDiplome[0];
      }
    }

    const result = await candidatService.soumettreDemandeStage(
      req.user.candidatId,
      req.body,
      files
    );

    return success(res, result, 'Demande de stage soumise avec succès', 201);
  } catch (err) {
    return error(res, err.message, 400);
  }
};

/**
 * Soumettre un rapport de stage
 * POST /api/candidat/stages/:id/rapport
 */
const soumettreRapportStage = async (req, res) => {
  try {
    const stageId = req.params.id;
    const file = req.file;
    const candidatId = req.user?.candidatId;

    console.log('=== Soumission rapport de stage ===');
    console.log('Stage ID:', stageId);
    console.log('Candidat ID:', candidatId);
    console.log('File présent:', !!file);
    console.log('Body:', req.body);

    if (!candidatId) {
      return error(res, 'Candidat non identifié', 401);
    }

    if (!file) {
      return error(res, 'Le fichier du rapport est obligatoire', 400);
    }

    if (!file.buffer || file.buffer.length === 0) {
      return error(res, 'Le contenu du fichier est vide', 400);
    }

    console.log('File details:', {
      originalname: file.originalname,
      mimetype: file.mimetype,
      size: file.size,
      bufferLength: file.buffer?.length
    });

    const result = await candidatService.soumettreRapportStage(
      candidatId,
      stageId,
      req.body,
      file
    );

    console.log('Rapport créé avec succès:', result);
    return success(res, result, 'Rapport soumis avec succès', 201);
  } catch (err) {
    console.error('Erreur soumission rapport:', err);
    return error(res, err.message, 400);
  }
};

/**
 * Récupérer le rapport d'un stage
 * GET /api/candidat/stages/:id/rapport
 */
const getRapportStage = async (req, res) => {
  try {
    const stageId = req.params.id;

    const rapport = await candidatService.getRapportByStageId(
      req.user.candidatId,
      stageId
    );

    if (!rapport) {
      return success(res, null, 'Aucun rapport trouvé pour ce stage');
    }

    return success(res, rapport, 'Rapport récupéré avec succès');
  } catch (err) {
    return error(res, err.message, 404);
  }
};

/**
 * Récupérer les infos de convention pour le modal de renouvellement
 * GET /api/candidat/stages/:id/convention-renouvellement
 */
const getConventionPourRenouvellement = async (req, res) => {
  try {
    const stageId = req.params.id;
    const result = await candidatService.getConventionPourRenouvellement(
      req.user.candidatId,
      stageId
    );
    return success(res, result, 'Informations de renouvellement récupérées');
  } catch (err) {
    return error(res, err.message, 400);
  }
};

/**
 * Demander le renouvellement d'un stage
 * POST /api/candidat/stages/:id/renouvellement
 * Body: FormData avec dureeDemandee + fichier lettreRenouvellement (PDF)
 */
const demanderRenouvellement = async (req, res) => {
  try {
    const stageId = req.params.id;
    const file = req.file; // lettre de demande de renouvellement

    if (!file) {
      return error(res, 'La lettre de demande de renouvellement est obligatoire', 400);
    }

    const result = await candidatService.demanderRenouvellement(
      req.user.candidatId,
      stageId,
      req.body,
      file
    );

    return success(res, result, 'Demande de renouvellement soumise avec succès', 201);
  } catch (err) {
    return error(res, err.message, 400);
  }
};

/**
 * Re-soumettre un renouvellement rejeté
 * PUT /api/candidat/renouvellements/:id/ressoumettre
 */
const resoumettreRenouvellement = async (req, res) => {
  try {
    const files = {};
    if (req.files?.lettreRenouvellement?.[0]) files.lettre = req.files.lettreRenouvellement[0];

    const result = await stageService.resoumettreRenouvellement(
      req.params.id,
      req.user.candidatId,
      files
    );
    return success(res, result, 'Renouvellement re-soumis avec succès');
  } catch (err) {
    return error(res, err.message, 400);
  }
};

const downloadLettreRenouvellementCandidat = async (req, res) => {
  try {
    const { RenouvellementStage, Stage } = require('../models');
    const renouvellement = await RenouvellementStage.findOne({
      where: { idrenouvellement: req.params.id, del: 0 },
      include: [{ model: Stage, as: 'stageNouveau', attributes: ['candidats_idcandidats'] }],
    });
    if (!renouvellement) return error(res, 'Renouvellement non trouvé', 404);
    if (renouvellement.stageNouveau?.candidats_idcandidats !== req.user.candidatId)
      return error(res, 'Accès non autorisé', 403);
    const document = await stageService.downloadLettreRenouvellement(req.params.id);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', dispositionFichier('inline', document.filename));
    res.send(document.buffer);
  } catch (err) {
    return error(res, err.message, 404);
  }
};

const downloadConventionRenouvellementCandidat = async (req, res) => {
  try {
    const { RenouvellementStage, Stage } = require('../models');
    const renouvellement = await RenouvellementStage.findOne({
      where: { idrenouvellement: req.params.id, del: 0 },
      include: [{ model: Stage, as: 'stageNouveau', attributes: ['candidats_idcandidats'] }],
    });
    if (!renouvellement) return error(res, 'Renouvellement non trouvé', 404);
    if (renouvellement.stageNouveau?.candidats_idcandidats !== req.user.candidatId)
      return error(res, 'Accès non autorisé', 403);
    const document = await stageService.downloadConventionRenouvellement(req.params.id);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', dispositionFichier('inline', document.filename));
    res.send(document.buffer);
  } catch (err) {
    return error(res, err.message, 404);
  }
};

const getMesRenouvellements = async (req, res) => {
  try {
    const data = await candidatService.getMesRenouvellements(req.user.candidatId);
    return success(res, data);
  } catch (err) {
    return error(res, err.message, 500);
  }
};

module.exports = {
  getEligibiliteStage,
  changerTypeStage,
  changerDirectionServiceStage,
  getStats,
  // Profil
  getProfil,
  updateProfil,

  // Documents / Stages-Rapports
  getDocuments,
  uploadDocument,
  getStagesRapports,
  downloadAttestation,
  getMesDemandesStage,
  soumettreDemandeStage,
  soumettreRapportStage,
  getRapportStage,
  getConventionPourRenouvellement,
  demanderRenouvellement,
  resoumettreRenouvellement,
  downloadLettreRenouvellementCandidat,
  downloadConventionRenouvellementCandidat,
  getMesRenouvellements,
};