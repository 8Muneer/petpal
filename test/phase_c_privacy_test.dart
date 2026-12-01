import 'dart:io';

import 'package:cloud_functions/cloud_functions.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:petpal/core/legal/legal_document_screen.dart';
import 'package:petpal/core/legal/legal_documents.dart';
import 'package:petpal/core/legal/legal_markdown.dart';
import 'package:petpal/core/utils/callable_errors.dart';
import 'package:petpal/features/profile/data/models/profile_model.dart';
import 'package:petpal/features/profile/data/profile_fields.dart';
import 'package:petpal/features/profile/presentation/screens/privacy_screen.dart';

class _StringBundle extends CachingAssetBundle {
  _StringBundle(this.text);
  final String text;
  @override
  Future<ByteData> load(String key) async =>
      ByteData.sublistView(Uint8List.fromList(text.codeUnits));
  @override
  Future<String> loadString(String key, {bool cache = true}) async => text;
}

void main() {
  group('SEC-1 profile split', () {
    test('private fields go to the private document, the rest stays public', () {
      final parts = splitProfileUpdate({
        'name': 'דנה',
        'bio': 'אוהבת כלבים',
        'phone': '050-0000000',
        'location': 'חיפה',
        'email': 'a@example.com',
        'fcmTokens': ['t'],
        'showPhone': false,
      });
      expect(parts.public.keys, unorderedEquals(['name', 'bio', 'showPhone']));
      expect(parts.private.keys,
          unorderedEquals(['phone', 'location', 'email', 'fcmTokens']));
    });

    test('clearing a private field still routes it to the private document', () {
      final parts = splitProfileUpdate({'phone': null, 'photoUrl': null});
      expect(parts.private, {'phone': null});
      expect(parts.public, {'photoUrl': null});
    });

    test('the private field list matches the Firestore rules', () {
      // firestore.rules privateUserFields()
      expect(privateProfileFields, {'email', 'phone', 'location', 'fcmTokens'});
    });

    test('own profile reads contact details from the private document', () {
      final doc = (id: 'u1', data: <String, dynamic>{'name': 'דנה', 'role': 'user'});
      final model = ProfileModel.fromMap(doc.id, doc.data, private: const {
        'email': 'dana@example.com',
        'phone': '050-1111111',
        'location': 'חיפה',
      });
      expect(model.email, 'dana@example.com');
      expect(model.phone, '050-1111111');
      expect(model.location, 'חיפה');
    });

    test('an unmigrated profile falls back to legacy public fields', () {
      final doc = (id: 'u1', data: <String, dynamic>{
        'name': 'דנה',
        'email': 'old@example.com',
        'phone': '050-2222222',
      });
      final model = ProfileModel.fromMap(doc.id, doc.data);
      expect(model.email, 'old@example.com');
      expect(model.phone, '050-2222222');
    });

    test('private values win over stale public copies', () {
      final doc = (id: 'u1', data: <String, dynamic>{'name': 'x', 'phone': 'old'});
      final model = ProfileModel.fromMap(doc.id, doc.data, private: const {'phone': 'new'});
      expect(model.phone, 'new');
    });

    test('someone else\'s migrated profile has no contact details', () {
      final model = ProfileModel.fromMap('u2', const {'name': 'x'});
      expect(model.email, '');
      expect(model.phone, isNull);
      expect(model.location, isNull);
    });
  });

  group('PRIV-1 deletion messages', () {
    FirebaseFunctionsException err(String code, String reason) =>
        FirebaseFunctionsException(
            code: code, message: 'm', details: {'reason': reason});

    test('each server reason has its own Hebrew message', () {
      final reauth =
          callableErrorMessage(err('failed-precondition', 'reauth_required'));
      final lastAdmin =
          callableErrorMessage(err('failed-precondition', 'last_admin'));
      final incomplete =
          callableErrorMessage(err('internal', 'deletion_incomplete'));
      expect({reauth, lastAdmin, incomplete}.length, 3);
      expect(reauth, contains('סיסמה'));
      expect(lastAdmin, contains('מנהל'));
      expect(incomplete, contains('נסה/י שוב'));
      final running = callableErrorMessage(err('failed-precondition', 'deletion_in_progress'));
      expect({reauth, lastAdmin, incomplete, running}.length, 4);
    });

    test('quota refusal on deletion reads as a limit, not a crash', () {
      expect(
          callableErrorMessage(err('resource-exhausted', 'user_burst')),
          contains('דקה'));
    });
  });

  group('STORE-1 legal documents', () {
    test('parser handles headings, bullets, paragraphs and bold', () {
      final blocks = parseLegalMarkdown('''
# כותרת

**טיוטה** לבדיקה

## סעיף
### תת-סעיף
- פריט **חשוב** כאן
שורה ראשונה
שורה שנייה
''');
      expect(blocks.map((b) => b.type).toList(), [
        LegalBlockType.title,
        LegalBlockType.paragraph,
        LegalBlockType.heading,
        LegalBlockType.subheading,
        LegalBlockType.bullet,
        LegalBlockType.paragraph,
      ]);
      expect(blocks[1].spans.first.bold, isTrue);
      expect(blocks[1].spans.first.text, 'טיוטה');
      expect(blocks[4].spans.map((s) => s.bold).toList(), [false, true, false]);
      expect(blocks[5].plainText, 'שורה ראשונה שורה שנייה');
    });

    test('an unmatched bold marker does not swallow text', () {
      final spans = parseLegalSpans('a **b');
      expect(spans.map((s) => s.text).join(), 'a b');
      expect(spans.every((s) => !s.bold), isTrue);
    });

    test('routes and versions are defined', () {
      expect(LegalDocuments.termsRoute, '/legal/terms');
      expect(LegalDocuments.privacyRoute, '/legal/privacy');
      expect(LegalDocuments.termsVersion, isNotEmpty);
      expect(LegalDocuments.privacyVersion, isNotEmpty);
    });

    testWidgets('legal screen renders the bundled text', (tester) async {
      await tester.pumpWidget(MaterialApp(
        home: LegalDocumentScreen(
          title: 'מדיניות פרטיות',
          assetPath: LegalDocuments.privacyAsset,
          bundle: _StringBundle('# מסמך\n\n## סעיף א\n- פריט'),
        ),
      ));
      await tester.pumpAndSettle();
      expect(find.text('מדיניות פרטיות'), findsOneWidget);
      expect(find.textContaining('סעיף א'), findsOneWidget);
      expect(find.textContaining('פריט'), findsOneWidget);
    });
    testWidgets('drafts carry a visible "not in force" banner; final texts do not', (tester) async {
      Future<void> show(bool isDraft) => tester.pumpWidget(MaterialApp(
            home: LegalDocumentScreen(
              title: 't',
              assetPath: 'x',
              isDraft: isDraft,
              bundle: _StringBundle('# a'),
            ),
          ));
      await show(true);
      await tester.pumpAndSettle();
      expect(find.textContaining('טרם נכנס לתוקף'), findsOneWidget);
      await show(false);
      await tester.pumpAndSettle();
      expect(find.textContaining('טרם נכנס לתוקף'), findsNothing);
    });

    test('drafts are not final, so signup records no acceptance', () {
      expect(LegalDocuments.isFinal, isFalse);
    });

    test('bundled drafts are marked, parse, and invent no age or jurisdiction', () {
      for (final path in [LegalDocuments.privacyAsset, LegalDocuments.termsAsset]) {
        final text = File(path).readAsStringSync();
        expect(text, contains('טיוטה'), reason: path);
        expect(text, contains('אינו בתוקף'), reason: path);
        expect(text, isNot(contains('[[18]]')), reason: path);
        expect(text, isNot(contains('הדין הישראלי')), reason: path);
        expect(parseLegalMarkdown(text).length, greaterThan(10), reason: path);
      }
    });
  });

  group('SEC-1 privacy screen', () {
    testWidgets('explains contact details are private; no ineffective switches', (tester) async {
      await tester.pumpWidget(const ProviderScope(child: MaterialApp(home: PrivacyScreen())));
      await tester.pumpAndSettle();
      expect(find.byType(Switch), findsNothing);
      expect(find.text('פרטי'), findsNWidgets(3));
      expect(find.textContaining('אינם מוצגים למשתמשים אחרים'), findsOneWidget);
    });
  });
}
