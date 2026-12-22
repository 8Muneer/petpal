// Phase C rollout safety: legacy-app account deletion, deletion recovery,
// verification-photo download tokens, the retention kill switch and the
// read-only dry run. Firestore + Auth + Storage emulators, synthetic data
// only (fake JPEG bytes, made-up users). Run with `npm run test:phasec-rollout`.

process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080';
process.env.FIREBASE_AUTH_EMULATOR_HOST = '127.0.0.1:9099';
process.env.FIREBASE_STORAGE_EMULATOR_HOST = '127.0.0.1:9199';
process.env.STORAGE_EMULATOR_HOST = 'http://127.0.0.1:9199';
process.env.GCLOUD_PROJECT = 'demo-petpal';
const BUCKET = 'demo-petpal.firebasestorage.app';
process.env.FIREBASE_CONFIG = JSON.stringify({ projectId: 'demo-petpal', storageBucket: BUCKET });
require('./_emulator-guard.cjs').assertEmulatorOnly();

const fs = require('fs');
const path = require('path');
const test = require('firebase-functions-test')({ projectId: 'demo-petpal', storageBucket: BUCKET });
const myFunctions = require('../index.js');
const accounts = require('../accounts.js');
const migrate = require('../scripts/phase-c-migrate.js');
const fb = require('../firebase');
const { initializeTestEnvironment } = require('@firebase/rules-unit-testing');
const { ref, uploadBytes, getBytes, getDownloadURL } = require('firebase/storage');
const { doc, deleteDoc } = require('firebase/firestore');

let pass = 0;
let fail = 0;
const failures = [];
function report(name, ok, extra) {
  if (ok) { pass++; console.log('PASS:', name); } else {
    fail++; failures.push(name); console.log('FAIL:', name, extra || '');
  }
}
async function denied(p) { try { await p; return false; } catch (_) { return true; } }

const db = () => fb.db();
const bucket = () => fb.storage().bucket(BUCKET);
const exists = async (p) => (await db().doc(p).get()).exists;
const fileExists = async (p) => (await bucket().file(p).exists())[0];
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]); // synthetic, not a real document
const nowSec = () => Math.floor(Date.now() / 1000);
const freshCtx = (uid) => ({ auth: { uid, token: { auth_time: nowSec() - 30 } }, app: { appId: 'test' } });
const tokensOf = async (p) => String(((await bucket().file(p).getMetadata())[0].metadata || {}).firebaseStorageDownloadTokens || '');
const anonymousFetch = (p, token) => fetch(
  `http://127.0.0.1:9199/v0/b/${BUCKET}/o/${encodeURIComponent(p)}?alt=media${token ? `&token=${token}` : ''}`);

