// Phase A security regression suite: one block per vulnerability fixed in the
// fix/phase-a-security-hotfixes branch, each testing both the authorized path
// (must keep working) and the attack (must be denied). Runs against the real
// firestore.rules + storage.rules. Run with `npm run test:phasea` from
// functions/, or `npm test` for the full suite.

import { initializeTestEnvironment, assertFails, assertSucceeds } from '@firebase/rules-unit-testing';
import { readFileSync } from 'fs';
import {
  setDoc, doc, addDoc, updateDoc, deleteDoc, getDoc, getDocs, collection, writeBatch,
  arrayUnion, arrayRemove, serverTimestamp, query, where, orderBy, limit, getCountFromServer, collectionGroup, deleteField,
} from 'firebase/firestore';
import { ref, uploadBytes, getBytes, deleteObject } from 'firebase/storage';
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

// Phase D (AUTH-1): signed-in test users have a verified email unless a test
// says otherwise; writers also need a profile (restriction state lives there).
const db = (uid) => testEnv.authenticatedContext(uid, { email_verified: true }).firestore();
const store = (uid, claims = {}) => testEnv.authenticatedContext(uid, claims).storage();
const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);
const asImage = { contentType: 'image/jpeg' };

await testEnv.withSecurityRulesDisabled(async (context) => {
  const d = context.firestore();
  await setDoc(doc(d, 'users/admin1'), { role: 'admin', name: 'Admin' });
  await setDoc(doc(d, 'users/alice'), { role: 'petOwner', name: 'Alice', isActive: true });
  await setDoc(doc(d, 'users/bob'), { role: 'petOwner', name: 'Bob', isActive: false });
  await setDoc(doc(d, 'users/carol'), { role: 'petOwner', name: 'Carol' });
});

// ── SEC-1 partial containment: get one profile yes, list the collection no ──

await check('[SEC-1] signed-in user can read a single profile by uid', async () => {
  await assertSucceeds(getDoc(doc(db('bob'), 'users/alice')));
});
await check('[SEC-1] user can read their own profile', async () => {
  await assertSucceeds(getDoc(doc(db('alice'), 'users/alice')));
});
await check('[SEC-1] signed-out visitor cannot read a profile', async () => {
  await assertFails(getDoc(doc(testEnv.unauthenticatedContext().firestore(), 'users/alice')));
});
await check('[SEC-1] non-admin cannot list the users collection', async () => {
  await assertFails(getDocs(collection(db('mallory'), 'users')));
});
await check('[SEC-1] non-admin cannot query users by field', async () => {
  await assertFails(getDocs(query(collection(db('mallory'), 'users'), where('role', '==', 'serviceProvider'))));
});
await check('[SEC-1] non-admin cannot page through users', async () => {
  await assertFails(getDocs(query(collection(db('mallory'), 'users'), orderBy('name'), limit(1))));
});
await check('[SEC-1] non-admin cannot count users', async () => {
  await assertFails(getCountFromServer(collection(db('mallory'), 'users')));
});
await check('[SEC-1] admin user directory (list ordered by name) still works', async () => {
  await assertSucceeds(getDocs(query(collection(db('admin1'), 'users'), orderBy('name'))));
});
await check('[SEC-1] admin dashboard user count still works', async () => {
  await assertSucceeds(getCountFromServer(collection(db('admin1'), 'users')));
});
await check('[SEC-1] users\' pets are unaffected (own pets list)', async () => {
  await assertSucceeds(getDocs(query(collection(db('alice'), 'users/alice/pets'), orderBy('createdAt'))));
});

// ── Phase B: usage counters and the App Check switch are server-only ───────

