// Phase E (release engineering): environment selection, crash-report
// sanitizing and the global error handlers.
import 'package:firebase_core/firebase_core.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:petpal/core/config/app_environment.dart';
import 'package:petpal/core/monitoring/crash_reporting.dart';
import 'package:petpal/core/monitoring/error_reporter.dart';
import 'package:petpal/core/monitoring/error_sanitizer.dart';

class _RecordingSink implements ErrorSink {
  final List<(SanitizedError, bool, String?)> records = [];
  @override
  Future<void> record(SanitizedError error, StackTrace? stack,
      {required bool fatal, String? reason}) async {
    records.add((error, fatal, reason));
  }
}

class _ThrowingSink implements ErrorSink {
  @override
  Future<void> record(SanitizedError error, StackTrace? stack,
          {required bool fatal, String? reason}) =>
      throw StateError('sink down');
}

const _prodOptions = FirebaseOptions(
  apiKey: 'test-api-key',
  appId: '1:399710613869:android:0000',
  messagingSenderId: '399710613869',
  projectId: 'petpal-platform',
  storageBucket: 'petpal-platform.firebasestorage.app',
);

void main() {
  group('AppEnvironment', () {
    test('defaults to production', () {
      expect(AppEnvironment.parse(''), AppEnvironment.production);
      expect(AppEnvironment.parse('production'), AppEnvironment.production);
      expect(AppEnvironment.current, AppEnvironment.production);
    });

    test('emulator aliases', () {
      for (final name in ['emulator', 'EMULATORS', ' dev ']) {
        expect(AppEnvironment.parse(name), AppEnvironment.emulator);
      }
    });

    test('unknown names are rejected instead of falling back to production',
        () {
      expect(() => AppEnvironment.parse('prdo'), throwsArgumentError);
    });

    test('production keeps the generated options', () {
      expect(AppEnvironment.production.firebaseOptions(_prodOptions),
          same(_prodOptions));
    });

    test('emulator builds can never address the production project', () {
      final o = AppEnvironment.emulator.firebaseOptions(_prodOptions);
      expect(o.projectId, 'demo-petpal');
      expect(o.projectId.startsWith('demo-'), isTrue);
      expect(o.storageBucket, isNot(contains('petpal-platform')));
    });

    test('staging refuses to start until a staging project exists', () {
      expect(() => AppEnvironment.staging.firebaseOptions(_prodOptions),
          throwsUnsupportedError);
    });
  });

  group('ErrorSanitizer', () {
    String s(String x) => ErrorSanitizer.sanitize(x);

    test('removes emails', () {
      expect(
          s('user dana.levi+x@example.co.il not found'), isNot(contains('@')));
      expect(
          s('user dana.levi+x@example.co.il not found'), contains('<email>'));
    });

    test('removes API keys, JWTs and bearer tokens', () {
      const key = 'AIza${'Sy0123456789abcdefABCDEF0123456789x'}';
      expect(s('bad key $key'), isNot(contains(key)));
      expect(s('Authorization: Bearer abc.def-ghi'),
          isNot(contains('abc.def-ghi')));
      expect(s('token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln'),
          contains('<token>'));
    });

    test('URLs keep only scheme and host (no download tokens or file paths)',
        () {
      final out = s(
          'GET https://firebasestorage.googleapis.com/v0/b/x/o/id_photos%2Fuid123?alt=media&token=abcd-1234 failed');
      expect(out, contains('https://firebasestorage.googleapis.com/<path>'));
      expect(out, isNot(contains('id_photos')));
      expect(out, isNot(contains('abcd-1234')));
    });

    test('removes Firestore ids and uids from paths', () {
      final out = s(
          'PERMISSION_DENIED users/Xk3pQ9mN2vB7cL1zR8tY4wE6aS5d/private/account');
      expect(out, isNot(contains('Xk3pQ9mN2vB7cL1zR8tY4wE6aS5d')));
      expect(out, contains('users/<id>/private/account'));
    });

    test('removes phone and ID numbers', () {
      expect(s('phone +972-54-123-4567 invalid'), isNot(contains('123')));
      expect(s('id 039876543 rejected'), isNot(contains('039876543')));
    });

    test('removes base64 image data (verification photos)', () {
      const b64 =
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
      expect(s('decode failed: $b64'), isNot(contains('iVBORw0KGgo')));
      expect(s('data:image/jpeg;base64,$b64'), isNot(contains('base64,')));
    });

    test('removes quoted and Hebrew user text', () {
      expect(s('FormatException: Unexpected character in "שלום, הכלב שלי נבח"'),
          isNot(contains('שלום')));
      expect(s("can't parse 'my secret message'"), isNot(contains('secret')));
      expect(s('הודעה פרטית מאוד'), '<text>');
    });

    test('caps the length', () {
      expect(s('x ' * 1000).length,
          lessThanOrEqualTo(ErrorSanitizer.maxLength + 1));
    });

    test('keeps the useful, non-personal part', () {
      expect(
          s('[cloud_firestore/permission-denied] The caller does not have permission'),
          contains('permission-denied'));
    });

    test('describe() keeps the type and drops the duplicate prefix', () {
      final d =
          ErrorSanitizer.describe(StateError('Bad state for user@example.com'));
      expect(d.type, 'StateError');
      expect(d.toString(), isNot(contains('example.com')));
    });
  });

  group('ErrorReporter', () {
    late FlutterExceptionHandler? savedFlutter;
    setUp(() => savedFlutter = FlutterError.onError);
    tearDown(() => FlutterError.onError = savedFlutter);

    test(
        'Flutter errors are reported sanitized, without the widget diagnostics',
        () async {
      final sink = _RecordingSink();
      ErrorReporter(sink).install();
      // Keep the test runner's own handler from failing the test on purpose.
      final installed = FlutterError.onError!;
      FlutterError.onError = (d) => installed(d);
      installed(FlutterErrorDetails(
        exception: Exception('failed for owner@example.com'),
        stack: StackTrace.current,
        context: ErrorDescription('while building ChatBubble'),
        informationCollector: () =>
            [DiagnosticsNode.message('Text("private chat message")')],
      ));
      await Future<void>.delayed(Duration.zero);
      expect(sink.records, hasLength(1));
      final (error, fatal, reason) = sink.records.single;
      expect(error.toString(), isNot(contains('owner@example.com')));
      expect(error.toString(), isNot(contains('private chat message')));
      expect(reason, 'while building ChatBubble');
      expect(fatal, isTrue);
    });

    test('a failing sink never throws out of report()', () async {
      await ErrorReporter(_ThrowingSink())
          .report(Exception('x'), StackTrace.current);
    });

    test('non-fatal reports are marked non-fatal', () async {
      final sink = _RecordingSink();
      await ErrorReporter(sink).report(Exception('boom'), StackTrace.current);
      expect(sink.records.single.$2, isFalse);
    });
  });

  group('CrashReporting opt-in', () {
    test('off by default, and only for opted-in production release builds', () {
      expect(
          CrashReporting.enabledFor(
              optIn: false, releaseMode: true, env: AppEnvironment.production),
          isFalse);
      expect(
          CrashReporting.enabledFor(
              optIn: true, releaseMode: false, env: AppEnvironment.production),
          isFalse);
      expect(
          CrashReporting.enabledFor(
              optIn: true, releaseMode: true, env: AppEnvironment.emulator),
          isFalse);
      expect(
          CrashReporting.enabledFor(
              optIn: true, releaseMode: true, env: AppEnvironment.production),
          isTrue);
    });
  });
}
