import 'package:equatable/equatable.dart';

enum LostFoundType { lost, found }

enum LostFoundStatus { active, resolved }

/// Matching states written by the server (functions/index.js):
/// * `limited` — the reporter used up today's automatic AI runs; the post is
///   published but wasn't sent to the AI.
/// * `unavailable` — the AI service couldn't be used (credits, configuration,
///   outage); the post is published and can be retried later.
/// * `failed` — the run ended with an unexpected error (e.g. the image
///   couldn't be processed or the AI gave no valid answer).
enum MatchingStatus { pending, searching, done, limited, unavailable, failed }

class MatchFeature extends Equatable {
  final String featureName;
  final String pet1Value;
  final String pet2Value;
  final String status; // 'MATCH' | 'MISMATCH' | 'CANNOT_DETERMINE'

  const MatchFeature({
    required this.featureName,
    required this.pet1Value,
    required this.pet2Value,
    required this.status,
  });

  @override
  List<Object?> get props => [featureName, pet1Value, pet2Value, status];
}

class LostFoundMatch extends Equatable {
  final String postId;
  final String imageUrl;
  final String reporterName;
  final int confidence;
  final String reason;
  final List<MatchFeature> features;

  const LostFoundMatch({
    required this.postId,
    required this.imageUrl,
    required this.reporterName,
    required this.confidence,
    required this.reason,
    this.features = const [],
  });

  @override
  List<Object?> get props => [postId, confidence, features];
}

class LostFoundPost extends Equatable {
  final String id;
  final String reporterUid;
  final String reporterName;
  final String? reporterPhotoUrl;
  final LostFoundType type;
  final String petName;
  final String species;
  final String breed;
  final String color;
  final String description;
  final String area;
  final String imageUrl;
  final String? size;   // 'קטן' | 'בינוני' | 'גדול'
  final String? gender; // 'זכר' | 'נקבה'
  final LostFoundStatus status;
  final MatchingStatus matchingStatus;
  /// When the server's current matching run stops counting as alive. A
  /// `searching` post past this time was interrupted (e.g. a timeout).
  final DateTime? matchingLeaseExpiresAt;
  final DateTime? createdAt;
  final List<LostFoundMatch> matches;
  final double? latitude;
  final double? longitude;

  const LostFoundPost({
    required this.id,
    required this.reporterUid,
    required this.reporterName,
    this.reporterPhotoUrl,
    required this.type,
    required this.petName,
    required this.species,
    required this.breed,
    required this.color,
    required this.description,
    required this.area,
    required this.imageUrl,
    this.size,
    this.gender,
    this.status = LostFoundStatus.active,
    this.matchingStatus = MatchingStatus.pending,
    this.matchingLeaseExpiresAt,
    this.createdAt,
    this.matches = const [],
    this.latitude,
    this.longitude,
  });

  @override
  List<Object?> get props => [id, reporterUid, type, status, matchingStatus, matchingLeaseExpiresAt, imageUrl, size, gender, latitude, longitude];
}
