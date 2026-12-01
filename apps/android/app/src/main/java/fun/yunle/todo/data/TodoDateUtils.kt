package `fun`.yunle.todo.data

import java.time.DayOfWeek
import java.time.LocalDate
import java.time.temporal.ChronoUnit
import java.time.temporal.TemporalAdjusters

enum class DueTone {
    OVERDUE,
    TODAY,
    TOMORROW,
    UPCOMING,
}

data class DueDisplay(
    val label: String,
    val tone: DueTone,
)

object TodoDateUtils {
    fun todayKey(today: LocalDate = LocalDate.now()): String = today.toString()

    fun tomorrowKey(today: LocalDate = LocalDate.now()): String = today.plusDays(1).toString()

    fun nextMondayKey(today: LocalDate = LocalDate.now()): String =
        today.with(TemporalAdjusters.next(DayOfWeek.MONDAY)).toString()

    fun isDueTodayOrOverdue(dueDateKey: String?, today: LocalDate = LocalDate.now()): Boolean {
        if (dueDateKey.isNullOrBlank()) return false
        val parsed = runCatching { LocalDate.parse(dueDateKey) }.getOrNull() ?: return false
        return !parsed.isAfter(today)
    }

    fun formatDueDisplay(dueDateKey: String?, today: LocalDate = LocalDate.now()): DueDisplay? {
        if (dueDateKey.isNullOrBlank()) return null
        val target = runCatching { LocalDate.parse(dueDateKey) }.getOrNull() ?: return null
        val delta = ChronoUnit.DAYS.between(today, target).toInt()
        return when {
            delta < 0 -> {
                val overdueDays = -delta
                val label = if (overdueDays == 1) "昨天" else "逾期 $overdueDays 天"
                DueDisplay(label = label, tone = DueTone.OVERDUE)
            }
            delta == 0 -> DueDisplay(label = "今天", tone = DueTone.TODAY)
            delta == 1 -> DueDisplay(label = "明天", tone = DueTone.TOMORROW)
            else -> {
                val label = if (target.year == today.year) {
                    "${target.monthValue}月${target.dayOfMonth}日"
                } else {
                    "${target.year}/${target.monthValue}/${target.dayOfMonth}"
                }
                DueDisplay(label = label, tone = DueTone.UPCOMING)
            }
        }
    }
}
