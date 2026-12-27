// src/utils/documentPdf.util.js
// Convention et attestation de stage en PDF, d'après les maquettes de templates/ : le texte de la maquette est
// repris ici, le fond (en-tête, pied de page, bordure) vient de templates/fonds/, tiré des fichiers Word.
const fs = require('fs');
const path = require('path');
const PDFDocument = require('pdfkit');
const { PDFDocument: PdfLib, StandardFonts, degrees, rgb } = require('pdf-lib');

const FONDS = path.join(__dirname, '../../templates/fonds');

// Noms écrits en dur dans les maquettes
const DIRECTEUR_GENERAL = 'le Camarade Docteur Patrice FOROGO, Directeur Général';
const SUFFIXE_NUMERO = '/MICA/SONABHY/DG/DCS/DRH/SAGC';

const MOIS = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'];

/** 2027-01-05 → 05 janvier 2027 */
const dateLongue = (iso) => {
  if (!iso) return '';
  const [a, m, j] = String(iso).slice(0, 10).split('-');
  return `${j} ${MOIS[Number(m) - 1]} ${a}`;
};

/** Accorde le texte de la maquette au genre du stagiaire ; sans genre connu, il reste tel quel. */
const accorder = (texte, genre) => {
  if (!genre) return texte;
  const f = genre === 'FEMME';
  return texte
    .replace(/le\/la stagiaire/g, f ? 'la stagiaire' : 'le stagiaire')
    .replace(/Le\/[Ll]a stagiaire/g, f ? 'La stagiaire' : 'Le stagiaire')
    .replace(/Le\/la Stagiaire/g, f ? 'La Stagiaire' : 'Le Stagiaire')
    .replace(/du\/de la stagiaire/g, f ? 'de la stagiaire' : 'du stagiaire')
    .replace(/au \/ à la stagiaire/g, f ? 'à la stagiaire' : 'au stagiaire')
    .replace(/le\/la Camarade/g, f ? 'la Camarade' : 'le Camarade')
    .replace(/Il\/Elle/g, f ? 'Elle' : 'Il')
    .replace(/il\/elle/g, f ? 'elle' : 'il')
    .replace(/tenu\(e\)/g, f ? 'tenue' : 'tenu')
    .replace(/placé\(e\)/g, f ? 'placée' : 'placé');
};

/** Paragraphe justifié ; **gras** dans le texte. */
const paragraphe = (doc, texte, options = {}) => {
  // Un paragraphe qui finit en gras laisse un dernier morceau vide : l'écrire (text('') sans « continued ») ne fait pas
  // descendre la ligne et le paragraphe suivant chevauchait la fin du gras. Le dernier morceau écrit clôt la ligne.
  const morceaux = texte.split('**').map((t, i) => ({ t, gras: i % 2 === 1 })).filter((m) => m.t);
  morceaux.forEach(({ t, gras }, i) => {
    doc.font(gras ? 'Times-Bold' : 'Times-Roman').fontSize(12)
      .text(t, { align: morceaux.length > 1 ? 'left' : 'justify', lineGap: 1.5, continued: i < morceaux.length - 1, ...options });
  });
  doc.moveDown(0.55);
};

const titreArticle = (doc, numero, titre) => {
  if (doc.y > doc.page.height - doc.page.margins.bottom - 70) doc.addPage();
  doc.moveDown(0.5);
  doc.font('Times-Bold').fontSize(12).text(`ARTICLE ${numero}`, { underline: true, continued: true })
    .text(` : ${titre}`, { underline: false });
  doc.moveDown(0.6);
};

const collecter = (doc) => new Promise((resolve, reject) => {
  const morceaux = [];
  doc.on('data', (d) => morceaux.push(d));
  doc.on('end', () => resolve(Buffer.concat(morceaux)));
  doc.on('error', reject);
});

const image = (doc, chemin, x, y, options) => {
  if (chemin) doc.image(chemin, x, y, options);
};

/** Bloc de signature du DRH : signature et cachet au-dessus du nom. */
const blocDrh = (doc, signataire, x, y, largeur, tailles = {}) => {
  const hauteur = tailles.hauteur ?? 70;
  image(doc, signataire?.cachet, x - 18, y - 6, { fit: [tailles.cachet ?? 80, tailles.cachet ?? 80] });
  image(doc, signataire?.signature, x + 40, y + 4, { fit: [largeur - 50, hauteur - 8], align: 'center', valign: 'center' });
  return y + hauteur;
};

