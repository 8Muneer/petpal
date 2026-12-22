// Phase B abuse & cost controls: App Check modes, per-user and global quotas
// (including concurrency), AI authorization, image-URL allowlist (SSRF),
// Secret Manager key handling, and the Lost & Found auto-matching quota.
//
// The real, unmodified functions run in-process (firebase-functions-test)
// against the Firestore + Auth emulators. `fetch` is replaced by a stub, so
// nothing reaches Gemini or the internet; the stub records every request so
// tests can assert on URLs and headers. Run with `npm run test:phaseb`.

process.env.FIRESTORE_EMULATOR_HOST = 'localhost:8080';
process.env.FIREBASE_AUTH_EMULATOR_HOST = 'localhost:9099';
process.env.GCLOUD_PROJECT = 'demo-petpal';
require('./_emulator-guard.cjs').assertEmulatorOnly();

// storageBucket: the bucket the functions see (FIREBASE_CONFIG; set by the runtime in production).
const test = require('firebase-functions-test')({ projectId: 'demo-petpal', storageBucket: 'demo-petpal.firebasestorage.app' });
const myFunctions = require('../index.js');
const protections = require('../protections.js');
const fb = require('../firebase');
const sharp = require('sharp');

// A real JPEG: every image is decoded and normalized before it reaches Gemini.
let JPEG;

let pass = 0;
let fail = 0;
const failures = [];
function report(name, ok, extra) {
  if (ok) { pass++; console.log('PASS:', name); } else {
    fail++; failures.push(name); console.log('FAIL:', name, extra || '');
  }
}
async function expectError(name, fn, code, reason) {
  try {
    await fn();
    report(name, false, 'expected an error, call succeeded');
  } catch (e) {
    const ok = e.code === code && (!reason || e.details?.reason === reason);
    report(name, ok, `got ${e.code} ${JSON.stringify(e.details || {})}`);
  }
}

// ── fetch stub ────────────────────────────────────────────────────────────────
const BUCKET = 'demo-petpal.firebasestorage.app';
const img = (path) =>
  `https://firebasestorage.googleapis.com/v0/b/${BUCKET}/o/${encodeURIComponent(path)}?alt=media&token=t`;
let calls = [];
let geminiStatus = 200;
global.fetch = async (url, opts = {}) => {
  calls.push({ url: String(url), headers: opts.headers || {}, body: opts.body });
  const u = String(url);
  if (u.includes(':embedContent')) {
    return new Response(JSON.stringify({ embedding: { values: [0.1, 0.2, 0.3] } }), { status: 200 });
  }
  if (u.includes(':generateContent')) {
    if (geminiStatus !== 200) return new Response('error', { status: geminiStatus });
    const text = JSON.stringify({ confidence: 72, reason: 'דומה', comparisonTable: [], severity: 2,
      category: 'ספאם', action: 'dismiss', rationale: 'קצר' });
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] }), { status: 200 });
  }
  if (u.startsWith('https://firebasestorage.googleapis.com/')) {
    if (u.includes('not-an-image')) return new Response('<html>', { status: 200, headers: { 'content-type': 'text/html' } });
    return new Response(JPEG, { status: 200, headers: { 'content-length': String(JPEG.length), 'content-type': 'image/png' } });
  }
  throw new Error(`unexpected fetch to ${u}`);
};
const geminiCalls = () => calls.filter((c) => c.url.includes('generativelanguage.googleapis.com'));
const ctx = (uid, app = true) => ({ auth: { uid }, ...(app ? { app: { appId: 'test-app' } } : {}) });

async function usage(uid, op) {
  const day = new Date().toISOString().slice(0, 10);
  const snap = await fb.db().collection('usage_limits').doc(`${uid}__${day}`).get();
  return snap.data()?.ops?.[op]?.count || 0;
}
async function setMode(mode) {
  await fb.db().collection('system').doc('security').set({ appCheckMode: mode });
  protections._resetConfigCache();
}

