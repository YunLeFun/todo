using System.Text.Json;
using Xunit;
using Yunle.Auth;
using YunTodo.Core.Config;
using YunTodo.Core.Models;
using YunTodo.Core.Repository;
using YunTodo.Core.SharedLists;
using YunTodo.Core.Storage;
using YunTodo.Core.Sync;
using YunTodo.Core.ViewModels;

namespace YunTodo.Core.Tests;

public sealed class TodoRepositoryAndViewModelTests : IAsyncLifetime
{
    private readonly string _tempDir = Path.Combine(Path.GetTempPath(), $"yunle-repo-tests-{Guid.NewGuid():N}");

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
    public async Task DragReordersVisibleTasksAndQueuesOnlyMovedRankAfterFirstDrop()
    {
        await using var repo = new TodoRepository(_tempDir);
        await repo.InitializeAsync(new TodoPartitionKey("official", "drag"));
        var vm = new TodoWorkspaceViewModel(repo, () => null);
        foreach (var title in new[] { "甲", "乙", "丙" })
            await repo.CreateTaskAsync(title);
        await vm.ReloadSnapshotAsync();
        vm.SelectSmartFilter(TodoSmartFilter.All);
        var ids = vm.ActiveTasks.Select(t => t.Id).ToArray();
        var pending = (await repo.GetOutboxAsync()).Count;
        Assert.False(await vm.ReorderTaskAsync(ids[1], 2));
        Assert.Equal(pending, (await repo.GetOutboxAsync()).Count);
        Assert.True(await vm.ReorderTaskAsync(ids[2], 0));
        Assert.Equal(TodoSortMode.Manual, vm.SortMode);
        Assert.Equal(new[] { ids[2], ids[0], ids[1] }, vm.ActiveTasks.Select(t => t.Id));
        Assert.Equal(new double?[] { 1024, 2048, 3072 }, vm.ActiveTasks.Select(t => t.Value.SortOrder));
        // Offline edits coalesce with undispatched create mutations.
        var initialized = (await repo.GetOutboxAsync()).ToDictionary(m => m.RecordId);
        Assert.Equal(pending, initialized.Count);
        foreach (var task in vm.ActiveTasks)
            Assert.Equal(task.Value.SortOrder, TodoJson.ParseTaskValue(initialized[task.Id].PayloadJson)?.SortOrder);
        Assert.True(await vm.ReorderTaskAsync(ids[2], 2));
        Assert.Equal(2560d, vm.ActiveTasks[1].Value.SortOrder);
        var after = (await repo.GetOutboxAsync()).ToDictionary(m => m.RecordId);
        Assert.Equal(2560d, TodoJson.ParseTaskValue(after[ids[2]].PayloadJson)?.SortOrder);
        Assert.Equal(initialized[ids[0]], after[ids[0]]);
        Assert.Equal(initialized[ids[1]], after[ids[1]]);
        Assert.True(await vm.ReorderTaskAsync(ids[0], 3));
        await vm.ReloadSnapshotAsync();
        Assert.Equal(new[] { ids[2], ids[1], ids[0] }, vm.ActiveTasks.Select(t => t.Id));
        vm.SortMode = TodoSortMode.Created;
        var visible = vm.ActiveTasks.Select(t => t.Id).ToList();
        Assert.True(await vm.ReorderTaskAsync(visible[2], 0));
        Assert.Equal(new[] { visible[2], visible[0], visible[1] }, vm.ActiveTasks.Select(t => t.Id));
    }

    [Fact]
    public async Task DragRejectsFiltersStaleRowsAndPartitionSwitch()
    {
        await using var repo = new TodoRepository(_tempDir);
        await repo.InitializeAsync(TodoPartitionKey.Guest());
        var vm = new TodoWorkspaceViewModel(repo, () => null);
        await repo.CreateTaskAsync("任务甲");
        await repo.CreateTaskAsync("任务乙");
        await vm.ReloadSnapshotAsync();
        vm.SelectSmartFilter(TodoSmartFilter.All);
        var first = vm.ActiveTasks[0].Id;
        vm.SetViewMode(TodoTaskViewMode.ByTag);
        Assert.False(await vm.ReorderTaskAsync(first, 2));
        vm.SetViewMode(TodoTaskViewMode.Flat);
        vm.SearchQuery = "任务";
        Assert.False(await vm.ReorderTaskAsync(first, 2));
        vm.SearchQuery = "";
        await repo.UpdateTaskDetailsAsync(first, title: "新标题");
        Assert.False(await vm.ReorderTaskAsync(first, 2));
        await vm.ReloadSnapshotAsync();
        Assert.All(vm.ActiveTasks, t => Assert.Null(t.Value.SortOrder));
        Assert.Equal(TodoSortMode.Default, vm.SortMode);
        await repo.SwitchPartitionAsync(new TodoPartitionKey("official", "other"));
        Assert.False(await vm.ReorderTaskAsync(first, 2));
    }

    [Fact]
    public void SharedStepRequiresMatchingRequestAndResponse()
    {
        var step = new TodoChecklistItem { Id = "step", DisplayName = "步骤" };
        var before = new SharedTaskValue { Title = "待办", ChecklistItems = [step] };
        var after = before with { ChecklistItems = [step with { IsChecked = true }] };
        Assert.True(SharedChecklistHelper.HasConfirmedCompletion(before, after, after));
        Assert.False(SharedChecklistHelper.HasConfirmedCompletion(before, after, before));
        Assert.False(SharedChecklistHelper.HasConfirmedCompletion(before, before, after));
        Assert.False(SharedChecklistHelper.HasConfirmedCompletion(after, before, before));
        Assert.False(SharedChecklistHelper.HasConfirmedCompletion(after, after, after));
    }

    [Fact]
    public async Task StepChimeRequiresSuccessfulCheck()
    {
        await using var repo = new TodoRepository(_tempDir);
        await repo.InitializeAsync(TodoPartitionKey.Guest());
        var plays = 0;
        var vm = new TodoWorkspaceViewModel(repo, () => null, playCompletionSound: () => plays++);
        var id = await repo.CreateTaskAsync("提示音");
        await vm.ReloadSnapshotAsync();
        vm.SelectTask(vm.GetAllTasksSnapshot().Single(t => t.Id == id));
        await vm.AddChecklistStepAsync("步骤");
        var stepId = Assert.Single(vm.SelectedChecklistItems).Id!;
        await vm.ToggleChecklistStepAsync("missing");
        Assert.Equal(0, plays);
        await vm.ToggleChecklistStepAsync(stepId);
        Assert.Equal(1, plays);
        await vm.ToggleChecklistStepAsync(stepId);
        Assert.Equal(1, plays);
    }

