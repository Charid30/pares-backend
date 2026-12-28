// Fichier CSV ouvert par Excel : séparateur « ; », UTF-8 avec BOM.
// Une cellule saisie par un candidat qui commence par = + - @ serait exécutée comme une formule : elle est neutralisée.
const cellule = (v) => {
  const texte = String(v ?? '');
  return `"${(/^[=+\-@\t\r]/.test(texte) ? `'${texte}` : texte).replace(/"/g, '""')}"`;
};

const versCsv = (entetes, lignes) =>
  '\uFEFF' + [entetes, ...lignes].map((l) => l.map(cellule).join(';')).join('\r\n');

module.exports = { versCsv };
