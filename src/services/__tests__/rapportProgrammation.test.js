// Rapport de programmation des stagiaires (modèle de la DRH stage.xlsx, 2026-12-13) : Excel et PDF.
// Programmé = convention jointe, compté au mois du début du stage ; renouvellements exclus ;
// en attente de programmation = approuvé sans convention, au mois de la date proposée.
jest.mock('../impressionPdf.service', () => ({
  imprimer: jest.fn(async () => Buffer.from('%PDF-1.7 test')),
  echapper: jest.requireActual('../impressionPdf.service').echapper,
}));

// Une dizaine de comptes candidats créés par test (mot de passe chiffré) : délai allongé
jest.setTimeout(60000);

const ExcelJS = require('exceljs');
const { resetDb } = require('../../__tests__/helpers/testDb');
const { creerCandidat } = require('../../__tests__/helpers/fixtures');
const { Direction, Stage } = require('../../models');
const service = require('../rapportProgrammation.service');
const { imprimer } = require('../impressionPdf.service');
const { rapportProgrammation } = require('../../controllers/stage.controller');

let dsi;
let dfc;
const creer = async (genre, statusStage, dates, direction = dsi, extra = {}) => {
  const candidat = await creerCandidat({ genre });
  return Stage.create({
    candidats_idcandidats: candidat.idcandidats, typeStage: 'SOUTENANCE', domaineStage: 'Informatique',
    dureeStage: 3, dateDebutSouhaitee: '2027-01-01', direction_iddirection: direction.iddirection, statusStage,
    ...dates, ...extra,
  });
};

beforeEach(async () => {
  await resetDb();
  dsi = await Direction.create({ nom: 'Systèmes d\'information', accronyme: 'DSI' });
  dfc = await Direction.create({ nom: 'Finances', accronyme: 'DFC' });
});

const jeuDeDonnees = async () => {
  await creer('HOMME', 'EN_COURS', { dateDebutEffective: '2027-01-01', dateFinEffective: '2027-03-31' });
  await creer('FEMME', 'ACCEPTE', { dateDebutEffective: '2027-01-15', dateFinEffective: '2027-04-14' });
  await creer('FEMME', 'TERMINE', { dateDebutEffective: '2027-02-01' }, dfc);
  await creer(null, 'EXPIRE', { dateDebutEffective: '2027-02-01' }, dfc);
  await creer('HOMME', 'SUSPENDU', { dateDebutEffective: '2027-02-01' });
  await creer('FEMME', 'ANNULE', { dateDebutEffective: '2027-01-01' });
  await creer('HOMME', 'PROGRAMMATION_EN_COURS', { dateDebutProposee: '2027-03-01' });
  // Ne comptent pas : autre année, demande non approuvée, rejet, renouvellement, supprimé
  await creer('HOMME', 'EN_COURS', { dateDebutEffective: '2026-12-01' });
  await creer('HOMME', 'EN_COURS_DE_TRAITEMENT', { dateDebutSouhaitee: '2027-01-01' });
  await creer('FEMME', 'REJETE', { dateDebutSouhaitee: '2027-01-01' });
  const parent = await creer('HOMME', 'EXPIRE', { dateDebutEffective: '2026-10-01' });
  await creer('HOMME', 'EN_COURS', { dateDebutEffective: '2027-01-01' }, dsi, { stage_parent_idstage: parent.idstage });
  await creer('FEMME', 'EN_COURS', { dateDebutEffective: '2027-01-01' }, dsi, { del: 1 });
};

test('compte les programmés par mois, direction et genre ; renouvellements exclus', async () => {
  await jeuDeDonnees();
  const r = await service.calculerRapport(2027);

  expect(r.directions).toEqual(['DFC', 'DSI']);
  expect(r.avecNonRenseigne).toBe(true);
  expect(r.recap.slice(0, 3).map((m) => [m.programmes, m.annules, m.suspendus, m.enAttente, m.total]))
    .toEqual([[2, 1, 0, 0, 3], [2, 0, 1, 0, 3], [0, 0, 0, 1, 1]]);
  expect(r.totalRecap).toEqual({ programmes: 4, annules: 1, suspendus: 1, enAttente: 1, total: 7 });

  const janvier = r.parMois.find((m) => m.mois === 0);
  expect(janvier.lignes.find((l) => l.direction === 'DSI')).toMatchObject({ hommes: 1, femmes: 1, total: 2 });
  expect(r.parMois.map((m) => m.mois)).toEqual([0, 1]); // mois sans programmé omis

  expect(r.matrice.find((l) => l.direction === 'DFC').valeurs.slice(0, 3)).toEqual([0, 2, 0]);
  expect(r.cumul.find((l) => l.direction === 'DFC')).toMatchObject({ hommes: 0, femmes: 1, nonRenseigne: 1, total: 2 });
  expect(r.totalCumul).toMatchObject({ hommes: 1, femmes: 2, nonRenseigne: 1, total: 4 });
  expect(r.detail).toHaveLength(7);
});