    [Fact]
    public async Task RenameChecklistStepPreservesCompletionAndIgnoresBlankOrDeleted()
    {
        await using var repo = new TodoRepository(_tempDir);
        await repo.InitializeAsync(TodoPartitionKey.Guest());
        var prefs = new StartupViewPreferencesStore(Path.Combine(_tempDir, "rename-feedback.json"));
        var plays = 0;
        var feedback = new CompletionFeedback(prefs, () => plays++);
        var vm = new TodoWorkspaceViewModel(repo, () => null, playCompletionSound: feedback.Play);

        var id = await repo.CreateTaskAsync("编辑步骤");
        await vm.ReloadSnapshotAsync();
        vm.SelectTask(vm.GetAllTasksSnapshot().Single(t => t.Id == id));
        await vm.AddChecklistStepAsync("原文");
        await vm.AddChecklistStepAsync("新增");
        var stepId = vm.SelectedChecklistItems[0].Id;
        Assert.NotNull(stepId);
        await vm.ToggleChecklistStepAsync(stepId!);
        Assert.Equal(1, plays);

        Assert.False(await vm.RenameChecklistStepAsync(0, "   "));
        Assert.False(await repo.RenameChecklistStepAsync(id, 0, "deleted-step-id", "不应生效"));
        Assert.True(await vm.RenameChecklistStepAsync(0, "  修改后  "));
        Assert.Equal(["修改后", "新增"], vm.SelectedChecklistItems.Select(s => s.DisplayName).ToArray());
        Assert.Equal([true, false], vm.SelectedChecklistItems.Select(s => s.IsChecked).ToArray());
        Assert.Equal(stepId, vm.SelectedChecklistItems[0].Id);
        Assert.Equal(1, plays);

        // Duplicate IDs and ID-less steps verify original displayName and occurrence
        var dupTaskId = await repo.CreateTaskAsync("重复步骤");
        await repo.UpdateTaskDetailsAsync(dupTaskId, checklistItems:
        [
            new TodoChecklistItem { Id = "dup", DisplayName = "第一", IsChecked = false },
            new TodoChecklistItem { Id = "dup", DisplayName = "第二", IsChecked = true },
            new TodoChecklistItem { Id = "", DisplayName = "same", IsChecked = false },
            new TodoChecklistItem { Id = "", DisplayName = "same", IsChecked = true },
        ]);
        Assert.False(await repo.RenameChecklistStepAsync(dupTaskId, 1, "dup", "过期", "错误原名", 1, wasUniqueId: false));
        Assert.True(await repo.RenameChecklistStepAsync(dupTaskId, 1, "dup", "第二改", "第二", 1, wasUniqueId: false));
        Assert.True(await repo.RenameChecklistStepAsync(dupTaskId, 3, null, "same2", "same", 1, wasUniqueId: false));
        var emoji512 = string.Concat(Enumerable.Repeat("😀", 512));
        var emoji513 = string.Concat(Enumerable.Repeat("😀", 513));
        Assert.False(await repo.RenameChecklistStepAsync(dupTaskId, 0, "dup", emoji513, "第一", 0, wasUniqueId: false));
        Assert.True(await repo.RenameChecklistStepAsync(dupTaskId, 0, "dup", emoji512, "第一", 0, wasUniqueId: false));
        await vm.ReloadSnapshotAsync();
        vm.SelectTask(vm.GetAllTasksSnapshot().Single(t => t.Id == dupTaskId));
        Assert.Equal([emoji512, "第二改", "same", "same2"], vm.SelectedChecklistItems.Select(s => s.DisplayName).ToArray());
        Assert.Equal([false, true, false, true], vm.SelectedChecklistItems.Select(s => s.IsChecked).ToArray());
        Assert.Equal(1, plays);

        // Concurrent rename + add are serialized without losing either edit
        await Task.WhenAll(
            vm.RenameChecklistStepAsync(2, "same-renamed"),
            vm.AddChecklistStepAsync("并发新增"));
        Assert.Contains(vm.SelectedChecklistItems, s => s.DisplayName == "same-renamed");
        Assert.Contains(vm.SelectedChecklistItems, s => s.DisplayName == "并发新增");

        // Duplicate ID that becomes unique must NOT rename surviving duplicate (M3)
        await repo.RemoveChecklistStepAsync(dupTaskId, "dup", "第二改", 1, wasUniqueId: false);
        Assert.False(await repo.RenameChecklistStepAsync(dupTaskId, 1, "dup", "误伤", "第二改", 1, wasUniqueId: false));

        // Occurrence-aware deletion removes only the targeted duplicate / ID-less item (S7)
        var s7TaskId = await repo.CreateTaskAsync("精确删除");
        await repo.UpdateTaskDetailsAsync(s7TaskId, checklistItems:
        [
            new TodoChecklistItem { Id = "same-id", DisplayName = "留一", IsChecked = false },
            new TodoChecklistItem { Id = "same-id", DisplayName = "删二", IsChecked = true },
            new TodoChecklistItem { Id = "", DisplayName = "无ID留", IsChecked = false },
            new TodoChecklistItem { Id = "", DisplayName = "无ID删", IsChecked = true },
        ]);
        await vm.ReloadSnapshotAsync();
        vm.SelectTask(vm.GetAllTasksSnapshot().Single(t => t.Id == s7TaskId));
        await vm.RemoveChecklistStepAtAsync(1);
        Assert.Equal(["留一", "无ID留", "无ID删"], vm.SelectedChecklistItems.Select(s => s.DisplayName).ToArray());
        await vm.RemoveChecklistStepAtAsync(2);
        Assert.Equal(["留一", "无ID留"], vm.SelectedChecklistItems.Select(s => s.DisplayName).ToArray());

        // Serialized add queued on task A stays on task A even if selection switches to task B immediately (M5)
        var taskBId = await repo.CreateTaskAsync("任务 B");
        await vm.ReloadSnapshotAsync();
        var taskA = vm.GetAllTasksSnapshot().Single(t => t.Id == s7TaskId);
        var taskB = vm.GetAllTasksSnapshot().Single(t => t.Id == taskBId);
        vm.SelectTask(taskA);
        var addOnATask = vm.AddChecklistStepAsync("属于 A");
        vm.SelectTask(taskB);
        await addOnATask;
        await vm.ReloadSnapshotAsync();
        Assert.Contains(vm.GetAllTasksSnapshot().Single(t => t.Id == s7TaskId).ChecklistItems, s => s.DisplayName == "属于 A");
        Assert.DoesNotContain(vm.GetAllTasksSnapshot().Single(t => t.Id == taskBId).ChecklistItems, s => s.DisplayName == "属于 A");
    }

    [Fact]
    public async Task ChimePlaysOnlyForSuccessfulActiveCompletions()
    {
        await using var repo = new TodoRepository(_tempDir);
        await repo.InitializeAsync(TodoPartitionKey.Guest());
        var prefs = new StartupViewPreferencesStore(Path.Combine(_tempDir, "feedback.json"));
        var plays = 0;
        var feedback = new CompletionFeedback(prefs, () => plays++);
        var vm = new TodoWorkspaceViewModel(repo, () => null, playCompletionSound: feedback.Play);
        var id = await repo.CreateTaskAsync("提示音");
        await vm.ToggleTaskCompletedAsync(id);
        Assert.Equal(1, plays);
        Assert.False(await vm.MarkTaskCompletedAsync(id));
        await vm.ToggleTaskCompletedAsync(id);
        await vm.ToggleTaskCompletedAsync("missing");
        Assert.Equal(1, plays);

        await Task.WhenAll(vm.MarkTaskCompletedAsync(id), vm.MarkTaskCompletedAsync(id));
        Assert.Equal(2, plays);
        await vm.BatchSetTasksCompletedAsync([id], false);
        prefs.Save(new StartupViewPreferencesData { CompletionSoundEnabled = false });
        Assert.True(await vm.MarkTaskCompletedAsync(id));
        Assert.Equal(2, plays);

        prefs.Save(new StartupViewPreferencesData());
        await repo.SwitchPartitionAsync(new TodoPartitionKey("official", "other"));
        var remote = await repo.CreateTaskAsync("同步");
        await repo.MarkTaskCompletedAsync(remote, DateOnly.FromDateTime(DateTime.Now));
        await vm.ReloadSnapshotAsync();
        await repo.SwitchPartitionAsync(TodoPartitionKey.Guest());
        await vm.ReloadSnapshotAsync();
        Assert.Equal(2, plays);
    }

