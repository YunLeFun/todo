package `fun`.yunle.todo.data

import `fun`.yunle.todo.data.model.TodoDateTime
import `fun`.yunle.todo.data.model.TodoTaskValue
import java.time.DayOfWeek
import java.time.Instant
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.LocalTime
import java.time.ZoneId
import java.time.ZoneOffset
import java.time.ZonedDateTime
import java.time.format.DateTimeFormatter
import java.time.temporal.ChronoUnit
import java.time.temporal.TemporalAdjusters
import java.util.Locale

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
    private val WINDOWS_TIMEZONE_TO_IANA = mapOf(
        "utc" to "UTC",
        "coordinated universal time" to "UTC",
        "china standard time" to "Asia/Shanghai",
        "taipei standard time" to "Asia/Taipei",
        "singapore standard time" to "Asia/Singapore",
        "tokyo standard time" to "Asia/Tokyo",
        "korea standard time" to "Asia/Seoul",
        "india standard time" to "Asia/Kolkata",
        "pacific standard time" to "America/Los_Angeles",
        "mountain standard time" to "America/Denver",
        "central standard time" to "America/Chicago",
        "eastern standard time" to "America/New_York",
        "atlantic standard time" to "America/Halifax",
        "gmt standard time" to "Europe/London",
        "greenwich standard time" to "Atlantic/Reykjavik",
        "w. europe standard time" to "Europe/Berlin",
        "central europe standard time" to "Europe/Budapest",
        "central european standard time" to "Europe/Warsaw",
        "romance standard time" to "Europe/Paris",
        "russian standard time" to "Europe/Moscow",
        "aus eastern standard time" to "Australia/Sydney",
        "cen. australia standard time" to "Australia/Adelaide",
        "w. australia standard time" to "Australia/Perth",
        "new zealand standard time" to "Pacific/Auckland",
        "hawaiian standard time" to "Pacific/Honolulu",
        "alaskan standard time" to "America/Anchorage",
    )

    private val LOCAL_REMINDER_OUT_FORMAT = DateTimeFormatter.ofPattern("yyyy-MM-dd'T'HH:mm:ss", Locale.US)
    private val REMINDER_TIME_FORMAT = DateTimeFormatter.ofPattern("HH:mm", Locale.CHINA)
    private val LOCAL_DATE_TIME_FORMATS = listOf(
        DateTimeFormatter.ofPattern("yyyy-MM-dd'T'HH:mm:ss.SSSSSSS", Locale.US),
        DateTimeFormatter.ofPattern("yyyy-MM-dd'T'HH:mm:ss.SSS", Locale.US),
        DateTimeFormatter.ofPattern("yyyy-MM-dd'T'HH:mm:ss", Locale.US),
        DateTimeFormatter.ofPattern("yyyy-MM-dd'T'HH:mm", Locale.US),
    )

    fun todayKey(today: LocalDate = LocalDate.now()): String = today.toString()

    fun tomorrowKey(today: LocalDate = LocalDate.now()): String = today.plusDays(1).toString()

    fun nextMondayKey(today: LocalDate = LocalDate.now()): String =
        today.with(TemporalAdjusters.next(DayOfWeek.MONDAY)).toString()

    fun isDueTodayOrOverdue(dueDateKey: String?, today: LocalDate = LocalDate.now()): Boolean {
        if (dueDateKey.isNullOrBlank()) return false
        val parsed = runCatching { LocalDate.parse(dueDateKey) }.getOrNull() ?: return false
        return !parsed.isAfter(today)
    }

    fun isDueToday(dueDateKey: String?, today: LocalDate = LocalDate.now()): Boolean {
        if (dueDateKey.isNullOrBlank()) return false
        val parsed = runCatching { LocalDate.parse(dueDateKey) }.getOrNull() ?: return false
        return parsed == today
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

    fun resolveZoneId(identifier: String?): ZoneId {
        val tzId = identifier?.trim()?.takeIf { it.isNotEmpty() } ?: return ZoneId.systemDefault()
        if (
            tzId.equals("UTC", ignoreCase = true) ||
            tzId.equals("Etc/UTC", ignoreCase = true) ||
            tzId.equals("Coordinated Universal Time", ignoreCase = true)
        ) {
            return ZoneOffset.UTC
        }
        runCatching { ZoneId.of(tzId) }.getOrNull()?.let { return it }
        WINDOWS_TIMEZONE_TO_IANA[tzId.lowercase()]?.let { mapped ->
            runCatching { ZoneId.of(mapped) }.getOrNull()?.let { return it }
        }
        return ZoneId.systemDefault()
    }

    fun parseLocalDateTime(dt: TodoDateTime?): ZonedDateTime? {
        val raw = dt?.dateTime?.trim()?.replace(' ', 'T')?.takeIf { it.isNotEmpty() } ?: return null
        val zone = resolveZoneId(dt.timeZone)
        runCatching { ZonedDateTime.parse(raw) }.getOrNull()?.let { return it }
        runCatching { Instant.parse(raw).atZone(zone) }.getOrNull()?.let { return it }
        for (formatter in LOCAL_DATE_TIME_FORMATS) {
            val local = runCatching { LocalDateTime.parse(raw, formatter) }.getOrNull()
            if (local != null) {
                return local.atZone(zone)
            }
        }
        return runCatching { LocalDateTime.parse(raw).atZone(zone) }.getOrNull()
    }

    fun parseCompletedDateTime(dt: TodoDateTime?): ZonedDateTime? {
        val raw = dt?.dateTime?.trim()?.replace(' ', 'T')?.takeIf { it.isNotEmpty() } ?: return null
        val effectiveTz = dt.timeZone?.trim()?.takeIf { it.isNotEmpty() } ?: "UTC"
        return parseLocalDateTime(TodoDateTime(dateTime = raw, timeZone = effectiveTz))
    }

    fun encodeLocalReminderDateTime(
        zonedDateTime: ZonedDateTime,
        preferredIdentifier: String? = null,
    ): TodoDateTime {
        val trimmed = preferredIdentifier?.trim()?.takeIf { it.isNotEmpty() }
        val targetZone = if (trimmed != null) resolveZoneId(trimmed) else zonedDateTime.zone
        val localized = zonedDateTime.withZoneSameInstant(targetZone)
        val tzLabel = trimmed ?: targetZone.id
        return TodoDateTime(
            dateTime = localized.format(LOCAL_REMINDER_OUT_FORMAT),
            timeZone = tzLabel,
        )
    }

    fun formatReminderDisplay(
        dt: TodoDateTime?,
        now: ZonedDateTime = ZonedDateTime.now(),
        omitDateMatchingDueKey: String? = null,
    ): String? {
        val parsed = parseLocalDateTime(dt) ?: return null
        val local = parsed.withZoneSameInstant(now.zone)
        val dateKey = local.toLocalDate().toString()
        val today = now.toLocalDate()
        val todayStr = todayKey(today)
        val tomorrowStr = tomorrowKey(today)
        val timeStr = local.format(REMINDER_TIME_FORMAT)
        if (!omitDateMatchingDueKey.isNullOrBlank() && dateKey == omitDateMatchingDueKey) return timeStr
        if (dateKey == todayStr) return "今天 $timeStr"
        if (dateKey == tomorrowStr) return "明天 $timeStr"
        val dayLabel = formatDueDisplay(dateKey, today)?.label ?: dateKey
        return "$dayLabel $timeStr"
    }

    fun formatTaskRemindersDisplay(
        task: TodoTaskValue,
        now: ZonedDateTime = ZonedDateTime.now(),
        omitDateMatchingDueKey: String? = null,
    ): String? {
        val reminders = task.effectiveReminders()
        if (reminders.isEmpty()) return null
        val nowInstant = now.toInstant()
        val chosen = reminders.firstOrNull { entry ->
            val parsed = parseLocalDateTime(entry.asDateTime())
            parsed != null && parsed.toInstant().isAfter(nowInstant)
        } ?: reminders.last()
        val base = formatReminderDisplay(
            chosen.asDateTime(),
            now = now,
            omitDateMatchingDueKey = omitDateMatchingDueKey,
        ) ?: return null
        return if (reminders.size > 1) "$base +${reminders.size - 1}" else base
    }

    /**
     * Returns today at 20:00 if currently before 20:00; otherwise tomorrow at 20:00.
     */
    fun nextReminderEveningPreset(now: ZonedDateTime = ZonedDateTime.now()): ZonedDateTime {
        val todayEvening = now.toLocalDate().atTime(LocalTime.of(20, 0)).atZone(now.zone)
        return if (now.isBefore(todayEvening)) todayEvening else todayEvening.plusDays(1)
    }
}
