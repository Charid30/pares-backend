// src/services/candidat.service.js
const fileStorage = require('../utils/fileStorage.util');
const {
  Candidat,
  User,
  Stage,
  RapportStage,
  DocumentStage,
  RenouvellementStage,
  DemandeModificationStage,
  AutorisationRenouvellementStage,
  AutorisationRapportStage,
  Service,
  sequelize,
} = require('../models');
const { Op } = require('sequelize');
const Joi = require('joi');
const {
  NOM_PATTERN, NOM_MESSAGE, USERNAME_PATTERN, USERNAME_MESSAGE, TELEPHONE_PATTERN, EMAIL_JETABLE_MESSAGE,
} = require('../validators/auth.validator');
const { estEmailJetable } = require('../utils/emailsJetables');
const emailService = require('./email.service');
const notifService = require('./notification.service');
const { calculerDateFin, enrichirAvecChaine, finStageReportee } = require('./stage.service');
const autorisationDemande = require('./autorisationDemande.service');
const {
  verifierLimitesStage, calculerPause, moisDansService, joursAcceptesParAnnee, versMois, retirerSuspensions,
  MAX_MOIS_PAR_SERVICE, MAX_MOIS_PAR_ANNEE, STATUTS_STAGE_ACCEPTE,
} = require('../utils/limitesStage.util');

// Limites de durée (2026-11-27) : 6 mois par service à vie, 6 mois par année civile, pause de 2 ou 3 mois
// entre deux stages — voir utils/limitesStage.util.js. Ancien nom gardé pour les appels existants.
const DUREE_MAX_CONTINUE_MOIS = MAX_MOIS_PAR_SERVICE;
const DELAI_RENOUVELLEMENT_JOURS = 14; // Renouvellement possible à partir de deux semaines avant la fin du stage (7 jours jusqu'au 2026-11-26)

// =====================================================
// PROFIL CANDIDAT
// =====================================================

/**
 * Récupérer le profil complet du candidat
 */
const getProfilCandidat = async (candidatId) => {
  const candidat = await Candidat.findOne({
    where: {
      idcandidats: candidatId,
      del: 0,
    },
    include: [
      {
        model: User,
        as: 'user',
        attributes: ['idusers', 'username', 'lastUsernameChange'],
      },
    ],
  });

  if (!candidat) {
    throw new Error('Candidat non trouvé');
  }

  return candidat;
};

/**
 * Mettre à jour le profil du candidat
 */
const updateProfilCandidat = async (candidatId, data) => {
  const candidat = await Candidat.findOne({
    where: { idcandidats: candidatId, del: 0 },
    include: [{ model: User, as: 'user', attributes: ['idusers', 'username', 'lastUsernameChange'] }],
  });

  if (!candidat) {
    throw new Error('Candidat non trouvé');
  }

  // ── Champs candidat autorisés ──────────────────────────────────────────
  const allowedFields = ['nom', 'prenom', 'genre', 'telephone', 'email'];
  const updateData = {};
  allowedFields.forEach(field => {
    if (data[field] !== undefined) updateData[field] = data[field];
  });

  // Validation genre
  if (updateData.genre && !['HOMME', 'FEMME'].includes(updateData.genre)) {
    throw new Error('Genre invalide. Valeurs acceptées : HOMME, FEMME');
  }

  // Champs d'identité modifiés : mêmes règles qu'à l'inscription (ce contrôle manquait : un compte a enregistré
  // « IDOR_TEST_HACKED », « ${7*7} » par cette route). Un champ inchangé n'est pas revérifié, pour qu'un ancien
  // profil non conforme puisse toujours être enregistré.
  const modifie = (champ) => updateData[champ] !== undefined
    && String(updateData[champ] ?? '').trim() !== String(candidat[champ] ?? '').trim();
  for (const [champ, libelle] of [['nom', 'nom'], ['prenom', 'prénom']]) {
    if (!modifie(champ)) continue;
    updateData[champ] = String(updateData[champ] ?? '').trim();
    if (!NOM_PATTERN.test(updateData[champ])) throw new Error(NOM_MESSAGE(libelle));
  }
  if (modifie('telephone')) {
    updateData.telephone = String(updateData.telephone ?? '').trim();
    if (!TELEPHONE_PATTERN.test(updateData.telephone)) throw new Error('Le téléphone doit contenir entre 8 et 20 chiffres');
  }
  if (modifie('email')) {
    updateData.email = String(updateData.email ?? '').trim();
    if (Joi.string().email().validate(updateData.email).error) throw new Error('L\'email n\'est pas valide');
    if (estEmailJetable(updateData.email)) throw new Error(EMAIL_JETABLE_MESSAGE);
  }
  if (data.username !== undefined && data.username !== candidat.user?.username) {
    data.username = String(data.username ?? '').trim();
    if (!USERNAME_PATTERN.test(data.username)) throw new Error(USERNAME_MESSAGE);
  }

  // ── IFU / Récépissé — exclusif : on ne peut avoir les deux ──────────────
  // Si les deux champs sont fournis dans le même appel (ex: bascule de type de
  // document fiscal côté formulaire), on compare à l'état FINAL voulu plutôt
  // qu'à l'ancienne valeur en mémoire — sinon basculer de l'un à l'autre en un
  // seul appel échoue toujours, même quand l'autre champ est explicitement
  // mis à null dans la même requête.
  if (data.ifu !== undefined) {
    const recipisseRestant = data.recipisse !== undefined ? data.recipisse : candidat.recipisse;
    if (data.ifu && recipisseRestant) {
      throw new Error('Vous ne pouvez pas avoir un IFU et un récépissé simultanément. Supprimez d\'abord le récépissé.');
    }
    // Vérifier unicité si valeur non vide
    if (data.ifu) {
      const existing = await Candidat.findOne({ where: { ifu: data.ifu } });
      if (existing && existing.idcandidats !== candidatId) {
        throw new Error('Ce numéro IFU est déjà associé à un autre compte.');
      }
    }
    updateData.ifu = data.ifu || null;
    if (data.ifu) updateData.recipisse = null; // effacer l'autre
  }

  if (data.recipisse !== undefined) {
    const ifuRestant = data.ifu !== undefined ? data.ifu : candidat.ifu;
    if (data.recipisse && ifuRestant) {
      throw new Error('Vous ne pouvez pas avoir un récépissé et un IFU simultanément. Supprimez d\'abord l\'IFU.');
    }
    if (data.recipisse) {
      const existing = await Candidat.findOne({ where: { recipisse: data.recipisse } });
      if (existing && existing.idcandidats !== candidatId) {
        throw new Error('Ce numéro de récépissé est déjà associé à un autre compte.');
      }
    }
    updateData.recipisse = data.recipisse || null;
    if (data.recipisse) updateData.ifu = null; // effacer l'autre
  }

  await candidat.update(updateData);

  // ── Nom d'utilisateur — cooldown 25 jours ──────────────────────────────
  if (data.username !== undefined && data.username !== candidat.user?.username) {
    const user = candidat.user;
    if (!user) throw new Error('Utilisateur non trouvé');

    if (user.lastUsernameChange) {
      const COOLDOWN_DAYS = 25;
      const lastChange = new Date(user.lastUsernameChange);
      const nextAllowed = new Date(lastChange.getTime() + COOLDOWN_DAYS * 24 * 60 * 60 * 1000);
      if (new Date() < nextAllowed) {
        const daysLeft = Math.ceil((nextAllowed - new Date()) / (24 * 60 * 60 * 1000));
        throw new Error(`Vous ne pouvez changer votre nom d'utilisateur que tous les 25 jours. Prochain changement possible dans ${daysLeft} jour(s).`);
      }
    }

    // Vérifier unicité
    const existingUser = await User.findOne({ where: { username: data.username } });
    if (existingUser && existingUser.idusers !== user.idusers) {
      throw new Error('Ce nom d\'utilisateur est déjà pris.');
    }

    await user.update({ username: data.username, lastUsernameChange: new Date() });
  }

  // Recharger pour retourner les données à jour
  await candidat.reload({
    include: [{ model: User, as: 'user', attributes: ['idusers', 'username', 'lastUsernameChange'] }],
  });

  return candidat;
};

// =====================================================
// DOCUMENTS / STAGES-RAPPORTS
// =====================================================

/**
 * Récupérer les stages du candidat avec leurs rapports et attestations.
 * Le rapport est toujours porté par le stage racine ; les renouvellements
 * héritent automatiquement du rapport de leur ancêtre via la chaîne parent.
 */
