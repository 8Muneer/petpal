const functions = require('firebase-functions/v1');
const admin = require('firebase-admin');

admin.initializeApp();

const protections = require('./protections');
const gemini = require('./gemini');
const images = require('./images');
const crypto = require('crypto');
const accounts = require('./accounts');
const trust = require('./trust');
const moderation = require('./moderation');

/** runWith options for every function that calls Gemini: key from Secret Manager, bounded scale. */
const AI_RUNTIME = { secrets: [protections.GEMINI_SECRET], memory: '512MB' };

// ─────────────────────────────────────────────────────────────────────────────
//  Lost & Found — constants
// ─────────────────────────────────────────────────────────────────────────────

/** Single source of truth for match threshold — used everywhere (auto + manual). */
const MATCH_THRESHOLD = 50;

/** How many days back to search for opposite-type posts. */
const CANDIDATE_WINDOW_DAYS = 120;

/** Max candidates fetched from Firestore before pre-filtering. */
const FETCH_LIMIT = 20;

/** Max candidates sent to Gemini after attribute pre-scoring. */
const GEMINI_CANDIDATE_LIMIT = 8;

/** Max Gemini calls running at the same time. */
const MAX_CONCURRENT = 3;

/** Free-tier text embedding model used for semantic candidate ranking. */
const EMBEDDING_MODEL = 'gemini-embedding-001';

/**
 * Vision/text model for matching and report triage. Google routes
 * gemini-2.5-flash to gemini-3.5-flash-lite from 2026-12-01; switching the id
 * explicitly is a separate, tested change (see the Phase B review).
 */
