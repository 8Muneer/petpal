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
//    node scripts/restore-admin.js --project <id> --uid <uid>            # dry run
//    node scripts/restore-admin.js --project <id> --uid <uid> --apply
//
//  The uid must be an existing, non-demo, unrestricted account with a
//  Firebase Auth sign-in. Refuses while a real admin still exists (use the
//  in-app setUserRole for that) unless --force is given. Sets role 'admin' on
//  the profile and in the custom claims, clears system/alerts.noAdmin, and
//  writes an admin_audit entry (action 'restore_admin', actor 'operator').
//  Uses Application Default Credentials (or the emulators when their
//  *_EMULATOR_HOST variables are set). Prints no personal data.
// ─────────────────────────────────────────────────────────────────────────────

const admin = require('firebase-admin');
const trust = require('../trust');
const accounts = require('../accounts');

function parseArgs(argv) {
  const args = { apply: false, force: false, project: null, uid: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--apply') args.apply = true;
    else if (argv[i] === '--force') args.force = true;
    else if (argv[i] === '--project') args.project = argv[++i];
    else if (argv[i] === '--uid') args.uid = argv[++i];
  }
  if (!args.project) throw new Error('--project <id> is required');
  if (!args.uid || !/^[A-Za-z0-9_-]{1,128}$/.test(args.uid)) throw new Error('--uid <uid> is required');
  return args;
}

async function run(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (!admin.apps.length) admin.initializeApp({ projectId: args.project });
  const db = admin.firestore();
  const result = { mode: args.apply ? 'APPLY' : 'DRY RUN', realAdmins: 0, eligible: false, changed: false, refusal: null };

  result.realAdmins = await accounts.countRealAdmins();
  const profile = await trust.profileOf(args.uid);
  let authUser = null;
  try { authUser = await admin.auth().getUser(args.uid); } catch (e) { if (e.code !== 'auth/user-not-found') throw e; }

  if (!profile) result.refusal = 'no_profile';
  else if (!authUser) result.refusal = 'no_auth_account';
  else if (profile.isMock === true) result.refusal = 'demo_profile';
  else if (profile.accountDeletion === 'pending') result.refusal = 'being_deleted';
  else if (trust.restrictionState(profile).restricted) result.refusal = 'restricted';
  else if (profile.role === 'admin') result.refusal = 'already_admin';
  else if (result.realAdmins > 0 && !args.force) result.refusal = 'admins_exist_use_setUserRole';
  result.eligible = result.refusal === null;
  if (!result.eligible || !args.apply) return result;

  const previousRole = profile.role || null;
  await db.collection('users').doc(args.uid).update({ role: 'admin' });
  await trust.mergeClaims(args.uid, { role: 'admin' });
  await db.collection('system').doc('alerts').set(
    { noAdmin: admin.firestore.FieldValue.delete() }, { merge: true });
  await db.collection('admin_audit').add({
    action: 'restore_admin',
    actorUid: 'operator',
    targetUid: args.uid,
    previousRole,
    forced: args.force,
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
  });
  result.changed = true;
  return result;
}

module.exports = { run };

if (require.main === module) {
  run().then((r) => { console.log(JSON.stringify(r, null, 2)); process.exit(r.eligible ? 0 : 3); })
    .catch((e) => { console.error('restore-admin failed:', (e && (e.code || e.name || e.message)) || 'unknown'); process.exit(1); });
}
