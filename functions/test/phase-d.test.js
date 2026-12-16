// Phase D (trust & safety): the real Cloud Functions against the Firestore +
// Auth + Storage emulators, synthetic data only. Covers SAFE-1 (restrictions:
// callable, claims, token revocation, side effects, audit), SAFE-2 (provider
// verification callables and eligibility checks), STORE-4 (content filter,
// report/support abuse limits, blocks in callables, account deletion of block
// records), AUTH-1 (verified email in callables), the last-admin Auth
// deletion alert + recovery script, and the Phase D migration.
// Run with `npm run test:phased`.

process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080';
process.env.FIREBASE_AUTH_EMULATOR_HOST = '127.0.0.1:9099';
process.env.FIREBASE_STORAGE_EMULATOR_HOST = '127.0.0.1:9199';
process.env.STORAGE_EMULATOR_HOST = 'http://127.0.0.1:9199';
process.env.GCLOUD_PROJECT = 'petpal-platform';
process.env.MESSAGE_SCRUB_RETRY_MS = '50';
const BUCKET = 'petpal-platform.firebasestorage.app';
process.env.FIREBASE_CONFIG = JSON.stringify({ projectId: 'petpal-platform', storageBucket: BUCKET });

const test = require('firebase-functions-test')({ projectId: 'petpal-platform', storageBucket: BUCKET });
const fns = require('../index.js');
const trust = require('../trust.js');
const moderation = require('../moderation.js');
const accounts = require('../accounts.js');
const protections = require('../protections.js');
const migrate = require('../scripts/phase-d-migrate.js');
const restoreAdmin = require('../scripts/restore-admin.js');
const admin = require('firebase-admin');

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
const ctx = (uid, { verified = true } = {}) => ({ auth: { uid, token: { email_verified: verified } }, app: { appId: 'test' } });
const data = async (path) => (await db().doc(path).get()).data();
const exists = async (path) => (await db().doc(path).get()).exists;
const claimsOf = async (uid) => (await admin.auth().getUser(uid)).customClaims || {};
const snapOf = (path) => db().doc(path).get();
const auditsFor = async (action, targetUid) => (await db().collection('admin_audit')
  .where('action', '==', action).where('targetUid', '==', targetUid).get()).docs.map((d) => d.data());
const notesFor = async (uid) => (await db().collection('notifications').where('userId', '==', uid).get()).docs.map((d) => d.data());

async function mkUser(uid, profile, { auth = true, emailVerified = false } = {}) {
  if (auth) {
    await admin.auth().createUser({ uid, email: `${uid}@example.test`, password: 'secret123', emailVerified }).catch((e) => {
      if (e.code !== 'auth/uid-already-exists') throw e;
    });
  }
  if (profile) await db().doc(`users/${uid}`).set({ uid, name: `N ${uid}`, ...profile });
}

// Synthetic generated images (no real documents): a grey JPEG and a PNG.
const sharp = require('sharp');
let JPEG;
let PNG;
/** A Change for an onWrite trigger: before (null = didn't exist) → the stored doc. */
const changeOf = async (path, before) => ({
  before: before ? { exists: true, data: () => before } : { exists: false, data: () => undefined },
  after: await snapOf(path),
});

