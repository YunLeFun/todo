using System.Globalization;
using System.Security.Cryptography;
using System.Text;

namespace YunTodo.Core.Models;

public sealed record RecurringSuccessorDraft(
    string TaskId,
    string MutationId,
    TodoTaskValue Value,
    DateOnly NextDueDate
);

/// <summary>
/// Deterministic recurrence engine matching Apple/Web semantics for successor task IDs,
/// month-end / leap-day clamping, numbered &amp; endDate limits, and DST-safe reminder shifts.
/// </summary>
public static class TodoRecurrenceEngine
{
    private static readonly Dictionary<string, DayOfWeek> WeekdayMap = new(StringComparer.OrdinalIgnoreCase)
    {
        ["sunday"] = DayOfWeek.Sunday,
        ["monday"] = DayOfWeek.Monday,
        ["tuesday"] = DayOfWeek.Tuesday,
        ["wednesday"] = DayOfWeek.Wednesday,
        ["thursday"] = DayOfWeek.Thursday,
        ["friday"] = DayOfWeek.Friday,
        ["saturday"] = DayOfWeek.Saturday,
    };

    private static readonly Dictionary<DayOfWeek, string> WeekdayNames = new()
    {
        [DayOfWeek.Sunday] = "sunday",
        [DayOfWeek.Monday] = "monday",
        [DayOfWeek.Tuesday] = "tuesday",
        [DayOfWeek.Wednesday] = "wednesday",
        [DayOfWeek.Thursday] = "thursday",
        [DayOfWeek.Friday] = "friday",
        [DayOfWeek.Saturday] = "saturday",
    };

    public static TodoRecurrence? BuildRecurrence(TodoRecurrencePreset preset, DateOnly anchorDate)
    {
        if (preset == TodoRecurrencePreset.None)
            return null;

        var anchorKey = TodoJson.FormatDateKey(anchorDate);
        TodoRecurrencePattern pattern = preset switch
        {
            TodoRecurrencePreset.Daily => new TodoRecurrencePattern { Type = "daily", Interval = 1 },
            TodoRecurrencePreset.Weekdays => new TodoRecurrencePattern
            {
                Type = "weekly",
                Interval = 1,
                DaysOfWeek = ["monday", "tuesday", "wednesday", "thursday", "friday"],
                FirstDayOfWeek = "monday",
            },
            TodoRecurrencePreset.Weekly => new TodoRecurrencePattern
            {
                Type = "weekly",
                Interval = 1,
                DaysOfWeek = [WeekdayNames[anchorDate.DayOfWeek]],
                FirstDayOfWeek = "monday",
            },
            TodoRecurrencePreset.Monthly => new TodoRecurrencePattern
            {
                Type = "absoluteMonthly",
                Interval = 1,
                DayOfMonth = anchorDate.Day,
            },
            TodoRecurrencePreset.Yearly => new TodoRecurrencePattern
            {
                Type = "absoluteYearly",
                Interval = 1,
                DayOfMonth = anchorDate.Day,
                Month = anchorDate.Month,
            },
            _ => throw new ArgumentOutOfRangeException(nameof(preset)),
        };

        return new TodoRecurrence
        {
            Pattern = pattern,
            Range = new TodoRecurrenceRange
            {
                Type = "noEnd",
                StartDate = anchorKey,
            },
        };
    }

    public static TodoRecurrencePreset DetectPreset(TodoRecurrence? recurrence)
    {
        if (recurrence is null)
            return TodoRecurrencePreset.None;

        var type = recurrence.Pattern.Type.Trim().ToLowerInvariant();
        var interval = Math.Max(1, recurrence.Pattern.Interval);
        if (interval != 1)
            return TodoRecurrencePreset.None;

        return type switch
        {
            "daily" => TodoRecurrencePreset.Daily,
            "weekly" when IsWeekdays(recurrence.Pattern.DaysOfWeek) => TodoRecurrencePreset.Weekdays,
            "weekly" => TodoRecurrencePreset.Weekly,
            "absolutemonthly" => TodoRecurrencePreset.Monthly,
            "absoluteyearly" => TodoRecurrencePreset.Yearly,
            _ => TodoRecurrencePreset.None,
        };
    }

