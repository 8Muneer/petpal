import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:petpal/features/lost_and_found/domain/entities/lost_found_post.dart';

class MatchFeatureModel extends MatchFeature {
  const MatchFeatureModel({
    required super.featureName,
    required super.pet1Value,
    required super.pet2Value,
    required super.status,
  });

  factory MatchFeatureModel.fromMap(Map<String, dynamic> map) {
    return MatchFeatureModel(
      featureName: map['featureName'] as String? ?? '',
      pet1Value: map['pet1Value'] as String? ?? '',
      pet2Value: map['pet2Value'] as String? ?? '',
      status: map['status'] as String? ?? 'CANNOT_DETERMINE',
    );
  }

  factory MatchFeatureModel.fromMatchFeature(MatchFeature feature) {
    return MatchFeatureModel(
      featureName: feature.featureName,
      pet1Value: feature.pet1Value,
      pet2Value: feature.pet2Value,
      status: feature.status,
    );
  }

  Map<String, dynamic> toMap() => {
        'featureName': featureName,
        'pet1Value': pet1Value,
        'pet2Value': pet2Value,
        'status': status,
      };
}

class LostFoundMatchModel extends LostFoundMatch {
  const LostFoundMatchModel({
    required super.postId,
    required super.imageUrl,
    required super.reporterName,
    required super.confidence,
    required super.reason,
    super.features,
  });

  factory LostFoundMatchModel.fromMap(Map<String, dynamic> map) {
    final rawFeatures = map['features'] as List<dynamic>? ?? [];
    final features = rawFeatures
        .map((f) => MatchFeatureModel.fromMap(Map<String, dynamic>.from(f as Map)))
        .toList();

    return LostFoundMatchModel(
      postId: map['postId'] as String? ?? '',
      imageUrl: map['imageUrl'] as String? ?? '',
      reporterName: map['reporterName'] as String? ?? '',
      confidence: map['confidence'] as int? ?? 0,
      reason: map['reason'] as String? ?? '',
      features: features,
    );
  }

  Map<String, dynamic> toMap() => {
        'postId': postId,
        'imageUrl': imageUrl,
        'reporterName': reporterName,
        'confidence': confidence,
        'reason': reason,
        'features': features
            .map((f) => MatchFeatureModel.fromMatchFeature(f).toMap())
            .toList(),
      };
}

class LostFoundPostModel extends LostFoundPost {
  const LostFoundPostModel({
    required super.id,
    required super.reporterUid,
    required super.reporterName,
    super.reporterPhotoUrl,
    required super.type,
    required super.petName,
    required super.species,
    required super.breed,
    required super.color,
    required super.description,
    required super.area,
    required super.imageUrl,
    super.size,
    super.gender,
    super.status,
    super.matchingStatus,
    super.matchingLeaseExpiresAt,
    super.createdAt,
    super.matches,
    super.latitude,
    super.longitude,
  });

  factory LostFoundPostModel.fromFirestore(DocumentSnapshot doc) {
    final data = doc.data() as Map<String, dynamic>? ?? {};
    final matchesList = (data['matches'] as List<dynamic>? ?? [])
        .map((m) => LostFoundMatchModel.fromMap(m as Map<String, dynamic>))
        .toList();

    MatchingStatus matchingStatus;
    switch (data['matchingStatus'] as String?) {
      case 'searching':
        matchingStatus = MatchingStatus.searching;
        break;
      case 'done':
        matchingStatus = MatchingStatus.done;
        break;
      case 'limited':
        matchingStatus = MatchingStatus.limited;
        break;
      case 'unavailable':
        matchingStatus = MatchingStatus.unavailable;
        break;
      case 'failed':
        matchingStatus = MatchingStatus.failed;
        break;
      default:
        matchingStatus = MatchingStatus.pending;
    }

    return LostFoundPostModel(
      id: doc.id,
      reporterUid: data['reporterUid'] as String? ?? '',
      reporterName: data['reporterName'] as String? ?? '',
      reporterPhotoUrl: data['reporterPhotoUrl'] as String?,
      type: (data['type'] as String?) == 'found'
          ? LostFoundType.found
          : LostFoundType.lost,
      petName: data['petName'] as String? ?? '',
      species: data['species'] as String? ?? '',
      breed: data['breed'] as String? ?? '',
      color: data['color'] as String? ?? '',
      description: data['description'] as String? ?? '',
      area: data['area'] as String? ?? '',
      imageUrl: data['imageUrl'] as String? ?? '',
      size: data['size'] as String?,
      gender: data['gender'] as String?,
      status: (data['status'] as String?) == 'resolved'
          ? LostFoundStatus.resolved
          : LostFoundStatus.active,
      matchingStatus: matchingStatus,
      matchingLeaseExpiresAt:
          (data['matchingLeaseExpiresAt'] as Timestamp?)?.toDate(),
      createdAt: (data['createdAt'] as Timestamp?)?.toDate(),
      matches: matchesList,
      latitude: (data['latitude'] as num?)?.toDouble(),
      longitude: (data['longitude'] as num?)?.toDouble(),
    );
  }

  Map<String, dynamic> toFirestore() => {
        'reporterUid': reporterUid,
        'reporterName': reporterName,
        'reporterPhotoUrl': reporterPhotoUrl,
        'type': type == LostFoundType.found ? 'found' : 'lost',
        'petName': petName,
        'species': species,
        'breed': breed,
        'color': color,
        'description': description,
        'area': area,
        'imageUrl': imageUrl,
        'size': size,
        'gender': gender,
        'status': 'active',
        'matchingStatus': 'pending',
        'matches': [],
        'latitude': latitude,
        'longitude': longitude,
        'createdAt': FieldValue.serverTimestamp(),
      };
}
