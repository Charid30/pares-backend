// src/services/drh.service.js
// Profil DRH : signataire unique des conventions et attestations de stage.
//
// Règles (validées avec l'administration le 2026-10-23) :
//   - Profil UNIQUE (table profil_drh, ligne id = 1) : un COMPTE DÉDIÉ créé par l'admin (rôle DRH, sans profil
//     agent), ou depuis le 2026-12-28 le COMPTE D'UN AGENT EXISTANT, qui garde son espace, ses rôles et son mot de
//     passe et signe depuis « Documents à signer ». Changer de titulaire supprime le compte dédié précédent, jamais
//     un compte d'agent (il perd seulement le profil DRH). La signature est personnelle (effacée au changement de
//     titulaire) ; le cachet est celui de la DRH (conservé).
//   - À sa connexion, le titulaire doit déposer sa signature et le cachet s'ils manquent (etapesRequises).
//   - Intérim : nommé par le DRH titulaire ou l'admin, sur une période précise (dates incluses), un seul à la
//     fois. Il garde son compte agent. Pendant la période, SEUL l'intérimaire signe, avec sa propre signature
//     (déposée à sa connexion) et le cachet de la DRH.
//   - Les images (PNG à fond transparent, préparées par le navigateur) sont rangées dans
//     uploads/signatures-drh/ ; seul leur propriétaire peut les afficher. Remplacer une image déjà déposée
//     ou la supprimer demande le mot de passe. L'admin peut supprimer (sans la voir) la signature du titulaire ou le
//     cachet : l'image est alors redemandée au DRH. Les documents déjà signés ne changent pas.
const { Op } = require('sequelize');
const { ProfilDrh, InterimDrh, Agent, User, UserAgent, Role, Direction, sequelize } = require('../models');
const fileStorage = require('../utils/fileStorage.util');
const auditService = require('./audit.service');
const { includesDirectionsAgent, getAgentDirections } = require('../utils/agentDirections.util');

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
 * @returns {Promise<{ type: 'TITULAIRE'|'INTERIM', userId: number|null, agentId: number|null, nom: string,
 *   titre: string|null, signature_path: string|null, cachet_path: string|null } | null>}
 */
const getSignataireActif = async () => {
  const profil = await getProfil();
  const interim = await getInterimEnCours();
  if (interim) {
    const agent = await Agent.findByPk(interim.agent_idagents);
    return {
      type: 'INTERIM', userId: null, agentId: interim.agent_idagents, nom: nomAgent(agent), titre: null,
      signature_path: interim.signature_path, cachet_path: profil.cachet_path,
    };
  }
  if (!profil.user_idusers) return null;
  return {
    type: 'TITULAIRE', userId: profil.user_idusers, agentId: null, nom: nomAgent(profil), titre: profil.titre,
    signature_path: profil.signature_path, cachet_path: profil.cachet_path,
  };
};

/**
 * État DRH de l'utilisateur connecté (renvoyé à la connexion et par /auth/profile) : titulaire par son compte,
 * intérimaire par son profil agent.
 * @returns {Promise<null | { estTitulaire: boolean, interim: object|null, estSignataireActif: boolean,
 *   etapesRequises: ('SIGNATURE'|'CACHET')[], nom?: string, prenom?: string, email?: string }>}
 */
const getEtat = async ({ userId = null, agentId = null }) => {
  if (!userId && !agentId) return null;
  const profil = await getProfil();
  const estTitulaire = !!userId && profil.user_idusers === userId;
  const jour = aujourdhui();
  const interim = agentId ? await InterimDrh.findOne({
    where: { agent_idagents: agentId, arreteLe: null, dateDebut: { [Op.lte]: jour }, dateFin: { [Op.gte]: jour } },
  }) : null;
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
    ...(estTitulaire ? { nom: profil.nom, prenom: profil.prenom, email: profil.email } : {}),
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
    throw erreur('Mot de passe incorrect : il est demandé pour modifier ou supprimer une image déjà déposée', 403);
  }
};

/**
 * Dépôt (ou remplacement) d'une image par le DRH connecté.
 * - SIGNATURE : celle du titulaire, ou celle de l'intérimaire pendant son intérim.
 * - CACHET : déposé par le titulaire, ou par l'intérimaire s'il n'y en a encore aucun.
 */
