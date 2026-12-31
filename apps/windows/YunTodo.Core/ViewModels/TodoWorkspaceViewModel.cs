using System.Collections.ObjectModel;
using System.Globalization;
using CommunityToolkit.Mvvm.ComponentModel;
using Yunle.Auth;
using YunTodo.Core.Auth;
using YunTodo.Core.Backup;
using YunTodo.Core.Config;
using YunTodo.Core.Models;
using YunTodo.Core.Repository;
using YunTodo.Core.Storage;
using YunTodo.Core.Sync;

namespace YunTodo.Core.ViewModels;

public enum PlannedHorizon
{
    Overdue,
    Today,
    Tomorrow,
    Later,
}

public sealed record PlannedTaskSection(
    PlannedHorizon Horizon,
    string Label,
    IReadOnlyList<TodoTaskItem> Tasks);

public enum TodoSmartFilter
{
    MyDay,
    Important,
    Planned,
    All,
    Inbox,
    CustomList,
    Tag,
}

public enum TodoSortMode
{
    Default,
    Updated,
    Created,
    DueDate,
    Importance,
    Manual,
}

public sealed class TodoWorkspaceViewModel : ObservableObject
{
    private readonly TodoRepository _repository;
    private readonly Func<TodoSyncEngine?> _syncEngineProvider;
    private readonly Func<DateOnly> _todayProvider;
    private readonly Action? _playCompletionSound;

    private TodoSmartFilter _currentFilter = TodoSmartFilter.MyDay;
    private readonly Dictionary<string, TodoTaskSortOptions> _sortByKey = new(StringComparer.OrdinalIgnoreCase);
    private MyDayDisplayMode _myDayDisplayMode = MyDayDisplayMode.IncludeOverdue;

    public string ViewPreferenceKey(string route) => $"{ActivePartition.PartitionToken}:{route}";

    public TodoTaskSortOptions GetSortOptions(string? sharedListId = null)
    {
        var route = sharedListId is null ? CurrentViewModeStorageKey : $"shared:{sharedListId}";
        if (_sortByKey.TryGetValue(ViewPreferenceKey(route), out var saved)
            && (sharedListId is null || saved.Mode is not (TodoSortMode.Manual or TodoSortMode.Default)))
            return saved;
        return new TodoTaskSortOptions(sharedListId is null ? TodoSortMode.Default : TodoSortMode.Updated);
    }

    public TodoSortMode SortMode
    {
        get => GetSortOptions().Mode;
        set => SetSortOptions(GetSortOptions() with { Mode = value });
    }

    public bool IgnoreOrganizing
    {
        get => GetSortOptions().IgnoreOrganizing;
        set => SetSortOptions(GetSortOptions() with { IgnoreOrganizing = value });
    }

    public void SetSortOptions(TodoTaskSortOptions options, string? sharedListId = null)
    {
        var previous = GetSortOptions(sharedListId);
        if (previous == options)
            return;
        var route = sharedListId is null ? CurrentViewModeStorageKey : $"shared:{sharedListId}";
        _sortByKey[ViewPreferenceKey(route)] = options;
        if (sharedListId is null && _viewModeByKey.Remove(route, out var legacy))
            _viewModeByKey.TryAdd(ViewPreferenceKey(route), legacy);
        if (sharedListId is null)
        {
            NotifySortChanges(previous);
            ApplyCurrentFilter();
        }
    }

    private void NotifySortChanges(TodoTaskSortOptions previous)
    {
        var current = GetSortOptions();
        if (previous.Mode != current.Mode)
            OnPropertyChanged(nameof(SortMode));
        if (previous.IgnoreOrganizing != current.IgnoreOrganizing)
            OnPropertyChanged(nameof(IgnoreOrganizing));
    }

    public void LoadSortOptions(IReadOnlyDictionary<string, TodoTaskSortOptions>? saved)
    {
        if (saved is null)
            return;
        var previous = GetSortOptions();
        foreach (var (key, options) in saved)
            if (options is not null && Enum.IsDefined(options.Mode))
                _sortByKey[key] = options;
        NotifySortChanges(previous);
        ApplyCurrentFilter();
    }

    public IReadOnlyDictionary<string, TodoTaskSortOptions> ExportSortOptions() =>
        new Dictionary<string, TodoTaskSortOptions>(_sortByKey, StringComparer.OrdinalIgnoreCase);

    private string? _selectedListId;
    private string? _selectedTagFilter;
    private string _searchQuery = "";
    private TodoTagFilter _inViewTagFilter = TodoTagFilter.All;
    private readonly Dictionary<string, TodoTaskViewMode> _viewModeByKey = new(StringComparer.OrdinalIgnoreCase);
    private int _uncategorizedCount;
    private TodoTaskItem? _selectedTask;
    private string _draftTitle = "";
    private string _draftNote = "";
    private DateTimeOffset? _draftDueDate;
    private TodoRecurrencePreset _draftRecurrencePreset = TodoRecurrencePreset.None;
    private string? _draftListId;
    private string _draftTagsText = "";
    private bool _draftReminderEnabled;
    private DateTimeOffset? _draftReminderDate;
    private TimeSpan _draftReminderTime = new(9, 0, 0);

    private AuthSessionStatus _authStatus = AuthSessionStatus.Guest;
    private string _accountDisplayName = "离线访客";
    private string? _accountAvatarUrl;
    private string _partitionLabel = "guest";
    private string _deploymentOriginDisplay = TodoDeploymentConfig.OfficialApiOrigin;
    private bool _isSyncing;
    private string _lastSyncedText = "未同步";
    private int _migratableGuestCount;
    private int _pendingOutboxCount;
    private int _myDayCount;
    private int _importantCount;
    private int _plannedCount;
    private int _overdueCount;
    private int _allActiveCount;
    private int _inboxCount;
    private string _currentViewTitle = "我的一天";
    private string? _statusBannerMessage;
    private string? _reauthBannerMessage;
    private (string DeploymentKey, string Subject, AuthReauthReason Reason)? _knownReauthReason;

    public bool IsReauthBannerActive =>
        _reauthBannerMessage is not null
        && string.Equals(StatusBannerMessage, _reauthBannerMessage, StringComparison.Ordinal);

    private List<TodoTaskItem> _allTasks = [];
    private Dictionary<string, string> _listTitleById = new(StringComparer.OrdinalIgnoreCase);
    private Dictionary<string, int> _tagActiveCountByKey = new(StringComparer.OrdinalIgnoreCase);
    private readonly object _syncCoalesceLock = new();
    private Task<SyncRunResult?>? _inFlightSyncTask;
    private bool _trailingSyncRequested;
    private long _publishedSnapshotSequence;
    private long _publishedPartitionGeneration = -1;

    public event EventHandler? SnapshotReloaded;

    public ObservableCollection<TodoListItem> CustomLists { get; } = [];
    public ListSidebarLayout Sidebar { get; private set; } = new([], ListGroupPreferences.Empty);
    public long SidebarGeneration => _publishedPartitionGeneration;
    public ObservableCollection<TodoListGroupBucket> ListGroupBuckets { get; } = [];
    public ObservableCollection<TodoListItem> UngroupedLists { get; } = [];
    public ObservableCollection<TodoTaskItem> ActiveTasks { get; } = [];
    public ObservableCollection<TodoTaskItem> CompletedTasks { get; } = [];
    public ObservableCollection<TodoChecklistItem> SelectedChecklistItems { get; } = [];
    public ObservableCollection<TodoReminderEntry> DraftAdditionalReminders { get; } = [];
    public ObservableCollection<TodoCloudAttachment> SelectedAttachments { get; } = [];
    public ObservableCollection<string> Tags { get; } = [];
    public ObservableCollection<TodoTagCountItem> CurrentViewTags { get; } = [];
    public ObservableCollection<SyncNotice> Notices { get; } = [];

    public TodoTagFilter InViewTagFilter
    {
        get => _inViewTagFilter;
        private set
        {
            if (SetProperty(ref _inViewTagFilter, value))
                OnPropertyChanged(nameof(SelectedTagFilter));
        }
    }

    public int UncategorizedCount
    {
        get => _uncategorizedCount;
        private set => SetProperty(ref _uncategorizedCount, value);
    }

    public string ActiveViewKey => _currentFilter switch
    {
        TodoSmartFilter.CustomList => $"personal:list:{_selectedListId ?? ""}",
        TodoSmartFilter.Tag => $"personal:tag:{_selectedTagFilter ?? ""}",
        _ => $"personal:{_currentFilter}",
    };

    public string CurrentViewModeStorageKey => _currentFilter switch
    {
        TodoSmartFilter.CustomList when !string.IsNullOrWhiteSpace(_selectedListId) => $"personal:list:{_selectedListId}",
        TodoSmartFilter.Tag when !string.IsNullOrWhiteSpace(_selectedTagFilter) => $"personal:tag:{_selectedTagFilter}",
        _ => $"personal:{_currentFilter.ToString().ToLowerInvariant()}",
    };

    public TodoTaskViewMode CurrentViewMode =>
        _viewModeByKey.TryGetValue(ViewPreferenceKey(CurrentViewModeStorageKey), out var mode)
            ? mode
            : _viewModeByKey.GetValueOrDefault(CurrentViewModeStorageKey, TodoTaskViewMode.Flat);

    public void LoadViewModes(IReadOnlyDictionary<string, string>? saved)
    {
        if (saved is null)
            return;
        foreach (var kvp in saved)
        {
            if (Enum.TryParse<TodoTaskViewMode>(kvp.Value, ignoreCase: true, out var mode))
                _viewModeByKey[kvp.Key] = mode;
        }
        OnPropertyChanged(nameof(CurrentViewMode));
    }

    public IReadOnlyDictionary<string, string> ExportViewModes() =>
        _viewModeByKey.ToDictionary(kvp => kvp.Key, kvp => kvp.Value.ToString(), StringComparer.OrdinalIgnoreCase);

    public void SetViewMode(TodoTaskViewMode mode)
    {
        _viewModeByKey.Remove(CurrentViewModeStorageKey);
        _viewModeByKey[ViewPreferenceKey(CurrentViewModeStorageKey)] = mode;
        OnPropertyChanged(nameof(CurrentViewMode));
    }

    public void SetInViewTagFilter(TodoTagFilter filter)
    {
        if (SetProperty(ref _inViewTagFilter, filter))
            ApplyCurrentFilter();
    }

