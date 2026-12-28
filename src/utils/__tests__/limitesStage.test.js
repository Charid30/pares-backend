// Limites de durée des stages (2026-11-27) : 6 mois par service à vie, 6 mois par année civile,
// pause de 3 mois après 6 mois dans un service, sinon 2 mois.
const { retirerSuspensions, verifierLimitesStage, calculerPause, moisDansService, versMois, joursEntre, premierDebutPossible, refusDelaiDepot } = require('../limitesStage.util');

const SEBD = 1;
const RESEAU = 2;
const le = (iso) => new Date(`${iso}T10:00:00Z`);

describe('dépôt au moins un mois à l\'avance', () => {
  test.each([
    ['2026-12-28', '2027-02-01'], ['2026-12-01', '2027-01-01'], ['2026-12-02', '2027-02-01'],
    ['2027-01-31', '2027-03-01'], ['2026-11-30', '2027-01-01'],
  ])('déposée le %s : à partir du %s', (jour, premiere) => {
    expect(premierDebutPossible(le(jour))).toBe(premiere);
  });

  test('janvier refusé fin décembre, février accepté', () => {
    expect(refusDelaiDepot('2027-01-01', le('2026-12-28'))).toMatch(/0?1\/0?2\/2027/);
    expect(refusDelaiDepot('2027-02-01', le('2026-12-28'))).toBeNull();
  });
});

describe('calcul des mois', () => {
  test('un stage du 01/01 au 30/06 compte 6 mois, février 2 mois pour deux mois', () => {
    expect(versMois(joursEntre('2026-01-01', '2026-06-30'))).toBe(6);
    expect(versMois(joursEntre('2026-02-01', '2026-03-31'))).toBe(2);
  });
  test('les mois se cumulent par service', () => {
    const stages = [
      { serviceId: SEBD, debut: '2025-01-01', fin: '2025-03-31' },
      { serviceId: SEBD, debut: '2025-04-01', fin: '2025-05-31' },
      { serviceId: RESEAU, debut: '2025-09-01', fin: '2025-09-30' },
    ];
    expect(moisDansService(stages, SEBD)).toBe(5);
    expect(moisDansService(stages, RESEAU)).toBe(1);
  });
});

describe('6 mois par service, à vie', () => {
  const sixMoisSEBD = [{ serviceId: SEBD, debut: '2024-01-01', fin: '2024-06-30' }];

  test('service fermé définitivement après 6 mois, même des années plus tard', () => {
    expect(() => verifierLimitesStage({
      stages: sixMoisSEBD, serviceId: SEBD, debut: '2027-03-01', dureeMois: 1, maintenant: le('2027-01-10'),
    })).toThrow('il ne vous est plus ouvert');
  });

  test('un autre service reste possible', () => {
    expect(() => verifierLimitesStage({
      stages: sixMoisSEBD, serviceId: RESEAU, debut: '2027-03-01', dureeMois: 3, maintenant: le('2027-01-10'),
    })).not.toThrow();
  });

  test('4 mois faits, 3 demandés : refus avec le reste (2 mois)', () => {
    const stages = [{ serviceId: SEBD, debut: '2025-01-01', fin: '2025-04-30' }];
    expect(() => verifierLimitesStage({
      stages, serviceId: SEBD, debut: '2026-03-01', dureeMois: 3, maintenant: le('2026-01-10'),
    })).toThrow('il vous reste 2 mois au plus');
    expect(() => verifierLimitesStage({
      stages, serviceId: SEBD, debut: '2026-03-01', dureeMois: 2, maintenant: le('2026-01-10'),
    })).not.toThrow();
  });
});

describe('6 mois par année civile, tous services', () => {
  test('4 mois en 2027 dans un service, 3 mois de plus en 2027 ailleurs : refus', () => {
    const stages = [{ serviceId: SEBD, debut: '2027-01-01', fin: '2027-04-30' }];
    expect(() => verifierLimitesStage({
      stages, serviceId: RESEAU, debut: '2027-08-01', dureeMois: 3, maintenant: le('2027-07-15'),
    })).toThrow('En 2027, vous avez déjà 4 mois de stage');
  });

  test('un stage à cheval ne compte que ses jours dans chaque année', () => {
    // 4 mois en 2027 ; nouveau stage nov. 2027 → fév. 2028 : 2 mois en 2027, 2 mois en 2028 → accepté
    const stages = [{ serviceId: SEBD, debut: '2027-01-01', fin: '2027-04-30' }];
    expect(() => verifierLimitesStage({
      stages, serviceId: RESEAU, debut: '2027-11-01', dureeMois: 4, maintenant: le('2027-08-15'),
    })).not.toThrow();
  });
});

