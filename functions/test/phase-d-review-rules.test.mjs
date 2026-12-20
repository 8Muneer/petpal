// Phase D final review — rules regression suite (synthetic users only):
//   • firestore.rules changes from the review (exemption on create, hidden
//     posts, self-report reopen, notification size, moderation_holds,
//     kept bookings, unblock restores only what blocking removed);
//   • storage.crossservice.rules — the PREPARED (not deployed) Storage rules
//     that read the Firestore profile, closing the up-to-1-hour upload window
//     after a suspension.
// Run with `npm run test:phased-review-rules` from functions/.

import { initializeTestEnvironment, assertFails, assertSucceeds } from '@firebase/rules-unit-testing';
import { readFileSync } from 'fs';
import { setDoc, doc, updateDoc, deleteDoc, getDoc, addDoc, collection, serverTimestamp, Timestamp } from 'firebase/firestore';
import { ref, uploadBytes, deleteObject } from 'firebase/storage';
import guard from './_emulator-guard.cjs';
guard.assertEmulatorOnly();

const testEnv = await initializeTestEnvironment({
  projectId: 'demo-petpal',
  firestore: { rules: readFileSync('firestore.rules', 'utf8') },
  storage: { rules: readFileSync('storage.crossservice.rules', 'utf8') },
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

const db = (uid, { verified = true, claims = {} } = {}) =>
  testEnv.authenticatedContext(uid, { email_verified: verified, ...claims }).firestore();
const store = (uid, claims = {}) => testEnv.authenticatedContext(uid, claims).storage();
const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
const asImage = { contentType: 'image/jpeg' };
const DAY = 86_400_000;
const future = Timestamp.fromMillis(Date.now() + 7 * DAY);
const past = Timestamp.fromMillis(Date.now() - DAY);

await testEnv.withSecurityRulesDisabled(async (context) => {
  const d = context.firestore();
  const users = {
    admin1: { role: 'admin' },
    legacyAdmin: { role: 'admin', isActive: false }, // pre-Phase-D deactivated admin
    au: { role: 'petOwner' },
    rd: { role: 'petOwner' },
    ow: { role: 'petOwner' },
    pv: { role: 'serviceProvider', isVerified: true, isActive: false, suspendedUntil: null },
    susp: { role: 'petOwner', isActive: false, suspendedUntil: future },
    expired: { role: 'petOwner', isActive: false, suspendedUntil: past },
    banned: { role: 'petOwner', isActive: false, suspendedUntil: null },
    a1: { role: 'petOwner' },
    b1: { role: 'petOwner' },
  };
  for (const [uid, data] of Object.entries(users)) await setDoc(doc(d, `users/${uid}`), { uid, name: uid, ...data });
  await setDoc(doc(d, 'posts/hid'), { authorUid: 'au', content: 'התוכן הוסתר', hidden: true, likes: [], commentCount: 0 });
  await setDoc(doc(d, 'posts/vis'), { authorUid: 'au', content: 'hello', likes: [], commentCount: 0 });
  await setDoc(doc(d, 'reports/post_own1_rd'), { reporterId: 'rd', type: 'post', targetId: 'own1', reason: 'x',
    status: 'dismissed', selfReport: true, resolvedBy: 'system', createdAt: serverTimestamp() });
  await setDoc(doc(d, 'reports/post_p9_rd'), { reporterId: 'rd', type: 'post', targetId: 'p9', reason: 'x',
    status: 'dismissed', createdAt: serverTimestamp() });
  await setDoc(doc(d, 'moderation_holds/post_hid'), { type: 'post', targetId: 'hid', authorUid: 'au', original: { content: 'bad words' } });
  await setDoc(doc(d, 'conversations/a1_b1'), { participants: ['a1', 'b1'], unreadCounts: { a1: 0, b1: 0 }, lastMessage: '' });
  await setDoc(doc(d, 'booking_requests/kept1'), { ownerUid: 'ow', providerUid: 'pv', status: 'accepted',
    startDate: past, partyUnavailable: 'provider' });
  await setDoc(doc(d, 'booking_requests/kept2'), { ownerUid: 'ow', providerUid: 'pv', status: 'awaitingConfirmation',
    requestedDate: past, partyUnavailable: 'provider' });
  await setDoc(doc(d, 'booking_requests/kept3'), { ownerUid: 'ow', providerUid: 'pv', status: 'awaitingConfirmation',
    requestedDate: past, partyUnavailable: 'provider' });
});

// ═══ SAFE-1: a restricted admin profile has no admin powers ═════════════════
await check('[SAFE-1] a deactivated (legacy) admin cannot read reports or held content', async () => {
  await assertFails(getDoc(doc(db('legacyAdmin'), 'reports/post_p9_rd')));
  await assertFails(getDoc(doc(db('legacyAdmin'), 'moderation_holds/post_hid')));
});
await check('[SAFE-1] a deactivated (legacy) admin cannot moderate (delete others\' posts)', async () => {
  await assertFails(deleteDoc(doc(db('legacyAdmin'), 'posts/vis')));
});

// ═══ AUTH-1: the legacy email exemption can't be self-granted at signup ═════
await check('[AUTH-1] a new user cannot create their profile with emailVerificationExempt', async () => {
  await assertFails(setDoc(doc(db('newbie', { verified: false }), 'users/newbie'),
    { uid: 'newbie', role: 'petOwner', emailVerificationExempt: true }));
});
await check('[AUTH-1] …nor with a restriction record or inactive', async () => {
  await assertFails(setDoc(doc(db('newbie2'), 'users/newbie2'), { uid: 'newbie2', role: 'petOwner', restriction: { kind: 'x' } }));
  await assertFails(setDoc(doc(db('newbie2'), 'users/newbie2'), { uid: 'newbie2', role: 'petOwner', isActive: false }));
});
await check('[AUTH-1] not even an admin can create a REAL profile carrying the exemption', async () => {
  await assertFails(setDoc(doc(db('admin1'), 'users/fresh'), { uid: 'fresh', role: 'petOwner', emailVerificationExempt: true }));
});
await check('[AUTH-1] control: an admin may still seed a demo profile with those fields', async () => {
  await assertSucceeds(setDoc(doc(db('admin1'), 'users/demoX'), { uid: 'demoX', role: 'petOwner', isMock: true, emailVerificationExempt: true }));
});
await check('[AUTH-1] control: a normal signup still works', async () => {
  await assertSucceeds(setDoc(doc(db('newbie3', { verified: false }), 'users/newbie3'), { uid: 'newbie3', role: 'petOwner', isVerified: false }));
});

// ═══ STORE-4: hidden content ════════════════════════════════════════════════
await check('[STORE-4] the author cannot edit a post the filter hid (would re-insert text)', async () => {
  await assertFails(updateDoc(doc(db('au'), 'posts/hid'), { content: 'trying again' }));
});
await check('[STORE-4] …but can still delete it', async () => {
  await testEnv.withSecurityRulesDisabled(async (c) => setDoc(doc(c.firestore(), 'posts/hid2'), { authorUid: 'au', content: 'x', hidden: true, likes: [], commentCount: 0 }));
  await assertSucceeds(deleteDoc(doc(db('au'), 'posts/hid2')));
});
await check('[STORE-4] control: the author edits a visible post', async () => {
  await assertSucceeds(updateDoc(doc(db('au'), 'posts/vis'), { content: 'hello again' }));
});
await check('[STORE-4] nobody can un-hide or clear moderation from the client', async () => {
  await assertFails(updateDoc(doc(db('au'), 'posts/hid'), { hidden: false }));
  await assertFails(updateDoc(doc(db('admin1'), 'posts/hid'), { hidden: false }));
});
await check('[STORE-4] moderation_holds: admins read the held text', async () => {
  await assertSucceeds(getDoc(doc(db('admin1'), 'moderation_holds/post_hid')));
});
await check('[STORE-4] moderation_holds: the author and other users cannot read it', async () => {
  await assertFails(getDoc(doc(db('au'), 'moderation_holds/post_hid')));
  await assertFails(getDoc(doc(db('rd'), 'moderation_holds/post_hid')));
});
await check('[STORE-4] moderation_holds: no client writes (not even admins — restore is server-side)', async () => {
  await assertFails(setDoc(doc(db('admin1'), 'moderation_holds/post_x'), { original: {} }));
  await assertFails(deleteDoc(doc(db('admin1'), 'moderation_holds/post_hid')));
  await assertFails(setDoc(doc(db('au'), 'moderation_holds/post_y'), { original: {} }));
});

// ═══ STORE-4: reports ═══════════════════════════════════════════════════════
await check('[STORE-4] a self-report the server closed cannot be reopened by the reporter', async () => {
  await assertFails(setDoc(doc(db('rd'), 'reports/post_own1_rd'),
    { reporterId: 'rd', type: 'post', targetId: 'own1', reason: 'again', status: 'open', createdAt: serverTimestamp() }));
});
await check('[STORE-4] control: an ordinary settled report can be re-flagged', async () => {
  await assertSucceeds(setDoc(doc(db('rd'), 'reports/post_p9_rd'),
    { reporterId: 'rd', type: 'post', targetId: 'p9', reason: 'again', status: 'open', createdAt: serverTimestamp() }));
});
await check('[STORE-4] reports are never readable by non-admins (reporter identities stay private)', async () => {
  await assertFails(getDoc(doc(db('au'), 'reports/post_p9_rd')));
  await assertSucceeds(getDoc(doc(db('admin1'), 'reports/post_p9_rd')));
});

// ═══ STORE-4: notifications ═════════════════════════════════════════════════
const note = (body) => ({ userId: 'b1', type: 'newMessage', isRead: false, title: 'a1', body, data: { conversationId: 'a1_b1' } });
await check('[STORE-4] a client-written chat notification has bounded text (no 5 KB essays)', async () => {
  await assertFails(addDoc(collection(db('a1'), 'notifications'), note('x'.repeat(201))));
});
await check('[STORE-4] control: the app\'s 80-character preview is allowed', async () => {
  await assertSucceeds(addDoc(collection(db('a1'), 'notifications'), note('x'.repeat(80))));
});

// ═══ STORE-4: unblocking restores only what blocking removed ════════════════
await check('[STORE-4] blocked: no messages, no new notifications', async () => {
  await testEnv.withSecurityRulesDisabled(async (c) => setDoc(doc(c.firestore(), 'users/b1/blocked/a1'), { blockedUid: 'a1' }));
  await assertFails(addDoc(collection(db('a1'), 'conversations/a1_b1/messages'), { senderId: 'a1', text: 'hi' }));
  await assertFails(addDoc(collection(db('a1'), 'notifications'), note('hi')));
  await assertSucceeds(updateDoc(doc(db('a1'), 'conversations/a1_b1'), { unreadCounts: { a1: 0, b1: 0 } }));
});
await check('[STORE-4] after unblock: messaging works again', async () => {
  await deleteDoc(doc(db('b1'), 'users/b1/blocked/a1'));
  await assertSucceeds(addDoc(collection(db('a1'), 'conversations/a1_b1/messages'), { senderId: 'a1', text: 'hi' }));
});
await check('[STORE-4] …but unblocking never lifts a restriction or an email requirement', async () => {
  await assertFails(addDoc(collection(db('a1', { verified: false }), 'conversations/a1_b1/messages'), { senderId: 'a1', text: 'hi' }));
});

// ═══ SAFE-2: kept bookings (provider became unavailable mid-service) ════════
await check('[SAFE-2] owner can cancel a kept, under-way booking', async () => {
  await assertSucceeds(updateDoc(doc(db('ow'), 'booking_requests/kept1'), { status: 'cancelled', cancelledBy: 'owner' }));
});
await check('[SAFE-2] owner can confirm completion of a kept booking', async () => {
  await assertSucceeds(updateDoc(doc(db('ow'), 'booking_requests/kept2'), { status: 'completed' }));
});
await check('[SAFE-2] owner can dispute completion of a kept booking', async () => {
  await assertSucceeds(updateDoc(doc(db('ow'), 'booking_requests/kept3'), { status: 'accepted' }));
});
await check('[SAFE-2] nobody can clear the partyUnavailable flag from the client', async () => {
  await assertFails(updateDoc(doc(db('ow'), 'booking_requests/kept3'), { partyUnavailable: null }));
});

// ═══ SAFE-1: cross-service Storage rules (prepared variant) ═════════════════
await check('[SAFE-1 xs] a suspended account WITHOUT the claim yet (stale token) cannot upload', async () => {
  await assertFails(uploadBytes(ref(store('susp'), 'post_images/susp/a.jpg'), jpeg, asImage));
  await assertFails(uploadBytes(ref(store('susp'), 'profile_images/susp'), jpeg, asImage));
});
await check('[SAFE-1 xs] a banned account without the claim cannot upload', async () => {
  await assertFails(uploadBytes(ref(store('banned'), 'pets/banned/p.jpg'), jpeg, asImage));
  await assertFails(uploadBytes(ref(store('banned'), 'lost_found/banned/l.jpg'), jpeg, asImage));
});
await check('[SAFE-1 xs] an expired suspension no longer blocks uploads', async () => {
  await assertSucceeds(uploadBytes(ref(store('expired'), 'post_images/expired/a.jpg'), jpeg, asImage));
});
await check('[SAFE-1 xs] control: an active user uploads', async () => {
  await assertSucceeds(uploadBytes(ref(store('rd'), 'post_images/rd/a.jpg'), jpeg, asImage));
});
await check('[SAFE-1 xs] the claim alone still blocks (profile not yet readable / defense in depth)', async () => {
  await assertFails(uploadBytes(ref(store('rd', { restrictedUntil: 32503680000 }), 'post_images/rd/b.jpg'), jpeg, asImage));
});
await check('[SAFE-1 xs] a restricted user may still delete their own files', async () => {
  await testEnv.withSecurityRulesDisabled(async (c) => {
    await uploadBytes(ref(c.storage(), 'post_images/susp/old.jpg'), jpeg, asImage);
  });
  await assertSucceeds(deleteObject(ref(store('susp'), 'post_images/susp/old.jpg')));
});
await check('[SAFE-1 xs] no profile yet (mid-signup) → upload allowed as before', async () => {
  await assertSucceeds(uploadBytes(ref(store('noProfileYet'), 'profile_images/noProfileYet'), jpeg, asImage));
});
await check('[SAFE-1 xs] verification folders stay closed to every client', async () => {
  await assertFails(uploadBytes(ref(store('rd'), 'id_photos/rd'), jpeg, asImage));
});

console.log(`\n${pass} passed, ${fail} failed`);
if (failures.length) console.log('Failed:', failures.join(', '));
await testEnv.cleanup();
process.exit(fail > 0 ? 1 : 0);
