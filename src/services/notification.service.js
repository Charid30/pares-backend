// src/services/notification.service.js
// Service centralisé : notifications email + in-app (agents + candidats)
const {
  AgentNotificationPref, Agent, Candidat, User, Role, Permission, Service, Direction,
} = require('../models');
const { Op } = require('sequelize');
const emailService = require('./email.service');
const inapp = require('./inapp.service');
const { getAgentDirectionIds } = require('../utils/agentDirections.util');

// =====================================================
// NOTIFIER LES AGENTS (email + in-app)
// =====================================================

// Module de permissions de chaque type de notification
const MODULE_PAR_TYPE = { STAGE: 'STAGE', OFFRE: 'OFFRE', AIDE: 'AIDE', AUDIENCE: 'DEMANDE_AUDIENCE' };

/** Par rôle : acronyme, lecture globale et actions sur le module. */
const chargerRolesDuModule = async (module) => {
  const [roles, permissions] = await Promise.all([
    Role.findAll({ where: { del: 0 }, attributes: ['idrole', 'accronyme', 'lectureGlobale'] }),
    Permission.findAll({ where: { module, del: 0 }, attributes: ['role_idrole', 'action'] }),
  ]);
  const parRole = new Map(roles.map(r => [r.idrole, { accronyme: r.accronyme, global: !!r.lectureGlobale, actions: new Set() }]));
  for (const p of permissions) parRole.get(p.role_idrole)?.actions.add(p.action);
  return parRole;
};

/** Rôles de l'agent (rôle principal + rôles additionnels de ses comptes). */
const rolesDeAgent = (agent, parRole) => {
  const ids = new Set();
  for (const u of agent.users || []) {
    if (u.role_idrole) ids.add(u.role_idrole);
    for (const r of u.additionalRoles || []) ids.add(r.idrole);
  }
  return [...ids].map(id => parRole.get(id)).filter(Boolean);
};

/**
 * Agents à prévenir pour un dossier, parmi ceux qui ont activé ce type de notification :
 * - un administrateur reçoit tout ;
 * - dossier d'une direction : agents de cette direction ayant un droit sur le module (consulter suffit).
 *   Un rôle à lecture globale ne reçoit que ses propres directions ;
 * - dossier sans direction : rôles à lecture globale ayant un droit d'action sur le module (seuls agents à le voir).
 * @param {string} notificationType - STAGE | OFFRE | AIDE | AUDIENCE
 * @param {number|null} directionId - direction du dossier
 */
const agentsDestinataires = async (notificationType, directionId = null) => {
  const [prefs, parRole] = await Promise.all([
    AgentNotificationPref.findAll({
      where: { notificationType, enabled: 1 },
      include: [{
        model: Agent,
        as: 'agent',
        where: { del: 0, actif: 1 },
        attributes: ['idagents', 'email', 'nom', 'prenom'],
        required: true,
        include: [
          {
            model: User, as: 'users', attributes: ['idusers', 'role_idrole'], through: { attributes: [] },
            include: [{ model: Role, as: 'additionalRoles', attributes: ['idrole'], through: { attributes: [] } }],
          },
          { model: Service, as: 'service', include: [{ model: Direction, as: 'directions', through: { attributes: [] } }] },
          { model: Direction, as: 'directionDirecte' },
          { model: Direction, as: 'directions', through: { attributes: [] } },
        ],
      }],
    }),
    chargerRolesDuModule(MODULE_PAR_TYPE[notificationType]),
  ]);

  return prefs.map(p => p.agent).filter((agent) => {
    const roles = rolesDeAgent(agent, parRole);
    if (roles.some(r => r.accronyme === 'ADMIN')) return true;
    if (directionId) {
      return roles.some(r => r.actions.size > 0) && getAgentDirectionIds(agent).includes(directionId);
    }
    return roles.some(r => r.global && [...r.actions].some(a => a !== 'CONSULTER'));
  });
};

/**
 * Notifier les agents concernés par un dossier (voir agentsDestinataires)
 * @param {string} notificationType - STAGE | OFFRE | AIDE | AUDIENCE
 * @param {string} subject - Sujet de l'email
 * @param {string} html - Contenu HTML de l'email
 * @param {object} inappPayload - { type, titre, message, link } pour la notif in-app
 * @param {number|null} directionId - direction du dossier
 */
const notifyAgents = async (notificationType, subject, html, inappPayload = null, directionId = null) => {
  try {
    const agents = await agentsDestinataires(notificationType, directionId);

    for (const agent of agents) {
      // Email
      try {
        await emailService.sendEmail({ to: agent.email, subject, html });
      } catch (e) {
        console.error(`❌ Email agent échoué:`, e.message);
      }
      // In-app
      if (inappPayload) {
        await inapp.push({
          recipientType: 'AGENT',
          recipientId: agent.idagents,
          ...inappPayload,
        });
      }
    }
  } catch (err) {
    console.error('❌ Erreur notifyAgents:', err.message);
  }
};

/**
 * Notifier tous les administrateurs (email + in-app + push) — utilisé pour les alertes
 * de sécurité, sans opt-out possible via les préférences de notification classiques :
 * un bannissement d'IP est une alerte critique, pas une notification métier facultative.
 */