    public static DateOnly? ComputeNextOccurrenceDate(TodoRecurrence recurrence, DateOnly baseDate)
    {
        var rangeType = recurrence.Range.Type.Trim().ToLowerInvariant();
        var startDate = TodoJson.TryParseDateOnly(recurrence.Range.StartDate);
        var nextDate = AdvancePatternDate(recurrence.Pattern, baseDate);
        if (startDate.HasValue && nextDate < startDate.Value)
            nextDate = startDate.Value;

        if (rangeType == "enddate")
        {
            var endDate = TodoJson.TryParseDateOnly(recurrence.Range.EndDate);
            if (endDate.HasValue && nextDate > endDate.Value)
                return null;
        }
        else if (rangeType == "numbered")
        {
            var totalCount = recurrence.Range.NumberOfOccurrences ?? 0;
            if (totalCount <= 0)
                return null;

            if (startDate.HasValue && startDate.Value <= baseDate)
            {
                var occIndex = 1;
                var cursor = startDate.Value;
                var maxIterations = Math.Min(totalCount + 1, 500_000);
                while (cursor < baseDate && occIndex < maxIterations)
                {
                    cursor = AdvancePatternDate(recurrence.Pattern, cursor);
                    occIndex++;
                }
                if (occIndex + 1 > totalCount)
                    return null;
            }
            else if (totalCount <= 1)
            {
                return null;
            }
        }

        return nextDate;
    }

    public static RecurringSuccessorDraft? ComputeSuccessorTask(
        string parentTaskId,
        TodoTaskValue parentTask,
        DateOnly today,
        string uid,
        int attempt = 0)
    {
        if (parentTask.Recurrence is null)
            return null;

        var oldDueDate = parentTask.DueDate;
        var baseDate = oldDueDate ?? today;
        var nextDueDate = ComputeNextOccurrenceDate(parentTask.Recurrence, baseDate);
        if (!nextDueDate.HasValue)
            return null;

        var nextDueKey = TodoJson.FormatDateKey(nextDueDate.Value);
        var nextRange = UpdateRangeForNextOccurrence(parentTask.Recurrence.Range, baseDate);
        var nextRecurrence = parentTask.Recurrence with { Range = nextRange };

        var nextChecklist = parentTask.ChecklistItems?
            .Select(item => item with { IsChecked = false })
            .ToList();

        var shiftedEntries = new List<TodoReminderEntry>();
        foreach (var entry in TodoReminderNormalizer.GetEffectiveReminders(parentTask))
        {
            var shifted = ShiftReminderDateTime(entry.AsDateTime(), oldDueDate, nextDueDate.Value);
            if (shifted is not null)
            {
                shiftedEntries.Add(new TodoReminderEntry
                {
                    Id = entry.Id,
                    DateTime = shifted.DateTime,
                    TimeZone = shifted.TimeZone,
                });
            }
        }
        var normalizedReminders = TodoReminderNormalizer.Normalize(shiftedEntries);
        var nextMyDayDate = nextDueDate.Value == today ? TodoJson.FormatDateKey(today) : null;

        var nextValue = parentTask with
        {
            Status = TodoStatus.NotStarted,
            CompletedDateTime = null,
            DueDateTime = TodoJson.EncodeDueDate(nextDueDate.Value),
            ReminderDateTime = normalizedReminders.Primary,
            IsReminderOn = normalizedReminders.IsReminderOn ? true : null,
            AdditionalReminders = normalizedReminders.Additional.Count > 0 ? normalizedReminders.Additional : null,
            Recurrence = nextRecurrence,
            ChecklistItems = nextChecklist,
            MyDayDate = nextMyDayDate,
            Attachments = null,
        };

        var nextTaskId = DeterministicNextTaskId(parentTaskId, nextDueKey, attempt);
        var childMutationId = DeterministicChildMutationId(uid, parentTaskId, nextDueKey, attempt);

        return new RecurringSuccessorDraft(nextTaskId, childMutationId, nextValue, nextDueDate.Value);
    }

