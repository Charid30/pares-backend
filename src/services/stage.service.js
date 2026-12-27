// src/services/stage.service.js
const {
  Stage,
  RenouvellementStage,
  RapportStage,
  DocumentStage,
  DemandeModificationStage,
  AutorisationRenouvellementStage,
  AutorisationRapportStage,
  Candidat,
  Agent,
  Service,
  Direction,
  sequelize,
} = require('../models');
const { Op, literal } = require('sequelize');
const emailService = require('./email.service');
const notifService = require('./notification.service');
const inappService = require('./inapp.service');
const { attribuerNumeroConvention } = require('./numeroConvention.service');

/**
 * Notification in-app + push au candidat, indépendante de l'e-mail : un échec SMTP ne doit pas
 * priver le candidat de la notification dans l'application. Jamais bloquante.
 */
const notifierCandidat = (candidatId, type, titre, message) => {
  if (!candidatId) return Promise.resolve();
  const link = `${process.env.FRONTEND_URL || 'http://localhost:4200'}/dashboard/candidat/mes-stages`;
  return inappService.push({ recipientType: 'CANDIDAT', recipientId: candidatId, type, titre, message, link })
    .catch(e => console.error('❌ Notification candidat:', e.message));
};

/** Une convention jointe à la main ou un refus sort le dossier du circuit de signature. */
const annulerCircuit = (stageId, typeDocument) => require('./documentGenere.service').annulerCircuit(stageId, typeDocument);

/** Dossier de rangement d'une convention : demande de stage ou renouvellement (stage enfant). */
const dossierConvention = (stage) => (stage.stage_parent_idstage ? 'conventions/renouvellements' : 'conventions/stages');

/** Date de début connue d'un stage, pour le numéro de convention (aujourd'hui s'il n'y en a aucune). */
const dateDebutDuStage = (stage) => stage.dateDebutEffective || stage.dateDebutProposee || stage.dateDebutSouhaitee || null;

// Avant la convention, une demande de stage peut encore être refusée
const STATUTS_AVANT_CONVENTION = ['EN_ATTENTE', 'EN_COURS_DE_TRAITEMENT', 'PROGRAMMATION_EN_COURS'];
const { resolveAgentDirectionIds } = require('../utils/agentDirections.util');
const fileStorage = require('../utils/fileStorage.util');
const { calculerDateFin, calculerPeutAgir, calculerDureeEtRepos } = require('../utils/stageCalculs.util');

/**
 * Vérifie qu'un agent non-système a le droit d'agir sur une direction donnée.
 * Protège les endpoints d'action (approuver/valider/rejeter/évaluer) contre
 * un agent qui verrait un stage hors de sa direction (ex: via un rôle de
 * lecture globale combiné à un rôle d'action) et tenterait d'agir dessus.
 * @param {{ agentId?: number, isSystemRole?: boolean }|null} agentContext
 * @param {number|null} directionId - direction_iddirection du stage concerné
 */
const assertAgentOwnsDirection = async (agentContext, directionId) => {
  if (!agentContext || agentContext.isSystemRole) return;

  if (!agentContext.agentId) {
    throw new Error('Action non autorisée');
  }

  const directionIds = await resolveAgentDirectionIds(agentContext.agentId);

  if (!directionId || !directionIds.includes(directionId)) {
    throw new Error('Action non autorisée : ce stage ne relève pas de votre direction');
  }
};

/**
 * Statut d'un stage ACCEPTE une fois sa convention jointe : EN_COURS si la date de
 * début effective est atteinte (aujourd'hui ou passée), sinon il reste ACCEPTE.
 * Sans date de début connue, on garde l'ancien comportement (EN_COURS).
 * @param {string|Date|null} dateDebutEffective
 */
const statutApresConvention = (dateDebutEffective) => {
  if (!dateDebutEffective) return 'EN_COURS';
  const debut = dateDebutEffective instanceof Date
    ? dateDebutEffective.toISOString().slice(0, 10)
    : String(dateDebutEffective).slice(0, 10);
  const now = new Date();
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  return debut <= today ? 'EN_COURS' : 'ACCEPTE';
};

// =====================================================
// STAGES
// =====================================================

/**
 * Créer une demande de stage
 */
const createStage = async (candidatId, data, files) => {
  // Vérifier que le candidat existe
  const candidat = await Candidat.findOne({
    where: { idcandidats: candidatId, del: 0 },
  });
  
  if (!candidat) {
    throw new Error('Candidat non trouvé');
  }
  
  // ── Validation des documents ──────────────────────────────────────────────
  if (!files.cv)                  throw new Error('Le CV est requis');
  if (!files.cnib)                throw new Error('La CNIB est requise');
  if (!files.casierJudiciaire)    throw new Error('Le casier judiciaire est requis');
  if (!files.lettreMotivation)    throw new Error('La lettre de motivation est requise');
  if (!files.lettreRecommandation) throw new Error('La lettre de recommandation est requise');

  if (data.typeStage === 'PERFECTIONNEMENT' && !files.dernierDiplome) {
    throw new Error('Le dernier diplôme (fichier PDF) est requis pour un stage de perfectionnement');
  }

  // ── Préparer les données du stage ─────────────────────────────────────────

  if (!data.direction_iddirection) {
    throw new Error('La direction est requise pour soumettre une demande de stage');
  }
  if (!data.service_idservice) {
    throw new Error('Le service est requis pour soumettre une demande de stage');
  }
  if (!data.domaineStage?.trim()) {
    throw new Error('Le domaine de stage est requis');
  }

  const stageData = {
    candidats_idcandidats: candidatId,
    typeStage: data.typeStage,
    niveau: data.niveau || null,
    domaineStage: data.domaineStage.trim(),
    direction_iddirection: data.direction_iddirection,
    service_idservice: data.service_idservice,
    dureeStage: data.dureeStage,
    dureeStageSouhaitee: data.dureeStage,
    dateDebutSouhaitee: data.dateDebutSouhaitee,
    statusStage: 'EN_ATTENTE',
  };
  
  // Ajouter les fichiers si fournis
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

  const stage = await Stage.create(stageData);

  // Notifications email — en arrière-plan, ne doit pas faire attendre la réponse HTTP
  (async () => {
    try {
      const frontUrl = process.env.FRONTEND_URL || 'http://localhost:4200';
      // 1. Confirmation au candidat
      await notifService.sendConfirmationSoumission(candidat, 'stage', [
        { label: 'Type', value: data.typeStage === 'SOUTENANCE' ? 'Soutenance' : 'Perfectionnement' },
        { label: 'Domaine', value: data.domaineStage },
        { label: 'Durée', value: `${data.dureeStage} mois` },
        { label: 'Début souhaité', value: new Date(data.dateDebutSouhaitee).toLocaleDateString('fr-FR') },
      ], `${frontUrl}/dashboard/candidat/mes-stages`);
      // 2. Notification aux agents
      await notifService.onNouvelleDemandeStage(candidat, { ...data, direction_iddirection: stage.direction_iddirection });
    } catch (e) {
      console.error('❌ Email création stage:', e.message);
    }
  })();

  return stage;
};

/**
 * Obtenir tous les stages (pour agents) avec pagination
 * @param {object} filters - Filtres de recherche
 * @param {object} [agentContext] - Contexte de l'agent { agentId, isSystemRole }
 *   Si isSystemRole=false, seuls les stages de la direction de l'agent sont retournés.
 *   Si absent ou isSystemRole=true, tous les stages sont retournés.
 */
/**
 * Ordre de la liste des demandes. Demandes approuvées (« En cours de programmation ») : de la plus récemment
 * approuvée à la plus ancienne (demande des agents RH, 2026-12-13). Sinon : une demande resoumise après rejet
 * remonte comme une nouvelle demande (date de resoumission, sinon date de création).
 */
const ordreListeStages = (statusStage) => {
  if (statusStage === 'PROGRAMMATION_EN_COURS') {
    return [
      [literal('COALESCE(`stage`.`dateApprobation`, `stage`.`lastmodifiedDate`)'), 'DESC'],
      ['idstage', 'DESC'],
    ];
  }
  return [[literal('COALESCE(`stage`.`dateResoumission`, `stage`.`createdDate`)'), 'DESC']];
};

const getAllStages = async (filters = {}, agentContext = null) => {
  const { page = 1, limit = 10, statusStage, excludeStatus, typeStage, domaineStage, directionId, search, moisPropose } = filters;
  const offset = (page - 1) * limit;

  const where = { del: 0, stage_parent_idstage: null };

  if (statusStage) {
    if (statusStage === 'RESOUMISE') {
      // Statut virtuel : demandes rejetées puis resoumises par le candidat, en
      // attente d'un nouvel examen (dateResoumission renseignée).
      where.statusStage = 'EN_ATTENTE';
      where.dateResoumission = { [Op.ne]: null };
    } else if (statusStage.includes(',')) {
      // Permet de filtrer sur plusieurs statuts à la fois (ex. "ACCEPTE,EN_COURS")
      // pour les écrans "Vue globale" (ex. onglet "Stage en cours").
      where.statusStage = { [Op.in]: statusStage.split(',').map(s => s.trim()).filter(Boolean) };
    } else {
      where.statusStage = statusStage;
    }
  } else if (excludeStatus) {
    // Archivage automatique (ex. REJETE) : masqué de la liste principale par
    // défaut, sans empêcher un filtre explicite (statusStage) de le retrouver.
    where.statusStage = { [Op.ne]: excludeStatus };
  }

  if (typeStage) {
    where.typeStage = typeStage;
  }

  if (domaineStage) {
    where.domaineStage = { [Op.like]: `%${domaineStage}%` };
  }

  if (directionId) {
    where.direction_iddirection = parseInt(directionId, 10);
  }

  // Filtre par mois proposé (format YYYY-MM)
  if (moisPropose && /^\d{4}-\d{2}$/.test(moisPropose)) {
    const [annee, mois] = moisPropose.split('-').map(Number);
    const debut = new Date(annee, mois - 1, 1);
    const fin = new Date(annee, mois, 1);
    where.dateDebutProposee = { [Op.gte]: debut, [Op.lt]: fin };
  }

  // Directions de l'agent — utilisées pour filtrer la liste (rôle non-système)
  // ET pour indiquer au front, stage par stage, sur lesquels il peut agir
  // (cas d'un rôle "lecture globale" combiné à un rôle d'action limité à sa direction).
  let agentDirectionIds = [];
  if (agentContext && agentContext.agentId) {
    agentDirectionIds = await resolveAgentDirectionIds(agentContext.agentId);
  }

  // Filtrage par direction si l'agent n'est pas un rôle système (lecture)
  if (agentContext && !agentContext.isSystemRole && agentContext.agentId) {
    if (agentDirectionIds.length > 0) {
      where.direction_iddirection = { [Op.in]: agentDirectionIds };
    } else {
      // Aucune direction associée au service de l'agent → ne rien afficher
      // (évite d'exposer tous les stages si la configuration est incomplète)
      where.direction_iddirection = { [Op.eq]: -1 };
    }
  }

  // Configuration de la recherche avec inclusion conditionnelle
  const includeConfig = {
    model: Candidat,
    as: 'candidat',
    attributes: ['idcandidats', 'nom', 'prenom', 'email', 'telephone'],
  };

  // Si recherche, ajouter condition sur le candidat
  if (search) {
    includeConfig.where = {
      [Op.or]: [
        { nom: { [Op.like]: `%${search}%` } },
        { prenom: { [Op.like]: `%${search}%` } },
        { email: { [Op.like]: `%${search}%` } }
      ]
    };
  }

  const { count, rows } = await Stage.findAndCountAll({
    where,
    include: [
      includeConfig,
      {
        model: Direction,
        as: 'direction',
        attributes: ['iddirection', 'nom', 'accronyme'],
        required: false,
      },
      {
        model: Service,
        as: 'serviceStage',
        attributes: ['idservice', 'accronyme', 'description'],
        required: false,
      },
      {
        model: RapportStage,
        as: 'rapport',
        required: false,
        attributes: { exclude: ['rapportPdf'] },
      },
      {
        model: DocumentStage,
        as: 'documents',
        where: { del: 0, typeDocument: 'ATTESTATION' },
        required: false,
        attributes: { exclude: ['document'] },
      },
    ],
    // Exclure les colonnes BLOB pour des raisons de performance
    attributes: {
      exclude: [
        'cv', 'cnib', 'casierJudiciaire', 'lettreMotivation',
        'lettreRecommandation', 'dernierDiplome'
      ]
    },
    order: ordreListeStages(statusStage),
    limit: parseInt(limit),
    offset: parseInt(offset),
    distinct: true
  });

  // peutAgir : indique si l'agent connecté peut effectuer une action (approuver/rejeter/...)
  // sur ce stage précis. Un rôle d'action système (ADMIN, AGENT_RH, ...) ou un rôle "lecture
  // globale" avec permission d'action (ex. Admin_RH) peut toujours agir ; sinon, seulement si
  // le stage appartient à une direction de l'agent.
  // ignoreOwnDirection (écrans "Vue globale") : on ignore volontairement le critère "propre
  // direction" pour ne jamais laisser les permissions d'un AUTRE rôle local de l'agent (ex.
  // "Approbateur de stage" sur sa propre direction) faire apparaître une action sur cet écran
  // dédié au rôle sous-admin — seul l'accès global compte ici.
  const items = rows.map((r) => {
    const json = r.toJSON();
    json.peutAgir = calculerPeutAgir(json.direction_iddirection, { agentContext, agentDirectionIds });
    return json;
  });
  await enrichirAvecChaine(items);

  // Statistiques par statut, scopées comme la liste (direction de l'agent le cas échéant)
  // mais SANS le filtre statusStage de l'écran courant — sinon les cartes "Total / En attente /
  // En cours / Terminés" seraient toutes égales sur un écran "Vue globale" filtré sur un seul
  // statut. Indépendant de la pagination (limit/offset), contrairement à un calcul côté front
  // sur la page courante (ancien bug : les compteurs plafonnaient à `limit`).
  const whereStats = { ...where };
  delete whereStats.statusStage;

  // Chaque compteur correspond exactement à une section du menu Vue globale :
  // À approuver = EN_ATTENTE + EN_COURS_DE_TRAITEMENT (mise en traitement automatique),
  // En cours de programmation = PROGRAMMATION_EN_COURS,
  // En cours = ACCEPTE + EN_COURS, Terminé = RAPPORT_SOUMIS + TERMINE
  const [total, enAttente, accepte, enCours, termine, rejete] = await Promise.all([
    Stage.count({ where: whereStats }),
    Stage.count({ where: { ...whereStats, statusStage: { [Op.in]: ['EN_ATTENTE', 'EN_COURS_DE_TRAITEMENT'] } } }),
    Stage.count({ where: { ...whereStats, statusStage: 'PROGRAMMATION_EN_COURS' } }),
    Stage.count({ where: { ...whereStats, statusStage: { [Op.in]: ['ACCEPTE', 'EN_COURS'] } } }),
    Stage.count({ where: { ...whereStats, statusStage: { [Op.in]: ['RAPPORT_SOUMIS', 'TERMINE'] } } }),
    Stage.count({ where: { ...whereStats, statusStage: { [Op.in]: ['REJETE', 'ANNULE', 'SUSPENDU'] } } }),
  ]);

  return {
    items,
    total: count,
    page: parseInt(page),
    totalPages: Math.ceil(count / limit),
    limit: parseInt(limit),
    stats: { total, enAttente, accepte, enCours, termine, rejete },
  };
};

// Statuts d'un renouvellement qui prolonge encore la chaîne (la demande initiale n'est pas finie)
const STATUTS_RENOUVELLEMENT_ACTIF = ['EN_ATTENTE', 'EN_COURS_DE_TRAITEMENT', 'PROGRAMMATION_EN_COURS', 'ACCEPTE', 'EN_COURS', 'SUSPENDU'];

/**
 * IDs des stages racines dont au moins un renouvellement (à n'importe quel niveau de la
 * chaîne) est encore actif. Le renouvellement prolonge le stage initial : tant qu'il est
 * actif, la demande initiale n'est pas terminée et ne doit pas être archivée.
 */
const getRacinesAvecRenouvellementActif = async () => {
  const actifs = await Stage.findAll({
    attributes: ['idstage', 'stage_parent_idstage'],
    where: { del: 0, stage_parent_idstage: { [Op.ne]: null }, statusStage: { [Op.in]: STATUTS_RENOUVELLEMENT_ACTIF } },
  });
  const racines = new Set();
  let aRemonter = actifs.map(s => s.stage_parent_idstage);
  const vus = new Set();
  // Remonte la chaîne niveau par niveau jusqu'aux stages sans parent
  while (aRemonter.length > 0) {
    const ids = [...new Set(aRemonter)].filter(id => !vus.has(id));
    ids.forEach(id => vus.add(id));
    if (ids.length === 0) break;
    const parents = await Stage.findAll({ attributes: ['idstage', 'stage_parent_idstage'], where: { idstage: { [Op.in]: ids } } });
    aRemonter = [];
    for (const p of parents) {
      if (p.stage_parent_idstage) aRemonter.push(p.stage_parent_idstage);
      else racines.add(p.idstage);
    }
  }
  return [...racines];
};

// Statuts d'un renouvellement réellement effectué (accepté, en cours ou fini) : compté dans la durée totale
const STATUTS_RENOUVELLEMENT_EFFECTUE = ['ACCEPTE', 'EN_COURS', 'SUSPENDU', 'EXPIRE', 'TERMINE', 'RAPPORT_SOUMIS'];
// Statuts d'un renouvellement qui fait du stage initial un stage « Prolongé »
const STATUTS_PROLONGATION = ['ACCEPTE', 'EN_COURS', 'SUSPENDU'];

/**
 * Infos de chaîne pour des stages racines : le renouvellement prolonge le stage initial.
 * - dureeTotaleMois : durée du stage + durées des renouvellements effectués
 * - nbRenouvellements, finProlongation (date de fin du dernier renouvellement effectué)
 * - prolonge : un renouvellement accepté / en cours prolonge actuellement le stage
 * @param {{ idstage: number, dureeStage?: number }[]} racines
 * @returns {Promise<Map<number, object>>}
 */
