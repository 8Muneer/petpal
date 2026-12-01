import 'dart:async';

import 'package:cached_network_image/cached_network_image.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:petpal/core/theme/app_theme.dart';
import 'package:petpal/core/utils/callable_errors.dart';
import 'package:petpal/core/widgets/report_content_dialog.dart';
import 'package:petpal/features/admin/domain/entities/report_model.dart';
import 'package:petpal/features/lost_and_found/domain/entities/lost_found_post.dart';
import 'package:petpal/features/lost_and_found/domain/matching_view.dart';
import 'package:petpal/features/lost_and_found/presentation/providers/lost_found_provider.dart';

class LostFoundPostDetailScreen extends ConsumerStatefulWidget {
  final LostFoundPost initialPost;
  const LostFoundPostDetailScreen({super.key, required this.initialPost});

  @override
  ConsumerState<LostFoundPostDetailScreen> createState() =>
      _LostFoundPostDetailScreenState();
}

class _LostFoundPostDetailScreenState
    extends ConsumerState<LostFoundPostDetailScreen>
    with TickerProviderStateMixin {
  late AnimationController _matchCardController;
  bool _isRerunning = false;
  // Rebuilds the screen when the matching view changes on its own (a run's
  // lease running out, a pending post becoming stalled) — no polling.
  Timer? _viewTimer;
  DateTime? _viewTimerAt;

  @override
  void initState() {
    super.initState();
    _matchCardController = AnimationController(
      vsync: this,
      duration: const Duration(milliseconds: 500),
    );
  }

  @override
  void dispose() {
    _viewTimer?.cancel();
    _matchCardController.dispose();
    super.dispose();
  }

  void _scheduleViewRefresh(DateTime? at, DateTime now) {
    if (at == _viewTimerAt) return;
    _viewTimer?.cancel();
    _viewTimerAt = at;
    if (at == null) return;
    _viewTimer = Timer(at.difference(now) + const Duration(seconds: 1), () {
      if (mounted) setState(() {});
    });
  }

  Future<void> _rerunMatching(LostFoundPost post) async {
    setState(() => _isRerunning = true);
    try {
      await ref.read(rerunMatchingProvider)(post);
    } catch (e) {
      // e.g. the daily re-run limit — explain it instead of spinning forever.
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(SnackBar(
          content: Text(callableErrorMessage(e,
              fallback: 'החיפוש החוזר נכשל. נסה/י שוב מאוחר יותר.')),
          behavior: SnackBarBehavior.floating,
        ));
      }
    } finally {
      if (mounted) setState(() => _isRerunning = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final livePost =
        ref.watch(singlePostProvider(widget.initialPost.id)).asData?.value ??
            widget.initialPost;

    final isLost = livePost.type == LostFoundType.lost;
    final accent =
        isLost ? AppColors.error : AppColors.blueSlate;
    final isOwner = livePost.reporterUid == currentUserUid;
    // Matching is never started from here automatically — only the server's
    // trigger or an explicit owner retry runs it, so opening a post can't
    // spend AI quota.
    final now = DateTime.now();
    final view = matchingViewFor(livePost, now);
    _scheduleViewRefresh(nextMatchingViewChange(livePost, now), now);

    // Trigger match card animation when matches arrive
    if (livePost.matches.isNotEmpty) {
      _matchCardController.forward();
    }

    return Directionality(
      textDirection: TextDirection.rtl,
      child: Scaffold(
        backgroundColor: AppColors.surface,
        body: CustomScrollView(
          slivers: [
            _buildAppBar(livePost, accent, isOwner),
            SliverToBoxAdapter(
              child: Padding(
                padding: const EdgeInsets.all(20),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    _buildTitleRow(livePost, accent),
                    const SizedBox(height: 16),
                    _buildInfoChips(livePost),
                    const SizedBox(height: 20),
                    if (livePost.description.isNotEmpty)
                      _buildDescription(livePost),
                    const SizedBox(height: 20),
                    _buildAiSection(livePost, view, isOwner),
                    const SizedBox(height: 20),
                    if (isOwner && livePost.status == LostFoundStatus.active)
                      _buildResolveButton(livePost),
                    const SizedBox(height: 32),
                  ],
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }

  Widget _buildAppBar(LostFoundPost post, Color accent, bool isOwner) {
    return SliverAppBar(
      expandedHeight: 280,
      pinned: true,
      backgroundColor: Colors.white,
      surfaceTintColor: Colors.transparent,
      actions: isOwner
          ? null
          : [
              Padding(
                padding: const EdgeInsets.all(8),
                child: GestureDetector(
                  onTap: () {
                    if (currentUserUid.isEmpty) {
                      ScaffoldMessenger.of(context).showSnackBar(
                        const SnackBar(content: Text('יש להתחבר כדי לדווח')),
                      );
                      return;
                    }
                    showReportDialog(context,
                        targetId: post.id, type: ReportType.post);
                  },
                  child: Container(
                    decoration: BoxDecoration(
                      color: Colors.white.withValues(alpha: 0.92),
                      shape: BoxShape.circle,
                      boxShadow: [
                        BoxShadow(
                            color: Colors.black.withValues(alpha: 0.1),
                            blurRadius: 8)
                      ],
                    ),
                    padding: const EdgeInsets.all(8),
                    child: const Icon(Icons.flag_outlined,
                        size: 16, color: AppColors.onSurface),
                  ),
                ),
              ),
            ],
      leading: Padding(
        padding: const EdgeInsets.all(8),
        child: GestureDetector(
          onTap: () => context.pop(),
          child: Container(
            decoration: BoxDecoration(
              color: Colors.white.withValues(alpha: 0.92),
              shape: BoxShape.circle,
              boxShadow: [
                BoxShadow(
                    color: Colors.black.withValues(alpha: 0.1),
                    blurRadius: 8)
              ],
            ),
            child: const Icon(Icons.arrow_back_ios_new_rounded,
                size: 16, color: AppColors.onSurface),
          ),
        ),
      ),
      flexibleSpace: FlexibleSpaceBar(
        background: CachedNetworkImage(
          imageUrl: post.imageUrl,
          fit: BoxFit.cover,
          placeholder: (_, __) => Container(
              color: AppColors.surface,
              child: const Center(
                  child:
                      Icon(Icons.pets_rounded, color: Colors.grey, size: 64))),
          errorWidget: (_, __, ___) => Container(
              color: AppColors.surface,
              child: const Center(
                  child:
                      Icon(Icons.pets_rounded, color: Colors.grey, size: 64))),
        ),
      ),
    );
  }

  Widget _buildTitleRow(LostFoundPost post, Color accent) {
    final isLost = post.type == LostFoundType.lost;
    return Row(
      children: [
        Container(
          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 5),
          decoration: BoxDecoration(
            color: accent.withValues(alpha: 0.12),
            borderRadius: BorderRadius.circular(10),
          ),
          child: Text(
            isLost ? 'אבוד' : 'נמצא',
            style: TextStyle(
                fontWeight: FontWeight.w800, color: accent, fontSize: 13),
          ),
        ),
        const SizedBox(width: 10),
        Expanded(
          child: Text(
            post.petName.isNotEmpty ? post.petName : post.species,
            style: const TextStyle(
                fontSize: 22,
                fontWeight: FontWeight.w900,
                color: AppColors.onSurface),
          ),
        ),
      ],
    );
  }

  Widget _buildInfoChips(LostFoundPost post) {
    return Wrap(
      spacing: 8,
      runSpacing: 8,
      children: [
        _InfoChip(icon: Icons.pets_rounded, label: post.species),
        if (post.breed.isNotEmpty)
          _InfoChip(icon: Icons.info_outline_rounded, label: post.breed),
        if (post.color.isNotEmpty)
          _InfoChip(icon: Icons.palette_outlined, label: post.color),
        _InfoChip(icon: Icons.location_on_rounded, label: post.area),
      ],
    );
  }

  Widget _buildDescription(LostFoundPost post) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        const Text('פרטים',
            style: TextStyle(
                fontSize: 16,
                fontWeight: FontWeight.w900,
                color: AppColors.onSurface)),
        const SizedBox(height: 8),
        Container(
          width: double.infinity,
          padding: const EdgeInsets.all(16),
          decoration: BoxDecoration(
            color: Colors.white,
            borderRadius: BorderRadius.circular(16),
            boxShadow: [
              BoxShadow(
                  color: Colors.black.withValues(alpha: 0.05),
                  blurRadius: 8,
                  offset: const Offset(0, 2))
            ],
          ),
          child: Text(post.description,
              style: const TextStyle(
                  fontSize: 14,
                  height: 1.6,
                  color: AppColors.textSecondary)),
        ),
      ],
    );
  }

  Widget _buildAiSection(LostFoundPost post, MatchingView view, bool isOwner) {
    final onRetry =
        isOwner && ownerCanRetry(view) ? () => _rerunMatching(post) : null;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Row(
          children: [
            const Icon(Icons.auto_awesome_rounded,
                color: AppColors.smartBlue, size: 20),
            const SizedBox(width: 8),
            const Text('התאמות AI',
                style: TextStyle(
                    fontSize: 16,
                    fontWeight: FontWeight.w900,
                    color: AppColors.onSurface)),
            if (post.matches.isNotEmpty) ...[
              const SizedBox(width: 8),
              Container(
                padding:
                    const EdgeInsets.symmetric(horizontal: 8, vertical: 2),
                decoration: BoxDecoration(
                  color:
                      AppColors.success.withValues(alpha: 0.12),
                  borderRadius: BorderRadius.circular(8),
                ),
                child: Text('${post.matches.length}',
                    style: const TextStyle(
                        fontWeight: FontWeight.w800,
                        color: AppColors.success,
                        fontSize: 13)),
              ),
            ],
            const Spacer(),
            if (isOwner &&
                view != MatchingView.searching &&
                post.matchingStatus == MatchingStatus.done)
              _RerunButton(
                isLoading: _isRerunning,
                onTap: () => _rerunMatching(post),
              ),
          ],
        ),
        const SizedBox(height: 12),
        AnimatedSwitcher(
          duration: const Duration(milliseconds: 400),
          switchInCurve: Curves.easeOut,
          child: _isRerunning
              ? const _SearchingIndicator(key: ValueKey('searching'))
              : switch (view) {
                  MatchingView.searching =>
                    const _SearchingIndicator(key: ValueKey('searching')),
                  MatchingView.matches => _MatchesList(
                      key: ValueKey(post.matches.length),
                      matches: post.matches,
                      post: post,
                    ),
                  MatchingView.noMatches => _NoMatchesState(
                      key: const ValueKey('no-matches'),
                      post: post,
                      onRerun: onRetry,
                    ),
                  MatchingView.waiting =>
                    const _PendingState(key: ValueKey('pending')),
                  MatchingView.stalled => _MatchingStatusCard(
                      key: const ValueKey('stalled'),
                      icon: Icons.hourglass_disabled_rounded,
                      color: AppColors.smartBlue,
                      title: 'החיפוש עדיין לא התחיל',
                      subtitle: 'הדיווח פורסם ונראה לכולם. ניתן להפעיל את חיפוש ה-AI ידנית.',
                      onRetry: onRetry,
                    ),
                  MatchingView.interrupted => _MatchingStatusCard(
                      key: const ValueKey('interrupted'),
                      icon: Icons.sync_problem_rounded,
                      color: AppColors.warning,
                      title: 'החיפוש נקטע',
                      subtitle: 'חיפוש ה-AI הופסק לפני שהסתיים. ניתן להפעיל אותו שוב.',
                      onRetry: onRetry,
                    ),
                  MatchingView.limited => _MatchingStatusCard(
                      key: const ValueKey('limited'),
                      icon: Icons.schedule_rounded,
                      color: AppColors.warning,
                      title: 'חיפוש ה-AI נדחה למחר',
                      subtitle: 'הגעת למכסת החיפושים האוטומטיים להיום. הדיווח פורסם ונראה לכולם.',
                      onRetry: onRetry,
                    ),
                  MatchingView.unavailable => _MatchingStatusCard(
                      key: const ValueKey('unavailable'),
                      icon: Icons.cloud_off_rounded,
                      color: AppColors.warning,
                      title: 'שירות ה-AI אינו זמין כרגע',
                      subtitle: 'הדיווח פורסם ונראה לכולם. ניתן לנסות את חיפוש ה-AI שוב מאוחר יותר.',
                      onRetry: onRetry,
                    ),
                  MatchingView.failed => _MatchingStatusCard(
                      key: const ValueKey('failed'),
                      icon: Icons.error_outline_rounded,
                      color: AppColors.error,
                      title: 'חיפוש ה-AI לא הושלם',
                      subtitle: 'לא ניתן היה להשלים את החיפוש עבור הדיווח הזה. ניתן לנסות שוב.',
                      onRetry: onRetry,
                    ),
                },
        ),
      ],
    );
  }

  Widget _buildResolveButton(LostFoundPost post) {
    return SizedBox(
      width: double.infinity,
      height: 52,
      child: ElevatedButton.icon(
        onPressed: () async {
          final confirm = await showDialog<bool>(
            context: context,
            builder: (ctx) => Directionality(
              textDirection: TextDirection.rtl,
              child: AlertDialog(
                backgroundColor: Colors.white,
                surfaceTintColor: Colors.transparent,
                shape: RoundedRectangleBorder(
                    borderRadius: BorderRadius.circular(22)),
                title: const Text('לסמן כנפתר?',
                    style: TextStyle(fontWeight: FontWeight.w900)),
                content: const Text('הדיווח יוסר מהרשימה הפעילה.'),
                actions: [
                  TextButton(
                    onPressed: () => Navigator.pop(ctx, false),
                    child: const Text('ביטול'),
                  ),
                  ElevatedButton(
                    onPressed: () => Navigator.pop(ctx, true),
                    style: ElevatedButton.styleFrom(
                      backgroundColor: AppColors.success,
                      foregroundColor: Colors.white,
                      elevation: 0,
                    ),
                    child: const Text('כן, נפתר!',
                        style: TextStyle(fontWeight: FontWeight.w900)),
                  ),
                ],
              ),
            ),
          );
          if (confirm != true || !mounted) return;
          await ref.read(markResolvedProvider)(post.id);
          if (mounted) context.pop();
        },
        icon: const Icon(Icons.check_circle_rounded),
        label: const Text('החיה נמצאה / נפתר',
            style: TextStyle(fontWeight: FontWeight.w900, fontSize: 15)),
        style: ElevatedButton.styleFrom(
          backgroundColor: AppColors.success,
          foregroundColor: Colors.white,
          elevation: 0,
          shape:
              RoundedRectangleBorder(borderRadius: BorderRadius.circular(16)),
        ),
      ),
    );
  }
}

