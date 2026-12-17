#!/usr/bin/env node
// Infrastructure-state guard for production deployments (read-only).
//
//   node scripts/deploy/infra-state.mjs snapshot --project petpal-platform --out before.json
//   node scripts/deploy/infra-state.mjs diff before.json after.json --expect-functions a,b,c
//
// `snapshot` records a sanitized view of everything a Firebase deploy could touch:
// - project IAM, enabled APIs
// - service accounts and their user-managed keys
// - Cloud Functions (1st gen) and their triggers, settings and secret bindings
// - Cloud Scheduler jobs, Secret Manager metadata and secret IAM (never secret values)
// - rules releases, Firestore databases and indexes
// - Storage buckets, bucket IAM and notifications
// - Pub/Sub topics, Cloud Run services, Eventarc triggers
// - Firebase Extensions instances, App Check enforcement, billing linkage
// A section that can't be read is recorded as {error}, and a change in that error is also reported.
//
// `diff` exits 1 on ANY difference except:
//   * a new versionId/updateTime/buildId for the functions named in --expect-functions,
//   * scheduler bookkeeping (next/last run time, user update time) for those functions' jobs,
//   * a Storage bucket's metadata generation when a Storage-triggered function was deployed
//     (Cloud Functions re-registers the bucket notification).
// Anything else (an enabled API, an IAM binding, a new service account or key, a changed schedule, a new
// resource, a billing change) stops the rollout. Firebase CLI dry runs are NOT read-only (firebase-tools 15/16
// enable the Extensions API during `--dry-run` when firebase-functions >= 5 is used), so take the "before"
// snapshot before any CLI command, including dry runs.
//
// Credentials (never printed): $GOOGLE_OAUTH_ACCESS_TOKEN, else `gcloud auth print-access-token`, else the
// Firebase CLI sign-in (refresh token in the firebase-tools configstore, exchanged with the CLI's own client).
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const REGION = 'us-central1';

// ── auth ─────────────────────────────────────────────────────────────────────
async function accessToken() {
  if (process.env.GOOGLE_OAUTH_ACCESS_TOKEN) return process.env.GOOGLE_OAUTH_ACCESS_TOKEN;
  try { return execSync('gcloud auth print-access-token', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); } catch { /* not installed */ }
  const cfgPath = path.join(os.homedir(), '.config', 'configstore', 'firebase-tools.json');
  const refresh = JSON.parse(fs.readFileSync(cfgPath, 'utf8')).tokens?.refresh_token;
  if (!refresh) throw new Error('no credentials: sign in with `firebase login` or set GOOGLE_OAUTH_ACCESS_TOKEN');
  const api = require(path.join(execSync('npm root -g').toString().trim(), 'firebase-tools', 'lib', 'api.js'));
  const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: api.clientId(), client_secret: api.clientSecret(), refresh_token: refresh, grant_type: 'refresh_token' }) });
  if (!r.ok) throw new Error(`token exchange failed: HTTP ${r.status}`);
  return (await r.json()).access_token;
}

let TOKEN; let PROJECT;
async function get(url) {
  for (let i = 0; i < 4; i++) {
    const r = await fetch(url, { headers: { Authorization: `Bearer ${TOKEN}`, 'x-goog-user-project': PROJECT } }).catch((e) => ({ ok: false, status: 0, e }));
    if (r.status === 429 || r.status >= 500 || r.status === 0) { await new Promise((s) => setTimeout(s, 2000 * (i + 1))); continue; }
    const j = await r.json().catch(() => ({}));
    if (!r.ok) return { error: `HTTP ${r.status} ${j.error?.status || ''}`.trim() };
    return j;
  }
  return { error: 'unreachable' };
}
async function list(url, key) {
  let out = []; let page = '';
  do {
    const j = await get(url + (url.includes('?') ? '&' : '?') + (page ? `pageToken=${page}` : ''));
    if (j.error) return j;
    out = out.concat(j[key] || []); page = j.nextPageToken;
  } while (page);
  return out;
}
const tail = (name) => String(name || '').split('/').pop();
const sortBy = (a, k) => (Array.isArray(a) ? [...a].sort((x, y) => String(x[k]).localeCompare(String(y[k]))) : a);
const map = (a, f) => (Array.isArray(a) ? a.map(f) : a);

