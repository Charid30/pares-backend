// src/validators/stage.validator.js
const Joi = require('joi');
const { refusDelaiDepot } = require('../utils/limitesStage.util');

// Clés des documents d'un stage initial
const DOCUMENT_KEYS = ['cv', 'cnib', 'casierJudiciaire', 'lettreMotivation', 'lettreRecommandation', 'dernierDiplome'];

// Clés des documents d'un renouvellement (stockés dans la table renouvellement)
const RENOUVELLEMENT_DOCUMENT_KEYS = ['lettreMotivationRenouvellement'];

// Toutes les clés acceptées comme "documents non conformes" lors d'un rejet
const ALL_DOCUMENT_KEYS = [...DOCUMENT_KEYS, ...RENOUVELLEMENT_DOCUMENT_KEYS];

/**
 * Schéma de validation pour créer une demande de stage
 */
const createStageSchema = Joi.object({
  typeStage: Joi.string()
    .valid('SOUTENANCE', 'PERFECTIONNEMENT')
    .required()
    .messages({
      'any.required': 'Le type de stage est requis',
      'any.only': 'Type de stage invalide',
    }),

  niveau: Joi.string()
    .valid('CAP', 'BEPC', 'BEP', 'BAC', 'BAC_PRO', 'LICENCE', 'MASTER', 'DOCTORAT')
    .when('typeStage', {
      is: Joi.valid('SOUTENANCE', 'PERFECTIONNEMENT'),
      then: Joi.required().messages({
        'any.required': 'Le niveau est requis pour ce type de stage',
        'any.only': 'Niveau invalide',
      }),
      otherwise: Joi.optional(),
    })
    // BAC PRO seulement pour le stage de soutenance (fin d'études)
    .when('typeStage', {
      not: 'SOUTENANCE',
      then: Joi.invalid('BAC_PRO').messages({ 'any.invalid': 'Le niveau BAC PRO est réservé au stage de soutenance' }),
    }),

  // Note: fichiers (lettreRecommandation, dernierDiplome...) validés dans le service via multer

  domaineStage: Joi.string()
    .required()
    .messages({
      'string.empty': 'Le domaine de stage est requis',
    }),

  direction_iddirection: Joi.number()
    .integer()
    .required()
    .messages({
      'number.base': 'L\'identifiant de la direction doit être un nombre',
      'any.required': 'La direction est requise',
    }),

  service_idservice: Joi.number()
    .integer()
    .required()
    .messages({
      'number.base': 'L\'identifiant du service doit être un nombre',
      'any.required': 'Le service est requis',
    }),

  dureeStage: Joi.number()
    .integer()
    .min(1)
    .max(6)
    .required()
    .messages({
      'number.base': 'La durée doit être un nombre',
      'number.min': 'La durée doit être au moins 1 mois',
      'number.max': 'La durée ne peut pas dépasser 6 mois',
      'any.required': 'La durée de stage est requise',
    }),
  
  dateDebutSouhaitee: Joi.date()
    .required()
    .custom((value, helpers) => {
      const jour = new Date(value).getUTCDate();
      if (jour !== 1) { // 1er du mois seulement (2026-12-17)
        return helpers.error('date.jourInvalide');
      }
      const tropTot = refusDelaiDepot(value);
      return tropTot ? helpers.message(tropTot) : value;
    })
    .messages({
      'date.base':        'La date de début doit être une date valide',
      'any.required':     'La date de début souhaitée est requise',
      'date.jourInvalide':'La date de début doit être le 1er du mois',
    }),
});

/**
 * Schéma de validation pour mettre à jour le statut d'un stage
 */
