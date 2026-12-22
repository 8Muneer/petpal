// Proposal (F-5.1 review): server side of admin-session revocation.
// admin_revocations/{uid} is written when an admin's sign-in is deleted (trigger),
// found disabled/missing (hourly sweep) or revoked by the operator script.
// Synthetic users, Firestore + Auth emulators. Run with `npm run test:revocation`.
process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080';
process.env.FIREBASE_AUTH_EMULATOR_HOST = '127.0.0.1:9099';
process.env.FIREBASE_STORAGE_EMULATOR_HOST = '127.0.0.1:9199';
process.env.STORAGE_EMULATOR_HOST = 'http://127.0.0.1:9199';
process.env.GCLOUD_PROJECT = 'demo-petpal';
process.env.FIREBASE_CONFIG = JSON.stringify({ projectId: 'demo-petpal', storageBucket: 'demo-petpal.firebasestorage.app' });
require('./_emulator-guard.cjs').assertEmulatorOnly();

const test = require('firebase-functions-test')({ projectId: 'demo-petpal', storageBucket: 'demo-petpal.firebasestorage.app' });
const fns = require('../index.js');
const accounts = require('../accounts.js');
const admins = require('../admins.js');
const revokeScript = require('../scripts/revoke-admin-session.js');
const fb = require('../firebase');
const { getAuth } = require('firebase-admin/auth');

let pass = 0; let fail = 0; const failures = [];
const report = (name, ok, extra) => { if (ok) { pass++; console.log('PASS:', name); } else { fail++; failures.push(name); console.log('FAIL:', name, extra === undefined ? '' : extra); } };
const db = () => fb.db();
const marker = async (uid) => (await db().doc(`admin_revocations/${uid}`).get()).data();

async function mkUser(uid, profile, { auth = true, disabled = false } = {}) {
  if (auth) await getAuth().createUser({ uid, email: `${uid}@example.test`, password: 'secret123', emailVerified: true, disabled }).catch((e) => { if (e.code !== 'auth/uid-already-exists') throw e; });
  await db().doc(`users/${uid}`).set({ uid, name: uid, ...profile });
}
let authFault = null;
fb.overrideForTests('auth', () => {
  const real = getAuth();
  return new Proxy(real, { get(t, p) { const v = t[p]; if (typeof v !== 'function') return v; return (...a) => { const err = authFault && authFault(p, a); return err ? Promise.reject(err) : v.apply(t, a); }; } });
});

