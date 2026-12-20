// Phase D (trust & safety) security regression suite against the real
// firestore.rules + storage.rules, with synthetic users only:
//   SAFE-1  suspended / banned accounts (incl. already-open sessions)
//   SAFE-2  provider verification gating
//   STORE-4 blocking, reporting (abuse limits), moderation fields, support
//   AUTH-1  verified email (or the server-set exemption)
// Each block tests the attack (denied) and the legitimate path (allowed).
// Run with `npm run test:phased-rules` from functions/.

import { initializeTestEnvironment, assertFails, assertSucceeds } from '@firebase/rules-unit-testing';
import { readFileSync } from 'fs';
import {
  setDoc, doc, addDoc, updateDoc, deleteDoc, getDoc, getDocs, collection, serverTimestamp, arrayUnion,
  Timestamp, writeBatch,
} from 'firebase/firestore';
import { ref, uploadBytes, deleteObject } from 'firebase/storage';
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

// A signed-in session. `verified` = the ID token's email_verified claim.
const db = (uid, { verified = true, claims = {} } = {}) =>
  testEnv.authenticatedContext(uid, { email_verified: verified, ...claims }).firestore();
const store = (uid, claims = {}) => testEnv.authenticatedContext(uid, claims).storage();
const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);
const asImage = { contentType: 'image/jpeg' };
const DAY = 86_400_000;
const future = Timestamp.fromMillis(Date.now() + 7 * DAY);
const past = Timestamp.fromMillis(Date.now() - DAY);

const provider = (extra = {}) => ({ role: 'serviceProvider', name: 'P', isVerified: true, ...extra });
const owner = (extra = {}) => ({ role: 'petOwner', name: 'O', ...extra });

await testEnv.withSecurityRulesDisabled(async (context) => {
  const d = context.firestore();
  const users = {
    admin1: { role: 'admin', name: 'Admin' },
    own: owner(),
    own2: owner(),
    suspended: owner({ isActive: false, suspendedUntil: future, restriction: { kind: 'suspended', reasonCode: 'spam' } }),
    expired: owner({ isActive: false, suspendedUntil: past }),
    banned: owner({ isActive: false, suspendedUntil: null }),
    legacyBanned: owner({ isActive: false }), // pre-Phase-D admin deactivation
    unverifiedEmail: owner(),
    exempt: owner({ emailVerificationExempt: true }),
    provOk: provider(),
    provOk2: provider(),
    provNew: provider({ isVerified: false }),
    provSusp: provider({ isActive: false, suspendedUntil: future }),
    provDeleting: provider({ accountDeletion: 'pending' }),
    blocker: owner(),
    blockedProv: provider(),
    mockUser: owner({ isMock: true }),
  };
  for (const [uid, data] of Object.entries(users)) await setDoc(doc(d, `users/${uid}`), { uid, ...data });

  // blocker has blocked blockedProv (blockedProv is never told).
  await setDoc(doc(d, 'users/blocker/blocked/blockedProv'), { blockedUid: 'blockedProv', createdAt: serverTimestamp() });

  await setDoc(doc(d, 'posts/pOwn'), { authorUid: 'own', content: 'hi', likes: [], commentCount: 0 });
  await setDoc(doc(d, 'posts/pSusp'), { authorUid: 'suspended', content: 'mine', likes: [], commentCount: 0 });
  await setDoc(doc(d, 'posts/pBlocker'), { authorUid: 'blocker', content: 'x', likes: [], commentCount: 0 });
  await setDoc(doc(d, 'walk_requests/wrOwn'), { ownerUid: 'own', status: 'open' });
  await setDoc(doc(d, 'walk_requests/wrSusp'), { ownerUid: 'suspended', status: 'open' });
  await setDoc(doc(d, 'walk_requests/wrBlocker'), { ownerUid: 'blocker', status: 'open' });
  await setDoc(doc(d, 'sitting_requests/srOwn'), { ownerUid: 'own', status: 'open' });
  await setDoc(doc(d, 'walk_services/wsOk'), { providerUid: 'provOk', isActive: true, name: 'walks' });
  await setDoc(doc(d, 'walk_services/wsSusp'), { providerUid: 'provSusp', isActive: true, name: 'walks' });
  await setDoc(doc(d, 'walk_services/wsHidden'), { providerUid: 'provNew', isActive: false, deactivatedBySystem: true });
  await setDoc(doc(d, 'booking_requests/bPendingNew'), { ownerUid: 'own', providerUid: 'provNew', status: 'pending' });
  await setDoc(doc(d, 'booking_requests/bPendingOk'), { ownerUid: 'own', providerUid: 'provOk', status: 'pending' });
  await setDoc(doc(d, 'booking_requests/bPendingBlock'), { ownerUid: 'blocker', providerUid: 'blockedProv', status: 'pending' });
  await setDoc(doc(d, 'booking_requests/bSusp'), { ownerUid: 'suspended', providerUid: 'provOk', status: 'accepted' });
  await setDoc(doc(d, 'conversations/blocker_blockedProv'), {
    participants: ['blocker', 'blockedProv'], unreadCounts: { blocker: 1, blockedProv: 0 }, lastMessage: 'hi' });
  await setDoc(doc(d, 'conversations/own_suspended'), {
    participants: ['own', 'suspended'], unreadCounts: { own: 0, suspended: 2 }, lastMessage: 'hi' });
  await setDoc(doc(d, 'conversations/own_provOk'), {
    participants: ['own', 'provOk'], unreadCounts: { own: 0, provOk: 0 }, lastMessage: '' });
  await setDoc(doc(d, 'notifications/nSusp'), { userId: 'suspended', isRead: false, type: 'x' });
  await setDoc(doc(d, 'reports/post_pX_own'), { reporterId: 'own', type: 'post', targetId: 'pX', reason: 'r',
    status: 'dismissed', createdAt: serverTimestamp() });
  await setDoc(doc(d, 'reports/post_pY_own'), { reporterId: 'own', type: 'post', targetId: 'pY', reason: 'r',
    status: 'dismissed', rateLimited: true, resolvedBy: 'system', createdAt: serverTimestamp() });
  await setDoc(doc(d, 'support_requests/sOwn'), { uid: 'own', category: 'other', message: 'help', status: 'open' });
});