    [Fact]
    public async Task ToggleTaskCompletedTransitionsWaitingOnOthersAtomically()
    {
        await using var repo = new TodoRepository(_tempDir);
        await repo.InitializeAsync(TodoPartitionKey.Guest());
        var id = await repo.CreateTaskAsync("等待他人任务");
        await repo.ApplyServerRecordAsync(new SyncRecord
        {
            Id = id,
            Kind = TodoRecordKind.Task,
            Version = 2,
            UpdatedAt = "2026-12-30T00:00:00Z",
            Value = JsonDocument.Parse("""{"title":"等待他人任务","status":"waitingOnOthers"}""").RootElement.Clone(),
        });

        var completed = await repo.ToggleTaskCompletedAsync(id, DateOnly.FromDateTime(DateTime.Now));
        Assert.NotNull(completed);
        var afterComplete = TodoJson.ParseTaskValue(completed!.UpdatedTask.ValueJson);
        Assert.Equal(TodoStatus.Completed, afterComplete?.Status);

        var reopened = await repo.ToggleTaskCompletedAsync(id, DateOnly.FromDateTime(DateTime.Now));
        Assert.NotNull(reopened);
        var afterReopen = TodoJson.ParseTaskValue(reopened!.UpdatedTask.ValueJson);
        Assert.Equal(TodoStatus.NotStarted, afterReopen?.Status);
    }

    [Fact]
    public async Task OfflineCrudDeleteListMovesToInboxAndRenamePreservesGroup()
    {
        var today = new DateOnly(2026, 12, 14);
        await using var repo = new TodoRepository(_tempDir);
        await repo.InitializeAsync(new TodoPartitionKey("official", "uid-1"));

        var listId = await repo.CreateListAsync("Work");
        var rawStore = new SqliteTodoStore(new TodoPartitionKey("official", "uid-1"), _tempDir);
        await using (rawStore)
        {
            await rawStore.MutateRecordAndEnqueueAsync(
                listId,
                TodoRecordKind.List,
                localOnly: false,
                999,
                "2026-12-14T00:00:00Z",
                _ => new MutationDraft("""{"title":"Work","group":{"id":"g1","name":"Office"},"customListField":"keep-me"}"""));
        }

        await repo.RenameListAsync(listId, "Work Renamed");

        var snapshotAfterRename = await repo.LoadSnapshotAsync(today);
        var renamed = Assert.Single(snapshotAfterRename.Lists);
        Assert.Equal("Work Renamed", renamed.Title);
        Assert.NotNull(renamed.Group);
        Assert.Equal("g1", renamed.Group!.Id);

        var taskId = await repo.CreateTaskAsync("Write Phase 1", listId, important: true, dueDate: today, addToMyDay: true, today: today);
        Assert.True(await repo.DeleteListAsync(listId));

        var snapshotAfterDelete = await repo.LoadSnapshotAsync(today);
        Assert.Empty(snapshotAfterDelete.Lists);
        var movedTask = Assert.Single(snapshotAfterDelete.Tasks);
        Assert.Equal(taskId, movedTask.Id);
        Assert.Null(movedTask.ListId);
        Assert.Equal(1, snapshotAfterDelete.InboxCount);
    }

    [Fact]
    public async Task BatchTaskOperationsAndDeleteListWithTasksWorkEndToEnd()
    {
        var today = new DateOnly(2026, 12, 24);
        await using var repo = new TodoRepository(_tempDir);
        await repo.InitializeAsync(new TodoPartitionKey("official", "uid-batch"));

        var listA = await repo.CreateListAsync("A");
        var listB = await repo.CreateListAsync("B");
        var t1 = await repo.CreateTaskAsync("一", listA, today: today);
        var t2 = await repo.CreateTaskAsync("二", listId: null, today: today);
        var t3 = await repo.CreateTaskAsync("三", listB, today: today);

        Assert.Equal(0, await repo.BatchMoveTasksToListAsync([t1], "99999999-9999-4999-8999-999999999999"));
        Assert.Equal(2, await repo.BatchMoveTasksToListAsync([t1, t2, t3], listB));
        Assert.Equal(2, await repo.BatchSetTasksImportantAsync([t1, t2], true));
        Assert.Equal(2, await repo.BatchSetTasksMyDayAsync([t1, t2], true, today));
        Assert.Equal(2, await repo.BatchSetTasksCompletedAsync([t1, t2], true, today));
        Assert.Equal(1, await repo.BatchSetTasksCompletedAsync([t1], false, today));

        var afterBatch = await repo.LoadSnapshotAsync(today);
        var task1 = afterBatch.Tasks.Single(t => t.Id == t1);
        Assert.Equal(listB, task1.ListId);
        Assert.True(task1.IsImportant);
        Assert.True(task1.IsInMyDay(today));
        Assert.False(task1.IsCompleted);
        Assert.True(afterBatch.Tasks.Single(t => t.Id == t2).IsCompleted);

        Assert.True(await repo.DeleteListAsync(listB, deleteTasks: true));
        var afterDeleteList = await repo.LoadSnapshotAsync(today);
        Assert.Empty(afterDeleteList.Tasks);

        var kept = await repo.CreateTaskAsync("保留", today: today);
        Assert.Equal(1, await repo.BatchDeleteTasksAsync([kept]));
        Assert.Empty((await repo.LoadSnapshotAsync(today)).Tasks);
    }

    [Fact]
    public async Task BatchSetTasksCompletedIsIdempotentAndExistingPickerMatchesHashTags()
    {
        var today = new DateOnly(2026, 12, 24);
        await using var repo = new TodoRepository(_tempDir);
        await repo.InitializeAsync(new TodoPartitionKey("official", "uid-idemp"));

        var listId = await repo.CreateListAsync("目标");
        var tDone = await repo.CreateTaskAsync("已完成项", listId: null, today: today);
        var tTagged = await repo.CreateTaskAsync("无标题关键词", listId: null, today: today, tags: ["工作"]);

        Assert.Equal(1, await repo.BatchSetTasksCompletedAsync([tDone], completed: true, today));
        // Calling completed: true again must be a no-op rather than toggling back to open
        Assert.Equal(0, await repo.BatchSetTasksCompletedAsync([tDone], completed: true, today));
        Assert.True((await repo.LoadSnapshotAsync(today)).Tasks.Single(t => t.Id == tDone).IsCompleted);

        var vm = new TodoWorkspaceViewModel(repo, () => null, () => today);
        await vm.ReloadSnapshotAsync();
        var hashMatches = vm.GetExistingTasksOutsideList(listId, includeCompleted: false, searchQuery: "#工作");
        Assert.Single(hashMatches);
        Assert.Equal(tTagged, hashMatches[0].Id);
        Assert.Empty(vm.GetExistingTasksOutsideList(listId, includeCompleted: false, searchQuery: "#"));
    }

    [Fact]
    public async Task GuestMigrationIsIdempotentAndRemapsListReferences()
    {
        var today = new DateOnly(2026, 12, 14);
        await using var repo = new TodoRepository(_tempDir);
        await repo.InitializeAsync(TodoPartitionKey.Guest());

        var guestListId = await repo.CreateListAsync("Personal");
        var guestTaskId = await repo.CreateTaskAsync("Buy Milk", guestListId, addToMyDay: true, today: today);
        Assert.NotEmpty(guestTaskId);
        Assert.Empty(await repo.GetOutboxAsync());

        await repo.SwitchPartitionAsync(new TodoPartitionKey("official", "uid-cloud"));
        Assert.Equal(2, await repo.GetMigratableGuestCountAsync());

        var first = await repo.MigrateGuestDataToActiveAccountAsync();
        Assert.Equal(1, first.ListsMigrated);
        Assert.Equal(1, first.TasksMigrated);
        Assert.Equal(0, await repo.GetMigratableGuestCountAsync());

        var cloudSnapshot = await repo.LoadSnapshotAsync(today);
        var cloudList = Assert.Single(cloudSnapshot.Lists);
        var cloudTask = Assert.Single(cloudSnapshot.Tasks);
        Assert.Equal(cloudList.Id, cloudTask.ListId);
        Assert.Equal(2, (await repo.GetOutboxAsync()).Count);

        var second = await repo.MigrateGuestDataToActiveAccountAsync();
        Assert.Equal(0, second.ListsMigrated);
        Assert.Equal(0, second.TasksMigrated);
    }