const getStagesRapportsCandidat = async (candidatId) => {
  const stages = await Stage.findAll({
    where: { candidats_idcandidats: candidatId, del: 0 },
    include: [
      {
        model: RapportStage,
        as: 'rapport',
        required: false,
        include: [{ model: DocumentStage, as: 'attestations', required: false }],
      },
    ],
    order: [['createdDate', 'DESC']],
  });

  // Index par ID pour retrouver les ancêtres en mémoire (évite des requêtes DB)
  const stageById = {};
  stages.forEach(s => { stageById[s.idstage] = s; });

  const findRootInMemory = (stageId) => {
    let current = stageById[stageId];
    while (current?.stage_parent_idstage && stageById[current.stage_parent_idstage]) {
      current = stageById[current.stage_parent_idstage];
    }
    return current;
  };

  return stages.map(stage => {
    // Rapport direct sur ce stage, ou hérité depuis la racine de la chaîne
    let rapport = stage.rapport?.del === 0 ? stage.rapport : null;
    if (!rapport && stage.stage_parent_idstage) {
      const root = findRootInMemory(stage.idstage);
      if (root && root.idstage !== stage.idstage) {
        rapport = root.rapport?.del === 0 ? root.rapport : null;
      }
    }

    const attestation = rapport?.attestations?.find(
      doc => doc.typeDocument === 'ATTESTATION' && doc.del === 0
    ) || null;

    return {
      idstage: stage.idstage,
      intitule: stage.domaineStage,
      typeStage: stage.typeStage,
      dateDebutEffective: stage.dateDebutEffective,
      dateFinEffective: stage.dateFinEffective,
      statusStage: stage.statusStage,
      rapportSoumis: !!rapport,
      idrapport: rapport?.idrapport || null,
      titreRapport: rapport?.titreRapport || null,
      dateSoumissionRapport: rapport?.createdDate || null,
      statusRapport: rapport?.statusRapport || null,
      noteRapport: rapport?.noteRapport || null,
      attestationDisponible: !!attestation,
      idattestation: attestation?.iddocument || null,
      numeroAttestation: attestation?.numeroAttestation || null,
    };
  });
};

/**
 * Télécharger l'attestation d'un stage
 */
const getAttestationStage = async (candidatId, documentId) => {
  // Vérifier que le document appartient bien au candidat
  const document = await DocumentStage.findOne({
    where: {
      iddocument: documentId,
      typeDocument: 'ATTESTATION',
      del: 0,
    },
    include: [
      {
        model: RapportStage,
        as: 'rapport',
        required: true,
        include: [
          {
            model: Stage,
            as: 'stage',
            where: {
              candidats_idcandidats: candidatId,
              del: 0,
            },
          },
        ],
      },
    ],
  });

  if (!document) {
    throw new Error('Attestation non trouvée ou accès non autorisé');
  }

  return {
    filename: document.document_filename,
    data: fileStorage.readFile(document.document_path, document.document),
    size: document.document_size,
  };
};

/**
 * Récupérer les documents du candidat (ancienne fonction, garde pour compatibilité)
 */
const getDocumentsCandidat = async (candidatId) => {
  // Rediriger vers la nouvelle fonction
  return getStagesRapportsCandidat(candidatId);
};

/**
 * Uploader un document
 */
const uploadDocumentCandidat = async (candidatId, fileData) => {
  // À implémenter selon votre système de gestion de fichiers
  return { message: 'Document uploadé avec succès' };
};

/**
 * Récupérer les demandes de stage du candidat
 * Met à jour automatiquement les statuts basés sur les dates effectives
 */
/**
 * Chiffres du profil candidat : ses demandes de stage (renouvellements non comptés, comme les tableaux de bord).
 * Validée = convention jointe (même liste que dashboard.service) ; en attente = pas encore de décision.
 */
const STATS_VALIDEES = ['ACCEPTE', 'EN_COURS', 'SUSPENDU', 'EXPIRE', 'RAPPORT_SOUMIS', 'TERMINE'];
const STATS_EN_ATTENTE = ['EN_ATTENTE', 'EN_COURS_DE_TRAITEMENT', 'PROGRAMMATION_EN_COURS'];
const getStatsCandidat = async (candidatId) => {
  const base = { candidats_idcandidats: candidatId, stage_parent_idstage: null, del: 0 };
  const [totalCandidatures, candidaturesValidees, candidaturesEnAttente] = await Promise.all([
    Stage.count({ where: base }),
    Stage.count({ where: { ...base, statusStage: { [Op.in]: STATS_VALIDEES } } }),
    Stage.count({ where: { ...base, statusStage: { [Op.in]: STATS_EN_ATTENTE } } }),
  ]);
  return { totalCandidatures, candidaturesValidees, candidaturesEnAttente };
};

const getMesDemandesStage = async (candidatId) => {
  const now = new Date();

  const stages = await Stage.findAll({
    where: {
      candidats_idcandidats: candidatId,
      del: 0,
    },
    // Exclure les colonnes BLOB pour des raisons de performance
    attributes: {
      exclude: [
        'cv', 'cnib', 'casierJudiciaire', 'lettreMotivation',
        'lettreRecommandation', 'dernierDiplome'
      ]
    },
    include: [
      {
        model: DocumentStage,
        as: 'documents',
        where: { typeDocument: 'CONVENTION', del: 0 },
        required: false,
        attributes: ['iddocument', 'document_filename'],
      },
      {
        model: DemandeModificationStage,
        as: 'demandesModification',
        where: { del: 0 },
        required: false,
        attributes: [
          'id', 'type', 'status', 'dateDebut', 'dateReprise', 'dateDebutRetenue', 'dateRepriseRetenue',
          'reponse_drh', 'createdDate', 'processedDate', 'appliqueeLe', 'repriseLe', 'dateFinAvantSuspension',
        ],
      },
      {
        model: AutorisationRenouvellementStage,
        as: 'autorisationsRenouvellement',
        where: {
          del: 0,
          usedAt: null,
          expiresAt: { [Op.gt]: now },
        },
        required: false,
        attributes: ['id', 'expiresAt', 'autorisePar'],
      },
      {
        model: RenouvellementStage,
        as: 'renouvellementsNouveaux',
        required: false,
        attributes: [
          'idrenouvellement', 'statusRenouvellement', 'motifRefus',
          'lettreNonConforme',
          'lettreMotivationRenouvellement_filename',
          'stage_nouveau_idstage',
        ],
        include: [
          {
            model: Stage,
            as: 'stageNouveau',
            required: false,
            attributes: ['idstage', 'dateDebutEffective', 'dateFinEffective', 'statusStage'],
            // Convention du renouvellement = celle jointe par l'agent/admin sur le nouveau stage
            include: [{
              model: DocumentStage,
              as: 'documents',
              where: { typeDocument: 'CONVENTION', del: 0 },
              required: false,
              attributes: ['document_filename'],
            }],
          },
        ],
      },
    ],
    order: [['createdDate', 'DESC']],
  });

  const today = new Date();
  today.setHours(0, 0, 0, 0); // Normaliser à minuit

  // Mettre à jour les statuts automatiquement
  for (const stage of stages) {
    let needsUpdate = false;
    let newStatus = stage.statusStage;

    // Si le stage a une date de début effective et qu'on est passé cette date
    if (stage.dateDebutEffective && stage.statusStage === 'ACCEPTE') {
      const dateDebut = new Date(stage.dateDebutEffective);
      dateDebut.setHours(0, 0, 0, 0);
      if (today >= dateDebut) {
        newStatus = 'EN_COURS';
        needsUpdate = true;
      }
    }

    // Si le stage est EN_COURS et qu'on a dépassé la date de fin effective
    if (stage.dateFinEffective && (stage.statusStage === 'EN_COURS' || newStatus === 'EN_COURS')) {
      const dateFin = new Date(stage.dateFinEffective);
      dateFin.setHours(0, 0, 0, 0);
      if (today > dateFin) {
        newStatus = 'EXPIRE';
        needsUpdate = true;
      }
    }

    // Mettre à jour en base si nécessaire
    if (needsUpdate) {
      await stage.update({ statusStage: newStatus });
      stage.statusStage = newStatus; // Mettre à jour l'objet local aussi
    }
  }

  const items = stages.map(stage => {
    // Verifier si une convention existe
    const convention = stage.documents && stage.documents.length > 0 ? stage.documents[0] : null;

    // Demande de modification (suspension/annulation) en attente, le cas échéant
    const demandesModif = [...(stage.demandesModification || [])]
      .sort((a, b) => new Date(b.createdDate) - new Date(a.createdDate));
    const demandeModif = demandesModif.find(d => d.status === 'EN_ATTENTE') || null;
    // Dernière décision de la DRH (suspension programmée / en cours, annulation, rejet)
    const decisionModif = demandesModif.find(d => d.status !== 'EN_ATTENTE') || null;

    return {
      idstage: stage.idstage,
      typeStage: stage.typeStage,
      niveau: stage.niveau,
      domaineStage: stage.domaineStage,
      // Direction et service choisis (affichés et corrigeables dans « Mes stages »)
      direction_iddirection: stage.direction_iddirection,
      service_idservice: stage.service_idservice,
      dureeStage: stage.dureeStage,
      dateDebutSouhaitee: stage.dateDebutSouhaitee,
      dateDebutEffective: stage.dateDebutEffective,
      dateFinEffective: stage.dateFinEffective,
      statusStage: stage.statusStage,
      motifRefus: stage.motifRefus,
      documentsRejetes: stage.documentsRejetes,
      createdDate: stage.createdDate,
      hasConvention: !!convention,
      conventionFilename: convention ? convention.document_filename : null,
      // Documents soumis par le candidat (métadonnées uniquement, pas les BLOBs)
      cv_filename: stage.cv_filename,
      cnib_filename: stage.cnib_filename,
      casierJudiciaire_filename: stage.casierJudiciaire_filename,
      lettreMotivation_filename: stage.lettreMotivation_filename,
      lettreRecommandation_filename: stage.lettreRecommandation_filename,
      aLettreRecommandation: aLettreRecommandation(stage),
      dernierDiplome_filename: stage.dernierDiplome_filename,
      // Demande de modification en attente (null si aucune)
      demandeModifEnCours: demandeModif
        ? {
          id: demandeModif.id, type: demandeModif.type, dateDebut: demandeModif.dateDebut,
          dateReprise: demandeModif.dateReprise, createdDate: demandeModif.createdDate,
        }
        : null,
      // Dernière décision sur une suspension / annulation (dates retenues ou motif du rejet)
      decisionModif: decisionModif
        ? {
          id: decisionModif.id, type: decisionModif.type, status: decisionModif.status,
          dateDebutRetenue: decisionModif.dateDebutRetenue, dateRepriseRetenue: decisionModif.dateRepriseRetenue,
          dateFinReportee: finStageReportee(decisionModif, stage),
          motif: decisionModif.reponse_drh, processedDate: decisionModif.processedDate,
          appliquee: !!decisionModif.appliqueeLe, reprise: !!decisionModif.repriseLe,
        }
        : null,
      // Autorisation de renouvellement active (null si aucune valide)
      autorisationRenouvellement: (() => {
        const a = stage.autorisationsRenouvellement && stage.autorisationsRenouvellement[0];
        return a ? { id: a.id, expiresAt: a.expiresAt } : null;
      })(),
      // Infos de renouvellement si ce stage est issu d'un renouvellement
      stage_parent_idstage: stage.stage_parent_idstage || null,
      renouvellement: (() => {
        const r = stage.renouvellementsNouveaux && stage.renouvellementsNouveaux[0];
        if (!r) return null;
        return {
          idrenouvellement: r.idrenouvellement,
          statusRenouvellement: r.statusRenouvellement,
          motifRefus: r.motifRefus,
          lettreNonConforme: !!r.lettreNonConforme,
          lettreFilename: r.lettreMotivationRenouvellement_filename,
          conventionFilename: r.stageNouveau?.documents?.[0]?.document_filename || null,
          stageNouveauId: r.stage_nouveau_idstage || null,
          stageNouveauDateDebut: r.stageNouveau?.dateDebutEffective || null,
          stageNouveauDateFin: r.stageNouveau?.dateFinEffective || null,
          stageNouveauStatus: r.stageNouveau?.statusStage || null,
        };
      })(),
    };
  });

  // Stage déjà renouvelé (un renouvellement le prolonge, quel que soit son statut) : la suite de la
  // chaîne se demande depuis ce renouvellement. Les renouvellements font partie de la même liste.
  const parentsRenouveles = new Set(items.map(i => i.stage_parent_idstage).filter(Boolean));
  for (const item of items) item.dejaRenouvele = parentsRenouveles.has(item.idstage);

  // Le renouvellement prolonge le stage initial : statut « PROLONGE » et durée totale (comme côté admin)
  await enrichirAvecChaine(items);

  // Rapport : un seul point d'entrée, sur la demande de stage initiale (racine de la chaîne)
  for (const item of items) {
    item.rapportInfo = item.stage_parent_idstage ? null : await getEtatRapportChaine(item.idstage, candidatId);
  }
  return items;
};

