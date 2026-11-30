import 'package:cloud_firestore/cloud_firestore.dart';

class VerificationRequest {
  final String id;
  final String userId;
  // Denormalized at request creation so admin views can show a name without a
  // second read. Null on legacy requests — those fall back to a live lookup.
  final String? userName;
  final String status; // pending, approved, rejected
  final List<String> documents;
  // Typed URLs for the two verification layers. Newer requests populate these
  // so the admin review can label each photo; older requests only have the
  // untyped `documents` list, so both fall back to it below.
  final String? idPhotoUrl;
  final String? selfieUrl;
  final String? notes;
  final String? reviewedBy;
  final DateTime requestedAt;
  final DateTime? resolvedAt;

  VerificationRequest({
    required this.id,
    required this.userId,
    this.userName,
    required this.status,
    this.documents = const [],
    this.idPhotoUrl,
    this.selfieUrl,
    this.notes,
    this.reviewedBy,
    required this.requestedAt,
    this.resolvedAt,
  });

  /// The denormalized name, or null if this request predates the field.
  String? get resolvedUserName {
    final n = userName?.trim();
    return (n != null && n.isNotEmpty) ? n : null;
  }

  /// The ID document photo. Falls back to the first `documents` entry for
  /// requests created before the typed fields existed.
  String? get resolvedIdPhotoUrl =>
      idPhotoUrl ?? (documents.isNotEmpty ? documents.first : null);

  /// The live face photo. Only present on requests created with the
  /// second verification layer.
  String? get resolvedSelfieUrl => selfieUrl;

  factory VerificationRequest.fromFirestore(DocumentSnapshot doc) {
    final data = doc.data() as Map<String, dynamic>;
    return VerificationRequest(
      id: doc.id,
      userId: data['userId'] ?? '',
      userName: data['userName'],
      status: data['status'] ?? 'pending',
      documents: List<String>.from(data['documents'] ?? []),
      idPhotoUrl: data['idPhotoUrl'],
      selfieUrl: data['selfieUrl'],
      notes: data['notes'],
      reviewedBy: data['reviewedBy'],
      requestedAt: (data['requestedAt'] as Timestamp?)?.toDate() ?? DateTime.now(),
      resolvedAt: (data['resolvedAt'] as Timestamp?)?.toDate(),
    );
  }

  Map<String, dynamic> toMap() {
    return {
      'userId': userId,
      if (userName != null) 'userName': userName,
      'status': status,
      'documents': documents,
      if (idPhotoUrl != null) 'idPhotoUrl': idPhotoUrl,
      if (selfieUrl != null) 'selfieUrl': selfieUrl,
      'notes': notes,
      'reviewedBy': reviewedBy,
      'requestedAt': Timestamp.fromDate(requestedAt),
      if (resolvedAt != null) 'resolvedAt': Timestamp.fromDate(resolvedAt!),
    };
  }
}
