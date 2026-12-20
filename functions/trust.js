// ─────────────────────────────────────────────────────────────────────────────
//  Trust & safety (Phase D)
//
//  SAFE-1  Account restrictions. users/{uid}.isActive == false means the
//          account is restricted: `suspendedUntil` (Timestamp) for a timed
//          suspension, null for a ban. All three fields (+ `restriction`, the
//          details) are written ONLY here (Admin SDK) — firestore.rules make
//          them server-only, so no user or client can lift their own
//          restriction. Enforcement is server-side everywhere:
//            • Firestore rules read the profile on every write that matters
//              (immediately effective, even for an already-signed-in session);
//            • Storage rules read the `restrictedUntil` custom claim, and
//              refresh tokens are revoked so the claim lands within the ID
//              token's lifetime (≤ 1 h) — Storage rules can't read Firestore
//              without an extra cross-service IAM grant (see the Phase D doc);
//            • callables check the profile through requireActiveAccount().
//          A restricted user can still sign in, read why, contact support,
//          read the privacy information and delete their account.
//
//  SAFE-2  Provider eligibility: role serviceProvider + isVerified + not
//          restricted. Ineligible providers can't publish listings, send
//          offers or accept bookings (rules + callables). When a provider
//          loses eligibility, their open activity is withdrawn here.
//
//  STORE-4 Blocking: users/{uid}/blocked/{otherUid}. Enforced in the rules for
//          conversations, messages, bookings, offers and comments, and in the
//          acceptServiceApplication callable.
//
//  AUTH-1  Verified email (token.email_verified) — or the server-only
//          `emailVerificationExempt` flag that the Phase D migration sets on
//          accounts that existed before email verification was required.
// ─────────────────────────────────────────────────────────────────────────────

const functions = require('firebase-functions/v1');
const admin = require('firebase-admin');

const { FieldValue, Timestamp } = admin.firestore;
function db() { return admin.firestore(); }

/** Server-only profile fields (see firestore.rules). */
const RESTRICTION_FIELDS = ['isActive', 'suspendedUntil', 'restriction'];
/** Token claim value for a permanent ban (seconds; year 3000). */
const PERMANENT_UNTIL_SECONDS = 32503680000;
const MAX_SUSPENSION_DAYS = 365;
const PROVIDER_ROLES = ['serviceProvider', 'service_provider', 'provider'];
const REASON_CODES = ['harassment', 'spam', 'fraud', 'inappropriate_content', 'safety', 'impersonation', 'terms_violation', 'other'];
const NOTE_MAX = 500;

function httpsError(code, message, details) {
  return new functions.https.HttpsError(code, message, details);
}

/** {restricted, kind, untilMs} for a profile's data. An expired suspension is not restricted. */
function restrictionState(data, now = Date.now()) {
  if (!data || data.isActive !== false) return { restricted: false, kind: null, untilMs: null };
  const until = data.suspendedUntil && typeof data.suspendedUntil.toMillis === 'function'
    ? data.suspendedUntil.toMillis() : null;
  if (until !== null && until <= now) return { restricted: false, kind: null, untilMs: null, expired: true };
  return { restricted: true, kind: until === null ? 'banned' : 'suspended', untilMs: until };
}

function isProviderRole(role) {
  return PROVIDER_ROLES.includes(role);
}

/** SAFE-2: may this profile offer services right now? */
function isProviderEligible(data, now = Date.now()) {
  return !!data && isProviderRole(data.role) && data.isVerified === true &&
    !restrictionState(data, now).restricted && data.accountDeletion !== 'pending';
}

/** AUTH-1 */
function hasVerifiedEmail(token, data) {
  return (token && token.email_verified === true) || (!!data && data.emailVerificationExempt === true);
}

async function profileOf(uid) {
  const snap = await db().collection('users').doc(uid).get();
  return snap.exists ? snap.data() : null;
}

/**
 * Callables: the caller's profile, or a permission-denied error if their
 * account is restricted. `details.reason` lets the app show the right message.
 */
async function requireActiveAccount(uid, now = Date.now()) {
  const data = await profileOf(uid);
  const state = restrictionState(data, now);
  if (state.restricted) {
    throw httpsError('permission-denied', 'This account is restricted.', {
      reason: 'account_restricted', kind: state.kind, until: state.untilMs,
    });
  }
  return data || {};
}

