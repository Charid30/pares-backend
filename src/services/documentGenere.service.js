// src/services/documentGenere.service.js
// Conventions et attestations générées d'après les maquettes de templates/.
//
// Convention (stage et renouvellement), une fois le dossier approuvé :
//   agent RH prépare → SIGNATURE_CANDIDAT : le candidat lit le projet, joint la photo de sa feuille signée
//   → VERIFICATION_RH : photo acceptée ou refusée avec un motif → SIGNATURE_DRH : le signataire actif lit et signe
//   → SIGNE : numéro attribué, PDF rangé dans document_stage, stage Accepté / En cours.
// Attestation, sur un rapport validé : agent RH prépare → SIGNATURE_DRH → SIGNE.
// Renvoi par le DRH → A_CORRIGER ; une convention corrigée repart chez le candidat : il approuve le texte final.
// Une convention jointe à la main annule le circuit (annulerCircuit).
const { Op } = require('sequelize');
const {
  DocumentGenere, DocumentStage, Stage, RenouvellementStage, RapportStage, Candidat, Direction, Service, Agent, Permission, Role, sequelize,
} = require('../models');
const fileStorage = require('../utils/fileStorage.util');
const { genererConvention, genererAttestation } = require('../utils/documentPdf.util');
const { getAgentDirectionIds } = require('../utils/agentDirections.util');
const { calculerDateFin } = require('../utils/stageCalculs.util');
const { attribuerNumeroConvention } = require('./numeroConvention.service');
const stageService = require('./stage.service');
const drhService = require('./drh.service');
const emailService = require('./email.service');
const notifService = require('./notification.service');
const inappService = require('./inapp.service');
const auditService = require('./audit.service');

const SOUS_DOSSIER_SIGNATURES = 'signatures-candidats';
const TAILLE_MAX = 1024 * 1024; // 1 Mo
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const STATUTS_ACTIFS = ['SIGNATURE_CANDIDAT', 'VERIFICATION_RH', 'SIGNATURE_DRH', 'A_CORRIGER'];
const RACINE_FRONT = () => process.env.FRONTEND_URL || 'http://localhost:4200';

const erreur = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });
const aujourdhui = () => new Date().toISOString().slice(0, 10);

const INCLUDE_STAGE = [{
  model: Stage,
  as: 'stage',
  include: [
    { model: Candidat, as: 'candidat', attributes: ['idcandidats', 'nom', 'prenom', 'genre', 'email', 'telephone'] },
    { model: Direction, as: 'direction', attributes: ['iddirection', 'nom', 'accronyme'] },
  ],
}];

const chargerDocument = async (id) => {
  const document = await DocumentGenere.findByPk(id, { include: INCLUDE_STAGE });
  if (!document) throw erreur('Document introuvable', 404);
  return document;
};

const moduleDu = (document, stage) => {
  if (document.typeDocument === 'ATTESTATION') return ['STAGE:ATTESTER', 'STAGE:CREER'];
  return [stage.stage_parent_idstage ? 'RENOUVELLEMENT:VALIDER' : 'STAGE:VALIDER'];
};

/**
 * Droits de l'utilisateur connecté sur le circuit : permissions de ses rôles, celles portées par un rôle
 * à lecture globale valant pour toutes les directions.
 */
