using Xunit;
using YunTodo.Core.Models;

namespace YunTodo.Core.Tests;

public sealed class TodoRecurrenceEngineTests
{
    [Fact]
    public void DeterministicUuidsAreStableAndFormattedAsUuidV5()
    {
        var nextId1 = TodoRecurrenceEngine.DeterministicNextTaskId("A1B2C3D4-1111-2222-3333-444455556666", "2026-12-15");
        var nextId2 = TodoRecurrenceEngine.DeterministicNextTaskId("a1b2c3d4-1111-2222-3333-444455556666", "2026-12-15");
        Assert.Equal(nextId1, nextId2);
        Assert.True(Guid.TryParseExact(nextId1, "D", out _));
        Assert.Equal('5', nextId1[14]);

        var mut1 = TodoRecurrenceEngine.DeterministicChildMutationId("uid-1", "task-1", "2026-12-15");
        var mut2 = TodoRecurrenceEngine.DeterministicChildMutationId("uid-1", "task-1", "2026-12-15", attempt: 1);
        Assert.NotEqual(mut1, mut2);

        var mig1 = TodoRecurrenceEngine.DeterministicMigrationId("uid-1", "guest-item-1");
        var mig2 = TodoRecurrenceEngine.DeterministicMigrationId("uid-1", "guest-item-1");
        Assert.Equal(mig1, mig2);
    }

    [Fact]
    public void HandlesMonthEndLeapYearAndWeekdaysCorrectly()
    {
        var jan31 = new DateOnly(2026, 1, 31);
        var monthly = TodoRecurrenceEngine.BuildRecurrence(TodoRecurrencePreset.Monthly, jan31)!;
        Assert.Equal(new DateOnly(2026, 2, 28), TodoRecurrenceEngine.ComputeNextOccurrenceDate(monthly, jan31));

        var leapMonthly = TodoRecurrenceEngine.BuildRecurrence(TodoRecurrencePreset.Monthly, new DateOnly(2024, 1, 31))!;
        Assert.Equal(new DateOnly(2024, 2, 29), TodoRecurrenceEngine.ComputeNextOccurrenceDate(leapMonthly, new DateOnly(2024, 1, 31)));

        var leapYearly = TodoRecurrenceEngine.BuildRecurrence(TodoRecurrencePreset.Yearly, new DateOnly(2024, 2, 29))!;
        Assert.Equal(new DateOnly(2025, 2, 28), TodoRecurrenceEngine.ComputeNextOccurrenceDate(leapYearly, new DateOnly(2024, 2, 29)));

        var friday = new DateOnly(2026, 12, 11);
        var weekdays = TodoRecurrenceEngine.BuildRecurrence(TodoRecurrencePreset.Weekdays, friday)!;
        Assert.Equal(new DateOnly(2026, 12, 14), TodoRecurrenceEngine.ComputeNextOccurrenceDate(weekdays, friday));
    }