const post = (uid, extra = {}) => ({ authorUid: uid, content: 'hello', likes: [], commentCount: 0, createdAt: serverTimestamp(), ...extra });
const msg = (uid, extra = {}) => ({ senderId: uid, text: 'hey', timestamp: serverTimestamp(), ...extra });
const booking = (o, p, extra = {}) => ({ ownerUid: o, providerUid: p, status: 'pending', serviceType: 'walk', createdAt: serverTimestamp(), ...extra });
const listing = (p, extra = {}) => ({ providerUid: p, name: 'L', isActive: true, createdAt: serverTimestamp(), ...extra });
const convo = (a, b) => ({ participants: [a, b], lastMessage: '', unreadCounts: { [a]: 0, [b]: 0 } });
const report = (reporter, type, targetId, extra = {}) => ({
  reporterId: reporter, type, targetId, reason: 'spam', status: 'open', createdAt: serverTimestamp(), ...extra });
const support = (uid, extra = {}) => ({ uid, category: 'restriction', subject: 'appeal', message: 'please review', status: 'open', createdAt: serverTimestamp(), ...extra });

// ═══ SAFE-1: restriction fields are server-only ═════════════════════════════

for (const [field, value] of [['isActive', true], ['suspendedUntil', null], ['restriction', null], ['emailVerificationExempt', true]]) {
  await check(`[SAFE-1] a suspended user cannot change their own ${field}`, async () => {
    await assertFails(updateDoc(doc(db('suspended'), 'users/suspended'), { [field]: value }));
  });
}
await check('[SAFE-1] an active user cannot give themselves an email exemption', async () => {
  await assertFails(updateDoc(doc(db('unverifiedEmail', { verified: false }), 'users/unverifiedEmail'), { emailVerificationExempt: true }));
});
await check('[SAFE-1] admins cannot write restriction fields from the client (setUserRestriction only)', async () => {
  await assertFails(updateDoc(doc(db('admin1'), 'users/own'), { isActive: false }));
  await assertFails(updateDoc(doc(db('admin1'), 'users/own'), { suspendedUntil: future }));
  await assertFails(updateDoc(doc(db('admin1'), 'users/own'), { restriction: { kind: 'banned' } }));
  await assertFails(updateDoc(doc(db('admin1'), 'users/suspended'), { isActive: true }));
  await assertFails(updateDoc(doc(db('admin1'), 'users/own'), { emailVerificationExempt: true }));
});
await check('[SAFE-1] admins cannot grant isVerified from the client (reviewVerificationRequest only)', async () => {
  await assertFails(updateDoc(doc(db('admin1'), 'users/provNew'), { isVerified: true }));
});
await check('[SAFE-1] admin demo tooling still edits demo (isMock) profiles', async () => {
  await assertSucceeds(updateDoc(doc(db('admin1'), 'users/mockUser'), { isActive: false }));
  await assertSucceeds(updateDoc(doc(db('admin1'), 'users/mockUser'), { isActive: true, isVerified: true }));
});
await check('[SAFE-1] signup cannot pre-set restriction/exemption fields or start inactive', async () => {
  const base = { uid: 'newA', name: 'N', role: 'petOwner', isVerified: false };
  await assertFails(setDoc(doc(db('newA', { verified: false }), 'users/newA'), { ...base, emailVerificationExempt: true }));
  await assertFails(setDoc(doc(db('newA', { verified: false }), 'users/newA'), { ...base, restriction: {} }));
  await assertFails(setDoc(doc(db('newA', { verified: false }), 'users/newA'), { ...base, isActive: false }));
  await assertSucceeds(setDoc(doc(db('newA', { verified: false }), 'users/newA'), base));
});

