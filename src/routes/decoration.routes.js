// src/routes/decoration.routes.js
// Décorations de fêtes : fête du jour (public) et réglages (ADMIN seul).
const express = require('express');
const { authenticate, authorize } = require('../middlewares/auth.middleware');
const ctrl = require('../controllers/decoration.controller');

const publiques = express.Router();
publiques.get('/du-jour', ctrl.duJour);

const admin = express.Router();
admin.get('/', authenticate, authorize('ADMIN'), ctrl.lister);
admin.put('/:code', authenticate, authorize('ADMIN'), ctrl.enregistrer);

module.exports = { publiques, admin };
