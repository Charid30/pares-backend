// src/services/aide.service.js
const fileStorage = require('../utils/fileStorage.util');
const {
  Aide,
  CandidatureAide,
  Candidat,
  Agent,
  Direction,
  User,
} = require('../models');
const { Op } = require('sequelize');
const notifService = require('./notification.service');
const { resolveAgentDirectionIds } = require('../utils/agentDirections.util');

// =====================================================
// AIDES
// =====================================================

/** Direction choisie par le candidat au dépôt : obligatoire et existante (même règle que les audiences). */
const directionChoisie = async (directionId) => {
  if (!directionId) throw new Error('Veuillez choisir la direction concernée par votre demande');
  const direction = await Direction.findOne({ where: { iddirection: directionId, del: 0 } });
  if (!direction) throw new Error('La direction choisie est introuvable');
  return direction.iddirection;
};

/**
 * Créer une aide (par candidat)
 */
const createAideByCandidat = async (candidatId, data, files) => {
  // Un IFU ou un récépissé est obligatoire pour déposer une demande d'aide —
  // vérifié ici côté serveur (ne jamais faire confiance uniquement au frontend).
  const candidatCheck = await Candidat.findOne({
    where: { idcandidats: candidatId, del: 0 },
    attributes: ['ifu', 'recipisse'],
  });
  if (!candidatCheck || (!candidatCheck.ifu && !candidatCheck.recipisse)) {
    throw new Error('Vous devez renseigner votre IFU ou votre récépissé dans votre profil avant de déposer une demande d\'aide.');
  }

  const aideData = {
    creePar: 'CANDIDAT',
    candidats_idcandidats: candidatId,
    agents_idagents: null,
    typeAide: data.typeAide,
    titre: data.titre,
    description: data.description,
    statusAide: 'EN_ATTENTE',
    direction_iddirection: await directionChoisie(data.direction_iddirection),
  };
  
  // Ajouter les fichiers
  if (files.cnib) {
    aideData.cnib_path = fileStorage.saveFile(files.cnib[0].buffer, files.cnib[0].originalname, 'aides');
    aideData.cnib = null;
    aideData.cnib_filename = files.cnib[0].originalname;
    aideData.cnib_size = files.cnib[0].size;
  }

  if (files.demandeAide) {
    aideData.demandeAide_path = fileStorage.saveFile(files.demandeAide[0].buffer, files.demandeAide[0].originalname, 'aides');
    aideData.demandeAide = null;
    aideData.demandeAide_filename = files.demandeAide[0].originalname;
    aideData.demandeAide_size = files.demandeAide[0].size;
  }

  const aide = await Aide.create(aideData);

  // Notifications email — en arrière-plan
  (async () => {
    try {
      const candidat = await Candidat.findOne({ where: { idcandidats: candidatId, del: 0 } });
      if (candidat) {
        const frontUrl = process.env.FRONTEND_URL || 'http://localhost:4200';
        await notifService.sendConfirmationSoumission(candidat, 'aide', [
          { label: 'Type', value: data.typeAide },
          { label: 'Titre', value: data.titre },
        ], `${frontUrl}/dashboard/candidat/mes-aides`);
        await notifService.onNouvelleDemandeAide(candidat, { typeAide: data.typeAide, titre: data.titre, direction_iddirection: aide.direction_iddirection });
      }
    } catch (e) {
      console.error('❌ Email création aide:', e.message);
    }
  })();

  return aide;
};

/**
 * Créer une aide (par admin/agent)
 */
const createAideByAdmin = async (userId, data) => {
  // Récupérer l'agent
  const agent = await Agent.findOne({
    include: [{
      model: User,
      as: 'users',
      where: { idusers: userId },
    }],
  });
  
  if (!agent) {
    throw new Error('Agent non trouvé');
  }
  
  return await Aide.create({
    creePar: 'ADMIN',
    candidats_idcandidats: null,
    agents_idagents: agent.idagents,
    typeAide: data.typeAide,
    titre: data.titre,
    description: data.description,
    conditionsRequises: data.conditionsRequises,
    documentsRequis: data.documentsRequis,
    dateDebut: data.dateDebut,
    dateFin: data.dateFin,
    nombreBeneficiairesMax: data.nombreBeneficiairesMax,
    nombreBeneficiairesActuels: 0,
    statusAide: data.statusAide || 'BROUILLON',
    // Sans direction, l'agent ne reverrait pas dans sa liste ce qu'il vient de créer
    direction_iddirection: (await resolveAgentDirectionIds(agent.idagents))[0] ?? null,
  });
};

