// Proposal (F-5.1 review): admin-session revocation in Firestore and Storage rules.
// An ID token stays valid for up to an hour after the admin's sign-in is deleted
// or disabled; admin_revocations/{uid}.revokedAtSeconds ends its admin powers.
// Synthetic users only. Run with `npm run test:revocation-rules` from functions/.
import { initializeTestEnvironment, assertFails, assertSucceeds } from '@firebase/rules-unit-testing';
import { readFileSync } from 'fs';
import { setDoc, doc, getDoc, getDocs, collection, collectionGroup, deleteDoc, updateDoc, writeBatch, Timestamp } from 'firebase/firestore';
import { ref, uploadBytes } from 'firebase/storage';
import guard from './_emulator-guard.cjs';
guard.assertEmulatorOnly();

const testEnv = await initializeTestEnvironment({
  projectId: 'demo-petpal',
  firestore: { rules: readFileSync('firestore.rules', 'utf8') },
  storage: { rules: readFileSync('storage.crossservice.rules', 'utf8') },
});

let pass = 0; let fail = 0; const failures = [];
async function check(name, fn) {
  try { await fn(); pass++; console.log('PASS:', name); } catch (e) { fail++; failures.push(name); console.log('FAIL:', name, '—', e.message); }
}
const NOW = Math.floor(Date.now() / 1000);
const OLD = NOW - 1800; // signed in 30 min ago: token still valid
const db = (uid, authTime, claims = {}) => testEnv.authenticatedContext(uid, { email_verified: true, auth_time: authTime, ...claims }).firestore();
const store = (uid, authTime, claims = {}) => testEnv.authenticatedContext(uid, { auth_time: authTime, ...claims }).storage();
const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
const asImage = { contentType: 'image/jpeg' };

await testEnv.withSecurityRulesDisabled(async (context) => {
  const d = context.firestore();
  for (const [uid, role] of [['adm', 'admin'], ['admRevoked', 'admin'], ['admBack', 'admin'], ['admGone', 'admin'], ['demoted', 'petOwner'], ['user1', 'petOwner'],
    ['admNoField', 'admin'], ['admBadType', 'admin'], ['admRaced', 'admin']]) {
    await setDoc(doc(d, 'users', uid), { role, name: uid });
    await setDoc(doc(d, `users/${uid}/private/account`), { email: `${uid}@example.test` });
  }
  await setDoc(doc(d, 'admin_audit', 'a1'), { action: 'x' });
  // Revoked 10 minutes ago (sign-in disabled); admBack was revoked, re-enabled and signed in again.
  await setDoc(doc(d, 'admin_revocations', 'admRevoked'), { revokedAtSeconds: NOW - 600, state: 'disabled' });
  await setDoc(doc(d, 'admin_revocations', 'admBack'), { revokedAtSeconds: NOW - 600, state: 'active' });
  await setDoc(doc(d, 'admin_revocations', 'user1'), { revokedAtSeconds: NOW - 600, state: 'revoked' });
  // F-5.2: suspended admin (legacy data: setUserRestriction refuses admins), malformed markers.
  await setDoc(doc(d, 'users', 'admSusp'), { role: 'admin', name: 'admSusp', isActive: false, suspendedUntil: Timestamp.fromMillis(Date.now() + 86_400_000) });
  await setDoc(doc(d, 'users', 'admBanned'), { role: 'admin', name: 'admBanned', isActive: false, suspendedUntil: null });
  await setDoc(doc(d, 'admin_revocations', 'admNoField'), { state: 'disabled' });
  await setDoc(doc(d, 'admin_revocations', 'admBadType'), { revokedAtSeconds: 'yesterday', state: 'disabled' });
  // A marker written AFTER the admin's newest sign-in (e.g. the sweep saw 'disabled' just before a re-enable).
  await setDoc(doc(d, 'admin_revocations', 'admRaced'), { revokedAtSeconds: NOW - 30, state: 'disabled' });
});

