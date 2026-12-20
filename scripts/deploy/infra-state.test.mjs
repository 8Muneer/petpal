// Offline tests for the infrastructure diff rules (no network, no credentials).
import assert from 'node:assert/strict';
import { diffStates } from './infra-state.mjs';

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
console.log(`${n} passed, 0 failed`);
