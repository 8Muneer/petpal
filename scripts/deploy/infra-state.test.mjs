// Offline tests for the infrastructure guard (no internet, no credentials; the timeout tests use a local
// HTTP server on 127.0.0.1).
import assert from 'node:assert/strict';
import http from 'node:http';
import { diffStates, fetchJson, summarizeFunction, GUARD_VERSION } from './infra-state.mjs';

let n = 0;
const ok = (name, fn) => { fn(); n++; console.log(`  ok - ${name}`); };
const clone = (o) => JSON.parse(JSON.stringify(o));

const base = {
  takenAt: 't0', project: 'demo', projectNumber: '1',
  projectIam: [{ role: 'roles/owner', members: ['user:owner@example.com'] }, { role: 'roles/editor', members: ['serviceAccount:1-compute@developer.gserviceaccount.com'] }],
  enabledServices: ['cloudfunctions.googleapis.com', 'firestore.googleapis.com'],
  serviceAccounts: [{ email: 'app@demo.iam.gserviceaccount.com', disabled: false, userManagedKeys: [] }],
  functions: [
    { name: 'onUpload', runtime: 'nodejs22', memory: 256, trigger: { event: 'google.storage.object.finalize', resource: 'projects/_/buckets/demo-bucket' }, secrets: [], versionId: '2', updateTime: 'a', buildId: 'b1' },
    { name: 'triage', runtime: 'nodejs22', memory: 512, trigger: { https: 'default' }, secrets: [{ key: 'GEMINI_API_KEY', secret: 'GEMINI_API_KEY', version: '1' }], versionId: '5', updateTime: 'a', buildId: 'b2' },
  ],
  schedulerJobs: [{ name: 'firebase-schedule-trust-us-central1', schedule: 'every 60 minutes', timeZone: 'Asia/Jerusalem', state: 'ENABLED', target: 'x', userUpdateTime: 'u1', scheduleTime: 's1', lastAttemptTime: 'l1' }],
  secrets: [{ name: 'GEMINI_API_KEY', versions: ['1:ENABLED'], iam: [] }],
  buckets: [{ name: 'demo-bucket', uniform: false, metageneration: '2', iam: [], notifications: ['t|"ALL"'] }],
  extensionInstances: [], billing: { error: 'HTTP 403 PERMISSION_DENIED' },
};

ok('identical states pass (takenAt ignored)', () => {
  const b = clone(base); b.takenAt = 't1';
  assert.deepEqual(diffStates(base, b), []);
});
ok('expected redeploy passes; scheduler bookkeeping and storage re-registration are tolerated', () => {
  const b = clone(base);
  b.functions[0].versionId = '3'; b.functions[0].updateTime = 'c'; b.functions[1].versionId = '6';
  b.schedulerJobs[0].userUpdateTime = 'u2'; b.schedulerJobs[0].scheduleTime = 's2';
  b.buckets[0].metageneration = '3';
  assert.deepEqual(diffStates(base, b, ['onUpload', 'triage']), []);
});
ok('replay of 2026-12-17: Extensions API + two service-agent bindings are caught', () => {
  const b = clone(base);
  b.enabledServices = [...b.enabledServices, 'firebaseextensions.googleapis.com'].sort();
  b.projectIam[1].members.push('serviceAccount:1@cloudservices.gserviceaccount.com');
  b.projectIam.push({ role: 'roles/firebasemods.serviceAgent', members: ['serviceAccount:service-1@gcp-sa-firebasemods.iam.gserviceaccount.com'] });
  const p = diffStates(base, b, []);
  assert.ok(p.some((x) => x.includes('added firebaseextensions.googleapis.com')), p.join('\n'));
  assert.ok(p.some((x) => x.includes('projectIam: added roles/editor serviceAccount:1@cloudservices')), p.join('\n'));
  assert.ok(p.some((x) => x.includes('roles/firebasemods.serviceAgent')), p.join('\n'));
});
ok('unexpected or missing redeploys are caught', () => {
  const b = clone(base); b.functions[1].versionId = '6';
  assert.ok(diffStates(base, b, []).some((x) => x.includes('triage redeployed but not expected')));
  assert.ok(diffStates(base, clone(base), ['triage']).some((x) => x.includes('expected to be redeployed but unchanged')));
});
ok('function configuration, secret binding and trigger changes are caught even when expected', () => {
  for (const mut of [(f) => { f.memory = 1024; }, (f) => { f.secrets[0].version = '2'; }, (f) => { f.trigger = { event: 'x' }; }, (f) => { f.serviceAccount = 'other'; }]) {
    const b = clone(base); mut(b.functions[1]); b.functions[1].versionId = '6';
    assert.ok(diffStates(base, b, ['triage']).some((x) => x.includes('triage configuration changed')));
  }
});
ok('schedule, time zone and state changes are caught', () => {
  for (const [k, v] of [['schedule', 'every 24 hours'], ['timeZone', 'UTC'], ['state', 'PAUSED']]) {
    const b = clone(base); b.schedulerJobs[0][k] = v;
    assert.ok(diffStates(base, b, []).some((x) => x.includes('schedule/time zone/state/target changed')));
  }
});
ok('new service accounts, keys, secret versions, extensions, buckets and billing changes are caught', () => {
  const muts = [
    (s) => s.serviceAccounts.push({ email: 'new@demo.iam.gserviceaccount.com', disabled: false, userManagedKeys: [] }),
    (s) => { s.serviceAccounts[0].userManagedKeys = ['abcd1234']; },
    (s) => { s.secrets[0].versions.push('2:ENABLED'); },
    (s) => { s.extensionInstances = ['firestore-send-email']; },
    (s) => { s.buckets.push({ name: 'new-bucket', metageneration: '1' }); },
    (s) => { s.billing = { enabled: true, account: 'billingAccounts/X' }; },
  ];
  for (const m of muts) { const b = clone(base); m(b); assert.ok(diffStates(base, b, []).length > 0, m.toString()); }
});
ok('a bucket metadata update without a Storage-triggered deploy is caught', () => {
  const b = clone(base); b.buckets[0].metageneration = '3';
  assert.ok(diffStates(base, b, ['triage']).some((x) => x.includes('metadata updated')));
});
ok('map key order from the API does not count as a change', () => {
  const a = clone(base); a.functions[1].labels = { x: '1', y: '2' };
  const b = clone(base); b.functions[1].labels = { y: '2', x: '1' };
  assert.deepEqual(diffStates(a, b), []);
  b.functions[1].labels = { y: '2', x: 'changed' };
  assert.ok(diffStates(a, b).some((x) => x.includes('triage configuration changed')));
});

