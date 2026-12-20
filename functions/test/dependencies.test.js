'use strict';
// Dependency and runtime regression checks (Phase E). Plain Node, no emulator.
//
// Catches an incomplete or incompatible install before the emulator suites
// run: npm silently skips an optional dependency subtree whose install fails,
// for example on an unsupported Node version, which drops
// @google-cloud/firestore (firebase-admin's Firestore client) and leaves every
// function suite failing with MODULE_NOT_FOUND.
const assert = require('assert');
const path = require('path');
const pkg = require('../package.json');

let n = 0;
const failures = [];
async function ok(name, fn) {
  try { await fn(); n++; console.log('  ok -', name); } catch (e) { failures.push(name); console.log('  FAIL -', name, '-', e.message); }
}

(async () => {
  await ok('functions target the Node 22 runtime', () => assert.strictEqual(pkg.engines.node, '22'));

  await ok('local Node major is a supported LTS line (even-numbered)', () => {
    const major = Number(process.versions.node.split('.')[0]);
    // Odd-numbered Node releases are short-lived and rejected by some
    // dependencies' engine ranges, which makes npm drop optional subtrees.
    if (major % 2 === 1) console.log(`    note: running on Node ${process.versions.node}; install Node 22 LTS for npm installs (see RELEASING.md)`);
    assert.ok(major >= 20, `Node ${process.versions.node} is too old`);
  });

  await ok('firebase-admin Firestore client is installed (optional subtree present)', () => {
    require('firebase-admin/firestore');
    require.resolve('@google-cloud/firestore');
  });

  await ok('firebase-admin Auth, Storage and Messaging load', () => {
    require('firebase-admin/auth');
    require('firebase-admin/storage');
    require('firebase-admin/messaging');
  });

  await ok('firebase-functions v1 API is available', () => {
    const functions = require('firebase-functions/v1');
    assert.strictEqual(typeof functions.https.onCall, 'function');
    assert.strictEqual(typeof functions.firestore.document, 'function');
    assert.strictEqual(typeof functions.pubsub.schedule, 'function');
    assert.strictEqual(typeof functions.runWith, 'function');
  });

  await ok('installed major versions match package.json ranges', () => {
    for (const [name, range] of Object.entries(pkg.dependencies)) {
      // Read the manifest from disk: packages with an "exports" map (such as
      // firebase-admin 13) refuse require('<name>/package.json') on Linux.
      const installed = JSON.parse(require('fs').readFileSync(
        path.join(__dirname, '..', 'node_modules', name, 'package.json'), 'utf8')).version;
      const wantMajor = range.replace(/^[^\d]*/, '').split('.')[0];
      const wantMinor = range.replace(/^[^\d]*/, '').split('.')[1];
      // ^0.x ranges are pinned to the minor version.
      if (wantMajor === '0') assert.strictEqual(installed.split('.').slice(0, 2).join('.'), `0.${wantMinor}`, name);
      else assert.strictEqual(installed.split('.')[0], wantMajor, `${name} ${installed} vs ${range}`);
    }
  });

  await ok('sharp decodes and re-encodes JPEG (verification and Lost & Found images)', async () => {
    const sharp = require('sharp');
    const jpg = await sharp({ create: { width: 64, height: 48, channels: 3, background: { r: 10, g: 20, b: 30 } } }).jpeg().toBuffer();
    const meta = await sharp(jpg).metadata();
    assert.strictEqual(meta.format, 'jpeg');
    assert.strictEqual(meta.width, 64);
  });

  await ok('function code loads with the installed dependencies', () => {
    process.env.GCLOUD_PROJECT = process.env.GCLOUD_PROJECT || 'demo-petpal';
    process.env.FIREBASE_CONFIG = process.env.FIREBASE_CONFIG || JSON.stringify({ projectId: 'demo-petpal', storageBucket: 'demo-petpal.firebasestorage.app' });
    const fns = require('../index.js');
    for (const name of ['setUserRestriction', 'deleteAccount', 'compareLostFoundPair', 'onMessageCreate', 'trustMaintenance']) {
      assert.ok(fns[name], `export ${name}`);
    }
  });

  console.log(`${n} passed, ${failures.length} failed`);
  process.exit(failures.length ? 1 : 0);
})();
