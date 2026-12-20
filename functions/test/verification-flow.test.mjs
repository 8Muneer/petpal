// End-to-end provider verification flow against the real firestore.rules +
// storage.rules: signup -> ID + live selfie -> pending request -> admin
// approve / reject. Run with `npm run test:flow` from functions/, or `npm test`.
//
// Phase D: the photos and the request are written by the
// submitProviderVerification callable and decisions by
// reviewVerificationRequest (both Admin SDK). Here those server writes are
// reproduced with rules disabled, and every client path that used to do them
// is checked to be denied; the callables themselves are tested against the
// emulators in phase-d.test.js.

import { initializeTestEnvironment, assertFails, assertSucceeds } from '@firebase/rules-unit-testing';
import { readFileSync } from 'fs';
import {
  setDoc, doc, addDoc, updateDoc, getDoc, getDocs, collection, query, where,
  writeBatch, serverTimestamp,
} from 'firebase/firestore';
import { ref, uploadBytes, getBytes } from 'firebase/storage';
import guard from './_emulator-guard.cjs';
guard.assertEmulatorOnly();

const testEnv = await initializeTestEnvironment({
  projectId: 'demo-petpal',
  firestore: { rules: readFileSync('firestore.rules', 'utf8') },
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

const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);
const asImage = { contentType: 'image/jpeg' };

// Admin: Firestore role (isAdmin()) + custom claim (Storage), as setUserRole sets both.
await testEnv.withSecurityRulesDisabled(async (context) => {
  await setDoc(doc(context.firestore(), 'users/admin1'), { role: 'admin', name: 'Admin' });
});
const admin = testEnv.authenticatedContext('admin1', { role: 'admin' });

// Same writes, same order as signup_screen.dart.
async function signupProvider(uid, name, { failFirstUpload = false } = {}) {
  const email = `${uid}@x.com`;
  const ctx = testEnv.authenticatedContext(uid, { email });
  const db = ctx.firestore();
  const storage = ctx.storage();
  // Phase C (SEC-1): public profile without contact details…
  await setDoc(doc(db, `users/${uid}`), {
    uid, name,
    role: 'serviceProvider', isVerified: false,
    createdAt: serverTimestamp(), updatedAt: serverTimestamp(),
  }, { merge: true });
  // …and the private account doc with email, phone and accepted legal versions.
  await setDoc(doc(db, `users/${uid}/private/account`), {
    email, phone: '050',
    termsVersion: 'draft-2026-12-01', termsAcceptedAt: serverTimestamp(),
    privacyVersion: 'draft-2026-12-01', privacyAcceptedAt: serverTimestamp(),
    createdAt: serverTimestamp(),
  }, { merge: true });

  if (failFirstUpload) {
    // First attempt fails (rejected upload) — no request must be created.
    await assertFails(uploadBytes(ref(storage, `selfie_photos/${uid}`), jpeg, { contentType: 'text/plain' }));
  }

  // PRIV-2: Storage paths, never download URLs.
  const idPhotoPath = `id_photos/${uid}`;
  const selfiePath = `selfie_photos/${uid}`;
  const request = {
    userId: uid, userName: name, status: 'pending',
    idPhotoPath, selfiePath, documents: [idPhotoPath, selfiePath],
    requestedAt: serverTimestamp(),
  };
  // Phase D: the old client path is closed — no client upload (no download
  // token is ever minted) and no client-created request.
  await assertFails(uploadBytes(ref(storage, idPhotoPath), jpeg, asImage));
  await assertFails(uploadBytes(ref(storage, selfiePath), jpeg, asImage));
  await assertFails(addDoc(collection(db, 'verification_requests'), request));

  // What submitProviderVerification writes (Admin SDK).
  let id;
  await testEnv.withSecurityRulesDisabled(async (server) => {
    await uploadBytes(ref(server.storage(), idPhotoPath), jpeg, asImage);
    await uploadBytes(ref(server.storage(), selfiePath), jpeg, asImage);
    id = (await addDoc(collection(server.firestore(), 'verification_requests'), request)).id;
  });
  return id;
}

// The pre-Phase-D AdminRepository batch is denied; reviewVerificationRequest
// (Admin SDK) makes the same writes.
async function adminResolve(requestId, userId, status, notes) {
  const write = (db) => {
    const batch = writeBatch(db);
    batch.update(doc(db, `verification_requests/${requestId}`), {
      status, notes, reviewedBy: 'admin1', resolvedAt: serverTimestamp(),
    });
    if (status === 'approved') batch.update(doc(db, `users/${userId}`), { isVerified: true });
    return batch.commit();
  };
  await assertFails(write(admin.firestore()));
  await testEnv.withSecurityRulesDisabled((server) => write(server.firestore()));
}

let approveId;
let rejectId;

await check('provider A signs up: users doc + ID + live selfie + pending request', async () => {
  approveId = await assertSucceeds(signupProvider('provA', 'Dana'));
});

await check('provider B: failed selfie upload, then retry succeeds (one request)', async () => {
  rejectId = await assertSucceeds(signupProvider('provB', 'Yossi', { failFirstUpload: true }));
  const snap = await getDocs(query(collection(admin.firestore(), 'verification_requests'),
    where('userId', '==', 'provB')));
  if (snap.size !== 1) throw new Error(`expected 1 request for provB, got ${snap.size}`);
});

await check('admin sees both in the pending queue', async () => {
  const snap = await getDocs(query(collection(admin.firestore(), 'verification_requests'),
    where('status', '==', 'pending')));
  const ids = snap.docs.map((d) => d.id);
  if (!ids.includes(approveId) || !ids.includes(rejectId)) throw new Error(`queue: ${ids}`);
});

await check('both photos are stored; no client reads them directly (admins use getVerificationImage)', async () => {
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    await getBytes(ref(ctx.storage(), 'id_photos/provA'));
    await getBytes(ref(ctx.storage(), 'selfie_photos/provA'));
  });
  await assertFails(getBytes(ref(admin.storage(), 'id_photos/provA')));
  await assertFails(getBytes(ref(admin.storage(), 'selfie_photos/provA')));
});