// ═══ SAFE-1: a restricted session (already signed in) can't publish ═════════

for (const who of ['suspended', 'banned', 'legacyBanned']) {
  await check(`[SAFE-1] ${who}: cannot post`, async () => {
    await assertFails(addDoc(collection(db(who), 'posts'), post(who)));
  });
  await check(`[SAFE-1] ${who}: cannot comment`, async () => {
    await assertFails(addDoc(collection(db(who), 'posts/pOwn/comments'), { authorUid: who, text: 'x' }));
  });
  await check(`[SAFE-1] ${who}: cannot like`, async () => {
    await assertFails(updateDoc(doc(db(who), 'posts/pOwn'), { likes: arrayUnion(who) }));
  });
  await check(`[SAFE-1] ${who}: cannot open a conversation or send a message`, async () => {
    await assertFails(setDoc(doc(db(who), `conversations/${who}_own2`), convo(who, 'own2')));
  });
  await check(`[SAFE-1] ${who}: cannot book, request, or review`, async () => {
    await assertFails(addDoc(collection(db(who), 'booking_requests'), booking(who, 'provOk')));
    await assertFails(addDoc(collection(db(who), 'walk_requests'), { ownerUid: who, status: 'open' }));
    await assertFails(addDoc(collection(db(who), 'sitting_requests'), { ownerUid: who, status: 'open' }));
  });
  await check(`[SAFE-1] ${who}: cannot report or post lost & found`, async () => {
    await assertFails(setDoc(doc(db(who), `reports/post_pOwn_${who}`), report(who, 'post', 'pOwn')));
    await assertFails(addDoc(collection(db(who), 'lost_found_posts'), { reporterUid: who, matches: [] }));
  });
  await check(`[SAFE-1] ${who}: cannot edit their public profile (name/bio)`, async () => {
    await assertFails(updateDoc(doc(db(who), `users/${who}`), { name: 'Renamed', bio: 'x' }));
  });
}
await check('[SAFE-1] suspended: cannot send in an existing conversation', async () => {
  await assertFails(addDoc(collection(db('suspended'), 'conversations/own_suspended/messages'), msg('suspended')));
  await assertFails(updateDoc(doc(db('suspended'), 'conversations/own_suspended'), { lastMessage: 'x' }));
});
await check('[SAFE-1] suspended: cannot edit their own post or a request beyond closing it', async () => {
  await assertFails(updateDoc(doc(db('suspended'), 'posts/pSusp'), { content: 'edited' }));
  await assertFails(updateDoc(doc(db('suspended'), 'walk_requests/wrSusp'), { notes: 'x' }));
});

// What a restricted user keeps: reading, their own data, safety tools.
await check('[SAFE-1] suspended: can still read their profile, posts and their conversation', async () => {
  await assertSucceeds(getDoc(doc(db('suspended'), 'users/suspended')));
  await assertSucceeds(getDoc(doc(db('suspended'), 'posts/pOwn')));
  await assertSucceeds(getDocs(collection(db('suspended'), 'conversations/own_suspended/messages')));
});
await check('[SAFE-1] suspended: can mark a thread read and manage notifications', async () => {
  await assertSucceeds(updateDoc(doc(db('suspended'), 'conversations/own_suspended'), { unreadCounts: { own: 0, suspended: 0 } }));
  await assertSucceeds(updateDoc(doc(db('suspended'), 'notifications/nSusp'), { isRead: true }));
  await assertSucceeds(deleteDoc(doc(db('suspended'), 'notifications/nSusp')));
});
await check('[SAFE-1] suspended: can cancel their booking, close their request, delete their post', async () => {
  await assertSucceeds(updateDoc(doc(db('suspended'), 'booking_requests/bSusp'), { status: 'cancelled', cancelledBy: 'owner' }));
  await assertSucceeds(updateDoc(doc(db('suspended'), 'walk_requests/wrSusp'), { status: 'closed' }));
  await assertSucceeds(deleteDoc(doc(db('suspended'), 'posts/pSusp')));
});
await check('[SAFE-1] suspended: can update private account settings (push tokens)', async () => {
  await assertSucceeds(setDoc(doc(db('suspended'), 'users/suspended/private/account'), { fcmTokens: ['t'] }, { merge: true }));
});
await check('[SAFE-1] suspended: can contact support (appeal) and block someone', async () => {
  await assertSucceeds(addDoc(collection(db('suspended'), 'support_requests'), support('suspended')));
  await assertSucceeds(setDoc(doc(db('suspended'), 'users/suspended/blocked/own'), { blockedUid: 'own' }));
});
await check('[SAFE-1] an expired suspension no longer restricts (before the server clears it)', async () => {
  await assertSucceeds(addDoc(collection(db('expired'), 'posts'), post('expired')));
});

