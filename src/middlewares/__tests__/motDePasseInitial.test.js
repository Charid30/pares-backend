// Mot de passe donné par l'administrateur (2026-12-13) : à changer à la première connexion.
// Tant que ce n'est pas fait, le serveur refuse tout sauf le profil, le changement de mot de passe et la déconnexion.
jest.mock('../../services/email.service');
jest.mock('../../services/notification.service');

const { resetDb } = require('../../__tests__/helpers/testDb');
const { generateToken } = require('../../utils/jwt.util');
const { authenticate } = require('../auth.middleware');
const { Direction, Role, User } = require('../../models');
const settingsService = require('../../services/settings.service');
const userService = require('../../services/user.service');

// Appelé en « fire-and-forget » avec .catch() : l'auto-mock doit renvoyer une promesse
require('../../services/notification.service').initAgentNotificationPrefs.mockResolvedValue();

const mockRes = () => ({ status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() });
const appeler = async (idusers, url) => {
  const token = generateToken({ id: idusers, username: 'agent', role: 'AGENT' });
  const req = { headers: { authorization: `Bearer ${token}` }, originalUrl: url };
  const res = mockRes();
  const next = jest.fn();
  await authenticate(req, res, next);
  return { res, next };
};

let role;
let direction;
beforeEach(async () => {
  await resetDb();
  role = await Role.create({ accronyme: 'AGENT', description: 'Agent' });
  direction = await Direction.create({ nom: 'Ressources humaines', accronyme: 'DRH' });
});

test("un agent créé par l'admin doit changer son mot de passe ; un compte existant non", async () => {
  const agent = await userService.createAgent({
    nom: 'KABORE', prenom: 'Awa', matricule: 'M001', email: 'awa@example.com',
    username: 'awa.kabore', password: 'Provisoire2026', role_idrole: role.idrole, direction_ids: [direction.iddirection],
  }, 'admin');
  const user = await User.findOne({ where: { username: 'awa.kabore' } });
  expect(agent).toBeTruthy();
  expect(user.doitChangerMotDePasse).toBe(true);

  const ancien = await User.create({ username: 'ancien', password: 'motdepasse123', role_idrole: role.idrole });
  expect(ancien.doitChangerMotDePasse).toBe(false);
});

test('tant que le mot de passe n\'est pas changé, seules 3 routes restent ouvertes', async () => {
  const user = await User.create({
    username: 'nouveau', password: 'Provisoire2026', role_idrole: role.idrole, doitChangerMotDePasse: true,
  });

  const bloque = await appeler(user.idusers, '/api/stages?page=1');
  expect(bloque.next).not.toHaveBeenCalled();
  expect(bloque.res.status).toHaveBeenCalledWith(403);
  expect(bloque.res.json.mock.calls[0][0].code).toBe('MOT_DE_PASSE_A_CHANGER');

  for (const url of ['/api/auth/profile', '/api/auth/logout', '/api/admin/settings/change-password']) {
    expect((await appeler(user.idusers, url)).next).toHaveBeenCalled();
  }
});

test("changer son mot de passe lève l'obligation ; l'ancien mot de passe est refusé comme nouveau", async () => {
  const user = await User.create({
    username: 'nouveau', password: 'Provisoire2026', role_idrole: role.idrole, doitChangerMotDePasse: true,
  });
  await expect(settingsService.changePassword(user.idusers, 'Provisoire2026', 'Provisoire2026'))
    .rejects.toThrow('différent');
  await settingsService.changePassword(user.idusers, 'Provisoire2026', 'MonSecret2027');
  await user.reload();
  expect(user.doitChangerMotDePasse).toBe(false);
  expect((await appeler(user.idusers, '/api/stages')).next).toHaveBeenCalled();
});

test("l'admin qui fixe le mot de passe d'un agent l'oblige à le changer", async () => {
  await userService.createAgent({
    nom: 'OUEDRAOGO', prenom: 'Ali', matricule: 'M002', email: 'ali@example.com',
    username: 'ali.o', password: 'Provisoire2026', role_idrole: role.idrole, direction_ids: [direction.iddirection],
  }, 'admin');
  const user = await User.findOne({ where: { username: 'ali.o' } });
  await user.update({ doitChangerMotDePasse: false });
  const { Agent } = require('../../models');
  const agent = await Agent.findOne({ where: { matricule: 'M002' } });
  await userService.changeAgentPassword(agent.idagents, 'Nouveau2027');
  await user.reload();
  expect(user.doitChangerMotDePasse).toBe(true);
});
