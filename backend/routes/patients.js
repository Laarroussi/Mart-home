/**
 * /api/patients — CRUD patients (avec auto-création du compte patient associé)
 */
const express = require('express');
const bcrypt = require('bcryptjs');
const { query, transaction } = require('../config/database');
const { requireAuth, requireRole } = require('../middleware/auth');
const categories = require('../config/categories');
const { exigerMotif, journaliser, MOTIFS } = require('../utils/audit');

const router = express.Router();

/** GET /api/patients — Liste tous les patients (avec dernière évaluation) */
router.get('/', requireAuth, async (req, res, next) => {
  try {
    // Si patient, il ne voit que lui-même
    let sql = `
      SELECT p.*,
        (SELECT json_agg(e ORDER BY e.eval_id) FROM evaluations e WHERE e.patient_id = p.id) AS evaluations
      FROM patients p`;
    const params = [];
    const conds = [];
    if (req.user.role === 'patient' && req.user.patient_id) {
      params.push(req.user.patient_id);
      conds.push(`p.id = $${params.length}`);
    }
    // Phase 12.2 : filtre ?demo=true | false | all (défaut : all)
    const demoFilter = (req.query.demo || 'all').toLowerCase();
    if (demoFilter === 'true') {
      conds.push('p.is_demo = TRUE');
    } else if (demoFilter === 'false') {
      conds.push('p.is_demo = FALSE');
    }
    if (conds.length) sql += ' WHERE ' + conds.join(' AND ');
    sql += ' ORDER BY p.id';
    const { rows } = await query(sql, params);
    res.json({ patients: rows });
  } catch (err) { next(err); }
});

/**
 * GET /api/patients/prochain-code — prochain code d'inclusion disponible
 *
 * Déclarée AVANT /:id, sinon « prochain-code » serait pris pour un
 * identifiant de patient.
 *
 * Le calcul se fait en base et non dans le navigateur : la liste chargée
 * côté client peut être incomplète ou dépassée, et deux investigateurs
 * travaillant en parallèle se verraient proposer le même code.
 */
router.get('/prochain-code', requireAuth, requireRole('principal_admin', 'investigator'),
  async (req, res, next) => {
    try {
      // Chaque population a sa propre suite : inclure un patient obèse ne doit
      // pas avancer le compteur des patients Marfan. Le préfixe est injecté
      // dans le motif, jamais concaténé depuis la requête du client — il est
      // d'abord ramené à l'un des codes connus.
      const cat = categories.normaliser(req.query.categorie);
      const { rows } = await query(
        `SELECT COALESCE(MAX((regexp_replace(id, '^' || $1 || '-?', '', 'i'))::int), 0) AS maxi
           FROM patients
          WHERE id ~* ('^' || $1 || '-?[0-9]+$')`, [cat]
      );
      const dernier = rows[0] ? Number(rows[0].maxi) : 0;
      res.json({
        code: cat + '-' + String(dernier + 1).padStart(3, '0'),
        categorie: cat,
        dernier
      });
    } catch (err) { next(err); }
  });

/** GET /api/patients/:id — Détail patient + ses évaluations + éducation */
router.get('/:id', requireAuth, async (req, res, next) => {
  try {
    if (req.user.role === 'patient' && req.user.patient_id !== req.params.id) {
      return res.status(403).json({ error: 'Accès refusé' });
    }
    const patient = await query('SELECT * FROM patients WHERE id = $1', [req.params.id]);
    if (!patient.rows.length) return res.status(404).json({ error: 'Patient introuvable' });

    const [evals, notifs, edu] = await Promise.all([
      query('SELECT * FROM evaluations WHERE patient_id = $1 ORDER BY eval_id', [req.params.id]),
      query('SELECT * FROM notifications WHERE patient_id = $1 ORDER BY sent_date DESC NULLS LAST', [req.params.id]),
      query('SELECT * FROM education_records WHERE patient_id = $1', [req.params.id])
    ]);
    res.json({
      patient: patient.rows[0],
      evaluations: evals.rows,
      notifications: notifs.rows,
      education: edu.rows
    });
  } catch (err) { next(err); }
});

