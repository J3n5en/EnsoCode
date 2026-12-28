# EnsoCode Android App

Pure-native Kotlin Android shell (`com.j3n5en.ensocode`, namespace `com.ensocode.app`) with zero GMS dependencies.

## Prerequisites

- JDK 17 (`java -version`)
- Android SDK (`ANDROID_HOME`, `platforms/android-36`, `build-tools/36.0.0`)
- Node + pnpm (to build `@enso/phone`)

## Build & Test

```bash
bash packages/android-app/scripts/sync-web.sh
cd packages/android-app
./gradlew testDebugUnitTest assembleDebug
```

Debug APK output: `packages/android-app/app/build/outputs/apk/debug/app-debug.apk`.

## Release Signing

Create `packages/android-app/keystore.properties` (git-ignored):

```properties
storeFile=release.jks
storePassword=...
keyAlias=...
keyPassword=...
```

Or pass `ENSO_ANDROID_KEYSTORE_PATH`, `ENSO_ANDROID_KEYSTORE_PASSWORD`, `ENSO_ANDROID_KEY_ALIAS`, `ENSO_ANDROID_KEY_PASSWORD`.

Build signed release APK:

```bash
cd packages/android-app
./gradlew assembleRelease \
  -PensoVersionCode=100 \
  -PensoVersionName=0.3.15 \
  -PensoRequireSigning=true
```
