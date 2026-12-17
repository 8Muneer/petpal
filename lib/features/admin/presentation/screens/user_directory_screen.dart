import 'package:cloud_functions/cloud_functions.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:petpal/core/theme/app_theme.dart';
import 'package:petpal/core/trust/account_restriction.dart';
import 'package:petpal/core/utils/callable_errors.dart';
import 'package:petpal/features/admin/data/repositories/admin_repository.dart';
import 'package:petpal/features/admin/presentation/widgets/admin_theme.dart';

class UserDirectoryScreen extends ConsumerStatefulWidget {
  const UserDirectoryScreen({super.key});

  @override
  ConsumerState<UserDirectoryScreen> createState() =>
      _UserDirectoryScreenState();
}

class _UserDirectoryScreenState extends ConsumerState<UserDirectoryScreen> {
  String _query = '';
  String _roleFilter = 'הכל'; // הכל | בעל חיה | ספק | מנהל

  static const _roleChips = ['הכל', 'בעל חיה', 'ספק', 'מנהל'];

  String _roleLabel(Map<String, dynamic> u) {
    final raw = (u['role'] ?? u['userType'])?.toString();
    switch (raw) {
      case 'petOwner':
      case 'owner':
        return 'בעל חיה';
      case 'serviceProvider':
      case 'provider':
        return 'ספק';
      case 'admin':
        return 'מנהל';
      default:
        return 'משתמש';
    }
  }

  @override
  Widget build(BuildContext context) {
    final adminRepo = ref.watch(adminRepositoryProvider);

    return Column(
      children: [
        // ── Toolbar ────────────────────────────────────────────────────────
        Padding(
          padding: const EdgeInsets.fromLTRB(20, 16, 20, 10),
          child: _AdminSearchField(
            hint: 'חיפוש לפי שם או אימייל…',
            onChanged: (v) => setState(() => _query = v.toLowerCase()),
          ),
        ),
        SizedBox(
          height: 36,
          child: ListView.separated(
            scrollDirection: Axis.horizontal,
            padding: const EdgeInsets.symmetric(horizontal: 20),
            itemCount: _roleChips.length,
            separatorBuilder: (_, __) => const SizedBox(width: 8),
            itemBuilder: (_, i) {
              final label = _roleChips[i];
              return _FilterChip(
                label: label,
                selected: _roleFilter == label,
                onTap: () => setState(() => _roleFilter = label),
              );
            },
          ),
        ),
        const SizedBox(height: 8),

        // ── List ───────────────────────────────────────────────────────────
        Expanded(
          child: StreamBuilder<List<Map<String, dynamic>>>(
            stream: adminRepo.watchAllUsers(),
            builder: (context, snapshot) {
              if (snapshot.connectionState == ConnectionState.waiting) {
                return const Center(child: CircularProgressIndicator());
              }

              var users = snapshot.data ?? [];
              if (_query.isNotEmpty) {
                users = users.where((u) {
                  final name = (u['name'] as String?)?.toLowerCase() ?? '';
                  final email = (u['email'] as String?)?.toLowerCase() ?? '';
                  return name.contains(_query) || email.contains(_query);
                }).toList();
              }
              if (_roleFilter != 'הכל') {
                users =
                    users.where((u) => _roleLabel(u) == _roleFilter).toList();
              }

              if (users.isEmpty) {
                return const _EmptyUsers();
              }

              return ListView.separated(
                padding: const EdgeInsets.fromLTRB(20, 4, 20, 32),
                itemCount: users.length + 1,
                separatorBuilder: (_, __) => const SizedBox(height: 8),
                itemBuilder: (context, index) {
                  if (index == 0) {
                    return Padding(
                      padding: const EdgeInsets.only(bottom: 4),
                      child: Text('${users.length} משתמשים',
                          style: AdminText.section),
                    );
                  }
                  final user = users[index - 1];
                  return _UserRow(
                    user: user,
                    roleLabel: _roleLabel(user),
                    onAction: (action) => _handleAction(user, action),
                  );
                },
              );
            },
          ),
        ),
      ],
    );
  }

