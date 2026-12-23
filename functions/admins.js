'use strict';
// ─────────────────────────────────────────────────────────────────────────────
//  F-5.1: who counts as an AVAILABLE administrator.
//
//  An admin profile alone is not enough. Production showed admin profiles
//  whose Firebase Auth account no longer exists (deleted outside the app, or
//  a profile made by hand without a sign-in). Such a profile can't sign in,
//  so it must not make the last real admin look replaceable.
//
//  Available admin =
//    profile: role 'admin', not demo data (isMock), not being deleted
//             (accountDeletion 'pending'), not restricted (suspended/banned);
//    sign-in: the Firebase Auth account exists and is not disabled.
//
//  Fail closed: if Firebase Auth can't be asked (outage, quota, network),
//  the check throws `admin_check_unavailable` and the action is refused. It
//  never assumes that other admins exist.
//
//  Concurrency: assertNotLastAdmin reads every admin profile through the
//  caller's transaction, so two concurrent admin changes conflict on those
//  documents and one retries (and is re-evaluated), as before. Auth state is
//  read inside the same attempt but is not part of the transaction: a sign-in
//  deleted or disabled outside the app at the same instant can't be ordered
//  against it (see RELEASING.md, "Administrator integrity").
// ─────────────────────────────────────────────────────────────────────────────
const fb = require('./firebase');
const trust = require('./trust');

const AUTH_BATCH = 100; // auth.getUsers limit

/** Profile-level eligibility (no Auth lookup). */
function adminProfileEligible(data, now = Date.now()) {
  return !!data && data.role === 'admin' && data.isMock !== true && data.accountDeletion !== 'pending' &&
    !trust.restrictionState(data, now).restricted;
}

function unavailable(cause) {
  const err = new Error('administrator check unavailable');
  err.code = 'admin_check_unavailable';
  err.cause = cause;
  return err;
}

/**
 * Sign-in state of each uid: 'active' | 'disabled' | 'missing'.
 * Throws `admin_check_unavailable` on any Auth failure or incomplete answer.
 */
async function signInStates(uids) {
  const list = [...new Set(uids.filter((u) => typeof u === 'string' && u))];
  const out = new Map();
  for (let i = 0; i < list.length; i += AUTH_BATCH) {
    const chunk = list.slice(i, i + AUTH_BATCH);
    let res;
    try {
      res = await fb.auth().getUsers(chunk.map((uid) => ({ uid })));
    } catch (err) {
      throw unavailable(err);
    }
    for (const u of res.users || []) out.set(u.uid, u.disabled ? 'disabled' : 'active');
    for (const id of res.notFound || []) if (id && id.uid) out.set(id.uid, 'missing');
  }
  if (list.some((uid) => !out.has(uid))) throw unavailable(new Error('incomplete Auth response'));
  return out;
}

/** Uids of the available admins among [adminDocs] (snapshots), excluding [excludeUid]. */
async function availableAdmins(adminDocs, { excludeUid = null, now = Date.now() } = {}) {
  const candidates = adminDocs.filter((d) => d.id !== excludeUid && adminProfileEligible(d.data(), now)).map((d) => d.id);
  if (!candidates.length) return [];
  const states = await signInStates(candidates);
  return candidates.filter((uid) => states.get(uid) === 'active');
}

/**
 * Inside a transaction: refuses (code 'last_admin') unless at least one OTHER
 * available admin remains after [uid] stops being one. Returns their number.
 */
async function assertNotLastAdmin(tx, uid, now = Date.now()) {
  const admins = await tx.get(fb.db().collection('users').where('role', '==', 'admin'));
  const others = await availableAdmins(admins.docs, { excludeUid: uid, now });
  if (others.length === 0) {
    const err = new Error('last admin');
    err.code = 'last_admin';
    throw err;
  }
  return others.length;
}

/** Number of available admins (outside a transaction; for reports and operator scripts). */
async function countAvailableAdmins(now = Date.now()) {
  const admins = await fb.db().collection('users').where('role', '==', 'admin').get();
  return (await availableAdmins(admins.docs, { now })).length;
}

/**
 * Authorizes an admin CALLER: the profile must be an eligible admin and the
 * sign-in must still exist and be enabled. A Firebase ID token stays valid for
 * up to an hour after the account is deleted or disabled; this closes that
 * window for every admin callable. Returns the profile.
 * Throws HttpsError permission-denied, or unavailable (reason
 * admin_check_unavailable) when Auth can't be asked — never allows on error.
 */
async function requireAdminCaller(uid, { message = 'Admins only.', profile } = {}) {
  const data = profile !== undefined ? profile : await trust.profileOf(uid);
  if (!data || data.role !== 'admin' || trust.restrictionState(data).restricted) {
    throw trust.httpsError('permission-denied', message);
  }
  let state;
  try {
    state = (await signInStates([uid])).get(uid);
  } catch (err) {
    throw trust.httpsError('unavailable', 'Could not verify the administrator account. Try again.', { reason: 'admin_check_unavailable' });
  }
  if (state !== 'active') throw trust.httpsError('permission-denied', message);
  return data;
}

// ── Admin-session revocation (F-5.2) ─────────────────────────────────────────
// Rules can't see that a sign-in was deleted or disabled: the ID token stays
// valid for up to an hour. admin_revocations/{uid} tells the rules to refuse
// admin powers to tokens from a sign-in at or before revokedAtSeconds
// (firestore.rules adminSessionValid, storage.crossservice.rules
// adminProfileCurrent). Only the Admin SDK writes these documents; no client
// can read or write them. A marker never grants anything, so every failure
// mode here leaves access the same or narrower.