    [Fact]
    public async Task UnknownJsonFieldsRoundTripLosslesslyThroughDetailsUpdate()
    {
        var today = new DateOnly(2026, 12, 14);
        await using var store = new SqliteTodoStore(new TodoPartitionKey("official", "uid-1"), _tempDir);
        await store.MutateRecordAndEnqueueAsync(
            "66666666-6666-6666-6666-666666666666",
            TodoRecordKind.Task,
            localOnly: false,
            1000,
            "2026-12-14T00:00:00Z",
            _ => new MutationDraft("""{"title":"Remote","status":"notStarted","linkedResources":[{"webUrl":"https://example.com","displayName":"Doc"}],"futureFlag":true}"""));
        await store.DisposeAsync();

        await using var repo = new TodoRepository(_tempDir);
        await repo.InitializeAsync(new TodoPartitionKey("official", "uid-1"));
        await repo.UpdateTaskDetailsAsync("66666666-6666-6666-6666-666666666666", note: "Added note", today: today);

        var snapshot = await repo.LoadSnapshotAsync(today);
        var updated = Assert.Single(snapshot.Tasks);
        var serialized = TodoJson.SerializeTaskValue(updated.Value);
        using var doc = JsonDocument.Parse(serialized);
        Assert.True(doc.RootElement.GetProperty("futureFlag").GetBoolean());
        Assert.Equal("https://example.com", doc.RootElement.GetProperty("linkedResources")[0].GetProperty("webUrl").GetString());
    }

    [Fact]
    public async Task DeploymentConfigStorePersistsAndViewModelFiltersCorrectly()
    {
        var store = new DeploymentConfigStore(_tempDir);
        var custom = TodoDeploymentConfig.CreateSelfHosted("https://todo.example.com");
        await store.SaveAsync(custom);
        var reloaded = await store.LoadAsync();
        Assert.Equal(custom.DeploymentKey, reloaded.DeploymentKey);
        Assert.Equal("https://todo.example.com/api/auth", reloaded.AuthIssuerUrl);

        var today = new DateOnly(2026, 12, 14);
        await using var repo = new TodoRepository(_tempDir);
        var vm = new TodoWorkspaceViewModel(repo, () => null, () => today);
        await vm.InitializeAsync(TodoDeploymentConfig.Official, AuthSnapshot.Guest);

        vm.SelectSmartFilter(TodoSmartFilter.MyDay);
        var id1 = await vm.QuickAddTaskAsync("Today item");
        Assert.NotNull(id1);
        Assert.Single(vm.ActiveTasks);

        vm.SelectSmartFilter(TodoSmartFilter.Important);
        var id2 = await vm.QuickAddTaskAsync("Urgent item");
        Assert.NotNull(id2);
        Assert.Single(vm.ActiveTasks);

        vm.SelectSmartFilter(TodoSmartFilter.All);
        Assert.Equal(2, vm.ActiveTasks.Count);

        vm.SelectTask(vm.ActiveTasks[0]);
        vm.DraftNote = "Detailed notes";
        await vm.SaveSelectedTaskDraftAsync();
        Assert.Equal("Detailed notes", vm.SelectedTask!.NoteText);
    }

    [Fact]
    public async Task SupportsMyDayModesMoveToListPlannedSectionsAndBatchOverdueWithUndo()
    {
        var today = new DateOnly(2026, 12, 21);
        var yesterday = today.AddDays(-1);
        var twoDaysAgo = today.AddDays(-2);
        var tomorrow = today.AddDays(1);

        await using var repo = new TodoRepository(_tempDir);
        var vm = new TodoWorkspaceViewModel(repo, () => null, () => today);
        await vm.InitializeAsync(TodoDeploymentConfig.Official, AuthSnapshot.Guest);

        var listA = await repo.CreateListAsync("清单A");
        var listB = await repo.CreateListAsync("清单B");
        var manualId = await repo.CreateTaskAsync("手动", addToMyDay: true, today: today);
        var dueTodayId = await repo.CreateTaskAsync("今日", dueDate: today, addToMyDay: false, today: today);
        var overdue1Id = await repo.CreateTaskAsync("逾期1", listId: listA, dueDate: yesterday, addToMyDay: false, today: today);
        var overdue2Id = await repo.CreateTaskAsync("逾期2", listId: listA, dueDate: twoDaysAgo, addToMyDay: false, today: today);
        var doneOverdueId = await repo.CreateTaskAsync("已完成逾期", dueDate: yesterday, addToMyDay: false, today: today);
        await repo.ToggleTaskCompletedAsync(doneOverdueId, today);
        var oldDoneOverdueId = await repo.CreateTaskAsync("历史已完成逾期", dueDate: yesterday, addToMyDay: false, today: today);
        await repo.ToggleTaskCompletedAsync(oldDoneOverdueId, today);

        // Seed completion times independently of the machine's clock and time zone.
        await using (var store = new SqliteTodoStore(repo.ActivePartition, _tempDir))
        {
            foreach (var (id, day) in new[] { (doneOverdueId, today), (oldDoneOverdueId, yesterday) })
            {
                var noon = day.ToDateTime(new TimeOnly(12, 0), DateTimeKind.Local).ToUniversalTime();
                var completed = new TodoDateTime { DateTime = noon.ToString("O"), TimeZone = "UTC" };
                await store.MutateRecordAndEnqueueAsync(id, TodoRecordKind.Task, localOnly: true, 1, completed.DateTime,
                    record => new MutationDraft(TodoJson.SerializeTaskValue(
                        TodoJson.ParseTaskValue(record!.ValueJson)! with { CompletedDateTime = completed })));
            }
        }
        var futureId = await repo.CreateTaskAsync("未来", dueDate: tomorrow, addToMyDay: false, today: today);
        await vm.ReloadSnapshotAsync();

        vm.SelectSmartFilter(TodoSmartFilter.MyDay);
        Assert.Equal(4, vm.MyDayCount);
        Assert.Equal(4, vm.ActiveTasks.Count);
        Assert.Equal(new[] { doneOverdueId }, vm.CompletedTasks.Select(t => t.Id));

        vm.MyDayDisplayMode = MyDayDisplayMode.TodayOnly;
        Assert.Equal(2, vm.MyDayCount);
        Assert.Equal(new[] { manualId, dueTodayId }.OrderBy(x => x), vm.ActiveTasks.Select(t => t.Id).OrderBy(x => x));
        Assert.Empty(vm.CompletedTasks);

        vm.MyDayDisplayMode = MyDayDisplayMode.ManualOnly;
        Assert.Equal(1, vm.MyDayCount);
        Assert.Equal(new[] { manualId }, vm.ActiveTasks.Select(t => t.Id));
        Assert.Empty(vm.CompletedTasks);
        vm.MyDayDisplayMode = MyDayDisplayMode.IncludeOverdue;

        // Move task to listB and no-op when already in listB
        var (moved, prevList) = await vm.MoveTaskToListAsync(overdue1Id, listB);
        Assert.True(moved);
        Assert.Equal(listA, prevList);
        Assert.Equal(listB, vm.GetAllTasksSnapshot().Single(t => t.Id == overdue1Id).ListId);
        var (noopMoved, _) = await vm.MoveTaskToListAsync(overdue1Id, listB);
        Assert.False(noopMoved);

        // Planned sections group by horizon
        vm.SelectSmartFilter(TodoSmartFilter.Planned);
        var sections = vm.GetPlannedSections();
        Assert.Equal(new[] { PlannedHorizon.Overdue, PlannedHorizon.Today, PlannedHorizon.Tomorrow }, sections.Select(s => s.Horizon));
        Assert.Equal(2, sections[0].Tasks.Count);

        // Batch reschedule overdue skips completed & future, supports restore undo
        var changed = await vm.BatchUpdateOverdueDueDateAsync(new[] { overdue1Id, overdue2Id, doneOverdueId, futureId }, today);
        Assert.Equal(2, changed.Count);
        Assert.Equal(today, vm.GetAllTasksSnapshot().Single(t => t.Id == overdue1Id).DueDate);
        Assert.Equal(today, vm.GetAllTasksSnapshot().Single(t => t.Id == overdue2Id).DueDate);
        Assert.Equal(yesterday, vm.GetAllTasksSnapshot().Single(t => t.Id == doneOverdueId).DueDate);
        Assert.Equal(tomorrow, vm.GetAllTasksSnapshot().Single(t => t.Id == futureId).DueDate);

        var restored = await vm.RestoreTaskDueDatesAsync(changed);
        Assert.Equal(2, restored);
        Assert.Equal(yesterday, vm.GetAllTasksSnapshot().Single(t => t.Id == overdue1Id).DueDate);
        Assert.Equal(twoDaysAgo, vm.GetAllTasksSnapshot().Single(t => t.Id == overdue2Id).DueDate);

        var (cleared, clearedPrev) = await vm.ClearTaskDueDateAsync(overdue1Id);
        Assert.True(cleared);
        Assert.Equal(yesterday, clearedPrev);
        Assert.Null(vm.GetAllTasksSnapshot().Single(t => t.Id == overdue1Id).DueDate);
    }