/**
 * Soumettre une demande de stage
 */
const soumettreDemandeStage = async (candidatId, data, files) => {
  // Vérifier que le candidat existe
  const candidat = await Candidat.findOne({
    where: { idcandidats: candidatId, del: 0 },
  });

  if (!candidat) {
    throw new Error('Candidat non trouvé');
  }

  // Autorisation exceptionnelle de l'admin : lève la pause et le blocage « rapport en évaluation »
  const autorisation = await autorisationDemande.getAutorisationActive(candidatId);

  // Vérifier qu'il n'a pas déjà un stage actif (en attente, en traitement, accepté, en cours ou rapport soumis)
  const stageActif = await Stage.findOne({
    where: {
      candidats_idcandidats: candidatId,
      statusStage: {
        [Op.in]: statutsBloquants(autorisation),
      },
      del: 0,
    },
  });

  if (stageActif) {
    const messages = {
      EN_ATTENTE: 'Vous avez déjà une demande de stage en attente de traitement',
      EN_COURS_DE_TRAITEMENT: 'Vous avez déjà une demande de stage en cours de traitement',
      ACCEPTE: 'Vous avez déjà un stage accepté. Veuillez attendre le début de votre stage',
      EN_COURS: 'Vous avez déjà un stage en cours',
      RAPPORT_SOUMIS: 'Vous avez un stage dont le rapport est en cours d\'évaluation',
    };
    throw new Error(messages[stageActif.statusStage] || MESSAGES_STAGE_ACTIF[stageActif.statusStage] || 'Vous avez déjà un stage actif');
  }

  // Préparer les données du stage
  if (!data.direction_iddirection) {
    throw new Error('La direction est requise pour soumettre une demande de stage');
  }
  if (!data.service_idservice) {
    throw new Error('Le service est requis pour soumettre une demande de stage');
  }

  // Date de début souhaitée : le 1er d'un mois à venir seulement (2026-12-17 ; le 15 était encore accepté au dépôt)
  const debutSouhaite = new Date(data.dateDebutSouhaitee);
  if (!data.dateDebutSouhaitee || Number.isNaN(debutSouhaite.getTime())) {
    throw new Error('La date de début souhaitée est requise');
  }
  if (debutSouhaite.getUTCDate() !== 1) {
    throw new Error('La date de début souhaitée doit être le 1er du mois');
  }
  if (debutSouhaite <= new Date()) {
    throw new Error('La date de début souhaitée doit être dans le futur');
  }

  // Limites de durée : 6 mois par service à vie, 6 mois par année civile, pause après le dernier stage
  // (l'autorisation de l'admin lève la pause et, s'il l'a choisi, les limites de 6 mois)
  if (!autorisation?.leverLimites) {
    verifierLimitesStage({
      stages: await chargerStagesAcceptes(candidatId),
      serviceId: parseInt(data.service_idservice, 10),
      debut: data.dateDebutSouhaitee,
      dureeMois: parseInt(data.dureeStage, 10),
      verifierPause: !autorisation,
    });
  }
  if (!data.domaineStage?.trim()) {
    throw new Error('Le domaine de stage est requis');
  }


  const stageData = {
    candidats_idcandidats: candidatId,
    typeStage: data.typeStage,
    domaineStage: data.domaineStage.trim(),
    direction_iddirection: parseInt(data.direction_iddirection),
    service_idservice: parseInt(data.service_idservice),
    dureeStage: parseInt(data.dureeStage),
    dateDebutSouhaitee: data.dateDebutSouhaitee,
    statusStage: 'EN_ATTENTE',
    estRenouvellement: 0,
  };

  // Ajouter le niveau si c'est un stage de soutenance ou perfectionnement
  if (data.typeStage === 'SOUTENANCE' || data.typeStage === 'PERFECTIONNEMENT') {
    if (!data.niveau) {
      throw new Error('Le niveau est obligatoire pour ce type de stage');
    }
    // Mêmes listes que le formulaire : BAC PRO seulement en soutenance (fin d'études)
    const niveauxAutorises = data.typeStage === 'SOUTENANCE'
      ? ['BAC_PRO', 'LICENCE', 'MASTER', 'DOCTORAT']
      : ['CAP', 'BEPC', 'BEP', 'BAC', 'LICENCE', 'MASTER', 'DOCTORAT'];
    if (!niveauxAutorises.includes(data.niveau)) {
      throw new Error('Niveau invalide pour ce type de stage');
    }
    stageData.niveau = data.niveau;
  }

  // Valider les fichiers obligatoires
  if (!files.cv)                   throw new Error('Le CV est requis');
  if (!files.cnib)                 throw new Error('La CNIB est requise');
  if (!files.casierJudiciaire)     throw new Error('Le casier judiciaire est requis');
  if (!files.lettreMotivation)     throw new Error('La lettre de motivation est requise');

  // Lettre de recommandation : exigée pour la SOUTENANCE uniquement (pas pour le perfectionnement)
  if (data.typeStage !== 'PERFECTIONNEMENT' && !files.lettreRecommandation) {
    throw new Error('La lettre de recommandation est requise');
  }

  if (!files.dernierDiplome) {
    throw new Error('Le dernier diplôme (fichier PDF) est obligatoire');
  }

  // Ajouter les fichiers s'ils sont présents
  if (files.cv) {
    stageData.cv_path = fileStorage.saveFile(files.cv.buffer, files.cv.originalname, 'stages');
    stageData.cv = null;
    stageData.cv_filename = files.cv.originalname;
    stageData.cv_size = files.cv.size;
  }

  if (files.cnib) {
    stageData.cnib_path = fileStorage.saveFile(files.cnib.buffer, files.cnib.originalname, 'stages');
    stageData.cnib = null;
    stageData.cnib_filename = files.cnib.originalname;
    stageData.cnib_size = files.cnib.size;
  }

  if (files.casierJudiciaire) {
    stageData.casierJudiciaire_path = fileStorage.saveFile(files.casierJudiciaire.buffer, files.casierJudiciaire.originalname, 'stages');
    stageData.casierJudiciaire = null;
    stageData.casierJudiciaire_filename = files.casierJudiciaire.originalname;
    stageData.casierJudiciaire_size = files.casierJudiciaire.size;
  }

  if (files.lettreMotivation) {
    stageData.lettreMotivation_path = fileStorage.saveFile(files.lettreMotivation.buffer, files.lettreMotivation.originalname, 'stages');
    stageData.lettreMotivation = null;
    stageData.lettreMotivation_filename = files.lettreMotivation.originalname;
    stageData.lettreMotivation_size = files.lettreMotivation.size;
  }

  if (files.lettreRecommandation) {
    stageData.lettreRecommandation_path = fileStorage.saveFile(files.lettreRecommandation.buffer, files.lettreRecommandation.originalname, 'stages');
    stageData.lettreRecommandation = null;
    stageData.lettreRecommandation_filename = files.lettreRecommandation.originalname;
    stageData.lettreRecommandation_size = files.lettreRecommandation.size;
  }

  if (files.dernierDiplome) {
    stageData.dernierDiplome_path = fileStorage.saveFile(files.dernierDiplome.buffer, files.dernierDiplome.originalname, 'stages');
    stageData.dernierDiplome = null;
    stageData.dernierDiplome_filename = files.dernierDiplome.originalname;
    stageData.dernierDiplome_size = files.dernierDiplome.size;
  }

  // Créer la demande de stage
  const stage = await Stage.create(stageData);
  if (autorisation) await autorisationDemande.consommer(autorisation, stage.idstage);

  // Envoyer email de confirmation + notifier les agents en arrière-plan : la demande
  // est déjà créée en base, on ne doit pas faire attendre le candidat pendant que
  // l'API envoie un email à chaque agent abonné (cumul de plusieurs secondes par envoi SMTP).
  (async () => {
    try {
      const stageForEmail = {
        typeStage: stage.typeStage,
        domaineStage: stage.domaineStage,
        dureeStage: stage.dureeStage,
        dateDebutSouhaitee: stage.dateDebutSouhaitee,
      };
      await emailService.sendDemandeStageRecueEmail(candidat, stageForEmail);
      console.log(`📧 Email de confirmation de demande envoyé à ${candidat.email}`);
      // Notifier les agents de la direction ayant la permission STAGE
      await notifService.onNouvelleDemandeStage(candidat, { ...stageForEmail, direction_iddirection: stage.direction_iddirection });
    } catch (emailError) {
      console.error('❌ Erreur envoi email confirmation demande:', emailError);
    }
  })();

  return {
    idstage: stage.idstage,
    typeStage: stage.typeStage,
    domaineStage: stage.domaineStage,
    dureeStage: stage.dureeStage,
    dateDebutSouhaitee: stage.dateDebutSouhaitee,
    statusStage: stage.statusStage,
    createdDate: stage.createdDate,
  };
};

