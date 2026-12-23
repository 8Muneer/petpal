// F-5.2 rollback rehearsal (emulator): new rules → the currently deployed rules (05a56d7) → new rules,
// with revocation markers present the whole time. Shows that a rules rollback restores today's
// behaviour exactly (markers become inert) and that re-applying works. The old rules come from git
// history; on a shallow checkout (CI) the rehearsal is skipped. Run: npm run test:f52-rollback
import { initializeTestEnvironment, assertFails, assertSucceeds } from '@firebase/rules-unit-testing';
import { readFileSync } from 'fs';
import { execSync } from 'child_process';
import { setDoc, doc, getDoc } from 'firebase/firestore';
import { ref, uploadBytes } from 'firebase/storage';
import guard from './_emulator-guard.cjs';
guard.assertEmulatorOnly();

const DEPLOYED = '05a56d7';
let oldFs; let oldSt;
try {
  oldFs = execSync(`git show ${DEPLOYED}:firestore.rules`, { stdio: ['ignore', 'pipe', 'ignore'] }).toString();
  oldSt = execSync(`git show ${DEPLOYED}:storage.crossservice.rules`, { stdio: ['ignore', 'pipe', 'ignore'] }).toString();
} catch (_) {
  console.log(`SKIP: ${DEPLOYED} not in this checkout (shallow clone); run locally.`);
  process.exit(0);
}
const newFs = readFileSync('firestore.rules', 'utf8'); const newSt = readFileSync('storage.crossservice.rules', 'utf8');
if (oldFs === newFs) { console.log('FAIL: the new firestore.rules equal the deployed ones'); process.exit(1); }

const testEnv = await initializeTestEnvironment({ projectId: 'demo-petpal', firestore: { rules: newFs }, storage: { rules: newSt } });
let pass = 0; let fail = 0; const failures = [];
async function check(name, fn) { try { await fn(); pass++; console.log('PASS:', name); } catch (e) { fail++; failures.push(name); console.log('FAIL:', name, '—', e.message); } }
const NOW = Math.floor(Date.now() / 1000); const OLD = NOW - 1800;
const db = (uid) => testEnv.authenticatedContext(uid, { email_verified: true, auth_time: OLD }).firestore();
const st = (uid) => testEnv.authenticatedContext(uid, { auth_time: OLD, role: 'admin' }).storage();
const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
await testEnv.withSecurityRulesDisabled(async (c) => {
  const d = c.firestore();
  for (const [u, role] of [['active', 'admin'], ['revoked', 'admin'], ['user', 'petOwner']]) {
    await setDoc(doc(d, 'users', u), { role, name: u });
    await setDoc(doc(d, `users/${u}/private/account`), { email: `${u}@example.test` });
  }
  await setDoc(doc(d, 'admin_revocations', 'revoked'), { revokedAtSeconds: NOW - 600, state: 'disabled' });
});
const behaviour = async (revokedAllowed) => {
  await assertSucceeds(getDoc(doc(db('active'), 'users/user/private/account')));
  if (revokedAllowed) await assertSucceeds(getDoc(doc(db('revoked'), 'users/user/private/account')));
  else await assertFails(getDoc(doc(db('revoked'), 'users/user/private/account')));
  await assertSucceeds(getDoc(doc(db('user'), 'users/user/private/account')));
  await assertFails(getDoc(doc(db('user'), 'users/active/private/account')));
  await assertSucceeds(uploadBytes(ref(st('active'), `poi_images/${Math.random()}.jpg`), jpeg, { contentType: 'image/jpeg' }));
  if (revokedAllowed) await assertSucceeds(uploadBytes(ref(st('revoked'), `poi_images/${Math.random()}.jpg`), jpeg, { contentType: 'image/jpeg' }));
  else await assertFails(uploadBytes(ref(st('revoked'), `poi_images/${Math.random()}.jpg`), jpeg, { contentType: 'image/jpeg' }));
};
await check('1. new rules: revoked admin refused, active admin and users unaffected', () => behaviour(false));
await testEnv.withSecurityRulesDisabled(async () => {});
await testEnv.cleanup();
const rolled = await initializeTestEnvironment({ projectId: 'demo-petpal', firestore: { rules: oldFs }, storage: { rules: oldSt } });
const dbR = (uid) => rolled.authenticatedContext(uid, { email_verified: true, auth_time: OLD }).firestore();
const stR = (uid) => rolled.authenticatedContext(uid, { auth_time: OLD, role: 'admin' }).storage();
await check(`2. rollback to the deployed rules (${DEPLOYED}): markers inert, behaviour exactly as today`, async () => {
  await assertSucceeds(getDoc(doc(dbR('active'), 'users/user/private/account')));
  await assertSucceeds(getDoc(doc(dbR('revoked'), 'users/user/private/account')));
  await assertSucceeds(getDoc(doc(dbR('user'), 'users/user/private/account')));
  await assertFails(getDoc(doc(dbR('user'), 'users/active/private/account')));
  await assertSucceeds(uploadBytes(ref(stR('revoked'), `poi_images/${Math.random()}.jpg`), jpeg, { contentType: 'image/jpeg' }));
  // The old rules have no admin_revocations match: still denied by default.
  await assertFails(getDoc(doc(dbR('active'), 'admin_revocations/revoked')));
});
await rolled.cleanup();
const again = await initializeTestEnvironment({ projectId: 'demo-petpal', firestore: { rules: newFs }, storage: { rules: newSt } });
await check('3. re-apply the new rules: revocation effective again', async () => {
  await assertFails(getDoc(doc(again.authenticatedContext('revoked', { email_verified: true, auth_time: OLD }).firestore(), 'users/user/private/account')));
  await assertSucceeds(getDoc(doc(again.authenticatedContext('active', { email_verified: true, auth_time: OLD }).firestore(), 'users/user/private/account')));
});
await again.cleanup();
console.log(`\n${pass} passed, ${fail} failed`);
if (fail) console.log('Failures:\n - ' + failures.join('\n - '));
process.exit(fail ? 1 : 0);
