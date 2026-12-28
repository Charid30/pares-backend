// Offres, aides, audiences (2026-12-28) : rendez-vous gardé à la validation, décision corrigée sans reste,
// liste sans les fichiers BLOB, exports limités aux directions de l'agent, permissions de décision.
jest.mock('../notification.service');
jest.mock('../email.service');
jest.mock('../audit.service', () => ({ log: jest.fn(() => Promise.resolve()) }));
jest.mock('../pdf.service', () => ({
  genererRapportPDF: jest.fn(async () => Buffer.from('%PDF')), calcParMois: jest.fn(() => []), calcParStatut: jest.fn(() => []),
  calcParDirection: jest.fn(() => []), libelleStatut: (s) => s,
}));

const { resetDb } = require('../../__tests__/helpers/testDb');
const { creerCandidat } = require('../../__tests__/helpers/fixtures');
const { Direction, Agent, AgentDirection, Offre, Aide, DemandeAudience } = require('../../models');
const { versCsv } = require('../../utils/csv.util');
const modules = [
  ['offre', Offre, require('../offre.service'), require('../../controllers/offre.controller'), require('../../validators/offre.validator').evaluateOffreSchema,
    { cle: 'idoffres', statut: 'statusOffre', type: 'typeOffre', date: 'dateEntretien', heure: 'heureEntretien', dossier: 'demandeOffre', evaluer: 'evaluateOffre', lister: 'getAllOffres', csv: 'exportOffres', pdf: 'exportOffresPDF' }],
  ['aide', Aide, require('../aide.service'), require('../../controllers/aide.controller'), require('../../validators/aide.validator').evaluateAideSchema,
    { cle: 'idaide', statut: 'statusAide', type: 'typeAide', date: 'dateTraitement', heure: 'heureTraitement', dossier: 'demandeAide', evaluer: 'evaluateAide', lister: 'getAllAides', csv: 'exportAides', pdf: 'exportAidesPDF' }],
];

let d1, d2, candidat, agent;
beforeEach(async () => {
  await resetDb();
  d1 = await Direction.create({ nom: 'Direction 1', accronyme: 'D1' });
  d2 = await Direction.create({ nom: 'Direction 2', accronyme: 'D2' });
  candidat = await creerCandidat();
  agent = await Agent.create({ nom: 'AGENT', prenom: 'Un', matricule: 'M1', email: 'a@test.bf', direction_iddirection: d1.iddirection });
  await AgentDirection.create({ agent_idagents: agent.idagents, direction_iddirection: d1.iddirection });
});

const reponse = () => {
  const r = { entetes: {}, code: 200 };
  r.setHeader = (k, v) => { r.entetes[k] = v; };
  r.status = (c) => { r.code = c; return r; };
  r.send = r.json = (c) => { r.corps = c; return r; };
  return r;
};

describe.each(modules)('%s', (nom, Modele, service, controleur, schema, c) => {
  const creer = (titre, direction = d1, extra = {}) => Modele.create({
    creePar: 'CANDIDAT', candidats_idcandidats: candidat.idcandidats, [c.type]: 'AUTRE', titre,
    [c.statut]: 'EN_ATTENTE', direction_iddirection: direction.iddirection, ...extra,
  });

  test('le rendez-vous passe la validation du formulaire et il est enregistré', async () => {
    const { error, value } = schema.validate({ [c.statut]: 'VALIDEE', [c.date]: '2027-01-15', [c.heure]: '09:30' }, { stripUnknown: true });
    expect(error).toBeFalsy();
    const d = await creer('Dossier');
    await service[c.evaluer](d[c.cle], value);
    const relu = await Modele.findByPk(d[c.cle]);
    expect(relu[c.date]).toBe('2027-01-15');
    expect(relu[c.heure]).toMatch(/^09:30/);
    expect(schema.validate({ [c.statut]: 'VALIDEE', [c.date]: 'demain' }).error).toBeTruthy();
  });

  test('une décision corrigée n\'en laisse pas de trace : motif puis rendez-vous effacés', async () => {
    const d = await creer('Dossier');
    await service[c.evaluer](d[c.cle], { [c.statut]: 'REJETEE', motifRefus: 'Incomplet' });
    expect((await Modele.findByPk(d[c.cle])).motifRefus).toBe('Incomplet');
    await service[c.evaluer](d[c.cle], { [c.statut]: 'VALIDEE', [c.date]: '2027-01-15' });
    expect((await Modele.findByPk(d[c.cle])).motifRefus).toBeNull();
    await service[c.evaluer](d[c.cle], { [c.statut]: 'EN_TRAITEMENT' });
    expect((await Modele.findByPk(d[c.cle]))[c.date]).toBeNull();
  });

  test('la liste ne transporte pas les fichiers', async () => {
    await creer('Dossier', d1, { cnib: Buffer.from('x'), cnib_filename: 'cnib.pdf' });
    const [ligne] = (await service[c.lister]()).map((l) => l.toJSON());
    expect(ligne).not.toHaveProperty('cnib');
    expect(ligne).not.toHaveProperty(c.dossier);
    expect(ligne.cnib_filename).toBe('cnib.pdf');
    expect(ligne.candidatCreateur).toHaveProperty('telephone');
  });

  test('export : tout pour l\'admin, ses directions pour un agent ; le PDF aussi', async () => {
    await creer('Dossier un', d1);
    await creer('Dossier deux', d2);
    const admin = reponse();
    await controleur[c.csv]({ user: { roles: ['ADMIN'] } }, admin);
    expect(admin.corps).toContain('Dossier un');
    expect(admin.corps).toContain('Dossier deux');
    const sien = reponse();
    await controleur[c.csv]({ user: { roles: ['AGENT'], agentId: agent.idagents } }, sien);
    expect(sien.corps).toContain('Dossier un');
    expect(sien.corps).not.toContain('Dossier deux');
    const pdf = reponse();
    await controleur[c.pdf]({ user: { roles: ['ADMIN'] } }, pdf);
    expect(pdf.code).toBe(200);
    expect(pdf.entetes['Content-Type']).toBe('application/pdf');
  });
});

test('audiences : un agent n\'exporte que celles de ses directions', async () => {
  const creer = (motif, d) => DemandeAudience.create({
    candidats_idcandidats: candidat.idcandidats, modeSoumission: 'FORMULAIRE', pourM: 'DG', pendant: 'PRESENCE', contact: '70000000', actionCochee: 'VEUT_VOIR', motif, dateAudience: '2027-01-10', heureAudience: '10:00',
    status: 'EN_ATTENTE', direction_iddirection: d.iddirection,
  });
  await creer('Motif un', d1);
  await creer('Motif deux', d2);
  const res = reponse();
  await require('../../controllers/demandeAudience.controller').exportAudiences({ user: { roles: ['AGENT'], agentId: agent.idagents } }, res);
  expect(res.corps).toContain('Motif un');
  expect(res.corps).not.toContain('Motif deux');
});

test('CSV : une saisie qui commence comme une formule est neutralisée', () => {
  expect(versCsv(['A'], [['=1+1'], ['dit "oui"']])).toBe('\uFEFF"A"\r\n"\'=1+1"\r\n"dit ""oui"""');
});
