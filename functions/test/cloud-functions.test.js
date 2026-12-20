// Cloud Functions test suite for setUserRole (see
// final_presentation/auth_audit/, Phases 2 and 6). Run with
// `npm run test:functions` from functions/, or `npm test` for the full
// suite. Requires the Firestore + Auth emulators (both needed since this
// function writes to Firestore AND sets a custom claim via Admin Auth).
//
// CommonJS (not .mjs) to match firebase-functions-test's require()-based
// wrap() API, which calls the real, unmodified setUserRole export directly.

process.env.FIRESTORE_EMULATOR_HOST = 'localhost:8080';
process.env.FIREBASE_AUTH_EMULATOR_HOST = 'localhost:9099';
process.env.GCLOUD_PROJECT = 'demo-petpal';
require('./_emulator-guard.cjs').assertEmulatorOnly();

const test = require('firebase-functions-test')({ projectId: 'demo-petpal' });
const myFunctions = require('../index.js');
const admin = require('firebase-admin');

let pass = 0;
let fail = 0;
const failures = [];

function report(name, ok, extra) {
  if (ok) {
    pass++;
    console.log('PASS:', name);
  } else {
    fail++;
    failures.push(name);
    console.log('FAIL:', name, extra || '');
  }
}

async function main() {
  const db = admin.firestore();
  const wrapped = test.wrap(myFunctions.setUserRole);

  for (const uid of ['admin1', 'admin2', 'target', 'rando']) {
    await admin.auth().createUser({ uid });
  }
  await db.collection('users').doc('admin1').set({ role: 'admin', name: 'Admin One' });
  await db.collection('users').doc('admin2').set({ role: 'admin', name: 'Admin Two' });
  await db.collection('users').doc('target').set({ role: 'petOwner', name: 'Target' });
  await db.collection('users').doc('rando').set({ role: 'petOwner', name: 'Rando' });

  // ── Input validation & authorization ──────────────────────────────────────

  try {
    await wrapped({ targetUid: 'target', newRole: 'admin' }, { auth: { uid: 'rando' } });
    report('non-admin caller is denied', false);
  } catch (e) { report('non-admin caller is denied', e.code === 'permission-denied', e.code); }

  try {
    await wrapped({ targetUid: 'target', newRole: 'admin' }, {});
    report('unauthenticated call is denied', false);
  } catch (e) { report('unauthenticated call is denied', e.code === 'unauthenticated', e.code); }

  try {
    await wrapped({ targetUid: 'target', newRole: 'superuser' }, { auth: { uid: 'admin1' } });
    report('invalid role is rejected', false);
  } catch (e) { report('invalid role is rejected', e.code === 'invalid-argument', e.code); }

  try {
    await wrapped({ targetUid: 'ghost', newRole: 'admin' }, { auth: { uid: 'admin1' } });
    report('missing target is rejected', false);
  } catch (e) { report('missing target is rejected', e.code === 'not-found', e.code); }

  // ── Promotion: Firestore role + custom claim + audit log ───────────────────

  const promote = await wrapped({ targetUid: 'target', newRole: 'admin' }, { auth: { uid: 'admin1' } });
  report('promote succeeds', promote.success === true && promote.unchanged === false);

  const targetDoc = await db.collection('users').doc('target').get();
  report('target Firestore role is now admin', targetDoc.data().role === 'admin');

  const targetAuthUser = await admin.auth().getUser('target');
  report('target custom claim role is now admin', targetAuthUser.customClaims?.role === 'admin');

  const auditSnap = await db.collection('admin_audit')
    .where('targetUid', '==', 'target').where('newRole', '==', 'admin').get();
  report('audit log entry written for the promotion', auditSnap.size === 1);
  if (auditSnap.size === 1) {
    const entry = auditSnap.docs[0].data();
    report('audit log records correct actor and previous role',
      entry.actorUid === 'admin1' && entry.previousRole === 'petOwner');
  }

  // ── No-op (bootstrap-admin) path ────────────────────────────────────────────

  const noop = await wrapped({ targetUid: 'target', newRole: 'admin' }, { auth: { uid: 'admin1' } });
  report('setting the same role again returns unchanged', noop.unchanged === true);

  const auditSnap2 = await db.collection('admin_audit').where('targetUid', '==', 'target').get();
  report('no-op does not write a second audit entry', auditSnap2.size === 1);

  // ── Last-admin guard ─────────────────────────────────────────────────────

  const demote = await wrapped({ targetUid: 'target', newRole: 'petOwner' }, { auth: { uid: 'admin1' } });
  report('demoting an admin while others remain succeeds', demote.success === true);

  const targetAuthAfterDemote = await admin.auth().getUser('target');
  report('demotion updates the custom claim away from admin',
    targetAuthAfterDemote.customClaims?.role === 'petOwner');

  const demote2 = await wrapped({ targetUid: 'admin2', newRole: 'petOwner' }, { auth: { uid: 'admin1' } });
  report('demoting down to exactly one remaining admin succeeds', demote2.success === true);

  try {
    await wrapped({ targetUid: 'admin1', newRole: 'petOwner' }, { auth: { uid: 'admin1' } });
    report('demoting the last remaining admin is blocked', false);
  } catch (e) { report('demoting the last remaining admin is blocked', e.code === 'failed-precondition', e.code); }

  // ── seedMockAdmins: admin-only (Phase A, SEC-2) ─────────────────────────────

  const seed = test.wrap(myFunctions.seedMockAdmins);
  const mockAdmins = { admins: [{ name: 'Mock A' }, { name: 'Mock B' }, { name: 'Mock C' }] };

  try {
    await seed(mockAdmins, { auth: { uid: 'rando' } });
    report('non-admin cannot seed mock admin docs', false);
  } catch (e) { report('non-admin cannot seed mock admin docs', e.code === 'permission-denied', e.code); }

  try {
    await seed(mockAdmins, {});
    report('unauthenticated seeding is denied', false);
  } catch (e) { report('unauthenticated seeding is denied', e.code === 'unauthenticated', e.code); }

  const seeded = await seed(mockAdmins, { auth: { uid: 'admin1' } });
  report('admin can still seed mock admin docs', seeded.success === true && seeded.count === 3);

  // With 3 mock admin docs present, admin1 is still the only REAL admin.
  try {
    await wrapped({ targetUid: 'admin1', newRole: 'petOwner' }, { auth: { uid: 'admin1' } });
    report('mock admin docs do not let the last real admin be demoted', false);
  } catch (e) {
    report('mock admin docs do not let the last real admin be demoted', e.code === 'failed-precondition', e.code);
  }
  const admin1After = await db.collection('users').doc('admin1').get();
  report('last real admin keeps the admin role', admin1After.data().role === 'admin');

  // ── Last-admin guard under concurrency (Phase A review) ─────────────────────
  // Two real admins demote each other at the same moment. Without a
  // transaction both see "2 admins", both succeed, and nobody is left.

  for (const uid of ['raceA', 'raceB']) {
    await admin.auth().createUser({ uid });
    await db.collection('users').doc(uid).set({ role: 'admin', name: uid });
  }
  // Only raceA and raceB are real admins now (admin1 is demoted to petOwner
  // for this check, then restored below).
  await db.collection('users').doc('admin1').update({ role: 'petOwner' });
  const raceResults = await Promise.allSettled([
    wrapped({ targetUid: 'raceB', newRole: 'petOwner' }, { auth: { uid: 'raceA' } }),
    wrapped({ targetUid: 'raceA', newRole: 'petOwner' }, { auth: { uid: 'raceB' } }),
  ]);
  const raceOk = raceResults.filter((r) => r.status === 'fulfilled').length;
  const realAdminsLeft = (await db.collection('users').where('role', '==', 'admin').get())
    .docs.filter((d) => d.data().isMock !== true).length;
  report('concurrent mutual demotion never removes the last real admin', realAdminsLeft >= 1,
    `admins left: ${realAdminsLeft}, succeeded: ${raceOk}`);
  report('exactly one of two concurrent mutual demotions succeeds', raceOk === 1, `succeeded: ${raceOk}`);
  await db.collection('users').doc('admin1').update({ role: 'admin' });

  // ── Comment count is server-maintained (Phase A, SEC-6) ─────────────────────
  // Firestore triggers are delivered at least once and in no guaranteed
  // order, so the counter must ignore duplicate events, a delete processed
  // before its create, and concurrent events on the same post.

  const onCreate = myFunctions.onCommentCreate && test.wrap(myFunctions.onCommentCreate);
  const onDelete = myFunctions.onCommentDelete && test.wrap(myFunctions.onCommentDelete);
  report('onCommentCreate/onCommentDelete triggers exist', Boolean(onCreate && onDelete));
  if (onCreate && onDelete) {
    const postRef = db.collection('posts').doc('cp1');
    const count = async () => (await postRef.get()).data().commentCount;
    const ctxFor = (commentId) => ({ params: { postId: 'cp1', commentId } });
    // Write the comment for real (as the client would), then fire the trigger.
    const addComment = async (commentId) => {
      await postRef.collection('comments').doc(commentId).set({ authorUid: 'target', text: commentId });
      return test.firestore.makeDocumentSnapshot({ text: commentId }, `posts/cp1/comments/${commentId}`);
    };
    const removeComment = async (commentId) => {
      await postRef.collection('comments').doc(commentId).delete();
      return test.firestore.makeDocumentSnapshot({ text: commentId }, `posts/cp1/comments/${commentId}`);
    };

    await postRef.set({ authorUid: 'rando', commentCount: 0, likes: [] });

    const s1 = await addComment('c1');
    await onCreate(s1, ctxFor('c1'));
    await onCreate(await addComment('c2'), ctxFor('c2'));
    report('comment count increments on each new comment', await count() === 2);

    await onCreate(s1, ctxFor('c1'));
    await Promise.all([onCreate(s1, ctxFor('c1')), onCreate(s1, ctxFor('c1'))]);
    report('duplicate create events are counted once', await count() === 2);

    const d1 = await removeComment('c1');
    await onDelete(d1, ctxFor('c1'));
    report('comment count decrements when a comment is deleted', await count() === 1);

    await onDelete(d1, ctxFor('c1'));
    await Promise.all([onDelete(d1, ctxFor('c1')), onDelete(d1, ctxFor('c1'))]);
    report('duplicate delete events are counted once', await count() === 1);

    // Create event arrives after the comment was already deleted (and its
    // delete event, finding nothing counted, did nothing).
    await addComment('c3');
    const d3 = await removeComment('c3');
    await onDelete(d3, ctxFor('c3'));
    await onCreate(d3, ctxFor('c3'));
    report('a create event processed after its delete adds nothing', await count() === 1);

    const burst = [];
    for (let i = 0; i < 6; i++) burst.push(await addComment(`b${i}`));
    await Promise.all(burst.map((s, i) => onCreate(s, ctxFor(`b${i}`))));
    report('six concurrent new comments are all counted', await count() === 7, `count: ${await count()}`);

    await postRef.update({ commentCount: 0 });
    await onDelete(await removeComment('b0'), ctxFor('b0'));
    report('comment count never goes below zero', await count() === 0);

    const markers = await postRef.collection('countedComments').get();
    await postRef.delete();
    let threw = false;
    try { await onDelete(await removeComment('b1'), ctxFor('b1')); } catch (_) { threw = true; }
    report('deleting comments of an already-deleted post does not error', !threw);
    report('no post doc is resurrected by the delete trigger', !(await postRef.get()).exists);
    report('bookkeeping markers exist only for counted comments', markers.size === 6,
      `markers: ${markers.size}`);
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  if (failures.length) console.log('Failed:', failures.join(', '));
  process.exit(fail > 0 ? 1 : 0);
}

main().catch((e) => {
  console.error('FATAL', e);
  process.exit(1);
});