describe('pause entre deux stages', () => {
  test('après 6 mois dans un service : 3 mois de pause', () => {
    const stages = [{ serviceId: SEBD, debut: '2026-01-01', fin: '2026-06-30' }];
    expect(calculerPause(stages)).toEqual({ dateMin: '2026-10-01', pauseMois: 3, finDernierStage: '2026-06-30' });
    expect(() => verifierLimitesStage({
      stages, serviceId: RESEAU, debut: '2026-12-01', dureeMois: 1, maintenant: le('2026-09-20'),
    })).toThrow('une pause de 3 mois est obligatoire');
    expect(() => verifierLimitesStage({
      stages, serviceId: RESEAU, debut: '2027-01-01', dureeMois: 1, maintenant: le('2026-10-01'),
    })).not.toThrow();
  });

  test('stage plus court, non renouvelé : 2 mois de pause, même dans le même service', () => {
    const stages = [{ serviceId: SEBD, debut: '2026-01-01', fin: '2026-01-31' }];
    expect(calculerPause(stages).pauseMois).toBe(2);
    expect(() => verifierLimitesStage({
      stages, serviceId: SEBD, debut: '2026-05-01', dureeMois: 1, maintenant: le('2026-03-15'),
    })).toThrow('à partir du 01/04/2026');
  });

  test('un renouvellement ne vérifie pas la pause', () => {
    const stages = [{ serviceId: SEBD, debut: '2026-01-01', fin: '2026-02-28' }];
    expect(() => verifierLimitesStage({
      stages, serviceId: SEBD, debut: '2026-03-01', dureeMois: 2, verifierPause: false, maintenant: le('2026-02-20'),
    })).not.toThrow();
  });

  test('premier stage : aucune pause', () => {
    expect(calculerPause([]).dateMin).toBeNull();
    expect(() => verifierLimitesStage({ stages: [], serviceId: SEBD, debut: '2026-03-01', dureeMois: 6 })).not.toThrow();
  });
});

describe('retirerSuspensions (jours de suspension hors des limites)', () => {
  test('stage de 3 mois suspendu 1 mois puis repris : 3 mois comptés, il en reste 3', () => {
    // 01/01 → 31/03 (90 jours), suspendu du 01/02 au 03/03 (30 jours) : fin reportée au 30/04
    const periodes = retirerSuspensions({ debut: '2026-01-01', fin: '2026-04-30' },
      [{ debut: '2026-02-01', reprise: '2026-03-03', reprisLe: new Date() }]);
    expect(periodes).toEqual([{ debut: '2026-01-01', fin: '2026-01-31' }, { debut: '2026-03-03', fin: '2026-04-30' }]);
    const stages = periodes.map(p => ({ serviceId: 1, ...p }));
    expect(moisDansService(stages, 1)).toBe(3);
    const demande = { stages, serviceId: 1, debut: '2026-05-01', verifierPause: false };
    expect(() => verifierLimitesStage({ ...demande, dureeMois: 3 })).not.toThrow();
    expect(() => verifierLimitesStage({ ...demande, dureeMois: 4 })).toThrow('il vous reste 3 mois');
  });

  test('suspension pas encore reprise : la fin est reportée dans le calcul', () => {
    expect(retirerSuspensions({ debut: '2026-01-01', fin: '2026-03-31' },
      [{ debut: '2026-02-01', reprise: '2026-03-03', reprisLe: null }]))
      .toEqual([{ debut: '2026-01-01', fin: '2026-01-31' }, { debut: '2026-03-03', fin: '2026-04-30' }]);
  });

  test('sans suspension, ou suspendu dès le premier jour', () => {
    expect(retirerSuspensions({ debut: '2026-01-01', fin: '2026-01-31' })).toEqual([{ debut: '2026-01-01', fin: '2026-01-31' }]);
    expect(retirerSuspensions({ debut: '2026-01-01', fin: '2026-02-10' },
      [{ debut: '2026-01-01', reprise: '2026-01-11', reprisLe: new Date() }])).toEqual([{ debut: '2026-01-11', fin: '2026-02-10' }]);
  });
});
