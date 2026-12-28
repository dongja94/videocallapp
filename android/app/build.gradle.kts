import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
}

// 푸시 알림(FCM): Firebase 콘솔에서 받은 google-services.json 을 app/ 폴더에 두면 켜진다.
// 파일이 없어도 빌드는 되고, 앱이 켜져 있을 때만 전화/메시지를 받는다.
if (file("google-services.json").exists()) {
    apply(plugin = "com.google.gms.google-services")
} else {
    logger.warn("app/google-services.json 이 없어 푸시 알림 없이 빌드합니다")
}

android {
    namespace = "com.example.videocall"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.example.videocall"
        minSdk = 26
        targetSdk = 35
        versionCode = 5
        versionName = "1.4"

        // 서버 주소 (REST API 와 WebSocket). 테스트 서버로 빌드하려면 -PserverUrl=http://10.0.2.2:8080
        val serverUrl = (findProperty("serverUrl") as String? ?: "https://chat.begentgroup.com").trimEnd('/')
        val wsUrl = serverUrl.replaceFirst(Regex("^http"), "ws") + "/ws"
        buildConfigField("String", "SERVER_URL", "\"$serverUrl\"")
        buildConfigField("String", "WS_URL", "\"$wsUrl\"")
        // http 테스트 서버일 때만 평문 통신을 허용한다
        manifestPlaceholders["cleartext"] = serverUrl.startsWith("http://").toString()
    }

    // 릴리스 서명: android/keystore.properties (storeFile, storePassword, keyAlias, keyPassword)
    // 파일이 없으면 릴리스 APK 는 서명되지 않은 상태로 만들어진다.
    val keystoreProps = rootProject.file("keystore.properties")
    val releaseSigning = if (keystoreProps.exists()) {
        val p = Properties().apply { keystoreProps.inputStream().use { load(it) } }
        signingConfigs.create("release") {
            storeFile = file(p.getProperty("storeFile"))
            storePassword = p.getProperty("storePassword")
            keyAlias = p.getProperty("keyAlias")
            keyPassword = p.getProperty("keyPassword")
        }
    } else {
        logger.warn("android/keystore.properties 가 없어 릴리스 APK 를 서명하지 않습니다")
        null
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            signingConfig = releaseSigning
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions {
        jvmTarget = "17"
    }
    buildFeatures {
        compose = true
        buildConfig = true
    }
}

dependencies {
    implementation(platform("androidx.compose:compose-bom:2025.04.01"))
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.material3:material3")
    implementation("androidx.compose.material:material-icons-extended")
    implementation("androidx.activity:activity-compose:1.10.1")
    implementation("androidx.lifecycle:lifecycle-runtime-compose:2.8.7")
    implementation("androidx.lifecycle:lifecycle-process:2.8.7")
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.10.1")

    // 시그널링(WebSocket)
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    // WebRTC (Google WebRTC 의 Android 빌드)
    implementation("io.getstream:stream-webrtc-android:1.3.8")

    // Begent 계정 로그인 화면 (Custom Tabs)
    implementation("androidx.browser:browser:1.8.0")

    // QR 코드 (내 QR 표시 + 스캔으로 친구 추가)
    implementation("com.journeyapps:zxing-android-embedded:4.3.0")

    // 푸시 알림
    implementation(platform("com.google.firebase:firebase-bom:33.12.0"))
    implementation("com.google.firebase:firebase-messaging")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-play-services:1.10.1")
}