// ── Sub-widgets ──────────────────────────────────────────────────────────────

class _SearchingIndicator extends StatefulWidget {
  const _SearchingIndicator({super.key});

  @override
  State<_SearchingIndicator> createState() => _SearchingIndicatorState();
}

class _SearchingIndicatorState extends State<_SearchingIndicator>
    with SingleTickerProviderStateMixin {
  late AnimationController _pulse;

  @override
  void initState() {
    super.initState();
    _pulse = AnimationController(
      vsync: this,
      duration: const Duration(milliseconds: 900),
    )..repeat(reverse: true);
  }

  @override
  void dispose() {
    _pulse.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return Container(
      width: double.infinity,
      padding: const EdgeInsets.all(20),
      decoration: BoxDecoration(
        color: Colors.white,
        borderRadius: BorderRadius.circular(20),
        boxShadow: [
          BoxShadow(
              color: Colors.black.withValues(alpha: 0.05),
              blurRadius: 8,
              offset: const Offset(0, 2))
        ],
      ),
      child: Column(
        children: [
          AnimatedBuilder(
            animation: _pulse,
            builder: (_, __) => Container(
              width: 56,
              height: 56,
              decoration: BoxDecoration(
                gradient: LinearGradient(
                  colors: [
                    Color.lerp(AppColors.smartBlue,
                        AppColors.regalNavy, _pulse.value)!,
                    AppColors.regalNavy,
                  ],
                  begin: Alignment.topLeft,
                  end: Alignment.bottomRight,
                ),
                borderRadius: BorderRadius.circular(16),
                boxShadow: [
                  BoxShadow(
                    color: AppColors.smartBlue
                        .withValues(alpha: 0.2 + _pulse.value * 0.3),
                    blurRadius: 16,
                    spreadRadius: 1,
                  ),
                ],
              ),
              child: const Icon(Icons.auto_awesome_rounded,
                  color: Colors.white, size: 26),
            ),
          ),
          const SizedBox(height: 14),
          const Text('AI מחפש התאמות...',
              style: TextStyle(
                  fontWeight: FontWeight.w800,
                  fontSize: 15,
                  color: AppColors.onSurface)),
          const SizedBox(height: 4),
          const Text('בודק תמונות של דיווחים אחרים',
              style: TextStyle(fontSize: 12, color: AppColors.textMuted)),
          const SizedBox(height: 16),
          _DotsLoader(),
        ],
      ),
    );
  }
}

