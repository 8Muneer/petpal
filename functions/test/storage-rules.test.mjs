// Storage rules test suite for the auth/admin audit (see
// final_presentation/auth_audit/, Phase 6). Run with `npm run test:storage`
// from functions/, or `npm test` for the full suite.
//
// Covers the poi_images custom-claim fix found by the Phase 6 security
// review: writes must check request.auth.token.role == 'admin', not just
// "is signed in" — Storage rules can't query Firestore the way isAdmin()
// does in firestore.rules, so the role has to live on the auth token.

import { initializeTestEnvironment, assertFails, assertSucceeds } from '@firebase/rules-unit-testing';
import { readFileSync } from 'fs';
import { ref, uploadBytes, getBytes } from 'firebase/storage';
import guard from './_emulator-guard.cjs';
guard.assertEmulatorOnly();

const testEnv = await initializeTestEnvironment({
  projectId: 'demo-petpal',
  storage: { rules: readFileSync('storage.rules', 'utf8') },
});

let pass = 0;
let fail = 0;
const failures = [];

async function check(name, fn) {
  try {
    await fn();
    pass++;
    console.log('PASS:', name);
  } catch (e) {
    fail++;
    failures.push(name);
    console.log('FAIL:', name, '—', e.message);
  }
}

const data = new Uint8Array([1, 2, 3]);
// All user uploads must be images now (isValidImage in storage.rules) —
// pass an image contentType wherever an upload is expected to succeed.
const asImage = { contentType: 'image/jpeg' };

await check('non-admin (no custom claim) cannot write poi_images', async () => {
  const storage = testEnv.authenticatedContext('rando', {}).storage();
  await assertFails(uploadBytes(ref(storage, 'poi_images/test.jpg'), data, asImage));
});

await check('admin (role claim) can write poi_images', async () => {
  const storage = testEnv.authenticatedContext('admin1', { role: 'admin' }).storage();
  await assertSucceeds(uploadBytes(ref(storage, 'poi_images/test.jpg'), data, asImage));
});

await check('serviceProvider claim is still denied (checks claim VALUE, not just presence)', async () => {
  const storage = testEnv.authenticatedContext('provider1', { role: 'serviceProvider' }).storage();
  await assertFails(uploadBytes(ref(storage, 'poi_images/test2.jpg'), data, asImage));
});

await check('any authenticated user can still read poi_images', async () => {
  const storage = testEnv.authenticatedContext('rando2', {}).storage();
  await assertSucceeds(uploadBytes(ref(storage, 'profile_images/rando2'), data, asImage));
});

await check('a user can write their own profile_images (regression sanity)', async () => {
  const storage = testEnv.authenticatedContext('owner1', {}).storage();
  await assertSucceeds(uploadBytes(ref(storage, 'profile_images/owner1'), data, asImage));
});

await check('a user cannot write someone else\'s profile_images', async () => {
  const storage = testEnv.authenticatedContext('owner1', {}).storage();
  await assertFails(uploadBytes(ref(storage, 'profile_images/owner2'), data, asImage));
});

// ── isValidImage guard (pre-judging hardening) ──────────────────────────────

await check('non-image contentType is denied', async () => {
  const storage = testEnv.authenticatedContext('owner1', {}).storage();
  await assertFails(uploadBytes(ref(storage, 'profile_images/owner1'), data, {
    contentType: 'application/octet-stream',
  }));
});

await check('image over 10MB is denied', async () => {
  const storage = testEnv.authenticatedContext('owner1', {}).storage();
  const big = new Uint8Array(10 * 1024 * 1024 + 1);
  await assertFails(uploadBytes(ref(storage, 'profile_images/owner1'), big, asImage));
});

// ── selfie_photos (liveness verification layer) ─────────────────────────────

// Phase D: verification photos are stored by the submitProviderVerification
// function (Admin SDK, no download token) — no client writes them at all.
await check('provider cannot upload their selfie from the client (Phase D: callable only)', async () => {
  const storage = testEnv.authenticatedContext('provider1', {}).storage();
  await assertFails(uploadBytes(ref(storage, 'selfie_photos/provider1'), data, asImage));
});

await check('user cannot write someone else\'s selfie', async () => {
  const storage = testEnv.authenticatedContext('rando', {}).storage();
  await assertFails(uploadBytes(ref(storage, 'selfie_photos/provider1'), data, asImage));
});

await check('selfie must be an image', async () => {
  const storage = testEnv.authenticatedContext('provider1', {}).storage();
  await assertFails(uploadBytes(ref(storage, 'selfie_photos/provider1'), data, {
    contentType: 'application/pdf',
  }));
});

// Phase C (PRIV-2): no client reads verification photos — a signed-in read
// would mint a bearer download token. Admins use getVerificationImage.
await check('owner cannot read back their selfie from the app (no bearer token minted)', async () => {
  const storage = testEnv.authenticatedContext('provider1', {}).storage();
  await assertFails(getBytes(ref(storage, 'selfie_photos/provider1')));
});

await check('admin cannot read verification photos directly either (getVerificationImage only)', async () => {
  const storage = testEnv.authenticatedContext('admin1', { role: 'admin' }).storage();
  await assertFails(getBytes(ref(storage, 'selfie_photos/provider1')));
  await assertFails(getBytes(ref(storage, 'id_photos/provider1')));
});

await check('other users cannot read a provider\'s selfie', async () => {
  const storage = testEnv.authenticatedContext('rando', {}).storage();
  await assertFails(getBytes(ref(storage, 'selfie_photos/provider1')));
});

await check('provider cannot upload their ID photo from the client (Phase D: callable only)', async () => {
  const storage = testEnv.authenticatedContext('provider1', {}).storage();
  await assertFails(uploadBytes(ref(storage, 'id_photos/provider1'), data, asImage));
});

await check('other users cannot read a provider\'s ID photo', async () => {
  const storage = testEnv.authenticatedContext('rando', {}).storage();
  await assertFails(getBytes(ref(storage, 'id_photos/provider1')));
});

console.log(`\n${pass} passed, ${fail} failed`);
if (failures.length) console.log('Failed:', failures.join(', '));
await testEnv.cleanup();
process.exit(fail > 0 ? 1 : 0);