    [Fact]
    public async Task MoveAndCommitChecklistOrder_PersistOrderAndPreserveMetadata()
    {
        var today = new DateOnly(2026, 12, 23);
        await using var repo = new TodoRepository(_tempDir);
        var vm = new TodoWorkspaceViewModel(repo, () => null, () => today);
        await vm.InitializeAsync(TodoDeploymentConfig.Official, AuthSnapshot.Guest);

        var taskId = await repo.CreateTaskAsync("步骤重排任务", today: today);
        using var extraDoc = JsonDocument.Parse("""{"createdDateTime":"2026-01-01T00:00:00Z"}""");
        var extra = extraDoc.RootElement.Clone();
        var initialSteps = new List<TodoChecklistItem>
        {
            new() { Id = "s1", DisplayName = "一", IsChecked = true, AdditionalProperties = new() { ["createdDateTime"] = extra.GetProperty("createdDateTime") } },
            new() { Id = "s2", DisplayName = "二", IsChecked = false },
            new() { Id = "s3", DisplayName = "三", IsChecked = false },
        };
        await repo.UpdateTaskDetailsAsync(taskId, checklistItems: initialSteps, today: today);
        await vm.ReloadSnapshotAsync();
        vm.SelectTask(vm.GetAllTasksSnapshot().Single(t => t.Id == taskId));

        // No-op commit does not write
        Assert.False(await vm.CommitChecklistOrderAsync());

        // Move last step to front
        Assert.True(await vm.MoveChecklistStepAsync(2, 0));
        Assert.Equal(new[] { "三", "一", "二" }, vm.SelectedChecklistItems.Select(s => s.DisplayName));
        Assert.True(vm.SelectedChecklistItems[1].IsChecked);
        Assert.Equal("2026-01-01T00:00:00Z", vm.SelectedChecklistItems[1].AdditionalProperties?["createdDateTime"].GetString());

        // Move first step to end (clamped)
        Assert.True(await vm.MoveChecklistStepAsync(0, 99));
        Assert.Equal(new[] { "一", "二", "三" }, vm.SelectedChecklistItems.Select(s => s.DisplayName));

        // Bounds / no-op guards
        Assert.False(await vm.MoveChecklistStepAsync(1, 1));
        Assert.False(await vm.MoveChecklistStepAsync(-1, 0));

        // Simulate ListView in-place drag reorder + CommitChecklistOrderAsync
        var moved = vm.SelectedChecklistItems[0];
        vm.SelectedChecklistItems.RemoveAt(0);
        vm.SelectedChecklistItems.Insert(2, moved);
        Assert.True(await vm.CommitChecklistOrderAsync());
        Assert.Equal(new[] { "二", "三", "一" }, vm.GetAllTasksSnapshot().Single(t => t.Id == taskId).ChecklistItems.Select(s => s.DisplayName));

        // Simulate concurrent remote step addition & toggle before VM reloads, then reorder locally
        var persistedBeforeReorder = vm.GetAllTasksSnapshot().Single(t => t.Id == taskId).ChecklistItems.ToList();
        var s2Idx = persistedBeforeReorder.FindIndex(s => s.Id == "s2");
        persistedBeforeReorder[s2Idx] = persistedBeforeReorder[s2Idx] with { IsChecked = true };
        persistedBeforeReorder.Add(new TodoChecklistItem { Id = "remote-4", DisplayName = "远程四", IsChecked = false });
        await repo.UpdateTaskDetailsAsync(taskId, checklistItems: persistedBeforeReorder, today: today);
        // VM still holds stale 3-item snapshot ([s2, s3, s1]); move s1 to front -> [s1, s2, s3, remote-4]
        var s1VmIdx = vm.SelectedChecklistItems.ToList().FindIndex(s => s.Id == "s1");
        var s1VmItem = vm.SelectedChecklistItems[s1VmIdx];
        vm.SelectedChecklistItems.RemoveAt(s1VmIdx);
        vm.SelectedChecklistItems.Insert(0, s1VmItem);
        Assert.True(await vm.CommitChecklistOrderAsync());
        await vm.ReloadSnapshotAsync();
        var mergedSteps = vm.GetAllTasksSnapshot().Single(t => t.Id == taskId).ChecklistItems;
        Assert.Equal(new[] { "一", "二", "三", "远程四" }, mergedSteps.Select(s => s.DisplayName));
        Assert.True(mergedSteps.Single(s => s.Id == "s1").IsChecked);
        Assert.True(mergedSteps.Single(s => s.Id == "s2").IsChecked);

        // Verify shared checklist reorder helper
        var sharedReordered = SharedChecklistHelper.MoveStep(initialSteps, 2, 0);
        Assert.NotNull(sharedReordered);
        Assert.Equal(new[] { "三", "一", "二" }, sharedReordered!.Select(s => s.DisplayName));
        Assert.Null(SharedChecklistHelper.MoveStep(initialSteps, 1, 1));
        Assert.Null(SharedChecklistHelper.MoveStep(initialSteps, -1, 0));
        Assert.True(SharedChecklistHelper.HasOrderOrContentChanged(initialSteps, sharedReordered!));
        Assert.False(SharedChecklistHelper.HasOrderOrContentChanged(initialSteps, initialSteps));
    }

