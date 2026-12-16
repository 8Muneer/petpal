import 'package:firebase_crashlytics/firebase_crashlytics.dart';
import 'package:flutter/foundation.dart';

import '../config/app_environment.dart';
import 'error_reporter.dart';
import 'error_sanitizer.dart';

/// Crashlytics wiring (Phase E, OPS-1).
///
/// OFF unless the build opts in: `--dart-define=PETPAL_CRASH_REPORTING=true`,
/// and only in release builds against production. The native SDKs also start
/// with collection disabled (AndroidManifest / Info.plist), so nothing is sent
/// before this runs. Turning it on needs the owner's approval first: the Play
/// Data-safety form and the App Store privacy labels must list "crash logs and
/// diagnostics" before any build that sends them ships.
class CrashReporting {
  const CrashReporting._();

  static const _optIn = bool.fromEnvironment('PETPAL_CRASH_REPORTING');

  /// Whether this build may send crash reports.
  static bool enabledFor(
          {required bool optIn,
          required bool releaseMode,
          required AppEnvironment env}) =>
      optIn && releaseMode && env == AppEnvironment.production;

  /// Installs the global error handlers. Never throws.
  static Future<void> initialize(AppEnvironment env) async {
    final enabled =
        enabledFor(optIn: _optIn, releaseMode: kReleaseMode, env: env);
    ErrorSink sink = const DebugLogSink();
    try {
      await FirebaseCrashlytics.instance
          .setCrashlyticsCollectionEnabled(enabled);
      if (enabled) sink = _CrashlyticsSink(FirebaseCrashlytics.instance);
    } catch (e) {
      if (kDebugMode) {
        debugPrint(
            '[crash-reporting] unavailable: ${ErrorSanitizer.describe(e)}');
      }
    }
    ErrorReporter(sink).install();
  }
}

class _CrashlyticsSink implements ErrorSink {
  _CrashlyticsSink(this._crashlytics);

  final FirebaseCrashlytics _crashlytics;

  @override
  Future<void> record(SanitizedError error, StackTrace? stack,
      {required bool fatal, String? reason}) async {
    try {
      // printDetails: false: no extra copy of the error in device logs.
      await _crashlytics.recordError(error, stack,
          reason: reason, fatal: fatal, printDetails: false);
    } catch (_) {}
  }
}