    public static TodoDateTime? ShiftReminderDateTime(
        TodoDateTime? reminder,
        DateOnly? oldDueDate,
        DateOnly nextDueDate)
    {
        if (reminder is null || string.IsNullOrWhiteSpace(reminder.DateTime))
            return null;

        var raw = reminder.DateTime.Trim();
        var originalDate = TodoJson.TryParseDateOnly(raw);
        if (!originalDate.HasValue)
            return null;

        var dayOffset = oldDueDate.HasValue
            ? originalDate.Value.DayNumber - oldDueDate.Value.DayNumber
            : 0;
        var targetDate = nextDueDate.AddDays(dayOffset);

        var timePart = raw.Length > 10 ? raw[10..] : "T09:00:00";
        if (!timePart.StartsWith('T'))
        {
            timePart = "T09:00:00";
        }
        else
        {
            var offsetSuffix = string.Empty;
            if (timePart.EndsWith("Z", StringComparison.OrdinalIgnoreCase))
            {
                offsetSuffix = "Z";
                timePart = timePart[..^1];
            }
            else if (timePart.Length >= 6 && (timePart[^6] == '+' || timePart[^6] == '-') && timePart[^3] == ':')
            {
                offsetSuffix = timePart[^6..];
                timePart = timePart[..^6];
            }
            else if (timePart.Length >= 5 && (timePart[^5] == '+' || timePart[^5] == '-') && char.IsDigit(timePart[^4]) && char.IsDigit(timePart[^3]) && char.IsDigit(timePart[^2]) && char.IsDigit(timePart[^1]))
            {
                var rawOffset = timePart[^5..];
                offsetSuffix = $"{rawOffset[..3]}:{rawOffset[3..]}";
                timePart = timePart[..^5];
            }

            if (timePart.Length > 9)
                timePart = timePart[..9];
            else if (timePart.Length == 6 && timePart[3] == ':')
                timePart = $"{timePart}:00";

            timePart = $"{timePart}{offsetSuffix}";
        }

        var tz = string.IsNullOrWhiteSpace(reminder.TimeZone)
            ? (timePart.EndsWith("Z", StringComparison.OrdinalIgnoreCase) ? "UTC" : null)
            : reminder.TimeZone;

        return new TodoDateTime
        {
            DateTime = $"{TodoJson.FormatDateKey(targetDate)}{timePart}",
            TimeZone = tz,
        };
    }

    public static string DeterministicNextTaskId(string parentTaskId, string nextDueKey, int attempt = 0)
    {
        var input = attempt <= 0
            ? $"yunle-todo-recur-v1:{parentTaskId.ToLowerInvariant()}:{nextDueKey}"
            : $"yunle-todo-recur-v1:{parentTaskId.ToLowerInvariant()}:{nextDueKey}:{attempt}";
        return Sha256UuidV5(input);
    }

    public static string DeterministicChildMutationId(
        string uid,
        string parentTaskId,
        string nextDueKey,
        int attempt = 0)
    {
        var input = attempt <= 0
            ? $"yunle-todo-migrate-v1:{uid}:recur-mut:{nextDueKey}:{parentTaskId}"
            : $"yunle-todo-migrate-v1:{uid}:recur-mut:{nextDueKey}:{parentTaskId}:{attempt}";
        return Sha256UuidV5(input);
    }

    public static string DeterministicMigrationId(string namespaceKey, string sourceId) =>
        Sha256UuidV5($"yunle-todo-migrate-v1:{namespaceKey}:{sourceId}");

    private static DateOnly AdvancePatternDate(TodoRecurrencePattern pattern, DateOnly baseDate)
    {
        var interval = Math.Max(1, pattern.Interval);
        var type = pattern.Type.Trim().ToLowerInvariant();

        switch (type)
        {
            case "daily":
                return baseDate.AddDays(interval);

            case "weekly":
            {
                var targetDays = new HashSet<DayOfWeek>();
                if (pattern.DaysOfWeek is not null)
                {
                    foreach (var name in pattern.DaysOfWeek)
                    {
                        if (WeekdayMap.TryGetValue(name.Trim(), out var dow))
                            targetDays.Add(dow);
                    }
                }
                if (targetDays.Count == 0)
                    targetDays.Add(baseDate.DayOfWeek);

                var firstDay = pattern.FirstDayOfWeek is not null && WeekdayMap.TryGetValue(pattern.FirstDayOfWeek.Trim(), out var fd)
                    ? fd
                    : DayOfWeek.Sunday;

                var currentOffset = ((int)baseDate.DayOfWeek - (int)firstDay + 7) % 7;
                var weekStart = baseDate.AddDays(-currentOffset);

                var laterOffsets = targetDays
                    .Select(d => ((int)d - (int)firstDay + 7) % 7)
                    .Where(offset => offset > currentOffset)
                    .OrderBy(offset => offset)
                    .ToList();

                if (laterOffsets.Count > 0)
                    return weekStart.AddDays(laterOffsets[0]);

                var minOffset = targetDays
                    .Select(d => ((int)d - (int)firstDay + 7) % 7)
                    .Min();
                return weekStart.AddDays(interval * 7 + minOffset);
            }

            case "absolutemonthly":
            {
                var targetMonth = new DateOnly(baseDate.Year, baseDate.Month, 1).AddMonths(interval);
                var preferredDay = Math.Max(1, pattern.DayOfMonth ?? baseDate.Day);
                return ClampDayInMonth(targetMonth.Year, targetMonth.Month, preferredDay);
            }

            case "relativemonthly":
            {
                var targetMonth = new DateOnly(baseDate.Year, baseDate.Month, 1).AddMonths(interval);
                if (ResolveRelativeWeekday(targetMonth.Year, targetMonth.Month, pattern.DaysOfWeek, pattern.Index) is { } resolved)
                    return resolved;
                var preferredDay = Math.Max(1, pattern.DayOfMonth ?? baseDate.Day);
                return ClampDayInMonth(targetMonth.Year, targetMonth.Month, preferredDay);
            }

            case "absoluteyearly":
            {
                var targetYear = baseDate.Year + interval;
                var targetMonth = pattern.Month is >= 1 and <= 12 ? pattern.Month.Value : baseDate.Month;
                var preferredDay = Math.Max(1, pattern.DayOfMonth ?? baseDate.Day);
                return ClampDayInMonth(targetYear, targetMonth, preferredDay);
            }

            case "relativeyearly":
            {
                var targetYear = baseDate.Year + interval;
                var targetMonth = pattern.Month is >= 1 and <= 12 ? pattern.Month.Value : baseDate.Month;
                if (ResolveRelativeWeekday(targetYear, targetMonth, pattern.DaysOfWeek, pattern.Index) is { } resolved)
                    return resolved;
                var preferredDay = Math.Max(1, pattern.DayOfMonth ?? baseDate.Day);
                return ClampDayInMonth(targetYear, targetMonth, preferredDay);
            }

            default:
                return baseDate.AddDays(interval);
        }
    }