await check('another provider cannot view provider A\'s selfie or request', async () => {
  const other = testEnv.authenticatedContext('provB', {});
  await assertFails(getBytes(ref(other.storage(), 'selfie_photos/provA')));
  await assertFails(getDoc(doc(other.firestore(), `verification_requests/${approveId}`)));
});

await check('provider A cannot approve themselves before review', async () => {
  const db = testEnv.authenticatedContext('provA', {}).firestore();
  await assertFails(updateDoc(doc(db, `verification_requests/${approveId}`), { status: 'approved' }));
  await assertFails(updateDoc(doc(db, 'users/provA'), { isVerified: true }));
});

await check('admin APPROVES provider A', async () => {
  await assertSucceeds(adminResolve(approveId, 'provA', 'approved', 'ID matches face'));
});

await check('provider A is now verified and sees the approved request', async () => {
  const db = testEnv.authenticatedContext('provA', {}).firestore();
  const user = await getDoc(doc(db, 'users/provA'));
  const req = await getDoc(doc(db, `verification_requests/${approveId}`));
  if (user.data().isVerified !== true) throw new Error('isVerified not true');
  if (req.data().status !== 'approved') throw new Error(`status ${req.data().status}`);
});

await check('admin REJECTS provider B', async () => {
  await assertSucceeds(adminResolve(rejectId, 'provB', 'rejected', 'Selfie does not match ID'));
});

await check('provider B stays unverified and sees the rejection + note', async () => {
  const db = testEnv.authenticatedContext('provB', {}).firestore();
  const user = await getDoc(doc(db, 'users/provB'));
  const req = await getDoc(doc(db, `verification_requests/${rejectId}`));
  if (user.data().isVerified !== false) throw new Error('isVerified changed');
  if (req.data().status !== 'rejected') throw new Error(`status ${req.data().status}`);
  if (req.data().notes !== 'Selfie does not match ID') throw new Error('note missing');
});

await check('rejected provider B cannot overturn the rejection', async () => {
  const db = testEnv.authenticatedContext('provB', {}).firestore();
  await assertFails(updateDoc(doc(db, `verification_requests/${rejectId}`), { status: 'pending' }));
  await assertFails(updateDoc(doc(db, 'users/provB'), { isVerified: true }));
});

console.log(`\n${pass} passed, ${fail} failed`);
if (failures.length) console.log('Failed:', failures.join(', '));
await testEnv.cleanup();
process.exit(fail > 0 ? 1 : 0);
