// ─────────────────────────────────────────────────────────────────────────────
//  Account deletion (PRIV-1) and verification-document retention (PRIV-2)
//
//  deleteAccountForUser() removes a user's account consistently:
//    • personal data the user owns is DELETED: profile, private account
//      details, pets, push tokens, verification requests + ID/selfie images,
//      posts (and their comments), comments, likes, Lost & Found posts and
//      images, walk/sitting requests and offers, service listings,
//      notifications, usage counters, and every file under the user's folders;
//    • records other people still need are ANONYMIZED, not deleted: bookings
//      (the other party's history), reviews they wrote (provider ratings stay
//      fair), conversations and messages (the other participant's copy),
//      reports they filed (moderation history), admin audit entries;
//    • the Firebase Auth account is deleted LAST, so a failure part-way leaves
//      the user able to sign in and simply retry. Every step is idempotent,
//      and progress is recorded in account_deletions/{uid} (server-only).
//
//  sweepDeletedAccounts() runs the same steps once more for each completed
//  deletion after SWEEP_DELAY_MS: an ID token issued before the deletion stays
//  valid for up to an hour, so another signed-in device could still write in
//  that window. Its leftovers are removed by the sweep.
//
//  purgeVerificationDocuments() deletes ID/selfie images once a verification
//  request has been decided for VERIFICATION_RETENTION_DAYS, keeping only the
//  decision itself.
// ─────────────────────────────────────────────────────────────────────────────

const fb = require('./firebase');
const protections = require('./protections');
const admins = require('./admins');

const DELETED_NAME = 'משתמש שנמחק';
/** A sign-in this recent is required to delete an account (checked server-side). */
const REAUTH_WINDOW_SECONDS = 5 * 60;
/** How long ID/selfie images are kept after an admin decision (needs legal sign-off). */
const VERIFICATION_RETENTION_DAYS = 30;
const PAGE = 300;
/** A run that started this recently is treated as still running (function timeout is 9 min). */
const DELETION_LEASE_MS = 10 * 60 * 1000;
/** ID tokens live for up to an hour; the post-deletion sweep waits longer than that. */
const SWEEP_DELAY_MS = 75 * 60 * 1000;
/** F-4 reconciliation: profiles checked against Firebase Auth per maintenance run. */
const RECONCILE_PAGE = 300;
/** F-4: a profile whose sign-in is missing is cleaned up only if still missing this much later. */
const ORPHAN_CONFIRM_MS = 60 * 60 * 1000;
/** Job states that mean someone is already handling the account. */
const ACTIVE_JOB_STATES = ['in_progress', 'failed', 'orphan_suspected', 'orphan_reported', 'needs_attention', 'blocked_last_admin'];

function db() { return fb.db(); }
const { FieldValue, FieldPath } = fb;

/** Deletes every doc matched by [query] (and its subcollections), in pages. */
async function deleteQuery(query) {
  let deleted = 0;
  for (;;) {
    const snap = await query.limit(PAGE).get();
    if (snap.empty) return deleted;
    for (const doc of snap.docs) await db().recursiveDelete(doc.ref);
    deleted += snap.size;
    if (snap.size < PAGE) return deleted;
  }
}

/** Applies [update] to every doc matched by [query] (no pagination cursor needed: callers' updates are idempotent). */
async function updateQuery(query, update) {
  const snap = await query.get();
  let batch = db().batch();
  let n = 0;
  for (const doc of snap.docs) {
    batch.update(doc.ref, typeof update === 'function' ? update(doc) : update);
    if (++n % 400 === 0) { await batch.commit(); batch = db().batch(); }
  }
  if (n % 400 !== 0) await batch.commit();
  return n;
}

function bucket() {
  return fb.storage().bucket();
}

/** Storage object path from a Firebase Storage download URL of our bucket, or null. */
function storagePathFromUrl(url) {
  if (typeof url !== 'string') return null;
  try {
    const u = new URL(url);
    const prefix = `/v0/b/${bucket().name}/o/`;
    if (u.hostname !== 'firebasestorage.googleapis.com' || !u.pathname.startsWith(prefix)) return null;
    return decodeURIComponent(u.pathname.slice(prefix.length));
  } catch (_) {
    return null;
  }
}

async function deleteFile(path) {
  if (!path) return;
  await bucket().file(path).delete({ ignoreNotFound: true });
}

async function deleteFolder(prefix) {
  // Trailing slash: 'lost_found/abc/' never matches another user 'abcd'.
  await bucket().deleteFiles({ prefix: prefix.endsWith('/') ? prefix : `${prefix}/`, force: true });
}

/**
 * Profile-level only: an admin profile that is not demo data, not being
 * deleted and not restricted. NOT enough to count as an available admin —
 * decisions use admins.assertNotLastAdmin, which also requires an existing,
 * enabled Firebase sign-in (F-5.1).
 */
