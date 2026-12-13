// src/middlewares/auth.middleware.js
const { verifyToken } = require('../utils/jwt.util');
const { error } = require('../utils/response.util');
const { Permission, User } = require('../models');
const { isBlacklisted } = require('../utils/tokenBlacklist');

// Seul ADMIN bypass la vérification de permissions (accès total)
// Tous les autres rôles (y compris rôles personnalisés) passent par la table permissions
const SYSTEM_AGENT_ROLES = ['ADMIN'];

/**
 * Retourne la liste des acronymes de rôle de l'utilisateur (multi-rôles).
 * Rétro-compatible : retombe sur [role] si le tableau n'est pas présent.
 */
const userRoles = (req) =>
  (Array.isArray(req.user?.roles) && req.user.roles.length)
    ? req.user.roles
    : (req.user?.role ? [req.user.role] : []);

/**
 * Retourne la liste des ids de rôle de l'utilisateur (multi-rôles).
 * Rétro-compatible : retombe sur [roleId] si le tableau n'est pas présent.
 */
const userRoleIds = (req) =>
  (Array.isArray(req.user?.roleIds) && req.user.roleIds.length)
    ? req.user.roleIds
    : (req.user?.roleId ? [req.user.roleId] : []);

/** L'utilisateur possède-t-il au moins un rôle système (ADMIN) ? */
const hasSystemRole = (req) => userRoles(req).some(r => SYSTEM_AGENT_ROLES.includes(r));

/**
 * Extrait le token JWT depuis le cookie HttpOnly en priorité,
 * puis depuis le header Authorization (Bearer) en fallback.
 */
const extractToken = (req) => {
  // 1) Cookie HttpOnly (prioritaire — non lisible par JS)
  const cookieHeader = req.headers.cookie;
  if (cookieHeader) {
    const match = cookieHeader.split(';').find(c => c.trim().startsWith('token='));
    if (match) {
      const value = match.split('=').slice(1).join('=').trim();
      if (value) return decodeURIComponent(value);
    }
  }
  // 2) Header Authorization Bearer (fallback — clients API / Postman)
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    return authHeader.substring(7);
  }
  return null;
};

/**
 * Middleware d'authentification JWT
 * Vérifie la présence et la validité du token (cookie ou Bearer header)
 */
// Routes ouvertes à un utilisateur qui doit encore changer son mot de passe (voir authenticate)
const ROUTES_AVANT_CHANGEMENT_MOT_DE_PASSE = [
  /\/auth\/profile$/,
  /\/auth\/logout$/,
  /\/admin\/settings\/change-password$/,
];

