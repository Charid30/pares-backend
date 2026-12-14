// src/services/rapportProgrammation.service.js
// Rapport d'activité des stagiaires (ex-« rapport de programmation », modèle de la DRH : stage.xlsx), en Excel et en PDF.
//
// Règles (validées le 2026-12-13) :
//  - Demandes de stage seules (stages racines) : un renouvellement ne compte pas une 2e fois.
//  - « Programmé » au mois M = convention jointe (accepté, en cours, expiré, rapport soumis, terminé)
//    et stage qui commence au mois M (date de début effective).
//  - « Suspendu » / « Annulé » : comptés à part, au mois du début du stage.
//  - « En attente de programmation » = demandes approuvées sans convention (PROGRAMMATION_EN_COURS),
//    au mois de la date proposée par l'approbateur (à défaut, la date souhaitée).
const { Op } = require('sequelize');
const ExcelJS = require('exceljs');
const { Stage, Candidat, Direction } = require('../models');
const { imprimer, echapper } = require('./impressionPdf.service');

const MOIS = ['Janvier', 'Février', 'Mars', 'Avril', 'Mai', 'Juin', 'Juillet', 'Août', 'Septembre', 'Octobre', 'Novembre', 'Décembre'];
const MOIS_COURTS = ['Janv.', 'Févr.', 'Mars', 'Avr.', 'Mai', 'Juin', 'Juil.', 'Août', 'Sept.', 'Oct.', 'Nov.', 'Déc.'];
const STATUTS_PROGRAMMES = ['ACCEPTE', 'EN_COURS', 'EXPIRE', 'RAPPORT_SOUMIS', 'TERMINE'];
const LIBELLES_STATUT = {
  ACCEPTE: 'Accepté', EN_COURS: 'En cours', EXPIRE: 'Expiré', RAPPORT_SOUMIS: 'Rapport soumis', TERMINE: 'Terminé',
  SUSPENDU: 'Suspendu', ANNULE: 'Annulé', PROGRAMMATION_EN_COURS: 'En attente de programmation',
};
const SANS_DIRECTION = 'Sans direction';

// 'AAAA-MM-JJ' (DATEONLY) ou Date → { annee, mois (0-11) }
const anneeMois = (d) => {
  if (!d) return null;
  const s = typeof d === 'string' ? d : new Date(d).toISOString();
  const annee = Number(s.slice(0, 4));
  const mois = Number(s.slice(5, 7)) - 1;
  return Number.isFinite(annee) && mois >= 0 && mois < 12 ? { annee, mois } : null;
};

const categorie = (statut) => {
  if (STATUTS_PROGRAMMES.includes(statut)) return 'programmes';
  if (statut === 'SUSPENDU') return 'suspendus';
  if (statut === 'ANNULE') return 'annules';
  if (statut === 'PROGRAMMATION_EN_COURS') return 'enAttente';
  return null;
};

const dateDeReference = (s) => (categorie(s.statusStage) === 'enAttente'
  ? (s.dateDebutProposee || s.dateDebutSouhaitee)
  : (s.dateDebutEffective || s.dateDebutProposee || s.dateDebutSouhaitee));

const fmtDate = (d) => {
  if (!d) return '';
  const s = typeof d === 'string' ? d : new Date(d).toISOString();
  return `${s.slice(8, 10)}/${s.slice(5, 7)}/${s.slice(0, 4)}`;
};

/**
 * Période du rapport dans l'année : 'ANNEE', 'S1'-'S2' (semestres), 'T1'-'T4' (trimestres), 'M1'-'M12' (mois).
 * @returns {{ code, debut, fin, libelle, entiere }} mois de début et de fin (0-11), libellé lisible
 */
