// src/services/decoration.service.js
// Décorations de fêtes (Noël, fin d'année, Tabaski) : l'admin les active et choisit la période ;
// l'affichage commence et s'arrête seul aux dates choisies (jours inclus). Une seule fête à la fois.
const { Op } = require('sequelize');
const { DecorationFete } = require('../models');

const FETES = { NOEL: 'Noël', FIN_ANNEE: 'Fin d\'année', TABASKI: 'Tabaski' };
const PORTEES = ['PARTOUT', 'ACCUEIL'];
const MESSAGE_MAX = 80;

const deux = (n) => String(n).padStart(2, '0');
/** Date du jour du serveur, AAAA-MM-JJ (comparable aux DATEONLY). */
const aujourdhui = (d = new Date()) => `${d.getFullYear()}-${deux(d.getMonth() + 1)}-${deux(d.getDate())}`;
const enFrancais = (iso) => iso.split('-').reverse().join('/');

const refuser = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });

const lireDate = (valeur) => {
  if (valeur === null || valeur === undefined || valeur === '') return null;
  const texte = String(valeur);
  const d = new Date(`${texte}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(texte) || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== texte) {
    throw refuser('Date invalide');
  }
  return texte;
};

/** Fête à afficher aujourd'hui, ou null. */
const decorationDuJour = async (jour = aujourdhui()) => {
  const fete = await DecorationFete.findOne({
    where: { active: true, dateDebut: { [Op.lte]: jour }, dateFin: { [Op.gte]: jour } },
    order: [['dateDebut', 'DESC']],
  });
  return fete ? { code: fete.code, portee: fete.portee, message: fete.message, dateFin: fete.dateFin } : null;
};

/** Les trois fêtes, avec leur état du jour (écran admin). */
const lister = async (jour = aujourdhui()) => {
  const lignes = await DecorationFete.findAll();
  return Object.keys(FETES).map((code) => {
    const l = lignes.find((x) => x.code === code)?.toJSON() || { code, active: false, dateDebut: null, dateFin: null, portee: 'PARTOUT', message: null };
    let etat = 'DESACTIVEE';
    if (l.active) etat = jour < l.dateDebut ? 'PROGRAMMEE' : jour > l.dateFin ? 'TERMINEE' : 'EN_COURS';
    return { ...l, nom: FETES[code], etat };
  });
};

/** Enregistre le réglage d'une fête. Une fête activée doit avoir ses deux dates et ne pas chevaucher une autre fête activée. */
const enregistrer = async (code, donnees, auteur) => {
  if (!Object.hasOwn(FETES, code)) throw refuser('Fête inconnue', 404);
  const active = donnees.active === true;
  const dateDebut = lireDate(donnees.dateDebut);
  const dateFin = lireDate(donnees.dateFin);
  const portee = donnees.portee ?? 'PARTOUT';
  const message = String(donnees.message ?? '').trim();

  if (!PORTEES.includes(portee)) throw refuser('Lieu d\'affichage invalide');
  if (message.length > MESSAGE_MAX) throw refuser(`Le message ne doit pas dépasser ${MESSAGE_MAX} caractères`);
  if (dateDebut && dateFin && dateFin < dateDebut) throw refuser('La date de fin doit être après la date de début');
  if (active) {
    if (!dateDebut || !dateFin) throw refuser('Choisissez la date de début et la date de fin');
    if (dateFin < aujourdhui()) throw refuser('Cette période est déjà passée : choisissez de nouvelles dates');
    const autre = await DecorationFete.findOne({
      where: { code: { [Op.ne]: code }, active: true, dateDebut: { [Op.lte]: dateFin }, dateFin: { [Op.gte]: dateDebut } },
    });
    if (autre) {
      throw refuser(`Ces dates se croisent avec « ${FETES[autre.code]} » (du ${enFrancais(autre.dateDebut)} au ${enFrancais(autre.dateFin)}) : une seule décoration à la fois`, 409);
    }
  }

  const valeurs = { active, dateDebut, dateFin, portee, message: message || null, updatedBy: auteur, updatedDate: new Date() };
  const [ligne, creee] = await DecorationFete.findOrCreate({ where: { code }, defaults: { code, ...valeurs } });
  if (!creee) await ligne.update(valeurs);
  return (await lister()).find((f) => f.code === code);
};

module.exports = { FETES, aujourdhui, decorationDuJour, lister, enregistrer };
