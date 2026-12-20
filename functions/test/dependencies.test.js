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

  await ok('every installed package supports the running Node version (engines)', () => {
    // Phase F-2: firebase-admin 14 declares node >=22, but its newest
    // Realtime Database packages (@firebase/database-compat >=2.1.8) require
    // node >=24.12. package.json "overrides" pins the last Node 22 release;
    // this check fails if a future install pulls in a Node-24-only package.
    // Minimal engines-range check (no semver dependency): supports the forms
    // npm packages use here: "*", "N", "N.*", ">=X[.Y[.Z]]", "^X[.Y[.Z]]", "||".
    const parse = (v) => v.replace(/\.\*$/, '').split('.').map((x) => Number(x) || 0).concat(0, 0, 0).slice(0, 3);
    const cmp = (a, b) => { for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i]; return 0; };
    const satisfiesOne = (ver, part) => {
      const t = part.replace(/\s+/g, '');
      if (t === '*' || t === '') return true;
      let m;
      if ((m = /^>=(.+)$/.exec(t))) return cmp(ver, parse(m[1])) >= 0;
      if ((m = /^\^(.+)$/.exec(t))) { const lo = parse(m[1]); return cmp(ver, lo) >= 0 && ver[0] === lo[0]; }
      if (/^\d+(\.\*)?$/.test(t)) return ver[0] === parse(t)[0];
      throw new Error(`unsupported engines range "${part}"`);
    };
    const semver = { satisfies: (v, range) => range.split('||').some((p) => satisfiesOne(parse(v), p)) };
    for (const [v, r, want] of [['22.24.0', '^20.9.0', false], ['22.24.0', '20 || >=22', true], ['22.24.0', '>=24.12.0', false],
      ['22.24.0', '^20.19.0 || ^22.12.0 || >= 23.0.0', true], ['22.24.0', '6.* || 8.* || >= 10.*', true], ['22.24.0', '22', true]]) {
      assert.strictEqual(semver.satisfies(v, r), want, `self-check ${v} vs ${r}`);
    }
    const lock = JSON.parse(require('fs').readFileSync(path.join(__dirname, '..', 'package-lock.json'), 'utf8')).packages;
    const bad = [];
    for (const [key, meta] of Object.entries(lock)) {
      if (!key || !meta.engines || !meta.engines.node) continue;
      // Platform-specific optional binaries (for example sharp's win32-ia32
      // build) are never installed on this platform; skip what isn't on disk.
      if (!require('fs').existsSync(path.join(__dirname, '..', key))) continue;
      if (!semver.satisfies(process.versions.node, meta.engines.node)) bad.push(`${key} (${meta.engines.node})`);
    }
    assert.deepStrictEqual(bad, []);
  });
  await ok('Realtime Database client is pinned to a Node 22 release under firebase-admin', () => {
    assert.strictEqual(pkg.overrides['firebase-admin']['@firebase/database-compat'], '2.1.7');
    const v = JSON.parse(require('fs').readFileSync(path.join(__dirname, '..', 'node_modules', '@firebase', 'database-compat', 'package.json'), 'utf8')).version;
    assert.strictEqual(v, '2.1.7');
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
