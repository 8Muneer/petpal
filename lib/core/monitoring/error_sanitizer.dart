/// Scrubs error text before it leaves the device (Phase E, crash reporting).
///
/// Crash reports must never carry personal data, verification documents,
/// credentials or user-written content. Stack traces are code locations only
/// and are kept; the exception *message* is where data can leak (a Firestore
/// path with a uid, an email in an auth error, a URL with a download token,
/// a quoted chat message in a FormatException). This keeps the error's type
/// and a redacted, length-capped message, and drops everything else.
class ErrorSanitizer {
  const ErrorSanitizer._();

  static const maxLength = 300;

  static final List<(RegExp, String)> _rules = [
    // Credentials first, before other patterns cut them up.
    (RegExp(r'AIza[0-9A-Za-z_\-]{30,}'), '<api-key>'),
    (
      RegExp(r'eyJ[0-9A-Za-z_\-]+\.[0-9A-Za-z_\-]+\.[0-9A-Za-z_\-]*'),
      '<token>'
    ),
    (
      RegExp(r'(?:Bearer|Firebase)\s+[0-9A-Za-z._\-]+', caseSensitive: false),
      '<token>'
    ),
    (
      RegExp(r'(token|key|signature|sig|code|password|pwd|secret)=[^&\s]+',
          caseSensitive: false),
      r'$1=<redacted>'
    ),
    // URLs: keep scheme and host, drop path and query (download tokens, file names, ids).
    (
      RegExp(r'\b(https?|gs)://([^/\s?#]+)[^\s]*', caseSensitive: false),
      r'$1://$2/<path>'
    ),
    (RegExp(r'[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}'), '<email>'),
    // Inline data (base64 images, e.g. verification photos sent to a callable).
    (
      RegExp(r'data:[a-z]+/[a-z0-9.+\-]+;base64,[A-Za-z0-9+/=]+',
          caseSensitive: false),
      '<data>'
    ),
    // Document ids and uids inside paths; before the blob rule so a
    // path such as users/<uid>/private stays readable (Firebase ids are 20–28 characters).
    (RegExp(r'\b[A-Za-z0-9_\-]{20,}\b'), '<id>'),
    (RegExp(r'[A-Za-z0-9+/]{40,}={0,2}'), '<blob>'),
    // Phone numbers and other long digit runs (ID numbers).
    (RegExp(r'\+?\d[\d\s\-()]{7,}\d'), '<number>'),
    // Quoted text is usually user input.
    (RegExp(r'"[^"]*"'), '"<text>"'),
    // (not an apostrophe inside a word, as in "can't")
    (RegExp(r"(?<![A-Za-z])'[^']*'"), "'<text>'"),
    // Hebrew (and other non-Latin letters): user-written content in this app.
    (
      RegExp(
          r'[\u0590-\u05FF\u0600-\u06FF\u0400-\u04FF][\u0590-\u05FF\u0600-\u06FF\u0400-\u04FF\s.,!?\-]*'),
      '<text>'
    ),
  ];

  /// The redacted form of [raw].
  static String sanitize(String raw) {
    var s = raw;
    for (final (pattern, replacement) in _rules) {
      s = s.replaceAllMapped(pattern, (m) => _expand(replacement, m));
    }
    s = s.replaceAll(RegExp(r'\s+'), ' ').trim();
    if (s.length > maxLength) s = '${s.substring(0, maxLength)}…';
    return s;
  }

  static String _expand(String template, Match m) => template.replaceAllMapped(
      RegExp(r'\$(\d)'), (g) => m.group(int.parse(g.group(1)!)) ?? '');

  /// A report-safe description of [error]: its type and sanitized message.
  static SanitizedError describe(Object error) {
    final type = error.runtimeType.toString();
    String message;
    try {
      message = error.toString();
    } catch (_) {
      message = '';
    }
    // toString() usually starts with the type name; don't repeat it.
    if (message.startsWith('$type: ')) {
      message = message.substring(type.length + 2);
    }
    return SanitizedError(type, sanitize(message));
  }
}

/// The only error object handed to a crash-reporting backend.
class SanitizedError {
  const SanitizedError(this.type, this.message);

  final String type;
  final String message;

  @override
  String toString() => message.isEmpty ? type : '$type: $message';
}
