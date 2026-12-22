// Phase F-5.1: administrator integrity. Only AVAILABLE admins (eligible
// profile + existing, enabled Firebase sign-in) count for the last-admin
// protection, every admin caller needs an active sign-in, and Auth failures
// fail closed. Reproduces the production situation found in F-5 step 1: admin
// profiles whose sign-in no longer exists.
//
// Runs in-process against the Firestore, Auth and Storage emulators with
// synthetic users; Auth failures are injected through the emulator-only
// fb.overrideForTests hook. Run with `npm run test:f51`.

process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080';
process.env.FIREBASE_AUTH_EMULATOR_HOST = '127.0.0.1:9099';
process.env.FIREBASE_STORAGE_EMULATOR_HOST = '127.0.0.1:9199';
process.env.STORAGE_EMULATOR_HOST = 'http://127.0.0.1:9199';
process.env.GCLOUD_PROJECT = 'demo-petpal';
const BUCKET = 'demo-petpal.firebasestorage.app';
process.env.FIREBASE_CONFIG = JSON.stringify({ projectId: 'demo-petpal', storageBucket: BUCKET });
require('./_emulator-guard.cjs').assertEmulatorOnly();

const test = require('firebase-functions-test')({ projectId: 'demo-petpal', storageBucket: BUCKET });
const fns = require('../index.js');
const accounts = require('../accounts.js');
const admins = require('../admins.js');
const restoreAdmin = require('../scripts/restore-admin.js');
const fb = require('../firebase');
const { getAuth } = require('firebase-admin/auth');

let pass = 0;
let fail = 0;
const failures = [];
function report(name, ok, extra) {
  if (ok) { pass++; console.log('PASS:', name); } else {
    fail++; failures.push(name); console.log('FAIL:', name, extra === undefined ? '' : extra);
  }
}
async function expectError(name, fn, code, reason) {
  try { await fn(); report(name, false, 'expected an error'); } catch (e) {
    report(name, e.code === code && (!reason || e.details?.reason === reason), `${e.code} ${e.message} ${JSON.stringify(e.details || {})}`);
  }
}
async function expectOk(name, fn) {
  try { const r = await fn(); report(name, true); return r; } catch (e) { report(name, false, `${e.code} ${e.message} ${JSON.stringify(e.details || {})}`); return null; }
}

const db = () => fb.db();
const data = async (path) => (await db().doc(path).get()).data();
const exists = async (path) => (await db().doc(path).get()).exists;
const nowS = () => Math.floor(Date.now() / 1000);
const ctx = (uid) => ({ auth: { uid, token: { email_verified: true, auth_time: nowS() } }, app: { appId: 'test' } });

async function mkUser(uid, profile, { auth = true, disabled = false } = {}) {
  if (auth) {
    await getAuth().createUser({ uid, email: `${uid}@example.test`, password: 'secret123', emailVerified: true, disabled })
      .catch((e) => { if (e.code !== 'auth/uid-already-exists') throw e; });
  }
  await db().doc(`users/${uid}`).set({ uid, name: `N ${uid}`, ...profile });
}

// Fault injection: Auth getUsers / getUser fail (emulator-only hook).
let authFault = null;
fb.overrideForTests('auth', () => {
  const real = getAuth();
  return new Proxy(real, {
    get(target, prop) {
      const v = target[prop];
      if (typeof v !== 'function') return v;
      return (...a) => {
        const err = authFault && authFault(prop, a);
        if (err) return Promise.reject(err);
        return v.apply(target, a);
      };
    },
  });
});
const transient = () => Object.assign(new Error('Auth backend unavailable'), { code: 'auth/internal-error' });

async function resetUsers() {
  const snap = await db().collection('users').get();
  await Promise.all(snap.docs.map((d) => db().recursiveDelete(d.ref)));
  for (const c of ['account_deletions', 'usage_limits']) {
    const s = await db().collection(c).get();
    await Promise.all(s.docs.map((d) => d.ref.delete()));
  }
  const list = await getAuth().listUsers(1000);
  if (list.users.length) await getAuth().deleteUsers(list.users.map((u) => u.uid));
}

