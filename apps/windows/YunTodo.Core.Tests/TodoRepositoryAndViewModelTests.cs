using System.Text.Json;
using Xunit;
using Yunle.Auth;
using YunTodo.Core.Config;
using YunTodo.Core.Models;
using YunTodo.Core.Repository;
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
        var futureId = await repo.CreateTaskAsync("未来", dueDate: tomorrow, addToMyDay: false, today: today);
        await vm.ReloadSnapshotAsync();

        vm.SelectSmartFilter(TodoSmartFilter.MyDay);
        Assert.Equal(4, vm.MyDayCount);
        Assert.Equal(4, vm.ActiveTasks.Count);

        vm.MyDayDisplayMode = MyDayDisplayMode.TodayOnly;
        Assert.Equal(2, vm.MyDayCount);
        Assert.Equal(new[] { manualId, dueTodayId }.OrderBy(x => x), vm.ActiveTasks.Select(t => t.Id).OrderBy(x => x));

        vm.MyDayDisplayMode = MyDayDisplayMode.ManualOnly;
        Assert.Equal(1, vm.MyDayCount);
        Assert.Equal(new[] { manualId }, vm.ActiveTasks.Select(t => t.Id));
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
}