// ── snapshot ─────────────────────────────────────────────────────────────────
async function snapshot(project) {
  PROJECT = project; TOKEN = await accessToken();
  const proj = await get(`https://cloudresourcemanager.googleapis.com/v1/projects/${project}`);
  const num = proj.projectNumber;
  const s = { takenAt: new Date().toISOString(), project, projectNumber: num };

  const pol = await fetch(`https://cloudresourcemanager.googleapis.com/v1/projects/${project}:getIamPolicy`, {
    method: 'POST', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: '{"options":{"requestedPolicyVersion":3}}' }).then((r) => r.json());
  s.projectIam = pol.bindings ? sortBy(pol.bindings.map((b) => ({ role: b.role, members: [...b.members].sort(), ...(b.condition ? { condition: b.condition.expression } : {}) })), 'role') : { error: pol.error?.status };
  s.enabledServices = map(await list(`https://serviceusage.googleapis.com/v1/projects/${num}/services?filter=state:ENABLED&pageSize=200`, 'services'), (x) => tail(x.name));
  if (Array.isArray(s.enabledServices)) s.enabledServices.sort();

  const sas = await list(`https://iam.googleapis.com/v1/projects/${project}/serviceAccounts?pageSize=100`, 'accounts');
  s.serviceAccounts = Array.isArray(sas) ? [] : sas;
  if (Array.isArray(sas)) {
    for (const a of sortBy(sas, 'email')) {
      const k = await get(`https://iam.googleapis.com/v1/projects/${project}/serviceAccounts/${a.email}/keys?keyTypes=USER_MANAGED`);
      s.serviceAccounts.push({ email: a.email, disabled: !!a.disabled, userManagedKeys: k.error ? k : (k.keys || []).map((x) => tail(x.name).slice(0, 8)).sort() });
    }
  }

  const fns = await list(`https://cloudfunctions.googleapis.com/v1/projects/${project}/locations/-/functions?pageSize=100`, 'functions');
  s.functions = map(sortBy(fns, 'name'), (f) => ({
    name: tail(f.name), status: f.status, runtime: f.runtime, entryPoint: f.entryPoint, memory: f.availableMemoryMb, timeout: f.timeout,
    maxInstances: f.maxInstances, minInstances: f.minInstances, ingress: f.ingressSettings, serviceAccount: f.serviceAccountEmail,
    trigger: f.httpsTrigger ? { https: f.httpsTrigger.securityLevel || 'default' } : { event: f.eventTrigger?.eventType, resource: f.eventTrigger?.resource, retry: !!f.eventTrigger?.failurePolicy },
    envVarNames: Object.keys(f.environmentVariables || {}).sort(), labels: f.labels || {},
    secrets: (f.secretEnvironmentVariables || []).map((x) => ({ key: x.key, secret: x.secret, version: x.version })),
    versionId: f.versionId, updateTime: f.updateTime, buildId: f.buildId,
  }));
  if (Array.isArray(fns)) {
    s.functionInvokers = {};
    for (const f of fns) if (f.httpsTrigger) {
      const p = await get(`https://cloudfunctions.googleapis.com/v1/${f.name}:getIamPolicy`);
      s.functionInvokers[tail(f.name)] = p.error ? p : (p.bindings || []).map((b) => `${b.role}=${[...b.members].sort().join(',')}`).sort();
    }
  }
  s.schedulerJobs = map(sortBy(await list(`https://cloudscheduler.googleapis.com/v1/projects/${project}/locations/${REGION}/jobs`, 'jobs'), 'name'), (j) => ({
    name: tail(j.name), schedule: j.schedule, timeZone: j.timeZone, state: j.state, target: j.pubsubTarget?.topicName || j.httpTarget?.uri || null,
    retry: j.retryConfig || null, userUpdateTime: j.userUpdateTime, scheduleTime: j.scheduleTime, lastAttemptTime: j.lastAttemptTime }));

  const secrets = await list(`https://secretmanager.googleapis.com/v1/projects/${project}/secrets?pageSize=100`, 'secrets');
  s.secrets = Array.isArray(secrets) ? [] : secrets;
  if (Array.isArray(secrets)) for (const x of sortBy(secrets, 'name')) {
    const v = await list(`https://secretmanager.googleapis.com/v1/${x.name}/versions?pageSize=100`, 'versions');
    const iam = await get(`https://secretmanager.googleapis.com/v1/${x.name}:getIamPolicy`);
    s.secrets.push({ name: tail(x.name), replication: Object.keys(x.replication || {}), versions: map(v, (y) => `${tail(y.name)}:${y.state}`),
      iam: iam.error ? iam : (iam.bindings || []).map((b) => `${b.role}=${[...b.members].sort().join(',')}`).sort() });
  }

  s.rulesReleases = map(sortBy(await list(`https://firebaserules.googleapis.com/v1/projects/${project}/releases?pageSize=100`, 'releases'), 'name'), (r) => ({ name: r.name.split('/releases/')[1], ruleset: tail(r.rulesetName) }));
  const dbs = await get(`https://firestore.googleapis.com/v1/projects/${project}/databases`);
  s.firestoreDatabases = dbs.error ? dbs : sortBy((dbs.databases || []).map((d) => ({ name: tail(d.name), type: d.type, location: d.locationId, deleteProtection: d.deleteProtectionState, pitr: d.pointInTimeRecoveryEnablement })), 'name');
  const idx = await list(`https://firestore.googleapis.com/v1/projects/${project}/databases/(default)/collectionGroups/-/indexes`, 'indexes');
  s.firestoreIndexes = map(idx, (i) => `${i.name.split('/collectionGroups/')[1].split('/')[0]}|${i.queryScope}|${(i.fields || []).map((f) => f.fieldPath + ':' + (f.order || f.arrayConfig || f.vectorConfig && 'vector')).join(',')}|${i.state}`);
  if (Array.isArray(s.firestoreIndexes)) s.firestoreIndexes.sort();

  const buckets = await list(`https://storage.googleapis.com/storage/v1/b?project=${project}&maxResults=200`, 'items');
  s.buckets = Array.isArray(buckets) ? [] : buckets;
  if (Array.isArray(buckets)) for (const b of sortBy(buckets, 'name')) {
    const iam = await get(`https://storage.googleapis.com/storage/v1/b/${b.name}/iam`);
    const n = await get(`https://storage.googleapis.com/storage/v1/b/${b.name}/notificationConfigs`);
    s.buckets.push({ name: b.name, location: b.location, storageClass: b.storageClass, uniform: b.iamConfiguration?.uniformBucketLevelAccess?.enabled,
      publicAccessPrevention: b.iamConfiguration?.publicAccessPrevention, versioning: !!b.versioning?.enabled, lifecycle: b.lifecycle || null,
      softDelete: b.softDeletePolicy?.retentionDurationSeconds || null, retention: b.retentionPolicy || null, labels: b.labels || {}, cors: b.cors || null,
      metageneration: b.metageneration,
      iam: iam.error ? iam : (iam.bindings || []).map((x) => `${x.role}=${[...x.members].sort().join(',')}`).sort(),
      notifications: n.error ? n : (n.items || []).map((x) => `${tail(x.topic)}|${JSON.stringify(x.event_types || 'ALL')}`).sort() });
  }
  s.pubsubTopics = map(await list(`https://pubsub.googleapis.com/v1/projects/${project}/topics?pageSize=200`, 'topics'), (t) => tail(t.name));
  if (Array.isArray(s.pubsubTopics)) s.pubsubTopics.sort();
  s.cloudRunServices = map(await list(`https://run.googleapis.com/v2/projects/${project}/locations/-/services?pageSize=100`, 'services'), (x) => tail(x.name));
  s.eventarcTriggers = map(await list(`https://eventarc.googleapis.com/v1/projects/${project}/locations/-/triggers?pageSize=100`, 'triggers'), (x) => tail(x.name));
  s.extensionInstances = map(await list(`https://firebaseextensions.googleapis.com/v1beta/projects/${project}/instances?pageSize=100`, 'instances'), (x) => tail(x.name));
  s.appCheckServices = map(await list(`https://firebaseappcheck.googleapis.com/v1/projects/${num}/services?pageSize=100`, 'services'), (x) => `${tail(x.name)}:${x.enforcementMode || 'OFF'}`);
  const bill = await get(`https://cloudbilling.googleapis.com/v1/projects/${project}/billingInfo`);
  s.billing = bill.error ? bill : { enabled: !!bill.billingEnabled, account: bill.billingAccountName || null };
  return s;
}

