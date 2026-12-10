// src/services/drh.service.js
// Profil DRH : signataire unique des conventions et attestations de stage.
//
// Règles (validées avec l'administration le 2026-10-23) :
//   - Profil UNIQUE (table profil_drh, ligne id = 1) attribué par l'admin ; le nommer sur un autre agent le
//     retire du précédent. La signature est personnelle (effacée au changement de titulaire) ; le cachet est
//     celui de la DRH (conservé).
//   - À sa connexion, le titulaire doit déposer sa signature et le cachet s'ils manquent (etapesRequises).
//   - Intérim : nommé par le DRH titulaire ou l'admin, sur une période précise (dates incluses), un seul à la
//     fois. Pendant la période, SEUL l'intérimaire signe, avec sa propre signature (déposée à sa connexion)
//     et le cachet de la DRH.
//   - Les images (PNG à fond transparent, préparées par le navigateur) sont rangées dans
//     uploads/signatures-drh/ ; seul leur propriétaire peut les afficher. Remplacer une image déjà déposée
//     demande le mot de passe.
const { Op } = require('sequelize');
const { ProfilDrh, InterimDrh, Agent, User, Direction } = require('../models');
const fileStorage = require('../utils/fileStorage.util');
const auditService = require('./audit.service');

const SOUS_DOSSIER = 'signatures-drh';
const TAILLE_MAX = 1024 * 1024; // 1 Mo
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const erreur = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });

/** Date du jour (AAAA-MM-JJ) — le Burkina Faso est à UTC+0. */
const aujourdhui = () => new Date().toISOString().slice(0, 10);

const nomAgent = (agent) => (agent ? `${agent.prenom} ${agent.nom}`.trim() : null);

const getProfil = async () => {
  const [profil] = await ProfilDrh.findOrCreate({ where: { id: 1 }, defaults: { id: 1 } });
  return profil;
};

/** Intérims non arrêtés dont la période n'est pas terminée (en cours ou à venir). */
const interimsNonTermines = () => InterimDrh.findAll({
  where: { arreteLe: null, dateFin: { [Op.gte]: aujourdhui() } },
  order: [['dateDebut', 'ASC']],
});

/** Intérim en cours aujourd'hui (au plus un : les périodes ne se chevauchent pas). */
const getInterimEnCours = () => {
  const jour = aujourdhui();
  return InterimDrh.findOne({
    where: { arreteLe: null, dateDebut: { [Op.lte]: jour }, dateFin: { [Op.gte]: jour } },
  });
};

/**
 * Signataire actif aujourd'hui : l'intérimaire pendant son intérim, sinon le titulaire.
 * @returns {Promise<{ type: 'TITULAIRE'|'INTERIM', agentId: number, signature_path: string|null,
 *   cachet_path: string|null } | null>}
 */
const getSignataireActif = async () => {
  const profil = await getProfil();
  const interim = await getInterimEnCours();
  if (interim) {
    return { type: 'INTERIM', agentId: interim.agent_idagents, signature_path: interim.signature_path, cachet_path: profil.cachet_path };
  }
  if (!profil.agent_idagents) return null;
  return { type: 'TITULAIRE', agentId: profil.agent_idagents, signature_path: profil.signature_path, cachet_path: profil.cachet_path };
};

/**
 * État DRH de l'agent connecté (renvoyé à la connexion et par /auth/profile).
 * @returns {Promise<null | { estTitulaire: boolean, interim: object|null, estSignataireActif: boolean,
 *   etapesRequises: ('SIGNATURE'|'CACHET')[] }>}
 */
