// Rapport refusé ou supprimé par l'admin : le candidat en dépose un nouveau (2026-12-04).
jest.mock('../../utils/fileStorage.util', () => ({
  saveFile: jest.fn(() => 'uploads/rapports/nouveau.pdf'),
  deleteFile: jest.fn(),
}));
jest.mock('../email.service');
jest.mock('../notification.service');
jest.mock('../push.service', () => ({ sendPushToUser: jest.fn(() => Promise.resolve()) }));

const { resetDb } = require('../../__tests__/helpers/testDb');
const { creerCandidat } = require('../../__tests__/helpers/fixtures');
const { Direction, Stage, RapportStage, DocumentStage } = require('../../models');
const candidatService = require('../candidat.service');
const stageService = require('../stage.service');
const { evaluateRapportSchema } = require('../../validators/stage.validator');

const fichier = { buffer: Buffer.from('pdf'), originalname: 'rapport-v2.pdf', size: 3 };
let candidat, stage;

beforeEach(async () => {
  await resetDb();
  candidat = await creerCandidat();
  const direction = await Direction.create({ nom: 'D1', accronyme: 'D1' });
  stage = await Stage.create({
    candidats_idcandidats: candidat.idcandidats, typeStage: 'SOUTENANCE', domaineStage: 'Informatique', dureeStage: 2,
    dateDebutSouhaitee: '2026-01-01', dateDebutEffective: '2026-01-01', dateFinEffective: '2026-02-28',
    direction_iddirection: direction.iddirection, statusStage: 'EXPIRE',
  });
});

const deposer = () => candidatService.soumettreRapportStage(candidat.idcandidats, stage.idstage, { titreRapport: 'Mon rapport' }, fichier);

test('un rapport soumis bloque un second dépôt', async () => {
  await deposer();
  await expect(deposer()).rejects.toThrow('déjà été soumis');
});

test('rapport refusé : le candidat le remplace sur la même ligne, évaluation effacée', async () => {
  const premier = await deposer();
  await stageService.evaluateRapport(premier.idrapport, { statusRapport: 'REFUSE', motifRefus: 'Pages manquantes' }, 'admin');

  // E-mail de refus envoyé au candidat avec le motif
  const emailService = require('../email.service');
  await new Promise(r => setImmediate(r));
  expect(emailService.sendRapportRefuseEmail).toHaveBeenCalledWith(
    expect.objectContaining({ idcandidats: candidat.idcandidats }), expect.anything(), 'Pages manquantes'
  );

  const etat = await candidatService.getEtatRapportChaine(stage.idstage, candidat.idcandidats);
  expect(etat.peutSoumettre).toBe(true);
  expect(etat.remplacement).toBe(true);
  expect(etat.message).toContain('Pages manquantes');

  const second = await deposer();
  expect(second.idrapport).toBe(premier.idrapport);
  const enBase = await RapportStage.findByPk(premier.idrapport);
  expect(enBase.statusRapport).toBe('SOUMIS');
  expect(enBase.motifRefus).toBeNull();
  expect(enBase.rapportPdf_filename).toBe('rapport-v2.pdf');
  expect(await RapportStage.count()).toBe(1);
});

test('suppression par l\'admin : rapport et attestation retirés, nouveau dépôt possible', async () => {
  const premier = await deposer();
  await stageService.evaluateRapport(premier.idrapport, { statusRapport: 'VALIDE' }, 'admin');
  await DocumentStage.create({
    stage_idstage: stage.idstage, rapport_idrapport: premier.idrapport, typeDocument: 'ATTESTATION',
    document_filename: 'attestation.pdf', document_path: 'uploads/attestations/a.pdf', numeroAttestation: 'ATT-1', dateEmission: '2026-03-10', del: 0,
  });

  const resultat = await stageService.supprimerRapport(premier.idrapport, null);
  expect(resultat.attestationsRetirees).toBe(1);
  expect((await RapportStage.findByPk(premier.idrapport)).del).toBe(1);

  const etat = await candidatService.getEtatRapportChaine(stage.idstage, candidat.idcandidats);
  expect(etat.peutSoumettre).toBe(true);
  const second = await deposer();
  expect(second.statusRapport).toBe('SOUMIS');
  expect((await RapportStage.findByPk(premier.idrapport)).del).toBe(0);
});

test('supprimer un rapport inexistant ou déjà supprimé : refusé', async () => {
  await expect(stageService.supprimerRapport(999)).rejects.toThrow('Rapport non trouvé');
});

test('le commentaire est facultatif à la validation, le motif reste exigé pour un refus', () => {
  expect(evaluateRapportSchema.validate({ statusRapport: 'VALIDE' }).error).toBeUndefined();
  expect(evaluateRapportSchema.validate({ statusRapport: 'VALIDE', commentaireEvaluateur: '' }).error).toBeUndefined();
  expect(evaluateRapportSchema.validate({ statusRapport: 'REFUSE' }).error).toBeDefined();
});