// ═══ SAFE-1: Storage uploads refused via the restrictedUntil claim ══════════

const nowSec = Math.floor(Date.now() / 1000);
await check('[SAFE-1] Storage: a suspended token (restrictedUntil in the future) cannot upload', async () => {
  await assertFails(uploadBytes(ref(store('suspended', { restrictedUntil: nowSec + 86400 }), 'profile_images/suspended'), jpeg, asImage));
  await assertFails(uploadBytes(ref(store('suspended', { restrictedUntil: nowSec + 86400 }), 'post_images/suspended/a.jpg'), jpeg, asImage));
  await assertFails(uploadBytes(ref(store('suspended', { restrictedUntil: nowSec + 86400 }), 'lost_found/suspended/a.jpg'), jpeg, asImage));
  await assertFails(uploadBytes(ref(store('suspended', { restrictedUntil: nowSec + 86400 }), 'pets/suspended/a.jpg'), jpeg, asImage));
});
await check('[SAFE-1] Storage: a banned token (year-3000 claim) cannot upload', async () => {
  await assertFails(uploadBytes(ref(store('banned', { restrictedUntil: 32503680000 }), 'profile_images/banned'), jpeg, asImage));
});
await check('[SAFE-1] Storage: an expired claim and no claim both upload normally', async () => {
  await assertSucceeds(uploadBytes(ref(store('expired', { restrictedUntil: nowSec - 60 }), 'profile_images/expired'), jpeg, asImage));
  await assertSucceeds(uploadBytes(ref(store('own'), 'profile_images/own'), jpeg, asImage));
});
await check('[SAFE-1] Storage: a restricted user can still delete their own file', async () => {
  await testEnv.withSecurityRulesDisabled(async (c) => {
    await uploadBytes(ref(c.storage(), 'post_images/suspended/old.jpg'), jpeg, asImage);
  });
  await assertSucceeds(deleteObject(ref(store('suspended', { restrictedUntil: nowSec + 86400 }), 'post_images/suspended/old.jpg')));
});
await check('[SAFE-2] Storage: verification photos can\'t be written by any client (callable only)', async () => {
  await assertFails(uploadBytes(ref(store('provNew'), 'id_photos/provNew'), jpeg, asImage));
  await assertFails(uploadBytes(ref(store('provNew'), 'selfie_photos/provNew'), jpeg, asImage));
  await assertFails(uploadBytes(ref(store('admin1', { role: 'admin' }), 'id_photos/provNew'), jpeg, asImage));
});

// ═══ AUTH-1: verified email for contact & marketplace ═══════════════════════

