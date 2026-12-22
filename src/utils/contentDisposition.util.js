/**
 * En-tête Content-Disposition sûr pour un nom de fichier quelconque (2026-12-22).
 *
 * Node refuse dans un en-tête tout caractère au-delà de U+00FF (« ’ », « — », « Ǹ »…) : setHeader
 * levait ERR_INVALID_CHAR et le téléchargement échouait (« Convention de stage non trouvée »).
 * On envoie donc un nom ASCII de repli (filename=) et le vrai nom encodé (filename*=UTF-8''…, RFC 6266),
 * que les navigateurs utilisent en priorité. Retire aussi les retours à la ligne et guillemets (injection CRLF).
 */
const nomAscii = (nom) => String(nom)
  .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .replace(/[\u2018\u2019\u201B\u2032]/g, "'")
  .replace(/[\u2013\u2014]/g, '-')
  .replace(/[^\x20-\x7E]/g, '_')
  .replace(/["\\]/g, '_');

const encoderRfc5987 = (nom) => encodeURIComponent(nom)
  .replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());

const dispositionFichier = (type, nom) => {
  const propre = String(nom || 'document.pdf').replace(/[\r\n"]/g, '_');
  return `${type}; filename="${nomAscii(propre)}"; filename*=UTF-8''${encoderRfc5987(propre)}`;
};

module.exports = { dispositionFichier };
