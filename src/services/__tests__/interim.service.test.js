// Intérim des agents (2026-12-08) : pendant l'absence d'un titulaire, l'intérimaire reçoit ses rôles et directions ;
// compte dédié actif seulement pendant la période, agent existant qui garde ses droits propres, droits retirés à la fin,
// suivi des changements du titulaire, session coupée à la fin.
jest.mock('../email.service');
jest.mock('../notification.service');
jest.mock('../inapp.service');

const { resetDb } = require('../../__tests__/helpers/testDb');
const {
  Role, Direction, Service, DirectionService, Agent, User, UserAgent, UserRole, AgentDirection, InterimAgent, Notification,
} = require('../../models');
const inapp = require('../inapp.service');
const interimService = require('../interim.service');
const userService = require('../user.service');
const authService = require('../auth.service');

const decaler = (jours) => {
  const d = new Date();
  d.setDate(d.getDate() + jours);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};
const AUJOURDHUI = () => decaler(0);

let rApprob, rRh, rLecteur, rAdmin, d1, d2, d3;
let compteur = 0;

/** Agent + utilisateur : rôle principal, rôles additionnels, directions cochées (ou service). */
const creerAgent = async ({ principal, additionnels = [], directions = [], service = null, nom = 'Agent' }) => {
  compteur += 1;
  const agent = await Agent.create({
    nom, prenom: `P${compteur}`, matricule: `MAT-${compteur}`, email: `agent${compteur}@example.com`,
    service_idservice: service ? service.idservice : null,
    direction_iddirection: directions[0] ? directions[0].iddirection : null,
  });
  if (directions.length) {
    await AgentDirection.bulkCreate(directions.map((d) => ({ agent_idagents: agent.idagents, direction_iddirection: d.iddirection })));
  }
  const user = await User.create({ username: `user${compteur}`, password: 'MotDePasse#2026', role_idrole: principal.idrole });
  if (additionnels.length) {
    await UserRole.bulkCreate(additionnels.map((r) => ({ users_idusers: user.idusers, role_idrole: r.idrole })));
  }
  await UserAgent.create({ users_idusers: user.idusers, agents_idagents: agent.idagents });
  return { agent, user };
};

const rolesDe = async (userId) => {
  const user = await User.findByPk(userId);
  const add = await UserRole.findAll({ where: { users_idusers: userId } });
  return { principal: user.role_idrole, additionnels: add.map((r) => r.role_idrole).sort() };
};
const directionsDe = async (agentId) =>
  (await AgentDirection.findAll({ where: { agent_idagents: agentId } })).map((d) => d.direction_iddirection).sort();

const compte = (overrides = {}) => ({
  nom: 'Interim', prenom: 'Compte', matricule: 'INT-001', email: 'interim@example.com',
  username: 'interim.compte', password: 'Interim#2026', ...overrides,
});

beforeEach(async () => {
  await resetDb();
  jest.clearAllMocks();
  rApprob = await Role.create({ accronyme: 'APPROBATEUR', description: 'Approbateur' });
  rRh = await Role.create({ accronyme: 'AGENT_RH', description: 'Agent RH' });
  rLecteur = await Role.create({ accronyme: 'LECTEUR', description: 'Lecteur' });
  rAdmin = await Role.create({ accronyme: 'ADMIN', description: 'Administrateur' });
  d1 = await Direction.create({ nom: 'Direction 1', accronyme: 'D1' });
  d2 = await Direction.create({ nom: 'Direction 2', accronyme: 'D2' });
  d3 = await Direction.create({ nom: 'Direction 3', accronyme: 'D3' });
});

