// Autorisation exceptionnelle de nouvelle demande de stage, accordée par l'admin à un candidat (2026-12-27).
jest.mock('../email.service');
jest.mock('../notification.service');
jest.mock('../inapp.service', () => ({ push: jest.fn().mockResolvedValue() }));
jest.mock('../../utils/fileStorage.util', () => ({ saveFile: jest.fn(() => 'stages/x.pdf'), deleteFile: jest.fn(), readFile: jest.fn() }));

const { resetDb } = require('../../__tests__/helpers/testDb');
const { creerCandidat } = require('../../__tests__/helpers/fixtures');
const { Direction, Service, DirectionService, Stage, AutorisationDemandeStage } = require('../../models');
const { soumettreDemandeStage, getEligibiliteNouvelleDemande, changerDirectionServiceStage } = require('../candidat.service');
const { accorder, retirer, getSituation } = require('../autorisationDemande.service');
const inapp = require('../inapp.service');

let candidat, direction, service, autreService;
const iso = (d) => d.toISOString().split('T')[0];
const jour = (n) => { const d = new Date(); d.setUTCDate(d.getUTCDate() + n); return iso(d); };
const premierDuMoisProchain = () => { const d = new Date(); return iso(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1))); };
const pdf = (n) => ({ buffer: Buffer.from('%PDF'), originalname: `${n}.pdf`, size: 4 });
const fichiers = () => Object.fromEntries(
  ['cv', 'cnib', 'casierJudiciaire', 'lettreMotivation', 'dernierDiplome'].map(n => [n, pdf(n)]));

// Stage fini il y a 10 jours : pause de 2 ou 3 mois en cours
const creerStage = (jours, statusStage, service_ = service) => Stage.create({
  candidats_idcandidats: candidat.idcandidats, typeStage: 'PERFECTIONNEMENT', domaineStage: 'Informatique', dureeStage: 4,
  dateDebutSouhaitee: jour(-10 - jours), dateDebutEffective: jour(-10 - jours), dateFinEffective: jour(-10),
  direction_iddirection: direction.iddirection, service_idservice: service_.idservice, statusStage,
});
const deposer = (dureeStage = 1) => soumettreDemandeStage(candidat.idcandidats, {
  typeStage: 'PERFECTIONNEMENT', niveau: 'LICENCE', domaineStage: 'Réseaux', dureeStage,
  direction_iddirection: direction.iddirection, service_idservice: service.idservice, dateDebutSouhaitee: premierDuMoisProchain(),
}, fichiers());

beforeEach(async () => {
  await resetDb();
  jest.clearAllMocks();
  require('../notification.service').onDirectionStageModifiee.mockResolvedValue();
  candidat = await creerCandidat();
  direction = await Direction.create({ nom: 'D1', accronyme: 'D1' });
  service = await Service.create({ accronyme: 'S1', description: 'Service 1' });
  autreService = await Service.create({ accronyme: 'S2', description: 'Service 2' });
  for (const s of [service, autreService]) {
    await DirectionService.create({ direction_iddirection: direction.iddirection, service_idservice: s.idservice });
  }
});

test('4 mois faits, rapport en évaluation (pas d\'attestation) : refusé sans autorisation, accepté avec', async () => {
  await creerStage(121, 'RAPPORT_SOUMIS');
  await expect(deposer()).rejects.toThrow('rapport');

  await accorder(candidat.idcandidats, { motif: 'Besoin du service' }, 'admin');
  expect(inapp.push).toHaveBeenCalledWith(expect.objectContaining({ recipientId: candidat.idcandidats, recipientType: 'CANDIDAT' }));
  const e = await getEligibiliteNouvelleDemande(candidat.idcandidats);
  expect(e.peutDeposer).toBe(true);
  expect(e.derogation.expiresAt).toBeTruthy();

  const demande = await deposer();
  expect(demande.statusStage).toBe('EN_ATTENTE');
  const a = await AutorisationDemandeStage.findOne();
  expect(a.usedAt).not.toBeNull();
  expect(a.stage_idstage).toBe(demande.idstage);
});

test('la pause est levée, pour une seule demande et pour ce seul candidat', async () => {
  await creerStage(121, 'EXPIRE');
  await expect(deposer()).rejects.toThrow('pause');
  await accorder(candidat.idcandidats);
  const demande = await deposer();
  await Stage.update({ del: 1 }, { where: { idstage: demande.idstage } });
  await expect(deposer()).rejects.toThrow('pause');

  const premier = candidat;
  candidat = await creerCandidat();
  await creerStage(121, 'EXPIRE');
  await accorder(premier.idcandidats);
  await expect(deposer()).rejects.toThrow('pause');
});

test('les limites de 6 mois restent appliquées, sauf si l\'admin les lève aussi', async () => {
  await creerStage(121, 'EXPIRE');
  await accorder(candidat.idcandidats);
  await expect(deposer(3)).rejects.toThrow('il vous reste 2 mois');
  // Un dépôt refusé ne consomme pas l'autorisation
  expect((await AutorisationDemandeStage.findOne()).usedAt).toBeNull();

  await retirer(candidat.idcandidats);
  await accorder(candidat.idcandidats, { leverLimites: true });
  expect((await deposer(3)).statusStage).toBe('EN_ATTENTE');
});

test('limites levées : la correction du service après le dépôt n\'est pas bloquée non plus', async () => {
  await creerStage(182, 'EXPIRE', autreService);
  await accorder(candidat.idcandidats, { leverLimites: true });
  const demande = await deposer(3);
  const { stage } = await changerDirectionServiceStage(candidat.idcandidats, demande.idstage, {
    direction_iddirection: direction.iddirection, service_idservice: autreService.idservice,
  });
  expect(stage.service_idservice).toBe(autreService.idservice);
});

test('autorisation expirée ou retirée : sans effet', async () => {
  await creerStage(121, 'EXPIRE');
  await accorder(candidat.idcandidats);
  await AutorisationDemandeStage.update({ expiresAt: new Date(Date.now() - 1000) }, { where: {} });
  await expect(deposer()).rejects.toThrow('pause');
  await accorder(candidat.idcandidats);
  await retirer(candidat.idcandidats);
  await expect(deposer()).rejects.toThrow('pause');
  await expect(retirer(candidat.idcandidats)).rejects.toThrow('Aucune autorisation');
});

test.each(['EN_ATTENTE', 'EN_COURS_DE_TRAITEMENT', 'PROGRAMMATION_EN_COURS', 'ACCEPTE', 'EN_COURS', 'SUSPENDU'])('%s : pas d\'autorisation possible', async (statut) => {
  await creerStage(121, statut);
  expect((await getSituation(candidat.idcandidats)).autorisable).toBe(false);
  await expect(accorder(candidat.idcandidats, { leverLimites: true })).rejects.toThrow('déjà une demande ou un stage en cours');
});

test('une demande apparue après l\'autorisation bloque toujours un second dépôt', async () => {
  await creerStage(121, 'EXPIRE');
  await accorder(candidat.idcandidats);
  await creerStage(5, 'EN_ATTENTE');
  await expect(deposer()).rejects.toThrow('en attente');
});

test('pas de doublon, ni d\'autorisation inutile', async () => {
  await expect(accorder(candidat.idcandidats)).rejects.toThrow('peut déjà déposer');
  await accorder(candidat.idcandidats, { leverLimites: true });
  await expect(accorder(candidat.idcandidats, { leverLimites: true })).rejects.toThrow('déjà une autorisation');
  await expect(accorder(999999)).rejects.toThrow('Candidat non trouvé');
});
