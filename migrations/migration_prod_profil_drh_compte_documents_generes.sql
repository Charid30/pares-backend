-- =============================================================================
-- Migration : compte DRH dédié (passe APRÈS migration_prod_profil_drh.sql, qui crée profil_drh — ordre alphabétique) et circuit des documents générés — janvier 2027
--
-- Rôle DRH : compte créé par l'admin, sans profil agent ; l'intérimaire garde son compte agent.
-- profil_drh : le titulaire devient un compte (user_idusers) avec son identité. La colonne agent_idagents
--   reste en base, inutilisée, pour le retour arrière.
-- document_genere : une ligne par convention ou attestation dans le circuit
--   préparation RH → signature du candidat (convention) → vérification RH → signature du DRH.
--   Fichiers : uploads/signatures-candidats/ (jamais servi au public).
--
-- Vérification : SELECT * FROM role WHERE accronyme = 'DRH'; SHOW COLUMNS FROM profil_drh; SELECT COUNT(*) FROM document_genere;
-- Retour arrière : DROP TABLE document_genere; ALTER TABLE profil_drh DROP COLUMN user_idusers, DROP COLUMN nom,
--   DROP COLUMN prenom, DROP COLUMN email, DROP COLUMN titre; DELETE FROM role WHERE accronyme = 'DRH';
-- =============================================================================

START TRANSACTION;

INSERT INTO `role` (`accronyme`, `description`, `lectureGlobale`)
SELECT 'DRH', 'Directeur des Ressources Humaines (signataire)', 0
WHERE NOT EXISTS (SELECT 1 FROM `role` WHERE `accronyme` = 'DRH');

COMMIT;

ALTER TABLE `profil_drh`
  ADD COLUMN IF NOT EXISTS `user_idusers` INT          NULL COMMENT 'Compte du DRH titulaire (NULL = aucun titulaire)' AFTER `agent_idagents`,
  ADD COLUMN IF NOT EXISTS `nom`          VARCHAR(255) NULL AFTER `user_idusers`,
  ADD COLUMN IF NOT EXISTS `prenom`       VARCHAR(255) NULL AFTER `nom`,
  ADD COLUMN IF NOT EXISTS `email`        VARCHAR(255) NULL AFTER `prenom`,
  ADD COLUMN IF NOT EXISTS `titre`        VARCHAR(255) NULL COMMENT 'Distinction imprimée sous le nom, ex. Chevalier de l''Ordre des Palmes Académiques' AFTER `email`;

CREATE TABLE IF NOT EXISTS `document_genere` (
  `id`                INT          NOT NULL AUTO_INCREMENT,
  `stage_idstage`     INT          NOT NULL,
  `rapport_idrapport` INT          NULL     COMMENT 'Attestation : rapport validé',
  `typeDocument`      ENUM('CONVENTION','ATTESTATION') NOT NULL,
  `statut`            ENUM('SIGNATURE_CANDIDAT','VERIFICATION_RH','SIGNATURE_DRH','A_CORRIGER','SIGNE','ANNULE') NOT NULL,
  `diplome`           VARCHAR(255) NULL,
  `optionDiplome`     VARCHAR(255) NULL,
  `telephone`         VARCHAR(50)  NULL,
  `maitreStage`       VARCHAR(150) NULL,
  `genreMaitre`       ENUM('HOMME','FEMME') NULL,
  `fonctionMaitre`    VARCHAR(255) NULL,
  `numeroAttestation` VARCHAR(100) NULL,
  `dateDebut`         DATE         NOT NULL,
  `dateFin`           DATE         NOT NULL,
  `dureeMois`         INT          NULL,
  `signatureCandidat_path` VARCHAR(500) NULL COMMENT 'Photo préparée : PNG à fond transparent',
  `signatureCandidatLe`    DATETIME NULL,
  `motifRetour`       TEXT         NULL     COMMENT 'Motif de la photo refusée ou du renvoi par le DRH',
  `preparePar`        VARCHAR(255) NULL,
  `verifiePar`        VARCHAR(255) NULL,
  `signePar`          VARCHAR(255) NULL,
  `signeLe`           DATETIME     NULL,
  `document_iddocument` INT        NULL     COMMENT 'Document final dans document_stage',
  `createdDate`       DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `lastmodifiedDate`  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_document_genere_stage` (`stage_idstage`),
  KEY `idx_document_genere_statut` (`statut`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='Conventions et attestations dans le circuit de signature';