/**
 * Stages acceptés du candidat (convention jointe), au format attendu par limitesStage.util :
 * [{ serviceId, debut, fin }]. Un renouvellement sans service reprend celui de son stage d'origine. Un stage suspendu
 * donne une période avant et une après la suspension : les jours de suspension ne comptent dans aucune limite.
 * @param {number} candidatId
 * @param {{ transaction?: object }} [options]
 */
const chargerStagesAcceptes = async (candidatId, { transaction } = {}) => {
  const tous = await Stage.findAll({
    where: { candidats_idcandidats: candidatId, del: 0 },
    attributes: ['idstage', 'stage_parent_idstage', 'service_idservice', 'statusStage', 'dateDebutEffective', 'dateFinEffective', 'dureeStage'],
    transaction,
  });
  const parId = new Map(tous.map(s => [s.idstage, s]));
  const serviceDe = (s) => {
    let x = s;
    for (let i = 0; x && !x.service_idservice && x.stage_parent_idstage && i < 20; i++) x = parId.get(x.stage_parent_idstage);
    return x?.service_idservice || null;
  };
  const acceptes = tous.filter(s => STATUTS_STAGE_ACCEPTE.includes(s.statusStage) && s.dateDebutEffective);
  const suspensions = acceptes.length
    ? (await DemandeModificationStage.findAll({
        where: { stage_idstage: { [Op.in]: acceptes.map(s => s.idstage) }, del: 0, status: 'APPROUVEE', type: 'SUSPENSION' },
        transaction,
      }))
        // Ignorées : anciennes suspensions sans dates, suspensions devenues sans objet (stage fini avant leur début)
        .filter(d => d.dateDebutRetenue && d.dateRepriseRetenue && !(d.repriseLe && !d.dateFinAvantSuspension))
    : [];
  return acceptes.flatMap(s => {
    const serviceId = serviceDe(s);
    const periode = {
      debut: s.dateDebutEffective,
      fin: s.dateFinEffective || calculerDateFin(s.dateDebutEffective, s.dureeStage || 1),
    };
    const siennes = suspensions.filter(d => d.stage_idstage === s.idstage);
    if (!siennes.length) return [{ serviceId, ...periode }];
    return retirerSuspensions(periode, siennes.map(d => ({
      debut: d.dateDebutRetenue, reprise: d.dateRepriseRetenue, reprisLe: d.repriseLe,
    }))).map(p => ({ serviceId, ...p }));
  });
};

// Statuts qui empêchent une nouvelle demande (mêmes que soumettreDemandeStage)
const STATUTS_BLOQUANT_NOUVELLE_DEMANDE = [
  'EN_ATTENTE', 'EN_COURS_DE_TRAITEMENT', 'PROGRAMMATION_EN_COURS', 'ACCEPTE', 'EN_COURS', 'SUSPENDU', 'RAPPORT_SOUMIS',
];
// Avec l'autorisation de l'admin, un rapport en évaluation (attestation pas encore délivrée) ne bloque plus
const statutsBloquants = (autorisation) => STATUTS_BLOQUANT_NOUVELLE_DEMANDE
  .filter(s => !(autorisation && s === 'RAPPORT_SOUMIS'));
const MESSAGES_STAGE_ACTIF = {
  EN_ATTENTE: 'Vous avez déjà une demande de stage en attente de traitement.',
  EN_COURS_DE_TRAITEMENT: 'Vous avez déjà une demande de stage en cours de traitement.',
  PROGRAMMATION_EN_COURS: 'Vous avez déjà une demande de stage en cours de programmation.',
  SUSPENDU: 'Votre stage est suspendu : il doit d\'abord reprendre ou être annulé.',
  ACCEPTE: 'Vous avez déjà un stage accepté : attendez le début de votre stage.',
  EN_COURS: 'Vous avez déjà un stage en cours.',
  RAPPORT_SOUMIS: 'Votre rapport de stage est en cours d\'évaluation.',
};

/**
 * Le candidat peut-il déposer une nouvelle demande de stage, et sinon pourquoi ? (2026-12-04, avis flottant de
 * l'espace candidat). Mêmes règles que soumettreDemandeStage + limitesStage.util ; les limites qui dépendent du
 * service choisi (6 mois par service) ou de la durée demandée sont données à titre d'information.
 * @returns {Promise<{ peutDeposer: boolean, raison: 'STAGE_ACTIF'|'PAUSE'|null, message: string|null,
 *   dateDisponible: string|null, servicesFermes: Array<{ idservice: number, nom: string }>,
 *   anneeEnCours: { annee: number, moisFaits: number, moisRestants: number },
 *   derogation: { expiresAt: Date, leverLimites: boolean }|null }>} derogation = autorisation exceptionnelle de l'admin
 */
const getEligibiliteNouvelleDemande = async (candidatId, maintenant = new Date()) => {
  const stages = await chargerStagesAcceptes(candidatId);

  // Services fermés (6 mois atteints) — information pour le choix du service
  const idsServices = [...new Set(stages.map(s => s.serviceId).filter(Boolean))]
    .filter(id => moisDansService(stages, id) >= MAX_MOIS_PAR_SERVICE);
  const services = idsServices.length
    ? await Service.findAll({ where: { idservice: { [Op.in]: idsServices } }, attributes: ['idservice', 'accronyme', 'description'] })
    : [];
  const servicesFermes = services.map(s => ({ idservice: s.idservice, nom: s.accronyme || s.description }));

  const annee = maintenant.getFullYear();
  const moisFaits = versMois(joursAcceptesParAnnee(stages)[annee] || 0);
  const anneeEnCours = { annee, moisFaits, moisRestants: Math.max(0, MAX_MOIS_PAR_ANNEE - moisFaits) };
  const autorisation = await autorisationDemande.getAutorisationActive(candidatId, maintenant);
  const derogation = autorisation && { expiresAt: autorisation.expiresAt, leverLimites: !!autorisation.leverLimites };
  const base = { servicesFermes, anneeEnCours, derogation };

  const stageActif = await Stage.findOne({
    where: { candidats_idcandidats: candidatId, del: 0, statusStage: { [Op.in]: statutsBloquants(autorisation) } },
    attributes: ['statusStage'],
  });
  if (stageActif) {
    return {
      ...base, peutDeposer: false, raison: 'STAGE_ACTIF', statutBloquant: stageActif.statusStage,
      message: MESSAGES_STAGE_ACTIF[stageActif.statusStage], dateDisponible: null,
    };
  }

  const { dateMin, pauseMois, finDernierStage } = calculerPause(stages);
  const aujourdhui = new Date(Date.UTC(maintenant.getFullYear(), maintenant.getMonth(), maintenant.getDate())).toISOString().split('T')[0];
  if (!autorisation && dateMin && aujourdhui < dateMin) {
    const fr = (d) => new Date(`${d}T00:00:00Z`).toLocaleDateString('fr-FR', { timeZone: 'UTC' });
    return {
      ...base,
      peutDeposer: false,
      raison: 'PAUSE',
      message: `Votre dernier stage s'est terminé le ${fr(finDernierStage)} : un repos de ${pauseMois} mois est obligatoire avant une nouvelle demande.`,
      dateDisponible: dateMin,
    };
  }
  return { ...base, peutDeposer: true, raison: null, message: null, dateDisponible: null };
};