const notifyAdmins = async (subject, html, inappPayload = null) => {
  try {
    const adminUsers = await User.findAll({
      where: { del: 0 },
      include: [
        { model: Role, as: 'role', attributes: ['accronyme'] },
        { model: Role, as: 'additionalRoles', attributes: ['accronyme'], through: { attributes: [] } },
        { model: Agent, as: 'agents', attributes: ['idagents', 'email', 'nom', 'prenom', 'actif'], through: { attributes: [] }, where: { del: 0 }, required: true },
      ],
    });

    const seen = new Set();
    for (const u of adminUsers) {
      const isAdmin = u.role?.accronyme === 'ADMIN' || (u.additionalRoles || []).some(r => r.accronyme === 'ADMIN');
      if (!isAdmin) continue;

      for (const agent of (u.agents || [])) {
        if (agent.actif === false || seen.has(agent.idagents)) continue;
        seen.add(agent.idagents);

        try {
          await emailService.sendEmail({ to: agent.email, subject, html });
        } catch (e) {
          console.error(`❌ Email admin échoué:`, e.message);
        }
        if (inappPayload) {
          await inapp.push({ recipientType: 'AGENT', recipientId: agent.idagents, ...inappPayload });
        }
      }
    }
  } catch (err) {
    console.error('❌ Erreur notifyAdmins:', err.message);
  }
};

// =====================================================
// TEMPLATES AGENTS — Nouvelle demande reçue
// =====================================================

const buildAgentNotifHtml = (module, titre, lignesInfo) => {
  const rows = lignesInfo.map(l => `<p><strong>${l.label} :</strong> ${l.value}</p>`).join('');
  return emailService.buildBaseTemplate(`
    <p class="greeting">Nouvelle demande reçue</p>
    <p class="message">
      Une nouvelle demande de <strong>${module}</strong> a été soumise sur la plateforme PARES et nécessite votre traitement.
    </p>
    <div class="info-box">
      <p><strong>Module :</strong> ${module}</p>
      ${rows}
    </div>
    <div style="text-align:center;">
      <a href="${process.env.FRONTEND_URL || 'http://localhost:4200'}/dashboard/agent" class="button">
        Traiter la demande
      </a>
    </div>
  `, `Nouvelle demande — ${module}`);
};

// =====================================================
// TEMPLATES CANDIDATS — Confirmation soumission
// =====================================================

const sendConfirmationSoumission = async (candidat, module, lignesInfo, urlSuivi) => {
  const rows = lignesInfo.map(l => `<p><strong>${l.label} :</strong> ${l.value}</p>`).join('');
  const html = emailService.buildBaseTemplate(`
    <p class="greeting">Bonjour ${candidat.prenom} ${candidat.nom},</p>
    <p class="message">
      Votre demande de <strong>${module}</strong> a bien été reçue et est en attente de traitement.
    </p>
    <span class="status-badge status-warning">⏳ En attente de traitement</span>
    <div class="info-box">
      ${rows}
    </div>
    <p class="message">
      Vous recevrez une notification par email dès qu'une décision sera prise sur votre demande.
    </p>
    <div style="text-align:center;">
      <a href="${urlSuivi}" class="button">Suivre ma demande</a>
    </div>
  `, `Demande ${module} reçue`);

  // Email
  await emailService.sendEmail({
    to: candidat.email,
    subject: `Votre demande de ${module} a bien été reçue`,
    html,
  });

  // In-app
  if (candidat.idcandidats) {
    await inapp.push({
      recipientType: 'CANDIDAT',
      recipientId: candidat.idcandidats,
      type: `SOUMISSION_${module.toUpperCase().replace(/ /g, '_')}`,
      titre: `Demande de ${module} reçue`,
      message: `Votre demande de ${module} a bien été reçue et est en attente de traitement.`,
      link: urlSuivi,
    });
  }
};

// =====================================================
// TEMPLATES CANDIDATS — Décision (accepté / refusé)
// =====================================================

const sendDecisionEmail = async (candidat, module, decision, lignesInfo, urlSuivi, motif = null) => {
  const accepte = decision === 'ACCEPTE' || decision === 'ACCEPTEE' || decision === 'VALIDEE';
  const badge = accepte
    ? '<span class="status-badge status-success">✓ Demande Acceptée</span>'
    : '<span class="status-badge status-error">✗ Demande Refusée</span>';
  const rows = lignesInfo.map(l => `<p><strong>${l.label} :</strong> ${l.value}</p>`).join('');
  const motifHtml = (!accepte && motif) ? `<p><strong>Motif :</strong> ${motif}</p>` : '';

  const html = emailService.buildBaseTemplate(`
    <p class="greeting">Bonjour ${candidat.prenom} ${candidat.nom},</p>
    <p class="message">
      ${accepte
        ? `Nous avons le plaisir de vous informer que votre demande de <strong>${module}</strong> a été <strong>acceptée</strong>.`
        : `Nous avons le regret de vous informer que votre demande de <strong>${module}</strong> n'a pas pu être acceptée.`
      }
    </p>
    ${badge}
    <div class="info-box">
      ${rows}
      ${motifHtml}
    </div>
    ${accepte ? '' : '<p class="message">Nous vous encourageons à nous contacter pour plus d\'informations.</p>'}
    <div style="text-align:center;">
      <a href="${urlSuivi}" class="button">Voir ma demande</a>
    </div>
  `, `Réponse demande ${module}`);

  // Email
  await emailService.sendEmail({
    to: candidat.email,
    subject: accepte ? `Votre demande de ${module} a été acceptée` : `Réponse à votre demande de ${module}`,
    html,
  });

  // In-app
  if (candidat.idcandidats) {
    const suffix = accepte ? 'ACCEPTE' : 'REJETE';
    await inapp.push({
      recipientType: 'CANDIDAT',
      recipientId: candidat.idcandidats,
      type: `${module.toUpperCase().replace(/ /g, '_')}_${suffix}`,
      titre: accepte ? `Demande de ${module} acceptée ✓` : `Demande de ${module} refusée`,
      message: accepte
        ? `Votre demande de ${module} a été acceptée.`
        : `Votre demande de ${module} n'a pas pu être acceptée.${motif ? ` Motif : ${motif}` : ''}`,
      link: urlSuivi,
    });
  }
};

/**
 * Notifie un candidat qu'un ou plusieurs documents de sa demande de stage
 * doivent être remplacés, sans que la demande soit rejetée pour autant.
 */