const REVOKED_STATES = ['disabled', 'missing'];

/**
 * Revokes [uid]'s admin sessions as of [now]: writes the marker (never
 * lowering an existing revocation time) and, if the sign-in still exists,
 * revokes its refresh tokens. The marker is what the rules check; a failed
 * refresh-token revocation is logged and reported, not thrown.
 * Returns { revokedAtSeconds, refreshTokensRevoked }.
 */
async function revokeAdminSessions(uid, { reason, state = 'revoked', now = Date.now() } = {}) {
  const ref = fb.db().collection('admin_revocations').doc(uid);
  const seconds = Math.floor(now / 1000);
  let revokedAtSeconds = seconds;
  await fb.db().runTransaction(async (tx) => {
    const cur = (await tx.get(ref)).data();
    revokedAtSeconds = Math.max(seconds, (cur && Number.isInteger(cur.revokedAtSeconds) && cur.revokedAtSeconds) || 0);
    tx.set(ref, { revokedAtSeconds, state, reason: reason || null, updatedAt: fb.Timestamp.fromMillis(now) });
  });
  let refreshTokensRevoked = false;
  try {
    await fb.auth().revokeRefreshTokens(uid);
    refreshTokensRevoked = true;
  } catch (err) {
    if (err.code === 'auth/user-not-found') refreshTokensRevoked = true; // nothing left to revoke
    else console.error(JSON.stringify({ event: 'admin_refresh_revoke_failed', code: String(err.code || 'error').slice(0, 60) }));
  }
  return { revokedAtSeconds, refreshTokensRevoked };
}

/**
 * Raises system/alerts.noAdmin unless it is already raised (keeps the first
 * `since`). Only an alert: it never changes orphan clean-up, profiles or jobs.
 */
async function raiseNoAdminAlert({ reason, lastAdminUid = null, now = Date.now() }) {
  const ref = fb.db().collection('system').doc('alerts');
  const raised = await fb.db().runTransaction(async (tx) => {
    const cur = (await tx.get(ref)).data() || {};
    if (cur.noAdmin) return false;
    tx.set(ref, { noAdmin: { since: fb.Timestamp.fromMillis(now), lastAdminUid, reason } }, { merge: true });
    return true;
  });
  if (raised) console.error(JSON.stringify({ event: 'no_real_admin', severity: 'CRITICAL', reason }));
  return raised;
}

/**
 * Hourly (accountDeletionMaintenance). Compares every non-demo admin profile
 * with its sign-in, independently of orphan reconciliation and of its
 * report-only mode:
 *  - sign-in newly disabled or missing → revocation marker + audit entry
 *    (admin_signin_deleted_{uid} is the same id the deletion trigger uses, so
 *    a bulk deletion and a delayed trigger produce one entry);
 *  - sign-in active again → marker relabelled 'active' (the revocation time is
 *    kept: old tokens stay refused, a new sign-in restores admin powers);
 *  - no available admin left → system/alerts.noAdmin (alert only).
 * If Auth can't be asked, nothing is written and no alert is raised (the
 * state is unknown); the next run retries. One admin's failure doesn't stop
 * the others.
 */
async function sweepAdminSessions(now = Date.now()) {
  const out = { checked: 0, revoked: 0, reactivated: 0, failed: 0, available: null, alertRaised: false, skipped: false };
  const docs = (await fb.db().collection('users').where('role', '==', 'admin').get()).docs
    .filter((d) => (d.data() || {}).isMock !== true);
  let states = new Map();
  if (docs.length > 0) {
    try {
      states = await signInStates(docs.map((d) => d.id));
    } catch (_) {
      out.skipped = true;
      return out;
    }
  }
  for (const d of docs) {
    out.checked++;
    const state = states.get(d.id);
    try {
      const ref = fb.db().collection('admin_revocations').doc(d.id);
      const cur = (await ref.get()).data();
      if (REVOKED_STATES.includes(state)) {
        if (!cur || !REVOKED_STATES.includes(cur.state)) {
          const { revokedAtSeconds } = await revokeAdminSessions(d.id, { reason: `sign_in_${state}`, state, now });
          const auditId = state === 'missing' ? `admin_signin_deleted_${d.id}` : `admin_signin_disabled_${d.id}_${revokedAtSeconds}`;
          await fb.db().collection('admin_audit').doc(auditId).create({
            action: state === 'missing' ? 'admin_signin_deleted' : 'admin_signin_disabled',
            targetUid: d.id, detectedBy: 'admin_session_sweep', createdAt: fb.Timestamp.fromMillis(now),
          }).catch((e) => { if (e.code !== 6 && e.code !== 'already-exists') throw e; });
          out.revoked++;
        }
      } else if (cur && REVOKED_STATES.includes(cur.state)) {
        await ref.update({ state: 'active', updatedAt: fb.Timestamp.fromMillis(now) });
        out.reactivated++;
      }
    } catch (err) {
      out.failed++;
      console.error(JSON.stringify({ event: 'admin_session_sweep_failed', code: String(err.code || 'error').slice(0, 60) }));
    }
  }
  out.available = docs.filter((d) => adminProfileEligible(d.data(), now) && states.get(d.id) === 'active').length;
  if (out.available === 0) out.alertRaised = await raiseNoAdminAlert({ reason: 'no_available_admin', now });
  return out;
}

module.exports = {
  revokeAdminSessions,
  raiseNoAdminAlert,
  sweepAdminSessions,
  adminProfileEligible,
  signInStates,
  availableAdmins,
  assertNotLastAdmin,
  countAvailableAdmins,
  requireAdminCaller,
};
