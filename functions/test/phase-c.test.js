// Phase C: account deletion (PRIV-1), verification-document retention
// (PRIV-2), private push tokens (SEC-1) and the data migration. Runs the real
// functions against the Firestore + Auth + Storage emulators with synthetic
// data. Run with `npm run test:phasec`.

process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080';
process.env.FIREBASE_AUTH_EMULATOR_HOST = '127.0.0.1:9099';
process.env.FIREBASE_STORAGE_EMULATOR_HOST = '127.0.0.1:9199';
process.env.STORAGE_EMULATOR_HOST = 'http://127.0.0.1:9199';
process.env.GCLOUD_PROJECT = 'demo-petpal';
const BUCKET = 'demo-petpal.firebasestorage.app';
process.env.FIREBASE_CONFIG = JSON.stringify({ projectId: 'demo-petpal', storageBucket: BUCKET });
require('./_emulator-guard.cjs').assertEmulatorOnly();

const test = require('firebase-functions-test')({ projectId: 'demo-petpal', storageBucket: BUCKET });
const myFunctions = require('../index.js');
const accounts = require('../accounts.js');
const migrate = require('../scripts/phase-c-migrate.js');
const fb = require('../firebase');

let pass = 0;
let fail = 0;
const failures = [];
function report(name, ok, extra) {
  if (ok) { pass++; console.log('PASS:', name); } else {
    fail++; failures.push(name); console.log('FAIL:', name, extra || '');
  }
}
async function expectError(name, fn, code, reason) {
  try {
    await fn();
    report(name, false, 'expected an error');
  } catch (e) {
    report(name, e.code === code && (!reason || e.details?.reason === reason), `${e.code} ${JSON.stringify(e.details || {})}`);
  }
}

const db = () => fb.db();
const bucket = () => fb.storage().bucket(BUCKET);
const nowSec = () => Math.floor(Date.now() / 1000);
const freshCtx = (uid) => ({ auth: { uid, token: { auth_time: nowSec() - 30 } }, app: { appId: 'test' } });
const staleCtx = (uid) => ({ auth: { uid, token: { auth_time: nowSec() - 3600 } }, app: { appId: 'test' } });
const exists = async (path) => (await db().doc(path).get()).exists;
const fileExists = async (path) => (await bucket().file(path).exists())[0];
const url = (path) => `https://firebasestorage.googleapis.com/v0/b/${BUCKET}/o/${encodeURIComponent(path)}?alt=media&token=t1`;
const put = (path) => bucket().file(path).save(Buffer.from([0xff, 0xd8, 0xff]),
  { metadata: { contentType: 'image/jpeg', metadata: { firebaseStorageDownloadTokens: 'tok-123' } } });

