// Profil DRH : compte dédié du titulaire, signature et cachet, intérim (période, chevauchement, signataire actif).
jest.mock('../../utils/fileStorage.util', () => ({
  saveFile: jest.fn(),
  readFile: jest.fn(() => Buffer.from('png')),
  deleteFile: jest.fn(),
}));

const { resetDb } = require('../../__tests__/helpers/testDb');
const { Agent, User, UserAgent, Role, ProfilDrh } = require('../../models');
const fileStorage = require('../../utils/fileStorage.util');
const drhService = require('../drh.service');
const userService = require('../user.service');

const PNG = { buffer: Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(20)]) };
const MOT_DE_PASSE = 'P@ssw0rd1';
const jour = (decalage = 0) => new Date(Date.now() + decalage * 86400000).toISOString().slice(0, 10);

let role;
let compteur = 0;
const creerAgent = async () => {
  compteur += 1;
  const agent = await Agent.create({ nom: `NOM${compteur}`, prenom: 'Test', matricule: `M${compteur}`, email: `a${compteur}@sonabhy.bf` });
  const user = await User.create({ username: `AGENT${compteur}`, password: MOT_DE_PASSE, role_idrole: role.idrole });
  return { agent, user };
};
const creerTitulaire = async () => {
  compteur += 1;
  const username = `drh${compteur}`;
  await drhService.creerCompteTitulaire({
    nom: 'OUATTARA', prenom: 'Soma', email: `drh${compteur}@sonabhy.bf`, titre: 'Chevalier', username, motDePasse: MOT_DE_PASSE, auteur: 'admin',
  });
  return User.findOne({ where: { username } });
};
const admin = { auteur: 'admin', auteurAgentId: null };

beforeEach(async () => {
  await resetDb();
  role = await Role.create({ accronyme: 'APPROBATION_STG', description: 'Approbateur' });
  await Role.create({ accronyme: 'DRH', description: 'DRH' });
  jest.clearAllMocks();
  let n = 0;
  fileStorage.saveFile.mockImplementation(() => `uploads/signatures-drh/test-${++n}.png`);
});

describe('profil DRH — titulaire', () => {
  test('un agent sans profil n\'a pas d\'état DRH', async () => {
    const { agent, user } = await creerAgent();
    expect(await drhService.getEtat({ userId: user.idusers, agentId: agent.idagents })).toBeNull();
  });

  test('le compte créé a le rôle DRH, sans profil agent ; il dépose signature et cachet', async () => {
    const compte = await creerTitulaire();
    expect((await Role.findByPk(compte.role_idrole)).accronyme).toBe('DRH');

    let etat = await drhService.getEtat({ userId: compte.idusers });
    expect(etat).toMatchObject({ estTitulaire: true, estSignataireActif: true, etapesRequises: ['SIGNATURE', 'CACHET'], nom: 'OUATTARA' });

    await drhService.deposerImage({ type: 'SIGNATURE', fichier: PNG, userId: compte.idusers, auteur: 'drh' });
    etat = await drhService.deposerImage({ type: 'CACHET', fichier: PNG, userId: compte.idusers, auteur: 'drh' });
    expect(etat.etapesRequises).toEqual([]);
  });

  test('un nouveau titulaire supprime l\'ancien compte et sa signature, pas le cachet', async () => {
    const ancien = await creerTitulaire();
    await drhService.deposerImage({ type: 'SIGNATURE', fichier: PNG, userId: ancien.idusers, auteur: 'a' });
    await drhService.deposerImage({ type: 'CACHET', fichier: PNG, userId: ancien.idusers, auteur: 'a' });

    const nouveau = await creerTitulaire();

    expect((await User.findByPk(ancien.idusers)).del).toBeTruthy();
    expect(await drhService.getEtat({ userId: ancien.idusers })).toBeNull();
    expect((await drhService.getEtat({ userId: nouveau.idusers })).etapesRequises).toEqual(['SIGNATURE']);
    expect(fileStorage.deleteFile).toHaveBeenCalledWith('uploads/signatures-drh/test-1.png');
    expect((await ProfilDrh.findByPk(1)).cachet_path).toBe('uploads/signatures-drh/test-2.png');
  });

  test('retirer le titulaire supprime son compte', async () => {
    const compte = await creerTitulaire();
    const vue = await drhService.retirerTitulaire(admin);
    expect(vue.titulaire).toBeNull();
    expect((await User.findByPk(compte.idusers)).del).toBeTruthy();
  });

  test('refuse un nom d\'utilisateur déjà pris, même celui d\'un compte supprimé', async () => {
    const compte = await creerTitulaire();
    await drhService.retirerTitulaire(admin);
    await expect(drhService.creerCompteTitulaire({
      nom: 'A', prenom: 'B', email: 'c@sonabhy.bf', username: compte.username, motDePasse: MOT_DE_PASSE, auteur: 'admin',
    })).rejects.toThrow('déjà utilisé');
  });

  test('modifier l\'identité garde la signature', async () => {
    const compte = await creerTitulaire();
    await drhService.deposerImage({ type: 'SIGNATURE', fichier: PNG, userId: compte.idusers, auteur: 'a' });
    const vue = await drhService.modifierIdentite({ nom: 'OUATTARA', prenom: 'Soma', email: 'x@sonabhy.bf', titre: 'Officier', ...admin });
    expect(vue.titulaire.titre).toBe('Officier');
    expect((await ProfilDrh.findByPk(1)).signature_path).not.toBeNull();
  });

  test('refuse un fichier qui n\'est pas un PNG, et un agent sans profil', async () => {
    const { agent, user } = await creerAgent();
    await expect(drhService.deposerImage({ type: 'SIGNATURE', fichier: PNG, agentId: agent.idagents, userId: user.idusers }))
      .rejects.toThrow('Réservé au DRH');
    const compte = await creerTitulaire();
    await expect(drhService.deposerImage({ type: 'SIGNATURE', fichier: { buffer: Buffer.from('%PDF-1.4') }, userId: compte.idusers }))
      .rejects.toThrow('PNG');
  });

  test('remplacer une image déjà déposée demande le mot de passe', async () => {
    const compte = await creerTitulaire();
    await drhService.deposerImage({ type: 'SIGNATURE', fichier: PNG, userId: compte.idusers, auteur: 'drh' });

    await expect(drhService.deposerImage({ type: 'SIGNATURE', fichier: PNG, userId: compte.idusers, motDePasse: 'faux' }))
      .rejects.toThrow('Mot de passe incorrect');
    await drhService.deposerImage({ type: 'SIGNATURE', fichier: PNG, userId: compte.idusers, motDePasse: MOT_DE_PASSE, auteur: 'drh' });
    expect(fileStorage.deleteFile).toHaveBeenCalledWith('uploads/signatures-drh/test-1.png');
  });
});