const GEMINI_MODEL = 'gemini-2.5-flash';
const GEMINI_GENERATE_URL =
  `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;

/**
 * Output caps (thinking tokens count toward them) so no single response can
 * run up an unbounded bill. Far above what the JSON answers need.
 */
const MATCH_MAX_OUTPUT_TOKENS = 4096;
const TRIAGE_MAX_OUTPUT_TOKENS = 1024;

// ─────────────────────────────────────────────────────────────────────────────
//  Booking notifications (server-side, Blaze)
//
//  Notifications for the booking lifecycle are written here, on Firestore
//  triggers, instead of client-side. This makes them reliable: they fire even
//  if the app that made the change is killed mid-write, and they can't be
//  forged by a client. The document schema matches what the app's
//  AppNotificationModel.fromFirestore expects (see app_notification_model.dart).
// ─────────────────────────────────────────────────────────────────────────────

/** Writes a single notification document, matching the app's schema. */
async function writeNotification(db, { userId, title, body, type, bookingId }) {
  if (!userId) return;
  await db.collection('notifications').add({
    userId,
    title,
    body,
    type,
    isRead: false,
    data: { bookingId },
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
  });
}

/** New booking request → tell the provider. */
exports.onBookingCreate = functions.firestore
  .document('booking_requests/{bookingId}')
  .onCreate(async (snap, context) => {
    const d = snap.data() || {};
    if (d.isMock === true) return null; // don't notify for seeded demo data
    // Bookings created from an accepted offer are born 'accepted' and the
    // acceptServiceApplication function sends its own notification — a generic
    // "new booking request" here would be wrong and duplicate it.
    if (d.fromApplication === true) return null;
    const ownerName = d.ownerName || 'משתמש';
    await writeNotification(admin.firestore(), {
      userId: d.providerUid,
      title: 'בקשת הזמנה חדשה',
      body: `${ownerName} שלח/ה אליך בקשת הזמנה`,
      type: 'bookingNew',
      bookingId: context.params.bookingId,
    });
    return null;
  });

/** Booking status change → tell the other party the right thing. */
exports.onBookingStatusChange = functions.firestore
  .document('booking_requests/{bookingId}')
  .onUpdate(async (change, context) => {
    const before = change.before.data() || {};
    const after = change.after.data() || {};
    if (after.isMock === true) return null;
    if (before.status === after.status) return null; // only act on status moves

    const db = admin.firestore();
    const bookingId = context.params.bookingId;
    const ownerUid = after.ownerUid;
    const providerUid = after.providerUid;
    const ownerName = after.ownerName || 'בעל החיות';
    const providerName = after.providerName || 'הנותן שירות';
    const prev = before.status;
    const next = after.status;

    let n = null;
    if (next === 'accepted' && prev === 'pending') {
      n = {
        userId: ownerUid,
        title: 'הזמנה אושרה',
        body: `${providerName} אישר/ה את ההזמנה שלך`,
        type: 'bookingAccepted',
      };
    } else if (next === 'accepted' && prev === 'awaitingConfirmation') {
      // owner disputed the provider's completion request
      n = {
        userId: providerUid,
        title: 'השירות טרם הושלם',
        body: `${ownerName} ציין/ה שהשירות עדיין לא בוצע`,
        type: 'bookingCompletionDisputed',
      };
    } else if (next === 'awaitingConfirmation') {
      n = {
        userId: ownerUid,
        title: 'אישור סיום שירות',
        body: `${providerName} סימן/ה שהשירות הושלם. אשר/י כדי לדרג את החוויה`,
        type: 'bookingCompletionRequested',
      };
    } else if (next === 'completed') {
      n = {
        userId: providerUid,
        title: 'השירות אושר',
        body: `${ownerName} אישר/ה שהשירות הושלם`,
        type: 'bookingCompleted',
      };
    } else if (next === 'declined') {
      // System auto-decline (owner confirmed an overlapping booking elsewhere)
      // is NOT a provider rejection — notify both sides with the real reason
      // instead of the misleading "provider declined your request".
      if (after.autoDeclined === true) {
        await writeNotification(db, {
          userId: ownerUid,
          title: 'הזמנה חופפת בוטלה',
          body: `אישרת הזמנה חופפת, לכן הבקשה אצל ${providerName} בוטלה אוטומטית`,
          type: 'bookingCancelled',
          bookingId,
        });
        await writeNotification(db, {
          userId: providerUid,
          title: 'בקשה בוטלה',
          body: `${ownerName} אישר/ה הזמנה חופפת אחרת, לכן הבקשה בוטלה`,
          type: 'bookingCancelled',
          bookingId,
        });
        return null;
      }
      n = {
        userId: ownerUid,
        title: 'הזמנה נדחתה',
        body: `${providerName} דחה/תה את ההזמנה שלך`,
        type: 'bookingDeclined',
      };
    } else if (next === 'expired') {
      // Set by the expireStaleBookings scheduler when a pending request's date
      // passed without the provider responding. Reuse the 'bookingDeclined'
      // notification type so the client (whose enum may not know 'expired')
      // still renders a sensible icon and routes to the bookings screen.
      n = {
        userId: ownerUid,
        title: 'בקשת הזמנה פגה',
        body: `הבקשה אצל ${providerName} פגה מכיוון שלא אושרה במועד`,
        type: 'bookingDeclined',
      };
    } else if (next === 'cancelled') {
      // Firestore triggers don't carry the identity of who made the write,
      // so the client stamps `cancelledBy` (validated by firestore.rules to
      // match the actual auth.uid's role) and we use it to notify whichever
      // party didn't do the cancelling.
      // Phase D: cancelled by the system because one party can no longer take
      // part (restricted account, provider verification revoked). Only the
      // other party is told, and without the reason — that's private.
      if (after.cancelledBy === 'system') {
        n = after.unavailableParty === 'owner'
          ? {
              userId: providerUid,
              title: 'הזמנה בוטלה',
              body: `ההזמנה עם ${ownerName} בוטלה על ידי המערכת`,
              type: 'bookingCancelled',
            }
          : {
              userId: ownerUid,
              title: 'הזמנה בוטלה',
              body: `${providerName} אינו/ה זמין/ה יותר, ולכן ההזמנה בוטלה. ניתן להזמין נותן שירות אחר.`,
              type: 'bookingCancelled',
            };
      } else n = after.cancelledBy === 'provider'
        ? {
            userId: ownerUid,
            title: 'הזמנה בוטלה',
            body: `${providerName} ביטל/ה את ההזמנה`,
            type: 'bookingCancelled',
          }
        : {
            userId: providerUid,
            title: 'הזמנה בוטלה',
            body: `${ownerName} ביטל/ה את ההזמנה`,
            type: 'bookingCancelled',
          };
    }

    if (n) await writeNotification(db, { ...n, bookingId });

    // C2: once a provider accepts, the pet is committed for that slot — so the
    // owner's OTHER still-pending requests that overlap it can never be honoured.
    // Auto-decline them server-side (a client can't be trusted to, and may be
    // offline). Only runs on the pending→accepted edge.
    if (prev === 'pending' && next === 'accepted') {
      await autoDeclineConflicts(db, bookingId, after);
    }
    return null;
  });

// ─────────────────────────────────────────────────────────────────────────────
//  C2 — conflict resolution helpers
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Declines every other still-pending booking of the same owner that overlaps
 * the just-accepted one. Marks them `autoDeclined: true` so onBookingStatusChange
 * sends the "overlapping booking cancelled" copy rather than "provider declined".
 */
async function autoDeclineConflicts(db, acceptedId, accepted) {
  const ownerUid = accepted.ownerUid;
  if (!ownerUid) return;

  const snap = await db.collection('booking_requests')
    .where('ownerUid', '==', ownerUid)
    .where('status', '==', 'pending')
    .get();

  const batch = db.batch();
  let count = 0;
  snap.forEach((doc) => {
    if (doc.id === acceptedId) return;
    const other = doc.data() || {};
    if (other.isMock === true) return;
    if (bookingsConflict(accepted, other)) {
      batch.update(doc.ref, { status: 'declined', autoDeclined: true });
      count++;
    }
  });
  if (count > 0) await batch.commit();
}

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

// ─────────────────────────────────────────────────────────────────────────────
//  Provider availability check (callable, Blaze)
//
//  A client can't read another provider's calendar (firestore.rules only expose
//  bookings where the caller is owner or provider), so the owner-side overlap
//  guard in create_booking_screen can only see the owner's OWN bookings. This
//  callable closes that gap: it runs as the Admin SDK, reads the provider's
//  committed bookings, and reports whether the requested slot clashes. Only
//  'accepted'/'awaitingConfirmation' count as busy — a mere 'pending' request
//  isn't a commitment and shouldn't block other owners from requesting the slot.
// ─────────────────────────────────────────────────────────────────────────────
exports.checkProviderAvailability = functions
  .runWith({ maxInstances: 20 })
  .https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError('unauthenticated', 'Sign in required.');
  }
  await protections.checkAppCheck(context, 'checkProviderAvailability');
  const providerUid = data && data.providerUid;
  if (!protections.isValidDocId(providerUid)) {
    throw new functions.https.HttpsError('invalid-argument', 'providerUid is required.');
  }
  // Each call reads all of a provider's bookings — rate-limited so it can't
  // be used to run up read costs.
  await protections.consumeQuota(context.auth.uid, 'checkProviderAvailability');
  await trust.requireActiveAccount(context.auth.uid);

  const millisToDate = (m) => typeof m === 'number' ? new Date(m) : null;
  const requested = {
    serviceType: data.serviceType === 'sitting' ? 'sitting' : 'walk',
    requestedDate: millisToDate(data.requestedDate),
    startDate: millisToDate(data.startDate),
    endDate: millisToDate(data.endDate),
    preferredTime: typeof data.preferredTime === 'string' ? data.preferredTime : null,
  };

  const db = admin.firestore();
  const snap = await db.collection('booking_requests')
    .where('providerUid', '==', providerUid)
    .get();

  const busyStatuses = new Set(['accepted', 'awaitingConfirmation']);
  let available = true;
  for (const doc of snap.docs) {
    const b = doc.data() || {};
    if (b.isMock === true) continue;
    if (!busyStatuses.has(b.status)) continue;
    if (bookingsConflict(requested, b)) {
      available = false;
      break;
    }
  }
  return { available };
});

// ─────────────────────────────────────────────────────────────────────────────
//  C3 — expire stale pending bookings (scheduled, Blaze)
//
//  A booking left 'pending' past its service date used to sit as "ממתין"
//  forever — the owner could never tell it had gone stale. This runs daily and
//  flips those to 'expired', which onBookingStatusChange then notifies the owner
//  about. Only pending is touched: 'accepted' bookings have their own two-sided
//  completion flow and might genuinely have happened, so they're left alone.
// ─────────────────────────────────────────────────────────────────────────────

/** Effective service instant (ms): sitting endDate, else walk requestedDate. */
function bookingEffectiveInstant(bk) {
  const toDate = (ts) =>
    ts && typeof ts.toDate === 'function' ? ts.toDate() : (ts instanceof Date ? ts : null);
  const d = bk.serviceType === 'sitting' ? toDate(bk.endDate) : toDate(bk.requestedDate);
  return d ? d.getTime() : null;
}

exports.expireStaleBookings = functions.pubsub
  .schedule('every 24 hours')
  .timeZone('Asia/Jerusalem')
  .onRun(async () => {
    const db = admin.firestore();
    // Dates are stored as the service day's local midnight. A 36h grace past
    // that instant guarantees the whole service day has elapsed regardless of
    // the server/client timezone offset, so nothing expires a day early.
    const GRACE_MS = 36 * 60 * 60 * 1000;
    const now = Date.now();

    const snap = await db.collection('booking_requests')
      .where('status', '==', 'pending')
      .get();

    const batch = db.batch();
    let count = 0;
    snap.forEach((doc) => {
      const b = doc.data() || {};
      if (b.isMock === true) return;
      const eff = bookingEffectiveInstant(b);
      if (eff == null) return; // no date on record — nothing to expire against
      if (now - eff > GRACE_MS) {
        batch.update(doc.ref, { status: 'expired' });
        count++;
      }
    });

    if (count > 0) await batch.commit();
    console.log(`[expireStaleBookings] expired ${count} pending booking(s)`);
    return null;
  });

// ─────────────────────────────────────────────────────────────────────────────
//  Service applications — owner accepts a provider's offer (server-side, Blaze)
//
//  The owner picking an offer has to (1) create an 'accepted' booking — which
//  firestore.rules forbid clients from doing directly — and (2) atomically
//  close the request and refuse the other offers. Doing it here with the Admin
//  SDK keeps it trustworthy and consistent. Refusing a single offer stays a
//  plain client write (see firestore.rules); only accept runs through here.
// ─────────────────────────────────────────────────────────────────────────────

const PET_TYPE_HE = { dog: 'כלב', cat: 'חתול', other: 'אחר' };

exports.acceptServiceApplication = functions
  .runWith({ maxInstances: 20 })
  .https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError('unauthenticated', 'Sign in required.');
  }
  await protections.checkAppCheck(context, 'acceptServiceApplication');
  const requestType = data && data.requestType;
  const requestId = data && data.requestId;
  const providerUid = data && data.providerUid;
  if (!['walk', 'sitting'].includes(requestType) ||
      !protections.isValidDocId(requestId) || !protections.isValidDocId(providerUid)) {
    throw new functions.https.HttpsError(
      'invalid-argument', 'requestType, requestId and providerUid are required.');
  }
  await protections.consumeQuota(context.auth.uid, 'acceptServiceApplication');

  const db = admin.firestore();
  const requestRef = db.collection(`${requestType}_requests`).doc(requestId);
  const appsRef = requestRef.collection('applications');
  const appRef = appsRef.doc(providerUid);

  const [reqSnap, appSnap] = await Promise.all([requestRef.get(), appRef.get()]);
  if (!reqSnap.exists) {
    throw new functions.https.HttpsError('not-found', 'Request not found.');
  }
  if (!appSnap.exists) {
    throw new functions.https.HttpsError('not-found', 'Application not found.');
  }
  const req = reqSnap.data() || {};
  const app = appSnap.data() || {};

  if (req.ownerUid !== context.auth.uid) {
    throw new functions.https.HttpsError(
      'permission-denied', 'Only the request owner can accept an offer.');
  }
  if (app.status !== 'pending') {
    throw new functions.https.HttpsError(
      'failed-precondition', 'This offer was already handled.');
  }
  // Phase D: the owner must be active with a verified email; the provider
  // must be verified and active; neither may have blocked the other.
  const ownerProfile = await trust.requireActiveAccount(context.auth.uid);
  trust.requireVerifiedEmail(context, ownerProfile);
  if (!trust.isProviderEligible(await trust.profileOf(providerUid))) {
    throw new functions.https.HttpsError(
      'failed-precondition', 'This provider can\'t take bookings right now.', { reason: 'provider_unavailable' });
  }
  if (await trust.isBlockedEitherWay(context.auth.uid, providerUid)) {
    throw new functions.https.HttpsError(
      'failed-precondition', 'You can\'t book this provider.', { reason: 'blocked' });
  }

  const petImage = req.petImageUrl ||
    (Array.isArray(req.petImageUrls) && req.petImageUrls.length > 0
      ? req.petImageUrls[0]
      : null);

  const bookingRef = db.collection('booking_requests').doc();
  const booking = {
    ownerUid: req.ownerUid,
    ownerName: req.ownerName || '',
    ownerPhotoUrl: req.ownerPhotoUrl || null,
    providerUid,
    providerName: app.providerName || '',
    providerPhotoUrl: app.providerPhotoUrl || null,
    serviceId: '',
    serviceType: requestType,
    petName: req.petName || '',
    petType: PET_TYPE_HE[req.petType] || req.petType || '',
    petImageUrl: petImage,
    requestedDate: requestType === 'walk' ? (req.preferredDate || null) : null,
    startDate: requestType === 'sitting' ? (req.startDate || null) : null,
    endDate: requestType === 'sitting' ? (req.endDate || null) : null,
    preferredTime: requestType === 'walk' ? (req.preferredTime || null) : null,
    sittingType: requestType === 'sitting'
      ? (req.sittingType || 'atOwnerHome')
      : null,
    price: null,
    priceText: app.price || null,
    priceType: 'קבוע',
    hours: null,
    specialInstructions: req.specialInstructions || null,
    status: 'accepted',
    fromApplication: true,
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
  };

  // Other still-pending offers on this request → auto-refused.
  const pendingSnap = await appsRef.where('status', '==', 'pending').get();

  const batch = db.batch();
  batch.set(bookingRef, booking);
  batch.update(appRef, { status: 'accepted' });
  batch.update(requestRef, { status: 'taken' });
  const losers = [];
  pendingSnap.forEach((doc) => {
    if (doc.id === providerUid) return;
    losers.push(doc.data());
    batch.update(doc.ref, {
      status: 'refused',
      refusalReason: 'בעל החיה בחר בספק אחר',
    });
  });
  await batch.commit();

  // Notifications (best-effort, after the writes land).
  const ownerName = req.ownerName || 'בעל החיה';
  await writeNotification(db, {
    userId: providerUid,
    title: 'ההצעה שלך אושרה',
    body: `${ownerName} אישר/ה את ההצעה שלך ויצר/ה הזמנה`,
    type: 'bookingAccepted',
    bookingId: bookingRef.id,
  });
  await Promise.all(losers.map((l) => writeNotification(db, {
    userId: l.providerUid,
    title: 'ההצעה לא נבחרה',
    body: `${ownerName} בחר/ה בספק אחר לבקשה`,
    type: 'bookingDeclined',
    bookingId: bookingRef.id,
  })));

  return { success: true, bookingId: bookingRef.id };
});

// ─────────────────────────────────────────────────────────────────────────────
//  Review rating aggregation (server-side, Blaze)
//
//  The provider's ratingAverage/reviewCount (on their /users doc and on every
//  walk_services/sitting_services listing they own) used to be recomputed by
//  the client inside a Firestore transaction. That required the security rules
//  to allow any authenticated client to PATCH those aggregate fields directly,
//  which meant any signed-in user could overwrite a provider's rating without
//  ever writing a review. Recomputing here — where only the Admin SDK (which
//  bypasses rules) can write the aggregates — closes that hole; the client now
//  only ever writes the `reviews/{bookingId}` document itself.
// ─────────────────────────────────────────────────────────────────────────────
exports.onReviewWrite = functions.firestore
  .document('reviews/{reviewId}')
  .onWrite(async (change, context) => {
    const after = change.after.exists ? change.after.data() : null;
    if (!after) return null; // review deletes don't affect aggregates here
    if (after.isMock === true) return null;

    const providerId = after.providerId;
    if (!providerId) return null;

    const before = change.before.exists ? change.before.data() : null;
    const isNew = !before;
    const oldRating = before ? Number(before.rating) : null;
    const newRating = Number(after.rating);

    // Rating unchanged (e.g. a comment-only edit) — nothing to recompute.
    if (!isNew && oldRating === newRating) return null;

    const db = admin.firestore();
    const providerRef = db.collection('users').doc(providerId);

    const [sittingServicesQuery, walkServicesQuery] = await Promise.all([
      db.collection('sitting_services').where('providerUid', '==', providerId).get(),
      db.collection('walk_services').where('providerUid', '==', providerId).get(),
    ]);

    await db.runTransaction(async (transaction) => {
      const providerSnap = await transaction.get(providerRef);
      const providerData = providerSnap.data() || {};
      const currentAvg = Number(providerData.ratingAverage) || 0;
      const currentCount = Number(providerData.reviewCount) || 0;

      let newAvg;
      let newCount;
      if (isNew) {
        newCount = currentCount + 1;
        newAvg = (currentAvg * currentCount + newRating) / newCount;
        transaction.set(providerRef, { ratingAverage: newAvg, reviewCount: newCount }, { merge: true });
      } else {
        newCount = currentCount;
        newAvg = currentCount > 0
          ? (currentAvg * currentCount - oldRating + newRating) / currentCount
          : newRating;
        transaction.set(providerRef, { ratingAverage: newAvg }, { merge: true });
      }

      for (const doc of [...sittingServicesQuery.docs, ...walkServicesQuery.docs]) {
        transaction.update(doc.ref, { rating: newAvg, reviewCount: newCount });
      }
    });

    if (isNew) {
      await writeNotification(db, {
        userId: providerId,
        title: 'חוות דעת חדשה',
        body: `קיבלת חוות דעת עם דירוג ${newRating} כוכבים`,
        type: 'newReview',
        bookingId: after.bookingId,
      });
    }
    return null;
  });

// ─────────────────────────────────────────────────────────────────────────────
//  Chat push notifications (server-side, Blaze)
//
//  The client (notification_service.dart) has always registered each device's
//  FCM token on login and kept it fresh on token refresh — but nothing ever
//  sent a push through those tokens. A new message only ever produced an
//  in-app `notifications` doc, invisible while the app is closed or
//  backgrounded. This trigger is the missing other half: it reads the
//  recipient's registered tokens and actually sends the push, the same way
//  onReviewWrite owns the review notification.
// ─────────────────────────────────────────────────────────────────────────────
/** How long onMessageCreate waits before its second preview/notification scrub. */
const MESSAGE_SCRUB_RETRY_MS = Number(process.env.MESSAGE_SCRUB_RETRY_MS || 4000);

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

exports.onMessageCreate = functions.firestore
  .document('conversations/{conversationId}/messages/{messageId}')
  .onCreate(async (snap, context) => {
    const msg = snap.data() || {};
    // Context cards (offer-sheet previews) carry no human-readable text and
    // never drive the in-app notification either — nothing to push.
    if (msg.type === 'context' || !msg.text) return null;

    const db = admin.firestore();
    const conversationId = context.params.conversationId;
    const convoSnap = await db.collection('conversations').doc(conversationId).get();
    const convo = convoSnap.data();
    if (!convo) return null;

    const participants = convo.participants || [];
    const recipientId = participants.find((uid) => uid !== msg.senderId);
    if (!recipientId) return null;

    // STORE-4: offensive messages are hidden and reported, and never pushed.
    const hits = await moderation.screenNewContent({
      ref: snap.ref, text: msg.text, type: 'message', targetId: context.params.messageId,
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

    // Push tokens live in the private account doc (SEC-1); during the
    // migration window a legacy copy may still sit on the public profile.
    const recipientRef = db.collection('users').doc(recipientId);
    const accountRef = recipientRef.collection('private').doc('account');
    const [profileSnap, accountSnap] = await db.getAll(recipientRef, accountRef);
    const tokens = [...new Set([
      ...(accountSnap.data()?.fcmTokens || []),
      ...(profileSnap.data()?.fcmTokens || []),
    ])];
    if (tokens.length === 0) return null;

    const senderName = msg.senderName || 'משתמש';
    const body = msg.text.length > 80 ? `${msg.text.slice(0, 80)}…` : msg.text;

    const response = await admin.messaging().sendEachForMulticast({
      tokens,
      notification: { title: senderName, body },
      // `otherName` is what NotificationShell/_navigateTo read to label the chat
      // header on tap — from the recipient's side, the sender is the "other"
      // person. Without it, tapping a push opened the chat with a blank name.
      data: { type: 'newMessage', conversationId, otherName: senderName },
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
      const prune = { fcmTokens: admin.firestore.FieldValue.arrayRemove(...deadTokens) };
      if (accountSnap.exists) await accountRef.update(prune);
      if (profileSnap.data()?.fcmTokens) await recipientRef.update(prune);
    }
    return null;
  });

/**
 * Keeps posts/{postId}.commentCount in sync with its comments subcollection.
 * firestore.rules forbid clients from writing commentCount at all, so this is
 * the only writer — the count can't be inflated or zeroed from the app.
 *
 * Firestore triggers are delivered at least once and in no guaranteed order,
 * so each comment that has been counted gets a marker doc at
 * posts/{postId}/countedComments/{commentId} (no client access — there's no
 * rule for it). Marker and count change in the same transaction, which makes
 * both triggers idempotent: a duplicate create finds the marker and does
 * nothing, a duplicate delete finds no marker and does nothing, and a create
 * processed after its comment was already deleted sees the comment gone and
 * does nothing. Comments created before these triggers existed have no
 * marker, so deleting one leaves the count unchanged — the same as before.
 */
exports.onCommentCreate = functions.firestore
  .document('posts/{postId}/comments/{commentId}')
  .onCreate(async (snap, context) => {
    const { postRef, commentRef, markerRef } = commentCounterRefs(context.params);
    await admin.firestore().runTransaction(async (tx) => {
      const [marker, comment, post] = await tx.getAll(markerRef, commentRef, postRef);
      if (marker.exists || !comment.exists || !post.exists) return;
      tx.set(markerRef, { countedAt: admin.firestore.FieldValue.serverTimestamp() });
      tx.update(postRef, { commentCount: Math.max(0, post.data().commentCount || 0) + 1 });
    });
    // STORE-4: offensive comments are hidden and reported.
    const c = snap.data() || {};
    await moderation.screenNewContent({
      ref: snap.ref, text: c.text || c.content || '', type: 'comment',
      targetId: context.params.commentId, parentId: context.params.postId, authorUid: c.authorUid,
    });
    return null;
  });

/**
 * STORE-4: offensive posts are redacted, hidden and reported (see
 * moderation.js) — new posts, and edits that change the text (the app lets
 * authors edit, and an edit could otherwise slip offensive text into a post
 * that was clean when created). The redaction write and an admin's restore
 * write trigger this again; neither is screened twice.
 */
exports.onPostWrite = functions.firestore
  .document('posts/{postId}')
  .onWrite(async (change, context) => {
    if (!change.after.exists) return null;
    const p = change.after.data() || {};
    if (p.isMock === true || p.hidden === true) return null;
    const before = change.before.exists ? change.before.data() : null;
    const text = moderation.textOf('post', p);
    if (before) {
      if (moderation.textOf('post', before) === text) return null; // likes, etc.
      const restoredNow = p.moderation && p.moderation.restored === true &&
        !(before.moderation && before.moderation.restored === true);
      if (restoredNow) return null; // an admin just put it back
    }
    await moderation.screenNewContent({
      ref: change.after.ref, text, type: 'post', targetId: context.params.postId, authorUid: p.authorUid,
    });
    return null;
  });

/** Admin: restore content the filter hid by mistake (audited). */
exports.restoreModeratedContent = functions
  .runWith({ maxInstances: 5, timeoutSeconds: 60 })
  .https.onCall(async (data, context) => {
    if (!context.auth) throw new functions.https.HttpsError('unauthenticated', 'Sign in required.');
    await protections.checkAppCheck(context, 'restoreModeratedContent');
    await trust.requireAdmin(context.auth.uid);
    await protections.consumeQuota(context.auth.uid, 'restoreModeratedContent');
    const type = data && data.type;
    const targetId = data && data.targetId;
    if (!['post', 'comment', 'message'].includes(type) || typeof targetId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(targetId)) {
      throw new functions.https.HttpsError('invalid-argument', 'type and targetId are required.');
    }
    return moderation.restoreHeldContent({ actorUid: context.auth.uid, type, targetId });
  });

exports.onCommentDelete = functions.firestore
  .document('posts/{postId}/comments/{commentId}')
  .onDelete(async (snap, context) => {
    const { postRef, markerRef } = commentCounterRefs(context.params);
    await admin.firestore().runTransaction(async (tx) => {
      const [marker, post] = await tx.getAll(markerRef, postRef);
      if (!marker.exists) return;
      tx.delete(markerRef);
      // The post may already be gone: onPostDelete removes a deleted post's
      // comments, firing this trigger after the post itself no longer exists.
      if (post.exists) {
        tx.update(postRef, { commentCount: Math.max(0, (post.data().commentCount || 0) - 1) });
      }
    });
    return null;
  });

function commentCounterRefs({ postId, commentId }) {
  const postRef = admin.firestore().collection('posts').doc(postId);
  return {
    postRef,
    commentRef: postRef.collection('comments').doc(commentId),
    markerRef: postRef.collection('countedComments').doc(commentId),
  };
}

/**
 * Triggered when a post document is deleted.
 * Cleans up all comments in the nested subcollection in chunks of 100 docs.
 */
exports.onPostDelete = functions.firestore
  .document('posts/{postId}')
  .onDelete(async (snap, context) => {
    const postId = context.params.postId;
    const db = admin.firestore();
    const commentsRef = db.collection('posts').doc(postId).collection('comments');

    const batchSize = 100;
    return new Promise((resolve, reject) => {
      deleteCollectionBatch(db, commentsRef.limit(batchSize), resolve).catch(reject);
    });
  });

async function deleteCollectionBatch(db, query, resolve) {
  const snapshot = await query.get();

  if (snapshot.size === 0) {
    resolve();
    return;
  }

  const batch = db.batch();
  snapshot.docs.forEach((doc) => {
    batch.delete(doc.ref);
  });

  await batch.commit();

  // Recursively process next batch using nextTick
  process.nextTick(() => {
    deleteCollectionBatch(db, query, resolve);
  });
}

// ─────────────────────────────────────────────────────────────────────────────
//  Lost & Found AI Matching (server-side, Blaze)
//
//  onLostFoundCreate   — Firestore trigger, fires for every new post.
//  rerunLostFoundMatching — Callable, lets the owner request a fresh run.
//  compareLostFoundPair   — Callable, powers the manual AI Compare screen.
//
//  The Gemini key lives in Secret Manager (secret GEMINI_API_KEY, exposed only
//  to the functions that declare it in AI_RUNTIME) and is never shipped in the
//  client binary. Set it once:
//    firebase functions:secrets:set GEMINI_API_KEY
//
//  Every AI path is rate-limited per user and against a global daily budget
//  (functions/protections.js), and only ever downloads this project's own
//  Lost & Found Storage images.
// ─────────────────────────────────────────────────────────────────────────────

// ── Matching run lifecycle ───────────────────────────────────────────────────
//  A run owns a post's matching state through a lease. _startMatchingRun
//  stamps a fresh matchingRunId and a lease expiry; only the run holding the
//  current runId may write the final status or its own post's matches, so a
//  stale or timed-out worker can never overwrite a newer run's results. A run
//  killed by its timeout simply lets the lease lapse: the app then shows the
//  post as interrupted and the owner can retry by hand. There are no automatic
//  retries and no scheduled sweeps, so recovery can't create cost on its own.

/** Longer than the 300 s function timeout, so a live run never looks interrupted. */
const MATCHING_LEASE_MS = 6 * 60_000;
/** Stop starting new Gemini calls after this, leaving room to save results. */
const MATCHING_DEADLINE_MS = 200_000;
/** Per-attempt timeouts (2 attempts max): every call fits its function timeout. */
const MATCH_TIMEOUT_MS = 35_000;
const EMBED_TIMEOUT_MS = 20_000;
const TRIAGE_TIMEOUT_MS = 25_000;
/** Hard per-run caps, independent of how many candidates exist. */
const MAX_GENERATIONS_PER_RUN = GEMINI_CANDIDATE_LIMIT;
const MAX_EMBEDDINGS_PER_RUN = FETCH_LIMIT + 1;

function _postRef(postId) {
  return admin.firestore().collection('lost_found_posts').doc(postId);
}

function _leaseActive(d, now = Date.now()) {
  const lease = d && d.matchingLeaseExpiresAt;
  return d && d.matchingStatus === 'searching' && lease && typeof lease.toMillis === 'function' &&
    lease.toMillis() > now;
}

/** Claims the post for a new run; resolves to the runId, or null if another run holds an active lease. */
async function _startMatchingRun(postId, { clearMatches = false } = {}) {
  const ref = _postRef(postId);
  const runId = crypto.randomUUID();
  return admin.firestore().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists || _leaseActive(snap.data())) return null;
    const { FieldValue, Timestamp } = admin.firestore;
    tx.update(ref, {
      matchingStatus: 'searching',
      matchingRunId: runId,
      matchingStartedAt: FieldValue.serverTimestamp(),
      matchingLeaseExpiresAt: Timestamp.fromMillis(Date.now() + MATCHING_LEASE_MS),
      matchingError: FieldValue.delete(),
      ...(clearMatches ? { matches: [] } : {}),
    });
    return runId;
  });
}

/** Writes a run's final status, only if this run still owns the post. */
async function _finishMatchingRun(postId, runId, status, errorKind = null) {
  const ref = _postRef(postId);
  return admin.firestore().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists || snap.data().matchingRunId !== runId) return false;
    const { FieldValue } = admin.firestore;
    tx.update(ref, {
      matchingStatus: status,
      matchingLeaseExpiresAt: FieldValue.delete(),
      matchingFinishedAt: FieldValue.serverTimestamp(),
      matchingError: errorKind || FieldValue.delete(),
    });
    return true;
  });
}

/** Sets a status when no run is in progress (limits, AI unavailable, no image). */
async function _setIdleMatchingStatus(postId, status, errorKind = null) {
  const ref = _postRef(postId);
  await admin.firestore().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists || _leaseActive(snap.data())) return;
    const { FieldValue } = admin.firestore;
    tx.update(ref, { matchingStatus: status, matchingError: errorKind || FieldValue.delete() });
  });
}

/** Post status for an error from the key / breaker / kill-switch / quota checks, or null if unexpected. */
function _preRunStatus(err) {
  if (err.code === 'resource-exhausted') return { status: 'limited', kind: err.details?.reason || 'quota' };
  if (err.code === 'failed-precondition' || err.code === 'unavailable') {
    return { status: 'unavailable', kind: err.details?.kind || err.details?.reason || 'unavailable' };
  }
  return null;
}

/** Runs the pipeline under [runId] and records the outcome on the post. */
async function _executeMatchingRun(postId, post, key, runId) {
  try {
    await _runMatchingPipeline(postId, post, key, runId);
    await _finishMatchingRun(postId, runId, 'done');
    return { status: 'done' };
  } catch (err) {
    if (err instanceof gemini.AiUnavailableError) {
      await _finishMatchingRun(postId, runId, 'unavailable', err.kind);
      return { status: 'unavailable', kind: err.kind };
    }
    const kind = err.kind || 'error';
    console.error(`[LostFound] ${postId}: matching run failed (${kind}): ${protections.sanitize(err)}`);
    await _finishMatchingRun(postId, runId, 'failed', kind);
    return { status: 'failed', kind };
  }
}

/** Auto-matching: fires whenever a new lost_found_post document is created. */
exports.onLostFoundCreate = functions
  .runWith({ ...AI_RUNTIME, maxInstances: 10, timeoutSeconds: 300 })
  .firestore.document('lost_found_posts/{docId}')
  .onCreate(async (snap, context) => {
    const docId = context.params.docId;
    const post = snap.data() || {};

    if (post.isMock === true) return null;
    if (!post.imageUrl || !protections.isAllowedImageUrl(post.imageUrl)) {
      // No image, or not one of our own Storage uploads — nothing safe to match.
      await _setIdleMatchingStatus(docId, 'done');
      return null;
    }

    // Order matters for cost: the key and the circuit breaker are checked
    // before anything is charged. Each reporter gets a few automatic runs per
    // day ('limited' beyond that), and the claim is per post, so a redelivered
    // event (triggers are at-least-once) is neither charged nor run twice.
    // The post itself is already published either way.
    let key;
    try {
      key = protections.geminiKey();
      await protections.assertAiAvailable();
      const { duplicate } = await protections.consumeQuota(
        post.reporterUid, 'lostFoundAutoMatch', Date.now(), { idempotencyKey: `lostFoundAutoMatch__${docId}` });
      if (duplicate) return null;
    } catch (err) {
      const pre = _preRunStatus(err);
      if (!pre) throw err;
      await _setIdleMatchingStatus(docId, pre.status, pre.kind);
      return null;
    }

    const runId = await _startMatchingRun(docId);
    if (!runId) return null;
    await _executeMatchingRun(docId, post, key, runId);
    return null;
  });

/** Re-run callable: the owner retries matching on an existing post (also the recovery path). */
exports.rerunLostFoundMatching = functions
  .runWith({ ...AI_RUNTIME, maxInstances: 5, timeoutSeconds: 300 })
  .https.onCall(async (data, context) => {
    if (!context.auth) throw new functions.https.HttpsError('unauthenticated', 'Sign in required.');
    await protections.checkAppCheck(context, 'rerunLostFoundMatching');

    const postId = data && data.postId;
    if (!protections.isValidDocId(postId)) {
      throw new functions.https.HttpsError('invalid-argument', 'postId is required.');
    }

    const snap = await _postRef(postId).get();
    if (!snap.exists) throw new functions.https.HttpsError('not-found', 'Post not found.');

    const post = snap.data();
    if (post.reporterUid !== context.auth.uid) {
      throw new functions.https.HttpsError('permission-denied', 'Only the reporter can re-run matching.');
    }
    if (!post.imageUrl || !protections.isAllowedImageUrl(post.imageUrl)) {
      throw new functions.https.HttpsError('failed-precondition', 'Post has no usable image.', { reason: 'image_unusable' });
    }

    const key = protections.geminiKey();
    await protections.assertAiAvailable();
    // A live run is never duplicated; an expired lease (interrupted run) can be retried.
    if (_leaseActive(post)) {
      throw new functions.https.HttpsError(
        'failed-precondition', 'Matching is already running for this post.', { reason: 'matching_in_progress' });
    }
    await trust.requireActiveAccount(context.auth.uid);
    await protections.consumeQuota(context.auth.uid, 'rerunLostFoundMatching');

    const runId = await _startMatchingRun(postId, { clearMatches: true });
    if (!runId) {
      throw new functions.https.HttpsError(
        'failed-precondition', 'Matching is already running for this post.', { reason: 'matching_in_progress' });
    }

    const outcome = await _executeMatchingRun(postId, post, key, runId);
    if (outcome.status === 'unavailable') throw protections.aiUnavailableError(outcome.kind);
    if (outcome.status === 'failed') {
      throw new functions.https.HttpsError('internal', 'Matching failed, please try again.', { reason: outcome.kind });
    }
    return { success: true };
  });

/**
 * Manual compare callable: powers the AI Compare screen. The caller must be
 * the reporter of at least one of the two posts — comparing your own report
 * against a candidate is the feature; comparing two strangers' posts isn't,
 * and would let anyone spend AI budget on arbitrary pairs.
 */
exports.compareLostFoundPair = functions
  .runWith({ ...AI_RUNTIME, maxInstances: 10, timeoutSeconds: 120 })
  .https.onCall(async (data, context) => {
    if (!context.auth) throw new functions.https.HttpsError('unauthenticated', 'Sign in required.');
    await protections.checkAppCheck(context, 'compareLostFoundPair');

    const { postId1, postId2 } = data || {};
    if (!protections.isValidDocId(postId1) || !protections.isValidDocId(postId2) || postId1 === postId2) {
      throw new functions.https.HttpsError('invalid-argument', 'postId1 and postId2 are required.');
    }

    const [snap1, snap2] = await Promise.all([_postRef(postId1).get(), _postRef(postId2).get()]);
    if (!snap1.exists || !snap2.exists) {
      throw new functions.https.HttpsError('not-found', 'One or both posts not found.');
    }

    const post1 = snap1.data();
    const post2 = snap2.data();

    const uid = context.auth.uid;
    if (post1.reporterUid !== uid && post2.reporterUid !== uid) {
      throw new functions.https.HttpsError(
        'permission-denied', 'You can only compare against your own report.', { reason: 'not_owner' });
    }

    if (!protections.isAllowedImageUrl(post1.imageUrl) || !protections.isAllowedImageUrl(post2.imageUrl)) {
      throw new functions.https.HttpsError('failed-precondition', 'Both posts must have images.', { reason: 'image_unusable' });
    }

    const key = protections.geminiKey();
    await protections.assertAiAvailable();

    // Images are downloaded and normalized before anything is charged.
    const [image1, image2] = await Promise.all([_fetchImage(post1.imageUrl), _fetchImage(post2.imageUrl)]);
    if (!image1 || !image2) {
      throw new functions.https.HttpsError(
        'failed-precondition', 'An image could not be processed.', { reason: 'image_unusable' });
    }

    await trust.requireActiveAccount(uid);
    await protections.consumeQuota(uid, 'compareLostFoundPair');

    let result;
    try {
      result = await _compareImages(image1, image2, key, _daysBetween(post1.createdAt, post2.createdAt));
    } catch (err) {
      if (err instanceof gemini.AiUnavailableError) throw protections.aiUnavailableError(err.kind);
      throw new functions.https.HttpsError('internal', 'AI comparison failed.', { reason: 'ai_failed' });
    }
    if (!result) {
      throw new functions.https.HttpsError(
        'internal', 'The AI returned an invalid answer.', { reason: 'ai_invalid_response' });
    }

    return {
      isMatch: result.confidence >= MATCH_THRESHOLD,
      confidence: result.confidence,
      reason: result.reason,
      comparisonTable: result.comparisonTable,
    };
  });

/**
 * Full matching pipeline, bounded per run by MATCHING_DEADLINE_MS,
 * MAX_EMBEDDINGS_PER_RUN and MAX_GENERATIONS_PER_RUN:
 *  1. Fetch opposite-type candidates
 *  2. Rank by text-embedding similarity & trim to top GEMINI_CANDIDATE_LIMIT
 *  3. Compare images with Gemini, with a concurrency cap
 *  4. Write bidirectional matches sorted by confidence
 * Throws AiUnavailableError if Gemini couldn't be used, so the post shows
 * "AI unavailable" instead of a misleading "no matches".
 */
async function _runMatchingPipeline(postId, post, geminiKey, runId) {
  const db = admin.firestore();
  const run = { deadline: Date.now() + MATCHING_DEADLINE_MS, embeddings: 0, generations: 0, images: new Map() };

  const own = await _fetchImage(post.imageUrl, run);
  if (!own) throw Object.assign(new Error('own image could not be processed'), { kind: 'image_unusable' });

  const candidates = await _fetchCandidates(db, post);
  const ranked = await _rankCandidates(db, postId, post, candidates, geminiKey, run);
  const top = ranked.slice(0, GEMINI_CANDIDATE_LIMIT);

  const outcome = await _compareAll(post, own, top, geminiKey, run);
  console.log(`[LostFound] ${postId}: ${candidates.length} candidates, ${top.length} ranked, ` +
    `${outcome.attempted} compared, ${outcome.valid} answered, ${outcome.results.length} matches, ` +
    `${run.embeddings} embeddings`);

  if (outcome.attempted > 0 && outcome.valid === 0) {
    if (outcome.transientFailures > 0) throw new gemini.AiUnavailableError(outcome.lastKind);
    throw Object.assign(new Error('no valid AI answers'), { kind: 'ai_invalid_response' });
  }

  if (outcome.results.length > 0) {
    outcome.results.sort((a, b) => b.geminiResult.confidence - a.geminiResult.confidence);
    await _writeMatches(db, postId, post, outcome.results, runId);
  }
}

async function _fetchCandidates(db, post) {
  const oppositeType = post.type === 'lost' ? 'found' : 'lost';
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - CANDIDATE_WINDOW_DAYS);

  const snap = await db.collection('lost_found_posts')
    .where('type', '==', oppositeType)
    .where('species', '==', post.species)
    .where('status', '==', 'active')
    .where('createdAt', '>=', admin.firestore.Timestamp.fromDate(cutoff))
    .orderBy('createdAt', 'desc')
    .limit(FETCH_LIMIT)
    .get();

  return snap.docs.map(d => ({ id: d.id, ...d.data() }));
}

/**
 * Ranks candidates by semantic similarity of their text attributes (species,
 * breed, colour, size, gender, area, free-text description), using text
 * embeddings instead of exact string matching, with the exact-attribute
 * heuristic as a tiebreaker/fallback. Embeddings are cached on each post
 * (`matchEmbedding`), and a run computes at most MAX_EMBEDDINGS_PER_RUN.
 */
async function _rankCandidates(db, postId, post, candidates, geminiKey, run) {
  const usable = candidates
    .filter(c => c.imageUrl && protections.isAllowedImageUrl(c.imageUrl))
    .slice(0, FETCH_LIMIT);
  const postEmbedding = await _getOrComputeEmbedding(db, postId, post, geminiKey, run);

  const scored = await Promise.all(usable.map(async c => {
    const heuristic = _heuristicScore(post, c);
    let embeddingSim = 0;
    if (postEmbedding) {
      const candidateEmbedding = await _getOrComputeEmbedding(db, c.id, c, geminiKey, run);
      if (candidateEmbedding) embeddingSim = _cosineSimilarity(postEmbedding, candidateEmbedding);
    }
    return { ...c, _score: embeddingSim, _heuristic: heuristic, _combined: embeddingSim + heuristic * 0.01 };
  }));

  scored.sort((a, b) => b._combined - a._combined);
  return scored;
}

/** Cheap exact-attribute-overlap score (0-4) — fallback/tiebreaker only. */
function _heuristicScore(post, c) {
  let score = 0;
  if (c.species && post.species && c.species === post.species) score++;
  if (c.breed && post.breed && c.breed.trim().toLowerCase() === post.breed.trim().toLowerCase()) score++;
  if (c.color && post.color && c.color.trim().toLowerCase() === post.color.trim().toLowerCase()) score++;
  if (c.area && post.area && c.area.trim().toLowerCase() === post.area.trim().toLowerCase()) score++;
  if (c.size && post.size && c.size === post.size) score++;
  return score;
}

/** Returns a post's cached embedding, computing and caching it if missing (within the run's cap). */
async function _getOrComputeEmbedding(db, docId, docData, geminiKey, run) {
  if (Array.isArray(docData.matchEmbedding) && docData.matchEmbedding.length > 0) {
    return docData.matchEmbedding;
  }
  if (run.embeddings >= MAX_EMBEDDINGS_PER_RUN) return null;
  run.embeddings++;
  const text = _buildEmbeddingText(docData);
  const embedding = await _getEmbedding(text, geminiKey);
  if (embedding) {
    await db.collection('lost_found_posts').doc(docId)
      .update({ matchEmbedding: embedding })
      .catch(err => console.warn(`[LostFound] failed to cache embedding for ${docId}: ${protections.sanitize(err)}`));
  }
  return embedding;
}

/** Combines a post's text attributes into one string for embedding. */
function _buildEmbeddingText(post) {
  return [post.species, post.breed, post.color, post.size, post.gender, post.area, post.description]
    .filter(Boolean)
    .join(', ');
}

/**
 * Text embedding for ranking, or null. One attempt only — ranking falls back
 * to the heuristic. Billing/config failures abort the run (no point paying
 * for anything else); transient failures just return null.
 */
async function _getEmbedding(text, geminiKey) {
  if (!text || !text.trim()) return null;
  try {
    const json = await gemini.geminiPost(
      `https://generativelanguage.googleapis.com/v1beta/models/${EMBEDDING_MODEL}:embedContent`,
      geminiKey,
      { model: `models/${EMBEDDING_MODEL}`, content: { parts: [{ text }] } },
      { label: 'embed', timeoutMs: EMBED_TIMEOUT_MS, attempts: 1 },
    );
    const values = json?.embedding?.values;
    return Array.isArray(values) && values.length > 0 ? values : null;
  } catch (err) {
    if (err instanceof gemini.AiUnavailableError && ['billing', 'config'].includes(err.kind)) throw err;
    return null;
  }
}