const getInfosChaines = async (racines) => {
  const infos = new Map();
  const racineDe = new Map();
  for (const r of racines) {
    infos.set(r.idstage, { dureeTotaleMois: r.dureeStage || 0, nbRenouvellements: 0, finProlongation: null, prolonge: false, dejaRenouvele: false });
    racineDe.set(r.idstage, r.idstage);
  }
  let niveau = racines.map(r => r.idstage);
  while (niveau.length > 0) {
    const enfants = await Stage.findAll({
      attributes: ['idstage', 'stage_parent_idstage', 'statusStage', 'dureeStage', 'dateFinEffective'],
      where: { del: 0, stage_parent_idstage: { [Op.in]: niveau } },
    });
    niveau = [];
    for (const e of enfants) {
      const racineId = racineDe.get(e.stage_parent_idstage);
      racineDe.set(e.idstage, racineId);
      niveau.push(e.idstage);
      const info = infos.get(racineId);
      // Le stage racine a déjà un renouvellement (quel que soit son statut) : plus d'autorisation sur lui
      if (e.stage_parent_idstage === racineId) info.dejaRenouvele = true;
      if (STATUTS_PROLONGATION.includes(e.statusStage)) info.prolonge = true;
      if (STATUTS_RENOUVELLEMENT_EFFECTUE.includes(e.statusStage)) {
        info.dureeTotaleMois += e.dureeStage || 0;
        info.nbRenouvellements += 1;
        if (e.dateFinEffective && (!info.finProlongation || String(e.dateFinEffective) > String(info.finProlongation))) {
          info.finProlongation = e.dateFinEffective;
        }
      }
    }
  }
  return infos;
};

/**
 * Ajoute à chaque stage racine (JSON) ses infos de chaîne et le statut affiché :
 * un stage expiré dont un renouvellement est en cours s'affiche « PROLONGE ».
 */
const enrichirAvecChaine = async (items) => {
  const racines = items.filter(s => !s.stage_parent_idstage);
  if (racines.length === 0) return items;
  const infos = await getInfosChaines(racines);
  for (const s of racines) {
    const info = infos.get(s.idstage);
    s.chaine = info;
    s.statutAffiche = (info.prolonge && ['EXPIRE', 'TERMINE', 'RAPPORT_SOUMIS'].includes(s.statusStage)) ? 'PROLONGE' : s.statusStage;
  }
  return items;
};

/**
 * Stages archivés : stages racines (sans parent) ayant expiré, dont la chaîne de
 * renouvellements est terminée (aucun renouvellement encore actif).
 * Les stages issus de renouvellements restent visibles dans la section Renouvellements.
 */
const getStagesArchives = async (filters = {}, agentContext = null) => {
  const { page = 1, limit = 10, typeStage, domaineStage, directionId, search } = filters;
  const offset = (page - 1) * limit;

  const where = { del: 0, statusStage: 'EXPIRE', stage_parent_idstage: null };
  const prolonges = await getRacinesAvecRenouvellementActif();
  if (prolonges.length > 0) where.idstage = { [Op.notIn]: prolonges };

  if (typeStage)     where.typeStage    = typeStage;
  if (domaineStage)  where.domaineStage = { [Op.like]: `%${domaineStage}%` };
  if (directionId)   where.direction_iddirection = parseInt(directionId, 10);

  let agentDirectionIds = [];
  if (agentContext && agentContext.agentId) {
    agentDirectionIds = await resolveAgentDirectionIds(agentContext.agentId);
  }

  if (agentContext && !agentContext.isSystemRole && agentContext.agentId) {
    if (agentDirectionIds.length > 0) {
      where.direction_iddirection = { [Op.in]: agentDirectionIds };
    } else {
      where.direction_iddirection = { [Op.eq]: -1 };
    }
  }

  const includeConfig = {
    model: Candidat,
    as: 'candidat',
    attributes: ['idcandidats', 'nom', 'prenom', 'email', 'telephone'],
  };
  if (search) {
    includeConfig.where = {
      [Op.or]: [
        { nom: { [Op.like]: `%${search}%` } },
        { prenom: { [Op.like]: `%${search}%` } },
        { email: { [Op.like]: `%${search}%` } },
      ],
    };
  }

  const { count, rows } = await Stage.findAndCountAll({
    where,
    include: [
      includeConfig,
      { model: Direction, as: 'direction', attributes: ['iddirection', 'nom', 'accronyme'], required: false },
      { model: Service,   as: 'serviceStage', attributes: ['idservice', 'accronyme', 'description'], required: false },
    ],
    attributes: { exclude: ['cv', 'cnib', 'casierJudiciaire', 'lettreMotivation', 'lettreRecommandation', 'dernierDiplome'] },
    order: [['dateFinEffective', 'DESC']],
    limit: parseInt(limit),
    offset: parseInt(offset),
    distinct: true,
  });

  const items = rows.map((r) => {
    const json = r.toJSON();
    json.peutAgir = calculerPeutAgir(json.direction_iddirection, { agentContext, agentDirectionIds });
    return json;
  });
  await enrichirAvecChaine(items);

  return {
    items,
    total: count,
    page: parseInt(page),
    totalPages: Math.ceil(count / limit),
    limit: parseInt(limit),
  };
};

/**
 * Obtenir les domaines distincts présents dans les stages
 */
const getDomainesDistincts = async () => {
  const rows = await Stage.findAll({
    where: { del: 0 },
    attributes: ['domaineStage'],
    group: ['domaineStage'],
    order: [['domaineStage', 'ASC']],
  });
  return rows.map(r => r.domaineStage).filter(Boolean);
};

/**
 * Obtenir les statistiques des stages
 */
const getStagesStats = async () => {
  // Uniquement les demandes de stage : un renouvellement crée un stage enfant
  // (stage_parent_idstage renseigné) qui est compté dans les Renouvellements, pas ici
  // — même périmètre que la liste getAllStages.
  const base = { del: 0, stage_parent_idstage: null };
  const total = await Stage.count({ where: base });
  const enAttente = await Stage.count({ where: { ...base, statusStage: 'EN_ATTENTE' } });
  const enCoursDeTraitement = await Stage.count({ where: { ...base, statusStage: 'EN_COURS_DE_TRAITEMENT' } });
  const acceptes = await Stage.count({ where: { ...base, statusStage: 'ACCEPTE' } });
  const enCours = await Stage.count({ where: { ...base, statusStage: 'EN_COURS' } });
  const termines = await Stage.count({ where: { ...base, statusStage: 'TERMINE' } });
  const expires = await Stage.count({ where: { ...base, statusStage: 'EXPIRE' } });
  const rejetes = await Stage.count({ where: { ...base, statusStage: 'REJETE' } });
  const rapportsSoumis = await Stage.count({ where: { ...base, statusStage: 'RAPPORT_SOUMIS' } });

  return {
    total,
    enAttente,
    enCoursDeTraitement,
    acceptes,
    enCours,
    termines,
    expires,
    rejetes,
    rapportsSoumis
  };
};

/**
 * Obtenir les stages d'un candidat
 */
const getStagesByCandidat = async (candidatId) => {
  return await Stage.findAll({
    where: { 
      candidats_idcandidats: candidatId,
      del: 0,
    },
    include: [
      {
        model: RapportStage,
        as: 'rapport',
        required: false,
        attributes: { exclude: ['rapportPdf'] },
      },
      {
        model: DocumentStage,
        as: 'documents',
        where: { del: 0 },
        required: false,
        attributes: { exclude: ['document'] },
      },
    ],
    order: [['createdDate', 'DESC']],
  });
};

/**
 * Obtenir un stage par ID
 * @param {number} id
 * @param {object|null} user - req.user (pour vérification IDOR si CANDIDAT)
 */
const getStageById = async (id, access) => {
  const stage = await Stage.findOne({
    where: { idstage: id, del: 0 },
    // Exclure les colonnes BLOB, on garde juste les filenames
    attributes: {
      exclude: [
        'cv', 'cnib', 'casierJudiciaire', 'lettreMotivation',
        'lettreRecommandation', 'dernierDiplome'
      ]
    },
    include: [
      {
        model: Candidat,
        as: 'candidat',
        attributes: ['idcandidats', 'nom', 'prenom', 'email', 'telephone'],
      },
      {
        model: RapportStage,
        as: 'rapport',
        required: false,
        attributes: { exclude: ['rapportPdf'] },
      },
      {
        model: DocumentStage,
        as: 'documents',
        where: { del: 0 },
        required: false,
        attributes: { exclude: ['document'] },
      },
      {
        model: Stage,
        as: 'stageParent',
        required: false,
        attributes: { exclude: ['cv', 'cnib', 'casierJudiciaire', 'lettreMotivation', 'lettreRecommandation', 'dernierDiplome'] },
      },
      // Pour les renouvellements : inclure la demande de renouvellement associée (stage_nouveau = ce stage)
      {
        model: RenouvellementStage,
        as: 'renouvellementsNouveaux',
        required: false,
        where: { del: 0 },
        // Exclure les BLOBs, garder seulement les métadonnées
        attributes: {
          exclude: ['lettreMotivationRenouvellement']
        },
        limit: 1, // Un seul renouvellement possible par stage
      },
      // Autorisation de renouvellement active (admin → candidat)
      {
        model: AutorisationRenouvellementStage,
        as: 'autorisationsRenouvellement',
        required: false,
        where: {
          del: 0,
          usedAt: null,
          expiresAt: { [Op.gt]: new Date() },
        },
        attributes: ['id', 'expiresAt', 'autorisePar'],
      },
      // Autorisation de soumission anticipée du rapport (admin → candidat), portée par la racine
      {
        model: AutorisationRapportStage,
        as: 'autorisationsRapport',
        required: false,
        where: {
          del: 0,
          usedAt: null,
          expiresAt: { [Op.gt]: new Date() },
        },
        attributes: ['id', 'expiresAt', 'autorisePar'],
      },
    ],
  });

  if (!stage) {
    throw new Error('Stage non trouvé');
  }

  // Candidat : ses propres stages ; agent : les directions qu'il gère (buildDocumentStageAccess)
  await assertLectureStage(access, stage, 'Stage non trouvé');

  const stageData = stage.toJSON();

  // Extraire le renouvellement si c'est un stage de renouvellement
  if (stageData.estRenouvellement && stageData.renouvellementsNouveaux?.length > 0) {
    stageData.renouvellementInfo = stageData.renouvellementsNouveaux[0];
  } else {
    stageData.renouvellementInfo = null;
  }
  delete stageData.renouvellementsNouveaux;

  // Rapport partagé sur la chaîne : si ce stage n'a pas de rapport direct
  // mais a un parent, on remonte jusqu'à la racine pour récupérer le rapport.
  if (!stageData.rapport && stageData.stage_parent_idstage) {
    let parentId = stageData.stage_parent_idstage;
    while (parentId) {
      const parent = await Stage.findOne({
        where: { idstage: parentId, del: 0 },
        include: [{ model: RapportStage, as: 'rapport', required: false, attributes: { exclude: ['rapportPdf'] } }],
        attributes: ['idstage', 'stage_parent_idstage'],
      });
      if (!parent) break;
      if (parent.rapport && parent.rapport.del === 0) {
        stageData.rapport = parent.rapport.toJSON ? parent.rapport.toJSON() : parent.rapport;
        break;
      }
      parentId = parent.stage_parent_idstage;
    }
  }

  // Stage initial : durée totale (stage + renouvellements) et statut « Prolongé »
  await enrichirAvecChaine([stageData]);

  return stageData;
};

/**
 * Mettre à jour le statut d'un stage
 * @param {number} id - ID du stage
 * @param {object} data - Donnees de mise a jour (statusStage, dateDebutEffective, motifRefus)
 * @param {object} file - Fichier de convention (optionnel, requis si acceptation)
 * @param {number} agentId - ID de l'agent qui effectue l'action
 */
const updateStatusStage = async (id, data, file = null, agentId = null, agentContext = null) => {
  const stage = await Stage.findOne({
    where: { idstage: id, del: 0 },
    include: [
      {
        model: Candidat,
        as: 'candidat',
        attributes: ['idcandidats', 'nom', 'prenom', 'email'],
      },
    ],
  });

  if (!stage) {
    throw new Error('Stage non trouvé');
  }

  await assertAgentOwnsDirection(agentContext, stage.direction_iddirection);

  // Une demande ne peut plus être refusée une fois sa convention jointe (stage validé)
  if (data.statusStage === 'REJETE' && !STATUTS_AVANT_CONVENTION.includes(stage.statusStage)) {
    throw new Error(`Cette demande ne peut plus être refusée : sa convention est déjà jointe (statut actuel : ${stage.statusStage})`);
  }

  // Documents non conformes (uniquement pertinent en cas de rejet) — converti en JSON pour stockage
  if (data.statusStage === 'REJETE') {
    const keys = (data.documentsRejetes || '')
      .split(',')
      .map((k) => k.trim())
      .filter(Boolean);
    data.documentsRejetes = keys.length > 0 ? JSON.stringify(keys) : null;
  } else {
    data.documentsRejetes = null;
  }

  // Si on accepte le stage avec une date de debut effective, calculer la date de fin
  if (data.statusStage === 'ACCEPTE' && data.dateDebutEffective) {
    // La durée réellement accordée par l'entreprise peut différer de celle demandée
    // par le candidat à la création du dossier — on met à jour dureeStage en conséquence.
    if (data.dureeAccordee) {
      data.dureeStage = data.dureeAccordee;
    }

    // Règle : date fin = dernier jour inclus (ex: 01/03 + 1 mois = 31/03)
    data.dateFinEffective = calculerDateFin(data.dateDebutEffective, data.dureeStage || stage.dureeStage);

    // Verifier que la convention est fournie lors de l'acceptation
    if (!file) {
      throw new Error('La convention de stage est obligatoire lors de l\'acceptation');
    }

    if (!agentId) {
      throw new Error('L\'ID de l\'agent est requis pour creer la convention');
    }

    // Creer le document de convention dans document_stage (stockage disque)
    const conventionPath = fileStorage.saveFile(file.buffer, file.originalname, dossierConvention(stage));
    await DocumentStage.create({
      stage_idstage: id,
      rapport_idrapport: null,
      agents_idagents: agentId,
      typeDocument: 'CONVENTION',
      document: Buffer.alloc(0),
      document_path: conventionPath,
      document_filename: file.originalname,
      document_size: file.size,
      numeroConvention: await attribuerNumeroConvention(data.dateDebutEffective),
      dateEmission: data.dateDebutEffective,
      dateExpiration: data.dateFinEffective,
    });
  }

  // Ajouter la date de modification
  data.lastmodifiedDate = new Date();
  delete data.dureeAccordee; // champ d'entrée uniquement, déjà reporté sur dureeStage

  await stage.update(data);
  if (['ACCEPTE', 'REJETE'].includes(data.statusStage)) await annulerCircuit(stage.idstage);

  // Si on vient d'accepter le stage, vérifier immédiatement si la date de début
  // est déjà atteinte (date passée ou aujourd'hui) pour passer directement à EN_COURS
  // sans attendre le prochain passage du cron (toutes les 60 min).
  if (data.statusStage === 'ACCEPTE') {
    const { activerStagesAcceptes, expirerStagesEnCours } = require('../jobs/stageStatusJob');
    await activerStagesAcceptes();
    await expirerStagesEnCours();
    await stage.reload();
  }

  // Notification in-app + push (le statut final dépend de la date de début : ACCEPTE ou EN_COURS)
  if (data.statusStage === 'ACCEPTE') {
    notifierCandidat(stage.candidats_idcandidats, 'STAGE_ACCEPTE', 'Demande de stage acceptée ✓',
      stage.statusStage === 'EN_COURS'
        ? `Votre convention de stage (${stage.domaineStage}) est jointe : votre stage est en cours.`
        : `Votre convention de stage (${stage.domaineStage}) est jointe : votre stage commence bientôt.`);
  } else if (data.statusStage === 'REJETE') {
    notifierCandidat(stage.candidats_idcandidats, 'STAGE_REJETE', 'Demande de stage refusée',
      `Votre demande de stage (${stage.domaineStage}) n'a pas été retenue.${data.motifRefus ? ` Motif : ${data.motifRefus}` : ''}`);
  }

  // Envoyer l'email de notification au candidat — en arrière-plan
  (async () => {
    try {
      if (data.statusStage === 'ACCEPTE' && stage.candidat) {
        const stageForEmail = {
          typeStage: stage.typeStage,
          domaineStage: stage.domaineStage,
          dureeStage: stage.dureeStage,
          dateDebutEffective: data.dateDebutEffective,
        };
        await emailService.sendStageAccepteEmail(stage.candidat, stageForEmail);
        console.log(`📧 Email d'acceptation envoyé à ${stage.candidat.email}`);
      } else if (data.statusStage === 'REJETE' && stage.candidat) {
        const stageForEmail = {
          typeStage: stage.typeStage,
          domaineStage: stage.domaineStage,
        };
        await emailService.sendStageRefuseEmail(stage.candidat, stageForEmail, data.motifRefus);
        console.log(`📧 Email de refus envoyé à ${stage.candidat.email}`);
      }
    } catch (emailError) {
      console.error('❌ Erreur envoi email notification stage:', emailError);
    }
  })();

  return stage;
};

/**
 * Remplacer un document signalé comme non conforme — soit parce que la demande a été
 * rejetée, soit parce qu'un agent a exigé son remplacement sans rejeter la demande
 * (voir `exigerDocuments`). Le candidat ne peut remplacer que les documents listés
 * dans `documentsRejetes`, quel que soit le statut courant du stage.
 * @param {number} id - ID du stage
 * @param {string} type - Clé du document (cv, cnib, casierJudiciaire, lettreMotivation, lettreRecommandation, dernierDiplome)
 * @param {object} file - Fichier uploadé (multer)
 * @param {number} candidatId - ID du candidat connecté (vérification de propriété)
 */