// Changement de type par le candidat (2026-11-27) : seulement avant l'approbation
const STATUTS_TYPE_MODIFIABLE = ['EN_ATTENTE', 'EN_COURS_DE_TRAITEMENT'];
const NIVEAUX_PAR_TYPE = {
  SOUTENANCE: ['BAC_PRO', 'LICENCE', 'MASTER', 'DOCTORAT'],
  PERFECTIONNEMENT: ['CAP', 'BEPC', 'BEP', 'BAC', 'LICENCE', 'MASTER', 'DOCTORAT'],
};

/** Le dossier contient-il déjà une lettre de recommandation (même masquée en perfectionnement) ? */
const aLettreRecommandation = (stage) => !!(
  stage.getDataValue('lettreRecommandation_path') || stage.getDataValue('lettreRecommandation_filename')
);

/**
 * Le candidat change le type de sa demande de stage (soutenance ↔ perfectionnement), avant l'approbation.
 * - Vers SOUTENANCE : la lettre de recommandation est demandée si le dossier n'en a pas déjà une.
 * - Vers PERFECTIONNEMENT : la lettre déjà déposée est conservée mais masquée (getter du modèle Stage).
 * - Le niveau doit appartenir à la liste du nouveau type (BAC PRO : soutenance ; CAP à BAC : perfectionnement).
 * Agents de la direction prévenus ; journal d'audit STAGE_TYPE_MODIFIE (enregistré par le contrôleur).
 * @returns {Promise<{ stage: object, ancienType: string }>}
 */
const changerTypeStage = async (candidatId, stageId, data, lettreRecommandation = null) => {
  const stage = await Stage.findOne({
    where: { idstage: stageId, candidats_idcandidats: candidatId, del: 0 },
    attributes: { exclude: ['cv', 'cnib', 'casierJudiciaire', 'lettreMotivation', 'lettreRecommandation', 'dernierDiplome'] },
  });
  if (!stage) throw new Error('Demande de stage non trouvée');
  if (stage.stage_parent_idstage || stage.estRenouvellement) {
    throw new Error('Le type d\'un renouvellement ne peut pas être modifié');
  }
  if (!STATUTS_TYPE_MODIFIABLE.includes(stage.statusStage)) {
    throw new Error('Le type ne peut plus être modifié : votre demande a déjà été examinée');
  }

  const nouveauType = data.typeStage;
  if (!NIVEAUX_PAR_TYPE[nouveauType]) throw new Error('Type de stage invalide');
  if (nouveauType === stage.typeStage) throw new Error('Votre demande est déjà de ce type');

  const niveau = data.niveau || stage.niveau;
  if (!niveau || !NIVEAUX_PAR_TYPE[nouveauType].includes(niveau)) {
    throw new Error(nouveauType === 'SOUTENANCE'
      ? 'Choisissez un niveau valable pour un stage de soutenance (BAC PRO, Licence, Master ou Doctorat)'
      : 'Choisissez un niveau valable pour un stage de perfectionnement');
  }

  const maj = { typeStage: nouveauType, niveau, lastmodifiedDate: new Date() };
  let cheminLettre = null;
  if (nouveauType === 'SOUTENANCE') {
    if (lettreRecommandation) {
      cheminLettre = fileStorage.saveFile(lettreRecommandation.buffer, lettreRecommandation.originalname, 'stages');
      Object.assign(maj, {
        lettreRecommandation_path: cheminLettre,
        lettreRecommandation: null,
        lettreRecommandation_filename: lettreRecommandation.originalname,
        lettreRecommandation_size: lettreRecommandation.size,
      });
    } else if (!aLettreRecommandation(stage)) {
      throw new Error('La lettre de recommandation est requise pour un stage de soutenance');
    }
  }

  const ancienType = stage.typeStage;
  try {
    await stage.update(maj);
  } catch (err) {
    if (cheminLettre) fileStorage.deleteFile(cheminLettre);
    throw err;
  }

  const candidat = await Candidat.findByPk(candidatId, { attributes: ['idcandidats', 'nom', 'prenom'] });
  notifService.onTypeStageModifie(candidat, stage, ancienType)
    .catch(err => console.error('[Stage] Notification changement de type :', err.message));

  return {
    stage: {
      idstage: stage.idstage,
      typeStage: stage.typeStage,
      niveau: stage.niveau,
      statusStage: stage.statusStage,
      lettreRecommandation_filename: stage.lettreRecommandation_filename,
      aLettreRecommandation: aLettreRecommandation(stage),
    },
    ancienType,
  };
};

/**
 * Le candidat corrige la direction et / ou le service de sa demande de stage (2026-12-15), comme le type :
 * demande initiale seulement, avant l'approbation (En attente / En traitement) ou rejetée (correction avant la
 * re-soumission : la demande renvoyée part à la nouvelle direction), statut conservé.
 * Le service doit appartenir à la direction (table direction_service) et respecter la limite de 6 mois par service.
 * Agents de l'ancienne et de la nouvelle direction prévenus ; journal d'audit STAGE_DIRECTION_MODIFIEE (contrôleur).
 * @returns {Promise<{ stage: object, avant: { directionId, serviceId } }>}
 */
const STATUTS_DIRECTION_MODIFIABLE = [...STATUTS_TYPE_MODIFIABLE, 'REJETE'];

const changerDirectionServiceStage = async (candidatId, stageId, data) => {
  const { Direction, DirectionService } = require('../models');
  const stage = await Stage.findOne({
    where: { idstage: stageId, candidats_idcandidats: candidatId, del: 0 },
    attributes: ['idstage', 'domaineStage', 'statusStage', 'stage_parent_idstage', 'estRenouvellement',
      'direction_iddirection', 'service_idservice', 'dateDebutSouhaitee', 'dureeStage'],
  });
  if (!stage) throw new Error('Demande de stage non trouvée');
  if (stage.stage_parent_idstage || stage.estRenouvellement) {
    throw new Error('La direction d\'un renouvellement ne peut pas être modifiée');
  }
  if (!STATUTS_DIRECTION_MODIFIABLE.includes(stage.statusStage)) {
    throw new Error('La direction et le service ne peuvent plus être modifiés : votre demande a déjà été approuvée');
  }

  const directionId = parseInt(data.direction_iddirection, 10);
  const serviceId = parseInt(data.service_idservice, 10);
  if (!directionId) throw new Error('Choisissez une direction');
  if (!serviceId) throw new Error('Choisissez un service');
  if (directionId === stage.direction_iddirection && serviceId === stage.service_idservice) {
    throw new Error('Votre demande est déjà dans cette direction et ce service');
  }

  const direction = await Direction.findOne({ where: { iddirection: directionId, del: 0 } });
  if (!direction) throw new Error('Direction introuvable');
  const service = await Service.findOne({ where: { idservice: serviceId, del: 0 } });
  const lien = service && await DirectionService.findOne({
    where: { direction_iddirection: directionId, service_idservice: serviceId },
  });
  if (!lien) throw new Error('Ce service n\'appartient pas à la direction choisie');

  // Même contrôle qu'au dépôt pour le service (la pause a déjà été vérifiée au dépôt)
  if (serviceId !== stage.service_idservice && !(await autorisationDemande.limitesLeveesPourStage(stage.idstage))) {
    verifierLimitesStage({
      stages: await chargerStagesAcceptes(candidatId),
      serviceId,
      debut: stage.dateDebutSouhaitee,
      dureeMois: parseInt(stage.dureeStage, 10),
      verifierPause: false,
    });
  }

  const avant = { directionId: stage.direction_iddirection, serviceId: stage.service_idservice };
  await stage.update({ direction_iddirection: directionId, service_idservice: serviceId, lastmodifiedDate: new Date() });

  const candidat = await Candidat.findByPk(candidatId, { attributes: ['idcandidats', 'nom', 'prenom'] });
  notifService.onDirectionStageModifiee(candidat, stage, avant.directionId, direction, service)
    .catch(err => console.error('[Stage] Notification changement de direction :', err.message));

  return {
    stage: {
      idstage: stage.idstage,
      direction_iddirection: directionId,
      service_idservice: serviceId,
      statusStage: stage.statusStage,
    },
    avant,
  };
};

/**
 * Remonte la chaîne parent pour trouver le stage racine (stage initial).
 * Un renouvellement pointe vers son parent via stage_parent_idstage.
 */