function requireVerifiedEmail(context, data) {
  if (!hasVerifiedEmail(context.auth && context.auth.token, data)) {
    throw httpsError('failed-precondition', 'Verify your email address first.', { reason: 'email_not_verified' });
  }
}

/** STORE-4: has either user blocked the other? */
async function isBlockedEitherWay(a, b) {
  if (!a || !b || a === b) return false;
  const users = db().collection('users');
  const [x, y] = await db().getAll(users.doc(a).collection('blocked').doc(b), users.doc(b).collection('blocked').doc(a));
  return x.exists || y.exists;
}

/**
 * Applies [patch] to the user's custom claims (null removes a key) without
 * dropping the others — setUserRole's `role` and the restriction claim live
 * side by side.
 */
async function mergeClaims(uid, patch) {
  const user = await admin.auth().getUser(uid);
  const claims = { ...(user.customClaims || {}) };
  for (const [k, v] of Object.entries(patch)) {
    if (v === null || v === undefined) delete claims[k]; else claims[k] = v;
  }
  await admin.auth().setCustomUserClaims(uid, claims);
}

/** The `restrictedUntil` claim value for a profile (null = no claim). */
function restrictionClaimFor(data, now = Date.now()) {
  const s = restrictionState(data, now);
  if (!s.restricted) return null;
  return s.untilMs === null ? PERMANENT_UNTIL_SECONDS : Math.ceil(s.untilMs / 1000);
}

/** Sets the Storage-facing claim from the profile's current (committed) state. */
async function syncRestrictionClaim(uid, now = Date.now()) {
  const value = restrictionClaimFor(await profileOf(uid), now);
  try {
    const user = await admin.auth().getUser(uid);
    const current = (user.customClaims || {}).restrictedUntil;
    if ((current === undefined ? null : current) === value) return value; // already right — no write
    await mergeClaims(uid, { restrictedUntil: value });
  } catch (e) {
    if (e.code !== 'auth/user-not-found') throw e;
  }
  return value;
}

async function audit(entry) {
  await db().collection('admin_audit').add({ ...entry, createdAt: FieldValue.serverTimestamp() });
}

async function notify(userId, title, body, type, extra = {}) {
  if (!userId) return;
  await db().collection('notifications').add({
    userId, title, body, type, isRead: false, data: extra, createdAt: FieldValue.serverTimestamp(),
  }).catch((e) => console.error('[trust] notification failed:', e.code || e.message));
}

/** Runs [update] on every doc of [query], in batches. Returns the docs touched. */
async function updateAll(query, updateFor) {
  const snap = await query.get();
  let batch = db().batch();
  let n = 0;
  const touched = [];
  for (const doc of snap.docs) {
    const u = updateFor(doc);
    if (!u) continue;
    if (u === 'delete') batch.delete(doc.ref); else batch.update(doc.ref, u);
    touched.push(doc);
    if (++n % 400 === 0) { await batch.commit(); batch = db().batch(); }
  }
  if (n % 400 !== 0) await batch.commit();
  return touched;
}

/** Booking statuses that still involve both parties. */
const OPEN_BOOKING_STATUSES = ['pending', 'accepted', 'awaitingConfirmation'];

/** When the booked service starts (walk: requestedDate, sitting: startDate), in ms, or null. */
function bookingStartMs(b) {
  const t = b.startDate || b.requestedDate;
  return t && typeof t.toMillis === 'function' ? t.toMillis() : null;
}

/**
 * What happens to an open booking when [party] ('provider' | 'owner') can no
 * longer take part. Nothing is ever deleted — the booking record stays for
 * both parties, support and dispute resolution:
 *   • pending, or accepted and not started yet → cancelled by the system
 *     (onBookingStatusChange tells the other party);
 *   • accepted and already under way, or awaiting the owner's confirmation →
 *     the status is KEPT (the service may be happening right now, and the
 *     completion/dispute flow must stay possible) and the booking is flagged
 *     `partyUnavailable`, so the other party is told and can cancel, confirm,
 *     or contact support.
 * Returns the update, or null when there's nothing to do (idempotent).
 */
