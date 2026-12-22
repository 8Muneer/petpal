import 'package:cloud_functions/cloud_functions.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:petpal/core/utils/callable_errors.dart';

FirebaseFunctionsException _err(String code, [String? reason]) =>
    FirebaseFunctionsException(
      code: code,
      message: 'server message',
      details: reason == null ? null : {'reason': reason},
    );

void main() {
  group('callableErrorMessage', () {
    test('daily limit, burst limit and global capacity get distinct messages',
        () {
      final daily =
          callableErrorMessage(_err('resource-exhausted', 'user_daily'));
      final burst =
          callableErrorMessage(_err('resource-exhausted', 'user_burst'));
      final global = callableErrorMessage(_err('resource-exhausted', 'global'));
      expect({daily, burst, global}.length, 3);
      expect(daily, contains('מחר'));
      expect(burst, contains('דקה'));
    });

    test('a capacity refusal without a reason is transient, not a daily limit',
        () {
      final busy = callableErrorMessage(_err('resource-exhausted'));
      expect(busy, contains('רגע'));
      expect(busy, isNot(contains('היומית')));
    });

    test('the AI kill switch reads as temporarily unavailable', () {
      expect(callableErrorMessage(_err('failed-precondition', 'ai_disabled')),
          contains('אינו זמין'));
    });

    test(
        'an identical AI request still running asks the user to wait, not "error"',
        () {
      final msg =
          callableErrorMessage(_err('failed-precondition', 'ai_in_progress'));
      expect(msg, contains('כבר מתבצעת'));
      expect(msg, isNot(callableErrorMessage(_err('failed-precondition'))));
    });

    test('App Check rejection asks the user to update the app', () {
      expect(callableErrorMessage(_err('failed-precondition', 'app_check')),
          contains('עדכן'));
    });

    test('AI not configured is reported as temporarily unavailable', () {
      expect(
          callableErrorMessage(
              _err('failed-precondition', 'ai_not_configured')),
          contains('אינו זמין'));
    });

    test('ownership denial explains the compare rule', () {
      expect(callableErrorMessage(_err('permission-denied', 'not_owner')),
          contains('דיווח שפרסמת'));
      expect(
          callableErrorMessage(_err('permission-denied')), contains('הרשאה'));
    });

    test('network failures and sign-out have their own messages', () {
      expect(callableErrorMessage(_err('unavailable')), contains('חיבור'));
      expect(callableErrorMessage(_err('unauthenticated')), contains('להתחבר'));
    });

    test('unknown errors and non-Functions errors use the caller fallback', () {
      expect(callableErrorMessage(_err('internal'), fallback: 'X'), 'X');
      expect(callableErrorMessage(StateError('boom'), fallback: 'Y'), 'Y');
      expect(callableErrorMessage(_err('failed-precondition'), fallback: 'Z'),
          'Z');
    });

    test('server English text is never shown to the user', () {
      for (final code in [
        'resource-exhausted',
        'failed-precondition',
        'permission-denied',
        'unauthenticated',
        'unavailable',
        'internal',
      ]) {
        expect(callableErrorMessage(_err(code)),
            isNot(contains('server message')));
      }
    });

    test('F-5.1: an admin-check outage is not reported as a network problem',
        () {
      final msg =
          callableErrorMessage(_err('unavailable', 'admin_check_unavailable'));
      expect(msg, contains('המנהלים'));
      expect(msg, contains('לא בוצע שינוי'));
      expect(msg, isNot(contains('חיבור')));
    });

    test('F-5.1: demoting the last admin has its own message', () {
      final msg =
          callableErrorMessage(_err('failed-precondition', 'last_admin_role'));
      expect(msg, contains('האחרון'));
      expect(
          msg,
          isNot(equals(callableErrorMessage(
              _err('failed-precondition', 'last_admin')))));
    });

    test('F-5.1: promoting an account without a sign-in is explained', () {
      expect(
          callableErrorMessage(
              _err('failed-precondition', 'target_no_sign_in')),
          contains('התחברות פעילה'));
    });
  });
}
