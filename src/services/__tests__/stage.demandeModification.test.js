// Test d'intégration : suspension / annulation d'un stage (circuit du 2026-12-27).
// - le candidat demande, avec date de début et, pour une suspension, date de reprise ;
// - les agents RH (lecture globale) ou l'admin décident et peuvent retenir d'autres dates ;
// - l'effet s'applique à la date retenue (tout de suite si elle est arrivée, sinon par le job) ;
// - à la reprise, le stage repasse EN_COURS et sa fin est reportée de la durée de la suspension.
jest.mock('../../utils/fileStorage.util', () => ({
  saveFile: jest.fn(() => 'uploads/stages/modifications/fake-path.pdf'),
}));
jest.mock('../email.service');
jest.mock('../notification.service');
jest.mock('../inapp.service');

const { resetDb } = require('../../__tests__/helpers/testDb');
const { creerCandidat } = require('../../__tests__/helpers/fixtures');
const { Direction, Agent, Stage, DemandeModificationStage } = require('../../models');
const stageService = require('../stage.service');

const fauxFichier = { lettreManuscrite: [{ buffer: Buffer.from('pdf'), originalname: 'lettre.pdf', size: 3 }] };

const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const dansJours = (n) => { const d = new Date(); d.setDate(d.getDate() + n); return iso(d); };
const AUJOURDHUI = dansJours(0);

// Contexte d'un agent RH (lecture globale) : décide pour toutes les directions
const RH = { agentId: 1, isSystemRole: true };

const creerAgent = (directionId, overrides = {}) => Agent.create({
  direction_iddirection: directionId,
  nom: 'Agent', prenom: 'Test',
  matricule: `MAT-${Date.now()}-${Math.random()}`,
  email: `agent.${Date.now()}.${Math.random()}@example.com`,
  ...overrides,
});

const creerStage = async (direction, candidatId, overrides = {}) => Stage.create({
  candidats_idcandidats: candidatId,
  typeStage: 'SOUTENANCE',
  domaineStage: 'Développement web',
  dureeStage: 3,
  dateDebutSouhaitee: dansJours(-30),
  dateDebutEffective: dansJours(-30),
  dateFinEffective: dansJours(60),
  direction_iddirection: direction.iddirection,
  statusStage: 'EN_COURS',
  ...overrides,
});

const suspension = (debut = dansJours(5), reprise = dansJours(20)) => ({
  type: 'SUSPENSION', motif: 'Raison médicale', dateDebut: debut, dateReprise: reprise,
});
const annulation = (debut = dansJours(5)) => ({ type: 'ANNULATION', motif: 'Raison personnelle', dateDebut: debut });

let direction;
let candidat;
beforeEach(async () => {
  await resetDb();
  direction = await Direction.create({ nom: 'D1', accronyme: 'D1' });
  candidat = await creerCandidat();
});

