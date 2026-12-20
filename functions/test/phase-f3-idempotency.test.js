// Phase F-3: duplicate, concurrent, out-of-order and interrupted event
// delivery. The real handlers run in-process (firebase-functions-test)
// against the Firestore, Auth and Storage emulators, with real snapshots read back from
// the emulator (they carry the write's commit time, which the logical event
// keys are built from). FCM and Gemini are replaced by counting fakes: no
// push is sent and no paid AI call is made. Run with `npm run test:f3`.

process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080';
process.env.FIREBASE_AUTH_EMULATOR_HOST = '127.0.0.1:9099';
process.env.FIREBASE_STORAGE_EMULATOR_HOST = '127.0.0.1:9199';
process.env.STORAGE_EMULATOR_HOST = 'http://127.0.0.1:9199';
process.env.GCLOUD_PROJECT = 'demo-petpal';
process.env.MESSAGE_SCRUB_RETRY_MS = '20';
const BUCKET = 'demo-petpal.firebasestorage.app';
process.env.FIREBASE_CONFIG = JSON.stringify({ projectId: 'demo-petpal', storageBucket: BUCKET });
require('./_emulator-guard.cjs').assertEmulatorOnly();

const test = require('firebase-functions-test')({ projectId: 'demo-petpal', storageBucket: BUCKET });
const fns = require('../index.js');
const events = require('../events.js');
const idem = require('../idempotency.js');
const moderation = require('../moderation.js');
const protections = require('../protections.js');
const fb = require('../firebase');
const { onDocumentCreated, onDocumentUpdated, onDocumentWritten } = require('firebase-functions/v2/firestore');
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
  try { await fn(); report(name, false, 'expected an error'); } catch (e) {
    report(name, e.code === code && (!reason || e.details?.reason === reason), `${e.code} ${e.message} ${JSON.stringify(e.details || {})}`);
  }
}

const db = () => fb.db();
const DAY = 86_400_000;
const data = async (path) => (await db().doc(path).get()).data();
const snapOf = (path) => db().doc(path).get();
const ctx = (uid) => ({ auth: { uid, token: { email_verified: true } }, app: { appId: 'test' } });
let eventSeq = 0;
const v1ctx = (params) => ({ params, eventId: `v1-${++eventSeq}` });
const notesFor = async (userId, type) =>
  (await db().collection('notifications').where('userId', '==', userId).where('type', '==', type).get()).docs;
const ledgerCount = async () => (await db().collection(idem.LEDGER).count().get()).data().count;
async function mkUser(uid, profile) {
  await fb.auth().createUser({ uid, email: `${uid}@example.test`, password: 'secret123', emailVerified: true })
    .catch((e) => { if (e.code !== 'auth/uid-already-exists') throw e; });
  if (profile) await db().doc(`users/${uid}`).set({ uid, name: `N ${uid}`, ...profile });
}
/** Writes, then returns the change exactly as a trigger would see it (real snapshots). */
async function changeOf(path, update) {
  const before = await snapOf(path);
  await db().doc(path).update(update);
  const after = await snapOf(path);
  return test.makeChange(before, after);
}

// ── Gen 2 wrappers around the SAME handlers (not deployed; F-5 shape) ────────
// Each delivery gets its own CloudEvent id, different from the 1st-gen one.
const v2 = {
  bookingCreated: onDocumentCreated('booking_requests/{bookingId}',
    (e) => events.bookingCreated(e.data, { params: e.params, eventId: e.id })),
  bookingStatus: onDocumentUpdated('booking_requests/{bookingId}',
    (e) => events.bookingStatusChanged(e.data, { params: e.params, eventId: e.id })),
  review: onDocumentWritten('reviews/{reviewId}',
    (e) => events.reviewWritten(e.data, { params: e.params, eventId: e.id })),
  message: onDocumentCreated('conversations/{conversationId}/messages/{messageId}',
    (e) => events.messageCreated(e.data, { params: e.params, eventId: e.id })),
};
const v2event = (dataObj, params) => ({ id: `v2-${++eventSeq}`, specversion: '1.0', type: 'google.cloud.firestore.document.v1.x', data: dataObj, params });

