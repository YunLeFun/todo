package `fun`.yunle.todo

import `fun`.yunle.todo.data.model.CompletedCleanupPreset
import `fun`.yunle.todo.data.model.CompletedCleanupTimestampHelper
import `fun`.yunle.todo.data.model.TodoDateTime
import `fun`.yunle.todo.data.model.TodoStatus
import `fun`.yunle.todo.data.model.TodoTaskItem
import `fun`.yunle.todo.data.model.TodoTaskValue
import org.junit.Assert.assertEquals
import org.junit.Test

class CompletedCleanupTest {
    @Test
    fun filtersCompletedTasksByCompletedDateTimeWithUtcAndUpdatedAtFallback() {
        val nowMs = CompletedCleanupTimestampHelper.parseEpochMillis("2026-12-22T10:00:00Z")!!
        val oldNoTz = TodoTaskItem(
            id = "t-old-1",
            version = 1,
            value = TodoTaskValue(
                title = "旧已完成-无时区",
                status = TodoStatus.COMPLETED,
                completedDateTime = TodoDateTime(dateTime = "2026-07-01T08:00:00", timeZone = "UTC"),
                rawJson = "{}",
            ),
            updatedAt = "2026-12-20T00:00:00Z",
        )
        val oldFallback = TodoTaskItem(
            id = "t-old-2",
            version = 1,
            value = TodoTaskValue(
                title = "旧已完成-非法回退",
                status = TodoStatus.COMPLETED,
                completedDateTime = TodoDateTime(dateTime = "invalid-dt", timeZone = "UTC"),
                rawJson = "{}",
            ),
            updatedAt = "2026-08-01T00:00:00Z",
        )
        val recent = TodoTaskItem(
            id = "t-recent",
            version = 1,
            value = TodoTaskValue(
                title = "近期已完成",
                status = TodoStatus.COMPLETED,
                completedDateTime = TodoDateTime(dateTime = "2026-12-10T00:00:00Z", timeZone = "UTC"),
                rawJson = "{}",
            ),
            updatedAt = "2026-12-10T00:00:00Z",
        )
        val active = TodoTaskItem(
            id = "t-active",
            version = 1,
            value = TodoTaskValue(
                title = "未完成",
                status = TodoStatus.NOT_STARTED,
                rawJson = "{}",
            ),
            updatedAt = "2026-07-01T00:00:00Z",
        )

        val matched90 = CompletedCleanupTimestampHelper.filterCompletedTasks(
            listOf(oldNoTz, oldFallback, recent, active),
            CompletedCleanupPreset.DAYS_90,
            nowMs,
        )
        assertEquals(listOf("t-old-1", "t-old-2"), matched90.map { it.id })

        val matchedAll = CompletedCleanupTimestampHelper.filterCompletedTasks(
            listOf(oldNoTz, oldFallback, recent, active),
            CompletedCleanupPreset.ALL,
            nowMs,
        )
        assertEquals(listOf("t-old-1", "t-old-2", "t-recent"), matchedAll.map { it.id })
    }
}