/** Cosine similarity between two equal-length vectors. Returns 0 if either is missing/mismatched. */
function _cosineSimilarity(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let dot = 0, normA = 0, normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

/**
 * Compares the post's image with each candidate, MAX_CONCURRENT at a time,
 * stopping at the run deadline or MAX_GENERATIONS_PER_RUN. Billing/config
 * failures abort the whole run; a transient failure or invalid answer only
 * skips that candidate. Returns the matches above MATCH_THRESHOLD plus
 * counts, so the caller can tell "no matches" from "AI didn't answer".
 */
async function _compareAll(post, ownImage, candidates, geminiKey, run) {
  const outcome = { results: [], attempted: 0, valid: 0, transientFailures: 0, lastKind: 'service' };

  for (let i = 0; i < candidates.length; i += MAX_CONCURRENT) {
    if (Date.now() > run.deadline) {
      console.warn('[LostFound] run deadline reached — saving the results so far');
      break;
    }
    const batch = candidates.slice(i, i + MAX_CONCURRENT);
    await Promise.all(batch.map(async candidate => {
      if (run.generations >= MAX_GENERATIONS_PER_RUN) return;
      const image = await _fetchImage(candidate.imageUrl, run);
      if (!image) return;
      run.generations++;
      outcome.attempted++;
      try {
        const result = await _compareImages(
          ownImage, image, geminiKey, _daysBetween(post.createdAt, candidate.createdAt));
        if (!result) return;
        outcome.valid++;
        if (result.confidence >= MATCH_THRESHOLD) outcome.results.push({ candidate, geminiResult: result });
      } catch (err) {
        if (err instanceof gemini.AiUnavailableError) {
          if (['billing', 'config'].includes(err.kind)) throw err;
          outcome.transientFailures++;
          outcome.lastKind = err.kind;
        }
      }
    }));
  }
  return outcome;
}

/**
 * One Gemini image comparison (JSON mode + responseSchema). Resolves to a
 * validated result, or null for an invalid/truncated answer; throws
 * AiUnavailableError / AiRequestError from the HTTP layer.
 */
async function _compareImages(image1, image2, geminiKey, daysElapsed) {
  const body = {
    contents: [{
      parts: [
        { text: _buildPrompt(daysElapsed) },
        { inline_data: { mime_type: image1.mimeType, data: image1.data } },
        { inline_data: { mime_type: image2.mimeType, data: image2.data } },
      ],
    }],
    generationConfig: {
      temperature: 0.1,
      maxOutputTokens: MATCH_MAX_OUTPUT_TOKENS,
      responseMimeType: 'application/json',
      responseSchema: {
        type: 'OBJECT',
        properties: {
          confidence: { type: 'INTEGER' },
          reason:     { type: 'STRING'  },
          comparisonTable: {
            type: 'ARRAY',
            items: {
              type: 'OBJECT',
              properties: {
                featureName: { type: 'STRING' },
                pet1Value:   { type: 'STRING' },
                pet2Value:   { type: 'STRING' },
                status:      { type: 'STRING', enum: ['MATCH', 'MISMATCH', 'CANNOT_DETERMINE'] },
              },
              required: ['featureName', 'pet1Value', 'pet2Value', 'status'],
            },
          },
        },
        required: ['confidence', 'reason', 'comparisonTable'],
      },
    },
  };
  const json = await gemini.geminiPost(GEMINI_GENERATE_URL, geminiKey, body, {
    label: 'match', timeoutMs: MATCH_TIMEOUT_MS,
  });
  return gemini.parseMatchResult(json);
}

/**
 * Recalibrated prompt — balanced between the original "forensic skeptic" (which
 * capped valid same-pet matches at ≤25) and a loose similarity scorer.
 * Same-species + same-colour + same-area → 50-65.
 * Clear individual identifiers (unique patch, scar, collar) → 70-90.
 * Confirmed different animal (visible mismatch in unique feature, OR an
 * unexplained age/size gap) → 0-30.
 * All Hebrew text fields in the JSON.
 */
function _buildPrompt(daysElapsed) {
  const elapsedNote = (typeof daysElapsed === 'number' && !Number.isNaN(daysElapsed))
    ? `The two reports were filed ${daysElapsed} day(s) apart.`
    : `The time gap between the two reports is unknown — assume it could be anywhere from same-day to several weeks.`;

  return `You are a forensic photo analyst verifying whether two pet photos show the SAME individual animal, for a lost-and-found reunification app.
Be accurate, not optimistic: a false "match" gives an owner false hope and wastes time better spent searching elsewhere. A missed match is recoverable — a false positive is not. When evidence is ambiguous, score conservatively.

Your task: decide whether Photo 1 and Photo 2 show the SAME individual animal.

${elapsedNote}

SCORING GUIDE — assign a confidence integer (0-100):
- 85-100 : Strong individual match — a SPECIFIC, independently-verifiable identifying feature (irregular patch shape, scar, ear notch, eye condition, asymmetric marking) is clearly visible and matching in BOTH photos, AND nothing else contradicts it.
- 65-84  : Likely same animal — most individual features align; minor angle/quality differences explain small gaps.
- 50-64  : Possible match — same species/breed/colour/area, individual features not fully visible but nothing contradicts.
- 30-49  : Weak match — same general type but no individual-level evidence confirmed.
- 0-29   : Not a match — a contradiction was found (unique feature absent/different, OR an age/size gap not explained by the elapsed time).

RULES:
- Same breed + same colour alone = 35-45. Sharing a common coat pattern (e.g. "calico", "tabby", "black and white") is NOT by itself strong evidence — many unrelated animals share these patterns. Only credit colour/pattern as strong evidence if you can point to a SPECIFIC irregular or asymmetric detail that matches in both photos — not just "both have black, orange and white fur".
- AGE & SIZE CHECK (mandatory, evaluate this before assigning a final score): Compare apparent developmental stage — head-to-body ratio, eye/ear size relative to the face, leg length, coat fluffiness, overall size. A young kitten/puppy (round face, oversized eyes/ears, short legs, fluffy coat) looks visibly different from a mature adult of the same breed. Decide whether the elapsed time between reports plausibly explains any visible difference (kittens/puppies change dramatically over 4-8 weeks; adults change very little over weeks or months). If the age/size gap is NOT plausibly explained by the elapsed time, this is a disqualifying mismatch — cap confidence at 0-20 regardless of colour/pattern similarity.
- A unique marker present in Photo 1 but clearly absent (not just hidden) in Photo 2 = drop to 0-30.
- Low photo quality or awkward angle: do NOT penalise heavily — score what you CAN see. But never invent a matching detail you cannot actually verify in both photos.
- "reason" must be in Hebrew and must name the specific feature(s) that drove the score up or down, including the age/size assessment.
- All text fields (featureName, pet1Value, pet2Value, reason) MUST be in Hebrew.
- "status" must be exactly one of: MATCH, MISMATCH, CANNOT_DETERMINE.

Compare these 6 categories in the comparisonTable, in this order:
1. סוג וגזע (Species & Breed)
2. גיל וגודל יחסי (Apparent Age & Relative Size — kitten/puppy vs. adult, body proportions)
3. צבע ודוגמת פרווה (Colour & Coat Pattern — credit MATCH only for a specific identifying detail, not shared common colours)
4. מבנה פנים וראש (Face & Head — eyes, ears, nose, facial markings)
5. סימנים מיוחדים (Unique markings, scars, patches, ear notches)
6. אביזרים (Accessories — collar, harness, tag)`;
}

/**
 * Writes match results bidirectionally using Admin SDK batch writes.
 * The reporter perspective is swapped for the candidate's document
 * (pet1Value ↔ pet2Value) so each post sees itself as "pet 1".
 */
async function _writeMatches(db, postId, post, matchResults, runId) {
  for (const { candidate, geminiResult } of matchResults) {
    const matchForPost = {
      postId: candidate.id,
      imageUrl: candidate.imageUrl || '',
      reporterName: candidate.reporterName || '',
      confidence: geminiResult.confidence,
      reason: geminiResult.reason,
      features: geminiResult.comparisonTable,
    };

    const matchForCandidate = {
      postId: postId,
      imageUrl: post.imageUrl || '',
      reporterName: post.reporterName || '',
      confidence: geminiResult.confidence,
      reason: geminiResult.reason,
      // Swap perspective: pet1Value and pet2Value are from candidate's viewpoint
      features: geminiResult.comparisonTable.map(f => ({
        featureName: f.featureName,
        pet1Value: f.pet2Value,
        pet2Value: f.pet1Value,
        status: f.status,
      })),
    };

    await Promise.all([
      // The post's own list is written only while this run still owns it.
      _addMatchDeduped(db, postId, matchForPost, runId),
      _addMatchDeduped(db, candidate.id, matchForCandidate),
    ]);

    console.log(`[LostFound] Match saved: ${postId} ↔ ${candidate.id} (${geminiResult.confidence}%)`);
  }
}

/**
 * Adds a match entry to a post's matches array, deduplicating by postId.
 * With [runId], the write is skipped unless that run still owns the post, so
 * a stale worker can't add results to a newer run's list.
 */
async function _addMatchDeduped(db, targetPostId, matchData, runId = null) {
  const docRef = db.collection('lost_found_posts').doc(targetPostId);
  await db.runTransaction(async tx => {
    const snap = await tx.get(docRef);
    if (!snap.exists) return;
    if (runId && snap.data().matchingRunId !== runId) return;
    const existing = snap.data().matches || [];
    const filtered = existing.filter(m => m.postId !== matchData.postId);
    filtered.push(matchData);
    tx.update(docRef, { matches: filtered });
  });
}

/** Whole days between two Firestore Timestamps (or Dates). Returns null if either is missing/invalid. */
function _daysBetween(ts1, ts2) {
  if (!ts1 || !ts2) return null;
  const d1 = typeof ts1.toDate === 'function' ? ts1.toDate() : new Date(ts1);
  const d2 = typeof ts2.toDate === 'function' ? ts2.toDate() : new Date(ts2);
  if (Number.isNaN(d1.getTime()) || Number.isNaN(d2.getTime())) return null;
  return Math.round(Math.abs(d2.getTime() - d1.getTime()) / 86_400_000);
}

/** Same 10 MB cap storage.rules puts on uploads. */
/**
 * Downloads one of our own Lost & Found Storage images and normalizes it for
 * Gemini (functions/images.js): resolves to `{ data, mimeType, width, height }`
 * or null. Candidates' imageUrl fields are client-written too, so the
 * allowlist is checked here for every download, not only at the callables.
 * Redirects are refused so an allowed URL can't bounce the request elsewhere;
 * the Content-Type header is only a first gate — the actual bytes are decoded
 * and validated. With a [run], each URL is fetched and processed once per run.
 */
function _fetchImage(url, run = null) {
  if (run && run.images.has(url)) return run.images.get(url);
  const pending = _downloadAndNormalize(url);
  if (run) run.images.set(url, pending);
  return pending;
}

async function _downloadAndNormalize(url) {
  if (!protections.isAllowedImageUrl(url)) {
    console.warn('[LostFound] Refused to download a non-Storage image URL');
    return null;
  }
  const maxBytes = images.IMAGE_LIMITS.maxInputBytes;
  try {
    const res = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(30_000) });
    if (!res.ok) {
      console.warn('[LostFound] Image download failed', res.status);
      return null;
    }
    const contentType = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!contentType.startsWith('image/')) {
      console.warn('[LostFound] Refused non-image content type', protections.sanitize(contentType, 40));
      return null;
    }
    if (Number(res.headers.get('content-length') || 0) > maxBytes) return null;
    const buffer = Buffer.from(await res.arrayBuffer());
    if (buffer.length > maxBytes) return null;
    return await images.normalizeImage(buffer);
  } catch (err) {
    if (err instanceof images.ImageRejectedError) {
      console.warn('[LostFound] Image rejected:', err.reason);
    } else {
      console.warn('[LostFound] Image download error:', protections.sanitize(err));
    }
    return null;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
//  Admin — AI report triage (server-side, Blaze)
//
//  Classifies a moderation report into severity/category/action/rationale
//  using Gemini. Runs server-side so the Gemini API key never ships inside
//  the app binary (the previous client-side implementation compiled the key
//  into the APK). Same prompt and response contract as the old client call —
//  ModerationQueueScreen caches the result on the report document as before.
// ─────────────────────────────────────────────────────────────────────────────

const TRIAGE_ACTIONS = ['delete', 'dismiss', 'escalate'];

exports.triageReport = functions
  .runWith({ ...AI_RUNTIME, maxInstances: 5, timeoutSeconds: 60 })
  .https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError('unauthenticated', 'Sign in required.');
  }
  await protections.checkAppCheck(context, 'triageReport');

  // Admin-only — mirrors the moderation queue's own access control.
  const callerSnap = await admin.firestore()
    .collection('users').doc(context.auth.uid).get();
  if (callerSnap.data()?.role !== 'admin' || trust.restrictionState(callerSnap.data()).restricted) {
    throw new functions.https.HttpsError(
      'permission-denied', 'Only an admin can triage reports.');
  }

  const type = (data && data.type) ? String(data.type) : '';
  const reason = (data && data.reason) ? String(data.reason) : '';
  const content = (data && data.content) ? String(data.content) : '';
  if (!type || !reason || type.length > 32 || reason.length > 500 || content.length > 10_000) {
    throw new functions.https.HttpsError(
      'invalid-argument', 'type and reason are required.');
  }

  const geminiKey = protections.geminiKey();
  await protections.assertAiAvailable();
  await protections.consumeQuota(context.auth.uid, 'triageReport');

  const hasContent = content.trim().length > 0;
  // Cap content length to keep the request small and cheap.
  const clipped = hasContent
    ? (content.trim().length > 600
        ? `${content.trim().substring(0, 600)}…`
        : content.trim())
    : '';

  const prompt = `
אתה מנהל קהילה של אפליקציית טיפול בחיות מחמד. קיבלת דיווח של משתמש על תוכן.
סוג היעד: ${type}
סיבת הדיווח: "${reason}"
${hasContent ? `התוכן שדווח: "${clipped}"` : '(התוכן שדווח אינו זמין — התבסס על סיבת הדיווח בלבד)'}

${hasContent ? 'התבסס בעיקר על התוכן שדווח עצמו, ולאחר מכן על סיבת הדיווח.' : ''}
דרג את חומרת הדיווח לפי ההשפעה הפוטנציאלית על המשתמשים והחיות:
- 5 = קריטי: סכנת בטיחות, אכזריות לבעלי חיים, איום, הונאה חמורה
- 4 = גבוה: הטרדה, תוכן פוגעני חמור, הונאה
- 3 = בינוני: תוכן לא הולם, ויכוח
- 2 = נמוך: ספאם, פרסומת
- 1 = זניח: תלונה קלה, אי-הבנה

קטגוריות אפשריות: בטיחות, אכזריות לבעלי חיים, הטרדה, ספאם, הונאה, תוכן לא הולם, אחר.
פעולה מומלצת: "delete" (מחיקת התוכן), "escalate" (הסלמה לבדיקה), או "dismiss" (התעלמות).

החזר אך ורק JSON, ללא markdown וללא טקסט נוסף:
{"severity": 3, "category": "ספאם", "action": "dismiss", "rationale": "משפט קצר בעברית"}`;

  let decoded;
  try {
    decoded = await gemini.geminiPost(GEMINI_GENERATE_URL, geminiKey, {
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: { temperature: 0.2, maxOutputTokens: TRIAGE_MAX_OUTPUT_TOKENS },
    }, { label: 'triage', timeoutMs: TRIAGE_TIMEOUT_MS });
  } catch (err) {
    if (err instanceof gemini.AiUnavailableError) throw protections.aiUnavailableError(err.kind);
    throw new functions.https.HttpsError('internal', 'Triage request failed.', { reason: 'ai_failed' });
  }

  let text = gemini.responseText(decoded);
  if (!text) {
    throw new functions.https.HttpsError('internal', 'Empty triage response.', { reason: 'ai_invalid_response' });
  }

  // Strip markdown fences if present.
  text = text.trim();
  if (text.startsWith('```')) {
    text = text.replace(/```[a-zA-Z]*/g, '').replace(/```/g, '').trim();
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    // The text can quote reported user content — log its size, not the text.
    console.error('[Triage] Unparseable triage JSON, length', text.length);
    throw new functions.https.HttpsError('internal', 'Unparseable triage response.', { reason: 'ai_invalid_response' });
  }

  const severity = Math.min(5, Math.max(1, parseInt(parsed.severity, 10) || 3));
  const action = String(parsed.action || '').toLowerCase();
  const category = String(parsed.category || '').trim();

  return {
    severity,
    category: category.length > 0 ? category : 'אחר',
    action: TRIAGE_ACTIONS.includes(action) ? action : 'escalate',
    rationale: String(parsed.rationale || '').trim(),
  };
});