const chargerDroits = async (user) => {
  const roleIds = Array.isArray(user.roleIds) && user.roleIds.length ? user.roleIds : (user.roleId ? [user.roleId] : []);
  const roles = Array.isArray(user.roles) ? user.roles : [];
  const admin = roles.includes('ADMIN') || user.role === 'ADMIN';
  const [permissions, rolesGlobaux, agent] = await Promise.all([
    Permission.findAll({ where: { role_idrole: { [Op.in]: roleIds }, del: 0 }, attributes: ['module', 'action', 'role_idrole'] }),
    Role.findAll({ where: { idrole: { [Op.in]: roleIds }, lectureGlobale: true, del: 0 }, attributes: ['idrole'] }),
    user.agentId ? Agent.findByPk(user.agentId, {
      include: [
        { model: Service, as: 'service', include: [{ model: Direction, as: 'directions', through: { attributes: [] } }] },
        { model: Direction, as: 'directionDirecte' },
      ],
    }) : null,
  ]);
  const globaux = new Set(rolesGlobaux.map((r) => r.idrole));
  return {
    admin,
    locales: new Set(permissions.map((p) => `${p.module}:${p.action}`)),
    globales: new Set(permissions.filter((p) => globaux.has(p.role_idrole)).map((p) => `${p.module}:${p.action}`)),
    directionIds: agent ? getAgentDirectionIds(agent) : [],
  };
};

const peutGerer = (droits, cles, directionId) => droits.admin
  || cles.some((c) => droits.globales.has(c))
  || (cles.some((c) => droits.locales.has(c)) && droits.directionIds.includes(directionId));

const assertPeutGerer = (droits, document, stage) => {
  if (!peutGerer(droits, moduleDu(document, stage), stage.direction_iddirection)) {
    throw erreur('Action non autorisée : ce dossier ne relève pas de vos droits', 403);
  }
};

const nomCandidat = (candidat) => `${candidat?.prenom || ''} ${candidat?.nom || ''}`.trim();

const notifierCandidat = (document, type, titre, message) => inappService.push({
  recipientType: 'CANDIDAT',
  recipientId: document.stage.candidats_idcandidats,
  type,
  titre,
  message,
  link: `${RACINE_FRONT()}/dashboard/candidat/ma-convention`,
}).catch((e) => console.error('❌ Notification candidat:', e.message));

/** Dates d'un stage pour le document : celles du dossier, ou le lendemain de la fin du stage parent. */
const datesParDefaut = async (stage) => {
  let dateDebut = stage.dateDebutEffective || stage.dateDebutProposee;
  if (!dateDebut && stage.stage_parent_idstage) {
    const parent = await Stage.findByPk(stage.stage_parent_idstage, { attributes: ['dateFinEffective'] });
    if (parent?.dateFinEffective) {
      const lendemain = new Date(parent.dateFinEffective);
      lendemain.setDate(lendemain.getDate() + 1);
      dateDebut = lendemain.toISOString().slice(0, 10);
    }
  }
  dateDebut = dateDebut || stage.dateDebutSouhaitee;
  return { dateDebut, dateFin: calculerDateFin(dateDebut, stage.dureeStage), dureeMois: stage.dureeStage };
};

/** Période de toute la chaîne (demande + renouvellements effectués), pour l'attestation. */
const periodeChaine = async (stage) => {
  let dateFin = stage.dateFinEffective;
  let courant = [stage.idstage];
  while (courant.length) {
    const enfants = await Stage.findAll({
      where: { stage_parent_idstage: { [Op.in]: courant }, del: 0, dateFinEffective: { [Op.ne]: null }, statusStage: { [Op.notIn]: ['REJETE', 'ANNULE'] } },
      attributes: ['idstage', 'dateFinEffective'],
    });
    enfants.forEach((e) => { if (!dateFin || e.dateFinEffective > dateFin) dateFin = e.dateFinEffective; });
    courant = enfants.map((e) => e.idstage);
  }
  return { dateDebut: stage.dateDebutEffective, dateFin };
};

const documentActif = (stageId, typeDocument) => DocumentGenere.findOne({
  where: { stage_idstage: stageId, typeDocument, statut: { [Op.in]: STATUTS_ACTIFS } },
});