const getEtatAgent = async (agentId) => {
  if (!agentId) return null;
  const profil = await getProfil();
  const estTitulaire = profil.agent_idagents === agentId;
  const jour = aujourdhui();
  const interim = await InterimDrh.findOne({
    where: { agent_idagents: agentId, arreteLe: null, dateDebut: { [Op.lte]: jour }, dateFin: { [Op.gte]: jour } },
  });
  if (!estTitulaire && !interim) return null;

  const interimEnCours = estTitulaire ? await getInterimEnCours() : interim;
  const etapesRequises = [];
  if (estTitulaire && !profil.signature_path) etapesRequises.push('SIGNATURE');
  if (interim && !interim.signature_path) etapesRequises.push('SIGNATURE');
  if (!profil.cachet_path) etapesRequises.push('CACHET');

  return {
    estTitulaire,
    interim: interim ? { id: interim.id, dateDebut: interim.dateDebut, dateFin: interim.dateFin } : null,
    // Pendant un intérim, seul l'intérimaire signe
    estSignataireActif: interim ? true : (estTitulaire && !interimEnCours),
    etapesRequises: [...new Set(etapesRequises)],
  };
};

const verifierPng = (fichier) => {
  if (!fichier?.buffer?.length) throw erreur('Image manquante');
  if (fichier.buffer.length > TAILLE_MAX) throw erreur('Image trop lourde (1 Mo au maximum)');
  if (!fichier.buffer.subarray(0, 8).equals(PNG_MAGIC)) throw erreur('L\'image doit être au format PNG');
};

const verifierMotDePasse = async (userId, motDePasse) => {
  const user = await User.findByPk(userId);
  if (!user || !motDePasse || !(await user.comparePassword(motDePasse))) {
    throw erreur('Mot de passe incorrect : il est demandé pour remplacer une image déjà déposée', 403);
  }
};

/**
 * Dépôt (ou remplacement) d'une image par l'agent connecté.
 * - SIGNATURE : celle du titulaire, ou celle de l'intérimaire pendant son intérim.
 * - CACHET : déposé par le titulaire, ou par l'intérimaire s'il n'y en a encore aucun.
 */
const deposerImage = async ({ type, fichier, agentId, userId, motDePasse, auteur, ip }) => {
  if (!['SIGNATURE', 'CACHET'].includes(type)) throw erreur('Type d\'image inconnu');
  verifierPng(fichier);
  const etat = await getEtatAgent(agentId);
  if (!etat) throw erreur('Réservé au DRH titulaire ou à son intérimaire', 403);

  const profil = await getProfil();
  let cible; let champ; let champDate;
  if (type === 'CACHET') {
    if (!etat.estTitulaire && profil.cachet_path) throw erreur('Seul le DRH titulaire peut remplacer le cachet', 403);
    cible = profil; champ = 'cachet_path'; champDate = 'cachetDeposeLe';
  } else if (etat.interim) {
    cible = await InterimDrh.findByPk(etat.interim.id); champ = 'signature_path'; champDate = 'signatureDeposeeLe';
  } else {
    cible = profil; champ = 'signature_path'; champDate = 'signatureDeposeeLe';
  }

  const ancien = cible[champ];
  if (ancien) await verifierMotDePasse(userId, motDePasse);

  const chemin = fileStorage.saveFile(fichier.buffer, `${type.toLowerCase()}.png`, SOUS_DOSSIER);
  try {
    await cible.update({ [champ]: chemin, [champDate]: new Date() });
  } catch (err) {
    fileStorage.deleteFile(chemin);
    throw err;
  }
  if (ancien) fileStorage.deleteFile(ancien);

  await auditService.log({
    agentId, agentNom: auteur, module: 'DRH', ip,
    action: ancien ? `DRH_${type}_REMPLACE` : `DRH_${type}_DEPOSE`,
    details: { interim: !!etat.interim && type === 'SIGNATURE' },
  });
  return getEtatAgent(agentId);
};

/** Image de l'agent connecté (lui seul peut la voir). */
const lireImage = async ({ type, agentId }) => {
  const etat = await getEtatAgent(agentId);
  if (!etat) throw erreur('Réservé au DRH titulaire ou à son intérimaire', 403);
  const profil = await getProfil();
  let chemin;
  if (type === 'CACHET') chemin = profil.cachet_path;
  else if (etat.interim) chemin = (await InterimDrh.findByPk(etat.interim.id)).signature_path;
  else chemin = profil.signature_path;
  const contenu = chemin ? fileStorage.readFile(chemin, null) : null;
  if (!contenu?.length) throw erreur('Aucune image déposée', 404);
  return contenu;
};

