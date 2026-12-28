using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using YunTodo.Core.Repository;

namespace YunTodo.Core.Models;

public sealed record ScheduledReminderEntry(
    string TaskId,
    string Title,
    DateTimeOffset FireAtUtc,
    bool IsGroupedSummary = false,
    IReadOnlyList<string>? CoveredTaskIds = null,
    string ReminderId = TodoReminderEntry.PrimaryId
);

public sealed record ReminderSchedulePlan(
    IReadOnlyList<ScheduledReminderEntry> Entries,
    DateTimeOffset? NextOverflowRefillUtc,
    IReadOnlySet<string> ActiveReminderTaskIds,
    IReadOnlyDictionary<string, DateTimeOffset>? ActiveReminderFireTimesUtc = null
);

public sealed record ExistingScheduledToastInfo(
    string Tag,
    string? TaskId,
    bool IsGroupedSummary,
    DateTimeOffset DeliveryTimeUtc,
    string? PartitionToken,
    string XmlText,
    IReadOnlyList<string>? CoveredTaskIds = null,
    string? ReminderId = null
);

public sealed record DesiredScheduledToastInfo(
    ScheduledReminderEntry Entry,
    string Tag,
    string XmlText
);

public sealed record ToastReconciliationPlan(
    IReadOnlySet<string> PreservedTags,
    IReadOnlyList<string> TagsToRemove,
    IReadOnlyList<DesiredScheduledToastInfo> EntriesToAdd,
    IReadOnlyDictionary<string, IReadOnlyList<string>> NextGroupedCoveredTaskIdsByTag
);

/// <summary>
/// Pure helper selecting the active upcoming reminder window (top N), coalescing
/// overflow into the Nth slot, reconciling scheduled toasts, and building a deterministic signature.
/// </summary>
public static class TodoReminderSelection
{
    public const int MaxScheduledToasts = 48;
    public const string ReminderTagPrefix = "rem_";
    public const string GroupedReminderTagPrefix = "rem_g";
    public const string OverflowGroupTaskId = "__overflow_group__";
    public static readonly TimeSpan OverflowSafetyWindow = TimeSpan.FromSeconds(10);

