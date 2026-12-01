import 'dart:typed_data';

import 'package:firebase_auth/firebase_auth.dart';
import 'package:firebase_storage/firebase_storage.dart';
import 'package:flutter/material.dart';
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
                      path: request.idPhotoStoragePath,
                      legacyUrl: request.resolvedIdPhotoUrl,
                    ),
                  ),
                  const SizedBox(width: 12),
                  Expanded(
                    child: _DocumentPanel(
                      label: 'Live Face',
                      icon: Icons.face_retouching_natural,
                      path: request.selfieStoragePath,
                      legacyUrl: request.resolvedSelfieUrl,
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
    final adminId = FirebaseAuth.instance.currentUser?.uid ?? '';

    try {
      await adminRepo.updateVerificationStatus(
        requestId: request.id,
        userId: request.userId,
        status: status,
        adminId: adminId,
      );
      if (context.mounted) Navigator.of(context).pop();
    } catch (e) {
      if (context.mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text('Error updating status: $e')),
        );
      }
    }
  }
}

/// Verification images are read with an authenticated Storage request
/// (PRIV-2) — storage.rules allow only the owner and admins — never through a
/// permanent download URL. Cached per path while the dialog is open.
final _verificationImageProvider =
    FutureProvider.autoDispose.family<Uint8List?, String>((ref, path) {
  return FirebaseStorage.instance.ref(path).getData(10 * 1024 * 1024);
});

/// A single labeled verification photo (ID document or live face). Prefers the
/// Storage [path]; [legacyUrl] covers requests created before PRIV-2 until
/// the migration converts them. Shows a placeholder when neither exists.
class _DocumentPanel extends ConsumerWidget {
  final String label;
  final IconData icon;
  final String? path;
  final String? legacyUrl;

  const _DocumentPanel({
    required this.label,
    required this.icon,
    required this.path,
    required this.legacyUrl,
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
    Widget content = _placeholder;
    VoidCallback? onTap;
    if (path != null) {
      final bytes = ref.watch(_verificationImageProvider(path!));
      content = bytes.when(
        data: (b) => b == null ? _broken : Image.memory(b, fit: BoxFit.cover),
        loading: () => _loading,
        error: (_, __) => _broken,
      );
      final b = bytes.valueOrNull;
      if (b != null) onTap = () => _showFullScreen(context, Image.memory(b, fit: BoxFit.contain));
    } else if (legacyUrl != null) {
      content = Image.network(
        legacyUrl!,
        fit: BoxFit.cover,
        errorBuilder: (context, error, stackTrace) => _broken,
        loadingBuilder: (context, child, progress) => progress == null ? child : _loading,
      );
      onTap = () => _showFullScreen(context, Image.network(legacyUrl!, fit: BoxFit.contain));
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
