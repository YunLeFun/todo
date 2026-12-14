package `fun`.yunle.todo.data.model

import `fun`.yunle.todo.data.TodoDateUtils
import org.json.JSONArray
import org.json.JSONObject
import java.security.MessageDigest
import java.time.DayOfWeek
import java.time.LocalDate
import java.time.ZonedDateTime
import java.time.temporal.ChronoUnit

enum class TodoCustomRecurrenceUnit(val label: String) {
    DAILY("天"),
    WEEKLY("周"),
    MONTHLY("月"),
    YEARLY("年"),
}

enum class TodoCustomRecurrenceEndMode(val label: String) {
    NO_END("永不"),
    END_DATE("指定日期"),
    NUMBERED("固定次数"),
}

data class NextOccurrenceResult(
    val dueDateKey: String,
    val nextRecurrence: TodoRecurrence,
)

object TodoRecurrenceEngine {
    private val WEEKDAY_MAP = mapOf(
        "sunday" to DayOfWeek.SUNDAY,
        "monday" to DayOfWeek.MONDAY,
        "tuesday" to DayOfWeek.TUESDAY,
        "wednesday" to DayOfWeek.WEDNESDAY,
        "thursday" to DayOfWeek.THURSDAY,
        "friday" to DayOfWeek.FRIDAY,
        "saturday" to DayOfWeek.SATURDAY,
    )

    private val WEEKDAY_NAME_BY_DAY = mapOf(
        DayOfWeek.SUNDAY to "sunday",
        DayOfWeek.MONDAY to "monday",
        DayOfWeek.TUESDAY to "tuesday",
        DayOfWeek.WEDNESDAY to "wednesday",
        DayOfWeek.THURSDAY to "thursday",
        DayOfWeek.FRIDAY to "friday",
        DayOfWeek.SATURDAY to "saturday",
    )

    fun buildRecurrence(
        preset: TodoRecurrencePreset,
        baseDateKey: String?,
        today: LocalDate = LocalDate.now(),
    ): TodoRecurrence? {
        if (preset == TodoRecurrencePreset.NONE) return null
        val anchorDate = baseDateKey?.let { runCatching { LocalDate.parse(it) }.getOrNull() } ?: today
        val anchorKey = anchorDate.toString()
        val weekdayName = WEEKDAY_NAME_BY_DAY[anchorDate.dayOfWeek] ?: "monday"

        val pattern: TodoRecurrencePattern
        val patternObj = JSONObject()

        when (preset) {
            TodoRecurrencePreset.NONE -> return null
            TodoRecurrencePreset.DAILY -> {
                pattern = TodoRecurrencePattern(type = "daily", interval = 1)
                patternObj.put("type", "daily")
                patternObj.put("interval", 1)
            }
            TodoRecurrencePreset.WEEKDAYS -> {
                val days = listOf("monday", "tuesday", "wednesday", "thursday", "friday")
                pattern = TodoRecurrencePattern(
                    type = "weekly",
                    interval = 1,
                    daysOfWeek = days,
                    firstDayOfWeek = "monday",
                )
                patternObj.put("type", "weekly")
                patternObj.put("interval", 1)
                patternObj.put("daysOfWeek", JSONArray(days))
                patternObj.put("firstDayOfWeek", "monday")
            }
            TodoRecurrencePreset.WEEKLY -> {
                val days = listOf(weekdayName)
                pattern = TodoRecurrencePattern(
                    type = "weekly",
                    interval = 1,
                    daysOfWeek = days,
                    firstDayOfWeek = "monday",
                )
                patternObj.put("type", "weekly")
                patternObj.put("interval", 1)
                patternObj.put("daysOfWeek", JSONArray(days))
                patternObj.put("firstDayOfWeek", "monday")
            }
            TodoRecurrencePreset.MONTHLY -> {
                val dom = anchorDate.dayOfMonth
                pattern = TodoRecurrencePattern(
                    type = "absoluteMonthly",
                    interval = 1,
                    dayOfMonth = dom,
                )
                patternObj.put("type", "absoluteMonthly")
                patternObj.put("interval", 1)
                patternObj.put("dayOfMonth", dom)
            }
            TodoRecurrencePreset.YEARLY -> {
                val dom = anchorDate.dayOfMonth
                val month = anchorDate.monthValue
                pattern = TodoRecurrencePattern(
                    type = "absoluteYearly",
                    interval = 1,
                    dayOfMonth = dom,
                    month = month,
                )
                patternObj.put("type", "absoluteYearly")
                patternObj.put("interval", 1)
                patternObj.put("dayOfMonth", dom)
                patternObj.put("month", month)
            }
        }

        val range = TodoRecurrenceRange(type = "noEnd", startDate = anchorKey)
        val rangeObj = JSONObject().apply {
            put("type", "noEnd")
            put("startDate", anchorKey)
        }
        val rawObj = JSONObject().apply {
            put("pattern", patternObj)
            put("range", rangeObj)
        }
        return TodoRecurrence(
            pattern = pattern,
            range = range,
            rawJson = rawObj.toString(),
        )
    }