async function main() {
  JPEG = await sharp({ create: { width: 640, height: 480, channels: 3, background: { r: 200, g: 150, b: 100 } } })
    .jpeg().toBuffer();
  const db = fb.db();
  process.env.GEMINI_API_KEY = 'test-secret-key';
  const compare = test.wrap(myFunctions.compareLostFoundPair);
  const rerun = test.wrap(myFunctions.rerunLostFoundMatching);
  const triage = test.wrap(myFunctions.triageReport);
  const availability = test.wrap(myFunctions.checkProviderAvailability);
  const autoMatch = test.wrap(myFunctions.onLostFoundCreate);

  const now = fb.Timestamp.now();
  const post = (reporterUid, type, image, extra = {}) => ({
    reporterUid, type, species: 'dog', status: 'active', imageUrl: image, createdAt: now, ...extra,
  });
  // F-5.1: an admin caller needs an existing, enabled Firebase sign-in.
  await fb.auth().createUser({ uid: 'adminB' }).catch((e) => { if (e.code !== 'auth/uid-already-exists') throw e; });
  await db.collection('users').doc('adminB').set({ role: 'admin', name: 'Admin' });
  await db.collection('lost_found_posts').doc('lostA').set(post('alice', 'lost', img('lost_found/alice/lostA')));
  await db.collection('lost_found_posts').doc('foundB').set(post('bob', 'found', img('lost_found/bob/foundB')));
  await db.collection('lost_found_posts').doc('foundC').set(post('carol', 'found', img('lost_found/carol/foundC')));
  await db.collection('lost_found_posts').doc('evilPost').set(
    post('mallory', 'found', 'http://169.254.169.254/computeMetadata/v1/'));

  // ── Image URL allowlist (SSRF) ────────────────────────────────────────────
  report('allowlist accepts our own Lost & Found Storage download URL',
    protections.isAllowedImageUrl(img('lost_found/alice/x')));
  report('allowlist rejects another bucket',
    !protections.isAllowedImageUrl('https://firebasestorage.googleapis.com/v0/b/evil.appspot.com/o/lost_found%2Fx'));
  report('allowlist rejects other folders of our bucket',
    !protections.isAllowedImageUrl(img('id_photos/alice')));
  report('allowlist rejects plain http, metadata IPs and look-alike hosts',
    !protections.isAllowedImageUrl('http://169.254.169.254/') &&
    !protections.isAllowedImageUrl(img('lost_found/a').replace('https:', 'http:')) &&
    !protections.isAllowedImageUrl('https://firebasestorage.googleapis.com.evil.com/v0/b/' + BUCKET + '/o/lost_found%2Fx'));

  // ── Authorization & validation (compareLostFoundPair) ─────────────────────
  await expectError('compare: signed-out caller is rejected',
    () => compare({ postId1: 'lostA', postId2: 'foundB' }, {}), 'unauthenticated');
  await expectError('compare: invalid ids are rejected',
    () => compare({ postId1: 'lostA', postId2: 'a/b' }, ctx('alice')), 'invalid-argument');
  await expectError('compare: comparing a post with itself is rejected',
    () => compare({ postId1: 'lostA', postId2: 'lostA' }, ctx('alice')), 'invalid-argument');
  await expectError('compare: a user who owns neither post is denied',
    () => compare({ postId1: 'lostA', postId2: 'foundB' }, ctx('mallory')), 'permission-denied', 'not_owner');
  report('compare: denied call consumed no quota', await usage('mallory', 'compareLostFoundPair') === 0);

  calls = [];
  const ok1 = await compare({ postId1: 'lostA', postId2: 'foundB' }, ctx('alice'));
  report('compare: owner of the first post can compare', ok1.confidence === 72);
  const ok2 = await compare({ postId1: 'lostA', postId2: 'foundC' }, ctx('carol'));
  report('compare: owner of the second post can compare', ok2.confidence === 72);

  // ── Secret handling ─────────────────────────────────────────────────────────
  report('Gemini key is sent only in the x-goog-api-key header, never in the URL',
    geminiCalls().length > 0 &&
    geminiCalls().every((c) => !c.url.includes('key=') && c.headers['x-goog-api-key'] === 'test-secret-key'));

  calls = [];
  await expectError('compare: a post pointing at a non-Storage URL is refused',
    () => compare({ postId1: 'lostA', postId2: 'evilPost' }, ctx('alice')), 'failed-precondition');
  report('…and the malicious URL is never fetched', !calls.some((c) => c.url.includes('169.254')));

  delete process.env.GEMINI_API_KEY;
  const before = await usage('alice', 'compareLostFoundPair');
  await expectError('compare: missing Secret Manager key fails closed',
    () => compare({ postId1: 'lostA', postId2: 'foundB' }, ctx('alice')), 'failed-precondition', 'ai_not_configured');
  report('…without consuming quota', await usage('alice', 'compareLostFoundPair') === before);
  process.env.GEMINI_KEY = 'legacy-plain-env-key';
  await expectError('compare: the old plain GEMINI_KEY env var is NOT used as a fallback',
    () => compare({ postId1: 'lostA', postId2: 'foundB' }, ctx('alice')), 'failed-precondition', 'ai_not_configured');
  delete process.env.GEMINI_KEY;
  process.env.GEMINI_API_KEY = 'test-secret-key';

  // ── App Check modes ────────────────────────────────────────────────────────
  protections._resetConfigCache();
  const r1 = await compare({ postId1: 'lostA', postId2: 'foundC' }, ctx('alice', false));
  report('App Check default (no config) is monitor: call without a token still works', r1.confidence === 72);
  await setMode('enforce');
  await expectError('App Check enforce: call without a token is rejected',
    () => compare({ postId1: 'lostA', postId2: 'foundC' }, ctx('alice', false)), 'failed-precondition', 'app_check');
  const r2 = await compare({ postId1: 'lostA', postId2: 'foundC' }, ctx('alice'));
  report('App Check enforce: call with a valid token works', r2.confidence === 72);
  await expectError('App Check enforce: also covers non-AI callables',
    () => availability({ providerUid: 'p1' }, ctx('alice', false)), 'failed-precondition', 'app_check');
  await setMode('off');
  const r3 = await compare({ postId1: 'lostA', postId2: 'foundC' }, ctx('alice', false));
  report('App Check off: call without a token works', r3.confidence === 72);
  await setMode('monitor');

  // ── Per-user quotas ──────────────────────────────────────────────────────
  const T0 = Date.UTC(2030, 0, 15, 10, 0, 0);
  const L = protections.LIMITS.compareLostFoundPair;
  let ok = 0;
  for (let i = 0; i < L.perMinute; i++) { await protections.consumeQuota('burst', 'compareLostFoundPair', T0); ok++; }
  await expectError(`per-minute limit: call #${L.perMinute + 1} in the same minute is refused`,
    () => protections.consumeQuota('burst', 'compareLostFoundPair', T0), 'resource-exhausted', 'user_burst');
  await protections.consumeQuota('burst', 'compareLostFoundPair', T0 + 60_000);
  report('per-minute limit resets the next minute', ok === L.perMinute);

  for (let i = 0; i < L.perDay; i++) {
    await protections.consumeQuota('daily', 'compareLostFoundPair', T0 + i * 60_000);
  }
  await expectError(`daily limit: call #${L.perDay + 1} that day is refused`,
    () => protections.consumeQuota('daily', 'compareLostFoundPair', T0 + 600 * 60_000), 'resource-exhausted', 'user_daily');
  await protections.consumeQuota('daily', 'compareLostFoundPair', T0 + 86_400_000);
  report('daily limit resets the next UTC day', true);
  await protections.consumeQuota('someoneElse', 'compareLostFoundPair', T0 + 600 * 60_000);
  report('one user hitting a limit does not affect another user', true);

  // ── Concurrency ──────────────────────────────────────────────────────────
  const T1 = Date.UTC(2030, 1, 1, 9, 0, 0);
  const results = await Promise.allSettled(
    Array.from({ length: 12 }, () => protections.consumeQuota('racer', 'compareLostFoundPair', T1)));
  const granted = results.filter((r) => r.status === 'fulfilled').length;
  const refused = results.filter((r) => r.status === 'rejected' && r.reason.code === 'resource-exhausted').length;
  report(`12 concurrent calls against a limit of ${L.perMinute}: exactly ${L.perMinute} granted`,
    granted === L.perMinute && refused === 12 - L.perMinute, `granted ${granted}, refused ${refused}`);

  // ── Global daily budget (circuit breaker) ──────────────────────────────────
  const T2 = Date.UTC(2030, 2, 1, 8, 0, 0);
  const day2 = new Date(T2).toISOString().slice(0, 10);
  await db.collection('usage_limits').doc(`_global__${day2}`).set({ units: protections.DEFAULT_GLOBAL_UNITS_PER_DAY - 1 });
  await protections.consumeQuota('g1', 'compareLostFoundPair', T2);
  await expectError('global budget: the next AI call from ANY user is refused once spent',
    () => protections.consumeQuota('g2', 'compareLostFoundPair', T2), 'resource-exhausted', 'global');
  await protections.consumeQuota('g2', 'checkProviderAvailability', T2);
  report('global budget only gates AI operations (non-AI calls unaffected)', true);
  const T3 = T2 + 3 * 60_000;
  await db.collection('usage_limits').doc(`_global__${day2}`).set({ units: protections.DEFAULT_GLOBAL_UNITS_PER_DAY - 5 });
  await expectError('global budget: a 10-unit matching run is refused when only 5 units remain',
    () => protections.consumeQuota('g3', 'rerunLostFoundMatching', T3), 'resource-exhausted', 'global');
  const raceDay = Date.UTC(2030, 3, 1, 8, 0, 0);
  const raceKey = new Date(raceDay).toISOString().slice(0, 10);
  await db.collection('usage_limits').doc(`_global__${raceKey}`).set({ units: protections.DEFAULT_GLOBAL_UNITS_PER_DAY - 3 });
  const gRes = await Promise.allSettled(
    ['u1', 'u2', 'u3', 'u4', 'u5', 'u6'].map((u) => protections.consumeQuota(u, 'compareLostFoundPair', raceDay)));
  const gUnits = (await db.collection('usage_limits').doc(`_global__${raceKey}`).get()).data().units;
  report('6 users racing for the last 3 global units: exactly 3 granted, budget never exceeded',
    gRes.filter((r) => r.status === 'fulfilled').length === 3 && gUnits === protections.DEFAULT_GLOBAL_UNITS_PER_DAY,
    `granted ${gRes.filter((r) => r.status === 'fulfilled').length}, units ${gUnits}`);

  // ── Charged before the call, not refunded on failure ──────────────────────
  const beforeFail = await usage('bob', 'compareLostFoundPair');
  geminiStatus = 400;
  await expectError('a failed Gemini call surfaces as an error',
    () => compare({ postId1: 'lostA', postId2: 'foundB' }, ctx('bob')), 'internal');
  geminiStatus = 200;
  report('…and still counts against the quota (no free retries via forced errors)',
    await usage('bob', 'compareLostFoundPair') === beforeFail + 1);

  // ── rerun & triage ─────────────────────────────────────────────────────────
  await expectError('rerun: only the reporter may re-run matching',
    () => rerun({ postId: 'lostA' }, ctx('mallory')), 'permission-denied');
  for (let i = 0; i < 1; i++) await rerun({ postId: 'lostA' }, ctx('alice'));
  await expectError('rerun: second run in the same minute is refused',
    () => rerun({ postId: 'lostA' }, ctx('alice')), 'resource-exhausted', 'user_burst');
  await expectError('triage: still admin-only',
    () => triage({ type: 'post', reason: 'spam' }, ctx('alice')), 'permission-denied');
  const t = await triage({ type: 'post', reason: 'spam', content: 'buy now' }, ctx('adminB'));
  report('triage: admin call works through the secret + header path', t.action === 'dismiss');
  await expectError('triage: oversized input is rejected',
    () => triage({ type: 'post', reason: 'x'.repeat(501) }, ctx('adminB')), 'invalid-argument');

  // ── Non-AI callable limits ────────────────────────────────────────────────
  const A = protections.LIMITS.checkProviderAvailability;
  for (let i = 0; i < A.perMinute; i++) await availability({ providerUid: 'prov1' }, ctx('booker'));
  await expectError(`availability: call #${A.perMinute + 1} in a minute is refused`,
    () => availability({ providerUid: 'prov1' }, ctx('booker')), 'resource-exhausted', 'user_burst');
  await expectError('availability: invalid providerUid is rejected',
    () => availability({ providerUid: '' }, ctx('booker2')), 'invalid-argument');

  // ── Lost & Found auto-matching trigger ─────────────────────────────────────
  const AM = protections.LIMITS.lostFoundAutoMatch;
  const statuses = [];
  for (let i = 0; i <= AM.perDay; i++) {
    const id = `auto${i}`;
    const data = post('dora', 'lost', img(`lost_found/dora/${id}`), { species: `species${i}` });
    await db.collection('lost_found_posts').doc(id).set(data);
    // Spread across minutes so only the daily limit is in play.
    if (i > 0 && i % AM.perMinute === 0) await new Promise((r) => setTimeout(r, 61_000));
    await autoMatch(test.firestore.makeDocumentSnapshot(data, `lost_found_posts/${id}`), { params: { docId: id } });
    statuses.push((await db.collection('lost_found_posts').doc(id).get()).data().matchingStatus);
  }
  report(`auto-matching: first ${AM.perDay} posts of the day are matched`,
    statuses.slice(0, AM.perDay).every((s) => s === 'done'), statuses.join(','));
  report('auto-matching: the next post is saved but marked limited (no Gemini)', statuses[AM.perDay] === 'limited');

  calls = [];
  const evil = post('erin', 'found', 'https://example.com/cat.jpg');
  await db.collection('lost_found_posts').doc('evilAuto').set(evil);
  await autoMatch(test.firestore.makeDocumentSnapshot(evil, 'lost_found_posts/evilAuto'), { params: { docId: 'evilAuto' } });
  report('auto-matching: a non-Storage image URL is never fetched and uses no quota',
    calls.length === 0 && await usage('erin', 'lostFoundAutoMatch') === 0 &&
    (await db.collection('lost_found_posts').doc('evilAuto').get()).data().matchingStatus === 'done');

  calls = [];
  const withBadCandidate = post('frank', 'lost', img('lost_found/frank/f1'), { species: 'cat' });
  await db.collection('lost_found_posts').doc('catEvil').set(post('mallory', 'found', 'http://10.0.0.1/x', { species: 'cat' }));
  await db.collection('lost_found_posts').doc('catGood').set(post('gina', 'found', img('lost_found/gina/c1'), { species: 'cat' }));
  await db.collection('lost_found_posts').doc('f1').set(withBadCandidate);
  await autoMatch(test.firestore.makeDocumentSnapshot(withBadCandidate, 'lost_found_posts/f1'), { params: { docId: 'f1' } });
  report('matching pipeline never downloads a candidate\'s non-Storage image', !calls.some((c) => c.url.includes('10.0.0.1')));
  const f1 = (await db.collection('lost_found_posts').doc('f1').get()).data();
  report('…while still matching the legitimate candidate', (f1.matches || []).some((m) => m.postId === 'catGood'));

  // ── Pre-deploy review fixes ────────────────────────────────────────────────

  // R1: duplicate trigger delivery (at-least-once) — charged and run once.
  calls = [];
  const dupData = post('hana', 'lost', img('lost_found/hana/d1'), { species: 'rabbit' });
  await db.collection('lost_found_posts').doc('rabbitFound').set(
    post('ivan', 'found', img('lost_found/ivan/r1'), { species: 'rabbit' }));
  await db.collection('lost_found_posts').doc('d1').set(dupData);
  const dupSnap = test.firestore.makeDocumentSnapshot(dupData, 'lost_found_posts/d1');
  await Promise.all([1, 2, 3].map(() => autoMatch(dupSnap, { params: { docId: 'd1' } })));
  await autoMatch(dupSnap, { params: { docId: 'd1' } });
  const genCalls = calls.filter((c) => c.url.includes(':generateContent')).length;
  report('duplicate trigger deliveries (3 concurrent + 1 late) are charged once',
    await usage('hana', 'lostFoundAutoMatch') === 1, `charged ${await usage('hana', 'lostFoundAutoMatch')}`);
  report('…and the Gemini pipeline runs once', genCalls === 1, `generateContent calls: ${genCalls}`);

  // R2: requests carry an output-token cap.
  const bodies = calls.filter((c) => c.url.includes(':generateContent')).map((c) => JSON.parse(c.body));
  report('matching requests cap output tokens',
    bodies.length > 0 && bodies.every((b) => b.generationConfig.maxOutputTokens === 4096));
  calls = [];
  await triage({ type: 'post', reason: 'spam' }, ctx('adminB'));
  report('triage requests cap output tokens',
    JSON.parse(calls.find((c) => c.url.includes(':generateContent')).body).generationConfig.maxOutputTokens === 1024);

  // R3: content type is verified and the real MIME type is sent.
  report('every image sent to Gemini is the normalized JPEG (whatever the header said)',
    bodies.every((b) => b.contents[0].parts.slice(1).every((p) => p.inline_data.mime_type === 'image/jpeg')));
  await db.collection('lost_found_posts').doc('htmlPost').set(post('jack', 'found', img('lost_found/jack/not-an-image')));
  calls = [];
  const htmlBefore = await usage('alice', 'compareLostFoundPair');
  await expectError('a Storage object that is not an image is never sent to Gemini',
    () => compare({ postId1: 'lostA', postId2: 'htmlPost' }, ctx('alice')), 'failed-precondition', 'image_unusable');
  report('…(no generateContent call was made, no quota charged)',
    !calls.some((c) => c.url.includes(':generateContent')) && await usage('alice', 'compareLostFoundPair') === htmlBefore);

  // R4: operator switches (system/security), no redeploy.
  await db.collection('system').doc('security').set({ appCheckMode: 'monitor', aiEnabled: false });
  protections._resetConfigCache();
  const killBefore = await usage('carol', 'compareLostFoundPair');
  calls = [];
  await expectError('AI kill switch: AI calls are refused',
    () => compare({ postId1: 'lostA', postId2: 'foundC' }, ctx('carol')), 'failed-precondition', 'ai_disabled');
  report('…without charging quota or calling Gemini',
    await usage('carol', 'compareLostFoundPair') === killBefore && calls.length === 0);
  const offData = post('kim', 'lost', img('lost_found/kim/k1'), { species: 'parrot' });
  await db.collection('lost_found_posts').doc('k1').set(offData);
  await autoMatch(test.firestore.makeDocumentSnapshot(offData, 'lost_found_posts/k1'), { params: { docId: 'k1' } });
  report('AI kill switch: auto-matching marks the post AI-unavailable, uses no quota',
    (await db.collection('lost_found_posts').doc('k1').get()).data().matchingStatus === 'unavailable' &&
    await usage('kim', 'lostFoundAutoMatch') === 0);
  await availability({ providerUid: 'prov9' }, ctx('booker9'));
  report('AI kill switch: non-AI callables keep working', true);

  const T4 = Date.UTC(2030, 4, 1, 8, 0, 0);
  await db.collection('system').doc('security').set({ appCheckMode: 'monitor', aiDailyUnits: 2 });
  protections._resetConfigCache();
  await protections.consumeQuota('cap1', 'compareLostFoundPair', T4);
  await protections.consumeQuota('cap2', 'compareLostFoundPair', T4);
  await expectError('operator can lower the global budget without a redeploy',
    () => protections.consumeQuota('cap3', 'compareLostFoundPair', T4), 'resource-exhausted', 'global');
  const T5 = Date.UTC(2030, 5, 1, 8, 0, 0);
  const day5 = new Date(T5).toISOString().slice(0, 10);
  await db.collection('system').doc('security').set({ appCheckMode: 'monitor', aiDailyUnits: 999999 });
  protections._resetConfigCache();
  await db.collection('usage_limits').doc(`_global__${day5}`).set({ units: protections.MAX_GLOBAL_UNITS_PER_DAY });
  await expectError('the configured budget can never exceed the hard maximum in code',
    () => protections.consumeQuota('cap4', 'compareLostFoundPair', T5), 'resource-exhausted', 'global');
  await db.collection('system').doc('security').set({ appCheckMode: 'monitor', aiDailyUnits: 'lots' });
  protections._resetConfigCache();
  const T6 = Date.UTC(2030, 6, 1, 8, 0, 0);
  const day6 = new Date(T6).toISOString().slice(0, 10);
  await db.collection('usage_limits').doc(`_global__${day6}`).set({ units: protections.DEFAULT_GLOBAL_UNITS_PER_DAY });
  await expectError('an invalid configured budget falls back to the safe default',
    () => protections.consumeQuota('cap5', 'compareLostFoundPair', T6), 'resource-exhausted', 'global');
  await db.collection('system').doc('security').delete();
  protections._resetConfigCache();

  // R5: missing key never costs the reporter an auto-match run.
  delete process.env.GEMINI_API_KEY;
  const nkData = post('leo', 'lost', img('lost_found/leo/n1'), { species: 'turtle' });
  await db.collection('lost_found_posts').doc('n1').set(nkData);
  await autoMatch(test.firestore.makeDocumentSnapshot(nkData, 'lost_found_posts/n1'), { params: { docId: 'n1' } });
  report('missing key: auto-match uses no quota and marks the post AI-unavailable',
    await usage('leo', 'lostFoundAutoMatch') === 0 &&
    (await db.collection('lost_found_posts').doc('n1').get()).data().matchingStatus === 'unavailable');
  process.env.GEMINI_API_KEY = 'test-secret-key';

  console.log(`\n${pass} passed, ${fail} failed`);
  if (failures.length) console.log('Failed:', failures.join(', '));
  process.exit(fail > 0 ? 1 : 0);
}

main().catch((e) => { console.error('FATAL', e); process.exit(1); });