const updateStatusStageSchema = Joi.object({
  statusStage: Joi.string()
    .valid('EN_ATTENTE', 'EN_COURS_DE_TRAITEMENT', 'PROGRAMMATION_EN_COURS', 'ACCEPTE', 'REJETE', 'EN_COURS', 'EXPIRE', 'SUSPENDU', 'ANNULE')
    .required()
    .messages({
      'any.required': 'Le statut est requis',
      'any.only': 'Statut invalide',
    }),
  
  motifRefus: Joi.when('statusStage', {
    is: 'REJETE',
    then: Joi.string().required().messages({
      'string.empty': 'Le motif de refus est requis pour un rejet',
    }),
    otherwise: Joi.string().allow('', null),
  }),

  // Liste (CSV) des clés de documents non conformes — requis en cas de rejet
  documentsRejetes: Joi.when('statusStage', {
    is: 'REJETE',
    then: Joi.string().required().custom((value, helpers) => {
      const keys = value.split(',').map((k) => k.trim()).filter(Boolean);
      if (keys.length === 0) {
        return helpers.error('string.empty');
      }
      const invalid = keys.filter((k) => !ALL_DOCUMENT_KEYS.includes(k));
      if (invalid.length > 0) {
        return helpers.error('any.invalid');
      }
      return value;
    }),
    otherwise: Joi.string().allow('', null),
  }).messages({
    'string.empty': 'Veuillez sélectionner au moins un document non conforme',
    'any.required': 'Veuillez sélectionner au moins un document non conforme',
    'any.invalid': 'Un ou plusieurs documents sélectionnés sont invalides',
  }),

  dateDebutEffective: Joi.when('statusStage', {
    is: 'ACCEPTE',
    then: Joi.date().required().messages({
      'date.base': 'La date de début effective doit être une date valide',
      'any.required': 'La date de début effective est requise pour un stage accepté',
    }),
    otherwise: Joi.date().allow(null),
  }),

  // Durée (en mois) réellement accordée par l'entreprise — peut différer de la durée demandée
  dureeAccordee: Joi.when('statusStage', {
    is: 'ACCEPTE',
    then: Joi.number().integer().min(1).max(12).required().messages({
      'number.base': 'La durée accordée doit être un nombre',
      'number.min': 'La durée accordée doit être au moins 1 mois',
      'number.max': 'La durée accordée ne peut pas dépasser 12 mois',
      'any.required': 'La durée accordée est requise pour un stage accepté',
    }),
    otherwise: Joi.number().integer().min(1).max(12).optional().allow(null),
  }),
  
  dateFinEffective: Joi.when('statusStage', {
    is: Joi.valid('EN_COURS', 'EXPIRE'),
    then: Joi.date().min(Joi.ref('dateDebutEffective')).allow(null),
    otherwise: Joi.date().allow(null),
  }),
});

/**
 * Schéma de validation pour évaluer un renouvellement
 */
const evaluateRenouvellementSchema = Joi.object({
  statusRenouvellement: Joi.string()
    .valid('EN_ATTENTE', 'ACCEPTE', 'REJETE')
    .required()
    .messages({
      'any.required': 'Le statut est requis',
      'any.only': 'Statut invalide',
    }),
  
  motifRefus: Joi.when('statusRenouvellement', {
    is: 'REJETE',
    then: Joi.string().required().messages({
      'string.empty': 'Le motif de refus est requis pour un rejet',
    }),
    otherwise: Joi.string().allow('', null),
  }),

  lettreNonConforme: Joi.boolean().default(false),
  conventionNonConforme: Joi.boolean().default(false),

  dateDebutEffective: Joi.when('statusRenouvellement', {
    is: 'ACCEPTE',
    then: Joi.date().optional().allow(null),
    otherwise: Joi.forbidden(),
  }),
  // Durée (en mois) réellement accordée — par défaut la durée demandée par le candidat
  dureeAccordee: Joi.when('statusRenouvellement', {
    is: 'ACCEPTE',
    then: Joi.number().integer().min(1).max(12).optional().allow(null).messages({
      'number.base': 'La durée accordée doit être un nombre',
      'number.min': 'La durée accordée doit être au moins 1 mois',
      'number.max': 'La durée accordée ne peut pas dépasser 12 mois',
    }),
    otherwise: Joi.forbidden(),
  }),
  dateFinEffective: Joi.when('statusRenouvellement', {
    is: 'ACCEPTE',
    then: Joi.date().optional().allow(null).when('dateDebutEffective', {
      is: Joi.date().exist(),
      then: Joi.date().min(Joi.ref('dateDebutEffective')),
    }),
    otherwise: Joi.forbidden(),
  }),
});