  Future<void> _confirmPromote(Map<String, dynamic> user) async {
    final name = (user['name'] as String?)?.trim();
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (ctx) => Directionality(
        textDirection: TextDirection.rtl,
        child: AlertDialog(
          shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(20)),
          title: const Text('מינוי כמנהל?'),
          content: Text(
            '${name == null || name.isEmpty ? "המשתמש" : name} יקבל/תקבל גישה מלאה לכלי הניהול — '
            'ניהול משתמשים, אימותים ונקודות עניין. ניתן לבטל בהמשך.\n\n'
            'הרשאות מסוימות (כגון העלאת תמונות POI) ייכנסו לתוקף רק בכניסה הבאה של המשתמש.',
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.pop(ctx, false),
              child: const Text('ביטול'),
            ),
            ElevatedButton(
              onPressed: () => Navigator.pop(ctx, true),
              child: const Text('מנה כמנהל'),
            ),
          ],
        ),
      ),
    );
    if (confirmed != true) return;
    await _changeRole(user, 'admin');
  }

  Future<void> _confirmRevoke(Map<String, dynamic> user) async {
    final name = (user['name'] as String?)?.trim();
    // The original pre-admin role isn't tracked, so the admin choosing to
    // revoke picks what the user becomes instead — defaulting to pet owner,
    // the lower-privilege option, rather than silently guessing.
    String fallbackRole = 'petOwner';
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, setDialogState) => Directionality(
          textDirection: TextDirection.rtl,
          child: AlertDialog(
            shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(20)),
            title: const Text('הסרת הרשאת מנהל?'),
            content: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  '${name == null || name.isEmpty ? "המשתמש" : name} יאבד/תאבד גישה לכלי הניהול. '
                  'לאיזה תפקיד להעביר/ה?',
                ),
                const SizedBox(height: 12),
                _RoleOptionRow(
                  label: 'בעל חיה',
                  selected: fallbackRole == 'petOwner',
                  onTap: () => setDialogState(() => fallbackRole = 'petOwner'),
                ),
                _RoleOptionRow(
                  label: 'ספק שירות',
                  selected: fallbackRole == 'serviceProvider',
                  onTap: () =>
                      setDialogState(() => fallbackRole = 'serviceProvider'),
                ),
              ],
            ),
            actions: [
              TextButton(
                onPressed: () => Navigator.pop(ctx, false),
                child: const Text('ביטול'),
              ),
              ElevatedButton(
                style: ElevatedButton.styleFrom(
                    backgroundColor: AppColors.error, foregroundColor: Colors.white),
                onPressed: () => Navigator.pop(ctx, true),
                child: const Text('הסר הרשאה'),
              ),
            ],
          ),
        ),
      ),
    );
    if (confirmed != true) return;
    await _changeRole(user, fallbackRole);
  }

  Future<void> _changeRole(Map<String, dynamic> user, String newRole) async {
    final adminRepo = ref.read(adminRepositoryProvider);
    final uid = user['uid'] as String;
    try {
      await adminRepo.setUserRole(uid, newRole);
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(content: Text('התפקיד עודכן בהצלחה')),
        );
      }
    } on FirebaseFunctionsException catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text(e.message ?? 'שגיאה בעדכון התפקיד')),
        );
      }
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text('שגיאה: $e')),
        );
      }
    }
  }

  Future<void> _handleAction(Map<String, dynamic> user, String action) async {
    // Role changes carry their own confirm dialog and error handling — they
    // don't fit the generic toggle try-catch below.
    if (action == 'make_admin') return _confirmPromote(user);
    if (action == 'revoke_admin') return _confirmRevoke(user);

    if (action == 'restrict') return _restrictDialog(user);
    if (action == 'lift') return _runRestriction(user, action: 'lift');
    if (action == 'revoke_verification') return _confirmRevokeVerification(user);
  }

  /// SAFE-1: suspend for N days or ban, with a reason (audited server-side).
  Future<void> _restrictDialog(Map<String, dynamic> user) async {
    String kind = 'suspend';
    int days = 7;
    String reason = restrictionReasonCodes.first;
    final note = TextEditingController();
    final name = (user['name'] as String?)?.trim();
    final ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, set) => AlertDialog(
          title: Text('הגבלת ${name == null || name.isEmpty ? 'משתמש/ת' : name}'),
          content: SingleChildScrollView(
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                SegmentedButton<String>(
                  segments: const [
                    ButtonSegment(value: 'suspend', label: Text('השעיה')),
                    ButtonSegment(value: 'ban', label: Text('השבתה')),
                  ],
                  selected: {kind},
                  onSelectionChanged: (v) => set(() => kind = v.first),
                ),
                if (kind == 'suspend') ...[
                  const SizedBox(height: 12),
                  DropdownButtonFormField<int>(
                    initialValue: days,
                    decoration: const InputDecoration(labelText: 'משך'),
                    items: const [
                      DropdownMenuItem(value: 1, child: Text('יום אחד')),
                      DropdownMenuItem(value: 3, child: Text('3 ימים')),
                      DropdownMenuItem(value: 7, child: Text('שבוע')),
                      DropdownMenuItem(value: 30, child: Text('30 ימים')),
                      DropdownMenuItem(value: 90, child: Text('90 ימים')),
                    ],
                    onChanged: (v) => set(() => days = v ?? days),
                  ),
                ],
                const SizedBox(height: 12),
                DropdownButtonFormField<String>(
                  initialValue: reason,
                  isExpanded: true,
                  decoration: const InputDecoration(labelText: 'סיבה (מוצגת למשתמש/ת)'),
                  items: [
                    for (final c in restrictionReasonCodes)
                      DropdownMenuItem(value: c, child: Text(restrictionReasonHe(c))),
                  ],
                  onChanged: (v) => set(() => reason = v ?? reason),
                ),
                TextField(
                  controller: note,
                  maxLength: 500,
                  maxLines: 2,
                  decoration: const InputDecoration(labelText: 'הערה פנימית (נשמרת ביומן)'),
                ),
                const Text(
                  'ההגבלה נכנסת לתוקף מיד: פרסומים, הודעות, הזמנות והצעות נחסמים, '
                  'שירותים פעילים מוסתרים והזמנות פתוחות מבוטלות.',
                  style: TextStyle(fontSize: 12, color: AdminColors.inkMuted),
                ),
              ],
            ),
          ),
          actions: [
            TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('ביטול')),
            FilledButton(
              style: FilledButton.styleFrom(backgroundColor: AppColors.error),
              onPressed: () => Navigator.pop(ctx, true),
              child: Text(kind == 'ban' ? 'השבתה' : 'השעיה'),
            ),
          ],
        ),
      ),
    );
    if (ok != true) return;
    await _runRestriction(user, action: kind, days: kind == 'suspend' ? days : null, reasonCode: reason, note: note.text);
  }

  Future<void> _runRestriction(Map<String, dynamic> user,
      {required String action, int? days, String? reasonCode, String? note}) async {
    try {
      await ref.read(adminRepositoryProvider).setUserRestriction(
          targetUid: user['uid'] as String, action: action, days: days, reasonCode: reasonCode, note: note);
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text(action == 'lift' ? 'ההגבלה הוסרה' : 'ההגבלה הופעלה')),
        );
      }
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text(_restrictionError(e))),
        );
      }
    }
  }

  String _restrictionError(Object e) {
    if (e is FirebaseFunctionsException) {
      final reason = e.details is Map ? (e.details as Map)['reason'] : null;
      if (reason == 'target_admin') return 'לא ניתן להגביל מנהל/ת. יש להסיר קודם את הרשאת הניהול.';
      if (reason == 'self') return 'לא ניתן להגביל את החשבון שלך.';
    }
    return callableErrorMessage(e, fallback: 'הפעולה נכשלה. נסה/י שוב.');
  }

  /// SAFE-2: withdraw a provider's verification (e.g. a forged document).
  Future<void> _confirmRevokeVerification(Map<String, dynamic> user) async {
    final ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('ביטול אימות נותן/ת שירות'),
        content: const Text('השירותים של נותן/ת השירות יוסתרו, הצעות ממתינות יימחקו והזמנות פתוחות יבוטלו. '
            'ניתן יהיה להגיש בקשת אימות חדשה.'),
        actions: [
          TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('ביטול')),
          FilledButton(onPressed: () => Navigator.pop(ctx, true), child: const Text('ביטול האימות')),
        ],
      ),
    );
    if (ok != true) return;
    try {
      await ref.read(adminRepositoryProvider)
          .reviewVerification(targetUid: user['uid'] as String, decision: 'revoke');
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(const SnackBar(content: Text('האימות בוטל')));
      }
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
            SnackBar(content: Text(callableErrorMessage(e, fallback: 'הפעולה נכשלה. נסה/י שוב.'))));
      }
    }
  }
}

