import java.net.URI
import java.util.Properties

plugins {
    id("com.android.application") version "9.5.3"
    id("org.jetbrains.kotlin.plugin.compose") version "2.5.0"
}

val localProps = Properties().apply {
    val file = rootProject.file("local.properties")
    if (file.isFile) {
        file.inputStream().use(::load)
    }
}

fun resolveTodoConfig(key: String, defaultValue: String): String {
    val fromGradleProp = providers.gradleProperty(key).orNull?.trim()?.takeIf { it.isNotEmpty() }
    if (fromGradleProp != null) return fromGradleProp
    val fromLocalProp = localProps.getProperty(key)?.trim()?.takeIf { it.isNotEmpty() }
    if (fromLocalProp != null) return fromLocalProp
    val fromEnv = System.getenv(key)?.trim()?.takeIf { it.isNotEmpty() }
    if (fromEnv != null) return fromEnv
    return defaultValue
}

fun resolveTodoConfigAllowEmpty(key: String, defaultValue: String): String {
    val fromGradleProp = providers.gradleProperty(key).orNull
    if (fromGradleProp != null) return fromGradleProp.trim()
    val fromLocalProp = localProps.getProperty(key)
    if (fromLocalProp != null) return fromLocalProp.trim()
    val fromEnv = System.getenv(key)
    if (fromEnv != null) return fromEnv.trim()
    return defaultValue
}

fun escapeJavaLiteral(value: String): String =
    value.replace("\\", "\\\\").replace("\"", "\\\"").replace("\n", "\\n").replace("\r", "\\r")

val todoApplicationId = resolveTodoConfig("TODO_APPLICATION_ID", "fun.yunle.todo")
val todoAuthOrigin = resolveTodoConfig("TODO_AUTH_ORIGIN", "https://auth.yunle.fun").trimEnd('/')
val todoApiOrigin = resolveTodoConfig("TODO_API_ORIGIN", "https://todo-api.yunle.fun").trimEnd('/')
val todoResource = resolveTodoConfig("TODO_RESOURCE", todoApiOrigin)
val todoClientId = resolveTodoConfig("TODO_CLIENT_ID", "todo-android")
val todoCallbackScheme = resolveTodoConfig("TODO_CALLBACK_SCHEME", "fun.yunle.todo")
val todoRedirectUri = resolveTodoConfig("TODO_REDIRECT_URI", "$todoCallbackScheme:/oauth/callback")
val todoWebOrigin = resolveTodoConfigAllowEmpty("TODO_WEB_ORIGIN", "https://todo.yunle.fun").trimEnd('/')
val todoPrivacyPolicyUrl = resolveTodoConfigAllowEmpty("TODO_PRIVACY_POLICY_URL", "https://www.yunle.fun/docs/privacy-policy")
val todoAccountManagementUrl = resolveTodoConfigAllowEmpty("TODO_ACCOUNT_MANAGEMENT_URL", todoAuthOrigin)
val todoAndroidUpdateManifestUrl = resolveTodoConfigAllowEmpty(
    "TODO_ANDROID_UPDATE_MANIFEST_URL",
    "https://dl.yunle.fun/todo/android-latest.json",
)

val parsedRedirectScheme = runCatching { URI(todoRedirectUri).scheme }.getOrNull()
require(!parsedRedirectScheme.isNullOrBlank() && parsedRedirectScheme.equals(todoCallbackScheme, ignoreCase = true)) {
    "TODO_REDIRECT_URI ($todoRedirectUri) scheme must match TODO_CALLBACK_SCHEME ($todoCallbackScheme)"
}