/**
 * Schéma de validation pour soumettre un rapport de stage
 */
const createRapportSchema = Joi.object({
  stage_idstage: Joi.number()
    .integer()
    .required()
    .messages({
      'number.base': 'L\'ID du stage doit être un nombre',
      'any.required': 'L\'ID du stage est requis',
    }),
  
  titreRapport: Joi.string()
    .required()
    .messages({
      'string.empty': 'Le titre du rapport est requis',
    }),
  
  natureRapport: Joi.string()
    .required()
    .messages({
      'string.empty': 'La nature du rapport est requise',
    }),
});

/**
 * Schéma de validation pour évaluer un rapport
 */
const evaluateRapportSchema = Joi.object({
  statusRapport: Joi.string()
    .valid('SOUMIS', 'EN_EVALUATION', 'VALIDE', 'REFUSE')
    .required()
    .messages({
      'any.required': 'Le statut est requis',
      'any.only': 'Statut invalide',
    }),
  
  // Commentaire facultatif (2026-12-04) ; seul le motif est exigé pour un refus
  commentaireEvaluateur: Joi.string().trim().allow('', null).optional(),
  
  motifRefus: Joi.when('statusRapport', {
    is: 'REFUSE',
    then: Joi.string().required().messages({
      'string.empty': 'Le motif de refus est requis pour un refus',
    }),
    otherwise: Joi.string().allow('', null),
  }),
});

/**
 * Schéma de validation pour créer un document de stage (convention/attestation)
 */
const createDocumentStageSchema = Joi.object({
  stage_idstage: Joi.number()
    .integer()
    .required()
    .messages({
      'number.base': 'L\'ID du stage doit être un nombre',
      'any.required': 'L\'ID du stage est requis',
    }),
  
  typeDocument: Joi.string()
    .valid('CONVENTION', 'ATTESTATION')
    .required()
    .messages({
      'any.required': 'Le type de document est requis',
      'any.only': 'Type de document invalide',
    }),
  
  rapport_idrapport: Joi.when('typeDocument', {
    is: 'ATTESTATION',
    then: Joi.number().integer().required().messages({
      'number.base': 'L\'ID du rapport doit être un nombre',
      'any.required': 'L\'ID du rapport est requis pour une attestation',
    }),
    otherwise: Joi.number().allow(null),
  }),
  
  numeroAttestation: Joi.when('typeDocument', {
    is: 'ATTESTATION',
    then: Joi.string().required().messages({
      'string.empty': 'Le numéro d\'attestation est requis',
    }),
    otherwise: Joi.string().allow('', null),
  }),
  
  emetteurNom: Joi.string().allow('', null),
  
  emetteurFonction: Joi.string().allow('', null),
  
  dateEmission: Joi.date()
    .required()
    .messages({
      'date.base': 'La date d\'émission doit être une date valide',
      'any.required': 'La date d\'émission est requise',
    }),
  
  dateExpiration: Joi.date()
    .min(Joi.ref('dateEmission'))
    .allow(null)
    .messages({
      'date.min': 'La date d\'expiration doit être après la date d\'émission',
    }),
});

const updateStageSchema = Joi.object({
  commentaireAdmin: Joi.string().max(1000).optional().allow('', null),
  dateDebutEffective: Joi.date().optional().allow(null),
  dateFinEffective: Joi.date().optional().allow(null),
  dureeStage: Joi.number().integer().min(1).max(24).optional(),
  // Affectation direction/service — réservée aux rôles système (ADMIN...), voir stage.service.js
  direction_iddirection: Joi.number().integer().min(1).optional().allow(null),
  service_idservice: Joi.number().integer().min(1).optional().allow(null),
}).min(1);

