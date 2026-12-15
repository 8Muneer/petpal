#!/usr/bin/env node
// ─────────────────────────────────────────────────────────────────────────────
//  Phase C data migration (SEC-1 + PRIV-2). NEVER run --apply against
//  production without the owner's explicit approval and a verified backup.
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
//  DRY RUN is read-only by construction: every Firestore and Storage write
//  method is replaced by one that throws for the duration of the run, so a
//  bug cannot write. It reports what --apply would change, malformed
//  records, blockers and operation counts (for cost).
//
//  Idempotent and resumable: re-running skips what's already migrated, and a
//  failed item is counted and skipped (exit code 2) so a re-run finishes it.
//  After --apply, a dry run is the integrity check: every "toMigrate" count
//  must be 0. Output is aggregate counts only — no personal data, ids or
//  paths. Uses Application Default Credentials, or the emulators when
//  FIRESTORE_EMULATOR_HOST / FIREBASE_STORAGE_EMULATOR_HOST are set.
// ─────────────────────────────────────────────────────────────────────────────

const admin = require('firebase-admin');
const { rewriteWithoutDownloadTokens } = require('../accounts');

const PRIVATE_FIELDS = ['email', 'phone', 'location', 'fcmTokens'];
const DAY = 86_400_000;
const RETENTION_DAYS = 30;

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

const inc = (obj, key, n = 1) => { obj[key] = (obj[key] || 0) + n; };

/** Push tokens worth keeping: non-empty strings only (malformed entries are dropped). */
function validTokens(value) {
  return Array.isArray(value) ? value.filter((t) => typeof t === 'string' && t.length > 0) : [];
}

/**
 * Makes every write method throw until the returned restore() is called.
 * Covers Firestore (documents, batches, transactions, bulk writer) and Cloud
 * Storage files (save, upload stream, delete, metadata, copy, move).
 */
function installWriteGuard(db, bucket) {
  const patched = [];
  const block = (proto, names, what) => {
    for (const name of names) {
      if (!proto || typeof proto[name] !== 'function') continue;
      const original = proto[name];
      proto[name] = function blockedWrite() {
        throw Object.assign(new Error(`dry run: ${what}.${name} is disabled`), { code: 'dry_run_write_blocked' });
      };
      patched.push(() => { proto[name] = original; });
    }
  };
  const docRef = db.collection('x').doc('y');
  block(Object.getPrototypeOf(docRef), ['set', 'update', 'delete', 'create'], 'DocumentReference');
  block(Object.getPrototypeOf(db.batch()), ['commit'], 'WriteBatch');
  block(Object.getPrototypeOf(db), ['runTransaction', 'recursiveDelete', 'bulkWriter'], 'Firestore');
  const file = bucket.file('x');
  block(Object.getPrototypeOf(file), ['save', 'createWriteStream', 'delete', 'setMetadata', 'copy', 'move', 'rename',
    'makePublic', 'makePrivate'], 'File');
  block(Object.getPrototypeOf(bucket), ['deleteFiles', 'upload', 'setMetadata'], 'Bucket');
  return () => patched.reverse().forEach((restore) => restore());
}

