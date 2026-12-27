// Éligibilité à une nouvelle demande de stage (avis flottant de l'espace candidat, 2026-12-04).
jest.mock('../email.service');
jest.mock('../notification.service');

const { resetDb } = require('../../__tests__/helpers/testDb');
const { creerCandidat } = require('../../__tests__/helpers/fixtures');
const { Direction, Service, Stage, DemandeModificationStage } = require('../../models');
const { getEligibiliteNouvelleDemande } = require('../candidat.service');

let candidat, direction, sebd;
const creerStage = (debut, fin, statusStage = 'TERMINE', service = sebd) => Stage.create({
  candidats_idcandidats: candidat.idcandidats, typeStage: 'SOUTENANCE', domaineStage: 'Informatique', dureeStage: 2,
  dateDebutSouhaitee: debut, dateDebutEffective: debut, dateFinEffective: fin,
  direction_iddirection: direction.iddirection, service_idservice: service.idservice, statusStage,
});

beforeEach(async () => {
  await resetDb();
  candidat = await creerCandidat();
  direction = await Direction.create({ nom: 'D1', accronyme: 'D1' });
  sebd = await Service.create({ accronyme: 'SEBD', description: 'Service SEBD' });
});

test('aucun stage : nouvelle demande possible', async () => {
  const e = await getEligibiliteNouvelleDemande(candidat.idcandidats, new Date('2027-01-15T10:00:00'));
  expect(e).toMatchObject({ peutDeposer: true, raison: null, servicesFermes: [] });
  expect(e.anneeEnCours).toEqual({ annee: 2027, moisFaits: 0, moisRestants: 6 });
});

test('2 mois finis le 30/11 : repos jusqu\'au 31/01, avec la raison et la date', async () => {
  await creerStage('2026-10-01', '2026-11-30');
  const e = await getEligibiliteNouvelleDemande(candidat.idcandidats, new Date('2026-12-04T10:00:00'));
  expect(e.peutDeposer).toBe(false);
  expect(e.raison).toBe('PAUSE');
  expect(e.dateDisponible).toBe('2027-01-31');
  expect(e.message).toContain('repos de 2 mois');

  const apres = await getEligibiliteNouvelleDemande(candidat.idcandidats, new Date('2027-01-31T10:00:00'));
  expect(apres.peutDeposer).toBe(true);
});

test('6 mois dans un service : repos de 3 mois et service signalé comme fermé', async () => {
  await creerStage('2026-01-01', '2026-06-30');
  const e = await getEligibiliteNouvelleDemande(candidat.idcandidats, new Date('2026-08-01T10:00:00'));
  expect(e.raison).toBe('PAUSE');
  expect(e.message).toContain('repos de 3 mois');
  expect(e.servicesFermes).toEqual([{ idservice: sebd.idservice, nom: 'SEBD' }]);
  expect(e.anneeEnCours).toMatchObject({ moisFaits: 6, moisRestants: 0 });
});

test('stage en cours : bloqué pour stage actif', async () => {
  await creerStage('2026-11-01', '2026-12-31', 'EN_COURS');
  const e = await getEligibiliteNouvelleDemande(candidat.idcandidats, new Date('2026-12-04T10:00:00'));
  expect(e).toMatchObject({ peutDeposer: false, raison: 'STAGE_ACTIF' });
  expect(e.message).toContain('stage en cours');
});

test('les jours de suspension ne comptent pas dans les mois de l\'année ni du service', async () => {
  // 01/01 → 30/04, suspendu 30 jours : fin reportée au 30/05, 4 mois faits et non 5
  const stage = await creerStage('2026-01-01', '2026-05-30');
  const maintenant = new Date('2026-12-04T10:00:00');
  expect((await getEligibiliteNouvelleDemande(candidat.idcandidats, maintenant)).anneeEnCours.moisFaits).toBe(5);
  const d = await DemandeModificationStage.create({
    stage_idstage: stage.idstage, candidat_id: candidat.idcandidats, type: 'SUSPENSION', motif: 'Santé', status: 'APPROUVEE',
    dateDebutRetenue: '2026-02-01', dateRepriseRetenue: '2026-03-03', appliqueeLe: new Date(), repriseLe: new Date(),
    dateFinAvantSuspension: '2026-04-30',
  });
  expect((await getEligibiliteNouvelleDemande(candidat.idcandidats, maintenant)).anneeEnCours.moisFaits).toBe(4);
  // Ancienne suspension sans date de reprise : ignorée, sans erreur
  await d.update({ dateRepriseRetenue: null, repriseLe: null });
  expect((await getEligibiliteNouvelleDemande(candidat.idcandidats, maintenant)).anneeEnCours.moisFaits).toBe(5);
});
