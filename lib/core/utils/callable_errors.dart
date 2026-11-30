import 'package:cloud_functions/cloud_functions.dart';

/// A user-facing Hebrew message for a failed Cloud Functions call.
///
/// The server attaches `details.reason` to the errors users can act on
/// (see functions/protections.js): usage limits, App Check, AI availability
/// and ownership. Anything else falls back to [fallback].
String callableErrorMessage(
  Object error, {
  String fallback = 'אירעה שגיאה. נסה/י שוב.',
}) {
  if (error is! FirebaseFunctionsException) return fallback;
  final details = error.details;
  final reason = details is Map ? details['reason'] as String? : null;

  switch (error.code) {
    case 'resource-exhausted':
      return switch (reason) {
        'global' => 'שירות ה-AI עמוס היום. נסה/י שוב מחר.',
        'user_burst' => 'יותר מדי ניסיונות ברצף. המתן/י דקה ונסה/י שוב.',
        'user_daily' => 'הגעת למגבלת השימוש היומית לפעולה זו. נסה/י שוב מחר.',
        // No reason: Firebase itself refused (all instances busy) — transient.
        _ => 'השירות עמוס כרגע. נסה/י שוב בעוד רגע.',
      };
    case 'failed-precondition':
      return switch (reason) {
        'app_check' =>
          'לא ניתן לאמת את האפליקציה. עדכן/י לגרסה האחרונה ונסה/י שוב.',
        'ai_not_configured' ||
        'ai_disabled' =>
          'שירות ה-AI אינו זמין כרגע. נסה/י שוב מאוחר יותר.',
        _ => fallback,
      };
    case 'permission-denied':
      return reason == 'not_owner'
          ? 'ניתן להשוות רק מול דיווח שפרסמת בעצמך.'
          : 'אין לך הרשאה לבצע פעולה זו.';
    case 'unauthenticated':
      return 'יש להתחבר מחדש כדי להמשיך.';
    case 'unavailable':
    case 'deadline-exceeded':
      return 'אין חיבור לשרת. בדוק/י את החיבור ונסה/י שוב.';
    default:
      return fallback;
  }
}
