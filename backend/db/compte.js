#!/usr/bin/env node
/**
 * compte.js — Pourquoi ce patient n'arrive pas à se connecter
 * ===========================================================
 *
 * Écrit après avoir passé un quart d'heure à essayer de charger
 * DATABASE_URL dans le shell : le fichier .env contient une ligne que bash
 * refuse (MAIL_FROM, dont la valeur contient des chevrons), et le sourcing
 * s'interrompt là. Node, lui, lit ce fichier correctement depuis toujours —
 * c'est ainsi que l'application se connecte.
 *
 * Plutôt que de contourner le problème à chaque fois, on passe par le même
 * chemin que l'application : config/database.js.
 *
 *   cd ~/public_html/marfantraining/backend
 *   node db/compte.js MRF-022
 *
 * L'outil ne se contente pas d'afficher des colonnes : il dit laquelle des
 * situations possibles on a sous les yeux, et quoi faire. Une ligne de
 * résultat brute oblige à la réinterpréter chaque fois.
 *
 * Il ne modifie RIEN. Lecture seule.
 */
'use strict';

const { pool } = require('../config/database');

const code = (process.argv[2] || '').trim().toUpperCase();
if (!code) {
  console.error('Usage : node db/compte.js MRF-022');
  process.exit(2);
}

/** L'adresse, partiellement masquée : assez pour comparer, pas pour diffuser. */
function masquer(email) {
  if (!email) return '(aucune)';
  const [a, b] = String(email).split('@');
  if (!b) return email;
  const tete = a.slice(0, 2);
  return tete + '*'.repeat(Math.max(1, a.length - 2)) + '@' + b;
}

function dire(titre, valeur) {
  console.log('  ' + (titre + ' ').padEnd(26, '.') + ' ' + valeur);
}

(async () => {
  const { rows } = await pool.query(
    `SELECT p.id,
            p.civil->>'email'        AS email_dossier,
            p.civil->>'firstName'    AS prenom,
            p.civil->>'lastName'     AS nom,
            u.id                     AS compte,
            u.email                  AS identifiant,
            u.username,
            u.active,
            u.must_change_password,
            u.last_login
       FROM patients p
       LEFT JOIN users u ON u.patient_id = p.id
      WHERE p.id = $1`,
    [code]
  );

  if (!rows.length) {
    console.log('\nAucun dossier portant le code ' + code + '.\n');
    return;
  }

  const r = rows[0];
  console.log('\nDossier ' + r.id + ' — ' + [r.prenom, r.nom].filter(Boolean).join(' '));
  console.log('-'.repeat(58));
  dire('Adresse du dossier', masquer(r.email_dossier));
  dire('Compte de connexion', r.compte || '(aucun)');
  dire('Identifiant', masquer(r.identifiant));
  dire('Compte actif', r.compte ? (r.active ? 'oui' : 'NON') : '—');
  dire('Mot de passe à définir', r.compte ? (r.must_change_password ? 'oui' : 'non') : '—');
  dire('Dernière connexion', r.last_login ? new Date(r.last_login).toLocaleString('fr-FR') : 'jamais');
  console.log('-'.repeat(58));

  // ---- le verdict, et lui seul ----
  const memeAdresse = r.identifiant && r.email_dossier &&
    r.identifiant.trim().toLowerCase() === r.email_dossier.trim().toLowerCase();

  if (!r.compte) {
    console.log('\nVERDICT — Ce patient n\'a aucun compte de connexion.');
    console.log('Aucune adresse ne fonctionnera. Créez-lui un compte depuis Paramètres,');
    console.log('ou envoyez-lui un lien d\'activation depuis son dossier.\n');
  } else if (!r.active) {
    console.log('\nVERDICT — Le compte est DÉSACTIVÉ.');
    console.log('La connexion est refusée quel que soit le mot de passe.');
    console.log('Réactivez-le depuis Paramètres.\n');
  } else if (!memeAdresse) {
    console.log('\nVERDICT — L\'identifiant de connexion n\'est PAS l\'adresse du dossier.');
    console.log('Le patient essaie l\'adresse qu\'il vous a donnée ; le serveur en attend');
    console.log('une autre, et répond « identifiants invalides ».');
    console.log('\nÀ faire : rouvrez sa fiche, saisissez la bonne adresse et validez.');
    console.log('(Nécessite la version v136 ou plus récente, qui propage l\'adresse.)\n');
  } else if (!r.last_login && r.must_change_password) {
    console.log('\nVERDICT — L\'adresse est la bonne, mais le mot de passe n\'a jamais été défini.');
    console.log('Le compte attend son activation : le patient ne s\'est jamais connecté.');
    console.log('\nÀ faire : bouton « Lien d\'activation » dans son dossier.\n');
  } else if (r.must_change_password) {
    console.log('\nVERDICT — Adresse correcte, mais un changement de mot de passe est exigé.');
    console.log('S\'il ne connaît plus le sien, réinitialisez-le depuis Paramètres.\n');
  } else {
    console.log('\nVERDICT — Compte actif, adresse cohérente, mot de passe déjà défini.');
    console.log('Il reste donc le mot de passe lui-même : faites-le réinitialiser');
    console.log('depuis Paramètres, ou envoyez un nouveau lien d\'activation.\n');
  }
})()
  .catch((e) => { console.error('Erreur : ' + (e && e.message)); process.exitCode = 1; })
  .then(() => pool.end());
