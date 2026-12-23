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

### Administrator integrity

`functions/admins.js` decides who counts as an admin. An **available** admin has:

- a profile with `role: 'admin'` that is not demo data (`isMock`), not being
  deleted (`accountDeletion: 'pending'`), and not banned or suspended; and
- a Firebase sign-in that exists and is enabled.

Only available admins count when the app protects the last admin. This applies
to self-deletion (`deleteAccount` and its hourly retries), demotion
(`setUserRole`), the operator script `functions/scripts/restore-admin.js`, and
the audit and no-admin alert written when an admin's sign-in is deleted. An
admin profile whose sign-in was deleted outside the app, or was disabled, can
no longer make the last real admin look replaceable.

Every admin-only callable also checks that the **caller's** sign-in exists and
is enabled. An ID token stays valid for up to an hour after the account is
deleted or disabled, so the token alone is not enough. Only accounts with an
active sign-in can be made admins (`target_no_sign_in`). Demoting an orphaned
admin profile is allowed; its audit entry notes that there was no token to
update (`claimSkipped: 'no_sign_in'`).

The checks **fail closed**. If Firebase Auth can't be asked, or gives an
incomplete answer, the change is refused with `admin_check_unavailable` and
nothing is written. The app tells the user to try again. A non-admin's account
deletion doesn't need the check and isn't blocked by an Auth outage. The audit
written after an admin's sign-in is deleted is the one exception: the deletion
has already happened, so it falls back to counting profiles and records
`remainingVerifiedWithAuth: false`.

Concurrency: the check reads every admin profile inside the same Firestore
transaction as the write. Two admins demoting or deleting each other at the
same moment conflict, so one retries, sees one admin left, and is refused. Auth
state is read through the Auth API and is **not** part of the transaction. An
admin's sign-in deleted or disabled in the Firebase console during that short
window isn't seen. The hourly checks and the no-admin alert cover that case.

Limits of direct Firebase Auth deletion (outside the app):

- Firebase Auth can delete a sign-in directly: the client SDK's
  `user.delete()`, the Firebase console, or the Admin SDK. No server check runs
  first, so the last admin's sign-in can be removed this way. The app itself
  never calls `user.delete()`; account deletion goes through `deleteAccount`.
  Nothing can block the console or the Admin SDK.
- After a single deletion, `onAuthUserDeleted` audits it
  (`admin_signin_deleted`), raises the no-admin alert if no available admin is
  left, and then removes the account's data, including the profile.
- Bulk Admin SDK deletions (`deleteUsers`) fire no event. The hourly
  admin-session sweep (below) finds them: it audits the removal and raises the
  no-admin alert if no available admin is left. This doesn't depend on orphan
  reconciliation, which stays report-only: the profile is only marked
  `orphan_suspected`, then `orphan_reported`, and is never deleted unless
  `system/privacy.orphanCleanupEnabled` is set.

### Administrator session revocation (F-5.2)

An ID token stays valid for up to an hour after the account is deleted or
disabled, and Firestore and Storage rules can't see that. A server-written
marker closes the gap:

- `admin_revocations/{uid}` = `{ revokedAtSeconds, state, reason, updatedAt }`.
  Only the Admin SDK writes it. Every client is refused read and write, admins
  included.
- `firestore.rules` `isAdmin()` additionally requires no marker, or
  `request.auth.token.auth_time > revokedAtSeconds`. Tokens from a sign-in at
  or before the revocation lose admin powers; ordinary user rights stay.
  - A malformed marker, or a token without `auth_time`, fails closed for admin
    powers only.
  - A new sign-in after re-enabling restores admin powers. Refreshing the
    token doesn't: it keeps the old `auth_time`. Revocation also revokes the
    refresh tokens, so the app has to sign in again.
- `storage.crossservice.rules` `poi_images` writes need the `role` claim, the
  profile still saying `admin`, and the same marker check. That reads two
  Firestore documents, the Storage rules limit, so don't add a third read to
  this rule.
- Who writes markers:
  - `reportAdminAuthDeletion` (the deletion trigger, its retries and
    reconciliation): seconds after a single deletion;
  - the hourly sweep in `accountDeletionMaintenance`: an admin whose sign-in
    became disabled or missing is revoked and audited
    (`admin_signin_disabled` / `admin_signin_deleted`). When it's active again
    the marker is relabelled, and the revocation time is kept;
  - `functions/scripts/revoke-admin-session.js` for the owner: immediate. It
    is dry-run by default, `--apply` needs the email, `--disable` also disables
    the sign-in, and it refuses to disable the last available admin.
- If Auth can't be asked, the sweep writes nothing and raises no alert; the
  next run retries. A marker never grants anything, so every failure leaves
  access the same or narrower.
