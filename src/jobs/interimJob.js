// src/jobs/interimJob.js
// Intérim des agents : toutes les 15 minutes, donne les droits du titulaire aux intérimaires dont la période a
// commencé, les suit s'ils changent, et les retire (compte dédié désactivé) à la fin — voir interim.service.js.
const interimService = require('../services/interim.service');

const runInterimJob = async () => {
  try {
    const { agents, enVigueur } = await interimService.synchroniserTout();
    if (agents) console.log(`[JOBS] Intérims : ${agents} agent(s) synchronisé(s), ${enVigueur} intérim(s) en vigueur`);
  } catch (err) {
    console.error('[JOBS] Intérims :', err.message);
  }
};

module.exports = { runInterimJob };