const assertConventionPossible = async (stage) => {
  if (stage.stage_parent_idstage) {
    const renouvellement = await RenouvellementStage.findOne({ where: { stage_nouveau_idstage: stage.idstage, del: 0 } });
    if (renouvellement?.statusRenouvellement !== 'PROGRAMMATION_EN_COURS') throw erreur('Le renouvellement doit d\'abord être approuvé');
  } else if (stage.statusStage !== 'PROGRAMMATION_EN_COURS') {
    throw erreur('La demande de stage doit d\'abord être approuvée');
  }
  const jointe = await DocumentStage.findOne({ where: { stage_idstage: stage.idstage, typeDocument: 'CONVENTION', del: 0 }, attributes: ['iddocument'] });
  if (jointe) throw erreur('Une convention est déjà jointe à ce dossier');
};

const champsConvention = (c) => {
  const champs = {
    diplome: c.diplome?.trim(), optionDiplome: c.optionDiplome?.trim(), telephone: c.telephone?.trim(),
    maitreStage: c.maitreStage?.trim(), genreMaitre: c.genreMaitre, fonctionMaitre: c.fonctionMaitre?.trim(),
  };
  if (Object.values(champs).some((v) => !v)) {
    throw erreur('Diplôme, option, téléphone, maître de stage, son genre et sa fonction sont requis');
  }
  return champs;
};

const champsDates = (champs, defauts) => {
  const dateDebut = champs.dateDebut || defauts.dateDebut;
  const dureeMois = Number(champs.dureeMois) || defauts.dureeMois;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateDebut || '')) throw erreur('Date de début requise');
  return { dateDebut, dureeMois, dateFin: champs.dateFin || calculerDateFin(dateDebut, dureeMois) };
};

/** Préparation par un agent RH. */
const preparer = async ({ user, auteur, ip, typeDocument, stageId, rapportId, champs = {} }) => {
  const stage = await Stage.findOne({ where: { idstage: stageId, del: 0 } });
  if (!stage) throw erreur('Stage introuvable', 404);
  if (!['CONVENTION', 'ATTESTATION'].includes(typeDocument)) throw erreur('Type de document inconnu');

  const droits = await chargerDroits(user);
  assertPeutGerer(droits, { typeDocument }, stage);
  if (await documentActif(stage.idstage, typeDocument)) throw erreur('Ce document est déjà dans le circuit');

  let donnees;
  if (typeDocument === 'CONVENTION') {
    await assertConventionPossible(stage);
    donnees = { ...champsConvention(champs), ...champsDates(champs, await datesParDefaut(stage)), statut: 'SIGNATURE_CANDIDAT' };
  } else {
    const rapport = await RapportStage.findOne({ where: { idrapport: rapportId, stage_idstage: stageId, statusRapport: 'VALIDE', del: 0 } });
    if (!rapport) throw erreur('Rapport non trouvé ou non validé');
    if (await DocumentStage.findOne({ where: { rapport_idrapport: rapport.idrapport, typeDocument: 'ATTESTATION', del: 0 }, attributes: ['iddocument'] })) {
      throw erreur('Une attestation est déjà jointe à ce rapport');
    }
    if (!champs.numeroAttestation?.trim()) throw erreur('Numéro d\'attestation requis');
    const periode = await periodeChaine(stage);
    donnees = {
      rapport_idrapport: rapport.idrapport,
      numeroAttestation: champs.numeroAttestation.trim(),
      dateDebut: champs.dateDebut || periode.dateDebut,
      dateFin: champs.dateFin || periode.dateFin,
      statut: 'SIGNATURE_DRH',
    };
    if (!donnees.dateDebut || !donnees.dateFin) throw erreur('Dates du stage requises');
  }

  const document = await DocumentGenere.create({ stage_idstage: stage.idstage, typeDocument, preparePar: auteur, ...donnees });
  await auditService.log({ agentId: user.agentId, agentNom: auteur, module: 'STAGE', action: `${typeDocument}_PREPAREE`, entityId: document.id, ip });
  const complet = await chargerDocument(document.id);
  if (typeDocument === 'CONVENTION') {
    notifierCandidat(complet, 'CONVENTION_A_SIGNER', 'Votre convention est prête',
      'Lisez votre convention de stage, signez une feuille et joignez-en la photo.');
  } else {
    notifService.onDocumentASigner(complet).catch(() => {});
  }
  return complet;
};