const authenticate = async (req, res, next) => {
  try {
    const token = extractToken(req);

    if (!token) {
      return error(res, 'Token manquant ou invalide', 401);
    }

    // Vérifier si le token a été blacklisté (déconnexion explicite)
    if (await isBlacklisted(token)) {
      return error(res, 'Token invalide ou expiré', 401);
    }

    // Vérifier le token
    const decoded = verifyToken(token);

    if (!decoded) {
      return error(res, 'Token invalide ou expiré', 401);
    }

    // Un compte supprimé perd sa session aussitôt, sans attendre l'expiration du token
    const compte = await User.findByPk(decoded.id, { attributes: ['del', 'doitChangerMotDePasse'] });
    if (!compte || compte.del) {
      return error(res, 'Token invalide ou expiré', 401);
    }

    // Mot de passe donné par l'administrateur : seules la lecture du profil, le changement de mot de passe et la
    // déconnexion restent ouverts tant que l'utilisateur ne l'a pas changé
    if (compte.doitChangerMotDePasse && !ROUTES_AVANT_CHANGEMENT_MOT_DE_PASSE.some((r) => r.test((req.originalUrl || '').split('?')[0]))) {
      return res.status(403).json({
        success: false,
        code: 'MOT_DE_PASSE_A_CHANGER',
        message: 'Vous devez changer le mot de passe reçu de l\'administrateur avant de continuer',
      });
    }

    // Session ouverte pendant un intérim : coupée dès qu'il se termine ou est arrêté (droits du titulaire retirés,
    // compte d'intérim désactivé) — seuls les jetons qui portent un intérim font cette vérification
    if (Array.isArray(decoded.interimIds) && decoded.interimIds.length) {
      const { interimsToujoursEnVigueur } = require('../services/interim.service');
      if (!(await interimsToujoursEnVigueur(decoded.interimIds))) {
        return error(res, 'Votre intérim est terminé : reconnectez-vous', 401);
      }
    }

    // Attacher le token à la requête (utile pour le logout)
    req.token = token;

    // Normaliser les rôles multiples (rétro-compat avec anciens tokens à rôle unique)
    const roles = Array.isArray(decoded.roles) && decoded.roles.length
      ? decoded.roles
      : (decoded.role ? [decoded.role] : []);
    const roleIds = Array.isArray(decoded.roleIds) && decoded.roleIds.length
      ? decoded.roleIds
      : (decoded.roleId ? [decoded.roleId] : []);

    // Ajouter les informations de l'utilisateur à la requête
    req.user = {
      id: decoded.id,
      username: decoded.username,
      role: decoded.role,            // rôle principal (rétro-compat)
      roleId: decoded.roleId || null, // id principal (rétro-compat)
      roles,                         // tous les acronymes
      roleIds,                       // tous les ids
      candidatId: decoded.candidatId || null,
      agentId: decoded.agentId || null,
    };

    next();
  } catch (err) {
    return error(res, 'Erreur d\'authentification', 401);
  }
};

/**
 * Middleware de vérification des rôles
 * @param {Array} allowedRoles - Liste des rôles autorisés
 * Supporte: authorize('ADMIN', 'USER') ou authorize(['ADMIN', 'USER'])
 */
const authorize = (...allowedRoles) => {
  // authorize('ADMIN'), authorize('ADMIN', 'AGENT_RH') ou authorize(['ADMIN', 'AGENT_RH'])
  const roles = allowedRoles.flat();

  return (req, res, next) => {
    if (!req.user) {
      return error(res, 'Non authentifié', 401);
    }

    // L'utilisateur passe s'il possède AU MOINS UN des rôles autorisés
    const intersection = userRoles(req).some(r => roles.includes(r));
    if (!intersection) {
      return error(
        res,
        'Accès refusé : permissions insuffisantes',
        403
      );
    }

    next();
  };
};

/**
 * Middleware de vérification par module (pour les agents à rôle personnalisé)
 * - ADMIN → accès direct sans vérification DB
 * - Rôle personnalisé → vérifie la table `permissions` en base de données
 * @param {string} module - Clé du module (ex: 'DEMANDE_AUDIENCE', 'STAGE', ...)
 */
const authorizeModule = (module) => async (req, res, next) => {
  if (!req.user) return error(res, 'Non authentifié', 401);

  // Rôle système (ADMIN) présent → accès direct sans vérification DB
  if (hasSystemRole(req)) return next();

  // Rôles personnalisés → vérifier les permissions en base (union des rôles)
  const roleIds = userRoleIds(req);
  if (!roleIds.length) return error(res, 'Accès refusé : rôle non reconnu', 403);

  try {
    const { Op } = require('sequelize');
    const perm = await Permission.findOne({
      where: { role_idrole: { [Op.in]: roleIds }, module, del: 0 },
    });
    if (!perm) return error(res, 'Accès refusé : permissions insuffisantes', 403);
    next();
  } catch (err) {
    return error(res, 'Erreur serveur lors de la vérification des permissions', 500);
  }
};

/**
 * Middleware de vérification d'une action spécifique sur un module
 * - Rôles système (ADMIN, ...) → accès direct
 * - Rôle personnalisé → vérifie la table `permissions` pour module + action précise
 * @param {string} module - Clé du module (ex: 'CANDIDATS', 'STAGE', ...)
 * @param {string} action - Action spécifique (CREER, MODIFIER, VALIDER, REJETER, SUPPRIMER)
 */
