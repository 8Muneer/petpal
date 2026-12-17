import 'package:flutter/material.dart';
import 'package:firebase_auth/firebase_auth.dart';
import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import 'package:petpal/core/constants/app_constants.dart';
import 'package:petpal/core/providers/firebase_providers.dart';
import 'package:petpal/features/auth/presentation/screens/onboarding_screen.dart';
import 'package:petpal/features/home/presentation/screens/user_home_screen.dart';
import 'package:petpal/features/home/presentation/screens/service_provider_home_screen.dart';
import 'package:petpal/features/admin/presentation/screens/admin_hub_screen.dart';
import 'package:petpal/core/trust/account_restriction.dart';
import 'package:petpal/core/trust/email_verification.dart';
import 'package:petpal/features/trust/presentation/email_verification_banner.dart';
import 'package:petpal/features/trust/presentation/restricted_account_screen.dart';

class AuthGate extends ConsumerStatefulWidget {
  const AuthGate({super.key});

  @override
  ConsumerState<AuthGate> createState() => _AuthGateState();
}

class _AuthGateState extends ConsumerState<AuthGate> {
  // One live profile stream per signed-in UID (not re-created on rebuilds).
  // Phase D: the profile is watched, not read once, so a suspension or ban
  // takes the user to the restricted screen immediately, and lifting it
  // brings the app back — without signing out.
  String? _cachedUid;
  Stream<DocumentSnapshot<Map<String, dynamic>>>? _profileStream;
  // Tracks UIDs that have already had their FCM token registered this session.
  final Set<String> _tokenRegisteredUids = {};
  // UIDs whose admin token was refreshed this session (see below).
  final Set<String> _adminTokenRefreshed = {};
  // The email-verification banner was closed for this UID this session.
  final Set<String> _bannerDismissed = {};

  Stream<DocumentSnapshot<Map<String, dynamic>>> _profileFor(String uid) {
    if (_cachedUid != uid || _profileStream == null) {
      _cachedUid = uid;
      _profileStream = FirebaseFirestore.instance
          .collection(AppConstants.usersCollection)
          .doc(uid)
          .snapshots();
    }
    return _profileStream!;
  }

  static String? _roleOf(Map<String, dynamic>? data) {
    if (data == null) return null;
    final role = (data['role'] ?? data['userType'])?.toString().trim();
    return (role == null || role.isEmpty) ? null : role;
  }

  @override
  Widget build(BuildContext context) {
    // Deregister FCM token on sign-out (catches all sign-out paths).
    ref.listen<AsyncValue<User?>>(authStateChangesProvider, (prev, next) {
      final prevUid = prev?.asData?.value?.uid;
      final nextUid = next.asData?.value?.uid;
      if (prevUid != null && nextUid == null) {
        // Clear the registration marker too — otherwise signing back in as
        // the same uid within this app session (this State object stays
        // alive across the sign-out/sign-in) would skip registerToken below,
        // since the uid would still be in this set from before the token was
        // deregistered. No push notifications until the next app restart.
        _tokenRegisteredUids.remove(prevUid);
        _adminTokenRefreshed.remove(prevUid);
        ref.read(notificationServiceProvider).deregisterToken(prevUid);
      }
    });

    // userChanges (not authStateChanges): also fires after user.reload(), so
    // the email-verification banner goes away as soon as it's verified.
    return StreamBuilder<User?>(
      stream: FirebaseAuth.instance.userChanges(),
      builder: (context, snapshot) {
        if (snapshot.connectionState == ConnectionState.waiting) {
          return const Scaffold(
            body: Center(child: CircularProgressIndicator()),
          );
        }

        final user = snapshot.data;
        if (user == null) return const OnboardingScreen();

        return StreamBuilder<DocumentSnapshot<Map<String, dynamic>>>(
          stream: _profileFor(user.uid),
          builder: (context, profileSnap) {
            // Surface Firestore errors instead of silently defaulting to pet owner.
            if (profileSnap.hasError) {
              return Scaffold(
                body: Center(
                  child: Column(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      const Text('לא ניתן לטעון את הפרופיל'),
                      const SizedBox(height: 12),
                      TextButton(
                        onPressed: () => setState(() {
                          _cachedUid = null;
                          _profileStream = null;
                        }),
                        child: const Text('נסה שוב'),
                      ),
                    ],
                  ),
                ),
              );
            }
            if (!profileSnap.hasData) {
              return const Scaffold(
                body: Center(child: CircularProgressIndicator()),
              );
            }

            final data = profileSnap.data!.data();
            final role = (_roleOf(data) ?? '').toLowerCase();

            // setUserRole (functions/index.js) sets the 'admin' role both on
            // the Firestore user doc and as a custom claim on the Auth token,
            // but an already-signed-in client keeps whatever token it cached
            // at login. Storage rules for poi_images check the claim, so the
            // token is refreshed once per uid before the admin reaches a
            // Storage-writing screen.
            if (role == 'admin' && _adminTokenRefreshed.add(user.uid)) {
              user.getIdToken(true).catchError((_) => null);
            }

            // Register FCM token once per UID (non-blocking).
            if (!_tokenRegisteredUids.contains(user.uid)) {
              _tokenRegisteredUids.add(user.uid);
              WidgetsBinding.instance.addPostFrameCallback((_) {
                ref.read(notificationServiceProvider).registerToken(user.uid);
              });
            }

            // SAFE-1: suspended or banned (admins can't be restricted).
            final restriction = role == 'admin' ? null : AccountRestriction.fromProfile(data);
            if (restriction != null) {
              return RestrictedAccountScreen(restriction: restriction);
            }

            final Widget home;
            if (role == 'admin') {
              home = const AdminHubScreen();
            } else if (role == 'serviceprovider' ||
                role == 'service_provider' ||
                role == 'provider') {
              home = const ServiceProviderHomeScreen();
            } else {
              home = const UserHomeScreen();
            }

            // AUTH-1: a banner while the email isn't verified. The tree shape
            // is the same with or without it, so the home screen keeps its
            // state when the banner appears or goes away.
            final showBanner = needsEmailVerification(user, data) && !_bannerDismissed.contains(user.uid);
            return Column(
              children: [
                EmailVerificationBanner(
                  visible: showBanner,
                  onDismissed: () => setState(() => _bannerDismissed.add(user.uid)),
                ),
                Expanded(
                  child: MediaQuery.removePadding(
                    context: context,
                    removeTop: showBanner,
                    child: home,
                  ),
                ),
              ],
            );
          },
        );
      },
    );
  }
}
