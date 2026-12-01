#!/usr/bin/env node
// ─────────────────────────────────────────────────────────────────────────────
//  Phase C data migration (SEC-1 + PRIV-2). NEVER run against production
//  without the owner's explicit approval and a fresh backup.
//
//    node scripts/phase-c-migrate.js --project <id>            # dry run (default)
//    node scripts/phase-c-migrate.js --project <id> --apply    # make changes
//
//  1. users/{uid}: copies email/phone/location/fcmTokens into
//     users/{uid}/private/account (tokens are merged), then removes them from
//     the public profile.
//  2. verification_requests: replaces the permanent download URLs
//     (idPhotoUrl/selfieUrl/documents) with Storage paths.
//  3. Storage id_photos/* and selfie_photos/*: removes the download tokens, so
//     every previously issued URL stops working (authenticated reads by the
//     owner/admins, enforced by storage.rules, still work).
//
//  Idempotent and resumable: re-running skips what's already migrated, and a
//  failed item is counted and skipped (exit code 2) so a re-run finishes it.
//  After --apply, a dry run is the integrity check: every "toMigrate" count
//  must be 0. Output is counts only — no personal data, ids or paths. Uses Application Default
//  Credentials, or the emulators when FIRESTORE_EMULATOR_HOST /
//  FIREBASE_STORAGE_EMULATOR_HOST are set.
// ─────────────────────────────────────────────────────────────────────────────

const admin = require('firebase-admin');

const PRIVATE_FIELDS = ['email', 'phone', 'location', 'fcmTokens'];

function parseArgs(argv) {
  const args = { apply: false, project: null, bucket: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--apply') args.apply = true;
    else if (argv[i] === '--project') args.project = argv[++i];
    else if (argv[i] === '--bucket') args.bucket = argv[++i];
  }
  if (!args.project) throw new Error('--project <id> is required');
  args.bucket = args.bucket || `${args.project}.firebasestorage.app`;
  return args;
}

/** Counts a failure without printing anything that could identify a user. */
function recordError(report, stage, err) {
  report.errors++;
  const code = (err && (err.code || err.name)) || 'unknown';
  report.errorCodes[`${stage}:${code}`] = (report.errorCodes[`${stage}:${code}`] || 0) + 1;
}

/** Push tokens worth keeping: non-empty strings only (malformed entries are dropped). */
function validTokens(value) {
  return Array.isArray(value) ? value.filter((t) => typeof t === 'string' && t.length > 0) : [];
}

async function migrateUsers(db, apply, report) {
  const { FieldValue } = admin.firestore;
  let cursor = null;
  for (;;) {
    let q = db.collection('users').orderBy(admin.firestore.FieldPath.documentId()).limit(300);
    if (cursor) q = q.startAfter(cursor);
    const snap = await q.get();
    if (snap.empty) break;
    for (const doc of snap.docs) {
      report.usersScanned++;
      const data = doc.data();
      const present = PRIVATE_FIELDS.filter((f) => data[f] !== undefined);
      if (present.length === 0) continue;
      report.usersToMigrate++;
      if (!apply) continue;
      const accountRef = doc.ref.collection('private').doc('account');
      try {
        await db.runTransaction(async (tx) => {
          // Re-read both docs inside the transaction: the page above may be
          // stale, and a concurrent profile edit must win (the transaction
          // retries if either doc changes before it commits).
          const [fresh, accountSnap] = await tx.getAll(doc.ref, accountRef);
          if (!fresh.exists) return;
          const pub = fresh.data();
          const account = accountSnap.exists ? accountSnap.data() : {};
          const move = {};
          for (const f of ['email', 'phone', 'location']) {
            // Never overwrite a value (even null = "cleared") already saved in the new place.
            if (pub[f] !== undefined && !(f in account)) move[f] = pub[f];
          }
          const tokens = validTokens(pub.fcmTokens);
          if (tokens.length) move.fcmTokens = FieldValue.arrayUnion(...tokens);
          if (Object.keys(move).length) tx.set(accountRef, move, { merge: true });
          const remove = {};
          for (const f of PRIVATE_FIELDS) if (pub[f] !== undefined) remove[f] = FieldValue.delete();
          if (Object.keys(remove).length) tx.update(doc.ref, remove);
        });
        report.usersMigrated++;
      } catch (err) {
        recordError(report, 'users', err);
      }
    }
    cursor = snap.docs[snap.docs.length - 1];
  }
}

function pathFromUrl(url, bucketName) {
  if (typeof url !== 'string') return null;
  try {
    const u = new URL(url);
    const prefix = `/v0/b/${bucketName}/o/`;
    return u.pathname.startsWith(prefix) ? decodeURIComponent(u.pathname.slice(prefix.length)) : null;
  } catch (_) {
    return null;
  }
}

async function fileExists(bucket, path) {
  if (!path) return false;
  const [exists] = await bucket.file(path).exists();
  return exists;
}