/**
 * Obtenir toutes les aides
 */
const getAllAides = async (filters = {}, directionIds = null) => {
  const where = { del: 0 };

  if (filters.creePar)    where.creePar    = filters.creePar;
  if (filters.statusAide) where.statusAide = filters.statusAide;
  if (filters.typeAide)   where.typeAide   = filters.typeAide;
  // Filtre direction — appliqué si l'appelant est un agent (non-admin)
  if (directionIds && directionIds.length > 0)
    where.direction_iddirection = { [Op.in]: directionIds };

  return await Aide.findAll({
    where,
    // Les fichiers se lisent par /:id/fichier/:type : les anciens BLOB n'ont rien à faire dans la liste
    attributes: { exclude: ['cnib', 'demandeAide'] },
    include: [
      {
        model: Candidat,
        as: 'candidatCreateur',
        attributes: ['idcandidats', 'nom', 'prenom', 'email', 'telephone', 'ifu'],
        required: false,
      },
      {
        model: Agent,
        as: 'agentCreateur',
        attributes: ['idagents', 'nom', 'prenom', 'matricule'],
        required: false,
      },
      {
        model: Direction,
        as: 'direction',
        attributes: ['iddirection', 'nom', 'accronyme'],
        required: false,
      },
    ],
    order: [['createdDate', 'DESC']],
  });
};

// Redirection vers une autre direction : seulement avant la décision (2026-11-05). Une demande prise
// « En traitement » par la direction d'origine repart « En attente » pour que la direction cible la traite.
const STATUTS_REDIRIGEABLES = ['EN_ATTENTE', 'EN_TRAITEMENT'];

const transfererAide = async (aideId, newDirectionId, agentId = null, agentNom = null) => {
  const aide = await Aide.findOne({ where: { idaide: aideId, del: 0 } });
  if (!aide) throw new Error('Aide introuvable');

  if (!STATUTS_REDIRIGEABLES.includes(aide.statusAide)) {
    throw new Error('Une demande d\'aide déjà validée ou rejetée ne peut plus être redirigée');
  }

  if (aide.direction_iddirection === newDirectionId) {
    throw new Error('Cette aide est déjà affectée à cette direction');
  }

  const direction = await Direction.findOne({ where: { iddirection: newDirectionId, del: 0 } });
  if (!direction) throw new Error('Direction non trouvée');

  await aide.update({
    direction_iddirection: newDirectionId,
    statusAide: 'EN_ATTENTE',
    lastModifiedDate: new Date(),
    transfereParId: agentId ?? null,
    transferePar: agentNom ?? null,
    transfereDate: new Date(),
  });
  notifService.onDemandeTransferee('AIDE', aide, direction).catch(e => console.error('❌ Notification redirection aide:', e.message));

  return aide.reload({
    include: [
      { model: Candidat, as: 'candidatCreateur', attributes: ['idcandidats', 'nom', 'prenom', 'email', 'ifu'] },
      { model: Direction, as: 'direction', attributes: ['iddirection', 'nom', 'accronyme'], required: false },
    ],
  });
};

// Retour au statut précédent (ADMIN seul, 2026-11-17) : Validée / Rejetée → En traitement → En attente.
// Sert surtout à rouvrir la redirection vers une autre direction, possible seulement avant la décision.
const STATUT_PRECEDENT_AIDE = { VALIDEE: 'EN_TRAITEMENT', REJETEE: 'EN_TRAITEMENT', EN_TRAITEMENT: 'EN_ATTENTE' };

const revenirStatutPrecedentAide = async (aideId) => {
  const aide = await Aide.findOne({ where: { idaide: aideId, creePar: 'CANDIDAT', del: 0 } });
  if (!aide) throw new Error('Aide introuvable');

  const precedent = STATUT_PRECEDENT_AIDE[aide.statusAide];
  if (!precedent) throw new Error('Cette demande d\'aide n\'a pas de statut précédent');

  const ancien = aide.statusAide;
  // La décision est annulée : motif de refus et rendez-vous ne valent plus.
  await aide.update({
    statusAide: precedent,
    motifRefus: null,
    dateTraitement: null,
    heureTraitement: null,
    lastModifiedDate: new Date(),
  });
  return { aide, ancien, nouveau: precedent };
};

/**
 * Obtenir les aides actives créées par admin (pour candidatures)
 */
const getAidesActivesAdmin = async () => {
  const today = new Date();
  
  return await Aide.findAll({
    where: {
      del: 0,
      creePar: 'ADMIN',
      statusAide: 'ACTIVE',
      dateDebut: { [Op.lte]: today },
      dateFin: { [Op.gte]: today },
    },
    include: [
      {
        model: Agent,
        as: 'agentCreateur',
        attributes: ['idagents', 'nom', 'prenom'],
      },
    ],
  });
};

