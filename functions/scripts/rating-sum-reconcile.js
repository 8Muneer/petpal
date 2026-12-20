#!/usr/bin/env node
// ─────────────────────────────────────────────────────────────────────────────
//  F-3/F-4: provider rating aggregates (ratingSum) — report and repair.
//  NEVER run --apply against production without the owner's explicit
//  approval and a backup.
//
//    node scripts/rating-sum-reconcile.js --project <id>                       # report (default, read-only)
//    node scripts/rating-sum-reconcile.js --project <id> --apply --remove-rating-sum
//
//  Why: F-3's onReviewWrite keeps `ratingSum` next to ratingAverage and
//  reviewCount on users/{providerId}, so rating changes apply in any event
//  order. Code from before F-3 doesn't know the field. After a ROLLBACK to
//  that code, new reviews change ratingAverage/reviewCount but leave
//  ratingSum behind; rolling FORWARD again would then start from the stale
//  sum. Removing the field makes F-3 code restart from ratingAverage ×
//  reviewCount, exactly as for providers that never had it.
//
//  Procedure (also in the Phase F plan §15):
//    rollback:      redeploy the previous code; then run --remove-rating-sum
//                   (the stale field is harmless to old code, but removing it
//                   right away avoids forgetting it);
//    roll forward:  run the report; if it shows inconsistent providers, run
//                   --remove-rating-sum BEFORE deploying F-3 code again.
//
//  Report (always): providers scanned; with/without ratingSum; consistent
//  (|ratingSum − avg × count| ≤ 1e-6 × max(1, count)) vs inconsistent; and,
//  for information, how many providers' stored count differs from the
//  number of (non-demo) review documents about them. Counts only — no uids.
//
//  The dry run is read-only by construction (Phase C write guard). --apply
//  removes the field in a transaction that re-reads the profile, so a review
//  being applied at the same moment is never overwritten.
// ─────────────────────────────────────────────────────────────────────────────

const fb = require('../firebase');
const { installWriteGuard } = require('./phase-c-migrate');

function parseArgs(argv) {
  const args = { apply: false, project: null, removeRatingSum: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--apply') args.apply = true;
    else if (argv[i] === '--project') args.project = argv[++i];
    else if (argv[i] === '--remove-rating-sum') args.removeRatingSum = true;
    else throw new Error(`unknown argument: ${argv[i]}`);
  }
  if (!args.project) throw new Error('--project is required');
  if (args.apply && !args.removeRatingSum) throw new Error('--apply needs an action: --remove-rating-sum');
  return args;
}

const consistent = (p) => {
  const count = Number(p.reviewCount) || 0;
  const avg = Number(p.ratingAverage) || 0;
  return Math.abs(p.ratingSum - avg * count) <= 1e-6 * Math.max(1, count);
};

async function run(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  fb.initApp({ projectId: args.project });
  const db = fb.db();
  const report = {
    mode: args.apply ? 'APPLY' : 'DRY RUN', project: args.project, action: args.removeRatingSum ? 'remove-rating-sum' : 'report',
    providersScanned: 0, withRatingSum: 0, withoutRatingSum: 0, consistent: 0, inconsistent: 0,
    countDiffersFromReviewDocs: 0, removed: 0, skippedChangedMeanwhile: 0, errors: 0,
  };
  const restore = args.apply ? () => {} : installWriteGuard(db, fb.storage().bucket(`${args.project}.firebasestorage.app`));
  try {
    let cursor = null;
    for (;;) {
      let q = db.collection('users').where('role', '==', 'serviceProvider').orderBy(fb.FieldPath.documentId()).limit(300);
      if (cursor) q = q.startAfter(cursor);
      const snap = await q.get();
      if (snap.empty) break;
      for (const doc of snap.docs) {
        const p = doc.data() || {};
        report.providersScanned++;
        const reviews = await db.collection('reviews').where('providerId', '==', doc.id).count().get()
          .then((c) => c.data().count).catch(() => null);
        if (reviews !== null && reviews !== (Number(p.reviewCount) || 0)) report.countDiffersFromReviewDocs++;
        if (typeof p.ratingSum !== 'number') { report.withoutRatingSum++; continue; }
        report.withRatingSum++;
        if (consistent(p)) report.consistent++; else report.inconsistent++;
        if (!args.apply) continue;
        try {
          const removed = await db.runTransaction(async (tx) => {
            const cur = await tx.get(doc.ref);
            if (!cur.exists || typeof cur.data().ratingSum !== 'number') return false;
            tx.update(doc.ref, { ratingSum: fb.FieldValue.delete() });
            return true;
          });
          if (removed) report.removed++; else report.skippedChangedMeanwhile++;
        } catch (_) {
          report.errors++;
        }
      }
      if (snap.size < 300) break;
      cursor = snap.docs[snap.docs.length - 1];
    }
  } finally {
    restore();
  }
  return report;
}

module.exports = { run, parseArgs, consistent };

if (require.main === module) {
  run().then((r) => { console.log(JSON.stringify(r, null, 2)); process.exit(r.errors ? 2 : 0); })
    .catch((e) => { console.error('rating-sum-reconcile failed:', (e && (e.code || e.name || e.message)) || 'unknown'); process.exit(1); });
}