    [Fact]
    public async Task SortModeCreatedAndUpdatedUseEpochDescendingWithIdTieBreaker()
    {
        var today = new DateOnly(2026, 12, 24);
        var partition = new TodoPartitionKey("official", "uid-sort-1");
        await using var repo = new TodoRepository(_tempDir);
        await repo.InitializeAsync(partition);

        var rawStore = new SqliteTodoStore(partition, _tempDir);
        await using (rawStore)
        {
            await rawStore.ApplyPulledRecordsSkippingPendingAsync(
                [
                    new SyncRecord
                    {
                        Id = "b-tie",
                        Kind = TodoRecordKind.Task,
                        Version = 1,
                        Value = JsonDocument.Parse("""{"title":"Tie B","status":"notStarted"}""").RootElement.Clone(),
                        CreatedAt = "2024-05-01T08:00:00.000Z",
                        UpdatedAt = "2025-01-02T00:00:00.000Z",
                    },
                    new SyncRecord
                    {
                        Id = "a-tie",
                        Kind = TodoRecordKind.Task,
                        Version = 1,
                        Value = JsonDocument.Parse("""{"title":"Tie A","status":"notStarted"}""").RootElement.Clone(),
                        CreatedAt = "2024-05-01T08:00:00Z",
                        UpdatedAt = "2025-01-02T00:00:00Z",
                    },
                    new SyncRecord
                    {
                        Id = "c-newest-created-oldest-updated",
                        Kind = TodoRecordKind.Task,
                        Version = 1,
                        Value = JsonDocument.Parse("""{"title":"Newest Created","status":"notStarted"}""").RootElement.Clone(),
                        CreatedAt = "2026-06-01T10:00:00.000Z",
                        UpdatedAt = "2024-01-01T00:00:00.000Z",
                    },
                    new SyncRecord
                    {
                        Id = "d-null-created-newest-updated",
                        Kind = TodoRecordKind.Task,
                        Version = 1,
                        Value = JsonDocument.Parse("""{"title":"Null Created","status":"notStarted"}""").RootElement.Clone(),
                        CreatedAt = null,
                        UpdatedAt = "2026-12-01T00:00:00.000Z",
                        LastActivityAt = "2023-01-01T00:00:00.000Z",
                    },
                ]);
        }

        var vm = new TodoWorkspaceViewModel(repo, () => null, () => today);
        await vm.ReloadSnapshotAsync();
        vm.SelectSmartFilter(TodoSmartFilter.All);

        vm.SortMode = TodoSortMode.Updated;
        Assert.True(vm.IgnoreOrganizing);
        Assert.Equal(
            new[] { "a-tie", "b-tie", "c-newest-created-oldest-updated", "d-null-created-newest-updated" },
            vm.ActiveTasks.Select(t => t.Id));

        vm.IgnoreOrganizing = false;
        Assert.Equal(
            new[] { "d-null-created-newest-updated", "a-tie", "b-tie", "c-newest-created-oldest-updated" },
            vm.ActiveTasks.Select(t => t.Id));
        vm.SelectSmartFilter(TodoSmartFilter.Inbox);
        Assert.True(vm.IgnoreOrganizing);
        Assert.Equal(TodoSortMode.Default, vm.SortMode);
        vm.SelectSmartFilter(TodoSmartFilter.All);
        Assert.False(vm.IgnoreOrganizing);
        Assert.Equal(TodoSortMode.Updated, vm.SortMode);

        vm.SortMode = TodoSortMode.Created;
        Assert.Equal(
            new[] { "d-null-created-newest-updated", "c-newest-created-oldest-updated", "a-tie", "b-tie" },
            vm.ActiveTasks.Select(t => t.Id));
    }

    [Fact]
    public async Task OrganizationFreezesActivityAndScopesSortToListAndPartition()
    {
        await using var repo = new TodoRepository(_tempDir);
        await repo.InitializeAsync();
        var listId = await repo.CreateListAsync("清单");
        var taskId = await repo.CreateTaskAsync("整理前");
        var prior = (await repo.GetTaskAsync(taskId))!;
        await repo.UpdateTaskDetailsAsync(taskId, tags: ["蓝色"], moveToListId: listId, dueDate: new DateOnly(2027, 2, 1));
        var organized = (await repo.GetTaskAsync(taskId))!;
        Assert.Equal(prior.UpdatedAt, organized.LastActivityAt);
        Assert.NotEqual(prior.UpdatedAt, organized.UpdatedAt);
        await repo.UpdateTaskDetailsAsync(taskId, note: "补充内容", tags: ["红色"]);
        var edited = (await repo.GetTaskAsync(taskId))!;
        Assert.Equal(edited.UpdatedAt, edited.LastActivityAt ?? edited.UpdatedAt);
        Assert.NotEqual(prior.UpdatedAt, edited.LastActivityAt ?? edited.UpdatedAt);
        var vm = new TodoWorkspaceViewModel(repo, () => null);
        vm.SelectCustomList(listId);
        vm.LoadViewModes(new Dictionary<string, string> { [vm.CurrentViewModeStorageKey] = "ByTag" });
        Assert.Equal(TodoTaskViewMode.ByTag, vm.CurrentViewMode);
        vm.SortMode = TodoSortMode.Updated;
        Assert.True(vm.IgnoreOrganizing);
        vm.IgnoreOrganizing = false;
        var reloaded = new TodoWorkspaceViewModel(repo, () => null);
        reloaded.LoadViewModes(vm.ExportViewModes());
        reloaded.LoadSortOptions(vm.ExportSortOptions());
        reloaded.SelectCustomList(listId);
        Assert.False(reloaded.IgnoreOrganizing);
        Assert.Equal(TodoTaskViewMode.ByTag, reloaded.CurrentViewMode);
        Assert.True(reloaded.GetSortOptions(listId).IgnoreOrganizing);
        await repo.SwitchPartitionAsync(new TodoPartitionKey("official", "another-user"));
        Assert.True(reloaded.IgnoreOrganizing);
        Assert.Equal(TodoTaskViewMode.Flat, reloaded.CurrentViewMode);
    }

    [Fact]
    public void SharedViewIgnoresOrganizationOnlyForRecentUpdates()
    {
        SharedTaskRecord[] tasks =
        [
            new() { Id = "old", UpdatedAt = "2026-01-01T00:00:00Z", LastActivityAt = "2020-01-01T00:00:00Z" },
            new() { Id = "new", UpdatedAt = "2025-01-01T00:00:00Z" },
        ];
        var options = new TodoTaskSortOptions(TodoSortMode.Updated);
        Assert.Equal("new", options.SortShared(tasks).First().Id);
        Assert.Equal("old", (options with { IgnoreOrganizing = false }).SortShared(tasks).First().Id);
        Assert.Equal("old", (options with { Mode = TodoSortMode.Importance, IgnoreOrganizing = true }).SortShared(tasks).First().Id);
    }

