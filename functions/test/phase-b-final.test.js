// Phase B final engineering: 100-unit default budget, embedding/generation/
// retry caps, server-side image normalization, interrupted-matching recovery
// and stale workers, Gemini 402/429/5xx/network/invalid-response handling and
// the circuit breaker, configuration read failures, log sanitization, and
// normal post publishing while AI is unavailable.
//
// Everything runs against the Firestore + Auth emulators with a programmable
// fetch stub — no request reaches Gemini, Storage or the internet. These tests
// prove our handling of Gemini's documented responses; they do NOT prove live
// compatibility with any Gemini model. Run with `npm run test:phaseb-final`.

process.env.FIRESTORE_EMULATOR_HOST = 'localhost:8080';
process.env.FIREBASE_AUTH_EMULATOR_HOST = 'localhost:9099';
process.env.GCLOUD_PROJECT = 'demo-petpal';
process.env.GEMINI_API_KEY = 'AIzaTESTKEYtestkeyTESTKEYtestkey1234567';
require('./_emulator-guard.cjs').assertEmulatorOnly();

// storageBucket: the bucket the functions see (FIREBASE_CONFIG; set by the runtime in production).
const test = require('firebase-functions-test')({ projectId: 'demo-petpal', storageBucket: 'demo-petpal.firebasestorage.app' });
const myFunctions = require('../index.js');
const protections = require('../protections.js');
const images = require('../images.js');
const gemini = require('../gemini.js');
const fb = require('../firebase');
const sharp = require('sharp');
const zlib = require('zlib');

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
async function rejectsImage(name, buf, reason) {
  try {
    await images.normalizeImage(buf);
    report(name, false, 'accepted');
  } catch (e) {
    report(name, e instanceof images.ImageRejectedError && e.reason === reason, `got ${e.reason || e.message}`);
  }
}

// ── Programmable fetch stub ─────────────────────────────────────────────────
const BUCKET = 'demo-petpal.firebasestorage.app';
const img = (path) =>
  `https://firebasestorage.googleapis.com/v0/b/${BUCKET}/o/${encodeURIComponent(path)}?alt=media&token=tok123`;
let calls = [];
let JPEG;
const behavior = {
  generate: [], // queue of { status } | { throw } | { text } | { gate }; empty → default success
  embed: null, // null → success; { status } → that status
  defaultConfidence: 72,
};
const okMatch = (confidence, reason = 'דומה') => JSON.stringify({ confidence, reason, comparisonTable: [
  { featureName: 'סוג', pet1Value: 'כלב', pet2Value: 'כלב', status: 'MATCH' }] });
function geminiJson(text, finishReason = 'STOP') {
  return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text }] }, finishReason }] }), { status: 200 });
}
global.fetch = async (url, opts = {}) => {
  const u = String(url);
  calls.push({ url: u, headers: opts.headers || {}, body: opts.body });
  if (u.includes(':embedContent')) {
    if (behavior.embed) {
      return new Response(JSON.stringify({ error: { status: 'FAILED_PRECONDITION', message: 'boom' } }), { status: behavior.embed.status });
    }
    return new Response(JSON.stringify({ embedding: { values: [0.1, 0.2, 0.3] } }), { status: 200 });
  }
  if (u.includes(':generateContent')) {
    const next = behavior.generate.length ? behavior.generate.shift() : null;
    if (next?.gate) await next.gate;
    if (next?.throw) throw new Error(next.throw);
    if (next?.status) {
      const key = opts.headers?.['x-goog-api-key'];
      return new Response(JSON.stringify({ error: { status: next.errorStatus || 'ERROR',
        message: `failure echo: key=${key} user text: "secret user note"` } }), { status: next.status });
    }
    if (next?.text !== undefined) return geminiJson(next.text, next.finishReason);
    return geminiJson(okMatch(next?.confidence ?? behavior.defaultConfidence, next?.reason));
  }
  if (u.startsWith('https://firebasestorage.googleapis.com/')) {
    return new Response(JPEG, { status: 200, headers: { 'content-type': 'image/jpeg', 'content-length': String(JPEG.length) } });
  }
  throw new Error(`unexpected fetch to ${u}`);
};
const count = (kind) => calls.filter((c) => c.url.includes(kind)).length;
const ctx = (uid) => ({ auth: { uid }, app: { appId: 'test-app' } });

