// src/services/auth.service.js
const crypto = require('crypto');
const { Op } = require('sequelize');
const { User, Candidat, Role, Agent, UserAgent, Permission, PasswordResetToken, Service, Direction, AuditLog, ProfilDrh } = require('../models');
const { generateToken } = require('../utils/jwt.util');
const { sendPasswordResetEmail } = require('./email.service');
const { getAgentDirections } = require('../utils/agentDirections.util');
const notifService = require('./notification.service');
const interimService = require('./interim.service');
const drhService = require('./drh.service');

const LOCKOUT_THRESHOLD = 5;
const LOCKOUT_DURATION_MS = 15 * 60 * 1000; // 15 minutes
// Seuls les échecs rapprochés comptent : si le précédent date de plus de 15 min, le compteur repart de 1.
// Avant le 2026-10-24, le compteur ne baissait jamais (sauf connexion réussie) : un compte à 5 échecs
// étalés sur des mois se reverrouillait à chaque nouvelle erreur, dès la première.
const LOCKOUT_WINDOW_MS = 15 * 60 * 1000;

/**
 * Comptabilise un échec de connexion et verrouille le compte au-delà du seuil.
 * Retourne true si cet échec vient de déclencher le verrouillage (pour adapter
 * le message d'erreur renvoyé à l'appelant).
 */
const handleFailedLogin = async (user, ip) => {
  const maintenant = Date.now();
  const verrouTermine = user.lockedUntil && new Date(user.lockedUntil).getTime() <= maintenant;
  const echecAncien = !user.dernierEchecConnexion
    || maintenant - new Date(user.dernierEchecConnexion).getTime() > LOCKOUT_WINDOW_MS;
  if (verrouTermine || echecAncien) {
    user.failedLoginAttempts = 0;
    user.lockedUntil = null;
  }
  user.failedLoginAttempts = (user.failedLoginAttempts || 0) + 1;
  user.dernierEchecConnexion = new Date(maintenant);
  const justLocked = user.failedLoginAttempts >= LOCKOUT_THRESHOLD;

  if (justLocked) {
    user.lockedUntil = new Date(Date.now() + LOCKOUT_DURATION_MS);
  }
  await user.save();

  if (justLocked) {
    try {
      await AuditLog.create({
        agent_id: null,
        agent_nom: null,
        action: 'COMPTE_VERROUILLE',
        module: 'SECURITE',
        entity_id: user.idusers,
        details: {
          username: user.username,
          attempts: user.failedLoginAttempts,
          lockedUntil: user.lockedUntil,
        },
        ip_address: ip || null,
      });
    } catch (e) {
      console.error('[Auth] Erreur journalisation verrouillage:', e.message);
    }

    notifService.onCompteVerrouille({
      username: user.username,
      attempts: user.failedLoginAttempts,
      lockedUntil: user.lockedUntil,
      ip,
    }).catch(() => {});
  }

  return justLocked;
};

/**
 * Calcule l'ensemble effectif des rôles d'un utilisateur :
 * rôle principal (user.role) + rôles additionnels (user.additionalRoles).
 * Retourne les acronymes, les ids, et le détail dédupliqués.
 * @param {object} user - instance User avec includes `role` et `additionalRoles`
 */
const computeEffectiveRoles = (user) => {
  const list = [];
  if (user.role) list.push(user.role);
  if (Array.isArray(user.additionalRoles)) list.push(...user.additionalRoles);

  const byId = new Map();
  for (const r of list) {
    if (r && r.idrole != null && !byId.has(r.idrole)) {
      byId.set(r.idrole, {
        idrole: r.idrole,
        accronyme: r.accronyme,
        description: r.description,
        lectureGlobale: !!r.lectureGlobale,
      });
    }
  }

  const rolesDetails = [...byId.values()];
  return {
    roleIds: rolesDetails.map(r => r.idrole),
    roles: rolesDetails.map(r => r.accronyme),
    rolesDetails,
  };
};

/**
 * Modules pour lesquels l'utilisateur a un accès "lecture globale" (sous-admin) :
 * modules où au moins un de ses rôles lectureGlobale=true a la permission CONSULTER.
 * Reflète exactement hasGlobalReadAccess() côté stage.controller.js, pour que le front
 * puisse distinguer un menu "vue globale" lecture seule d'un menu d'action par direction.
 */