const findChainRoot = async (stageId) => {
  let current = await Stage.findOne({ where: { idstage: stageId, del: 0 } });
  while (current?.stage_parent_idstage) {
    const parent = await Stage.findOne({ where: { idstage: current.stage_parent_idstage, del: 0 } });
    if (!parent) break;
    current = parent;
  }
  return current;
};

/**
 * Retourne tous les stages de la chaîne (racine + renouvellements) via BFS.
 */
const findAllChainMembers = async (rootId, candidatId) => {
  const members = [];
  const toVisit = [rootId];
  while (toVisit.length) {
    const id = toVisit.shift();
    const children = await Stage.findAll({
      where: { stage_parent_idstage: id, candidats_idcandidats: candidatId, del: 0 },
    });
    for (const c of children) {
      members.push(c);
      toVisit.push(c.idstage);
    }
  }
  return members;
};

// Stages d'une chaîne encore « vivants » : la chaîne n'est pas terminée tant qu'il en reste un
// (renouvellement demandé, en traitement, approuvé, accepté, en cours ou suspendu).
const STATUTS_CHAINE_ACTIVE = ['EN_ATTENTE', 'EN_COURS_DE_TRAITEMENT', 'PROGRAMMATION_EN_COURS', 'ACCEPTE', 'EN_COURS', 'SUSPENDU'];
// Stages qui ne comptent pas dans la chaîne (demande refusée ou annulée)
const STATUTS_HORS_CHAINE = ['REJETE', 'ANNULE'];
// Stages finis (rapport possible)
const STATUTS_FINIS = ['EXPIRE', 'TERMINE'];

/**
 * État du rapport pour une chaîne (stage initial + renouvellements) — règle unique utilisée
 * à la fois pour la soumission et pour l'affichage du bouton côté candidat.
 *
 * Un seul rapport par chaîne, porté par le stage racine. Il ne peut être soumis qu'après la
 * fin du dernier stage de la chaîne (aucun renouvellement actif, dernier stage expiré/terminé),
 * sauf autorisation accordée par l'administration (soumission anticipée, comme l'autorisation
 * de renouvellement).
 *
 * @returns {Promise<{ peutSoumettre: boolean, message: string|null, rapportExiste: boolean,
 *   autorisation: { id: number, expiresAt: Date }|null, finChaine: string|null }>}
 */
const getEtatRapportChaine = async (rootId, candidatId) => {
  const root = await Stage.findOne({ where: { idstage: rootId, candidats_idcandidats: candidatId, del: 0 } });
  if (!root) throw new Error('Stage non trouvé ou accès non autorisé');

  // Un rapport par chaîne (stage_idstage unique en base, lignes supprimées comprises). Refusé ou supprimé par
  // l'administration (2026-12-04) : le candidat le remplace par un nouveau, sur la même ligne.
  const rapport = await RapportStage.findOne({
    where: { stage_idstage: rootId },
    attributes: ['idrapport', 'statusRapport', 'motifRefus', 'del'],
  });
  if (rapport && rapport.del === 0 && rapport.statusRapport !== 'REFUSE') {
    return { peutSoumettre: false, message: 'Le rapport de ce stage a déjà été soumis.', rapportExiste: true, autorisation: null, finChaine: null };
  }
  if (rapport) {
    const refuse = rapport.del === 0;
    return {
      peutSoumettre: true,
      message: refuse
        ? `Votre rapport a été refusé${rapport.motifRefus ? ` : ${rapport.motifRefus}` : '.'} Vous pouvez déposer un nouveau rapport.`
        : 'Votre rapport a été retiré par l\'administration. Vous pouvez déposer un nouveau rapport.',
      rapportExiste: false,
      remplacement: true,
      autorisation: null,
      finChaine: null,
    };
  }

  const membres = [root, ...(await findAllChainMembers(rootId, candidatId))]
    .filter(s => !STATUTS_HORS_CHAINE.includes(s.statusStage));
  const actifs = membres.filter(s => STATUTS_CHAINE_ACTIVE.includes(s.statusStage));
  // Dernier stage de la chaîne = celui qui se termine le plus tard
  const dernier = membres.reduce((acc, s) =>
    (!acc || String(s.dateFinEffective || '') > String(acc.dateFinEffective || '')) ? s : acc, null);
  const finChaine = dernier?.dateFinEffective || null;

  const autorisation = await AutorisationRapportStage.findOne({
    where: { stage_idstage: rootId, del: 0, usedAt: null, expiresAt: { [Op.gt]: new Date() } },
    attributes: ['id', 'expiresAt'],
  });
  if (autorisation) {
    return { peutSoumettre: true, message: null, rapportExiste: false, autorisation: autorisation.toJSON(), finChaine };
  }

  const fmt = (d) => d ? new Date(d).toLocaleDateString('fr-FR') : '';
  if (actifs.length > 0) {
    const renouvellementActif = actifs.some(s => s.stage_parent_idstage);
    const message = renouvellementActif
      ? `Votre stage est prolongé${finChaine ? ` jusqu'au ${fmt(finChaine)}` : ''} : vous soumettrez votre rapport à la fin du renouvellement.`
      : `Vous pourrez soumettre votre rapport à la fin de votre stage${finChaine ? ` (${fmt(finChaine)})` : ''}.`;
    return { peutSoumettre: false, message, rapportExiste: false, autorisation: null, finChaine };
  }
  if (dernier && STATUTS_FINIS.includes(dernier.statusStage)) {
    return { peutSoumettre: true, message: null, rapportExiste: false, autorisation: null, finChaine };
  }
  return { peutSoumettre: false, message: 'Le rapport n\'est pas encore disponible pour ce stage.', rapportExiste: false, autorisation: null, finChaine };
};

/**
 * Soumettre le rapport de stage — point d'entrée unique pour la demande de stage et ses
 * renouvellements. Quel que soit le stage de la chaîne transmis, le rapport est attaché au
 * stage racine et la règle de getEtatRapportChaine s'applique.
 */
const soumettreRapportStage = async (candidatId, stageId, data, file) => {
  // Vérifier que le stage existe et appartient au candidat
  const stage = await Stage.findOne({
    where: { idstage: stageId, candidats_idcandidats: candidatId, del: 0 },
  });
  if (!stage) throw new Error('Stage non trouvé ou accès non autorisé');

  // Le rapport est toujours porté par le stage initial de la chaîne
  const root = await findChainRoot(stageId);
  const etat = await getEtatRapportChaine(root.idstage, candidatId);
  if (!etat.peutSoumettre) throw new Error(etat.message || 'Le rapport ne peut pas être soumis pour le moment');

  if (!file?.buffer) throw new Error('Le fichier du rapport est obligatoire');

  try {
    const rapportPath = fileStorage.saveFile(file.buffer, file.originalname, 'rapports');

    const champs = {
      titreRapport: data.titreRapport,
      natureRapport: data.natureRapport || 'RAPPORT_STAGE',
      rapportPdf: null,
      rapportPdf_path: rapportPath,
      rapportPdf_filename: file.originalname,
      rapportPdf_size: file.size,
      statusRapport: 'SOUMIS',
      createdDate: new Date(),
    };
    // Rapport refusé ou supprimé : la même ligne reçoit le nouveau rapport (stage_idstage est unique en base),
    // l'évaluation précédente est effacée. Sinon, création du rapport lié à la racine de la chaîne.
    const precedent = etat.remplacement
      ? await RapportStage.findOne({ where: { stage_idstage: root.idstage } })
      : null;
    const rapport = precedent
      ? await precedent.update({
        ...champs,
        noteRapport: null, commentaireEvaluateur: null, motifRefus: null, evaluePar: null, dateEvaluation: null, del: 0,
      })
      : await RapportStage.create({ stage_idstage: root.idstage, ...champs });

    // Passer à RAPPORT_SOUMIS les stages finis de la chaîne. Un stage encore en cours
    // (soumission anticipée autorisée par l'administration) n'est pas interrompu.
    const chainMembers = await findAllChainMembers(root.idstage, candidatId);
    const finisIds = [root, ...chainMembers]
      .filter(s => STATUTS_FINIS.includes(s.statusStage))
      .map(s => s.idstage);
    if (finisIds.length > 0) {
      await Stage.update({ statusStage: 'RAPPORT_SOUMIS' }, { where: { idstage: { [Op.in]: finisIds } } });
      // Les renouvellements dont le stage est fini passent TERMINE (jamais un renouvellement en cours)
      await RenouvellementStage.update(
        { statusRenouvellement: 'TERMINE' },
        {
          where: {
            stage_nouveau_idstage: { [Op.in]: finisIds },
            statusRenouvellement: { [Op.in]: ['EN_COURS', 'ACCEPTE', 'EXPIRE'] },
            del: 0,
          },
        }
      );
    }

    // Consommer l'autorisation de soumission anticipée, le cas échéant
    if (etat.autorisation) {
      await AutorisationRapportStage.update({ usedAt: new Date() }, { where: { id: etat.autorisation.id } });
    }

    return {
      idrapport: rapport.idrapport,
      titreRapport: rapport.titreRapport,
      natureRapport: rapport.natureRapport,
      statusRapport: rapport.statusRapport,
      filename: rapport.rapportPdf_filename,
      createdDate: rapport.createdDate,
    };
  } catch (err) {
    console.error('Erreur lors de la création du rapport:', err);
    throw new Error(`Erreur lors de l'enregistrement du rapport: ${err.message}`);
  }
};

