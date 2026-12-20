// ─────────────────────────────────────────────────────────────────────────────
//  STORE-4 content filtering
//
//  A deliberately conservative list: explicit slurs, explicit sexual
//  profanity and direct threats, in Hebrew and English. Everyday words that
//  are only sometimes offensive (e.g. Hebrew "כוס" = cup) are NOT listed, so
//  normal posts aren't blocked. Admins can add terms without a deploy:
//  system/moderation.blockedTerms (array of strings, server-only).
//
//  The app checks the same base list before sending (lib/core/moderation/),
//  and the server checks again (new posts, comments and messages, and edited
//  posts) because a client can be bypassed. A server hit redacts the content
//  (the text moves to admin-only moderation_holds, the document keeps a
//  placeholder and `hidden: true`) and files one automatic report. Admins can
//  restore a false positive (restoreModeratedContent).
//
//  LIMITS — this is keyword matching, not context-aware moderation: it can't
//  judge meaning, sarcasm, images, or new spellings it doesn't know, and a
//  determined user can still find wordings it misses. Screening runs right
//  after the write (a Firestore trigger), so for a few seconds the original
//  text can reach readers who are listening at that moment. User reports and
//  admin review remain the main safety net.
// ─────────────────────────────────────────────────────────────────────────────

const fb = require('./firebase');

// Kept in sync with lib/core/moderation/content_filter.dart (test/phase_d_trust_test.dart checks it).
const BASE_TERMS = [
  // English
  'fuck', 'fucking', 'fucker', 'motherfucker', 'cunt', 'nigger', 'nigga', 'faggot',
  'kike', 'wetback', 'tranny', 'retard', 'whore', 'slut',
  'kys', 'kill yourself',
  // Hebrew
  'זונה', 'שרמוטה', 'בן זונה', 'מזדיין', 'תזדיין', 'לך תזדיין', 'מניאק', 'קוקסינל',
  'ערבוש', 'כושי', 'תתאבד', 'אני אהרוג אותך',
];