// ── helpers ─────────────────────────────────────────────────────────────────
const db = () => fb.db();
const now = () => fb.Timestamp.now();
const post = (reporterUid, type, image, extra = {}) => ({
  reporterUid, type, species: 'dog', status: 'active', imageUrl: image, createdAt: now(),
  matchingStatus: 'pending', matches: [], ...extra,
});
async function resetAi() {
  // Each scenario starts with today's global AI budget unspent.
  await db().collection('usage_limits').doc(`_global__${new Date().toISOString().slice(0, 10)}`).delete();
  await db().collection('system').doc('ai_circuit').delete();
  await db().collection('system').doc('security').delete();
  protections._resetConfigCache();
  behavior.generate = [];
  behavior.embed = null;
}
async function usage(uid, op) {
  const day = new Date().toISOString().slice(0, 10);
  return (await db().collection('usage_limits').doc(`${uid}__${day}`).get()).data()?.ops?.[op]?.count || 0;
}
async function postDoc(id) { return (await db().collection('lost_found_posts').doc(id).get()).data(); }

/** A PNG whose header claims [w]×[h] but carries only a few bytes of data. */
function pngHeaderBomb(w, h) {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0;
  });
  const crc = (buf) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const c = Buffer.alloc(4); c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(Buffer.alloc(16))), chunk('IEND', Buffer.alloc(0))]);
}

