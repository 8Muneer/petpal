import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:petpal/core/providers/firebase_providers.dart';

/// STORE-4 blocking and support requests.
///
/// A block is `users/{me}/blocked/{otherUid}` — private to the blocker (the
/// blocked person is never told). firestore.rules enforce it in both
/// directions for conversations, messages, bookings, offers and comments,
/// and acceptServiceApplication checks it too; the app additionally hides
/// the blocked person's posts, comments, listings and chats.
class TrustRepository {
  TrustRepository(this._db);
  final FirebaseFirestore _db;

  CollectionReference<Map<String, dynamic>> _blocked(String uid) =>
      _db.collection('users').doc(uid).collection('blocked');

  Future<void> block(String myUid, String otherUid) async {
    if (myUid == otherUid || otherUid.isEmpty) return;
    await _blocked(myUid).doc(otherUid).set({
      'blockedUid': otherUid,
      'createdAt': FieldValue.serverTimestamp(),
    });
  }

  Future<void> unblock(String myUid, String otherUid) =>
      _blocked(myUid).doc(otherUid).delete();

  Stream<Set<String>> watchBlocked(String myUid) => _blocked(myUid)
      .snapshots()
      .map((s) => s.docs.map((d) => d.id).toSet());

  /// "Contact support" — also available to suspended/banned users (appeals).
  /// Rate limited on the server (onSupportRequestCreate).
  Future<void> submitSupportRequest({
    required String uid,
    required String category,
    required String message,
    String subject = '',
  }) async {
    await _db.collection('support_requests').add({
      'uid': uid,
      'category': category,
      'subject': subject.trim(),
      'message': message.trim(),
      'status': 'open',
      'createdAt': FieldValue.serverTimestamp(),
    });
  }

  Stream<List<QueryDocumentSnapshot<Map<String, dynamic>>>> watchMySupportRequests(String uid) => _db
      .collection('support_requests')
      .where('uid', isEqualTo: uid)
      .snapshots()
      .map((s) => s.docs);

  /// Admin: all support requests, newest first.
  Stream<List<QueryDocumentSnapshot<Map<String, dynamic>>>> watchAllSupportRequests() => _db
      .collection('support_requests')
      .orderBy('createdAt', descending: true)
      .limit(200)
      .snapshots()
      .map((s) => s.docs);

  Future<void> updateSupportRequest(String id, {required String status, String? reply, required String adminUid}) =>
      _db.collection('support_requests').doc(id).update({
        'status': status,
        if (reply != null && reply.trim().isNotEmpty) 'adminReply': reply.trim(),
        'handledBy': adminUid,
        'handledAt': FieldValue.serverTimestamp(),
      });
}

final trustRepositoryProvider = Provider<TrustRepository>(
    (ref) => TrustRepository(ref.watch(firebaseFirestoreProvider)));

/// The signed-in user's blocked uids (empty when signed out or on error, so
/// a failed read never hides content by mistake — the server still enforces).
final blockedUidsProvider = StreamProvider<Set<String>>((ref) {
  final uid = ref.watch(authStateChangesProvider).asData?.value?.uid;
  if (uid == null) return Stream.value(const <String>{});
  return ref
      .watch(trustRepositoryProvider)
      .watchBlocked(uid)
      .handleError((_) {})
      .startWithEmpty();
});

extension<T> on Stream<Set<T>> {
  Stream<Set<T>> startWithEmpty() async* {
    yield <T>{};
    yield* this;
  }
}

/// Support request categories (firestore.rules) with Hebrew labels.
const supportCategories = <String, String>{
  'account': 'חשבון והתחברות',
  'restriction': 'השעיה / השבתת חשבון (ערעור)',
  'safety': 'בטיחות או הטרדה',
  'verification': 'אימות זהות לנותני שירות',
  'booking': 'הזמנות ושירותים',
  'privacy': 'פרטיות ומחיקת מידע',
  'other': 'אחר',
};
