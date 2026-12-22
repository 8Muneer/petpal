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
    // F-3: an identical AI request (compare / triage) is still running.
    case 'ai_in_progress':
      return 'בקשת ה-AI הזו כבר מתבצעת. המתן/י מספר שניות ונסה/י שוב.';
    case 'image_unusable':
      return 'לא ניתן לעבד את התמונה של אחד הדיווחים.';
    // Account deletion (PRIV-1).
    case 'reauth_required':
      return 'מטעמי אבטחה יש להזין שוב את הסיסמה לפני מחיקת החשבון.';
    case 'last_admin':
      return 'לא ניתן למחוק את החשבון של המנהל/ת האחרון/ה. יש למנות מנהל/ת נוסף/ת קודם.';
    // F-5.1: demoting the last admin who can still sign in.
    case 'last_admin_role':
      return 'לא ניתן להסיר את הרשאות המנהל/ת האחרון/ה. יש למנות מנהל/ת נוסף/ת קודם.';
    // F-5.1: the server couldn't verify administrator accounts right now;
    // nothing was changed.
    case 'admin_check_unavailable':
      return 'לא ניתן לאמת כרגע את חשבונות המנהלים. לא בוצע שינוי — נסה/י שוב בעוד מספר דקות.';
    // F-5.1: only an account with an active sign-in can be made an admin.
    case 'target_no_sign_in':
      return 'לא ניתן למנות חשבון זה למנהל/ת — אין לו התחברות פעילה.';
    case 'deletion_in_progress':
      return 'מחיקת החשבון כבר מתבצעת. המתן/י מספר דקות.';
    case 'deletion_incomplete':
      return 'מחיקת החשבון לא הושלמה. נסה/י שוב — המחיקה תמשיך מהמקום שבו נעצרה.';
    // Phase D — trust & safety.
    case 'account_restricted':
      return 'החשבון שלך מוגבל כרגע ולכן לא ניתן לבצע פעולה זו. לפרטים ולערעור פנה/י לתמיכה.';
    case 'email_not_verified':
      return 'יש לאמת את כתובת האימייל לפני פעולה זו. שלחנו קישור אימות — אפשר לשלוח שוב מהמסך הראשי.';
    case 'provider_unavailable':
      return 'נותן/ת השירות אינו/ה זמין/ה כרגע לקבלת הזמנות.';
    case 'blocked':
      return 'לא ניתן לבצע פעולה זו מול משתמש/ת זה/ו.';
    case 'already_pending':
      return 'בקשת האימות שלך כבר ממתינה לבדיקה.';
    case 'already_verified':
      return 'החשבון שלך כבר מאומת.';
    case 'already_decided':
      return 'הבקשה כבר טופלה על ידי מנהל/ת אחר/ת.';
    case 'not_provider':
      return 'אימות זהות נדרש רק לנותני שירות.';
    case 'image_size':
      return 'התמונה גדולה מדי. צלם/י שוב ונסה/י שוב.';
    case 'image_type':
      return 'הקובץ אינו תמונה נתמכת (JPEG, PNG, WEBP או HEIC).';
    case 'target_restricted':
      return 'לא ניתן למנות משתמש/ת מוגבל/ת למנהל/ת.';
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

/// Hebrew text for a Firestore write that the security rules refused.
///
/// Phase D rules refuse writes from suspended/banned accounts, accounts whose
/// email isn't verified, unverified providers and across a block — the
/// client can't tell which from a `permission-denied`, so this names them.
const String trustDeniedMessage =
    'הפעולה לא אושרה. ייתכן שהחשבון מוגבל, שכתובת האימייל טרם אומתה, '
    'או שלא ניתן ליצור קשר עם משתמש/ת זה/ו.';
