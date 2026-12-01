import 'package:petpal/features/lost_and_found/domain/entities/lost_found_post.dart';

/// What the AI matching section of a Lost & Found post should show.
enum MatchingView {
  /// The server is running a match right now.
  searching,

  /// A run started but stopped without finishing (its lease ran out).
  interrupted,

  /// Just published — the automatic match hasn't started yet.
  waiting,

  /// Still pending well after publishing — the automatic match never started.
  stalled,

  /// The reporter's daily automatic AI runs are used up.
  limited,

  /// The AI service couldn't be used (credits, configuration, outage).
  unavailable,

  /// The run ended with an error (image unusable, no valid AI answer).
  failed,

  /// The run finished and found no candidates above the threshold.
  noMatches,

  /// Matches to show.
  matches,
}

/// After this long a `pending` post is shown as stalled (retry offered).
const Duration matchingStallAfter = Duration(minutes: 3);

/// Legacy `searching` posts have no lease; after this long they count as interrupted.
const Duration legacySearchingTimeout = Duration(minutes: 10);

/// Decides the matching view from the server state alone. Never triggers any
/// work: retries are always an explicit owner action.
MatchingView matchingViewFor(LostFoundPost post, DateTime now) {
  if (post.matchingStatus == MatchingStatus.searching) {
    final lease = post.matchingLeaseExpiresAt;
    final alive = lease != null
        ? lease.isAfter(now)
        : post.createdAt == null ||
            now.difference(post.createdAt!) < legacySearchingTimeout;
    if (alive) return MatchingView.searching;
    return post.matches.isNotEmpty ? MatchingView.matches : MatchingView.interrupted;
  }
  if (post.matches.isNotEmpty) return MatchingView.matches;
  switch (post.matchingStatus) {
    case MatchingStatus.done:
      return MatchingView.noMatches;
    case MatchingStatus.limited:
      return MatchingView.limited;
    case MatchingStatus.unavailable:
      return MatchingView.unavailable;
    case MatchingStatus.failed:
      return MatchingView.failed;
    case MatchingStatus.pending:
      final created = post.createdAt;
      return created != null && now.difference(created) >= matchingStallAfter
          ? MatchingView.stalled
          : MatchingView.waiting;
    case MatchingStatus.searching:
      return MatchingView.searching; // handled above
  }
}

/// When [matchingViewFor] will next change on its own (a lease running out,
/// a pending post becoming stalled), so the screen can refresh then without
/// polling. Null if nothing is scheduled to change.
DateTime? nextMatchingViewChange(LostFoundPost post, DateTime now) {
  DateTime? at;
  if (post.matchingStatus == MatchingStatus.searching) {
    at = post.matchingLeaseExpiresAt ?? post.createdAt?.add(legacySearchingTimeout);
  } else if (post.matchingStatus == MatchingStatus.pending && post.matches.isEmpty) {
    at = post.createdAt?.add(matchingStallAfter);
  }
  return at != null && at.isAfter(now) ? at : null;
}

/// Views where the owner may start a new run by hand.
bool ownerCanRetry(MatchingView view) => const {
      MatchingView.interrupted,
      MatchingView.stalled,
      MatchingView.limited,
      MatchingView.unavailable,
      MatchingView.failed,
      MatchingView.noMatches,
      MatchingView.matches,
    }.contains(view);