class _DotsLoader extends StatefulWidget {
  @override
  State<_DotsLoader> createState() => _DotsLoaderState();
}

class _DotsLoaderState extends State<_DotsLoader>
    with TickerProviderStateMixin {
  late List<AnimationController> _dots;

  @override
  void initState() {
    super.initState();
    _dots = List.generate(3, (i) {
      final c = AnimationController(
          vsync: this, duration: const Duration(milliseconds: 500));
      Future.delayed(Duration(milliseconds: i * 160),
          () => mounted ? c.repeat(reverse: true) : null);
      return c;
    });
  }

  @override
  void dispose() {
    for (final c in _dots) {
      c.dispose();
    }
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return Row(
      mainAxisSize: MainAxisSize.min,
      children: List.generate(3, (i) {
        return AnimatedBuilder(
          animation: _dots[i],
          builder: (_, __) => Container(
            margin: const EdgeInsets.symmetric(horizontal: 3),
            width: 7,
            height: 7 + _dots[i].value * 7,
            decoration: BoxDecoration(
              color: Color.lerp(
                AppColors.smartBlue.withValues(alpha: 0.25),
                AppColors.smartBlue,
                _dots[i].value,
              ),
              borderRadius: BorderRadius.circular(4),
            ),
          ),
        );
      }),
    );
  }
}

