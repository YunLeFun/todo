package `fun`.yunle.todo

import android.content.SharedPreferences
import `fun`.yunle.todo.data.DueTone
import `fun`.yunle.todo.data.PlannedHorizon
import `fun`.yunle.todo.data.TodoDateUtils
import `fun`.yunle.todo.data.model.OptionalPatch
import `fun`.yunle.todo.data.model.TodoTagHelper
import `fun`.yunle.todo.data.model.TodoChecklistItem
import `fun`.yunle.todo.data.model.TodoJson
import `fun`.yunle.todo.data.model.TodoListGroupRef
import `fun`.yunle.todo.ui.TagColors
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.time.LocalDate

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class TodoJsonAndDateTest {
    @Test
    fun tagColorOverridesAreScopedAndOnlyPersistChanges() {
        val context = RuntimeEnvironment.getApplication()
        val prefs = context.getSharedPreferences("tag-colors-a", 0)
        var edits = 0
        val colors = TagColors(object : SharedPreferences by prefs {
            override fun edit(): SharedPreferences.Editor {
                edits++
                return prefs.edit()
            }
        })
        val tag = "advjs"
        val automatic = TodoTagHelper.accentColorHex(tag)
        assertEquals(TodoTagHelper.accentColorHex("黄色类别"), automatic)
        colors.select("ADVJS", 5)
        colors.select(tag, 5)
        assertEquals(1, edits)
        val selected = TagColors(prefs).selectionForKey(tag)
        assertEquals(TodoTagHelper.accentColorHex("紫色类别"), TodoTagHelper.accentColorHex(tag, selected))
        assertEquals(-1, colors.selectionForKey("#advjs"))
        assertEquals(-1, TagColors(context.getSharedPreferences("tag-colors-b", 0)).selectionForKey(tag))
        colors.select(tag, -1)
        colors.select(tag, -1)
        assertEquals(2, edits)
        assertEquals(-1, TagColors(prefs).selectionForKey(tag))
        assertEquals(automatic, TodoTagHelper.accentColorHex(tag, colors.selectionForKey(tag)))
    }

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
    fun tagHelperNormalizesSearchColorsAndPreservesLegacyRead() {
        assertEquals(
            listOf("Work", "Café"),
            TodoTagHelper.normalize(listOf(" ＃ #Work ", "Work", "Cafe\u0301", "Caf\u00e9", "#  ")),
        )
        // Truncate before deduping so two distinct 33-char strings sharing 32-char prefix deduplicate.
        val p32 = "a".repeat(32)
        assertEquals(listOf(p32), TodoTagHelper.normalize(listOf("${p32}1", "${p32}2")))

        // Search strips leading '#' only when matching tags, and '#'-only returns false.
        assertFalse(TodoTagHelper.matchesSearch(listOf("Work"), "#"))
        assertFalse(TodoTagHelper.matchesSearch(listOf("Work"), "  ＃ "))
        assertTrue(TodoTagHelper.matchesSearch(listOf("Work"), "#wor"))

        // Color aliases & deterministic palette index
        assertEquals(0, TodoTagHelper.colorIndex("红色类别"))
        assertEquals(0, TodoTagHelper.colorIndex("Red category"))
        assertEquals(4, TodoTagHelper.colorIndex("blue"))
        assertEquals(TodoTagHelper.accentColorHex("工作"), TodoTagHelper.accentColorHex("#工作"))

        // Lossless read preserves legacy >32 chars (including legacy "categories" key), while mergeNewTag preserves existing and enforces 10/32 on new additions.
        val legacyLong = "旧".repeat(40)
        val parsedLegacy = TodoJson.parseTaskValue(
            """{"title":"旧任务","status":"notStarted","categories":["$legacyLong","Work"]}""",
        )
        assertEquals(listOf(legacyLong, "Work"), parsedLegacy.tags)

        val tooLongAdd = TodoTagHelper.mergeNewTag(parsedLegacy.tags, "新".repeat(33))
        assertNotNullOrError(tooLongAdd.error)
        assertEquals(parsedLegacy.tags, tooLongAdd.next)

        val validAdd = TodoTagHelper.mergeNewTag(parsedLegacy.tags, " #P0 ")
        assertNull(validAdd.error)
        assertEquals(listOf(legacyLong, "Work", "P0"), validAdd.next)
    }

    @Test
    fun quickAddParsingAutocompleteAndGroupTasksByTagWork() {
        assertEquals(
            TodoTagHelper.QuickAddParseResult("Fix crash", listOf("iOS", "后端")),
            TodoTagHelper.parseQuickAddTags("Fix crash #iOS #后端"),
        )
        assertEquals(
            TodoTagHelper.QuickAddParseResult("准备发布", listOf("ios", "Release")),
            TodoTagHelper.parseQuickAddTags("准备发布 ＃iOS #Release", listOf("ios")),
        )
        assertEquals(
            TodoTagHelper.QuickAddParseResult("Check https://a.com#x and C# notes", listOf("Dev")),
            TodoTagHelper.parseQuickAddTags("Check https://a.com#x and C# notes #Dev"),
        )
        assertEquals(
            TodoTagHelper.QuickAddParseResult("#工作", listOf("P0")),
            TodoTagHelper.parseQuickAddTags("  #工作  ", listOf("P0")),
        )

        val trailing = TodoTagHelper.detectTrailingTagQuery("Task #io")
        assertEquals("io", trailing?.query)
        assertNull(TodoTagHelper.detectTrailingTagQuery("Check https://a.com#io"))
        assertEquals(
            listOf("iOS", "ios-ci"),
            TodoTagHelper.autocompleteCandidates(
                query = "io",
                groupTags = listOf("Android", "iOS"),
                existingTags = listOf("iOS", "ios-ci", "Work"),
                excludeTags = listOf("Android"),
            ),
        )
        assertEquals("Task #iOS ", TodoTagHelper.applyTagAutocomplete("Task #io", "iOS"))

        data class Sample(val id: String, val tags: List<String>)
        val buckets = TodoTagHelper.groupTasksByTag(
            items = listOf(
                Sample("1", listOf("Work", "iOS")),
                Sample("2", listOf("Frontend")),
                Sample("3", emptyList()),
            ),
            tagsForItem = { it.tags },
            groupTags = listOf("iOS", "P1"),
            tagFilter = TodoTagHelper.TagFilter.All,
        )
        val colors = TodoTagHelper.groupTasksByTag(
            items = listOf("蓝色类别", "Work", "红色类别", "iOS", "红色类别").withIndex().toList(),
            tagsForItem = { listOf(it.value) },
            groupTags = listOf("iOS"),
        )
        assertEquals(listOf("iOS", "红色类别", "蓝色类别", "Work"), colors.map { it.label })
        assertEquals(listOf(2, 4), colors[1].items.map { it.index })
        assertEquals(listOf("iOS", "P1", "Frontend", "未分类"), buckets.map { it.label })
        assertEquals(listOf(listOf("1"), emptyList(), listOf("2"), listOf("3")), buckets.map { b -> b.items.map { it.id } })
        assertEquals(listOf(true, true, false, false), buckets.map { it.isPinned })
        assertEquals(listOf(false, false, false, true), buckets.map { it.isUncategorized })
    }

    @Test
    fun formatReminderDisplayOmitsDateMatchingDueKeyAndMatchesMyDayExcludesOldCompletedOverdue() {
        val zone = java.time.ZoneId.systemDefault()
        val now = java.time.ZonedDateTime.of(2026, 12, 28, 10, 0, 0, 0, zone)
        val reminder = `fun`.yunle.todo.data.model.TodoDateTime(
            dateTime = "2027-01-14T12:30:00",
            timeZone = zone.id,
        )
        assertEquals("12:30", TodoDateUtils.formatReminderDisplay(reminder, now = now, omitDateMatchingDueKey = "2027-01-14"))
        assertEquals("2027/1/14 12:30", TodoDateUtils.formatReminderDisplay(reminder, now = now, omitDateMatchingDueKey = "2027-01-15"))
        assertEquals("2027/1/14 12:30", TodoDateUtils.formatReminderDisplay(reminder, now = now, omitDateMatchingDueKey = null))

        val today = LocalDate.of(2026, 12, 28)
        val oldDone = `fun`.yunle.todo.data.model.TodoTaskValue(
            title = "old",
            status = `fun`.yunle.todo.data.model.TodoStatus.COMPLETED,
            dueDateTime = `fun`.yunle.todo.data.model.TodoDateTime("2026-12-20T00:00:00.0000000", "UTC"),
            completedDateTime = `fun`.yunle.todo.data.model.TodoDateTime("2026-12-21T00:00:00.0000000", "UTC"),
            rawJson = "{}",
        )
        val doneToday = oldDone.copy(
            title = "today-done",
            completedDateTime = `fun`.yunle.todo.data.model.TodoDateTime("2026-12-28T04:00:00Z", "UTC"),
        )
        assertFalse(oldDone.matchesMyDayMode(`fun`.yunle.todo.data.model.MyDayDisplayMode.INCLUDE_OVERDUE, today))
        assertTrue(doneToday.matchesMyDayMode(`fun`.yunle.todo.data.model.MyDayDisplayMode.INCLUDE_OVERDUE, today))
        assertFalse(doneToday.matchesMyDayMode(`fun`.yunle.todo.data.model.MyDayDisplayMode.TODAY_ONLY, today))
        assertFalse(doneToday.matchesMyDayMode(`fun`.yunle.todo.data.model.MyDayDisplayMode.MANUAL_ONLY, today))

        val multiRaw = TodoJson.buildNewTaskJson(
            title = "双提醒",
            reminderDateTime = `fun`.yunle.todo.data.model.TodoDateTime("2027-01-14T18:30:00", zone.id),
            isReminderOn = true,
            additionalReminders = listOf(
                `fun`.yunle.todo.data.model.TodoReminderEntry("rem-noon", "2027-01-14T12:30:00", zone.id),
            ),
        )
        val parsedMulti = TodoJson.parseTaskValue(multiRaw)
        assertEquals(2, parsedMulti.effectiveReminders().size)
        assertEquals("2027-01-14T12:30:00", parsedMulti.effectiveReminders()[0].dateTime)
        assertEquals(
            "12:30 +1",
            TodoDateUtils.formatTaskRemindersDisplay(parsedMulti, now = now, omitDateMatchingDueKey = "2027-01-14"),
        )
        val singleJson = TodoJson.updateTaskJson(
            existingRawJson = multiRaw,
            reminders = OptionalPatch.Set(listOf(parsedMulti.effectiveReminders()[1])),
        )
        assertFalse(JSONObject(singleJson).has("additionalReminders"))
        val k3 = `fun`.yunle.todo.notifications.TodoReminderScheduler.parseCompositeKey("u1\u0000t1\u000012345")
        val k4 = `fun`.yunle.todo.notifications.TodoReminderScheduler.parseCompositeKey("u1\u0000t1\u0000rem-2\u000012345")
        assertEquals("primary", k3?.reminderId)
        assertEquals("rem-2", k4?.reminderId)
    }

    private fun assertNotNullOrError(value: String?) {
        assertTrue(value != null && value.isNotBlank())
    }
}
