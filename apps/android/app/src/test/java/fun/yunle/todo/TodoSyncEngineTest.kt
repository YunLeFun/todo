package `fun`.yunle.todo

import `fun`.yunle.todo.data.local.SqliteTodoLocalStore
import `fun`.yunle.todo.data.model.MutationSuccessResponse
import `fun`.yunle.todo.data.model.QueuedMutation
import `fun`.yunle.todo.data.model.SyncNotice
import `fun`.yunle.todo.data.model.SyncPageResponse
import `fun`.yunle.todo.data.model.TodoJson
import `fun`.yunle.todo.data.model.TodoRecord
import `fun`.yunle.todo.data.model.TodoRecordKind
import `fun`.yunle.todo.data.model.TodoStatus
import `fun`.yunle.todo.data.sync.HttpTodoApiClient
import `fun`.yunle.todo.data.sync.SubjectMismatchException
import `fun`.yunle.todo.data.sync.SyncRunFailure
import `fun`.yunle.todo.data.sync.TodoApiClient
import `fun`.yunle.todo.data.sync.TodoApiException
import `fun`.yunle.todo.data.sync.TodoSyncEngine
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.io.ByteArrayInputStream
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class TodoSyncEngineTest {

    @Test
    fun enqueueMutationWritesQueueWithLowercaseIdAndSyncFlushesFifo() = runTest {
        val store = SqliteTodoLocalStore(RuntimeEnvironment.getApplication())
        val appliedOrder = mutableListOf<String>()
        var pullCalls = 0

        val fakeApi = object : TodoApiClient {
            override suspend fun sync(cursor: String, limit: Int, expectedUid: String?, expectedSessionId: String?): SyncPageResponse {
                pullCalls += 1
                return if (cursor == "0") {
                    // Includes an outdated version of task-abc that should be skipped while pending mutation exists.
                    SyncPageResponse(
                        records = listOf(
                            TodoRecord(
                                id = "task-abc",
                                kind = TodoRecordKind.TASK,
                                version = 0,
                                valueJson = TodoJson.buildNewTaskJson("云端旧值"),
                                updatedAt = "2026-12-01T07:00:00Z",
                            ),
                        ),
                        cursor = "1",
                        hasMore = false,
                    )
                } else {
                    SyncPageResponse(records = emptyList(), cursor = cursor, hasMore = false)
                }
            }

            override suspend fun applyMutation(mutation: QueuedMutation, expectedUid: String?, expectedSessionId: String?): MutationSuccessResponse {
                appliedOrder.add(mutation.id)
                return MutationSuccessResponse(
                    record = TodoRecord(
                        id = mutation.id,
                        kind = mutation.kind,
                        version = mutation.version + 1,
                        valueJson = mutation.valueJson,
                        updatedAt = "2026-12-01T08:00:00Z",
                    ),
                )
            }
        }

        val engine = TodoSyncEngine(store, fakeApi)
        val optimistic = engine.enqueueMutation(
            uid = "uid-1",
            id = "TASK-ABC",
            kind = TodoRecordKind.TASK,
            expectedVersion = 0,
            valueJson = TodoJson.buildNewTaskJson("本地新值"),
            localOnly = false,
        )
        assertEquals("task-abc", optimistic.id)

        val queued = store.listMutations("uid-1")
        assertEquals(1, queued.size)
        val stableMutationId = queued.first().mutationId
        assertTrue(stableMutationId.isNotBlank())

        val result = engine.syncPartition("uid-1")
        assertEquals(1, result.flushedCount)
        assertEquals(listOf("task-abc"), appliedOrder)
        assertEquals(2, pullCalls)
        assertTrue(store.listMutations("uid-1").isEmpty())
        val finalRecord = store.getRecord("uid-1", "task-abc")
        assertNotNull(finalRecord)
        assertEquals(1, finalRecord!!.version)
        assertEquals("本地新值", TodoJson.parseTaskValue(finalRecord.valueJson!!).title)
    }

    @Test
    fun versionConflictResolvesToServerRecordWithNotice() = runTest {
        val store = SqliteTodoLocalStore(RuntimeEnvironment.getApplication())
        val serverWinner = TodoRecord(
            id = "task-conflict",
            kind = TodoRecordKind.TASK,
            version = 3,
            valueJson = TodoJson.buildNewTaskJson("云端胜出版本"),
            updatedAt = "2026-12-01T10:00:00Z",
        )

        val fakeApi = object : TodoApiClient {
            override suspend fun sync(cursor: String, limit: Int, expectedUid: String?, expectedSessionId: String?): SyncPageResponse =
                SyncPageResponse(records = emptyList(), cursor = "1", hasMore = false)

            override suspend fun applyMutation(mutation: QueuedMutation, expectedUid: String?, expectedSessionId: String?): MutationSuccessResponse {
                throw TodoApiException(
                    status = 409,
                    code = "version_conflict",
                    message = "conflict",
                    conflictRecord = serverWinner,
                )
            }
        }

        val engine = TodoSyncEngine(store, fakeApi)
        engine.enqueueMutation(
            uid = "uid-conflict",
            id = "task-conflict",
            kind = TodoRecordKind.TASK,
            expectedVersion = 1,
            valueJson = TodoJson.buildNewTaskJson("本地旧版本修改"),
            localOnly = false,
        )

        val result = engine.syncPartition("uid-conflict")
        assertEquals(0, result.flushedCount)
        assertEquals(1, result.notices.size)
        assertEquals(SyncNotice.Kind.CONFLICT, result.notices.first().kind)
        assertTrue(store.listMutations("uid-conflict").isEmpty())
        val saved = store.getRecord("uid-conflict", "task-conflict")
        assertEquals(3, saved?.version)
        assertEquals("云端胜出版本", TodoJson.parseTaskValue(saved!!.valueJson!!).title)
    }

    @Test
    fun retriable503PreservesMutationIdAndIncrementsAttempts() = runTest {
        val store = SqliteTodoLocalStore(RuntimeEnvironment.getApplication())
        val fakeApi = object : TodoApiClient {
            override suspend fun sync(cursor: String, limit: Int, expectedUid: String?, expectedSessionId: String?): SyncPageResponse =
                SyncPageResponse(records = emptyList(), cursor = cursor, hasMore = false)

            override suspend fun applyMutation(mutation: QueuedMutation, expectedUid: String?, expectedSessionId: String?): MutationSuccessResponse {
                throw TodoApiException(status = 503, code = "service_unavailable", message = "上游暂不可用")
            }
        }

        val engine = TodoSyncEngine(store, fakeApi)
        engine.enqueueMutation(
            uid = "uid-retry",
            id = "task-retry",
            kind = TodoRecordKind.TASK,
            expectedVersion = 0,
            valueJson = TodoJson.buildNewTaskJson("待重试"),
            localOnly = false,
        )
        val originalMutationId = store.listMutations("uid-retry").single().mutationId

        var caught: TodoApiException? = null
        try {
            engine.syncPartition("uid-retry")
        } catch (e: TodoApiException) {
            caught = e
        }

        assertNotNull(caught)
        assertEquals(503, caught!!.status)
        val after = store.listMutations("uid-retry").single()
        assertEquals(originalMutationId, after.mutationId)
        assertEquals(1, after.attempts)
        assertEquals("上游暂不可用", after.lastError)
    }

    @Test
    fun twoOfflineEditsToSameTaskRebaseVersionAndPreserveCompletion() = runTest {
        val store = SqliteTodoLocalStore(RuntimeEnvironment.getApplication())
        val appliedVersions = mutableListOf<Int>()

        val fakeApi = object : TodoApiClient {
            override suspend fun sync(cursor: String, limit: Int, expectedUid: String?, expectedSessionId: String?): SyncPageResponse =
                SyncPageResponse(emptyList(), "1", false)

            override suspend fun applyMutation(mutation: QueuedMutation, expectedUid: String?, expectedSessionId: String?): MutationSuccessResponse {
                appliedVersions.add(mutation.version)
                return MutationSuccessResponse(
                    TodoRecord(
                        id = mutation.id,
                        kind = mutation.kind,
                        version = mutation.version + 1,
                        valueJson = mutation.valueJson,
                        updatedAt = "2026-12-01T11:00:00Z",
                    ),
                )
            }
        }

        val engine = TodoSyncEngine(store, fakeApi)
        val createJson = TodoJson.buildNewTaskJson("买咖啡")
        engine.enqueueMutation("uid-multi", "task-m1", TodoRecordKind.TASK, 0, createJson, localOnly = false)
        val completeJson = TodoJson.updateTaskJson(createJson, status = `fun`.yunle.todo.data.model.TodoStatus.COMPLETED)
        engine.enqueueMutation("uid-multi", "task-m1", TodoRecordKind.TASK, 0, completeJson, localOnly = false)

        val result = engine.syncPartition("uid-multi")
        assertEquals(2, result.flushedCount)
        assertEquals(listOf(0, 1), appliedVersions)
        assertTrue(result.notices.isEmpty())
        val finalRec = store.getRecord("uid-multi", "task-m1")!!
        assertEquals(2, finalRec.version)
        assertTrue(TodoJson.parseTaskValue(finalRec.valueJson!!).isCompleted)
    }

    @Test
    fun inflightPullDoesNotOverwriteMutationQueuedDuringHttpSync() = runTest {
        val store = SqliteTodoLocalStore(RuntimeEnvironment.getApplication())
        val pullGate = kotlinx.coroutines.CompletableDeferred<Unit>()
        val pullStarted = kotlinx.coroutines.CompletableDeferred<Unit>()
        val postGate = kotlinx.coroutines.CompletableDeferred<Unit>()
        val postStarted = kotlinx.coroutines.CompletableDeferred<Unit>()

        val fakeApi = object : TodoApiClient {
            override suspend fun sync(cursor: String, limit: Int, expectedUid: String?, expectedSessionId: String?): SyncPageResponse {
                if (cursor == "0") {
                    pullStarted.complete(Unit)
                    pullGate.await()
                    return SyncPageResponse(
                        records = listOf(
                            TodoRecord(
                                id = "task-race",
                                kind = TodoRecordKind.TASK,
                                version = 1,
                                valueJson = TodoJson.buildNewTaskJson("云端旧标题"),
                                updatedAt = "2026-12-01T08:00:00Z",
                            ),
                        ),
                        cursor = "1",
                        hasMore = false,
                    )
                }
                return SyncPageResponse(emptyList(), cursor, false)
            }

            override suspend fun applyMutation(mutation: QueuedMutation, expectedUid: String?, expectedSessionId: String?): MutationSuccessResponse {
                postStarted.complete(Unit)
                postGate.await()
                return MutationSuccessResponse(
                    TodoRecord(
                        id = mutation.id,
                        kind = mutation.kind,
                        version = mutation.version + 1,
                        valueJson = mutation.valueJson,
                        updatedAt = "2026-12-01T09:00:00Z",
                    ),
                )
            }
        }

        store.putRecords(
            "uid-race",
            listOf(
                TodoRecord(
                    id = "task-race",
                    kind = TodoRecordKind.TASK,
                    version = 1,
                    valueJson = TodoJson.buildNewTaskJson("初始标题"),
                    updatedAt = "2026-12-01T07:00:00Z",
                ),
            ),
        )
        val engine = TodoSyncEngine(store, fakeApi)

        var syncRes: `fun`.yunle.todo.data.model.SyncRunResult? = null
        val syncJob = launch {
            syncRes = engine.syncPartition("uid-race")
        }

        pullStarted.await()
        // Enqueue a local edit WHILE the sync() HTTP pull is already in flight!
        engine.enqueueMutation(
            uid = "uid-race",
            id = "task-race",
            kind = TodoRecordKind.TASK,
            expectedVersion = 1,
            valueJson = TodoJson.buildNewTaskJson("本地并发新标题"),
            localOnly = false,
        )
        pullGate.complete(Unit)
        postStarted.await()

        // Verify pullAll did NOT temporarily overwrite the optimistic local row BEFORE applyMutation completes.
        val beforeAck = store.getRecord("uid-race", "task-race")!!
        assertEquals("本地并发新标题", TodoJson.parseTaskValue(beforeAck.valueJson!!).title)

        postGate.complete(Unit)
        syncJob.join()

        assertEquals(1, syncRes!!.flushedCount)
        val finalRec = store.getRecord("uid-race", "task-race")!!
        assertEquals("本地并发新标题", TodoJson.parseTaskValue(finalRec.valueJson!!).title)
        assertEquals(2, finalRec.version)
    }

    @Test
    fun lostReceiptFollowedByRemoteTombstoneAppliesDeletionDuringReconciliation() = runTest {
        val store = SqliteTodoLocalStore(RuntimeEnvironment.getApplication())
        val uid = "uid-tombstone"
        val taskId = "task-gone"

        store.putRecords(
            uid,
            listOf(
                TodoRecord(
                    id = taskId,
                    kind = TodoRecordKind.TASK,
                    version = 1,
                    valueJson = TodoJson.buildNewTaskJson("原始任务"),
                    updatedAt = "2026-12-01T08:00:00Z",
                ),
            ),
        )
        val engine = TodoSyncEngine(
            store,
            object : TodoApiClient {
                override suspend fun sync(cursor: String, limit: Int, expectedUid: String?, expectedSessionId: String?): SyncPageResponse {
                    return if (cursor == "0") {
                        SyncPageResponse(
                            records = listOf(
                                TodoRecord(
                                    id = taskId,
                                    kind = TodoRecordKind.TASK,
                                    version = 3,
                                    valueJson = null,
                                    updatedAt = "2026-12-01T09:30:00Z",
                                    deletedAt = "2026-12-01T09:30:00Z",
                                ),
                            ),
                            cursor = "5",
                            hasMore = false,
                        )
                    } else {
                        SyncPageResponse(emptyList(), cursor, false)
                    }
                }

                override suspend fun applyMutation(mutation: QueuedMutation, expectedUid: String?, expectedSessionId: String?): MutationSuccessResponse {
                    // Server replays the already-committed v2 receipt for the retried mutation.
                    return MutationSuccessResponse(
                        TodoRecord(
                            id = taskId,
                            kind = TodoRecordKind.TASK,
                            version = 2,
                            valueJson = TodoJson.buildNewTaskJson("本地已提交但丢失回执的标题"),
                            updatedAt = "2026-12-01T09:00:00Z",
                        ),
                    )
                }
            },
        )

        engine.enqueueMutation(
            uid = uid,
            id = taskId,
            kind = TodoRecordKind.TASK,
            expectedVersion = 1,
            valueJson = TodoJson.buildNewTaskJson("本地已提交但丢失回执的标题"),
            localOnly = false,
        )

        engine.syncPartition(uid)

        val finalRecord = store.getRecord(uid, taskId)!!
        assertEquals(3, finalRecord.version)
        assertNotNull(finalRecord.deletedAt)
        assertNull(finalRecord.valueJson)
        assertEquals("5", store.getMeta(uid).cursor)
    }

    @Test
    fun httpClientRejectsMismatchedYunleTodoSubjectHeader() = runTest {
        val mockClient = HttpTodoApiClient(
            apiOrigin = "https://todo-api.yunle.fun",
            tokenProvider = { _, _, _ -> "test-token" },
            connectionFactory = { url ->
                object : HttpURLConnection(url) {
                    override fun connect() = Unit
                    override fun disconnect() = Unit
                    override fun usingProxy(): Boolean = false
                    override fun getResponseCode(): Int = 200
                    override fun getInputStream(): InputStream =
                        ByteArrayInputStream("""{"records":[],"cursor":"0","hasMore":false}""".toByteArray())

                    override fun getHeaderField(name: String?): String? =
                        if (name.equals("Yunle-Todo-Subject", ignoreCase = true)) "other-uid" else null
                }
            },
        )
        var mismatch: SubjectMismatchException? = null
        try {
            mockClient.sync(cursor = "0", limit = 100, expectedUid = "expected-uid")
        } catch (e: SubjectMismatchException) {
            mismatch = e
        }
        assertNotNull(mismatch)
        assertEquals("expected-uid", mismatch!!.expectedUid)
        assertEquals("other-uid", mismatch.actualUid)
    }

    @Test
    fun httpClientSendsRemoveGroupOnlyWhenFlagIsSet() = runTest {
        val sentBodies = mutableListOf<String>()
        val mockClient = HttpTodoApiClient(
            apiOrigin = "https://todo-api.yunle.fun",
            tokenProvider = { _, _, _ -> "test-token" },
            connectionFactory = { url ->
                val out = java.io.ByteArrayOutputStream()
                object : HttpURLConnection(url) {
                    override fun connect() = Unit
                    override fun disconnect() = Unit
                    override fun usingProxy(): Boolean = false
                    override fun getOutputStream(): java.io.OutputStream = out
                    override fun getResponseCode(): Int {
                        sentBodies.add(out.toString(Charsets.UTF_8.name()))
                        return 200
                    }

                    override fun getInputStream(): InputStream =
                        ByteArrayInputStream(
                            """{"record":{"id":"list-1","kind":"list","version":2,"value":{"title":"清单"},"updatedAt":"2026-12-01T10:00:00Z","deletedAt":null}}""".toByteArray(),
                        )
                }
            },
        )

        mockClient.applyMutation(
            QueuedMutation(
                uid = "u1",
                mutationId = "m1",
                id = "list-1",
                kind = TodoRecordKind.LIST,
                version = 1,
                valueJson = TodoJson.buildListJson("清单"),
                createdAt = 1L,
                removeGroup = false,
            ),
            expectedUid = "u1",
        )
        mockClient.applyMutation(
            QueuedMutation(
                uid = "u1",
                mutationId = "m2",
                id = "list-1",
                kind = TodoRecordKind.LIST,
                version = 2,
                valueJson = TodoJson.buildListJson("清单"),
                createdAt = 2L,
                removeGroup = true,
            ),
            expectedUid = "u1",
        )

        val firstJson = org.json.JSONObject(sentBodies[0])
        val secondJson = org.json.JSONObject(sentBodies[1])
        assertTrue(!firstJson.has("removeGroup"))
        assertTrue(secondJson.getBoolean("removeGroup"))
    }

    @Test
    fun syncRunFailurePreservesEarlierConflictNoticesWhenLaterMutationHitsNetworkError() = runTest {
        val store = SqliteTodoLocalStore(RuntimeEnvironment.getApplication())
        val serverWinner = TodoRecord(
            id = "task-1",
            kind = TodoRecordKind.TASK,
            version = 2,
            valueJson = TodoJson.buildNewTaskJson("云端更新"),
            updatedAt = "2026-12-04T09:00:00Z",
        )
        val fakeApi = object : TodoApiClient {
            override suspend fun sync(cursor: String, limit: Int, expectedUid: String?, expectedSessionId: String?): SyncPageResponse =
                SyncPageResponse(emptyList(), "1", false)

            override suspend fun applyMutation(mutation: QueuedMutation, expectedUid: String?, expectedSessionId: String?): MutationSuccessResponse {
                return if (mutation.id == "task-1") {
                    throw TodoApiException(409, "version_conflict", "conflict", conflictRecord = serverWinner)
                } else {
                    throw java.io.IOException("network down")
                }
            }
        }

        val engine = TodoSyncEngine(store, fakeApi)
        engine.enqueueMutation("uid-partial", "task-1", TodoRecordKind.TASK, 1, TodoJson.buildNewTaskJson("本地冲突"), localOnly = false)
        engine.enqueueMutation("uid-partial", "task-2", TodoRecordKind.TASK, 0, TodoJson.buildNewTaskJson("断网任务"), localOnly = false)

        var caught: SyncRunFailure? = null
        try {
            engine.syncPartition("uid-partial")
        } catch (e: SyncRunFailure) {
            caught = e
        }

        assertNotNull(caught)
        assertTrue(caught!!.cause is java.io.IOException)
        assertEquals(1, caught.notices.size)
        assertEquals(SyncNotice.Kind.CONFLICT, caught.notices.single().kind)
        assertEquals(listOf("task-2"), store.listMutations("uid-partial").map { it.id })
    }

    @Test
    fun taskLimitExceededPreservesLocalDraftAllowsCompletionAndRetries() = runTest {
        val store = SqliteTodoLocalStore(RuntimeEnvironment.getApplication())
        val existingId = "existing-cap-task"
        val newTaskId = "new-cap-task"
        store.putRecords(
            "uid-cap",
            listOf(
                TodoRecord(
                    id = existingId,
                    kind = TodoRecordKind.TASK,
                    version = 1,
                    valueJson = TodoJson.buildNewTaskJson("已有任务"),
                    updatedAt = "2026-12-01T07:00:00Z",
                ),
            ),
        )

        var usedSlots = 1
        val maxSlots = 1
        val attemptedIds = mutableListOf<String>()

        val fakeApi = object : TodoApiClient {
            override suspend fun sync(cursor: String, limit: Int, expectedUid: String?, expectedSessionId: String?): SyncPageResponse =
                SyncPageResponse(emptyList(), "0", false)

            override suspend fun applyMutation(mutation: QueuedMutation, expectedUid: String?, expectedSessionId: String?): MutationSuccessResponse {
                attemptedIds.add(mutation.id)
                if (mutation.version == 0 && mutation.valueJson != null) {
                    if (usedSlots >= maxSlots) {
                        throw TodoApiException(402, "task_limit_exceeded", "普通用户待办条数已达 2000 条上限（含已完成）")
                    }
                    usedSlots += 1
                    return MutationSuccessResponse(
                        TodoRecord(id = mutation.id, kind = mutation.kind, version = 1, valueJson = mutation.valueJson, updatedAt = "2026-12-01T10:00:00Z"),
                    )
                }
                if (mutation.valueJson == null) usedSlots = maxOf(0, usedSlots - 1)
                return MutationSuccessResponse(
                    TodoRecord(
                        id = mutation.id,
                        kind = mutation.kind,
                        version = mutation.version + 1,
                        valueJson = mutation.valueJson,
                        updatedAt = "2026-12-01T10:00:00Z",
                        deletedAt = if (mutation.valueJson == null) "2026-12-01T10:00:00Z" else null,
                    ),
                )
            }
        }

        val engine = TodoSyncEngine(store, fakeApi)
        engine.enqueueMutation("uid-cap", newTaskId, TodoRecordKind.TASK, 0, TodoJson.buildNewTaskJson("超限草稿"), localOnly = false)
        engine.enqueueMutation(
            "uid-cap",
            existingId,
            TodoRecordKind.TASK,
            1,
            null,
            localOnly = false,
        )

        val result = engine.syncPartition("uid-cap")
        assertEquals(listOf(newTaskId, existingId, newTaskId), attemptedIds)
        assertEquals(2, result.flushedCount)
        assertTrue(store.listMutations("uid-cap").isEmpty())
        assertEquals(1, store.getRecord("uid-cap", newTaskId)?.version)

        usedSlots = 1
        val thirdId = "third-cap-task"
        engine.enqueueMutation("uid-cap", thirdId, TodoRecordKind.TASK, 0, TodoJson.buildNewTaskJson("保留草稿"), localOnly = false)
        val blockedResult = engine.syncPartition("uid-cap")
        assertTrue(blockedResult.notices.any { it.kind == SyncNotice.Kind.ERROR })
        assertEquals(listOf(thirdId), store.listMutations("uid-cap").map { it.id })
        assertNotNull(store.getRecord("uid-cap", thirdId))
    }

    @Test
    fun httpClientRetriesTransientIoExceptionOnSyncAndMutation() = runTest {
        var syncAttempts = 0
        var mutationAttempts = 0
        val mockClient = HttpTodoApiClient(
            apiOrigin = "https://todo-api.yunle.fun",
            tokenProvider = { _, _, _ -> "test-token" },
            connectionFactory = { url ->
                val out = java.io.ByteArrayOutputStream()
                object : HttpURLConnection(url) {
                    override fun connect() = Unit
                    override fun disconnect() = Unit
                    override fun usingProxy(): Boolean = false
                    override fun getOutputStream(): java.io.OutputStream = out
                    override fun getResponseCode(): Int {
                        if (url.path.endsWith("/sync")) {
                            syncAttempts += 1
                            if (syncAttempts == 1) {
                                throw java.io.IOException("connection lost")
                            }
                            return 200
                        }
                        mutationAttempts += 1
                        if (mutationAttempts == 1) {
                            throw java.io.IOException("connection lost")
                        }
                        return 200
                    }

                    override fun getInputStream(): InputStream {
                        val payload = if (url.path.endsWith("/sync")) {
                            """{"records":[],"cursor":"1","hasMore":false}"""
                        } else {
                            """{"record":{"id":"t1","kind":"task","version":1,"value":{"title":"恢复同步","status":"notStarted"},"updatedAt":"2026-12-01T10:00:00Z","deletedAt":null}}"""
                        }
                        return ByteArrayInputStream(payload.toByteArray())
                    }

                    override fun getHeaderField(name: String?): String? =
                        if (name.equals("Yunle-Todo-Subject", ignoreCase = true)) "u-retry" else null
                }
            },
            retryDelaysMs = listOf(1L),
        )

        val page = mockClient.sync(cursor = "0", limit = 100, expectedUid = "u-retry")
        assertEquals("1", page.cursor)
        assertEquals(2, syncAttempts)

        val mutated = mockClient.applyMutation(
            QueuedMutation(
                uid = "u-retry",
                mutationId = "m-retry-1",
                id = "t1",
                kind = TodoRecordKind.TASK,
                version = 0,
                valueJson = TodoJson.buildNewTaskJson("恢复同步"),
                createdAt = 1L,
                removeGroup = false,
            ),
            expectedUid = "u-retry",
        )
        assertEquals(1, mutated.record.version)
        assertEquals(2, mutationAttempts)
    }
}
