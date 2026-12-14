// src/services/excel.service.js
// Service partagé de génération de rapports Excel (.xlsx) — pendant du
// pdf.service.js pour les exports qui ont besoin de mise en forme (police,
// couleurs) et de graphiques, ce qu'un simple CSV ne permet pas.
const ExcelJS = require('exceljs');
const {
  genBarChart, genDonutChart, genLineChart, libelleStatut, couleurStatut, COLONNES_STATUT,
} = require('./pdf.service');

const ROUGE  = 'FFDC2626';
const NOIR   = 'FF0F172A';
const GRIS_C = 'FFF1F5F9';
const BLANC  = 'FFFFFFFF';

const FONT_NOM = 'Times New Roman';


/**
 * Génère un classeur Excel avec une feuille "Résumé" (cartes de stats +
 * graphiques image) et une feuille "Détails" (tableau complet), en Times New
 * Roman. Miroir du rapport PDF (genererRapportPDF) pour la cohérence visuelle.
 */
async function genererRapportExcel({
  titre,
  module,
  statsCards,
  parStatut,
  parDirection,
  parMois = [],
  colonnes,
  lignes,
}) {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'PORTAIL SONABHY';
  workbook.created = new Date();

  // ═══════════════════════════════════════════════════════════
  // Feuille "Résumé"
  // ═══════════════════════════════════════════════════════════
  const resume = workbook.addWorksheet('Résumé', {
    properties: { defaultColWidth: 14 },
  });

  resume.mergeCells('A1:H1');
  const titreCell = resume.getCell('A1');
  titreCell.value = titre;
  titreCell.font = { name: FONT_NOM, size: 20, bold: true, color: { argb: BLANC } };
  titreCell.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
  titreCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: ROUGE } };
  resume.getRow(1).height = 40;

  resume.mergeCells('A2:H2');
  const sousTitre = resume.getCell('A2');
  sousTitre.value = `${module} — Généré le ${new Date().toLocaleDateString('fr-FR')} à ${new Date().toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })} — PORTAIL SONABHY`;
  sousTitre.font = { name: FONT_NOM, size: 10, italic: true, color: { argb: 'FF64748B' } };
  resume.getRow(2).height = 20;

  // Cartes de statistiques
  let col = 1;
  const rowStats = 4;
  statsCards.forEach((s) => {
    const cell = resume.getCell(rowStats, col);
    const labelCell = resume.getCell(rowStats + 1, col);
    cell.value = s.val;
    cell.font = { name: FONT_NOM, size: 18, bold: true, color: { argb: hexToArgb(s.color || '#dc2626') } };
    cell.alignment = { horizontal: 'center' };
    labelCell.value = s.label;
    labelCell.font = { name: FONT_NOM, size: 9, color: { argb: 'FF64748B' } };
    labelCell.alignment = { horizontal: 'center' };
    [cell, labelCell].forEach((c) => {
      c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: GRIS_C } };
    });
    col += 2;
  });
  resume.getRow(rowStats).height = 26;

  let rowCursor = rowStats + 4;

  // Graphique répartition par statut (donut)
  if (parStatut.length > 0) {
    const header = resume.getCell(rowCursor, 1);
    header.value = 'Répartition par statut';
    header.font = { name: FONT_NOM, size: 12, bold: true, color: { argb: BLANC } };
    resume.mergeCells(rowCursor, 1, rowCursor, 8);
    header.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: ROUGE } };
    resume.getRow(rowCursor).height = 22;
    rowCursor += 1;

    const donutBuf = await genDonutChart(
      parStatut.map((s) => s.label),
      parStatut.map((s) => s.count),
      parStatut.map((s) => couleurStatut(s.key))
    );
    const imgId = workbook.addImage({ buffer: donutBuf, extension: 'png' });
    resume.addImage(imgId, {
      tl: { col: 0, row: rowCursor - 1 },
      ext: { width: 400, height: 210 },
    });
    rowCursor += 12;
  }

  // Graphique répartition par direction (barres)
  if (parDirection.length > 0) {
    const header = resume.getCell(rowCursor, 1);
    header.value = 'Répartition par direction';
    header.font = { name: FONT_NOM, size: 12, bold: true, color: { argb: BLANC } };
    resume.mergeCells(rowCursor, 1, rowCursor, 8);
    header.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: ROUGE } };
    resume.getRow(rowCursor).height = 22;
    rowCursor += 1;

    const barBuf = await genBarChart(
      parDirection.map((d) => d.label),
      parDirection.map((d) => d.count),
      parDirection.map(() => '#dc2626')
    );
    const imgId = workbook.addImage({ buffer: barBuf, extension: 'png' });
    resume.addImage(imgId, {
      tl: { col: 0, row: rowCursor - 1 },
      ext: { width: 400, height: 210 },
    });
    rowCursor += 12;
  }

  // Évolution mensuelle (courbe), comme dans le rapport PDF
  if (parMois.length > 1) {
    const header = resume.getCell(rowCursor, 1);
    header.value = 'Évolution mensuelle';
    header.font = { name: FONT_NOM, size: 12, bold: true, color: { argb: BLANC } };
    resume.mergeCells(rowCursor, 1, rowCursor, 8);
    header.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: ROUGE } };
    resume.getRow(rowCursor).height = 22;
    rowCursor += 1;

    const lineBuf = await genLineChart(parMois.map((m) => m.mois), parMois.map((m) => m.count));
    const imgId = workbook.addImage({ buffer: lineBuf, extension: 'png' });
    resume.addImage(imgId, {
      tl: { col: 0, row: rowCursor - 1 },
      ext: { width: 400, height: 210 },
    });
  }

  // ═══════════════════════════════════════════════════════════
  // Feuille "Détails"
  // ═══════════════════════════════════════════════════════════
  const details = workbook.addWorksheet('Détails', {
    views: [{ state: 'frozen', ySplit: 1 }], // fige la ligne d'en-tête
  });

  details.columns = colonnes.map((c) => ({
    header: c.label,
    key: c.key,
    width: Math.max(10, Math.round((c.width || 60) / 5.5)),
  }));

  details.getRow(1).eachCell((cell) => {
    cell.font = { name: FONT_NOM, size: 10, bold: true, color: { argb: BLANC } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: NOIR } };
    cell.alignment = { vertical: 'middle', horizontal: 'left' };
  });
  details.getRow(1).height = 20;

  const isStatutCol = colonnes.findIndex((c) => COLONNES_STATUT.includes(c.key));
  lignes.forEach((row, i) => {
    // Statut : libellé lisible dans la cellule, couleur de l'application
    const codeStatut = isStatutCol >= 0 ? row[colonnes[isStatutCol].key] : null;
    const excelRow = details.addRow(isStatutCol >= 0
      ? { ...row, [colonnes[isStatutCol].key]: libelleStatut(codeStatut) }
      : row);
    excelRow.eachCell((cell, colNumber) => {
      cell.font = { name: FONT_NOM, size: 10 };
      cell.alignment = { vertical: 'top', wrapText: true };
      if (i % 2 === 1) {
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF8FAFC' } };
      }
      if (colNumber - 1 === isStatutCol) {
        if (codeStatut) cell.font = { name: FONT_NOM, size: 10, bold: true, color: { argb: hexToArgb(couleurStatut(codeStatut)) } };
      }
    });
  });

  details.autoFilter = { from: 'A1', to: { row: 1, column: colonnes.length } };

  return workbook.xlsx.writeBuffer();
}

function hexToArgb(hex) {
  return 'FF' + hex.replace('#', '').toUpperCase();
}

module.exports = { genererRapportExcel };
