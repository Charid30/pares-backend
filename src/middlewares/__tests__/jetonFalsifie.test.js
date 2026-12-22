// Jetons falsifiés (2026-12-22) : le portail n'accepte que les jetons signés en HS256 avec sa propre clé.
jest.mock('../../services/email.service');
jest.mock('../../services/notification.service');

const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { resetDb } = require('../../__tests__/helpers/testDb');
const { generateToken, verifyToken } = require('../../utils/jwt.util');
const { authenticate } = require('../auth.middleware');
const { Role, User } = require('../../models');

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const mockRes = () => ({ status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() });
const appeler = async (token) => {
  const req = { headers: { authorization: `Bearer ${token}` }, originalUrl: '/api/admin/users' };
  const res = mockRes();
  const next = jest.fn();
  await authenticate(req, res, next);
  return { req, res, next };
};

let user;
beforeEach(async () => {
  await resetDb();
  const role = await Role.create({ accronyme: 'CANDIDAT', description: 'Candidat' });
  user = await User.create({ username: 'candidat', password: 'motdepasse123', role_idrole: role.idrole });
});

const contenuAdmin = () => ({ id: user.idusers, username: 'candidat', role: 'ADMIN', roles: ['ADMIN'] });

test('un jeton authentique est accepté', async () => {
  const { next, req } = await appeler(generateToken({ id: user.idusers, username: 'candidat', role: 'CANDIDAT' }));
  expect(next).toHaveBeenCalled();
  expect(req.user.role).toBe('CANDIDAT');
});

test('jeton « alg: none » (sans signature) refusé', async () => {
  const token = `${b64({ alg: 'none', typ: 'JWT' })}.${b64(contenuAdmin())}.`;
  expect(verifyToken(token)).toBeNull();
  const { res, next } = await appeler(token);
  expect(next).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(401);
});

test('jeton signé avec une autre clé refusé', async () => {
  const token = jwt.sign(contenuAdmin(), 'une-autre-cle', { algorithm: 'HS256', expiresIn: '1h' });
  const { res, next } = await appeler(token);
  expect(next).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(401);
});

test('jeton authentique dont le contenu a été modifié (rôle ADMIN) refusé', async () => {
  const [entete, , signature] = generateToken({ id: user.idusers, username: 'candidat', role: 'CANDIDAT' }).split('.');
  const token = `${entete}.${b64({ ...contenuAdmin(), exp: Math.floor(Date.now() / 1000) + 3600 })}.${signature}`;
  const { res, next } = await appeler(token);
  expect(next).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(401);
});

test('jeton signé avec la bonne clé mais un autre algorithme (HS512) refusé', () => {
  const token = jwt.sign(contenuAdmin(), process.env.JWT_SECRET, { algorithm: 'HS512', expiresIn: '1h' });
  expect(verifyToken(token)).toBeNull();
});

test('confusion RS256 / HS256 refusée', () => {
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const token = jwt.sign(contenuAdmin(), privateKey, { algorithm: 'RS256', expiresIn: '1h' });
  expect(verifyToken(token)).toBeNull();
});

test('jeton expiré refusé', async () => {
  const token = jwt.sign({ id: user.idusers, role: 'CANDIDAT', exp: Math.floor(Date.now() / 1000) - 60 }, process.env.JWT_SECRET);
  const { res, next } = await appeler(token);
  expect(next).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(401);
});

test('jeton authentique d\'un compte supprimé refusé', async () => {
  const token = generateToken({ id: user.idusers, username: 'candidat', role: 'CANDIDAT' });
  await user.update({ del: true });
  const { res, next } = await appeler(token);
  expect(next).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(401);
});