/** Correction par un agent RH après un renvoi du DRH. */
const corriger = async ({ id, user, auteur, champs = {} }) => {
  const document = await chargerDocument(id);
  assertPeutGerer(await chargerDroits(user), document, document.stage);
  if (document.statut !== 'A_CORRIGER') throw erreur('Ce document n\'est pas à corriger');

  if (document.typeDocument === 'ATTESTATION') {
    if (!champs.numeroAttestation?.trim()) throw erreur('Numéro d\'attestation requis');
    await document.update({
      numeroAttestation: champs.numeroAttestation.trim(),
      dateDebut: champs.dateDebut || document.dateDebut,
      dateFin: champs.dateFin || document.dateFin,
      statut: 'SIGNATURE_DRH', motifRetour: null, preparePar: auteur,
    });
    notifService.onDocumentASigner(document).catch(() => {});
    return document;
  }

  const ancienne = document.signatureCandidat_path;
  await document.update({
    ...champsConvention(champs),
    ...champsDates(champs, document),
    statut: 'SIGNATURE_CANDIDAT',
    signatureCandidat_path: null, signatureCandidatLe: null, motifRetour: null, preparePar: auteur,
  });
  if (ancienne) fileStorage.deleteFile(ancienne);
  notifierCandidat(document, 'CONVENTION_A_SIGNER', 'Votre convention a été corrigée',
    'Votre convention a changé : relisez-la et joignez de nouveau la photo de votre feuille signée.');
  return document;
};

/** Le candidat joint la photo de sa feuille signée (PNG préparé par le navigateur). */
const deposerSignature = async ({ id, candidatId, fichier }) => {
  const document = await chargerDocument(id);
  // Un refus masqué : ne pas révéler l'existence du document d'un autre candidat
  if (document.stage.candidats_idcandidats !== candidatId) throw erreur('Document introuvable', 404);
  if (document.statut !== 'SIGNATURE_CANDIDAT') throw erreur('Ce document n\'attend pas votre signature');
  if (!fichier?.buffer?.length) throw erreur('Photo manquante');
  if (fichier.buffer.length > TAILLE_MAX) throw erreur('Photo trop lourde (1 Mo au maximum)');
  if (!fichier.buffer.subarray(0, 8).equals(PNG_MAGIC)) throw erreur('La photo doit être préparée au format PNG');

  const chemin = fileStorage.saveFile(fichier.buffer, 'signature.png', SOUS_DOSSIER_SIGNATURES);
  try {
    await document.update({ signatureCandidat_path: chemin, signatureCandidatLe: new Date(), statut: 'VERIFICATION_RH', motifRetour: null });
  } catch (err) {
    fileStorage.deleteFile(chemin);
    throw err;
  }
  notifService.onSignatureAVerifier(document).catch(() => {});
  return document;
};

/** Vérification de la photo par un agent RH : acceptée, elle part chez le DRH. */
const verifier = async ({ id, user, auteur, accepter, motif }) => {
  const document = await chargerDocument(id);
  assertPeutGerer(await chargerDroits(user), document, document.stage);
  if (document.statut !== 'VERIFICATION_RH') throw erreur('Cette signature n\'attend pas de vérification');

  if (accepter) {
    await document.update({ statut: 'SIGNATURE_DRH', verifiePar: auteur, motifRetour: null });
    notifService.onDocumentASigner(document).catch(() => {});
    return document;
  }
  if (!motif?.trim()) throw erreur('Indiquez le motif du refus');
  const ancienne = document.signatureCandidat_path;
  await document.update({ statut: 'SIGNATURE_CANDIDAT', signatureCandidat_path: null, signatureCandidatLe: null, motifRetour: motif.trim(), verifiePar: auteur });
  if (ancienne) fileStorage.deleteFile(ancienne);
  notifierCandidat(document, 'SIGNATURE_REFUSEE', 'Photo de signature à refaire', `Votre photo n'a pas été retenue. Motif : ${motif.trim()}`);
  return document;
};