// ─── Row ─────────────────────────────────────────────────────────────────────

class _UserRow extends StatelessWidget {
  final Map<String, dynamic> user;
  final String roleLabel;
  final ValueChanged<String> onAction;

  const _UserRow({
    required this.user,
    required this.roleLabel,
    required this.onAction,
  });

  @override
  Widget build(BuildContext context) {
    final name = (user['name'] as String?)?.trim();
    final email = (user['email'] as String?)?.trim();
    final photoUrl = user['photoUrl'] as String?;
    final restriction = AccountRestriction.fromProfile(user);
    final isVerified = user['isVerified'] == true;
    final isAdminRow = roleLabel == 'מנהל';

    return Container(
      padding: const EdgeInsets.all(12),
      decoration: BoxDecoration(
        color: AdminColors.panel,
        borderRadius: BorderRadius.circular(14),
        border: Border.all(color: AdminColors.border),
      ),
      child: Row(
        children: [
          CircleAvatar(
            radius: 22,
            backgroundColor: AdminColors.bg,
            backgroundImage: (photoUrl != null && photoUrl.isNotEmpty)
                ? NetworkImage(photoUrl)
                : null,
            child: (photoUrl == null || photoUrl.isEmpty)
                ? const Icon(Icons.person, color: AdminColors.inkMuted)
                : null,
          ),
          const SizedBox(width: 12),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              mainAxisSize: MainAxisSize.min,
              children: [
                Row(
                  children: [
                    Flexible(
                      child: Text(
                        name == null || name.isEmpty ? 'ללא שם' : name,
                        style: AdminText.rowTitle,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                      ),
                    ),
                    if (isVerified) ...[
                      const SizedBox(width: 4),
                      const Icon(Icons.verified,
                          size: 15, color: AdminColors.accent),
                    ],
                  ],
                ),
                const SizedBox(height: 2),
                Text(
                  email == null || email.isEmpty ? 'ללא אימייל' : email,
                  style: AdminText.rowSub,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
                const SizedBox(height: 8),
                Wrap(
                  spacing: 6,
                  runSpacing: 6,
                  children: [
                    _Chip(label: roleLabel, color: AdminColors.accent),
                    _Chip(
                      label: restriction == null
                          ? 'פעיל'
                          : restriction.banned
                              ? 'מושבת'
                              : 'מושעה עד ${restriction.untilHe}',
                      color: restriction == null ? AppColors.success : AppColors.error,
                    ),
                  ],
                ),
              ],
            ),
          ),
          PopupMenuButton<String>(
            icon: const Icon(Icons.more_vert, color: AdminColors.inkMuted),
            onSelected: onAction,
            itemBuilder: (context) => [
              // Admins can't be restricted (demote first); the server refuses too.
              if (!isAdminRow && restriction == null)
                const PopupMenuItem(value: 'restrict', child: Text('השעיה / השבתה')),
              if (!isAdminRow && restriction != null)
                const PopupMenuItem(value: 'lift', child: Text('הסרת הגבלה')),
              if (isVerified && !isAdminRow)
                const PopupMenuItem(value: 'revoke_verification', child: Text('ביטול אימות נותן/ת שירות')),
              if (!isAdminRow) const PopupMenuDivider(),
              if (roleLabel == 'מנהל')
                const PopupMenuItem(
                    value: 'revoke_admin', child: Text('הסר הרשאת מנהל'))
              else
                const PopupMenuItem(
                    value: 'make_admin', child: Text('מנה כמנהל')),
            ],
          ),
        ],
      ),
    );
  }
}

