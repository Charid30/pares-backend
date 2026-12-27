// Circuit des documents générés : préparation, signature du candidat, vérification, signature du DRH, droits.
jest.mock('../email.service', () => ({
  buildBaseTemplate: jest.fn(() => ''),
  sendEmail: jest.fn().mockResolvedValue(),
  sendStageAccepteEmail: jest.fn().mockResolvedValue(),
  sendAttestationDisponibleEmail: jest.fn().mockResolvedValue(),
}));
jest.mock('../notification.service', () => ({
  onSignatureAVerifier: jest.fn().mockResolvedValue(),
  onDocumentASigner: jest.fn().mockResolvedValue(),
  onDocumentRenvoye: jest.fn().mockResolvedValue(),
}));
jest.mock('../inapp.service', () => ({ push: jest.fn().mockResolvedValue() }));
jest.mock('../../utils/fileStorage.util', () => ({
  saveFile: jest.fn(),
  readFile: jest.fn(() => Buffer.from('png')),
  deleteFile: jest.fn(),
}));
jest.mock('../../utils/documentPdf.util', () => ({
  genererConvention: jest.fn(async () => Buffer.from('%PDF-convention')),
  genererAttestation: jest.fn(async () => Buffer.from('%PDF-attestation')),
}));

const { resetDb } = require('../../__tests__/helpers/testDb');
const { creerCandidat } = require('../../__tests__/helpers/fixtures');
const {
  Agent, AgentDirection, Direction, DocumentGenere, DocumentStage, Permission, ProfilDrh, RapportStage, RenouvellementStage, Role, Stage, User,
} = require('../../models');
const fileStorage = require('../../utils/fileStorage.util');
const pdf = require('../../utils/documentPdf.util');
const service = require('../documentGenere.service');
const stageService = require('../stage.service');
const drhService = require('../drh.service');

const PNG = { buffer: Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(20)]) };
const CHAMPS = {
  diplome: 'étudiante en Licence', optionDiplome: 'Informatique', telephone: '70000000',
  maitreStage: 'Paul SAWADOGO', genreMaitre: 'HOMME', fonctionMaitre: 'Chef de service', dateDebut: '2099-01-04',
};

let direction; let candidat; let stage; let rh; let drh;
let numeroRole = 0;
const admin = { id: 1, role: 'ADMIN', roles: ['ADMIN'], roleIds: [] };

const creerRh = async (lectureGlobale, directionId = null) => {
  numeroRole += 1;
  const role = await Role.create({ accronyme: `RH_${numeroRole}`, description: 'RH', lectureGlobale });
  await Permission.bulkCreate(['STAGE', 'RENOUVELLEMENT'].map((module) => ({ role_idrole: role.idrole, module, action: 'VALIDER' })));
  await Permission.create({ role_idrole: role.idrole, module: 'STAGE', action: 'ATTESTER' });
  const agent = await Agent.create({ nom: 'RH', prenom: 'Christine', matricule: `M${role.idrole}`, email: `rh${role.idrole}@sonabhy.bf`, direction_iddirection: directionId });
  if (directionId) await AgentDirection.create({ agent_idagents: agent.idagents, direction_iddirection: directionId });
  return { id: 100 + role.idrole, agentId: agent.idagents, role: role.accronyme, roles: [role.accronyme], roleIds: [role.idrole] };
};

const creerStage = (overrides = {}) => Stage.create({
  candidats_idcandidats: candidat.idcandidats, typeStage: 'SOUTENANCE', domaineStage: 'Développement web', dureeStage: 3,
  dateDebutSouhaitee: '2099-01-04', direction_iddirection: direction.iddirection, statusStage: 'PROGRAMMATION_EN_COURS', ...overrides,
});

const preparer = (user = rh, stageId = stage.idstage) => service.preparer({
  user, auteur: 'christine', typeDocument: 'CONVENTION', stageId, champs: CHAMPS,
});

