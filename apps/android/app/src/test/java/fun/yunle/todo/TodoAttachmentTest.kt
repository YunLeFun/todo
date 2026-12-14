package `fun`.yunle.todo

import `fun`.yunle.todo.data.model.TodoCloudAttachment
import `fun`.yunle.todo.data.model.TodoJson
import `fun`.yunle.todo.data.model.TodoRecord
import `fun`.yunle.todo.data.model.TodoRecordKind
import `fun`.yunle.todo.data.sync.HttpTodoAttachmentApi
import `fun`.yunle.todo.data.sync.SubjectMismatchException
import `fun`.yunle.todo.data.sync.TodoAttachmentApi
import `fun`.yunle.todo.data.sync.TodoAttachmentCommitResponse
import `fun`.yunle.todo.data.sync.TodoAttachmentDownloadResponse
import `fun`.yunle.todo.data.sync.TodoAttachmentImageInspector
import `fun`.yunle.todo.data.sync.TodoAttachmentManager
import `fun`.yunle.todo.data.sync.TodoAttachmentPresignResponse
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.io.OutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.nio.file.Files

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class TodoAttachmentTest {

    @Test
    fun parseAndUpdateTaskJsonPreservesAttachmentsAndUnknownKeys() {
        val rawJson = """
            {
              "title": "报销凭证",
              "status": "notStarted",
              "customUnknown": {"k": 42},
              "attachments": [
                {
                  "id": "att_1",
                  "name": "receipt.png",
                  "contentType": "image/png",
                  "size": 2048,
                  "sha256": "deadbeef",
                  "width": 800,
                  "height": 600,
                  "createdAt": "2026-12-10T08:00:00Z"
                }
              ]
            }
        """.trimIndent()
        val parsed = TodoJson.parseTaskValue(rawJson)
        assertEquals(1, parsed.attachments.size)
        val att = parsed.attachments.first()
        assertEquals("att_1", att.id)
        assertEquals("receipt.png", att.name)
        assertEquals("image/png", att.contentType)
        assertEquals(2048L, att.size)
        assertEquals(800, att.width)
        assertEquals(600, att.height)

        val updatedJson = TodoJson.updateTaskJson(
            existingRawJson = rawJson,
            title = "更新后的标题",
        )
        val reparsed = TodoJson.parseTaskValue(updatedJson)
        assertEquals("更新后的标题", reparsed.title)
        assertEquals(1, reparsed.attachments.size)
        assertEquals("att_1", reparsed.attachments.first().id)
        assertTrue(updatedJson.contains("customUnknown"))
    }

    @Test
    fun imageInspectorDetectsSupportedFormatsAndMetadata() {
        val png = byteArrayOf(
            0x89.toByte(), 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A,
            0x00, 0x00, 0x00, 0x0D,
        )
        val jpeg = byteArrayOf(0xFF.toByte(), 0xD8.toByte(), 0xFF.toByte(), 0xE0.toByte())
        val webp = "RIFF\u0000\u0000\u0000\u0000WEBP".toByteArray(Charsets.US_ASCII)
        val gif = "GIF89a\u0001\u0000".toByteArray(Charsets.US_ASCII)
        val heic = byteArrayOf(
            0x00, 0x00, 0x00, 0x18,
            'f'.code.toByte(), 't'.code.toByte(), 'y'.code.toByte(), 'p'.code.toByte(),
            'h'.code.toByte(), 'e'.code.toByte(), 'i'.code.toByte(), 'c'.code.toByte(),
        )
        val unknown = "plain text".toByteArray(Charsets.UTF_8)

        assertEquals("image/png", TodoAttachmentImageInspector.detectContentType(png))
        assertEquals("image/jpeg", TodoAttachmentImageInspector.detectContentType(jpeg))
        assertEquals("image/webp", TodoAttachmentImageInspector.detectContentType(webp))
        assertEquals("image/gif", TodoAttachmentImageInspector.detectContentType(gif))
        assertEquals("image/heic", TodoAttachmentImageInspector.detectContentType(heic))
        assertNull(TodoAttachmentImageInspector.detectContentType(unknown))

        assertEquals("png", TodoAttachmentImageInspector.extensionForContentType("image/png"))
        assertEquals("jpg", TodoAttachmentImageInspector.extensionForContentType("image/jpeg"))
        assertEquals("heic", TodoAttachmentImageInspector.extensionForContentType("image/heic"))

        assertEquals(
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
            TodoAttachmentImageInspector.sha256Hex(byteArrayOf()),
        )
        assertEquals("512 B", TodoAttachmentImageInspector.formatFileSize(512))
        assertEquals("1.5 KB", TodoAttachmentImageInspector.formatFileSize(1536))
    }

    @Test
    fun attachmentManagerLifecycleAndSessionIsolation() = runBlocking {
        val tempDir = Files.createTempDirectory("todo_att_mgr_test").toFile()
        try {
            val baos = ByteArrayOutputStream()
            val image = java.awt.image.BufferedImage(1, 1, java.awt.image.BufferedImage.TYPE_INT_ARGB)
            javax.imageio.ImageIO.write(image, "png", baos)
            val pngBytes = baos.toByteArray()
            val att = TodoCloudAttachment(
                id = "att-1",
                name = "shot.png",
                contentType = "image/png",
                size = pngBytes.size.toLong(),
                sha256 = TodoAttachmentImageInspector.sha256Hex(pngBytes),
            )
            var deletedAttId: String? = null
            val fakeApi = object : TodoAttachmentApi {
                override suspend fun presignUpload(
                    taskId: String,
                    mutationId: String,
                    filename: String,
                    contentType: String,
                    size: Long,
                    sha256: String,
                    width: Int?,
                    height: Int?,
                    expectedUid: String?,
                    expectedSessionId: String?,
                ) = TodoAttachmentPresignResponse(
                    attachmentId = "att-1",
                    uploadUrl = "https://cos.example.test/upload",
                    method = "PUT",
                    headers = mapOf("x-cos-meta-test" to "1"),
                    expiresAt = "2026-12-14T12:00:00Z",
                )

                override suspend fun uploadBytes(
                    uploadUrl: String,
                    method: String,
                    headers: Map<String, String>,
                    bytes: ByteArray,
                ) = Unit

                override suspend fun commitUpload(
                    taskId: String,
                    attachmentId: String,
                    mutationId: String,
                    expectedUid: String?,
                    expectedSessionId: String?,
                ) = TodoAttachmentCommitResponse(
                    attachment = att,
                    record = TodoRecord(
                        id = taskId,
                        kind = TodoRecordKind.TASK,
                        version = 2,
                        valueJson = """{"title":"t","status":"notStarted","attachments":[{"id":"att-1","name":"shot.png","contentType":"image/png","size":${pngBytes.size},"sha256":"${att.sha256}"}]}""",
                        updatedAt = "2026-12-14T12:00:00Z",
                    ),
                )

                override suspend fun getDownloadUrl(
                    attachmentId: String,
                    expectedUid: String?,
                    expectedSessionId: String?,
                ) = TodoAttachmentDownloadResponse(
                    downloadUrl = "https://cos.example.test/dl/$attachmentId",
                    expiresAt = "2026-12-14T12:00:00Z",
                )

                override suspend fun downloadBytes(downloadUrl: String): ByteArray = pngBytes

                override suspend fun deleteAttachment(
                    taskId: String,
                    attachmentId: String,
                    expectedUid: String?,
                    expectedSessionId: String?,
                ): TodoRecord {
                    deletedAttId = attachmentId
                    return TodoRecord(
                        id = taskId,
                        kind = TodoRecordKind.TASK,
                        version = 3,
                        valueJson = """{"title":"t","status":"notStarted"}""",
                        updatedAt = "2026-12-14T12:05:00Z",
                    )
                }
            }

            val manager = TodoAttachmentManager(fakeApi, tempDir)
            manager.setSession("uid_alice", "sess_1")

            val uploaded = manager.uploadImage(pngBytes, "shot.png", "task-1")
            assertNotNull(uploaded)
            assertEquals(2, uploaded!!.version)
            val cachedPath = manager.uiState.value.cachedPathsById["att-1"]
            assertNotNull(cachedPath)
            assertTrue(java.io.File(cachedPath!!).exists())

            val loadedFile = manager.loadImageFile(att)
            assertNotNull(loadedFile)
            assertArrayEquals(pngBytes, loadedFile!!.readBytes())

            // Switching session resets UI state and isolates user cache
            manager.setSession("uid_bob", "sess_2")
            assertTrue(manager.uiState.value.cachedPathsById.isEmpty())

            // Session pinning rejects mismatched expectedUid / expectedSessionId without issuing API calls
            deletedAttId = null
            assertNull(
                manager.uploadImage(
                    bytes = pngBytes,
                    filename = "shot.png",
                    taskId = "task-1",
                    expectedUid = "uid_alice",
                    expectedSessionId = "sess_1",
                ),
            )
            assertNull(
                manager.deleteAttachment(
                    taskId = "task-1",
                    attachmentId = "att-1",
                    expectedUid = "uid_bob",
                    expectedSessionId = "sess_1",
                ),
            )
            assertNull(deletedAttId)

            // Deleting under Bob deletes from fakeApi and cleans Bob's cache
            val afterDelete = manager.deleteAttachment("task-1", "att-1", expectedUid = "uid_bob", expectedSessionId = "sess_2")
            assertNotNull(afterDelete)
            assertEquals("att-1", deletedAttId)
            assertFalse(manager.uiState.value.cachedPathsById.containsKey("att-1"))

            manager.reset()
            assertNull(manager.uploadImage(pngBytes, "shot.png", "task-1"))
            assertNotNull(manager.uiState.value.lastError)
        } finally {
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun httpApiParsesUrlFieldAndRejectsSubjectMismatch() = runBlocking {
        val okConn = StubHttpURLConnection(
            url = URL("https://api.example.test/v1/todos/attachments/att_1/download-url"),
            code = 200,
            responseBody = """{"url":"https://cos.example.test/object","expiresAt":"2026-12-14T12:00:00Z"}""",
            headers = mapOf("Yunle-Todo-Subject" to "uid_1"),
        )
        val okApi = HttpTodoAttachmentApi(
            apiOrigin = "https://api.example.test",
            tokenProvider = { _, _, _ -> "token-123" },
            connectionFactory = { okConn },
            retryDelaysMs = emptyList(),
        )
        val dl = okApi.getDownloadUrl("att_1", expectedUid = "uid_1", expectedSessionId = "s_1")
        assertEquals("https://cos.example.test/object", dl.downloadUrl)
        assertEquals("2026-12-14T12:00:00Z", dl.expiresAt)

        val mismatchConn = StubHttpURLConnection(
            url = URL("https://api.example.test/v1/todos/attachments/att_1/download-url"),
            code = 200,
            responseBody = """{"url":"https://cos.example.test/object","expiresAt":"2026-12-14T12:00:00Z"}""",
            headers = mapOf("Yunle-Todo-Subject" to "uid_other"),
        )
        val mismatchApi = HttpTodoAttachmentApi(
            apiOrigin = "https://api.example.test",
            tokenProvider = { _, _, _ -> "token-123" },
            connectionFactory = { mismatchConn },
            retryDelaysMs = emptyList(),
        )
        var thrown: Throwable? = null
        try {
            mismatchApi.getDownloadUrl("att_1", expectedUid = "uid_1", expectedSessionId = "s_1")
        } catch (e: Throwable) {
            thrown = e
        }
        assertTrue(thrown is SubjectMismatchException)
    }

    private class StubHttpURLConnection(
        url: URL,
        private val code: Int,
        private val responseBody: String,
        private val headers: Map<String, String> = emptyMap(),
    ) : HttpURLConnection(url) {
        private val out = ByteArrayOutputStream()

        override fun connect() = Unit
        override fun disconnect() = Unit
        override fun usingProxy(): Boolean = false
        override fun getResponseCode(): Int = code
        override fun getOutputStream(): OutputStream = out
        override fun getInputStream(): InputStream = ByteArrayInputStream(responseBody.toByteArray(Charsets.UTF_8))
        override fun getErrorStream(): InputStream = ByteArrayInputStream(responseBody.toByteArray(Charsets.UTF_8))
        override fun getHeaderField(name: String?): String? = headers[name]
    }
}
