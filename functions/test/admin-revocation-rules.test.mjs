// Proposal (F-5.1 review): admin-session revocation in Firestore and Storage rules.
// An ID token stays valid for up to an hour after the admin's sign-in is deleted
// or disabled; admin_revocations/{uid}.revokedAtSeconds ends its admin powers.
// Synthetic users only. Run with `npm run test:revocation-rules` from functions/.
import { initializeTestEnvironment, assertFails, assertSucceeds } from '@firebase/rules-unit-testing';
import { readFileSync } from 'fs';
import { setDoc, doc, getDoc, getDocs, collection, collectionGroup, deleteDoc } from 'firebase/firestore';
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
  for (const [uid, role] of [['adm', 'admin'], ['admRevoked', 'admin'], ['admBack', 'admin'], ['admGone', 'admin'], ['demoted', 'petOwner'], ['user1', 'petOwner']]) {
    await setDoc(doc(d, 'users', uid), { role, name: uid });
    await setDoc(doc(d, `users/${uid}/private/account`), { email: `${uid}@example.test` });
  }
  await setDoc(doc(d, 'admin_audit', 'a1'), { action: 'x' });
  // Revoked 10 minutes ago (sign-in disabled); admBack was revoked, re-enabled and signed in again.
  await setDoc(doc(d, 'admin_revocations', 'admRevoked'), { revokedAtSeconds: NOW - 600, state: 'disabled' });
  await setDoc(doc(d, 'admin_revocations', 'admBack'), { revokedAtSeconds: NOW - 600, state: 'active' });
  await setDoc(doc(d, 'admin_revocations', 'user1'), { revokedAtSeconds: NOW - 600, state: 'revoked' });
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
await check('no claim: refused as before', async () => {
  await assertFails(uploadBytes(ref(store('adm', OLD), 'poi_images/p6.jpg'), jpeg, asImage));
});

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) console.log('Failures:\n - ' + failures.join('\n - '));
await testEnv.cleanup();
process.exit(fail ? 1 : 0);