const conventionCorps = async (d) => {
  const { stagiaire, signatureCandidat, signataire } = d;
  const a = (t) => accorder(t, stagiaire.genre);
  const maitre = d.genreMaitre === 'FEMME' ? 'de la' : (d.genreMaitre === 'HOMME' ? 'du' : 'du/de la');
  const maitreChargeE = d.genreMaitre === 'FEMME' ? 'chargée' : (d.genreMaitre === 'HOMME' ? 'chargé' : 'chargé(e)');

  const doc = new PDFDocument({ size: 'A4', autoFirstPage: true, margins: { top: 72, bottom: 66, left: 73, right: 68 }, bufferPages: false });
  const sortie = collecter(doc);
  const L = doc.page.width - doc.page.margins.left - doc.page.margins.right;
  // Page 1 : place de l'en-tête et du pied de page de la maquette
  doc.page.margins.bottom = 100;
  doc.y = 124;
  const gauche = doc.page.margins.left;

  doc.font('Times-Bold').fontSize(11).text(`N°  ${d.numero || '                    '}${SUFFIXE_NUMERO}`, gauche, doc.y, { continued: false });
  doc.font('Times-Roman').fontSize(11).text(`Ouagadougou, le ${dateLongue(d.dateDocument) || '……………….'}`, gauche, doc.y - 12.7, { width: L, align: 'right' });
  doc.moveDown(1.2);
  const yObjet = doc.y;
  doc.font('Times-Bold').fontSize(12).text('Objet :', gauche, yObjet + 5, { underline: true });
  doc.font('Times-Bold').fontSize(18).fillColor('#1f3fb0').text('CONVENTION DE STAGE', gauche, yObjet, { width: L, align: 'center', underline: true });
  if (d.renouvellement) doc.fontSize(12).text('(RENOUVELLEMENT)', { width: L, align: 'center' });
  doc.fillColor('black').moveDown(0.9);
  doc.x = gauche;

  doc.font('Times-Bold').fontSize(12).text('ARTICLE 1', { underline: true, continued: true })
    .font('Times-Roman').text(' : La présente convention règle les rapports entre :', { underline: false });
  doc.moveDown(0.7);
  doc.font('Helvetica-Bold').fontSize(11.5).text('D’une part, LA SOCIETE NATIONALE BURKINABE D’HYDROCARBURES (SONABHY)', { align: 'justify' });
  doc.font('Times-Bold').fontSize(12).text('01 BP 4394 Ouagadougou 01.', { align: 'center' })
    .text('TEL : 25-43-00-01 - FAX : 25-43-01-74', { align: 'center' }).text('*****', { align: 'center' });
  doc.moveDown(0.6);
  doc.text(`Représentée par : ${DIRECTEUR_GENERAL}`);
  doc.moveDown(0.6);
  doc.text('Et');
  doc.moveDown(0.6);
  paragraphe(doc, a(`D’autre part, **le/la Camarade ${stagiaire.nom}**, ${d.diplome}, option : ${d.option}. Tél. : ${d.telephone}.`));

  titreArticle(doc, 2, 'OBJET ET PROJET PEDAGOGIQUE');
  paragraphe(doc, a(`Le stage pratique en **« ${d.domaine} »** à effectuer à la SONABHY par **le/la Camarade** se déroulera du **${dateLongue(d.dateDebut)}** au **${dateLongue(d.dateFin)}** à la **Direction ${d.direction}.**`));
  [
    "Le stage a pour objet de permettre au / à la stagiaire d'acquérir une expérience pratique en lien avec sa formation. Il ne peut en aucun cas se substituer à un emploi permanent ou temporaire au sein de la SONABHY.",
    "La présente convention est signée avant l'entrée effective du/de la stagiaire à la SONABHY.",
    'Elle est portée à la connaissance du/de la stagiaire qui doit donner son consentement en y apposant sa signature précédée de la mention « lu et approuvé ».',
    "Au cas où le/la stagiaire ne se présenterait pas, il/elle est tenu(e) d'en informer la SONABHY dans un délai de deux (02) jours.",
  ].forEach((t) => paragraphe(doc, a(t)));

  titreArticle(doc, 3, 'OBLIGATIONS DE LA SONABHY');
  paragraphe(doc, a("Le stage constitue le prolongement de l'enseignement théorique. La SONABHY s'engage par conséquent à ne faire exécuter par le/la stagiaire que des travaux qui concourent à sa formation professionnelle."));
  paragraphe(doc, `${a("Le/La stagiaire est placé(e)")} sous l'encadrement ${maitre} **Camarade ${d.maitre} (${d.fonctionMaitre}) **maître de stage, ${maitreChargeE} de son suivi pédagogique et professionnel tout au long de la période de stage.`);
  paragraphe(doc, a('En aucune manière la SONABHY ne pourra tirer un profit direct de la présence du/de la stagiaire.'));

  titreArticle(doc, 4, 'OBLIGATIONS DU STAGIAIRE');
  [
    "Durant sa période de stage, le/la stagiaire est tenu(e) de respecter les dispositions du règlement intérieur de la SONABHY, notamment celles relatives aux horaires de travail, à la discipline, à la sécurité, à l'hygiène et à la protection de l'environnement.",
    "Le/La stagiaire reconnaît avoir reçu des consignes de sûreté, de sécurité, d’hygiène, de santé et de protection de l'environnement applicables à son lieu d'affectation.",
    `Il/Elle est tenu(e) d'exécuter avec diligence les tâches qui lui sont confiées dans le cadre de sa formation et de se conformer aux instructions de son maître de stage, **Camarade ${d.maitre}.**`,
    "En cas de manquement à ses obligations ou de comportements incompatibles avec les règles de l'entreprise, le Directeur Général de la SONABHY se réserve le droit de mettre fin au stage après information préalable du tuteur ou de la tutrice du/de la stagiaire.",
  ].forEach((t) => paragraphe(doc, a(t)));

  titreArticle(doc, 5, 'CONFIDENTIALITÉ');
  [
    'Le/la stagiaire est tenu(e) à une obligation de confidentialité concernant toutes les informations, documents et données de nature technique, commerciale, financière, stratégique ou administrative auxquels il/elle pourrait avoir accès dans le cadre de son stage à la SONABHY.',
    "Il/Elle s'engage à ne divulguer ni utiliser ces informations à des fins personnelles ou au profit de tiers sans autorisation préalable de la SONABHY.",
    "Cette obligation demeure applicable après la fin du stage. Tout manquement pourra entraîner la cessation immédiate du stage, sans préjudice des actions que la SONABHY pourrait engager.",
  ].forEach((t) => paragraphe(doc, a(t)));

  titreArticle(doc, 6, 'RÉMUNÉRATION');
  paragraphe(doc, 'Le stage ne donne lieu à aucune rémunération, sauf disposition contraire arrêtée par le Directeur Général.');

  titreArticle(doc, 7, 'ACCÈS AUX INSTALLATIONS ET AUX ZONES SENSIBLES');
  [
    'Compte tenu de la nature des activités de la SONABHY, l’accès aux dépôts et autres zones sensibles est soumis à l’autorisation préalable des responsables habilités ainsi qu’au respect strict des règles d’hygiène, de sécurité et d’environnement (HSE) en vigueur au sein de la Société.',
    'Le/La stagiaire s’engage à respecter les règles de sûreté, de sécurité, d’hygiène et de protection de l’environnement applicables au sein de la SONABHY, ainsi que toutes les consignes particulières qui lui seront communiquées par les responsables des sites visités.',
    'L’accès aux dépôts ou à tout autre site sensible de la SONABHY est subordonné au respect des consignes de sécurité en vigueur et au port effectif des équipements de protection individuelle (EPI) requis pour toute intervention ou visite dudit site. La SONABHY veille à ce que le/la stagiaire dispose des équipements de protection individuelle (EPI) adaptés avant toute intervention ou visite du site.',
    'Tout manquement aux consignes HSE peut entraîner la cessation immédiate du stage.',
  ].forEach((t) => paragraphe(doc, a(t)));

  titreArticle(doc, 8, 'COUVERTURE SOCIALE ET RISQUES PROFESSIONNELS');
  [
    'Le/La stagiaire bénéficie, le cas échéant, de la couverture prévue par les textes légaux et réglementaires en vigueur en matière de risques professionnels.',
    'Les formalités requises auprès des organismes compétents sont accomplies, le cas échéant, par la SONABHY, conformément aux dispositions légales et réglementaires en vigueur.',
    'Le/la stagiaire est tenu(e) de signaler immédiatement à son maître de stage ou à tout responsable habilité tout accident ou incident survenu dans le cadre du stage.',
    'En cas d’affectation sur un site opérationnel ou dans une zone à risques, le/la stagiaire doit respecter strictement les consignes de sécurité applicables.',
  ].forEach((t) => paragraphe(doc, a(t)));

  titreArticle(doc, 9, 'ATTESTATION DE STAGE');
  paragraphe(doc, "La délivrance de l'attestation de stage est subordonnée à l'accomplissement effectif du stage ainsi qu'à la production d'un rapport de fin de stage visé par le maître de stage.");
  paragraphe(doc, 'Le rapport doit être transmis à la Direction des Ressources Humaines dans un délai maximal d’un (01) mois à compter de la date de fin du stage.');

  titreArticle(doc, 10, 'DURÉE DU STAGE');
  paragraphe(doc, a(`La présente convention est conclue pour la durée du stage pratique à effectuer du **${dateLongue(d.dateDebut)}** au **${dateLongue(d.dateFin)}** par **le/la Camarade ${stagiaire.nom}.**`));
  paragraphe(doc, "Elle prend fin automatiquement à l'expiration de cette période, sauf résiliation anticipée dans les conditions prévues par la présente convention.");

  titreArticle(doc, 11, 'RESILIATION ANTICIPEE');
  doc.font('Times-Roman').fontSize(12).text('Le stage peut être interrompu avant son terme :', { lineGap: 1.5 });
  ['à la demande motivée du/de la stagiaire,', 'pour des raisons pédagogiques dûment justifiées,', 'en cas de manquement grave du/de la stagiaire à ses obligations,', 'pour tout motif légitime apprécié par la SONABHY.']
    .forEach((t) => doc.text(`- ${a(t)}`, { lineGap: 1.5 }));
  doc.moveDown(0.55);
  paragraphe(doc, 'Toute résiliation anticipée doit être notifiée par écrit.');
  paragraphe(doc, a("À la fin du stage ou en cas de cessation anticipée, le/la stagiaire est tenu(e) de restituer immédiatement tout document, badge, clé, équipement ou matériel mis à sa disposition par la SONABHY."));

  // L'article 12 reste avec les signatures, comme sur la maquette : une page de signatures seule ne vaut rien
  if (doc.y > doc.page.height - doc.page.margins.bottom - 400) doc.addPage();
  titreArticle(doc, 12, 'REGLEMENT DES DIFFERENDS');
  paragraphe(doc, "Les parties s'engagent à rechercher une solution amiable à tout différend relatif à l'interprétation ou à l'exécution de la présente convention.");
  paragraphe(doc, 'À défaut d\'accord amiable, le différend sera traité conformément aux textes en vigueur au Burkina Faso.');

  doc.moveDown(1);
  doc.font('Times-Roman').fontSize(12).text(`Fait à Ouagadougou, le ${dateLongue(d.dateDocument) || '................................'}`, { width: L, align: 'right' });
  doc.moveDown(1);

  const y = doc.y;
  const xStagiaire = gauche + 8;
  const xDrh = gauche + 250;
  const largeurBloc = L - 250;
  doc.text(a('Le/la Stagiaire,'), xStagiaire, y, { width: 220 });
  doc.text('(Précédée de la mention manuscrite', { width: 220 }).text('« Lu et approuvé »)', { width: 220 });
  doc.text('P/le Directeur Général et par délégation,', xDrh, y, { width: largeurBloc });
  doc.text(signataire?.interim ? 'le Directeur des Ressources Humaines par intérim,' : 'le Directeur des Ressources Humaines,', { width: largeurBloc });

  const ySignature = y + 48;
  // La mention « Lu et approuvé » est écrite sur la feuille : la photo garde tout, sans recouvrir le nom
  image(doc, signatureCandidat, xStagiaire, ySignature, { fit: [220, 72], valign: 'center' });
  const yNoms = blocDrh(doc, signataire, xDrh, ySignature, largeurBloc, { hauteur: 74 }) + 4;
  doc.font('Times-Bold').text(stagiaire.nom, xStagiaire, yNoms, { width: 220, underline: true });
  doc.text(signataire?.nom || '', xDrh, yNoms, { width: largeurBloc, underline: true });
  if (signataire?.titre) doc.font('Times-Roman').text(signataire.titre, { width: largeurBloc });

  doc.y = Math.max(doc.y, yNoms + 45) + 24;
  doc.x = gauche;
  doc.font('Times-Bold').text('Ampliations', { underline: true });
  doc.font('Times-Roman').text('   •  ANPE', { underline: false }).text('   •  DRTSS/C');
  doc.end();
  return sortie;
};