function isRealAdmin(doc) {
  return admins.adminProfileEligible(doc.data() || {});
}

/**
 * Profile-level only (see isRealAdmin): true if no other eligible admin
 * profile exists. Counting "the others" keeps the answer right on a retry
 * after [uid]'s own deletion was claimed. Kept for scripts/tests; the
 * last-admin decisions in deleteAccount and setUserRole use
 * admins.assertNotLastAdmin.
 */
function isLastRealAdmin(adminDocs, uid) {
  return !adminDocs.some((d) => d.id !== uid && isRealAdmin(d));
}

/**
 * Claims the deletion: refuses the last real admin and marks the profile as
 * pending deletion in one transaction (so two admins deleting themselves at
 * the same moment can't both pass the last-admin check).
 */
async function claimDeletion(uid, now) {
  const userRef = db().collection('users').doc(uid);
  const jobRef = db().collection('account_deletions').doc(uid);
  await db().runTransaction(async (tx) => {
    const userSnap = await tx.get(userRef);
    if (userSnap.exists && userSnap.data().role === 'admin' && userSnap.data().isMock !== true) {
      // F-5.1: another AVAILABLE admin (eligible profile + existing, enabled
      // sign-in) must remain. Throws 'last_admin', or 'admin_check_unavailable'
      // when Auth can't be asked (nothing is written; the caller retries).
      await admins.assertNotLastAdmin(tx, uid, now);
    }
    const jobSnap = await tx.get(jobRef);
    const job = jobSnap.exists ? jobSnap.data() : null;
    // A second request while one is still running (double tap, two devices)
    // is refused instead of racing it. A run that died without recording its
    // outcome stops counting as running once the lease passes.
    const last = job && job.lastAttemptAt && job.lastAttemptAt.toMillis ? job.lastAttemptAt.toMillis() : 0;
    if (job && job.status === 'in_progress' && now - last < DELETION_LEASE_MS) {
      const err = new Error('deletion already in progress');
      err.code = 'in_progress';
      throw err;
    }
    if (userSnap.exists) tx.update(userRef, { accountDeletion: 'pending' });
    tx.set(jobRef, {
      status: 'in_progress',
      startedAt: (job && job.startedAt) || fb.Timestamp.fromMillis(now),
      lastAttemptAt: fb.Timestamp.fromMillis(now),
      attempts: FieldValue.increment(1),
      expireAt: fb.Timestamp.fromMillis(now + 90 * 86_400_000),
    }, { merge: true });
  });
}

/** Removes match entries that point at [postId] from the posts it was matched with. */
async function removeMatchesTo(postId, counterpartIds) {
  for (const otherId of counterpartIds) {
    const ref = db().collection('lost_found_posts').doc(otherId);
    await db().runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) return;
      const matches = (snap.data().matches || []).filter((m) => m.postId !== postId);
      tx.update(ref, { matches });
    });
  }
}

/**
 * The deletion steps, in order. Each is idempotent: re-running after a
 * partial failure redoes nothing harmful and finishes what's left.
 */