async function migrateVerificationRequests(db, bucket, apply, report) {
  const { FieldValue } = admin.firestore;
  const bucketName = bucket.name;
  const snap = await db.collection('verification_requests').get();
  for (const doc of snap.docs) {
    report.requestsScanned++;
    const r = doc.data();
    const hasUrls = r.idPhotoUrl || r.selfieUrl ||
      (Array.isArray(r.documents) && r.documents.some((x) => String(x).startsWith('http')));
    if (!hasUrls) continue;
    report.requestsToMigrate++;
    if (!apply) continue;
    try {
      const docs = Array.isArray(r.documents) ? r.documents : [];
      // Prefer what the request itself records; fall back to the standard
      // per-user path only if that file really exists (older requests may
      // have no selfie at all).
      let idPath = r.idPhotoPath || pathFromUrl(r.idPhotoUrl, bucketName) || pathFromUrl(docs[0], bucketName);
      let selfiePath = r.selfiePath || pathFromUrl(r.selfieUrl, bucketName) || pathFromUrl(docs[1], bucketName);
      if (!idPath && r.userId && !r.documentsPurgedAt && await fileExists(bucket, `id_photos/${r.userId}`)) {
        idPath = `id_photos/${r.userId}`;
      }
      if (!selfiePath && r.userId && !r.documentsPurgedAt && await fileExists(bucket, `selfie_photos/${r.userId}`)) {
        selfiePath = `selfie_photos/${r.userId}`;
      }
      if (!idPath && !selfiePath) report.requestsWithoutFiles++;
      await doc.ref.update({
        ...(idPath ? { idPhotoPath: idPath } : {}),
        ...(selfiePath ? { selfiePath } : {}),
        idPhotoUrl: FieldValue.delete(),
        selfieUrl: FieldValue.delete(),
        documents: [idPath, selfiePath].filter(Boolean),
      });
      report.requestsMigrated++;
    } catch (err) {
      recordError(report, 'requests', err);
    }
  }
}

async function revokeDownloadTokens(bucket, apply, report) {
  for (const prefix of ['id_photos/', 'selfie_photos/']) {
    const [files] = await bucket.getFiles({ prefix });
    for (const file of files) {
      report.verificationFilesScanned++;
      try {
        const [meta] = await file.getMetadata();
        const custom = meta.metadata || {};
        if (custom.tokensRevokedAt || !custom.firebaseStorageDownloadTokens) continue;
        report.tokensToRevoke++;
        if (!apply) continue;
        // Rewrite the object with fresh metadata: same bytes, but the stored
        // download-token list is replaced, so every previously issued URL stops
        // working. (Metadata updates can't reliably remove tokens — the Firebase
        // Storage layer appends to the list.) The marker keeps re-runs idempotent.
        const [bytes] = await file.download();
        // Only replace the exact version that was read. If the user uploaded a
        // new photo in the meantime, skip it (counted; a re-run handles it)
        // instead of putting the old image back. The explicit check narrows the
        // window; the ifGenerationMatch precondition on save closes it on Cloud
        // Storage (the local emulator ignores preconditions).
        const [current] = await file.getMetadata();
        if (String(current.generation) !== String(meta.generation)) {
          const changed = new Error('file changed during rewrite');
          changed.code = 'changed_during_rewrite';
          throw changed;
        }
        await file.save(bytes, {
          resumable: false,
          preconditionOpts: { ifGenerationMatch: meta.generation },
          metadata: {
            contentType: meta.contentType || 'image/jpeg',
            metadata: { tokensRevokedAt: new Date().toISOString() },
          },
        });
        report.tokensRevoked++;
      } catch (err) {
        recordError(report, 'tokens', err);
      }
    }
  }
}

async function run(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (!admin.apps.length) admin.initializeApp({ projectId: args.project, storageBucket: args.bucket });
  const db = admin.firestore();
  const report = {
    mode: args.apply ? 'APPLY' : 'DRY RUN', project: args.project,
    usersScanned: 0, usersToMigrate: 0, usersMigrated: 0,
    requestsScanned: 0, requestsToMigrate: 0, requestsMigrated: 0,
    requestsWithoutFiles: 0,
    verificationFilesScanned: 0, tokensToRevoke: 0, tokensRevoked: 0,
    errors: 0, errorCodes: {},
  };
  const bucket = admin.storage().bucket(args.bucket);
  await migrateUsers(db, args.apply, report);
  await migrateVerificationRequests(db, bucket, args.apply, report);
  await revokeDownloadTokens(bucket, args.apply, report);
  return report;
}

module.exports = { run, pathFromUrl };

if (require.main === module) {
  run().then((r) => { console.log(JSON.stringify(r, null, 2)); process.exit(r.errors ? 2 : 0); })
    // Error code only: messages can contain document paths (user ids).
    .catch((e) => { console.error('Migration failed:', (e && (e.code || e.name)) || 'unknown'); process.exit(1); });
}
