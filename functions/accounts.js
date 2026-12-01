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
//  purgeVerificationDocuments() deletes ID/selfie images once a verification
//  request has been decided for VERIFICATION_RETENTION_DAYS, keeping only the
//  decision itself.
// ─────────────────────────────────────────────────────────────────────────────

const admin = require('firebase-admin');
const protections = require('./protections');

const DELETED_NAME = 'משתמש שנמחק';
/** A sign-in this recent is required to delete an account (checked server-side). */
const REAUTH_WINDOW_SECONDS = 5 * 60;
/** How long ID/selfie images are kept after an admin decision (needs legal sign-off). */
const VERIFICATION_RETENTION_DAYS = 30;
const PAGE = 300;

function db() { return admin.firestore(); }
const { FieldValue, FieldPath } = admin.firestore;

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
  return admin.storage().bucket();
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

/** True if [uid] is the only remaining real (non-mock, not being deleted) admin. */
function isLastRealAdmin(adminDocs, uid) {
  const real = adminDocs.filter((d) => d.data().isMock !== true && d.data().accountDeletion !== 'pending');
  return real.length <= 1 && real.some((d) => d.id === uid);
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
      const admins = await tx.get(db().collection('users').where('role', '==', 'admin'));
      if (isLastRealAdmin(admins.docs, uid)) {
        const err = new Error('last admin');
        err.code = 'last_admin';
        throw err;
      }
    }
    const jobSnap = await tx.get(jobRef);
    if (userSnap.exists) tx.update(userRef, { accountDeletion: 'pending' });
    tx.set(jobRef, {
      status: 'in_progress',
      startedAt: jobSnap.exists ? jobSnap.data().startedAt : FieldValue.serverTimestamp(),
      lastAttemptAt: FieldValue.serverTimestamp(),
      attempts: FieldValue.increment(1),
      expireAt: admin.firestore.Timestamp.fromMillis(now + 90 * 86_400_000),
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

  // ── Shared records: anonymize the deleted user's identity ──
  steps.bookingsAsOwner = await updateQuery(d.collection('booking_requests').where('ownerUid', '==', uid), {
    ownerName: DELETED_NAME, ownerPhotoUrl: FieldValue.delete(), contactPhone: FieldValue.delete(),
    location: FieldValue.delete(), ownerDeleted: true,
  });
  steps.bookingsAsProvider = await updateQuery(d.collection('booking_requests').where('providerUid', '==', uid), {
    providerName: DELETED_NAME, providerPhotoUrl: FieldValue.delete(), providerDeleted: true,
  });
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
    await updateQuery(doc.ref.collection('messages').where('senderId', '==', uid), { senderName: DELETED_NAME });
  }
  steps.conversations = convos.size;

  steps.reportsFiled = await updateQuery(d.collection('reports').where('reporterId', '==', uid), {
    reporterId: 'deleted-user', reporterName: FieldValue.delete(),
  });
  steps.auditAsActor = await updateQuery(d.collection('admin_audit').where('actorUid', '==', uid), { actorName: null });
  steps.auditAsTarget = await updateQuery(d.collection('admin_audit').where('targetUid', '==', uid), { targetName: null });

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
      await admin.auth().deleteUser(uid);
    } catch (err) {
      if (err.code !== 'auth/user-not-found') throw err;
    }
    await jobRef.set({ status: 'completed', completedAt: FieldValue.serverTimestamp(), steps }, { merge: true });
    return steps;
  } catch (err) {
    await jobRef.set({
      status: 'failed', failedAt: FieldValue.serverTimestamp(), error: protections.sanitize(err, 160),
    }, { merge: true }).catch(() => {});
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
  const cutoff = admin.firestore.Timestamp.fromMillis(now - VERIFICATION_RETENTION_DAYS * 86_400_000);
  const snap = await db().collection('verification_requests').where('resolvedAt', '<', cutoff).limit(500).get();
  let purged = 0;
  for (const doc of snap.docs) {
    const r = doc.data();
    if (r.documentsPurgedAt || !['approved', 'rejected'].includes(r.status)) continue;
    const mine = await db().collection('verification_requests').where('userId', '==', r.userId).get();
    const ms = (x) => (x.data().requestedAt && x.data().requestedAt.toMillis ? x.data().requestedAt.toMillis() : 0);
    const latest = mine.docs.reduce((a, b) => (ms(b) > ms(a) ? b : a), doc);
    if (latest.id === doc.id) {
      await deleteFile(r.idPhotoPath || `id_photos/${r.userId}`);
      await deleteFile(r.selfiePath || `selfie_photos/${r.userId}`);
    }
    await doc.ref.update({
      documentsPurgedAt: FieldValue.serverTimestamp(),
      idPhotoUrl: FieldValue.delete(), selfieUrl: FieldValue.delete(),
      idPhotoPath: FieldValue.delete(), selfiePath: FieldValue.delete(), documents: [],
    });
    purged++;
  }
  return purged;
}

module.exports = {
  deleteAccountForUser,
  purgeVerificationDocuments,
  secondsSinceSignIn,
  isLastRealAdmin,
  storagePathFromUrl,
  REAUTH_WINDOW_SECONDS,
  VERIFICATION_RETENTION_DAYS,
  DELETED_NAME,
};
