// Changement de mot de passe par l'utilisateur connecté (agent, admin…) :
// une réussite est inscrite au journal d'audit, sans aucun mot de passe ; un échec n'y est pas.
jest.mock('../../services/settings.service');
jest.mock('../../services/audit.service');
jest.mock('../../services/email.service');

const settingsService = require('../../services/settings.service');
const auditService = require('../../services/audit.service');
const { changePassword } = require('../settings.controller');

const fauxRes = () => {
  const res = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  return res;
};

const requete = (body) => ({
  body,
  ip: '10.0.0.5',
  user: { id: 42, agentId: 7, username: 'agent.test' },
});

beforeEach(() => jest.clearAllMocks());

test('réussite : journal MOT_DE_PASSE_CHANGE sans mot de passe', async () => {
  settingsService.changePassword.mockResolvedValue(true);
  const res = fauxRes();
  const next = jest.fn();

  await changePassword(requete({ currentPassword: 'Ancien#2026', newPassword: 'Nouveau#2026', confirmPassword: 'Nouveau#2026' }), res, next);

  expect(next).not.toHaveBeenCalled();
  expect(settingsService.changePassword).toHaveBeenCalledWith(42, 'Ancien#2026', 'Nouveau#2026');
  expect(auditService.log).toHaveBeenCalledTimes(1);
  const entree = auditService.log.mock.calls[0][0];
  expect(entree).toMatchObject({ agentId: 7, agentNom: 'agent.test', action: 'MOT_DE_PASSE_CHANGE', module: 'AUTH', ip: '10.0.0.5' });
  expect(JSON.stringify(entree)).not.toMatch(/Ancien#2026|Nouveau#2026/);
});

test('mot de passe actuel incorrect : 400 et rien au journal', async () => {
  settingsService.changePassword.mockRejectedValue(new Error('Mot de passe actuel incorrect'));
  const res = fauxRes();

  await changePassword(requete({ currentPassword: 'faux', newPassword: 'Nouveau#2026', confirmPassword: 'Nouveau#2026' }), res, jest.fn());

  expect(res.status).toHaveBeenCalledWith(400);
  expect(auditService.log).not.toHaveBeenCalled();
});