const jusquAuDrh = async () => {
  const document = await preparer();
  await service.deposerSignature({ id: document.id, candidatId: candidat.idcandidats, fichier: PNG });
  await service.verifier({ id: document.id, user: rh, auteur: 'christine', accepter: true });
  return document;
};

beforeEach(async () => {
  await resetDb();
  jest.clearAllMocks();
  let n = 0;
  fileStorage.saveFile.mockImplementation((b, nom, dossier) => `uploads/${dossier}/${++n}.bin`);
  direction = await Direction.create({ nom: 'Direction des Systèmes', accronyme: 'DSI' });
  candidat = await creerCandidat();
  stage = await creerStage();
  rh = await creerRh(true);

  const roleDrh = await Role.create({ accronyme: 'DRH', description: 'DRH' });
  const vue = await drhService.creerCompteTitulaire({
    nom: 'OUATTARA', prenom: 'Soma', email: 'drh@sonabhy.bf', titre: 'Chevalier', username: 'drh', motDePasse: 'P@ssw0rd1', auteur: 'admin',
  });
  expect(vue.titulaire.username).toBe('drh');
  const compte = await User.findOne({ where: { username: 'drh' } });
  expect(compte.role_idrole).toBe(roleDrh.idrole);
  drh = { id: compte.idusers, role: 'DRH', roles: ['DRH'], roleIds: [roleDrh.idrole] };
  await drhService.deposerImage({ type: 'SIGNATURE', fichier: PNG, userId: drh.id, auteur: 'drh' });
  await drhService.deposerImage({ type: 'CACHET', fichier: PNG, userId: drh.id, auteur: 'drh' });
});

describe('préparation', () => {
  test('refusée avant l\'approbation', async () => {
    const enAttente = await creerStage({ statusStage: 'EN_ATTENTE' });
    await expect(preparer(rh, enAttente.idstage)).rejects.toThrow(/approuvée/);
  });

  test('tous les champs de la maquette sont demandés', async () => {
    await expect(service.preparer({
      user: rh, auteur: 'c', typeDocument: 'CONVENTION', stageId: stage.idstage, champs: { ...CHAMPS, fonctionMaitre: '' },
    })).rejects.toThrow(/requis/);
  });

  test('un seul document actif par dossier', async () => {
    await preparer();
    await expect(preparer()).rejects.toThrow(/déjà dans le circuit/);
  });

  test('réservée aux agents RH : VALIDER / ATTESTER sur un rôle ordinaire ne donne aucun accès, même dans sa direction', async () => {
    const approbateur = await creerRh(false, direction.iddirection);
    await expect(preparer(approbateur)).rejects.toThrow(/droits/);
    const document = await preparer(rh);
    expect(document.statut).toBe('SIGNATURE_CANDIDAT');
    expect(await service.listerPourAgent({ user: approbateur })).toEqual({ aPreparer: [], documents: [] });
    await expect(service.apercu({ id: document.id, user: approbateur })).rejects.toThrow('Document introuvable');
  });
});

describe('signature du candidat', () => {
  test('photo jointe : passe à la vérification', async () => {
    const document = await preparer();
    await service.deposerSignature({ id: document.id, candidatId: candidat.idcandidats, fichier: PNG });
    expect((await DocumentGenere.findByPk(document.id)).statut).toBe('VERIFICATION_RH');
  });

  test('un autre candidat ne peut pas joindre, et ne sait pas que le document existe', async () => {
    const document = await preparer();
    await expect(service.deposerSignature({ id: document.id, candidatId: 99999, fichier: PNG })).rejects.toThrow('Document introuvable');
  });

  test('seul un PNG est accepté', async () => {
    const document = await preparer();
    await expect(service.deposerSignature({ id: document.id, candidatId: candidat.idcandidats, fichier: { buffer: Buffer.from('<svg>') } }))
      .rejects.toThrow(/PNG/);
  });

  test('photo refusée : motif obligatoire, photo effacée, le candidat recommence', async () => {
    const document = await preparer();
    await service.deposerSignature({ id: document.id, candidatId: candidat.idcandidats, fichier: PNG });
    await expect(service.verifier({ id: document.id, user: rh, auteur: 'c', accepter: false })).rejects.toThrow(/motif/);
    await service.verifier({ id: document.id, user: rh, auteur: 'c', accepter: false, motif: 'Floue' });

    const relu = await DocumentGenere.findByPk(document.id);
    expect(relu).toMatchObject({ statut: 'SIGNATURE_CANDIDAT', motifRetour: 'Floue', signatureCandidat_path: null });
    expect(fileStorage.deleteFile).toHaveBeenCalled();
  });
});