describe('createDemandeModification', () => {
  test('crée une demande de suspension avec sa date de reprise', async () => {
    const stage = await creerStage(direction, candidat.idcandidats);
    const demande = await stageService.createDemandeModification(candidat.idcandidats, stage.idstage, suspension(), fauxFichier);
    expect(demande.status).toBe('EN_ATTENTE');
    expect(demande.dateReprise).toBe(dansJours(20));
  });

  test('exige une date de reprise postérieure au début pour une suspension', async () => {
    const stage = await creerStage(direction, candidat.idcandidats);
    await expect(stageService.createDemandeModification(candidat.idcandidats, stage.idstage,
      { ...suspension(), dateReprise: null }, fauxFichier)).rejects.toThrow('date de reprise est requise');
    await expect(stageService.createDemandeModification(candidat.idcandidats, stage.idstage,
      suspension(dansJours(10), dansJours(10)), fauxFichier)).rejects.toThrow('postérieure');
  });

  test('refuse une date de début passée ou après la fin du stage', async () => {
    const stage = await creerStage(direction, candidat.idcandidats);
    await expect(stageService.createDemandeModification(candidat.idcandidats, stage.idstage,
      suspension(dansJours(-1), dansJours(10)), fauxFichier)).rejects.toThrow('dans le passé');
    await expect(stageService.createDemandeModification(candidat.idcandidats, stage.idstage,
      annulation(dansJours(90)), fauxFichier)).rejects.toThrow('au plus tard la fin du stage');
  });

  test('refuse une suspension sur un stage qui n\'est pas EN_COURS', async () => {
    const stage = await creerStage(direction, candidat.idcandidats, { statusStage: 'EN_ATTENTE' });
    await expect(stageService.createDemandeModification(candidat.idcandidats, stage.idstage, suspension(), fauxFichier))
      .rejects.toThrow('n\'est possible que pour un stage EN_COURS');
  });

  test('refuse une suspension quand un renouvellement existe', async () => {
    const stage = await creerStage(direction, candidat.idcandidats);
    await creerStage(direction, candidat.idcandidats, { stage_parent_idstage: stage.idstage, statusStage: 'EN_ATTENTE' });
    await expect(stageService.createDemandeModification(candidat.idcandidats, stage.idstage, suspension(), fauxFichier))
      .rejects.toThrow('déjà un renouvellement');
  });

  test('refuse une nouvelle suspension quand une suspension est déjà approuvée', async () => {
    const stage = await creerStage(direction, candidat.idcandidats);
    const d = await stageService.createDemandeModification(candidat.idcandidats, stage.idstage, suspension(), fauxFichier);
    await stageService.evaluerDemandeModification(d.id, { status: 'APPROUVEE' }, 'rh', RH);
    await expect(stageService.createDemandeModification(candidat.idcandidats, stage.idstage, suspension(dansJours(30), dansJours(40)), fauxFichier))
      .rejects.toThrow('déjà approuvée');
    // L'annulation reste possible
    const a = await stageService.createDemandeModification(candidat.idcandidats, stage.idstage, annulation(), fauxFichier);
    expect(a.type).toBe('ANNULATION');
  });

  test('autorise une annulation pour un stage SUSPENDU', async () => {
    const stage = await creerStage(direction, candidat.idcandidats, { statusStage: 'SUSPENDU' });
    const demande = await stageService.createDemandeModification(candidat.idcandidats, stage.idstage, annulation(), fauxFichier);
    expect(demande.type).toBe('ANNULATION');
    expect(demande.dateReprise).toBeNull();
  });

  test('refuse une seconde demande tant qu\'une est en attente', async () => {
    const stage = await creerStage(direction, candidat.idcandidats);
    await stageService.createDemandeModification(candidat.idcandidats, stage.idstage, suspension(), fauxFichier);
    await expect(stageService.createDemandeModification(candidat.idcandidats, stage.idstage, suspension(), fauxFichier))
      .rejects.toThrow('déjà en attente');
  });

  test('refuse sans lettre manuscrite', async () => {
    const stage = await creerStage(direction, candidat.idcandidats);
    await expect(stageService.createDemandeModification(candidat.idcandidats, stage.idstage, suspension(), {}))
      .rejects.toThrow('La demande manuscrite est requise');
  });

  test('refuse l\'accès à un stage qui n\'appartient pas au candidat (IDOR)', async () => {
    const autre = await creerCandidat();
    const stage = await creerStage(direction, candidat.idcandidats);
    await expect(stageService.createDemandeModification(autre.idcandidats, stage.idstage, suspension(), fauxFichier))
      .rejects.toThrow('ne vous appartient pas');
  });
});

describe('annulerDemandeModification', () => {
  test('le candidat peut retirer sa propre demande EN_ATTENTE', async () => {
    const stage = await creerStage(direction, candidat.idcandidats);
    const demande = await stageService.createDemandeModification(candidat.idcandidats, stage.idstage, suspension(), fauxFichier);
    const result = await stageService.annulerDemandeModification(candidat.idcandidats, demande.id);
    expect(result.del).toBe(1);
  });

  test('refuse un candidat qui n\'est pas propriétaire de la demande (IDOR)', async () => {
    const autre = await creerCandidat();
    const stage = await creerStage(direction, candidat.idcandidats);
    const demande = await stageService.createDemandeModification(candidat.idcandidats, stage.idstage, suspension(), fauxFichier);
    await expect(stageService.annulerDemandeModification(autre.idcandidats, demande.id)).rejects.toThrow('Action non autorisée');
  });

  test('refuse le retrait d\'une demande déjà traitée', async () => {
    const stage = await creerStage(direction, candidat.idcandidats);
    const demande = await stageService.createDemandeModification(candidat.idcandidats, stage.idstage, suspension(), fauxFichier);
    await stageService.evaluerDemandeModification(demande.id, { status: 'APPROUVEE' }, 'rh', RH);
    await expect(stageService.annulerDemandeModification(candidat.idcandidats, demande.id))
      .rejects.toThrow('Seules les demandes en attente peuvent être annulées');
  });
});

