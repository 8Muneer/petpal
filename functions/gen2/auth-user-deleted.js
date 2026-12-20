'use strict';
// F-4: PREPARED, NOT DEPLOYED. The 2nd-gen replacement for the 1st-gen
// onAuthUserDeleted trigger (index.js). It is deliberately not exported from
// index.js, so `firebase deploy` doesn't see it. The F-5 migration adds it to
// the exports under a NEW name (2nd-gen functions can't take over a 1st-gen
// name), runs both side by side, then retires the 1st-gen one; see
// docs/reviews/phase-f-plan.md §15.
//
// Both triggers call the same handler (accounts.handleAuthUserDeleted), whose
// clean-up is claimed in a transaction keyed by uid and re-confirms with Auth
// that the account is gone, so running both during the overlap deletes once.
//
// firebase-functions 7.4.1 marks identity.onUserDeleted @beta. It is delivered
// by Eventarc (event type google.firebase.auth.user.v2.deleted, trigger region
// "global"), at least once, retry off by default. Like the 1st-gen trigger it
// does NOT fire for bulk Admin SDK deletions (auth.deleteUsers); the hourly
// reconciliation in accountDeletionMaintenance covers those.

const { onUserDeleted } = require('firebase-functions/v2/identity');
const accounts = require('../accounts');

/** Same runtime limits as the 1st-gen trigger (index.js). */
const OPTIONS = { region: 'us-central1', timeoutSeconds: 540, memory: '512MiB', retry: false };

const authUserDeletedV2 = onUserDeleted(OPTIONS, (event) => {
  const user = event.data;
  return accounts.handleAuthUserDeleted(user && user.uid);
});

module.exports = { authUserDeletedV2, OPTIONS };
