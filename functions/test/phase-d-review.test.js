// Phase D final review — regression suite for the defects found in the
// targeted security review (see docs/reviews/phase-d-final-review.md). The
// real Cloud Functions against the Firestore + Auth + Storage emulators,
// synthetic users and generated images only. Run with `npm run test:phased-review`.
//
//   R1  bookings under way / awaiting confirmation are kept (flagged), never
//       cancelled or deleted, when a party becomes unavailable
//   R2  suspensions expire cleanly (trustMaintenance); restoration never
//       revives cancelled bookings or listings the provider switched off
//   R3  the Storage claim always mirrors the committed profile (concurrent admins)
//   R4  edited posts are screened; hidden content is redacted + held; admin
//       restore; no duplicate/reopened auto-reports
//   R5  filter bypasses (homoglyphs, spacing, doubled letters) + false positives
//   R6  no push to a user who blocked the sender meanwhile; late client
//       notification copies of hidden messages are scrubbed
//   R7  self-reports closed server-side
//   R8  verification images re-encoded (metadata stripped); undecodable/tiny refused;
//       restricted admins can't view documents
//   R9  migration: exemption cutoff, dry run blocks Auth writes, malformed counts

process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080';
process.env.FIREBASE_AUTH_EMULATOR_HOST = '127.0.0.1:9099';
process.env.FIREBASE_STORAGE_EMULATOR_HOST = '127.0.0.1:9199';
process.env.STORAGE_EMULATOR_HOST = 'http://127.0.0.1:9199';
process.env.GCLOUD_PROJECT = 'demo-petpal';
process.env.MESSAGE_SCRUB_RETRY_MS = '300';
const BUCKET = 'demo-petpal.firebasestorage.app';
process.env.FIREBASE_CONFIG = JSON.stringify({ projectId: 'demo-petpal', storageBucket: BUCKET });
require('./_emulator-guard.cjs').assertEmulatorOnly();

const test = require('firebase-functions-test')({ projectId: 'demo-petpal', storageBucket: BUCKET });
const fns = require('../index.js');
const trust = require('../trust.js');
const moderation = require('../moderation.js');
const migrate = require('../scripts/phase-d-migrate.js');
const admin = require('firebase-admin');
const sharp = require('sharp');

let pass = 0;
let fail = 0;
const failures = [];
function report(name, ok, extra) {
  if (ok) { pass++; console.log('PASS:', name); } else {
    fail++; failures.push(name); console.log('FAIL:', name, extra === undefined ? '' : extra);
  }
}
async function expectError(name, fn, code, reason) {
  try {
    await fn();
    report(name, false, 'expected an error');
  } catch (e) {
    report(name, e.code === code && (!reason || e.details?.reason === reason), `${e.code} ${e.message} ${JSON.stringify(e.details || {})}`);
  }
}

const db = () => admin.firestore();
const bucket = () => admin.storage().bucket(BUCKET);
const DAY = 86_400_000;
const HOUR = 3_600_000;
const ctx = (uid) => ({ auth: { uid, token: { email_verified: true } }, app: { appId: 'test' } });
const data = async (path) => (await db().doc(path).get()).data();
const exists = async (path) => (await db().doc(path).get()).exists;
const claimsOf = async (uid) => (await admin.auth().getUser(uid)).customClaims || {};
const snapOf = (path) => db().doc(path).get();
const notesFor = async (uid) => (await db().collection('notifications').where('userId', '==', uid).get()).docs.map((d) => d.data());
const auditsFor = async (action, targetUid) => (await db().collection('admin_audit')
  .where('action', '==', action).where('targetUid', '==', targetUid).get()).docs.map((d) => d.data());
const ts = (ms) => admin.firestore.Timestamp.fromMillis(ms);
const changeOf = async (path, before) => ({
  before: before ? { exists: true, data: () => before } : { exists: false, data: () => undefined },
  after: await snapOf(path),
});

async function mkUser(uid, profile, { auth = true, emailVerified = false } = {}) {
  if (auth) {
    await admin.auth().createUser({ uid, email: `${uid}@example.test`, password: 'secret123', emailVerified }).catch((e) => {
      if (e.code !== 'auth/uid-already-exists') throw e;
    });
  }
  if (profile) await db().doc(`users/${uid}`).set({ uid, name: `N ${uid}`, ...profile });
}