await testEnv.withSecurityRulesDisabled(async (context) => {
  await setDoc(doc(context.firestore(), 'usage_limits/alice__2030-01-01'), { ops: { compareLostFoundPair: { count: 20 } } });
  await setDoc(doc(context.firestore(), 'system/security'), { appCheckMode: 'enforce' });
});
await check('[B] user cannot read their own usage counters', async () => {
  await assertFails(getDoc(doc(db('alice'), 'usage_limits/alice__2030-01-01')));
});
await check('[B] user cannot reset their usage counters', async () => {
  await assertFails(setDoc(doc(db('alice'), 'usage_limits/alice__2030-01-01'), { ops: {} }));
  await assertFails(deleteDoc(doc(db('alice'), 'usage_limits/alice__2030-01-01')));
});
await check('[B] user cannot spend or reset the global AI budget', async () => {
  await assertFails(setDoc(doc(db('alice'), 'usage_limits/_global__2030-01-01'), { units: 0 }));
});
// ── Phase F-3: the event ledger (system_events) is server-only ─────────────
await testEnv.withSecurityRulesDisabled(async (context) => {
  await setDoc(doc(context.firestore(), 'system_events/abc123'), { kind: 'booking_status', state: 'done' });
});
await check('[F-3] no client (not even an admin) can read the event ledger', async () => {
  await assertFails(getDoc(doc(db('alice'), 'system_events/abc123')));
  await assertFails(getDoc(doc(db('admin1'), 'system_events/abc123')));
  await assertFails(getDocs(collection(db('admin1'), 'system_events')));
});
await check('[F-3] no client can forge, reset or delete ledger records (replay/suppression)', async () => {
  await assertFails(setDoc(doc(db('mallory'), 'system_events/forged'), { kind: 'chat_push', state: 'done' }));
  await assertFails(setDoc(doc(db('admin1'), 'system_events/abc123'), { state: 'running' }));
  await assertFails(deleteDoc(doc(db('mallory'), 'system_events/abc123')));
});
await check('[B] nobody (not even an admin) can switch App Check mode from the app', async () => {
  await assertFails(setDoc(doc(db('admin1'), 'system/security'), { appCheckMode: 'off' }));
  await assertFails(setDoc(doc(db('mallory'), 'system/security'), { appCheckMode: 'off' }));
  await assertFails(getDoc(doc(db('mallory'), 'system/security')));
});
await check('[B] nobody can flip the AI kill switch or raise the AI budget from the app', async () => {
  await assertFails(updateDoc(doc(db('admin1'), 'system/security'), { aiEnabled: true, aiDailyUnits: 2000 }));
  await assertFails(updateDoc(doc(db('mallory'), 'system/security'), { aiDailyUnits: 2000 }));
});
await check('[B] users cannot pre-create or delete one-time AI claims', async () => {
  await assertFails(setDoc(doc(db('mallory'), 'usage_limits/claim__lostFoundAutoMatch__victimPost'), { op: 'x' }));
  await assertFails(deleteDoc(doc(db('alice'), 'usage_limits/claim__lostFoundAutoMatch__lostA')));
});

// ── Phase B: Lost & Found AI results and matching state are server-only ────

const lfPost = (extra = {}) => ({
  reporterUid: 'alice', reporterName: 'Alice', type: 'lost', petName: 'Rex', species: 'dog',
  breed: '', color: 'brown', description: '', area: 'TLV', imageUrl: 'https://x/img', size: null,
  gender: null, status: 'active', matchingStatus: 'pending', matches: [], latitude: null,
  longitude: null, createdAt: serverTimestamp(), ...extra,
});
await check('[B] the app\'s real Lost & Found post payload is still accepted', async () => {
  await assertSucceeds(setDoc(doc(db('alice'), 'lost_found_posts/lf1'), lfPost()));
});
await check('[B] a post cannot be created with fabricated AI matches', async () => {
  await assertFails(setDoc(doc(db('alice'), 'lost_found_posts/lf2'), lfPost({
    matches: [{ postId: 'x', confidence: 99, reason: 'fake' }] })));
});
await check('[B] a post cannot be created already marked as matched', async () => {
  await assertFails(setDoc(doc(db('alice'), 'lost_found_posts/lf3'), lfPost({ matchingStatus: 'done' })));
});
await check('[B] a post cannot be created with a forged run lease or embedding', async () => {
  await assertFails(setDoc(doc(db('alice'), 'lost_found_posts/lf4'), lfPost({ matchingRunId: 'r', matchingLeaseExpiresAt: new Date(4102444800000) })));
  await assertFails(setDoc(doc(db('alice'), 'lost_found_posts/lf5'), lfPost({ matchEmbedding: [1, 2, 3] })));
});
await check('[B] the reporter can still mark their post resolved', async () => {
  await assertSucceeds(updateDoc(doc(db('alice'), 'lost_found_posts/lf1'), { status: 'resolved' }));
});
await check('[B] the reporter cannot change AI results, status, lease or embedding', async () => {
  for (const field of [{ matches: [{ postId: 'y' }] }, { matchingStatus: 'done' }, { matchingRunId: 'r2' },
    { matchingLeaseExpiresAt: new Date(0) }, { matchingError: null }, { matchEmbedding: [9] }]) {
    await assertFails(updateDoc(doc(db('alice'), 'lost_found_posts/lf1'), field));
  }
});