describe('profil DRH — suppression d\'une image', () => {
  const deposer = async () => {
    const compte = await creerTitulaire();
    await drhService.deposerImage({ type: 'SIGNATURE', fichier: PNG, userId: compte.idusers, auteur: 'drh' });
    await drhService.deposerImage({ type: 'CACHET', fichier: PNG, userId: compte.idusers, auteur: 'drh' });
    return compte;
  };

  test('le titulaire supprime avec son mot de passe ; l\'image est redemandée', async () => {
    const compte = await deposer();
    await expect(drhService.supprimerImage({ type: 'CACHET', userId: compte.idusers, motDePasse: 'faux' })).rejects.toThrow('Mot de passe incorrect');
    expect((await ProfilDrh.findByPk(1)).cachet_path).not.toBeNull();

    const etat = await drhService.supprimerImage({ type: 'CACHET', userId: compte.idusers, motDePasse: MOT_DE_PASSE, auteur: 'drh' });
    expect(etat.etapesRequises).toEqual(['CACHET']);
    expect(fileStorage.deleteFile).toHaveBeenCalledWith('uploads/signatures-drh/test-2.png');
    await expect(drhService.supprimerImage({ type: 'CACHET', userId: compte.idusers, motDePasse: MOT_DE_PASSE })).rejects.toThrow('Aucune image');
  });

  test('l\'admin supprime sans mot de passe ; un autre utilisateur ne peut pas', async () => {
    await deposer();
    const { agent, user } = await creerAgent();
    await expect(drhService.supprimerImage({ type: 'SIGNATURE', userId: user.idusers, agentId: agent.idagents, motDePasse: MOT_DE_PASSE })).rejects.toThrow('Réservé au DRH');
    const vue = await drhService.supprimerImage({ type: 'SIGNATURE', parAdmin: true, auteur: 'admin' });
    expect(vue.signatureDeposeeLe).toBeNull();
    expect(vue.cachetDeposeLe).not.toBeNull();
  });

  test('l\'intérimaire supprime sa signature, pas celle du titulaire ni le cachet', async () => {
    await deposer();
    const { agent, user } = await creerAgent();
    await drhService.nommerInterim({ agentId: agent.idagents, dateDebut: jour(), dateFin: jour(3), parAdmin: true, ...admin });
    const lui = { userId: user.idusers, agentId: agent.idagents, motDePasse: MOT_DE_PASSE, auteur: 'i' };
    await drhService.deposerImage({ type: 'SIGNATURE', fichier: PNG, ...lui });
    await expect(drhService.supprimerImage({ type: 'CACHET', ...lui })).rejects.toThrow('Seul le DRH titulaire');
    expect((await drhService.supprimerImage({ type: 'SIGNATURE', ...lui })).etapesRequises).toEqual(['SIGNATURE']);
    expect((await ProfilDrh.findByPk(1)).signature_path).not.toBeNull();
  });
});

