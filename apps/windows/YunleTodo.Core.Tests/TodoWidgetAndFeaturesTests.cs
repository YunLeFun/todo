using System.Text.Json;
using Xunit;
using Yunle.Auth;
using YunleTodo.Core.Config;
using YunleTodo.Core.Models;
using YunleTodo.Core.Repository;
using YunleTodo.Core.Storage;
using YunleTodo.Core.ViewModels;
using YunleTodo.Core.Widgets;

namespace YunleTodo.Core.Tests;

public sealed class TodoWidgetAndFeaturesTests : IAsyncLifetime
{
    private readonly string _tempDir = Path.Combine(Path.GetTempPath(), $"yunle-widget-features-{Guid.NewGuid():N}");

    public Task InitializeAsync()
    {
        Directory.CreateDirectory(_tempDir);
        return Task.CompletedTask;
    }

    public Task DisposeAsync()
    {
        if (Directory.Exists(_tempDir))
            Directory.Delete(_tempDir, recursive: true);
        return Task.CompletedTask;
    }

    [Fact]
    public async Task SetAndRemoveListGroupSetsRemoveGroupOutboxFlag()
    {
        await using var repo = new TodoRepository(_tempDir);
        await repo.InitializeAsync(new TodoPartitionKey("official", "uid-group"));

        var listId = await repo.CreateListAsync("旅行计划");
        await repo.SetListGroupAsync(listId, "grp-1", "生活");

        var snapshot = await repo.LoadSnapshotAsync(new DateOnly(2026, 12, 14));
        Assert.Equal("grp-1", snapshot.Lists[0].Group?.Id);
        Assert.Equal("生活", snapshot.Lists[0].Group?.Name);

        await repo.SetListGroupAsync(listId, null, null);
        snapshot = await repo.LoadSnapshotAsync(new DateOnly(2026, 12, 14));
        Assert.Null(snapshot.Lists[0].Group);

        var outbox = await repo.GetOutboxAsync();
        Assert.Single(outbox);
        Assert.True(outbox[0].RemoveGroup);
    }

    [Fact]
    public async Task SupportsTagsRemindersSnoozeAndMyDaySuggestions()
    {
        var today = new DateOnly(2026, 12, 14);
        await using var repo = new TodoRepository(_tempDir);
        var vm = new TodoWorkspaceViewModel(repo, () => null, () => today);
        await vm.InitializeAsync(TodoDeploymentConfig.Official, AuthSnapshot.Guest);

        var t1 = await repo.CreateTaskAsync("写周报", important: true, dueDate: today, addToMyDay: false, today: today);
        var t2 = await repo.CreateTaskAsync("已在我的一天", important: false, addToMyDay: true, today: today);

        await repo.UpdateTaskDetailsAsync(
            t1,
            tags: [" #工作 ", "工作", "紧急", ""],
            reminderDateTime: new TodoDateTime { DateTime = "2026-12-14T09:00:00Z", TimeZone = "UTC" },
            isReminderOn: true,
            today: today);

        await repo.SnoozeTaskReminderAsync(t1, new DateTimeOffset(2026, 12, 14, 9, 15, 0, TimeSpan.Zero));
        await vm.ReloadSnapshotAsync();

        Assert.Equal(["工作", "紧急"], vm.Tags.ToArray());

        var suggestions = vm.GetMyDaySuggestions();
        Assert.Single(suggestions);
        Assert.Equal(t1, suggestions[0].Id);

        vm.SelectTagFilter("紧急");
        Assert.Single(vm.ActiveTasks);
        Assert.Equal(t1, vm.ActiveTasks[0].Id);
        Assert.True(vm.ActiveTasks[0].IsReminderOn);
        Assert.Contains("2026-12-14T09:15:00", vm.ActiveTasks[0].ReminderDateTime?.DateTime);

        await vm.AddTaskToMyDayAsync(t1);
        Assert.Empty(vm.GetMyDaySuggestions());

        vm.SelectSmartFilter(TodoSmartFilter.MyDay);
        Assert.Equal(2, vm.ActiveTasks.Count);
        Assert.NotNull(t2);
    }

