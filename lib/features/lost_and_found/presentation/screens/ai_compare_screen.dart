import 'package:cached_network_image/cached_network_image.dart';
import 'package:cloud_functions/cloud_functions.dart';
import 'package:collection/collection.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:petpal/core/theme/app_theme.dart';
import 'package:petpal/core/utils/callable_errors.dart';
import 'package:petpal/features/lost_and_found/domain/entities/lost_found_post.dart';

/// Local result type — replaces the removed client-side GeminiMatchResult.
class _MatchResult {
  final int confidence;
  final String reason;
  final List<MatchFeature> comparisonTable;

  const _MatchResult({
    required this.confidence,
    required this.reason,
    required this.comparisonTable,
  });

  /// Single source of truth: mirrors MATCH_THRESHOLD = 50 in functions/index.js
  bool get isMatch => confidence >= 50;
}

class AiCompareScreen extends ConsumerStatefulWidget {
  final LostFoundPost post1;
  final LostFoundPost post2;

  const AiCompareScreen({
    super.key,
    required this.post1,
    required this.post2,
  });

  @override
  ConsumerState<AiCompareScreen> createState() => _AiCompareScreenState();
}

enum _CompareState { idle, loading, result }

class _AiCompareScreenState extends ConsumerState<AiCompareScreen>
    with TickerProviderStateMixin {
  _CompareState _state = _CompareState.idle;
  _MatchResult? _result;
  String? _errorMessage;
  late AnimationController _pulseController;
  late AnimationController _resultController;
  late Animation<double> _confidenceAnim;
  late Animation<double> _fadeAnim;

  @override
  void initState() {
    super.initState();
    _pulseController = AnimationController(
      vsync: this,
      duration: const Duration(milliseconds: 900),
    )..repeat(reverse: true);

    _resultController = AnimationController(
      vsync: this,
      duration: const Duration(milliseconds: 700),
    );

    _confidenceAnim = Tween<double>(begin: 0, end: 1).animate(
      CurvedAnimation(parent: _resultController, curve: Curves.easeOutCubic),
    );

    _fadeAnim = CurvedAnimation(
      parent: _resultController,
      curve: Curves.easeOut,
    );

    // Pre-populate with cached match result if it exists in post1's matches list
    final cachedMatch = widget.post1.matches.firstWhereOrNull((m) => m.postId == widget.post2.id);
    if (cachedMatch != null) {
      _result = _MatchResult(
        confidence: cachedMatch.confidence,
        reason: cachedMatch.reason,
        comparisonTable: cachedMatch.features, // already List<MatchFeature>
      );
      _state = _CompareState.result;
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted) _resultController.forward(from: 0);
      });
    }
  }

  @override
  void dispose() {
    _pulseController.dispose();
    _resultController.dispose();
    super.dispose();
  }

  Future<void> _runCompare() async {
    setState(() {
      _state = _CompareState.loading;
      _result = null;
      _errorMessage = null;
    });

    try {
      final callable = FirebaseFunctions.instance
          .httpsCallable('compareLostFoundPair');
      final response = await callable.call({
        'postId1': widget.post1.id,
        'postId2': widget.post2.id,
      });

      if (!mounted) return;

      final data = Map<String, dynamic>.from(response.data as Map);
      final rawTable = data['comparisonTable'] as List? ?? [];
      final table = rawTable.map((f) {
        final m = Map<String, dynamic>.from(f as Map);
        return MatchFeature(
          featureName: m['featureName'] as String? ?? '',
          pet1Value: m['pet1Value'] as String? ?? '',
          pet2Value: m['pet2Value'] as String? ?? '',
          status: m['status'] as String? ?? 'CANNOT_DETERMINE',
        );
      }).toList();

      setState(() {
        _result = _MatchResult(
          confidence: (data['confidence'] as num?)?.toInt() ?? 0,
          reason: data['reason'] as String? ?? '',
          comparisonTable: table,
        );
        _state = _CompareState.result;
      });
      _resultController.forward(from: 0);
    } catch (e) {
      if (!mounted) return;
      // _result stays null → _buildResultState shows _buildErrorState
      setState(() {
        _errorMessage = callableErrorMessage(e,
            fallback: 'לא ניתן היה להשוות את התמונות. נסה שוב.');
        _state = _CompareState.result;
      });
    }
  }

  Color get _confidenceColor {
    final c = _result?.confidence ?? 0;
    if (c >= 80) return AppColors.success;
    if (c >= 60) return AppColors.warning;
    return AppColors.error;
  }

  @override
  Widget build(BuildContext context) {
    return Directionality(
      textDirection: TextDirection.rtl,
      child: Scaffold(
        backgroundColor: AppColors.surface,
        appBar: AppBar(
          backgroundColor: Colors.white,
          elevation: 0,
          surfaceTintColor: Colors.transparent,
          centerTitle: true,
          title: const Text(
            'השוואת AI',
            style: TextStyle(fontWeight: FontWeight.w900, fontSize: 17),
          ),
          leading: IconButton(
            icon: const Icon(Icons.close_rounded),
            onPressed: () => context.pop(),
          ),
        ),
        body: SingleChildScrollView(
          padding: const EdgeInsets.all(20),
          child: Column(
            children: [
              _buildImagePair(),
              const SizedBox(height: 24),
              if (_state == _CompareState.idle) _buildIdleState(),
              if (_state == _CompareState.loading) _buildLoadingState(),
              if (_state == _CompareState.result) _buildResultState(),
            ],
          ),
        ),
      ),
    );
  }

  Widget _buildImagePair() {
    return Row(
      children: [
        Expanded(child: _PetImageCard(post: widget.post1, label: 'דיווח ראשון')),
        Padding(
          padding: const EdgeInsets.symmetric(horizontal: 12),
          child: Container(
            width: 36,
            height: 36,
            decoration: BoxDecoration(
              color: AppColors.smartBlue.withValues(alpha: 0.1),
              shape: BoxShape.circle,
            ),
            child: const Icon(Icons.compare_arrows_rounded,
                color: AppColors.smartBlue, size: 20),
          ),
        ),
        Expanded(child: _PetImageCard(post: widget.post2, label: 'דיווח שני')),
      ],
    );
  }

  Widget _buildIdleState() {
    return Column(
      children: [
        Container(
          padding: const EdgeInsets.all(20),
          decoration: BoxDecoration(
            color: Colors.white,
            borderRadius: BorderRadius.circular(20),
            boxShadow: [
              BoxShadow(
                  color: Colors.black.withValues(alpha: 0.06),
                  blurRadius: 12,
                  offset: const Offset(0, 3)),
            ],
          ),
          child: Column(
            children: [
              Container(
                width: 64,
                height: 64,
                decoration: BoxDecoration(
                  gradient: const LinearGradient(
                    colors: [AppColors.smartBlue, AppColors.regalNavy],
                    begin: Alignment.topLeft,
                    end: Alignment.bottomRight,
                  ),
                  borderRadius: BorderRadius.circular(20),
                ),
                child: const Icon(Icons.auto_awesome_rounded,
                    color: Colors.white, size: 30),
              ),
              const SizedBox(height: 16),
              const Text(
                'השוואה חכמה עם Gemini AI',
                style: TextStyle(
                    fontWeight: FontWeight.w900,
                    fontSize: 16,
                    color: AppColors.onSurface),
              ),
              const SizedBox(height: 8),
              const Text(
                'ה-AI יבדוק גזע, צבע, סימנים מיוחדים וכל מאפיין ייחודי של שתי החיות',
                textAlign: TextAlign.center,
                style: TextStyle(fontSize: 13, color: AppColors.textMuted),
              ),
            ],
          ),
        ),
        const SizedBox(height: 20),
        SizedBox(
          width: double.infinity,
          height: 54,
          child: ElevatedButton.icon(
            onPressed: _runCompare,
            icon: const Icon(Icons.auto_awesome_rounded, size: 20),
            label: const Text(
              'הפעל השוואת AI',
              style: TextStyle(fontWeight: FontWeight.w900, fontSize: 16),
            ),
            style: ElevatedButton.styleFrom(
              backgroundColor: AppColors.smartBlue,
              foregroundColor: Colors.white,
              elevation: 0,
              shape: RoundedRectangleBorder(
                  borderRadius: BorderRadius.circular(16)),
            ),
          ),
        ),
      ],
    );
  }

  Widget _buildLoadingState() {
    return Container(
      padding: const EdgeInsets.symmetric(vertical: 40, horizontal: 20),
      decoration: BoxDecoration(
        color: Colors.white,
        borderRadius: BorderRadius.circular(20),
        boxShadow: [
          BoxShadow(
              color: Colors.black.withValues(alpha: 0.06),
              blurRadius: 12,
              offset: const Offset(0, 3)),
        ],
      ),
      child: Column(
        children: [
          AnimatedBuilder(
            animation: _pulseController,
            builder: (_, __) => Transform.scale(
              scale: 0.9 + _pulseController.value * 0.15,
              child: Container(
                width: 72,
                height: 72,
                decoration: BoxDecoration(
                  gradient: LinearGradient(
                    colors: [
                      AppColors.smartBlue
                          .withValues(alpha: 0.7 + _pulseController.value * 0.3),
                      AppColors.regalNavy,
                    ],
                    begin: Alignment.topLeft,
                    end: Alignment.bottomRight,
                  ),
                  borderRadius: BorderRadius.circular(22),
                  boxShadow: [
                    BoxShadow(
                      color: AppColors.smartBlue.withValues(
                          alpha: 0.3 + _pulseController.value * 0.25),
                      blurRadius: 20,
                      spreadRadius: 2,
                    ),
                  ],
                ),
                child: const Icon(Icons.auto_awesome_rounded,
                    color: Colors.white, size: 34),
              ),
            ),
          ),
          const SizedBox(height: 20),
          const Text(
            'Gemini מנתח את התמונות...',
            style: TextStyle(
                fontWeight: FontWeight.w800,
                fontSize: 16,
                color: AppColors.onSurface),
          ),
          const SizedBox(height: 8),
          const Text(
            'בודק גזע, צבע, סימנים מיוחדים ומאפיינים ייחודיים',
            textAlign: TextAlign.center,
            style: TextStyle(fontSize: 13, color: AppColors.textMuted),
          ),
          const SizedBox(height: 24),
          _AnimatedDots(),
        ],
      ),
    );
  }

  Widget _buildResultState() {
    if (_result == null) {
      return _buildErrorState();
    }

    final isMatch = _result!.isMatch; // confidence >= 50, mirrors MATCH_THRESHOLD in functions/index.js

    return FadeTransition(
      opacity: _fadeAnim,
      child: Column(
        children: [
          // Main result card
          Container(
            width: double.infinity,
            padding: const EdgeInsets.all(24),
            decoration: BoxDecoration(
              color: Colors.white,
              borderRadius: BorderRadius.circular(20),
              boxShadow: [
                BoxShadow(
                    color: Colors.black.withValues(alpha: 0.06),
                    blurRadius: 12,
                    offset: const Offset(0, 3)),
              ],
            ),
            child: Column(
              children: [
                // Match/No-match icon
                AnimatedBuilder(
                  animation: _confidenceAnim,
                  builder: (_, __) => Transform.scale(
                    scale: _confidenceAnim.value,
                    child: Container(
                      width: 72,
                      height: 72,
                      decoration: BoxDecoration(
                        color: isMatch
                            ? AppColors.success.withValues(alpha: 0.12)
                            : AppColors.error.withValues(alpha: 0.12),
                        shape: BoxShape.circle,
                      ),
                      child: Icon(
                        isMatch
                            ? Icons.check_circle_rounded
                            : Icons.cancel_rounded,
                        color: isMatch
                            ? AppColors.success
                            : AppColors.error,
                        size: 42,
                      ),
                    ),
                  ),
                ),
                const SizedBox(height: 16),
                Text(
                  isMatch ? 'נמצאה התאמה!' : 'לא נמצאה התאמה',
                  style: TextStyle(
                      fontWeight: FontWeight.w900,
                      fontSize: 20,
                      color: isMatch
                          ? AppColors.success
                          : AppColors.error),
                ),
                const SizedBox(height: 20),

                // Confidence / mismatch meter
                _ConfidenceMeter(
                  confidence: _result!.confidence,
                  isMatch: isMatch,
                  animation: _confidenceAnim,
                  color: _confidenceColor,
                ),
                _buildComparisonTable(_result!.comparisonTable),

                // Reason
                if (_result!.reason.isNotEmpty) ...[
                  Container(
                    width: double.infinity,
                    padding: const EdgeInsets.all(14),
                    decoration: BoxDecoration(
                      color: AppColors.surface,
                      borderRadius: BorderRadius.circular(14),
                    ),
                    child: Text(
                      _result!.reason,
                      textAlign: TextAlign.center,
                      style: const TextStyle(
                          fontSize: 14,
                          height: 1.6,
                          color: AppColors.textSecondary),
                    ),
                  ),
                ],
              ],
            ),
          ),
          const SizedBox(height: 16),

          // Try again button
          SizedBox(
            width: double.infinity,
            height: 48,
            child: OutlinedButton.icon(
              onPressed: () {
                setState(() => _state = _CompareState.idle);
                _result = null;
              },
              icon: const Icon(Icons.refresh_rounded, size: 18),
              label: const Text('השווה שוב',
                  style: TextStyle(fontWeight: FontWeight.w800)),
              style: OutlinedButton.styleFrom(
                foregroundColor: AppColors.smartBlue,
                side: const BorderSide(color: AppColors.smartBlue),
                shape: RoundedRectangleBorder(
                    borderRadius: BorderRadius.circular(14)),
              ),
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildComparisonTable(List<MatchFeature> features) {
    if (features.isEmpty) return const SizedBox.shrink();

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        const SizedBox(height: 12),
        const Row(
          children: [
            Icon(Icons.list_alt_rounded, color: AppColors.smartBlue, size: 18),
            SizedBox(width: 8),
            Text(
              'השוואת מאפיינים',
              style: TextStyle(
                fontWeight: FontWeight.w900,
                fontSize: 15,
                color: AppColors.onSurface,
              ),
            ),
          ],
        ),
        const SizedBox(height: 12),
        Container(
          decoration: BoxDecoration(
            color: Colors.white,
            borderRadius: BorderRadius.circular(16),
            border: Border.all(color: AppColors.border),
          ),
          child: ClipRRect(
            borderRadius: BorderRadius.circular(16),
            child: Table(
              columnWidths: const {
                0: FlexColumnWidth(1.2), // Feature Name
                1: FlexColumnWidth(1.4), // Pet 1
                2: FlexColumnWidth(1.4), // Pet 2
                3: FixedColumnWidth(48),  // Status Badge
              },
              defaultVerticalAlignment: TableCellVerticalAlignment.middle,
              children: [
                // Header
                TableRow(
                  decoration: const BoxDecoration(
                    color: AppColors.surface,
                  ),
                  children: [
                    _tableHeaderCell('מאפיין'),
                    _tableHeaderCell('דיווח א׳'),
                    _tableHeaderCell('דיווח ב׳'),
                    _tableHeaderCell('התאמה'),
                  ],
                ),
                // Rows
                ...features.map((f) {
                  return TableRow(
                    decoration: const BoxDecoration(
                      border: Border(bottom: BorderSide(color: AppColors.border)),
                    ),
                    children: [
                      _tableBodyCell(f.featureName, isBold: true),
                      _tableBodyCell(f.pet1Value),
                      _tableBodyCell(f.pet2Value),
                      _tableStatusCell(f.status),
                    ],
                  );
                }),
              ],
            ),
          ),
        ),
        const SizedBox(height: 16),
      ],
    );
  }

  Widget _tableHeaderCell(String text) {
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 12),
      child: Text(
        text,
        style: const TextStyle(
          fontWeight: FontWeight.w800,
          fontSize: 12,
          color: AppColors.textMuted,
        ),
      ),
    );
  }

  Widget _tableBodyCell(String text, {bool isBold = false}) {
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 12),
      child: Text(
        text,
        style: TextStyle(
          fontWeight: isBold ? FontWeight.w800 : FontWeight.w500,
          fontSize: 12,
          color: isBold ? AppColors.onSurface : AppColors.textSecondary,
        ),
      ),
    );
  }

  Widget _tableStatusCell(String status) {
    IconData icon;
    Color color;
    switch (status) {
      case 'MATCH':
        icon = Icons.check_circle_rounded;
        color = AppColors.success;
        break;
      case 'MISMATCH':
        icon = Icons.cancel_rounded;
        color = AppColors.error;
        break;
      default:
        icon = Icons.remove_circle_rounded;
        color = Colors.grey;
    }
    return Center(
      child: Padding(
        padding: const EdgeInsets.symmetric(vertical: 12),
        child: Icon(icon, color: color, size: 18),
      ),
    );
  }

  Widget _buildErrorState() {
    return Container(
      padding: const EdgeInsets.all(24),
      decoration: BoxDecoration(
        color: Colors.white,
        borderRadius: BorderRadius.circular(20),
      ),
      child: Column(
        children: [
          const Icon(Icons.error_outline_rounded,
              color: AppColors.error, size: 48),
          const SizedBox(height: 12),
          const Text(
            'שגיאה בהשוואה',
            style: TextStyle(fontWeight: FontWeight.w800, fontSize: 16),
          ),
          const SizedBox(height: 8),
          Text(
            _errorMessage ?? 'לא ניתן היה להשוות את התמונות. נסה שוב.',
            textAlign: TextAlign.center,
            style: const TextStyle(color: AppColors.textMuted),
          ),
          const SizedBox(height: 16),
          TextButton(
            onPressed: () => setState(() => _state = _CompareState.idle),
            child: const Text('נסה שוב'),
          ),
        ],
      ),
    );
  }
}