// ── Fakes: FCM and fetch (Gemini + Storage images) ───────────────────────────
let pushes = [];
let pushFailuresLeft = 0;
let pushDelayMs = 0;
fb.overrideForTests('messaging', () => ({
  sendEachForMulticast: async (m) => {
    if (pushDelayMs) await new Promise((r) => setTimeout(r, pushDelayMs));
    if (pushFailuresLeft > 0) { pushFailuresLeft--; throw Object.assign(new Error('FCM unavailable'), { code: 'messaging/internal-error' }); }
    pushes.push(m);
    return { successCount: m.tokens.length, responses: m.tokens.map(() => ({ success: true })) };
  },
}));
let JPEG;
let fetches = [];
global.fetch = async (url, opts = {}) => {
  const u = String(url);
  fetches.push(u);
  if (u.includes(':embedContent')) return new Response(JSON.stringify({ embedding: { values: [0.1, 0.2, 0.3] } }), { status: 200 });
  if (u.includes(':generateContent')) {
    await new Promise((r) => setTimeout(r, 150)); // long enough for concurrent duplicates to overlap
    const text = JSON.stringify({ confidence: 81, reason: 'דומה', comparisonTable: [], severity: 2, category: 'ספאם', action: 'dismiss', rationale: 'קצר' });
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] }), { status: 200 });
  }
  if (u.startsWith('https://firebasestorage.googleapis.com/')) {
    return new Response(JPEG, { status: 200, headers: { 'content-length': String(JPEG.length), 'content-type': 'image/jpeg' } });
  }
  throw new Error(`unexpected fetch to ${u}`);
};
const generateCalls = () => fetches.filter((u) => u.includes(':generateContent')).length;
const img = (path) => `https://firebasestorage.googleapis.com/v0/b/${BUCKET}/o/${encodeURIComponent(path)}?alt=media&token=t`;
async function usage(uid, op) {
  const day = new Date().toISOString().slice(0, 10);
  return (await data(`usage_limits/${uid}__${day}`))?.ops?.[op]?.count || 0;
}