    [Fact]
    public async Task BuildsAdaptiveCardTemplateAndPayloadWithMyDayPriority()
    {
        var templateJson = TodoWidgetCardBuilder.BuildAdaptiveCardTemplateJson();
        using var templateDoc = JsonDocument.Parse(templateJson);
        Assert.Equal("AdaptiveCard", templateDoc.RootElement.GetProperty("type").GetString());

        var today = new DateOnly(2026, 12, 14);
        await using var repo = new TodoRepository(_tempDir);
        await repo.InitializeAsync(TodoPartitionKey.Guest());

        await repo.CreateTaskAsync("今日任务 A", important: true, dueDate: today, addToMyDay: true, today: today);
        await repo.CreateTaskAsync("非今日任务 B", important: false, addToMyDay: false, today: today);

        var snapshot = await repo.LoadSnapshotAsync(today);
        var payload = TodoWidgetCardBuilder.CreatePayload(snapshot, today, "离线访客");

        Assert.Equal("我的一天", payload.ViewTitle);
        Assert.Equal(1, payload.ActiveCount);
        Assert.Single(payload.Tasks);
        Assert.Equal("今日任务 A", payload.Tasks[0].Title);

        var dataJson = TodoWidgetCardBuilder.BuildDataJson(payload);
        using var dataDoc = JsonDocument.Parse(dataJson);
        Assert.False(dataDoc.RootElement.GetProperty("showEmpty").GetBoolean());
        Assert.Equal("★ 今日任务 A", dataDoc.RootElement.GetProperty("tasks")[0].GetProperty("title").GetString());
    }

    [Fact]
    public async Task ListGroupCollapseAndOrderPersistAcrossReopenAndIsolatePerPartition()
    {
        var today = new DateOnly(2026, 12, 14);
        var partitionA = new TodoPartitionKey("official", "uid-win-a");
        var partitionB = new TodoPartitionKey("official", "uid-win-b");

        await using (var repo = new TodoRepository(_tempDir))
        {
            var vm = new TodoWorkspaceViewModel(repo, () => null, () => today);
            await repo.InitializeAsync(partitionA);

            var listA = await repo.CreateListAsync("旧归档");
            var listB = await repo.CreateListAsync("主线项目");
            var listC = await repo.CreateListAsync("灵感清单");
            var listUngrouped = await repo.CreateListAsync("零散清单");

            await repo.SetListGroupAsync(listA, "grp-a", "A-归档分组");
            await repo.SetListGroupAsync(listB, "grp-b", "B-工作项目");
            await repo.SetListGroupAsync(listC, "grp-c", "C-日常清单");
            await repo.CreateTaskAsync("待办 1", listId: listA, today: today);

            await vm.ReloadSnapshotAsync();
            Assert.Equal(["grp-a", "grp-b", "grp-c"], vm.ListGroupBuckets.Select(b => b.GroupId).ToArray());
            Assert.Single(vm.UngroupedLists);
            Assert.Equal(listUngrouped, vm.UngroupedLists[0].Id);

            await vm.ToggleListGroupCollapsedAsync("grp-a");
            await vm.MoveListGroupAsync("grp-c", -1);
            await vm.MoveListGroupAsync("grp-a", -1); // boundary no-op
            Assert.Equal(["grp-a", "grp-c", "grp-b"], vm.ListGroupBuckets.Select(b => b.GroupId).ToArray());
            Assert.True(vm.ListGroupBuckets[0].IsCollapsed);
            Assert.Equal(1, vm.ListGroupBuckets[0].OpenTaskCount);

            await vm.ReorderListGroupsAsync(["grp-b", "grp-a"]);
            Assert.Equal(["grp-b", "grp-a", "grp-c"], vm.ListGroupBuckets.Select(b => b.GroupId).ToArray());

            // Switching partition isolates group preferences.
            await repo.SwitchPartitionAsync(partitionB);
            var prefsB = await repo.GetListGroupPreferencesAsync();
            Assert.Empty(prefsB.CollapsedGroupIds);
            Assert.Empty(prefsB.GroupOrder);
        }

        // Reopening repository against the same storage root retains collapsed state & group order.
        await using (var reopenedRepo = new TodoRepository(_tempDir))
        {
            await reopenedRepo.InitializeAsync(partitionA);
            var reopenedVm = new TodoWorkspaceViewModel(reopenedRepo, () => null, () => today);
            await reopenedVm.ReloadSnapshotAsync();

            Assert.Equal(["grp-b", "grp-a", "grp-c"], reopenedVm.ListGroupBuckets.Select(b => b.GroupId).ToArray());
            Assert.True(reopenedVm.ListGroupBuckets.First(b => b.GroupId == "grp-a").IsCollapsed);

            // Assigning a list into a collapsed group auto-expands it.
            var ungroupedId = reopenedVm.UngroupedLists[0].Id;
            await reopenedVm.SetListGroupAsync(ungroupedId, "grp-a", "A-归档分组");
            Assert.False(reopenedVm.ListGroupBuckets.First(b => b.GroupId == "grp-a").IsCollapsed);

            // Renaming & ungrouping updates lists and cleans up preferences.
            await reopenedVm.RenameListGroupAsync("grp-a", "A-已改名分组");
            Assert.Equal("A-已改名分组", reopenedVm.ListGroupBuckets.First(b => b.GroupId == "grp-a").Name);

            await reopenedVm.ToggleListGroupCollapsedAsync("grp-a");
            await reopenedVm.UngroupListsAsync("grp-a");
            Assert.DoesNotContain(reopenedVm.ListGroupBuckets, b => b.GroupId == "grp-a");
            var finalPrefs = await reopenedRepo.GetListGroupPreferencesAsync();
            Assert.DoesNotContain("grp-a", finalPrefs.CollapsedGroupIds);
            Assert.DoesNotContain("grp-a", finalPrefs.GroupOrder);
        }
    }

