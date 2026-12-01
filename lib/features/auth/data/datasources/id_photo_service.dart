import 'package:firebase_storage/firebase_storage.dart';
import 'package:image_picker/image_picker.dart';

class IdPhotoService {
  final FirebaseStorage _storage;
  final ImagePicker _picker;

  IdPhotoService({
    required FirebaseStorage storage,
    ImagePicker? picker,
  })  : _storage = storage,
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

  /// Upload the picked ID photo and return its Storage path. No download URL
  /// is created or stored (PRIV-2): admins open the image through an
  /// authenticated Storage read, which storage.rules limit to the owner and
  /// admins — a permanent tokenized URL would bypass those rules.
  Future<String> uploadIdPhoto(String uid, XFile file) async {
    return _uploadTo('id_photos/$uid', file);
  }

  /// Upload the live face photo and return its Storage path (see above).
  /// Stored under a separate path from the ID so Storage rules and the admin
  /// review can treat the two documents distinctly.
  Future<String> uploadSelfiePhoto(String uid, XFile file) async {
    return _uploadTo('selfie_photos/$uid', file);
  }

  Future<String> _uploadTo(String path, XFile file) async {
    final ref = _storage.ref().child(path);
    final bytes = await file.readAsBytes();
    await ref.putData(
      bytes,
      SettableMetadata(contentType: 'image/jpeg'),
    );
    return ref.fullPath;
  }
}