- `functions/scripts/check-admin-sessions.js` is a read-only lockout check.
  Exit 4 means an available admin's newest session would be refused (they must
  sign in again). Run it before any rules change and after each sweep during
  a rollout.

How fast a removed admin loses privileged access through an existing session:

| How the admin is removed | Admin callables | Firestore rules | Storage `poi_images` | Audit and no-admin alert |
|---|---|---|---|---|
| Deletes own account in the app (`deleteAccount`) | at once | at once (profile removed first) | at once (profile check) | not needed (the last admin is refused) |
| Demoted (`setUserRole`) | at once | at once | at once (profile check) | `admin_audit` entry at once |
| Suspended or banned (legacy data only; admins can't be restricted in the app) | at once | at once | at once | n/a |
| Sign-in deleted on its own (console, Admin SDK `deleteUser`, client `user.delete()`) | at once | seconds (deletion trigger) | seconds | seconds |
| **Bulk deletion** (`deleteUsers`, no event) | at once | **next hourly sweep, up to 60 min** | up to 60 min | next hourly sweep |
| **Disabled in the console or Admin SDK** | at once | **next hourly sweep, up to 60 min** | up to 60 min | next hourly sweep |
| `revoke-admin-session.js` (with or without `--disable`) | at once | at once | at once | at once |

The token itself expires within an hour, so for the two bold rows the
remaining exposure is up to whichever comes first: the next sweep or the
token's expiry. If Auth is unavailable during the sweep, the next sweep
retries, and the token still expires. To remove an admin immediately, use the
script, not the console.

### Administrator recovery procedure

Use this when no available admin is left (the `system/alerts.noAdmin` alert, or
the check below shows 0), or when an admin must be added and nobody available
can do it in the app. It changes production data, so the project owner must
approve each use explicitly.

1. **Owner approval, in writing.** Record who will get admin rights, why, the
   account's uid, and the date. Keep it with the owner's records, not in this
   public repository.
2. **Verify the person, not the address.** The owner confirms the person's
   identity through a channel already known to the owner (in person, or a call
   to a number on record). The person then signs in to the app with their own,
   current account. The owner confirms in the Firebase console that the
   account's last sign-in happened just now and that its email is verified.
3. **Never** restore by searching for an email address, never revive an
   orphaned admin profile's uid, and never grant admin rights to an account
   just because it uses a former admin's email. Accounts get re-registered:
   one orphan's old address now belongs to a different person's
   service-provider account. A former admin who comes back gets admin rights on
   their *current* account, through this procedure.
4. **Dry run**:
   `node functions/scripts/restore-admin.js --project petpal-platform --uid <uid>`.
   Continue only if `eligible` is `true` and `refusal` is `null`. The script
   requires an existing, enabled, non-demo, unrestricted account with a
   verified email. `realAdmins` must be `0`; otherwise an available admin
   should do it in the app.
5. **Apply** with the account's email as a second, independent check (compared,
   never printed): add `--email <address> --apply`. This sets the role and the
   claim, clears the no-admin alert, and writes a `restore_admin` entry to
   `admin_audit`.
6. **Confirm.** The new admin signs out and in again (to receive the claim) and
   opens the admin screens. Check the `admin_audit` entry and that
   `system/alerts.noAdmin` is gone.
7. Leave orphaned admin profiles unchanged. Removing them is a separate
   decision with its own approval.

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

   Allowed for the expected functions only:
   - version bumps;
   - the `firebase-functions-hash` label, the source hash the CLI writes on every source
     deploy (any other label change still stops);
   - scheduler run bookkeeping;
   - the Storage bucket's notification re-registration, when a Storage-triggered
     function is deployed.
4. Sections that can't be read are recorded as errors and still compared. A disabled
   API (`SERVICE_DISABLED`, such as Cloud Run, Eventarc, App Check or Cloud Billing on
   this project) also returns 403, so a 403 is not proof of missing permissions.
   Every request has a timeout (`INFRA_STATE_TIMEOUT_MS`, default 20 s, 4 attempts).
   A filtered or stalled endpoint is recorded as `{error: 'timeout'}` instead of
   hanging, and is reported as a difference. Retake the snapshot from a network that
   reaches it.
5. Snapshots record `guardVersion`. Diffing snapshots from different guard versions is
   refused; retake the "before" snapshot. Version 2 (F-5.1) reports an event function's
   `retry` only when `failurePolicy.retry` is set. Version 1 reported any
   `failurePolicy`, including the empty one that means "no retries", as retry on.
   CI runs the guard tests offline (`scripts/deploy/infra-state.test.mjs`).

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
