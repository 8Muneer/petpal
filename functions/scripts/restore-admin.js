#!/usr/bin/env node
// ─────────────────────────────────────────────────────────────────────────────
//  Break-glass admin recovery (Phase D, "last admin deleted their own
//  sign-in"). Firebase lets any user delete their own Auth account through the
//  REST API — no rule or function can block it — so the app's last-admin
//  protection can be bypassed by the last admin themselves. onAuthUserDeleted
//  then records `admin_signin_deleted` in admin_audit and, when no real admin
//  is left, sets system/alerts.noAdmin and logs `no_real_admin` (alertable).
//
//  The project owner (someone with IAM access to the project — NOT an app
//  user) restores admin access with this script:
//
//    node scripts/restore-admin.js --project <id> --uid <uid>                       # dry run
//    node scripts/restore-admin.js --project <id> --uid <uid> --email <address> --apply
//
//  The uid must be an existing, non-demo, unrestricted account with an
//  enabled Firebase Auth sign-in and a VERIFIED email. --apply also needs the
//  account's email address, which must match the sign-in (compared, never
//  printed) — a second, independent identification so a mistyped or pasted
//  uid can't promote the wrong person. Refuses while a real admin still
//  exists (use the in-app setUserRole for that) unless --force is given.
//  Sets role 'admin' on the profile (in a transaction that re-checks it) and
//  in the custom claims, clears system/alerts.noAdmin, and writes an
//  admin_audit entry (action 'restore_admin', actor 'operator').
//
//  Who can run it: only someone holding project credentials with Firestore
//  and Firebase Auth admin rights (Application Default Credentials, e.g. the
//  project owner). It is not deployed and app users can't reach it. Against
//  the emulators when their *_EMULATOR_HOST variables are set. Prints no
//  personal data.
//
//  This is RECOVERY, not prevention: Firebase lets any user delete their own
//  sign-in, so the last admin can always remove themselves; onAuthUserDeleted
//  detects it (audit + system/alerts.noAdmin + a CRITICAL log line).
// ─────────────────────────────────────────────────────────────────────────────

const fb = require('../firebase');
const trust = require('../trust');
const accounts = require('../accounts');

function parseArgs(argv) {
  const args = { apply: false, force: false, project: null, uid: null, email: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--apply') args.apply = true;
    else if (argv[i] === '--force') args.force = true;
    else if (argv[i] === '--project') args.project = argv[++i];
    else if (argv[i] === '--uid') args.uid = argv[++i];
    else if (argv[i] === '--email') args.email = argv[++i];
    else throw new Error(`unknown argument: ${argv[i]}`);
  }
  if (!args.project) throw new Error('--project <id> is required');
  if (!args.uid || !/^[A-Za-z0-9_-]{1,128}$/.test(args.uid)) throw new Error('--uid <uid> is required');
  if (args.apply && (typeof args.email !== 'string' || !args.email.includes('@'))) {
    throw new Error('--apply requires --email <the account\'s sign-in email>');
  }
  return args;
}

/** Why [uid] can't be made admin now (or null). */
function refusalFor(profile, authUser, args, realAdmins) {
  if (!profile) return 'no_profile';
  if (!authUser) return 'no_auth_account';
  if (authUser.disabled) return 'auth_disabled';
  if (profile.isMock === true) return 'demo_profile';
  if (profile.accountDeletion === 'pending') return 'being_deleted';
  if (trust.restrictionState(profile).restricted) return 'restricted';
  if (profile.role === 'admin') return 'already_admin';
  if (!authUser.emailVerified) return 'email_not_verified';
  if (args.email !== null && String(authUser.email || '').toLowerCase() !== args.email.trim().toLowerCase()) {
    return 'email_mismatch';
  }
  if (realAdmins > 0 && !args.force) return 'admins_exist_use_setUserRole';
  return null;
}

async function run(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  fb.initApp({ projectId: args.project });
  const db = fb.db();
  const result = { mode: args.apply ? 'APPLY' : 'DRY RUN', realAdmins: 0, eligible: false, changed: false, refusal: null };

  // F-5.1: AVAILABLE admins (eligible profile + existing, enabled sign-in),
  // so admin profiles whose sign-in was deleted don't block a restore.
  // Throws (refuses) if Auth can't be asked.
  result.realAdmins = await accounts.countRealAdmins();
  let authUser = null;
  try { authUser = await fb.auth().getUser(args.uid); } catch (e) { if (e.code !== 'auth/user-not-found') throw e; }
  result.refusal = refusalFor(await trust.profileOf(args.uid), authUser, args, result.realAdmins);
  result.eligible = result.refusal === null;
  if (!result.eligible || !args.apply) return result;

  // Re-checked inside the transaction, so a profile that changed meanwhile
  // (restricted, deleted, already promoted) is never promoted.
  const ref = db.collection('users').doc(args.uid);
  const previousRole = await db.runTransaction(async (tx) => {
    const fresh = (await tx.get(ref)).data();
    const why = refusalFor(fresh, authUser, args, 0);
    if (why) throw Object.assign(new Error(why), { code: why });
    tx.update(ref, { role: 'admin' });
    return fresh.role || null;
  }).catch((e) => { result.refusal = e.code || 'changed_meanwhile'; return undefined; });
  if (previousRole === undefined) { result.eligible = false; return result; }

  await trust.mergeClaims(args.uid, { role: 'admin' });
  await db.collection('system').doc('alerts').set(
    { noAdmin: fb.FieldValue.delete() }, { merge: true });
  await db.collection('admin_audit').add({
    action: 'restore_admin',
    actorUid: 'operator',
    via: 'scripts/restore-admin.js',
    targetUid: args.uid,
    previousRole,
    forced: args.force,
    realAdminsBefore: result.realAdmins,
    createdAt: fb.FieldValue.serverTimestamp(),
  });
  result.changed = true;
  return result;
}

module.exports = { run };

if (require.main === module) {
  run().then((r) => { console.log(JSON.stringify(r, null, 2)); process.exit(r.eligible ? 0 : 3); })
    .catch((e) => { console.error('restore-admin failed:', (e && (e.code || e.name || e.message)) || 'unknown'); process.exit(1); });
}