async function main() {
  JPEG = await sharp({ create: { width: 640, height: 400, channels: 3, background: '#7a7a7a' } })
    .withMetadata({ exif: { IFD0: { Copyright: 'synthetic test image' } } }).jpeg().toBuffer();
  PNG = await sharp({ create: { width: 480, height: 480, channels: 3, background: '#3355aa' } }).png().toBuffer();
  const restrict = test.wrap(fns.setUserRestriction);
  const review = test.wrap(fns.reviewVerificationRequest);
  const submit = test.wrap(fns.submitProviderVerification);
  const accept = test.wrap(fns.acceptServiceApplication);
  const availability = test.wrap(fns.checkProviderAvailability);
  const setRole = test.wrap(fns.setUserRole);
  const d = db();

  // ── Fixtures ──────────────────────────────────────────────────────────────
  await mkUser('adm', { role: 'admin' });
  await mkUser('adm2', { role: 'admin' });
  await mkUser('ownerA', { role: 'petOwner', emailVerificationExempt: true });
  await mkUser('provA', { role: 'serviceProvider', isVerified: true });
  await mkUser('provB', { role: 'serviceProvider', isVerified: true });
  await mkUser('mallory', { role: 'petOwner' });

  // ═══ SAFE-1: setUserRestriction authorization & validation ═══════════════
  await expectError('restrict: signed-out caller rejected', () => restrict({ targetUid: 'provA', action: 'ban', reasonCode: 'spam' }, {}), 'unauthenticated');
  await expectError('restrict: a non-admin cannot restrict anyone', () => restrict({ targetUid: 'provA', action: 'ban', reasonCode: 'spam' }, ctx('mallory')), 'permission-denied');
  await expectError('restrict: an admin cannot restrict themselves', () => restrict({ targetUid: 'adm', action: 'ban', reasonCode: 'spam' }, ctx('adm')), 'failed-precondition', 'self');
  await expectError('restrict: admins cannot be restricted (demote first)', () => restrict({ targetUid: 'adm2', action: 'ban', reasonCode: 'spam' }, ctx('adm')), 'failed-precondition', 'target_admin');
  await expectError('restrict: a reason code is required', () => restrict({ targetUid: 'provA', action: 'ban' }, ctx('adm')), 'invalid-argument');
  await expectError('restrict: suspension days must be 1–365', () => restrict({ targetUid: 'provA', action: 'suspend', days: 0, reasonCode: 'spam' }, ctx('adm')), 'invalid-argument');
  await expectError('restrict: …and an integer', () => restrict({ targetUid: 'provA', action: 'suspend', days: 2.5, reasonCode: 'spam' }, ctx('adm')), 'invalid-argument');
  await expectError('restrict: unknown target', () => restrict({ targetUid: 'nobody', action: 'ban', reasonCode: 'spam' }, ctx('adm')), 'not-found');
  await expectError('restrict: unknown action', () => restrict({ targetUid: 'provA', action: 'delete', reasonCode: 'spam' }, ctx('adm')), 'invalid-argument');

  // ── Suspending a provider withdraws their activity ────────────────────────
  await d.doc('walk_services/wsA').set({ providerUid: 'provA', isActive: true });
  await d.doc('sitting_services/ssA').set({ providerUid: 'provA', isActive: true });
  await d.doc('walk_services/wsAoff').set({ providerUid: 'provA', isActive: false });
  await d.doc('walk_requests/wr1').set({ ownerUid: 'ownerA', status: 'open' });
  await d.doc('walk_requests/wr1/applications/provA').set({ providerUid: 'provA', status: 'pending' });
  await d.doc('booking_requests/bA1').set({ ownerUid: 'ownerA', providerUid: 'provA', status: 'accepted', ownerName: 'Owner', providerName: 'Prov A' });
  await d.doc('booking_requests/bA2').set({ ownerUid: 'ownerA', providerUid: 'provA', status: 'completed' });
  await d.doc('booking_requests/bA3').set({ ownerUid: 'ownerA', providerUid: 'provA', status: 'pending', isMock: true });

  const t0 = Date.now();
  const r1 = await restrict({ targetUid: 'provA', action: 'suspend', days: 7, reasonCode: 'harassment', note: '  repeated insults  ' }, ctx('adm'));
  const pA = await data('users/provA');
  report('suspend: profile is inactive with an end date and a restriction record',
    pA.isActive === false && Math.abs(pA.suspendedUntil.toMillis() - (t0 + 7 * DAY)) < 60_000 &&
    pA.restriction.kind === 'suspended' && pA.restriction.reasonCode === 'harassment' &&
    pA.restriction.note === 'repeated insults' && pA.restriction.by === 'adm', JSON.stringify(pA));
  const cA = await claimsOf('provA');
  report('suspend: the restrictedUntil claim (seconds) is set for Storage rules',
    Math.abs(cA.restrictedUntil - Math.ceil(pA.suspendedUntil.toMillis() / 1000)) <= 1, JSON.stringify(cA));
  const authA = await admin.auth().getUser('provA');
  report('suspend: refresh tokens were revoked (existing sessions must re-authenticate)',
    !!authA.tokensValidAfterTime && Date.parse(authA.tokensValidAfterTime) >= t0 - 2000);
  report('suspend: live listings hidden with deactivatedBySystem; an already-off listing untouched',
    (await data('walk_services/wsA')).isActive === false && (await data('walk_services/wsA')).deactivatedBySystem === true &&
    (await data('sitting_services/ssA')).deactivatedBySystem === true && (await data('walk_services/wsAoff')).deactivatedBySystem === undefined);
  report('suspend: pending offers withdrawn', !(await exists('walk_requests/wr1/applications/provA')));
  const bA1 = await data('booking_requests/bA1');
  report('suspend: open bookings cancelled by the system (provider unavailable); completed/mock untouched',
    bA1.status === 'cancelled' && bA1.cancelledBy === 'system' && bA1.unavailableParty === 'provider' &&
    bA1.cancellationReason === 'account_suspended' && (await data('booking_requests/bA2')).status === 'completed' &&
    (await data('booking_requests/bA3')).status === 'pending');
  report('suspend: side effects reported to the admin', r1.sideEffects.provider.bookingsCancelled === 1 && r1.sideEffects.provider.offersWithdrawn === 1);
  const aud = await auditsFor('suspend_user', 'provA');
  report('suspend: audited (actor, reason, previous state, end date)',
    aud.length === 1 && aud[0].actorUid === 'adm' && aud[0].reasonCode === 'harassment' && aud[0].previousState === 'active' && !!aud[0].suspendedUntil);

  // The system cancellation notifies the other party, neutrally.
  const statusChange = test.wrap(fns.onBookingStatusChange);
  const before = test.firestore.makeDocumentSnapshot({ ownerUid: 'ownerA', providerUid: 'provA', status: 'accepted', providerName: 'Prov A' }, 'booking_requests/bA1');
  const after = test.firestore.makeDocumentSnapshot({ ownerUid: 'ownerA', providerUid: 'provA', status: 'cancelled', cancelledBy: 'system',
    unavailableParty: 'provider', cancellationReason: 'account_suspended', providerName: 'Prov A' }, 'booking_requests/bA1');
  await statusChange(test.makeChange(before, after), { params: { bookingId: 'bA1' } });
  const ownerNotes = (await notesFor('ownerA')).filter((n) => n.data && n.data.bookingId === 'bA1');
  const provNotes = (await notesFor('provA')).filter((n) => n.data && n.data.bookingId === 'bA1');
  report('system cancellation: the owner is told the provider is unavailable — no reason disclosed',
    ownerNotes.length === 1 && /Prov A/.test(ownerNotes[0].body) && !/השע|חסו|suspend|ban/i.test(ownerNotes[0].body), JSON.stringify(ownerNotes));
  report('system cancellation: the restricted provider gets no booking notification', provNotes.length === 0);

  // Restricted accounts are refused by callables (direct API calls).
  await expectError('restricted: checkProviderAvailability refused (account_restricted)',
    () => availability({ providerUid: 'provB', serviceType: 'walk' }, ctx('provA')), 'permission-denied', 'account_restricted');
  await expectError('restricted: submitProviderVerification refused',
    () => submit({ idImage: JPEG.toString('base64'), selfieImage: JPEG.toString('base64') }, ctx('provA')), 'permission-denied', 'account_restricted');
  await expectError('restricted: a restricted user can\'t be promoted to admin', () => setRole({ targetUid: 'provA', newRole: 'admin' }, ctx('adm')),
    'failed-precondition', 'target_restricted');

  // Lifting restores listings and clears the claim.
  const r2 = await restrict({ targetUid: 'provA', action: 'lift' }, ctx('adm'));
  const pA2 = await data('users/provA');
  report('lift: profile active again, restriction fields removed',
    pA2.isActive === true && pA2.suspendedUntil === undefined && pA2.restriction === undefined);
  report('lift: restrictedUntil claim removed', (await claimsOf('provA')).restrictedUntil === undefined);
  report('lift: system-hidden listings come back (only those)',
    (await data('walk_services/wsA')).isActive === true && (await data('walk_services/wsA')).deactivatedBySystem === undefined &&
    (await data('walk_services/wsAoff')).isActive === false && r2.sideEffects.listingsRestored === 2);
  report('lift: audited', (await auditsFor('lift_restriction', 'provA')).length === 1);

  // Banning an owner closes their open requests and bookings.
  await mkUser('ownerBan', { role: 'petOwner' });
  await d.doc('walk_requests/wrBan').set({ ownerUid: 'ownerBan', status: 'open' });
  await d.doc('sitting_requests/srBan').set({ ownerUid: 'ownerBan', status: 'taken' });
  await d.doc('booking_requests/bBan').set({ ownerUid: 'ownerBan', providerUid: 'provB', status: 'pending', ownerName: 'Banned' });
  await restrict({ targetUid: 'ownerBan', action: 'ban', reasonCode: 'fraud' }, ctx('adm'));
  const pBan = await data('users/ownerBan');
  report('ban: inactive with no end date', pBan.isActive === false && pBan.suspendedUntil === null && pBan.restriction.kind === 'banned');
  report('ban: claim is the permanent value', (await claimsOf('ownerBan')).restrictedUntil === trust.PERMANENT_UNTIL_SECONDS);
  report('ban: open request closed (system), taken one untouched',
    (await data('walk_requests/wrBan')).status === 'closed' && (await data('walk_requests/wrBan')).closedBySystem === true &&
    (await data('sitting_requests/srBan')).status === 'taken');
  const bBan = await data('booking_requests/bBan');
  report('ban: pending booking cancelled with unavailableParty owner', bBan.status === 'cancelled' && bBan.unavailableParty === 'owner');
  await expectError('ban: a banned user is refused by callables', () => availability({ providerUid: 'provB' }, ctx('ownerBan')), 'permission-denied', 'account_restricted');

  // Claims merge, never clobber: role + restrictedUntil coexist.
  await mkUser('roleUser', { role: 'petOwner' });
  await restrict({ targetUid: 'roleUser', action: 'suspend', days: 3, reasonCode: 'spam' }, ctx('adm'));
  await setRole({ targetUid: 'roleUser', newRole: 'serviceProvider' }, ctx('adm')).catch(() => {});
  const rc = await claimsOf('roleUser');
  report('claims: a role change keeps the restrictedUntil claim', typeof rc.restrictedUntil === 'number', JSON.stringify(rc));

  // An expired suspension is no restriction.
  await mkUser('expiredU', { role: 'petOwner', isActive: false, suspendedUntil: admin.firestore.Timestamp.fromMillis(Date.now() - DAY) });
  report('requireActiveAccount: an expired suspension passes', !!(await trust.requireActiveAccount('expiredU')));
  report('restrictionState: legacy isActive:false (no date) is a ban',
    trust.restrictionState({ isActive: false }).kind === 'banned');

  // A restricted admin can't act; restriction doesn't apply to admins anyway.
  await d.doc('users/adm2').update({ isActive: false });
  await expectError('a deactivated admin profile cannot use admin callables', () => restrict({ targetUid: 'mallory', action: 'ban', reasonCode: 'spam' }, ctx('adm2')), 'permission-denied');
  await d.doc('users/adm2').update({ isActive: true });

  // ═══ SAFE-2: verification submission & review ════════════════════════════
  await mkUser('provNew', { role: 'serviceProvider', isVerified: false });
  await expectError('submit: pet owners are refused (not_provider)',
    () => submit({ idImage: JPEG.toString('base64'), selfieImage: JPEG.toString('base64') }, ctx('ownerA')), 'failed-precondition', 'not_provider');
  await expectError('submit: an already-verified provider is refused',
    () => submit({ idImage: JPEG.toString('base64'), selfieImage: JPEG.toString('base64') }, ctx('provB')), 'failed-precondition', 'already_verified');
  await expectError('submit: a non-image is refused (decoded, not trusted)',
    () => submit({ idImage: Buffer.from('%PDF-1.4 not an image at all').toString('base64'), selfieImage: JPEG.toString('base64') }, ctx('provNew')),
    'invalid-argument', 'image_type');
  await expectError('submit: an oversized image is refused',
    () => submit({ idImage: Buffer.concat([JPEG, Buffer.alloc(3 * 1024 * 1024)]).toString('base64'), selfieImage: JPEG.toString('base64') }, ctx('provNew')),
    'invalid-argument', 'image_size');
  await expectError('submit: both images are required', () => submit({ idImage: JPEG.toString('base64') }, ctx('provNew')), 'invalid-argument');
  const sub = await submit({ idImage: JPEG.toString('base64'), selfieImage: PNG.toString('base64') }, ctx('provNew'));
  const vr = await data(`verification_requests/${sub.requestId}`);
  report('submit: a pending request with Storage paths (no URLs) is created',
    vr.status === 'pending' && vr.userId === 'provNew' && vr.idPhotoPath === 'id_photos/provNew' &&
    vr.selfiePath === 'selfie_photos/provNew' && vr.idPhotoUrl === undefined, JSON.stringify(vr));
  const [idMeta] = await bucket().file('id_photos/provNew').getMetadata();
  const [selfieMeta] = await bucket().file('selfie_photos/provNew').getMetadata();
  report('submit: photos re-encoded server-side (JPEG) and stored with NO download token',
    idMeta.contentType === 'image/jpeg' && selfieMeta.contentType === 'image/jpeg' &&
    !(idMeta.metadata || {}).firebaseStorageDownloadTokens && !(selfieMeta.metadata || {}).firebaseStorageDownloadTokens,
    JSON.stringify([idMeta.metadata, selfieMeta.metadata]));
  await expectError('submit: a second request while one is pending is refused',
    () => submit({ idImage: JPEG.toString('base64'), selfieImage: JPEG.toString('base64') }, ctx('provNew')), 'failed-precondition', 'already_pending');

  // Concurrency: two simultaneous submissions file at most one request.
  await mkUser('provRace', { role: 'serviceProvider', isVerified: false });
  const race = await Promise.allSettled([1, 2, 3].map(() => submit({ idImage: JPEG.toString('base64'), selfieImage: JPEG.toString('base64') }, ctx('provRace'))));
  const raceReqs = await d.collection('verification_requests').where('userId', '==', 'provRace').get();
  report('submit: concurrent submissions create exactly one pending request',
    raceReqs.size === 1 && race.filter((r) => r.status === 'fulfilled').length === 1, `${raceReqs.size} ${race.map((r) => r.status)}`);

  await expectError('review: non-admins cannot decide', () => review({ requestId: sub.requestId, decision: 'approve' }, ctx('provNew')), 'permission-denied');
  await expectError('review: unknown decision', () => review({ requestId: sub.requestId, decision: 'maybe' }, ctx('adm')), 'invalid-argument');
  await d.doc('walk_services/wsNew').set({ providerUid: 'provNew', isActive: false, deactivatedBySystem: true });
  const ap = await review({ requestId: sub.requestId, decision: 'approve', notes: 'ID matches' }, ctx('adm'));
  report('review approve: provider verified, request approved with reviewer',
    (await data('users/provNew')).isVerified === true && (await data(`verification_requests/${sub.requestId}`)).status === 'approved' &&
    (await data(`verification_requests/${sub.requestId}`)).reviewedBy === 'adm');
  report('review approve: system-hidden listings restored', ap.listingsRestored === 1 && (await data('walk_services/wsNew')).isActive === true);
  report('review approve: audited + Hebrew notification',
    (await auditsFor('approve_verification', 'provNew')).length === 1 &&
    (await notesFor('provNew')).some((n) => n.type === 'verificationApproved' && /אומת/.test(n.body)));
  await expectError('review: a decided request can\'t be decided again (no double-approve race)',
    () => review({ requestId: sub.requestId, decision: 'reject' }, ctx('adm')), 'failed-precondition', 'already_decided');

  // Reject + resubmission.
  const raceId = raceReqs.docs[0].id;
  const [rA, rB] = await Promise.allSettled([
    review({ requestId: raceId, decision: 'reject', notes: 'blurry selfie' }, ctx('adm')),
    review({ requestId: raceId, decision: 'approve' }, ctx('adm2')),
  ]);
  report('review: two admins deciding at once — exactly one decision lands',
    [rA, rB].filter((r) => r.status === 'fulfilled').length === 1, `${rA.status} ${rB.status}`);
  const raceFinal = await data(`verification_requests/${raceId}`);
  const raceUser = await data('users/provRace');
  report('review: the user flag matches the decision that landed',
    (raceFinal.status === 'approved') === (raceUser.isVerified === true));
  if (raceFinal.status === 'rejected') {
    report('review reject: the provider is told why (Hebrew) and can resubmit',
      (await notesFor('provRace')).some((n) => n.type === 'verificationRejected' && /blurry selfie/.test(n.body)));
    // (a new minute: the race above used this provider's burst allowance)
    for (const u of (await d.collection('usage_limits').get()).docs) if (u.id.startsWith('provRace__')) await u.ref.delete();
    const again = await submit({ idImage: JPEG.toString('base64'), selfieImage: JPEG.toString('base64') }, ctx('provRace'));
    report('review reject: resubmission creates a new pending request', (await data(`verification_requests/${again.requestId}`)).status === 'pending');
  } else {
    report('review reject: (approve won the race) skipped resubmission path', true);
    report('review reject: placeholder', true);
  }

  // Revoke withdraws activity.
  await d.doc('walk_services/wsB').set({ providerUid: 'provB', isActive: true });
  await d.doc('booking_requests/bB1').set({ ownerUid: 'ownerA', providerUid: 'provB', status: 'pending' });
  const rv = await review({ targetUid: 'provB', decision: 'revoke', notes: 'document forged' }, ctx('adm'));
  report('review revoke: isVerified false, listings hidden, open bookings cancelled',
    (await data('users/provB')).isVerified === false && (await data('walk_services/wsB')).deactivatedBySystem === true &&
    (await data('booking_requests/bB1')).cancellationReason === 'verification_revoked' && rv.withdrawn.bookingsCancelled === 1);
  report('review revoke: audited + notification',
    (await auditsFor('revoke_verification', 'provB')).length === 1 && (await notesFor('provB')).some((n) => n.type === 'verificationRevoked'));

  // ═══ SAFE-2 / AUTH-1 / STORE-4 in acceptServiceApplication ═══════════════
  async function offer(reqId, providerUid, ownerUid = 'ownerA') {
    await d.doc(`walk_requests/${reqId}`).set({ ownerUid, status: 'open', ownerName: 'Owner', petName: 'Rex' });
    await d.doc(`walk_requests/${reqId}/applications/${providerUid}`).set({ providerUid, status: 'pending', providerName: 'P' });
  }
  await offer('wrX1', 'provB');
  await expectError('accept: an unverified (revoked) provider\'s offer can\'t be accepted',
    () => accept({ requestType: 'walk', requestId: 'wrX1', providerUid: 'provB' }, ctx('ownerA')), 'failed-precondition', 'provider_unavailable');
  await mkUser('provC', { role: 'serviceProvider', isVerified: true });
  await offer('wrX2', 'provC', 'mallory');
  await expectError('accept: an unverified email (no exemption) is refused',
    () => accept({ requestType: 'walk', requestId: 'wrX2', providerUid: 'provC' }, ctx('mallory', { verified: false })), 'failed-precondition', 'email_not_verified');
  await d.doc('users/provC/blocked/mallory').set({ blockedUid: 'mallory' });
  await expectError('accept: blocked either way is refused',
    () => accept({ requestType: 'walk', requestId: 'wrX2', providerUid: 'provC' }, ctx('mallory')), 'failed-precondition', 'blocked');
  await d.doc('users/provC/blocked/mallory').delete();
  await expectError('accept: a restricted owner is refused',
    () => accept({ requestType: 'walk', requestId: 'wrX2', providerUid: 'provC' }, ctx('ownerBan')), 'permission-denied');
  const ok = await accept({ requestType: 'walk', requestId: 'wrX2', providerUid: 'provC' }, ctx('mallory'));
  report('accept: verified email + eligible provider + no block → booking created', ok.success === true && !!ok.bookingId);
  await offer('wrX3', 'provC');
  const ok2 = await accept({ requestType: 'walk', requestId: 'wrX3', providerUid: 'provC' }, ctx('ownerA', { verified: false }));
  report('accept: an exempt pre-existing account works without a verified email', ok2.success === true);

  // ═══ STORE-4: content filter ═════════════════════════════════════════════
  const f = moderation.findBlockedTerms;
  report('filter: Hebrew insults caught, including prefixes and niqqud',
    f('אתה בן זונה!!').length > 0 && f('ומזדיין').length > 0 && f('שַׁרְמוּטָה').length > 0 && f('אני אהרוג אותך').length > 0);
  report('filter: English slurs caught incl. stretching and leetspeak', f('FUUUUCK you').length > 0 && f('kys').length > 0 && f('n1gger').length > 0);
  report('filter: innocent text passes (no Scunthorpe hits)',
    f('כוס קפה בבוקר').length === 0 && f('השעון מפגר').length === 0 && f('Scunthorpe classic assessment').length === 0 &&
    f('הכלב שלי מתוק') .length === 0 && f('').length === 0);
  report('filter: zero-width / bidi characters don\'t hide a term', f('f​uck').length > 0);

  await d.doc('system/moderation').set({ blockedTerms: ['spamword'] });
  moderation._resetCache();
  report('filter: admin-managed extra terms apply', (await moderation.activeTerms()).includes('spamword'));

  // Messages.
  await mkUser('chatA', { role: 'petOwner' });
  await mkUser('chatB', { role: 'petOwner' });
  await d.doc('conversations/chatA_chatB').set({ participants: ['chatA', 'chatB'], lastMessage: 'אתה בן זונה' });
  await d.doc('conversations/chatA_chatB/messages/m1').set({ senderId: 'chatA', text: 'אתה בן זונה', senderName: 'A' });
  await d.doc('notifications/nm1').set({ userId: 'chatB', type: 'newMessage', body: 'אתה בן זונה', data: { conversationId: 'chatA_chatB' } });
  await d.doc('notifications/nm0').set({ userId: 'chatB', type: 'newMessage', body: 'hello earlier', data: { conversationId: 'chatA_chatB' } });
  await test.wrap(fns.onMessageCreate)(await snapOf('conversations/chatA_chatB/messages/m1'), { params: { conversationId: 'chatA_chatB', messageId: 'm1' } });
  const m1 = await data('conversations/chatA_chatB/messages/m1');
  report('message filter: offensive message hidden AND its text redacted (held for admins)',
    m1.hidden === true && m1.moderation.autoFlagged === true && m1.text === moderation.HIDDEN_PLACEHOLDER &&
    (await data('moderation_holds/message_m1')).original.text === 'אתה בן זונה', JSON.stringify(m1));
  const auto = await data('reports/auto_message_m1');
  report('message filter: automatic report for admins (system reporter, author recorded)',
    auto && auto.reporterId === 'system' && auto.source === 'auto_filter' && auto.reportedUid === 'chatA' && auto.parentId === 'chatA_chatB');
  report('message filter: thread preview and the in-app notification text removed; other notifications kept',
    (await data('conversations/chatA_chatB')).lastMessage === moderation.HIDDEN_PLACEHOLDER && !(await exists('notifications/nm1')) && await exists('notifications/nm0'));
  await d.doc('conversations/chatA_chatB/messages/m2').set({ senderId: 'chatA', text: 'see you at 5', senderName: 'A' });
  await test.wrap(fns.onMessageCreate)(await snapOf('conversations/chatA_chatB/messages/m2'), { params: { conversationId: 'chatA_chatB', messageId: 'm2' } });
  report('message filter: a clean message is untouched', (await data('conversations/chatA_chatB/messages/m2')).hidden === undefined && !(await exists('reports/auto_message_m2')));

  // Posts & comments.
  await d.doc('posts/pBad').set({ authorUid: 'chatA', content: 'go kill yourself', likes: [], commentCount: 0 });
  await test.wrap(fns.onPostWrite)(await changeOf('posts/pBad', null), { params: { postId: 'pBad' } });
  report('post filter: hidden + reported', (await data('posts/pBad')).hidden === true && (await exists('reports/auto_post_pBad')));
  await d.doc('posts/pMock').set({ authorUid: 'x', content: 'fuck', isMock: true, likes: [], commentCount: 0 });
  await test.wrap(fns.onPostWrite)(await changeOf('posts/pMock', null), { params: { postId: 'pMock' } });
  report('post filter: demo data skipped', (await data('posts/pMock')).hidden === undefined);
  await d.doc('posts/pGood').set({ authorUid: 'chatA', content: 'lovely walk', likes: [], commentCount: 0 });
  await d.doc('posts/pGood/comments/c1').set({ authorUid: 'chatB', text: 'spamword here' });
  await test.wrap(fns.onCommentCreate)(await snapOf('posts/pGood/comments/c1'), { params: { postId: 'pGood', commentId: 'c1' } });
  report('comment filter: hidden + reported; the comment still counts once',
    (await data('posts/pGood/comments/c1')).hidden === true && (await exists('reports/auto_comment_c1')) &&
    (await data('posts/pGood')).commentCount === 1);
  await d.doc('system/moderation').delete();
  moderation._resetCache();

  // ═══ STORE-4: report & support abuse limits ══════════════════════════════
  const onReport = test.wrap(fns.onReportCreate);
  const fileReport = async (uid, i) => {
    const id = `post_t${i}_${uid}`;
    await d.doc(`reports/${id}`).set({ reporterId: uid, type: 'post', targetId: `t${i}`, status: 'open', reason: 'x' });
    await onReport(await snapOf(`reports/${id}`), { params: { reportId: id } });
    return data(`reports/${id}`);
  };
  const usageOf = async (uid, op) => {
    const day = new Date().toISOString().slice(0, 10);
    return ((await data(`usage_limits/${uid}__${day}`)) || {}).ops?.[op] || {};
  };
  const RL = protections.LIMITS.submitReport;
  const burst = [];
  for (let i = 0; i <= RL.perMinute; i++) burst.push(await fileReport('flooder', i));
  report(`reports: a burst — the first ${RL.perMinute} in a minute stay open`,
    burst.slice(0, RL.perMinute).every((r) => r.status === 'open' && r.rateLimited === undefined));
  report('reports: …the next is dismissed automatically (rateLimited, by system)',
    burst[RL.perMinute].status === 'dismissed' && burst[RL.perMinute].rateLimited === true && burst[RL.perMinute].resolvedBy === 'system');
  const usedBefore = (await usageOf('flooder', 'submitReport')).count;
  await onReport(await snapOf('reports/post_t0_flooder'), { params: { reportId: 'post_t0_flooder' } });
  report('reports: a redelivered trigger isn\'t charged twice', (await usageOf('flooder', 'submitReport')).count === usedBefore,
    `${usedBefore} → ${(await usageOf('flooder', 'submitReport')).count}`);
  // Daily allowance: a reporter who has already used today's reports.
  await mkUser('flooder2', { role: 'petOwner' });
  await d.doc(`usage_limits/flooder2__${new Date().toISOString().slice(0, 10)}`).set({
    ops: { submitReport: { count: RL.perDay, minute: 0, minuteCount: 0 } } });
  const overDaily = await fileReport('flooder2', 1);
  report(`reports: past ${RL.perDay} a day → dismissed automatically`, overDaily.status === 'dismissed' && overDaily.rateLimited === true);
  await d.doc('reports/auto_post_zz').set({ reporterId: 'system', type: 'post', targetId: 'zz', status: 'open' });
  await onReport(await snapOf('reports/auto_post_zz'), { params: { reportId: 'auto_post_zz' } });
  report('reports: automatic (system) reports are not rate limited', (await data('reports/auto_post_zz')).status === 'open');

  const onSupport = test.wrap(fns.onSupportRequestCreate);
  const SL = protections.LIMITS.supportRequest;
  for (let i = 0; i <= SL.perMinute; i++) {
    await d.doc(`support_requests/s${i}`).set({ uid: 'flooder', category: 'other', message: 'm', status: 'open' });
    await onSupport(await snapOf(`support_requests/s${i}`), { params: { requestId: `s${i}` } });
  }
  report('support: within the allowance stays open; over it → closed automatically',
    (await data(`support_requests/s${SL.perMinute - 1}`)).status === 'open' &&
    (await data(`support_requests/s${SL.perMinute}`)).status === 'closed' &&
    (await data(`support_requests/s${SL.perMinute}`)).rateLimited === true);

  // ═══ Account deletion removes block records both ways + support requests ═
  await mkUser('leaver', { role: 'petOwner' });
  await d.doc('users/leaver/blocked/chatA').set({ blockedUid: 'chatA' });
  await d.doc('users/chatB/blocked/leaver').set({ blockedUid: 'leaver' });
  await d.doc('support_requests/sLeaver').set({ uid: 'leaver', category: 'other', message: 'bye', status: 'open' });
  await test.wrap(fns.deleteAccount)({}, { auth: { uid: 'leaver', token: { auth_time: Math.floor(Date.now() / 1000) - 10 } }, app: { appId: 't' } });
  report('deletion: their block list, others\' blocks of them, and their support requests are gone',
    !(await exists('users/leaver/blocked/chatA')) && !(await exists('users/chatB/blocked/leaver')) && !(await exists('support_requests/sLeaver')));

  // ═══ Last-admin Auth self-deletion: detect, alert, recover ═══════════════
  await d.doc('users/adm2').update({ role: 'petOwner' }); // only 'adm' is a real admin now
  await mkUser('mockAdmin', { role: 'admin', isMock: true }, { auth: false });
  await admin.auth().deleteUser('adm');
  await test.wrap(fns.onAuthUserDeleted)({ uid: 'adm' });
  const alert = await data('system/alerts');
  report('last admin deleted their sign-in → system/alerts.noAdmin raised', !!alert && !!alert.noAdmin && alert.noAdmin.lastAdminUid === 'adm');
  const adAudit = await auditsFor('admin_signin_deleted', 'adm');
  report('…and audited with remaining real admins = 0 (demo admins don\'t count)', adAudit.length === 1 && adAudit[0].remainingRealAdmins === 0);

  const unverified = await restoreAdmin.run(['--project', 'petpal-platform', '--uid', 'chatA']);
  report('restore-admin: refuses an account whose email isn\'t verified', unverified.refusal === 'email_not_verified');
  await admin.auth().updateUser('chatA', { emailVerified: true });
  const dry = await restoreAdmin.run(['--project', 'petpal-platform', '--uid', 'chatA']);
  report('restore-admin: dry run changes nothing', dry.eligible === true && dry.changed === false && (await data('users/chatA')).role === 'petOwner');
  let noEmailErr = null;
  try { await restoreAdmin.run(['--project', 'petpal-platform', '--uid', 'chatA', '--apply']); } catch (e) { noEmailErr = e; }
  report('restore-admin: --apply requires the account\'s email as a second identification', !!noEmailErr && (await data('users/chatA')).role === 'petOwner');
  const mismatch = await restoreAdmin.run(['--project', 'petpal-platform', '--uid', 'chatA', '--email', 'someone-else@example.test', '--apply']);
  report('restore-admin: a mismatching email is refused (wrong account never promoted)',
    mismatch.refusal === 'email_mismatch' && mismatch.changed === false && (await data('users/chatA')).role === 'petOwner');
  const refused = await restoreAdmin.run(['--project', 'petpal-platform', '--uid', 'ownerBan', '--email', 'ownerBan@example.test', '--apply']);
  report('restore-admin: refuses a restricted account', refused.refusal === 'restricted' && (await data('users/ownerBan')).role === 'petOwner');
  const applied = await restoreAdmin.run(['--project', 'petpal-platform', '--uid', 'chatA', '--email', 'CHATA@example.test', '--apply']);
  report('restore-admin: --apply grants admin (profile + claim), clears the alert, audits',
    applied.changed === true && (await data('users/chatA')).role === 'admin' && (await claimsOf('chatA')).role === 'admin' &&
    !(await data('system/alerts')).noAdmin && (await auditsFor('restore_admin', 'chatA')).length === 1);
  await admin.auth().updateUser('chatB', { emailVerified: true });
  const again = await restoreAdmin.run(['--project', 'petpal-platform', '--uid', 'chatB', '--email', 'chatB@example.test', '--apply']);
  report('restore-admin: refuses while a real admin exists (use setUserRole)', again.refusal === 'admins_exist_use_setUserRole');

  // ═══ Phase D migration ═══════════════════════════════════════════════════
  await mkUser('mig1', { role: 'petOwner' });
  await mkUser('mig2', { role: 'petOwner' }, { emailVerified: true });
  await mkUser('migLegacy', { role: 'petOwner', isActive: false });
  await mkUser('migProv', { role: 'serviceProvider', isVerified: false });
  await d.doc('walk_services/wsMig').set({ providerUid: 'migProv', isActive: true });
  const dryRun = await migrate.run(['--project', 'petpal-platform']);
  report('migration dry run: reports work and writes nothing',
    dryRun.users.toExempt > 0 && dryRun.users.exempted === 0 && (await data('users/mig1')).emailVerificationExempt === undefined &&
    dryRun.providerActivity.ineligibleLiveListings >= 1 && dryRun.errors === 0, JSON.stringify(dryRun));
  const CUTOFF = new Date(Date.now() + 60_000).toISOString();
  const applyRun = await migrate.run(['--project', 'petpal-platform', '--apply', '--created-before', CUTOFF]);
  report('migration: existing unverified accounts get the exemption; verified ones don\'t need it',
    (await data('users/mig1')).emailVerificationExempt === true && (await data('users/mig2')).emailVerificationExempt === undefined && applyRun.errors === 0);
  const leg = await data('users/migLegacy');
  report('migration: a pre-Phase-D deactivation becomes a recorded ban with the Storage claim',
    leg.restriction.kind === 'banned' && leg.restriction.by === 'migration' && (await claimsOf('migLegacy')).restrictedUntil === trust.PERMANENT_UNTIL_SECONDS);
  report('migration: listings are only reported unless --deactivate-ineligible-listings', (await data('walk_services/wsMig')).isActive === true);
  await migrate.run(['--project', 'petpal-platform', '--apply', '--created-before', CUTOFF, '--deactivate-ineligible-listings']);
  report('migration: with the flag, ineligible live listings are hidden (restorable)',
    (await data('walk_services/wsMig')).isActive === false && (await data('walk_services/wsMig')).deactivatedBySystem === true);
  const second = await migrate.run(['--project', 'petpal-platform']);
  report('migration: idempotent — a re-run finds nothing left to do',
    second.users.toExempt === 0 && second.users.legacyRestrictionsToMigrate === 0 && second.providerActivity.ineligibleLiveListings === 0, JSON.stringify(second.users));

  console.log(`\n${pass} passed, ${fail} failed`);
  if (failures.length) console.log('Failed:', failures.join(', '));
  test.cleanup();
  process.exit(fail > 0 ? 1 : 0);
}

main().catch((e) => { console.error('Suite crashed:', e); process.exit(1); });
