// Taille des documents de stage envoyés par POST /stages/documents (2026-12-06) :
// attestation jusqu'à 10 Mo, convention jusqu'à 5 Mo.
const express = require('express');
const routes = require('../stage.routes');
const { errorHandler } = require('../../middlewares/error.middleware');

const MO = 1024 * 1024;
let serveur, url;

beforeAll(async () => {
  const app = express();
  app.post('/documents', routes.uploadDocumentStage.single('document'), routes.limiterTailleDocumentStage,
    (req, res) => res.json({ success: true, taille: req.file.size }));
  app.use(errorHandler);
  await new Promise(resolve => { serveur = app.listen(0, resolve); });
  url = `http://127.0.0.1:${serveur.address().port}/documents`;
});
afterAll(() => new Promise(resolve => serveur.close(resolve)));

const envoyer = async (typeDocument, tailleMo) => {
  const form = new FormData();
  form.append('typeDocument', typeDocument);
  form.append('document', new Blob([Buffer.alloc(Math.round(tailleMo * MO), 0x20)], { type: 'application/pdf' }), 'doc.pdf');
  const res = await fetch(url, { method: 'POST', body: form });
  return { statut: res.status, corps: await res.json() };
};

test('attestation de 9 Mo acceptée', async () => {
  expect((await envoyer('ATTESTATION', 9)).statut).toBe(200);
});

test('attestation de plus de 10 Mo refusée', async () => {
  const { statut, corps } = await envoyer('ATTESTATION', 10.5);
  expect(statut).toBe(400);
  expect(corps.message).toContain('trop volumineux');
});

test('convention : 5 Mo au plus', async () => {
  expect((await envoyer('CONVENTION', 4.5)).statut).toBe(200);
  const { statut, corps } = await envoyer('CONVENTION', 6);
  expect(statut).toBe(400);
  expect(corps.message).toContain('5 Mo pour une convention');
});
