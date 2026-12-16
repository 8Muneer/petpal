import 'dart:convert';
import 'dart:typed_data';

import 'package:cloud_functions/cloud_functions.dart';
import 'package:flutter/material.dart';
import 'package:petpal/core/utils/callable_errors.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:petpal/core/theme/app_theme.dart';
import 'package:petpal/features/admin/data/repositories/admin_repository.dart';
import 'package:petpal/features/admin/domain/entities/verification_request.dart';
import 'package:petpal/features/admin/presentation/providers/admin_providers.dart';

class VerificationDetailDialog extends ConsumerWidget {
  final VerificationRequest request;

  const VerificationDetailDialog({super.key, required this.request});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    return Dialog(
      shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(32)),
      child: Container(
        padding: const EdgeInsets.all(24),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            const Text(
              'Provider Verification',
              style: TextStyle(fontSize: 24, fontWeight: FontWeight.bold),
            ),
            const SizedBox(height: 8),
            Builder(builder: (context) {
              final name = request.resolvedUserName ??
                  ref.watch(userDisplayNameProvider(request.userId)).valueOrNull;
              return Text(name != null
                  ? 'Reviewing application for $name'
                  : 'Reviewing application for User ID: ${request.userId}');
            }),
            const SizedBox(height: 24),
            const Text(
              'Identity Verification',
              style: TextStyle(fontWeight: FontWeight.bold),
            ),
            const SizedBox(height: 12),
            if (request.documentsPurged)
              const Text(
                'המסמכים נמחקו בהתאם למדיניות שמירת המידע (ההחלטה נשמרה).',
                style: TextStyle(color: AppColors.textSecondary),
              )
            else
              Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Expanded(
                    child: _DocumentPanel(
                      label: 'ID Document',
                      icon: Icons.badge_outlined,
                      requestId: request.id,
                      kind: 'id',
                    ),
                  ),
                  const SizedBox(width: 12),
                  Expanded(
                    child: _DocumentPanel(
                      label: 'Live Face',
                      icon: Icons.face_retouching_natural,
                      requestId: request.id,
                      kind: 'selfie',
                    ),
                  ),
                ],
              ),
            const SizedBox(height: 24),
            const Text(
              'Admin Notes',
              style: TextStyle(fontWeight: FontWeight.bold),
            ),
            const SizedBox(height: 8),
            TextField(
              decoration: InputDecoration(
                hintText: 'Add internal notes here...',
                border: OutlineInputBorder(borderRadius: BorderRadius.circular(16)),
              ),
              maxLines: 3,
            ),
            const SizedBox(height: 32),
            Row(
              children: [
                Expanded(
                  child: OutlinedButton(
                    onPressed: () => _handleAction(context, ref, 'rejected'),
                    style: OutlinedButton.styleFrom(
                      foregroundColor: Colors.red,
                      side: const BorderSide(color: Colors.red),
                      padding: const EdgeInsets.symmetric(vertical: 16),
                      shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(16)),
                    ),
                    child: const Text('Reject'),
                  ),
                ),
                const SizedBox(width: 16),
                Expanded(
                  child: ElevatedButton(
                    onPressed: () => _handleAction(context, ref, 'approved'),
                    style: ElevatedButton.styleFrom(
                      backgroundColor: AppColors.primary,
                      padding: const EdgeInsets.symmetric(vertical: 16),
                      shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(16)),
                    ),
                    child: const Text('Approve'),
                  ),
                ),
              ],
            ),
          ],
        ),
      ),
    );
  }

  void _handleAction(BuildContext context, WidgetRef ref, String status) async {
    final adminRepo = ref.read(adminRepositoryProvider);
    String? notes;
    if (status == 'rejected') {
      // The provider sees this reason in the rejection notification.
      final ctrl = TextEditingController();
      final ok = await showDialog<bool>(
        context: context,
        builder: (ctx) => AlertDialog(
          title: const Text('סיבת הדחייה'),
          content: TextField(
            controller: ctrl,
            maxLength: 500,
            maxLines: 3,
            decoration: const InputDecoration(hintText: 'למשל: התמונה מטושטשת, הפנים לא תואמות לתעודה'),
          ),
          actions: [
            TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('ביטול')),
            FilledButton(onPressed: () => Navigator.pop(ctx, true), child: const Text('דחייה')),
          ],
        ),
      );
      if (ok != true) return;
      notes = ctrl.text.trim();
    }

    try {
      // Phase D: decided by the reviewVerificationRequest Cloud Function
      // (transactional, audited, notifies the provider in Hebrew).
      await adminRepo.reviewVerification(
        requestId: request.id,
        decision: status == 'approved' ? 'approve' : 'reject',
        notes: notes,
      );
      if (context.mounted) Navigator.of(context).pop();
    } catch (e) {
      if (context.mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text(callableErrorMessage(e, fallback: 'עדכון הבקשה נכשל. נסה/י שוב.'))),
        );
      }
    }
  }
}