    private val VALID_WEEK_INDEXES = setOf(
        "first",
        "second",
        "third",
        "fourth",
        "last",
    )

    private val MONDAY_FIRST_WEEKDAY_ORDER = listOf(
        "monday",
        "tuesday",
        "wednesday",
        "thursday",
        "friday",
        "saturday",
        "sunday",
    )

    fun buildCustomRecurrence(
        unit: TodoCustomRecurrenceUnit,
        interval: Int,
        daysOfWeek: List<String> = emptyList(),
        endMode: TodoCustomRecurrenceEndMode = TodoCustomRecurrenceEndMode.NO_END,
        endDateKey: String? = null,
        numberOfOccurrences: Int? = null,
        baseDateKey: String? = null,
        existing: TodoRecurrence? = null,
        today: LocalDate = LocalDate.now(),
    ): TodoRecurrence {
        val anchorDate = baseDateKey?.let { runCatching { LocalDate.parse(it) }.getOrNull() } ?: today
        val anchorKey = anchorDate.toString()
        val anchorWeekday = WEEKDAY_NAME_BY_DAY[anchorDate.dayOfWeek] ?: "monday"
        val dom = anchorDate.dayOfMonth
        val month = anchorDate.monthValue
        val clampedInterval = interval.coerceIn(1, 99)

        val rawObj = existing?.let { runCatching { JSONObject(it.rawJson) }.getOrNull() } ?: JSONObject()
        val patternObj = rawObj.optJSONObject("pattern") ?: JSONObject()
        val prevType = patternObj.optString("type", "")
        val prevDayOfMonth = patternObj.optInt("dayOfMonth", -1).takeIf { it in 1..31 }
        val prevMonth = patternObj.optInt("month", -1).takeIf { it in 1..12 }
        val prevDaysArr = patternObj.optJSONArray("daysOfWeek")
        val prevDaysOfWeek = buildList {
            if (prevDaysArr != null) {
                for (i in 0 until prevDaysArr.length()) {
                    val day = prevDaysArr.optString(i, "").trim().lowercase()
                    if (WEEKDAY_MAP.containsKey(day)) add(day)
                }
            }
        }
        val prevIndex = patternObj.optString("index", "").trim().lowercase()
            .takeIf { it in VALID_WEEK_INDEXES }
        val prevFirstDayOfWeek = patternObj.optString("firstDayOfWeek", "").trim().lowercase()
            .takeIf { WEEKDAY_MAP.containsKey(it) }

        patternObj.remove("daysOfWeek")
        patternObj.remove("dayOfMonth")
        patternObj.remove("month")
        patternObj.remove("index")

        val pattern: TodoRecurrencePattern = when (unit) {
            TodoCustomRecurrenceUnit.DAILY -> {
                patternObj.put("type", "daily")
                patternObj.put("interval", clampedInterval)
                patternObj.remove("firstDayOfWeek")
                TodoRecurrencePattern(type = "daily", interval = clampedInterval)
            }
            TodoCustomRecurrenceUnit.WEEKLY -> {
                val validDays = daysOfWeek
                    .map { it.trim().lowercase() }
                    .filter { WEEKDAY_MAP.containsKey(it) }
                    .toSet()
                val orderedDays = MONDAY_FIRST_WEEKDAY_ORDER.filter { it in validDays }
                val resolvedDays = orderedDays.ifEmpty { listOf(anchorWeekday) }
                val resolvedFirstDay: String? = prevFirstDayOfWeek ?: if (prevType == "weekly") null else "monday"
                patternObj.put("type", "weekly")
                patternObj.put("interval", clampedInterval)
                patternObj.put("daysOfWeek", JSONArray(resolvedDays))
                if (resolvedFirstDay != null) {
                    patternObj.put("firstDayOfWeek", resolvedFirstDay)
                } else {
                    patternObj.remove("firstDayOfWeek")
                }
                TodoRecurrencePattern(
                    type = "weekly",
                    interval = clampedInterval,
                    daysOfWeek = resolvedDays,
                    firstDayOfWeek = resolvedFirstDay,
                )
            }
            TodoCustomRecurrenceUnit.MONTHLY -> {
                if (prevType == "relativeMonthly" && prevIndex != null && prevDaysOfWeek.isNotEmpty()) {
                    patternObj.put("type", "relativeMonthly")
                    patternObj.put("interval", clampedInterval)
                    patternObj.put("daysOfWeek", JSONArray(prevDaysOfWeek))
                    patternObj.put("index", prevIndex)
                    patternObj.remove("firstDayOfWeek")
                    TodoRecurrencePattern(
                        type = "relativeMonthly",
                        interval = clampedInterval,
                        daysOfWeek = prevDaysOfWeek,
                        index = prevIndex,
                    )
                } else {
                    val resolvedDom = (if (prevType == "absoluteMonthly") prevDayOfMonth else null) ?: dom
                    patternObj.put("type", "absoluteMonthly")
                    patternObj.put("interval", clampedInterval)
                    patternObj.put("dayOfMonth", resolvedDom)
                    patternObj.remove("firstDayOfWeek")
                    TodoRecurrencePattern(
                        type = "absoluteMonthly",
                        interval = clampedInterval,
                        dayOfMonth = resolvedDom,
                    )
                }
            }
            TodoCustomRecurrenceUnit.YEARLY -> {
                if (prevType == "relativeYearly" && prevIndex != null && prevMonth != null && prevDaysOfWeek.isNotEmpty()) {
                    patternObj.put("type", "relativeYearly")
                    patternObj.put("interval", clampedInterval)
                    patternObj.put("daysOfWeek", JSONArray(prevDaysOfWeek))
                    patternObj.put("index", prevIndex)
                    patternObj.put("month", prevMonth)
                    patternObj.remove("firstDayOfWeek")
                    TodoRecurrencePattern(
                        type = "relativeYearly",
                        interval = clampedInterval,
                        daysOfWeek = prevDaysOfWeek,
                        month = prevMonth,
                        index = prevIndex,
                    )
                } else {
                    val resolvedDom = (if (prevType == "absoluteYearly") prevDayOfMonth else null) ?: dom
                    val resolvedMonth = (if (prevType == "absoluteYearly") prevMonth else null) ?: month
                    patternObj.put("type", "absoluteYearly")
                    patternObj.put("interval", clampedInterval)
                    patternObj.put("dayOfMonth", resolvedDom)
                    patternObj.put("month", resolvedMonth)
                    patternObj.remove("firstDayOfWeek")
                    TodoRecurrencePattern(
                        type = "absoluteYearly",
                        interval = clampedInterval,
                        dayOfMonth = resolvedDom,
                        month = resolvedMonth,
                    )
                }
            }
        }

        val rangeObj = rawObj.optJSONObject("range") ?: JSONObject()
        rangeObj.remove("endDate")
        rangeObj.remove("numberOfOccurrences")
        val existingStart = rangeObj.optString("startDate", "").trim()
            .takeIf { it.isNotEmpty() && runCatching { LocalDate.parse(it) }.isSuccess }
        val startDate = existingStart ?: anchorKey
        rangeObj.put("startDate", startDate)

        val parsedEnd = if (endMode == TodoCustomRecurrenceEndMode.END_DATE) {
            endDateKey?.trim()?.takeIf { it.isNotEmpty() && runCatching { LocalDate.parse(it) }.isSuccess }
        } else {
            null
        }

        val range: TodoRecurrenceRange = when {
            endMode == TodoCustomRecurrenceEndMode.END_DATE && parsedEnd != null -> {
                rangeObj.put("type", "endDate")
                rangeObj.put("endDate", parsedEnd)
                TodoRecurrenceRange(type = "endDate", startDate = startDate, endDate = parsedEnd)
            }
            endMode == TodoCustomRecurrenceEndMode.NUMBERED -> {
                val count = (numberOfOccurrences ?: 1).coerceIn(1, 999)
                rangeObj.put("type", "numbered")
                rangeObj.put("numberOfOccurrences", count)
                TodoRecurrenceRange(type = "numbered", startDate = startDate, numberOfOccurrences = count)
            }
            else -> {
                rangeObj.put("type", "noEnd")
                TodoRecurrenceRange(type = "noEnd", startDate = startDate)
            }
        }

        rawObj.put("pattern", patternObj)
        rawObj.put("range", rangeObj)
        return TodoRecurrence(
            pattern = pattern,
            range = range,
            rawJson = rawObj.toString(),
        )
    }