/**
 * Récupérer les infos de convention pour le modal de renouvellement
 * Retourne les infos de la convention (sans le blob) + confirmation qu'elle existe
 */
const getConventionPourRenouvellement = async (candidatId, stageId) => {
  // Vérifier que le stage existe et appartient au candidat
  const stage = await Stage.findOne({
    where: {
      idstage: stageId,
      candidats_idcandidats: candidatId,
      del: 0,
    },
    attributes: { exclude: ['cv', 'cnib', 'casierJudiciaire', 'lettreMotivation', 'lettreRecommandation', 'dernierDiplome'] },
  });

  if (!stage) {
    throw new Error('Stage non trouvé ou accès non autorisé');
  }

  const statusValides = ['EN_COURS', 'TERMINE', 'EXPIRE'];
  if (!statusValides.includes(stage.statusStage)) {
    throw new Error('Le renouvellement n\'est disponible que pour un stage en cours, terminé ou expiré');
  }

  // Pour TERMINE/EXPIRE : vérifier qu'une autorisation admin active existe
  const estFinished = ['TERMINE', 'EXPIRE'].includes(stage.statusStage);
  if (estFinished) {
    const autorisation = await AutorisationRenouvellementStage.findOne({
      where: {
        stage_idstage: stageId,
        del: 0,
        usedAt: null,
        expiresAt: { [Op.gt]: new Date() },
      },
    });
    if (!autorisation) {
      throw new Error('Aucune autorisation de renouvellement active pour ce stage. Veuillez contacter l\'administration.');
    }
  }

  // Vérifier la fenêtre de renouvellement (DELAI_RENOUVELLEMENT_JOURS avant la fin) — uniquement pour EN_COURS
  if (!estFinished) {
    if (!stage.dateFinEffective) {
      throw new Error('Date de fin du stage non définie');
    }

    const dateFin = new Date(stage.dateFinEffective);
    dateFin.setHours(0, 0, 0, 0);
    const aujourdhui = new Date();
    aujourdhui.setHours(0, 0, 0, 0);
    const debutFenetre = new Date(dateFin);
    debutFenetre.setDate(debutFenetre.getDate() - DELAI_RENOUVELLEMENT_JOURS);

    if (aujourdhui < debutFenetre) {
      const joursRestants = Math.ceil((debutFenetre - aujourdhui) / (1000 * 60 * 60 * 24));
      throw new Error(`Le renouvellement sera disponible dans ${joursRestants} jours`);
    }

    // Le dernier jour (dateFinEffective) est encore actif — on bloque seulement à partir du lendemain
    if (aujourdhui > dateFin) {
      throw new Error('Le stage est déjà terminé, le renouvellement n\'est plus possible');
    }
  }

  // Vérifier qu'il n'y a pas déjà une demande de renouvellement
  const demandeExistante = await Stage.findOne({
    where: { stage_parent_idstage: stageId, del: 0 },
  });

  if (demandeExistante) {
    throw new Error('Une demande de renouvellement existe déjà pour ce stage');
  }

  // Récupérer la convention depuis document_stage (sans le blob)
  const convention = await DocumentStage.findOne({
    where: {
      stage_idstage: stageId,
      typeDocument: 'CONVENTION',
      del: 0,
    },
    attributes: ['iddocument', 'document_filename', 'document_size', 'dateEmission', 'dateExpiration', 'emetteurNom'],
  });

  return {
    stage: {
      idstage: stage.idstage,
      typeStage: stage.typeStage,
      domaineStage: stage.domaineStage,
      dureeStage: stage.dureeStage,
      dateDebutEffective: stage.dateDebutEffective,
      dateFinEffective: stage.dateFinEffective,
      // Le renouvellement reste dans la direction du stage (une autre direction = nouvelle demande, écran)
      direction_iddirection: stage.direction_iddirection,
      service_idservice: stage.service_idservice,
    },
    convention: convention ? {
      iddocument: convention.iddocument,
      filename: convention.document_filename,
      size: convention.document_size,
      dateEmission: convention.dateEmission,
      emetteurNom: convention.emetteurNom,
    } : null,
    conventionDisponible: !!convention,
  };
};

/**
 * Demander le renouvellement d'un stage
 * Disponible à partir de deux semaines avant la fin du stage (DELAI_RENOUVELLEMENT_JOURS)
 * @param {number} candidatId
 * @param {number} stageId
 * @param {object} data - { dureeDemandee }
 * @param {object} file - fichier lettre de demande (PDF)
 */