const sendDocumentARemplacerStage = async (candidat, stage, documentsLabels, urlSuivi) => {
  const liste = documentsLabels.map(l => `<li>${l}</li>`).join('');
  const html = emailService.buildBaseTemplate(`
    <p class="greeting">Bonjour ${candidat.prenom} ${candidat.nom},</p>
    <p class="message">
      Votre demande de stage (${stage.domaineStage}) est toujours en cours de traitement, mais
      ${documentsLabels.length > 1 ? 'les documents suivants doivent' : 'le document suivant doit'} être remplacé(s) :
    </p>
    <div class="info-box">
      <ul style="margin:0; padding-left:20px;">${liste}</ul>
    </div>
    <p class="message">
      Connectez-vous à votre espace pour remplacer ${documentsLabels.length > 1 ? 'ces documents' : 'ce document'}.
      Votre demande sera examinée dès que ce sera fait.
    </p>
    <div style="text-align:center;">
      <a href="${urlSuivi}" class="button">Remplacer mes documents</a>
    </div>
  `, 'Document à remplacer — demande de stage');

  await emailService.sendEmail({
    to: candidat.email,
    subject: 'Un document doit être remplacé sur votre demande de stage',
    html,
  });

  if (candidat.idcandidats) {
    await inapp.push({
      recipientType: 'CANDIDAT',
      recipientId: candidat.idcandidats,
      type: 'STAGE_DOCUMENT_A_REMPLACER',
      titre: 'Document à remplacer',
      message: `${documentsLabels.length > 1 ? `${documentsLabels.length} documents doivent` : 'Un document doit'} être remplacé(s) sur votre demande de stage.`,
      link: urlSuivi,
    });
  }
};

// =====================================================
// TEMPLATE — Date RDV fixée (audience / offre / aide)
// =====================================================

/**
 * Notifie un candidat qu'une date de rendez-vous a été fixée.
 * Envoie email + in-app + push.
 * @param {object} candidat  - { idcandidats, prenom, nom, email }
 * @param {string} module    - 'audience' | 'offre' | 'aide sociale'
 * @param {string} date      - ex. '15/09/2026'
 * @param {string} heure     - ex. '09:00' (peut être null)
 * @param {string} urlSuivi  - lien de la demande côté candidat
 */
const sendDateRdvEmail = async (candidat, module, date, heure, urlSuivi) => {
  const pushService = require('./push.service');
  const heureStr = heure ? ` à ${heure}` : '';
  const dateLabel = `${date}${heureStr}`;

  const html = emailService.buildBaseTemplate(`
    <p class="greeting">Bonjour ${candidat.prenom} ${candidat.nom},</p>
    <p class="message">
      Nous avons le plaisir de vous informer qu'une date de rendez-vous a été fixée pour votre demande de <strong>${module}</strong>.
    </p>
    <span class="status-badge status-success">📅 Rendez-vous confirmé</span>
    <div class="info-box">
      <p><strong>Date :</strong> ${date}</p>
      ${heure ? `<p><strong>Heure :</strong> ${heure}</p>` : ''}
      <p style="margin-top:8px; color:#666; font-size:13px;">Veuillez vous présenter à l'heure indiquée avec vos documents.</p>
    </div>
    <div style="text-align:center;">
      <a href="${urlSuivi}" class="button">Voir ma demande</a>
    </div>
  `, `Rendez-vous — ${module}`);

  await emailService.sendEmail({
    to: candidat.email,
    subject: `Rendez-vous fixé pour votre demande de ${module} — ${dateLabel}`,
    html,
  });

  if (candidat.idcandidats) {
    await inapp.push({
      recipientType: 'CANDIDAT',
      recipientId: candidat.idcandidats,
      type: `RDV_${module.toUpperCase().replace(/ /g, '_')}`,
      titre: `Rendez-vous — ${module}`,
      message: `Votre rendez-vous est fixé au ${dateLabel}.`,
      link: urlSuivi,
    });

    await pushService.sendPushToUser({
      recipientType: 'CANDIDAT',
      recipientId: candidat.idcandidats,
      titre: `Rendez-vous — ${module}`,
      message: `Votre rendez-vous est fixé au ${dateLabel}. Présentez-vous à l'heure.`,
      link: urlSuivi,
    });
  }
};

// =====================================================
// FONCTIONS MÉTIER PAR MODULE
// =====================================================

const FRONTEND = process.env.FRONTEND_URL || 'http://localhost:4200';

const onNouvelleDemandeStage = async (candidat, stage) => {
  const lignesInfo = [
    { label: 'Candidat', value: `${candidat.prenom} ${candidat.nom}` },
    { label: 'Type', value: stage.typeStage === 'SOUTENANCE' ? 'Soutenance' : 'Perfectionnement' },
    { label: 'Domaine', value: stage.domaineStage },
    { label: 'Durée', value: `${stage.dureeStage} mois` },
    { label: 'Début souhaité', value: new Date(stage.dateDebutSouhaitee).toLocaleDateString('fr-FR') },
  ];
  const html = buildAgentNotifHtml('Stage', 'Nouvelle demande de stage', lignesInfo);
  const id = stage.idstage || '';
  await notifyAgents('STAGE', 'Nouvelle demande de stage soumise', html, {
    type: 'NOUVEAU_STAGE',
    titre: 'Nouvelle demande de stage',
    message: `${candidat.prenom} ${candidat.nom} a soumis une demande de stage (${stage.domaineStage}).`,
    link: `${FRONTEND}/dashboard/agent/stages${id ? `?open=${id}` : ''}`,
  }, stage.direction_iddirection);
};

