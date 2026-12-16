#!/usr/bin/env node
// ─────────────────────────────────────────────────────────────────────────────
//  Phase D data migration (AUTH-1 + SAFE-1 + SAFE-2). NEVER run --apply
//  against production without the owner's explicit approval and a backup.
//
//    node scripts/phase-d-migrate.js --project <id>                 # dry run (default)
//    node scripts/phase-d-migrate.js --project <id> --apply         # make changes
//    node scripts/phase-d-migrate.js --project <id> --apply --deactivate-ineligible-listings
//
//  Run it BEFORE deploying the Phase D rules (see the Phase D rollout doc):
//
//  1. AUTH-1 — no lockout of existing accounts. Every real (non-demo) profile
//     whose sign-in email is not verified gets `emailVerificationExempt: true`
//     (server-only field). Accounts created after the rollout must verify
//     their email to message, book, post or offer services.
//  2. SAFE-1 — accounts an admin deactivated before Phase D (isActive ==
//     false, no `restriction`) are treated as bans by the new rules. They get
//     the `restrictedUntil` claim so Storage uploads are refused too, and a
//     `restriction` record (reasonCode 'other', by 'migration').
//  3. SAFE-2 — listings that are live while their provider isn't eligible
//     (not verified / restricted). Reported always; only switched off (with
//     `deactivatedBySystem`, so approval brings them back automatically) when
//     --deactivate-ineligible-listings is given. Pending offers and open
//     bookings with ineligible providers are reported, never changed here.
//
//  DRY RUN is read-only by construction (the Phase C write guard: every
//  Firestore write method throws during the run; Auth writes are skipped).
//  Idempotent: re-running skips what's done. Output is aggregate counts only.
// ─────────────────────────────────────────────────────────────────────────────

const admin = require('firebase-admin');
const { installWriteGuard } = require('./phase-c-migrate');
const trust = require('../trust');

function parseArgs(argv) {
  const args = { apply: false, project: null, deactivateListings: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--apply') args.apply = true;
    else if (argv[i] === '--project') args.project = argv[++i];
    else if (argv[i] === '--deactivate-ineligible-listings') args.deactivateListings = true;
  }
  if (!args.project) throw new Error('--project <id> is required');
  return args;
}

function recordError(report, stage, err) {
  report.errors++;
  const code = (err && (err.code || err.name)) || 'unknown';
  report.errorCodes[`${stage}:${code}`] = (report.errorCodes[`${stage}:${code}`] || 0) + 1;
}

/** Map uid → Auth user (or null) for up to 100 uids per call. */
async function authUsers(uids, report) {
  const out = new Map(uids.map((u) => [u, null]));
  for (let i = 0; i < uids.length; i += 100) {
    const chunk = uids.slice(i, i + 100);
    const res = await admin.auth().getUsers(chunk.map((uid) => ({ uid })));
    report.ops.authLookups++;
    for (const u of res.users) out.set(u.uid, u);
  }
  return out;
}

async function migrateUsers(db, args, report, now) {
  const u = report.users;
  const profiles = new Map();
  let cursor = null;
  for (;;) {
    let q = db.collection('users').orderBy(admin.firestore.FieldPath.documentId()).limit(300);
    if (cursor) q = q.startAfter(cursor);
    const snap = await q.get();
    report.ops.firestoreReads += Math.max(snap.size, 1);
    if (snap.empty) break;
    const real = [];
    for (const doc of snap.docs) {
      u.scanned++;
      const data = doc.data();
      profiles.set(doc.id, data);
      if (data.isMock === true) { u.demoProfiles++; continue; }
      real.push(doc);
    }
    const auth = await authUsers(real.map((d) => d.id), report);
    for (const doc of real) {
      const data = doc.data();
      const authUser = auth.get(doc.id);
      if (!authUser) u.withoutAuthAccount++;

      // 1. Email exemption.
      if (data.emailVerificationExempt === true) u.alreadyExempt++;
      else if (authUser && authUser.emailVerified) u.emailAlreadyVerified++;
      else {
        u.toExempt++;
        report.ops.firestoreWrites++;
        if (args.apply) {
          try { await doc.ref.update({ emailVerificationExempt: true }); u.exempted++; } catch (e) { recordError(report, 'exempt', e); }
        }
      }

      // 2. Legacy deactivations → bans with claim.
      const state = trust.restrictionState(data, now);
      if (data.role === 'admin' && state.restricted) u.restrictedAdmins++;
      if (state.restricted) {
        u.restricted++;
        const claim = authUser && authUser.customClaims ? authUser.customClaims.restrictedUntil : undefined;
        const needsRecord = !data.restriction;
        const needsClaim = !!authUser && typeof claim !== 'number';
        if (needsRecord || needsClaim) {
          u.legacyRestrictionsToMigrate++;
          if (args.apply) {
            try {
              if (needsRecord) {
                await doc.ref.update({
                  suspendedUntil: data.suspendedUntil || null,
                  restriction: { kind: state.kind, reasonCode: 'other', note: 'pre-Phase-D deactivation',
                    at: admin.firestore.Timestamp.fromMillis(now), by: 'migration' },
                });
              }
              if (needsClaim) {
                await trust.mergeClaims(doc.id, {
                  restrictedUntil: state.untilMs === null ? trust.PERMANENT_UNTIL_SECONDS : Math.ceil(state.untilMs / 1000),
                });
              }
              u.legacyRestrictionsMigrated++;
            } catch (e) { recordError(report, 'restriction', e); }
          }
        }
      }
      if (trust.isProviderRole(data.role)) {
        u.providers++;
        if (trust.isProviderEligible(data, now)) u.eligibleProviders++;
        else if (data.isVerified !== true) u.unverifiedProviders++;
      }
    }
    cursor = snap.docs[snap.docs.length - 1];
  }
  return profiles;
}