const lireImage = (chemin) => (chemin ? fileStorage.readFile(chemin, null) : null);

/** Données communes au projet et au document final. */
const donneesPdf = async (document, signataire, numero, dateDocument) => {
  const { stage } = document;
  const direction = (stage.direction?.nom || '').replace(/^direction\s+/i, '');
  return {
    numero,
    dateDocument,
    renouvellement: !!stage.stage_parent_idstage,
    stagiaire: { nom: nomCandidat(stage.candidat), genre: stage.candidat?.genre || null },
    diplome: document.diplome,
    option: document.optionDiplome,
    telephone: document.telephone,
    domaine: stage.domaineStage,
    dateDebut: document.dateDebut,
    dateFin: document.dateFin,
    direction,
    maitre: document.maitreStage,
    genreMaitre: document.genreMaitre,
    fonctionMaitre: document.fonctionMaitre,
    signatureCandidat: lireImage(document.signatureCandidat_path),
    signataire,
  };
};

const genererPdf = (document, donnees) => (document.typeDocument === 'ATTESTATION' ? genererAttestation(donnees) : genererConvention(donnees));

/** Lecture du projet : le candidat concerné, les agents qui gèrent le dossier, le DRH et son intérimaire. */
const apercu = async ({ id, user }) => {
  const document = await chargerDocument(id);
  const estCandidat = user.candidatId && document.stage.candidats_idcandidats === user.candidatId;
  if (!estCandidat && !(await drhService.getEtat({ userId: user.id, agentId: user.agentId }))) {
    if (!(await estGestionnaire(user, document))) throw erreur('Document introuvable', 404);
  }
  if (document.statut === 'SIGNE' && document.document_iddocument) {
    const final = await DocumentStage.findByPk(document.document_iddocument);
    if (final) return fileStorage.readFile(final.document_path, final.document);
  }
  return genererPdf(document, await donneesPdf(document, null, document.numeroAttestation, null));
};

const estGestionnaire = async (user, document) => {
  const droits = await chargerDroits(user);
  return peutGerer(droits, moduleDu(document, document.stage), document.stage.direction_iddirection);
};

const assertSignataireActif = async (user) => {
  const signataire = await drhService.getSignataireActif();
  const estActif = signataire && (signataire.type === 'TITULAIRE' ? signataire.userId === user.id : signataire.agentId === user.agentId);
  if (!estActif) throw erreur('Seul le signataire en fonction peut agir sur ce document', 403);
  return signataire;
};