class _PendingState extends StatelessWidget {
  const _PendingState({super.key});

  @override
  Widget build(BuildContext context) {
    return Container(
      width: double.infinity,
      padding: const EdgeInsets.all(16),
      decoration: BoxDecoration(
        color: AppColors.smartBlue.withValues(alpha: 0.06),
        borderRadius: BorderRadius.circular(16),
        border: Border.all(
            color: AppColors.smartBlue.withValues(alpha: 0.2)),
      ),
      child: const Row(
        children: [
          Icon(Icons.hourglass_empty_rounded,
              color: AppColors.smartBlue, size: 20),
          SizedBox(width: 12),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text('ממתין להתחלת חיפוש',
                    style: TextStyle(
                        fontWeight: FontWeight.w800,
                        color: AppColors.smartBlue,
                        fontSize: 14)),
                SizedBox(height: 2),
                Text('ה-AI יתחיל לחפש בקרוב',
                    style:
                        TextStyle(fontSize: 12, color: AppColors.textMuted)),
              ],
            ),
          ),
        ],
      ),
    );
  }
}

/// A matching state that needs explanation (limited, AI unavailable,
/// interrupted, failed, stalled). Same look as the other AI-section cards;
/// [onRetry] (owner only) starts a run by hand — nothing here retries
/// automatically, so viewing a post never spends AI quota.
class _MatchingStatusCard extends StatelessWidget {
  final IconData icon;
  final Color color;
  final String title;
  final String subtitle;
  final VoidCallback? onRetry;
  const _MatchingStatusCard({
    super.key,
    required this.icon,
    required this.color,
    required this.title,
    required this.subtitle,
    this.onRetry,
  });