const computeLectureGlobaleModules = async (rolesDetails) => {
  const lectureGlobaleRoleIds = rolesDetails.filter(r => r.lectureGlobale).map(r => r.idrole);
  if (lectureGlobaleRoleIds.length === 0) return [];
  const perms = await Permission.findAll({
    where: { role_idrole: { [Op.in]: lectureGlobaleRoleIds }, action: 'CONSULTER', del: 0 },
    attributes: ['module'],
  });
  return [...new Set(perms.map(p => p.module))];
};

/**
 * Permissions d'action accordées UNIQUEMENT via un rôle lectureGlobale (sous-admin).
 * Utilisé côté front pour restreindre les boutons d'action sur les écrans "Vue globale" :
 * seules les permissions du rôle lectureGlobale s'appliquent là, jamais celles du rôle
 * d'action classique (ex. APPROUVER du rôle Approbateur de stage reste confiné à "Stage DSI").
 */
const computeGlobalActionPermissions = async (rolesDetails) => {
  const lectureGlobaleRoleIds = rolesDetails.filter(r => r.lectureGlobale).map(r => r.idrole);
  if (lectureGlobaleRoleIds.length === 0) return [];
  const perms = await Permission.findAll({
    where: { role_idrole: { [Op.in]: lectureGlobaleRoleIds }, del: 0 },
    attributes: ['module', 'action'],
  });
  const seen = new Set();
  const result = [];
  for (const p of perms) {
    const key = `${p.module}:${p.action}`;
    if (!seen.has(key)) { seen.add(key); result.push({ module: p.module, action: p.action }); }
  }
  return result;
};

/**
 * Service d'inscription (register)
 */
const register = async (data) => {
  const { username, password, nom, prenom, genre, email, telephone, nip, passeport, ifu, recipisse } = data;

  // Le rôle CANDIDAT est toujours forcé pour l'inscription publique (idrole = 6)
  const CANDIDAT_ROLE_ID = 6;

  // Vérifier si le username existe déjà
  const existingUser = await User.findOne({ where: { username } });
  if (existingUser) {
    throw new Error('Ce nom d\'utilisateur existe déjà');
  }

  // Vérifier si l'email existe déjà
  const existingEmail = await Candidat.findOne({ where: { email } });
  if (existingEmail) {
    throw new Error('Un compte existe déjà avec cette adresse email.');
  }

  // Vérifier si le téléphone existe déjà
  const existingTelephone = await Candidat.findOne({ where: { telephone } });
  if (existingTelephone) {
    throw new Error('Un compte existe déjà avec ce numéro de téléphone.');
  }

  // Vérifier si le NIP existe déjà (seulement si fourni)
  if (nip) {
    const existingNip = await Candidat.findOne({ where: { nip } });
    if (existingNip) {
      throw new Error('Un compte existe déjà avec ce numéro NIP.');
    }
  }

  // Vérifier si le passeport existe déjà (seulement si fourni)
  if (passeport) {
    const existingPasseport = await Candidat.findOne({ where: { passeport } });
    if (existingPasseport) {
      throw new Error('Un compte existe déjà avec ce numéro de passeport.');
    }
  }

  // Vérifier si l'IFU existe déjà (seulement si fourni)
  if (ifu) {
    const existingIfu = await Candidat.findOne({ where: { ifu } });
    if (existingIfu) {
      throw new Error('Un compte existe déjà avec ce numéro IFU.');
    }
  }

  // Vérifier si le récépissé existe déjà (seulement si fourni)
  if (recipisse) {
    const existingRecipisse = await Candidat.findOne({ where: { recipisse } });
    if (existingRecipisse) {
      throw new Error('Un compte existe déjà avec ce numéro de récépissé.');
    }
  }

  // Créer l'utilisateur avec le rôle CANDIDAT forcé
  const user = await User.create({
    username,
    password, // Le password sera hashé automatiquement par le hook beforeCreate
    role_idrole: CANDIDAT_ROLE_ID,
  });

  // Créer le profil candidat
  const candidat = await Candidat.create({
    users_idusers: user.idusers,
    nom,
    prenom,
    genre: genre || null,
    email,
    telephone,
    nip: nip || null,
    passeport: passeport || null,
    ifu: ifu || null,
    recipisse: recipisse || null,
  });

  // Récupérer le rôle
  const role = await Role.findByPk(CANDIDAT_ROLE_ID);

  // Générer le token JWT
  const token = generateToken({
    id: user.idusers,
    username: user.username,
    role: role.accronyme,
    candidatId: candidat.idcandidats,
  });

  return {
    user: {
      idusers: user.idusers,
      username: user.username,
      role: role.accronyme,
    },
    candidat: {
      idcandidats: candidat.idcandidats,
      nom: candidat.nom,
      prenom: candidat.prenom,
      email: candidat.email,
      telephone: candidat.telephone,
    },
    token,
  };
};