/** Le DRH signe : numéro, PDF final, document_stage et statut du dossier, le tout ensemble. */
const signer = async ({ id, user, auteur, ip }) => {
  const signataire = await assertSignataireActif(user);
  if (!signataire.signature_path || !signataire.cachet_path) throw erreur('Déposez votre signature et le cachet avant de signer');

  const document = await chargerDocument(id);
  if (document.statut !== 'SIGNATURE_DRH') throw erreur('Ce document n\'attend pas de signature');
  const { stage } = document;
  const estConvention = document.typeDocument === 'CONVENTION';
  if (estConvention) await assertConventionPossible(stage);

  const signature = { nom: signataire.nom, titre: signataire.titre, interim: signataire.type === 'INTERIM',
    signature: lireImage(signataire.signature_path), cachet: lireImage(signataire.cachet_path) };
  const jour = aujourdhui();
  const dossier = estConvention
    ? (stage.stage_parent_idstage ? 'conventions/renouvellements' : 'conventions/stages')
    : 'attestations';
  let chemin = null;
  let renouvellement = null;

  const transaction = await sequelize.transaction();
  try {
    const numero = estConvention ? await attribuerNumeroConvention(document.dateDebut, transaction) : document.numeroAttestation;
    const pdf = await genererPdf(document, await donneesPdf(document, signature, numero, jour));
    const nomFichier = `${estConvention ? 'convention' : 'attestation'}-${numero}.pdf`;
    chemin = fileStorage.saveFile(pdf, nomFichier, dossier);

    const final = await DocumentStage.create({
      stage_idstage: stage.idstage,
      rapport_idrapport: document.rapport_idrapport,
      agents_idagents: null,
      typeDocument: document.typeDocument,
      document: null,
      document_path: chemin,
      document_filename: nomFichier,
      document_size: pdf.length,
      numeroConvention: estConvention ? numero : null,
      numeroAttestation: estConvention ? null : numero,
      emetteurNom: signataire.nom,
      emetteurFonction: signature.interim ? 'Directeur des Ressources Humaines par intérim' : 'Directeur des Ressources Humaines',
      dateEmission: jour,
      dateExpiration: estConvention ? document.dateFin : null,
    }, { transaction });

    if (estConvention) {
      const statusStage = stageService.statutApresConvention(document.dateDebut);
      await stage.update({
        statusStage, dateDebutEffective: document.dateDebut, dateFinEffective: document.dateFin,
        dureeStage: document.dureeMois || stage.dureeStage, nomMaitreStage: document.maitreStage, lastmodifiedDate: new Date(),
      }, { transaction });
      if (stage.stage_parent_idstage) {
        renouvellement = await RenouvellementStage.findOne({ where: { stage_nouveau_idstage: stage.idstage, del: 0 }, transaction });
        await renouvellement?.update({ statusRenouvellement: 'ACCEPTE', lastModifiedBy: auteur, lastModifiedDate: new Date() }, { transaction });
      }
    }

    await document.update({ statut: 'SIGNE', signePar: signataire.nom, signeLe: new Date(), document_iddocument: final.iddocument, motifRetour: null }, { transaction });
    await transaction.commit();
  } catch (err) {
    await transaction.rollback();
    if (chemin) fileStorage.deleteFile(chemin);
    throw err;
  }

  await auditService.log({ agentId: user.agentId, agentNom: auteur, module: 'DRH', action: `${document.typeDocument}_SIGNEE`, entityId: document.id, ip });
  if (document.signatureCandidat_path) {
    // La signature figure désormais dans le PDF : la photo n'a plus à rester sur le serveur
    fileStorage.deleteFile(document.signatureCandidat_path);
    await document.update({ signatureCandidat_path: null });
  }
  await prevenirCandidat(document, stage);
  return document;
};

const prevenirCandidat = async (document, stage) => {
  const candidat = stage.candidat;
  if (document.typeDocument === 'ATTESTATION') {
    notifierCandidat(document, 'ATTESTATION_DISPONIBLE', 'Attestation de stage disponible',
      'Votre attestation de stage est disponible : vous pouvez la télécharger depuis « Mes stages ».');
    emailService.sendAttestationDisponibleEmail(candidat, {
      typeStage: stage.typeStage, domaineStage: stage.domaineStage, dateDebutEffective: document.dateDebut, dateFinEffective: document.dateFin,
    }).catch((e) => console.error('❌ E-mail attestation:', e.message));
    return;
  }
  notifierCandidat(document, 'STAGE_ACCEPTE', 'Convention signée ✓',
    stage.statusStage === 'EN_COURS'
      ? `Votre convention de stage (${stage.domaineStage}) est signée : votre stage est en cours.`
      : `Votre convention de stage (${stage.domaineStage}) est signée : votre stage commence bientôt.`);
  emailService.sendStageAccepteEmail(candidat, {
    typeStage: stage.typeStage, domaineStage: stage.domaineStage, dureeStage: stage.dureeStage, dateDebutEffective: document.dateDebut,
  }).catch((e) => console.error('❌ E-mail acceptation:', e.message));
};