async function deleteAccountData(uid) {
  const d = db();
  const steps = {};

  // ── Lost & Found: posts, their images, and the matches that point at them ──
  const lfSnap = await d.collection('lost_found_posts').where('reporterUid', '==', uid).get();
  for (const doc of lfSnap.docs) {
    const counterparts = (doc.data().matches || []).map((m) => m.postId).filter(Boolean);
    await removeMatchesTo(doc.id, counterparts);
    await deleteFile(storagePathFromUrl(doc.data().imageUrl));
    await d.recursiveDelete(doc.ref);
  }
  await deleteFolder(`lost_found/${uid}`);
  steps.lostFound = lfSnap.size;

  // ── Feed: posts (+ legacy flat-path images and comments), comments, likes ──
  const postsSnap = await d.collection('posts').where('authorUid', '==', uid).get();
  for (const doc of postsSnap.docs) {
    for (const url of doc.data().imageUrls || []) await deleteFile(storagePathFromUrl(url));
    await d.recursiveDelete(doc.ref);
  }
  await deleteFolder(`post_images/${uid}`);
  steps.posts = postsSnap.size;
  steps.comments = await deleteQuery(d.collectionGroup('comments').where('authorUid', '==', uid));
  steps.likesRemoved = await updateQuery(
    d.collection('posts').where('likes', 'array-contains', uid), { likes: FieldValue.arrayRemove(uid) });

  // ── Requests, offers, service listings ──
  steps.walkRequests = await deleteQuery(d.collection('walk_requests').where('ownerUid', '==', uid));
  steps.sittingRequests = await deleteQuery(d.collection('sitting_requests').where('ownerUid', '==', uid));
  steps.offers = await deleteQuery(d.collectionGroup('applications').where('providerUid', '==', uid));
  steps.walkServices = await deleteQuery(d.collection('walk_services').where('providerUid', '==', uid));
  steps.sittingServices = await deleteQuery(d.collection('sitting_services').where('providerUid', '==', uid));

  // ── Verification (PRIV-2): requests and ID/selfie images ──
  steps.verificationRequests = await deleteQuery(d.collection('verification_requests').where('userId', '==', uid));
  await deleteFile(`id_photos/${uid}`);
  await deleteFile(`selfie_photos/${uid}`);

  // ── Notifications and usage counters ──
  steps.notifications = await deleteQuery(d.collection('notifications').where('userId', '==', uid));
  steps.usageCounters = await deleteQuery(d.collection('usage_limits')
    .where(FieldPath.documentId(), '>=', `${uid}__`)
    .where(FieldPath.documentId(), '<', `${uid}__`));
  // F-4: idempotency claims (Lost & Found auto-match, reports) and the F-3
  // cached AI answers (compare / triage) requested by this user.
  steps.usageClaims = await deleteQuery(d.collection('usage_limits').where('uid', '==', uid));
  steps.aiCache = await deleteQuery(d.collection('system_events').where('ownerUid', '==', uid));

  // ── Shared records: anonymize the deleted user's identity ──
  const ownerBookings = await d.collection('booking_requests').where('ownerUid', '==', uid).get();
  const providerBookings = await d.collection('booking_requests').where('providerUid', '==', uid).get();
  steps.bookingsAsOwner = await updateQuery(d.collection('booking_requests').where('ownerUid', '==', uid), {
    ownerName: DELETED_NAME, ownerPhotoUrl: FieldValue.delete(), contactPhone: FieldValue.delete(),
    location: FieldValue.delete(), petImageUrl: FieldValue.delete(), ownerDeleted: true,
  });
  steps.bookingsAsProvider = await updateQuery(d.collection('booking_requests').where('providerUid', '==', uid), {
    providerName: DELETED_NAME, providerPhotoUrl: FieldValue.delete(), providerDeleted: true,
  });
  // Booking notifications sent to the other party quote the user's name in
  // their text ("X sent you a booking request"); they're short-lived alerts,
  // so they're removed rather than rewritten.
  steps.otherPartyNotifications = 0;
  for (const b of [...ownerBookings.docs, ...providerBookings.docs]) {
    steps.otherPartyNotifications += await deleteQuery(d.collection('notifications').where('data.bookingId', '==', b.id));
  }
  steps.reviewsWritten = await updateQuery(d.collection('reviews').where('reviewerUid', '==', uid), {
    reviewerName: DELETED_NAME, reviewerPhotoUrl: FieldValue.delete(),
  });
  steps.reviewsAbout = await deleteQuery(d.collection('reviews').where('providerId', '==', uid));

  const convos = await d.collection('conversations').where('participants', 'array-contains', uid).get();
  for (const doc of convos.docs) {
    await doc.ref.update({
      [`participantNames.${uid}`]: DELETED_NAME,
      [`participantPhotoUrls.${uid}`]: FieldValue.delete(),
      deletedParticipants: FieldValue.arrayUnion(uid),
    });
    await updateQuery(doc.ref.collection('messages').where('senderId', '==', uid),
      { senderName: DELETED_NAME, senderPhotoUrl: FieldValue.delete() });
    // Message alerts to the other participant carry the user's name and text.
    steps.otherPartyNotifications += await deleteQuery(
      d.collection('notifications').where('data.conversationId', '==', doc.id));
  }
  steps.conversations = convos.size;

  steps.reportsFiled = await updateQuery(d.collection('reports').where('reporterId', '==', uid), {
    reporterId: 'deleted-user', reporterName: FieldValue.delete(),
  });
  steps.auditAsActor = await updateQuery(d.collection('admin_audit').where('actorUid', '==', uid), { actorName: null });
  steps.auditAsTarget = await updateQuery(d.collection('admin_audit').where('targetUid', '==', uid), { targetName: null });

  // ── Trust & safety (Phase D): other users' block entries about this user,
  //    and the user's own support requests. Their own block list goes with
  //    the profile below (users/{uid}/blocked).
  steps.blockedByOthers = await deleteQuery(d.collectionGroup('blocked').where('blockedUid', '==', uid));
  steps.supportRequests = await deleteQuery(d.collection('support_requests').where('uid', '==', uid));

  // ── Profile files, then the profile itself (with pets + private account) ──
  await deleteFile(`profile_images/${uid}`);
  await deleteFolder(`pets/${uid}`);
  await d.recursiveDelete(d.collection('users').doc(uid));
  steps.profile = 1;
  return steps;
}

/**
 * Full account deletion for [uid]. Throws an Error with `.code`
 * 'last_admin' if refused. Safe to call again after a failure.
 */
