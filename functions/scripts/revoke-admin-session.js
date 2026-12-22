#!/usr/bin/env node
// ─────────────────────────────────────────────────────────────────────────────
//  Operator tool (proposal): end an administrator's sessions NOW.
//
//  Disabling an account in the Firebase console doesn't end its sessions: the
//  current ID token stays valid for up to an hour, and Firestore/Storage rules
//  can't tell. This script writes admin_revocations/{uid} (the rules then
//  refuse admin powers to every token from an earlier sign-in) and revokes the
//  refresh tokens. With --disable it also disables the sign-in.
//
//    node scripts/revoke-admin-session.js --project <id> --uid <uid>                          # dry run
//    node scripts/revoke-admin-session.js --project <id> --uid <uid> --email <address> --apply [--disable]
//
//  --apply needs the account's sign-in email (compared, never printed), like
//  restore-admin.js. Refuses to disable the last available admin unless
//  --force. Writes an admin_audit entry. Prints no personal data.
//  Undo: re-enable the sign-in (if disabled); the admin signs in again
//  (auth_time > revokedAtSeconds) and has admin powers back.
// ─────────────────────────────────────────────────────────────────────────────

const fb = require('../firebase');
const admins = require('../admins');

function parseArgs(argv) {
  const args = { apply: false, disable: false, force: false, project: null, uid: null, email: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--apply') args.apply = true;
    else if (argv[i] === '--disable') args.disable = true;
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

async function run(argv = process.argv.slice(2), now = Date.now()) {
  const args = parseArgs(argv);
  fb.initApp({ projectId: args.project });
  const result = { mode: args.apply ? 'APPLY' : 'DRY RUN', isAdmin: false, signIn: null, otherAvailableAdmins: null, refusal: null, changed: false };
  const profile = (await fb.db().collection('users').doc(args.uid).get()).data();
  result.isAdmin = !!profile && profile.role === 'admin';
  let user = null;
  try { user = await fb.auth().getUser(args.uid); } catch (e) { if (e.code !== 'auth/user-not-found') throw e; }
  result.signIn = user ? (user.disabled ? 'disabled' : 'active') : 'missing';
  const adminDocs = (await fb.db().collection('users').where('role', '==', 'admin').get()).docs;
  result.otherAvailableAdmins = (await admins.availableAdmins(adminDocs, { excludeUid: args.uid, now })).length;

  if (!profile) result.refusal = 'no_profile';
  else if (!result.isAdmin) result.refusal = 'not_admin';
  else if (args.email !== null && user && String(user.email || '').toLowerCase() !== args.email.trim().toLowerCase()) result.refusal = 'email_mismatch';
  else if (args.disable && result.otherAvailableAdmins === 0 && !args.force) result.refusal = 'last_available_admin';
  if (result.refusal || !args.apply) return result;

  if (args.disable && user && !user.disabled) await fb.auth().updateUser(args.uid, { disabled: true });
  await admins.revokeAdminSessions(args.uid, { reason: 'operator', state: args.disable || !user ? (user ? 'disabled' : 'missing') : 'revoked', now });
  await fb.db().collection('admin_audit').add({
    action: 'revoke_admin_sessions', actorUid: 'operator', via: 'scripts/revoke-admin-session.js',
    targetUid: args.uid, disabled: args.disable, createdAt: fb.FieldValue.serverTimestamp(),
  });
  result.changed = true;
  return result;
}

module.exports = { run };

if (require.main === module) {
  run().then((r) => { console.log(JSON.stringify(r, null, 2)); process.exit(r.refusal ? 3 : 0); })
    .catch((e) => { console.error('revoke-admin-session failed:', (e && (e.code || e.name || e.message)) || 'unknown'); process.exit(1); });
}