describe('evaluerDemandeModification', () => {
  test('approuver une suspension future la programme : le stage reste EN_COURS', async () => {
    const stage = await creerStage(direction, candidat.idcandidats);
    const demande = await stageService.createDemandeModification(candidat.idcandidats, stage.idstage, suspension(), fauxFichier);

    const decidee = await stageService.evaluerDemandeModification(demande.id, { status: 'APPROUVEE' }, 'rh', RH);

    expect(decidee.dateDebutRetenue).toBe(dansJours(5));
    expect(decidee.dateRepriseRetenue).toBe(dansJours(20));
    expect(decidee.appliqueeLe).toBeNull();
    await stage.reload();
    expect(stage.statusStage).toBe('EN_COURS');
  });

  test('le candidat voit la nouvelle fin de son stage dès l\'approbation', async () => {
    const stage = await creerStage(direction, candidat.idcandidats);
    const demande = await stageService.createDemandeModification(stage.idstage, candidat.idcandidats, suspension(), fauxFichier);
    await stageService.evaluerDemandeModification(demande.id, { status: 'APPROUVEE' }, 'rh', RH);

    const [vu] = await require('../candidat.service').getMesDemandesStage(candidat.idcandidats);
    expect(vu.decisionModif.dateFinReportee).toBe(dansJours(75)); // fin dans 60 jours + 15 jours de suspension
    expect(stageService.finStageReportee({ type: 'ANNULATION', dateDebutRetenue: dansJours(5) }, stage)).toBeNull();
  });

  test('l\'agent RH peut retenir une autre date : appliquée tout de suite si elle est arrivée', async () => {
    const stage = await creerStage(direction, candidat.idcandidats);
    const demande = await stageService.createDemandeModification(candidat.idcandidats, stage.idstage, suspension(), fauxFichier);

    const decidee = await stageService.evaluerDemandeModification(demande.id, {
      status: 'APPROUVEE', dateDebutRetenue: AUJOURDHUI, dateRepriseRetenue: dansJours(10),
    }, 'rh', RH);

    expect(decidee.dateDebutRetenue).toBe(AUJOURDHUI);
    expect(decidee.appliqueeLe).not.toBeNull();
    expect(decidee.dateFinAvantSuspension).toBe(dansJours(60));
    await stage.reload();
    expect(stage.statusStage).toBe('SUSPENDU');
  });

  test('refuse des dates retenues incohérentes', async () => {
    const stage = await creerStage(direction, candidat.idcandidats);
    const demande = await stageService.createDemandeModification(candidat.idcandidats, stage.idstage, suspension(), fauxFichier);
    await expect(stageService.evaluerDemandeModification(demande.id, {
      status: 'APPROUVEE', dateDebutRetenue: dansJours(10), dateRepriseRetenue: dansJours(8),
    }, 'rh', RH)).rejects.toThrow('postérieure');
  });

  test('approuver une annulation à la date du jour : stage ANNULE', async () => {
    const stage = await creerStage(direction, candidat.idcandidats, { statusStage: 'SUSPENDU' });
    const demande = await stageService.createDemandeModification(candidat.idcandidats, stage.idstage, annulation(), fauxFichier);
    await stageService.evaluerDemandeModification(demande.id, { status: 'APPROUVEE', dateDebutRetenue: AUJOURDHUI }, 'rh', RH);
    await stage.reload();
    expect(stage.statusStage).toBe('ANNULE');
  });

  test('rejeter exige un motif et ne change pas le stage', async () => {
    const stage = await creerStage(direction, candidat.idcandidats);
    const demande = await stageService.createDemandeModification(candidat.idcandidats, stage.idstage, suspension(), fauxFichier);
    await expect(stageService.evaluerDemandeModification(demande.id, { status: 'REJETEE' }, 'rh', RH))
      .rejects.toThrow('motif du rejet');

    await stageService.evaluerDemandeModification(demande.id, { status: 'REJETEE', reponse_drh: 'Pièces insuffisantes' }, 'rh', RH);
    await stage.reload();
    expect(stage.statusStage).toBe('EN_COURS');
  });

  test('refuse de décider deux fois', async () => {
    const stage = await creerStage(direction, candidat.idcandidats);
    const demande = await stageService.createDemandeModification(candidat.idcandidats, stage.idstage, suspension(), fauxFichier);
    await stageService.evaluerDemandeModification(demande.id, { status: 'APPROUVEE' }, 'rh', RH);
    await expect(stageService.evaluerDemandeModification(demande.id, { status: 'REJETEE', reponse_drh: 'x' }, 'rh', RH))
      .rejects.toThrow('déjà été traitée');
  });

  test('un agent sans lecture globale reste cloisonné à sa direction', async () => {
    const autreDirection = await Direction.create({ nom: 'D2', accronyme: 'D2' });
    const stage = await creerStage(direction, candidat.idcandidats);
    const demande = await stageService.createDemandeModification(candidat.idcandidats, stage.idstage, suspension(), fauxFichier);
    const agent = await creerAgent(autreDirection.iddirection);
    await expect(stageService.evaluerDemandeModification(demande.id, { status: 'APPROUVEE' }, agent.matricule,
      { agentId: agent.idagents, isSystemRole: false })).rejects.toThrow('ne relève pas de votre direction');
  });
});