// ─────────────────────────────────────────────────────────────────────────────
//  Admin — role assignment (server-side, Blaze)
//
//  Promoting/revoking admin must never be a direct client write to
//  /users/{uid}.role — firestore.rules deliberately excludes `role` from the
//  admin-update branch so this function is the only path. That buys us two
//  things a raw client write can't: a guard against locking the app out of
//  its own admin tooling by demoting the last admin, and an audit trail of
//  who changed whose role and when.
// ─────────────────────────────────────────────────────────────────────────────

const ASSIGNABLE_ROLES = ['petOwner', 'serviceProvider', 'admin'];

exports.setUserRole = functions
  .runWith({ maxInstances: 5 })
  .https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError('unauthenticated', 'Sign in required.');
  }
  await protections.checkAppCheck(context, 'setUserRole');
  await protections.consumeQuota(context.auth.uid, 'setUserRole');

  const targetUid = data && data.targetUid;
  const newRole = data && data.newRole;
  if (!targetUid || !ASSIGNABLE_ROLES.includes(newRole)) {
    throw new functions.https.HttpsError(
      'invalid-argument',
      'targetUid and a valid newRole are required.'
    );
  }

  const db = admin.firestore();
  const callerRef = db.collection('users').doc(context.auth.uid);
  const targetRef = db.collection('users').doc(targetUid);

  // The caller check, the last-admin check and the role write run in one
  // transaction. Done as separate reads, two admins demoting each other at
  // the same moment would each see "2 admins" and both succeed, leaving none.
  // Reading every admin doc inside the transaction makes the two writes
  // conflict, so one retries, sees a single admin left, and is refused.
  const { callerSnap, targetSnap, previousRole } = await db.runTransaction(async (tx) => {
    const [caller, target] = await tx.getAll(callerRef, targetRef);
    if (caller.data()?.role !== 'admin' || trust.restrictionState(caller.data()).restricted) {
      throw new functions.https.HttpsError(
        'permission-denied',
        'Only an admin can change a user\'s role.'
      );
    }
    if (!target.exists) {
      throw new functions.https.HttpsError('not-found', 'Target user not found.');
    }
    const prev = target.data()?.role || null;
    // A restricted account can't be made an admin (lift the restriction first).
    if (newRole === 'admin' && trust.restrictionState(target.data()).restricted) {
      throw new functions.https.HttpsError(
        'failed-precondition', 'Lift the account restriction before granting admin.', { reason: 'target_restricted' });
    }

    // Demoting the last admin would lock everyone out of admin tooling —
    // including the ability to promote a new admin back in. Only real admins
    // count: seeded mock admin docs (seedMockAdmins) have no Auth account, so
    // they can't sign in and must not make the last real admin look redundant.
    if (prev === 'admin' && newRole !== 'admin') {
      const admins = await tx.get(db.collection('users').where('role', '==', 'admin'));
      // Same rule as deleteAccount (accounts.isLastRealAdmin): another real
      // admin — not mock, not mid-deletion — must remain after this change.
      if (accounts.isLastRealAdmin(admins.docs, targetUid)) {
        throw new functions.https.HttpsError(
          'failed-precondition',
          'Cannot remove the last remaining admin.'
        );
      }
    }

    if (prev !== newRole) tx.update(targetRef, { role: newRole, userType: newRole });
    return { callerSnap: caller, targetSnap: target, previousRole: prev };
  });

  if (previousRole === newRole) {
    // Still (re-)set the custom claim even on a no-op Firestore change — this
    // is what lets the very first bootstrapped admin (role: 'admin' already
    // set by hand in Firestore/console, but never granted the claim) pick up
    // `request.auth.token.role` by calling this once on themselves.
    await trust.mergeClaims(targetUid, { role: newRole });
    return { success: true, unchanged: true };
  }

  // Custom claims back the storage.rules poi_images admin check — Storage
  // rules can't query Firestore the way Firestore rules' isAdmin() can, so
  // the role has to be mirrored onto the auth token itself. Note: this only
  // takes effect on the target's NEXT ID token refresh (new sign-in, or an
  // explicit getIdToken(true)) — Firebase Auth doesn't push claim changes to
  // already-issued tokens.
  await trust.mergeClaims(targetUid, { role: newRole });

  await db.collection('admin_audit').add({
    actorUid: context.auth.uid,
    actorName: callerSnap.data()?.name || null,
    targetUid,
    targetName: targetSnap.data()?.name || null,
    previousRole,
    newRole,
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
  });

  return { success: true, unchanged: false };
});

