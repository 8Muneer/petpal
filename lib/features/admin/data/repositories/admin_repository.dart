import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:rxdart/rxdart.dart';
import 'package:cloud_functions/cloud_functions.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:petpal/features/admin/domain/entities/verification_request.dart';
import 'package:petpal/features/explore/domain/entities/poi_model.dart';

class AdminRepository {
  final FirebaseFirestore _firestore;

  AdminRepository(this._firestore);

  // --- Dashboard Stats ---
  Future<Map<String, int>> getAdminStats() async {
    final usersCount = await _firestore.collection('users').count().get();
    final pendingVerifications = await _firestore
        .collection('verification_requests')
        .where('status', isEqualTo: 'pending')
        .count()
        .get();
    final poisCount = await _firestore.collection('pois').count().get();
    final reportsCount = await _firestore
        .collection('reports')
        .where('status', isEqualTo: 'open')
        .count()
        .get();

    return {
      'totalUsers': usersCount.count ?? 0,
      'pendingVerifications': pendingVerifications.count ?? 0,
      'totalPois': poisCount.count ?? 0,
      'openReports': reportsCount.count ?? 0,
    };
  }

  // --- POI Management ---

  /// Saves a POI and returns its Firestore document ID.
  /// For new POIs (poi.id is empty) Firestore auto-generates the ID and we
  /// return it so callers can use it immediately — e.g., to upload an image
  /// under the correct Storage path instead of a temporary placeholder.
  Future<String> savePOI(POI poi) async {
    final docRef =
        _firestore.collection('pois').doc(poi.id.isEmpty ? null : poi.id);

    // NOTE: 'rating' and 'reviewCount' are intentionally excluded here.
    // They are owned by the reviews sub-system and updated atomically when
    // users submit reviews. Writing them from the admin editor would overwrite
    // live review data with the stale snapshot from when the editor was opened.
    // Coordinates are optional. Writing `null` to Firestore stores a literal
    // null field, which is fine — the detail screen and distance sort both
    // handle null coords gracefully. We keep them in the map so that an admin
    // who clears the fields can actually remove coordinates from an existing doc.
    await docRef.set({
      'name': poi.name,
      'type': poi.type.name,
      'latitude': poi.latitude,   // null → stored as Firestore null
      'longitude': poi.longitude, // null → map section hidden in detail screen
      'imageUrl': poi.imageUrls.isNotEmpty ? poi.imageUrls.first : poi.imageUrl,
      'imageUrls': poi.imageUrls,
      'address': poi.address,
      'phoneNumber': poi.phoneNumber,
      'isEmergency': poi.isEmergency,
      'tags': poi.tags,
      'description': poi.description,
      'website': poi.website,
      'email': poi.email,
      'open24h': poi.open24h,
      'openingHours': poi.openingHours,
      'services': poi.services,
      'updatedAt': FieldValue.serverTimestamp(),
    }, SetOptions(merge: true));

    return docRef.id;
  }

  /// Patches the imageUrl(s) fields on an existing POI document.
  /// Called after uploading images for a newly created POI, once we have
  /// the Firestore-assigned document ID.
  Future<void> updatePOIImageUrls(String poiId, List<String> imageUrls) async {
    await _firestore.collection('pois').doc(poiId).update({
      'imageUrl': imageUrls.isNotEmpty ? imageUrls.first : null,
      'imageUrls': imageUrls,
    });
  }

  Future<void> deletePOI(String poiId) async {
    await _firestore.collection('pois').doc(poiId).delete();
  }

  Stream<List<POI>> watchAllPOIs() {
    // We order by 'name' (always present) instead of 'updatedAt'.
    // Firestore excludes documents from an orderBy query when the ordered field
    // is missing — so any POI seeded directly in the Firestore Console without
    // an 'updatedAt' field would silently vanish from the admin list.
    // 'name' is a required field on every POI, making this ordering safe for
    // both admin-created and console-seeded documents.
    return _firestore
        .collection('pois')
        .orderBy('name')
        .snapshots()
        .map((snapshot) =>
            snapshot.docs.map((doc) => POI.fromFirestore(doc)).toList());
  }