    [Fact]
    public void TagHelperParsesQuickAddAutocompletesAndGroupsByFirstMatchingPinnedTag()
    {
        // URL anchor (#section) and attached language suffix (C#) are ignored; fullwidth ＃ and inline #tags are extracted.
        var parsed = TodoTagHelper.ParseQuickAddTags("阅读 https://example.com/docs#section 与 C# 指南 #开发 ＃前端 #开发");
        Assert.Equal("阅读 https://example.com/docs#section 与 C# 指南", parsed.Title);
        Assert.Equal(["开发", "前端"], parsed.Tags);

        // Empty-title guard preserves raw trimmed text if stripping tags leaves nothing.
        var onlyTag = TodoTagHelper.ParseQuickAddTags("   #仅标签   ", ["工作"]);
        Assert.Equal("#仅标签", onlyTag.Title);
        Assert.Equal(["工作"], onlyTag.Tags);

        // Trailing #query detection & autocomplete priority: groupTags -> existingTags -> Presets, capped at 8.
        var trailing = TodoTagHelper.DetectTrailingTagQuery("优化首页 #前");
        Assert.NotNull(trailing);
        Assert.Equal("前", trailing!.Query);

        var candidates = TodoTagHelper.AutocompleteCandidates(
            "前",
            groupTags: ["前端性能"],
            existingTags: ["前端", "前后端联调"]);
        Assert.Equal(["前端性能", "前端", "前后端联调"], candidates);

        var applied = TodoTagHelper.ApplyTagAutocomplete("优化首页 #前", "前端");
        Assert.Equal("优化首页 #前端 ", applied);

        // Single-appearance grouping: first matching pinned groupTag wins; empty pinned groupTags show when Filter=All & no search.
        var tasks = new[]
        {
            (Id: "1", Tags: (IReadOnlyList<string>)["次要", "后端", "前端"]),
            (Id: "2", Tags: (IReadOnlyList<string>)["设计"]),
            (Id: "3", Tags: (IReadOnlyList<string>)[]),
        };
        var groupsAll = TodoTagHelper.GroupTasksByTag(
            tasks,
            t => t.Tags,
            groupTags: ["前端", "QA", "后端"],
            tagFilter: TodoTagFilter.All);

        Assert.Equal(["前端", "QA", "后端", "设计", TodoTagHelper.UncategorizedLabel], groupsAll.Select(g => g.Label).ToArray());
        Assert.True(groupsAll[1].IsPinned);
        Assert.Empty(groupsAll[1].Items); // Pinned empty group still appears for All filter with no search.
        Assert.Equal(["1"], groupsAll[0].Items.Select(i => i.Id).ToArray()); // Task 1 placed only under first matching pinned tag ("前端"), not duplicated under "后端".

        var groupsFilteredSearch = TodoTagHelper.GroupTasksByTag(
            tasks,
            t => t.Tags,
            groupTags: ["前端", "QA", "后端"],
            tagFilter: TodoTagFilter.All,
            searchQuery: "1");
        Assert.DoesNotContain(groupsFilteredSearch, g => g.Label == "QA");
    }