// ─────────────────────────────────────────────────────────────────────────────
//  Demo seeding — mock admins (server-side, Blaze)
//
//  firestore.rules blocks role:'admin' on every client create, including
//  isMock writes — no client write can self-promote to admin, by design. This
//  callable is the seed-data equivalent: it uses the Admin SDK to write a
//  small, fixed set of mock admin docs at hardcoded seed_admin_N ids, so demo
//  data can include admin accounts without weakening that rule. It never
//  touches the caller's own uid or any arbitrary uid, and these doc ids don't
//  correspond to any real Firebase Auth account — so this grants no one
//  real admin access (the app's actual admin gate is the caller's own
//  /users/{request.auth.uid}.role, checked by isAdmin() and mirrored onto the
//  auth token by setUserRole). It only produces mock rows for the admin user
//  directory to display.
// ─────────────────────────────────────────────────────────────────────────────

exports.seedMockAdmins = functions
  .runWith({ maxInstances: 2 })
  .https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError('unauthenticated', 'Sign in required.');
  }
  await protections.checkAppCheck(context, 'seedMockAdmins');
  await protections.consumeQuota(context.auth.uid, 'seedMockAdmins');

  // Admin-only, like the seeding UI that calls it. Without this, any signed-in
  // user could write role:'admin' docs with arbitrary content.
  const db = admin.firestore();
  const callerSnap = await db.collection('users').doc(context.auth.uid).get();
  if (callerSnap.data()?.role !== 'admin' || trust.restrictionState(callerSnap.data()).restricted) {
    throw new functions.https.HttpsError(
      'permission-denied',
      'Only an admin can seed demo data.'
    );
  }

  const admins = data && Array.isArray(data.admins) ? data.admins : [];
  if (admins.length === 0 || admins.length > 10) {
    throw new functions.https.HttpsError(
      'invalid-argument',
      'Provide 1-10 admin profiles.'
    );
  }

  const batch = db.batch();
  admins.forEach((profile, i) => {
    const uid = `seed_admin_${i}`;
    // Public profile and private account details are separate docs (SEC-1).
    batch.set(db.collection('users').doc(uid).collection('private').doc('account'), {
      email: `admin${i}@demo.petpal.com`,
      phone: profile.phone || null,
      location: profile.location || null,
    });
    batch.set(db.collection('users').doc(uid), {
      uid,
      name: profile.name || `Admin ${i}`,
      bio: profile.bio || null,
      role: 'admin',
      userType: 'admin',
      isVerified: true,
      isMock: true,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });
  });
  await batch.commit();

  return { success: true, count: admins.length };
});