  // --- User Oversight ---
  /// Public profiles merged with private account details (SEC-1: email and
  /// phone live in users/{uid}/private/account, readable by admins through
  /// the collection-group rule). Legacy public copies are kept as a fallback.
  Stream<List<Map<String, dynamic>>> watchAllUsers() {
    final users = _firestore.collection('users').orderBy('name').snapshots();
    final accounts = _firestore
        .collectionGroup('private')
        .snapshots()
        .map<Map<String, Map<String, dynamic>>>((snap) => {
              for (final doc in snap.docs)
                if (doc.id == 'account' && doc.reference.parent.parent != null)
                  doc.reference.parent.parent!.id: doc.data(),
            })
        // Never let the private side block the directory.
        .onErrorReturn(const {})
        .startWith(const {});
    return Rx.combineLatest2(
      users,
      accounts,
      (QuerySnapshot<Map<String, dynamic>> snapshot,
              Map<String, Map<String, dynamic>> privateByUid) =>
          snapshot.docs.map((doc) {
        final p = privateByUid[doc.id] ?? const <String, dynamic>{};
        return <String, dynamic>{
          ...doc.data(),
          if (p['email'] != null) 'email': p['email'],
          if (p['phone'] != null) 'phone': p['phone'],
          'uid': doc.id,
        };
      }).toList(),
    );
  }

  /// SAFE-1: suspend ([days]), ban, or lift a restriction through the
  /// setUserRestriction Cloud Function — audited, refreshes the user's
  /// claims and revokes their sessions, withdraws their open activity.
  /// firestore.rules make the restriction fields server-only.
  Future<void> setUserRestriction({
    required String targetUid,
    required String action, // 'suspend' | 'ban' | 'lift'
    int? days,
    String? reasonCode,
    String? note,
  }) async {
    await FirebaseFunctions.instance.httpsCallable('setUserRestriction').call({
      'targetUid': targetUid,
      'action': action,
      if (days != null) 'days': days,
      if (reasonCode != null) 'reasonCode': reasonCode,
      if (note != null && note.trim().isNotEmpty) 'note': note.trim(),
    });
  }

  /// Promotes or revokes admin via the setUserRole Cloud Function — never a
  /// direct Firestore write. The function verifies the caller is already an
  /// admin, refuses to demote the last remaining admin, and writes an audit
  /// log entry; firestore.rules excludes `role` from the client-update branch
  /// specifically so this is the only path that can change it.
  Future<void> setUserRole(String targetUid, String newRole) async {
    final callable =
        FirebaseFunctions.instance.httpsCallable('setUserRole');
    await callable.call({'targetUid': targetUid, 'newRole': newRole});
  }

  /// Resolves a user's display name from their UID. Used by admin views that
  /// only have a UID — e.g. legacy verification requests created before the
  /// name was denormalized onto the request. Returns null if the user doc is
  /// missing or has no usable name.
  Future<String?> getUserName(String userId) async {
    if (userId.isEmpty) return null;
    final doc = await _firestore.collection('users').doc(userId).get();
    final name = doc.data()?['name'];
    return (name is String && name.trim().isNotEmpty) ? name.trim() : null;
  }

  // --- Sitter Verification ---
  Stream<List<VerificationRequest>> watchPendingVerifications() {
    return _firestore
        .collection('verification_requests')
        .where('status', isEqualTo: 'pending')
        .orderBy('requestedAt', descending: true)
        .snapshots()
        .map((snapshot) => snapshot.docs
            .map((doc) => VerificationRequest.fromFirestore(doc))
            .toList());
  }

  /// SAFE-2: approve/reject a request, or revoke a provider's verification
  /// ([targetUid], decision 'revoke'), through the reviewVerificationRequest
  /// Cloud Function (transactional, audited). Clients can't write isVerified
  /// or the request status directly.
  Future<void> reviewVerification({
    String? requestId,
    String? targetUid,
    required String decision, // 'approve' | 'reject' | 'revoke'
    String? notes,
  }) async {
    await FirebaseFunctions.instance.httpsCallable('reviewVerificationRequest').call({
      if (requestId != null) 'requestId': requestId,
      if (targetUid != null) 'targetUid': targetUid,
      'decision': decision,
      if (notes != null && notes.isNotEmpty) 'notes': notes,
    });
  }
}

final adminRepositoryProvider = Provider<AdminRepository>((ref) {
  return AdminRepository(FirebaseFirestore.instance);
});