const remplacerDocumentStage = async (id, type, file, candidatId) => {
  const { DOCUMENT_KEYS, RENOUVELLEMENT_DOCUMENT_KEYS } = require('../validators/stage.validator');
  const ALL_KEYS = [...DOCUMENT_KEYS, ...RENOUVELLEMENT_DOCUMENT_KEYS];

  if (!ALL_KEYS.includes(type)) {
    throw new Error('Type de document invalide');
  }
  if (!file) {
    throw new Error('Le fichier est requis');
  }

  const stage = await Stage.findOne({ where: { idstage: id, del: 0 } });
  if (!stage) throw new Error('Stage non trouvé');
  if (stage.candidats_idcandidats !== candidatId) {
    throw new Error('Action non autorisée');
  }

  const documentsRejetes = stage.documentsRejetes ? JSON.parse(stage.documentsRejetes) : [];
  if (!documentsRejetes.includes(type)) {
    throw new Error('Ce document n\'a pas été signalé comme non conforme');
  }

  const documentsRestants = documentsRejetes.filter((k) => k !== type);
  const newDocumentsRejetes = documentsRestants.length > 0 ? JSON.stringify(documentsRestants) : null;
  const filePath = fileStorage.saveFile(file.buffer, file.originalname,
    RENOUVELLEMENT_DOCUMENT_KEYS.includes(type) ? 'renouvellements' : 'stages');

  if (RENOUVELLEMENT_DOCUMENT_KEYS.includes(type)) {
    // Document stocké dans renouvellement_stage (lettre de renouvellement)
    const renouvellement = await RenouvellementStage.findOne({
      where: { stage_nouveau_idstage: id },
    });
    if (!renouvellement) throw new Error('Demande de renouvellement non trouvée');

    await renouvellement.update({
      [type]: null,
      [`${type}_path`]: filePath,
      [`${type}_filename`]: file.originalname,
      [`${type}_size`]: file.size,
    });
    await stage.update({ documentsRejetes: newDocumentsRejetes, lastmodifiedDate: new Date() });
  } else {
    await stage.update({
      [type]: null,
      [`${type}_path`]: filePath,
      [`${type}_filename`]: file.originalname,
      [`${type}_size`]: file.size,
      lastmodifiedDate: new Date(),
      documentsRejetes: newDocumentsRejetes,
    });
  }

  await stage.reload();
  return stage;
};

const DOCUMENT_LABELS = {
  cv: 'CV daté et signé',
  cnib: 'CNIB légalisée',
  casierJudiciaire: 'Casier judiciaire',
  lettreMotivation: 'Demande de stage signée',
  lettreRecommandation: 'Lettre de recommandation',
  dernierDiplome: 'Dernier diplôme légalisé',
};

// Statuts sur lesquels il n'est pas pertinent d'exiger un document : REJETE a son
// propre flux (rejet + resoumission), les autres sont des états terminaux.
const STATUTS_NON_EXIGIBLES = ['REJETE', 'ANNULE', 'TERMINE', 'EXPIRE'];

/**
 * Exiger le remplacement d'un ou plusieurs documents sur une demande de stage
 * SANS la rejeter — la demande garde son statut courant et continue de suivre son
 * cours normal ; le candidat est simplement tenu de remplacer les documents visés.
 * @param {number} id - ID du stage
 * @param {string[]} types - Clés des documents à exiger
 * @param {{ agentId?: number, isSystemRole?: boolean }|null} agentContext
 */
const exigerDocuments = async (id, types, agentContext) => {
  const { DOCUMENT_KEYS } = require('../validators/stage.validator');

  if (!Array.isArray(types) || types.length === 0) {
    throw new Error('Veuillez sélectionner au moins un document');
  }
  const invalid = types.filter((t) => !DOCUMENT_KEYS.includes(t));
  if (invalid.length > 0) {
    throw new Error('Type de document invalide');
  }

  const stage = await Stage.findOne({
    where: { idstage: id, del: 0 },
    include: [{ model: Candidat, as: 'candidat', attributes: ['idcandidats', 'nom', 'prenom', 'email'] }],
  });
  if (!stage) throw new Error('Stage non trouvé');

  await assertAgentOwnsDirection(agentContext, stage.direction_iddirection);

  if (STATUTS_NON_EXIGIBLES.includes(stage.statusStage)) {
    throw new Error(`Impossible d'exiger un document sur une demande au statut ${stage.statusStage}`);
  }

  const dejaExiges = stage.documentsRejetes ? JSON.parse(stage.documentsRejetes) : [];
  const fusion = Array.from(new Set([...dejaExiges, ...types]));

  await stage.update({ documentsRejetes: JSON.stringify(fusion), lastmodifiedDate: new Date() });

  if (stage.candidat) {
    const urlSuivi = `${process.env.FRONTEND_URL || 'http://localhost:4200'}/dashboard/candidat/stages?open=${id}`;
    const nouveauxLabels = types.map((t) => DOCUMENT_LABELS[t] || t);
    notifService.sendDocumentARemplacerStage(stage.candidat, stage, nouveauxLabels, urlSuivi)
      .catch((e) => console.error('❌ Erreur notification document à remplacer:', e.message));
  }

  return stage;
};

/**
 * Resoumettre une demande de stage rejetée après remplacement des documents non conformes.
 * Remet le statut à EN_ATTENTE pour qu'un agent la réexamine.
 * @param {number} id - ID du stage
 * @param {number} candidatId - ID du candidat connecté (vérification de propriété)
 */
const resoumettreStage = async (id, candidatId) => {
  const stage = await Stage.findOne({
    where: { idstage: id, del: 0 },
    include: [{ model: Candidat, as: 'candidat', attributes: ['idcandidats', 'nom', 'prenom', 'email'] }],
  });
  if (!stage) throw new Error('Stage non trouvé');
  if (stage.candidats_idcandidats !== candidatId) {
    throw new Error('Action non autorisée');
  }
  if (stage.statusStage !== 'REJETE') {
    throw new Error('Seules les demandes rejetées peuvent être resoumises');
  }

  const documentsRejetes = stage.documentsRejetes ? JSON.parse(stage.documentsRejetes) : [];
  if (documentsRejetes.length > 0) {
    throw new Error('Tous les documents non conformes doivent être remplacés avant de resoumettre');
  }

  await stage.update({
    statusStage: 'EN_ATTENTE',
    motifRefus: null,
    documentsRejetes: null,
    dateResoumission: new Date(),
    lastmodifiedDate: new Date(),
  });

  return stage;
};

/**
 * Fusionner tous les documents PDF d'un dossier de stage en un seul PDF
 */
const mergeStageDocuments = async (id, user = null) => {
  const stage = await Stage.findOne({ where: { idstage: id, del: 0 } });
  if (!stage) throw new Error('Stage non trouvé');
  if (user && user.role === 'CANDIDAT' && stage.candidats_idcandidats !== user.candidatId) {
    throw new Error('Stage non trouvé');
  }

  const docTypes = ['cv', 'cnib', 'casierJudiciaire', 'lettreMotivation', 'lettreRecommandation', 'dernierDiplome'];
  const { PDFDocument } = require('pdf-lib');

  const mergedPdf = await PDFDocument.create();

  for (const type of docTypes) {
    const pathField = `${type}_path`;
    if (!stage[type] && !stage[pathField]) continue;
    try {
      const buffer = fileStorage.readFile(stage[pathField], stage[type]);
      // Sauter les buffers vides (fichier absent du disque + pas de BLOB)
      if (!buffer || buffer.length === 0) continue;
      const srcPdf = await PDFDocument.load(buffer, { ignoreEncryption: true });
      const pages  = await mergedPdf.copyPages(srcPdf, srcPdf.getPageIndices());
      pages.forEach(p => mergedPdf.addPage(p));
    } catch (e) {
      // Si un doc est corrompu ou non-PDF, on l'ignore silencieusement
      console.warn(`[mergeStageDocuments] Impossible de traiter ${type}:`, e.message);
    }
  }

  if (mergedPdf.getPageCount() === 0) {
    throw new Error('Aucun document accessible — les fichiers sont peut-être manquants ou corrompus');
  }

  const pdfBytes = await mergedPdf.save();
  return Buffer.from(pdfBytes);
};

/**
 * Télécharger un document de stage (CV, CNIB, etc.)
 */
const downloadStageDocument = async (id, documentType, access) => {
  const stage = await Stage.findOne({
    where: { idstage: id, del: 0 },
  });

  if (!stage) {
    throw new Error('Stage non trouvé');
  }

  // Pièces du dossier (CNIB, casier judiciaire…) : même règle que la fiche du stage
  await assertLectureStage(access, stage, 'Stage non trouvé');
  
  const validTypes = ['cv', 'cnib', 'casierJudiciaire', 'lettreMotivation', 'lettreRecommandation', 'dernierDiplome'];
  if (!validTypes.includes(documentType)) {
    throw new Error('Type de document invalide');
  }
  
  const pathField = `${documentType}_path`;
  if (!stage[documentType] && !stage[pathField]) {
    throw new Error('Document non trouvé');
  }

  return {
    buffer: fileStorage.readFile(stage[pathField], stage[documentType]),
    filename: stage[`${documentType}_filename`],
    size: stage[`${documentType}_size`],
  };
};

/**
 * Remplacer la convention de stage existante par une nouvelle version
 */
const remplacerConventionStage = async (stageId, agentId, file, agentContext = null) => {
  if (!file) throw new Error('Le fichier PDF est requis');

  const stage = await Stage.findOne({ where: { idstage: stageId, del: 0 } });
  if (!stage) throw new Error('Stage non trouvé');

  // Un agent ne peut remplacer que la convention d'un stage de sa direction
  await assertAgentOwnsDirection(agentContext, stage.direction_iddirection);

  const ancienneConvention = await DocumentStage.findOne({
    where: { stage_idstage: stageId, typeDocument: 'CONVENTION', del: 0 },
  });

  const nouveauPath = fileStorage.saveFile(file.buffer, file.originalname, dossierConvention(stage));

  if (ancienneConvention) {
    // Supprimer l'ancien fichier disque si possible (non bloquant)
    try { fileStorage.deleteFile(ancienneConvention.document_path); } catch (_) {}
    await ancienneConvention.update({
      agents_idagents: agentId,
      document: null,
      document_path: nouveauPath,
      document_filename: file.originalname,
      document_size: file.size,
      dateEmission: new Date(),
    });
    return ancienneConvention;
  }

  // Aucune convention existante → on en crée une nouvelle
  const doc = await DocumentStage.create({
    stage_idstage: stageId,
    agents_idagents: agentId,
    typeDocument: 'CONVENTION',
    document: null,
    document_path: nouveauPath,
    document_filename: file.originalname,
    document_size: file.size,
    numeroConvention: await attribuerNumeroConvention(dateDebutDuStage(stage)),
    dateEmission: new Date(),
  });
  return doc;
};

/**
 * Telecharger la convention de stage (depuis document_stage)
 */
const downloadConventionStage = async (stageId, access) => {
  const stage = await Stage.findOne({ where: { idstage: stageId, del: 0 }, attributes: ['candidats_idcandidats', 'direction_iddirection'] });
  await assertLectureStage(access, stage, 'Convention de stage non trouvée');

  const convention = await DocumentStage.findOne({
    where: {
      stage_idstage: stageId,
      typeDocument: 'CONVENTION',
      del: 0,
    },
  });

  if (!convention) {
    throw new Error('Convention de stage non trouvée');
  }

  return {
    buffer: fileStorage.readFile(convention.document_path, convention.document),
    filename: convention.document_filename,
    size: convention.document_size,
  };
};

/**
 * Verifier si une convention existe pour un stage
 */
const hasConvention = async (stageId) => {
  const convention = await DocumentStage.findOne({
    where: {
      stage_idstage: stageId,
      typeDocument: 'CONVENTION',
      del: 0,
    },
    attributes: ['iddocument', 'document_filename'],
  });

  return convention ? { exists: true, filename: convention.document_filename } : { exists: false, filename: null };
};

// =====================================================
// RENOUVELLEMENTS
// =====================================================

/**
 * Obtenir tous les renouvellements — avec pagination et auto-sync du statut.
 *
 * Auto-sync : lorsque statusRenouvellement = ACCEPTE (ou EN_COURS), on vérifie
 * le statusStage du nouveau stage et on met à jour le statut du renouvellement
 * pour refléter l'état réel (EN_COURS, EXPIRE, TERMINE).
 *
 * @param {object} [agentContext] - { agentId, isSystemRole, isActionSystemRole } — même logique
 *   que getAllStages : un agent non-système ne voit que les renouvellements de ses directions
 *   (direction du nouveau stage, reprise de la demande de stage d'origine).
 */
const getAllRenouvellements = async (filters = {}, agentContext = null) => {
  const { statusRenouvellement, page = 1, limit = 15, search, dateDebut, dateFin } = filters;
  const offset = (parseInt(page) - 1) * parseInt(limit);

  const where = { del: 0 };
  if (statusRenouvellement) {
    // Plusieurs statuts séparés par une virgule (onglets de l'écran agent, ex. "ACCEPTE,EN_COURS")
    where.statusRenouvellement = statusRenouvellement.includes(',')
      ? { [Op.in]: statusRenouvellement.split(',').map(s => s.trim()).filter(Boolean) }
      : statusRenouvellement;
  }
  if (dateDebut || dateFin) {
    where.dateRenouvellement = {};
    if (dateDebut) where.dateRenouvellement[Op.gte] = new Date(dateDebut);
    if (dateFin) {
      const fin = new Date(dateFin);
      fin.setHours(23, 59, 59, 999);
      where.dateRenouvellement[Op.lte] = fin;
    }
  }

  const STAGE_BLOBS = ['dernierDiplome', 'cv', 'cnib', 'casierJudiciaire', 'lettreMotivation', 'lettreRecommandation'];

  // Directions de l'agent — filtrage de la liste (rôle non-système) et calcul de peutAgir
  let agentDirectionIds = [];
  if (agentContext && agentContext.agentId) {
    agentDirectionIds = await resolveAgentDirectionIds(agentContext.agentId);
  }

  const filtreDirection = !!(agentContext && !agentContext.isSystemRole && agentContext.agentId);
  const stageNouveauWhere = filtreDirection
    ? { direction_iddirection: agentDirectionIds.length > 0 ? { [Op.in]: agentDirectionIds } : { [Op.eq]: -1 } }
    : undefined;

  const candidatWhere = {};
  if (search) {
    candidatWhere[Op.or] = [
      { nom:    { [Op.like]: `%${search}%` } },
      { prenom: { [Op.like]: `%${search}%` } },
      { email:  { [Op.like]: `%${search}%` } },
    ];
  }

  const RENOUV_ATTRS = [
    'idrenouvellement', 'stage_actuel_idstage', 'stage_nouveau_idstage',
    'lettreMotivationRenouvellement_filename', 'lettreMotivationRenouvellement_size', 'lettreMotivationRenouvellement_path',
    'dureeDemandee', 'statusRenouvellement', 'motifRefus', 'dateRenouvellement',
    'lettreNonConforme', 'conventionNonConforme', 'resoumis',
    'createdBy', 'lastModifiedDate', 'lastModifiedBy',
    'deletedDate', 'deletedBy', 'del',
  ];

  const { count, rows } = await RenouvellementStage.findAndCountAll({
    where,
    attributes: RENOUV_ATTRS,
    include: [
      {
        model: Stage,
        as: 'stageActuel',
        attributes: { exclude: STAGE_BLOBS },
        include: [
          {
            model: Candidat,
            as: 'candidat',
            attributes: ['idcandidats', 'nom', 'prenom', 'email', 'telephone'],
            ...(search ? { where: candidatWhere } : {}),
            required: !!search,
          },
          // Convention de la demande de stage (celle qui a validé le stage en cours)
          {
            model: DocumentStage,
            as: 'documents',
            where: { typeDocument: 'CONVENTION', del: 0 },
            required: false,
            attributes: ['iddocument', 'document_filename'],
          },
          { model: Direction, as: 'direction', attributes: ['iddirection', 'nom', 'accronyme'], required: false },
        ],
      },
      {
        model: Stage,
        as: 'stageNouveau',
        attributes: ['idstage', 'statusStage', 'dateDebutEffective', 'dateFinEffective', 'dureeStage', 'direction_iddirection'],
        ...(filtreDirection ? { where: stageNouveauWhere, required: true } : {}),
        include: [{
          model: DocumentStage,
          as: 'documents',
          where: { typeDocument: 'CONVENTION', del: 0 },
          required: false,
          attributes: ['document_filename', 'numeroConvention'],
        }],
      },
    ],
    order: [['dateRenouvellement', 'DESC']],
    limit:  parseInt(limit),
    offset,
    distinct: true,
  });

  // Auto-sync : synchroniser statusRenouvellement avec la progression du nouveau stage
  // ACCEPTE est inclus : si l'admin repousse les dates du nouveau stage (date de début future),
  // le stage repasse ACCEPTE et le renouvellement doit suivre ; à l'inverse un renouvellement
  // EXPIRE dont la date de fin est prolongée redevient EN_COURS.
  const SYNC_MAP = {
    ACCEPTE:        'ACCEPTE',
    EN_COURS:       'EN_COURS',
    EXPIRE:         'EXPIRE',
    TERMINE:        'TERMINE',
    RAPPORT_SOUMIS: 'TERMINE',
  };
  for (const r of rows) {
    const stageStatus = r.stageNouveau?.statusStage;
    if (stageStatus && SYNC_MAP[stageStatus] && r.statusRenouvellement !== SYNC_MAP[stageStatus]) {
      if (['ACCEPTE', 'EN_COURS', 'EXPIRE'].includes(r.statusRenouvellement)) {
        await r.update({ statusRenouvellement: SYNC_MAP[stageStatus] });
        r.statusRenouvellement = SYNC_MAP[stageStatus];
      }
    }
  }

  // Compteurs par statut (hors pagination et hors filtres de l'écran), scopés par direction
  // comme la liste — total = somme de tous les statuts, pour que les cartes soient cohérentes.
  const compter = (statut) => RenouvellementStage.count({
    where: { del: 0, ...(statut ? { statusRenouvellement: statut } : {}) },
    ...(filtreDirection ? {
      include: [{ model: Stage, as: 'stageNouveau', attributes: [], where: stageNouveauWhere, required: true }],
    } : {}),
  });
  const [totalGlobal, enAttente, enTraitement, approuve, accepte, enCours, expire, termine, rejete] = await Promise.all([
    compter(null),
    compter('EN_ATTENTE'),
    compter('EN_COURS_DE_TRAITEMENT'),
    compter('PROGRAMMATION_EN_COURS'),
    compter('ACCEPTE'),
    compter('EN_COURS'),
    compter('EXPIRE'),
    compter('TERMINE'),
    compter('REJETE'),
  ]);

  // Renouvellement suivant de la chaîne : le nouveau stage a-t-il déjà été renouvelé, et une
  // autorisation de renouvellement (stage fini, 7 jours) est-elle active dessus ?
  const idsNouveaux = rows.map(r => r.stageNouveau?.idstage).filter(Boolean);
  const [enfants, autorisations] = idsNouveaux.length ? await Promise.all([
    Stage.findAll({
      where: { stage_parent_idstage: { [Op.in]: idsNouveaux }, del: 0 },
      attributes: ['stage_parent_idstage'],
      raw: true,
    }),
    AutorisationRenouvellementStage.findAll({
      where: { stage_idstage: { [Op.in]: idsNouveaux }, del: 0, usedAt: null, expiresAt: { [Op.gt]: new Date() } },
      attributes: ['id', 'stage_idstage', 'expiresAt'],
      raw: true,
    }),
  ]) : [[], []];
  const dejaRenouveles = new Set(enfants.map(e => e.stage_parent_idstage));
  const autorisationPar = new Map(autorisations.map(a => [a.stage_idstage, { id: a.id, expiresAt: a.expiresAt }]));

  // peutAgir : l'agent peut-il agir sur ce renouvellement (même règle que getAllStages)
  const items = rows.map((r) => {
    const json = r.toJSON();
    json.peutAgir = calculerPeutAgir(json.stageNouveau?.direction_iddirection, { agentContext, agentDirectionIds });
    if (json.stageNouveau) {
      json.stageNouveau.dejaRenouvele = dejaRenouveles.has(json.stageNouveau.idstage);
      json.stageNouveau.autorisationRenouvellement = autorisationPar.get(json.stageNouveau.idstage) || null;
    }
    return json;
  });


  return {
    rows: items,
    total: count,
    page:  parseInt(page),
    limit: parseInt(limit),
    totalPages: Math.ceil(count / parseInt(limit)),
    stats: { total: totalGlobal, enAttente, enTraitement, approuve, accepte, enCours, expire, termine, rejete },
  };
};