/**
 * Schéma de validation pour transférer un stage vers une autre direction
 * (action distincte de MODIFIER — voir authorizeAction('STAGE', 'TRANSFERER'))
 */
const transfererStageSchema = Joi.object({
  direction_iddirection: Joi.number().integer().min(1).required().messages({
    'any.required': 'La direction de destination est requise',
    'number.base': 'Direction invalide',
  }),
});

/**
 * Schéma de validation pour approuver un stage. La date de début proposée est
 * optionnelle mais, si fournie, doit être le 1er du mois (le 15 est réservé aux agents RH, avec la convention).
 */
const approuverStageSchema = Joi.object({
  nomMaitreStage: Joi.string().trim().min(2).max(150).required().messages({
    'any.required': 'Le nom du maître de stage est obligatoire',
    'string.empty': 'Le nom du maître de stage est obligatoire',
    'string.min': 'Le nom du maître de stage doit contenir au moins 2 caractères',
  }),
  dateDebutProposee: Joi.date().optional().allow(null, '').custom((value, helpers) => {
    // Les approbateurs ne proposent que le 1er du mois (2026-12-13) ; le 15 reste possible pour les
    // agents RH, qui fixent la date définitive avec la convention (cas urgents).
    if (new Date(value).getUTCDate() !== 1) {
      return helpers.error('date.jourInvalide');
    }
    return value;
  }).messages({
    'date.jourInvalide': 'La date proposée doit être le 1er du mois',
  }),
});

/**
 * Schéma de validation pour créer une demande de modification de stage
 */
const createDemandeModificationSchema = Joi.object({
  type: Joi.string()
    .valid('SUSPENSION', 'ANNULATION')
    .required()
    .messages({
      'any.required': 'Le type de demande est requis',
      'any.only': 'Type invalide (SUSPENSION ou ANNULATION)',
    }),

  motif: Joi.string()
    .min(10)
    .required()
    .messages({
      'string.empty': 'Le motif est requis',
      'string.min': 'Le motif doit comporter au moins 10 caractères',
      'any.required': 'Le motif est requis',
    }),

  dateDebut: Joi.date()
    .required()
    .messages({
      'date.base': 'La date de début doit être une date valide',
      'any.required': 'La date de début est requise',
    }),

  dateReprise: Joi.when('type', {
    is: 'SUSPENSION',
    then: Joi.date().greater(Joi.ref('dateDebut')).required().messages({
      'date.base': 'La date de reprise doit être une date valide',
      'date.greater': 'La date de reprise doit être postérieure au début de la suspension',
      'any.required': 'La date de reprise est requise pour une suspension',
    }),
    otherwise: Joi.any().strip(),
  }),
});

/**
 * Schéma de validation pour évaluer une demande de modification
 */
const evaluerDemandeModificationSchema = Joi.object({
  status: Joi.string()
    .valid('APPROUVEE', 'REJETEE')
    .required()
    .messages({
      'any.required': 'Le statut est requis',
      'any.only': 'Statut invalide (APPROUVEE ou REJETEE)',
    }),

  reponse_drh: Joi.when('status', {
    is: 'REJETEE',
    then: Joi.string().trim().required().messages({
      'string.empty': 'Le motif du rejet est requis',
      'any.required': 'Le motif du rejet est requis',
    }),
    otherwise: Joi.string().allow('', null),
  }),

  // Dates retenues par l'agent RH (par défaut, celles demandées par le candidat)
  dateDebutRetenue: Joi.date().allow(null, ''),
  dateRepriseRetenue: Joi.date().allow(null, ''),
});

module.exports = {
  DOCUMENT_KEYS,
  RENOUVELLEMENT_DOCUMENT_KEYS,
  createStageSchema,
  updateStatusStageSchema,
  updateStageSchema,
  transfererStageSchema,
  evaluateRenouvellementSchema,
  createRapportSchema,
  evaluateRapportSchema,
  createDocumentStageSchema,
  approuverStageSchema,
  createDemandeModificationSchema,
  evaluerDemandeModificationSchema,
};