    private static DateOnly ClampDayInMonth(int year, int month, int preferredDay)
    {
        var daysInMonth = DateTime.DaysInMonth(year, month);
        return new DateOnly(year, month, Math.Clamp(preferredDay, 1, daysInMonth));
    }

    private static DateOnly? ResolveRelativeWeekday(
        int year,
        int month,
        IReadOnlyList<string>? daysOfWeek,
        string? index)
    {
        if (daysOfWeek is null || daysOfWeek.Count == 0)
            return null;

        var targetDays = new HashSet<DayOfWeek>();
        foreach (var raw in daysOfWeek)
        {
            if (WeekdayMap.TryGetValue(raw.Trim(), out var dow))
                targetDays.Add(dow);
        }
        if (targetDays.Count == 0)
            return null;

        var daysInMonth = DateTime.DaysInMonth(year, month);
        var matching = new List<DateOnly>();
        for (var day = 1; day <= daysInMonth; day++)
        {
            var candidate = new DateOnly(year, month, day);
            if (targetDays.Contains(candidate.DayOfWeek))
                matching.Add(candidate);
        }

        if (matching.Count == 0)
            return null;

        return index?.Trim().ToLowerInvariant() switch
        {
            "second" => matching[Math.Min(1, matching.Count - 1)],
            "third" => matching[Math.Min(2, matching.Count - 1)],
            "fourth" => matching[Math.Min(3, matching.Count - 1)],
            "last" => matching[^1],
            _ => matching[0],
        };
    }

    private static TodoRecurrenceRange UpdateRangeForNextOccurrence(TodoRecurrenceRange range, DateOnly baseDate)
    {
        if (string.Equals(range.Type, "numbered", StringComparison.OrdinalIgnoreCase)
            && range.NumberOfOccurrences is { } count)
        {
            var startDate = TodoJson.TryParseDateOnly(range.StartDate);
            if (startDate.HasValue && startDate.Value <= baseDate)
            {
                // Keep original startDate and total occurrence count to match Web/Apple/Android/CLI parity.
                return range;
            }

            return range with
            {
                NumberOfOccurrences = Math.Max(1, count - 1),
            };
        }

        return range;
    }

    private static bool IsWeekdays(IReadOnlyList<string>? days)
    {
        if (days is null || days.Count != 5)
            return false;
        var set = new HashSet<string>(days, StringComparer.OrdinalIgnoreCase);
        return set.Contains("monday")
            && set.Contains("tuesday")
            && set.Contains("wednesday")
            && set.Contains("thursday")
            && set.Contains("friday");
    }

    private static string Sha256UuidV5(string input)
    {
        var digest = SHA256.HashData(Encoding.UTF8.GetBytes(input));
        Span<byte> bytes = stackalloc byte[16];
        digest.AsSpan(0, 16).CopyTo(bytes);
        bytes[6] = (byte)((bytes[6] & 0x0F) | 0x50);
        bytes[8] = (byte)((bytes[8] & 0x3F) | 0x80);
        return new Guid(bytes, bigEndian: true).ToString("D", CultureInfo.InvariantCulture).ToLowerInvariant();
    }
}
