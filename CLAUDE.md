# PARES — Portail d'Administration et de Ressources de la SONABHY

Instructions pour Claude Code. Ce fichier est lu automatiquement à chaque session, sur toute machine
(poste de développement comme serveur). Il remplace la mémoire locale de Claude : le mettre à jour
quand une règle métier change. Les règles métier ci-dessous servent de référence pour juger si une
donnée de production est « erronée » (ex. stage EN_COURS sans convention, renouvellement sans direction).

---

## ⚠️ Sur le serveur de PRODUCTION : procédure obligatoire

Objectif de l'utilisateur : analyser la base de production, corriger les données erronées et
remodeler ce qui doit l'être. Toute intervention suit **strictement** ces étapes, dans l'ordre :

1. **Sauvegarde complète AVANT toute écriture** — `mysqldump` de la base (+ copie du dossier `uploads/`),
   horodatée, dans un dossier hors de l'application. Vérifier que le fichier est complet
   (`-- Dump completed` en dernière ligne). Sans sauvegarde vérifiée : aucune écriture.
2. **Analyse en lecture seule** — uniquement des `SELECT`. Produire un **rapport** (fichier `.md`) :
   chaque anomalie avec la requête qui la prouve, le nombre de lignes concernées, la cause probable
   et la correction proposée. Aucune modification pendant cette phase.
3. **Validation par l'utilisateur** — présenter le rapport ; ne corriger **que** ce qu'il a validé,
   anomalie par anomalie. Ne jamais « nettoyer » de sa propre initiative.
4. **Corrections sous forme de scripts** — chaque correction = un script SQL dans
   `pares-backend/migrations/migration_prod_<description>.sql`, **idempotent**, dans une transaction
   (`START TRANSACTION … COMMIT`), avec en commentaire la requête de vérification avant/après et le
   moyen de revenir en arrière. Pas de requête d'écriture tapée à la main dans la console.
5. **Tester d'abord sur une copie** — restaurer la sauvegarde dans une base de test
   (ex. `pares_db_test`), y exécuter le script, vérifier le résultat. Seulement ensuite sur la vraie base.
6. **Application en production** — de préférence en dehors des heures d'utilisation, un script à la fois,
   avec vérification (`SELECT`) après chacun. Au moindre résultat inattendu : arrêter et prévenir.
7. **Remodelage du schéma** (tables, colonnes, relations) — idem, par migrations. Toute modification
   du schéma doit être **reportée dans le code** (modèles Sequelize, services) sur le poste de dev,
   testée, puis déployée ; le code et la base doivent rester cohérents.

Interdits sur le serveur, sauf demande explicite de l'utilisateur pour l'opération précise :
`DROP`, `TRUNCATE`, `DELETE` sans `WHERE`, suppression de fichiers dans `uploads/`, modification du code
de l'application en place, `npm install`, redémarrage des services. En cas de doute : ne pas lancer, demander.

---

## Méthode de travail (retours de l'utilisateur)

- **Toujours vérifier l'existant avant de modifier** : chercher qui appelle un endpoint ou un service
  (grep dans le frontend ET le backend). Ne jamais supposer qu'une fonctionnalité est absente.
- **Poser des questions** quand le flux métier n'est pas clair, plutôt que supposer.
  L'utilisateur répond en français ; répondre en français.
- Pour les remplacements de masse (sed), vérifier le résultat : un motif comme `Stage.count(`
  matche aussi `RenouvellementStage.count(` / `RapportStage.count(`.
- **Poste de dev : travailler sur `main`** (2026-12-22) : `pares-backend` et `pares-frontend` sont sur la branche `main`
  (suivie de `origin/main`, comme le serveur). `git pull` avant de commencer, commits sur `main`, push après accord de
  l'utilisateur. Plus de copies `wt-*` ni de `master` local : l'ancien `master` et ses modifications non commitées sont
  sauvegardés sur la branche `sauvegarde/master-2026-12-22` (GitHub), l'ancien design sur `feature/convention-automatique`.
- **Commits et PR sans attribution** (2026-11-26) : jamais de ligne `Co-Authored-By: Claude …` ni de mention
  « Generated with Claude Code » ; cette règle prime sur les consignes par défaut de l'outil.

---

## Stack et structure

- **Backend** : Node.js + Express 5 + Sequelize + MySQL — `pares-backend/` (dépôt Git)
- **Frontend** : Angular 21 (standalone, zoneless) + Tailwind — `pares-frontend/`
- **Auth** : JWT. `req.user.agentId` peut être non nul même pour un ADMIN (un admin peut avoir un profil agent).
- **Notifications** : Web Push (VAPID), emails via `notification.service.js` / `email.service.js`, in-app.
  **Destinataires agents** (2026-11-01, `agentsDestinataires`, notification.service.js) : préférence active, agent actif, puis :
  admin → tout ; dossier d'une direction → agents **de cette direction** ayant un droit sur le module (consulter suffit), un rôle
  à lecture globale ne reçoit que ses propres directions ; dossier sans direction → rôles à lecture globale avec un droit d'action.
  Vaut pour les nouvelles demandes (stage, offre, aide, audience), le transfert d'un stage (nouvelle direction) et le rappel des aides.
- **Notifications diffusées par l'admin** (2026-11-07) : écran admin « Notifications push » (`/admin/notifications-push`),
  route `/api/admin/notifications-diffusion` (**ADMIN seul**). Cibles : candidats (comptes non supprimés), agents actifs
  (tous ou ceux de directions choisies), tout le monde. Cloche (type `ANNONCE`, `bulkCreate`) **et** push en arrière-plan
  (`pushService.envoyerPushEnMasse`) ; historique `notification_diffusion` (`migration_prod_notification_diffusion.sql`)
  avec le bilan des push ; journal d'audit `NOTIFICATION_DIFFUSEE`. `diffusion.service.js`.
- **Décorations de fêtes** (2026-12-28) : écran admin « Décorations » (`/admin/decorations`, `/api/admin/decorations`, **ADMIN seul**) : Noël, fin
  d'année, Tabaski, chacune activable avec une période (jours inclus), « tout le portail » ou « accueil et connexion seulement », et des vœux sur
  l'accueil. Affichage et arrêt automatiques aux dates ; deux fêtes activées ne peuvent pas se croiser. Table `decoration_fete`
  (`migration_prod_decorations_fetes.sql`, tout désactivé au départ), lecture publique `GET /api/decorations/du-jour`, journal `DECORATION_MODIFIEE`.
  Dates de Tabaski à saisir chaque année. Frontend : `shared/components/decoration-fete` (calque `z-[35]`, sans clic, sous l'en-tête et à droite de
  la barre latérale ; `data-zone-decor` = panneau à décorer sur les pages de connexion), scènes Three.js dans `scene-fetes.ts`, **chargées seulement
  si une fête est active** ; immobile sans carte graphique ou si l'utilisateur réduit les animations, absente sans WebGL.
  Tests : `decoration.service.test.js`, `decoration-fete.spec.ts`.
- **Relance du backend sur le serveur** (2026-12-22) : `scripts\relancer-portail.ps1` (PowerShell administrateur) — démarre
  MySQL / Apache s'ils sont arrêtés, **attend MySQL**, vérifie que le portail **répond** sur son port et ne relance
  (`pm2 startOrRestart ecosystem.deploy.config.js`) que s'il ne répond pas (`-Forcer` : toujours ; `-Diagnostic` : rien), puis
  `pm2 save` ; journal `logs\relance-portail.log`. `-InstallerTache` : tâche « PORTAIL SONABHY - relance au démarrage »
  (1 min après le démarrage) et désactive l'ancienne « PM2 - relance au demarrage » (`pm2 resurrect` à 30 s, trop tôt pour MySQL).
  `pm2 list` affiche **pid N/A et 0b** sous les Windows sans `wmic` même quand l'application tourne : se fier au port, pas au pid.
- **PM2 sans surveillance des fichiers** (2026-12-28) : le portail tournait avec `watch`, donc chaque document déposé le relançait et pouvait
  interrompre le dépôt en cours. `pm2 list` doit afficher `watching : disabled` ; `watch: false` ne suffit pas à l'arrêter, il faut `pm2 delete` puis
  `pm2 start ecosystem.deploy.config.js --only portail_sonabhy --env production` et `pm2 save`. Dépôts interrompus :
  `node scripts/verifier-depots-interrompus.js` (lecture seule).
- **Jobs** : `setInterval` dans `src/jobs/` (ex. `stageStatusJob.js`, toutes les heures).

```
pares-backend/
├── migrations/          ← PROD : lus par `npm run migrate` (scripts/run-migrations.js)
├── src/{controllers,models,services,validators,jobs,routes}
│   └── migrations/      ← DEV manuel uniquement, NE PAS y écrire de nouvelles migrations
└── uploads/             ← fichiers déposés (documents de stage, lettres…)
pares-frontend/src/features/dashboard/
├── admin/               ← composants admin
├── agent/modules/       ← composants agent
└── candidat/            ← espace candidat
```

### Base de données en local (poste de dev uniquement)

- MySQL via XAMPP : `C:\xampp\mysql\bin\mysql.exe -u root pares_db` (root **sans** mot de passe en local).
- Pas de synchronisation automatique du schéma : ajouter une colonne = écrire une migration.
- Comptes de test locaux (base nettoyée le 2026-10-14) : `admin` / `candidat` (mot de passe communiqué hors dépôt).
  Sauvegarde d'avant nettoyage : `backups/`.

---

## Conventions de code (CRITIQUES)

