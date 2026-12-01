/// A minimal Markdown subset for the bundled legal texts: `#`/`##`/`###`
/// headings, `- ` bullets, paragraphs and `**bold**` spans. Kept in-house so
/// the legal screens need no extra package.
enum LegalBlockType { title, heading, subheading, bullet, paragraph }

class LegalSpan {
  final String text;
  final bool bold;
  const LegalSpan(this.text, {this.bold = false});
}

class LegalBlock {
  final LegalBlockType type;
  final List<LegalSpan> spans;
  const LegalBlock(this.type, this.spans);

  String get plainText => spans.map((s) => s.text).join();
}

List<LegalSpan> parseLegalSpans(String text) {
  final spans = <LegalSpan>[];
  final parts = text.split('**');
  for (var i = 0; i < parts.length; i++) {
    if (parts[i].isEmpty) continue;
    // Odd segments sit between a pair of ** markers. An unmatched trailing
    // marker leaves an odd segment at the end, rendered as plain text.
    final closed = i.isOdd && i < parts.length - 1;
    spans.add(LegalSpan(parts[i], bold: closed));
  }
  return spans;
}

List<LegalBlock> parseLegalMarkdown(String source) {
  final blocks = <LegalBlock>[];
  final paragraph = <String>[];

  void flush() {
    if (paragraph.isEmpty) return;
    blocks.add(LegalBlock(
        LegalBlockType.paragraph, parseLegalSpans(paragraph.join(' '))));
    paragraph.clear();
  }

  for (final raw in source.split(RegExp(r'\r?\n'))) {
    final line = raw.trim();
    if (line.isEmpty) {
      flush();
      continue;
    }
    LegalBlockType? type;
    String text = line;
    if (line.startsWith('### ')) {
      type = LegalBlockType.subheading;
      text = line.substring(4);
    } else if (line.startsWith('## ')) {
      type = LegalBlockType.heading;
      text = line.substring(3);
    } else if (line.startsWith('# ')) {
      type = LegalBlockType.title;
      text = line.substring(2);
    } else if (line.startsWith('- ') || line.startsWith('* ')) {
      type = LegalBlockType.bullet;
      text = line.substring(2);
    }
    if (type == null) {
      paragraph.add(line);
    } else {
      flush();
      blocks.add(LegalBlock(type, parseLegalSpans(text.trim())));
    }
  }
  flush();
  return blocks;
}