const HEBREW_FINALS = { 'ך': 'כ', 'ם': 'מ', 'ן': 'נ', 'ף': 'פ', 'ץ': 'צ' };
const LEET = { '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't', '@': 'a', '$': 's' };
// Cyrillic and Greek letters that look like Latin ones ("fu\u0441k" with a
// Cyrillic \u0441). Folded to the Latin letter before matching.
const HOMOGLYPHS = {
  '\u0430': 'a', '\u0435': 'e', '\u043E': 'o', '\u0440': 'p', '\u0441': 'c', '\u0443': 'y', '\u0445': 'x',
  '\u0456': 'i', '\u0458': 'j', '\u0455': 's', '\u043A': 'k', '\u0442': 't', '\u043D': 'h', '\u0432': 'b',
  '\u043C': 'm', '\u0433': 'r', '\u0438': 'u',
  '\u03BF': 'o', '\u03B1': 'a', '\u03B5': 'e', '\u03B9': 'i', '\u03BA': 'k', '\u03BD': 'v', '\u03C1': 'p',
  '\u03C4': 't', '\u03C5': 'u', '\u03C7': 'x',
};
// Hebrew prefixes (ו, ה, ב, ל, מ, ש, כ) can be attached to a word, up to two.
const HEBREW_PREFIX_LETTERS = 'והבלמשכ';
// Ordinary words that only LOOK like a prefixed term once a prefix letter is
// stripped — e.g. "מזונה" ("her food", common in a pet app) vs ז-ו-נ-ה.
// Normalized forms; never reported.
const ALLOWED_WORDS = new Set(['מזונה']);

/** The word itself and the word with 1 or 2 leading Hebrew prefix letters removed. */
function hebrewForms(w) {
  const forms = [w];
  for (let i = 1; i <= 2 && i < w.length - 1; i++) {
    if (!HEBREW_PREFIX_LETTERS.includes(w[i - 1])) break;
    forms.push(w.slice(i));
  }
  return forms;
}

/**
 * Lowercase; compatibility forms folded (NFKC: full-width letters, ligatures);
 * no niqqud, zero-width or bidi control characters; Cyrillic/Greek look-alikes
 * folded to Latin; Hebrew final letters folded; leetspeak undone; runs of 3+
 * identical characters collapsed; everything else separates words.
 */
function normalize(text) {
  return String(text || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\u0591-\u05C7]/g, '')            // niqqud / cantillation
    .replace(/[\u00AD\u034F\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g, '') // invisible + bidi controls
    .replace(/[\u0370-\u03FF\u0400-\u04FF]/g, (c) => HOMOGLYPHS[c] || c)
    .replace(/[ךםןףץ]/g, (c) => HEBREW_FINALS[c])
    .replace(/[013457@$]/g, (c) => LEET[c])
    .replace(/(.)\1{2,}/g, '$1')                 // "fuuuck" → "fuck"
    .replace(/[^a-zא-ת]+/g, ' ')       // everything else separates words
    .trim();
}

function prepareTerms(terms) {
  return [...new Set(terms.map(normalize).filter(Boolean))];
}
const BASE_PREPARED = prepareTerms(BASE_TERMS);

const hasDoubleLetter = (t) => /(.)\1/.test(t);
const collapseDoubles = (w) => w.replace(/(.)\1+/g, '$1');

/**
 * The words to check: every word, plus runs of 3+ single letters joined
 * ("f u c k", "f.u.c.k" → "fuck").
 */
function candidateWords(norm) {
  const words = norm.split(' ');
  const out = [...words];
  let run = [];
  const flush = () => { if (run.length >= 3) out.push(run.join('')); run = []; };
  for (const w of words) { if (w.length === 1) run.push(w); else flush(); }
  flush();
  return out;
}

/** Does word [w] match the single-word [term]? */
function wordMatches(w, term) {
  if (ALLOWED_WORDS.has(w)) return false;
  const forms = /[א-ת]/.test(w) ? hebrewForms(w) : [w];
  if (/^[a-z]+$/.test(w)) {
    if (w.endsWith('es')) forms.push(w.slice(0, -2));
    if (w.endsWith('s')) forms.push(w.slice(0, -1));
  }
  // "fuuck" → "fuck", but only for terms without a double letter of their
  // own, so e.g. the country "Niger" never matches a term spelled with "gg".
  const loose = !hasDoubleLetter(term);
  return forms.some((f) => f === term || (loose && collapseDoubles(f) === term));
}

/** Terms found in [text] (normalized forms). Empty array = clean. */
function findBlockedTerms(text, terms = BASE_PREPARED) {
  const norm = normalize(text);
  if (!norm) return [];
  const words = candidateWords(norm);
  const padded = ` ${norm} `;
  const hits = new Set();
  for (const term of terms) {
    if (term.includes(' ')) {
      if (padded.includes(` ${term} `)) hits.add(term);
      continue;
    }
    if (words.some((w) => wordMatches(w, term))) hits.add(term);
  }
  return [...hits];
}

let cached = null;
let cachedAt = 0;
/** Base terms plus the admin-managed extras (cached for a minute). */
async function activeTerms() {
  if (cached && Date.now() - cachedAt < 60_000) return cached;
  let extra = [];
  try {
    const d = (await fb.db().collection('system').doc('moderation').get()).data() || {};
    if (Array.isArray(d.blockedTerms)) extra = d.blockedTerms.filter((t) => typeof t === 'string' && t.trim()).slice(0, 500);
  } catch (e) {
    console.error('[moderation] could not read system/moderation:', e.code || e.message);
  }
  cached = prepareTerms([...BASE_TERMS, ...extra]);
  cachedAt = Date.now();
  return cached;
}

/** Placeholder that replaces hidden text in the document itself. */
const HIDDEN_PLACEHOLDER = 'התוכן הוסתר';
/** The text fields of each content type (what is screened, held and redacted). */
const TEXT_FIELDS = {
  post: ['content', 'text', 'caption'],
  comment: ['text', 'content'],
  message: ['text', 'content'],
};

/** Fingerprint of a text (to recognise content an admin restored). */
function textHash(text) {
  return require('crypto').createHash('sha256').update(String(text || '')).digest('hex').slice(0, 32);
}

/** The screened text of a document of [type]. */
function textOf(type, data) {
  return (TEXT_FIELDS[type] || []).map((f) => data && data[f]).filter((x) => typeof x === 'string').join(' ');
}

/**
 * Server-side check on new (or edited) content. On a hit, in one
 * transaction:
 *   • the original text moves to moderation_holds/{type}_{id} (admins only —
 *     needed to review, and to restore a false positive), and the document's
 *     text fields are replaced with a placeholder and `hidden: true` is set.
 *     Redacting (not just flagging) matters: older app builds don't know
 *     `hidden`, and anyone who can read the document (feeds, caches, the
 *     other chat participant) would still get the text;
 *   • an automatic report is filed once (create, never overwrite: a
 *     redelivered event can't reopen a report an admin already settled).
 * Returns the hits (empty when clean).
 */
async function screenNewContent({ ref, text, type, targetId, parentId, authorUid }) {
  const hits = findBlockedTerms(text, await activeTerms());
  if (hits.length === 0) return hits;
  const db = fb.db();
  const holdRef = db.collection('moderation_holds').doc(`${type}_${targetId}`);
  let restoredByAdmin = false;
  try {
    await db.runTransaction(async (tx) => {
      restoredByAdmin = false;
      const [doc, hold] = await tx.getAll(ref, holdRef);
      if (!doc.exists) return; // deleted meanwhile — nothing left to hide
      const data = doc.data();
      // F-3: an admin restored exactly this text. A late or repeated delivery
      // of the event that first flagged it must not hide it again; an edit to
      // different text is screened as usual.
      const m = data.moderation;
      if (m && m.restored === true && m.restoredTextHash && m.restoredTextHash === textHash(textOf(type, data))) {
        restoredByAdmin = true;
        return;
      }
      const original = {};
      const redacted = {};
      for (const f of TEXT_FIELDS[type] || []) {
        if (typeof data[f] === 'string' && data[f] !== HIDDEN_PLACEHOLDER) {
          original[f] = data[f];
          redacted[f] = HIDDEN_PLACEHOLDER;
        }
      }
      if (Object.keys(original).length === 0) return; // already redacted
      tx.set(holdRef, {
        type, targetId, parentId: parentId || null, authorUid: authorUid || null,
        path: ref.path, original, termCount: hits.length,
        createdAt: hold.exists ? hold.data().createdAt : fb.FieldValue.serverTimestamp(),
        updatedAt: fb.FieldValue.serverTimestamp(),
      });
      tx.update(ref, {
        ...redacted,
        hidden: true,
        moderation: { autoFlagged: true, termCount: hits.length, at: fb.FieldValue.serverTimestamp() },
      });
    });
  } catch (e) {
    console.error('[moderation] hide failed:', e.code || e.message);
  }
  if (restoredByAdmin) return [];
  await db.collection('reports').doc(`auto_${type}_${targetId}`).create({
    targetId,
    type,
    parentId: parentId || null,
    reporterId: 'system',
    reportedUid: authorUid || null,
    reason: 'סינון אוטומטי: נמצאו ביטויים פוגעניים',
    status: 'open',
    source: 'auto_filter',
    createdAt: fb.FieldValue.serverTimestamp(),
  }).catch((e) => {
    if (e.code !== 6 && e.code !== 'already-exists') console.error('[moderation] auto-report failed:', e.code || e.message);
  });
  return hits;
}

/**
 * Admin: puts back content the filter hid (a false positive). The held
 * original text returns, `hidden` is cleared, the hold is removed and the
 * automatic report is closed. `moderation.restored` tells onPostWrite not to
 * screen this write again (later edits by the author are screened as usual).
 */
async function restoreHeldContent({ actorUid, type, targetId }) {
  const db = fb.db();
  const holdRef = db.collection('moderation_holds').doc(`${type}_${targetId}`);
  const reportRef = db.collection('reports').doc(`auto_${type}_${targetId}`);
  const result = await db.runTransaction(async (tx) => {
    const hold = await tx.get(holdRef);
    if (!hold.exists) return { restored: false, reason: 'no_hold' };
    const h = hold.data();
    const ref = db.doc(h.path);
    const [doc, report] = await tx.getAll(ref, reportRef);
    if (doc.exists) {
      tx.update(ref, {
        ...h.original,
        hidden: false,
        moderation: {
          restored: true, restoredBy: actorUid, restoredAt: fb.FieldValue.serverTimestamp(),
          restoredTextHash: textHash(textOf(type, { ...doc.data(), ...h.original })),
        },
      });
    }
    if (report.exists && report.data().status === 'open') {
      tx.update(reportRef, { status: 'dismissed', resolvedBy: actorUid, resolvedAt: fb.FieldValue.serverTimestamp() });
    }
    tx.delete(holdRef);
    return { restored: doc.exists, reason: doc.exists ? null : 'content_deleted', authorUid: h.authorUid || null };
  });
  await db.collection('admin_audit').add({
    action: 'restore_moderated_content', actorUid, targetUid: result.authorUid || null,
    contentType: type, targetId, restored: result.restored,
    createdAt: fb.FieldValue.serverTimestamp(),
  });
  return { restored: result.restored, reason: result.reason };
}

module.exports = {
  BASE_TERMS,
  ALLOWED_WORDS,
  normalize,
  findBlockedTerms,
  activeTerms,
  screenNewContent,
  restoreHeldContent,
  textOf,
  TEXT_FIELDS,
  HIDDEN_PLACEHOLDER,
  _resetCache: () => { cached = null; cachedAt = 0; },
};
