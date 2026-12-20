'use strict';
// Firestore event handlers with side effects that must happen once per
// logical event (Phase F-3). index.js wraps them as 1st-gen triggers; the
// same handlers can be wrapped by 2nd-gen triggers during the F-5 migration
// and both deliveries of one write produce one effect, because every key is
// derived from the document write (idempotency.docEventKey), not from the
// delivery's event id. `context` only needs { params, eventId }.

const fb = require('./firebase');
const idem = require('./idempotency');
const moderation = require('./moderation');
const trust = require('./trust');

// ─────────────────────────────────────────────────────────────────────────────
//  Booking conflict helpers (also used by checkProviderAvailability)
// ─────────────────────────────────────────────────────────────────────────────

/** Normalises a booking to a date-only [start, end] day span, or null. */
function bookingDayRange(bk) {
  const toDate = (ts) =>
    ts && typeof ts.toDate === 'function' ? ts.toDate() : (ts instanceof Date ? ts : null);
  const dateOnly = (d) =>
    new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));

  if (bk.serviceType === 'sitting') {
    const s = toDate(bk.startDate);
    const e = toDate(bk.endDate);
    if (!s || !e) return null;
    return { start: dateOnly(s), end: dateOnly(e) };
  }
  const d = toDate(bk.requestedDate);
  if (!d) return null;
  return { start: dateOnly(d), end: dateOnly(d) };
}

/** 'HH:mm' → minutes since midnight, or null when unparseable. */
function timeToMinutes(hhmm) {
  if (!hhmm || typeof hhmm !== 'string') return null;
  const parts = hhmm.split(':');
  if (parts.length !== 2) return null;
  const h = parseInt(parts[0], 10);
  const m = parseInt(parts[1], 10);
  if (Number.isNaN(h) || Number.isNaN(m)) return null;
  return h * 60 + m;
}

/**
 * True when two bookings can't both be honoured:
 *  - their day spans intersect, AND
 *  - if both are single-day walks on the same day, their times are within 90
 *    minutes (two walks hours apart don't actually clash); a sitting on either
 *    side, or any multi-day overlap, always conflicts.
 */
function bookingsConflict(a, b) {
  const ra = bookingDayRange(a);
  const rb = bookingDayRange(b);
  if (!ra || !rb) return false;
  if (ra.end < rb.start || rb.end < ra.start) return false; // disjoint days

  const aWalk = a.serviceType !== 'sitting';
  const bWalk = b.serviceType !== 'sitting';
  const sameSingleDay = aWalk && bWalk &&
    ra.start.getTime() === ra.end.getTime() &&
    rb.start.getTime() === rb.end.getTime() &&
    ra.start.getTime() === rb.start.getTime();

  if (sameSingleDay) {
    const ta = timeToMinutes(a.preferredTime);
    const tb = timeToMinutes(b.preferredTime);
    if (ta == null || tb == null) return true; // unknown time → assume clash
    return Math.abs(ta - tb) < 90;
  }
  return true;
}

/** Statuses in which the pet is committed to the booking's slot. */
const COMMITTED = ['accepted', 'awaitingConfirmation', 'completed'];

// ─────────────────────────────────────────────────────────────────────────────
//  Booking notifications
// ─────────────────────────────────────────────────────────────────────────────

/** New booking request → tell the provider. Once per booking. */
async function bookingCreated(snap, context) {
  const d = snap.data() || {};
  if (d.isMock === true) return null; // don't notify for seeded demo data
  // Bookings created from an accepted offer are born 'accepted' and the
  // acceptServiceApplication function sends its own notification — a generic
  // "new booking request" here would be wrong and duplicate it.
  if (d.fromApplication === true) return null;
  if (!d.providerUid) return null;
  const ownerName = d.ownerName || 'משתמש';
  const key = idem.docEventKey('booking_created', snap, context.eventId);
  const plan = idem.notificationPlan(key, [{
    userId: d.providerUid,
    title: 'בקשת הזמנה חדשה',
    body: `${ownerName} שלח/ה אליך בקשת הזמנה`,
    type: 'bookingNew',
    bookingId: context.params.bookingId,
  }], idem.writeTimeOf(snap));
  await idem.runOnce(key, async (tx) => { await plan.load(tx); plan.write(tx); });
  return null;
}

