import 'dart:convert';

import 'package:cloud_functions/cloud_functions.dart';
import 'package:image_picker/image_picker.dart';

class IdPhotoService {
  final FirebaseFunctions _functions;
  final ImagePicker _picker;

  IdPhotoService({
    FirebaseFunctions? functions,
    ImagePicker? picker,
  })  : _functions = functions ?? FirebaseFunctions.instance,
        _picker = picker ?? ImagePicker();

  /// Pick the ID photo from gallery or camera, returns the [XFile] or null if cancelled.
  Future<XFile?> pickImage(ImageSource source) async {
    return _picker.pickImage(
      source: source,
      maxWidth: 1600,
      maxHeight: 1600,
      imageQuality: 85,
    );
  }

  /// Capture a live face photo. Locked to [ImageSource.camera] and the front
  /// camera on purpose: there is no gallery path, so the selfie must be taken
  /// in the moment rather than picked from an existing file. Returns the
  /// captured [XFile] or null if the user backed out of the camera.
  Future<XFile?> captureLiveSelfie() async {
    return _picker.pickImage(
      source: ImageSource.camera,
      preferredCameraDevice: CameraDevice.front,
      maxWidth: 1600,
      maxHeight: 1600,
      imageQuality: 85,
    );
  }

  /// Submits the ID photo and the live selfie for review (SAFE-2).
  ///
  /// Phase D: the images go to the submitProviderVerification Cloud
  /// Function, which stores them with the Admin SDK and files the pending
  /// request in one step. No client ever uploads them, so no Firebase
  /// download token (a bearer URL) is ever created for an ID document, and
  /// storage.rules deny client writes to those folders. Returns the request
  /// id. Throws [FirebaseFunctionsException] (see callableErrorMessage).
  Future<String> submitVerification(XFile idPhoto, XFile selfie) async {
    final idBytes = await idPhoto.readAsBytes();
    final selfieBytes = await selfie.readAsBytes();
    final result = await _functions
        .httpsCallable('submitProviderVerification',
            options: HttpsCallableOptions(timeout: const Duration(seconds: 90)))
        .call<Map<String, dynamic>>({
      'idImage': base64Encode(idBytes),
      'selfieImage': base64Encode(selfieBytes),
    });
    return (result.data['requestId'] ?? '').toString();
  }
}