/**
 * Évaluer un renouvellement
 * Si ACCEPTE : calcule la date de début effective du nouveau stage (lendemain de la fin du stage actuel)
 *              et la date de fin effective via calculerDateFin.
 */
const approuverRenouvellement = async (id, agentContext = null) => {
  const renouvellement = await RenouvellementStage.findOne({
    where: { idrenouvellement: id, del: 0 },
    include: [
      {
        model: Stage,
        as: 'stageNouveau',
        attributes: ['idstage', 'direction_iddirection', 'domaineStage', 'dureeStage'],
        include: [{ model: Candidat, as: 'candidat', attributes: ['idcandidats', 'nom', 'prenom', 'email'] }],
      },
    ],
  });

  if (!renouvellement) {
    throw new Error('Renouvellement non trouvé');
  }

  // Comme pour une demande de stage : approbation possible avant ou après la mise en traitement
  if (!['EN_ATTENTE', 'EN_COURS_DE_TRAITEMENT'].includes(renouvellement.statusRenouvellement)) {
    throw new Error(`Le renouvellement ne peut pas être approuvé (statut actuel : ${renouvellement.statusRenouvellement})`);
  }

  await assertAgentOwnsDirection(agentContext, renouvellement.stageNouveau?.direction_iddirection);

  const agentNomApprouver = agentContext?.nom ? `${agentContext.prenom || ''} ${agentContext.nom}`.trim() : 'Agent';
  await renouvellement.update({
    statusRenouvellement: 'PROGRAMMATION_EN_COURS',
    lastModifiedBy: agentNomApprouver,
    lastModifiedDate: new Date(),
  });

  // Les agents RH joignent la convention (envoi en arrière-plan, jamais bloquant : erreurs gérées dans le service)
  const candidatApprouve = renouvellement.stageNouveau?.candidat;
  notifService.onRenouvellementsAProgrammer([{
    candidat: candidatApprouve ? `${candidatApprouve.prenom} ${candidatApprouve.nom}` : `Renouvellement n°${renouvellement.idrenouvellement}`,
    dureeDemandee: renouvellement.dureeDemandee,
  }]);

  // Notification au candidat
  try {
    const candidat = renouvellement.stageNouveau?.candidat;
    if (candidat?.email) {
      const frontUrl = process.env.FRONTEND_URL || 'http://localhost:4200';
      const urlSuivi = `${frontUrl}/dashboard/candidat/mes-stages`;
      const html = emailService.buildBaseTemplate(`
        <p class="greeting">Bonjour ${candidat.prenom} ${candidat.nom},</p>
        <p class="message">Votre demande de renouvellement de stage a été <strong>approuvée</strong> et est maintenant en cours de validation par l'administration.</p>
        <span class="status-badge status-warning">⏳ En attente de validation</span>
        <div class="info-box">
          <p><strong>Durée demandée :</strong> ${renouvellement.dureeDemandee} mois</p>
        </div>
        <div style="text-align:center;"><a href="${urlSuivi}" class="button">Suivre ma demande</a></div>
      `, 'Renouvellement approuvé');
      await emailService.sendEmail({ to: candidat.email, subject: 'Votre renouvellement a été approuvé', html });
      await require('./inapp.service').push({
        recipientType: 'CANDIDAT', recipientId: candidat.idcandidats,
        type: 'RENOUVELLEMENT_APPROUVE',
        titre: 'Renouvellement approuvé ✓',
        message: 'Votre demande de renouvellement a été approuvée : elle est en cours de programmation.',
        link: urlSuivi,
      });
    }
  } catch (e) {
    console.error('❌ Notif approbation renouvellement:', e.message);
  }

  return renouvellement.reload();
};

/**
 * Télécharger la convention de la demande de stage à laquelle le renouvellement est
 * rattaché (stage actuel) — c'est elle qui atteste que le stage en cours est validé.
 * @param {number} renouvellementId
 */
const downloadConventionDemandeRenouvellement = async (renouvellementId) => {
  const renouvellement = await RenouvellementStage.findOne({
    where: { idrenouvellement: renouvellementId, del: 0 },
    attributes: ['idrenouvellement', 'stage_actuel_idstage'],
  });
  if (!renouvellement) throw new Error('Demande de renouvellement non trouvée');

  const conventionDoc = await DocumentStage.findOne({
    where: { stage_idstage: renouvellement.stage_actuel_idstage, typeDocument: 'CONVENTION', del: 0 },
    attributes: ['document', 'document_path', 'document_filename'],
    order: [['iddocument', 'DESC']],
  });
  if (!conventionDoc) throw new Error('Aucune convention jointe à la demande de stage');

  const buffer = fileStorage.readFile(conventionDoc.document_path, conventionDoc.document);
  if (!buffer || buffer.length === 0) throw new Error('Fichier convention introuvable');

  return {
    buffer,
    filename: conventionDoc.document_filename || `convention_stage_${renouvellement.stage_actuel_idstage}.pdf`,
  };
};

/**
 * Rouvrir un renouvellement rejeté — action admin uniquement.
 * Remet le renouvellement et le nouveau stage à EN_ATTENTE sans exiger de re-soumission candidat.
 */
const rouvrirRenouvellement = async (id) => {
  const renouvellement = await RenouvellementStage.findOne({
    where: { idrenouvellement: id, del: 0 },
    include: [
      { model: Stage, as: 'stageNouveau', attributes: ['idstage', 'statusStage'] },
    ],
  });

  if (!renouvellement) throw new Error('Renouvellement non trouvé');
  if (renouvellement.statusRenouvellement !== 'REJETE') {
    throw new Error(`Seul un renouvellement rejeté peut être rouvert (statut actuel : ${renouvellement.statusRenouvellement})`);
  }

  await renouvellement.update({
    statusRenouvellement: 'EN_ATTENTE',
    dateEnAttente: new Date(),
    motifRefus: null,
    lettreNonConforme: 0,
    conventionNonConforme: 0,
    resoumis: 1,
  });

  await renouvellement.stageNouveau.update({ statusStage: 'EN_ATTENTE', motifRefus: null });

  return renouvellement.reload();
};

/**
 * Marquer manuellement un renouvellement comme EXPIRE (admin uniquement).
 * Utile quand le cron n'a pas encore tourné.
 */
const expirerRenouvellement = async (id, agentContext = null) => {
  const renouvellement = await RenouvellementStage.findOne({
    where: { idrenouvellement: id, del: 0 },
    include: [{ model: Stage, as: 'stageNouveau', attributes: ['idstage', 'statusStage'] }],
  });
  if (!renouvellement) throw new Error('Renouvellement non trouvé');

  const autorisesFrom = ['ACCEPTE', 'EN_COURS'];
  if (!autorisesFrom.includes(renouvellement.statusRenouvellement)) {
    throw new Error(`Impossible d'expirer un renouvellement en statut ${renouvellement.statusRenouvellement}`);
  }

  const nomExpireur = agentContext?.nom ? `${agentContext.prenom || ''} ${agentContext.nom}`.trim() : 'Admin';
  await renouvellement.update({
    statusRenouvellement: 'EXPIRE',
    lastModifiedBy: nomExpireur,
    lastModifiedDate: new Date(),
  });
  if (renouvellement.stageNouveau?.statusStage === 'EN_COURS') {
    await renouvellement.stageNouveau.update({ statusStage: 'EXPIRE' });
  }
  return renouvellement;
};

/**
 * Annuler l'approbation d'un renouvellement (PROGRAMMATION_EN_COURS → EN_ATTENTE) — admin uniquement.
 */
const annulerApprobationRenouvellement = async (id, agentContext = null) => {
  const renouvellement = await RenouvellementStage.findOne({
    where: { idrenouvellement: id, del: 0 },
    include: [{ model: Stage, as: 'stageNouveau', attributes: ['idstage', 'statusStage'] }],
  });

  if (!renouvellement) throw new Error('Renouvellement non trouvé');
  if (renouvellement.statusRenouvellement !== 'PROGRAMMATION_EN_COURS') {
    throw new Error(`Seul un renouvellement approuvé peut être annulé (statut actuel : ${renouvellement.statusRenouvellement})`);
  }

  const nomAgent = agentContext?.nom ? `${agentContext.prenom || ''} ${agentContext.nom}`.trim() : 'Admin';
  await renouvellement.update({
    statusRenouvellement: 'EN_ATTENTE',
    dateEnAttente: new Date(),
    lastModifiedBy: nomAgent,
    lastModifiedDate: new Date(),
  });
  await renouvellement.stageNouveau.update({ statusStage: 'EN_ATTENTE' });

  return renouvellement.reload();
};

/**
 * Supprimer (soft delete) un renouvellement — admin uniquement.
 * Supprime aussi le nouveau stage associé (s'il est encore EN_ATTENTE ou PROGRAMMATION_EN_COURS).
 */
const supprimerRenouvellement = async (id, agentContext = null) => {
  const renouvellement = await RenouvellementStage.findOne({
    where: { idrenouvellement: id, del: 0 },
    include: [{ model: Stage, as: 'stageNouveau', attributes: ['idstage', 'statusStage'] }],
  });

  if (!renouvellement) throw new Error('Renouvellement non trouvé');

  const suppressibles = ['EN_ATTENTE', 'EN_COURS_DE_TRAITEMENT', 'PROGRAMMATION_EN_COURS', 'REJETE'];
  if (!suppressibles.includes(renouvellement.statusRenouvellement)) {
    throw new Error(`Un renouvellement ${renouvellement.statusRenouvellement} ne peut pas être supprimé`);
  }

  const nomAgent = agentContext?.nom ? `${agentContext.prenom || ''} ${agentContext.nom}`.trim() : 'Admin';
  await renouvellement.update({
    del: 1,
    deletedBy: nomAgent,
    deletedDate: new Date(),
  });

  if (renouvellement.stageNouveau) {
    await renouvellement.stageNouveau.update({ del: 1, statusStage: 'ANNULE' });
  }

  return { deleted: true };
};

/**
 * Accepter ou refuser un renouvellement.
 * Comme pour une demande de stage, l'acceptation reçoit la convention dans le même appel
 * (permission VALIDER) : elle est obligatoire, sauf si le nouveau stage en a déjà une.
 * @param {object|null} file - convention (PDF, champ multipart `conventionStage`)
 */
const evaluateRenouvellement = async (id, data, agentContext = null, file = null) => {
  const renouvellement = await RenouvellementStage.findOne({
    where: { idrenouvellement: id, del: 0 },
    include: [
      {
        model: Stage,
        as: 'stageNouveau',
        include: [{ model: Candidat, as: 'candidat', attributes: ['idcandidats', 'nom', 'prenom', 'email'] }],
      },
      {
        model: Stage,
        as: 'stageActuel',
        attributes: ['idstage', 'dateFinEffective', 'candidats_idcandidats'],
      },
    ],
  });

  if (!renouvellement) {
    throw new Error('Renouvellement non trouvé');
  }

  // Même circuit que la demande de stage : l'administration peut accepter dès EN_ATTENTE /
  // EN_COURS_DE_TRAITEMENT ; un agent n'accepte qu'après approbation (PROGRAMMATION_EN_COURS).
  // Le refus est possible à toutes les étapes avant décision.
  // Rejet : par un agent tant que la convention n'est pas jointe (avant décision) ; par l'administration
  // à tout moment, y compris un renouvellement accepté ou en cours.
  const STATUTS_AVANT_DECISION = ['EN_ATTENTE', 'EN_COURS_DE_TRAITEMENT', 'PROGRAMMATION_EN_COURS'];
  const statusValides = data.statusRenouvellement === 'REJETE'
    ? (agentContext?.isAdmin ? [...STATUTS_AVANT_DECISION, 'ACCEPTE', 'EN_COURS', 'SUSPENDU'] : STATUTS_AVANT_DECISION)
    : (agentContext?.isAdmin ? STATUTS_AVANT_DECISION : ['PROGRAMMATION_EN_COURS']);

  if (!statusValides.includes(renouvellement.statusRenouvellement)) {
    throw new Error(
      data.statusRenouvellement === 'ACCEPTE'
        ? `Le renouvellement doit être approuvé pour être accepté (statut actuel : ${renouvellement.statusRenouvellement}).`
        : `Le renouvellement ne peut pas être refusé dans ce statut (statut actuel : ${renouvellement.statusRenouvellement}).`
    );
  }

  await assertAgentOwnsDirection(agentContext, renouvellement.stageNouveau?.direction_iddirection);

  // Un renouvellement n'est validé que lorsque sa convention est jointe
  const conventionExistante = data.statusRenouvellement === 'ACCEPTE'
    ? await DocumentStage.findOne({
      where: { stage_idstage: renouvellement.stageNouveau.idstage, typeDocument: 'CONVENTION', del: 0 },
      attributes: ['iddocument'],
    })
    : null;
  if (data.statusRenouvellement === 'ACCEPTE' && !file && !conventionExistante) {
    throw new Error("La convention du renouvellement est obligatoire lors de l'acceptation");
  }

  const agentNomEval = agentContext?.nom ? `${agentContext.prenom || ''} ${agentContext.nom}`.trim() : 'Admin';
  // La convention du renouvellement est jointe par l'agent/admin (document_stage du nouveau
  // stage), pas par le candidat : seule la lettre peut être signalée non conforme.
  const conventionPath = file ? fileStorage.saveFile(file.buffer, file.originalname, 'conventions/renouvellements') : null;
  const transaction = await sequelize.transaction();
  try {
    const decision = { ...data };
    delete decision.conventionNonConforme;
    delete decision.dateDebutEffective;
    delete decision.dateFinEffective;
    delete decision.dureeAccordee;
    await renouvellement.update({
      ...decision,
      conventionNonConforme: 0,
      lastModifiedBy: agentNomEval,
      lastModifiedDate: new Date(),
    }, { transaction });

    if (data.statusRenouvellement === 'ACCEPTE') {
      const stageActuelDateFin = renouvellement.stageActuel?.dateFinEffective;

      let dateDebutEffectiveNouveau = data.dateDebutEffective || null;
      let dateFinEffectiveNouveau = data.dateFinEffective || null;
      // Durée accordée (comme pour une demande de stage) — par défaut la durée demandée
      const dureeAccordee = parseInt(data.dureeAccordee) || renouvellement.dureeDemandee;

      // Auto-calculer seulement si l'admin n'a pas fourni les dates manuellement
      if (!dateDebutEffectiveNouveau && stageActuelDateFin) {
        const lendemain = new Date(stageActuelDateFin);
        lendemain.setDate(lendemain.getDate() + 1);
        dateDebutEffectiveNouveau = lendemain.toISOString().split('T')[0];
      }
      if (dateDebutEffectiveNouveau && !dateFinEffectiveNouveau) {
        dateFinEffectiveNouveau = calculerDateFin(dateDebutEffectiveNouveau, dureeAccordee);
      }

      const updateData = {
        statusStage: 'ACCEPTE',
        dureeStage: dureeAccordee,
      };

      if (dateDebutEffectiveNouveau) {
        updateData.dateDebutEffective = dateDebutEffectiveNouveau;
        updateData.dateFinEffective = dateFinEffectiveNouveau;
      }

      // Convention jointe (comme createDocumentStage / updateStatusStage) : le stage passe EN_COURS
      // si sa date de début est atteinte, sinon il reste ACCEPTE et le cron l'activera le jour J.
      if (file) {
        await DocumentStage.create({
          stage_idstage: renouvellement.stageNouveau.idstage,
          rapport_idrapport: null,
          agents_idagents: agentContext?.agentId || null,
          typeDocument: 'CONVENTION',
          document: Buffer.alloc(0), // fichier sur disque ; colonne NOT NULL tant que la migration n'est pas passée
          document_path: conventionPath,
          document_filename: file.originalname,
          document_size: file.size,
          numeroConvention: await attribuerNumeroConvention(dateDebutEffectiveNouveau || dateDebutDuStage(renouvellement.stageNouveau), transaction),
          dateEmission: dateDebutEffectiveNouveau || new Date().toISOString().split('T')[0],
          dateExpiration: dateFinEffectiveNouveau,
        }, { transaction });
      }
      updateData.statusStage = statutApresConvention(dateDebutEffectiveNouveau);

      await renouvellement.stageNouveau.update(updateData, { transaction });

    } else if (data.statusRenouvellement === 'REJETE') {
      await renouvellement.stageNouveau.update({
        statusStage: 'REJETE',
        motifRefus: data.motifRefus,
      }, { transaction });
    }

    await transaction.commit();
  } catch (err) {
    await transaction.rollback();
    fileStorage.deleteFile(conventionPath);
    throw err;
  }
  await annulerCircuit(renouvellement.stageNouveau.idstage);

  // Notification au candidat selon la décision
  try {
    const candidat = renouvellement.stageNouveau?.candidat;
    if (candidat?.email) {
      const frontUrl = process.env.FRONTEND_URL || 'http://localhost:4200';
      const urlSuivi = `${frontUrl}/dashboard/candidat/mes-stages`;
      const lignes = [{ label: 'Durée demandée', value: `${renouvellement.dureeDemandee} mois` }];
      await notifService.sendDecisionEmail(
        candidat,
        'renouvellement de stage',
        data.statusRenouvellement,
        lignes,
        urlSuivi,
        data.motifRefus || null
      );
    }
  } catch (e) {
    console.error('❌ Notif décision renouvellement:', e.message);
  }

  return renouvellement;
};

