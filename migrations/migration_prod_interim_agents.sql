-- =============================================================================
-- Migration : intérim des agents — 2026-12-08
--
-- Pendant l'absence d'un agent (titulaire), un intérimaire reçoit ses rôles et ses directions :
--   - COMPTE_DEDIE   : compte agent créé pour l'intérim (agents.compteInterim = 1), actif seulement pendant
--                      ses périodes d'intérim, désactivé ensuite (visible par l'admin, réactivable par une
--                      nouvelle période) ;
--   - AGENT_EXISTANT : un agent garde ses propres droits et reçoit en plus ceux du titulaire pendant la période.
-- Les droits ajoutés à un agent existant sont notés dans interim_droit_ajoute, pour ne retirer à la fin
-- que ce qui a été ajouté (synchronisation : interim.service.js, job toutes les 15 min et à la connexion).
-- Aucune donnée existante modifiée (agents.compteInterim = 0 pour tous les agents actuels).
--
-- Idempotent (CREATE TABLE IF NOT EXISTS, ADD COLUMN IF NOT EXISTS).
-- Vérification : SELECT * FROM interim_agent ORDER BY idinterim DESC;
--               SELECT COUNT(*) FROM agents WHERE compteInterim = 1;   -- 0 juste après la migration
-- Retour arrière (avant toute création d'intérim) :
--   DROP TABLE interim_droit_ajoute; DROP TABLE interim_agent; ALTER TABLE agents DROP COLUMN compteInterim;
--   Après des intérims : arrêter d'abord les intérims en cours depuis l'écran admin (les droits ajoutés
--   sont retirés), puis les commandes ci-dessus ; les comptes dédiés restent des agents désactivés.
-- =============================================================================

ALTER TABLE `agents`
  ADD COLUMN IF NOT EXISTS `compteInterim` TINYINT(1) NOT NULL DEFAULT 0
  COMMENT 'Compte créé pour un intérim : actif seulement pendant ses périodes d''intérim';

CREATE TABLE IF NOT EXISTS `interim_agent` (
  `idinterim`              INT          NOT NULL AUTO_INCREMENT,
  `titulaire_idagents`     INT          NOT NULL COMMENT 'Agent absent dont les droits sont repris',
  `interimaire_idagents`   INT          NOT NULL COMMENT 'Agent (ou compte dédié) qui assure l''intérim',
  `type`                   VARCHAR(20)  NOT NULL COMMENT 'COMPTE_DEDIE | AGENT_EXISTANT',
  `dateDebut`              DATE         NOT NULL COMMENT 'Premier jour (inclus)',
  `dateFin`                DATE         NOT NULL COMMENT 'Dernier jour (inclus)',
  `motif`                  VARCHAR(255) NULL,
  `arrete`                 TINYINT(1)   NOT NULL DEFAULT 0 COMMENT 'Arrêté avant son terme par l''admin',
  `arretePar`              VARCHAR(255) NULL,
  `arreteDate`             DATETIME     NULL,
  `debutNotifie`           TINYINT(1)   NOT NULL DEFAULT 0 COMMENT 'Intérimaire prévenu du début',
  `finNotifiee`            TINYINT(1)   NOT NULL DEFAULT 0 COMMENT 'Intérimaire prévenu de la fin',
  `createdBy`              VARCHAR(255) NULL,
  `createdDate`            DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `lastModifiedBy`         VARCHAR(255) NULL,
  `lastModifiedDate`       DATETIME     NULL,
  PRIMARY KEY (`idinterim`),
  KEY `idx_interim_titulaire` (`titulaire_idagents`),
  KEY `idx_interim_interimaire` (`interimaire_idagents`),
  KEY `idx_interim_periode` (`dateDebut`, `dateFin`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='Intérims des agents (droits du titulaire pendant son absence)';

CREATE TABLE IF NOT EXISTS `interim_droit_ajoute` (
  `id`              INT         NOT NULL AUTO_INCREMENT,
  `agent_idagents`  INT         NOT NULL COMMENT 'Agent existant qui a reçu le droit',
  `nature`          VARCHAR(10) NOT NULL COMMENT 'ROLE (users_roles) | DIRECTION (agents_directions)',
  `valeur`          INT         NOT NULL COMMENT 'idrole ou iddirection ajouté',
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_interim_droit` (`agent_idagents`, `nature`, `valeur`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='Droits ajoutés par un intérim à un agent existant (retirés à la fin)';