/** A user with something in every place an account touches. */
async function seedFullUser(uid, other) {
  await fb.auth().createUser({ uid, email: `${uid}@example.test`, password: 'secret123' });
  const d = db();
  await d.doc(`users/${uid}`).set({ uid, name: `Name ${uid}`, role: 'serviceProvider' });
  await d.doc(`users/${uid}/private/account`).set({ email: `${uid}@example.test`, phone: '050-0000000', fcmTokens: ['tokA'] });
  await d.doc(`users/${uid}/pets/p1`).set({ name: 'Rex' });
  await d.doc(`posts/${uid}_post`).set({ authorUid: uid, imageUrls: [url(`post_images/${uid}/x_1_0`)], likes: [] });
  await d.doc(`posts/${uid}_post/comments/c1`).set({ authorUid: other, text: 'hi' });
  await d.doc(`posts/${other}_post`).set({ authorUid: other, likes: [uid, other], commentCount: 1 });
  await d.doc(`posts/${other}_post/comments/c9`).set({ authorUid: uid, text: 'mine' });
  await d.doc(`lost_found_posts/${uid}_lf`).set({ reporterUid: uid, imageUrl: url(`lost_found/${uid}/${uid}_lf`),
    matches: [{ postId: `${other}_lf` }] });
  await d.doc(`lost_found_posts/${other}_lf`).set({ reporterUid: other,
    matches: [{ postId: `${uid}_lf`, reporterName: `Name ${uid}` }, { postId: 'keep' }] });
  await d.doc(`walk_requests/${uid}_wr`).set({ ownerUid: uid, status: 'open' });
  await d.doc(`walk_requests/${uid}_wr/applications/${other}`).set({ providerUid: other });
  await d.doc(`sitting_requests/${other}_sr`).set({ ownerUid: other, status: 'open' });
  await d.doc(`sitting_requests/${other}_sr/applications/${uid}`).set({ providerUid: uid, status: 'pending' });
  await d.doc(`walk_services/${uid}_ws`).set({ providerUid: uid });
  await d.doc(`verification_requests/${uid}_vr`).set({ userId: uid, status: 'pending', idPhotoPath: `id_photos/${uid}` });
  await d.doc(`notifications/${uid}_n`).set({ userId: uid, title: 't' });
  await d.doc(`usage_limits/${uid}__2030-01-01`).set({ ops: {} });
  await d.doc(`booking_requests/${uid}_b1`).set({ ownerUid: uid, providerUid: other, ownerName: `Name ${uid}`,
    contactPhone: '050-1', location: 'Street 1', status: 'completed' });
  await d.doc(`booking_requests/${uid}_b2`).set({ ownerUid: other, providerUid: uid, providerName: `Name ${uid}`,
    status: 'completed' });
  await d.doc(`reviews/${uid}_b1`).set({ reviewerUid: uid, reviewerName: `Name ${uid}`, providerId: other, rating: 5 });
  await d.doc(`reviews/${uid}_b2`).set({ reviewerUid: other, providerId: uid, rating: 4 });
  const convo = [uid, other].sort().join('_');
  await d.doc(`conversations/${convo}`).set({ participants: [uid, other],
    participantNames: { [uid]: `Name ${uid}`, [other]: 'Other' }, participantPhotoUrls: { [uid]: 'p', [other]: 'q' } });
  await d.doc(`conversations/${convo}/messages/m1`).set({ senderId: uid, senderName: `Name ${uid}`, senderPhotoUrl: 'p', text: 'hello' });
  // Alerts to the other party that quote this user's name / message text.
  await d.doc(`notifications/${other}_about_${uid}_booking`).set({ userId: other, body: `Name ${uid} sent a request`,
    data: { bookingId: `${uid}_b1` } });
  await d.doc(`notifications/${other}_about_${uid}_msg`).set({ userId: other, title: `Name ${uid}`, body: 'hello',
    data: { conversationId: convo } });
  await d.doc(`notifications/${other}_unrelated_${uid}`).set({ userId: other, body: 'other', data: { bookingId: 'zzz' } });
  await d.doc(`conversations/${convo}/messages/m2`).set({ senderId: other, senderName: 'Other', text: 'hey' });
  await d.doc(`reports/r_${uid}`).set({ reporterId: uid, reporterName: `Name ${uid}`, targetId: 'x', type: 'post' });
  for (const p of [`profile_images/${uid}`, `id_photos/${uid}`, `selfie_photos/${uid}`, `lost_found/${uid}/${uid}_lf`,
    `post_images/${uid}/x_1_0`, `pets/${uid}/rex.jpg`]) await put(p);
  return convo;
}