/**
 * Obtenir les aides créées par un candidat (avec pagination)
 */
const getAidesByCandidat = async (candidatId, options = {}) => {
  const page  = Math.max(1, parseInt(options.page)  || 1);
  const limit = Math.min(50, Math.max(1, parseInt(options.limit) || 10));
  const offset = (page - 1) * limit;

  const { count, rows } = await Aide.findAndCountAll({
    where: {
      candidats_idcandidats: candidatId,
      del: 0,
    },
    order: [['createdDate', 'DESC']],
    limit,
    offset,
  });

  return {
    data: rows,
    pagination: {
      total: count,
      page,
      limit,
      totalPages: Math.ceil(count / limit),
      hasNext: page < Math.ceil(count / limit),
      hasPrev: page > 1,
    },
  };
};

/**
 * Obtenir une aide par ID
 */
const getAideById = async (id) => {
  const aide = await Aide.findOne({
    where: { idaide: id, del: 0 },
    include: [
      {
        model: Candidat,
        as: 'candidatCreateur',
        attributes: ['idcandidats', 'nom', 'prenom', 'email', 'telephone', 'ifu'],
        required: false,
      },
      {
        model: Agent,
        as: 'agentCreateur',
        attributes: ['idagents', 'nom', 'prenom', 'matricule'],
        required: false,
      },
      {
        model: CandidatureAide,
        as: 'candidatures',
        where: { del: 0 },
        required: false,
      },
    ],
  });
  
  if (!aide) {
    throw new Error('Aide non trouvée');
  }
  
  return aide;
};

/**
 * Mettre à jour une aide
 */
const updateAide = async (id, data) => {
  const aide = await Aide.findOne({
    where: { idaide: id, del: 0 },
  });
  
  if (!aide) {
    throw new Error('Aide non trouvée');
  }
  
  await aide.update(data);
  
  return aide;
};

/**
 * Évaluer une aide créée par un candidat
 */
const evaluateAide = async (id, data) => {
  const aide = await Aide.findOne({
    where: { idaide: id, creePar: 'CANDIDAT', del: 0 },
    include: [{ model: Candidat, as: 'candidatCreateur', attributes: ['idcandidats', 'nom', 'prenom', 'email'] }],
  });

  if (!aide) throw new Error('Aide non trouvée');

  // Ce qui ne correspond plus à la décision est effacé (motif d'un refus corrigé, rendez-vous d'une validation annulée)
  const validee = data.statusAide === 'VALIDEE';
  await aide.update({
    ...data,
    motifRefus: data.statusAide === 'REJETEE' ? data.motifRefus : null,
    dateTraitement: validee ? (data.dateTraitement || null) : null,
    heureTraitement: validee ? (data.heureTraitement || null) : null,
    lastModifiedDate: new Date(),
  });

  // Notification au candidat — en arrière-plan
  (async () => {
    try {
      if (!aide.candidatCreateur) return;
      const frontUrl = process.env.FRONTEND_URL || 'http://localhost:4200';
      const urlSuivi = `${frontUrl}/dashboard/candidat/mes-aides`;

      if (data.statusAide === 'VALIDEE' || data.statusAide === 'REJETEE') {
        await notifService.sendDecisionEmail(
          aide.candidatCreateur, 'aide sociale', data.statusAide,
          [{ label: 'Titre', value: aide.titre }, { label: 'Type', value: aide.typeAide }],
          urlSuivi, data.motifRefus || null
        );
      }
      if (data.statusAide === 'VALIDEE' && data.dateTraitement) {
        const dateFormatee = new Date(data.dateTraitement).toLocaleDateString('fr-FR');
        await notifService.sendDateRdvEmail(
          aide.candidatCreateur, 'aide sociale',
          dateFormatee, data.heureTraitement || null, urlSuivi
        );
      }
    } catch (e) {
      console.error('❌ Notif aide:', e.message);
    }
  })();

  return aide;
};

/**
 * Supprimer une aide
 */
const deleteAide = async (id) => {
  const aide = await Aide.findOne({
    where: { idaide: id, del: 0 },
  });
  
  if (!aide) {
    throw new Error('Aide non trouvée');
  }
  
  await aide.update({ del: 1 });
  
  return { message: 'Aide supprimée avec succès' };
};

// =====================================================
// CANDIDATURES AUX AIDES
// =====================================================

