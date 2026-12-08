// src/routes/interim.routes.js
// Intérim des agents — réservé au rôle ADMIN.
const express = require('express');
const router = express.Router();
const { authenticate, authorize } = require('../middlewares/auth.middleware');
const ctrl = require('../controllers/interim.controller');

router.get('/',            authenticate, authorize('ADMIN'), ctrl.lister);
router.post('/',           authenticate, authorize('ADMIN'), ctrl.creer);
router.put('/:id',         authenticate, authorize('ADMIN'), ctrl.modifier);
router.put('/:id/arreter', authenticate, authorize('ADMIN'), ctrl.arreter);

module.exports = router;
