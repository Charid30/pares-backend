// Noms de fichiers avec « ’ », « — » ou caractères abîmés : l'en-tête ne doit plus faire échouer le téléchargement.
const http = require('http');
const { dispositionFichier } = require('../contentDisposition.util');

const accepte = (valeur) => {
  const res = new http.ServerResponse({ method: 'GET' });
  res.setHeader('Content-Disposition', valeur);
  return res.getHeader('Content-Disposition');
};

test.each([
  'Convention de stage de SAM Kiswendsida ThǸodore.pdf',
  'Convention — O’Neil.pdf',
  'Théodore.pdf',
  'a"b\r\nc.pdf',
])('nom accepté par Node : %s', (nom) => {
  const v = dispositionFichier('attachment', nom);
  expect(() => accepte(v)).not.toThrow();
  expect(v).not.toMatch(/[\r\n]/);
});

test('le vrai nom est transmis encodé (filename*) et un nom ASCII sert de repli', () => {
  const v = dispositionFichier('inline', 'Convention — Théodore.pdf');
  expect(v).toBe(`inline; filename="Convention - Theodore.pdf"; filename*=UTF-8''Convention%20%E2%80%94%20Th%C3%A9odore.pdf`);
});

test('nom absent : document.pdf', () => {
  expect(dispositionFichier('attachment')).toContain('filename="document.pdf"');
});
