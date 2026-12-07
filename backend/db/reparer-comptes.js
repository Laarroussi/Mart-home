#!/usr/bin/env node
/**
 * reparer-comptes.js — Crée les comptes de connexion manquants
 * =============================================================
 *
 * Deux dossiers sur vingt-trois existaient sans compte : la création de
 * fiche contenait « ON CONFLICT DO NOTHING » sans cible, qui avalait en
 * silence l'échec d'insertion du compte. Le patient était annoncé créé, et
 * se heurtait ensuite à « identifiants invalides » sans que personne ne
 * puisse comprendre pourquoi.
 *
 * La cause est corrigée dans la route. Cet outil répare l'existant.
 *
 *   node db/reparer-comptes.js              → liste ce qui serait fait
 *   node db/reparer-comptes.js --appliquer  → crée réellement les comptes
 *
 * Sans « --appliquer », il ne touche à RIEN. C'est délibéré : un outil qui
 * écrit en base dès le premier lancement ne laisse pas le temps de relire
 * ce qu'il s'apprête à faire.
 *
 * Les comptes sont créés exactement comme le fait la route de création :
 * même forme d'identifiant (u-pat-CODE), même mot de passe initial dérivé
 * du code, et `must_change_password` à vrai — le patient définira le sien
 * par le lien d'activation, qui reste à lui envoyer depuis son dossier.
 */
'use strict';

const bcrypt = require('bcryptjs');
const { pool } = require('../config/database');

const APPLIQUER = process.argv.includes('--appliquer');

function masquer(email) {
  if (!email) return '(aucune)';
  const [a, b] = String(email).split('@');
  if (!b) return email;
  return a.slice(0, 2) + '*'.repeat(Math.max(1, a.length - 2)) + '@' + b;
}

(async () => {
  const { rows: manquants } = await pool.query(
    `SELECT p.id,
            p.civil->>'email'     AS email,
            p.civil->>'firstName' AS prenom,
            p.civil->>'lastName'  AS nom,
            p.civil->>'initials'  AS initiales
       FROM patients p
      WHERE NOT COALESCE(p.bac_a_sable, FALSE)
        AND NOT EXISTS (SELECT 1 FROM users u WHERE u.patient_id = p.id)
      ORDER BY p.id`
  );

  if (!manquants.length) {
    console.log('\nTous les dossiers ont un compte de connexion. Rien à faire.\n');
    return;
  }

  console.log('\n' + manquants.length + ' dossier(s) sans compte :\n');
  const rounds = parseInt(process.env.BCRYPT_ROUNDS, 10) || 10;
  let crees = 0, refuses = 0;

  for (const p of manquants) {
    const userId = 'u-pat-' + p.id;
    const nom = [p.prenom, p.nom].filter(Boolean).join(' ') || p.id;

    // L'adresse du dossier sert d'identifiant. Si elle manque, on retombe sur
    // une adresse technique : le compte existe alors, mais il faudra lui
    // donner une vraie adresse avant que le patient puisse s'en servir.
    let email = (p.email || '').trim().toLowerCase();
    let note = '';
    if (!email) {
      email = p.id.toLowerCase() + '@marfan-apa.local';
      note = '  (aucune adresse au dossier : adresse technique, à corriger)';
    }

    // Une adresse déjà prise par un autre compte ne peut pas être réutilisée :
    // on le signale plutôt que d'inventer une variante que personne ne
    // retrouvera.
    const pris = await pool.query(
      'SELECT id FROM users WHERE lower(email) = $1', [email]
    );
    if (pris.rows.length) {
      console.log('  ⨯ ' + p.id.padEnd(9) + nom.padEnd(26) +
                  ' adresse déjà utilisée par ' + pris.rows[0].id);
      refuses++;
      continue;
    }

    console.log('  ' + (APPLIQUER ? '✔' : '→') + ' ' + p.id.padEnd(9) + nom.padEnd(26) +
                masquer(email) + note);

    if (APPLIQUER) {
      const motDePasse = (p.id + '!Marfan').toLowerCase();
      const hash = await bcrypt.hash(motDePasse, rounds);
      await pool.query(
        `INSERT INTO users (id, role, name, email, password_hash, patient_id,
                            must_change_password, active)
         VALUES ($1, 'patient', $2, $3, $4, $5, TRUE, TRUE)`,
        [userId, p.initiales || p.id, email, hash, p.id]
      );
      crees++;
    }
  }

  console.log('');
  if (!APPLIQUER) {
    console.log('Rien n\'a été modifié. Pour créer ces comptes :');
    console.log('   node db/reparer-comptes.js --appliquer\n');
  } else {
    console.log(crees + ' compte(s) créé(s)' + (refuses ? ', ' + refuses + ' refusé(s)' : '') + '.');
    console.log('Envoyez maintenant le lien d\'activation depuis le dossier de chacun :');
    console.log('c\'est lui qui leur permet de choisir leur mot de passe.\n');
  }
})()
  .catch((e) => { console.error('Erreur : ' + (e && e.message)); process.exitCode = 1; })
  .then(() => pool.end());