function bookingWithdrawal(b, party, reasonCode, now) {
  if (b.isMock === true || !OPEN_BOOKING_STATUSES.includes(b.status)) return null;
  const start = bookingStartMs(b);
  if (b.status === 'pending' || (b.status === 'accepted' && (start === null || start > now))) {
    return { status: 'cancelled', cancelledBy: 'system', cancellationReason: reasonCode, unavailableParty: party };
  }
  if (b.partyUnavailable === party) return null;
  return { partyUnavailable: party, partyUnavailableReason: reasonCode, partyUnavailableAt: Timestamp.fromMillis(now) };
}

/** Withdraws [party]'s open bookings (see bookingWithdrawal) and notifies the other side of kept ones. */
async function withdrawBookings(uid, party, reasonCode, now) {
  const field = party === 'provider' ? 'providerUid' : 'ownerUid';
  const touched = await updateAll(
    db().collection('booking_requests').where(field, '==', uid).where('status', 'in', OPEN_BOOKING_STATUSES),
    (doc) => bookingWithdrawal(doc.data(), party, reasonCode, now));
  let cancelled = 0;
  let kept = 0;
  for (const doc of touched) {
    const b = doc.data();
    const u = bookingWithdrawal(b, party, reasonCode, now);
    if (u && u.status === 'cancelled') { cancelled++; continue; }
    kept++;
    // The status didn't change, so onBookingStatusChange won't run: tell the
    // other party here. The reason is private and isn't disclosed.
    if (party === 'provider') {
      await notify(b.ownerUid, 'נותן/ת השירות אינו/ה זמין/ה',
        `${b.providerName || 'נותן/ת השירות'} אינו/ה זמין/ה יותר בפלטפורמה. ההזמנה נשמרה — ניתן לאשר את סיום השירות, לבטל, או לפנות לתמיכה.`,
        'bookingPartyUnavailable', { bookingId: doc.id });
    } else {
      await notify(b.providerUid, 'בעל/ת החיה אינו/ה זמין/ה',
        `${b.ownerName || 'בעל/ת החיה'} אינו/ה זמין/ה יותר בפלטפורמה. ההזמנה נשמרה — לשאלות ניתן לפנות לתמיכה.`,
        'bookingPartyUnavailable', { bookingId: doc.id });
    }
  }
  return { bookingsCancelled: cancelled, bookingsKeptForReview: kept };
}

/**
 * SAFE-2: a provider who can no longer offer services (restricted, or their
 * verification was revoked). Their live listings are hidden (flagged
 * `deactivatedBySystem` so they come back automatically when the provider is
 * eligible again — listings the provider had switched off themselves are
 * never touched, so they stay off), their pending offers are withdrawn, and
 * their open bookings are handled by bookingWithdrawal. Completed history is
 * untouched.
 */
async function withdrawProviderActivity(uid, reasonCode, now = Date.now()) {
  const d = db();
  const result = {};
  for (const col of ['walk_services', 'sitting_services']) {
    result[col] = (await updateAll(d.collection(col).where('providerUid', '==', uid).where('isActive', '==', true),
      () => ({ isActive: false, deactivatedBySystem: true }))).length;
  }
  result.offersWithdrawn = (await updateAll(
    d.collectionGroup('applications').where('providerUid', '==', uid).where('status', '==', 'pending'),
    () => 'delete')).length;
  Object.assign(result, await withdrawBookings(uid, 'provider', reasonCode, now));
  return result;
}

/**
 * SAFE-1: a restricted account's open owner-side activity: open requests are
 * closed and open bookings handled by bookingWithdrawal (the provider is told;
 * the restricted user's details and the reason aren't disclosed).
 */
async function withdrawOwnerActivity(uid, reasonCode, now = Date.now()) {
  const d = db();
  const result = {};
  for (const col of ['walk_requests', 'sitting_requests']) {
    result[col] = (await updateAll(d.collection(col).where('ownerUid', '==', uid).where('status', '==', 'open'),
      () => ({ status: 'closed', closedBySystem: true }))).length;
  }
  Object.assign(result, await withdrawBookings(uid, 'owner', reasonCode, now));
  return result;
}

/** Brings back listings the system hid, once the provider is eligible again. */
async function restoreProviderListings(uid) {
  const d = db();
  const data = await profileOf(uid);
  if (!isProviderEligible(data)) return 0;
  let n = 0;
  for (const col of ['walk_services', 'sitting_services']) {
    n += (await updateAll(d.collection(col).where('providerUid', '==', uid).where('deactivatedBySystem', '==', true),
      () => ({ isActive: true, deactivatedBySystem: FieldValue.delete() }))).length;
  }
  return n;
}

