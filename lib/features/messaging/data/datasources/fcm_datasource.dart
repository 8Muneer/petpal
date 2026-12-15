import 'package:cloud_firestore/cloud_firestore.dart';

class FcmDatasource {
  final FirebaseFirestore _db;

  FcmDatasource(this._db);

  // Push tokens are private account details (SEC-1): they live in
  // users/{uid}/private/account, readable only by the owner and admins.
  DocumentReference<Map<String, dynamic>> _account(String uid) =>
      _db.collection('users').doc(uid).collection('private').doc('account');

  Future<void> saveToken(String uid, String token) async {
    await _account(uid).set(
      {'fcmTokens': FieldValue.arrayUnion([token])},
      SetOptions(merge: true),
    );
  }

  Future<void> removeToken(String uid, String token) async {
    try {
      await _account(uid).update({
        'fcmTokens': FieldValue.arrayRemove([token]),
      });
    } on FirebaseException catch (e) {
      if (e.code != 'not-found') rethrow;
    }
  }
}