const formaterInterim = (i) => ({
  id: i.id,
  agent: i.agent ? { idagents: i.agent.idagents, nom: i.agent.nom, prenom: i.agent.prenom, matricule: i.agent.matricule } : null,
  dateDebut: i.dateDebut,
  dateFin: i.dateFin,
  signatureDeposee: !!i.signature_path,
  nommePar: i.nommePar,
  createdDate: i.createdDate,
  arreteLe: i.arreteLe,
  arretePar: i.arretePar,
  statut: i.arreteLe ? 'ARRETE' : (i.dateFin < aujourdhui() ? 'TERMINE' : (i.dateDebut > aujourdhui() ? 'A_VENIR' : 'EN_COURS')),
});

/** Vue du profil (admin et DRH titulaire) : titulaire, images déposées, intérims. Jamais les images. */
const getVue = async () => {
  const profil = await ProfilDrh.findByPk(1, {
    include: [{ model: Agent, as: 'titulaire', attributes: ['idagents', 'nom', 'prenom', 'matricule', 'email'] }],
  }) || await getProfil();
  const interims = await InterimDrh.findAll({
    include: [{ model: Agent, as: 'agent', attributes: ['idagents', 'nom', 'prenom', 'matricule'] }],
    order: [['dateDebut', 'DESC']],
    limit: 20,
  });
  const signataire = await getSignataireActif();
  return {
    titulaire: profil.titulaire
      ? { idagents: profil.titulaire.idagents, nom: profil.titulaire.nom, prenom: profil.titulaire.prenom,
        matricule: profil.titulaire.matricule, email: profil.titulaire.email }
      : null,
    nommePar: profil.nommePar,
    nommeLe: profil.nommeLe,
    signatureDeposeeLe: profil.signature_path ? profil.signatureDeposeeLe : null,
    cachetDeposeLe: profil.cachet_path ? profil.cachetDeposeLe : null,
    signataireActif: signataire ? { type: signataire.type, agentId: signataire.agentId, pret: !!(signataire.signature_path && signataire.cachet_path) } : null,
    interims: interims.map(formaterInterim),
  };
};

const getAgentActif = async (agentId) => {
  const agent = await Agent.findOne({ where: { idagents: agentId, del: 0 } });
  if (!agent) throw erreur('Agent introuvable', 404);
  return agent;
};

/** Admin : nommer le DRH titulaire (le profil est retiré du précédent, sa signature effacée). */
const nommerTitulaire = async ({ agentId, auteur, auteurAgentId, ip }) => {
  const agent = await getAgentActif(agentId);
  const profil = await getProfil();
  if (profil.agent_idagents === agent.idagents) return getVue();

  const enConflit = (await interimsNonTermines()).filter((i) => i.agent_idagents === agent.idagents);
  if (enConflit.length) {
    throw erreur(`${nomAgent(agent)} est intérimaire du DRH : arrêtez d'abord son intérim`);
  }

  const ancienTitulaire = profil.agent_idagents;
  const ancienneSignature = profil.signature_path;
  await profil.update({
    agent_idagents: agent.idagents, nommePar: auteur, nommeLe: new Date(),
    signature_path: null, signatureDeposeeLe: null,
  });
  if (ancienneSignature) fileStorage.deleteFile(ancienneSignature);

  await auditService.log({
    agentId: auteurAgentId, agentNom: auteur, module: 'DRH', action: 'DRH_TITULAIRE_NOMME', entityId: agent.idagents, ip,
    details: { nouveau: agent.idagents, ancien: ancienTitulaire },
  });
  return getVue();
};

/** Admin : retirer le profil DRH (plus aucun titulaire ; le cachet est conservé). */
const retirerTitulaire = async ({ auteur, auteurAgentId, ip }) => {
  const profil = await getProfil();
  if (!profil.agent_idagents) return getVue();
  const ancien = profil.agent_idagents;
  const ancienneSignature = profil.signature_path;
  await profil.update({ agent_idagents: null, nommePar: auteur, nommeLe: new Date(), signature_path: null, signatureDeposeeLe: null });
  if (ancienneSignature) fileStorage.deleteFile(ancienneSignature);
  await auditService.log({
    agentId: auteurAgentId, agentNom: auteur, module: 'DRH', action: 'DRH_TITULAIRE_RETIRE', entityId: ancien, ip,
  });
  return getVue();
};

