using System.Text.Json;
using Xunit;
using Yunle.Auth;
using YunleTodo.Core.Config;
using YunleTodo.Core.Models;
using YunleTodo.Core.Repository;
using YunleTodo.Core.Storage;
using YunleTodo.Core.Sync;
using YunleTodo.Core.ViewModels;

namespace YunleTodo.Core.Tests;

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
}
