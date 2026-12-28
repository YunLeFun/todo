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

rootProject.name = "YunTodo"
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

if (providers.gradleProperty("useLocalYlfUpdater").orNull == "true") {
    val localYlfAndroidUpdater = file("../../../ylf/packages/android-updater")
    if (localYlfAndroidUpdater.isDirectory) {
        includeBuild(localYlfAndroidUpdater) {
            dependencySubstitution {
                substitute(module("fun.yunle:updater")).using(project(":updater"))
            }
        }
    }
}

if (providers.gradleProperty("useLocalYlfSupport").orNull == "true") {
    val localSupport = file("../../../ylf/packages/android-support")
    if (localSupport.isDirectory) {
        includeBuild(localSupport) {
            dependencySubstitution {
                substitute(module("fun.yunle:support-ui")).using(project(":support-ui"))
            }
        }
    }
}
