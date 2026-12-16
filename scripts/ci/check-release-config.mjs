#!/usr/bin/env node
// Release-configuration guard (Phase E). Runs in CI and locally:
//   node scripts/ci/check-release-config.mjs
// Fails (exit 1) when the repository is in a state that could leak signing
// material or credentials, ship a store build with the wrong identity, send
// crash reports before they are approved, or deploy to production from CI.
// Reads files only; needs no network and no credentials.
import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (p) => readFileSync(join(root, p), 'utf8');
const failures = [];
const passes = [];
const check = (name, ok, detail = '') => (ok ? passes : failures).push(detail ? `${name}: ${detail}` : name);

const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: root }).toString().split('\0').filter(Boolean);

// 1. No signing material or credentials in git.
const secretFile = /(^|\/)(key\.properties|.*\.(jks|keystore|p12|p8|pem|mobileprovision))$|(^|\/)\.env(\..*)?$|service[-_]?account.*\.json$/i;
const trackedSecrets = tracked.filter((f) => secretFile.test(f));
check('no keystores, key.properties, .env or service-account files tracked', trackedSecrets.length === 0, trackedSecrets.join(', '));

const textual = tracked.filter((f) => /\.(dart|kts|gradle|js|cjs|mjs|ts|json|ya?ml|xml|plist|properties|sh|rules|md)$/i.test(f) && !f.endsWith('pubspec.lock') && !f.endsWith('package-lock.json'));
const privateKeyHits = textual.filter((f) => {
  try { return /-----BEGIN (RSA |EC |OPENSSH |ENCRYPTED )?PRIVATE KEY-----/.test(read(f)); } catch { return false; }
});
check('no private keys in tracked files', privateKeyHits.length === 0, privateKeyHits.join(', '));

