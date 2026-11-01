-- =============================================================================
-- Migration : numéro de convention (stage et renouvellement) — 2026-11-01
--
-- Format AA-MMNNN (ex. 27-01001) : année et mois du début de stage + ordre dans le mois.
-- compteur_convention : une ligne par mois (periode = 'AA-MM') ; un numéro attribué n'est jamais réutilisé,
--   même si la convention est supprimée.
-- document_stage.numeroConvention : attribué quand la convention est jointe, conservé si elle est remplacée.
-- Les conventions existantes ne sont pas numérotées (NULL).
--
-- Idempotent (IF NOT EXISTS). Aucune donnée existante modifiée.
-- Vérification : SHOW COLUMNS FROM document_stage LIKE 'numeroConvention'; SELECT * FROM compteur_convention;
--   SELECT COUNT(*) FROM document_stage WHERE numeroConvention IS NOT NULL;  -- 0 juste après la migration
-- Retour arrière : ALTER TABLE document_stage DROP INDEX uq_document_stage_numero_convention,
--   DROP COLUMN numeroConvention; DROP TABLE compteur_convention;
-- =============================================================================

CREATE TABLE IF NOT EXISTS `compteur_convention` (
  `periode` CHAR(5) NOT NULL COMMENT 'AA-MM du début de stage',
  `dernier` INT     NOT NULL DEFAULT 0 COMMENT 'Dernier ordre attribué dans le mois',
  PRIMARY KEY (`periode`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='Compteur mensuel des numéros de convention';

ALTER TABLE `document_stage`
  ADD COLUMN IF NOT EXISTS `numeroConvention` VARCHAR(20) NULL DEFAULT NULL COMMENT 'AA-MMNNN' AFTER `numeroAttestation`;

ALTER TABLE `document_stage`
  ADD UNIQUE INDEX IF NOT EXISTS `uq_document_stage_numero_convention` (`numeroConvention`);
