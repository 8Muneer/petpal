import java.io.FileInputStream
import java.util.Properties

plugins {
    id("com.android.application")
    // START: FlutterFire Configuration
    id("com.google.gms.google-services")
    id("com.google.firebase.crashlytics")
    // END: FlutterFire Configuration
    id("kotlin-android")
    // The Flutter Gradle Plugin must be applied after the Android and Kotlin Gradle plugins.
    id("dev.flutter.flutter-gradle-plugin")
}

// ── Release signing (Phase E) ──────────────────────────────────────────────
// The upload key lives OUTSIDE git: android/key.properties (gitignored) points
// at a keystore file that is never committed. See RELEASING.md.
//   storeFile=/absolute/path/to/petpal-upload.jks
//   storePassword=…   keyAlias=upload   keyPassword=…
// The same four values can come from environment variables instead
// (PETPAL_UPLOAD_STORE_FILE, PETPAL_UPLOAD_STORE_PASSWORD,
// PETPAL_UPLOAD_KEY_ALIAS, PETPAL_UPLOAD_KEY_PASSWORD) for a future CI
// release job. Without them, release builds fall back to the debug key (tester
// APKs only) — unless strict mode is on (-Ppetpal.requireReleaseSigning=true
// or PETPAL_REQUIRE_RELEASE_SIGNING=true), which makes a missing key an error,
// so a store bundle can never be debug-signed by accident.
val keystoreProperties = Properties().apply {
    val f = rootProject.file("key.properties")
    if (f.exists()) FileInputStream(f).use { load(it) }
}
fun signingValue(prop: String, env: String): String? =
    (keystoreProperties.getProperty(prop) ?: System.getenv(env))?.takeIf { it.isNotBlank() }
val uploadStoreFile = signingValue("storeFile", "PETPAL_UPLOAD_STORE_FILE")
val uploadStorePassword = signingValue("storePassword", "PETPAL_UPLOAD_STORE_PASSWORD")
val uploadKeyAlias = signingValue("keyAlias", "PETPAL_UPLOAD_KEY_ALIAS")
val uploadKeyPassword = signingValue("keyPassword", "PETPAL_UPLOAD_KEY_PASSWORD")
val hasUploadKey = listOf(uploadStoreFile, uploadStorePassword, uploadKeyAlias, uploadKeyPassword).all { it != null }
val requireReleaseSigning =
    (findProperty("petpal.requireReleaseSigning")?.toString() ?: System.getenv("PETPAL_REQUIRE_RELEASE_SIGNING"))
        ?.equals("true", ignoreCase = true) == true

android {
    namespace = "com.example.petpal"
    compileSdk = flutter.compileSdkVersion
    ndkVersion = flutter.ndkVersion

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = JavaVersion.VERSION_17.toString()
    }

    defaultConfig {
        // TODO: Specify your own unique Application ID (https://developer.android.com/studio/build/application-id.html).
        applicationId = "com.example.petpal"
        // You can update the following values to match your application needs.
        // For more information, see: https://flutter.dev/to/review-gradle-config.
        minSdk = flutter.minSdkVersion
        targetSdk = flutter.targetSdkVersion
        versionCode = flutter.versionCode
        versionName = flutter.versionName
    }

    signingConfigs {
        if (hasUploadKey) {
            create("release") {
                storeFile = file(uploadStoreFile!!)
                storePassword = uploadStorePassword
                keyAlias = uploadKeyAlias
                keyPassword = uploadKeyPassword
            }
        }
    }

    buildTypes {
        release {
            // Crashlytics mapping-file upload contacts Firebase during the
            // build; off unless a release build asks for it
            // (-Ppetpal.uploadCrashlyticsMapping=true), so offline and CI builds work.
            configure<com.google.firebase.crashlytics.buildtools.gradle.CrashlyticsExtension> {
                mappingFileUploadEnabled =
                    findProperty("petpal.uploadCrashlyticsMapping")?.toString().equals("true", ignoreCase = true)
            }
            signingConfig = when {
                hasUploadKey -> signingConfigs.getByName("release")
                requireReleaseSigning -> throw GradleException(
                    "Release signing required but no upload key is configured " +
                        "(android/key.properties or PETPAL_UPLOAD_* variables). See RELEASING.md."
                )
                else -> {
                    logger.warn("PetPal: no upload key configured, release build is DEBUG-SIGNED (internal testing only).")
                    signingConfigs.getByName("debug")
                }
            }
        }
    }
}

flutter {
    source = "../.."
}
