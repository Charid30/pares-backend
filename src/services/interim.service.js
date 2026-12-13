// src/services/interim.service.js
// Intérim des agents (2026-12-08, migration_prod_interim_agents.sql).
//
// Pendant l'absence d'un agent (titulaire), un intérimaire reçoit ses rôles et ses directions, sur une période
// [dateDebut, dateFin] (jours inclus). Deux types :
//   - COMPTE_DEDIE   : compte agent créé pour l'intérim (agents.compteInterim = 1). Ses droits sont exactement ceux
//                      du titulaire ; il n'est actif que pendant une période d'intérim, désactivé ensuite (visible par
//                      l'admin, réactivable en lui donnant une nouvelle période) ;
//   - AGENT_EXISTANT : un agent garde ses propres droits et reçoit EN PLUS ceux du titulaire pendant la période ;
//                      ce qui a été ajouté est noté (interim_droit_ajoute) pour ne retirer que cela à la fin.
// Les droits suivent le titulaire en continu (s'il change de rôle ou de direction, l'intérimaire aussi) : la
// synchronisation écrit les rôles (users.role_idrole, users_roles) et les directions (agents_directions), si bien que
// listes, filtres par direction, permissions et notifications fonctionnent sans autre changement.
// Elle tourne : toutes les 15 min (interimJob), à la connexion de l'intérimaire, après chaque action de l'admin et
// après la modification d'un titulaire (user.service.updateAgent).
// La session d'un intérimaire porte les numéros de ses intérims (jeton) : dès que l'un d'eux se termine ou est arrêté,
// auth.middleware la coupe (reconnexion avec ses seuls droits ; un compte dédié ne peut plus se connecter).

const { Op } = require('sequelize');
const {
  sequelize, Agent, User, Role, UserRole, UserAgent, AgentDirection, InterimAgent, InterimDroitAjoute,
} = require('../models');
const { includesDirectionsAgent, getAgentDirectionIds } = require('../utils/agentDirections.util');

const TYPES = { COMPTE_DEDIE: 'COMPTE_DEDIE', AGENT_EXISTANT: 'AGENT_EXISTANT' };
const MODES = ['NOUVEAU_COMPTE', 'AGENT_EXISTANT', 'COMPTE_INTERIM'];

// ─── Dates (jours locaux du serveur, format AAAA-MM-JJ) ────────────────────────────

const formatJour = (d) => {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};
const aujourdHui = () => formatJour(new Date());
const jourValide = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v));

/** Intérim en vigueur un jour donné : non arrêté et dateDebut ≤ jour ≤ dateFin. */
const whereEnVigueur = (jour = aujourdHui()) => ({
  arrete: false,
  dateDebut: { [Op.lte]: jour },
  dateFin: { [Op.gte]: jour },
});

/** ARRETE | A_VENIR | EN_COURS | TERMINE */
const statutInterim = (interim, jour = aujourdHui()) => {
  if (interim.arrete) return 'ARRETE';
  if (interim.dateDebut > jour) return 'A_VENIR';
  if (interim.dateFin < jour) return 'TERMINE';
  return 'EN_COURS';
};

const nomAgent = (a) => (a ? `${a.prenom || ''} ${a.nom || ''}`.trim() : '');
const unique = (arr) => [...new Set(arr)];
const sauf = (arr, retirer) => arr.filter((v) => !retirer.includes(v));

// ─── Droits d'un agent ─────────────────────────────────────────────────────────────

const chargerAgent = (idagents, transaction) => Agent.findOne({
  where: { idagents, del: 0 },
  include: [
    ...includesDirectionsAgent(),
    {
      model: User, as: 'users', where: { del: 0 }, required: false, through: { attributes: [] },
      include: [
        { model: Role, as: 'role', attributes: ['idrole', 'accronyme'] },
        { model: Role, as: 'additionalRoles', attributes: ['idrole', 'accronyme'], through: { attributes: [] } },
      ],
    },
  ],
  transaction,
});

/** Rôles (principal en tête) et directions effectifs d'un agent chargé par chargerAgent. */
const droitsDe = (agent) => {
  const user = agent?.users?.[0] || null;
  const roles = [];
  if (user?.role) roles.push(user.role);
  for (const r of user?.additionalRoles || []) roles.push(r);
  return {
    user,
    roleIds: unique(roles.map((r) => r.idrole)),
    estAdmin: roles.some((r) => r.accronyme === 'ADMIN'),
    directionIds: unique(getAgentDirectionIds(agent)),
  };
};

