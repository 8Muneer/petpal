import 'dart:async';

import 'package:flutter/material.dart';

import 'package:petpal/core/theme/app_theme.dart';
import 'package:petpal/core/trust/email_verification.dart';

/// AUTH-1: shown above the home screen while the account's email isn't
/// verified (and it has no pre-Phase-D exemption). Explains what needs a
/// verified email, resends the link (60 s cooldown, Firebase limits too) and
/// re-checks after the user clicked it. Renders nothing when [visible] is
/// false, so the widget tree around the home screen stays the same.
class EmailVerificationBanner extends StatefulWidget {
  const EmailVerificationBanner({super.key, required this.visible, this.onDismissed, this.service});

  final bool visible;
  final VoidCallback? onDismissed;
  final EmailVerificationService? service;

  @override
  State<EmailVerificationBanner> createState() => _EmailVerificationBannerState();
}

class _EmailVerificationBannerState extends State<EmailVerificationBanner> {
  late final EmailVerificationService _service = widget.service ?? EmailVerificationService();
  bool _busy = false;
  Timer? _tick;

  @override
  void dispose() {
    _tick?.cancel();
    super.dispose();
  }

  void _snack(String text, {bool error = false}) {
    if (!mounted) return;
    ScaffoldMessenger.maybeOf(context)?.showSnackBar(SnackBar(
      content: Text(text),
      backgroundColor: error ? AppColors.error : AppColors.primary,
      behavior: SnackBarBehavior.floating,
    ));
  }

  Future<void> _resend() async {
    setState(() => _busy = true);
    final r = await _service.send();
    if (!mounted) return;
    setState(() => _busy = false);
    _snack(r.message, error: !r.sent);
    _tick?.cancel();
    _tick = Timer.periodic(const Duration(seconds: 1), (t) {
      if (!mounted || _service.remainingCooldown == Duration.zero) t.cancel();
      if (mounted) setState(() {});
    });
  }

  Future<void> _check() async {
    setState(() => _busy = true);
    try {
      final ok = await _service.refresh();
      _snack(ok ? 'כתובת האימייל אומתה. תודה!' : 'האימייל עדיין לא אומת. לחצ/י על הקישור שנשלח אליך ונסה/י שוב.',
          error: !ok);
    } catch (_) {
      _snack('הבדיקה נכשלה. בדוק/י את החיבור ונסה/י שוב.', error: true);
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    if (!widget.visible) return const SizedBox.shrink();
    final wait = _service.remainingCooldown;
    return Material(
      color: const Color(0xFFFFF4E0),
      child: SafeArea(
        bottom: false,
        child: Padding(
          padding: const EdgeInsets.fromLTRB(12, 8, 4, 8),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Row(
                children: [
                  const Icon(Icons.mark_email_unread_outlined, color: AppColors.warning),
                  const SizedBox(width: 8),
                  const Expanded(
                    child: Text(
                      'אמת/י את כתובת האימייל כדי לשלוח הודעות, להזמין ולהציע שירותים ולפרסם בקהילה.',
                      style: TextStyle(fontSize: 13, height: 1.3, color: AppColors.onSurface),
                    ),
                  ),
                  IconButton(
                    tooltip: 'סגירה',
                    visualDensity: VisualDensity.compact,
                    icon: const Icon(Icons.close, size: 18),
                    onPressed: widget.onDismissed,
                  ),
                ],
              ),
              Wrap(
                alignment: WrapAlignment.end,
                spacing: 4,
                children: [
                  TextButton(
                    onPressed: _busy || wait > Duration.zero ? null : _resend,
                    child: Text(wait > Duration.zero ? 'שלח שוב (${wait.inSeconds + 1})' : 'שלח קישור אימות'),
                  ),
                  TextButton(onPressed: _busy ? null : _check, child: const Text('כבר אימתתי')),
                ],
              ),
            ],
          ),
        ),
      ),
    );
  }
}