/** POST /api/patients — Crée un patient + son compte utilisateur + envoi auto SF-36/GPAQ */
router.post('/', requireAuth, requireRole('principal_admin', 'investigator'), async (req, res, next) => {
  try {
    const p = req.body || {};
    // Le sexe, l'âge et le gène ne sont plus exigés à la création. Au premier
    // contact on n'a pas toujours le compte rendu génétique, et refuser la
    // fiche pousse à inventer une valeur pour passer le contrôle — ce qui est
    // pire qu'une donnée absente, puisque la valeur inventée a l'air vraie.
    // Les colonnes correspondantes acceptent déjà NULL.
    if (!p.id) {
      return res.status(400).json({ error: 'Le code patient est requis.' });
    }
    const exists = await query('SELECT id FROM patients WHERE id = $1', [p.id]);
    if (exists.rows.length) return res.status(409).json({ error: 'Code patient déjà utilisé' });

    const result = await transaction(async (client) => {
      // 1. Crée la fiche patient
      await client.query(
        `INSERT INTO patients (id, sex, age, gene, aorta, status, status_class, progress, connected,
                               risk_factor, risk_comment, alterations, incidents, civil, medical, study, created_by, is_demo, categorie)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)`,
        [p.id, p.sex, p.age, p.gene, p.aorta || null,
         p.status || 'Stable', p.statusClass || 'ok', p.progress || 75, p.connected || false,
         p.riskFactor || '', p.riskComment || '',
         p.alterations || [], p.incidents || [],
         JSON.stringify(p.civil || {}), JSON.stringify(p.medical || {}), JSON.stringify(p.study || {}),
         req.user.id, p.is_demo === true /* défaut : FALSE = vrai patient */,
         // Déduite du préfixe quand elle n'est pas transmise : les deux doivent
         // toujours concorder, et c'est l'identifiant qui fait foi.
         categories.normaliser(p.categorie || String(p.id || '').slice(0, 3))]
      );
      // 2. Crée la première évaluation (Baseline)
      if (p.evaluations && p.evaluations.length) {
        for (const ev of p.evaluations) {
          await client.query(
            `INSERT INTO evaluations (patient_id, eval_id, label, eval_date, vo2, force_kg, aorta, sf36, gpaq, validated, note)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
            [p.id, ev.id || 1, ev.label || 'Baseline', ev.date, ev.vo2, ev.force, ev.aorta, ev.sf36, ev.gpaq, ev.validated !== false, ev.note || '']
          );
        }
      }
      // 3. Crée le compte utilisateur patient (mot de passe = code patient en minuscule, à changer)
      const userId = 'u-pat-' + p.id;
      const defaultPwd = (p.id + '!Marfan').toLowerCase();
      const hash = await bcrypt.hash(defaultPwd, parseInt(process.env.BCRYPT_ROUNDS, 10) || 10);
      // FIX : l'email du patient peut déjà exister (contrainte UNIQUE) — par ex. si
      // l'investigateur saisit sa propre adresse. Sans ce garde-fou, la violation de
      // contrainte annulait TOUTE la transaction et le patient n'était jamais créé.
      let patientEmail = (p.civil && p.civil.email) || (p.id.toLowerCase() + '@example.fr');
      const emailTaken = await client.query('SELECT id FROM users WHERE lower(email) = lower($1)', [patientEmail]);
      if (emailTaken.rows.length) {
        patientEmail = p.id.toLowerCase() + '.' + Date.now() + '@marfan-apa.local';
      }
      // must_change_password = TRUE : le compte n'était pas marqué comme
      // « à activer », le patient n'était donc jamais invité à définir son
      // propre mot de passe (contrairement aux comptes investigateurs).
      // ============================================================
      // Le compte doit être créé, ou l'échec doit être dit
      // ------------------------------------------------------------
      // Ici figurait « ON CONFLICT DO NOTHING », sans cible. Cette forme
      // avale TOUTE violation d'unicité — identifiant, adresse, nom
      // d'utilisateur — et la requête réussit sans rien insérer. Le patient
      // était donc créé, l'API répondait « Patient créé », et le compte
      // n'existait pas. Le patient essayait ensuite de se connecter et
      // recevait « identifiants invalides » : ni lui ni le soignant ne
      // pouvaient deviner qu'il n'y avait tout simplement aucun compte.
      //
      // Deux dossiers sur vingt-trois se sont retrouvés dans cet état.
      //
      // La cible est désormais explicite : seul un identifiant déjà pris est
      // ignoré — c'est le cas d'une création rejouée, et il est sans danger.
      // Toute autre collision remonte, et annule la transaction.
      await client.query(
        `INSERT INTO users (id, role, name, email, password_hash, patient_id, created_by,
                            must_change_password)
         VALUES ($1, 'patient', $2, $3, $4, $5, $6, TRUE)
         ON CONFLICT (id) DO NOTHING`,
        [userId,
         (p.civil && p.civil.initials) || p.id,
         patientEmail,
         hash, p.id, req.user.id]
      );

      // Et on vérifie. Une requête qui ne lève pas d'erreur n'a pas forcément
      // fait ce qu'on lui demandait : c'est précisément ce qui s'est passé.
      const verif = await client.query(
        'SELECT id FROM users WHERE patient_id = $1 LIMIT 1', [p.id]
      );
      if (!verif.rows.length) {
        throw new Error(
          "Le dossier n'a pas été créé : son compte de connexion n'a pas pu l'être. " +
          "Vérifiez que l'adresse e-mail n'est pas déjà utilisée par un autre compte."
        );
      }
      // 4. Notifications obligatoires SF-36 + GPAQ
      // FIX : ces requêtes étaient lancées dans un forEach(async) NON attendu, donc
      // exécutées après la fin de la transaction (client déjà relâché) → erreurs.
      const today = new Date().toISOString().slice(0, 10);
      for (const type of ['sf36', 'gpaq']) {
        await client.query(
          `INSERT INTO notifications (id, patient_id, type, label, source, sent_date)
           VALUES ($1,$2,$3,$4,'inclusion',$5)
           ON CONFLICT (id) DO NOTHING`,
          ['n-' + p.id + '-' + type + '-incl',
           p.id, type,
           type === 'sf36' ? 'Questionnaire SF-36 (qualité de vie)' : 'Questionnaire GPAQ (activité physique)',
           today]
        );
      }
      // 5. Log
      await client.query(
        `INSERT INTO notification_log (user_id, patient_id, action, details, ip_address)
         VALUES ($1, $2, 'create-patient', $3, $4)`,
        [req.user.id, p.id, JSON.stringify({ defaultPassword: defaultPwd }), req.ip]
      );
      return { id: p.id, userId, email: patientEmail, defaultPassword: defaultPwd };
    });

    // Envoi du lien d'activation (hors transaction : un échec d'e-mail ne doit
    // jamais annuler la création du patient, déjà validée en base).
    let activation = { ok: false, error: 'non tenté' };
    try {
      const { creerEtEnvoyerLien } = require('./activation');
      const vraieAdresse = p.civil && p.civil.email;
      if (vraieAdresse) {
        activation = await creerEtEnvoyerLien({
          userId: result.userId,
          patientId: p.id,
          email: vraieAdresse,
          prenom: (p.civil && p.civil.firstName) || null,
          createdBy: req.user.id
        });
      } else {
        activation = { ok: false, error: "Aucune adresse e-mail renseignée pour ce patient" };
      }
    } catch (e) {
      activation = { ok: false, error: e.message };
    }

    res.status(201).json({
      success: true,
      patient: result,
      activation,
      message: activation.ok
        ? `Patient créé. Un lien d'activation a été envoyé à ${activation.email_masque}.`
        : `Patient créé. Lien d'activation NON envoyé : ${activation.error}`
    });
  } catch (err) { next(err); }
});

/** PATCH /api/patients/:id */
router.patch('/:id', requireAuth, requireRole('principal_admin', 'investigator'), async (req, res, next) => {
  try {
    const allowed = ['sex','age','gene','aorta','status','status_class','progress','connected','risk_factor','risk_comment','alterations','incidents','civil','medical','study'];
    const fields = []; const params = [];
    for (const k of allowed) {
      if (req.body[k] !== undefined) {
        params.push(['civil','medical','study'].includes(k) ? JSON.stringify(req.body[k]) : req.body[k]);
        fields.push(`${k} = $${params.length}`);
      }
    }
    if (!fields.length) return res.status(400).json({ error: 'Rien à modifier' });

    const avant = await query('SELECT * FROM patients WHERE id = $1', [req.params.id]);
    if (!avant.rows.length) return res.status(404).json({ error: 'Patient introuvable' });
    let motif;
    try { motif = exigerMotif(req.body); }
    catch (e) { return res.status(400).json({ error: e.message, motifs: MOTIFS }); }

    params.push(req.params.id);
    const { rows } = await query(
      `UPDATE patients SET ${fields.join(', ')} WHERE id = $${params.length} RETURNING *`,
      params
    );
    if (!rows.length) return res.status(404).json({ error: 'Patient introuvable' });

    // ============================================================
    // L'adresse du dossier doit suivre jusqu'au compte de connexion
    // ------------------------------------------------------------
    // L'adresse existe à deux endroits, et ils ne servent pas à la même
    // chose : `patients.civil.email` est l'adresse de correspondance, et
    // `users.email` est l'IDENTIFIANT avec lequel le patient se connecte
    // (voir la route de connexion : elle cherche sur users.email).
    //
    // Rien ne les reliait. Corriger l'adresse dans la fiche laissait donc le
    // compte sur l'ancienne, et le patient restait bloqué dehors — sans que
    // rien à l'écran ne le signale, puisque la fiche affichait bien la
    // nouvelle adresse. C'est exactement la panne qu'on a mis du temps à
    // comprendre côté patient.
    //
    // On propage donc, avec deux précautions : ne rien faire si le compte
    // n'existe pas, et refuser proprement si l'adresse est déjà prise par
    // un autre compte — sinon la contrainte d'unicité remonterait une
    // erreur PostgreSQL illisible.
    // ============================================================
    let compte = null;
    const ancienne = ((avant.rows[0].civil || {}).email || '').trim().toLowerCase();
    const nouvelle = ((rows[0].civil || {}).email || '').trim().toLowerCase();

    if (nouvelle && nouvelle !== ancienne) {
      const u = await query(
        'SELECT id, email FROM users WHERE patient_id = $1 ORDER BY created_at LIMIT 1',
        [req.params.id]
      );
      if (u.rows.length) {
        if (u.rows[0].email.toLowerCase() === nouvelle) {
          compte = { statut: 'deja', email: nouvelle };
        } else {
          const pris = await query(
            'SELECT id FROM users WHERE lower(email) = $1 AND id <> $2',
            [nouvelle, u.rows[0].id]
          );
          if (pris.rows.length) {
            compte = {
              statut: 'occupee', email: nouvelle, ancienne: u.rows[0].email,
              message: "Cette adresse est déjà l'identifiant d'un autre compte. " +
                       "Le dossier est enregistré, mais l'identifiant de connexion n'a pas été changé."
            };
          } else {
            await query('UPDATE users SET email = $1 WHERE id = $2', [nouvelle, u.rows[0].id]);
            compte = {
              statut: 'modifie', email: nouvelle, ancienne: u.rows[0].email,
              message: "L'identifiant de connexion du patient est désormais " + nouvelle + "."
            };
          }
        }
      } else {
        compte = {
          statut: 'absent',
          message: "Ce patient n'a pas de compte de connexion : l'adresse du dossier a été " +
                   "enregistrée, mais il n'y a aucun identifiant à mettre à jour."
        };
      }
    }

    let journalises = [];
    try {
      journalises = await journaliser({
        table: 'patients', id: req.params.id, patientId: req.params.id,
        avant: avant.rows[0], apres: rows[0],
        motif, user: req.user, ip: req.ip
      });
    } catch (e) { console.warn('[audit] patient :', e.message); }

    res.json({ patient: rows[0], audit: { champs: journalises }, compte });
  } catch (err) { next(err); }
});

module.exports = router;