/** Prévenir les agents de la direction que le candidat a changé le type de sa demande (soutenance ↔ perfectionnement). */
const onTypeStageModifie = async (candidat, stage, ancienType) => {
  const libelle = (t) => (t === 'SOUTENANCE' ? 'Soutenance' : 'Perfectionnement');
  const nomCandidat = `${candidat.prenom} ${candidat.nom}`;
  const html = buildAgentNotifHtml('Stage', 'Type de demande de stage modifié', [
    { label: 'Candidat', value: nomCandidat },
    { label: 'Domaine', value: stage.domaineStage },
    { label: 'Ancien type', value: libelle(ancienType) },
    { label: 'Nouveau type', value: libelle(stage.typeStage) },
  ]);
  await notifyAgents('STAGE', 'Type de demande de stage modifié', html, {
    type: 'STAGE_TYPE_MODIFIE',
    titre: 'Type de demande de stage modifié',
    message: `${nomCandidat} a changé sa demande de stage (${stage.domaineStage}) : ${libelle(ancienType)} → ${libelle(stage.typeStage)}.`,
    link: `${FRONTEND}/dashboard/agent/stages?open=${stage.idstage}`,
  }, stage.direction_iddirection);
};

/**
 * Le candidat a corrigé la direction et / ou le service de sa demande (avant l'approbation) :
 * agents de la direction choisie (e-mail + in-app) et, si la direction change, agents de l'ancienne (in-app).
 */
const onDirectionStageModifiee = async (candidat, stage, ancienneDirectionId, direction, service) => {
  const nomCandidat = `${candidat.prenom} ${candidat.nom}`;
  const libelleDir = direction.accronyme || direction.nom;
  const libelleSvc = service ? (service.accronyme || service.description) : '';
  const html = buildAgentNotifHtml('Stage', 'Direction / service de la demande modifiés par le candidat', [
    { label: 'Candidat', value: nomCandidat },
    { label: 'Domaine', value: stage.domaineStage },
    { label: 'Direction', value: libelleDir },
    { label: 'Service', value: libelleSvc },
  ]);
  await notifyAgents('STAGE', 'Demande de stage : direction ou service modifié par le candidat', html, {
    type: 'STAGE_DIRECTION_MODIFIEE',
    titre: 'Demande de stage pour votre direction',
    message: `${nomCandidat} a choisi ${libelleDir}${libelleSvc ? ` (service ${libelleSvc})` : ''} pour sa demande de stage (${stage.domaineStage}).`,
    link: `${FRONTEND}/dashboard/agent/stages?open=${stage.idstage}`,
  }, direction.iddirection);
  if (ancienneDirectionId && ancienneDirectionId !== direction.iddirection) {
    const agents = await agentsDestinataires('STAGE', ancienneDirectionId);
    for (const agent of agents) {
      await inapp.push({
        recipientType: 'AGENT',
        recipientId: agent.idagents,
        type: 'STAGE_DIRECTION_MODIFIEE',
        titre: 'Demande de stage retirée de votre direction',
        message: `${nomCandidat} a déplacé sa demande de stage (${stage.domaineStage}) vers ${libelleDir}.`,
        link: `${FRONTEND}/dashboard/agent/stages`,
      });
    }
  }
};

/** Prévenir les agents de la nouvelle direction qu'une demande de stage vient de leur être transférée. */
const onStageTransfere = async (candidat, stage, direction) => {
  const nomCandidat = `${candidat.prenom} ${candidat.nom}`;
  const html = buildAgentNotifHtml('Stage', 'Demande de stage transférée', [
    { label: 'Candidat', value: nomCandidat },
    { label: 'Domaine', value: stage.domaineStage },
    { label: 'Direction', value: direction.accronyme || direction.nom },
  ]);
  await notifyAgents('STAGE', 'Demande de stage transférée à votre direction', html, {
    type: 'STAGE_TRANSFERE',
    titre: 'Demande de stage transférée',
    message: `La demande de stage de ${nomCandidat} (${stage.domaineStage}) a été transférée à votre direction.`,
    link: `${FRONTEND}/dashboard/agent/stages`,
  }, direction.iddirection);
};

const onNouvelleDemandeOffre = async (candidat, offre) => {
  const lignesInfo = [
    { label: 'Candidat', value: `${candidat.prenom} ${candidat.nom}` },
    { label: 'Type', value: offre.typeOffre },
    { label: 'Titre', value: offre.titre },
  ];
  const html = buildAgentNotifHtml('Offre', 'Nouvelle demande d\'offre', lignesInfo);
  const id = offre.idoffres || '';
  await notifyAgents('OFFRE', 'Nouvelle demande d\'offre soumise', html, {
    type: 'NOUVELLE_OFFRE_SOUMISE',
    titre: 'Nouvelle demande d\'offre',
    message: `${candidat.prenom} ${candidat.nom} a soumis une demande d'offre : « ${offre.titre} ».`,
    link: `${FRONTEND}/dashboard/agent/offres${id ? `?open=${id}` : ''}`,
  }, offre.direction_iddirection);
};

const onNouvelleDemandeAide = async (candidat, aide) => {
  const lignesInfo = [
    { label: 'Candidat', value: `${candidat.prenom} ${candidat.nom}` },
    { label: 'Type', value: aide.typeAide },
    { label: 'Titre', value: aide.titre },
  ];
  const html = buildAgentNotifHtml('Aide', 'Nouvelle demande d\'aide', lignesInfo);
  const id = aide.idaides || '';
  await notifyAgents('AIDE', 'Nouvelle demande d\'aide soumise', html, {
    type: 'NOUVELLE_AIDE',
    titre: 'Nouvelle demande d\'aide',
    message: `${candidat.prenom} ${candidat.nom} a soumis une demande d'aide : « ${aide.titre} ».`,
    link: `${FRONTEND}/dashboard/agent/aides${id ? `?open=${id}` : ''}`,
  }, aide.direction_iddirection);
};

