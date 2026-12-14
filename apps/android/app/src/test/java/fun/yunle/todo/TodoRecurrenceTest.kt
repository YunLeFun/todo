package `fun`.yunle.todo

import `fun`.yunle.todo.data.TodoDateUtils
import `fun`.yunle.todo.data.model.OptionalPatch
import `fun`.yunle.todo.data.model.TodoTagHelper
import `fun`.yunle.todo.data.model.TodoCustomRecurrenceEndMode
import `fun`.yunle.todo.data.model.TodoCustomRecurrenceUnit
import `fun`.yunle.todo.data.model.TodoDateTime
import `fun`.yunle.todo.data.model.TodoJson
import `fun`.yunle.todo.data.model.TodoRecurrence
import `fun`.yunle.todo.data.model.TodoRecurrenceEngine
import `fun`.yunle.todo.data.model.TodoRecurrencePattern
import `fun`.yunle.todo.data.model.TodoRecurrencePreset
import `fun`.yunle.todo.data.model.TodoRecurrenceRange
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.time.LocalDate
import java.time.ZoneId
import java.time.ZonedDateTime

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class TodoRecurrenceTest {

    @Test
    fun recurrenceEngineComputesAllSixPresetsAndMonthEndClamping() {
        val friday = "2026-12-04"
        val weekdays = TodoRecurrenceEngine.buildRecurrence(TodoRecurrencePreset.WEEKDAYS, friday)!!
        assertEquals(TodoRecurrencePreset.WEEKDAYS, weekdays.preset)
        assertEquals("工作日", weekdays.displayLabel)
        assertEquals("2026-12-07", TodoRecurrenceEngine.nextOccurrence(friday, weekdays)?.dueDateKey)

        val daily = TodoRecurrenceEngine.buildRecurrence(TodoRecurrencePreset.DAILY, "2026-12-31")!!
        assertEquals("2027-01-01", TodoRecurrenceEngine.nextOccurrence("2026-12-31", daily)?.dueDateKey)

        val weekly = TodoRecurrenceEngine.buildRecurrence(TodoRecurrencePreset.WEEKLY, friday)!!
        assertEquals("2026-12-11", TodoRecurrenceEngine.nextOccurrence(friday, weekly)?.dueDateKey)

        val monthly = TodoRecurrenceEngine.buildRecurrence(TodoRecurrencePreset.MONTHLY, "2026-01-31")!!
        assertEquals("2026-02-28", TodoRecurrenceEngine.nextOccurrence("2026-01-31", monthly)?.dueDateKey)

        val yearly = TodoRecurrenceEngine.buildRecurrence(TodoRecurrencePreset.YEARLY, "2024-02-29")!!
        assertEquals("2025-02-28", TodoRecurrenceEngine.nextOccurrence("2024-02-29", yearly)?.dueDateKey)

        assertNull(TodoRecurrenceEngine.buildRecurrence(TodoRecurrencePreset.NONE, friday))
    }

    @Test
    fun recurrenceEngineSupportsEndDateNumberedRelativeMonthlyAndRelativeYearly() {
        val endDateRec = TodoRecurrence(
            pattern = TodoRecurrencePattern(type = "daily", interval = 2),
            range = TodoRecurrenceRange(type = "endDate", startDate = "2026-12-01", endDate = "2026-12-05"),
            rawJson = """{"pattern":{"type":"daily","interval":2},"range":{"type":"endDate","startDate":"2026-12-01","endDate":"2026-12-05"}}""",
        )
        assertEquals("每 2 天 · 至 2026-12-05", endDateRec.displayLabel)
        assertTrue(endDateRec.isCustom)
        assertEquals(TodoRecurrencePreset.NONE, endDateRec.preset)
        assertEquals("2026-12-05", TodoRecurrenceEngine.nextOccurrence("2026-12-03", endDateRec)?.dueDateKey)
        assertNull(TodoRecurrenceEngine.nextOccurrence("2026-12-05", endDateRec))

        val numberedRec = TodoRecurrence(
            pattern = TodoRecurrencePattern(type = "daily", interval = 1),
            range = TodoRecurrenceRange(type = "numbered", startDate = "2026-12-01", numberOfOccurrences = 3),
            rawJson = """{"pattern":{"type":"daily","interval":1},"range":{"type":"numbered","startDate":"2026-12-01","numberOfOccurrences":3,"recurrenceTimeZone":"Asia/Shanghai"}}""",
        )
        assertTrue(numberedRec.isCustom)
        assertEquals("每天 · 共 3 次", numberedRec.displayLabel)
        val nextNumbered = TodoRecurrenceEngine.nextOccurrence("2026-12-02", numberedRec)
        assertEquals("2026-12-03", nextNumbered?.dueDateKey)
        assertTrue(nextNumbered?.nextRecurrence?.rawJson?.contains("Asia/Shanghai") == true)
        assertNull(TodoRecurrenceEngine.nextOccurrence("2026-12-03", numberedRec))

        val relativeMonthly = TodoRecurrence(
            pattern = TodoRecurrencePattern(
                type = "relativeMonthly",
                interval = 1,
                daysOfWeek = listOf("monday"),
                index = "last",
            ),
            rawJson = """{"pattern":{"type":"relativeMonthly","interval":1,"daysOfWeek":["monday"],"index":"last"}}""",
        )
        assertTrue(relativeMonthly.isCustom)
        assertEquals(TodoRecurrencePreset.NONE, relativeMonthly.preset)
        assertEquals("每月最后一个周一", relativeMonthly.displayLabel)
        assertEquals("2026-12-28", TodoRecurrenceEngine.nextOccurrence("2026-11-30", relativeMonthly)?.dueDateKey)

        val relativeYearly = TodoRecurrence(
            pattern = TodoRecurrencePattern(
                type = "relativeYearly",
                interval = 1,
                daysOfWeek = listOf("thursday"),
                month = 11,
                index = "fourth",
            ),
            rawJson = """{"pattern":{"type":"relativeYearly","interval":1,"daysOfWeek":["thursday"],"month":11,"index":"fourth"}}""",
        )
        assertTrue(relativeYearly.isCustom)
        assertEquals("每年 11 月第 4 个周四", relativeYearly.displayLabel)
        assertEquals("2027-11-25", TodoRecurrenceEngine.nextOccurrence("2026-11-26", relativeYearly)?.dueDateKey)

        val multiDayWeekly = TodoRecurrence(
            pattern = TodoRecurrencePattern(
                type = "weekly",
                interval = 1,
                daysOfWeek = listOf("monday", "wednesday", "friday"),
            ),
            rawJson = """{"pattern":{"type":"weekly","interval":1,"daysOfWeek":["monday","wednesday","friday"]}}""",
        )
        assertTrue(multiDayWeekly.isCustom)
        assertEquals(TodoRecurrencePreset.NONE, multiDayWeekly.preset)
        assertEquals("每周一、三、五", multiDayWeekly.displayLabel)
    }

    @Test
    fun shiftedReminderPreservesWallClockTimeAndLeadDayOffsetAcrossTimezones() {
        val reminder = TodoDateTime(dateTime = "2026-12-03T09:30:00", timeZone = "America/New_York")
        val shifted = TodoRecurrenceEngine.shiftedReminderDateTime(
            from = reminder,
            oldDueKey = "2026-12-04",
            nextDueKey = "2026-12-11",
        )
        assertNotNull(shifted)
        assertEquals("2026-12-10T09:30:00", shifted!!.dateTime)
        assertEquals("America/New_York", shifted.timeZone)

        val windowsTz = TodoDateUtils.parseLocalDateTime(
            TodoDateTime(dateTime = "2026-12-04T20:00:00", timeZone = "China Standard Time"),
        )
        assertNotNull(windowsTz)
        assertEquals(ZoneId.of("Asia/Shanghai"), windowsTz!!.zone)
    }

    @Test
    fun deterministicIdsAreStableLowercaseUuidV5() {
        val id1 = TodoRecurrenceEngine.deterministicNextTaskId("TASK-123", "2026-12-07")
        val id2 = TodoRecurrenceEngine.deterministicNextTaskId("task-123", "2026-12-07")
        assertEquals(id1, id2)
        assertTrue(id1.matches(Regex("^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")))

        val mut1 = TodoRecurrenceEngine.deterministicChildMutationId("uid-1", "task-123", "2026-12-07", attempt = 0)
        val mut2 = TodoRecurrenceEngine.deterministicChildMutationId("uid-1", "task-123", "2026-12-07", attempt = 1)
        assertTrue(mut1 != mut2)
        assertTrue(mut1.matches(Regex("^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")))
    }

    @Test
    fun nextReminderEveningPresetRollsToTomorrowAtOrAfter20() {
        val zone = ZoneId.of("Asia/Shanghai")
        val before20 = ZonedDateTime.of(2026, 12, 4, 19, 45, 0, 0, zone)
        assertEquals(
            LocalDate.of(2026, 12, 4),
            TodoDateUtils.nextReminderEveningPreset(before20).toLocalDate(),
        )
        val at20 = ZonedDateTime.of(2026, 12, 4, 20, 0, 0, 0, zone)
        assertEquals(
            LocalDate.of(2026, 12, 5),
            TodoDateUtils.nextReminderEveningPreset(at20).toLocalDate(),
        )
    }

    @Test
    fun tagsNormalizationJsonRoundTripAndCustomRecurrenceBuilder() {
        val longTag = "a".repeat(40)
        val normalized = TodoTagHelper.normalize(listOf("  工作 ", "", "Work", "work", longTag, "采购"))
        assertEquals(listOf("工作", "Work", "a".repeat(32), "采购"), normalized)

        val tooMany = (1..25).map { "tag-$it" }
        assertEquals(TodoTagHelper.MAX_COUNT, TodoTagHelper.normalize(tooMany).size)

        val rawJson = """{"title":"标签测试","status":"notStarted","customExtra":7,"categories":[" Work ","work","买菜"]}"""
        val parsed = TodoJson.parseTaskValue(rawJson)
        assertEquals(listOf(" Work ", "work", "买菜"), parsed.tags)
        assertEquals(listOf("Work", "买菜"), TodoTagHelper.readTaskTags(parsed.tags))

        val migratedOnTitleUpdate = TodoJson.updateTaskJson(existingRawJson = rawJson, title = "新标题")
        assertTrue(!migratedOnTitleUpdate.contains("\"categories\""))
        assertEquals(listOf("Work", "买菜"), TodoJson.parseTaskValue(migratedOnTitleUpdate).tags)

        val updated = TodoJson.updateTaskJson(
            existingRawJson = rawJson,
            tags = OptionalPatch.Set(listOf("  ", "生活", "LIFE")),
        )
        assertEquals(listOf("生活", "LIFE"), TodoJson.parseTaskValue(updated).tags)
        assertTrue(!updated.contains("\"categories\""))
        assertTrue(updated.contains("customExtra"))

        val cleared = TodoJson.updateTaskJson(
            existingRawJson = updated,
            tags = OptionalPatch.Set(emptyList()),
        )
        assertEquals(emptyList<String>(), TodoJson.parseTaskValue(cleared).tags)
        assertTrue(!cleared.contains("\"tags\""))
        assertTrue(!cleared.contains("\"categories\""))
        assertTrue(cleared.contains("customExtra"))

        val prev = TodoRecurrence(
            pattern = TodoRecurrencePattern(type = "relativeMonthly", interval = 1, daysOfWeek = listOf("monday"), index = "second"),
            range = TodoRecurrenceRange(type = "numbered", startDate = "2026-12-01", numberOfOccurrences = 5),
            rawJson = """{"rootExtra":1,"pattern":{"type":"relativeMonthly","interval":1,"daysOfWeek":["monday"],"index":"second","patternExtra":"keep"},"range":{"type":"numbered","startDate":"2026-12-01","numberOfOccurrences":5,"rangeExtra":"tz"}}""",
        )
        val weeklyCustom = TodoRecurrenceEngine.buildCustomRecurrence(
            unit = TodoCustomRecurrenceUnit.WEEKLY,
            interval = 2,
            daysOfWeek = listOf("friday", "monday"),
            endMode = TodoCustomRecurrenceEndMode.END_DATE,
            endDateKey = "2027-01-31",
            baseDateKey = "2026-12-01",
            existing = prev,
        )
        assertEquals("weekly", weeklyCustom.pattern.type)
        assertEquals(2, weeklyCustom.pattern.interval)
        assertEquals(listOf("monday", "friday"), weeklyCustom.pattern.daysOfWeek)
        assertTrue(weeklyCustom.isCustom)
        assertEquals("每 2 周的周一、五 · 至 2027-01-31", weeklyCustom.displayLabel)
        val weeklyObj = org.json.JSONObject(weeklyCustom.rawJson)
        assertEquals(1, weeklyObj.getInt("rootExtra"))
        val weeklyPattern = weeklyObj.getJSONObject("pattern")
        assertEquals("keep", weeklyPattern.getString("patternExtra"))
        assertTrue(!weeklyPattern.has("index"))
        val weeklyRange = weeklyObj.getJSONObject("range")
        assertEquals("tz", weeklyRange.getString("rangeExtra"))
        assertTrue(!weeklyRange.has("numberOfOccurrences"))
        assertEquals("2027-01-31", weeklyRange.getString("endDate"))

        val monthlyCustom = TodoRecurrenceEngine.buildCustomRecurrence(
            unit = TodoCustomRecurrenceUnit.MONTHLY,
            interval = 150,
            endMode = TodoCustomRecurrenceEndMode.NUMBERED,
            numberOfOccurrences = 1200,
            baseDateKey = "2026-12-15",
            existing = weeklyCustom,
        )
        assertEquals(99, monthlyCustom.pattern.interval)
        assertEquals(15, monthlyCustom.pattern.dayOfMonth)
        assertEquals(emptyList<String>(), monthlyCustom.pattern.daysOfWeek)
        assertEquals("numbered", monthlyCustom.range?.type)
        assertEquals(999, monthlyCustom.range?.numberOfOccurrences)
        assertEquals("每 99 个月 · 共 999 次", monthlyCustom.displayLabel)

        // Editing a 31st-of-month recurrence on Feb 28 preserves dayOfMonth=31
        val monthly31 = TodoRecurrence(
            pattern = TodoRecurrencePattern(type = "absoluteMonthly", interval = 1, dayOfMonth = 31),
            range = TodoRecurrenceRange(type = "noEnd", startDate = "2026-01-31"),
            rawJson = """{"pattern":{"type":"absoluteMonthly","interval":1,"dayOfMonth":31},"range":{"type":"noEnd","startDate":"2026-01-31"}}""",
        )
        val editedFeb28 = TodoRecurrenceEngine.buildCustomRecurrence(
            unit = TodoCustomRecurrenceUnit.MONTHLY,
            interval = 2,
            endMode = TodoCustomRecurrenceEndMode.NO_END,
            baseDateKey = "2026-02-28",
            existing = monthly31,
        )
        assertEquals("absoluteMonthly", editedFeb28.pattern.type)
        assertEquals(31, editedFeb28.pattern.dayOfMonth)
        assertEquals(2, editedFeb28.pattern.interval)

        // Editing end condition on a relativeMonthly recurrence preserves relativeMonthly pattern
        val relEdited = TodoRecurrenceEngine.buildCustomRecurrence(
            unit = TodoCustomRecurrenceUnit.MONTHLY,
            interval = 1,
            endMode = TodoCustomRecurrenceEndMode.END_DATE,
            endDateKey = "2027-06-30",
            baseDateKey = "2026-12-01",
            existing = prev,
        )
        assertEquals("relativeMonthly", relEdited.pattern.type)
        assertEquals("second", relEdited.pattern.index)
        assertEquals(listOf("monday"), relEdited.pattern.daysOfWeek)
        assertEquals("2027-06-30", relEdited.range?.endDate)

        // Editing end condition on a Sunday-anchored weekly recurrence preserves firstDayOfWeek: "sunday"
        val sundayWeekly = TodoRecurrence(
            pattern = TodoRecurrencePattern(
                type = "weekly",
                interval = 2,
                daysOfWeek = listOf("sunday", "monday"),
                firstDayOfWeek = "sunday",
            ),
            range = TodoRecurrenceRange(type = "noEnd", startDate = "2026-12-01"),
            rawJson = """{"pattern":{"type":"weekly","interval":2,"daysOfWeek":["sunday","monday"],"firstDayOfWeek":"sunday"},"range":{"type":"noEnd","startDate":"2026-12-01"}}""",
        )
        val sundayEdited = TodoRecurrenceEngine.buildCustomRecurrence(
            unit = TodoCustomRecurrenceUnit.WEEKLY,
            interval = 2,
            daysOfWeek = listOf("sunday", "monday"),
            endMode = TodoCustomRecurrenceEndMode.END_DATE,
            endDateKey = "2027-02-01",
            baseDateKey = "2026-12-06",
            existing = sundayWeekly,
        )
        assertEquals("sunday", sundayEdited.pattern.firstDayOfWeek)
        assertEquals(listOf("monday", "sunday"), sundayEdited.pattern.daysOfWeek)

        // Editing end condition when existing weekly recurrence omits firstDayOfWeek preserves absence & Sunday-week semantics
        val noFirstDayWeekly = TodoRecurrence(
            pattern = TodoRecurrencePattern(
                type = "weekly",
                interval = 2,
                daysOfWeek = listOf("monday"),
                firstDayOfWeek = null,
            ),
            range = TodoRecurrenceRange(type = "noEnd", startDate = "2026-12-01"),
            rawJson = """{"pattern":{"type":"weekly","interval":2,"daysOfWeek":["monday"]},"range":{"type":"noEnd","startDate":"2026-12-01"}}""",
        )
        val noFirstDayEdited = TodoRecurrenceEngine.buildCustomRecurrence(
            unit = TodoCustomRecurrenceUnit.WEEKLY,
            interval = 2,
            daysOfWeek = listOf("monday"),
            endMode = TodoCustomRecurrenceEndMode.END_DATE,
            endDateKey = "2027-02-01",
            baseDateKey = "2026-12-13",
            existing = noFirstDayWeekly,
        )
        assertNull(noFirstDayEdited.pattern.firstDayOfWeek)
        assertTrue(!org.json.JSONObject(noFirstDayEdited.rawJson).getJSONObject("pattern").has("firstDayOfWeek"))
        assertEquals(
            "2026-12-14",
            TodoRecurrenceEngine.nextOccurrence("2026-12-13", noFirstDayEdited)?.dueDateKey,
        )
    }
}