// ── diff ─────────────────────────────────────────────────────────────────────
const VOLATILE_FN = ['versionId', 'updateTime', 'buildId'];
const VOLATILE_JOB = ['userUpdateTime', 'scheduleTime', 'lastAttemptTime'];
const STORAGE_EVENT = 'google.storage.object.finalize';

export function diffStates(a, b, expectFunctions = []) {
  const expected = new Set(expectFunctions);
  const problems = [];
  // Canonical comparison: Google APIs return map fields (e.g. function labels) in varying key order.
  const canon = (v) => (Array.isArray(v) ? v.map(canon) : v && typeof v === 'object'
    ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v);
  const eq = (x, y) => JSON.stringify(canon(x)) === JSON.stringify(canon(y));
  const byName = (arr) => (Array.isArray(arr) ? Object.fromEntries(arr.map((x) => [x.name, x])) : null);
  const strip = (o, keys) => Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)));
  const sections = new Set([...Object.keys(a), ...Object.keys(b)]);
  sections.delete('takenAt');

  for (const sec of sections) {
    const x = a[sec]; const y = b[sec];
    if (sec === 'functions' && Array.isArray(x) && Array.isArray(y)) {
      const A = byName(x); const B = byName(y);
      for (const n of new Set([...Object.keys(A), ...Object.keys(B)])) {
        if (!A[n] || !B[n]) { problems.push(`functions: ${n} ${A[n] ? 'removed' : 'added'}`); continue; }
        if (!eq(strip(A[n], VOLATILE_FN), strip(B[n], VOLATILE_FN))) problems.push(`functions: ${n} configuration changed`);
        const bumped = VOLATILE_FN.some((k) => A[n][k] !== B[n][k]);
        if (bumped && !expected.has(n)) problems.push(`functions: ${n} redeployed but not expected`);
        if (!bumped && expected.has(n)) problems.push(`functions: ${n} expected to be redeployed but unchanged`);
      }
      continue;
    }
    if (sec === 'schedulerJobs' && Array.isArray(x) && Array.isArray(y)) {
      const A = byName(x); const B = byName(y);
      for (const n of new Set([...Object.keys(A), ...Object.keys(B)])) {
        if (!A[n] || !B[n]) { problems.push(`schedulerJobs: ${n} ${A[n] ? 'removed' : 'added'}`); continue; }
        if (!eq(strip(A[n], VOLATILE_JOB), strip(B[n], VOLATILE_JOB))) problems.push(`schedulerJobs: ${n} schedule/time zone/state/target changed`);
      }
      continue;
    }
    if (sec === 'buckets' && Array.isArray(x) && Array.isArray(y)) {
      const storageFns = new Set((Array.isArray(b.functions) ? b.functions : []).filter((f) => f.trigger?.event === STORAGE_EVENT && expected.has(f.name))
        .map((f) => String(f.trigger.resource).split('/buckets/')[1]));
      const A = byName(x); const B = byName(y);
      for (const n of new Set([...Object.keys(A), ...Object.keys(B)])) {
        if (!A[n] || !B[n]) { problems.push(`buckets: ${n} ${A[n] ? 'removed' : 'added'}`); continue; }
        if (!eq(strip(A[n], ['metageneration']), strip(B[n], ['metageneration']))) problems.push(`buckets: ${n} configuration/IAM/notifications changed`);
        if (A[n].metageneration !== B[n].metageneration && !storageFns.has(n)) problems.push(`buckets: ${n} metadata updated (no Storage-triggered function was expected)`);
      }
      continue;
    }
    if (!eq(x, y)) {
      if (Array.isArray(x) && Array.isArray(y) && x.every((v) => typeof v !== 'object') && y.every((v) => typeof v !== 'object')) {
        const add = y.filter((v) => !x.includes(v)); const rem = x.filter((v) => !y.includes(v));
        problems.push(`${sec}: ${add.length ? 'added ' + add.join(', ') : ''}${add.length && rem.length ? '; ' : ''}${rem.length ? 'removed ' + rem.join(', ') : ''}`);
      } else if (sec === 'projectIam' && Array.isArray(x) && Array.isArray(y)) {
        const flat = (p) => p.flatMap((r) => r.members.map((m) => `${r.role}${r.condition ? '[cond]' : ''} ${m}`));
        const fx = flat(x); const fy = flat(y);
        fy.filter((v) => !fx.includes(v)).forEach((v) => problems.push(`projectIam: added ${v}`));
        fx.filter((v) => !fy.includes(v)).forEach((v) => problems.push(`projectIam: removed ${v}`));
      } else problems.push(`${sec}: changed`);
    }
  }
  return problems;
}