const deposerImage = async ({ type, fichier, agentId, userId, motDePasse, auteur, ip }) => {
  if (!['SIGNATURE', 'CACHET'].includes(type)) throw erreur('Type d\'image inconnu');
  verifierPng(fichier);
  const etat = await getEtat({ userId, agentId });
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
  return getEtat({ userId, agentId });
};

/**
 * Suppression d'une image : par le DRH connecté (mot de passe exigé ; cachet : titulaire seulement) ou par l'admin
 * (signature du titulaire ou cachet). Plus aucune signature n'est possible tant que l'image n'est pas redéposée.
 */
const supprimerImage = async ({ type, agentId, userId, motDePasse, parAdmin = false, auteur, ip }) => {
  if (!['SIGNATURE', 'CACHET'].includes(type)) throw erreur('Type d\'image inconnu');
  const etat = parAdmin ? null : await getEtat({ userId, agentId });
  if (!parAdmin && !etat) throw erreur('Réservé au DRH titulaire ou à son intérimaire', 403);
  if (type === 'CACHET' && !parAdmin && !etat.estTitulaire) throw erreur('Seul le DRH titulaire peut supprimer le cachet', 403);

  const interim = type === 'SIGNATURE' && etat?.interim;
  const cible = interim ? await InterimDrh.findByPk(interim.id) : await getProfil();
  const [champ, champDate] = type === 'CACHET' ? ['cachet_path', 'cachetDeposeLe'] : ['signature_path', 'signatureDeposeeLe'];
  const chemin = cible[champ];
  if (!chemin) throw erreur('Aucune image déposée', 404);
  if (!parAdmin) await verifierMotDePasse(userId, motDePasse);

  await cible.update({ [champ]: null, [champDate]: null });
  fileStorage.deleteFile(chemin);
  await auditService.log({
    agentId, agentNom: auteur, module: 'DRH', action: `DRH_${type}_SUPPRIME`, ip, details: { interim: !!interim, parAdmin },
  });
  return parAdmin ? getVue() : getEtat({ userId, agentId });
};

/** Image du DRH connecté (lui seul peut la voir). */
const lireImage = async ({ type, userId, agentId }) => {
  const etat = await getEtat({ userId, agentId });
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
    include: [{ model: User, as: 'compte', attributes: ['idusers', 'username'] }],
  }) || await getProfil();
  const interims = await InterimDrh.findAll({
    include: [{ model: Agent, as: 'agent', attributes: ['idagents', 'nom', 'prenom', 'matricule'] }],
    order: [['dateDebut', 'DESC']],
    limit: 20,
  });
  const signataire = await getSignataireActif();
  return {
    titulaire: profil.user_idusers
      ? {
        nom: profil.nom, prenom: profil.prenom, email: profil.email, titre: profil.titre, username: profil.compte?.username || null,
        compteAgent: await estCompteAgent(profil.user_idusers), // agent existant : son compte est conservé s'il est remplacé
      }
      : null,
    nommePar: profil.nommePar,
    nommeLe: profil.nommeLe,
    signatureDeposeeLe: profil.signature_path ? profil.signatureDeposeeLe : null,
    cachetDeposeLe: profil.cachet_path ? profil.cachetDeposeLe : null,
    signataireActif: signataire ? { type: signataire.type, nom: signataire.nom, pret: !!(signataire.signature_path && signataire.cachet_path) } : null,
    interims: interims.map(formaterInterim),
  };
};

const getAgentActif = async (agentId) => {
  const agent = await Agent.findOne({ where: { idagents: agentId, del: 0 } });
  if (!agent) throw erreur('Agent introuvable', 404);
  return agent;
};

/** Le titulaire est-il un agent existant (et non un compte créé pour le DRH) ? */
const estCompteAgent = async (userId, transaction) =>
  (await UserAgent.count({ where: { users_idusers: userId }, transaction })) > 0;

/** Supprime le compte dédié du titulaire sortant ; le compte d'un agent est conservé tel quel. */
const supprimerCompteTitulaire = async (profil, transaction) => {
  if (profil.user_idusers && !(await estCompteAgent(profil.user_idusers, transaction))) await User.update({ del: 1 }, { where: { idusers: profil.user_idusers }, transaction });
};

