// ─────────────────────────────────────────────────────────────────────────────
//  Abuse & cost controls (Phase B)
//
//  Shared by every callable and by the Lost & Found matching trigger:
//    • checkAppCheck   — App Check, in a mode switchable without a redeploy
//    • consumeQuota    — per-user daily/minute limits + a global daily Gemini
//                        budget, enforced in one Firestore transaction
//    • geminiKey       — the Gemini key, from Secret Manager only
//    • isAllowedImageUrl — only our own Lost & Found Storage images are ever
//                        downloaded and sent to Gemini
//
//  Server-only data (no client access — there are no rules for these paths):
//    system/security            operator switches, changed only from the
//                               Firebase console / Admin SDK, cached 60s:
//                                 appCheckMode: 'off' | 'monitor' | 'enforce'
//                                 aiEnabled:    false = AI kill switch
//                                 aiDailyUnits: global Gemini budget per day
//                                               (0..MAX_GLOBAL_UNITS_PER_DAY)
//    usage_limits/{uid}__{day}  per-user counters, one doc per UTC day
//    usage_limits/_global__{day} global Gemini units for that UTC day
//    usage_limits/claim__{key}  one-time claims (e.g. one auto-match per post)
//  All usage docs carry `expireAt` so a Firestore TTL policy can delete them.
// ─────────────────────────────────────────────────────────────────────────────

const functions = require('firebase-functions');
const admin = require('firebase-admin');

/**
 * Per-operation limits. `perDay` and `perMinute` apply to each user;
 * `units` is what one call costs against the global daily Gemini budget
 * (0 = the operation doesn't call Gemini). A matching run is ~8 Gemini
 * comparisons plus embeddings, hence 10 units.
 */
const LIMITS = {
  compareLostFoundPair:      { perDay: 20,  perMinute: 5,  units: 1 },
  rerunLostFoundMatching:    { perDay: 3,   perMinute: 1,  units: 10 },
  lostFoundAutoMatch:        { perDay: 5,   perMinute: 3,  units: 10 },
  triageReport:              { perDay: 300, perMinute: 30, units: 1 },
  checkProviderAvailability: { perDay: 300, perMinute: 30, units: 0 },
  acceptServiceApplication:  { perDay: 100, perMinute: 10, units: 0 },
  setUserRole:               { perDay: 100, perMinute: 20, units: 0 },
  seedMockAdmins:            { perDay: 20,  perMinute: 5,  units: 0 },
};

/**
 * Daily ceiling on Gemini units across ALL users — the cost circuit breaker.
 * The default applies when system/security.aiDailyUnits isn't set; operators
 * can lower it (down to 0) or raise it, but never above the hard maximum,
 * without a redeploy.
 */
const DEFAULT_GLOBAL_UNITS_PER_DAY = 500;
const MAX_GLOBAL_UNITS_PER_DAY = 2000;

/** Secret Manager secret holding the Gemini API key (never a plain env var). */
const GEMINI_SECRET = 'GEMINI_API_KEY';

const APP_CHECK_MODES = ['off', 'monitor', 'enforce'];
const DEFAULT_CONFIG = Object.freeze({
  appCheckMode: 'monitor',
  aiEnabled: true,
  aiDailyUnits: DEFAULT_GLOBAL_UNITS_PER_DAY,
});
const CONFIG_CACHE_MS = 60_000;
/** One-time claims outlive any trigger redelivery window. */
const CLAIM_TTL_MS = 7 * 86_400_000;

function exhausted(reason, op) {
  return new functions.https.HttpsError(
    'resource-exhausted',
    reason === 'global'
      ? 'The AI service has reached its daily capacity. Please try again tomorrow.'
      : 'Usage limit reached for this action. Please try again later.',
    { reason, op }
  );
}

/**
 * Records one use of [op] by [uid] and throws `resource-exhausted` if that
 * would exceed the user's daily or per-minute limit, or the global daily
 * Gemini budget. The check and the increment happen in one transaction, so
 * concurrent calls can never over-spend a limit. Usage is charged before the
 * expensive work runs and is not refunded on failure, so forcing errors can't
 * be used to get free calls. AI operations are refused outright
 * (`failed-precondition`, reason 'ai_disabled') while the AI kill switch is on.
 *
 * With [idempotencyKey], the first call for that key is charged and returns
 * `{ duplicate: false }`; every later call — a redelivered trigger event, or
 * one racing the first — is not charged and returns `{ duplicate: true }`,
 * so the caller can skip the work.
 */
