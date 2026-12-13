// src/services/impressionPdf.service.js
// PDF imprimés par Chrome (Puppeteer), comme dans MICA : vraie pagination (lignes jamais coupées,
// en-têtes de tableau répétés, numéros de page), texte net et sélectionnable.
//
// Le HTML reçu est rendu dans un Chrome isolé : JavaScript désactivé et toute requête réseau ou fichier
// refusée (seules les images intégrées data: passent). Une page ne peut donc rien lire ni rien appeler.
// Chrome est téléchargé par `npm install` (postinstall) dans `.cache/puppeteer` du projet (.puppeteerrc.cjs),
// pour que le service PM2 le trouve quel que soit le compte qui le lance.
// (pdf.service.js, lui, dessine les anciens rapports avec pdfkit.)
const MAX_SIMULTANES = 2;
const DELAI_MS = 60000;

let navigateur = null;
let enCours = 0;
const attente = [];

const obtenirNavigateur = async () => {
  if (navigateur && navigateur.connected) return navigateur;
  // Chargé à la demande : le reste de l'application démarre même si Chrome manque
  const puppeteer = require('puppeteer');
  navigateur = await puppeteer.launch({
    headless: true,
    args: ['--disable-gpu', '--disable-extensions', '--no-first-run', '--disable-background-networking'],
  });
  navigateur.on('disconnected', () => { navigateur = null; });
  return navigateur;
};

// Au plus MAX_SIMULTANES impressions en même temps : les suivantes attendent leur tour
const prendreTour = () => new Promise((ok) => {
  if (enCours < MAX_SIMULTANES) { enCours++; ok(); } else attente.push(ok);
});
const rendreTour = () => {
  const suivant = attente.shift();
  if (suivant) suivant(); else enCours--;
};

const echapper = (t) => String(t ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));

/**
 * @param {string} html  document HTML complet (styles compris)
 * @param {{ paysage?: boolean, pied?: string }} options
 * @returns {Promise<Buffer>}
 */
const imprimer = async (html, { paysage = false, pied = '' } = {}) => {
  await prendreTour();
  let page = null;
  try {
    const nav = await obtenirNavigateur();
    page = await nav.newPage();
    await page.setJavaScriptEnabled(false);
    await page.setRequestInterception(true);
    page.on('request', (r) => (r.url().startsWith('data:') ? r.continue() : r.abort()));
    page.setDefaultTimeout(DELAI_MS);
    await page.setContent(html, { waitUntil: 'load', timeout: DELAI_MS });
    const pdf = await page.pdf({
      format: 'A4',
      landscape: paysage,
      printBackground: true,
      margin: { top: '10mm', right: '10mm', bottom: '14mm', left: '10mm' },
      displayHeaderFooter: true,
      headerTemplate: '<span></span>',
      footerTemplate: `<div style="width:100%;font-family:'Times New Roman',serif;font-size:8pt;color:#555;padding:0 10mm;display:flex;justify-content:space-between">
        <span>${echapper(pied)}</span><span>Page <span class="pageNumber"></span> / <span class="totalPages"></span></span></div>`,
      timeout: DELAI_MS,
    });
    return Buffer.from(pdf);
  } finally {
    if (page) await page.close().catch(() => {});
    rendreTour();
  }
};

// Pas d'écouteur SIGINT / SIGTERM ici : il empêcherait l'arrêt normal du serveur. Puppeteer ferme
// lui-même Chrome à l'arrêt du processus (handleSIGINT / handleSIGTERM / handleSIGHUP par défaut).
const fermer = async () => { if (navigateur) await navigateur.close().catch(() => {}); };

module.exports = { imprimer, echapper, fermer };