    fun nextOccurrence(
        fromBaseDateKey: String?,
        recurrence: TodoRecurrence,
        today: LocalDate = LocalDate.now(),
    ): NextOccurrenceResult? {
        val baseDate = fromBaseDateKey?.let { runCatching { LocalDate.parse(it) }.getOrNull() } ?: today
        val currentKey = baseDate.toString()

        val nextDate = stepDate(baseDate, recurrence.pattern)
        val nextKey = nextDate.toString()

        var updatedRecurrence = recurrence
        val range = recurrence.range
        if (range != null) {
            when (range.type.lowercase()) {
                "enddate" -> {
                    val endDate = range.endDate?.trim()?.takeIf { it.isNotEmpty() }
                    if (endDate != null && nextKey > endDate) {
                        return null
                    }
                }
                "numbered" -> {
                    val totalCount = range.numberOfOccurrences ?: return null
                    if (totalCount <= 0) return null
                    val startKey = range.startDate?.trim()?.takeIf { it.isNotEmpty() }
                    val startDate = startKey?.let { runCatching { LocalDate.parse(it) }.getOrNull() }
                    if (startKey != null && startDate != null && startKey <= currentKey) {
                        var occIndex = 1
                        var cursor: LocalDate = startDate
                        val maxIterations = minOf(totalCount + 1, 500_000)
                        while (cursor.toString() < currentKey && occIndex < maxIterations) {
                            cursor = stepDate(cursor, recurrence.pattern)
                            occIndex += 1
                        }
                        if (occIndex + 1 > totalCount) {
                            return null
                        }
                    } else {
                        if (totalCount <= 1) return null
                        val newRange = range.copy(numberOfOccurrences = totalCount - 1)
                        updatedRecurrence = updatingRange(recurrence, newRange)
                    }
                }
            }
        }

        return NextOccurrenceResult(dueDateKey = nextKey, nextRecurrence = updatedRecurrence)
    }