// ─────────────────────────────────────────────────────────────────────────────
//  Account deletion (PRIV-1) — see functions/accounts.js
//
//  The app re-authenticates the user (password) and then calls this. The
//  server checks the sign-in is recent (auth_time) rather than trusting the
//  client, refuses to delete the last real admin, and deletes or anonymizes
//  every piece of the account before deleting the Auth user last. Safe to
//  call again if it fails part-way.
// ─────────────────────────────────────────────────────────────────────────────

exports.deleteAccount = functions
  .runWith({ maxInstances: 5, timeoutSeconds: 540, memory: '512MB' })
  .https.onCall(async (data, context) => {
    if (!context.auth) throw new functions.https.HttpsError('unauthenticated', 'Sign in required.');
    await protections.checkAppCheck(context, 'deleteAccount');
    await protections.consumeQuota(context.auth.uid, 'deleteAccount');

    if (accounts.secondsSinceSignIn(context.auth.token) > accounts.REAUTH_WINDOW_SECONDS) {
      throw new functions.https.HttpsError(
        'failed-precondition', 'Please sign in again to delete your account.', { reason: 'reauth_required' });
    }

    try {
      await accounts.deleteAccountForUser(context.auth.uid);
    } catch (err) {
      if (err.code === 'last_admin') {
        throw new functions.https.HttpsError(
          'failed-precondition', 'The last administrator cannot delete their account.', { reason: 'last_admin' });
      }
      if (err.code === 'in_progress') {
        throw new functions.https.HttpsError(
          'failed-precondition', 'Account deletion is already in progress.', { reason: 'deletion_in_progress' });
      }
      console.error('[deleteAccount] failed:', protections.sanitize(err));
      throw new functions.https.HttpsError(
        'internal', 'Account deletion did not finish. Please try again.', { reason: 'deletion_incomplete' });
    }
    return { success: true };
  });