/**
 * Ressoumettre un renouvellement rejeté.
 * Si des fichiers ont été signalés non conformes, le candidat doit les fournir.
 * Si aucun fichier n'est signalé, la re-soumission est possible sans changer les fichiers.
 */
const resoumettreRenouvellement = async (id, candidatId, files = {}) => {
  const renouvellement = await RenouvellementStage.findOne({
    where: { idrenouvellement: id, del: 0 },
    include: [
      { model: Stage, as: 'stageNouveau', attributes: ['idstage', 'statusStage', 'candidats_idcandidats'] },
    ],
  });

  if (!renouvellement) throw new Error('Renouvellement non trouvé');
  if (renouvellement.statusRenouvellement !== 'REJETE') {
    throw new Error('Seul un renouvellement rejeté peut être re-soumis');
  }

  // Vérifier que le candidat est bien propriétaire
  if (renouvellement.stageNouveau?.candidats_idcandidats !== candidatId) {
    throw new Error('Action non autorisée');
  }

  // Si la lettre a été signalée non conforme, un nouveau fichier est obligatoire
  if (renouvellement.lettreNonConforme && !files.lettre) {
    throw new Error('La lettre de motivation doit être remplacée car elle a été jugée non conforme');
  }

  const updateData = {
    statusRenouvellement: 'EN_ATTENTE',
    dateEnAttente: new Date(),
    motifRefus: null,
    lettreNonConforme: 0,
    conventionNonConforme: 0,
    resoumis: 1,
  };

  if (files.lettre) {
    updateData.lettreMotivationRenouvellement_path = fileStorage.saveFile(files.lettre.buffer, files.lettre.originalname, 'renouvellements');
    updateData.lettreMotivationRenouvellement = null;
    updateData.lettreMotivationRenouvellement_filename = files.lettre.originalname;
    updateData.lettreMotivationRenouvellement_size = files.lettre.size;
  }

  await renouvellement.update({
    ...updateData,
    lastModifiedBy: 'Candidat',
    lastModifiedDate: new Date(),
  });

  // Remettre le stage associé en EN_ATTENTE
  await renouvellement.stageNouveau.update({
    statusStage: 'EN_ATTENTE',
    motifRefus: null,
  });

  return renouvellement.reload();
};

// =====================================================
// RAPPORTS
// =====================================================

/**
 * Obtenir tous les rapports (pour agents)
 */
/**
 * Conventions jointes à toute la chaîne d'un rapport (demande de stage + renouvellements), pour les voir et les
 * imprimer depuis la fenêtre du rapport (2026-12-12). Le rapport est porté par le stage racine ; les renouvellements
 * descendent de lui (stage_parent_idstage). Ajoute à chaque rapport : conventions = [{ idstage, iddocument,
 * filename, numeroConvention, renouvellement, dateDebut, dateFin }], de la plus ancienne à la plus récente.
 * La lecture du PDF passe ensuite par GET /stages/:idstage/convention (mêmes contrôles d'accès que le reste du dossier).
 * @param {object[]} rapports - rapports en JSON, avec stage.idstage et stage.candidats_idcandidats
 */
const ajouterConventionsChaine = async (rapports) => {
  const candidatIds = [...new Set(rapports.map(r => r.stage?.candidats_idcandidats).filter(Boolean))];
  if (!candidatIds.length) return rapports.map(r => ({ ...r, conventions: [] }));

  const stages = await Stage.findAll({
    where: { candidats_idcandidats: { [Op.in]: candidatIds }, del: 0 },
    attributes: ['idstage', 'stage_parent_idstage', 'dateDebutEffective', 'dateFinEffective'],
  });
  const enfants = new Map();
  for (const s of stages) {
    if (!s.stage_parent_idstage) continue;
    if (!enfants.has(s.stage_parent_idstage)) enfants.set(s.stage_parent_idstage, []);
    enfants.get(s.stage_parent_idstage).push(s);
  }
  const parId = new Map(stages.map(s => [s.idstage, s]));
  const chaineDe = (racineId) => {
    const ids = [];
    const aVoir = [racineId];
    while (aVoir.length && ids.length < 50) {
      const id = aVoir.shift();
      ids.push(id);
      for (const e of enfants.get(id) || []) aVoir.push(e.idstage);
    }
    return ids;
  };

  const chaines = new Map(rapports.map(r => [r.idrapport, r.stage?.idstage ? chaineDe(r.stage.idstage) : []]));
  const tousIds = [...new Set([...chaines.values()].flat())];
  const documents = tousIds.length ? await DocumentStage.findAll({
    where: { stage_idstage: { [Op.in]: tousIds }, typeDocument: 'CONVENTION', del: 0 },
    attributes: ['iddocument', 'stage_idstage', 'document_filename', 'numeroConvention'],
    order: [['iddocument', 'ASC']],
  }) : [];
  // Une convention par stage : la plus récente (une convention remplacée garde sa ligne la plus haute)
  const parStage = new Map();
  for (const d of documents) parStage.set(d.stage_idstage, d);

  return rapports.map(r => {
    const racine = r.stage?.idstage;
    const conventions = (chaines.get(r.idrapport) || [])
      .filter(id => parStage.has(id))
      .map(id => {
        const d = parStage.get(id);
        const s = parId.get(id);
        return {
          idstage: id,
          iddocument: d.iddocument,
          filename: d.document_filename,
          numeroConvention: d.numeroConvention || null,
          renouvellement: id !== racine,
          dateDebut: s?.dateDebutEffective || null,
          dateFin: s?.dateFinEffective || null,
        };
      })
      .sort((a, b) => String(a.dateDebut || '').localeCompare(String(b.dateDebut || '')));
    return { ...r, conventions };
  });
};

const getAllRapports = async (filters = {}) => {
  const where = { del: 0 };

  if (filters.statusRapport) {
    where.statusRapport = filters.statusRapport;
  }

  const rapports = await RapportStage.findAll({
    where,
    // Exclure le BLOB du rapport pour des raisons de performance
    attributes: { exclude: ['rapportPdf'] },
    include: [
      {
        model: Stage,
        as: 'stage',
        attributes: { exclude: ['cv', 'cnib', 'casierJudiciaire', 'lettreMotivation', 'lettreRecommandation', 'dernierDiplome'] },
        include: [
          {
            model: Candidat,
            as: 'candidat',
            attributes: ['idcandidats', 'nom', 'prenom', 'email', 'telephone'],
          },
        ],
      },
      {
        model: DocumentStage,
        as: 'attestations',
        required: false,
        where: { typeDocument: 'ATTESTATION', del: 0 },
        attributes: ['iddocument', 'document_filename', 'numeroAttestation', 'dateEmission'],
      },
    ],
    order: [['createdDate', 'DESC']],
  });

  // Calculer le cumul total de mois pour chaque candidat (TOUS ses stages, pas seulement ceux avec rapport)
  const candidatIds = [...new Set(rapports.map(r => r.stage?.candidats_idcandidats).filter(Boolean))];
  if (candidatIds.length > 0) {
    const tousStages = await Stage.findAll({
      where: { candidats_idcandidats: { [Op.in]: candidatIds }, del: 0 },
      attributes: ['idstage', 'candidats_idcandidats', 'dureeStage'],
    });
    const cumulParCandidat = {};
    for (const s of tousStages) {
      const cid = s.candidats_idcandidats;
      cumulParCandidat[cid] = (cumulParCandidat[cid] ?? 0) + (s.dureeStage ?? 0);
    }
    return ajouterConventionsChaine(rapports.map(r => {
      const cid = r.stage?.candidats_idcandidats;
      return { ...r.toJSON(), moisConsommes: cid !== undefined ? (cumulParCandidat[cid] ?? 0) : 0 };
    }));
  }

  return ajouterConventionsChaine(rapports.map(r => ({ ...r.toJSON(), moisConsommes: 0 })));
};

/**
 * Obtenir un rapport par ID
 */
const getRapportById = async (id, access) => {
  const rapport = await RapportStage.findOne({
    where: { idrapport: id, del: 0 },
    include: [
      {
        model: Stage,
        as: 'stage',
        include: [
          {
            model: Candidat,
            as: 'candidat',
          },
        ],
      },
    ],
  });

  if (!rapport) {
    throw new Error('Rapport non trouvé');
  }

  await assertLectureStage(access, rapport.stage, 'Rapport non trouvé');

  const [avecConventions] = await ajouterConventionsChaine([rapport.toJSON()]);
  return avecConventions;
};

/**
 * Évaluer un rapport
 */
const evaluateRapport = async (id, data, evaluePar, agentContext = null) => {
  const rapport = await RapportStage.findOne({
    where: { idrapport: id, del: 0 },
    include: [
      {
        model: Stage,
        as: 'stage',
        include: [
          {
            model: Candidat,
            as: 'candidat',
            attributes: ['idcandidats', 'nom', 'prenom', 'email'],
          },
        ],
      },
    ],
  });

  if (!rapport) {
    throw new Error('Rapport non trouvé');
  }

  await assertAgentOwnsDirection(agentContext, rapport.stage?.direction_iddirection);

  await rapport.update({
    ...data,
    evaluePar,
    dateEvaluation: new Date(),
  });

  // Refusé : le candidat peut déposer un nouveau rapport (2026-12-04)
  if (data.statusRapport === 'REFUSE' && rapport.stage) {
    notifierCandidat(rapport.stage.candidat?.idcandidats, 'RAPPORT_REFUSE', 'Rapport de stage refusé',
      `Votre rapport « ${rapport.titreRapport} » a été refusé${data.motifRefus ? ` : ${data.motifRefus}` : '.'} Vous pouvez déposer un nouveau rapport depuis « Mes stages ».`);
    // E-mail de refus en arrière-plan : un échec SMTP ne bloque pas l'évaluation
    if (rapport.stage.candidat?.email) {
      Promise.resolve()
        .then(() => emailService.sendRapportRefuseEmail(rapport.stage.candidat, rapport, data.motifRefus))
        .catch(err => console.error('❌ Erreur envoi email refus rapport:', err.message));
    }
  }

  // Si le rapport est validé, mettre à jour le statut du stage en TERMINE
  if (data.statusRapport === 'VALIDE' && rapport.stage) {
    await rapport.stage.update({
      statusStage: 'TERMINE',
      lastmodifiedDate: new Date(),
    });

    notifierCandidat(rapport.stage.candidat?.idcandidats, 'RAPPORT_VALIDE', 'Rapport de stage validé ✓',
      `Votre rapport « ${rapport.titreRapport} » a été validé.`);

    // Envoyer email de notification au candidat — en arrière-plan
    if (rapport.stage.candidat) {
      (async () => {
        try {
          const rapportForEmail = {
            titreRapport: rapport.titreRapport,
            natureRapport: rapport.natureRapport,
          };
          await emailService.sendRapportValideEmail(rapport.stage.candidat, rapportForEmail);
          console.log(`📧 Email de validation de rapport envoyé à ${rapport.stage.candidat.email}`);
        } catch (emailError) {
          console.error('❌ Erreur envoi email validation rapport:', emailError);
        }
      })();
    }
  }

  return rapport;
};

/**
 * Supprimer un rapport de stage (ADMIN, 2026-12-04) — suppression logique (del = 1), fichier conservé.
 * Le candidat peut ensuite déposer un nouveau rapport (même ligne, voir soumettreRapportStage).
 * L'attestation éventuellement jointe à ce rapport est retirée avec lui.
 * @returns {Promise<{ idrapport: number, stageId: number, candidatId: number|null, attestationsRetirees: number }>}
 */
const supprimerRapport = async (id, motif = null) => {
  const rapport = await RapportStage.findOne({
    where: { idrapport: id, del: 0 },
    include: [{ model: Stage, as: 'stage', attributes: ['idstage', 'candidats_idcandidats'] }],
  });
  if (!rapport) throw new Error('Rapport non trouvé');

  const transaction = await sequelize.transaction();
  let attestationsRetirees = 0;
  try {
    await rapport.update({ del: 1 }, { transaction });
    [attestationsRetirees] = await DocumentStage.update(
      { del: 1 },
      { where: { rapport_idrapport: rapport.idrapport, typeDocument: 'ATTESTATION', del: 0 }, transaction }
    );
    await transaction.commit();
  } catch (err) {
    await transaction.rollback();
    throw err;
  }

  const candidatId = rapport.stage?.candidats_idcandidats || null;
  notifierCandidat(candidatId, 'RAPPORT_SUPPRIME', 'Rapport de stage retiré',
    `Votre rapport « ${rapport.titreRapport} » a été retiré par l'administration${motif ? ` : ${motif}` : '.'} `
    + 'Vous pouvez déposer un nouveau rapport depuis « Mes stages ».');

  return { idrapport: rapport.idrapport, stageId: rapport.stage_idstage, candidatId, attestationsRetirees };
};

/**
 * Télécharger le PDF d'un rapport
 */
const downloadRapport = async (id, access) => {
  const rapport = await RapportStage.findOne({
    where: { idrapport: id, del: 0 },
    include: [{ model: Stage, as: 'stage', attributes: ['candidats_idcandidats', 'direction_iddirection'] }],
  });

  if (!rapport) {
    throw new Error('Rapport non trouvé');
  }

  await assertLectureStage(access, rapport.stage, 'Rapport non trouvé');
  
  return {
    buffer: fileStorage.readFile(rapport.rapportPdf_path, rapport.rapportPdf),
    filename: rapport.rapportPdf_filename,
  };
};

// =====================================================
// DOCUMENTS (Conventions / Attestations)
// =====================================================

/**
 * Créer un document de stage (convention ou attestation)
 */
const createDocumentStage = async (agentId, data, file, agentContext = null) => {
  if (!file) {
    throw new Error('Le fichier PDF est requis');
  }

  // Vérifier que le stage existe et récupérer le candidat
  const stage = await Stage.findOne({
    where: { idstage: data.stage_idstage, del: 0 },
    include: [
      {
        model: Candidat,
        as: 'candidat',
        attributes: ['idcandidats', 'nom', 'prenom', 'email'],
      },
    ],
  });

  if (!stage) {
    throw new Error('Stage non trouvé');
  }

  // Si c'est une attestation, vérifier que le rapport existe et est validé
  let attestationExistante = null;
  if (data.typeDocument === 'ATTESTATION') {
    await assertAgentOwnsDirection(agentContext, stage.direction_iddirection);

    if (!data.rapport_idrapport) {
      throw new Error('Rapport non trouvé ou non validé');
    }
    const rapport = await RapportStage.findOne({
      where: {
        idrapport: data.rapport_idrapport,
        stage_idstage: data.stage_idstage,
        statusRapport: 'VALIDE',
        del: 0,
      },
    });

    if (!rapport) {
      throw new Error('Rapport non trouvé ou non validé');
    }

    attestationExistante = await DocumentStage.findOne({
      where: { rapport_idrapport: rapport.idrapport, typeDocument: 'ATTESTATION', del: 0 },
    });

    // numeroAttestation est unique en base (lignes supprimées comprises)
    if (data.numeroAttestation) {
      const numeroPris = await DocumentStage.findOne({
        where: { numeroAttestation: data.numeroAttestation },
        attributes: ['iddocument'],
      });
      if (numeroPris && numeroPris.iddocument !== attestationExistante?.iddocument) {
        throw new Error('Ce numéro d\'attestation est déjà utilisé');
      }
    }
  }

  const champsDocument = {
    stage_idstage: data.stage_idstage,
    rapport_idrapport: data.rapport_idrapport || null,
    agents_idagents: agentId,
    typeDocument: data.typeDocument,
    document: null,
    document_path: fileStorage.saveFile(file.buffer, file.originalname,
      data.typeDocument === 'ATTESTATION' ? 'attestations' : dossierConvention(stage)),
    document_filename: file.originalname,
    document_size: file.size,
    numeroAttestation: data.numeroAttestation || null,
    numeroConvention: data.typeDocument === 'CONVENTION' ? await attribuerNumeroConvention(dateDebutDuStage(stage)) : null,
    emetteurNom: data.emetteurNom || null,
    emetteurFonction: data.emetteurFonction || null,
    dateEmission: data.dateEmission,
    dateExpiration: data.dateExpiration || null,
  };

  // Une seule attestation par rapport : remplacer met à jour la ligne existante
  const document = attestationExistante
    ? await attestationExistante.update(champsDocument)
    : await DocumentStage.create(champsDocument);
  await annulerCircuit(stage.idstage, data.typeDocument);

  // Quand une convention est jointe à un stage accepté → EN_COURS si la date de début
  // est atteinte, sinon il reste ACCEPTE jusqu'au jour J (activé par le cron)
  if (data.typeDocument === 'CONVENTION' && stage.statusStage === 'ACCEPTE'
      && statutApresConvention(stage.dateDebutEffective) === 'EN_COURS') {
    await stage.update({ statusStage: 'EN_COURS' });
  }

  if (data.typeDocument === 'ATTESTATION') {
    notifierCandidat(stage.candidats_idcandidats, 'ATTESTATION_DISPONIBLE', 'Attestation de stage disponible',
      'Votre attestation de stage est disponible : vous pouvez la télécharger depuis « Mes stages ».');
  }

  // Envoyer email de notification si c'est une attestation — en arrière-plan
  if (data.typeDocument === 'ATTESTATION' && stage.candidat) {
    (async () => {
      try {
        const stageForEmail = {
          typeStage: stage.typeStage,
          domaineStage: stage.domaineStage,
          dateDebutEffective: stage.dateDebutEffective,
          dateFinEffective: stage.dateFinEffective,
        };
        await emailService.sendAttestationDisponibleEmail(stage.candidat, stageForEmail);
        console.log(`📧 Email d'attestation disponible envoyé à ${stage.candidat.email}`);
      } catch (emailError) {
        console.error('❌ Erreur envoi email attestation:', emailError);
      }
    })();
  }

  return document;
};

/**
 * IDOR : contrôle d'accès en lecture à un document_stage (convention / attestation).
 * - access.candidatId → le stage doit appartenir à ce candidat
 * - access.agentContext → cloisonnement par direction (bypass si isSystemRole / lecture globale)
 * La permission module STAGE est vérifiée en amont par le contrôleur.
 * Tout refus est masqué en "Document non trouvé" pour ne pas révéler l'existence de l'ID.
 * @param {{ candidatId?: number|null, agentContext?: { agentId?: number, isSystemRole?: boolean } }} access
 * @param {{ candidats_idcandidats: number, direction_iddirection: number }|null} stage
 */
