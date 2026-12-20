import 'package:firebase_app_check/firebase_app_check.dart';
import 'package:firebase_messaging/firebase_messaging.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart'
    show SystemChrome, SystemUiMode, SystemUiOverlayStyle, rootBundle;
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:firebase_core/firebase_core.dart';
import 'package:google_fonts/google_fonts.dart';
import 'package:petpal/core/config/app_environment.dart';
import 'package:petpal/core/config/firebase_bootstrap.dart';
import 'package:petpal/core/monitoring/crash_reporting.dart';
import 'package:petpal/core/services/notification_service.dart';

import 'package:petpal/firebase_options.dart';
import 'package:petpal/app.dart';

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  // Fonts are bundled in assets/google_fonts/ — never fetch at runtime, so
  // first paint is correct even with no network.
  GoogleFonts.config.allowRuntimeFetching = false;
  LicenseRegistry.addLicense(() async* {
    for (final path in [
      'assets/google_fonts/OFL_Heebo.txt',
      'assets/google_fonts/OFL_FrankRuhlLibre.txt',
    ]) {
      yield LicenseEntryWithLineBreaks(
        ['google_fonts'],
        await rootBundle.loadString(path),
      );
    }
  });
  // Phase E: the backend is chosen at build time (PETPAL_ENV). An unknown or
  // unconfigured environment fails here, before any Firebase call.
  final env = AppEnvironment.current;
  await Firebase.initializeApp(
    options: env.firebaseOptions(DefaultFirebaseOptions.currentPlatform),
  );
  await connectToEmulatorsIfNeeded(env);
  // Global error handlers; crash reports are sanitized and off unless the
  // build opts in (see CrashReporting).
  await CrashReporting.initialize(env);
  if (!env.usesEmulators) await _activateAppCheck();
  FirebaseMessaging.onBackgroundMessage(firebaseMessagingBackgroundHandler);

  // Edge-to-edge: the app draws behind the system nav bar and the bar
  // itself is transparent, so it blends into the app's UI instead of
  // showing a solid black strip.
  SystemChrome.setEnabledSystemUIMode(SystemUiMode.edgeToEdge);
  SystemChrome.setSystemUIOverlayStyle(
    const SystemUiOverlayStyle(
      systemNavigationBarColor: Colors.transparent,
      systemNavigationBarIconBrightness: Brightness.dark,
    ),
  );

  runApp(
    const ProviderScope(
      child: PetPalApp(),
    ),
  );
}

/// Attaches an App Check token to Firebase requests so the backend can tell
/// the real app from scripts using the public API key. Store builds use Play
/// Integrity / App Attest. Debug builds, and sideloaded tester builds built
/// with `--dart-define=APP_CHECK_DEBUG=true`, use the debug provider, whose
/// token must be registered in the Firebase console before enforcement.
///
/// Never fatal: if activation fails the app still runs, and the backend
/// (App Check in monitor mode) just records the request as unverified.
Future<void> _activateAppCheck() async {
  const forceDebug = bool.fromEnvironment('APP_CHECK_DEBUG');
  const useDebug = !kReleaseMode || forceDebug;
  try {
    await FirebaseAppCheck.instance.activate(
      androidProvider:
          useDebug ? AndroidProvider.debug : AndroidProvider.playIntegrity,
      appleProvider: useDebug
          ? AppleProvider.debug
          : AppleProvider.appAttestWithDeviceCheckFallback,
    );
  } catch (e) {
    debugPrint('[AppCheck] activation failed: $e');
  }
}