const attestationCorps = async (d) => {
  const { stagiaire, signataire } = d;
  const doc = new PDFDocument({ size: [841.9, 595.3], margins: { top: 0, bottom: 0, left: 0, right: 0 } });
  const sortie = collecter(doc);
  const gauche = 92;
  const largeur = 841.9 - gauche - 80;

  doc.font('Times-Bold').fontSize(9.5).text(`N°  ${d.numero || ''}${SUFFIXE_NUMERO}`, 130, 196);
  doc.font('Times-Roman').fontSize(9.5).text(`Ouagadougou, le ${dateLongue(d.dateDocument) || '………………………'}`, 500, 196, { width: 255, align: 'right' });
  doc.font('Times-Bold').fontSize(32).text('ATTESTATION DE STAGE', gauche, 212, { width: largeur, align: 'center' });

  const qualite = signataire?.interim ? 'Directeur des Ressources Humaines par intérim' : 'Directeur des Ressources Humaines';
  const camarade = accorder('le/la Camarade', stagiaire.genre);
  doc.y = 268;
  doc.x = gauche;
  doc.font('Helvetica').fontSize(11.5).text('Je soussigné, ', gauche + 44, 268, { continued: true, width: largeur - 44, lineGap: 3 })
    .font('Helvetica-Bold').text(signataire?.nom || '', { continued: true })
    .font('Helvetica').text(`, ${qualite} de la Société Nationale Burkinabè d’Hydrocarbures (SONABHY), atteste que ${camarade.split(' ')[0]} `, { continued: true })
    .font('Helvetica-Bold').text(`Camarade ${stagiaire.nom}`, { continued: true })
    .font('Helvetica').text(' a effectué un stage pratique en ', { continued: true })
    .font('Helvetica-Bold').text(`« ${d.domaine} »`, { continued: true })
    .font('Helvetica').text(' dans notre société du ', { continued: true })
    .font('Helvetica-Bold').text(dateLongue(d.dateDebut), { continued: true })
    .font('Helvetica').text(' au ', { continued: true })
    .font('Helvetica-Bold').text(`${dateLongue(d.dateFin)}.`);
  doc.font('Helvetica').text('En foi de quoi, la présente attestation est établie pour servir et valoir ce que de droit.', gauche + 44, doc.y + 12);

  const xDrh = 545;
  const yDrh = 362;
  doc.fontSize(11).text('P/le Directeur Général et par délégation,', xDrh, yDrh, { width: 215 });
  doc.text(signataire?.interim ? 'le Directeur des Ressources Humaines par intérim,' : 'le Directeur des Ressources Humaines,', { width: 215 });
  const yImages = doc.y + 2;
  blocDrh(doc, signataire, xDrh, yImages, 215, { hauteur: 48, cachet: 60 });
  doc.font('Helvetica-Bold').fontSize(11).text(signataire?.nom || '', xDrh, yImages + 49, { width: 215, underline: true });
  if (signataire?.titre) doc.font('Helvetica').fontSize(10).text(signataire.titre, { width: 215 });
  doc.end();
  return sortie;
};