const onNouvelleDemandeAudience = async (candidat, demande) => {
  const lignesInfo = [
    { label: 'Candidat', value: `${candidat.prenom} ${candidat.nom}` },
    { label: 'Mode', value: demande.modeSoumission === 'FICHIER' ? 'Fichier joint' : 'Formulaire' },
    { label: 'Date audience', value: new Date(demande.dateAudience).toLocaleDateString('fr-FR') },
    { label: 'Heure', value: demande.heureAudience },
  ];
  const html = buildAgentNotifHtml('Audience', 'Nouvelle demande d\'audience', lignesInfo);
  const id = demande.iddemande || '';
  await notifyAgents('AUDIENCE', 'Nouvelle demande d\'audience soumise', html, {
    type: 'NOUVELLE_AUDIENCE',
    titre: 'Nouvelle demande d\'audience',
    message: `${candidat.prenom} ${candidat.nom} a demandé une audience pour le ${new Date(demande.dateAudience).toLocaleDateString('fr-FR')}.`,
    link: `${FRONTEND}/dashboard/agent/audiences${id ? `?open=${id}` : ''}`,
  }, demande.direction_iddirection);
};

/**
 * Alerte les administrateurs qu'une adresse IP vient d'être bannie
 * (automatiquement suite à des tentatives d'injection, ou manuellement).
 */
const onIpBannie = async ({ ip, pattern, path, method, attempts, bannedUntil, permanent, manuel = false }) => {
  const html = emailService.buildBaseTemplate(`
    <p class="greeting">Alerte sécurité</p>
    <p class="message">
      L'adresse IP <strong>${ip}</strong> vient d'être ${manuel ? 'bannie manuellement' : 'bannie automatiquement'}
      sur le portail PARES${permanent ? ' (bannissement définitif)' : ''}.
    </p>
    <div class="info-box">
      ${pattern ? `<p><strong>Type d'attaque :</strong> ${pattern}</p>` : ''}
      ${method && path ? `<p><strong>Requête :</strong> ${method} ${path}</p>` : ''}
      ${attempts ? `<p><strong>Tentatives :</strong> ${attempts}</p>` : ''}
      ${!permanent && bannedUntil ? `<p><strong>Banni jusqu'au :</strong> ${new Date(bannedUntil).toLocaleString('fr-FR')}</p>` : ''}
    </div>
    <div style="text-align:center;">
      <a href="${FRONTEND}/dashboard/admin/securite" class="button">Voir la page Sécurité</a>
    </div>
  `, 'Alerte sécurité — IP bannie');

  await notifyAdmins(`🔒 Alerte sécurité — IP ${ip} bannie`, html, {
    type: 'SECURITE_IP_BANNIE',
    titre: 'IP bannie',
    message: `L'adresse IP ${ip} a été ${manuel ? 'bannie manuellement' : 'bannie automatiquement'}${pattern ? ` (${pattern})` : ''}.`,
    link: `${FRONTEND}/dashboard/admin/securite`,
  });
};

/**
 * Alerte les administrateurs qu'un compte vient d'être verrouillé suite à trop
 * de tentatives de connexion échouées consécutives (brute-force probable).
 */
const onCompteVerrouille = async ({ username, attempts, lockedUntil, ip }) => {
  const html = emailService.buildBaseTemplate(`
    <p class="greeting">Alerte sécurité</p>
    <p class="message">
      Le compte <strong>${username}</strong> vient d'être verrouillé automatiquement
      après ${attempts} tentatives de connexion échouées consécutives.
    </p>
    <div class="info-box">
      ${ip ? `<p><strong>Adresse IP :</strong> ${ip}</p>` : ''}
      <p><strong>Verrouillé jusqu'au :</strong> ${new Date(lockedUntil).toLocaleString('fr-FR')}</p>
    </div>
    <div style="text-align:center;">
      <a href="${FRONTEND}/dashboard/admin/securite" class="button">Voir la page Sécurité</a>
    </div>
  `, 'Alerte sécurité — Compte verrouillé');

  await notifyAdmins(`🔒 Alerte sécurité — Compte "${username}" verrouillé`, html, {
    type: 'SECURITE_COMPTE_VERROUILLE',
    titre: 'Compte verrouillé',
    message: `Le compte "${username}" a été verrouillé après ${attempts} tentatives de connexion échouées.`,
    link: `${FRONTEND}/dashboard/admin/securite`,
  });
};

// =====================================================
// INITIALISER LES PREFS D'UN NOUVEL AGENT
// =====================================================

const TYPES = ['STAGE', 'OFFRE', 'AIDE', 'AUDIENCE'];

const initAgentNotificationPrefs = async (agentId) => {
  try {
    for (const type of TYPES) {
      await AgentNotificationPref.findOrCreate({
        where: { agent_idagents: agentId, notificationType: type },
        defaults: { enabled: 1 },
      });
    }
  } catch (err) {
    console.error('❌ Erreur init prefs notif agent:', err.message);
  }
};

// =====================================================
// BROADCAST — Candidats (nouvelle campagne / nouvelle offre)
// =====================================================

const broadcastCandidats = async (subject, html) => {
  const BATCH = 100;
  let offset = 0;
  try {
    while (true) {
      const candidats = await Candidat.findAll({
        where: { del: 0 },
        attributes: ['idcandidats', 'email', 'nom', 'prenom'],
        limit: BATCH,
        offset,
      });
      if (!candidats.length) break;
      for (const c of candidats) {
        try {
          await emailService.sendEmail({ to: c.email, subject, html });
        } catch (e) {
          console.error(`❌ Broadcast email échoué:`, e.message);
        }
      }
      offset += BATCH;
      if (candidats.length < BATCH) break;
    }
  } catch (err) {
    console.error('❌ Erreur broadcast candidats:', err.message);
  }
};