/**
 * Créer une candidature à une aide (créée par admin)
 */
const createCandidatureAide = async (candidatId, aideId, files) => {
  // Vérifier que l'aide existe, est active et créée par admin
  const aide = await Aide.findOne({
    where: { 
      idaide: aideId,
      creePar: 'ADMIN',
      statusAide: 'ACTIVE',
      del: 0,
    },
  });
  
  if (!aide) {
    throw new Error('Aide non disponible pour candidature');
  }
  
  // Vérifier que le candidat n'a pas déjà postulé
  const existingCandidature = await CandidatureAide.findOne({
    where: {
      aides_idaide: aideId,
      candidats_idcandidats: candidatId,
      del: 0,
    },
  });
  
  if (existingCandidature) {
    throw new Error('Vous avez déjà postulé à cette aide');
  }
  
  // Vérifier le nombre maximum de bénéficiaires
  if (aide.nombreBeneficiairesActuels >= aide.nombreBeneficiairesMax) {
    throw new Error('Le nombre maximum de bénéficiaires est atteint');
  }
  
  const candidatureData = {
    aides_idaide: aideId,
    candidats_idcandidats: candidatId,
    statusCandidature: 'SOUMISE',
  };
  
  // Ajouter les fichiers
  if (files.cnib) {
    candidatureData.cnib_path = fileStorage.saveFile(files.cnib[0].buffer, files.cnib[0].originalname, 'candidatures-aide');
    candidatureData.cnib = null;
    candidatureData.cnib_filename = files.cnib[0].originalname;
    candidatureData.cnib_size = files.cnib[0].size;
  }

  if (files.demandeCandidature) {
    candidatureData.demandeCandidature_path = fileStorage.saveFile(files.demandeCandidature[0].buffer, files.demandeCandidature[0].originalname, 'candidatures-aide');
    candidatureData.demandeCandidature = null;
    candidatureData.demandeCandidature_filename = files.demandeCandidature[0].originalname;
    candidatureData.demandeCandidature_size = files.demandeCandidature[0].size;
  }

  const candidature = await CandidatureAide.create(candidatureData);
  
  // Incrémenter le compteur
  await aide.update({
    nombreBeneficiairesActuels: aide.nombreBeneficiairesActuels + 1,
  });
  
  return candidature;
};

/**
 * Obtenir les candidatures du candidat connecté
 */
const getCandidaturesByCandidat = async (candidatId) => {
  return await CandidatureAide.findAll({
    where: { 
      candidats_idcandidats: candidatId,
      del: 0,
    },
    include: [
      {
        model: Aide,
        as: 'aide',
      },
    ],
    order: [['dateCandidature', 'DESC']],
  });
};

/**
 * Obtenir une candidature par ID
 */
const getCandidatureById = async (id) => {
  const candidature = await CandidatureAide.findOne({
    where: { idcandidature: id, del: 0 },
    include: [
      {
        model: Aide,
        as: 'aide',
      },
      {
        model: Candidat,
        as: 'candidat',
        attributes: ['idcandidats', 'nom', 'prenom', 'email', 'telephone'],
      },
    ],
  });
  
  if (!candidature) {
    throw new Error('Candidature non trouvée');
  }
  
  return candidature;
};

/**
 * Évaluer une candidature
 */
const evaluateCandidature = async (id, data, evaluePar) => {
  const candidature = await CandidatureAide.findOne({
    where: { idcandidature: id, del: 0 },
  });
  
  if (!candidature) {
    throw new Error('Candidature non trouvée');
  }
  
  await candidature.update({
    ...data,
    evaluePar,
    dateEvaluation: new Date(),
  });
  
  return candidature;
};

/**
 * Obtenir les candidatures d'une aide
 */
const getCandidaturesByAide = async (aideId) => {
  return await CandidatureAide.findAll({
    where: { 
      aides_idaide: aideId,
      del: 0,
    },
    include: [
      {
        model: Candidat,
        as: 'candidat',
        attributes: ['idcandidats', 'nom', 'prenom', 'email', 'telephone'],
      },
    ],
    order: [['dateCandidature', 'DESC']],
  });
};

module.exports = {
  // Aides
  createAideByCandidat,
  createAideByAdmin,
  getAllAides,
  getAidesActivesAdmin,
  getAidesByCandidat,
  getAideById,
  updateAide,
  evaluateAide,
  deleteAide,
  transfererAide,
  revenirStatutPrecedentAide,

  // Candidatures
  createCandidatureAide,
  getCandidaturesByCandidat,
  getCandidatureById,
  evaluateCandidature,
  getCandidaturesByAide,
};