// ── Phase C (SEC-1): private account details live in users/{uid}/private ───

const dbAs = (uid, email) => testEnv.authenticatedContext(uid, { email }).firestore();
await check('[C] signup: public profile without private fields is accepted', async () => {
  await assertSucceeds(setDoc(doc(dbAs('newu', 'newu@x.test'), 'users/newu'), {
    uid: 'newu', name: 'New', role: 'petOwner', isVerified: false, createdAt: serverTimestamp() }));
});
await check('[C] public profile cannot carry email, phone, location or push tokens', async () => {
  for (const f of [{ email: 'a@x.test' }, { phone: '050' }, { location: 'Haifa' }, { fcmTokens: ['t'] }]) {
    await assertFails(setDoc(doc(dbAs('newu2', 'newu2@x.test'), 'users/newu2'), { name: 'N', role: 'petOwner', ...f }));
  }
});
await testEnv.withSecurityRulesDisabled(async (context) => {
  await setDoc(doc(context.firestore(), 'users/legacy1'), { name: 'Legacy', role: 'petOwner', email: 'l@x.test', phone: '050' });
});
await check('[C] owner cannot add push tokens to the public profile', async () => {
  await assertFails(updateDoc(doc(dbAs('newu', 'newu@x.test'), 'users/newu'), { fcmTokens: arrayUnion('t') }));
});
await check('[C] legacy private fields on a public profile can be removed but not changed', async () => {
  await assertFails(updateDoc(doc(dbAs('legacy1', 'l@x.test'), 'users/legacy1'), { phone: '051' }));
  await assertSucceeds(updateDoc(doc(dbAs('legacy1', 'l@x.test'), 'users/legacy1'), { phone: deleteField() }));
});
await check('[C] owner can still edit public profile fields', async () => {
  await assertSucceeds(updateDoc(doc(dbAs('newu', 'newu@x.test'), 'users/newu'), { bio: 'hi', showPhone: false }));
});
await check('[C] owner writes their private account doc with their own sign-in email', async () => {
  await assertSucceeds(setDoc(doc(dbAs('newu', 'newu@x.test'), 'users/newu/private/account'), {
    email: 'newu@x.test', phone: '050-1', termsVersion: 'draft-2026-12', termsAcceptedAt: serverTimestamp() }));
});
await check('[C] owner cannot claim another email address', async () => {
  await assertFails(setDoc(doc(dbAs('newu', 'newu@x.test'), 'users/newu/private/account'), { email: 'ceo@other.test' }));
});
await check('[C] private doc accepts only its known keys and the id "account"', async () => {
  await assertFails(setDoc(doc(dbAs('newu', 'newu@x.test'), 'users/newu/private/account'), { role: 'admin' }));
  await assertFails(setDoc(doc(dbAs('newu', 'newu@x.test'), 'users/newu/private/other'), { phone: '050' }));
});
await check('[C] push-token registration works in the private doc', async () => {
  await assertSucceeds(setDoc(doc(dbAs('newu', 'newu@x.test'), 'users/newu/private/account'),
    { fcmTokens: arrayUnion('tok1') }, { merge: true }));
});
await check('[C] another user cannot read or write someone\'s private details', async () => {
  await assertFails(getDoc(doc(dbAs('mallory', 'm@x.test'), 'users/newu/private/account')));
  await assertFails(setDoc(doc(dbAs('mallory', 'm@x.test'), 'users/newu/private/account'), { phone: '1' }, { merge: true }));
});
await check('[C] owner and admins can read the private details', async () => {
  await assertSucceeds(getDoc(doc(dbAs('newu', 'newu@x.test'), 'users/newu/private/account')));
  await assertSucceeds(getDoc(doc(db('admin1'), 'users/newu/private/account')));
});
await check('[C] admin user directory can list private docs (collection group); others cannot', async () => {
  await assertSucceeds(getDocs(collectionGroup(db('admin1'), 'private')));
  await assertFails(getDocs(collectionGroup(db('mallory'), 'private')));
});
await check('[C] nobody deletes private details from the app (server-side deletion only)', async () => {
  await assertFails(deleteDoc(doc(dbAs('newu', 'newu@x.test'), 'users/newu/private/account')));
});
await testEnv.withSecurityRulesDisabled(async (context) => {
  await setDoc(doc(context.firestore(), 'users/legacyDel'), { name: 'L', role: 'petOwner' });
  await setDoc(doc(context.firestore(), 'users/legacyAdm'), { name: 'A', role: 'admin' });
});
await check('[C] legacy builds: an owner may delete their own profile (the server finishes the rest)', async () => {
  await assertFails(deleteDoc(doc(dbAs('mallory', 'm@x.test'), 'users/legacyDel')));
  await assertSucceeds(deleteDoc(doc(dbAs('legacyDel', 'l@x.test'), 'users/legacyDel')));
});
await check('[C] ...but never an admin (that path must not remove the last admin)', async () => {
  await assertFails(deleteDoc(doc(dbAs('legacyAdm', 'a@x.test'), 'users/legacyAdm')));
});
await testEnv.withSecurityRulesDisabled(async (context) => {
  await setDoc(doc(context.firestore(), 'users/mockAdm'), { name: 'M', role: 'admin', isMock: true });
  await setDoc(doc(context.firestore(), 'users/plainUser'), { name: 'P', role: 'petOwner' });
});
await check('[C] no admin can mark a real admin (or themselves) as demo data to delete them', async () => {
  await assertFails(updateDoc(doc(db('admin1'), 'users/legacyAdm'), { isMock: true }));
  await assertFails(updateDoc(doc(dbAs('legacyAdm', 'a@x.test'), 'users/legacyAdm'), { isMock: true }));
  await assertFails(deleteDoc(doc(db('admin1'), 'users/legacyAdm')));
  // A demo admin stays demo (can't be turned into a counted real admin).
  await assertFails(updateDoc(doc(db('admin1'), 'users/mockAdm'), { isMock: false }));
});
await check('[C] demo cleanup still works: admins delete demo admins and flag non-admin users', async () => {
  await assertSucceeds(updateDoc(doc(db('admin1'), 'users/plainUser'), { isMock: true }));
  await assertSucceeds(deleteDoc(doc(db('admin1'), 'users/mockAdm')));
});
await check('[C] other users still read public profiles (names, photos, ratings)', async () => {
  await assertSucceeds(getDoc(doc(db('bob'), 'users/newu')));
});
await check('[C] account deletion job records are server-only', async () => {
  await assertFails(getDoc(doc(dbAs('newu', 'newu@x.test'), 'account_deletions/newu')));
  await assertFails(setDoc(doc(dbAs('newu', 'newu@x.test'), 'account_deletions/newu'), { status: 'completed' }));
});
await check('[C] the accountDeletion marker is server-only (create, update, even admins)', async () => {
  await assertFails(setDoc(doc(dbAs('newu3', 'newu3@x.test'), 'users/newu3'), {
    uid: 'newu3', name: 'N', role: 'petOwner', accountDeletion: 'pending' }));
  await assertFails(updateDoc(doc(dbAs('newu', 'newu@x.test'), 'users/newu'), { accountDeletion: 'pending' }));
  await assertFails(updateDoc(doc(db('admin1'), 'users/newu'), { accountDeletion: 'pending' }));
});
await testEnv.withSecurityRulesDisabled(async (context) => {
  await setDoc(doc(context.firestore(), 'account_deletions/goneUser'), { status: 'completed' });
});
await check('[C] a deleted account cannot recreate its profile with a still-valid token', async () => {
  await assertFails(setDoc(doc(dbAs('goneUser', 'g@x.test'), 'users/goneUser'), {
    uid: 'goneUser', name: 'Back', role: 'petOwner', isVerified: false }));
});
await check('[C] admin demo seeding: profile + private doc of a demo (isMock) user in one batch', async () => {
  const adb = db('admin1');
  const b = writeBatch(adb);
  b.set(doc(adb, 'users/seed_owner_x'), { uid: 'seed_owner_x', name: 'Demo', role: 'petOwner', isMock: true });
  b.set(doc(adb, 'users/seed_owner_x/private/account'), { email: 'owner@demo.petpal.com', phone: '050' });
  await assertSucceeds(b.commit());
});
await check('[C] admins cannot write a REAL user\'s private doc, and the demo path is admin-only', async () => {
  await assertFails(setDoc(doc(db('admin1'), 'users/newu/private/account'), { phone: '999' }, { merge: true }));
  await assertFails(setDoc(doc(db('mallory'), 'users/seed_owner_x/private/account'), { phone: '1' }, { merge: true }));
});
await check('[C] demo cleanup: admin deletes a demo user\'s private doc; not a real user\'s', async () => {
  await assertSucceeds(deleteDoc(doc(db('admin1'), 'users/seed_owner_x/private/account')));
  await assertFails(deleteDoc(doc(db('admin1'), 'users/newu/private/account')));
});
// Phase D: requests (with Storage paths, PRIV-2) are written by the
// submitProviderVerification callable; a client create is denied.
await check('[C] clients cannot create verification requests (Phase D: callable only)', async () => {
  await assertFails(setDoc(doc(db('provP'), 'verification_requests/vp1'), {
    userId: 'provP', userName: 'P', status: 'pending', idPhotoPath: 'id_photos/provP',
    selfiePath: 'selfie_photos/provP', documents: ['id_photos/provP', 'selfie_photos/provP'], requestedAt: serverTimestamp() }));
});
await testEnv.withSecurityRulesDisabled(async (context) => {
  await setDoc(doc(context.firestore(), 'booking_requests/bk_del'), {
    ownerUid: 'owner9', providerUid: 'goneProv', status: 'completed', providerDeleted: true });
});
await check('[C] a deleted provider\'s anonymized booking can no longer be reviewed', async () => {
  await assertFails(setDoc(doc(db('owner9'), 'reviews/bk_del'), {
    bookingId: 'bk_del', reviewerUid: 'owner9', providerId: 'goneProv', rating: 5 }));
});

