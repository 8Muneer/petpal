# Building and releasing PetPal

Developer guide for builds, signing, environments and CI. Publishing to Google
Play or the App Store is a separate, explicit owner decision. Nothing in this
repository publishes, deploys or uploads automatically.

## Environments

The backend is chosen at build time with `--dart-define=PETPAL_ENV=<name>`:

| `PETPAL_ENV` | Backend | Use |
|---|---|---|
| `production` (default) | Firebase project `petpal-platform` | Tester and store builds |
| `emulator` | Local Firebase Emulator Suite, project id `demo-petpal` | Development and manual QA with fake data |
| `staging` | Reserved: no staging project exists yet | The app refuses to start, so a build can't silently use production |

Emulator builds switch to the `demo-petpal` project id, which has no real
backend. Even if the emulators aren't reachable, the app can't read or write
production data. Run the emulators, then the app (debug or profile build only;
release builds block plain-HTTP traffic):

```bash
firebase emulators:start --project demo-petpal --only auth,firestore,storage,functions
flutter run --dart-define=PETPAL_ENV=emulator                       # Android emulator: host 10.0.2.2
flutter run --dart-define=PETPAL_ENV=emulator --dart-define=PETPAL_EMULATOR_HOST=192.168.1.20   # physical device
```

App Check isn't activated in emulator builds.

## Automated tests

Use **Node 22 LTS**, the Cloud Functions runtime (`functions/package.json`
engines). On other versions, an npm install can silently skip optional
dependency subtrees that declare `engines` ranges excluding that version, such
as firebase-admin's Firestore client. `functions/.npmrc` sets
`engine-strict=true`, so npm refuses to install on another version, and
`npm test` starts with `test/dependencies.test.js`, which checks the installed
tree. `.nvmrc` pins the same version for nvm, fnm and similar tools
(`nvm use`).