    public IReadOnlyList<TagGroupBucket<TodoTaskItem>> GetActiveTagGroups(string? searchQuery = null) =>
        TodoTagHelper.GroupTasksByTag(
            ActiveTasks,
            t => t.Tags,
            tagFilter: _inViewTagFilter,
            searchQuery: searchQuery ?? _searchQuery);

    public DateOnly Today => _todayProvider();

    public string SearchQuery
    {
        get => _searchQuery;
        set
        {
            var normalized = value ?? "";
            if (SetProperty(ref _searchQuery, normalized))
                ApplyCurrentFilter();
        }
    }

    public string ResolveListTitle(string? listId)
    {
        if (string.IsNullOrWhiteSpace(listId))
            return "任务";
        return _listTitleById.TryGetValue(listId, out var title) ? title : "任务";
    }

    public int GetTagActiveCount(string tag)
    {
        var key = TodoTagHelper.TagKey(tag);
        if (string.IsNullOrEmpty(key))
            return 0;
        return _tagActiveCountByKey.TryGetValue(key, out var count) ? count : 0;
    }

    public TodoSmartFilter CurrentFilter
    {
        get => _currentFilter;
        private set
        {
            if (SetProperty(ref _currentFilter, value) && SelectedTask is not null)
                SelectTask(null);
        }
    }

    public string? SelectedListId
    {
        get => _selectedListId;
        private set
        {
            if (SetProperty(ref _selectedListId, value) && SelectedTask is not null)
                SelectTask(null);
        }
    }

    public string? SelectedTagFilter
    {
        get => _selectedTagFilter;
        private set
        {
            if (SetProperty(ref _selectedTagFilter, value) && SelectedTask is not null)
                SelectTask(null);
        }
    }

    public TodoTaskItem? SelectedTask
    {
        get => _selectedTask;
        private set
        {
            if (SetProperty(ref _selectedTask, value))
            {
                OnPropertyChanged(nameof(HasSelectedTask));
                OnPropertyChanged(nameof(IsSelectedTaskInMyDay));
                OnPropertyChanged(nameof(IsSelectedTaskImportant));
                OnPropertyChanged(nameof(IsSelectedTaskCompleted));
            }
        }
    }

    public bool HasSelectedTask => _selectedTask is not null;

    public bool IsSelectedTaskInMyDay =>
        _selectedTask is not null && string.Equals(_selectedTask.MyDayDate, TodoJson.FormatDateKey(_todayProvider()), StringComparison.Ordinal);

    public bool IsSelectedTaskImportant => _selectedTask?.IsImportant == true;
    public bool IsSelectedTaskCompleted => _selectedTask?.IsCompleted == true;

    public string DraftTitle
    {
        get => _draftTitle;
        set => SetProperty(ref _draftTitle, value);
    }

    public string DraftNote
    {
        get => _draftNote;
        set => SetProperty(ref _draftNote, value);
    }

    public DateTimeOffset? DraftDueDate
    {
        get => _draftDueDate;
        set => SetProperty(ref _draftDueDate, value);
    }

    public TodoRecurrencePreset DraftRecurrencePreset
    {
        get => _draftRecurrencePreset;
        set => SetProperty(ref _draftRecurrencePreset, value);
    }

    public string? DraftListId
    {
        get => _draftListId;
        set => SetProperty(ref _draftListId, value);
    }

    public string DraftTagsText
    {
        get => _draftTagsText;
        set => SetProperty(ref _draftTagsText, value);
    }

    public bool DraftReminderEnabled
    {
        get => _draftReminderEnabled;
        set => SetProperty(ref _draftReminderEnabled, value);
    }

    public DateTimeOffset? DraftReminderDate
    {
        get => _draftReminderDate;
        set => SetProperty(ref _draftReminderDate, value);
    }

    public TimeSpan DraftReminderTime
    {
        get => _draftReminderTime;
        set => SetProperty(ref _draftReminderTime, value);
    }

    public AuthSessionStatus AuthStatus
    {
        get => _authStatus;
        private set => SetProperty(ref _authStatus, value);
    }

    public string AccountDisplayName
    {
        get => _accountDisplayName;
        private set => SetProperty(ref _accountDisplayName, value);
    }

    public string? AccountAvatarUrl
    {
        get => _accountAvatarUrl;
        private set => SetProperty(ref _accountAvatarUrl, value);
    }

    public string PartitionLabel
    {
        get => _partitionLabel;
        private set => SetProperty(ref _partitionLabel, value);
    }

    public string DeploymentOriginDisplay
    {
        get => _deploymentOriginDisplay;
        private set => SetProperty(ref _deploymentOriginDisplay, value);
    }

    public bool IsSyncing
    {
        get => _isSyncing;
        private set => SetProperty(ref _isSyncing, value);
    }

    public string LastSyncedText
    {
        get => _lastSyncedText;
        private set => SetProperty(ref _lastSyncedText, value);
    }

    public int MigratableGuestCount
    {
        get => _migratableGuestCount;
        private set
        {
            if (SetProperty(ref _migratableGuestCount, value))
                OnPropertyChanged(nameof(HasMigratableGuestData));
        }
    }

    public bool HasMigratableGuestData => _migratableGuestCount > 0;

    public int PendingOutboxCount
    {
        get => _pendingOutboxCount;
        private set => SetProperty(ref _pendingOutboxCount, value);
    }

    public MyDayDisplayMode MyDayDisplayMode
    {
        get => _myDayDisplayMode;
        set
        {
            if (SetProperty(ref _myDayDisplayMode, value))
            {
                var today = _todayProvider();
                MyDayCount = _allTasks.Count(t => !t.IsCompleted && t.MatchesMyDayDisplayMode(today, _myDayDisplayMode));
                ApplyCurrentFilter();
            }
        }
    }

    public int MyDayCount
    {
        get => _myDayCount;
        private set => SetProperty(ref _myDayCount, value);
    }

    public int ImportantCount
    {
        get => _importantCount;
        private set => SetProperty(ref _importantCount, value);
    }

    public int PlannedCount
    {
        get => _plannedCount;
        private set => SetProperty(ref _plannedCount, value);
    }

    public int OverdueCount
    {
        get => _overdueCount;
        private set => SetProperty(ref _overdueCount, value);
    }

    public int AllActiveCount
    {
        get => _allActiveCount;
        private set => SetProperty(ref _allActiveCount, value);
    }

    public int InboxCount
    {
        get => _inboxCount;
        private set => SetProperty(ref _inboxCount, value);
    }

    public string CurrentViewTitle
    {
        get => _currentViewTitle;
        private set => SetProperty(ref _currentViewTitle, value);
    }

    public string? StatusBannerMessage
    {
        get => _statusBannerMessage;
        set => SetProperty(ref _statusBannerMessage, value);
    }

    public TodoWorkspaceViewModel(
        TodoRepository repository,
        Func<TodoSyncEngine?> syncEngineProvider,
        Func<DateOnly>? todayProvider = null,
        Action? playCompletionSound = null)
    {
        _playCompletionSound = playCompletionSound;
        _repository = repository;
        _syncEngineProvider = syncEngineProvider;
        _todayProvider = todayProvider ?? (() => DateOnly.FromDateTime(DateTime.Now));
    }

    public async Task InitializeAsync(
        TodoDeploymentConfig deployment,
        AuthSnapshot authSnapshot,
        CancellationToken cancellationToken = default,
        AuthReauthReason? knownReauthReason = null)
    {
        ApplyAuthAndDeployment(deployment, authSnapshot, knownReauthReason);
        var targetPartition = authSnapshot.Status == AuthSessionStatus.Guest || string.IsNullOrWhiteSpace(authSnapshot.Subject)
            ? TodoPartitionKey.Guest()
            : new TodoPartitionKey(deployment.DeploymentKey, authSnapshot.Subject);

        await _repository.InitializeAsync(targetPartition, cancellationToken);
        _publishedPartitionGeneration = -1;
        _publishedSnapshotSequence = 0;
        await ReloadSnapshotAsync(cancellationToken);
    }

    public async Task ApplyAuthChangeAsync(
        TodoDeploymentConfig deployment,
        AuthSnapshot authSnapshot,
        bool triggerSync = true,
        CancellationToken cancellationToken = default,
        AuthReauthReason? knownReauthReason = null)
    {
        ApplyAuthAndDeployment(deployment, authSnapshot, knownReauthReason);
        var targetPartition = authSnapshot.Status == AuthSessionStatus.Guest || string.IsNullOrWhiteSpace(authSnapshot.Subject)
            ? TodoPartitionKey.Guest()
            : new TodoPartitionKey(deployment.DeploymentKey, authSnapshot.Subject);

        var previousSort = GetSortOptions();
        var previousGroup = CurrentViewMode;
        await _repository.SwitchPartitionAsync(targetPartition, cancellationToken);
        NotifySortChanges(previousSort);
        if (CurrentViewMode != previousGroup)
            OnPropertyChanged(nameof(CurrentViewMode));
        _publishedPartitionGeneration = -1;
        _publishedSnapshotSequence = 0;
        SelectedTask = null;
        await ReloadSnapshotAsync(cancellationToken);

        if (triggerSync && authSnapshot.Status == AuthSessionStatus.Authenticated)
            await SyncNowAsync(cancellationToken);
    }

    public TodoPartitionKey ActivePartition => _repository.ActivePartition;

