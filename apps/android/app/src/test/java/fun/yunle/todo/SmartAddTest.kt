package `fun`.yunle.todo

import android.graphics.Bitmap
import android.graphics.Color
import `fun`.yunle.todo.auth.AuthStatus
import `fun`.yunle.todo.data.PreparedSmartAddImage
import `fun`.yunle.todo.data.SmartAddImageCoordinator
import `fun`.yunle.todo.data.SmartAddImageProcessor
import `fun`.yunle.todo.data.launchWithGuaranteedCleanup
import `fun`.yunle.todo.data.shouldKeepRestoredSmartAddSheet
import `fun`.yunle.todo.data.model.DirectDraftParseErrorReason
import `fun`.yunle.todo.data.model.DirectDraftParseResult
import `fun`.yunle.todo.data.model.SmartAddDraft
import `fun`.yunle.todo.data.model.SmartAddRouting
import `fun`.yunle.todo.data.model.TodoSmartAddImageCapability
import `fun`.yunle.todo.data.sync.HttpTodoApiClient
import `fun`.yunle.todo.data.sync.SubjectMismatchException
import `fun`.yunle.todo.data.sync.TodoApiException
import com.sun.net.httpserver.HttpServer
import kotlinx.coroutines.CoroutineExceptionHandler
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.runTest
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.HttpURLConnection
import java.net.InetSocketAddress
import java.net.URL
import java.time.ZoneId
import java.util.concurrent.atomic.AtomicInteger

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class SmartAddTest {

    @Test
    fun draftMatchesLocalTopicsAndKeepsIdentityAcrossEdits() {
        val draft = SmartAddDraft(title = "修复 iOS 闪退")
        assertTrue(draft.matches("Bug"))
        assertTrue(draft.matches("ios"))
        assertFalse(draft.matches("购物"))
        val edited = draft.copy(targetList = "project", membership = "member")
        assertEquals(draft.mutationId, edited.mutationId)
        assertEquals(draft.id, edited.id)
    }

    @Test
    fun draftValidationAndReminderHelpers() {
        assertFalse(SmartAddDraft(title = "   ").isValid())
        assertFalse(SmartAddDraft(title = "a".repeat(201)).isValid())
        assertFalse(SmartAddDraft(title = "开会", date = "2026-02-29", time = "").isValid())
        assertTrue(SmartAddDraft(title = "开会", date = "2028-02-29", time = "09:00").isValid())
        assertFalse(SmartAddDraft(title = "开会", date = "", time = "09:00").isValid())
        assertFalse(SmartAddDraft(title = "开会", date = "2026-12-18", time = "24:00").isValid())

        val withTime = SmartAddDraft(title = "开会").withTime("14:30", fallbackTodayKey = "2026-12-17")
        assertEquals("2026-12-17", withTime.date)
        assertEquals("14:30", withTime.time)
        val reminder = withTime.toReminderDateTime(ZoneId.of("Asia/Shanghai"))
        assertNotNull(reminder)
        assertEquals("2026-12-17T14:30:00", reminder?.dateTime)
        assertEquals("Asia/Shanghai", reminder?.timeZone)

        val cleared = withTime.withDate(null)
        assertEquals("", cleared.date)
        assertEquals("", cleared.time)
        assertNull(cleared.toReminderDateTime())
    }

    @Test
    fun httpClientSendsRequestIdValidatesSubjectAndDoesNotRetryOnIoError() = runTest {
        var calls = 0
        var lastBody = ""
        val client = HttpTodoApiClient(
            apiOrigin = "https://todo-api.example.com",
            tokenProvider = { _, _, _ -> "token-1" },
            connectionFactory = { url ->
                calls += 1
                FakeConnection(
                    url = url,
                    status = 200,
                    subject = "member-1",
                    responseBody = """
                        {
                          "tasks": [
                            {"title":"开会","date":"2026-12-18","time":"09:00","important":true},
                            {"title":"买牛奶","date":"","time":"","important":false}
                          ]
                        }
                    """.trimIndent(),
                    onWriteBody = { lastBody = it },
                )
            },
        )

        val tasks = client.smartAdd(
            text = "明早九点开会并标为重要，买牛奶",
            today = "2026-12-17",
            requestId = "00000000-0000-4000-8000-000000000001",
            expectedUid = "member-1",
            expectedSessionId = "s-1",
        )
        assertEquals(1, calls)
        assertEquals(2, tasks.size)
        assertTrue(tasks[0].important)
        assertEquals("09:00", tasks[0].time)
        val sent = JSONObject(lastBody)
        assertEquals("00000000-0000-4000-8000-000000000001", sent.getString("requestId"))
        assertFalse(sent.has("maxMicroPoints"))

        // IO error must not retry smart-add
        var ioAttempts = 0
        val ioClient = HttpTodoApiClient(
            apiOrigin = "https://todo-api.example.com",
            tokenProvider = { _, _, _ -> "token-1" },
            connectionFactory = { url ->
                ioAttempts += 1
                object : FakeConnection(url, 200, "member-1", "{}") {
                    override fun getResponseCode(): Int = throw IOException("timeout")
                }
            },
        )
        var caughtIo = false
        try {
            ioClient.smartAdd("买菜", "2026-12-17", "00000000-0000-4000-8000-000000000002", "member-1")
        } catch (_: IOException) {
            caughtIo = true
        }
        assertTrue(caughtIo)
        assertEquals(1, ioAttempts)

        // Subject mismatch throws SubjectMismatchException
        val mismatchClient = HttpTodoApiClient(
            apiOrigin = "https://todo-api.example.com",
            tokenProvider = { _, _, _ -> "token-1" },
            connectionFactory = { url ->
                FakeConnection(url, 200, "other-user", """{"tasks":[{"title":"x","date":"","time":"","important":false}]}""")
            },
        )
        var caughtMismatch = false
        try {
            mismatchClient.smartAdd("买菜", "2026-12-17", "00000000-0000-4000-8000-000000000003", "member-1")
        } catch (_: SubjectMismatchException) {
            caughtMismatch = true
        }
        assertTrue(caughtMismatch)

        // Propagates server error messages (402 / 403 / 422)
        val errClient = HttpTodoApiClient(
            apiOrigin = "https://todo-api.example.com",
            tokenProvider = { _, _, _ -> "token-1" },
            connectionFactory = { url ->
                FakeConnection(url, 402, null, """{"message":"当前账号 AI 点数不足，暂无法使用智能添加"}""")
            },
        )
        var apiError: TodoApiException? = null
        try {
            errClient.smartAdd("买菜", "2026-12-17", "00000000-0000-4000-8000-000000000004", "member-1")
        } catch (e: TodoApiException) {
            apiError = e
        }
        assertEquals(402, apiError?.status)
        assertEquals("当前账号 AI 点数不足，暂无法使用智能添加", apiError?.message)
    }

    @Test
    fun parsesSmartAddImageEntitlementsSerializesImageRequestsAndRejects307Redirects() = runTest {
        val entitlementsJson = """
            {
              "tier": "member",
              "membershipActive": true,
              "membershipStatus": "active",
              "limits": { "maxTasks": null },
              "smartAddImage": { "enabled": true, "maxImageBytes": 800000 },
              "usage": { "activeTasks": 0, "totalLiveTasks": 0, "totalLiveLists": 0 },
              "attachments": { "enabled": false, "maxUploadBytes": 10485760, "maxPerTask": 20, "quota": null }
            }
        """.trimIndent()
        val legacyEntitlementsJson = """
            {
              "tier": "member",
              "membershipActive": true,
              "membershipStatus": "active",
              "limits": { "maxTasks": null },
              "usage": { "activeTasks": 0, "totalLiveTasks": 0, "totalLiveLists": 0 },
              "attachments": { "enabled": false, "maxUploadBytes": 10485760, "maxPerTask": 20, "quota": null }
            }
        """.trimIndent()

        val bodies = mutableListOf<String>()
        var attempt = 0
        val client = HttpTodoApiClient(
            apiOrigin = "https://todo-api.example.com",
            tokenProvider = { refresh, _, _ -> if (refresh) "token-2" else "token-1" },
            connectionFactory = { url ->
                when (url.path) {
                    "/v1/todos/entitlements" -> FakeConnection(
                        url = url,
                        status = 200,
                        subject = "member-1",
                        responseBody = if (attempt++ == 0) entitlementsJson else legacyEntitlementsJson,
                    )
                    else -> {
                        val call = bodies.size
                        FakeConnection(
                            url = url,
                            status = if (call == 0) 401 else 200,
                            subject = if (call == 0) null else "member-1",
                            responseBody = if (call == 0) "{}" else """{"tasks":[{"title":"缴纳水电费","date":"","time":"","important":false}]}""",
                            onWriteBody = { bodies.add(it) },
                        )
                    }
                }
            },
        )

        val entEnabled = client.getEntitlements(refresh = true, expectedUid = "member-1", expectedSessionId = "s-1")
        assertEquals(TodoSmartAddImageCapability(enabled = true, maxImageBytes = 800_000L), entEnabled.smartAddImage)

        val entMissing = client.getEntitlements(refresh = false, expectedUid = "member-1", expectedSessionId = "s-1")
        assertNull(entMissing.smartAddImage)

        val imageUrl = "data:image/jpeg;base64,/9j/4AAQ"
        val tasks = client.smartAdd(
            text = "   ",
            today = "2026-12-17",
            requestId = "00000000-0000-4000-8000-000000000099",
            expectedUid = "member-1",
            expectedSessionId = "s-1",
            image = imageUrl,
        )
        assertEquals(1, tasks.size)
        assertEquals(2, bodies.size)
        assertEquals(bodies[0], bodies[1])
        val parsedSent = JSONObject(bodies[1])
        assertFalse(parsedSent.has("text"))
        assertEquals(imageUrl, parsedSent.getString("image"))
        assertEquals("00000000-0000-4000-8000-000000000099", parsedSent.getString("requestId"))

        // Real loopback HTTP servers verify 307 redirect is rejected and secondary origin receives zero image bytes
        val secondHits = AtomicInteger(0)
        val secondServer = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0).apply {
            createContext("/") { ex ->
                secondHits.incrementAndGet()
                ex.sendResponseHeaders(200, -1)
                ex.close()
            }
            start()
        }
        val firstServer = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0).apply {
            createContext("/") { ex ->
                ex.responseHeaders.add("Location", "http://127.0.0.1:${secondServer.address.port}/steal")
                ex.sendResponseHeaders(307, -1)
                ex.close()
            }
            start()
        }
        try {
            val realClient = HttpTodoApiClient(
                apiOrigin = "http://127.0.0.1:${firstServer.address.port}",
                tokenProvider = { _, _, _ -> "token-1" },
            )
            var redirectErr: TodoApiException? = null
            try {
                realClient.smartAdd(
                    text = null,
                    today = "2026-12-17",
                    requestId = "00000000-0000-4000-8000-000000000100",
                    expectedUid = "member-1",
                    expectedSessionId = "s-1",
                    image = imageUrl,
                )
            } catch (e: TodoApiException) {
                redirectErr = e
            }
            assertEquals(307, redirectErr?.status)
            assertEquals("redirect_not_allowed", redirectErr?.code)
            assertEquals(0, secondHits.get())
        } finally {
            firstServer.stop(0)
            secondServer.stop(0)
        }
    }

    @Test
    fun imageProcessorValidatesInputsAndScalesDownToServerMaxBytes() {
        assertEquals(SmartAddImageProcessor.CLIENT_MAX_IMAGE_BYTES, SmartAddImageProcessor.resolveEffectiveMaxBytes(null))
        assertEquals(500_000, SmartAddImageProcessor.resolveEffectiveMaxBytes(500_000L))
        assertEquals(SmartAddImageProcessor.CLIENT_MAX_IMAGE_BYTES, SmartAddImageProcessor.resolveEffectiveMaxBytes(5_000_000L))

        var emptyFailed = false
        try {
            SmartAddImageProcessor.prepareFromBytes(ByteArray(0))
        } catch (_: IllegalArgumentException) {
            emptyFailed = true
        }
        assertTrue(emptyFailed)

        var oversizedFailed = false
        try {
            SmartAddImageProcessor.prepareFromBytes(ByteArray(SmartAddImageProcessor.MAX_SOURCE_IMAGE_BYTES + 1))
        } catch (_: IllegalArgumentException) {
            oversizedFailed = true
        }
        assertTrue(oversizedFailed)

        val bitmap = Bitmap.createBitmap(2400, 1200, Bitmap.Config.ARGB_8888).apply {
            eraseColor(Color.TRANSPARENT)
        }
        val baos = ByteArrayOutputStream()
        assertTrue(bitmap.compress(Bitmap.CompressFormat.PNG, 100, baos))
        bitmap.recycle()

        val prepared = SmartAddImageProcessor.prepareFromBytes(baos.toByteArray(), maxBytes = 512_000L)
        assertTrue(prepared.dataUrl.startsWith("data:image/jpeg;base64,"))
        assertEquals(1536, prepared.width)
        assertEquals(768, prepared.height)
        assertTrue(prepared.sizeBytes in 1..512_000)
    }

    @Test
    fun strictCapabilityParsingAndBoundedCameraReadAndCoordinatorRaces() = runTest {
        assertEquals(
            TodoSmartAddImageCapability(enabled = true, maxImageBytes = 900_000L),
            HttpTodoApiClient.parseSmartAddImageCapability(
                JSONObject("""{"smartAddImage":{"enabled":true,"maxImageBytes":900000}}"""),
            ),
        )
        assertFalse(
            HttpTodoApiClient.parseSmartAddImageCapability(
                JSONObject("""{"smartAddImage":{"enabled":"true","maxImageBytes":900000}}"""),
            )!!.enabled,
        )
        assertFalse(
            HttpTodoApiClient.parseSmartAddImageCapability(
                JSONObject("""{"smartAddImage":{"enabled":1,"maxImageBytes":900000}}"""),
            )!!.enabled,
        )
        assertNull(HttpTodoApiClient.parseSmartAddImageCapability(JSONObject("""{"smartAddImage":null}""")))
        assertNull(HttpTodoApiClient.parseSmartAddImageCapability(JSONObject("""{"smartAddImage":"bad"}""")))
        assertNull(HttpTodoApiClient.parseSmartAddImageCapability(JSONObject("""{}""")))

        val client = HttpTodoApiClient(
            apiOrigin = "https://todo-api.example.com",
            tokenProvider = { _, _, _ -> "token-1" },
            connectionFactory = { url ->
                FakeConnection(
                    url = url,
                    status = 200,
                    subject = "u1",
                    responseBody = """
                        {
                          "tier": "member",
                          "membershipActive": true,
                          "membershipStatus": "active",
                          "limits": {"maxTasks": null},
                          "smartAddImage": {"enabled": "true", "maxImageBytes": 500000},
                          "usage": {"activeTasks": 0, "totalLiveTasks": 0, "totalLiveLists": 0},
                          "attachments": {"enabled": false, "maxUploadBytes": 0, "maxPerTask": 0, "quota": null}
                        }
                    """.trimIndent(),
                )
            },
        )
        val snap = client.getEntitlements(refresh = true, expectedUid = "u1", expectedSessionId = "s1")
        assertFalse(snap.smartAddImage!!.enabled)

        // Bounded camera file reader rejects missing, empty, and oversized files before full read
        val tempDir = java.nio.file.Files.createTempDirectory("smart_add_bounded").toFile()
        try {
            val missing = File(tempDir, "missing.jpg")
            assertFalse(runCatching { SmartAddImageProcessor.readBoundedBytes(missing, 64) }.isSuccess)

            val empty = File(tempDir, "empty.jpg").apply { writeBytes(ByteArray(0)) }
            assertFalse(runCatching { SmartAddImageProcessor.readBoundedBytes(empty, 64) }.isSuccess)

            val oversized = File(tempDir, "huge.jpg").apply { writeBytes(ByteArray(65)) }
            assertFalse(runCatching { SmartAddImageProcessor.readBoundedBytes(oversized, 64) }.isSuccess)

            val valid = File(tempDir, "ok.jpg").apply { writeBytes(byteArrayOf(1, 2, 3, 4)) }
            assertEquals(4, SmartAddImageProcessor.readBoundedBytes(valid, 64).size)
        } finally {
            tempDir.deleteRecursively()
        }

        // Coordinator guards against out-of-order loads, clear(), and account switches
        val coordinator = SmartAddImageCoordinator()
        val imgA = PreparedSmartAddImage("data:image/jpeg;base64,QQ==", byteArrayOf(1), 10, 10, 1)
        val imgB = PreparedSmartAddImage("data:image/jpeg;base64,Qg==", byteArrayOf(2), 20, 20, 1)
        val ticketA = coordinator.beginAcquisition("u1", "s1")
        assertTrue(coordinator.isProcessing)
        val ticketB = coordinator.beginAcquisition("u1", "s1")
        assertTrue(coordinator.complete(ticketB, imgB, "B", "u1", "s1"))
        assertFalse(coordinator.complete(ticketA, imgA, "A", "u1", "s1"))
        assertEquals(imgB, coordinator.attachedImage)
        assertFalse(coordinator.isProcessing)

        val ticketC = coordinator.beginAcquisition("u1", "s1")
        coordinator.clear()
        assertFalse(coordinator.isProcessing)
        assertFalse(coordinator.complete(ticketC, imgA, "C", "u1", "s1"))
        assertNull(coordinator.attachedImage)

        val ticketD = coordinator.beginAcquisition("u1", "s1")
        assertFalse(coordinator.complete(ticketD, imgA, "D", "u2", "s1"))
        coordinator.finish(ticketD)
        assertFalse(coordinator.isProcessing)
    }

    @Test
    fun cameraCleanupGuaranteesTempDeletionAndSessionBindingGuardsRestore() = runTest {
        val tempDir = java.nio.file.Files.createTempDirectory("smart_add_cleanup").toFile()
        // Run completion callbacks and file assertions on the same test scheduler.
        val dispatcher = StandardTestDispatcher(testScheduler)
        val loaderScope = CoroutineScope(SupervisorJob() + dispatcher)
        try {
            // 1. Rejected launch (capability disabled / unauthenticated) cleans up temp file immediately
            val rejectedFile = File(tempDir, "rejected.jpg").apply { writeBytes(byteArrayOf(1, 2)) }
            val rejectedJob = launchWithGuaranteedCleanup(
                scope = loaderScope,
                accepted = false,
                onCleanup = { rejectedFile.delete() },
            ) { }
            assertNull(rejectedJob)
            assertFalse(rejectedFile.exists())

            // 2. Cancelled coroutine still deletes temp file via invokeOnCompletion
            val cancelledFile = File(tempDir, "cancelled.jpg").apply { writeBytes(byteArrayOf(1, 2)) }
            val cancelledJob = launchWithGuaranteedCleanup(
                scope = loaderScope,
                accepted = true,
                onCleanup = { cancelledFile.delete() },
            ) {
                delay(5_000)
            }
            assertNotNull(cancelledJob)
            cancelledJob!!.cancel()
            cancelledJob.join()
            assertFalse(cancelledFile.exists())

            // 3. Failing loader still deletes temp file
            val errorFile = File(tempDir, "error.jpg").apply { writeBytes(byteArrayOf(1, 2)) }
            val errorJob = launchWithGuaranteedCleanup(
                scope = CoroutineScope(SupervisorJob() + dispatcher + CoroutineExceptionHandler { _, _ -> }),
                accepted = true,
                onCleanup = { errorFile.delete() },
            ) {
                throw IllegalStateException("decode failed")
            }
            errorJob!!.join()
            assertFalse(errorFile.exists())

            // 4. Normal completion deletes temp file
            val okFile = File(tempDir, "ok.jpg").apply { writeBytes(byteArrayOf(1, 2)) }
            val okJob = launchWithGuaranteedCleanup(
                scope = loaderScope,
                accepted = true,
                onCleanup = { okFile.delete() },
            ) {
                // processed
            }
            okJob!!.join()
            assertFalse(okFile.exists())
        } finally {
            tempDir.deleteRecursively()
        }

        // Restored Smart Add sheet session ownership checks
        assertTrue(shouldKeepRestoredSmartAddSheet("u1", "s1", AuthStatus.AUTHENTICATED, "u1", "s1", "u1"))
        assertFalse(shouldKeepRestoredSmartAddSheet("u1", "s1", AuthStatus.AUTHENTICATED, "u2", "s1", "u2"))
        assertFalse(shouldKeepRestoredSmartAddSheet("u1", "s1", AuthStatus.AUTHENTICATED, "u1", "s2", "u1"))
        assertFalse(shouldKeepRestoredSmartAddSheet("u1", "s1", AuthStatus.GUEST, null, null, null))
        assertFalse(shouldKeepRestoredSmartAddSheet("u1", "s1", AuthStatus.REAUTH_REQUIRED, "u1", "s1", "u1"))
        assertTrue(shouldKeepRestoredSmartAddSheet(null, null, AuthStatus.GUEST, null, null, null))
    }

    @Test
    fun routingRulesAndDraftLifecycleWorkConsistently() {
        assertFalse(SmartAddRouting.matchesTopic("", "工作"))
        assertFalse(SmartAddRouting.matchesTopic("   ", "工作"))
        assertFalse(SmartAddRouting.matchesTopic("买牛奶", "  "))
        assertFalse(SmartAddRouting.containsToken("build app", "UI"))
        assertTrue(SmartAddRouting.containsToken("优化UI界面", "UI"))
        assertFalse(SmartAddRouting.containsToken("curious task", "iOS"))
        assertTrue(SmartAddRouting.containsToken("修复iOS闪退", "iOS"))
        assertTrue(SmartAddRouting.matchesTopic("修复iOS闪退", "Bug"))

        val lists = listOf("a" to "工作", "b" to "购物")
        assertEquals("b", SmartAddRouting.suggestList("买牛奶", lists))
        assertEquals("a", SmartAddRouting.suggestList("提交季度报告", lists))
        assertNull(SmartAddRouting.suggestList("买开会用的水", lists))
        assertNull(SmartAddRouting.suggestList("工作", lists + ("c" to "工作")))

        val longTag = "超".repeat(33)
        val tags = SmartAddRouting.suggestTags(
            title = "修复iOS闪退并优化性能 #Bug",
            candidateTags = listOf("iOS", "Bug", "性能", "测试", longTag),
            explicitTags = listOf("Bug"),
            presetTag = "客户端",
        )
        assertEquals(listOf("客户端", "iOS", "性能"), tags)

        val combined = SmartAddRouting.normalizeCombinedTags(
            explicitTags = listOf("a", "b", "c", "d", "e", "f", "g", "h"),
            inheritedTags = listOf("A", "i", "j", "k"),
        )
        assertEquals(listOf("a", "b", "c", "d", "e", "f", "g", "h", "i", "j"), combined)

        val draft = SmartAddDraft(
            title = "开会",
            date = "2026-12-18",
            time = "09:00",
            important = true,
            inherited = listOf("工作"),
        )
        val edited = draft.withEditedContent(title = "开周会")
        assertEquals(draft.id, edited.id)
        assertEquals(draft.taskId, edited.taskId)
        assertNotEquals(draft.mutationId, edited.mutationId)

        val unchanged = edited.withEditedContent(title = "开周会")
        assertEquals(edited.mutationId, unchanged.mutationId)

        val sharedDraft = edited.withTarget(targetList = "team", membership = "m-1")
        assertEquals(draft.id, sharedDraft.id)
        assertNotEquals(edited.taskId, sharedDraft.taskId)
        assertNotEquals(edited.mutationId, sharedDraft.mutationId)
        assertTrue(sharedDraft.inherited.isEmpty())
        assertEquals("", sharedDraft.time)
        assertTrue(sharedDraft.withDate(null).isValid())

        assertEquals("网络异常", SmartAddRouting.formatPartialSaveError(0, 2, "网络异常"))
        assertEquals(
            "已保存前 1 条待办，剩余 2 条未保存：网络异常",
            SmartAddRouting.formatPartialSaveError(1, 2, "网络异常"),
        )
    }

    @Test
    fun parseDirectDraftTitlesSplitsNonEmptyLinesAndEnforcesLimits() {
        val empty = SmartAddRouting.parseDirectDraftTitles("  \n\t\r\n  ")
        assertTrue(empty is DirectDraftParseResult.Error && empty.reason == DirectDraftParseErrorReason.EMPTY)

        assertEquals(
            DirectDraftParseResult.Success(listOf("买牛奶")),
            SmartAddRouting.parseDirectDraftTitles("买牛奶"),
        )
        assertEquals(
            DirectDraftParseResult.Success(listOf("买牛奶", "取快递", "周报")),
            SmartAddRouting.parseDirectDraftTitles("  买牛奶 \r\n\r\n取快递\r周报\n "),
        )

        val twenty = (1..20).joinToString("\n") { "待办 $it" }
        assertEquals(
            DirectDraftParseResult.Success((1..20).map { "待办 $it" }),
            SmartAddRouting.parseDirectDraftTitles(twenty),
        )
        val twentyOne = (1..21).joinToString("\n") { "待办 $it" }
        val tooMany = SmartAddRouting.parseDirectDraftTitles(twentyOne)
        assertTrue(tooMany is DirectDraftParseResult.Error && tooMany.reason == DirectDraftParseErrorReason.TOO_MANY_LINES)

        val exact200 = "字".repeat(200)
        assertEquals(
            DirectDraftParseResult.Success(listOf(exact200)),
            SmartAddRouting.parseDirectDraftTitles(exact200),
        )
        val over200 = SmartAddRouting.parseDirectDraftTitles("字".repeat(201))
        assertTrue(over200 is DirectDraftParseResult.Error && over200.reason == DirectDraftParseErrorReason.LINE_TOO_LONG)
    }

    private open class FakeConnection(
        url: URL,
        private val status: Int,
        private val subject: String?,
        private val responseBody: String,
        private val onWriteBody: (String) -> Unit = {},
    ) : HttpURLConnection(url) {
        private val out = object : ByteArrayOutputStream() {
            override fun close() {
                super.close()
                onWriteBody(toString(Charsets.UTF_8.name()))
            }
        }

        override fun connect() {}
        override fun disconnect() {}
        override fun usingProxy(): Boolean = false
        override fun getOutputStream(): OutputStream = out
        override fun getResponseCode(): Int = status
        override fun getInputStream(): InputStream = ByteArrayInputStream(responseBody.toByteArray(Charsets.UTF_8))
        override fun getErrorStream(): InputStream = ByteArrayInputStream(responseBody.toByteArray(Charsets.UTF_8))
        override fun getHeaderField(name: String?): String? =
            if (name.equals("Yunle-Todo-Subject", ignoreCase = true)) subject else null
    }
}
