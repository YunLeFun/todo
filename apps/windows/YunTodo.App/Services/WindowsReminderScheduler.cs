using System.Globalization;
using System.Security;
using Windows.Data.Xml.Dom;
using Windows.UI.Notifications;
using YunTodo.Core.Models;
using YunTodo.Core.Repository;

namespace YunTodo.App.Services;

/// <summary>
/// Schedules local Windows toast notifications (`ScheduledToastNotification`) for personal tasks
/// with `IsReminderOn == true` and supports Complete / Snooze 15m notification actions.
/// </summary>
public sealed class WindowsReminderScheduler
{
    private const string ReminderTagPrefix = TodoReminderSelection.ReminderTagPrefix;
    private const string ReminderGroup = "yunle_todo_reminders";
    private readonly object _groupedTagsLock = new();
    private Dictionary<string, IReadOnlyList<string>> _groupedCoveredTaskIdsByTag = new(StringComparer.Ordinal);

    public void Reschedule(IReadOnlyList<TodoTaskItem> tasks, string partitionToken = "")
    {
        var plan = TodoReminderSelection.BuildSchedulePlan(tasks, DateTimeOffset.UtcNow);
        _ = RescheduleUpcoming(plan.Entries, partitionToken, plan.ActiveReminderFireTimesUtc);
    }

    public bool RescheduleUpcoming(
        IReadOnlyList<ScheduledReminderEntry> upcoming,
        string partitionToken,
        IReadOnlyDictionary<string, DateTimeOffset>? activeReminderFireTimesUtc = null,
        Func<bool>? shouldAbort = null)
    {
        try
        {
            if (shouldAbort?.Invoke() == true)
                return false;

            var notifier = ToastNotificationManager.CreateToastNotifier();
            var nowUtc = DateTimeOffset.UtcNow;

            Dictionary<string, IReadOnlyList<string>> previousGrouped;
            lock (_groupedTagsLock)
            {
                previousGrouped = new Dictionary<string, IReadOnlyList<string>>(_groupedCoveredTaskIdsByTag, StringComparer.Ordinal);
            }

            var desiredDocsByTag = new Dictionary<string, XmlDocument>(StringComparer.Ordinal);
            var desiredInfos = new List<DesiredScheduledToastInfo>(upcoming.Count);
            foreach (var entry in upcoming.Take(TodoReminderSelection.MaxScheduledToasts))
            {
                var tag = TodoReminderSelection.BuildNotificationTag(entry);
                var doc = BuildToastXml(entry, partitionToken);
                var xmlText = doc.GetXml();
                desiredDocsByTag.TryAdd(tag, doc);
                desiredInfos.Add(new DesiredScheduledToastInfo(entry, tag, xmlText));
            }

            var existingNotifications = new List<(ScheduledToastNotification Notification, ExistingScheduledToastInfo Info)>();
            foreach (var existing in notifier.GetScheduledToastNotifications())
            {
                if (shouldAbort?.Invoke() == true)
                    return false;

                if (!string.Equals(existing.Group, ReminderGroup, StringComparison.Ordinal)
                    && !existing.Tag.StartsWith(ReminderTagPrefix, StringComparison.Ordinal))
                {
                    continue;
                }

                var existingXml = existing.Content.GetXml();
                var launch = existing.Content.DocumentElement?.GetAttribute("launch");
                var parsed = ParseActivationArgumentsWithReminder(launch);
                var isGrouped = string.Equals(parsed?.Action, "open_myday", StringComparison.Ordinal)
                    || string.Equals(parsed?.TaskId, TodoReminderSelection.OverflowGroupTaskId, StringComparison.Ordinal)
                    || existing.Tag.StartsWith(TodoReminderSelection.GroupedReminderTagPrefix, StringComparison.Ordinal)
                    || string.Equals(existing.Tag, "rem_overflowgrou", StringComparison.Ordinal);
                previousGrouped.TryGetValue(existing.Tag, out var coveredIds);

                existingNotifications.Add((
                    existing,
                    new ExistingScheduledToastInfo(
                        existing.Tag,
                        parsed?.TaskId,
                        isGrouped,
                        existing.DeliveryTime.ToUniversalTime(),
                        parsed?.PartitionToken,
                        existingXml,
                        coveredIds,
                        parsed?.ReminderId)));
            }

            var reconciled = TodoReminderSelection.ComputeToastReconciliation(
                existingNotifications.Select(x => x.Info).ToList(),
                desiredInfos,
                partitionToken,
                nowUtc,
                activeReminderFireTimesUtc);

            var tagsToRemove = new HashSet<string>(reconciled.TagsToRemove, StringComparer.Ordinal);
            foreach (var (notification, info) in existingNotifications)
            {
                if (shouldAbort?.Invoke() == true)
                    return false;

                if (tagsToRemove.Contains(info.Tag))
                    notifier.RemoveFromSchedule(notification);
            }

            if (shouldAbort?.Invoke() == true)
                return false;

            foreach (var desired in reconciled.EntriesToAdd)
            {
                if (shouldAbort?.Invoke() == true)
                    return false;
                if (!desiredDocsByTag.TryGetValue(desired.Tag, out var doc))
                    continue;
                if (desired.Entry.FireAtUtc <= DateTimeOffset.UtcNow.AddMilliseconds(250))
                    continue;

                var scheduled = new ScheduledToastNotification(doc, desired.Entry.FireAtUtc.ToLocalTime())
                {
                    Tag = desired.Tag,
                    Group = ReminderGroup,
                };
                try
                {
                    notifier.AddToSchedule(scheduled);
                }
                catch (ArgumentException)
                {
                    // DeliveryTime slipped past current clock before WinRT accepted it; do not abort later reminders.
                }
            }

            lock (_groupedTagsLock)
            {
                _groupedCoveredTaskIdsByTag = new Dictionary<string, IReadOnlyList<string>>(
                    reconciled.NextGroupedCoveredTaskIdsByTag,
                    StringComparer.Ordinal);
            }

            return true;
        }
        catch
        {
            // Ignore when running in an unpackaged or notification-disabled environment.
            return false;
        }
    }

