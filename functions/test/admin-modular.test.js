// Guard: function code, operator scripts and tests use the modular Firebase Admin
// SDK through ./firebase.js. firebase-admin 14 removes the namespaced API
// (`admin.firestore()`, `admin.firestore.FieldValue`, `admin.auth()`, ...), so a
// reintroduced namespaced call would break the next SDK upgrade. Runs offline.
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
let n = 0;
const ok = (name, fn) => { fn(); n++; console.log(`  ok - ${name}`); };

function sources() {
  const out = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(c|m)?js$/.test(e.name)) out.push(p);
    }
  };
  walk(ROOT);
  return out;
}
const rel = (p) => path.relative(ROOT, p).replace(/\\/g, '/');
const code = (src) => src.split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
const files = sources().filter((f) => rel(f) !== 'test/admin-modular.test.js');

ok('no file imports the namespaced firebase-admin root', () => {
  const bad = files.filter((f) => /require\(\s*['"]firebase-admin['"]\s*\)|from\s+['"]firebase-admin['"]/.test(code(fs.readFileSync(f, 'utf8'))));
  assert.deepStrictEqual(bad.map(rel), []);
});

ok('no namespaced Admin SDK calls (admin.firestore(), admin.auth(), admin.firestore.FieldValue, ...)', () => {
  const re = /\badmin\.(firestore|auth|storage|messaging|database|initializeApp|apps|app|credential|instanceId|machineLearning|securityRules|remoteConfig|projectManagement|appCheck)\b/;
  const bad = [];
  for (const f of files) {
    // test/verification-flow.test.mjs uses `admin` for a rules-unit-testing context, not the Admin SDK.
    if (rel(f) === 'test/verification-flow.test.mjs') continue;
    code(fs.readFileSync(f, 'utf8')).split('\n').forEach((l, i) => { if (re.test(l)) bad.push(`${rel(f)}:${i + 1}`); });
  }
  assert.deepStrictEqual(bad, []);
});

ok('Admin SDK entry points are imported only by firebase.js (runtime code)', () => {
  const runtime = files.filter((f) => !rel(f).startsWith('test/') && !rel(f).startsWith('scripts/'));
  const bad = runtime.filter((f) => rel(f) !== 'firebase.js' && /require\(\s*['"]firebase-admin\//.test(fs.readFileSync(f, 'utf8')));
  assert.deepStrictEqual(bad.map(rel), []);
});

ok('firebase.js exposes the services the code uses', () => {
  const fb = require('../firebase');
  for (const k of ['initApp', 'db', 'auth', 'storage', 'messaging', 'FieldValue', 'Timestamp', 'FieldPath', 'overrideForTests']) {
    assert.ok(fb[k], `missing ${k}`);
  }
  assert.strictEqual(typeof fb.FieldValue.serverTimestamp, 'function');
  assert.strictEqual(typeof fb.Timestamp.fromDate, 'function');
});

ok('test overrides are refused outside the emulators', () => {
  const fb = require('../firebase');
  const saved = process.env.FIRESTORE_EMULATOR_HOST;
  delete process.env.FIRESTORE_EMULATOR_HOST;
  try {
    assert.throws(() => fb.overrideForTests('messaging', () => ({})), /only available against the emulators/);
  } finally {
    if (saved !== undefined) process.env.FIRESTORE_EMULATOR_HOST = saved;
  }
});

console.log(`${n} passed, 0 failed`);
