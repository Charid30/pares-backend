-- =============================================================================
-- Migration : profil DRH (signataire des conventions et attestations de stage) — 2026-10-23
--
-- profil_drh : UNE seule ligne (id = 1) — le profil est unique : le nommer sur un autre agent le retire
--   du précédent. Signature = personnelle (effacée au changement de titulaire) ; cachet = celui de la DRH
--   (conservé au changement de titulaire, utilisé aussi par l'intérimaire).
-- interim_drh : intérims nommés par le DRH ou l'admin, sur une période précise ; pendant la période,
--   seul l'intérimaire signe (avec sa propre signature et le cachet de la DRH).
-- Fichiers : uploads/signatures-drh/ (jamais servi au public). Aucune donnée existante modifiée.
--
-- Idempotent (CREATE TABLE IF NOT EXISTS, INSERT IGNORE).
-- Vérification : SELECT * FROM profil_drh; SELECT * FROM interim_drh;
-- Retour arrière : DROP TABLE interim_drh; DROP TABLE profil_drh; (aucune autre table n'en dépend)
-- =============================================================================

CREATE TABLE IF NOT EXISTS `profil_drh` (
  `id`                  INT          NOT NULL,
  `agent_idagents`      INT          NULL     COMMENT 'DRH titulaire (NULL = profil non attribué)',
  `nommePar`            VARCHAR(255) NULL,
  `nommeLe`             DATETIME     NULL,
  `signature_path`      VARCHAR(500) NULL     COMMENT 'Signature du titulaire (PNG, fond transparent)',
  `signatureDeposeeLe`  DATETIME     NULL,
  `cachet_path`         VARCHAR(500) NULL     COMMENT 'Cachet de la DRH (PNG, fond transparent)',
  `cachetDeposeLe`      DATETIME     NULL,
  `createdDate`         DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `lastmodifiedDate`    DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_profil_drh_agent` (`agent_idagents`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='Profil DRH unique (signataire)';

INSERT IGNORE INTO `profil_drh` (`id`) VALUES (1);

CREATE TABLE IF NOT EXISTS `interim_drh` (
  `id`                  INT          NOT NULL AUTO_INCREMENT,
  `agent_idagents`      INT          NOT NULL COMMENT 'Agent intérimaire',
  `dateDebut`           DATE         NOT NULL,
  `dateFin`             DATE         NOT NULL,
  `signature_path`      VARCHAR(500) NULL     COMMENT 'Signature de l''intérimaire (PNG)',
  `signatureDeposeeLe`  DATETIME     NULL,
  `nommePar`            VARCHAR(255) NULL,
  `arreteLe`            DATETIME     NULL     COMMENT 'Intérim arrêté avant son terme',
  `arretePar`           VARCHAR(255) NULL,
  `createdDate`         DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `lastmodifiedDate`    DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_interim_drh_agent` (`agent_idagents`),
  KEY `idx_interim_drh_periode` (`dateDebut`, `dateFin`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='Intérims du profil DRH';