    public async Task ReloadSnapshotAsync(CancellationToken cancellationToken = default)
    {
        var today = _todayProvider();
        var snapshot = await _repository.LoadSnapshotAsync(today, cancellationToken, _myDayDisplayMode);
        if (snapshot.Partition != _repository.ActivePartition)
            return;
        if (snapshot.PartitionGeneration != _repository.PartitionGeneration)
            return;
        if (snapshot.PartitionGeneration == _publishedPartitionGeneration
            && snapshot.LoadSequence > 0
            && snapshot.LoadSequence < _publishedSnapshotSequence)
        {
            return;
        }

        _publishedPartitionGeneration = snapshot.PartitionGeneration;
        if (snapshot.LoadSequence > 0)
            _publishedSnapshotSequence = snapshot.LoadSequence;

        MyDayCount = snapshot.Tasks.Count(t => !t.IsCompleted && t.MatchesMyDayDisplayMode(today, _myDayDisplayMode));
        ImportantCount = snapshot.ImportantCount;
        PlannedCount = snapshot.PlannedCount;
        OverdueCount = snapshot.OverdueCount;
        AllActiveCount = snapshot.AllActiveCount;
        InboxCount = snapshot.InboxCount;
        PendingOutboxCount = snapshot.PendingOutboxCount;
        MigratableGuestCount = snapshot.MigratableGuestCount;
        LastSyncedText = FormatLastSynced(snapshot.LastSyncedAtMs);

        CustomLists.Clear();
        var nextListTitles = new Dictionary<string, string>(snapshot.Lists.Count, StringComparer.OrdinalIgnoreCase);
        foreach (var list in snapshot.Lists)
        {
            CustomLists.Add(list);
            nextListTitles[list.Id] = list.Title;
        }
        _listTitleById = nextListTitles;

        Sidebar = new(snapshot.Lists, snapshot.ResolvedGroupPreferences);
        ListGroupBuckets.Clear();
        foreach (var bucket in Sidebar.Groups)
            ListGroupBuckets.Add(bucket);

        UngroupedLists.Clear();
        foreach (var list in Sidebar.Ungrouped)
            UngroupedLists.Add(list);

        if (CurrentFilter == TodoSmartFilter.CustomList
            && !string.IsNullOrWhiteSpace(SelectedListId)
            && !CustomLists.Any(l => string.Equals(l.Id, SelectedListId, StringComparison.OrdinalIgnoreCase)))
        {
            CurrentFilter = TodoSmartFilter.MyDay;
            SelectedListId = null;
        }

        _allTasks = [.. snapshot.Tasks];

        var nextTagCounts = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
        var seenTagKeys = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var task in _allTasks)
        {
            if (task.IsCompleted)
                continue;
            seenTagKeys.Clear();
            foreach (var tag in TodoTagHelper.ReadTaskTags(task.Tags))
            {
                var key = TodoTagHelper.TagKey(tag);
                if (!string.IsNullOrEmpty(key) && seenTagKeys.Add(key))
                    nextTagCounts[key] = nextTagCounts.TryGetValue(key, out var existing) ? existing + 1 : 1;
            }
        }
        _tagActiveCountByKey = nextTagCounts;

        Tags.Clear();
        foreach (var tag in _allTasks
            .SelectMany(t => t.Tags)
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .OrderBy(t => t, StringComparer.OrdinalIgnoreCase))
        {
            Tags.Add(tag);
        }

        if (CurrentFilter == TodoSmartFilter.Tag
            && !string.IsNullOrWhiteSpace(SelectedTagFilter)
            && !Tags.Any(t => string.Equals(t, SelectedTagFilter, StringComparison.OrdinalIgnoreCase)))
        {
            CurrentFilter = TodoSmartFilter.MyDay;
            SelectedTagFilter = null;
        }

        ApplyCurrentFilter();

        if (SelectedTask is not null)
        {
            var refreshed = _allTasks.FirstOrDefault(t => string.Equals(t.Id, SelectedTask.Id, StringComparison.OrdinalIgnoreCase));
            SelectTask(refreshed);
        }

