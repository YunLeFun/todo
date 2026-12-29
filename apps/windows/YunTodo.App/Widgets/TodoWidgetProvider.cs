using System.Collections.Concurrent;
using System.Runtime.InteropServices;
using System.Text.Json;
using Microsoft.Windows.Widgets.Providers;
using Windows.System;
using Yunle.Auth.WinUI;
using YunTodo.App.Services;
using YunTodo.Core.Config;
using YunTodo.Core.Models;
using YunTodo.Core.Repository;
using YunTodo.Core.Storage;
using YunTodo.Core.Widgets;

namespace YunTodo.App.Widgets;

/// <summary>
/// Out-of-process Windows 11 Adaptive Card widget provider for YunTodo.
/// Reads active partition identity passively from storage (never refreshes OAuth tokens)
/// and mutates local personal SQLite + outbox when toggling completion.
/// </summary>
[Guid("7F3A1D4B-9C2E-4A81-B6F0-2E91C4A58D10")]
public sealed class TodoWidgetProvider : IWidgetProvider
{
    public const string ProviderClsid = "7F3A1D4B-9C2E-4A81-B6F0-2E91C4A58D10";
    private static readonly ConcurrentDictionary<string, byte> ActiveWidgets = new(StringComparer.Ordinal);
    private static readonly ManualResetEventSlim NoWidgetsEvent = new(initialState: false);

    public static void WaitUntilDisposedOrIdle()
    {
        NoWidgetsEvent.Wait();
    }

    public static void TryPushRefreshAllWidgets()
    {
        try
        {
            var widgetIds = WidgetManager.GetDefault().GetWidgetIds();
            if (widgetIds is null)
                return;

            foreach (var id in widgetIds)
                UpdateWidgetSync(id);
        }
        catch
        {
            // Ignore when Windows Widgets Host is unavailable or running unpackaged.
        }
    }

    public void CreateWidget(WidgetContext widgetContext)
    {
        ActiveWidgets.TryAdd(widgetContext.Id, 0);
        NoWidgetsEvent.Reset();
        UpdateWidgetSync(widgetContext.Id);
    }

    public void DeleteWidget(string widgetId, string customState)
    {
        ActiveWidgets.TryRemove(widgetId, out _);
        if (ActiveWidgets.IsEmpty)
            NoWidgetsEvent.Set();
    }

    public void Activate(WidgetContext widgetContext)
    {
        ActiveWidgets.TryAdd(widgetContext.Id, 0);
        NoWidgetsEvent.Reset();
        UpdateWidgetSync(widgetContext.Id);
    }

    public void Deactivate(string widgetContextId)
    {
    }

    public void OnWidgetContextChanged(WidgetContextChangedArgs contextChangedArgs)
    {
        UpdateWidgetSync(contextChangedArgs.WidgetContext.Id);
    }

    public void OnActionInvoked(WidgetActionInvokedArgs actionInvokedArgs)
    {
        var verb = actionInvokedArgs.Verb;
        var widgetId = actionInvokedArgs.WidgetContext.Id;

        if (string.Equals(verb, "completeTask", StringComparison.OrdinalIgnoreCase))
        {
            var (taskId, partitionToken) = TryExtractActionPayload(actionInvokedArgs.Data);
            if (!string.IsNullOrWhiteSpace(taskId))
            {
                CompleteTaskInActivePartitionAsync(taskId, partitionToken).GetAwaiter().GetResult();
                UpdateWidgetSync(widgetId);
            }
            return;
        }

        if (string.Equals(verb, "openApp", StringComparison.OrdinalIgnoreCase))
        {
            _ = Launcher.LaunchUriAsync(new Uri($"{TodoDeploymentConfig.BusinessDeepLinkScheme}://widget"));
        }
    }

    private static async Task CompleteTaskInActivePartitionAsync(string taskId, string? expectedPartitionToken)
    {
        var (partition, _) = await ResolvePassivePartitionAsync().ConfigureAwait(false);
        if (string.IsNullOrEmpty(expectedPartitionToken)
            || !string.Equals(partition.PartitionToken, expectedPartitionToken, StringComparison.Ordinal))
        {
            return;
        }

        await using var repo = new TodoRepository();
        await repo.InitializeAsync(partition).ConfigureAwait(false);
        if (await repo.MarkTaskCompletedAsync(taskId, DateOnly.FromDateTime(DateTime.Now)).ConfigureAwait(false))
        {
            var (current, _) = await ResolvePassivePartitionAsync().ConfigureAwait(false);
            if (current == partition)
                CompletionSound.Play();
        }
    }

    private static void UpdateWidgetSync(string widgetId)
    {
        try
        {
            var (templateJson, dataJson) = BuildCardJsonAsync().GetAwaiter().GetResult();
            var options = new WidgetUpdateRequestOptions(widgetId)
            {
                Template = templateJson,
                Data = dataJson,
            };
            WidgetManager.GetDefault().UpdateWidget(options);
        }
        catch
        {
            // Keep COM server resilient against transient host disconnects.
        }
    }

    private static async Task<(string TemplateJson, string DataJson)> BuildCardJsonAsync()
    {
        var (partition, accountLabel) = await ResolvePassivePartitionAsync().ConfigureAwait(false);
        await using var repo = new TodoRepository();
        await repo.InitializeAsync(partition).ConfigureAwait(false);
        var today = DateOnly.FromDateTime(DateTime.Now);
        var snapshot = await repo.LoadSnapshotAsync(today).ConfigureAwait(false);
        var myDayMode = new StartupViewPreferencesStore().GetMyDayDisplayMode();
        var payload = TodoWidgetCardBuilder.CreatePayload(snapshot, today, accountLabel, myDayMode: myDayMode);

        return (TodoWidgetCardBuilder.BuildAdaptiveCardTemplateJson(), TodoWidgetCardBuilder.BuildDataJson(payload));
    }

    private static async Task<(TodoPartitionKey Partition, string AccountLabel)> ResolvePassivePartitionAsync()
    {
        var deploymentStore = new DeploymentConfigStore();
        var deployment = await deploymentStore.LoadAsync().ConfigureAwait(false);
        var authStorage = new DpapiAuthSessionStorage();
        var persisted = await authStorage.LoadSessionAsync(deployment.StorageNamespace).ConfigureAwait(false);

        if (persisted is null || string.IsNullOrWhiteSpace(persisted.Subject))
            return (TodoPartitionKey.Guest(), "离线访客");

        var label = string.IsNullOrWhiteSpace(persisted.Profile.DisplayName)
            ? persisted.Subject
            : persisted.Profile.DisplayName;
        return (new TodoPartitionKey(deployment.DeploymentKey, persisted.Subject), label);
    }

    private static (string? TaskId, string? PartitionToken) TryExtractActionPayload(string? rawDataJson)
    {
        if (string.IsNullOrWhiteSpace(rawDataJson))
            return (null, null);

        try
        {
            using var doc = JsonDocument.Parse(rawDataJson);
            string? taskId = null;
            string? partitionToken = null;
            if (doc.RootElement.TryGetProperty("taskId", out var taskProp) && taskProp.ValueKind == JsonValueKind.String)
                taskId = taskProp.GetString();
            if (doc.RootElement.TryGetProperty("partitionToken", out var partProp) && partProp.ValueKind == JsonValueKind.String)
                partitionToken = partProp.GetString();
            return (taskId, partitionToken);
        }
        catch
        {
            // Ignore malformed Adaptive Card payload.
        }
        return (null, null);
    }
}