const unv = () => db('unverifiedEmail', { verified: false });
await check('[AUTH-1] unverified email: cannot message, book, request, post or comment', async () => {
  await assertFails(setDoc(doc(unv(), 'conversations/own2_unverifiedEmail'), convo('unverifiedEmail', 'own2')));
  await assertFails(addDoc(collection(unv(), 'booking_requests'), booking('unverifiedEmail', 'provOk')));
  await assertFails(addDoc(collection(unv(), 'walk_requests'), { ownerUid: 'unverifiedEmail', status: 'open' }));
  await assertFails(addDoc(collection(unv(), 'posts'), post('unverifiedEmail')));
  await assertFails(addDoc(collection(unv(), 'posts/pOwn/comments'), { authorUid: 'unverifiedEmail', text: 'x' }));
});
await check('[AUTH-1] unverified email: can still report lost pets, report abuse, contact support, edit profile', async () => {
  await assertSucceeds(addDoc(collection(unv(), 'lost_found_posts'), { reporterUid: 'unverifiedEmail', matches: [] }));
  await assertSucceeds(setDoc(doc(unv(), 'reports/post_pOwn_unverifiedEmail'), report('unverifiedEmail', 'post', 'pOwn')));
  await assertSucceeds(addDoc(collection(unv(), 'support_requests'), support('unverifiedEmail', { category: 'account' })));
  await assertSucceeds(updateDoc(doc(unv(), 'users/unverifiedEmail'), { bio: 'hi' }));
});
await check('[AUTH-1] a pre-existing account (server-set exemption) keeps working without re-verifying', async () => {
  await assertSucceeds(addDoc(collection(db('exempt', { verified: false }), 'posts'), post('exempt')));
  await assertSucceeds(addDoc(collection(db('exempt', { verified: false }), 'booking_requests'), booking('exempt', 'provOk')));
});
await check('[AUTH-1] once the token says email_verified, everything opens up', async () => {
  await assertSucceeds(addDoc(collection(db('unverifiedEmail'), 'posts'), post('unverifiedEmail')));
});
await check('[AUTH-1] a token with no email_verified claim at all counts as unverified', async () => {
  const bare = testEnv.authenticatedContext('unverifiedEmail', {}).firestore();
  await assertFails(addDoc(collection(bare, 'posts'), post('unverifiedEmail')));
});

// ═══ SAFE-2: only eligible providers offer services ═════════════════════════

for (const col of ['walk_services', 'sitting_services']) {
  await check(`[SAFE-2] unverified provider cannot publish a ${col} listing`, async () => {
    await assertFails(addDoc(collection(db('provNew'), col), listing('provNew')));
  });
  await check(`[SAFE-2] suspended / being-deleted provider cannot publish a ${col} listing`, async () => {
    await assertFails(addDoc(collection(db('provSusp'), col), listing('provSusp')));
    await assertFails(addDoc(collection(db('provDeleting'), col), listing('provDeleting')));
  });
  await check(`[SAFE-2] a pet owner cannot publish a ${col} listing`, async () => {
    await assertFails(addDoc(collection(db('own'), col), listing('own')));
  });
  await check(`[SAFE-2] verified provider publishes a ${col} listing`, async () => {
    await assertSucceeds(addDoc(collection(db('provOk'), col), listing('provOk')));
  });
  await check(`[SAFE-2] a listing can't be created carrying deactivatedBySystem`, async () => {
    await assertFails(addDoc(collection(db('provOk'), col), listing('provOk', { deactivatedBySystem: true })));
  });
}
await check('[SAFE-2] suspended provider cannot edit a live listing, but can switch it off', async () => {
  await assertFails(updateDoc(doc(db('provSusp'), 'walk_services/wsSusp'), { name: 'new' }));
  await assertSucceeds(updateDoc(doc(db('provSusp'), 'walk_services/wsSusp'), { isActive: false }));
});
await check('[SAFE-2] an ineligible provider cannot bring back a listing the system hid', async () => {
  await assertFails(updateDoc(doc(db('provNew'), 'walk_services/wsHidden'), { isActive: true, deactivatedBySystem: false }));
  await assertFails(updateDoc(doc(db('provNew'), 'walk_services/wsHidden'), { isActive: true }));
});
await check('[SAFE-2] an eligible provider edits their listing', async () => {
  await assertSucceeds(updateDoc(doc(db('provOk'), 'walk_services/wsOk'), { name: 'better walks' }));
});
await check('[SAFE-2] a provider can\'t set deactivatedBySystem themselves', async () => {
  await assertFails(updateDoc(doc(db('provOk'), 'walk_services/wsOk'), { deactivatedBySystem: true, isActive: false }));
});
for (const [col, id] of [['walk_requests', 'wrOwn'], ['sitting_requests', 'srOwn']]) {
  await check(`[SAFE-2] unverified/suspended provider cannot send an offer on ${col}`, async () => {
    await assertFails(setDoc(doc(db('provNew'), `${col}/${id}/applications/provNew`), { providerUid: 'provNew', status: 'pending' }));
    await assertFails(setDoc(doc(db('provSusp'), `${col}/${id}/applications/provSusp`), { providerUid: 'provSusp', status: 'pending' }));
  });
  await check(`[SAFE-2] verified provider sends an offer on ${col}`, async () => {
    await assertSucceeds(setDoc(doc(db('provOk'), `${col}/${id}/applications/provOk`), { providerUid: 'provOk', status: 'pending', price: '50' }));
  });
}
await check('[SAFE-2] a booking can only target an eligible provider', async () => {
  await assertFails(addDoc(collection(db('own'), 'booking_requests'), booking('own', 'provNew')));
  await assertFails(addDoc(collection(db('own'), 'booking_requests'), booking('own', 'provSusp')));
  await assertFails(addDoc(collection(db('own'), 'booking_requests'), booking('own', 'own2')));
  await assertSucceeds(addDoc(collection(db('own'), 'booking_requests'), booking('own', 'provOk')));
});
await check('[SAFE-2] an unverified provider cannot accept a pending booking, but can decline it', async () => {
  await assertFails(updateDoc(doc(db('provNew'), 'booking_requests/bPendingNew'), { status: 'accepted' }));
  await assertSucceeds(updateDoc(doc(db('provNew'), 'booking_requests/bPendingNew'), { status: 'declined' }));
});
await check('[SAFE-2] an eligible provider accepts a pending booking', async () => {
  await assertSucceeds(updateDoc(doc(db('provOk'), 'booking_requests/bPendingOk'), { status: 'accepted', providerNote: 'ok' }));
});
await check('[SAFE-2] the old client verification request path is closed', async () => {
  await assertFails(addDoc(collection(db('provNew'), 'verification_requests'), {
    userId: 'provNew', status: 'pending', idPhotoPath: 'id_photos/provNew', selfiePath: 'selfie_photos/provNew' }));
});