    [Fact]
    public void RespectsEndDateAndNumberedOccurrenceLimits()
    {
        var baseDate = new DateOnly(2026, 12, 14);
        var numberedLast = new TodoRecurrence
        {
            Pattern = new TodoRecurrencePattern { Type = "daily", Interval = 1 },
            Range = new TodoRecurrenceRange { Type = "numbered", StartDate = "2026-12-14", NumberOfOccurrences = 1 },
        };
        Assert.Null(TodoRecurrenceEngine.ComputeNextOccurrenceDate(numberedLast, baseDate));

        var numberedTwo = new TodoRecurrence
        {
            Pattern = new TodoRecurrencePattern { Type = "daily", Interval = 1 },
            Range = new TodoRecurrenceRange { Type = "numbered", StartDate = "2026-12-14", NumberOfOccurrences = 2 },
        };
        var parent = new TodoTaskValue
        {
            Title = "Daily check",
            Status = TodoStatus.Completed,
            DueDateTime = TodoJson.EncodeDueDate(baseDate),
            Recurrence = numberedTwo,
            ChecklistItems = [new TodoChecklistItem { Id = "s1", DisplayName = "Step", IsChecked = true }],
        };

        var successor = TodoRecurrenceEngine.ComputeSuccessorTask("parent-1", parent, baseDate, "uid-1");
        Assert.NotNull(successor);
        Assert.Equal(new DateOnly(2026, 12, 15), successor!.NextDueDate);
        Assert.Equal("2026-12-14", successor.Value.Recurrence!.Range.StartDate);
        Assert.Equal(2, successor.Value.Recurrence!.Range.NumberOfOccurrences);
        Assert.Equal(TodoStatus.NotStarted, successor.Value.Status);
        Assert.False(successor.Value.ChecklistItems![0].IsChecked);
        Assert.Null(successor.Value.MyDayDate);
        Assert.Null(TodoRecurrenceEngine.ComputeNextOccurrenceDate(successor.Value.Recurrence!, successor.NextDueDate));

        var numberedWithoutStart = new TodoRecurrence
        {
            Pattern = new TodoRecurrencePattern { Type = "daily", Interval = 1 },
            Range = new TodoRecurrenceRange { Type = "numbered", NumberOfOccurrences = 3 },
        };
        var unanchoredSuccessor = TodoRecurrenceEngine.ComputeSuccessorTask(
            "parent-2",
            parent with { Recurrence = numberedWithoutStart },
            baseDate,
            "uid-1");
        Assert.NotNull(unanchoredSuccessor);
        Assert.Equal(2, unanchoredSuccessor!.Value.Recurrence!.Range.NumberOfOccurrences);

        var pastEndDate = new TodoRecurrence
        {
            Pattern = new TodoRecurrencePattern { Type = "daily", Interval = 1 },
            Range = new TodoRecurrenceRange { Type = "endDate", StartDate = "2026-12-10", EndDate = "2026-12-14" },
        };
        Assert.Null(TodoRecurrenceEngine.ComputeNextOccurrenceDate(pastEndDate, baseDate));
    }

    [Fact]
    public void ShiftsReminderPreservingWallClockTimeAndDayOffset()
    {
        var oldDue = new DateOnly(2026, 12, 14);
        var nextDue = new DateOnly(2026, 12, 21);
        var reminder = new TodoDateTime { DateTime = "2026-12-13T19:30:00", TimeZone = "Asia/Shanghai" };

        var shifted = TodoRecurrenceEngine.ShiftReminderDateTime(reminder, oldDue, nextDue);
        Assert.NotNull(shifted);
        Assert.Equal("2026-12-20T19:30:00", shifted!.DateTime);
        Assert.Equal("Asia/Shanghai", shifted.TimeZone);

        var offsetReminder = new TodoDateTime { DateTime = "2027-01-14T12:30:00+0800" };
        var shiftedOffset = TodoRecurrenceEngine.ShiftReminderDateTime(offsetReminder, new DateOnly(2027, 1, 14), new DateOnly(2027, 2, 14));
        Assert.NotNull(shiftedOffset);
        Assert.Equal("2027-02-14T12:30:00+08:00", shiftedOffset!.DateTime);
    }

    [Fact]
    public void ComputesSuccessorShiftingAllRemindersAndPreservingAdditionalIds()
    {
        var parent = new TodoTaskValue
        {
            Title = "吃药",
            Status = TodoStatus.Completed,
            DueDateTime = TodoJson.EncodeDueDate(new DateOnly(2027, 1, 14)),
            IsReminderOn = true,
            ReminderDateTime = new TodoDateTime { DateTime = "2027-01-14T12:30:00", TimeZone = "Asia/Shanghai" },
            AdditionalReminders =
            [
                new TodoReminderEntry { Id = "rem-eve", DateTime = "2027-01-14T18:30:00", TimeZone = "Asia/Shanghai" },
            ],
            Recurrence = TodoRecurrenceEngine.BuildRecurrence(TodoRecurrencePreset.Monthly, new DateOnly(2027, 1, 14)),
        };

        var successor = TodoRecurrenceEngine.ComputeSuccessorTask("parent-id", parent, new DateOnly(2027, 1, 14), "uid-1");
        Assert.NotNull(successor);
        Assert.True(successor!.Value.IsReminderOn);
        Assert.Equal("2027-02-14T12:30:00", successor.Value.ReminderDateTime!.DateTime);
        Assert.NotNull(successor.Value.AdditionalReminders);
        Assert.Single(successor.Value.AdditionalReminders!);
        Assert.Equal("rem-eve", successor.Value.AdditionalReminders![0].Id);
        Assert.Equal("2027-02-14T18:30:00", successor.Value.AdditionalReminders![0].DateTime);
    }
}