/**
 * SAFE-1 upkeep (hourly, trustMaintenance): suspensions whose end has passed.
 * The rules and callables already stop restricting at `suspendedUntil`, but
 * the account is tidied up here so nothing stays half-restricted: the profile
 * becomes active again, the `restrictedUntil` claim is removed, listings the
 * system hid come back (only if the provider is eligible — never listings the
 * provider switched off, never cancelled bookings) and it's audited.
 * Transactional per account, so a concurrent admin action (a new ban or a
 * lift) always wins; bans (suspendedUntil null) are never matched.
 */
async function expireSuspensions(now = Date.now(), limit = 200) {
  const d = db();
  const snap = await d.collection('users')
    .where('isActive', '==', false)
    .where('suspendedUntil', '<=', Timestamp.fromMillis(now))
    .limit(limit).get();
  const result = { expired: 0, listingsRestored: 0, skipped: 0 };
  for (const doc of snap.docs) {
    const outcome = await d.runTransaction(async (tx) => {
      const fresh = await tx.get(doc.ref);
      const data = fresh.data();
      if (!data || data.isActive !== false || !data.suspendedUntil || restrictionState(data, now).restricted) {
        return { applied: false };
      }
      tx.update(doc.ref, { isActive: true, suspendedUntil: FieldValue.delete(), restriction: FieldValue.delete() });
      return { applied: true, previous: data.restriction || null };
    });
    if (!outcome.applied) { result.skipped++; continue; }
    const previous = outcome.previous;
    await syncRestrictionClaim(doc.id, now);
    result.expired++;
    result.listingsRestored += await restoreProviderListings(doc.id);
    await audit({
      action: 'restriction_expired', actorUid: 'system', targetUid: doc.id,
      reasonCode: previous ? previous.reasonCode || null : null,
    });
  }
  return result;
}

/**
 * SAFE-1/SAFE-2 reconciliation (hourly, trustMaintenance). A booking accept
 * or offer that raced a restriction (its rule check read the profile just
 * before the restriction committed) could slip past the one-off withdrawal
 * in setUserRestriction. Re-running the withdrawal for every currently
 * restricted account catches it — it's idempotent, so nothing is cancelled,
 * flagged or notified twice — and re-syncs the Storage claim (no write when
 * it's already right).
 */
async function reconcileRestrictedAccounts(now = Date.now(), limit = 200) {
  const snap = await db().collection('users').where('isActive', '==', false).limit(limit).get();
  const result = { checked: 0, bookingsCancelled: 0, bookingsKeptForReview: 0, listingsHidden: 0, offersWithdrawn: 0 };
  for (const doc of snap.docs) {
    const data = doc.data();
    const state = restrictionState(data, now);
    if (!state.restricted || data.isMock === true) continue;
    result.checked++;
    const code = state.kind === 'banned' ? 'account_banned' : 'account_suspended';
    const o = await withdrawOwnerActivity(doc.id, code, now);
    result.bookingsCancelled += o.bookingsCancelled;
    result.bookingsKeptForReview += o.bookingsKeptForReview;
    if (isProviderRole(data.role)) {
      const p = await withdrawProviderActivity(doc.id, code, now);
      result.bookingsCancelled += p.bookingsCancelled;
      result.bookingsKeptForReview += p.bookingsKeptForReview;
      result.listingsHidden += (p.walk_services || 0) + (p.sitting_services || 0);
      result.offersWithdrawn += p.offersWithdrawn;
    }
    await syncRestrictionClaim(doc.id, now);
  }
  return result;
}

function cleanNote(note) {
  if (note === undefined || note === null) return null;
  if (typeof note !== 'string') throw httpsError('invalid-argument', 'note must be text.');
  const t = note.trim().slice(0, NOTE_MAX);
  return t || null;
}

/** Admin check inside a transaction-free read (callers verify again where it matters). */
async function requireAdmin(uid) {
  const data = await profileOf(uid);
  if (!data || data.role !== 'admin' || restrictionState(data).restricted) {
    throw httpsError('permission-denied', 'Admins only.');
  }
  return data;
}

