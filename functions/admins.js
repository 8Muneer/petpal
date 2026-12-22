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

module.exports = {
  adminProfileEligible,
  signInStates,
  availableAdmins,
  assertNotLastAdmin,
  countAvailableAdmins,
  requireAdminCaller,
};
