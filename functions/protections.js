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
//    system/ai_circuit          circuit breaker state, written only here
//  All usage docs carry `expireAt` so a Firestore TTL policy can delete them.
// ─────────────────────────────────────────────────────────────────────────────

const functions = require('firebase-functions/v1');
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
  getVerificationImage:      { perDay: 400, perMinute: 40, units: 0 },
  seedMockAdmins:            { perDay: 20,  perMinute: 5,  units: 0 },
  deleteAccount:             { perDay: 5,   perMinute: 2,  units: 0 },
  // Phase D (trust & safety)
  setUserRestriction:        { perDay: 200, perMinute: 30, units: 0 },
  reviewVerification:        { perDay: 300, perMinute: 30, units: 0 },
  restoreModeratedContent:   { perDay: 300, perMinute: 30, units: 0 },
  submitProviderVerification:{ perDay: 5,   perMinute: 2,  units: 0 },
  // Charged by the onReportCreate / onSupportRequestCreate triggers: a user
  // over the limit gets the extra reports/requests closed automatically.
  submitReport:              { perDay: 20,  perMinute: 5,  units: 0 },
  supportRequest:            { perDay: 5,   perMinute: 2,  units: 0 },
};

/**
 * Daily ceiling on Gemini units across ALL users — the cost circuit breaker.
 * The default applies when system/security.aiDailyUnits isn't set; operators
 * can lower it (down to 0) or raise it, but never above the hard maximum,
 * without a redeploy.
 */
const DEFAULT_GLOBAL_UNITS_PER_DAY = 100;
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
    console.error('[Security] could not read system/security:', sanitize(err));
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

// ── AI circuit breaker ─────────────────────────────────────────────────────
//  When Gemini refuses because of billing (402) or configuration (401/403/404)
//  — failures that won't fix themselves within seconds — further calls would
//  only burn user quota and log noise. The breaker opens for a cooldown that
//  doubles on each repeated failure (15 min → 2 h max); while open, AI calls
//  are refused up front (no quota charged, no Gemini request). When the
//  cooldown ends the next call is let through as a probe: success closes the
//  breaker, failure re-opens it. Transient failures (429, 5xx, network) open
//  it for 1 minute only after 3 in a row. AI features stay enabled
//  throughout; nothing here is a manual switch.

const CIRCUIT_CACHE_MS = 10_000;
const PERSISTENT_COOLDOWN_MS = 15 * 60_000;
const MAX_COOLDOWN_MS = 2 * 60 * 60_000;
const TRANSIENT_COOLDOWN_MS = 60_000;
const TRANSIENT_THRESHOLD = 3;
const PERSISTENT_KINDS = ['billing', 'config'];

let cachedCircuit = null;
let circuitAt = 0;

function circuitRef() {
  return admin.firestore().collection('system').doc('ai_circuit');
}

async function readCircuit() {
  if (cachedCircuit && Date.now() - circuitAt < CIRCUIT_CACHE_MS) return cachedCircuit;
  try {
    const d = (await circuitRef().get()).data() || {};
    cachedCircuit = {
      openUntil: Number(d.openUntil) || 0,
      failures: Number(d.failures) || 0,
      transient: Number(d.transient) || 0,
      lastKind: typeof d.lastKind === 'string' ? d.lastKind : null,
    };
  } catch (err) {
    // Unreadable state never blocks AI on its own; quotas still bound cost.
    console.error('[AiCircuit] could not read state:', sanitize(err));
    cachedCircuit = cachedCircuit || { openUntil: 0, failures: 0, transient: 0, lastKind: null };
  }
  circuitAt = Date.now();
  return cachedCircuit;
}

function aiUnavailableError(kind) {
  return new functions.https.HttpsError(
    'unavailable', 'The AI service is temporarily unavailable.', { reason: 'ai_unavailable', kind: kind || 'unknown' });
}

/**
 * The up-front AI check, done before any download or charge: throws
 * `failed-precondition` (reason 'ai_disabled') while the operator kill switch
 * is on, and `unavailable` (reason 'ai_unavailable') while the breaker is open.
 */
async function assertAiAvailable(now = Date.now()) {
  if (!(await securityConfig()).aiEnabled) {
    throw new functions.https.HttpsError(
      'failed-precondition', 'The AI service is temporarily disabled.', { reason: 'ai_disabled' });
  }
  const c = await readCircuit();
  if (c.openUntil > now) throw aiUnavailableError(c.lastKind);
}

/** Records a Gemini failure of [kind] and opens the breaker when warranted. */
async function recordAiFailure(kind, now = Date.now()) {
  const persistent = PERSISTENT_KINDS.includes(kind);
  try {
    await admin.firestore().runTransaction(async (tx) => {
      const d = (await tx.get(circuitRef())).data() || {};
      const update = { lastKind: kind, updatedAt: now };
      if (persistent) {
        const failures = (Number(d.failures) || 0) + 1;
        update.failures = failures;
        update.transient = 0;
        update.openUntil = now + Math.min(PERSISTENT_COOLDOWN_MS * 2 ** (failures - 1), MAX_COOLDOWN_MS);
      } else {
        const transient = (Number(d.transient) || 0) + 1;
        update.transient = transient;
        if (transient >= TRANSIENT_THRESHOLD) update.openUntil = now + TRANSIENT_COOLDOWN_MS;
      }
      tx.set(circuitRef(), update, { merge: true });
    });
  } catch (err) {
    console.error('[AiCircuit] could not record failure:', sanitize(err));
  }
  cachedCircuit = null; // re-read on the next check
}

/** Closes the breaker after a successful call (writes only if it was tripped). */
async function recordAiSuccess() {
  const c = await readCircuit();
  if (!c.failures && !c.transient && !c.openUntil) return;
  try {
    await circuitRef().set({ openUntil: 0, failures: 0, transient: 0, lastKind: null, updatedAt: Date.now() }, { merge: true });
  } catch (err) {
    console.error('[AiCircuit] could not reset:', sanitize(err));
  }
  cachedCircuit = null;
}

/**
 * Makes any error or string safe to log: API keys, bearer/JWT tokens and
 * `key=` query values are redacted, and the text is truncated. Use for every
 * log line that includes text from an exception or an external response.
 */
function sanitize(value, max = 200) {
  let s;
  if (typeof value === 'string') s = value;
  else if (value && typeof value.message === 'string') s = value.message;
  else s = String(value);
  s = s
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, '[redacted-key]')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '[redacted-token]')
    .replace(/([?&](?:key|token|access_token)=)[^&\s]+/gi, '$1[redacted]');
  return s.length > max ? `${s.slice(0, max)}…` : s;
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
  assertAiAvailable,
  recordAiFailure,
  recordAiSuccess,
  aiUnavailableError,
  sanitize,
  // Tests only: forget cached system/security config and breaker state.
  _resetConfigCache: () => { cachedConfig = null; cachedAt = 0; cachedCircuit = null; circuitAt = 0; },
  _expireConfigCache: () => { cachedAt = 0; },
};