/**
 * Broadcast in-app + email pour nouvelle campagne/offre ouverte
 * @param {string} subject - sujet email
 * @param {string} html - contenu email
 * @param {object} inappPayload - { type, titre, message, link }
 */
const broadcastCandidatsWithInApp = async (subject, html, inappPayload) => {
  const BATCH = 100;
  let offset = 0;
  try {
    while (true) {
      const candidats = await Candidat.findAll({
        where: { del: 0 },
        attributes: ['idcandidats', 'email', 'nom', 'prenom'],
        limit: BATCH,
        offset,
      });
      if (!candidats.length) break;
      for (const c of candidats) {
        try {
          await emailService.sendEmail({ to: c.email, subject, html });
        } catch (e) {
          console.error(`❌ Broadcast email échoué:`, e.message);
        }
        if (inappPayload) {
          await inapp.push({
            recipientType: 'CANDIDAT',
            recipientId: c.idcandidats,
            ...inappPayload,
          });
        }
      }
      offset += BATCH;
      if (candidats.length < BATCH) break;
    }
  } catch (err) {
    console.error('❌ Erreur broadcastCandidatsWithInApp:', err.message);
  }
};

// =====================================================
// RENOUVELLEMENTS À PROGRAMMER → AGENTS RH
// =====================================================

/**
 * Agents RH : agents actifs dont un rôle « lecture globale » a RENOUVELLEMENT/VALIDER — ils joignent
 * les conventions des renouvellements de toutes les directions (ex. SOUS_ADMIN RH). L'administration
 * n'est pas visée ; un agent qui a désactivé les notifications STAGE n'est pas prévenu.
 */
const agentsRHRenouvellement = async (module = 'RENOUVELLEMENT', actions = ['VALIDER']) => {
  const roles = await Role.findAll({
    where: { del: 0, lectureGlobale: 1 },
    attributes: ['idrole'],
    include: [{
      model: Permission, as: 'permissions', attributes: [], required: true,
      where: { module, action: { [Op.in]: actions }, del: 0 },
    }],
  });
  const rolesRH = new Set(roles.map(r => r.idrole));
  if (rolesRH.size === 0) return [];

  const [agents, desactives] = await Promise.all([
    Agent.findAll({
      where: { del: 0, actif: 1 },
      attributes: ['idagents', 'email', 'nom', 'prenom'],
      include: [{
        model: User, as: 'users', attributes: ['idusers', 'role_idrole'], through: { attributes: [] },
        include: [
          { model: Role, as: 'role', attributes: ['accronyme'] },
          { model: Role, as: 'additionalRoles', attributes: ['idrole', 'accronyme'], through: { attributes: [] } },
        ],
      }],
    }),
    AgentNotificationPref.findAll({ where: { notificationType: 'STAGE', enabled: 0 }, attributes: ['agent_idagents'] }),
  ]);
  const exclus = new Set(desactives.map(p => p.agent_idagents));

  return agents.filter((agent) => {
    if (exclus.has(agent.idagents)) return false;
    const users = agent.users || [];
    const estAdmin = users.some(u => u.role?.accronyme === 'ADMIN' || (u.additionalRoles || []).some(r => r.accronyme === 'ADMIN'));
    const estRH = users.some(u => rolesRH.has(u.role_idrole) || (u.additionalRoles || []).some(r => rolesRH.has(r.idrole)));
    return estRH && !estAdmin;
  });
};

/**
 * Prévenir les agents RH (e-mail + in-app, qui déclenche le push) que des renouvellements sont
 * « En cours de programmation » : convention à joindre.
 * @param {{ candidat: string, dureeDemandee: number }[]} renouvellements
 * @param {boolean} automatique - approuvés automatiquement après 48 h sans action de la direction
 */
const onRenouvellementsAProgrammer = async (renouvellements, automatique = false) => {
  if (!renouvellements.length) return;
  try {
    const agents = await agentsRHRenouvellement();
    if (!agents.length) return;
    const lien = `${FRONTEND}/dashboard/agent/renouvellements-global/programmation`;
    const nb = renouvellements.length;
    const origine = automatique
      ? 'approuvée(s) automatiquement après 48 h sans action de la direction'
      : 'approuvée(s) par la direction';
    const lignes = renouvellements
      .map(r => `<p><strong>${r.candidat}</strong> — ${r.dureeDemandee} mois demandé(s)</p>`)
      .join('');
    const html = emailService.buildBaseTemplate(`
      <p class="greeting">Renouvellement(s) de stage à programmer</p>
      <p class="message">${nb} demande(s) de renouvellement ${origine} attend(ent) la convention de stage.</p>
      <div class="info-box">${lignes}</div>
      <div style="text-align:center;"><a href="${lien}" class="button">Joindre les conventions</a></div>
    `, 'Renouvellements à programmer');

    for (const agent of agents) {
      if (agent.email) {
        try {
          await emailService.sendEmail({ to: agent.email, subject: `${nb} renouvellement(s) de stage à programmer`, html });
        } catch (e) {
          console.error('❌ E-mail RH renouvellement:', e.message);
        }
      }
      await inapp.push({
        recipientType: 'AGENT',
        recipientId: agent.idagents,
        type: 'RENOUVELLEMENT_A_PROGRAMMER',
        titre: 'Renouvellement(s) à programmer',
        message: `${nb} renouvellement(s) de stage ${origine} : convention à joindre.`,
        link: lien,
      });
    }
  } catch (err) {
    console.error('❌ Erreur onRenouvellementsAProgrammer:', err.message);
  }
};