  @override
  Widget build(BuildContext context) {
    return Container(
      width: double.infinity,
      padding: const EdgeInsets.all(16),
      decoration: BoxDecoration(
        color: color.withValues(alpha: 0.08),
        borderRadius: BorderRadius.circular(16),
        border: Border.all(color: color.withValues(alpha: 0.3)),
      ),
      child: Row(
        children: [
          Icon(icon, color: color, size: 20),
          const SizedBox(width: 12),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(title,
                    style: TextStyle(
                        fontWeight: FontWeight.w800, color: color, fontSize: 14)),
                const SizedBox(height: 2),
                Text(subtitle,
                    style: const TextStyle(fontSize: 12, color: AppColors.textMuted)),
              ],
            ),
          ),
          if (onRetry != null)
            TextButton(onPressed: onRetry, child: const Text('נסה/י שוב')),
        ],
      ),
    );
  }
}

class _NoMatchesState extends StatelessWidget {
  final LostFoundPost post;
  final VoidCallback? onRerun;
  const _NoMatchesState(
      {super.key, required this.post, required this.onRerun});

  @override
  Widget build(BuildContext context) {
    return Container(
      width: double.infinity,
      padding: const EdgeInsets.all(16),
      decoration: BoxDecoration(
        color: Colors.white,
        borderRadius: BorderRadius.circular(16),
        boxShadow: [
          BoxShadow(
              color: Colors.black.withValues(alpha: 0.05),
              blurRadius: 8,
              offset: const Offset(0, 2))
        ],
      ),
      child: Column(
        children: [
          const Icon(Icons.search_off_rounded,
              color: AppColors.textMuted, size: 36),
          const SizedBox(height: 10),
          const Text('לא נמצאו התאמות כרגע',
              style: TextStyle(
                  fontWeight: FontWeight.w800,
                  fontSize: 14,
                  color: AppColors.onSurface)),
          const SizedBox(height: 4),
          const Text('ה-AI לא מצא חיות דומות בדיווחים הקיימים',
              textAlign: TextAlign.center,
              style: TextStyle(fontSize: 12, color: AppColors.textMuted)),
          const SizedBox(height: 14),
          Row(
            children: [
              if (onRerun != null) ...[
                Expanded(
                  child: OutlinedButton.icon(
                    onPressed: onRerun,
                    icon: const Icon(Icons.refresh_rounded, size: 16),
                    label: const Text('חפש שוב',
                        style: TextStyle(
                            fontWeight: FontWeight.w800, fontSize: 13)),
                    style: OutlinedButton.styleFrom(
                      foregroundColor: AppColors.smartBlue,
                      side: const BorderSide(color: AppColors.smartBlue),
                      shape: RoundedRectangleBorder(
                          borderRadius: BorderRadius.circular(12)),
                      padding: const EdgeInsets.symmetric(vertical: 10),
                    ),
                  ),
                ),
                const SizedBox(width: 10),
              ],
              Expanded(
                child: ElevatedButton.icon(
                  onPressed: () =>
                      context.push('/lost-found/browse', extra: post),
                  icon: const Icon(Icons.compare_arrows_rounded, size: 16),
                  label: const Text('השווה ידנית',
                      style: TextStyle(
                          fontWeight: FontWeight.w800, fontSize: 13)),
                  style: ElevatedButton.styleFrom(
                    backgroundColor: AppColors.smartBlue,
                    foregroundColor: Colors.white,
                    elevation: 0,
                    shape: RoundedRectangleBorder(
                        borderRadius: BorderRadius.circular(12)),
                    padding: const EdgeInsets.symmetric(vertical: 10),
                  ),
                ),
              ),
            ],
          ),
        ],
      ),
    );
  }
}