// ── F-5.1 regressions ──────────────────────────────────────────────────────
const HASH = 'firebase-functions-hash';
ok('F-5.1: an expected redeploy may change the source-hash label (F-5 step 1 false positive)', () => {
  const a = clone(base); a.functions[1].labels = { 'deployment-tool': 'cli-firebase', [HASH]: 'aaa' };
  const b = clone(a); b.functions[1].labels[HASH] = 'bbb'; b.functions[1].versionId = '6';
  assert.deepEqual(diffStates(a, b, ['triage']), []);
});
ok('F-5.1: a source-hash change on a function NOT expected to redeploy is still caught', () => {
  const a = clone(base); a.functions[1].labels = { [HASH]: 'aaa' };
  const b = clone(a); b.functions[1].labels[HASH] = 'bbb';
  assert.ok(diffStates(a, b, []).some((x) => x.includes('triage configuration changed')));
  // expected, but the deploy didn't happen (no version bump): the label alone may not change either
  assert.ok(diffStates(a, b, ['triage']).some((x) => x.includes('triage configuration changed')));
});
ok('F-5.1: other label changes are caught even on an expected redeploy', () => {
  const a = clone(base); a.functions[1].labels = { 'deployment-tool': 'cli-firebase', [HASH]: 'aaa' };
  const b = clone(a); b.functions[1].labels = { 'deployment-tool': 'console', [HASH]: 'bbb' }; b.functions[1].versionId = '6';
  assert.ok(diffStates(a, b, ['triage']).some((x) => x.includes('triage configuration changed')));
  const c = clone(a); c.functions[1].labels = { ...a.functions[1].labels, [HASH]: 'bbb', extra: '1' }; c.functions[1].versionId = '6';
  assert.ok(diffStates(a, c, ['triage']).some((x) => x.includes('triage configuration changed')));
});
ok('F-5.1: retry is reported from failurePolicy.retry (an empty failurePolicy = retries off)', () => {
  const ev = (failurePolicy) => summarizeFunction({ name: 'projects/p/locations/l/functions/f', eventTrigger: { eventType: 'e', resource: 'r', ...(failurePolicy === undefined ? {} : { failurePolicy }) } });
  assert.equal(ev({}).trigger.retry, false, 'live production shape: failurePolicy {}');
  assert.equal(ev(undefined).trigger.retry, false);
  assert.equal(ev({ retry: {} }).trigger.retry, true);
  assert.deepEqual(summarizeFunction({ name: 'x/h', httpsTrigger: {} }).trigger, { https: 'default' });
});
ok('F-5.1: summarizeFunction records names only, never env values', () => {
  const s = summarizeFunction({ name: 'x/f', httpsTrigger: {}, environmentVariables: { GEMINI_KEY: 'secret-value' } });
  assert.deepEqual(s.envVarNames, ['GEMINI_KEY']);
  assert.ok(!JSON.stringify(s).includes('secret-value'));
});
ok('F-5.1: snapshots from different guard versions are refused, not silently compared', () => {
  const a = clone(base); const b = clone(base); b.guardVersion = GUARD_VERSION;
  const p = diffStates(a, b);
  assert.equal(p.length, 1); assert.ok(p[0].startsWith('guardVersion:'));
  a.guardVersion = GUARD_VERSION;
  assert.deepEqual(diffStates(a, b), []);
});