/** The notifications one status move produces (0, 1 or 2). Pure. */
function statusNotifications(before, after) {
  const ownerUid = after.ownerUid;
  const providerUid = after.providerUid;
  const ownerName = after.ownerName || 'בעל החיות';
  const providerName = after.providerName || 'הנותן שירות';
  const prev = before.status;
  const next = after.status;

  if (next === 'accepted' && prev === 'pending') {
    return [{ userId: ownerUid, title: 'הזמנה אושרה', body: `${providerName} אישר/ה את ההזמנה שלך`, type: 'bookingAccepted' }];
  }
  if (next === 'accepted' && prev === 'awaitingConfirmation') {
    // owner disputed the provider's completion request
    return [{ userId: providerUid, title: 'השירות טרם הושלם', body: `${ownerName} ציין/ה שהשירות עדיין לא בוצע`, type: 'bookingCompletionDisputed' }];
  }
  if (next === 'awaitingConfirmation') {
    return [{ userId: ownerUid, title: 'אישור סיום שירות', body: `${providerName} סימן/ה שהשירות הושלם. אשר/י כדי לדרג את החוויה`, type: 'bookingCompletionRequested' }];
  }
  if (next === 'completed') {
    return [{ userId: providerUid, title: 'השירות אושר', body: `${ownerName} אישר/ה שהשירות הושלם`, type: 'bookingCompleted' }];
  }
  if (next === 'declined') {
    // System auto-decline (owner confirmed an overlapping booking elsewhere)
    // is NOT a provider rejection — notify both sides with the real reason
    // instead of the misleading "provider declined your request".
    if (after.autoDeclined === true) {
      return [
        { userId: ownerUid, title: 'הזמנה חופפת בוטלה', body: `אישרת הזמנה חופפת, לכן הבקשה אצל ${providerName} בוטלה אוטומטית`, type: 'bookingCancelled' },
        { userId: providerUid, title: 'בקשה בוטלה', body: `${ownerName} אישר/ה הזמנה חופפת אחרת, לכן הבקשה בוטלה`, type: 'bookingCancelled' },
      ];
    }
    return [{ userId: ownerUid, title: 'הזמנה נדחתה', body: `${providerName} דחה/תה את ההזמנה שלך`, type: 'bookingDeclined' }];
  }
  if (next === 'expired') {
    // Set by the expireStaleBookings scheduler when a pending request's date
    // passed without the provider responding. Reuse the 'bookingDeclined'
    // notification type so the client (whose enum may not know 'expired')
    // still renders a sensible icon and routes to the bookings screen.
    return [{ userId: ownerUid, title: 'בקשת הזמנה פגה', body: `הבקשה אצל ${providerName} פגה מכיוון שלא אושרה במועד`, type: 'bookingDeclined' }];
  }
  if (next === 'cancelled') {
    // Firestore triggers don't carry the identity of who made the write,
    // so the client stamps `cancelledBy` (validated by firestore.rules to
    // match the actual auth.uid's role) and we use it to notify whichever
    // party didn't do the cancelling.
    // Phase D: cancelled by the system because one party can no longer take
    // part (restricted account, provider verification revoked). Only the
    // other party is told, and without the reason — that's private.
    if (after.cancelledBy === 'system') {
      return [after.unavailableParty === 'owner'
        ? { userId: providerUid, title: 'הזמנה בוטלה', body: `ההזמנה עם ${ownerName} בוטלה על ידי המערכת`, type: 'bookingCancelled' }
        : { userId: ownerUid, title: 'הזמנה בוטלה', body: `${providerName} אינו/ה זמין/ה יותר, ולכן ההזמנה בוטלה. ניתן להזמין נותן שירות אחר.`, type: 'bookingCancelled' }];
    }
    return [after.cancelledBy === 'provider'
      ? { userId: ownerUid, title: 'הזמנה בוטלה', body: `${providerName} ביטל/ה את ההזמנה`, type: 'bookingCancelled' }
      : { userId: providerUid, title: 'הזמנה בוטלה', body: `${ownerName} ביטל/ה את ההזמנה`, type: 'bookingCancelled' }];
  }
  return [];
}