describe('getAllDemandesModification', () => {
  test('un agent sans lecture globale ne voit que ses directions', async () => {
    const autreDirection = await Direction.create({ nom: 'D2', accronyme: 'D2' });
    const s1 = await creerStage(direction, candidat.idcandidats);
    const s2 = await creerStage(autreDirection, candidat.idcandidats);
    await stageService.createDemandeModification(candidat.idcandidats, s1.idstage, suspension(), fauxFichier);
    await stageService.createDemandeModification(candidat.idcandidats, s2.idstage, annulation(), fauxFichier);
    const agent = await creerAgent(direction.iddirection);

    const vues = await stageService.getAllDemandesModification({}, { agentId: agent.idagents, isSystemRole: false });
    expect(vues.map(d => d.stage_idstage)).toEqual([s1.idstage]);
    expect(await stageService.getAllDemandesModification({}, RH)).toHaveLength(2);
  });
});

describe('traiterDemandesModificationProgrammees (job)', () => {
  test('applique une suspension arrivée à sa date puis reprend en reportant la fin', async () => {
    const stage = await creerStage(direction, candidat.idcandidats);
    const demande = await stageService.createDemandeModification(candidat.idcandidats, stage.idstage, suspension(), fauxFichier);
    await stageService.evaluerDemandeModification(demande.id, { status: 'APPROUVEE' }, 'rh', RH);

    // La date de début arrive : on la ramène à aujourd'hui (14 jours de suspension, reprise dans 14 jours)
    await DemandeModificationStage.update({ dateDebutRetenue: AUJOURDHUI, dateRepriseRetenue: dansJours(14) }, { where: { id: demande.id } });
    expect(await stageService.traiterDemandesModificationProgrammees()).toEqual({ appliquees: 1, reprises: 0 });
    await stage.reload();
    expect(stage.statusStage).toBe('SUSPENDU');

    // La reprise arrive (les dates sont décalées pour simuler le passage du temps)
    await DemandeModificationStage.update({ dateDebutRetenue: dansJours(-14), dateRepriseRetenue: AUJOURDHUI }, { where: { id: demande.id } });
    expect(await stageService.traiterDemandesModificationProgrammees()).toEqual({ appliquees: 0, reprises: 1 });
    await stage.reload();
    expect(stage.statusStage).toBe('EN_COURS');
    expect(stage.dateFinEffective).toBe(dansJours(74)); // 60 + 14 jours de suspension

    // Rien à refaire au passage suivant
    expect(await stageService.traiterDemandesModificationProgrammees()).toEqual({ appliquees: 0, reprises: 0 });
  });

  test('une annulation pendant la suspension empêche la reprise', async () => {
    const stage = await creerStage(direction, candidat.idcandidats);
    const s = await stageService.createDemandeModification(candidat.idcandidats, stage.idstage, suspension(), fauxFichier);
    await stageService.evaluerDemandeModification(s.id, { status: 'APPROUVEE', dateDebutRetenue: AUJOURDHUI, dateRepriseRetenue: dansJours(30) }, 'rh', RH);
    const a = await stageService.createDemandeModification(candidat.idcandidats, stage.idstage, annulation(), fauxFichier);
    await stageService.evaluerDemandeModification(a.id, { status: 'APPROUVEE', dateDebutRetenue: AUJOURDHUI }, 'rh', RH);

    await DemandeModificationStage.update({ dateRepriseRetenue: AUJOURDHUI }, { where: { id: s.id } });
    expect(await stageService.traiterDemandesModificationProgrammees()).toEqual({ appliquees: 0, reprises: 0 });
    await stage.reload();
    expect(stage.statusStage).toBe('ANNULE');
  });
});

