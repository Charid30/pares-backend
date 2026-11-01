// Numéro de convention AA-MMNNN : année et mois du début de stage, ordre dans le mois,
// conservé au remplacement, jamais réutilisé.
jest.mock('../email.service');
jest.mock('../notification.service');
jest.mock('../../utils/fileStorage.util', () => ({
  saveFile: jest.fn((buffer, name, subfolder) => `uploads/${subfolder}/fake-path.pdf`),
  readFile: jest.fn(() => Buffer.from('pdf')),
  deleteFile: jest.fn(),
}));

const { resetDb } = require('../../__tests__/helpers/testDb');
const { creerCandidat } = require('../../__tests__/helpers/fixtures');
const { Direction, Stage, DocumentStage } = require('../../models');
const stageService = require('../stage.service');
const { attribuerNumeroConvention } = require('../numeroConvention.service');

const fauxPdf = { buffer: Buffer.from('pdf'), originalname: 'convention.pdf', size: 3 };

const creerStage = async (overrides = {}) => {
  const direction = await Direction.create({ nom: 'D1', accronyme: 'D1' });
  const candidat = await creerCandidat();
  return Stage.create({
    candidats_idcandidats: candidat.idcandidats,
    typeStage: 'SOUTENANCE',
    domaineStage: 'Développement web',
    dureeStage: 2,
    dateDebutSouhaitee: '2027-01-15',
    direction_iddirection: direction.iddirection,
    statusStage: 'PROGRAMMATION_EN_COURS',
    ...overrides,
  });
};

const joindre = (stage) => stageService.createDocumentStage(null, {
  stage_idstage: stage.idstage, typeDocument: 'CONVENTION', dateEmission: '2026-12-20',
}, fauxPdf, { isSystemRole: true, isAdmin: true });

beforeEach(async () => {
  await resetDb();
});

describe('attribuerNumeroConvention', () => {
  test('année et mois du début de stage, puis ordre dans le mois', async () => {
    expect(await attribuerNumeroConvention('2027-01-15')).toBe('27-01001');
    expect(await attribuerNumeroConvention('2027-01-31')).toBe('27-01002');
  });

  test('le compteur repart à 001 chaque mois et chaque année', async () => {
    await attribuerNumeroConvention('2027-01-15');
    expect(await attribuerNumeroConvention('2027-02-01')).toBe('27-02001');
    expect(await attribuerNumeroConvention('2028-01-01')).toBe('28-01001');
    expect(await attribuerNumeroConvention('2027-01-20')).toBe('27-01002');
  });

  test('la 100e convention du mois', async () => {
    for (let i = 0; i < 99; i += 1) await attribuerNumeroConvention('2027-01-15');
    expect(await attribuerNumeroConvention('2027-01-15')).toBe('27-01100');
  });
});

describe('convention jointe à un stage', () => {
  test('prend le mois de la date de début, pas celui du dépôt', async () => {
    const stage = await creerStage({ dateDebutEffective: '2027-03-01' });
    const doc = await joindre(stage);
    expect(doc.numeroConvention).toBe('27-03001');
  });

  test('sans date effective : la date proposée, sinon la date souhaitée', async () => {
    const propose = await creerStage({ dateDebutProposee: '2027-04-01' });
    const souhaite = await creerStage();
    expect((await joindre(propose)).numeroConvention).toBe('27-04001');
    expect((await joindre(souhaite)).numeroConvention).toBe('27-01001');
  });

  test('remplacer la convention garde son numéro', async () => {
    const stage = await creerStage({ dateDebutEffective: '2027-03-01' });
    await joindre(stage);
    const remplacee = await stageService.remplacerConventionStage(stage.idstage, null, fauxPdf);
    expect(remplacee.numeroConvention).toBe('27-03001');
  });

  test('une ancienne convention remplacée reste sans numéro', async () => {
    const stage = await creerStage({ dateDebutEffective: '2027-03-01' });
    await DocumentStage.create({
      stage_idstage: stage.idstage, typeDocument: 'CONVENTION', document_filename: 'ancienne.pdf',
      document_path: 'uploads/conventions/ancienne.pdf', dateEmission: '2026-01-01',
    });
    const remplacee = await stageService.remplacerConventionStage(stage.idstage, null, fauxPdf);
    expect(remplacee.numeroConvention).toBeNull();
  });

  test('un numéro supprimé n\'est pas réutilisé', async () => {
    const stage = await creerStage({ dateDebutEffective: '2027-03-01' });
    const doc = await joindre(stage);
    await doc.destroy();
    expect((await joindre(stage)).numeroConvention).toBe('27-03002');
  });
});
