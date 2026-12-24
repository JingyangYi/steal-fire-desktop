plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// The release workflow passes the version of the tag; a local build is 0.0.0-dev.
val sfVersion = (findProperty("sfVersion") as String?) ?: "0.0.0-dev"
val sfCode = sfVersion.substringBefore("-").split(".").map { it.toInt() }.let { it[0] * 10000 + it[1] * 100 + it[2] }.coerceAtLeast(1)
// Signing comes from the environment in the release workflow. Without it the release build is signed with the debug key and cannot update an installed release.
val keystore = System.getenv("SF_KEYSTORE")?.let { file(it) }?.takeIf { it.exists() }

android {
    namespace = "cn.stealfire.android"
    compileSdk = 35
    defaultConfig {
        applicationId = "cn.stealfire.android"
        minSdk = 26
        targetSdk = 35
        versionCode = sfCode
        versionName = sfVersion
    }
    signingConfigs {
        if (keystore != null) create("release") {
            storeFile = keystore
            storePassword = System.getenv("SF_KEYSTORE_PASSWORD")
            keyAlias = System.getenv("SF_KEY_ALIAS")
            keyPassword = System.getenv("SF_KEY_PASSWORD")
        }
    }
    buildTypes {
        release {
            isMinifyEnabled = false
            signingConfig = if (keystore != null) signingConfigs.getByName("release") else signingConfigs.getByName("debug")
        }
    }
    buildFeatures { buildConfig = true }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
    packaging { resources.excludes += listOf("META-INF/versions/*/OSGI-INF/MANIFEST.MF", "META-INF/*.md") }
}

dependencies {
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("com.github.mwiede:jsch:0.2.21")
    implementation("org.bouncycastle:bcprov-jdk18on:1.79")
    testImplementation("junit:junit:4.13.2")
    testImplementation("org.json:json:20240303") // the one of Android is empty in tests on a computer
}