/** Pose le corps sur le fond de la maquette ; un document non signé porte la mention PROJET. */
const assembler = async (corps, fond, pagesAvecFond, projet) => {
  const sortie = await PdfLib.create();
  const source = await PdfLib.load(corps);
  const pagesCorps = await sortie.embedPdf(corps, source.getPageIndices());
  const [pageFond] = await sortie.embedPdf(fs.readFileSync(path.join(FONDS, fond)), [0]);
  const police = await sortie.embedFont(StandardFonts.HelveticaBold);

  pagesCorps.forEach((pageCorps, i) => {
    const page = sortie.addPage([pageCorps.width, pageCorps.height]);
    if (i < pagesAvecFond) page.drawPage(pageFond, { x: 0, y: 0, width: pageCorps.width, height: pageCorps.height });
    page.drawPage(pageCorps, { x: 0, y: 0 });
    if (projet) {
      page.drawText('PROJET', {
        x: pageCorps.width * 0.2, y: pageCorps.height * 0.3, size: 96, font: police,
        color: rgb(0.75, 0.75, 0.75), opacity: 0.3, rotate: degrees(40),
      });
    }
  });
  return Buffer.from(await sortie.save());
};

const genererConvention = async (d) => assembler(await conventionCorps(d), 'convention.pdf', 1, !d.signataire?.signature);
const genererAttestation = async (d) => assembler(await attestationCorps(d), 'attestation.pdf', 1, !d.signataire?.signature);

module.exports = { genererConvention, genererAttestation, dateLongue, accorder };