/** Le DRH renvoie le document aux agents RH avec un motif. */
const retourner = async ({ id, user, auteur, motif, ip }) => {
  await assertSignataireActif(user);
  const document = await chargerDocument(id);
  if (document.statut !== 'SIGNATURE_DRH') throw erreur('Ce document n\'attend pas de signature');
  if (!motif?.trim()) throw erreur('Indiquez le motif du renvoi');
  await document.update({ statut: 'A_CORRIGER', motifRetour: motif.trim() });
  await auditService.log({ agentId: user.agentId, agentNom: auteur, module: 'DRH', action: `${document.typeDocument}_RENVOYEE`, entityId: document.id, ip });
  notifService.onDocumentRenvoye(document).catch(() => {});
  return document;
};

/**
 * Sort un dossier du circuit : convention jointe à la main, stage refusé. Jamais bloquant pour l'appelant.
 */
const annulerCircuit = async (stageId, typeDocument = 'CONVENTION') => {
  const actifs = await DocumentGenere.findAll({ where: { stage_idstage: stageId, typeDocument, statut: { [Op.in]: STATUTS_ACTIFS } } });
  for (const document of actifs) {
    const photo = document.signatureCandidat_path;
    await document.update({ statut: 'ANNULE', signatureCandidat_path: null });
    if (photo) fileStorage.deleteFile(photo);
  }
};

const formater = (d) => ({
  id: d.id,
  typeDocument: d.typeDocument,
  statut: d.statut,
  renouvellement: !!d.stage?.stage_parent_idstage,
  stageId: d.stage_idstage,
  rapportId: d.rapport_idrapport,
  candidat: nomCandidat(d.stage?.candidat),
  direction: d.stage?.direction?.accronyme || null,
  domaine: d.stage?.domaineStage,
  diplome: d.diplome,
  optionDiplome: d.optionDiplome,
  telephone: d.telephone,
  maitreStage: d.maitreStage,
  genreMaitre: d.genreMaitre,
  fonctionMaitre: d.fonctionMaitre,
  numeroAttestation: d.numeroAttestation,
  dateDebut: d.dateDebut,
  dateFin: d.dateFin,
  dureeMois: d.dureeMois,
  motifRetour: d.motifRetour,
  signeLe: d.signeLe,
  signePar: d.signePar,
  createdDate: d.createdDate,
});

