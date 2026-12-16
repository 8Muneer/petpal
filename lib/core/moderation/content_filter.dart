/// STORE-4 content filter — the app-side copy of functions/moderation.js.
///
/// Checked before a post, comment or message is sent, so the author gets a
/// clear Hebrew explanation instead of their content silently disappearing.
/// It is only a convenience: the server screens every new post, comment and
/// message again (onPostCreate/onCommentCreate/onMessageCreate), hides hits
/// and files an automatic report, because a client can be bypassed. Admins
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
const _hebrewPrefixLetters = 'והבלמשכ';

final _niqqud = RegExp('[\u0591-\u05C7]');
final _invisible = RegExp('[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]');
final _finals = RegExp('[ךםןףץ]');
final _leetChars = RegExp(r'[013457@$]');
final _runs = RegExp(r'(.)\1{2,}');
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

final _prepared = baseTerms.map(normalizeForFilter).where((t) => t.isNotEmpty).toSet().toList();

/// The blocked terms found in [text] (normalized); empty when clean.
List<String> findBlockedTerms(String? text) {
  final norm = normalizeForFilter(text);
  if (norm.isEmpty) return const [];
  final words = norm.split(' ');
  final padded = ' $norm ';
  final hits = <String>{};
  for (final term in _prepared) {
    if (term.contains(' ')) {
      if (padded.contains(' $term ')) hits.add(term);
      continue;
    }
    for (final w in words) {
      if (w == term ||
          (_hebrewLetter.hasMatch(w) && _hebrewForms(w).contains(term)) ||
          (_latinWord.hasMatch(w) && (w == '${term}s' || w == '${term}es'))) {
        hits.add(term);
        break;
      }
    }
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
