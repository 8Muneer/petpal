import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:petpal/features/notifications/domain/entities/app_notification.dart';

class AppNotificationModel extends AppNotification {
  const AppNotificationModel({
    required super.id,
    required super.userId,
    required super.title,
    required super.body,
    required super.type,
    required super.isRead,
    required super.createdAt,
    super.data,
  });

  factory AppNotificationModel.fromFirestore(DocumentSnapshot doc) {
    final raw = doc.data() as Map<String, dynamic>? ?? {};

    NotificationType type;
    switch (raw['type'] as String? ?? '') {
      case 'bookingNew':
        type = NotificationType.bookingNew;
        break;
      case 'bookingAccepted':
        type = NotificationType.bookingAccepted;
        break;
      case 'bookingCompletionRequested':
        type = NotificationType.bookingCompletionRequested;
        break;
      case 'bookingCompletionDisputed':
        type = NotificationType.bookingCompletionDisputed;
        break;
      case 'bookingCompleted':
        type = NotificationType.bookingCompleted;
        break;
      case 'bookingDeclined':
        type = NotificationType.bookingDeclined;
        break;
      case 'bookingCancelled':
      // Phase D: the other party became unavailable during a booking that
      // was kept (under way / awaiting confirmation) — same icon and route.
      case 'bookingPartyUnavailable':
        type = NotificationType.bookingCancelled;
        break;
      case 'newMessage':
        type = NotificationType.newMessage;
        break;
      case 'newReview':
        type = NotificationType.newReview;
        break;
      default:
        // Unrecognized/missing type — render neutrally rather than as a booking.
        type = NotificationType.unknown;
    }

    return AppNotificationModel(
      id: doc.id,
      userId: raw['userId'] as String? ?? '',
      title: raw['title'] as String? ?? '',
      body: raw['body'] as String? ?? '',
      type: type,
      isRead: raw['isRead'] as bool? ?? false,
      createdAt: (raw['createdAt'] as Timestamp?)?.toDate() ?? DateTime.now(),
      data: Map<String, dynamic>.from(raw['data'] as Map? ?? {}),
    );
  }

  Map<String, dynamic> toFirestore() {
    return {
      'userId': userId,
      'title': title,
      'body': body,
      'type': type.name,
      'isRead': isRead,
      'createdAt': Timestamp.fromDate(createdAt),
      'data': data,
    };
  }
}