class _PetImageCard extends StatelessWidget {
  final LostFoundPost post;
  final String label;
  const _PetImageCard({required this.post, required this.label});

  @override
  Widget build(BuildContext context) {
    final isLost = post.type == LostFoundType.lost;
    final accent =
        isLost ? AppColors.error : AppColors.blueSlate;

    return Column(
      children: [
        ClipRRect(
          borderRadius: BorderRadius.circular(16),
          child: CachedNetworkImage(
            imageUrl: post.imageUrl,
            height: 150,
            width: double.infinity,
            fit: BoxFit.cover,
            placeholder: (_, __) => Container(
              height: 150,
              color: AppColors.surface,
              child: const Icon(Icons.pets_rounded,
                  color: Colors.grey, size: 36),
            ),
            errorWidget: (_, __, ___) => Container(
              height: 150,
              color: AppColors.surface,
              child: const Icon(Icons.pets_rounded,
                  color: Colors.grey, size: 36),
            ),
          ),
        ),
        const SizedBox(height: 8),
        Container(
          padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
          decoration: BoxDecoration(
            color: accent.withValues(alpha: 0.12),
            borderRadius: BorderRadius.circular(8),
          ),
          child: Text(
            isLost ? 'אבוד' : 'נמצא',
            style: TextStyle(
                fontSize: 11, fontWeight: FontWeight.w800, color: accent),
          ),
        ),
        const SizedBox(height: 2),
        Text(
          post.petName.isNotEmpty ? post.petName : post.species,
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
          style: const TextStyle(
              fontSize: 13,
              fontWeight: FontWeight.w700,
              color: AppColors.onSurface),
        ),
      ],
    );
  }
}