async function deleteAccountForUser(uid, now = Date.now()) {
  const jobRef = db().collection('account_deletions').doc(uid);
  await claimDeletion(uid, now);
  try {
    const steps = await deleteAccountData(uid);
    try {
      await fb.auth().deleteUser(uid);
    } catch (err) {
      if (err.code !== 'auth/user-not-found') throw err;
    }
    await jobRef.set({
      status: 'completed', completedAt: fb.Timestamp.fromMillis(now), steps, swept: false,
    }, { merge: true });
    return steps;
  } catch (err) {
    await jobRef.set({
      status: 'failed', failedAt: FieldValue.serverTimestamp(), error: protections.sanitize(err, 160),
    }, { merge: true }).catch(() => {});
    // The account still exists (Auth is deleted last), so it counts as an
    // admin again until the user retries. update(), not set(): never recreate
    // a profile the failed run already removed.
    await db().collection('users').doc(uid).update({ accountDeletion: 'failed' }).catch(() => {});
    throw err;
  }
}

/** Seconds since the caller last actually signed in (re-authenticated). */
function secondsSinceSignIn(token, nowSeconds = Math.floor(Date.now() / 1000)) {
  const authTime = Number(token && token.auth_time);
  return Number.isFinite(authTime) ? nowSeconds - authTime : Infinity;
}

/**
 * PRIV-2 retention: deletes ID/selfie images of requests decided more than
 * VERIFICATION_RETENTION_DAYS ago. The same Storage path is reused when a
 * user resubmits, so images are deleted only when the decided request is the
 * user's latest one — never a newer pending submission.
 */
async function purgeVerificationDocuments(now = Date.now()) {
  const cutoff = fb.Timestamp.fromMillis(now - VERIFICATION_RETENTION_DAYS * 86_400_000);
  let purged = 0;
  let failed = 0;
  let cursor = null;
  // Walk every decided request older than the cutoff, page by page. Already
  // purged ones are skipped in code: a plain limit() would keep returning the
  // same first page once it was all purged, and newer requests would never
  // be reached.
  for (;;) {
    let q = db().collection('verification_requests').where('resolvedAt', '<', cutoff)
      .orderBy('resolvedAt').limit(PAGE);
    if (cursor) q = q.startAfter(cursor);
    const snap = await q.get();
    if (snap.empty) break;
    for (const doc of snap.docs) {
      const r = doc.data();
      if (r.documentsPurgedAt || !['approved', 'rejected'].includes(r.status) || !r.userId) continue;
      try {
        const mine = await db().collection('verification_requests').where('userId', '==', r.userId).get();
        const ms = (x) => (x.data().requestedAt && x.data().requestedAt.toMillis ? x.data().requestedAt.toMillis() : 0);
        const latest = mine.docs.reduce((a, b) => (ms(b) > ms(a) ? b : a), doc);
        if (latest.id === doc.id) {
          await deleteFile(r.idPhotoPath || `id_photos/${r.userId}`);
          await deleteFile(r.selfiePath || `selfie_photos/${r.userId}`);
        }
        // Marked purged only after the files are gone, so a failure is simply
        // retried on the next daily run.
        await doc.ref.update({
          documentsPurgedAt: FieldValue.serverTimestamp(),
          idPhotoUrl: FieldValue.delete(), selfieUrl: FieldValue.delete(),
          idPhotoPath: FieldValue.delete(), selfiePath: FieldValue.delete(), documents: [],
        });
        purged++;
      } catch (err) {
        failed++;
        console.error('[purgeVerificationDocuments] request failed, will retry:', protections.sanitize(err, 120));
      }
    }
    if (snap.size < PAGE) break;
    cursor = snap.docs[snap.docs.length - 1];
  }
  return { purged, failed };
}

/**
 * Re-runs the deletion steps once for each account whose deletion completed
 * more than SWEEP_DELAY_MS ago, removing anything a still-valid ID token
 * wrote after the first pass. Idempotent; failures are retried next day.
 */
async function sweepDeletedAccounts(now = Date.now()) {
  const snap = await db().collection('account_deletions')
    .where('status', '==', 'completed').where('swept', '==', false).limit(100).get();
  let swept = 0;
  let failed = 0;
  for (const doc of snap.docs) {
    const completedAt = doc.data().completedAt;
    if (!completedAt || !completedAt.toMillis || now - completedAt.toMillis() < SWEEP_DELAY_MS) continue;
    try {
      const steps = await deleteAccountData(doc.id);
      await doc.ref.update({ swept: true, sweptAt: FieldValue.serverTimestamp(), sweepSteps: steps });
      swept++;
    } catch (err) {
      failed++;
      console.error('[sweepDeletedAccounts] sweep failed, will retry:', protections.sanitize(err, 120));
    }
  }
  return { swept, failed };
}

/** Automatic retries of a failed deletion before it is flagged for an admin. */
const MAX_AUTOMATIC_ATTEMPTS = 12;