async function consumeQuota(uid, op, now = Date.now(), { idempotencyKey } = {}) {
  const limit = LIMITS[op];
  if (!limit) throw new Error(`No limit configured for ${op}`);
  if (!uid) throw new functions.https.HttpsError('unauthenticated', 'Sign in required.');

  const config = limit.units > 0 ? await securityConfig() : DEFAULT_CONFIG;
  if (limit.units > 0 && !config.aiEnabled) {
    throw new functions.https.HttpsError(
      'failed-precondition', 'The AI service is temporarily disabled.', { reason: 'ai_disabled' });
  }

  const db = admin.firestore();
  const day = new Date(now).toISOString().slice(0, 10);
  const minute = Math.floor(now / 60_000);
  const expireAt = admin.firestore.Timestamp.fromMillis(now + 2 * 86_400_000);
  const userRef = db.collection('usage_limits').doc(`${uid}__${day}`);
  const globalRef = db.collection('usage_limits').doc(`_global__${day}`);
  const claimRef = idempotencyKey ? db.collection('usage_limits').doc(`claim__${idempotencyKey}`) : null;

  let duplicate = false;
  await db.runTransaction(async (tx) => {
    duplicate = false;
    const refs = [userRef];
    if (limit.units > 0) refs.push(globalRef);
    if (claimRef) refs.push(claimRef);
    const snaps = await tx.getAll(...refs);
    const userSnap = snaps[0];
    const globalSnap = limit.units > 0 ? snaps[1] : null;
    const claimSnap = claimRef ? snaps[snaps.length - 1] : null;

    if (claimSnap && claimSnap.exists) {
      duplicate = true;
      return;
    }

    const state = userSnap.data()?.ops?.[op] || {};
    const usedToday = state.count || 0;
    const usedThisMinute = state.minute === minute ? (state.minuteCount || 0) : 0;
    if (usedToday >= limit.perDay) throw exhausted('user_daily', op);
    if (usedThisMinute >= limit.perMinute) throw exhausted('user_burst', op);

    if (limit.units > 0) {
      const globalUsed = globalSnap.data()?.units || 0;
      if (globalUsed + limit.units > config.aiDailyUnits) throw exhausted('global', op);
      tx.set(globalRef, { day, units: globalUsed + limit.units, expireAt }, { merge: true });
    }
    tx.set(userRef, {
      day,
      expireAt,
      ops: { [op]: { count: usedToday + 1, minute, minuteCount: usedThisMinute + 1 } },
    }, { merge: true });
    if (claimRef) {
      tx.set(claimRef, { op, uid, expireAt: admin.firestore.Timestamp.fromMillis(now + CLAIM_TTL_MS) });
    }
  });
  return { duplicate };
}

let cachedConfig = null;
let cachedAt = 0;

/**
 * Operator switches from system/security, validated and cached for a minute.
 * If the doc can't be read, the last known config is kept (so an outage never
 * relaxes 'enforce' or re-enables a disabled AI); defaults apply only before
 * the first successful read.
 */
async function securityConfig() {
  if (cachedConfig && Date.now() - cachedAt < CONFIG_CACHE_MS) return cachedConfig;
  try {
    const snap = await admin.firestore().collection('system').doc('security').get();
    const d = snap.data() || {};
    const units = Number.isInteger(d.aiDailyUnits) && d.aiDailyUnits >= 0
      ? Math.min(d.aiDailyUnits, MAX_GLOBAL_UNITS_PER_DAY)
      : DEFAULT_CONFIG.aiDailyUnits;
    cachedConfig = {
      appCheckMode: APP_CHECK_MODES.includes(d.appCheckMode) ? d.appCheckMode : DEFAULT_CONFIG.appCheckMode,
      aiEnabled: d.aiEnabled !== false,
      aiDailyUnits: units,
    };
  } catch (err) {
    console.error('[Security] could not read system/security:', err.message);
    cachedConfig = cachedConfig || DEFAULT_CONFIG;
  }
  cachedAt = Date.now();
  return cachedConfig;
}

/**
 * Callables only. `context.app` is set when the request carried a valid App
 * Check token. In 'monitor' mode a missing/invalid token is logged and the
 * call proceeds; in 'enforce' mode it's rejected. Switching modes is a write
 * to system/security — no redeploy, and instantly reversible.
 */
async function checkAppCheck(context, fn) {
  if (context.app) return;
  const mode = (await securityConfig()).appCheckMode;
  if (mode === 'off') return;
  console.warn(JSON.stringify({ event: 'app_check_missing', fn, mode }));
  if (mode === 'enforce') {
    throw new functions.https.HttpsError(
      'failed-precondition',
      'This request could not be verified as coming from the PetPal app.',
      { reason: 'app_check' }
    );
  }
}

/** The Gemini API key from Secret Manager, or a clear error if it isn't configured. */
function geminiKey() {
  const key = process.env[GEMINI_SECRET];
  if (!key) {
    throw new functions.https.HttpsError(
      'failed-precondition', 'The AI service is not configured.', { reason: 'ai_not_configured' });
  }
  return key;
}

/** Request headers for the Gemini REST API — the key goes in a header, never the URL. */
function geminiHeaders(key) {
  return { 'Content-Type': 'application/json', 'x-goog-api-key': key };
}

function storageBucket() {
  try {
    return JSON.parse(process.env.FIREBASE_CONFIG || '{}').storageBucket || 'petpal-platform.firebasestorage.app';
  } catch (_) {
    return 'petpal-platform.firebasestorage.app';
  }
}

/**
 * True only for an https Firebase Storage download URL of a Lost & Found
 * image in this project's bucket. Post imageUrl fields are client-written, so
 * without this the functions would download (and pay to send to Gemini)
 * whatever URL a user put there.
 */
function isAllowedImageUrl(url) {
  if (typeof url !== 'string' || url.length > 2048) return false;
  try {
    const u = new URL(url);
    return u.protocol === 'https:' &&
      u.hostname === 'firebasestorage.googleapis.com' &&
      u.pathname.startsWith(`/v0/b/${storageBucket()}/o/lost_found%2F`);
  } catch (_) {
    return false;
  }
}

/** A Firestore document id supplied by a client: non-empty, bounded, no path separators. */
function isValidDocId(id) {
  return typeof id === 'string' && id.length > 0 && id.length <= 128 && !id.includes('/');
}

module.exports = {
  LIMITS,
  DEFAULT_GLOBAL_UNITS_PER_DAY,
  MAX_GLOBAL_UNITS_PER_DAY,
  GEMINI_SECRET,
  consumeQuota,
  checkAppCheck,
  geminiKey,
  geminiHeaders,
  isAllowedImageUrl,
  isValidDocId,
  // Tests only: forget the cached system/security config.
  _resetConfigCache: () => { cachedConfig = null; cachedAt = 0; },
};
