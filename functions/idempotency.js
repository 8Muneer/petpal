'use strict';
// Phase F-3: protection against repeated, concurrent and out-of-order event
// delivery. Firestore, Storage, Auth and Scheduler events are delivered at
// least once and in no guaranteed order; callables can be retried or
// double-tapped by the client.
//
// Three primitives, all backed by the server-only `system_events` collection
// (no firestore.rules match, so every client read and write is denied):
//
//  runOnce(key, body)   Exactly-once *effect* for Firestore-only side effects.
//                       The ledger record and the effect commit in the same
//                       transaction, so a repeat of the same logical event
//                       finds the record and does nothing, and a failure
//                       before the commit leaves nothing behind to block a
//                       retry.
//
//  withLease(key, fn)   At-most-one *concurrent* execution, with recovery, for
//                       effects outside Firestore (FCM). The effect can't join
//                       a Firestore transaction, so there is a window between
//                       sending and recording: a crash in that window can cause
//                       one repeat once the lease expires (at-least-once). A
//                       live lease makes concurrent duplicates skip; a finished
//                       record makes later duplicates skip.
//
//  aiOnce(key, fn)      Single-flight + short result cache for paid AI calls:
//                       a concurrent identical request waits for the running
//                       one instead of calling Gemini again, and a repeat
//                       within the cache window gets the stored answer without
//                       being charged.
//
// Keys are LOGICAL: derived from the document path and the commit time of the
// write the event describes (`updateTime`), never from the delivery's event
// id. The same write delivered by a 1st-gen and a 2nd-gen function (during the
// F-5 migration overlap), or redelivered, produces the same key even though
// the event ids differ.

const crypto = require('crypto');
const fb = require('./firebase');

const LEDGER = 'system_events';
/** Longer than the 7-day maximum event-retry window of 2nd-gen functions. */
const RETENTION_MS = 10 * 86_400_000;
const SWEEP_BATCH = 400;

const db = () => fb.db();
const hashId = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 40);
const ledgerRef = (key) => db().collection(LEDGER).doc(hashId(key));

/** Commit time of a snapshot's write as a stable string, or null. */
function versionOf(snap) {
  const t = snap && (snap.updateTime || snap.createTime);
  if (!t || typeof t.seconds !== 'number') return null;
  return `${t.seconds}.${String(t.nanoseconds || 0).padStart(9, '0')}`;
}

/** Commit time of a snapshot's write as a Timestamp (for notification createdAt), or null. */
function writeTimeOf(snap) {
  const t = snap && (snap.updateTime || snap.createTime);
  return t && typeof t.seconds === 'number' ? new fb.Timestamp(t.seconds, t.nanoseconds || 0) : null;
}

/**
 * Logical key of a Firestore document event: kind + document path + the
 * commit time of the write (the `after` snapshot; the `before` snapshot for
 * deletes). Identical across retries and across 1st/2nd gen deliveries.
 * Falls back to the delivery's event id only when the snapshot carries no
 * commit time (hand-built test snapshots); that fallback is per delivery.
 */
function docEventKey(kind, snap, fallbackEventId) {
  const v = versionOf(snap);
  if (v) return `${kind}:${snap.ref.path}@${v}`;
  if (fallbackEventId) return `${kind}:${snap.ref.path}#event:${fallbackEventId}`;
  throw new Error(`${kind}: event has no document version and no event id`);
}

const expireAt = (now) => fb.Timestamp.fromMillis(now + RETENTION_MS);
const kindOf = (key) => String(key).split(':')[0].slice(0, 40);

/**
 * Runs body(tx) at most once per key, atomically with the ledger record.
 * body must do all its reads before its writes (Firestore transaction rule);
 * the ledger read happens first, the ledger write last.
 * Resolves to { duplicate, result }.
 */