describe('profil DRH — agent existant', () => {
  const creerAgentLie = async (options = {}) => {
    const lie = await creerAgent();
    await UserAgent.create({ users_idusers: lie.user.idusers, agents_idagents: lie.agent.idagents });
    if (Object.keys(options).length) await lie.agent.update(options);
    return lie;
  };
  const etatDe = ({ agent, user }) => drhService.getEtat({ userId: user.idusers, agentId: agent.idagents });

  test('un agent nommé garde son compte et son rôle, et devient signataire', async () => {
    const dedie = await creerTitulaire();
    const choisi = await creerAgentLie();
    const vue = await drhService.nommerTitulaireExistant({ agentId: choisi.agent.idagents, titre: 'Officier', ...admin });

    expect(vue.titulaire).toMatchObject({ nom: choisi.agent.nom, titre: 'Officier', compteAgent: true });
    expect(await etatDe(choisi)).toMatchObject({ estTitulaire: true, estSignataireActif: true, etapesRequises: ['SIGNATURE', 'CACHET'] });
    expect((await User.findByPk(choisi.user.idusers)).role_idrole).toBe(role.idrole);
    expect((await User.findByPk(dedie.idusers)).del).toBeTruthy(); // le compte dédié, lui, est supprimé
  });

  test('remplacé ou retiré, l\'agent garde son compte et perd seulement le profil DRH', async () => {
    const premier = await creerAgentLie();
    const second = await creerAgentLie();
    await drhService.nommerTitulaireExistant({ agentId: premier.agent.idagents, ...admin });
    await drhService.deposerImage({ type: 'SIGNATURE', fichier: PNG, userId: premier.user.idusers, agentId: premier.agent.idagents, auteur: 'a' });
    await drhService.nommerTitulaireExistant({ agentId: second.agent.idagents, ...admin });
    expect(await etatDe(premier)).toBeNull();
    expect((await ProfilDrh.findByPk(1)).signature_path).toBeNull();
    await drhService.retirerTitulaire(admin);
    expect(await etatDe(second)).toBeNull();
    for (const { user } of [premier, second]) expect((await User.findByPk(user.idusers)).del).toBeFalsy();
  });

  test('liste : ni administrateur, ni compte désactivé ou d\'intérim, ni agent sans compte, ni titulaire actuel', async () => {
    const ok = await creerAgentLie();
    const titulaire = await creerAgentLie();
    const desactive = await creerAgentLie({ actif: false });
    await creerAgentLie({ compteInterim: true });
    await creerAgent(); // sans compte lié
    const chef = await creerAgentLie();
    const roleAdmin = await Role.create({ accronyme: 'ADMIN', description: 'Admin' });
    await chef.user.update({ role_idrole: roleAdmin.idrole });
    await drhService.nommerTitulaireExistant({ agentId: titulaire.agent.idagents, ...admin });

    expect((await drhService.listerComptes()).map((c) => c.idagents)).toEqual([ok.agent.idagents]);
    for (const { agent } of [desactive, chef, titulaire]) {
      await expect(drhService.nommerTitulaireExistant({ agentId: agent.idagents, ...admin })).rejects.toThrow('Choisissez un agent actif');
    }
  });

  test('un intérimaire nommé titulaire : son intérim s\'arrête ; il ne peut pas être son propre intérimaire', async () => {
    await creerTitulaire();
    const choisi = await creerAgentLie();
    const periode = { agentId: choisi.agent.idagents, dateDebut: jour(0), dateFin: jour(5), ...admin, parAdmin: true };
    await drhService.nommerInterim(periode);
    const vue = await drhService.nommerTitulaireExistant({ agentId: choisi.agent.idagents, ...admin });
    expect(vue.interims[0].statut).toBe('ARRETE');
    expect((await drhService.getSignataireActif()).type).toBe('TITULAIRE');
    await expect(drhService.nommerInterim(periode)).rejects.toThrow('propre intérimaire');
  });

  test('l\'agent DRH titulaire ne peut être ni supprimé ni désactivé', async () => {
    const choisi = await creerAgentLie();
    await drhService.nommerTitulaireExistant({ agentId: choisi.agent.idagents, ...admin });
    await expect(userService.deleteAgent(choisi.agent.idagents, 'admin')).rejects.toThrow('DRH titulaire');
    await expect(userService.toggleAgentActif(choisi.agent.idagents, false)).rejects.toThrow('DRH titulaire');
    await drhService.retirerTitulaire(admin);
    await expect(userService.toggleAgentActif(choisi.agent.idagents, false)).resolves.toBeTruthy();
  });
});

