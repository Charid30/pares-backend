// Un agent ayant les droits AGENTS gère les agents, mais jamais un administrateur (compte ou rôle)
jest.mock('../../services/notification.service');

const { resetDb } = require('../../__tests__/helpers/testDb');
const { Role, User, Agent, UserAgent, UserRole } = require('../../models');
const { protegerAdministrateurs } = require('../user.controller');
const userService = require('../../services/user.service');

let admin, simple;
const creerAgent = async (nom, roleId, extra = {}) => {
  const agent = await Agent.create({ nom, prenom: 'Test', matricule: `M-${nom}`, email: `${nom}@exemple.bf`, createdBy: 'test', ...extra });
  const user = await User.create({ username: nom, password: 'Motdepasse1', role_idrole: roleId });
  await UserAgent.create({ users_idusers: user.idusers, agents_idagents: agent.idagents });
  return { agent, user };
};
const passer = async ({ roles = ['GESTION'], id, body }) => {
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
  const next = jest.fn();
  await protegerAdministrateurs({ user: { role: roles[0], roles }, params: id ? { id: String(id) } : {}, body }, res, next);
  if (next.mock.calls.length) { expect(next).toHaveBeenCalledWith(); return 'passe'; }
  return res.status.mock.calls[0][0];
};

beforeEach(async () => {
  await resetDb();
  admin = await Role.create({ accronyme: 'ADMIN', description: 'Admin' });
  simple = await Role.create({ accronyme: 'GESTION', description: 'Gestion' });
});

test('agent : compte ordinaire géré, compte administrateur refusé (rôle principal ou additionnel)', async () => {
  const ordinaire = await creerAgent('ordinaire', simple.idrole);
  const chef = await creerAgent('chef', admin.idrole);
  const mixte = await creerAgent('mixte', simple.idrole);
  await UserRole.create({ users_idusers: mixte.user.idusers, role_idrole: admin.idrole });

  expect(await passer({ id: ordinaire.agent.idagents })).toBe('passe');
  expect(await passer({ id: chef.agent.idagents })).toBe(403);
  expect(await passer({ id: mixte.agent.idagents })).toBe(403);
  expect(await passer({ roles: ['ADMIN'], id: chef.agent.idagents })).toBe('passe');
});

test('agent : ne peut pas attribuer le rôle ADMIN (création ou modification)', async () => {
  const ordinaire = await creerAgent('ordinaire', simple.idrole);
  expect(await passer({ body: { roleIds: [simple.idrole] } })).toBe('passe');
  expect(await passer({ body: { roleIds: [simple.idrole, admin.idrole] } })).toBe(403);
  expect(await passer({ body: { role_idrole: admin.idrole } })).toBe(403);
  expect(await passer({ id: ordinaire.agent.idagents, body: { roleIds: [String(admin.idrole)] } })).toBe(403);
  expect(await passer({ roles: ['ADMIN'], body: { roleIds: [admin.idrole] } })).toBe('passe');
});

test('statistiques : actifs et désactivés', async () => {
  await creerAgent('un', simple.idrole);
  await creerAgent('deux', simple.idrole, { actif: false });
  expect(await userService.getUserStats()).toMatchObject({ totalAgents: 2, agentsActifs: 1, agentsDesactives: 1 });
});
