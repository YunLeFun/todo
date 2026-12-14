package `fun`.yunle.todo

import `fun`.yunle.todo.data.DueTone
import `fun`.yunle.todo.data.PlannedHorizon
import `fun`.yunle.todo.data.TodoDateUtils
import `fun`.yunle.todo.data.model.OptionalPatch
import `fun`.yunle.todo.data.model.TodoCategoryHelper
import `fun`.yunle.todo.data.model.TodoChecklistItem
import `fun`.yunle.todo.data.model.TodoJson
import `fun`.yunle.todo.data.model.TodoListGroupRef
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.time.LocalDate

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class TodoJsonAndDateTest {

    @Test
    fun parsesAndUpdatesChecklistItemsWhilePreservingUnknownFields() {
        val raw = """
            {
              "title": "写月报",
              "status": "inProgress",
              "checklistItems": [
                {"id": "step-1", "displayName": "收集数据", "isChecked": true, "createdDateTime": "2026-12-01T08:00:00Z", "extraMeta": "keep-edited"},
                {"id": "step-2", "displayName": "   ", "isChecked": false, "hiddenCode": 42},
                {"id": "step-sib", "displayName": "核对数据", "isChecked": false, "createdDateTime": "2026-12-01T09:00:00Z", "siblingTag": "keep-sibling"}
              ],
              "linkedResources": [
                {"id": "r1", "webUrl": "https://life.yunle.fun/note/1", "displayName": "云生笔记"},
                {"id": "r2", "webUrl": "http://insecure.example.com", "displayName": "Insecure"},
                {"id": "r3", "webUrl": "javascript:alert(1)", "displayName": "XSS"}
              ],
              "recurrence": {"pattern": {"type": "weekly", "interval": 1}},
              "reminderDateTime": {"dateTime": "2026-12-02T09:00:00", "timeZone": "Asia/Shanghai"}
            }
        """.trimIndent()

        val parsed = TodoJson.parseTaskValue(raw)
        assertEquals(2, parsed.checklistTotal)
        assertEquals(1, parsed.checklistDone)
        assertEquals("收集数据", parsed.checklistItems[0].displayName)
        assertEquals(3, parsed.linkedResources.size)
        assertEquals(1, parsed.safeLinkedResources.size)
        assertEquals("https://life.yunle.fun/note/1", parsed.safeLinkedResources.single().safeHttpsUrl)

        val editedFirst = parsed.checklistItems[0].copy(isChecked = false)
        val sibling = parsed.checklistItems[1]
        val updatedJson = TodoJson.updateTaskJson(
            existingRawJson = raw,
            checklistItems = OptionalPatch.Set(
                listOf(
                    editedFirst,
                    sibling,
                    TodoChecklistItem(id = "step-3", displayName = "发送邮件", isChecked = false),
                ),
            ),
        )
        val obj = JSONObject(updatedJson)
        val arr = obj.getJSONArray("checklistItems")
        // 3 visible steps + 1 hidden/blank step preserved untouched
        assertEquals(4, arr.length())
        assertEquals("keep-edited", arr.getJSONObject(0).getString("extraMeta"))
        assertEquals("2026-12-01T08:00:00Z", arr.getJSONObject(0).getString("createdDateTime"))
        assertFalse(arr.getJSONObject(0).getBoolean("isChecked"))
        assertEquals("keep-sibling", arr.getJSONObject(1).getString("siblingTag"))
        assertEquals(42, arr.getJSONObject(3).getInt("hiddenCode"))
        assertTrue(obj.has("recurrence"))
        assertTrue(obj.has("reminderDateTime"))
        assertTrue(obj.has("linkedResources"))

        val simpleRaw = """{"title":"无隐藏项","status":"notStarted","checklistItems":[{"id":"s1","displayName":"唯一","isChecked":false}]}"""
        val clearedJson = TodoJson.updateTaskJson(
            existingRawJson = simpleRaw,
            checklistItems = OptionalPatch.Set(emptyList()),
        )
        assertFalse(JSONObject(clearedJson).has("checklistItems"))
    }

    @Test
    fun pgJsonbSizeCheckAllows61KbNoteAndRejectsDenseChecklistOver65536Bytes() {
        val note61k = "a".repeat(61_000)
        val validJson = TodoJson.buildNewTaskJson(title = "大备注测试", noteText = note61k)
        assertTrue(TodoJson.fitsMutationPayloadLimit(validJson))

        // Compact JSON is <= 60,000 bytes, while PostgreSQL jsonb::text spaces expand it > 65,536 bytes.
        val denseItems = (1..1205).map { i ->
            TodoChecklistItem(id = "$i", displayName = "a", isChecked = false)
        }
        val denseTask = TodoJson.updateTaskJson(
            existingRawJson = TodoJson.buildNewTaskJson("清单"),
            checklistItems = OptionalPatch.Set(denseItems),
        )
        val compactBytes = denseTask.toByteArray(Charsets.UTF_8).size
        val pgJsonbBytes = TodoJson.estimatePgJsonbTextBytes(denseTask)
        assertTrue("Expected compact=$compactBytes <= 60000 and pgJsonb=$pgJsonbBytes > 65536", compactBytes <= 60_000 && pgJsonbBytes > 65_536)
        assertFalse(TodoJson.fitsMutationPayloadLimit(denseTask))
    }

    @Test
    fun buildListJsonPreservesExactGroupIdWhitespaceAndUnicodeCodePoints() {
        val paddedId = " grp-spaced "
        val initialRaw = """{"title":"旧清单","group":{"id":"$paddedId","name":"工作"}}"""
        val renamed = JSONObject(TodoJson.buildListJson("新清单", initialRaw))
        assertEquals(paddedId, renamed.getJSONObject("group").getString("id"))

        val emojiId = "\uD83D\uDE80".repeat(128) // 128 code points, 256 UTF-16 chars
        assertEquals(128, emojiId.codePointCount(0, emojiId.length))
        val unicodeList = JSONObject(
            TodoJson.buildListJson(
                title = "Unicode",
                group = OptionalPatch.Set(TodoListGroupRef(id = emojiId, name = "分组")),
            ),
        )
        assertEquals(emojiId, unicodeList.getJSONObject("group").getString("id"))
    }

    @Test
    fun buildListJsonRestrictsKeysToTitleAndOptionalGroup() {
        val initialRaw = """{"title":"旧清单","extraKey":"should-drop","group":{"id":"g1","name":"工作"}}"""

        val renamedKeepGroup = JSONObject(TodoJson.buildListJson("新清单", initialRaw))
        assertEquals("新清单", renamedKeepGroup.getString("title"))
        assertFalse(renamedKeepGroup.has("extraKey"))
        assertEquals("g1", renamedKeepGroup.getJSONObject("group").getString("id"))
        assertEquals("工作", renamedKeepGroup.getJSONObject("group").getString("name"))

        val updatedGroup = JSONObject(
            TodoJson.buildListJson(
                title = "新清单",
                existingRawJson = initialRaw,
                group = OptionalPatch.Set(TodoListGroupRef(id = "g2", name = "生活")),
            ),
        )
        assertEquals("g2", updatedGroup.getJSONObject("group").getString("id"))
        assertEquals("生活", updatedGroup.getJSONObject("group").getString("name"))

        val ungrouped = JSONObject(
            TodoJson.buildListJson(
                title = "新清单",
                existingRawJson = initialRaw,
                group = OptionalPatch.Set(null),
            ),
        )
        assertEquals("新清单", ungrouped.getString("title"))
        assertFalse(ungrouped.has("group"))
    }

    @Test
    fun dateBucketsAndDatePickerUtcMillisRoundTripWorkCleanly() {
        val today = LocalDate.of(2026, 12, 1)

        assertEquals(PlannedHorizon.OVERDUE, TodoDateUtils.bucketForDueDate("2026-11-30", today))
        assertEquals(PlannedHorizon.TODAY, TodoDateUtils.bucketForDueDate("2026-12-01", today))
        assertEquals(PlannedHorizon.TOMORROW, TodoDateUtils.bucketForDueDate("2026-12-02", today))
        assertEquals(PlannedHorizon.LATER, TodoDateUtils.bucketForDueDate("2026-12-03", today))
        assertNull(TodoDateUtils.bucketForDueDate(null, today))

        val dayAfterTomorrow = TodoDateUtils.formatDueDisplay("2026-12-03", today)
        assertEquals("后天", dayAfterTomorrow?.label)
        assertEquals(DueTone.UPCOMING, dayAfterTomorrow?.tone)

        assertEquals("12月1日 周二", TodoDateUtils.formatHeaderDate(today))

        val millis = TodoDateUtils.dateKeyToUtcMidnightMillis("2026-12-15")!!
        assertEquals("2026-12-15", TodoDateUtils.epochMillisToDateKey(millis))
    }

    @Test
    fun reminderParsingDefaultsIsReminderOnFromReminderPresenceUnlessExplicitlyFalse() {
        val omittedFlag = TodoJson.parseTaskValue(
            """{"title":"导入提醒","status":"notStarted","reminderDateTime":{"dateTime":"2026-12-05T09:00:00","timeZone":"Asia/Shanghai"}}""",
        )
        assertTrue(omittedFlag.isReminderOn)
        assertEquals("2026-12-05T09:00:00", omittedFlag.reminderDateTime?.dateTime)

        val explicitFalse = TodoJson.parseTaskValue(
            """{"title":"关闭提醒","status":"notStarted","isReminderOn":false,"reminderDateTime":{"dateTime":"2026-12-05T09:00:00","timeZone":"Asia/Shanghai"}}""",
        )
        assertFalse(explicitFalse.isReminderOn)
    }

    @Test
    fun categoryHelperNormalizesSearchColorsAndPreservesLegacyRead() {
        assertEquals(
            listOf("Work", "Café"),
            TodoCategoryHelper.normalize(listOf(" ＃ #Work ", "Work", "Cafe\u0301", "Caf\u00e9", "#  ")),
        )
        // Truncate before deduping so two distinct 33-char strings sharing 32-char prefix deduplicate.
        val p32 = "a".repeat(32)
        assertEquals(listOf(p32), TodoCategoryHelper.normalize(listOf("${p32}1", "${p32}2")))

        // Search strips leading '#' only when matching tags, and '#'-only returns false.
        assertFalse(TodoCategoryHelper.matchesSearch(listOf("Work"), "#"))
        assertFalse(TodoCategoryHelper.matchesSearch(listOf("Work"), "  ＃ "))
        assertTrue(TodoCategoryHelper.matchesSearch(listOf("Work"), "#wor"))

        // Color aliases & deterministic palette index
        assertEquals(0, TodoCategoryHelper.colorIndex("红色类别"))
        assertEquals(0, TodoCategoryHelper.colorIndex("Red category"))
        assertEquals(4, TodoCategoryHelper.colorIndex("blue"))
        assertEquals(TodoCategoryHelper.accentColorHex("工作"), TodoCategoryHelper.accentColorHex("#工作"))

        // Lossless read preserves legacy >32 chars, while mergeNewCategory preserves existing and enforces 10/32 on new additions.
        val legacyLong = "旧".repeat(40)
        val parsedLegacy = TodoJson.parseTaskValue(
            """{"title":"旧任务","status":"notStarted","categories":["$legacyLong","Work"]}""",
        )
        assertEquals(listOf(legacyLong, "Work"), parsedLegacy.categories)

        val tooLongAdd = TodoCategoryHelper.mergeNewCategory(parsedLegacy.categories, "新".repeat(33))
        assertNotNullOrError(tooLongAdd.error)
        assertEquals(parsedLegacy.categories, tooLongAdd.next)

        val validAdd = TodoCategoryHelper.mergeNewCategory(parsedLegacy.categories, " #P0 ")
        assertNull(validAdd.error)
        assertEquals(listOf(legacyLong, "Work", "P0"), validAdd.next)
    }

    private fun assertNotNullOrError(value: String?) {
        assertTrue(value != null && value.isNotBlank())
    }
}
