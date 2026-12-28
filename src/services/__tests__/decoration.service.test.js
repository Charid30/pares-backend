// Décorations de fêtes : période, activation, une seule fête à la fois.
const { resetDb } = require('../../__tests__/helpers/testDb');
const { DecorationFete } = require('../../models');
const service = require('../decoration.service');

const jour = (n) => { const d = new Date(); d.setDate(d.getDate() + n); return service.aujourdhui(d); };
const regler = (code, d, f, autres = {}) => service.enregistrer(code, { active: true, dateDebut: d, dateFin: f, portee: 'PARTOUT', message: 'Vœux', ...autres }, 'admin');

describe('decoration.service', () => {
  beforeEach(async () => { await resetDb(); });

  test('rien ne s\'affiche tant que rien n\'est activé', async () => {
    expect(await service.decorationDuJour()).toBeNull();
    expect((await service.lister()).map((f) => [f.code, f.etat])).toEqual([['NOEL', 'DESACTIVEE'], ['FIN_ANNEE', 'DESACTIVEE'], ['TABASKI', 'DESACTIVEE']]);
  });

  test('s\'affiche du premier au dernier jour inclus, pas avant ni après', async () => {
    await regler('NOEL', jour(1), jour(3));
    for (const [n, vu] of [[0, false], [1, true], [2, true], [3, true], [4, false]]) {
      expect(Boolean(await service.decorationDuJour(jour(n)))).toBe(vu);
    }
    expect((await service.lister(jour(0)))[0].etat).toBe('PROGRAMMEE');
    expect((await service.lister(jour(1)))[0].etat).toBe('EN_COURS');
    expect((await service.lister(jour(4)))[0].etat).toBe('TERMINEE');
  });

  test('désactivée : plus d\'affichage, les dates sont conservées', async () => {
    await regler('TABASKI', jour(0), jour(2));
    expect((await service.decorationDuJour()).code).toBe('TABASKI');
    await regler('TABASKI', jour(0), jour(2), { active: false });
    expect(await service.decorationDuJour()).toBeNull();
    expect((await DecorationFete.findByPk('TABASKI')).dateFin).toBe(jour(2));
  });

  test('deux fêtes activées ne peuvent pas se croiser, même d\'un jour', async () => {
    await regler('NOEL', jour(0), jour(5));
    await expect(regler('FIN_ANNEE', jour(5), jour(9))).rejects.toMatchObject({ statusCode: 409 });
    await expect(regler('FIN_ANNEE', jour(6), jour(9))).resolves.toMatchObject({ active: true });
    await expect(regler('FIN_ANNEE', jour(5), jour(9), { active: false })).resolves.toMatchObject({ active: false });
  });

  test('refuse les réglages incomplets ou incohérents', async () => {
    await expect(regler('NOEL', null, jour(2))).rejects.toThrow('date de début');
    await expect(regler('NOEL', jour(3), jour(2))).rejects.toThrow('après la date de début');
    await expect(regler('NOEL', jour(-5), jour(-2))).rejects.toThrow('déjà passée');
    await expect(regler('NOEL', '2027-02-31', jour(400))).rejects.toThrow('Date invalide');
    await expect(regler('NOEL', jour(0), jour(1), { portee: 'X' })).rejects.toThrow('invalide');
    await expect(regler('NOEL', jour(0), jour(1), { message: 'a'.repeat(81) })).rejects.toThrow('80');
    await expect(regler('PAQUES', jour(0), jour(1))).rejects.toMatchObject({ statusCode: 404 });
    await expect(regler('constructor', jour(0), jour(1))).rejects.toMatchObject({ statusCode: 404 });
  });
});