// ── A2: walk/sitting requests can only be created by their real owner ───────

for (const col of ['walk_requests', 'sitting_requests']) {
  await check(`[A2] owner creates own ${col} as open`, async () => {
    await assertSucceeds(addDoc(collection(db('alice'), col), {
      ownerUid: 'alice', ownerName: 'Alice', status: 'open', createdAt: serverTimestamp(),
    }));
  });
  await check(`[A2] cannot create ${col} in someone else's name`, async () => {
    await assertFails(addDoc(collection(db('mallory'), col), {
      ownerUid: 'alice', ownerName: 'Alice', status: 'open',
    }));
  });
  await check(`[A2] cannot create ${col} with a non-open status`, async () => {
    await assertFails(addDoc(collection(db('alice'), col), { ownerUid: 'alice', status: 'closed' }));
  });
  await check(`[A2] admin demo seeding of a mock ${col} still works`, async () => {
    await assertSucceeds(addDoc(collection(db('admin1'), col), {
      ownerUid: 'mock_owner_1', status: 'open', isMock: true,
    }));
  });
  await check(`[A2] non-admin cannot use the isMock path to impersonate on ${col}`, async () => {
    await assertFails(addDoc(collection(db('mallory'), col), {
      ownerUid: 'alice', status: 'open', isMock: true,
    }));
  });
}

