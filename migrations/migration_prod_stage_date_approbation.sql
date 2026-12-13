-- =====================================================================================
-- Date d'approbation des demandes de stage (2026-12-13)
-- Demande des agents RH : la liste « En cours de programmation » est classée de la
-- demande la plus récemment approuvée à la plus ancienne (et non plus par date de dépôt).
-- Nouvelle colonne stage.dateApprobation, écrite à chaque approbation, effacée quand l'admin
-- ramène la demande « En traitement ».
--
-- Remplissage des demandes existantes : date de la DERNIÈRE approbation inscrite au journal
-- d'audit (action STAGE_APPROUVE) ; à défaut, pour une demande encore en programmation, la date
-- de sa dernière modification. Sur la copie de prod : 79 demandes en programmation, toutes
-- retrouvées dans le journal.
--
-- Vérification avant / après :
--   SELECT COUNT(*), SUM(dateApprobation IS NULL) FROM stage
--   WHERE statusStage = 'PROGRAMMATION_EN_COURS' AND del = 0;     -- après : 0 sans date
-- Retour arrière : ALTER TABLE stage DROP COLUMN dateApprobation;  (et retirer le champ du modèle)
-- Idempotente : ADD COLUMN IF NOT EXISTS, mises à jour limitées aux lignes sans date.
-- =====================================================================================

ALTER TABLE stage ADD COLUMN IF NOT EXISTS dateApprobation DATETIME NULL AFTER dateDebutProposee;

START TRANSACTION;

UPDATE stage s
JOIN (
  SELECT entity_id, MAX(createdAt) AS derniere
  FROM audit_log
  WHERE action = 'STAGE_APPROUVE' AND entity_id IS NOT NULL
  GROUP BY entity_id
) a ON a.entity_id = s.idstage
SET s.dateApprobation = a.derniere
WHERE s.dateApprobation IS NULL;

UPDATE stage
SET dateApprobation = COALESCE(lastmodifiedDate, createdDate)
WHERE dateApprobation IS NULL
  AND statusStage = 'PROGRAMMATION_EN_COURS';

COMMIT;
