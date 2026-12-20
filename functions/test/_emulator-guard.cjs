'use strict';
// Test isolation guard (Phase E). Every emulator suite loads this first.
//
// The suites must never reach a real Firebase project. They use the
// `demo-petpal` project id: Firebase "demo-" projects have no real backend, so
// even a misconfigured run can't read or write production data, and the
// emulators start without a Firebase login (used by CI). This guard also
// refuses to start if any *_EMULATOR_HOST variable points anywhere but this
// machine, or if none is set at all.
const PROJECT_ID = 'demo-petpal';
const HOST_VARS = ['FIRESTORE_EMULATOR_HOST', 'FIREBASE_AUTH_EMULATOR_HOST', 'FIREBASE_STORAGE_EMULATOR_HOST', 'STORAGE_EMULATOR_HOST'];
const LOCAL = /^(https?:\/\/)?(127\.0\.0\.1|localhost|\[::1\]|0\.0\.0\.0):\d+\/?$/;

function problems(env = process.env) {
  const out = [];
  const set = HOST_VARS.filter((k) => env[k]);
  if (set.length === 0) out.push('no *_EMULATOR_HOST variable is set (run through `firebase emulators:exec`)');
  for (const k of set) if (!LOCAL.test(env[k])) out.push(`${k} is not a local address`);
  for (const k of ['GCLOUD_PROJECT', 'GOOGLE_CLOUD_PROJECT']) {
    if (env[k] && !env[k].startsWith('demo-')) out.push(`${k} must be a demo- project id`);
  }
  if (env.FIREBASE_CONFIG) {
    try {
      const pid = JSON.parse(env.FIREBASE_CONFIG).projectId;
      if (pid && !pid.startsWith('demo-')) out.push('FIREBASE_CONFIG.projectId must be a demo- project id');
    } catch (_) { /* not JSON: firebase-functions-test reads it later and fails loudly */ }
  }
  return out;
}

function assertEmulatorOnly(env = process.env) {
  const found = problems(env);
  if (found.length) {
    console.error('[emulator-guard] refusing to run: ' + found.join('; '));
    process.exit(2);
  }
}

module.exports = { PROJECT_ID, problems, assertEmulatorOnly };
