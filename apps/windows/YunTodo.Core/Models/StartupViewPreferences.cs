using System.Text.Json;
using YunTodo.Core.ViewModels;

namespace YunTodo.Core.Models;

public enum MyDayDisplayMode
{
    IncludeOverdue,
    TodayOnly,
    ManualOnly,
}

public static class MyDayDisplayModeResolver
{
    public static IReadOnlyList<MyDayDisplayMode> OrderedOptions { get; } =
    [
        MyDayDisplayMode.IncludeOverdue,
        MyDayDisplayMode.TodayOnly,
        MyDayDisplayMode.ManualOnly,
    ];

    public static MyDayDisplayMode Parse(string? raw) => raw?.Trim() switch
    {
        "todayOnly" => MyDayDisplayMode.TodayOnly,
        "manualOnly" => MyDayDisplayMode.ManualOnly,
        _ => MyDayDisplayMode.IncludeOverdue,
    };

    public static string ToWireKey(MyDayDisplayMode mode) => mode switch
    {
        MyDayDisplayMode.TodayOnly => "todayOnly",
        MyDayDisplayMode.ManualOnly => "manualOnly",
        _ => "includeOverdue",
    };

    public static string GetDisplayLabel(MyDayDisplayMode mode) => mode switch
    {
        MyDayDisplayMode.TodayOnly => "手动 + 仅今日到期",
        MyDayDisplayMode.ManualOnly => "仅手动加入",
        _ => "手动 + 今日 + 逾期",
    };

    public static string GetShortLabel(MyDayDisplayMode mode) => GetDisplayLabel(mode);

    public static string GetDescription(MyDayDisplayMode mode) => mode switch
    {
        MyDayDisplayMode.TodayOnly => "手动加入与今天到期（不含历史逾期）",
        MyDayDisplayMode.ManualOnly => "仅显示手动加入「我的一天」的待办",
        _ => "手动加入、今天到期与已逾期（默认）",
    };
}

public enum StartupViewOption
{
    MyDay,
    Last,
    All,
    Inbox,
    Important,
    Planned,
}

public sealed record ResolvedStartupTarget(
    TodoSmartFilter Filter,
    string? CustomListId = null,
    string? TagFilter = null,
    string? PendingSharedListId = null);

public sealed class StartupViewPreferencesData
{
    public bool CompletionSoundEnabled { get; set; } = true;
    public string StartupView { get; set; } = "today";
    public string MyDayDisplayMode { get; set; } = "includeOverdue";
    public Dictionary<string, string> LastViewByPartition { get; set; } = new(StringComparer.Ordinal);

    public StartupViewPreferencesData Clone() => new()
    {
        CompletionSoundEnabled = CompletionSoundEnabled,
        StartupView = StartupView,
        MyDayDisplayMode = MyDayDisplayMode,
        LastViewByPartition = new Dictionary<string, string>(LastViewByPartition, StringComparer.Ordinal),
    };
}

public static class StartupViewResolver
{
    public static IReadOnlyList<StartupViewOption> OrderedOptions { get; } =
    [
        StartupViewOption.MyDay,
        StartupViewOption.Last,
        StartupViewOption.All,
        StartupViewOption.Inbox,
        StartupViewOption.Important,
        StartupViewOption.Planned,
    ];

    public static StartupViewOption ParseOption(string? raw) => raw?.Trim().ToLowerInvariant() switch
    {
        "last" => StartupViewOption.Last,
        "all" => StartupViewOption.All,
        "inbox" => StartupViewOption.Inbox,
        "important" => StartupViewOption.Important,
        "planned" => StartupViewOption.Planned,
        _ => StartupViewOption.MyDay,
    };

    public static string ToWireKey(StartupViewOption option) => option switch
    {
        StartupViewOption.Last => "last",
        StartupViewOption.All => "all",
        StartupViewOption.Inbox => "inbox",
        StartupViewOption.Important => "important",
        StartupViewOption.Planned => "planned",
        _ => "today",
    };