    public void ClearAll()
    {
        lock (_groupedTagsLock)
        {
            _groupedCoveredTaskIdsByTag.Clear();
        }

        try
        {
            var notifier = ToastNotificationManager.CreateToastNotifier();
            ClearScheduledReminders(notifier);
            ToastNotificationManager.History.RemoveGroup(ReminderGroup);
        }
        catch
        {
            // Safe no-op if unpackaged or disabled.
        }
    }

    public static (string Action, string TaskId, string? PartitionToken)? ParseActivationArguments(string? rawArguments)
    {
        var full = ParseActivationArgumentsWithReminder(rawArguments);
        return full.HasValue
            ? (full.Value.Action, full.Value.TaskId, full.Value.PartitionToken)
            : null;
    }

    public static (string Action, string TaskId, string? PartitionToken, string? ReminderId)? ParseActivationArgumentsWithReminder(string? rawArguments)
    {
        if (string.IsNullOrWhiteSpace(rawArguments))
            return null;

        string? action = null;
        string? taskId = null;
        string? partitionToken = null;
        string? reminderId = null;

        foreach (var part in rawArguments.Split('&', StringSplitOptions.RemoveEmptyEntries))
        {
            var eq = part.IndexOf('=');
            if (eq <= 0)
                continue;
            var k = Uri.UnescapeDataString(part[..eq]);
            var v = Uri.UnescapeDataString(part[(eq + 1)..]);
            if (string.Equals(k, "action", StringComparison.OrdinalIgnoreCase))
                action = v;
            else if (string.Equals(k, "taskId", StringComparison.OrdinalIgnoreCase))
                taskId = v;
            else if (string.Equals(k, "p", StringComparison.OrdinalIgnoreCase))
                partitionToken = v;
            else if (string.Equals(k, "rid", StringComparison.OrdinalIgnoreCase))
                reminderId = v;
        }

        if (string.IsNullOrWhiteSpace(action) || string.IsNullOrWhiteSpace(taskId))
            return null;

        return (action, taskId, partitionToken, reminderId);
    }

    private static void ClearScheduledReminders(ToastNotifier notifier)
    {
        foreach (var existing in notifier.GetScheduledToastNotifications())
        {
            if (string.Equals(existing.Group, ReminderGroup, StringComparison.Ordinal)
                || existing.Tag.StartsWith(ReminderTagPrefix, StringComparison.Ordinal))
            {
                notifier.RemoveFromSchedule(existing);
            }
        }
    }

    private static XmlDocument BuildToastXml(ScheduledReminderEntry entry, string partitionToken)
    {
        var escapedTitle = SecurityElement.Escape(entry.Title) ?? "待办提醒";
        var escapedId = Uri.EscapeDataString(entry.TaskId);
        var partitionSuffix = string.IsNullOrWhiteSpace(partitionToken)
            ? ""
            : $"&amp;p={Uri.EscapeDataString(partitionToken)}";
        var reminderSuffix = string.IsNullOrWhiteSpace(entry.ReminderId)
            || string.Equals(entry.ReminderId, TodoReminderEntry.PrimaryId, StringComparison.OrdinalIgnoreCase)
            ? ""
            : $"&amp;rid={Uri.EscapeDataString(entry.ReminderId)}";
        var xml = entry.IsGroupedSummary
            ? $"""
                <toast launch="action=open_myday&amp;taskId={escapedId}{partitionSuffix}">
                  <visual>
                    <binding template="ToastGeneric">
                      <text>云待办提醒</text>
                      <text>{escapedTitle}</text>
                    </binding>
                  </visual>
                </toast>
                """
            : $"""
                <toast launch="action=open&amp;taskId={escapedId}{partitionSuffix}{reminderSuffix}">
                  <visual>
                    <binding template="ToastGeneric">
                      <text>云待办提醒</text>
                      <text>{escapedTitle}</text>
                    </binding>
                  </visual>
                  <actions>
                    <action content="完成" arguments="action=complete&amp;taskId={escapedId}{partitionSuffix}{reminderSuffix}" activationType="foreground" />
                    <action content="推迟 15 分钟" arguments="action=snooze15m&amp;taskId={escapedId}{partitionSuffix}{reminderSuffix}" activationType="foreground" />
                  </actions>
                </toast>
                """;

        var doc = new XmlDocument();
        doc.LoadXml(xml);
        return doc;
    }
}