// ═══ STORE-4: blocking ══════════════════════════════════════════════════════

await check('[STORE-4] neither side can open a conversation across a block', async () => {
  await assertFails(setDoc(doc(db('blocker'), 'conversations/blockedProv_blocker'), convo('blocker', 'blockedProv')));
  await assertFails(setDoc(doc(db('blockedProv'), 'conversations/blockedProv_blocker'), convo('blockedProv', 'blocker')));
});
await check('[STORE-4] a block stops an existing conversation (both directions)', async () => {
  await assertFails(addDoc(collection(db('blocker'), 'conversations/blocker_blockedProv/messages'), msg('blocker')));
  await assertFails(addDoc(collection(db('blockedProv'), 'conversations/blocker_blockedProv/messages'), msg('blockedProv')));
  await assertFails(updateDoc(doc(db('blockedProv'), 'conversations/blocker_blockedProv'), { lastMessage: 'x', unreadCounts: { blocker: 2, blockedProv: 0 } }));
});
await check('[STORE-4] the blocked user cannot push a message notification to the blocker', async () => {
  await assertFails(addDoc(collection(db('blockedProv'), 'notifications'), {
    userId: 'blocker', type: 'newMessage', isRead: false, data: { conversationId: 'blocker_blockedProv' } }));
});
await check('[STORE-4] the blocker can still read the old thread and mark it read', async () => {
  await assertSucceeds(getDocs(collection(db('blocker'), 'conversations/blocker_blockedProv/messages')));
  await assertSucceeds(updateDoc(doc(db('blocker'), 'conversations/blocker_blockedProv'), { unreadCounts: { blocker: 0, blockedProv: 0 } }));
});
await check('[STORE-4] no booking, offer, accept or comment across a block', async () => {
  await assertFails(addDoc(collection(db('blocker'), 'booking_requests'), booking('blocker', 'blockedProv')));
  await assertFails(setDoc(doc(db('blockedProv'), 'walk_requests/wrBlocker/applications/blockedProv'), { providerUid: 'blockedProv', status: 'pending' }));
  await assertFails(updateDoc(doc(db('blockedProv'), 'booking_requests/bPendingBlock'), { status: 'accepted' }));
  await assertFails(addDoc(collection(db('blockedProv'), 'posts/pBlocker/comments'), { authorUid: 'blockedProv', text: 'x' }));
});
await check('[STORE-4] a pending booking across a block can still be declined / cancelled', async () => {
  await assertSucceeds(updateDoc(doc(db('blockedProv'), 'booking_requests/bPendingBlock'), { status: 'declined' }));
});
await check('[STORE-4] unrelated users are unaffected (conversation + message)', async () => {
  await assertSucceeds(addDoc(collection(db('own'), 'conversations/own_provOk/messages'), msg('own')));
  await assertSucceeds(addDoc(collection(db('provOk'), 'posts/pBlocker/comments'), { authorUid: 'provOk', text: 'nice' }));
});
await check('[STORE-4] the block list is private: the blocked user can\'t see they were blocked', async () => {
  await assertSucceeds(getDoc(doc(db('blocker'), 'users/blocker/blocked/blockedProv')));
  await assertFails(getDoc(doc(db('blockedProv'), 'users/blocker/blocked/blockedProv')));
  await assertFails(getDocs(collection(db('own'), 'users/blocker/blocked')));
});
await check('[STORE-4] blocks can only be written in your own list, well-formed, never yourself', async () => {
  await assertFails(setDoc(doc(db('own'), 'users/blocker/blocked/own'), { blockedUid: 'own' }));
  await assertFails(setDoc(doc(db('own'), 'users/own/blocked/own'), { blockedUid: 'own' }));
  await assertFails(setDoc(doc(db('own'), 'users/own/blocked/own2'), { blockedUid: 'provOk' }));
  await assertFails(setDoc(doc(db('own'), 'users/own/blocked/own2'), { blockedUid: 'own2', note: 'x' }));
  await assertSucceeds(setDoc(doc(db('own'), 'users/own/blocked/own2'), { blockedUid: 'own2', createdAt: serverTimestamp() }));
});
await check('[STORE-4] after unblocking, the two can talk again', async () => {
  await assertSucceeds(deleteDoc(doc(db('blocker'), 'users/blocker/blocked/blockedProv')));
  await assertSucceeds(addDoc(collection(db('blockedProv'), 'conversations/blocker_blockedProv/messages'), msg('blockedProv')));
});