// ─── Synchronisation ───────────────────────────────────────────────────────────────

/** Écrit exactement `cibles` comme rôles additionnels (users_roles) de l'utilisateur. */
const ecrireRolesAdditionnels = async (userId, actuels, cibles, transaction) => {
  const aRetirer = sauf(actuels, cibles);
  const aAjouter = sauf(cibles, actuels);
  if (aRetirer.length) {
    await UserRole.destroy({ where: { users_idusers: userId, role_idrole: { [Op.in]: aRetirer } }, transaction });
  }
  if (aAjouter.length) {
    await UserRole.bulkCreate(aAjouter.map((rid) => ({ users_idusers: userId, role_idrole: rid })), { transaction });
  }
};

/** Écrit exactement `cibles` comme directions cochées (agents_directions) de l'agent. */
const ecrireDirections = async (agentId, actuelles, cibles, transaction) => {
  const aRetirer = sauf(actuelles, cibles);
  const aAjouter = sauf(cibles, actuelles);
  if (aRetirer.length) {
    await AgentDirection.destroy({
      where: { agent_idagents: agentId, direction_iddirection: { [Op.in]: aRetirer } }, transaction,
    });
  }
  if (aAjouter.length) {
    await AgentDirection.bulkCreate(
      aAjouter.map((d) => ({ agent_idagents: agentId, direction_iddirection: d })), { transaction },
    );
  }
};

const ecrireDroitsAjoutes = async (agentId, nature, actuels, cibles, transaction) => {
  const aRetirer = sauf(actuels, cibles);
  const aAjouter = sauf(cibles, actuels);
  if (aRetirer.length) {
    await InterimDroitAjoute.destroy({
      where: { agent_idagents: agentId, nature, valeur: { [Op.in]: aRetirer } }, transaction,
    });
  }
  if (aAjouter.length) {
    await InterimDroitAjoute.bulkCreate(
      aAjouter.map((v) => ({ agent_idagents: agentId, nature, valeur: v })), { transaction },
    );
  }
};

/**
 * Met les droits d'un intérimaire en accord avec ses intérims en vigueur aujourd'hui.
 * @returns {Promise<{ enVigueur: number }>}
 */