const PERIODE_VALIDE = /^(ANNEE|S[12]|T[1-4]|M([1-9]|1[0-2]))$/;
const lirePeriode = (annee, code = 'ANNEE') => {
  const c = String(code || 'ANNEE').toUpperCase();
  if (!PERIODE_VALIDE.test(c)) return null;
  const n = Number(c.slice(1));
  if (c === 'ANNEE') return { code: c, debut: 0, fin: 11, libelle: `Année ${annee}`, entiere: true };
  if (c[0] === 'S') return { code: c, debut: (n - 1) * 6, fin: n * 6 - 1, libelle: `${n === 1 ? '1er' : '2e'} semestre ${annee}` };
  if (c[0] === 'T') return { code: c, debut: (n - 1) * 3, fin: n * 3 - 1, libelle: `${n === 1 ? '1er' : `${n}e`} trimestre ${annee}` };
  return { code: c, debut: n - 1, fin: n - 1, libelle: `${MOIS[n - 1]} ${annee}` };
};

/**
 * Calcule le rapport d'une période (année entière par défaut).
 * @param {number} annee
 * @param {string} [codePeriode] voir lirePeriode
 * @returns {Promise<object>} données prêtes pour l'Excel et le PDF
 */
const calculerRapport = async (annee, codePeriode = 'ANNEE') => {
  const periode = lirePeriode(annee, codePeriode);
  if (!periode) throw new Error('Période invalide');
  const stages = await Stage.findAll({
    where: {
      del: 0,
      stage_parent_idstage: null,
      statusStage: { [Op.in]: [...STATUTS_PROGRAMMES, 'SUSPENDU', 'ANNULE', 'PROGRAMMATION_EN_COURS'] },
    },
    attributes: ['idstage', 'statusStage', 'typeStage', 'dateDebutEffective', 'dateFinEffective',
      'dateDebutProposee', 'dateDebutSouhaitee', 'direction_iddirection'],
    include: [
      { model: Candidat, as: 'candidat', attributes: ['nom', 'prenom', 'genre'], required: false },
      { model: Direction, as: 'direction', attributes: ['accronyme', 'nom'], required: false },
    ],
  });

  const lignes = [];
  for (const s of stages) {
    const cat = categorie(s.statusStage);
    const am = anneeMois(dateDeReference(s));
    if (!cat || !am || am.annee !== annee || am.mois < periode.debut || am.mois > periode.fin) continue;
    lignes.push({
      categorie: cat,
      mois: am.mois,
      direction: s.direction?.accronyme || s.direction?.nom || SANS_DIRECTION,
      genre: s.candidat?.genre || null,
      nom: s.candidat?.nom || '',
      prenom: s.candidat?.prenom || '',
      typeStage: s.typeStage === 'PERFECTIONNEMENT' ? 'Perfectionnement' : (s.typeStage === 'SOUTENANCE' ? 'Soutenance' : ''),
      debut: s.dateDebutEffective || dateDeReference(s),
      fin: s.dateFinEffective,
      statut: LIBELLES_STATUT[s.statusStage] || s.statusStage,
    });
  }

  const programmes = lignes.filter((l) => l.categorie === 'programmes');
  const directions = [...new Set(programmes.map((l) => l.direction))]
    .sort((a, b) => (a === SANS_DIRECTION) - (b === SANS_DIRECTION) || a.localeCompare(b, 'fr'));
  const avecNonRenseigne = programmes.some((l) => !l.genre);

  // Mois affichés : tous ceux de la période ; pour l'année entière, de janvier au dernier mois qui a des
  // données (au moins jusqu'au mois en cours pour l'année en cours)
  const maintenant = new Date();
  let dernierMois = periode.fin;
  if (periode.entiere) {
    dernierMois = lignes.reduce((m, l) => Math.max(m, l.mois), -1);
    if (annee === maintenant.getFullYear()) dernierMois = Math.max(dernierMois, maintenant.getMonth());
    if (annee < maintenant.getFullYear()) dernierMois = 11;
  }
  const moisAffiches = Array.from({ length: Math.max(dernierMois - periode.debut + 1, 0) }, (_, i) => periode.debut + i);

  const compter = (liste) => ({
    hommes: liste.filter((l) => l.genre === 'HOMME').length,
    femmes: liste.filter((l) => l.genre === 'FEMME').length,
    nonRenseigne: liste.filter((l) => !l.genre).length,
    total: liste.length,
  });

  // 1. Programmation par direction, mois par mois (mois sans aucun stagiaire programmé omis)
  const parMois = moisAffiches
    .map((m) => {
      const duMois = programmes.filter((l) => l.mois === m);
      return {
        mois: m,
        libelle: MOIS[m],
        lignes: directions.map((d) => ({ direction: d, ...compter(duMois.filter((l) => l.direction === d)) })),
        total: compter(duMois),
      };
    })
    .filter((m) => m.total.total > 0);

  // 2. Récapitulatif mensuel
  const recap = moisAffiches.map((m) => {
    const duMois = lignes.filter((l) => l.mois === m);
    const n = (c) => duMois.filter((l) => l.categorie === c).length;
    const r = { mois: m, libelle: MOIS[m], programmes: n('programmes'), annules: n('annules'), suspendus: n('suspendus'), enAttente: n('enAttente') };
    r.total = r.programmes + r.annules + r.suspendus + r.enAttente;
    return r;
  });
  const totalRecap = ['programmes', 'annules', 'suspendus', 'enAttente', 'total']
    .reduce((t, k) => ({ ...t, [k]: recap.reduce((s, r) => s + r[k], 0) }), {});

  // 3. Programmés par direction et par mois
  const matrice = directions.map((d) => {
    const valeurs = moisAffiches.map((m) => programmes.filter((l) => l.direction === d && l.mois === m).length);
    return { direction: d, valeurs, total: valeurs.reduce((a, b) => a + b, 0) };
  });
  const totalMatrice = moisAffiches.map((_, i) => matrice.reduce((s, l) => s + l.valeurs[i], 0));

  // 4. Cumul de l'année par direction et par genre
  const cumul = directions.map((d) => ({ direction: d, ...compter(programmes.filter((l) => l.direction === d)) }));

  const detail = [...lignes].sort((a, b) => a.mois - b.mois || a.direction.localeCompare(b.direction, 'fr')
    || a.nom.localeCompare(b.nom, 'fr'));

  return {
    annee, periode, moisAffiches, libellesMois: moisAffiches.map((m) => MOIS[m]), directions, avecNonRenseigne,
    parMois, recap, totalRecap, matrice, totalMatrice, cumul, totalCumul: compter(programmes), detail,
    genereLe: maintenant,
  };
};

