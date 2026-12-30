using System.Text.Json;
using Xunit;
using Yunle.Auth;
using YunTodo.Core.Config;
using YunTodo.Core.Models;
using YunTodo.Core.Repository;
using YunTodo.Core.SharedLists;
using YunTodo.Core.Storage;
using YunTodo.Core.ViewModels;
using YunTodo.Core.Widgets;

namespace YunTodo.Core.Tests;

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
    public void SidebarMigratesOnceAndPreservesNewerLocalMoves()
    {
        var old = new ListGroupPreferences(["g"], ["g"]);
        Assert.NotNull(old.SidebarBody());
        var remote = new SidebarResponse(1, new() { ["root"] = ["list:b", "group:g"], ["group:g"] = ["list:a"] });
        var synced = old.Accept(remote, old);
        Assert.Null(synced.SidebarBody());
        Assert.True(synced.IsCollapsed("g"));
        Assert.Equal("a", Assert.Single(synced.ListOrderByGroup["g"]));
        var moved = ListGroupPreferences.Parse(synced.MarkMoved(["list:b"]).ToJson());
        Assert.NotNull(moved.Accept(remote, synced).SidebarBody());
    }

    [Fact]
    public async Task QuickAddPromotesNewListsAndLatestTaskWithoutReorderingSidebar()
    {
        var today = new DateOnly(2026, 12, 14);
        await using var repo = new TodoRepository(_tempDir);
        var vm = new TodoWorkspaceViewModel(repo, () => null, () => today);
        await vm.InitializeAsync(TodoDeploymentConfig.Official, AuthSnapshot.Guest);

        var first = await repo.CreateListAsync("A");
        var second = await repo.CreateListAsync("B");
        await vm.ReloadSnapshotAsync();
        var original = vm.CustomLists.Select(l => l.Id).ToArray();
        Assert.Equal(second, vm.GetQuickAddLists()[0].Id);
        Assert.Equal(original, vm.CustomLists.Select(l => l.Id));

        await repo.CreateTaskAsync("写周报", listId: first, today: today);
        await vm.ReloadSnapshotAsync();
        Assert.Equal(first, vm.GetQuickAddLists()[0].Id);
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
        Assert.Empty(suggestions);

        vm.MyDayDisplayMode = MyDayDisplayMode.ManualOnly;
        var manualSuggestions = vm.GetMyDaySuggestions();
        Assert.Single(manualSuggestions);
        Assert.Equal(t1, manualSuggestions[0].Id);

        vm.SelectTagFilter("紧急");
        Assert.Single(vm.ActiveTasks);
        Assert.Equal(t1, vm.ActiveTasks[0].Id);
        Assert.True(vm.ActiveTasks[0].IsReminderOn);
        Assert.Contains("2026-12-14T09:15:00", vm.ActiveTasks[0].ReminderDateTime?.DateTime);

        await vm.AddTaskToMyDayAsync(t1);
        Assert.Empty(vm.GetMyDaySuggestions());

        vm.SelectSmartFilter(TodoSmartFilter.MyDay);
        Assert.Equal(2, vm.ActiveTasks.Count);
        vm.MyDayDisplayMode = MyDayDisplayMode.IncludeOverdue;
        Assert.Equal(2, vm.ActiveTasks.Count);
        Assert.NotNull(t2);
    }

    [Fact]
    public async Task BuildsAdaptiveCardTemplateAndPayloadWithMyDayPriority()
    {
        var templateJson = TodoWidgetCardBuilder.BuildAdaptiveCardTemplateJson();
        using var templateDoc = JsonDocument.Parse(templateJson);
        Assert.Equal("AdaptiveCard", templateDoc.RootElement.GetProperty("type").GetString());
        var tasksContainer = templateDoc.RootElement.GetProperty("body")
            .EnumerateArray()
            .Single(el => el.TryGetProperty("$data", out var dataProp) && dataProp.GetString() == "${tasks}");
        Assert.True(tasksContainer.GetProperty("separator").GetBoolean());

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
    public void SidebarDropDistinguishesGroupCenterFromTopLevelAndChildGaps()
    {
        var folder = new TodoListGroup { Id = "archive", Name = "A" };
        var other = new TodoListGroup { Id = "other", Name = "B" };
        var sidebar = new ListSidebarLayout([
            new("first", "A", folder, 1, 0),
            new("last", "B", folder, 1, 0),
            new("child", "C", other, 1, 0),
            new("archive", "AI 自动化", null, 1, 0),
        ], ListGroupPreferences.Empty);
        var ai = SidebarItem.List("archive");
        var archive = SidebarItem.Group("archive");
        var group = SidebarItem.Group("other");
        var last = SidebarItem.List("last");
        Assert.Equal([archive, group, ai], sidebar.Roots);
        Assert.Equal(new SidebarDrop(new(null, archive), archive, SidebarEdge.Before), sidebar.Drop(ai, archive, 0.29));
        Assert.Equal(new SidebarDrop(new("archive", null), archive, SidebarEdge.Inside), sidebar.Drop(ai, archive, 0.5));
        Assert.Equal(new SidebarDrop(new(null, group), last, SidebarEdge.After), sidebar.Drop(ai, archive, 0.86));
        Assert.Equal(new SidebarDrop(new("archive", null), last, SidebarEdge.After), sidebar.Drop(ai, last, 0.65));
        Assert.Equal(new SidebarTarget(null, group), sidebar.Drop(last, last, 0.94)?.Target);
        Assert.Equal(new SidebarTarget(null, group), sidebar.Drop(group, last, 0.15)?.Target);
        Assert.Null(sidebar.Drop(archive, last, 0.5));
        Assert.Null(sidebar.Drop(archive, archive, 0.5));
        Assert.Null(sidebar.Step(archive, -1));
        Assert.Null(sidebar.Step(ai, 1));
        Assert.Equal(new SidebarTarget(null, null), sidebar.Step(group, 1));
    }

    [Fact]
    public async Task SidebarMovesAboveCollapsedGroupAndPersistsAcrossAccountsWithoutSyncingPositions()
    {
        var account = new TodoPartitionKey("official", "sidebar");
        var today = new DateOnly(2026, 12, 29);
        var archive = SidebarItem.Group("archive");
        var misc = SidebarItem.Group("misc");
        SidebarItem ai;
        await using (var repo = new TodoRepository(_tempDir))
        {
            await repo.InitializeAsync(account);
            var vm = new TodoWorkspaceViewModel(repo, () => null, () => today);
            ai = SidebarItem.List(await repo.CreateListAsync("AI 自动化"));
            await repo.SetListGroupAsync(ai.Id, "misc", "B-琐事");
            await repo.SetListGroupAsync(await repo.CreateListAsync("采购"), "misc", "B-琐事");
            await repo.SetListGroupAsync(await repo.CreateListAsync("出行"), "archive", "A-归档");
            await vm.ToggleListGroupCollapsedAsync("archive");
            var generation = vm.SidebarGeneration;
            var above = new SidebarTarget(null, archive);
            Assert.True(await vm.MoveSidebarItemAsync(ai, above, generation));
            Assert.Equal([ai, archive, misc], vm.Sidebar.Roots);
            Assert.True(vm.Sidebar.Groups[0].IsCollapsed);
            Assert.Null(Assert.Single(vm.Sidebar.Rows, r => r.Item == ai).List!.Group);
            var pending = await repo.GetOutboxAsync();
            Assert.True(Assert.Single(pending, m => m.RecordId == ai.Id).RemoveGroup);

            Assert.False(await vm.MoveSidebarItemAsync(ai, above, generation));
            Assert.False(await vm.MoveSidebarItemAsync(archive, new("misc", null), generation));
            Assert.False(await vm.MoveSidebarItemAsync(ai, new(null, SidebarItem.List("gone")), generation));
            Assert.True(await vm.MoveSidebarItemAsync(misc, new(null, ai), generation));
            Assert.Equal([misc, ai, archive], vm.Sidebar.Roots);
            Assert.Equal("采购", vm.Sidebar.Rows[1].List!.Title);
            Assert.Equal(pending, await repo.GetOutboxAsync());

            await repo.SwitchPartitionAsync(new TodoPartitionKey("other", "sidebar"));
            Assert.Empty((await repo.GetListGroupPreferencesAsync()).RootOrder);
            await repo.SwitchPartitionAsync(account);
            Assert.False(await vm.MoveSidebarItemAsync(archive, new(null, misc), generation));
        }

        await using var reopened = new TodoRepository(_tempDir);
        await reopened.InitializeAsync(account);
        var restored = new TodoWorkspaceViewModel(reopened, () => null, () => today);
        await restored.ReloadSnapshotAsync();
        Assert.Equal([misc, ai, archive], restored.Sidebar.Roots);
        Assert.True(restored.Sidebar.Groups[1].IsCollapsed);
    }

    [Fact]
    public async Task ConcurrentCollapseAndSidebarMovePreserveBothPreferences()
    {
        await using var repo = new TodoRepository(_tempDir);
        await repo.InitializeAsync(TodoPartitionKey.Guest());
        await repo.SetListGroupAsync(await repo.CreateListAsync("出行"), "archive", "归档");
        var ai = SidebarItem.List(await repo.CreateListAsync("AI 自动化"));
        var folder = SidebarItem.Group("archive");
        for (var i = 0; i < 10; i++)
        {
            var first = i % 2 == 0;
            var move = repo.MoveSidebarItemAsync(ai, new(null, first ? folder : null), repo.PartitionGeneration);
            await Task.WhenAll(move, repo.ToggleListGroupCollapsedAsync(folder.Id));
            Assert.True(await move);
            var prefs = await repo.GetListGroupPreferencesAsync();
            Assert.Equal(first, prefs.IsCollapsed(folder.Id));
            Assert.Equal(first ? ai.Key : folder.Key, prefs.RootOrder[0]);
        }
        Assert.Empty(await repo.GetOutboxAsync());
    }

    [Fact]
    public async Task SidebarChildReorderAndCrossGroupInsertRetainOnlyTheMembershipMutation()
    {
        await using var repo = new TodoRepository(_tempDir);
        await repo.InitializeAsync(new TodoPartitionKey("official", "sidebar-children"));
        var vm = new TodoWorkspaceViewModel(repo, () => null, () => new DateOnly(2026, 12, 29));
        var first = SidebarItem.List(await repo.CreateListAsync("A"));
        var second = SidebarItem.List(await repo.CreateListAsync("B"));
        var source = SidebarItem.List(await repo.CreateListAsync("C"));
        await repo.SetListGroupAsync(first.Id, "target", "A-归档");
        await repo.SetListGroupAsync(second.Id, "target", "A-归档");
        await repo.SetListGroupAsync(source.Id, "source", "B-琐事");
        await vm.ReloadSnapshotAsync();
        var before = await repo.GetOutboxAsync();
        var target = new SidebarTarget("target", first);
        Assert.True(await vm.MoveSidebarItemAsync(second, target, vm.SidebarGeneration));
        Assert.Equal(before, await repo.GetOutboxAsync());
        await vm.ToggleListGroupCollapsedAsync("target");
        Assert.True(await vm.MoveSidebarItemAsync(source, target, vm.SidebarGeneration));
        var folder = Assert.Single(vm.Sidebar.Groups);
        Assert.False(folder.IsCollapsed);
        Assert.Equal(["B", "C", "A"], folder.Lists.Select(l => l.Title).ToArray());
        var after = await repo.GetOutboxAsync();
        Assert.Equal(before.Where(m => m.RecordId != source.Id), after.Where(m => m.RecordId != source.Id));
        var changed = Assert.Single(after, m => m.RecordId == source.Id);
        Assert.False(changed.RemoveGroup);
        Assert.Equal("target", TodoJson.ParseListValue(changed.PayloadJson)!.Group!.Id);
        Assert.DoesNotContain("Order", changed.PayloadJson, StringComparison.OrdinalIgnoreCase);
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
        var colors = TodoTagHelper.GroupTasksByTag(
            new[] { "蓝色类别", "Work", "红色类别", "iOS", "红色类别" }.Select((tag, i) => (tag, i)).ToList(),
            item => [item.tag], groupTags: ["iOS"]);
        Assert.Equal(["iOS", "红色类别", "蓝色类别", "Work"], colors.Select(g => g.Label).ToArray());
        Assert.Equal([2, 4], colors[1].Items.Select(item => item.i).ToArray());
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
    public async Task NavigationOnlyDismissesDetailsWhenTheViewChanges()
    {
        await using var repo = new TodoRepository(_tempDir);
        await repo.InitializeAsync(TodoPartitionKey.Guest());
        var vm = new TodoWorkspaceViewModel(repo, () => null, () => new DateOnly(2026, 12, 14));
        var first = await vm.CreateListAsync("A");
        var second = await vm.CreateListAsync("B");
        await vm.QuickAddTaskAsync("任务 #Bug");
        var task = Assert.Single(vm.ActiveTasks);
        vm.SelectTask(task);
        vm.SelectCustomList(second!);
        await vm.ReloadSnapshotAsync();
        Assert.Equal(task.Id, vm.SelectedTask?.Id);
        vm.SelectCustomList(first!);
        Assert.Null(vm.SelectedTask);
        vm.SelectSmartFilter(TodoSmartFilter.All);
        vm.SelectTask(task);
        vm.SelectSmartFilter(TodoSmartFilter.All);
        Assert.NotNull(vm.SelectedTask);
        vm.SelectTagFilter("Bug");
        Assert.Null(vm.SelectedTask);
        vm.SelectTask(task);
        vm.SelectSmartFilter(TodoSmartFilter.All);
        Assert.Null(vm.SelectedTask);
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
        Assert.Equal(2, myDayTasks.Count);
        Assert.Contains(myDayTasks, t => t.Id == myDayId);
        Assert.Contains(myDayTasks, t => t.Id == planId);
        Assert.Equal(["工作"], myDayTasks.Single(t => t.Id == myDayId).Tags);

        vm.MyDayDisplayMode = MyDayDisplayMode.ManualOnly;
        var manualOnlyMyDayTasks = vm.GetWidgetTasks(TodoSmartFilter.MyDay);
        Assert.Single(manualOnlyMyDayTasks);
        Assert.Equal(myDayId, manualOnlyMyDayTasks[0].Id);
        vm.MyDayDisplayMode = MyDayDisplayMode.IncludeOverdue;

        var impTasks = vm.GetWidgetTasks(TodoSmartFilter.Important);
        Assert.Single(impTasks);
        Assert.Equal(impId, impTasks[0].Id);

        var planTasks = vm.GetWidgetTasks(TodoSmartFilter.Planned);
        Assert.Single(planTasks);
        Assert.Equal(planId, planTasks[0].Id);

        Assert.Equal(3, vm.GetWidgetTasks(TodoSmartFilter.All).Count);
    }

    [Fact]
    public async Task SnapshotReloadedFiresOnlyOnDataReloadsAndCachesStayAccurate()
    {
        var today = new DateOnly(2026, 12, 14);
        await using var repo = new TodoRepository(_tempDir);
        var vm = new TodoWorkspaceViewModel(repo, () => null, () => today);

        var reloadCount = 0;
        vm.SnapshotReloaded += (_, _) => reloadCount++;

        await vm.InitializeAsync(TodoDeploymentConfig.Official, AuthSnapshot.Guest);
        Assert.Equal(1, reloadCount);

        var listId = await vm.CreateListAsync("研发清单");
        Assert.NotNull(listId);
        Assert.Equal(2, reloadCount);
        Assert.Equal("研发清单", vm.ResolveListTitle(listId));
        Assert.Equal("任务", vm.ResolveListTitle(null));
        Assert.Equal("任务", vm.ResolveListTitle("missing-id"));

        var t1 = await vm.QuickAddTaskAsync("修复动画卡顿 #性能 #性能 #UI");
        Assert.NotNull(t1);
        Assert.Equal(3, reloadCount);
        Assert.Equal(1, vm.GetTagActiveCount("性能"));
        Assert.Equal(1, vm.GetTagActiveCount("ui"));
        Assert.Equal(1, vm.GetTagActiveCount("UI"));

        var t2 = await vm.QuickAddTaskAsync("增加缓存 #性能");
        Assert.NotNull(t2);
        Assert.Equal(4, reloadCount);
        Assert.Equal(2, vm.GetTagActiveCount("性能"));

        // Completing one task decreases active tag count cache
        await vm.ToggleTaskCompletedAsync(t1!);
        Assert.Equal(5, reloadCount);
        Assert.Equal(1, vm.GetTagActiveCount("性能"));
        Assert.Equal(0, vm.GetTagActiveCount("UI"));

        // Renaming and deleting lists update ResolveListTitle cache
        await vm.RenameListAsync(listId!, "桌面客户端");
        Assert.Equal(6, reloadCount);
        Assert.Equal("桌面客户端", vm.ResolveListTitle(listId));

        await vm.DeleteListAsync(listId!);
        Assert.Equal(7, reloadCount);
        Assert.Equal("任务", vm.ResolveListTitle(listId));

        // Pure view/filter/selection operations must NOT fire SnapshotReloaded
        var list2Id = await vm.CreateListAsync("日常事项");
        Assert.NotNull(list2Id);
        var beforeNav = reloadCount;

        vm.SelectSmartFilter(TodoSmartFilter.Important);
        vm.SelectCustomList(list2Id!);
        vm.SelectTagFilter("性能");
        vm.SetInViewTagFilter(TodoTagFilter.ForTag("性能"));
        vm.SetViewMode(TodoTaskViewMode.ByTag);
        vm.SearchQuery = "缓存";
        vm.SelectTask(vm.ActiveTasks.FirstOrDefault());
        Assert.Equal(beforeNav, reloadCount);
    }

    [Fact]
    public async Task ActiveViewKeyTracksFilterAndAvoidsRedundantPropertyNotifications()
    {
        var today = new DateOnly(2026, 12, 14);
        await using var repo = new TodoRepository(_tempDir);
        var vm = new TodoWorkspaceViewModel(repo, () => null, () => today);
        await vm.InitializeAsync(TodoDeploymentConfig.Official, AuthSnapshot.Guest);

        var listId = await repo.CreateListAsync("工作");
        var taskId = await repo.CreateTaskAsync("整理日报", listId: listId, addToMyDay: true, today: today);
        await repo.UpdateTaskDetailsAsync(taskId, tags: ["日报"], today: today);
        await vm.ReloadSnapshotAsync();

        Assert.Equal("personal:MyDay", vm.ActiveViewKey);

        var changedProps = new List<string?>();
        vm.PropertyChanged += (_, e) => changedProps.Add(e.PropertyName);

        // Switching between smart / list / tag filters in default Flat mode with InViewTagFilter == All
        vm.SelectSmartFilter(TodoSmartFilter.Important);
        Assert.Equal("personal:Important", vm.ActiveViewKey);
        Assert.DoesNotContain(nameof(TodoWorkspaceViewModel.InViewTagFilter), changedProps);
        Assert.DoesNotContain(nameof(TodoWorkspaceViewModel.CurrentViewMode), changedProps);

        changedProps.Clear();
        vm.SelectCustomList(listId);
        Assert.Equal($"personal:list:{listId}", vm.ActiveViewKey);
        Assert.DoesNotContain(nameof(TodoWorkspaceViewModel.InViewTagFilter), changedProps);
        Assert.DoesNotContain(nameof(TodoWorkspaceViewModel.CurrentViewMode), changedProps);

        changedProps.Clear();
        vm.SelectTagFilter("日报");
        Assert.Equal("personal:tag:日报", vm.ActiveViewKey);
        Assert.DoesNotContain(nameof(TodoWorkspaceViewModel.InViewTagFilter), changedProps);
        Assert.DoesNotContain(nameof(TodoWorkspaceViewModel.CurrentViewMode), changedProps);

        // Now set an in-view filter and ByTag view mode, then switch back -> should notify both once
        vm.SetInViewTagFilter(TodoTagFilter.Uncategorized);
        vm.SetViewMode(TodoTaskViewMode.ByTag);
        changedProps.Clear();

        vm.SelectSmartFilter(TodoSmartFilter.MyDay);
        Assert.Equal("personal:MyDay", vm.ActiveViewKey);
        Assert.Contains(nameof(TodoWorkspaceViewModel.InViewTagFilter), changedProps);
        Assert.Contains(nameof(TodoWorkspaceViewModel.CurrentViewMode), changedProps);
    }

    [Fact]
    public async Task MarkTaskCompletedAsyncIsIdempotentAndDoesNotReopen()
    {
        var today = new DateOnly(2026, 12, 14);
        await using var repo = new TodoRepository(_tempDir);
        await repo.InitializeAsync(new TodoPartitionKey("official", "uid-idempotent"));

        var taskId = await repo.CreateTaskAsync("完成一次", today: today);

        Assert.True(await repo.MarkTaskCompletedAsync(taskId, today));
        var afterFirst = (await repo.LoadSnapshotAsync(today)).Tasks.Single(t => t.Id == taskId);
        Assert.True(afterFirst.IsCompleted);

        Assert.False(await repo.MarkTaskCompletedAsync(taskId, today));
        var afterSecond = (await repo.LoadSnapshotAsync(today)).Tasks.Single(t => t.Id == taskId);
        Assert.True(afterSecond.IsCompleted);
    }

    [Fact]
    public async Task GetMigratableGuestCountDoesNotCreateGuestDbAndIgnoresTombstones()
    {
        var emptyDir = Path.Combine(_tempDir, "no-guest-db");
        await using var guestProbe = new SqliteTodoStore(TodoPartitionKey.Guest(), emptyDir);
        await using (var repo = new TodoRepository(emptyDir))
        {
            await repo.InitializeAsync(new TodoPartitionKey("official", "uid-clean"));
            Assert.Equal(0, await repo.GetMigratableGuestCountAsync());
            Assert.False(File.Exists(guestProbe.DatabasePath));
        }

        var tombDir = Path.Combine(_tempDir, "guest-tombstone");
        await using (var guestRepo = new TodoRepository(tombDir))
        {
            await guestRepo.InitializeAsync(TodoPartitionKey.Guest());
            await guestRepo.CreateListAsync("保留清单");
            var deletedTaskId = await guestRepo.CreateTaskAsync("待删除任务", today: new DateOnly(2026, 12, 14));
            await guestRepo.DeleteTaskAsync(deletedTaskId);
        }

        await using (var signedRepo = new TodoRepository(tombDir))
        {
            await signedRepo.InitializeAsync(new TodoPartitionKey("official", "uid-clean"));
            Assert.Equal(1, await signedRepo.GetMigratableGuestCountAsync());
        }
    }

    [Fact]
    public void ReminderSelectionTracksOnlyNext48UpcomingReminders()
    {
        var now = new DateTimeOffset(2026, 12, 15, 8, 0, 0, TimeSpan.Zero);
        var tasks = new List<TodoTaskItem>();

        TodoTaskItem MakeReminderTask(string id, string title, TimeSpan offset, bool completed = false) =>
            new(
                id,
                new TodoTaskValue
                {
                    Title = title,
                    Status = completed ? TodoStatus.Completed : TodoStatus.NotStarted,
                    IsReminderOn = true,
                    ReminderDateTime = new TodoDateTime
                    {
                        DateTime = now.Add(offset).UtcDateTime.ToString("O"),
                        TimeZone = "UTC",
                    },
                },
                1,
                "2026-12-15T08:00:00Z");

        tasks.Add(MakeReminderTask("completed", "Completed", TimeSpan.FromMinutes(5), completed: true));
        tasks.Add(MakeReminderTask("past", "Past", TimeSpan.FromMinutes(-5)));
        for (var i = 1; i <= 50; i++)
            tasks.Add(MakeReminderTask($"task-{i:00}", $"Task {i}", TimeSpan.FromMinutes(i * 10)));

        var firstWindow = TodoReminderSelection.SelectUpcoming(tasks, now);
        Assert.Equal(48, firstWindow.Count);
        Assert.Equal("task-01", firstWindow[0].TaskId);
        Assert.Equal("task-48", firstWindow[^1].TaskId);
        var sig1 = TodoReminderSelection.BuildSignature(firstWindow);

        // Editing task #49 outside the 48-slot window leaves signature unchanged.
        tasks[^2] = MakeReminderTask("task-49", "Task 49 Edited", TimeSpan.FromMinutes(490));
        var sig2 = TodoReminderSelection.BuildSignature(TodoReminderSelection.SelectUpcoming(tasks, now));
        Assert.Equal(sig1, sig2);

        // Completing task #01 brings task #49 into the active 48-slot window and changes the signature.
        tasks[2] = MakeReminderTask("task-01", "Task 1", TimeSpan.FromMinutes(10), completed: true);
        var shiftedWindow = TodoReminderSelection.SelectUpcoming(tasks, now);
        Assert.Equal("task-49", shiftedWindow[^1].TaskId);
        Assert.NotEqual(sig1, TodoReminderSelection.BuildSignature(shiftedWindow));
    }

    [Fact]
    public void ReminderSelectionHonorsNamedTimeZoneAndExplicitOffsets()
    {
        var expectedUtc = new DateTimeOffset(2027, 1, 14, 4, 30, 0, TimeSpan.Zero);

        var namedParsed = TodoReminderSelection.TryParseReminderUtc(
            new TodoDateTime { DateTime = "2027-01-14T12:30:00", TimeZone = "Asia/Shanghai" },
            out var namedUtc);
        Assert.True(namedParsed);
        Assert.Equal(expectedUtc, namedUtc);

        var offsetParsed = TodoReminderSelection.TryParseReminderUtc(
            new TodoDateTime { DateTime = "2027-01-14T12:30:00+08:00", TimeZone = "Asia/Shanghai" },
            out var offsetUtc);
        Assert.True(offsetParsed);
        Assert.Equal(expectedUtc, offsetUtc);

        var compactOffsetParsed = TodoReminderSelection.TryParseReminderUtc(
            new TodoDateTime { DateTime = "2027-01-14T12:30:00+0800" },
            out var compactOffsetUtc);
        Assert.True(compactOffsetParsed);
        Assert.Equal(expectedUtc, compactOffsetUtc);
    }

    [Fact]
    public async Task SharedListsStoreDatabasePathHashesDistinctSubjectsSafely()
    {
        await using var s1 = new SharedListsStore("official", "User/A", _tempDir);
        await using var s2 = new SharedListsStore("official", "user_a", _tempDir);
        await using var s3 = new SharedListsStore("official", "User:A", _tempDir);

        Assert.NotEqual(s1.DatabasePath, s2.DatabasePath);
        Assert.NotEqual(s1.DatabasePath, s3.DatabasePath);
        Assert.NotEqual(s2.DatabasePath, s3.DatabasePath);
        Assert.StartsWith(_tempDir, s1.DatabasePath, StringComparison.OrdinalIgnoreCase);
        Assert.Matches(@"^shared-[0-9a-f]{24}\.sqlite$", Path.GetFileName(s1.DatabasePath));
    }

    [Fact]
    public async Task GetWidgetTasksWithTotalAndSnapshotReloadedReflectUpdatedCaches()
    {
        var today = new DateOnly(2026, 12, 14);
        await using var repo = new TodoRepository(_tempDir);
        var vm = new TodoWorkspaceViewModel(repo, () => null, () => today);
        await vm.InitializeAsync(TodoDeploymentConfig.Official, AuthSnapshot.Guest);

        var listId = await repo.CreateListAsync("缓存测试");
        for (var i = 1; i <= 5; i++)
            await repo.CreateTaskAsync($"小组件任务 {i}", listId: listId, addToMyDay: true, today: today);
        var taggedId = await repo.CreateTaskAsync("关键任务", listId: listId, addToMyDay: true, today: today);
        await repo.UpdateTaskDetailsAsync(taggedId, tags: ["热路径"], today: today);

        var assertedInHandler = false;
        vm.SnapshotReloaded += (_, _) =>
        {
            Assert.Equal("缓存测试", vm.ResolveListTitle(listId));
            Assert.Equal(1, vm.GetTagActiveCount("热路径"));
            Assert.Contains(vm.ActiveTasks, t => t.Id == taggedId);
            assertedInHandler = true;
        };

        await vm.ReloadSnapshotAsync();
        Assert.True(assertedInHandler);

        var (capped, totalCount) = vm.GetWidgetTasksWithTotal(TodoSmartFilter.MyDay, maxCount: 2);
        Assert.Equal(2, capped.Count);
        Assert.Equal(6, totalCount);
    }

    [Fact]
    public async Task WidgetCardPayloadIncludesPartitionTokenAndMatchesKey()
    {
        var today = new DateOnly(2026, 12, 14);
        var partition = new TodoPartitionKey("official", "uid-widget-token");
        await using var repo = new TodoRepository(_tempDir);
        await repo.InitializeAsync(partition);
        await repo.CreateTaskAsync("小组件验证", addToMyDay: true, today: today);

        var snapshot = await repo.LoadSnapshotAsync(today);
        var payload = TodoWidgetCardBuilder.CreatePayload(snapshot, today, "Tester");
        Assert.Equal(partition.PartitionToken, payload.PartitionToken);

        var template = TodoWidgetCardBuilder.BuildAdaptiveCardTemplateJson();
        Assert.Contains("partitionToken", template, StringComparison.Ordinal);

        var dataJson = TodoWidgetCardBuilder.BuildDataJson(payload);
        using var doc = JsonDocument.Parse(dataJson);
        var firstTask = doc.RootElement.GetProperty("tasks")[0];
        Assert.Equal(partition.PartitionToken, firstTask.GetProperty("partitionToken").GetString());
    }

    [Fact]
    public async Task LoadSnapshotMonotonicReadSequenceIncrementsPerRead()
    {
        var today = new DateOnly(2026, 12, 14);
        await using var repo = new TodoRepository(_tempDir);
        await repo.InitializeAsync(new TodoPartitionKey("official", "uid-seq"));

        var snap1 = await repo.LoadSnapshotAsync(today);
        await repo.CreateTaskAsync("顺序验证", today: today);
        var snap2 = await repo.LoadSnapshotAsync(today);

        Assert.True(snap1.LoadSequence > 0);
        Assert.True(snap2.LoadSequence > snap1.LoadSequence);
    }

    [Fact]
    public async Task PartitionGenerationIncrementsAcrossAccountRoundTripABA()
    {
        var today = new DateOnly(2026, 12, 14);
        await using var repo = new TodoRepository(_tempDir);
        var partA = new TodoPartitionKey("official", "uid-a");
        var partB = new TodoPartitionKey("official", "uid-b");

        await repo.InitializeAsync(partA);
        var genA1 = repo.PartitionGeneration;
        var snapA1 = await repo.LoadSnapshotAsync(today);

        await repo.SwitchPartitionAsync(partB);
        var genB = repo.PartitionGeneration;
        Assert.True(genB > genA1);

        await repo.SwitchPartitionAsync(partA);
        var genA2 = repo.PartitionGeneration;
        var snapA2 = await repo.LoadSnapshotAsync(today);

        Assert.True(genA2 > genB);
        Assert.Equal(genA1, snapA1.PartitionGeneration);
        Assert.Equal(genA2, snapA2.PartitionGeneration);
        Assert.NotEqual(snapA1.PartitionGeneration, snapA2.PartitionGeneration);
    }

    [Fact]
    public void ReminderSchedulePlanGroups49SameTimestampOverflowInto48thSlot()
    {
        var now = new DateTimeOffset(2026, 12, 15, 8, 0, 0, TimeSpan.Zero);
        var sameDue = now.AddMinutes(30);
        var tasks = new List<TodoTaskItem>();

        TodoTaskItem MakeTask(string id, DateTimeOffset fireAt) =>
            new(
                id,
                new TodoTaskValue
                {
                    Title = $"Title {id}",
                    Status = TodoStatus.NotStarted,
                    IsReminderOn = true,
                    ReminderDateTime = new TodoDateTime
                    {
                        DateTime = fireAt.UtcDateTime.ToString("O"),
                        TimeZone = "UTC",
                    },
                },
                1,
                "2026-12-15T08:00:00Z");

        tasks.Add(MakeTask("imminent-01", now.AddSeconds(1)));
        for (var i = 1; i <= 49; i++)
            tasks.Add(MakeTask($"due-{i:00}", sameDue));

        var plan = TodoReminderSelection.BuildSchedulePlan(tasks, now);
        Assert.Contains("imminent-01", plan.ActiveReminderTaskIds);
        Assert.Equal(48, plan.Entries.Count);
        Assert.False(plan.Entries[46].IsGroupedSummary);
        Assert.True(plan.Entries[47].IsGroupedSummary);
        Assert.Equal(TodoReminderSelection.OverflowGroupTaskId, plan.Entries[47].TaskId);
        Assert.Contains("2", plan.Entries[47].Title);
        Assert.Null(plan.NextOverflowRefillUtc);
    }

    [Fact]
    public void ReminderSchedulePlanPreservesImminentGroupAndCoalescesOverflowWithinSafetyWindow()
    {
        var baseTime = new DateTimeOffset(2026, 12, 15, 9, 0, 0, TimeSpan.Zero);

        static TodoTaskItem MakeTask(string id, DateTimeOffset fireAt) =>
            new(
                id,
                new TodoTaskValue
                {
                    Title = $"Title {id}",
                    Status = TodoStatus.NotStarted,
                    IsReminderOn = true,
                    ReminderDateTime = new TodoDateTime
                    {
                        DateTime = fireAt.UtcDateTime.ToString("O"),
                        TimeZone = "UTC",
                    },
                },
                1,
                "2026-12-15T08:00:00Z");

        // 1. 49 reminders due at T, refreshed at T - 1s -> ActiveReminderTaskIds includes OverflowGroupTaskId.
        var simultaneous = Enumerable.Range(1, 49)
            .Select(i => MakeTask($"sim-{i:00}", baseTime))
            .ToList();
        var imminentPlan = TodoReminderSelection.BuildSchedulePlan(simultaneous, baseTime.AddSeconds(-1));
        Assert.Contains(TodoReminderSelection.OverflowGroupTaskId, imminentPlan.ActiveReminderTaskIds);

        // 2. 48 due at T and #49 due at T + 4s -> #48 and #49 grouped into slot 48 so none are missed on T+3s refill.
        var nearWindow = Enumerable.Range(1, 48)
            .Select(i => MakeTask($"t0-{i:00}", baseTime))
            .Append(MakeTask("t4-49", baseTime.AddSeconds(4)))
            .ToList();
        var groupedWindowPlan = TodoReminderSelection.BuildSchedulePlan(nearWindow, baseTime.AddMinutes(-5));
        Assert.Equal(48, groupedWindowPlan.Entries.Count);
        Assert.True(groupedWindowPlan.Entries[47].IsGroupedSummary);
        Assert.Contains("2", groupedWindowPlan.Entries[47].Title);
        Assert.Null(groupedWindowPlan.NextOverflowRefillUtc);

        // 3. Adding #50 at T + 15s (outside 10s safety window) triggers refill at T and later schedules #50 cleanly.
        nearWindow.Add(MakeTask("t15-50", baseTime.AddSeconds(15)));
        var refillPlan = TodoReminderSelection.BuildSchedulePlan(nearWindow, baseTime.AddMinutes(-5));
        Assert.True(refillPlan.Entries[47].IsGroupedSummary);
        Assert.Contains("2", refillPlan.Entries[47].Title);
        Assert.Equal(baseTime, refillPlan.NextOverflowRefillUtc);

        var afterRefill = TodoReminderSelection.BuildSchedulePlan(nearWindow, baseTime.AddSeconds(3));
        Assert.Single(afterRefill.Entries);
        Assert.Equal("t15-50", afterRefill.Entries[0].TaskId);
    }

    [Fact]
    public async Task GuestSnapshotOrderingAssignsNonZeroGenerationAcrossRoundTrip()
    {
        var today = new DateOnly(2026, 12, 14);
        await using var repo = new TodoRepository(_tempDir);

        await repo.InitializeAsync(TodoPartitionKey.Guest());
        var guestGen1 = repo.PartitionGeneration;
        var guestSnap1 = await repo.LoadSnapshotAsync(today);
        Assert.True(guestGen1 > 0);
        Assert.Equal(guestGen1, guestSnap1.PartitionGeneration);

        await repo.SwitchPartitionAsync(new TodoPartitionKey("official", "uid-roundtrip"));
        await repo.SwitchPartitionAsync(TodoPartitionKey.Guest());

        var guestGen2 = repo.PartitionGeneration;
        var guestSnap2 = await repo.LoadSnapshotAsync(today);
        Assert.True(guestGen2 > guestGen1);
        Assert.Equal(guestGen2, guestSnap2.PartitionGeneration);
    }

    [Fact]
    public void ToastReconciliationPreservesGroupedReminderAtTAndReplacesRescheduledImminentTask()
    {
        var baseTime = new DateTimeOffset(2026, 12, 15, 10, 0, 0, TimeSpan.Zero);

        static TodoTaskItem MakeTask(string id, DateTimeOffset fireAt) =>
            new(
                id,
                new TodoTaskValue
                {
                    Title = $"Task {id}",
                    Status = TodoStatus.NotStarted,
                    IsReminderOn = true,
                    ReminderDateTime = new TodoDateTime
                    {
                        DateTime = fireAt.UtcDateTime.ToString("O"),
                        TimeZone = "UTC",
                    },
                },
                1,
                "2026-12-15T09:00:00Z");

        // 1. 47 earlier reminders + t-48 at T + t-49 at T + 8s -> initially groups t-48 and t-49 at T.
        var tasks = Enumerable.Range(1, 47)
            .Select(i => MakeTask($"early-{i:00}", baseTime.AddSeconds(-20)))
            .Append(MakeTask("t-48", baseTime))
            .Append(MakeTask("t-49", baseTime.AddSeconds(8)))
            .ToList();

        var initialPlan = TodoReminderSelection.BuildSchedulePlan(tasks, baseTime.AddSeconds(-30));
        var groupedEntry = Assert.Single(initialPlan.Entries, e => e.IsGroupedSummary);
        var groupedTag = TodoReminderSelection.BuildNotificationTag(groupedEntry);
        Assert.Equal(baseTime, groupedEntry.FireAtUtc);
        Assert.NotNull(groupedEntry.CoveredTaskIds);
        Assert.Equal(["t-48", "t-49"], groupedEntry.CoveredTaskIds!);

        // Refresh at T - 1s: planner returns only t-49 (T + 8s), but existing grouped toast at T must stay!
        var refreshNow = baseTime.AddSeconds(-1);
        var refreshPlan = TodoReminderSelection.BuildSchedulePlan(tasks, refreshNow);
        var singleDesired = Assert.Single(refreshPlan.Entries);
        Assert.Equal("t-49", singleDesired.TaskId);

        var desiredInfos = refreshPlan.Entries
            .Select(e => new DesiredScheduledToastInfo(e, TodoReminderSelection.BuildNotificationTag(e), $"<toast id=\"{e.TaskId}\" />"))
            .ToArray();
        var existingGroupedWithCoverage = new ExistingScheduledToastInfo(
            groupedTag,
            TodoReminderSelection.OverflowGroupTaskId,
            IsGroupedSummary: true,
            baseTime,
            "acct-1",
            "<toast grouped />",
            groupedEntry.CoveredTaskIds);

        var knownCoverageResult = TodoReminderSelection.ComputeToastReconciliation(
            [existingGroupedWithCoverage],
            desiredInfos,
            "acct-1",
            refreshNow,
            refreshPlan.ActiveReminderFireTimesUtc);
        Assert.Contains(groupedTag, knownCoverageResult.PreservedTags);
        Assert.DoesNotContain(groupedTag, knownCoverageResult.TagsToRemove);
        Assert.Single(knownCoverageResult.EntriesToAdd);

        // Post-restart fallback (in-memory CoveredTaskIds unavailable): still preserves grouped toast covering active t-48 at T.
        var existingGroupedRestarted = existingGroupedWithCoverage with { CoveredTaskIds = null };
        var restartFallbackResult = TodoReminderSelection.ComputeToastReconciliation(
            [existingGroupedRestarted],
            desiredInfos,
            "acct-1",
            refreshNow,
            refreshPlan.ActiveReminderFireTimesUtc);
        Assert.Contains(groupedTag, restartFallbackResult.PreservedTags);
        Assert.DoesNotContain(groupedTag, restartFallbackResult.TagsToRemove);

        // When t-48 is moved to tomorrow before T fires, the grouped toast at T is no longer needed and is removed.
        var tasksAfterMove = Enumerable.Range(1, 47)
            .Select(i => MakeTask($"early-{i:00}", baseTime.AddSeconds(-20)))
            .Append(MakeTask("t-48", baseTime.AddDays(1)))
            .Append(MakeTask("t-49", baseTime.AddSeconds(8)))
            .ToList();
        var movedGroupPlan = TodoReminderSelection.BuildSchedulePlan(tasksAfterMove, refreshNow);
        var movedGroupDesired = movedGroupPlan.Entries
            .Select(e => new DesiredScheduledToastInfo(e, TodoReminderSelection.BuildNotificationTag(e), $"<toast id=\"{e.TaskId}\" />"))
            .ToArray();
        var removeGroupedResult = TodoReminderSelection.ComputeToastReconciliation(
            [existingGroupedWithCoverage],
            movedGroupDesired,
            "acct-1",
            refreshNow,
            movedGroupPlan.ActiveReminderFireTimesUtc);
        Assert.Contains(groupedTag, removeGroupedResult.TagsToRemove);
        Assert.DoesNotContain(groupedTag, removeGroupedResult.PreservedTags);

        // 2. Single imminent task moved from T to tomorrow: remove old toast at T and add tomorrow's toast.
        var singleTag = TodoReminderSelection.BuildTaskTag("single-1");
        var movedSinglePlan = TodoReminderSelection.BuildSchedulePlan([MakeTask("single-1", baseTime.AddDays(1))], refreshNow);
        var movedSingleDesired = movedSinglePlan.Entries
            .Select(e => new DesiredScheduledToastInfo(e, TodoReminderSelection.BuildNotificationTag(e), "<toast tomorrow />"))
            .ToArray();
        var existingSingleImminent = new ExistingScheduledToastInfo(
            singleTag,
            "single-1",
            IsGroupedSummary: false,
            baseTime,
            "acct-1",
            "<toast today />");

        var replacedSingleResult = TodoReminderSelection.ComputeToastReconciliation(
            [existingSingleImminent],
            movedSingleDesired,
            "acct-1",
            refreshNow,
            movedSinglePlan.ActiveReminderFireTimesUtc);
        Assert.Contains(singleTag, replacedSingleResult.TagsToRemove);
        Assert.DoesNotContain(singleTag, replacedSingleResult.PreservedTags);
        Assert.Single(replacedSingleResult.EntriesToAdd);
        Assert.Equal(baseTime.AddDays(1), replacedSingleResult.EntriesToAdd[0].Entry.FireAtUtc);

        // 3. Unchanged imminent task due at T stays preserved when refreshed at T - 1s.
        var unchangedSinglePlan = TodoReminderSelection.BuildSchedulePlan([MakeTask("single-1", baseTime)], refreshNow);
        Assert.Empty(unchangedSinglePlan.Entries);
        var preservedSingleResult = TodoReminderSelection.ComputeToastReconciliation(
            [existingSingleImminent],
            [],
            "acct-1",
            refreshNow,
            unchangedSinglePlan.ActiveReminderFireTimesUtc);
        Assert.Contains(singleTag, preservedSingleResult.PreservedTags);
        Assert.Empty(preservedSingleResult.TagsToRemove);
    }

    [Fact]
    public void SharedListCacheOrderTrackerInvalidatesInFlightSnapshotsOnRevocationAndBlocksCacheReads()
    {
        var tracker = new SharedListCacheOrderTracker();
        const string key = "official::uid-1::list-1";

        // 1. Overlapping requests 1 and 2 -> denial on 1 sets barrier > 2,
        // blocking cache reads, invalidating request 2, and rejecting 2's delayed save.
        var req1 = tracker.NextSequence();
        var req2 = tracker.NextSequence();
        Assert.False(tracker.IsCacheReadBlocked(key));

        var revoked = tracker.TryRevoke(key, req1, out var barrier1);
        Assert.True(revoked);
        Assert.True(barrier1 > req2);
        Assert.True(tracker.IsCacheReadBlocked(key));
        Assert.True(tracker.ShouldDeleteDiskCache(key, barrier1));
        Assert.True(tracker.IsRequestInvalidatedByRevocation(key, req2));
        Assert.False(tracker.CanBeginSave(key, req2, nextRevision: 10, allowRestoreFromRevoked: true));
        Assert.False(tracker.TryCommitSave(key, req2, nextRevision: 10, allowRestoreFromRevoked: true));

        // 2. Delayed partial tag edit (even with higher sequence) cannot restore revoked state.
        var tagEditSeq = tracker.NextSequence();
        Assert.False(tracker.CanBeginSave(key, tagEditSeq, nextRevision: 11, allowRestoreFromRevoked: false));
        Assert.False(tracker.TryCommitSave(key, tagEditSeq, nextRevision: 11, allowRestoreFromRevoked: false));
        Assert.True(tracker.IsCacheReadBlocked(key));

        // 3. Stale pre-barrier denial (seq <= barrier1) does not bump barrier or invalidate a post-barrier snapshot.
        var postBarrierReq = tracker.NextSequence();
        Assert.False(tracker.IsRequestInvalidatedByRevocation(key, postBarrierReq));
        var staleRevokeAfterBarrier = tracker.TryRevoke(key, req2, out var sameBarrier);
        Assert.False(staleRevokeAfterBarrier);
        Assert.Equal(barrier1, sameBarrier);
        Assert.False(tracker.IsRequestInvalidatedByRevocation(key, postBarrierReq));

        // 4. Fresh post-denial snapshot (seq > barrier1) skips cache reads while blocked, then restores state on commit.
        Assert.True(tracker.IsCacheReadBlocked(key));
        Assert.True(tracker.CanBeginSave(key, postBarrierReq, nextRevision: 12, allowRestoreFromRevoked: true));
        Assert.True(tracker.TryCommitSave(key, postBarrierReq, nextRevision: 12, allowRestoreFromRevoked: true));
        Assert.False(tracker.IsCacheReadBlocked(key));
        Assert.False(tracker.ShouldDeleteDiskCache(key, barrier1));

        // 5. Stale pre-reinvite denial arriving after restoration is rejected by TryRevoke.
        Assert.False(tracker.TryRevoke(key, req2, out _));
        Assert.False(tracker.IsCacheReadBlocked(key));

        // 6. An in-flight save whose CanBeginSave passed before revocation is rejected at TryCommitSave,
        // while disk purge for the revocation barrier stays armed.
        var inFlightSaveReq = tracker.NextSequence();
        Assert.True(tracker.CanBeginSave(key, inFlightSaveReq, nextRevision: 13, allowRestoreFromRevoked: true));
        var concurrentDenialReq = tracker.NextSequence();
        Assert.True(tracker.TryRevoke(key, concurrentDenialReq, out var barrier2));
        Assert.True(barrier2 > inFlightSaveReq);
        Assert.False(tracker.TryCommitSave(key, inFlightSaveReq, nextRevision: 13, allowRestoreFromRevoked: true));
        Assert.True(tracker.IsCacheReadBlocked(key));
        Assert.True(tracker.ShouldDeleteDiskCache(key, barrier2));
    }

    [Fact]
    public void SharedListCacheOrderTrackerAcceptsDenialAfterOverlappingSnapshotAndFiltersSidebarIndex()
    {
        var tracker = new SharedListCacheOrderTracker();
        const string key = "official::uid-1::list-1";

        // 1. Overlapping requests 1 and 2 where request 2 commits its snapshot FIRST
        // (before removal), then request 1 arrives with `not_a_member`.
        var req1 = tracker.NextSequence();
        var req2 = tracker.NextSequence();

        Assert.True(tracker.CanBeginSave(key, req2, nextRevision: 5, allowRestoreFromRevoked: true));
        Assert.True(tracker.TryCommitSave(key, req2, nextRevision: 5, allowRestoreFromRevoked: true));
        Assert.False(tracker.IsCacheReadBlocked(key));

        // Request 1 was not covered by any prior revocation barrier, so its denial MUST be accepted,
        // blocking cached reads and setting a barrier strictly after req2.
        Assert.True(tracker.TryRevoke(key, req1, out var barrier));
        Assert.True(barrier > req2);
        Assert.True(tracker.IsCacheReadBlocked(key));
        Assert.True(tracker.ShouldDeleteDiskCache(key, barrier));
        Assert.True(tracker.IsRequestInvalidatedByRevocation(key, req2));

        // Pre-barrier retry cannot un-revoke or rewrite cache.
        Assert.False(tracker.CanBeginSave(key, req2, nextRevision: 6, allowRestoreFromRevoked: true));
        Assert.False(tracker.TryCommitSave(key, req2, nextRevision: 6, allowRestoreFromRevoked: true));

        // 2. Sidebar index filtering: an in-flight index started before the denial (<= barrier)
        // is invalidated, whereas a fresh post-denial index (> barrier) is allowed while
        // snapshot cache reads stay blocked until a fresh snapshot commits.
        Assert.True(tracker.IsRequestInvalidatedByRevocation(key, req2));
        var postDenialIndex = tracker.NextSequence();
        Assert.True(postDenialIndex > barrier);
        Assert.False(tracker.IsRequestInvalidatedByRevocation(key, postDenialIndex));
        Assert.True(tracker.IsCacheReadBlocked(key));

        // 3. Only a fresh snapshot started strictly after the denial barrier restores access.
        var freshSnapshot = tracker.NextSequence();
        Assert.True(freshSnapshot > barrier);
        Assert.True(tracker.CanBeginSave(key, freshSnapshot, nextRevision: 6, allowRestoreFromRevoked: true));
        Assert.True(tracker.TryCommitSave(key, freshSnapshot, nextRevision: 6, allowRestoreFromRevoked: true));
        Assert.False(tracker.IsCacheReadBlocked(key));
        Assert.False(tracker.ShouldDeleteDiskCache(key, barrier));
    }

    [Fact]
    public async Task FailedSharedCachePurgeRetainsRevocationAcrossWorkspaceResetAndOfflineReopen()
    {
        var cacheRoot = Path.Combine(_tempDir, "shared-cache");
        const string deploymentKey = "official";
        const string subject = "uid-1";
        const string listId = "list-1";
        var cacheKey = $"{deploymentKey}::{subject}::{listId}";

        var summary = new SharedListSummary
        {
            Id = listId,
            Title = "Shared Secret",
            Role = "member",
            ListRevision = "1",
            MemberCount = 2,
            CreatedAt = "2026-12-15T00:00:00Z",
            UpdatedAt = "2026-12-15T00:00:00Z",
        };
        var snapshot = new SharedListSnapshot
        {
            List = new SharedListHeader
            {
                Id = listId,
                Title = "Shared Secret",
                OwnerUid = "owner-1",
                Role = "member",
                ListRevision = "1",
                MembershipInstanceId = "m-1",
                CreatedAt = "2026-12-15T00:00:00Z",
                UpdatedAt = "2026-12-15T00:00:00Z",
            },
            Tasks =
            [
                new SharedTaskRecord
                {
                    Id = "task-secret",
                    Version = 1,
                    Value = new SharedTaskValue { Title = "Secret task", Status = TodoStatus.NotStarted },
                    CreatedByUid = "owner-1",
                    UpdatedByUid = "owner-1",
                    CreatedAt = "2026-12-15T00:00:00Z",
                    UpdatedAt = "2026-12-15T00:00:00Z",
                },
            ],
        };

        var store1 = new SharedListsStore(deploymentKey, subject, cacheRoot);
        await store1.SaveListsAsync([summary]);
        await store1.SaveSnapshotAsync(listId, snapshot, "\"rev-1\"");

        // 1. Revoke list-1, persist durable marker, and simulate a failed SQLite purge (e.g., disposed/locked store).
        var tracker = new SharedListCacheOrderTracker();
        var req = tracker.NextSequence();
        Assert.True(tracker.TryRevoke(cacheKey, req, out var barrier));
        store1.MarkListRevoked(listId);
        await store1.DisposeAsync();

        await Assert.ThrowsAsync<ObjectDisposedException>(() => store1.DeleteListCacheAsync(listId));
        Assert.True(File.Exists(store1.RevokedMarkerPath));

        // 2. Same-deployment workspace reset keeps outstanding revocation block & cleanup intent.
        tracker.ResetNonRevokedEntries();
        Assert.True(tracker.IsCacheReadBlocked(cacheKey));
        Assert.True(tracker.ShouldDeleteDiskCache(cacheKey, barrier));

        // 3. Reopen offline while the SQLite file cannot be modified: old snapshot and summary stay blocked
        // and the durable revocation marker remains on disk.
        File.SetAttributes(store1.DatabasePath, FileAttributes.ReadOnly);
        try
        {
            await using var store2 = new SharedListsStore(deploymentKey, subject, cacheRoot);
            var (snapReadOnly, etagReadOnly) = await store2.GetSnapshotAsync(listId);
            Assert.Null(snapReadOnly);
            Assert.Null(etagReadOnly);

            var listsReadOnly = await store2.GetCachedListsAsync();
            Assert.DoesNotContain(listsReadOnly, l => l.Id == listId);
            Assert.True(File.Exists(store2.RevokedMarkerPath));
        }
        finally
        {
            File.SetAttributes(store1.DatabasePath, FileAttributes.Normal);
            // SQLite can create WAL sidecars with the read-only database's permissions
            // on Unix. Restore the entire test database before simulating writable access.
            foreach (var suffix in new[] { "-wal", "-shm" })
            {
                var sidecar = store1.DatabasePath + suffix;
                if (File.Exists(sidecar))
                    File.SetAttributes(sidecar, FileAttributes.Normal);
            }
        }

        // 4. Reopen offline once SQLite is writable again: opportunistic purge cleans SQLite rows & clears marker,
        // and neither cached lists nor cached snapshot expose the revoked list.
        await using var store3 = new SharedListsStore(deploymentKey, subject, cacheRoot);
        var listsAfterCleanup = await store3.GetCachedListsAsync();
        Assert.Empty(listsAfterCleanup);
        var (snapAfterCleanup, etagAfterCleanup) = await store3.GetSnapshotAsync(listId);
        Assert.Null(snapAfterCleanup);
        Assert.Null(etagAfterCleanup);
        Assert.False(File.Exists(store3.RevokedMarkerPath));
    }

    [Fact]
    public async Task InactivePartitionDenialRecordsRevocationAndPurgesOfflineReopen()
    {
        var cacheRoot = Path.Combine(_tempDir, "shared-cache-inactive");
        const string deployment = "official";
        const string accountA = "uid-a";
        const string accountB = "uid-b";
        const string listId = "list-shared-a";
        var keyA = $"{deployment}::{accountA}::{listId}";

        var summaryA = new SharedListSummary
        {
            Id = listId,
            Title = "Account A List",
            Role = "member",
            ListRevision = "2",
            MemberCount = 2,
            CreatedAt = "2026-12-15T00:00:00Z",
            UpdatedAt = "2026-12-15T00:00:00Z",
        };
        var snapshotA = new SharedListSnapshot
        {
            List = new SharedListHeader
            {
                Id = listId,
                Title = "Account A List",
                OwnerUid = "owner-1",
                Role = "member",
                ListRevision = "2",
                MembershipInstanceId = "m-a",
                CreatedAt = "2026-12-15T00:00:00Z",
                UpdatedAt = "2026-12-15T00:00:00Z",
            },
        };

        var storeA = new SharedListsStore(deployment, accountA, cacheRoot);
        await storeA.SaveListsAsync([summaryA]);
        await storeA.SaveSnapshotAsync(listId, snapshotA, "\"rev-2\"");

        var tracker = new SharedListCacheOrderTracker();
        var reqA = tracker.NextSequence();

        // Simulate switching from account A to account B (disposing A's store).
        await storeA.DisposeAsync();
        await using var storeB = new SharedListsStore(deployment, accountB, cacheRoot);
        var summaryB = summaryA with { Id = "list-b", Title = "Account B List" };
        await storeB.SaveListsAsync([summaryB]);
        tracker.ResetNonRevokedEntries();

        // A's delayed HTTP request returns `not_a_member` after B became active.
        Assert.True(tracker.TryRevoke(keyA, reqA, out var barrierA));
        Assert.True(storeA.TryMarkListRevoked(listId, out _));
        Assert.True(tracker.IsCacheReadBlocked(keyA));
        Assert.Contains((listId, barrierA), tracker.GetPendingDiskPurgesForAccount(deployment, accountA));

        // Background cleanup for inactive partition A opens a fresh partition store and purges A's DB.
        await using (var purgeStoreA = new SharedListsStore(deployment, accountA, cacheRoot))
        {
            await purgeStoreA.DeleteListCacheAsync(listId);
            tracker.MarkDiskPurgeCompleted(keyA, barrierA);
        }

        Assert.Empty(tracker.GetPendingDiskPurgesForAccount(deployment, accountA));
        Assert.Single(await storeB.GetCachedListsAsync());

        // Switching back to A offline never exposes A's revoked list or snapshot.
        tracker.ResetNonRevokedEntries();
        Assert.True(tracker.IsCacheReadBlocked(keyA));
        await using var reopenedA = new SharedListsStore(deployment, accountA, cacheRoot);
        Assert.Empty(await reopenedA.GetCachedListsAsync());
        Assert.Equal((null, null), await reopenedA.GetSnapshotAsync(listId));
    }

    [Fact]
    public async Task UnreadableOrMalformedMarkerFailsClosedAndRetriesOnSameStoreInstance()
    {
        var cacheRoot = Path.Combine(_tempDir, "shared-cache-unreadable");
        const string deployment = "official";
        const string subject = "uid-1";
        var cacheDir = cacheRoot;
        Directory.CreateDirectory(cacheDir);

        var summary1 = new SharedListSummary
        {
            Id = "list-1",
            Title = "Allowed List",
            Role = "member",
            ListRevision = "1",
            MemberCount = 2,
            CreatedAt = "2026-12-15T00:00:00Z",
            UpdatedAt = "2026-12-15T00:00:00Z",
        };
        var summary2 = summary1 with { Id = "list-2", Title = "Revoked List" };
        var snap1 = new SharedListSnapshot
        {
            List = new SharedListHeader
            {
                Id = "list-1",
                Title = "Allowed List",
                OwnerUid = "owner-1",
                Role = "member",
                ListRevision = "1",
                MembershipInstanceId = "m-1",
                CreatedAt = "2026-12-15T00:00:00Z",
                UpdatedAt = "2026-12-15T00:00:00Z",
            },
        };

        string markerPath;
        await using (var seed = new SharedListsStore(deployment, subject, cacheRoot))
        {
            await seed.SaveListsAsync([summary1, summary2]);
            await seed.SaveSnapshotAsync("list-1", snap1, "\"1\"");
            markerPath = seed.RevokedMarkerPath;
        }

        // Write malformed JSON to marker file: store must fail closed and NOT cache an empty revocation set.
        await File.WriteAllTextAsync(markerPath, "{not-valid-json");

        await using var store = new SharedListsStore(deployment, subject, cacheRoot);
        Assert.True(store.IsListRevokedMarked("list-1"));
        Assert.Empty(await store.GetCachedListsAsync());
        Assert.Equal((null, null), await store.GetSnapshotAsync("list-1"));

        // Replace with valid marker for list-2 while holding a transient FileShare.None lock, then release it.
        await File.WriteAllTextAsync(markerPath, """["list-2"]""");
        using (new FileStream(markerPath, FileMode.Open, FileAccess.ReadWrite, FileShare.None))
        {
            Assert.True(store.IsListRevokedMarked("list-1"));
            Assert.Empty(await store.GetCachedListsAsync());
            Assert.Equal((null, null), await store.GetSnapshotAsync("list-1"));
        }

        // On the exact same store instance, retrying after lock clears now reads ["list-2"] accurately.
        Assert.False(store.IsListRevokedMarked("list-1"));
        var lists = await store.GetCachedListsAsync();
        var surviving = Assert.Single(lists);
        Assert.Equal("list-1", surviving.Id);
        var (loadedSnap, loadedEtag) = await store.GetSnapshotAsync("list-1");
        Assert.NotNull(loadedSnap);
        Assert.Equal("\"1\"", loadedEtag);
    }

    [Fact]
    public async Task MarkerWriteFailureDoesNotBlockSqlitePurgeAndDualFailureRetainsRetry()
    {
        var cacheRoot = Path.Combine(_tempDir, "shared-cache-marker-write-fail");
        const string deployment = "official";
        const string subject = "uid-1";
        const string listId = "list-1";
        var cacheKey = $"{deployment}::{subject}::{listId}";

        var summary = new SharedListSummary
        {
            Id = listId,
            Title = "Shared List",
            Role = "member",
            ListRevision = "1",
            MemberCount = 2,
            CreatedAt = "2026-12-15T00:00:00Z",
            UpdatedAt = "2026-12-15T00:00:00Z",
        };
        var snap = new SharedListSnapshot
        {
            List = new SharedListHeader
            {
                Id = listId,
                Title = "Shared List",
                OwnerUid = "owner-1",
                Role = "member",
                ListRevision = "1",
                MembershipInstanceId = "m-1",
                CreatedAt = "2026-12-15T00:00:00Z",
                UpdatedAt = "2026-12-15T00:00:00Z",
            },
        };

        // 1. Sidecar marker path unwritable (occupied by a directory), while SQLite IS writable:
        // DeleteListCacheAsync must still purge the SQLite rows cleanly.
        string markerPath;
        await using (var store1 = new SharedListsStore(deployment, subject, cacheRoot))
        {
            await store1.SaveListsAsync([summary]);
            await store1.SaveSnapshotAsync(listId, snap, "\"1\"");
            markerPath = store1.RevokedMarkerPath;

            Directory.CreateDirectory(markerPath);
            Assert.False(store1.TryMarkListRevoked(listId, out _));
            await store1.DeleteListCacheAsync(listId);
        }

        Directory.Delete(markerPath);
        await using (var checkAfterSqlPurge = new SharedListsStore(deployment, subject, cacheRoot))
        {
            Assert.Empty(await checkAfterSqlPurge.GetCachedListsAsync());
            Assert.Equal((null, null), await checkAfterSqlPurge.GetSnapshotAsync(listId));
        }

        // 2. Dual failure (sidecar unwritable AND SQLite purge fails): pending purge stays armed across resets.
        var store2 = new SharedListsStore(deployment, subject, cacheRoot);
        await store2.SaveListsAsync([summary]);
        await store2.SaveSnapshotAsync(listId, snap, "\"1\"");
        Directory.CreateDirectory(markerPath);

        var tracker = new SharedListCacheOrderTracker();
        var req = tracker.NextSequence();
        Assert.True(tracker.TryRevoke(cacheKey, req, out var barrier));
        Assert.False(store2.TryMarkListRevoked(listId, out _));
        await store2.DisposeAsync();
        await Assert.ThrowsAsync<ObjectDisposedException>(() => store2.DeleteListCacheAsync(listId));

        tracker.ResetNonRevokedEntries();
        Assert.True(tracker.IsCacheReadBlocked(cacheKey));
        Assert.Contains((listId, barrier), tracker.GetPendingDiskPurgesForAccount(deployment, subject));

        Directory.Delete(markerPath);
        await using var retryStore = new SharedListsStore(deployment, subject, cacheRoot);
        await retryStore.DeleteListCacheAsync(listId);
        tracker.MarkDiskPurgeCompleted(cacheKey, barrier);

        Assert.Empty(tracker.GetPendingDiskPurgesForAccount(deployment, subject));
        Assert.Empty(await retryStore.GetCachedListsAsync());
        Assert.Equal((null, null), await retryStore.GetSnapshotAsync(listId));
    }

    [Fact]
    public async Task TwoSharedStoresForSamePartitionPreserveIndependentMarkersAndPartitionIdentity()
    {
        var cacheRoot = Path.Combine(_tempDir, "shared-cache-two-stores");
        const string deployment = "official";
        const string subject = "uid-1";

        var listX = new SharedListSummary
        {
            Id = "list-x",
            Title = "List X",
            Role = "member",
            ListRevision = "1",
            MemberCount = 2,
            CreatedAt = "2026-12-15T00:00:00Z",
            UpdatedAt = "2026-12-15T00:00:00Z",
        };
        var listY = listX with { Id = "list-y", Title = "List Y" };
        var snapX = new SharedListSnapshot
        {
            List = new SharedListHeader
            {
                Id = "list-x",
                Title = "List X",
                OwnerUid = "owner-1",
                Role = "member",
                ListRevision = "1",
                MembershipInstanceId = "mx",
                CreatedAt = "2026-12-15T00:00:00Z",
                UpdatedAt = "2026-12-15T00:00:00Z",
            },
        };
        var snapY = new SharedListSnapshot
        {
            List = snapX.List with { Id = "list-y", Title = "List Y", MembershipInstanceId = "my" },
        };

        await using var storeOld = new SharedListsStore(deployment, subject, cacheRoot);
        Assert.True(storeOld.MatchesPartition(deployment, subject));
        Assert.False(storeOld.MatchesPartition(deployment, "uid-2"));
        Assert.False(storeOld.MatchesPartition("selfhosted", subject));

        await storeOld.SaveListsAsync([listX, listY]);
        await storeOld.SaveSnapshotAsync("list-x", snapX, "\"1\"");
        await storeOld.SaveSnapshotAsync("list-y", snapY, "\"1\"");

        await using var storeNew = new SharedListsStore(deployment, subject, cacheRoot);

        // storeNew marks list-y revoked (e.g., failed SQLite purge for Y), then an older storeOld marks list-x.
        Assert.True(storeNew.TryMarkListRevoked("list-y", out _));
        Assert.True(storeOld.TryMarkListRevoked("list-x", out _));

        Assert.True(storeOld.IsListRevokedMarked("list-x"));
        Assert.True(storeOld.IsListRevokedMarked("list-y"));
        Assert.True(storeNew.IsListRevokedMarked("list-x"));
        Assert.True(storeNew.IsListRevokedMarked("list-y"));

        // Succeeding DeleteListCacheAsync on storeOld for list-x must NOT clear list-y's marker.
        await storeOld.DeleteListCacheAsync("list-x");
        Assert.False(storeOld.IsListRevokedMarked("list-x"));
        Assert.True(storeNew.IsListRevokedMarked("list-y"));
        Assert.True(File.Exists(storeNew.RevokedMarkerPath));
        var persistedIds = JsonSerializer.Deserialize<string[]>(await File.ReadAllTextAsync(storeNew.RevokedMarkerPath));
        Assert.NotNull(persistedIds);
        Assert.Equal(["list-y"], persistedIds!);

        // Verify list-y stays blocked across offline reopen while SQLite cannot be modified.
        await storeOld.DisposeAsync();
        await storeNew.DisposeAsync();
        File.SetAttributes(storeOld.DatabasePath, FileAttributes.ReadOnly);
        try
        {
            await using var reopenedReadOnly = new SharedListsStore(deployment, subject, cacheRoot);
            Assert.Equal((null, null), await reopenedReadOnly.GetSnapshotAsync("list-y"));
            Assert.Empty(await reopenedReadOnly.GetCachedListsAsync());
            Assert.True(File.Exists(reopenedReadOnly.RevokedMarkerPath));
        }
        finally
        {
            File.SetAttributes(storeOld.DatabasePath, FileAttributes.Normal);
        }
    }

    [Fact]
    public async Task MarkerAccessErrorWhenFileExistsIsFalseFailsClosedAndRetries()
    {
        var cacheRoot = Path.Combine(_tempDir, "shared-cache-access-error");
        const string deployment = "official";
        const string subject = "uid-1";

        var list1 = new SharedListSummary
        {
            Id = "list-1",
            Title = "Allowed List",
            Role = "member",
            ListRevision = "1",
            MemberCount = 2,
            CreatedAt = "2026-12-15T00:00:00Z",
            UpdatedAt = "2026-12-15T00:00:00Z",
        };
        var snap1 = new SharedListSnapshot
        {
            List = new SharedListHeader
            {
                Id = "list-1",
                Title = "Allowed List",
                OwnerUid = "owner-1",
                Role = "member",
                ListRevision = "1",
                MembershipInstanceId = "m1",
                CreatedAt = "2026-12-15T00:00:00Z",
                UpdatedAt = "2026-12-15T00:00:00Z",
            },
        };

        string markerPath;
        await using (var seed = new SharedListsStore(deployment, subject, cacheRoot))
        {
            await seed.SaveListsAsync([list1]);
            await seed.SaveSnapshotAsync("list-1", snap1, "\"1\"");
            markerPath = seed.RevokedMarkerPath;
        }

        // Occupying markerPath with a directory makes File.Exists(markerPath) == false while direct open throws UnauthorizedAccessException.
        Directory.CreateDirectory(markerPath);
        Assert.False(File.Exists(markerPath));

        await using var store = new SharedListsStore(deployment, subject, cacheRoot);
        Assert.True(store.IsListRevokedMarked("list-1"));
        Assert.Empty(await store.GetCachedListsAsync());
        Assert.Equal((null, null), await store.GetSnapshotAsync("list-1"));

        // Once the directory obstacle disappears, the SAME store instance retries and sees true FileNotFoundException (absent => empty).
        Directory.Delete(markerPath);
        Assert.False(store.IsListRevokedMarked("list-1"));
        var visible = await store.GetCachedListsAsync();
        Assert.Single(visible, l => l.Id == "list-1");
        var (loadedSnap, _) = await store.GetSnapshotAsync("list-1");
        Assert.NotNull(loadedSnap);
    }

    [Fact]
    public void MultiReminderSelectionGeneratesUniqueTagsWithinLimit()
    {
        var now = new DateTimeOffset(2027, 1, 14, 1, 0, 0, TimeSpan.Zero);
        var task = new TodoTaskItem(
            "11111111-1111-4111-8111-111111111111",
            new TodoTaskValue
            {
                Title = "吃药",
                Status = TodoStatus.NotStarted,
                IsReminderOn = true,
                ReminderDateTime = new TodoDateTime { DateTime = "2027-01-14T04:30:00Z", TimeZone = "UTC" },
                AdditionalReminders =
                [
                    new TodoReminderEntry { Id = "rem-eve", DateTime = "2027-01-14T10:30:00Z", TimeZone = "UTC" },
                ],
            },
            1,
            "2027-01-14T00:00:00Z");

        var upcoming = TodoReminderSelection.SelectUpcoming([task], now);
        Assert.Equal(2, upcoming.Count);
        var tag0 = TodoReminderSelection.BuildNotificationTag(upcoming[0]);
        var tag1 = TodoReminderSelection.BuildNotificationTag(upcoming[1]);
        Assert.NotEqual(tag0, tag1);
        Assert.True(tag0.Length <= 16);
        Assert.True(tag1.Length <= 16);
        Assert.Equal(TodoReminderEntry.PrimaryId, upcoming[0].ReminderId);
        Assert.Equal("rem-eve", upcoming[1].ReminderId);
    }
}