const synchroniserAgent = async (interimaireId) => {
  const jour = aujourdHui();
  const transaction = await sequelize.transaction();
  let interimsEnVigueur = [];
  let agent;
  try {
    agent = await chargerAgent(interimaireId, transaction);
    if (!agent) { await transaction.commit(); return { enVigueur: 0 }; }
    const { user } = droitsDe(agent);
    if (!user) { await transaction.commit(); return { enVigueur: 0 }; }

    interimsEnVigueur = await InterimAgent.findAll({
      where: { interimaire_idagents: interimaireId, ...whereEnVigueur(jour) },
      order: [['dateDebut', 'ASC'], ['idinterim', 'ASC']],
      transaction,
    });

    // Droits des titulaires (un titulaire supprimé ne transmet plus rien)
    const droitsTitulaires = [];
    for (const it of interimsEnVigueur) {
      const titulaire = await chargerAgent(it.titulaire_idagents, transaction);
      if (titulaire) droitsTitulaires.push(droitsDe(titulaire));
    }
    const rolesVoulus = unique(droitsTitulaires.flatMap((d) => d.roleIds));
    const directionsVoulues = unique(droitsTitulaires.flatMap((d) => d.directionIds));

    const additionnelsActuels = (user.additionalRoles || []).map((r) => r.idrole);
    const directionsCochees = (agent.directions || []).map((d) => d.iddirection);

    if (agent.compteInterim) {
      // Compte dédié : exactement les droits du (des) titulaire(s), actif seulement pendant l'intérim
      if (droitsTitulaires.length && rolesVoulus.length) {
        const principal = droitsTitulaires[0].roleIds[0] || rolesVoulus[0];
        if (user.role_idrole !== principal) await user.update({ role_idrole: principal }, { transaction });
        await ecrireRolesAdditionnels(user.idusers, additionnelsActuels, sauf(rolesVoulus, [principal]), transaction);
        await ecrireDirections(agent.idagents, directionsCochees, directionsVoulues, transaction);
        await agent.update({
          actif: true,
          service_idservice: null,
          direction_iddirection: directionsVoulues[0] || null,
          lastModifiedDate: new Date(),
        }, { transaction });
      } else if (agent.actif) {
        await agent.update({ actif: false, lastModifiedDate: new Date() }, { transaction });
      }
    } else {
      // Agent existant : ses droits propres + ceux des titulaires, en retirant ensuite seulement l'ajouté
      const ajouts = await InterimDroitAjoute.findAll({ where: { agent_idagents: agent.idagents }, transaction });
      const rolesAjoutes = ajouts.filter((a) => a.nature === 'ROLE').map((a) => a.valeur);
      const directionsAjoutees = ajouts.filter((a) => a.nature === 'DIRECTION').map((a) => a.valeur);

      // Rôles
      const rolesPropres = sauf(additionnelsActuels, rolesAjoutes);
      const nouveauxRoles = sauf(rolesVoulus, [user.role_idrole, ...rolesPropres]);
      await ecrireRolesAdditionnels(user.idusers, additionnelsActuels, [...rolesPropres, ...nouveauxRoles], transaction);
      await ecrireDroitsAjoutes(agent.idagents, 'ROLE', rolesAjoutes, nouveauxRoles, transaction);

      // Directions : les directions cochées priment sur celles du service ; si l'agent n'a que son service (ou sa
      // direction historique), on coche aussi celles-ci pour qu'il les garde pendant l'intérim. Un agent sans aucune
      // direction voit déjà toutes les directions : on n'y touche pas.
      const directionsPropres = sauf(directionsCochees, directionsAjoutees);
      let directionsEffectivesPropres = directionsPropres;
      if (!directionsEffectivesPropres.length) {
        if (agent.service?.directions?.length) directionsEffectivesPropres = agent.service.directions.map((d) => d.iddirection);
        else if (agent.direction_iddirection) directionsEffectivesPropres = [agent.direction_iddirection];
      }
      let cibles = directionsPropres;
      if (directionsVoulues.length && directionsEffectivesPropres.length) {
        cibles = unique([...directionsEffectivesPropres, ...directionsVoulues]);
      }
      await ecrireDirections(agent.idagents, directionsCochees, cibles, transaction);
      await ecrireDroitsAjoutes(agent.idagents, 'DIRECTION', directionsAjoutees, sauf(cibles, directionsPropres), transaction);
    }

    await transaction.commit();
  } catch (err) {
    await transaction.rollback();
    throw err;
  }

  await notifierDebutsEtFins(interimaireId, agent).catch((e) => console.error('[Interim] notification :', e.message));
  return { enVigueur: interimsEnVigueur.length };
};

/** Prévient l'intérimaire (cloche + push) au début de chaque intérim et à la fin de ceux d'un agent existant. */
const notifierDebutsEtFins = async (interimaireId, agent) => {
  const inapp = require('./inapp.service');
  const jour = aujourdHui();
  const interims = await InterimAgent.findAll({
    where: {
      interimaire_idagents: interimaireId,
      [Op.or]: [{ debutNotifie: false }, { debutNotifie: true, finNotifiee: false }],
    },
    include: [{ model: Agent, as: 'titulaire', attributes: ['nom', 'prenom'] }],
  });
  for (const it of interims) {
    const statut = statutInterim(it, jour);
    const titulaire = nomAgent(it.titulaire);
    if (!it.debutNotifie && statut === 'EN_COURS') {
      await inapp.push({
        recipientType: 'AGENT', recipientId: interimaireId, type: 'INTERIM_DEBUT',
        titre: 'Intérim commencé',
        message: `Vous assurez l'intérim de ${titulaire} jusqu'au ${it.dateFin.split('-').reverse().join('/')}. `
          + (agent?.compteInterim ? '' : 'Déconnectez-vous puis reconnectez-vous pour obtenir ses droits.'),
      });
      await it.update({ debutNotifie: true });
    } else if (it.debutNotifie && !it.finNotifiee && (statut === 'TERMINE' || statut === 'ARRETE')) {
      if (!agent?.compteInterim) {
        await inapp.push({
          recipientType: 'AGENT', recipientId: interimaireId, type: 'INTERIM_FIN',
          titre: 'Intérim terminé',
          message: `L'intérim de ${titulaire} est terminé : vous retrouvez vos droits habituels.`,
        });
      }
      await it.update({ finNotifiee: true });
    }
  }
};