// ── A4: post integrity (likes, author, comment count) ───────────────────────

await check('[A4] author creates a post with no likes and zero comments', async () => {
  await assertSucceeds(setDoc(doc(db('alice'), 'posts/p1'), {
    authorUid: 'alice', content: 'hi', type: 'post', imageUrls: [], likes: [], commentCount: 0,
    createdAt: serverTimestamp(),
  }));
});
await check('[A4] cannot create a post with pre-filled likes', async () => {
  await assertFails(setDoc(doc(db('alice'), 'posts/p2'), {
    authorUid: 'alice', content: 'x', likes: ['u1', 'u2', 'u3'], commentCount: 0,
  }));
});
await check('[A4] cannot create a post with a fake comment count', async () => {
  await assertFails(setDoc(doc(db('alice'), 'posts/p3'), {
    authorUid: 'alice', content: 'x', likes: [], commentCount: 99,
  }));
});
await check('[A4] another user likes the post (own uid only)', async () => {
  await assertSucceeds(updateDoc(doc(db('carol'), 'posts/p1'), { likes: arrayUnion('carol') }));
});
await check('[A4] liking twice is a harmless no-op', async () => {
  await assertSucceeds(updateDoc(doc(db('carol'), 'posts/p1'), { likes: arrayUnion('carol') }));
});
await check('[A4] cannot add someone else\'s like', async () => {
  await assertFails(updateDoc(doc(db('mallory'), 'posts/p1'), { likes: arrayUnion('carol') }));
});
await check('[A4] cannot remove someone else\'s like', async () => {
  await assertFails(updateDoc(doc(db('mallory'), 'posts/p1'), { likes: arrayRemove('carol') }));
});
await check('[A4] cannot wipe all likes', async () => {
  await assertFails(updateDoc(doc(db('mallory'), 'posts/p1'), { likes: [] }));
});
await check('[A4] another user unlikes (own uid only)', async () => {
  await assertSucceeds(updateDoc(doc(db('carol'), 'posts/p1'), { likes: arrayRemove('carol') }));
});
await check('[A4] non-author cannot set the comment count', async () => {
  await assertFails(updateDoc(doc(db('mallory'), 'posts/p1'), { commentCount: 500 }));
});
await check('[A4] author edits their post content', async () => {
  await assertSucceeds(updateDoc(doc(db('alice'), 'posts/p1'), { content: 'edited', imageUrls: [] }));
});
await check('[A4] author cannot reassign the post to another user', async () => {
  await assertFails(updateDoc(doc(db('alice'), 'posts/p1'), { authorUid: 'bob' }));
});
await check('[A4] author cannot set the comment count', async () => {
  await assertFails(updateDoc(doc(db('alice'), 'posts/p1'), { commentCount: 50 }));
});
await check('[A4] author cannot add fake likes to their own post', async () => {
  await assertFails(updateDoc(doc(db('alice'), 'posts/p1'), { likes: ['x', 'y', 'z'] }));
});
await check('[A4] clients cannot forge or read comment-counter markers', async () => {
  await assertFails(setDoc(doc(db('mallory'), 'posts/p1/countedComments/fake1'), { countedAt: 1 }));
  await assertFails(getDoc(doc(db('alice'), 'posts/p1/countedComments/fake1')));
});
await check('[A4] any user can still comment', async () => {
  await assertSucceeds(addDoc(collection(db('carol'), 'posts/p1/comments'), {
    authorUid: 'carol', text: 'nice', createdAt: serverTimestamp(),
  }));
});

