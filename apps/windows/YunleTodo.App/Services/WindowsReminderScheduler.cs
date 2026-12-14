using System.Globalization;
using System.Security;
using Windows.Data.Xml.Dom;
using Windows.UI.Notifications;
using YunleTodo.Core.Repository;

namespace YunleTodo.App.Services;

/// <summary>
/// Schedules local Windows toast notifications (`ScheduledToastNotification`) for personal tasks
/// with `IsReminderOn == true` and supports Complete / Snooze 15m notification actions.
/// </summary>
public sealed class WindowsReminderScheduler
{
    private const string ReminderTagPrefix = "rem_";
    private const string ReminderGroup = "yunle_todo_reminders";
    private const int MaxScheduledToasts = 48;

    public void Reschedule(IReadOnlyList<TodoTaskItem> tasks)
    {
        try
        {
            var notifier = ToastNotificationManager.CreateToastNotifier();
            ClearScheduledReminders(notifier);

            var now = DateTimeOffset.UtcNow;
            var upcoming = new List<(TodoTaskItem Task, DateTimeOffset FireAt)>();

            foreach (var task in tasks)
            {
                if (task.IsCompleted || !task.IsReminderOn || task.ReminderDateTime is null)
                    continue;

                if (!DateTimeOffset.TryParse(
                        task.ReminderDateTime.DateTime,
                        CultureInfo.InvariantCulture,
                        DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal,
                        out var fireAt))
                {
                    continue;
                }

                // Only schedule upcoming reminders (at least 2 seconds in the future for WinRT).
                if (fireAt <= now.AddSeconds(2))
                    continue;

                upcoming.Add((task, fireAt));
            }

            foreach (var (task, fireAt) in upcoming.OrderBy(x => x.FireAt).Take(MaxScheduledToasts))
            {
                var doc = BuildToastXml(task);
                var scheduled = new ScheduledToastNotification(doc, fireAt.ToLocalTime())
                {
                    Tag = BuildTag(task.Id),
                    Group = ReminderGroup,
                };
                notifier.AddToSchedule(scheduled);
            }
        }
        catch
        {
            // Ignore when running in an unpackaged or notification-disabled environment.
        }
    }

    public void ClearAll()
    {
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

    public static (string Action, string TaskId)? ParseActivationArguments(string? rawArguments)
    {
        if (string.IsNullOrWhiteSpace(rawArguments))
            return null;

        string? action = null;
        string? taskId = null;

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
        }

        if (string.IsNullOrWhiteSpace(action) || string.IsNullOrWhiteSpace(taskId))
            return null;

        return (action, taskId);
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

    private static string BuildTag(string taskId)
    {
        var compact = new string(taskId.Where(char.IsLetterOrDigit).ToArray());
        if (compact.Length > 12)
            compact = compact[..12];
        return $"{ReminderTagPrefix}{compact}";
    }

    private static XmlDocument BuildToastXml(TodoTaskItem task)
    {
        var escapedTitle = SecurityElement.Escape(task.Title) ?? "待办提醒";
        var escapedId = Uri.EscapeDataString(task.Id);
        var xml = $"""
            <toast launch="action=open&amp;taskId={escapedId}">
              <visual>
                <binding template="ToastGeneric">
                  <text>云待办提醒</text>
                  <text>{escapedTitle}</text>
                </binding>
              </visual>
              <actions>
                <action content="完成" arguments="action=complete&amp;taskId={escapedId}" activationType="foreground" />
                <action content="推迟 15 分钟" arguments="action=snooze15m&amp;taskId={escapedId}" activationType="foreground" />
              </actions>
            </toast>
            """;

        var doc = new XmlDocument();
        doc.LoadXml(xml);
        return doc;
    }
}
