import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:firebase_auth/firebase_auth.dart';
import 'package:go_router/go_router.dart';

import 'package:cloud_functions/cloud_functions.dart';
import 'package:petpal/core/legal/legal_documents.dart';
import 'package:petpal/core/theme/app_theme.dart';
import 'package:petpal/core/widgets/app_button.dart';
import 'package:petpal/core/widgets/app_card.dart';
import 'package:petpal/core/widgets/app_scaffold.dart';
import 'package:petpal/core/utils/callable_errors.dart';

class SecurityScreen extends ConsumerStatefulWidget {
  const SecurityScreen({super.key});

  @override
  ConsumerState<SecurityScreen> createState() => _SecurityScreenState();
}

class _SecurityScreenState extends ConsumerState<SecurityScreen> {
  final _currentPassController = TextEditingController();
  final _newPassController = TextEditingController();
  final _confirmPassController = TextEditingController();
  bool _isLoading = false;
  bool _isDeleting = false;
  bool _showCurrentPass = false;
  bool _showNewPass = false;
  bool _showConfirmPass = false;

  void _showSnack(String msg, {bool isError = false}) {
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(
        behavior: SnackBarBehavior.floating,
        margin: const EdgeInsets.all(14),
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(16)),
        content: Text(msg),
        backgroundColor:
            isError ? AppColors.error : AppColors.primary,
      ),
    );
  }

  Future<void> _changePassword() async {
    final current = _currentPassController.text;
    final newPass = _newPassController.text;
    final confirm = _confirmPassController.text;

    if (current.isEmpty || newPass.isEmpty || confirm.isEmpty) {
      _showSnack('אנא מלא/י את כל השדות', isError: true);
      return;
    }

    if (newPass.length < 6) {
      _showSnack('הסיסמה החדשה חייבת להכיל לפחות 6 תווים', isError: true);
      return;
    }

    if (newPass != confirm) {
      _showSnack('הסיסמאות אינן תואמות', isError: true);
      return;
    }

    setState(() => _isLoading = true);

    try {
      final user = FirebaseAuth.instance.currentUser;
      if (user == null || user.email == null) {
        _showSnack('משתמש לא מחובר', isError: true);
        setState(() => _isLoading = false);
        return;
      }

      // Re-authenticate with current password
      final credential = EmailAuthProvider.credential(
        email: user.email!,
        password: current,
      );
      await user.reauthenticateWithCredential(credential);

      // Update password
      await user.updatePassword(newPass);

      if (!mounted) return;
      setState(() => _isLoading = false);
      _currentPassController.clear();
      _newPassController.clear();
      _confirmPassController.clear();
      _showSnack('הסיסמה שונתה בהצלחה ✅');
    } on FirebaseAuthException catch (e) {
      if (!mounted) return;
      setState(() => _isLoading = false);
      _showSnack(_authErrorHe(e.code), isError: true);
    } catch (_) {
      if (!mounted) return;
      setState(() => _isLoading = false);
      _showSnack('שגיאה בשינוי הסיסמה', isError: true);
    }
  }

  String _authErrorHe(String code) {
    switch (code) {
      case 'wrong-password':
      case 'invalid-credential':
        return 'הסיסמה הנוכחית שגויה';
      case 'weak-password':
        return 'הסיסמה החדשה חלשה מדי';
      case 'requires-recent-login':
        return 'נא להתנתק ולהתחבר מחדש לפני שינוי סיסמה';
      default:
        return 'שגיאה: $code';
    }
  }

  /// PRIV-1: deletion runs on the server (deleteAccount), which removes the
  /// account's data and the sign-in itself. It requires a sign-in within the
  /// last few minutes, so the password is asked for first.
  Future<void> _confirmDeleteAccount() async {
    final password = await showDialog<String>(
      context: context,
      builder: (ctx) => const _DeleteAccountDialog(),
    );
    if (password == null || !mounted) return;
    await _deleteAccount(password);
  }

  Future<void> _deleteAccount(String password) async {
    final user = FirebaseAuth.instance.currentUser;
    if (user == null || user.email == null) {
      _showSnack('משתמש לא מחובר', isError: true);
      return;
    }
    setState(() => _isDeleting = true);
    try {
      await user.reauthenticateWithCredential(
        EmailAuthProvider.credential(email: user.email!, password: password),
      );
      // The callable checks auth_time, so send the fresh token.
      await user.getIdToken(true);
      await FirebaseFunctions.instance
          .httpsCallable(
            'deleteAccount',
            options: HttpsCallableOptions(timeout: const Duration(minutes: 9)),
          )
          .call<dynamic>();

      // The sign-in no longer exists on the server; drop the local session.
      try {
        await FirebaseAuth.instance.signOut();
      } catch (_) {}
      if (!mounted) return;
      _showSnack('החשבון נמחק. תודה שהיית איתנו 🐾');
      context.go('/');
    } on FirebaseAuthException catch (e) {
      if (!mounted) return;
      setState(() => _isDeleting = false);
      _showSnack(
        switch (e.code) {
          'wrong-password' || 'invalid-credential' => 'הסיסמה שגויה',
          'too-many-requests' => 'יותר מדי ניסיונות. נסה/י שוב מאוחר יותר.',
          'network-request-failed' =>
            'אין חיבור לשרת. בדוק/י את החיבור ונסה/י שוב.',
          _ => 'לא ניתן לאמת את הסיסמה. נסה/י שוב.',
        },
        isError: true,
      );
    } catch (e) {
      if (!mounted) return;
      setState(() => _isDeleting = false);
      _showSnack(
        callableErrorMessage(e,
            fallback: 'מחיקת החשבון לא הושלמה. נסה/י שוב.'),
        isError: true,
      );
    }
  }

  @override
  void dispose() {
    _currentPassController.dispose();
    _newPassController.dispose();
    _confirmPassController.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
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
                      'אבטחה',
                      style: TextStyle(
                        fontSize: 22,
                        fontWeight: FontWeight.w900,
                        color: AppColors.textPrimary,
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: 14),

                // Change password section
                AppCard(
                  
                  padding: const EdgeInsets.all(14),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Row(
                        children: [
                          Container(
                            width: 40,
                            height: 40,
                            decoration: BoxDecoration(
                              borderRadius: BorderRadius.circular(14),
                              color: AppColors.primary.withValues(alpha: 0.12),
                            ),
                            child: const Icon(Icons.lock_outline_rounded,
                                color: AppColors.primary),
                          ),
                          const SizedBox(width: 12),
                          const Text(
                            'שינוי סיסמה',
                            style: TextStyle(
                              fontSize: 16,
                              fontWeight: FontWeight.w900,
                              color: AppColors.textPrimary,
                            ),
                          ),
                        ],
                      ),
                      const SizedBox(height: 14),
                      _PasswordField(
                        controller: _currentPassController,
                        label: 'סיסמה נוכחית',
                        hint: '••••••••',
                        showPassword: _showCurrentPass,
                        onToggle: () =>
                            setState(() => _showCurrentPass = !_showCurrentPass),
                      ),
                      const SizedBox(height: 12),
                      _PasswordField(
                        controller: _newPassController,
                        label: 'סיסמה חדשה',
                        hint: '••••••••',
                        showPassword: _showNewPass,
                        onToggle: () =>
                            setState(() => _showNewPass = !_showNewPass),
                      ),
                      const SizedBox(height: 12),
                      _PasswordField(
                        controller: _confirmPassController,
                        label: 'אימות סיסמה חדשה',
                        hint: '••••••••',
                        showPassword: _showConfirmPass,
                        onToggle: () => setState(
                            () => _showConfirmPass = !_showConfirmPass),
                      ),
                    ],
                  ),
                ),

                const SizedBox(height: 18),

                AppButton(
                  label: 'שנה סיסמה',
                      isLoading: _isLoading,
                  leadingIcon: _isLoading
                      ? Icons.hourglass_top_rounded
                      : Icons.check_rounded,
                  onTap: _isLoading ? null : _changePassword,
                ),

                const SizedBox(height: 28),

                // Delete account section
                AppCard(
                  
                  padding: const EdgeInsets.all(14),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Row(
                        children: [
                          Container(
                            width: 40,
                            height: 40,
                            decoration: BoxDecoration(
                              borderRadius: BorderRadius.circular(14),
                              color: AppColors.error.withValues(alpha: 0.16),
                            ),
                            child: const Icon(Icons.delete_forever_rounded,
                                color: AppColors.error),
                          ),
                          const SizedBox(width: 12),
                          const Text(
                            'מחיקת חשבון',
                            style: TextStyle(
                              fontSize: 16,
                              fontWeight: FontWeight.w900,
                              color: AppColors.error,
                            ),
                          ),
                        ],
                      ),
                      const SizedBox(height: 8),
                      Text(
                        'מחיקת החשבון תסיר את המידע שלך לצמיתות. הזמנות, שיחות וביקורות שכתבת יישארו אצל הצד השני בשם "משתמש שנמחק".',
                        style: TextStyle(
                          fontWeight: FontWeight.w700,
                          color: AppColors.textSecondary.withValues(alpha: 0.82),
                        ),
                      ),
                      const SizedBox(height: 12),
                      InkWell(
                        borderRadius: BorderRadius.circular(14),
                        onTap: (_isDeleting || _isLoading)
                            ? null
                            : _confirmDeleteAccount,
                        child: Container(
                          height: 48,
                          decoration: BoxDecoration(
                            borderRadius: BorderRadius.circular(14),
                            color: AppColors.surface,
                            border: Border.all(
                                color:
                                    AppColors.error.withValues(alpha: 0.35)),
                          ),
                          child: Row(
                            mainAxisAlignment: MainAxisAlignment.center,
                            children: [
                              if (_isDeleting)
                                const SizedBox(
                                  width: 18,
                                  height: 18,
                                  child: CircularProgressIndicator(
                                      strokeWidth: 2, color: AppColors.error),
                                )
                              else
                                const Icon(Icons.delete_forever_rounded,
                                    color: AppColors.error, size: 20),
                              const SizedBox(width: 8),
                              Text(
                                _isDeleting
                                    ? 'מוחק את החשבון…'
                                    : 'מחק/י את החשבון',
                                style: const TextStyle(
                                  fontWeight: FontWeight.w900,
                                  color: AppColors.error,
                                ),
                              ),
                            ],
                          ),
                        ),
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

class _PasswordField extends StatelessWidget {
  final TextEditingController controller;
  final String label;
  final String hint;
  final bool showPassword;
  final VoidCallback onToggle;

  const _PasswordField({
    required this.controller,
    required this.label,
    required this.hint,
    required this.showPassword,
    required this.onToggle,
  });

  @override
  Widget build(BuildContext context) {
    return TextField(
      controller: controller,
      obscureText: !showPassword,
      textDirection: TextDirection.ltr,
      decoration: InputDecoration(
        labelText: label,
        hintText: hint,
        prefixIcon: const Icon(Icons.lock_outline),
        suffixIcon: IconButton(
          icon: Icon(
            showPassword ? Icons.visibility_off : Icons.visibility,
            color: AppColors.textSecondary,
          ),
          onPressed: onToggle,
        ),
        filled: true,
        fillColor: Colors.white.withValues(alpha: 0.65),
        border: OutlineInputBorder(
          borderRadius: BorderRadius.circular(16),
          borderSide: BorderSide(color: Colors.white.withValues(alpha: 0.6)),
        ),
        enabledBorder: OutlineInputBorder(
          borderRadius: BorderRadius.circular(16),
          borderSide:
              BorderSide(color: AppColors.border.withValues(alpha: 0.9)),
        ),
        focusedBorder: OutlineInputBorder(
          borderRadius: BorderRadius.circular(16),
          borderSide:
              const BorderSide(color: AppColors.primary, width: 1.6),
        ),
      ),
    );
  }
}

/// Explains what deletion does and collects the password for re-authentication.
class _DeleteAccountDialog extends StatefulWidget {
  const _DeleteAccountDialog();

  @override
  State<_DeleteAccountDialog> createState() => _DeleteAccountDialogState();
}

class _DeleteAccountDialogState extends State<_DeleteAccountDialog> {
  final _passwordController = TextEditingController();
  bool _obscure = true;

  @override
  void dispose() {
    _passwordController.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    const bodyStyle = TextStyle(
        fontSize: 13.5, height: 1.45, color: AppColors.textSecondary);
    return Directionality(
      textDirection: TextDirection.rtl,
      child: AlertDialog(
        backgroundColor: Colors.white,
        surfaceTintColor: Colors.transparent,
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(22)),
        title: const Text(
          'מחיקת חשבון',
          style: TextStyle(fontWeight: FontWeight.w900, color: AppColors.error),
        ),
        content: SingleChildScrollView(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              const Text(
                'המחיקה סופית ולא ניתן לשחזר את החשבון.',
                style: TextStyle(
                    fontWeight: FontWeight.w800, color: AppColors.textPrimary),
              ),
              const SizedBox(height: 10),
              const Text(
                '• יימחקו: הפרופיל, פרטי הקשר, חיות המחמד, הפוסטים והתגובות, '
                'דיווחי אבוד/נמצא, השירותים והבקשות שפרסמת, מסמכי האימות, '
                'ההתראות והתמונות שלך.',
                style: bodyStyle,
              ),
              const SizedBox(height: 6),
              const Text(
                '• הזמנות, שיחות (כולל ההודעות ששלחת) וביקורות שכתבת יישארו אצל הצד השני, '
                'אך שמך ותמונתך יוסרו מהן ויוצג "משתמש שנמחק".',
                style: bodyStyle,
              ),
              const SizedBox(height: 6),
              GestureDetector(
                onTap: () => context.push(LegalDocuments.privacyRoute),
                child: const Text(
                  'פרטים נוספים במדיניות הפרטיות',
                  style: TextStyle(
                    fontSize: 13.5,
                    color: AppColors.primary,
                    fontWeight: FontWeight.w700,
                    decoration: TextDecoration.underline,
                  ),
                ),
              ),
              const SizedBox(height: 14),
              const Text(
                'לאישור, הזן/י את הסיסמה שלך:',
                style: TextStyle(
                    fontWeight: FontWeight.w700, color: AppColors.textPrimary),
              ),
              const SizedBox(height: 8),
              TextField(
                controller: _passwordController,
                obscureText: _obscure,
                autofocus: true,
                onChanged: (_) => setState(() {}),
                decoration: InputDecoration(
                  hintText: 'סיסמה',
                  isDense: true,
                  border: OutlineInputBorder(
                      borderRadius: BorderRadius.circular(12)),
                  suffixIcon: IconButton(
                    icon: Icon(_obscure
                        ? Icons.visibility_off_rounded
                        : Icons.visibility_rounded),
                    onPressed: () => setState(() => _obscure = !_obscure),
                  ),
                ),
              ),
            ],
          ),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(context),
            child: const Text('ביטול'),
          ),
          ElevatedButton(
            onPressed: _passwordController.text.isEmpty
                ? null
                : () => Navigator.pop(context, _passwordController.text),
            style: ElevatedButton.styleFrom(
              backgroundColor: AppColors.error,
              foregroundColor: Colors.white,
              elevation: 0,
              padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 12),
              shape: RoundedRectangleBorder(
                borderRadius: BorderRadius.circular(14),
              ),
            ),
            child: const Text('מחק/י לצמיתות',
                style: TextStyle(fontWeight: FontWeight.w900)),
          ),
        ],
      ),
    );
  }
}
