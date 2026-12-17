#!/usr/bin/env node
// ─────────────────────────────────────────────────────────────────────────────
//  Phase D data migration (AUTH-1 + SAFE-1 + SAFE-2). NEVER run --apply
//  against production without the owner's explicit approval and a backup.
//
//    node scripts/phase-d-migrate.js --project <id>                       # dry run (default)
//    node scripts/phase-d-migrate.js --project <id> --apply --created-before <ISO time>
//    node scripts/phase-d-migrate.js --project <id> --apply --created-before <ISO> --deactivate-ineligible-listings
//
//  Rollout (see the Phase D rollout doc): run --apply BEFORE deploying the
//  Phase D rules with --created-before = now, then — right after the rules
//  are live — run it once more with --created-before = the moment the rules
//  deploy finished (the reconciliation pass). That second pass exempts the
//  few accounts that signed up between the two steps, and nobody later.
//
//  1. AUTH-1 — no lockout of existing accounts. Every real (non-demo) profile
//     whose Firebase Auth account was CREATED BEFORE the cutoff and whose
//     email is not verified gets `emailVerificationExempt: true` (server-only
//     field). Accounts created at/after the cutoff are never exempted — they
//     verify their email like every new account. --apply requires an explicit
//     cutoff (no default), so a late re-run can't exempt new sign-ups.
//  2. SAFE-1 — accounts an admin deactivated before Phase D (isActive ==
//     false, no `restriction`) are treated as bans by the new rules. They get
//     a `restriction` record (reasonCode 'other', by 'migration') and the
//     `restrictedUntil` claim, so Storage uploads are refused too. Each record
//     is written in a transaction that re-reads the profile: an account an
//     admin restored meanwhile is left alone, and the claim always mirrors
//     the profile as committed.
//  3. SAFE-2 — listings that are live while their provider isn't eligible
//     (not verified / restricted). Reported always; only switched off (with
//     `deactivatedBySystem`, so approval brings them back automatically) when
//     --deactivate-ineligible-listings is given — never silently. Pending
//     offers and open bookings with ineligible providers are reported, never
//     changed here.
//
//  DRY RUN is read-only by construction: every Firestore and Storage write
//  method throws during the run (Phase C write guard), and so do the Auth
//  write methods. Idempotent and resumable: each step checks current state,
//  so an interrupted run is simply run again. Writes are conditional on the
//  document not having changed since it was read (or done in a transaction),
//  so a concurrent profile update is never overwritten — that document is
//  counted under `skippedChangedMeanwhile` and picked up by the next run.
//  Output is aggregate counts only — no uids, names or emails.
// ─────────────────────────────────────────────────────────────────────────────

const admin = require('firebase-admin');
const { installWriteGuard } = require('./phase-c-migrate');
const trust = require('../trust');

function parseArgs(argv) {
  const args = { apply: false, project: null, deactivateListings: false, createdBefore: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--apply') args.apply = true;
    else if (argv[i] === '--project') args.project = argv[++i];
    else if (argv[i] === '--deactivate-ineligible-listings') args.deactivateListings = true;
    else if (argv[i] === '--created-before') {
      const t = Date.parse(argv[++i] || '');
      if (Number.isNaN(t)) throw new Error('--created-before needs an ISO date-time');
      args.createdBefore = t;
    } else throw new Error(`unknown argument: ${argv[i]}`);
  }
  if (!args.project) throw new Error('--project <id> is required');
  if (args.apply && args.createdBefore === null) {
    throw new Error('--apply requires --created-before <ISO time> (the email-exemption cutoff)');
  }
  return args;
}

/** Makes every Auth write throw for the duration of a dry run. */
function installAuthWriteGuard() {
  const auth = admin.auth();
  const names = ['setCustomUserClaims', 'updateUser', 'revokeRefreshTokens', 'deleteUser', 'deleteUsers',
    'createUser', 'importUsers'];
  const restores = [];
  for (const name of names) {
    // Methods may live on the prototype chain (BaseAuth); patch the instance.
    if (typeof auth[name] !== 'function') continue;
    const had = Object.prototype.hasOwnProperty.call(auth, name);
    const original = auth[name];
    auth[name] = function blockedAuthWrite() {
      throw Object.assign(new Error(`dry run: auth.${name} is disabled`), { code: 'dry_run_write_blocked' });
    };
    restores.push(() => { if (had) auth[name] = original; else delete auth[name]; });
  }
  return () => restores.reverse().forEach((r) => r());
}

function recordError(report, stage, err) {
  report.errors++;
  const code = (err && (err.code || err.name)) || 'unknown';
  report.errorCodes[`${stage}:${code}`] = (report.errorCodes[`${stage}:${code}`] || 0) + 1;
}

