'use strict';
// Plain Node (no emulator): the isolation guard rejects anything that could reach a real project.
const assert = require('assert');
const { problems, PROJECT_ID } = require('./_emulator-guard.cjs');
let n = 0;
const ok = (name, fn) => { fn(); n++; console.log('  ok -', name); };
const local = { FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080', GCLOUD_PROJECT: 'demo-petpal' };
ok('project id is a demo- id', () => assert.ok(PROJECT_ID.startsWith('demo-')));
ok('local emulator + demo project passes', () => assert.deepStrictEqual(problems(local), []));
ok('storage emulator URL form passes', () => assert.deepStrictEqual(problems({ STORAGE_EMULATOR_HOST: 'http://127.0.0.1:9199' }), []));
ok('no emulator host is refused', () => assert.strictEqual(problems({ GCLOUD_PROJECT: 'demo-petpal' }).length, 1));
ok('remote emulator host is refused', () => assert.ok(problems({ ...local, FIRESTORE_EMULATOR_HOST: 'firestore.googleapis.com:443' }).length));
ok('real project id is refused', () => assert.ok(problems({ ...local, GCLOUD_PROJECT: 'petpal-platform' }).length));
ok('real project in GOOGLE_CLOUD_PROJECT is refused', () => assert.ok(problems({ ...local, GOOGLE_CLOUD_PROJECT: 'petpal-platform' }).length));
ok('real project in FIREBASE_CONFIG is refused', () => assert.ok(problems({ ...local, FIREBASE_CONFIG: '{"projectId":"petpal-platform"}' }).length));
ok('no suite names the production project', () => {
  const fs = require('fs'); const path = require('path');
  for (const f of fs.readdirSync(__dirname).filter((x) => /\.test\.(m?js)$/.test(x) && x !== 'emulator-guard.test.js')) {
    assert.ok(!fs.readFileSync(path.join(__dirname, f), 'utf8').includes('petpal-' + 'platform'), f);
  }
});
ok('every emulator npm script uses the demo project', () => {
  const scripts = require('../package.json').scripts;
  for (const [k, v] of Object.entries(scripts)) if (v.includes('emulators:exec')) assert.ok(v.includes('--project demo-petpal'), k);
});
ok('every emulator npm script starts through the Java 21 launcher', () => {
  const scripts = require('../package.json').scripts;
  for (const [k, v] of Object.entries(scripts)) {
    if (v.includes('emulators:exec')) assert.ok(v.includes('node functions/scripts/with-java21.cjs firebase emulators:exec'), k);
  }
});
console.log(`${n} passed, 0 failed`);