const authorizeAction = (module, action) => async (req, res, next) => {
  if (!req.user) return error(res, 'Non authentifié', 401);

  // Rôle système (ADMIN) présent → accès direct sans vérification DB
  if (hasSystemRole(req)) return next();

  // Rôles personnalisés → vérifier la permission spécifique (union des rôles)
  const roleIds = userRoleIds(req);
  if (!roleIds.length) return error(res, 'Accès refusé : rôle non reconnu', 403);

  try {
    const { Op } = require('sequelize');
    const perm = await Permission.findOne({
      where: { role_idrole: { [Op.in]: roleIds }, module, action, del: 0 },
    });
    if (!perm) return error(res, `Accès refusé : permission '${action}' manquante sur le module '${module}'`, 403);
    next();
  } catch (err) {
    return error(res, 'Erreur serveur lors de la vérification des permissions', 500);
  }
};

/**
 * Middleware de vérification : l'utilisateur doit avoir AU MOINS UNE des actions listées sur le module
 * Utile pour les routes qui gèrent à la fois VALIDER et REJETER (ex: PUT /:id/statut)
 * @param {string} module  - Clé du module (ex: 'STAGE')
 * @param {string[]} actions - Tableau d'actions acceptées (ex: ['VALIDER', 'REJETER'])
 */
const authorizeAnyAction = (module, actions) => async (req, res, next) => {
  if (!req.user) return error(res, 'Non authentifié', 401);

  // Rôle système (ADMIN) présent → accès direct
  if (hasSystemRole(req)) return next();

  const roleIds = userRoleIds(req);
  if (!roleIds.length) return error(res, 'Accès refusé : rôle non reconnu', 403);

  try {
    const { Op } = require('sequelize');
    const perm = await Permission.findOne({
      where: { role_idrole: { [Op.in]: roleIds }, module, action: { [Op.in]: actions }, del: 0 },
    });
    if (!perm) return error(res, `Accès refusé : aucune des permissions requises (${actions.join(', ')}) sur '${module}'`, 403);
    next();
  } catch (err) {
    return error(res, 'Erreur serveur lors de la vérification des permissions', 500);
  }
};

/**
 * Action sur un stage (:id) dont le module dépend du stage : un stage de renouvellement
 * (stage enfant, stage_parent_idstage renseigné) relève du module RENOUVELLEMENT, une demande
 * de stage du module STAGE. Le module retenu est exposé dans req.permissionModule.
 * @param {string} action - ex. 'CREER' (convention), 'MODIFIER' (dates)
 */
const authorizeActionSurStage = (action) => async (req, res, next) => {
  if (!req.user) return error(res, 'Non authentifié', 401);

  try {
    const { Stage } = require('../models');
    const stage = await Stage.findByPk(parseInt(req.params.id, 10), { attributes: ['idstage', 'stage_parent_idstage'] });
    req.permissionModule = stage?.stage_parent_idstage ? 'RENOUVELLEMENT' : 'STAGE';
  } catch (err) {
    return error(res, 'Erreur serveur lors de la vérification des permissions', 500);
  }
  return authorizeAction(req.permissionModule, action)(req, res, next);
};

/**
 * Lecture d'un dossier par son numéro (aide, offre, candidature) : un candidat passe et le contrôleur vérifie
 * que le dossier est le sien (req.candidatSeul) ; tout autre compte doit avoir une permission sur le module.
 * Sans ce contrôle, n'importe quel compte lisait les dossiers des autres en changeant le numéro (audit 2026-11-04).
 */
const authorizeCandidatOuModule = (module) => (req, res, next) => {
  if (!req.user) return error(res, 'Non authentifié', 401);
  if (userRoles(req).includes('CANDIDAT') && !req.user.agentId) {
    req.candidatSeul = true;
    return next();
  }
  return authorizeModule(module)(req, res, next);
};

module.exports = { extractToken, authenticate, authorize, authorizeModule, authorizeAction, authorizeAnyAction, authorizeActionSurStage, authorizeCandidatOuModule };