/** Synchronise tous les agents concernés par un intérim (job). */
const synchroniserTout = async () => {
  const [interims, ajouts, comptes] = await Promise.all([
    InterimAgent.findAll({ attributes: ['interimaire_idagents'] }),
    InterimDroitAjoute.findAll({ attributes: ['agent_idagents'] }),
    Agent.findAll({ where: { compteInterim: true, del: 0 }, attributes: ['idagents'] }),
  ]);
  const ids = unique([
    ...interims.map((i) => i.interimaire_idagents),
    ...ajouts.map((a) => a.agent_idagents),
    ...comptes.map((a) => a.idagents),
  ]);
  let enVigueur = 0;
  for (const id of ids) {
    try {
      enVigueur += (await synchroniserAgent(id)).enVigueur;
    } catch (err) {
      console.error(`[Interim] synchronisation de l'agent ${id} :`, err.message);
    }
  }
  return { agents: ids.length, enVigueur };
};

/** Après la modification d'un titulaire : ses intérimaires en cours suivent ses nouveaux droits. */
const synchroniserPourTitulaire = async (titulaireId) => {
  const interims = await InterimAgent.findAll({
    where: { titulaire_idagents: titulaireId, ...whereEnVigueur() },
    attributes: ['interimaire_idagents'],
  });
  for (const id of unique(interims.map((i) => i.interimaire_idagents))) {
    await synchroniserAgent(id).catch((e) => console.error(`[Interim] synchronisation de l'agent ${id} :`, e.message));
  }
};

// ─── Session ───────────────────────────────────────────────────────────────────────

/** Numéros des intérims en vigueur d'un agent (mis dans le jeton à la connexion). */
const idsInterimsEnVigueur = async (agentId) => {
  if (!agentId) return [];
  const rows = await InterimAgent.findAll({
    where: { interimaire_idagents: agentId, ...whereEnVigueur() }, attributes: ['idinterim'],
  });
  return rows.map((r) => r.idinterim);
};

/** Tous les intérims du jeton sont-ils encore en vigueur ? (sinon la session est coupée) */
const interimsToujoursEnVigueur = async (ids) => {
  if (!Array.isArray(ids) || !ids.length) return true;
  const n = await InterimAgent.count({ where: { idinterim: { [Op.in]: ids }, ...whereEnVigueur() } });
  return n === unique(ids).length;
};

// ─── Gestion par l'admin ───────────────────────────────────────────────────────────

const ATTRIBUTS_AGENT = ['idagents', 'nom', 'prenom', 'matricule', 'email', 'actif', 'compteInterim', 'del'];

const presenter = (it, jour = aujourdHui()) => {
  const j = it.toJSON();
  return { ...j, statut: statutInterim(j, jour) };
};

const lister = async () => {
  const jour = aujourdHui();
  const rows = await InterimAgent.findAll({
    include: [
      { model: Agent, as: 'titulaire', attributes: ATTRIBUTS_AGENT },
      {
        model: Agent, as: 'interimaire', attributes: ATTRIBUTS_AGENT,
        include: [{ model: User, as: 'users', attributes: ['username'], through: { attributes: [] }, required: false }],
      },
    ],
    order: [['dateDebut', 'DESC'], ['idinterim', 'DESC']],
  });
  return rows.map((r) => presenter(r, jour));
};

const getById = async (id) => {
  const it = await InterimAgent.findByPk(id, {
    include: [
      { model: Agent, as: 'titulaire', attributes: ATTRIBUTS_AGENT },
      {
        model: Agent, as: 'interimaire', attributes: ATTRIBUTS_AGENT,
        include: [{ model: User, as: 'users', attributes: ['username'], through: { attributes: [] }, required: false }],
      },
    ],
  });
  if (!it) throw new Error('Intérim introuvable');
  return presenter(it);
};

/** Contrôle des dates ; `debutModifiable` = false pour un intérim déjà commencé. */
const verifierPeriode = (dateDebut, dateFin) => {
  if (!jourValide(dateDebut) || !jourValide(dateFin)) throw new Error('Dates de début et de fin requises (AAAA-MM-JJ)');
  if (dateFin < dateDebut) throw new Error('La date de fin doit être postérieure ou égale à la date de début');
  if (dateFin < aujourdHui()) throw new Error('La période est déjà passée : la date de fin doit être aujourd\'hui ou plus tard');
};