    private static readonly Regex ExplicitOffsetSuffixRegex = new(
        @"(Z|[+-]\d{2}:?\d{2})$",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

    public static bool TryParseReminderUtc(TodoDateTime? reminder, out DateTimeOffset fireAtUtc)
    {
        fireAtUtc = default;
        if (reminder is null || string.IsNullOrWhiteSpace(reminder.DateTime))
            return false;

        var raw = reminder.DateTime.Trim();
        var offsetMatch = ExplicitOffsetSuffixRegex.Match(raw);
        if (offsetMatch.Success)
        {
            var suffix = offsetMatch.Groups[1].Value;
            var normalized = raw;
            if (!string.Equals(suffix, "Z", StringComparison.OrdinalIgnoreCase) && !suffix.Contains(':'))
            {
                normalized = $"{raw[..^suffix.Length]}{suffix[..3]}:{suffix[3..]}";
            }

            if (DateTimeOffset.TryParse(
                    normalized,
                    CultureInfo.InvariantCulture,
                    DateTimeStyles.AdjustToUniversal,
                    out var parsedDto))
            {
                fireAtUtc = parsedDto.ToUniversalTime();
                return true;
            }

            return false;
        }

        if (!DateTime.TryParse(raw, CultureInfo.InvariantCulture, DateTimeStyles.None, out var localWall))
            return false;

        localWall = DateTime.SpecifyKind(localWall, DateTimeKind.Unspecified);
        var tz = ResolveTimeZone(reminder.TimeZone);
        if (tz.IsInvalidTime(localWall))
        {
            var delta = TimeSpan.FromHours(1);
            foreach (var rule in tz.GetAdjustmentRules())
            {
                if (localWall.Date >= rule.DateStart.Date && localWall.Date <= rule.DateEnd.Date && rule.DaylightDelta > TimeSpan.Zero)
                {
                    delta = rule.DaylightDelta;
                    break;
                }
            }
            localWall = localWall.Add(delta);
        }

        fireAtUtc = new DateTimeOffset(localWall, tz.GetUtcOffset(localWall)).ToUniversalTime();
        return true;
    }

    private static TimeZoneInfo ResolveTimeZone(string? identifier)
    {
        if (string.IsNullOrWhiteSpace(identifier))
            return TimeZoneInfo.Local;

        var trimmed = identifier.Trim();
        if (string.Equals(trimmed, "UTC", StringComparison.OrdinalIgnoreCase)
            || string.Equals(trimmed, "Etc/UTC", StringComparison.OrdinalIgnoreCase)
            || string.Equals(trimmed, "Coordinated Universal Time", StringComparison.OrdinalIgnoreCase))
        {
            return TimeZoneInfo.Utc;
        }

        if (TimeZoneInfo.TryFindSystemTimeZoneById(trimmed, out var tz))
            return tz;

        return TimeZoneInfo.Local;
    }

    public static string BuildReminderSlotKey(string taskId, string? reminderId)
    {
        var normalizedRemId = string.IsNullOrWhiteSpace(reminderId)
            ? TodoReminderEntry.PrimaryId
            : reminderId.Trim();
        return string.Equals(normalizedRemId, TodoReminderEntry.PrimaryId, StringComparison.OrdinalIgnoreCase)
            ? taskId
            : $"{taskId}|{normalizedRemId}";
    }

    public static string BuildTaskTag(string taskId, string reminderId = TodoReminderEntry.PrimaryId)
    {
        var normalizedRemId = string.IsNullOrWhiteSpace(reminderId)
            ? TodoReminderEntry.PrimaryId
            : reminderId.Trim();
        if (string.Equals(normalizedRemId, TodoReminderEntry.PrimaryId, StringComparison.OrdinalIgnoreCase))
        {
            var compact = new string(taskId.Where(char.IsLetterOrDigit).ToArray());
            if (compact.Length > 12)
                compact = compact[..12];
            return $"{ReminderTagPrefix}{compact}";
        }

        // Keep total <= 16 chars (WinRT ScheduledToastNotification.Tag limit) and collision-resistant across reminders.
        var hash = SHA256.HashData(Encoding.UTF8.GetBytes($"{taskId.ToLowerInvariant()}|{normalizedRemId}"));
        var hex = Convert.ToHexString(hash).ToLowerInvariant()[..12];
        return $"{ReminderTagPrefix}{hex}";
    }

    public static string BuildNotificationTag(ScheduledReminderEntry entry)
    {
        if (!entry.IsGroupedSummary)
            return BuildTaskTag(entry.TaskId, entry.ReminderId);

        // Keep total <= 16 chars (WinRT ScheduledToastNotification.Tag limit).
        var ms = (ulong)Math.Max(0L, entry.FireAtUtc.ToUnixTimeMilliseconds()) & 0xFFFFFFFFFFUL;
        return $"{GroupedReminderTagPrefix}{ms:x10}";
    }

    public static IReadOnlyList<ScheduledReminderEntry> SelectUpcoming(
        IReadOnlyList<TodoTaskItem> tasks,
        DateTimeOffset nowUtc,
        int maxCount = MaxScheduledToasts)
    {
        if (tasks.Count == 0 || maxCount <= 0)
            return [];

        var threshold = nowUtc.AddSeconds(2);
        var upcoming = new List<ScheduledReminderEntry>();

        foreach (var task in tasks)
        {
            if (task.IsCompleted)
                continue;

            foreach (var rem in task.EffectiveReminders)
            {
                if (!TryParseReminderUtc(rem.AsDateTime(), out var fireAt))
                    continue;

                if (fireAt <= threshold)
                    continue;

                upcoming.Add(new ScheduledReminderEntry(task.Id, task.Title, fireAt, ReminderId: rem.Id));
            }
        }

        if (upcoming.Count == 0)
            return [];

        return upcoming
            .OrderBy(x => x.FireAtUtc)
            .ThenBy(x => x.TaskId, StringComparer.Ordinal)
            .ThenBy(x => x.ReminderId, StringComparer.Ordinal)
            .Take(maxCount)
            .ToArray();
    }

    public static ReminderSchedulePlan BuildSchedulePlan(
        IReadOnlyList<TodoTaskItem> tasks,
        DateTimeOffset nowUtc,
        int maxScheduledToasts = MaxScheduledToasts)
    {
        if (tasks.Count == 0 || maxScheduledToasts <= 0)
        {
            return new ReminderSchedulePlan(
                [],
                null,
                new HashSet<string>(StringComparer.OrdinalIgnoreCase),
                new Dictionary<string, DateTimeOffset>(StringComparer.Ordinal));
        }

        var threshold = nowUtc.AddSeconds(2);
        var imminentStart = nowUtc.AddSeconds(-5);
        var imminentEnd = nowUtc.AddSeconds(3);
        var imminentCount = 0;
        var activeIds = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var activeFireTimes = new Dictionary<string, DateTimeOffset>(StringComparer.Ordinal);
        var future = new List<ScheduledReminderEntry>();

        foreach (var task in tasks)
        {
            if (task.IsCompleted)
                continue;

            foreach (var rem in task.EffectiveReminders)
            {
                if (!TryParseReminderUtc(rem.AsDateTime(), out var fireAt))
                    continue;

                var slotKey = BuildReminderSlotKey(task.Id, rem.Id);
                var utc = fireAt;
                activeIds.Add(slotKey);
                activeFireTimes[slotKey] = utc;
                if (utc > imminentStart && utc <= imminentEnd)
                    imminentCount++;

                if (utc <= threshold)
                    continue;

                future.Add(new ScheduledReminderEntry(
                    task.Id,
                    task.Title,
                    utc,
                    IsGroupedSummary: false,
                    CoveredTaskIds: [slotKey],
                    ReminderId: rem.Id));
            }
        }

        if (imminentCount >= 2)
            activeIds.Add(OverflowGroupTaskId);

        if (future.Count == 0)
            return new ReminderSchedulePlan([], null, activeIds, activeFireTimes);

        var sorted = future
            .OrderBy(x => x.FireAtUtc)
            .ThenBy(x => x.TaskId, StringComparer.Ordinal)
            .ThenBy(x => x.ReminderId, StringComparer.Ordinal)
            .ToList();

        if (sorted.Count <= maxScheduledToasts)
            return new ReminderSchedulePlan(sorted, null, activeIds, activeFireTimes);

        var lastSlotIndex = maxScheduledToasts - 1;
        var earliestSlotTime = sorted[0].FireAtUtc;
        var pivotTime = sorted[lastSlotIndex].FireAtUtc;
        var minRefillableTime = earliestSlotTime + OverflowSafetyWindow;
        var pivotGroupCutoff = pivotTime + OverflowSafetyWindow;
        var groupCutoff = pivotGroupCutoff > minRefillableTime ? pivotGroupCutoff : minRefillableTime;
        var nextTime = sorted[maxScheduledToasts].FireAtUtc;

        // If slot N+1 falls within the safety window of slot N or before slot 0's refill can fire cleanly,
        // coalesce all entries through groupCutoff into a single grouped summary in slot N.
        if (nextTime <= groupCutoff)
        {
            var coveredTaskIds = new List<string>();
            var firstStrictlyAfterGroupIndex = -1;
            for (var i = lastSlotIndex; i < sorted.Count; i++)
            {
                if (sorted[i].FireAtUtc <= groupCutoff)
                {
                    coveredTaskIds.Add(BuildReminderSlotKey(sorted[i].TaskId, sorted[i].ReminderId));
                }
                else
                {
                    firstStrictlyAfterGroupIndex = i;
                    break;
                }
            }

            var entries = new List<ScheduledReminderEntry>(maxScheduledToasts);
            for (var i = 0; i < lastSlotIndex; i++)
                entries.Add(sorted[i]);

            entries.Add(new ScheduledReminderEntry(
                TaskId: OverflowGroupTaskId,
                Title: $"还有 {coveredTaskIds.Count} 项待办到期提醒",
                FireAtUtc: pivotTime,
                IsGroupedSummary: true,
                CoveredTaskIds: coveredTaskIds));

            activeIds.Add(OverflowGroupTaskId);
            DateTimeOffset? refillUtc = firstStrictlyAfterGroupIndex >= 0
                ? (entries[0].FireAtUtc < pivotTime ? entries[0].FireAtUtc : pivotTime)
                : null;
            return new ReminderSchedulePlan(entries, refillUtc, activeIds, activeFireTimes);
        }

        var topEntries = sorted.Take(maxScheduledToasts).ToArray();
        return new ReminderSchedulePlan(topEntries, topEntries[0].FireAtUtc, activeIds, activeFireTimes);
    }

    public static ToastReconciliationPlan ComputeToastReconciliation(
        IReadOnlyList<ExistingScheduledToastInfo> existingToasts,
        IReadOnlyList<DesiredScheduledToastInfo> desiredToasts,
        string partitionToken,
        DateTimeOffset nowUtc,
        IReadOnlyDictionary<string, DateTimeOffset>? activeReminderFireTimesUtc = null)
    {
        var desiredByTag = new Dictionary<string, DesiredScheduledToastInfo>(StringComparer.Ordinal);
        var desiredIndividualByTaskId = new Dictionary<string, DesiredScheduledToastInfo>(StringComparer.Ordinal);
        foreach (var desired in desiredToasts)
        {
            desiredByTag.TryAdd(desired.Tag, desired);
            if (!desired.Entry.IsGroupedSummary)
                desiredIndividualByTaskId.TryAdd(BuildReminderSlotKey(desired.Entry.TaskId, desired.Entry.ReminderId), desired);
        }

        var imminentStart = nowUtc.AddSeconds(-5);
        var imminentEnd = nowUtc.AddSeconds(3);
        var preservedTags = new HashSet<string>(StringComparer.Ordinal);
        var tagsToRemove = new List<string>();
        var coveredIndividualTasks = new HashSet<string>(StringComparer.Ordinal);
        var candidateImminentGroups = new List<ExistingScheduledToastInfo>();
        var nextGroupedCoveredTaskIds = new Dictionary<string, IReadOnlyList<string>>(StringComparer.Ordinal);

        foreach (var existing in existingToasts)
        {
            if (desiredByTag.TryGetValue(existing.Tag, out var desired)
                && Math.Abs((existing.DeliveryTimeUtc - desired.Entry.FireAtUtc).TotalSeconds) <= 1.0
                && string.Equals(existing.XmlText, desired.XmlText, StringComparison.Ordinal))
            {
                preservedTags.Add(existing.Tag);
                if (!desired.Entry.IsGroupedSummary)
                {
                    coveredIndividualTasks.Add(BuildReminderSlotKey(desired.Entry.TaskId, desired.Entry.ReminderId));
                }
                else if (desired.Entry.CoveredTaskIds is { Count: > 0 })
                {
                    nextGroupedCoveredTaskIds[existing.Tag] = desired.Entry.CoveredTaskIds;
                }
                continue;
            }

            var isImminent = existing.DeliveryTimeUtc > imminentStart && existing.DeliveryTimeUtc <= imminentEnd;
            var belongsToPartition = string.IsNullOrWhiteSpace(partitionToken)
                || string.Equals(existing.PartitionToken, partitionToken, StringComparison.Ordinal);

            if (!isImminent || !belongsToPartition)
            {
                tagsToRemove.Add(existing.Tag);
                continue;
            }

            if (!existing.IsGroupedSummary)
            {
                var taskId = existing.TaskId;
                var slotKey = string.IsNullOrEmpty(taskId)
                    ? null
                    : BuildReminderSlotKey(taskId, existing.ReminderId);
                if (!string.IsNullOrEmpty(slotKey)
                    && desiredIndividualByTaskId.TryGetValue(slotKey, out var desiredSingle)
                    && Math.Abs((desiredSingle.Entry.FireAtUtc - existing.DeliveryTimeUtc).TotalSeconds) > 2.0)
                {
                    tagsToRemove.Add(existing.Tag);
                    continue;
                }

                if (desiredByTag.TryGetValue(existing.Tag, out var desiredSameTag)
                    && Math.Abs((desiredSameTag.Entry.FireAtUtc - existing.DeliveryTimeUtc).TotalSeconds) > 2.0)
                {
                    tagsToRemove.Add(existing.Tag);
                    continue;
                }

                if (activeReminderFireTimesUtc is null)
                {
                    preservedTags.Add(existing.Tag);
                    if (!string.IsNullOrEmpty(slotKey))
                        coveredIndividualTasks.Add(slotKey);
                    continue;
                }

                if (!string.IsNullOrEmpty(slotKey)
                    && activeReminderFireTimesUtc.TryGetValue(slotKey, out var activeFireAtUtc)
                    && Math.Abs((activeFireAtUtc - existing.DeliveryTimeUtc).TotalSeconds) <= 2.0)
                {
                    preservedTags.Add(existing.Tag);
                    coveredIndividualTasks.Add(slotKey);
                    continue;
                }

                tagsToRemove.Add(existing.Tag);
                continue;
            }

            candidateImminentGroups.Add(existing);
        }

        foreach (var existingGroup in candidateImminentGroups)
        {
            if (activeReminderFireTimesUtc is null)
            {
                if (desiredByTag.TryGetValue(existingGroup.Tag, out var colliding)
                    && Math.Abs((colliding.Entry.FireAtUtc - existingGroup.DeliveryTimeUtc).TotalSeconds) > 2.0)
                {
                    tagsToRemove.Add(existingGroup.Tag);
                }
                else
                {
                    preservedTags.Add(existingGroup.Tag);
                    if (existingGroup.CoveredTaskIds is { Count: > 0 })
                        nextGroupedCoveredTaskIds[existingGroup.Tag] = existingGroup.CoveredTaskIds;
                }
                continue;
            }

            var hasUncoveredDueCoveredTask = false;
            if (existingGroup.CoveredTaskIds is { Count: > 0 })
            {
                foreach (var coveredId in existingGroup.CoveredTaskIds)
                {
                    if (activeReminderFireTimesUtc.TryGetValue(coveredId, out var fireAtUtc)
                        && Math.Abs((fireAtUtc - existingGroup.DeliveryTimeUtc).TotalSeconds) <= 2.0
                        && !coveredIndividualTasks.Contains(coveredId)
                        && !desiredIndividualByTaskId.ContainsKey(coveredId))
                    {
                        hasUncoveredDueCoveredTask = true;
                        break;
                    }
                }
            }
            else
            {
                // Post-restart fallback when in-memory covered-ID tracking was cleared.
                foreach (var (taskId, fireAtUtc) in activeReminderFireTimesUtc)
                {
                    if (Math.Abs((fireAtUtc - existingGroup.DeliveryTimeUtc).TotalSeconds) <= 2.0
                        && !coveredIndividualTasks.Contains(taskId)
                        && !desiredIndividualByTaskId.ContainsKey(taskId))
                    {
                        hasUncoveredDueCoveredTask = true;
                        break;
                    }
                }
            }

            if (hasUncoveredDueCoveredTask)
            {
                preservedTags.Add(existingGroup.Tag);
                if (existingGroup.CoveredTaskIds is { Count: > 0 })
                    nextGroupedCoveredTaskIds[existingGroup.Tag] = existingGroup.CoveredTaskIds;
            }
            else
            {
                tagsToRemove.Add(existingGroup.Tag);
            }
        }

        var entriesToAdd = new List<DesiredScheduledToastInfo>();
        foreach (var desired in desiredToasts)
        {
            if (preservedTags.Contains(desired.Tag))
                continue;

            entriesToAdd.Add(desired);
            if (desired.Entry.IsGroupedSummary && desired.Entry.CoveredTaskIds is { Count: > 0 })
                nextGroupedCoveredTaskIds[desired.Tag] = desired.Entry.CoveredTaskIds;
        }

        return new ToastReconciliationPlan(
            preservedTags,
            tagsToRemove,
            entriesToAdd,
            nextGroupedCoveredTaskIds);
    }

    public static string BuildSignature(IReadOnlyList<ScheduledReminderEntry> upcoming)
    {
        if (upcoming.Count == 0)
            return "";

        return string.Join(
            '\n',
            upcoming.Select(entry =>
            {
                var covered = entry.CoveredTaskIds is { Count: > 0 }
                    ? string.Join(',', entry.CoveredTaskIds)
                    : BuildReminderSlotKey(entry.TaskId, entry.ReminderId);
                return $"{BuildReminderSlotKey(entry.TaskId, entry.ReminderId)}|{entry.Title}|{entry.FireAtUtc.ToUnixTimeMilliseconds()}|{(entry.IsGroupedSummary ? 1 : 0)}|{covered}";
            }));
    }
}