/**
 * Booking status change → tell the other party the right thing, and on the
 * pending→accepted edge decline the owner's other overlapping pending
 * requests (C2). Notifications and declines commit with the event's ledger
 * record in one transaction:
 *  - a repeated delivery changes nothing;
 *  - a failure anywhere before the commit leaves nothing, so a retry redoes
 *    all of it (no half-applied event);
 *  - a pending booking that its provider accepts at the same moment is read
 *    inside the transaction, so it is never overwritten to 'declined';
 *  - a stale accept event (the booking was cancelled since) still notifies
 *    what happened, but no longer declines anything.
 */
async function bookingStatusChanged(change, context) {
  const before = change.before.data() || {};
  const after = change.after.data() || {};
  if (after.isMock === true) return null;
  if (before.status === after.status) return null; // only act on status moves

  const bookingId = context.params.bookingId;
  const items = statusNotifications(before, after)
    .filter((n) => n.userId)
    .map((n) => ({ ...n, bookingId }));
  const acceptEdge = before.status === 'pending' && after.status === 'accepted';
  if (items.length === 0 && !acceptEdge) return null;

  const db = fb.db();
  const bookingRef = db.collection('booking_requests').doc(bookingId);
  const key = idem.docEventKey('booking_status', change.after, context.eventId);
  const plan = idem.notificationPlan(key, items, idem.writeTimeOf(change.after));
  const { result } = await idem.runOnce(key, async (tx) => {
    await plan.load(tx);
    let conflicts = [];
    if (acceptEdge && after.ownerUid) {
      const current = await tx.get(bookingRef);
      const cur = current.exists ? current.data() : null;
      if (cur && COMMITTED.includes(cur.status)) {
        const pending = await tx.get(db.collection('booking_requests')
          .where('ownerUid', '==', after.ownerUid)
          .where('status', '==', 'pending'));
        conflicts = pending.docs.filter((doc) => doc.id !== bookingId &&
          (doc.data() || {}).isMock !== true && bookingsConflict(cur, doc.data() || {}));
      }
    }
    plan.write(tx);
    conflicts.forEach((doc) => tx.update(doc.ref, { status: 'declined', autoDeclined: true }));
    return { declined: conflicts.length };
  });
  if (result && result.declined) console.log(`[onBookingStatusChange] ${bookingId}: auto-declined ${result.declined}`);
  return null;
}

// ─────────────────────────────────────────────────────────────────────────────
//  Review rating aggregation
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Keeps the provider's ratingAverage/reviewCount (users doc and every listing
 * they own) in step with their reviews. Only the Admin SDK writes these.
 *
 * Each review write is applied once (ledger, same transaction). The provider
 * doc also keeps `ratingSum`, and every event adds a delta to (ratingSum,
 * reviewCount) — +rating and +1 for a new review, new−old for a rating edit —
 * so the result doesn't depend on the order events arrive in: an edit
 * processed before its review's create still ends at the right totals.
 * Providers without ratingSum (written before F-3) start from avg × count.
 */