// ============================================================ DIAGRAMMES
// Images PNG (Chart.js côté serveur, comme les autres rapports de PARES), insérées dans l'Excel et le PDF.
// Une erreur de dessin ne bloque jamais le rapport : il sort alors sans diagrammes.
const LARGEUR_DIAGRAMME = 1100;
const DIAGRAMMES = [
  { cle: 'evolution', titre: 'Évolution mensuelle', hauteur: 460 },
  { cle: 'directions', titre: 'Stagiaires programmés par direction', hauteur: 460 },
  { cle: 'genre', titre: 'Répartition des programmés par genre', hauteur: 420 },
];
const COULEURS = { programmes: '#2E74B5', enAttente: '#f59e0b', annules: '#94a3b8', suspendus: '#ea580c',
  hommes: '#2E74B5', femmes: '#c0392b', nonRenseigne: '#94a3b8' };

let canvasParHauteur = null;
const dessiner = async (hauteur, configuration) => {
  if (!canvasParHauteur) canvasParHauteur = new Map();
  if (!canvasParHauteur.has(hauteur)) {
    const { ChartJSNodeCanvas } = require('chartjs-node-canvas');
    canvasParHauteur.set(hauteur, new ChartJSNodeCanvas({ width: LARGEUR_DIAGRAMME, height: hauteur, backgroundColour: 'white' }));
  }
  return canvasParHauteur.get(hauteur).renderToBuffer(configuration);
};
const policeTitre = { size: 20, weight: 'bold', family: 'Times New Roman' };
const policeTexte = { size: 15, family: 'Times New Roman' };

