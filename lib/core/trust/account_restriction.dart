import 'package:cloud_firestore/cloud_firestore.dart';

/// SAFE-1: an account restriction, read from the user's public profile.
///
/// The fields (`isActive`, `suspendedUntil`, `restriction`) are written only
/// by the setUserRestriction Cloud Function; firestore.rules make them
/// server-only. Enforcement is on the server (rules + functions) — this model
/// only explains the restriction to the user. Mirrors restrictionState() in
/// functions/trust.js: `isActive == false` is a ban when there's no
/// `suspendedUntil`, a suspension until then otherwise; an expired
/// suspension restricts nothing.
class AccountRestriction {
  final bool banned;
  final DateTime? until;
  final String? reasonCode;

  const AccountRestriction({required this.banned, this.until, this.reasonCode});

  static AccountRestriction? fromProfile(Map<String, dynamic>? data, {DateTime? now}) {
    if (data == null || data['isActive'] != false) return null;
    final raw = data['suspendedUntil'];
    DateTime? until;
    if (raw is Timestamp) until = raw.toDate();
    if (raw is DateTime) until = raw;
    if (until != null && !until.isAfter(now ?? DateTime.now())) return null;
    final r = data['restriction'];
    final reason = r is Map ? r['reasonCode'] as String? : null;
    return AccountRestriction(banned: until == null, until: until, reasonCode: reason);
  }

  String get titleHe => banned ? 'החשבון הושבת' : 'החשבון מושעה זמנית';

  String get reasonHe => restrictionReasonHe(reasonCode);

  /// "until 18/12/2026 14:05" in local time, or null for a ban.
  String? get untilHe {
    final u = until?.toLocal();
    if (u == null) return null;
    String two(int n) => n.toString().padLeft(2, '0');
    return '${two(u.day)}/${two(u.month)}/${u.year} ${two(u.hour)}:${two(u.minute)}';
  }

  String get explanationHe => banned
      ? 'החשבון שלך הושבת בעקבות הפרה של תנאי השימוש. לא ניתן לפרסם תוכן, לשלוח הודעות או להזמין ולהציע שירותים.'
      : 'החשבון שלך מושעה עד $untilHe. עד אז לא ניתן לפרסם תוכן, לשלוח הודעות או להזמין ולהציע שירותים.';
}

/// Hebrew label for a restriction reason code (functions/trust.js REASON_CODES).
String restrictionReasonHe(String? code) => switch (code) {
      'harassment' => 'הטרדה או פגיעה במשתמשים אחרים',
      'spam' => 'ספאם או פרסום חוזר',
      'fraud' => 'הונאה או ניסיון הונאה',
      'inappropriate_content' => 'תוכן לא הולם',
      'safety' => 'סיכון לבטיחות משתמשים או בעלי חיים',
      'impersonation' => 'התחזות',
      'terms_violation' => 'הפרה של תנאי השימוש',
      _ => 'הפרה של כללי הקהילה',
    };

/// Restriction reason codes accepted by setUserRestriction, in display order.
const restrictionReasonCodes = [
  'harassment',
  'spam',
  'fraud',
  'inappropriate_content',
  'safety',
  'impersonation',
  'terms_violation',
  'other',
];

/// SAFE-2: may this profile offer services right now? Mirrors
/// isProviderEligible() in functions/trust.js (the server decides; this is
/// for showing the right UI).
bool isProviderEligible(Map<String, dynamic>? data, {DateTime? now}) {
  if (data == null) return false;
  const providerRoles = ['serviceProvider', 'service_provider', 'provider'];
  return providerRoles.contains(data['role']) &&
      data['isVerified'] == true &&
      AccountRestriction.fromProfile(data, now: now) == null &&
      data['accountDeletion'] != 'pending';
}
