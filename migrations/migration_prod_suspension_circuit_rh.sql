-- =====================================================================
-- Suspension / annulation d'un stage : nouveau circuit (2026-12-27)
--
--  - le candidat indique la date de début ET, pour une suspension, la date de reprise ;
--  - seuls les agents RH (rôle à lecture globale) et l'admin décident ; ils peuvent retenir
--    d'autres dates que celles demandées ;
--  - l'effet s'applique à la date retenue (job horaire) : SUSPENDU / ANNULE ;
--  - à la reprise, le stage repasse EN_COURS et sa date de fin est reportée de la durée de
--    la suspension (ancienne date de fin gardée dans dateFinAvantSuspension).
--
-- Idempotente : ADD COLUMN IF NOT EXISTS, INSERT … WHERE NOT EXISTS.
--
-- Vérification avant / après :
--   SHOW COLUMNS FROM demande_modification_stage;
--   SELECT r.accronyme, p.action FROM permissions p JOIN role r ON r.idrole = p.role_idrole
--    WHERE p.module = 'SUSPENSION_STAGE' AND p.del = 0 ORDER BY r.accronyme, p.action;
--
-- Retour arrière :
--   ALTER TABLE demande_modification_stage DROP COLUMN dateReprise, DROP COLUMN dateDebutRetenue,
--     DROP COLUMN dateRepriseRetenue, DROP COLUMN appliqueeLe, DROP COLUMN repriseLe,
--     DROP COLUMN dateFinAvantSuspension;
--   UPDATE permissions p JOIN role r ON r.idrole = p.role_idrole SET p.del = 1
--    WHERE r.accronyme = 'SOUS_ADMIN RH' AND p.module = 'SUSPENSION_STAGE' AND p.action IN ('VALIDER', 'REJETER');
--   (vérifier avant qu'elles n'existaient pas : sur la copie du 2026-10-20, SOUS_ADMIN RH n'avait que CONSULTER)
-- =====================================================================

START TRANSACTION;

ALTER TABLE demande_modification_stage
  ADD COLUMN IF NOT EXISTS dateReprise DATE NULL AFTER dateDebut,
  ADD COLUMN IF NOT EXISTS dateDebutRetenue DATE NULL AFTER dateReprise,
  ADD COLUMN IF NOT EXISTS dateRepriseRetenue DATE NULL AFTER dateDebutRetenue,
  ADD COLUMN IF NOT EXISTS appliqueeLe DATETIME NULL AFTER processedBy,
  ADD COLUMN IF NOT EXISTS repriseLe DATETIME NULL AFTER appliqueeLe,
  ADD COLUMN IF NOT EXISTS dateFinAvantSuspension DATE NULL AFTER repriseLe;

-- Demandes déjà approuvées avant ce circuit : effet déjà appliqué (statut changé à l'approbation)
UPDATE demande_modification_stage
   SET dateDebutRetenue = COALESCE(dateDebutRetenue, dateDebut),
       appliqueeLe = COALESCE(appliqueeLe, processedDate)
 WHERE status = 'APPROUVEE' AND appliqueeLe IS NULL;

-- Agents RH (SOUS_ADMIN RH, lecture globale, consultent déjà les suspensions) : VALIDER et REJETER.
-- Les agents concernés doivent se reconnecter (ou F5) pour que la permission s'applique.
INSERT INTO permissions (role_idrole, module, action, del)
SELECT p.role_idrole, 'SUSPENSION_STAGE', a.action, 0
  FROM permissions p
  JOIN role r ON r.idrole = p.role_idrole AND r.del = 0 AND r.lectureGlobale = 1 AND r.accronyme = 'SOUS_ADMIN RH'
  JOIN (SELECT 'VALIDER' AS action UNION ALL SELECT 'REJETER') a
 WHERE p.module = 'SUSPENSION_STAGE' AND p.action = 'CONSULTER' AND p.del = 0
   AND NOT EXISTS (
     SELECT 1 FROM permissions x
      WHERE x.role_idrole = p.role_idrole AND x.module = 'SUSPENSION_STAGE' AND x.action = a.action AND x.del = 0
   );

COMMIT;