async function reviewWritten(change, context) {
  const after = change.after.exists ? change.after.data() : null;
  if (!after) return null; // review deletes don't affect aggregates here
  if (after.isMock === true) return null;

  const providerId = after.providerId;
  if (!providerId) return null;

  const before = change.before.exists ? change.before.data() : null;
  const isNew = !before;
  const oldRating = before ? Number(before.rating) : null;
  const newRating = Number(after.rating);
  if (!Number.isFinite(newRating)) return null;

  // Rating unchanged (e.g. a comment-only edit) — nothing to recompute.
  if (!isNew && oldRating === newRating) return null;

  const db = fb.db();
  const providerRef = db.collection('users').doc(providerId);
  const key = idem.docEventKey('review', change.after, context.eventId);
  const plan = idem.notificationPlan(key, isNew ? [{
    userId: providerId,
    title: 'חוות דעת חדשה',
    body: `קיבלת חוות דעת עם דירוג ${newRating} כוכבים`,
    type: 'newReview',
    bookingId: after.bookingId,
  }] : [], idem.writeTimeOf(change.after));

  await idem.runOnce(key, async (tx) => {
    const providerSnap = await tx.get(providerRef);
    const [sitting, walk] = await Promise.all([
      tx.get(db.collection('sitting_services').where('providerUid', '==', providerId)),
      tx.get(db.collection('walk_services').where('providerUid', '==', providerId)),
    ]);
    await plan.load(tx);

    const p = providerSnap.data() || {};
    const count = Number(p.reviewCount) || 0;
    const avg = Number(p.ratingAverage) || 0;
    const sum = Number.isFinite(p.ratingSum) ? p.ratingSum : avg * count;
    const newCount = count + (isNew ? 1 : 0);
    const newSum = sum + (isNew ? newRating : newRating - (Number.isFinite(oldRating) ? oldRating : 0));
    // Mid-way through out-of-order events the totals can be transiently
    // off (an edit's delta before its create's +1); the shown average stays
    // in range, and the totals converge once every event is applied.
    const newAvg = newCount > 0 ? Math.min(5, Math.max(0, newSum / newCount)) : 0;

    tx.set(providerRef, { ratingAverage: newAvg, reviewCount: newCount, ratingSum: newSum }, { merge: true });
    for (const doc of [...sitting.docs, ...walk.docs]) {
      tx.update(doc.ref, { rating: newAvg, reviewCount: newCount });
    }
    plan.write(tx);
  });
  return null;
}

// ─────────────────────────────────────────────────────────────────────────────
//  Chat push notifications
// ─────────────────────────────────────────────────────────────────────────────

/** How long onMessageCreate waits before its second preview/notification scrub. */
const MESSAGE_SCRUB_RETRY_MS = Number(process.env.MESSAGE_SCRUB_RETRY_MS || 4000);
/** Push lease: longer than a send can take, short enough to recover a crashed one quickly. */
const PUSH_LEASE_MS = 60_000;

/**
 * STORE-4: removes a hidden message's text from the conversation preview and
 * from the recipient's in-app "new message" notifications (the sending client
 * writes both; it shortens the notification body to 80 characters).
 */
async function scrubMessagePreview(db, convoRef, recipientId, conversationId, text) {
  const preview = text.length > 80 ? text.substring(0, 80) : text;
  await db.runTransaction(async (tx) => {
    const c = await tx.get(convoRef);
    if (c.exists && (c.data().lastMessage === text || c.data().lastMessage === preview)) {
      tx.update(convoRef, { lastMessage: moderation.HIDDEN_PLACEHOLDER });
    }
  }).catch((e) => console.error('[onMessageCreate] preview cleanup failed:', e.code || e.message));
  const notes = await db.collection('notifications')
    .where('userId', '==', recipientId).where('data.conversationId', '==', conversationId).get()
    .catch(() => null);
  if (notes) {
    await Promise.all(notes.docs
      .filter((n) => n.data().type === 'newMessage' && (n.data().body === preview || n.data().body === text))
      .map((n) => n.ref.delete().catch(() => {})));
  }
}

/**
 * New chat message → moderation screen, then an FCM push to the recipient.
 *
 * FCM can't join a Firestore transaction, so exactly-once delivery can't be
 * guaranteed. The push runs under a lease keyed by the message write:
 *  - concurrent duplicate deliveries: one sends, the others skip;
 *  - later duplicates: skip (recorded 'done');
 *  - a send that throws releases the lease, so a redelivery can retry;
 *  - a crash after FCM accepted the message but before 'done' was recorded
 *    can lead to one repeat after the lease expires. The push carries the
 *    message id as its Android tag / APNs collapse id, so a repeat replaces
 *    the shown notification instead of adding a second one.
 * We prefer a rare collapsed repeat over a missed message notification.
 */
