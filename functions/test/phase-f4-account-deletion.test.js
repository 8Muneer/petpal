// Phase F-4: account deletion across every entry point: the 1st-gen Auth
// trigger, the prepared (undeployed) 2nd-gen trigger, maintenance retries and
// reconciliation of accounts deleted without any event (bulk Admin SDK
// deletions). Also the F-3 follow-ups: AI cache authorization, expiry and
// deletion, and the ratingSum reconciliation script.
//
// Runs in-process against the Firestore, Auth and Storage emulators with
// synthetic users; Auth/Storage failures are injected through the
// emulator-only fb.overrideForTests hook. Gemini is a counting fake.
// Run with `npm run test:f4`.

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
const idem = require('../idempotency.js');
const fb = require('../firebase');
const { authUserDeletedV2, OPTIONS: V2_OPTIONS } = require('../gen2/auth-user-deleted.js');
const ratingScript = require('../scripts/rating-sum-reconcile.js');
const { getAuth } = require('firebase-admin/auth');
const { getStorage } = require('firebase-admin/storage');
const sharp = require('sharp');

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

const db = () => fb.db();
const H = 60 * 60 * 1000;
const data = async (path) => (await db().doc(path).get()).data();
const exists = async (path) => (await db().doc(path).get()).exists;
const bucket = () => getStorage().bucket(BUCKET);
const fileExists = async (path) => (await bucket().file(path).exists())[0];
const ctx = (uid) => ({ auth: { uid, token: { email_verified: true } }, app: { appId: 'test' } });
const job = (uid) => data(`account_deletions/${uid}`);

async function mkUser(uid, profile = {}, { auth = true } = {}) {
  if (auth) {
    await getAuth().createUser({ uid, email: `${uid}@example.test`, password: 'secret123', emailVerified: true })
      .catch((e) => { if (e.code !== 'auth/uid-already-exists') throw e; });
  }
  await db().doc(`users/${uid}`).set({ uid, name: `N ${uid}`, role: 'petOwner', ...profile });
}

/** A full synthetic footprint: every kind of data deletion must handle. */
async function seedFootprint(uid, other) {
  const d = db();
  const day = new Date().toISOString().slice(0, 10);
  await d.doc(`users/${uid}/private/account`).set({ email: `${uid}@example.test`, fcmTokens: [`tok-${uid}`] });
  await d.doc(`users/${uid}/pets/p1`).set({ name: 'רקס' });
  await d.doc(`notifications/n-${uid}`).set({ userId: uid, title: 't', type: 'x' });
  await d.doc(`usage_limits/${uid}__${day}`).set({ day, ops: { compareLostFoundPair: { count: 1 } } });
  await d.doc(`usage_limits/claim__lostFoundAutoMatch__lf-${uid}`).set({ op: 'lostFoundAutoMatch', uid });
  await d.doc(`verification_requests/vr-${uid}`).set({ userId: uid, status: 'pending' });
  await d.doc(`lost_found_posts/lf-${uid}`).set({ reporterUid: uid, type: 'lost', imageUrl: null });
  await d.doc(`booking_requests/bk-${uid}`).set({ ownerUid: uid, ownerName: 'דנה', providerUid: other, providerName: 'P', status: 'completed' });
  await d.doc(`reviews/rv-${uid}`).set({ reviewerUid: uid, reviewerName: 'דנה', providerId: other, rating: 5 });
  await d.doc(`admin_audit/aud-${uid}`).set({ action: 'x', targetUid: uid, targetName: 'דנה' });
  await idem.aiOnce(`ai_compare:${uid}:a|b:1|2:m`, { leaseMs: 5000, cacheMs: 600_000, waitMs: 0, ownerUid: uid }, async () => ({ confidence: 1 }));
  for (const p of [`id_photos/${uid}`, `selfie_photos/${uid}`, `pets/${uid}/a.jpg`, `profile_images/${uid}`]) {
    await bucket().file(p).save(Buffer.from('synthetic'), { contentType: 'image/jpeg' });
  }
}
async function footprintGone(uid) {
  const d = db();
  const checks = {
    profile: !(await exists(`users/${uid}`)),
    privateAccountAndTokens: !(await exists(`users/${uid}/private/account`)),
    pets: !(await exists(`users/${uid}/pets/p1`)),
    notifications: !(await exists(`notifications/n-${uid}`)),
    usageCounters: (await d.collection('usage_limits').where(fb.FieldPath.documentId(), '>=', `${uid}__`).where(fb.FieldPath.documentId(), '<', `${uid}__\uf8ff`).get()).empty,
    usageClaims: !(await exists(`usage_limits/claim__lostFoundAutoMatch__lf-${uid}`)),
    aiCache: (await d.collection(idem.LEDGER).where('ownerUid', '==', uid).get()).empty,
    verificationRequest: !(await exists(`verification_requests/vr-${uid}`)),
    lostFound: !(await exists(`lost_found_posts/lf-${uid}`)),
    idPhoto: !(await fileExists(`id_photos/${uid}`)),
    selfie: !(await fileExists(`selfie_photos/${uid}`)),
    petFiles: !(await fileExists(`pets/${uid}/a.jpg`)),
    profileImage: !(await fileExists(`profile_images/${uid}`)),
  };
  const kept = {
    bookingAnonymized: (await data(`booking_requests/bk-${uid}`))?.ownerName === 'משתמש שנמחק',
    reviewAnonymized: (await data(`reviews/rv-${uid}`))?.reviewerName === 'משתמש שנמחק',
    auditKeptAnonymized: (await data(`admin_audit/aud-${uid}`))?.targetName === null,
  };
  const missing = Object.entries({ ...checks, ...kept }).filter(([, v]) => !v).map(([k]) => k);
  return { ok: missing.length === 0, missing };
}