    [Fact]
    public async Task ViewModelSupportsDiscriminatedTagFilterPerViewModesAndQuickAddTags()
    {
        var today = new DateOnly(2026, 12, 14);
        await using var repo = new TodoRepository(_tempDir);
        await repo.InitializeAsync(TodoPartitionKey.Guest());

        var vm = new TodoWorkspaceViewModel(repo, () => null, () => today);
        await vm.ReloadSnapshotAsync();

        var listId = await vm.CreateListAsync("研发想法");
        Assert.NotNull(listId);
        vm.SelectCustomList(listId!);

        var idWithTag = await vm.QuickAddTaskAsync("修复登录超时 #Bug");
        var idPlain = await vm.QuickAddTaskAsync("补充文档");
        Assert.NotNull(idWithTag);
        Assert.NotNull(idPlain);

        Assert.Equal(1, vm.UncategorizedCount);
        Assert.Single(vm.CurrentViewTags);
        Assert.Equal("Bug", vm.CurrentViewTags[0].Label);
        Assert.Equal(1, vm.CurrentViewTags[0].Count);

        // Discriminated Uncategorized filter isolates only untagged tasks without colliding with tag names.
        vm.SetInViewTagFilter(TodoTagFilter.Uncategorized);
        Assert.Single(vm.ActiveTasks);
        Assert.Equal(idPlain, vm.ActiveTasks[0].Id);

        // Quick-add under active ForTag filter inherits that tag cleanly.
        vm.SetInViewTagFilter(TodoTagFilter.ForTag("Bug"));
        var idInherited = await vm.QuickAddTaskAsync("增加重连重试");
        Assert.NotNull(idInherited);
        Assert.Equal(2, vm.ActiveTasks.Count);

        // Per-view view mode persists per view key and resets InViewTagFilter on nav switch.
        vm.SetViewMode(TodoTaskViewMode.ByTag);
        var exported = vm.ExportViewModes();
        Assert.Equal(TodoTaskViewMode.ByTag, vm.CurrentViewMode);

        vm.SelectSmartFilter(TodoSmartFilter.All);
        Assert.True(vm.InViewTagFilter.IsAll);
        Assert.Equal(TodoTaskViewMode.Flat, vm.CurrentViewMode);

        var vmReloaded = new TodoWorkspaceViewModel(repo, () => null, () => today);
        await vmReloaded.ReloadSnapshotAsync();
        vmReloaded.LoadViewModes(exported);
        vmReloaded.SelectCustomList(listId);
        Assert.Equal(TodoTaskViewMode.ByTag, vmReloaded.CurrentViewMode);
    }

