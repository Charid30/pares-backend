// src/utils/jwt.util.js
const jwt = require('jsonwebtoken');
const env = require('../config/env');

// Un seul algorithme accepté : un jeton « alg: none », signé avec un autre algorithme (HS512, RS256…) ou avec une
// autre clé est refusé, même si son contenu (rôle ADMIN, autre id) a été modifié à la main.
const ALGORITHME = 'HS256';

/**
 * Générer un token JWT
 * @param {object} payload
 * @param {string} [expiresIn] - Durée optionnelle (ex: '24h'). Utilise JWT_EXPIRES_IN par défaut.
 */
const generateToken = (payload, expiresIn) => {
  return jwt.sign(payload, env.JWT_SECRET, {
    algorithm: ALGORITHME,
    expiresIn: expiresIn || env.JWT_EXPIRES_IN,
  });
};

/**
 * Vérifier un token JWT
 */
const verifyToken = (token) => {
  try {
    return jwt.verify(token, env.JWT_SECRET, { algorithms: [ALGORITHME] });
  } catch (error) {
    return null;
  }
};

/**
 * Décoder un token sans vérification
 */
const decodeToken = (token) => {
  return jwt.decode(token);
};

module.exports = { generateToken, verifyToken, decodeToken };