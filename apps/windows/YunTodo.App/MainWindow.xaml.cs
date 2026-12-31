using System.Collections.ObjectModel;
using System.Collections.Specialized;
using System.ComponentModel;
using System.Text.Json;
using Microsoft.UI;
using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Media;
using Microsoft.UI.Xaml.Media.Imaging;
using Microsoft.UI.Xaml.Shapes;
using Windows.ApplicationModel.DataTransfer;
using Windows.Graphics;
using Windows.Storage.Pickers;
using Windows.System;
using Windows.UI;
using WinRT.Interop;
using Yunle.Auth;
using YunTodo.App.Services;
using YunTodo.App.UI;
using YunTodo.App.Widgets;
using YunTodo.Core.Auth;
using YunTodo.Core.Config;
using YunTodo.Core.Models;
using YunTodo.Core.Repository;
using YunTodo.Core.SharedLists;
using YunTodo.Core.Storage;
using YunTodo.Core.ViewModels;
using YunTodo.Core.Widgets;

namespace YunTodo.App;

public sealed partial class MainWindow : Window
{
    private enum EmptyStateActionMode
    {
        None,
        ClearSearch,
        ClearTagFilter,
        OpenMyDaySuggestions,
        RetrySharedLoad,
    }

    [Flags]
    private enum UiRefreshScope
    {
        None = 0,
        Account = 1 << 0,
        SidebarStructure = 1 << 1,
        SidebarSelection = 1 << 2,
        HeaderAndTheme = 1 << 3,
        TaskList = 1 << 4,
        TagFilterStrip = 1 << 5,
        Inspector = 1 << 6,
        Autocomplete = 1 << 7,
        Banners = 1 << 8,
        TitleBarTheme = 1 << 9,
        All = Account
            | SidebarStructure
            | SidebarSelection
            | HeaderAndTheme
            | TaskList
            | TagFilterStrip
            | Inspector
            | Autocomplete
            | Banners
            | TitleBarTheme,
    }

    private sealed record SidebarNavVisual(
        string Key,
        Border RowBorder,
        Border Indicator,
        TextBlock TitleBlock,
        Color AccentColor);

    private readonly App _app;
    private readonly ObservableCollection<SharedListSummary> _sharedLists = [];
    private readonly List<SharedTaskRecord> _sharedActiveTasks = [];
    private readonly List<SharedTaskRecord> _sharedCompletedTasks = [];
    private readonly Dictionary<string, SidebarNavVisual> _personalListVisuals = new(StringComparer.OrdinalIgnoreCase);
    private readonly Dictionary<string, TextBlock> _personalListCountBlocks = new(StringComparer.OrdinalIgnoreCase);
    private readonly Dictionary<string, TextBlock> _groupCollapsedCountBlocks = new(StringComparer.OrdinalIgnoreCase);
    private readonly Dictionary<string, SidebarNavVisual> _tagVisuals = new(StringComparer.OrdinalIgnoreCase);
    private readonly Dictionary<string, TextBlock> _tagCountBlocks = new(StringComparer.OrdinalIgnoreCase);
    private readonly Dictionary<string, SidebarNavVisual> _sharedListVisuals = new(StringComparer.Ordinal);
    private readonly Dictionary<string, string> _groupedQuickAddDrafts = new(StringComparer.OrdinalIgnoreCase);
    private readonly SemaphoreSlim _viewModesSaveGate = new(1, 1);
    private string? _pendingViewModesJson;
    private readonly Lock _uiSyncLock = new();
    private readonly Microsoft.UI.Dispatching.DispatcherQueueTimer? _searchDebounceTimer;
    private readonly Microsoft.UI.Dispatching.DispatcherQueueTimer? _personalDraftAutoSaveTimer;
    private readonly Microsoft.UI.Dispatching.DispatcherQueueTimer? _sharedDraftAutoSaveTimer;
    private readonly WindowsDesktopShellService? _desktopShell;
    private readonly DesktopWidgetPreferencesStore _widgetPrefsStore = new();
    private readonly StartupViewPreferencesStore _startupViewPrefsStore = new();
    private StartupViewPreferencesData _startupViewPrefs = new();
    private string? _pendingStartupSharedListId;
    private bool _isApplyingStartupView;
    private bool _hasExternalStartupNavigation;
    private DesktopWidgetWindow? _desktopWidget;

    private const UiRefreshScope ViewSwitchScopes =
        UiRefreshScope.SidebarSelection
        | UiRefreshScope.HeaderAndTheme
        | UiRefreshScope.TagFilterStrip
        | UiRefreshScope.TaskList
        | UiRefreshScope.Autocomplete;

    private List<TaskRowViewModel> _personalActiveRows = [];
    private List<TaskRowViewModel> _personalCompletedRows = [];
    private List<TaskRowViewModel> _sharedActiveRows = [];
    private List<TaskRowViewModel> _sharedCompletedRows = [];
    private TaskRowViewModel? _selectedPersonalRow;
    private TaskRowViewModel? _selectedSharedRow;
    private Border? _selectedGroupedCardBorder;

    private bool _suppressInspectorEvents;
    private bool _suppressTaskSelectionEvents;
    private bool _isMultiSelectMode;
    private readonly HashSet<string> _selectedTaskIds = new(StringComparer.OrdinalIgnoreCase);
    private bool _isSharedMode;
    private bool _allowExit;
    private readonly Updates.UpdateCoordinator _updates;
    internal bool ReadyForUpdate => !_isDetached && !ViewModel.IsSyncing && !_savingForNavigation &&
        _desktopWidget?.HasQuickAddDraft != true && !_inspectorHasUnsavedEdits &&
        !_sharedInspectorHasUnsavedEdits && _groupedQuickAddDrafts.Count == 0 &&
        new[] { QuickAddBox, NewListBox, NewStepBox }.All(box => string.IsNullOrWhiteSpace(box.Text));
    internal void ExitForUpdate() => ExitApplication();
    private bool _isSharedSectionPromoted;
    private bool _isSharedSectionCollapsed;
    private SharedListSnapshot? _activeSharedSnapshot;
    private string? _activeSharedEtag;
    private readonly SemaphoreSlim _sharedCacheMutationGate = new(1, 1);
    private string? _requestedSharedListId;
    private long _sharedNavGeneration;
    private long _sharedFetchSequence;
    private long _appliedSharedListsIndexSequence;
    private readonly SharedListCacheOrderTracker _sharedCacheOrder = new();
    private (string DeploymentKey, string Subject, string ListId, ContentDialog Dialog)? _activeSharedListDialog;
    private bool _isSharedListLoading;
    private SharedTaskRecord? _selectedSharedTask;
    private readonly Dictionary<string, TodoTaskViewMode> _sharedViewModeByListId = new(StringComparer.Ordinal);
    private (SidebarItem Item, long Generation)? _sidebarDrag;
    private readonly Dictionary<SidebarItem, Border> _sidebarMarkers = [];
    private Border? _activeSidebarMarker;
    private long _lastSidebarScrollMs;
    private string? _draggingTaskId;
    private (long Generation, string Route, string[] Ids, int Source)? _taskReorder;
    private bool _savingTaskOrder;
    private Func<Task>? _bannerUndoAction;
    private string? _bannerUndoOriginatingSubject;
    private string? _lastSyncedSharedProfileKey;
    private string? _activeSharedListIdForFilter;
    private TodoTagFilter _sharedTagFilter = TodoTagFilter.All;
    private ViewThemeSpec _currentTheme = null!;
    private EmptyStateActionMode _emptyStateActionMode = EmptyStateActionMode.None;

    private string _pendingSearchQuery = "";
    private string? _personalListsStructureSignature;
    private string? _tagsStructureSignature;
    private string? _sharedListsStructureSignature;
    private string? _inspectorLoadedTaskId;
    private bool _inspectorHasUnsavedEdits;
    private long _personalDraftRevision;
    private bool _personalHasSavedOnce;
    private readonly record struct SharedMutationResult(bool Saved, int? SavedVersion, bool VersionConflict);
    private sealed record RecoverablePersonalDraft(
        string Scope,
        string TaskId,
        string Title,
        string Note,
        string TagsText);
    private sealed record RecoverableSharedDraft(
        string DeploymentKey,
        string Subject,
        string ListId,
        string MembershipInstanceId,
        string TaskId,
        int ExpectedVersion,
        SharedTaskValue Payload,
        bool StatusDirty,
        bool ImportanceDirty,
        bool IsConflict,
        string? ConflictMessage);
    private sealed class QueuedSharedDraftSave
    {
        public required string ListId { get; init; }
        public required string MembershipInstanceId { get; init; }
        public required long NavGeneration { get; init; }
        public required string DeploymentKey { get; init; }
        public required string Subject { get; init; }
        public required string TaskId { get; init; }
        public required int ExpectedVersion { get; set; }
        public required bool HasExplicitVersionOverride { get; set; }
        public required bool StatusDirty { get; set; }
        public required bool ImportanceDirty { get; set; }
        public required SharedTaskValue Payload { get; set; }
        public required long Revision { get; set; }
        public List<TaskCompletionSource<bool>> Waiters { get; } = [];
    }

    private string? _sharedInspectorLoadedTaskId;
    private bool _sharedInspectorHasUnsavedEdits;
    private int? _sharedDraftBaseVersion;
    private bool _sharedDraftCompleted;
    private bool _sharedDraftStatusDirty;
    private bool _sharedDraftImportant;
    private bool _sharedDraftImportanceDirty;
    private bool _sharedHasSavedOnce;
    private Task<bool>? _activePersonalFlushTask;
    private Task? _activeSharedSaveLoopTask;
    private QueuedSharedDraftSave? _activeSharedSaveEntry;
    private bool _isFinalExitFlushInProgress;
    private bool _exitFlushCompleted;
    private readonly List<QueuedSharedDraftSave> _pendingSharedSaves = [];
    private readonly Dictionary<string, int> _lastSavedSharedVersionByTaskKey = new(StringComparer.Ordinal);
    private readonly Dictionary<string, RecoverablePersonalDraft> _failedPersonalDraftsByKey = new(StringComparer.Ordinal);
    private readonly Dictionary<string, RecoverableSharedDraft> _failedSharedDraftsByKey = new(StringComparer.Ordinal);
    private readonly ObservableCollection<TodoChecklistItem> _sharedChecklistItems = [];
    private long _sharedDraftRevision;
    private long _sharedActiveDraftRevision;

    private UiRefreshScope _pendingScopes;
    private bool _pendingViewTransition;
    private bool _pendingForceContentTransition;
    private bool _uiSyncScheduled;
    private bool _suppressQueuedSync;
    private bool _isDetached;

    private string? _lastSelectedNavKey;
    private Brush? _lastCanvasTintBrush;
    private string? _lastAccountAvatarUrl;
    private bool _hasLastAccountAvatarUrl;
    private bool? _lastTitleBarDarkTheme;
    private bool? _lastSidebarDarkTheme;
    private string? _lastRenderedViewKey;
    private bool? _lastRenderedIsByTag;
    private string? _lastTagFilterStripSignature;
    private string? _lastSharedMembersSignature;
    private bool _hasLastAutocompleteQuery;
    private bool _inspectorWasOpen;
    private int _inspectorTransition;
    private readonly List<(string Id, string Label)> _inspectorLists = [];
    private readonly List<(string Id, string Label)> _inspectorAssignees = [];
    private bool _personalCompletedRowsDirty = true;
    private bool _sharedCompletedRowsDirty = true;
    private ScrollViewer? _activeTasksScrollViewer;
    private ScrollViewer? _sharedActiveTasksScrollViewer;

    private static readonly string ViewModesSettingsPath = System.IO.Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
        "YunLeFun",
        "Todo",
        "view-modes.json");

    public TodoWorkspaceViewModel ViewModel => _app.ViewModel;

    private bool IsDarkTheme => RootGrid.ActualTheme == ElementTheme.Dark;

    public MainWindow(App app)
    {
        _app = app;
        InitializeComponent();
        ConfigureTitleBarAndWindow();

        FluentMotionHelper.EnsureTranslationEnabled(TasksContentHost);
        FluentMotionHelper.EnsureTranslationEnabled(ViewHeaderTextStack);
        FluentMotionHelper.EnsureTranslationEnabled(InspectorPaneBorder);

        ActiveTasksView.ItemsSource = Array.Empty<TaskRowViewModel>();
        CompletedTasksView.ItemsSource = Array.Empty<TaskRowViewModel>();
        PersonalGroupedCompletedTasksView.ItemsSource = Array.Empty<TaskRowViewModel>();
        SharedActiveTasksView.ItemsSource = Array.Empty<TaskRowViewModel>();
        SharedCompletedTasksView.ItemsSource = Array.Empty<TaskRowViewModel>();
        SharedGroupedCompletedTasksView.ItemsSource = Array.Empty<TaskRowViewModel>();
        _sharedLists.CollectionChanged += (_, _) => UpdateSharedListsSectionLayout();
        ChecklistView.ItemsSource = ViewModel.SelectedChecklistItems;
        SharedChecklistView.ItemsSource = _sharedChecklistItems;
        AttachmentsListView.ItemsSource = ViewModel.SelectedAttachments;
        NoticesListView.ItemsSource = ViewModel.Notices;
        LoadPersistedViewModes();
        _startupViewPrefs = _startupViewPrefsStore.Load();
        ViewModel.MyDayDisplayMode = MyDayDisplayModeResolver.Parse(_startupViewPrefs.MyDayDisplayMode);

        _currentTheme = TodoViewTheme.ResolvePersonalTheme(ViewModel, ViewModel.Today, IsDarkTheme);
        RootGrid.ActualThemeChanged += (_, _) =>
        {
            _lastTagFilterStripSignature = null;
            _lastCanvasTintBrush = null;
            _lastSidebarDarkTheme = null;
            _lastSharedMembersSignature = null;
            SyncAllUiFromViewModel();
        };
        ViewModel.PropertyChanged += OnViewModelPropertyChanged;
        ViewModel.SnapshotReloaded += OnViewModelSnapshotReloaded;
        ViewModel.Notices.CollectionChanged += OnNoticesCollectionChanged;

        _searchDebounceTimer = DispatcherQueue.CreateTimer();
        _searchDebounceTimer.Interval = TimeSpan.FromMilliseconds(120);
        _searchDebounceTimer.IsRepeating = false;
        _searchDebounceTimer.Tick += (_, _) => ApplyPendingSearchQuery();

        _personalDraftAutoSaveTimer = DispatcherQueue.CreateTimer();
        _personalDraftAutoSaveTimer.Interval = TimeSpan.FromMilliseconds(500);
        _personalDraftAutoSaveTimer.IsRepeating = false;
        _personalDraftAutoSaveTimer.Tick += (_, _) => _ = FlushPersonalTextDraftAsync(revertEmptyTitle: false);

        _sharedDraftAutoSaveTimer = DispatcherQueue.CreateTimer();
        _sharedDraftAutoSaveTimer.Interval = TimeSpan.FromMilliseconds(600);
        _sharedDraftAutoSaveTimer.IsRepeating = false;
        _sharedDraftAutoSaveTimer.Tick += (_, _) => _ = FlushSharedAutoSaveAsync();

        InspectorTitleBox.TextChanged += (_, _) => MarkPersonalInspectorDraftDirty();
        InspectorNoteBox.TextChanged += (_, _) => MarkPersonalInspectorDraftDirty();
        InspectorTagsBox.TextChanged += (_, _) => MarkPersonalInspectorDraftDirty();
        InspectorTitleBox.LostFocus += (_, _) => _ = FlushPersonalTextDraftAsync(revertEmptyTitle: true);
        InspectorNoteBox.LostFocus += (_, _) => _ = FlushPersonalTextDraftAsync(revertEmptyTitle: true);
        InspectorTagsBox.LostFocus += (_, _) => _ = FlushPersonalTextDraftAsync(revertEmptyTitle: true);
        InspectorTitleBox.KeyDown += (_, e) =>
        {
            if (e.Key == VirtualKey.Enter)
            {
                e.Handled = true;
                _ = FlushPersonalTextDraftAsync(revertEmptyTitle: true);
            }
        };
        InspectorTagsBox.KeyDown += (_, e) =>
        {
            if (e.Key == VirtualKey.Enter)
            {
                e.Handled = true;
                _ = FlushPersonalTextDraftAsync(revertEmptyTitle: true);
            }
        };

        SharedInspectorTitleBox.TextChanged += (_, _) =>
        {
            if (!_suppressInspectorEvents && _selectedSharedTask is not null)
            {
                MarkSharedInspectorDraftDirty();
                RequestSharedAutoSave(immediate: false);
            }
        };
        SharedNoteBox.TextChanged += (_, _) =>
        {
            if (!_suppressInspectorEvents && _selectedSharedTask is not null)
            {
                MarkSharedInspectorDraftDirty();
                RequestSharedAutoSave(immediate: false);
            }
        };
        SharedTagsBox.TextChanged += (_, _) =>
        {
            if (!_suppressInspectorEvents && _selectedSharedTask is not null)
            {
                MarkSharedInspectorDraftDirty();
                RequestSharedAutoSave(immediate: false);
            }
        };
        SharedInspectorTitleBox.LostFocus += (_, _) =>
        {
            if (_sharedInspectorHasUnsavedEdits)
                _ = FlushSharedAutoSaveAsync();
        };
        SharedNoteBox.LostFocus += (_, _) =>
        {
            if (_sharedInspectorHasUnsavedEdits)
                _ = FlushSharedAutoSaveAsync();
        };
        SharedTagsBox.LostFocus += (_, _) =>
        {
            if (_sharedInspectorHasUnsavedEdits)
                _ = FlushSharedAutoSaveAsync();
        };
        SharedInspectorTitleBox.KeyDown += (_, e) =>
        {
            if (e.Key == VirtualKey.Enter)
            {
                e.Handled = true;
                if (_sharedInspectorHasUnsavedEdits)
                    _ = FlushSharedAutoSaveAsync();
            }
        };
        SharedTagsBox.KeyDown += (_, e) =>
        {
            if (e.Key == VirtualKey.Enter)
            {
                e.Handled = true;
                if (_sharedInspectorHasUnsavedEdits)
                    _ = FlushSharedAutoSaveAsync();
            }
        };
        SharedDuePicker.DateChanged += (_, _) =>
        {
            if (!_suppressInspectorEvents && _selectedSharedTask is not null)
            {
                MarkSharedInspectorDraftDirty();
                RequestSharedAutoSave(immediate: true);
            }
        };
        SharedAssigneeCombo.SelectionChanged += (_, _) =>
        {
            if (!_suppressInspectorEvents && _selectedSharedTask is not null)
            {
                MarkSharedInspectorDraftDirty();
                RequestSharedAutoSave(immediate: true);
            }
        };

        try
        {
            _desktopShell = new WindowsDesktopShellService(
                this,
                onQuickAddActivated: () => DispatcherQueue.TryEnqueue(() => QuickAddBox.Focus(FocusState.Programmatic)),
                onExitRequested: () => DispatcherQueue.TryEnqueue(ExitApplication),
                onToggleWidgetRequested: () => DispatcherQueue.TryEnqueue(ToggleDesktopWidget));
        }
        catch
        {
            _desktopShell = null;
        }

        _updates = new(this);
        Closed += OnWindowClosed;
        _ = InitializeOnLoadAsync();
    }

    private void ConfigureTitleBarAndWindow()
    {
        try
        {
            ExtendsContentIntoTitleBar = true;
            SetTitleBar(AppTitleBar);
            if (AppWindow is { } appWindow)
            {
                appWindow.Resize(new SizeInt32(1240, 780));
                var titleBar = appWindow.TitleBar;
                titleBar.ButtonBackgroundColor = Colors.Transparent;
                titleBar.ButtonInactiveBackgroundColor = Colors.Transparent;
                titleBar.ButtonHoverBackgroundColor = TodoViewTheme.FromRgb(128, 128, 128, 28);
                titleBar.ButtonPressedBackgroundColor = TodoViewTheme.FromRgb(128, 128, 128, 48);
                UpdateTitleBarButtonTheme(IsDarkTheme);
            }
        }
        catch
        {
            // Ignore titlebar customization errors in unsupported host environments.
        }
    }

    private void UpdateTitleBarButtonTheme(bool isDark)
    {
        try
        {
            if (AppWindow is not { TitleBar: { } titleBar })
                return;
            var fg = isDark ? Colors.White : TodoViewTheme.FromRgb(24, 24, 27);
            var inactiveFg = isDark ? TodoViewTheme.FromRgb(160, 160, 168) : TodoViewTheme.FromRgb(120, 120, 128);
            titleBar.ButtonForegroundColor = fg;
            titleBar.ButtonHoverForegroundColor = fg;
            titleBar.ButtonPressedForegroundColor = fg;
            titleBar.ButtonInactiveForegroundColor = inactiveFg;
        }
        catch
        {
            // Ignore titlebar styling errors.
        }
    }

    public void RestoreAndActivate()
    {
        DispatcherQueue.TryEnqueue(() =>
        {
            _desktopShell?.ShowAndActivate();
            Activate();
        });
    }

    public void NotifyDeepLinkReceived(Uri uri)
    {
        DispatcherQueue.TryEnqueue(() =>
        {
            ViewModel.StatusBannerMessage = $"收到外部深链：{uri.Scheme}://{uri.Host}{uri.AbsolutePath}";
        });
    }

    public Task HandlePendingInviteTokenAsync(string token)
    {
        DispatcherQueue.TryEnqueue(async () =>
        {
            _hasExternalStartupNavigation = true;
            _pendingStartupSharedListId = null;
            RestoreAndActivate();
            await OpenJoinSharedInviteDialogAsync(token);
        });
        return Task.CompletedTask;
    }

    public Task HandleToastActionAsync(string action, string taskId, string? partitionToken = null, string? reminderId = null)
    {
        DispatcherQueue.TryEnqueue(async () =>
        {
            var currentToken = ViewModel.ActivePartition.PartitionToken;
            var matchesPartition = !string.IsNullOrEmpty(partitionToken)
                && string.Equals(partitionToken, currentToken, StringComparison.Ordinal);

            if (string.Equals(action, "complete", StringComparison.OrdinalIgnoreCase))
            {
                if (matchesPartition)
                    await ViewModel.MarkTaskCompletedAsync(taskId);
                else if (string.IsNullOrEmpty(partitionToken))
                    RestoreAndActivate();
                return;
            }

            if (string.Equals(action, "snooze15m", StringComparison.OrdinalIgnoreCase))
            {
                if (matchesPartition)
                    await ViewModel.SnoozeTaskReminderAsync(taskId, TimeSpan.FromMinutes(15), reminderId);
                else if (string.IsNullOrEmpty(partitionToken))
                    RestoreAndActivate();
                return;
            }

            if (string.Equals(action, "open_myday", StringComparison.OrdinalIgnoreCase))
            {
                if (!string.IsNullOrEmpty(partitionToken) && !matchesPartition)
                    return;

                _hasExternalStartupNavigation = true;
                _pendingStartupSharedListId = null;
                RestoreAndActivate();
                RunBatchedUiAction(
                    () =>
                    {
                        ExitSharedMode();
                        ViewModel.SelectSmartFilter(TodoSmartFilter.MyDay);
                    },
                    UiRefreshScope.All,
                    allowViewTransition: true);
                return;
            }

            if (string.Equals(action, "open", StringComparison.OrdinalIgnoreCase))
            {
                if (!string.IsNullOrEmpty(partitionToken) && !matchesPartition)
                    return;

                _hasExternalStartupNavigation = true;
                _pendingStartupSharedListId = null;
                RestoreAndActivate();
                if (!matchesPartition)
                    return;

                var found = ViewModel.GetAllTasksSnapshot()
                    .FirstOrDefault(t => string.Equals(t.Id, taskId, StringComparison.OrdinalIgnoreCase));
                if (found is not null)
                {
                    RunBatchedUiAction(
                        () =>
                        {
                            ExitSharedMode();
                            ViewModel.SelectSmartFilter(TodoSmartFilter.All);
                            ViewModel.SelectTask(found);
                        },
                        UiRefreshScope.All,
                        allowViewTransition: true);
                }
            }
        });
        return Task.CompletedTask;
    }

    private void OnWindowClosed(object sender, WindowEventArgs args)
    {
        if (!_allowExit && _desktopShell?.IsTrayRegistered == true)
        {
            if (_activeChecklistStepDraft is { IsDirty: true })
                _ = CommitActiveChecklistStepDraftAsync();
            if (_inspectorHasUnsavedEdits)
                _ = FlushPersonalTextDraftAsync(revertEmptyTitle: true);
            if (_sharedInspectorHasUnsavedEdits)
                _ = FlushSharedAutoSaveAsync();

            args.Handled = true;
            _desktopShell.HideToTray();
            return;
        }

        if (!_exitFlushCompleted)
        {
            args.Handled = true;
            if (!_isFinalExitFlushInProgress)
            {
                _isFinalExitFlushInProgress = true;
                if (Content is UIElement rootElement)
                    rootElement.IsHitTestVisible = false;
                _updates.Stop();
                _searchDebounceTimer?.Stop();
                _personalDraftAutoSaveTimer?.Stop();
                _sharedDraftAutoSaveTimer?.Stop();
                _ = FlushPendingSavesAndFinishCloseAsync();
            }
            return;
        }

        _isDetached = true;
        _updates.Stop();
        _searchDebounceTimer?.Stop();
        _personalDraftAutoSaveTimer?.Stop();
        _sharedDraftAutoSaveTimer?.Stop();
        ViewModel.PropertyChanged -= OnViewModelPropertyChanged;
        ViewModel.SnapshotReloaded -= OnViewModelSnapshotReloaded;
        ViewModel.Notices.CollectionChanged -= OnNoticesCollectionChanged;
        _desktopShell?.Dispose();
    }

    private async Task FlushPendingSavesAndFinishCloseAsync()
    {
        try
        {
            var tasks = new List<Task>(3);
            if (_activeChecklistStepDraft is { IsShared: false, IsDirty: true })
                tasks.Add(CommitActiveChecklistStepDraftAsync());
            else if (_activeChecklistStepRenameTask is { IsCompleted: false } activeRename)
                tasks.Add(activeRename);

            if (_inspectorHasUnsavedEdits)
                tasks.Add(FlushPersonalTextDraftAsync(revertEmptyTitle: true));
            else if (_activePersonalFlushTask is { IsCompleted: false } activePersonal)
                tasks.Add(activePersonal);

            if (_sharedInspectorHasUnsavedEdits || HasActiveSharedStepDraft)
                tasks.Add(FlushSharedAutoSaveAsync());
            else if (_activeSharedSaveLoopTask is { IsCompleted: false } activeShared)
                tasks.Add(activeShared);

            if (tasks.Count > 0)
            {
                await Task.WhenAny(Task.WhenAll(tasks), Task.Delay(TimeSpan.FromSeconds(5)));
            }

            // Atomically close token refresh admission and drain both the active coordinator and any
            // retiring coordinators from earlier deployment switches within one shared shutdown deadline.
            await _app.DrainAllCoordinatorsForShutdownAsync(TimeSpan.FromSeconds(4));
        }
        catch
        {
            // Continue shutdown even if a network save or auth drain fails during app exit.
        }
        finally
        {
            _exitFlushCompleted = true;
            _isFinalExitFlushInProgress = false;
            DispatcherQueue.TryEnqueue(Close);
        }
    }

    private void ExitApplication()
    {
        _allowExit = true;
        _desktopWidget?.ForceClose();
        Close();
    }

    private async Task InitializeOnLoadAsync()
    {
        try
        {
            await _app.InitializeWorkspaceAsync();
            if (!_hasExternalStartupNavigation)
                ApplyStartupViewForCurrentPartition();
            SyncAllUiFromViewModel();
            if (_widgetPrefsStore.Load().IsOpen)
                ShowDesktopWidget();
            if (ViewModel.AuthStatus == AuthSessionStatus.Authenticated)
                await RefreshSharedListsAsync();
        }
        catch (Exception ex)
        {
            StatusBannerInfoBar.Title = $"初始化失败：{ex.Message}";
            StatusBannerInfoBar.Severity = InfoBarSeverity.Error;
            StatusBannerInfoBar.IsOpen = true;
        }
    }

    private void OnToggleDesktopWidgetClick(object sender, RoutedEventArgs e) =>
        ToggleDesktopWidget();

    private void ToggleDesktopWidget()
    {
        if (_desktopWidget?.IsWidgetVisible == true)
            HideDesktopWidget();
        else
            ShowDesktopWidget();
    }

    private void ShowDesktopWidget()
    {
        _desktopWidget ??= new DesktopWidgetWindow(
            ViewModel,
            _widgetPrefsStore,
            onOpenMainWindow: OpenMainWindowFromWidget,
            onVisibilityChanged: () => DispatcherQueue.TryEnqueue(UpdateDesktopWidgetToggleIcon));
        _desktopWidget.ShowWidget();
    }

    private void HideDesktopWidget()
    {
        _desktopWidget?.HideWidget();
    }

    private void UpdateDesktopWidgetToggleIcon()
    {
        if (_isDetached)
            return;
        DesktopWidgetToggleIcon.Foreground = _desktopWidget?.IsWidgetVisible == true
            ? _currentTheme.AccentBrush
            : TodoViewTheme.MutedBrush(IsDarkTheme);
    }

    private void OpenMainWindowFromWidget(string? taskId)
    {
        RestoreAndActivate();
        if (!string.IsNullOrWhiteSpace(taskId))
        {
            _hasExternalStartupNavigation = true;
            _pendingStartupSharedListId = null;
            var found = ViewModel.GetAllTasksSnapshot()
                .FirstOrDefault(t => string.Equals(t.Id, taskId, StringComparison.OrdinalIgnoreCase));
            if (found is not null)
            {
                RunBatchedUiAction(
                    () =>
                    {
                        ExitSharedMode();
                        ViewModel.SelectSmartFilter(TodoSmartFilter.All);
                        ViewModel.SelectTask(found);
                    },
                    UiRefreshScope.All,
                    allowViewTransition: true);
            }
        }
    }

    private void OnViewModelPropertyChanged(object? sender, PropertyChangedEventArgs e)
    {
        var scope = MapPropertyToRefreshScope(e.PropertyName);
        if (scope != UiRefreshScope.None)
            ScheduleUiSync(scope);
    }

    private void OnViewModelSnapshotReloaded(object? sender, EventArgs e)
    {
        ScheduleUiSync(
            UiRefreshScope.SidebarStructure
            | UiRefreshScope.SidebarSelection
            | UiRefreshScope.HeaderAndTheme
            | UiRefreshScope.TagFilterStrip
            | UiRefreshScope.TaskList
            | UiRefreshScope.Autocomplete
            | UiRefreshScope.Inspector
            | UiRefreshScope.Banners);
    }

    private void OnNoticesCollectionChanged(object? sender, NotifyCollectionChangedEventArgs e)
    {
        ScheduleUiSync(UiRefreshScope.Banners);
    }

    private static UiRefreshScope MapPropertyToRefreshScope(string? propertyName) => propertyName switch
    {
        null or "" => UiRefreshScope.All,
        nameof(TodoWorkspaceViewModel.DraftTitle)
            or nameof(TodoWorkspaceViewModel.DraftNote)
            or nameof(TodoWorkspaceViewModel.DraftDueDate)
            or nameof(TodoWorkspaceViewModel.DraftRecurrencePreset)
            or nameof(TodoWorkspaceViewModel.DraftListId)
            or nameof(TodoWorkspaceViewModel.DraftTagsText)
            or nameof(TodoWorkspaceViewModel.DraftReminderEnabled)
            or nameof(TodoWorkspaceViewModel.DraftReminderDate)
            or nameof(TodoWorkspaceViewModel.DraftReminderTime) => UiRefreshScope.None,
        nameof(TodoWorkspaceViewModel.AuthStatus)
            or nameof(TodoWorkspaceViewModel.AccountDisplayName)
            or nameof(TodoWorkspaceViewModel.AccountAvatarUrl)
            or nameof(TodoWorkspaceViewModel.IsSyncing)
            or nameof(TodoWorkspaceViewModel.LastSyncedText)
            or nameof(TodoWorkspaceViewModel.PendingOutboxCount) => UiRefreshScope.Account | UiRefreshScope.HeaderAndTheme,
        nameof(TodoWorkspaceViewModel.MigratableGuestCount)
            or nameof(TodoWorkspaceViewModel.HasMigratableGuestData)
            or nameof(TodoWorkspaceViewModel.StatusBannerMessage) => UiRefreshScope.Banners,
        nameof(TodoWorkspaceViewModel.MyDayCount)
            or nameof(TodoWorkspaceViewModel.ImportantCount)
            or nameof(TodoWorkspaceViewModel.PlannedCount)
            or nameof(TodoWorkspaceViewModel.OverdueCount)
            or nameof(TodoWorkspaceViewModel.AllActiveCount)
            or nameof(TodoWorkspaceViewModel.InboxCount) => UiRefreshScope.SidebarSelection | UiRefreshScope.HeaderAndTheme,
        nameof(TodoWorkspaceViewModel.CurrentFilter)
            or nameof(TodoWorkspaceViewModel.SelectedListId)
            or nameof(TodoWorkspaceViewModel.SelectedTagFilter)
            or nameof(TodoWorkspaceViewModel.CurrentViewTitle)
            or nameof(TodoWorkspaceViewModel.CurrentViewMode)
            or nameof(TodoWorkspaceViewModel.SortMode)
            or nameof(TodoWorkspaceViewModel.IgnoreOrganizing)
            or nameof(TodoWorkspaceViewModel.MyDayDisplayMode)
            or nameof(TodoWorkspaceViewModel.InViewTagFilter)
            or nameof(TodoWorkspaceViewModel.UncategorizedCount)
            or nameof(TodoWorkspaceViewModel.SearchQuery) =>
            UiRefreshScope.SidebarSelection
            | UiRefreshScope.HeaderAndTheme
            | UiRefreshScope.TagFilterStrip
            | UiRefreshScope.TaskList
            | UiRefreshScope.Autocomplete,
        nameof(TodoWorkspaceViewModel.SelectedTask)
            or nameof(TodoWorkspaceViewModel.HasSelectedTask)
            or nameof(TodoWorkspaceViewModel.IsSelectedTaskInMyDay)
            or nameof(TodoWorkspaceViewModel.IsSelectedTaskImportant)
            or nameof(TodoWorkspaceViewModel.IsSelectedTaskCompleted) => UiRefreshScope.Inspector,
        _ => UiRefreshScope.None,
    };

    private void ScheduleUiSync(
        UiRefreshScope scope,
        bool allowViewTransition = false,
        bool forceContentTransition = false)
    {
        if (_isDetached || scope == UiRefreshScope.None)
            return;

        if (_isDetached)
            return;

        bool shouldEnqueue;
        lock (_uiSyncLock)
        {
            _pendingScopes |= scope;
            _pendingViewTransition |= allowViewTransition;
            _pendingForceContentTransition |= forceContentTransition;

            if (_suppressQueuedSync || _uiSyncScheduled)
                return;

            _uiSyncScheduled = true;
            shouldEnqueue = true;
        }

        if (shouldEnqueue && !DispatcherQueue.TryEnqueue(FlushScheduledUiSync))
        {
            lock (_uiSyncLock)
                _uiSyncScheduled = false;
        }
    }

    private void FlushScheduledUiSync()
    {
        lock (_uiSyncLock)
            _uiSyncScheduled = false;
        FlushPendingUiSync();
    }

    private void RunBatchedUiAction(
        Action action,
        UiRefreshScope extraScopes,
        bool allowViewTransition = false,
        bool forceContentTransition = false)
    {
        if (_isDetached)
            return;

        lock (_uiSyncLock)
            _suppressQueuedSync = true;
        try
        {
            action();
            lock (_uiSyncLock)
            {
                _pendingScopes |= extraScopes;
                _pendingViewTransition |= allowViewTransition;
                _pendingForceContentTransition |= forceContentTransition;
            }
        }
        finally
        {
            lock (_uiSyncLock)
                _suppressQueuedSync = false;
        }

        FlushPendingUiSync();
    }

    private void AddPendingScopes(UiRefreshScope scopes)
    {
        lock (_uiSyncLock)
            _pendingScopes |= scopes;
    }

    private void FlushScopeImmediate(
        UiRefreshScope scopes,
        bool allowViewTransition = false,
        bool forceContentTransition = false)
    {
        if (_isDetached)
            return;

        lock (_uiSyncLock)
        {
            _pendingScopes |= scopes;
            _pendingViewTransition |= allowViewTransition;
            _pendingForceContentTransition |= forceContentTransition;
        }
        FlushPendingUiSync();
    }

    private void SyncAllUiFromViewModel(bool allowViewTransition = false) =>
        FlushScopeImmediate(UiRefreshScope.All, allowViewTransition: allowViewTransition);

    private bool HasMatchingSharedSnapshot() =>
        _isSharedMode
        && _activeSharedSnapshot is not null
        && !string.IsNullOrWhiteSpace(_requestedSharedListId)
        && string.Equals(_activeSharedSnapshot.List.Id, _requestedSharedListId, StringComparison.Ordinal);

    private bool IsCurrentSharedRequest(long generation, string listId, string deploymentKey, string? subject) =>
        !_isDetached
        && _isSharedMode
        && _sharedNavGeneration == generation
        && string.Equals(_requestedSharedListId, listId, StringComparison.Ordinal)
        && string.Equals(_app.Deployment.DeploymentKey, deploymentKey, StringComparison.Ordinal)
        && string.Equals(_app.Coordinator.AuthClient.CurrentSnapshot.Subject, subject, StringComparison.Ordinal);

    private string? FindRequestedSharedListTitle() =>
        _sharedLists.FirstOrDefault(l => string.Equals(l.Id, _requestedSharedListId, StringComparison.Ordinal))?.Title;

    private string ComputeCurrentViewKey()
    {
        if (_isSharedMode)
        {
            var id = _requestedSharedListId ?? _activeSharedListIdForFilter ?? _activeSharedSnapshot?.List.Id ?? "";
            return $"shared:{id}";
        }
        return ViewModel.ActiveViewKey;
    }

    private void FlushPendingUiSync()
    {
        if (_isDetached)
            return;

        UiRefreshScope scopes;
        bool shouldAnimateViewTransition;
        bool forceContentTransition;
        lock (_uiSyncLock)
        {
            scopes = _pendingScopes;
            shouldAnimateViewTransition = _pendingViewTransition;
            forceContentTransition = _pendingForceContentTransition;
            _pendingScopes = UiRefreshScope.None;
            _pendingViewTransition = false;
            _pendingForceContentTransition = false;
        }

        if (scopes == UiRefreshScope.None)
            return;

        TodoViewTheme.ActivateTagColors(TagColorScope);
        var isDark = IsDarkTheme;
        var today = ViewModel.Today;
        var currentViewKey = ComputeCurrentViewKey();
        var viewChanged = _lastRenderedViewKey is not null
            && !string.Equals(_lastRenderedViewKey, currentViewKey, StringComparison.Ordinal);

        if ((scopes & UiRefreshScope.TitleBarTheme) != 0 && _lastTitleBarDarkTheme != isDark)
        {
            UpdateTitleBarButtonTheme(isDark);
            _lastTitleBarDarkTheme = isDark;
        }

        if ((scopes & UiRefreshScope.Account) != 0)
            SyncAccountSection();

        if ((scopes & UiRefreshScope.HeaderAndTheme) != 0 || (scopes & UiRefreshScope.TaskList) != 0)
            SyncHeaderAndThemeSection(isDark, today);

        if ((scopes & UiRefreshScope.SidebarStructure) != 0 || _lastSidebarDarkTheme != isDark)
        {
            TagsSection.Visibility = ViewModel.Tags.Count > 0 ? Visibility.Visible : Visibility.Collapsed;
            RebuildPersonalListsSidebar(isDark);
            RebuildTagsSidebar(isDark);
            RebuildSharedListsSidebar(isDark);
            _lastSidebarDarkTheme = isDark;
            scopes |= UiRefreshScope.SidebarSelection;
        }
        else if ((scopes & UiRefreshScope.SidebarSelection) != 0)
        {
            TagsSection.Visibility = ViewModel.Tags.Count > 0 ? Visibility.Visible : Visibility.Collapsed;
        }

        if ((scopes & UiRefreshScope.SidebarSelection) != 0)
            UpdateSidebarSelection(isDark);

        if ((scopes & UiRefreshScope.Banners) != 0)
            SyncBanners();

        if (viewChanged)
        {
            ExitMultiSelectState();
        }

        if (_isSharedMode)
        {
            ExitMultiSelectState();
            AddExistingTasksButton.Visibility = Visibility.Collapsed;
            MultiSelectButton.Visibility = Visibility.Collapsed;
            if (HasMatchingSharedSnapshot())
            {
                var snapshot = _activeSharedSnapshot!;
                var isByTag = GetCurrentSharedViewMode(snapshot.List.Id) == TodoTaskViewMode.ByTag;

                if ((scopes & UiRefreshScope.HeaderAndTheme) != 0)
                {
                    CurrentViewTitleText.Text = snapshot.List.Title;
                    PendingOutboxBadge.Visibility = Visibility.Collapsed;
                    MyDaySuggestionsButton.Visibility = Visibility.Collapsed;
                    MyDayStrategyButton.Visibility = Visibility.Collapsed;
                    OverdueSummaryBanner.Visibility = Visibility.Collapsed;
                    SharedManageButton.Visibility = Visibility.Visible;
                    SharedGroupTagsButton.Visibility = Visibility.Visible;
                    SharedRefreshButton.Visibility = Visibility.Visible;
                    SharedManageButton.IsEnabled = true;
                    SharedGroupTagsButton.IsEnabled = true;
                    SharedRefreshButton.IsEnabled = !_isSharedListLoading;
                    QuickAddBox.IsEnabled = true;
                    RebuildSharedMembersAvatars();
                    UpdateTaskViewMenu(isByTag, snapshot.List.Id);
                }

                if ((scopes & UiRefreshScope.TagFilterStrip) != 0)
                    RebuildSharedTagFilterStrip(currentViewKey, isDark);

                if ((scopes & UiRefreshScope.TaskList) != 0)
                    SyncSharedTasksUi(isDark, today, isByTag, viewChanged);

                if ((scopes & UiRefreshScope.Inspector) != 0)
                    SyncSharedInspectorFromSelection();
            }
            else
            {
                if ((scopes & UiRefreshScope.HeaderAndTheme) != 0)
                {
                    CurrentViewTitleText.Text = FindRequestedSharedListTitle() ?? "共享清单";
                    PendingOutboxBadge.Visibility = Visibility.Collapsed;
                    MyDaySuggestionsButton.Visibility = Visibility.Collapsed;
                    MyDayStrategyButton.Visibility = Visibility.Collapsed;
                    OverdueSummaryBanner.Visibility = Visibility.Collapsed;
                    SharedManageButton.Visibility = Visibility.Visible;
                    SharedGroupTagsButton.Visibility = Visibility.Visible;
                    SharedRefreshButton.Visibility = Visibility.Visible;
                    SharedManageButton.IsEnabled = false;
                    SharedGroupTagsButton.IsEnabled = false;
                    SharedRefreshButton.IsEnabled = !_isSharedListLoading;
                    QuickAddBox.IsEnabled = false;
                    SharedMembersAvatarPanel.Visibility = Visibility.Collapsed;
                    SortModeButton.Visibility = Visibility.Collapsed;
                }

                if ((scopes & UiRefreshScope.TagFilterStrip) != 0)
                    RebuildSharedTagFilterStrip(currentViewKey, isDark);

                if ((scopes & UiRefreshScope.TaskList) != 0)
                {
                    ActiveTasksView.Visibility = Visibility.Collapsed;
                    PersonalGroupedScroll.Visibility = Visibility.Collapsed;
                    SharedActiveTasksView.Visibility = Visibility.Collapsed;
                    SharedGroupedScroll.Visibility = Visibility.Collapsed;
                    ClearSharedActiveRowLists();
                    ClearSharedCompletedRowLists();
                    ClearSharedGroupedPanel();
                    ShowSharedPendingOrErrorState(isDark);
                }

                if ((scopes & UiRefreshScope.Inspector) != 0)
                    SyncSharedInspectorFromSelection();
            }
        }
        else
        {
            var isByTag = ViewModel.CurrentViewMode == TodoTaskViewMode.ByTag;

            if ((scopes & UiRefreshScope.HeaderAndTheme) != 0)
            {
                CurrentViewTitleText.Text = ViewModel.CurrentViewTitle;
                SharedMembersAvatarPanel.Visibility = Visibility.Collapsed;
                SharedManageButton.Visibility = Visibility.Collapsed;
                SharedGroupTagsButton.Visibility = Visibility.Collapsed;
                SharedRefreshButton.Visibility = Visibility.Collapsed;
                QuickAddBox.IsEnabled = true;
                var isMyDayView = ViewModel.CurrentFilter == TodoSmartFilter.MyDay;
                MyDaySuggestionsButton.Visibility = isMyDayView
                    ? Visibility.Visible
                    : Visibility.Collapsed;
                MyDayStrategyButton.Visibility = isMyDayView
                    ? Visibility.Visible
                    : Visibility.Collapsed;
                MyDayStrategyButtonText.Text = MyDayDisplayModeResolver.GetShortLabel(ViewModel.MyDayDisplayMode);
                UpdateTaskViewMenu(isByTag);
                AddExistingTasksButton.Visibility = ViewModel.CurrentFilter == TodoSmartFilter.CustomList && !string.IsNullOrWhiteSpace(ViewModel.SelectedListId)
                    ? Visibility.Visible
                    : Visibility.Collapsed;

                if (ViewModel.PendingOutboxCount > 0)
                {
                    PendingOutboxText.Text = $"待同步 {ViewModel.PendingOutboxCount}";
                    PendingOutboxBadge.Visibility = Visibility.Visible;
                }
                else
                {
                    PendingOutboxBadge.Visibility = Visibility.Collapsed;
                }

            }

            if ((scopes & UiRefreshScope.TagFilterStrip) != 0)
                RebuildPersonalTagFilterStrip(currentViewKey, isDark);

            if ((scopes & UiRefreshScope.TaskList) != 0)
                SyncPersonalTasksUi(isDark, today, isByTag, viewChanged);

            if ((scopes & (UiRefreshScope.HeaderAndTheme | UiRefreshScope.TaskList)) != 0)
            {
                var visibleCount = GetVisibleSelectablePersonalTaskIds().Count;
                MultiSelectButton.Visibility = visibleCount > 0 || _isMultiSelectMode
                    ? Visibility.Visible
                    : Visibility.Collapsed;
                MultiSelectButtonText.Text = _isMultiSelectMode ? "取消多选" : "多选";
                SyncMultiSelectBarUi();
            }

            if ((scopes & UiRefreshScope.Inspector) != 0)
                SyncInspectorFromViewModel();
        }

        if ((scopes & UiRefreshScope.Autocomplete) != 0)
            RebuildQuickAddAutocomplete(isDark);

        if ((scopes & UiRefreshScope.TaskList) != 0)
            _lastRenderedViewKey = currentViewKey;

        if (viewChanged && shouldAnimateViewTransition)
        {
            FluentMotionHelper.AnimateViewEntrance(
                TasksContentHost,
                ViewHeaderIconBadge,
                ViewHeaderTextStack);
        }
        else if (forceContentTransition)
        {
            FluentMotionHelper.AnimateViewEntrance(
                TasksContentHost,
                headerIconBadge: null,
                headerTextStack: null);
        }
    }

    private void SyncAccountSection()
    {
        var isGuest = ViewModel.AuthStatus == AuthSessionStatus.Guest;
        AccountNameText.Text = ViewModel.AccountDisplayName;
        AccountAvatarPicture.DisplayName = ViewModel.AccountDisplayName;
        var allowLoopbackAvatar = IsLoopbackOrigin(_app.Deployment.AuthIssuerUrl);
        var safeAvatar = OAuthProtocol.SanitizeAvatarUrl(ViewModel.AccountAvatarUrl, allowLoopbackAvatar);
        if (!_hasLastAccountAvatarUrl || !string.Equals(_lastAccountAvatarUrl, safeAvatar, StringComparison.Ordinal))
        {
            _lastAccountAvatarUrl = safeAvatar;
            _hasLastAccountAvatarUrl = true;
            AccountAvatarPicture.ProfilePicture = safeAvatar is not null && Uri.TryCreate(safeAvatar, UriKind.Absolute, out var avatarUri)
                ? new BitmapImage(avatarUri)
                : null;
        }

        if (isGuest)
        {
            AccountSubtitleText.Text = "本地离线 · guest";
            TitleBarSyncBadgeText.Text = "离线模式";
        }
        else if (ViewModel.AuthStatus == AuthSessionStatus.ReauthRequired)
        {
            AccountSubtitleText.Text = TodoAuthErrorMessages.ReauthSubtitle();
            TitleBarSyncBadgeText.Text = TodoAuthErrorMessages.ReauthBadgeText();
        }
        else if (ViewModel.IsSyncing)
        {
            AccountSubtitleText.Text = "正在同步...";
            TitleBarSyncBadgeText.Text = "正在同步...";
        }
        else if (ViewModel.PendingOutboxCount > 0)
        {
            AccountSubtitleText.Text = $"待同步 {ViewModel.PendingOutboxCount} 项";
            TitleBarSyncBadgeText.Text = $"待同步 {ViewModel.PendingOutboxCount} 项";
        }
        else
        {
            AccountSubtitleText.Text = ViewModel.LastSyncedText;
            TitleBarSyncBadgeText.Text = ViewModel.LastSyncedText;
        }

        SignInButton.Visibility = isGuest ? Visibility.Visible : Visibility.Collapsed;
        SyncButton.Visibility = isGuest ? Visibility.Collapsed : Visibility.Visible;
        SyncButton.IsEnabled = !ViewModel.IsSyncing && ViewModel.AuthStatus == AuthSessionStatus.Authenticated;
        SyncButtonIcon.Visibility = ViewModel.IsSyncing ? Visibility.Collapsed : Visibility.Visible;
        SyncProgressRing.IsActive = ViewModel.IsSyncing;
        SyncProgressRing.Visibility = ViewModel.IsSyncing ? Visibility.Visible : Visibility.Collapsed;
        UpdateSharedListsSectionLayout();
        UploadAttachmentButton.IsEnabled = !isGuest;
    }

    private void SyncHeaderAndThemeSection(bool isDark, DateOnly today)
    {
        if (_isSharedMode)
        {
            _currentTheme = HasMatchingSharedSnapshot()
                ? TodoViewTheme.ResolveSharedTheme(_activeSharedSnapshot!, isDark)
                : TodoViewTheme.ResolveSharedPlaceholderTheme(
                    _isSharedListLoading ? "正在加载共享清单..." : "共享清单暂未加载",
                    isDark);
        }
        else
        {
            _currentTheme = TodoViewTheme.ResolvePersonalTheme(ViewModel, today, isDark);
        }

        FluentMotionHelper.AnimateTintCrossFade(
            CanvasThemeTintLayerPrev,
            CanvasThemeTintLayer,
            _lastCanvasTintBrush,
            _currentTheme.CanvasGradientBrush);
        _lastCanvasTintBrush = _currentTheme.CanvasGradientBrush;

        ViewHeaderIconBadge.Background = _currentTheme.IconBadgeBackgroundBrush;
        ViewHeaderIcon.Glyph = _currentTheme.IconGlyph;
        ViewHeaderIcon.Foreground = _currentTheme.AccentBrush;
        QuickAddLeadingIcon.Foreground = _currentTheme.AccentBrush;
        DesktopWidgetToggleIcon.Foreground = _desktopWidget?.IsWidgetVisible == true
            ? _currentTheme.AccentBrush
            : TodoViewTheme.MutedBrush(isDark);
        CurrentViewSubtitleText.Text = _currentTheme.Subtitle;
    }

    private void SyncBanners()
    {
        GuestMergeInfoBar.IsOpen = ViewModel.HasMigratableGuestData;
        GuestMergeInfoBar.Message = ViewModel.HasMigratableGuestData
            ? $"有 {ViewModel.MigratableGuestCount} 条离线期间的清单/待办尚未合并"
            : "";

        if (!string.IsNullOrWhiteSpace(ViewModel.StatusBannerMessage))
        {
            if (ViewModel.IsReauthBannerActive)
                ClearStatusBannerUndo();
            StatusBannerInfoBar.Title = ViewModel.StatusBannerMessage;
            if (_bannerUndoAction is not null)
            {
                var undoBtn = new Button
                {
                    Content = "撤销",
                    Padding = new Thickness(10, 4, 10, 4),
                };
                var expectedSubject = _bannerUndoOriginatingSubject;
                var action = _bannerUndoAction;
                undoBtn.Click += async (_, _) =>
                {
                    ClearStatusBannerUndo();
                    ViewModel.StatusBannerMessage = null;
                    StatusBannerInfoBar.IsOpen = false;
                    if (string.Equals(_app.Coordinator.AuthClient.CurrentSnapshot.Subject, expectedSubject, StringComparison.Ordinal))
                    {
                        await action();
                        FlushPendingUiSync();
                    }
                };
                StatusBannerInfoBar.ActionButton = undoBtn;
            }
            else
            {
                StatusBannerInfoBar.ActionButton = null;
            }
            StatusBannerInfoBar.IsOpen = true;
        }
        else
        {
            StatusBannerInfoBar.ActionButton = null;
            StatusBannerInfoBar.IsOpen = false;
        }

        NoticesListView.Visibility = ViewModel.Notices.Count > 0 ? Visibility.Visible : Visibility.Collapsed;
    }

    private void UpdateSidebarSelection(bool isDark)
    {
        string? nextNavKey = null;
        Border? nextIndicator = null;

        void TrackSelected(string key, Border indicator)
        {
            nextNavKey = key;
            nextIndicator = indicator;
        }

        if (UpdateSmartNavItem(
            TodoSmartFilter.MyDay,
            NavMyDayBorder,
            NavMyDayIndicator,
            NavMyDayIcon,
            NavMyDayLabel,
            MyDayCountText,
            ViewModel.MyDayCount,
            isOverdueHighlight: false,
            isDark))
        {
            TrackSelected("smart:MyDay", NavMyDayIndicator);
        }

        if (UpdateSmartNavItem(
            TodoSmartFilter.Important,
            NavImportantBorder,
            NavImportantIndicator,
            NavImportantIcon,
            NavImportantLabel,
            ImportantCountText,
            ViewModel.ImportantCount,
            isOverdueHighlight: false,
            isDark))
        {
            TrackSelected("smart:Important", NavImportantIndicator);
        }

        if (UpdateSmartNavItem(
            TodoSmartFilter.Planned,
            NavPlannedBorder,
            NavPlannedIndicator,
            NavPlannedIcon,
            NavPlannedLabel,
            PlannedCountText,
            ViewModel.PlannedCount,
            isOverdueHighlight: ViewModel.OverdueCount > 0,
            isDark))
        {
            TrackSelected("smart:Planned", NavPlannedIndicator);
        }

        if (UpdateSmartNavItem(
            TodoSmartFilter.All,
            NavAllBorder,
            NavAllIndicator,
            NavAllIcon,
            NavAllLabel,
            AllCountText,
            ViewModel.AllActiveCount,
            isOverdueHighlight: false,
            isDark))
        {
            TrackSelected("smart:All", NavAllIndicator);
        }

        if (UpdateSmartNavItem(
            TodoSmartFilter.Inbox,
            NavInboxBorder,
            NavInboxIndicator,
            NavInboxIcon,
            NavInboxLabel,
            InboxCountText,
            ViewModel.InboxCount,
            isOverdueHighlight: false,
            isDark))
        {
            TrackSelected("smart:Inbox", NavInboxIndicator);
        }

        foreach (var (listId, visual) in _personalListVisuals)
        {
            var isSelected = !_isSharedMode
                && ViewModel.CurrentFilter == TodoSmartFilter.CustomList
                && string.Equals(ViewModel.SelectedListId, listId, StringComparison.OrdinalIgnoreCase);
            ApplySidebarVisualSelection(visual, isSelected, isDark);
            if (isSelected)
                TrackSelected(visual.Key, visual.Indicator);
        }

        foreach (var (tag, visual) in _tagVisuals)
        {
            var isSelected = !_isSharedMode
                && ViewModel.CurrentFilter == TodoSmartFilter.Tag
                && string.Equals(ViewModel.SelectedTagFilter, tag, StringComparison.OrdinalIgnoreCase);
            ApplySidebarVisualSelection(visual, isSelected, isDark);
            if (isSelected)
                TrackSelected(visual.Key, visual.Indicator);
        }

        var activeSharedId = _requestedSharedListId ?? _activeSharedListIdForFilter ?? _activeSharedSnapshot?.List.Id;
        foreach (var (sharedId, visual) in _sharedListVisuals)
        {
            var isSelected = _isSharedMode && string.Equals(activeSharedId, sharedId, StringComparison.OrdinalIgnoreCase);
            ApplySidebarVisualSelection(visual, isSelected, isDark);
            if (isSelected)
                TrackSelected(visual.Key, visual.Indicator);
        }

        if (nextNavKey is not null
            && nextIndicator is not null
            && !string.Equals(_lastSelectedNavKey, nextNavKey, StringComparison.Ordinal))
        {
            FluentMotionHelper.AnimateNavIndicatorIn(nextIndicator);
        }
        _lastSelectedNavKey = nextNavKey;
    }

    private static void ApplySidebarVisualSelection(SidebarNavVisual visual, bool isSelected, bool isDark)
    {
        visual.Indicator.Visibility = isSelected ? Visibility.Visible : Visibility.Collapsed;
        visual.RowBorder.Background = isSelected
            ? TodoViewTheme.Brush(TodoViewTheme.WithAlpha(visual.AccentColor, isDark ? (byte)38 : (byte)24))
            : TodoViewTheme.TransparentBrush;
        visual.TitleBlock.FontWeight = isSelected ? FontWeights.SemiBold : FontWeights.Normal;
    }

    private void SyncPersonalTasksUi(bool isDark, DateOnly today, bool isByTag, bool viewChanged)
    {
        var modeChanged = _lastRenderedIsByTag != isByTag;
        _lastRenderedIsByTag = isByTag;

        if (viewChanged)
        {
            CompletedExpander.IsExpanded = false;
            PersonalGroupedCompletedExpander.IsExpanded = false;
            ClearPersonalCompletedRowLists();
            _personalCompletedRowsDirty = true;
            ResetPersonalScrollPositions();
        }
        else if (modeChanged)
        {
            ClearPersonalCompletedRowLists();
            _personalCompletedRowsDirty = true;
        }

        var isPlannedGrouped = ViewModel.CurrentFilter == TodoSmartFilter.Planned
            && string.IsNullOrWhiteSpace(ViewModel.SearchQuery);
        var plannedSections = isPlannedGrouped ? ViewModel.GetPlannedSections() : [];
        var personalGroups = (!isPlannedGrouped && isByTag) ? ViewModel.GetActiveTagGroups() : [];
        var isEmpty = isPlannedGrouped
            ? (plannedSections.Count == 0 && ViewModel.CompletedTasks.Count == 0)
            : isByTag
                ? (personalGroups.Count == 0 && ViewModel.CompletedTasks.Count == 0)
                : (ViewModel.ActiveTasks.Count == 0 && ViewModel.CompletedTasks.Count == 0);

        var todayOverdueTasks = (ViewModel.CurrentFilter == TodoSmartFilter.MyDay
            && ViewModel.MyDayDisplayMode == MyDayDisplayMode.IncludeOverdue)
            ? ViewModel.ActiveTasks.Where(t => t.IsOverdue(today)).ToList()
            : [];
        if (todayOverdueTasks.Count > 0)
        {
            OverdueSummaryBannerText.Text = $"有 {todayOverdueTasks.Count} 项已逾期";
            OverdueSummaryBanner.Visibility = Visibility.Visible;
        }
        else
        {
            OverdueSummaryBanner.Visibility = Visibility.Collapsed;
        }

        SharedActiveTasksView.Visibility = Visibility.Collapsed;
        SharedGroupedScroll.Visibility = Visibility.Collapsed;

        if (isEmpty)
        {
            ActiveTasksView.Visibility = Visibility.Collapsed;
            PersonalGroupedScroll.Visibility = Visibility.Collapsed;
            ClearPersonalActiveRowLists();
            ClearPersonalGroupedPanel();
            ShowEmptyState(isShared: false, isDark);
            return;
        }

        EmptyStatePanel.Visibility = Visibility.Collapsed;
        var hasCompleted = ViewModel.CompletedTasks.Count > 0;
        var completedHeader = $"已完成 ({ViewModel.CompletedTasks.Count})";

        if (isPlannedGrouped)
        {
            ActiveTasksView.Visibility = Visibility.Collapsed;
            ClearPersonalActiveRowLists();
            PersonalGroupedScroll.Visibility = Visibility.Visible;
            RebuildPersonalPlannedSections(plannedSections, isDark, today);

            PersonalGroupedCompletedExpander.Visibility = hasCompleted ? Visibility.Visible : Visibility.Collapsed;
            PersonalGroupedCompletedExpander.Header = completedHeader;

            if (hasCompleted && PersonalGroupedCompletedExpander.IsExpanded)
            {
                BuildPersonalCompletedTaskRows(isDark, today, PersonalGroupedCompletedTasksView);
                _personalCompletedRowsDirty = false;
            }
            else
            {
                ClearPersonalCompletedRowLists();
                _personalCompletedRowsDirty = hasCompleted;
            }
        }
        else if (isByTag)
        {
            ActiveTasksView.Visibility = Visibility.Collapsed;
            ClearPersonalActiveRowLists();
            PersonalGroupedScroll.Visibility = Visibility.Visible;
            RebuildPersonalGroupedTasks(personalGroups, isDark, today);

            PersonalGroupedCompletedExpander.Visibility = hasCompleted ? Visibility.Visible : Visibility.Collapsed;
            PersonalGroupedCompletedExpander.Header = completedHeader;

            if (hasCompleted && PersonalGroupedCompletedExpander.IsExpanded)
            {
                BuildPersonalCompletedTaskRows(isDark, today, PersonalGroupedCompletedTasksView);
                _personalCompletedRowsDirty = false;
            }
            else
            {
                ClearPersonalCompletedRowLists();
                _personalCompletedRowsDirty = hasCompleted;
            }
        }
        else
        {
            PersonalGroupedScroll.Visibility = Visibility.Collapsed;
            ClearPersonalGroupedPanel();

            ActiveTasksView.Visibility = Visibility.Visible;
            SyncPersonalActiveTaskRows(isDark, today);

            CompletedExpander.Visibility = hasCompleted ? Visibility.Visible : Visibility.Collapsed;
            CompletedExpander.Header = completedHeader;

            if (hasCompleted && CompletedExpander.IsExpanded)
            {
                BuildPersonalCompletedTaskRows(isDark, today, CompletedTasksView);
                _personalCompletedRowsDirty = false;
            }
            else
            {
                ClearPersonalCompletedRowLists();
                _personalCompletedRowsDirty = hasCompleted;
            }
        }
    }

    private void SyncSharedTasksUi(bool isDark, DateOnly today, bool isByTag, bool viewChanged)
    {
        var modeChanged = _lastRenderedIsByTag != isByTag;
        _lastRenderedIsByTag = isByTag;

        if (viewChanged)
        {
            SharedCompletedExpander.IsExpanded = false;
            SharedGroupedCompletedExpander.IsExpanded = false;
            ClearSharedCompletedRowLists();
            _sharedCompletedRowsDirty = true;
            ResetSharedScrollPositions();
        }
        else if (modeChanged)
        {
            ClearSharedCompletedRowLists();
            _sharedCompletedRowsDirty = true;
        }

        var sharedGroups = isByTag && _activeSharedSnapshot is not null
            ? TodoTagHelper.GroupTasksByTag(
                _sharedActiveTasks,
                static t => t.Value?.Tags ?? Array.Empty<string>(),
                _activeSharedSnapshot.List.GroupTags,
                _sharedTagFilter,
                SidebarSearchBox.Text)
            : [];

        var isEmpty = isByTag
            ? (sharedGroups.Count == 0 && _sharedCompletedTasks.Count == 0)
            : (_sharedActiveTasks.Count == 0 && _sharedCompletedTasks.Count == 0);

        ActiveTasksView.Visibility = Visibility.Collapsed;
        PersonalGroupedScroll.Visibility = Visibility.Collapsed;

        if (isEmpty)
        {
            SharedActiveTasksView.Visibility = Visibility.Collapsed;
            SharedGroupedScroll.Visibility = Visibility.Collapsed;
            ClearSharedActiveRowLists();
            ClearSharedGroupedPanel();
            ShowEmptyState(isShared: true, isDark);
            return;
        }

        EmptyStatePanel.Visibility = Visibility.Collapsed;
        var hasCompleted = _sharedCompletedTasks.Count > 0;
        var completedHeader = $"已完成 ({_sharedCompletedTasks.Count})";

        if (isByTag)
        {
            SharedActiveTasksView.Visibility = Visibility.Collapsed;
            ClearSharedActiveRowLists();
            SharedGroupedScroll.Visibility = Visibility.Visible;
            RebuildSharedGroupedTasks(sharedGroups, isDark, today);

            SharedGroupedCompletedExpander.Visibility = hasCompleted ? Visibility.Visible : Visibility.Collapsed;
            SharedGroupedCompletedExpander.Header = completedHeader;

            if (hasCompleted && SharedGroupedCompletedExpander.IsExpanded)
            {
                BuildSharedCompletedTaskRows(isDark, today, SharedGroupedCompletedTasksView);
                _sharedCompletedRowsDirty = false;
            }
            else
            {
                ClearSharedCompletedRowLists();
                _sharedCompletedRowsDirty = hasCompleted;
            }
        }
        else
        {
            SharedGroupedScroll.Visibility = Visibility.Collapsed;
            ClearSharedGroupedPanel();

            SharedActiveTasksView.Visibility = Visibility.Visible;
            SyncSharedActiveTaskRows(isDark, today);

            SharedCompletedExpander.Visibility = hasCompleted ? Visibility.Visible : Visibility.Collapsed;
            SharedCompletedExpander.Header = completedHeader;

            if (hasCompleted && SharedCompletedExpander.IsExpanded)
            {
                BuildSharedCompletedTaskRows(isDark, today, SharedCompletedTasksView);
                _sharedCompletedRowsDirty = false;
            }
            else
            {
                ClearSharedCompletedRowLists();
                _sharedCompletedRowsDirty = hasCompleted;
            }
        }
    }

    private void ClearPersonalActiveRowLists()
    {
        if (_personalActiveRows.Count == 0 && ActiveTasksView.SelectedItem is null)
            return;

        _suppressTaskSelectionEvents = true;
        try
        {
            _personalActiveRows = [];
            _selectedPersonalRow = null;
            ActiveTasksView.ItemsSource = Array.Empty<TaskRowViewModel>();
            ActiveTasksView.SelectedItem = null;
        }
        finally
        {
            _suppressTaskSelectionEvents = false;
        }
    }

    private void ClearPersonalCompletedRowLists()
    {
        if (_personalCompletedRows.Count == 0
            && CompletedTasksView.SelectedItem is null
            && PersonalGroupedCompletedTasksView.SelectedItem is null)
        {
            return;
        }

        _suppressTaskSelectionEvents = true;
        try
        {
            _personalCompletedRows = [];
            CompletedTasksView.ItemsSource = Array.Empty<TaskRowViewModel>();
            CompletedTasksView.SelectedItem = null;
            PersonalGroupedCompletedTasksView.ItemsSource = Array.Empty<TaskRowViewModel>();
            PersonalGroupedCompletedTasksView.SelectedItem = null;
        }
        finally
        {
            _suppressTaskSelectionEvents = false;
        }
    }

    private void ClearSharedActiveRowLists()
    {
        if (_sharedActiveRows.Count == 0 && SharedActiveTasksView.SelectedItem is null)
            return;

        _suppressTaskSelectionEvents = true;
        try
        {
            _sharedActiveRows = [];
            _selectedSharedRow = null;
            SharedActiveTasksView.ItemsSource = Array.Empty<TaskRowViewModel>();
            SharedActiveTasksView.SelectedItem = null;
        }
        finally
        {
            _suppressTaskSelectionEvents = false;
        }
    }

    private void ClearSharedCompletedRowLists()
    {
        if (_sharedCompletedRows.Count == 0
            && SharedCompletedTasksView.SelectedItem is null
            && SharedGroupedCompletedTasksView.SelectedItem is null)
        {
            return;
        }

        _suppressTaskSelectionEvents = true;
        try
        {
            _sharedCompletedRows = [];
            SharedCompletedTasksView.ItemsSource = Array.Empty<TaskRowViewModel>();
            SharedCompletedTasksView.SelectedItem = null;
            SharedGroupedCompletedTasksView.ItemsSource = Array.Empty<TaskRowViewModel>();
            SharedGroupedCompletedTasksView.SelectedItem = null;
        }
        finally
        {
            _suppressTaskSelectionEvents = false;
        }
    }

    private void ResetPersonalScrollPositions()
    {
        _activeTasksScrollViewer ??= FindDescendantScrollViewer(ActiveTasksView);
        if (_activeTasksScrollViewer is { VerticalOffset: > 0 })
            _activeTasksScrollViewer.ChangeView(null, 0, null, disableAnimation: true);
        if (PersonalGroupedScroll.VerticalOffset > 0)
            PersonalGroupedScroll.ChangeView(null, 0, null, disableAnimation: true);
    }

    private void ResetSharedScrollPositions()
    {
        _sharedActiveTasksScrollViewer ??= FindDescendantScrollViewer(SharedActiveTasksView);
        if (_sharedActiveTasksScrollViewer is { VerticalOffset: > 0 })
            _sharedActiveTasksScrollViewer.ChangeView(null, 0, null, disableAnimation: true);
        if (SharedGroupedScroll.VerticalOffset > 0)
            SharedGroupedScroll.ChangeView(null, 0, null, disableAnimation: true);
    }

    private static ScrollViewer? FindDescendantScrollViewer(DependencyObject root)
    {
        if (root is ScrollViewer sv)
            return sv;
        var count = VisualTreeHelper.GetChildrenCount(root);
        for (var i = 0; i < count; i++)
        {
            var found = FindDescendantScrollViewer(VisualTreeHelper.GetChild(root, i));
            if (found is not null)
                return found;
        }
        return null;
    }

    private void OnCompletedExpanderExpanding(Expander sender, ExpanderExpandingEventArgs args)
    {
        if (_personalCompletedRowsDirty)
        {
            BuildPersonalCompletedTaskRows(IsDarkTheme, ViewModel.Today, CompletedTasksView);
            _personalCompletedRowsDirty = false;
        }
        if (_isMultiSelectMode)
            SyncMultiSelectBarUi();
    }

    private void OnPersonalGroupedCompletedExpanderExpanding(Expander sender, ExpanderExpandingEventArgs args)
    {
        if (_personalCompletedRowsDirty)
        {
            BuildPersonalCompletedTaskRows(IsDarkTheme, ViewModel.Today, PersonalGroupedCompletedTasksView);
            _personalCompletedRowsDirty = false;
        }
        if (_isMultiSelectMode)
            SyncMultiSelectBarUi();
    }

    private void OnPersonalCompletedExpanderCollapsed(Expander sender, ExpanderCollapsedEventArgs args)
    {
        if (_isMultiSelectMode)
        {
            SyncMultiSelectBarUi();
            RefreshMultiSelectRowsVisual();
        }
    }

    private void OnSharedCompletedExpanderExpanding(Expander sender, ExpanderExpandingEventArgs args)
    {
        if (_sharedCompletedRowsDirty)
        {
            BuildSharedCompletedTaskRows(IsDarkTheme, ViewModel.Today, SharedCompletedTasksView);
            _sharedCompletedRowsDirty = false;
        }
    }

    private void OnSharedGroupedCompletedExpanderExpanding(Expander sender, ExpanderExpandingEventArgs args)
    {
        if (_sharedCompletedRowsDirty)
        {
            BuildSharedCompletedTaskRows(IsDarkTheme, ViewModel.Today, SharedGroupedCompletedTasksView);
            _sharedCompletedRowsDirty = false;
        }
    }

    private bool UpdateSmartNavItem(
        TodoSmartFilter filter,
        Border rowBorder,
        Border indicator,
        FontIcon icon,
        TextBlock label,
        TextBlock countText,
        int count,
        bool isOverdueHighlight,
        bool isDark)
    {
        var isSelected = !_isSharedMode && ViewModel.CurrentFilter == filter;
        var accent = TodoViewTheme.GetSmartFilterColor(filter, isDark);
        var accentBrush = TodoViewTheme.Brush(accent);

        icon.Foreground = accentBrush;
        indicator.Background = accentBrush;
        indicator.Visibility = isSelected ? Visibility.Visible : Visibility.Collapsed;
        rowBorder.Background = isSelected
            ? TodoViewTheme.Brush(TodoViewTheme.WithAlpha(accent, isDark ? (byte)38 : (byte)24))
            : TodoViewTheme.TransparentBrush;
        label.FontWeight = isSelected ? FontWeights.SemiBold : FontWeights.Normal;

        if (count > 0)
        {
            countText.Text = count.ToString();
            countText.Visibility = Visibility.Visible;
            countText.Foreground = isOverdueHighlight
                ? TodoViewTheme.OverdueBrush(isDark)
                : TodoViewTheme.MutedBrush(isDark);
            countText.FontWeight = isOverdueHighlight ? FontWeights.SemiBold : FontWeights.Normal;
        }
        else
        {
            countText.Text = "";
            countText.Visibility = Visibility.Collapsed;
        }

        return isSelected;
    }

    private void UpdateTaskViewMenu(bool isByTag, string? sharedListId = null)
    {
        var sort = ViewModel.GetSortOptions(sharedListId);
        var planned = sharedListId is null && ViewModel.CurrentFilter == TodoSmartFilter.Planned;
        var groupVisibility = planned ? Visibility.Collapsed : Visibility.Visible;
        SortModeButton.Visibility = Visibility.Visible;
        var sortLabel = !planned && isByTag ? $"按标签 · {GetSortModeLabel(sort.Mode)}" : GetSortModeLabel(sort.Mode);
        SortModeButtonText.Text = sort.Mode == TodoSortMode.Default && !isByTag ? "分组与排序" : sortLabel;
        foreach (var entry in SortModeFlyout.Items)
        {
            if (entry is MenuFlyoutSeparator sep)
            {
                if (sep.Tag as string != "IgnoreOrganizingSeparator")
                    entry.Visibility = groupVisibility;
                continue;
            }
            if (entry is not ToggleMenuFlyoutItem item || item.Tag is not string tag)
                continue;
            if (tag is "Flat" or "ByTag")
            {
                item.Visibility = groupVisibility;
                item.IsChecked = (tag == "ByTag") == isByTag;
            }
            else if (tag == "IgnoreOrganizing")
            {
                var isUpdatedSort = sort.Mode == TodoSortMode.Updated;
                item.Visibility = Visibility.Visible;
                item.IsEnabled = isUpdatedSort;
                item.IsChecked = sort.IgnoreOrganizing;
                item.Text = isUpdatedSort ? "忽略整理操作" : "忽略整理操作（仅最近更新生效）";
                ToolTipService.SetToolTip(
                    item,
                    isUpdatedSort
                        ? (sharedListId is not null ? "修改标签、指派或日期不影响排序" : "修改清单、标签或日期不影响排序")
                        : "切换为「最近更新」排序后生效");
            }
            else if (Enum.TryParse<TodoSortMode>(tag, out var mode))
            {
                item.Visibility = sharedListId is not null && mode is (TodoSortMode.Default or TodoSortMode.Manual)
                    ? Visibility.Collapsed : Visibility.Visible;
                item.IsChecked = mode == sort.Mode;
            }
        }
    }

    private void RebuildSharedMembersAvatars()
    {
        if (_activeSharedSnapshot is null || _activeSharedSnapshot.Members.Count == 0)
        {
            SharedMembersAvatarPanel.Children.Clear();
            SharedMembersAvatarPanel.Visibility = Visibility.Collapsed;
            _lastSharedMembersSignature = null;
            return;
        }

        var members = _activeSharedSnapshot.Members.Take(4).ToList();
        var signature = string.Join(
            '|',
            members.Select(m => $"{m.Uid}:{m.DisplayName}:{m.AvatarUrl}:{m.RoleLabel}"));
        if (string.Equals(_lastSharedMembersSignature, signature, StringComparison.Ordinal))
        {
            SharedMembersAvatarPanel.Visibility = Visibility.Visible;
            return;
        }

        _lastSharedMembersSignature = signature;
        SharedMembersAvatarPanel.Children.Clear();
        var allowLoopbackAvatar = IsLoopbackOrigin(_app.Deployment.AuthIssuerUrl);
        foreach (var member in members)
        {
            var label = string.IsNullOrWhiteSpace(member.DisplayName) ? member.Uid : member.DisplayName;
            var safeAvatar = OAuthProtocol.SanitizeAvatarUrl(member.AvatarUrl, allowLoopbackAvatar);
            var avatar = new PersonPicture
            {
                Width = 24,
                Height = 24,
                DisplayName = label,
                ProfilePicture = safeAvatar is not null && Uri.TryCreate(safeAvatar, UriKind.Absolute, out var uri)
                    ? new BitmapImage(uri)
                    : null,
            };
            ToolTipService.SetToolTip(avatar, $"{label} ({member.RoleLabel})");
            SharedMembersAvatarPanel.Children.Add(avatar);
        }

        SharedMembersAvatarPanel.Visibility = Visibility.Visible;
    }

    private void ShowSharedPendingOrErrorState(bool isDark)
    {
        EmptyStatePanel.Visibility = Visibility.Visible;
        EmptyStateIconBadge.Background = _currentTheme.SoftTintBrush;
        EmptyStateIcon.Glyph = _isSharedListLoading ? "\uE895" : "\uE7BA";
        EmptyStateIcon.Foreground = _currentTheme.AccentBrush;

        if (_isSharedListLoading)
        {
            EmptyStateTitleText.Text = "正在加载共享清单...";
            EmptyStateDescText.Text = "正在读取本地缓存并向云端同步最新任务，请稍候";
            EmptyStateActionBtn.Visibility = Visibility.Collapsed;
            _emptyStateActionMode = EmptyStateActionMode.None;
        }
        else
        {
            EmptyStateTitleText.Text = "共享清单加载未完成";
            EmptyStateDescText.Text = "未能获取该共享清单的最新快照，可检查网络后重试";
            EmptyStateActionBtn.Content = "重新加载";
            EmptyStateActionBtn.Visibility = Visibility.Visible;
            _emptyStateActionMode = EmptyStateActionMode.RetrySharedLoad;
        }
    }

    private void ShowEmptyState(bool isShared, bool isDark)
    {
        EmptyStatePanel.Visibility = Visibility.Visible;
        EmptyStateIconBadge.Background = _currentTheme.SoftTintBrush;
        EmptyStateIcon.Glyph = _currentTheme.IconGlyph;
        EmptyStateIcon.Foreground = _currentTheme.AccentBrush;

        var hasSearch = !string.IsNullOrWhiteSpace(SidebarSearchBox.Text);
        var hasTagFilter = isShared ? !_sharedTagFilter.IsAll : !ViewModel.InViewTagFilter.IsAll;

        if (hasSearch)
        {
            EmptyStateIcon.Glyph = "\uE721";
            EmptyStateTitleText.Text = "未找到匹配的待办";
            EmptyStateDescText.Text = $"没有包含「{SidebarSearchBox.Text.Trim()}」的待办事项";
            EmptyStateActionBtn.Content = "清除搜索";
            EmptyStateActionBtn.Visibility = Visibility.Visible;
            _emptyStateActionMode = EmptyStateActionMode.ClearSearch;
        }
        else if (hasTagFilter)
        {
            EmptyStateIcon.Glyph = "\uE8EC";
            EmptyStateTitleText.Text = "当前标签筛选下暂无待办";
            EmptyStateDescText.Text = "清除标签筛选，或直接在上方创建带该标签的待办";
            EmptyStateActionBtn.Content = "清除标签筛选";
            EmptyStateActionBtn.Visibility = Visibility.Visible;
            _emptyStateActionMode = EmptyStateActionMode.ClearTagFilter;
        }
        else
        {
            EmptyStateTitleText.Text = _currentTheme.EmptyTitle;
            EmptyStateDescText.Text = _currentTheme.EmptyDescription;
            if (!isShared && ViewModel.CurrentFilter == TodoSmartFilter.MyDay)
            {
                EmptyStateActionBtn.Content = "查看「我的一天」建议";
                EmptyStateActionBtn.Visibility = Visibility.Visible;
                _emptyStateActionMode = EmptyStateActionMode.OpenMyDaySuggestions;
            }
            else
            {
                EmptyStateActionBtn.Visibility = Visibility.Collapsed;
                _emptyStateActionMode = EmptyStateActionMode.None;
            }
        }
    }

    private void OnEmptyStateActionClick(object sender, RoutedEventArgs e)
    {
        switch (_emptyStateActionMode)
        {
            case EmptyStateActionMode.ClearSearch:
                _searchDebounceTimer?.Stop();
                _pendingSearchQuery = "";
                SidebarSearchBox.Text = "";
                ViewModel.SearchQuery = "";
                if (_isSharedMode && HasMatchingSharedSnapshot())
                    PopulateSharedTasks();
                break;

            case EmptyStateActionMode.ClearTagFilter:
                if (_isSharedMode)
                {
                    _sharedTagFilter = TodoTagFilter.All;
                    PopulateSharedTasks();
                }
                else
                {
                    RunBatchedUiAction(
                        () => ViewModel.SetInViewTagFilter(TodoTagFilter.All),
                        UiRefreshScope.TagFilterStrip | UiRefreshScope.TaskList | UiRefreshScope.HeaderAndTheme | UiRefreshScope.Autocomplete);
                }
                break;

            case EmptyStateActionMode.RetrySharedLoad:
                if (_isSharedMode && !string.IsNullOrWhiteSpace(_requestedSharedListId))
                {
                    var retryListId = _requestedSharedListId;
                    _sharedNavGeneration++;
                    _isSharedListLoading = true;
                    FlushScopeImmediate(UiRefreshScope.HeaderAndTheme | UiRefreshScope.TaskList);
                    _ = LoadSharedSnapshotAsync(retryListId, forceRefresh: false);
                }
                break;

            case EmptyStateActionMode.OpenMyDaySuggestions:
                OnMyDaySuggestionsClick(sender, e);
                break;
        }
    }

    private void SyncPersonalActiveTaskRows(bool isDark, DateOnly today)
    {
        var selectedId = ViewModel.SelectedTask?.Id;
        var nextRows = new List<TaskRowViewModel>(ViewModel.ActiveTasks.Count);
        TaskRowViewModel? activeSelection = null;

        foreach (var task in ViewModel.ActiveTasks)
        {
            var isSelected = string.Equals(task.Id, selectedId, StringComparison.OrdinalIgnoreCase);
            var isMultiSelected = _isMultiSelectMode && _selectedTaskIds.Contains(task.Id);
            var row = TaskRowViewModel.FromPersonal(
                task,
                _currentTheme,
                ViewModel.CurrentFilter,
                ViewModel.ResolveListTitle,
                today,
                isSelected,
                isDark,
                _isMultiSelectMode,
                isMultiSelected);
            nextRows.Add(row);
            if (isSelected && !_isMultiSelectMode)
                activeSelection = row;
        }

        _suppressTaskSelectionEvents = true;
        try
        {
            _personalActiveRows = nextRows;
            _selectedPersonalRow = activeSelection;
            ActiveTasksView.ItemsSource = nextRows;
            ActiveTasksView.SelectedItem = activeSelection;
        }
        finally
        {
            _suppressTaskSelectionEvents = false;
        }
    }

    private void BuildPersonalCompletedTaskRows(bool isDark, DateOnly today, ListView targetListView)
    {
        var selectedId = ViewModel.SelectedTask?.Id;
        var nextRows = new List<TaskRowViewModel>(ViewModel.CompletedTasks.Count);
        TaskRowViewModel? completedSelection = null;

        foreach (var task in ViewModel.CompletedTasks)
        {
            var isSelected = string.Equals(task.Id, selectedId, StringComparison.OrdinalIgnoreCase);
            var isMultiSelected = _isMultiSelectMode && _selectedTaskIds.Contains(task.Id);
            var row = TaskRowViewModel.FromPersonal(
                task,
                _currentTheme,
                ViewModel.CurrentFilter,
                ViewModel.ResolveListTitle,
                today,
                isSelected,
                isDark,
                _isMultiSelectMode,
                isMultiSelected);
            nextRows.Add(row);
            if (isSelected && !_isMultiSelectMode)
                completedSelection = row;
        }

        _suppressTaskSelectionEvents = true;
        try
        {
            _personalCompletedRows = nextRows;
            if (completedSelection is not null)
                _selectedPersonalRow = completedSelection;
            targetListView.ItemsSource = nextRows;
            targetListView.SelectedItem = completedSelection;
        }
        finally
        {
            _suppressTaskSelectionEvents = false;
        }
    }

    private void SyncSharedActiveTaskRows(bool isDark, DateOnly today)
    {
        var selectedId = _selectedSharedTask?.Id;
        var memberNames = BuildSharedMemberNameLookup();
        var nextRows = new List<TaskRowViewModel>(_sharedActiveTasks.Count);
        TaskRowViewModel? activeSelection = null;

        foreach (var task in _sharedActiveTasks)
        {
            var isSelected = string.Equals(task.Id, selectedId, StringComparison.Ordinal);
            var row = TaskRowViewModel.FromShared(task, _currentTheme, memberNames, today, isSelected, isDark);
            nextRows.Add(row);
            if (isSelected)
                activeSelection = row;
        }

        _suppressTaskSelectionEvents = true;
        try
        {
            _sharedActiveRows = nextRows;
            _selectedSharedRow = activeSelection;
            SharedActiveTasksView.ItemsSource = nextRows;
            SharedActiveTasksView.SelectedItem = activeSelection;
        }
        finally
        {
            _suppressTaskSelectionEvents = false;
        }
    }

    private void BuildSharedCompletedTaskRows(bool isDark, DateOnly today, ListView targetListView)
    {
        var selectedId = _selectedSharedTask?.Id;
        var memberNames = BuildSharedMemberNameLookup();
        var nextRows = new List<TaskRowViewModel>(_sharedCompletedTasks.Count);
        TaskRowViewModel? completedSelection = null;

        foreach (var task in _sharedCompletedTasks)
        {
            var isSelected = string.Equals(task.Id, selectedId, StringComparison.Ordinal);
            var row = TaskRowViewModel.FromShared(task, _currentTheme, memberNames, today, isSelected, isDark);
            nextRows.Add(row);
            if (isSelected)
                completedSelection = row;
        }

        _suppressTaskSelectionEvents = true;
        try
        {
            _sharedCompletedRows = nextRows;
            if (completedSelection is not null)
                _selectedSharedRow = completedSelection;
            targetListView.ItemsSource = nextRows;
            targetListView.SelectedItem = completedSelection;
        }
        finally
        {
            _suppressTaskSelectionEvents = false;
        }
    }

    private Dictionary<string, string> BuildSharedMemberNameLookup() =>
        _activeSharedSnapshot is null
            ? new Dictionary<string, string>(StringComparer.Ordinal)
            : _activeSharedSnapshot.Members.ToDictionary(
                m => m.Uid,
                m => string.IsNullOrWhiteSpace(m.DisplayName) ? m.Uid : m.DisplayName,
                StringComparer.Ordinal);

    private bool ExitSharedMode()
    {
        var wasShared = _isSharedMode;
        if (wasShared)
            PreserveConflictedSharedDraftIfVisible();
        if (wasShared && _sharedInspectorHasUnsavedEdits)
            _ = FlushSharedAutoSaveAsync();
        _sharedDraftAutoSaveTimer?.Stop();
        SharedInspectorRetryBtn.Visibility = Visibility.Collapsed;
        _sharedNavGeneration++;
        _isSharedMode = false;
        _isSharedListLoading = false;
        _requestedSharedListId = null;
        _activeSharedSnapshot = null;
        _activeSharedEtag = null;
        _selectedSharedTask = null;
        _sharedActiveTasks.Clear();
        _sharedCompletedTasks.Clear();
        _activeSharedListIdForFilter = null;
        _sharedTagFilter = TodoTagFilter.All;
        _sharedInspectorLoadedTaskId = null;
        _sharedInspectorHasUnsavedEdits = false;
        _sharedDraftStatusDirty = false;
        _sharedDraftImportanceDirty = false;
        _sharedHasSavedOnce = false;
        if (wasShared)
        {
            var currentQuery = SidebarSearchBox.Text ?? "";
            if (!string.Equals(ViewModel.SearchQuery, currentQuery, StringComparison.Ordinal))
                ViewModel.SearchQuery = currentQuery;
        }
        return wasShared;
    }

    private void ResetWorkspaceUiCachesForAccountSwitch()
    {
        CollapseInspector();
        _searchDebounceTimer?.Stop();
        ExitMultiSelectState();
        ExitSharedMode();
        _sharedLists.Clear();
        _sharedActiveTasks.Clear();
        _sharedCompletedTasks.Clear();
        _lastSyncedSharedProfileKey = null;
        _lastAccountAvatarUrl = null;
        _hasLastAccountAvatarUrl = false;
        _lastRenderedViewKey = null;
        _lastRenderedIsByTag = null;
        _lastSelectedNavKey = null;
        _lastTagFilterStripSignature = null;
        _lastSharedMembersSignature = null;
        _personalListsStructureSignature = null;
        _tagsStructureSignature = null;
        _sharedListsStructureSignature = null;
        CloseAnyActiveSharedListDialog();
        _appliedSharedListsIndexSequence = 0;
        _sharedCacheOrder.ResetNonRevokedEntries();
        _groupedQuickAddDrafts.Clear();
        _pendingStartupSharedListId = null;
        _inspectorLoadedTaskId = null;
        _inspectorHasUnsavedEdits = false;
        _sharedInspectorLoadedTaskId = null;
        _sharedInspectorHasUnsavedEdits = false;
        _sharedDraftStatusDirty = false;
        _sharedDraftImportanceDirty = false;
        CancelAllPendingSharedSaves();
        _lastSavedSharedVersionByTaskKey.Clear();
        _failedPersonalDraftsByKey.Clear();
        _failedSharedDraftsByKey.Clear();
        InspectorRetryBtn.Visibility = Visibility.Collapsed;
        SharedInspectorRetryBtn.Visibility = Visibility.Collapsed;
        _draggingTaskId = null;
        ClearTaskReorder();
        EndSidebarDrag();
        ClearStatusBannerUndo();
    }

    private void ClearStatusBannerUndo()
    {
        _bannerUndoAction = null;
        _bannerUndoOriginatingSubject = null;
    }

    private void ShowStatusBannerWithUndo(string message, Func<Task> undoAction)
    {
        _bannerUndoOriginatingSubject = _app.Coordinator.AuthClient.CurrentSnapshot.Subject;
        _bannerUndoAction = undoAction;
        ViewModel.StatusBannerMessage = message;
        SyncBanners();
    }

    private void ApplyMyDayDisplayMode(MyDayDisplayMode mode)
    {
        _startupViewPrefs.MyDayDisplayMode = MyDayDisplayModeResolver.ToWireKey(mode);
        var snapshot = _startupViewPrefs.Clone();
        _ = Task.Run(() => _startupViewPrefsStore.Save(snapshot));
        ViewModel.MyDayDisplayMode = mode;
        TodoWidgetProvider.TryPushRefreshAllWidgets();
        FlushPendingUiSync();
    }

    private void OnMyDayStrategyClick(object sender, RoutedEventArgs e)
    {
        var flyout = new MenuFlyout();
        var current = ViewModel.MyDayDisplayMode;
        foreach (var mode in MyDayDisplayModeResolver.OrderedOptions)
        {
            var item = new ToggleMenuFlyoutItem
            {
                Text = MyDayDisplayModeResolver.GetDisplayLabel(mode),
                IsChecked = mode == current,
            };
            var captured = mode;
            item.Click += (_, _) => ApplyMyDayDisplayMode(captured);
            flyout.Items.Add(item);
        }
        flyout.ShowAt(MyDayStrategyButton);
    }

    private void OnPersonalTaskDragItemsStarting(object sender, DragItemsStartingEventArgs e)
    {
        if (e.Items.FirstOrDefault() is TaskRowViewModel { PersonalTask: { } personalTask })
        {
            EndSidebarDrag();
            _draggingTaskId = personalTask.Id;
            ClearTaskReorder();
            if (ReferenceEquals(sender, ActiveTasksView) && e.Items.Count == 1 && CanDropActiveTask())
            {
                var ids = _personalActiveRows.Select(row => row.TaskId).ToArray();
                var source = Array.IndexOf(ids, personalTask.Id);
                if (source >= 0)
                    _taskReorder = (ViewModel.SidebarGeneration, ViewModel.CurrentViewModeStorageKey, ids, source);
            }
            e.Data.RequestedOperation = DataPackageOperation.Move;
            e.Data.SetText($"task:{personalTask.Id}");
        }
    }

    private void OnPersonalTaskDragItemsCompleted(ListViewBase sender, DragItemsCompletedEventArgs args)
    {
        _draggingTaskId = null;
        ClearTaskReorder();
        ClearSidebarMarker();
    }

    private void ClearTaskReorder()
    {
        _taskReorder = null;
        TaskInsertionMarker.Visibility = Visibility.Collapsed;
    }

    private bool CanDropActiveTask() =>
        !_savingTaskOrder && !_isSharedMode && !_isMultiSelectMode
        && string.IsNullOrWhiteSpace(_pendingSearchQuery) && ViewModel.CanReorderTasks();

    private (int Index, double Y)? TaskInsertionAt(DragEventArgs e)
    {
        if (_taskReorder is not { } drag || _draggingTaskId != drag.Ids[drag.Source]
            || drag.Generation != ViewModel.SidebarGeneration || drag.Route != ViewModel.CurrentViewModeStorageKey
            || !CanDropActiveTask() || ActiveTasksView.ItemsPanelRoot is not { } panel)
            return null;

        // Only hit-test realized rows, never the completed section in the footer.
        foreach (var child in panel.Children)
        {
            if (child is not ListViewItem row || row.ActualHeight <= 0)
                continue;
            var y = e.GetPosition(row).Y;
            if (y < 0 || y > row.ActualHeight)
                continue;
            var index = ActiveTasksView.IndexFromContainer(row);
            if (index < 0 || index >= drag.Ids.Length)
                return null;
            var below = y >= row.ActualHeight / 2;
            var offset = index + (below ? 1 : 0);
            if (offset == drag.Source || offset == drag.Source + 1)
                return null;
            return (offset, e.GetPosition(TasksContentHost).Y - y + (below ? row.ActualHeight : 0));
        }
        return null;
    }

    private void OnActiveTaskDragOver(object sender, DragEventArgs e)
    {
        e.Handled = true;
        if (TaskInsertionAt(e) is not { } insertion)
        {
            e.AcceptedOperation = DataPackageOperation.None;
            TaskInsertionMarker.Visibility = Visibility.Collapsed;
            return;
        }
        e.AcceptedOperation = DataPackageOperation.Move;
        e.DragUIOverride.Caption = "调整待办顺序";
        TaskInsertionMarker.Margin = new Thickness(0, Math.Max(0, insertion.Y - 1), 8, 0);
        TaskInsertionMarker.Visibility = Visibility.Visible;
    }

    private void OnActiveTaskDragLeave(object sender, DragEventArgs e) =>
        TaskInsertionMarker.Visibility = Visibility.Collapsed;

    private async void OnActiveTaskDrop(object sender, DragEventArgs e)
    {
        e.Handled = true;
        TaskInsertionMarker.Visibility = Visibility.Collapsed;
        if (_taskReorder is not { } drag || TaskInsertionAt(e) is not { } insertion
            || !drag.Ids.SequenceEqual(ViewModel.ActiveTasks.Select(t => t.Id)))
            return;
        e.AcceptedOperation = DataPackageOperation.Move;
        _savingTaskOrder = true;
        try
        {
            if (await ViewModel.ReorderTaskAsync(drag.Ids[drag.Source], insertion.Index))
            {
                SavePersistedViewModes();
                FlushPendingUiSync();
            }
        }
        catch (Exception)
        {
            if (drag.Generation == ViewModel.SidebarGeneration)
                ViewModel.StatusBannerMessage = "未能保存待办顺序，请重试。";
        }
        finally
        {
            _savingTaskOrder = false;
        }
    }

    private void OnInboxNavDragOver(object sender, DragEventArgs e)
    {
        if (_draggingTaskId is not string draggedTid)
            return;
        var task = ViewModel.GetAllTasksSnapshot().FirstOrDefault(t => string.Equals(t.Id, draggedTid, StringComparison.OrdinalIgnoreCase));
        if (task is null || string.IsNullOrWhiteSpace(task.ListId))
            return;
        e.AcceptedOperation = DataPackageOperation.Move;
        e.DragUIOverride.Caption = "移动到「任务 (收件箱)」";
        NavInboxBorder.BorderBrush = _currentTheme.AccentBrush;
        NavInboxBorder.BorderThickness = new Thickness(1);
    }

    private void OnInboxNavDragLeave(object sender, DragEventArgs e)
    {
        NavInboxBorder.BorderThickness = new Thickness(0);
    }

    private async void OnInboxNavDrop(object sender, DragEventArgs e)
    {
        NavInboxBorder.BorderThickness = new Thickness(0);
        if (_draggingTaskId is not string draggedTid)
            return;
        _draggingTaskId = null;
        await MovePersonalTaskToListWithUndoAsync(draggedTid, null);
    }

    private async Task MovePersonalTaskToListWithUndoAsync(string taskId, string? targetListId)
    {
        var existing = ViewModel.GetAllTasksSnapshot().FirstOrDefault(t => string.Equals(t.Id, taskId, StringComparison.OrdinalIgnoreCase));
        var (changed, previousListId) = await ViewModel.MoveTaskToListAsync(taskId, targetListId);
        if (!changed)
            return;
        var targetName = string.IsNullOrWhiteSpace(targetListId)
            ? "任务 (收件箱)"
            : ViewModel.ResolveListTitle(targetListId);
        var title = existing?.Title ?? "待办";
        ShowStatusBannerWithUndo(
            $"已将「{title}」移至「{targetName}」",
            () => ViewModel.MoveTaskToListAsync(taskId, previousListId));
        FlushPendingUiSync();
    }

    private async Task ClearPersonalTaskDueDateWithUndoAsync(TodoTaskItem task)
    {
        var (changed, previousDueDate) = await ViewModel.ClearTaskDueDateAsync(task.Id);
        if (!changed)
            return;
        ShowStatusBannerWithUndo(
            $"已清除「{task.Title}」的截止日期",
            () => ViewModel.SetTaskDueDateAsync(task.Id, previousDueDate));
        FlushPendingUiSync();
    }

    private async void OnOverdueRescheduleTodayClick(object sender, RoutedEventArgs e)
    {
        var today = ViewModel.Today;
        var targets = ViewModel.ActiveTasks.Where(t => t.IsOverdue(today)).ToList();
        await RescheduleOverdueTasksToTodayAsync(targets);
    }

    private async void OnOverdueClearDueDateClick(object sender, RoutedEventArgs e)
    {
        var today = ViewModel.Today;
        var targets = ViewModel.ActiveTasks.Where(t => t.IsOverdue(today)).ToList();
        await RequestClearOverdueTasksDueDateAsync(targets);
    }

    private async Task RescheduleOverdueTasksToTodayAsync(IReadOnlyList<TodoTaskItem> targets)
    {
        if (targets.Count == 0)
            return;
        var changed = await ViewModel.BatchUpdateOverdueDueDateAsync(
            targets.Select(t => t.Id).ToList(),
            ViewModel.Today);
        if (changed.Count == 0)
            return;
        ShowStatusBannerWithUndo(
            $"已将 {changed.Count} 项已逾期任务顺延到今天",
            () => ViewModel.RestoreTaskDueDatesAsync(changed));
        FlushPendingUiSync();
    }

    private async Task RequestClearOverdueTasksDueDateAsync(IReadOnlyList<TodoTaskItem> targets)
    {
        if (targets.Count == 0)
            return;
        if (targets.Count > 1)
        {
            var confirm = new ContentDialog
            {
                Title = $"清除这 {targets.Count} 项已逾期任务的截止日期？",
                Content = "清除后待办仍保留在原清单中，不会删除，也可撤销。",
                PrimaryButtonText = "确认清除",
                CloseButtonText = "取消",
                DefaultButton = ContentDialogButton.Close,
                XamlRoot = RootGrid.XamlRoot,
            };
            if (await confirm.ShowAsync() != ContentDialogResult.Primary)
                return;
        }
        var changed = await ViewModel.BatchUpdateOverdueDueDateAsync(
            targets.Select(t => t.Id).ToList(),
            nextDueDate: null);
        if (changed.Count == 0)
            return;
        ShowStatusBannerWithUndo(
            $"已清除 {changed.Count} 项已逾期任务的截止日期",
            () => ViewModel.RestoreTaskDueDatesAsync(changed));
        FlushPendingUiSync();
    }

    private void MarkPersonalInspectorDraftDirty()
    {
        if (_isFinalExitFlushInProgress)
            return;
        if (!_suppressInspectorEvents && ViewModel.SelectedTask is not null)
        {
            _personalDraftRevision++;
            _inspectorHasUnsavedEdits = true;
            InspectorRetryBtn.Visibility = Visibility.Collapsed;
            InspectorAutoSaveStatusText.Text = "等待自动保存…";
            _personalDraftAutoSaveTimer?.Stop();
            _personalDraftAutoSaveTimer?.Start();
        }
    }

    private void MarkSharedInspectorDraftDirty(bool bypassSuppression = false)
    {
        if ((bypassSuppression || !_suppressInspectorEvents) && _selectedSharedTask is not null)
        {
            _sharedDraftRevision++;
            _sharedActiveDraftRevision = _sharedDraftRevision;
            _sharedInspectorHasUnsavedEdits = true;
            SharedInspectorRetryBtn.Visibility = Visibility.Collapsed;
            if (SharedInspectorConflictBanner.Visibility != Visibility.Visible)
                SharedInspectorAutoSaveStatusText.Text = "等待自动保存…";
        }
    }

    private void RequestSharedAutoSave(bool immediate)
    {
        if (_isFinalExitFlushInProgress)
            return;
        if (_selectedSharedTask is null || SharedInspectorConflictBanner.Visibility == Visibility.Visible)
            return;
        _sharedDraftAutoSaveTimer?.Stop();
        if (immediate)
            _ = FlushSharedAutoSaveAsync();
        else
            _sharedDraftAutoSaveTimer?.Start();
    }

    private void CollapseInspector()
    {
        ++_inspectorTransition;
        _inspectorWasOpen = false;
        InspectorPaneBorder.Visibility = Visibility.Collapsed;
        InspectorColumn.Width = new GridLength(0);
    }

    private void SetInspectorOpen(bool isOpen)
    {
        if (isOpen == _inspectorWasOpen)
            return;

        _inspectorWasOpen = isOpen;
        var transition = ++_inspectorTransition;
        InspectorPaneBorder.IsHitTestVisible = isOpen;
        if (isOpen)
        {
            var reversing = InspectorPaneBorder.Visibility == Visibility.Visible;
            if (!reversing)
            {
                InspectorColumn.Width = new GridLength(356);
                InspectorPaneBorder.Visibility = Visibility.Visible;
            }
            FluentMotionHelper.AnimateInspector(InspectorPaneBorder, opening: true, reversing: reversing);
            return;
        }

        // Keep the content and column intact until the compositor finishes the exit.
        FluentMotionHelper.AnimateInspector(InspectorPaneBorder, opening: false, completed: () =>
        {
            if (!_isDetached && transition == _inspectorTransition)
                CollapseInspector();
        });
    }

    private void SyncInspectorFromViewModel()
    {
        var task = ViewModel.SelectedTask;
        if (task is null)
        {
            _inspectorLoadedTaskId = null;
            _inspectorHasUnsavedEdits = false;
            SetInspectorOpen(false);
            return;
        }

        var isSameTask = string.Equals(_inspectorLoadedTaskId, task.Id, StringComparison.OrdinalIgnoreCase);
        RecoverablePersonalDraft? recoveredPersonal = null;
        if (!isSameTask)
        {
            if (_activeChecklistStepDraft is { IsShared: false, IsDirty: true })
                _ = CommitActiveChecklistStepDraftAsync();
            _personalDraftAutoSaveTimer?.Stop();
            _inspectorLoadedTaskId = task.Id;
            _personalHasSavedOnce = false;
            if (_failedPersonalDraftsByKey.TryGetValue(RecoverablePersonalDraftKey(TagColorScope, task.Id), out var failed))
            {
                recoveredPersonal = failed;
                _personalDraftRevision++;
                _inspectorHasUnsavedEdits = true;
            }
            else
            {
                _inspectorHasUnsavedEdits = false;
            }
        }
        var hasPersonalRetryError = isSameTask && InspectorRetryBtn.Visibility == Visibility.Visible;
        var shouldResetDraftFields = !isSameTask || (!_inspectorHasUnsavedEdits && !hasPersonalRetryError);

        SharedInspectorScroll.Visibility = Visibility.Collapsed;
        SharedInspectorFooterPanel.Visibility = Visibility.Collapsed;
        SetInspectorOpen(true);
        InspectorHeaderIcon.Glyph = "\uE762";
        InspectorHeaderIcon.Foreground = _currentTheme.AccentBrush;
        InspectorHeaderTitle.Text = "待办详情";
        InspectorContentScroll.Visibility = Visibility.Visible;
        InspectorFooterPanel.Visibility = Visibility.Visible;
        if (recoveredPersonal is not null)
        {
            InspectorRetryBtn.Visibility = Visibility.Visible;
            InspectorAutoSaveStatusText.Text = "上次保存失败，已恢复草稿";
        }
        else if (!hasPersonalRetryError)
        {
            InspectorRetryBtn.Visibility = Visibility.Collapsed;
            InspectorAutoSaveStatusText.Text = _inspectorHasUnsavedEdits
                ? "等待自动保存…"
                : (_personalHasSavedOnce ? "已自动保存" : "修改自动保存");
        }

        var isDark = IsDarkTheme;
        _suppressInspectorEvents = true;
        try
        {
            if (shouldResetDraftFields)
            {
                var nextTitle = recoveredPersonal?.Title ?? ViewModel.DraftTitle;
                var nextNote = recoveredPersonal?.Note ?? ViewModel.DraftNote;
                var nextTags = recoveredPersonal?.TagsText ?? ViewModel.DraftTagsText;
                if (!string.Equals(InspectorTitleBox.Text, nextTitle, StringComparison.Ordinal))
                    InspectorTitleBox.Text = nextTitle;
                if (!string.Equals(InspectorNoteBox.Text, nextNote, StringComparison.Ordinal))
                    InspectorNoteBox.Text = nextNote;
                if (!string.Equals(InspectorTagsBox.Text, nextTags, StringComparison.Ordinal))
                    InspectorTagsBox.Text = nextTags;
            }
            InspectorDuePicker.Date = ViewModel.DraftDueDate;

            InspectorReminderToggle.IsOn = ViewModel.DraftReminderEnabled;
            InspectorReminderPickers.Visibility = ViewModel.DraftReminderEnabled ? Visibility.Visible : Visibility.Collapsed;
            InspectorReminderDatePicker.Date = ViewModel.DraftReminderDate;
            InspectorReminderTimePicker.Time = ViewModel.DraftReminderTime;
            RebuildInspectorAdditionalRemindersUi();

            // Complete circle visual
            var completed = ViewModel.IsSelectedTaskCompleted;
            InspectorCompleteCircle.Background = completed ? _currentTheme.AccentBrush : TodoViewTheme.TransparentBrush;
            InspectorCompleteCircle.BorderBrush = completed
                ? _currentTheme.AccentBrush
                : (ViewModel.IsSelectedTaskImportant ? TodoViewTheme.ImportantStarBrush(isDark) : TodoViewTheme.CheckCircleBorderIdleBrush(isDark));
            InspectorCompleteGlyph.Visibility = completed ? Visibility.Visible : Visibility.Collapsed;
            ApplyInspectorStatusBadge(
                InspectorStatusRow,
                InspectorStatusBadge,
                InspectorStatusGlyph,
                InspectorStatusText,
                TodoStatusPresentation.ResolveDisplayedStatus(task.Status, completed),
                isDark);

            // Important star visual
            var important = ViewModel.IsSelectedTaskImportant;
            InspectorImportantIcon.Glyph = important ? "\uE735" : "\uE734";
            InspectorImportantIcon.Foreground = important ? TodoViewTheme.ImportantStarBrush(isDark) : TodoViewTheme.MutedBrush(isDark);

            // My Day toggle visual
            var inMyDay = ViewModel.IsSelectedTaskInMyDay;
            InspectorMyDayIcon.Foreground = inMyDay ? TodoViewTheme.MyDayBadgeBrush(isDark) : TodoViewTheme.MutedBrush(isDark);
            InspectorMyDayText.Text = inMyDay ? "已添加到「我的一天」" : "添加到「我的一天」";
            InspectorMyDayText.Foreground = inMyDay
                ? TodoViewTheme.MyDayBadgeBrush(isDark)
                : (Application.Current.Resources["TextFillColorPrimaryBrush"] as Brush ?? TodoViewTheme.MutedBrush(isDark));

            RebuildInspectorTagsPreview(InspectorTagsPreview, InspectorTagsBox, isDark);

            var presetTag = ViewModel.DraftRecurrencePreset.ToString();
            foreach (var obj in InspectorRecurrenceCombo.Items)
            {
                if (obj is ComboBoxItem item && string.Equals(item.Tag as string, presetTag, StringComparison.Ordinal))
                {
                    InspectorRecurrenceCombo.SelectedItem = item;
                    break;
                }
            }

            SyncInspectorOptions(InspectorMoveListCombo, _inspectorLists, "任务 (收件箱)", ViewModel.DraftListId,
                ViewModel.CustomLists.Select(list => (list.Id, list.Title)), StringComparison.OrdinalIgnoreCase);

            var createdLabel = FormatDetailTimestamp(task.CreatedAt);
            var updatedLabel = FormatDetailTimestamp(task.UpdatedAt);
            InspectorCreatedAtText.Text = createdLabel is not null ? $"创建于 {createdLabel}" : "";
            InspectorCreatedAtText.Visibility = createdLabel is not null ? Visibility.Visible : Visibility.Collapsed;
            InspectorUpdatedAtText.Text = updatedLabel is not null ? $"更新于 {updatedLabel}" : "";
            InspectorUpdatedAtText.Visibility = updatedLabel is not null ? Visibility.Visible : Visibility.Collapsed;
            InspectorTimestampsPanel.Visibility = createdLabel is not null || updatedLabel is not null
                ? Visibility.Visible
                : Visibility.Collapsed;
        }
        finally
        {
            _suppressInspectorEvents = false;
        }
    }

    private void SyncSharedInspectorFromSelection()
    {
        var task = _selectedSharedTask;
        if (task is null || !HasMatchingSharedSnapshot())
        {
            _sharedInspectorLoadedTaskId = null;
            _sharedInspectorHasUnsavedEdits = false;
            _sharedDraftBaseVersion = null;
            _sharedChecklistItems.Clear();
            SharedInspectorConflictBanner.Visibility = Visibility.Collapsed;
            SharedInspectorRetryBtn.Visibility = Visibility.Collapsed;
            SetInspectorOpen(false);
            return;
        }

        var snapshot = _activeSharedSnapshot!;
        var deploymentKey = _app.Deployment.DeploymentKey;
        var subject = _app.Coordinator.AuthClient.CurrentSnapshot.Subject ?? "";
        var listId = snapshot.List.Id;
        var membershipInstanceId = snapshot.List.MembershipInstanceId;
        var isSameSharedTask = string.Equals(_sharedInspectorLoadedTaskId, task.Id, StringComparison.Ordinal);
        QueuedSharedDraftSave? inFlightDraft = null;
        RecoverableSharedDraft? recoveredDraft = null;
        if (!isSameSharedTask)
        {
            _sharedDraftAutoSaveTimer?.Stop();
            _sharedInspectorLoadedTaskId = task.Id;
            _sharedHasSavedOnce = false;
            SharedNewStepBox.Text = "";
            SharedInspectorConflictBanner.Visibility = Visibility.Collapsed;
            SharedInspectorRetryBtn.Visibility = Visibility.Collapsed;

            inFlightDraft = FindLatestInFlightOrQueuedSharedSave(deploymentKey, subject, listId, membershipInstanceId, task.Id);
            if (inFlightDraft is not null)
            {
                _sharedDraftBaseVersion = inFlightDraft.ExpectedVersion;
                _sharedActiveDraftRevision = inFlightDraft.Revision;
                _sharedInspectorHasUnsavedEdits = true;
                _sharedDraftCompleted = inFlightDraft.Payload.IsCompleted;
                _sharedDraftStatusDirty = inFlightDraft.StatusDirty;
                _sharedDraftImportant = inFlightDraft.Payload.IsImportant;
                _sharedDraftImportanceDirty = inFlightDraft.ImportanceDirty;
            }
            else if (TryGetRecoverableSharedDraft(deploymentKey, subject, listId, membershipInstanceId, task.Id) is { } recovered)
            {
                recoveredDraft = recovered;
                _sharedDraftBaseVersion = recovered.ExpectedVersion;
                _sharedDraftRevision++;
                _sharedActiveDraftRevision = _sharedDraftRevision;
                _sharedInspectorHasUnsavedEdits = true;
                _sharedDraftCompleted = recovered.Payload.IsCompleted;
                _sharedDraftStatusDirty = recovered.StatusDirty;
                _sharedDraftImportant = recovered.Payload.IsImportant;
                _sharedDraftImportanceDirty = recovered.ImportanceDirty;
                if (recovered.IsConflict)
                {
                    SharedInspectorConflictText.Text = string.IsNullOrWhiteSpace(recovered.ConflictMessage)
                        ? "协作者刚刚修改了这条待办，可采用最新版本或覆盖保存当前修改："
                        : recovered.ConflictMessage;
                    SharedInspectorConflictBanner.Visibility = Visibility.Visible;
                }
                else
                {
                    SharedInspectorRetryBtn.Visibility = Visibility.Visible;
                }
            }
            else
            {
                _sharedInspectorHasUnsavedEdits = false;
                _sharedDraftBaseVersion = task.Version;
                _sharedDraftCompleted = task.IsCompleted;
                _sharedDraftStatusDirty = false;
                _sharedDraftImportant = task.IsImportant;
                _sharedDraftImportanceDirty = false;
                _sharedDraftRevision++;
                _sharedActiveDraftRevision = _sharedDraftRevision;
            }
        }
        var isTaskSaveActive = IsSharedTaskSaveActive(listId, task.Id);
        var hasRetryBanner = SharedInspectorRetryBtn.Visibility == Visibility.Visible;
        var hasConflictBanner = SharedInspectorConflictBanner.Visibility == Visibility.Visible;
        var shouldResetSharedDrafts = !isSameSharedTask
            || (!_sharedInspectorHasUnsavedEdits && !HasActiveSharedStepDraft && !isTaskSaveActive && !hasConflictBanner && !hasRetryBanner);

        InspectorContentScroll.Visibility = Visibility.Collapsed;
        InspectorFooterPanel.Visibility = Visibility.Collapsed;
        SetInspectorOpen(true);
        InspectorHeaderIcon.Glyph = "\uE716";
        InspectorHeaderIcon.Foreground = _currentTheme.AccentBrush;
        InspectorHeaderTitle.Text = "共享待办详情";
        SharedInspectorScroll.Visibility = Visibility.Visible;
        SharedInspectorFooterPanel.Visibility = Visibility.Visible;
        if (hasConflictBanner)
            SharedInspectorAutoSaveStatusText.Text = "存在协作冲突";
        else if (isTaskSaveActive)
            SharedInspectorAutoSaveStatusText.Text = "正在保存…";
        else if (recoveredDraft is not null)
            SharedInspectorAutoSaveStatusText.Text = "保存失败，已恢复草稿";
        else if (hasRetryBanner)
            SharedInspectorAutoSaveStatusText.Text = "保存失败，请重试";
        else if (_sharedInspectorHasUnsavedEdits)
            SharedInspectorAutoSaveStatusText.Text = "等待自动保存…";
        else
            SharedInspectorAutoSaveStatusText.Text = _sharedHasSavedOnce ? "已自动保存" : "修改自动保存";

        var isDark = IsDarkTheme;
        var restorePayload = inFlightDraft?.Payload ?? recoveredDraft?.Payload;
        _suppressInspectorEvents = true;
        try
        {
            if (shouldResetSharedDrafts)
            {
                if (restorePayload is null)
                {
                    _sharedDraftBaseVersion = task.Version;
                    _sharedDraftCompleted = task.IsCompleted;
                    _sharedDraftStatusDirty = false;
                    _sharedDraftImportant = task.IsImportant;
                    _sharedDraftImportanceDirty = false;
                }
                PopulateSharedInspectorFields(restorePayload ?? task.Value, snapshot);
            }
            RebuildInspectorTagsPreview(SharedTagsPreview, SharedTagsBox, isDark);

            var displayCompleted = restorePayload is not null
                ? restorePayload.IsCompleted
                : (shouldResetSharedDrafts ? task.IsCompleted : _sharedDraftCompleted);
            var displayImportant = restorePayload is not null
                ? restorePayload.IsImportant
                : (shouldResetSharedDrafts ? task.IsImportant : _sharedDraftImportant);
            SharedCompleteCircle.Background = displayCompleted ? _currentTheme.AccentBrush : TodoViewTheme.TransparentBrush;
            SharedCompleteCircle.BorderBrush = displayCompleted
                ? _currentTheme.AccentBrush
                : (displayImportant ? TodoViewTheme.ImportantStarBrush(isDark) : TodoViewTheme.CheckCircleBorderIdleBrush(isDark));
            SharedCompleteGlyph.Visibility = displayCompleted ? Visibility.Visible : Visibility.Collapsed;

            var rawSharedStatus = _sharedDraftStatusDirty
                ? (displayCompleted ? TodoStatus.Completed : TodoStatus.NotStarted)
                : (restorePayload?.Status ?? task.Value?.Status ?? TodoStatus.NotStarted);
            var effectiveSharedStatus = TodoStatusPresentation.ResolveDisplayedStatus(rawSharedStatus, displayCompleted);
            ApplyInspectorStatusBadge(
                SharedInspectorStatusRow,
                SharedInspectorStatusBadge,
                SharedInspectorStatusGlyph,
                SharedInspectorStatusText,
                effectiveSharedStatus,
                isDark);

            SharedImportantIcon.Glyph = displayImportant ? "\uE735" : "\uE734";
            SharedImportantIcon.Foreground = displayImportant ? TodoViewTheme.ImportantStarBrush(isDark) : TodoViewTheme.MutedBrush(isDark);
        }
        finally
        {
            _suppressInspectorEvents = false;
        }

        var canDelete = snapshot.List.CanDeleteTask(task, subject);
        SharedInspectorDeleteBtn.IsEnabled = canDelete;
        ToolTipService.SetToolTip(
            SharedInspectorDeleteBtn,
            canDelete ? "删除此共享待办" : "仅清单拥有者、管理员或该待办创建者可删（拥有者可在管理设置中开启协作者删除权限）");
    }

    private static void SyncInspectorOptions(ComboBox combo, List<(string Id, string Label)> cached,
        string defaultLabel, string? selectedId,
        IEnumerable<(string Id, string Label)> options, StringComparison comparison)
    {
        // Compare managed values first so switching tasks doesn't read every WinUI container.
        if (combo.Items.Count == 0)
        {
            combo.Items.Add(new ComboBoxItem { Content = defaultLabel, Tag = "" });
        }

        var selectedIndex = 0;
        var index = 0;
        foreach (var option in options)
        {
            if (index == cached.Count)
            {
                cached.Add(option);
                combo.Items.Add(new ComboBoxItem { Tag = option.Id, Content = option.Label });
            }
            else if (cached[index] != option)
            {
                cached[index] = option;
                var item = (ComboBoxItem)combo.Items[index + 1];
                item.Tag = option.Id;
                item.Content = option.Label;
            }
            if (string.Equals(option.Id, selectedId, comparison))
                selectedIndex = index + 1;
            index++;
        }
        while (cached.Count > index)
        {
            combo.Items.RemoveAt(cached.Count);
            cached.RemoveAt(cached.Count - 1);
        }
        if (combo.SelectedIndex != selectedIndex)
            combo.SelectedIndex = selectedIndex;
    }

    private string TagColorScope =>
        $"{_app.Deployment.DeploymentKey}\0{_app.Coordinator.AuthClient.CurrentSnapshot.Subject}";

    private sealed record TagPreviewState(string Owner, string Text, bool IsDark);

    private void RebuildInspectorTagsPreview(ScrollViewer preview, TextBox input, bool isDark)
    {
        var owner = TagColorScope;
        var state = new TagPreviewState(owner, input.Text ?? "", isDark);
        if (state.Equals(preview.Tag)) return;
        preview.Tag = state;
        var panel = (StackPanel)preview.Content;
        panel.Children.Clear();
        var parsed = TodoRepository.NormalizeTags(
            state.Text.Split([',', '，', ';', '；'], StringSplitOptions.RemoveEmptyEntries));
        var badges = TodoViewTheme.BuildTagBadges(parsed, isDark, maxCount: TodoTagHelper.MaxCount);
        if (badges.Count == 0)
        {
            preview.Visibility = Visibility.Collapsed;
            return;
        }

        foreach (var badge in badges)
        {
            var inner = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 4 };
            inner.Children.Add(new Ellipse { Width = 6, Height = 6, Fill = badge.DotBrush, VerticalAlignment = VerticalAlignment.Center });
            inner.Children.Add(new TextBlock { Text = badge.Label, FontSize = 11, Foreground = badge.ForegroundBrush, VerticalAlignment = VerticalAlignment.Center });
            var tag = badge.Label[1..];
            var button = new Button
            {
                CornerRadius = new CornerRadius(10),
                Padding = new Thickness(7, 2, 7, 2),
                Background = badge.BackgroundBrush,
                BorderThickness = new Thickness(0),
                Content = inner,
            };
            panel.Children.Add(button);
            if (TodoTagHelper.Presets.Contains(tag))
            {
                button.IsHitTestVisible = false;
                button.IsTabStop = false;
                continue;
            }

            ToolTipService.SetToolTip(button, "设置本机同名标签的颜色");
            button.Click += (sender, _) => ShowTagColorMenu((Button)sender, tag, owner, preview, input);
        }
        preview.Visibility = Visibility.Visible;
    }

    private void ShowTagColorMenu(Button anchor, string tag, string owner, ScrollViewer preview, TextBox input)
    {
        if (_isDetached || owner != TagColorScope) return;
        var selected = TodoViewTheme.SelectedTagColor(tag);
        var menu = new MenuFlyout();
        string[] choices = ["自动", "红色", "橙色", "黄色", "绿色", "蓝色", "紫色"];
        for (var i = 0; i < choices.Length; i++)
        {
            var index = i - 1;
            var item = new ToggleMenuFlyoutItem
            {
                Text = choices[i],
                IsChecked = selected == index,
            };
            item.Click += (_, _) =>
            {
                if (_isDetached || owner != TagColorScope || selected == index) return;
                TodoViewTheme.SetTagColor(tag, index);
                InspectorTagsPreview.Tag = null;
                SharedTagsPreview.Tag = null;
                _tagsStructureSignature = null;
                _lastTagFilterStripSignature = null;
                RebuildInspectorTagsPreview(preview, input, IsDarkTheme);
                FlushScopeImmediate(UiRefreshScope.SidebarStructure | UiRefreshScope.TaskList
                    | UiRefreshScope.TagFilterStrip | UiRefreshScope.Autocomplete | UiRefreshScope.HeaderAndTheme);
            };
            menu.Items.Add(item);
        }
        menu.ShowAt(anchor);
    }

    private void OnInspectorTagsBoxTextChanged(object sender, TextChangedEventArgs e)
    {
        if (!_suppressInspectorEvents)
            RebuildInspectorTagsPreview(InspectorTagsPreview, InspectorTagsBox, IsDarkTheme);
    }

    private void OnSharedTagsBoxTextChanged(object sender, TextChangedEventArgs e)
    {
        if (!_suppressInspectorEvents)
            RebuildInspectorTagsPreview(SharedTagsPreview, SharedTagsBox, IsDarkTheme);
    }

    private List<string> GetVisibleSelectablePersonalTaskIds()
    {
        var ids = new List<string>();
        foreach (var task in ViewModel.ActiveTasks)
            ids.Add(task.Id);
        var isGroupedOrPlanned = PersonalGroupedScroll.Visibility == Visibility.Visible;
        var completedExpanded = isGroupedOrPlanned
            ? PersonalGroupedCompletedExpander.IsExpanded
            : CompletedExpander.IsExpanded;
        if (completedExpanded)
        {
            foreach (var task in ViewModel.CompletedTasks)
                ids.Add(task.Id);
        }
        return ids.Distinct(StringComparer.OrdinalIgnoreCase).ToList();
    }

    private void ExitMultiSelectState()
    {
        var wasActive = _isMultiSelectMode;
        _isMultiSelectMode = false;
        _selectedTaskIds.Clear();
        MultiSelectActionBar.Visibility = Visibility.Collapsed;
        QuickAddCardBorder.Visibility = Visibility.Visible;
        MultiSelectButtonText.Text = "多选";
        if (wasActive)
        {
            RefreshMultiSelectRowsVisual();
            if (PersonalGroupedScroll.Visibility == Visibility.Visible)
                FlushScopeImmediate(UiRefreshScope.TaskList);
        }
    }

    private void RefreshMultiSelectRowsVisual()
    {
        var isDark = IsDarkTheme;
        foreach (var row in _personalActiveRows)
            row.SetMultiSelectState(_isMultiSelectMode, _isMultiSelectMode && _selectedTaskIds.Contains(row.TaskId), _currentTheme.AccentBrush, isDark);
        foreach (var row in _personalCompletedRows)
            row.SetMultiSelectState(_isMultiSelectMode, _isMultiSelectMode && _selectedTaskIds.Contains(row.TaskId), _currentTheme.AccentBrush, isDark);
        if (PersonalGroupedScroll.Visibility == Visibility.Visible)
            FlushScopeImmediate(UiRefreshScope.TaskList);
    }

    private void SyncMultiSelectBarUi()
    {
        if (!_isMultiSelectMode)
        {
            MultiSelectActionBar.Visibility = Visibility.Collapsed;
            QuickAddCardBorder.Visibility = Visibility.Visible;
            MultiSelectButtonText.Text = "多选";
            return;
        }

        var visibleIds = GetVisibleSelectablePersonalTaskIds();
        var visibleSet = new HashSet<string>(visibleIds, StringComparer.OrdinalIgnoreCase);
        _selectedTaskIds.RemoveWhere(id => !visibleSet.Contains(id));

        var selectedCount = _selectedTaskIds.Count;
        var hasSelection = selectedCount > 0;
        var allSelected = visibleIds.Count > 0 && visibleIds.All(id => _selectedTaskIds.Contains(id));

        MultiSelectActionBar.Visibility = Visibility.Visible;
        QuickAddCardBorder.Visibility = Visibility.Collapsed;
        MultiSelectButtonText.Text = "取消多选";
        MultiSelectCountText.Text = selectedCount == 0 ? "请选择待办" : $"已选 {selectedCount} 项";
        MultiSelectAllBtn.Content = allSelected ? "取消全选" : $"全选 ({visibleIds.Count})";
        MultiSelectAllBtn.IsEnabled = visibleIds.Count > 0;

        var selectedTasks = ViewModel.ActiveTasks
            .Concat(ViewModel.CompletedTasks)
            .Where(t => _selectedTaskIds.Contains(t.Id))
            .GroupBy(t => t.Id, StringComparer.OrdinalIgnoreCase)
            .Select(g => g.First())
            .ToList();

        var willComplete = selectedTasks.Any(t => !t.IsCompleted);
        var willAddMyDay = selectedTasks.Any(t => !t.IsInMyDay(ViewModel.Today));
        var willMarkImportant = selectedTasks.Any(t => !t.IsImportant);

        BatchCompleteBtn.Content = willComplete ? "标记完成" : "标为未完成";
        BatchMyDayBtn.Content = willAddMyDay ? "加入今天" : "移出今天";
        BatchImportantBtn.Content = willMarkImportant ? "标为重要" : "取消重要";

        BatchCompleteBtn.IsEnabled = hasSelection;
        BatchMoveBtn.IsEnabled = hasSelection;
        BatchMyDayBtn.IsEnabled = hasSelection;
        BatchImportantBtn.IsEnabled = hasSelection;
        BatchDeleteBtn.IsEnabled = hasSelection;
    }

    private void OnToggleMultiSelectClick(object sender, RoutedEventArgs e)
    {
        if (_isMultiSelectMode)
        {
            ExitMultiSelectState();
        }
        else
        {
            _isMultiSelectMode = true;
            _selectedTaskIds.Clear();
            CloseInspector();
        }
        RefreshMultiSelectRowsVisual();
        SyncMultiSelectBarUi();
    }

    private void OnExitMultiSelectClick(object sender, RoutedEventArgs e)
    {
        ExitMultiSelectState();
        RefreshMultiSelectRowsVisual();
    }

    private void OnMultiSelectAllClick(object sender, RoutedEventArgs e)
    {
        var visibleIds = GetVisibleSelectablePersonalTaskIds();
        var allSelected = visibleIds.Count > 0 && visibleIds.All(id => _selectedTaskIds.Contains(id));
        _selectedTaskIds.Clear();
        if (!allSelected)
        {
            foreach (var id in visibleIds)
                _selectedTaskIds.Add(id);
        }
        RefreshMultiSelectRowsVisual();
        SyncMultiSelectBarUi();
    }

    private async void OnBatchCompleteClick(object sender, RoutedEventArgs e)
    {
        if (_selectedTaskIds.Count == 0)
            return;
        var ids = _selectedTaskIds.ToList();
        var willComplete = ViewModel.ActiveTasks
            .Concat(ViewModel.CompletedTasks)
            .Where(t => _selectedTaskIds.Contains(t.Id))
            .Any(t => !t.IsCompleted);
        await ViewModel.BatchSetTasksCompletedAsync(ids, willComplete);
        ExitMultiSelectState();
        FlushPendingUiSync();
    }

    private void OnBatchMoveClick(object sender, RoutedEventArgs e)
    {
        if (_selectedTaskIds.Count == 0 || sender is not FrameworkElement anchor)
            return;

        var flyout = new MenuFlyout();
        var ids = _selectedTaskIds.ToList();

        var inboxItem = new MenuFlyoutItem { Text = "任务 (收件箱)", Icon = new FontIcon { Glyph = "\uE80F" } };
        inboxItem.Click += async (_, _) =>
        {
            await ViewModel.BatchMoveTasksToListAsync(ids, null);
            ExitMultiSelectState();
            FlushPendingUiSync();
        };
        flyout.Items.Add(inboxItem);

        if (ViewModel.CustomLists.Count > 0)
            flyout.Items.Add(new MenuFlyoutSeparator());

        foreach (var list in ViewModel.CustomLists)
        {
            var targetId = list.Id;
            var item = new MenuFlyoutItem { Text = list.Title, Icon = new FontIcon { Glyph = "\uE8FD" } };
            item.Click += async (_, _) =>
            {
                await ViewModel.BatchMoveTasksToListAsync(ids, targetId);
                ExitMultiSelectState();
                FlushPendingUiSync();
            };
            flyout.Items.Add(item);
        }

        flyout.ShowAt(anchor);
    }

    private async void OnBatchMyDayClick(object sender, RoutedEventArgs e)
    {
        if (_selectedTaskIds.Count == 0)
            return;
        var ids = _selectedTaskIds.ToList();
        var addToMyDay = ViewModel.ActiveTasks
            .Concat(ViewModel.CompletedTasks)
            .Where(t => _selectedTaskIds.Contains(t.Id))
            .Any(t => !t.IsInMyDay(ViewModel.Today));
        await ViewModel.BatchSetTasksMyDayAsync(ids, addToMyDay);
        ExitMultiSelectState();
        FlushPendingUiSync();
    }

    private async void OnBatchImportantClick(object sender, RoutedEventArgs e)
    {
        if (_selectedTaskIds.Count == 0)
            return;
        var ids = _selectedTaskIds.ToList();
        var markImportant = ViewModel.ActiveTasks
            .Concat(ViewModel.CompletedTasks)
            .Where(t => _selectedTaskIds.Contains(t.Id))
            .Any(t => !t.IsImportant);
        await ViewModel.BatchSetTasksImportantAsync(ids, markImportant);
        ExitMultiSelectState();
        FlushPendingUiSync();
    }

    private async void OnBatchDeleteClick(object sender, RoutedEventArgs e)
    {
        if (_selectedTaskIds.Count == 0)
            return;
        var ids = _selectedTaskIds.ToList();
        var dialog = new ContentDialog
        {
            Title = $"删除选中的 {ids.Count} 条待办？",
            Content = "删除后将同步到其他设备，无法恢复。",
            PrimaryButtonText = "确认删除",
            CloseButtonText = "取消",
            DefaultButton = ContentDialogButton.Close,
            XamlRoot = RootGrid.XamlRoot,
        };
        var originatingScope = TagColorScope;
        if (await dialog.ShowAsync() == ContentDialogResult.Primary)
        {
            if (!string.Equals(TagColorScope, originatingScope, StringComparison.Ordinal))
                return;
            await ViewModel.BatchDeleteTasksAsync(ids);
            ExitMultiSelectState();
            FlushPendingUiSync();
        }
    }

    private async void OnAddExistingTasksClick(object sender, RoutedEventArgs e)
    {
        if (string.IsNullOrWhiteSpace(ViewModel.SelectedListId))
            return;
        await ShowAddExistingTasksDialogAsync(ViewModel.SelectedListId);
    }

    private async Task ShowAddExistingTasksDialogAsync(string targetListId)
    {
        var targetList = ViewModel.CustomLists.FirstOrDefault(l => string.Equals(l.Id, targetListId, StringComparison.OrdinalIgnoreCase));
        if (targetList is null)
            return;

        var originatingScope = TagColorScope;
        var selectedIds = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var includeCompleted = false;
        var searchBox = new TextBox { PlaceholderText = "搜索待办标题、来源清单或 #标签…" };
        Microsoft.UI.Xaml.Automation.AutomationProperties.SetAutomationId(searchBox, "WinAddExistingSearchBox");
        var includeDoneCheck = new CheckBox { Content = "显示已完成", IsChecked = false };
        Microsoft.UI.Xaml.Automation.AutomationProperties.SetAutomationId(includeDoneCheck, "WinAddExistingIncludeCompletedCheckBox");
        var selectAllBtn = new Button { Content = "全选当前筛选", Padding = new Thickness(8, 4, 8, 4) };
        Microsoft.UI.Xaml.Automation.AutomationProperties.SetAutomationId(selectAllBtn, "WinAddExistingSelectAllButton");
        var listPanel = new StackPanel { Spacing = 4 };
        var scrollViewer = new ScrollViewer { MaxHeight = 320, Content = listPanel };
        var dialog = new ContentDialog
        {
            Title = $"添加已有待办到「{targetList.Title}」",
            PrimaryButtonText = "移入清单 (0)",
            IsPrimaryButtonEnabled = false,
            CloseButtonText = "取消",
            DefaultButton = ContentDialogButton.Primary,
            XamlRoot = RootGrid.XamlRoot,
        };

        List<TodoTaskItem> currentCandidates = [];

        void UpdatePickerSelectionControls()
        {
            var allSelected = currentCandidates.Count > 0 && currentCandidates.All(t => selectedIds.Contains(t.Id));
            selectAllBtn.Content = allSelected ? "取消全选" : $"全选当前筛选 ({currentCandidates.Count})";
            selectAllBtn.IsEnabled = currentCandidates.Count > 0;
            dialog.PrimaryButtonText = $"移入清单 ({selectedIds.Count})";
            dialog.IsPrimaryButtonEnabled = selectedIds.Count > 0;
        }

        void RenderCandidates()
        {
            currentCandidates = ViewModel.GetExistingTasksOutsideList(targetListId, includeCompleted, searchBox.Text).ToList();
            listPanel.Children.Clear();
            UpdatePickerSelectionControls();

            if (currentCandidates.Count == 0)
            {
                listPanel.Children.Add(new TextBlock
                {
                    Text = string.IsNullOrWhiteSpace(searchBox.Text) ? "没有可移入的已有待办" : "没有匹配的待办",
                    Opacity = 0.65,
                    Margin = new Thickness(0, 24, 0, 24),
                    HorizontalAlignment = HorizontalAlignment.Center,
                });
                return;
            }

            foreach (var task in currentCandidates)
            {
                var taskId = task.Id;
                var sourceLabel = string.IsNullOrWhiteSpace(task.ListId) ? "任务 (收件箱)" : ViewModel.ResolveListTitle(task.ListId);
                var cb = new CheckBox
                {
                    IsChecked = selectedIds.Contains(taskId),
                    Content = new StackPanel
                    {
                        Children =
                        {
                            new TextBlock { Text = task.Title, TextTrimming = TextTrimming.CharacterEllipsis },
                            new TextBlock { Text = sourceLabel, FontSize = 11, Opacity = 0.65 },
                        },
                    },
                };
                Microsoft.UI.Xaml.Automation.AutomationProperties.SetAutomationId(cb, $"WinAddExistingRow_{taskId}");
                cb.Checked += (_, _) =>
                {
                    selectedIds.Add(taskId);
                    UpdatePickerSelectionControls();
                };
                cb.Unchecked += (_, _) =>
                {
                    selectedIds.Remove(taskId);
                    UpdatePickerSelectionControls();
                };
                listPanel.Children.Add(cb);
            }
        }

        searchBox.TextChanged += (_, _) => RenderCandidates();
        includeDoneCheck.Checked += (_, _) => { includeCompleted = true; RenderCandidates(); };
        includeDoneCheck.Unchecked += (_, _) => { includeCompleted = false; RenderCandidates(); };
        selectAllBtn.Click += (_, _) =>
        {
            var allSelected = currentCandidates.Count > 0 && currentCandidates.All(t => selectedIds.Contains(t.Id));
            foreach (var task in currentCandidates)
            {
                if (allSelected)
                    selectedIds.Remove(task.Id);
                else
                    selectedIds.Add(task.Id);
            }
            RenderCandidates();
        };

        var controlsRow = new Grid();
        controlsRow.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        controlsRow.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        controlsRow.Children.Add(includeDoneCheck);
        Grid.SetColumn(selectAllBtn, 1);
        controlsRow.Children.Add(selectAllBtn);

        dialog.Content = new StackPanel
        {
            Width = 420,
            Spacing = 10,
            Children = { searchBox, controlsRow, scrollViewer },
        };

        RenderCandidates();
        if (await dialog.ShowAsync() == ContentDialogResult.Primary && selectedIds.Count > 0)
        {
            if (!string.Equals(TagColorScope, originatingScope, StringComparison.Ordinal))
                return;
            await ViewModel.BatchMoveTasksToListAsync(selectedIds.ToList(), targetListId);
            FlushPendingUiSync();
        }
    }

    private void OnCloseInspectorClick(object sender, RoutedEventArgs e) => CloseInspector();

    private void OnEscapeAcceleratorInvoked(KeyboardAccelerator sender, KeyboardAcceleratorInvokedEventArgs args)
    {
        if (_isMultiSelectMode)
        {
            args.Handled = true;
            ExitMultiSelectState();
            RefreshMultiSelectRowsVisual();
            return;
        }
        if (ViewModel.SelectedTask is not null || _selectedSharedTask is not null)
        {
            args.Handled = true;
            CloseInspector();
        }
    }

    private void ClearPersonalGroupedPanel()
    {
        if (PersonalGroupedTasksPanel.Children.Count > 0)
        {
            PersonalGroupedTasksPanel.Children.Clear();
            _selectedGroupedCardBorder = null;
        }
    }

    private void ClearSharedGroupedPanel()
    {
        if (SharedGroupedTasksPanel.Children.Count > 0)
        {
            SharedGroupedTasksPanel.Children.Clear();
            _selectedGroupedCardBorder = null;
        }
    }

    private void ClearSelectedGroupedCard(bool isDark)
    {
        if (_selectedGroupedCardBorder is not null)
        {
            _selectedGroupedCardBorder.BorderBrush = TodoViewTheme.CardStrokeBrush(isDark);
            _selectedGroupedCardBorder = null;
        }
    }

    private void CloseInspector()
    {
        var isDark = IsDarkTheme;
        ClearSelectedGroupedCard(isDark);

        if (_isSharedMode)
        {
            PreserveConflictedSharedDraftIfVisible();
            if (_sharedInspectorHasUnsavedEdits)
                _ = FlushSharedAutoSaveAsync();
            _selectedSharedTask = null;
            _selectedSharedRow?.SetSelected(false, _currentTheme.AccentBrush, isDark);
            _selectedSharedRow = null;
            _suppressTaskSelectionEvents = true;
            try
            {
                SharedActiveTasksView.SelectedItem = null;
                SharedCompletedTasksView.SelectedItem = null;
                SharedGroupedCompletedTasksView.SelectedItem = null;
            }
            finally
            {
                _suppressTaskSelectionEvents = false;
            }
            FlushScopeImmediate(UiRefreshScope.Inspector);
        }
        else
        {
            if (_inspectorHasUnsavedEdits)
                _ = FlushPersonalTextDraftAsync(revertEmptyTitle: true);
            _selectedPersonalRow?.SetSelected(false, _currentTheme.AccentBrush, isDark);
            _selectedPersonalRow = null;
            _suppressTaskSelectionEvents = true;
            try
            {
                ActiveTasksView.SelectedItem = null;
                CompletedTasksView.SelectedItem = null;
                PersonalGroupedCompletedTasksView.SelectedItem = null;
            }
            finally
            {
                _suppressTaskSelectionEvents = false;
            }
            RunBatchedUiAction(() => ViewModel.SelectTask(null), UiRefreshScope.Inspector);
        }
    }

    private void OnSearchAcceleratorInvoked(KeyboardAccelerator sender, KeyboardAcceleratorInvokedEventArgs args)
    {
        args.Handled = true;
        SidebarSearchBox.Focus(FocusState.Programmatic);
    }

    private void OnSidebarSearchTextChanged(AutoSuggestBox sender, AutoSuggestBoxTextChangedEventArgs args)
    {
        _pendingSearchQuery = sender.Text ?? "";
        if (_searchDebounceTimer is null)
        {
            ApplyPendingSearchQuery();
            return;
        }

        _searchDebounceTimer.Stop();
        if (string.IsNullOrWhiteSpace(_pendingSearchQuery))
            ApplyPendingSearchQuery();
        else
            _searchDebounceTimer.Start();
    }

    private void ApplyPendingSearchQuery()
    {
        if (_isDetached)
            return;

        if (_isSharedMode)
        {
            if (HasMatchingSharedSnapshot())
                PopulateSharedTasks();
            return;
        }

        if (!string.Equals(ViewModel.SearchQuery, _pendingSearchQuery, StringComparison.Ordinal))
            ViewModel.SearchQuery = _pendingSearchQuery;
    }

    private void OnFocusNewListClick(object sender, RoutedEventArgs e) =>
        NewListBox.Focus(FocusState.Programmatic);

    private async void OnAccountCardClick(object sender, RoutedEventArgs e)
    {
        if (ViewModel.AuthStatus == AuthSessionStatus.Guest)
        {
            await RunSignInFlowAsync(AuthSignInMode.Standard);
            return;
        }

        var flyout = new MenuFlyout();

        var balanceCoordinator = _app.Coordinator;
        if (_app.Deployment == TodoDeploymentConfig.Official &&
            ViewModel.AuthStatus == AuthSessionStatus.Authenticated &&
            balanceCoordinator.AuthClient.CurrentSnapshot.Subject is { } subject)
        {
            var row = new MenuFlyoutItem { Text = "账户余额    AI 点数 — · 云币 —" };
            Microsoft.UI.Xaml.Automation.AutomationProperties.SetAutomationId(row, "AccountBalance");
            var owner = balanceCoordinator.AuthClient.CurrentSnapshot;
            YunleAccountBalances? preview = null;
            row.Click += async (_, _) =>
            {
                if (ReferenceEquals(_app.Coordinator, balanceCoordinator) &&
                    ReferenceEquals(balanceCoordinator.AuthClient.CurrentSnapshot, owner))
                    await AccountUsageDialog.ShowAsync(_app, RootGrid.XamlRoot, subject, preview);
            };
            flyout.Items.Add(row);
            flyout.Items.Add(new MenuFlyoutSeparator());
            var lifetime = new CancellationTokenSource();
            void OnSessionChanged(object? sender, AuthSnapshot snapshot)
            {
                lifetime.Cancel();
                DispatcherQueue.TryEnqueue(() => { row.Text = "账户余额"; flyout.Hide(); });
            }
            balanceCoordinator.AccountSessionChanged += OnSessionChanged;
            flyout.Closed += (_, _) =>
            {
                balanceCoordinator.AccountSessionChanged -= OnSessionChanged;
                lifetime.Cancel();
                lifetime.Dispose();
            };
            async Task RefreshAsync()
            {
                try
                {
                    var balance = await balanceCoordinator.FetchBalancesAsync(subject, lifetime.Token);
                    if (!lifetime.IsCancellationRequested && ReferenceEquals(balanceCoordinator, _app.Coordinator) &&
                        ReferenceEquals(balanceCoordinator.AuthClient.CurrentSnapshot, owner))
                    {
                        preview = balance;
                        row.Text = $"账户余额    AI 点数 {balance.FormattedPoints}  ·  云币 {balance.Coin}";
                    }
                }
                catch (Exception) when (lifetime.IsCancellationRequested) { }
                catch (Exception)
                {
                    row.Text = "账户余额    AI 点数 — · 云币 —";
                }
            }
            flyout.Opened += async (_, _) => await RefreshAsync();
        }

        var syncItem = new MenuFlyoutItem
        {
            Text = "立即同步",
            Icon = new FontIcon { Glyph = "\uE895" },
            IsEnabled = !ViewModel.IsSyncing && ViewModel.AuthStatus == AuthSessionStatus.Authenticated,
        };
        syncItem.Click += async (_, _) =>
        {
            await ViewModel.SyncNowAsync();
            if (ViewModel.AuthStatus == AuthSessionStatus.Authenticated)
                await RefreshSharedListsAsync();
        };
        flyout.Items.Add(syncItem);

        var switchItem = new MenuFlyoutItem
        {
            Text = ViewModel.AuthStatus == AuthSessionStatus.ReauthRequired ? TodoAuthErrorMessages.ReauthActionLabel() : "切换账号",
            Icon = new FontIcon { Glyph = "\uE748" },
        };
        switchItem.Click += async (_, _) => await RunSignInFlowAsync(
            ViewModel.AuthStatus == AuthSessionStatus.ReauthRequired ? AuthSignInMode.Standard : AuthSignInMode.SwitchAccount);
        flyout.Items.Add(switchItem);

        var settingsItem = new MenuFlyoutItem
        {
            Text = "设置与数据管理",
            Icon = new FontIcon { Glyph = "\uE713" },
        };
        settingsItem.Click += (_, _) => OnSettingsClick(sender, e);
        flyout.Items.Add(settingsItem);

        flyout.Items.Add(new MenuFlyoutSeparator());

        var signOutItem = new MenuFlyoutItem
        {
            Text = "退出登录",
            Icon = new FontIcon { Glyph = "\uF3B1" },
        };
        signOutItem.Click += (_, _) => OnSignOutClick(sender, e);
        flyout.Items.Add(signOutItem);

        flyout.ShowAt(AccountCardButton);
    }

    private async void OnSignInClick(object sender, RoutedEventArgs e) =>
        await RunSignInFlowAsync(AuthSignInMode.Standard);

    private CancellationTokenSource? _signInCancellation;
    private bool _retrySignIn;
    private string? _signInNotice;

    private void OnRetrySignInClick(object sender, RoutedEventArgs e) => StopBrowserSignIn(retry: true);
    private void OnCancelSignInClick(object sender, RoutedEventArgs e) => StopBrowserSignIn(retry: false);

    private void StopBrowserSignIn(bool retry)
    {
        if (_signInCancellation is not { IsCancellationRequested: false } cancellation
            || SignInActions.Visibility != Visibility.Visible)
            return;

        _retrySignIn = retry;
        SignInActions.Visibility = Visibility.Collapsed;
        SignInStatus.Text = retry ? "正在重新登录…" : "正在取消登录…";
        cancellation.Cancel();
    }

    private async Task<Uri> AuthenticateInBrowserAsync(PendingSignInRequest pending, CancellationToken token)
    {
        SignInStatus.Text = "请在浏览器中完成登录";
        SignInActions.Visibility = Visibility.Visible;
        var callback = await _app.AuthenticateAsync(pending.AuthorizationUri, pending.Redirect, pending.State, token);
        token.ThrowIfCancellationRequested();
        SignInActions.Visibility = Visibility.Collapsed;
        SignInStatus.Text = "正在验证账号…";
        return callback;
    }

    private async Task RunSignInFlowAsync(AuthSignInMode mode)
    {
        if (_signInCancellation is not null)
            return;

        if (_signInNotice is not null && ViewModel.StatusBannerMessage == _signInNotice)
            ViewModel.StatusBannerMessage = null;
        _signInNotice = null;
        AccountActions.Visibility = Visibility.Collapsed;
        SignInPanel.Visibility = Visibility.Visible;
        SignInProgress.IsActive = true;
        AuthSnapshot? snapshot = null;
        try
        {
            while (snapshot is null)
            {
                using var cancellation = new CancellationTokenSource();
                _signInCancellation = cancellation;
                _retrySignIn = false;
                SignInStatus.Text = "正在打开浏览器…";
                SignInActions.Visibility = Visibility.Collapsed;
                try
                {
                    snapshot = await _app.Coordinator.SignInWithBrowserAsync(
                        mode, AuthenticateInBrowserAsync, cancellation.Token);
                }
                catch (Exception ex) when (cancellation.IsCancellationRequested &&
                    ex is OperationCanceledException or YunleAuthException { Code: YunleAuthErrorCode.Canceled })
                {
                    if (!_retrySignIn)
                        return;
                }
            }
            SignInStatus.Text = "正在加载账号数据…";
            ResetWorkspaceUiCachesForAccountSwitch();
            await _app.HandleAuthStateTransitionAsync(snapshot, triggerSync: true);
            ApplyStartupViewForCurrentPartition();
            SyncAllUiFromViewModel();
            await RefreshSharedListsAsync();
        }
        catch (YunleAuthException ex) when (snapshot is null && ex.Code == YunleAuthErrorCode.Canceled)
        {
            _signInNotice = "已取消登录，可随时重新登录。";
        }
        catch (Exception ex)
        {
            _signInNotice = snapshot is null
                ? $"登录失败：{TodoAuthCoordinator.LoginFailureMessage(ex)}"
                : $"登录成功，加载账号数据失败：{ex.Message}";
        }
        finally
        {
            _signInCancellation = null;
            SignInProgress.IsActive = false;
            SignInPanel.Visibility = Visibility.Collapsed;
            AccountActions.Visibility = Visibility.Visible;
            if (_signInNotice is not null)
                ViewModel.StatusBannerMessage = _signInNotice;
        }
    }

    private async void OnSignOutClick(object sender, RoutedEventArgs e)
    {
        ResetWorkspaceUiCachesForAccountSwitch();
        await _app.ClearCurrentSharedCacheAsync();
        await _app.Coordinator.AuthClient.SignOutAsync();
        await _app.HandleAuthStateTransitionAsync(_app.Coordinator.AuthClient.CurrentSnapshot, triggerSync: false);
        ApplyStartupViewForCurrentPartition();
        SyncAllUiFromViewModel();
    }

    private async void OnSyncClick(object sender, RoutedEventArgs e)
    {
        await ViewModel.SyncNowAsync();
        if (ViewModel.AuthStatus == AuthSessionStatus.Authenticated)
            await RefreshSharedListsAsync();
    }

    private async void OnSettingsClick(object sender, RoutedEventArgs e)
    {
        var apiBox = new TextBox
        {
            Header = "同步服务 · 自建服务地址（留空恢复默认）",
            PlaceholderText = "https://todo.example.com",
            Text = _app.Deployment.DeploymentKey == "official" ? "" : _app.Deployment.ApiOrigin,
        };
        var issuerBox = new TextBox
        {
            Header = "高级设置 · OAuth Issuer（留空自动推导）",
            PlaceholderText = "https://todo.example.com/api/auth",
            Text = _app.Deployment.DeploymentKey == "official" || _app.Deployment.AuthIssuerUrl == $"{_app.Deployment.ApiOrigin}/api/auth"
                ? "" : _app.Deployment.AuthIssuerUrl,
        };

        var startupStatus = await WindowsStartupService.GetStatusAsync();
        var startupToggle = new ToggleSwitch
        {
            Header = "开机自启动（可选）",
            IsOn = startupStatus == StartupStatusSummary.Enabled,
            IsEnabled = startupStatus != StartupStatusSummary.DisabledByPolicy && startupStatus != StartupStatusSummary.Unavailable,
        };
        startupToggle.Toggled += async (_, _) =>
        {
            var next = await WindowsStartupService.SetEnabledAsync(startupToggle.IsOn);
            startupToggle.IsOn = next == StartupStatusSummary.Enabled;
        };

        var exportBtn = new Button { Content = "导出 JSON 备份 (v1)" };
        exportBtn.Click += async (_, _) => await ExportBackupWithPickerAsync();
        var importBtn = new Button { Content = "导入 JSON 备份 (v1)" };
        importBtn.Click += async (_, _) => await ImportBackupWithPickerAsync();
        var cleanupBtn = new Button { Content = "清理已完成待办…" };
        Microsoft.UI.Xaml.Automation.AutomationProperties.SetAutomationId(cleanupBtn, "SettingsCleanupCompletedButton");
        var backupRow = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8 };
        backupRow.Children.Add(exportBtn);
        backupRow.Children.Add(importBtn);

        var openSmartAddSettingsBtn = new Button
        {
            Content = "智能添加",
        };
        var openMicrosoftImportBtn = new HyperlinkButton
        {
            Content = "从微软 To Do 搬家（网页版）",
            NavigateUri = new Uri(_app.Deployment.MicrosoftImportUrl),
        };
        var openIntegrationsBtn = new HyperlinkButton
        {
            Content = "Dot. 墨水屏（网页版）",
            NavigateUri = new Uri(_app.Deployment.IntegrationsUrl),
        };
        var dataAndIntegrationsBody = new StackPanel { Spacing = 8 };
        dataAndIntegrationsBody.Children.Add(backupRow);
        dataAndIntegrationsBody.Children.Add(cleanupBtn);
        dataAndIntegrationsBody.Children.Add(openSmartAddSettingsBtn);
        dataAndIntegrationsBody.Children.Add(openMicrosoftImportBtn);
        dataAndIntegrationsBody.Children.Add(openIntegrationsBtn);
        var dataAndIntegrationsExpander = new Expander
        {
            Header = "数据与集成",
            IsExpanded = false,
            HorizontalAlignment = HorizontalAlignment.Stretch,
            HorizontalContentAlignment = HorizontalAlignment.Stretch,
            Content = dataAndIntegrationsBody,
        };

        var openWebBtn = new HyperlinkButton
        {
            Content = "打开云待办网页版",
            NavigateUri = new Uri(_app.Deployment.WebOrigin),
        };
        var openAccountBtn = new HyperlinkButton
        {
            Content = "管理账号",
            NavigateUri = new Uri(_app.Deployment.AccountManagementUrl),
        };

        var deletionBtn = new Button
        {
            Content = "账号注销与冷静期管理",
            IsEnabled = ViewModel.AuthStatus == AuthSessionStatus.Authenticated,
        };

        var shortcuts = new StackPanel { Spacing = 10 };
        void AddShortcut(string action, string keys)
        {
            var row = new Grid { ColumnSpacing = 12 };
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            row.Children.Add(new TextBlock { Text = action, TextWrapping = TextWrapping.Wrap });
            var keyLabel = new TextBlock { Text = keys, FontWeight = Microsoft.UI.Text.FontWeights.SemiBold };
            Grid.SetColumn(keyLabel, 1);
            row.Children.Add(keyLabel);
            shortcuts.Children.Add(row);
        }

        AddShortcut("全局快速添加", "Ctrl+Alt+T");
        shortcuts.Children.Add(new TextBlock
        {
            Text = _desktopShell?.IsHotkeyRegistered == true
                ? "已启用，可从系统托盘唤起窗口并聚焦添加框。"
                : "全局快捷键已被占用或不可用。",
            TextWrapping = TextWrapping.Wrap,
            FontSize = 12,
        });
        AddShortcut("聚焦添加待办框", "Ctrl+N");
        AddShortcut("在添加框中创建待办", "Enter");
        AddShortcut("搜索待办", "Ctrl+F");
        AddShortcut("立即同步", "Ctrl+R 或 F5");
        AddShortcut("关闭待办详情", "Esc");
        var shortcutsExpander = new Expander
        {
            Header = "键盘快捷键",
            HorizontalAlignment = HorizontalAlignment.Stretch,
            HorizontalContentAlignment = HorizontalAlignment.Stretch,
            Content = shortcuts,
        };

        var soundToggle = new ToggleSwitch
        {
            Header = "完成待办提示音",
            IsOn = _startupViewPrefs.CompletionSoundEnabled,
        };
        Microsoft.UI.Xaml.Automation.AutomationProperties.SetAutomationId(soundToggle, "SettingsCompletionSound");
        soundToggle.Toggled += (_, _) =>
        {
            _startupViewPrefs.CompletionSoundEnabled = soundToggle.IsOn;
            _startupViewPrefsStore.Save(_startupViewPrefs);
        };

        var widgetToggle = new ToggleSwitch
        {
            Header = "显示桌面悬浮挂件",
            IsOn = _desktopWidget?.IsWidgetVisible == true,
        };
        widgetToggle.Toggled += (_, _) =>
        {
            if (widgetToggle.IsOn)
                ShowDesktopWidget();
            else
                HideDesktopWidget();
        };

        var startupViewCombo = new ComboBox
        {
            Header = "启动默认视图",
            HorizontalAlignment = HorizontalAlignment.Stretch,
        };
        Microsoft.UI.Xaml.Automation.AutomationProperties.SetAutomationId(startupViewCombo, "SettingsStartupViewCombo");
        var currentStartupOption = StartupViewResolver.ParseOption(_startupViewPrefs.StartupView);
        foreach (var opt in StartupViewResolver.OrderedOptions)
        {
            var item = new ComboBoxItem
            {
                Content = StartupViewResolver.GetDisplayLabel(opt),
                Tag = opt,
            };
            startupViewCombo.Items.Add(item);
            if (opt == currentStartupOption)
                startupViewCombo.SelectedItem = item;
        }
        startupViewCombo.SelectionChanged += (_, _) =>
        {
            if (startupViewCombo.SelectedItem is ComboBoxItem { Tag: StartupViewOption selected })
            {
                _startupViewPrefs.StartupView = StartupViewResolver.ToWireKey(selected);
                var snapshot = _startupViewPrefs.Clone();
                _ = Task.Run(() => _startupViewPrefsStore.Save(snapshot));
            }
        };
        var startupViewHint = new TextBlock
        {
            Text = "决定每次打开应用时默认进入的页面，仅保存在本机。",
            TextWrapping = TextWrapping.Wrap,
            FontSize = 12,
        };

        var myDayModeCombo = new ComboBox
        {
            Header = "我的一天展示规则",
            HorizontalAlignment = HorizontalAlignment.Stretch,
        };
        Microsoft.UI.Xaml.Automation.AutomationProperties.SetAutomationId(myDayModeCombo, "SettingsMyDayStrategyComboBox");
        var currentMyDayMode = MyDayDisplayModeResolver.Parse(_startupViewPrefs.MyDayDisplayMode);
        foreach (var mode in MyDayDisplayModeResolver.OrderedOptions)
        {
            var item = new ComboBoxItem
            {
                Content = MyDayDisplayModeResolver.GetDisplayLabel(mode),
                Tag = mode,
            };
            myDayModeCombo.Items.Add(item);
            if (mode == currentMyDayMode)
                myDayModeCombo.SelectedItem = item;
        }
        var myDayModeHint = new TextBlock
        {
            Text = MyDayDisplayModeResolver.GetDescription(currentMyDayMode),
            TextWrapping = TextWrapping.Wrap,
            FontSize = 12,
        };
        myDayModeCombo.SelectionChanged += (_, _) =>
        {
            if (myDayModeCombo.SelectedItem is ComboBoxItem { Tag: MyDayDisplayMode selected })
            {
                myDayModeHint.Text = MyDayDisplayModeResolver.GetDescription(selected);
                ApplyMyDayDisplayMode(selected);
            }
        };

        // Reserve the right gutter for the overlay scrollbar.
        var panel = new StackPanel { Spacing = 10, Padding = new Thickness(0, 0, 16, 0) };
        panel.Children.Add(apiBox);
        var resetService = new Button { Content = "恢复默认服务" };
        resetService.Click += (_, _) => { apiBox.Text = ""; issuerBox.Text = ""; };
        panel.Children.Add(resetService);
        panel.Children.Add(new Expander
        {
            Header = "独立认证服务",
            Content = issuerBox,
            IsExpanded = issuerBox.Text.Length > 0,
            HorizontalAlignment = HorizontalAlignment.Stretch,
            HorizontalContentAlignment = HorizontalAlignment.Stretch,
        });
        var serviceHint = new TextBlock
        {
            Text = $"当前服务：{_app.Deployment.ApiOrigin}。仅填写可信地址。切换后各服务的数据独立保留，不会自动迁移。",
            TextWrapping = TextWrapping.Wrap,
        };
        panel.Children.Add(serviceHint);
        panel.Children.Add(startupToggle);
        panel.Children.Add(widgetToggle);
        panel.Children.Add(soundToggle);
        panel.Children.Add(startupViewCombo);
        panel.Children.Add(startupViewHint);
        panel.Children.Add(myDayModeCombo);
        panel.Children.Add(myDayModeHint);
        panel.Children.Add(shortcutsExpander);
        panel.Children.Add(dataAndIntegrationsExpander);
        panel.Children.Add(deletionBtn);
        panel.Children.Add(new HyperlinkButton
        {
            Content = "反馈与建议",
            NavigateUri = new Uri("https://support.yunle.fun/contact?product=todo&source=todo-windows"),
        });
        panel.Children.Add(openWebBtn);
        panel.Children.Add(openAccountBtn);

        var dialog = new ContentDialog
        {
            Title = "设置与数据管理",
            Content = new ScrollViewer
            {
                Content = panel,
                MaxHeight = 560,
                Margin = new Thickness(0, 0, -16, 0),
                VerticalScrollBarVisibility = ScrollBarVisibility.Auto,
                HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled,
            },
            PrimaryButtonText = "检查并切换",
            CloseButtonText = "关闭",
            DefaultButton = ContentDialogButton.Close,
            XamlRoot = RootGrid.XamlRoot,
        };

        var originalApi = apiBox.Text;
        var originalIssuer = issuerBox.Text;
        var openSmartAddAfterClose = false;
        var openCleanupAfterClose = false;
        panel.Children.Insert(panel.Children.IndexOf(myDayModeHint) + 1, _updates.Settings(dialog, () => apiBox.Text != originalApi || issuerBox.Text != originalIssuer));
        deletionBtn.Click += async (_, _) =>
        {
            dialog.Hide();
            await OpenAccountDeletionDialogAsync();
        };
        cleanupBtn.Click += (_, _) =>
        {
            openCleanupAfterClose = true;
            dialog.Hide();
        };
        openSmartAddSettingsBtn.Click += (_, _) =>
        {
            openSmartAddAfterClose = true;
            dialog.Hide();
        };

        TodoDeploymentConfig? next = null;
        dialog.PrimaryButtonClick += async (_, args) =>
        {
            var deferral = args.GetDeferral();
            try
            {
                next = TodoDeploymentConfig.FromSettings(apiBox.Text, issuerBox.Text);
                if (next != _app.Deployment && next != TodoDeploymentConfig.Official)
                {
                    serviceHint.Text = "正在检查同步服务…";
                    using var client = new HttpClient(new HttpClientHandler { AllowAutoRedirect = false, UseCookies = false })
                    {
                        Timeout = TimeSpan.FromSeconds(8),
                        MaxResponseContentBufferSize = 16384,
                    };
                    using var health = JsonDocument.Parse(await client.GetStringAsync($"{next.ApiOrigin}/health"));
                    var mode = health.RootElement.GetProperty("mode").GetString();
                    if (!health.RootElement.GetProperty("ok").GetBoolean() || mode is not ("self-hosted" or "external"))
                        throw new InvalidOperationException();
                }
            }
            catch (Exception ex)
            {
                args.Cancel = true;
                next = null;
                serviceHint.Text = ex is ArgumentException ? ex.Message : "无法确认同步服务，请检查地址、证书和 /health 响应。";
            }
            finally
            {
                deferral.Complete();
            }
        };

        var result = await dialog.ShowAsync();
        if (openCleanupAfterClose)
        {
            await OpenCleanupCompletedDialogAsync();
            return;
        }
        if (openSmartAddAfterClose)
        {
            await OpenSmartAddDialogAsync();
            return;
        }
        if (result == ContentDialogResult.Primary && next is not null && next != _app.Deployment)
        {
            try
            {
                ResetWorkspaceUiCachesForAccountSwitch();
                await _app.SwitchDeploymentAsync(next);
                ApplyStartupViewForCurrentPartition();
                SyncAllUiFromViewModel();
            }
            catch (Exception ex)
            {
                ViewModel.StatusBannerMessage = $"部署配置无效：{ex.Message}";
            }
        }
    }

    private async Task OpenCleanupCompletedDialogAsync()
    {
        var isAuthenticated = ViewModel.AuthStatus == AuthSessionStatus.Authenticated;
        var apiClient = isAuthenticated ? _app.ApiClient : null;
        var presets = new[]
        {
            CompletedCleanupPreset.Days30,
            CompletedCleanupPreset.Days90,
            CompletedCleanupPreset.Days365,
            CompletedCleanupPreset.All,
        };
        var selectedPreset = CompletedCleanupPreset.Days90;
        var matchedCount = 0;
        var previewError = false;
        var previewLoading = false;
        var requestSeq = 0;

        var summaryText = new TextBlock
        {
            Text = $"当前本地分区共有 {ViewModel.GetAllTasksSnapshot().Count(t => t.IsCompleted)} 条已完成待办",
            FontSize = 12,
            Opacity = 0.85,
            TextWrapping = TextWrapping.Wrap,
        };

        var radioGroup = new RadioButtons
        {
            Header = "选择清理范围",
        };
        Microsoft.UI.Xaml.Automation.AutomationProperties.SetAutomationId(radioGroup, "CleanupCompletedPresetRadioButtons");
        foreach (var preset in presets)
        {
            var rb = new RadioButton
            {
                Content = $"{preset.Title()}（{preset.Subtitle()}）",
                Tag = preset,
            };
            Microsoft.UI.Xaml.Automation.AutomationProperties.SetAutomationId(rb, $"CleanupPreset_{preset.Key()}");
            radioGroup.Items.Add(rb);
        }
        radioGroup.SelectedIndex = 1;

        var previewText = new TextBlock
        {
            Text = "正在统计预计清理数量…",
            TextWrapping = TextWrapping.Wrap,
        };
        Microsoft.UI.Xaml.Automation.AutomationProperties.SetAutomationId(previewText, "CleanupCompletedPreviewText");

        var warningText = new TextBlock
        {
            Text = (isAuthenticated
                    ? "清理结果将同步删除所有设备上的对应记录，且无法撤销。"
                    : "将永久删除当前本地分区中符合条件的已完成待办，且无法撤销。")
                + " 关联图片附件将同步删除并释放共享云盘空间。"
                + " 如需留档请先导出 JSON 备份（JSON 备份仅包含任务文本与附件元数据，不包含图片文件本身）。",
            FontSize = 12,
            Opacity = 0.8,
            TextWrapping = TextWrapping.Wrap,
        };

        var contentPanel = new StackPanel { Spacing = 12 };
        contentPanel.Children.Add(summaryText);
        contentPanel.Children.Add(radioGroup);
        contentPanel.Children.Add(previewText);
        contentPanel.Children.Add(warningText);

        var dialog = new ContentDialog
        {
            Title = "清理已完成待办",
            Content = contentPanel,
            PrimaryButtonText = "确认清理",
            CloseButtonText = "取消",
            DefaultButton = ContentDialogButton.Close,
            IsPrimaryButtonEnabled = false,
            XamlRoot = RootGrid.XamlRoot,
        };
        Microsoft.UI.Xaml.Automation.AutomationProperties.SetAutomationId(dialog, "CleanupCompletedDialog");

        async Task RefreshPreviewAsync()
        {
            var seq = ++requestSeq;
            previewLoading = true;
            previewError = false;
            matchedCount = 0;
            dialog.IsPrimaryButtonEnabled = false;
            previewText.Text = "正在统计预计清理数量…";
            try
            {
                var summary = await ViewModel.PreviewCompletedCleanupAsync(selectedPreset, apiClient);
                if (seq != requestSeq)
                    return;
                matchedCount = summary.MatchedCount;
                var attNote = summary.AffectedAttachmentCount > 0
                    ? $"，以及 {summary.AffectedAttachmentCount} 个关联图片附件"
                    : "";
                previewText.Text = matchedCount > 0
                    ? $"预计清理 {matchedCount} 条已完成待办{attNote}。"
                    : "当前时间范围内没有可清理的已完成待办。";
                dialog.IsPrimaryButtonEnabled = matchedCount > 0;
            }
            catch (Exception ex)
            {
                if (seq != requestSeq)
                    return;
                previewError = true;
                previewText.Text = $"无法获取预计清理数量：{ex.Message}";
                dialog.IsPrimaryButtonEnabled = false;
            }
            finally
            {
                if (seq == requestSeq)
                    previewLoading = false;
            }
        }

        radioGroup.SelectionChanged += async (_, _) =>
        {
            if (radioGroup.SelectedItem is RadioButton { Tag: CompletedCleanupPreset preset })
            {
                selectedPreset = preset;
                await RefreshPreviewAsync();
            }
        };

        dialog.Opened += async (_, _) => await RefreshPreviewAsync();

        var result = await dialog.ShowAsync();
        if (result == ContentDialogResult.Primary && !previewLoading && !previewError && matchedCount > 0)
        {
            try
            {
                var summary = await ViewModel.ExecuteCompletedCleanupAsync(selectedPreset, apiClient);
                SyncAllUiFromViewModel();
                var attNote = summary.AffectedAttachmentCount > 0
                    ? $"，并同步清理 {summary.AffectedAttachmentCount} 个附件"
                    : "";
                ViewModel.StatusBannerMessage = $"已清理 {summary.DeletedCount} 条已完成待办{attNote}。";
            }
            catch (Exception ex)
            {
                ViewModel.StatusBannerMessage = $"清理已完成待办失败：{ex.Message}";
            }
        }
    }

    private async Task OpenAccountDeletionDialogAsync()
    {
        var subject = _app.Coordinator.AuthClient.CurrentSnapshot.Subject;
        if (string.IsNullOrWhiteSpace(subject))
            return;

        try
        {
            var accountClient = _app.Coordinator.CreateAccountClient();
            var pending = accountClient.BeginStepUpAuthorization();
            var callbackUri = await _app.AuthenticateAsync(pending.AuthorizationUri, pending.Redirect, pending.State);
            var stepUp = await accountClient.CompleteStepUpAuthorizationAsync(callbackUri, pending, subject);
            var status = await accountClient.GetDeletionStatusAsync(stepUp.AccessToken);

            var info = new TextBlock
            {
                Text = string.Equals(status.Status, "pending_deletion", StringComparison.OrdinalIgnoreCase)
                    ? $"账号已进入注销冷静期（计划注销时间：{status.ScheduledFor ?? "未知"}）。你可以随时撤销注销请求。"
                    : "注销账号将进入冷静期；冷静期届满后云端数据将被永久清除。此操作需完成近期身份确认。",
                TextWrapping = TextWrapping.Wrap,
            };

            var isPending = string.Equals(status.Status, "pending_deletion", StringComparison.OrdinalIgnoreCase);
            var confirmDialog = new ContentDialog
            {
                Title = "账号注销",
                Content = info,
                PrimaryButtonText = isPending ? "撤销注销请求" : "申请注销账号",
                CloseButtonText = "关闭",
                XamlRoot = RootGrid.XamlRoot,
            };

            if (await confirmDialog.ShowAsync() == ContentDialogResult.Primary)
            {
                if (isPending)
                {
                    await accountClient.CancelDeletionAsync(stepUp.AccessToken);
                    ViewModel.StatusBannerMessage = "已撤销账号注销请求。";
                }
                else
                {
                    var next = await accountClient.RequestDeletionAsync(stepUp);
                    ViewModel.StatusBannerMessage = $"已提交账号注销申请（预计生效：{next.ScheduledFor ?? "冷静期后"}）。";
                }
            }
        }
        catch (Exception ex)
        {
            ViewModel.StatusBannerMessage = $"账号注销操作未完成：{ex.Message}";
        }
    }

    private async Task ExportBackupWithPickerAsync()
    {
        var picker = new FileSavePicker
        {
            SuggestedStartLocation = PickerLocationId.DocumentsLibrary,
            SuggestedFileName = $"yunle-todo-backup-{DateTime.Now:yyyyMMdd-HHmm}",
        };
        picker.FileTypeChoices.Add("YunTodo Backup JSON", [".json"]);
        InitializeWithWindow.Initialize(picker, WindowNative.GetWindowHandle(this));

        var file = await picker.PickSaveFileAsync();
        if (file is null)
            return;

        var json = await ViewModel.ExportBackupJsonAsync();
        await Windows.Storage.FileIO.WriteTextAsync(file, json);
        ViewModel.StatusBannerMessage = $"已导出备份文件：{file.Name}";
    }

    private async Task ImportBackupWithPickerAsync()
    {
        var picker = new FileOpenPicker
        {
            SuggestedStartLocation = PickerLocationId.DocumentsLibrary,
        };
        picker.FileTypeFilter.Add(".json");
        InitializeWithWindow.Initialize(picker, WindowNative.GetWindowHandle(this));

        var file = await picker.PickSingleFileAsync();
        if (file is null)
            return;

        var raw = await Windows.Storage.FileIO.ReadTextAsync(file);
        await ViewModel.ImportBackupJsonAsync(raw);
    }

    private bool _savingForNavigation;

    private async Task<bool> PrepareNavigationAsync()
    {
        if (_savingForNavigation)
            return false;

        _savingForNavigation = true;
        var generation = _sharedNavGeneration;
        var subject = _app.Coordinator.AuthClient.CurrentSnapshot.Subject;
        var taskId = ViewModel.SelectedTask?.Id;
        var sharedId = _selectedSharedTask?.Id;
        try
        {
            if (_isSharedMode && _sharedInspectorHasUnsavedEdits)
            {
                if (!await FlushSharedAutoSaveAsync())
                    return false;
            }
            else if (!_isSharedMode && _inspectorHasUnsavedEdits && taskId is not null)
            {
                if (!await FlushPersonalTextDraftAsync(revertEmptyTitle: true, throwOnError: true))
                    return false;
            }
            return generation == _sharedNavGeneration
                && subject == _app.Coordinator.AuthClient.CurrentSnapshot.Subject
                && taskId == ViewModel.SelectedTask?.Id && sharedId == _selectedSharedTask?.Id
                && !(_isSharedMode ? _sharedInspectorHasUnsavedEdits : _inspectorHasUnsavedEdits);
        }
        catch (Exception ex)
        {
            if (taskId is not null && taskId == ViewModel.SelectedTask?.Id)
                _inspectorHasUnsavedEdits = true;
            ViewModel.StatusBannerMessage = $"保存失败：{ex.Message}";
            return false;
        }
        finally
        {
            _savingForNavigation = false;
        }
    }

    private async void OnSmartNavClick(object sender, RoutedEventArgs e)
    {
        if (sender is not FrameworkElement { Tag: string tag } || !Enum.TryParse<TodoSmartFilter>(tag, out var filter))
            return;

        if (!_isSharedMode && ViewModel.CurrentFilter == filter && ViewModel.InViewTagFilter.IsAll)
            return;

        if (!await PrepareNavigationAsync())
            return;

        RunBatchedUiAction(
            () =>
            {
                _pendingStartupSharedListId = null;
                var exitedShared = ExitSharedMode();
                ViewModel.SelectSmartFilter(filter);
                if (exitedShared)
                    AddPendingScopes(UiRefreshScope.Inspector);
            },
            ViewSwitchScopes,
            allowViewTransition: true);
        RecordCurrentViewAsLastVisited();
    }

    private async void SelectCustomListFromSidebar(string listId)
    {
        if (!_isSharedMode
            && ViewModel.CurrentFilter == TodoSmartFilter.CustomList
            && string.Equals(ViewModel.SelectedListId, listId, StringComparison.OrdinalIgnoreCase)
            && ViewModel.InViewTagFilter.IsAll)
        {
            return;
        }

        if (!await PrepareNavigationAsync())
            return;

        RunBatchedUiAction(
            () =>
            {
                _pendingStartupSharedListId = null;
                var exitedShared = ExitSharedMode();
                ViewModel.SelectCustomList(listId);
                if (exitedShared)
                    AddPendingScopes(UiRefreshScope.Inspector);
            },
            ViewSwitchScopes,
            allowViewTransition: true);
        RecordCurrentViewAsLastVisited();
    }

    private async void OnSmartAddClick(object sender, RoutedEventArgs e) =>
        await OpenSmartAddDialogAsync();

    private async void OnQuickAddSmartAddClick(object sender, RoutedEventArgs e)
    {
        var seed = QuickAddBox.Text;
        await OpenSmartAddDialogAsync(seed, () => QuickAddBox.Text = "");
    }

    private async Task OpenSmartAddDialogAsync(string initialText = "", Action? onSaved = null, string? groupTag = null)
    {
        if (_isSharedMode && !HasMatchingSharedSnapshot())
        {
            ViewModel.StatusBannerMessage = "共享清单正在加载中，请稍候再添加待办";
            return;
        }
        var start = _isSharedMode ? _activeSharedSnapshot : null;
        var expectedSubject = _app.Coordinator.AuthClient.CurrentSnapshot.Subject;
        var expectedDeploymentKey = _app.Deployment.DeploymentKey;
        var preset = groupTag ?? (_isSharedMode
            ? _sharedTagFilter.SelectedTagString
            : (ViewModel.InViewTagFilter.SelectedTagString
                ?? (ViewModel.CurrentFilter == TodoSmartFilter.Tag ? ViewModel.SelectedTagFilter : null)));
        var touchedSharedListIds = new HashSet<string>(StringComparer.Ordinal);
        var originStore = !string.IsNullOrWhiteSpace(expectedSubject)
            ? _app.GetActiveSharedListsStoreForPartition(expectedDeploymentKey, expectedSubject)
            : null;

        async Task SaveSharedTaskFromSmartAddAsync(SmartAddDraft draft, CancellationToken ct)
        {
            if (string.IsNullOrWhiteSpace(expectedSubject)
                || !IsCurrentPersonalAccount(expectedDeploymentKey, expectedSubject)
                || string.IsNullOrWhiteSpace(draft.ListId)
                || string.IsNullOrWhiteSpace(draft.Membership)
                || !_sharedLists.Any(l =>
                    string.Equals(l.Id, draft.ListId, StringComparison.Ordinal)
                    && string.Equals(l.MembershipInstanceId, draft.Membership, StringComparison.Ordinal)))
            {
                throw new InvalidOperationException("共享清单成员状态已改变，请重新选择清单");
            }

            var value = new SharedTaskValue
            {
                Title = draft.Title,
                Tags = draft.Inherited,
                Importance = draft.Important ? TodoImportance.High : TodoImportance.Normal,
                DueDateTime = draft.Date.Length == 0
                    ? null
                    : TodoJson.EncodeDueDate(DateOnly.ParseExact(draft.Date, "yyyy-MM-dd", System.Globalization.CultureInfo.InvariantCulture)),
            };

            var seq = _sharedCacheOrder.NextSequence();
            try
            {
                _ = await _app.SharedApiClient.MutateTaskAsync(
                    draft.ListId,
                    draft.MutationId,
                    draft.Id,
                    draft.Membership,
                    0,
                    value,
                    expectedSubject,
                    ct);
                touchedSharedListIds.Add(draft.ListId);
            }
            catch (SharedApiException ex) when (ex.Code == "not_a_member")
            {
                await HandleSharedMembershipRevokedAsync(
                    draft.ListId,
                    expectedDeploymentKey,
                    expectedSubject,
                    seq,
                    bannerMessage: null,
                    originStore: originStore);
                throw;
            }
            catch (SharedApiException ex) when (ex.Code == "membership_changed")
            {
                await RefreshSharedListsAsync();
                if (_isSharedMode && HasMatchingSharedSnapshot()
                    && string.Equals(_activeSharedSnapshot?.List.Id, draft.ListId, StringComparison.Ordinal))
                {
                    await LoadSharedSnapshotAsync(draft.ListId, forceRefresh: true);
                }
                throw;
            }
        }

        try
        {
            await SmartAddDialogHelper.ShowAsync(
                _app,
                ViewModel,
                RootGrid.XamlRoot,
                DispatcherQueue,
                WindowNative.GetWindowHandle(this),
                () => RunSignInFlowAsync(AuthSignInMode.Standard),
                () => _sharedLists.ToList(),
                start,
                preset,
                SaveSharedTaskFromSmartAddAsync,
                initialText,
                onSaved);
        }
        finally
        {
            if (touchedSharedListIds.Count > 0 && !string.IsNullOrWhiteSpace(expectedSubject)
                && IsCurrentPersonalAccount(expectedDeploymentKey, expectedSubject))
            {
                await RefreshSharedListsAsync();
                if (_isSharedMode
                    && !string.IsNullOrWhiteSpace(_requestedSharedListId)
                    && touchedSharedListIds.Contains(_requestedSharedListId)
                    && IsCurrentPersonalAccount(expectedDeploymentKey, expectedSubject))
                {
                    await LoadSharedSnapshotAsync(_requestedSharedListId, forceRefresh: true);
                }
            }
        }
    }

    private async void OnMyDaySuggestionsClick(object sender, RoutedEventArgs e)
    {
        var suggestions = ViewModel.GetMyDaySuggestions();
        var panel = new StackPanel { Spacing = 8 };
        if (suggestions.Count == 0)
        {
            panel.Children.Add(new TextBlock { Text = "暂无可推荐的任务，今天的安排很充实！" });
        }
        else
        {
            foreach (var item in suggestions)
            {
                var row = new Grid
                {
                    ColumnDefinitions =
                    {
                        new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) },
                        new ColumnDefinition { Width = GridLength.Auto },
                    },
                    ColumnSpacing = 8,
                };
                row.Children.Add(new TextBlock
                {
                    Text = $"{item.Title}{(string.IsNullOrEmpty(item.Subtitle) ? "" : $" · {item.Subtitle}")}",
                    TextWrapping = TextWrapping.Wrap,
                    VerticalAlignment = VerticalAlignment.Center,
                });
                var addBtn = new Button { Content = "+ 我的一天", Tag = item.Id };
                Grid.SetColumn(addBtn, 1);
                addBtn.Click += async (_, _) =>
                {
                    await ViewModel.AddTaskToMyDayAsync(item.Id);
                    addBtn.IsEnabled = false;
                    addBtn.Content = "已添加";
                };
                row.Children.Add(addBtn);
                panel.Children.Add(row);
            }
        }

        var dialog = new ContentDialog
        {
            Title = "「我的一天」建议",
            Content = new ScrollViewer { Content = panel, MaxHeight = 420 },
            CloseButtonText = "完成",
            XamlRoot = RootGrid.XamlRoot,
        };
        await dialog.ShowAsync();
    }

    private async void OnGroupListClick(object sender, RoutedEventArgs e)
    {
        if (sender is not FrameworkElement { Tag: string listId })
            return;

        var existing = ViewModel.CustomLists.FirstOrDefault(l => string.Equals(l.Id, listId, StringComparison.OrdinalIgnoreCase));
        var box = new TextBox
        {
            Header = "清单分组名称（留空则移出分组并提交 removeGroup）",
            Text = existing?.Group?.Name ?? "",
        };
        var dialog = new ContentDialog
        {
            Title = "设置清单分组",
            Content = box,
            PrimaryButtonText = "确定",
            CloseButtonText = "取消",
            DefaultButton = ContentDialogButton.Primary,
            XamlRoot = RootGrid.XamlRoot,
        };

        if (await dialog.ShowAsync() == ContentDialogResult.Primary)
        {
            var title = box.Text.Trim();
            if (string.IsNullOrEmpty(title))
            {
                await ViewModel.SetListGroupAsync(listId, null, null);
            }
            else
            {
                var matched = ViewModel.CustomLists.FirstOrDefault(l => string.Equals(l.Group?.Name, title, StringComparison.OrdinalIgnoreCase))?.Group;
                var groupId = matched?.Id ?? Guid.NewGuid().ToString("D").ToLowerInvariant();
                await ViewModel.SetListGroupAsync(listId, groupId, title);
            }
        }
    }

    private async void OnCreateListClick(object sender, RoutedEventArgs e) =>
        await CreateListFromInputAsync();

    private async void OnNewListKeyDown(object sender, KeyRoutedEventArgs e)
    {
        if (e.Key == VirtualKey.Enter)
        {
            e.Handled = true;
            await CreateListFromInputAsync();
        }
    }

    private async Task CreateListFromInputAsync()
    {
        var title = NewListBox.Text.Trim();
        if (string.IsNullOrEmpty(title))
            return;

        if (!await PrepareNavigationAsync())
            return;
        ExitSharedMode();
        NewListBox.Text = "";
        await ViewModel.CreateListAsync(title);
    }

    private async void OnRenameListClick(object sender, RoutedEventArgs e)
    {
        if (sender is not FrameworkElement { Tag: string listId })
            return;

        var existing = ViewModel.CustomLists.FirstOrDefault(l => string.Equals(l.Id, listId, StringComparison.OrdinalIgnoreCase));
        var input = new TextBox { Text = existing?.Title ?? "" };
        var dialog = new ContentDialog
        {
            Title = "重命名清单",
            Content = input,
            PrimaryButtonText = "确定",
            CloseButtonText = "取消",
            DefaultButton = ContentDialogButton.Primary,
            XamlRoot = RootGrid.XamlRoot,
        };

        if (await dialog.ShowAsync() == ContentDialogResult.Primary && !string.IsNullOrWhiteSpace(input.Text))
            await ViewModel.RenameListAsync(listId, input.Text);
    }

    private async void OnDeleteListClick(object sender, RoutedEventArgs e)
    {
        if (sender is not FrameworkElement { Tag: string listId })
            return;

        var taskCount = ViewModel.GetListTaskCount(listId);
        RadioButton? moveRadio = null;
        RadioButton? deleteRadio = null;

        object content;
        if (taskCount > 0)
        {
            var panel = new StackPanel { Spacing = 10 };
            panel.Children.Add(new TextBlock
            {
                Text = $"该清单下共有 {taskCount} 条待办（含已完成），请选择处理方式：",
                TextWrapping = TextWrapping.Wrap,
            });
            moveRadio = new RadioButton
            {
                GroupName = "DeleteListMode",
                Content = "仅删除清单（待办移至任务（收件箱））",
                IsChecked = true,
            };
            Microsoft.UI.Xaml.Automation.AutomationProperties.SetAutomationId(moveRadio, "WinDeleteListMoveRadio");
            deleteRadio = new RadioButton
            {
                GroupName = "DeleteListMode",
                Content = $"同时删除清单与这 {taskCount} 条待办（无法恢复）",
            };
            Microsoft.UI.Xaml.Automation.AutomationProperties.SetAutomationId(deleteRadio, "WinDeleteListPurgeRadio");
            panel.Children.Add(moveRadio);
            panel.Children.Add(deleteRadio);
            content = panel;
        }
        else
        {
            content = "删除操作会同步到云端，确认后无法恢复该清单。";
        }

        var dialog = new ContentDialog
        {
            Title = "删除清单",
            Content = content,
            PrimaryButtonText = "确认删除",
            CloseButtonText = "取消",
            DefaultButton = ContentDialogButton.Close,
            XamlRoot = RootGrid.XamlRoot,
        };

        var originatingScope = TagColorScope;
        if (await dialog.ShowAsync() == ContentDialogResult.Primary)
        {
            if (!string.Equals(TagColorScope, originatingScope, StringComparison.Ordinal))
                return;
            var deleteTasks = taskCount > 0 && deleteRadio?.IsChecked == true;
            await ViewModel.DeleteListAsync(listId, deleteTasks);
        }
    }

    private void RebuildPersonalListsSidebar(bool isDark)
    {
        var rows = ViewModel.Sidebar.Rows;
        var signature = new System.Text.StringBuilder().Append(ViewModel.SidebarGeneration).Append('\n');
        foreach (var row in rows)
        {
            signature.Append(row.Item.Key).Append('|').Append(row.ParentId).Append('|');
            if (row.Group is { } group)
                signature.Append(group.Name).Append('|').Append(group.IsCollapsed).Append('|')
                    .Append(group.IsCollapsed && group.OpenTaskCount > 0);
            else
                signature.Append(row.List!.Title);
            signature.Append('\n');
        }
        var nextSignature = signature.ToString();
        if (_lastSidebarDarkTheme == isDark && string.Equals(_personalListsStructureSignature, nextSignature, StringComparison.Ordinal))
        {
            foreach (var row in rows)
            {
                if (row.List is { } list)
                    UpdatePersonalListCountBlock(list);
                else if (row.Group is { IsCollapsed: true } group && _groupCollapsedCountBlocks.TryGetValue(group.GroupId, out var badge))
                    badge.Text = group.OpenTaskCount.ToString();
            }
            return;
        }

        _personalListsStructureSignature = nextSignature;
        EndSidebarDrag();
        _sidebarMarkers.Clear();
        PersonalListsContainer.Children.Clear();
        _personalListVisuals.Clear();
        _personalListCountBlocks.Clear();
        _groupCollapsedCountBlocks.Clear();
        var dropBrush = Application.Current.Resources["AccentFillColorDefaultBrush"] as Brush
            ?? TodoViewTheme.TodayBrush(isDark);
        foreach (var row in rows)
        {
            UIElement content = row.Group is { } group
                ? CreateSidebarGroupHeader(group, isDark)
                : CreateSidebarCustomListRow(row.List!, row.ParentId is not null, isDark);
            PersonalListsContainer.Children.Add(WrapSidebarRow(row, content, dropBrush));
        }
    }

    private void BindSidebarDragSource(Button button, SidebarItem item)
    {
        var generation = ViewModel.SidebarGeneration;
        Microsoft.UI.Xaml.Automation.AutomationProperties.SetAutomationId(button, $"Sidebar.{item.Key}");
        button.CanDrag = true;
        button.DragStarting += (_, args) =>
        {
            if (generation != ViewModel.SidebarGeneration)
            {
                args.Cancel = true;
                return;
            }
            _draggingTaskId = null;
            _sidebarDrag = (item, generation);
            args.Data.RequestedOperation = DataPackageOperation.Move;
            args.Data.SetData("YunTodo.SidebarItem", item.Key);
        };
        button.DropCompleted += (_, _) => EndSidebarDrag();
    }

    private void EndSidebarDrag()
    {
        _sidebarDrag = null;
        ClearSidebarMarker();
    }

    private void ClearSidebarMarker()
    {
        if (_activeSidebarMarker is { } marker)
            marker.BorderThickness = new Thickness(0);
        _activeSidebarMarker = null;
    }

    private void ScrollSidebarAtEdge(double y)
    {
        if (SidebarScroll.ScrollableHeight <= 0) return;
        const double edge = 32;
        var distance = y < edge ? y - edge : Math.Max(0, y - SidebarScroll.ActualHeight + edge);
        var now = Environment.TickCount64;
        if (distance == 0 || now - _lastSidebarScrollMs < 16) return;
        _lastSidebarScrollMs = now;
        var offset = Math.Clamp(SidebarScroll.VerticalOffset + distance * 0.3, 0, SidebarScroll.ScrollableHeight);
        SidebarScroll.ChangeView(null, offset, null, disableAnimation: true);
    }

    private void ShowSidebarMarker(SidebarItem item, SidebarEdge edge, bool indented)
    {
        if (!_sidebarMarkers.TryGetValue(item, out var marker)) return;
        if (_activeSidebarMarker != marker) ClearSidebarMarker();
        _activeSidebarMarker = marker;
        marker.Margin = new Thickness(indented ? 16 : 0, 0, 0, 0);
        marker.CornerRadius = new CornerRadius(edge == SidebarEdge.Inside ? 6 : 0);
        marker.BorderThickness = edge switch
        {
            SidebarEdge.Before => new Thickness(0, 2, 0, 0),
            SidebarEdge.After => new Thickness(0, 0, 0, 2),
            _ => new Thickness(1),
        };
    }

    private Grid WrapSidebarRow(SidebarRow row, UIElement content, Brush dropBrush)
    {
        // Include the gap in the target. The overlay never changes the measured height of the row.
        var wrapper = new Grid { Background = TodoViewTheme.TransparentBrush, AllowDrop = true };
        var marker = new Border { BorderBrush = dropBrush, IsHitTestVisible = false };
        _sidebarMarkers[row.Item] = marker;
        wrapper.Children.Add(new Border { Padding = new Thickness(0, 1, 0, 1), Child = content });
        wrapper.Children.Add(marker);

        SidebarDrop? Resolve(DragEventArgs args) =>
            _sidebarDrag is { } drag && drag.Generation == ViewModel.SidebarGeneration
                ? ViewModel.Sidebar.Drop(drag.Item, row.Item, args.GetPosition(wrapper).Y / Math.Max(1, wrapper.ActualHeight))
                : null;
        wrapper.DragOver += (_, args) =>
        {
            if (_draggingTaskId is string taskId && row.List is { } list)
            {
                args.Handled = true;
                var task = ViewModel.GetAllTasksSnapshot().FirstOrDefault(t => string.Equals(t.Id, taskId, StringComparison.OrdinalIgnoreCase));
                if (task is null || string.Equals(task.ListId, list.Id, StringComparison.OrdinalIgnoreCase)) return;
                args.AcceptedOperation = DataPackageOperation.Move;
                args.DragUIOverride.Caption = $"移动到「{list.Title}」";
                ShowSidebarMarker(row.Item, SidebarEdge.Inside, row.ParentId is not null);
                return;
            }
            if (_sidebarDrag is null) return;
            args.Handled = true;
            ScrollSidebarAtEdge(args.GetPosition(SidebarScroll).Y);
            if (Resolve(args) is not { } drop)
            {
                args.AcceptedOperation = DataPackageOperation.None;
                ClearSidebarMarker();
                return;
            }
            args.AcceptedOperation = DataPackageOperation.Move;
            args.DragUIOverride.Caption = drop.Edge == SidebarEdge.Inside
                ? $"移入「{row.Group!.Name}」"
                : drop.Target.GroupId is null ? "在分组外插入" : "在分组内插入";
            ShowSidebarMarker(drop.Marker, drop.Edge, drop.Edge != SidebarEdge.Inside && drop.Target.GroupId is not null);
        };
        wrapper.DragLeave += (_, _) => ClearSidebarMarker();
        wrapper.Drop += async (_, args) =>
        {
            ClearSidebarMarker();
            if (_draggingTaskId is string taskId && row.List is { } list)
            {
                args.Handled = true;
                _draggingTaskId = null;
                await MovePersonalTaskToListWithUndoAsync(taskId, list.Id);
                return;
            }
            if (_sidebarDrag is not { } drag) return;
            args.Handled = true;
            var drop = Resolve(args);
            EndSidebarDrag();
            if (drop is not null)
                await ViewModel.MoveSidebarItemAsync(drag.Item, drop.Target, drag.Generation);
        };
        return wrapper;
    }

    private Grid CreateSidebarGroupHeader(TodoListGroupBucket bucket, bool isDark)
    {
        var groupId = bucket.GroupId;
        var headerGrid = new Grid
        {
            ColumnDefinitions =
            {
                new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) },
                new ColumnDefinition { Width = GridLength.Auto },
            },
            ColumnSpacing = 2,
        };

        var toggleBtn = new Button
        {
            HorizontalAlignment = HorizontalAlignment.Stretch,
            HorizontalContentAlignment = HorizontalAlignment.Stretch,
            Background = TodoViewTheme.TransparentBrush,
            BorderThickness = new Thickness(0),
            CornerRadius = new CornerRadius(6),
            Padding = new Thickness(6, 5, 6, 5),
        };
        var toggleContent = new Grid
        {
            ColumnDefinitions =
            {
                new ColumnDefinition { Width = GridLength.Auto },
                new ColumnDefinition { Width = GridLength.Auto },
                new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) },
                new ColumnDefinition { Width = GridLength.Auto },
            },
            ColumnSpacing = 6,
        };
        var chevron = new FontIcon
        {
            Glyph = bucket.IsCollapsed ? "\uE76C" : "\uE70D",
            FontSize = 10,
            Foreground = TodoViewTheme.MutedBrush(isDark),
            VerticalAlignment = VerticalAlignment.Center,
        };
        var folderIcon = new FontIcon
        {
            Glyph = "\uE8B7",
            FontSize = 13,
            Foreground = TodoViewTheme.FolderIconBrush(isDark),
            VerticalAlignment = VerticalAlignment.Center,
        };
        var groupTitle = new TextBlock
        {
            Text = bucket.Name,
            FontWeight = FontWeights.Medium,
            TextTrimming = TextTrimming.CharacterEllipsis,
            VerticalAlignment = VerticalAlignment.Center,
        };
        Grid.SetColumn(chevron, 0);
        Grid.SetColumn(folderIcon, 1);
        Grid.SetColumn(groupTitle, 2);
        toggleContent.Children.Add(chevron);
        toggleContent.Children.Add(folderIcon);
        toggleContent.Children.Add(groupTitle);

        if (bucket.IsCollapsed && bucket.OpenTaskCount > 0)
        {
            var countBadge = new TextBlock
            {
                Text = bucket.OpenTaskCount.ToString(),
                Style = Application.Current.Resources["CaptionTextBlockStyle"] as Style,
                Foreground = TodoViewTheme.MutedBrush(isDark),
                VerticalAlignment = VerticalAlignment.Center,
            };
            Grid.SetColumn(countBadge, 3);
            toggleContent.Children.Add(countBadge);
            _groupCollapsedCountBlocks[groupId] = countBadge;
        }

        toggleBtn.Content = toggleContent;
        BindSidebarDragSource(toggleBtn, SidebarItem.Group(groupId));
        toggleBtn.Click += async (_, _) => await ViewModel.ToggleListGroupCollapsedAsync(groupId);

        headerGrid.RightTapped += (_, args) =>
        {
            args.Handled = true;
            ShowGroupContextMenu(headerGrid, groupId, args.GetPosition(headerGrid));
        };

        var moreBtn = new Button
        {
            Style = Application.Current.Resources["SubtleIconButtonStyle"] as Style,
            Width = 26,
            Height = 26,
            Content = new FontIcon { Glyph = "\uE712", FontSize = 11 },
        };
        moreBtn.Click += (_, _) => ShowGroupContextMenu(moreBtn, groupId, position: null);
        ToolTipService.SetToolTip(moreBtn, "分组操作");

        Grid.SetColumn(toggleBtn, 0);
        Grid.SetColumn(moreBtn, 1);
        headerGrid.Children.Add(toggleBtn);
        headerGrid.Children.Add(moreBtn);
        return headerGrid;
    }

    private void UpdatePersonalListCountBlock(TodoListItem list)
    {
        if (!_personalListCountBlocks.TryGetValue(list.Id, out var countBlock))
            return;

        var show = list.ActiveTaskCount > 0;
        countBlock.Text = show ? list.ActiveTaskCountText : "";
        countBlock.Visibility = show ? Visibility.Visible : Visibility.Collapsed;
    }

    private void ShowGroupContextMenu(FrameworkElement anchor, string groupId, Windows.Foundation.Point? position)
    {
        var bucket = ViewModel.Sidebar.Groups.FirstOrDefault(b =>
            string.Equals(b.GroupId, groupId, StringComparison.OrdinalIgnoreCase));
        if (bucket is null) return;
        var flyout = CreateGroupMenuFlyout(bucket);
        if (position.HasValue)
            flyout.ShowAt(anchor, position.Value);
        else
            flyout.ShowAt(anchor);
    }

    private void ShowListContextMenu(FrameworkElement anchor, string listId, Windows.Foundation.Point? position)
    {
        var flyout = CreateListMenuFlyout(listId);
        if (position.HasValue)
            flyout.ShowAt(anchor, position.Value);
        else
            flyout.ShowAt(anchor);
    }

    private void AddSidebarMoveActions(MenuFlyout flyout, SidebarItem item)
    {
        var sidebar = ViewModel.Sidebar;
        var generation = ViewModel.SidebarGeneration;
        MenuFlyoutItem MoveAction(string title, SidebarTarget target)
        {
            var action = new MenuFlyoutItem { Text = title };
            action.Click += async (_, _) => await ViewModel.MoveSidebarItemAsync(item, target, generation);
            return action;
        }

        var kind = item.IsGroup ? "分组" : "清单";
        if (sidebar.Step(item, -1) is { } up)
            flyout.Items.Add(MoveAction($"上移{kind}", up));
        if (sidebar.Step(item, 1) is { } down)
            flyout.Items.Add(MoveAction($"下移{kind}", down));
        if (!item.IsGroup && sidebar.Groups.Count > 0)
        {
            if (sidebar.Rows.FirstOrDefault(row => row.Item == item)?.ParentId is { } parent
                && sidebar.AfterGroup(parent) is { } outside)
                flyout.Items.Add(MoveAction("移出分组", outside));
            var before = new MenuFlyoutSubItem { Text = "移到分组上方" };
            foreach (var group in sidebar.Groups)
                before.Items.Add(MoveAction(group.Name, new SidebarTarget(null, SidebarItem.Group(group.GroupId))));
            flyout.Items.Add(before);
        }
        if (flyout.Items.Count > 0)
            flyout.Items.Add(new MenuFlyoutSeparator());
    }

    private MenuFlyout CreateGroupMenuFlyout(TodoListGroupBucket bucket)
    {
        var flyout = new MenuFlyout();
        AddSidebarMoveActions(flyout, SidebarItem.Group(bucket.GroupId));

        var renameItem = new MenuFlyoutItem { Text = "重命名分组", Icon = new FontIcon { Glyph = "\uE70F" } };
        renameItem.Click += async (_, _) => await OnRenameGroupAsync(bucket);
        flyout.Items.Add(renameItem);

        var ungroupItem = new MenuFlyoutItem { Text = "解散分组", Icon = new FontIcon { Glyph = "\uE894" } };
        ungroupItem.Click += async (_, _) => await OnUngroupAsync(bucket);
        flyout.Items.Add(ungroupItem);

        return flyout;
    }

    private MenuFlyout CreateListMenuFlyout(string listId)
    {
        var flyout = new MenuFlyout();

        AddSidebarMoveActions(flyout, SidebarItem.List(listId));

        var addExistingItem = new MenuFlyoutItem { Text = "添加已有待办…", Tag = listId, Icon = new FontIcon { Glyph = "\uE710" } };
        addExistingItem.Click += async (_, _) => await ShowAddExistingTasksDialogAsync(listId);
        flyout.Items.Add(addExistingItem);

        var groupItem = new MenuFlyoutItem { Text = "设置分组", Tag = listId, Icon = new FontIcon { Glyph = "\uE8B7" } };
        groupItem.Click += OnGroupListClick;
        flyout.Items.Add(groupItem);

        var renameItem = new MenuFlyoutItem { Text = "重命名清单", Tag = listId, Icon = new FontIcon { Glyph = "\uE70F" } };
        renameItem.Click += OnRenameListClick;
        flyout.Items.Add(renameItem);

        flyout.Items.Add(new MenuFlyoutSeparator());

        var deleteItem = new MenuFlyoutItem { Text = "删除清单", Tag = listId, Icon = new FontIcon { Glyph = "\uE74D" } };
        deleteItem.Click += OnDeleteListClick;
        flyout.Items.Add(deleteItem);

        return flyout;
    }

    private UIElement CreateSidebarCustomListRow(TodoListItem list, bool indented, bool isDark)
    {
        var isSelected = !_isSharedMode
            && ViewModel.CurrentFilter == TodoSmartFilter.CustomList
            && string.Equals(ViewModel.SelectedListId, list.Id, StringComparison.OrdinalIgnoreCase);

        var accent = TodoViewTheme.GetCustomListColor(list.Id, isDark);
        var accentBrush = TodoViewTheme.Brush(accent);
        var rowBackground = isSelected
            ? TodoViewTheme.Brush(TodoViewTheme.WithAlpha(accent, isDark ? (byte)38 : (byte)24))
            : TodoViewTheme.TransparentBrush;
        var listId = list.Id;

        var container = new Border
        {
            CornerRadius = new CornerRadius(6),
            Background = rowBackground,
            BorderThickness = new Thickness(0),
            Margin = indented ? new Thickness(16, 0, 0, 0) : new Thickness(0),
        };
        container.RightTapped += (_, args) =>
        {
            args.Handled = true;
            ShowListContextMenu(container, listId, args.GetPosition(container));
        };

        var grid = new Grid
        {
            ColumnDefinitions =
            {
                new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) },
                new ColumnDefinition { Width = GridLength.Auto },
            },
            ColumnSpacing = 2,
        };

        var selectBtn = new Button
        {
            HorizontalAlignment = HorizontalAlignment.Stretch,
            HorizontalContentAlignment = HorizontalAlignment.Stretch,
            Background = TodoViewTheme.TransparentBrush,
            BorderThickness = new Thickness(0),
            CornerRadius = new CornerRadius(6),
            Padding = new Thickness(6, 6, 6, 6),
        };
        var labelGrid = new Grid
        {
            ColumnDefinitions =
            {
                new ColumnDefinition { Width = GridLength.Auto },
                new ColumnDefinition { Width = GridLength.Auto },
                new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) },
                new ColumnDefinition { Width = GridLength.Auto },
            },
            ColumnSpacing = 8,
        };

        var indicator = new Border
        {
            Width = 3,
            Height = 16,
            CornerRadius = new CornerRadius(1.5),
            Background = accentBrush,
            Visibility = isSelected ? Visibility.Visible : Visibility.Collapsed,
            VerticalAlignment = VerticalAlignment.Center,
        };
        var icon = new FontIcon
        {
            Glyph = "\uE8FD",
            FontSize = 14,
            Foreground = accentBrush,
            VerticalAlignment = VerticalAlignment.Center,
        };
        var titleBlock = new TextBlock
        {
            Text = list.Title,
            FontWeight = isSelected ? FontWeights.SemiBold : FontWeights.Normal,
            VerticalAlignment = VerticalAlignment.Center,
            TextTrimming = TextTrimming.CharacterEllipsis,
        };
        var countBlock = new TextBlock
        {
            Text = list.ActiveTaskCount > 0 ? list.ActiveTaskCountText : "",
            Style = Application.Current.Resources["CaptionTextBlockStyle"] as Style,
            Foreground = TodoViewTheme.MutedBrush(isDark),
            VerticalAlignment = VerticalAlignment.Center,
            Visibility = list.ActiveTaskCount > 0 ? Visibility.Visible : Visibility.Collapsed,
        };

        Grid.SetColumn(indicator, 0);
        Grid.SetColumn(icon, 1);
        Grid.SetColumn(titleBlock, 2);
        Grid.SetColumn(countBlock, 3);
        labelGrid.Children.Add(indicator);
        labelGrid.Children.Add(icon);
        labelGrid.Children.Add(titleBlock);
        labelGrid.Children.Add(countBlock);

        selectBtn.Content = labelGrid;
        BindSidebarDragSource(selectBtn, SidebarItem.List(listId));
        selectBtn.Click += (_, _) => SelectCustomListFromSidebar(listId);

        var moreBtn = new Button
        {
            Style = Application.Current.Resources["SubtleIconButtonStyle"] as Style,
            Width = 26,
            Height = 26,
            Content = new FontIcon { Glyph = "\uE712", FontSize = 11, Foreground = TodoViewTheme.MutedBrush(isDark) },
        };
        moreBtn.Click += (_, _) => ShowListContextMenu(moreBtn, listId, position: null);
        ToolTipService.SetToolTip(moreBtn, "清单操作");

        Grid.SetColumn(selectBtn, 0);
        Grid.SetColumn(moreBtn, 1);
        grid.Children.Add(selectBtn);
        grid.Children.Add(moreBtn);

        container.Child = grid;
        _personalListCountBlocks[listId] = countBlock;
        _personalListVisuals[listId] = new SidebarNavVisual(
            $"list:{listId}",
            container,
            indicator,
            titleBlock,
            accent);
        return container;
    }

    private void RebuildTagsSidebar(bool isDark)
    {
        var nextSignature = string.Join('\n', ViewModel.Tags);
        if (_lastSidebarDarkTheme == isDark
            && string.Equals(_tagsStructureSignature, nextSignature, StringComparison.Ordinal)
            && _tagCountBlocks.Count == ViewModel.Tags.Count)
        {
            foreach (var tag in ViewModel.Tags)
            {
                if (_tagCountBlocks.TryGetValue(tag, out var block))
                {
                    var count = ViewModel.GetTagActiveCount(tag);
                    block.Text = count > 0 ? count.ToString() : "";
                    block.Visibility = count > 0 ? Visibility.Visible : Visibility.Collapsed;
                }
            }
            return;
        }

        _tagsStructureSignature = nextSignature;
        TagsContainer.Children.Clear();
        _tagVisuals.Clear();
        _tagCountBlocks.Clear();
        foreach (var tag in ViewModel.Tags)
        {
            var isSelected = !_isSharedMode
                && ViewModel.CurrentFilter == TodoSmartFilter.Tag
                && string.Equals(ViewModel.SelectedTagFilter, tag, StringComparison.OrdinalIgnoreCase);

            var color = TodoViewTheme.GetTagColor(tag, isDark);
            var brush = TodoViewTheme.Brush(color);
            var rowBg = isSelected
                ? TodoViewTheme.Brush(TodoViewTheme.WithAlpha(color, isDark ? (byte)38 : (byte)24))
                : TodoViewTheme.TransparentBrush;

            var rowGrid = new Grid
            {
                ColumnDefinitions =
                {
                    new ColumnDefinition { Width = GridLength.Auto },
                    new ColumnDefinition { Width = GridLength.Auto },
                    new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) },
                    new ColumnDefinition { Width = GridLength.Auto },
                },
                ColumnSpacing = 8,
            };

            var indicator = new Border
            {
                Width = 3,
                Height = 16,
                CornerRadius = new CornerRadius(1.5),
                Background = brush,
                Visibility = isSelected ? Visibility.Visible : Visibility.Collapsed,
                VerticalAlignment = VerticalAlignment.Center,
            };
            var icon = new FontIcon
            {
                Glyph = "\uE8EC",
                FontSize = 14,
                Foreground = brush,
                VerticalAlignment = VerticalAlignment.Center,
            };
            var label = new TextBlock
            {
                Text = $"#{tag}",
                FontWeight = isSelected ? FontWeights.SemiBold : FontWeights.Normal,
                TextTrimming = TextTrimming.CharacterEllipsis,
                VerticalAlignment = VerticalAlignment.Center,
            };
            var count = ViewModel.GetTagActiveCount(tag);
            var countBlock = new TextBlock
            {
                Text = count > 0 ? count.ToString() : "",
                Style = Application.Current.Resources["CaptionTextBlockStyle"] as Style,
                Foreground = TodoViewTheme.MutedBrush(isDark),
                Visibility = count > 0 ? Visibility.Visible : Visibility.Collapsed,
                VerticalAlignment = VerticalAlignment.Center,
            };

            Grid.SetColumn(indicator, 0);
            Grid.SetColumn(icon, 1);
            Grid.SetColumn(label, 2);
            Grid.SetColumn(countBlock, 3);
            rowGrid.Children.Add(indicator);
            rowGrid.Children.Add(icon);
            rowGrid.Children.Add(label);
            rowGrid.Children.Add(countBlock);

            var tagCopy = tag;
            var btn = new Button
            {
                Style = Application.Current.Resources["NavItemButtonStyle"] as Style,
                Content = rowGrid,
            };
            btn.Click += async (_, _) =>
            {
                if (!_isSharedMode
                    && ViewModel.CurrentFilter == TodoSmartFilter.Tag
                    && string.Equals(ViewModel.SelectedTagFilter, tagCopy, StringComparison.OrdinalIgnoreCase)
                    && ViewModel.InViewTagFilter.IsAll)
                {
                    return;
                }

                if (!await PrepareNavigationAsync())
                    return;

                RunBatchedUiAction(
                    () =>
                    {
                        _pendingStartupSharedListId = null;
                        var exitedShared = ExitSharedMode();
                        ViewModel.SelectTagFilter(tagCopy);
                        if (exitedShared)
                            AddPendingScopes(UiRefreshScope.Inspector);
                    },
                    ViewSwitchScopes,
                    allowViewTransition: true);
                RecordCurrentViewAsLastVisited();
            };

            var rowBorder = new Border
            {
                CornerRadius = new CornerRadius(6),
                Background = rowBg,
                Child = btn,
            };
            _tagCountBlocks[tagCopy] = countBlock;
            _tagVisuals[tagCopy] = new SidebarNavVisual(
                $"tag:{tagCopy}",
                rowBorder,
                indicator,
                label,
                color);
            TagsContainer.Children.Add(rowBorder);
        }
    }

    private void RebuildSharedListsSidebar(bool isDark)
    {
        var sigBuilder = new System.Text.StringBuilder();
        foreach (var s in _sharedLists)
            sigBuilder.Append(s.Id).Append('|').Append(s.Title).Append('|').Append(s.SubtitleText).Append('\n');
        var nextSignature = sigBuilder.ToString();

        if (_lastSidebarDarkTheme == isDark && string.Equals(_sharedListsStructureSignature, nextSignature, StringComparison.Ordinal))
            return;

        _sharedListsStructureSignature = nextSignature;
        SharedListsContainer.Children.Clear();
        _sharedListVisuals.Clear();
        var collabColor = TodoViewTheme.GetSharedListColor(isDark);
        var collabBrush = TodoViewTheme.Brush(collabColor);
        var activeSharedId = _requestedSharedListId ?? _activeSharedListIdForFilter ?? _activeSharedSnapshot?.List.Id;

        foreach (var shared in _sharedLists)
        {
            var isSelected = _isSharedMode && string.Equals(activeSharedId, shared.Id, StringComparison.OrdinalIgnoreCase);
            var rowBg = isSelected
                ? TodoViewTheme.Brush(TodoViewTheme.WithAlpha(collabColor, isDark ? (byte)38 : (byte)24))
                : TodoViewTheme.TransparentBrush;

            var rowGrid = new Grid
            {
                ColumnDefinitions =
                {
                    new ColumnDefinition { Width = GridLength.Auto },
                    new ColumnDefinition { Width = GridLength.Auto },
                    new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) },
                },
                ColumnSpacing = 8,
            };

            var indicator = new Border
            {
                Width = 3,
                Height = 20,
                CornerRadius = new CornerRadius(1.5),
                Background = collabBrush,
                Visibility = isSelected ? Visibility.Visible : Visibility.Collapsed,
                VerticalAlignment = VerticalAlignment.Center,
            };
            var icon = new FontIcon
            {
                Glyph = "\uE716",
                FontSize = 15,
                Foreground = collabBrush,
                VerticalAlignment = VerticalAlignment.Center,
            };
            var textStack = new StackPanel { Spacing = 1, VerticalAlignment = VerticalAlignment.Center };
            var titleBlock = new TextBlock
            {
                Text = shared.Title,
                FontWeight = isSelected ? FontWeights.SemiBold : FontWeights.Normal,
                TextTrimming = TextTrimming.CharacterEllipsis,
            };
            textStack.Children.Add(titleBlock);
            textStack.Children.Add(new TextBlock
            {
                Text = shared.SubtitleText,
                Style = Application.Current.Resources["CaptionTextBlockStyle"] as Style,
                Foreground = TodoViewTheme.MutedBrush(isDark),
                TextTrimming = TextTrimming.CharacterEllipsis,
            });

            Grid.SetColumn(indicator, 0);
            Grid.SetColumn(icon, 1);
            Grid.SetColumn(textStack, 2);
            rowGrid.Children.Add(indicator);
            rowGrid.Children.Add(icon);
            rowGrid.Children.Add(textStack);

            var sharedId = shared.Id;
            var btn = new Button
            {
                Style = Application.Current.Resources["NavItemButtonStyle"] as Style,
                Padding = new Thickness(6, 7, 10, 7),
                Content = rowGrid,
            };
            btn.Click += async (_, _) =>
            {
                if (_isSharedMode
                    && string.Equals(_requestedSharedListId, sharedId, StringComparison.Ordinal)
                    && _sharedTagFilter.IsAll
                    && (HasMatchingSharedSnapshot() || _isSharedListLoading))
                {
                    return;
                }

                if (!await PrepareNavigationAsync())
                    return;

                _pendingStartupSharedListId = null;
                await OpenSharedListAsync(sharedId, recordAsLastVisited: true);
            };

            var rowBorder = new Border
            {
                CornerRadius = new CornerRadius(6),
                Background = rowBg,
                Child = btn,
            };
            _sharedListVisuals[sharedId] = new SidebarNavVisual(
                $"shared:{sharedId}",
                rowBorder,
                indicator,
                titleBlock,
                collabColor);
            SharedListsContainer.Children.Add(rowBorder);
        }
    }

    private async Task OnRenameGroupAsync(TodoListGroupBucket bucket)
    {
        var input = new TextBox { Text = bucket.Name };
        var dialog = new ContentDialog
        {
            Title = "重命名分组",
            Content = input,
            PrimaryButtonText = "保存",
            CloseButtonText = "取消",
            DefaultButton = ContentDialogButton.Primary,
            XamlRoot = RootGrid.XamlRoot,
        };

        if (await dialog.ShowAsync() == ContentDialogResult.Primary && !string.IsNullOrWhiteSpace(input.Text))
            await ViewModel.RenameListGroupAsync(bucket.GroupId, input.Text);
    }

    private async Task OnUngroupAsync(TodoListGroupBucket bucket)
    {
        var dialog = new ContentDialog
        {
            Title = $"解散分组「{bucket.Name}」？",
            Content = "解散分组不会删除清单与待办，组内清单将恢复为未分组。",
            PrimaryButtonText = "解散分组",
            CloseButtonText = "取消",
            XamlRoot = RootGrid.XamlRoot,
        };

        if (await dialog.ShowAsync() == ContentDialogResult.Primary)
            await ViewModel.UngroupListsAsync(bucket.GroupId);
    }

    private async void OnMigrateGuestClick(object sender, RoutedEventArgs e) =>
        await ViewModel.MigrateGuestDataAsync();

    private void OnQuickAddTextChanged(object sender, TextChangedEventArgs e) =>
        RebuildQuickAddAutocomplete(IsDarkTheme);

    private async void OnQuickAddClick(object sender, RoutedEventArgs e) =>
        await SubmitQuickAddAsync();

    private async void OnQuickAddKeyDown(object sender, KeyRoutedEventArgs e)
    {
        if (e.Key == VirtualKey.Enter)
        {
            e.Handled = true;
            await SubmitQuickAddAsync();
        }
    }

    private async Task SubmitQuickAddAsync()
    {
        var title = QuickAddBox.Text.Trim();
        if (string.IsNullOrEmpty(title))
            return;

        if (_isSharedMode)
        {
            if (!HasMatchingSharedSnapshot())
            {
                ViewModel.StatusBannerMessage = "共享清单正在加载中，请稍候再添加待办";
                return;
            }
            QuickAddBox.Text = "";
            await CreateSharedTaskAsync(title);
            return;
        }

        QuickAddBox.Text = "";
        await ViewModel.QuickAddTaskAsync(title);
    }

    private async void OnTaskRowToggleCompletedClick(object sender, RoutedEventArgs e)
    {
        if (sender is not FrameworkElement { Tag: string taskId })
            return;

        if (_isSharedMode)
            await ToggleSharedTaskCompletedAsync(taskId);
        else
            await ViewModel.ToggleTaskCompletedAsync(taskId);
    }

    private async void OnTaskRowToggleImportantClick(object sender, RoutedEventArgs e)
    {
        if (sender is not FrameworkElement { Tag: string taskId })
            return;

        if (_isSharedMode)
            await ToggleSharedTaskImportantAsync(taskId);
        else
            await ViewModel.ToggleTaskImportantAsync(taskId);
    }

    private void OnTaskRowRightTapped(object sender, RightTappedRoutedEventArgs e)
    {
        if (sender is not FrameworkElement element)
            return;

        if (element.DataContext is TaskRowViewModel row)
        {
            if (row.PersonalTask is { } personalTask)
                ShowPersonalTaskContextMenu(element, personalTask, e.GetPosition(element));
            else if (row.SharedTask is { } sharedTask)
                ShowSharedTaskContextMenu(element, sharedTask, e.GetPosition(element));
            e.Handled = true;
        }
        else if (element.DataContext is TodoTaskItem personalDirect)
        {
            ShowPersonalTaskContextMenu(element, personalDirect, e.GetPosition(element));
            e.Handled = true;
        }
        else if (element.DataContext is SharedTaskRecord sharedDirect)
        {
            ShowSharedTaskContextMenu(element, sharedDirect, e.GetPosition(element));
            e.Handled = true;
        }
    }

    private void OnTaskSelectionChanged(object sender, SelectionChangedEventArgs e)
    {
        if (_suppressTaskSelectionEvents)
            return;

        if (sender is ListView lv && lv.SelectedItem is TaskRowViewModel { PersonalTask: { } selected } rowVm)
        {
            if (_isMultiSelectMode)
            {
                _suppressTaskSelectionEvents = true;
                try
                {
                    lv.SelectedItem = null;
                }
                finally
                {
                    _suppressTaskSelectionEvents = false;
                }
                if (!_selectedTaskIds.Add(selected.Id))
                    _selectedTaskIds.Remove(selected.Id);
                rowVm.SetMultiSelectState(true, _selectedTaskIds.Contains(selected.Id), _currentTheme.AccentBrush, IsDarkTheme);
                SyncMultiSelectBarUi();
                return;
            }

            var isDark = IsDarkTheme;
            _suppressTaskSelectionEvents = true;
            try
            {
                if (!ReferenceEquals(lv, ActiveTasksView))
                    ActiveTasksView.SelectedItem = null;
                if (!ReferenceEquals(lv, CompletedTasksView))
                    CompletedTasksView.SelectedItem = null;
                if (!ReferenceEquals(lv, PersonalGroupedCompletedTasksView))
                    PersonalGroupedCompletedTasksView.SelectedItem = null;
            }
            finally
            {
                _suppressTaskSelectionEvents = false;
            }

            ClearSelectedGroupedCard(isDark);

            if (!ReferenceEquals(_selectedPersonalRow, rowVm))
            {
                _selectedPersonalRow?.SetSelected(false, _currentTheme.AccentBrush, isDark);
                rowVm.SetSelected(true, _currentTheme.AccentBrush, isDark);
                _selectedPersonalRow = rowVm;
            }

            if (_inspectorHasUnsavedEdits
                && _inspectorLoadedTaskId is not null
                && !string.Equals(_inspectorLoadedTaskId, selected.Id, StringComparison.OrdinalIgnoreCase))
            {
                _ = FlushPersonalTextDraftAsync(revertEmptyTitle: true);
            }
            RunBatchedUiAction(() => ViewModel.SelectTask(selected), UiRefreshScope.Inspector);
        }
    }

    private async void OnInspectorToggleCompleteClick(object sender, RoutedEventArgs e)
    {
        if (ViewModel.SelectedTask is { } task)
            await ViewModel.ToggleTaskCompletedAsync(task.Id);
    }

    private async void OnInspectorToggleMyDayClick(object sender, RoutedEventArgs e) =>
        await ViewModel.ToggleSelectedTaskMyDayAsync();

    private async void OnInspectorToggleImportantClick(object sender, RoutedEventArgs e)
    {
        if (ViewModel.SelectedTask is { } task)
            await ViewModel.ToggleTaskImportantAsync(task.Id);
    }

    private async void OnInspectorDueDateChanged(CalendarDatePicker sender, CalendarDatePickerDateChangedEventArgs args)
    {
        if (_suppressInspectorEvents)
            return;

        ViewModel.DraftDueDate = args.NewDate;
        await SaveInspectorDraftFieldsAsync();
    }

    private async void OnDueTodayClick(object sender, RoutedEventArgs e)
    {
        ViewModel.DraftDueDate = new DateTimeOffset(DateTime.Today);
        await SaveInspectorDraftFieldsAsync();
    }

    private async void OnDueTomorrowClick(object sender, RoutedEventArgs e)
    {
        ViewModel.DraftDueDate = new DateTimeOffset(DateTime.Today.AddDays(1));
        await SaveInspectorDraftFieldsAsync();
    }

    private async void OnDueClearClick(object sender, RoutedEventArgs e)
    {
        ViewModel.DraftDueDate = null;
        await SaveInspectorDraftFieldsAsync();
    }

    private async void OnInspectorReminderToggled(object sender, RoutedEventArgs e)
    {
        if (_suppressInspectorEvents)
            return;

        ViewModel.DraftReminderEnabled = InspectorReminderToggle.IsOn;
        if (!InspectorReminderToggle.IsOn)
            ViewModel.DraftAdditionalReminders.Clear();
        InspectorReminderPickers.Visibility = InspectorReminderToggle.IsOn ? Visibility.Visible : Visibility.Collapsed;
        RebuildInspectorAdditionalRemindersUi();
        await SaveInspectorDraftFieldsAsync();
    }

    private async void OnInspectorReminderDateChanged(CalendarDatePicker sender, CalendarDatePickerDateChangedEventArgs args)
    {
        if (_suppressInspectorEvents)
            return;

        ViewModel.DraftReminderDate = args.NewDate;
        await SaveInspectorDraftFieldsAsync();
    }

    private async void OnInspectorReminderTimeChanged(object? sender, TimePickerValueChangedEventArgs e)
    {
        if (_suppressInspectorEvents)
            return;

        ViewModel.DraftReminderTime = e.NewTime;
        await SaveInspectorDraftFieldsAsync();
    }

    private async void OnReminderInOneHourClick(object sender, RoutedEventArgs e)
    {
        var target = DateTime.Now.AddHours(1);
        ViewModel.DraftReminderEnabled = true;
        ViewModel.DraftReminderDate = new DateTimeOffset(target.Date);
        ViewModel.DraftReminderTime = target.TimeOfDay;
        RebuildInspectorAdditionalRemindersUi();
        await SaveInspectorDraftFieldsAsync();
    }

    private async void OnReminderTomorrowMorningClick(object sender, RoutedEventArgs e)
    {
        ViewModel.DraftReminderEnabled = true;
        ViewModel.DraftReminderDate = new DateTimeOffset(DateTime.Today.AddDays(1));
        ViewModel.DraftReminderTime = new TimeSpan(9, 0, 0);
        RebuildInspectorAdditionalRemindersUi();
        await SaveInspectorDraftFieldsAsync();
    }

    private void RebuildInspectorAdditionalRemindersUi()
    {
        InspectorAdditionalRemindersPanel.Children.Clear();
        foreach (var entry in ViewModel.DraftAdditionalReminders)
        {
            var labelText = TodoReminderSelection.TryParseReminderUtc(entry.AsDateTime(), out var fireUtc)
                ? fireUtc.ToLocalTime().ToString("yyyy/M/d HH:mm")
                : entry.DateTime;
            var row = new Grid { ColumnSpacing = 6 };
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            var textBlock = new TextBlock
            {
                Text = labelText,
                VerticalAlignment = VerticalAlignment.Center,
            };
            Grid.SetColumn(textBlock, 0);
            row.Children.Add(textBlock);
            var remId = entry.Id;
            var removeBtn = new Button
            {
                Content = "删除",
                Padding = new Thickness(8, 2, 8, 2),
                CornerRadius = new CornerRadius(8),
            };
            removeBtn.Click += async (_, _) =>
            {
                if (ViewModel.RemoveDraftAdditionalReminder(remId))
                {
                    RebuildInspectorAdditionalRemindersUi();
                    await SaveInspectorDraftFieldsAsync();
                }
            };
            Grid.SetColumn(removeBtn, 1);
            row.Children.Add(removeBtn);
            InspectorAdditionalRemindersPanel.Children.Add(row);
        }
        var total = (ViewModel.DraftReminderEnabled ? 1 : 0) + ViewModel.DraftAdditionalReminders.Count;
        InspectorAddReminderButton.IsEnabled = total < TodoReminderEntry.MaxPerTask;
        InspectorAddReminderButton.Content = total < TodoReminderEntry.MaxPerTask
            ? $"添加附加提醒（{total}/{TodoReminderEntry.MaxPerTask}）"
            : $"最多 {TodoReminderEntry.MaxPerTask} 个提醒";
    }

    private async void OnAddAdditionalReminderClick(object sender, RoutedEventArgs e)
    {
        var total = (ViewModel.DraftReminderEnabled ? 1 : 0) + ViewModel.DraftAdditionalReminders.Count;
        if (total >= TodoReminderEntry.MaxPerTask)
            return;

        var defaultTarget = DateTime.Now.AddHours(2);
        var datePicker = new CalendarDatePicker
        {
            Header = "提醒日期",
            Date = new DateTimeOffset(defaultTarget.Date),
            HorizontalAlignment = HorizontalAlignment.Stretch,
        };
        var timePicker = new TimePicker
        {
            Header = "提醒时间",
            Time = defaultTarget.TimeOfDay,
            HorizontalAlignment = HorizontalAlignment.Stretch,
        };
        var panel = new StackPanel { Spacing = 8 };
        panel.Children.Add(datePicker);
        panel.Children.Add(timePicker);
        var dialog = new ContentDialog
        {
            XamlRoot = Content.XamlRoot,
            Title = "添加提醒",
            Content = panel,
            PrimaryButtonText = "添加",
            CloseButtonText = "取消",
            DefaultButton = ContentDialogButton.Primary,
        };
        var result = await dialog.ShowAsync();
        if (result != ContentDialogResult.Primary || !datePicker.Date.HasValue)
            return;

        var localDt = DateTime.SpecifyKind(datePicker.Date.Value.Date.Add(timePicker.Time), DateTimeKind.Local);
        if (ViewModel.AddDraftAdditionalReminder(new DateTimeOffset(localDt)))
        {
            RebuildInspectorAdditionalRemindersUi();
            await SaveInspectorDraftFieldsAsync();
        }
    }

    private async void OnInspectorRecurrenceChanged(object sender, SelectionChangedEventArgs e)
    {
        if (_suppressInspectorEvents)
            return;

        if (InspectorRecurrenceCombo.SelectedItem is ComboBoxItem { Tag: string tag }
            && Enum.TryParse<TodoRecurrencePreset>(tag, out var preset))
        {
            ViewModel.DraftRecurrencePreset = preset;
            await SaveInspectorDraftFieldsAsync();
        }
    }

    private async void OnInspectorListChanged(object sender, SelectionChangedEventArgs e)
    {
        if (_suppressInspectorEvents)
            return;

        if (InspectorMoveListCombo.SelectedItem is ComboBoxItem item)
        {
            var id = item.Tag as string;
            ViewModel.DraftListId = string.IsNullOrWhiteSpace(id) ? null : id;
            await SaveInspectorDraftFieldsAsync();
        }
    }

    private async void OnAddChecklistStepClick(object sender, RoutedEventArgs e) =>
        await AddChecklistStepFromInputAsync();

    private async void OnNewStepKeyDown(object sender, KeyRoutedEventArgs e)
    {
        if (e.Key == VirtualKey.Enter)
        {
            e.Handled = true;
            await AddChecklistStepFromInputAsync();
        }
    }

    private async Task AddChecklistStepFromInputAsync()
    {
        var text = NewStepBox.Text.Trim();
        if (string.IsNullOrEmpty(text))
            return;

        NewStepBox.Text = "";
        await ViewModel.AddChecklistStepAsync(text);
    }

    private async void OnToggleChecklistStepClick(object sender, RoutedEventArgs e)
    {
        if (sender is FrameworkElement { Tag: string stepId })
            await ViewModel.ToggleChecklistStepAsync(stepId);
    }

    private async void OnRemoveChecklistStepClick(object sender, RoutedEventArgs e)
    {
        var idx = ResolveChecklistItemIndex(ChecklistView, sender, ViewModel.SelectedChecklistItems);
        if (idx >= 0)
            await ViewModel.RemoveChecklistStepAtAsync(idx);
        else if (sender is FrameworkElement { Tag: string stepId })
            await ViewModel.RemoveChecklistStepAsync(stepId);
    }

    private async void OnChecklistDragItemsCompleted(ListViewBase sender, DragItemsCompletedEventArgs args)
    {
        if (args.DropResult == DataPackageOperation.None)
            return;
        await ViewModel.CommitChecklistOrderAsync();
    }

    private static int ResolveChecklistItemIndex(
        ListView listView,
        object sender,
        ObservableCollection<TodoChecklistItem> items)
    {
        if (sender is DependencyObject start)
        {
            var current = start;
            while (current is not null)
            {
                if (current is ListViewItem container)
                {
                    var containerIndex = listView.IndexFromContainer(container);
                    if (containerIndex >= 0 && containerIndex < items.Count)
                        return containerIndex;
                    break;
                }
                current = VisualTreeHelper.GetParent(current);
            }
        }
        if (sender is FrameworkElement { DataContext: TodoChecklistItem item })
        {
            for (var i = 0; i < items.Count; i++)
            {
                if (ReferenceEquals(items[i], item))
                    return i;
            }
        }
        return -1;
    }

    private sealed class ActiveChecklistStepDraft
    {
        public required bool IsShared { get; init; }
        public required TodoPartitionKey Partition { get; init; }
        public string? ListId { get; init; }
        public string? MembershipInstanceId { get; init; }
        public required string TaskId { get; init; }
        public required int Index { get; init; }
        public string? StepId { get; init; }
        public required bool WasUniqueId { get; init; }
        public required string OriginalDisplayName { get; init; }
        public required int Occurrence { get; init; }
        public required string CurrentText { get; set; }
        public bool IsDirty { get; set; }
        public bool IsComposing { get; set; }
        public bool TerminalActionHandled { get; set; }
        public required TextBox EditorBox { get; init; }
    }

    private ActiveChecklistStepDraft? _activeChecklistStepDraft;
    private Task<bool>? _activeChecklistStepRenameTask;
    private Grid? _hoveredChecklistStepGrid;

    private bool HasActiveSharedStepDraft => _activeChecklistStepDraft is { IsShared: true, IsDirty: true };

    private static FrameworkElement? FindStepRowActionsPanel(DependencyObject? element)
    {
        var current = element;
        while (current is not null)
        {
            if (current is Grid grid)
            {
                foreach (var child in grid.Children)
                {
                    if (child is FrameworkElement actions && string.Equals(actions.Tag as string, "StepRowActions", StringComparison.Ordinal))
                        return actions;
                }
            }
            current = VisualTreeHelper.GetParent(current);
        }
        return null;
    }

    private static void SetStepRowActionsVisibility(FrameworkElement? rowElement, bool visible)
    {
        if (FindStepRowActionsPanel(rowElement) is { } panel)
            panel.Visibility = visible ? Visibility.Visible : Visibility.Collapsed;
    }

    private void RestoreHoverActionsIfStillHovered(TextBox box)
    {
        if (_hoveredChecklistStepGrid is { } grid
            && ReferenceEquals(VisualTreeHelper.GetParent(box), grid))
        {
            SetStepRowActionsVisibility(grid, true);
        }
    }

    private void OnChecklistStepRowPointerEntered(object sender, PointerRoutedEventArgs e)
    {
        if (sender is Grid grid)
        {
            _hoveredChecklistStepGrid = grid;
            var isFocusedRow = _activeChecklistStepDraft is { EditorBox: var box }
                && ReferenceEquals(VisualTreeHelper.GetParent(box), grid);
            SetStepRowActionsVisibility(grid, !isFocusedRow);
        }
    }

    private void OnChecklistStepRowPointerExited(object sender, PointerRoutedEventArgs e)
    {
        if (sender is Grid grid)
        {
            if (ReferenceEquals(_hoveredChecklistStepGrid, grid))
                _hoveredChecklistStepGrid = null;
            SetStepRowActionsVisibility(grid, false);
        }
    }

    private static int ComputeChecklistOccurrence(
        ObservableCollection<TodoChecklistItem> items,
        int index,
        string? rawId,
        string displayName)
    {
        var occurrence = 0;
        if (!string.IsNullOrEmpty(rawId))
        {
            for (var i = 0; i < index; i++)
            {
                if (string.Equals(items[i].Id, rawId, StringComparison.Ordinal))
                    occurrence++;
            }
            return occurrence;
        }
        for (var i = 0; i < index; i++)
        {
            if (string.IsNullOrEmpty(items[i].Id)
                && string.Equals(items[i].DisplayName, displayName, StringComparison.Ordinal))
            {
                occurrence++;
            }
        }
        return occurrence;
    }

    private void BeginChecklistStepEdit(
        bool isShared,
        ListView listView,
        ObservableCollection<TodoChecklistItem> items,
        TextBox box)
    {
        var idx = ResolveChecklistItemIndex(listView, box, items);
        if (idx < 0 || idx >= items.Count)
            return;
        var taskId = isShared ? _selectedSharedTask?.Id : ViewModel.SelectedTask?.Id;
        if (string.IsNullOrWhiteSpace(taskId))
            return;

        if (_activeChecklistStepDraft is { } prev && !ReferenceEquals(prev.EditorBox, box) && prev.IsDirty && !prev.TerminalActionHandled)
        {
            prev.TerminalActionHandled = true;
            _ = CommitActiveChecklistStepDraftAsync();
        }

        var item = items[idx];
        var rawId = string.IsNullOrEmpty(item.Id) ? null : item.Id;
        var wasUniqueId = rawId is not null
            && items.Count(x => string.Equals(x.Id, rawId, StringComparison.Ordinal)) == 1;
        _activeChecklistStepDraft = new ActiveChecklistStepDraft
        {
            IsShared = isShared,
            Partition = ViewModel.ActivePartition,
            ListId = isShared ? _activeSharedSnapshot?.List.Id : null,
            MembershipInstanceId = isShared ? _activeSharedSnapshot?.List.MembershipInstanceId : null,
            TaskId = taskId,
            Index = idx,
            StepId = rawId,
            WasUniqueId = wasUniqueId,
            OriginalDisplayName = item.DisplayName,
            Occurrence = ComputeChecklistOccurrence(items, idx, rawId, item.DisplayName),
            CurrentText = box.Text,
            IsDirty = false,
            IsComposing = false,
            TerminalActionHandled = false,
            EditorBox = box,
        };
        SetStepRowActionsVisibility(box, false);
    }

    private void OnChecklistStepTextGotFocus(object sender, RoutedEventArgs e)
    {
        if (sender is TextBox box)
            BeginChecklistStepEdit(isShared: false, ChecklistView, ViewModel.SelectedChecklistItems, box);
    }

    private void OnSharedChecklistStepTextGotFocus(object sender, RoutedEventArgs e)
    {
        if (sender is TextBox box)
            BeginChecklistStepEdit(isShared: true, SharedChecklistView, _sharedChecklistItems, box);
    }

    private void OnChecklistStepTextChanged(object sender, TextChangedEventArgs e)
    {
        if (sender is TextBox box
            && _activeChecklistStepDraft is { } draft
            && ReferenceEquals(draft.EditorBox, box))
        {
            draft.CurrentText = box.Text;
            draft.IsDirty = true;
        }
    }

    private void OnSharedChecklistStepTextChanged(object sender, TextChangedEventArgs e)
    {
        if (sender is TextBox box
            && _activeChecklistStepDraft is { } draft
            && ReferenceEquals(draft.EditorBox, box))
        {
            draft.CurrentText = box.Text;
            draft.IsDirty = true;
        }
    }

    private void OnChecklistStepTextCompositionStarted(TextBox sender, TextCompositionStartedEventArgs args)
    {
        if (_activeChecklistStepDraft is { } draft && ReferenceEquals(draft.EditorBox, sender))
            draft.IsComposing = true;
    }

    private void OnChecklistStepTextCompositionEnded(TextBox sender, TextCompositionEndedEventArgs args)
    {
        if (_activeChecklistStepDraft is { } draft && ReferenceEquals(draft.EditorBox, sender))
            draft.IsComposing = false;
    }

    private void HandleChecklistStepKeyDown(
        ListView listView,
        TextBox box,
        KeyRoutedEventArgs e)
    {
        if (_activeChecklistStepDraft is not { } draft || !ReferenceEquals(draft.EditorBox, box))
            return;
        if (draft.IsComposing)
            return;

        if (e.Key == VirtualKey.Escape)
        {
            e.Handled = true;
            draft.TerminalActionHandled = true;
            draft.IsDirty = false;
            box.Text = draft.OriginalDisplayName;
            _activeChecklistStepDraft = null;
            RestoreHoverActionsIfStillHovered(box);
            listView.Focus(FocusState.Programmatic);
        }
        else if (e.Key == VirtualKey.Enter)
        {
            e.Handled = true;
            draft.TerminalActionHandled = true;
            _ = CommitActiveChecklistStepDraftAsync();
            RestoreHoverActionsIfStillHovered(box);
            listView.Focus(FocusState.Programmatic);
        }
    }

    private void HandleChecklistStepLostFocus(TextBox box)
    {
        if (_activeChecklistStepDraft is not { } draft || !ReferenceEquals(draft.EditorBox, box))
            return;
        if (draft.TerminalActionHandled)
        {
            _activeChecklistStepDraft = null;
            RestoreHoverActionsIfStillHovered(box);
            return;
        }
        draft.TerminalActionHandled = true;
        _ = CommitActiveChecklistStepDraftAsync();
        RestoreHoverActionsIfStillHovered(box);
    }

    private void ApplyPendingSharedStepDraftForFlush()
    {
        if (_activeChecklistStepDraft is not { IsShared: true, IsDirty: true } draft)
            return;
        _activeChecklistStepDraft = null;
        var trimmed = draft.CurrentText.Trim();
        if (string.IsNullOrEmpty(trimmed))
        {
            if (draft.EditorBox.IsLoaded)
                draft.EditorBox.Text = draft.OriginalDisplayName;
            return;
        }
        var codePoints = TodoRepository.CountCodePoints(trimmed);
        if (codePoints > TodoRepository.MaxChecklistStepLength)
        {
            SharedInspectorAutoSaveStatusText.Text = $"子步骤最多 {TodoRepository.MaxChecklistStepLength} 个字符（当前 {codePoints}）";
            return;
        }
        if (string.Equals(trimmed, draft.OriginalDisplayName, StringComparison.Ordinal))
            return;
        if (!string.Equals(_activeSharedSnapshot?.List.Id, draft.ListId, StringComparison.Ordinal)
            || !string.Equals(_activeSharedSnapshot?.List.MembershipInstanceId, draft.MembershipInstanceId, StringComparison.Ordinal)
            || !string.Equals(_selectedSharedTask?.Id, draft.TaskId, StringComparison.Ordinal))
        {
            return;
        }
        var targetIdx = -1;
        if (!string.IsNullOrEmpty(draft.StepId))
        {
            for (var i = 0; i < _sharedChecklistItems.Count; i++)
            {
                if (string.Equals(_sharedChecklistItems[i].Id, draft.StepId, StringComparison.Ordinal))
                {
                    targetIdx = i;
                    break;
                }
            }
        }
        else if (draft.Index >= 0 && draft.Index < _sharedChecklistItems.Count)
        {
            targetIdx = draft.Index;
        }
        if (targetIdx < 0)
            return;
        _sharedChecklistItems[targetIdx] = _sharedChecklistItems[targetIdx] with { DisplayName = trimmed };
        MarkSharedInspectorDraftDirty(bypassSuppression: true);
    }

    private Task<bool> CommitActiveChecklistStepDraftAsync()
    {
        var draft = _activeChecklistStepDraft;
        _activeChecklistStepDraft = null;
        if (draft is null || !draft.IsDirty)
            return Task.FromResult(true);

        var trimmed = draft.CurrentText.Trim();
        if (string.IsNullOrEmpty(trimmed))
        {
            if (draft.EditorBox.IsLoaded)
                draft.EditorBox.Text = draft.OriginalDisplayName;
            return Task.FromResult(true);
        }
        var codePoints = TodoRepository.CountCodePoints(trimmed);
        if (codePoints > TodoRepository.MaxChecklistStepLength)
        {
            var message = $"子步骤最多 {TodoRepository.MaxChecklistStepLength} 个字符（当前 {codePoints}）";
            if (draft.IsShared)
                SharedInspectorAutoSaveStatusText.Text = message;
            else
                ViewModel.StatusBannerMessage = message;
            return Task.FromResult(false);
        }
        if (string.Equals(trimmed, draft.OriginalDisplayName, StringComparison.Ordinal))
        {
            if (draft.EditorBox.IsLoaded && !string.Equals(draft.EditorBox.Text, trimmed, StringComparison.Ordinal))
                draft.EditorBox.Text = trimmed;
            return Task.FromResult(true);
        }

        if (draft.IsShared)
        {
            if (!string.Equals(_activeSharedSnapshot?.List.Id, draft.ListId, StringComparison.Ordinal)
                || !string.Equals(_activeSharedSnapshot?.List.MembershipInstanceId, draft.MembershipInstanceId, StringComparison.Ordinal)
                || !string.Equals(_selectedSharedTask?.Id, draft.TaskId, StringComparison.Ordinal))
            {
                return Task.FromResult(false);
            }
            var targetIdx = -1;
            if (!string.IsNullOrEmpty(draft.StepId))
            {
                for (var i = 0; i < _sharedChecklistItems.Count; i++)
                {
                    if (string.Equals(_sharedChecklistItems[i].Id, draft.StepId, StringComparison.Ordinal))
                    {
                        targetIdx = i;
                        break;
                    }
                }
            }
            else if (draft.Index >= 0 && draft.Index < _sharedChecklistItems.Count)
            {
                targetIdx = draft.Index;
            }
            if (targetIdx < 0)
                return Task.FromResult(false);
            CommitSharedChecklistStepRename(targetIdx, trimmed);
            return Task.FromResult(true);
        }

        var previous = _activeChecklistStepRenameTask;
        async Task<bool> RunPersonalRenameAsync()
        {
            if (previous is not null)
            {
                try
                {
                    await previous;
                }
                catch
                {
                    // Continue with newer rename attempt.
                }
            }
            try
            {
                return await ViewModel.RenameChecklistStepAsync(
                    draft.TaskId,
                    draft.Index,
                    draft.StepId,
                    draft.OriginalDisplayName,
                    draft.Occurrence,
                    trimmed,
                    expectedPartition: draft.Partition,
                    wasUniqueId: draft.WasUniqueId);
            }
            catch (Exception ex)
            {
                ViewModel.StatusBannerMessage = $"保存子步骤失败：{ex.Message}";
                return false;
            }
        }

        var nextTask = RunPersonalRenameAsync();
        _activeChecklistStepRenameTask = nextTask;
        return nextTask;
    }

    private void OnChecklistStepTextKeyDown(object sender, KeyRoutedEventArgs e)
    {
        if (sender is TextBox box)
            HandleChecklistStepKeyDown(ChecklistView, box, e);
    }

    private void OnChecklistStepTextLostFocus(object sender, RoutedEventArgs e)
    {
        if (sender is TextBox box)
            HandleChecklistStepLostFocus(box);
    }

    private void OnSharedChecklistStepTextKeyDown(object sender, KeyRoutedEventArgs e)
    {
        if (sender is TextBox box)
            HandleChecklistStepKeyDown(SharedChecklistView, box, e);
    }

    private void OnSharedChecklistStepTextLostFocus(object sender, RoutedEventArgs e)
    {
        if (sender is TextBox box)
            HandleChecklistStepLostFocus(box);
    }

    private void CommitSharedChecklistStepRename(int idx, string trimmed)
    {
        if (idx < 0 || idx >= _sharedChecklistItems.Count)
            return;
        _sharedChecklistItems[idx] = _sharedChecklistItems[idx] with { DisplayName = trimmed };
        MarkSharedInspectorDraftDirty();
        RequestSharedAutoSave(immediate: true);
    }

    private async void OnMoveChecklistStepUpClick(object sender, RoutedEventArgs e)
    {
        var idx = ResolveChecklistItemIndex(ChecklistView, sender, ViewModel.SelectedChecklistItems);
        if (idx > 0)
            await ViewModel.MoveChecklistStepAsync(idx, idx - 1);
    }

    private async void OnMoveChecklistStepDownClick(object sender, RoutedEventArgs e)
    {
        var idx = ResolveChecklistItemIndex(ChecklistView, sender, ViewModel.SelectedChecklistItems);
        if (idx >= 0 && idx < ViewModel.SelectedChecklistItems.Count - 1)
            await ViewModel.MoveChecklistStepAsync(idx, idx + 1);
    }

    private void OnAddSharedChecklistStepClick(object sender, RoutedEventArgs e) =>
        AddSharedChecklistStepFromInput();

    private void OnSharedNewStepKeyDown(object sender, KeyRoutedEventArgs e)
    {
        if (e.Key == VirtualKey.Enter)
        {
            e.Handled = true;
            AddSharedChecklistStepFromInput();
        }
    }

    private void AddSharedChecklistStepFromInput()
    {
        var text = SharedNewStepBox.Text.Trim();
        if (string.IsNullOrEmpty(text))
            return;

        SharedNewStepBox.Text = "";
        _sharedChecklistItems.Add(new TodoChecklistItem
        {
            Id = Guid.NewGuid().ToString("D").ToLowerInvariant(),
            DisplayName = text,
            IsChecked = false,
        });
        MarkSharedInspectorDraftDirty();
        RequestSharedAutoSave(immediate: true);
    }

    private void OnToggleSharedChecklistStepClick(object sender, RoutedEventArgs e)
    {
        var idx = ResolveChecklistItemIndex(SharedChecklistView, sender, _sharedChecklistItems);
        if (idx < 0 || idx >= _sharedChecklistItems.Count)
            return;
        _sharedChecklistItems[idx] = _sharedChecklistItems[idx] with
        {
            IsChecked = !_sharedChecklistItems[idx].IsChecked,
        };
        MarkSharedInspectorDraftDirty();
        RequestSharedAutoSave(immediate: true);
    }

    private void OnRemoveSharedChecklistStepClick(object sender, RoutedEventArgs e)
    {
        var idx = ResolveChecklistItemIndex(SharedChecklistView, sender, _sharedChecklistItems);
        if (idx < 0 || idx >= _sharedChecklistItems.Count)
            return;
        _sharedChecklistItems.RemoveAt(idx);
        MarkSharedInspectorDraftDirty();
        RequestSharedAutoSave(immediate: true);
    }

    private void OnMoveSharedChecklistStepUpClick(object sender, RoutedEventArgs e)
    {
        var idx = ResolveChecklistItemIndex(SharedChecklistView, sender, _sharedChecklistItems);
        if (idx <= 0)
            return;
        var moved = _sharedChecklistItems[idx];
        _sharedChecklistItems.RemoveAt(idx);
        _sharedChecklistItems.Insert(idx - 1, moved);
        MarkSharedInspectorDraftDirty();
        RequestSharedAutoSave(immediate: true);
    }

    private void OnMoveSharedChecklistStepDownClick(object sender, RoutedEventArgs e)
    {
        var idx = ResolveChecklistItemIndex(SharedChecklistView, sender, _sharedChecklistItems);
        if (idx < 0 || idx >= _sharedChecklistItems.Count - 1)
            return;
        var moved = _sharedChecklistItems[idx];
        _sharedChecklistItems.RemoveAt(idx);
        _sharedChecklistItems.Insert(idx + 1, moved);
        MarkSharedInspectorDraftDirty();
        RequestSharedAutoSave(immediate: true);
    }

    private void OnSharedChecklistDragItemsCompleted(ListViewBase sender, DragItemsCompletedEventArgs args)
    {
        if (args.DropResult == DataPackageOperation.None)
            return;
        if (SharedChecklistHelper.HasOrderOrContentChanged(_selectedSharedTask?.Value?.ChecklistItems, _sharedChecklistItems))
        {
            MarkSharedInspectorDraftDirty();
            RequestSharedAutoSave(immediate: true);
        }
    }

    private async void OnUploadAttachmentClick(object sender, RoutedEventArgs e)
    {
        var deploymentKey = _app.Deployment.DeploymentKey;
        var subject = _app.Coordinator.AuthClient.CurrentSnapshot.Subject;
        if (ViewModel.SelectedTask is not { } task || string.IsNullOrWhiteSpace(subject))
            return;

        var picker = new FileOpenPicker
        {
            SuggestedStartLocation = PickerLocationId.PicturesLibrary,
        };
        picker.FileTypeFilter.Add(".png");
        picker.FileTypeFilter.Add(".jpg");
        picker.FileTypeFilter.Add(".jpeg");
        picker.FileTypeFilter.Add(".webp");
        picker.FileTypeFilter.Add(".gif");
        picker.FileTypeFilter.Add(".heic");
        InitializeWithWindow.Initialize(picker, WindowNative.GetWindowHandle(this));

        var file = await picker.PickSingleFileAsync();
        if (file is null || !IsCurrentPersonalAccount(deploymentKey, subject))
            return;

        try
        {
            var (result, bytes) = await _app.AttachmentClient.UploadImageFileAsync(task.Id, file.Path, subject);
            if (!IsCurrentPersonalAccount(deploymentKey, subject))
                return;

            Directory.CreateDirectory(_app.AttachmentCacheRoot);
            var ext = System.IO.Path.GetExtension(result.Attachment.Name);
            await File.WriteAllBytesAsync(System.IO.Path.Combine(_app.AttachmentCacheRoot, $"{result.Attachment.Id}{ext}"), bytes);
            if (!IsCurrentPersonalAccount(deploymentKey, subject))
                return;

            await ViewModel.ApplyAttachmentServerRecordAsync(result.Record);
            if (IsCurrentPersonalAccount(deploymentKey, subject))
                ViewModel.StatusBannerMessage = $"已上传附件：{result.Attachment.Name}";
        }
        catch (Exception ex)
        {
            if (IsCurrentPersonalAccount(deploymentKey, subject))
                ViewModel.StatusBannerMessage = $"上传图片失败：{ex.Message}";
        }
    }

    private bool IsCurrentPersonalAccount(string deploymentKey, string? subject) =>
        !_isDetached
        && string.Equals(_app.Deployment.DeploymentKey, deploymentKey, StringComparison.Ordinal)
        && string.Equals(_app.Coordinator.AuthClient.CurrentSnapshot.Subject, subject, StringComparison.Ordinal);

    private async void OnPreviewAttachmentClick(object sender, RoutedEventArgs e)
    {
        var deploymentKey = _app.Deployment.DeploymentKey;
        var subject = _app.Coordinator.AuthClient.CurrentSnapshot.Subject;
        if (sender is not FrameworkElement { Tag: string attachmentId } || string.IsNullOrWhiteSpace(subject))
            return;

        var attachment = ViewModel.SelectedAttachments.FirstOrDefault(a => string.Equals(a.Id, attachmentId, StringComparison.OrdinalIgnoreCase));
        try
        {
            var dl = await _app.AttachmentClient.GetDownloadUrlAsync(attachmentId, subject);
            if (!IsCurrentPersonalAccount(deploymentKey, subject))
                return;

            var bytes = await _app.AttachmentClient.DownloadBytesAsync(dl.DownloadUrl);
            if (!IsCurrentPersonalAccount(deploymentKey, subject))
                return;

            Directory.CreateDirectory(_app.AttachmentCacheRoot);
            var ext = System.IO.Path.GetExtension(attachment?.Name ?? ".img");
            if (string.IsNullOrEmpty(ext))
                ext = $".{YunTodo.Core.Sync.TodoAttachmentImageInspector.ExtensionForContentType(attachment?.ContentType ?? "image/png")}";
            var cachePath = System.IO.Path.Combine(_app.AttachmentCacheRoot, $"{attachmentId}{ext}");
            await File.WriteAllBytesAsync(cachePath, bytes);
            if (!IsCurrentPersonalAccount(deploymentKey, subject))
                return;

            var storageFile = await Windows.Storage.StorageFile.GetFileFromPathAsync(cachePath);
            if (!IsCurrentPersonalAccount(deploymentKey, subject))
                return;

            await Launcher.LaunchFileAsync(storageFile);
        }
        catch (Exception ex)
        {
            if (IsCurrentPersonalAccount(deploymentKey, subject))
                ViewModel.StatusBannerMessage = $"下载附件失败：{ex.Message}";
        }
    }

    private async void OnDeleteAttachmentClick(object sender, RoutedEventArgs e)
    {
        var deploymentKey = _app.Deployment.DeploymentKey;
        var subject = _app.Coordinator.AuthClient.CurrentSnapshot.Subject;
        if (sender is not FrameworkElement { Tag: string attachmentId }
            || ViewModel.SelectedTask is not { } task
            || string.IsNullOrWhiteSpace(subject))
        {
            return;
        }

        try
        {
            var result = await _app.AttachmentClient.DeleteAttachmentAsync(task.Id, attachmentId, subject);
            if (!IsCurrentPersonalAccount(deploymentKey, subject))
                return;

            await ViewModel.ApplyAttachmentServerRecordAsync(result.Record);
        }
        catch (Exception ex)
        {
            if (IsCurrentPersonalAccount(deploymentKey, subject))
                ViewModel.StatusBannerMessage = $"删除附件失败：{ex.Message}";
        }
    }

    private static string RecoverablePersonalDraftKey(string scope, string taskId) =>
        $"{scope}\0{taskId.ToLowerInvariant()}";

    private static string RecoverableSharedDraftKey(
        string deploymentKey,
        string subject,
        string listId,
        string membershipInstanceId,
        string taskId) =>
        $"{deploymentKey}\0{subject}\0{listId}\0{membershipInstanceId}\0{taskId}";

    private void ClearRecoverableSharedDraftsForList(string deploymentKey, string subject, string listId)
    {
        var prefix = $"{deploymentKey}\0{subject}\0{listId}\0";
        foreach (var key in _failedSharedDraftsByKey.Keys.Where(k => k.StartsWith(prefix, StringComparison.Ordinal)).ToList())
            _failedSharedDraftsByKey.Remove(key);
    }

    private RecoverableSharedDraft? TryGetRecoverableSharedDraft(
        string deploymentKey,
        string subject,
        string listId,
        string membershipInstanceId,
        string taskId)
    {
        var key = RecoverableSharedDraftKey(deploymentKey, subject, listId, membershipInstanceId, taskId);
        if (!_failedSharedDraftsByKey.TryGetValue(key, out var draft))
            return null;
        if (!string.Equals(draft.MembershipInstanceId, membershipInstanceId, StringComparison.Ordinal))
        {
            _failedSharedDraftsByKey.Remove(key);
            return null;
        }
        return draft;
    }

    private QueuedSharedDraftSave? FindLatestInFlightOrQueuedSharedSave(
        string deploymentKey,
        string subject,
        string listId,
        string membershipInstanceId,
        string taskId)
    {
        var pending = _pendingSharedSaves.LastOrDefault(item =>
            string.Equals(item.DeploymentKey, deploymentKey, StringComparison.Ordinal)
            && string.Equals(item.Subject, subject, StringComparison.Ordinal)
            && string.Equals(item.ListId, listId, StringComparison.Ordinal)
            && string.Equals(item.MembershipInstanceId, membershipInstanceId, StringComparison.Ordinal)
            && string.Equals(item.TaskId, taskId, StringComparison.Ordinal));
        if (pending is not null)
            return pending;
        if (_activeSharedSaveEntry is { } active
            && string.Equals(active.DeploymentKey, deploymentKey, StringComparison.Ordinal)
            && string.Equals(active.Subject, subject, StringComparison.Ordinal)
            && string.Equals(active.ListId, listId, StringComparison.Ordinal)
            && string.Equals(active.MembershipInstanceId, membershipInstanceId, StringComparison.Ordinal)
            && string.Equals(active.TaskId, taskId, StringComparison.Ordinal))
        {
            return active;
        }
        return null;
    }

    private void PopulateSharedInspectorFields(SharedTaskValue? value, SharedListSnapshot snapshot)
    {
        var nextTitle = value?.Title ?? "";
        if (!string.Equals(SharedInspectorTitleBox.Text, nextTitle, StringComparison.Ordinal))
            SharedInspectorTitleBox.Text = nextTitle;
        var nextNote = value?.Body?.Content ?? "";
        if (!string.Equals(SharedNoteBox.Text, nextNote, StringComparison.Ordinal))
            SharedNoteBox.Text = nextNote;
        var nextTags = value?.Tags is { Count: > 0 } t ? string.Join(", ", t) : "";
        if (!string.Equals(SharedTagsBox.Text, nextTags, StringComparison.Ordinal))
            SharedTagsBox.Text = nextTags;
        SharedDuePicker.Date = value?.DueDate is { } due
            ? new DateTimeOffset(due.ToDateTime(TimeOnly.MinValue))
            : null;
        SyncInspectorOptions(SharedAssigneeCombo, _inspectorAssignees, "未分配负责人", value?.AssigneeUid,
            snapshot.Members.Select(m => (m.Uid, string.IsNullOrWhiteSpace(m.DisplayName) ? m.Uid : m.DisplayName)),
            StringComparison.Ordinal);
        _sharedChecklistItems.Clear();
        if (value?.ChecklistItems is { Count: > 0 } sharedSteps)
        {
            foreach (var step in sharedSteps)
                _sharedChecklistItems.Add(step);
        }
    }

    private void PreserveConflictedSharedDraftIfVisible()
    {
        if (SharedInspectorConflictBanner.Visibility != Visibility.Visible
            || !HasMatchingSharedSnapshot()
            || _selectedSharedTask?.Value is not { } current
            || _app.Coordinator.AuthClient.CurrentSnapshot.Subject is not { } subject)
        {
            return;
        }
        var built = BuildSharedDraftValue(current);
        if (built is null)
            return;
        var listId = _activeSharedSnapshot!.List.Id;
        var membershipInstanceId = _activeSharedSnapshot.List.MembershipInstanceId;
        var deploymentKey = _app.Deployment.DeploymentKey;
        var taskId = _selectedSharedTask.Id;
        var expectedVersion = _sharedDraftBaseVersion ?? _selectedSharedTask.Version;
        var key = RecoverableSharedDraftKey(deploymentKey, subject, listId, membershipInstanceId, taskId);
        _failedSharedDraftsByKey[key] = new RecoverableSharedDraft(
            deploymentKey,
            subject,
            listId,
            membershipInstanceId,
            taskId,
            expectedVersion,
            built,
            _sharedDraftStatusDirty,
            _sharedDraftImportanceDirty,
            IsConflict: true,
            ConflictMessage: SharedInspectorConflictText.Text);
    }

    private Task<bool> FlushPersonalTextDraftAsync(bool revertEmptyTitle, bool throwOnError = false)
    {
        if (_activeChecklistStepDraft is { IsShared: false, IsDirty: true })
            _ = CommitActiveChecklistStepDraftAsync();
        _personalDraftAutoSaveTimer?.Stop();
        var taskId = _inspectorLoadedTaskId;
        if (string.IsNullOrWhiteSpace(taskId) || !_inspectorHasUnsavedEdits)
            return _activePersonalFlushTask ?? Task.FromResult(true);

        var scope = TagColorScope;
        var expectedPartition = ViewModel.ActivePartition;
        var revision = _personalDraftRevision;
        var rawTitle = InspectorTitleBox.Text;
        var noteText = InspectorNoteBox.Text;
        var tagsText = InspectorTagsBox.Text;
        string? titleToSave = string.IsNullOrWhiteSpace(rawTitle) ? null : rawTitle.Trim();

        if (titleToSave is null && revertEmptyTitle && ViewModel.SelectedTask is { } selected
            && string.Equals(selected.Id, taskId, StringComparison.OrdinalIgnoreCase))
        {
            _suppressInspectorEvents = true;
            try
            {
                InspectorTitleBox.Text = selected.Title;
            }
            finally
            {
                _suppressInspectorEvents = false;
            }
        }

        if (string.Equals(_inspectorLoadedTaskId, taskId, StringComparison.OrdinalIgnoreCase))
        {
            InspectorRetryBtn.Visibility = Visibility.Collapsed;
            InspectorAutoSaveStatusText.Text = "正在保存…";
        }

        var previous = _activePersonalFlushTask;
        async Task<bool> RunAsync()
        {
            if (previous is not null)
            {
                try
                {
                    await previous;
                }
                catch
                {
                    // Ignore previous flush error so newer edits still attempt to save.
                }
            }
            if (_isDetached
                || !string.Equals(TagColorScope, scope, StringComparison.Ordinal)
                || ViewModel.ActivePartition != expectedPartition)
            {
                return false;
            }

            try
            {
                var saved = await ViewModel.SaveTaskTextDraftAsync(
                    taskId,
                    title: titleToSave,
                    note: noteText,
                    tagsText: tagsText,
                    expectedPartition: expectedPartition);
                if (!saved
                    || _isDetached
                    || !string.Equals(TagColorScope, scope, StringComparison.Ordinal)
                    || ViewModel.ActivePartition != expectedPartition)
                {
                    return false;
                }

                _failedPersonalDraftsByKey.Remove(RecoverablePersonalDraftKey(scope, taskId));
                if (string.Equals(_inspectorLoadedTaskId, taskId, StringComparison.OrdinalIgnoreCase)
                    && _personalDraftRevision == revision)
                {
                    _inspectorHasUnsavedEdits = false;
                    _personalHasSavedOnce = true;
                    InspectorRetryBtn.Visibility = Visibility.Collapsed;
                    InspectorAutoSaveStatusText.Text = "已自动保存";
                }
                return true;
            }
            catch (Exception ex)
            {
                if (!_isDetached
                    && string.Equals(TagColorScope, scope, StringComparison.Ordinal)
                    && ViewModel.ActivePartition == expectedPartition)
                {
                    _failedPersonalDraftsByKey[RecoverablePersonalDraftKey(scope, taskId)] = new RecoverablePersonalDraft(
                        scope,
                        taskId,
                        rawTitle,
                        noteText,
                        tagsText);
                    if (string.Equals(_inspectorLoadedTaskId, taskId, StringComparison.OrdinalIgnoreCase))
                    {
                        _inspectorHasUnsavedEdits = true;
                        InspectorRetryBtn.Visibility = Visibility.Visible;
                        InspectorAutoSaveStatusText.Text = "保存失败，请重试";
                    }
                    ViewModel.StatusBannerMessage = $"保存待办失败：{ex.Message}";
                }
                if (throwOnError)
                    throw;
                return false;
            }
        }

        var nextTask = RunAsync();
        _activePersonalFlushTask = nextTask;
        return nextTask;
    }

    private void OnRetryPersonalInspectorSaveClick(object sender, RoutedEventArgs e)
    {
        InspectorRetryBtn.Visibility = Visibility.Collapsed;
        _ = FlushPersonalTextDraftAsync(revertEmptyTitle: true);
    }

    private void OnRetrySharedInspectorSaveClick(object sender, RoutedEventArgs e)
    {
        SharedInspectorRetryBtn.Visibility = Visibility.Collapsed;
        _ = FlushSharedAutoSaveAsync();
    }

    private async Task SaveInspectorDraftFieldsAsync()
    {
        _personalDraftAutoSaveTimer?.Stop();
        var scope = TagColorScope;
        var taskId = ViewModel.SelectedTask?.Id;
        ViewModel.DraftTitle = InspectorTitleBox.Text;
        ViewModel.DraftNote = InspectorNoteBox.Text;
        ViewModel.DraftTagsText = InspectorTagsBox.Text;
        var revision = _personalDraftRevision;
        await ViewModel.SaveSelectedTaskDraftAsync();
        if (!_isDetached && taskId is not null && string.Equals(TagColorScope, scope, StringComparison.Ordinal))
            _failedPersonalDraftsByKey.Remove(RecoverablePersonalDraftKey(scope, taskId));
        if (!_isDetached && _personalDraftRevision == revision)
        {
            _inspectorHasUnsavedEdits = false;
            _personalHasSavedOnce = true;
            InspectorRetryBtn.Visibility = Visibility.Collapsed;
            InspectorAutoSaveStatusText.Text = "已自动保存";
        }
    }

    private async void OnDeleteInspectorClick(object sender, RoutedEventArgs e)
    {
        if (ViewModel.SelectedTask?.Id is { } taskId)
            _failedPersonalDraftsByKey.Remove(RecoverablePersonalDraftKey(TagColorScope, taskId));
        InspectorRetryBtn.Visibility = Visibility.Collapsed;
        await ViewModel.DeleteSelectedTaskAsync();
    }

    private void OnDismissNoticeClick(InfoBar sender, object args)
    {
        if (sender.Tag is string noticeId)
            ViewModel.DismissNotice(noticeId);
    }

    private void OnQuickAddAcceleratorInvoked(KeyboardAccelerator sender, KeyboardAcceleratorInvokedEventArgs args)
    {
        args.Handled = true;
        QuickAddBox.Focus(FocusState.Programmatic);
    }

    private async void OnSyncAcceleratorInvoked(KeyboardAccelerator sender, KeyboardAcceleratorInvokedEventArgs args)
    {
        args.Handled = true;
        await ViewModel.SyncNowAsync();
        if (_isSharedMode && !string.IsNullOrWhiteSpace(_requestedSharedListId))
        {
            _isSharedListLoading = true;
            FlushScopeImmediate(UiRefreshScope.HeaderAndTheme);
            await LoadSharedSnapshotAsync(_requestedSharedListId, forceRefresh: false);
        }
    }

    // =========================================================================
    // Collaborative Shared Lists
    // =========================================================================

    private async void OnRefreshSharedListsClick(object sender, RoutedEventArgs e) =>
        await RefreshSharedListsAsync();

    private async Task SyncSharedProfileIfNeededAsync(string subject)
    {
        var displayName = ViewModel.AccountDisplayName?.Trim();
        if (string.IsNullOrEmpty(displayName))
            return;

        var avatarUrl = string.IsNullOrWhiteSpace(ViewModel.AccountAvatarUrl)
            ? null
            : ViewModel.AccountAvatarUrl.Trim();
        var key = $"{subject}|{displayName}|{avatarUrl ?? "__null__"}";
        if (string.Equals(_lastSyncedSharedProfileKey, key, StringComparison.Ordinal))
            return;

        try
        {
            _ = await _app.SharedApiClient.UpsertProfileAsync(
                displayName,
                subject,
                avatarUrl,
                updateAvatar: true);
            if (string.Equals(_app.Coordinator.AuthClient.CurrentSnapshot.Subject, subject, StringComparison.Ordinal))
                _lastSyncedSharedProfileKey = key;
        }
        catch
        {
            // Non-blocking profile sync.
        }
    }

    private static bool IsLoopbackOrigin(string? origin)
    {
        if (string.IsNullOrWhiteSpace(origin) || !Uri.TryCreate(origin, UriKind.Absolute, out var uri))
            return false;
        var host = uri.Host.ToLowerInvariant();
        return host is "localhost" or "127.0.0.1" or "::1" or "[::1]" || host.EndsWith(".localhost", StringComparison.Ordinal);
    }

    private void OnToggleSharedSectionClick(object sender, RoutedEventArgs e)
    {
        if (ViewModel.AuthStatus != AuthSessionStatus.Authenticated || _sharedLists.Count == 0)
            return;

        _isSharedSectionCollapsed = !_isSharedSectionCollapsed;
        UpdateSharedListsSectionLayout();
    }

    private void UpdateSharedListsSectionLayout()
    {
        var isAuthenticated = ViewModel.AuthStatus == AuthSessionStatus.Authenticated;
        var hasSharedLists = isAuthenticated && _sharedLists.Count > 0;

        if (hasSharedLists != _isSharedSectionPromoted)
        {
            var currentParent = VisualTreeHelper.GetParent(SharedListsSection) as Panel;
            currentParent?.Children.Remove(SharedListsSection);
            var dividerParent = VisualTreeHelper.GetParent(SharedListsDivider) as Panel;
            dividerParent?.Children.Remove(SharedListsDivider);

            if (hasSharedLists)
            {
                SharedListsTopSlot.Children.Add(SharedListsSection);
                SharedListsTopSlot.Children.Add(SharedListsDivider);
                SharedListsTopSlot.Visibility = Visibility.Visible;
                SharedListsBottomSlot.Visibility = Visibility.Collapsed;
            }
            else
            {
                SharedListsBottomSlot.Children.Add(SharedListsDivider);
                SharedListsBottomSlot.Children.Add(SharedListsSection);
                SharedListsBottomSlot.Visibility = Visibility.Visible;
                SharedListsTopSlot.Visibility = Visibility.Collapsed;
            }
            _isSharedSectionPromoted = hasSharedLists;
        }

        SharedSectionChevron.Visibility = hasSharedLists ? Visibility.Visible : Visibility.Collapsed;
        SharedSectionChevron.Glyph = _isSharedSectionCollapsed ? "\uE76C" : "\uE70D";
        SharedSectionToggleBtn.IsHitTestVisible = hasSharedLists;

        if (hasSharedLists)
        {
            SharedSectionCountText.Text = _sharedLists.Count.ToString();
            SharedSectionCountText.Visibility = _isSharedSectionCollapsed ? Visibility.Visible : Visibility.Collapsed;
            SharedListsContainer.Visibility = _isSharedSectionCollapsed ? Visibility.Collapsed : Visibility.Visible;
            SharedListsHintText.Visibility = Visibility.Collapsed;
        }
        else
        {
            SharedSectionCountText.Visibility = Visibility.Collapsed;
            SharedListsContainer.Visibility = Visibility.Collapsed;
            SharedListsHintText.Text = isAuthenticated
                ? "暂无共享清单，点击右上角 + 新建或通过链接加入"
                : "登录后可创建或加入共享清单";
            SharedListsHintText.Visibility = Visibility.Visible;
        }
    }

    private async Task RefreshSharedListsAsync()
    {
        var deploymentKey = _app.Deployment.DeploymentKey;
        var subject = _app.Coordinator.AuthClient.CurrentSnapshot.Subject;
        if (ViewModel.AuthStatus != AuthSessionStatus.Authenticated || string.IsNullOrWhiteSpace(subject))
            return;

        await RetryPendingSharedDiskPurgesAsync(deploymentKey, subject);
        if (!IsCurrentPersonalAccount(deploymentKey, subject))
            return;

        await SyncSharedProfileIfNeededAsync(subject);
        if (!IsCurrentPersonalAccount(deploymentKey, subject))
            return;

        var store = _app.GetActiveSharedListsStoreForPartition(deploymentKey, subject);
        if (store is not null && _sharedLists.Count == 0 && _appliedSharedListsIndexSequence == 0)
        {
            var cached = await store.GetCachedListsAsync();
            if (!IsCurrentPersonalAccount(deploymentKey, subject))
                return;

            var visibleCached = cached
                .Where(item => !_sharedCacheOrder.IsCacheReadBlocked($"{deploymentKey}::{subject}::{item.Id}"))
                .ToList();
            if (visibleCached.Count > 0 && _sharedLists.Count == 0 && _appliedSharedListsIndexSequence == 0)
            {
                foreach (var item in visibleCached)
                    _sharedLists.Add(item);
                var isDark = IsDarkTheme;
                RebuildSharedListsSidebar(isDark);
                UpdateSidebarSelection(isDark);
                await TryRestorePendingStartupSharedListAsync(isFinalInventory: false);
            }
        }

        try
        {
            var indexSeq = _sharedCacheOrder.NextSequence();
            var lists = await _app.SharedApiClient.ListSharedListsAsync(subject);
            await _sharedCacheMutationGate.WaitAsync();
            try
            {
                if (!IsCurrentPersonalAccount(deploymentKey, subject) || indexSeq < _appliedSharedListsIndexSequence)
                    return;

                var filteredLists = lists
                    .Where(l => !_sharedCacheOrder.IsRequestInvalidatedByRevocation($"{deploymentKey}::{subject}::{l.Id}", indexSeq))
                    .ToList();

                if (store is not null)
                {
                    try
                    {
                        await store.SaveListsAsync(filteredLists);
                    }
                    catch
                    {
                        // Best-effort disk cache update; live UI still updates from filtered index.
                    }
                }

                if (!IsCurrentPersonalAccount(deploymentKey, subject) || indexSeq < _appliedSharedListsIndexSequence)
                    return;

                filteredLists = filteredLists
                    .Where(l => !_sharedCacheOrder.IsRequestInvalidatedByRevocation($"{deploymentKey}::{subject}::{l.Id}", indexSeq))
                    .ToList();

                _appliedSharedListsIndexSequence = indexSeq;
                _sharedLists.Clear();
                foreach (var l in filteredLists)
                    _sharedLists.Add(l);

                var isDark = IsDarkTheme;
                RebuildSharedListsSidebar(isDark);
                UpdateSidebarSelection(isDark);
                if (_isSharedMode && !HasMatchingSharedSnapshot())
                    FlushScopeImmediate(UiRefreshScope.HeaderAndTheme);
            }
            finally
            {
                _sharedCacheMutationGate.Release();
            }
            await TryRestorePendingStartupSharedListAsync(isFinalInventory: true);
        }
        catch (Exception ex)
        {
            _pendingStartupSharedListId = null;
            if (IsCurrentPersonalAccount(deploymentKey, subject))
                ViewModel.StatusBannerMessage = $"拉取共享清单失败：{ex.Message}";
        }
    }

    private async void OnRefreshSelectedSharedClick(object sender, RoutedEventArgs e)
    {
        if (!_isSharedMode || string.IsNullOrWhiteSpace(_requestedSharedListId))
            return;

        _isSharedListLoading = true;
        FlushScopeImmediate(UiRefreshScope.HeaderAndTheme | UiRefreshScope.TaskList);
        await LoadSharedSnapshotAsync(_requestedSharedListId, forceRefresh: true);
    }

    private async Task LoadSharedSnapshotAsync(string listId, bool forceRefresh)
    {
        var generation = _sharedNavGeneration;
        var deploymentKey = _app.Deployment.DeploymentKey;
        var subject = _app.Coordinator.AuthClient.CurrentSnapshot.Subject;
        if (string.IsNullOrWhiteSpace(subject) || !IsCurrentSharedRequest(generation, listId, deploymentKey, subject))
            return;

        await RetryPendingSharedDiskPurgesAsync(deploymentKey, subject);
        if (!IsCurrentSharedRequest(generation, listId, deploymentKey, subject))
            return;

        var fetchSeq = Interlocked.Increment(ref _sharedFetchSequence);
        var cacheSeq = _sharedCacheOrder.NextSequence();
        var cacheKey = $"{deploymentKey}::{subject}::{listId}";
        var store = _app.GetActiveSharedListsStoreForPartition(deploymentKey, subject);
        var loadedFromCache = false;
        string? knownRev = null;

        try
        {
            if (store is not null && !forceRefresh && !_sharedCacheOrder.IsCacheReadBlocked(cacheKey))
            {
                var (cached, cachedEtag) = await store.GetSnapshotAsync(listId);
                if (fetchSeq != Volatile.Read(ref _sharedFetchSequence)
                    || !IsCurrentSharedRequest(generation, listId, deploymentKey, subject)
                    || _sharedCacheOrder.IsRequestInvalidatedByRevocation(cacheKey, cacheSeq))
                {
                    return;
                }

                knownRev = cachedEtag;
                if (cached is not null)
                {
                    _activeSharedSnapshot = cached;
                    _activeSharedEtag = cachedEtag;
                    _isSharedListLoading = false;
                    PopulateSharedTasks(allowViewTransition: true);
                    loadedFromCache = true;
                }
            }

            if (!forceRefresh
                && string.IsNullOrEmpty(knownRev)
                && !_sharedCacheOrder.IsCacheReadBlocked(cacheKey)
                && _activeSharedSnapshot is not null
                && string.Equals(_activeSharedSnapshot.List.Id, listId, StringComparison.Ordinal))
            {
                knownRev = _activeSharedEtag;
            }

            var res = await _app.SharedApiClient.FetchSnapshotAsync(listId, forceRefresh ? null : knownRev, subject);
            if (!IsCurrentPersonalAccount(deploymentKey, subject)
                || _sharedCacheOrder.IsRequestInvalidatedByRevocation(cacheKey, cacheSeq))
            {
                return;
            }

            if (!res.NotModified && res.Snapshot is not null)
            {
                var accepted = await TrySaveOrderedSharedSnapshotAsync(
                    store,
                    cacheKey,
                    listId,
                    deploymentKey,
                    subject,
                    cacheSeq,
                    res.Snapshot,
                    res.ETag,
                    allowRestoreFromRevoked: true);
                if (!accepted
                    || fetchSeq != Volatile.Read(ref _sharedFetchSequence)
                    || !IsCurrentSharedRequest(generation, listId, deploymentKey, subject))
                {
                    return;
                }

                _activeSharedSnapshot = res.Snapshot;
                _activeSharedEtag = res.ETag;
                _isSharedListLoading = false;
                PopulateSharedTasks(allowViewTransition: !loadedFromCache);
            }
        }
        catch (SharedApiException ex) when (ex.Code == "not_a_member")
        {
            await HandleSharedMembershipRevokedAsync(listId, deploymentKey, subject, cacheSeq, ex.Message, originStore: store);
        }
        catch (Exception ex)
        {
            if (fetchSeq == Volatile.Read(ref _sharedFetchSequence)
                && IsCurrentSharedRequest(generation, listId, deploymentKey, subject))
            {
                ViewModel.StatusBannerMessage = $"同步共享清单失败：{ex.Message}";
            }
        }
        finally
        {
            if (fetchSeq == Volatile.Read(ref _sharedFetchSequence)
                && IsCurrentSharedRequest(generation, listId, deploymentKey, subject)
                && _isSharedListLoading)
            {
                _isSharedListLoading = false;
                FlushScopeImmediate(UiRefreshScope.HeaderAndTheme | UiRefreshScope.TaskList);
            }
        }
    }

    private async Task<bool> TrySaveOrderedSharedSnapshotAsync(
        SharedListsStore? store,
        string cacheKey,
        string listId,
        string deploymentKey,
        string subject,
        long cacheSeq,
        SharedListSnapshot snapshot,
        string? etag,
        bool allowRestoreFromRevoked = true)
    {
        await _sharedCacheMutationGate.WaitAsync();
        try
        {
            if (!IsCurrentPersonalAccount(deploymentKey, subject)
                || (store is not null && !store.MatchesPartition(deploymentKey, subject)))
                return false;

            var nextRevision = ParseSharedRevision(snapshot.List.ListRevision);
            if (!_sharedCacheOrder.CanBeginSave(cacheKey, cacheSeq, nextRevision, allowRestoreFromRevoked))
                return false;

            if (store is not null)
                await store.SaveSnapshotAsync(listId, snapshot, etag);

            if (!IsCurrentPersonalAccount(deploymentKey, subject)
                || (store is not null && !store.MatchesPartition(deploymentKey, subject)))
                return false;

            var committed = _sharedCacheOrder.TryCommitSave(cacheKey, cacheSeq, nextRevision, allowRestoreFromRevoked);
            if (committed && store is not null && store.MatchesPartition(deploymentKey, subject))
            {
                try
                {
                    store.ClearListRevokedMarker(listId);
                }
                catch
                {
                    // Best effort clearing durable marker after authorized snapshot save.
                }
            }

            return committed;
        }
        finally
        {
            _sharedCacheMutationGate.Release();
        }
    }

    private void RegisterActiveSharedListDialog(string deploymentKey, string subject, string listId, ContentDialog dialog) =>
        _activeSharedListDialog = (deploymentKey, subject, listId, dialog);

    private void UnregisterActiveSharedListDialog(ContentDialog dialog)
    {
        if (_activeSharedListDialog is { } open && ReferenceEquals(open.Dialog, dialog))
            _activeSharedListDialog = null;
    }

    private void CloseActiveSharedListDialogIfMatches(string deploymentKey, string subject, string listId)
    {
        if (_activeSharedListDialog is { } open
            && string.Equals(open.DeploymentKey, deploymentKey, StringComparison.Ordinal)
            && string.Equals(open.Subject, subject, StringComparison.Ordinal)
            && string.Equals(open.ListId, listId, StringComparison.Ordinal))
        {
            _activeSharedListDialog = null;
            open.Dialog.Hide();
        }
    }

    private void CloseAnyActiveSharedListDialog()
    {
        if (_activeSharedListDialog is { } open)
        {
            _activeSharedListDialog = null;
            open.Dialog.Hide();
        }
    }

    private async Task RetryPendingSharedDiskPurgesAsync(string deploymentKey, string subject)
    {
        if (string.IsNullOrWhiteSpace(deploymentKey) || string.IsNullOrWhiteSpace(subject))
            return;

        var pending = _sharedCacheOrder.GetPendingDiskPurgesForAccount(deploymentKey, subject);
        if (pending.Count == 0)
            return;

        await _sharedCacheMutationGate.WaitAsync();
        try
        {
            SharedListsStore? tempStore = null;
            try
            {
                foreach (var (listId, barrierSeq) in pending)
                {
                    var cacheKey = $"{deploymentKey}::{subject}::{listId}";
                    if (!_sharedCacheOrder.ShouldDeleteDiskCache(cacheKey, barrierSeq))
                        continue;

                    var store = _app.GetActiveSharedListsStoreForPartition(deploymentKey, subject);
                    store ??= tempStore ??= _app.CreateSharedListsStoreForPartition(deploymentKey, subject);
                    if (!store.MatchesPartition(deploymentKey, subject))
                        continue;

                    try
                    {
                        await store.DeleteListCacheAsync(listId);
                        if (store.MatchesPartition(deploymentKey, subject))
                            _sharedCacheOrder.MarkDiskPurgeCompleted(cacheKey, barrierSeq);
                    }
                    catch
                    {
                        // Retain NeedsDiskPurge and durable marker for a subsequent retry.
                    }
                }
            }
            finally
            {
                if (tempStore is not null)
                    await tempStore.DisposeAsync();
            }
        }
        finally
        {
            _sharedCacheMutationGate.Release();
        }
    }

    private async Task<bool> HandleSharedMembershipRevokedAsync(
        string listId,
        string deploymentKey,
        string subject,
        long requestSeq,
        string? bannerMessage,
        SharedListsStore? originStore = null)
    {
        if (string.IsNullOrWhiteSpace(deploymentKey) || string.IsNullOrWhiteSpace(subject))
            return false;

        var cacheKey = $"{deploymentKey}::{subject}::{listId}";
        if (!_sharedCacheOrder.TryRevoke(cacheKey, requestSeq, out var barrierSeq))
            return false;

        var isActiveAccount = IsCurrentPersonalAccount(deploymentKey, subject);
        if (isActiveAccount)
            CloseActiveSharedListDialogIfMatches(deploymentKey, subject, listId);

        var markerStore = _app.GetActiveSharedListsStoreForPartition(deploymentKey, subject)
            ?? (originStore is not null && originStore.MatchesPartition(deploymentKey, subject) ? originStore : null);
        if (markerStore is not null)
        {
            _ = markerStore.TryMarkListRevoked(listId, out _);
        }
        else
        {
            var fallbackMarkerStore = _app.CreateSharedListsStoreForPartition(deploymentKey, subject);
            _ = fallbackMarkerStore.TryMarkListRevoked(listId, out _);
        }

        if (isActiveAccount)
        {
            ClearRecoverableSharedDraftsForList(deploymentKey, subject, listId);
            for (var i = _sharedLists.Count - 1; i >= 0; i--)
            {
                if (string.Equals(_sharedLists[i].Id, listId, StringComparison.Ordinal))
                    _sharedLists.RemoveAt(i);
            }

            var viewingRevokedList = _isSharedMode
                && (string.Equals(_requestedSharedListId, listId, StringComparison.Ordinal)
                    || string.Equals(_activeSharedSnapshot?.List.Id, listId, StringComparison.Ordinal));
            if (viewingRevokedList)
            {
                ExitSharedMode();
                if (!string.IsNullOrWhiteSpace(bannerMessage))
                    ViewModel.StatusBannerMessage = bannerMessage;
                SyncAllUiFromViewModel();
            }

            var isDark = IsDarkTheme;
            RebuildSharedListsSidebar(isDark);
            UpdateSidebarSelection(isDark);
        }

        await _sharedCacheMutationGate.WaitAsync();
        try
        {
            if (_sharedCacheOrder.ShouldDeleteDiskCache(cacheKey, barrierSeq))
            {
                var activeForPartition = _app.GetActiveSharedListsStoreForPartition(deploymentKey, subject);
                if (activeForPartition is not null && activeForPartition.MatchesPartition(deploymentKey, subject))
                {
                    await activeForPartition.DeleteListCacheAsync(listId);
                    if (activeForPartition.MatchesPartition(deploymentKey, subject))
                        _sharedCacheOrder.MarkDiskPurgeCompleted(cacheKey, barrierSeq);
                }
                else
                {
                    await using var partitionStore = _app.CreateSharedListsStoreForPartition(deploymentKey, subject);
                    await partitionStore.DeleteListCacheAsync(listId);
                    if (partitionStore.MatchesPartition(deploymentKey, subject))
                        _sharedCacheOrder.MarkDiskPurgeCompleted(cacheKey, barrierSeq);
                }
            }
        }
        catch
        {
            // Keep in-memory Revoked / NeedsDiskPurge state armed for retry even if disk purge fails.
        }
        finally
        {
            _sharedCacheMutationGate.Release();
        }

        if (IsCurrentPersonalAccount(deploymentKey, subject))
            await RefreshSharedListsAsync();

        return true;
    }

    private static long? ParseSharedRevision(string? rawRevision) =>
        long.TryParse(
            rawRevision?.Trim(),
            System.Globalization.NumberStyles.Integer,
            System.Globalization.CultureInfo.InvariantCulture,
            out var parsed)
            ? parsed
            : null;

    private void PopulateSharedTasks(bool allowViewTransition = false)
    {
        _sharedActiveTasks.Clear();
        _sharedCompletedTasks.Clear();

        if (_activeSharedSnapshot is not null)
        {
            if (!string.Equals(_activeSharedListIdForFilter, _activeSharedSnapshot.List.Id, StringComparison.Ordinal))
            {
                _activeSharedListIdForFilter = _activeSharedSnapshot.List.Id;
                _sharedTagFilter = TodoTagFilter.All;
            }

            var query = SidebarSearchBox.Text?.Trim() ?? "";
            var tagQuery = TodoTagHelper.NormalizeSingle(query, maxLength: null);
            var active = new List<SharedTaskRecord>();

            foreach (var task in _activeSharedSnapshot.Tasks)
            {
                if (task.DeletedAt is not null || task.Value is null)
                    continue;
                if (!_sharedTagFilter.Matches(task.Value.Tags))
                    continue;
                if (!string.IsNullOrEmpty(query))
                {
                    var titleHit = task.Title.Contains(query, StringComparison.OrdinalIgnoreCase);
                    var noteHit = (task.Value.Body?.Content ?? "").Contains(query, StringComparison.OrdinalIgnoreCase);
                    var tagHit = !string.IsNullOrEmpty(tagQuery)
                        && (task.Value.Tags ?? []).Any(t => t.Contains(tagQuery, StringComparison.OrdinalIgnoreCase));
                    if (!titleHit && !noteHit && !tagHit)
                        continue;
                }

                if (task.IsCompleted)
                    _sharedCompletedTasks.Add(task);
                else
                    active.Add(task);
            }
            _sharedActiveTasks.AddRange(ViewModel.GetSortOptions(_activeSharedSnapshot.List.Id).SortShared(active));

            if (_selectedSharedTask is not null)
            {
                _selectedSharedTask = _activeSharedSnapshot.Tasks
                    .FirstOrDefault(t => string.Equals(t.Id, _selectedSharedTask.Id, StringComparison.Ordinal) && t.DeletedAt is null);
            }
        }

        FlushScopeImmediate(
            UiRefreshScope.SidebarSelection
            | UiRefreshScope.HeaderAndTheme
            | UiRefreshScope.TagFilterStrip
            | UiRefreshScope.TaskList
            | UiRefreshScope.Inspector
            | UiRefreshScope.Autocomplete,
            allowViewTransition: allowViewTransition);
    }

    private async void OnCreateSharedListClick(object sender, RoutedEventArgs e)
    {
        var subject = _app.Coordinator.AuthClient.CurrentSnapshot.Subject;
        if (ViewModel.AuthStatus != AuthSessionStatus.Authenticated || string.IsNullOrWhiteSpace(subject))
        {
            ViewModel.StatusBannerMessage = "请先登录后再创建共享清单";
            return;
        }

        var box = new TextBox { Header = "共享清单名称", PlaceholderText = "周末采买 / 项目协同" };
        var personalLists = ViewModel.CustomLists.ToList();
        var allPersonalTasks = ViewModel.GetAllTasksSnapshot();
        var sourceCombo = new ComboBox { Header = "从个人清单复制（可选）", HorizontalAlignment = HorizontalAlignment.Stretch };
        sourceCombo.Items.Add(new ComboBoxItem { Content = "创建空白共享清单", Tag = "" });
        foreach (var list in personalLists)
            sourceCombo.Items.Add(new ComboBoxItem { Content = list.Title, Tag = list.Id });
        sourceCombo.SelectedIndex = 0;

        var includeCompletedBox = new CheckBox { Content = "包含已完成待办", Visibility = Visibility.Collapsed };
        var previewText = new TextBlock
        {
            TextWrapping = TextWrapping.Wrap,
            Opacity = 0.85,
            FontSize = 12,
            Visibility = Visibility.Collapsed,
        };
        var lastAutoTitle = "";
        SharedCopyProjectionResult? currentProjection = null;

        void RefreshPreview()
        {
            var selectedId = (sourceCombo.SelectedItem as ComboBoxItem)?.Tag as string ?? "";
            if (string.IsNullOrEmpty(selectedId))
            {
                includeCompletedBox.Visibility = Visibility.Collapsed;
                previewText.Visibility = Visibility.Collapsed;
                currentProjection = null;
                if (string.Equals(box.Text, lastAutoTitle, StringComparison.Ordinal))
                {
                    box.Text = "";
                    lastAutoTitle = "";
                }
                return;
            }

            includeCompletedBox.Visibility = Visibility.Visible;
            var sourceList = personalLists.FirstOrDefault(l => string.Equals(l.Id, selectedId, StringComparison.OrdinalIgnoreCase));
            if (sourceList is not null && (string.IsNullOrWhiteSpace(box.Text) || string.Equals(box.Text, lastAutoTitle, StringComparison.Ordinal)))
            {
                lastAutoTitle = SharedCopyProjection.BuildSharedCopyTitle(sourceList.Title);
                box.Text = lastAutoTitle;
            }

            var sourceTasks = allPersonalTasks
                .Where(t => string.Equals(t.ListId, selectedId, StringComparison.OrdinalIgnoreCase))
                .ToList();
            currentProjection = SharedCopyProjection.ProjectPersonalTasks(
                sourceTasks,
                includeCompleted: includeCompletedBox.IsChecked == true);
            var lines = new List<string> { $"预计复制 {currentProjection.Included.Count} 项待办（原个人清单保持不变）" };
            lines.AddRange(currentProjection.DowngradeSummaryLines.Select(line => $"· {line}"));
            previewText.Text = string.Join("\n", lines);
            previewText.Visibility = Visibility.Visible;
        }

        sourceCombo.SelectionChanged += (_, _) => RefreshPreview();
        includeCompletedBox.Checked += (_, _) => RefreshPreview();
        includeCompletedBox.Unchecked += (_, _) => RefreshPreview();

        var panel = new StackPanel { Spacing = 10 };
        panel.Children.Add(box);
        if (personalLists.Count > 0)
        {
            panel.Children.Add(sourceCombo);
            panel.Children.Add(includeCompletedBox);
            panel.Children.Add(previewText);
        }

        var dialog = new ContentDialog
        {
            Title = "新建共享协作清单",
            Content = panel,
            PrimaryButtonText = "创建",
            CloseButtonText = "取消",
            DefaultButton = ContentDialogButton.Primary,
            XamlRoot = RootGrid.XamlRoot,
        };

        if (await dialog.ShowAsync() == ContentDialogResult.Primary && !string.IsNullOrWhiteSpace(box.Text))
        {
            var deploymentKey = _app.Deployment.DeploymentKey;
            var tasksToCopy = currentProjection?.Included ?? [];
            SharedListSummary? created = null;
            var copiedCount = 0;
            try
            {
                created = await _app.SharedApiClient.CreateSharedListAsync(
                    id: Guid.NewGuid().ToString("D").ToLowerInvariant(),
                    title: box.Text.Trim(),
                    displayName: ViewModel.AccountDisplayName,
                    expectedSubject: subject,
                    avatarUrl: ViewModel.AccountAvatarUrl);
                if (!IsCurrentPersonalAccount(deploymentKey, subject))
                    return;

                foreach (var item in tasksToCopy)
                {
                    if (!IsCurrentPersonalAccount(deploymentKey, subject))
                        return;
                    await _app.SharedApiClient.MutateTaskAsync(
                        listId: created.Id,
                        mutationId: item.MutationId,
                        taskId: item.TaskId,
                        membershipInstanceId: created.MembershipInstanceId,
                        expectedVersion: 0,
                        value: item.Value,
                        expectedSubject: subject);
                    copiedCount++;
                }

                await RefreshSharedListsAsync();
                if (!IsCurrentPersonalAccount(deploymentKey, subject))
                    return;

                if (!await PrepareNavigationAsync())
                    return;
                _pendingStartupSharedListId = null;
                ViewModel.SelectTask(null);
                _sharedNavGeneration++;
                _isSharedMode = true;
                _requestedSharedListId = created.Id;
                _activeSharedListIdForFilter = created.Id;
                _activeSharedSnapshot = null;
                _activeSharedEtag = null;
                _selectedSharedTask = null;
                _sharedTagFilter = TodoTagFilter.All;
                _isSharedListLoading = true;
                RecordCurrentViewAsLastVisited();
                FlushScopeImmediate(UiRefreshScope.SidebarSelection | UiRefreshScope.HeaderAndTheme | UiRefreshScope.TaskList | UiRefreshScope.Inspector);
                await LoadSharedSnapshotAsync(created.Id, forceRefresh: true);
            }
            catch (Exception ex)
            {
                if (!IsCurrentPersonalAccount(deploymentKey, subject))
                    return;
                if (created is not null && copiedCount < tasksToCopy.Count)
                {
                    ViewModel.StatusBannerMessage = $"共享清单已创建，已复制 {copiedCount}/{tasksToCopy.Count} 项，失败原因：{ex.Message}";
                    await RefreshSharedListsAsync();
                }
                else
                {
                    ViewModel.StatusBannerMessage = $"创建共享清单失败：{ex.Message}";
                }
            }
        }
    }

    private async void OnJoinSharedListClick(object sender, RoutedEventArgs e) =>
        await OpenJoinSharedInviteDialogAsync(prefillInput: null);

    private async Task OpenJoinSharedInviteDialogAsync(string? prefillInput)
    {
        var subject = _app.Coordinator.AuthClient.CurrentSnapshot.Subject;
        if (ViewModel.AuthStatus != AuthSessionStatus.Authenticated || string.IsNullOrWhiteSpace(subject))
        {
            ViewModel.StatusBannerMessage = "请先登录后再加入共享清单";
            return;
        }

        var input = new TextBox
        {
            Header = "邀请链接或邀请口令（#token=...）",
            Text = prefillInput ?? "",
            PlaceholderText = $"{_app.Deployment.WebOrigin}/join#token=... 或 fun.yunle.todo://join#token=...",
        };
        var previewText = new TextBlock { TextWrapping = TextWrapping.Wrap, Text = "粘贴邀请链接后点击「加入共享清单」" };
        var stack = new StackPanel { Spacing = 8 };
        stack.Children.Add(input);
        stack.Children.Add(previewText);

        var dialog = new ContentDialog
        {
            Title = "加入共享协作清单",
            Content = stack,
            PrimaryButtonText = "加入共享清单",
            CloseButtonText = "取消",
            DefaultButton = ContentDialogButton.Primary,
            XamlRoot = RootGrid.XamlRoot,
        };

        if (await dialog.ShowAsync() == ContentDialogResult.Primary)
        {
            var token = SharedInviteTokenParser.ExtractToken(input.Text);
            if (string.IsNullOrWhiteSpace(token))
            {
                ViewModel.StatusBannerMessage = "未能识别有效的共享邀请口令。";
                return;
            }

            var deploymentKey = _app.Deployment.DeploymentKey;
            try
            {
                var preview = await _app.SharedApiClient.PreviewInviteAsync(token, subject);
                var joined = await _app.SharedApiClient.JoinInviteAsync(token, ViewModel.AccountDisplayName, subject, ViewModel.AccountAvatarUrl);
                if (!IsCurrentPersonalAccount(deploymentKey, subject))
                    return;

                await RefreshSharedListsAsync();
                if (!IsCurrentPersonalAccount(deploymentKey, subject))
                    return;

                if (!await PrepareNavigationAsync())
                    return;
                _pendingStartupSharedListId = null;
                ViewModel.SelectTask(null);
                _sharedNavGeneration++;
                _isSharedMode = true;
                _requestedSharedListId = joined.List.Id;
                _activeSharedListIdForFilter = joined.List.Id;
                _activeSharedSnapshot = null;
                _activeSharedEtag = null;
                _selectedSharedTask = null;
                _sharedTagFilter = TodoTagFilter.All;
                _isSharedListLoading = true;
                RecordCurrentViewAsLastVisited();
                FlushScopeImmediate(UiRefreshScope.SidebarSelection | UiRefreshScope.HeaderAndTheme | UiRefreshScope.TaskList | UiRefreshScope.Inspector);
                await LoadSharedSnapshotAsync(joined.List.Id, forceRefresh: true);
                if (IsCurrentPersonalAccount(deploymentKey, subject))
                    ViewModel.StatusBannerMessage = $"已加入共享清单「{preview.ListTitle}」";
            }
            catch (Exception ex)
            {
                if (IsCurrentPersonalAccount(deploymentKey, subject))
                    ViewModel.StatusBannerMessage = $"加入共享清单失败：{ex.Message}";
            }
        }
    }

    private async void OnManageSharedListClick(object sender, RoutedEventArgs e)
    {
        var subject = _app.Coordinator.AuthClient.CurrentSnapshot.Subject;
        if (_activeSharedSnapshot is null || string.IsNullOrWhiteSpace(subject))
            return;

        var deploymentKey = _app.Deployment.DeploymentKey;
        var generation = _sharedNavGeneration;
        var list = _activeSharedSnapshot.List;
        var originStore = _app.GetActiveSharedListsStoreForPartition(deploymentKey, subject);
        if (_sharedCacheOrder.IsCacheReadBlocked($"{deploymentKey}::{subject}::{list.Id}"))
            return;

        var stack = new StackPanel { Spacing = 10 };
        var shareLinkBox = new TextBox { Header = "最新邀请链接", IsReadOnly = true, PlaceholderText = "点击「生成邀请链接」创建" };

        if (list.IsOwner || list.IsAdmin)
        {
            var createInviteBtn = new Button { Content = "生成 7 天邀请链接" };
            createInviteBtn.Click += async (_, _) =>
            {
                var seq = _sharedCacheOrder.NextSequence();
                var callStore = _app.GetActiveSharedListsStoreForPartition(deploymentKey, subject)
                    ?? (originStore is not null && originStore.MatchesPartition(deploymentKey, subject) ? originStore : null);
                try
                {
                    var created = await _app.SharedApiClient.CreateInviteAsync(list.Id, 24 * 7, 20, subject);
                    shareLinkBox.Text = SharedInviteTokenParser.BuildShareUrl(_app.Deployment.WebOrigin, created.Token);
                }
                catch (SharedApiException ex) when (ex.Code == "not_a_member")
                {
                    CloseActiveSharedListDialogIfMatches(deploymentKey, subject, list.Id);
                    await HandleSharedMembershipRevokedAsync(list.Id, deploymentKey, subject, seq, ex.Message, originStore: callStore);
                }
                catch (Exception ex)
                {
                    ViewModel.StatusBannerMessage = ex.Message;
                }
            };
            stack.Children.Add(createInviteBtn);
            stack.Children.Add(shareLinkBox);
        }

        if (list.IsOwner)
        {
            var suppressPolicyToggle = false;
            var collabDeleteToggle = new ToggleSwitch
            {
                Header = "允许协作者删除任意待办",
                OnContent = "已开启（所有协作者均可删）",
                OffContent = "仅拥有者、管理员或提出人可删",
                IsOn = list.AllowCollaboratorDelete,
            };
            collabDeleteToggle.Toggled += async (_, _) =>
            {
                if (suppressPolicyToggle)
                    return;
                var nextAllow = collabDeleteToggle.IsOn;
                var seq = _sharedCacheOrder.NextSequence();
                var callStore = _app.GetActiveSharedListsStoreForPartition(deploymentKey, subject)
                    ?? (originStore is not null && originStore.MatchesPartition(deploymentKey, subject) ? originStore : null);
                collabDeleteToggle.IsEnabled = false;
                try
                {
                    var updated = await _app.SharedApiClient.UpdateSharedListAsync(
                        list.Id,
                        title: null,
                        allowCollaboratorDelete: nextAllow,
                        subject);
                    if (!IsCurrentPersonalAccount(deploymentKey, subject))
                        return;
                    if (IsCurrentSharedRequest(generation, list.Id, deploymentKey, subject) && _activeSharedSnapshot is not null)
                    {
                        var nextSnapshot = _activeSharedSnapshot with
                        {
                            List = _activeSharedSnapshot.List with
                            {
                                AllowCollaboratorDelete = updated.AllowCollaboratorDelete,
                                ListRevision = updated.ListRevision,
                                UpdatedAt = updated.UpdatedAt,
                            },
                        };
                        var cacheKey = $"{deploymentKey}::{subject}::{list.Id}";
                        var saved = await TrySaveOrderedSharedSnapshotAsync(
                            _app.GetActiveSharedListsStoreForPartition(deploymentKey, subject),
                            cacheKey,
                            list.Id,
                            deploymentKey,
                            subject,
                            seq,
                            nextSnapshot,
                            _activeSharedEtag,
                            allowRestoreFromRevoked: false);
                        if (saved && IsCurrentSharedRequest(generation, list.Id, deploymentKey, subject))
                        {
                            _activeSharedSnapshot = nextSnapshot;
                            SyncSharedInspectorFromSelection();
                        }
                    }
                    if (IsCurrentPersonalAccount(deploymentKey, subject))
                        await RefreshSharedListsAsync();
                }
                catch (SharedApiException ex) when (ex.Code == "not_a_member")
                {
                    suppressPolicyToggle = true;
                    collabDeleteToggle.IsOn = !nextAllow;
                    suppressPolicyToggle = false;
                    CloseActiveSharedListDialogIfMatches(deploymentKey, subject, list.Id);
                    await HandleSharedMembershipRevokedAsync(list.Id, deploymentKey, subject, seq, ex.Message, originStore: callStore);
                }
                catch (Exception ex)
                {
                    suppressPolicyToggle = true;
                    collabDeleteToggle.IsOn = !nextAllow;
                    suppressPolicyToggle = false;
                    ViewModel.StatusBannerMessage = $"更新协作权限失败：{ex.Message}";
                }
                finally
                {
                    collabDeleteToggle.IsEnabled = true;
                }
            };
            stack.Children.Add(collabDeleteToggle);
        }
        else
        {
            stack.Children.Add(new TextBlock
            {
                Text = list.AllowCollaboratorDelete
                    ? "协作删除权限：已开启（协作者可删除任意待办）"
                    : "协作删除权限：仅拥有者、管理员或待办提出人可删",
                Foreground = Application.Current.Resources["TextFillColorSecondaryBrush"] as Brush,
                TextWrapping = TextWrapping.Wrap,
            });
        }

        stack.Children.Add(new TextBlock { Text = $"成员列表（{_activeSharedSnapshot.Members.Count} 人）", Style = Application.Current.Resources["BodyStrongTextBlockStyle"] as Style });
        var allowLoopbackAvatar = IsLoopbackOrigin(_app.Deployment.AuthIssuerUrl);
        foreach (var member in _activeSharedSnapshot.Members)
        {
            var memberLabel = string.IsNullOrWhiteSpace(member.DisplayName) ? member.Uid : member.DisplayName;
            var safeAvatar = OAuthProtocol.SanitizeAvatarUrl(member.AvatarUrl, allowLoopbackAvatar);
            var avatar = new PersonPicture
            {
                Width = 28,
                Height = 28,
                DisplayName = memberLabel,
                ProfilePicture = safeAvatar is not null && Uri.TryCreate(safeAvatar, UriKind.Absolute, out var avatarUri)
                    ? new BitmapImage(avatarUri)
                    : null,
            };
            var row = new Grid
            {
                ColumnDefinitions =
                {
                    new ColumnDefinition { Width = GridLength.Auto },
                    new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) },
                    new ColumnDefinition { Width = GridLength.Auto },
                    new ColumnDefinition { Width = GridLength.Auto },
                },
                ColumnSpacing = 8,
            };
            Grid.SetColumn(avatar, 0);
            row.Children.Add(avatar);
            var labelBlock = new TextBlock { Text = $"{memberLabel} · {member.RoleLabel}", VerticalAlignment = VerticalAlignment.Center };
            Grid.SetColumn(labelBlock, 1);
            row.Children.Add(labelBlock);
            if (list.IsOwner && !member.IsOwner)
            {
                var adminBtn = new Button { Content = member.IsAdmin ? "撤销管理员" : "设为管理员" };
                Microsoft.UI.Xaml.Automation.AutomationProperties.SetAutomationId(adminBtn, $"shared.admin.{member.Uid}");
                Grid.SetColumn(adminBtn, 2);
                adminBtn.Click += async (_, _) =>
                {
                    var seq = _sharedCacheOrder.NextSequence();
                    var callStore = _app.GetActiveSharedListsStoreForPartition(deploymentKey, subject)
                        ?? (originStore is not null && originStore.MatchesPartition(deploymentKey, subject) ? originStore : null);
                    adminBtn.IsEnabled = false;
                    try
                    {
                        await _app.SharedApiClient.SetAdminAsync(list.Id, member.Uid, !member.IsAdmin, list.ListRevision, subject);
                        if (IsCurrentPersonalAccount(deploymentKey, subject))
                        {
                            CloseActiveSharedListDialogIfMatches(deploymentKey, subject, list.Id);
                            await RefreshSharedListsAsync();
                        }
                    }
                    catch (SharedApiException ex) when (ex.Code == "not_a_member")
                    {
                        CloseActiveSharedListDialogIfMatches(deploymentKey, subject, list.Id);
                        await HandleSharedMembershipRevokedAsync(list.Id, deploymentKey, subject, seq, ex.Message, originStore: callStore);
                    }
                    catch (Exception ex)
                    {
                        adminBtn.IsEnabled = true;
                        if (IsCurrentPersonalAccount(deploymentKey, subject))
                            ViewModel.StatusBannerMessage = $"设置管理员失败：{ex.Message}";
                    }
                };
                row.Children.Add(adminBtn);
            }
            if ((list.IsOwner || (list.IsAdmin && !member.IsAdmin)) && !member.IsOwner)
            {
                var removeBtn = new Button { Content = "移除" };
                Grid.SetColumn(removeBtn, 3);
                removeBtn.Click += async (_, _) =>
                {
                    var seq = _sharedCacheOrder.NextSequence();
                    var callStore = _app.GetActiveSharedListsStoreForPartition(deploymentKey, subject)
                        ?? (originStore is not null && originStore.MatchesPartition(deploymentKey, subject) ? originStore : null);
                    removeBtn.IsEnabled = false;
                    try
                    {
                        await _app.SharedApiClient.RemoveMemberAsync(list.Id, member.Uid, subject);
                    }
                    catch (SharedApiException ex) when (ex.Code == "not_a_member")
                    {
                        CloseActiveSharedListDialogIfMatches(deploymentKey, subject, list.Id);
                        await HandleSharedMembershipRevokedAsync(list.Id, deploymentKey, subject, seq, ex.Message, originStore: callStore);
                    }
                    catch (Exception ex)
                    {
                        removeBtn.IsEnabled = true;
                        if (IsCurrentPersonalAccount(deploymentKey, subject))
                            ViewModel.StatusBannerMessage = $"移除成员失败：{ex.Message}";
                    }
                };
                row.Children.Add(removeBtn);
            }
            stack.Children.Add(row);
        }

        var dialog = new ContentDialog
        {
            Title = $"管理共享清单：{list.Title}",
            Content = new ScrollViewer { Content = stack, MaxHeight = 420 },
            PrimaryButtonText = list.IsOwner ? "解散清单" : "退出清单",
            CloseButtonText = "关闭",
            XamlRoot = RootGrid.XamlRoot,
        };

        ContentDialogResult result;
        RegisterActiveSharedListDialog(deploymentKey, subject, list.Id, dialog);
        try
        {
            result = await dialog.ShowAsync();
        }
        finally
        {
            UnregisterActiveSharedListDialog(dialog);
        }
        if (result == ContentDialogResult.Primary)
        {
            var seq = _sharedCacheOrder.NextSequence();
            var callStore = _app.GetActiveSharedListsStoreForPartition(deploymentKey, subject)
                ?? (originStore is not null && originStore.MatchesPartition(deploymentKey, subject) ? originStore : null);
            try
            {
                if (list.IsOwner)
                    await _app.SharedApiClient.DissolveSharedListAsync(list.Id, subject);
                else
                    await _app.SharedApiClient.LeaveSharedListAsync(list.Id, subject);

                await HandleSharedMembershipRevokedAsync(list.Id, deploymentKey, subject, seq, bannerMessage: null, originStore: callStore);
            }
            catch (SharedApiException ex) when (ex.Code == "not_a_member")
            {
                await HandleSharedMembershipRevokedAsync(list.Id, deploymentKey, subject, seq, ex.Message, originStore: callStore);
            }
            catch (Exception ex)
            {
                ViewModel.StatusBannerMessage = ex.Message;
            }
        }
    }

    private Task CreateSharedTaskAsync(string rawInput) =>
        CreateSharedTaskAsync(rawInput, presetTags: null);

    private async Task CreateSharedTaskAsync(string rawInput, IReadOnlyList<string>? presetTags)
    {
        var subject = _app.Coordinator.AuthClient.CurrentSnapshot.Subject;
        if (!HasMatchingSharedSnapshot() || string.IsNullOrWhiteSpace(subject))
            return;

        IReadOnlyList<string> resolvedPreset = presetTags is { Count: > 0 }
            ? presetTags
            : (_sharedTagFilter.SelectedTagString is { } activeFilterTag
                ? new[] { activeFilterTag }
                : Array.Empty<string>());
        var parsed = TodoTagHelper.ParseQuickAddTags(rawInput, resolvedPreset);
        if (string.IsNullOrWhiteSpace(parsed.Title))
            return;

        await ExecuteSharedMutationAsync(
            taskId: Guid.NewGuid().ToString("D").ToLowerInvariant(),
            expectedVersion: 0,
            value: new SharedTaskValue
            {
                Title = parsed.Title,
                Status = TodoStatus.NotStarted,
                Tags = parsed.Tags.Count > 0 ? parsed.Tags : null,
            },
            subject);
    }

    private void OnSharedTaskSelectionChanged(object sender, SelectionChangedEventArgs e)
    {
        if (_suppressTaskSelectionEvents)
            return;

        if (sender is ListView lv && lv.SelectedItem is TaskRowViewModel { SharedTask: { } selected } rowVm)
        {
            var isDark = IsDarkTheme;
            _suppressTaskSelectionEvents = true;
            try
            {
                if (!ReferenceEquals(lv, SharedActiveTasksView))
                    SharedActiveTasksView.SelectedItem = null;
                if (!ReferenceEquals(lv, SharedCompletedTasksView))
                    SharedCompletedTasksView.SelectedItem = null;
                if (!ReferenceEquals(lv, SharedGroupedCompletedTasksView))
                    SharedGroupedCompletedTasksView.SelectedItem = null;
            }
            finally
            {
                _suppressTaskSelectionEvents = false;
            }

            ClearSelectedGroupedCard(isDark);

            if (!ReferenceEquals(_selectedSharedRow, rowVm))
            {
                _selectedSharedRow?.SetSelected(false, _currentTheme.AccentBrush, isDark);
                rowVm.SetSelected(true, _currentTheme.AccentBrush, isDark);
                _selectedSharedRow = rowVm;
            }

            if (_sharedInspectorLoadedTaskId is not null
                && !string.Equals(_sharedInspectorLoadedTaskId, selected.Id, StringComparison.Ordinal))
            {
                PreserveConflictedSharedDraftIfVisible();
                if (_sharedInspectorHasUnsavedEdits || HasActiveSharedStepDraft)
                    _ = FlushSharedAutoSaveAsync();
            }
            _selectedSharedTask = selected;
            FlushScopeImmediate(UiRefreshScope.Inspector);
        }
    }

    private async Task ToggleSharedTaskCompletedAsync(string taskId)
    {
        var subject = _app.Coordinator.AuthClient.CurrentSnapshot.Subject;
        if (HasMatchingSharedSnapshot() && !string.IsNullOrWhiteSpace(subject))
        {
            var existing = _activeSharedSnapshot!.Tasks.FirstOrDefault(t => string.Equals(t.Id, taskId, StringComparison.OrdinalIgnoreCase));
            if (existing?.Value is not { } val)
                return;

            var isCompleting = !val.IsCompleted;
            var next = val with { Status = isCompleting ? TodoStatus.Completed : TodoStatus.NotStarted };
            await ExecuteSharedMutationAsync(existing.Id, existing.Version, next, subject);
        }
    }

    private async Task ToggleSharedTaskImportantAsync(string taskId)
    {
        var subject = _app.Coordinator.AuthClient.CurrentSnapshot.Subject;
        if (HasMatchingSharedSnapshot() && !string.IsNullOrWhiteSpace(subject))
        {
            var existing = _activeSharedSnapshot!.Tasks.FirstOrDefault(t => string.Equals(t.Id, taskId, StringComparison.OrdinalIgnoreCase));
            if (existing?.Value is not { } val)
                return;

            var next = val with { Importance = val.IsImportant ? TodoImportance.Normal : TodoImportance.High };
            await ExecuteSharedMutationAsync(existing.Id, existing.Version, next, subject);
        }
    }

    private void OnSharedInspectorCompleteClick(object sender, RoutedEventArgs e)
    {
        if (!HasMatchingSharedSnapshot() || _selectedSharedTask?.Value is null)
            return;
        _sharedDraftCompleted = !_sharedDraftCompleted;
        _sharedDraftStatusDirty = true;
        var isDark = IsDarkTheme;
        SharedCompleteCircle.Background = _sharedDraftCompleted ? _currentTheme.AccentBrush : TodoViewTheme.TransparentBrush;
        SharedCompleteCircle.BorderBrush = _sharedDraftCompleted
            ? _currentTheme.AccentBrush
            : (_sharedDraftImportant ? TodoViewTheme.ImportantStarBrush(isDark) : TodoViewTheme.CheckCircleBorderIdleBrush(isDark));
        SharedCompleteGlyph.Visibility = _sharedDraftCompleted ? Visibility.Visible : Visibility.Collapsed;
        ApplyInspectorStatusBadge(
            SharedInspectorStatusRow,
            SharedInspectorStatusBadge,
            SharedInspectorStatusGlyph,
            SharedInspectorStatusText,
            _sharedDraftCompleted ? TodoStatus.Completed : TodoStatus.NotStarted,
            isDark);
        MarkSharedInspectorDraftDirty();
        RequestSharedAutoSave(immediate: true);
    }

    private static void ApplyInspectorStatusBadge(
        StackPanel row,
        Border badgeBorder,
        FontIcon glyphIcon,
        TextBlock labelText,
        TodoStatus status,
        bool isDark)
    {
        var badge = TodoViewTheme.BuildSecondaryStatusBadge(status, isDark);
        if (badge is null)
        {
            row.Visibility = Visibility.Collapsed;
            return;
        }
        badgeBorder.Background = badge.BackgroundBrush;
        glyphIcon.Glyph = badge.Glyph;
        glyphIcon.Foreground = badge.ForegroundBrush;
        labelText.Text = badge.Label;
        labelText.Foreground = badge.ForegroundBrush;
        Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(badgeBorder, $"状态：{badge.Label}");
        row.Visibility = Visibility.Visible;
    }

    private void OnSharedInspectorImportantClick(object sender, RoutedEventArgs e)
    {
        if (!HasMatchingSharedSnapshot() || _selectedSharedTask?.Value is null)
            return;
        _sharedDraftImportant = !_sharedDraftImportant;
        _sharedDraftImportanceDirty = true;
        var isDark = IsDarkTheme;
        SharedImportantIcon.Glyph = _sharedDraftImportant ? "\uE735" : "\uE734";
        SharedImportantIcon.Foreground = _sharedDraftImportant ? TodoViewTheme.ImportantStarBrush(isDark) : TodoViewTheme.MutedBrush(isDark);
        MarkSharedInspectorDraftDirty();
        RequestSharedAutoSave(immediate: true);
    }

    private void OnSharedDueTodayClick(object sender, RoutedEventArgs e) =>
        SharedDuePicker.Date = new DateTimeOffset(DateTime.Today);

    private void OnSharedDueTomorrowClick(object sender, RoutedEventArgs e) =>
        SharedDuePicker.Date = new DateTimeOffset(DateTime.Today.AddDays(1));

    private void OnSharedDueClearClick(object sender, RoutedEventArgs e) =>
        SharedDuePicker.Date = null;

    private void OnSharedConflictUseLatestClick(object sender, RoutedEventArgs e)
    {
        _sharedDraftAutoSaveTimer?.Stop();
        SharedInspectorConflictBanner.Visibility = Visibility.Collapsed;
        SharedInspectorRetryBtn.Visibility = Visibility.Collapsed;
        if (_activeSharedSnapshot is { } snap
            && _selectedSharedTask is { } selected
            && _app.Coordinator.AuthClient.CurrentSnapshot.Subject is { } subject)
        {
            _failedSharedDraftsByKey.Remove(RecoverableSharedDraftKey(
                _app.Deployment.DeploymentKey,
                subject,
                snap.List.Id,
                snap.List.MembershipInstanceId,
                selected.Id));
        }
        _sharedInspectorHasUnsavedEdits = false;
        _sharedDraftStatusDirty = false;
        _sharedDraftImportanceDirty = false;
        CancelPendingSharedSavesForTask(_activeSharedSnapshot?.List.Id, _selectedSharedTask?.Id);
        _sharedDraftBaseVersion = _selectedSharedTask?.Version;
        SyncSharedInspectorFromSelection();
    }

    private async void OnSharedConflictOverwriteClick(object sender, RoutedEventArgs e)
    {
        _sharedDraftAutoSaveTimer?.Stop();
        SharedInspectorConflictBanner.Visibility = Visibility.Collapsed;
        var latestVersion = _selectedSharedTask?.Version;
        _sharedDraftBaseVersion = latestVersion;
        await FlushSharedAutoSaveAsync(expectedVersionOverride: latestVersion);
    }

    private SharedTaskValue? BuildSharedDraftValue(SharedTaskValue current)
    {
        var nextTitle = string.IsNullOrWhiteSpace(SharedInspectorTitleBox.Text)
            ? current.Title
            : SharedInspectorTitleBox.Text.Trim();
        var nextNote = string.IsNullOrWhiteSpace(SharedNoteBox.Text)
            ? null
            : new TodoBody { Content = SharedNoteBox.Text, ContentType = "text" };
        var nextDue = SharedDuePicker.Date is { } due
            ? TodoJson.EncodeDueDate(DateOnly.FromDateTime(due.DateTime))
            : null;
        var nextAssignee = SharedAssigneeCombo.SelectedItem is ComboBoxItem { Tag: string uid } && !string.IsNullOrWhiteSpace(uid)
            ? uid
            : null;
        var nextTags = TodoRepository.NormalizeTags(
            SharedTagsBox.Text.Split([',', '，', ';', '；'], StringSplitOptions.RemoveEmptyEntries));

        return current with
        {
            Title = nextTitle,
            Status = _sharedDraftStatusDirty
                ? (_sharedDraftCompleted ? TodoStatus.Completed : TodoStatus.NotStarted)
                : current.Status,
            Importance = _sharedDraftImportanceDirty
                ? (_sharedDraftImportant ? TodoImportance.High : TodoImportance.Normal)
                : current.Importance,
            Body = nextNote,
            DueDateTime = nextDue,
            AssigneeUid = nextAssignee,
            ChecklistItems = _sharedChecklistItems.Count > 0 ? _sharedChecklistItems.ToList() : null,
            Tags = nextTags.Count > 0 ? nextTags : null,
        };
    }

    private static string SharedTaskSaveKey(string listId, string taskId) => $"{listId}::{taskId}";

    private bool IsSharedTaskSaveActive(string? listId, string? taskId)
    {
        if (string.IsNullOrWhiteSpace(listId) || string.IsNullOrWhiteSpace(taskId))
            return false;
        var key = SharedTaskSaveKey(listId, taskId);
        if (_activeSharedSaveEntry is { } active
            && string.Equals(SharedTaskSaveKey(active.ListId, active.TaskId), key, StringComparison.Ordinal))
        {
            return true;
        }
        return _pendingSharedSaves.Any(item =>
            string.Equals(SharedTaskSaveKey(item.ListId, item.TaskId), key, StringComparison.Ordinal));
    }

    private void CancelPendingSharedSavesForTask(string? listId, string? taskId)
    {
        if (string.IsNullOrWhiteSpace(listId) || string.IsNullOrWhiteSpace(taskId))
            return;
        for (var i = _pendingSharedSaves.Count - 1; i >= 0; i--)
        {
            var entry = _pendingSharedSaves[i];
            if (string.Equals(entry.ListId, listId, StringComparison.Ordinal)
                && string.Equals(entry.TaskId, taskId, StringComparison.Ordinal))
            {
                _pendingSharedSaves.RemoveAt(i);
                foreach (var waiter in entry.Waiters)
                    waiter.TrySetResult(false);
            }
        }
    }

    private void CancelAllPendingSharedSaves()
    {
        foreach (var entry in _pendingSharedSaves)
        {
            foreach (var waiter in entry.Waiters)
                waiter.TrySetResult(false);
        }
        _pendingSharedSaves.Clear();
    }

    private Task<bool> FlushSharedAutoSaveAsync(int? expectedVersionOverride = null)
    {
        ApplyPendingSharedStepDraftForFlush();
        _sharedDraftAutoSaveTimer?.Stop();
        if (!expectedVersionOverride.HasValue && !_sharedInspectorHasUnsavedEdits)
            return Task.FromResult(false);

        if (!HasMatchingSharedSnapshot()
            || _selectedSharedTask?.Value is not { } current
            || _app.Coordinator.AuthClient.CurrentSnapshot.Subject is not { } subject)
        {
            return Task.FromResult(false);
        }

        if (SharedInspectorConflictBanner.Visibility == Visibility.Visible && !expectedVersionOverride.HasValue)
            return Task.FromResult(false);

        var built = BuildSharedDraftValue(current);
        if (built is null)
            return Task.FromResult(false);

        var listId = _activeSharedSnapshot!.List.Id;
        var membershipInstanceId = _activeSharedSnapshot.List.MembershipInstanceId;
        var navGeneration = _sharedNavGeneration;
        var deploymentKey = _app.Deployment.DeploymentKey;
        var taskId = _selectedSharedTask.Id;
        var expectedVersion = expectedVersionOverride ?? _sharedDraftBaseVersion ?? _selectedSharedTask.Version;
        var revision = _sharedActiveDraftRevision;
        SharedInspectorRetryBtn.Visibility = Visibility.Collapsed;
        var waiter = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);

        var existing = _pendingSharedSaves.FirstOrDefault(item =>
            string.Equals(item.DeploymentKey, deploymentKey, StringComparison.Ordinal)
            && string.Equals(item.ListId, listId, StringComparison.Ordinal)
            && string.Equals(item.TaskId, taskId, StringComparison.Ordinal)
            && string.Equals(item.Subject, subject, StringComparison.Ordinal));
        if (existing is not null)
        {
            existing.Payload = built;
            existing.Revision = revision;
            existing.StatusDirty = _sharedDraftStatusDirty;
            existing.ImportanceDirty = _sharedDraftImportanceDirty;
            if (expectedVersionOverride.HasValue)
            {
                existing.ExpectedVersion = expectedVersionOverride.Value;
                existing.HasExplicitVersionOverride = true;
            }
            existing.Waiters.Add(waiter);
        }
        else if (!expectedVersionOverride.HasValue
            && _activeSharedSaveEntry is { } active
            && string.Equals(active.DeploymentKey, deploymentKey, StringComparison.Ordinal)
            && string.Equals(active.Subject, subject, StringComparison.Ordinal)
            && string.Equals(active.ListId, listId, StringComparison.Ordinal)
            && string.Equals(active.MembershipInstanceId, membershipInstanceId, StringComparison.Ordinal)
            && string.Equals(active.TaskId, taskId, StringComparison.Ordinal)
            && active.Revision == revision)
        {
            active.Waiters.Add(waiter);
            return waiter.Task;
        }
        else
        {
            var entry = new QueuedSharedDraftSave
            {
                ListId = listId,
                MembershipInstanceId = membershipInstanceId,
                NavGeneration = navGeneration,
                DeploymentKey = deploymentKey,
                Subject = subject,
                TaskId = taskId,
                ExpectedVersion = expectedVersion,
                HasExplicitVersionOverride = expectedVersionOverride.HasValue,
                StatusDirty = _sharedDraftStatusDirty,
                ImportanceDirty = _sharedDraftImportanceDirty,
                Payload = built,
                Revision = revision,
            };
            entry.Waiters.Add(waiter);
            _pendingSharedSaves.Add(entry);
        }

        if (_activeSharedSaveLoopTask is null || _activeSharedSaveLoopTask.IsCompleted)
            _activeSharedSaveLoopTask = DrainSharedSaveQueueAsync();

        return waiter.Task;
    }

    private async Task DrainSharedSaveQueueAsync()
    {
        try
        {
            while (_pendingSharedSaves.Count > 0)
            {
                var item = _pendingSharedSaves[0];
                _pendingSharedSaves.RemoveAt(0);
                var taskKey = SharedTaskSaveKey(item.ListId, item.TaskId);
                _activeSharedSaveEntry = item;

                var isStillSameAccount = string.Equals(_app.Deployment.DeploymentKey, item.DeploymentKey, StringComparison.Ordinal)
                    && string.Equals(_app.Coordinator.AuthClient.CurrentSnapshot.Subject, item.Subject, StringComparison.Ordinal);
                if (!isStillSameAccount)
                {
                    _activeSharedSaveEntry = null;
                    foreach (var w in item.Waiters)
                        w.TrySetResult(false);
                    continue;
                }

                var versionToUse = item.ExpectedVersion;
                if (!item.HasExplicitVersionOverride
                    && _lastSavedSharedVersionByTaskKey.TryGetValue(taskKey, out var knownSavedVersion)
                    && knownSavedVersion > versionToUse)
                {
                    versionToUse = knownSavedVersion;
                }

                if (string.Equals(_selectedSharedTask?.Id, item.TaskId, StringComparison.Ordinal)
                    && string.Equals(_activeSharedSnapshot?.List.Id, item.ListId, StringComparison.Ordinal))
                {
                    SharedInspectorAutoSaveStatusText.Text = "正在保存…";
                }

                var res = await ExecuteSharedMutationForEntryAsync(
                    listId: item.ListId,
                    membershipInstanceId: item.MembershipInstanceId,
                    generation: item.NavGeneration,
                    deploymentKey: item.DeploymentKey,
                    taskId: item.TaskId,
                    expectedVersion: versionToUse,
                    value: item.Payload,
                    subject: item.Subject);
                _activeSharedSaveEntry = null;

                var isSameSelectedTask = string.Equals(_selectedSharedTask?.Id, item.TaskId, StringComparison.Ordinal)
                    && string.Equals(_activeSharedSnapshot?.List.Id, item.ListId, StringComparison.Ordinal);
                var hasNewerQueuedForTask = _pendingSharedSaves.Any(next =>
                    string.Equals(next.DeploymentKey, item.DeploymentKey, StringComparison.Ordinal)
                    && string.Equals(next.ListId, item.ListId, StringComparison.Ordinal)
                    && string.Equals(next.TaskId, item.TaskId, StringComparison.Ordinal)
                    && string.Equals(next.Subject, item.Subject, StringComparison.Ordinal));
                var recoverableKey = RecoverableSharedDraftKey(
                    item.DeploymentKey,
                    item.Subject,
                    item.ListId,
                    item.MembershipInstanceId,
                    item.TaskId);
                var isSameAccountAfter = string.Equals(_app.Deployment.DeploymentKey, item.DeploymentKey, StringComparison.Ordinal)
                    && string.Equals(_app.Coordinator.AuthClient.CurrentSnapshot.Subject, item.Subject, StringComparison.Ordinal);

                if (res.Saved)
                {
                    _failedSharedDraftsByKey.Remove(recoverableKey);
                    if (res.SavedVersion is { } savedVer)
                    {
                        _lastSavedSharedVersionByTaskKey[taskKey] = savedVer;
                        if (isSameSelectedTask)
                            _sharedDraftBaseVersion = savedVer;
                    }
                    if (isSameSelectedTask)
                    {
                        SharedInspectorConflictBanner.Visibility = Visibility.Collapsed;
                        SharedInspectorRetryBtn.Visibility = Visibility.Collapsed;
                        if (item.Revision == _sharedActiveDraftRevision && !hasNewerQueuedForTask)
                        {
                            _sharedInspectorHasUnsavedEdits = false;
                            _sharedDraftStatusDirty = false;
                            _sharedDraftImportanceDirty = false;
                            _sharedHasSavedOnce = true;
                            SharedInspectorAutoSaveStatusText.Text = "已自动保存";
                        }
                    }
                    foreach (var w in item.Waiters)
                        w.TrySetResult(true);
                }
                else if (res.VersionConflict)
                {
                    const string conflictMsg = "协作者刚刚修改了这条待办，可采用最新版本或覆盖保存当前修改：";
                    if (!hasNewerQueuedForTask && isSameAccountAfter)
                    {
                        _failedSharedDraftsByKey[recoverableKey] = new RecoverableSharedDraft(
                            item.DeploymentKey,
                            item.Subject,
                            item.ListId,
                            item.MembershipInstanceId,
                            item.TaskId,
                            versionToUse,
                            item.Payload,
                            item.StatusDirty,
                            item.ImportanceDirty,
                            IsConflict: true,
                            ConflictMessage: conflictMsg);
                    }
                    if (isSameSelectedTask)
                    {
                        SharedInspectorConflictText.Text = conflictMsg;
                        SharedInspectorConflictBanner.Visibility = Visibility.Visible;
                        SharedInspectorRetryBtn.Visibility = Visibility.Collapsed;
                        SharedInspectorAutoSaveStatusText.Text = "存在协作冲突";
                    }
                    else if (isSameAccountAfter)
                    {
                        ViewModel.StatusBannerMessage = $"共享待办「{item.Payload.Title}」保存发生版本冲突，请重新打开核对";
                    }
                    foreach (var w in item.Waiters)
                        w.TrySetResult(false);
                }
                else
                {
                    var cacheBlocked = _sharedCacheOrder.IsCacheReadBlocked($"{item.DeploymentKey}::{item.Subject}::{item.ListId}");
                    if (!hasNewerQueuedForTask && isSameAccountAfter && !cacheBlocked)
                    {
                        _failedSharedDraftsByKey[recoverableKey] = new RecoverableSharedDraft(
                            item.DeploymentKey,
                            item.Subject,
                            item.ListId,
                            item.MembershipInstanceId,
                            item.TaskId,
                            versionToUse,
                            item.Payload,
                            item.StatusDirty,
                            item.ImportanceDirty,
                            IsConflict: false,
                            ConflictMessage: null);
                    }
                    if (isSameSelectedTask)
                    {
                        SharedInspectorRetryBtn.Visibility = Visibility.Visible;
                        SharedInspectorAutoSaveStatusText.Text = "保存失败，请重试";
                    }
                    else if (isSameAccountAfter)
                    {
                        ViewModel.StatusBannerMessage = $"共享待办「{item.Payload.Title}」保存失败，请稍后重试";
                    }
                    foreach (var w in item.Waiters)
                        w.TrySetResult(false);
                }
            }
        }
        finally
        {
            _activeSharedSaveEntry = null;
            _activeSharedSaveLoopTask = null;
            if (_pendingSharedSaves.Count > 0)
                _activeSharedSaveLoopTask = DrainSharedSaveQueueAsync();
        }
    }

    private async void OnDeleteSharedInspectorClick(object sender, RoutedEventArgs e)
    {
        if (_selectedSharedTask is { } task)
            await ConfirmAndDeleteSharedTaskAsync(task);
    }

    private void ShowPersonalTaskContextMenu(FrameworkElement element, TodoTaskItem task, Windows.Foundation.Point position)
    {
        var flyout = new MenuFlyout();

        var toggleCompleteItem = new MenuFlyoutItem
        {
            Text = task.IsCompleted ? "标为未完成" : "标记完成",
            Icon = new FontIcon { Glyph = task.IsCompleted ? "\uEA3A" : "\uE73E" },
        };
        toggleCompleteItem.Click += async (_, _) =>
        {
            await ViewModel.ToggleTaskCompletedAsync(task.Id);
            FlushPendingUiSync();
        };
        flyout.Items.Add(toggleCompleteItem);

        var toggleImportantItem = new MenuFlyoutItem
        {
            Text = task.IsImportant ? "取消重要" : "标为重要",
            Icon = new FontIcon { Glyph = task.IsImportant ? "\uE734" : "\uE735" },
        };
        toggleImportantItem.Click += async (_, _) =>
        {
            await ViewModel.ToggleTaskImportantAsync(task.Id);
            FlushPendingUiSync();
        };
        flyout.Items.Add(toggleImportantItem);

        var inMyDay = task.IsInMyDay(ViewModel.Today);
        var toggleMyDayItem = new MenuFlyoutItem
        {
            Text = inMyDay ? "移出我的一天" : "添加到我的一天",
            Icon = new FontIcon { Glyph = "\uE706" },
        };
        toggleMyDayItem.Click += async (_, _) =>
        {
            await ViewModel.ToggleTaskMyDayAsync(task.Id);
            FlushPendingUiSync();
        };
        flyout.Items.Add(toggleMyDayItem);

        flyout.Items.Add(new MenuFlyoutSeparator());

        var dueTodayItem = new MenuFlyoutItem
        {
            Text = "设为今天到期",
            Icon = new FontIcon { Glyph = "\uE787" },
        };
        dueTodayItem.Click += async (_, _) =>
        {
            await ViewModel.SetTaskDueDateAsync(task.Id, ViewModel.Today);
            FlushPendingUiSync();
        };
        flyout.Items.Add(dueTodayItem);

        var dueTomorrowItem = new MenuFlyoutItem
        {
            Text = "设为明天到期",
            Icon = new FontIcon { Glyph = "\uE787" },
        };
        dueTomorrowItem.Click += async (_, _) =>
        {
            await ViewModel.SetTaskDueDateAsync(task.Id, ViewModel.Today.AddDays(1));
            FlushPendingUiSync();
        };
        flyout.Items.Add(dueTomorrowItem);

        if (task.DueDate.HasValue)
        {
            var clearDueItem = new MenuFlyoutItem
            {
                Text = "清除截止日期",
                Icon = new FontIcon { Glyph = "\uE894" },
            };
            clearDueItem.Click += async (_, _) =>
            {
                await ClearPersonalTaskDueDateWithUndoAsync(task);
            };
            flyout.Items.Add(clearDueItem);
        }

        flyout.Items.Add(new MenuFlyoutSeparator());

        var moveSub = new MenuFlyoutSubItem
        {
            Text = "移动到清单",
            Icon = new FontIcon { Glyph = "\uE8DE" },
        };
        var isInbox = string.IsNullOrWhiteSpace(task.ListId);
        var inboxMoveItem = new ToggleMenuFlyoutItem
        {
            Text = "任务 (收件箱)",
            IsChecked = isInbox,
        };
        inboxMoveItem.Click += async (_, _) =>
        {
            await MovePersonalTaskToListWithUndoAsync(task.Id, null);
        };
        moveSub.Items.Add(inboxMoveItem);
        if (ViewModel.CustomLists.Count > 0)
            moveSub.Items.Add(new MenuFlyoutSeparator());
        foreach (var list in ViewModel.CustomLists)
        {
            var isCurrent = string.Equals(task.ListId, list.Id, StringComparison.OrdinalIgnoreCase);
            var listMoveItem = new ToggleMenuFlyoutItem
            {
                Text = list.Title,
                IsChecked = isCurrent,
            };
            var targetListId = list.Id;
            listMoveItem.Click += async (_, _) =>
            {
                await MovePersonalTaskToListWithUndoAsync(task.Id, targetListId);
            };
            moveSub.Items.Add(listMoveItem);
        }
        flyout.Items.Add(moveSub);

        flyout.Items.Add(new MenuFlyoutSeparator());

        var multiSelectItem = new MenuFlyoutItem
        {
            Text = "多选待办",
            Icon = new FontIcon { Glyph = "\uE762" },
        };
        multiSelectItem.Click += (_, _) =>
        {
            _isMultiSelectMode = true;
            _selectedTaskIds.Clear();
            _selectedTaskIds.Add(task.Id);
            RefreshMultiSelectRowsVisual();
            SyncMultiSelectBarUi();
        };
        flyout.Items.Add(multiSelectItem);

        flyout.Items.Add(new MenuFlyoutSeparator());

        var deleteItem = new MenuFlyoutItem
        {
            Text = "删除待办",
            Icon = new FontIcon { Glyph = "\uE74D" },
        };
        deleteItem.Click += async (_, _) =>
        {
            var confirm = new ContentDialog
            {
                Title = "删除这条待办？",
                Content = $"「{task.Title}」将被标记为已删除并同步到其他设备。",
                PrimaryButtonText = "删除",
                CloseButtonText = "取消",
                DefaultButton = ContentDialogButton.Close,
                XamlRoot = RootGrid.XamlRoot,
            };
            if (await confirm.ShowAsync() == ContentDialogResult.Primary)
            {
                await ViewModel.DeleteTaskAsync(task.Id);
                FlushPendingUiSync();
            }
        };
        flyout.Items.Add(deleteItem);

        flyout.ShowAt(element, position);
    }

    private void ShowSharedTaskContextMenu(FrameworkElement element, SharedTaskRecord task, Windows.Foundation.Point position)
    {
        if (_activeSharedSnapshot is null)
            return;

        var subject = _app.Coordinator.AuthClient.CurrentSnapshot.Subject;
        if (string.IsNullOrWhiteSpace(subject))
            return;

        var flyout = new MenuFlyout();

        var toggleCompleteItem = new MenuFlyoutItem
        {
            Text = task.IsCompleted ? "标为未完成" : "标记完成",
            Icon = new FontIcon { Glyph = task.IsCompleted ? "\uEA3A" : "\uE73E" },
        };
        toggleCompleteItem.Click += async (_, _) =>
        {
            if (task.Value is { } val)
            {
                var next = val with { Status = val.IsCompleted ? TodoStatus.NotStarted : TodoStatus.Completed };
                await ExecuteSharedMutationAsync(task.Id, task.Version, next, subject);
            }
        };
        flyout.Items.Add(toggleCompleteItem);

        var toggleImportantItem = new MenuFlyoutItem
        {
            Text = task.IsImportant ? "取消重要" : "标为重要",
            Icon = new FontIcon { Glyph = task.IsImportant ? "\uE734" : "\uE735" },
        };
        toggleImportantItem.Click += async (_, _) =>
        {
            if (task.Value is { } val)
            {
                var next = val with { Importance = val.IsImportant ? TodoImportance.Normal : TodoImportance.High };
                await ExecuteSharedMutationAsync(task.Id, task.Version, next, subject);
            }
        };
        flyout.Items.Add(toggleImportantItem);

        if (_activeSharedSnapshot.List.CanDeleteTask(task, subject))
        {
            flyout.Items.Add(new MenuFlyoutSeparator());
            var deleteItem = new MenuFlyoutItem
            {
                Text = "删除共享待办",
                Icon = new FontIcon { Glyph = "\uE74D" },
            };
            deleteItem.Click += async (_, _) => await ConfirmAndDeleteSharedTaskAsync(task);
            flyout.Items.Add(deleteItem);
        }

        flyout.ShowAt(element, position);
    }

    private async Task ConfirmAndDeleteSharedTaskAsync(SharedTaskRecord task)
    {
        var subject = _app.Coordinator.AuthClient.CurrentSnapshot.Subject;
        if (!HasMatchingSharedSnapshot() || string.IsNullOrWhiteSpace(subject))
            return;

        var snapshot = _activeSharedSnapshot!;
        var listId = snapshot.List.Id;
        var deploymentKey = _app.Deployment.DeploymentKey;
        var generation = _sharedNavGeneration;
        if (_sharedCacheOrder.IsCacheReadBlocked($"{deploymentKey}::{subject}::{listId}"))
            return;
        if (!snapshot.List.CanDeleteTask(task, subject))
            return;

        var confirm = new ContentDialog
        {
            Title = "删除这条共享待办？",
            Content = $"删除「{task.Title}」后，所有成员都将同步移除且无法撤销。",
            PrimaryButtonText = "删除",
            CloseButtonText = "取消",
            DefaultButton = ContentDialogButton.Close,
            XamlRoot = RootGrid.XamlRoot,
        };
        ContentDialogResult result;
        RegisterActiveSharedListDialog(deploymentKey, subject, listId, confirm);
        try
        {
            result = await confirm.ShowAsync();
        }
        finally
        {
            UnregisterActiveSharedListDialog(confirm);
        }
        if (result == ContentDialogResult.Primary && IsCurrentSharedRequest(generation, listId, deploymentKey, subject))
        {
            CancelPendingSharedSavesForTask(listId, task.Id);
            _failedSharedDraftsByKey.Remove(RecoverableSharedDraftKey(
                deploymentKey,
                subject,
                listId,
                snapshot.List.MembershipInstanceId,
                task.Id));
            if (_selectedSharedTask is not null && string.Equals(_selectedSharedTask.Id, task.Id, StringComparison.Ordinal))
                _selectedSharedTask = null;
            await ExecuteSharedMutationAsync(task.Id, task.Version, value: null, subject);
        }
    }

    private Task<SharedMutationResult> ExecuteSharedMutationAsync(string taskId, int expectedVersion, SharedTaskValue? value, string subject)
    {
        if (!HasMatchingSharedSnapshot())
            return Task.FromResult(new SharedMutationResult(false, null, false));

        var snapshot = _activeSharedSnapshot!;
        return ExecuteSharedMutationForEntryAsync(
            listId: snapshot.List.Id,
            membershipInstanceId: snapshot.List.MembershipInstanceId,
            generation: _sharedNavGeneration,
            deploymentKey: _app.Deployment.DeploymentKey,
            taskId: taskId,
            expectedVersion: expectedVersion,
            value: value,
            subject: subject);
    }

    private async Task<SharedMutationResult> ExecuteSharedMutationForEntryAsync(
        string listId,
        string membershipInstanceId,
        long generation,
        string deploymentKey,
        string taskId,
        int expectedVersion,
        SharedTaskValue? value,
        string subject)
    {
        if (!string.Equals(_app.Deployment.DeploymentKey, deploymentKey, StringComparison.Ordinal)
            || !string.Equals(_app.Coordinator.AuthClient.CurrentSnapshot.Subject, subject, StringComparison.Ordinal))
        {
            return new SharedMutationResult(false, null, false);
        }

        var seq = _sharedCacheOrder.NextSequence();
        var originStore = _app.GetActiveSharedListsStoreForPartition(deploymentKey, subject);
        var previous = IsCurrentSharedRequest(generation, listId, deploymentKey, subject)
            && _activeSharedSnapshot?.List.MembershipInstanceId == membershipInstanceId
            ? _activeSharedSnapshot.Tasks.FirstOrDefault(t => t.Id == taskId && t.Version == expectedVersion && t.DeletedAt is null)?.Value
            : null;
        try
        {
            var outcome = await _app.SharedApiClient.MutateTaskAsync(
                listId,
                Guid.NewGuid().ToString("D").ToLowerInvariant(),
                taskId,
                membershipInstanceId,
                expectedVersion,
                value,
                subject);
            if (IsCurrentSharedRequest(generation, listId, deploymentKey, subject))
                await LoadSharedSnapshotAsync(listId, forceRefresh: true);
            if (outcome.Task is { DeletedAt: null }
                && SharedChecklistHelper.HasConfirmedCompletion(previous, value, outcome.Task.Value)
                && IsCurrentSharedRequest(generation, listId, deploymentKey, subject)
                && _activeSharedSnapshot?.List.MembershipInstanceId == membershipInstanceId)
            {
                var isSuperseded = false;
                var snapshotRevision = ParseSharedRevision(_activeSharedSnapshot.List.ListRevision);
                var outcomeRevision = ParseSharedRevision(outcome.ListRevision);
                var current = _activeSharedSnapshot.Tasks.FirstOrDefault(t => t.Id == taskId);
                if (snapshotRevision.HasValue && outcomeRevision.HasValue)
                {
                    if (snapshotRevision.Value >= outcomeRevision.Value)
                    {
                        isSuperseded = current is null
                            || current.DeletedAt is not null
                            || current.Version > outcome.Task.Version
                            || !SharedChecklistHelper.HasConfirmedCompletion(previous, value, current.Value);
                    }
                }
                else if (current is not null)
                {
                    isSuperseded = current.DeletedAt is not null
                        || current.Version > outcome.Task.Version
                        || !SharedChecklistHelper.HasConfirmedCompletion(previous, value, current.Value);
                }
                if (!isSuperseded)
                    CompletionSound.Play();
            }
            return new SharedMutationResult(true, outcome.Task?.Version, false);
        }
        catch (SharedApiException ex) when (ex.Code == "not_a_member")
        {
            await HandleSharedMembershipRevokedAsync(listId, deploymentKey, subject, seq, ex.Message, originStore: originStore);
        }
        catch (SharedApiException ex) when (ex.Code == "version_conflict")
        {
            if (IsCurrentSharedRequest(generation, listId, deploymentKey, subject))
            {
                ViewModel.StatusBannerMessage = ex.Message;
                await LoadSharedSnapshotAsync(listId, forceRefresh: true);
            }
            return new SharedMutationResult(false, null, true);
        }
        catch (Exception ex)
        {
            if (IsCurrentSharedRequest(generation, listId, deploymentKey, subject))
                ViewModel.StatusBannerMessage = $"共享清单更新失败：{ex.Message}";
        }
        return new SharedMutationResult(false, null, false);
    }

    private TodoTaskViewMode GetCurrentSharedViewMode(string listId) =>
        _sharedViewModeByListId.TryGetValue(ViewModel.ViewPreferenceKey($"shared:{listId}"), out var mode)
            ? mode
            : _sharedViewModeByListId.GetValueOrDefault(listId, TodoTaskViewMode.Flat);

    private void LoadPersistedViewModes()
    {
        try
        {
            if (!File.Exists(ViewModesSettingsPath))
                return;
            var json = File.ReadAllText(ViewModesSettingsPath);
            var persisted = JsonSerializer.Deserialize<PersistedViewModes>(json);
            if (persisted is null)
                return;

            ViewModel.LoadViewModes(persisted.Personal);
            ViewModel.LoadSortOptions(persisted.Sort);
            _sharedViewModeByListId.Clear();
            foreach (var (listId, modeRaw) in persisted.Shared)
            {
                if (!string.IsNullOrWhiteSpace(listId))
                {
                    _sharedViewModeByListId[listId] = string.Equals(modeRaw, "byTag", StringComparison.OrdinalIgnoreCase)
                        ? TodoTaskViewMode.ByTag
                        : TodoTaskViewMode.Flat;
                }
            }
        }
        catch
        {
            // Ignore malformed local view-mode preferences and start with defaults.
        }
    }

    private void SavePersistedViewModes()
    {
        try
        {
            var payload = new PersistedViewModes
            {
                Personal = new Dictionary<string, string>(ViewModel.ExportViewModes(), StringComparer.Ordinal),
                Sort = new Dictionary<string, TodoTaskSortOptions>(ViewModel.ExportSortOptions(), StringComparer.OrdinalIgnoreCase),
                Shared = _sharedViewModeByListId.ToDictionary(
                    kvp => kvp.Key,
                    kvp => kvp.Value == TodoTaskViewMode.ByTag ? "byTag" : "flat",
                    StringComparer.Ordinal),
            };
            var json = JsonSerializer.Serialize(payload);
            Interlocked.Exchange(ref _pendingViewModesJson, json);
            _ = Task.Run(FlushPendingViewModesWritesAsync);
        }
        catch
        {
            // Ignore IO errors when saving non-critical UI preferences.
        }
    }

    private async Task FlushPendingViewModesWritesAsync()
    {
        await _viewModesSaveGate.WaitAsync().ConfigureAwait(false);
        try
        {
            while (Interlocked.Exchange(ref _pendingViewModesJson, null) is { } nextJson)
            {
                var dir = System.IO.Path.GetDirectoryName(ViewModesSettingsPath);
                if (!string.IsNullOrWhiteSpace(dir))
                    Directory.CreateDirectory(dir);
                var tmpPath = $"{ViewModesSettingsPath}.tmp";
                await File.WriteAllTextAsync(tmpPath, nextJson).ConfigureAwait(false);
                File.Move(tmpPath, ViewModesSettingsPath, overwrite: true);
            }
        }
        catch
        {
            // Ignore IO errors when saving non-critical UI preferences.
        }
        finally
        {
            _viewModesSaveGate.Release();
        }
    }

    private static string GetSortModeLabel(TodoSortMode mode) => mode switch
    {
        TodoSortMode.Manual => "手动排序",
        TodoSortMode.DueDate => "按截止日期",
        TodoSortMode.Importance => "按重要性",
        TodoSortMode.Updated => "最近更新",
        TodoSortMode.Created => "按创建时间",
        _ => "默认排序",
    };

    private static string? FormatDetailTimestamp(string? iso)
    {
        var parsed = CompletedCleanupTimestampHelper.ParseTimestamp(iso)?.ToLocalTime();
        if (parsed is null)
            return null;
        var localNow = DateTimeOffset.Now;
        var format = parsed.Value.Year == localNow.Year ? "M月d日 HH:mm" : "yyyy年M月d日 HH:mm";
        return parsed.Value.ToString(format, System.Globalization.CultureInfo.GetCultureInfo("zh-CN"));
    }

    private void OnTaskViewOptionClick(object sender, RoutedEventArgs e)
    {
        if (sender is not ToggleMenuFlyoutItem item || item.Tag is not string tag
            || (_isSharedMode && !HasMatchingSharedSnapshot()))
            return;

        var listId = _isSharedMode ? _activeSharedSnapshot!.List.Id : null;
        void ApplyOption()
        {
            if (listId is not null && _sharedViewModeByListId.Remove(listId, out var legacy))
                _sharedViewModeByListId.TryAdd(ViewModel.ViewPreferenceKey($"shared:{listId}"), legacy);
            if (tag is "Flat" or "ByTag")
            {
                var group = tag == "ByTag" ? TodoTaskViewMode.ByTag : TodoTaskViewMode.Flat;
                if (listId is null)
                    ViewModel.SetViewMode(group);
                else
                    _sharedViewModeByListId[ViewModel.ViewPreferenceKey($"shared:{listId}")] = group;
            }
            else
            {
                var sort = ViewModel.GetSortOptions(listId);
                if (tag == "IgnoreOrganizing" && sort.Mode == TodoSortMode.Updated)
                    ViewModel.SetSortOptions(sort with { IgnoreOrganizing = !sort.IgnoreOrganizing }, listId);
                else if (Enum.TryParse<TodoSortMode>(tag, out var mode))
                    ViewModel.SetSortOptions(sort with { Mode = mode }, listId);
            }
            SavePersistedViewModes();
        }

        if (listId is not null)
        {
            ApplyOption();
            PopulateSharedTasks();
        }
        else
        {
            RunBatchedUiAction(ApplyOption, UiRefreshScope.HeaderAndTheme | UiRefreshScope.TaskList,
                forceContentTransition: true);
        }
    }

    private void RebuildPersonalTagFilterStrip(string viewKey, bool isDark)
    {
        if (ViewModel.CurrentFilter == TodoSmartFilter.Tag)
        {
            if (TagFilterStripPanel.Children.Count > 0)
                TagFilterStripPanel.Children.Clear();
            TagFilterStripScroll.Visibility = Visibility.Collapsed;
            _lastTagFilterStripSignature = $"{viewKey}:collapsed";
            return;
        }

        var tags = ViewModel.CurrentViewTags;
        var uncategorized = ViewModel.UncategorizedCount;
        if (tags.Count == 0 && uncategorized == 0 && ViewModel.InViewTagFilter.IsAll)
        {
            if (TagFilterStripPanel.Children.Count > 0)
                TagFilterStripPanel.Children.Clear();
            TagFilterStripScroll.Visibility = Visibility.Collapsed;
            _lastTagFilterStripSignature = $"{viewKey}:empty:{isDark}";
            return;
        }

        var signature = BuildTagFilterStripSignature(viewKey, isDark, ViewModel.InViewTagFilter, uncategorized, tags);
        if (string.Equals(_lastTagFilterStripSignature, signature, StringComparison.Ordinal))
        {
            TagFilterStripScroll.Visibility = Visibility.Visible;
            return;
        }

        _lastTagFilterStripSignature = signature;
        TagFilterStripPanel.Children.Clear();
        PopulateTagFilterChips(
            activeFilter: ViewModel.InViewTagFilter,
            tags: tags,
            uncategorizedCount: uncategorized,
            isDark: isDark,
            onSelect: filter =>
            {
                RunBatchedUiAction(
                    () => ViewModel.SetInViewTagFilter(filter),
                    UiRefreshScope.TagFilterStrip | UiRefreshScope.TaskList | UiRefreshScope.HeaderAndTheme | UiRefreshScope.Autocomplete);
            });
    }

    private void RebuildSharedTagFilterStrip(string viewKey, bool isDark)
    {
        if (!HasMatchingSharedSnapshot())
        {
            if (TagFilterStripPanel.Children.Count > 0)
                TagFilterStripPanel.Children.Clear();
            TagFilterStripScroll.Visibility = Visibility.Collapsed;
            _lastTagFilterStripSignature = null;
            return;
        }

        var (tags, uncategorized) = ComputeSharedActiveTagCounts();
        if (tags.Count == 0 && uncategorized == 0 && _sharedTagFilter.IsAll)
        {
            if (TagFilterStripPanel.Children.Count > 0)
                TagFilterStripPanel.Children.Clear();
            TagFilterStripScroll.Visibility = Visibility.Collapsed;
            _lastTagFilterStripSignature = $"{viewKey}:empty:{isDark}";
            return;
        }

        var signature = BuildTagFilterStripSignature(viewKey, isDark, _sharedTagFilter, uncategorized, tags);
        if (string.Equals(_lastTagFilterStripSignature, signature, StringComparison.Ordinal))
        {
            TagFilterStripScroll.Visibility = Visibility.Visible;
            return;
        }

        _lastTagFilterStripSignature = signature;
        TagFilterStripPanel.Children.Clear();
        PopulateTagFilterChips(
            activeFilter: _sharedTagFilter,
            tags: tags,
            uncategorizedCount: uncategorized,
            isDark: isDark,
            onSelect: filter =>
            {
                _sharedTagFilter = filter;
                PopulateSharedTasks();
            });
    }

    private static string BuildTagFilterStripSignature(
        string viewKey,
        bool isDark,
        TodoTagFilter activeFilter,
        int uncategorizedCount,
        IReadOnlyList<TodoTagCountItem> tags)
    {
        var tagsPart = string.Join(',', tags.Select(t => $"{t.Label}:{t.Count}"));
        return $"{viewKey}|{isDark}|{activeFilter.Kind}:{activeFilter.SelectedTagString ?? ""}|{uncategorizedCount}|{tagsPart}";
    }

    private void PopulateTagFilterChips(
        TodoTagFilter activeFilter,
        IReadOnlyList<TodoTagCountItem> tags,
        int uncategorizedCount,
        bool isDark,
        Action<TodoTagFilter> onSelect)
    {
        TagFilterStripScroll.Visibility = Visibility.Visible;

        void AddChip(string label, TodoTagFilter filter, Windows.UI.Color? dotColor)
        {
            var isActive = activeFilter.Equals(filter);
            var chipColor = dotColor ?? _currentTheme.AccentColor;
            var contentStack = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 6 };
            if (dotColor.HasValue)
            {
                contentStack.Children.Add(new Ellipse
                {
                    Width = 7,
                    Height = 7,
                    Fill = TodoViewTheme.Brush(isActive ? Colors.White : dotColor.Value),
                    VerticalAlignment = VerticalAlignment.Center,
                });
            }

            contentStack.Children.Add(new TextBlock
            {
                Text = label,
                FontSize = 12,
                FontWeight = isActive ? FontWeights.SemiBold : FontWeights.Normal,
                Foreground = isActive
                    ? TodoViewTheme.WhiteBrush
                    : (Application.Current.Resources["TextFillColorPrimaryBrush"] as Brush ?? TodoViewTheme.MutedBrush(isDark)),
                VerticalAlignment = VerticalAlignment.Center,
            });

            var btn = new Button
            {
                Content = contentStack,
                Padding = new Thickness(12, 5, 12, 5),
                CornerRadius = new CornerRadius(14),
                Background = isActive
                    ? TodoViewTheme.Brush(chipColor)
                    : (Application.Current.Resources["CardBackgroundFillColorDefaultBrush"] as Brush ?? TodoViewTheme.TransparentBrush),
                BorderBrush = isActive
                    ? TodoViewTheme.Brush(chipColor)
                    : TodoViewTheme.CardStrokeBrush(isDark),
                BorderThickness = new Thickness(1),
            };
            btn.Click += (_, _) => onSelect(filter);
            TagFilterStripPanel.Children.Add(btn);
        }

        AddChip("全部", TodoTagFilter.All, null);
        if (uncategorizedCount > 0 || activeFilter.Kind == TodoTagFilterKind.Uncategorized)
            AddChip($"未分类 ({uncategorizedCount})", TodoTagFilter.Uncategorized, null);

        foreach (var item in tags)
            AddChip($"#{item.Label} ({item.Count})", TodoTagFilter.ForTag(item.Label), TodoViewTheme.GetTagColor(item.Label, isDark));
    }

    private (IReadOnlyList<TodoTagCountItem> Tags, int UncategorizedCount) ComputeSharedActiveTagCounts()
    {
        if (_activeSharedSnapshot is null)
            return (Array.Empty<TodoTagCountItem>(), 0);

        var counts = new Dictionary<string, (string Label, int Count)>(StringComparer.Ordinal);
        var uncategorized = 0;

        foreach (var task in _activeSharedSnapshot.Tasks)
        {
            if (task.DeletedAt is not null || task.Value is null || task.IsCompleted)
                continue;
            var cleanTags = TodoTagHelper.ReadTaskTags(task.Value.Tags);
            if (cleanTags.Count == 0)
            {
                uncategorized++;
                continue;
            }

            foreach (var tag in cleanTags)
            {
                var key = TodoTagHelper.TagKey(tag);
                if (counts.TryGetValue(key, out var existing))
                    counts[key] = (existing.Label, existing.Count + 1);
                else
                    counts[key] = (tag, 1);
            }
        }

        var sorted = counts.Values
            .OrderByDescending(v => v.Count)
            .ThenBy(v => v.Label, StringComparer.OrdinalIgnoreCase)
            .Select(v => new TodoTagCountItem(v.Label, v.Count))
            .ToArray();
        return (sorted, uncategorized);
    }

    private void RebuildQuickAddAutocomplete(bool isDark)
    {
        var rawText = QuickAddBox.Text ?? "";
        if (string.IsNullOrEmpty(rawText))
        {
            if (!_hasLastAutocompleteQuery)
                return;
            QuickAddAutocompletePanel.Children.Clear();
            QuickAddAutocompleteScroll.Visibility = Visibility.Collapsed;
            _hasLastAutocompleteQuery = false;
            return;
        }

        QuickAddAutocompletePanel.Children.Clear();
        var trailing = TodoTagHelper.DetectTrailingTagQuery(rawText);
        if (trailing is null)
        {
            QuickAddAutocompleteScroll.Visibility = Visibility.Collapsed;
            _hasLastAutocompleteQuery = false;
            return;
        }

        _hasLastAutocompleteQuery = true;

        IReadOnlyList<string>? pinnedTags = null;
        IEnumerable<string> existingTags;
        if (_isSharedMode && _activeSharedSnapshot is not null)
        {
            pinnedTags = _activeSharedSnapshot.List.GroupTags;
            existingTags = _activeSharedSnapshot.Tasks
                .Where(t => t.DeletedAt is null && t.Value is not null)
                .SelectMany(t => t.Value!.Tags ?? Array.Empty<string>());
        }
        else
        {
            existingTags = ViewModel.CurrentViewTags.Select(t => t.Label).Concat(ViewModel.Tags);
        }

        var candidates = TodoTagHelper.AutocompleteCandidates(trailing.Query, pinnedTags, existingTags);
        if (candidates.Count == 0)
        {
            QuickAddAutocompleteScroll.Visibility = Visibility.Collapsed;
            return;
        }

        var secondaryBrush = TodoViewTheme.MutedBrush(isDark);
        QuickAddAutocompletePanel.Children.Add(new TextBlock
        {
            Text = "建议标签：",
            VerticalAlignment = VerticalAlignment.Center,
            Foreground = secondaryBrush,
            Style = Application.Current.Resources["CaptionTextBlockStyle"] as Style,
        });

        foreach (var candidate in candidates)
        {
            var tagName = candidate;
            var tagColor = TodoViewTheme.GetTagColor(tagName, isDark);
            var chipStack = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 5 };
            chipStack.Children.Add(new Ellipse
            {
                Width = 6,
                Height = 6,
                Fill = TodoViewTheme.Brush(tagColor),
                VerticalAlignment = VerticalAlignment.Center,
            });
            chipStack.Children.Add(new TextBlock
            {
                Text = $"#{tagName}",
                FontSize = 12,
                Foreground = TodoViewTheme.Brush(tagColor),
                VerticalAlignment = VerticalAlignment.Center,
            });

            var btn = new Button
            {
                Content = chipStack,
                Padding = new Thickness(9, 4, 9, 4),
                CornerRadius = new CornerRadius(12),
                Background = TodoViewTheme.Brush(TodoViewTheme.WithAlpha(tagColor, isDark ? (byte)36 : (byte)22)),
                BorderThickness = new Thickness(0),
            };
            btn.Click += (_, _) =>
            {
                var next = TodoTagHelper.ApplyTagAutocomplete(QuickAddBox.Text ?? "", tagName);
                QuickAddBox.Text = next;
                QuickAddBox.SelectionStart = next.Length;
                QuickAddBox.Focus(FocusState.Programmatic);
            };
            QuickAddAutocompletePanel.Children.Add(btn);
        }

        QuickAddAutocompleteScroll.Visibility = Visibility.Visible;
    }

    private void RebuildPersonalPlannedSections(IReadOnlyList<PlannedTaskSection> sections, bool isDark, DateOnly today)
    {
        PersonalGroupedTasksPanel.Children.Clear();
        _selectedGroupedCardBorder = null;
        var selectedId = ViewModel.SelectedTask?.Id;
        var secondaryBrush = TodoViewTheme.MutedBrush(isDark);

        foreach (var section in sections)
        {
            var content = new StackPanel { Spacing = 8 };
            var headerGrid = new Grid { ColumnSpacing = 8 };
            headerGrid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            headerGrid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });

            var titleStack = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8, VerticalAlignment = VerticalAlignment.Center };
            var titleBlock = new TextBlock
            {
                Text = section.Label,
                FontWeight = FontWeights.SemiBold,
                FontSize = 13,
            };
            if (section.Horizon == PlannedHorizon.Overdue && Application.Current.Resources.TryGetValue("SystemFillColorCriticalBrush", out var errRes) && errRes is Brush errBrush)
                titleBlock.Foreground = errBrush;
            titleStack.Children.Add(titleBlock);
            titleStack.Children.Add(new TextBlock
            {
                Text = section.Tasks.Count.ToString(),
                Foreground = secondaryBrush,
                Style = Application.Current.Resources["CaptionTextBlockStyle"] as Style,
                VerticalAlignment = VerticalAlignment.Center,
            });
            Grid.SetColumn(titleStack, 0);
            headerGrid.Children.Add(titleStack);

            if (section.Horizon == PlannedHorizon.Overdue && section.Tasks.Count > 0)
            {
                var actionsStack = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 6 };
                var rescheduleBtn = new Button
                {
                    Content = "全部顺延到今天",
                    Padding = new Thickness(10, 4, 10, 4),
                    FontSize = 12,
                };
                Microsoft.UI.Xaml.Automation.AutomationProperties.SetAutomationId(rescheduleBtn, "OverdueRescheduleTodayButton");
                var clearBtn = new Button
                {
                    Content = "全部清除截止日期",
                    Padding = new Thickness(10, 4, 10, 4),
                    FontSize = 12,
                };
                Microsoft.UI.Xaml.Automation.AutomationProperties.SetAutomationId(clearBtn, "OverdueClearDueDateButton");
                var capturedTasks = section.Tasks.ToList();
                rescheduleBtn.Click += async (_, _) => await RescheduleOverdueTasksToTodayAsync(capturedTasks);
                clearBtn.Click += async (_, _) => await RequestClearOverdueTasksDueDateAsync(capturedTasks);
                actionsStack.Children.Add(rescheduleBtn);
                actionsStack.Children.Add(clearBtn);
                Grid.SetColumn(actionsStack, 1);
                headerGrid.Children.Add(actionsStack);
            }

            content.Children.Add(headerGrid);

            var rowsStack = new StackPanel { Spacing = 5 };
            foreach (var task in section.Tasks)
            {
                var isSelected = string.Equals(task.Id, selectedId, StringComparison.OrdinalIgnoreCase);
                var isMultiSelected = _isMultiSelectMode && _selectedTaskIds.Contains(task.Id);
                var rowVm = TaskRowViewModel.FromPersonal(
                    task,
                    _currentTheme,
                    ViewModel.CurrentFilter,
                    ViewModel.ResolveListTitle,
                    today,
                    isSelected,
                    isDark,
                    _isMultiSelectMode,
                    isMultiSelected);
                rowsStack.Children.Add(BuildGroupedTaskRow(
                    rowVm,
                    isDark,
                    onSelect: cardBorder =>
                    {
                        if (_isMultiSelectMode)
                        {
                            if (!_selectedTaskIds.Add(task.Id))
                                _selectedTaskIds.Remove(task.Id);
                            SyncMultiSelectBarUi();
                            FlushScopeImmediate(UiRefreshScope.TaskList);
                            return;
                        }
                        SelectGroupedTaskCard(cardBorder, IsDarkTheme);
                        RunBatchedUiAction(() => ViewModel.SelectTask(task), UiRefreshScope.Inspector);
                    }));
            }
            content.Children.Add(rowsStack);

            PersonalGroupedTasksPanel.Children.Add(new Border
            {
                CornerRadius = new CornerRadius(10),
                BorderThickness = new Thickness(1),
                Padding = new Thickness(14, 12, 14, 12),
                BorderBrush = TodoViewTheme.CardStrokeBrush(isDark),
                Background = Application.Current.Resources["CardBackgroundFillColorSecondaryBrush"] as Brush
                    ?? Application.Current.Resources["CardBackgroundFillColorDefaultBrush"] as Brush,
                Child = content,
            });
        }
    }

    private void RebuildPersonalGroupedTasks(IReadOnlyList<TagGroupBucket<TodoTaskItem>> groups, bool isDark, DateOnly today)
    {
        PersonalGroupedTasksPanel.Children.Clear();
        _selectedGroupedCardBorder = null;
        var selectedId = ViewModel.SelectedTask?.Id;

        foreach (var group in groups)
        {
            var draftKey = $"personal:{ViewModel.ActiveViewKey}:{group.Label}";
            var card = BuildTagGroupCard(
                group: group,
                draftKey: draftKey,
                isDark: isDark,
                buildRow: task =>
                {
                    var isSelected = string.Equals(task.Id, selectedId, StringComparison.OrdinalIgnoreCase);
                    var isMultiSelected = _isMultiSelectMode && _selectedTaskIds.Contains(task.Id);
                    var rowVm = TaskRowViewModel.FromPersonal(
                        task,
                        _currentTheme,
                        ViewModel.CurrentFilter,
                        ViewModel.ResolveListTitle,
                        today,
                        isSelected,
                        isDark,
                        _isMultiSelectMode,
                        isMultiSelected);
                    return BuildGroupedTaskRow(
                        rowVm,
                        isDark,
                        onSelect: cardBorder =>
                        {
                            if (_isMultiSelectMode)
                            {
                                if (!_selectedTaskIds.Add(task.Id))
                                    _selectedTaskIds.Remove(task.Id);
                                SyncMultiSelectBarUi();
                                FlushScopeImmediate(UiRefreshScope.TaskList);
                                return;
                            }
                            SelectGroupedTaskCard(cardBorder, IsDarkTheme);
                            RunBatchedUiAction(() => ViewModel.SelectTask(task), UiRefreshScope.Inspector);
                        });
                },
                onInlineQuickAdd: group.IsUncategorized
                    ? null
                    : text => ViewModel.QuickAddTaskAsync(text, new[] { group.Label }));
            PersonalGroupedTasksPanel.Children.Add(card);
        }
    }

    private void RebuildSharedGroupedTasks(IReadOnlyList<TagGroupBucket<SharedTaskRecord>> groups, bool isDark, DateOnly today)
    {
        SharedGroupedTasksPanel.Children.Clear();
        _selectedGroupedCardBorder = null;
        if (_activeSharedSnapshot is null)
            return;

        var selectedId = _selectedSharedTask?.Id;
        var memberNames = BuildSharedMemberNameLookup();

        foreach (var group in groups)
        {
            var draftKey = $"shared:{_activeSharedSnapshot.List.Id}:{group.Label}";
            var card = BuildTagGroupCard(
                group: group,
                draftKey: draftKey,
                isDark: isDark,
                buildRow: task =>
                {
                    var isSelected = string.Equals(task.Id, selectedId, StringComparison.Ordinal);
                    var rowVm = TaskRowViewModel.FromShared(task, _currentTheme, memberNames, today, isSelected, isDark);
                    return BuildGroupedTaskRow(
                        rowVm,
                        isDark,
                        onSelect: cardBorder =>
                        {
                            SelectGroupedTaskCard(cardBorder, IsDarkTheme);
                            _selectedSharedTask = task;
                            FlushScopeImmediate(UiRefreshScope.Inspector);
                        });
                },
                onInlineQuickAdd: group.IsUncategorized
                    ? null
                    : text => CreateSharedTaskAsync(text, new[] { group.Label }));
            SharedGroupedTasksPanel.Children.Add(card);
        }
    }

    private void SelectGroupedTaskCard(Border cardBorder, bool isDark)
    {
        if (_selectedGroupedCardBorder is not null && !ReferenceEquals(_selectedGroupedCardBorder, cardBorder))
            _selectedGroupedCardBorder.BorderBrush = TodoViewTheme.CardStrokeBrush(isDark);

        _selectedPersonalRow?.SetSelected(false, _currentTheme.AccentBrush, isDark);
        _selectedPersonalRow = null;
        _selectedSharedRow?.SetSelected(false, _currentTheme.AccentBrush, isDark);
        _selectedSharedRow = null;

        _suppressTaskSelectionEvents = true;
        try
        {
            PersonalGroupedCompletedTasksView.SelectedItem = null;
            SharedGroupedCompletedTasksView.SelectedItem = null;
        }
        finally
        {
            _suppressTaskSelectionEvents = false;
        }

        cardBorder.BorderBrush = _currentTheme.AccentBrush;
        _selectedGroupedCardBorder = cardBorder;
    }

    private Border BuildTagGroupCard<T>(
        TagGroupBucket<T> group,
        string draftKey,
        bool isDark,
        Func<T, UIElement> buildRow,
        Func<string, Task>? onInlineQuickAdd)
    {
        var secondaryBrush = TodoViewTheme.MutedBrush(isDark);
        var content = new StackPanel { Spacing = 8 };

        var header = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8 };
        if (!group.IsUncategorized && group.Tag is { } tagName)
        {
            var tagColor = TodoViewTheme.GetTagColor(tagName, isDark);
            header.Children.Add(new Ellipse
            {
                Width = 9,
                Height = 9,
                Fill = TodoViewTheme.Brush(tagColor),
                VerticalAlignment = VerticalAlignment.Center,
            });
        }
        else
        {
            header.Children.Add(new FontIcon
            {
                Glyph = "\uE8EC",
                FontSize = 13,
                Foreground = secondaryBrush,
                VerticalAlignment = VerticalAlignment.Center,
            });
        }

        header.Children.Add(new TextBlock
        {
            Text = group.IsUncategorized ? group.Label : $"#{group.Label}",
            Style = Application.Current.Resources["BodyStrongTextBlockStyle"] as Style,
            VerticalAlignment = VerticalAlignment.Center,
        });
        header.Children.Add(new Border
        {
            CornerRadius = new CornerRadius(10),
            Padding = new Thickness(7, 1, 7, 1),
            Background = Application.Current.Resources["SubtleFillColorSecondaryBrush"] as Brush ?? TodoViewTheme.TransparentBrush,
            Child = new TextBlock
            {
                Text = group.Items.Count.ToString(),
                Foreground = secondaryBrush,
                Style = Application.Current.Resources["CaptionTextBlockStyle"] as Style,
            },
            VerticalAlignment = VerticalAlignment.Center,
        });
        if (group.IsPinned && !group.IsUncategorized)
        {
            header.Children.Add(new Border
            {
                CornerRadius = new CornerRadius(10),
                Padding = new Thickness(7, 1, 7, 1),
                Background = _currentTheme.SoftTintBrush,
                Child = new TextBlock
                {
                    Text = "置顶分组",
                    Foreground = _currentTheme.AccentBrush,
                    Style = Application.Current.Resources["CaptionTextBlockStyle"] as Style,
                },
                VerticalAlignment = VerticalAlignment.Center,
            });
        }
        content.Children.Add(header);

        if (group.Items.Count == 0)
        {
            content.Children.Add(new TextBlock
            {
                Text = "暂无未完成待办",
                Foreground = secondaryBrush,
                Style = Application.Current.Resources["CaptionTextBlockStyle"] as Style,
            });
        }
        else
        {
            var rowsStack = new StackPanel { Spacing = 5 };
            foreach (var item in group.Items)
                rowsStack.Children.Add(buildRow(item));
            content.Children.Add(rowsStack);
        }

        if (onInlineQuickAdd is not null)
        {
            var quickGrid = new Grid { ColumnSpacing = 8 };
            quickGrid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            quickGrid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });

            var inlineBox = new TextBox
            {
                PlaceholderText = $"+ 在 #{group.Label} 新建待办...",
                Text = _groupedQuickAddDrafts.TryGetValue(draftKey, out var savedDraft) ? savedDraft : "",
            };
            inlineBox.TextChanged += (_, _) =>
            {
                if (string.IsNullOrEmpty(inlineBox.Text))
                    _groupedQuickAddDrafts.Remove(draftKey);
                else
                    _groupedQuickAddDrafts[draftKey] = inlineBox.Text;
            };
            var addBtn = new Button
            {
                Content = "添加",
                Padding = new Thickness(10, 5, 10, 5),
                CornerRadius = new CornerRadius(6),
            };

            async Task SubmitInlineAsync()
            {
                var raw = inlineBox.Text.Trim();
                if (string.IsNullOrWhiteSpace(raw))
                    return;
                _groupedQuickAddDrafts.Remove(draftKey);
                inlineBox.Text = "";
                await onInlineQuickAdd(raw);
            }

            addBtn.Click += async (_, _) => await SubmitInlineAsync();
            inlineBox.KeyDown += async (_, args) =>
            {
                if (args.Key == VirtualKey.Enter)
                {
                    args.Handled = true;
                    await SubmitInlineAsync();
                }
            };

            quickGrid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            var smart = new Button
            {
                Style = Application.Current.Resources["SubtleIconButtonStyle"] as Style,
                Content = new FontIcon { Glyph = "\uE945", FontSize = 14 },
            };
            Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(smart, "智能添加");
            ToolTipService.SetToolTip(smart, "智能添加（自然语言拆解多条待办）");
            smart.Click += async (_, _) => await OpenSmartAddDialogAsync(
                inlineBox.Text,
                () =>
                {
                    _groupedQuickAddDrafts.Remove(draftKey);
                    inlineBox.Text = "";
                },
                group.Tag);
            Grid.SetColumn(inlineBox, 0);
            Grid.SetColumn(smart, 1);
            Grid.SetColumn(addBtn, 2);
            quickGrid.Children.Add(inlineBox);
            quickGrid.Children.Add(smart);
            quickGrid.Children.Add(addBtn);
            content.Children.Add(quickGrid);
        }

        return new Border
        {
            CornerRadius = new CornerRadius(10),
            BorderThickness = new Thickness(1),
            Padding = new Thickness(14, 12, 14, 12),
            BorderBrush = TodoViewTheme.CardStrokeBrush(isDark),
            Background = Application.Current.Resources["CardBackgroundFillColorSecondaryBrush"] as Brush
                ?? Application.Current.Resources["CardBackgroundFillColorDefaultBrush"] as Brush,
            Child = content,
        };
    }

    private UIElement BuildGroupedTaskRow(TaskRowViewModel rowVm, bool isDark, Action<Border> onSelect)
    {
        var cardGrid = new Grid
        {
            ColumnSpacing = 10,
            DataContext = rowVm,
        };
        cardGrid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        cardGrid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        cardGrid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });

        var isPersonalMulti = rowVm.PersonalTask is not null && rowVm.IsMultiSelectMode;
        FrameworkElement leadingControl;
        Button? multiSelectBtn = null;
        if (isPersonalMulti)
        {
            var selectCircle = new Border
            {
                Width = 20,
                Height = 20,
                CornerRadius = new CornerRadius(10),
                BorderThickness = new Thickness(1.75),
                Background = rowVm.MultiSelectBackground,
                BorderBrush = rowVm.MultiSelectBorderBrush,
                Child = new FontIcon
                {
                    Glyph = rowVm.MultiSelectGlyph,
                    FontSize = 11,
                    Foreground = TodoViewTheme.WhiteBrush,
                },
            };
            multiSelectBtn = new Button
            {
                Style = Application.Current.Resources["TaskCheckHitButtonStyle"] as Style,
                Tag = rowVm.TaskId,
                VerticalAlignment = VerticalAlignment.Top,
                Margin = new Thickness(0, -2, 0, 0),
                Content = selectCircle,
            };
            ToolTipService.SetToolTip(multiSelectBtn, "选择待办");
            leadingControl = multiSelectBtn;
        }
        else
        {
            var checkCircle = new Border
            {
                Width = 20,
                Height = 20,
                CornerRadius = new CornerRadius(10),
                BorderThickness = new Thickness(1.75),
                Background = rowVm.CheckCircleBackground,
                BorderBrush = rowVm.CheckCircleBorderBrush,
                Child = new FontIcon
                {
                    Glyph = "\uE73E",
                    FontSize = 11,
                    Foreground = TodoViewTheme.WhiteBrush,
                    Visibility = rowVm.CheckGlyphVisibility,
                },
            };
            var checkBtn = new Button
            {
                Style = Application.Current.Resources["TaskCheckHitButtonStyle"] as Style,
                Tag = rowVm.TaskId,
                VerticalAlignment = VerticalAlignment.Top,
                Margin = new Thickness(0, -2, 0, 0),
                Content = checkCircle,
            };
            ToolTipService.SetToolTip(checkBtn, "切换完成状态");
            checkBtn.Click += OnTaskRowToggleCompletedClick;
            leadingControl = checkBtn;
        }

        var textStack = new StackPanel { Spacing = 4, VerticalAlignment = VerticalAlignment.Center };
        textStack.Children.Add(new TextBlock
        {
            Text = rowVm.Title,
            FontSize = 14,
            TextWrapping = TextWrapping.Wrap,
        });

        if (rowVm.MetadataRowVisibility == Visibility.Visible)
        {
            var metaRow = new FlowWrapPanel { HorizontalSpacing = 10, VerticalSpacing = 4 };
            if (rowVm.StatusBadgeVisibility == Visibility.Visible)
            {
                var statusContent = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 3, VerticalAlignment = VerticalAlignment.Center };
                statusContent.Children.Add(new FontIcon
                {
                    Glyph = rowVm.StatusBadge.Glyph,
                    FontSize = 10,
                    Foreground = rowVm.StatusBadge.ForegroundBrush,
                    VerticalAlignment = VerticalAlignment.Center,
                });
                statusContent.Children.Add(new TextBlock
                {
                    Text = rowVm.StatusBadge.Label,
                    Style = Application.Current.Resources["CaptionTextBlockStyle"] as Style,
                    FontWeight = FontWeights.Medium,
                    Foreground = rowVm.StatusBadge.ForegroundBrush,
                    VerticalAlignment = VerticalAlignment.Center,
                });
                var statusBorder = new Border
                {
                    CornerRadius = new CornerRadius(10),
                    Padding = new Thickness(6, 1, 6, 1),
                    Background = rowVm.StatusBadge.BackgroundBrush,
                    VerticalAlignment = VerticalAlignment.Center,
                    Child = statusContent,
                };
                Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(statusBorder, $"状态：{rowVm.StatusBadge.Label}");
                metaRow.Children.Add(statusBorder);
            }
            if (rowVm.ListVisibility == Visibility.Visible)
            {
                metaRow.Children.Add(new TextBlock
                {
                    Text = rowVm.ListLabel,
                    Style = Application.Current.Resources["CaptionTextBlockStyle"] as Style,
                    Foreground = rowVm.MutedBrush,
                    TextTrimming = TextTrimming.CharacterEllipsis,
                    MaxLines = 1,
                    VerticalAlignment = VerticalAlignment.Center,
                });
            }
            if (rowVm.MyDayVisibility == Visibility.Visible)
            {
                var myDayStack = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 4, VerticalAlignment = VerticalAlignment.Center };
                myDayStack.Children.Add(new FontIcon { Glyph = "\uE706", FontSize = 11, Foreground = rowVm.MyDayForeground });
                myDayStack.Children.Add(new TextBlock { Text = "我的一天", Style = Application.Current.Resources["CaptionTextBlockStyle"] as Style, Foreground = rowVm.MyDayForeground });
                metaRow.Children.Add(myDayStack);
            }
            if (rowVm.DueDateVisibility == Visibility.Visible)
            {
                var dueStack = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 4, VerticalAlignment = VerticalAlignment.Center };
                dueStack.Children.Add(new FontIcon { Glyph = "\uE787", FontSize = 11, Foreground = rowVm.DueDateForeground });
                dueStack.Children.Add(new TextBlock { Text = rowVm.DueDateLabel, Style = Application.Current.Resources["CaptionTextBlockStyle"] as Style, Foreground = rowVm.DueDateForeground });
                metaRow.Children.Add(dueStack);
            }
            if (rowVm.ChecklistVisibility == Visibility.Visible)
            {
                var stepStack = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 4, VerticalAlignment = VerticalAlignment.Center };
                stepStack.Children.Add(new FontIcon { Glyph = "\uE762", FontSize = 11, Foreground = rowVm.MutedBrush });
                stepStack.Children.Add(new TextBlock { Text = rowVm.ChecklistLabel, Style = Application.Current.Resources["CaptionTextBlockStyle"] as Style, Foreground = rowVm.MutedBrush });
                metaRow.Children.Add(stepStack);
            }
            if (rowVm.AssigneeVisibility == Visibility.Visible)
            {
                var assigneeStack = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 4, VerticalAlignment = VerticalAlignment.Center };
                assigneeStack.Children.Add(new FontIcon { Glyph = "\uE77B", FontSize = 11, Foreground = rowVm.MutedBrush });
                assigneeStack.Children.Add(new TextBlock { Text = rowVm.AssigneeLabel, Style = Application.Current.Resources["CaptionTextBlockStyle"] as Style, Foreground = rowVm.MutedBrush });
                metaRow.Children.Add(assigneeStack);
            }
            if (rowVm.TagsVisibility == Visibility.Visible)
            {
                foreach (var badge in rowVm.TagBadges)
                {
                    var pillContent = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 4 };
                    pillContent.Children.Add(new Ellipse { Width = 6, Height = 6, Fill = badge.DotBrush, VerticalAlignment = VerticalAlignment.Center });
                    pillContent.Children.Add(new TextBlock
                    {
                        Text = badge.Label,
                        FontSize = 11,
                        Foreground = badge.ForegroundBrush,
                        TextTrimming = TextTrimming.CharacterEllipsis,
                        MaxWidth = 120,
                        VerticalAlignment = VerticalAlignment.Center,
                    });
                    metaRow.Children.Add(new Border
                    {
                        CornerRadius = new CornerRadius(10),
                        Padding = new Thickness(6, 1, 6, 1),
                        Background = badge.BackgroundBrush,
                        VerticalAlignment = VerticalAlignment.Center,
                        Child = pillContent,
                    });
                }
            }
            textStack.Children.Add(metaRow);
        }

        var textBtn = new Button
        {
            HorizontalAlignment = HorizontalAlignment.Stretch,
            HorizontalContentAlignment = HorizontalAlignment.Stretch,
            Background = TodoViewTheme.TransparentBrush,
            BorderThickness = new Thickness(0),
            Padding = new Thickness(2, 0, 2, 0),
            Content = textStack,
        };

        var starBtn = new Button
        {
            Style = Application.Current.Resources["TaskStarIconButtonStyle"] as Style,
            Tag = rowVm.TaskId,
            VerticalAlignment = VerticalAlignment.Top,
            Margin = new Thickness(0, -2, 0, 0),
            Visibility = isPersonalMulti ? Visibility.Collapsed : Visibility.Visible,
            Content = new FontIcon { Glyph = rowVm.StarGlyph, Foreground = rowVm.StarForeground, FontSize = 15 },
        };
        ToolTipService.SetToolTip(starBtn, "切换重要标记");
        starBtn.Click += OnTaskRowToggleImportantClick;

        Grid.SetColumn(leadingControl, 0);
        Grid.SetColumn(textBtn, 1);
        Grid.SetColumn(starBtn, 2);
        cardGrid.Children.Add(leadingControl);
        cardGrid.Children.Add(textBtn);
        cardGrid.Children.Add(starBtn);

        var cardBorder = new Border
        {
            CornerRadius = new CornerRadius(8),
            Padding = new Thickness(10, 8, 10, 8),
            Background = Application.Current.Resources["CardBackgroundFillColorDefaultBrush"] as Brush,
            BorderBrush = rowVm.CardBorderBrush,
            BorderThickness = new Thickness(1),
            CanDrag = rowVm.PersonalTask is not null && !isPersonalMulti,
            DataContext = rowVm,
            Child = cardGrid,
        };
        if (rowVm.PersonalTask is { } personalTask)
        {
            cardBorder.DragStarting += (_, args) =>
            {
                EndSidebarDrag();
                _draggingTaskId = personalTask.Id;
                args.Data.RequestedOperation = DataPackageOperation.Move;
                args.Data.SetText($"task:{personalTask.Id}");
            };
            cardBorder.DropCompleted += (_, _) =>
            {
                _draggingTaskId = null;
                ClearSidebarMarker();
            };
        }
        if (rowVm.IsSelected)
            _selectedGroupedCardBorder = cardBorder;
        if (multiSelectBtn is not null)
            multiSelectBtn.Click += (_, _) => onSelect(cardBorder);
        textBtn.Click += (_, _) => onSelect(cardBorder);
        cardBorder.RightTapped += OnTaskRowRightTapped;
        return cardBorder;
    }

    private async void OnManageSharedGroupTagsClick(object sender, RoutedEventArgs e) =>
        await ShowManageSharedGroupTagsDialogAsync();

    private async Task ShowManageSharedGroupTagsDialogAsync()
    {
        var subject = _app.Coordinator.AuthClient.CurrentSnapshot.Subject;
        if (_activeSharedSnapshot is null || string.IsNullOrWhiteSpace(subject))
            return;

        var deploymentKey = _app.Deployment.DeploymentKey;
        var listId = _activeSharedSnapshot!.List.Id;
        var generation = _sharedNavGeneration;
        var originStore = _app.GetActiveSharedListsStoreForPartition(deploymentKey, subject);
        if (_sharedCacheOrder.IsCacheReadBlocked($"{deploymentKey}::{subject}::{listId}"))
            return;
        var currentTags = _activeSharedSnapshot.List.GroupTags.ToList();
        var (activeCounts, _) = ComputeSharedActiveTagCounts();
        var existingAllTags = _activeSharedSnapshot.Tasks
            .Where(t => t.DeletedAt is null && t.Value is not null)
            .SelectMany(t => t.Value!.Tags ?? Array.Empty<string>())
            .Concat(activeCounts.Select(c => c.Label));
        var normalizedExisting = TodoTagHelper.ReadTaskTags(existingAllTags);

        var root = new StackPanel { Spacing = 10 };
        var statusText = new TextBlock
        {
            Foreground = Application.Current.Resources["TextFillColorSecondaryBrush"] as Brush,
            Style = Application.Current.Resources["CaptionTextBlockStyle"] as Style,
            TextWrapping = TextWrapping.Wrap,
        };
        var tagsListPanel = new StackPanel { Spacing = 6 };
        var picksPanel = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 6 };
        var addBox = new TextBox { PlaceholderText = $"输入新分组标签（最多 {TodoTagHelper.MaxGroupTags} 个）" };
        var addBtn = new Button { Content = "添加分组" };

        async Task PersistGroupTagsAsync(List<string> nextTags, Action rebuild)
        {
            var normalized = TodoTagHelper.NormalizeGroupTags(nextTags).ToList();
            addBtn.IsEnabled = false;
            var seq = _sharedCacheOrder.NextSequence();
            var callStore = _app.GetActiveSharedListsStoreForPartition(deploymentKey, subject)
                ?? (originStore is not null && originStore.MatchesPartition(deploymentKey, subject) ? originStore : null);
            try
            {
                var updated = await _app.SharedApiClient.UpdateSharedListGroupTagsAsync(listId, normalized, subject);
                if (!IsCurrentPersonalAccount(deploymentKey, subject))
                    return;

                currentTags = updated.GroupTags.ToList();
                if (IsCurrentSharedRequest(generation, listId, deploymentKey, subject) && _activeSharedSnapshot is not null)
                {
                    var nextSnapshot = _activeSharedSnapshot with
                    {
                        List = _activeSharedSnapshot.List with
                        {
                            GroupTags = updated.GroupTags,
                            ListRevision = updated.ListRevision,
                            UpdatedAt = updated.UpdatedAt,
                        },
                    };
                    var cacheKey = $"{deploymentKey}::{subject}::{listId}";
                    var saved = await TrySaveOrderedSharedSnapshotAsync(
                        _app.GetActiveSharedListsStoreForPartition(deploymentKey, subject),
                        cacheKey,
                        listId,
                        deploymentKey,
                        subject,
                        seq,
                        nextSnapshot,
                        _activeSharedEtag,
                        allowRestoreFromRevoked: false);
                    if (saved && IsCurrentSharedRequest(generation, listId, deploymentKey, subject))
                    {
                        _activeSharedSnapshot = nextSnapshot;
                        PopulateSharedTasks();
                    }
                }
                if (IsCurrentPersonalAccount(deploymentKey, subject))
                    await RefreshSharedListsAsync();
                statusText.Text = $"已更新 {currentTags.Count} 个分组标签";
                rebuild();
            }
            catch (SharedApiException ex) when (ex.Code == "not_a_member")
            {
                statusText.Text = ex.Message;
                CloseActiveSharedListDialogIfMatches(deploymentKey, subject, listId);
                await HandleSharedMembershipRevokedAsync(listId, deploymentKey, subject, seq, ex.Message, originStore: callStore);
            }
            catch (Exception ex)
            {
                statusText.Text = $"更新分组标签失败：{ex.Message}";
            }
            finally
            {
                addBtn.IsEnabled = true;
            }
        }

        void RebuildDialogBody()
        {
            tagsListPanel.Children.Clear();
            if (currentTags.Count == 0)
            {
                tagsListPanel.Children.Add(new TextBlock
                {
                    Text = "尚未配置固定分组标签（所有协作者都可添加、排序或移除）。",
                    Foreground = Application.Current.Resources["TextFillColorSecondaryBrush"] as Brush,
                    TextWrapping = TextWrapping.Wrap,
                });
            }
            else
            {
                for (var i = 0; i < currentTags.Count; i++)
                {
                    var index = i;
                    var tag = currentTags[index];
                    var row = new Grid { ColumnSpacing = 6 };
                    row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
                    row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
                    row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
                    row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });

                    var titleBlock = new TextBlock { Text = $"#{tag}", VerticalAlignment = VerticalAlignment.Center };
                    var upBtn = new Button { Content = "↑", IsEnabled = index > 0, Padding = new Thickness(8, 2, 8, 2) };
                    var downBtn = new Button { Content = "↓", IsEnabled = index < currentTags.Count - 1, Padding = new Thickness(8, 2, 8, 2) };
                    var removeBtn = new Button { Content = "移除", Padding = new Thickness(8, 2, 8, 2) };

                    upBtn.Click += async (_, _) =>
                    {
                        var copy = new List<string>(currentTags);
                        (copy[index - 1], copy[index]) = (copy[index], copy[index - 1]);
                        await PersistGroupTagsAsync(copy, RebuildDialogBody);
                    };
                    downBtn.Click += async (_, _) =>
                    {
                        var copy = new List<string>(currentTags);
                        (copy[index + 1], copy[index]) = (copy[index], copy[index + 1]);
                        await PersistGroupTagsAsync(copy, RebuildDialogBody);
                    };
                    removeBtn.Click += async (_, _) =>
                    {
                        var copy = new List<string>(currentTags);
                        copy.RemoveAt(index);
                        await PersistGroupTagsAsync(copy, RebuildDialogBody);
                    };

                    Grid.SetColumn(titleBlock, 0);
                    Grid.SetColumn(upBtn, 1);
                    Grid.SetColumn(downBtn, 2);
                    Grid.SetColumn(removeBtn, 3);
                    row.Children.Add(titleBlock);
                    row.Children.Add(upBtn);
                    row.Children.Add(downBtn);
                    row.Children.Add(removeBtn);
                    tagsListPanel.Children.Add(row);
                }
            }

            picksPanel.Children.Clear();
            var currentKeys = currentTags.Select(TodoTagHelper.TagKey).ToHashSet(StringComparer.Ordinal);
            foreach (var existing in normalizedExisting)
            {
                if (currentKeys.Contains(TodoTagHelper.TagKey(existing)))
                    continue;
                var picked = existing;
                var btn = new Button { Content = $"+ #{picked}", Padding = new Thickness(8, 3, 8, 3) };
                btn.Click += async (_, _) =>
                {
                    if (currentTags.Count >= TodoTagHelper.MaxGroupTags)
                    {
                        statusText.Text = $"最多配置 {TodoTagHelper.MaxGroupTags} 个分组标签";
                        return;
                    }
                    var copy = new List<string>(currentTags) { picked };
                    await PersistGroupTagsAsync(copy, RebuildDialogBody);
                };
                picksPanel.Children.Add(btn);
            }
        }

        addBtn.Click += async (_, _) =>
        {
            var normalized = TodoTagHelper.NormalizeSingle(addBox.Text);
            if (string.IsNullOrEmpty(normalized))
                return;
            if (currentTags.Count >= TodoTagHelper.MaxGroupTags && !currentTags.Any(t => TodoTagHelper.TagKey(t) == TodoTagHelper.TagKey(normalized)))
            {
                statusText.Text = $"最多配置 {TodoTagHelper.MaxGroupTags} 个分组标签";
                return;
            }
            addBox.Text = "";
            var copy = new List<string>(currentTags) { normalized };
            await PersistGroupTagsAsync(copy, RebuildDialogBody);
        };

        var addRow = new Grid { ColumnSpacing = 8 };
        addRow.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        addRow.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        Grid.SetColumn(addBox, 0);
        Grid.SetColumn(addBtn, 1);
        addRow.Children.Add(addBox);
        addRow.Children.Add(addBtn);

        root.Children.Add(tagsListPanel);
        root.Children.Add(addRow);
        root.Children.Add(new ScrollViewer
        {
            HorizontalScrollBarVisibility = ScrollBarVisibility.Auto,
            HorizontalScrollMode = ScrollMode.Enabled,
            VerticalScrollMode = ScrollMode.Disabled,
            Content = picksPanel,
        });

        var renameFromBox = new TextBox
        {
            Header = "原标签名（区分前缀无需 #）",
            PlaceholderText = normalizedExisting.FirstOrDefault() ?? "例如：待确认",
            Text = normalizedExisting.FirstOrDefault() ?? "",
        };
        var renameToBox = new TextBox
        {
            Header = "目标标签名（若已存在则自动合并）",
            PlaceholderText = "例如：本周优先",
        };
        var renameBtn = new Button { Content = "原子重命名 / 合并标签" };
        renameBtn.Click += async (_, _) =>
        {
            var fromTag = TodoTagHelper.NormalizeSingle(renameFromBox.Text);
            var toTag = TodoTagHelper.NormalizeSingle(renameToBox.Text);
            if (string.IsNullOrEmpty(fromTag) || string.IsNullOrEmpty(toTag))
            {
                statusText.Text = "请输入有效的原标签与目标标签名";
                return;
            }
            renameBtn.IsEnabled = false;
            var seq = _sharedCacheOrder.NextSequence();
            var callStore = _app.GetActiveSharedListsStoreForPartition(deploymentKey, subject)
                ?? (originStore is not null && originStore.MatchesPartition(deploymentKey, subject) ? originStore : null);
            try
            {
                var res = await _app.SharedApiClient.RenameSharedListTagAsync(listId, fromTag, toTag, subject);
                if (!IsCurrentPersonalAccount(deploymentKey, subject))
                    return;

                currentTags = res.List.GroupTags.ToList();
                if (IsCurrentSharedRequest(generation, listId, deploymentKey, subject))
                    await LoadSharedSnapshotAsync(listId, forceRefresh: true);
                if (IsCurrentPersonalAccount(deploymentKey, subject))
                    await RefreshSharedListsAsync();
                statusText.Text = $"已将 #{res.FromTag} 重命名为 #{res.ToTag}（更新 {res.UpdatedTaskCount} 条待办）";
                renameFromBox.Text = res.ToTag;
                renameToBox.Text = "";
                RebuildDialogBody();
            }
            catch (SharedApiException ex) when (ex.Code == "not_a_member")
            {
                statusText.Text = ex.Message;
                CloseActiveSharedListDialogIfMatches(deploymentKey, subject, listId);
                await HandleSharedMembershipRevokedAsync(listId, deploymentKey, subject, seq, ex.Message, originStore: callStore);
            }
            catch (Exception ex)
            {
                statusText.Text = $"重命名标签失败：{ex.Message}";
            }
            finally
            {
                renameBtn.IsEnabled = true;
            }
        };

        root.Children.Add(new Border
        {
            Height = 1,
            Margin = new Thickness(0, 4, 0, 4),
            Background = Application.Current.Resources["DividerStrokeColorDefaultBrush"] as Brush,
        });
        root.Children.Add(new TextBlock
        {
            Text = "批量重命名 / 合并标签",
            Style = Application.Current.Resources["BodyStrongTextBlockStyle"] as Style,
        });
        root.Children.Add(renameFromBox);
        root.Children.Add(renameToBox);
        root.Children.Add(renameBtn);
        root.Children.Add(statusText);

        RebuildDialogBody();

        var dialog = new ContentDialog
        {
            Title = $"管理「{_activeSharedSnapshot.List.Title}」标签分组",
            Content = new ScrollViewer { MaxHeight = 520, Content = root },
            CloseButtonText = "完成",
            XamlRoot = RootGrid.XamlRoot,
        };
        RegisterActiveSharedListDialog(deploymentKey, subject, listId, dialog);
        try
        {
            await dialog.ShowAsync();
        }
        finally
        {
            UnregisterActiveSharedListDialog(dialog);
        }
    }

    private void ApplyStartupViewForCurrentPartition()
    {
        var option = StartupViewResolver.ParseOption(_startupViewPrefs.StartupView);
        var partitionToken = ViewModel.ActivePartition.PartitionToken;
        var lastKey = _startupViewPrefs.LastViewByPartition.GetValueOrDefault(partitionToken);
        var validListIds = new HashSet<string>(ViewModel.CustomLists.Select(l => l.Id), StringComparer.OrdinalIgnoreCase);
        var validTags = new HashSet<string>(ViewModel.Tags, StringComparer.OrdinalIgnoreCase);
        var resolved = StartupViewResolver.Resolve(
            option,
            lastKey,
            validListIds,
            validTags,
            isAuthenticated: ViewModel.AuthStatus == AuthSessionStatus.Authenticated);

        _isApplyingStartupView = true;
        try
        {
            ExitSharedMode();
            _pendingStartupSharedListId = resolved.PendingSharedListId;
            if (resolved.Filter == TodoSmartFilter.CustomList && !string.IsNullOrWhiteSpace(resolved.CustomListId))
                ViewModel.SelectCustomList(resolved.CustomListId);
            else if (resolved.Filter == TodoSmartFilter.Tag && !string.IsNullOrWhiteSpace(resolved.TagFilter))
                ViewModel.SelectTagFilter(resolved.TagFilter);
            else
                ViewModel.SelectSmartFilter(resolved.Filter);
        }
        finally
        {
            _isApplyingStartupView = false;
        }
    }

    private void RecordCurrentViewAsLastVisited()
    {
        if (_isApplyingStartupView || _pendingStartupSharedListId is not null)
            return;

        var partitionToken = ViewModel.ActivePartition.PartitionToken;
        if (string.IsNullOrWhiteSpace(partitionToken))
            return;

        var viewKey = _isSharedMode && !string.IsNullOrWhiteSpace(_requestedSharedListId)
            ? StartupViewResolver.EncodeSharedView(_requestedSharedListId)
            : StartupViewResolver.EncodePersonalView(ViewModel.CurrentFilter, ViewModel.SelectedListId, ViewModel.SelectedTagFilter);

        _startupViewPrefs.LastViewByPartition[partitionToken] = viewKey;
        var snapshot = _startupViewPrefs.Clone();
        _ = Task.Run(() => _startupViewPrefsStore.Save(snapshot));
    }

    private async Task OpenSharedListAsync(string sharedId, bool recordAsLastVisited)
    {
        _sharedNavGeneration++;
        var isDifferentList = !string.Equals(_requestedSharedListId, sharedId, StringComparison.Ordinal);
        _isSharedMode = true;
        _requestedSharedListId = sharedId;
        _activeSharedListIdForFilter = sharedId;
        if (isDifferentList)
        {
            ViewModel.SelectTask(null);
            _selectedSharedTask = null;
            _activeSharedSnapshot = null;
            _activeSharedEtag = null;
            _sharedActiveTasks.Clear();
            _sharedCompletedTasks.Clear();
            _sharedTagFilter = TodoTagFilter.All;
            _sharedInspectorLoadedTaskId = null;
            _sharedInspectorHasUnsavedEdits = false;
        }
        _isSharedListLoading = true;
        if (recordAsLastVisited)
            RecordCurrentViewAsLastVisited();

        FlushScopeImmediate(
            UiRefreshScope.SidebarSelection
            | UiRefreshScope.HeaderAndTheme
            | UiRefreshScope.TagFilterStrip
            | UiRefreshScope.TaskList
            | UiRefreshScope.Inspector
            | UiRefreshScope.Autocomplete);
        await LoadSharedSnapshotAsync(sharedId, forceRefresh: false);
    }

    private async Task TryRestorePendingStartupSharedListAsync(bool isFinalInventory)
    {
        var targetId = _pendingStartupSharedListId;
        if (string.IsNullOrWhiteSpace(targetId))
            return;

        if (ViewModel.AuthStatus != AuthSessionStatus.Authenticated)
        {
            _pendingStartupSharedListId = null;
            return;
        }

        if (_sharedLists.Any(l => string.Equals(l.Id, targetId, StringComparison.Ordinal)))
        {
            _pendingStartupSharedListId = null;
            await OpenSharedListAsync(targetId, recordAsLastVisited: false);
        }
        else if (isFinalInventory)
        {
            _pendingStartupSharedListId = null;
        }
    }

    private sealed class PersistedViewModes
    {
        public Dictionary<string, string> Personal { get; set; } = new(StringComparer.Ordinal);
        public Dictionary<string, string> Shared { get; set; } = new(StringComparer.Ordinal);
        public Dictionary<string, TodoTaskSortOptions> Sort { get; set; } = new(StringComparer.OrdinalIgnoreCase);
    }
}