        SnapshotReloaded?.Invoke(this, EventArgs.Empty);
    }

    public void SelectSmartFilter(TodoSmartFilter filter)
    {
        if (filter is TodoSmartFilter.CustomList or TodoSmartFilter.Tag)
            return;

        var prevViewMode = CurrentViewMode;
        var prevSort = GetSortOptions();
        var hadInViewTagFilter = !_inViewTagFilter.IsAll;

        CurrentFilter = filter;
        SelectedListId = null;
        SelectedTagFilter = null;
        _inViewTagFilter = TodoTagFilter.All;
        if (hadInViewTagFilter)
            OnPropertyChanged(nameof(InViewTagFilter));
        NotifySortChanges(prevSort);
        if (CurrentViewMode != prevViewMode)
            OnPropertyChanged(nameof(CurrentViewMode));
        ApplyCurrentFilter();
    }

    public void SelectCustomList(string listId)
    {
        var prevViewMode = CurrentViewMode;
        var prevSort = GetSortOptions();
        var hadInViewTagFilter = !_inViewTagFilter.IsAll;

        CurrentFilter = TodoSmartFilter.CustomList;
        SelectedListId = listId;
        SelectedTagFilter = null;
        _inViewTagFilter = TodoTagFilter.All;
        if (hadInViewTagFilter)
            OnPropertyChanged(nameof(InViewTagFilter));
        NotifySortChanges(prevSort);
        if (CurrentViewMode != prevViewMode)
            OnPropertyChanged(nameof(CurrentViewMode));
        ApplyCurrentFilter();
    }

    public void SelectTagFilter(string tag)
    {
        if (string.IsNullOrWhiteSpace(tag))
            return;

        var prevViewMode = CurrentViewMode;
        var prevSort = GetSortOptions();
        var hadInViewTagFilter = !_inViewTagFilter.IsAll;

        CurrentFilter = TodoSmartFilter.Tag;
        SelectedListId = null;
        SelectedTagFilter = tag.Trim().TrimStart('#');
        _inViewTagFilter = TodoTagFilter.All;
        if (hadInViewTagFilter)
            OnPropertyChanged(nameof(InViewTagFilter));
        NotifySortChanges(prevSort);
        if (CurrentViewMode != prevViewMode)
            OnPropertyChanged(nameof(CurrentViewMode));
        ApplyCurrentFilter();
    }

    public IReadOnlyList<TodoTaskItem> GetMyDaySuggestions() =>
        TodoRepository.ComputeMyDaySuggestions(_allTasks, _todayProvider(), myDayMode: _myDayDisplayMode);

    public IReadOnlyList<PlannedTaskSection> GetPlannedSections()
    {
        var today = _todayProvider();
        var overdue = new List<TodoTaskItem>();
        var dueToday = new List<TodoTaskItem>();
        var tomorrow = new List<TodoTaskItem>();
        var later = new List<TodoTaskItem>();

        foreach (var task in ActiveTasks)
        {
            if (!task.DueDate.HasValue)
                continue;
            var delta = task.DueDate.Value.DayNumber - today.DayNumber;
            if (delta < 0)
                overdue.Add(task);
            else if (delta == 0)
                dueToday.Add(task);
            else if (delta == 1)
                tomorrow.Add(task);
            else
                later.Add(task);
        }

        var result = new List<PlannedTaskSection>();
        if (overdue.Count > 0)
            result.Add(new PlannedTaskSection(PlannedHorizon.Overdue, "已逾期", overdue));
        if (dueToday.Count > 0)
            result.Add(new PlannedTaskSection(PlannedHorizon.Today, "今天", dueToday));
        if (tomorrow.Count > 0)
            result.Add(new PlannedTaskSection(PlannedHorizon.Tomorrow, "明天", tomorrow));
        if (later.Count > 0)
            result.Add(new PlannedTaskSection(PlannedHorizon.Later, "更晚", later));
        return result;
    }

    public void SelectTask(TodoTaskItem? task)
    {
        SelectedTask = task;
        SelectedChecklistItems.Clear();
        SelectedAttachments.Clear();

        if (task is null)
        {
            DraftTitle = "";
            DraftNote = "";
            DraftDueDate = null;
            DraftRecurrencePreset = TodoRecurrencePreset.None;
            DraftListId = null;
            DraftTagsText = "";
            DraftReminderEnabled = false;
            DraftReminderDate = null;
            DraftReminderTime = new TimeSpan(9, 0, 0);
            DraftAdditionalReminders.Clear();
            return;
        }

        DraftTitle = task.Title;
        DraftNote = task.NoteText;
        DraftDueDate = task.DueDate.HasValue
            ? new DateTimeOffset(task.DueDate.Value.ToDateTime(TimeOnly.MinValue))
            : null;
        DraftRecurrencePreset = TodoRecurrenceEngine.DetectPreset(task.Recurrence);
        DraftListId = task.ListId;
        DraftTagsText = string.Join(", ", task.Tags);
        var effectiveReminders = task.EffectiveReminders;
        DraftReminderEnabled = effectiveReminders.Count > 0;
        DraftAdditionalReminders.Clear();
        if (effectiveReminders.Count > 0
            && TodoReminderSelection.TryParseReminderUtc(effectiveReminders[0].AsDateTime(), out var parsedRem))
        {
            var local = parsedRem.ToLocalTime();
            DraftReminderDate = new DateTimeOffset(local.Date);
            DraftReminderTime = local.TimeOfDay;
        }
        else
        {
            DraftReminderDate = DraftDueDate;
            DraftReminderTime = new TimeSpan(9, 0, 0);
        }
        for (var i = 1; i < effectiveReminders.Count; i++)
            DraftAdditionalReminders.Add(effectiveReminders[i]);

        foreach (var step in task.ChecklistItems)
            SelectedChecklistItems.Add(step);
        foreach (var att in task.Attachments)
            SelectedAttachments.Add(att);
    }

    public Task<string?> QuickAddTaskAsync(string rawTitle, CancellationToken cancellationToken = default) =>
        QuickAddTaskAsync(rawTitle, presetTags: null, cancellationToken);

    public async Task<string?> QuickAddTaskAsync(
        string rawTitle,
        IReadOnlyList<string>? presetTags,
        CancellationToken cancellationToken = default)
    {
        IReadOnlyList<string> resolvedPreset = presetTags is { Count: > 0 }
            ? presetTags
            : (_inViewTagFilter.SelectedTagString is { } inViewTag
                ? [inViewTag]
                : (CurrentFilter == TodoSmartFilter.Tag && !string.IsNullOrWhiteSpace(SelectedTagFilter)
                    ? [SelectedTagFilter]
                    : []));

        var parsed = TodoTagHelper.ParseQuickAddTags(rawTitle, resolvedPreset);
        if (string.IsNullOrEmpty(parsed.Title))
            return null;

        var today = _todayProvider();
        var listId = CurrentFilter == TodoSmartFilter.CustomList ? SelectedListId : null;
        var important = CurrentFilter == TodoSmartFilter.Important;
        var addToMyDay = CurrentFilter == TodoSmartFilter.MyDay;
        DateOnly? dueDate = CurrentFilter == TodoSmartFilter.Planned ? today : null;

        var createdId = await _repository.CreateTaskAsync(parsed.Title, listId, important, dueDate, addToMyDay, today,
            cancellationToken, tags: parsed.Tags);
        await ReloadSnapshotAsync(cancellationToken);
        return createdId;
    }

    public static async Task<SmartAddSaveResult> SaveSmartAddDraftsCoreAsync(
        IReadOnlyList<SmartAddDraft> drafts,
        Func<bool> isExpectedSubject,
        Func<SmartAddDraft, CancellationToken, Task> createTaskAsync,
        Func<Task> reloadSnapshotAsync,
        CancellationToken cancellationToken = default)
    {
        if (drafts.Count == 0)
            return new SmartAddSaveResult(0, RefreshFailed: false, ErrorMessage: null);

        if (!isExpectedSubject())
            return new SmartAddSaveResult(0, RefreshFailed: false, ErrorMessage: "当前账号分区已变更，请重新打开智能添加");

        foreach (var draft in drafts)
        {
            if (!SmartAddDraftValidator.IsValid(draft))
                return new SmartAddSaveResult(0, RefreshFailed: false, ErrorMessage: "请确保待办标题与日期时间格式有效");
        }

        var createdCount = 0;
        string? persistenceError = null;
        try
        {
            foreach (var draft in drafts)
            {
                cancellationToken.ThrowIfCancellationRequested();
                if (!isExpectedSubject())
                    throw new InvalidOperationException("账号已切换，已中止保存剩余待办");

                await createTaskAsync(draft, cancellationToken);
                createdCount++;
            }
        }
        catch (OperationCanceledException)
        {
            persistenceError = "保存已取消，请检查剩余待办";
        }
        catch (Exception ex)
        {
            persistenceError = string.IsNullOrWhiteSpace(ex.Message) ? "保存失败，请检查剩余待办后重试" : ex.Message;
        }

        var refreshFailed = false;
        if (createdCount > 0 && !cancellationToken.IsCancellationRequested && isExpectedSubject())
        {
            try
            {
                await reloadSnapshotAsync();
            }
            catch
            {
                refreshFailed = true;
            }
        }

        return new SmartAddSaveResult(createdCount, refreshFailed, persistenceError);
    }

    public IReadOnlyList<string> SuggestedTags(
        string title,
        string? listId,
        IEnumerable<string>? explicitTags = null,
        string? presetTag = null) =>
        SmartAddRouting.SuggestTags(
            title,
            _allTasks.Where(t => t.ListId == listId).SelectMany(t => t.Tags),
            explicitTags,
            presetTag);

    public Task<SmartAddSaveResult> SaveSmartAddTasksAsync(
        IReadOnlyList<SmartAddDraft> drafts,
        string expectedSubject,
        CancellationToken cancellationToken = default,
        Func<SmartAddDraft, CancellationToken, Task>? saveShared = null)
    {
        var today = _todayProvider();
        return SaveSmartAddDraftsCoreAsync(
            drafts,
            isExpectedSubject: () => string.Equals(_repository.ActivePartition.Subject, expectedSubject, StringComparison.Ordinal),
            createTaskAsync: (draft, ct) =>
            {
                var parsed = TodoTagHelper.ParseQuickAddTags(draft.Title);
                if (string.IsNullOrWhiteSpace(parsed.Title)) throw new InvalidOperationException("请输入待办标题");
                var tags = SmartAddRouting.NormalizeCombinedTags(parsed.Tags, draft.Inherited);
                if (draft.Membership != null)
                    return saveShared?.Invoke(draft with { Title = parsed.Title, Inherited = tags }, ct)
                        ?? throw new InvalidOperationException("共享清单不可用");
                if (draft.ListId != null && !CustomLists.Any(l => l.Id == draft.ListId))
                    throw new InvalidOperationException("清单已移除，请重新选择");
                DateOnly? dueDate = string.IsNullOrEmpty(draft.Date)
                    ? null
                    : DateOnly.ParseExact(draft.Date, "yyyy-MM-dd", CultureInfo.InvariantCulture);
                var reminder = SmartAddDraftValidator.TryBuildUtcReminder(draft);
                return _repository.CreateTaskAsync(
                    title: parsed.Title,
                    listId: draft.ListId, tags: tags,
                    important: draft.Important,
                    dueDate: dueDate,
                    addToMyDay: false,
                    today: today,
                    cancellationToken: ct,
                    reminderDateTime: reminder,
                    isReminderOn: reminder is not null);
            },
            reloadSnapshotAsync: () => ReloadSnapshotAsync(CancellationToken.None),
            cancellationToken: cancellationToken);
    }

    public async Task<int> CreateSmartAddTasksAsync(
        IReadOnlyList<SmartAddDraft> drafts,
        string expectedSubject,
        CancellationToken cancellationToken = default)
    {
        var result = await SaveSmartAddTasksAsync(drafts, expectedSubject, cancellationToken);
        if (!string.IsNullOrEmpty(result.ErrorMessage))
            throw new InvalidOperationException(result.ErrorMessage);
        if (result.RefreshFailed)
            throw new InvalidOperationException("已保存待办，但刷新列表失败");
        return result.SavedCount;
    }

    public async Task ToggleTaskCompletedAsync(string taskId, CancellationToken cancellationToken = default)
    {
        var generation = _repository.PartitionGeneration;
        var result = await _repository.ToggleTaskCompletedAsync(taskId, _todayProvider(), cancellationToken);
        await ReloadSnapshotAsync(cancellationToken);
        if (result?.NewlyCompleted == true && generation == _repository.PartitionGeneration)
            _playCompletionSound?.Invoke();
    }

    public async Task<bool> MarkTaskCompletedAsync(string taskId, CancellationToken cancellationToken = default)
    {
        var generation = _repository.PartitionGeneration;
        var modified = await _repository.MarkTaskCompletedAsync(taskId, _todayProvider(), cancellationToken);
        await ReloadSnapshotAsync(cancellationToken);
        if (modified && generation == _repository.PartitionGeneration)
            _playCompletionSound?.Invoke();
        return modified;
    }

    public async Task ToggleTaskImportantAsync(string taskId, CancellationToken cancellationToken = default)
    {
        await _repository.ToggleTaskImportantAsync(taskId, cancellationToken);
        await ReloadSnapshotAsync(cancellationToken);
    }

    public async Task ToggleSelectedTaskMyDayAsync(CancellationToken cancellationToken = default)
    {
        if (SelectedTask is null)
            return;

        await _repository.ToggleTaskMyDayAsync(SelectedTask.Id, _todayProvider(), cancellationToken);
        await ReloadSnapshotAsync(cancellationToken);
    }

    public async Task SaveSelectedTaskDraftAsync(CancellationToken cancellationToken = default)
    {
        if (SelectedTask is null)
            return;

        DateOnly? due = DraftDueDate.HasValue ? DateOnly.FromDateTime(DraftDueDate.Value.DateTime) : null;
        var clearDue = !DraftDueDate.HasValue;
        var moveToInbox = string.IsNullOrWhiteSpace(DraftListId);

        var parsedTags = DraftTagsText
            .Split([',', '，', ';', '；'], StringSplitOptions.RemoveEmptyEntries);

        TodoDateTime? nextReminder = null;
        IReadOnlyList<TodoReminderEntry> nextAdditional = [];
        var nextIsReminderOn = false;
        if (DraftReminderEnabled)
        {
            var datePart = (DraftReminderDate ?? DraftDueDate ?? new DateTimeOffset(DateTime.Now.Date)).Date;
            var localDt = DateTime.SpecifyKind(datePart.Add(DraftReminderTime), DateTimeKind.Local);
            var utc = new DateTimeOffset(localDt).ToUniversalTime();
            var allDrafts = new List<TodoReminderEntry>(1 + DraftAdditionalReminders.Count)
            {
                new()
                {
                    Id = TodoReminderEntry.PrimaryId,
                    DateTime = utc.ToString("O"),
                    TimeZone = "UTC",
                },
            };
            allDrafts.AddRange(DraftAdditionalReminders);
            var normalized = TodoReminderNormalizer.Normalize(allDrafts);
            nextIsReminderOn = normalized.IsReminderOn;
            nextReminder = normalized.Primary;
            nextAdditional = normalized.Additional;
        }

        await _repository.UpdateTaskDetailsAsync(
            SelectedTask.Id,
            title: DraftTitle,
            note: DraftNote,
            dueDate: due,
            clearDueDate: clearDue,
            recurrencePreset: DraftRecurrencePreset,
            moveToListId: moveToInbox ? null : DraftListId,
            moveToInbox: moveToInbox,
            checklistItems: SelectedChecklistItems.ToList(),
            tags: parsedTags,
            reminderDateTime: nextReminder,
            isReminderOn: nextIsReminderOn,
            additionalReminders: nextAdditional,
            replaceAdditionalReminders: true,
            clearReminder: !nextIsReminderOn,
            today: _todayProvider(),
            cancellationToken: cancellationToken);

        await ReloadSnapshotAsync(cancellationToken);
    }

    public async Task<bool> SaveTaskTextDraftAsync(
        string taskId,
        string? title = null,
        string? note = null,
        string? tagsText = null,
        TodoPartitionKey? expectedPartition = null,
        CancellationToken cancellationToken = default)
    {
        if (string.IsNullOrWhiteSpace(taskId))
            return false;
        if (expectedPartition is { } expected && _repository.ActivePartition != expected)
            return false;

        string[]? parsedTags = tagsText is null
            ? null
            : tagsText.Split([',', '，', ';', '；'], StringSplitOptions.RemoveEmptyEntries);

        await _repository.UpdateTaskDetailsAsync(
            taskId,
            title: title,
            note: note,
            tags: parsedTags,
            today: _todayProvider(),
            cancellationToken: cancellationToken);

        if (expectedPartition is { } expectedAfter && _repository.ActivePartition != expectedAfter)
            return false;

        await ReloadSnapshotAsync(cancellationToken);
        return true;
    }

    public async Task AddTaskToMyDayAsync(string taskId, CancellationToken cancellationToken = default)
    {
        var existing = _allTasks.FirstOrDefault(t => string.Equals(t.Id, taskId, StringComparison.OrdinalIgnoreCase));
        var todayKey = TodoJson.FormatDateKey(_todayProvider());
        if (existing is not null && !string.Equals(existing.MyDayDate, todayKey, StringComparison.Ordinal))
        {
            await _repository.ToggleTaskMyDayAsync(taskId, _todayProvider(), cancellationToken);
            await ReloadSnapshotAsync(cancellationToken);
        }
    }

    public async Task ToggleTaskMyDayAsync(string taskId, CancellationToken cancellationToken = default)
    {
        await _repository.ToggleTaskMyDayAsync(taskId, _todayProvider(), cancellationToken);
        await ReloadSnapshotAsync(cancellationToken);
    }

    public async Task<(bool Changed, string? PreviousListId)> MoveTaskToListAsync(
        string taskId,
        string? listId,
        CancellationToken cancellationToken = default)
    {
        var normalizedTarget = string.IsNullOrWhiteSpace(listId) ? null : listId.Trim().ToLowerInvariant();
        var existing = _allTasks.FirstOrDefault(t => string.Equals(t.Id, taskId, StringComparison.OrdinalIgnoreCase));
        if (existing is null)
            return (false, null);

        var previousListId = string.IsNullOrWhiteSpace(existing.ListId) ? null : existing.ListId.Trim().ToLowerInvariant();
        if (string.Equals(previousListId, normalizedTarget, StringComparison.OrdinalIgnoreCase))
            return (false, previousListId);

        await _repository.UpdateTaskDetailsAsync(
            existing.Id,
            moveToListId: normalizedTarget,
            moveToInbox: normalizedTarget is null,
            today: _todayProvider(),
            cancellationToken: cancellationToken);
        await ReloadSnapshotAsync(cancellationToken);
        return (true, previousListId);
    }

    public async Task<(bool Changed, DateOnly? PreviousDueDate)> SetTaskDueDateAsync(
        string taskId,
        DateOnly? dueDate,
        CancellationToken cancellationToken = default)
    {
        var existing = _allTasks.FirstOrDefault(t => string.Equals(t.Id, taskId, StringComparison.OrdinalIgnoreCase));
        if (existing is null)
            return (false, null);

        var previousDue = existing.DueDate;
        if (previousDue == dueDate)
            return (false, previousDue);

        await _repository.UpdateTaskDetailsAsync(
            existing.Id,
            dueDate: dueDate,
            clearDueDate: !dueDate.HasValue,
            today: _todayProvider(),
            cancellationToken: cancellationToken);
        await ReloadSnapshotAsync(cancellationToken);
        return (true, previousDue);
    }

    public Task<(bool Changed, DateOnly? PreviousDueDate)> ClearTaskDueDateAsync(
        string taskId,
        CancellationToken cancellationToken = default) =>
        SetTaskDueDateAsync(taskId, dueDate: null, cancellationToken);

    public async Task<IReadOnlyDictionary<string, DateOnly?>> BatchUpdateOverdueDueDateAsync(
        IReadOnlyList<string> taskIds,
        DateOnly? nextDueDate,
        CancellationToken cancellationToken = default)
    {
        var changed = await _repository.BatchUpdateOverdueDueDateAsync(
            taskIds,
            nextDueDate,
            _todayProvider(),
            cancellationToken);
        if (changed.Count > 0)
            await ReloadSnapshotAsync(cancellationToken);
        return changed;
    }

    public async Task<int> RestoreTaskDueDatesAsync(
        IReadOnlyDictionary<string, DateOnly?> previousByTaskId,
        CancellationToken cancellationToken = default)
    {
        var restored = await _repository.RestoreTasksDueDatesAsync(previousByTaskId, cancellationToken);
        if (restored > 0)
            await ReloadSnapshotAsync(cancellationToken);
        return restored;
    }

    public bool AddDraftAdditionalReminder(DateTimeOffset localDateTime)
    {
        var total = (DraftReminderEnabled ? 1 : 0) + DraftAdditionalReminders.Count;
        if (total >= TodoReminderEntry.MaxPerTask)
            return false;
        var utc = localDateTime.ToUniversalTime();
        var entry = new TodoReminderEntry
        {
            Id = Guid.NewGuid().ToString("D").ToLowerInvariant(),
            DateTime = utc.ToString("O"),
            TimeZone = "UTC",
        };
        if (!DraftReminderEnabled)
        {
            var local = utc.ToLocalTime();
            DraftReminderEnabled = true;
            DraftReminderDate = new DateTimeOffset(local.Date);
            DraftReminderTime = local.TimeOfDay;
            return true;
        }
        DraftAdditionalReminders.Add(entry);
        return true;
    }

    public bool RemoveDraftAdditionalReminder(string reminderId)
    {
        var existing = DraftAdditionalReminders.FirstOrDefault(r => string.Equals(r.Id, reminderId, StringComparison.Ordinal));
        if (existing is null)
            return false;
        DraftAdditionalReminders.Remove(existing);
        return true;
    }

    public async Task SnoozeTaskReminderAsync(
        string taskId,
        TimeSpan duration,
        string? reminderId = null,
        CancellationToken cancellationToken = default)
    {
        await _repository.SnoozeTaskReminderAsync(taskId, DateTimeOffset.UtcNow.Add(duration), reminderId, cancellationToken);
        await ReloadSnapshotAsync(cancellationToken);
    }

    public async Task SetListGroupAsync(string listId, string? groupId, string? groupTitle, CancellationToken cancellationToken = default)
    {
        await _repository.SetListGroupAsync(listId, groupId, groupTitle, cancellationToken);
        await ReloadSnapshotAsync(cancellationToken);
    }

    private int _sidebarGeneration;

    private async Task ScheduleSidebarSyncAsync()
    {
        if (AuthStatus != AuthSessionStatus.Authenticated) return;
        var generation = ++_sidebarGeneration;
        var partition = _repository.PartitionGeneration;
        await Task.Delay(250);
        if (generation == _sidebarGeneration && partition == _repository.PartitionGeneration)
            await SyncNowAsync();
    }

    public async Task<bool> MoveSidebarItemAsync(
        SidebarItem item,
        SidebarTarget target,
        long expectedGeneration,
        CancellationToken cancellationToken = default)
    {
        if (!await _repository.MoveSidebarItemAsync(item, target, expectedGeneration, cancellationToken))
            return false;
        await ReloadSnapshotAsync(cancellationToken);
        _ = ScheduleSidebarSyncAsync();
        return true;
    }

    public async Task ToggleListGroupCollapsedAsync(string groupId, CancellationToken cancellationToken = default)
    {
        await _repository.ToggleListGroupCollapsedAsync(groupId, cancellationToken);
        await ReloadSnapshotAsync(cancellationToken);
    }

    public async Task MoveListGroupAsync(string groupId, int delta, CancellationToken cancellationToken = default)
    {
        await _repository.MoveListGroupAsync(groupId, delta, cancellationToken);
        await ReloadSnapshotAsync(cancellationToken);
        _ = ScheduleSidebarSyncAsync();
    }

    public async Task ReorderListGroupsAsync(IReadOnlyList<string> orderedIds, CancellationToken cancellationToken = default)
    {
        await _repository.ReorderListGroupsAsync(orderedIds, cancellationToken);
        await ReloadSnapshotAsync(cancellationToken);
        _ = ScheduleSidebarSyncAsync();
    }

    public async Task RenameListGroupAsync(string groupId, string newName, CancellationToken cancellationToken = default)
    {
        await _repository.RenameListGroupAsync(groupId, newName, cancellationToken);
        await ReloadSnapshotAsync(cancellationToken);
    }

    public async Task UngroupListsAsync(string groupId, CancellationToken cancellationToken = default)
    {
        await _repository.UngroupListsAsync(groupId, cancellationToken);
        await ReloadSnapshotAsync(cancellationToken);
    }

    public async Task ApplyAttachmentServerRecordAsync(SyncRecord serverRecord, CancellationToken cancellationToken = default)
    {
        await _repository.ApplyServerRecordAsync(serverRecord, cancellationToken);
        await ReloadSnapshotAsync(cancellationToken);
    }

    public Task<string> ExportBackupJsonAsync(CancellationToken cancellationToken = default) =>
        _repository.ExportBackupJsonAsync(cancellationToken);

    public async Task<TodoBackupImportOutcome> ImportBackupJsonAsync(string rawJson, CancellationToken cancellationToken = default)
    {
        var outcome = await _repository.ImportBackupJsonAsync(rawJson, cancellationToken);
        StatusBannerMessage = $"已导入 {outcome.ListsImported} 个清单、{outcome.TasksImported} 条待办（跳过重复 {outcome.SkippedDuplicate} 条，无效 {outcome.SkippedInvalidOrDeleted} 条）。";
        await ReloadSnapshotAsync(cancellationToken);
        return outcome;
    }

    public IReadOnlyList<TodoTaskItem> GetActiveReminderTasks() =>
        _allTasks.Where(t => !t.IsCompleted && t.IsReminderOn && t.ReminderDateTime is not null).ToList();

    public IReadOnlyList<TodoListItem> GetQuickAddLists()
    {
        var latest = new Dictionary<string, DateTimeOffset>(StringComparer.Ordinal);
        void Record(string id, string? createdAt)
        {
            if (CompletedCleanupTimestampHelper.ParseTimestamp(createdAt) is { } time && time > latest.GetValueOrDefault(id))
                latest[id] = time;
        }
        foreach (var list in CustomLists)
            Record(list.Id, list.CreatedAt);
        foreach (var task in _allTasks)
            if (task.ListId is { } id)
                Record(id, task.CreatedAt);
        return CustomLists.OrderByDescending(list => latest.GetValueOrDefault(list.Id)).ToList();
    }

    public IReadOnlyList<TodoTaskItem> GetAllTasksSnapshot() => _allTasks;

    public IReadOnlyList<TodoTaskItem> GetWidgetTasks(TodoSmartFilter filter, int maxCount = 30) =>
        GetWidgetTasksWithTotal(filter, maxCount).Tasks;

    public (IReadOnlyList<TodoTaskItem> Tasks, int TotalCount) GetWidgetTasksWithTotal(TodoSmartFilter filter, int maxCount = 30)
    {
        var today = _todayProvider();
        IEnumerable<TodoTaskItem> query = filter switch
        {
            TodoSmartFilter.MyDay => _allTasks.Where(t => !t.IsCompleted && t.MatchesMyDayDisplayMode(today, _myDayDisplayMode)),
            TodoSmartFilter.Important => _allTasks.Where(t => !t.IsCompleted && t.IsImportant),
            TodoSmartFilter.Planned => _allTasks.Where(t => !t.IsCompleted && t.DueDate.HasValue),
            _ => _allTasks.Where(t => !t.IsCompleted),
        };

        var matched = query.ToList();
        var capped = matched
            .OrderByDescending(t => t.IsImportant)
            .ThenBy(t => t.DueDate ?? DateOnly.MaxValue)
            .ThenBy(t => t.UpdatedAt, StringComparer.Ordinal)
            .Take(Math.Max(1, maxCount))
            .ToList();
        return (capped, matched.Count);
    }

    public async Task<string?> QuickAddTaskForFilterAsync(
        string rawTitle,
        TodoSmartFilter targetFilter,
        CancellationToken cancellationToken = default)
    {
        var parsed = TodoTagHelper.ParseQuickAddTags(rawTitle);
        if (string.IsNullOrEmpty(parsed.Title))
            return null;

        var today = _todayProvider();
        var important = targetFilter == TodoSmartFilter.Important;
        var addToMyDay = targetFilter == TodoSmartFilter.MyDay;
        DateOnly? dueDate = targetFilter == TodoSmartFilter.Planned ? today : null;

        var createdId = await _repository.CreateTaskAsync(
            parsed.Title,
            listId: null,
            important: important,
            dueDate: dueDate,
            addToMyDay: addToMyDay,
            today: today,
            cancellationToken: cancellationToken);

        if (parsed.Tags.Count > 0)
        {
            await _repository.UpdateTaskDetailsAsync(
                createdId,
                tags: parsed.Tags,
                today: today,
                cancellationToken: cancellationToken);
        }

        await ReloadSnapshotAsync(cancellationToken);
        return createdId;
    }

    private readonly SemaphoreSlim _checklistMutationGate = new(1, 1);

    private static (string? StepId, string OriginalDisplayName, int Occurrence, bool WasUniqueId) CaptureChecklistIdentity(
        IReadOnlyList<TodoChecklistItem> items,
        int index)
    {
        var target = items[index];
        var rawStepId = target.Id;
        if (!string.IsNullOrEmpty(rawStepId))
        {
            var total = 0;
            var occurrence = 0;
            for (var i = 0; i < items.Count; i++)
            {
                if (string.Equals(items[i].Id, rawStepId, StringComparison.Ordinal))
                {
                    if (i < index)
                        occurrence++;
                    total++;
                }
            }
            return (rawStepId, target.DisplayName, occurrence, total == 1);
        }
        var idlessOccurrence = 0;
        for (var i = 0; i < index; i++)
        {
            if (string.IsNullOrEmpty(items[i].Id)
                && string.Equals(items[i].DisplayName, target.DisplayName, StringComparison.Ordinal))
            {
                idlessOccurrence++;
            }
        }
        return (null, target.DisplayName, idlessOccurrence, false);
    }

    public async Task AddChecklistStepAsync(string stepTitle, CancellationToken cancellationToken = default)
    {
        if (SelectedTask is null || string.IsNullOrWhiteSpace(stepTitle))
            return;

        var trimmed = stepTitle.Trim();
        if (TodoRepository.CountCodePoints(trimmed) > TodoRepository.MaxChecklistStepLength)
        {
            StatusBannerMessage = $"子步骤最多 {TodoRepository.MaxChecklistStepLength} 个字符";
            return;
        }
        var taskId = SelectedTask.Id;
        var expectedPartition = _repository.ActivePartition;

        await _checklistMutationGate.WaitAsync(cancellationToken);
        try
        {
            if (_repository.ActivePartition != expectedPartition)
                return;
            var changed = await _repository.AddChecklistStepAsync(taskId, trimmed, cancellationToken);
            if (changed && _repository.ActivePartition == expectedPartition)
                await ReloadSnapshotAsync(cancellationToken);
        }
        finally
        {
            _checklistMutationGate.Release();
        }
    }

    public async Task ToggleChecklistStepAsync(string stepId, CancellationToken cancellationToken = default)
    {
        if (SelectedTask is null)
            return;

        var taskId = SelectedTask.Id;
        var expectedPartition = _repository.ActivePartition;
        var generation = _repository.PartitionGeneration;

        await _checklistMutationGate.WaitAsync(cancellationToken);
        try
        {
            if (_repository.ActivePartition != expectedPartition)
                return;
            var newlyChecked = await _repository.ToggleChecklistStepAsync(taskId, stepId, cancellationToken);
            if (_repository.ActivePartition == expectedPartition)
                await ReloadSnapshotAsync(cancellationToken);
            if (newlyChecked && generation == _repository.PartitionGeneration)
                _playCompletionSound?.Invoke();
        }
        finally
        {
            _checklistMutationGate.Release();
        }
    }

    public async Task RemoveChecklistStepAsync(string stepId, CancellationToken cancellationToken = default)
    {
        if (SelectedTask is null || string.IsNullOrEmpty(stepId))
            return;

        var taskId = SelectedTask.Id;
        var expectedPartition = _repository.ActivePartition;
        var matchIdx = -1;
        for (var i = 0; i < SelectedChecklistItems.Count; i++)
        {
            if (string.Equals(SelectedChecklistItems[i].Id, stepId, StringComparison.Ordinal))
            {
                matchIdx = i;
                break;
            }
        }
        var identity = matchIdx >= 0
            ? CaptureChecklistIdentity(SelectedChecklistItems, matchIdx)
            : (StepId: (string?)stepId, OriginalDisplayName: (string?)null, Occurrence: 0, WasUniqueId: true);

        await _checklistMutationGate.WaitAsync(cancellationToken);
        try
        {
            if (_repository.ActivePartition != expectedPartition)
                return;
            var changed = await _repository.RemoveChecklistStepAsync(
                taskId,
                identity.StepId,
                identity.OriginalDisplayName,
                identity.Occurrence,
                identity.WasUniqueId,
                cancellationToken);
            if (changed && _repository.ActivePartition == expectedPartition)
                await ReloadSnapshotAsync(cancellationToken);
        }
        finally
        {
            _checklistMutationGate.Release();
        }
    }

    public async Task RemoveChecklistStepAtAsync(int index, CancellationToken cancellationToken = default)
    {
        if (SelectedTask is null || index < 0 || index >= SelectedChecklistItems.Count)
            return;

        var taskId = SelectedTask.Id;
        var expectedPartition = _repository.ActivePartition;
        var identity = CaptureChecklistIdentity(SelectedChecklistItems, index);

        await _checklistMutationGate.WaitAsync(cancellationToken);
        try
        {
            if (_repository.ActivePartition != expectedPartition)
                return;
            var changed = await _repository.RemoveChecklistStepAsync(
                taskId,
                identity.StepId,
                identity.OriginalDisplayName,
                identity.Occurrence,
                identity.WasUniqueId,
                cancellationToken);
            if (changed && _repository.ActivePartition == expectedPartition)
                await ReloadSnapshotAsync(cancellationToken);
        }
        finally
        {
            _checklistMutationGate.Release();
        }
    }

    public Task<bool> RenameChecklistStepAsync(int index, string newDisplayName, CancellationToken cancellationToken = default)
    {
        if (SelectedTask is null || index < 0 || index >= SelectedChecklistItems.Count)
            return Task.FromResult(false);

        var identity = CaptureChecklistIdentity(SelectedChecklistItems, index);
        return RenameChecklistStepAsync(
            SelectedTask.Id,
            index,
            identity.StepId,
            identity.OriginalDisplayName,
            identity.Occurrence,
            newDisplayName,
            expectedPartition: _repository.ActivePartition,
            wasUniqueId: identity.WasUniqueId,
            cancellationToken: cancellationToken);
    }

    public async Task<bool> RenameChecklistStepAsync(
        string taskId,
        int index,
        string? expectedStepId,
        string? expectedOriginalDisplayName,
        int expectedOccurrence,
        string newDisplayName,
        TodoPartitionKey? expectedPartition = null,
        bool wasUniqueId = true,
        CancellationToken cancellationToken = default)
    {
        if (string.IsNullOrWhiteSpace(taskId))
            return false;

        var trimmed = newDisplayName.Trim();
        if (string.IsNullOrEmpty(trimmed) || TodoRepository.CountCodePoints(trimmed) > TodoRepository.MaxChecklistStepLength)
            return false;

        await _checklistMutationGate.WaitAsync(cancellationToken);
        try
        {
            if (expectedPartition is { } expected && _repository.ActivePartition != expected)
                return false;

            var changed = await _repository.RenameChecklistStepAsync(
                taskId,
                index,
                expectedStepId,
                trimmed,
                expectedOriginalDisplayName,
                expectedOccurrence,
                wasUniqueId,
                cancellationToken);
            if (expectedPartition is { } expectedAfter && _repository.ActivePartition != expectedAfter)
                return false;
            if (changed)
                await ReloadSnapshotAsync(cancellationToken);
            return changed;
        }
        finally
        {
            _checklistMutationGate.Release();
        }
    }

    public async Task<bool> MoveChecklistStepAsync(int fromIndex, int toIndex, CancellationToken cancellationToken = default)
    {
        if (SelectedTask is null || SelectedChecklistItems.Count <= 1)
            return false;
        if (fromIndex < 0 || fromIndex >= SelectedChecklistItems.Count)
            return false;
        var targetIndex = Math.Clamp(toIndex, 0, SelectedChecklistItems.Count - 1);
        if (fromIndex == targetIndex)
            return false;

        var taskId = SelectedTask.Id;
        var expectedPartition = _repository.ActivePartition;
        var rawStepId = SelectedChecklistItems[fromIndex].Id;
        var expectedStepId = !string.IsNullOrEmpty(rawStepId)
            && SelectedChecklistItems.Count(item => string.Equals(item.Id, rawStepId, StringComparison.Ordinal)) == 1
            ? rawStepId
            : null;
        var today = _todayProvider();

        await _checklistMutationGate.WaitAsync(cancellationToken);
        try
        {
            if (_repository.ActivePartition != expectedPartition)
                return false;

            var changed = await _repository.MoveChecklistStepAsync(
                taskId,
                fromIndex,
                targetIndex,
                expectedStepId: expectedStepId,
                today: today,
                cancellationToken: cancellationToken);
            if (changed && _repository.ActivePartition == expectedPartition)
                await ReloadSnapshotAsync(cancellationToken);
            return changed;
        }
        finally
        {
            _checklistMutationGate.Release();
        }
    }

    public async Task<bool> CommitChecklistOrderAsync(CancellationToken cancellationToken = default)
    {
        if (SelectedTask is null)
            return false;

        var taskId = SelectedTask.Id;
        var expectedPartition = _repository.ActivePartition;
        var current = SelectedChecklistItems.ToList();
        var seen = new HashSet<string>(StringComparer.Ordinal);
        List<string>? orderedUniqueIds = new(current.Count);
        foreach (var item in current)
        {
            if (string.IsNullOrEmpty(item.Id) || !seen.Add(item.Id))
            {
                orderedUniqueIds = null;
                break;
            }
            orderedUniqueIds.Add(item.Id);
        }
        var today = _todayProvider();

        await _checklistMutationGate.WaitAsync(cancellationToken);
        try
        {
            if (_repository.ActivePartition != expectedPartition)
                return false;

            var changed = await _repository.CommitChecklistOrderAsync(
                taskId,
                orderedUniqueIds,
                current,
                today: today,
                cancellationToken: cancellationToken);
            if (changed && _repository.ActivePartition == expectedPartition)
                await ReloadSnapshotAsync(cancellationToken);
            return changed;
        }
        finally
        {
            _checklistMutationGate.Release();
        }
    }

    public async Task DeleteSelectedTaskAsync(CancellationToken cancellationToken = default)
    {
        if (SelectedTask is null)
            return;

        await DeleteTaskAsync(SelectedTask.Id, cancellationToken);
    }

    public async Task DeleteTaskAsync(string taskId, CancellationToken cancellationToken = default)
    {
        if (SelectedTask is not null && string.Equals(SelectedTask.Id, taskId, StringComparison.OrdinalIgnoreCase))
            SelectedTask = null;

        await _repository.DeleteTaskAsync(taskId, cancellationToken);
        await ReloadSnapshotAsync(cancellationToken);
    }

    public Task<CompletedCleanupExecutionSummary> PreviewCompletedCleanupAsync(
        CompletedCleanupPreset preset,
        ITodoApiClient? apiClient,
        CancellationToken cancellationToken = default) =>
        _repository.PreviewCompletedCleanupAsync(preset, apiClient, cancellationToken: cancellationToken);

    public async Task<CompletedCleanupExecutionSummary> ExecuteCompletedCleanupAsync(
        CompletedCleanupPreset preset,
        ITodoApiClient? apiClient,
        CancellationToken cancellationToken = default)
    {
        var summary = await _repository.ExecuteCompletedCleanupAsync(
            preset,
            apiClient,
            _syncEngineProvider(),
            cancellationToken: cancellationToken);
        await ReloadSnapshotAsync(cancellationToken);
        return summary;
    }

    public async Task<string?> CreateListAsync(string title, CancellationToken cancellationToken = default)
    {
        if (string.IsNullOrWhiteSpace(title))
            return null;

        var listId = await _repository.CreateListAsync(title, cancellationToken);
        CurrentFilter = TodoSmartFilter.CustomList;
        SelectedListId = listId;
        await ReloadSnapshotAsync(cancellationToken);
        return listId;
    }

    public async Task RenameListAsync(string listId, string newTitle, CancellationToken cancellationToken = default)
    {
        if (string.IsNullOrWhiteSpace(newTitle))
            return;

        await _repository.RenameListAsync(listId, newTitle, cancellationToken);
        await ReloadSnapshotAsync(cancellationToken);
    }

    public int GetListTaskCount(string listId)
    {
        if (string.IsNullOrWhiteSpace(listId))
            return 0;
        return _allTasks.Count(t => string.Equals(t.ListId, listId, StringComparison.OrdinalIgnoreCase));
    }

    public IReadOnlyList<TodoTaskItem> GetExistingTasksOutsideList(
        string targetListId,
        bool includeCompleted,
        string? searchQuery = null)
    {
        var normalizedTarget = targetListId.Trim().ToLowerInvariant();
        var q = searchQuery?.Trim() ?? "";
        var hasHashPrefix = q.StartsWith('#') || q.StartsWith('＃');
        var tagQuery = hasHashPrefix ? q.TrimStart('#', '＃').Trim() : q;
        return _allTasks
            .Where(t =>
            {
                if (string.Equals(t.ListId, normalizedTarget, StringComparison.OrdinalIgnoreCase))
                    return false;
                if (!includeCompleted && t.IsCompleted)
                    return false;
                if (string.IsNullOrEmpty(q))
                    return true;
                if (t.Title.Contains(q, StringComparison.OrdinalIgnoreCase))
                    return true;
                var sourceLabel = string.IsNullOrWhiteSpace(t.ListId) ? "任务 (收件箱)" : ResolveListTitle(t.ListId);
                if (sourceLabel.Contains(q, StringComparison.OrdinalIgnoreCase))
                    return true;
                if (string.IsNullOrEmpty(tagQuery))
                    return false;
                return t.Tags.Any(tag => tag.Contains(tagQuery, StringComparison.OrdinalIgnoreCase));
            })
            .OrderBy(t => t.IsCompleted)
            .ThenByDescending(t => t.UpdatedAt, StringComparer.Ordinal)
            .ToList();
    }

    public async Task DeleteListAsync(string listId, bool deleteTasks = false, CancellationToken cancellationToken = default)
    {
        await _repository.DeleteListAsync(listId, deleteTasks, cancellationToken);
        if (string.Equals(SelectedListId, listId, StringComparison.OrdinalIgnoreCase))
        {
            CurrentFilter = TodoSmartFilter.MyDay;
            SelectedListId = null;
        }
        await ReloadSnapshotAsync(cancellationToken);
    }

    public async Task<int> BatchDeleteTasksAsync(IReadOnlyList<string> taskIds, CancellationToken cancellationToken = default)
    {
        var count = await _repository.BatchDeleteTasksAsync(taskIds, cancellationToken);
        if (count > 0)
            await ReloadSnapshotAsync(cancellationToken);
        return count;
    }

    public async Task<int> BatchMoveTasksToListAsync(
        IReadOnlyList<string> taskIds,
        string? targetListId,
        CancellationToken cancellationToken = default)
    {
        var count = await _repository.BatchMoveTasksToListAsync(taskIds, targetListId, cancellationToken);
        if (count > 0)
            await ReloadSnapshotAsync(cancellationToken);
        return count;
    }

    public async Task<int> BatchSetTasksCompletedAsync(
        IReadOnlyList<string> taskIds,
        bool completed,
        CancellationToken cancellationToken = default)
    {
        var generation = _repository.PartitionGeneration;
        var count = await _repository.BatchSetTasksCompletedAsync(taskIds, completed, _todayProvider(), cancellationToken);
        if (count > 0)
        {
            await ReloadSnapshotAsync(cancellationToken);
            if (completed && generation == _repository.PartitionGeneration)
                _playCompletionSound?.Invoke();
        }
        return count;
    }

    public bool CanReorderTasks() =>
        CurrentFilter is not (TodoSmartFilter.Planned or TodoSmartFilter.Tag)
        && CurrentViewMode == TodoTaskViewMode.Flat && InViewTagFilter.IsAll
        && string.IsNullOrWhiteSpace(SearchQuery) && ActiveTasks.Count > 1
        && _publishedPartitionGeneration == _repository.PartitionGeneration;

    public async Task<bool> ReorderTaskAsync(string taskId, int insertionIndex, CancellationToken cancellationToken = default)
    {
        if (!CanReorderTasks() || insertionIndex < 0 || insertionIndex > ActiveTasks.Count)
            return false;

        var tasks = ActiveTasks.ToList();
        var source = tasks.FindIndex(t => t.Id == taskId);
        if (source < 0 || insertionIndex == source || insertionIndex == source + 1)
            return false;

        var generation = _publishedPartitionGeneration;
        var route = CurrentViewModeStorageKey;
        var moved = tasks[source];
        tasks.RemoveAt(source);
        var destination = insertionIndex > source ? insertionIndex - 1 : insertionIndex;
        tasks.Insert(destination, moved);
        if (!await _repository.SaveTaskOrderAsync(tasks, destination, generation, cancellationToken)
            || generation != _repository.PartitionGeneration)
            return false;

        if (route == CurrentViewModeStorageKey && CanReorderTasks())
            SortMode = TodoSortMode.Manual;
        await ReloadSnapshotAsync(cancellationToken);
        return true;
    }

    public async Task<int> BatchSetTasksImportantAsync(
        IReadOnlyList<string> taskIds,
        bool important,
        CancellationToken cancellationToken = default)
    {
        var count = await _repository.BatchSetTasksImportantAsync(taskIds, important, cancellationToken);
        if (count > 0)
            await ReloadSnapshotAsync(cancellationToken);
        return count;
    }

    public async Task<int> BatchSetTasksMyDayAsync(
        IReadOnlyList<string> taskIds,
        bool inMyDay,
        CancellationToken cancellationToken = default)
    {
        var count = await _repository.BatchSetTasksMyDayAsync(taskIds, inMyDay, _todayProvider(), cancellationToken);
        if (count > 0)
            await ReloadSnapshotAsync(cancellationToken);
        return count;
    }

    public async Task<GuestMigrationOutcome> MigrateGuestDataAsync(CancellationToken cancellationToken = default)
    {
        var outcome = await _repository.MigrateGuestDataToActiveAccountAsync(cancellationToken);
        if (outcome.ListsMigrated > 0 || outcome.TasksMigrated > 0)
            StatusBannerMessage = $"已合并 {outcome.ListsMigrated} 个清单与 {outcome.TasksMigrated} 条本机离线待办到云端队列。";
        await ReloadSnapshotAsync(cancellationToken);
        return outcome;
    }

    public Task<SyncRunResult?> SyncNowAsync(CancellationToken cancellationToken = default)
    {
        if (_repository.IsLocalOnly)
            return Task.FromResult<SyncRunResult?>(null);

        if (_syncEngineProvider() is null)
            return Task.FromResult<SyncRunResult?>(null);

        lock (_syncCoalesceLock)
        {
            if (_inFlightSyncTask is not null)
            {
                _trailingSyncRequested = true;
                return _inFlightSyncTask;
            }

            _trailingSyncRequested = false;
            _inFlightSyncTask = RunCoalescedSyncAsync(cancellationToken);
            return _inFlightSyncTask;
        }
    }

    private async Task<SyncRunResult?> RunCoalescedSyncAsync(CancellationToken cancellationToken)
    {
        IsSyncing = true;
        SyncRunResult? lastResult = null;
        try
        {
            while (true)
            {
                lock (_syncCoalesceLock)
                    _trailingSyncRequested = false;

                if (_repository.IsLocalOnly)
                    break;

                var syncEngine = _syncEngineProvider();
                if (syncEngine is null)
                    break;

                try
                {
                    var result = await _repository.SyncNowAsync(syncEngine, cancellationToken);
                    lastResult = result;
                    if (result is not null)
                    {
                        foreach (var notice in result.Notices)
                            Notices.Add(notice);
                    }
                    await ReloadSnapshotAsync(cancellationToken);
                }
                catch (SyncRunException ex)
                {
                    foreach (var notice in ex.Notices)
                        Notices.Add(notice);
                    RecordReauthReasonIfTerminal(ex.InnerException);
                    var message = TodoAuthErrorMessages.FormatAuthError(ex);
                    Notices.Add(new SyncNotice(Guid.NewGuid().ToString("D"), SyncNoticeKind.Error, message));
                    await ReloadSnapshotAsync(cancellationToken);
                    lastResult = null;
                }
                catch (Exception ex)
                {
                    RecordReauthReasonIfTerminal(ex);
                    var message = TodoAuthErrorMessages.FormatAuthError(ex);
                    Notices.Add(new SyncNotice(Guid.NewGuid().ToString("D"), SyncNoticeKind.Error, message));
                    await ReloadSnapshotAsync(cancellationToken);
                    lastResult = null;
                }

                lock (_syncCoalesceLock)
                {
                    if (!_trailingSyncRequested || cancellationToken.IsCancellationRequested)
                        break;
                }
            }

            return lastResult;
        }
        finally
        {
            lock (_syncCoalesceLock)
            {
                _inFlightSyncTask = null;
                _trailingSyncRequested = false;
            }
            IsSyncing = false;
        }
    }

    public void DismissNotice(string noticeId)
    {
        var target = Notices.FirstOrDefault(n => string.Equals(n.Id, noticeId, StringComparison.Ordinal));
        if (target is not null)
            Notices.Remove(target);
    }

    public void UpdateAuthStatusPreservingSelection(
        TodoDeploymentConfig deployment,
        AuthSnapshot authSnapshot,
        AuthReauthReason? knownReason = null)
    {
        ApplyAuthAndDeployment(deployment, authSnapshot, knownReason);
    }

    private void RecordReauthReasonIfTerminal(Exception? error)
    {
        if (error is not YunleAuthException authEx || !TodoAuthErrorMessages.IsTerminalRefreshFailure(authEx))
            return;
        var deploymentKey = ActivePartition.DeploymentKey;
        var subject = ActivePartition.Subject;
        if (string.IsNullOrWhiteSpace(deploymentKey) || string.IsNullOrWhiteSpace(subject))
            return;
        var reason = TodoAuthErrorMessages.ClassifyRefreshFailure(authEx);
        _knownReauthReason = (deploymentKey, subject, reason);
        if (AuthStatus == AuthSessionStatus.ReauthRequired)
        {
            _reauthBannerMessage = TodoAuthErrorMessages.FormatReauthMessage(reason);
            StatusBannerMessage = _reauthBannerMessage;
        }
    }

    private void ApplyAuthAndDeployment(
        TodoDeploymentConfig deployment,
        AuthSnapshot authSnapshot,
        AuthReauthReason? knownReason = null)
    {
        AuthStatus = authSnapshot.Status;
        DeploymentOriginDisplay = deployment.ApiOrigin;
        if (authSnapshot.Status == AuthSessionStatus.Guest || string.IsNullOrWhiteSpace(authSnapshot.Subject))
        {
            AccountDisplayName = "离线访客";
            AccountAvatarUrl = null;
            PartitionLabel = "guest (本机离线)";
            _knownReauthReason = null;
            ClearReauthBannerIfActive();
        }
        else
        {
            AccountDisplayName = authSnapshot.Profile?.DisplayName ?? authSnapshot.Subject;
            AccountAvatarUrl = authSnapshot.Profile?.AvatarUrl;
            PartitionLabel = $"{deployment.DeploymentKey}/{authSnapshot.Subject}";
            if (authSnapshot.Status == AuthSessionStatus.ReauthRequired)
            {
                var matchingReason = knownReason
                    ?? (_knownReauthReason is { } entry
                        && string.Equals(entry.DeploymentKey, deployment.DeploymentKey, StringComparison.Ordinal)
                        && string.Equals(entry.Subject, authSnapshot.Subject, StringComparison.Ordinal)
                        ? entry.Reason
                        : null);
                if (matchingReason.HasValue)
                    _knownReauthReason = (deployment.DeploymentKey, authSnapshot.Subject, matchingReason.Value);
                else
                    _knownReauthReason = null;
                _reauthBannerMessage = TodoAuthErrorMessages.FormatSnapshotError(authSnapshot, knownReason: matchingReason);
                StatusBannerMessage = _reauthBannerMessage;
            }
            else
            {
                _knownReauthReason = null;
                ClearReauthBannerIfActive();
            }
        }
    }

    private void ClearReauthBannerIfActive()
    {
        if (_reauthBannerMessage is not null
            && string.Equals(StatusBannerMessage, _reauthBannerMessage, StringComparison.Ordinal))
        {
            StatusBannerMessage = null;
        }
        _reauthBannerMessage = null;
    }

    private void ApplyCurrentFilter()
    {
        var today = _todayProvider();

        IEnumerable<TodoTaskItem> baseFiltered = CurrentFilter switch
        {
            TodoSmartFilter.MyDay => _allTasks.Where(t => t.MatchesMyDayDisplayMode(today, _myDayDisplayMode)),
            TodoSmartFilter.Important => _allTasks.Where(t => t.IsImportant),
            TodoSmartFilter.Planned => _allTasks.Where(t => t.DueDate.HasValue),
            TodoSmartFilter.Inbox => _allTasks.Where(t => string.IsNullOrWhiteSpace(t.ListId)),
            TodoSmartFilter.CustomList => _allTasks.Where(t => string.Equals(t.ListId, SelectedListId, StringComparison.OrdinalIgnoreCase)),
            TodoSmartFilter.Tag => _allTasks.Where(t => !string.IsNullOrWhiteSpace(SelectedTagFilter) && t.Tags.Any(t2 => string.Equals(t2, SelectedTagFilter, StringComparison.OrdinalIgnoreCase))),
            _ => _allTasks,
        };

        var baseList = baseFiltered.ToList();
        CurrentViewTags.Clear();
        foreach (var item in TodoTagHelper.TagCountsFromLists(baseList.Where(t => !t.IsCompleted).Select(t => t.Tags)))
            CurrentViewTags.Add(item);
        UncategorizedCount = baseList.Count(t => !t.IsCompleted && TodoTagHelper.ReadTaskTags(t.Tags).Count == 0);

        IEnumerable<TodoTaskItem> filtered = _inViewTagFilter.IsAll
            ? baseList
            : baseList.Where(t => _inViewTagFilter.Matches(t.Tags));

        if (!string.IsNullOrWhiteSpace(_searchQuery))
        {
            var needle = _searchQuery.Trim();
            var tagNeedle = TodoTagHelper.NormalizeSingle(needle, maxLength: null);
            filtered = filtered.Where(t =>
                t.Title.Contains(needle, StringComparison.OrdinalIgnoreCase)
                || t.NoteText.Contains(needle, StringComparison.OrdinalIgnoreCase)
                || (!string.IsNullOrEmpty(tagNeedle) && t.Tags.Any(tag => tag.Contains(tagNeedle, StringComparison.OrdinalIgnoreCase)))
                || (!string.IsNullOrWhiteSpace(t.ListId) && ResolveListTitle(t.ListId).Contains(needle, StringComparison.OrdinalIgnoreCase)));
        }

        CurrentViewTitle = CurrentFilter switch
        {
            TodoSmartFilter.MyDay => "我的一天",
            TodoSmartFilter.Important => "重要",
            TodoSmartFilter.Planned => "计划内",
            TodoSmartFilter.Inbox => "任务",
            TodoSmartFilter.CustomList => CustomLists.FirstOrDefault(l => string.Equals(l.Id, SelectedListId, StringComparison.OrdinalIgnoreCase))?.Title ?? "清单",
            TodoSmartFilter.Tag => $"#{SelectedTagFilter}",
            _ => "全部待办",
        };

        static long UpdatedEpochMs(TodoTaskItem t) =>
            (CompletedCleanupTimestampHelper.ParseTimestamp(t.UpdatedAt) ?? DateTimeOffset.UnixEpoch).ToUnixTimeMilliseconds();

        static long CreatedEpochMs(TodoTaskItem t) =>
            (CompletedCleanupTimestampHelper.ParseTimestamp(t.CreatedAt ?? t.UpdatedAt) ?? DateTimeOffset.UnixEpoch).ToUnixTimeMilliseconds();

        var filteredList = filtered.ToList();
        var activeSource = filteredList.Where(t => !t.IsCompleted);
        var sort = GetSortOptions();
        IEnumerable<TodoTaskItem> sortedActive = sort.Mode switch
        {
            TodoSortMode.Updated => activeSource
                .OrderByDescending(t => sort.UpdatedKey(t.UpdatedAt, t.LastActivityAt))
                .ThenBy(t => t.Id, StringComparer.Ordinal),
            TodoSortMode.Created => activeSource
                .OrderByDescending(CreatedEpochMs)
                .ThenBy(t => t.Id, StringComparer.Ordinal),
            TodoSortMode.DueDate => activeSource
                .OrderBy(t => t.DueDate ?? DateOnly.MaxValue)
                .ThenByDescending(t => t.IsImportant)
                .ThenByDescending(UpdatedEpochMs)
                .ThenBy(t => t.Id, StringComparer.Ordinal),
            TodoSortMode.Importance => activeSource
                .OrderByDescending(t => t.IsImportant)
                .ThenBy(t => t.DueDate ?? DateOnly.MaxValue)
                .ThenByDescending(UpdatedEpochMs)
                .ThenBy(t => t.Id, StringComparer.Ordinal),
            TodoSortMode.Manual => activeSource
                .OrderBy(t => t.Value.SortOrder is { } s && double.IsFinite(s) ? s : double.PositiveInfinity)
                .ThenByDescending(UpdatedEpochMs)
                .ThenBy(t => t.Id, StringComparer.Ordinal),
            _ => activeSource
                .OrderByDescending(t => t.IsImportant)
                .ThenBy(t => t.DueDate ?? DateOnly.MaxValue)
                .ThenByDescending(UpdatedEpochMs)
                .ThenBy(t => t.Id, StringComparer.Ordinal),
        };

        ActiveTasks.Clear();
        foreach (var task in sortedActive)
            ActiveTasks.Add(task);

        CompletedTasks.Clear();
        foreach (var task in filteredList.Where(t => t.IsCompleted).OrderByDescending(UpdatedEpochMs).ThenBy(t => t.Id, StringComparer.Ordinal))
            CompletedTasks.Add(task);
    }

    private static string FormatLastSynced(long? epochMs)
    {
        if (!epochMs.HasValue)
            return "尚未同步";
        var local = DateTimeOffset.FromUnixTimeMilliseconds(epochMs.Value).ToLocalTime();
        return $"上次同步 {local.ToString("HH:mm:ss", CultureInfo.InvariantCulture)}";
    }
}
