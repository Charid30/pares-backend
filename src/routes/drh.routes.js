// src/routes/drh.routes.js
// Profil DRH : /api/drh/... (DRH titulaire ou intérimaire — contrôlé dans le service)
//              /api/drh/admin/... (ADMIN)
const express = require('express');
const router = express.Router();
const multer = require('multer');
const ctrl = require('../controllers/drh.controller');
const { authenticate, authorize } = require('../middlewares/auth.middleware');

// Image PNG préparée par le navigateur (fond rendu transparent) — vérifiée (signature PNG, 1 Mo) dans le service
const upload = multer({
  defParamCharset: 'utf8', // noms de fichiers accentués : les navigateurs les envoient en UTF-8 (sinon « é » devient « Ã© »)
  storage: multer.memoryStorage(),
  limits: { fileSize: 1024 * 1024 },
  fileFilter: (req, file, cb) => (file.mimetype === 'image/png'
    ? cb(null, true)
    : cb(new Error('L\'image doit être au format PNG'), false)),
});

const uneImage = (req, res, next) => upload.single('image')(req, res, (err) => (err
  ? res.status(400).json({ success: false, message: err.code === 'LIMIT_FILE_SIZE' ? 'Image trop lourde (1 Mo au maximum)' : err.message })
  : next()));

router.use(authenticate);

// ── Administration ──────────────────────────────────────────────────────────
router.get('/admin', authorize('ADMIN'), ctrl.getVueAdmin);
router.get('/admin/agents', authorize('ADMIN'), ctrl.listerAgents);
router.post('/admin/titulaire', authorize('ADMIN'), ctrl.creerCompteTitulaire);
router.get('/admin/comptes', authorize('ADMIN'), ctrl.listerComptes);
router.post('/admin/titulaire/existant', authorize('ADMIN'), ctrl.nommerTitulaireExistant);
router.put('/admin/titulaire', authorize('ADMIN'), ctrl.modifierIdentite);
router.delete('/admin/titulaire', authorize('ADMIN'), ctrl.retirerTitulaire);
router.put('/admin/signature/supprimer', authorize('ADMIN'), ctrl.supprimerImage('SIGNATURE', true));
router.put('/admin/cachet/supprimer', authorize('ADMIN'), ctrl.supprimerImage('CACHET', true));
router.post('/admin/interims', authorize('ADMIN'), ctrl.nommerInterim(true));
router.put('/admin/interims/:id/arreter', authorize('ADMIN'), ctrl.arreterInterim(true));

// ── Espace du DRH ───────────────────────────────────────────────────────────
router.get('/moi', ctrl.getMonEtat);
router.get('/profil', ctrl.getVueDrh);
router.get('/signature', ctrl.lireImage('SIGNATURE'));
router.get('/cachet', ctrl.lireImage('CACHET'));
router.post('/signature', uneImage, ctrl.deposerImage('SIGNATURE'));
router.post('/cachet', uneImage, ctrl.deposerImage('CACHET'));
router.put('/signature/supprimer', ctrl.supprimerImage('SIGNATURE', false));
router.put('/cachet/supprimer', ctrl.supprimerImage('CACHET', false));
router.get('/agents', ctrl.listerAgentsPourDrh);
router.post('/interims', ctrl.nommerInterim(false));
router.put('/interims/:id/arreter', ctrl.arreterInterim(false));

module.exports = router;