describe('getStagesSuivi (jours restants et durée cumulée)', () => {
  const suivi = async () => (await stageService.getStagesSuivi({})).items[0];

  test('suspendu : le stage reste dans le suivi, décompte arrêté et fin reportée', async () => {
    const stage = await creerStage(direction, candidat.idcandidats);
    const d = await stageService.createDemandeModification(candidat.idcandidats, stage.idstage, suspension(), fauxFichier);
    await stageService.evaluerDemandeModification(d.id,
      { status: 'APPROUVEE', dateDebutRetenue: AUJOURDHUI, dateRepriseRetenue: dansJours(14) }, 'rh', RH);
    // Dix jours plus tard : toujours 60 jours à faire
    await DemandeModificationStage.update(
      { dateDebutRetenue: dansJours(-10), dateRepriseRetenue: dansJours(4), dateFinAvantSuspension: dansJours(50) }, { where: { id: d.id } });
    await Stage.update({ dateFinEffective: dansJours(50) }, { where: { idstage: stage.idstage } });

    expect((await stageService.getStagesSuivi({})).totalSuspendus).toBe(1);
    expect(await suivi()).toMatchObject({
      suspendu: true, joursRestants: 60, dateFinPrevue: dansJours(64),
      suspension: { dateDebut: dansJours(-10), dateReprise: dansJours(4) },
    });
  });

  test('un agent ne voit que ses directions, et tous leurs stages (pas seulement 10)', async () => {
    const autre = await Direction.create({ nom: 'D2', accronyme: 'D2' });
    for (let i = 0; i < 12; i++) await creerStage(direction, candidat.idcandidats);
    await creerStage(autre, candidat.idcandidats);
    const agent = await creerAgent(direction.iddirection);
    const contexte = { agentId: agent.idagents, isSystemRole: false };

    expect(await stageService.getStagesSuivi({}, contexte)).toMatchObject({ total: 12, totalPages: 1, items: { length: 12 } });
    expect((await stageService.getStagesSuivi({}, RH)).total).toBe(13);
    expect((await stageService.getStagesSuivi({}, { agentId: null, isSystemRole: false })).total).toBe(0);
    expect(await stageService.getStagesSuivi({ limit: 5 }, contexte)).toMatchObject({ total: 12, totalPages: 3, items: { length: 5 } });
  });

  test('après la reprise : fin reportée, jours de suspension hors de la durée cumulée', async () => {
    const stage = await creerStage(direction, candidat.idcandidats);
    const avant = await suivi();
    const d = await stageService.createDemandeModification(candidat.idcandidats, stage.idstage, suspension(), fauxFichier);
    await stageService.evaluerDemandeModification(d.id,
      { status: 'APPROUVEE', dateDebutRetenue: AUJOURDHUI, dateRepriseRetenue: dansJours(14) }, 'rh', RH);
    await DemandeModificationStage.update({ dateDebutRetenue: dansJours(-14), dateRepriseRetenue: AUJOURDHUI }, { where: { id: d.id } });
    await stageService.traiterDemandesModificationProgrammees();

    const apres = await suivi();
    expect(apres).toMatchObject({ suspendu: false, suspension: null, joursSuspendus: 14, dateFinPrevue: dansJours(74) });
    expect(apres.joursRestants).toBe(avant.joursRestants + 14);
    expect(apres.moisConsommes).toBe(avant.moisConsommes);
  });

  test('suspension approuvée avec l\'ancienne version (sans date de reprise) : le suivi reste lisible', async () => {
    const stage = await creerStage(direction, candidat.idcandidats, { statusStage: 'SUSPENDU' });
    const creer = (dateDebutRetenue) => DemandeModificationStage.create({
      stage_idstage: stage.idstage, candidat_id: candidat.idcandidats, type: 'SUSPENSION', motif: 'Ancienne',
      status: 'APPROUVEE', dateDebutRetenue, appliqueeLe: new Date(),
    });
    const d = await creer(dansJours(-10));
    expect(await suivi()).toMatchObject({ suspendu: true, joursRestants: 70, dateFinPrevue: null });
    await d.update({ dateDebutRetenue: null });
    expect(await suivi()).toMatchObject({ suspendu: true, joursRestants: null, dateFinPrevue: null });
  });

  test('suspension programmée : décompte inchangé, report annoncé', async () => {
    const stage = await creerStage(direction, candidat.idcandidats);
    const avant = await suivi();
    const d = await stageService.createDemandeModification(candidat.idcandidats, stage.idstage, suspension(), fauxFichier);
    await stageService.evaluerDemandeModification(d.id, { status: 'APPROUVEE' }, 'rh', RH);
    expect(await suivi()).toMatchObject({
      suspendu: false, joursRestants: avant.joursRestants, dateFinPrevue: dansJours(75), suspension: { dateDebut: dansJours(5) },
    });
  });
});