const genererDiagrammes = async (rapport) => {
  const resultat = {};
  try {
    // Évolution : seulement si la période couvre au moins deux mois
    if (rapport.recap.length >= 2) {
      const serie = (cle, libelle, type = 'bar') => ({
        type, label: libelle, data: rapport.recap.map((m) => m[cle]),
        backgroundColor: COULEURS[cle], borderColor: COULEURS[cle],
        ...(type === 'line' ? { borderWidth: 3, pointRadius: 5, cubicInterpolationMode: 'monotone', fill: false, order: 0 } : { borderRadius: 4, order: 1 }),
      });
      resultat.evolution = await dessiner(460, {
        type: 'bar',
        data: {
          labels: rapport.recap.map((m) => m.libelle),
          datasets: [
            serie('programmes', 'Programmés'),
            serie('enAttente', 'En attente de programmation'),
            ...(rapport.totalRecap.annules ? [serie('annules', 'Annulés')] : []),
            ...(rapport.totalRecap.suspendus ? [serie('suspendus', 'Suspensions')] : []),
            { ...serie('total', 'Total', 'line'), backgroundColor: '#0f172a', borderColor: '#0f172a' },
          ],
        },
        options: {
          plugins: { legend: { position: 'bottom', labels: { font: policeTexte } }, title: { display: true, text: 'Évolution mensuelle', font: policeTitre } },
          scales: { x: { ticks: { font: policeTexte } }, y: { beginAtZero: true, ticks: { precision: 0, font: policeTexte } } },
        },
      });
    }
    if (rapport.cumul.length) {
      const tries = [...rapport.cumul].sort((a, b) => b.total - a.total);
      const pile = (cle, libelle) => ({ label: libelle, data: tries.map((l) => l[cle]), backgroundColor: COULEURS[cle] });
      resultat.directions = await dessiner(460, {
        type: 'bar',
        data: {
          labels: tries.map((l) => l.direction),
          datasets: [pile('hommes', 'Hommes'), pile('femmes', 'Femmes'),
            ...(rapport.avecNonRenseigne ? [pile('nonRenseigne', 'Non renseigné')] : [])],
        },
        options: {
          plugins: { legend: { position: 'bottom', labels: { font: policeTexte } }, title: { display: true, text: 'Stagiaires programmés par direction', font: policeTitre } },
          scales: { x: { stacked: true, ticks: { font: policeTexte } }, y: { stacked: true, beginAtZero: true, ticks: { precision: 0, font: policeTexte } } },
        },
      });
      const t = rapport.totalCumul;
      const parts = [['Hommes', t.hommes, COULEURS.hommes], ['Femmes', t.femmes, COULEURS.femmes],
        ['Non renseigné', t.nonRenseigne, COULEURS.nonRenseigne]].filter(([, v]) => v > 0);
      resultat.genre = await dessiner(420, {
        type: 'doughnut',
        data: {
          labels: parts.map(([l, v]) => `${l} : ${v} (${Math.round((v / t.total) * 100)} %)`),
          datasets: [{ data: parts.map(([, v]) => v), backgroundColor: parts.map(([, , c]) => c), borderColor: '#fff', borderWidth: 3 }],
        },
        options: {
          cutout: '55%',
          plugins: { legend: { position: 'right', labels: { font: policeTexte } }, title: { display: true, text: 'Répartition par genre', font: policeTitre } },
        },
      });
    }
  } catch (e) {
    console.error('[Rapport programmation] diagrammes non générés :', e.message);
  }
  return resultat;
};

const htmlDiagrammes = (diagrammes) => {
  const images = DIAGRAMMES.filter((d) => diagrammes[d.cle]);
  if (!images.length) return '';
  return `<h2>Diagrammes</h2>${images.map((d) => `<div class="diagramme"><img alt="${echapper(d.titre)}"
    src="data:image/png;base64,${diagrammes[d.cle].toString('base64')}"></div>`).join('')}`;
};