/**
 * PRIV-1 account-deletion upkeep, hourly: finishes failed or interrupted
 * deletions and runs the post-deletion sweep. Account deletion is only fully
 * operational with this deployed. Separate from verification retention, so
 * each can be deployed and disabled independently.
 */
exports.accountDeletionMaintenance = functions
  .runWith({ timeoutSeconds: 540, memory: '512MB' })
  .pubsub.schedule('every 60 minutes')
  .timeZone('Asia/Jerusalem')
  .onRun(async () => {
    const r = await accounts.accountDeletionMaintenance();
    console.log('[accountDeletionMaintenance]', JSON.stringify(r));
    return null;
  });

/**
 * PRIV-1 safety net: when a Firebase Auth account disappears by any other
 * path (an older app build deleting the sign-in from the client, or the
 * console), finish deleting the account's data.
 */
exports.onAuthUserDeleted = functions
  .runWith({ timeoutSeconds: 540, memory: '512MB' })
  .auth.user().onDelete(async (user) => {
    // Phase D: Firebase lets a user delete their own sign-in directly (the
    // Auth REST API), and nothing can block that — so an admin could remove
    // themselves outside the app's last-admin check. That can't be prevented,
    // only detected: it's audited, and if no real admin remains an alert is
    // raised (system/alerts + an error log) for the project owner, who
    // restores admin access with functions/scripts/restore-admin.js.
    const profile = await trust.profileOf(user.uid).catch(() => null);
    const wasRealAdmin = !!profile && profile.role === 'admin' && profile.isMock !== true;
    const outcome = await accounts.cleanUpAfterAuthDeletion(user.uid);
    console.log(`[onAuthUserDeleted] ${outcome}`);
    if (wasRealAdmin && outcome !== 'skipped') await accounts.reportAdminAuthDeletion(user.uid);
    return null;
  });

/**
 * PRIV-2: admins view ID and selfie photos only through this function.
 * storage.rules deny every client read of those folders (a signed-in Firebase
 * read would mint a bearer download token), so the bytes are fetched here
 * with the Admin SDK, which creates no token. Admin-only, rate limited, and
 * every view is written to admin_audit.
 */
