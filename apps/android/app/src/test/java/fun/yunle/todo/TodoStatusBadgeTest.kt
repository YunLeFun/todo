package `fun`.yunle.todo

import `fun`.yunle.todo.data.model.TodoStatus
import `fun`.yunle.todo.data.shared.SharedTaskValue
import `fun`.yunle.todo.ui.hasPersonalTaskMeta
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class TodoStatusBadgeTest {
    @Test
    fun todoStatusLabelsAndCompletedOverrideMatchSpec() {
        assertEquals("未开始", TodoStatus.NOT_STARTED.displayLabel)
        assertEquals("进行中", TodoStatus.IN_PROGRESS.displayLabel)
        assertEquals("已完成", TodoStatus.COMPLETED.displayLabel)
        assertEquals("等待他人", TodoStatus.WAITING_ON_OTHERS.displayLabel)
        assertEquals("已推迟", TodoStatus.DEFERRED.displayLabel)

        assertNull(TodoStatus.NOT_STARTED.secondaryStatusLabel)
        assertNull(TodoStatus.COMPLETED.secondaryStatusLabel)
        assertEquals("进行中", TodoStatus.IN_PROGRESS.secondaryStatusLabel)
        assertEquals("等待他人", TodoStatus.WAITING_ON_OTHERS.secondaryStatusLabel)
        assertEquals("已推迟", TodoStatus.DEFERRED.secondaryStatusLabel)

        assertEquals(
            TodoStatus.IN_PROGRESS,
            TodoStatus.resolveDisplayStatus(TodoStatus.IN_PROGRESS, isVisuallyCompleted = false),
        )
        assertEquals(
            TodoStatus.COMPLETED,
            TodoStatus.resolveDisplayStatus(TodoStatus.IN_PROGRESS, isVisuallyCompleted = true),
        )
        assertEquals(
            TodoStatus.COMPLETED,
            TodoStatus.resolveDisplayStatus(TodoStatus.WAITING_ON_OTHERS, isVisuallyCompleted = true),
        )
        assertEquals(
            TodoStatus.COMPLETED,
            TodoStatus.resolveDisplayStatus(TodoStatus.DEFERRED, isVisuallyCompleted = true),
        )
    }

    @Test
    fun sharedTaskValueParsesTodoStatusWithFallback() {
        assertEquals(TodoStatus.NOT_STARTED, SharedTaskValue(title = "a", status = "notStarted").todoStatus)
        assertEquals(TodoStatus.IN_PROGRESS, SharedTaskValue(title = "b", status = "inProgress").todoStatus)
        assertEquals(TodoStatus.WAITING_ON_OTHERS, SharedTaskValue(title = "c", status = "waitingOnOthers").todoStatus)
        assertEquals(TodoStatus.DEFERRED, SharedTaskValue(title = "d", status = "deferred").todoStatus)
        assertEquals(TodoStatus.COMPLETED, SharedTaskValue(title = "e", status = "completed").todoStatus)
        assertEquals(TodoStatus.NOT_STARTED, SharedTaskValue(title = "f", status = "unknownStatus").todoStatus)
    }

    @Test
    fun hasPersonalTaskMetaIncludesSubStatusIndependentlyOfDeferredError() {
        assertFalse(
            hasPersonalTaskMeta(
                displayedStatus = TodoStatus.NOT_STARTED,
                hasDue = false,
                hasReminder = false,
                hasRecurrence = false,
                hasListTitle = false,
                hasNote = false,
                checklistTotal = 0,
                attachmentCount = 0,
                safeLinkCount = 0,
                hasTags = false,
                hasDeferredError = false,
            ),
        )
        assertFalse(
            hasPersonalTaskMeta(
                displayedStatus = TodoStatus.COMPLETED,
                hasDue = false,
                hasReminder = false,
                hasRecurrence = false,
                hasListTitle = false,
                hasNote = false,
                checklistTotal = 0,
                attachmentCount = 0,
                safeLinkCount = 0,
                hasTags = false,
                hasDeferredError = false,
            ),
        )
        assertTrue(
            hasPersonalTaskMeta(
                displayedStatus = TodoStatus.IN_PROGRESS,
                hasDue = false,
                hasReminder = false,
                hasRecurrence = false,
                hasListTitle = false,
                hasNote = false,
                checklistTotal = 0,
                attachmentCount = 0,
                safeLinkCount = 0,
                hasTags = false,
                hasDeferredError = false,
            ),
        )
        assertTrue(
            hasPersonalTaskMeta(
                displayedStatus = TodoStatus.DEFERRED,
                hasDue = false,
                hasReminder = false,
                hasRecurrence = false,
                hasListTitle = false,
                hasNote = false,
                checklistTotal = 0,
                attachmentCount = 0,
                safeLinkCount = 0,
                hasTags = false,
                hasDeferredError = false,
            ),
        )
        assertTrue(
            hasPersonalTaskMeta(
                displayedStatus = TodoStatus.NOT_STARTED,
                hasDue = false,
                hasReminder = false,
                hasRecurrence = false,
                hasListTitle = false,
                hasNote = false,
                checklistTotal = 0,
                attachmentCount = 0,
                safeLinkCount = 0,
                hasTags = false,
                hasDeferredError = true,
            ),
        )
    }
}