// ============================================================ EXCEL
const POLICE = 'Times New Roman';
const BLEU = 'FF2E74B5';
const VERT = 'FF00B050';
const GRIS = 'FFF2F2F2';
const bordure = { style: 'thin', color: { argb: 'FF000000' } };
const cadre = { top: bordure, left: bordure, bottom: bordure, right: bordure };

const styler = (cell, { gras = false, fond = null, blanc = false, gauche = false } = {}) => {
  cell.font = { name: POLICE, size: 12, bold: gras, color: { argb: blanc ? 'FFFFFFFF' : 'FF000000' } };
  cell.alignment = { horizontal: gauche ? 'left' : 'center', vertical: 'middle', wrapText: true };
  cell.border = cadre;
  if (fond) cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: fond } };
};

/**
 * Écrit un tableau à partir de la colonne B : titre fusionné (facultatif), en-tête, lignes, ligne TOTAL.
 * Les totaux sont des formules Excel (SUM) pour que la DRH puisse corriger une valeur à la main.
 */
const ecrireTableau = (ws, ligneDepart, { titre, entetes, lignes, colonneTotal = false, ligneTotal = true }) => {
  let r = ligneDepart;
  const nbCol = entetes.length;
  const col = (i) => ws.getColumn(2 + i).letter;
  if (titre) {
    ws.mergeCells(r, 2, r, 1 + nbCol);
    const c = ws.getCell(r, 2);
    c.value = titre;
    styler(c, { gras: true, fond: GRIS });
    r++;
  }
  entetes.forEach((e, i) => styler(Object.assign(ws.getCell(r, 2 + i), { value: e }), { gras: true, fond: BLEU, blanc: true }));
  ws.getRow(r).height = 32;
  r++;
  const premiere = r;
  for (const valeurs of lignes) {
    valeurs.forEach((v, i) => styler(Object.assign(ws.getCell(r, 2 + i), { value: v }), { gras: i === 0, gauche: i === 0 }));
    if (colonneTotal) {
      const c = ws.getCell(r, 1 + nbCol);
      c.value = { formula: `SUM(${col(1)}${r}:${col(nbCol - 2)}${r})`, result: valeurs.slice(1, -1).reduce((a, b) => a + b, 0) };
      styler(c, { gras: true, fond: VERT });
    }
    r++;
  }
  if (ligneTotal) {
    styler(Object.assign(ws.getCell(r, 2), { value: 'TOTAL' }), { gras: true, fond: GRIS });
    for (let i = 1; i < nbCol; i++) {
      const somme = lignes.reduce((s, l) => s + (Number(l[i]) || 0), 0);
      const c = ws.getCell(r, 2 + i);
      c.value = lignes.length ? { formula: `SUM(${col(i)}${premiere}:${col(i)}${r - 1})`, result: somme } : 0;
      styler(c, { gras: true, fond: i === nbCol - 1 ? VERT : GRIS });
    }
    r++;
  }
  return r;
};

const entetesGenre = (rapport, derniere) => ['DIRECTION', 'Hommes', 'Femmes',
  ...(rapport.avecNonRenseigne ? ['Non renseigné'] : []), derniere];
const valeursGenre = (rapport, l) => [l.direction, l.hommes, l.femmes,
  ...(rapport.avecNonRenseigne ? [l.nonRenseigne] : []), l.total];

