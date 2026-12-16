import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:cloud_functions/cloud_functions.dart';
import 'package:firebase_auth/firebase_auth.dart';
import 'package:firebase_storage/firebase_storage.dart';

import 'app_environment.dart';

/// Emulator ports, matching firebase.json.
class EmulatorPorts {
  const EmulatorPorts._();
  static const auth = 9099;
  static const firestore = 8080;
  static const storage = 9199;
  static const functions = 5001;
}

/// Points every Firebase service at the local emulators for
/// `PETPAL_ENV=emulator` builds. Must run right after Firebase.initializeApp
/// and before anything reads or writes. No-op for other environments.
Future<void> connectToEmulatorsIfNeeded(AppEnvironment env) async {
  if (!env.usesEmulators) return;
  final host = AppEnvironment.emulatorHost;
  await FirebaseAuth.instance.useAuthEmulator(host, EmulatorPorts.auth);
  FirebaseFirestore.instance
      .useFirestoreEmulator(host, EmulatorPorts.firestore);
  await FirebaseStorage.instance
      .useStorageEmulator(host, EmulatorPorts.storage);
  FirebaseFunctions.instance
      .useFunctionsEmulator(host, EmulatorPorts.functions);
}
