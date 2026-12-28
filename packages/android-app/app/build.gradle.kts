import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

val ensoVersionCode = providers.gradleProperty("ensoVersionCode").orNull?.toIntOrNull()
    ?: providers.gradleProperty("VERSION_CODE").orNull?.toIntOrNull()
    ?: System.getenv("VERSION_CODE")?.toIntOrNull()
    ?: 1
val ensoVersionName = providers.gradleProperty("ensoVersionName").orNull
    ?: providers.gradleProperty("VERSION_NAME").orNull
    ?: System.getenv("VERSION_NAME")
    ?: "0.3.15"
val ensoRequireSigning = providers.gradleProperty("ensoRequireSigning").orNull == "true"

android {
    namespace = "com.ensocode.app"
    compileSdk = 36
    buildToolsVersion = "36.0.0"

    defaultConfig {
        applicationId = "com.j3n5en.ensocode"
        minSdk = 26
        targetSdk = 36
        versionCode = ensoVersionCode
        versionName = ensoVersionName
    }

    val keystorePropsFile = rootProject.file("keystore.properties")
    val keystoreProps = keystorePropsFile.takeIf { it.exists() }?.let { file ->
        Properties().apply { file.inputStream().use { load(it) } }
    }
    val envStorePath = System.getenv("ENSO_ANDROID_KEYSTORE_PATH")?.takeIf { it.isNotBlank() }
    val resolvedStoreFile = when {
        keystoreProps != null -> {
            val raw = keystoreProps.getProperty("storeFile").orEmpty().trim()
            if (raw.startsWith("/")) file(raw) else rootProject.file(raw)
        }
        envStorePath != null -> file(envStorePath)
        else -> null
    }
    val hasReleaseSigning = resolvedStoreFile != null && resolvedStoreFile.exists()

    if (ensoRequireSigning && !hasReleaseSigning) {
        throw GradleException("ensoRequireSigning=true 但缺少 keystore.properties，拒绝用 debug 签名出包")
    }

    signingConfigs {
        if (hasReleaseSigning) {
            create("release") {
                storeFile = resolvedStoreFile
                storePassword = keystoreProps?.getProperty("storePassword")
                    ?: System.getenv("ENSO_ANDROID_KEYSTORE_PASSWORD")
                    ?: ""
                keyAlias = keystoreProps?.getProperty("keyAlias")
                    ?: System.getenv("ENSO_ANDROID_KEY_ALIAS")
                    ?: ""
                keyPassword = keystoreProps?.getProperty("keyPassword")
                    ?: System.getenv("ENSO_ANDROID_KEY_PASSWORD")
                    ?: ""
            }
        }
    }

    buildTypes {
        debug {
            isMinifyEnabled = false
        }
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
            signingConfig = signingConfigs.getByName(if (hasReleaseSigning) "release" else "debug")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    buildFeatures {
        buildConfig = true
    }

    packaging {
        resources {
            excludes += setOf(
                "META-INF/LICENSE*",
                "META-INF/NOTICE*",
                "META-INF/DEPENDENCIES"
            )
        }
    }

    testOptions {
        unitTests.isReturnDefaultValues = true
    }
}

kotlin {
    jvmToolchain(17)
}

dependencies {
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("androidx.activity:activity-ktx:1.10.1")
    implementation("androidx.webkit:webkit:1.13.0")
    implementation("androidx.lifecycle:lifecycle-runtime-ktx:2.8.7")

    val cameraXVersion = "1.4.2"
    implementation("androidx.camera:camera-core:$cameraXVersion")
    implementation("androidx.camera:camera-camera2:$cameraXVersion")
    implementation("androidx.camera:camera-lifecycle:$cameraXVersion")
    implementation("androidx.camera:camera-view:$cameraXVersion")

    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-core:1.10.2")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.10.2")

    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    implementation("tech.kwik:kwik:0.10.6")
    implementation("com.google.zxing:core:3.5.3")

    testImplementation("junit:junit:4.13.2")
    testImplementation("org.json:json:20240303")
}