/**
 * Service de connexion (login)
 * Supporte à la fois les candidats et les agents (admin, agent_rh, etc.)
 */
const login = async (identifier, password, rememberMe = false, ip = null) => {
  const includeConfig = [
    {
      model: Role,
      as: 'role',
      attributes: ['idrole', 'accronyme', 'description', 'lectureGlobale'],
    },
    {
      model: Role,
      as: 'additionalRoles',
      attributes: ['idrole', 'accronyme', 'description', 'lectureGlobale'],
      through: { attributes: [] },
    },
    {
      model: Candidat,
      as: 'candidat',
      attributes: ['idcandidats', 'nom', 'prenom', 'email', 'telephone'],
    },
    {
      model: Agent,
      as: 'agents',
      attributes: ['idagents', 'nom', 'prenom', 'matricule', 'email', 'actif', 'compteInterim'],
      through: { attributes: [] },
      include: [
        {
          model: Service,
          as: 'service',
          attributes: ['idservice', 'accronyme', 'description'],
          include: [{
            model: Direction,
            as: 'directions',
            attributes: ['iddirection', 'nom', 'accronyme'],
            through: { attributes: [] },
          }],
        },
        {
          model: Direction,
          as: 'directionDirecte',
          attributes: ['iddirection', 'nom', 'accronyme'],
        },
        {
          model: Direction,
          as: 'directions',
          attributes: ['iddirection', 'nom', 'accronyme'],
          through: { attributes: [] },
        },
      ],
    },
  ];

  // Filtre "non supprimé" : accepte del=0 ET del=NULL (anciens comptes)
  const notDeleted = { [Op.or]: [{ del: 0 }, { del: null }] };

  // 1. Chercher par username (insensible à la casse)
  let user = await User.findOne({
    where: { username: { [Op.like]: identifier }, ...notDeleted },
    include: includeConfig,
  });

  // 2. Si non trouvé et que l'identifiant ressemble à un email, chercher via email
  if (!user && identifier.includes('@')) {
    // Tenter via email candidat
    const candidat = await Candidat.findOne({
      where: { email: identifier, ...notDeleted },
      attributes: ['idcandidats', 'users_idusers'],
    });
    if (candidat && candidat.users_idusers) {
      user = await User.findOne({ where: { idusers: candidat.users_idusers, ...notDeleted }, include: includeConfig });
    }

    // Tenter via email agent
    if (!user) {
      const agent = await Agent.findOne({ where: { email: identifier, ...notDeleted } });
      if (agent) {
        const userAgent = await UserAgent.findOne({ where: { agents_idagents: agent.idagents } });
        if (userAgent) {
          user = await User.findOne({ where: { idusers: userAgent.users_idusers, ...notDeleted }, include: includeConfig });
        }
      }
    }
  }

  if (!user) {
    throw new Error('Identifiant ou mot de passe incorrect');
  }

  // Compte temporairement verrouillé suite à trop d'échecs de connexion consécutifs
  if (user.lockedUntil && new Date(user.lockedUntil).getTime() > Date.now()) {
    const minutesRestantes = Math.ceil((new Date(user.lockedUntil) - Date.now()) / 60000);
    throw new Error(`Compte temporairement verrouillé suite à trop de tentatives échouées. Réessayez dans ${minutesRestantes} min.`);
  }

  // Vérifier le mot de passe
  const isPasswordValid = await user.comparePassword(password);
  if (!isPasswordValid) {
    const justLocked = await handleFailedLogin(user, ip);
    if (justLocked) {
      throw new Error('Trop de tentatives échouées. Votre compte est verrouillé pendant 15 minutes.');
    }
    throw new Error('Nom d\'utilisateur ou mot de passe incorrect');
  }

  // Intérim : avant tout, mettre les droits de l'agent en accord avec ses intérims du jour (début, fin, compte
  // d'intérim activé ou désactivé), sans attendre le job — une erreur ne bloque jamais la connexion
  if (user.agents && user.agents.length > 0) {
    try {
      await interimService.synchroniserAgent(user.agents[0].idagents);
      await user.reload({ include: includeConfig });
    } catch (e) {
      console.error('[Auth] Synchronisation de l\'intérim :', e.message);
    }
  }

  // Déterminer si c'est un candidat ou un agent
  const isAgent = user.agents && user.agents.length > 0;
  const agent = isAgent ? user.agents[0] : null;

  // Compte agent désactivé temporairement par un admin (distinct de la suppression)
  if (isAgent && agent.actif === false) {
    if (agent.compteInterim) {
      throw new Error('Ce compte d\'intérim n\'est actif que pendant sa période d\'intérim. Contactez l\'administrateur.');
    }
    throw new Error('Ce compte a été désactivé. Contactez l\'administrateur.');
  }

  // Connexion réussie : réinitialiser le compteur d'échecs et tracer l'IP —
  // sert à corréler une IP suspecte à un compte enregistré
  user.failedLoginAttempts = 0;
  user.lockedUntil = null;
  user.dernierEchecConnexion = null;
  if (ip) {
    user.last_login_ip = ip;
    user.last_login_at = new Date();
  }
  await user.save();

  // Calculer l'ensemble effectif des rôles : principal + additionnels
  const effective = computeEffectiveRoles(user);

  // Récupérer les permissions de TOUS les rôles (union, dédupliquée)
  const permissions = await Permission.findAll({
    where: { role_idrole: { [Op.in]: effective.roleIds }, del: 0 },
    attributes: ['module', 'action'],
  });
  const seen = new Set();
  const permissionList = [];
  for (const p of permissions) {
    const key = `${p.module}:${p.action}`;
    if (!seen.has(key)) { seen.add(key); permissionList.push({ module: p.module, action: p.action }); }
  }
  const lectureGlobaleModules = await computeLectureGlobaleModules(effective.rolesDetails);
  const globalActionPermissions = await computeGlobalActionPermissions(effective.rolesDetails);

  // Profil DRH (signataire) ; une erreur (ex. migration pas encore passée) ne doit jamais bloquer la connexion
  const etatDrh = await drhService.getEtat({ userId: user.idusers, agentId: agent?.idagents }).catch(() => null);

  // Générer le token JWT — durée selon "se souvenir de moi"
  const tokenExpiry = rememberMe ? '24h' : (require('../config/env').JWT_EXPIRES_IN || '8h');
  const token = generateToken({
    id: user.idusers,
    username: user.username,
    role: user.role.accronyme,       // rôle principal (rétro-compat)
    roleId: user.role.idrole,        // id principal (rétro-compat)
    roles: effective.roles,          // tous les acronymes (principal + additionnels)
    roleIds: effective.roleIds,      // tous les ids
    candidatId: user.candidat ? user.candidat.idcandidats : null,
    agentId: agent ? agent.idagents : null,
    // Intérims en vigueur : la session est coupée dès que l'un d'eux se termine (auth.middleware)
    interimIds: agent ? await interimService.idsInterimsEnVigueur(agent.idagents).catch(() => []) : [],
  }, tokenExpiry);

  return {
    user: {
      idusers: user.idusers,
      username: user.username,
      email: user.candidat ? user.candidat.email : (agent ? agent.email : etatDrh?.email ?? null),
      nom:    agent ? agent.nom    : (user.candidat ? user.candidat.nom    : etatDrh?.nom ?? null),
      prenom: agent ? agent.prenom : (user.candidat ? user.candidat.prenom : etatDrh?.prenom ?? null),
      matricule: agent ? agent.matricule : null,
      role: user.role.accronyme,
      roleId: user.role.idrole,
      roleDescription: user.role.description,
      roles: effective.rolesDetails,  // [{ idrole, accronyme, description, lectureGlobale }]
      permissions: permissionList,
      lectureGlobaleModules,
      globalActionPermissions,
      directions: getAgentDirections(agent),
      drh: etatDrh,
      doitChangerMotDePasse: !!user.doitChangerMotDePasse,
    },
    candidat: user.candidat,
    agent: agent,
    token,
  };
};