// ─── Shared admin pieces ───────────────────────────────────────────────────

class _AdminSearchField extends StatelessWidget {
  final String hint;
  final ValueChanged<String> onChanged;
  const _AdminSearchField({required this.hint, required this.onChanged});

  @override
  Widget build(BuildContext context) {
    return TextField(
      onChanged: onChanged,
      style: const TextStyle(fontSize: 14, color: AdminColors.ink),
      decoration: InputDecoration(
        hintText: hint,
        hintStyle: const TextStyle(fontSize: 14, color: AdminColors.inkMuted),
        prefixIcon:
            const Icon(Icons.search, size: 20, color: AdminColors.inkMuted),
        filled: true,
        fillColor: AdminColors.panel,
        isDense: true,
        contentPadding: const EdgeInsets.symmetric(vertical: 12, horizontal: 8),
        border: OutlineInputBorder(
          borderRadius: BorderRadius.circular(12),
          borderSide: const BorderSide(color: AdminColors.border),
        ),
        enabledBorder: OutlineInputBorder(
          borderRadius: BorderRadius.circular(12),
          borderSide: const BorderSide(color: AdminColors.border),
        ),
        focusedBorder: OutlineInputBorder(
          borderRadius: BorderRadius.circular(12),
          borderSide: const BorderSide(color: AdminColors.accent, width: 1.5),
        ),
      ),
    );
  }
}