    [Fact]
    public async Task TagColorIndexSearchQueryAndOverdueCountWorkDeterministically()
    {
        Assert.Equal(0, TodoTagHelper.ColorIndex("红色类别"));
        Assert.Equal(0, TodoTagHelper.ColorIndex("Red category"));
        Assert.Equal(4, TodoTagHelper.ColorIndex("blue"));
        Assert.Equal(5, TodoTagHelper.ColorIndex("紫色"));
        Assert.Equal(TodoTagHelper.ColorIndex("工作"), TodoTagHelper.ColorIndex("#工作"));

        var today = new DateOnly(2026, 12, 14);
        await using var repo = new TodoRepository(_tempDir);
        await repo.InitializeAsync(TodoPartitionKey.Guest());

        var vm = new TodoWorkspaceViewModel(repo, () => null, () => today);
        await vm.ReloadSnapshotAsync();

        var overdueId = await repo.CreateTaskAsync("提交季度总结", dueDate: today.AddDays(-2), today: today);
        await repo.UpdateTaskDetailsAsync(overdueId, note: "包含 Q4 财务核对", tags: ["财务"], today: today);

        var completedPastId = await repo.CreateTaskAsync("已完成旧任务", dueDate: today.AddDays(-5), today: today);
        await repo.ToggleTaskCompletedAsync(completedPastId, today);

        var futureId = await repo.CreateTaskAsync("采购办公用品", dueDate: today.AddDays(1), today: today);

        await vm.ReloadSnapshotAsync();
        vm.SelectSmartFilter(TodoSmartFilter.All);

        Assert.Equal(1, vm.OverdueCount);
        Assert.Equal(2, vm.ActiveTasks.Count);
        Assert.Equal(1, vm.GetTagActiveCount("财务"));

        // Search by title
        vm.SearchQuery = "采购";
        Assert.Single(vm.ActiveTasks);
        Assert.Equal(futureId, vm.ActiveTasks[0].Id);

        // Search by note
        vm.SearchQuery = "Q4";
        Assert.Single(vm.ActiveTasks);
        Assert.Equal(overdueId, vm.ActiveTasks[0].Id);

        // Search by #tag
        vm.SearchQuery = "#财务";
        Assert.Single(vm.ActiveTasks);
        Assert.Equal(overdueId, vm.ActiveTasks[0].Id);

        // Clearing SearchQuery restores all active tasks
        vm.SearchQuery = "";
        Assert.Equal(2, vm.ActiveTasks.Count);
    }

    [Fact]
    public async Task DesktopWidgetPreferencesStoreAndViewModelWidgetHelpersWork()
    {
        var prefsPath = Path.Combine(_tempDir, "nested", "desktop-widget.json");
        var store = new DesktopWidgetPreferencesStore(prefsPath);

        var initial = store.Load();
        Assert.False(initial.IsOpen);
        Assert.Equal("MyDay", initial.Filter);

        store.Save(new DesktopWidgetPreferences
        {
            IsOpen = true,
            IsAlwaysOnTop = true,
            IsLocked = true,
            Filter = "Important",
            X = 120,
            Y = 80,
            Width = 100,  // below min -> clamped to 260
            Height = 2000, // above max -> clamped to 1000
        });

        var reloaded = store.Load();
        Assert.True(reloaded.IsOpen);
        Assert.True(reloaded.IsAlwaysOnTop);
        Assert.True(reloaded.IsLocked);
        Assert.Equal("Important", reloaded.Filter);
        Assert.Equal(120, reloaded.X);
        Assert.Equal(80, reloaded.Y);
        Assert.Equal(260, reloaded.Width);
        Assert.Equal(1000, reloaded.Height);

        var today = new DateOnly(2026, 12, 14);
        await using var repo = new TodoRepository(_tempDir);
        await repo.InitializeAsync(TodoPartitionKey.Guest());

        var vm = new TodoWorkspaceViewModel(repo, () => null, () => today);
        await vm.ReloadSnapshotAsync();
        vm.SelectSmartFilter(TodoSmartFilter.Inbox);

        var myDayId = await vm.QuickAddTaskForFilterAsync("晨会准备 #工作", TodoSmartFilter.MyDay);
        var impId = await vm.QuickAddTaskForFilterAsync("审批合同", TodoSmartFilter.Important);
        var planId = await vm.QuickAddTaskForFilterAsync("周报归档", TodoSmartFilter.Planned);

        Assert.NotNull(myDayId);
        Assert.NotNull(impId);
        Assert.NotNull(planId);
        Assert.Equal(TodoSmartFilter.Inbox, vm.CurrentFilter);

        var myDayTasks = vm.GetWidgetTasks(TodoSmartFilter.MyDay);
        Assert.Single(myDayTasks);
        Assert.Equal(myDayId, myDayTasks[0].Id);
        Assert.Equal(["工作"], myDayTasks[0].Tags);

        var impTasks = vm.GetWidgetTasks(TodoSmartFilter.Important);
        Assert.Single(impTasks);
        Assert.Equal(impId, impTasks[0].Id);

        var planTasks = vm.GetWidgetTasks(TodoSmartFilter.Planned);
        Assert.Single(planTasks);
        Assert.Equal(planId, planTasks[0].Id);

        Assert.Equal(3, vm.GetWidgetTasks(TodoSmartFilter.All).Count);
    }
}