    public static string GetDisplayLabel(StartupViewOption option) => option switch
    {
        StartupViewOption.Last => "上次打开的视图",
        StartupViewOption.All => "全部待办",
        StartupViewOption.Inbox => "收集箱",
        StartupViewOption.Important => "重要",
        StartupViewOption.Planned => "计划中",
        _ => "我的一天",
    };

    public static string EncodePersonalView(TodoSmartFilter filter, string? listId, string? tag) => filter switch
    {
        TodoSmartFilter.CustomList when !string.IsNullOrWhiteSpace(listId) => $"list:{listId.Trim()}",
        TodoSmartFilter.Tag when !string.IsNullOrWhiteSpace(tag) => $"tag:{tag.Trim().TrimStart('#')}",
        TodoSmartFilter.Important => "important",
        TodoSmartFilter.Planned => "planned",
        TodoSmartFilter.All => "all",
        TodoSmartFilter.Inbox => "inbox",
        _ => "today",
    };

    public static string EncodeSharedView(string listId) => $"shared:{listId.Trim()}";

    public static ResolvedStartupTarget Resolve(
        StartupViewOption option,
        string? lastViewKey,
        IReadOnlySet<string> validListIds,
        IReadOnlySet<string> validTags,
        bool isAuthenticated)
    {
        switch (option)
        {
            case StartupViewOption.All:
                return new ResolvedStartupTarget(TodoSmartFilter.All);
            case StartupViewOption.Inbox:
                return new ResolvedStartupTarget(TodoSmartFilter.Inbox);
            case StartupViewOption.Important:
                return new ResolvedStartupTarget(TodoSmartFilter.Important);
            case StartupViewOption.Planned:
                return new ResolvedStartupTarget(TodoSmartFilter.Planned);
            case StartupViewOption.MyDay:
                return new ResolvedStartupTarget(TodoSmartFilter.MyDay);
            case StartupViewOption.Last:
            default:
                break;
        }

        var raw = lastViewKey?.Trim();
        if (string.IsNullOrEmpty(raw))
            return new ResolvedStartupTarget(TodoSmartFilter.MyDay);

        if (raw.StartsWith("list:", StringComparison.OrdinalIgnoreCase))
        {
            var id = raw["list:".Length..].Trim();
            if (!string.IsNullOrEmpty(id))
            {
                var matched = validListIds.FirstOrDefault(candidate =>
                    string.Equals(candidate, id, StringComparison.OrdinalIgnoreCase));
                if (matched is not null)
                    return new ResolvedStartupTarget(TodoSmartFilter.CustomList, CustomListId: matched);
            }
            return new ResolvedStartupTarget(TodoSmartFilter.MyDay);
        }

        if (raw.StartsWith("tag:", StringComparison.OrdinalIgnoreCase))
        {
            var tag = raw["tag:".Length..].Trim().TrimStart('#');
            if (!string.IsNullOrEmpty(tag))
            {
                var matched = validTags.FirstOrDefault(candidate =>
                    string.Equals(candidate, tag, StringComparison.OrdinalIgnoreCase));
                if (matched is not null)
                    return new ResolvedStartupTarget(TodoSmartFilter.Tag, TagFilter: matched);
            }
            return new ResolvedStartupTarget(TodoSmartFilter.MyDay);
        }

        if (raw.StartsWith("shared:", StringComparison.OrdinalIgnoreCase))
        {
            var sharedId = raw["shared:".Length..].Trim();
            if (isAuthenticated && !string.IsNullOrEmpty(sharedId))
                return new ResolvedStartupTarget(TodoSmartFilter.MyDay, PendingSharedListId: sharedId);
            return new ResolvedStartupTarget(TodoSmartFilter.MyDay);
        }

        return raw.ToLowerInvariant() switch
        {
            "important" => new ResolvedStartupTarget(TodoSmartFilter.Important),
            "planned" => new ResolvedStartupTarget(TodoSmartFilter.Planned),
            "all" => new ResolvedStartupTarget(TodoSmartFilter.All),
            "inbox" => new ResolvedStartupTarget(TodoSmartFilter.Inbox),
            _ => new ResolvedStartupTarget(TodoSmartFilter.MyDay),
        };
    }
}

