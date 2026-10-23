// Profil DRH : unicité du titulaire, signature et cachet, intérim (période, chevauchement, signataire actif).
jest.mock('../../utils/fileStorage.util', () => ({
  saveFile: jest.fn(),
  readFile: jest.fn(() => Buffer.from('png')),
  deleteFile: jest.fn(),
}));

const { resetDb } = require('../../__tests__/helpers/testDb');
const { Agent, User, Role, ProfilDrh } = require('../../models');
const fileStorage = require('../../utils/fileStorage.util');
const drhService = require('../drh.service');

const PNG = { buffer: Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(20)]) };
const jour = (decalage = 0) => new Date(Date.now() + decalage * 86400000).toISOString().slice(0, 10);

let role;
let compteur = 0;
const creerAgent = async () => {
  compteur += 1;
  const agent = await Agent.create({ nom: `NOM${compteur}`, prenom: 'Test', matricule: `M${compteur}`, email: `a${compteur}@sonabhy.bf` });
  const user = await User.create({ username: `AGENT${compteur}`, password: 'P@ssw0rd1', role_idrole: role.idrole });
  return { agent, user };
};
const admin = { auteur: 'admin', auteurAgentId: null };

beforeEach(async () => {
  await resetDb();
  role = await Role.create({ accronyme: 'APPROBATION_STG', description: 'Approbateur' });
  jest.clearAllMocks();
  let n = 0;
  fileStorage.saveFile.mockImplementation(() => `uploads/signatures-drh/test-${++n}.png`);
});

describe('profil DRH — titulaire', () => {
  test('un agent sans profil n\'a pas d\'état DRH', async () => {
    const { agent } = await creerAgent();
    expect(await drhService.getEtatAgent(agent.idagents)).toBeNull();
  });

  test('le titulaire doit déposer signature et cachet ; ensuite plus aucune étape', async () => {
    const { agent, user } = await creerAgent();
    await drhService.nommerTitulaire({ agentId: agent.idagents, ...admin });

    let etat = await drhService.getEtatAgent(agent.idagents);
    expect(etat).toMatchObject({ estTitulaire: true, estSignataireActif: true, etapesRequises: ['SIGNATURE', 'CACHET'] });

    await drhService.deposerImage({ type: 'SIGNATURE', fichier: PNG, agentId: agent.idagents, userId: user.idusers, auteur: 'drh' });
    etat = await drhService.deposerImage({ type: 'CACHET', fichier: PNG, agentId: agent.idagents, userId: user.idusers, auteur: 'drh' });
    expect(etat.etapesRequises).toEqual([]);
  });

  test('le profil est unique : le nommer sur un autre agent le retire du premier et efface sa signature, pas le cachet', async () => {
    const a = await creerAgent();
    const b = await creerAgent();
    await drhService.nommerTitulaire({ agentId: a.agent.idagents, ...admin });
    await drhService.deposerImage({ type: 'SIGNATURE', fichier: PNG, agentId: a.agent.idagents, userId: a.user.idusers, auteur: 'a' });
    await drhService.deposerImage({ type: 'CACHET', fichier: PNG, agentId: a.agent.idagents, userId: a.user.idusers, auteur: 'a' });

    await drhService.nommerTitulaire({ agentId: b.agent.idagents, ...admin });

    expect(await drhService.getEtatAgent(a.agent.idagents)).toBeNull();
    expect((await drhService.getEtatAgent(b.agent.idagents)).etapesRequises).toEqual(['SIGNATURE']);
    expect(fileStorage.deleteFile).toHaveBeenCalledWith('uploads/signatures-drh/test-1.png');
    expect((await ProfilDrh.findByPk(1)).cachet_path).toBe('uploads/signatures-drh/test-2.png');
  });

  test('refuse un fichier qui n\'est pas un PNG, et un agent sans profil', async () => {
    const { agent, user } = await creerAgent();
    await expect(drhService.deposerImage({ type: 'SIGNATURE', fichier: PNG, agentId: agent.idagents, userId: user.idusers }))
      .rejects.toThrow('Réservé au DRH');
    await drhService.nommerTitulaire({ agentId: agent.idagents, ...admin });
    await expect(drhService.deposerImage({ type: 'SIGNATURE', fichier: { buffer: Buffer.from('%PDF-1.4') }, agentId: agent.idagents, userId: user.idusers }))
      .rejects.toThrow('PNG');
  });

  test('remplacer une image déjà déposée demande le mot de passe', async () => {
    const { agent, user } = await creerAgent();
    await drhService.nommerTitulaire({ agentId: agent.idagents, ...admin });
    await drhService.deposerImage({ type: 'SIGNATURE', fichier: PNG, agentId: agent.idagents, userId: user.idusers, auteur: 'drh' });

    await expect(drhService.deposerImage({ type: 'SIGNATURE', fichier: PNG, agentId: agent.idagents, userId: user.idusers, motDePasse: 'faux' }))
      .rejects.toThrow('Mot de passe incorrect');
    await drhService.deposerImage({ type: 'SIGNATURE', fichier: PNG, agentId: agent.idagents, userId: user.idusers, motDePasse: 'P@ssw0rd1', auteur: 'drh' });
    expect(fileStorage.deleteFile).toHaveBeenCalledWith('uploads/signatures-drh/test-1.png');
  });
});