// 2. Release signing reads credentials from outside git only.
const gradle = read('android/app/build.gradle.kts');
check('gradle has no hard-coded signing passwords', !/(storePassword|keyPassword)\s*=\s*"/.test(gradle));
check('release build has an upload-key config with a strict mode', /hasUploadKey/.test(gradle) && /requireReleaseSigning/.test(gradle));

// 3. One application identity everywhere.
const appId = (gradle.match(/applicationId\s*=\s*"([^"]+)"/) || [])[1];
const namespace = (gradle.match(/namespace\s*=\s*"([^"]+)"/) || [])[1];
const gs = JSON.parse(read('android/app/google-services.json'));
const gsPackages = gs.client.map((c) => c.client_info.android_client_info.package_name);
check('Android applicationId is registered in google-services.json', !!appId && gsPackages.includes(appId), `${appId} vs ${gsPackages.join(',')}`);
check('Android namespace matches applicationId', namespace === appId, `${namespace} vs ${appId}`);
const pbx = read('ios/Runner.xcodeproj/project.pbxproj');
const iosIds = [...new Set([...pbx.matchAll(/PRODUCT_BUNDLE_IDENTIFIER = ([^;]+);/g)].map((m) => m[1]).filter((x) => !x.endsWith('.RunnerTests')))];
const options = read('lib/firebase_options.dart');
const optionsIos = (options.match(/iosBundleId:\s*'([^']+)'/) || [])[1];
check('iOS bundle id matches firebase_options.dart', iosIds.length === 1 && iosIds[0] === optionsIos, `${iosIds.join(',')} vs ${optionsIos}`);
const productionProject = (options.match(/projectId:\s*'([^']+)'/) || [])[1];
check('firebase_options.dart targets one production project', productionProject === 'petpal-platform', productionProject);

// 4. Crash reporting stays off until approved.
check('Android Crashlytics collection is off by default',
  /firebase_crashlytics_collection_enabled"\s*\n?\s*android:value="false"/.test(read('android/app/src/main/AndroidManifest.xml')));
check('iOS Crashlytics collection is off by default',
  /<key>FirebaseCrashlyticsCollectionEnabled<\/key>\s*<false\/>/.test(read('ios/Runner/Info.plist')));
check('Crash reporting needs an explicit build opt-in',
  /bool\.fromEnvironment\('PETPAL_CRASH_REPORTING'\)/.test(read('lib/core/monitoring/crash_reporting.dart')));

// 5. Emulator cleartext is never in the release manifest.
check('release manifest does not allow cleartext traffic',
  !/usesCleartextTraffic="true"|networkSecurityConfig/.test(read('android/app/src/main/AndroidManifest.xml')));

// 6. iOS asks only for the permissions it uses.
check('no "Always" location permission on iOS', !/NSLocationAlways/.test(read('ios/Runner/Info.plist')));

// 6b. Platform XML stays parseable: "--" inside an XML comment breaks the
//     Android manifest merger (and plist parsing) at build time.
const xmlFiles = tracked.filter((f) => /(^android\/app\/src\/.*\.xml|^ios\/Runner\/Info\.plist)$/.test(f));
const badComments = xmlFiles.filter((f) => [...read(f).matchAll(/<!--([\s\S]*?)-->/g)].some((m) => m[1].includes('--')));
check('no "--" inside XML comments (Android manifests, resources, Info.plist)', badComments.length === 0, badComments.join(', '));

// 7. CI never deploys: production deployment stays manual and approved.
const workflows = tracked.filter((f) => f.startsWith('.github/workflows/'));
const deploying = workflows.filter((f) => /firebase\s+deploy|functions:delete|gcloud\s+(projects|iam|functions\s+deploy)|FIREBASE_TOKEN|GOOGLE_APPLICATION_CREDENTIALS|credentials_json/i.test(read(f)));
check('no workflow deploys or holds cloud credentials', deploying.length === 0, deploying.join(', '));

// 8. Emulator suites can't reach production.
const pkg = JSON.parse(read('functions/package.json'));
const unsafeScripts = Object.entries(pkg.scripts).filter(([, v]) => v.includes('emulators:exec') && !v.includes('--project demo-petpal')).map(([k]) => k);
check('every emulator test script uses the demo project', unsafeScripts.length === 0, unsafeScripts.join(', '));
check('emulator guard exists', existsSync(join(root, 'functions/test/_emulator-guard.cjs')));

// 8b. One Node version everywhere: functions engines, .nvmrc, CI. engine-strict
//     makes npm refuse other versions instead of silently dropping optional
//     dependency subtrees (firebase-admin's Firestore client).
const nodePin = existsSync(join(root, '.nvmrc')) ? read('.nvmrc').trim() : '';
const ciNode = (workflows.map(read).join('\n').match(/NODE_VERSION:\s*'(\d+)'/) || [])[1];
check('Node version is pinned consistently (engines, .nvmrc, CI)', pkg.engines && pkg.engines.node === nodePin && ciNode === nodePin,
  `engines=${pkg.engines && pkg.engines.node} .nvmrc=${nodePin} ci=${ciNode}`);
check('functions npm installs are engine-strict',
  existsSync(join(root, 'functions/.npmrc')) && /^engine-strict=true$/m.test(read('functions/.npmrc')));

// 8c. CI runs with a read-only token and never uses repository secrets.
const wfText = workflows.map(read).join('\n');
check('workflows use a read-only token and no secrets',
  /^permissions:\s*\n\s+contents:\s*read\s*$/m.test(wfText) && !/\$\{\{\s*secrets\./.test(wfText) && !/pull_request_target/.test(wfText));

// 9. Store builds need a permanent identity. Google Play rejects com.example.*;
//    the identifier migration waits for the owner's decision, so normal CI
//    only warns and `--store` (a future store-release check) fails.
const exampleId = [appId, ...iosIds].some((id) => id && id.startsWith('com.example.'));
if (process.argv.includes('--store')) {
  check('application identity is not a com.example placeholder (store build)', !exampleId, `${appId} / ${iosIds.join(',')}`);
} else if (exampleId) {
  console.log(`  WARN application id is still a placeholder (${appId}); a store build is blocked until it is migrated`);
}

for (const p of passes) console.log(`  ok   ${p}`);
for (const f of failures) console.log(`  FAIL ${f}`);
console.log(`${passes.length} passed, ${failures.length} failed`);
process.exit(failures.length ? 1 : 0);
