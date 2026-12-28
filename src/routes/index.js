// src/routes/index.js
const express = require('express');
const router = express.Router();

// Importer les routes
const authRoutes = require('./auth.routes');
const stageRoutes = require('./stage.routes');
const offreRoutes = require('./offre.routes');
const aideRoutes = require('./aide.routes');
const demandeAudienceRoutes = require('./demandeAudience.routes');
const candidatRoutes = require('./candidat.routes');
const userRoutes = require('./user.routes');
const dashboardRoutes = require('./dashboard.routes');
const adminCandidatRoutes = require('./admin-candidat.routes');
const adminDashboardRoutes = require('./admin-dashboard.routes');
const serviceRoutes = require('./service.routes');
const directionRoutes = require('./direction.routes');
const permissionRoutes = require('./permission.routes');
const settingsRoutes = require('./settings.routes');
const auditRoutes = require('./audit.routes');
const notificationRoutes = require('./notification.routes');
const securityRoutes = require('./security.routes');
const agentDashboardRoutes = require('./agentDashboard.routes');
const apiKeyRoutes = require('./apiKey.routes');
const externalRoutes = require('./external.routes');
const pushRoutes = require('./push.routes');
const diffusionRoutes = require('./diffusion.routes');
const decorationRoutes = require('./decoration.routes');
const interimRoutes = require('./interim.routes');
const adminDbExplorerRoutes = require('./admin-db-explorer.routes');
const { authenticate, authorize } = require('../middlewares/auth.middleware');
const { sequelize } = require('../models');
const drhRoutes = require('./drh.routes');
const documentGenereRoutes = require('./documentGenere.routes');

// Utiliser les routes
// État du serveur et de la base, pour l'écran Paramètres (admin seulement : rien n'est exposé au public)
router.get('/health', authenticate, authorize('ADMIN'), async (req, res) => {
  try {
    await sequelize.authenticate();
    return res.json({ success: true, data: { api: 'OK', db: 'OK', uptime: Math.round(process.uptime()) } });
  } catch (err) {
    return res.status(503).json({ success: false, data: { api: 'OK', db: 'ERROR' }, message: 'Base de données injoignable' });
  }
});

router.use('/auth', authRoutes);
router.use('/stages', stageRoutes);
router.use('/offres', offreRoutes);
router.use('/aides', aideRoutes);
router.use('/demandes-audience', demandeAudienceRoutes);
router.use('/candidat', candidatRoutes);
router.use('/users', userRoutes);
router.use('/dashboard', dashboardRoutes);
router.use('/admin/candidats', adminCandidatRoutes);
router.use('/admin/dashboard', adminDashboardRoutes);
router.use('/admin/services', serviceRoutes);
router.use('/admin/directions', directionRoutes);
router.use('/permissions', permissionRoutes);
router.use('/admin/settings', settingsRoutes);
router.use('/admin/audit', auditRoutes);
router.use('/admin/notifications-diffusion', diffusionRoutes);
router.use('/admin/decorations', decorationRoutes.admin);
router.use('/decorations', decorationRoutes.publiques);
router.use('/admin/interims', interimRoutes);
router.use('/admin/security', securityRoutes);
router.use('/notifications', notificationRoutes);
router.use('/agent-dashboard', agentDashboardRoutes);
router.use('/admin/api-keys', apiKeyRoutes);
router.use('/external', externalRoutes);
router.use('/push', pushRoutes);
router.use('/admin/db-explorer', adminDbExplorerRoutes);
router.use('/drh', drhRoutes);
router.use('/documents-generes', documentGenereRoutes);

// Route de test
router.get('/health', (req, res) => {
  res.json({
    success: true,
    message: 'API PARES fonctionne correctement',
    timestamp: new Date().toISOString(),
  });
});

module.exports = router;