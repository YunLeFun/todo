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
        Assert.Equal("生活", snapshot.Lists[0].Group?.Title);

        await repo.SetListGroupAsync(listId, null, null);
        snapshot = await repo.LoadSnapshotAsync(new DateOnly(2026, 12, 14));
        Assert.Null(snapshot.Lists[0].Group);

        var outbox = await repo.GetOutboxAsync();
        Assert.Single(outbox);
        Assert.True(outbox[0].RemoveGroup);
    }

    [Fact]
    public async Task SupportsCategoriesRemindersSnoozeAndMyDaySuggestions()
    {
        var today = new DateOnly(2026, 12, 14);
        await using var repo = new TodoRepository(_tempDir);
        var vm = new TodoWorkspaceViewModel(repo, () => null, () => today);
        await vm.InitializeAsync(TodoDeploymentConfig.Official, AuthSnapshot.Guest);

        var t1 = await repo.CreateTaskAsync("写周报", important: true, dueDate: today, addToMyDay: false, today: today);
        var t2 = await repo.CreateTaskAsync("已在我的一天", important: false, addToMyDay: true, today: today);

        await repo.UpdateTaskDetailsAsync(
            t1,
            categories: [" #工作 ", "工作", "紧急", ""],
            reminderDateTime: new TodoDateTime { DateTime = "2026-12-14T09:00:00Z", TimeZone = "UTC" },
            isReminderOn: true,
            today: today);

        await repo.SnoozeTaskReminderAsync(t1, new DateTimeOffset(2026, 12, 14, 9, 15, 0, TimeSpan.Zero));
        await vm.ReloadSnapshotAsync();

        Assert.Equal(["工作", "紧急"], vm.Categories.ToArray());

        var suggestions = vm.GetMyDaySuggestions();
        Assert.Single(suggestions);
        Assert.Equal(t1, suggestions[0].Id);

        vm.SelectCategoryFilter("紧急");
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
}