// ── Firestore ────────────────────────────────────────────────────────────────
await check('admin without a revocation keeps admin powers (private doc, user list, audit, private directory)', async () => {
  await assertSucceeds(getDoc(doc(db('adm', OLD), 'users/user1/private/account')));
  await assertSucceeds(getDocs(collection(db('adm', OLD), 'users')));
  await assertSucceeds(getDoc(doc(db('adm', OLD), 'admin_audit/a1')));
  await assertSucceeds(getDocs(collectionGroup(db('adm', OLD), 'private')));
});
await check('existing tokens without auth_time handling are unaffected when no revocation exists', async () => {
  await assertSucceeds(getDoc(doc(testEnv.authenticatedContext('adm', { email_verified: true }).firestore(), 'users/user1/private/account')));
});
await check('revoked admin: token from an earlier sign-in loses every admin power', async () => {
  const c = db('admRevoked', OLD);
  await assertFails(getDoc(doc(c, 'users/user1/private/account')));
  await assertFails(getDocs(collection(c, 'users')));
  await assertFails(getDoc(doc(c, 'admin_audit/a1')));
  await assertFails(getDocs(collectionGroup(c, 'private')));
});
await check('revoked admin keeps ordinary user rights (own private doc, own profile)', async () => {
  const c = db('admRevoked', OLD);
  await assertSucceeds(getDoc(doc(c, 'users/admRevoked/private/account')));
  await assertSucceeds(getDoc(doc(c, 'users/admRevoked')));
});
await check('token from the very second of the revocation is also refused (strictly after)', async () => {
  await assertFails(getDoc(doc(db('admRevoked', NOW - 600), 'users/user1/private/account')));
});
await check('re-enabled admin who signed in again after the revocation has admin powers back', async () => {
  await assertSucceeds(getDoc(doc(db('admBack', NOW - 60), 'users/user1/private/account')));
  await assertFails(getDoc(doc(db('admBack', OLD), 'users/user1/private/account')));
});
await check('a revocation for a non-admin changes nothing for them', async () => {
  await assertSucceeds(getDoc(doc(db('user1', OLD), 'users/user1/private/account')));
  await assertFails(getDoc(doc(db('user1', OLD), 'users/adm/private/account')));
});
await check('no client can read, create, change or delete revocation markers (not even an admin)', async () => {
  await assertFails(getDoc(doc(db('adm', OLD), 'admin_revocations/admRevoked')));
  await assertFails(getDoc(doc(db('admRevoked', OLD), 'admin_revocations/admRevoked')));
  await assertFails(setDoc(doc(db('adm', OLD), 'admin_revocations/x'), { revokedAtSeconds: 0 }));
  await assertFails(deleteDoc(doc(db('admRevoked', OLD), 'admin_revocations/admRevoked')));
  await assertFails(getDocs(collection(db('adm', OLD), 'admin_revocations')));
});