/**
 * Lecture d'un stage et de ses pièces : même règle que les documents (assertCanReadDocumentStage), avec le message
 * propre à chaque route. Avant le 2026-11-05, seul le candidat était contrôlé : tout agent, de toute direction et
 * même sans permission STAGE, ouvrait les dossiers (CNIB, casier judiciaire…) en changeant le numéro.
 */
const assertLectureStage = async (access, stage, message) => {
  try {
    await assertCanReadDocumentStage(access, stage);
  } catch (_) {
    throw new Error(message);
  }
};

const assertCanReadDocumentStage = async (access, stage) => {
  if (!access || !stage) throw new Error('Document non trouvé');

  if ('candidatId' in access) {
    if (!access.candidatId || stage.candidats_idcandidats !== access.candidatId) {
      throw new Error('Document non trouvé');
    }
    return;
  }

  if (!access.agentContext) throw new Error('Document non trouvé');
  try {
    await assertAgentOwnsDirection(access.agentContext, stage.direction_iddirection);
  } catch (_) {
    throw new Error('Document non trouvé');
  }
};

/**
 * Obtenir un document de stage par ID
 * @param {object} access - voir assertCanReadDocumentStage
 */
const getDocumentStageById = async (id, access) => {
  const document = await DocumentStage.findOne({
    where: { iddocument: id, del: 0 },
    include: [
      {
        model: Stage,
        as: 'stage',
        include: [
          {
            model: Candidat,
            as: 'candidat',
          },
        ],
      },
      {
        model: Agent,
        as: 'agent',
      },
    ],
  });
  
  if (!document) {
    throw new Error('Document non trouvé');
  }

  await assertCanReadDocumentStage(access, document.stage);

  return document;
};

/**
 * Télécharger un document de stage
 * @param {object} access - voir assertCanReadDocumentStage
 */
const downloadDocumentStage = async (id, access) => {
  const document = await DocumentStage.findOne({
    where: { iddocument: id, del: 0 },
    include: [{ model: Stage, as: 'stage', attributes: ['candidats_idcandidats', 'direction_iddirection'] }],
  });

  if (!document) {
    throw new Error('Document non trouvé');
  }

  await assertCanReadDocumentStage(access, document.stage);

  return {
    buffer: fileStorage.readFile(document.document_path, document.document),
    filename: document.document_filename,
  };
};

/**
 * Télécharger la lettre de demande de renouvellement (soumise par le candidat)
 * @param {number} renouvellementId - ID dans renouvellement_stage
 */
const downloadLettreRenouvellement = async (renouvellementId) => {
  const renouvellement = await RenouvellementStage.findOne({
    where: { idrenouvellement: renouvellementId, del: 0 },
    attributes: ['idrenouvellement', 'lettreMotivationRenouvellement', 'lettreMotivationRenouvellement_path', 'lettreMotivationRenouvellement_filename', 'lettreMotivationRenouvellement_size'],
  });

  if (!renouvellement) {
    throw new Error('Demande de renouvellement non trouvée');
  }

  if (!renouvellement.lettreMotivationRenouvellement_path && !renouvellement.lettreMotivationRenouvellement) {
    throw new Error('Aucune lettre de renouvellement disponible pour cette demande');
  }

  return {
    buffer: fileStorage.readFile(renouvellement.lettreMotivationRenouvellement_path, renouvellement.lettreMotivationRenouvellement),
    filename: renouvellement.lettreMotivationRenouvellement_filename || `lettre_renouvellement_${renouvellementId}.pdf`,
  };
};

/**
 * Télécharger la convention du stage en cours copiée lors du renouvellement
 * @param {number} renouvellementId - ID dans renouvellement_stage
 */
const downloadConventionRenouvellement = async (renouvellementId) => {
  const renouvellement = await RenouvellementStage.findOne({
    where: { idrenouvellement: renouvellementId, del: 0 },
    attributes: ['idrenouvellement', 'stage_nouveau_idstage'],
  });

  if (!renouvellement) {
    throw new Error('Demande de renouvellement non trouvée');
  }

  // La convention du renouvellement est celle que l'admin uploade pour le nouveau stage
  const conventionDoc = await DocumentStage.findOne({
    where: { stage_idstage: renouvellement.stage_nouveau_idstage, typeDocument: 'CONVENTION', del: 0 },
    attributes: ['document', 'document_path', 'document_filename'],
  });

  if (!conventionDoc) {
    throw new Error('Aucune convention disponible pour ce renouvellement');
  }

  const buffer = fileStorage.readFile(conventionDoc.document_path, conventionDoc.document);

  if (!buffer || buffer.length === 0) {
    throw new Error('Fichier convention introuvable');
  }

  return {
    buffer,
    filename: conventionDoc.document_filename || `convention_renouvellement_${renouvellementId}.pdf`,
  };
};

// =====================================================
// RÈGLE 6 MOIS CONTINUS
// =====================================================

/**
 * Calcule la durée totale continue d'un candidat en remontant la chaîne de stages.
 * Parcourt : stage actuel → stage parent → grand-parent... jusqu'à la racine.
 * Se base sur dateDebutEffective du premier stage et dateFinEffective du dernier (ou dateFinSouhaitee).
 *
 * @param {number} candidatId
 * @param {number|null} stageParentId - ID du stage parent (null si nouveau stage)
 * @returns {object} { dureeTotaleJours, dureeTotaleMois, dateDebutChaine, dateFinChaine, dateMinRepos }
 */
const getDureeContinueCandidat = async (candidatId, stageParentId = null) => {
  if (!stageParentId) {
    // Vérifier si le candidat vient de terminer une chaîne récemment (pour le repos obligatoire)
    const dernierStageTermine = await Stage.findOne({
      where: {
        candidats_idcandidats: candidatId,
        statusStage: { [Op.in]: ['TERMINE', 'EXPIRE', 'RAPPORT_SOUMIS'] },
        stage_parent_idstage: null, // Stage racine (non-renouvellement ou premier d'une chaîne)
        dateFinEffective: { [Op.not]: null },
        del: 0,
      },
      order: [['dateFinEffective', 'DESC']],
    });

    if (!dernierStageTermine) {
      return { dureeTotaleJours: 0, dureeTotaleMois: 0, dateDebutChaine: null, dateFinChaine: null, dateMinRepos: null };
    }

    // Calculer la durée de toute la chaîne (ce stage + tous ses renouvellements)
    return calculerDureeChaine(candidatId, dernierStageTermine.idstage);
  }

  // Remonter jusqu'au stage racine de la chaîne
  return calculerDureeChaine(candidatId, stageParentId);
};

/**
 * Calcule la durée effective d'une chaîne de stages à partir d'un stage racine.
 * @param {number} candidatId
 * @param {number} stageRacineId
 */
const calculerDureeChaine = async (candidatId, stageRacineId) => {
  // Remonter jusqu'à la racine si stageRacineId est un renouvellement
  let stageRacine = await Stage.findOne({
    where: { idstage: stageRacineId, candidats_idcandidats: candidatId, del: 0 },
    attributes: ['idstage', 'stage_parent_idstage', 'dateDebutEffective', 'dateFinEffective', 'dureeStage'],
  });

  if (!stageRacine) return { dureeTotaleJours: 0, dureeTotaleMois: 0, dateDebutChaine: null, dateFinChaine: null, dateMinRepos: null };

  // Remonter jusqu'à la vraie racine
  while (stageRacine.stage_parent_idstage) {
    const parent = await Stage.findOne({
      where: { idstage: stageRacine.stage_parent_idstage, del: 0 },
      attributes: ['idstage', 'stage_parent_idstage', 'dateDebutEffective', 'dateFinEffective', 'dureeStage'],
    });
    if (!parent) break;
    stageRacine = parent;
  }

  // Date de début de la chaîne = dateDebutEffective du stage racine
  const dateDebutChaine = stageRacine.dateDebutEffective;
  if (!dateDebutChaine) {
    return { dureeTotaleJours: 0, dureeTotaleMois: 0, dateDebutChaine: null, dateFinChaine: null, dateMinRepos: null };
  }

  // Trouver le dernier stage de la chaîne (le plus récent dans la lignée)
  let dernierStage = stageRacine;
  let continuer = true;
  while (continuer) {
    const suivant = await Stage.findOne({
      where: {
        stage_parent_idstage: dernierStage.idstage,
        del: 0,
        statusStage: { [Op.in]: ['EN_ATTENTE', 'EN_COURS_DE_TRAITEMENT', 'ACCEPTE', 'EN_COURS', 'TERMINE', 'EXPIRE', 'RAPPORT_SOUMIS'] },
      },
      attributes: ['idstage', 'stage_parent_idstage', 'dateDebutEffective', 'dateFinEffective', 'dureeStage', 'statusStage'],
      order: [['createdDate', 'DESC']],
    });
    if (suivant) {
      dernierStage = suivant;
    } else {
      continuer = false;
    }
  }

  return calculerDureeEtRepos(dateDebutChaine, dernierStage.dateFinEffective);
};

/**
 * Suspensions approuvées de plusieurs stages (suivi des stages) : jours déjà suspendus (la fin a été reportée d'autant
 * à la reprise) et suspension en cours ou programmée.
 * @param {number[]} stageIds
 * @returns {Promise<Map<number, { joursSuspendus: number, active: object|null, prevue: object|null }>>}
 */
const getSuspensionsParStage = async (stageIds) => {
  const infos = new Map(stageIds.map(id => [id, { joursSuspendus: 0, active: null, prevue: null }]));
  if (stageIds.length === 0) return infos;
  const demandes = await DemandeModificationStage.findAll({
    where: { stage_idstage: { [Op.in]: stageIds }, del: 0, status: 'APPROUVEE', type: 'SUSPENSION' },
  });
  for (const d of demandes) {
    const info = infos.get(d.stage_idstage);
    if (!d.appliqueeLe) info.prevue = d;
    else if (!d.repriseLe) info.active = d;
    else if (d.dateFinAvantSuspension && d.dateDebutRetenue && d.dateRepriseRetenue) {
      info.joursSuspendus += ecartJours(dateIso(d.dateDebutRetenue), dateIso(d.dateRepriseRetenue));
    }
  }
  return infos;
};

/**
 * Récupère tous les stages EN_COURS ou SUSPENDU avec leur durée cumulée (suivi admin et agent).
 * Suspension : le décompte s'arrête (jours qu'il restera à faire à la reprise) et la fin prévue est reportée ;
 * les jours de suspension ne comptent pas dans la durée cumulée.
 * Un agent ne voit que ses directions (aucune direction : aucun stage). Sans `limit` : tous les stages.
 */
const getStagesSuivi = async (filters = {}, agentContext = null) => {
  const where = {
    statusStage: { [Op.in]: ['EN_COURS', 'SUSPENDU'] },
    del: 0,
  };
  if (agentContext && !agentContext.isSystemRole) {
    const directionIds = agentContext.agentId ? await resolveAgentDirectionIds(agentContext.agentId) : [];
    where.direction_iddirection = { [Op.in]: directionIds.length ? directionIds : [-1] };
  }

  const candidatWhere = filters.search ? {
    [Op.or]: [
      { nom: { [Op.like]: `%${filters.search}%` } },
      { prenom: { [Op.like]: `%${filters.search}%` } },
      { email: { [Op.like]: `%${filters.search}%` } },
    ],
  } : undefined;

  // Récupérer tous les stages (pour calculer le total avant pagination)
  const stages = await Stage.findAll({
    where,
    attributes: {
      exclude: ['cv', 'cnib', 'casierJudiciaire', 'lettreMotivation', 'lettreRecommandation', 'dernierDiplome'],
    },
    include: [
      {
        model: Candidat,
        as: 'candidat',
        attributes: ['idcandidats', 'nom', 'prenom', 'email', 'telephone'],
        where: candidatWhere,
        required: !!candidatWhere,
      },
    ],
    order: [['dateDebutEffective', 'ASC']],
  });

  // Précharger tous les stages des candidats concernés en une seule requête
  const candidatIds = [...new Set(stages.map(s => s.candidats_idcandidats))];
  const CHAIN_STATUSES = ['EN_ATTENTE', 'EN_COURS_DE_TRAITEMENT', 'ACCEPTE', 'EN_COURS', 'SUSPENDU', 'TERMINE', 'EXPIRE', 'RAPPORT_SOUMIS'];
  const chainStages = candidatIds.length > 0
    ? await Stage.findAll({
        where: { candidats_idcandidats: { [Op.in]: candidatIds }, del: 0, statusStage: { [Op.in]: CHAIN_STATUSES } },
        attributes: ['idstage', 'stage_parent_idstage', 'dateDebutEffective', 'dateFinEffective', 'dureeStage', 'statusStage', 'candidats_idcandidats', 'createdDate'],
      })
    : [];

  const suspensions = await getSuspensionsParStage(chainStages.map(s => s.idstage));

  // Index en mémoire pour traversal sans DB
  const stageById = {};
  const stagesByParent = {};
  for (const s of chainStages) {
    stageById[s.idstage] = s;
    if (s.stage_parent_idstage) {
      if (!stagesByParent[s.stage_parent_idstage]) stagesByParent[s.stage_parent_idstage] = [];
      stagesByParent[s.stage_parent_idstage].push(s);
    }
  }

  const calculerDurreeChaineSync = (candidatId, stageRacineId) => {
    let racine = stageById[stageRacineId];
    if (!racine || racine.candidats_idcandidats !== candidatId) {
      return { dureeTotaleJours: 0, dureeTotaleMois: 0, dateDebutChaine: null, dateFinChaine: null, dateMinRepos: null };
    }
    // Remonter à la vraie racine
    while (racine.stage_parent_idstage && stageById[racine.stage_parent_idstage]) {
      racine = stageById[racine.stage_parent_idstage];
    }
    if (!racine.dateDebutEffective) {
      return { dureeTotaleJours: 0, dureeTotaleMois: 0, dateDebutChaine: null, dateFinChaine: null, dateMinRepos: null };
    }
    // Descendre jusqu'au dernier maillon (les jours de suspension ne sont pas des jours de stage)
    let dernier = racine;
    let joursSuspendus = suspensions.get(racine.idstage).joursSuspendus;
    while (true) {
      const enfants = stagesByParent[dernier.idstage];
      if (!enfants || !enfants.length) break;
      dernier = enfants.sort((a, b) => new Date(b.createdDate) - new Date(a.createdDate))[0];
      joursSuspendus += suspensions.get(dernier.idstage).joursSuspendus;
    }
    const duree = calculerDureeEtRepos(racine.dateDebutEffective, dernier.dateFinEffective);
    return { ...duree, dureeTotaleJours: Math.max(0, duree.dureeTotaleJours - joursSuspendus) };
  };

  // Pour chaque stage, calculer la durée cumulée de la chaîne
  const allItems = stages.map((stage) => {
    const stageJson = stage.toJSON();

    // Trouver l'ID de la racine de la chaîne
    const rootId = stageJson.stage_parent_idstage || stageJson.idstage;
    const dureeInfo = calculerDurreeChaineSync(stageJson.candidats_idcandidats, rootId);

    // Calculer les jours restants du stage actuel
    let joursRestants = null;
    if (stageJson.dateFinEffective) {
      const dateFin = new Date(stageJson.dateFinEffective);
      const aujourd = new Date();
      joursRestants = Math.ceil((dateFin - aujourd) / (1000 * 60 * 60 * 24));
    }

    // Suspendu : décompte arrêté au début de la suspension, fin reportée de sa durée (même calcul qu'à la reprise)
    const suspendu = stageJson.statusStage === 'SUSPENDU';
    const { joursSuspendus, active, prevue } = suspensions.get(stageJson.idstage)
      || { joursSuspendus: 0, active: null, prevue: null };
    const suspension = suspendu ? active : prevue;
    let dateFinPrevue = stageJson.dateFinEffective;
    if (suspension) {
      const finAvant = dateIso(suspension.dateFinAvantSuspension) || dateIso(stageJson.dateFinEffective);
      const debut = dateIso(suspension.dateDebutRetenue);
      const reprise = dateIso(suspension.dateRepriseRetenue);
      // Approuvée avant le circuit du 2026-12-27 : pas de date de reprise, donc pas de nouvelle fin connue
      dateFinPrevue = finAvant && debut && reprise ? ajouterJours(finAvant, ecartJours(debut, reprise)) : null;
      if (suspendu) joursRestants = finAvant && debut ? Math.max(0, ecartJours(debut, finAvant)) : null;
    } else if (suspendu) {
      // Ancien stage suspendu sans dates : décompte et fin inconnus
      joursRestants = null;
      dateFinPrevue = null;
    }

    // Calculer les mois déjà consommés dans la chaîne
    const moisConsommes = dureeInfo.dureeTotaleJours > 0
      ? Math.round((dureeInfo.dureeTotaleJours / 30.44) * 10) / 10
      : 0;

    return {
      idstage: stageJson.idstage,
      candidat: stageJson.candidat,
      typeStage: stageJson.typeStage,
      domaineStage: stageJson.domaineStage,
      dureeStage: stageJson.dureeStage,
      dateDebutEffective: stageJson.dateDebutEffective,
      dateFinEffective: stageJson.dateFinEffective,
      estRenouvellement: stageJson.estRenouvellement,
      stage_parent_idstage: stageJson.stage_parent_idstage,
      // Infos cumul chaîne
      dateDebutChaine: dureeInfo.dateDebutChaine,
      moisConsommes,
      moisRestantsAvantLimit: Math.max(0, Math.round((6 - moisConsommes) * 10) / 10),
      renouvellementPossible: moisConsommes < 6,
      joursRestants,
      // Suspension en cours (suspendu) ou programmée, et jours déjà suspendus avant
      suspendu,
      suspension: suspension
        ? { dateDebut: suspension.dateDebutRetenue, dateReprise: suspension.dateRepriseRetenue }
        : null,
      joursSuspendus,
      dateFinPrevue,
    };
  });

  // Pagination
  const page = parseInt(filters.page) || 1;
  const total = allItems.length;
  const limit = parseInt(filters.limit) || total || 1;
  const totalPages = Math.ceil(total / limit) || 1;
  const offset = (page - 1) * limit;
  const items = allItems.slice(offset, offset + limit);

  return {
    items,
    total,
    totalSuspendus: allItems.filter(s => s.suspendu).length,
    page,
    totalPages,
    limit,
  };
};

