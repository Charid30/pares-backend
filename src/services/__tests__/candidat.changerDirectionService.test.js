// Le candidat corrige la direction et / ou le service de sa demande de stage, avant l'approbation (2026-12-15).
jest.mock('../../utils/fileStorage.util', () => ({ saveFile: jest.fn(), deleteFile: jest.fn() }));
jest.mock('../email.service');
jest.mock('../notification.service');

const { resetDb } = require('../../__tests__/helpers/testDb');
const { creerCandidat } = require('../../__tests__/helpers/fixtures');
const { Direction, Service, DirectionService, Stage } = require('../../models');
const notifService = require('../notification.service');
const candidatService = require('../candidat.service');

let candidat, d1, d2, s1, s2, s3;

const creerDemande = (overrides = {}) => Stage.create({
  candidats_idcandidats: candidat.idcandidats, typeStage: 'PERFECTIONNEMENT', niveau: 'LICENCE',
  domaineStage: 'Informatique', dureeStage: 3, dateDebutSouhaitee: '2027-02-01',
  direction_iddirection: d1.iddirection, service_idservice: s1.idservice, statusStage: 'EN_ATTENTE', ...overrides,
});

const changer = (stage, direction, service) => candidatService.changerDirectionServiceStage(
  candidat.idcandidats, stage.idstage, { direction_iddirection: direction.iddirection, service_idservice: service.idservice }
);

beforeEach(async () => {
  await resetDb();
  jest.clearAllMocks();
  notifService.onDirectionStageModifiee = jest.fn(() => Promise.resolve());
  candidat = await creerCandidat();
  d1 = await Direction.create({ nom: 'Direction 1', accronyme: 'D1' });
  d2 = await Direction.create({ nom: 'Direction 2', accronyme: 'D2' });
  s1 = await Service.create({ accronyme: 'S1', description: 'Service 1' });
  s2 = await Service.create({ accronyme: 'S2', description: 'Service 2' });
  s3 = await Service.create({ accronyme: 'S3', description: 'Service 3' });
  await DirectionService.bulkCreate([
    { direction_iddirection: d1.iddirection, service_idservice: s1.idservice },
    { direction_iddirection: d1.iddirection, service_idservice: s3.idservice },
    { direction_iddirection: d2.iddirection, service_idservice: s2.idservice },
  ]);
});

test('en attente : direction et service changés, statut conservé, agents prévenus', async () => {
  const stage = await creerDemande();
  const { stage: maj, avant } = await changer(stage, d2, s2);
  expect(maj).toMatchObject({ direction_iddirection: d2.iddirection, service_idservice: s2.idservice, statusStage: 'EN_ATTENTE' });
  expect(avant).toEqual({ directionId: d1.iddirection, serviceId: s1.idservice });
  const enBase = await Stage.findByPk(stage.idstage);
  expect(enBase.direction_iddirection).toBe(d2.iddirection);
  expect(enBase.service_idservice).toBe(s2.idservice);
  expect(notifService.onDirectionStageModifiee).toHaveBeenCalledTimes(1);
  expect(notifService.onDirectionStageModifiee.mock.calls[0][2]).toBe(d1.iddirection);
});

test('en traitement : seul le service change dans la même direction', async () => {
  const stage = await creerDemande({ statusStage: 'EN_COURS_DE_TRAITEMENT' });
  const { stage: maj } = await changer(stage, d1, s3);
  expect(maj).toMatchObject({ direction_iddirection: d1.iddirection, service_idservice: s3.idservice });
});

test('refusé après l\'approbation et pour un renouvellement', async () => {
  const approuve = await creerDemande({ statusStage: 'PROGRAMMATION_EN_COURS' });
  await expect(changer(approuve, d2, s2)).rejects.toThrow('déjà été approuvée');
  const renouvellement = await creerDemande({ stage_parent_idstage: approuve.idstage });
  await expect(changer(renouvellement, d2, s2)).rejects.toThrow('renouvellement');
});

test('rejetée : la correction est permise avant la re-soumission', async () => {
  const stage = await creerDemande({ statusStage: 'REJETE', motifRefus: 'Mauvaise direction' });
  const { stage: maj } = await changer(stage, d2, s2);
  expect(maj).toMatchObject({ direction_iddirection: d2.iddirection, service_idservice: s2.idservice, statusStage: 'REJETE' });
});

test('le service doit appartenir à la direction choisie', async () => {
  const stage = await creerDemande();
  await expect(changer(stage, d2, s1)).rejects.toThrow('n\'appartient pas à la direction');
});

test('aucun changement : refusé', async () => {
  const stage = await creerDemande();
  await expect(changer(stage, d1, s1)).rejects.toThrow('déjà dans cette direction');
});

test('demande d\'un autre candidat : introuvable', async () => {
  const stage = await creerDemande();
  const autre = await creerCandidat();
  await expect(candidatService.changerDirectionServiceStage(
    autre.idcandidats, stage.idstage, { direction_iddirection: d2.iddirection, service_idservice: s2.idservice }
  )).rejects.toThrow('non trouvée');
});

test('limite de 6 mois par service vérifiée pour le nouveau service', async () => {
  // 6 mois déjà effectués dans S2
  await creerDemande({
    direction_iddirection: d2.iddirection, service_idservice: s2.idservice, statusStage: 'TERMINE',
    dureeStage: 6, dateDebutSouhaitee: '2026-01-01', dateDebutEffective: '2026-01-01', dateFinEffective: '2026-06-30',
  });
  const stage = await creerDemande();
  await expect(changer(stage, d2, s2)).rejects.toThrow('plus ouvert');
});

test('« Mes stages » renvoie la direction et le service de chaque demande (affichage et correction)', async () => {
  const stage = await creerDemande();
  const res = await candidatService.getMesDemandesStage(candidat.idcandidats);
  const items = Array.isArray(res) ? res : (res.items || res.data || res);
  const item = items.find(i => i.idstage === stage.idstage);
  expect(item).toMatchObject({ direction_iddirection: d1.iddirection, service_idservice: s1.idservice });
});