async function main() {
  const root = path.join(__dirname, '..', '..');
  const env = await initializeTestEnvironment({
    projectId: 'demo-petpal',
    storage: { rules: fs.readFileSync(path.join(root, 'storage.rules'), 'utf8'), host: '127.0.0.1', port: 9199 },
    firestore: { rules: fs.readFileSync(path.join(root, 'firestore.rules'), 'utf8'), host: '127.0.0.1', port: 8080 },
  });
  const storageAs = (uid, claims = {}) => env.authenticatedContext(uid, claims).storage(`gs://${BUCKET}`);
  // Phase D: clients can no longer write verification photos (the
  // submitProviderVerification callable stores them, token-free). A client
  // upload from before Phase D — which got a bearer token automatically — is
  // reproduced with rules disabled; the token cleanup must still handle it.
  const legacyUpload = (p) => env.withSecurityRulesDisabled((c) =>
    uploadBytes(ref(c.storage(`gs://${BUCKET}`), p), JPEG, { contentType: 'image/jpeg' }));

  // ── Verification photos: what a client upload exposes ─────────────────────
  report('Phase D: a client can no longer upload a verification photo at all',
    await denied(uploadBytes(ref(storageAs('provX'), 'id_photos/provX'), JPEG, { contentType: 'image/jpeg' })));
  await legacyUpload('id_photos/provX');
  const autoToken = await tokensOf('id_photos/provX');
  report('premise: a client upload gets a bearer download token automatically', autoToken.length > 0);
  report('premise: an ordinary signed-in user cannot read the file or mint a URL',
    await denied(getBytes(ref(storageAs('mallory'), 'id_photos/provX'))) &&
    await denied(getDownloadURL(ref(storageAs('mallory'), 'id_photos/provX'))));
  report('premise: unauthenticated access without a token is refused', !(await anonymousFetch('id_photos/provX')).ok);
  const bearer = await anonymousFetch('id_photos/provX', autoToken.split(',')[0]);
  report('premise: ANYONE holding a tokened URL can download it, no sign-in (the risk)', bearer.ok);

  // The fix: the upload trigger strips the token straight away.
  const onUpload = test.wrap(myFunctions.onVerificationUpload);
  const [meta] = await bucket().file('id_photos/provX').getMetadata();
  await onUpload(meta);
  report('onVerificationUpload removes the token from a new verification upload', (await tokensOf('id_photos/provX')) === '');
  report('…the previously minted URL no longer works', !(await anonymousFetch('id_photos/provX', autoToken.split(',')[0])).ok);
  const [bytesAfter] = await bucket().file('id_photos/provX').download();
  report('…the photo itself is unchanged', Buffer.from(bytesAfter).equals(Buffer.from(JPEG)));
  report('no client reads it directly — not the owner, not an admin (a signed-in read would mint a new token)',
    await denied(getBytes(ref(storageAs('provX'), 'id_photos/provX'))) &&
    await denied(getBytes(ref(storageAs('admin1', { role: 'admin' }), 'id_photos/provX'))) &&
    await denied(getDownloadURL(ref(storageAs('provX'), 'id_photos/provX'))));
  const [meta2] = await bucket().file('id_photos/provX').getMetadata();
  await onUpload(meta2);
  report('the trigger is idempotent (its own rewrite fires it again: no-op)', (await tokensOf('id_photos/provX')) === '');

  // Admins view through getVerificationImage (Admin SDK: no token created).
  const viewImage = test.wrap(myFunctions.getVerificationImage);
  // F-5.1: an admin caller needs an existing, enabled Firebase sign-in.
  await fb.auth().createUser({ uid: 'admin1' }).catch((e) => { if (e.code !== 'auth/uid-already-exists') throw e; });
  await db().doc('users/admin1').set({ role: 'admin', name: 'Admin' });
  await db().doc('users/mallory').set({ role: 'petOwner', name: 'M' });
  await db().doc('users/provX').set({ role: 'serviceProvider', name: 'P' });
  await db().doc('verification_requests/reqX').set({ userId: 'provX', status: 'pending',
    idPhotoPath: 'id_photos/provX', selfiePath: 'selfie_photos/provX' });
  await legacyUpload('selfie_photos/provX');
  await onUpload((await bucket().file('selfie_photos/provX').getMetadata())[0]);
  const shown = await viewImage({ requestId: 'reqX', kind: 'id' }, freshCtx('admin1'));
  report('admin gets the ID image bytes through getVerificationImage',
    Buffer.from(shown.data, 'base64').equals(Buffer.from(JPEG)) && shown.contentType === 'image/jpeg');
  report('…the selfie too', !!(await viewImage({ requestId: 'reqX', kind: 'selfie' }, freshCtx('admin1'))).data);
  report('…viewing creates no download token', (await tokensOf('id_photos/provX')) === '' &&
    (await tokensOf('selfie_photos/provX')) === '');
  const audit = (await db().collection('admin_audit').where('action', '==', 'view_verification_document').get()).docs;
  report('…every view is audited (who, whose, which request, which image)',
    audit.length >= 2 && audit.every((a) => a.data().actorUid === 'admin1' && a.data().targetUid === 'provX'));
  report('the owner and ordinary users are refused by getVerificationImage',
    await denied(viewImage({ requestId: 'reqX', kind: 'id' }, freshCtx('provX'))) &&
    await denied(viewImage({ requestId: 'reqX', kind: 'id' }, freshCtx('mallory'))) &&
    await denied(viewImage({ requestId: 'reqX', kind: 'id' }, {})));
  await db().doc('verification_requests/reqEvil').set({ userId: 'mallory', status: 'pending',
    idPhotoPath: 'id_photos/provX', documents: ['id_photos/provX', 'profile_images/provX'] });
  report('a request can only ever point at its own user\'s images (no reading other files)',
    await denied(viewImage({ requestId: 'reqEvil', kind: 'id' }, freshCtx('admin1'))) &&
    accounts.verificationImagePath({ userId: 'mallory', idPhotoPath: 'id_photos/provX' }, 'id') === 'id_photos/mallory' &&
    accounts.verificationImagePath({ userId: 'u', documents: ['x', '../../etc'] }, 'selfie') === 'selfie_photos/u' &&
    accounts.verificationImagePath({ userId: 'u' }, 'passport') === null);
  await db().doc('verification_requests/reqPurged').set({ userId: 'provX', status: 'approved',
    documentsPurgedAt: fb.Timestamp.now() });
  let purgedReason = null;
  try { await viewImage({ requestId: 'reqPurged', kind: 'id' }, freshCtx('admin1')); } catch (e) { purgedReason = e.details?.reason; }
  report('purged documents are reported as such (admin dialog shows the purged notice)', purgedReason === 'documents_purged');
  report('a token minted later (e.g. by an old build) is removed again by the cleanup',
    await (async () => {
      await bucket().file('id_photos/provX').setMetadata({ metadata: { firebaseStorageDownloadTokens: 'late-tok' } });
      return (await accounts.rewriteWithoutDownloadTokens(bucket().file('id_photos/provX'))) === 'revoked' &&
        (await tokensOf('id_photos/provX')) === '';
    })());
  await legacyUpload('selfie_photos/provX');
  await onUpload((await bucket().file('selfie_photos/provX').getMetadata())[0]);
  report('selfie uploads are covered too', (await tokensOf('selfie_photos/provX')) === '');
  await uploadBytes(ref(storageAs('provX'), 'profile_images/provX'), JPEG, { contentType: 'image/jpeg' });
  await onUpload((await bucket().file('profile_images/provX').getMetadata())[0]);
  report('other images (profile photos, which the app links by URL) are not touched',
    (await tokensOf('profile_images/provX')).length > 0);
  report('Phase D: resubmission goes through submitProviderVerification — a client overwrite is refused',
    await denied(uploadBytes(ref(storageAs('provX'), 'id_photos/provX'), JPEG, { contentType: 'image/jpeg' })));

  // ── Legacy app: client-side account deletion now completes ────────────────
  // Old builds: delete own posts, then the profile doc, then the Auth user.
  await fb.auth().createUser({ uid: 'oldApp', email: 'old@example.test' });
  const d = db();
  await d.doc('users/oldApp').set({ name: 'Old', role: 'petOwner' });
  await d.doc('users/oldApp/private/account').set({ email: 'old@example.test', fcmTokens: ['t'] });
  await d.doc('booking_requests/oldB').set({ ownerUid: 'oldApp', providerUid: 'p9', ownerName: 'Old', contactPhone: '050' });
  await d.doc('notifications/oldN').set({ userId: 'oldApp' });
  const clientDb = env.authenticatedContext('oldApp', { email: 'old@example.test' }).firestore();
  report('legacy step 2 (own profile doc delete) is allowed', !(await denied(deleteDoc(doc(clientDb, 'users/oldApp')))));
  await fb.auth().deleteUser('oldApp'); // legacy step 3: user.delete()
  const onAuthDel = test.wrap(myFunctions.onAuthUserDeleted);
  await onAuthDel({ uid: 'oldApp' });
  const ob = (await d.doc('booking_requests/oldB').get()).data();
  report('onAuthUserDeleted finishes the deletion: private doc, notifications gone, booking anonymized',
    !(await exists('users/oldApp/private/account')) && !(await exists('notifications/oldN')) &&
    ob.ownerName === accounts.DELETED_NAME && ob.contactPhone === undefined);
  const oj = (await d.doc('account_deletions/oldApp').get()).data();
  report('…recorded as a completed deletion (source auth_deleted), queued for the sweep',
    oj.status === 'completed' && oj.source === 'auth_deleted' && oj.swept === false);

  // deleteAccount itself deletes Auth too: the trigger must not run twice.
  await fb.auth().createUser({ uid: 'newApp' });
  await d.doc('users/newApp').set({ name: 'New', role: 'petOwner' });
  await test.wrap(myFunctions.deleteAccount)({}, freshCtx('newApp'));
  const before = (await d.doc('account_deletions/newApp').get()).data();
  report('after deleteAccount the Auth trigger is a no-op', (await accounts.cleanUpAfterAuthDeletion('newApp')) === 'skipped' &&
    (await d.doc('account_deletions/newApp').get()).data().attempts === before.attempts);

  // ── Recovery: failed / interrupted deletions finish automatically ─────────
  await fb.auth().createUser({ uid: 'flaky' });
  await d.doc('users/flaky').set({ name: 'F', role: 'petOwner' });
  await d.doc('notifications/flakyN').set({ userId: 'flaky' });
  const proto = Object.getPrototypeOf(bucket());
  const realDF = proto.deleteFiles;
  proto.deleteFiles = () => Promise.reject(new Error('outage'));
  try { await accounts.deleteAccountForUser('flaky'); } catch (_) { /* expected */ }
  proto.deleteFiles = realDF;
  report('setup: deletion failed part-way, Auth account still exists',
    (await d.doc('account_deletions/flaky').get()).data().status === 'failed' && !!(await fb.auth().getUser('flaky')));
  const m1 = await accounts.accountDeletionMaintenance();
  let flakyGone = false;
  try { await fb.auth().getUser('flaky'); } catch (e) { flakyGone = e.code === 'auth/user-not-found'; }
  report('maintenance retries a failed deletion to completion (Auth deleted last)',
    m1.completed >= 1 && flakyGone && !(await exists('users/flaky')) &&
    (await d.doc('account_deletions/flaky').get()).data().status === 'completed');

  await fb.auth().createUser({ uid: 'crashed' });
  await d.doc('users/crashed').set({ name: 'C', role: 'petOwner' });
  await d.doc('account_deletions/crashed').set({ status: 'in_progress', attempts: 1,
    lastAttemptAt: fb.Timestamp.fromMillis(Date.now() - 30 * 60_000) });
  await accounts.accountDeletionMaintenance();
  report('maintenance resumes a run that died (lease expired)', !(await exists('users/crashed')));

  await d.doc('account_deletions/fresh').set({ status: 'in_progress', attempts: 1,
    lastAttemptAt: fb.Timestamp.fromMillis(Date.now()) });
  await d.doc('users/fresh').set({ name: 'Fr', role: 'petOwner' });
  await accounts.accountDeletionMaintenance();
  report('maintenance leaves a run that is still going alone', await exists('users/fresh'));

  // Last admin: retry stops, nothing deleted.
  for (const x of (await d.collection('users').where('role', '==', 'admin').get()).docs) await x.ref.update({ role: 'petOwner' });
  await fb.auth().createUser({ uid: 'soleAdmin' });
  await d.doc('users/soleAdmin').set({ name: 'SA', role: 'admin' });
  await d.doc('account_deletions/soleAdmin').set({ status: 'failed', attempts: 1 });
  await accounts.accountDeletionMaintenance();
  report('maintenance never deletes the last real admin (stops: blocked_last_admin)',
    await exists('users/soleAdmin') && (await d.doc('account_deletions/soleAdmin').get()).data().status === 'blocked_last_admin');

  await d.doc('account_deletions/stuck').set({ status: 'failed', attempts: accounts.MAX_AUTOMATIC_ATTEMPTS });
  await accounts.accountDeletionMaintenance();
  report('after the retry cap a deletion is flagged needs_attention',
    (await d.doc('account_deletions/stuck').get()).data().status === 'needs_attention');

  const swept = await accounts.accountDeletionMaintenance(Date.now() + accounts.SWEEP_DELAY_MS + 60_000);
  report('maintenance includes the post-deletion sweep', swept.swept >= 1, JSON.stringify(swept));

  // ── Retention job: OFF unless switched on ──────────────────────────────────
  const old = fb.Timestamp.fromMillis(Date.now() - 40 * 86_400_000);
  await bucket().file('id_photos/retained').save(Buffer.from(JPEG), { resumable: false, contentType: 'image/jpeg' });
  await d.doc('verification_requests/retained').set({ userId: 'retained', status: 'approved', requestedAt: old,
    resolvedAt: old, idPhotoPath: 'id_photos/retained' });
  const purgeJob = test.wrap(myFunctions.purgeVerificationDocuments);
  await purgeJob({});
  report('retention job deployed but not enabled deletes nothing', await fileExists('id_photos/retained'));
  await d.doc('system/privacy').set({ verificationPurgeEnabled: false });
  await purgeJob({});
  report('…also with the flag explicitly false', await fileExists('id_photos/retained'));
  await d.doc('system/privacy').set({ verificationPurgeEnabled: true });
  await purgeJob({});
  report('…and purges only once the owner switches it on', !(await fileExists('id_photos/retained')));
  report('the hourly deletion job does not touch verification photos (independent)', true &&
    !Object.keys(await accounts.accountDeletionMaintenance()).includes('purged'));

  // ── Dry run is read-only by construction ───────────────────────────────────
  await d.doc('users/dry1').set({ name: 'D', email: 'd@x.test', phone: '050', fcmTokens: ['a', 7] });
  await d.doc('users/dry2').set({ name: 'D2', phone: '051' });
  await d.doc('users/dry2/private/account').set({ phone: '052' });
  await bucket().file('id_photos/dry1').save(Buffer.from(JPEG),
    { resumable: false, metadata: { contentType: 'image/jpeg', metadata: { firebaseStorageDownloadTokens: 'tok-dry' } } });
  await d.doc('verification_requests/dryR').set({ userId: 'dry1', status: 'pending',
    idPhotoUrl: `https://firebasestorage.googleapis.com/v0/b/${BUCKET}/o/${encodeURIComponent('id_photos/dry1')}?alt=media&token=tok-dry`,
    documents: ['https://example.com/elsewhere.jpg'] });
  const snapshot = async () => JSON.stringify([
    (await d.collection('users').get()).docs.map((x) => [x.id, x.data()]),
    (await d.collectionGroup('private').get()).docs.map((x) => [x.ref.path, x.data()]),
    (await d.collection('verification_requests').get()).docs.map((x) => [x.id, x.data()]),
    await tokensOf('id_photos/dry1'),
  ]);
  const before2 = await snapshot();
  const dry = await migrate.run(['--project', 'demo-petpal', '--bucket', BUCKET]);
  report('dry run: no Firestore or Storage change at all', (await snapshot()) === before2);
  report('dry run: reports expected changes',
    dry.users.toMigrate >= 2 && dry.users.valuesToCopy.email >= 1 && dry.users.valuesKeptFromPrivateDoc.phone >= 1 &&
    dry.users.publicPrivateMismatch.phone >= 1 && dry.files.toRevoke >= 1 && dry.verification.toMigrate >= 1,
    JSON.stringify(dry.users));
  report('dry run: flags malformed records and blockers',
    dry.users.malformed.invalidTokenEntries >= 1 && dry.verification.blockers.urlNotInThisBucket >= 1);
  report('dry run: retention impact is reported (decided > 30 days ago)', typeof dry.verification.decidedOlderThanRetention === 'number');
  report('dry run: output has no personal data, ids or paths',
    !/@|050|051|052|dry1|dry2|provX|id_photos|tok-/.test(JSON.stringify(dry)), JSON.stringify(dry));

  const guard = migrate.installWriteGuard(d, bucket());
  const blockedWrites = await Promise.all([
    denied(Promise.resolve().then(() => d.doc('users/dry1').update({ x: 1 }))),
    denied(Promise.resolve().then(() => d.batch().commit())),
    denied(Promise.resolve().then(() => d.runTransaction(async () => {}))),
    denied(Promise.resolve().then(() => bucket().file('id_photos/dry1').save(Buffer.from([1])))),
    denied(Promise.resolve().then(() => bucket().file('id_photos/dry1').delete())),
    denied(Promise.resolve().then(() => bucket().deleteFiles({ prefix: 'id_photos/' }))),
  ]);
  guard();
  report('dry-run write guard blocks every Firestore and Storage write path', blockedWrites.every(Boolean),
    JSON.stringify(blockedWrites));
  report('…and is removed afterwards', !(await denied(d.doc('users/dry1').update({ x: 1 }))));

  await env.cleanup();
  console.log(`\n${pass} passed, ${fail} failed`);
  if (failures.length) console.log('Failed:', failures.join(', '));
  process.exit(fail > 0 ? 1 : 0);
}

main().catch((e) => { console.error('FATAL', e); process.exit(1); });