async function main() {
  JPEG = await sharp({ create: { width: 320, height: 240, channels: 3, background: '#a07050' } }).jpeg().toBuffer();
  process.env.GEMINI_API_KEY = 'test-secret-key';
  const d = db();
  const onBookingCreate = test.wrap(fns.onBookingCreate);
  const onStatus = test.wrap(fns.onBookingStatusChange);
  const onReview = test.wrap(fns.onReviewWrite);
  const onMessage = test.wrap(fns.onMessageCreate);

  await mkUser('own1', { role: 'petOwner', emailVerificationExempt: true });
  await mkUser('prv1', { role: 'serviceProvider', isVerified: true });
  await mkUser('prv2', { role: 'serviceProvider', isVerified: true });
  await mkUser('prv3', { role: 'serviceProvider', isVerified: true });
  await mkUser('admF3', { role: 'admin' });

  // ═══ 1. Logical keys ══════════════════════════════════════════════════════
  await d.doc('booking_requests/k1').set({ ownerUid: 'own1', providerUid: 'prv1', status: 'pending' });
  const k1 = await snapOf('booking_requests/k1');
  report('key: same write → same key regardless of the delivery event id',
    idem.docEventKey('x', k1, 'evA') === idem.docEventKey('x', k1, 'evB'));
  await d.doc('booking_requests/k1').update({ note: 'changed' });
  report('key: a later write of the same document → a different key',
    idem.docEventKey('x', k1) !== idem.docEventKey('x', await snapOf('booking_requests/k1')));

  // ═══ 2. Booking created: repeated, concurrent, 1st + 2nd gen ═════════════
  await d.doc('booking_requests/b1').set({ ownerUid: 'own1', ownerName: 'אורי', providerUid: 'prv1', status: 'pending' });
  const b1 = await snapOf('booking_requests/b1');
  await onBookingCreate(b1, v1ctx({ bookingId: 'b1' }));
  await onBookingCreate(b1, v1ctx({ bookingId: 'b1' }));
  await Promise.all(Array.from({ length: 5 }, () => onBookingCreate(b1, v1ctx({ bookingId: 'b1' }))));
  await v2.bookingCreated.run(v2event(b1, { bookingId: 'b1' }));
  const newNotes = await notesFor('prv1', 'bookingNew');
  report('booking created ×8 (repeated, 5 concurrent, one via a 2nd-gen wrapper) → exactly 1 notification',
    newNotes.length === 1, newNotes.length);
  report('…the notification keeps the app schema (Hebrew text, unread, bookingId, Timestamp createdAt)',
    newNotes[0] && newNotes[0].data().title === 'בקשת הזמנה חדשה' && newNotes[0].data().isRead === false &&
    newNotes[0].data().data.bookingId === 'b1' && typeof newNotes[0].data().createdAt.toMillis === 'function');
  report('…createdAt is the time of the booking write, not of the (late) delivery',
    newNotes[0] && newNotes[0].data().createdAt.toMillis() === b1.updateTime.toMillis());
  await newNotes[0].ref.delete(); // the user dismissed it
  await onBookingCreate(b1, v1ctx({ bookingId: 'b1' }));
  report('a duplicate after the user deleted the notification does not bring it back',
    (await notesFor('prv1', 'bookingNew')).length === 0);

  // ═══ 3. Status change: C2 auto-decline, duplicates, races, out of order ═══
  const day = (n) => fb.Timestamp.fromMillis(Date.UTC(2031, 0, n));
  const walk = (id, n, time, extra = {}) => d.doc(`booking_requests/${id}`).set({
    ownerUid: 'own1', ownerName: 'אורי', providerUid: 'prv1', providerName: 'פרי', serviceType: 'walk',
    requestedDate: day(n), preferredTime: time, status: 'pending', ...extra });
  await walk('acc', 10, '10:00');
  await walk('clashA', 10, '10:30', { providerUid: 'prv2' });
  await walk('clashB', 10, '11:00', { providerUid: 'prv3' });
  await walk('farTime', 10, '18:00', { providerUid: 'prv2' });
  await walk('otherDay', 12, '10:00', { providerUid: 'prv3' });
  const accChange = await changeOf('booking_requests/acc', { status: 'accepted' });
  await Promise.all([
    onStatus(accChange, v1ctx({ bookingId: 'acc' })),
    onStatus(accChange, v1ctx({ bookingId: 'acc' })),
    v2.bookingStatus.run(v2event(accChange, { bookingId: 'acc' })),
  ]);
  await onStatus(accChange, v1ctx({ bookingId: 'acc' }));
  const st = async (id) => (await data(`booking_requests/${id}`)).status;
  report('accept ×4 (concurrent, 1st + 2nd gen, repeated): overlapping requests declined, others untouched',
    await st('clashA') === 'declined' && await st('clashB') === 'declined' &&
    await st('farTime') === 'pending' && await st('otherDay') === 'pending');
  report('…exactly one "accepted" notification for the owner', (await notesFor('own1', 'bookingAccepted')).length === 1);

  // The auto-declines are writes of their own; each one's event notifies both sides once.
  const declinedSnapAfter = await snapOf('booking_requests/clashA');
  const declinedChange = test.makeChange(
    test.firestore.makeDocumentSnapshot({ ...declinedSnapAfter.data(), status: 'pending', autoDeclined: false }, 'booking_requests/clashA'),
    declinedSnapAfter);
  await Promise.all([1, 2, 3].map(() => onStatus(declinedChange, v1ctx({ bookingId: 'clashA' }))));
  report('auto-decline event ×3 → one "overlap cancelled" notification each for owner and provider',
    (await notesFor('own1', 'bookingCancelled')).length === 1 && (await notesFor('prv2', 'bookingCancelled')).length === 1);

  // A pending request its provider accepts at the same moment is never overwritten.
  await walk('acc2', 20, '09:00');
  await walk('race', 20, '09:15', { providerUid: 'prv2' });
  const acc2Change = await changeOf('booking_requests/acc2', { status: 'accepted' });
  await d.doc('booking_requests/race').update({ status: 'accepted' }); // provider accepted first
  await onStatus(acc2Change, v1ctx({ bookingId: 'acc2' }));
  report('race: a request its provider accepted meanwhile is not declined', await st('race') === 'accepted');

  // Out of order: the accept event arrives after the booking was already cancelled.
  await walk('acc3', 25, '09:00');
  await walk('stale', 25, '09:30', { providerUid: 'prv3' });
  const acceptEv = await changeOf('booking_requests/acc3', { status: 'accepted' });
  const cancelEv = await changeOf('booking_requests/acc3', { status: 'cancelled', cancelledBy: 'owner' });
  await onStatus(cancelEv, v1ctx({ bookingId: 'acc3' }));
  await onStatus(acceptEv, v1ctx({ bookingId: 'acc3' }));
  await onStatus(cancelEv, v1ctx({ bookingId: 'acc3' }));
  report('out of order: a stale accept (booking cancelled since) declines nothing', await st('stale') === 'pending');
  const acc3Notes = (await d.collection('notifications').where('data.bookingId', '==', 'acc3').get()).docs.map((x) => x.data());
  report('out of order: both moves notified exactly once, ordered by when they happened',
    acc3Notes.length === 2 &&
    acc3Notes.find((n) => n.type === 'bookingAccepted').createdAt.toMillis() <
      acc3Notes.find((n) => n.type === 'bookingCancelled').createdAt.toMillis());

  // ═══ 4. Failures before / after the transaction ══════════════════════════
  let applied = 0;
  await idem.runOnce('test:fail-before', async (tx) => {
    tx.set(d.doc('f3_effects/one'), { v: 1 });
    throw new Error('crash before commit');
  }).catch(() => {});
  report('failure before commit: neither the effect nor the ledger record is written',
    !(await snapOf('f3_effects/one')).exists && !(await idem._ledgerRef('test:fail-before').get()).exists);
  const r1 = await idem.runOnce('test:fail-before', async (tx) => { applied++; tx.set(d.doc('f3_effects/one'), { v: 1 }); });
  report('…the redelivery then applies it once', !r1.duplicate && applied === 1 && (await snapOf('f3_effects/one')).exists);
  const r2 = await idem.runOnce('test:fail-before', async () => { applied++; });
  report('failure after commit (crash before acking, event redelivered): no second effect', r2.duplicate && applied === 1);

  // ═══ 5. Reviews: counters under duplicates, concurrency, order ═══════════
  await mkUser('prvR', { role: 'serviceProvider', isVerified: true });
  await d.doc('walk_services/wsR').set({ providerUid: 'prvR', rating: 0, reviewCount: 0 });
  await d.doc('reviews/rv1').set({ providerId: 'prvR', rating: 4, bookingId: 'bkR1' });
  const rv1Create = test.makeChange({ exists: false, data: () => undefined, ref: d.doc('reviews/rv1') }, await snapOf('reviews/rv1'));
  await Promise.all([
    onReview(rv1Create, v1ctx({ reviewId: 'rv1' })), onReview(rv1Create, v1ctx({ reviewId: 'rv1' })),
    v2.review.run(v2event(rv1Create, { reviewId: 'rv1' })),
  ]);
  await onReview(rv1Create, v1ctx({ reviewId: 'rv1' }));
  let pR = await data('users/prvR');
  report('review created ×4 (concurrent, 1st + 2nd gen) → count 1, average 4, listing in step',
    pR.reviewCount === 1 && pR.ratingAverage === 4 && (await data('walk_services/wsR')).reviewCount === 1);
  report('…one "new review" notification', (await notesFor('prvR', 'newReview')).length === 1);

  // Out of order: rating edit 5→2 processed before its own review's create.
  await d.doc('reviews/rv2').set({ providerId: 'prvR', rating: 5, bookingId: 'bkR2' });
  const rv2Create = test.makeChange({ exists: false, data: () => undefined, ref: d.doc('reviews/rv2') }, await snapOf('reviews/rv2'));
  const rv2Edit = await changeOf('reviews/rv2', { rating: 2 });
  await onReview(rv2Edit, v1ctx({ reviewId: 'rv2' }));
  await onReview(rv2Create, v1ctx({ reviewId: 'rv2' }));
  await onReview(rv2Edit, v1ctx({ reviewId: 'rv2' }));
  pR = await data('users/prvR');
  report('out of order: edit before create, plus a repeat → count 2, average (4+2)/2 = 3',
    pR.reviewCount === 2 && Math.abs(pR.ratingAverage - 3) < 1e-9 && pR.ratingSum === 6, JSON.stringify(pR));

  // Providers aggregated before F-3 (no ratingSum) continue from average × count.
  await mkUser('prvL', { role: 'serviceProvider', isVerified: true, ratingAverage: 4.5, reviewCount: 2 });
  await d.doc('reviews/rvL').set({ providerId: 'prvL', rating: 3 });
  await onReview(test.makeChange({ exists: false, data: () => undefined, ref: d.doc('reviews/rvL') }, await snapOf('reviews/rvL')), v1ctx({ reviewId: 'rvL' }));
  const pL = await data('users/prvL');
  report('legacy aggregate (4.5 × 2) + a 3 → count 3, average 4', pL.reviewCount === 3 && Math.abs(pL.ratingAverage - 4) < 1e-9);

  // ═══ 6. Chat push: concurrent, failing, interrupted, 1st + 2nd gen ═══════
  await mkUser('chA', { role: 'petOwner' });
  await mkUser('chB', { role: 'petOwner' });
  await d.doc('users/chB/private/account').set({ fcmTokens: ['tokB1', 'tokB2'] });
  await d.doc('conversations/cA_cB').set({ participants: ['chA', 'chB'] });
  const msg = async (id, text = 'שלום, מה שלומך?') => {
    await d.doc(`conversations/cA_cB/messages/${id}`).set({ senderId: 'chA', senderName: 'א', text });
    return snapOf(`conversations/cA_cB/messages/${id}`);
  };
  const mp = (id) => ({ conversationId: 'cA_cB', messageId: id });

  pushes = [];
  pushDelayMs = 200;
  const m1 = await msg('m1');
  await Promise.all([onMessage(m1, v1ctx(mp('m1'))), onMessage(m1, v1ctx(mp('m1'))), onMessage(m1, v1ctx(mp('m1'))),
    v2.message.run(v2event(m1, mp('m1')))]);
  pushDelayMs = 0;
  await onMessage(m1, v1ctx(mp('m1')));
  report('message ×5 (4 concurrent incl. 2nd gen, 1 late repeat) → one push', pushes.length === 1, pushes.length);
  report('…carrying the message id as Android tag and APNs collapse id (a repeat would replace, not stack)',
    pushes[0] && pushes[0].android.notification.tag === 'm1' && pushes[0].apns.headers['apns-collapse-id'] === 'm1');

  pushes = [];
  pushFailuresLeft = 1;
  const m2 = await msg('m2');
  await expectError('FCM failure during delivery surfaces as a function error',
    () => onMessage(m2, v1ctx(mp('m2'))), 'messaging/internal-error');
  await onMessage(m2, v1ctx(mp('m2')));
  await onMessage(m2, v1ctx(mp('m2')));
  report('…the lease is released, so the redelivery sends it — once', pushes.length === 1, pushes.length);

  pushes = [];
  const m3 = await msg('m3');
  const k3 = idem.docEventKey('chat_push', m3);
  await idem.claimLease(k3, { leaseMs: 60_000 }); // another instance is sending right now
  await onMessage(m3, v1ctx(mp('m3')));
  report('a delivery while another holds a live lease skips (no concurrent double send)', pushes.length === 0);
  const m4 = await msg('m4');
  await idem.claimLease(idem.docEventKey('chat_push', m4), { leaseMs: 60_000, now: Date.now() - 120_000 }); // crashed holder
  await onMessage(m4, v1ctx(mp('m4')));
  report('recovery: a crashed holder\'s expired lease is taken over and the push is sent', pushes.length === 1);

  // ═══ 7. Moderation: a restored item is not hidden again by a late duplicate ═
  await d.doc('posts/pM').set({ authorUid: 'chA', content: 'פוסט', commentCount: 0 });
  await d.doc('posts/pM/comments/cm1').set({ authorUid: 'chA', text: 'אתה בן זונה' });
  const cm1 = await snapOf('posts/pM/comments/cm1');
  const onComment = test.wrap(fns.onCommentCreate);
  await onComment(cm1, v1ctx({ postId: 'pM', commentId: 'cm1' }));
  const hidden = (await data('posts/pM/comments/cm1')).hidden === true;
  await moderation.restoreHeldContent({ actorUid: 'admF3', type: 'comment', targetId: 'cm1' });
  await onComment(cm1, v1ctx({ postId: 'pM', commentId: 'cm1' })); // late duplicate of the original create
  const after = await data('posts/pM/comments/cm1');
  report('moderation: flagged, admin restored, late duplicate → stays restored, count still 1',
    hidden && after.hidden === false && after.text === 'אתה בן זונה' && (await data('posts/pM')).commentCount === 1);
  await d.doc('posts/pM/comments/cm1').update({ text: 'שוב בן זונה' });
  await moderation.screenNewContent({ ref: d.doc('posts/pM/comments/cm1'), text: 'שוב בן זונה', type: 'comment', targetId: 'cm1', parentId: 'pM', authorUid: 'chA' });
  report('…but different text on the restored item is still screened', (await data('posts/pM/comments/cm1')).hidden === true);

  // ═══ 8. acceptServiceApplication: concurrent accepts, retries ════════════
  const accept = test.wrap(fns.acceptServiceApplication);
  await d.doc('walk_requests/wrF3').set({ ownerUid: 'own1', ownerName: 'אורי', status: 'open', petName: 'רקס', petType: 'dog' });
  for (const p of ['prv1', 'prv2', 'prv3']) {
    await d.doc(`walk_requests/wrF3/applications/${p}`).set({ providerUid: p, providerName: p, status: 'pending' });
  }
  const outcomes = await Promise.allSettled([
    accept({ requestType: 'walk', requestId: 'wrF3', providerUid: 'prv1' }, ctx('own1')),
    accept({ requestType: 'walk', requestId: 'wrF3', providerUid: 'prv1' }, ctx('own1')),
    accept({ requestType: 'walk', requestId: 'wrF3', providerUid: 'prv2' }, ctx('own1')),
  ]);
  const bookings = (await d.collection('booking_requests').where('fromApplication', '==', true).get()).docs
    .filter((x) => x.id.includes('wrF3'));
  report('3 concurrent accepts (2 providers) → exactly one booking', bookings.length === 1, bookings.length);
  const winner = bookings[0] && bookings[0].data().providerUid;
  report('…the other provider\'s accept is refused with "already handled"',
    outcomes.some((o) => o.status === 'rejected' && o.reason.code === 'failed-precondition'));
  const retry = await accept({ requestType: 'walk', requestId: 'wrF3', providerUid: winner }, ctx('own1'));
  report('a retried accept (lost response) returns the same booking instead of failing',
    retry.success === true && retry.bookingId === bookings[0].id);
  const acceptNotes = (await d.collection('notifications').where('data.bookingId', '==', bookings[0].id).get()).docs;
  report('…one notification per provider (winner + 2 not chosen), none duplicated',
    acceptNotes.length === 3 && new Set(acceptNotes.map((n) => n.data().userId)).size === 3);

  // ═══ 9. Gemini: no duplicate requests or charges ═════════════════════════
  const now = fb.Timestamp.now();
  const lf = (id, uid, type) => d.doc(`lost_found_posts/${id}`).set({
    reporterUid: uid, type, species: 'dog', status: 'active', imageUrl: img(`lost_found/${uid}/${id}`), createdAt: now });
  await mkUser('lfA', { role: 'petOwner' });
  await mkUser('lfB', { role: 'petOwner' });
  await lf('lostX', 'lfA', 'lost');
  await lf('foundY', 'lfB', 'found');
  const compare = test.wrap(fns.compareLostFoundPair);
  fetches = [];
  const cmp = await Promise.all([1, 2, 3].map(() => compare({ postId1: 'lostX', postId2: 'foundY' }, ctx('lfA'))));
  report('compare ×3 concurrent → one Gemini call, one quota unit, same answer for all',
    generateCalls() === 1 && await usage('lfA', 'compareLostFoundPair') === 1 && cmp.every((c) => c.confidence === 81),
    `${generateCalls()} calls`);
  await compare({ postId1: 'lostX', postId2: 'foundY' }, ctx('lfA'));
  report('compare repeated within the cache window → no Gemini call, no quota', generateCalls() === 1 && await usage('lfA', 'compareLostFoundPair') === 1);
  await d.doc('lost_found_posts/foundY').update({ description: 'updated' });
  await compare({ postId1: 'lostX', postId2: 'foundY' }, ctx('lfA'));
  report('…a changed post is compared afresh (charged once)', generateCalls() === 2 && await usage('lfA', 'compareLostFoundPair') === 2);

  const triage = test.wrap(fns.triageReport);
  fetches = [];
  const tri = { type: 'post', reason: 'ספאם', content: 'קנו עכשיו!!!' };
  await Promise.all([triage(tri, ctx('admF3')), triage(tri, ctx('admF3'))]);
  await triage(tri, ctx('admF3'));
  report('triage ×3 (2 concurrent + repeat) → one Gemini call, one quota unit',
    generateCalls() === 1 && await usage('admF3', 'triageReport') === 1);

  const auto = test.wrap(fns.onLostFoundCreate);
  await lf('lostZ', 'lfA', 'lost');
  const z = await snapOf('lost_found_posts/lostZ');
  fetches = [];
  await Promise.all([auto(z, v1ctx({ docId: 'lostZ' })), auto(z, v1ctx({ docId: 'lostZ' })), auto(z, v1ctx({ docId: 'lostZ' }))]);
  const concurrentCalls = generateCalls();
  await auto(z, v1ctx({ docId: 'lostZ' }));
  await lf('lostW', 'lfB', 'lost');
  fetches = [];
  await auto(await snapOf('lost_found_posts/lostW'), v1ctx({ docId: 'lostW' }));
  const singleCalls = generateCalls();
  report('auto-match ×4 (3 concurrent + repeat) costs exactly what one delivery costs',
    singleCalls > 0 && concurrentCalls === singleCalls, `${concurrentCalls} vs ${singleCalls}`);
  report('…and uses one quota unit', await usage('lfA', 'lostFoundAutoMatch') === 1);

  // ═══ 10. Scheduled jobs, Auth deletion, reports ══════════════════════════
  const expire = test.wrap(fns.expireStaleBookings);
  await d.doc('booking_requests/old1').set({ ownerUid: 'own1', providerUid: 'prv1', serviceType: 'walk',
    requestedDate: fb.Timestamp.fromMillis(Date.now() - 5 * DAY), status: 'pending' });
  await idem.claimLease('job:expireStaleBookings', { leaseMs: 60_000 }); // a run in progress
  await expire({});
  report('scheduler: a second concurrent run of a job is skipped', await st('old1') === 'pending');
  await idem._ledgerRef('job:expireStaleBookings').delete();
  await Promise.all([expire({}), expire({})]);
  report('scheduler: concurrent ticks → the stale request is expired (once)', await st('old1') === 'expired');
  await expire({});
  report('…and the job is free again for the next tick', (await data(`${idem.LEDGER}/${idem.hashId('job:expireStaleBookings')}`)).state === 'idle');

  await mkUser('admGone', { role: 'admin' });
  await fb.auth().deleteUser('admGone'); // F-4: the clean-up re-confirms the sign-in is gone
  const onAuthDel = test.wrap(fns.onAuthUserDeleted);
  await Promise.all([onAuthDel({ uid: 'admGone' }), onAuthDel({ uid: 'admGone' }), onAuthDel({ uid: 'admGone' })]);
  const audits = (await d.collection('admin_audit').where('action', '==', 'admin_signin_deleted').where('targetUid', '==', 'admGone').get()).size;
  const job = await data('account_deletions/admGone');
  report('Auth deletion ×3 concurrent → one clean-up run, one audit entry', audits === 1 && job.status === 'completed' && job.attempts === 1, `${audits} audits, ${job.attempts} attempts`);

  const onReport = test.wrap(fns.onReportCreate);
  await mkUser('rep1', { role: 'petOwner' });
  await d.doc('reports/rp1').set({ reporterId: 'rep1', type: 'user', targetId: 'chA', reason: 'x', status: 'open' });
  const rp1 = await snapOf('reports/rp1');
  await Promise.all([onReport(rp1, v1ctx({ reportId: 'rp1' })), onReport(rp1, v1ctx({ reportId: 'rp1' }))]);
  report('report ×2 → one quota unit', await usage('rep1', 'submitReport') === 1);

  // ═══ 11. Ledger: server-only shape and bounded retention ═════════════════
  const sample = (await d.collection(idem.LEDGER).limit(50).get()).docs.map((x) => x.data());
  report('ledger records hold no user content (kind/state/times only, plus cached AI answers)',
    sample.every((r) => typeof r.kind === 'string' && r.expireAt && !('text' in r) && !('body' in r)));
  report('every ledger record expires within the retention window',
    sample.every((r) => r.expireAt.toMillis() <= Date.now() + idem.RETENTION_MS + 60_000));
  await d.collection(idem.LEDGER).doc('expired_probe').set({ kind: 'probe', expireAt: fb.Timestamp.fromMillis(Date.now() - 1000) });
  const before = await ledgerCount();
  const swept = await idem.sweepExpired();
  report('sweep deletes only expired records', swept >= 1 && !(await snapOf(`${idem.LEDGER}/expired_probe`)).exists &&
    await ledgerCount() === before - swept);

  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) console.log('Failures:\n - ' + failures.join('\n - '));
  test.cleanup();
  fb.overrideForTests('messaging', null);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