describe('profil DRH — intérim', () => {
  let drh;
  let interimaire;
  beforeEach(async () => {
    drh = await creerAgent();
    interimaire = await creerAgent();
    await drhService.nommerTitulaire({ agentId: drh.agent.idagents, ...admin });
    await drhService.deposerImage({ type: 'SIGNATURE', fichier: PNG, agentId: drh.agent.idagents, userId: drh.user.idusers, auteur: 'drh' });
    await drhService.deposerImage({ type: 'CACHET', fichier: PNG, agentId: drh.agent.idagents, userId: drh.user.idusers, auteur: 'drh' });
  });

  test('pendant l\'intérim, seul l\'intérimaire signe (sa signature + le cachet de la DRH)', async () => {
    await drhService.nommerInterim({ agentId: interimaire.agent.idagents, dateDebut: jour(0), dateFin: jour(5), auteur: 'drh', auteurAgentId: drh.agent.idagents });

    const etatInterim = await drhService.getEtatAgent(interimaire.agent.idagents);
    expect(etatInterim).toMatchObject({ estTitulaire: false, estSignataireActif: true, etapesRequises: ['SIGNATURE'] });
    expect((await drhService.getEtatAgent(drh.agent.idagents)).estSignataireActif).toBe(false);

    await drhService.deposerImage({ type: 'SIGNATURE', fichier: PNG, agentId: interimaire.agent.idagents, userId: interimaire.user.idusers, auteur: 'interim' });
    const signataire = await drhService.getSignataireActif();
    expect(signataire).toMatchObject({ type: 'INTERIM', agentId: interimaire.agent.idagents, cachet_path: 'uploads/signatures-drh/test-2.png' });
    // L'intérimaire ne peut pas remplacer le cachet de la DRH
    await expect(drhService.deposerImage({ type: 'CACHET', fichier: PNG, agentId: interimaire.agent.idagents, userId: interimaire.user.idusers }))
      .rejects.toThrow('Seul le DRH titulaire');
  });

  test('un intérim à venir ne donne encore aucun droit ; le titulaire reste signataire', async () => {
    await drhService.nommerInterim({ agentId: interimaire.agent.idagents, dateDebut: jour(3), dateFin: jour(6), ...admin, parAdmin: true });
    expect(await drhService.getEtatAgent(interimaire.agent.idagents)).toBeNull();
    expect((await drhService.getSignataireActif()).type).toBe('TITULAIRE');
  });

  test('refuse les périodes qui se chevauchent, une date passée, le titulaire comme intérimaire', async () => {
    await drhService.nommerInterim({ agentId: interimaire.agent.idagents, dateDebut: jour(1), dateFin: jour(10), ...admin, parAdmin: true });
    const autre = await creerAgent();
    await expect(drhService.nommerInterim({ agentId: autre.agent.idagents, dateDebut: jour(5), dateFin: jour(15), ...admin, parAdmin: true }))
      .rejects.toThrow('Un intérim existe déjà');
    await expect(drhService.nommerInterim({ agentId: autre.agent.idagents, dateDebut: jour(-1), dateFin: jour(0), ...admin, parAdmin: true }))
      .rejects.toThrow('passée');
    await expect(drhService.nommerInterim({ agentId: drh.agent.idagents, dateDebut: jour(20), dateFin: jour(25), ...admin, parAdmin: true }))
      .rejects.toThrow('propre intérimaire');
  });

  test('seul le titulaire (ou l\'admin) nomme et arrête un intérim ; arrêté, le titulaire reprend', async () => {
    await expect(drhService.nommerInterim({ agentId: interimaire.agent.idagents, dateDebut: jour(0), dateFin: jour(2), auteur: 'x', auteurAgentId: interimaire.agent.idagents }))
      .rejects.toThrow('Seul le DRH titulaire');
    const vue = await drhService.nommerInterim({ agentId: interimaire.agent.idagents, dateDebut: jour(0), dateFin: jour(2), auteur: 'drh', auteurAgentId: drh.agent.idagents });
    expect(vue.interims[0].statut).toBe('EN_COURS');

    await drhService.arreterInterim({ id: vue.interims[0].id, auteur: 'drh', auteurAgentId: drh.agent.idagents });
    expect(await drhService.getEtatAgent(interimaire.agent.idagents)).toBeNull();
    expect((await drhService.getSignataireActif()).type).toBe('TITULAIRE');
  });

  test('un intérimaire en cours ne peut pas être nommé titulaire sans arrêter son intérim', async () => {
    await drhService.nommerInterim({ agentId: interimaire.agent.idagents, dateDebut: jour(0), dateFin: jour(2), ...admin, parAdmin: true });
    await expect(drhService.nommerTitulaire({ agentId: interimaire.agent.idagents, ...admin })).rejects.toThrow('arrêtez d\'abord');
  });
});
