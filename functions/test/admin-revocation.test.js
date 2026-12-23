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
const checkScript = require('../scripts/check-admin-sessions.js');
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

  // ═══ F-5.2 ═══════════════════════════════════════════════════════════════
  const reset = async () => {
    for (const c of ['users', 'admin_revocations', 'admin_audit', 'account_deletions', 'system']) {
      const s = await db().collection(c).get(); await Promise.all(s.docs.map((d) => db().recursiveDelete(d.ref)));
    }
    const l = await getAuth().listUsers(1000); if (l.users.length) await getAuth().deleteUsers(l.users.map((u) => u.uid));
  };
  const alerts = async () => ((await db().doc('system/alerts').get()).data() || {}).noAdmin || null;
  const auditOf = async (uid) => (await db().collection('admin_audit').where('targetUid', '==', uid).get()).docs.map((d) => d.data());

  // ── refresh-token revocation failure is not fatal ──
  await reset();
  await mkUser('a1', { role: 'admin' }); await mkUser('a2', { role: 'admin' }, { disabled: true }); await mkUser('a3', { role: 'admin' }, { disabled: true });
  authFault = (m, args) => (m === 'revokeRefreshTokens' && args[0] === 'a2' ? Object.assign(new Error('down'), { code: 'auth/internal-error' }) : null);
  r = await admins.sweepAdminSessions(T0);
  authFault = null;
  report('F-5.2 refresh-token revocation failing for one admin: its marker is still written and the sweep continues',
    r.revoked === 2 && r.failed === 0 && (await marker('a2'))?.state === 'disabled' && (await marker('a3'))?.state === 'disabled', JSON.stringify(r));
  report('F-5.2 …each newly disabled admin audited once (admin_signin_disabled)', (await auditOf('a2')).filter((a) => a.action === 'admin_signin_disabled').length === 1);
  report('F-5.2 …an available admin remains: no alert', !(await alerts()) && r.available === 1);

  // ── bulk-deleted LAST admin while reconciliation is report-only ──
  await reset();
  await mkUser('solo', { role: 'admin' });
  await mkUser('orph', { role: 'admin' }, { auth: false }); // like production orphans
  await mkUser('mockAdm', { role: 'admin', isMock: true }, { auth: false });
  await getAuth().deleteUsers(['solo']); // bulk: no deletion event
  const m1 = await accounts.accountDeletionMaintenance(Date.now());
  const al = await alerts();
  report('F-5.2 bulk-deleted last admin: no-admin alert raised by the first maintenance run although reconciliation is report-only',
    !!al && al.reason === 'no_available_admin' && m1.adminSessions.alertRaised === true && m1.reconcile.mode === 'report', JSON.stringify({ al, s: m1.adminSessions, mode: m1.reconcile.mode }));
  report('F-5.2 …audited (admin_signin_deleted, detected by the sweep) and session revoked',
    (await auditOf('solo')).some((a) => a.action === 'admin_signin_deleted' && a.detectedBy === 'admin_session_sweep') && (await marker('solo'))?.state === 'missing');
  report('F-5.2 …the alert does NOT enable or perform clean-up: flag unset, profile kept, job only orphan_suspected',
    !((await db().doc('system/privacy').get()).data() || {}).orphanCleanupEnabled && (await db().doc('users/solo').get()).exists &&
    (await db().doc('account_deletions/solo').get()).data()?.status === 'orphan_suspected');
  const since1 = al.since.toMillis();
  const m2 = await accounts.accountDeletionMaintenance(Date.now() + 3_700_000);
  report('F-5.2 …a later run: alert kept (first "since"), no duplicate audit, still report-only (orphan_reported, profile kept)',
    (await alerts()).since.toMillis() === since1 && m2.adminSessions.alertRaised === false && (await auditOf('solo')).filter((a) => a.action === 'admin_signin_deleted').length === 1 &&
    (await db().doc('account_deletions/solo').get()).data()?.status === 'orphan_reported' && (await db().doc('users/solo').get()).exists);
  // Delayed/duplicate deletion event for the same admin, processed afterwards.
  const before2 = (await marker('solo')).revokedAtSeconds;
  await test.wrap(fns.onAuthUserDeleted)({ uid: 'solo' });
  await test.wrap(fns.onAuthUserDeleted)({ uid: 'solo' });
  report('F-5.2 delayed + duplicate deletion events: one audit entry, revocation time never lowered',
    (await auditOf('solo')).filter((a) => a.action === 'admin_signin_deleted').length === 1 && (await marker('solo')).revokedAtSeconds >= before2);

  // ── disabled LAST admin ──
  await reset();
  await mkUser('only', { role: 'admin' });
  await getAuth().updateUser('only', { disabled: true });
  r = await admins.sweepAdminSessions(T0);
  report('F-5.2 disabled last admin: revoked, audited, no-admin alert', r.revoked === 1 && r.alertRaised === true && (await alerts())?.reason === 'no_available_admin');
  await db().doc('system/alerts').delete();
  authFault = (m) => (m === 'getUsers' ? Object.assign(new Error('down'), { code: 'auth/internal-error' }) : null);
  r = await admins.sweepAdminSessions(T0 + 60_000);
  authFault = null;
  report('F-5.2 Auth outage: no alert either way (state unknown), nothing written', r.skipped === true && !(await alerts()));

  // ── concurrent sweeps ──
  await reset();
  await mkUser('k1', { role: 'admin' }); await mkUser('k2', { role: 'admin' }, { disabled: true });
  const both = await Promise.all([admins.sweepAdminSessions(T0), admins.sweepAdminSessions(T0)]);
  report('F-5.2 two concurrent sweeps: one marker, one audit entry, no alert',
    (await marker('k2'))?.revokedAtSeconds === T0 / 1000 && (await auditOf('k2')).length === 1 && !(await alerts()) && both.every((x) => x.failed === 0), JSON.stringify(both));

  // ── lockout check (read-only) ──
  const signIn = async (uid) => {
    const res = await fetch('http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=fake', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: `${uid}@example.test`, password: 'secret123', returnSecureToken: true }) });
    return res.status;
  };
  await reset();
  await mkUser('w1', { role: 'admin' }); await signIn('w1');
  await mkUser('o1', { role: 'admin' }, { auth: false });
  await admins.sweepAdminSessions(Date.now());
  let c = await checkScript.run(['--project', 'demo-petpal']);
  report('F-5.2 lockout check: working admin + orphan with marker → OK (orphan marker harmless)', c.verdict === 'OK' && c.availableAdmins === 1 && c.availableAdminsBlocked === 0, JSON.stringify(c));
  await db().doc('admin_revocations/w1').set({ revokedAtSeconds: Math.floor(Date.now() / 1000) + 5, state: 'revoked' });
  c = await checkScript.run(['--project', 'demo-petpal']);
  report('F-5.2 lockout check: marker newer than the working admin\'s last sign-in → ADMIN_WOULD_BE_LOCKED_OUT', c.verdict === 'ADMIN_WOULD_BE_LOCKED_OUT', JSON.stringify(c.rows));
  await new Promise((s) => setTimeout(s, 6500));
  await signIn('w1');
  c = await checkScript.run(['--project', 'demo-petpal']);
  report('F-5.2 …after a new sign-in the check is OK again', c.verdict === 'OK', JSON.stringify(c.rows));
  await db().doc('admin_revocations/w1').set({ state: 'revoked' });
  c = await checkScript.run(['--project', 'demo-petpal']);
  report('F-5.2 lockout check: malformed marker on the working admin is reported as a lockout', c.verdict === 'ADMIN_WOULD_BE_LOCKED_OUT');
  await getAuth().updateUser('w1', { disabled: true });
  c = await checkScript.run(['--project', 'demo-petpal']);
  report('F-5.2 lockout check: no available admin → NO_AVAILABLE_ADMIN', c.verdict === 'NO_AVAILABLE_ADMIN');
  authFault = (m) => (m === 'getUsers' ? Object.assign(new Error('down'), { code: 'auth/internal-error' }) : null);
  let threw2 = false; try { await checkScript.run(['--project', 'demo-petpal']); } catch (_) { threw2 = true; }
  authFault = null;
  report('F-5.2 lockout check: Auth outage → fails (STOP), never a false OK', threw2);

  // ── re-promotion after a revocation (concurrent role change) ──
  await reset();
  await mkUser('p1', { role: 'admin' }); await mkUser('p2', { role: 'admin' });
  await getAuth().updateUser('p2', { disabled: true });
  await admins.sweepAdminSessions(T0);
  await getAuth().updateUser('p2', { disabled: false });
  const setRole = test.wrap(fns.setUserRole);
  const ctx = (uid) => ({ auth: { uid, token: { email_verified: true, auth_time: Math.floor(Date.now() / 1000) } }, app: { appId: 't' } });
  await setRole({ targetUid: 'p2', newRole: 'petOwner' }, ctx('p1'));
  await setRole({ targetUid: 'p2', newRole: 'admin' }, ctx('p1'));
  r = await admins.sweepAdminSessions(T0 + 3_600_000);
  report('F-5.2 demote + re-promote after a revocation: marker kept (old sessions stay refused), relabelled active, no new revocation',
    r.reactivated === 1 && r.revoked === 0 && (await marker('p2')).revokedAtSeconds === T0 / 1000 && (await marker('p2')).state === 'active');

  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) console.log('Failures:\n - ' + failures.join('\n - '));
  fb.overrideForTests('auth', null);
  test.cleanup();
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