class _ConfidenceMeter extends StatelessWidget {
  final int confidence;
  final bool isMatch;
  final Animation<double> animation;
  final Color color;

  const _ConfidenceMeter({
    required this.confidence,
    required this.isMatch,
    required this.animation,
    required this.color,
  });

  @override
  Widget build(BuildContext context) {
    final displayValue = isMatch ? confidence : (100 - confidence);
    final label = isMatch ? 'התאמה' : 'אי-התאמה';
    final icon = isMatch
        ? Icons.check_circle_outline_rounded
        : Icons.highlight_off_rounded;

    return Column(
      children: [
        Row(
          mainAxisAlignment: MainAxisAlignment.center,
          crossAxisAlignment: CrossAxisAlignment.center,
          children: [
            Icon(icon, color: color, size: 22),
            const SizedBox(width: 8),
            AnimatedBuilder(
              animation: animation,
              builder: (_, __) => Text(
                '${(displayValue * animation.value).round()}%',
                style: TextStyle(
                    fontSize: 40,
                    fontWeight: FontWeight.w900,
                    color: color),
              ),
            ),
            const SizedBox(width: 4),
            Padding(
              padding: const EdgeInsets.only(top: 6),
              child: Text(
                label,
                style: TextStyle(
                    fontSize: 14,
                    fontWeight: FontWeight.w700,
                    color: color),
              ),
            ),
          ],
        ),
        const SizedBox(height: 10),
        ClipRRect(
          borderRadius: BorderRadius.circular(8),
          child: AnimatedBuilder(
            animation: animation,
            builder: (_, __) => LinearProgressIndicator(
              value: (displayValue / 100) * animation.value,
              minHeight: 8,
              backgroundColor: AppColors.surface,
              valueColor: AlwaysStoppedAnimation<Color>(color),
            ),
          ),
        ),
      ],
    );
  }
}

class _AnimatedDots extends StatefulWidget {
  @override
  State<_AnimatedDots> createState() => _AnimatedDotsState();
}

class _AnimatedDotsState extends State<_AnimatedDots>
    with TickerProviderStateMixin {
  late List<AnimationController> _controllers;

  @override
  void initState() {
    super.initState();
    _controllers = List.generate(3, (i) {
      final c = AnimationController(
        vsync: this,
        duration: const Duration(milliseconds: 500),
      );
      Future.delayed(Duration(milliseconds: i * 160), () {
        if (mounted) c.repeat(reverse: true);
      });
      return c;
    });
  }

  @override
  void dispose() {
    for (final c in _controllers) {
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
          animation: _controllers[i],
          builder: (_, __) => Container(
            margin: const EdgeInsets.symmetric(horizontal: 4),
            width: 8,
            height: 8 + _controllers[i].value * 6,
            decoration: BoxDecoration(
              color: Color.lerp(
                AppColors.smartBlue.withValues(alpha: 0.3),
                AppColors.smartBlue,
                _controllers[i].value,
              ),
              borderRadius: BorderRadius.circular(4),
            ),
          ),
        );
      }),
    );
  }
}