// ── Fault injection (emulator-only hook) ────────────────────────────────────
let authFault = null; // (method) => error | null
fb.overrideForTests('auth', () => {
  const real = getAuth();
  return new Proxy(real, {
    get(target, prop) {
      const v = target[prop];
      if (typeof v !== 'function') return v;
      return (...a) => {
        const err = authFault && authFault(prop);
        if (err) return Promise.reject(err);
        return v.apply(target, a);
      };
    },
  });
});
let storageFaultsLeft = 0;
fb.overrideForTests('storage', () => {
  const real = getStorage();
  return {
    bucket: (name) => {
      const b = real.bucket(name);
      return new Proxy(b, {
        get(target, prop) {
          if (prop === 'deleteFiles' && storageFaultsLeft > 0) {
            return async () => { storageFaultsLeft--; throw Object.assign(new Error('storage unavailable'), { code: 503 }); };
          }
          const v = target[prop];
          return typeof v === 'function' ? v.bind(target) : v;
        },
      });
    },
  };
});
const transient = () => Object.assign(new Error('Auth backend unavailable'), { code: 'auth/internal-error' });

// ── Gemini fake (for the AI cache checks) ───────────────────────────────────
let JPEG;
let generateCalls = 0;
global.fetch = async (url) => {
  const u = String(url);
  if (u.includes(':generateContent')) {
    generateCalls++;
    const text = JSON.stringify({ confidence: 64, reason: 'דומה', comparisonTable: [] });
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] }), { status: 200 });
  }
  if (u.startsWith('https://firebasestorage.googleapis.com/')) {
    return new Response(JPEG, { status: 200, headers: { 'content-length': String(JPEG.length), 'content-type': 'image/jpeg' } });
  }
  throw new Error(`unexpected fetch to ${u}`);
};
const img = (path) => `https://firebasestorage.googleapis.com/v0/b/${BUCKET}/o/${encodeURIComponent(path)}?alt=media&token=t`;

