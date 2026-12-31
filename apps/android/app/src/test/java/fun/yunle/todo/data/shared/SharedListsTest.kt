package `fun`.yunle.todo.data.shared

import `fun`.yunle.todo.data.model.TodoBody
import `fun`.yunle.todo.data.model.TodoChecklistItem
import `fun`.yunle.todo.data.model.TodoCloudAttachment
import `fun`.yunle.todo.data.model.TodoDateTime
import `fun`.yunle.todo.data.model.TodoImportance
import `fun`.yunle.todo.data.model.TodoLinkedResource
import `fun`.yunle.todo.data.model.TodoRecurrence
import `fun`.yunle.todo.data.model.TodoRecurrencePattern
import `fun`.yunle.todo.data.model.TodoStatus
import `fun`.yunle.todo.data.model.TodoTaskItem
import `fun`.yunle.todo.data.model.TodoTaskValue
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
import java.net.HttpURLConnection
import java.net.URL

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class SharedListsTest {
    private class FakeSharedListApiClient : SharedListApiClient {
        var listsToReturn: List<SharedListSummary> = emptyList()
        var snapshotHandler: (suspend (listId: String, knownRevision: String?) -> SharedSnapshotFetchResult)? = null
        var mutateHandler: (suspend (listId: String, mutationId: String, taskId: String, membershipInstanceId: String, expectedVersion: Int, value: SharedTaskValue?) -> SharedMutationOutcome)? = null
        var lastKnownRevisionSent: String? = null
        val upsertProfileCalls = mutableListOf<Triple<String, String?, Boolean>>()

        override suspend fun upsertProfile(
            displayName: String,
            avatarUrl: String?,
            updateAvatar: Boolean,
            expectedUid: String?,
            expectedSessionId: String?,
        ): SharedProfileSyncResult {
            upsertProfileCalls.add(Triple(displayName, avatarUrl, updateAvatar))
            return SharedProfileSyncResult(displayName = displayName, avatarUrl = if (updateAvatar) avatarUrl else null)
        }
        override suspend fun listSharedLists(expectedUid: String?, expectedSessionId: String?): List<SharedListSummary> = listsToReturn

        override suspend fun createSharedList(
            id: String?,
            title: String,
            displayName: String?,
            avatarUrl: String?,
            expectedUid: String?,
            expectedSessionId: String?,
        ): SharedListSummary = SharedListSummary(
            id = id ?: "list-new",
            title = title,
            ownerUid = expectedUid ?: "u1",
            role = SharedListRole.OWNER,
            membershipInstanceId = "m-1",
            listRevision = "1",
            activeTaskCount = 0,
            completedTaskCount = 0,
            memberCount = 1,
            membersPreview = emptyList(),
            updatedAt = "2026-12-14T00:00:00Z",
        )

        val updateSharedListCalls = mutableListOf<Triple<String, Boolean?, List<String>?>>()
        var renameTagHandler: ((listId: String, fromTag: String, toTag: String) -> SharedRenameTagResult)? = null

        override suspend fun updateSharedList(
            listId: String,
            title: String?,
            allowCollaboratorDelete: Boolean?,
            groupTags: List<String>?,
            expectedUid: String?,
            expectedSessionId: String?,
        ): SharedListSummary {
            updateSharedListCalls.add(Triple(listId, allowCollaboratorDelete, groupTags))
            return SharedListSummary(
                id = listId,
                title = title ?: "项目 A",
                ownerUid = "u1",
                role = SharedListRole.OWNER,
                membershipInstanceId = "m-1",
                listRevision = "2",
                allowCollaboratorDelete = allowCollaboratorDelete ?: false,
                groupTags = groupTags ?: emptyList(),
                activeTaskCount = 0,
                completedTaskCount = 0,
                memberCount = 1,
                membersPreview = emptyList(),
                updatedAt = "2026-12-14T00:00:00Z",
            )
        }

        override suspend fun renameSharedListTag(
            listId: String,
            fromTag: String,
            toTag: String,
            expectedUid: String?,
            expectedSessionId: String?,
        ): SharedRenameTagResult {
            renameTagHandler?.let { return it(listId, fromTag, toTag) }
            val updated = SharedListSummary(
                id = listId,
                title = "项目 A",
                ownerUid = "u1",
                role = SharedListRole.OWNER,
                membershipInstanceId = "m-1",
                listRevision = "3",
                allowCollaboratorDelete = false,
                groupTags = listOf(toTag),
                activeTaskCount = 0,
                completedTaskCount = 0,
                memberCount = 1,
                membersPreview = emptyList(),
                updatedAt = "2026-12-14T00:00:00Z",
            )
            listsToReturn = listOf(updated)
            return SharedRenameTagResult(list = updated, fromTag = fromTag, toTag = toTag, updatedTaskCount = 1)
        }

        override suspend fun renameSharedList(listId: String, title: String, expectedUid: String?, expectedSessionId: String?): SharedListSummary =
            updateSharedList(listId, title, null, null, expectedUid, expectedSessionId)

        override suspend fun dissolveSharedList(listId: String, expectedUid: String?, expectedSessionId: String?) {}

        override suspend fun fetchSnapshot(
            listId: String,
            knownRevision: String?,
            expectedUid: String?,
            expectedSessionId: String?,
        ): SharedSnapshotFetchResult {
            lastKnownRevisionSent = knownRevision
            return snapshotHandler?.invoke(listId, knownRevision)
                ?: SharedSnapshotFetchResult.NotModified(knownRevision)
        }

        override suspend fun mutateTask(
            listId: String,
            mutationId: String,
            taskId: String,
            membershipInstanceId: String,
            expectedVersion: Int,
            value: SharedTaskValue?,
            expectedUid: String?,
            expectedSessionId: String?,
        ): SharedMutationOutcome {
            return mutateHandler?.invoke(listId, mutationId, taskId, membershipInstanceId, expectedVersion, value)
                ?: SharedMutationOutcome(task = null, listRevision = "1")
        }

        override suspend fun listInvites(listId: String, expectedUid: String?, expectedSessionId: String?): List<SharedInviteSummary> = emptyList()
        override suspend fun createInvite(listId: String, expiresInHours: Int?, maxUses: Int?, expectedUid: String?, expectedSessionId: String?): CreatedSharedInvite =
            error("unused")

        override suspend fun revokeInvite(listId: String, inviteId: String, expectedUid: String?, expectedSessionId: String?) {}
        override suspend fun setAdmin(listId: String, targetUid: String, isAdmin: Boolean, listRevision: String, expectedUid: String?, expectedSessionId: String?) {}
        override suspend fun removeMember(listId: String, targetUid: String, expectedUid: String?, expectedSessionId: String?) {}
        override suspend fun previewInvite(token: String, expectedUid: String?, expectedSessionId: String?): SharedInvitePreview = error("unused")
        override suspend fun joinInvite(token: String, displayName: String?, avatarUrl: String?, expectedUid: String?, expectedSessionId: String?): JoinSharedInviteResult =
            error("unused")
    }

    @Test
    fun inviteTokenParserOnlyAcceptsFragmentAndSafeHttpUrls() {
        assertEquals(
            "AbCdEfGhIjKlMnOpQrStUv",
            SharedInviteTokenParser.extractToken("https://todo.yunle.fun/join#token=AbCdEfGhIjKlMnOpQrStUv"),
        )
        assertNull(
            SharedInviteTokenParser.extractToken("https://todo.yunle.fun/join?token=AbCdEfGhIjKlMnOpQrStUv"),
        )
        assertNull(
            SharedInviteTokenParser.extractToken("https://todo.yunle.fun/join?a=1&token=AbCdEfGhIjKlMnOpQrStUv"),
        )
        assertNull(
            SharedInviteTokenParser.extractTokenFromUri("https://evil.example/join#token=AbCdEfGhIjKlMnOpQrStUv", allowedWebOrigin = "https://todo.yunle.fun"),
        )
        assertNotNull(
            SharedInviteTokenParser.extractTokenFromUri("https://todo.yunle.fun/join#token=AbCdEfGhIjKlMnOpQrStUv", allowedWebOrigin = "https://todo.yunle.fun"),
        )
        assertNull(SharedInviteTokenParser.extractToken("short"))
        assertNotNull(safeSharedHttpUrl("https://example.com/a"))
        assertNull(safeSharedHttpUrl("javascript:alert(1)"))
    }

    @Test
    fun copyProjectionDowngradesFieldsAndRespectsPgJsonb32KiBLimit() {
        val task1 = TodoTaskItem(
            id = "t1",
            version = 1,
            value = TodoTaskValue(
                title = "项目对齐",
                status = TodoStatus.NOT_STARTED,
                listId = "l1",
                importance = TodoImportance.HIGH,
                body = TodoBody(content = "<p>Hello<br>World</p>", contentType = "html"),
                dueDateTime = TodoDateTime(dateTime = "2026-12-20T00:00:00", timeZone = "Asia/Shanghai"),
                isReminderOn = true,
                recurrence = TodoRecurrence(
                    pattern = TodoRecurrencePattern(type = "daily", interval = 1),
                    rawJson = "{}",
                ),
                myDayDate = "2026-12-14",
                checklistItems = listOf(
                    TodoChecklistItem(id = "dup", displayName = "步骤一", isChecked = false),
                    TodoChecklistItem(id = "dup", displayName = "步骤二", isChecked = true),
                ),
                linkedResources = listOf(
                    TodoLinkedResource(id = "r1", webUrl = "https://example.com/doc", displayName = "文档"),
                    TodoLinkedResource(id = "r2", webUrl = "javascript:evil()", displayName = "坏链接"),
                ),
                rawJson = "{}",
            ),
            updatedAt = "2026-12-14T00:00:00Z",
        )

        val hugeChecklist = (0 until 100).map { i ->
            TodoChecklistItem(
                id = String.format("00000000-0000-4000-8000-%012d", i),
                displayName = "测".repeat(95),
                isChecked = false,
            )
        }
        val task2 = TodoTaskItem(
            id = "t2",
            version = 1,
            value = TodoTaskValue(
                title = "接近 32KB 上限的任务",
                status = TodoStatus.NOT_STARTED,
                listId = "l1",
                checklistItems = hugeChecklist,
                rawJson = "{}",
            ),
            updatedAt = "2026-12-14T00:00:00Z",
        )

        val result = SharedCopyProjection.projectPersonalTasks(listOf(task1, task2), timeZoneId = "Asia/Shanghai")
        assertEquals(2, result.included.size)
        assertEquals(1, result.droppedHtmlBodyCount)
        assertEquals(1, result.droppedRecurrenceCount)
        assertEquals(1, result.droppedMyDayCount)
        assertEquals(1, result.droppedInvalidLinkCount)

        val p1 = result.included[0].value
        assertEquals("text", p1.body?.contentType)
        assertEquals("Hello\nWorld", p1.body?.content)
        assertEquals(1, p1.linkedResources?.size)
        assertEquals(2, p1.checklistItems?.size)
        assertNotEquals(p1.checklistItems?.get(0)?.id, p1.checklistItems?.get(1)?.id)

        val p2 = result.included[1].value
        assertFalse(SharedCopyProjection.exceedsPayloadLimit(p2))
        assertTrue(SharedCopyProjection.measurePgJsonbTextBytes(SharedListJson.encodeTaskValue(p2)) <= SharedCopyProjection.MAX_PAYLOAD_BYTES)
    }

    private suspend fun loadedSharedList(onCompleted: () -> Unit = {}): Triple<FakeSharedListApiClient, SharedListsRepository, SharedTaskRecord> {
        val client = FakeSharedListApiClient()
        val repo = SharedListsRepository(client, onCompleted)
        repo.setSession(uid = "uid-1", sessionId = "sess-1", displayName = "Alice")

        val summary = SharedListSummary(
            id = "list-1",
            title = "项目 A",
            ownerUid = "uid-1",
            role = SharedListRole.OWNER,
            membershipInstanceId = "m-1",
            listRevision = "10",
            activeTaskCount = 1,
            completedTaskCount = 0,
            memberCount = 1,
            membersPreview = emptyList(),
            updatedAt = "2026-12-14T00:00:00Z",
        )
        client.listsToReturn = listOf(summary)

        val task1 = SharedTaskRecord(
            id = "task-1",
            version = 1,
            value = SharedTaskValue(title = "旧任务", status = "notStarted"),
            createdByUid = "uid-1",
            updatedByUid = "uid-1",
            createdAt = "2026-12-14T00:00:00Z",
            updatedAt = "2026-12-14T00:00:00Z",
        )
        client.snapshotHandler = { _, _ ->
            SharedSnapshotFetchResult.Updated(
                snapshot = SharedListSnapshot(
                    list = SharedListHeader(
                        id = "list-1",
                        title = "项目 A",
                        ownerUid = "uid-1",
                        role = SharedListRole.OWNER,
                        membershipInstanceId = "m-1",
                        listRevision = "10",
                        updatedAt = "2026-12-14T00:00:00Z",
                    ),
                    members = listOf(
                        SharedListMember(uid = "uid-1", displayName = "Alice", role = SharedListRole.OWNER, active = true, joinedAt = "2026-12-14T00:00:00Z"),
                    ),
                    tasks = listOf(task1),
                ),
                etag = "10",
            )
        }

        repo.refreshInventory()
        repo.refreshSnapshot("list-1")
        assertEquals("10", repo.state.value.snapshotsByListId["list-1"]?.list?.listRevision)

        return Triple(client, repo, task1)
    }

    @Test
    fun quickRetryConflictPreservesWaitingOnOthersAndDeduplicatesCompleted() = runTest {
        var plays = 0
        val (client, repo, task) = loadedSharedList { plays++ }
        var mutateCalls = 0
        val waitingServerTask = task.copy(
            version = 2,
            value = SharedTaskValue(title = "等待他人", status = "waitingOnOthers"),
        )
        client.mutateHandler = { _, _, _, _, _, _ ->
            mutateCalls++
            throw SharedApiException(
                status = 409,
                code = "version_conflict",
                message = "conflict",
                conflictTask = waitingServerTask,
                listRevision = "11",
            )
        }
        val reopenOutcome = repo.mutateTask(
            listId = "list-1",
            taskId = task.id,
            expectedVersion = 1,
            value = task.value!!.copy(status = "notStarted"),
            allowVersionConflictQuickRetry = true,
        )
        assertEquals(1, mutateCalls)
        assertEquals("waitingOnOthers", reopenOutcome.task?.value?.status)
        assertEquals(null, repo.state.value.conflictState)
        assertEquals(0, plays)

        val completedServerTask = task.copy(
            version = 3,
            value = SharedTaskValue(title = "已完成", status = "completed"),
        )
        mutateCalls = 0
        client.mutateHandler = { _, _, _, _, _, _ ->
            mutateCalls++
            throw SharedApiException(
                status = 409,
                code = "version_conflict",
                message = "conflict",
                conflictTask = completedServerTask,
                listRevision = "12",
            )
        }
        val completeOutcome = repo.mutateTask(
            listId = "list-1",
            taskId = task.id,
            expectedVersion = 2,
            value = waitingServerTask.value!!.copy(status = "completed"),
            allowVersionConflictQuickRetry = true,
        )
        assertEquals(1, mutateCalls)
        assertEquals("completed", completeOutcome.task?.value?.status)
        assertEquals(null, repo.state.value.conflictState)
        assertEquals(0, plays)
    }

    @Test
    fun sharedStepChimesOnlyOnConfirmedCheck() = runTest {
        var plays = 0
        val (client, repo, task) = loadedSharedList { plays++ }
        client.mutateHandler = { _, _, _, _, version, value ->
            SharedMutationOutcome(task = task.copy(version = version + 1, value = value), listRevision = (10 + version).toString())
        }
        listOf(false, true, true, false).forEachIndexed { index, checked ->
            val step = SharedChecklistItem("step", "步骤", checked)
            val value = SharedTaskValue(title = "旧任务", status = "notStarted", checklistItems = listOf(step))
            repo.mutateTask(listId = "list-1", taskId = task.id, expectedVersion = index + 1, value = value)
            assertEquals(if (index == 0) 0 else 1, plays)
        }
    }

    @Test
    fun repositorySeparatesETagAndPreventsReplayResurrection() = runTest {
        val (client, repo, task1) = loadedSharedList()
        val deletedTask = task1.copy(version = 2, value = null, deletedAt = "2026-12-14T00:01:00Z")
        client.mutateHandler = { _, _, _, _, _, value ->
            if (value == null) {
                SharedMutationOutcome(task = deletedTask, listRevision = "12")
            } else {
                SharedMutationOutcome(task = task1, listRevision = "9")
            }
        }

        repo.mutateTask(listId = "list-1", taskId = "task-1", expectedVersion = 1, value = null)
        assertTrue(repo.state.value.snapshotsByListId["list-1"]?.tasks?.isEmpty() == true)

        repo.refreshSnapshot("list-1")
        assertEquals("10", client.lastKnownRevisionSent)

        repo.mutateTask(
            listId = "list-1",
            taskId = "task-1",
            expectedVersion = 0,
            value = SharedTaskValue(title = "不该复活", status = "notStarted"),
        )
        assertTrue(repo.state.value.snapshotsByListId["list-1"]?.tasks?.isEmpty() == true)
    }

    @Test
    fun repositoryUncachedNotAMemberNoticeAndReset() = runTest {
        val client = FakeSharedListApiClient()
        val repo = SharedListsRepository(client)
        repo.setSession(uid = "uid-1", sessionId = "sess-1", displayName = "Alice")

        client.snapshotHandler = { _, _ ->
            throw SharedApiException(403, "not_a_member", "removed")
        }
        repo.refreshSnapshot("list-1")
        assertEquals("你已不在该共享清单中，已返回个人待办", repo.state.value.removedListNotice)

        repo.reset()
        assertNull(repo.state.value.activeUid)
        assertTrue(repo.state.value.lists.isEmpty())
        assertTrue(repo.state.value.snapshotsByListId.isEmpty())
        assertNull(repo.state.value.removedListNotice)
    }

    @Test
    fun httpApiClientDecodesTopLevelPreviewHitsMeProfileAndRemovedMembers() = runTest {
        val snapJson = """
            {
              "list": {
                "id": "list-1",
                "title": "项目",
                "ownerUid": "uid-1",
                "role": "owner",
                "membershipInstanceId": "m-1",
                "listRevision": "5",
                "updatedAt": "2026-12-14T00:00:00Z"
              },
              "members": [
                { "uid": "uid-1", "displayName": "Owner", "role": "owner", "active": true, "joinedAt": "2026-12-14T00:00:00Z" },
                { "uid": "uid-2", "displayName": "Former", "role": null, "active": false, "joinedAt": null }
              ],
              "tasks": []
            }
        """.trimIndent()
        val parsed = SharedListJson.parseSnapshot(JSONObject(snapJson))
        assertEquals(2, parsed.members.size)
        assertNull(parsed.members[1].role)
        assertNull(parsed.members[1].joinedAt)

        val paths = mutableListOf<String>()
        val connections = mutableListOf<FakeHttpURLConnection>()
        val apiClient = HttpSharedListApiClient(
            apiOrigin = "https://todo-api.yunle.fun",
            tokenProvider = { _, _, _ -> "tok-1" },
            connectionFactory = { url ->
                paths.add(url.path)
                val body = when (url.path) {
                    "/v1/shared-lists/me/profile" -> """{"displayName":"Alice","avatarUrl":"https://api.yunle.fun/v1/avatars/alice.webp"}"""
                    "/v1/shared-invites/preview" -> """{"listId":"list-1","listTitle":"项目","ownerDisplayName":"Bob","ownerAvatarUrl":"https://api.yunle.fun/v1/avatars/bob.webp","memberCount":2,"maxMembers":20,"alreadyMember":false,"expiresAt":"2026-12-21T00:00:00Z"}"""
                    else -> "{}"
                }
                FakeHttpURLConnection(url, 200, body, "uid-1").also { connections.add(it) }
            },
        )
        val saved = apiClient.upsertProfile("Alice", "https://api.yunle.fun/v1/avatars/alice.webp", true, "uid-1", "s-1")
        assertEquals("Alice", saved.displayName)
        assertEquals("https://api.yunle.fun/v1/avatars/alice.webp", saved.avatarUrl)
        val reqJson = JSONObject(connections[0].writtenBody())
        assertEquals("https://api.yunle.fun/v1/avatars/alice.webp", reqJson.getString("avatarUrl"))
        val preview = apiClient.previewInvite("AbCdEfGhIjKlMnOpQrStUv", "uid-1", "s-1")
        assertEquals("list-1", preview.listId)
        assertEquals("项目", preview.listTitle)
        assertEquals("https://api.yunle.fun/v1/avatars/bob.webp", preview.ownerAvatarUrl)
        assertEquals(listOf("/v1/shared-lists/me/profile", "/v1/shared-invites/preview"), paths)
    }

    @Test
    fun copyTitleUnicodeSafeAndBatchChecklistLinkCaps() {
        val emojiTitle = "🚀".repeat(210)
        val built = SharedCopyProjection.buildSharedCopyTitle(emojiTitle)
        assertEquals(SharedCopyProjection.MAX_LIST_TITLE_CODE_POINTS, built.codePointCount(0, built.length))
        assertTrue(built.endsWith("（共享）"))
        assertEquals("我的清单（共享）", SharedCopyProjection.buildSharedCopyTitle("  我的清单  "))

        val longChecklist = (0 until 110).map { i ->
            TodoChecklistItem(id = "s-$i", displayName = "步骤 $i", isChecked = false)
        }
        val manyLinks = (0 until 25).map { i ->
            TodoLinkedResource(
                id = "l-$i",
                webUrl = "https://example.com/$i",
                displayName = "链".repeat(280),
            )
        }
        val tasks = (0 until 55).map { i ->
            TodoTaskItem(
                id = "task-$i",
                version = 1,
                value = TodoTaskValue(
                    title = "任务 $i",
                    status = TodoStatus.NOT_STARTED,
                    listId = "l1",
                    checklistItems = if (i == 0) longChecklist else emptyList(),
                    linkedResources = if (i == 0) manyLinks else emptyList(),
                    rawJson = "{}",
                ),
                updatedAt = "2026-12-14T00:00:00Z",
            )
        }

        val result = SharedCopyProjection.projectPersonalTasks(tasks, timeZoneId = "Asia/Shanghai")
        assertEquals(SharedCopyProjection.MAX_COPY_TASKS, result.included.size)
        assertEquals(5, result.truncatedTaskCount)
        assertEquals(1, result.truncatedChecklistCount)
        assertEquals(5, result.truncatedLinkCount)
        assertEquals(SharedCopyProjection.MAX_CHECKLIST_ITEMS, result.included[0].value.checklistItems?.size)
        assertEquals(SharedCopyProjection.MAX_LINKED_RESOURCES, result.included[0].value.linkedResources?.size)
        val firstLabel = result.included[0].value.linkedResources?.first()?.displayName.orEmpty()
        assertEquals(SharedCopyProjection.MAX_LINK_DISPLAY_NAME_CODE_POINTS, firstLabel.codePointCount(0, firstLabel.length))
    }

    @Test
    fun sharedListJsonEncodesPreservedOmittedVsExplicitClearLegacyDecodeAndProjectionDropsOverLimitTags() {
        val preserved = SharedTaskValue(title = "保留标签", status = "notStarted", tags = null)
        val preservedJson = SharedListJson.encodeTaskValue(preserved)
        assertFalse(preservedJson.has("tags"))
        assertFalse(preservedJson.has("categories"))

        val cleared = SharedTaskValue(title = "清空标签", status = "notStarted", tags = emptyList())
        val clearedJson = SharedListJson.encodeTaskValue(cleared)
        assertTrue(clearedJson.has("tags"))
        assertFalse(clearedJson.has("categories"))
        assertEquals(0, clearedJson.getJSONArray("tags").length())

        val tagged = SharedTaskValue(title = "带标签", status = "notStarted", tags = listOf("工作", "P0"))
        val taggedJson = SharedListJson.encodeTaskValue(tagged)
        assertEquals(listOf("工作", "P0"), SharedListJson.parseTaskValue(taggedJson).tags)

        val legacyJson = JSONObject("""{"title":"旧共享标签","status":"notStarted","categories":["Legacy","P1"]}""")
        val decodedLegacy = SharedListJson.parseTaskValue(legacyJson)
        assertEquals(listOf("Legacy", "P1"), decodedLegacy.tags)
        val reencodedLegacy = SharedListJson.encodeTaskValue(decodedLegacy)
        assertEquals(listOf("Legacy", "P1"), SharedListJson.parseTaskValue(reencodedLegacy).tags)
        assertFalse(reencodedLegacy.has("categories"))

        // Personal -> Shared projection normalizes to 10/32 and drops tags as 32 KiB fallback before skipping.
        val manyTags = (0 until 12).map { "Tag$it" }
        val normalTask = TodoTaskItem(
            id = "t-tags",
            version = 1,
            value = TodoTaskValue(
                title = "超多标签任务",
                status = TodoStatus.NOT_STARTED,
                tags = manyTags,
                rawJson = "{}",
            ),
            updatedAt = "2026-12-14T00:00:00Z",
        )
        val bodyJustNearLimit = "中".repeat(10860)
        val nearLimitTask = TodoTaskItem(
            id = "t-near-limit",
            version = 1,
            value = TodoTaskValue(
                title = "临界体积任务",
                status = TodoStatus.NOT_STARTED,
                body = TodoBody(content = bodyJustNearLimit, contentType = "text"),
                tags = listOf("超长一点的标签名".repeat(2), "第二个标签名很长", "第三个标签名也很长", "第四个标签", "第五个标签", "第六个标签", "第七个标签", "第八个标签", "第九个标签", "第十个标签"),
                rawJson = "{}",
            ),
            updatedAt = "2026-12-14T00:00:00Z",
        )

        val projected = SharedCopyProjection.projectPersonalTasks(listOf(normalTask, nearLimitTask))
        assertEquals(2, projected.included.size)
        assertTrue(projected.skippedTitles.isEmpty())
        assertEquals(10, projected.included[0].value.tags?.size)
        // Near-limit task recovers by dropping tags when tags push serialized jsonb > 32768 bytes.
        assertEquals(2, projected.tagsTrimmedCount)
        assertNull(projected.included[1].value.tags)
        assertTrue(projected.downgradeSummaryLines.any { it.contains("标签") })
    }

    @Test
    fun parsesAllowCollaboratorDeleteDefaultsEvaluatesCanDeleteMatrixAndSyncsUpdate() = runTest {
        val legacySummaryJson = JSONObject(
            """
            {
              "id": "list-legacy",
              "title": "旧版清单",
              "ownerUid": "u-owner",
              "role": "editor",
              "membershipInstanceId": "m-1",
              "listRevision": "1",
              "activeTaskCount": 1,
              "completedTaskCount": 0,
              "memberCount": 2,
              "membersPreview": [],
              "updatedAt": "2026-12-14T00:00:00Z"
            }
            """.trimIndent(),
        )
        val legacySummary = SharedListJson.parseListSummary(legacySummaryJson)
        assertFalse(legacySummary.allowCollaboratorDelete)

        val enabledSnapJson = JSONObject(
            """
            {
              "list": {
                "id": "list-new",
                "title": "新版清单",
                "ownerUid": "u-owner",
                "role": "editor",
                "membershipInstanceId": "m-1",
                "listRevision": "2",
                "allowCollaboratorDelete": true,
                "updatedAt": "2026-12-14T00:00:00Z"
              },
              "members": [],
              "tasks": []
            }
            """.trimIndent(),
        )
        val enabledHeader = SharedListJson.parseSnapshot(enabledSnapJson).list
        assertTrue(enabledHeader.allowCollaboratorDelete)

        val ownerTask = SharedTaskRecord(
            id = "t-owner",
            version = 1,
            value = SharedTaskValue(title = "Owner Done", status = "completed"),
            createdByUid = "u-owner",
            updatedByUid = "u-owner",
            completedByUid = "u-owner",
            completedAt = "2026-12-14T00:00:00Z",
            createdAt = "2026-12-14T00:00:00Z",
            updatedAt = "2026-12-14T00:00:00Z",
            deletedAt = null,
        )
        val restrictedHeader = enabledHeader.copy(allowCollaboratorDelete = false)
        assertFalse(restrictedHeader.canDeleteTask(ownerTask, "u-editor"))
        assertTrue(restrictedHeader.canDeleteTask(ownerTask, "u-owner"))
        assertTrue(enabledHeader.canDeleteTask(ownerTask, "u-editor"))

        val fakeClient = FakeSharedListApiClient().apply {
            listsToReturn = listOf(
                SharedListSummary(
                    id = "list-1",
                    title = "项目 A",
                    ownerUid = "u1",
                    role = SharedListRole.OWNER,
                    membershipInstanceId = "m-1",
                    listRevision = "1",
                    allowCollaboratorDelete = false,
                    activeTaskCount = 0,
                    completedTaskCount = 0,
                    memberCount = 1,
                    membersPreview = emptyList(),
                    updatedAt = "2026-12-14T00:00:00Z",
                ),
            )
            snapshotHandler = { _, _ ->
                SharedSnapshotFetchResult.Updated(
                    snapshot = SharedListSnapshot(
                        list = SharedListHeader(
                            id = "list-1",
                            title = "项目 A",
                            ownerUid = "u1",
                            role = SharedListRole.OWNER,
                            membershipInstanceId = "m-1",
                            listRevision = "1",
                            allowCollaboratorDelete = false,
                            updatedAt = "2026-12-14T00:00:00Z",
                        ),
                        members = emptyList(),
                        tasks = emptyList(),
                    ),
                    etag = "1",
                )
            }
        }
        val repo = SharedListsRepository(fakeClient)
        repo.setSession(uid = "u1", sessionId = "s1", displayName = "Owner")
        repo.refreshInventory()
        repo.refreshSnapshot("list-1", force = true)
        repo.updateSharedList("list-1", allowCollaboratorDelete = true)
        assertEquals(true, repo.state.value.lists.first { it.id == "list-1" }.allowCollaboratorDelete)
        assertEquals(true, repo.state.value.snapshotsByListId["list-1"]?.list?.allowCollaboratorDelete)
    }

    @Test
    fun parsesNullableMemberAvatarsAndDeduplicatesProfileSync() = kotlinx.coroutines.test.runTest {
        val snapObj = org.json.JSONObject(
            """
            {
              "list": {
                "id": "list-1",
                "title": "头像测试",
                "ownerUid": "u1",
                "role": "owner",
                "membershipInstanceId": "m-1",
                "listRevision": "1",
                "updatedAt": "2026-12-14T00:00:00Z"
              },
              "members": [
                { "uid": "u1", "displayName": "Owner", "avatarUrl": "https://api.yunle.fun/v1/avatars/owner.webp", "role": "owner", "active": true, "joinedAt": "2026-12-14T00:00:00Z" },
                { "uid": "u2", "displayName": "NoAvatar", "avatarUrl": null, "role": "editor", "active": true, "joinedAt": "2026-12-14T00:00:00Z" }
              ],
              "tasks": []
            }
            """.trimIndent(),
        )
        val parsedSnap = SharedListJson.parseSnapshot(snapObj)
        assertEquals("https://api.yunle.fun/v1/avatars/owner.webp", parsedSnap.members[0].avatarUrl)
        assertNull(parsedSnap.members[1].avatarUrl)

        val previewObj = org.json.JSONObject(
            """
            {
              "listId": "list-1",
              "listTitle": "头像测试",
              "ownerDisplayName": "Owner",
              "ownerAvatarUrl": null,
              "memberCount": 2,
              "maxMembers": 20,
              "alreadyMember": false,
              "expiresAt": "2026-12-21T00:00:00Z"
            }
            """.trimIndent(),
        )
        assertNull(SharedListJson.parseInvitePreview(previewObj).ownerAvatarUrl)

        val fakeClient = FakeSharedListApiClient()
        val repo = SharedListsRepository(fakeClient)
        repo.setSession(uid = "u1", sessionId = "s1", displayName = "Alice", avatarUrl = "https://api.yunle.fun/v1/avatars/a.webp")
        repo.syncProfileIfNeeded("Alice", "https://api.yunle.fun/v1/avatars/a.webp")
        repo.syncProfileIfNeeded("Alice", "https://api.yunle.fun/v1/avatars/a.webp")
        repo.syncProfileIfNeeded("Alice", null)
        assertEquals(2, fakeClient.upsertProfileCalls.size)
        assertEquals("https://api.yunle.fun/v1/avatars/a.webp", fakeClient.upsertProfileCalls[0].second)
        assertNull(fakeClient.upsertProfileCalls[1].second)
        assertEquals(true, fakeClient.upsertProfileCalls[1].third)
    }

    @Test
    fun groupTagsDecodingStoreUpdateAndRenameTagWork() = runTest {
        val obj = org.json.JSONObject(
            """
            {
              "id": "list-1",
              "title": "项目",
              "ownerUid": "u-owner",
              "role": "editor",
              "membershipInstanceId": "m-editor",
              "listRevision": "1",
              "groupTags": ["Bug", "Feature"],
              "activeTaskCount": 1,
              "completedTaskCount": 0,
              "memberCount": 2,
              "membersPreview": [],
              "updatedAt": "2026-12-14T00:00:00Z"
            }
            """.trimIndent(),
        )
        val parsed = SharedListJson.parseListSummary(obj)
        assertEquals(listOf("Bug", "Feature"), parsed.groupTags)

        val fakeClient = FakeSharedListApiClient()
        fakeClient.listsToReturn = listOf(parsed)
        val repo = SharedListsRepository(fakeClient)
        repo.setSession(uid = "u-editor", sessionId = "s-1", displayName = "Editor")
        repo.refreshInventory()

        repo.updateSharedListGroupTags("list-1", listOf(" Feature ", "feature", "Bug"))
        assertEquals(listOf("Feature", "Bug"), fakeClient.updateSharedListCalls.last().third)
        assertEquals(listOf("Feature", "Bug"), repo.state.value.lists.first().groupTags)

        val renameRes = repo.renameSharedListTag("list-1", "Bug", "Defect")
        assertEquals("Defect", renameRes.toTag)
        assertEquals(listOf("Defect"), repo.state.value.lists.first().groupTags)
    }

    @Test
    fun retriesListReadAfterBadGatewayWithoutForcingTokenRefresh() = runTest {
        val refreshes = mutableListOf<Boolean>()
        var attempts = 0
        val client = HttpSharedListApiClient(
            apiOrigin = "https://example.test",
            tokenProvider = { forceRefresh, _, _ ->
                refreshes.add(forceRefresh)
                "token"
            },
            connectionFactory = { url ->
                if (++attempts == 1) FakeHttpURLConnection(url, 502, "Bad Gateway", null)
                else FakeHttpURLConnection(url, 200, """{"lists":[]}""", "uid-1")
            },
        )
        assertTrue(client.listSharedLists("uid-1", "s-1").isEmpty())
        assertEquals(listOf(false, false), refreshes)
        assertEquals(2, attempts)
    }

    @Test
    fun mutateTaskRejectsMismatchedExpectedMembershipWithoutNetworkCall() = runTest {
        var networkCalled = false
        val fakeClient = FakeSharedListApiClient().apply {
            listsToReturn = listOf(
                SharedListSummary(
                    id = "list-1",
                    title = "团队",
                    ownerUid = "u1",
                    role = SharedListRole.EDITOR,
                    membershipInstanceId = "m-2",
                    listRevision = "1",
                    activeTaskCount = 0,
                    completedTaskCount = 0,
                    memberCount = 2,
                    membersPreview = emptyList(),
                    updatedAt = "2026-12-14T00:00:00Z",
                ),
            )
            mutateHandler = { _, _, _, _, _, _ ->
                networkCalled = true
                throw SharedApiException(500, "unexpected", "should not reach network")
            }
        }
        val repo = SharedListsRepository(fakeClient)
        repo.setSession(uid = "u1", sessionId = "s-1", displayName = "成员")
        repo.refreshInventory()

        var thrown: SharedApiException? = null
        try {
            repo.mutateTask(
                listId = "list-1",
                taskId = "t-1",
                expectedVersion = 0,
                value = SharedTaskValue(title = "测试", status = "notStarted"),
                expectedUid = "u1",
                expectedSessionId = "s-1",
                expectedMembershipInstanceId = "m-1",
            )
        } catch (e: SharedApiException) {
            thrown = e
        }
        assertEquals("membership_changed", thrown?.code)
        assertFalse(networkCalled)
    }

    @Test
    fun copyProjectionPreservesStatusesDueDateTimeAndReportsBodyTruncation() {
        val tasks = listOf(
            TodoTaskItem(
                id = "t-in-progress",
                version = 1,
                value = TodoTaskValue(
                    title = "进行中",
                    status = TodoStatus.IN_PROGRESS,
                    dueDateTime = TodoDateTime(dateTime = "2026-12-25T14:30:00", timeZone = "Asia/Shanghai"),
                    body = TodoBody(content = "a".repeat(20_001), contentType = "text"),
                    attachments = listOf(
                        TodoCloudAttachment(
                            id = "att-1",
                            name = "secret.png",
                            contentType = "image/png",
                            size = 100,
                            sha256 = "abc",
                        ),
                    ),
                    rawJson = "{}",
                ),
                updatedAt = "2026-12-24T00:00:00Z",
            ),
            TodoTaskItem(
                id = "t-waiting",
                version = 1,
                value = TodoTaskValue(
                    title = "待验收",
                    status = TodoStatus.WAITING_ON_OTHERS,
                    dueDateTime = TodoDateTime(dateTime = "2026-12-26T09:15:00Z", timeZone = "UTC"),
                    rawJson = "{}",
                ),
                updatedAt = "2026-12-24T00:00:00Z",
            ),
            TodoTaskItem(
                id = "t-deferred",
                version = 1,
                value = TodoTaskValue(
                    title = "已延期",
                    status = TodoStatus.DEFERRED,
                    rawJson = "{}",
                ),
                updatedAt = "2026-12-24T00:00:00Z",
            ),
        )

        val result = SharedCopyProjection.projectPersonalTasks(tasks, timeZoneId = "Asia/Tokyo")
        assertEquals(listOf("inProgress", "waitingOnOthers", "deferred"), result.included.map { it.value.status })
        assertEquals("2026-12-25T14:30:00", result.included[0].value.dueDateTime?.dateTime)
        assertEquals("Asia/Shanghai", result.included[0].value.dueDateTime?.timeZone)
        assertEquals("2026-12-26T09:15:00Z", result.included[1].value.dueDateTime?.dateTime)
        assertEquals("UTC", result.included[1].value.dueDateTime?.timeZone)
        val body = result.included[0].value.body?.content.orEmpty()
        assertEquals(20_000, body.codePointCount(0, body.length))
        assertTrue(body.endsWith("…"))
        assertEquals(1, result.truncatedBodyCount)
        assertEquals(1, result.droppedAttachmentsCount)
        assertTrue(result.downgradeSummaryLines.any { it.contains("20,000") })
        assertTrue(result.downgradeSummaryLines.any { it.contains("附件") })
    }

    private class FakeHttpURLConnection(
        url: URL,
        private val code: Int,
        private val body: String,
        private val subjectHeader: String?,
    ) : HttpURLConnection(url) {
        private val outStream = ByteArrayOutputStream()
        fun writtenBody(): String = outStream.toString(Charsets.UTF_8.name())
        override fun disconnect() {}
        override fun usingProxy(): Boolean = false
        override fun connect() {}
        override fun getResponseCode(): Int = code
        override fun getOutputStream() = outStream
        override fun getInputStream() = ByteArrayInputStream(body.toByteArray(Charsets.UTF_8))
        override fun getErrorStream() = ByteArrayInputStream(body.toByteArray(Charsets.UTF_8))
        override fun getHeaderField(name: String?): String? =
            if (name.equals("Yunle-Todo-Subject", ignoreCase = true)) subjectHeader else null
    }
}