/**
 * Service pour obtenir le profil utilisateur
 * Inclut à la fois les candidats et les agents
 */
const getProfile = async (userId) => {
  const user = await User.findByPk(userId, {
    attributes: { exclude: ['password'] },
    include: [
      {
        model: Role,
        as: 'role',
        attributes: ['idrole', 'accronyme', 'description', 'lectureGlobale'],
      },
      {
        model: Role,
        as: 'additionalRoles',
        attributes: ['idrole', 'accronyme', 'description', 'lectureGlobale'],
        through: { attributes: [] },
      },
      {
        model: Candidat,
        as: 'candidat',
        attributes: ['idcandidats', 'nom', 'prenom', 'genre', 'email', 'telephone', 'nip', 'passeport', 'ifu', 'recipisse'],
      },
      {
        model: Agent,
        as: 'agents',
        attributes: ['idagents', 'nom', 'prenom', 'matricule'],
        through: { attributes: [] },
        include: [
          {
            model: Service,
            as: 'service',
            attributes: ['idservice', 'accronyme', 'description'],
            include: [{
              model: Direction,
              as: 'directions',
              attributes: ['iddirection', 'nom', 'accronyme'],
              through: { attributes: [] },
            }],
          },
          {
            model: Direction,
            as: 'directionDirecte',
            attributes: ['iddirection', 'nom', 'accronyme'],
          },
          {
            model: Direction,
            as: 'directions',
            attributes: ['iddirection', 'nom', 'accronyme'],
            through: { attributes: [] },
          },
        ],
      },
    ],
  });

  if (!user) {
    throw new Error('Utilisateur non trouvé');
  }

  // Permissions fraîches : union de tous les rôles (principal + additionnels)
  const effective = computeEffectiveRoles(user);
  let permissions = [];
  if (effective.roleIds.length > 0) {
    const perms = await Permission.findAll({
      where: { role_idrole: { [Op.in]: effective.roleIds }, del: 0 },
      attributes: ['module', 'action'],
    });
    const seen = new Set();
    for (const p of perms) {
      const key = `${p.module}:${p.action}`;
      if (!seen.has(key)) { seen.add(key); permissions.push({ module: p.module, action: p.action }); }
    }
  }

  const agent = user.agents && user.agents.length > 0 ? user.agents[0] : null;
  const lectureGlobaleModules = await computeLectureGlobaleModules(effective.rolesDetails);

  return {
    ...user.toJSON(),
    roles: effective.rolesDetails,
    permissions,
    lectureGlobaleModules,
    directions: getAgentDirections(agent),
    drh: await drhService.getEtat({ userId: user.idusers, agentId: agent?.idagents }).catch(() => null),
  };
};