    fun shiftedReminderDateTime(
        from: TodoDateTime?,
        oldDueKey: String?,
        nextDueKey: String,
    ): TodoDateTime? {
        val reminder = from ?: return null
        val originalZoned = TodoDateUtils.parseLocalDateTime(reminder) ?: return null
        val reminderZone = TodoDateUtils.resolveZoneId(reminder.timeZone)
        val originalInZone = originalZoned.withZoneSameInstant(reminderZone)
        val nextDueDate = runCatching { LocalDate.parse(nextDueKey) }.getOrNull() ?: return null

        val dayOffset = if (!oldDueKey.isNullOrBlank()) {
            val oldDueDate = runCatching { LocalDate.parse(oldDueKey) }.getOrNull()
            if (oldDueDate != null) {
                ChronoUnit.DAYS.between(oldDueDate, originalInZone.toLocalDate())
            } else {
                0L
            }
        } else {
            0L
        }

        val targetDate = nextDueDate.plusDays(dayOffset)
        val shifted = ZonedDateTime.of(targetDate, originalInZone.toLocalTime(), reminderZone)
        return TodoDateUtils.encodeLocalReminderDateTime(shifted, preferredIdentifier = reminder.timeZone)
    }

    fun deterministicNextTaskId(
        parentTaskId: String,
        nextDueKey: String,
        attempt: Int = 0,
    ): String {
        val input = if (attempt <= 0) {
            "yunle-todo-recur-v1:${parentTaskId.lowercase()}:$nextDueKey"
        } else {
            "yunle-todo-recur-v1:${parentTaskId.lowercase()}:$nextDueKey:$attempt"
        }
        return sha256UuidV5(input)
    }

