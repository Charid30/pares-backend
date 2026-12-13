// Demandes approuvées : date d'approbation enregistrée, liste classée de la plus récemment approuvée
// à la plus ancienne, date proposée par l'approbateur limitée au 1er du mois (2026-12-13).
jest.mock('../email.service');
jest.mock('../notification.service');
jest.mock('../inapp.service', () => ({ push: jest.fn(() => Promise.resolve()) }));
jest.mock('../../utils/fileStorage.util', () => ({
  saveFile: jest.fn(() => 'uploads/test/fake.pdf'),
  readFile: jest.fn(() => Buffer.from('pdf')),
  deleteFile: jest.fn(),
}));

const { resetDb } = require('../../__tests__/helpers/testDb');
const { creerCandidat } = require('../../__tests__/helpers/fixtures');
const { Direction, Stage } = require('../../models');
const stageService = require('../stage.service');
const { approuverStageSchema } = require('../../validators/stage.validator');

let direction;
let candidat;
const creer = (statusStage, extra = {}) => Stage.create({
  candidats_idcandidats: candidat.idcandidats, typeStage: 'SOUTENANCE', domaineStage: 'Informatique',
  dureeStage: 2, dateDebutSouhaitee: '2026-12-01', direction_iddirection: direction.iddirection, statusStage, ...extra,
});

beforeEach(async () => {
  await resetDb();
  direction = await Direction.create({ nom: 'D1', accronyme: 'D1' });
  candidat = await creerCandidat();
});

test("l'approbation enregistre sa date ; le retour « En traitement » l'efface", async () => {
  const stage = await creer('EN_COURS_DE_TRAITEMENT');
  const avant = Date.now();
  const r = await stageService.approuverStage(stage.idstage, 'admin', null, '2027-02-01', 'KABORE Paul');
  expect(new Date(r.dateApprobation).getTime()).toBeGreaterThanOrEqual(avant - 1000);
  const annule = await stageService.annulerApprobationStage(stage.idstage);
  expect(annule.dateApprobation).toBeNull();
});

test('liste « En cours de programmation » : la plus récemment approuvée en premier, pas la date souhaitée', async () => {
  const ancienne = await creer('PROGRAMMATION_EN_COURS', { dateDebutSouhaitee: '2027-06-01', dateApprobation: new Date('2026-11-01T10:00:00Z') });
  const recente = await creer('PROGRAMMATION_EN_COURS', { dateDebutSouhaitee: '2027-01-01', dateApprobation: new Date('2026-12-10T10:00:00Z') });
  const milieu = await creer('PROGRAMMATION_EN_COURS', { dateDebutSouhaitee: '2027-03-01', dateApprobation: new Date('2026-11-20T10:00:00Z') });
  const { items } = await stageService.getAllStages({ statusStage: 'PROGRAMMATION_EN_COURS', limit: 10 });
  expect(items.map((s) => s.idstage)).toEqual([recente.idstage, milieu.idstage, ancienne.idstage]);
});

test("date proposée par l'approbateur : le 1er du mois seulement", () => {
  const base = { nomMaitreStage: 'KABORE Paul' };
  expect(approuverStageSchema.validate({ ...base, dateDebutProposee: '2027-02-01' }).error).toBeUndefined();
  expect(approuverStageSchema.validate({ ...base, dateDebutProposee: '' }).error).toBeUndefined();
  const refus = approuverStageSchema.validate({ ...base, dateDebutProposee: '2027-02-15' }).error;
  expect(refus?.message).toBe('La date proposée doit être le 1er du mois');
});