/**
 * SAFE-1: suspend (for `days`), ban, or lift. Admin-only, audited, never on
 * an admin account (demote first, through setUserRole) or on yourself.
 */
async function setUserRestriction({ actorUid, targetUid, action, days, reasonCode, note }, now = Date.now()) {
  if (!['suspend', 'ban', 'lift'].includes(action)) throw httpsError('invalid-argument', 'Unknown action.');
  if (typeof targetUid !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(targetUid)) {
    throw httpsError('invalid-argument', 'targetUid is required.');
  }
  if (targetUid === actorUid) throw httpsError('failed-precondition', 'You cannot restrict your own account.', { reason: 'self' });
  if (action !== 'lift' && !REASON_CODES.includes(reasonCode)) throw httpsError('invalid-argument', 'A valid reason is required.');
  let untilMs = null;
  if (action === 'suspend') {
    if (!Number.isInteger(days) || days < 1 || days > MAX_SUSPENSION_DAYS) {
      throw httpsError('invalid-argument', `days must be 1–${MAX_SUSPENSION_DAYS}.`);
    }
    untilMs = now + days * 86_400_000;
  }
  const cleanedNote = cleanNote(note);

  const d = db();
  const actorRef = d.collection('users').doc(actorUid);
  const targetRef = d.collection('users').doc(targetUid);
  const { target, previous } = await d.runTransaction(async (tx) => {
    const [actor, tgt] = await tx.getAll(actorRef, targetRef);
    const a = actor.data();
    if (!a || a.role !== 'admin' || restrictionState(a, now).restricted) throw httpsError('permission-denied', 'Admins only.');
    if (!tgt.exists) throw httpsError('not-found', 'User not found.');
    const t = tgt.data();
    if (t.role === 'admin') {
      throw httpsError('failed-precondition', 'Admins cannot be restricted. Change the role first.', { reason: 'target_admin' });
    }
    const prev = restrictionState(t, now);
    if (action === 'lift') {
      tx.update(targetRef, { isActive: true, suspendedUntil: FieldValue.delete(), restriction: FieldValue.delete() });
    } else {
      tx.update(targetRef, {
        isActive: false,
        suspendedUntil: untilMs === null ? null : Timestamp.fromMillis(untilMs),
        restriction: {
          kind: action === 'ban' ? 'banned' : 'suspended',
          reasonCode,
          note: cleanedNote,
          at: Timestamp.fromMillis(now),
          by: actorUid,
        },
      });
    }
    return { target: t, previous: prev };
  });

  // The claim mirrors the profile as committed — read again after the
  // transaction, so when two admins act at once the claim ends up matching
  // whichever decision Firestore committed last, not whichever call finished last.
  await syncRestrictionClaim(targetUid, now);
  if (action !== 'lift') {
    // Existing sessions: the next token refresh fails, so the client has to
    // sign in again and gets a token carrying the claim. Firestore rules
    // already deny the restricted account's writes from this moment on.
    await admin.auth().revokeRefreshTokens(targetUid).catch((e) => {
      if (e.code !== 'auth/user-not-found') throw e;
    });
  }

  let sideEffects = {};
  if (action === 'lift') {
    sideEffects.listingsRestored = await restoreProviderListings(targetUid);
  } else {
    const code = action === 'ban' ? 'account_banned' : 'account_suspended';
    sideEffects = { ...(await withdrawOwnerActivity(targetUid, code, now)) };
    if (isProviderRole(target.role)) sideEffects.provider = await withdrawProviderActivity(targetUid, code, now);
  }

  await audit({
    action: action === 'lift' ? 'lift_restriction' : (action === 'ban' ? 'ban_user' : 'suspend_user'),
    actorUid,
    targetUid,
    reasonCode: action === 'lift' ? null : reasonCode,
    note: cleanedNote,
    suspendedUntil: untilMs === null ? null : Timestamp.fromMillis(untilMs),
    previousState: previous.restricted ? previous.kind : 'active',
  });
  return { action, untilMs, sideEffects };
}

/**
 * SAFE-2: an admin decides a verification request. Approve → the provider is
 * verified (and listings the system had hidden come back); reject → the
 * request is closed with notes and the provider can submit again.
 * `revoke` removes an existing verification (the provider's activity is
 * withdrawn, see withdrawProviderActivity).
 */
