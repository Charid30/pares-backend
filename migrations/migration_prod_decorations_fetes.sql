-- =============================================================================
-- Migration : décorations de fêtes du portail (2026-12-28)
--
-- decoration_fete : une ligne par fête (Noël, fin d'année, Tabaski), réglée par l'admin dans
--   le menu « Décorations » : activée ou non, du … au …, où elle s'affiche, message de l'accueil.
--   Les trois fêtes sont créées DÉSACTIVÉES : rien ne change à l'écran tant que l'admin n'en active pas une.
-- Aucune donnée existante modifiée.
--
-- Idempotent (CREATE TABLE IF NOT EXISTS, INSERT IGNORE : un réglage déjà fait n'est jamais écrasé).
-- Vérification : SELECT code, active, dateDebut, dateFin, portee FROM decoration_fete;
-- Retour arrière : DROP TABLE decoration_fete; (aucune autre table n'en dépend)
-- =============================================================================

CREATE TABLE IF NOT EXISTS `decoration_fete` (
  `code`       VARCHAR(20)  NOT NULL COMMENT 'NOEL | FIN_ANNEE | TABASKI',
  `active`     TINYINT(1)   NOT NULL DEFAULT 0,
  `dateDebut`  DATE         NULL     COMMENT 'Premier jour d''affichage (inclus)',
  `dateFin`    DATE         NULL     COMMENT 'Dernier jour d''affichage (inclus)',
  `portee`     VARCHAR(20)  NOT NULL DEFAULT 'PARTOUT' COMMENT 'PARTOUT | ACCUEIL (accueil et connexion seulement)',
  `message`    VARCHAR(80)  NULL     COMMENT 'Vœux affichés en haut de la page d''accueil',
  `updatedBy`  VARCHAR(255) NULL,
  `updatedDate` DATETIME    NULL,
  PRIMARY KEY (`code`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='Décorations de fêtes programmées par l''admin';

INSERT IGNORE INTO `decoration_fete` (`code`, `active`, `dateDebut`, `dateFin`, `portee`, `message`) VALUES
  ('NOEL',      0, '2027-12-15', '2027-12-26', 'PARTOUT', 'Joyeux Noël'),
  ('FIN_ANNEE', 0, '2026-12-28', '2027-01-05', 'PARTOUT', 'Bonne et heureuse année'),
  ('TABASKI',   0, NULL,         NULL,         'PARTOUT', 'Bonne fête de Tabaski');