async function messageCreated(snap, context) {
  const msg = snap.data() || {};
  // Context cards (offer-sheet previews) carry no human-readable text and
  // never drive the in-app notification either — nothing to push.
  if (msg.type === 'context' || !msg.text) return null;

  const db = fb.db();
  const conversationId = context.params.conversationId;
  const messageId = context.params.messageId;
  const convoSnap = await db.collection('conversations').doc(conversationId).get();
  const convo = convoSnap.data();
  if (!convo) return null;

  const participants = convo.participants || [];
  const recipientId = participants.find((uid) => uid !== msg.senderId);
  if (!recipientId) return null;

  // STORE-4: offensive messages are hidden and reported, and never pushed.
  const hits = await moderation.screenNewContent({
    ref: snap.ref, text: msg.text, type: 'message', targetId: messageId,
    parentId: conversationId, authorUid: msg.senderId,
  });
  if (hits.length > 0) {
    // The sender's client also wrote the text into the thread preview and
    // the recipient's in-app notification — take it out of both. The
    // client's writes can land after this runs, so a second pass follows a
    // few seconds later.
    await scrubMessagePreview(db, convoSnap.ref, recipientId, conversationId, msg.text);
    await new Promise((r) => setTimeout(r, MESSAGE_SCRUB_RETRY_MS));
    await scrubMessagePreview(db, convoSnap.ref, recipientId, conversationId, msg.text);
    return null;
  }

  // STORE-4: a block made between the message being written and this
  // trigger running (or an older build's send racing the block) — no push.
  if (await trust.isBlockedEitherWay(msg.senderId, recipientId)) return null;

  const key = idem.docEventKey('chat_push', snap, context.eventId);
  const outcome = await idem.withLease(key, { leaseMs: PUSH_LEASE_MS }, async () => {
    // Push tokens live in the private account doc (SEC-1); during the
    // migration window a legacy copy may still sit on the public profile.
    const recipientRef = db.collection('users').doc(recipientId);
    const accountRef = recipientRef.collection('private').doc('account');
    const [profileSnap, accountSnap] = await db.getAll(recipientRef, accountRef);
    const tokens = [...new Set([
      ...(accountSnap.data()?.fcmTokens || []),
      ...(profileSnap.data()?.fcmTokens || []),
    ])];
    if (tokens.length === 0) return { info: { tokens: 0 } };

    const senderName = msg.senderName || 'משתמש';
    const body = msg.text.length > 80 ? `${msg.text.slice(0, 80)}…` : msg.text;
    const collapseId = messageId.slice(0, 64);

    const response = await fb.messaging().sendEachForMulticast({
      tokens,
      notification: { title: senderName, body },
      // `otherName` is what NotificationShell/_navigateTo read to label the chat
      // header on tap — from the recipient's side, the sender is the "other"
      // person. Without it, tapping a push opened the chat with a blank name.
      data: { type: 'newMessage', conversationId, otherName: senderName },
      // A repeated send of the same message replaces the shown notification.
      android: { collapseKey: collapseId, notification: { tag: collapseId } },
      apns: { headers: { 'apns-collapse-id': collapseId } },
    });

    // Prune tokens FCM reports as dead (uninstalled app, expired registration)
    // so they stop being retried on every future message.
    const deadTokens = [];
    response.responses.forEach((r, i) => {
      const code = r.error?.code;
      if (code === 'messaging/invalid-registration-token' ||
          code === 'messaging/registration-token-not-registered') {
        deadTokens.push(tokens[i]);
      }
    });
    if (deadTokens.length > 0) {
      const prune = { fcmTokens: fb.FieldValue.arrayRemove(...deadTokens) };
      if (accountSnap.exists) await accountRef.update(prune);
      if (profileSnap.data()?.fcmTokens) await recipientRef.update(prune);
    }
    return { info: { tokens: tokens.length, sent: response.successCount || 0 } };
  });
  if (outcome.skipped) console.log(`[onMessageCreate] push for ${messageId} skipped (${outcome.skipped})`);
  return null;
}

module.exports = {
  bookingsConflict,
  bookingDayRange,
  timeToMinutes,
  COMMITTED,
  statusNotifications,
  bookingCreated,
  bookingStatusChanged,
  reviewWritten,
  messageCreated,
  PUSH_LEASE_MS,
};
