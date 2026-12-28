// scripts/verifier-depots-interrompus.js — LECTURE SEULE (uniquement des SELECT, aucun fichier modifié)
// Jusqu'au 2026-12-28, PM2 surveillait le dossier de l'application : chaque fichier déposé relançait le portail
// et pouvait interrompre le dépôt en cours. Ce script cherche les traces de ces interruptions :
//   1. dépôts qui ont relancé le portail (journal de PM2) et dont des fichiers ne sont rattachés à aucun dossier ;
//   2. documents enregistrés en base dont le fichier manque.
// Usage, dans le dossier du backend : node scripts/verifier-depots-interrompus.js
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const mysql = require('mysql2/promise');
const env = require('../src/config/env');

const UPLOADS = process.env.UPLOADS_ROOT || path.join(__dirname, '..', 'uploads');
const PM2_LOG = path.join(process.env.PM2_HOME || path.join(os.homedir(), '.pm2'), 'pm2.log');
const MEME_DEPOT_MS = 60_000; // fichiers enregistrés à moins d'une minute d'écart, même dossier : un seul dépôt

const empreinte = (fichier) => crypto.createHash('sha256').update(fs.readFileSync(fichier)).digest('hex');
const date = (ms) => new Date(ms).toLocaleString('fr-FR');

const lister = (dossier, rel = 'uploads') => fs.readdirSync(dossier, { withFileTypes: true }).flatMap((e) => {
  const complet = path.join(dossier, e.name);
  if (e.isDirectory()) return lister(complet, `${rel}/${e.name}`);
  const { size, mtimeMs } = fs.statSync(complet);
  // Le nom commence par l'heure du dépôt ; mtime change si le fichier est copié
  return [{ rel: `${rel}/${e.name}`, dossier: rel, complet, taille: size, quand: Number(/^(\d{13})-/.exec(e.name)?.[1]) || mtimeMs }];
});

(async () => {
  const db = await mysql.createConnection({
    host: env.DB_HOST, port: env.DB_PORT, user: env.DB_USER, password: env.DB_PASSWORD, database: env.DB_NAME,
  });
  try {
    await db.query('SET SESSION TRANSACTION READ ONLY');

    // Toutes les colonnes de chemin de la base
    const [colonnes] = await db.query(
      `SELECT TABLE_NAME AS t, COLUMN_NAME AS c FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND COLUMN_NAME LIKE '%\\_path'`);
    const references = new Map();
    for (const { t, c } of colonnes) {
      const [lignes] = await db.query(`SELECT \`${c}\` AS chemin FROM \`${t}\` WHERE \`${c}\` LIKE 'uploads/%'`);
      for (const { chemin } of lignes) references.set(chemin, `${t}.${c}`);
    }

    const fichiers = lister(UPLOADS).sort((a, b) => a.quand - b.quand);
    const presents = new Set(fichiers.map((f) => f.rel));
    const orphelins = fichiers.filter((f) => !references.has(f.rel));

    // Même contenu déjà rattaché à un dossier : la personne a recommencé avec succès, rien n'est perdu
    const tailles = new Set(orphelins.map((f) => f.taille));
    const rattaches = new Set(fichiers.filter((f) => references.has(f.rel) && tailles.has(f.taille)).map((f) => empreinte(f.complet)));

    // Fichiers qui ont relancé le portail, d'après le journal de PM2
    const relances = new Set();
    if (fs.existsSync(PM2_LOG)) {
      for (const [, chemin] of fs.readFileSync(PM2_LOG, 'utf8').matchAll(/Change detected on path (uploads\S+)/g)) relances.add(chemin.replace(/\\/g, '/'));
    }

    // Dépôts entiers (fichiers rattachés ou non), puis seulement ceux qui ont relancé le portail
    const depots = [];
    for (const f of fichiers) {
      const depot = depots.findLast((d) => d.dossier === f.dossier && f.quand - d.fin <= MEME_DEPOT_MS);
      if (depot) { depot.fichiers.push(f); depot.fin = f.quand; } else depots.push({ dossier: f.dossier, debut: f.quand, fin: f.quand, fichiers: [f] });
    }
    const coupes = depots.filter((d) => d.fichiers.some((f) => relances.has(f.rel)));
    const perdus = (d) => d.fichiers.filter((f) => !references.has(f.rel) && !rattaches.has(empreinte(f.complet)));
    const aVerifier = coupes.map((d) => ({ ...d, perdus: perdus(d) })).filter((d) => d.perdus.length);
    const effaces = [...relances].filter((rel) => !presents.has(rel));

    console.log(`\n${fichiers.length} fichiers, ${references.size} chemins en base.`);
    if (!fs.existsSync(PM2_LOG)) console.log(`\n⚠ Journal PM2 introuvable (${PM2_LOG}) : dépôts interrompus impossibles à repérer.`);
    console.log(`\n=== 1. Dépôts qui ont relancé le portail : ${coupes.length} ===`);
    console.log(`Bien enregistrés, ou refaits ensuite : ${coupes.length - aVerifier.length}`);
    console.log(`À VÉRIFIER (fichiers rattachés à aucun dossier) : ${aVerifier.length}`);
    for (const d of aVerifier) {
      console.log(`  ${date(d.debut)} | ${d.dossier} | ${d.perdus.length} fichier(s) sur ${d.fichiers.length}`);
      for (const f of d.perdus) console.log(`     ${f.rel}`);
    }
    if (effaces.length) console.log(`Fichiers effacés depuis (remplacés ou supprimés) : ${effaces.length}`);
    for (const rel of effaces) console.log(`     ${date(Number(/(\d{13})-/.exec(rel)?.[1]) || 0)} | ${rel}`);
    console.log(`(Pour information : ${orphelins.length} fichiers non rattachés en tout, surtout d'anciennes versions remplacées.)`);

    const manquants = [...references].filter(([chemin]) => !presents.has(chemin));
    console.log(`\n=== 2. Documents en base dont le fichier manque : ${manquants.length} ===`);
    for (const [chemin, colonne] of manquants) console.log(`${colonne} | ${chemin}`);
    console.log('\nRien n\'a été modifié.');
  } finally {
    await db.end();
  }
})().catch((err) => { console.error('Échec :', err.message); process.exitCode = 1; });
