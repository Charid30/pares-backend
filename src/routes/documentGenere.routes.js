// src/routes/documentGenere.routes.js
// Circuit des conventions et attestations générées : /api/documents-generes/...
const express = require('express');
const router = express.Router();
const multer = require('multer');
const ctrl = require('../controllers/documentGenere.controller');
const { authenticate, authorize } = require('../middlewares/auth.middleware');

// Photo de la feuille signée, préparée par le navigateur — vérifiée (signature PNG, 1 Mo) dans le service
const upload = multer({
  defParamCharset: 'utf8', // noms de fichiers accentués : les navigateurs les envoient en UTF-8 (sinon « é » devient « Ã© »)
  storage: multer.memoryStorage(),
  limits: { fileSize: 1024 * 1024 },
  fileFilter: (req, file, cb) => (file.mimetype === 'image/png'
    ? cb(null, true)
    : cb(new Error('La photo doit être préparée au format PNG'), false)),
});

const uneImage = (req, res, next) => upload.single('image')(req, res, (err) => (err
  ? res.status(400).json({ success: false, message: err.code === 'LIMIT_FILE_SIZE' ? 'Photo trop lourde (1 Mo au maximum)' : err.message })
  : next()));

router.use(authenticate);

// Espace du candidat
router.get('/candidat', authorize('CANDIDAT'), ctrl.listerCandidat);
router.post('/:id/signature', authorize('CANDIDAT'), uneImage, ctrl.deposerSignature);

// Espace du DRH (titulaire ou intérimaire : contrôlé dans le service)
router.get('/drh', ctrl.listerDrh);
router.put('/:id/signer', ctrl.signer);
router.put('/:id/retourner', ctrl.retourner);

// Agents RH et admin (droits contrôlés dans le service)
router.get('/', ctrl.lister);
router.post('/', ctrl.preparer);
router.put('/:id/corriger', ctrl.corriger);
router.put('/:id/verifier', ctrl.verifier);

router.get('/:id/apercu', ctrl.apercu);

module.exports = router;
