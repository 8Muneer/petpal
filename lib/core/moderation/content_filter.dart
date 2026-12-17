/// STORE-4 content filter — the app-side copy of functions/moderation.js.
///
/// Checked before a post, comment or message is sent, so the author gets a
/// clear Hebrew explanation instead of their content silently disappearing.
/// It is only a convenience: the server screens every new post, comment and
/// message (and every post edit) again — onPostWrite/onCommentCreate/
/// onMessageCreate — redacts hits and files an automatic report, because a
/// client can be bypassed. Keyword matching only: not context-aware. Admins
/// can add server-side terms (system/moderation) that this copy doesn't know.
///
/// [baseTerms] must stay identical to BASE_TERMS in functions/moderation.js —
/// test/phase_d_trust_test.dart fails if they drift apart.
library;

const baseTerms = <String>[
  // English
  'fuck', 'fucking', 'fucker', 'motherfucker', 'cunt', 'nigger', 'nigga', 'faggot',
  'kike', 'wetback', 'tranny', 'retard', 'whore', 'slut',
  'kys', 'kill yourself',
  // Hebrew
  'זונה', 'שרמוטה', 'בן זונה', 'מזדיין', 'תזדיין', 'לך תזדיין', 'מניאק', 'קוקסינל',
  'ערבוש', 'כושי', 'תתאבד', 'אני אהרוג אותך',
];

const _hebrewFinals = {'ך': 'כ', 'ם': 'מ', 'ן': 'נ', 'ף': 'פ', 'ץ': 'צ'};
const _leet = {'0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't', '@': 'a', r'$': 's'};
// Cyrillic/Greek look-alikes of Latin letters (same table as moderation.js).
const _homoglyphs = {
  '\u0430': 'a', '\u0435': 'e', '\u043E': 'o', '\u0440': 'p', '\u0441': 'c', '\u0443': 'y', '\u0445': 'x',
  '\u0456': 'i', '\u0458': 'j', '\u0455': 's', '\u043A': 'k', '\u0442': 't', '\u043D': 'h', '\u0432': 'b',
  '\u043C': 'm', '\u0433': 'r', '\u0438': 'u',
  '\u03BF': 'o', '\u03B1': 'a', '\u03B5': 'e', '\u03B9': 'i', '\u03BA': 'k', '\u03BD': 'v', '\u03C1': 'p',
  '\u03C4': 't', '\u03C5': 'u', '\u03C7': 'x',
};
const _hebrewPrefixLetters = 'והבלמשכ';

/// Ordinary words that only look like a prefixed term (e.g. "מזונה", "her
/// food"). Must match ALLOWED_WORDS in moderation.js.
const allowedWords = <String>{'מזונה'};

final _niqqud = RegExp('[\u0591-\u05C7]');
final _invisible = RegExp('[\u00AD\u034F\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]');
final _greekCyrillic = RegExp('[\u0370-\u03FF\u0400-\u04FF]');
final _finals = RegExp('[ךםןףץ]');
final _leetChars = RegExp(r'[013457@$]');
final _runs = RegExp(r'(.)\1{2,}');
final _doubles = RegExp(r'(.)\1+');
final _hasDouble = RegExp(r'(.)\1');
final _separators = RegExp('[^a-zא-ת]+');
final _hebrewLetter = RegExp('[א-ת]');
final _latinWord = RegExp(r'^[a-z]+$');

/// Same steps as normalize() in moderation.js (Dart has no NFKC; the server
/// applies it, so full-width/compatibility tricks are caught there).
String normalizeForFilter(String? text) {
  return (text ?? '')
      .toLowerCase()
      .replaceAll(_niqqud, '')
      .replaceAll(_invisible, '')
      .replaceAllMapped(_greekCyrillic, (m) => _homoglyphs[m[0]] ?? m[0]!)
      .replaceAllMapped(_finals, (m) => _hebrewFinals[m[0]]!)
      .replaceAllMapped(_leetChars, (m) => _leet[m[0]]!)
      .replaceAllMapped(_runs, (m) => m[1]!)
      .replaceAll(_separators, ' ')
      .trim();
}

List<String> _hebrewForms(String w) {
  final forms = [w];
  for (var i = 1; i <= 2 && i < w.length - 1; i++) {
    if (!_hebrewPrefixLetters.contains(w[i - 1])) break;
    forms.add(w.substring(i));
  }
  return forms;
}

/// Every word, plus runs of 3+ single letters joined ("f u c k" → "fuck").
List<String> _candidateWords(String norm) {
  final words = norm.split(' ');
  final out = [...words];
  var run = <String>[];
  void flush() {
    if (run.length >= 3) out.add(run.join());
    run = [];
  }

  for (final w in words) {
    if (w.length == 1) {
      run.add(w);
    } else {
      flush();
    }
  }
  flush();
  return out;
}

bool _wordMatches(String w, String term) {
  if (allowedWords.contains(w)) return false;
  final forms = _hebrewLetter.hasMatch(w) ? _hebrewForms(w) : [w];
  if (_latinWord.hasMatch(w)) {
    if (w.endsWith('es')) forms.add(w.substring(0, w.length - 2));
    if (w.endsWith('s')) forms.add(w.substring(0, w.length - 1));
  }
  final loose = !_hasDouble.hasMatch(term);
  return forms.any((f) =>
      f == term || (loose && f.replaceAllMapped(_doubles, (m) => m[1]!) == term));
}

final _prepared = baseTerms.map(normalizeForFilter).where((t) => t.isNotEmpty).toSet().toList();

/// The blocked terms found in [text] (normalized); empty when clean.
List<String> findBlockedTerms(String? text) {
  final norm = normalizeForFilter(text);
  if (norm.isEmpty) return const [];
  final words = _candidateWords(norm);
  final padded = ' $norm ';
  final hits = <String>{};
  for (final term in _prepared) {
    if (term.contains(' ')) {
      if (padded.contains(' $term ')) hits.add(term);
      continue;
    }
    if (words.any((w) => _wordMatches(w, term))) hits.add(term);
  }
  return hits.toList();
}

/// Hebrew message shown when [findBlockedTerms] matched.
const contentBlockedMessage =
    'התוכן כולל ביטויים פוגעניים ולכן לא נשלח. אנא נסח/י מחדש בצורה מכבדת.';

/// Thrown by data sources when [findBlockedTerms] matched; its toString()
/// is the Hebrew message, so generic error UI shows something sensible.
class ContentBlockedException implements Exception {
  const ContentBlockedException();
  @override
  String toString() => contentBlockedMessage;
}