const demanderRenouvellement = async (candidatId, stageId, data, file) => {
  // Vérifier que le stage existe et appartient au candidat
  const stage = await Stage.findOne({
    where: {
      idstage: stageId,
      candidats_idcandidats: candidatId,
      del: 0,
    },
  });

  if (!stage) {
    throw new Error('Stage non trouvé ou accès non autorisé');
  }

  const statusValides = ['EN_COURS', 'TERMINE', 'EXPIRE'];
  if (!statusValides.includes(stage.statusStage)) {
    throw new Error('Le renouvellement n\'est possible que pour un stage en cours, terminé ou expiré');
  }

  // Suspension approuvée (programmée ou en cours) ou annulation approuvée : la fin du stage va bouger
  // ou le stage s'arrête — pas de renouvellement tant que la reprise n'a pas eu lieu
  const modificationBloquante = await DemandeModificationStage.findOne({
    where: {
      stage_idstage: stage.idstage, del: 0, status: 'APPROUVEE',
      [Op.or]: [{ type: 'SUSPENSION', repriseLe: null }, { type: 'ANNULATION' }],
    },
    attributes: ['type'],
  });
  if (modificationBloquante) {
    throw new Error(modificationBloquante.type === 'SUSPENSION'
      ? 'Une suspension de ce stage est approuvée : le renouvellement sera possible après la reprise.'
      : 'L\'annulation de ce stage est approuvée : il ne peut pas être renouvelé.');
  }

  // Pour TERMINE/EXPIRE : vérifier et récupérer l'autorisation admin active
  const estFinished = ['TERMINE', 'EXPIRE'].includes(stage.statusStage);
  let autorisationActive = null;

  if (estFinished) {
    autorisationActive = await AutorisationRenouvellementStage.findOne({
      where: {
        stage_idstage: stageId,
        del: 0,
        usedAt: null,
        expiresAt: { [Op.gt]: new Date() },
      },
    });
    if (!autorisationActive) {
      throw new Error('Aucune autorisation de renouvellement active pour ce stage. Veuillez contacter l\'administration.');
    }
  }

  // Vérifications de fenêtre temporelle — uniquement pour EN_COURS
  if (!estFinished) {
    if (!stage.dateFinEffective) {
      throw new Error('Date de fin du stage non définie');
    }

    const dateFin = new Date(stage.dateFinEffective);
    dateFin.setHours(0, 0, 0, 0);
    const aujourdhui = new Date();
    aujourdhui.setHours(0, 0, 0, 0);
    const debutFenetre = new Date(dateFin);
    debutFenetre.setDate(debutFenetre.getDate() - DELAI_RENOUVELLEMENT_JOURS);

    if (aujourdhui < debutFenetre) {
      const joursRestants = Math.ceil((debutFenetre - aujourdhui) / (1000 * 60 * 60 * 24));
      throw new Error(`Le renouvellement sera disponible dans ${joursRestants} jours`);
    }

    // Le dernier jour (dateFinEffective) est encore actif — on bloque seulement à partir du lendemain
    if (aujourdhui > dateFin) {
      throw new Error('Le stage est déjà terminé, le renouvellement n\'est plus possible');
    }
  }

  // Vérifier qu'il n'y a pas déjà une demande de renouvellement en cours
  const demandeExistante = await Stage.findOne({
    where: {
      stage_parent_idstage: stageId,
      del: 0,
    },
  });

  if (demandeExistante) {
    throw new Error('Une demande de renouvellement existe déjà pour ce stage');
  }

  // Vérifier la lettre de demande
  if (!file || !file.buffer) {
    throw new Error('La lettre de demande de renouvellement est obligatoire');
  }


  const dureeDemandee = parseInt(data.dureeDemandee) || stage.dureeStage;

  // Le renouvellement commence le lendemain de la fin du stage actuel (dateFin est le dernier jour actif)
  const dateDebutRenouvellement = new Date(stage.dateFinEffective);
  dateDebutRenouvellement.setDate(dateDebutRenouvellement.getDate() + 1);

  // (contrôle des limites de durée plus bas, une fois le service de la chaîne connu)
  // Le renouvellement reprend la direction/service de la demande de stage d'origine :
  // si le stage actuel n'en a pas (ancien renouvellement incomplet), on remonte la chaîne.
  let directionId = stage.direction_iddirection;
  let serviceId = stage.service_idservice;
  if (!directionId && stage.stage_parent_idstage) {
    let parentId = stage.stage_parent_idstage;
    while (parentId && !directionId) {
      const parent = await Stage.findOne({ where: { idstage: parentId, del: 0 } });
      if (!parent) break;
      directionId = parent.direction_iddirection;
      serviceId = serviceId || parent.service_idservice;
      parentId = parent.stage_parent_idstage;
    }
  }
  if (!serviceId && stage.stage_parent_idstage) {
    let parentId = stage.stage_parent_idstage;
    while (parentId && !serviceId) {
      const parent = await Stage.findOne({ where: { idstage: parentId, del: 0 }, attributes: ['service_idservice', 'stage_parent_idstage'] });
      if (!parent) break;
      serviceId = parent.service_idservice;
      parentId = parent.stage_parent_idstage;
    }
  }

  // Limites de durée (6 mois par service à vie, 6 mois par année civile) ; pas de pause : le renouvellement prolonge le stage
  verifierLimitesStage({
    stages: await chargerStagesAcceptes(candidatId),
    serviceId,
    debut: dateDebutRenouvellement.toISOString().split('T')[0],
    dureeMois: dureeDemandee,
    verifierPause: false,
  });

  // Le stage enfant et la ligne renouvellement_stage sont créés dans une même transaction :
  // sans elle, un échec à la 2e étape laissait un stage orphelin, invisible dans les écrans
  // Renouvellements et bloquant toute nouvelle demande (« une demande existe déjà »).
  const lettrePath = fileStorage.saveFile(file.buffer, file.originalname, 'renouvellements');
  const transaction = await sequelize.transaction();
  let nouveauStage;
  try {
    // Créer une nouvelle demande de stage comme renouvellement
    nouveauStage = await Stage.create({
      candidats_idcandidats: candidatId,
      typeStage: stage.typeStage,
      niveau: stage.niveau,
      domaineStage: stage.domaineStage,
      dureeStage: dureeDemandee,
      dateDebutSouhaitee: dateDebutRenouvellement.toISOString().split('T')[0],
      statusStage: 'EN_ATTENTE',
      estRenouvellement: 1,
      stage_parent_idstage: stageId,
      // Reconduire la direction et le service d'origine
      direction_iddirection: directionId,
      service_idservice: serviceId,
      // Copier les documents du stage parent (chemin disque + BLOB legacy)
      cv: stage.cv,
      cv_path: stage.cv_path,
      cv_filename: stage.cv_filename,
      cv_size: stage.cv_size,
      cnib: stage.cnib,
      cnib_path: stage.cnib_path,
      cnib_filename: stage.cnib_filename,
      cnib_size: stage.cnib_size,
      casierJudiciaire: stage.casierJudiciaire,
      casierJudiciaire_path: stage.casierJudiciaire_path,
      casierJudiciaire_filename: stage.casierJudiciaire_filename,
      casierJudiciaire_size: stage.casierJudiciaire_size,
      lettreMotivation: stage.lettreMotivation,
      lettreMotivation_path: stage.lettreMotivation_path,
      lettreMotivation_filename: stage.lettreMotivation_filename,
      lettreMotivation_size: stage.lettreMotivation_size,
      lettreRecommandation: stage.lettreRecommandation,
      lettreRecommandation_path: stage.lettreRecommandation_path,
      lettreRecommandation_filename: stage.lettreRecommandation_filename,
      lettreRecommandation_size: stage.lettreRecommandation_size,
    }, { transaction });

    // Créer l'entrée dans renouvellement_stage avec la lettre du candidat.
    // La convention du renouvellement est jointe plus tard par l'agent/admin (document_stage).
    await RenouvellementStage.create({
      stage_actuel_idstage: stageId,
      stage_nouveau_idstage: nouveauStage.idstage,
      lettreMotivationRenouvellement: null,
      lettreMotivationRenouvellement_path: lettrePath,
      lettreMotivationRenouvellement_filename: file.originalname,
      lettreMotivationRenouvellement_size: file.size,
      dureeDemandee: dureeDemandee,
      statusRenouvellement: 'EN_ATTENTE',
      dateEnAttente: new Date(), // début du délai de 48 h avant approbation automatique
      createdBy: 'Candidat',
    }, { transaction });

    // Consommer l'autorisation si le stage était TERMINE/EXPIRE
    if (autorisationActive) {
      await autorisationActive.update({ usedAt: new Date() }, { transaction });
    }

    await transaction.commit();
  } catch (err) {
    await transaction.rollback();
    fileStorage.deleteFile(lettrePath);
    throw err;
  }

  return {
    idstage: nouveauStage.idstage,
    typeStage: nouveauStage.typeStage,
    domaineStage: nouveauStage.domaineStage,
    dureeStage: nouveauStage.dureeStage,
    dateDebutSouhaitee: nouveauStage.dateDebutSouhaitee,
    statusStage: nouveauStage.statusStage,
    estRenouvellement: nouveauStage.estRenouvellement,
    stageParentId: stageId,
    createdDate: nouveauStage.createdDate,
  };
};

/**
 * Vérifier si un rapport existe pour un stage (cherche sur toute la chaîne).
 */
const getRapportByStageId = async (candidatId, stageId) => {
  const stage = await Stage.findOne({
    where: { idstage: stageId, candidats_idcandidats: candidatId, del: 0 },
  });
  if (!stage) throw new Error('Stage non trouvé ou accès non autorisé');

  // Le rapport est toujours attaché à la racine de la chaîne
  const root = await findChainRoot(stageId);

  const rapport = await RapportStage.findOne({ where: { stage_idstage: root.idstage, del: 0 } });
  if (!rapport) return null;

  return {
    idrapport: rapport.idrapport,
    titreRapport: rapport.titreRapport,
    natureRapport: rapport.natureRapport,
    statusRapport: rapport.statusRapport,
    noteRapport: rapport.noteRapport,
    commentaireEvaluateur: rapport.commentaireEvaluateur,
    filename: rapport.rapportPdf_filename,
    createdDate: rapport.createdDate,
  };
};

/**
 * Lister tous les renouvellements du candidat (vue "Mes renouvellements")
 */
const getMesRenouvellements = async (candidatId) => {
  const renouvellements = await RenouvellementStage.findAll({
    where: { del: 0 },
    attributes: [
      'idrenouvellement', 'statusRenouvellement', 'motifRefus',
      'dureeDemandee', 'dateRenouvellement',
      'createdBy', 'lastModifiedBy', 'lastModifiedDate',
      'lettreNonConforme',
      'lettreMotivationRenouvellement_filename',
    ],
    include: [
      {
        model: Stage,
        as: 'stageActuel',
        required: true,
        attributes: ['idstage', 'domaineStage', 'typeStage', 'dateDebutEffective', 'dateFinEffective', 'statusStage'],
        where: { candidats_idcandidats: candidatId, del: 0 },
      },
      {
        model: Stage,
        as: 'stageNouveau',
        required: false,
        attributes: ['idstage', 'domaineStage', 'typeStage', 'dateDebutEffective', 'dateFinEffective', 'statusStage'],
        // Convention du renouvellement = celle jointe par l'agent/admin sur le nouveau stage
        include: [{
          model: DocumentStage,
          as: 'documents',
          where: { typeDocument: 'CONVENTION', del: 0 },
          required: false,
          attributes: ['document_filename'],
        }],
      },
    ],
    order: [['dateRenouvellement', 'DESC']],
  });

  return renouvellements.map(r => ({
    idrenouvellement: r.idrenouvellement,
    statusRenouvellement: r.statusRenouvellement,
    motifRefus: r.motifRefus,
    dureeDemandee: r.dureeDemandee,
    dateRenouvellement: r.dateRenouvellement,
    createdBy: r.createdBy,
    lastModifiedBy: r.lastModifiedBy,
    lastModifiedDate: r.lastModifiedDate,
    lettreNonConforme: r.lettreNonConforme,
    lettreMotivationFilename: r.lettreMotivationRenouvellement_filename,
    conventionFilename: r.stageNouveau?.documents?.[0]?.document_filename || null,
    stageActuel: r.stageActuel ? {
      idstage: r.stageActuel.idstage,
      domaine: r.stageActuel.domaineStage,
      type: r.stageActuel.typeStage,
      dateDebut: r.stageActuel.dateDebutEffective,
      dateFin: r.stageActuel.dateFinEffective,
    } : null,
    stageNouveau: r.stageNouveau ? {
      idstage: r.stageNouveau.idstage,
      domaine: r.stageNouveau.domaineStage,
      type: r.stageNouveau.typeStage,
      dateDebut: r.stageNouveau.dateDebutEffective,
      dateFin: r.stageNouveau.dateFinEffective,
      status: r.stageNouveau.statusStage,
    } : null,
  }));
};

module.exports = {
  DELAI_RENOUVELLEMENT_JOURS,
  DUREE_MAX_CONTINUE_MOIS,
  chargerStagesAcceptes,
  getEligibiliteNouvelleDemande,
  getStatsCandidat,
  // Profil
  getProfilCandidat,
  updateProfilCandidat,

  // Documents / Stages-Rapports
  getDocumentsCandidat,
  uploadDocumentCandidat,
  getStagesRapportsCandidat,
  getAttestationStage,
  getMesDemandesStage,
  soumettreDemandeStage,
  changerTypeStage,
  changerDirectionServiceStage,
  soumettreRapportStage,
  getEtatRapportChaine,
  getRapportByStageId,
  getConventionPourRenouvellement,
  demanderRenouvellement,
  getMesRenouvellements,
};