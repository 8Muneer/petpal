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

  // Reasons that mean the same thing whatever code carries them. AI
  // unavailability arrives as 'unavailable', which without a reason would
  // otherwise read as a network problem on the user's side.
  switch (reason) {
    case 'ai_unavailable':
    case 'ai_not_configured':
    case 'ai_disabled':
      return 'שירות ה-AI אינו זמין כרגע. נסה/י שוב מאוחר יותר.';
    case 'ai_invalid_response':
    case 'ai_failed':
      return 'ה-AI לא החזיר תשובה תקינה. נסה/י שוב.';
    case 'matching_in_progress':
      return 'חיפוש ה-AI כבר מתבצע עבור הדיווח הזה. המתן/י לסיומו.';
    case 'image_unusable':
      return 'לא ניתן לעבד את התמונה של אחד הדיווחים.';
    // Account deletion (PRIV-1).
    case 'reauth_required':
      return 'מטעמי אבטחה יש להזין שוב את הסיסמה לפני מחיקת החשבון.';
    case 'last_admin':
      return 'לא ניתן למחוק את החשבון של המנהל/ת האחרון/ה. יש למנות מנהל/ת נוסף/ת קודם.';
    case 'deletion_in_progress':
      return 'מחיקת החשבון כבר מתבצעת. המתן/י מספר דקות.';
    case 'deletion_incomplete':
      return 'מחיקת החשבון לא הושלמה. נסה/י שוב — המחיקה תמשיך מהמקום שבו נעצרה.';
  }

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
