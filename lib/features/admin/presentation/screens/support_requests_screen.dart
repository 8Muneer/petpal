import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:firebase_auth/firebase_auth.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import 'package:petpal/core/theme/app_theme.dart';
import 'package:petpal/core/trust/trust_repository.dart';
import 'package:petpal/features/admin/presentation/providers/admin_providers.dart';

/// Admin: support requests and suspension appeals (STORE-4). Admins change
/// the status and may reply; the user sees the reply in their support screen.
class SupportRequestsScreen extends ConsumerWidget {
  const SupportRequestsScreen({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    return Scaffold(
      appBar: AppBar(title: const Text('פניות תמיכה')),
      body: StreamBuilder<List<QueryDocumentSnapshot<Map<String, dynamic>>>>(
        stream: ref.read(trustRepositoryProvider).watchAllSupportRequests(),
        builder: (context, snap) {
          if (snap.hasError) return const Center(child: Text('לא ניתן לטעון את הפניות'));
          if (!snap.hasData) return const Center(child: CircularProgressIndicator());
          final docs = snap.data!;
          if (docs.isEmpty) return const Center(child: Text('אין פניות'));
          return ListView.separated(
            padding: const EdgeInsets.all(12),
            itemCount: docs.length,
            separatorBuilder: (_, __) => const SizedBox(height: 8),
            itemBuilder: (context, i) => _SupportCard(id: docs[i].id, data: docs[i].data()),
          );
        },
      ),
    );
  }
}

class _SupportCard extends ConsumerWidget {
  const _SupportCard({required this.id, required this.data});
  final String id;
  final Map<String, dynamic> data;

  Future<void> _handle(BuildContext context, WidgetRef ref) async {
    final reply = TextEditingController(text: data['adminReply'] as String? ?? '');
    String status = (data['status'] as String?) ?? 'open';
    final ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, set) => AlertDialog(
          title: const Text('טיפול בפנייה'),
          content: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              DropdownButtonFormField<String>(
                initialValue: status,
                decoration: const InputDecoration(labelText: 'סטטוס'),
                items: const [
                  DropdownMenuItem(value: 'open', child: Text('פתוחה')),
                  DropdownMenuItem(value: 'in_progress', child: Text('בטיפול')),
                  DropdownMenuItem(value: 'closed', child: Text('טופלה')),
                ],
                onChanged: (v) => set(() => status = v ?? status),
              ),
              TextField(
                controller: reply,
                maxLines: 4,
                maxLength: 1000,
                decoration: const InputDecoration(labelText: 'תשובה למשתמש/ת (לא חובה)'),
              ),
            ],
          ),
          actions: [
            TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('ביטול')),
            FilledButton(onPressed: () => Navigator.pop(ctx, true), child: const Text('שמירה')),
          ],
        ),
      ),
    );
    if (ok != true) return;
    final adminUid = FirebaseAuth.instance.currentUser?.uid ?? '';
    try {
      await ref.read(trustRepositoryProvider).updateSupportRequest(id, status: status, reply: reply.text, adminUid: adminUid);
    } on FirebaseException catch (_) {
      if (context.mounted) {
        ScaffoldMessenger.of(context).showSnackBar(const SnackBar(content: Text('השמירה נכשלה')));
      }
    }
  }

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final status = switch (data['status']) { 'closed' => 'טופלה', 'in_progress' => 'בטיפול', _ => 'פתוחה' };
    final uid = (data['uid'] as String?) ?? '';
    final who = ref.watch(userDisplayNameProvider(uid)).valueOrNull ?? uid;
    final created = data['createdAt'] is Timestamp ? (data['createdAt'] as Timestamp).toDate().toLocal() : null;
    return Card(
      child: ListTile(
        onTap: () => _handle(context, ref),
        title: Text(supportCategories[data['category']] ?? 'פנייה'),
        subtitle: Text([
          'מאת: $who',
          if ((data['subject'] as String? ?? '').isNotEmpty) data['subject'],
          data['message'] ?? '',
          if (data['rateLimited'] == true) '(נסגרה אוטומטית — חריגה ממכסת פניות)',
          if (created != null) '${created.day}/${created.month}/${created.year}',
        ].join('\n')),
        isThreeLine: true,
        trailing: Text(status, style: TextStyle(color: data['status'] == 'closed' ? AppColors.textMuted : AppColors.primary)),
      ),
    );
  }
}