/**
 * Account-deletion upkeep (runs hourly, independent of the verification
 * photo retention job). Deletion depends on it:
 *  • finishes deletions that failed or whose run died (lease expired) —
 *    the user already confirmed with their password, so their request is
 *    completed without asking again; a last-admin refusal stops retrying;
 *  • the post-deletion sweep (see sweepDeletedAccounts).
 */
async function accountDeletionMaintenance(now = Date.now()) {
  const jobs = db().collection('account_deletions');
  const result = { retried: 0, completed: 0, blocked: 0, needsAttention: 0, swept: 0, sweepFailed: 0 };
  const failed = await jobs.where('status', '==', 'failed').limit(50).get();
  const running = await jobs.where('status', '==', 'in_progress').limit(50).get();
  const stale = running.docs.filter((d) => {
    const t = d.data().lastAttemptAt;
    return !t || !t.toMillis || now - t.toMillis() >= DELETION_LEASE_MS;
  });
  for (const doc of [...failed.docs, ...stale]) {
    if ((doc.data().attempts || 0) >= MAX_AUTOMATIC_ATTEMPTS) {
      await doc.ref.update({ status: 'needs_attention' });
      result.needsAttention++;
      continue;
    }
    result.retried++;
    try {
      // F-4: a deletion that started because the sign-in was already gone is
      // retried on that path (re-confirms with Auth; no last-admin refusal,
      // the sign-in no longer exists). User-requested ones keep their path.
      const src = doc.data().source;
      if (src === 'auth_deleted' || src === 'reconciliation') {
        const outcome = await cleanUpAfterAuthDeletion(doc.id, now, { source: src });
        if (outcome === 'completed') result.completed++;
      } else {
        await deleteAccountForUser(doc.id, now);
        result.completed++;
      }
    } catch (err) {
      if (err.code === 'last_admin') {
        // Nothing was deleted; needs another admin first. Stop retrying.
        await doc.ref.update({ status: 'blocked_last_admin' });
        result.blocked++;
      } else {
        console.error('[accountDeletionMaintenance] retry failed:', protections.sanitize(err, 120));
      }
    }
  }
  const sweep = await sweepDeletedAccounts(now);
  result.swept = sweep.swept;
  result.sweepFailed = sweep.failed;
  result.reconcile = await reconcileOrphanedProfiles(now).catch((err) => {
    console.error('[accountDeletionMaintenance] reconciliation stopped:', protections.sanitize(err, 120));
    return { error: true };
  });
  // F-5.2: admins disabled or deleted outside the app (console, bulk
  // deletion) lose their remaining sessions within the hour, are audited, and
  // the no-admin alert is raised if none is available. Independent of the
  // orphan reconciliation and its report-only mode.
  result.adminSessions = await admins.sweepAdminSessions(now).catch((err) => {
    console.error('[accountDeletionMaintenance] admin session sweep failed:', protections.sanitize(err, 120));
    return { error: true };
  });
  return result;
}

/**
 * F-4: true only when Firebase Auth positively reports that [uid] has no
 * account (auth/user-not-found). Any other failure (network, quota, 5xx)
 * throws, so a transient Auth problem can never lead to deleting the data of
 * an account that still exists.
 */
async function confirmAuthUserGone(uid) {
  try {
    await fb.auth().getUser(uid);
    return false;
  } catch (err) {
    if (err && err.code === 'auth/user-not-found') return true;
    throw err;
  }
}

/**
 * The Firebase Auth account is already gone — deleted by an older app build
 * (which deleted the sign-in directly from the client), from the console, by
 * a bulk Admin SDK deletion (which fires no event), or found missing by the
 * reconciliation scan. Finishes the data deletion so nothing is left
 * half-deleted. One workflow for every such entry point (1st-gen trigger,
 * 2nd-gen trigger, maintenance retry, reconciliation):
 *  - claimed in a transaction (concurrent or repeated deliveries skip);
 *  - skipped when deleteAccount itself is running or has finished;
 *  - the account's absence is re-confirmed with Auth before anything is
 *    deleted; if the account exists, nothing is deleted ('user_exists');
 *  - a failure records 'failed' and accountDeletionMaintenance retries it.
 * Returns 'completed' | 'skipped' | 'user_exists'.
 */
