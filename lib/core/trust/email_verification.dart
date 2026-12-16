import 'package:firebase_auth/firebase_auth.dart';

/// AUTH-1: email verification.
///
/// Which features need a verified email is decided on the server
/// (firestore.rules `emailOk()`, callables `requireVerifiedEmail`):
/// messaging, bookings, walk/sitting requests, offers, service listings,
/// community posts/comments and reviews. Browsing, the profile, Lost & Found
/// reports, reporting abuse, support and account deletion don't. Accounts
/// that existed before Phase D carry a server-set `emailVerificationExempt`
/// flag, so nobody already using the app is locked out.
///
/// Provider identity verification (ID + live selfie) is separate and
/// unrelated to this.
class EmailVerificationService {
  EmailVerificationService({FirebaseAuth? auth, DateTime Function()? clock})
      : _authOverride = auth,
        _clock = clock ?? DateTime.now;

  final FirebaseAuth? _authOverride;
  // Resolved on use, so creating the service never touches Firebase.
  FirebaseAuth get _auth => _authOverride ?? FirebaseAuth.instance;
  final DateTime Function() _clock;

  /// Minimum gap between two resends from this device (Firebase also limits
  /// on its side and answers `too-many-requests`).
  static const cooldown = Duration(seconds: 60);

  DateTime? _lastSent;

  /// How long until another email may be sent (zero when allowed).
  Duration get remainingCooldown {
    final last = _lastSent;
    if (last == null) return Duration.zero;
    final left = cooldown - _clock().difference(last);
    return left.isNegative ? Duration.zero : left;
  }

  /// Sends (or resends) the verification email. Returns a Hebrew message
  /// describing the outcome; [EmailSendResult.sent] tells whether it went out.
  Future<EmailSendResult> send() async {
    final user = _auth.currentUser;
    if (user == null) return const EmailSendResult(false, 'יש להתחבר מחדש כדי להמשיך.');
    if (user.emailVerified) return const EmailSendResult(false, 'כתובת האימייל כבר מאומתת.');
    final wait = remainingCooldown;
    if (wait > Duration.zero) {
      return EmailSendResult(false, 'ניתן לשלוח שוב בעוד ${wait.inSeconds + 1} שניות.');
    }
    try {
      await user.sendEmailVerification();
      _lastSent = _clock();
      return EmailSendResult(true, 'שלחנו קישור אימות אל ${user.email ?? 'האימייל שלך'}. בדוק/י גם בתיקיית הספאם.');
    } on FirebaseAuthException catch (e) {
      if (e.code == 'too-many-requests') _lastSent = _clock();
      return EmailSendResult(false, emailVerificationErrorHe(e.code));
    } catch (_) {
      return const EmailSendResult(false, 'שליחת האימייל נכשלה. נסה/י שוב.');
    }
  }

  /// After the user clicked the link: reloads the account and refreshes the
  /// ID token, so the server sees `email_verified: true` straight away
  /// (rules read the token). Returns whether the email is now verified.
  Future<bool> refresh() async {
    final user = _auth.currentUser;
    if (user == null) return false;
    await user.reload();
    final fresh = _auth.currentUser;
    if (fresh == null || !fresh.emailVerified) return false;
    await fresh.getIdToken(true);
    return true;
  }
}

/// The app-wide instance: signup, the banner and the profile screen share
/// one resend cooldown (separate instances would each allow a send).
final emailVerificationService = EmailVerificationService();

class EmailSendResult {
  const EmailSendResult(this.sent, this.message);
  final bool sent;
  final String message;
}

/// Hebrew text for Firebase Auth errors around email verification.
String emailVerificationErrorHe(String code) => switch (code) {
      'too-many-requests' => 'נשלחו יותר מדי בקשות. המתן/י מספר דקות ונסה/י שוב.',
      'network-request-failed' => 'אין חיבור לאינטרנט. בדוק/י את החיבור ונסה/י שוב.',
      'user-token-expired' || 'user-disabled' || 'requires-recent-login' =>
        'יש להתחבר מחדש כדי להמשיך.',
      'expired-action-code' => 'קישור האימות פג תוקף. שלח/י קישור חדש.',
      'invalid-action-code' => 'קישור האימות אינו תקין או שכבר נוצל. שלח/י קישור חדש.',
      _ => 'שליחת האימייל נכשלה. נסה/י שוב.',
    };

/// True when the server would refuse a write because the email isn't
/// verified (no exemption) — for deciding when to show the banner.
bool needsEmailVerification(User? user, Map<String, dynamic>? profile) {
  if (user == null) return false;
  if (user.emailVerified) return false;
  if (profile == null) return false;
  if (profile['emailVerificationExempt'] == true) return false;
  if (profile['isMock'] == true) return false;
  return true;
}
