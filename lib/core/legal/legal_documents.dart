/// PetPal's legal documents (STORE-1).
///
/// The texts are bundled with the app (assets/legal/). They are DRAFTS until
/// reviewed by a lawyer and approved by the owner. While [isFinal] is false
/// the screens show a "draft" banner and signup records no acceptance — no
/// one is bound by an unfinished text. Once final, the version strings are
/// stored with each user's acceptance (users/{uid}/private/account), so a
/// future revision can tell who accepted which text.
class LegalDocuments {
  LegalDocuments._();

  /// Flip to true only when the owner approves the reviewed texts (and update
  /// the versions below at the same time).
  static const bool isFinal = false;

  static const String termsVersion = 'draft-2026-12-01';
  static const String privacyVersion = 'draft-2026-12-01';

  static const String termsAsset = 'assets/legal/terms_he.md';
  static const String privacyAsset = 'assets/legal/privacy_policy_he.md';

  static const String termsRoute = '/legal/terms';
  static const String privacyRoute = '/legal/privacy';
}
