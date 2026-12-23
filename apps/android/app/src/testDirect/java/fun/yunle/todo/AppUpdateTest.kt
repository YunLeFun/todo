package `fun`.yunle.todo

import android.content.Context
import android.content.pm.PackageManager
import com.sun.net.httpserver.HttpServer
import `fun`.yunle.todo.update.ApkInstallLauncher
import `fun`.yunle.todo.update.AppUpdateDownloadState
import `fun`.yunle.todo.update.AppUpdateFetcher
import `fun`.yunle.todo.update.AppUpdateManagerFactory
import `fun`.yunle.todo.update.AppUpdateParser
import `fun`.yunle.todo.update.AppUpdatePreferences
import `fun`.yunle.todo.update.AppUpdateRelease
import `fun`.yunle.todo.update.DirectAppUpdateManager
import `fun`.yunle.todo.update.HttpAppUpdateFetcher
import `fun`.yunle.todo.update.SharedPrefsUpdatePreferencesStore
import `fun`.yunle.todo.update.UpdatePreferencesStore
import java.io.File
import java.net.InetSocketAddress
import java.security.MessageDigest
import kotlin.io.path.createTempDirectory
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class AppUpdateTest {
    private class InMemoryPreferencesStore(
        var current: AppUpdatePreferences = AppUpdatePreferences(),
    ) : UpdatePreferencesStore {
        override fun load(): AppUpdatePreferences = current
        override fun save(preferences: AppUpdatePreferences) {
            current = preferences
        }
    }

    private class FakeFetcher(
        var latestRelease: AppUpdateRelease? = null,
        var checkError: Throwable? = null,
        var downloadedFile: File? = null,
        var downloadError: Throwable? = null,
    ) : AppUpdateFetcher {
        var checkCalls = 0
        var downloadCalls = 0

        override suspend fun checkLatest(currentVersionCode: Int, currentVersionName: String): AppUpdateRelease? {
            checkCalls += 1
            checkError?.let { throw it }
            return latestRelease
        }

        override suspend fun downloadAndVerify(
            release: AppUpdateRelease,
            cacheDir: File,
            onProgress: (bytesRead: Long, totalBytes: Long?) -> Unit,
        ): File {
            downloadCalls += 1
            downloadError?.let { throw it }
            onProgress(50L, 100L)
            onProgress(100L, 100L)
            return downloadedFile ?: error("No fake downloaded file configured")
        }
    }

    private class FakeInstaller(
        var canInstall: Boolean = false,
        var launchResult: Boolean = true,
    ) : ApkInstallLauncher {
        var launchedFiles = mutableListOf<File>()
        var settingsOpened = 0

        override fun canRequestPackageInstalls(context: Context): Boolean = canInstall

        override fun openInstallPermissionSettings(context: Context): Boolean {
            settingsOpened += 1
            return true
        }

        override fun launchInstallApk(context: Context, apkFile: File): Boolean {
            launchedFiles.add(apkFile)
            return launchResult
        }
    }

    private fun sha256Hex(bytes: ByteArray): String =
        MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }

    private fun sampleRelease(
        tag: String = "v0.1.7",
        versionName: String = "0.1.7",
        versionCode: Int? = 8,
        sha256: String? = "a".repeat(64),
    ) = AppUpdateRelease(
        versionCode = versionCode,
        versionName = versionName,
        tag = tag,
        apkFileName = "yunle-todo-$tag.apk",
        apkUrl = "https://dl.yunle.fun/todo/$tag/yunle-todo-$tag.apk",
        fallbackUrl = "https://github.com/YunLeFun/todo/releases/download/$tag/yunle-todo-$tag.apk",
        releaseUrl = "https://github.com/YunLeFun/todo/releases/tag/$tag",
        sha256 = sha256,
        notes = "修复问题并优化体验",
    )

    @Test
    fun preferencesPolicyHandlesCooldownClockRollbackRemindAndSkip() {
        val base = 1_700_000_000_000L
        val initial = AppUpdatePreferences()
        assertTrue(initial.due(base))

        val checked = initial.checked(base)
        assertFalse(checked.due(base + AppUpdatePreferences.DAY_MS - 1L))
        assertTrue(checked.due(base + AppUpdatePreferences.DAY_MS))
        // Clock rollback triggers fresh check
        assertTrue(checked.due(base - 1_000L))

        val later = checked.later(base)
        assertFalse(later.due(base + AppUpdatePreferences.REMIND_LATER_MS - 1L))
        assertTrue(later.due(base + AppUpdatePreferences.REMIND_LATER_MS))
        // Reminder far in the future (clock rollback) becomes due
        assertTrue(later.due(base - AppUpdatePreferences.DAY_MS))

        val skipped = checked.skip("v0.1.7")
        assertFalse(skipped.shouldOffer("v0.1.7", manual = false))
        assertTrue(skipped.shouldOffer("v0.1.7", manual = true))
        assertTrue(skipped.shouldOffer("v0.1.8", manual = false))

        val disabled = checked.withAutomatic(false)
        assertFalse(disabled.due(base + 10 * AppUpdatePreferences.DAY_MS))
        assertFalse(disabled.shouldOffer("v0.1.8", manual = false))
        assertTrue(disabled.shouldOffer("v0.1.8", manual = true))
    }

    @Test
    fun corruptPreferencesJsonFailsClosed() {
        val parsed = SharedPrefsUpdatePreferencesStore.parseJson("{not-valid-json")
        assertFalse(parsed.automatic)

        val encoded = SharedPrefsUpdatePreferencesStore.encodeJson(
            AppUpdatePreferences(automatic = true, lastCheckMs = 1234L, skippedTag = "v0.1.7", remindAfterMs = 5678L),
        )
        val roundTrip = SharedPrefsUpdatePreferencesStore.parseJson(encoded)
        assertEquals(true, roundTrip.automatic)
        assertEquals(1234L, roundTrip.lastCheckMs)
        assertEquals("v0.1.7", roundTrip.skippedTag)
        assertEquals(5678L, roundTrip.remindAfterMs)
    }

    @Test
    fun trustedUrlValidatorAcceptsDlAndGitHubAndRejectsOtherHosts() {
        assertTrue(AppUpdateParser.isTrustedUpdateUrl("https://dl.yunle.fun/todo/android-latest.json"))
        assertTrue(AppUpdateParser.isTrustedUpdateUrl("https://dl.yunle.fun/todo/v0.1.7/yunle-todo-v0.1.7.apk"))
        assertTrue(AppUpdateParser.isTrustedUpdateUrl("https://api.github.com/repos/YunLeFun/todo/releases"))
        assertTrue(AppUpdateParser.isTrustedUpdateUrl("https://github.com/YunLeFun/todo/releases/download/v0.1.7/app.apk"))
        assertTrue(AppUpdateParser.isTrustedUpdateUrl("https://objects.githubusercontent.com/abc"))
        assertTrue(AppUpdateParser.isTrustedUpdateUrl("https://release-assets.githubusercontent.com/abc"))
        assertTrue(AppUpdateParser.isTrustedUpdateUrl("https://cdn.example.com/latest.json", "https://cdn.example.com"))

        assertFalse(AppUpdateParser.isTrustedUpdateUrl("https://downloads.yunle.fun/todo/android-latest.json"))
        assertFalse(AppUpdateParser.isTrustedUpdateUrl("https://assets.yunle.fun/todo/android-latest.json"))
        assertFalse(AppUpdateParser.isTrustedUpdateUrl("https://pages.yunle.fun/todo/android-latest.json"))
        assertFalse(AppUpdateParser.isTrustedUpdateUrl("https://www.yunle.fun/apps/todo/android-update.json"))
        assertFalse(AppUpdateParser.isTrustedUpdateUrl("https://yunle.fun/latest.json"))
        assertFalse(AppUpdateParser.isTrustedUpdateUrl("http://dl.yunle.fun/todo/android-latest.json"))
        assertFalse(AppUpdateParser.isTrustedUpdateUrl("https://evil.example.com/app.apk"))
        assertFalse(AppUpdateParser.isTrustedUpdateUrl("https://user:pass@dl.yunle.fun/todo/android-latest.json"))
        assertFalse(AppUpdateParser.isTrustedUpdateUrl("https://dl.yunle.fun.evil.com/app.apk"))
        assertFalse(AppUpdateParser.isTrustedUpdateUrl(""))
    }

    @Test
    fun semVerAndManifestParsingValidateVersionAndAssets() {
        assertTrue(AppUpdateParser.isNewerVersion(8, "0.1.7", 7, "0.1.6"))
        assertFalse(AppUpdateParser.isNewerVersion(7, "0.1.7", 7, "0.1.6"))
        assertFalse(AppUpdateParser.isNewerVersion(9, "0.1.5", 7, "0.1.6"))
        assertTrue(AppUpdateParser.isNewerVersion(null, "0.1.10", 7, "0.1.9"))
        assertFalse(AppUpdateParser.isNewerVersion(null, "0.1.6", 7, "0.1.6"))

        val validSha = "0123456789abcdef".repeat(4)
        val manifest = """
            {
              "schemaVersion": 1,
              "tag": "v0.1.8",
              "versionName": "0.1.8",
              "versionCode": 9,
              "apkFileName": "yunle-todo-v0.1.8.apk",
              "apkUrl": "https://dl.yunle.fun/todo/v0.1.8/yunle-todo-v0.1.8.apk",
              "fallbackUrl": "https://github.com/YunLeFun/todo/releases/download/v0.1.8/yunle-todo-v0.1.8.apk",
              "sha256": "$validSha",
              "notes": "新增自动更新"
            }
        """.trimIndent()
        val parsed = AppUpdateParser.parseManifestJson(manifest, currentVersionCode = 7, currentVersionName = "0.1.6")
        assertNotNull(parsed)
        assertEquals(9, parsed!!.versionCode)
        assertEquals("0.1.8", parsed.versionName)
        assertEquals(validSha, parsed.sha256)
        assertTrue(parsed.hasVerifiableDigest)

        assertNull(AppUpdateParser.parseManifestJson(manifest, currentVersionCode = 9, currentVersionName = "0.1.8"))

        val untrustedManifest = manifest.replace("dl.yunle.fun", "downloads.yunle.fun")
        assertNull(AppUpdateParser.parseManifestJson(untrustedManifest, currentVersionCode = 7, currentVersionName = "0.1.6"))
    }

    @Test
    fun gitHubReleasesParserFiltersOtherPlatformsAndSelectsHighestValidApk() {
        val digestA = "a".repeat(64)
        val digestB = "b".repeat(64)
        val json = """
            [
              {
                "tag_name": "windows-v0.9.0",
                "draft": false,
                "prerelease": false,
                "assets": [
                  { "name": "yunle-todo.apk", "browser_download_url": "https://github.com/YunLeFun/todo/releases/download/windows-v0.9.0/yunle-todo.apk" }
                ]
              },
              {
                "tag_name": "macos-v2.0.0",
                "draft": false,
                "prerelease": false,
                "assets": []
              },
              {
                "tag_name": "v0.1.9",
                "draft": false,
                "prerelease": true,
                "assets": [
                  { "name": "yunle-todo-v0.1.9.apk", "browser_download_url": "https://github.com/YunLeFun/todo/releases/download/v0.1.9/yunle-todo-v0.1.9.apk" }
                ]
              },
              {
                "tag_name": "v0.1.8",
                "draft": true,
                "prerelease": false,
                "assets": [
                  { "name": "yunle-todo-v0.1.8.apk", "browser_download_url": "https://github.com/YunLeFun/todo/releases/download/v0.1.8/yunle-todo-v0.1.8.apk" }
                ]
              },
              {
                "tag_name": "v0.1.7",
                "draft": false,
                "prerelease": false,
                "html_url": "https://github.com/YunLeFun/todo/releases/tag/v0.1.7",
                "body": "v0.1.7 更新说明",
                "assets": [
                  { "name": "yunle-todo.apk", "browser_download_url": "https://github.com/YunLeFun/todo/releases/download/v0.1.7/yunle-todo.apk", "digest": "sha256:$digestA" },
                  { "name": "yunle-todo-v0.1.7.apk", "browser_download_url": "https://github.com/YunLeFun/todo/releases/download/v0.1.7/yunle-todo-v0.1.7.apk", "digest": "sha256:$digestB" },
                  { "name": "SHA256SUMS.txt", "browser_download_url": "https://github.com/YunLeFun/todo/releases/download/v0.1.7/SHA256SUMS.txt" },
                  { "name": "android-update.json", "browser_download_url": "https://github.com/YunLeFun/todo/releases/download/v0.1.7/android-update.json" }
                ]
              }
            ]
        """.trimIndent()
        val candidate = AppUpdateParser.parseGitHubReleasesJson(json, currentVersionCode = 7, currentVersionName = "0.1.6")
        assertNotNull(candidate)
        assertEquals("v0.1.7", candidate!!.tag)
        assertEquals("yunle-todo-v0.1.7.apk", candidate.apkFileName)
        assertEquals(digestB, candidate.sha256)
        assertEquals("v0.1.7 更新说明", candidate.notes)
        assertNotNull(candidate.manifestAssetUrl)
        assertNotNull(candidate.checksumsAssetUrl)

        val sums = """
            $digestA  yunle-todo.apk
            $digestB *yunle-todo-v0.1.7.apk
        """.trimIndent()
        assertEquals(digestB, AppUpdateParser.parseSha256Sums(sums, "yunle-todo-v0.1.7.apk"))
        assertEquals(digestA, AppUpdateParser.parseSha256Sums(sums, "yunle-todo.apk"))
        assertNull(AppUpdateParser.parseSha256Sums(sums, "missing.apk"))
    }

    @Test
    fun httpFetcherDownloadsVerifiesSha256FallsBackAndCleansStaleFiles() = runTest {
        val payload = "mock-apk-binary-content".toByteArray(Charsets.UTF_8)
        val validSha = sha256Hex(payload)
        val tempDir = createTempDirectory("update-test-").toFile()

        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/bad.apk") { exchange ->
            exchange.sendResponseHeaders(500, 0)
            exchange.responseBody.close()
        }
        server.createContext("/good.apk") { exchange ->
            exchange.sendResponseHeaders(200, payload.size.toLong())
            exchange.responseBody.use { it.write(payload) }
        }
        server.start()

        try {
            val port = server.address.port
            val fetcher = HttpAppUpdateFetcher(
                manifestUrl = "",
                urlValidator = { it.startsWith("http://127.0.0.1:$port/") },
            )

            // Seed stale file
            val updatesDir = File(tempDir, HttpAppUpdateFetcher.UPDATES_DIR_NAME).apply { mkdirs() }
            val staleFile = File(updatesDir, "yunle-todo-v0.1.1.apk").apply { writeText("old") }

            val fallbackRelease = AppUpdateRelease(
                versionCode = 8,
                versionName = "0.1.7",
                tag = "v0.1.7",
                apkFileName = "yunle-todo-v0.1.7.apk",
                apkUrl = "http://127.0.0.1:$port/bad.apk",
                fallbackUrl = "http://127.0.0.1:$port/good.apk",
                releaseUrl = "http://127.0.0.1:$port/release",
                sha256 = validSha,
                notes = null,
            )

            val downloaded = fetcher.downloadAndVerify(fallbackRelease, tempDir) { _, _ -> }
            assertTrue(downloaded.isFile)
            assertFalse(staleFile.exists())
            assertEquals(validSha, sha256Hex(downloaded.readBytes()))

            // Wrong SHA-256 must fail and clean up partial file
            val mismatchRelease = fallbackRelease.copy(sha256 = "f".repeat(64))
            try {
                fetcher.downloadAndVerify(mismatchRelease, tempDir) { _, _ -> }
                fail("Expected SecurityException on SHA-256 mismatch")
            } catch (_: SecurityException) {
                val partFile = File(updatesDir, "yunle-todo-v0.1.7.apk.part")
                assertFalse(partFile.exists())
            }
        } finally {
            server.stop(0)
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun httpFetcherUsesPrimaryManifestAndFallsBackToGitHubOn404() = runTest {
        val digest = "c".repeat(64)
        var primaryStatus = 404
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        val port = server.address.port
        val primaryManifestJson = """
            {
              "schemaVersion": 1,
              "tag": "v0.1.8",
              "versionName": "0.1.8",
              "versionCode": 9,
              "apkFileName": "yunle-todo-v0.1.8.apk",
              "apkUrl": "http://127.0.0.1:$port/todo/v0.1.8/yunle-todo-v0.1.8.apk",
              "fallbackUrl": "http://127.0.0.1:$port/github/v0.1.8/yunle-todo-v0.1.8.apk",
              "releaseUrl": "http://127.0.0.1:$port/releases/tag/v0.1.8",
              "sha256": "$digest",
              "notes": "来自 dl.yunle.fun 的主清单"
            }
        """.trimIndent().toByteArray(Charsets.UTF_8)
        val sumsText = "$digest  yunle-todo-v0.1.7.apk\n".toByteArray(Charsets.UTF_8)
        val githubReleasesJson = """
            [
              {
                "tag_name": "v0.1.7",
                "draft": false,
                "prerelease": false,
                "html_url": "http://127.0.0.1:$port/releases/tag/v0.1.7",
                "body": "GitHub 回退版本",
                "assets": [
                  { "name": "yunle-todo-v0.1.7.apk", "browser_download_url": "http://127.0.0.1:$port/github/v0.1.7/yunle-todo-v0.1.7.apk" },
                  { "name": "SHA256SUMS.txt", "browser_download_url": "http://127.0.0.1:$port/github/v0.1.7/SHA256SUMS.txt" }
                ]
              }
            ]
        """.trimIndent().toByteArray(Charsets.UTF_8)

        server.createContext("/todo/android-latest.json") { exchange ->
            if (primaryStatus == 200) {
                exchange.sendResponseHeaders(200, primaryManifestJson.size.toLong())
                exchange.responseBody.use { it.write(primaryManifestJson) }
            } else {
                exchange.sendResponseHeaders(primaryStatus, 0)
                exchange.responseBody.close()
            }
        }
        server.createContext("/repos/YunLeFun/todo/releases") { exchange ->
            exchange.sendResponseHeaders(200, githubReleasesJson.size.toLong())
            exchange.responseBody.use { it.write(githubReleasesJson) }
        }
        server.createContext("/github/v0.1.7/SHA256SUMS.txt") { exchange ->
            exchange.sendResponseHeaders(200, sumsText.size.toLong())
            exchange.responseBody.use { it.write(sumsText) }
        }
        server.start()

        try {
            val fetcher = HttpAppUpdateFetcher(
                manifestUrl = "http://127.0.0.1:$port/todo/android-latest.json",
                githubReleasesApiUrl = "http://127.0.0.1:$port/repos/YunLeFun/todo/releases?per_page=100",
                urlValidator = { it.startsWith("http://127.0.0.1:$port/") },
            )

            // Case A: Primary returns 404 -> falls back to GitHub Releases + SHA256SUMS.txt
            val fallback = fetcher.checkLatest(currentVersionCode = 7, currentVersionName = "0.1.6")
            assertNotNull(fallback)
            assertEquals("v0.1.7", fallback!!.tag)
            assertEquals("0.1.7", fallback.versionName)
            assertEquals(digest, fallback.sha256)
            assertEquals("GitHub 回退版本", fallback.notes)

            // Case B: Primary returns 200 -> returns dl.yunle.fun-style manifest directly
            primaryStatus = 200
            val primary = fetcher.checkLatest(currentVersionCode = 7, currentVersionName = "0.1.6")
            assertNotNull(primary)
            assertEquals("v0.1.8", primary!!.tag)
            assertEquals(9, primary.versionCode)
            assertEquals("http://127.0.0.1:$port/todo/v0.1.8/yunle-todo-v0.1.8.apk", primary.apkUrl)
            assertEquals("http://127.0.0.1:$port/github/v0.1.8/yunle-todo-v0.1.8.apk", primary.fallbackUrl)
            assertEquals(digest, primary.sha256)
            assertEquals("来自 dl.yunle.fun 的主清单", primary.notes)
        } finally {
            server.stop(0)
        }
    }

    @Test
    fun managerHandlesSkipManualOverrideAndPermissionResumeFlow() = runTest {
        val context = RuntimeEnvironment.getApplication()
        val dispatcher = StandardTestDispatcher(testScheduler)
        val managerScope = CoroutineScope(SupervisorJob() + dispatcher)
        val tempDir = createTempDirectory("update-mgr-").toFile()
        val fakeApk = File(tempDir, "yunle-todo-v0.1.7.apk").apply { writeText("apk") }
        val prefsStore = InMemoryPreferencesStore()
        val fetcher = FakeFetcher(latestRelease = sampleRelease(), downloadedFile = fakeApk)
        val installer = FakeInstaller(canInstall = false)
        var now = 1_700_000_000_000L

        try {
            val manager = DirectAppUpdateManager(
                currentVersionCode = 7,
                currentVersionName = "0.1.6",
                cacheDir = tempDir,
                preferencesStore = prefsStore,
                fetcher = fetcher,
                installer = installer,
                scope = managerScope,
                nowMs = { now },
                autoCheckDelayMs = 0L,
            )

            // Auto check pops dialog once
            manager.scheduleAutomaticCheckIfDue()
            advanceUntilIdle()
            assertEquals(1, fetcher.checkCalls)
            assertTrue(manager.state.value.showDialog)
            assertEquals("0.1.7", manager.state.value.availableUpdate?.versionName)

            // Skip suppresses subsequent auto checks
            manager.skipAvailableUpdate()
            assertFalse(manager.state.value.showDialog)
            now += AppUpdatePreferences.DAY_MS + 1_000L
            manager.checkForUpdates(manual = false)
            advanceUntilIdle()
            assertFalse(manager.state.value.showDialog)

            // Manual check overrides skipped version
            manager.checkForUpdates(manual = true)
            advanceUntilIdle()
            assertTrue(manager.state.value.showDialog)

            // Download without permission transitions to NeedsInstallPermission
            manager.startDownloadAndInstall(context)
            advanceUntilIdle()
            assertTrue(manager.state.value.downloadState is AppUpdateDownloadState.NeedsInstallPermission)
            assertTrue(installer.launchedFiles.isEmpty())

            // Grant permission and resume host -> auto-launches installer
            installer.canInstall = true
            manager.onHostResumed(context)
            assertTrue(manager.state.value.downloadState is AppUpdateDownloadState.ReadyToInstall)
            assertEquals(listOf(fakeApk), installer.launchedFiles)

            // Toggle auto-check off persists
            manager.setAutomaticCheckEnabled(false)
            assertFalse(prefsStore.current.automatic)
            assertFalse(manager.state.value.automaticCheckEnabled)
        } finally {
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun directFlavorEnablesSelfUpdaterAndDeclaresInstallPermission() {
        val context = RuntimeEnvironment.getApplication()
        val scope = CoroutineScope(SupervisorJob())

        assertEquals("direct", BuildConfig.DISTRIBUTION_CHANNEL)
        assertTrue(BuildConfig.SELF_UPDATE_ENABLED)
        assertNotNull(AppUpdateManagerFactory.create(context, scope))

        @Suppress("DEPRECATION")
        val pkgInfo = context.packageManager.getPackageInfo(
            context.packageName,
            PackageManager.GET_PERMISSIONS,
        )
        val requested = pkgInfo.requestedPermissions?.toSet().orEmpty()
        assertTrue(
            "direct flavor must request REQUEST_INSTALL_PACKAGES",
            requested.contains("android.permission.REQUEST_INSTALL_PACKAGES"),
        )
    }
}
