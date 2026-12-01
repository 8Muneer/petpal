/// SEC-1: which profile fields are private account details.
///
/// Private fields live in users/{uid}/private/account, readable only by the
/// owner and admins; everything else is the public profile in users/{uid}.
const Set<String> privateProfileFields = {'email', 'phone', 'location', 'fcmTokens'};

/// Splits a profile update into its public and private parts.
({Map<String, dynamic> public, Map<String, dynamic> private}) splitProfileUpdate(
    Map<String, dynamic> data) {
  final public = <String, dynamic>{};
  final private = <String, dynamic>{};
  data.forEach((key, value) {
    (privateProfileFields.contains(key) ? private : public)[key] = value;
  });
  return (public: public, private: private);
}