public sealed class StartupViewPreferencesStore
{
    private readonly string _filePath;
    private readonly Lock _lock = new();

    public StartupViewPreferencesStore(string? filePath = null)
    {
        _filePath = filePath ?? Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "YunLeFun",
            "Todo",
            "startup-view.json");
    }

    public StartupViewPreferencesData Load()
    {
        lock (_lock)
        {
            try
            {
                if (!File.Exists(_filePath))
                    return new StartupViewPreferencesData();

                var json = File.ReadAllText(_filePath);
                var parsed = JsonSerializer.Deserialize<StartupViewPreferencesData>(json, TodoJson.CamelCaseOptions);
                if (parsed is null)
                    return new StartupViewPreferencesData();

                return new StartupViewPreferencesData
                {
                    CompletionSoundEnabled = parsed.CompletionSoundEnabled,
                    StartupView = StartupViewResolver.ToWireKey(StartupViewResolver.ParseOption(parsed.StartupView)),
                    MyDayDisplayMode = MyDayDisplayModeResolver.ToWireKey(MyDayDisplayModeResolver.Parse(parsed.MyDayDisplayMode)),
                    LastViewByPartition = parsed.LastViewByPartition is null
                        ? new Dictionary<string, string>(StringComparer.Ordinal)
                        : new Dictionary<string, string>(parsed.LastViewByPartition, StringComparer.Ordinal),
                };
            }
            catch
            {
                return new StartupViewPreferencesData();
            }
        }
    }

    public void Save(StartupViewPreferencesData data)
    {
        var snapshot = data.Clone();
        snapshot.StartupView = StartupViewResolver.ToWireKey(StartupViewResolver.ParseOption(snapshot.StartupView));
        snapshot.MyDayDisplayMode = MyDayDisplayModeResolver.ToWireKey(MyDayDisplayModeResolver.Parse(snapshot.MyDayDisplayMode));
        lock (_lock)
        {
            try
            {
                var dir = Path.GetDirectoryName(_filePath);
                if (!string.IsNullOrWhiteSpace(dir))
                    Directory.CreateDirectory(dir);

                var payload = JsonSerializer.Serialize(snapshot, TodoJson.CamelCaseOptions);
                var tmpPath = $"{_filePath}.{Guid.NewGuid():N}.tmp";
                try
                {
                    File.WriteAllText(tmpPath, payload);
                    File.Move(tmpPath, _filePath, overwrite: true);
                }
                finally
                {
                    if (File.Exists(tmpPath))
                    {
                        try { File.Delete(tmpPath); } catch { }
                    }
                }
            }
            catch
            {
                // Ignore non-critical IO failures when saving startup preferences.
            }
        }
    }

    public StartupViewOption GetOption() => StartupViewResolver.ParseOption(Load().StartupView);

    public void SetOption(StartupViewOption option)
    {
        var data = Load();
        data.StartupView = StartupViewResolver.ToWireKey(option);
        Save(data);
    }

    public MyDayDisplayMode GetMyDayDisplayMode() => MyDayDisplayModeResolver.Parse(Load().MyDayDisplayMode);

    public void SetMyDayDisplayMode(MyDayDisplayMode mode)
    {
        var data = Load();
        data.MyDayDisplayMode = MyDayDisplayModeResolver.ToWireKey(mode);
        Save(data);
    }

    public string? GetLastView(string partitionToken)
    {
        if (string.IsNullOrWhiteSpace(partitionToken))
            return null;
        return Load().LastViewByPartition.GetValueOrDefault(partitionToken);
    }

    public void SetLastView(string partitionToken, string viewKey)
    {
        if (string.IsNullOrWhiteSpace(partitionToken) || string.IsNullOrWhiteSpace(viewKey))
            return;
        var data = Load();
        data.LastViewByPartition[partitionToken] = viewKey.Trim();
        Save(data);
    }
}
