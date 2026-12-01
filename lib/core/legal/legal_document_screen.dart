import 'package:flutter/material.dart';
import 'package:go_router/go_router.dart';
import 'package:petpal/core/legal/legal_documents.dart';
import 'package:petpal/core/legal/legal_markdown.dart';
import 'package:petpal/core/theme/app_theme.dart';

/// Shows a bundled legal document (terms of use / privacy policy). Reachable
/// signed out as well, from signup.
class LegalDocumentScreen extends StatelessWidget {
  final String title;
  final String assetPath;
  final AssetBundle? bundle;
  final bool isDraft;

  const LegalDocumentScreen({
    super.key,
    required this.title,
    required this.assetPath,
    this.bundle,
    this.isDraft = !LegalDocuments.isFinal,
  });

  @override
  Widget build(BuildContext context) {
    final source = (bundle ?? DefaultAssetBundle.of(context)).loadString(assetPath);
    return Directionality(
      textDirection: TextDirection.rtl,
      child: Scaffold(
        backgroundColor: AppColors.background,
        appBar: AppBar(
          backgroundColor: AppColors.background,
          surfaceTintColor: Colors.transparent,
          elevation: 0,
          title: Text(title,
              style: const TextStyle(
                  fontWeight: FontWeight.w900, color: AppColors.textPrimary)),
          leading: IconButton(
            icon: const Icon(Icons.arrow_forward_rounded),
            onPressed: () =>
                context.canPop() ? context.pop() : context.go('/'),
          ),
        ),
        body: FutureBuilder<String>(
          future: source,
          builder: (context, snapshot) {
            if (snapshot.hasError) {
              return const Center(child: Text('לא ניתן לטעון את המסמך'));
            }
            if (!snapshot.hasData) {
              return const Center(child: CircularProgressIndicator());
            }
            final blocks = parseLegalMarkdown(snapshot.data!);
            final offset = isDraft ? 1 : 0;
            return SafeArea(
              child: ListView.builder(
                padding: const EdgeInsets.fromLTRB(20, 8, 20, 32),
                itemCount: blocks.length + offset,
                itemBuilder: (context, i) => (isDraft && i == 0)
                    ? const _DraftBanner()
                    : _LegalBlockView(blocks[i - offset]),
              ),
            );
          },
        ),
      ),
    );
  }
}

/// Shown while the texts await legal review (LegalDocuments.isFinal).
class _DraftBanner extends StatelessWidget {
  const _DraftBanner();

  @override
  Widget build(BuildContext context) {
    return Container(
      margin: const EdgeInsets.only(bottom: 8),
      padding: const EdgeInsets.all(12),
      decoration: BoxDecoration(
        borderRadius: BorderRadius.circular(14),
        color: AppColors.error.withValues(alpha: 0.08),
        border: Border.all(color: AppColors.error.withValues(alpha: 0.3)),
      ),
      child: const Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Icon(Icons.info_outline_rounded, color: AppColors.error, size: 20),
          SizedBox(width: 8),
          Expanded(
            child: Text(
              'טיוטה בבדיקה משפטית — המסמך טרם נכנס לתוקף.',
              style: TextStyle(
                  fontWeight: FontWeight.w800, color: AppColors.textPrimary),
            ),
          ),
        ],
      ),
    );
  }
}

class _LegalBlockView extends StatelessWidget {
  final LegalBlock block;
  const _LegalBlockView(this.block);

  @override
  Widget build(BuildContext context) {
    final (style, top) = switch (block.type) {
      LegalBlockType.title => (
          const TextStyle(
              fontSize: 22,
              fontWeight: FontWeight.w900,
              color: AppColors.textPrimary),
          4.0
        ),
      LegalBlockType.heading => (
          const TextStyle(
              fontSize: 17,
              fontWeight: FontWeight.w900,
              color: AppColors.textPrimary),
          20.0
        ),
      LegalBlockType.subheading => (
          const TextStyle(
              fontSize: 15,
              fontWeight: FontWeight.w800,
              color: AppColors.textPrimary),
          12.0
        ),
      _ => (
          const TextStyle(
              fontSize: 14, height: 1.55, color: AppColors.textSecondary),
          8.0
        ),
    };
    final text = Text.rich(
      TextSpan(
        style: style,
        children: [
          for (final s in block.spans)
            TextSpan(
              text: s.text,
              style: s.bold
                  ? const TextStyle(
                      fontWeight: FontWeight.w800,
                      color: AppColors.textPrimary)
                  : null,
            ),
        ],
      ),
    );
    return Padding(
      padding: EdgeInsets.only(top: top),
      child: block.type == LegalBlockType.bullet
          ? Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text('•  ', style: style),
                Expanded(child: text),
              ],
            )
          : text,
    );
  }
}