/** Un même intérimaire ne remplace pas deux fois le même titulaire sur des jours communs ; un compte dédié n'a
 *  qu'un intérim à la fois. */
const verifierChevauchement = async ({ interimaireId, titulaireId, compteDedie, dateDebut, dateFin, saufId }) => {
  const where = {
    interimaire_idagents: interimaireId,
    arrete: false,
    dateDebut: { [Op.lte]: dateFin },
    dateFin: { [Op.gte]: dateDebut },
  };
  if (!compteDedie) where.titulaire_idagents = titulaireId;
  if (saufId) where.idinterim = { [Op.ne]: saufId };
  const autre = await InterimAgent.findOne({ where });
  if (autre) {
    throw new Error(compteDedie
      ? 'Ce compte d\'intérim a déjà un intérim sur une partie de cette période'
      : 'Cet agent assure déjà l\'intérim de ce titulaire sur une partie de cette période');
  }
};

const creerCompteDedie = async (compte, titulaire, auteur, transaction) => {
  const { nom, prenom, matricule, email, username, password } = compte || {};
  if (![nom, prenom, matricule, email, username, password].every((v) => typeof v === 'string' && v.trim())) {
    throw new Error('Nom, prénom, matricule, e-mail, identifiant et mot de passe du compte d\'intérim sont requis');
  }
  if (password.length < 8) throw new Error('Le mot de passe doit contenir au moins 8 caractères');
  if (!/^\S+@\S+\.\S+$/.test(email.trim())) throw new Error('Adresse e-mail invalide');
  if (/\s/.test(username.trim())) throw new Error('L\'identifiant doit être en un seul mot');

  if (await Agent.findOne({ where: { matricule: matricule.trim(), del: 0 }, transaction })) throw new Error('Ce matricule est déjà utilisé');
  if (await Agent.findOne({ where: { email: email.trim(), del: 0 }, transaction })) throw new Error('Cette adresse e-mail est déjà utilisée par un autre agent');
  if (await User.findOne({ where: { username: username.trim(), del: 0 }, transaction })) throw new Error('Ce nom d\'utilisateur est déjà utilisé');

  const { roleIds } = droitsDe(titulaire);
  if (!roleIds.length) throw new Error('Le titulaire n\'a aucun rôle à transmettre');

  // Inactif tant que la période n'a pas commencé : la synchronisation lui donne ses droits et l'active
  const agent = await Agent.create({
    nom: nom.trim(), prenom: prenom.trim(), matricule: matricule.trim(), email: email.trim(),
    service_idservice: null, direction_iddirection: null,
    actif: false, compteInterim: true,
    createdBy: auteur, createdDate: new Date(),
  }, { transaction });
  const user = await User.create({
    username: username.trim(), password, role_idrole: roleIds[0], doitChangerMotDePasse: true,
  }, { transaction });
  await UserAgent.create({ users_idusers: user.idusers, agents_idagents: agent.idagents }, { transaction });
  return agent;
};

/**
 * Créer un intérim.
 * @param {object} data { titulaire_idagents, mode: NOUVEAU_COMPTE | AGENT_EXISTANT | COMPTE_INTERIM,
 *   interimaire_idagents (AGENT_EXISTANT, COMPTE_INTERIM = réactiver un compte d'intérim), compte (NOUVEAU_COMPTE),
 *   dateDebut, dateFin, motif }
 */
