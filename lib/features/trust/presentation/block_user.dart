import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:firebase_auth/firebase_auth.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import 'package:petpal/core/theme/app_theme.dart';
import 'package:petpal/core/trust/trust_repository.dart';

/// STORE-4: confirm + block [otherUid]. Returns true when blocked.
/// The blocked person isn't notified. Blocking stops messages, bookings,
/// offers and comments between the two in both directions (server-enforced)
/// and hides their content from the blocker.
Future<bool> confirmAndBlockUser(BuildContext context, WidgetRef ref,
    {required String otherUid, String? otherName}) async {
  final me = FirebaseAuth.instance.currentUser?.uid;
  if (me == null || otherUid.isEmpty || otherUid == me) return false;
  final name = (otherName == null || otherName.trim().isEmpty) ? 'משתמש/ת זה/ו' : otherName.trim();
  final ok = await showDialog<bool>(
    context: context,
    builder: (ctx) => AlertDialog(
      title: Text('לחסום את $name?'),
      content: const Text(
        'לאחר החסימה לא תוכלו לשלוח הודעות זה לזה, להזמין או להציע שירותים או להגיב זה לפוסטים של זה, '
        'והתוכן שלו/ה יוסתר ממך. המשתמש/ת לא יקבל/תקבל הודעה על החסימה. אפשר לבטל בכל עת מהפרופיל.',
        style: TextStyle(height: 1.5),
      ),
      actions: [
        TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('ביטול')),
        FilledButton(
          style: FilledButton.styleFrom(backgroundColor: AppColors.error),
          onPressed: () => Navigator.pop(ctx, true),
          child: const Text('חסימה'),
        ),
      ],
    ),
  );
  if (ok != true) return false;
  try {
    await ref.read(trustRepositoryProvider).block(me, otherUid);
    if (context.mounted) {
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('$name נחסם/ה')));
    }
    return true;
  } on FirebaseException catch (_) {
    if (context.mounted) {
      ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(content: Text('החסימה נכשלה. נסה/י שוב.'), backgroundColor: AppColors.error));
    }
    return false;
  }
}

/// Profile → "משתמשים חסומים": lists blocks and lets the user undo them.
class BlockedUsersScreen extends ConsumerWidget {
  const BlockedUsersScreen({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final me = FirebaseAuth.instance.currentUser?.uid;
    final blocked = ref.watch(blockedUidsProvider).asData?.value ?? const <String>{};
    return Scaffold(
      appBar: AppBar(title: const Text('משתמשים חסומים')),
      body: blocked.isEmpty
          ? const Center(
              child: Padding(
                padding: EdgeInsets.all(24),
                child: Text('לא חסמת אף אחד.', style: TextStyle(color: AppColors.textMuted)),
              ),
            )
          : ListView(
              children: [
                for (final uid in blocked)
                  FutureBuilder<DocumentSnapshot<Map<String, dynamic>>>(
                    future: FirebaseFirestore.instance.collection('users').doc(uid).get(),
                    builder: (context, snap) {
                      final name = (snap.data?.data()?['name'] as String?) ?? 'משתמש/ת';
                      return ListTile(
                        leading: const Icon(Icons.person_off_outlined),
                        title: Text(name),
                        trailing: TextButton(
                          onPressed: me == null
                              ? null
                              : () async {
                                  try {
                                    await ref.read(trustRepositoryProvider).unblock(me, uid);
                                  } on FirebaseException catch (_) {
                                    if (context.mounted) {
                                      ScaffoldMessenger.of(context).showSnackBar(
                                          const SnackBar(content: Text('ביטול החסימה נכשל. נסה/י שוב.')));
                                    }
                                  }
                                },
                          child: const Text('ביטול חסימה'),
                        ),
                      );
                    },
                  ),
              ],
            ),
    );
  }
}
