import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:petpal/core/constants/app_constants.dart';
import 'package:petpal/features/profile/data/models/profile_model.dart';
import 'package:petpal/features/profile/data/profile_fields.dart';
import 'package:rxdart/rxdart.dart';

class ProfileRemoteDatasource {
  final FirebaseFirestore _firestore;

  ProfileRemoteDatasource({required FirebaseFirestore firestore})
      : _firestore = firestore;

  CollectionReference get _usersRef =>
      _firestore.collection(AppConstants.usersCollection);

  DocumentReference<Map<String, dynamic>> _accountRef(String uid) =>
      _usersRef.doc(uid).collection('private').doc('account');

  /// A profile with private details when the caller may read them (own
  /// profile, admins); the public profile only otherwise.
  Future<ProfileModel?> getProfile(String uid) async {
    final doc = await _usersRef.doc(uid).get();
    if (!doc.exists) return null;
    Map<String, dynamic>? private;
    try {
      private = (await _accountRef(uid).get()).data();
    } on FirebaseException catch (_) {
      private = null; // someone else's profile — public part only
    }
    return ProfileModel.fromFirestore(doc, private: private);
  }

  /// Writes public fields to users/{uid} and private ones (SEC-1) to
  /// users/{uid}/private/account. A legacy public copy of a private field is
  /// removed as soon as the user saves the new value.
  Future<void> updateProfile(String uid, Map<String, dynamic> data) async {
    final parts = splitProfileUpdate(data);
    final now = FieldValue.serverTimestamp();
    await _usersRef.doc(uid).update({
      ...parts.public,
      for (final key in parts.private.keys) key: FieldValue.delete(),
      'updatedAt': now,
    });
    if (parts.private.isNotEmpty) {
      await _accountRef(uid).set({...parts.private, 'updatedAt': now}, SetOptions(merge: true));
    }
  }

  /// Someone else's (or any) profile: public fields only.
  Stream<ProfileModel?> watchProfile(String uid) {
    return _usersRef.doc(uid).snapshots().map((doc) {
      if (!doc.exists) return null;
      return ProfileModel.fromFirestore(doc);
    });
  }

  /// The signed-in user's own profile, including private account details.
  Stream<ProfileModel?> watchOwnProfile(String uid) {
    return Rx.combineLatest2(
      _usersRef.doc(uid).snapshots(),
      _accountRef(uid).snapshots(),
      (DocumentSnapshot doc, DocumentSnapshot<Map<String, dynamic>> account) {
        if (!doc.exists) return null;
        return ProfileModel.fromFirestore(doc, private: account.data());
      },
    );
  }
}
