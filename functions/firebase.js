'use strict';
// ─────────────────────────────────────────────────────────────────────────────
//  Single access point to the Firebase Admin SDK (modular entry points).
//
//  firebase-admin 14 removes the namespaced API (`admin.firestore()`,
//  `admin.firestore.FieldValue`, `admin.auth()`, ...). All function code goes
//  through this module instead, so the SDK surface PetPal depends on is in one
//  place. test/admin-modular.test.js fails if namespaced usage comes back.
//
//    const fb = require('./firebase');
//    fb.db().collection('users') ...      fb.FieldValue.serverTimestamp()
//    fb.auth().getUser(uid)                fb.Timestamp.fromDate(d)
//    fb.storage().bucket()                 fb.messaging().sendEachForMulticast(m)
//
//  Tests may replace a service with a fake through overrideForTests(). It only
//  works while the emulators are in use (FIRESTORE_EMULATOR_HOST is set), so a
//  production instance can never be pointed at a fake.
// ─────────────────────────────────────────────────────────────────────────────
const { initializeApp, getApps } = require('firebase-admin/app');
const { getFirestore, FieldValue, Timestamp, FieldPath } = require('firebase-admin/firestore');
const { getAuth } = require('firebase-admin/auth');
const { getStorage } = require('firebase-admin/storage');
const { getMessaging } = require('firebase-admin/messaging');

/** Initializes the default app once; later calls are no-ops. */
function initApp(options) {
  if (!getApps().length) initializeApp(options);
}

const overrides = new Map();
const SERVICES = ['db', 'auth', 'storage', 'messaging'];

function service(name, real) {
  return () => (overrides.has(name) ? overrides.get(name)() : real());
}

/**
 * Replaces a service for tests (emulator only). Pass `null` to restore it.
 * @param {'db'|'auth'|'storage'|'messaging'} name
 * @param {(() => object) | null} factory
 */
function overrideForTests(name, factory) {
  if (!process.env.FIRESTORE_EMULATOR_HOST) {
    throw new Error('overrideForTests is only available against the emulators');
  }
  if (!SERVICES.includes(name)) throw new Error(`unknown service ${name}`);
  if (factory === null) overrides.delete(name); else overrides.set(name, factory);
}

module.exports = {
  initApp,
  db: service('db', () => getFirestore()),
  auth: service('auth', () => getAuth()),
  storage: service('storage', () => getStorage()),
  messaging: service('messaging', () => getMessaging()),
  FieldValue,
  Timestamp,
  FieldPath,
  overrideForTests,
};