/**
 * Modifier les informations d'un stage (dates effectives, commentaire)
 * Requiert permission MODIFIER sur STAGE
 * NB : ne touche jamais à direction_iddirection/service_idservice — voir transfererStage()
 * pour le changement de direction, qui requiert sa propre permission + vérification
 * de propriété de la direction d'origine.
 */
const updateStage = async (stageId, data, agentContext = null) => {
  const stage = await Stage.findOne({ where: { idstage: stageId, del: 0 } });
  if (!stage) throw new Error('Stage non trouvé');

  // Un agent (permission MODIFIER) ne modifie que les stages de sa direction
  await assertAgentOwnsDirection(agentContext, stage.direction_iddirection);

  const updates = {};
  if (data.commentaireAdmin !== undefined)    updates.commentaireAdmin    = data.commentaireAdmin || null;
  if (data.dureeStage !== undefined)          updates.dureeStage          = data.dureeStage;

  // Durée effective à utiliser pour le recalcul de la date de fin : celle qu'on vient
  // de définir si elle est fournie dans cette requête, sinon celle déjà enregistrée.
  const dureeAUtiliser = data.dureeStage !== undefined ? data.dureeStage : stage.dureeStage;

  if (data.dateDebutEffective !== undefined) {
    updates.dateDebutEffective = data.dateDebutEffective || null;
    // Correction de la date de début (et/ou de la durée) : recalculer automatiquement
    // la date de fin, sauf si l'appelant fournit explicitement une nouvelle date de fin.
    if (data.dateFinEffective === undefined && data.dateDebutEffective && dureeAUtiliser) {
      updates.dateFinEffective = calculerDateFin(data.dateDebutEffective, dureeAUtiliser);
    }
  } else if (data.dureeStage !== undefined && data.dateFinEffective === undefined && stage.dateDebutEffective) {
    // Seule la durée change (pas la date de début) : recalculer la date de fin
    // à partir de la date de début déjà enregistrée.
    updates.dateFinEffective = calculerDateFin(stage.dateDebutEffective, data.dureeStage);
  }
  if (data.dateFinEffective !== undefined)    updates.dateFinEffective    = data.dateFinEffective || null;

  // Affectation direction/service — réservée aux rôles système (ADMIN, AGENT_RH...).
  // Un agent disposant simplement de la permission MODIFIER ne doit pas pouvoir
  // déplacer un stage vers une autre direction par ce biais (voir transfererStage
  // pour le flux normal, avec vérification de propriété de la direction d'origine).
  if (data.direction_iddirection !== undefined || data.service_idservice !== undefined) {
    if (!agentContext || !agentContext.isSystemRole || agentContext.accesGlobalModifier) {
      throw new Error('Action non autorisée');
    }
    if (data.direction_iddirection !== undefined) {
      updates.direction_iddirection = data.direction_iddirection || null;
    }
    if (data.service_idservice !== undefined) {
      updates.service_idservice = data.service_idservice || null;
    }
  }

  await stage.update(updates);

  // Si on vient de modifier une date, vérifier immédiatement si le statut doit suivre
  // (ACCEPTE → EN_COURS si la date de début est atteinte, EN_COURS → EXPIRE si la date
  // de fin est dépassée) — sans attendre le prochain passage du cron (toutes les 60 min).
  if (updates.dateDebutEffective !== undefined || updates.dateFinEffective !== undefined) {
    const { activerStagesAcceptes, expirerStagesEnCours } = require('../jobs/stageStatusJob');
    await activerStagesAcceptes();
    await expirerStagesEnCours();

    // Cas particulier : le stage est EXPIRE à cause d'une erreur de date corrigée ici.
    // Les jobs ci-dessus ne traitent pas EXPIRE. On recalcule le statut correct
    // selon les nouvelles dates.
    const stageActualise = await stage.reload();
    if (stageActualise.statusStage === 'EXPIRE') {
      const today = new Date();
      today.setHours(0, 0, 0, 0);
      const debut = stageActualise.dateDebutEffective ? new Date(stageActualise.dateDebutEffective) : null;
      const fin   = stageActualise.dateFinEffective   ? new Date(stageActualise.dateFinEffective)   : null;

      let nouveauStatut = null;
      if (debut && fin) {
        if (fin < today) {
          // Toujours expiré après correction — on ne touche pas
        } else if (debut <= today) {
          nouveauStatut = 'EN_COURS';
        } else {
          nouveauStatut = 'ACCEPTE';
        }
      }
      if (nouveauStatut) {
        await stage.update({ statusStage: nouveauStatut, lastmodifiedDate: new Date() });
      }
    }
  }

  return stage.reload();
};

// Statuts pour lesquels un transfert de direction n'a plus de sens : la demande a déjà
// été rejetée/annulée, ou le stage a déjà commencé (EN_COURS), s'est terminé (TERMINE)
// ou est suspendu en cours de route (SUSPENDU).
const STATUTS_NON_TRANSFERABLES = ['REJETE', 'EN_COURS', 'TERMINE', 'ANNULE', 'SUSPENDU'];

/**
 * Transférer un stage vers une autre direction.
 * Requiert permission TRANSFERER sur STAGE, et que l'agent possède la direction
 * D'ORIGINE du stage (sauf rôle système/lecture-globale avec accès global — voir
 * agentContext.isSystemRole). Le service rattaché à l'ancienne direction n'a plus
 * de sens dans la nouvelle direction : il est donc réinitialisé.
 * Impossible si le stage est rejeté, annulé, ou a déjà commencé/terminé.
 */
const transfererStage = async (stageId, newDirectionId, agentContext) => {
  const stage = await Stage.findOne({ where: { idstage: stageId, del: 0 } });
  if (!stage) throw new Error('Stage non trouvé');

  await assertAgentOwnsDirection(agentContext, stage.direction_iddirection);

  if (STATUTS_NON_TRANSFERABLES.includes(stage.statusStage)) {
    throw new Error(`Ce stage ne peut pas être transféré (statut actuel : ${stage.statusStage})`);
  }

  if (stage.direction_iddirection === newDirectionId) {
    throw new Error('Ce stage est déjà rattaché à cette direction');
  }

  const directionExists = await Direction.findOne({ where: { iddirection: newDirectionId, del: 0 } });
  if (!directionExists) throw new Error('Direction non trouvée');

  await stage.update({
    direction_iddirection: newDirectionId,
    service_idservice: null,
    lastmodifiedDate: new Date(),
  });

  // Prévenir la nouvelle direction — en arrière-plan, ne doit pas faire attendre la réponse HTTP
  (async () => {
    try {
      const candidat = await Candidat.findByPk(stage.candidats_idcandidats, { attributes: ['nom', 'prenom'] });
      if (candidat) await notifService.onStageTransfere(candidat, stage, directionExists);
    } catch (e) {
      console.error('❌ Notification transfert stage:', e.message);
    }
  })();

  return stage.reload();
};

/**
 * Supprimer un stage (soft delete : del = 1)
 * Requiert permission SUPPRIMER sur STAGE
 */
const deleteStage = async (stageId, auteur = 'Admin') => {
  const stage = await Stage.findOne({ where: { idstage: stageId, del: 0 } });
  if (!stage) throw new Error('Stage non trouvé');

  // Possible à tout statut. Les renouvellements issus de ce stage (toute la suite de la chaîne)
  // sont supprimés avec lui : sans leur stage d'origine, ils seraient orphelins.
  const ids = [stage.idstage];
  for (let niveau = [stage.idstage]; niveau.length;) {
    const enfants = await Stage.findAll({
      where: { stage_parent_idstage: { [Op.in]: niveau }, del: 0 },
      attributes: ['idstage'],
      raw: true,
    });
    niveau = enfants.map(e => e.idstage).filter(id => !ids.includes(id));
    ids.push(...niveau);
  }

  await sequelize.transaction(async (transaction) => {
    await Stage.update({ del: 1 }, { where: { idstage: { [Op.in]: ids } }, transaction });
    // La demande de renouvellement qui a créé ce stage (et celles de la suite) : supprimées aussi,
    // ce qui rend de nouveau possible le renouvellement du stage précédent.
    await RenouvellementStage.update(
      { del: 1, deletedBy: auteur, deletedDate: new Date() },
      { where: { stage_nouveau_idstage: { [Op.in]: ids }, del: 0 }, transaction },
    );
  });
  return { deleted: true, stagesSupprimes: ids.length };
};

/**
 * Suppression définitive d'un stage et de toutes ses données liées.
 * Réservé aux administrateurs — irréversible.
 */
const hardDeleteStage = async (stageId) => {
  const stage = await Stage.findOne({ where: { idstage: stageId } });
  if (!stage) throw new Error('Stage non trouvé');

  // Supprimer toutes les données liées avant le stage lui-même
  await AutorisationRenouvellementStage.destroy({ where: { stage_idstage: stageId } });
  await DemandeModificationStage.destroy({ where: { stage_idstage: stageId } });

  // Documents liés au rapport du stage
  const rapport = await RapportStage.findOne({ where: { stage_idstage: stageId } });
  if (rapport) {
    await DocumentStage.destroy({ where: { rapport_stage_idrapport: rapport.idrapport } });
    await rapport.destroy();
  }

  // Documents liés directement au stage
  await DocumentStage.destroy({ where: { stage_idstage: stageId } });

  // Renouvellements (stageActuel ou stageNouveau)
  await RenouvellementStage.destroy({
    where: {
      [Op.or]: [
        { stage_actuel_idstage: stageId },
        { stage_nouveau_idstage: stageId },
      ],
    },
  });

  // Stages enfants (issus de renouvellements) — on délie le lien parent
  await Stage.update({ stage_parent_idstage: null }, { where: { stage_parent_idstage: stageId } });

  // Suppression définitive du stage
  await stage.destroy();
  return { deleted: true };
};

// =====================================================
// APPROBATION DE STAGE
// =====================================================

/**
 * Approuver un stage (passe de EN_ATTENTE à PROGRAMMATION_EN_COURS)
 * @param {number} stageId
 * @param {string} agentUsername
 */
const approuverStage = async (stageId, agentUsername, agentContext = null, dateDebutProposee = null, nomMaitreStage = null) => {
  const stage = await Stage.findOne({
    where: { idstage: stageId, del: 0 },
    include: [
      { model: Direction, as: 'direction', required: false },
      { model: Candidat, as: 'candidat', attributes: ['idcandidats', 'nom', 'prenom'] },
    ],
  });

  if (!stage) {
    throw new Error('Stage non trouvé');
  }

  await assertAgentOwnsDirection(agentContext, stage.direction_iddirection);

  // La demande passe automatiquement « En traitement » une heure après son dépôt (stageStatusJob)
  if (!['EN_ATTENTE', 'EN_COURS_DE_TRAITEMENT'].includes(stage.statusStage)) {
    throw new Error(`Le stage ne peut pas être approuvé (statut actuel : ${stage.statusStage})`);
  }

  await stage.update({
    statusStage: 'PROGRAMMATION_EN_COURS',
    dateDebutProposee: dateDebutProposee || null,
    nomMaitreStage: nomMaitreStage || null,
    dateApprobation: new Date(),
    lastmodifiedDate: new Date(),
  });

  notifierCandidat(stage.candidats_idcandidats, 'STAGE_APPROUVE', 'Demande de stage approuvée ✓',
    `Votre demande de stage (${stage.domaineStage}) est approuvée : elle est en cours de programmation.`);

  return stage.reload();
};

/**
 * Ramener une demande « En cours de programmation » au statut « En traitement » (ADMIN seul, 2026-11-17) :
 * l'approbation est annulée (date proposée et maître de stage effacés) ; la demande peut être de nouveau
 * approuvée, rejetée ou transférée. Une demande de renouvellement passe par « Annuler l'approbation » du renouvellement.
 */
const annulerApprobationStage = async (stageId) => {
  const stage = await Stage.findOne({ where: { idstage: stageId, del: 0 } });
  if (!stage) throw new Error('Stage non trouvé');
  if (stage.stage_parent_idstage) {
    throw new Error('Pour un renouvellement, utilisez « Annuler l\'approbation » dans l\'écran Renouvellements');
  }
  if (stage.statusStage !== 'PROGRAMMATION_EN_COURS') {
    throw new Error(`Seule une demande « En cours de programmation » peut revenir « En traitement » (statut actuel : ${stage.statusStage})`);
  }
  const convention = await DocumentStage.count({ where: { stage_idstage: stageId, typeDocument: 'CONVENTION', del: 0 } });
  if (convention) throw new Error('Une convention est déjà jointe à cette demande : elle ne peut plus revenir « En traitement »');

  await stage.update({
    statusStage: 'EN_COURS_DE_TRAITEMENT',
    dateDebutProposee: null,
    nomMaitreStage: null,
    dateApprobation: null,
    lastmodifiedDate: new Date(),
  });

  notifierCandidat(stage.candidats_idcandidats, 'STAGE_EN_TRAITEMENT', 'Demande de stage de nouveau en traitement',
    `Votre demande de stage (${stage.domaineStage}) est de nouveau en cours de traitement.`);

  return stage.reload();
};

// =====================================================
// DEMANDES DE MODIFICATION (SUSPENSION / ANNULATION)
// =====================================================