class _MatchesList extends StatelessWidget {
  final List<LostFoundMatch> matches;
  final LostFoundPost post;
  const _MatchesList({super.key, required this.matches, required this.post});

  @override
  Widget build(BuildContext context) {
    return Column(
      children: [
        ...matches.map((match) => _MatchCard(match: match, post: post)),
        const SizedBox(height: 8),
        SizedBox(
          width: double.infinity,
          child: OutlinedButton.icon(
            onPressed: () =>
                context.push('/lost-found/browse', extra: post),
            icon: const Icon(Icons.compare_arrows_rounded, size: 16),
            label: const Text('השווה עם דיווחים נוספים',
                style:
                    TextStyle(fontWeight: FontWeight.w800, fontSize: 13)),
            style: OutlinedButton.styleFrom(
              foregroundColor: AppColors.smartBlue,
              side: const BorderSide(color: AppColors.smartBlue),
              shape: RoundedRectangleBorder(
                  borderRadius: BorderRadius.circular(12)),
            ),
          ),
        ),
      ],
    );
  }
}

class _MatchCard extends ConsumerWidget {
  final LostFoundMatch match;
  final LostFoundPost post;
  const _MatchCard({required this.match, required this.post});

  Color get _color {
    if (match.confidence >= 80) return AppColors.success;
    if (match.confidence >= 60) return AppColors.warning;
    return AppColors.error;
  }

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final candidateAsync = ref.watch(singlePostProvider(match.postId));
    final candidate = candidateAsync.valueOrNull;

