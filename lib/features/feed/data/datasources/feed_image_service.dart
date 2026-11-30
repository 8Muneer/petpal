import 'package:firebase_storage/firebase_storage.dart';
import 'package:image_picker/image_picker.dart';

class FeedImageService {
  final FirebaseStorage _storage;
  final ImagePicker _picker;

  FeedImageService({
    required FirebaseStorage storage,
    ImagePicker? picker,
  })  : _storage = storage,
        _picker = picker ?? ImagePicker();

  Future<XFile?> pickImage(ImageSource source) async {
    return _picker.pickImage(
      source: source,
      maxWidth: 1024,
      maxHeight: 1024,
      imageQuality: 85,
    );
  }

  /// Uploads under `post_images/{uid}/` — storage.rules only let the uploader
  /// write or delete files in their own folder.
  Future<List<String>> uploadPostImages(
      String uid, String postId, List<XFile> files) async {
    final urls = <String>[];
    final timestamp = DateTime.now().millisecondsSinceEpoch;
    for (var i = 0; i < files.length; i++) {
      final ref =
          _storage.ref().child('post_images/$uid/${postId}_${timestamp}_$i');
      await ref.putData(
        await files[i].readAsBytes(),
        SettableMetadata(contentType: 'image/jpeg'),
      );
      urls.add(await ref.getDownloadURL());
    }
    return urls;
  }

  Future<void> deleteImageByUrl(String url) async {
    try {
      final ref = _storage.refFromURL(url);
      await ref.delete();
    } on FirebaseException catch (e) {
      if (e.code != 'object-not-found') rethrow;
    } catch (_) {
      // Ignored if URL is not a valid Storage reference or other error
    }
  }
}