async function main() {
  JPEG = await sharp({ create: { width: 200, height: 150, channels: 3, background: '#808040' } }).jpeg().toBuffer();
  process.env.GEMINI_API_KEY = 'test-secret-key';
  const d = db();
  const onAuthDel = test.wrap(fns.onAuthUserDeleted);
  const maintenance = test.wrap(fns.accountDeletionMaintenance);
  await mkUser('prvX', { role: 'serviceProvider', isVerified: true });
  await mkUser('admKeep', { role: 'admin' });

  // ═══ 1. Prepared 2nd-gen trigger: shape, not deployed ════════════════════
  const ep = authUserDeletedV2.__endpoint;
  report('gen2: onUserDeleted is a 2nd-gen Eventarc trigger (google.firebase.auth.user.v2.deleted, global)',
    ep.platform === 'gcfv2' && ep.eventTrigger.eventType === 'google.firebase.auth.user.v2.deleted' && ep.eventTrigger.region === 'global');
  report('gen2: same limits as the 1st-gen trigger, us-central1, no automatic retry',
    JSON.stringify(ep.region) === '["us-central1"]' && ep.timeoutSeconds === 540 && ep.availableMemoryMb === 512 && ep.eventTrigger.retry === false && V2_OPTIONS.retry === false);
  report('gen2: NOT exported from index.js (cannot be deployed by accident)',
    !Object.values(fns).some((f) => f && f.__endpoint && f.__endpoint.platform === 'gcfv2'));

  // ═══ 2. 1st + 2nd gen deliver the same deletion: one clean-up ════════════
  await mkUser('dual', {});
  await seedFootprint('dual', 'prvX');
  await getAuth().deleteUser('dual');
  const rawV2 = { id: 'evt-v2-1', specversion: '1.0', source: '//identitytoolkit.googleapis.com/projects/demo-petpal',
    type: 'google.firebase.auth.user.v2.deleted', time: new Date().toISOString(), data: { oldValue: { uid: 'dual', email: 'dual@example.test' } } };
  await Promise.all([onAuthDel({ uid: 'dual' }), authUserDeletedV2(rawV2), onAuthDel({ uid: 'dual' }), authUserDeletedV2.run({ data: { uid: 'dual' } })]);
  const fpDual = await footprintGone('dual');
  report('1st-gen ×2 + 2nd-gen ×2 (raw Eventarc payload and .run) → one clean-up, everything removed, shared records kept',
    fpDual.ok && (await job('dual')).attempts === 1 && (await job('dual')).status === 'completed', JSON.stringify(fpDual.missing));

  // ═══ 3. The account still exists → nothing is deleted ═════════════════════
  await mkUser('alive', {});
  await seedFootprint('alive', 'prvX');
  const outAlive = await accounts.handleAuthUserDeleted('alive');
  report('a deletion event for an account that still exists deletes nothing',
    outAlive === 'user_exists' && await exists('users/alive') && await fileExists('id_photos/alive') && (await job('alive')).status === 'cancelled_user_exists');

  // ═══ 4. Transient Auth failure never deletes; retry recovers ═════════════
  await mkUser('flaky', { role: 'admin' });
  await seedFootprint('flaky', 'prvX');
  await getAuth().deleteUser('flaky');
  authFault = (m) => (m === 'getUser' ? transient() : null);
  await expectError('transient Auth failure → the clean-up fails loudly…', () => onAuthDel({ uid: 'flaky' }), 'auth/internal-error');
  report('…and deletes nothing', await exists('users/flaky') && await fileExists('selfie_photos/flaky') && (await job('flaky')).status === 'failed');
  authFault = null;
  await maintenance({});
  const fpFlaky = await footprintGone('flaky');
  report('maintenance retries an Auth-gone deletion on its own path: no last-admin block, completes',
    fpFlaky.ok && (await job('flaky')).status === 'completed', JSON.stringify({ missing: fpFlaky.missing, job: (await job('flaky')).status }));
  const flakyAudit = await data('admin_audit/admin_signin_deleted_flaky');
  report('…and the admin sign-in removal is still audited on the retry path (once, with the remaining-admin count)',
    !!flakyAudit && flakyAudit.remainingRealAdmins >= 1);

  // ═══ 5. Interrupted clean-up and expired leases ══════════════════════════
  await mkUser('cut', {});
  await seedFootprint('cut', 'prvX');
  await getAuth().deleteUser('cut');
  storageFaultsLeft = 1;
  await expectError('clean-up interrupted part-way (Storage outage)', () => accounts.handleAuthUserDeleted('cut'), 503);
  report('…the job is left failed for a retry', (await job('cut')).status === 'failed');
  await maintenance({});
  report('…and the next maintenance run finishes it', (await footprintGone('cut')).ok && (await job('cut')).status === 'completed');

  await mkUser('lease', {});
  await seedFootprint('lease', 'prvX');
  await getAuth().deleteUser('lease');
  await d.doc('account_deletions/lease').set({ status: 'in_progress', source: 'auth_deleted', attempts: 1,
    lastAttemptAt: fb.Timestamp.fromMillis(Date.now() - 2 * 60_000) });
  report('a live lease (worker still running) is not taken over', await accounts.handleAuthUserDeleted('lease') === 'skipped' && await exists('users/lease'));
  await d.doc('account_deletions/lease').update({ lastAttemptAt: fb.Timestamp.fromMillis(Date.now() - 30 * 60_000) });
  await maintenance({});
  report('an expired lease (worker died) is taken over by maintenance and completed', (await footprintGone('lease')).ok);

  // ═══ 6. Bulk Auth deletion: no events at all → reconciliation ════════════
  await d.doc('system/account_reconciliation').delete();
  const bulk = ['blk1', 'blk2', 'blk3'];
  for (const uid of bulk) { await mkUser(uid, {}); await seedFootprint(uid, 'prvX'); }
  await mkUser('mockOnly', { isMock: true }, { auth: false });
  await mkUser('leaving', { accountDeletion: 'pending' }, { auth: false });
  await mkUser('orphanAdmin', { role: 'admin' }, { auth: false });
  const bulkRes = await getAuth().deleteUsers(bulk);
  report('bulk Admin SDK deletion succeeded (fires no Auth events)', bulkRes.successCount === 3);

  const T0 = Date.now();
  let r = await accounts.reconcileOrphanedProfiles(T0, { page: 1000 });
  const suspects = (await d.collection('account_deletions').where('status', '==', 'orphan_suspected').get()).docs.map((x) => x.id);
  report('reconciliation scan finds the bulk-deleted accounts (and the admin without sign-in) as SUSPECTS only',
    bulk.every((u) => suspects.includes(u)) && suspects.includes('orphanAdmin') && await exists('users/blk1'), JSON.stringify(suspects));
  report('…never seeded demo profiles or accounts already being deleted',
    !suspects.includes('mockOnly') && !suspects.includes('leaving'));
  r = await accounts.reconcileOrphanedProfiles(T0 + 10 * 60_000, { page: 1000 });
  report('…not acted on before the confirmation delay', r.confirmed === 0 && r.reported === 0 && await exists('users/blk2'));

  r = await accounts.reconcileOrphanedProfiles(T0 + 2 * H, { page: 1000 });
  report('REPORT-ONLY by default: confirmed orphans are reported, nothing deleted',
    r.mode === 'report' && r.reported >= 3 && (await job('blk1')).status === 'orphan_reported' && await exists('users/blk1') && await fileExists('id_photos/blk1'),
    JSON.stringify(r));

  await d.doc('system/privacy').set({ orphanCleanupEnabled: true }, { merge: true });
  r = await accounts.reconcileOrphanedProfiles(T0 + 3 * H, { page: 1000 });
  const bulkGone = await Promise.all(bulk.map(footprintGone));
  report('with orphanCleanupEnabled the reported orphans are cleaned up through the shared workflow',
    r.mode === 'cleanup' && bulkGone.every((x) => x.ok) && (await Promise.all(bulk.map(job))).every((j) => j.status === 'completed' && j.source === 'reconciliation'),
    JSON.stringify(bulkGone.map((x) => x.missing)));
  report('a real admin without a sign-in is NEVER removed automatically: held for a human, alert raised',
    await exists('users/orphanAdmin') && (await job('orphanAdmin')).status === 'needs_attention' &&
    (await exists('admin_audit/admin_signin_deleted_orphanAdmin')));

  // Transient Auth failure during the scan: nothing suspected, cursor kept.
  await d.doc('system/account_reconciliation').set({ cursor: 'blk0' });
  await mkUser('gone2', {});
  await getAuth().deleteUser('gone2');
  authFault = (m) => (m === 'getUsers' ? transient() : null);
  const maint = await maintenance({}).then(() => 'ok', (e) => e);
  authFault = null;
  report('Auth outage during the scan: maintenance survives, suspects nobody, keeps the cursor',
    maint === 'ok' && !(await exists('account_deletions/gone2')) && (await data('system/account_reconciliation')).cursor === 'blk0');

  // Paging: a small page walks the whole collection over several runs.
  await d.doc('system/account_reconciliation').delete();
  let runs = 0;
  let complete = false;
  while (!complete && runs < 100) { runs++; complete = (await accounts.reconcileOrphanedProfiles(Date.now(), { page: 3 })).passComplete; }
  const userCount = (await d.collection('users').count().get()).data().count;
  report('paging: a full pass over all profiles takes ceil(n / page) runs, then starts over',
    complete && runs === Math.floor(userCount / 3) + 1 && !(await data('system/account_reconciliation')).cursor, `${runs} runs for ${userCount}`);
  report('…gone2 was found on the clean pass', (await job('gone2'))?.status === 'orphan_suspected');

  // ═══ 7. Admin protection on the self-service path is unchanged ═══════════
  const del = test.wrap(fns.deleteAccount);
  await d.collection('users').where('role', '==', 'admin').get().then((s) => Promise.all(s.docs
    .filter((x) => x.id !== 'admKeep').map((x) => x.ref.update({ role: 'petOwner' }))));
  await expectError('the last real admin still cannot delete their own account',
    () => del({}, { auth: { uid: 'admKeep', token: { auth_time: Math.floor(Date.now() / 1000) } }, app: { appId: 't' } }), 'failed-precondition', 'last_admin');

  // ═══ 8. F-3 follow-up: AI cache authorization, expiry, deletion ══════════
  await mkUser('aiA', {});
  await mkUser('aiB', {});
  await mkUser('aiC', {});
  const nowTs = fb.Timestamp.now();
  for (const [id, uid, type] of [['lfA1', 'aiA', 'lost'], ['lfB1', 'aiB', 'found']]) {
    await d.doc(`lost_found_posts/${id}`).set({ reporterUid: uid, type, species: 'dog', status: 'active', imageUrl: img(`lost_found/${uid}/${id}`), createdAt: nowTs });
  }
  const compare = test.wrap(fns.compareLostFoundPair);
  generateCalls = 0;
  await compare({ postId1: 'lfA1', postId2: 'lfB1' }, ctx('aiA'));
  await expectError('AI cache: a user who owns neither post is refused even though an answer is cached',
    () => compare({ postId1: 'lfA1', postId2: 'lfB1' }, ctx('aiC')), 'permission-denied', 'not_owner');
  await compare({ postId1: 'lfA1', postId2: 'lfB1' }, ctx('aiB'));
  report('AI cache: entries are per caller (the other owner gets their own, charged once)', generateCalls === 2);
  await d.doc('users/aiA').update({ isActive: false });
  await expectError('AI cache: a caller restricted since is refused, not served from cache',
    () => compare({ postId1: 'lfA1', postId2: 'lfB1' }, ctx('aiA')), 'permission-denied', 'account_restricted');
  const entries = (await d.collection(idem.LEDGER).where('ownerUid', '==', 'aiB').get()).docs.map((x) => x.data());
  report('AI cache: stored with its owner and a ≤10-minute expiry',
    entries.length === 1 && entries[0].cachedUntil.toMillis() <= Date.now() + 10 * 60_000 + 5000 && entries[0].expireAt.toMillis() === entries[0].cachedUntil.toMillis());
  const bEntry = (await d.collection(idem.LEDGER).where('ownerUid', '==', 'aiB').get()).docs[0];
  await bEntry.ref.update({ cachedUntil: fb.Timestamp.fromMillis(Date.now() - 1000) });
  await compare({ postId1: 'lfA1', postId2: 'lfB1' }, ctx('aiB'));
  report('AI cache: an expired answer is recomputed (and charged) once', generateCalls === 3);
  await getAuth().deleteUser('aiB');
  await accounts.handleAuthUserDeleted('aiB');
  report('AI cache: deleting the account removes its cached answers',
    (await d.collection(idem.LEDGER).where('ownerUid', '==', 'aiB').get()).empty);

  // ═══ 9. ratingSum reconciliation script (rollback / roll-forward) ════════
  await mkUser('rsOk', { role: 'serviceProvider', ratingAverage: 4, reviewCount: 2, ratingSum: 8 });
  await mkUser('rsStale', { role: 'serviceProvider', ratingAverage: 3, reviewCount: 3, ratingSum: 8 }); // old code changed avg/count
  await mkUser('rsNone', { role: 'serviceProvider', ratingAverage: 5, reviewCount: 1 });
  const dry = await ratingScript.run(['--project', 'demo-petpal']);
  report('ratingSum report: counts consistent / inconsistent / without, read-only',
    dry.mode === 'DRY RUN' && dry.inconsistent >= 1 && dry.consistent >= 1 && dry.withoutRatingSum >= 1 &&
    (await data('users/rsStale')).ratingSum === 8, JSON.stringify(dry));
  report('ratingSum report: aggregate counts only, no uids', !JSON.stringify(dry).includes('rsStale'));
  let refused = false;
  try { ratingScript.parseArgs(['--project', 'p', '--apply']); } catch (_) { refused = true; }
  report('ratingSum script: --apply without an explicit action is refused', refused);
  const applied = await ratingScript.run(['--project', 'demo-petpal', '--apply', '--remove-rating-sum']);
  report('ratingSum --remove-rating-sum: the field is gone everywhere, averages untouched',
    applied.removed >= 2 && (await data('users/rsStale')).ratingSum === undefined && (await data('users/rsStale')).ratingAverage === 3);
  await d.doc('reviews/rvRS').set({ providerId: 'rsStale', rating: 5 });
  await test.wrap(fns.onReviewWrite)(test.makeChange({ exists: false, data: () => undefined, ref: d.doc('reviews/rvRS') }, await d.doc('reviews/rvRS').get()), { params: { reviewId: 'rvRS' }, eventId: 'f4-rvRS' });
  const rs = await data('users/rsStale');
  report('…after which F-3 code continues correctly from average × count (3×3 + 5 = 14 over 4)',
    rs.reviewCount === 4 && Math.abs(rs.ratingAverage - 3.5) < 1e-9 && rs.ratingSum === 14, JSON.stringify(rs));

  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) console.log('Failures:\n - ' + failures.join('\n - '));
  fb.overrideForTests('auth', null);
  fb.overrideForTests('storage', null);
  test.cleanup();
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