// ── F-5.2: every way an admin can lose access ───────────────────────────────
const adminPowers = async (c) => {
  await assertFails(getDoc(doc(c, 'users/user1/private/account')));
  await assertFails(getDocs(collection(c, 'users')));
  await assertFails(getDoc(doc(c, 'admin_audit/a1')));
  await assertFails(getDocs(collectionGroup(c, 'private')));
};
await check('F-5.2 suspended admin (legacy data) has no admin powers with a still-valid token', async () => adminPowers(db('admSusp', OLD)));
await check('F-5.2 banned admin (legacy data) has no admin powers', async () => adminPowers(db('admBanned', OLD)));
await check('F-5.2 demoted admin: admin powers end at once (profile role)', async () => adminPowers(db('demoted', OLD)));
await check('F-5.2 deleted admin (profile gone) has no admin powers', async () => adminPowers(db('admGone2', OLD)));
await check('F-5.2 malformed marker (field missing) fails closed for admin powers', async () => adminPowers(db('admNoField', OLD)));
await check('F-5.2 malformed marker (wrong type) fails closed for admin powers', async () => adminPowers(db('admBadType', OLD)));
await check('F-5.2 malformed marker keeps the user\'s own rights', async () => {
  await assertSucceeds(getDoc(doc(db('admNoField', OLD), 'users/admNoField/private/account')));
});
await check('F-5.2 marker present but token without auth_time: fails closed', async () => {
  await assertFails(getDoc(doc(testEnv.authenticatedContext('admRevoked', { email_verified: true }).firestore(), 'users/user1/private/account')));
});
await check('F-5.2 marker newer than the latest sign-in (sweep/re-enable race): refused until a new sign-in, then restored', async () => {
  await assertFails(getDoc(doc(db('admRaced', NOW - 60), 'users/user1/private/account')));
  await assertSucceeds(getDoc(doc(db('admRaced', NOW), 'users/user1/private/account')));
});
await check('F-5.2 nobody can write markers: unauthenticated, ordinary user, revoked admin, active admin', async () => {
  const anon = testEnv.unauthenticatedContext().firestore();
  await assertFails(getDoc(doc(anon, 'admin_revocations/admRevoked')));
  await assertFails(setDoc(doc(anon, 'admin_revocations/x'), { revokedAtSeconds: 0 }));
  await assertFails(setDoc(doc(db('user1', OLD), 'admin_revocations/user1'), { revokedAtSeconds: 0 }));
  await assertFails(updateDoc(doc(db('admRevoked', OLD), 'admin_revocations/admRevoked'), { revokedAtSeconds: 0 }));
  await assertFails(deleteDoc(doc(db('adm', OLD), 'admin_revocations/admRevoked')));
  await assertFails(setDoc(doc(db('adm', OLD), 'admin_revocations/adm'), { revokedAtSeconds: 0, state: 'active' }));
});
await check('F-5.2 multi-document admin write (demo seeding batch) still fits the rules limits for an active admin; refused when revoked', async () => {
  const a = db('adm', OLD); const ok = writeBatch(a);
  ok.set(doc(a, 'users/mockA'), { role: 'petOwner', isMock: true, name: 'Mock A', isVerified: true });
  ok.set(doc(a, 'users/mockA/private/account'), { email: 'mock-a@example.test' });
  await assertSucceeds(ok.commit());
  const c = db('admRevoked', OLD); const bad = writeBatch(c);
  bad.set(doc(c, 'users/mockB'), { role: 'petOwner', isMock: true, name: 'Mock B', isVerified: true });
  bad.set(doc(c, 'users/mockB/private/account'), { email: 'mock-b@example.test' });
  await assertFails(bad.commit());
});

// ── Storage (poi_images: role claim + profile + revocation) ──────────────────
await check('admin with the role claim and an admin profile can upload POI images', async () => {
  await assertSucceeds(uploadBytes(ref(store('adm', OLD, { role: 'admin' }), 'poi_images/p1.jpg'), jpeg, asImage));
});
await check('revoked admin: still-valid role claim is refused', async () => {
  await assertFails(uploadBytes(ref(store('admRevoked', OLD, { role: 'admin' }), 'poi_images/p2.jpg'), jpeg, asImage));
});
await check('deleted admin (profile gone, claim still on the token) is refused', async () => {
  await assertFails(uploadBytes(ref(store('ghostAdmin', OLD, { role: 'admin' }), 'poi_images/p3.jpg'), jpeg, asImage));
});
await check('demoted admin whose token still carries the role claim is refused', async () => {
  await assertFails(uploadBytes(ref(store('demoted', OLD, { role: 'admin' }), 'poi_images/p4.jpg'), jpeg, asImage));
});
await check('re-enabled admin who signed in again can upload', async () => {
  await assertSucceeds(uploadBytes(ref(store('admBack', NOW - 60, { role: 'admin' }), 'poi_images/p5.jpg'), jpeg, asImage));
});
await check('F-5.2 suspended admin with the role claim is refused', async () => {
  await assertFails(uploadBytes(ref(store('admSusp', OLD, { role: 'admin' }), 'poi_images/p7.jpg'), jpeg, asImage));
});
await check('F-5.2 malformed marker: upload refused (fails closed)', async () => {
  await assertFails(uploadBytes(ref(store('admNoField', OLD, { role: 'admin' }), 'poi_images/p8.jpg'), jpeg, asImage));
});
await check('F-5.2 ordinary user uploads elsewhere are unaffected by markers', async () => {
  await assertSucceeds(uploadBytes(ref(store('user1', OLD), 'profile_images/user1'), jpeg, asImage));
});
await check('no claim: refused as before', async () => {
  await assertFails(uploadBytes(ref(store('adm', OLD), 'poi_images/p6.jpg'), jpeg, asImage));
});

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) console.log('Failures:\n - ' + failures.join('\n - '));
await testEnv.cleanup();
process.exit(fail ? 1 : 0);