// ── A5: users cannot undo a ban or mark themselves as demo data ─────────────

await check('[A5] banned user cannot reactivate themselves', async () => {
  await assertFails(updateDoc(doc(db('bob'), 'users/bob'), { isActive: true }));
});
await check('[A5] user cannot change their own isActive at all', async () => {
  await assertFails(updateDoc(doc(db('alice'), 'users/alice'), { isActive: false }));
});
// Phase D: banning/unbanning moved to the setUserRestriction callable
// (audited; tested in phase-d.test.js) — no client write, not even an admin's.
await check('[A5] admin client ban/unban writes are denied (Phase D: setUserRestriction only)', async () => {
  await assertFails(updateDoc(doc(db('admin1'), 'users/bob'), { isActive: true }));
  await assertFails(updateDoc(doc(db('admin1'), 'users/alice'), { isActive: false }));
});
await check('[A5] user cannot mark their own doc as mock', async () => {
  await assertFails(updateDoc(doc(db('alice'), 'users/alice'), { isMock: true }));
});
await check('[A5] user cannot sign up as a mock doc', async () => {
  await assertFails(setDoc(doc(db('newbie'), 'users/newbie'), { role: 'petOwner', isMock: true }));
});
await check('[A5] user can still edit their own profile', async () => {
  await assertSucceeds(updateDoc(doc(db('alice'), 'users/alice'), { name: 'Alice K', bio: 'dogs!' }));
});
await check('[A5] push token registration still works (private account doc since Phase C)', async () => {
  await assertSucceeds(setDoc(doc(db('alice'), 'users/alice/private/account'), { fcmTokens: arrayUnion('tok1') }, { merge: true }));
});