test('le classeur Excel reprend le modèle (un tableau par mois, récapitulatif, liste) avec des formules', async () => {
  await jeuDeDonnees();
  const buffer = await service.genererExcel(await service.calculerRapport(2027));
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer);
  expect(wb.worksheets.map((w) => w.name)).toEqual(["Rapport d'activité 2027", 'Diagrammes', 'Liste des stagiaires']);
  expect(wb.worksheets[1].getImages()).toHaveLength(3);
  const textes = [];
  wb.worksheets[0].eachRow((row) => row.eachCell((c) => textes.push(c.value)));
  expect(textes).toEqual(expect.arrayContaining(['JANVIER', 'FÉVRIER', 'RÉCAPITULATIF MENSUEL', 'Non renseigné']));
  expect(textes.some((v) => v && v.formula && v.formula.startsWith('SUM('))).toBe(true);
  expect(wb.worksheets[2].rowCount).toBe(8); // en-tête + 7 lignes
});

test('le PDF est imprimé à partir du HTML, textes échappés', async () => {
  await creer('HOMME', 'EN_COURS', { dateDebutEffective: '2027-01-01' },
    await Direction.create({ nom: 'X', accronyme: '<b>D</b>' }));
  const pdf = await service.genererPdf(await service.calculerRapport(2027));
  expect(pdf.toString()).toContain('%PDF');
  const html = imprimer.mock.calls.at(-1)[0];
  expect(html).toContain('&lt;b&gt;D&lt;/b&gt;');
  expect(html).not.toContain('<b>D</b>');
});

test('période : trimestre, semestre ou mois ; les autres mois sont exclus', async () => {
  await jeuDeDonnees();
  expect(service.lirePeriode(2027, 'T2')).toMatchObject({ debut: 3, fin: 5, libelle: '2e trimestre 2027' });
  expect(service.lirePeriode(2027, 'S1')).toMatchObject({ debut: 0, fin: 5, libelle: '1er semestre 2027' });
  expect(service.lirePeriode(2027, 'M2')).toMatchObject({ debut: 1, fin: 1, libelle: 'Février 2027' });
  expect(service.lirePeriode(2027, 'T5')).toBeNull();

  const fevrier = await service.calculerRapport(2027, 'M2');
  expect(fevrier.libellesMois).toEqual(['Février']);
  expect(fevrier.totalRecap).toEqual({ programmes: 2, annules: 0, suspendus: 1, enAttente: 0, total: 3 });

  const t1 = await service.calculerRapport(2027, 'T1');
  expect(t1.libellesMois).toEqual(['Janvier', 'Février', 'Mars']);
  expect(t1.totalRecap.total).toBe(7);
  const t2 = await service.calculerRapport(2027, 'T2');
  expect(t2.totalRecap.total).toBe(0);
  expect(t2.libellesMois).toEqual(['Avril', 'Mai', 'Juin']);
});

test('diagrammes : évolution (2 mois et plus), directions et genre en PNG ; pas d\'évolution sur un seul mois', async () => {
  await jeuDeDonnees();
  const png = (b) => Buffer.isBuffer(b) && b.subarray(1, 4).toString() === 'PNG';
  const annee = await service.genererDiagrammes(await service.calculerRapport(2027));
  expect(png(annee.evolution) && png(annee.directions) && png(annee.genre)).toBe(true);
  const mois = await service.genererDiagrammes(await service.calculerRapport(2027, 'M1'));
  expect(mois.evolution).toBeUndefined();
  expect(png(mois.directions)).toBe(true);
});

describe('route GET /stages/rapport-programmation', () => {
  const reponse = () => {
    const res = { headers: {} };
    res.status = jest.fn(() => res);
    res.json = jest.fn(() => res);
    res.setHeader = jest.fn((k, v) => { res.headers[k] = v; });
    res.send = jest.fn(() => res);
    return res;
  };

  test("l'admin reçoit le fichier Excel de l'année demandée", async () => {
    const res = reponse();
    await rapportProgrammation({ user: { roles: ['ADMIN'], roleIds: [] }, query: { annee: '2027' } }, res);
    expect(res.headers['Content-Disposition']).toContain('rapport_activite_stagiaires_2027.xlsx');
    expect(Buffer.isBuffer(res.send.mock.calls[0][0])).toBe(true);
  });

  test('un agent sans lecture globale est refusé', async () => {
    const res = reponse();
    await rapportProgrammation({ user: { roles: ['APPROBATEUR'], roleIds: [] }, query: {} }, res);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.send).not.toHaveBeenCalled();
  });

  test('un trimestre donne un fichier nommé par la période ; une période inconnue est refusée', async () => {
    const res = reponse();
    await rapportProgrammation({ user: { roles: ['ADMIN'], roleIds: [] }, query: { annee: '2027', periode: 't3', format: 'xlsx' } }, res);
    expect(res.headers['Content-Disposition']).toContain('rapport_activite_stagiaires_2027_T3.xlsx');
    const refus = reponse();
    await rapportProgrammation({ user: { roles: ['ADMIN'], roleIds: [] }, query: { periode: 'Q1' } }, refus);
    expect(refus.status).toHaveBeenCalledWith(400);
  });

  test('année invalide refusée', async () => {
    const res = reponse();
    await rapportProgrammation({ user: { roles: ['ADMIN'], roleIds: [] }, query: { annee: '1990' } }, res);
    expect(res.status).toHaveBeenCalledWith(400);
  });
});
