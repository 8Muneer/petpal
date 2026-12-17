import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:firebase_auth/firebase_auth.dart';
import 'package:flutter/material.dart';
import 'package:image_picker/image_picker.dart';

import 'package:petpal/core/theme/app_theme.dart';
import 'package:petpal/core/utils/callable_errors.dart';
import 'package:petpal/features/auth/data/datasources/id_photo_service.dart';

/// SAFE-2: a service provider's identity-verification status, and
/// (re)submission of the ID photo + live selfie after a rejection or a
/// revoked verification. Only a verified, active provider can publish
/// services, send offers or accept bookings (enforced on the server).
class ProviderVerificationScreen extends StatefulWidget {
  const ProviderVerificationScreen({super.key});

  @override
  State<ProviderVerificationScreen> createState() => _ProviderVerificationScreenState();
}

class _ProviderVerificationScreenState extends State<ProviderVerificationScreen> {
  final _service = IdPhotoService();
  XFile? _id;
  XFile? _selfie;
  bool _sending = false;

  Future<void> _pickId(ImageSource source) async {
    final f = await _service.pickImage(source);
    if (f != null) setState(() => _id = f);
  }

  Future<void> _captureSelfie() async {
    final f = await _service.captureLiveSelfie();
    if (f != null) setState(() => _selfie = f);
  }

  Future<void> _submit() async {
    if (_id == null || _selfie == null) {
      _snack('יש לצרף צילום תעודה מזהה ותמונת פנים חיה', error: true);
      return;
    }
    setState(() => _sending = true);
    try {
      await _service.submitVerification(_id!, _selfie!);
      setState(() {
        _id = null;
        _selfie = null;
      });
      _snack('הבקשה נשלחה לבדיקה. נעדכן אותך בהתראה.');
    } catch (e) {
      _snack(callableErrorMessage(e, fallback: 'שליחת הבקשה נכשלה. נסה/י שוב.'), error: true);
    } finally {
      if (mounted) setState(() => _sending = false);
    }
  }

  void _snack(String text, {bool error = false}) {
    if (!mounted) return;
    ScaffoldMessenger.of(context).showSnackBar(SnackBar(
      content: Text(text),
      backgroundColor: error ? AppColors.error : AppColors.primary,
      behavior: SnackBarBehavior.floating,
    ));
  }

  @override
  Widget build(BuildContext context) {
    final uid = FirebaseAuth.instance.currentUser?.uid;
    if (uid == null) return const Scaffold(body: SizedBox.shrink());
    final db = FirebaseFirestore.instance;
    return Scaffold(
      appBar: AppBar(title: const Text('אימות זהות')),
      body: StreamBuilder<DocumentSnapshot<Map<String, dynamic>>>(
        stream: db.collection('users').doc(uid).snapshots(),
        builder: (context, userSnap) {
          final verified = userSnap.data?.data()?['isVerified'] == true;
          return StreamBuilder<QuerySnapshot<Map<String, dynamic>>>(
            stream: db.collection('verification_requests').where('userId', isEqualTo: uid).snapshots(),
            builder: (context, reqSnap) {
              final reqs = [...?reqSnap.data?.docs]..sort((a, b) {
                  final ta = a.data()['requestedAt'], tb = b.data()['requestedAt'];
                  return (ta is Timestamp && tb is Timestamp) ? tb.compareTo(ta) : 0;
                });
              final latest = reqs.isEmpty ? null : reqs.first.data();
              final pending = reqs.any((r) => r.data()['status'] == 'pending');
              return ListView(
                padding: const EdgeInsets.all(20),
                children: [
                  _StatusCard(verified: verified, pending: pending, latest: latest),
                  if (!verified && !pending) ...[
                    const SizedBox(height: 20),
                    const Text('הגשת בקשת אימות',
                        style: TextStyle(fontWeight: FontWeight.w800, fontSize: 16)),
                    const SizedBox(height: 6),
                    const Text(
                      'צרף/י צילום ברור של תעודה מזהה, וצלם/י תמונת פנים חיה במצלמה הקדמית. '
                      'המסמכים נשמרים מאובטחים ונצפים רק על ידי צוות האימות.',
                      style: TextStyle(color: AppColors.textSecondary, height: 1.4),
                    ),
                    const SizedBox(height: 12),
                    Wrap(spacing: 8, runSpacing: 8, children: [
                      OutlinedButton.icon(
                        onPressed: _sending ? null : () => _pickId(ImageSource.camera),
                        icon: const Icon(Icons.badge_outlined),
                        label: Text(_id == null ? 'צילום תעודה' : 'תעודה צורפה ✓'),
                      ),
                      OutlinedButton.icon(
                        onPressed: _sending ? null : () => _pickId(ImageSource.gallery),
                        icon: const Icon(Icons.photo_library_outlined),
                        label: const Text('תעודה מהגלריה'),
                      ),
                      OutlinedButton.icon(
                        onPressed: _sending ? null : _captureSelfie,
                        icon: const Icon(Icons.face_retouching_natural),
                        label: Text(_selfie == null ? 'תמונת פנים חיה' : 'תמונת פנים צורפה ✓'),
                      ),
                    ]),
                    const SizedBox(height: 16),
                    FilledButton.icon(
                      onPressed: _sending ? null : _submit,
                      icon: _sending
                          ? const SizedBox(width: 18, height: 18, child: CircularProgressIndicator(strokeWidth: 2))
                          : const Icon(Icons.send_rounded),
                      label: const Text('שליחה לבדיקה'),
                    ),
                  ],
                ],
              );
            },
          );
        },
      ),
    );
  }
}

class _StatusCard extends StatelessWidget {
  const _StatusCard({required this.verified, required this.pending, required this.latest});
  final bool verified;
  final bool pending;
  final Map<String, dynamic>? latest;

  @override
  Widget build(BuildContext context) {
    final (IconData icon, Color color, String title, String body) = verified
        ? (Icons.verified_rounded, AppColors.success, 'החשבון מאומת', 'אפשר לפרסם שירותים, לשלוח הצעות ולקבל הזמנות.')
        : pending
            ? (Icons.hourglass_top_rounded, AppColors.warning, 'הבקשה בבדיקה',
                'צוות האימות בודק את המסמכים. עד לאישור לא ניתן לפרסם שירותים או לקבל הזמנות.')
            : latest?['status'] == 'rejected'
                ? (Icons.cancel_outlined, AppColors.error, 'הבקשה נדחתה',
                    [if ((latest?['notes'] as String? ?? '').isNotEmpty) 'סיבה: ${latest!['notes']}', 'אפשר להגיש בקשה חדשה.'].join('\n'))
                : (Icons.shield_outlined, AppColors.textMuted, 'החשבון אינו מאומת',
                    'כדי להציע שירותים יש להשלים אימות זהות.');
    return Container(
      padding: const EdgeInsets.all(16),
      decoration: BoxDecoration(
        color: AppColors.pureWhite,
        borderRadius: BorderRadius.circular(16),
        border: Border.all(color: AppColors.border),
      ),
      child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Icon(icon, color: color, size: 32),
        const SizedBox(width: 12),
        Expanded(
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Text(title, style: TextStyle(fontWeight: FontWeight.w800, fontSize: 16, color: color)),
            const SizedBox(height: 4),
            Text(body, style: const TextStyle(height: 1.4, color: AppColors.textSecondary)),
          ]),
        ),
      ]),
    );
  }
}