android {
    namespace = "fun.yunle.todo"
    compileSdk {
        version = release(37) { minorApiLevel = 2 }
    }

    defaultConfig {
        applicationId = todoApplicationId
        minSdk = 26
        targetSdk = 36
        versionCode = 13
        versionName = "0.1.12"

        manifestPlaceholders["todoCallbackScheme"] = todoCallbackScheme
        buildConfigField("String", "TODO_AUTH_ORIGIN", "\"${escapeJavaLiteral(todoAuthOrigin)}\"")
        buildConfigField("String", "TODO_API_ORIGIN", "\"${escapeJavaLiteral(todoApiOrigin)}\"")
        buildConfigField("String", "TODO_RESOURCE", "\"${escapeJavaLiteral(todoResource)}\"")
        buildConfigField("String", "TODO_CLIENT_ID", "\"${escapeJavaLiteral(todoClientId)}\"")
        buildConfigField("String", "TODO_CALLBACK_SCHEME", "\"${escapeJavaLiteral(todoCallbackScheme)}\"")
        buildConfigField("String", "TODO_REDIRECT_URI", "\"${escapeJavaLiteral(todoRedirectUri)}\"")
        buildConfigField("String", "TODO_WEB_ORIGIN", "\"${escapeJavaLiteral(todoWebOrigin)}\"")
        buildConfigField("String", "TODO_PRIVACY_POLICY_URL", "\"${escapeJavaLiteral(todoPrivacyPolicyUrl)}\"")
        buildConfigField("String", "TODO_ACCOUNT_MANAGEMENT_URL", "\"${escapeJavaLiteral(todoAccountManagementUrl)}\"")
        buildConfigField("String", "TODO_ANDROID_UPDATE_MANIFEST_URL", "\"${escapeJavaLiteral(todoAndroidUpdateManifestUrl)}\"")
    }

    signingConfigs {
        val keystorePath = System.getenv("YUNLE_ANDROID_KEYSTORE_PATH")?.trim().orEmpty()
        if (keystorePath.isNotEmpty()) {
            create("release") {
                storeFile = file(keystorePath)
                storePassword = System.getenv("YUNLE_ANDROID_KEYSTORE_PASSWORD")
                keyAlias = System.getenv("YUNLE_ANDROID_KEY_ALIAS")
                keyPassword = System.getenv("YUNLE_ANDROID_KEY_PASSWORD")
            }
        }
    }

    flavorDimensions += "distribution"
    productFlavors {
        create("direct") {
            dimension = "distribution"
            isDefault = true
            buildConfigField("String", "DISTRIBUTION_CHANNEL", "\"direct\"")
            buildConfigField("Boolean", "SELF_UPDATE_ENABLED", "true")
        }
        create("store") {
            dimension = "distribution"
            buildConfigField("String", "DISTRIBUTION_CHANNEL", "\"store\"")
            buildConfigField("Boolean", "SELF_UPDATE_ENABLED", "false")
        }
    }

    buildTypes {
        debug {
            applicationIdSuffix = ".dev"
        }
        release {
            signingConfigs.findByName("release")?.let { signingConfig = it }
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro",
            )
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    buildFeatures {
        compose = true
        buildConfig = true
    }

    packaging {
        resources {
            excludes += listOf(
                "/META-INF/{AL2.0,LGPL2.1}",
                "META-INF/**/LICENSE.txt",
                "META-INF/*.version",
                "kotlin/**/*.kotlin_builtins",
            )
        }
    }

    testOptions.unitTests.isIncludeAndroidResources = true
}

dependencies {
    implementation(platform("androidx.compose:compose-bom:2026.12.00"))
    implementation("androidx.activity:activity-compose:1.13.1")
    implementation("androidx.compose.material3:material3")
    implementation("androidx.compose.foundation:foundation")
    implementation("androidx.compose.ui:ui-tooling-preview")
    debugImplementation("androidx.compose.ui:ui-tooling")

    implementation("fun.yunle:auth:0.6.0")
    implementation("fun.yunle:support-ui:0.1.0")
    "directImplementation"("fun.yunle:updater:0.1.1")
    implementation("androidx.browser:browser:1.10.0")
    implementation("androidx.glance:glance-appwidget:1.2.0")
    implementation("androidx.glance:glance-material3:1.2.0")
    implementation("androidx.work:work-runtime-ktx:2.12.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.11.0")

    testImplementation("junit:junit:4.13.2")
    testImplementation("org.robolectric:robolectric:4.18.1")
    testImplementation("org.jetbrains.kotlinx:kotlinx-coroutines-test:1.11.0")
}