async function reviewVerification({ actorUid, requestId, targetUid, decision, notes }, now = Date.now()) {
  if (!['approve', 'reject', 'revoke'].includes(decision)) throw httpsError('invalid-argument', 'Unknown decision.');
  const cleanedNotes = cleanNote(notes);
  const d = db();
  const actorRef = d.collection('users').doc(actorUid);

  if (decision === 'revoke') {
    if (typeof targetUid !== 'string' || !targetUid) throw httpsError('invalid-argument', 'targetUid is required.');
    const targetRef = d.collection('users').doc(targetUid);
    await d.runTransaction(async (tx) => {
      const [actor, tgt] = await tx.getAll(actorRef, targetRef);
      const a = actor.data();
      if (!a || a.role !== 'admin' || restrictionState(a, now).restricted) throw httpsError('permission-denied', 'Admins only.');
      if (!tgt.exists) throw httpsError('not-found', 'User not found.');
      tx.update(targetRef, { isVerified: false });
    });
    const withdrawn = await withdrawProviderActivity(targetUid, 'verification_revoked', now);
    await audit({ action: 'revoke_verification', actorUid, targetUid, note: cleanedNotes });
    await notify(targetUid, 'האימות בוטל', 'אימות הזהות שלך כנותן/ת שירות בוטל. ניתן להגיש בקשת אימות חדשה.', 'verificationRevoked');
    return { decision, withdrawn };
  }

  if (typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(requestId)) {
    throw httpsError('invalid-argument', 'requestId is required.');
  }
  const reqRef = d.collection('verification_requests').doc(requestId);
  const userId = await d.runTransaction(async (tx) => {
    const [actor, req] = await tx.getAll(actorRef, reqRef);
    const a = actor.data();
    if (!a || a.role !== 'admin' || restrictionState(a, now).restricted) throw httpsError('permission-denied', 'Admins only.');
    if (!req.exists) throw httpsError('not-found', 'Request not found.');
    const r = req.data();
    if (r.status !== 'pending') throw httpsError('failed-precondition', 'This request was already decided.', { reason: 'already_decided' });
    if (!r.userId) throw httpsError('failed-precondition', 'The request has no user.');
    const userRef = d.collection('users').doc(r.userId);
    const user = await tx.get(userRef);
    tx.update(reqRef, {
      status: decision === 'approve' ? 'approved' : 'rejected',
      notes: cleanedNotes,
      reviewedBy: actorUid,
      resolvedAt: FieldValue.serverTimestamp(),
    });
    if (decision === 'approve' && user.exists) tx.update(userRef, { isVerified: true });
    return r.userId;
  });

  let restored = 0;
  if (decision === 'approve') restored = await restoreProviderListings(userId);
  await audit({
    action: decision === 'approve' ? 'approve_verification' : 'reject_verification',
    actorUid, targetUid: userId, requestId, note: cleanedNotes,
  });
  if (decision === 'approve') {
    await notify(userId, 'האימות אושר', 'זהותך אומתה. כעת ניתן לפרסם שירותים ולקבל הזמנות.', 'verificationApproved');
  } else {
    await notify(userId, 'בקשת האימות נדחתה', cleanedNotes
      ? `בקשת האימות נדחתה: ${cleanedNotes}. ניתן להגיש בקשה חדשה.`
      : 'בקשת האימות נדחתה. ניתן להגיש בקשה חדשה מתוך הפרופיל.', 'verificationRejected');
  }
  return { decision, userId, listingsRestored: restored };
}

module.exports = {
  RESTRICTION_FIELDS,
  PERMANENT_UNTIL_SECONDS,
  MAX_SUSPENSION_DAYS,
  REASON_CODES,
  restrictionState,
  isProviderRole,
  isProviderEligible,
  hasVerifiedEmail,
  profileOf,
  requireActiveAccount,
  requireVerifiedEmail,
  requireAdmin,
  isBlockedEitherWay,
  mergeClaims,
  restrictionClaimFor,
  syncRestrictionClaim,
  withdrawProviderActivity,
  withdrawOwnerActivity,
  restoreProviderListings,
  expireSuspensions,
  reconcileRestrictedAccounts,
  bookingWithdrawal,
  OPEN_BOOKING_STATUSES,
  setUserRestriction,
  reviewVerification,
};