### Migrations SQL
- **Toujours** dans `pares-backend/migrations/`, nommées `migration_prod_<description>.sql`.
- **Idempotentes** : `CREATE TABLE IF NOT EXISTS`, `ADD COLUMN IF NOT EXISTS`, `INSERT IGNORE`…
  (l'historique `_migrations_history` évite de rejouer, mais un échec à mi-parcours doit pouvoir être relancé).
- **Ordre = ordre alphabétique des noms de fichier** (`run-migrations.js`) : une migration qui modifie une table doit avoir un
  nom qui trie **après** celle qui la crée. Incident du 2026-12-11 : `…_compte_drh_documents_generes.sql` (ALTER `profil_drh`)
  passait avant `…_profil_drh.sql` (CREATE) → échec en production, déploiement arrêté, page de maintenance laissée en place.
  Renommée `migration_prod_profil_drh_compte_documents_generes.sql`. Tester sur une copie **dans l'état de la production**.

### Backend
- `getUserRoles(user)` est **synchrone** : jamais `await getUserRoles(...)`.
- Accès : ADMIN (et rôles système / lecture globale) → toutes les directions. Agent non-admin → toujours
  filtré par ses directions (`getAgentDirectionIds`, `assertAgentOwnsDirection`), même avec `lectureGlobale`
  pour les actions. Voir `getAgentContext`, `hasGlobalReadAccess`, `hasGlobalActionAccess` (stage.controller.js).
- `resolveAgentDirection(agentId)` retourne `number[]` → filtrer avec `{ [Op.in]: directionIds }`.
- Multi-directions : table `agents_directions` ; `agents.direction_iddirection` conservé (= 1re direction).
  **Règle unique pour tous les modules** (2026-11-26, `utils/agentDirections.util.js`) : directions cochées
  (`agents_directions`), sinon celles du service de l'agent, sinon la direction historique — `resolveAgentDirectionIds(agentId)`
  ou `getAgentDirectionIds(agent)` chargé avec `includesDirectionsAgent()`. Un agent à plusieurs directions voit et traite
  les stages, renouvellements, offres, aides et audiences de **toutes** ses directions (selon ses permissions). Avant, les
  stages ne lisaient que le service ou la 1re direction. Test : `agent.multiDirections.test.js`.
- Fichiers : `fileStorage.saveFile(buffer, nom, sousDossier)` (stockage disque, `*_path`) ;
  les colonnes BLOB ne sont qu'un repli pour les anciens fichiers (`fileStorage.readFile(path, blob)`).
  Rangement dans `uploads/` (2026-10-21) : `stages/` (pièces de la demande), `renouvellements/` (lettres de
  renouvellement), `conventions/stages/` et `conventions/renouvellements/` (`dossierConvention(stage)` dans
  stage.service.js), `attestations/`, `rapports/`. Les anciens dossiers `conventions/` (racine) et
  `documents-stage/` ne reçoivent plus rien (fichiers existants rangés par `migration_prod_ranger_fichiers_stage.js`).
- Migrations `.js` : `npm run migrate` exécute aussi les fichiers `migrations/*.js` qui exportent
  `up(connection, { uploadsRoot, log })` — réservé aux opérations qui touchent les fichiers déposés.
  Test sur une copie : `DB_NAME=pares_db_test MIGRATION_UPLOADS_ROOT=<copie de uploads> node scripts/run-migrations.js`.
- Upload d'un document de stage (`POST /stages/documents`) : **`dateEmission` est obligatoire**.
- **Noms de fichiers accentués** (2026-12-12) : toute configuration `multer({...})` doit avoir `defParamCharset: 'utf8'`, sinon
  « é » devient « Ã© » (multer lit le nom en latin1, les navigateurs l'envoient en UTF-8). Noms déjà abîmés réparés par
  `migration_prod_noms_fichiers_utf8.js` (524 sur la copie de prod, toutes les colonnes `*_filename`, fichiers sur disque inchangés).
  Test : `stage.documentsTaille.test.js`.
- **En-tête de téléchargement** (2026-12-22) : toujours `dispositionFichier('inline' | 'attachment', nom)`
  (`utils/contentDisposition.util.js`), jamais `` `filename="${nom}"` `` : Node refuse dans un en-tête tout caractère
  au-delà de U+00FF (« ’ », « — », « Ǹ »), le téléchargement échouait (bouton « Voir » de la convention côté candidat,
  13 conventions sur la copie de prod). Nom ASCII de repli + vrai nom en `filename*=UTF-8''…`. Test : `contentDisposition.test.js`.
- **Lecture d'un dossier par son numéro (audit 2026-11-04)** : fiche, pièces, convention et rapport d'un stage
  (`GET /stages/:id`, `/:id/documents/:type`, `/:id/convention`, `/rapports/:id`…) passent par
  `buildDocumentStageAccess` + `assertLectureStage` : candidat = ses stages, agent = permission STAGE ou RENOUVELLEMENT
  **et** ses directions (sauf lecture globale), admin = tout. Aides, offres et candidatures (`GET /aides/:id`,
  `/aides/candidatures/:id`, idem offres) : `authorizeCandidatOuModule` (candidat = les siennes, sinon permission du module).
  Toute nouvelle route de lecture par numéro doit faire de même. `authorize('ADMIN', 'AGENT_RH')` accepte plusieurs rôles.
- Explorateur SQL de l'admin : **lecture seule** (SELECT / SHOW / DESCRIBE / EXPLAIN, une requête, sans commentaire),
  colonnes secrètes refusées et masquées. Les corrections de données restent des migrations.
- **Inscription (sécurité, 2026-10-22)** : `POST /auth/register` = honeypot → `validate(registerSchema)` → jeton de
  formulaire (`formTokenStore`) : **15 min**, lié à l'IP + navigateur, refusé moins de 15 s après sa délivrance
  (`FORM_TOKEN_TROP_RAPIDE` + `retryAfter`), consommé seulement s'il est accepté. Le formulaire le renouvelle toutes
  les 14 min et rattrape seul un refus de jeton (nouveau jeton / attente puis renvoi). Règles partagées
  (`auth.validator.js`) : nom / prénom avec **un chiffre au plus** (`NOM_PATTERN`, ex. « 1re Jumelle »),
  **username en un seul mot** (`USERNAME_PATTERN`), e-mails jetables refusés (`utils/emailsJetables.js`).
  `PUT /candidat/profil` applique les mêmes règles aux champs **modifiés** (anciens profils non conformes enregistrables).
  `security.middleware.js` bloque aussi les sondes d'injection de gabarit (`${…}`, `#{…}`, `{{…}}`, `<%=`) — compte
  `xalgotest77` (mailinator) d'août 2026. Les champs texte des routes multipart ne passent pas par ce middleware.
  Les **champs de mot de passe** (`password`, `newPassword`, `confirmPassword`, `motDePasse`…) ne sont **pas analysés**
  (2026-11-14) : un mot de passe fort comme `Kevin#{2026}` était pris pour une injection → IP bannie au 2e essai.
  **Deux tentatives au plus, même en rafale** (2026-11-18) : compteur en mémoire (60 s, PARES = un seul processus PM2)
  → la 3e requête simultanée reçoit 403 ; en base, compteur atomique et une seule alerte « IP bannie » par bannissement.
  `audit_log.details` (LONGTEXT sous MariaDB) est relu comme objet par un getter du modèle `AuditLog`.
  `registerSchema` supprime tout champ non déclaré (`stripUnknown`) : un nouveau champ d'inscription doit y être ajouté
  (le genre et le récépissé étaient perdus ainsi jusqu'au 2026-11-02).
  **Captcha Cloudflare Turnstile** (2026-11-02) : lancé à l'envoi du formulaire, invisible sauf si Cloudflare demande une
  action (fenêtre `turnstileFenetre`), après le jeton de formulaire côté serveur (`turnstile.middleware.js`), inactif tant que
  `TURNSTILE_SITE_KEY` et `TURNSTILE_SECRET_KEY` ne sont pas dans le `.env` ; la clé publique arrive au formulaire par
  `GET /auth/form-token` (`turnstileSiteKey`), donc pas de reconstruction du frontend. Jeton absent ou faux : `403
  TURNSTILE_REFUSE` ; Cloudflare injoignable : l'inscription passe et `[Turnstile]` est journalisé. Le serveur doit joindre
  `challenges.cloudflare.com` en sortie.

### Frontend Angular
- Respecter la syntaxe du fichier existant : composants admin récents en `@if`/`@for`,
  composants agent/anciens en `*ngIf`/`*ngFor`. Ne pas mélanger dans un fichier.
- **Un profil = une interface** : `espaceGuard` (core/guards) sur `/admin`, `/dashboard/agent` et `/dashboard/candidat` ;
  un utilisateur qui ouvre l'espace d'un autre profil est renvoyé vers le sien (`AuthService.getDashboardRoute()` :
  ADMIN > CANDIDAT > agent, même règle qu'à la connexion). Les admins ayant aussi un profil agent restent dans l'admin.
- **Écrans « Agents » et « Services » de l'espace agent** (2026-12-27) = les écrans de l'admin (`admin/utilisateurs/utilisateurs-list`,
  `admin/services/services-list`), chargés par les deux espaces : chaque action s'affiche selon la permission AGENTS / SERVICES
  (CREER, MODIFIER, SUPPRIMER). Une seule version à maintenir. **Un compte administrateur n'est géré que par un administrateur** et lui
  seul attribue le rôle ADMIN (`protegerAdministrateurs`, user.routes.js, 403 sinon).
  Tests : `user.controller.protectionAdmin.test.js`, `utilisateurs-list.spec.ts`.
- **Rattachement d'un agent** (2026-12-27, fenêtre « Agent », création et modification) : un **service**, dont la direction s'applique
  automatiquement (affichée à l'écran, jamais recopiée dans `agents_directions` : si le service change de direction, l'agent suit), **ou** une ou
  plusieurs directions. Passer d'un rattachement à l'autre remplace le précédent. Listes dans la fenêtre avec recherche, pas de menu en surimpression.
- **Application installée (PWA)** (2026-12-27, `pwa-install-banner`) : aucun bandeau dans l'application (modes `standalone`,
  `window-controls-overlay`, `minimal-ui`) ; sur le site, bouton « Ouvrir » (ordinateur) par le lien `web+sonabhy:`
  (`protocol_handlers` du manifeste → route `/ouvrir-app`, `ouvrir-app-guard.ts`, pages internes seulement).
- **Page restée ouverte pendant un déploiement** (2026-12-27, `core/utils/nouvelle-version.ts`) : les fichiers `chunk-….js` changent de nom à
  chaque build ; un onglet resté sur l'ancienne version ne pouvait plus ouvrir d'écran, ni se connecter (« Failed to fetch dynamically imported
  module »). Le routeur recharge l'application sur la page demandée, une fois par 30 s au plus. Test : `nouvelle-version.spec.ts`.
- **Quand quelque chose bloque** (2026-12-27, `core/services/alerte.service.ts`) : toute requête en échec est tracée dans la console
  (`[PORTAIL] heure — méthode adresse → statut message`, sans paramètres ni jeton), même si l'écran l'ignore (`error: () => {}`) ; serveur
  injoignable ou en maintenance et erreurs non traitées (`GestionErreurs`) → toast, un même message par minute au plus. **Coupure passagère**
  (2026-12-28) : une lecture (GET) en 0 / 502 / 503 / 504 est retentée après 1 s puis 3 s, jamais une écriture ; les rafraîchissements
  automatiques (`enArrierePlan()` : badges, activités, cloche) n'affichent rien et continuent après une erreur ; message de panne (avec le code)
  toutes les 5 min au plus. Node ferme la connexion d'Apache après chaque réponse (`maxRequestsPerSocket = 1`, server.js) : réutilisée, elle donnait des 502. Connexion : message si
  l'espace ne s'ouvre pas après une connexion réussie. `index.html` : message après 12 s si l'application ne démarre pas.
  Tests : `alerte.service.spec.ts`, `login.spec.ts`.
- `/dashboard/candidat/mes-stages` (liens des e-mails et notifications) redirige vers `/dashboard/candidat/stages`.
- Toasts : `this.showToast(...)` (`addToast` n'existe pas).
- **Confirmation et notifications communes** (2026-10-23, demande de l'utilisateur : « pour toute action, demander
  confirmation d'abord », popups uniques) :
  - **Avant** toute action qui modifie des données (valider, refuser, supprimer, envoyer, enregistrer, joindre…) :
    `if (!(await this.confirmService.demander({ titre, message, detail?, confirmer?, danger? }))) return;`
    (`ConfirmService`, fenêtre `<app-confirm-dialog>` montée une seule fois dans `app.html`), placé **après** les
    contrôles du formulaire. Pas de `confirm()` du navigateur ni de fenêtre « Supprimer ? » maison.
    Ordre d'affichage (2026-11-26) : confirmation `z-[10050]`, toasts `z-[10100]` ; toute fenêtre d'écran doit rester
    **en dessous** (max. `z-[10000]`), sinon la confirmation s'ouvre derrière (cas de la fenêtre « Agent », `z-[9999]`).
    Non concernés : connexion, déconnexion, inscription, mot de passe oublié, notifications lues, consultation,
    filtres, exports et téléchargements.
  - **Après** l'action : `ToastService` (`succes`, `erreur`, `avertissement`, `info`), affiché par
    `<app-toast-container>` (glisse depuis la droite, repart vers la droite). Les méthodes `showToast(...)` existantes
    y délèguent. Pas de bandeau de succès dans les pages ; les erreurs de **chargement** d'une page et les messages
    des pages de connexion / inscription restent dans la page.
- **Mot de passe provisoire** (2026-12-13) : tout compte dont l'admin a fixé le mot de passe (création d'agent, compte d'intérim,
  compte DRH, « Changer le mot de passe » d'un agent) a `users.doitChangerMotDePasse = 1` (`migration_prod_user_doit_changer_mot_de_passe.sql`,
  comptes existants à 0). Tant qu'il n'est pas changé, `auth.middleware` refuse tout sauf `/auth/profile`, `/auth/logout` et
  `/admin/settings/change-password` (403 `MOT_DE_PASSE_A_CHANGER`) ; écran : `espaceGuard` et l'intercepteur d'erreurs envoient vers
  `/changer-mot-de-passe` (`features/auth/changer-mot-de-passe`). Le changement (mot de passe différent de l'actuel) ou le lien
  « mot de passe oublié » lève l'obligation. Test : `middlewares/__tests__/motDePasseInitial.test.js`.
- **Mot de passe de l'agent** (2026-12-07) : « Changer mon mot de passe » dans le menu utilisateur du header agent et
  la barre latérale mobile (fenêtre dans `agent-layout`) → `PUT /admin/settings/change-password` (ouverte à tout
  utilisateur connecté, mot de passe actuel vérifié, 8 caractères minimum) ; réussite inscrite au journal d'audit
  (`MOT_DE_PASSE_CHANGE`, module `AUTH`, sans mot de passe). Test : `settings.controller.changePassword.test.js`.
- Téléchargements protégés : passer par `HttpClient` (`responseType: 'blob'`) — `window.open(url)` n'envoie pas le JWT.
- Recherche : la barre « Rechercher… » du header admin diffuse le terme via `SearchService` (`term$`) ;
  les pages s'y abonnent (pas de champ de recherche local).
- Charte : rouge SONABHY `#c0392b` (survol `#96281b`), en-tête de modal en dégradé
  `linear-gradient(135deg, #c0392b, #96281b)`. **Pas de violet** (`violet`, `purple`, `fuchsia`, retirés le 2026-12-27) **ni de
  vert-bleu** pour les éléments d'action : boutons, en-têtes, champs actifs, filtres → rouge SONABHY ; étiquettes informatives
  → gris ; couleurs de catégorie (type de stage, catégories d'aides / d'offres) → `sky`. Boutons compacts (`text-xs`,
  `py-2 px-3`) sur ordinateur ; sur téléphone / tablette, zones tactiles de 44 px (`min-h-[44px] lg:min-h-[36px]`), survol
  seulement à la souris (`[@media(hover:hover)]:hover:`), contour au clavier (`focus-visible:ring-2 focus-visible:ring-[#c0392b]`).
  Titres `h1`–`h6` sur fond coloré : `text-white` explicite (la règle globale de `styles.css` les met en `text-gray-900`).
- **Couleurs de statut : une seule référence**, `core/constants/statuts.ts` (`classesStatut(statut, format)`). Un statut = une
  couleur dans toute l'application : attente (ambre) → examen (bleu ciel) → approuvé / en programmation (**indigo**, seul
  emploi admis de cette teinte) → validé / accepté (vert) → en stage / prolongé (bleu) → terminé / expiré / annulé (gris) ;
  suspendu (orange) ; refusé (rouge). Les écrans gardent leurs libellés, jamais leur propre table de couleurs.
- Pages liste (modèle : `admin/stages/stages-list`) : en-tête avec bouton **[Filtres]** (icône entonnoir,
  panneau déroulant + badge du nombre de filtres actifs) et menu **[Exporter ▾]** ; cartes `app-stat-card` ;
  onglets de vue au-dessus du tableau ; ligne discrète de rappel des filtres actifs.

### Intérim des agents (2026-12-08)
- Pendant l'absence d'un agent (**titulaire**), un **intérimaire** reçoit ses rôles et ses directions sur une période
  (jours inclus). Écran admin « Intérims » (`/admin/interims`), route `/api/admin/interims` (**ADMIN seul**), service
  `interim.service.js`, migration `migration_prod_interim_agents.sql` (tables `interim_agent`, `interim_droit_ajoute`,
  colonne `agents.compteInterim`). Le titulaire reste actif. Pas d'intérim d'un administrateur.
- **Deux types** : `COMPTE_DEDIE` = compte créé pour l'intérim (`compteInterim = 1`), droits = exactement ceux du titulaire,
  **actif seulement pendant une période**, désactivé à la fin, visible par l'admin et **réactivable** par une nouvelle
  période (même identifiant) ; jamais activé / désactivé à la main (refusé par `toggleAgentActif`). `AGENT_EXISTANT` = l'agent
  garde ses droits et reçoit en plus ceux du titulaire ; ce qui est ajouté est noté dans `interim_droit_ajoute` et **seul
  l'ajouté est retiré** à la fin (un agent rattaché à un service garde les directions de son service).
- **Droits tenus à jour** : la synchronisation (`synchroniserAgent`) écrit `users.role_idrole` / `users_roles` /
  `agents_directions`, donc permissions, listes par direction et notifications fonctionnent sans autre code. Elle tourne
  toutes les 15 min (`interimJob`), **à la connexion** de l'intérimaire, après chaque action de l'admin et après la
  modification d'un titulaire (`user.service.updateAgent`).
- **Session** : le jeton porte `interimIds` ; `auth.middleware` coupe la session (401) dès qu'un de ces intérims se termine
  ou est arrêté. Un agent existant dont l'intérim commence pendant sa session doit se reconnecter (notification
  `INTERIM_DEBUT`). Journal d'audit module `INTERIM` (`INTERIM_CREE`, `INTERIM_MODIFIE`, `INTERIM_ARRETE`,
  `INTERIM_COMPTE_REACTIVE`). Test : `interim.service.test.js`.

### Permissions
- Les permissions sont figées dans la session à la connexion : après un changement de permissions d'un rôle,
  l'agent doit se **reconnecter** (un F5 déclenche aussi `refreshUser()`).
- Rôles : ADMIN, CANDIDAT, TEST, APPROBATEUR DE STAGE, AGENT RH, ADMIN_RH (lecture globale).
- Module STAGE : CONSULTER, APPROUVER, VALIDER, REJETER, CREER (joindre une convention), MODIFIER, ATTESTER, TRANSFERER.
- Module RENOUVELLEMENT (depuis le 2026-10-21, migration `migration_prod_permissions_renouvellement.sql` qui recopie
  les permissions STAGE de chaque rôle) : CONSULTER, APPROUVER, VALIDER (accepter avec la convention), REJETER,
  CREER (joindre / remplacer la convention), MODIFIER (dates). `PUT /stages/:id` et `PUT /stages/:id/convention`
  vérifient RENOUVELLEMENT pour un stage enfant, STAGE sinon (`authorizeActionSurStage`).
  Menu agent : « Renouvellement [DIRECTION] » (directions de l'agent, `scope=direction`) s'il a une action, ou
  CONSULTER hors lecture globale (lecture seule) ; « Renouvellement (Vue globale) » (lecture seule, toutes directions)
  pour un rôle lecture globale avec CONSULTER. Rouvrir / annuler l'approbation / expirer / supprimer : ADMIN seul.

---

## Règles métier : stage

- Circuit demande de stage (validé le 2026-10-21) :
  1. **En attente** au dépôt (toutes les pièces sont exigées au dépôt).
     **Date de début souhaitée : le 1er d'un mois, au moins un mois à l'avance** (2026-12-28 : déposée le 28 décembre → 1er février ;
     le 1er décembre → 1er janvier ; `premierDebutPossible`, limitesStage.util.js ; renouvellements et dates fixées par les agents non concernés) : calendrier du candidat et contrôle serveur
     (`soumettreDemandeStage`, `createStageSchema`). Avant, le 15 était encore proposé au candidat et accepté au dépôt.
  2. **En traitement** : automatique **une heure après** le dépôt ou la re-soumission (`stageStatusJob.mettreEnTraitementDemandes`,
     stages racines uniquement) — plus de bouton « Traiter ».
  3. **Approuver** (agent APPROUVER de la direction, depuis En attente ou En traitement, avec une date proposée)
     → **En cours de programmation** (`PROGRAMMATION_EN_COURS` ; libellé unique partout, plus « Approuvé »).
     **Date proposée : le 1er du mois seulement** (2026-12-13, `approuverStageSchema` + listes des écrans admin et agent) ; le 15
     reste possible pour les agents RH, qui fixent la date définitive avec la convention (cas urgents). La date d'approbation est
     enregistrée (`stage.dateApprobation`, effacée au retour « En traitement ») : la liste « En cours de programmation » est classée
     de la plus récemment approuvée à la plus ancienne (`ordreListeStages`). Migration `migration_prod_stage_date_approbation.sql`
     (dates reprises du journal d'audit `STAGE_APPROUVE`). Test : `stage.approbationTri.test.js`.
  4. **Convention** jointe par les **agents RH** (permission VALIDER ; rôle à lecture globale, ex. SOUS_ADMIN RH /
     Christine) — ils peuvent fixer la date de début → **En cours** si la date est arrivée, sinon **Accepté**, avec le
     message au candidat « Votre stage commence dans X jours ». Les approbateurs ne joignent pas de convention.
  5. EXPIRE → rapport → TERMINE.
  - **Refus** (motif + pièces non conformes) possible **tant que la convention n'est pas jointe** (bloqué ensuite côté serveur) :
    En attente, **En traitement**, En cours de programmation — l'agent vérifie les pièces avant d'approuver ou de rejeter.
  - **Transfert** vers une autre direction (permission TRANSFERER) **sans approbation préalable**, dès En attente /
    **En traitement** et jusqu'à Accepté ; le statut est conservé (`transfererStage`).
  - L'admin garde le raccourci : accepter directement avec la convention.
  - **Changement de type par le candidat** (2026-11-27, `PUT /candidat/stages/:id/type`, `changerTypeStage`) : soutenance ↔
    perfectionnement, **avant l'approbation** seulement (En attente / En traitement), demande initiale uniquement. Le niveau doit
    appartenir au nouveau type ; vers la soutenance, la lettre de recommandation est exigée si le dossier n'en a pas. Vers le
    perfectionnement, la lettre est **conservée mais masquée** partout (getter de `lettreRecommandation_filename` dans le modèle
    `Stage`) et réapparaît au retour en soutenance (`aLettreRecommandation` dit si elle existe). Agents de la direction prévenus
    (`onTypeStageModifie`), journal `STAGE_TYPE_MODIFIE`. Écran : lien « Modifier » sur le type, dans le détail de « Mes stages ».
    Test : `candidat.changerTypeStage.test.js`.
  - **Correction de la direction / du service par le candidat** (2026-12-15, `PUT /candidat/stages/:id/direction`,
    `changerDirectionServiceStage`) : demande initiale, En attente / En traitement **ou Rejetée** (correction avant la re-soumission,
    qui part alors à la nouvelle direction) ; bloquée dès « En cours de programmation » ; statut conservé ;
    le service doit appartenir à la direction (`direction_service`) et respecter les 6 mois par service. Agents de la nouvelle
    direction prévenus (e-mail + in-app), ceux de l'ancienne en in-app (`onDirectionStageModifiee`), journal
    `STAGE_DIRECTION_MODIFIEE`. Écran : lignes Direction / Service + « Modifier » dans le détail de « Mes stages ».
    Test : `candidat.changerDirectionService.test.js`.
  - **Retour « En traitement »** (2026-11-18, **ADMIN seul**, `PUT /stages/:id/annuler-approbation`) : une demande « En cours de
    programmation » sans convention revient « En traitement » (date proposée et maître de stage effacés, candidat notifié, journal
    `STAGE_APPROBATION_ANNULEE`) ; renouvellements exclus (ils ont leur « Annuler l'approbation »). Test : `stage.annulerApprobation.test.js`.
  - **Suppression** (2026-11-11) : l'admin supprime une demande de stage **à tout statut** (bouton « Supprimer » du détail,
    `DELETE /stages/:id`, suppression logique `del = 1`) ; la suite de sa chaîne (renouvellements issus de ce stage et leurs
    lignes `renouvellement_stage`) est supprimée avec elle. Journal d'audit `STAGE_SUPPRIME`. Test : `stage.suppression.test.js`.
  - Notifications au candidat (in-app + push) à chaque étape ; **relance des agents** (`stageRelanceJob`) : demandes
    bloquées depuis 7 jours en traitement (approbateurs) ou en programmation (RH), au plus une fois par semaine,
    e-mail + push.
- **Limites de durée** (validées le 2026-11-27, remplacent « 6 mois continus + 1 mois de repos » ; `utils/limitesStage.util.js`,
  appliquées au dépôt d'une demande et au renouvellement, `chargerStagesAcceptes` dans candidat.service.js) :
  1. **6 mois par service, à vie** (service choisi dans la demande ; un renouvellement reprend celui de son stage d'origine) :
     après 6 mois dans un service, il est fermé définitivement au candidat ; sinon refus avec le reste (« il vous reste 2 mois »).
  2. **6 mois par année civile**, tous services confondus (un stage à cheval compte ses jours dans chaque année).
  3. **Pause** avant toute nouvelle demande, comptée depuis la fin du dernier stage (non renouvelé) : **3 mois** si le candidat a
     atteint 6 mois dans le service de ce stage, sinon **2 mois** — le dépôt est refusé pendant la pause. Pas de pause pour un
     renouvellement.
  Seuls comptent les stages **acceptés** (convention jointe : accepté, en cours, suspendu, expiré, rapport soumis, terminé),
  renouvellements compris, selon leurs dates réelles ; mois arrondis au demi-mois (01/01 → 30/06 = 6 mois).
  **Avis au candidat** (2026-12-04) : `GET /candidat/eligibilite-stage` (`getEligibiliteNouvelleDemande`) dit si une nouvelle
  demande est possible, sinon pourquoi (`STAGE_ACTIF`, `PAUSE`) et à partir de quand, avec les services fermés et les mois
  restants dans l'année. Pendant le repos, avis **flottant** en bas à gauche de tout l'espace candidat
  (`shared/components/eligibilite-stage`, monté dans `candidat-layout`, repliable) et « Nouvelle demande » de « Mes stages »
  affiche la raison au lieu d'ouvrir le formulaire. Test : `candidat.eligibilite.test.js`.
  Tests : `utils/__tests__/limitesStage.test.js`, `candidat.service.test.js`. `getDureeContinueCandidat` (stage.service.js) ne sert
  plus qu'aux écrans de suivi (durée de la chaîne).
- **Autorisation exceptionnelle de nouvelle demande** (2026-12-27, **ADMIN seul**, fiche d'un candidat → « Nouvelle demande de
  stage », `GET/POST/DELETE /admin/candidats/:id/autorisation-demande`, `autorisationDemande.service.js`, table
  `autorisation_demande_stage`) : pour un candidat précis, **30 jours, une seule demande**, lève la pause et le blocage « rapport en
  évaluation » (attestation pas encore délivrée) ; la case « Lever aussi les limites de 6 mois » (`leverLimites`) lève en plus les
  limites par service et par année. Jamais possible avec une demande ou un stage en cours. Un dépôt refusé ne la consomme pas ;
  candidat notifié ; journal `STAGE_DEMANDE_AUTORISEE` / `STAGE_DEMANDE_AUTORISATION_RETIREE`. `derogation` dans
  `GET /candidat/eligibilite-stage`. Test : `autorisationDemande.test.js`. Le même jour, « En cours de programmation » et
  « Suspendu » bloquent aussi une nouvelle demande côté serveur (avant : seulement à l'écran pour le premier).
- **Un stage n'est validé que lorsque sa convention est jointe.** Statut après convention :
  **ACCEPTE** si la date de début n'est pas arrivée, **EN_COURS** si elle l'est (`statutApresConvention`).
  Le job n'active (ACCEPTE → EN_COURS) **que les stages ayant une convention**.
- **Numéro de convention** (2026-11-01, stage et renouvellement, même série) : `AA-MMNNN`, ex. `27-01001` = 1re convention des
  stages commençant en janvier 2027 ; le compteur repart à 001 chaque mois (`compteur_convention`,
  `attribuerNumeroConvention`). Attribué quand la convention est jointe, d'après la date de début du stage ; conservé si la
  convention est remplacée ou si les dates changent ; jamais réutilisé. Les conventions d'avant la migration restent sans numéro.
- Compteurs / statistiques / tableaux de bord : les **demandes** ne comptent que les stages racines
  (`stage_parent_idstage: null`) ; « en cours » compte tous les stagiaires réellement en stage (renouvellements inclus).
- **Rapport de programmation** (« Rapport d'activité » à l'écran et dans le document depuis le 2026-12-14 : titre, pied « PORTAIL-SONABHY », fichier `rapport_activite_stagiaires_…`) (2026-12-13, modèle de la DRH `stage.xlsx`) : `GET /stages/rapport-programmation?annee=&periode=&format=xlsx|pdf`
  (période : `ANNEE`, semestre `S1`-`S2`, trimestre `T1`-`T4` ou mois `M1`-`M12` ; `lirePeriode`)
  (`rapportProgrammation.service.js`), **admin et rôles à lecture globale sur STAGE** (agents RH) ; écrans : menu « Exporter » de Stages
  (admin) et bouton « Rapport » de « Stage (Vue globale) » (`shared/components/rapport-programmation`). Demandes seules (pas les
  renouvellements). Programmé = convention jointe (accepté, en cours, expiré, rapport soumis, terminé), compté au **mois du début** ;
  suspendus et annulés à part ; en attente de programmation = `PROGRAMMATION_EN_COURS`, au mois de la date proposée. Par mois ×
  direction × genre (colonne « Non renseigné » si un genre manque), récapitulatif mensuel, matrice direction × mois, cumul, feuille
  « Liste des stagiaires », **diagrammes** (évolution mensuelle si 2 mois ou plus, programmés par direction et genre, répartition
  par genre ; PNG Chart.js, feuille « Diagrammes » de l'Excel et section du PDF ; une erreur de dessin n'empêche pas le rapport). **PDF par Puppeteer** comme MICA (`impressionPdf.service.js`, Chrome sans JavaScript ni réseau) :
  Chrome est téléchargé par `npm install` (`postinstall`, `allowScripts`) dans `.cache/puppeteer` du projet (`.puppeteerrc.cjs`)
  — le serveur doit joindre Internet au déploiement ; sans Chrome, seul le PDF échoue (message), l'Excel reste disponible.
  Test : `rapportProgrammation.test.js`.
- **Exports « Excel » / « PDF » de la liste des stages** (≠ rapport de programmation ; `exportStages` / `exportStagesPDF`,
  services communs `pdf.service.js` / `excel.service.js`, aussi utilisés par offres, aides, audiences) : statuts en **libellés** et
  couleurs de l'application (`libelleStatut`, `couleurStatut`), mois en ordre chronologique (tri AAAA-MM), cartes sur les **demandes**
  (racines) : à examiner = En attente + En traitement, acceptées = convention jointe ; le PDF suit les filtres statut / type (2026-12-14).
- **Tableau de bord admin** (design Bento, 2026-10-31) : `dashboard.service.js` → `aTraiter` (tous les dossiers qui
  attendent une action ; une demande à examiner = En attente **ou** En traitement, car le passage est automatique après
  1 h), `stagesParDirection`, `stagesBientotTermines`. Taux de validation = acceptées / décidées (acceptée = convention
  jointe, y compris expirée ou terminée ; les demandes en attente ne comptent pas). Nouveau statut de stage → l'ajouter
  à `STATUTS_ACCEPTES` ou à `getRepartitionStages`. `/admin/stages?statut=…` ouvre la liste filtrée.

## Règles métier : offres, aides, audiences (validées le 2026-11-05)

- **Direction obligatoire au dépôt** : le candidat choisit la direction concernée (offres et aides comme les audiences ;
  `direction_iddirection` requis dans `createOffreCandidatSchema` / `createAideCandidatSchema`, `directionChoisie`).
  Le routage par défaut des offres (`settings.routage.agentDefautOffre`) n'est plus utilisé au dépôt.
- **Soit on valide, soit on redirige** : avant de valider (offre / aide : Validée ou En traitement ; audience : Acceptée),
  l'agent voit « Cette demande concerne-t-elle votre direction ? » (`shared/components/direction-concernee`).
  Oui → la validation continue ; Non → il choisit la direction et la demande y est redirigée **sans être validée**.
  La permission VALIDER suffit pour cette redirection (sinon TRANSFERER ; MODIFIER garde aussi la redirection des aides).
- **Redirection seulement avant la décision** : offres et aides En attente / En traitement (En traitement repart
  **En attente** pour la direction cible), audiences En attente. Validée, rejetée, acceptée, annulée : plus de redirection.
  **Aide : retour au statut précédent** (2026-11-17, **ADMIN seul**, `PUT /aides/:id/statut-precedent`) : Validée / Rejetée →
  En traitement → En attente, décision effacée (motif, rendez-vous), journal `AIDE_STATUT_PRECEDENT` ; sert à rouvrir la
  redirection (bouton dans le détail admin, au-dessus de l'affectation). Test : `aide.statutPrecedent.test.js`.
- Un agent ne valide, rejette ou redirige que les demandes de **ses directions** (`assertAgitSurDirection` ; admin et
  lecture globale partout ; agent sans direction : aucune restriction, comme la liste).
- Redirection tracée (`transferePar`, `transfereDate`, aussi sur `offres` depuis `migration_prod_demandes_sans_direction.sql`)
  et notifiée : agents de la direction cible (e-mail + in-app) et candidat (in-app + push) — `onDemandeTransferee`.
- Demandes déposées sans direction avant le 2026-11-05 : offres et aides → **CAB**, audiences → **DG**
  (même migration, statut inchangé, `transferePar = 'Migration demandes sans direction'` pour le retour arrière).

- **Écran commun** (2026-12-28) : `shared/components/demandes-gestion` (liste, fiche latérale, formulaire), utilisé par l'admin et par les agents
  pour les trois modules ; les composants `offres-list`, `agent-offre`, etc. n'en sont que l'enveloppe. Particularités de chaque module dans
  `demandes.modele.ts` (`CONFIGS`). Onglets : à traiter, plus de 30 jours (audiences : date dépassée, à venir, archives), décidées, toutes.
- **Décider** (`/:id/evaluer`, audiences `/:id/statut`) exige VALIDER ou REJETER ; CONSULTER seul ne suffit plus (2026-12-28).
- **Rendez-vous** (offres et aides) : date et heure facultatives à la validation ; perdues avant le 2026-12-28 (absentes du validateur). Une décision
  corrigée efface le motif ou le rendez-vous qui ne correspond plus.
- **Exports** CSV / PDF : seulement les directions de l'agent, tout pour l'admin ; CSV par `utils/csv.util.js` (formules neutralisées).
  Tests : `demandes.traitement.test.js`, `demandes-gestion.spec.ts`.

## Règles métier : suspension / annulation d'un stage (validées le 2026-12-27)

- **Demande du candidat** (« Suspendre » / « Annuler le stage » dans « Mes stages », lettre manuscrite PDF) : suspension d'un stage
  EN_COURS (refusée si un renouvellement existe), annulation d'un stage EN_COURS ou SUSPENDU. **Date de début** (pas dans le passé,
  dans la période du stage) et, pour une suspension, **date de reprise** (après le début) obligatoires. Une seule demande en attente.
- **Seuls les agents RH (rôle à lecture globale + VALIDER ou REJETER sur SUSPENSION_STAGE) et l'admin décident**
  (`peutDeciderModification`, stage.controller.js, 403 sinon) ; les agents des directions **consultent** leurs dossiers (liste filtrée
  par direction) et sont informés. SOUS_ADMIN RH reçoit VALIDER + REJETER (`migration_prod_suspension_circuit_rh.sql`).
- **Dates retenues** : l'agent RH approuve aux dates demandées **ou en propose d'autres** (`dateDebutRetenue`, `dateRepriseRetenue`) ;
  rejet = motif obligatoire.
- **Effet à la date retenue** : tout de suite si elle est arrivée, sinon `traiterDemandesModificationProgrammees` (job horaire
  `stageStatusJob`) passe le stage SUSPENDU / ANNULE (`appliqueeLe`). **Reprise** à la date retenue : EN_COURS et **fin reportée** du
  nombre de jours de suspension (ancienne fin dans `dateFinAvantSuspension`, `repriseLe`). Une annulation pendant la suspension
  empêche la reprise.
- **Suivi des stages** (`getStagesSuivi`, admin et agent) : un stage SUSPENDU y reste, décompte arrêté (`joursRestants` = jours à
  faire à la reprise) et fin reportée (`dateFinPrevue`) ; après la reprise, les jours de suspension (`joursSuspendus`) ne comptent
  pas dans la durée cumulée. Un agent n'y voit que **ses directions** ; tout pour l'admin et les rôles à lecture globale sur SUIVI_STAGE.
- **Limites de 6 mois** (validé le 2026-12-27) : les jours de suspension ne comptent ni par service ni par année
  (`retirerSuspensions`, `chargerStagesAcceptes`) ; la pause part de la fin reportée. Anciennes suspensions sans date de reprise : ignorées.
- Notifications : nouvelle demande → agents RH (e-mail + in-app/push) et direction (in-app) ; décision → candidat (e-mail + in-app/push)
  et direction ; suspension effective et reprise → candidat. Journal `DEMANDE_MODIF_APPROUVEE` / `_REJETEE` avec les dates retenues.
- Tant qu'une suspension approuvée n'a pas repris (ou après une annulation approuvée) : ni nouvelle suspension, ni renouvellement
  (serveur et boutons candidat). Page Stages de l'admin : bouton flottant en bas à droite vers les demandes à traiter.
- Écran **commun** admin / agent : `shared/components/suspensions-gestion` (cartes, onglets À traiter / Programmées / En suspension /
  Reprises-annulés / Rejetées, détail avec frise et décision). Candidat : `decisionModif` (dernière décision) dans « Mes stages ».
  La **nouvelle fin du stage** est affichée dès l'approbation (détail, bandeau et e-mail du candidat : `finStageReportee`).
  Test : `stage.demandeModification.test.js`.

## Règles métier : renouvellement (validées le 2026-10-14)

- Le renouvellement est la **continuité / prolongation** de la demande de stage : nouveau stage (enfant,
  `stage_parent_idstage`) qui commence le lendemain de la fin du stage actuel.
- Ouvert au candidat **deux semaines** avant la fin (`DELAI_RENOUVELLEMENT_JOURS = 14` depuis le 2026-11-26, avant 7 ;
  candidat.service.js + `peutRenouveler` dans candidat/stages/stages.ts). Stage déjà fini : autorisation admin de 7 jours.
  **Rappel au candidat** (`renouvellementRappelJob`, toutes les heures, envois de 8 h à 19 h) : notification in-app + push
  `RAPPEL_RENOUVELLEMENT` dès l'ouverture puis **tous les deux jours** jusqu'au dernier jour, pour un stage EN_COURS
  sans renouvellement demandé et quand un renouvellement d'un mois respecterait les limites de durée ; le dernier rappel (table `notifications`) évite les doublons.
- **Un stage ne se renouvelle qu'une fois ; la suite de la chaîne part du dernier renouvellement** (2026-11-09),
  dans les limites de durée (6 mois par service, 6 mois par année). Candidat : `dejaRenouvele` (un enfant existe) masque le bouton — `renouvellement`
  décrit la demande **dont** le stage est issu (avant : il masquait le bouton sur la carte du renouvellement, donc
  aucun 2ᵉ renouvellement possible). Admin : « Autoriser 7j » dans le détail d'un renouvellement terminé / expiré
  (`stageNouveau.dejaRenouvele`, `stageNouveau.autorisationRenouvellement`) ; masqué sur un stage déjà renouvelé
  (`chaine.dejaRenouvele`) et refusé par `autoriserRenouvellementStage`. Comme le 1er : bouton deux semaines avant la
  fin du renouvellement, lettre seule, convention reprise du stage actuel (= celle du renouvellement précédent).
  Test : `stage.renouvellementSuivant.test.js`.
- **Direction** : reprise de la demande de stage d'origine (remonte la chaîne si besoin).
  **Autre direction = nouvelle demande** (2026-12-15) : la fenêtre de renouvellement affiche la direction et le service du stage
  (renvoyés par `convention-renouvellement`) ; le bouton « Autre direction » ouvre un popup d'information seulement (nouvelle
  demande avec toutes les pièces, règles habituelles : après la fin du stage et la pause de 2 ou 3 mois). Le service ne se choisit pas.
- **Documents** : le candidat ne fournit que sa **lettre**. L'admin et l'agent voient la lettre + la
  **convention de la demande de stage** (`GET /stages/renouvellements/:id/convention-demande`).
- **Convention du renouvellement** (validé le 2026-10-21) : **obligatoire à l'acceptation** et envoyée dans le
  même appel (`PUT /stages/renouvellements/:id/evaluer`, multipart, champ `conventionStage`), comme pour un stage :
  la permission **VALIDER** suffit (agent de la direction ou admin). Le remplacement / l'ajout après coup
  (`PUT /stages/:id/convention`) reste soumis à **CREER**. Stockée sur le nouveau stage (document_stage) ;
  affichée comme pour un stage (ligne « Convention jointe » + Voir / remplacer). Le ✓ de la liste = accepter avec
  la convention ; « Approuver » se fait depuis le détail.
  Les anciennes colonnes `renouvellement_stage.conventionStageEnCours*` sont supprimées
  (`migration_prod_drop_convention_stage_en_cours.sql`, 2026-10-21).
- **Circuit** (validé le 2026-10-21) :
  1. **En attente** à la soumission (`dateEnAttente` = début du délai).
  2. Les agents de la **direction concernée** (RENOUVELLEMENT/APPROUVER) **Approuvent** → **En cours de programmation**,
     ou **Rejettent** (REJETER). L'admin a aussi le bouton Approuver. **Sans action pendant 48 h** (week-end compris),
     approbation **automatique** (`stageStatusJob.approuverRenouvellementsAutomatiquement`, « Système (approbation
     automatique après 48 h) »). Le délai repart à la re-soumission, à la réouverture et à l'annulation de l'approbation.
     Plus d'étape « En traitement » ni de bouton « Traiter ».
  3. Les **agents RH** (rôle lecture globale + RENOUVELLEMENT/VALIDER, ex. Christine) joignent la convention depuis
     « Renouvellement (Vue globale) » → « En programmation » (sous-écrans comme « Stage (Vue globale) ») ; ils
     gardent aussi « Renouvellement DRH » pour leur direction. Convention jointe → Accepté / En cours.
  - **Notifications** : passage en programmation (manuel ou automatique) → e-mail + push aux agents RH
    (`notificationService.onRenouvellementsAProgrammer`) ; candidat notifié à chaque étape.
  - **Rejet** : agents (REJETER, dans leur direction) **tant que la convention n'est pas jointe** ; **admin à tout
    moment** (y compris accepté / en cours) et suppression. Seule la lettre peut être déclarée non conforme.
  - L'admin garde le raccourci : accepter directement avec la convention dès « En attente ».
  - Rouvrir / annuler l'approbation / expirer / supprimer : **ADMIN uniquement**.
- Dates du renouvellement modifiables (accepté / en cours) via `PUT /stages/:idStageNouveau`, comme un stage.
- **Statut « Prolongé »** : stage initial expiré + renouvellement ACCEPTE/EN_COURS/SUSPENDU → affiché « Prolongé »
  (statut **calculé** `statutAffiche` ; en base `statusStage` reste EXPIRE). Il ne repasse « Expiré » qu'à la fin
  du renouvellement. Helper `enrichirAvecChaine` / `getInfosChaines` (stage.service.js).
- **Durée totale** = durée du stage + durées des renouvellements effectués (`chaine.dureeTotaleMois`).
- **Archives** : un stage initial n'y apparaît pas tant qu'un renouvellement de sa chaîne est actif
  (`getRacinesAvecRenouvellementActif`) ; la période affichée couvre toute la chaîne.

## Profil DRH (signataire, compte dédié depuis janvier 2027)

- Signataire des conventions (stage, renouvellement) et des attestations. **Compte dédié** créé par l'**admin** (écran « Profil DRH ») :
  rôle `DRH`, **aucun profil agent**, identité et distinction imprimée dans `profil_drh` (ligne unique id = 1), interface propre
  `/dashboard/drh` (`DrhLayout`, `getDashboardRoute`). Créer un nouveau compte **supprime le précédent** et efface sa signature ;
  le **cachet de la DRH** est conservé. Service `drh.service.js`, routes `/api/drh` et `/api/drh/admin`.
- **Ou un agent existant** (2026-12-28, « Compte existant », `nommerTitulaireExistant`) : il **garde son compte**, son mot de passe, ses rôles et
  son espace agent (menus « Profil DRH » et « Documents à signer »). Remplacé ou retiré, il perd seulement le profil DRH et sa signature : son
  compte n'est **jamais supprimé** (`estCompteAgent` ; seul un compte dédié l'est). Exclus : administrateurs, comptes désactivés ou d'intérim,
  agents sans compte. Tant qu'il est titulaire : ni suppression, ni désactivation (`assertPasDrhTitulaire`), ni intérimaire de lui-même.
- **Étape obligatoire** : tant que le titulaire (ou l'intérimaire en cours) n'a pas déposé sa signature / le cachet, `drhEtapeGuard`
  renvoie vers son profil (`user.drh.etapesRequises`, calcul tolérant : une erreur ne bloque jamais la connexion).
- **Intérim** nommé par le DRH titulaire **ou l'admin**, sur une période (dates incluses), un seul à la fois ; l'intérimaire **garde son
  compte agent** et signe depuis son espace (« Documents à signer ») avec **sa** signature et le **cachet de la DRH**. Pendant la
  période, **seul l'intérimaire signe**, le titulaire consulte.
- Images : photo préparée dans le navigateur (`shared/utils/image-signature.ts`) ; serveur : PNG vérifié, 1 Mo,
  `uploads/signatures-drh/` ; visibles **par leur seul propriétaire** ; remplacer une image demande le mot de passe. Journal d'audit, module `DRH`.
  **Retoucher** (gomme ou zone à effacer, sur l'image déposée ou une nouvelle photo) et **Supprimer** (2026-12-30) : par le propriétaire, avec son mot
  de passe ; l'admin peut supprimer, sans la voir, la signature du titulaire ou le cachet. L'image est alors redemandée ; documents déjà signés inchangés.

## Convention et attestation générées (janvier 2027)

- **Sur main depuis le 2026-12-10** (repris de `feature/convention-automatique` : profil DRH, numérotation, documents générés ;
  l'ancien design que portait la branche n'a **pas** été repris). Migrations : `migration_prod_profil_drh.sql`,
  `migration_prod_numero_convention.sql`, `migration_prod_profil_drh_compte_documents_generes.sql`.
- **Deux intérims distincts** : l'**intérim des agents** (`interim.service.js`, écran admin « Intérims ») donne les droits d'un
  agent à un intérimaire ; l'**intérim du DRH** (`interim_drh`, écran « Profil DRH ») désigne qui **signe** à la place du DRH.

- **Circuit** (`documentGenere.service.js`, table `document_genere`, routes `/api/documents-generes`), convention de stage et de renouvellement :
  1. Dossier approuvé (`PROGRAMMATION_EN_COURS`) → l'**agent RH** complète diplôme, option, téléphone, maître de stage (genre, fonction) et dates.
  2. **SIGNATURE_CANDIDAT** : le candidat lit le projet (écran « Ma convention »), écrit « Lu et approuvé » et signe sur une feuille, joint la photo.
     Une nouvelle photo pour chaque renouvellement.
  3. **VERIFICATION_RH** : photo acceptée, ou refusée avec un motif (le candidat recommence).
  4. **SIGNATURE_DRH** : le signataire en fonction lit et signe, ou renvoie avec un motif (**A_CORRIGER**). Une convention corrigée repart chez le candidat.
  5. **SIGNE** : numéro `AA-MMNNN`, PDF dans `document_stage`, stage Accepté / En cours (`statutApresConvention`), renouvellement Accepté, photo effacée.
- **Attestation**, sur un rapport **VALIDE** : préparée par l'agent RH (numéro) → SIGNATURE_DRH → SIGNE, sans passer par le candidat.
- **Mode manuel conservé en secours** : joindre un PDF à la main ou refuser le dossier le sort du circuit (`annulerCircuit`, statut ANNULE).
- **PDF** (`utils/documentPdf.util.js`) : texte de la maquette écrit dans le code, accordé au genre ; fond tiré des fichiers Word (`templates/fonds/`).
  **Modifier une maquette = modifier ce fichier** et, si l'en-tête change, réexporter le fond. Noms en dur à tenir à jour : le DG. Un PDF sans signature porte « PROJET ».
- Droits (2026-12-27) : **admin et agents RH seulement** — VALIDER (STAGE ou RENOUVELLEMENT selon le dossier) ou ATTESTER / CREER (attestation)
  portés par un rôle **à lecture globale** ; ces permissions sur un rôle ordinaire (approbateur, SP DG) ne donnent accès ni au menu, ni à la page
  (`peutGererConventions`, `conventionsGuard`), ni aux actions du serveur (`chargerDroits`).
  Photo : `uploads/signatures-candidats/`, lisible seulement à travers le projet de convention.

## Règles métier : rapport de stage (validées le 2026-10-20)

- **Un seul rapport pour toute la chaîne** (demande de stage + renouvellements), porté par le stage racine.
- **Point d'entrée unique** : `candidatService.soumettreRapportStage` (route `POST /candidat/stages/:id/rapport` ;
  l'ancienne `POST /stages/rapports` y est redirigée). Bouton « Rapport » côté candidat **uniquement sur la
  demande initiale**, piloté par `rapportInfo` renvoyé par le backend.
- Règle (`getEtatRapportChaine`, candidat.service.js) : rapport possible **seulement après la fin du dernier
  stage de la chaîne** (aucun renouvellement demandé / en traitement / approuvé / accepté / en cours / suspendu,
  dernier stage EXPIRE ou TERMINE). Renouvellements rejetés ou annulés ignorés.
- **Autorisation de l'admin** (ou agent VALIDER de la direction) : `PUT /stages/:id/autoriser-rapport`, 7 jours,
  table `autorisation_rapport_stage` (migration `migration_prod_autorisation_rapport.sql`) — même principe que
  l'autorisation de renouvellement ; le candidat peut alors soumettre à tout moment. Une soumission anticipée
  n'interrompt pas un stage encore en cours : seuls les stages finis passent RAPPORT_SOUMIS.
- **Rapport refusé ou supprimé → nouveau dépôt** (2026-12-04) : un rapport **refusé** (motif obligatoire ; candidat notifié dans l'application, en push et par e-mail `sendRapportRefuseEmail`,
  `RAPPORT_REFUSE`) ou **supprimé par l'admin** (`DELETE /stages/rapports/:id`, **ADMIN seul**, motif **facultatif**, suppression
  logique `del = 1`, attestation jointe retirée avec lui, candidat notifié `RAPPORT_SUPPRIME`, journal `RAPPORT_SUPPRIME`) laisse le
  candidat déposer un nouveau rapport : `getEtatRapportChaine` renvoie `remplacement: true` + le motif, et le nouveau rapport
  **réécrit la même ligne** (`rapport_stage.stage_idstage` est unique, lignes supprimées comprises ; évaluation précédente effacée).
  Le **commentaire** d'évaluation est **facultatif** (validation comme refus). Écrans : bouton « Supprimer » dans le détail admin
  d'un rapport ; candidat : motif affiché et bouton « Nouveau rapport ». Test : `rapport.remplacement.test.js`.
- **Conventions dans la fenêtre du rapport** (2026-12-12, admin et agent) : `getAllRapports` / `getRapportById` renvoient
  `conventions` (toute la chaîne : demande + renouvellements, une par stage, la plus récente, triées par date) ;
  boutons **Voir** et **Imprimer** via `GET /stages/:idstage/convention` (contrôles d'accès habituels : agent STAGE ou
  RENOUVELLEMENT de la direction, ou lecture globale). Test : `rapport.conventions.test.js`.
- **Attestation de stage (2026-10-31)** : PDF signé (**10 Mo max.** depuis le 2026-12-06, avant 1 Mo ; la convention envoyée par la même route `POST /stages/documents` est limitée à 5 Mo — `uploadDocumentStage` + `limiterTailleDocumentStage`, stage.routes.js), **numéro** (unique) et **date d'émission** obligatoires, joint
  seulement sur un rapport **VALIDE** (`POST /stages/documents`). Bouton « Joindre l'attestation » sur chaque ligne de
  l'écran Rapports (admin et agent) : un rapport soumis passe d'abord par la fenêtre de validation, qui demande
  l'attestation. **Une seule attestation par rapport** : remplacer met à jour la même ligne de `document_stage`.
  Droits : admin, ou agent avec STAGE/ATTESTER ou CREER, cloisonné par direction sauf rôle à lecture globale.
  Le rôle SOUS_ADMIN RH a ATTESTER (`migration_prod_permission_attester_rh.sql`) : les agents RH joignent depuis l'écran
  Rapports ou « Stage (Vue globale) » → « Stage Terminé », pour toutes les directions.

---

## Tests

- Backend : `npx jest --runInBand` (SQLite en mémoire via `resetDb`, mocker `../../utils/fileStorage.util`).
- 2 échecs connus et antérieurs : `user.service.test.js` (anciens messages du multi-directions). Ceux de
  `candidat.service.test.js` (date de repos écrite en dur) ont disparu avec les nouvelles limites de durée (2026-11-27).
- Frontend : `npx ng build --configuration development` pour vérifier la compilation.

---

## Objectif de la mission sur le serveur

**Tout améliorer** : analyser la base de production et corriger les données erronées, remodeler ce qui doit
l'être (schéma + code cohérents), et **retirer tout le code mort**. L'utilisateur a demandé de ne rien
supprimer sur le poste de dev : le nettoyage se fait lors de la mission (en suivant la procédure ci-dessus
pour tout ce qui touche la base). Après chaque suppression : `npx ng build` + `npx jest --runInBand`.

### Code mort

**Retiré le 2026-10-21** (chaque élément vérifié par recherche dans le frontend ET le backend) :
- Frontend : `stages-list.ts` (`toggleFiltreEnCours`, `toggleArchives`, `onSearch`, `formatDateTime`,
  `accederConventionRenouvellement` + 3 alias « rétrocompatibilité », entrée `conventionStageEnCours`) ; bloc
  « Convention en cours » du détail d'un stage de renouvellement (admin et agent) ; `agent-stage.ts`
  (`accederConventionRenouvellement`, champ `conventionStageEnCours_filename`) ; `candidat/stages/stages.ts`
  (`closeCalendar`, `niveauxSoutenance`, `niveauxPerfectionnement`, `telechargerConvention`, libellé
  `conventionStageEnCours`) ; `admin-stage.service.ts` (`downloadConventionRenouvellement`, 2 champs).
- Backend : `stage.service.js` (`createRapport`, `getAutorisationActive`) ; `'conventionStageEnCours'` retiré de
  `RENOUVELLEMENT_DOCUMENT_KEYS` (aucune donnée ne l'utilisait ; la partie « lettre » de `remplacerDocumentStage` reste).

- Base (2026-10-21, accord de l'utilisateur) : colonnes `renouvellement_stage.conventionStageEnCours`, `_filename`,
  `_size`, `_path` supprimées (`migration_prod_drop_convention_stage_en_cours.sql`) et retirées du modèle et des
  services. Vérifié avant : 16 lignes, toutes copies identiques de la convention de la demande d'origine (gardée dans
  document_stage), chemins disque tous référencés par document_stage. **Sauvegarder la base avant `npm run migrate`.**

**Reste à faire :**
- Passe complète sur le reste du projet (aides, offres, audiences, agents…), non encore analysés.

### Autres points en attente

- 2 tests backend obsolètes à mettre à jour (voir « Tests »).
- « Mes stages » côté candidat affiche encore le stage du renouvellement comme une carte à part (et le compte
  dans le total) — à décider avec l'utilisateur (regrouper la chaîne sur une seule carte ?).
- Notifications candidat manquantes : renouvellement « en traitement », convention du renouvellement jointe.
- Tests qui appellent des services envoyant des e-mails : toujours `jest.mock('../email.service')` et
  `jest.mock('../notification.service')`, sinon timeouts quand le SMTP est lent.

---

## Historique des modifications (session du 2026-10-14 au 2026-10-17, poste de dev)

### Base de données (locale)
- Migrations passées : `migration_prod_renouvellement_status.sql`, `…_created_date.sql` (manquaient en local),
  + 9 autres en attente. `migration_prod_stage_nom_maitre.sql` rendue idempotente (`ADD COLUMN IF NOT EXISTS`).
- Nouvelle migration : `migration_prod_renouvellement_en_traitement.sql` (statut `EN_COURS_DE_TRAITEMENT`).
  **À appliquer en production** (`npm run migrate`) avec les deux migrations renouvellement ci-dessus si absentes.
- Base locale entièrement nettoyée (configuration conservée : rôles, permissions, directions, services,
  paramètres, historique des migrations) ; comptes de test `admin` / `candidat`. Sauvegarde : `backups/`.

### Backend
- **Renouvellement** (stage.service.js, stage.controller.js, candidat.service.js, routes, validators) :
  - Liste filtrée par direction pour les agents + compteurs scopés + `peutAgir` ; stats `total, enAttente,
    enTraitement, approuve, accepte, enCours, expire, termine, rejete`.
  - Direction reprise de la demande d'origine (remontée de la chaîne) ; documents du stage d'origine copiés
    avec leur `*_path` (avant : perdus).
  - Lettre stockée sur disque (création et re-soumission) ; re-soumission = lettre seule.
  - `conventionNonConforme` ignoré à l'évaluation ; restriction « re-soumis = admin seul » supprimée.
  - Circuit : `PUT /renouvellements/:id/traiter` (admin) ; admin accepte dès EN_ATTENTE (`agentContext.isAdmin`),
    agent seulement après approbation ; accès global par permission pour les rôles lecture globale.
  - `GET /renouvellements/:id/convention-demande` (convention du stage actuel).
  - Synchronisation du statut du renouvellement avec son stage, y compris retour à ACCEPTE / EN_COURS
    après modification des dates.
  - Fenêtre de renouvellement 14 → 7 jours (`DELAI_RENOUVELLEMENT_JOURS`).
  - Route morte `POST /stages/renouvellements` (`createRenouvellement`) supprimée.
- **Stage** : `statutApresConvention` (convention jointe → ACCEPTE si date future, EN_COURS sinon), appliqué
  à `createDocumentStage` et à l'acceptation d'un renouvellement ; job : activation seulement avec convention.
- **Chaîne** : `getInfosChaines`, `enrichirAvecChaine` (statut « PROLONGE », durée totale) sur la liste des stages,
  le détail et les archives ; `getRacinesAvecRenouvellementActif` pour les archives.
- **Compteurs** : `getStagesStats`, `admin-dashboard.service.js`, `dashboard.service.js` limités aux demandes
  (`stage_parent_idstage: null`), sauf « en cours ».
- Tests ajoutés : `stage.resoumission.test.js` (circuit, convention, direction, archives, prolongé, durée),
  `candidat.service.renouvellement.test.js` (7 jours, direction, lettre sur disque), `stageStatusJob.test.js`
  (activation avec convention).

### Frontend
- **Admin Renouvellements** : liste remodelée comme Stages (3 cartes Total / En attente / Approuvés cliquables,
  recherche via la barre du haut, filtres en entonnoir, tableau 5 colonnes, badges convention) ; modal détail au
  design du stage (candidat, infos, dates modifiables, « Convention jointe » + Voir / remplacer, lettre +
  convention de la demande, Imprimer / ZIP) ; boutons Traiter / Accepter / Refuser / Annuler l'approbation /
  Joindre la convention / Rouvrir / Expirer / Supprimer ; modal d'acceptation / refus refait (récapitulatif,
  dates optionnelles, convention avec aperçu) ; erreurs affichées dans le modal ; `dateEmission` envoyée.
- **Agent Renouvellement** : traitement par permission et par direction, modal au design du stage
  (Approuver / Accepter / Refuser / convention), libellés et compteurs alignés, `dateEmission` envoyée.
- **Candidat** : modal de renouvellement aux couleurs SONABHY (plus de violet, boutons compacts, aperçu de la
  lettre et de la convention) ; aperçu des fichiers dans le récapitulatif de la demande de stage ;
  « Mes renouvellements » : lettre seule à la re-soumission, téléchargements via HttpClient (JWT),
  statut « En traitement ».
- **Admin Stages** : filtres en entonnoir, menu « Exporter ▾ » (Excel, PDF, Rapports), onglets
  Toutes / En cours / Archives, statut « Prolongé » + durée totale (liste et détail).
- **Admin Archives** : même présentation que Stages ; filtre de type corrigé (SOUTENANCE / PERFECTIONNEMENT
  au lieu de valeurs inexistantes) ; filtre direction ; période et durée de toute la chaîne.

### 2026-10-17
- **Agent Renouvellement** aligné sur l'admin : modal d'acceptation / refus au design SONABHY (récapitulatif,
  convention avec aperçu, message si pas la permission CREER) ; dates modifiables (permission MODIFIER, dans sa
  direction) ; ligne « Convention jointe » + Voir / remplacer (CREER) ; remplacement via `PUT /stages/:id/convention`.
- **Candidat « Mes stages »** : statut « Prolongé » et durée totale (liste + détail) — `getMesDemandesStage`
  appelle `enrichirAvecChaine` (exporté par stage.service.js).
- **Sécurité** (IDOR téléchargement des documents de stage) : corrigée — `buildDocumentStageAccess`
  (stage.controller.js) + `assertCanReadDocumentStage` (stage.service.js) : le candidat ne lit que ses propres
  documents, l'agent est cloisonné par direction (sauf rôle système / lecture globale), l'admin a un accès global.
  Tests : `stage.documentStage.access.test.js` (13 tests).
- `stage.resoumission.test.js` : e-mails et notifications simulés.
- `CLAUDE.md` est **versionné** dans `pares-backend/` (arrive sur le serveur avec `git pull`) ;
  `pares-frontend/CLAUDE.md` l'importe (`@../pares-backend/CLAUDE.md`). Aucun mot de passe dans ce fichier.
- **2026-10-20 — Rapport de stage** : point d'entrée unique et autorisation de l'admin (voir « Règles métier :
  rapport ») ; bloc « Autorisation de rapport » dans le détail d'un stage (admin et agent) ; bouton candidat
  piloté par `rapportInfo` avec message « Votre stage est prolongé jusqu'au … ».
  **Sécurité** : `PUT /stages/:id` (dates) et `PUT /stages/:id/convention` cloisonnés par direction pour les
  agents (`assertAgentOwnsDirection`) ; l'accès global MODIFIER ne permet pas de changer la direction.
  Écran agent « Stages » : statut « Prolongé ». Tests : `candidat.service.rapport.test.js` (14 tests).
- **Candidat « Mes renouvellements »** refondu sur le modèle de « Mes stages » : hero sombre (icône, titre,
  statistiques Total / En cours / Terminés), onglets Tous / En cours / Rejetés, cartes identiques aux stages
  (bandeau de rejet, pastille de statut, dates), sidebar « Comment ça marche ? », modal de détail au design
  SONABHY (infos, documents, progression) à la place de l'accordéon, modal de re-soumission en rouge SONABHY.

### 2026-10-21 — Travail sur la copie de la base de production
- La base locale `pares_db` est désormais une **copie de la production** (dump du 2026-10-20). Toute correction
  de la base = migration `migrations/migration_prod_*.sql`, appliquée ensuite sur le serveur par `npm run migrate`.
- La production n'avait pas `migration_prod_autorisation_rapport.sql` ni `…_renouvellement_en_traitement.sql` :
  le serveur tournait sur du code antérieur au 2026-10-17.
- **Renouvellements invisibles** (ex. NEBIE WEBIBE GERTRUDE) : `demanderRenouvellement` créait le stage enfant puis
  `renouvellement_stage` sans transaction → stages orphelins (468, 571) invisibles et candidat bloqué
  (« une demande existe déjà »). Corrigé : transaction + suppression de la lettre en cas d'échec (test ajouté).
  Données : `migration_prod_renouvellements_orphelins.sql` (direction reprise du parent, documents du parent pour
  les orphelins, ligne de renouvellement EN_ATTENTE sans lettre, `createdBy = 'Migration renouvellements orphelins'`).
  **À appliquer en production** avec les deux migrations ci-dessus.
- Constaté, non corrigé (à décider) : direction 8 sans agent (renouvellement n°10 visible de l'admin seul) ;
  statut du renouvellement ≠ statut de son stage enfant (n°2 à 7, 10) ; `renouvellement_stage.createdDate` NULL.
- **Convention jointe à l'acceptation d'un renouvellement jamais enregistrée** : en production
  `document_stage.document` était NOT NULL alors que le code écrit NULL (fichier sur disque) → tout INSERT de
  document (`POST /stages/documents` : conventions de renouvellement, attestations) échouait ; le renouvellement
  restait « Accepté » sans convention. Migration `migration_prod_document_stage_document_nullable.sql`
  (**à appliquer en production**). Écrans admin et agent : la convention est envoyée **avant** l'acceptation
  (si l'envoi échoue, rien n'est accepté ; erreur dans le modal) ; `conventionDejaJointe` évite un double envoi.
- Tests sur la copie de prod : couper e-mails et push (adresses réelles des candidats).
- **ZONGO (renouvellement n°1)** : stage accepté avec convention (01/07 → 31/08) mais revenu EN_ATTENTE après
  refus « Doublon » + réouverture. Migration `migration_prod_stages_convention_en_attente.sql` : tout stage avec
  convention encore « avant décision » prend le statut de ses dates (ACCEPTE / EN_COURS / EXPIRE) et son
  renouvellement le même statut final (pas d'e-mail « expiré » du job). **À appliquer en production.**
- **Approuver un renouvellement** : bouton « Approuver » ajouté au détail admin (EN_ATTENTE / En traitement →
  PROGRAMMATION_EN_COURS) ; l'agent peut aussi approuver un dossier « En traitement ». Le ✓ de la liste = accepter
  avec la convention. `approuverRenouvellement` lisait une colonne inexistante (`dureeStageMois`, depuis le
  2026-10-12) : **toute approbation de renouvellement échouait** — corrigé (`dureeStage`), test ajouté.
- **Acceptation d'un renouvellement en un seul appel** : la convention part avec l'acceptation (VALIDER suffit ;
  aucun rôle de production n'a STAGE/CREER, les agents acceptaient donc sans convention). Transaction : convention,
  renouvellement et stage écrits ensemble, fichier supprimé en cas d'échec. Convention de SERE (stage 156) vérifiée :
  c'est celle de la demande de stage (01/04 → 30/06), aucune convention de renouvellement n'a été jointe.
- **Nouveau circuit de la demande de stage** (voir « Règles métier : stage ») : passage automatique « En traitement »,
  bouton « Traiter » retiré (écran Stages admin), approbation depuis « En traitement », refus bloqué après convention,
  libellé « En cours de programmation », message « Votre stage commence dans X jours », notifications push au
  candidat (traitement, approbation, acceptation, refus, début, fin + rappel du rapport, rapport validé, attestation,
  renouvellement), relance hebdomadaire des agents (`stageRelanceJob`). NAMOANO (renouvellement n°8) remis
  « En attente » (`migration_prod_namoano_renouvellement_en_attente.sql`).
- **Déploiement — ordre impératif** : `git pull` → `npm run migrate` → redémarrage. La migration
  `migration_prod_stages_en_traitement_initial.sql` passe les ~338 demandes déjà en attente « En traitement » **sans
  notification** ; si le serveur redémarre avant, le job notifie tous ces candidats d'un coup. Au premier jour, la
  relance partira vers les agents RH pour les demandes « En cours de programmation » de plus de 7 jours (71 sur la copie).
- **Incident (poste de dev)** : le `nodemon` local, branché sur la copie de prod, a rechargé le nouveau job pendant son
  écriture → 338 demandes passées « En traitement » dans `pares_db` local, notifications push probablement reçues par
  98 candidats et 2 agents, relance de 3 agents (e-mail incertain). Arrêter tout serveur local avant de modifier un job.
- **Rangement des fichiers de stage** : nouveaux dossiers `conventions/stages/`, `conventions/renouvellements/`,
  `attestations/`, `renouvellements/` (aussi pour les lettres remplacées) ; migration `.js`
  `migration_prod_ranger_fichiers_stage.js` (copie → chemins en base en transaction → suppression des anciens fichiers
  non référencés) ; sur la copie : 34 conventions + 1 lettre rangées, 0 chemin cassé. **Sauvegarder la base ET
  `uploads/` avant `npm run migrate`.** Les 46 conventions stockées en BLOB (sans fichier) ne sont pas concernées.
- **Doublons d'envois échoués** supprimés (`migration_prod_supprimer_doublons_echoues.js`) : fichier non référencé ET
  identique (SHA-256) à un fichier rattaché — 1 convention (TAPSOBA, stage 128) et 3 rapports (SERE, stage 156) sur la
  copie ; un fichier non référencé unique est conservé et signalé. Sauvegarder `uploads/` avant `npm run migrate`.
- **Date de création des renouvellements** : `renouvellement_stage.createdDate` était NULL partout (colonne sans
  valeur par défaut, retirée du modèle le 2026-10-12). Migration `migration_prod_renouvellement_created_date_remplie.sql`
  (remplie avec `dateRenouvellement`, puis NOT NULL DEFAULT CURRENT_TIMESTAMP) ; colonne remise dans le modèle.
  Auteur : `createdBy` vide pour 16 demandes → « Candidat » (`migration_prod_renouvellement_created_by_rempli.sql`).
- **Interface par profil** (frontend) : l'espace agent n'avait que `authGuard` → un admin qui saisissait
  `/dashboard/agent/…` voyait l'interface agent avec les données admin. `espaceGuard` sur les 3 espaces (test
  `espace-guard.spec.ts`) ; `roleGuard` supprimé (remplacé). Profils vérifiés en base : aucun compte mixte
  candidat/agent ; 4 admins ont aussi un profil agent (Admin, ZAPPOLINAIRE, SJOEL, therbert).
- **Direction 8 = DTL** (Transport et Logistique) : **aucun agent rattaché** → ses dossiers (40 demandes en traitement,
  1 en programmation, renouvellement n°10) ne sont visibles que de l'admin et des rôles à lecture globale. À régler
  par l'administration (rattacher un agent à la DTL), pas par le code.
- **Circuit du renouvellement** (voir « Règles métier : renouvellement ») : approbation automatique après 48 h,
  « Traiter » supprimé (route, service, écran), rejet admin à tout moment, vue globale RH en sous-écrans, notification
  des agents RH. Migration `migration_prod_renouvellement_approbation_auto.sql` (colonne `dateEnAttente` ; demandes
  existantes : délai de 48 h à partir du déploiement — sur la copie : 14 demandes, 0 approbation au 1er passage).