// ─── Suspension / annulation : dates ───────────────────────────────────────
// Dates « AAAA-MM-JJ » (DATEONLY), calculées en UTC pour éviter les décalages d'heure.
const dateIso = (d) => {
  if (!d) return null;
  if (typeof d === 'string') return d.slice(0, 10);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const aujourdhuiIso = () => dateIso(new Date());
const ajouterJours = (iso, n) => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const ecartJours = (debutIso, finIso) =>
  Math.round((new Date(`${finIso}T00:00:00Z`) - new Date(`${debutIso}T00:00:00Z`)) / 86400000);
/** Fin du stage après une suspension : fin d'avant la suspension + jours suspendus ; null pour une annulation. */
const finStageReportee = (demande, stage) => {
  const fin = dateIso(demande.dateFinAvantSuspension) || dateIso(stage?.dateFinEffective);
  const debut = dateIso(demande.dateDebutRetenue);
  const reprise = dateIso(demande.dateRepriseRetenue);
  return demande.type === 'SUSPENSION' && fin && debut && reprise ? ajouterJours(fin, ecartJours(debut, reprise)) : null;
};
const dateFr = (iso) => (iso ? String(iso).slice(0, 10).split('-').reverse().join('/') : '—');

const LIEN_CANDIDAT_STAGES = () => `${process.env.FRONTEND_URL || 'http://localhost:4200'}/dashboard/candidat/mes-stages`;

/** Renouvellement en cours ou à venir sur ce stage (bloque une suspension : ses dates suivent la fin du stage). */
const renouvellementActif = (stageId) => Stage.findOne({
  where: {
    stage_parent_idstage: stageId,
    del: 0,
    statusStage: { [Op.notIn]: ['REJETE', 'ANNULE'] },
  },
  attributes: ['idstage'],
});

/**
 * Contrôle des dates d'une suspension / annulation par rapport au stage.
 * - début : dans la période du stage (au plus tôt son début, au plus tard sa fin) ;
 * - suspension : reprise après le début de la suspension.
 */
const verifierDatesModification = (stage, type, debut, reprise) => {
  if (!debut) throw new Error('La date de début est requise');
  const debutStage = dateIso(stage.dateDebutEffective);
  const finStage = dateIso(stage.dateFinEffective);
  if (debutStage && debut < debutStage) {
    throw new Error(`La date de début ne peut pas précéder le début du stage (${dateFr(debutStage)})`);
  }
  if (finStage && debut > finStage) {
    throw new Error(`La date de début doit être au plus tard la fin du stage (${dateFr(finStage)})`);
  }
  if (type === 'SUSPENSION') {
    if (!reprise) throw new Error('La date de reprise est requise pour une suspension');
    if (reprise <= debut) throw new Error('La date de reprise doit être postérieure au début de la suspension');
  }
};

/**
 * Créer une demande de modification de stage (suspension ou annulation)
 * @param {number} candidatId
 * @param {number} stageId
 * @param {object} data - { type, motif, dateDebut, dateReprise? }
 */
const createDemandeModification = async (candidatId, stageId, data, files = {}) => {
  const stage = await Stage.findOne({
    where: { idstage: stageId, candidats_idcandidats: candidatId, del: 0 },
    include: [{ model: Candidat, as: 'candidat', attributes: ['idcandidats', 'nom', 'prenom', 'email'] }],
  });

  if (!stage) {
    throw new Error('Stage non trouvé ou ne vous appartient pas');
  }

  if (data.type === 'SUSPENSION') {
    if (stage.statusStage !== 'EN_COURS') {
      throw new Error('Une demande de suspension n\'est possible que pour un stage EN_COURS');
    }
    if (await renouvellementActif(stage.idstage)) {
      throw new Error('Ce stage a déjà un renouvellement : la suspension n\'est plus possible. Contactez la DRH.');
    }
    const suspensionApprouvee = await DemandeModificationStage.findOne({
      where: { stage_idstage: stage.idstage, del: 0, type: 'SUSPENSION', status: 'APPROUVEE', repriseLe: null },
      attributes: ['id'],
    });
    if (suspensionApprouvee) {
      throw new Error('Une suspension de ce stage est déjà approuvée');
    }
  } else if (data.type === 'ANNULATION') {
    if (!['EN_COURS', 'SUSPENDU'].includes(stage.statusStage)) {
      throw new Error('Une demande d\'annulation n\'est possible que pour un stage EN_COURS ou SUSPENDU');
    }
  }

  const debut = dateIso(data.dateDebut);
  const reprise = data.type === 'SUSPENSION' ? dateIso(data.dateReprise) : null;
  if (!debut) throw new Error('La date de début est requise');
  if (debut < aujourdhuiIso()) throw new Error('La date de début ne peut pas être dans le passé');
  verifierDatesModification(stage, data.type, debut, reprise);

  const lettreManuscriteFile = files?.lettreManuscrite?.[0];
  if (!lettreManuscriteFile) throw new Error('La demande manuscrite est requise');

  const existingDemande = await DemandeModificationStage.findOne({
    where: { stage_idstage: stageId, status: 'EN_ATTENTE', del: 0 },
  });

  if (existingDemande) {
    throw new Error('Une demande de modification est déjà en attente pour ce stage');
  }

  const lettreManuscritePath = fileStorage.saveFile(
    lettreManuscriteFile.buffer, lettreManuscriteFile.originalname, 'stages/modifications'
  );

  const demande = await DemandeModificationStage.create({
    stage_idstage: stageId,
    candidat_id: candidatId,
    type: data.type,
    motif: data.motif,
    dateDebut: debut,
    dateReprise: reprise,
    lettreManuscrite_filename: lettreManuscriteFile.originalname,
    lettreManuscrite_path: lettreManuscritePath,
    status: 'EN_ATTENTE',
  });

  Promise.resolve()
    .then(() => notifService.onDemandeModificationStage(demande, stage, stage.candidat))
    .catch(e => console.error('❌ Notification demande de modification:', e.message));

  return demande;
};

/**
 * Annuler (retirer) sa propre demande de modification, tant qu'elle n'a pas
 * encore été traitée par un agent.
 * @param {number} candidatId
 * @param {number} demandeId
 */
const annulerDemandeModification = async (candidatId, demandeId) => {
  const demande = await DemandeModificationStage.findOne({
    where: { id: demandeId, del: 0 },
  });

  if (!demande) throw new Error('Demande de modification non trouvée');
  if (demande.candidat_id !== candidatId) throw new Error('Action non autorisée');
  if (demande.status !== 'EN_ATTENTE') {
    throw new Error('Seules les demandes en attente peuvent être annulées');
  }

  await demande.update({ del: 1 });

  return demande;
};

/**
 * Lire un fichier joint d'une demande de modification (justification ou lettreManuscrite)
 * @param {number} demandeId
 * @param {'justification'|'lettreManuscrite'} field
 * @returns {{ buffer: Buffer, filename: string, mimetype: string }}
 */
const getDemandeModificationFichier = async (demandeId, field) => {
  const demande = await DemandeModificationStage.findOne({
    where: { id: demandeId, del: 0 },
  });
  if (!demande) throw new Error('Demande de modification non trouvée');

  const relPath  = demande[`${field}_path`];
  const filename = demande[`${field}_filename`];
  if (!relPath) throw new Error('Aucun fichier joint pour ce type');

  const buffer = fileStorage.readFile(relPath, null);
  if (!buffer || buffer.length === 0) throw new Error('Fichier introuvable sur le serveur');

  // Déduire le type MIME depuis l'extension
  const ext = (filename || relPath).split('.').pop().toLowerCase();
  const mimeMap = { pdf: 'application/pdf', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };
  const mimetype = mimeMap[ext] || 'application/octet-stream';

  return { buffer, filename: filename || `fichier.${ext}`, mimetype };
};

/**
 * Obtenir les demandes de modification avec filtres.
 * Un agent sans lecture globale ne voit que les demandes de ses directions.
 * @param {object} filters - { status, type }
 * @param {{ agentId?: number, isSystemRole?: boolean }|null} agentContext
 */
const getAllDemandesModification = async (filters = {}, agentContext = null) => {
  const where = { del: 0 };
  if (filters.status) where.status = filters.status;
  if (filters.type) where.type = filters.type;

  const whereStage = {};
  if (agentContext && !agentContext.isSystemRole) {
    const directionIds = agentContext.agentId ? await resolveAgentDirectionIds(agentContext.agentId) : [];
    whereStage.direction_iddirection = { [Op.in]: directionIds.length ? directionIds : [-1] };
  }

  return await DemandeModificationStage.findAll({
    where,
    attributes: { exclude: ['justification_path', 'lettreManuscrite_path'] },
    include: [
      {
        model: Stage,
        as: 'stage',
        where: whereStage,
        attributes: [
          'idstage', 'typeStage', 'niveau', 'domaineStage', 'dureeStage', 'statusStage',
          'dateDebutEffective', 'dateFinEffective', 'direction_iddirection', 'stage_parent_idstage',
        ],
        include: [
          {
            model: Direction,
            as: 'direction',
            attributes: ['iddirection', 'nom', 'accronyme'],
            required: false,
          },
        ],
      },
      {
        model: Candidat,
        as: 'candidat',
        attributes: ['idcandidats', 'nom', 'prenom', 'email', 'telephone'],
      },
    ],
    order: [['createdDate', 'DESC']],
  });
};

/**
 * Appliquer au stage une demande approuvée dont la date de début est arrivée :
 * SUSPENSION → SUSPENDU (ancienne fin gardée), ANNULATION → ANNULE.
 * @returns {boolean} true si le stage a changé
 */
const appliquerDemandeModification = async (demande, { notifier = true } = {}) => {
  const stage = demande.stage || await Stage.findByPk(demande.stage_idstage);
  const maintenant = new Date();
  if (!stage || stage.del) {
    await demande.update({ appliqueeLe: maintenant, repriseLe: demande.type === 'SUSPENSION' ? maintenant : null });
    return false;
  }

  if (demande.type === 'SUSPENSION') {
    if (stage.statusStage !== 'EN_COURS') {
      // Stage fini ou annulé entre-temps : la suspension n'a plus d'objet
      await demande.update({ appliqueeLe: maintenant, repriseLe: maintenant });
      return false;
    }
    await demande.update({ appliqueeLe: maintenant, dateFinAvantSuspension: dateIso(stage.dateFinEffective) });
    await stage.update({ statusStage: 'SUSPENDU', lastmodifiedDate: maintenant });
  } else {
    await demande.update({ appliqueeLe: maintenant });
    if (!['EN_COURS', 'SUSPENDU', 'ACCEPTE'].includes(stage.statusStage)) return false;
    await stage.update({ statusStage: 'ANNULE', lastmodifiedDate: maintenant });
  }

  if (notifier) {
    const suspension = demande.type === 'SUSPENSION';
    await inappService.push({
      recipientType: 'CANDIDAT',
      recipientId: stage.candidats_idcandidats,
      type: suspension ? 'STAGE_SUSPENDU' : 'STAGE_ANNULE',
      titre: suspension ? 'Votre stage est suspendu' : 'Votre stage est annulé',
      message: suspension
        ? `Votre stage (${stage.domaineStage}) est suspendu. Reprise prévue le ${dateFr(demande.dateRepriseRetenue)}.`
        : `Votre stage (${stage.domaineStage}) est annulé à compter du ${dateFr(demande.dateDebutRetenue)}.`,
      link: LIEN_CANDIDAT_STAGES(),
    });
  }
  return true;
};

/**
 * Reprise d'un stage suspendu : EN_COURS et fin reportée de la durée de la suspension
 * (jours entre le début retenu et la reprise retenue).
 */
const reprendreStageSuspendu = async (demande) => {
  const stage = demande.stage || await Stage.findByPk(demande.stage_idstage);
  const maintenant = new Date();
  if (!stage || stage.del || stage.statusStage !== 'SUSPENDU') {
    await demande.update({ repriseLe: maintenant });
    return false;
  }

  const nouvelleFin = finStageReportee(demande, stage);

  await demande.update({ repriseLe: maintenant });
  await stage.update({
    statusStage: 'EN_COURS',
    ...(nouvelleFin ? { dateFinEffective: nouvelleFin } : {}),
    lastmodifiedDate: maintenant,
  });

  await inappService.push({
    recipientType: 'CANDIDAT',
    recipientId: stage.candidats_idcandidats,
    type: 'STAGE_REPRIS',
    titre: 'Reprise de votre stage',
    message: `Votre stage (${stage.domaineStage}) reprend.${nouvelleFin ? ` Nouvelle date de fin : ${dateFr(nouvelleFin)}.` : ''}`,
    link: LIEN_CANDIDAT_STAGES(),
  });
  return true;
};

/**
 * Job : applique les suspensions / annulations approuvées dont la date est arrivée,
 * puis reprend les stages dont la date de reprise est arrivée.
 * @returns {{ appliquees: number, reprises: number }}
 */
const traiterDemandesModificationProgrammees = async () => {
  const today = aujourdhuiIso();
  let appliquees = 0;
  let reprises = 0;

  const aAppliquer = await DemandeModificationStage.findAll({
    where: { del: 0, status: 'APPROUVEE', appliqueeLe: null, dateDebutRetenue: { [Op.lte]: today } },
    include: [{ model: Stage, as: 'stage' }],
  });
  for (const d of aAppliquer) {
    if (await appliquerDemandeModification(d)) appliquees += 1;
  }

  const aReprendre = await DemandeModificationStage.findAll({
    where: {
      del: 0, status: 'APPROUVEE', type: 'SUSPENSION',
      appliqueeLe: { [Op.ne]: null }, repriseLe: null, dateRepriseRetenue: { [Op.lte]: today },
    },
    include: [{ model: Stage, as: 'stage' }],
  });
  for (const d of aReprendre) {
    if (await reprendreStageSuspendu(d)) reprises += 1;
  }

  return { appliquees, reprises };
};

/**
 * Décider une demande de modification (approuver ou rejeter) — agents RH et admin
 * (le contrôleur vérifie le droit de décider). L'agent peut retenir d'autres dates que
 * celles demandées. Approuvée et date de début arrivée : appliquée tout de suite ;
 * sinon le job l'applique à la date.
 * @param {number} demandeId
 * @param {object} data - { status, reponse_drh, dateDebutRetenue?, dateRepriseRetenue? }
 * @param {string} agentUsername
 */
const evaluerDemandeModification = async (demandeId, data, agentUsername, agentContext = null) => {
  const demande = await DemandeModificationStage.findOne({
    where: { id: demandeId, del: 0 },
    include: [
      { model: Stage, as: 'stage' },
      { model: Candidat, as: 'candidat', attributes: ['idcandidats', 'nom', 'prenom', 'email'] },
    ],
  });

  if (!demande) {
    throw new Error('Demande de modification non trouvée');
  }

  await assertAgentOwnsDirection(agentContext, demande.stage?.direction_iddirection);

  if (demande.status !== 'EN_ATTENTE') {
    throw new Error('La demande a déjà été traitée');
  }

  const approuvee = data.status === 'APPROUVEE';
  const motif = (data.reponse_drh || '').trim();
  if (!approuvee && !motif) {
    throw new Error('Le motif du rejet est requis');
  }

  let debut = null;
  let reprise = null;
  if (approuvee) {
    const stage = demande.stage;
    const statutsPossibles = demande.type === 'SUSPENSION' ? ['EN_COURS'] : ['EN_COURS', 'SUSPENDU'];
    if (!stage || !statutsPossibles.includes(stage.statusStage)) {
      throw new Error('Le stage n\'est plus dans un statut qui permet cette demande');
    }
    if (demande.type === 'SUSPENSION' && await renouvellementActif(stage.idstage)) {
      throw new Error('Ce stage a déjà un renouvellement : la suspension n\'est plus possible');
    }
    debut = dateIso(data.dateDebutRetenue) || dateIso(demande.dateDebut);
    reprise = demande.type === 'SUSPENSION'
      ? (dateIso(data.dateRepriseRetenue) || dateIso(demande.dateReprise))
      : null;
    verifierDatesModification(stage, demande.type, debut, reprise);
  }

  await demande.update({
    status: data.status,
    reponse_drh: motif || null,
    dateDebutRetenue: debut,
    dateRepriseRetenue: reprise,
    processedDate: new Date(),
    processedBy: agentUsername,
  });

  if (approuvee && debut <= aujourdhuiIso()) {
    await appliquerDemandeModification(demande, { notifier: false });
  }

  Promise.resolve()
    .then(() => notifService.onDemandeModificationDecidee(demande, demande.stage, demande.candidat))
    .catch(e => console.error('❌ Notification décision de modification:', e.message));

  return demande.reload();
};

// =====================================================
// AUTORISATION DE RENOUVELLEMENT (ADMIN → CANDIDAT)
// =====================================================

/**
 * L'administrateur accorde une fenêtre de 7 jours au candidat pour soumettre
 * une demande de renouvellement sur un stage TERMINE ou EXPIRE.
 * Une nouvelle autorisation remplace toute autorisation précédente (active ou non).
 */
const autoriserRenouvellementStage = async (stageId, agentId) => {
  const inapp = require('./inapp.service');

  const stage = await Stage.findOne({
    where: { idstage: stageId, del: 0 },
    include: [{ model: Candidat, as: 'candidat', attributes: ['idcandidats', 'nom', 'prenom'] }],
  });

  if (!stage) throw new Error('Stage non trouvé');

  if (!['TERMINE', 'EXPIRE'].includes(stage.statusStage)) {
    throw new Error('L\'autorisation de renouvellement n\'est possible que pour un stage terminé ou expiré');
  }

  // Un stage ne se renouvelle qu'une fois : la suite de la chaîne part du dernier renouvellement
  const dejaRenouvele = await Stage.findOne({ where: { stage_parent_idstage: stageId, del: 0 }, attributes: ['idstage'] });
  if (dejaRenouvele) {
    throw new Error('Ce stage a déjà un renouvellement : accordez l\'autorisation sur le dernier renouvellement (écran Renouvellements).');
  }

  // Marquer toute autorisation précédente comme supprimée (del=1) avant d'en créer une nouvelle
  await AutorisationRenouvellementStage.update(
    { del: 1 },
    { where: { stage_idstage: stageId, del: 0 } }
  );

  const expiresAt = new Date();
  expiresAt.setDate(expiresAt.getDate() + 7);

  const autorisation = await AutorisationRenouvellementStage.create({
    stage_idstage: stageId,
    autorisePar: agentId,
    expiresAt,
    usedAt: null,
    del: 0,
  });

  // Notifier le candidat
  const candidatId = stage.candidat?.idcandidats;
  if (candidatId) {
    const expireStr = expiresAt.toLocaleDateString('fr-FR', { day: '2-digit', month: 'long', year: 'numeric' });
    await inapp.push({
      recipientType: 'CANDIDAT',
      recipientId: candidatId,
      type: 'STAGE',
      titre: 'Renouvellement autorisé',
      message: `Un administrateur vous a accordé l'autorisation de demander le renouvellement de votre stage. Cette autorisation expire le ${expireStr}.`,
      link: '/candidat/stages',
    });
  }

  // Le candidat est joint pour permettre au contrôleur d'enrichir le journal
  // d'audit (qui/quoi), sans changer la forme des champs déjà utilisés par le
  // frontend (id, expiresAt, etc.).
  return { ...autorisation.toJSON(), candidat: stage.candidat };
};

/**
 * Autoriser le candidat à soumettre son rapport avant la fin du dernier stage de la chaîne
 * (même principe que l'autorisation de renouvellement : fenêtre de 7 jours).
 * L'autorisation est portée par le stage racine de la chaîne (un seul rapport par chaîne).
 */
const autoriserRapportStage = async (stageId, agentId, agentContext = null) => {
  const inapp = require('./inapp.service');

  let racine = await Stage.findOne({
    where: { idstage: stageId, del: 0 },
    include: [{ model: Candidat, as: 'candidat', attributes: ['idcandidats', 'nom', 'prenom'] }],
  });
  if (!racine) throw new Error('Stage non trouvé');
  while (racine.stage_parent_idstage) {
    const parent = await Stage.findOne({
      where: { idstage: racine.stage_parent_idstage, del: 0 },
      include: [{ model: Candidat, as: 'candidat', attributes: ['idcandidats', 'nom', 'prenom'] }],
    });
    if (!parent) break;
    racine = parent;
  }

  await assertAgentOwnsDirection(agentContext, racine.direction_iddirection);

  const rapport = await RapportStage.findOne({ where: { stage_idstage: racine.idstage, del: 0 } });
  if (rapport) throw new Error('Le rapport de ce stage a déjà été soumis');
  if (!['ACCEPTE', 'EN_COURS', 'SUSPENDU', 'EXPIRE', 'TERMINE'].includes(racine.statusStage)) {
    throw new Error('L\'autorisation de rapport n\'est possible que pour un stage validé');
  }

  await AutorisationRapportStage.update({ del: 1 }, { where: { stage_idstage: racine.idstage, del: 0 } });

  const expiresAt = new Date();
  expiresAt.setDate(expiresAt.getDate() + 7);
  const autorisation = await AutorisationRapportStage.create({
    stage_idstage: racine.idstage,
    autorisePar: agentId || null,
    expiresAt,
    usedAt: null,
    del: 0,
  });

  const candidatId = racine.candidat?.idcandidats;
  if (candidatId) {
    const expireStr = expiresAt.toLocaleDateString('fr-FR', { day: '2-digit', month: 'long', year: 'numeric' });
    await inapp.push({
      recipientType: 'CANDIDAT',
      recipientId: candidatId,
      type: 'STAGE',
      titre: 'Rapport de stage autorisé',
      message: `L'administration vous autorise à soumettre votre rapport de stage dès maintenant. Cette autorisation expire le ${expireStr}.`,
      link: '/candidat/stages',
    });
  }

  return { ...autorisation.toJSON(), candidat: racine.candidat };
};

module.exports = {
  // Utilitaires (exporté pour réutilisation)
  calculerDateFin,
  statutApresConvention,
  enrichirAvecChaine,
  calculerPeutAgir,
  calculerDureeEtRepos,
  getDureeContinueCandidat,
  getStagesSuivi,

  // Stages
  createStage,
  getAllStages,
  getStagesArchives,
  getStagesStats,
  getDomainesDistincts,
  getStagesByCandidat,
  getStageById,
  updateStage,
  transfererStage,
  updateStatusStage,
  remplacerDocumentStage,
  exigerDocuments,
  resoumettreStage,
  deleteStage,
  hardDeleteStage,
  mergeStageDocuments,
  downloadStageDocument,
  downloadConventionStage,
  remplacerConventionStage,
  hasConvention,

  // Renouvellements
  getAllRenouvellements,
  approuverRenouvellement,
  evaluateRenouvellement,
  resoumettreRenouvellement,
  rouvrirRenouvellement,
  downloadConventionDemandeRenouvellement,
  expirerRenouvellement,
  annulerApprobationRenouvellement,
  supprimerRenouvellement,
  downloadLettreRenouvellement,
  downloadConventionRenouvellement,

  // Rapports
  getAllRapports,
  getRapportById,
  evaluateRapport,
  supprimerRapport,
  downloadRapport,

  // Documents
  createDocumentStage,
  getDocumentStageById,
  downloadDocumentStage,

  // Approbation de stage
  approuverStage,
  annulerApprobationStage,

  // Demandes de modification
  createDemandeModification,
  annulerDemandeModification,
  getDemandeModificationFichier,
  getAllDemandesModification,
  evaluerDemandeModification,
  traiterDemandesModificationProgrammees,
  finStageReportee,

  // Autorisation de renouvellement
  autoriserRenouvellementStage,
  autoriserRapportStage,
};