async function withServer(handler, fn) {
  const srv = http.createServer(handler);
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try { return await fn(`http://127.0.0.1:${srv.address().port}`); } finally { srv.closeAllConnections?.(); await new Promise((r) => srv.close(r)); }
}
const okAsync = async (name, fn) => { await fn(); n++; console.log(`  ok - ${name}`); };
const fast = { timeoutMs: 300, attempts: 2, backoffMs: 10 };

// ── F-5.2: expected rules releases ─────────────────────────────────────────
const withRules = (s) => ({ ...clone(s), rulesReleases: [{ name: 'cloud.firestore', ruleset: 'r-fs-1' }, { name: 'firebase.storage/demo-bucket', ruleset: 'r-st-1' }] });
ok('F-5.2: an unexpected new ruleset stops the rollout', () => {
  const a = withRules(base); const b = clone(a); b.rulesReleases[0].ruleset = 'r-fs-2';
  assert.ok(diffStates(a, b).some((x) => x.includes('cloud.firestore has a new ruleset but was not expected')));
});
ok('F-5.2: --expect-rules firestore allows only the Firestore release to change', () => {
  const a = withRules(base); const b = clone(a); b.rulesReleases[0].ruleset = 'r-fs-2';
  assert.deepEqual(diffStates(a, b, [], { expectRules: ['firestore'] }), []);
  const c = clone(b); c.rulesReleases[1].ruleset = 'r-st-2';
  assert.ok(diffStates(a, c, [], { expectRules: ['firestore'] }).some((x) => x.includes('firebase.storage/demo-bucket has a new ruleset but was not expected')));
  assert.deepEqual(diffStates(a, c, [], { expectRules: ['firestore', 'storage'] }), []);
});
ok('F-5.2: an expected release that did not change, or a new/removed release, stops the rollout', () => {
  const a = withRules(base);
  assert.ok(diffStates(a, clone(a), [], { expectRules: ['storage'] }).some((x) => x.includes('expected to change but unchanged')));
  const b = clone(a); b.rulesReleases.push({ name: 'cloud.firestore/restore-check', ruleset: 'r-x' });
  assert.ok(diffStates(a, b, [], {}).some((x) => x.includes('cloud.firestore/restore-check added')));
  assert.ok(diffStates(a, clone(a), [], { expectRules: ['cloud.firestore/other'] }).some((x) => x.includes('expected release cloud.firestore/other not found')));
});

await okAsync('F-5.1: an endpoint that never answers yields {error:"timeout"} instead of hanging', async () => {
  let hits = 0;
  await withServer(() => { hits++; /* never respond */ }, async (url) => {
    const t0 = Date.now();
    assert.deepEqual(await fetchJson(url, fast), { error: 'timeout' });
    assert.ok(Date.now() - t0 < 3000, 'bounded');
    assert.equal(hits, 2, 'retried');
  });
});
await okAsync('F-5.1: a body that stalls after the headers also times out', async () => {
  await withServer((req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.write('{"a":'); }, async (url) => {
    assert.deepEqual(await fetchJson(url, fast), { error: 'timeout' });
  });
});
await okAsync('F-5.1: a transient 503 then success is retried; 4xx is returned at once', async () => {
  let i = 0;
  await withServer((req, res) => { i++; if (i === 1) { res.writeHead(503); res.end(); } else { res.writeHead(200); res.end('{"ok":1}'); } }, async (url) => {
    assert.deepEqual(await fetchJson(url, fast), { ok: 1 });
  });
  await withServer((req, res) => { res.writeHead(403); res.end('{"error":{"status":"PERMISSION_DENIED"}}'); }, async (url) => {
    assert.deepEqual(await fetchJson(url, fast), { error: 'HTTP 403 PERMISSION_DENIED' });
  });
});
await okAsync('F-5.1: a refused connection is "unreachable", not "timeout"', async () => {
  const srv = http.createServer(); await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port; await new Promise((r) => srv.close(r));
  assert.deepEqual(await fetchJson(`http://127.0.0.1:${port}`, fast), { error: 'unreachable' });
});
console.log(`${n} passed, 0 failed`);