/** Admin : créer le compte du DRH titulaire. Le compte dédié précédent est supprimé et sa signature effacée. */
const creerCompteTitulaire = async ({ nom, prenom, email, titre, username, motDePasse, auteur, auteurAgentId, ip }) => {
  if (!nom?.trim() || !prenom?.trim() || !email?.trim()) throw erreur('Nom, prénom et e-mail requis');
  if (!/^\S{3,}$/.test(username || '')) throw erreur('Nom d\'utilisateur requis, en un seul mot');
  if (!motDePasse || motDePasse.length < 8) throw erreur('Mot de passe de 8 caractères au minimum');

  const role = await Role.findOne({ where: { accronyme: 'DRH', del: 0 } });
  if (!role) throw erreur('Rôle DRH introuvable : migration à passer');
  // Unique en base, comptes supprimés compris
  if (await User.findOne({ where: { username }, attributes: ['idusers'] })) throw erreur('Ce nom d\'utilisateur est déjà utilisé');

  const profil = await getProfil();
  const ancienneSignature = profil.signature_path;
  const ancienCompte = profil.user_idusers;
  await sequelize.transaction(async (transaction) => {
    await supprimerCompteTitulaire(profil, transaction);
    const user = await User.create({
      username, password: motDePasse, role_idrole: role.idrole, doitChangerMotDePasse: true,
    }, { transaction });
    await profil.update({
      user_idusers: user.idusers, nom: nom.trim(), prenom: prenom.trim(), email: email.trim(), titre: titre?.trim() || null,
      nommePar: auteur, nommeLe: new Date(), signature_path: null, signatureDeposeeLe: null,
    }, { transaction });
  });
  if (ancienneSignature) fileStorage.deleteFile(ancienneSignature);

  await auditService.log({
    agentId: auteurAgentId, agentNom: auteur, module: 'DRH', action: 'DRH_COMPTE_CREE', entityId: profil.user_idusers, ip,
    details: { ancienCompte },
  });
  return getVue();
};

/**
 * Agents pouvant devenir DRH titulaire : compte de connexion actif, hors administrateurs (leur espace n'a pas l'écran
 * de signature), comptes d'intérim (actifs seulement par périodes) et titulaire actuel.
 */
const chargerAgentsEligibles = async (agentId) => {
  const profil = await getProfil();
  const agents = await Agent.findAll({
    where: { del: 0, actif: true, compteInterim: false, ...(agentId ? { idagents: agentId } : {}) },
    attributes: ['idagents', 'nom', 'prenom', 'matricule', 'email'],
    include: [
      {
        model: User, as: 'users', where: { del: 0 }, required: true, attributes: ['idusers', 'username', 'role_idrole'], through: { attributes: [] },
        include: [
          { model: Role, as: 'role', attributes: ['accronyme'], required: false },
          { model: Role, as: 'additionalRoles', attributes: ['accronyme'], through: { attributes: [] }, required: false },
        ],
      },
      ...includesDirectionsAgent(),
    ],
    order: [['nom', 'ASC'], ['prenom', 'ASC']],
  });
  return agents.filter(({ users: [compte] }) => compte.idusers !== profil.user_idusers
    && ![compte.role, ...(compte.additionalRoles || [])].some((r) => r?.accronyme === 'ADMIN'));
};

const listerComptes = async () => {
  const agents = await chargerAgentsEligibles();
  return agents.map((a) => ({
    idagents: a.idagents, nom: a.nom, prenom: a.prenom, matricule: a.matricule, email: a.email, username: a.users[0].username,
    direction: getAgentDirections(a).map((d) => d.accronyme || d.nom).join(', ') || null,
  }));
};

/** Admin : nommer DRH titulaire un agent existant. Il garde son compte, son mot de passe, ses rôles et son espace. */
const nommerTitulaireExistant = async ({ agentId, titre, auteur, auteurAgentId, ip }) => {
  const [agent] = agentId ? await chargerAgentsEligibles(agentId) : [];
  if (!agent) throw erreur('Choisissez un agent actif, avec un compte de connexion, qui n\'est ni administrateur ni déjà DRH titulaire');
  if (!agent.email) throw erreur('Cet agent n\'a pas d\'adresse e-mail : complétez sa fiche d\'abord');

  const profil = await getProfil();
  const ancienneSignature = profil.signature_path;
  const ancienCompte = profil.user_idusers;
  await sequelize.transaction(async (transaction) => {
    await supprimerCompteTitulaire(profil, transaction);
    // Il devient titulaire : ses propres intérims du DRH n'ont plus d'objet
    await InterimDrh.update({ arreteLe: new Date(), arretePar: auteur }, {
      where: { agent_idagents: agent.idagents, arreteLe: null, dateFin: { [Op.gte]: aujourdhui() } }, transaction,
    });
    await profil.update({
      user_idusers: agent.users[0].idusers, nom: agent.nom, prenom: agent.prenom, email: agent.email, titre: titre?.trim() || null,
      nommePar: auteur, nommeLe: new Date(), signature_path: null, signatureDeposeeLe: null,
    }, { transaction });
  });
  if (ancienneSignature) fileStorage.deleteFile(ancienneSignature);

  await auditService.log({
    agentId: auteurAgentId, agentNom: auteur, module: 'DRH', action: 'DRH_AGENT_NOMME', entityId: profil.user_idusers, ip,
    details: { agent: agent.idagents, ancienCompte },
  });
  return getVue();
};

