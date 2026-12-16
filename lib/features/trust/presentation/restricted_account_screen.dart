import 'package:firebase_auth/firebase_auth.dart';
import 'package:flutter/material.dart';
import 'package:go_router/go_router.dart';

import 'package:petpal/core/legal/legal_documents.dart';
import 'package:petpal/core/theme/app_theme.dart';
import 'package:petpal/core/trust/account_restriction.dart';

/// SAFE-1: what a suspended or banned user sees instead of the app.
///
/// The restriction itself is enforced on the server (firestore.rules,
/// storage.rules, Cloud Functions) — this screen only explains it and keeps
/// the things a restricted user is still entitled to within reach: contacting
/// support (appeal), the privacy policy, deleting the account, signing out.
class RestrictedAccountScreen extends StatelessWidget {
  const RestrictedAccountScreen({super.key, required this.restriction});

  final AccountRestriction restriction;

  @override
  Widget build(BuildContext context) {
    final r = restriction;
    return Scaffold(
      backgroundColor: AppColors.surface,
      body: SafeArea(
        child: ListView(
          padding: const EdgeInsets.fromLTRB(24, 40, 24, 24),
          children: [
            Icon(r.banned ? Icons.block_rounded : Icons.timer_off_rounded, size: 64, color: AppColors.error),
            const SizedBox(height: 16),
            Text(r.titleHe,
                textAlign: TextAlign.center,
                style: const TextStyle(fontSize: 24, fontWeight: FontWeight.w800, color: AppColors.onSurface)),
            const SizedBox(height: 12),
            Text(r.explanationHe,
                textAlign: TextAlign.center,
                style: const TextStyle(fontSize: 15, height: 1.5, color: AppColors.textSecondary)),
            const SizedBox(height: 20),
            Container(
              padding: const EdgeInsets.all(16),
              decoration: BoxDecoration(
                color: AppColors.pureWhite,
                borderRadius: BorderRadius.circular(16),
                border: Border.all(color: AppColors.border),
              ),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  const Text('סיבה', style: TextStyle(fontWeight: FontWeight.w700, color: AppColors.textMuted)),
                  const SizedBox(height: 4),
                  Text(r.reasonHe, style: const TextStyle(fontSize: 16, color: AppColors.onSurface)),
                  if (r.untilHe != null) ...[
                    const SizedBox(height: 12),
                    const Text('בתוקף עד', style: TextStyle(fontWeight: FontWeight.w700, color: AppColors.textMuted)),
                    const SizedBox(height: 4),
                    Text(r.untilHe!, style: const TextStyle(fontSize: 16, color: AppColors.onSurface)),
                  ],
                ],
              ),
            ),
            const SizedBox(height: 12),
            const Text(
              'אפשר עדיין לקרוא את מדיניות הפרטיות, לפנות לתמיכה (כולל ערעור) ולמחוק את החשבון.',
              textAlign: TextAlign.center,
              style: TextStyle(color: AppColors.textMuted, height: 1.4),
            ),
            const SizedBox(height: 24),
            FilledButton.icon(
              key: const Key('restricted_contact_support'),
              onPressed: () => context.push('/support'),
              icon: const Icon(Icons.support_agent_rounded),
              label: const Text('פנייה לתמיכה / ערעור'),
            ),
            const SizedBox(height: 10),
            OutlinedButton.icon(
              onPressed: () => context.push(LegalDocuments.privacyRoute),
              icon: const Icon(Icons.privacy_tip_outlined),
              label: const Text('מדיניות פרטיות'),
            ),
            const SizedBox(height: 10),
            OutlinedButton.icon(
              onPressed: () => context.push('/profile/security'),
              icon: const Icon(Icons.delete_forever_outlined),
              label: const Text('מחיקת החשבון'),
            ),
            const SizedBox(height: 10),
            TextButton.icon(
              onPressed: () => FirebaseAuth.instance.signOut(),
              icon: const Icon(Icons.logout_rounded),
              label: const Text('התנתקות'),
            ),
          ],
        ),
      ),
    );
  }
}