/**
 * Recherche un utilisateur (candidat ou agent) par son adresse email
 * @private
 */
const findUserByEmail = async (email) => {
  const notDeleted = { [Op.or]: [{ del: 0 }, { del: null }] };

  // 1. Chercher dans la table candidats
  const candidat = await Candidat.findOne({ where: { email, ...notDeleted } });
  if (candidat) {
    const user = await User.findOne({ where: { idusers: candidat.users_idusers, ...notDeleted } });
    if (user) return user;
  }

  // 2. Compte du DRH titulaire (sans profil agent)
  const profilDrh = await ProfilDrh.findOne({ where: { email } }).catch(() => null);
  if (profilDrh?.user_idusers) {
    const user = await User.findOne({ where: { idusers: profilDrh.user_idusers, ...notDeleted } });
    if (user) return user;
  }

  // 3. Chercher dans la table agents
  const agent = await Agent.findOne({ where: { email, ...notDeleted } });
  if (agent) {
    const userAgent = await UserAgent.findOne({ where: { agents_idagents: agent.idagents } });
    if (userAgent) {
      const user = await User.findOne({ where: { idusers: userAgent.users_idusers, ...notDeleted } });
      if (user) return user;
    }
  }

  return null;
};

/**
 * Demande de réinitialisation de mot de passe
 * Génère un token sécurisé, l'enregistre en base et envoie un email avec le lien
 * POST /auth/forgot-password
 */
