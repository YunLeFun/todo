using Xunit;
using YunTodo.Core.Models;
using YunTodo.Core.ViewModels;

namespace YunTodo.Core.Tests;

public sealed class StartupViewPreferencesTests
{
    [Fact]
    public void ParseOption_DefaultsToMyDayAndMapsWireKeys()
    {
        Assert.Equal(StartupViewOption.MyDay, StartupViewResolver.ParseOption(null));
        Assert.Equal(StartupViewOption.MyDay, StartupViewResolver.ParseOption("overview"));
        Assert.Equal(StartupViewOption.MyDay, StartupViewResolver.ParseOption("unknown"));
        Assert.Equal(StartupViewOption.Last, StartupViewResolver.ParseOption("last"));
        Assert.Equal(StartupViewOption.All, StartupViewResolver.ParseOption("all"));
        Assert.Equal(StartupViewOption.Inbox, StartupViewResolver.ParseOption("inbox"));
        Assert.Equal(StartupViewOption.Important, StartupViewResolver.ParseOption("important"));
        Assert.Equal(StartupViewOption.Planned, StartupViewResolver.ParseOption("planned"));
    }

    [Fact]
    public void Resolve_HandlesFixedOptionsAndLastViewFallbacks()
    {
        var lists = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { "work-id" };
        var tags = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { "Focus" };

        Assert.Equal(
            new ResolvedStartupTarget(TodoSmartFilter.Inbox),
            StartupViewResolver.Resolve(StartupViewOption.Inbox, "list:work-id", lists, tags, isAuthenticated: true));

        Assert.Equal(
            new ResolvedStartupTarget(TodoSmartFilter.CustomList, CustomListId: "work-id"),
            StartupViewResolver.Resolve(StartupViewOption.Last, "list:WORK-ID", lists, tags, isAuthenticated: false));

        Assert.Equal(
            new ResolvedStartupTarget(TodoSmartFilter.MyDay),
            StartupViewResolver.Resolve(StartupViewOption.Last, "list:deleted", lists, tags, isAuthenticated: true));

        Assert.Equal(
            new ResolvedStartupTarget(TodoSmartFilter.Tag, TagFilter: "Focus"),
            StartupViewResolver.Resolve(StartupViewOption.Last, "tag:focus", lists, tags, isAuthenticated: false));

        Assert.Equal(
            new ResolvedStartupTarget(TodoSmartFilter.MyDay),
            StartupViewResolver.Resolve(StartupViewOption.Last, "tag:missing", lists, tags, isAuthenticated: true));

        Assert.Equal(
            new ResolvedStartupTarget(TodoSmartFilter.MyDay, PendingSharedListId: "shared-1"),
            StartupViewResolver.Resolve(StartupViewOption.Last, "shared:shared-1", lists, tags, isAuthenticated: true));

        Assert.Equal(
            new ResolvedStartupTarget(TodoSmartFilter.MyDay),
            StartupViewResolver.Resolve(StartupViewOption.Last, "shared:shared-1", lists, tags, isAuthenticated: false));

        Assert.Equal(
            new ResolvedStartupTarget(TodoSmartFilter.Planned),
            StartupViewResolver.Resolve(StartupViewOption.Last, "planned", lists, tags, isAuthenticated: false));
    }

    [Fact]
    public void Store_RoundTripsOptionAndIsolatesLastViewPerPartition()
    {
        var dir = Path.Combine(Path.GetTempPath(), $"yuntodo-startup-{Guid.NewGuid():N}");
        Directory.CreateDirectory(dir);
        try
        {
            var store = new StartupViewPreferencesStore(Path.Combine(dir, "startup-view.json"));
            Assert.Equal(StartupViewOption.MyDay, store.GetOption());
            Assert.Null(store.GetLastView("official:guest"));

            store.SetOption(StartupViewOption.Last);
            store.SetLastView("official:guest", StartupViewResolver.EncodePersonalView(TodoSmartFilter.Inbox, null, null));
            store.SetLastView("official:uid-a", StartupViewResolver.EncodeSharedView("shared-9"));

            var reloaded = new StartupViewPreferencesStore(Path.Combine(dir, "startup-view.json"));
            Assert.Equal(StartupViewOption.Last, reloaded.GetOption());
            Assert.Equal(MyDayDisplayMode.IncludeOverdue, reloaded.GetMyDayDisplayMode());
            Assert.Equal("inbox", reloaded.GetLastView("official:guest"));
            Assert.Equal("shared:shared-9", reloaded.GetLastView("official:uid-a"));
            Assert.Null(reloaded.GetLastView("official:uid-b"));

            reloaded.SetMyDayDisplayMode(MyDayDisplayMode.TodayOnly);
            Assert.Equal(MyDayDisplayMode.TodayOnly, new StartupViewPreferencesStore(Path.Combine(dir, "startup-view.json")).GetMyDayDisplayMode());
            Assert.Equal(MyDayDisplayMode.IncludeOverdue, MyDayDisplayModeResolver.Parse("unknown"));
            Assert.Equal(MyDayDisplayMode.ManualOnly, MyDayDisplayModeResolver.Parse("manualOnly"));
        }
        finally
        {
            if (Directory.Exists(dir))
                Directory.Delete(dir, recursive: true);
        }
    }
}