/** Admin : modifier l'identité imprimée sur les documents, sans changer de titulaire. */
const modifierIdentite = async ({ nom, prenom, email, titre, auteur, auteurAgentId, ip }) => {
  const profil = await getProfil();
  if (!profil.user_idusers) throw erreur('Aucun DRH titulaire');
  if (!nom?.trim() || !prenom?.trim() || !email?.trim()) throw erreur('Nom, prénom et e-mail requis');
  await profil.update({ nom: nom.trim(), prenom: prenom.trim(), email: email.trim(), titre: titre?.trim() || null });
  await auditService.log({ agentId: auteurAgentId, agentNom: auteur, module: 'DRH', action: 'DRH_IDENTITE_MODIFIEE', entityId: profil.user_idusers, ip });
  return getVue();
};

/** Admin : retirer le DRH titulaire (compte dédié supprimé, compte d'agent conservé ; le cachet est conservé). */
const retirerTitulaire = async ({ auteur, auteurAgentId, ip }) => {
  const profil = await getProfil();
  if (!profil.user_idusers) return getVue();
  const ancien = profil.user_idusers;
  const ancienneSignature = profil.signature_path;
  await sequelize.transaction(async (transaction) => {
    await supprimerCompteTitulaire(profil, transaction);
    await profil.update({
      user_idusers: null, nom: null, prenom: null, email: null, titre: null,
      nommePar: auteur, nommeLe: new Date(), signature_path: null, signatureDeposeeLe: null,
    }, { transaction });
  });
  if (ancienneSignature) fileStorage.deleteFile(ancienneSignature);
  await auditService.log({
    agentId: auteurAgentId, agentNom: auteur, module: 'DRH', action: 'DRH_TITULAIRE_RETIRE', entityId: ancien, ip,
  });
  return getVue();
};

/** DRH titulaire ou admin : nommer un intérimaire sur une période (un seul intérim à la fois). */
const nommerInterim = async ({ agentId, dateDebut, dateFin, auteur, auteurAgentId, auteurUserId, parAdmin, ip }) => {
  const profil = await getProfil();
  if (!parAdmin && profil.user_idusers !== auteurUserId) throw erreur('Seul le DRH titulaire peut nommer un intérimaire', 403);
  if (!profil.user_idusers) throw erreur('Aucun DRH titulaire : créez d\'abord son compte');

  const format = /^\d{4}-\d{2}-\d{2}$/;
  if (!format.test(dateDebut || '') || !format.test(dateFin || '')) throw erreur('Dates de début et de fin requises (AAAA-MM-JJ)');
  if (dateDebut < aujourdhui()) throw erreur('La date de début ne peut pas être passée');
  if (dateFin < dateDebut) throw erreur('La date de fin doit être après la date de début');

  const agent = await getAgentActif(agentId);
  if (await UserAgent.count({ where: { agents_idagents: agent.idagents, users_idusers: profil.user_idusers } })) {
    throw erreur('Le DRH titulaire ne peut pas être son propre intérimaire');
  }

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
const arreterInterim = async ({ id, auteur, auteurAgentId, auteurUserId, parAdmin, ip }) => {
  const profil = await getProfil();
  if (!parAdmin && profil.user_idusers !== auteurUserId) throw erreur('Seul le DRH titulaire peut arrêter un intérim', 403);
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

/** Agents actifs proposables comme intérimaires. */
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
  getEtat,
  getSignataireActif,
  deposerImage,
  supprimerImage,
  lireImage,
  getVue,
  creerCompteTitulaire,
  listerComptes,
  nommerTitulaireExistant,
  modifierIdentite,
  retirerTitulaire,
  nommerInterim,
  arreterInterim,
  listerAgents,
};