async function auditProviderActivity(db, args, report, profiles, now) {
  const p = report.providerActivity;
  const eligible = (uid) => trust.isProviderEligible(profiles.get(uid), now);
  for (const col of ['walk_services', 'sitting_services']) {
    const snap = await db.collection(col).where('isActive', '==', true).get();
    report.ops.firestoreReads += Math.max(snap.size, 1);
    for (const doc of snap.docs) {
      const data = doc.data();
      if (data.isMock === true) continue;
      p.liveListings++;
      if (eligible(data.providerUid)) continue;
      p.ineligibleLiveListings++;
      if (!args.deactivateListings) continue;
      report.ops.firestoreWrites++;
      if (args.apply) {
        try { await doc.ref.update({ isActive: false, deactivatedBySystem: true }); p.listingsDeactivated++; } catch (e) { recordError(report, 'listings', e); }
      }
    }
  }
  const apps = await db.collectionGroup('applications').where('status', '==', 'pending').get();
  report.ops.firestoreReads += Math.max(apps.size, 1);
  for (const doc of apps.docs) {
    const uid = doc.data().providerUid;
    if (uid && profiles.has(uid) && profiles.get(uid).isMock !== true && !eligible(uid)) p.pendingOffersFromIneligible++;
  }
  const bookings = await db.collection('booking_requests').where('status', 'in', ['pending', 'accepted']).get();
  report.ops.firestoreReads += Math.max(bookings.size, 1);
  for (const doc of bookings.docs) {
    const b = doc.data();
    if (b.isMock === true) continue;
    p.openBookings++;
    if (!eligible(b.providerUid)) p.openBookingsWithIneligibleProvider++;
  }
}

async function run(argv = process.argv.slice(2), { now = Date.now() } = {}) {
  const args = parseArgs(argv);
  if (!admin.apps.length) admin.initializeApp({ projectId: args.project });
  const db = admin.firestore();
  const report = {
    mode: args.apply ? 'APPLY' : 'DRY RUN', project: args.project,
    deactivateIneligibleListings: args.deactivateListings,
    users: {
      scanned: 0, demoProfiles: 0, withoutAuthAccount: 0,
      alreadyExempt: 0, emailAlreadyVerified: 0, toExempt: 0, exempted: 0,
      restricted: 0, restrictedAdmins: 0, legacyRestrictionsToMigrate: 0, legacyRestrictionsMigrated: 0,
      providers: 0, eligibleProviders: 0, unverifiedProviders: 0,
    },
    providerActivity: {
      liveListings: 0, ineligibleLiveListings: 0, listingsDeactivated: 0,
      pendingOffersFromIneligible: 0, openBookings: 0, openBookingsWithIneligibleProvider: 0,
    },
    ops: { firestoreReads: 0, firestoreWrites: 0, authLookups: 0 },
    errors: 0, errorCodes: {},
  };
  // Storage isn't touched; the guard needs a bucket object only to patch prototypes.
  const restore = args.apply ? () => {} : installWriteGuard(db, admin.storage().bucket(`${args.project}.firebasestorage.app`));
  try {
    const profiles = await migrateUsers(db, args, report, now);
    await auditProviderActivity(db, args, report, profiles, now);
  } finally {
    restore();
  }
  return report;
}

module.exports = { run };

if (require.main === module) {
  run().then((r) => { console.log(JSON.stringify(r, null, 2)); process.exit(r.errors ? 2 : 0); })
    .catch((e) => { console.error('Migration failed:', (e && (e.code || e.name)) || 'unknown'); process.exit(1); });
}