// Demande redirigée vers une autre direction (offre, aide, audience) — 2026-11-05
const REDIRECTION = {
  OFFRE:    { libelle: 'offre',             lienAgent: 'offres',    lienCandidat: 'mes-offres',    id: d => d.idoffres },
  AIDE:     { libelle: 'demande d\'aide',     lienAgent: 'aides',     lienCandidat: 'mes-aides',     id: d => d.idaide },
  AUDIENCE: { libelle: 'demande d\'audience', lienAgent: 'audiences', lienCandidat: 'mes-audiences', id: d => d.iddemande },
};

/**
 * Prévenir les agents de la direction cible (agentsDestinataires : e-mail + in-app, qui déclenche le push) et le
 * candidat (in-app + push) qu'une demande vient d'être redirigée.
 */
const onDemandeTransferee = async (type, demande, direction) => {
  const cfg = REDIRECTION[type];
  const candidat = await Candidat.findOne({ where: { idcandidats: demande.candidats_idcandidats, del: 0 } });
  const nomCandidat = candidat ? `${candidat.prenom} ${candidat.nom}` : 'Un candidat';
  const nomDirection = direction.accronyme || direction.nom;
  const titre = demande.titre ? ` « ${demande.titre} »` : '';
  const Libelle = `${cfg.libelle[0].toUpperCase()}${cfg.libelle.slice(1)}`;
  const html = buildAgentNotifHtml(type === 'AUDIENCE' ? 'Audience' : type === 'AIDE' ? 'Aide' : 'Offre', `${Libelle} redirigée vers votre direction`, [
    { label: 'Candidat', value: nomCandidat },
    ...(demande.titre ? [{ label: 'Titre', value: demande.titre }] : []),
    { label: 'Direction', value: nomDirection },
  ]);
  await notifyAgents(type, `Une ${cfg.libelle} a été redirigée vers votre direction`, html, {
    type: `${type}_REDIRIGEE`,
    titre: `${Libelle} redirigée`,
    message: `La ${cfg.libelle} de ${nomCandidat}${titre} a été redirigée vers votre direction.`,
    link: `${FRONTEND}/dashboard/agent/${cfg.lienAgent}?open=${cfg.id(demande)}`,
  }, direction.iddirection);
  if (candidat) {
    await inapp.push({
      recipientType: 'CANDIDAT', recipientId: candidat.idcandidats, type: `${type}_REDIRIGEE`,
      titre: 'Demande transmise à une autre direction',
      message: `Votre ${cfg.libelle}${titre} a été transmise à la direction ${nomDirection}, qui va la traiter.`,
      link: `${FRONTEND}/dashboard/candidat/${cfg.lienCandidat}`,
    });
  }
};

// ─── Suspension / annulation d'un stage ────────────────────────────────────
const LIBELLE_MODIF = { SUSPENSION: 'suspension', ANNULATION: 'annulation' };
const dateModifFr = (d) => (d ? String(d).slice(0, 10).split('-').reverse().join('/') : '—');
const periodeModif = (type, debut, reprise) => (type === 'SUSPENSION'
  ? `du ${dateModifFr(debut)} à la reprise le ${dateModifFr(reprise)}`
  : `à compter du ${dateModifFr(debut)}`);

/**
 * Nouvelle demande de suspension / annulation : les agents RH (lecture globale + VALIDER ou
 * REJETER sur SUSPENSION_STAGE) décident — e-mail + in-app (push) ; les agents de la direction
 * du stage sont informés dans l'application.
 */
const onDemandeModificationStage = async (demande, stage, candidat) => {
  const nom = `${candidat?.prenom || ''} ${candidat?.nom || ''}`.trim() || 'Un stagiaire';
  const libelle = LIBELLE_MODIF[demande.type];
  const titre = `Demande de ${libelle} de stage`;
  const message = `${nom} demande la ${libelle} de son stage (${stage.domaineStage}) ${periodeModif(demande.type, demande.dateDebut, demande.dateReprise)}.`;
  const lienRH = `${FRONTEND}/dashboard/agent/suspensions`;

  const rh = await agentsRHRenouvellement('SUSPENSION_STAGE', ['VALIDER', 'REJETER']);
  const html = emailService.buildBaseTemplate(`
    <p class="greeting">${titre}</p>
    <p class="message">${message}</p>
    <p class="message">Motif : ${demande.motif}</p>
    <div style="text-align:center;"><a href="${lienRH}" class="button">Traiter la demande</a></div>
  `, titre);
  for (const agent of rh) {
    if (agent.email) {
      await emailService.sendEmail({ to: agent.email, subject: titre, html })
        .catch(e => console.error('❌ E-mail RH suspension:', e.message));
    }
    await inapp.push({ recipientType: 'AGENT', recipientId: agent.idagents, type: 'SUSPENSION_STAGE', titre, message, link: lienRH });
  }

  const dejaPrevenus = new Set(rh.map(a => a.idagents));
  const direction = (await agentsDestinataires('STAGE', stage.direction_iddirection))
    .filter(a => !dejaPrevenus.has(a.idagents));
  for (const agent of direction) {
    await inapp.push({
      recipientType: 'AGENT', recipientId: agent.idagents, type: 'SUSPENSION_STAGE',
      titre, message: `${message} La DRH décide.`, link: lienRH,
    });
  }
};