async function migrateUsers(db, apply, report) {
  const { FieldValue } = admin.firestore;
  const u = report.users;
  let cursor = null;
  for (;;) {
    let q = db.collection('users').orderBy(admin.firestore.FieldPath.documentId()).limit(300);
    if (cursor) q = q.startAfter(cursor);
    const snap = await q.get();
    report.ops.firestoreReads += Math.max(snap.size, 1);
    if (snap.empty) break;
    for (const doc of snap.docs) {
      u.scanned++;
      const data = doc.data();
      if (data.isMock === true) u.demoProfiles++;
      const present = PRIVATE_FIELDS.filter((f) => data[f] !== undefined);
      if (present.length === 0) continue;
      u.toMigrate++;
      for (const f of present) inc(u.publicFieldCounts, f);
      // Malformed legacy values (still moved as-is, except bad tokens which are dropped).
      for (const f of ['email', 'phone', 'location']) {
        if (data[f] !== undefined && data[f] !== null && typeof data[f] !== 'string') inc(u.malformed, `${f}NotString`);
      }
      if (data.fcmTokens !== undefined && !Array.isArray(data.fcmTokens)) inc(u.malformed, 'fcmTokensNotArray');
      if (Array.isArray(data.fcmTokens)) {
        const bad = data.fcmTokens.length - validTokens(data.fcmTokens).length;
        if (bad) inc(u.malformed, 'invalidTokenEntries', bad);
      }
      // What already exists in the private doc decides what will be copied.
      const accountRef = doc.ref.collection('private').doc('account');
      const accountSnap = await accountRef.get();
      report.ops.firestoreReads++;
      const account = accountSnap.exists ? accountSnap.data() : {};
      if (!accountSnap.exists) u.privateDocsToCreate++;
      for (const f of ['email', 'phone', 'location']) {
        if (data[f] === undefined) continue;
        if (f in account) {
          // Kept: the value saved in the new place wins over the public copy.
          inc(u.valuesKeptFromPrivateDoc, f);
          if (account[f] !== data[f]) inc(u.publicPrivateMismatch, f);
        } else {
          inc(u.valuesToCopy, f);
        }
      }
      u.publicFieldsToRemove += present.length;
      report.ops.firestoreWrites += 2; // private doc set + public doc update, one transaction

      if (!apply) continue;
      try {
        await db.runTransaction(async (tx) => {
          // Re-read both docs inside the transaction: the page above may be
          // stale, and a concurrent profile edit must win (the transaction
          // retries if either doc changes before it commits).
          const [fresh, accountNow] = await tx.getAll(doc.ref, accountRef);
          if (!fresh.exists) return;
          const pub = fresh.data();
          const acc = accountNow.exists ? accountNow.data() : {};
          const move = {};
          for (const f of ['email', 'phone', 'location']) {
            // Never overwrite a value (even null = "cleared") already saved in the new place.
            if (pub[f] !== undefined && !(f in acc)) move[f] = pub[f];
          }
          const tokens = validTokens(pub.fcmTokens);
          if (tokens.length) move.fcmTokens = FieldValue.arrayUnion(...tokens);
          if (Object.keys(move).length) tx.set(accountRef, move, { merge: true });
          const remove = {};
          for (const f of PRIVATE_FIELDS) if (pub[f] !== undefined) remove[f] = FieldValue.delete();
          if (Object.keys(remove).length) tx.update(doc.ref, remove);
        });
        u.migrated++;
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

async function fileExists(bucket, path, report) {
  if (!path) return false;
  report.ops.storageMetadataReads++;
  const [exists] = await bucket.file(path).exists();
  return exists;
}

const tsMillis = (t) => (t && t.toMillis ? t.toMillis() : null);

async function migrateVerificationRequests(db, bucket, apply, report, now) {
  const { FieldValue } = admin.firestore;
  const v = report.verification;
  const bucketName = bucket.name;
  const snap = await db.collection('verification_requests').get();
  report.ops.firestoreReads += Math.max(snap.size, 1);
  for (const doc of snap.docs) {
    v.scanned++;
    const r = doc.data();
    inc(v.byStatus, typeof r.status === 'string' ? r.status : 'missing');
    if (!r.userId) inc(v.malformed, 'missingUserId');
    if (r.documentsPurgedAt) v.alreadyPurged++;
    // Retention impact (informational): requests decided > 30 days ago whose
    // images the retention job would delete once it is switched on.
    const decided = tsMillis(r.resolvedAt);
    if (['approved', 'rejected'].includes(r.status) && !r.documentsPurgedAt && decided && now - decided > RETENTION_DAYS * DAY) {
      v.decidedOlderThanRetention++;
    }
    if (['approved', 'rejected'].includes(r.status) && !decided) inc(v.malformed, 'decidedWithoutResolvedAt');

    const urls = [r.idPhotoUrl, r.selfieUrl, ...(Array.isArray(r.documents) ? r.documents : [])]
      .filter((x) => typeof x === 'string' && x.startsWith('http'));
    if (!urls.length) continue;
    v.toMigrate++;
    for (const x of urls) if (!pathFromUrl(x, bucketName)) inc(v.blockers, 'urlNotInThisBucket');

    const docs = Array.isArray(r.documents) ? r.documents : [];
    let idPath = r.idPhotoPath || pathFromUrl(r.idPhotoUrl, bucketName) || pathFromUrl(docs[0], bucketName);
    let selfiePath = r.selfiePath || pathFromUrl(r.selfieUrl, bucketName) || pathFromUrl(docs[1], bucketName);
    // Prefer what the request records; fall back to the standard per-user
    // path only if that file really exists (older requests may have no selfie).
    if (!idPath && r.userId && !r.documentsPurgedAt && await fileExists(bucket, `id_photos/${r.userId}`, report)) {
      idPath = `id_photos/${r.userId}`;
    }
    if (!selfiePath && r.userId && !r.documentsPurgedAt && await fileExists(bucket, `selfie_photos/${r.userId}`, report)) {
      selfiePath = `selfie_photos/${r.userId}`;
    }
    for (const p of [idPath, selfiePath]) {
      if (p && !(await fileExists(bucket, p, report))) inc(v.malformed, 'referencedFileMissing');
    }
    if (!idPath && !selfiePath) v.withoutFiles++;
    report.ops.firestoreWrites++;

    if (!apply) continue;
    try {
      await doc.ref.update({
        ...(idPath ? { idPhotoPath: idPath } : {}),
        ...(selfiePath ? { selfiePath } : {}),
        idPhotoUrl: FieldValue.delete(),
        selfieUrl: FieldValue.delete(),
        documents: [idPath, selfiePath].filter(Boolean),
      });
      v.migrated++;
    } catch (err) {
      recordError(report, 'requests', err);
    }
  }
}

async function revokeDownloadTokens(db, bucket, apply, report) {
  const f = report.files;
  const requested = new Set((await db.collection('verification_requests').get()).docs
    .map((d) => d.data().userId).filter(Boolean));
  for (const prefix of ['id_photos/', 'selfie_photos/']) {
    const [files] = await bucket.getFiles({ prefix });
    report.ops.storageListCalls++;
    for (const file of files) {
      f.scanned++;
      try {
        const [meta] = await file.getMetadata();
        report.ops.storageMetadataReads++;
        const custom = meta.metadata || {};
        const owner = file.name.slice(prefix.length);
        if (!requested.has(owner)) f.withoutAnyRequest++;
        if (!custom.firebaseStorageDownloadTokens) {
          if (custom.tokensRevokedAt) f.alreadyRevoked++; else f.withoutTokens++;
          continue;
        }
        f.toRevoke++;
        f.bytesToRewrite += Number(meta.size || 0);
        report.ops.storageDownloads++;
        report.ops.storageUploads++;
        if (!apply) continue;
        if ((await rewriteWithoutDownloadTokens(file)) === 'revoked') f.revoked++;
      } catch (err) {
        recordError(report, 'tokens', err);
      }
    }
  }
}

async function run(argv = process.argv.slice(2), { now = Date.now() } = {}) {
  const args = parseArgs(argv);
  if (!admin.apps.length) admin.initializeApp({ projectId: args.project, storageBucket: args.bucket });
  const db = admin.firestore();
  const bucket = admin.storage().bucket(args.bucket);
  const report = {
    mode: args.apply ? 'APPLY' : 'DRY RUN', project: args.project,
    users: {
      scanned: 0, demoProfiles: 0, toMigrate: 0, migrated: 0, privateDocsToCreate: 0, publicFieldsToRemove: 0,
      publicFieldCounts: {}, valuesToCopy: {}, valuesKeptFromPrivateDoc: {}, publicPrivateMismatch: {}, malformed: {},
    },
    verification: {
      scanned: 0, byStatus: {}, toMigrate: 0, migrated: 0, withoutFiles: 0, alreadyPurged: 0,
      decidedOlderThanRetention: 0, malformed: {}, blockers: {},
    },
    files: { scanned: 0, toRevoke: 0, revoked: 0, alreadyRevoked: 0, withoutTokens: 0, withoutAnyRequest: 0, bytesToRewrite: 0 },
    ops: { firestoreReads: 0, firestoreWrites: 0, storageListCalls: 0, storageMetadataReads: 0, storageDownloads: 0, storageUploads: 0 },
    errors: 0, errorCodes: {},
  };
  const restore = args.apply ? () => {} : installWriteGuard(db, bucket);
  try {
    await migrateUsers(db, args.apply, report);
    await migrateVerificationRequests(db, bucket, args.apply, report, now);
    await revokeDownloadTokens(db, bucket, args.apply, report);
  } finally {
    restore();
  }
  // Flat aliases kept for scripts/tests written against the first version.
  Object.assign(report, {
    usersScanned: report.users.scanned, usersToMigrate: report.users.toMigrate, usersMigrated: report.users.migrated,
    requestsScanned: report.verification.scanned, requestsToMigrate: report.verification.toMigrate,
    requestsMigrated: report.verification.migrated, requestsWithoutFiles: report.verification.withoutFiles,
    verificationFilesScanned: report.files.scanned, tokensToRevoke: report.files.toRevoke, tokensRevoked: report.files.revoked,
  });
  return report;
}

module.exports = { run, pathFromUrl, installWriteGuard };

if (require.main === module) {
  run().then((r) => { console.log(JSON.stringify(r, null, 2)); process.exit(r.errors ? 2 : 0); })
    // Error code only: messages can contain document paths (user ids).
    .catch((e) => { console.error('Migration failed:', (e && (e.code || e.name)) || 'unknown'); process.exit(1); });
}
