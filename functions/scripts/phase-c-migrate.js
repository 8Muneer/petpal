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
//  Idempotent and resumable: re-running skips what's already migrated. Output
//  is counts only — no personal data is printed. Uses Application Default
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
      await db.runTransaction(async (tx) => {
        const account = (await tx.get(accountRef)).data() || {};
        const move = {};
        for (const f of ['email', 'phone', 'location']) {
          // Never overwrite a value the user has already saved in the new place.
          if (data[f] !== undefined && account[f] === undefined) move[f] = data[f];
        }
        if (Array.isArray(data.fcmTokens) && data.fcmTokens.length) {
          move.fcmTokens = FieldValue.arrayUnion(...data.fcmTokens);
        }
        if (Object.keys(move).length) tx.set(accountRef, move, { merge: true });
        const remove = {};
        for (const f of present) remove[f] = FieldValue.delete();
        tx.update(doc.ref, remove);
      });
      report.usersMigrated++;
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

async function migrateVerificationRequests(db, bucketName, apply, report) {
  const { FieldValue } = admin.firestore;
  const snap = await db.collection('verification_requests').get();
  for (const doc of snap.docs) {
    report.requestsScanned++;
    const r = doc.data();
    const hasUrls = r.idPhotoUrl || r.selfieUrl ||
      (Array.isArray(r.documents) && r.documents.some((x) => String(x).startsWith('http')));
    if (!hasUrls) continue;
    report.requestsToMigrate++;
    if (!apply) continue;
    const idPath = r.idPhotoPath || pathFromUrl(r.idPhotoUrl, bucketName) ||
      pathFromUrl((r.documents || [])[0], bucketName) || (r.documentsPurgedAt ? null : `id_photos/${r.userId}`);
    const selfiePath = r.selfiePath || pathFromUrl(r.selfieUrl, bucketName) ||
      pathFromUrl((r.documents || [])[1], bucketName) || null;
    await doc.ref.update({
      ...(idPath ? { idPhotoPath: idPath } : {}),
      ...(selfiePath ? { selfiePath } : {}),
      idPhotoUrl: FieldValue.delete(),
      selfieUrl: FieldValue.delete(),
      documents: [idPath, selfiePath].filter(Boolean),
    });
    report.requestsMigrated++;
  }
}

async function revokeDownloadTokens(bucket, apply, report) {
  for (const prefix of ['id_photos/', 'selfie_photos/']) {
    const [files] = await bucket.getFiles({ prefix });
    for (const file of files) {
      report.verificationFilesScanned++;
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
      await file.save(bytes, {
        resumable: false,
        metadata: {
          contentType: meta.contentType || 'image/jpeg',
          metadata: { tokensRevokedAt: new Date().toISOString() },
        },
      });
      report.tokensRevoked++;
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
    verificationFilesScanned: 0, tokensToRevoke: 0, tokensRevoked: 0,
  };
  await migrateUsers(db, args.apply, report);
  await migrateVerificationRequests(db, args.bucket, args.apply, report);
  await revokeDownloadTokens(admin.storage().bucket(args.bucket), args.apply, report);
  return report;
}

module.exports = { run, pathFromUrl };

if (require.main === module) {
  run().then((r) => { console.log(JSON.stringify(r, null, 2)); process.exit(0); })
    .catch((e) => { console.error('Migration failed:', e.message); process.exit(1); });
}