exports.getVerificationImage = functions
  .runWith({ maxInstances: 5, timeoutSeconds: 60, memory: '256MB' })
  .https.onCall(async (data, context) => {
    if (!context.auth) throw new functions.https.HttpsError('unauthenticated', 'Sign in required.');
    await protections.checkAppCheck(context, 'getVerificationImage');
    const db = admin.firestore();
    // Phase D: an admin account that is itself restricted can't view them either.
    await trust.requireAdmin(context.auth.uid).catch(() => {
      throw new functions.https.HttpsError('permission-denied', 'Only an admin can view verification documents.');
    });
    await protections.consumeQuota(context.auth.uid, 'getVerificationImage');
    const requestId = data && typeof data.requestId === 'string' ? data.requestId : '';
    const kind = data && data.kind;
    if (!requestId || !['id', 'selfie'].includes(kind)) {
      throw new functions.https.HttpsError('invalid-argument', 'requestId and kind (id|selfie) are required.');
    }
    const reqSnap = await db.collection('verification_requests').doc(requestId).get();
    if (!reqSnap.exists) throw new functions.https.HttpsError('not-found', 'Request not found.');
    const request = reqSnap.data();
    if (request.documentsPurgedAt) {
      throw new functions.https.HttpsError('not-found', 'Documents were deleted.', { reason: 'documents_purged' });
    }
    const path = accounts.verificationImagePath(request, kind);
    const file = path && admin.storage().bucket().file(path);
    const [exists] = file ? await file.exists() : [false];
    if (!exists) throw new functions.https.HttpsError('not-found', 'Image not found.', { reason: 'image_missing' });
    const [meta] = await file.getMetadata();
    if (Number(meta.size || 0) > 10 * 1024 * 1024) {
      throw new functions.https.HttpsError('failed-precondition', 'Image too large.', { reason: 'image_unusable' });
    }
    const [bytes] = await file.download();
    await db.collection('admin_audit').add({
      action: 'view_verification_document',
      actorUid: context.auth.uid,
      targetUid: request.userId,
      requestId,
      kind,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    return { contentType: meta.contentType || 'image/jpeg', data: bytes.toString('base64') };
  });

/**
 * PRIV-2: Firebase adds a bearer download token to every client upload. For
 * ID and selfie photos it is removed right away, so no URL can open them;
 * only the owner and admins can read them, signed in, through storage.rules.
 */
exports.onVerificationUpload = functions
  .runWith({ timeoutSeconds: 60, memory: '256MB' })
  .storage.object().onFinalize(async (object) => {
    if (!accounts.isVerificationImagePath(object.name)) return null;
    if (!(object.metadata && object.metadata.firebaseStorageDownloadTokens)) return null;
    try {
      await accounts.rewriteWithoutDownloadTokens(admin.storage().bucket(object.bucket).file(object.name));
    } catch (err) {
      // A newer upload replaced it; that upload's own trigger handles it.
      if (err.code !== 'changed_during_rewrite') throw err;
    }
    return null;
  });

/**
 * PRIV-2 retention (30 days after a decision). Deployed separately and OFF by
 * default: it deletes nothing unless system/privacy.verificationPurgeEnabled
 * is true, which the owner switches on after approving the retention policy.
 */
exports.purgeVerificationDocuments = functions
  .runWith({ timeoutSeconds: 540, memory: '512MB' })
  .pubsub.schedule('every 24 hours')
  .timeZone('Asia/Jerusalem')
  .onRun(async () => {
    const flag = await admin.firestore().doc('system/privacy').get();
    if (!(flag.exists && flag.data().verificationPurgeEnabled === true)) {
      console.log('[purgeVerificationDocuments] disabled (system/privacy.verificationPurgeEnabled != true)');
      return null;
    }
    const r = await accounts.purgeVerificationDocuments();
    console.log(`[purgeVerificationDocuments] purged ${r.purged} (failed ${r.failed})`);
    return null;
  });

// ─────────────────────────────────────────────────────────────────────────────
//  Phase D — trust & safety (see trust.js and moderation.js)
// ─────────────────────────────────────────────────────────────────────────────

/** SAFE-1: admin suspends (days), bans, or lifts a restriction. Audited. */
exports.setUserRestriction = functions
  .runWith({ maxInstances: 5, timeoutSeconds: 120 })
  .https.onCall(async (data, context) => {
    if (!context.auth) throw new functions.https.HttpsError('unauthenticated', 'Sign in required.');
    await protections.checkAppCheck(context, 'setUserRestriction');
    await trust.requireAdmin(context.auth.uid);
    await protections.consumeQuota(context.auth.uid, 'setUserRestriction');
    const d = data || {};
    return trust.setUserRestriction({
      actorUid: context.auth.uid,
      targetUid: d.targetUid,
      action: d.action,
      days: d.days,
      reasonCode: d.reasonCode,
      note: d.note,
    });
  });

/**
 * SAFE-1 upkeep, hourly: tidies up suspensions whose end has passed (profile
 * active again, Storage claim removed, system-hidden listings restored when
 * eligible, audited), and reconciles restricted accounts (a booking accept
 * that raced the restriction is withdrawn; the Storage claim re-synced).
 * Enforcement never waits for this — rules and callables stop restricting at
 * suspendedUntil on their own, and deny restricted accounts immediately.
 */
exports.trustMaintenance = functions
  .runWith({ timeoutSeconds: 300, memory: '256MB' })
  .pubsub.schedule('every 60 minutes')
  .timeZone('Asia/Jerusalem')
  .onRun(async () => {
    const expired = await trust.expireSuspensions();
    const reconciled = await trust.reconcileRestrictedAccounts();
    console.log('[trustMaintenance]', JSON.stringify({ expired, reconciled }));
    return null;
  });

/** SAFE-2: admin approves/rejects a verification request, or revokes a verification. Audited. */
exports.reviewVerificationRequest = functions
  .runWith({ maxInstances: 5, timeoutSeconds: 120 })
  .https.onCall(async (data, context) => {
    if (!context.auth) throw new functions.https.HttpsError('unauthenticated', 'Sign in required.');
    await protections.checkAppCheck(context, 'reviewVerificationRequest');
    await trust.requireAdmin(context.auth.uid);
    await protections.consumeQuota(context.auth.uid, 'reviewVerification');
    const d = data || {};
    return trust.reviewVerification({
      actorUid: context.auth.uid,
      requestId: d.requestId,
      targetUid: d.targetUid,
      decision: d.decision,
      notes: d.notes,
    });
  });

const VERIFICATION_IMAGE_MAX_BYTES = images.VERIFICATION_IMAGE_LIMITS.maxInputBytes; // two images stay under the 10 MB callable limit as base64

/** Cheap shape check of a base64 image argument (before any quota is used). */
function decodeVerificationImage(value, label) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new functions.https.HttpsError('invalid-argument', `${label} is required.`);
  }
  // base64 is 4/3 of the bytes; refuse oversized input before decoding it.
  if (value.length > Math.ceil(VERIFICATION_IMAGE_MAX_BYTES / 3) * 4 + 4) {
    throw new functions.https.HttpsError('invalid-argument', `${label} is too large.`, { reason: 'image_size' });
  }
  const buf = Buffer.from(value, 'base64');
  if (buf.length === 0 || buf.length > VERIFICATION_IMAGE_MAX_BYTES) {
    throw new functions.https.HttpsError('invalid-argument', `${label} is empty or too large.`, { reason: 'image_size' });
  }
  return buf;
}

/**
 * Decodes and re-encodes an ID/selfie image (images.normalizeVerificationImage):
 * only real JPEG/PNG/WebP pixels are stored, never the uploaded bytes, and
 * all metadata (EXIF, GPS location, device) is dropped.
 */
async function normalizeVerificationUpload(buf, label) {
  try {
    return await images.normalizeVerificationImage(buf);
  } catch (err) {
    if (!(err instanceof images.ImageRejectedError)) throw err;
    const reason = ['too_large', 'too_many_pixels'].includes(err.reason) ? 'image_size' : 'image_type';
    throw new functions.https.HttpsError('invalid-argument', `${label} is not a usable image (${err.reason}).`, { reason });
  }
}

/**
 * SAFE-2 + the PRIV-2 follow-up: a provider submits (or re-submits after a
 * rejection) their ID photo and live selfie. The images are written here with
 * the Admin SDK — which never creates a download token — so there's no window
 * in which a bearer URL to an ID document exists. storage.rules deny client
 * writes to those folders. One pending request per provider at a time.
 */
exports.submitProviderVerification = functions
  .runWith({ maxInstances: 10, timeoutSeconds: 60, memory: '512MB' })
  .https.onCall(async (data, context) => {
    if (!context.auth) throw new functions.https.HttpsError('unauthenticated', 'Sign in required.');
    await protections.checkAppCheck(context, 'submitProviderVerification');
    const uid = context.auth.uid;
    const profile = await trust.requireActiveAccount(uid);
    if (!trust.isProviderRole(profile.role)) {
      throw new functions.https.HttpsError('failed-precondition', 'Only service providers verify their identity.', { reason: 'not_provider' });
    }
    if (profile.isVerified === true) {
      throw new functions.https.HttpsError('failed-precondition', 'Already verified.', { reason: 'already_verified' });
    }
    // Cheap checks first, so a malformed or duplicate call doesn't use up the
    // provider's allowance; the quota then guards the Storage writes.
    const idRaw = decodeVerificationImage(data && data.idImage, 'idImage');
    const selfieRaw = decodeVerificationImage(data && data.selfieImage, 'selfieImage');
    if (profile.accountDeletion === 'pending') {
      throw new functions.https.HttpsError('failed-precondition', 'This account is being deleted.', { reason: 'account_deleting' });
    }

    const db = admin.firestore();
    const pending = db.collection('verification_requests').where('userId', '==', uid).where('status', '==', 'pending');
    if (!(await pending.limit(1).get()).empty) {
      throw new functions.https.HttpsError('failed-precondition', 'A request is already waiting for review.', { reason: 'already_pending' });
    }
    await protections.consumeQuota(uid, 'submitProviderVerification');
    // Decoding is the expensive step, so it runs after the quota.
    const id = await normalizeVerificationUpload(idRaw, 'idImage');
    const selfie = await normalizeVerificationUpload(selfieRaw, 'selfieImage');

    const bucket = admin.storage().bucket();
    const idPath = `id_photos/${uid}`;
    const selfiePath = `selfie_photos/${uid}`;
    const save = (path, img) => bucket.file(path).save(img.buf, {
      resumable: false,
      contentType: img.contentType,
      metadata: { cacheControl: 'private, max-age=0', metadata: { uploadedVia: 'submitProviderVerification' } },
    });
    await save(idPath, id);
    await save(selfiePath, selfie);

    // The pending check is repeated inside the transaction, so two concurrent
    // submissions can't both file a request.
    const reqRef = db.collection('verification_requests').doc();
    await db.runTransaction(async (tx) => {
      const again = await tx.get(pending.limit(1));
      if (!again.empty) {
        throw new functions.https.HttpsError('failed-precondition', 'A request is already waiting for review.', { reason: 'already_pending' });
      }
      tx.set(reqRef, {
        userId: uid,
        userName: typeof profile.name === 'string' ? profile.name.slice(0, 100) : '',
        status: 'pending',
        idPhotoPath: idPath,
        selfiePath,
        documents: [idPath, selfiePath],
        requestedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
    });
    return { requestId: reqRef.id };
  });

/**
 * STORE-4: report abuse. Each reporter gets a daily allowance; reports over it
 * are closed automatically (`rateLimited`), so a flood can't bury the queue.
 * Redelivered events aren't charged twice (idempotency key).
 */
/** Who wrote the reported content (uid), or null when it can't be found. */
async function reportedAuthor(r) {
  const db = admin.firestore();
  const id = typeof r.targetId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(r.targetId) ? r.targetId : null;
  const parent = typeof r.parentId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(r.parentId) ? r.parentId : null;
  if (!id) return null;
  if (r.type === 'user') return id;
  if (r.type === 'post') return (await db.collection('posts').doc(id).get()).data()?.authorUid || null;
  if (r.type === 'comment' && parent) {
    return (await db.collection('posts').doc(parent).collection('comments').doc(id).get()).data()?.authorUid || null;
  }
  if (r.type === 'message' && parent) {
    return (await db.collection('conversations').doc(parent).collection('messages').doc(id).get()).data()?.senderId || null;
  }
  return null;
}

exports.onReportCreate = functions.firestore
  .document('reports/{reportId}')
  .onCreate(async (snap, context) => {
    const r = snap.data() || {};
    if (r.isMock === true || r.reporterId === 'system' || !r.reporterId) return null;
    // The rules refuse a report naming the reporter as reportedUid, but a
    // client can leave reportedUid out — look up who actually wrote the
    // content. Reports on your own content are closed; for the rest the
    // author is recorded for the admins (reports are admin-only reads).
    const author = await reportedAuthor(r).catch(() => null);
    if (author && author === r.reporterId) {
      await snap.ref.update({
        status: 'dismissed', selfReport: true, resolvedBy: 'system',
        resolvedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
      return null;
    }
    if (author && !r.reportedUid) await snap.ref.update({ reportedUid: author }).catch(() => {});
    try {
      await protections.consumeQuota(r.reporterId, 'submitReport', Date.now(),
        { idempotencyKey: `report_${context.params.reportId}` });
    } catch (err) {
      if (err.code !== 'resource-exhausted') throw err;
      await snap.ref.update({
        status: 'dismissed', rateLimited: true, resolvedBy: 'system',
        resolvedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
    }
    return null;
  });

/** STORE-4: support requests get the same treatment (5 a day). */
exports.onSupportRequestCreate = functions.firestore
  .document('support_requests/{requestId}')
  .onCreate(async (snap, context) => {
    const r = snap.data() || {};
    if (!r.uid) return null;
    try {
      await protections.consumeQuota(r.uid, 'supportRequest', Date.now(),
        { idempotencyKey: `support_${context.params.requestId}` });
    } catch (err) {
      if (err.code !== 'resource-exhausted') throw err;
      await snap.ref.update({ status: 'closed', rateLimited: true });
    }
    return null;
  });