async function runOnce(key, body, { now = Date.now() } = {}) {
  const ref = ledgerRef(key);
  let duplicate = false;
  let result;
  await db().runTransaction(async (tx) => {
    duplicate = false;
    result = undefined;
    const seen = await tx.get(ref);
    if (seen.exists) { duplicate = true; return; }
    result = await body(tx);
    tx.set(ref, { kind: kindOf(key), state: 'done', doneAt: fb.Timestamp.fromMillis(now), expireAt: expireAt(now) });
  });
  return { duplicate, result };
}

/**
 * Claims key for one execution. Resolves to
 *  { state: 'acquired', token, attempt } — run the effect, then finishLease;
 *  { state: 'done' }  — already completed by an earlier delivery;
 *  { state: 'busy' }  — another delivery holds a live lease right now.
 * An expired lease (crashed or timed-out holder) is taken over.
 */
async function claimLease(key, { leaseMs, now = Date.now() }) {
  const ref = ledgerRef(key);
  const token = crypto.randomUUID();
  return db().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const d = snap.exists ? snap.data() : null;
    if (d && d.state === 'done') return { state: 'done' };
    if (d && d.state === 'running' && d.leaseUntil && d.leaseUntil.toMillis() > now) return { state: 'busy' };
    const attempt = ((d && d.attempts) || 0) + 1;
    tx.set(ref, {
      kind: kindOf(key), state: 'running', token, attempts: attempt,
      leaseUntil: fb.Timestamp.fromMillis(now + leaseMs), startedAt: fb.Timestamp.fromMillis(now),
      expireAt: expireAt(now),
    });
    return { state: 'acquired', token, attempt };
  });
}

/**
 * Records the outcome of a claimed execution: 'done' (never run again) or
 * released after a failure (a later delivery may retry). A holder whose lease
 * was taken over can still record 'done' (the effect happened), but can't
 * release the new holder's lease.
 */
async function finishLease(key, token, { ok, info = null, releasedState = 'failed', now = Date.now() }) {
  const ref = ledgerRef(key);
  await db().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const d = snap.exists ? snap.data() : null;
    if (ok) {
      tx.set(ref, {
        kind: kindOf(key), state: 'done', doneAt: fb.Timestamp.fromMillis(now), attempts: (d && d.attempts) || 1,
        ...(info ? { info } : {}), expireAt: expireAt(now),
      });
    } else if (d && d.token === token && d.state === 'running') {
      tx.update(ref, { state: releasedState, leaseUntil: fb.FieldValue.delete(), releasedAt: fb.Timestamp.fromMillis(now) });
    }
  });
}

/**
 * Runs fn() under a lease for key. Skips (resolves { skipped: 'done'|'busy' })
 * when another delivery already finished or is running it. If fn throws, the
 * lease is released so a later delivery can retry, and the error propagates.
 */
async function withLease(key, { leaseMs }, fn) {
  const claim = await claimLease(key, { leaseMs });
  if (claim.state !== 'acquired') return { skipped: claim.state };
  let result;
  try {
    result = await fn(claim);
  } catch (err) {
    await finishLease(key, claim.token, { ok: false }).catch(() => {});
    throw err;
  }
  await finishLease(key, claim.token, { ok: true, info: result && result.info ? result.info : null });
  return { result };
}

/**
 * Scheduled jobs: never two runs of the same job at once (Cloud Scheduler is
 * at least once, and a run can outlive the next tick). Unlike withLease, a
 * finished run frees the job for the next tick. Resolves { skipped: true } or
 * { result }.
 */
async function withJobLease(job, { leaseMs }, fn) {
  const key = `job:${job}`;
  const claim = await claimLease(key, { leaseMs });
  if (claim.state === 'busy') return { skipped: true };
  if (claim.state === 'done') {
    // Not reachable for jobs (finish below never records 'done'); kept safe.
    return { skipped: true };
  }
  try {
    return { result: await fn() };
  } finally {
    await finishLease(key, claim.token, { ok: false, releasedState: 'idle' }).catch(() => {});
  }
}