async function main() {
  const T0 = Date.UTC(2027, 0, 5, 10, 0, 0);
  await mkUser('live', { role: 'admin' });
  await mkUser('live2', { role: 'admin' });
  await mkUser('dis', { role: 'admin' }, { disabled: true });
  await mkUser('orphan', { role: 'admin' }, { auth: false });
  await mkUser('demo', { role: 'admin', isMock: true }, { auth: false });
  await mkUser('owner', { role: 'petOwner' });

  // ── Hourly sweep ──
  let r = await admins.sweepAdminSessions(T0);
  report('sweep checks the 4 non-demo admins and revokes the disabled and the orphaned one', r.checked === 4 && r.revoked === 2, JSON.stringify(r));
  report('…markers: disabled / missing, revokedAtSeconds = sweep time', (await marker('dis'))?.state === 'disabled' && (await marker('orphan'))?.state === 'missing' && (await marker('dis')).revokedAtSeconds === T0 / 1000);
  report('…no marker for active admins, demo admins or non-admins', !(await marker('live')) && !(await marker('live2')) && !(await marker('demo')) && !(await marker('owner')));
  r = await admins.sweepAdminSessions(T0 + 3_600_000);
  report('a second sweep rewrites nothing (revocation time kept)', r.revoked === 0 && (await marker('dis')).revokedAtSeconds === T0 / 1000, JSON.stringify(r));

  await getAuth().updateUser('dis', { disabled: false });
  r = await admins.sweepAdminSessions(T0 + 7_200_000);
  report('re-enabled: marker relabelled active, revocation time kept (old tokens stay refused until a new sign-in)', r.reactivated === 1 && (await marker('dis')).state === 'active' && (await marker('dis')).revokedAtSeconds === T0 / 1000, JSON.stringify(r));
  await getAuth().updateUser('dis', { disabled: true });
  r = await admins.sweepAdminSessions(T0 + 10_800_000);
  report('disabled again later: a new, later revocation time', r.revoked === 1 && (await marker('dis')).revokedAtSeconds === (T0 + 10_800_000) / 1000, JSON.stringify(r));

  authFault = (m) => (m === 'getUsers' ? Object.assign(new Error('down'), { code: 'auth/internal-error' }) : null);
  await getAuth().updateUser('live2', { disabled: true }).catch(() => {});
  authFault = (m) => (m === 'getUsers' ? Object.assign(new Error('down'), { code: 'auth/internal-error' }) : null);
  r = await admins.sweepAdminSessions(T0 + 14_400_000);
  authFault = null;
  report('Auth outage: the sweep writes nothing and reports skipped', r.skipped === true && !(await marker('live2')), JSON.stringify(r));
  await getAuth().updateUser('live2', { disabled: false });

  // ── revokeAdminSessions ──
  const before = (await getAuth().getUser('live2')).tokensValidAfterTime;
  await new Promise((s) => setTimeout(s, 1100));
  await admins.revokeAdminSessions('live2', { reason: 'test', now: T0 });
  const after = (await getAuth().getUser('live2')).tokensValidAfterTime;
  report('revokeAdminSessions writes the marker and revokes refresh tokens', (await marker('live2'))?.revokedAtSeconds === T0 / 1000 && after !== before, `${before} -> ${after}`);
  await admins.revokeAdminSessions('live2', { reason: 'test', now: T0 - 3_600_000 });
  report('an earlier time never lowers an existing revocation', (await marker('live2')).revokedAtSeconds === T0 / 1000);
  await db().doc('admin_revocations/live2').delete();

  // ── Deleted admin sign-in (trigger path) ──
  await mkUser('gone', { role: 'admin' });
  await getAuth().deleteUser('gone');
  await test.wrap(fns.onAuthUserDeleted)({ uid: 'gone' });
  report('deleted admin sign-in: trigger writes the revocation (state missing)', (await marker('gone'))?.state === 'missing');
  report('…and the existing audit is still written', (await db().doc('admin_audit/admin_signin_deleted_gone').get()).exists);

  // ── Maintenance runs the sweep ──
  await mkUser('dis2', { role: 'admin' }, { disabled: true });
  const m = await accounts.accountDeletionMaintenance(Date.now());
  report('accountDeletionMaintenance runs the admin session sweep', m.adminSessions && m.adminSessions.revoked >= 1 && (await marker('dis2'))?.state === 'disabled', JSON.stringify(m.adminSessions));

  // ── Operator script ──
  const dry = await revokeScript.run(['--project', 'demo-petpal', '--uid', 'live2']);
  report('script dry run changes nothing', dry.mode === 'DRY RUN' && dry.changed === false && !(await marker('live2')), JSON.stringify(dry));
  let threw = false; try { await revokeScript.run(['--project', 'demo-petpal', '--uid', 'live2', '--apply']); } catch (_) { threw = true; }
  report('script --apply requires the sign-in email', threw);
  const mism = await revokeScript.run(['--project', 'demo-petpal', '--uid', 'live2', '--email', 'someone@else.test', '--apply']);
  report('script refuses an email mismatch', mism.refusal === 'email_mismatch' && !(await marker('live2')));
  const non = await revokeScript.run(['--project', 'demo-petpal', '--uid', 'owner', '--email', 'owner@example.test', '--apply']);
  report('script refuses a non-admin', non.refusal === 'not_admin');
  // Make 'live' the only available admin, then try to disable it.
  await getAuth().updateUser('live2', { disabled: true });
  const last = await revokeScript.run(['--project', 'demo-petpal', '--uid', 'live', '--email', 'live@example.test', '--apply', '--disable']);
  report('script refuses to disable the last available admin', last.refusal === 'last_available_admin' && !(await getAuth().getUser('live')).disabled && !(await marker('live')), JSON.stringify(last));
  await getAuth().updateUser('live2', { disabled: false });
  const ok = await revokeScript.run(['--project', 'demo-petpal', '--uid', 'live2', '--email', 'LIVE2@example.test', '--apply', '--disable'], T0 + 60_000);
  const audit = (await db().collection('admin_audit').where('action', '==', 'revoke_admin_sessions').get()).docs.map((d) => d.data());
  report('script --apply --disable: sign-in disabled, marker written, audited', ok.changed && (await getAuth().getUser('live2')).disabled && (await marker('live2'))?.state === 'disabled' && audit.some((a) => a.targetUid === 'live2'), JSON.stringify(ok));

  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) console.log('Failures:\n - ' + failures.join('\n - '));
  fb.overrideForTests('auth', null);
  test.cleanup();
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