async function cleanUpAfterAuthDeletion(uid, now = Date.now(), { source = 'auth_deleted' } = {}) {
  const jobRef = db().collection('account_deletions').doc(uid);
  // F-3: claimed in a transaction, so two deliveries of the same Auth event
  // (at least once) can't both run the deletion at the same time.
  const claimed = await db().runTransaction(async (tx) => {
    const snap = await tx.get(jobRef);
    const job = snap.exists ? snap.data() : null;
    if (job) {
      const last = job.lastAttemptAt && job.lastAttemptAt.toMillis ? job.lastAttemptAt.toMillis() : 0;
      if (job.status === 'completed') return false;
      if (job.status === 'in_progress' && now - last < DELETION_LEASE_MS) return false;
    }
    tx.set(jobRef, {
      status: 'in_progress',
      source: (job && job.source) || source,
      startedAt: (job && job.startedAt) || fb.Timestamp.fromMillis(now),
      lastAttemptAt: fb.Timestamp.fromMillis(now),
      attempts: FieldValue.increment(1),
      expireAt: fb.Timestamp.fromMillis(now + 90 * 86_400_000),
    }, { merge: true });
    return true;
  });
  if (!claimed) return 'skipped';
  try {
    if (!(await confirmAuthUserGone(uid))) {
      await jobRef.set({ status: 'cancelled_user_exists', cancelledAt: fb.Timestamp.fromMillis(now) }, { merge: true });
      return 'user_exists';
    }
    // Phase D: an admin's sign-in removed outside the app is audited (and
    // alerts when no real admin is left). Done here, before the profile is
    // deleted, so every path (trigger, retry, reconciliation) reports it;
    // reportAdminAuthDeletion is idempotent and never throws.
    const profile = (await db().collection('users').doc(uid).get()).data();
    if (profile && profile.role === 'admin' && profile.isMock !== true) await reportAdminAuthDeletion(uid, now);
    const steps = await deleteAccountData(uid);
    await jobRef.set({
      status: 'completed', completedAt: fb.Timestamp.fromMillis(now), steps, swept: false,
    }, { merge: true });
    return 'completed';
  } catch (err) {
    // accountDeletionMaintenance retries it (and re-confirms with Auth first).
    await jobRef.set({
      status: 'failed', failedAt: FieldValue.serverTimestamp(), error: protections.sanitize(err, 160),
    }, { merge: true }).catch(() => {});
    throw err;
  }
}

/**
 * Handler for "a Firebase Auth account was deleted", shared by the 1st-gen
 * trigger (index.js onAuthUserDeleted) and the prepared 2nd-gen trigger
 * (gen2/auth-user-deleted.js). Phase D: an admin may remove their own sign-in
 * outside the app; that can't be prevented, only detected: it's audited, and
 * an alert is raised if no real admin remains.
 */
async function handleAuthUserDeleted(uid, now = Date.now()) {
  if (typeof uid !== 'string' || !uid) return 'skipped';
  const outcome = await cleanUpAfterAuthDeletion(uid, now, { source: 'auth_deleted' });
  console.log(`[onAuthUserDeleted] ${outcome}`);
  return outcome;
}

/**
 * Number of AVAILABLE admins (F-5.1: eligible profile + existing, enabled
 * sign-in). Throws 'admin_check_unavailable' if Auth can't be asked.
 */
async function countRealAdmins() {
  return admins.countAvailableAdmins();
}

/**
 * Phase D: a real admin's sign-in was deleted outside the app (the app's own
 * deletion refuses the last admin). Audits it and, when no real admin is
 * left, raises system/alerts/no_admin so the owner can restore access
 * (functions/scripts/restore-admin.js). Never throws.
 */
async function reportAdminAuthDeletion(uid, now = Date.now()) {
  try {
    const adminDocs = (await db().collection('users').where('role', '==', 'admin').get()).docs;
    // F-5.1: remaining = available admins (sign-in exists and is enabled).
    // If Auth can't be asked, fall back to eligible profiles and record that;
    // the report itself must never fail because of it.
    let remaining; let authVerified = true;
    try {
      remaining = (await admins.availableAdmins(adminDocs, { excludeUid: uid, now })).length;
    } catch (_) {
      authVerified = false;
      remaining = adminDocs.filter((doc) => doc.id !== uid && isRealAdmin(doc)).length;
    }
    // F-5.2: the deleted admin's still-valid ID token loses admin powers
    // in the rules at once (admin_revocations). Best effort: the report
    // continues if it fails, and the hourly sweep writes it again.
    await admins.revokeAdminSessions(uid, { reason: 'sign_in_deleted', state: 'missing', now })
      .catch((e) => console.error('[accounts] admin session revocation failed:', protections.sanitize(e, 120)));
    // F-3: one audit entry per deleted admin sign-in, however often the
    // event is delivered (uids are never reused).
    await db().collection('admin_audit').doc(`admin_signin_deleted_${uid}`).create({
      action: 'admin_signin_deleted', targetUid: uid, remainingRealAdmins: remaining, remainingVerifiedWithAuth: authVerified,
      createdAt: fb.Timestamp.fromMillis(now),
    }).catch((e) => { if (e.code !== 6 && e.code !== 'already-exists') throw e; });
    if (remaining === 0) {
      await db().collection('system').doc('alerts').set({
        noAdmin: { since: fb.Timestamp.fromMillis(now), lastAdminUid: uid },
      }, { merge: true });
      console.error(JSON.stringify({ event: 'no_real_admin', severity: 'CRITICAL' }));
    }
    return remaining;
  } catch (err) {
    console.error('[accounts] admin deletion report failed:', protections.sanitize(err, 160));
    return null;
  }
}