    fun deterministicChildMutationId(
        uid: String,
        parentTaskId: String,
        nextDueKey: String,
        attempt: Int = 0,
    ): String {
        val input = if (attempt <= 0) {
            "yunle-todo-migrate-v1:$uid:recur-mut:$nextDueKey:$parentTaskId"
        } else {
            "yunle-todo-migrate-v1:$uid:recur-mut:$nextDueKey:$parentTaskId:$attempt"
        }
        return sha256UuidV5(input)
    }

    private fun stepDate(baseDate: LocalDate, pattern: TodoRecurrencePattern): LocalDate {
        val interval = maxOf(1, pattern.interval)
        return when (pattern.type.lowercase()) {
            "daily" -> baseDate.plusDays(interval.toLong())
            "weekly" -> {
                val targetWeekdays = pattern.daysOfWeek.mapNotNull { WEEKDAY_MAP[it.lowercase()] }.toSet()
                if (targetWeekdays.isEmpty()) {
                    return baseDate.plusWeeks(interval.toLong())
                }
                val firstWeekday = pattern.firstDayOfWeek?.let { WEEKDAY_MAP[it.lowercase()] } ?: DayOfWeek.SUNDAY
                val currentOffset = (dayOfWeekToSun1(baseDate.dayOfWeek) - dayOfWeekToSun1(firstWeekday) + 7) % 7
                val weekStart = baseDate.minusDays(currentOffset.toLong())

                val laterOffset = targetWeekdays
                    .map { (dayOfWeekToSun1(it) - dayOfWeekToSun1(firstWeekday) + 7) % 7 }
                    .filter { it > currentOffset }
                    .minOrNull()
                if (laterOffset != null) {
                    return weekStart.plusDays(laterOffset.toLong())
                }
                val minTargetOffset = targetWeekdays
                    .map { (dayOfWeekToSun1(it) - dayOfWeekToSun1(firstWeekday) + 7) % 7 }
                    .minOrNull() ?: currentOffset
                val targetWeekStart = weekStart.plusWeeks(interval.toLong())
                targetWeekStart.plusDays(minTargetOffset.toLong())
            }
            "absolutemonthly" -> {
                val targetMonthStart = baseDate.withDayOfMonth(1).plusMonths(interval.toLong())
                val preferredDay = pattern.dayOfMonth ?: baseDate.dayOfMonth
                clampedDateInMonth(targetMonthStart, preferredDay)
            }
            "relativemonthly" -> {
                val targetMonthStart = baseDate.withDayOfMonth(1).plusMonths(interval.toLong())
                resolveRelativeWeekdayDate(targetMonthStart, pattern.daysOfWeek, pattern.index)
                    ?: clampedDateInMonth(targetMonthStart, pattern.dayOfMonth ?: baseDate.dayOfMonth)
            }
            "absoluteyearly" -> {
                val preferredMonth = pattern.month?.takeIf { it in 1..12 } ?: baseDate.monthValue
                val targetMonthStart = LocalDate.of(baseDate.year + interval, preferredMonth, 1)
                val preferredDay = pattern.dayOfMonth ?: baseDate.dayOfMonth
                clampedDateInMonth(targetMonthStart, preferredDay)
            }
            "relativeyearly" -> {
                val preferredMonth = pattern.month?.takeIf { it in 1..12 } ?: baseDate.monthValue
                val targetMonthStart = LocalDate.of(baseDate.year + interval, preferredMonth, 1)
                resolveRelativeWeekdayDate(targetMonthStart, pattern.daysOfWeek, pattern.index)
                    ?: clampedDateInMonth(targetMonthStart, pattern.dayOfMonth ?: baseDate.dayOfMonth)
            }
            else -> baseDate.plusDays(interval.toLong())
        }
    }

