// =============================================================================
// Migration : noms de fichiers accentués abîmés à l'envoi (« numÃ©rique.pdf » → « numérique.pdf ») — 2026-12-12
//
// Cause : multer lisait le nom envoyé par le navigateur (UTF-8) comme du latin1. Corrigé pour les nouveaux envois
// (defParamCharset: 'utf8' sur toutes les configurations multer). Cette migration répare les noms déjà enregistrés,
// dans toutes les colonnes *_filename de la base. Seuls les NOMS changent : les fichiers sur disque (*_path) et leur
// contenu ne sont pas touchés.
//
// Sûreté : un nom n'est réécrit que si la conversion est exacte (le nom réparé, ré-abîmé, redonne exactement l'ancien)
// et ne produit aucun caractère invalide. Sinon il est laissé tel quel et signalé. Idempotent : un nom déjà réparé ne
// contient plus de « Ã » / « Â » et n'est plus sélectionné. Tout se fait dans une transaction.
//
// Vérification (avant / après) : pour chaque colonne, SELECT COUNT(*) FROM <table> WHERE <col> LIKE BINARY '%Ã%'
//   OR <col> LIKE BINARY '%Â%';
// Retour arrière : restaurer la sauvegarde de la base faite avant `npm run migrate` (les anciens noms n'ont aucune
//   valeur : ils étaient abîmés).
// =============================================================================

/** « numÃ©rique » → « numérique » ; null si le texte n'est pas un nom UTF-8 lu en latin1. */
const reparerNom = (nom) => {
  if (typeof nom !== 'string' || !/[ÃÂ]/.test(nom)) return null;
  if (/[^\u0000-ÿ]/.test(nom)) return null;                 // contient déjà un caractère hors latin1 : pas ce cas
  const repare = Buffer.from(nom, 'latin1').toString('utf8');
  if (repare.includes('�')) return null;                    // octets invalides : conversion douteuse
  if (Buffer.from(repare, 'utf8').toString('latin1') !== nom) return null; // aller-retour inexact
  return repare === nom ? null : repare;
};

const up = async (connection, { log = () => {} } = {}) => {
  const [colonnes] = await connection.query(
    `SELECT c.TABLE_NAME AS t, c.COLUMN_NAME AS col, k.COLUMN_NAME AS pk
       FROM information_schema.COLUMNS c
       JOIN information_schema.KEY_COLUMN_USAGE k
         ON k.TABLE_SCHEMA = c.TABLE_SCHEMA AND k.TABLE_NAME = c.TABLE_NAME AND k.CONSTRAINT_NAME = 'PRIMARY'
      WHERE c.TABLE_SCHEMA = DATABASE() AND c.COLUMN_NAME LIKE '%filename%' AND c.TABLE_NAME <> '_migrations_history'
      ORDER BY c.TABLE_NAME, c.COLUMN_NAME`
  );

  let repares = 0;
  const laisses = [];
  await connection.beginTransaction();
  try {
    for (const { t, col, pk } of colonnes) {
      const [lignes] = await connection.query(
        `SELECT \`${pk}\` AS id, \`${col}\` AS nom FROM \`${t}\` WHERE \`${col}\` LIKE BINARY '%Ã%' OR \`${col}\` LIKE BINARY '%Â%'`
      );
      let n = 0;
      for (const { id, nom } of lignes) {
        const repare = reparerNom(nom);
        if (!repare) { laisses.push(`${t}.${col} #${id}`); continue; }
        await connection.query(`UPDATE \`${t}\` SET \`${col}\` = ? WHERE \`${pk}\` = ?`, [repare, id]);
        n += 1;
      }
      if (n) log(`${t}.${col} : ${n} nom(s) réparé(s)`);
      repares += n;
    }
    await connection.commit();
  } catch (err) {
    await connection.rollback();
    throw err;
  }
  log(`Total : ${repares} nom(s) de fichier réparé(s).`);
  if (laisses.length) log(`Laissés tels quels (conversion douteuse) : ${laisses.length} — ${laisses.slice(0, 20).join(', ')}`);
};

module.exports = { up, reparerNom };
