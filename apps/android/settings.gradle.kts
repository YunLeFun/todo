pluginManagement {
    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
}

dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        google()
        mavenCentral()
        maven { url = uri("https://raw.githubusercontent.com/YunLeFun/ylf/maven") }
    }
}

rootProject.name = "YunleTodo"
include(":app")

if (providers.gradleProperty("useLocalYlfAuth").orNull == "true") {
    val localYlfAndroidAuth = file("../../../ylf/packages/android-auth")
    if (localYlfAndroidAuth.isDirectory) {
        includeBuild(localYlfAndroidAuth) {
            dependencySubstitution {
                substitute(module("fun.yunle:auth")).using(project(":auth"))
            }
        }
    }
}