    [Fact]
    public async Task SaveTaskTextDraftAsync_UpdatesOnlyTextAndTagsWithoutClobberingOtherFields()
    {
        var tempRoot = Path.Combine(Path.GetTempPath(), $"yunle-todo-text-draft-{Guid.NewGuid():N}");
        try
        {
            await using var repo = new TodoRepository(tempRoot);
            var vm = new TodoWorkspaceViewModel(repo, () => null, () => new DateOnly(2026, 12, 25));
            await vm.InitializeAsync(TodoDeploymentConfig.Official, AuthSnapshot.Guest);

            var taskId = await repo.CreateTaskAsync("原始标题");
            var due = new DateOnly(2026, 12, 28);
            var reminder = new TodoDateTime { DateTime = "2026-12-28T09:00:00.0000000+00:00", TimeZone = "UTC" };
            await repo.UpdateTaskDetailsAsync(
                taskId,
                dueDate: due,
                checklistItems: [new TodoChecklistItem { Id = "step-1", DisplayName = "子步骤1", IsChecked = true }],
                reminderDateTime: reminder,
                isReminderOn: true);
            await vm.ReloadSnapshotAsync();

            await vm.SaveTaskTextDraftAsync(taskId, title: "更新后标题", note: "自动保存备注", tagsText: "工作, 紧急");
            var saved = vm.GetAllTasksSnapshot().Single(t => t.Id == taskId);
            Assert.Equal("更新后标题", saved.Title);
            Assert.Equal("自动保存备注", saved.NoteText);
            Assert.Equal(new[] { "工作", "紧急" }, saved.Tags);
            Assert.Equal(due, saved.DueDate);
            Assert.True(saved.IsReminderOn);
            Assert.Single(saved.ChecklistItems!);
            Assert.True(saved.ChecklistItems![0].IsChecked);
            Assert.Equal("子步骤1", saved.ChecklistItems[0].DisplayName);

            // Empty/null title leaves existing title intact while still updating note.
            await vm.SaveTaskTextDraftAsync(taskId, title: null, note: "只改备注");
            var afterNoteOnly = vm.GetAllTasksSnapshot().Single(t => t.Id == taskId);
            Assert.Equal("更新后标题", afterNoteOnly.Title);
            Assert.Equal("只改备注", afterNoteOnly.NoteText);
        }
        finally
        {
            if (Directory.Exists(tempRoot))
                Directory.Delete(tempRoot, recursive: true);
        }
    }

    [Fact]
    public async Task SaveTaskTextDraftAsync_AbortsWithoutWritingWhenPartitionChanges()
    {
        var tempRoot = Path.Combine(Path.GetTempPath(), $"yunle-todo-text-draft-partition-{Guid.NewGuid():N}");
        try
        {
            await using var repo = new TodoRepository(tempRoot);
            var vm = new TodoWorkspaceViewModel(repo, () => null, () => new DateOnly(2026, 12, 25));
            await vm.InitializeAsync(TodoDeploymentConfig.Official, AuthSnapshot.Guest);
            var originatingPartition = vm.ActivePartition;

            var guestTaskId = await repo.CreateTaskAsync("游客标题");
            await vm.ApplyAuthChangeAsync(
                TodoDeploymentConfig.Official,
                new AuthSnapshot(AuthSessionStatus.Authenticated, "user-b", new AuthProfile("user-b", "User B", null, 1000)),
                triggerSync: false);
            var userTaskId = await repo.CreateTaskAsync("用户B标题");
            await vm.ReloadSnapshotAsync();

            var saved = await vm.SaveTaskTextDraftAsync(
                userTaskId,
                title: "来自旧账号的草稿",
                expectedPartition: originatingPartition);

            Assert.False(saved);
            var userTask = vm.GetAllTasksSnapshot().Single(t => t.Id == userTaskId);
            Assert.Equal("用户B标题", userTask.Title);
            Assert.NotEqual(guestTaskId, userTaskId);
        }
        finally
        {
            if (Directory.Exists(tempRoot))
                Directory.Delete(tempRoot, recursive: true);
        }
    }

    [Fact]
    public async Task SnoozeTaskReminderAsync_UpdatesOnlyTargetedReminderAndPreservesSiblings()
    {
        var tempRoot = Path.Combine(Path.GetTempPath(), $"yunle-snooze-multi-{Guid.NewGuid():N}");
        try
        {
            await using var repo = new TodoRepository(tempRoot);
            await repo.InitializeAsync(new TodoPartitionKey("official", "uid-1"));

            var taskId = await repo.CreateTaskAsync("吃药");
            await repo.UpdateTaskDetailsAsync(
                taskId,
                reminderDateTime: new TodoDateTime { DateTime = "2027-01-14T04:30:00Z", TimeZone = "UTC" },
                isReminderOn: true,
                additionalReminders:
                [
                    new TodoReminderEntry { Id = "rem-eve", DateTime = "2027-01-14T10:30:00Z", TimeZone = "UTC" },
                ],
                replaceAdditionalReminders: true);

            var snoozeTarget = new DateTimeOffset(2027, 1, 14, 10, 45, 0, TimeSpan.Zero);
            await repo.SnoozeTaskReminderAsync(taskId, snoozeTarget, reminderId: "rem-eve");

            var updated = await repo.GetTaskAsync(taskId);
            Assert.NotNull(updated);
            Assert.Equal(2, updated!.EffectiveReminders.Count);
            Assert.Equal("2027-01-14T04:30:00Z", updated.ReminderDateTime!.DateTime);
            Assert.Single(updated.AdditionalReminders);
            Assert.Equal("rem-eve", updated.AdditionalReminders[0].Id);
            Assert.True(TodoReminderSelection.TryParseReminderUtc(updated.AdditionalReminders[0].AsDateTime(), out var parsedSnooze));
            Assert.Equal(snoozeTarget, parsedSnooze);
        }
        finally
        {
            if (Directory.Exists(tempRoot))
                Directory.Delete(tempRoot, recursive: true);
        }
    }

    [Fact]
    public async Task ViewModel_AddRemoveAndSaveDraftAdditionalRemindersRespectsMaxLimit()
    {
        var tempRoot = Path.Combine(Path.GetTempPath(), $"yunle-vm-multi-rem-{Guid.NewGuid():N}");
        try
        {
            await using var repo = new TodoRepository(tempRoot);
            var vm = new TodoWorkspaceViewModel(repo, () => null, () => new DateOnly(2027, 1, 14));
            await vm.InitializeAsync(TodoDeploymentConfig.Official, AuthSnapshot.Guest);

            var taskId = await repo.CreateTaskAsync("多提醒草稿");
            await vm.ReloadSnapshotAsync();
            var task = vm.GetAllTasksSnapshot().Single(t => t.Id == taskId);
            vm.SelectTask(task);

            Assert.True(vm.AddDraftAdditionalReminder(new DateTimeOffset(2027, 1, 14, 9, 0, 0, TimeSpan.Zero)));
            Assert.True(vm.DraftReminderEnabled);
            Assert.Empty(vm.DraftAdditionalReminders);
            Assert.True(vm.AddDraftAdditionalReminder(new DateTimeOffset(2027, 1, 14, 10, 0, 0, TimeSpan.Zero)));
            Assert.True(vm.AddDraftAdditionalReminder(new DateTimeOffset(2027, 1, 14, 11, 0, 0, TimeSpan.Zero)));
            Assert.True(vm.AddDraftAdditionalReminder(new DateTimeOffset(2027, 1, 14, 12, 0, 0, TimeSpan.Zero)));
            Assert.True(vm.AddDraftAdditionalReminder(new DateTimeOffset(2027, 1, 14, 13, 0, 0, TimeSpan.Zero)));
            Assert.False(vm.AddDraftAdditionalReminder(new DateTimeOffset(2027, 1, 14, 14, 0, 0, TimeSpan.Zero)));
            Assert.Equal(4, vm.DraftAdditionalReminders.Count);

            var removeId = vm.DraftAdditionalReminders[0].Id;
            Assert.True(vm.RemoveDraftAdditionalReminder(removeId));
            Assert.Equal(3, vm.DraftAdditionalReminders.Count);

            await vm.SaveSelectedTaskDraftAsync();
            var saved = vm.GetAllTasksSnapshot().Single(t => t.Id == taskId);
            Assert.Equal(4, saved.EffectiveReminders.Count);
            Assert.Equal(3, saved.AdditionalReminders.Count);
        }
        finally
        {
            if (Directory.Exists(tempRoot))
                Directory.Delete(tempRoot, recursive: true);
        }
    }

    private sealed class ThrowingSyncApiClient : ITodoApiClient
    {
        private int _syncCalls;
        public string DeploymentKey => "official";