class _FilterChip extends StatelessWidget {
  final String label;
  final bool selected;
  final VoidCallback onTap;
  const _FilterChip({
    required this.label,
    required this.selected,
    required this.onTap,
  });

  @override
  Widget build(BuildContext context) {
    return Material(
      color: Colors.transparent,
      child: InkWell(
        onTap: onTap,
        borderRadius: BorderRadius.circular(20),
        child: Container(
          alignment: Alignment.center,
          padding: const EdgeInsets.symmetric(horizontal: 16),
          decoration: BoxDecoration(
            color: selected ? AdminColors.accent : AdminColors.panel,
            borderRadius: BorderRadius.circular(20),
            border: Border.all(
              color: selected ? AdminColors.accent : AdminColors.border,
            ),
          ),
          child: Text(
            label,
            style: TextStyle(
              fontSize: 13,
              fontWeight: FontWeight.w700,
              color: selected ? Colors.white : AdminColors.inkMuted,
            ),
          ),
        ),
      ),
    );
  }
}

class _RoleOptionRow extends StatelessWidget {
  final String label;
  final bool selected;
  final VoidCallback onTap;

  const _RoleOptionRow({
    required this.label,
    required this.selected,
    required this.onTap,
  });

  @override
  Widget build(BuildContext context) {
    return InkWell(
      onTap: onTap,
      borderRadius: BorderRadius.circular(8),
      child: Padding(
        padding: const EdgeInsets.symmetric(vertical: 8),
        child: Row(
          children: [
            Icon(
              selected
                  ? Icons.radio_button_checked
                  : Icons.radio_button_unchecked,
              size: 20,
              color: selected ? AdminColors.accent : AdminColors.inkMuted,
            ),
            const SizedBox(width: 10),
            Text(label, style: AdminText.rowTitle),
          ],
        ),
      ),
    );
  }
}

class _Chip extends StatelessWidget {
  final String label;
  final Color color;
  const _Chip({required this.label, required this.color});

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
      decoration: BoxDecoration(
        color: color.withValues(alpha: 0.12),
        borderRadius: BorderRadius.circular(8),
      ),
      child: Text(
        label,
        style: TextStyle(
          fontSize: 11,
          fontWeight: FontWeight.w700,
          color: color,
        ),
      ),
    );
  }
}

class _EmptyUsers extends StatelessWidget {
  const _EmptyUsers();

  @override
  Widget build(BuildContext context) {
    return const Center(
      child: Column(
        mainAxisAlignment: MainAxisAlignment.center,
        children: [
          Icon(Icons.person_search_outlined,
              size: 56, color: AdminColors.inkMuted),
          SizedBox(height: 14),
          Text('לא נמצאו משתמשים', style: AdminText.rowTitle),
          SizedBox(height: 2),
          Text('נסה/י חיפוש או סינון אחר', style: AdminText.rowSub),
        ],
      ),
    );
  }
}