const genererExcel = async (rapport) => {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'PORTAIL-SONABHY';
  wb.created = new Date();
  const ws = wb.addWorksheet(`Rapport d'activité ${rapport.periode.entiere ? '' : `${rapport.periode.code} `}${rapport.annee}`, { views: [{ showGridLines: false }] });
  ws.getColumn(1).width = 3;
  ws.getColumn(2).width = 26;
  for (let c = 3; c <= 16; c++) ws.getColumn(c).width = 16;

  ws.mergeCells(1, 2, 1, 8);
  const t = ws.getCell(1, 2);
  t.value = `RAPPORT D'ACTIVITÉ DES STAGIAIRES – ${rapport.periode.libelle.toUpperCase()}`;
  t.font = { name: POLICE, size: 14, bold: true };
  ws.mergeCells(2, 2, 2, 8);
  const st = ws.getCell(2, 2);
  st.value = `Demandes de stage (hors renouvellements) – généré le ${fmtDate(rapport.genereLe)}`;
  st.font = { name: POLICE, size: 10, italic: true, color: { argb: 'FF555555' } };

  let r = 4;
  // 1. Un tableau par mois
  for (const m of rapport.parMois) {
    r = ecrireTableau(ws, r, {
      titre: m.libelle.toUpperCase(),
      entetes: entetesGenre(rapport, 'PROGRAMMÉS'),
      lignes: m.lignes.map((l) => valeursGenre(rapport, l)),
      colonneTotal: true,
    }) + 2;
  }
  if (!rapport.parMois.length) {
    ws.getCell(r, 2).value = `Aucun stagiaire programmé sur la période (${rapport.periode.libelle}).`;
    ws.getCell(r, 2).font = { name: POLICE, size: 12, italic: true };
    r += 3;
  }

  // 2. Récapitulatif mensuel
  r = ecrireTableau(ws, r, {
    titre: 'RÉCAPITULATIF MENSUEL',
    entetes: ['Nbre de stagiaires / mois', 'Programmés', 'Stages annulés', 'Suspensions', 'En attente de programmation', 'Total'],
    lignes: rapport.recap.map((x) => [x.libelle, x.programmes, x.annules, x.suspendus, x.enAttente, x.total]),
    colonneTotal: true,
  }) + 2;

  // 3. Synthèse
  const synthese = [
    ['Nbre programmés', rapport.totalRecap.programmes],
    ['En attente de programmation', rapport.totalRecap.enAttente],
  ];
  synthese.forEach(([l, v]) => {
    styler(Object.assign(ws.getCell(r, 2), { value: l }), { gras: true, gauche: true });
    styler(Object.assign(ws.getCell(r, 3), { value: v }), {});
    r++;
  });
  styler(Object.assign(ws.getCell(r, 2), { value: 'Nombre TOTAL de stages' }), { gras: true, gauche: true, fond: GRIS });
  styler(Object.assign(ws.getCell(r, 3), {
    value: { formula: `SUM(C${r - 2}:C${r - 1})`, result: rapport.totalRecap.programmes + rapport.totalRecap.enAttente },
  }), { gras: true, fond: VERT });
  r += 3;

  // 4. Programmés par direction et par mois
  r = ecrireTableau(ws, r, {
    titre: 'PROGRAMMÉS PAR DIRECTION ET PAR MOIS',
    entetes: ['DIRECTION', ...rapport.libellesMois.map((m) => m.toUpperCase()), 'TOTAL'],
    lignes: rapport.matrice.map((l) => [l.direction, ...l.valeurs, l.total]),
    colonneTotal: true,
  }) + 2;

  // 5. Cumul de la période
  ecrireTableau(ws, r, {
    titre: `CUMUL PAR DIRECTION – ${rapport.periode.libelle.toUpperCase()}`,
    entetes: entetesGenre(rapport, 'Total'),
    lignes: rapport.cumul.map((l) => valeursGenre(rapport, l)),
    colonneTotal: true,
  });

  // Feuille des diagrammes (images) : évolution, directions, genre
  const diagrammes = await genererDiagrammes(rapport);
  const images = DIAGRAMMES.filter((d) => diagrammes[d.cle]);
  if (images.length) {
    const wg = wb.addWorksheet('Diagrammes', { views: [{ showGridLines: false }] });
    let ligne = 1;
    for (const d of images) {
      const titre = wg.getCell(ligne, 2);
      titre.value = d.titre;
      titre.font = { name: POLICE, size: 13, bold: true };
      const id = wb.addImage({ buffer: diagrammes[d.cle], extension: 'png' });
      wg.addImage(id, { tl: { col: 1, row: ligne }, ext: { width: LARGEUR_DIAGRAMME / 1.5, height: d.hauteur / 1.5 } });
      ligne += Math.ceil(d.hauteur / 1.5 / 20) + 3;
    }
  }

  // Feuille de détail : la liste qui justifie chaque chiffre
  const wd = wb.addWorksheet('Liste des stagiaires', { views: [{ state: 'frozen', ySplit: 1 }] });
  wd.columns = [
    { header: 'Mois', key: 'mois', width: 12 },
    { header: 'Direction', key: 'direction', width: 14 },
    { header: 'Nom', key: 'nom', width: 22 },
    { header: 'Prénom', key: 'prenom', width: 26 },
    { header: 'Genre', key: 'genre', width: 10 },
    { header: 'Type de stage', key: 'typeStage', width: 18 },
    { header: 'Début', key: 'debut', width: 12 },
    { header: 'Fin', key: 'fin', width: 12 },
    { header: 'Statut', key: 'statut', width: 28 },
  ];
  rapport.detail.forEach((l) => wd.addRow({
    mois: MOIS[l.mois], direction: l.direction, nom: l.nom, prenom: l.prenom,
    genre: l.genre === 'HOMME' ? 'Homme' : (l.genre === 'FEMME' ? 'Femme' : ''),
    typeStage: l.typeStage, debut: fmtDate(l.debut), fin: fmtDate(l.fin), statut: l.statut,
  }));
  wd.eachRow((row, n) => row.eachCell((c) => {
    c.font = { name: POLICE, size: 11, bold: n === 1, color: { argb: n === 1 ? 'FFFFFFFF' : 'FF000000' } };
    c.border = cadre;
    if (n === 1) c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: BLEU } };
  }));
  if (rapport.detail.length) wd.autoFilter = { from: 'A1', to: `I${rapport.detail.length + 1}` };

  return Buffer.from(await wb.xlsx.writeBuffer());
};