// ── A6: conversations are exactly the two people in their ID ────────────────

const convo = (a, b, extra = {}) => ({
  participants: [a, b], participantNames: { [a]: 'A', [b]: 'B' },
  lastMessage: '', lastMessageAt: serverTimestamp(), unreadCounts: { [a]: 0, [b]: 0 }, ...extra,
});
await check('[A6] two-person conversation with the matching ID is created', async () => {
  await assertSucceeds(setDoc(doc(db('alice'), 'conversations/alice_bob'), convo('alice', 'bob')));
});
await check('[A6] either participant order matches the ID', async () => {
  await assertSucceeds(setDoc(doc(db('carol'), 'conversations/alice_carol'), convo('carol', 'alice')));
});
await check('[A6] cannot create a group with a third person', async () => {
  await assertFails(setDoc(doc(db('alice'), 'conversations/alice_dave'), {
    ...convo('alice', 'dave'), participants: ['alice', 'dave', 'eve'],
  }));
});
await check('[A6] cannot create a conversation whose ID names other people', async () => {
  await assertFails(setDoc(doc(db('mallory'), 'conversations/alice_bob2'), convo('mallory', 'bob2')));
});
await check('[A6] cannot create a conversation with yourself twice', async () => {
  await assertFails(setDoc(doc(db('alice'), 'conversations/alice_alice'), convo('alice', 'alice')));
});
await check('[A6] participants can still message each other', async () => {
  await assertSucceeds(addDoc(collection(db('alice'), 'conversations/alice_bob/messages'), {
    senderId: 'alice', text: 'hey', timestamp: serverTimestamp(),
  }));
});

// ── A7: admin moderation can remove reported content ────────────────────────

await testEnv.withSecurityRulesDisabled(async (context) => {
  const d = context.firestore();
  await setDoc(doc(d, 'posts/bad1'), { authorUid: 'alice', content: 'spam', likes: [], commentCount: 0 });
  await setDoc(doc(d, 'posts/bad2'), { authorUid: 'alice', content: 'spam2', likes: [], commentCount: 0 });
  await setDoc(doc(d, 'posts/p1/comments/c1'), { authorUid: 'bob', text: 'abuse' });
  await setDoc(doc(d, 'conversations/alice_bob/messages/m1'), { senderId: 'bob', text: 'threat' });
  await setDoc(doc(d, 'reports/r1'), { reporterId: 'alice', targetId: 'bad1', type: 'post', status: 'open' });
});

