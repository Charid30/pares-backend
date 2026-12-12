// Fenêtre du rapport : conventions de toute la chaîne (demande de stage + renouvellements) — 2026-12-12.
jest.mock('../email.service');
jest.mock('../notification.service');

const { resetDb } = require('../../__tests__/helpers/testDb');
const { creerCandidat } = require('../../__tests__/helpers/fixtures');
const { Direction, Stage, RapportStage, DocumentStage } = require('../../models');
const stageService = require('../stage.service');

let direction;
const creerStage = (candidat, extra = {}) => Stage.create({
  candidats_idcandidats: candidat.idcandidats, typeStage: 'SOUTENANCE', domaineStage: 'Informatique', dureeStage: 2,
  dateDebutSouhaitee: '2026-01-01', direction_iddirection: direction.iddirection, statusStage: 'RAPPORT_SOUMIS', ...extra,
});
const joindreConvention = (stage, nom, numero) => DocumentStage.create({
  stage_idstage: stage.idstage, typeDocument: 'CONVENTION', document_filename: nom,
  document_path: `uploads/conventions/${nom}`, numeroConvention: numero, dateEmission: '2026-01-01', del: 0,
});
const creerRapport = (stage) => RapportStage.create({
  stage_idstage: stage.idstage, titreRapport: 'Mon rapport', natureRapport: 'MEMOIRE',
  rapportPdf_filename: 'rapport.pdf', rapportPdf_path: 'uploads/rapports/r.pdf', statusRapport: 'SOUMIS',
});

beforeEach(async () => {
  await resetDb();
  direction = await Direction.create({ nom: 'D1', accronyme: 'D1' });
});

test('le rapport liste la convention de la demande et celles des renouvellements, dans l\'ordre', async () => {
  const candidat = await creerCandidat();
  const racine = await creerStage(candidat, { dateDebutEffective: '2026-01-01', dateFinEffective: '2026-02-28' });
  const renouv1 = await creerStage(candidat, { stage_parent_idstage: racine.idstage, estRenouvellement: 1, dateDebutEffective: '2026-03-01', dateFinEffective: '2026-03-31' });
  const renouv2 = await creerStage(candidat, { stage_parent_idstage: renouv1.idstage, estRenouvellement: 1, dateDebutEffective: '2026-04-01', dateFinEffective: '2026-04-30' });
  await joindreConvention(renouv2, 'conv-r2.pdf', '26-04001');
  await joindreConvention(racine, 'conv.pdf', '26-01001');
  await joindreConvention(renouv1, 'conv-r1.pdf', '26-03001');
  const rapport = await creerRapport(racine);

  const [r] = await stageService.getAllRapports();
  expect(r.idrapport).toBe(rapport.idrapport);
  expect(r.conventions.map(c => c.filename)).toEqual(['conv.pdf', 'conv-r1.pdf', 'conv-r2.pdf']);
  expect(r.conventions.map(c => c.renouvellement)).toEqual([false, true, true]);
  expect(r.conventions[0]).toMatchObject({ idstage: racine.idstage, numeroConvention: '26-01001' });
});

test('convention remplacée : seule la plus récente est proposée', async () => {
  const candidat = await creerCandidat();
  const racine = await creerStage(candidat, { dateDebutEffective: '2026-01-01' });
  await joindreConvention(racine, 'ancienne.pdf', null);
  await joindreConvention(racine, 'nouvelle.pdf', '26-01002');
  await creerRapport(racine);

  const [r] = await stageService.getAllRapports();
  expect(r.conventions).toHaveLength(1);
  expect(r.conventions[0].filename).toBe('nouvelle.pdf');
});

test('les conventions d\'un autre candidat ne sont jamais mélangées ; sans convention, liste vide', async () => {
  const c1 = await creerCandidat();
  const c2 = await creerCandidat();
  const s1 = await creerStage(c1);
  const s2 = await creerStage(c2);
  await joindreConvention(s2, 'autre.pdf', null);
  await creerRapport(s1);

  const rapports = await stageService.getAllRapports();
  expect(rapports).toHaveLength(1);
  expect(rapports[0].conventions).toEqual([]);
});

test('le détail d\'un rapport (getRapportById) porte aussi les conventions', async () => {
  const candidat = await creerCandidat();
  const racine = await creerStage(candidat);
  await joindreConvention(racine, 'conv.pdf', '26-01001');
  const rapport = await creerRapport(racine);

  const r = await stageService.getRapportById(rapport.idrapport, { candidatId: candidat.idcandidats });
  expect(r.conventions.map(c => c.filename)).toEqual(['conv.pdf']);
});
