#!/usr/bin/env node
// ─────────────────────────────────────────────────────────────────────────────
//  Read-only lockout check (F-5.2). Run before deploying or changing the
//  admin-session rules, and after the first admin-session sweep:
//
//    node scripts/check-admin-sessions.js --project <id>
//
//  For every admin profile: demo or not, eligible, sign-in state, revocation
//  marker state, and whether the marker blocks the admin's NEWEST session
//  (marker.revokedAtSeconds >= the last sign-in time; tokens carry the
//  sign-in time as auth_time). Prints no uids, names or emails.
//
//  Exit 0: at least one available admin, none of them blocked.
//  Exit 4: an available admin's newest session would be refused by the rules
//          (they must sign in again; do NOT deploy the rules until resolved).
//  Exit 5: no available admin at all.
//  Exit 1: the check could not run (e.g. Auth unavailable) — treat as STOP.
// ─────────────────────────────────────────────────────────────────────────────

const fb = require('../firebase');
const admins = require('../admins');

async function run(argv = process.argv.slice(2), now = Date.now()) {
  const i = argv.indexOf('--project');
  const project = i >= 0 ? argv[i + 1] : null;
  if (!project) throw new Error('--project <id> is required');
  fb.initApp({ projectId: project });
  const docs = (await fb.db().collection('users').where('role', '==', 'admin').get()).docs;
  const real = docs.filter((d) => (d.data() || {}).isMock !== true);
  const states = real.length ? await admins.signInStates(real.map((d) => d.id)) : new Map();
  const users = real.length ? (await fb.auth().getUsers(real.map((d) => ({ uid: d.id })))).users : [];
  const lastSignIn = new Map(users.map((u) => [u.uid, u.metadata && u.metadata.lastSignInTime ? Math.floor(Date.parse(u.metadata.lastSignInTime) / 1000) : null]));
  const rows = [];
  let available = 0; let blocked = 0;
  for (const d of docs) {
    const data = d.data() || {};
    const mock = data.isMock === true;
    const marker = mock ? null : (await fb.db().collection('admin_revocations').doc(d.id).get()).data() || null;
    const state = mock ? 'demo' : states.get(d.id);
    const eligible = !mock && admins.adminProfileEligible(data, now);
    const isAvailable = eligible && state === 'active';
    const last = lastSignIn.get(d.id);
    const markerValid = !marker || Number.isInteger(marker.revokedAtSeconds);
    const blocksNewest = !!marker && (!markerValid || last === null || last <= marker.revokedAtSeconds);
    if (isAvailable) { available++; if (blocksNewest) blocked++; }
    rows.push({ n: rows.length + 1, demo: mock, eligible, signIn: state, marker: marker ? (markerValid ? marker.state : 'MALFORMED') : 'none', blocksNewestSession: mock ? null : blocksNewest, available: isAvailable });
  }
  return { availableAdmins: available, availableAdminsBlocked: blocked, rows, verdict: available === 0 ? 'NO_AVAILABLE_ADMIN' : blocked > 0 ? 'ADMIN_WOULD_BE_LOCKED_OUT' : 'OK' };
}

module.exports = { run };

if (require.main === module) {
  run().then((r) => {
    console.log(JSON.stringify(r, null, 2));
    process.exit(r.verdict === 'OK' ? 0 : r.verdict === 'ADMIN_WOULD_BE_LOCKED_OUT' ? 4 : 5);
  }).catch((e) => { console.error('check-admin-sessions failed:', (e && (e.code || e.name || e.message)) || 'unknown'); process.exit(1); });
}