async function main() {
  const del = test.wrap(myFunctions.deleteAccount);
  const d = db();

  // ── Authorization & re-authentication ─────────────────────────────────────
  await expectError('deleteAccount: signed-out caller is rejected', () => del({}, {}), 'unauthenticated');
  await fb.auth().createUser({ uid: 'stale1' });
  await d.doc('users/stale1').set({ name: 'S', role: 'petOwner' });
  await expectError('deleteAccount: a sign-in older than 5 minutes is refused (reauth_required)',
    () => del({}, staleCtx('stale1')), 'failed-precondition', 'reauth_required');
  report('…and nothing was deleted', await exists('users/stale1'));
  await expectError('deleteAccount: a token without auth_time is refused',
    () => del({}, { auth: { uid: 'stale1', token: {} }, app: { appId: 't' } }), 'failed-precondition', 'reauth_required');

  await fb.auth().createUser({ uid: 'zed' });
  await d.doc('users/zed').set({ name: 'Z', role: 'petOwner' });
  await d.doc('users/victim').set({ name: 'V', role: 'petOwner' });
  await del({ uid: 'victim', targetUid: 'victim', userId: 'victim' }, freshCtx('zed'));
  report('deleteAccount deletes only the caller: client-supplied ids are ignored',
    !(await exists('users/zed')) && await exists('users/victim'));

  // ── Full deletion ─────────────────────────────────────────────────────────
  const convo = await seedFullUser('alice', 'bob');
  await d.doc('users/bob').set({ name: 'Bob', role: 'petOwner' });
  const res = await del({}, freshCtx('alice'));
  report('deleteAccount succeeds with a recent sign-in', res.success === true);
  let authGone = false;
  try { await fb.auth().getUser('alice'); } catch (e) { authGone = e.code === 'auth/user-not-found'; }
  report('the Firebase Auth account is deleted', authGone);
  for (const p of ['users/alice', 'users/alice/private/account', 'users/alice/pets/p1', 'posts/alice_post',
    'posts/alice_post/comments/c1', 'posts/bob_post/comments/c9', 'lost_found_posts/alice_lf', 'walk_requests/alice_wr',
    'walk_requests/alice_wr/applications/bob', 'sitting_requests/bob_sr/applications/alice', 'walk_services/alice_ws',
    'verification_requests/alice_vr', 'notifications/alice_n', 'usage_limits/alice__2030-01-01', 'reviews/alice_b2']) {
    report(`deleted: ${p}`, !(await exists(p)));
  }
  for (const p of ['profile_images/alice', 'id_photos/alice', 'selfie_photos/alice', 'lost_found/alice/alice_lf',
    'post_images/alice/x_1_0', 'pets/alice/rex.jpg']) {
    report(`file deleted: ${p}`, !(await fileExists(p)));
  }
  const b1 = (await d.doc('booking_requests/alice_b1').get()).data();
  report('booking (as owner) kept for the provider, owner identity and contact details removed',
    b1.status === 'completed' && b1.ownerName === accounts.DELETED_NAME && b1.contactPhone === undefined &&
    b1.location === undefined && b1.ownerDeleted === true);
  const b2 = (await d.doc('booking_requests/alice_b2').get()).data();
  report('booking (as provider) kept for the owner, provider anonymized', b2.providerName === accounts.DELETED_NAME && b2.providerDeleted === true);
  const r1 = (await d.doc('reviews/alice_b1').get()).data();
  report('reviews she wrote are kept (rating) but anonymized', r1.rating === 5 && r1.reviewerName === accounts.DELETED_NAME);
  const c = (await d.doc(`conversations/${convo}`).get()).data();
  report('conversation kept for the other participant, her name/photo anonymized',
    c.participantNames.alice === accounts.DELETED_NAME && c.participantPhotoUrls.alice === undefined &&
    c.deletedParticipants.includes('alice') && c.participantNames.bob === 'Other');
  report('her messages show as "deleted user" without her photo; the other side\'s are untouched',
    (await d.doc(`conversations/${convo}/messages/m1`).get()).data().senderName === accounts.DELETED_NAME &&
    (await d.doc(`conversations/${convo}/messages/m1`).get()).data().senderPhotoUrl === undefined &&
    (await d.doc(`conversations/${convo}/messages/m2`).get()).data().senderName === 'Other');
  report('her like is removed from other users\' posts', !(await d.doc('posts/bob_post').get()).data().likes.includes('alice'));
  report('Lost & Found matches pointing at her post are removed from other posts',
    (await d.doc('lost_found_posts/bob_lf').get()).data().matches.map((m) => m.postId).join() === 'keep');
  const rep = (await d.doc('reports/r_alice').get()).data();
  report('reports she filed are kept for moderation, without her identity', rep.reporterId === 'deleted-user' && rep.reporterName === undefined);
  report('other users\' data is untouched', await exists('users/bob') && await exists('posts/bob_post') &&
    await exists('sitting_requests/bob_sr') && await exists('lost_found_posts/bob_lf'));
  report('alerts sent to others about her bookings and messages are removed; unrelated ones kept',
    !(await exists('notifications/bob_about_alice_booking')) && !(await exists('notifications/bob_about_alice_msg')) &&
    await exists('notifications/bob_unrelated_alice'));
  const job = (await d.doc('account_deletions/alice').get()).data();
  report('the deletion job is recorded as completed (no personal data in it)',
    job.status === 'completed' && !JSON.stringify(job).includes('example.test'));

  // ── Idempotent and recoverable ────────────────────────────────────────────
  await accounts.deleteAccountForUser('alice');
  report('running the deletion again for an already-deleted account is a harmless no-op', true);

  await seedFullUser('carol', 'bob');
  const realDeleteFiles = Object.getPrototypeOf(bucket()).deleteFiles;
  let failedOnce = false;
  Object.getPrototypeOf(bucket()).deleteFiles = function (...a) {
    if (!failedOnce) { failedOnce = true; return Promise.reject(new Error('simulated storage outage')); }
    return realDeleteFiles.apply(this, a);
  };
  await expectError('a failure part-way surfaces as deletion_incomplete', () => del({}, freshCtx('carol')),
    'internal', 'deletion_incomplete');
  Object.getPrototypeOf(bucket()).deleteFiles = realDeleteFiles;
  let stillSignedIn = false;
  try { await fb.auth().getUser('carol'); stillSignedIn = true; } catch (_) { /* gone */ }
  report('…the Auth account still exists, so the user can retry', stillSignedIn);
  report('…the job is marked failed', (await d.doc('account_deletions/carol').get()).data().status === 'failed');
  await del({}, freshCtx('carol'));
  report('retrying completes the deletion', !(await exists('users/carol')) && !(await fileExists('id_photos/carol')) &&
    (await d.doc('account_deletions/carol').get()).data().status === 'completed');

  // ── Last real administrator ───────────────────────────────────────────────
  for (const u of ['adm1', 'adm2']) await fb.auth().createUser({ uid: u });
  await d.doc('users/adm1').set({ role: 'admin', name: 'A1' });
  await d.doc('users/seed_admin_0').set({ role: 'admin', isMock: true });
  await expectError('the only real admin cannot delete their account (mock admins don\'t count)',
    () => del({}, freshCtx('adm1')), 'failed-precondition', 'last_admin');
  report('…and nothing was deleted', await exists('users/adm1'));
  await d.doc('users/adm2').set({ role: 'admin', name: 'A2' });
  const both = await Promise.allSettled([del({}, freshCtx('adm1')), del({}, freshCtx('adm2'))]);
  const okCount = both.filter((r) => r.status === 'fulfilled').length;
  const left = (await d.collection('users').where('role', '==', 'admin').get()).docs.filter((x) => !x.data().isMock).length;
  report('two admins deleting themselves at once: exactly one succeeds, one real admin remains', okCount === 1 && left === 1,
    `succeeded ${okCount}, admins left ${left}`);
  const setRole = test.wrap(myFunctions.setUserRole);
  const realAdmins = async () => (await d.collection('users').where('role', '==', 'admin').get()).docs
    .filter((x) => !x.data().isMock).map((x) => x.id);
  // Start from exactly two real admins.
  for (const id of await realAdmins()) await d.doc(`users/${id}`).update({ role: 'petOwner' });
  for (const u of ['adm3', 'adm4']) {
    await fb.auth().createUser({ uid: u });
    await d.doc(`users/${u}`).set({ role: 'admin', name: u });
  }
  await d.doc('users/adm3').update({ accountDeletion: 'pending' });
  await expectError('setUserRole: an admin whose deletion is pending doesn\'t count — the other can\'t be demoted',
    () => setRole({ targetUid: 'adm4', newRole: 'petOwner' }, freshCtx('adm3')), 'failed-precondition');
  await d.doc('users/adm3').update({ accountDeletion: fb.FieldValue.delete() });

  const raced = await Promise.allSettled([
    del({}, freshCtx('adm3')),
    setRole({ targetUid: 'adm4', newRole: 'petOwner' }, freshCtx('adm3')),
  ]);
  const remaining = await realAdmins();
  report('deleting yourself while demoting the other admin at the same moment: a real admin always remains',
    remaining.length >= 1 && raced.some((r) => r.status === 'rejected'),
    `remaining ${remaining.join(',')} ${raced.map((r) => r.status).join(',')}`);

  report('last-admin rule: a pending admin is never "the other admin"',
    accounts.isLastRealAdmin([{ id: 'a', data: () => ({ role: 'admin', accountDeletion: 'pending' }) }], 'a') === true &&
    accounts.isLastRealAdmin([{ id: 'a', data: () => ({ role: 'admin', accountDeletion: 'pending' }) },
      { id: 'b', data: () => ({ role: 'admin', accountDeletion: 'pending' }) }], 'a') === true &&
    accounts.isLastRealAdmin([{ id: 'a', data: () => ({ role: 'admin' }) },
      { id: 'b', data: () => ({ role: 'admin', accountDeletion: 'failed' }) }], 'a') === false);

  // A failed deletion hands the admin role back (accountDeletion: 'failed').
  for (const id of await realAdmins()) await d.doc(`users/${id}`).update({ role: 'petOwner' });
  for (const u of ['adm5', 'adm6']) {
    await fb.auth().createUser({ uid: u });
    await d.doc(`users/${u}`).set({ role: 'admin', name: u });
  }
  const realDF = Object.getPrototypeOf(bucket()).deleteFiles;
  Object.getPrototypeOf(bucket()).deleteFiles = () => Promise.reject(new Error('outage'));
  await expectError('admin deletion failing part-way', () => del({}, freshCtx('adm5')), 'internal', 'deletion_incomplete');
  Object.getPrototypeOf(bucket()).deleteFiles = realDF;
  report('…marks the profile accountDeletion "failed" (counts as an admin again)',
    (await d.doc('users/adm5').get()).data().accountDeletion === 'failed');
  await del({}, freshCtx('adm6'));
  report('…and the other admin may now delete their own account (adm5 remains)',
    !(await exists('users/adm6')) && (await realAdmins()).includes('adm5'));

  // ── Concurrent requests for the same account ─────────────────────────────
  await fb.auth().createUser({ uid: 'ivy' });
  await d.doc('users/ivy').set({ name: 'Ivy', role: 'petOwner' });
  await d.doc('account_deletions/ivy').set({ status: 'in_progress',
    lastAttemptAt: fb.Timestamp.fromMillis(Date.now() - 60_000) });
  await expectError('a second request while a deletion is running is refused (deletion_in_progress)',
    () => del({}, freshCtx('ivy')), 'failed-precondition', 'deletion_in_progress');
  report('…and nothing was deleted by it', await exists('users/ivy'));
  await d.doc('account_deletions/ivy').update({
    lastAttemptAt: fb.Timestamp.fromMillis(Date.now() - 20 * 60_000) });
  await del({}, freshCtx('ivy'));
  report('a run that died without finishing (lease expired) can be resumed', !(await exists('users/ivy')));

  // ── Post-deletion sweep (stale ID tokens) ─────────────────────────────────
  await fb.auth().createUser({ uid: 'hank' });
  await d.doc('users/hank').set({ name: 'Hank', role: 'petOwner' });
  const hankDeletedAt = Date.now();
  await accounts.deleteAccountForUser('hank', hankDeletedAt);
  // Writes that another device with a still-valid ID token could make afterwards.
  await d.doc('users/hank/private/account').set({ fcmTokens: ['late'] });
  await d.doc('posts/hank_late').set({ authorUid: 'hank', likes: [] });
  await d.doc('notifications/hank_late').set({ userId: 'hank', title: 't' });
  const early = await accounts.sweepDeletedAccounts(hankDeletedAt + 60_000);
  report('sweep waits until pre-deletion ID tokens have expired', early.swept === 0 && await exists('posts/hank_late'));
  const sweep = await accounts.sweepDeletedAccounts(hankDeletedAt + accounts.SWEEP_DELAY_MS + 60_000);
  report('sweep removes data written after the deletion by a stale token',
    sweep.swept >= 1 && !(await exists('posts/hank_late')) && !(await exists('notifications/hank_late')) &&
    !(await exists('users/hank/private/account')));
  report('sweep runs once per deletion', (await d.doc('account_deletions/hank').get()).data().swept === true &&
    (await accounts.sweepDeletedAccounts(hankDeletedAt + 10 * accounts.SWEEP_DELAY_MS)).swept === 0);

  // ── SEC-1: push tokens come from the private account doc ──────────────────
  const sent = [];
  fb.overrideForTests('messaging', () => ({
    sendEachForMulticast: async ({ tokens }) => { sent.push(...tokens);
      return { responses: tokens.map((t) => (t === 'deadTok' ? { error: { code: 'messaging/registration-token-not-registered' } } : {})) }; },
  }));
  await d.doc('users/dan').set({ name: 'Dan', fcmTokens: ['legacyTok'] });
  await d.doc('users/dan/private/account').set({ fcmTokens: ['privTok', 'deadTok'] });
  await d.doc('conversations/dan_eve').set({ participants: ['dan', 'eve'] });
  const onMsg = test.wrap(myFunctions.onMessageCreate);
  await onMsg(test.firestore.makeDocumentSnapshot({ senderId: 'eve', senderName: 'Eve', text: 'hi' },
    'conversations/dan_eve/messages/x1'), { params: { conversationId: 'dan_eve', messageId: 'x1' } });
  report('push goes to tokens in the private account doc (and legacy ones during migration)',
    ['privTok', 'deadTok', 'legacyTok'].every((t) => sent.includes(t)));
  report('dead tokens are pruned from the private account doc',
    !(await d.doc('users/dan/private/account').get()).data().fcmTokens.includes('deadTok'));

  // ── Mock admin seeding writes private details privately ───────────────────
  // F-5.1: an admin caller needs an existing, enabled Firebase sign-in.
  await fb.auth().createUser({ uid: 'seeder' }).catch((e) => { if (e.code !== 'auth/uid-already-exists') throw e; });
  await d.doc('users/seeder').set({ role: 'admin', name: 'Seeder' });
  await test.wrap(myFunctions.seedMockAdmins)({ admins: [{ name: 'M', phone: '050' }] }, freshCtx('seeder'));
  const pub = (await d.doc('users/seed_admin_0').get()).data();
  report('seeded admin: public profile has no email/phone', pub.email === undefined && pub.phone === undefined);
  report('seeded admin: email/phone are in the private account doc',
    (await d.doc('users/seed_admin_0/private/account').get()).data().phone === '050');

  // ── PRIV-2: verification document retention ──────────────────────────────
  const ts = (ms) => fb.Timestamp.fromMillis(ms);
  const day = 86_400_000;
  const old = Date.now() - (accounts.VERIFICATION_RETENTION_DAYS + 2) * day;
  await put('id_photos/v1'); await put('selfie_photos/v1');
  await d.doc('verification_requests/v1a').set({ userId: 'v1', status: 'approved', requestedAt: ts(old - day),
    resolvedAt: ts(old), idPhotoPath: 'id_photos/v1', selfiePath: 'selfie_photos/v1', documents: ['id_photos/v1'] });
  await put('id_photos/v2'); await put('selfie_photos/v2');
  await d.doc('verification_requests/v2a').set({ userId: 'v2', status: 'rejected', requestedAt: ts(old - day), resolvedAt: ts(old) });
  await d.doc('verification_requests/v2b').set({ userId: 'v2', status: 'pending', requestedAt: ts(Date.now()) });
  await put('id_photos/v3');
  await d.doc('verification_requests/v3a').set({ userId: 'v3', status: 'approved', requestedAt: ts(Date.now() - 2 * day),
    resolvedAt: ts(Date.now() - day), idPhotoPath: 'id_photos/v3' });
  const purged = (await accounts.purgeVerificationDocuments()).purged;
  const v1 = (await d.doc('verification_requests/v1a').get()).data();
  report('decided > 30 days ago: ID and selfie images deleted', !(await fileExists('id_photos/v1')) && !(await fileExists('selfie_photos/v1')));
  report('…the decision is kept, document references removed',
    v1.status === 'approved' && v1.documentsPurgedAt && v1.idPhotoPath === undefined && v1.documents.length === 0);
  report('a newer pending resubmission\'s images are NOT deleted', await fileExists('id_photos/v2') &&
    (await d.doc('verification_requests/v2a').get()).data().documentsPurgedAt);
  report('decided recently: images kept', await fileExists('id_photos/v3') &&
    !(await d.doc('verification_requests/v3a').get()).data().documentsPurgedAt);
  report('purge count is accurate', purged === 2, `purged ${purged}`);
  report('running the purge again changes nothing', (await accounts.purgeVerificationDocuments()).purged === 0);

  // More already-purged requests than one page must not hide a newer one.
  let pb = d.batch();
  for (let i = 0; i < 320; i++) {
    pb.set(d.doc(`verification_requests/bulk${i}`), { userId: `bulk${i}`, status: 'approved',
      requestedAt: ts(old - 3 * day), resolvedAt: ts(old - 2 * day - i), documentsPurgedAt: ts(old) });
    if (i % 200 === 199) { await pb.commit(); pb = d.batch(); }
  }
  await pb.commit();
  await put('id_photos/late1');
  await d.doc('verification_requests/late1').set({ userId: 'late1', status: 'approved', requestedAt: ts(old - day),
    resolvedAt: ts(old), idPhotoPath: 'id_photos/late1' });
  const paged = await accounts.purgeVerificationDocuments();
  report('purge pages past more than 300 already-purged requests', paged.purged === 1 && !(await fileExists('id_photos/late1')),
    JSON.stringify(paged));

  // A Storage failure leaves the request unpurged; the next run finishes it.
  await put('id_photos/fl1');
  await d.doc('verification_requests/fl1').set({ userId: 'fl1', status: 'rejected', requestedAt: ts(old - day),
    resolvedAt: ts(old), idPhotoPath: 'id_photos/fl1' });
  const FileProto = Object.getPrototypeOf(bucket().file('x'));
  const realDelete = FileProto.delete;
  FileProto.delete = () => Promise.reject(new Error('outage'));
  const failedRun = await accounts.purgeVerificationDocuments();
  FileProto.delete = realDelete;
  report('purge failure is counted and the request is NOT marked purged', failedRun.failed >= 1 &&
    !(await d.doc('verification_requests/fl1').get()).data().documentsPurgedAt && await fileExists('id_photos/fl1'));
  const retried = await accounts.purgeVerificationDocuments();
  report('…the next run completes it', retried.purged === 1 && !(await fileExists('id_photos/fl1')));

  // ── Migration (dry run, apply, idempotent) ────────────────────────────────
  await d.doc('users/m1').set({ name: 'M1', email: 'm1@x.test', phone: '050-9', location: 'Haifa', fcmTokens: ['t1'] });
  await d.doc('users/m2').set({ name: 'M2', phone: '050-8' });
  await d.doc('users/m2/private/account').set({ phone: '050-NEW', fcmTokens: ['t2'] });
  await put('id_photos/m1');
  await d.doc('verification_requests/mr1').set({ userId: 'm1', status: 'pending',
    idPhotoUrl: url('id_photos/m1'), selfieUrl: url('selfie_photos/m1'), documents: [url('id_photos/m1'), url('selfie_photos/m1')] });
  // Cleared in the new place (null) must not be refilled from the stale public copy.
  await d.doc('users/m3').set({ name: 'M3', phone: '050-7', location: 'Old' });
  await d.doc('users/m3/private/account').set({ phone: null });
  // Malformed legacy data.
  await d.doc('users/m4').set({ name: 'M4', fcmTokens: [123, '', 'okTok', null] });
  await d.doc('users/m5').set({ name: 'M5', fcmTokens: 'not-an-array' });
  // Old request with only an ID photo (no selfie file exists).
  await put('id_photos/m6');
  await d.doc('verification_requests/mr6').set({ userId: 'm6', status: 'approved', documents: [url('id_photos/m6')] });
  const dryBefore = JSON.stringify((await d.collection('users').get()).docs.map((x) => x.data()));
  const dry = await migrate.run(['--project', 'demo-petpal', '--bucket', BUCKET]);
  report('dry run performs no writes at all',
    JSON.stringify((await d.collection('users').get()).docs.map((x) => x.data())) === dryBefore &&
    !(await exists('users/m1/private/account')));
  report('dry run reports work to do and changes nothing', dry.usersToMigrate >= 2 && dry.usersMigrated === 0 &&
    (await d.doc('users/m1').get()).data().email === 'm1@x.test' && dry.tokensToRevoke >= 1);
  const applied = await migrate.run(['--project', 'demo-petpal', '--bucket', BUCKET, '--apply']);
  const m1 = (await d.doc('users/m1').get()).data();
  const m1p = (await d.doc('users/m1/private/account').get()).data();
  report('apply: private fields moved out of the public profile', m1.email === undefined && m1.phone === undefined &&
    m1.location === undefined && m1.fcmTokens === undefined && m1.name === 'M1');
  report('apply: private account doc has them', m1p.email === 'm1@x.test' && m1p.phone === '050-9' &&
    m1p.location === 'Haifa' && m1p.fcmTokens.includes('t1'));
  const m2p = (await d.doc('users/m2/private/account').get()).data();
  report('apply: a value already saved in the private doc is never overwritten', m2p.phone === '050-NEW');
  const m3 = (await d.doc('users/m3').get()).data();
  const m3p = (await d.doc('users/m3/private/account').get()).data();
  report('apply: a value cleared in the private doc (null) is not refilled; public copy removed',
    m3p.phone === null && m3p.location === 'Old' && m3.phone === undefined && m3.location === undefined);
  report('apply: malformed push tokens are dropped, valid ones kept, public field removed',
    JSON.stringify((await d.doc('users/m4/private/account').get()).data().fcmTokens) === '["okTok"]' &&
    (await d.doc('users/m4').get()).data().fcmTokens === undefined &&
    (await d.doc('users/m5').get()).data().fcmTokens === undefined);
  const mr6 = (await d.doc('verification_requests/mr6').get()).data();
  report('apply: a missing selfie is not invented (path set only for files that exist)',
    mr6.idPhotoPath === 'id_photos/m6' && mr6.selfiePath === undefined && mr6.documents.length === 1);
  report('apply: no errors', applied.errors === 0, JSON.stringify(applied.errorCodes));
  const mr1 = (await d.doc('verification_requests/mr1').get()).data();
  report('apply: verification URLs replaced by Storage paths', mr1.idPhotoUrl === undefined && mr1.selfieUrl === undefined &&
    mr1.idPhotoPath === 'id_photos/m1' && mr1.documents.every((x) => !String(x).startsWith('http')));
  const [meta] = await bucket().file('id_photos/m1').getMetadata();
  const tokensNow = String((meta.metadata || {}).firebaseStorageDownloadTokens || '');
  report('apply: previously issued download tokens no longer work (old token gone)', !tokensNow.split(',').includes('tok-123'),
    tokensNow);
  const [bytesNow] = await bucket().file('id_photos/m1').download();
  report('apply: the image itself is unchanged', bytesNow.equals(Buffer.from([0xff, 0xd8, 0xff])));
  const again = await migrate.run(['--project', 'demo-petpal', '--bucket', BUCKET, '--apply']);
  report('re-running the migration finds nothing left to do', again.usersToMigrate === 0 && again.requestsToMigrate === 0 &&
    again.tokensToRevoke === 0, JSON.stringify(again));
  report('migration output contains no personal data', !JSON.stringify(applied).match(/@|050|m1|id_photos/));

  // A provider re-uploads while the token revocation is rewriting the file:
  // the new photo must win (generation precondition), counted as an error.
  await d.doc('users/m7').set({ name: 'M7' });
  await put('id_photos/m7');
  const FileP = Object.getPrototypeOf(bucket().file('x'));
  const realDownload = FileP.download;
  FileP.download = async function (...a) {
    const out = await realDownload.apply(this, a);
    if (this.name === 'id_photos/m7') {
      await bucket().file('id_photos/m7').save(Buffer.from([1, 2, 3]),
        { resumable: false, metadata: { contentType: 'image/jpeg', metadata: { firebaseStorageDownloadTokens: 'new-tok' } } });
    }
    return out;
  };
  const racedRun = await migrate.run(['--project', 'demo-petpal', '--bucket', BUCKET, '--apply']);
  FileP.download = realDownload;
  const [m7bytes] = await bucket().file('id_photos/m7').download();
  report('token revocation never overwrites a photo re-uploaded meanwhile (counted as an error, re-run later)',
    m7bytes.equals(Buffer.from([1, 2, 3])) && racedRun.errors >= 1, JSON.stringify(racedRun.errorCodes));
  const finalRun = await migrate.run(['--project', 'demo-petpal', '--bucket', BUCKET, '--apply']);
  const verify = await migrate.run(['--project', 'demo-petpal', '--bucket', BUCKET]);
  report('integrity check: after a final re-run, a dry run finds nothing left (all counts 0)',
    finalRun.errors === 0 && verify.usersToMigrate === 0 && verify.requestsToMigrate === 0 && verify.tokensToRevoke === 0,
    JSON.stringify(verify));

  console.log(`\n${pass} passed, ${fail} failed`);
  if (failures.length) console.log('Failed:', failures.join(', '));
  process.exit(fail > 0 ? 1 : 0);
}

main().catch((e) => { console.error('FATAL', e); process.exit(1); });