// ── cli ──────────────────────────────────────────────────────────────────────
async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const opt = (k) => { const i = rest.indexOf(k); return i >= 0 ? rest[i + 1] : undefined; };
  if (cmd === 'snapshot') {
    const project = opt('--project'); const out = opt('--out');
    if (!project || !out) throw new Error('usage: snapshot --project <id> --out <file>');
    const s = await snapshot(project);
    fs.writeFileSync(out, JSON.stringify(s, null, 2) + '\n');
    const unreadable = Object.entries(s).filter(([, v]) => v && v.error).map(([k, v]) => `${k} (${v.error})`);
    console.log(`snapshot ${out}: ${Array.isArray(s.functions) ? s.functions.length : '?'} functions, ${Array.isArray(s.enabledServices) ? s.enabledServices.length : '?'} APIs, ${Array.isArray(s.projectIam) ? s.projectIam.length : '?'} IAM roles${unreadable.length ? `; unreadable: ${unreadable.join(', ')}` : ''}`);
  } else if (cmd === 'diff') {
    const [fa, fb] = rest.filter((x) => !x.startsWith('--') && x !== opt('--expect-functions'));
    const expect = (opt('--expect-functions') || '').split(',').filter(Boolean);
    const problems = diffStates(JSON.parse(fs.readFileSync(fa, 'utf8')), JSON.parse(fs.readFileSync(fb, 'utf8')), expect);
    if (problems.length) { console.log(`STOP: ${problems.length} unexpected infrastructure change(s):\n  ${problems.join('\n  ')}`); process.exit(1); }
    console.log(`OK: no unexpected infrastructure changes${expect.length ? ` (${expect.length} functions redeployed as expected)` : ''}`);
  } else {
    console.log('usage: infra-state.mjs snapshot --project <id> --out <file> | diff <before> <after> [--expect-functions a,b]');
    process.exit(2);
  }
}
if (process.argv[1]?.replace(/\\/g, '/').endsWith('scripts/deploy/infra-state.mjs')) {
  main().catch((e) => { console.error('ERROR:', e.message); process.exit(1); });
}
