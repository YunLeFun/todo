using Windows.ApplicationModel;

namespace YunleTodo.App.Services;

public enum StartupStatusSummary
{
    Enabled,
    DisabledByUser,
    DisabledByPolicy,
    Unavailable,
}

/// <summary>
/// Manages MSIX `Windows.ApplicationModel.StartupTask` (TaskId: YunleTodoStartupTask), opt-in by default.
/// </summary>
public static class WindowsStartupService
{
    public const string TaskId = "YunleTodoStartupTask";

    public static async Task<StartupStatusSummary> GetStatusAsync()
    {
        try
        {
            var task = await StartupTask.GetAsync(TaskId);
            return MapState(task.State);
        }
        catch
        {
            return StartupStatusSummary.Unavailable;
        }
    }

    public static async Task<StartupStatusSummary> SetEnabledAsync(bool enable)
    {
        try
        {
            var task = await StartupTask.GetAsync(TaskId);
            if (enable)
            {
                var next = await task.RequestEnableAsync();
                return MapState(next);
            }

            task.Disable();
            return MapState(task.State);
        }
        catch
        {
            return StartupStatusSummary.Unavailable;
        }
    }

    private static StartupStatusSummary MapState(StartupTaskState state) => state switch
    {
        StartupTaskState.Enabled or StartupTaskState.EnabledByPolicy => StartupStatusSummary.Enabled,
        StartupTaskState.DisabledByPolicy => StartupStatusSummary.DisabledByPolicy,
        _ => StartupStatusSummary.DisabledByUser,
    };
}