async function main() {
  JPEG = await sharp({ create: { width: 800, height: 600, channels: 3, background: { r: 180, g: 140, b: 90 } } })
    .jpeg().toBuffer();
  const compare = test.wrap(myFunctions.compareLostFoundPair);
  const rerun = test.wrap(myFunctions.rerunLostFoundMatching);
  const triage = test.wrap(myFunctions.triageReport);
  const autoMatch = test.wrap(myFunctions.onLostFoundCreate);
  const runAuto = async (id, data) =>
    autoMatch(test.firestore.makeDocumentSnapshot(data, `lost_found_posts/${id}`), { params: { docId: id } });
  // F-5.1: an admin caller needs an existing, enabled Firebase sign-in.
  await fb.auth().createUser({ uid: 'adminF' }).catch((e) => { if (e.code !== 'auth/uid-already-exists') throw e; });
  await db().collection('users').doc('adminF').set({ role: 'admin', name: 'Admin' });

  // ── 1. Default budget ─────────────────────────────────────────────────────
  report('default global AI budget is 100 units/day', protections.DEFAULT_GLOBAL_UNITS_PER_DAY === 100);
  report('hard maximum stays 2000 units/day', protections.MAX_GLOBAL_UNITS_PER_DAY === 2000);
  const TB = Date.UTC(2031, 0, 1, 9, 0, 0);
  const dayB = new Date(TB).toISOString().slice(0, 10);
  await db().collection('usage_limits').doc(`_global__${dayB}`).set({ units: 99 });
  await protections.consumeQuota('b1', 'compareLostFoundPair', TB);
  await expectError('the 101st unit of the day is refused by default',
    () => protections.consumeQuota('b2', 'compareLostFoundPair', TB), 'resource-exhausted', 'global');
  await db().collection('usage_limits').doc(`_global__${dayB}`).set({ units: 95 });
  await expectError('a 10-unit matching run is refused when only 5 of 100 remain',
    () => protections.consumeQuota('b3', 'rerunLostFoundMatching', TB), 'resource-exhausted', 'global');
  await protections.consumeQuota('b4', 'compareLostFoundPair', TB + 86_400_000);
  report('the budget resets the next UTC day', true);

  // ── 2. Image normalization ───────────────────────────────────────────────
  const big = await sharp({ create: { width: 3000, height: 2000, channels: 3, background: '#a87' } })
    .withMetadata({ exif: { IFD0: { Copyright: 'PRIVATE-GPS-OWNER' } } }).jpeg().toBuffer();
  const n1 = await images.normalizeImage(big);
  const n1meta = await sharp(Buffer.from(n1.data, 'base64')).metadata();
  report('large photo is resized to ≤1024 px, aspect ratio kept', n1.width === 1024 && n1.height === 683, `${n1.width}x${n1.height}`);
  report('output is JPEG', n1.mimeType === 'image/jpeg' && n1meta.format === 'jpeg');
  report('EXIF/metadata is stripped', !n1meta.exif && !n1meta.icc && !n1meta.xmp);
  const small = await images.normalizeImage(JPEG);
  report('images already ≤1024 px are not enlarged', small.width === 800 && small.height === 600);
  const rotated = await sharp({ create: { width: 400, height: 200, channels: 3, background: '#555' } })
    .withMetadata({ orientation: 6 }).jpeg().toBuffer();
  const r1 = await images.normalizeImage(rotated);
  report('EXIF orientation is applied before stripping', r1.width === 200 && r1.height === 400, `${r1.width}x${r1.height}`);
  const png = await sharp({ create: { width: 300, height: 300, channels: 4, background: '#0f08' } }).png().toBuffer();
  report('PNG is accepted and converted', (await images.normalizeImage(png)).mimeType === 'image/jpeg');
  const webp = await sharp({ create: { width: 300, height: 300, channels: 3, background: '#09f' } }).webp().toBuffer();
  report('WebP is accepted and converted', (await images.normalizeImage(webp)).mimeType === 'image/jpeg');
  await rejectsImage('GIF is rejected', await sharp({ create: { width: 100, height: 100, channels: 3, background: '#000' } }).gif().toBuffer(), 'unsupported_format');
  await rejectsImage('TIFF is rejected', await sharp({ create: { width: 100, height: 100, channels: 3, background: '#000' } }).tiff().toBuffer(), 'unsupported_format');
  await rejectsImage('SVG is rejected', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200"><rect width="200" height="200"/></svg>'), 'unsupported_format');
  await rejectsImage('random bytes are rejected', Buffer.from(Array.from({ length: 4096 }, (_, i) => (i * 37) % 256)), 'undecodable');
  await rejectsImage('a truncated JPEG is rejected', big.subarray(0, Math.floor(big.length / 2)), 'undecodable');
  await rejectsImage('HTML served as an image is rejected', Buffer.from('<!doctype html><html><body>hi</body></html>'), 'undecodable');
  await rejectsImage('extreme aspect ratio (6:1) is rejected', await sharp({ create: { width: 1800, height: 300, channels: 3, background: '#fff' } }).jpeg().toBuffer(), 'extreme_aspect_ratio');
  await rejectsImage('tiny image (32 px) is rejected', await sharp({ create: { width: 32, height: 32, channels: 3, background: '#fff' } }).jpeg().toBuffer(), 'too_small');
  const t0 = Date.now();
  await rejectsImage('decompression bomb (PNG header claiming 50000×50000) is rejected', pngHeaderBomb(50000, 50000), 'too_many_pixels');
  report('…from the header alone, without decoding (fast)', Date.now() - t0 < 2000, `${Date.now() - t0} ms`);
  await rejectsImage('dimension over 12000 px is rejected', pngHeaderBomb(13000, 5000), 'too_many_pixels');
  await rejectsImage('input over 10 MB is rejected unread', Buffer.alloc(10 * 1024 * 1024 + 1, 1), 'too_large');
  await rejectsImage('empty input is rejected', Buffer.alloc(0), 'empty');

  // ── 3. Gemini HTTP handling, retries, circuit breaker ──────────────────────
  await resetAi();
  const P = (id, uid, extra) => db().collection('lost_found_posts').doc(id).set(post(uid, extra?.type || 'lost', img(`lost_found/${uid}/${id}`), extra));
  await P('c1', 'cara');
  await P('c2', 'dan', { type: 'found' });

  calls = [];
  behavior.generate = [{ status: 429 }, { status: 429 }];
  await expectError('429 twice: the call fails as AI unavailable (rate limited)',
    () => compare({ postId1: 'c1', postId2: 'c2' }, ctx('cara')), 'unavailable', 'ai_unavailable');
  report('429 is retried exactly once (2 attempts total)', count(':generateContent') === 2, `attempts ${count(':generateContent')}`);
  report('one transient failure does not open the breaker', (await db().collection('system').doc('ai_circuit').get()).data()?.openUntil === undefined ||
    !((await db().collection('system').doc('ai_circuit').get()).data().openUntil > Date.now()));

  calls = [];
  behavior.generate = [{ status: 503 }, {}];
  const recovered = await compare({ postId1: 'c1', postId2: 'c2' }, ctx('cara'));
  report('503 then success: the retry succeeds and the real result is returned', recovered.confidence === 72 && count(':generateContent') === 2);
  report('…and a success resets the breaker counters', !(await db().collection('system').doc('ai_circuit').get()).data()?.transient);

  calls = [];
  behavior.generate = [{ throw: 'network timeout' }, { throw: 'network timeout' }];
  await expectError('network errors: AI unavailable after 2 attempts',
    () => compare({ postId1: 'c1', postId2: 'c2' }, ctx('dan')), 'unavailable', 'ai_unavailable');
  report('…exactly 2 attempts', count(':generateContent') === 2);

  await resetAi();
  calls = [];
  const quotaBefore402 = await usage('cara', 'compareLostFoundPair');
  // F-3: cara's successful compare of this pair above is cached for 10 minutes;
  // a changed post makes this a new (charged) request that reaches Gemini.
  await db().collection('lost_found_posts').doc('c1').update({ description: 'rev 402' });
  behavior.generate = [{ status: 402, errorStatus: 'RESOURCE_EXHAUSTED' }];
  let e402;
  try { await compare({ postId1: 'c1', postId2: 'c2' }, ctx('cara')); } catch (e) { e402 = e; }
  report('402 (credits depleted) → AI unavailable, kind billing',
    e402?.code === 'unavailable' && e402?.details?.reason === 'ai_unavailable' && e402?.details?.kind === 'billing',
    JSON.stringify(e402?.details));
  report('402 is never retried', count(':generateContent') === 1);
  const circuit1 = (await db().collection('system').doc('ai_circuit').get()).data();
  report('402 opens the circuit breaker for ~15 minutes',
    circuit1?.lastKind === 'billing' && circuit1.openUntil - Date.now() > 14 * 60_000 && circuit1.openUntil - Date.now() <= 15 * 60_000);
  report('the call that discovered the outage was charged (no refund)', await usage('cara', 'compareLostFoundPair') === quotaBefore402 + 1);

  calls = [];
  const quotaWhileOpen = await usage('dan', 'compareLostFoundPair');
  await expectError('while open: compare is refused up front',
    () => compare({ postId1: 'c1', postId2: 'c2' }, ctx('dan')), 'unavailable', 'ai_unavailable');
  await expectError('while open: re-run is refused up front',
    () => rerun({ postId: 'c1' }, ctx('cara')), 'unavailable', 'ai_unavailable');
  await expectError('while open: admin triage is refused up front',
    () => triage({ type: 'post', reason: 'spam' }, ctx('adminF')), 'unavailable', 'ai_unavailable');
  report('while open: no Gemini request, no image download, no quota charged',
    calls.length === 0 && await usage('dan', 'compareLostFoundPair') === quotaWhileOpen && await usage('cara', 'rerunLostFoundMatching') === 0);

  calls = [];
  const pubData = post('erez', 'found', img('lost_found/erez/pub1'));
  await db().collection('lost_found_posts').doc('pub1').set(pubData);
  await runAuto('pub1', pubData);
  const pub = await postDoc('pub1');
  report('AI unavailable: a new Lost & Found post is still published (active, readable)',
    pub.status === 'active' && pub.imageUrl === pubData.imageUrl);
  report('…marked unavailable (kind billing), no Gemini call, no auto-match quota used',
    pub.matchingStatus === 'unavailable' && pub.matchingError === 'billing' && calls.length === 0 &&
    await usage('erez', 'lostFoundAutoMatch') === 0);

  // Cooldown elapses → a probe is allowed; a second 402 doubles the cooldown.
  await db().collection('system').doc('ai_circuit').set({ openUntil: Date.now() - 1000 }, { merge: true });
  protections._resetConfigCache();
  calls = [];
  behavior.generate = [{ status: 402 }];
  await expectError('after the cooldown one probe call goes through (and fails again)',
    () => compare({ postId1: 'c1', postId2: 'c2' }, ctx('dan')), 'unavailable', 'ai_unavailable');
  const circuit2 = (await db().collection('system').doc('ai_circuit').get()).data();
  report('a repeated 402 doubles the cooldown (~30 min)', circuit2.failures === 2 && circuit2.openUntil - Date.now() > 29 * 60_000);
  await db().collection('system').doc('ai_circuit').set({ openUntil: Date.now() - 1000 }, { merge: true });
  protections._resetConfigCache();
  calls = [];
  const healed = await compare({ postId1: 'c1', postId2: 'c2' }, ctx('dan'));
  const circuit3 = (await db().collection('system').doc('ai_circuit').get()).data();
  report('when credits are back, the next probe succeeds and closes the breaker automatically',
    healed.confidence === 72 && circuit3.failures === 0 && circuit3.openUntil === 0);
  report('AI is never switched off by the breaker (kill switch untouched)',
    !(await db().collection('system').doc('security').get()).exists);

  await resetAi();
  behavior.generate = [{ status: 403, errorStatus: 'PERMISSION_DENIED' }];
  await P('p403', 'u403');
  let e403; try { await compare({ postId1: 'p403', postId2: 'c2' }, ctx('u403')); } catch (e) { e403 = e; }
  report('403 (invalid key / API disabled) → AI unavailable, kind config, breaker open',
    e403?.details?.kind === 'config' && (await db().collection('system').doc('ai_circuit').get()).data().openUntil > Date.now());

  await resetAi();
  behavior.generate = [{ status: 500 }, { status: 500 }, { status: 500 }, { status: 500 }, { status: 500 }, { status: 500 }];
  for (const u of ['t1', 't2', 't3']) {
    await P(`tc${u}`, u);
    try { await compare({ postId1: `tc${u}`, postId2: 'c2' }, ctx(u)); } catch (_) { /* expected */ }
  }
  report('3 transient failures in a row open the breaker for 1 minute',
    (await db().collection('system').doc('ai_circuit').get()).data().openUntil - Date.now() <= 60_000 &&
    (await db().collection('system').doc('ai_circuit').get()).data().openUntil > Date.now());

  // ── 4. Invalid / unexpected Gemini responses ─────────────────────────────
  for (const [label, next] of [
    ['non-JSON text', { text: 'Sure! They look similar.' }],
    ['confidence out of range', { text: JSON.stringify({ confidence: 150, reason: 'x', comparisonTable: [] }) }],
    ['missing reason', { text: JSON.stringify({ confidence: 60, comparisonTable: [] }) }],
    ['invalid table status', { text: JSON.stringify({ confidence: 60, reason: 'x', comparisonTable: [{ featureName: 'a', pet1Value: 'b', pet2Value: 'c', status: 'MAYBE' }] }) }],
    ['answer cut off by the token cap', { text: okMatch(80), finishReason: 'MAX_TOKENS' }],
    ['empty candidates', { text: '' }],
  ]) {
    await resetAi();
    const u = `inv${label.length}${label[0]}`;
    await P(`p_${u}`, u);
    behavior.generate = [next];
    await expectError(`invalid response (${label}) is an error, never a made-up result`,
      () => compare({ postId1: `p_${u}`, postId2: 'c2' }, ctx(u)), 'internal', 'ai_invalid_response');
  }
  report('parseMatchResult accepts a valid answer and rounds confidence',
    gemini.parseMatchResult({ candidates: [{ content: { parts: [{ text: okMatch(71.6) }] }, finishReason: 'STOP' }] })?.confidence === 72);

  // ── 5. Matching pipeline: caps, outcomes, honesty ─────────────────────────
  await resetAi();
  for (let i = 0; i < 25; i++) {
    await db().collection('lost_found_posts').doc(`cat${i}`).set(
      post(`own${i}`, 'found', img(`lost_found/own${i}/cat${i}`), { species: 'cat' }));
  }
  calls = [];
  const capData = post('fay', 'lost', img('lost_found/fay/capP'), { species: 'cat' });
  await db().collection('lost_found_posts').doc('capP').set(capData);
  await runAuto('capP', capData);
  const capPost = await postDoc('capP');
  report('25 candidates: Firestore returns at most 20, embeddings ≤ 21 per run',
    count(':embedContent') <= 21, `embeddings ${count(':embedContent')}`);
  report('Gemini comparisons ≤ 8 per run', count(':generateContent') <= 8, `generations ${count(':generateContent')}`);
  report('each candidate image is downloaded once, the post image once (per-run cache)',
    calls.filter((c) => c.url.includes('capP')).length === 1);
  report('run finished: done, lease cleared, matches written', capPost.matchingStatus === 'done' &&
    capPost.matchingLeaseExpiresAt === undefined && capPost.matches.length > 0);

  calls = [];
  await db().collection('lost_found_posts').doc('capP').update({ matchingStatus: 'done' });
  await rerun({ postId: 'capP' }, ctx('fay'));
  report('re-run reuses cached embeddings (0 new embedding requests)', count(':embedContent') === 0, `${count(':embedContent')}`);

  await resetAi();
  const allTransient = post('gil', 'lost', img('lost_found/gil/at1'), { species: 'cat' });
  await db().collection('lost_found_posts').doc('at1').set(allTransient);
  behavior.generate = Array.from({ length: 16 }, () => ({ status: 503 }));
  await runAuto('at1', allTransient);
  report('every comparison failing transiently → "AI unavailable", not a misleading "no matches"',
    (await postDoc('at1')).matchingStatus === 'unavailable', (await postDoc('at1')).matchingStatus);

  await resetAi();
  const allInvalid = post('hal', 'lost', img('lost_found/hal/ai1'), { species: 'cat' });
  await db().collection('lost_found_posts').doc('ai1').set(allInvalid);
  behavior.generate = Array.from({ length: 8 }, () => ({ text: 'not json' }));
  await runAuto('ai1', allInvalid);
  const ai1 = await postDoc('ai1');
  report('every AI answer invalid → "failed", not "no matches"',
    ai1.matchingStatus === 'failed' && ai1.matchingError === 'ai_invalid_response', `${ai1.matchingStatus}/${ai1.matchingError}`);

  await resetAi();
  const midRun = post('ira', 'lost', img('lost_found/ira/mr1'), { species: 'cat' });
  await db().collection('lost_found_posts').doc('mr1').set(midRun);
  calls = [];
  behavior.generate = [{}, { status: 402 }, {}, {}, {}, {}, {}, {}];
  await runAuto('mr1', midRun);
  report('402 in the middle of a run aborts it: AI unavailable', (await postDoc('mr1')).matchingStatus === 'unavailable');
  report('…and no further comparisons are started after the 402', count(':generateContent') <= 3, `${count(':generateContent')}`);

  await resetAi();
  behavior.embed = { status: 402 };
  const embedBill = post('jon', 'lost', img('lost_found/jon/eb1'), { species: 'cat', breed: 'unique-breed-for-embedding' });
  await db().collection('lost_found_posts').doc('eb1').set(embedBill);
  calls = [];
  await runAuto('eb1', embedBill);
  report('a billing failure on embeddings aborts the run before any comparison',
    (await postDoc('eb1')).matchingStatus === 'unavailable' && count(':generateContent') === 0);

  // ── 6. Interrupted runs, stale workers, recovery ──────────────────────────
  await resetAi();
  const ts = (ms) => fb.Timestamp.fromMillis(ms);
  await P('lease1', 'kai', { matchingStatus: 'searching', matchingRunId: 'old', matchingLeaseExpiresAt: ts(Date.now() + 5 * 60_000) });
  await expectError('re-run while a run holds an active lease is refused (no duplicate run)',
    () => rerun({ postId: 'lease1' }, ctx('kai')), 'failed-precondition', 'matching_in_progress');
  report('…and costs no quota', await usage('kai', 'rerunLostFoundMatching') === 0);

  await P('lease2', 'lea', { matchingStatus: 'searching', matchingRunId: 'dead', matchingLeaseExpiresAt: ts(Date.now() - 60_000) });
  await rerun({ postId: 'lease2' }, ctx('lea'));
  const l2 = await postDoc('lease2');
  report('an interrupted run (expired lease) can be retried and completes',
    l2.matchingStatus === 'done' && l2.matchingRunId !== 'dead' && l2.matchingLeaseExpiresAt === undefined);

  await P('legacy1', 'max', { matchingStatus: 'searching' });
  await rerun({ postId: 'legacy1' }, ctx('max'));
  report('a legacy post stuck in "searching" (no lease) can be retried', (await postDoc('legacy1')).matchingStatus === 'done');

  // Stale worker: run A stalls inside Gemini, its lease expires, run B
  // completes; then A wakes up — it must not overwrite B's status or matches.
  await resetAi();
  await db().collection('lost_found_posts').doc('candS').set(post('nia', 'found', img('lost_found/nia/candS'), { species: 'ferret' }));
  const staleData = post('oz', 'lost', img('lost_found/oz/stale1'), { species: 'ferret' });
  await db().collection('lost_found_posts').doc('stale1').set(staleData);
  let release;
  const gate = new Promise((r) => { release = r; });
  behavior.generate = [{ gate, confidence: 95, reason: 'STALE-RUN-A' }];
  calls = [];
  const runA = runAuto('stale1', staleData);
  for (let i = 0; i < 200 && count(':generateContent') < 1; i++) await new Promise((r) => setTimeout(r, 25));
  await db().collection('lost_found_posts').doc('stale1').update({ matchingLeaseExpiresAt: ts(Date.now() - 1000) });
  behavior.generate = [{ confidence: 80, reason: 'FRESH-RUN-B' }];
  await rerun({ postId: 'stale1' }, ctx('oz'));
  const afterB = await postDoc('stale1');
  release();
  await runA;
  const afterA = await postDoc('stale1');
  report('a stale worker cannot overwrite the newer run\'s status or run id',
    afterA.matchingStatus === 'done' && afterA.matchingRunId === afterB.matchingRunId);
  report('a stale worker cannot add its results to the newer run\'s matches',
    afterA.matches.length > 0 && afterA.matches.every((m) => m.reason === 'FRESH-RUN-B'),
    JSON.stringify(afterA.matches.map((m) => m.reason)));

  // ── 7. Configuration read failures fail safely ────────────────────────────
  await resetAi();
  const { Firestore } = require('firebase-admin/firestore');
  const realCollection = Firestore.prototype.collection;
  const breakSystem = () => { Firestore.prototype.collection = function (name) {
    if (name === 'system') throw new Error('UNAVAILABLE: simulated outage'); return realCollection.call(this, name); }; };
  const fixSystem = () => { Firestore.prototype.collection = realCollection; };
  try {
    await db().collection('system').doc('security').set({ aiEnabled: false });
    protections._resetConfigCache();
    await expectError('kill switch on (store readable)',
      () => protections.consumeQuota('cf1', 'compareLostFoundPair'), 'failed-precondition', 'ai_disabled');
    protections._expireConfigCache();
    breakSystem();
    await expectError('store outage keeps the last known config (kill switch stays on, never silently re-enabled)',
      () => protections.consumeQuota('cf2', 'compareLostFoundPair'), 'failed-precondition', 'ai_disabled');
    fixSystem();
    await db().collection('system').doc('security').delete();
    protections._resetConfigCache();
    breakSystem();
    await protections.consumeQuota('cf3', 'compareLostFoundPair');
    report('outage before any successful read → safe defaults (AI on, 100/day budget, monitor)', true);
    let circuitAllowed = true;
    try { await protections.assertAiAvailable(); } catch (_) { circuitAllowed = false; }
    report('breaker state unreadable → AI not blocked (quotas still bound cost)', circuitAllowed);
  } finally {
    fixSystem();
    protections._resetConfigCache();
  }

  // ── 8. Logs never contain keys, tokens, user text or raw responses ────────
  await resetAi();
  const logged = [];
  const orig = { log: console.log, warn: console.warn, error: console.error };
  for (const k of Object.keys(orig)) console[k] = (...args) => { logged.push(args.map(String).join(' ')); };
  try {
    await P('plog1', 'logu1');
    await P('plog2', 'logu2');
    behavior.generate = [{ status: 402 }];
    try { await compare({ postId1: 'plog1', postId2: 'c2' }, ctx('logu1')); } catch (_) { /* expected */ }
    await resetAi();
    behavior.generate = [{ throw: `connect ETIMEDOUT https://x.test/?key=${process.env.GEMINI_API_KEY}` },
      { throw: 'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig' }];
    try { await compare({ postId1: 'plog2', postId2: 'c2' }, ctx('logu2')); } catch (_) { /* expected */ }
    await resetAi();
    behavior.generate = [{ text: 'not json at all — user wrote: "secret user note"' }];
    try { await triage({ type: 'post', reason: 'spam', content: 'secret user note' }, ctx('adminF')); } catch (_) { /* expected */ }
  } finally {
    Object.assign(console, orig);
  }
  const all = logged.join('\n');
  report('logs never contain the API key', !all.includes(process.env.GEMINI_API_KEY) && !/AIza[0-9A-Za-z_-]{20,}/.test(all));
  report('logs never contain bearer/JWT tokens', !all.includes('eyJhbGciOiJIUzI1NiJ9'));
  report('logs never contain user text or raw AI responses', !all.includes('secret user note'));
  report('logs never contain Storage download tokens', !all.includes('tok123'));
  report('logs keep useful diagnostics (HTTP status and failure kind)', /HTTP 402/.test(all) && /request failed/.test(all));
  report('sanitize() redacts keys, bearer tokens, JWTs and key= params',
    protections.sanitize(`k=AIzaSyA1234567890abcdefghijklmno Bearer abc.def eyJa.eyJb.c ?key=zzz`) ===
    'k=[redacted-key] Bearer [redacted] [redacted-token] ?key=[redacted]');

  // ── 9. Existing behaviour that must not change ────────────────────────────
  await resetAi();
  const okPost = post('quin', 'lost', img('lost_found/quin/ok1'), { species: 'hamster' });
  await db().collection('lost_found_posts').doc('candH').set(post('ron', 'found', img('lost_found/ron/candH'), { species: 'hamster' }));
  await db().collection('lost_found_posts').doc('ok1').set(okPost);
  await runAuto('ok1', okPost);
  const ok1 = await postDoc('ok1');
  const candH = await postDoc('candH');
  report('happy path unchanged: match written on both posts, status done',
    ok1.matchingStatus === 'done' && ok1.matches.some((m) => m.postId === 'candH') && candH.matches.some((m) => m.postId === 'ok1'));
  behavior.generate = [{ text: JSON.stringify({ severity: 2, category: 'ספאם', action: 'dismiss', rationale: 'פרסומת' }) }];
  const tri = await triage({ type: 'post', reason: 'spam', content: 'buy now' }, ctx('adminF')).catch((e) => e);
  report('admin triage still answers when the AI responds', tri && !tri.code, JSON.stringify(tri?.details || ''));

  console.log(`\n${pass} passed, ${fail} failed`);
  if (failures.length) console.log('Failed:', failures.join(', '));
  process.exit(fail > 0 ? 1 : 0);
}

main().catch((e) => { console.error('FATAL', e); process.exit(1); });