firebase-admin 14 declares Node 22 support, but its newest Realtime Database
packages (`@firebase/database-compat` 2.1.8 and later) require Node 24.12.
`functions/package.json` `overrides` pins the last Node 22 release (2.1.7,
inside firebase-admin's own range) and `test/dependencies.test.js` fails if any
installed package stops supporting the running Node version. Remove the
override when the functions move to Node 24.

### Event ledger (`system_events`)

Since Phase F-3, Cloud Functions record processed events, push leases, job
leases and short-lived AI results in the server-only `system_events`
collection (see `functions/idempotency.js`). Every record has an `expireAt`
field (10 days; AI results 10 minutes), and `trustMaintenance` deletes up to
400 expired records per hourly run. A Firestore TTL policy on
`system_events.expireAt` would make this automatic; enabling it is a production
change that needs the owner's approval.

Known limits of notification delivery:

- **Push (FCM) is at least once.** A push is sent under a lease. If a function
  instance dies after FCM accepted the message but before the lease is
  recorded as finished, a later delivery of the same event sends it again.
  Message pushes use the message id as the Android `tag` and the iOS
  `apns-collapse-id`, so a repeat replaces the first notification on the
  device instead of adding a second. On a device where the user has already
  dismissed the first one, the repeat still shows.
- **Triggers don't retry (`retry: false`).** If a delivery fails, that event's
  push or in-app notification is not sent. Retrying failed deliveries would
  need retry enabled, and that is a production change.
- **In-app notifications are created at most once per event** (deterministic
  ids), as long as the event's ledger record exists (10 days). After the user
  deletes a notification, a repeat delivery inside that window doesn't
  recreate it.
- **Ledger clean-up keeps up to about 9,600 records a day** (400 per hourly
  `trustMaintenance` run). A sustained higher event rate needs the TTL policy
  described above.

### Account deletion

All deletion paths run one clean-up (`functions/accounts.js`):

- the `deleteAccount` callable;
- the Auth-deletion trigger (`onAuthUserDeleted`, 1st gen);
- the prepared 2nd-gen trigger `functions/gen2/auth-user-deleted.js`. It is
  not exported, so it isn't deployed.
- hourly retries;
- reconciliation.

The clean-up is claimed per uid in a transaction. Before anything is deleted,
Firebase Auth must answer `user-not-found` for that uid. An Auth error deletes
nothing, and the job is retried later.

Bulk Admin SDK deletions (`auth.deleteUsers`) fire no Auth event. The hourly
`accountDeletionMaintenance` also checks 300 profiles per run against Auth. A
profile whose sign-in is missing is first marked `orphan_suspected`, and is
checked again an hour later.

The check is **report-only** unless `system/privacy.orphanCleanupEnabled` is
`true`. In report-only mode, confirmed orphans become `orphan_reported` and
nothing is deleted. Review them in `account_deletions` before you enable
clean-up; turning it on is a production data change. A real admin whose
sign-in is missing is never deleted automatically. The job is set to
`needs_attention`, the event is audited, and when no other admin is left the
no-admin alert is raised.

### Rating totals (`ratingSum`)

Since F-3, `onReviewWrite` keeps `ratingSum` next to `ratingAverage` and
`reviewCount`. Code from before F-3 doesn't update the field.

- **After a rollback to pre-F-3 code**, run
  `node scripts/rating-sum-reconcile.js --project <id>`. It is a read-only
  report of counts only. Then, with the owner's approval, run it again with
  `--apply --remove-rating-sum`.
- **Before deploying F-3 code again**, run the report a second time. Remove
  the field if any provider is inconsistent. F-3 code then restarts the sum
  from `ratingAverage × reviewCount`.

The Firebase emulators need **Java 21 or newer**. Every emulator script starts
through `functions/scripts/with-java21.cjs`. It sets `JAVA_HOME`/`PATH` for that
one command, using the first Java 21+ it finds in this order:

1. `PETPAL_JAVA_HOME`
2. the `java` on `PATH`
3. `JAVA_HOME`
4. Android Studio's bundled JBR

Machine settings stay unchanged, so an older default Java can stay first on
`PATH` for other tools. If no Java 21+ is found it stops with instructions. Set
`PETPAL_JAVA_VERBOSE=1` to see which runtime it picked. In CI, the job installs
Java 21, so the launcher uses the `java` already on `PATH`.

```bash
flutter analyze
flutter test
cd functions && npm test     # all Firestore/Storage rules and Cloud Functions suites, on the emulators
node scripts/ci/check-release-config.mjs
```

The emulator suites run under `firebase emulators:exec --project demo-petpal`.
`functions/test/_emulator-guard.cjs` stops any suite that isn't pointed at
local emulators with a `demo-` project id, so tests can't touch production
and need no Firebase login.

## Android release signing

Release builds are signed with the **upload key** from `android/key.properties`
(gitignored), which points at a keystore kept **outside** the repository:

```properties
storeFile=C:/secure/petpal/petpal-upload.jks
storePassword=<from your password manager>
keyAlias=upload
keyPassword=<from your password manager>
```

The same values can come from environment variables
(`PETPAL_UPLOAD_STORE_FILE`, `PETPAL_UPLOAD_STORE_PASSWORD`,
`PETPAL_UPLOAD_KEY_ALIAS`, `PETPAL_UPLOAD_KEY_PASSWORD`).

- **No key configured:** release builds fall back to the debug key and the build prints a warning. These builds are for internal testers only.
- **Store builds:** always use strict mode, so a missing key fails the build instead of producing a debug-signed bundle:

```bash
flutter build appbundle --release -Ppetpal.requireReleaseSigning=true
# or: PETPAL_REQUIRE_RELEASE_SIGNING=true flutter build appbundle --release
```

Keystores, `key.properties`, `.p12`, `.p8`, `.pem` and provisioning profiles
are gitignored. CI also fails if any of them is ever tracked.

## Crash reporting

Firebase Crashlytics is integrated but **off**:
- The native SDKs start with collection disabled (`AndroidManifest.xml`, `Info.plist`).
- The app only enables it for release builds against production that were built with `--dart-define=PETPAL_CRASH_REPORTING=true`.

All errors go through `ErrorSanitizer` first. Only the error type, a redacted
message and the stack trace are reported. No user ids, emails, phone numbers,
URLs, tokens, document ids, quoted or Hebrew text, or widget trees.

## Production deploys (owner-approved only)

CI never deploys. An owner-approved production deploy runs from a developer machine,
using explicitly named functions in small batches. `scripts/deploy/infra-state.mjs`
guards every step.

1. **Before any Firebase CLI command**, take the baseline:
   `node scripts/deploy/infra-state.mjs snapshot --project petpal-platform --out before.json`.
   CLI dry runs are **not** read-only. With firebase-functions 5 or newer, firebase-tools
   15 and 16 enable the Firebase Extensions API during `deploy --dry-run`, and Google then
   adds service-agent IAM bindings (this happened on 2026-12-17).
2. Take a fresh Firestore export and check it before the first batch.
3. After each batch, take another snapshot and diff it against the baseline. List every
   function deployed so far:
   `node scripts/deploy/infra-state.mjs diff before.json after-N.json --expect-functions a,b,c`.
   A non-zero exit means stop. Any change not explicitly expected stops the rollout:
   - an enabled API, an IAM binding, a service account or key
   - a function's trigger, memory, timeout, instance limits, service account or secret binding
   - a schedule, time zone or job state
   - a secret version, bucket, notification, topic, Cloud Run service, Eventarc trigger or
     extension instance
   - billing

   Expected function version bumps, scheduler run bookkeeping, and the Storage bucket's
   notification re-registration (when a Storage-triggered function is deployed) are
   allowed.
4. Sections the operator's credentials cannot read are recorded as errors and still
   compared. Billing, App Check and Cloud Run need roles beyond Firebase admin.
   CI runs the diff rules offline (`scripts/deploy/infra-state.test.mjs`).

Redeploying a scheduled function restarts its "every N" cycle from the deploy time. The
next run is one interval after the deploy, so one hourly run is skipped. The
maintenance jobs re-scan everything on each run, so nothing is lost.

## CI

`.github/workflows/ci.yml` runs on pull requests, on pushes to `main`, and on
manual runs:
- the release-config guard
- the format check on changed Dart files
- `flutter analyze` and `flutter test`
- all emulator suites
- an Android App Bundle build
- `npm audit`

It has no deploy step and no cloud credentials. Production deployments are
done by hand, after approval, with explicitly named targets:

```bash
firebase deploy --only "functions:<name>,functions:<name>" --project petpal-platform
```

## Application identifier

The app id is still the placeholder `com.example.petpal`, which Google Play
doesn't accept. `scripts/release/change-app-id.mjs --to <id>` (dry run by
default) prepares the local part of the migration. Registering the new apps in
Firebase is a production change and waits for the owner's approval.
