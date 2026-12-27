-- =============================================================================
-- Migration : autorisation exceptionnelle de nouvelle demande de stage
-- L'admin autorise UN candidat à déposer une nouvelle demande malgré la pause obligatoire
-- ou un rapport encore en évaluation (attestation pas encore délivrée), et, s'il le choisit,
-- malgré les limites de durée (6 mois par service, 6 mois par année). Idempotent.
-- Vérification : SHOW CREATE TABLE autorisation_demande_stage;
-- Retour arrière : la table n'est lue que par cette fonction ; la laisser vide suffit à la désactiver.
-- =============================================================================

CREATE TABLE IF NOT EXISTS `autorisation_demande_stage` (
  `id`               INT          NOT NULL AUTO_INCREMENT,
  `candidat_id`      INT          NOT NULL,
  `leverLimites`     TINYINT      NOT NULL DEFAULT 0 COMMENT '1 = limites de 6 mois levées aussi',
  `motif`            VARCHAR(500) NULL,
  `autoriseParNom`   VARCHAR(150) NULL     COMMENT 'Administrateur ayant accordé l''autorisation',
  `expiresAt`        DATETIME     NOT NULL,
  `usedAt`           DATETIME     NULL DEFAULT NULL,
  `stage_idstage`    INT          NULL DEFAULT NULL COMMENT 'Demande déposée grâce à l''autorisation',
  `del`              TINYINT      NOT NULL DEFAULT 0,
  `createdDate`      DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `lastmodifiedDate` DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_autorisation_demande_candidat` (`candidat_id`),
  KEY `idx_autorisation_demande_stage` (`stage_idstage`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