// ═══ STORE-4: reports (shape, abuse, privacy) ═══════════════════════════════

await check('[STORE-4] a well-formed report at its deterministic id is accepted', async () => {
  await assertSucceeds(setDoc(doc(db('own'), 'reports/comment_c1_own'), report('own', 'comment', 'c1', { parentId: 'pOwn', reportedUid: 'own2' })));
});
await check('[STORE-4] report id must be type_targetId_reporter (no duplicate floods)', async () => {
  await assertFails(setDoc(doc(db('own'), 'reports/random1'), report('own', 'post', 'pOwn')));
  await assertFails(addDoc(collection(db('own'), 'reports'), report('own', 'post', 'pOwn')));
});
await check('[STORE-4] reports can\'t be pre-resolved, pre-triaged, or of an unknown type', async () => {
  await assertFails(setDoc(doc(db('own'), 'reports/post_p9_own'), report('own', 'post', 'p9', { status: 'resolved' })));
  await assertFails(setDoc(doc(db('own'), 'reports/post_p9_own'), report('own', 'post', 'p9', { aiSeverity: 1, aiAction: 'dismiss' })));
  await assertFails(setDoc(doc(db('own'), 'reports/post_p9_own'), report('own', 'post', 'p9', { resolvedBy: 'own' })));
  await assertFails(setDoc(doc(db('own'), 'reports/spam_p9_own'), report('own', 'spam', 'p9')));
  await assertFails(setDoc(doc(db('own'), 'reports/post_p9_own'), report('own', 'post', 'p9', { reason: 'x'.repeat(1001) })));
  await assertFails(setDoc(doc(db('own'), 'reports/post_p9_own'), report('own', 'post', 'p9', { extra: true })));
});
await check('[STORE-4] nobody can report themselves', async () => {
  await assertFails(setDoc(doc(db('own'), 'reports/user_own_own'), report('own', 'user', 'own')));
  await assertFails(setDoc(doc(db('own'), 'reports/post_p8_own'), report('own', 'post', 'p8', { reportedUid: 'own' })));
});
await check('[STORE-4] reporter identities: only admins read reports', async () => {
  await assertFails(getDoc(doc(db('own'), 'reports/comment_c1_own')));
  await assertFails(getDoc(doc(db('own2'), 'reports/comment_c1_own')));
  await assertSucceeds(getDoc(doc(db('admin1'), 'reports/comment_c1_own')));
});
await check('[STORE-4] a reporter may re-open their own settled report as a clean open report', async () => {
  await assertSucceeds(setDoc(doc(db('own'), 'reports/post_pX_own'), report('own', 'post', 'pX')));
});
await check('[STORE-4] …but not one the server dismissed for exceeding the report quota', async () => {
  await assertFails(setDoc(doc(db('own'), 'reports/post_pY_own'), report('own', 'post', 'pY')));
});
await check('[STORE-4] a reporter can\'t resolve or re-target their report', async () => {
  await assertFails(updateDoc(doc(db('own'), 'reports/post_pX_own'), { status: 'resolved' }));
  await assertFails(updateDoc(doc(db('own'), 'reports/post_pX_own'), { targetId: 'other' }));
});
await check('[STORE-4] admins still triage and resolve reports', async () => {
  await assertSucceeds(updateDoc(doc(db('admin1'), 'reports/post_pX_own'), { status: 'resolved', resolvedBy: 'admin1', aiSeverity: 2 }));
});

