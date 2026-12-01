import 'package:cloud_functions/cloud_functions.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:petpal/core/utils/callable_errors.dart';
import 'package:petpal/features/lost_and_found/domain/entities/lost_found_post.dart';
import 'package:petpal/features/lost_and_found/domain/matching_view.dart';

final _now = DateTime(2026, 12, 1, 12);

LostFoundPost _post({
  MatchingStatus status = MatchingStatus.pending,
  DateTime? lease,
  DateTime? createdAt,
  List<LostFoundMatch> matches = const [],
}) =>
    LostFoundPost(
      id: 'p1',
      reporterUid: 'u1',
      reporterName: 'דנה',
      type: LostFoundType.lost,
      petName: 'רקס',
      species: 'dog',
      breed: '',
      color: 'חום',
      description: '',
      area: 'תל אביב',
      imageUrl: 'https://example/img',
      matchingStatus: status,
      matchingLeaseExpiresAt: lease,
      createdAt: createdAt ?? _now.subtract(const Duration(seconds: 10)),
      matches: matches,
    );

const _match = LostFoundMatch(
  postId: 'p2',
  imageUrl: '',
  reporterName: '',
  confidence: 80,
  reason: 'דומה',
  features: [],
);

void main() {
  group('matchingViewFor', () {
    test('a live run (lease in the future) shows as searching', () {
      expect(
          matchingViewFor(
              _post(status: MatchingStatus.searching, lease: _now.add(const Duration(minutes: 2))), _now),
          MatchingView.searching);
    });

    test('a run whose lease ran out shows as interrupted (retry offered)', () {
      final view = matchingViewFor(
          _post(status: MatchingStatus.searching, lease: _now.subtract(const Duration(seconds: 1))), _now);
      expect(view, MatchingView.interrupted);
      expect(ownerCanRetry(view), isTrue);
    });

    test('a legacy "searching" post with no lease is interrupted after 10 minutes', () {
      expect(
          matchingViewFor(
              _post(status: MatchingStatus.searching, createdAt: _now.subtract(const Duration(minutes: 11))), _now),
          MatchingView.interrupted);
      expect(
          matchingViewFor(
              _post(status: MatchingStatus.searching, createdAt: _now.subtract(const Duration(minutes: 2))), _now),
          MatchingView.searching);
    });

    test('a fresh pending post is waiting, with no retry offered', () {
      final view = matchingViewFor(_post(), _now);
      expect(view, MatchingView.waiting);
      expect(ownerCanRetry(view), isFalse);
    });

    test('a pending post older than 3 minutes is stalled (manual retry, never automatic)', () {
      final view = matchingViewFor(
          _post(createdAt: _now.subtract(const Duration(minutes: 4))), _now);
      expect(view, MatchingView.stalled);
      expect(ownerCanRetry(view), isTrue);
    });

    test('limited, unavailable and failed each have their own view', () {
      expect(matchingViewFor(_post(status: MatchingStatus.limited), _now), MatchingView.limited);
      expect(matchingViewFor(_post(status: MatchingStatus.unavailable), _now), MatchingView.unavailable);
      expect(matchingViewFor(_post(status: MatchingStatus.failed), _now), MatchingView.failed);
    });

    test('"no matches" is shown only when a run actually finished', () {
      expect(matchingViewFor(_post(status: MatchingStatus.done), _now), MatchingView.noMatches);
      expect(matchingViewFor(_post(status: MatchingStatus.unavailable), _now), isNot(MatchingView.noMatches));
    });

    test('existing matches stay visible after a later run is interrupted or unavailable', () {
      expect(
          matchingViewFor(
              _post(status: MatchingStatus.searching, lease: _now.subtract(const Duration(minutes: 1)), matches: [_match]),
              _now),
          MatchingView.matches);
      expect(matchingViewFor(_post(status: MatchingStatus.unavailable, matches: [_match]), _now),
          MatchingView.matches);
    });

    test('the screen is told when to refresh on its own (lease end, stall time)', () {
      final lease = _now.add(const Duration(minutes: 2));
      expect(nextMatchingViewChange(_post(status: MatchingStatus.searching, lease: lease), _now), lease);
      final created = _now.subtract(const Duration(minutes: 1));
      expect(nextMatchingViewChange(_post(createdAt: created), _now), created.add(matchingStallAfter));
      expect(nextMatchingViewChange(_post(status: MatchingStatus.done), _now), isNull);
    });
  });

  group('AI unavailability messages', () {
    FirebaseFunctionsException err(String code, String reason) =>
        FirebaseFunctionsException(code: code, message: 'x', details: {'reason': reason});

    test('AI unavailable (e.g. depleted credits) is not shown as a network problem', () {
      final msg = callableErrorMessage(err('unavailable', 'ai_unavailable'));
      expect(msg, contains('AI'));
      expect(msg, isNot(contains('חיבור')));
    });

    test('a run already in progress, an unusable image and an invalid AI answer are explained', () {
      expect(callableErrorMessage(err('failed-precondition', 'matching_in_progress')), contains('כבר מתבצע'));
      expect(callableErrorMessage(err('failed-precondition', 'image_unusable')), contains('התמונה'));
      expect(callableErrorMessage(err('internal', 'ai_invalid_response')), contains('תשובה תקינה'));
    });
  });
}