describe('profil DRH — intérim', () => {
  let drh;
  let interimaire;
  const parDrh = () => ({ auteur: 'drh', auteurUserId: drh.idusers });
  const etatInterimaire = () => drhService.getEtat({ userId: interimaire.user.idusers, agentId: interimaire.agent.idagents });

  beforeEach(async () => {
    drh = await creerTitulaire();
    interimaire = await creerAgent();
    await drhService.deposerImage({ type: 'SIGNATURE', fichier: PNG, userId: drh.idusers, auteur: 'drh' });
    await drhService.deposerImage({ type: 'CACHET', fichier: PNG, userId: drh.idusers, auteur: 'drh' });
  });

  test('pendant l\'intérim, seul l\'intérimaire signe (sa signature + le cachet de la DRH)', async () => {
    await drhService.nommerInterim({ agentId: interimaire.agent.idagents, dateDebut: jour(0), dateFin: jour(5), ...parDrh() });

    expect(await etatInterimaire()).toMatchObject({ estTitulaire: false, estSignataireActif: true, etapesRequises: ['SIGNATURE'] });
    expect((await drhService.getEtat({ userId: drh.idusers })).estSignataireActif).toBe(false);

    await drhService.deposerImage({ type: 'SIGNATURE', fichier: PNG, agentId: interimaire.agent.idagents, userId: interimaire.user.idusers, auteur: 'interim' });
    const signataire = await drhService.getSignataireActif();
    expect(signataire).toMatchObject({ type: 'INTERIM', agentId: interimaire.agent.idagents, cachet_path: 'uploads/signatures-drh/test-2.png' });
    // L'intérimaire ne peut pas remplacer le cachet de la DRH
    await expect(drhService.deposerImage({ type: 'CACHET', fichier: PNG, agentId: interimaire.agent.idagents, userId: interimaire.user.idusers }))
      .rejects.toThrow('Seul le DRH titulaire');
  });

  test('un intérim à venir ne donne encore aucun droit ; le titulaire reste signataire', async () => {
    await drhService.nommerInterim({ agentId: interimaire.agent.idagents, dateDebut: jour(3), dateFin: jour(6), ...admin, parAdmin: true });
    expect(await etatInterimaire()).toBeNull();
    expect((await drhService.getSignataireActif()).type).toBe('TITULAIRE');
  });

  test('refuse les périodes qui se chevauchent et une date passée', async () => {
    await drhService.nommerInterim({ agentId: interimaire.agent.idagents, dateDebut: jour(1), dateFin: jour(10), ...admin, parAdmin: true });
    const autre = await creerAgent();
    await expect(drhService.nommerInterim({ agentId: autre.agent.idagents, dateDebut: jour(5), dateFin: jour(15), ...admin, parAdmin: true }))
      .rejects.toThrow('Un intérim existe déjà');
    await expect(drhService.nommerInterim({ agentId: autre.agent.idagents, dateDebut: jour(-1), dateFin: jour(0), ...admin, parAdmin: true }))
      .rejects.toThrow('passée');
  });

  test('seul le titulaire (ou l\'admin) nomme et arrête un intérim ; arrêté, le titulaire reprend', async () => {
    await expect(drhService.nommerInterim({ agentId: interimaire.agent.idagents, dateDebut: jour(0), dateFin: jour(2), auteur: 'x', auteurUserId: interimaire.user.idusers }))
      .rejects.toThrow('Seul le DRH titulaire');
    const vue = await drhService.nommerInterim({ agentId: interimaire.agent.idagents, dateDebut: jour(0), dateFin: jour(2), ...parDrh() });
    expect(vue.interims[0].statut).toBe('EN_COURS');

    await drhService.arreterInterim({ id: vue.interims[0].id, ...parDrh() });
    expect(await etatInterimaire()).toBeNull();
    expect((await drhService.getSignataireActif()).type).toBe('TITULAIRE');
  });
});
