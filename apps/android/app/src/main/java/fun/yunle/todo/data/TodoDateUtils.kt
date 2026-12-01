package `fun`.yunle.todo.data

import java.time.DayOfWeek
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneOffset
import java.time.temporal.ChronoUnit
import java.time.temporal.TemporalAdjusters

enum class DueTone {
    OVERDUE,
    TODAY,
    TOMORROW,
    UPCOMING,
}

enum class PlannedHorizon(val key: String, val label: String) {
    OVERDUE("overdue", "已逾期"),
    TODAY("today", "今天"),
    TOMORROW("tomorrow", "明天"),
    LATER("later", "更晚"),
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

    fun bucketForDueDate(dueDateKey: String?, today: LocalDate = LocalDate.now()): PlannedHorizon? {
        if (dueDateKey.isNullOrBlank()) return null
        val target = runCatching { LocalDate.parse(dueDateKey) }.getOrNull() ?: return null
        val delta = ChronoUnit.DAYS.between(today, target).toInt()
        return when {
            delta < 0 -> PlannedHorizon.OVERDUE
            delta == 0 -> PlannedHorizon.TODAY
            delta == 1 -> PlannedHorizon.TOMORROW
            else -> PlannedHorizon.LATER
        }
    }

    fun formatHeaderDate(today: LocalDate = LocalDate.now()): String {
        val weekdayCn = when (today.dayOfWeek) {
            DayOfWeek.MONDAY -> "周一"
            DayOfWeek.TUESDAY -> "周二"
            DayOfWeek.WEDNESDAY -> "周三"
            DayOfWeek.THURSDAY -> "周四"
            DayOfWeek.FRIDAY -> "周五"
            DayOfWeek.SATURDAY -> "周六"
            DayOfWeek.SUNDAY -> "周日"
        }
        return "${today.monthValue}月${today.dayOfMonth}日 $weekdayCn"
    }

    fun dateKeyToUtcMidnightMillis(dateKey: String?): Long? {
        if (dateKey.isNullOrBlank()) return null
        val parsed = runCatching { LocalDate.parse(dateKey) }.getOrNull() ?: return null
        return parsed.atStartOfDay(ZoneOffset.UTC).toInstant().toEpochMilli()
    }

    fun epochMillisToDateKey(epochMillis: Long): String =
        Instant.ofEpochMilli(epochMillis).atZone(ZoneOffset.UTC).toLocalDate().toString()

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
            delta == 2 -> DueDisplay(label = "后天", tone = DueTone.UPCOMING)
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