async function main() {
  const d = db();
  const restrict = test.wrap(fns.setUserRestriction);
  const review = test.wrap(fns.reviewVerificationRequest);
  const restore = test.wrap(fns.restoreModeratedContent);
  const now = Date.now();

  await mkUser('adm', { role: 'admin' }, { emailVerified: true });
  await mkUser('adm2', { role: 'admin' }, { emailVerified: true });

  // ═══ R1: what happens to each booking status ═════════════════════════════
  await mkUser('pv', { role: 'serviceProvider', isVerified: true });
  await mkUser('ow', { role: 'petOwner' });
  const B = (status, extra = {}) => ({ ownerUid: 'ow', providerUid: 'pv', status, ownerName: 'Owner', providerName: 'Prov', ...extra });
  await d.doc('booking_requests/kPending').set(B('pending', { requestedDate: ts(now + 3 * DAY) }));
  await d.doc('booking_requests/kFuture').set(B('accepted', { startDate: ts(now + 2 * DAY), endDate: ts(now + 4 * DAY) }));
  await d.doc('booking_requests/kUnderWay').set(B('accepted', { startDate: ts(now - DAY), endDate: ts(now + DAY) }));
  await d.doc('booking_requests/kAwaiting').set(B('awaitingConfirmation', { requestedDate: ts(now - DAY) }));
  await d.doc('booking_requests/kDone').set(B('completed', { requestedDate: ts(now - 5 * DAY) }));
  await d.doc('booking_requests/kDeclined').set(B('declined'));
  await d.doc('booking_requests/kExpired').set(B('expired'));
  await d.doc('walk_services/lLive').set({ providerUid: 'pv', isActive: true });
  await d.doc('walk_services/lOff').set({ providerUid: 'pv', isActive: false });

  const r1 = await restrict({ targetUid: 'pv', action: 'suspend', days: 3, reasonCode: 'safety' }, ctx('adm'));
  const k = async (id) => data(`booking_requests/${id}`);
  report('R1 pending booking → cancelled by the system', (await k('kPending')).status === 'cancelled' && (await k('kPending')).cancelledBy === 'system');
  report('R1 accepted, not started yet → cancelled by the system', (await k('kFuture')).status === 'cancelled');
  const uw = await k('kUnderWay');
  report('R1 accepted and UNDER WAY → status kept, flagged partyUnavailable (record intact)',
    uw.status === 'accepted' && uw.partyUnavailable === 'provider' && uw.partyUnavailableReason === 'account_suspended' &&
    uw.ownerUid === 'ow' && uw.providerUid === 'pv' && !!uw.startDate, JSON.stringify(uw));
  const aw = await k('kAwaiting');
  report('R1 awaiting confirmation → status kept, flagged (owner can still confirm or dispute)',
    aw.status === 'awaitingConfirmation' && aw.partyUnavailable === 'provider');
  report('R1 completed / declined / expired bookings untouched',
    (await k('kDone')).status === 'completed' && (await k('kDone')).partyUnavailable === undefined &&
    (await k('kDeclined')).status === 'declined' && (await k('kExpired')).status === 'expired');
  report('R1 no booking was deleted', (await d.collection('booking_requests').where('providerUid', '==', 'pv').get()).size === 7);
  const owNotes = (await notesFor('ow')).filter((n) => n.type === 'bookingPartyUnavailable');
  report('R1 the owner is told about each kept booking (reason not disclosed)',
    owNotes.length === 2 && owNotes.every((n) => !n.body.includes('safety') && !n.body.includes('השעיה')), JSON.stringify(owNotes));
  report('R1 side effects reported: 2 cancelled, 2 kept for review',
    r1.sideEffects.provider.bookingsCancelled === 2 && r1.sideEffects.provider.bookingsKeptForReview === 2, JSON.stringify(r1.sideEffects));
  // Idempotent: a second withdrawal doesn't flag or notify again.
  const again = await trust.withdrawProviderActivity('pv', 'account_suspended');
  report('R1 withdrawal is idempotent (no duplicate flags or notifications)',
    again.bookingsCancelled === 0 && again.bookingsKeptForReview === 0 &&
    (await notesFor('ow')).filter((n) => n.type === 'bookingPartyUnavailable').length === 2);
  // The owner can still act on the kept booking under the rules' owner paths — modelled here by the data:
  report('R1 unit: bookingWithdrawal never cancels a started booking or touches closed ones',
    trust.bookingWithdrawal({ status: 'accepted', requestedDate: ts(now - HOUR) }, 'owner', 'x', now).partyUnavailable === 'owner' &&
    trust.bookingWithdrawal({ status: 'accepted' }, 'owner', 'x', now).status === 'cancelled' &&
    trust.bookingWithdrawal({ status: 'completed' }, 'owner', 'x', now) === null &&
    trust.bookingWithdrawal({ status: 'cancelled' }, 'owner', 'x', now) === null &&
    trust.bookingWithdrawal({ status: 'pending', isMock: true }, 'owner', 'x', now) === null);

  // Owner side: provider is told, owner's bookings handled the same way.
  await mkUser('ow2', { role: 'petOwner' });
  await mkUser('pv2', { role: 'serviceProvider', isVerified: true });
  await d.doc('booking_requests/oUnderWay').set({ ownerUid: 'ow2', providerUid: 'pv2', status: 'accepted', requestedDate: ts(now - HOUR), ownerName: 'O2' });
  await d.doc('booking_requests/oPending').set({ ownerUid: 'ow2', providerUid: 'pv2', status: 'pending', requestedDate: ts(now + DAY) });
  await restrict({ targetUid: 'ow2', action: 'ban', reasonCode: 'fraud' }, ctx('adm'));
  report('R1 owner banned: under-way booking kept + flagged, provider notified; pending cancelled',
    (await k('oUnderWay')).status === 'accepted' && (await k('oUnderWay')).partyUnavailable === 'owner' &&
    (await notesFor('pv2')).some((n) => n.type === 'bookingPartyUnavailable') && (await k('oPending')).status === 'cancelled');

  // ═══ R2: lifting / expiry never revives cancelled bookings or switched-off listings ═══
  await restrict({ targetUid: 'pv', action: 'lift' }, ctx('adm'));
  report('R2 lift: the system-hidden listing comes back, the one the provider switched off stays off',
    (await data('walk_services/lLive')).isActive === true && (await data('walk_services/lLive')).deactivatedBySystem === undefined &&
    (await data('walk_services/lOff')).isActive === false);
  report('R2 lift: cancelled bookings stay cancelled (never reactivated)',
    (await k('kPending')).status === 'cancelled' && (await k('kFuture')).status === 'cancelled');

  // Suspension expiry, run by trustMaintenance.
  await mkUser('pvExp', { role: 'serviceProvider', isVerified: true });
  await d.doc('walk_services/eLive').set({ providerUid: 'pvExp', isActive: true });
  await d.doc('walk_services/eOff').set({ providerUid: 'pvExp', isActive: false });
  await restrict({ targetUid: 'pvExp', action: 'suspend', days: 1, reasonCode: 'spam' }, ctx('adm'));
  await mkUser('stillSusp', { role: 'petOwner' });
  await restrict({ targetUid: 'stillSusp', action: 'suspend', days: 30, reasonCode: 'spam' }, ctx('adm'));
  await mkUser('bannedU', { role: 'petOwner' });
  await restrict({ targetUid: 'bannedU', action: 'ban', reasonCode: 'spam' }, ctx('adm'));
  report('R2 a suspended provider\'s listing is hidden meanwhile', (await data('walk_services/eLive')).deactivatedBySystem === true);
  const later = Date.now() + 2 * DAY; // as if two days had passed
  const ex = await trust.expireSuspensions(later);
  const pe = await data('users/pvExp');
  report('R2 expiry: profile active again, restriction record cleared, claim removed',
    pe.isActive === true && pe.suspendedUntil === undefined && pe.restriction === undefined &&
    (await claimsOf('pvExp')).restrictedUntil === undefined, JSON.stringify(pe));
  report('R2 expiry: system-hidden listing restored; switched-off listing stays off',
    (await data('walk_services/eLive')).isActive === true && (await data('walk_services/eOff')).isActive === false);
  report('R2 expiry: a longer suspension and a ban are untouched',
    (await data('users/stillSusp')).isActive === false && (await data('users/bannedU')).isActive === false &&
    (await claimsOf('bannedU')).restrictedUntil === trust.PERMANENT_UNTIL_SECONDS);
  report('R2 expiry: audited as restriction_expired by the system',
    (await auditsFor('restriction_expired', 'pvExp')).some((a) => a.actorUid === 'system' && a.reasonCode === 'spam') && ex.expired >= 1);
  const ex2 = await trust.expireSuspensions(later);
  report('R2 expiry is idempotent', ex2.expired === 0);
  await test.wrap(fns.trustMaintenance)({});
  report('R2 trustMaintenance (scheduled) runs cleanly', true);

  // ═══ R3: concurrent admin decisions — claim mirrors the committed profile ═══
  await mkUser('raceU', { role: 'petOwner' });
  let consistent = true;
  for (let i = 0; i < 4; i++) {
    await Promise.allSettled([
      restrict({ targetUid: 'raceU', action: 'ban', reasonCode: 'spam' }, ctx('adm')),
      restrict({ targetUid: 'raceU', action: 'lift' }, ctx('adm2')),
    ]);
    const prof = await data('users/raceU');
    const claim = (await claimsOf('raceU')).restrictedUntil;
    const expected = trust.restrictionClaimFor(prof);
    if ((claim === undefined ? null : claim) !== expected) consistent = false;
  }
  report('R3 concurrent ban + lift: the Storage claim always matches the committed profile', consistent);

  // ═══ R3b: hourly reconciliation catches an accept that raced the restriction ═══
  await mkUser('pvRace', { role: 'serviceProvider', isVerified: true });
  await mkUser('owRace', { role: 'petOwner' });
  await restrict({ targetUid: 'pvRace', action: 'ban', reasonCode: 'fraud' }, ctx('adm'));
  // As if the provider's accept had committed just after the withdrawal ran:
  await d.doc('booking_requests/raced').set({ ownerUid: 'owRace', providerUid: 'pvRace', status: 'accepted', requestedDate: ts(Date.now() + 2 * DAY) });
  await d.doc('walk_services/racedListing').set({ providerUid: 'pvRace', isActive: true });
  await admin.auth().setCustomUserClaims('pvRace', {}); // and the claim lost in a race
  const rec = await trust.reconcileRestrictedAccounts();
  report('R3b reconciliation: the raced booking is cancelled, the listing hidden, the claim restored',
    (await data('booking_requests/raced')).status === 'cancelled' && (await data('walk_services/racedListing')).deactivatedBySystem === true &&
    (await claimsOf('pvRace')).restrictedUntil === trust.PERMANENT_UNTIL_SECONDS && rec.bookingsCancelled >= 1, JSON.stringify(rec));
  const notesBefore = (await notesFor('owRace')).length;
  const rec2 = await trust.reconcileRestrictedAccounts();
  report('R3b reconciliation is idempotent (nothing cancelled or notified twice)',
    rec2.bookingsCancelled === 0 && rec2.bookingsKeptForReview === 0 && (await notesFor('owRace')).length === notesBefore, JSON.stringify(rec2));

  // ═══ R4: moderation pipeline ═════════════════════════════════════════════
  await mkUser('au', { role: 'petOwner' });
  await mkUser('rd', { role: 'petOwner' });
  await d.doc('posts/ed1').set({ authorUid: 'au', content: 'my dog loves the park', likes: [], commentCount: 0 });
  await test.wrap(fns.onPostWrite)(await changeOf('posts/ed1', null), { params: { postId: 'ed1' } });
  report('R4 a clean new post stays visible', (await data('posts/ed1')).hidden === undefined);
  const beforeEdit = await data('posts/ed1');
  await d.doc('posts/ed1').update({ content: 'edited: go kill yourself' });
  await test.wrap(fns.onPostWrite)(await changeOf('posts/ed1', beforeEdit), { params: { postId: 'ed1' } });
  const ed = await data('posts/ed1');
  report('R4 EDITING a clean post into offensive text is caught (hidden + redacted)',
    ed.hidden === true && ed.content === moderation.HIDDEN_PLACEHOLDER, JSON.stringify(ed));
  const hold = await data('moderation_holds/post_ed1');
  report('R4 the original text is held for admins (moderation_holds), with the author',
    hold && hold.original.content === 'edited: go kill yourself' && hold.authorUid === 'au' && hold.path === 'posts/ed1');
  report('R4 one automatic report filed', (await data('reports/auto_post_ed1')).status === 'open');
  // Redelivered trigger: no second report, no reopening.
  await d.doc('reports/auto_post_ed1').update({ status: 'resolved' });
  await moderation.screenNewContent({ ref: d.doc('posts/ed1'), text: 'go kill yourself', type: 'post', targetId: 'ed1', authorUid: 'au' });
  report('R4 a redelivered screening never reopens a settled auto-report or loses the held text',
    (await data('reports/auto_post_ed1')).status === 'resolved' &&
    (await data('moderation_holds/post_ed1')).original.content === 'edited: go kill yourself');
  await d.doc('reports/auto_post_ed1').update({ status: 'open' });
  // A likes-only change is not re-screened.
  const likeBefore = await data('posts/ed1');
  await d.doc('posts/ed1').update({ likes: ['rd'] });
  await test.wrap(fns.onPostWrite)(await changeOf('posts/ed1', likeBefore), { params: { postId: 'ed1' } });
  report('R4 a likes-only update is not screened again', (await data('posts/ed1')).likes.length === 1);
  // Admin restore of a false positive.
  await expectError('R4 restore: non-admins are refused', () => restore({ type: 'post', targetId: 'ed1' }, ctx('rd')), 'permission-denied');
  await expectError('R4 restore: bad arguments refused', () => restore({ type: 'user', targetId: 'ed1' }, ctx('adm')), 'invalid-argument');
  const beforeRestore = await data('posts/ed1');
  const rs = await restore({ type: 'post', targetId: 'ed1' }, ctx('adm'));
  const restored = await data('posts/ed1');
  report('R4 restore: original text back, hidden cleared, hold removed, auto-report dismissed, audited',
    rs.restored === true && restored.hidden === false && restored.content === 'edited: go kill yourself' &&
    restored.moderation.restored === true && !(await exists('moderation_holds/post_ed1')) &&
    (await data('reports/auto_post_ed1')).status === 'dismissed' &&
    (await auditsFor('restore_moderated_content', 'au')).length === 1, JSON.stringify(restored));
  await test.wrap(fns.onPostWrite)(await changeOf('posts/ed1', beforeRestore), { params: { postId: 'ed1' } });
  report('R4 the restore write itself is not re-screened', (await data('posts/ed1')).hidden === false);
  const beforeReEdit = await data('posts/ed1');
  await d.doc('posts/ed1').update({ content: 'new text: fuck you' });
  await test.wrap(fns.onPostWrite)(await changeOf('posts/ed1', beforeReEdit), { params: { postId: 'ed1' } });
  report('R4 a later offensive edit by the author is hidden again', (await data('posts/ed1')).hidden === true);
  const rs2 = await restore({ type: 'post', targetId: 'nothing-held' }, ctx('adm'));
  report('R4 restore of content with no hold is a safe no-op', rs2.restored === false && rs2.reason === 'no_hold');
  // Comments are redacted too.
  await d.doc('posts/ed2').set({ authorUid: 'au', content: 'clean', likes: [], commentCount: 0 });
  await d.doc('posts/ed2/comments/cc1').set({ authorUid: 'rd', text: 'את זונה' });
  await test.wrap(fns.onCommentCreate)(await snapOf('posts/ed2/comments/cc1'), { params: { postId: 'ed2', commentId: 'cc1' } });
  const cc = await data('posts/ed2/comments/cc1');
  report('R4 comments: hidden + redacted (older app builds that ignore `hidden` show only the placeholder)',
    cc.hidden === true && cc.text === moderation.HIDDEN_PLACEHOLDER && (await data('moderation_holds/comment_cc1')).original.text === 'את זונה');

  // ═══ R5: filter bypasses and false positives ═════════════════════════════
  const hit = (t) => moderation.findBlockedTerms(t).length > 0;
  report('R5 Cyrillic look-alike letters are caught ("fu\u0441k" with Cyrillic \u0441)', hit('fu\u0441k you'));
  report('R5 Greek look-alike letters are caught', hit('\u03BA\u03B9ke'.replace('\u03BA', 'k')) || hit('sl\u03C5t'));
  report('R5 spaced-out letters are caught ("f u c k", "f.u.c.k", "ז ו נ ה")', hit('f u c k') && hit('f.u.c.k') && hit('ז ו נ ה'));
  report('R5 doubled letters are caught ("fuuck")', hit('fuuck') && hit('fuuuuck'));
  report('R5 full-width letters are caught (NFKC)', hit('\uFF46\uFF55\uFF43\uFF4B'));
  report('R5 zero-width/soft-hyphen splitting is caught', hit('fu\u200Bck') && hit('fu\u00ADck'));
  report('R5 no false positive: "Niger", "class assessment", "מזונה של החתולה" ("her food")',
    !hit('I visited Niger') && !hit('class assessment') && !hit('מזונה של החתולה') && !hit('ממש מזונה טעים'));
  report('R5 Hebrew prefixed forms still caught ("הזונה", "ותזדיין")', hit('הזונה') && hit('ותזדיין'));

  // ═══ R6: block races and late notification copies ════════════════════════
  const sent = [];
  // admin.messaging is a getter: replace it with a recording stub (no network).
  const ownDesc = Object.getOwnPropertyDescriptor(admin, 'messaging');
  Object.defineProperty(admin, 'messaging', {
    configurable: true,
    value: () => ({ sendEachForMulticast: async (m) => { sent.push(m); return { responses: m.tokens.map(() => ({ success: true })) }; } }),
  });
  try {
    await mkUser('sx', { role: 'petOwner' });
    await mkUser('rx', { role: 'petOwner' });
    await d.doc('users/rx/private/account').set({ fcmTokens: ['tok-rx'] });
    await d.doc('conversations/rx_sx').set({ participants: ['rx', 'sx'] });
    await d.doc('conversations/rx_sx/messages/q1').set({ senderId: 'sx', text: 'hi there', senderName: 'S' });
    await test.wrap(fns.onMessageCreate)(await snapOf('conversations/rx_sx/messages/q1'), { params: { conversationId: 'rx_sx', messageId: 'q1' } });
    report('R6 control: an ordinary message is pushed', sent.length === 1);
    await d.doc('conversations/rx_sx/messages/q2').set({ senderId: 'sx', text: 'are you there', senderName: 'S' });
    await d.doc('users/rx/blocked/sx').set({ blockedUid: 'sx' }); // block lands before the trigger runs
    await test.wrap(fns.onMessageCreate)(await snapOf('conversations/rx_sx/messages/q2'), { params: { conversationId: 'rx_sx', messageId: 'q2' } });
    report('R6 a block made between the write and the trigger → no push', sent.length === 1);
    await d.doc('users/rx/blocked/sx').delete();

    await d.doc('conversations/rx_sx/messages/q3').set({ senderId: 'sx', text: 'אני אהרוג אותך', senderName: 'S' });
    const run = test.wrap(fns.onMessageCreate)(await snapOf('conversations/rx_sx/messages/q3'), { params: { conversationId: 'rx_sx', messageId: 'q3' } });
    // The sending client's copies land AFTER the first scrub pass.
    await new Promise((r) => setTimeout(r, 120));
    await d.doc('notifications/late1').set({ userId: 'rx', type: 'newMessage', body: 'אני אהרוג אותך', data: { conversationId: 'rx_sx' } });
    await d.doc('conversations/rx_sx').update({ lastMessage: 'אני אהרוג אותך' });
    await run;
    report('R6 a late client notification/preview of a hidden message is scrubbed by the second pass',
      !(await exists('notifications/late1')) && (await data('conversations/rx_sx')).lastMessage === moderation.HIDDEN_PLACEHOLDER);
    report('R6 hidden messages are never pushed', sent.length === 1);
  } finally {
    if (ownDesc) Object.defineProperty(admin, 'messaging', ownDesc); else delete admin.messaging;
  }

  // ═══ R7: self-reports ════════════════════════════════════════════════════
  await d.doc('posts/own1').set({ authorUid: 'rd', content: 'mine', likes: [], commentCount: 0 });
  await d.doc('reports/post_own1_rd').set({ type: 'post', targetId: 'own1', reporterId: 'rd', reason: 'x', status: 'open', createdAt: ts(now) });
  await test.wrap(fns.onReportCreate)(await snapOf('reports/post_own1_rd'), { params: { reportId: 'post_own1_rd' } });
  const sr = await data('reports/post_own1_rd');
  report('R7 a report on your own content (reportedUid left out) is closed as a self-report',
    sr.status === 'dismissed' && sr.selfReport === true, JSON.stringify(sr));
  await d.doc('reports/post_own1_au').set({ type: 'post', targetId: 'own1', reporterId: 'au', reason: 'x', status: 'open', createdAt: ts(now) });
  await test.wrap(fns.onReportCreate)(await snapOf('reports/post_own1_au'), { params: { reportId: 'post_own1_au' } });
  const or = await data('reports/post_own1_au');
  report('R7 a genuine report stays open and records the author for admins', or.status === 'open' && or.reportedUid === 'rd');

  // ═══ R8: verification images ═════════════════════════════════════════════
  const submit = test.wrap(fns.submitProviderVerification);
  const withGps = await sharp({ create: { width: 800, height: 500, channels: 3, background: '#808080' } })
    .withMetadata({ exif: { IFD0: { Make: 'SyntheticCam', Model: 'Test', Copyright: 'synthetic' } } })
    .jpeg().toBuffer();
  const inMeta = await sharp(withGps).metadata();
  await mkUser('pvImg', { role: 'serviceProvider', isVerified: false });
  await submit({ idImage: withGps.toString('base64'), selfieImage: withGps.toString('base64') }, ctx('pvImg'));
  const [stored] = await bucket().file('id_photos/pvImg').download();
  const outMeta = await sharp(stored).metadata();
  report('R8 stored ID photo is a re-encoded JPEG with NO EXIF metadata (input had EXIF)',
    !!inMeta.exif && !outMeta.exif && outMeta.format === 'jpeg', JSON.stringify({ in: !!inMeta.exif, out: !!outMeta.exif }));
  await mkUser('pvBad', { role: 'serviceProvider', isVerified: false });
  const truncated = withGps.subarray(0, Math.floor(withGps.length / 3));
  await expectError('R8 a truncated/undecodable JPEG (valid magic bytes) is refused',
    () => submit({ idImage: truncated.toString('base64'), selfieImage: withGps.toString('base64') }, ctx('pvBad')), 'invalid-argument', 'image_type');
  const tiny = await sharp({ create: { width: 60, height: 60, channels: 3, background: '#000' } }).png().toBuffer();
  await mkUser('pvTiny', { role: 'serviceProvider', isVerified: false });
  await expectError('R8 an image too small to show a document is refused',
    () => submit({ idImage: tiny.toString('base64'), selfieImage: withGps.toString('base64') }, ctx('pvTiny')), 'invalid-argument', 'image_type');
  report('R8 refused submissions store no files',
    !(await bucket().file('id_photos/pvBad').exists())[0] && !(await bucket().file('id_photos/pvTiny').exists())[0]);
  const viewReq = (await d.collection('verification_requests').where('userId', '==', 'pvImg').get()).docs[0].id;
  const view = test.wrap(fns.getVerificationImage);
  const v = await view({ requestId: viewReq, kind: 'id' }, ctx('adm'));
  report('R8 an admin can still view it (audited)', v.contentType === 'image/jpeg' && (await auditsFor('view_verification_document', 'pvImg')).length === 1);
  await d.doc('users/adm2').update({ isActive: false, suspendedUntil: null });
  await expectError('R8 a restricted admin can\'t view verification documents',
    () => view({ requestId: viewReq, kind: 'id' }, ctx('adm2')), 'permission-denied');
  await d.doc('users/adm2').update({ isActive: true });
  await review({ requestId: viewReq, decision: 'reject', notes: 'blurry' }, ctx('adm'));
  for (const u of (await d.collection('usage_limits').get()).docs) if (u.id.startsWith('pvImg__')) await u.ref.delete();
  const resub = await submit({ idImage: withGps.toString('base64'), selfieImage: withGps.toString('base64') }, ctx('pvImg'));
  const files = (await bucket().getFiles({ prefix: 'id_photos/pvImg' }))[0];
  report('R8 resubmission after rejection works and overwrites in place (no duplicate files)',
    !!resub.requestId && files.length === 1);

  // ═══ R9: migration ═══════════════════════════════════════════════════════
  await mkUser('mOld', { role: 'petOwner' });
  // Auth creation times have 1-second resolution: leave a clear gap each side.
  await new Promise((r) => setTimeout(r, 1500));
  const cutoff = new Date().toISOString(); // every account above was created before this
  await new Promise((r) => setTimeout(r, 1500));
  await mkUser('mNew', { role: 'petOwner' }); // signed up after the cutoff
  await mkUser('mLegacy', { role: 'petOwner', isActive: false });
  await mkUser('mBad', { role: 'petOwner', isActive: 'no', restriction: { kind: 'x' } });
  await d.doc('users/mBad').update({ isActive: true });
  await d.doc('users/mBad').update({ suspendedUntil: 'tomorrow' });
  let noCutoff = null;
  try { await migrate.run(['--project', 'demo-petpal', '--apply']); } catch (e) { noCutoff = e; }
  report('R9 --apply without an explicit exemption cutoff is refused', !!noCutoff && (await data('users/mOld')).emailVerificationExempt === undefined);
  const dry = await migrate.run(['--project', 'demo-petpal']);
  report('R9 dry run: no Firestore writes and NO Auth writes (legacy claim not set)',
    (await data('users/mLegacy')).restriction === undefined && (await claimsOf('mLegacy')).restrictedUntil === undefined &&
    dry.errors === 0 && dry.ops.expectedAuthWrites >= 1, JSON.stringify(dry.ops));
  report('R9 dry run reports malformed records (aggregate counts only)',
    dry.malformed.restrictionRecordOnActiveAccount >= 1 && dry.malformed.suspendedUntilNotTimestamp >= 1, JSON.stringify(dry.malformed));
  report('R9 dry run breaks down open bookings with ineligible providers',
    typeof dry.providerActivity.ofWhichNotStarted === 'number' && typeof dry.providerActivity.ofWhichUnderWayOrAwaitingConfirmation === 'number');
  const out = JSON.stringify(dry);
  report('R9 output contains no uids or emails', !out.includes('mOld') && !out.includes('@example.test') && !out.includes('mLegacy'));
  const applied = await migrate.run(['--project', 'demo-petpal', '--apply', '--created-before', cutoff]);
  report('R9 accounts created BEFORE the cutoff are exempted; one created after is NOT',
    (await data('users/mOld')).emailVerificationExempt === true && (await data('users/mNew')).emailVerificationExempt === undefined &&
    applied.users.notExemptedCreatedAfterCutoff >= 1, JSON.stringify(applied.users));
  report('R9 apply: legacy deactivation recorded + claim mirrors the profile',
    (await data('users/mLegacy')).restriction.by === 'migration' && (await claimsOf('mLegacy')).restrictedUntil === trust.PERMANENT_UNTIL_SECONDS);
  const re = await migrate.run(['--project', 'demo-petpal', '--apply', '--created-before', cutoff]);
  report('R9 re-run (resume) is idempotent', re.users.exempted === 0 && re.users.legacyRestrictionsMigrated === 0 && re.errors === 0, JSON.stringify(re.users));
  // A reconciliation pass with a later cutoff picks up the gap sign-up.
  const recon = await migrate.run(['--project', 'demo-petpal', '--apply', '--created-before', new Date(Date.now() + 60_000).toISOString()]);
  report('R9 reconciliation pass (later cutoff) exempts the account created in between',
    (await data('users/mNew')).emailVerificationExempt === true && recon.users.exempted >= 1);

  console.log(`\n${pass} passed, ${fail} failed`);
  if (failures.length) console.log('Failed:', failures.join(', '));
  test.cleanup();
  process.exit(fail > 0 ? 1 : 0);
}

main().catch((e) => { console.error('Suite crashed:', e); process.exit(1); });