/** Écran des agents RH : dossiers à préparer et documents dans le circuit, selon leurs droits. */
const listerPourAgent = async ({ user }) => {
  const droits = await chargerDroits(user);
  const documents = await DocumentGenere.findAll({
    where: { statut: { [Op.ne]: 'ANNULE' } }, include: INCLUDE_STAGE, order: [['lastmodifiedDate', 'DESC']], limit: 500,
  });
  const visibles = documents.filter((d) => peutGerer(droits, moduleDu(d, d.stage), d.stage.direction_iddirection));
  const dejaDansCircuit = new Set(documents.filter((d) => d.statut !== 'ANNULE').map((d) => `${d.typeDocument}:${d.rapport_idrapport || d.stage_idstage}`));

  const includeDossier = [
    { model: Candidat, as: 'candidat', attributes: ['idcandidats', 'nom', 'prenom', 'telephone'] },
    { model: Direction, as: 'direction', attributes: ['iddirection', 'accronyme'] },
    { model: DocumentStage, as: 'documents', attributes: ['iddocument'], required: false, where: { typeDocument: 'CONVENTION', del: 0 } },
  ];
  const [demandes, renouvellements, rapports] = await Promise.all([
    Stage.findAll({ where: { del: 0, stage_parent_idstage: null, statusStage: 'PROGRAMMATION_EN_COURS' }, include: includeDossier, limit: 300, order: [['idstage', 'ASC']] }),
    RenouvellementStage.findAll({
      where: { del: 0, statusRenouvellement: 'PROGRAMMATION_EN_COURS' },
      include: [{ model: Stage, as: 'stageNouveau', required: true, include: includeDossier }],
      limit: 300,
    }),
    RapportStage.findAll({
      where: { del: 0, statusRapport: 'VALIDE' },
      include: [
        { model: Stage, as: 'stage', required: true, include: includeDossier.slice(0, 2) },
        { model: DocumentStage, as: 'attestations', attributes: ['iddocument'], required: false, where: { typeDocument: 'ATTESTATION', del: 0 } },
      ],
      limit: 300,
    }),
  ]);

  const dossier = async (stage, typeDocument, rapportId = null) => {
    const defauts = typeDocument === 'ATTESTATION' ? { ...(await periodeChaine(stage)), dureeMois: null } : await datesParDefaut(stage);
    return {
      typeDocument,
      renouvellement: !!stage.stage_parent_idstage,
      stageId: stage.idstage,
      rapportId,
      candidat: nomCandidat(stage.candidat),
      telephone: stage.candidat?.telephone || '',
      direction: stage.direction?.accronyme || null,
      domaine: stage.domaineStage,
      niveau: stage.niveau,
      maitreStage: stage.nomMaitreStage || '',
      ...defauts,
    };
  };
  const permis = (stage, cles) => peutGerer(droits, cles, stage.direction_iddirection);
  const aPreparer = [];
  for (const s of demandes) {
    if (!s.documents?.length && !dejaDansCircuit.has(`CONVENTION:${s.idstage}`) && permis(s, ['STAGE:VALIDER'])) aPreparer.push(await dossier(s, 'CONVENTION'));
  }
  for (const r of renouvellements) {
    const s = r.stageNouveau;
    if (!s.documents?.length && !dejaDansCircuit.has(`CONVENTION:${s.idstage}`) && permis(s, ['RENOUVELLEMENT:VALIDER'])) aPreparer.push(await dossier(s, 'CONVENTION'));
  }
  for (const r of rapports) {
    if (!r.attestations?.length && !dejaDansCircuit.has(`ATTESTATION:${r.idrapport}`) && permis(r.stage, ['STAGE:ATTESTER', 'STAGE:CREER'])) {
      aPreparer.push(await dossier(r.stage, 'ATTESTATION', r.idrapport));
    }
  }
  return { aPreparer, documents: visibles.map(formater) };
};

/** Espace du DRH : documents à signer et documents signés, en consultation pour le titulaire pendant un intérim. */
const listerPourDrh = async ({ user }) => {
  const etat = await drhService.getEtat({ userId: user.id, agentId: user.agentId });
  if (!etat) throw erreur('Réservé au DRH titulaire ou à son intérimaire', 403);
  const documents = await DocumentGenere.findAll({
    where: { statut: { [Op.in]: ['SIGNATURE_DRH', 'SIGNE'] } }, include: INCLUDE_STAGE, order: [['lastmodifiedDate', 'DESC']], limit: 300,
  });
  return { estSignataireActif: etat.estSignataireActif, documents: documents.map(formater) };
};

/** Espace du candidat : documents en cours pour ses stages. */
const listerPourCandidat = async ({ candidatId }) => {
  const documents = await DocumentGenere.findAll({
    where: { statut: { [Op.in]: [...STATUTS_ACTIFS, 'SIGNE'] }, typeDocument: 'CONVENTION' },
    include: [{ ...INCLUDE_STAGE[0], required: true, where: { candidats_idcandidats: candidatId } }],
    order: [['lastmodifiedDate', 'DESC']],
  });
  return documents.map(formater);
};

module.exports = {
  preparer,
  corriger,
  deposerSignature,
  verifier,
  apercu,
  signer,
  retourner,
  annulerCircuit,
  listerPourAgent,
  listerPourDrh,
  listerPourCandidat,
};