/** Décision de la DRH : candidat (e-mail + in-app + push) et agents de la direction (in-app). */
const onDemandeModificationDecidee = async (demande, stage, candidat) => {
  const libelle = LIBELLE_MODIF[demande.type];
  const approuvee = demande.status === 'APPROUVEE';
  const urlSuivi = `${FRONTEND}/dashboard/candidat/mes-stages`;
  if (candidat?.email || candidat?.idcandidats) {
    const lignes = [
      { label: 'Stage', value: stage?.domaineStage || '—' },
      { label: 'Demande', value: libelle },
    ];
    if (approuvee) {
      lignes.push({ label: 'Période retenue', value: periodeModif(demande.type, demande.dateDebutRetenue, demande.dateRepriseRetenue) });
      if (demande.type === 'SUSPENSION') {
        const fin = require('./stage.service').finStageReportee(demande, stage);
        lignes.push({
          label: 'Nouvelle fin du stage',
          value: fin ? fin.split('-').reverse().join('/') : 'reportée de la durée de la suspension, à la reprise',
        });
      }
    }
    await sendDecisionEmail(candidat, `${libelle} de stage`, approuvee ? 'ACCEPTE' : 'REJETE', lignes, urlSuivi, demande.reponse_drh);
  }

  const nom = `${candidat?.prenom || ''} ${candidat?.nom || ''}`.trim();
  const agents = await agentsDestinataires('STAGE', stage?.direction_iddirection);
  for (const agent of agents) {
    await inapp.push({
      recipientType: 'AGENT', recipientId: agent.idagents, type: 'SUSPENSION_STAGE',
      titre: `${libelle.charAt(0).toUpperCase()}${libelle.slice(1)} ${approuvee ? 'approuvée' : 'rejetée'}`,
      message: approuvee
        ? `La ${libelle} du stage de ${nom} est approuvée, ${periodeModif(demande.type, demande.dateDebutRetenue, demande.dateRepriseRetenue)}.`
        : `La demande de ${libelle} de ${nom} est rejetée.`,
      link: `${FRONTEND}/dashboard/agent/suspensions`,
    });
  }
};

const lienDocumentsRH = () => `${FRONTEND}/dashboard/agent/documents-generes`;

/** Agents RH prévenus sur le circuit des documents générés. */
const prevenirAgentsRH = async (titre, message, type) => {
  const agents = await agentsRHRenouvellement();
  const html = emailService.buildBaseTemplate(`
    <p class="greeting">${titre}</p>
    <p class="message">${message}</p>
    <div style="text-align:center;"><a href="${lienDocumentsRH()}" class="button">Ouvrir les documents</a></div>
  `, titre);
  for (const agent of agents) {
    if (agent.email) {
      await emailService.sendEmail({ to: agent.email, subject: titre, html })
        .catch(e => console.error('❌ E-mail RH document:', e.message));
    }
    await inapp.push({ recipientType: 'AGENT', recipientId: agent.idagents, type, titre, message, link: lienDocumentsRH() });
  }
};

const nomDuCandidat = (document) => `${document.stage?.candidat?.prenom || ''} ${document.stage?.candidat?.nom || ''}`.trim();

/** Le candidat a joint sa signature : un agent RH vérifie la photo. */
const onSignatureAVerifier = async (document) => {
  await prevenirAgentsRH('Signature à vérifier',
    `${nomDuCandidat(document)} a joint la photo de sa signature : vérifiez la convention.`, 'SIGNATURE_A_VERIFIER');
};

/** Le DRH a renvoyé un document : les agents RH le corrigent. */
const onDocumentRenvoye = async (document) => {
  await prevenirAgentsRH('Document renvoyé par le DRH',
    `Le document de ${nomDuCandidat(document)} est à corriger. Motif : ${document.motifRetour}`, 'DOCUMENT_RENVOYE');
};

/** Un document attend la signature : e-mail au DRH titulaire, et à l'intérimaire pendant son intérim. */
const onDocumentASigner = async (document) => {
  const { ProfilDrh, InterimDrh } = require('../models');
  const { Op } = require('sequelize');
  const profil = await ProfilDrh.findByPk(1);
  const jour = new Date().toISOString().slice(0, 10);
  const interim = await InterimDrh.findOne({
    where: { arreteLe: null, dateDebut: { [Op.lte]: jour }, dateFin: { [Op.gte]: jour } },
    include: [{ model: Agent, as: 'agent', attributes: ['idagents', 'email'] }],
  });
  // Titulaire avec un compte d'agent, ou intérimaire : ils signent depuis l'espace agent
  const { UserAgent } = require('../models');
  const lienTitulaire = !interim && profil?.user_idusers ? await UserAgent.findOne({ where: { users_idusers: profil.user_idusers } }) : null;
  const agentId = interim?.agent?.idagents || lienTitulaire?.agents_idagents || null;
  const lien = `${FRONTEND}${agentId ? '/dashboard/agent/documents-drh' : '/dashboard/drh'}`;
  const titre = 'Document à signer';
  const message = `Le document de ${nomDuCandidat(document)} attend votre signature.`;
  const html = emailService.buildBaseTemplate(`
    <p class="greeting">${titre}</p>
    <p class="message">${message}</p>
    <div style="text-align:center;"><a href="${lien}" class="button">Ouvrir mon espace</a></div>
  `, titre);
  const email = interim?.agent?.email || profil?.email;
  if (email) await emailService.sendEmail({ to: email, subject: titre, html }).catch(e => console.error('❌ E-mail DRH:', e.message));
  if (agentId) {
    await inapp.push({ recipientType: 'AGENT', recipientId: agentId, type: 'DOCUMENT_A_SIGNER', titre, message, link: lien });
  }
};

module.exports = {
  onDemandeTransferee,
  agentsDestinataires,
  onSignatureAVerifier,
  onDocumentRenvoye,
  onDocumentASigner,
  notifyAgents,
  onRenouvellementsAProgrammer,
  onDemandeModificationStage,
  onDemandeModificationDecidee,
  notifyAdmins,
  initAgentNotificationPrefs,
  sendConfirmationSoumission,
  sendDecisionEmail,
  sendDateRdvEmail,
  sendDocumentARemplacerStage,
  onNouvelleDemandeStage,
  onStageTransfere,
  onTypeStageModifie,
  onDirectionStageModifiee,
  onNouvelleDemandeOffre,
  onNouvelleDemandeAide,
  onNouvelleDemandeAudience,
  onIpBannie,
  onCompteVerrouille,
  broadcastCandidats,
  broadcastCandidatsWithInApp,
};