/// Verification images (PRIV-2) come only from the getVerificationImage
/// Cloud Function (admin-only, audited). No client may read them from
/// Storage: a signed-in Storage read would mint a bearer download URL.
/// Returns null when the request has no such image. Cached per
/// (request, image) while the dialog is open.
final _verificationImageProvider = FutureProvider.autoDispose
    .family<Uint8List?, ({String requestId, String kind})>((ref, key) async {
  try {
    final result = await FirebaseFunctions.instance
        .httpsCallable('getVerificationImage')
        .call<Map<String, dynamic>>({'requestId': key.requestId, 'kind': key.kind});
    final data = result.data['data'];
    return data is String ? base64Decode(data) : null;
  } on FirebaseFunctionsException catch (e) {
    if (e.code == 'not-found') return null;
    rethrow;
  }
});

/// A single labeled verification photo (ID document or live face). Shows a
/// placeholder when the request has no such image.
class _DocumentPanel extends ConsumerWidget {
  final String label;
  final IconData icon;
  final String requestId;
  final String kind;

  const _DocumentPanel({
    required this.label,
    required this.icon,
    required this.requestId,
    required this.kind,
  });

  static const _placeholder = Center(
    child: Icon(Icons.image_not_supported_outlined, color: Colors.grey),
  );
  static const _broken = Center(child: Icon(Icons.broken_image, color: Colors.grey));
  static const _loading = Center(
    child: SizedBox(width: 24, height: 24, child: CircularProgressIndicator(strokeWidth: 2)),
  );

  void _showFullScreen(BuildContext context, Widget image) {
    showDialog(
      context: context,
      builder: (context) => Dialog(
        backgroundColor: Colors.black,
        insetPadding: const EdgeInsets.all(16),
        child: GestureDetector(
          onTap: () => Navigator.of(context).pop(),
          child: InteractiveViewer(child: image),
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    VoidCallback? onTap;
    final bytes =
        ref.watch(_verificationImageProvider((requestId: requestId, kind: kind)));
    final Widget content = bytes.when(
      data: (b) => b == null
          ? _placeholder
          : Image.memory(b,
              fit: BoxFit.cover, errorBuilder: (_, __, ___) => _broken),
      loading: () => _loading,
      error: (_, __) => _broken,
    );
    final b = bytes.valueOrNull;
    if (b != null) {
      onTap = () => _showFullScreen(context, Image.memory(b, fit: BoxFit.contain));
    }

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Row(
          children: [
            Icon(icon, size: 16, color: AppColors.textSecondary),
            const SizedBox(width: 6),
            Text(
              label,
              style: const TextStyle(
                fontSize: 12,
                fontWeight: FontWeight.w600,
                color: AppColors.textSecondary,
              ),
            ),
          ],
        ),
        const SizedBox(height: 8),
        AspectRatio(
          aspectRatio: 1,
          child: GestureDetector(
            onTap: onTap,
            child: Container(
              clipBehavior: Clip.antiAlias,
              decoration: BoxDecoration(
                color: Colors.grey[200],
                borderRadius: BorderRadius.circular(16),
              ),
              child: content,
            ),
          ),
        ),
      ],
    );
  }
}
