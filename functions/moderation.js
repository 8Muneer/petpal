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
//  and the server checks again on create (posts, comments, messages) because
//  a client can be bypassed. A server hit hides the content (posts/comments/
//  messages get `hidden: true`) and files an automatic report for the admins.
// ─────────────────────────────────────────────────────────────────────────────

const admin = require('firebase-admin');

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
// Hebrew prefixes (ו, ה, ב, ל, מ, ש, כ) can be attached to a word, up to two.
const HEBREW_PREFIX_LETTERS = 'והבלמשכ';

/** The word itself and the word with 1 or 2 leading Hebrew prefix letters removed. */
function hebrewForms(w) {
  const forms = [w];
  for (let i = 1; i <= 2 && i < w.length - 1; i++) {
    if (!HEBREW_PREFIX_LETTERS.includes(w[i - 1])) break;
    forms.push(w.slice(i));
  }
  return forms;
}

/** Lowercase, no niqqud/zero-width chars, final letters folded, leetspeak undone, runs collapsed. */
function normalize(text) {
  return String(text || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\u0591-\u05C7]/g, '')            // niqqud / cantillation
    .replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '') // zero-width + bidi controls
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

/** Terms found in [text] (normalized forms). Empty array = clean. */
function findBlockedTerms(text, terms = BASE_PREPARED) {
  const norm = normalize(text);
  if (!norm) return [];
  const words = norm.split(' ');
  const padded = ` ${norm} `;
  const hits = new Set();
  for (const term of terms) {
    if (term.includes(' ')) {
      if (padded.includes(` ${term} `)) hits.add(term);
      continue;
    }
    for (const w of words) {
      if (w === term ||
          (/[א-ת]/.test(w) && hebrewForms(w).includes(term)) ||
          (/^[a-z]+$/.test(w) && (w === `${term}s` || w === `${term}es`))) {
        hits.add(term);
        break;
      }
    }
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
    const d = (await admin.firestore().collection('system').doc('moderation').get()).data() || {};
    if (Array.isArray(d.blockedTerms)) extra = d.blockedTerms.filter((t) => typeof t === 'string' && t.trim()).slice(0, 500);
  } catch (e) {
    console.error('[moderation] could not read system/moderation:', e.code || e.message);
  }
  cached = prepareTerms([...BASE_TERMS, ...extra]);
  cachedAt = Date.now();
  return cached;
}

/**
 * Server-side check on newly created content. If it matches, the content is
 * hidden and an automatic report (reporterId 'system') is filed for admins.
 * Returns the hits (empty when clean).
 */
async function screenNewContent({ ref, text, type, targetId, parentId, authorUid }) {
  const hits = findBlockedTerms(text, await activeTerms());
  if (hits.length === 0) return hits;
  const db = admin.firestore();
  await ref.update({ hidden: true, moderation: { autoFlagged: true, termCount: hits.length, at: admin.firestore.FieldValue.serverTimestamp() } })
    .catch((e) => console.error('[moderation] hide failed:', e.code || e.message));
  await db.collection('reports').doc(`auto_${type}_${targetId}`).set({
    targetId,
    type,
    parentId: parentId || null,
    reporterId: 'system',
    reportedUid: authorUid || null,
    reason: 'סינון אוטומטי: נמצאו ביטויים פוגעניים',
    status: 'open',
    source: 'auto_filter',
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
  }).catch((e) => console.error('[moderation] auto-report failed:', e.code || e.message));
  return hits;
}

module.exports = {
  BASE_TERMS,
  normalize,
  findBlockedTerms,
  activeTerms,
  screenNewContent,
  _resetCache: () => { cached = null; cachedAt = 0; },
};