        public Task<SyncResponse> SyncPageAsync(string cursor, int limit, string expectedSubject, CancellationToken cancellationToken = default)
        {
            _syncCalls++;
            if (_syncCalls == 1)
                return Task.FromResult(new SyncResponse { Records = [], Cursor = "1", HasMore = false });
            throw new YunleAuthException(YunleAuthErrorCode.InvalidGrant, "session not found", 400, "invalid_grant");
        }

        public Task<MutationResponse> ApplyMutationAsync(OutboxMutation mutation, string expectedSubject, CancellationToken cancellationToken = default)
        {
            throw new TodoApiException(422, "validation_error", "rejected by server");
        }
    }

    [Fact]
    public async Task ViewModel_SyncNowPreservesWrappedNoticesAndLocalizesReauthBannerLifecycle()
    {
        var tempRoot = Path.Combine(Path.GetTempPath(), $"yunle-vm-reauth-{Guid.NewGuid():N}");
        try
        {
            await using var repo = new TodoRepository(tempRoot);
            var engine = new TodoSyncEngine(new ThrowingSyncApiClient());
            var vm = new TodoWorkspaceViewModel(repo, () => engine, () => new DateOnly(2027, 1, 14));
            var auth = new AuthSnapshot(AuthSessionStatus.Authenticated, "uid-reauth");
            await vm.InitializeAsync(TodoDeploymentConfig.Official, auth);

            await repo.CreateTaskAsync("触发推送通知");
            await vm.SyncNowAsync();

            Assert.True(vm.Notices.Count >= 2);
            Assert.Contains(vm.Notices, n => n.Kind == SyncNoticeKind.Error && n.Message.Contains("rejected by server", StringComparison.Ordinal));
            Assert.DoesNotContain(vm.Notices, n => n.Message.Contains("session not found", StringComparison.OrdinalIgnoreCase));

            await vm.ApplyAuthChangeAsync(
                TodoDeploymentConfig.Official,
                new AuthSnapshot(AuthSessionStatus.ReauthRequired, "uid-reauth", ErrorMessage: "session not found"),
                triggerSync: false);
            Assert.False(string.IsNullOrWhiteSpace(vm.StatusBannerMessage));
            Assert.DoesNotContain("session not found", vm.StatusBannerMessage, StringComparison.OrdinalIgnoreCase);

            await vm.ApplyAuthChangeAsync(TodoDeploymentConfig.Official, auth, triggerSync: false);
            Assert.Null(vm.StatusBannerMessage);

            await vm.ApplyAuthChangeAsync(
                TodoDeploymentConfig.Official,
                new AuthSnapshot(AuthSessionStatus.ReauthRequired, "uid-reauth", ErrorMessage: "refresh token expired"),
                triggerSync: false);
            Assert.False(string.IsNullOrWhiteSpace(vm.StatusBannerMessage));
            await vm.ApplyAuthChangeAsync(TodoDeploymentConfig.Official, AuthSnapshot.Guest, triggerSync: false);
            Assert.Null(vm.StatusBannerMessage);

            // Background reauth status update preserves SelectedTask and unsaved inspector draft edits.
            await vm.ApplyAuthChangeAsync(TodoDeploymentConfig.Official, auth, triggerSync: false);
            var draftTaskId = await repo.CreateTaskAsync("草稿任务");
            await vm.ReloadSnapshotAsync();
            var draftTask = vm.GetAllTasksSnapshot().Single(t => t.Id == draftTaskId);
            vm.SelectTask(draftTask);
            vm.DraftTitle = "未保存编辑";
            vm.UpdateAuthStatusPreservingSelection(
                TodoDeploymentConfig.Official,
                new AuthSnapshot(AuthSessionStatus.ReauthRequired, "uid-reauth", ErrorMessage: "session not found"));
            Assert.Equal(AuthSessionStatus.ReauthRequired, vm.AuthStatus);
            Assert.Equal(draftTaskId, vm.SelectedTask?.Id);
            Assert.Equal("未保存编辑", vm.DraftTitle);
            Assert.DoesNotContain("session not found", vm.StatusBannerMessage, StringComparison.OrdinalIgnoreCase);
        }
        finally
        {
            if (Directory.Exists(tempRoot))
                Directory.Delete(tempRoot, recursive: true);
        }
    }

    [Fact]
    public void TodoStatusPresentation_And_TaskItemStatus_WorkAsSpecified()
    {
        Assert.Equal("未开始", TodoStatusPresentation.GetDisplayLabel(TodoStatus.NotStarted));
        Assert.Equal("进行中", TodoStatusPresentation.GetDisplayLabel(TodoStatus.InProgress));
        Assert.Equal("已完成", TodoStatusPresentation.GetDisplayLabel(TodoStatus.Completed));
        Assert.Equal("等待他人", TodoStatusPresentation.GetDisplayLabel(TodoStatus.WaitingOnOthers));
        Assert.Equal("已推迟", TodoStatusPresentation.GetDisplayLabel(TodoStatus.Deferred));

        Assert.Null(TodoStatusPresentation.GetSecondaryBadgeLabel(TodoStatus.NotStarted));
        Assert.Null(TodoStatusPresentation.GetSecondaryBadgeLabel(TodoStatus.Completed));
        Assert.Equal("进行中", TodoStatusPresentation.GetSecondaryBadgeLabel(TodoStatus.InProgress));
        Assert.Equal("等待他人", TodoStatusPresentation.GetSecondaryBadgeLabel(TodoStatus.WaitingOnOthers));
        Assert.Equal("已推迟", TodoStatusPresentation.GetSecondaryBadgeLabel(TodoStatus.Deferred));

        Assert.False(TodoStatusPresentation.HasSecondaryBadge(TodoStatus.NotStarted));
        Assert.False(TodoStatusPresentation.HasSecondaryBadge(TodoStatus.Completed));
        Assert.True(TodoStatusPresentation.HasSecondaryBadge(TodoStatus.InProgress));
        Assert.True(TodoStatusPresentation.HasSecondaryBadge(TodoStatus.WaitingOnOthers));
        Assert.True(TodoStatusPresentation.HasSecondaryBadge(TodoStatus.Deferred));

        Assert.Equal(TodoStatus.InProgress, TodoStatusPresentation.ResolveDisplayedStatus(TodoStatus.InProgress, isVisuallyCompleted: false));
        Assert.Equal(TodoStatus.Completed, TodoStatusPresentation.ResolveDisplayedStatus(TodoStatus.InProgress, isVisuallyCompleted: true));
        Assert.Equal(TodoStatus.Completed, TodoStatusPresentation.ResolveDisplayedStatus(TodoStatus.WaitingOnOthers, isVisuallyCompleted: true));
        Assert.Equal(TodoStatus.Completed, TodoStatusPresentation.ResolveDisplayedStatus(TodoStatus.Deferred, isVisuallyCompleted: true));

        Assert.False(TodoStatusPresentation.HasTaskRowMetadata(TodoStatus.NotStarted, false, false));
        Assert.False(TodoStatusPresentation.HasTaskRowMetadata(TodoStatus.Completed, false, false));
        Assert.True(TodoStatusPresentation.HasTaskRowMetadata(TodoStatus.InProgress, false, false));
        Assert.True(TodoStatusPresentation.HasTaskRowMetadata(TodoStatus.Deferred, false, false));
        Assert.True(TodoStatusPresentation.HasTaskRowMetadata(TodoStatus.NotStarted, false, true));

        var item = new TodoTaskItem(
            Id: "task-status-test",
            Value: new TodoTaskValue { Title = "状态测试", Status = TodoStatus.WaitingOnOthers },
            Version: 1,
            UpdatedAt: "2026-12-31T00:00:00Z");
        Assert.Equal(TodoStatus.WaitingOnOthers, item.Status);
    }
}