await check('[A7] admin removes a reported post (report + delete in one batch)', async () => {
  const d = db('admin1');
  const batch = writeBatch(d);
  batch.update(doc(d, 'reports/r1'), { status: 'resolved', resolvedBy: 'admin1', resolvedAt: serverTimestamp() });
  batch.delete(doc(d, 'posts/bad1'));
  await assertSucceeds(batch.commit());
});
await check('[A7] admin removes a reported comment', async () => {
  await assertSucceeds(deleteDoc(doc(db('admin1'), 'posts/p1/comments/c1')));
});
await check('[A7] admin removes a reported message', async () => {
  await assertSucceeds(deleteDoc(doc(db('admin1'), 'conversations/alice_bob/messages/m1')));
});
await check('[A7] admin still cannot read private messages', async () => {
  await assertFails(getDoc(doc(db('admin1'), 'conversations/alice_bob')));
});
await check('[A7] a regular user cannot delete someone else\'s post', async () => {
  await assertFails(deleteDoc(doc(db('mallory'), 'posts/bad2')));
});
await check('[A7] admin still cannot delete a user document', async () => {
  await assertFails(deleteDoc(doc(db('admin1'), 'users/alice')));
});

// ── A3: feed images live under the uploader's own folder ────────────────────

await testEnv.withSecurityRulesDisabled(async (context) => {
  const s = context.storage();
  await uploadBytes(ref(s, 'post_images/legacyPost_1_0'), jpeg, asImage);
  await uploadBytes(ref(s, 'walk_services/legacy.jpg'), jpeg, asImage);
});

await check('[A3] user uploads a feed image to their own folder', async () => {
  await assertSucceeds(uploadBytes(ref(store('alice'), 'post_images/alice/p1_1_0'), jpeg, asImage));
});
await check('[A3] user cannot upload into someone else\'s folder', async () => {
  await assertFails(uploadBytes(ref(store('mallory'), 'post_images/alice/p1_1_0'), jpeg, asImage));
});
await check('[A3] user deletes their own feed image', async () => {
  await assertSucceeds(uploadBytes(ref(store('alice'), 'post_images/alice/p1_2_0'), jpeg, asImage));
  await assertSucceeds(deleteObject(ref(store('alice'), 'post_images/alice/p1_2_0')));
});
await check('[A3] user cannot delete someone else\'s feed image', async () => {
  await assertFails(deleteObject(ref(store('mallory'), 'post_images/alice/p1_1_0')));
});
await check('[A3] feed images must still be images', async () => {
  await assertFails(uploadBytes(ref(store('alice'), 'post_images/alice/x'), jpeg, { contentType: 'text/html' }));
});
await check('[A3] old flat-path feed images stay readable', async () => {
  await assertSucceeds(getBytes(ref(store('bob'), 'post_images/legacyPost_1_0')));
});
await check('[A3] old flat-path feed images cannot be overwritten', async () => {
  await assertFails(uploadBytes(ref(store('mallory'), 'post_images/legacyPost_1_0'), jpeg, asImage));
});
await check('[A3] unused walk_services path is no longer writable', async () => {
  await assertFails(uploadBytes(ref(store('mallory'), 'walk_services/legacy.jpg'), jpeg, asImage));
});
await check('[A3] unused sitting_services path is no longer writable', async () => {
  await assertFails(uploadBytes(ref(store('mallory'), 'sitting_services/new.jpg'), jpeg, asImage));
});
await check('[A3] existing walk_services files stay readable', async () => {
  await assertSucceeds(getBytes(ref(store('bob'), 'walk_services/legacy.jpg')));
});

console.log(`\n${pass} passed, ${fail} failed`);
if (failures.length) console.log('Failed:', failures.join(', '));
await testEnv.cleanup();
process.exit(fail > 0 ? 1 : 0);
