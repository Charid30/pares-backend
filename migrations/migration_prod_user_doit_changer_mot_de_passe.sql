-- Mot de passe à changer à la première connexion (2026-12-13)
-- Un compte créé par l'administrateur (agent, compte d'intérim, compte DRH) ou dont l'admin a fixé le
-- mot de passe reçoit doitChangerMotDePasse = 1 : l'utilisateur doit choisir son propre mot de passe
-- avant toute autre action (auth.middleware). Les comptes existants ne sont pas concernés (0).
--
-- Vérification après : SHOW COLUMNS FROM users LIKE 'doitChangerMotDePasse';
--                      SELECT COUNT(*) FROM users WHERE doitChangerMotDePasse = 1;  -- 0 juste après la migration
-- Retour arrière    : ALTER TABLE users DROP COLUMN doitChangerMotDePasse;  (après retour au code précédent)

ALTER TABLE `users`
  ADD COLUMN IF NOT EXISTS `doitChangerMotDePasse` TINYINT(1) NOT NULL DEFAULT 0
  COMMENT 'Mot de passe donne par l admin : a changer a la prochaine connexion';

SELECT 'Migration doitChangerMotDePasse terminee' AS resultat;