/**
 * PRIV-2: replaces a verification image with an identical copy that has no
 * Firebase download token, so no bearer URL for it exists. Same bytes and
 * content type; the tokensRevokedAt marker makes repeat calls no-ops.
 * Returns 'revoked' | 'none' (no token, or already done). Throws
 * code 'changed_during_rewrite' if the file was replaced meanwhile; the
 * ifGenerationMatch precondition makes that atomic on Cloud Storage (the
 * local emulator ignores preconditions, hence the explicit check too).
 */
async function rewriteWithoutDownloadTokens(file) {
  const [meta] = await file.getMetadata();
  const custom = meta.metadata || {};
  // Decided by the token itself, not by the marker: a signed-in Firebase read
  // can mint a new token on a file that was cleaned before.
  if (!custom.firebaseStorageDownloadTokens) return 'none';
  const [bytes] = await file.download();
  const [current] = await file.getMetadata();
  if (String(current.generation) !== String(meta.generation)) {
    const changed = new Error('file changed during rewrite');
    changed.code = 'changed_during_rewrite';
    throw changed;
  }
  await file.save(bytes, {
    resumable: false,
    preconditionOpts: { ifGenerationMatch: meta.generation },
    metadata: {
      contentType: meta.contentType || 'image/jpeg',
      metadata: { tokensRevokedAt: new Date().toISOString() },
    },
  });
  return 'revoked';
}

/**
 * The Storage path of a verification request's ID ('id') or selfie
 * ('selfie') image, or null. Whatever the request records (path, legacy URL,
 * documents[]), the result is only ever id_photos/{owner} or
 * selfie_photos/{owner} for the request's own user, so a request can't be
 * used to read any other file.
 */
function verificationImagePath(request, kind) {
  if (!request || typeof request.userId !== 'string' || !request.userId || request.documentsPurgedAt) return null;
  const folder = kind === 'id' ? 'id_photos' : kind === 'selfie' ? 'selfie_photos' : null;
  if (!folder) return null;
  const expected = `${folder}/${request.userId}`;
  const docs = Array.isArray(request.documents) ? request.documents : [];
  const candidates = kind === 'id'
    ? [request.idPhotoPath, request.idPhotoUrl, docs[0]]
    : [request.selfiePath, request.selfieUrl, docs[1]];
  for (const c of candidates) {
    if (typeof c !== 'string' || !c) continue;
    const p = c.startsWith('http') ? storagePathFromUrl(c) : c;
    if (p === expected) return expected;
  }
  // Requests store paths in a fixed layout; fall back to it when the
  // request predates typed fields.
  return expected;
}

/** Verification image paths: id_photos/{uid} and selfie_photos/{uid}. */
function isVerificationImagePath(name) {
  return typeof name === 'string' && /^(id_photos|selfie_photos)\/[^/]+$/.test(name);
}

/**
 * F-4 reconciliation: finds profiles whose Firebase Auth account no longer
 * exists although no deletion event or job ever recorded it (bulk Admin SDK
 * deletions fire no event; an event can also be missed). Two phases per run:
 *
 *  1. Confirm: suspects detected at least ORPHAN_CONFIRM_MS ago are cleaned
 *     up through cleanUpAfterAuthDeletion (which asks Auth once more). A real
 *     admin is never removed automatically: the job becomes 'needs_attention'
 *     and the no-admin alert path runs, for the owner to decide.
 *  2. Scan: the next RECONCILE_PAGE profiles (cursor in
 *     system/account_reconciliation) are checked with auth.getUsers (100 per
 *     call). Profiles Auth reports as not found are only *suspected*
 *     (account_deletions/{uid}.status = 'orphan_suspected'). If any Auth call
 *     fails, the run stops without advancing the cursor and suspects nobody.
 *
 * Seeded demo profiles (isMock) and accounts already being deleted are not
 * candidates.
 *
 * REPORT-ONLY unless system/privacy.orphanCleanupEnabled is true: confirmed
 * orphans become 'orphan_reported' (counted and logged, nothing deleted), so
 * the owner can review the first full pass before any data is removed. When
 * enabled, reported orphans are cleaned up on the next run.
 */
