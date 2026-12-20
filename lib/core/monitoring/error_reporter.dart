import 'dart:async';

import 'package:flutter/foundation.dart';

import 'error_sanitizer.dart';

/// Where sanitized errors go. Implementations must never throw.
abstract class ErrorSink {
  Future<void> record(SanitizedError error, StackTrace? stack,
      {required bool fatal, String? reason});
}

/// Default sink: prints in debug builds, sends nothing anywhere.
class DebugLogSink implements ErrorSink {
  const DebugLogSink();

  @override
  Future<void> record(SanitizedError error, StackTrace? stack,
      {required bool fatal, String? reason}) async {
    if (kDebugMode) {
      final note = reason == null ? '' : ' ($reason)';
      debugPrint('[error] ${fatal ? 'fatal' : 'non-fatal'} $error$note');
    }
  }
}

/// App-wide error reporting (Phase E, OPS-1 / UX-1).
///
/// Installs the global Flutter and platform error handlers and forwards every
/// uncaught error to an [ErrorSink], always through [ErrorSanitizer] first. Only
/// the exception's type, a redacted message and the stack trace are reported:
/// never [FlutterErrorDetails.informationCollector] (widget trees can hold the
/// text on screen, such as chat messages), never user ids, emails or custom keys.
class ErrorReporter {
  ErrorReporter(this._sink);

  final ErrorSink _sink;

  static ErrorReporter? _instance;

  /// The installed reporter, or a debug-only one before [install].
  static ErrorReporter get instance =>
      _instance ??= ErrorReporter(const DebugLogSink());

  /// Replaces the global handlers. Debug builds still show errors as usual.
  void install() {
    _instance = this;
    final previousFlutterHandler = FlutterError.onError;
    FlutterError.onError = (details) {
      if (kDebugMode) {
        (previousFlutterHandler ?? FlutterError.presentError)(details);
      }
      unawaited(report(details.exception, details.stack,
          fatal: !details.silent, reason: _context(details)));
    };
    PlatformDispatcher.instance.onError = (error, stack) {
      if (kDebugMode) debugPrint('[error] uncaught: $error');
      unawaited(report(error, stack, fatal: true));
      return true;
    };
  }

  /// Reports [error]. Safe to call from any catch block; never throws.
  Future<void> report(Object error, StackTrace? stack,
      {bool fatal = false, String? reason}) async {
    try {
      await _sink.record(
        ErrorSanitizer.describe(error),
        stack,
        fatal: fatal,
        reason: reason == null ? null : ErrorSanitizer.sanitize(reason),
      );
    } catch (_) {
      // Reporting must never become a second failure.
    }
  }

  /// Shorthand for non-fatal errors caught by app code.
  static void recordNonFatal(Object error, StackTrace stack, {String? reason}) {
    unawaited(instance.report(error, stack, reason: reason));
  }

  /// The short "while …" phrase Flutter attaches (e.g. "while building X"),
  /// without the diagnostics tree.
  static String? _context(FlutterErrorDetails details) {
    final context = details.context;
    if (context == null) return null;
    try {
      return context.toDescription();
    } catch (_) {
      return null;
    }
  }
}