describe('compte dédié', () => {
  test('période à venir : compte créé désactivé, activé avec les droits du titulaire quand elle commence', async () => {
    const { agent: titulaire } = await creerAgent({ principal: rApprob, additionnels: [rRh], directions: [d2] });

    const it = await interimService.creer({
      mode: 'NOUVEAU_COMPTE', titulaire_idagents: titulaire.idagents, compte: compte(),
      dateDebut: decaler(2), dateFin: decaler(10), motif: 'Congé',
    }, 'admin');

    expect(it.statut).toBe('A_VENIR');
    expect(it.type).toBe('COMPTE_DEDIE');
    const dedie = await Agent.findByPk(it.interimaire_idagents);
    expect(dedie.compteInterim).toBeTruthy();
    expect(dedie.actif).toBeFalsy();

    // La période commence aujourd'hui
    await InterimAgent.update({ dateDebut: AUJOURDHUI() }, { where: { idinterim: it.idinterim } });
    await interimService.synchroniserTout();

    await dedie.reload();
    expect(dedie.actif).toBeTruthy();
    const ua = await UserAgent.findOne({ where: { agents_idagents: dedie.idagents } });
    expect(await rolesDe(ua.users_idusers)).toEqual({ principal: rApprob.idrole, additionnels: [rRh.idrole] });
    expect(await directionsDe(dedie.idagents)).toEqual([d2.iddirection]);
    expect(inapp.push).toHaveBeenCalledWith(expect.objectContaining({ type: 'INTERIM_DEBUT', recipientId: dedie.idagents }));
  });

  test('arrêt : compte désactivé, session coupée ; réactivation par une nouvelle période', async () => {
    const { agent: titulaire } = await creerAgent({ principal: rApprob, directions: [d1] });
    const it = await interimService.creer({
      mode: 'NOUVEAU_COMPTE', titulaire_idagents: titulaire.idagents, compte: compte(),
      dateDebut: AUJOURDHUI(), dateFin: decaler(5),
    }, 'admin');
    expect(it.statut).toBe('EN_COURS');
    expect(await interimService.interimsToujoursEnVigueur([it.idinterim])).toBe(true);

    await interimService.arreter(it.idinterim, 'admin');
    expect((await Agent.findByPk(it.interimaire_idagents)).actif).toBeFalsy();
    expect(await interimService.interimsToujoursEnVigueur([it.idinterim])).toBe(false);

    // Réactiver le même compte pour une nouvelle période
    const nouvel = await interimService.creer({
      mode: 'COMPTE_INTERIM', titulaire_idagents: titulaire.idagents, interimaire_idagents: it.interimaire_idagents,
      dateDebut: AUJOURDHUI(), dateFin: decaler(3),
    }, 'admin');
    expect(nouvel.statut).toBe('EN_COURS');
    expect((await Agent.findByPk(it.interimaire_idagents)).actif).toBeTruthy();
  });

  test('un compte d\'intérim n\'a qu\'un intérim à la fois', async () => {
    const { agent: titulaire } = await creerAgent({ principal: rApprob, directions: [d1] });
    const it = await interimService.creer({
      mode: 'NOUVEAU_COMPTE', titulaire_idagents: titulaire.idagents, compte: compte(),
      dateDebut: AUJOURDHUI(), dateFin: decaler(5),
    }, 'admin');
    await expect(interimService.creer({
      mode: 'COMPTE_INTERIM', titulaire_idagents: titulaire.idagents, interimaire_idagents: it.interimaire_idagents,
      dateDebut: decaler(3), dateFin: decaler(8),
    }, 'admin')).rejects.toThrow(/déjà un intérim/);
  });

  test('l\'activation à la main d\'un compte d\'intérim est refusée', async () => {
    const { agent: titulaire } = await creerAgent({ principal: rApprob, directions: [d1] });
    const it = await interimService.creer({
      mode: 'NOUVEAU_COMPTE', titulaire_idagents: titulaire.idagents, compte: compte(),
      dateDebut: decaler(1), dateFin: decaler(5),
    }, 'admin');
    await expect(userService.toggleAgentActif(it.interimaire_idagents, true)).rejects.toThrow(/Compte d'intérim/);
  });
});

describe('agent existant', () => {
  test('garde ses droits propres, reçoit ceux du titulaire, ne perd à la fin que l\'ajouté', async () => {
    const { agent: titulaire } = await creerAgent({ principal: rRh, additionnels: [rLecteur], directions: [d2] });
    const { agent, user } = await creerAgent({ principal: rApprob, directions: [d1] });

    const it = await interimService.creer({
      mode: 'AGENT_EXISTANT', titulaire_idagents: titulaire.idagents, interimaire_idagents: agent.idagents,
      dateDebut: AUJOURDHUI(), dateFin: decaler(7),
    }, 'admin');
    expect(it.type).toBe('AGENT_EXISTANT');

    expect(await rolesDe(user.idusers)).toEqual({ principal: rApprob.idrole, additionnels: [rRh.idrole, rLecteur.idrole].sort() });
    expect(await directionsDe(agent.idagents)).toEqual([d1.iddirection, d2.iddirection].sort());

    await interimService.arreter(it.idinterim, 'admin');
    expect(await rolesDe(user.idusers)).toEqual({ principal: rApprob.idrole, additionnels: [] });
    expect(await directionsDe(agent.idagents)).toEqual([d1.iddirection]);
    expect(inapp.push).toHaveBeenCalledWith(expect.objectContaining({ type: 'INTERIM_FIN', recipientId: agent.idagents }));
  });

  test('un rôle que l\'agent avait déjà lui reste à la fin', async () => {
    const { agent: titulaire } = await creerAgent({ principal: rRh, additionnels: [rLecteur], directions: [d2] });
    const { agent, user } = await creerAgent({ principal: rApprob, additionnels: [rLecteur], directions: [d1] });

    const it = await interimService.creer({
      mode: 'AGENT_EXISTANT', titulaire_idagents: titulaire.idagents, interimaire_idagents: agent.idagents,
      dateDebut: AUJOURDHUI(), dateFin: decaler(7),
    }, 'admin');
    await interimService.arreter(it.idinterim, 'admin');

    expect(await rolesDe(user.idusers)).toEqual({ principal: rApprob.idrole, additionnels: [rLecteur.idrole] });
  });

  test('agent rattaché à un service : il garde les directions du service pendant et après l\'intérim', async () => {
    const service = await Service.create({ accronyme: 'SVC', description: 'Service' });
    await DirectionService.create({ service_idservice: service.idservice, direction_iddirection: d3.iddirection });
    const { agent: titulaire } = await creerAgent({ principal: rRh, directions: [d2] });
    const { agent } = await creerAgent({ principal: rApprob, service });

    const it = await interimService.creer({
      mode: 'AGENT_EXISTANT', titulaire_idagents: titulaire.idagents, interimaire_idagents: agent.idagents,
      dateDebut: AUJOURDHUI(), dateFin: decaler(7),
    }, 'admin');
    expect(await directionsDe(agent.idagents)).toEqual([d2.iddirection, d3.iddirection].sort());

    await interimService.arreter(it.idinterim, 'admin');
    expect(await directionsDe(agent.idagents)).toEqual([]); // de nouveau les directions de son service
  });

  test('les droits suivent le titulaire quand l\'admin le modifie', async () => {
    const { agent: titulaire } = await creerAgent({ principal: rRh, directions: [d2] });
    const { agent } = await creerAgent({ principal: rApprob, directions: [d1] });
    await interimService.creer({
      mode: 'AGENT_EXISTANT', titulaire_idagents: titulaire.idagents, interimaire_idagents: agent.idagents,
      dateDebut: AUJOURDHUI(), dateFin: decaler(7),
    }, 'admin');

    await userService.updateAgent(titulaire.idagents, { direction_ids: [d2.iddirection, d3.iddirection] }, 'admin');

    expect(await directionsDe(agent.idagents)).toEqual([d1.iddirection, d2.iddirection, d3.iddirection].sort());
  });
});

describe('contrôles', () => {
  test('refus : intérim d\'un administrateur, titulaire = intérimaire, période passée, doublon', async () => {
    const { agent: admin } = await creerAgent({ principal: rAdmin, directions: [d1] });
    const { agent: titulaire } = await creerAgent({ principal: rRh, directions: [d2] });
    const { agent } = await creerAgent({ principal: rApprob, directions: [d1] });
    const base = { mode: 'AGENT_EXISTANT', dateDebut: AUJOURDHUI(), dateFin: decaler(3) };

    await expect(interimService.creer({ ...base, titulaire_idagents: admin.idagents, interimaire_idagents: agent.idagents }, 'admin'))
      .rejects.toThrow(/administrateur/);
    await expect(interimService.creer({ ...base, titulaire_idagents: titulaire.idagents, interimaire_idagents: titulaire.idagents }, 'admin'))
      .rejects.toThrow(/propre intérim/);
    await expect(interimService.creer({ ...base, titulaire_idagents: titulaire.idagents, interimaire_idagents: agent.idagents, dateDebut: decaler(-5), dateFin: decaler(-1) }, 'admin'))
      .rejects.toThrow(/déjà passée/);

    await interimService.creer({ ...base, titulaire_idagents: titulaire.idagents, interimaire_idagents: agent.idagents }, 'admin');
    await expect(interimService.creer({ ...base, titulaire_idagents: titulaire.idagents, interimaire_idagents: agent.idagents }, 'admin'))
      .rejects.toThrow(/déjà l'intérim/);
  });

  test('un intérim commencé ne change que de date de fin', async () => {
    const { agent: titulaire } = await creerAgent({ principal: rRh, directions: [d2] });
    const { agent } = await creerAgent({ principal: rApprob, directions: [d1] });
    const it = await interimService.creer({
      mode: 'AGENT_EXISTANT', titulaire_idagents: titulaire.idagents, interimaire_idagents: agent.idagents,
      dateDebut: AUJOURDHUI(), dateFin: decaler(3),
    }, 'admin');

    await expect(interimService.modifier(it.idinterim, { dateDebut: decaler(1) }, 'admin')).rejects.toThrow(/date de fin/);
    const modifie = await interimService.modifier(it.idinterim, { dateFin: decaler(10) }, 'admin');
    expect(modifie.dateFin).toBe(decaler(10));
  });
});

describe('connexion', () => {
  test('compte dédié hors période : connexion refusée ; pendant : le jeton porte l\'intérim', async () => {
    const { agent: titulaire } = await creerAgent({ principal: rApprob, directions: [d1] });
    const it = await interimService.creer({
      mode: 'NOUVEAU_COMPTE', titulaire_idagents: titulaire.idagents, compte: compte(),
      dateDebut: decaler(1), dateFin: decaler(5),
    }, 'admin');

    await expect(authService.login('interim.compte', 'Interim#2026')).rejects.toThrow(/période d'intérim/);

    // La période commence aujourd'hui : la connexion l'active sans attendre le job
    await InterimAgent.update({ dateDebut: AUJOURDHUI() }, { where: { idinterim: it.idinterim } });
    const res = await authService.login('interim.compte', 'Interim#2026');
    const jwt = require('jsonwebtoken');
    expect(jwt.decode(res.token).interimIds).toEqual([it.idinterim]);
    expect(res.user.directions.map((d) => d.iddirection)).toEqual([d1.iddirection]);
  });
});

afterAll(async () => {
  // Les notifications in-app sont simulées : aucune ne doit avoir été écrite en base
  expect(await Notification.count()).toBe(0);
});