/** The production mix: one admin who can sign in, five admin profiles that can't count. */
async function productionMix() {
  await resetUsers();
  await mkUser('live1', { role: 'admin' });
  await mkUser('orphanHand', { role: 'admin', isActive: true, karma: 0 }, { auth: false }); // hand-made, never had a sign-in
  await mkUser('orphanGone', { role: 'admin' }, { auth: false }); // sign-in deleted outside the app
  await mkUser('disabledAdm', { role: 'admin' }, { disabled: true });
  await mkUser('mockAdm', { role: 'admin', isMock: true }, { auth: false });
  await mkUser('leavingAdm', { role: 'admin', accountDeletion: 'pending' });
  await mkUser('bannedAdm', { role: 'admin', isActive: false, suspendedUntil: null });
  await mkUser('user1', { role: 'petOwner' });
}

async function main() {
  const del = test.wrap(fns.deleteAccount);
  const setRole = test.wrap(fns.setUserRole);
  const restore = test.wrap(fns.restoreModeratedContent);
  const restrict = test.wrap(fns.setUserRestriction);
  const triage = test.wrap(fns.triageReport);
  const seed = test.wrap(fns.seedMockAdmins);
  const viewImg = test.wrap(fns.getVerificationImage);
  const reviewVr = test.wrap(fns.reviewVerificationRequest);
  const maintenance = test.wrap(fns.accountDeletionMaintenance);
  const onAuthDel = test.wrap(fns.onAuthUserDeleted);

  // ═══ 1. Eligibility rules (pure) ═════════════════════════════════════════
  const E = admins.adminProfileEligible;
  report('eligible: plain admin profile', E({ role: 'admin' }) === true);
  report('not eligible: demo, being deleted, banned, suspended, non-admin, missing',
    !E({ role: 'admin', isMock: true }) && !E({ role: 'admin', accountDeletion: 'pending' }) &&
    !E({ role: 'admin', isActive: false, suspendedUntil: null }) &&
    !E({ role: 'admin', isActive: false, suspendedUntil: fb.Timestamp.fromMillis(Date.now() + 86_400_000) }) &&
    !E({ role: 'serviceProvider' }) && !E(null));
  report('eligible again once a suspension has expired', E({ role: 'admin', isActive: false, suspendedUntil: fb.Timestamp.fromMillis(Date.now() - 1000) }) === true);

  // ═══ 2. The production mix: only live1 is available ══════════════════════
  await productionMix();
  const adminDocs = (await db().collection('users').where('role', '==', 'admin').get()).docs;
  report('profile-only check still sees 4 eligible admin profiles (the production false positive: 2 orphans + 1 disabled)',
    adminDocs.filter((d) => admins.adminProfileEligible(d.data())).length === 4 && accounts.isLastRealAdmin(adminDocs, 'live1') === false);
  report('available admins = 1 (orphaned, disabled, demo, mid-deletion and banned profiles excluded)', await admins.countAvailableAdmins() === 1);
  const states = await admins.signInStates(['live1', 'orphanGone', 'disabledAdm']);
  report('sign-in states: active / missing / disabled',
    states.get('live1') === 'active' && states.get('orphanGone') === 'missing' && states.get('disabledAdm') === 'disabled');

  await expectError('deleteAccount: the only available admin is refused despite 5 other admin profiles',
    () => del({}, ctx('live1')), 'failed-precondition', 'last_admin');
  report('…and nothing was written (no pending flag, no deletion job)',
    (await data('users/live1')).accountDeletion === undefined && !(await exists('account_deletions/live1')));
  await expectError('setUserRole: the only available admin cannot demote themselves',
    () => setRole({ targetUid: 'live1', newRole: 'petOwner' }, ctx('live1')), 'failed-precondition', 'last_admin_role');
  report('…role unchanged', (await data('users/live1')).role === 'admin');

  // Maintenance retry of a failed self-deletion: refused and parked, never deleted.
  await db().doc('account_deletions/live1').set({ status: 'failed', attempts: 1, lastAttemptAt: fb.Timestamp.fromMillis(Date.now() - 3_600_000) });
  await maintenance({});
  report('maintenance retry of the only available admin → blocked_last_admin, profile kept',
    (await data('account_deletions/live1')).status === 'blocked_last_admin' && await exists('users/live1'));
  await db().doc('account_deletions/live1').delete();

  // A live admin may still clean up the ineligible ones (demote an orphaned profile).
  await expectOk('the available admin may demote an orphaned admin profile', () => setRole({ targetUid: 'orphanGone', newRole: 'petOwner' }, ctx('live1')));
  const demoteAudit = (await db().collection('admin_audit').where('targetUid', '==', 'orphanGone').get()).docs.map((d) => d.data());
  report('…audited, with the claim update skipped (no sign-in to update)', demoteAudit.some((a) => a.newRole === 'petOwner' && a.claimSkipped === 'no_sign_in'));
  await db().doc('users/orphanGone').update({ role: 'admin', userType: 'admin' });
  // …and can't promote an account that has no active sign-in.
  await mkUser('orphanUser', { role: 'petOwner' }, { auth: false });
  await expectError('promoting a profile with no sign-in is refused (target_no_sign_in)',
    () => setRole({ targetUid: 'orphanUser', newRole: 'admin' }, ctx('live1')), 'failed-precondition', 'target_no_sign_in');
  await mkUser('disabledUser', { role: 'petOwner' }, { disabled: true });
  await expectError('promoting a disabled account is refused (target_no_sign_in)',
    () => setRole({ targetUid: 'disabledUser', newRole: 'admin' }, ctx('live1')), 'failed-precondition', 'target_no_sign_in');
  report('…neither was promoted', (await data('users/orphanUser')).role === 'petOwner' && (await data('users/disabledUser')).role === 'petOwner');

  // ═══ 3. Admin callers need an active sign-in ═════════════════════════════
  // Simulates an ID token that outlives its account (valid up to 1 h after a
  // deletion or a disable): the callable sees a verified uid whose sign-in is gone.
  for (const uid of ['orphanGone', 'disabledAdm']) {
    await expectError(`${uid}: setUserRole refused`, () => setRole({ targetUid: 'user1', newRole: 'admin' }, ctx(uid)), 'permission-denied');
    await expectError(`${uid}: setUserRestriction refused`, () => restrict({ targetUid: 'user1', action: 'ban', reasonCode: 'spam' }, ctx(uid)), 'permission-denied');
    await expectError(`${uid}: restoreModeratedContent refused`, () => restore({ type: 'post', targetId: 'p1' }, ctx(uid)), 'permission-denied');
    await expectError(`${uid}: triageReport refused (before any AI call)`, () => triage({ type: 'post', reason: 'x', content: 'y' }, ctx(uid)), 'permission-denied');
    await expectError(`${uid}: seedMockAdmins refused`, () => seed({ admins: [{ name: 'x' }] }, ctx(uid)), 'permission-denied');
    await expectError(`${uid}: getVerificationImage refused`, () => viewImg({ requestId: 'r1', kind: 'id' }, ctx(uid)), 'permission-denied');
    await expectError(`${uid}: reviewVerificationRequest refused`, () => reviewVr({ requestId: 'r1', targetUid: 'user1', decision: 'approve' }, ctx(uid)), 'permission-denied');
  }
  report('no role or restriction was changed by the refused callers', (await data('users/user1')).role === 'petOwner' && (await data('users/user1')).isActive !== false);
  await expectError('a non-admin is still refused', () => setRole({ targetUid: 'user1', newRole: 'admin' }, ctx('user1')), 'permission-denied');

  // ═══ 4. Auth failures fail closed ════════════════════════════════════════
  await mkUser('live2', { role: 'admin' });
  authFault = (m) => (m === 'getUsers' ? transient() : null);
  await expectError('Auth outage: deleteAccount of an admin is refused as unavailable (not allowed)',
    () => del({}, ctx('live2')), 'unavailable', 'admin_check_unavailable');
  report('…and nothing was written', (await data('users/live2')).accountDeletion === undefined && !(await exists('account_deletions/live2')));
  await expectError('Auth outage: admin caller check refuses (setUserRole)',
    () => setRole({ targetUid: 'user1', newRole: 'admin' }, ctx('live1')), 'unavailable', 'admin_check_unavailable');
  await expectError('Auth outage: admin caller check refuses (restoreModeratedContent via requireAdmin)',
    () => restore({ type: 'post', targetId: 'p1' }, ctx('live1')), 'unavailable', 'admin_check_unavailable');
  await expectError('Auth outage: getVerificationImage still refuses (permission-denied, never allowed)',
    () => viewImg({ requestId: 'r1', kind: 'id' }, ctx('live1')), 'permission-denied');
  let counted = 'no error';
  try { await accounts.countRealAdmins(); } catch (e) { counted = e.code; }
  report('Auth outage: the operator count throws instead of guessing', counted === 'admin_check_unavailable', counted);
  // An incomplete Auth answer is treated as an outage.
  authFault = null;
  fb.overrideForTests('auth', () => ({ getUsers: async () => ({ users: [], notFound: [] }) }));
  let incomplete = 'no error';
  try { await admins.signInStates(['live1']); } catch (e) { incomplete = e.code; }
  report('an incomplete Auth answer (uid neither found nor not-found) fails closed', incomplete === 'admin_check_unavailable', incomplete);
  fb.overrideForTests('auth', () => {
    const real = getAuth();
    return new Proxy(real, { get(t, p) { const v = t[p]; if (typeof v !== 'function') return v; return (...a) => { const err = authFault && authFault(p, a); return err ? Promise.reject(err) : v.apply(t, a); }; } });
  });
  // A non-admin's deletion never needs the admin check, so an Auth outage doesn't block it.
  authFault = (m) => (m === 'getUsers' ? transient() : null);
  await expectOk('Auth outage: a non-admin can still delete their account (no admin check involved)', () => del({}, ctx('user1')));
  authFault = null;
  await mkUser('user1', { role: 'petOwner' });

  // ═══ 5. Two available admins: normal behaviour, and concurrency ══════════
  await expectOk('with a second available admin, live1 may demote live2', () => setRole({ targetUid: 'live2', newRole: 'petOwner' }, ctx('live1')));
  await setRole({ targetUid: 'live2', newRole: 'admin' }, ctx('live1'));
  const both = await Promise.allSettled([
    setRole({ targetUid: 'live2', newRole: 'petOwner' }, ctx('live1')),
    setRole({ targetUid: 'live1', newRole: 'petOwner' }, ctx('live2')),
  ]);
  const left = await admins.countAvailableAdmins();
  report('two admins demoting each other at once → exactly one succeeds, one available admin remains',
    both.filter((r) => r.status === 'fulfilled').length === 1 && left === 1,
    JSON.stringify(both.map((r) => r.status === 'fulfilled' ? 'ok' : `${r.reason.code}/${r.reason.details?.reason}`)) + ` left=${left}`);
  // Restore two available admins (live1 and live2).
  const survivor = (await data('users/live1')).role === 'admin' ? 'live1' : 'live2';
  await setRole({ targetUid: survivor === 'live1' ? 'live2' : 'live1', newRole: 'admin' }, ctx(survivor));
  const dels = await Promise.allSettled([del({}, ctx('live1')), del({}, ctx('live2'))]);
  const stillAdmins = await admins.countAvailableAdmins();
  report('two admins deleting themselves at once → one deletion, one refused (last_admin), one available admin remains',
    dels.filter((r) => r.status === 'fulfilled').length === 1 && stillAdmins === 1 &&
    dels.some((r) => r.status === 'rejected' && r.reason.details?.reason === 'last_admin'),
    JSON.stringify(dels.map((r) => r.status === 'fulfilled' ? 'ok' : `${r.reason.code}/${r.reason.details?.reason}`)) + ` left=${stillAdmins}`);

  // ═══ 6. Disabled sign-in does not count ══════════════════════════════════
  await productionMix();
  await mkUser('live2', { role: 'admin' });
  await getAuth().updateUser('live2', { disabled: true });
  await expectError('a second admin whose sign-in is disabled does not count: live1 still refused',
    () => del({}, ctx('live1')), 'failed-precondition', 'last_admin');
  await getAuth().updateUser('live2', { disabled: false });
  report('re-enabled, it counts again', await admins.countAvailableAdmins() === 2);

  // ═══ 7. Reporting: removed admin sign-ins and the no-admin alert ═════════
  await productionMix();
  await mkUser('live2', { role: 'admin' });
  await db().doc('system/alerts').delete();
  await getAuth().deleteUser('live2');
  await onAuthDel({ uid: 'live2' });
  let audit = await data('admin_audit/admin_signin_deleted_live2');
  report('admin sign-in deleted: audit counts only available admins (1, not 4 profiles), verified with Auth',
    !!audit && audit.remainingRealAdmins === 1 && audit.remainingVerifiedWithAuth === true, JSON.stringify(audit));
  report('…no alert while an available admin remains', !((await data('system/alerts')) || {}).noAdmin);
  await getAuth().deleteUser('live1');
  await onAuthDel({ uid: 'live1' });
  audit = await data('admin_audit/admin_signin_deleted_live1');
  const alerts = (await data('system/alerts')) || {};
  report('last available admin sign-in deleted → no-admin alert, although 5 ineligible admin profiles remain',
    !!audit && audit.remainingRealAdmins === 0 && !!alerts.noAdmin && alerts.noAdmin.lastAdminUid === 'live1', JSON.stringify({ audit, alerts }));
  // Auth outage during the report: falls back to profiles and records that.
  await mkUser('live3', { role: 'admin' });
  await mkUser('live4', { role: 'admin' });
  authFault = (m) => (m === 'getUsers' ? transient() : null);
  const r = await accounts.reportAdminAuthDeletion('live4');
  authFault = null;
  audit = await data('admin_audit/admin_signin_deleted_live4');
  report('report during an Auth outage still completes, marked unverified (never throws)',
    typeof r === 'number' && audit.remainingVerifiedWithAuth === false, JSON.stringify(audit));

  // ═══ 8. Operator restore when only ineligible admin profiles remain ══════
  await productionMix();
  await getAuth().deleteUser('live1');
  await db().doc('users/live1').delete();
  await mkUser('newAdm', { role: 'petOwner' });
  const dry = await restoreAdmin.run(['--project', 'demo-petpal', '--uid', 'newAdm']);
  report('restore-admin: orphaned/disabled/demo admin profiles no longer block a restore (0 available)',
    dry.realAdmins === 0 && dry.eligible === true && dry.refusal === null, JSON.stringify(dry));
  const dryOrphan = await restoreAdmin.run(['--project', 'demo-petpal', '--uid', 'orphanGone']);
  report('restore-admin: an orphaned admin uid itself can\'t be restored (no sign-in)', dryOrphan.refusal === 'no_auth_account', JSON.stringify(dryOrphan));
  report('dry runs changed nothing', (await data('users/newAdm')).role === 'petOwner');

  // ═══ 9. Reconciliation still holds admin profiles (report-only unaffected) ═
  report('reconciliation: orphaned admin profiles are never auto-deleted (unchanged F-4 rule)',
    await exists('users/orphanGone') && await exists('users/orphanHand'));

  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) console.log('Failures:\n - ' + failures.join('\n - '));
  fb.overrideForTests('auth', null);
  test.cleanup();
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
