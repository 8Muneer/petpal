import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:firebase_auth/firebase_auth.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import 'package:petpal/core/theme/app_theme.dart';
import 'package:petpal/core/trust/trust_repository.dart';

/// STORE-4: "contact support" — reachable from the profile, from the
/// restricted-account screen (appeals) and from the report dialog. Requests
/// go to support_requests (the user sees their own and the admin's reply).
class ContactSupportScreen extends ConsumerStatefulWidget {
  const ContactSupportScreen({super.key, this.initialCategory});

  final String? initialCategory;

  @override
  ConsumerState<ContactSupportScreen> createState() => _ContactSupportScreenState();
}

class _ContactSupportScreenState extends ConsumerState<ContactSupportScreen> {
  final _subject = TextEditingController();
  final _message = TextEditingController();
  late String _category = supportCategories.containsKey(widget.initialCategory) ? widget.initialCategory! : 'other';
  bool _sending = false;

  @override
  void dispose() {
    _subject.dispose();
    _message.dispose();
    super.dispose();
  }

  Future<void> _send() async {
    final uid = FirebaseAuth.instance.currentUser?.uid;
    final text = _message.text.trim();
    if (uid == null) return;
    if (text.isEmpty) {
      _snack('יש לכתוב את תוכן הפנייה', error: true);
      return;
    }
    setState(() => _sending = true);
    try {
      await ref.read(trustRepositoryProvider).submitSupportRequest(
            uid: uid, category: _category, subject: _subject.text, message: text);
      _subject.clear();
      _message.clear();
      _snack('הפנייה נשלחה. נחזור אליך בהקדם.');
    } on FirebaseException catch (_) {
      _snack('שליחת הפנייה נכשלה. בדוק/י את החיבור ונסה/י שוב.', error: true);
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
    return Scaffold(
      appBar: AppBar(title: const Text('פנייה לתמיכה')),
      body: ListView(
        padding: const EdgeInsets.all(20),
        children: [
          const Text(
            'אפשר לפנות אלינו בכל נושא — בעיה בחשבון, ערעור על השעיה, הטרדה או בטיחות. '
            'במקרה חירום שבו נשקפת סכנה מיידית יש לפנות למשטרה (100).',
            style: TextStyle(height: 1.5, color: AppColors.textSecondary),
          ),
          const SizedBox(height: 16),
          DropdownButtonFormField<String>(
            initialValue: _category,
            decoration: const InputDecoration(labelText: 'נושא הפנייה'),
            items: [
              for (final e in supportCategories.entries) DropdownMenuItem(value: e.key, child: Text(e.value)),
            ],
            onChanged: (v) => setState(() => _category = v ?? 'other'),
          ),
          const SizedBox(height: 12),
          TextField(
            controller: _subject,
            maxLength: 120,
            decoration: const InputDecoration(labelText: 'כותרת (לא חובה)'),
          ),
          TextField(
            key: const Key('support_message'),
            controller: _message,
            maxLength: 2000,
            minLines: 4,
            maxLines: 8,
            decoration: const InputDecoration(labelText: 'תוכן הפנייה'),
          ),
          const SizedBox(height: 12),
          FilledButton.icon(
            onPressed: _sending ? null : _send,
            icon: _sending
                ? const SizedBox(width: 18, height: 18, child: CircularProgressIndicator(strokeWidth: 2))
                : const Icon(Icons.send_rounded),
            label: const Text('שליחה'),
          ),
          if (uid != null) ...[
            const SizedBox(height: 28),
            const Text('הפניות שלי', style: TextStyle(fontWeight: FontWeight.w800, fontSize: 16)),
            const SizedBox(height: 8),
            StreamBuilder<List<QueryDocumentSnapshot<Map<String, dynamic>>>>(
              stream: ref.read(trustRepositoryProvider).watchMySupportRequests(uid),
              builder: (context, snap) {
                final docs = [...?snap.data];
                if (docs.isEmpty) {
                  return const Text('אין פניות קודמות.', style: TextStyle(color: AppColors.textMuted));
                }
                docs.sort((a, b) {
                  final ta = a.data()['createdAt'], tb = b.data()['createdAt'];
                  if (ta is Timestamp && tb is Timestamp) return tb.compareTo(ta);
                  return 0;
                });
                return Column(children: [for (final d in docs) _RequestTile(data: d.data())]);
              },
            ),
          ],
        ],
      ),
    );
  }
}

class _RequestTile extends StatelessWidget {
  const _RequestTile({required this.data});
  final Map<String, dynamic> data;

  @override
  Widget build(BuildContext context) {
    final status = switch (data['status']) {
      'closed' => 'טופלה',
      'in_progress' => 'בטיפול',
      _ => 'פתוחה',
    };
    final reply = data['adminReply'] as String?;
    return Card(
      margin: const EdgeInsets.only(bottom: 8),
      child: ListTile(
        title: Text(supportCategories[data['category']] ?? 'פנייה'),
        subtitle: Text([data['message'] ?? '', if (reply != null) 'תשובת הצוות: $reply'].join('\n')),
        trailing: Text(status),
        isThreeLine: reply != null,
      ),
    );
  }
}