    return Container(
      margin: const EdgeInsets.only(bottom: 10),
      decoration: BoxDecoration(
        color: Colors.white,
        borderRadius: BorderRadius.circular(16),
        border: Border.all(color: _color.withValues(alpha: 0.25)),
        boxShadow: [
          BoxShadow(
              color: Colors.black.withValues(alpha: 0.05),
              blurRadius: 8,
              offset: const Offset(0, 2))
        ],
      ),
      child: Material(
        color: Colors.transparent,
        borderRadius: BorderRadius.circular(16),
        child: InkWell(
          borderRadius: BorderRadius.circular(16),
          onTap: () {
            if (candidate != null) {
              context.push('/lost-found/compare', extra: {
                'post1': post,
                'post2': candidate,
              });
            } else {
              ScaffoldMessenger.of(context).showSnackBar(
                const SnackBar(
                  content: Text('טוען נתוני השוואה...'),
                  behavior: SnackBarBehavior.floating,
                ),
              );
            }
          },
          child: Padding(
            padding: const EdgeInsets.all(12),
            child: Row(
              children: [
                ClipRRect(
                  borderRadius: BorderRadius.circular(12),
                  child: CachedNetworkImage(
                    imageUrl: match.imageUrl,
                    width: 72,
                    height: 72,
                    fit: BoxFit.cover,
                    placeholder: (_, __) => Container(
                        color: AppColors.surface,
                        child: const Icon(Icons.pets_rounded,
                            color: Colors.grey)),
                    errorWidget: (_, __, ___) => Container(
                        color: AppColors.surface,
                        child: const Icon(Icons.pets_rounded,
                            color: Colors.grey)),
                  ),
                ),
                const SizedBox(width: 12),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(match.reporterName,
                          style: const TextStyle(
                              fontWeight: FontWeight.w800,
                              fontSize: 14,
                              color: AppColors.onSurface)),
                      const SizedBox(height: 4),
                      Text(match.reason,
                          maxLines: 2,
                          overflow: TextOverflow.ellipsis,
                          style: const TextStyle(
                              fontSize: 12,
                              color: AppColors.textMuted)),
                    ],
                  ),
                ),
                const SizedBox(width: 10),
                Column(
                  children: [
                    Text('${match.confidence}%',
                        style: TextStyle(
                            fontWeight: FontWeight.w900,
                            fontSize: 18,
                            color: _color)),
                    Text('התאמה',
                        style: TextStyle(fontSize: 11, color: _color)),
                  ],
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

class _RerunButton extends StatelessWidget {
  final bool isLoading;
  final VoidCallback onTap;
  const _RerunButton({required this.isLoading, required this.onTap});

  @override
  Widget build(BuildContext context) {
    return GestureDetector(
      onTap: isLoading ? null : onTap,
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
        decoration: BoxDecoration(
          color: AppColors.smartBlue.withValues(alpha: 0.1),
          borderRadius: BorderRadius.circular(10),
        ),
        child: isLoading
            ? const SizedBox(
                width: 14,
                height: 14,
                child: CircularProgressIndicator(
                    strokeWidth: 2, color: AppColors.smartBlue))
            : const Row(
                mainAxisSize: MainAxisSize.min,
                children: [
                  Icon(Icons.refresh_rounded,
                      size: 14, color: AppColors.smartBlue),
                  SizedBox(width: 4),
                  Text('חפש שוב',
                      style: TextStyle(
                          fontSize: 12,
                          fontWeight: FontWeight.w800,
                          color: AppColors.smartBlue)),
                ],
              ),
      ),
    );
  }
}

class _InfoChip extends StatelessWidget {
  final IconData icon;
  final String label;
  const _InfoChip({required this.icon, required this.label});

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 6),
      decoration: BoxDecoration(
        color: Colors.white,
        borderRadius: BorderRadius.circular(10),
        boxShadow: [
          BoxShadow(
              color: Colors.black.withValues(alpha: 0.05),
              blurRadius: 4,
              offset: const Offset(0, 1))
        ],
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          Icon(icon, size: 14, color: AppColors.textMuted),
          const SizedBox(width: 5),
          ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 140),
            child: Text(label,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: const TextStyle(
                    fontSize: 12,
                    fontWeight: FontWeight.w600,
                    color: AppColors.textSecondary)),
          ),
        ],
      ),
    );
  }
}