/** DRH titulaire ou admin : nommer un intérimaire sur une période (un seul intérim à la fois). */
const nommerInterim = async ({ agentId, dateDebut, dateFin, auteur, auteurAgentId, parAdmin, ip }) => {
  const profil = await getProfil();
  if (!parAdmin && profil.agent_idagents !== auteurAgentId) throw erreur('Seul le DRH titulaire peut nommer un intérimaire', 403);
  if (!profil.agent_idagents) throw erreur('Aucun DRH titulaire : nommez d\'abord le titulaire');

  const format = /^\d{4}-\d{2}-\d{2}$/;
  if (!format.test(dateDebut || '') || !format.test(dateFin || '')) throw erreur('Dates de début et de fin requises (AAAA-MM-JJ)');
  if (dateDebut < aujourdhui()) throw erreur('La date de début ne peut pas être passée');
  if (dateFin < dateDebut) throw erreur('La date de fin doit être après la date de début');

  const agent = await getAgentActif(agentId);
  if (agent.idagents === profil.agent_idagents) throw erreur('Le DRH titulaire ne peut pas être son propre intérimaire');

  const chevauchement = (await interimsNonTermines())
    .find((i) => i.dateDebut <= dateFin && i.dateFin >= dateDebut);
  if (chevauchement) {
    throw erreur(`Un intérim existe déjà du ${chevauchement.dateDebut} au ${chevauchement.dateFin} : arrêtez-le ou choisissez une autre période`);
  }

  const interim = await InterimDrh.create({ agent_idagents: agent.idagents, dateDebut, dateFin, nommePar: auteur });
  await auditService.log({
    agentId: auteurAgentId, agentNom: auteur, module: 'DRH', action: 'DRH_INTERIM_NOMME', entityId: interim.id, ip,
    details: { agent: agent.idagents, dateDebut, dateFin, parAdmin: !!parAdmin },
  });
  return getVue();
};

/** DRH titulaire ou admin : arrêter un intérim en cours ou à venir. */
const arreterInterim = async ({ id, auteur, auteurAgentId, parAdmin, ip }) => {
  const profil = await getProfil();
  if (!parAdmin && profil.agent_idagents !== auteurAgentId) throw erreur('Seul le DRH titulaire peut arrêter un intérim', 403);
  const interim = await InterimDrh.findByPk(id);
  if (!interim) throw erreur('Intérim introuvable', 404);
  if (interim.arreteLe || interim.dateFin < aujourdhui()) throw erreur('Cet intérim est déjà terminé');
  await interim.update({ arreteLe: new Date(), arretePar: auteur });
  await auditService.log({
    agentId: auteurAgentId, agentNom: auteur, module: 'DRH', action: 'DRH_INTERIM_ARRETE', entityId: interim.id, ip,
    details: { parAdmin: !!parAdmin },
  });
  return getVue();
};

/** Agents actifs proposables (titulaire ou intérimaire). */
const listerAgents = async () => {
  const agents = await Agent.findAll({
    where: { del: 0 },
    attributes: ['idagents', 'nom', 'prenom', 'matricule'],
    include: [{ model: Direction, as: 'directionDirecte', attributes: ['accronyme'], required: false }],
    order: [['nom', 'ASC'], ['prenom', 'ASC']],
  });
  return agents.map((a) => ({
    idagents: a.idagents, nom: a.nom, prenom: a.prenom, matricule: a.matricule, direction: a.directionDirecte?.accronyme || null,
  }));
};

module.exports = {
  getEtatAgent,
  getSignataireActif,
  deposerImage,
  lireImage,
  getVue,
  nommerTitulaire,
  retirerTitulaire,
  nommerInterim,
  arreterInterim,
  listerAgents,
};