    private fun dayOfWeekToSun1(day: DayOfWeek): Int = when (day) {
        DayOfWeek.SUNDAY -> 1
        DayOfWeek.MONDAY -> 2
        DayOfWeek.TUESDAY -> 3
        DayOfWeek.WEDNESDAY -> 4
        DayOfWeek.THURSDAY -> 5
        DayOfWeek.FRIDAY -> 6
        DayOfWeek.SATURDAY -> 7
    }

    private fun clampedDateInMonth(monthStart: LocalDate, day: Int): LocalDate {
        val clamped = day.coerceIn(1, monthStart.lengthOfMonth())
        return monthStart.withDayOfMonth(clamped)
    }

    private fun resolveRelativeWeekdayDate(
        monthStart: LocalDate,
        daysOfWeek: List<String>,
        index: String?,
    ): LocalDate? {
        val targetWeekdays = daysOfWeek.mapNotNull { WEEKDAY_MAP[it.lowercase()] }.toSet()
        if (targetWeekdays.isEmpty()) return null
        val matching = buildList {
            for (day in 1..monthStart.lengthOfMonth()) {
                val candidate = monthStart.withDayOfMonth(day)
                if (candidate.dayOfWeek in targetWeekdays) {
                    add(candidate)
                }
            }
        }
        if (matching.isEmpty()) return null
        return when (index?.lowercase()) {
            "second" -> matching[minOf(1, matching.lastIndex)]
            "third" -> matching[minOf(2, matching.lastIndex)]
            "fourth" -> matching[minOf(3, matching.lastIndex)]
            "last" -> matching.last()
            else -> matching.first()
        }
    }

    private fun updatingRange(
        recurrence: TodoRecurrence,
        range: TodoRecurrenceRange,
    ): TodoRecurrence {
        val rawObj = runCatching { JSONObject(recurrence.rawJson) }.getOrElse { JSONObject() }
        val rangeObj = rawObj.optJSONObject("range") ?: JSONObject()
        rangeObj.put("type", range.type)
        if (range.startDate != null) rangeObj.put("startDate", range.startDate) else rangeObj.remove("startDate")
        if (range.endDate != null) rangeObj.put("endDate", range.endDate) else rangeObj.remove("endDate")
        if (range.numberOfOccurrences != null) {
            rangeObj.put("numberOfOccurrences", range.numberOfOccurrences)
        } else {
            rangeObj.remove("numberOfOccurrences")
        }
        rawObj.put("range", rangeObj)
        return TodoRecurrence(
            pattern = recurrence.pattern,
            range = range,
            rawJson = rawObj.toString(),
        )
    }

    fun deterministicChecklistStepId(
        parentTaskId: String,
        nextDueKey: String,
        stepIndex: Int,
    ): String = sha256UuidV5("yunle-todo-step-v1:${parentTaskId.lowercase()}:$nextDueKey:$stepIndex")

    private fun sha256UuidV5(input: String): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(input.toByteArray(Charsets.UTF_8))
        val bytes = digest.copyOfRange(0, 16)
        bytes[6] = ((bytes[6].toInt() and 0x0F) or 0x50).toByte()
        bytes[8] = ((bytes[8].toInt() and 0x3F) or 0x80).toByte()
        val hex = CharArray(36)
        var outIdx = 0
        for (i in 0 until 16) {
            if (i == 4 || i == 6 || i == 8 || i == 10) {
                hex[outIdx++] = '-'
            }
            val b = bytes[i].toInt() and 0xFF
            hex[outIdx++] = HEX_DIGITS[b ushr 4]
            hex[outIdx++] = HEX_DIGITS[b and 0x0F]
        }
        return String(hex)
    }

    private val HEX_DIGITS = "0123456789abcdef".toCharArray()
}