async function reconcileOrphanedProfiles(now = Date.now(), { page = RECONCILE_PAGE } = {}) {
  const d = db();
  const stateRef = d.collection('system').doc('account_reconciliation');
  const out = { scanned: 0, suspected: 0, confirmed: 0, userExists: 0, adminHeld: 0, passComplete: false };

  const privacy = (await d.collection('system').doc('privacy').get()).data() || {};
  const cleanupEnabled = privacy.orphanCleanupEnabled === true;
  out.mode = cleanupEnabled ? 'cleanup' : 'report';
  out.reported = 0;

  // ── Confirm earlier suspects (a run's own new suspects wait for a later run) ──
  const states = cleanupEnabled ? ['orphan_suspected', 'orphan_reported'] : ['orphan_suspected'];
  const suspects = await d.collection('account_deletions').where('status', 'in', states).limit(50).get();
  for (const doc of suspects.docs) {
    const at = doc.data().detectedAt;
    if (!at || !at.toMillis || now - at.toMillis() < ORPHAN_CONFIRM_MS) continue;
    if (!cleanupEnabled) {
      if (await confirmAuthUserGone(doc.id)) {
        await doc.ref.update({ status: 'orphan_reported', reportedAt: fb.Timestamp.fromMillis(now) });
        out.reported++;
      } else {
        await doc.ref.update({ status: 'cancelled_user_exists', cancelledAt: fb.Timestamp.fromMillis(now) });
        out.userExists++;
      }
      continue;
    }
    const profile = (await d.collection('users').doc(doc.id).get()).data();
    if (profile && profile.role === 'admin' && profile.isMock !== true) {
      if (await confirmAuthUserGone(doc.id)) {
        await doc.ref.update({ status: 'needs_attention', reason: 'admin_without_signin', heldAt: fb.Timestamp.fromMillis(now) });
        await reportAdminAuthDeletion(doc.id, now);
        out.adminHeld++;
      } else {
        await doc.ref.update({ status: 'cancelled_user_exists', cancelledAt: fb.Timestamp.fromMillis(now) });
        out.userExists++;
      }
      continue;
    }
    const outcome = await cleanUpAfterAuthDeletion(doc.id, now, { source: 'reconciliation' });
    if (outcome === 'completed') out.confirmed++;
    if (outcome === 'user_exists') out.userExists++;
  }

  // ── Scan the next page of profiles ──
  const state = (await stateRef.get()).data() || {};
  let q = d.collection('users').orderBy(FieldPath.documentId()).select('role', 'isMock', 'accountDeletion').limit(page);
  if (state.cursor) q = q.startAfter(state.cursor);
  const snap = await q.get();
  out.scanned = snap.size;
  const candidates = snap.docs.filter((doc) => {
    const p = doc.data() || {};
    return p.isMock !== true && p.accountDeletion !== 'pending';
  }).map((doc) => doc.id);

  const missing = [];
  for (let i = 0; i < candidates.length; i += 100) {
    const chunk = candidates.slice(i, i + 100);
    // Throws on any Auth failure: nothing is suspected and the cursor stays.
    const res = await fb.auth().getUsers(chunk.map((uid) => ({ uid })));
    for (const id of res.notFound || []) if (id && id.uid) missing.push(id.uid);
  }
  for (const uid of missing) {
    const jobRef = d.collection('account_deletions').doc(uid);
    const created = await d.runTransaction(async (tx) => {
      const job = await tx.get(jobRef);
      if (job.exists && ACTIVE_JOB_STATES.includes(job.data().status)) return false;
      tx.set(jobRef, {
        status: 'orphan_suspected', source: 'reconciliation', detectedAt: fb.Timestamp.fromMillis(now),
        attempts: 0, expireAt: fb.Timestamp.fromMillis(now + 90 * 86_400_000),
      }, { merge: true });
      return true;
    });
    if (created) out.suspected++;
  }

  if (snap.size < page) {
    out.passComplete = true;
    await stateRef.set({ cursor: FieldValue.delete(), lastFullPassAt: fb.Timestamp.fromMillis(now), passes: FieldValue.increment(1) }, { merge: true });
  } else {
    await stateRef.set({ cursor: snap.docs[snap.docs.length - 1].id, updatedAt: fb.Timestamp.fromMillis(now) }, { merge: true });
  }
  return out;
}

module.exports = {
  deleteAccountForUser,
  handleAuthUserDeleted,
  confirmAuthUserGone,
  reconcileOrphanedProfiles,
  RECONCILE_PAGE,
  ORPHAN_CONFIRM_MS,
  accountDeletionMaintenance,
  cleanUpAfterAuthDeletion,
  reportAdminAuthDeletion,
  countRealAdmins,
  rewriteWithoutDownloadTokens,
  isVerificationImagePath,
  verificationImagePath,
  purgeVerificationDocuments,
  sweepDeletedAccounts,
  MAX_AUTOMATIC_ATTEMPTS,
  secondsSinceSignIn,
  isLastRealAdmin,
  storagePathFromUrl,
  REAUTH_WINDOW_SECONDS,
  VERIFICATION_RETENTION_DAYS,
  SWEEP_DELAY_MS,
  DELETED_NAME,
};
