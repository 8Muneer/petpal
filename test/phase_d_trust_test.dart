// Phase D (trust & safety) — app-side logic. The enforcement itself is on the
// server and tested against the emulators (functions/test/phase-d*.js); these
// cover what the app shows and the content filter that runs before sending.

import 'dart:io';

import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:cloud_functions/cloud_functions.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:petpal/core/moderation/content_filter.dart';
import 'package:petpal/core/trust/account_restriction.dart';
import 'package:petpal/core/trust/email_verification.dart';
import 'package:petpal/core/trust/trust_repository.dart';
import 'package:petpal/core/utils/callable_errors.dart';
import 'package:petpal/features/trust/presentation/email_verification_banner.dart';
import 'package:petpal/features/trust/presentation/restricted_account_screen.dart';

FirebaseFunctionsException _err(String code, String reason) =>
    FirebaseFunctionsException(code: code, message: 'm', details: {'reason': reason});

void main() {
  group('content filter (STORE-4)', () {
    test('the app term list is identical to the server list (functions/moderation.js)', () {
      final js = File('functions/moderation.js').readAsStringSync();
      final block = RegExp(r'const BASE_TERMS = \[([\s\S]*?)\];').firstMatch(js)!.group(1)!;
      final serverTerms = RegExp(r"'([^']*)'").allMatches(block).map((m) => m.group(1)!).toList();
      expect(serverTerms, isNotEmpty);
      expect(baseTerms, serverTerms);
    });

    test('catches Hebrew insults with prefixes, niqqud and punctuation', () {
      expect(findBlockedTerms('אתה בן זונה!!'), isNotEmpty);
      expect(findBlockedTerms('ומזדיין'), isNotEmpty);
      expect(findBlockedTerms('ש\u05B7\u05C1ר\u05B0מו\u05BCט\u05B8ה'), isNotEmpty);
      expect(findBlockedTerms('אני אהרוג אותך'), isNotEmpty);
    });

    test('catches English slurs, stretching, leetspeak and plurals', () {
      expect(findBlockedTerms('FUUUUCK you'), isNotEmpty);
      expect(findBlockedTerms('n1gger'), isNotEmpty);
      expect(findBlockedTerms('kys'), isNotEmpty);
      expect(findBlockedTerms('sluts'), isNotEmpty);
    });

    test('invisible characters do not hide a term', () {
      expect(findBlockedTerms('f\u200Buck'), isNotEmpty);
      expect(findBlockedTerms('זו\u200Fנה'), isNotEmpty);
    });

    test('ordinary text passes (no false positives on innocent words)', () {
      for (final t in ['כוס קפה בבוקר', 'השעון מפגר', 'Scunthorpe classic assessment', 'הכלב שלי מתוק',
        'מחפש/ת מטפל/ת לחתול לסוף השבוע', '']) {
        expect(findBlockedTerms(t), isEmpty, reason: t);
      }
    });

    test('review: look-alike letters, spacing and doubled letters are caught (same as the server)', () {
      expect(findBlockedTerms('fu\u0441k you'), isNotEmpty); // Cyrillic \u0441
      expect(findBlockedTerms('f u c k'), isNotEmpty);
      expect(findBlockedTerms('f.u.c.k'), isNotEmpty);
      expect(findBlockedTerms('ז ו נ ה'), isNotEmpty);
      expect(findBlockedTerms('fuuck'), isNotEmpty);
      expect(findBlockedTerms('fu\u00ADck'), isNotEmpty); // soft hyphen
    });

    test('review: no false positives on "Niger" or "מזונה" (her food)', () {
      expect(findBlockedTerms('I visited Niger'), isEmpty);
      expect(findBlockedTerms('מזונה של החתולה'), isEmpty);
      expect(findBlockedTerms('class assessment'), isEmpty);
      expect(findBlockedTerms('הזונה'), isNotEmpty);
    });

    test('the allowlist is identical to the server allowlist (functions/moderation.js)', () {
      final js = File('functions/moderation.js').readAsStringSync();
      final block = RegExp(r"const ALLOWED_WORDS = new Set\(\[([\s\S]*?)\]\)").firstMatch(js)!.group(1)!;
      final serverWords = RegExp(r"'([^']*)'").allMatches(block).map((m) => m.group(1)!).toSet();
      expect(allowedWords, serverWords);
    });

    test('ContentBlockedException reads as the Hebrew message', () {
      expect(const ContentBlockedException().toString(), contentBlockedMessage);
    });
  });

  group('account restriction (SAFE-1)', () {
    final now = DateTime(2026, 12, 16, 12);

    test('active profiles are not restricted', () {
      expect(AccountRestriction.fromProfile({'isActive': true}, now: now), isNull);
      expect(AccountRestriction.fromProfile({}, now: now), isNull);
      expect(AccountRestriction.fromProfile(null, now: now), isNull);
    });

    test('isActive false without an end date is a ban (also pre-Phase-D deactivations)', () {
      final r = AccountRestriction.fromProfile({'isActive': false}, now: now)!;
      expect(r.banned, isTrue);
      expect(r.untilHe, isNull);
      expect(r.titleHe, 'החשבון הושבת');
    });

    test('a future suspendedUntil is a suspension with a date and reason', () {
      final r = AccountRestriction.fromProfile({
        'isActive': false,
        'suspendedUntil': Timestamp.fromDate(DateTime(2026, 12, 23, 9, 5)),
        'restriction': {'reasonCode': 'harassment'},
      }, now: now)!;
      expect(r.banned, isFalse);
      expect(r.untilHe, contains('/12/2026'));
      expect(r.reasonHe, contains('הטרדה'));
      expect(r.explanationHe, contains(r.untilHe!));
    });

    test('an expired suspension no longer restricts', () {
      expect(
          AccountRestriction.fromProfile(
              {'isActive': false, 'suspendedUntil': Timestamp.fromDate(DateTime(2026, 12, 1))}, now: now),
          isNull);
    });

    test('every reason code has its own Hebrew label; unknown codes get a generic one', () {
      final labels = restrictionReasonCodes.where((c) => c != 'other').map(restrictionReasonHe).toSet();
      expect(labels.length, restrictionReasonCodes.length - 1);
      expect(restrictionReasonHe('nonsense'), restrictionReasonHe('other'));
    });
  });

  group('provider eligibility (SAFE-2)', () {
    test('verified, active provider is eligible', () {
      expect(isProviderEligible({'role': 'serviceProvider', 'isVerified': true}), isTrue);
    });
    test('unverified, restricted, deleting, or non-provider is not', () {
      expect(isProviderEligible({'role': 'serviceProvider', 'isVerified': false}), isFalse);
      expect(isProviderEligible({'role': 'serviceProvider', 'isVerified': true, 'isActive': false}), isFalse);
      expect(isProviderEligible({'role': 'serviceProvider', 'isVerified': true, 'accountDeletion': 'pending'}), isFalse);
      expect(isProviderEligible({'role': 'petOwner', 'isVerified': true}), isFalse);
      expect(isProviderEligible(null), isFalse);
    });
  });

  group('email verification (AUTH-1)', () {
    test('no banner without a signed-in user or profile', () {
      expect(needsEmailVerification(null, {'role': 'petOwner'}), isFalse);
    });
    test('Firebase Auth errors get Hebrew messages (rate limit, expired/used link, network)', () {
      expect(emailVerificationErrorHe('too-many-requests'), contains('יותר מדי'));
      expect(emailVerificationErrorHe('expired-action-code'), contains('פג תוקף'));
      expect(emailVerificationErrorHe('invalid-action-code'), contains('נוצל'));
      expect(emailVerificationErrorHe('network-request-failed'), contains('חיבור'));
      expect(emailVerificationErrorHe('something-else'), isNotEmpty);
    });
    test('cooldown is a minute', () {
      expect(EmailVerificationService.cooldown, const Duration(seconds: 60));
    });
  });

  group('Phase D server reasons map to Hebrew', () {
    test('restricted / email / provider / blocked / verification reasons', () {
      expect(callableErrorMessage(_err('permission-denied', 'account_restricted')), contains('מוגבל'));
      expect(callableErrorMessage(_err('failed-precondition', 'email_not_verified')), contains('לאמת'));
      expect(callableErrorMessage(_err('failed-precondition', 'provider_unavailable')), contains('זמין'));
      expect(callableErrorMessage(_err('failed-precondition', 'blocked')), isNot(contains('חסם')));
      expect(callableErrorMessage(_err('failed-precondition', 'already_pending')), contains('ממתינה'));
      expect(callableErrorMessage(_err('failed-precondition', 'already_decided')), contains('טופלה'));
      expect(callableErrorMessage(_err('invalid-argument', 'image_type')), contains('תמונה'));
    });
    test('support categories match the rules list', () {
      expect(supportCategories.keys.toSet(),
          {'account', 'restriction', 'safety', 'verification', 'booking', 'privacy', 'other'});
    });
  });

  group('widgets', () {
    testWidgets('restricted screen: reason, date and the still-available actions', (tester) async {
      final r = AccountRestriction(banned: false, until: DateTime(2026, 12, 23, 9, 5), reasonCode: 'spam');
      await tester.pumpWidget(MaterialApp(
        home: Directionality(textDirection: TextDirection.rtl, child: RestrictedAccountScreen(restriction: r)),
      ));
      expect(find.text('החשבון מושעה זמנית'), findsOneWidget);
      expect(find.textContaining('ספאם'), findsOneWidget);
      expect(find.text('פנייה לתמיכה / ערעור'), findsOneWidget);
      expect(find.text('מדיניות פרטיות'), findsOneWidget);
      await tester.scrollUntilVisible(find.text('התנתקות'), 200);
      expect(find.text('מחיקת החשבון'), findsOneWidget);
      expect(find.text('התנתקות'), findsOneWidget);
    });

    testWidgets('email banner renders nothing when not needed, explains when needed', (tester) async {
      await tester.pumpWidget(const MaterialApp(home: Scaffold(body: EmailVerificationBanner(visible: false))));
      expect(find.byType(TextButton), findsNothing);
      await tester.pumpWidget(MaterialApp(
          home: Scaffold(body: EmailVerificationBanner(visible: true, onDismissed: () {}))));
      expect(find.textContaining('אמת/י את כתובת האימייל'), findsOneWidget);
      expect(find.text('שלח קישור אימות'), findsOneWidget);
      expect(find.text('כבר אימתתי'), findsOneWidget);
    });
  });
}
