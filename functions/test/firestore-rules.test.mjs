// Firestore rules test suite for the auth/admin audit (see
// final_presentation/auth_audit/). Run with `npm run test:rules` from
// functions/, or `npm test` to run the full suite (rules + storage +
// functions). Requires the Firestore + Auth emulators, started
// automatically by `firebase emulators:exec` per the npm script.
//
// Covers: users (privilege-escalation guard), admin_audit, and the
// verification_requests/reports regression fixed in Phase 6b.

import { initializeTestEnvironment, assertFails, assertSucceeds } from '@firebase/rules-unit-testing';
import { readFileSync } from 'fs';
import {
  setDoc, doc, updateDoc, getDoc, getDocs, collection, query, where, writeBatch,
} from 'firebase/firestore';
import guard from './_emulator-guard.cjs';
guard.assertEmulatorOnly();

const testEnv = await initializeTestEnvironment({
  projectId: 'demo-petpal',
  firestore: { rules: readFileSync('firestore.rules', 'utf8') },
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

// ── users: privilege escalation guard (Phase 1) ─────────────────────────────

await check('self-create own doc with role petOwner is allowed', async () => {
  const db = testEnv.authenticatedContext('bob').firestore();
  await assertSucceeds(setDoc(doc(db, 'users/bob'), { role: 'petOwner', name: 'Bob' }));
});

await check('self-create own doc with role admin is denied', async () => {
  const db = testEnv.authenticatedContext('alice').firestore();
  await assertFails(setDoc(doc(db, 'users/alice'), { role: 'admin', name: 'Alice' }));
});

await check('isMock-branch create with role admin is denied', async () => {
  const db = testEnv.authenticatedContext('eve').firestore();
  await assertFails(setDoc(doc(db, 'users/someoneElse'), { role: 'admin', isMock: true }));
});

await check('isMock-branch create by a NON-admin is denied (seeding is admin-only now)', async () => {
  const db = testEnv.authenticatedContext('seeder').firestore();
  await assertFails(setDoc(doc(db, 'users/mockUser1'), { role: 'serviceProvider', isMock: true }));
});

await testEnv.withSecurityRulesDisabled(async (context) => {
  const db = context.firestore();
  await setDoc(doc(db, 'users/admin1'), { role: 'admin', name: 'Admin' });
  await setDoc(doc(db, 'users/target1'), { role: 'petOwner', name: 'Target', isActive: true });
});

await check('isMock-branch create by an ADMIN is allowed (seed_service.dart runs as admin)', async () => {
  const db = testEnv.authenticatedContext('admin1').firestore();
  await assertSucceeds(setDoc(doc(db, 'users/mockUser1'), { role: 'serviceProvider', isMock: true }));
});

// Phase D: suspension/ban is server-only (setUserRestriction callable, audited).
await check('admin client write of another user\'s isActive is denied (Phase D: setUserRestriction only)', async () => {
  const db = testEnv.authenticatedContext('admin1').firestore();
  await assertFails(updateDoc(doc(db, 'users/target1'), { isActive: false }));
});

await check('admin direct role write to another user\'s doc is denied (must use setUserRole)', async () => {
  const db = testEnv.authenticatedContext('admin1').firestore();
  await assertFails(updateDoc(doc(db, 'users/target1'), { role: 'admin' }));
});

await check('non-admin updating another user\'s isActive is denied', async () => {
  const db = testEnv.authenticatedContext('rando').firestore();
  await assertFails(updateDoc(doc(db, 'users/target1'), { isActive: true }));
});

await check('self update own non-restricted field is allowed', async () => {
  const db = testEnv.authenticatedContext('bob').firestore();
  await assertSucceeds(updateDoc(doc(db, 'users/bob'), { name: 'Bob Updated' }));
});

await check('self role-escalation via update is still denied', async () => {
  const db = testEnv.authenticatedContext('bob').firestore();
  await assertFails(updateDoc(doc(db, 'users/bob'), { role: 'admin' }));
});

// ── admin_audit (Phase 2): admin-readable, never client-writable ───────────

await testEnv.withSecurityRulesDisabled(async (context) => {
  await setDoc(doc(context.firestore(), 'admin_audit/entry1'), {
    actorUid: 'admin1', targetUid: 'target1', previousRole: 'petOwner', newRole: 'admin',
  });
});

await check('admin can read admin_audit', async () => {
  const db = testEnv.authenticatedContext('admin1').firestore();
  await assertSucceeds(getDoc(doc(db, 'admin_audit/entry1')));
});

await check('non-admin cannot read admin_audit', async () => {
  const db = testEnv.authenticatedContext('rando').firestore();
  await assertFails(getDoc(doc(db, 'admin_audit/entry1')));
});

await check('no client (not even admin) can write admin_audit directly', async () => {
  const db = testEnv.authenticatedContext('admin1').firestore();
  await assertFails(setDoc(doc(db, 'admin_audit/entry2'), { actorUid: 'admin1' }));
});

// ── verification_requests (Phase 6b regression fix) ─────────────────────────

await testEnv.withSecurityRulesDisabled(async (context) => {
  await setDoc(doc(context.firestore(), 'verification_requests/v1'), { userId: 'owner1', status: 'pending' });
});

// Phase D: requests are created by the submitProviderVerification callable only.
await check('client create of own verification_request is denied (Phase D: callable only)', async () => {
  const db = testEnv.authenticatedContext('owner1').firestore();
  await assertFails(setDoc(doc(db, 'verification_requests/v2'), { userId: 'owner1', status: 'pending' }));
});

await check('user reads own verification_request', async () => {
  const db = testEnv.authenticatedContext('owner1').firestore();
  await assertSucceeds(getDoc(doc(db, 'verification_requests/v1')));
});

await check('non-owner non-admin cannot read someone else\'s verification_request', async () => {
  const db = testEnv.authenticatedContext('rando').firestore();
  await assertFails(getDoc(doc(db, 'verification_requests/v1')));
});

await check('admin reads any verification_request', async () => {
  const db = testEnv.authenticatedContext('admin1').firestore();
  await assertSucceeds(getDoc(doc(db, 'verification_requests/v1')));
});

// Phase D: decisions go through reviewVerificationRequest (transactional, audited).
await check('admin client update of verification_request status is denied (Phase D: callable only)', async () => {
  const db = testEnv.authenticatedContext('admin1').firestore();
  await assertFails(updateDoc(doc(db, 'verification_requests/v1'), { status: 'approved', reviewedBy: 'admin1' }));
});

// ── verification_requests: liveness hardening ───────────────────────────────

await testEnv.withSecurityRulesDisabled(async (context) => {
  await setDoc(doc(context.firestore(), 'verification_requests/v3'), {
    userId: 'provider1', status: 'pending',
    idPhotoUrl: 'https://x/id', selfieUrl: 'https://x/selfie',
  });
});

await check('the old client signup payload is denied (Phase D: submitProviderVerification only)', async () => {
  const db = testEnv.authenticatedContext('provider1').firestore();
  await assertFails(setDoc(doc(db, 'verification_requests/v4'), {
    userId: 'provider1', userName: 'Dana', status: 'pending',
    idPhotoUrl: 'https://x/id', selfieUrl: 'https://x/selfie',
    documents: ['https://x/id', 'https://x/selfie'],
    requestedAt: new Date(),
  }));
});

await check('legacy client request shape is denied too (Phase D)', async () => {
  const db = testEnv.authenticatedContext('provider1').firestore();
  await assertFails(setDoc(doc(db, 'verification_requests/v5'), {
    userId: 'provider1', status: 'pending', documents: ['https://x/id'], requestedAt: new Date(),
  }));
});

await check('provider cannot create a request pre-approved', async () => {
  const db = testEnv.authenticatedContext('provider1').firestore();
  await assertFails(setDoc(doc(db, 'verification_requests/v6'), { userId: 'provider1', status: 'approved' }));
});

await check('provider cannot create a request with review fields set', async () => {
  const db = testEnv.authenticatedContext('provider1').firestore();
  await assertFails(setDoc(doc(db, 'verification_requests/v7'), {
    userId: 'provider1', status: 'pending', reviewedBy: 'provider1',
  }));
});

await check('user cannot create a request for someone else', async () => {
  const db = testEnv.authenticatedContext('rando').firestore();
  await assertFails(setDoc(doc(db, 'verification_requests/v8'), { userId: 'provider1', status: 'pending' }));
});

await check('provider cannot swap their selfie after submission', async () => {
  const db = testEnv.authenticatedContext('provider1').firestore();
  await assertFails(updateDoc(doc(db, 'verification_requests/v3'), { selfieUrl: 'https://x/other' }));
});

await check('provider cannot self-approve their own request', async () => {
  const db = testEnv.authenticatedContext('provider1').firestore();
  await assertFails(updateDoc(doc(db, 'verification_requests/v3'), { status: 'approved' }));
});

await check('provider can still read their own request', async () => {
  const db = testEnv.authenticatedContext('provider1').firestore();
  await assertSucceeds(getDoc(doc(db, 'verification_requests/v3')));
});

await check('admin can still query the pending queue', async () => {
  const db = testEnv.authenticatedContext('admin1').firestore();
  await assertSucceeds(getDocs(query(collection(db, 'verification_requests'), where('status', '==', 'pending'))));
});

// Phase D: approval goes through reviewVerificationRequest (phase-d.test.js).
await check('the old admin client approve batch (request + users.isVerified) is denied (Phase D)', async () => {
  await testEnv.withSecurityRulesDisabled(async (context) => {
    await setDoc(doc(context.firestore(), 'users/provider1'), { role: 'serviceProvider', name: 'Dana' });
  });
  const db = testEnv.authenticatedContext('admin1').firestore();
  const batch = writeBatch(db);
  batch.update(doc(db, 'verification_requests/v3'), {
    status: 'approved', notes: 'ok', reviewedBy: 'admin1', resolvedAt: new Date(),
  });
  batch.update(doc(db, 'users/provider1'), { isVerified: true });
  await assertFails(batch.commit());
});

await check('provider cannot set their own isVerified', async () => {
  await testEnv.withSecurityRulesDisabled(async (context) => {
    await setDoc(doc(context.firestore(), 'users/provider2'), { role: 'serviceProvider', isVerified: false });
  });
  const db = testEnv.authenticatedContext('provider2').firestore();
  await assertFails(updateDoc(doc(db, 'users/provider2'), { isVerified: true }));
});

await check('provider cannot sign up already verified', async () => {
  const db = testEnv.authenticatedContext('provider3').firestore();
  await assertFails(setDoc(doc(db, 'users/provider3'), { role: 'serviceProvider', isVerified: true }));
});

await check('signup payload (isVerified: false, merge) still works', async () => {
  // Phase C (SEC-1): email/phone go to the private account doc, not the public profile.
  const db = testEnv.authenticatedContext('provider4', { email: 'n@x.com' }).firestore();
  await assertSucceeds(setDoc(doc(db, 'users/provider4'), {
    uid: 'provider4', name: 'Noa',
    role: 'serviceProvider', isVerified: false,
    createdAt: new Date(), updatedAt: new Date(),
  }, { merge: true }));
  await assertSucceeds(setDoc(doc(db, 'users/provider4/private/account'), {
    email: 'n@x.com', phone: '050', createdAt: new Date(),
  }, { merge: true }));
});

await check('verified provider can still edit their profile (isVerified untouched)', async () => {
  const db = testEnv.authenticatedContext('provider1').firestore();
  await assertSucceeds(updateDoc(doc(db, 'users/provider1'), { name: 'Dana K', bio: 'hi' }));
});

// ── reports / content moderation (Phase 6b regression fix) ──────────────────

await testEnv.withSecurityRulesDisabled(async (context) => {
  await setDoc(doc(context.firestore(), 'reports/r1'), { reporterId: 'owner1', status: 'open' });
});

await testEnv.withSecurityRulesDisabled(async (context) => {
  // Phase D: writers need a profile (restriction/email state lives there).
  for (const uid of ['owner1', 'rando']) {
    await setDoc(doc(context.firestore(), `users/${uid}`), { role: 'petOwner', name: uid, emailVerificationExempt: true });
  }
});

await check('user creates own report (deterministic id, clean shape)', async () => {
  const db = testEnv.authenticatedContext('owner1').firestore();
  await assertSucceeds(setDoc(doc(db, 'reports/post_r2target_owner1'), {
    reporterId: 'owner1', status: 'open', type: 'post', targetId: 'r2target', reason: 'spam', createdAt: new Date(),
  }));
});

await check('user cannot create a report claiming someone else as reporter', async () => {
  const db = testEnv.authenticatedContext('rando').firestore();
  await assertFails(setDoc(doc(db, 'reports/r3'), { reporterId: 'someoneElse', status: 'open' }));
});

await check('non-admin (even the reporter) cannot read reports', async () => {
  const db = testEnv.authenticatedContext('owner1').firestore();
  await assertFails(getDoc(doc(db, 'reports/r1')));
});

await check('admin queries open reports', async () => {
  const db = testEnv.authenticatedContext('admin1').firestore();
  await assertSucceeds(getDocs(query(collection(db, 'reports'), where('status', '==', 'open'))));
});

await check('admin resolves a report', async () => {
  const db = testEnv.authenticatedContext('admin1').firestore();
  await assertSucceeds(updateDoc(doc(db, 'reports/r1'), { status: 'resolved', resolvedBy: 'admin1' }));
});

// ── walk/sitting requests: owner-only updates (pre-judging hardening) ───────

await testEnv.withSecurityRulesDisabled(async (context) => {
  const db = context.firestore();
  await setDoc(doc(db, 'walk_requests/w1'), { ownerUid: 'owner1', status: 'open', budget: 50 });
  await setDoc(doc(db, 'sitting_requests/s1'), { ownerUid: 'owner1', status: 'open' });
});

await check('owner updates their own walk_request', async () => {
  const db = testEnv.authenticatedContext('owner1').firestore();
  await assertSucceeds(updateDoc(doc(db, 'walk_requests/w1'), { status: 'closed' }));
});

await check('stranger cannot update someone else\'s walk_request', async () => {
  const db = testEnv.authenticatedContext('rando').firestore();
  await assertFails(updateDoc(doc(db, 'walk_requests/w1'), { budget: 1 }));
});

await check('stranger cannot update someone else\'s sitting_request', async () => {
  const db = testEnv.authenticatedContext('rando').firestore();
  await assertFails(updateDoc(doc(db, 'sitting_requests/s1'), { status: 'closed' }));
});

// ── posts: interaction branch is an allow-list (likes/commentCount only) ────

await testEnv.withSecurityRulesDisabled(async (context) => {
  await setDoc(doc(context.firestore(), 'posts/p1'), {
    authorUid: 'owner1', content: 'hello', type: 'text', likes: [], commentCount: 0,
  });
});

await check('non-author can like a post (likes only)', async () => {
  const db = testEnv.authenticatedContext('rando').firestore();
  await assertSucceeds(updateDoc(doc(db, 'posts/p1'), { likes: ['rando'] }));
});

await check('non-author cannot tamper with other post fields', async () => {
  const db = testEnv.authenticatedContext('rando').firestore();
  await assertFails(updateDoc(doc(db, 'posts/p1'), { likes: ['rando'], imageUrls: ['x'] }));
});

await check('author can still edit their own post content', async () => {
  const db = testEnv.authenticatedContext('owner1').firestore();
  await assertSucceeds(updateDoc(doc(db, 'posts/p1'), { content: 'edited' }));
});

console.log(`\n${pass} passed, ${fail} failed`);
if (failures.length) console.log('Failed:', failures.join(', '));
await testEnv.cleanup();
process.exit(fail > 0 ? 1 : 0);
