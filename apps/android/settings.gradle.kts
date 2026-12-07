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
    }
}

rootProject.name = "YunleTodo"
include(":app")

val localYlfAndroidAuth = file("../../../ylf/packages/android-auth")
if (localYlfAndroidAuth.isDirectory) {
    includeBuild(localYlfAndroidAuth) {
        dependencySubstitution {
            substitute(module("fun.yunle:auth")).using(project(":auth"))
        }
    }
}
