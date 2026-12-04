package `fun`.yunle.todo

import `fun`.yunle.todo.data.TodoDateUtils
import `fun`.yunle.todo.data.model.TodoDateTime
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
        assertEquals("每 2 天", endDateRec.displayLabel)
        assertEquals(TodoRecurrencePreset.NONE, endDateRec.preset)
        assertEquals("2026-12-05", TodoRecurrenceEngine.nextOccurrence("2026-12-03", endDateRec)?.dueDateKey)
        assertNull(TodoRecurrenceEngine.nextOccurrence("2026-12-05", endDateRec))

        val numberedRec = TodoRecurrence(
            pattern = TodoRecurrencePattern(type = "daily", interval = 1),
            range = TodoRecurrenceRange(type = "numbered", startDate = "2026-12-01", numberOfOccurrences = 3),
            rawJson = """{"pattern":{"type":"daily","interval":1},"range":{"type":"numbered","startDate":"2026-12-01","numberOfOccurrences":3}}""",
        )
        assertEquals("2026-12-03", TodoRecurrenceEngine.nextOccurrence("2026-12-02", numberedRec)?.dueDateKey)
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
        assertEquals("2027-11-25", TodoRecurrenceEngine.nextOccurrence("2026-11-26", relativeYearly)?.dueDateKey)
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
}