/**
 * Paid AI calls. One execution per key at a time; its successful result is
 * reused for cacheMs. compute() is where quota is consumed and Gemini called,
 * so waiting and cached callers are never charged. A failed compute stores
 * nothing (the next request tries again). ownerUid (the caller) is stored so
 * account deletion can remove the user's cached answers (F-4).
 */
async function aiOnce(key, { leaseMs, cacheMs, waitMs, pollMs = 1000, ownerUid = null }, compute) {
  const ref = ledgerRef(key);
  const deadline = Date.now() + waitMs;
  for (;;) {
    const now = Date.now();
    const token = crypto.randomUUID();
    const claim = await db().runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const d = snap.exists ? snap.data() : null;
      if (d && d.state === 'done' && d.cachedUntil && d.cachedUntil.toMillis() > now) {
        return { state: 'cached', result: d.result };
      }
      if (d && d.state === 'running' && d.leaseUntil && d.leaseUntil.toMillis() > now) return { state: 'busy' };
      tx.set(ref, {
        kind: kindOf(key), state: 'running', token, attempts: ((d && d.attempts) || 0) + 1, ownerUid,
        leaseUntil: fb.Timestamp.fromMillis(now + leaseMs), expireAt: fb.Timestamp.fromMillis(now + Math.max(leaseMs, cacheMs)),
      });
      return { state: 'acquired' };
    });
    if (claim.state === 'cached') return { result: claim.result, cached: true };
    if (claim.state === 'acquired') {
      let result;
      try {
        result = await compute();
      } catch (err) {
        await finishLease(key, token, { ok: false }).catch(() => {});
        throw err;
      }
      const done = Date.now();
      await db().runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        const d = snap.exists ? snap.data() : null;
        if (d && d.token !== token && d.state === 'done') return; // a takeover finished first
        tx.set(ref, {
          kind: kindOf(key), state: 'done', token, result, ownerUid,
          cachedUntil: fb.Timestamp.fromMillis(done + cacheMs), expireAt: fb.Timestamp.fromMillis(done + cacheMs),
        });
      });
      return { result, cached: false };
    }
    if (Date.now() + pollMs > deadline) return { busy: true };
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

/**
 * In-app notifications with deterministic ids, written inside a transaction:
 * load(tx) reads (before any write), write(tx) creates the ones that don't
 * exist yet. A notification is never re-created once it exists (or after the
 * user deleted it, as long as the event's ledger record is retained).
 */
function notificationPlan(eventKey, items, createdAt) {
  const refs = items.map((n) => db().collection('notifications')
    .doc(`evt_${hashId(`${eventKey}|${n.userId}|${n.type}`)}`));
  let existing = [];
  return {
    async load(tx) { existing = refs.length ? await tx.getAll(...refs) : []; },
    write(tx) {
      items.forEach((n, i) => {
        if (existing[i] && existing[i].exists) return;
        tx.set(refs[i], {
          userId: n.userId, title: n.title, body: n.body, type: n.type, isRead: false,
          data: { bookingId: n.bookingId == null ? null : n.bookingId },
          createdAt: createdAt || fb.FieldValue.serverTimestamp(),
        });
      });
    },
  };
}

/** Deletes expired ledger records (bounded per call). Firestore TTL can replace this later. */
async function sweepExpired({ now = Date.now(), limit = SWEEP_BATCH } = {}) {
  const snap = await db().collection(LEDGER).where('expireAt', '<', fb.Timestamp.fromMillis(now)).limit(limit).get();
  if (snap.empty) return 0;
  const batch = db().batch();
  snap.docs.forEach((d) => batch.delete(d.ref));
  await batch.commit();
  return snap.size;
}

module.exports = {
  LEDGER,
  RETENTION_MS,
  hashId,
  versionOf,
  writeTimeOf,
  docEventKey,
  runOnce,
  claimLease,
  finishLease,
  withLease,
  withJobLease,
  aiOnce,
  notificationPlan,
  sweepExpired,
  _ledgerRef: ledgerRef,
};
