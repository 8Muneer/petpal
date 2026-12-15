import 'package:flutter/material.dart';
import 'package:go_router/go_router.dart';
import 'package:petpal/core/legal/legal_documents.dart';

import 'package:petpal/core/theme/app_theme.dart';
import 'package:petpal/core/widgets/app_card.dart';
import 'package:petpal/core/widgets/app_scaffold.dart';

/// Explains what other users can and can't see (SEC-1).
///
/// Phone, email and location are stored in the private account document and
/// are never shown to other users, so there is nothing to switch on or off —
/// the old "show phone / email / location" switches had no effect and were
/// replaced by this explanation. (The stored showPhone/showEmail/showLocation
/// values are left untouched for compatibility.)
class PrivacyScreen extends StatelessWidget {
  const PrivacyScreen({super.key});

  @override
  Widget build(BuildContext context) {
    final divider = Divider(
      height: 1,
      thickness: 1,
      color: AppColors.border.withValues(alpha: 0.7),
    );
    return Directionality(
      textDirection: TextDirection.rtl,
      child: AppScaffold(
        body: SafeArea(
          child: SingleChildScrollView(
            padding: const EdgeInsets.fromLTRB(18, 16, 18, 24),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                // Header
                Row(
                  children: [
                    IconButton(
                      onPressed: () => context.pop(),
                      icon: const Icon(Icons.arrow_forward_rounded),
                    ),
                    const SizedBox(width: 8),
                    const Text(
                      'פרטיות',
                      style: TextStyle(
                        fontSize: 22,
                        fontWeight: FontWeight.w900,
                        color: AppColors.textPrimary,
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: 14),

                // Info card
                AppCard(
                  padding: const EdgeInsets.all(14),
                  child: Row(
                    children: [
                      Container(
                        width: 40,
                        height: 40,
                        decoration: BoxDecoration(
                          borderRadius: BorderRadius.circular(14),
                          color: AppColors.primary.withValues(alpha: 0.12),
                        ),
                        child: const Icon(Icons.privacy_tip_rounded,
                            color: AppColors.primary),
                      ),
                      const SizedBox(width: 12),
                      Expanded(
                        child: Text(
                          'פרטי הקשר שלך פרטיים. הם גלויים רק לך ולצוות הניהול של PetPal, ואינם מוצגים למשתמשים אחרים.',
                          style: TextStyle(
                            fontWeight: FontWeight.w700,
                            color:
                                AppColors.textSecondary.withValues(alpha: 0.85),
                          ),
                        ),
                      ),
                    ],
                  ),
                ),
                const SizedBox(height: 14),

                // Private details
                AppCard(
                  padding: const EdgeInsets.symmetric(vertical: 4),
                  child: Column(
                    children: [
                      const _PrivacyInfoRow(
                        icon: Icons.phone_rounded,
                        title: 'טלפון',
                        subtitle: 'לא מוצג למשתמשים אחרים',
                      ),
                      divider,
                      const _PrivacyInfoRow(
                        icon: Icons.email_rounded,
                        title: 'אימייל',
                        subtitle: 'לא מוצג למשתמשים אחרים',
                      ),
                      divider,
                      const _PrivacyInfoRow(
                        icon: Icons.location_on_rounded,
                        title: 'מיקום מגורים',
                        subtitle: 'לא מוצג למשתמשים אחרים',
                      ),
                    ],
                  ),
                ),
                const SizedBox(height: 14),

                // What is shared
                AppCard(
                  padding: const EdgeInsets.all(14),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      const Text(
                        'מה משתמשים אחרים רואים',
                        style: TextStyle(
                          fontWeight: FontWeight.w900,
                          color: AppColors.textPrimary,
                        ),
                      ),
                      const SizedBox(height: 6),
                      Text(
                        'השם, תמונת הפרופיל, התיאור, סוג החשבון, סטטוס האימות והדירוג שלך, '
                        'וכן תוכן שפרסמת. פרטים שתבחר/י לכתוב בהזמנה או בצ׳אט '
                        '(כמו טלפון או כתובת) יגיעו לצד השני.',
                        style: TextStyle(
                          fontSize: 13,
                          height: 1.45,
                          fontWeight: FontWeight.w600,
                          color:
                              AppColors.textSecondary.withValues(alpha: 0.85),
                        ),
                      ),
                    ],
                  ),
                ),
                const SizedBox(height: 14),

                // STORE-1: legal documents
                AppCard(
                  padding: const EdgeInsets.symmetric(vertical: 4),
                  child: Column(
                    children: [
                      ListTile(
                        leading: const Icon(Icons.policy_rounded,
                            color: AppColors.primary),
                        title: const Text('מדיניות פרטיות',
                            style: TextStyle(fontWeight: FontWeight.w800)),
                        trailing: const Icon(Icons.chevron_left_rounded),
                        onTap: () => context.push(LegalDocuments.privacyRoute),
                      ),
                      divider,
                      ListTile(
                        leading: const Icon(Icons.description_rounded,
                            color: AppColors.primary),
                        title: const Text('תנאי שימוש',
                            style: TextStyle(fontWeight: FontWeight.w800)),
                        trailing: const Icon(Icons.chevron_left_rounded),
                        onTap: () => context.push(LegalDocuments.termsRoute),
                      ),
                    ],
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

class _PrivacyInfoRow extends StatelessWidget {
  final IconData icon;
  final String title;
  final String subtitle;

  const _PrivacyInfoRow({
    required this.icon,
    required this.title,
    required this.subtitle,
  });

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
      child: Row(
        children: [
          Container(
            width: 44,
            height: 44,
            decoration: BoxDecoration(
              borderRadius: BorderRadius.circular(18),
              color: AppColors.borderFaint,
            ),
            child: Icon(icon, color: AppColors.primary),
          ),
          const SizedBox(width: 12),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  title,
                  style: const TextStyle(
                    fontWeight: FontWeight.w900,
                    color: AppColors.textPrimary,
                  ),
                ),
                const SizedBox(height: 3),
                Text(
                  subtitle,
                  style: TextStyle(
                    fontSize: 12,
                    fontWeight: FontWeight.w700,
                    color: AppColors.textSecondary.withValues(alpha: 0.82),
                  ),
                ),
              ],
            ),
          ),
          Container(
            padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
            decoration: BoxDecoration(
              borderRadius: BorderRadius.circular(12),
              color: AppColors.primary.withValues(alpha: 0.10),
            ),
            child: const Row(
              mainAxisSize: MainAxisSize.min,
              children: [
                Icon(Icons.lock_rounded, size: 14, color: AppColors.primary),
                SizedBox(width: 4),
                Text(
                  'פרטי',
                  style: TextStyle(
                    fontSize: 12,
                    fontWeight: FontWeight.w800,
                    color: AppColors.primary,
                  ),
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }
}