describe('signature du DRH', () => {
  test('stage futur : Accepté, numéro du mois de début, photo effacée', async () => {
    const document = await jusquAuDrh();
    await service.signer({ id: document.id, user: drh, auteur: 'drh' });

    const relu = await DocumentGenere.findByPk(document.id);
    expect(relu.statut).toBe('SIGNE');
    expect(relu.signatureCandidat_path).toBeNull();
    const final = await DocumentStage.findByPk(relu.document_iddocument);
    expect(final).toMatchObject({ typeDocument: 'CONVENTION', numeroConvention: '99-01001' });
    expect(final.document_path).toContain('conventions/stages');
    await stage.reload();
    expect(stage).toMatchObject({ statusStage: 'ACCEPTE', dateDebutEffective: '2099-01-04', nomMaitreStage: 'Paul SAWADOGO' });
    expect(pdf.genererConvention.mock.calls[0][0].signataire).toMatchObject({ nom: 'Soma OUATTARA', interim: false });
  });

  test('date de début atteinte : En cours', async () => {
    const document = await service.preparer({
      user: rh, auteur: 'c', typeDocument: 'CONVENTION', stageId: stage.idstage, champs: { ...CHAMPS, dateDebut: '2020-01-01' },
    });
    await service.deposerSignature({ id: document.id, candidatId: candidat.idcandidats, fichier: PNG });
    await service.verifier({ id: document.id, user: rh, auteur: 'c', accepter: true });
    await service.signer({ id: document.id, user: drh, auteur: 'drh' });
    await stage.reload();
    expect(stage.statusStage).toBe('EN_COURS');
  });

  test('impossible avant la vérification, et par un autre utilisateur', async () => {
    const document = await preparer();
    await expect(service.signer({ id: document.id, user: drh, auteur: 'drh' })).rejects.toThrow(/n'attend pas/);
    await expect(service.signer({ id: document.id, user: rh, auteur: 'c' })).rejects.toThrow(/signataire en fonction/);
  });

  test('sans signature déposée, le DRH ne signe pas', async () => {
    const document = await jusquAuDrh();
    await ProfilDrh.update({ signature_path: null }, { where: { id: 1 } });
    await expect(service.signer({ id: document.id, user: drh, auteur: 'drh' })).rejects.toThrow(/Déposez/);
  });

  test('échec à l\'écriture : tout est annulé et le fichier supprimé', async () => {
    const document = await jusquAuDrh();
    const create = jest.spyOn(DocumentStage, 'create').mockRejectedValueOnce(new Error('panne'));
    await expect(service.signer({ id: document.id, user: drh, auteur: 'drh' })).rejects.toThrow('panne');
    create.mockRestore();

    expect((await DocumentGenere.findByPk(document.id)).statut).toBe('SIGNATURE_DRH');
    expect(fileStorage.deleteFile).toHaveBeenCalledWith(expect.stringContaining('conventions/stages'));
    await stage.reload();
    expect(stage.statusStage).toBe('PROGRAMMATION_EN_COURS');
  });

  test('renvoi puis correction : la convention repart chez le candidat', async () => {
    const document = await jusquAuDrh();
    await service.retourner({ id: document.id, user: drh, auteur: 'drh', motif: 'Fonction erronée' });
    expect((await DocumentGenere.findByPk(document.id)).statut).toBe('A_CORRIGER');

    await service.corriger({ id: document.id, user: rh, auteur: 'c', champs: { ...CHAMPS, fonctionMaitre: 'Directeur' } });
    expect(await DocumentGenere.findByPk(document.id)).toMatchObject({
      statut: 'SIGNATURE_CANDIDAT', fonctionMaitre: 'Directeur', signatureCandidat_path: null, motifRetour: null,
    });
  });

  test('renouvellement : convention rangée à part, renouvellement accepté', async () => {
    const parent = await creerStage({ statusStage: 'EN_COURS', dateFinEffective: '2098-12-31' });
    const enfant = await creerStage({ stage_parent_idstage: parent.idstage, estRenouvellement: 1 });
    const renouvellement = await RenouvellementStage.create({
      stage_actuel_idstage: parent.idstage, stage_nouveau_idstage: enfant.idstage, dureeDemandee: 3,
      dateRenouvellement: new Date(), statusRenouvellement: 'PROGRAMMATION_EN_COURS',
    });
    const document = await service.preparer({
      user: rh, auteur: 'c', typeDocument: 'CONVENTION', stageId: enfant.idstage, champs: { ...CHAMPS, dateDebut: undefined },
    });
    expect(document.dateDebut).toBe('2099-01-01');

    await service.deposerSignature({ id: document.id, candidatId: candidat.idcandidats, fichier: PNG });
    await service.verifier({ id: document.id, user: rh, auteur: 'c', accepter: true });
    await service.signer({ id: document.id, user: drh, auteur: 'drh' });

    await renouvellement.reload();
    expect(renouvellement.statusRenouvellement).toBe('ACCEPTE');
    const final = await DocumentStage.findOne({ where: { stage_idstage: enfant.idstage, typeDocument: 'CONVENTION' } });
    expect(final.document_path).toContain('conventions/renouvellements');
  });
});

describe('attestation', () => {
  const avecRapport = async () => {
    const termine = await creerStage({
      statusStage: 'TERMINE', dateDebutEffective: '2026-01-01', dateFinEffective: '2026-03-31',
    });
    const rapport = await RapportStage.create({
      stage_idstage: termine.idstage, titreRapport: 'Rapport', natureRapport: 'FIN_STAGE', rapportPdf_path: 'uploads/rapports/r.pdf', rapportPdf_filename: 'r.pdf',
      statusRapport: 'VALIDE', dateSoumission: new Date(),
    });
    return { termine, rapport };
  };

  test('préparée puis signée sans passer par le candidat', async () => {
    const { termine, rapport } = await avecRapport();
    const document = await service.preparer({
      user: rh, auteur: 'c', typeDocument: 'ATTESTATION', stageId: termine.idstage, rapportId: rapport.idrapport, champs: { numeroAttestation: '124' },
    });
    expect(document.statut).toBe('SIGNATURE_DRH');
    await service.signer({ id: document.id, user: drh, auteur: 'drh' });

    const final = await DocumentStage.findOne({ where: { rapport_idrapport: rapport.idrapport } });
    expect(final).toMatchObject({ typeDocument: 'ATTESTATION', numeroAttestation: '124', numeroConvention: null });
    expect(final.document_path).toContain('attestations');
  });

  test('numéro obligatoire', async () => {
    const { termine, rapport } = await avecRapport();
    await expect(service.preparer({
      user: rh, auteur: 'c', typeDocument: 'ATTESTATION', stageId: termine.idstage, rapportId: rapport.idrapport,
    })).rejects.toThrow(/Numéro/);
  });
});

describe('mode manuel et intérim', () => {
  test('une convention jointe à la main sort le dossier du circuit', async () => {
    const document = await preparer();
    await service.deposerSignature({ id: document.id, candidatId: candidat.idcandidats, fichier: PNG });
    await stageService.createDocumentStage(null, {
      stage_idstage: stage.idstage, typeDocument: 'CONVENTION', dateEmission: '2026-12-20',
    }, { buffer: Buffer.from('pdf'), originalname: 'c.pdf', size: 3 }, { isSystemRole: true, isAdmin: true });

    expect(await DocumentGenere.findByPk(document.id)).toMatchObject({ statut: 'ANNULE', signatureCandidat_path: null });
  });

  test('pendant un intérim, le titulaire ne signe plus', async () => {
    const document = await jusquAuDrh();
    const role = await Role.create({ accronyme: 'AGENT', description: 'Agent' });
    const agent = await Agent.create({ nom: 'INTERIM', prenom: 'Awa', matricule: 'I1', email: 'i@sonabhy.bf' });
    const jour = new Date().toISOString().slice(0, 10);
    await drhService.nommerInterim({ agentId: agent.idagents, dateDebut: jour, dateFin: jour, auteur: 'admin', parAdmin: true });
    await expect(service.signer({ id: document.id, user: drh, auteur: 'drh' })).rejects.toThrow(/signataire en fonction/);

    const interimaire = { id: 500, agentId: agent.idagents, role: 'AGENT', roles: ['AGENT'], roleIds: [role.idrole] };
    await drhService.deposerImage({ type: 'SIGNATURE', fichier: PNG, agentId: agent.idagents, userId: 500, auteur: 'i' });
    await service.signer({ id: document.id, user: interimaire, auteur: 'i' });
    expect(pdf.genererConvention.mock.calls.at(-1)[0].signataire).toMatchObject({ nom: 'Awa INTERIM', interim: true });
  });

  test('le titulaire consulte pendant l\'intérim : la liste reste accessible', async () => {
    const liste = await service.listerPourDrh({ user: drh });
    expect(liste.estSignataireActif).toBe(true);
    await expect(service.listerPourDrh({ user: rh })).rejects.toThrow(/Réservé/);
  });
});

describe('listes et lecture', () => {
  test('l\'agent RH voit les dossiers à préparer de tous les types', async () => {
    const { aPreparer } = await service.listerPourAgent({ user: rh });
    expect(aPreparer.map((d) => d.stageId)).toContain(stage.idstage);
  });

  test('admin : accès global', async () => {
    const { aPreparer } = await service.listerPourAgent({ user: admin });
    expect(aPreparer.length).toBeGreaterThan(0);
  });

  test('le projet n\'est lisible que par le candidat concerné et les gestionnaires', async () => {
    const document = await preparer();
    await expect(service.apercu({ id: document.id, user: { id: 7, candidatId: candidat.idcandidats, roles: ['CANDIDAT'], roleIds: [] } }))
      .resolves.toBeInstanceOf(Buffer);
    await expect(service.apercu({ id: document.id, user: { id: 8, candidatId: 99999, roles: ['CANDIDAT'], roleIds: [] } }))
      .rejects.toThrow('Document introuvable');
  });
});

describe('compte DRH', () => {
  test('un nouveau compte supprime le précédent et efface sa signature, pas le cachet', async () => {
    await drhService.creerCompteTitulaire({
      nom: 'NOUVEAU', prenom: 'Drh', email: 'n@sonabhy.bf', username: 'drh2', motDePasse: 'P@ssw0rd1', auteur: 'admin',
    });
    expect((await User.findByPk(drh.id)).del).toBeTruthy();
    const profil = await ProfilDrh.findByPk(1);
    expect(profil.signature_path).toBeNull();
    expect(profil.cachet_path).not.toBeNull();
  });

  test('un compte DRH n\'a aucun profil agent et voit son état', async () => {
    const etat = await drhService.getEtat({ userId: drh.id });
    expect(etat).toMatchObject({ estTitulaire: true, nom: 'OUATTARA', etapesRequises: [] });
  });
});