/** A write that lost to a concurrent change (precondition / transaction re-check). */
function isChangedMeanwhile(err) {
  return err && (err.code === 9 || err.code === 10 || err.code === 'failed-precondition' || err.code === 'aborted' ||
    err.code === 'changed_meanwhile');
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

const isTimestamp = (v) => v && typeof v.toMillis === 'function';

/** Malformed or contradictory restriction/exemption data on a profile (counted, never "fixed" blindly). */
function inspectProfile(data, m) {
  if (data.isActive !== undefined && typeof data.isActive !== 'boolean') m.isActiveNotBoolean++;
  if (data.suspendedUntil !== undefined && data.suspendedUntil !== null && !isTimestamp(data.suspendedUntil)) {
    m.suspendedUntilNotTimestamp++;
  }
  if (data.restriction && data.isActive !== false) m.restrictionRecordOnActiveAccount++;
  if (data.emailVerificationExempt !== undefined && typeof data.emailVerificationExempt !== 'boolean') m.exemptNotBoolean++;
  if (typeof data.role !== 'string' || !data.role) m.missingRole++;
}

async function migrateUsers(db, args, report, now) {
  const u = report.users;
  const cutoff = args.createdBefore === null ? now : args.createdBefore;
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
      inspectProfile(data, report.malformed);
      if (!authUser) u.withoutAuthAccount++;

      // 1. Email exemption (accounts created before the cutoff only).
      if (data.emailVerificationExempt === true) u.alreadyExempt++;
      else if (!authUser) u.notExemptedNoAuthAccount++;
      else if (authUser.emailVerified) u.emailAlreadyVerified++;
      else if (!(Date.parse(authUser.metadata.creationTime) < cutoff)) u.notExemptedCreatedAfterCutoff++;
      else {
        u.toExempt++;
        report.ops.expectedFirestoreWrites++;
        if (args.apply) {
          try {
            // Only if the profile is unchanged since it was read.
            await doc.ref.update({ emailVerificationExempt: true }, { lastUpdateTime: doc.updateTime });
            u.exempted++;
          } catch (e) {
            if (isChangedMeanwhile(e)) report.skippedChangedMeanwhile++; else recordError(report, 'exempt', e);
          }
        }
      }

      // 2. Legacy deactivations → restriction record + claim.
      const state = trust.restrictionState(data, now);
      if (data.role === 'admin' && state.restricted) u.restrictedAdmins++;
      if (state.restricted) {
        u.restricted++;
        const claim = authUser && authUser.customClaims ? authUser.customClaims.restrictedUntil : undefined;
        const needsRecord = !data.restriction;
        const needsClaim = !!authUser && claim !== trust.restrictionClaimFor(data, now);
        if (needsRecord || needsClaim) {
          u.legacyRestrictionsToMigrate++;
          if (needsRecord) report.ops.expectedFirestoreWrites++;
          if (needsClaim) report.ops.expectedAuthWrites++;
          if (args.apply) {
            try {
              if (needsRecord) {
                await db.runTransaction(async (tx) => {
                  const fresh = (await tx.get(doc.ref)).data();
                  const s = trust.restrictionState(fresh, now);
                  if (!fresh || !s.restricted || fresh.restriction) {
                    throw Object.assign(new Error('changed'), { code: 'changed_meanwhile' });
                  }
                  tx.update(doc.ref, {
                    suspendedUntil: isTimestamp(fresh.suspendedUntil) ? fresh.suspendedUntil : null,
                    restriction: { kind: s.kind, reasonCode: 'other', note: 'pre-Phase-D deactivation',
                      at: admin.firestore.Timestamp.fromMillis(now), by: 'migration' },
                  });
                });
              }
              // Mirrors the profile as committed, whatever happened meanwhile.
              if (authUser) await trust.syncRestrictionClaim(doc.id, now);
              u.legacyRestrictionsMigrated++;
            } catch (e) {
              if (isChangedMeanwhile(e)) {
                report.skippedChangedMeanwhile++;
                if (authUser) await trust.syncRestrictionClaim(doc.id, now).catch((e2) => recordError(report, 'claim', e2));
              } else recordError(report, 'restriction', e);
            }
          }
        }
      } else if (authUser && authUser.customClaims && typeof authUser.customClaims.restrictedUntil === 'number' &&
          authUser.customClaims.restrictedUntil * 1000 > now) {
        // A claim still restricting an account whose profile is active.
        report.malformed.staleRestrictionClaim++;
      }
      if (trust.isProviderRole(data.role)) {
        u.providers++;
        if (trust.isProviderEligible(data, now)) u.eligibleProviders++;
        else if (data.isVerified !== true) u.unverifiedProviders++;
        else u.otherwiseIneligibleProviders++;
      }
    }
    cursor = snap.docs[snap.docs.length - 1];
  }
  return profiles;
}

/**
 * Pending offers across all requests. Uses the collection-group index the
 * Phase D deploy adds; before that index exists (a dry run ahead of the
 * deploy) it falls back to reading each request's applications.
 */
