#!/usr/bin/env node
// Application identifier migration (Phase E, STORE-2). Prepared, not run.
//
//   node scripts/release/change-app-id.mjs --to <new.id>            # dry run: lists every edit
//   node scripts/release/change-app-id.mjs --to <new.id> --apply    # edits the files locally
//
// Changes the LOCAL project only: Android applicationId + namespace + the
// Kotlin package folder, the iOS/macOS bundle ids, Linux APPLICATION_ID. It
// does not touch Firebase. Before --apply, the owner must have approved the
// identifier, and afterwards the new Android/iOS apps must be registered in
// the petpal-platform Firebase project (a production change that needs
// approval) and the config regenerated with:
//   flutterfire configure --project=petpal-platform --android-package-name=<id> --ios-bundle-id=<id>
// which rewrites android/app/google-services.json and lib/firebase_options.dart.
// Until then, scripts/ci/check-release-config.mjs fails (identity mismatch),
// so a half-migrated tree can't pass CI.
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, readdirSync, rmdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const args = process.argv.slice(2);
const to = args[args.indexOf('--to') + 1];
const apply = args.includes('--apply');
const FROM = 'com.example.petpal';

// Reverse-DNS, 2+ segments, each starting with a letter (Android rule; also valid for Apple).
const VALID = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;
if (!to || !VALID.test(to)) {
  console.error('usage: --to <id>, lowercase reverse-DNS such as com.yourcompany.petpal');
  process.exit(2);
}
if (to.startsWith('com.example.')) {
  console.error('com.example.* is rejected by Google Play');
  process.exit(2);
}

const edits = [
  ['android/app/build.gradle.kts', `namespace = "${FROM}"`, `namespace = "${to}"`],
  ['android/app/build.gradle.kts', `applicationId = "${FROM}"`, `applicationId = "${to}"`],
  [`android/app/src/main/kotlin/${FROM.replaceAll('.', '/')}/MainActivity.kt`, `package ${FROM}`, `package ${to}`],
  ['ios/Runner.xcodeproj/project.pbxproj', `PRODUCT_BUNDLE_IDENTIFIER = ${FROM};`, `PRODUCT_BUNDLE_IDENTIFIER = ${to};`],
  ['ios/Runner.xcodeproj/project.pbxproj', `PRODUCT_BUNDLE_IDENTIFIER = ${FROM}.RunnerTests;`, `PRODUCT_BUNDLE_IDENTIFIER = ${to}.RunnerTests;`],
  ['macos/Runner/Configs/AppInfo.xcconfig', `PRODUCT_BUNDLE_IDENTIFIER = ${FROM}`, `PRODUCT_BUNDLE_IDENTIFIER = ${to}`],
  ['macos/Runner.xcodeproj/project.pbxproj', `PRODUCT_BUNDLE_IDENTIFIER = ${FROM}.RunnerTests;`, `PRODUCT_BUNDLE_IDENTIFIER = ${to}.RunnerTests;`],
  ['linux/CMakeLists.txt', `set(APPLICATION_ID "${FROM}")`, `set(APPLICATION_ID "${to}")`],
];

let total = 0;
for (const [file, from, repl] of edits) {
  const p = join(root, file);
  if (!existsSync(p)) { console.log(`  skip  ${file} (missing)`); continue; }
  const s = readFileSync(p, 'utf8');
  const n = s.split(from).length - 1;
  total += n;
  console.log(`  ${n ? 'edit ' : 'none '} ${file}: ${n} × ${from}`);
  if (apply && n) writeFileSync(p, s.replaceAll(from, repl));
}

// Kotlin sources must live under the package path.
const oldDir = join(root, 'android/app/src/main/kotlin', ...FROM.split('.'));
const newDir = join(root, 'android/app/src/main/kotlin', ...to.split('.'));
console.log(`  move  ${oldDir.slice(root.length + 1)} -> ${newDir.slice(root.length + 1)}`);
if (apply && existsSync(oldDir)) {
  mkdirSync(newDir, { recursive: true });
  for (const f of readdirSync(oldDir)) renameSync(join(oldDir, f), join(newDir, f));
  // Remove now-empty parent folders of the old package.
  let d = oldDir;
  while (d.endsWith('kotlin') === false && existsSync(d) && readdirSync(d).length === 0) { rmdirSync(d); d = dirname(d); }
}

console.log(`${apply ? 'APPLIED' : 'DRY RUN'}: ${total} replacements.`);
console.log('Next (needs approval): register the new apps in Firebase, run flutterfire configure, add the SHA-256 of the upload and App Signing keys, register App Check, then run node scripts/ci/check-release-config.mjs --store.');