// ═══ STORE-4: moderation fields are server-only ═════════════════════════════

await check('[STORE-4] content can\'t be created pre-marked as hidden/moderated', async () => {
  await assertFails(addDoc(collection(db('own'), 'posts'), post('own', { hidden: false })));
  await assertFails(addDoc(collection(db('own'), 'posts/pOwn/comments'), { authorUid: 'own', text: 'x', moderation: {} }));
  await assertFails(addDoc(collection(db('own'), 'conversations/own_provOk/messages'), msg('own', { hidden: false })));
});
await testEnv.withSecurityRulesDisabled(async (c) => {
  await setDoc(doc(c.firestore(), 'posts/pFlagged'), { authorUid: 'own', content: 'bad', likes: [], commentCount: 0,
    hidden: true, moderation: { autoFlagged: true } });
});
await check('[STORE-4] an author cannot un-hide their auto-flagged post', async () => {
  await assertFails(updateDoc(doc(db('own'), 'posts/pFlagged'), { hidden: false }));
  await assertFails(updateDoc(doc(db('own'), 'posts/pFlagged'), { moderation: null }));
});
await check('[STORE-4] the author can still delete it', async () => {
  await assertSucceeds(deleteDoc(doc(db('own'), 'posts/pFlagged')));
});

// ═══ STORE-4: support requests ══════════════════════════════════════════════

await check('[STORE-4] support: a user files a request in their own name', async () => {
  await assertSucceeds(addDoc(collection(db('own'), 'support_requests'), support('own', { category: 'safety' })));
});
await check('[STORE-4] support: no requests in someone else\'s name or with bad fields', async () => {
  await assertFails(addDoc(collection(db('own'), 'support_requests'), support('own2')));
  await assertFails(addDoc(collection(db('own'), 'support_requests'), support('own', { status: 'closed' })));
  await assertFails(addDoc(collection(db('own'), 'support_requests'), support('own', { category: 'vip' })));
  await assertFails(addDoc(collection(db('own'), 'support_requests'), support('own', { message: '' })));
  await assertFails(addDoc(collection(db('own'), 'support_requests'), support('own', { message: 'x'.repeat(2001) })));
  await assertFails(addDoc(collection(db('own'), 'support_requests'), support('own', { adminReply: 'done' })));
});
await check('[STORE-4] support: own requests readable; others\' are not; admins see all', async () => {
  await assertSucceeds(getDoc(doc(db('own'), 'support_requests/sOwn')));
  await assertFails(getDoc(doc(db('own2'), 'support_requests/sOwn')));
  await assertSucceeds(getDoc(doc(db('admin1'), 'support_requests/sOwn')));
});
await check('[STORE-4] support: only admins change status / reply', async () => {
  await assertFails(updateDoc(doc(db('own'), 'support_requests/sOwn'), { status: 'closed' }));
  await assertSucceeds(updateDoc(doc(db('admin1'), 'support_requests/sOwn'), { status: 'closed', adminReply: 'done', handledBy: 'admin1' }));
  await assertFails(updateDoc(doc(db('admin1'), 'support_requests/sOwn'), { uid: 'own2' }));
});
await check('[STORE-4] signed-out visitors can\'t file or read support requests', async () => {
  const anon = testEnv.unauthenticatedContext().firestore();
  await assertFails(addDoc(collection(anon, 'support_requests'), support('x')));
  await assertFails(getDoc(doc(anon, 'support_requests/sOwn')));
});

// ═══ Rules budget: the heaviest Phase D writes stay inside the get() limit ══

await check('[rules] a batch (message + conversation update + notification) passes for normal users', async () => {
  const d = db('own');
  const b = writeBatch(d);
  b.set(doc(d, 'conversations/own_provOk/messages/mBatch'), msg('own'));
  b.update(doc(d, 'conversations/own_provOk'), { lastMessage: 'hey', unreadCounts: { own: 0, provOk: 1 } });
  b.set(doc(d, 'notifications/nBatch'), { userId: 'provOk', type: 'newMessage', isRead: false, data: { conversationId: 'own_provOk' } });
  await assertSucceeds(b.commit());
});

console.log(`\n${pass} passed, ${fail} failed`);
if (failures.length) console.log('Failed:', failures.join(', '));
await testEnv.cleanup();
process.exit(fail > 0 ? 1 : 0);