async function pendingApplications(db, report) {
  try {
    const snap = await db.collectionGroup('applications').where('status', '==', 'pending').get();
    report.ops.firestoreReads += Math.max(snap.size, 1);
    return snap.docs;
  } catch (e) {
    if (e.code !== 9 && e.code !== 'failed-precondition') throw e;
    report.notes.pendingOffersScan = 'fallback (collection-group index not deployed yet)';
    const out = [];
    for (const parent of ['walk_requests', 'sitting_requests', 'service_requests']) {
      const reqs = await db.collection(parent).select().get();
      report.ops.firestoreReads += Math.max(reqs.size, 1);
      for (const r of reqs.docs) {
        const a = await r.ref.collection('applications').where('status', '==', 'pending').get();
        report.ops.firestoreReads += Math.max(a.size, 1);
        out.push(...a.docs);
      }
    }
    return out;
  }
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
      if (!data.providerUid || !profiles.has(data.providerUid)) report.malformed.listingWithoutProviderProfile++;
      if (eligible(data.providerUid)) continue;
      p.ineligibleLiveListings++;
      if (!args.deactivateListings) continue;
      report.ops.expectedFirestoreWrites++;
      if (args.apply) {
        try {
          await doc.ref.update({ isActive: false, deactivatedBySystem: true }, { lastUpdateTime: doc.updateTime });
          p.listingsDeactivated++;
        } catch (e) {
          if (isChangedMeanwhile(e)) report.skippedChangedMeanwhile++; else recordError(report, 'listings', e);
        }
      }
    }
  }
  const apps = await pendingApplications(db, report);
  for (const doc of apps) {
    const uid = doc.data().providerUid;
    if (!uid || !profiles.has(uid)) { report.malformed.offerWithoutProviderProfile++; continue; }
    if (profiles.get(uid).isMock !== true && !eligible(uid)) p.pendingOffersFromIneligible++;
  }
  const bookings = await db.collection('booking_requests').where('status', 'in', trust.OPEN_BOOKING_STATUSES).get();
  report.ops.firestoreReads += Math.max(bookings.size, 1);
  for (const doc of bookings.docs) {
    const b = doc.data();
    if (b.isMock === true) continue;
    p.openBookings++;
    if (!eligible(b.providerUid)) {
      p.openBookingsWithIneligibleProvider++;
      const action = trust.bookingWithdrawal(b, 'provider', 'migration_report_only', now);
      if (action && action.status === 'cancelled') p.ofWhichNotStarted++;
      else p.ofWhichUnderWayOrAwaitingConfirmation++;
    }
  }
}

async function run(argv = process.argv.slice(2), { now = Date.now() } = {}) {
  const args = parseArgs(argv);
  if (!admin.apps.length) admin.initializeApp({ projectId: args.project });
  const db = admin.firestore();
  const report = {
    mode: args.apply ? 'APPLY' : 'DRY RUN', project: args.project,
    emailExemptionCutoff: new Date(args.createdBefore === null ? now : args.createdBefore).toISOString(),
    deactivateIneligibleListings: args.deactivateListings,
    users: {
      scanned: 0, demoProfiles: 0, withoutAuthAccount: 0,
      alreadyExempt: 0, emailAlreadyVerified: 0, notExemptedNoAuthAccount: 0, notExemptedCreatedAfterCutoff: 0,
      toExempt: 0, exempted: 0,
      restricted: 0, restrictedAdmins: 0, legacyRestrictionsToMigrate: 0, legacyRestrictionsMigrated: 0,
      providers: 0, eligibleProviders: 0, unverifiedProviders: 0, otherwiseIneligibleProviders: 0,
    },
    providerActivity: {
      liveListings: 0, ineligibleLiveListings: 0, listingsDeactivated: 0,
      pendingOffersFromIneligible: 0, openBookings: 0, openBookingsWithIneligibleProvider: 0,
      ofWhichNotStarted: 0, ofWhichUnderWayOrAwaitingConfirmation: 0,
    },
    malformed: {
      isActiveNotBoolean: 0, suspendedUntilNotTimestamp: 0, restrictionRecordOnActiveAccount: 0,
      exemptNotBoolean: 0, missingRole: 0, staleRestrictionClaim: 0,
      listingWithoutProviderProfile: 0, offerWithoutProviderProfile: 0,
    },
    ops: { firestoreReads: 0, authLookups: 0, expectedFirestoreWrites: 0, expectedAuthWrites: 0 },
    skippedChangedMeanwhile: 0,
    notes: {},
    errors: 0, errorCodes: {},
  };
  // Storage isn't touched; the guard needs a bucket object only to patch prototypes.
  const restoreDb = args.apply ? () => {} : installWriteGuard(db, admin.storage().bucket(`${args.project}.firebasestorage.app`));
  const restoreAuth = args.apply ? () => {} : installAuthWriteGuard();
  try {
    const profiles = await migrateUsers(db, args, report, now);
    await auditProviderActivity(db, args, report, profiles, now);
  } finally {
    restoreAuth();
    restoreDb();
  }
  return report;
}

module.exports = { run, parseArgs };

if (require.main === module) {
  run().then((r) => { console.log(JSON.stringify(r, null, 2)); process.exit(r.errors ? 2 : 0); })
    .catch((e) => { console.error('Migration failed:', (e && (e.code || e.name || e.message)) || 'unknown'); process.exit(1); });
}
