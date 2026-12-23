using Xunit;
using YunTodo.Core.Models;

namespace YunTodo.Core.Tests;

public sealed class CompletedCleanupTests
{
    [Fact]
    public void MatchesPreset_UsesCompletedDateTimeUtcWithUpdatedAtFallback()
    {
        var now = DateTimeOffset.Parse("2026-12-22T10:00:00Z");

        var oldNoTz = new TodoTaskValue
        {
            Title = "旧已完成-无时区",
            Status = TodoStatus.Completed,
            CompletedDateTime = new TodoDateTime { DateTime = "2026-07-01T08:00:00", TimeZone = "UTC" },
        };
        var oldFallback = new TodoTaskValue
        {
            Title = "旧已完成-非法回退",
            Status = TodoStatus.Completed,
            CompletedDateTime = new TodoDateTime { DateTime = "not-a-date", TimeZone = "UTC" },
        };
        var recent = new TodoTaskValue
        {
            Title = "近期已完成",
            Status = TodoStatus.Completed,
            CompletedDateTime = new TodoDateTime { DateTime = "2026-12-10T00:00:00Z", TimeZone = "UTC" },
        };
        var active = new TodoTaskValue
        {
            Title = "未完成",
            Status = TodoStatus.NotStarted,
        };

        Assert.True(CompletedCleanupTimestampHelper.MatchesPreset(oldNoTz, "2026-12-20T00:00:00Z", CompletedCleanupPreset.Days90, now));
        Assert.False(CompletedCleanupTimestampHelper.MatchesPreset(oldFallback, "2026-08-01T00:00:00Z", CompletedCleanupPreset.Days90, now));
        Assert.False(CompletedCleanupTimestampHelper.MatchesPreset(recent, "2026-12-10T00:00:00Z", CompletedCleanupPreset.Days90, now));
        Assert.False(CompletedCleanupTimestampHelper.MatchesPreset(active, "2026-07-01T00:00:00Z", CompletedCleanupPreset.Days90, now));

        Assert.True(CompletedCleanupTimestampHelper.MatchesPreset(oldFallback, "2026-08-01T00:00:00Z", CompletedCleanupPreset.All, now));
        Assert.True(CompletedCleanupTimestampHelper.MatchesPreset(recent, "2026-12-10T00:00:00Z", CompletedCleanupPreset.All, now));
        Assert.False(CompletedCleanupTimestampHelper.MatchesPreset(active, "2026-07-01T00:00:00Z", CompletedCleanupPreset.All, now));
    }
}