// ============================================================ PDF
const tableauHtml = ({ titre, entetes, lignes, total }) => `
  <table>
    ${titre ? `<caption>${echapper(titre)}</caption>` : ''}
    <thead><tr>${entetes.map((e, i) => `<th class="${i === entetes.length - 1 ? 'tot' : ''}">${echapper(e)}</th>`).join('')}</tr></thead>
    <tbody>
      ${lignes.map((l) => `<tr>${l.map((v, i) => `<td class="${i === 0 ? 'lib' : ''}${i === l.length - 1 ? ' tot' : ''}">${echapper(v)}</td>`).join('')}</tr>`).join('')}
    </tbody>
    ${total ? `<tfoot><tr>${total.map((v, i) => `<td class="${i === 0 ? 'lib' : ''}${i === total.length - 1 ? ' tot' : ''}">${echapper(v)}</td>`).join('')}</tr></tfoot>` : ''}
  </table>`;

const genererHtml = (rapport, diagrammes = {}) => {
  const totalGenre = valeursGenre(rapport, { direction: 'TOTAL', ...rapport.totalCumul });
  const mois = rapport.parMois.map((m) => tableauHtml({
    titre: m.libelle.toUpperCase(),
    entetes: entetesGenre(rapport, 'Programmés'),
    lignes: m.lignes.filter((l) => l.total > 0).map((l) => valeursGenre(rapport, l)),
    total: valeursGenre(rapport, { direction: 'TOTAL', ...m.total }),
  })).join('');
  const tr = rapport.totalRecap;
  return `<!DOCTYPE html><html lang="fr"><head><meta charset="utf-8"><style>
    @page { size: A4; }
    body { font-family: 'Times New Roman', serif; font-size: 10pt; color: #000; margin: 0; }
    h1 { font-size: 15pt; text-align: center; margin: 0 0 2mm; }
    .sous { text-align: center; color: #555; font-size: 9pt; margin-bottom: 6mm; }
    h2 { font-size: 12pt; margin: 6mm 0 3mm; padding-bottom: 1mm; border-bottom: 2px solid #c0392b; break-after: avoid; }
    .grille { display: grid; grid-template-columns: 1fr 1fr; gap: 0 5mm; align-items: start; }
    table { width: 100%; border-collapse: collapse; break-inside: avoid; margin-bottom: 4mm; }
    caption { font-weight: bold; background: #f2f2f2; border: 1px solid #000; border-bottom: 0; padding: 1.5mm; }
    th, td { border: 1px solid #000; padding: 1.2mm 1.5mm; text-align: center; }
    th { background: #2E74B5; color: #fff; font-size: 9pt; }
    td.lib { text-align: left; font-weight: bold; }
    td.tot, th.tot { background: #00B050; color: #000; font-weight: bold; }
    tfoot td { background: #f2f2f2; font-weight: bold; }
    thead { display: table-header-group; }
    tr { break-inside: avoid; }
    .chiffres { display: flex; gap: 4mm; margin-bottom: 4mm; }
    .chiffre { flex: 1; border: 1px solid #000; padding: 2mm; text-align: center; }
    .chiffre b { display: block; font-size: 16pt; }
    .vide { font-style: italic; color: #555; }
    .petit th, .petit td { font-size: 8pt; padding: 1mm; }
    .diagramme { break-inside: avoid; margin-bottom: 4mm; text-align: center; }
    .diagramme img { width: 100%; max-height: 95mm; object-fit: contain; }
  </style></head><body>
    <h1>RAPPORT D'ACTIVITÉ DES STAGIAIRES – ${echapper(rapport.periode.libelle.toUpperCase())}</h1>
    <div class="sous">Demandes de stage (hors renouvellements) – généré le ${fmtDate(rapport.genereLe)}</div>

    <div class="chiffres">
      <div class="chiffre"><b>${tr.programmes}</b>Programmés</div>
      <div class="chiffre"><b>${tr.enAttente}</b>En attente de programmation</div>
      <div class="chiffre"><b>${tr.annules}</b>Annulés</div>
      <div class="chiffre"><b>${tr.suspendus}</b>Suspensions</div>
      <div class="chiffre"><b>${tr.programmes + tr.enAttente}</b>Nombre total de stages</div>
    </div>

    ${htmlDiagrammes(diagrammes)}

    <h2>Récapitulatif mensuel</h2>
    ${tableauHtml({
      entetes: ['Mois', 'Programmés', 'Annulés', 'Suspensions', 'En attente de programmation', 'Total'],
      lignes: rapport.recap.map((x) => [x.libelle, x.programmes, x.annules, x.suspendus, x.enAttente, x.total]),
      total: ['TOTAL', tr.programmes, tr.annules, tr.suspendus, tr.enAttente, tr.total],
    })}

    <h2>Cumul par direction</h2>
    ${rapport.cumul.length ? tableauHtml({
      entetes: entetesGenre(rapport, 'Total'),
      lignes: rapport.cumul.map((l) => valeursGenre(rapport, l)),
      total: totalGenre,
    }) : `<p class="vide">Aucun stagiaire programmé sur la période.</p>`}

    ${rapport.matrice.length ? `<h2>Programmés par direction et par mois</h2>
    <div class="petit">${tableauHtml({
      entetes: ['Direction', ...rapport.moisAffiches.map((m) => MOIS_COURTS[m]), 'Total'],
      lignes: rapport.matrice.map((l) => [l.direction, ...l.valeurs, l.total]),
      total: ['TOTAL', ...rapport.totalMatrice, rapport.totalCumul.total],
    })}</div>` : ''}

    ${mois ? `<h2>Programmation par direction, mois par mois</h2><div class="grille">${mois}</div>` : ''}
  </body></html>`;
};

const genererPdf = async (rapport) => imprimer(genererHtml(rapport, await genererDiagrammes(rapport)), {
  pied: `PORTAIL-SONABHY · Rapport d'activité des stagiaires · ${rapport.periode.libelle}`,
});

module.exports = { calculerRapport, genererExcel, genererPdf, genererHtml, genererDiagrammes, lirePeriode, MOIS };