const creer = async (data, auteur) => {
  const { mode, dateDebut, dateFin } = data || {};
  if (!MODES.includes(mode)) throw new Error('Mode d\'intérim inconnu');
  verifierPeriode(dateDebut, dateFin);
  const motif = typeof data.motif === 'string' && data.motif.trim() ? data.motif.trim().slice(0, 255) : null;

  const titulaireId = parseInt(data.titulaire_idagents, 10);
  const titulaire = Number.isInteger(titulaireId) ? await chargerAgent(titulaireId) : null;
  if (!titulaire) throw new Error('Titulaire introuvable');
  if (titulaire.compteInterim) throw new Error('Un compte d\'intérim ne peut pas être titulaire');
  if (droitsDe(titulaire).estAdmin) throw new Error('L\'intérim d\'un administrateur n\'est pas possible (il donnerait tous les droits)');

  const transaction = await sequelize.transaction();
  let interim;
  let interimaireId;
  try {
    let type;
    if (mode === 'NOUVEAU_COMPTE') {
      const agent = await creerCompteDedie(data.compte, titulaire, auteur, transaction);
      interimaireId = agent.idagents;
      type = TYPES.COMPTE_DEDIE;
    } else {
      interimaireId = parseInt(data.interimaire_idagents, 10);
      const interimaire = Number.isInteger(interimaireId) ? await chargerAgent(interimaireId, transaction) : null;
      if (!interimaire) throw new Error('Intérimaire introuvable');
      if (interimaireId === titulaireId) throw new Error('Le titulaire ne peut pas assurer son propre intérim');
      if (mode === 'COMPTE_INTERIM') {
        if (!interimaire.compteInterim) throw new Error('Cet agent n\'est pas un compte d\'intérim');
        type = TYPES.COMPTE_DEDIE;
      } else {
        if (interimaire.compteInterim) throw new Error('Pour un compte d\'intérim, utilisez « Réactiver »');
        if (!interimaire.actif) throw new Error('Cet agent est désactivé');
        if (droitsDe(interimaire).estAdmin) throw new Error('Un administrateur a déjà tous les droits');
        type = TYPES.AGENT_EXISTANT;
      }
      await verifierChevauchement({
        interimaireId, titulaireId, compteDedie: type === TYPES.COMPTE_DEDIE, dateDebut, dateFin,
      });
    }

    interim = await InterimAgent.create({
      titulaire_idagents: titulaireId,
      interimaire_idagents: interimaireId,
      type, dateDebut, dateFin, motif,
      createdBy: auteur, createdDate: new Date(),
    }, { transaction });
    await transaction.commit();
  } catch (err) {
    await transaction.rollback();
    throw err;
  }

  if (mode === 'NOUVEAU_COMPTE') {
    Promise.resolve()
      .then(() => require('./notification.service').initAgentNotificationPrefs(interimaireId))
      .catch(() => {});
  }
  await synchroniserAgent(interimaireId);
  return getById(interim.idinterim);
};

/** Modifier la période ou le motif d'un intérim à venir ou en cours. */
const modifier = async (id, data, auteur) => {
  const it = await InterimAgent.findByPk(id);
  if (!it) throw new Error('Intérim introuvable');
  const statut = statutInterim(it);
  if (statut === 'ARRETE' || statut === 'TERMINE') {
    throw new Error('Cet intérim est terminé : créez une nouvelle période');
  }
  const dateDebut = data?.dateDebut ?? it.dateDebut;
  const dateFin = data?.dateFin ?? it.dateFin;
  if (statut === 'EN_COURS' && dateDebut !== it.dateDebut) {
    throw new Error('L\'intérim a commencé : seule la date de fin peut changer');
  }
  verifierPeriode(dateDebut, dateFin);
  await verifierChevauchement({
    interimaireId: it.interimaire_idagents, titulaireId: it.titulaire_idagents,
    compteDedie: it.type === TYPES.COMPTE_DEDIE, dateDebut, dateFin, saufId: it.idinterim,
  });
  const maj = { dateDebut, dateFin, lastModifiedBy: auteur, lastModifiedDate: new Date() };
  if (data && 'motif' in data) maj.motif = typeof data.motif === 'string' && data.motif.trim() ? data.motif.trim().slice(0, 255) : null;
  await it.update(maj);
  await synchroniserAgent(it.interimaire_idagents);
  return getById(it.idinterim);
};

/** Arrêter un intérim à venir ou en cours (retour anticipé du titulaire) : droits retirés, session coupée. */
const arreter = async (id, auteur) => {
  const it = await InterimAgent.findByPk(id);
  if (!it) throw new Error('Intérim introuvable');
  const statut = statutInterim(it);
  if (statut === 'ARRETE' || statut === 'TERMINE') throw new Error('Cet intérim est déjà terminé');
  await it.update({ arrete: true, arretePar: auteur, arreteDate: new Date(), lastModifiedBy: auteur, lastModifiedDate: new Date() });
  await synchroniserAgent(it.interimaire_idagents);
  return getById(it.idinterim);
};

module.exports = {
  TYPES,
  aujourdHui,
  statutInterim,
  synchroniserAgent,
  synchroniserTout,
  synchroniserPourTitulaire,
  idsInterimsEnVigueur,
  interimsToujoursEnVigueur,
  lister,
  getById,
  creer,
  modifier,
  arreter,
};