const forgotPassword = async (email) => {
  const user = await findUserByEmail(email);

  if (!user) {
    return { sent: false, notFound: true };
  }

  // Vérifier le cooldown : 180s minimum entre deux demandes
  const COOLDOWN_MS = 240 * 1000;
  const existingToken = await PasswordResetToken.findOne({
    where: { user_id: user.idusers, used: 0 },
    order: [['expires_at', 'DESC']],
  });
  if (existingToken) {
    // expires_at = created_at + 1h → on retrouve created_at
    const createdAt  = new Date(existingToken.expires_at.getTime() - 3600 * 1000);
    const elapsed    = Date.now() - createdAt.getTime();
    if (elapsed < COOLDOWN_MS) {
      const waitSeconds = Math.ceil((COOLDOWN_MS - elapsed) / 1000);
      return { sent: true, cooldown: true, waitSeconds };
    }
  }

  // Supprimer les anciens tokens de cet utilisateur
  await PasswordResetToken.destroy({ where: { user_id: user.idusers } });

  // Générer un token sécurisé de 64 caractères hex
  const token = crypto.randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + 60 * 60 * 1000); // 1 heure

  await PasswordResetToken.create({
    user_id: user.idusers,
    token,
    expires_at: expiresAt,
    used: 0,
  });

  // Récupérer le nom de l'utilisateur pour l'email
  const candidat = await Candidat.findOne({ where: { users_idusers: user.idusers, del: 0 } });
  const Agent = require('../models').Agent;
  const UserAgent = require('../models').UserAgent;
  let prenom = 'Utilisateur';
  if (candidat) {
    prenom = candidat.prenom;
  } else {
    const ua = await UserAgent.findOne({ where: { users_idusers: user.idusers } });
    if (ua) {
      const agent = await Agent.findByPk(ua.agents_idagents);
      if (agent) prenom = agent.prenom;
      else if (user.idusers) prenom = (await ProfilDrh.findOne({ where: { user_idusers: user.idusers } }).catch(() => null))?.prenom || prenom;
    }
  }

  // Envoyer l'email en arrière-plan — on ne bloque PAS la réponse HTTP
  // Le token est déjà en base : l'utilisateur reçoit sa réponse immédiatement
  const frontendUrl = process.env.FRONTEND_URL || 'https://portail.sonabhy.bf';
  const resetLink = `${frontendUrl}/auth/forgot-password?token=${token}`;
  sendPasswordResetEmail({ prenom, email, resetLink }).catch(emailErr => {
    console.error('❌ Erreur envoi email reset:', emailErr.message);
  });

  return { sent: true };
};

/**
 * Réinitialiser le mot de passe via token (lien email)
 * POST /auth/reset-password
 */
const resetPassword = async (token, newPassword) => {
  const resetToken = await PasswordResetToken.findOne({
    where: { token, used: 0 },
  });

  if (!resetToken) {
    throw new Error('Lien de réinitialisation invalide ou déjà utilisé');
  }

  if (new Date() > resetToken.expires_at) {
    await resetToken.destroy();
    throw new Error('Lien de réinitialisation expiré. Veuillez faire une nouvelle demande');
  }

  const user = await User.findByPk(resetToken.user_id);
  if (!user) {
    throw new Error('Utilisateur introuvable');
  }

  // Mettre à jour le mot de passe (le hook beforeUpdate hash automatiquement)
  user.password = newPassword;
  user.doitChangerMotDePasse = false; // choisi par l'utilisateur lui-même (lien reçu par e-mail)
  await user.save();

  // Invalider le token
  await resetToken.destroy();

  return { reset: true };
};

module.exports = {
  register,
  login,
  getProfile,
  forgotPassword,
  resetPassword,
};