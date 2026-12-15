using System.Collections.ObjectModel;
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
using WinRT.Interop;
using Yunle.Auth;
using YunleTodo.App.Services;
using YunleTodo.App.UI;
using YunleTodo.App.Widgets;
using YunleTodo.Core.Auth;
using YunleTodo.Core.Config;
using YunleTodo.Core.Models;
using YunleTodo.Core.Repository;
using YunleTodo.Core.SharedLists;
using YunleTodo.Core.ViewModels;
using YunleTodo.Core.Widgets;

namespace YunleTodo.App;

public sealed partial class MainWindow : Window
{
    private enum EmptyStateActionMode
    {
        None,
        ClearSearch,
        ClearTagFilter,
        OpenMyDaySuggestions,
    }

    private readonly App _app;
    private readonly ObservableCollection<SharedListSummary> _sharedLists = [];
    private readonly ObservableCollection<SharedTaskRecord> _sharedActiveTasks = [];
    private readonly ObservableCollection<SharedTaskRecord> _sharedCompletedTasks = [];
    private readonly ObservableCollection<TaskRowViewModel> _personalActiveRows = [];
    private readonly ObservableCollection<TaskRowViewModel> _personalCompletedRows = [];
    private readonly ObservableCollection<TaskRowViewModel> _sharedActiveRows = [];
    private readonly ObservableCollection<TaskRowViewModel> _sharedCompletedRows = [];
    private readonly WindowsDesktopShellService? _desktopShell;
    private readonly DesktopWidgetPreferencesStore _widgetPrefsStore = new();
    private DesktopWidgetWindow? _desktopWidget;

    private bool _suppressInspectorEvents;
    private bool _suppressTaskSelectionEvents;
    private bool _isSharedMode;
    private bool _allowExit;
    private bool _isSharedSectionPromoted;
    private bool _isSharedSectionCollapsed;
    private SharedListSnapshot? _activeSharedSnapshot;
    private string? _activeSharedEtag;
    private SharedTaskRecord? _selectedSharedTask;
    private readonly Dictionary<string, TodoTaskViewMode> _sharedViewModeByListId = new(StringComparer.Ordinal);
    private string? _draggingGroupId;
    private string? _draggingListId;
    private string? _lastSyncedSharedProfileKey;
    private string? _activeSharedListIdForFilter;
    private TodoTagFilter _sharedTagFilter = TodoTagFilter.All;
    private ViewThemeSpec _currentTheme = null!;
    private EmptyStateActionMode _emptyStateActionMode = EmptyStateActionMode.None;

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

        ActiveTasksView.ItemsSource = _personalActiveRows;
        CompletedTasksView.ItemsSource = _personalCompletedRows;
        SharedActiveTasksView.ItemsSource = _sharedActiveRows;
        SharedCompletedTasksView.ItemsSource = _sharedCompletedRows;
        _sharedLists.CollectionChanged += (_, _) => UpdateSharedListsSectionLayout();
        ChecklistView.ItemsSource = ViewModel.SelectedChecklistItems;
        AttachmentsListView.ItemsSource = ViewModel.SelectedAttachments;
        NoticesListView.ItemsSource = ViewModel.Notices;
        LoadPersistedViewModes();

        _currentTheme = TodoViewTheme.ResolvePersonalTheme(ViewModel, ViewModel.Today, IsDarkTheme);
        RootGrid.ActualThemeChanged += (_, _) => SyncAllUiFromViewModel();
        ViewModel.PropertyChanged += OnViewModelPropertyChanged;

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
            RestoreAndActivate();
            await OpenJoinSharedInviteDialogAsync(token);
        });
        return Task.CompletedTask;
    }

    public Task HandleToastActionAsync(string action, string taskId)
    {
        DispatcherQueue.TryEnqueue(async () =>
        {
            if (string.Equals(action, "complete", StringComparison.OrdinalIgnoreCase))
            {
                await ViewModel.ToggleTaskCompletedAsync(taskId);
            }
            else if (string.Equals(action, "snooze15m", StringComparison.OrdinalIgnoreCase))
            {
                await ViewModel.SnoozeTaskReminderAsync(taskId, TimeSpan.FromMinutes(15));
            }
            else if (string.Equals(action, "open", StringComparison.OrdinalIgnoreCase))
            {
                RestoreAndActivate();
                var found = ViewModel.GetAllTasksSnapshot()
                    .FirstOrDefault(t => string.Equals(t.Id, taskId, StringComparison.OrdinalIgnoreCase));
                if (found is not null)
                {
                    ExitSharedMode();
                    ViewModel.SelectSmartFilter(TodoSmartFilter.All);
                    ViewModel.SelectTask(found);
                    SyncAllUiFromViewModel();
                }
            }
        });
        return Task.CompletedTask;
    }

    private void OnWindowClosed(object sender, WindowEventArgs args)
    {
        if (!_allowExit && _desktopShell?.IsTrayRegistered == true)
        {
            args.Handled = true;
            _desktopShell.HideToTray();
            return;
        }

        _desktopShell?.Dispose();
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
            onVisibilityChanged: () => DispatcherQueue.TryEnqueue(SyncAllUiFromViewModel));
        _desktopWidget.ShowWidget();
    }

    private void HideDesktopWidget()
    {
        _desktopWidget?.HideWidget();
    }

    private void OpenMainWindowFromWidget(string? taskId)
    {
        RestoreAndActivate();
        if (!string.IsNullOrWhiteSpace(taskId))
        {
            var found = ViewModel.GetAllTasksSnapshot()
                .FirstOrDefault(t => string.Equals(t.Id, taskId, StringComparison.OrdinalIgnoreCase));
            if (found is not null)
            {
                ExitSharedMode();
                ViewModel.SelectSmartFilter(TodoSmartFilter.All);
                ViewModel.SelectTask(found);
                SyncAllUiFromViewModel();
            }
        }
    }

    private void OnViewModelPropertyChanged(object? sender, PropertyChangedEventArgs e)
    {
        DispatcherQueue.TryEnqueue(SyncAllUiFromViewModel);
    }

    private void SyncAllUiFromViewModel()
    {
        var isDark = IsDarkTheme;
        var today = ViewModel.Today;
        UpdateTitleBarButtonTheme(isDark);

        // Account & Sync Status
        var isGuest = ViewModel.AuthStatus == AuthSessionStatus.Guest;
        AccountNameText.Text = ViewModel.AccountDisplayName;
        AccountAvatarPicture.DisplayName = ViewModel.AccountDisplayName;
        var allowLoopbackAvatar = IsLoopbackOrigin(_app.Deployment.AuthIssuerUrl);
        var safeAvatar = OAuthProtocol.SanitizeAvatarUrl(ViewModel.AccountAvatarUrl, allowLoopbackAvatar);
        AccountAvatarPicture.ProfilePicture = safeAvatar is not null && Uri.TryCreate(safeAvatar, UriKind.Absolute, out var avatarUri)
            ? new BitmapImage(avatarUri)
            : null;

        if (isGuest)
        {
            AccountSubtitleText.Text = "本地离线 · guest";
            TitleBarSyncBadgeText.Text = "离线模式";
        }
        else if (ViewModel.AuthStatus == AuthSessionStatus.ReauthRequired)
        {
            AccountSubtitleText.Text = "登录已过期 · 点击重新授权";
            TitleBarSyncBadgeText.Text = "需要重新授权";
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

        // Resolve Theme for Current View
        _currentTheme = _isSharedMode && _activeSharedSnapshot is not null
            ? TodoViewTheme.ResolveSharedTheme(_activeSharedSnapshot, isDark)
            : TodoViewTheme.ResolvePersonalTheme(ViewModel, today, isDark);

        CanvasThemeTintLayer.Background = _currentTheme.CanvasGradientBrush;
        ViewHeaderIconBadge.Background = _currentTheme.IconBadgeBackgroundBrush;
        ViewHeaderIcon.Glyph = _currentTheme.IconGlyph;
        ViewHeaderIcon.Foreground = _currentTheme.AccentBrush;
        QuickAddLeadingIcon.Foreground = _currentTheme.AccentBrush;
        DesktopWidgetToggleIcon.Foreground = _desktopWidget?.IsWidgetVisible == true
            ? _currentTheme.AccentBrush
            : TodoViewTheme.MutedBrush(isDark);
        CurrentViewSubtitleText.Text = _currentTheme.Subtitle;

        // Smart View Navigation Items
        UpdateSmartNavItem(
            TodoSmartFilter.MyDay,
            NavMyDayBorder,
            NavMyDayIndicator,
            NavMyDayIcon,
            NavMyDayLabel,
            MyDayCountText,
            ViewModel.MyDayCount,
            isOverdueHighlight: false,
            isDark);
        UpdateSmartNavItem(
            TodoSmartFilter.Important,
            NavImportantBorder,
            NavImportantIndicator,
            NavImportantIcon,
            NavImportantLabel,
            ImportantCountText,
            ViewModel.ImportantCount,
            isOverdueHighlight: false,
            isDark);
        UpdateSmartNavItem(
            TodoSmartFilter.Planned,
            NavPlannedBorder,
            NavPlannedIndicator,
            NavPlannedIcon,
            NavPlannedLabel,
            PlannedCountText,
            ViewModel.PlannedCount,
            isOverdueHighlight: ViewModel.OverdueCount > 0,
            isDark);
        UpdateSmartNavItem(
            TodoSmartFilter.All,
            NavAllBorder,
            NavAllIndicator,
            NavAllIcon,
            NavAllLabel,
            AllCountText,
            ViewModel.AllActiveCount,
            isOverdueHighlight: false,
            isDark);
        UpdateSmartNavItem(
            TodoSmartFilter.Inbox,
            NavInboxBorder,
            NavInboxIndicator,
            NavInboxIcon,
            NavInboxLabel,
            InboxCountText,
            ViewModel.InboxCount,
            isOverdueHighlight: false,
            isDark);

        TagsSection.Visibility = ViewModel.Tags.Count > 0 ? Visibility.Visible : Visibility.Collapsed;
        RebuildPersonalListsSidebar(isDark);
        RebuildTagsSidebar(isDark);
        RebuildSharedListsSidebar(isDark);

        GuestMergeInfoBar.IsOpen = ViewModel.HasMigratableGuestData;
        GuestMergeInfoBar.Message = ViewModel.HasMigratableGuestData
            ? $"有 {ViewModel.MigratableGuestCount} 条离线期间的清单/待办尚未合并"
            : "";

        if (!string.IsNullOrWhiteSpace(ViewModel.StatusBannerMessage))
        {
            StatusBannerInfoBar.Title = ViewModel.StatusBannerMessage;
            StatusBannerInfoBar.IsOpen = true;
        }
        else
        {
            StatusBannerInfoBar.IsOpen = false;
        }

        if (_isSharedMode && _activeSharedSnapshot is not null)
        {
            var isByTag = GetCurrentSharedViewMode(_activeSharedSnapshot.List.Id) == TodoTaskViewMode.ByTag;
            CurrentViewTitleText.Text = _activeSharedSnapshot.List.Title;
            PendingOutboxBadge.Visibility = Visibility.Collapsed;
            MyDaySuggestionsButton.Visibility = Visibility.Collapsed;
            SharedManageButton.Visibility = Visibility.Visible;
            SharedGroupTagsButton.Visibility = Visibility.Visible;
            SharedRefreshButton.Visibility = Visibility.Visible;
            RebuildSharedMembersAvatars();
            UpdateViewModeToggleVisual(isByTag);
            RebuildSharedTagFilterStrip(isDark);

            var sharedGroups = isByTag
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

            if (isEmpty)
            {
                PersonalTasksScroll.Visibility = Visibility.Collapsed;
                SharedTasksScroll.Visibility = Visibility.Collapsed;
                ShowEmptyState(isShared: true, isDark);
            }
            else
            {
                EmptyStatePanel.Visibility = Visibility.Collapsed;
                PersonalTasksScroll.Visibility = Visibility.Collapsed;
                SharedTasksScroll.Visibility = Visibility.Visible;
                SyncSharedTaskRows(isDark, today);

                if (isByTag)
                {
                    SharedActiveTasksView.Visibility = Visibility.Collapsed;
                    SharedGroupedTasksPanel.Visibility = Visibility.Visible;
                    RebuildSharedGroupedTasks(sharedGroups, isDark, today);
                }
                else
                {
                    SharedGroupedTasksPanel.Visibility = Visibility.Collapsed;
                    SharedActiveTasksView.Visibility = Visibility.Visible;
                }

                SharedCompletedExpander.Visibility = _sharedCompletedTasks.Count > 0 ? Visibility.Visible : Visibility.Collapsed;
                SharedCompletedExpander.Header = $"已完成 ({_sharedCompletedTasks.Count})";
            }

            SyncSharedInspectorFromSelection();
        }
        else
        {
            var isByTag = ViewModel.CurrentViewMode == TodoTaskViewMode.ByTag;
            CurrentViewTitleText.Text = ViewModel.CurrentViewTitle;
            SharedMembersAvatarPanel.Visibility = Visibility.Collapsed;
            SharedManageButton.Visibility = Visibility.Collapsed;
            SharedGroupTagsButton.Visibility = Visibility.Collapsed;
            SharedRefreshButton.Visibility = Visibility.Collapsed;
            MyDaySuggestionsButton.Visibility = ViewModel.CurrentFilter == TodoSmartFilter.MyDay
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

            UpdateViewModeToggleVisual(isByTag);
            RebuildPersonalTagFilterStrip(isDark);

            var personalGroups = isByTag ? ViewModel.GetActiveTagGroups() : [];
            var isEmpty = isByTag
                ? (personalGroups.Count == 0 && ViewModel.CompletedTasks.Count == 0)
                : (ViewModel.ActiveTasks.Count == 0 && ViewModel.CompletedTasks.Count == 0);

            if (isEmpty)
            {
                PersonalTasksScroll.Visibility = Visibility.Collapsed;
                SharedTasksScroll.Visibility = Visibility.Collapsed;
                ShowEmptyState(isShared: false, isDark);
            }
            else
            {
                EmptyStatePanel.Visibility = Visibility.Collapsed;
                SharedTasksScroll.Visibility = Visibility.Collapsed;
                PersonalTasksScroll.Visibility = Visibility.Visible;
                SyncPersonalTaskRows(isDark, today);

                if (isByTag)
                {
                    ActiveTasksView.Visibility = Visibility.Collapsed;
                    PersonalGroupedTasksPanel.Visibility = Visibility.Visible;
                    RebuildPersonalGroupedTasks(personalGroups, isDark, today);
                }
                else
                {
                    PersonalGroupedTasksPanel.Visibility = Visibility.Collapsed;
                    ActiveTasksView.Visibility = Visibility.Visible;
                }

                CompletedExpander.Visibility = ViewModel.CompletedTasks.Count > 0 ? Visibility.Visible : Visibility.Collapsed;
                CompletedExpander.Header = $"已完成 ({ViewModel.CompletedTasks.Count})";
            }

            SyncInspectorFromViewModel();
        }

        RebuildQuickAddAutocomplete(isDark);
    }

    private void UpdateSmartNavItem(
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
    }

    private void UpdateViewModeToggleVisual(bool isByTag)
    {
        ViewModeToggleIcon.Glyph = isByTag ? "\uE8FD" : "\uE8EC";
        ViewModeToggleText.Text = isByTag ? "平铺视图" : "按标签分组";
    }

    private void RebuildSharedMembersAvatars()
    {
        SharedMembersAvatarPanel.Children.Clear();
        if (_activeSharedSnapshot is null || _activeSharedSnapshot.Members.Count == 0)
        {
            SharedMembersAvatarPanel.Visibility = Visibility.Collapsed;
            return;
        }

        var allowLoopbackAvatar = IsLoopbackOrigin(_app.Deployment.AuthIssuerUrl);
        foreach (var member in _activeSharedSnapshot.Members.Take(4))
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
                SidebarSearchBox.Text = "";
                ViewModel.SearchQuery = "";
                if (_isSharedMode)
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
                    ViewModel.SetInViewTagFilter(TodoTagFilter.All);
                    SyncAllUiFromViewModel();
                }
                break;

            case EmptyStateActionMode.OpenMyDaySuggestions:
                OnMyDaySuggestionsClick(sender, e);
                break;
        }
    }

    private void SyncPersonalTaskRows(bool isDark, DateOnly today)
    {
        var selectedId = ViewModel.SelectedTask?.Id;
        _suppressTaskSelectionEvents = true;
        try
        {
            _personalActiveRows.Clear();
            TaskRowViewModel? activeSelection = null;
            foreach (var task in ViewModel.ActiveTasks)
            {
                var isSelected = string.Equals(task.Id, selectedId, StringComparison.OrdinalIgnoreCase);
                var row = TaskRowViewModel.FromPersonal(
                    task,
                    _currentTheme,
                    ViewModel.CurrentFilter,
                    ViewModel.ResolveListTitle,
                    today,
                    isSelected,
                    isDark);
                _personalActiveRows.Add(row);
                if (isSelected)
                    activeSelection = row;
            }

            _personalCompletedRows.Clear();
            TaskRowViewModel? completedSelection = null;
            foreach (var task in ViewModel.CompletedTasks)
            {
                var isSelected = string.Equals(task.Id, selectedId, StringComparison.OrdinalIgnoreCase);
                var row = TaskRowViewModel.FromPersonal(
                    task,
                    _currentTheme,
                    ViewModel.CurrentFilter,
                    ViewModel.ResolveListTitle,
                    today,
                    isSelected,
                    isDark);
                _personalCompletedRows.Add(row);
                if (isSelected)
                    completedSelection = row;
            }

            ActiveTasksView.SelectedItem = activeSelection;
            CompletedTasksView.SelectedItem = completedSelection;
        }
        finally
        {
            _suppressTaskSelectionEvents = false;
        }
    }

    private void SyncSharedTaskRows(bool isDark, DateOnly today)
    {
        var selectedId = _selectedSharedTask?.Id;
        var memberNames = _activeSharedSnapshot is null
            ? new Dictionary<string, string>(StringComparer.Ordinal)
            : _activeSharedSnapshot.Members.ToDictionary(
                m => m.Uid,
                m => string.IsNullOrWhiteSpace(m.DisplayName) ? m.Uid : m.DisplayName,
                StringComparer.Ordinal);

        _suppressTaskSelectionEvents = true;
        try
        {
            _sharedActiveRows.Clear();
            TaskRowViewModel? activeSelection = null;
            foreach (var task in _sharedActiveTasks)
            {
                var isSelected = string.Equals(task.Id, selectedId, StringComparison.Ordinal);
                var row = TaskRowViewModel.FromShared(task, _currentTheme, memberNames, today, isSelected, isDark);
                _sharedActiveRows.Add(row);
                if (isSelected)
                    activeSelection = row;
            }

            _sharedCompletedRows.Clear();
            TaskRowViewModel? completedSelection = null;
            foreach (var task in _sharedCompletedTasks)
            {
                var isSelected = string.Equals(task.Id, selectedId, StringComparison.Ordinal);
                var row = TaskRowViewModel.FromShared(task, _currentTheme, memberNames, today, isSelected, isDark);
                _sharedCompletedRows.Add(row);
                if (isSelected)
                    completedSelection = row;
            }

            SharedActiveTasksView.SelectedItem = activeSelection;
            SharedCompletedTasksView.SelectedItem = completedSelection;
        }
        finally
        {
            _suppressTaskSelectionEvents = false;
        }
    }

    private void ExitSharedMode()
    {
        _isSharedMode = false;
        _selectedSharedTask = null;
        _activeSharedListIdForFilter = null;
        _sharedTagFilter = TodoTagFilter.All;
    }

    private void SetInspectorOpen(bool isOpen)
    {
        InspectorColumn.Width = isOpen ? new GridLength(356) : new GridLength(0);
        InspectorPaneBorder.Visibility = isOpen ? Visibility.Visible : Visibility.Collapsed;
    }

    private void SyncInspectorFromViewModel()
    {
        SharedInspectorScroll.Visibility = Visibility.Collapsed;
        SharedInspectorFooterPanel.Visibility = Visibility.Collapsed;

        var task = ViewModel.SelectedTask;
        if (task is null)
        {
            InspectorContentScroll.Visibility = Visibility.Collapsed;
            InspectorFooterPanel.Visibility = Visibility.Collapsed;
            SetInspectorOpen(false);
            return;
        }

        SetInspectorOpen(true);
        InspectorHeaderIcon.Glyph = "\uE762";
        InspectorHeaderIcon.Foreground = _currentTheme.AccentBrush;
        InspectorHeaderTitle.Text = "待办详情";
        InspectorContentScroll.Visibility = Visibility.Visible;
        InspectorFooterPanel.Visibility = Visibility.Visible;

        var isDark = IsDarkTheme;
        _suppressInspectorEvents = true;
        try
        {
            InspectorTitleBox.Text = ViewModel.DraftTitle;
            InspectorNoteBox.Text = ViewModel.DraftNote;
            InspectorTagsBox.Text = ViewModel.DraftTagsText;
            InspectorDuePicker.Date = ViewModel.DraftDueDate;

            InspectorReminderToggle.IsOn = ViewModel.DraftReminderEnabled;
            InspectorReminderPickers.Visibility = ViewModel.DraftReminderEnabled ? Visibility.Visible : Visibility.Collapsed;
            InspectorReminderDatePicker.Date = ViewModel.DraftReminderDate;
            InspectorReminderTimePicker.Time = ViewModel.DraftReminderTime;

            // Complete circle visual
            var completed = ViewModel.IsSelectedTaskCompleted;
            InspectorCompleteCircle.Background = completed ? _currentTheme.AccentBrush : TodoViewTheme.TransparentBrush;
            InspectorCompleteCircle.BorderBrush = completed
                ? _currentTheme.AccentBrush
                : (ViewModel.IsSelectedTaskImportant ? TodoViewTheme.ImportantStarBrush(isDark) : TodoViewTheme.CheckCircleBorderIdleBrush(isDark));
            InspectorCompleteGlyph.Visibility = completed ? Visibility.Visible : Visibility.Collapsed;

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

            RebuildInspectorTagsPreview(InspectorTagsPreviewPanel, InspectorTagsBox.Text, isDark);

            var presetTag = ViewModel.DraftRecurrencePreset.ToString();
            foreach (var obj in InspectorRecurrenceCombo.Items)
            {
                if (obj is ComboBoxItem item && string.Equals(item.Tag as string, presetTag, StringComparison.Ordinal))
                {
                    InspectorRecurrenceCombo.SelectedItem = item;
                    break;
                }
            }

            InspectorMoveListCombo.Items.Clear();
            var inboxItem = new ComboBoxItem { Content = "任务 (收件箱)", Tag = "" };
            InspectorMoveListCombo.Items.Add(inboxItem);
            ComboBoxItem selectedListItem = inboxItem;

            foreach (var list in ViewModel.CustomLists)
            {
                var item = new ComboBoxItem { Content = list.Title, Tag = list.Id };
                InspectorMoveListCombo.Items.Add(item);
                if (string.Equals(list.Id, ViewModel.DraftListId, StringComparison.OrdinalIgnoreCase))
                    selectedListItem = item;
            }
            InspectorMoveListCombo.SelectedItem = selectedListItem;
        }
        finally
        {
            _suppressInspectorEvents = false;
        }
    }

    private void SyncSharedInspectorFromSelection()
    {
        InspectorContentScroll.Visibility = Visibility.Collapsed;
        InspectorFooterPanel.Visibility = Visibility.Collapsed;

        var task = _selectedSharedTask;
        if (task is null || _activeSharedSnapshot is null)
        {
            SharedInspectorScroll.Visibility = Visibility.Collapsed;
            SharedInspectorFooterPanel.Visibility = Visibility.Collapsed;
            SetInspectorOpen(false);
            return;
        }

        SetInspectorOpen(true);
        InspectorHeaderIcon.Glyph = "\uE716";
        InspectorHeaderIcon.Foreground = _currentTheme.AccentBrush;
        InspectorHeaderTitle.Text = "共享待办详情";
        SharedInspectorScroll.Visibility = Visibility.Visible;
        SharedInspectorFooterPanel.Visibility = Visibility.Visible;

        var isDark = IsDarkTheme;
        SharedInspectorTitleBox.Text = task.Value?.Title ?? "";
        SharedNoteBox.Text = task.Value?.Body?.Content ?? "";
        SharedTagsBox.Text = task.Value?.Tags is { Count: > 0 } t ? string.Join(", ", t) : "";
        SharedDuePicker.Date = task.Value?.DueDate is { } due
            ? new DateTimeOffset(due.ToDateTime(TimeOnly.MinValue))
            : null;

        SharedCompleteCircle.Background = task.IsCompleted ? _currentTheme.AccentBrush : TodoViewTheme.TransparentBrush;
        SharedCompleteCircle.BorderBrush = task.IsCompleted
            ? _currentTheme.AccentBrush
            : (task.IsImportant ? TodoViewTheme.ImportantStarBrush(isDark) : TodoViewTheme.CheckCircleBorderIdleBrush(isDark));
        SharedCompleteGlyph.Visibility = task.IsCompleted ? Visibility.Visible : Visibility.Collapsed;

        SharedImportantIcon.Glyph = task.IsImportant ? "\uE735" : "\uE734";
        SharedImportantIcon.Foreground = task.IsImportant ? TodoViewTheme.ImportantStarBrush(isDark) : TodoViewTheme.MutedBrush(isDark);
        RebuildInspectorTagsPreview(SharedTagsPreviewPanel, SharedTagsBox.Text, isDark);

        SharedAssigneeCombo.Items.Clear();
        var unassigned = new ComboBoxItem { Content = "未分配负责人", Tag = "" };
        SharedAssigneeCombo.Items.Add(unassigned);
        ComboBoxItem selectedAssignee = unassigned;
        foreach (var m in _activeSharedSnapshot.Members)
        {
            var label = string.IsNullOrWhiteSpace(m.DisplayName) ? m.Uid : m.DisplayName;
            var item = new ComboBoxItem { Content = label, Tag = m.Uid };
            SharedAssigneeCombo.Items.Add(item);
            if (string.Equals(m.Uid, task.Value?.AssigneeUid, StringComparison.Ordinal))
                selectedAssignee = item;
        }
        SharedAssigneeCombo.SelectedItem = selectedAssignee;

        var subject = _app.Coordinator.AuthClient.CurrentSnapshot.Subject;
        var canDelete = _activeSharedSnapshot.List.CanDeleteTask(task, subject);
        SharedInspectorDeleteBtn.IsEnabled = canDelete;
        ToolTipService.SetToolTip(
            SharedInspectorDeleteBtn,
            canDelete ? "删除此共享待办" : "仅清单拥有者或该待办创建者可删（拥有者可在管理设置中开启协作者删除权限）");
    }

    private static void RebuildInspectorTagsPreview(StackPanel panel, string rawTags, bool isDark)
    {
        panel.Children.Clear();
        var parsed = TodoRepository.NormalizeTags(
            (rawTags ?? "").Split([',', '，', ';', '；'], StringSplitOptions.RemoveEmptyEntries));
        var badges = TodoViewTheme.BuildTagBadges(parsed, isDark, maxCount: 10);
        if (badges.Count == 0)
        {
            panel.Visibility = Visibility.Collapsed;
            return;
        }

        foreach (var badge in badges)
        {
            var inner = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 4 };
            inner.Children.Add(new Ellipse { Width = 6, Height = 6, Fill = badge.DotBrush, VerticalAlignment = VerticalAlignment.Center });
            inner.Children.Add(new TextBlock { Text = badge.Label, FontSize = 11, Foreground = badge.ForegroundBrush, VerticalAlignment = VerticalAlignment.Center });
            panel.Children.Add(new Border
            {
                CornerRadius = new CornerRadius(10),
                Padding = new Thickness(7, 2, 7, 2),
                Background = badge.BackgroundBrush,
                Child = inner,
            });
        }
        panel.Visibility = Visibility.Visible;
    }

    private void OnInspectorTagsBoxTextChanged(object sender, TextChangedEventArgs e)
    {
        if (!_suppressInspectorEvents)
            RebuildInspectorTagsPreview(InspectorTagsPreviewPanel, InspectorTagsBox.Text, IsDarkTheme);
    }

    private void OnSharedTagsBoxTextChanged(object sender, TextChangedEventArgs e) =>
        RebuildInspectorTagsPreview(SharedTagsPreviewPanel, SharedTagsBox.Text, IsDarkTheme);

    private void OnCloseInspectorClick(object sender, RoutedEventArgs e) => CloseInspector();

    private void OnEscapeAcceleratorInvoked(KeyboardAccelerator sender, KeyboardAcceleratorInvokedEventArgs args)
    {
        if (ViewModel.SelectedTask is not null || _selectedSharedTask is not null)
        {
            args.Handled = true;
            CloseInspector();
        }
    }

    private void CloseInspector()
    {
        if (_isSharedMode)
        {
            _selectedSharedTask = null;
            SyncAllUiFromViewModel();
        }
        else
        {
            ViewModel.SelectTask(null);
            SyncAllUiFromViewModel();
        }
    }

    private void OnSearchAcceleratorInvoked(KeyboardAccelerator sender, KeyboardAcceleratorInvokedEventArgs args)
    {
        args.Handled = true;
        SidebarSearchBox.Focus(FocusState.Programmatic);
    }

    private void OnSidebarSearchTextChanged(AutoSuggestBox sender, AutoSuggestBoxTextChangedEventArgs args)
    {
        var query = sender.Text ?? "";
        ViewModel.SearchQuery = query;
        if (_isSharedMode && _activeSharedSnapshot is not null)
            PopulateSharedTasks();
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
            Text = ViewModel.AuthStatus == AuthSessionStatus.ReauthRequired ? "重新授权登录" : "切换账号",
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

    private async Task RunSignInFlowAsync(AuthSignInMode mode)
    {
        SignInButton.IsEnabled = false;
        AccountCardButton.IsEnabled = false;
        try
        {
            var pending = await _app.Coordinator.AuthClient.BeginSignInAsync(mode);
            var callbackUri = await _app.AuthBroker.AuthenticateAsync(pending.AuthorizationUri);
            var snapshot = await _app.Coordinator.AuthClient.CompleteCallbackAsync(callbackUri, pending.AttemptId);
            ExitSharedMode();
            _sharedLists.Clear();
            await _app.HandleAuthStateTransitionAsync(snapshot, triggerSync: true);
            await RefreshSharedListsAsync();
        }
        catch (Exception ex)
        {
            ViewModel.StatusBannerMessage = $"登录失败：{ex.Message}";
        }
        finally
        {
            SignInButton.IsEnabled = true;
            AccountCardButton.IsEnabled = true;
        }
    }

    private async void OnSignOutClick(object sender, RoutedEventArgs e)
    {
        ExitSharedMode();
        _sharedLists.Clear();
        _activeSharedSnapshot = null;
        _lastSyncedSharedProfileKey = null;
        await _app.ClearCurrentSharedCacheAsync();
        await _app.Coordinator.AuthClient.SignOutAsync();
        await _app.HandleAuthStateTransitionAsync(_app.Coordinator.AuthClient.CurrentSnapshot, triggerSync: false);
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
            Header = "自建服务 Origin（留空恢复官方 todo-api.yunle.fun）",
            PlaceholderText = "https://todo.example.com",
            Text = _app.Deployment.DeploymentKey == "official" ? "" : _app.Deployment.ApiOrigin,
        };
        var issuerBox = new TextBox
        {
            Header = "可选 OAuth Issuer（默认 <ApiOrigin>/api/auth）",
            PlaceholderText = "https://todo.example.com/api/auth",
            Text = _app.Deployment.DeploymentKey == "official" ? "" : _app.Deployment.AuthIssuerUrl,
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
        var backupRow = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8 };
        backupRow.Children.Add(exportBtn);
        backupRow.Children.Add(importBtn);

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
            Content = "管理云乐坊账号",
            NavigateUri = new Uri(_app.Deployment.AccountManagementUrl),
        };

        var deletionBtn = new Button
        {
            Content = "账号注销与冷静期管理",
            IsEnabled = ViewModel.AuthStatus == AuthSessionStatus.Authenticated,
        };

        var hotkeyText = _desktopShell?.IsHotkeyRegistered == true
            ? "全局快捷键 Ctrl+Alt+T 已启用（可从系统托盘恢复窗口）"
            : "全局快捷键 Ctrl+Alt+T 已被占用或不可用";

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

        var panel = new StackPanel { Spacing = 10 };
        panel.Children.Add(apiBox);
        panel.Children.Add(issuerBox);
        panel.Children.Add(startupToggle);
        panel.Children.Add(widgetToggle);
        panel.Children.Add(new TextBlock { Text = hotkeyText, TextWrapping = TextWrapping.Wrap });
        panel.Children.Add(dataAndIntegrationsExpander);
        panel.Children.Add(deletionBtn);
        panel.Children.Add(openWebBtn);
        panel.Children.Add(openAccountBtn);

        var dialog = new ContentDialog
        {
            Title = "设置与数据管理",
            Content = new ScrollViewer { Content = panel, MaxHeight = 460 },
            PrimaryButtonText = "保存部署设置",
            CloseButtonText = "关闭",
            DefaultButton = ContentDialogButton.Close,
            XamlRoot = RootGrid.XamlRoot,
        };

        deletionBtn.Click += async (_, _) =>
        {
            dialog.Hide();
            await OpenAccountDeletionDialogAsync();
        };

        var result = await dialog.ShowAsync();
        if (result == ContentDialogResult.Primary)
        {
            try
            {
                var rawApi = apiBox.Text.Trim();
                var rawIssuer = issuerBox.Text.Trim();
                var next = string.IsNullOrEmpty(rawApi)
                    ? TodoDeploymentConfig.Official
                    : TodoDeploymentConfig.CreateSelfHosted(
                        rawApi,
                        authIssuerUrl: string.IsNullOrEmpty(rawIssuer) ? null : rawIssuer,
                        allowLocalhostHttp: rawApi.StartsWith("http://", StringComparison.OrdinalIgnoreCase));

                ExitSharedMode();
                _sharedLists.Clear();
                await _app.SwitchDeploymentAsync(next);
            }
            catch (Exception ex)
            {
                ViewModel.StatusBannerMessage = $"部署配置无效：{ex.Message}";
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
            var callbackUri = await _app.AuthBroker.AuthenticateAsync(pending.AuthorizationUri);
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
                Title = "云乐坊账号注销",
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
        picker.FileTypeChoices.Add("Yunle Todo Backup JSON", [".json"]);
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

    private void OnSmartNavClick(object sender, RoutedEventArgs e)
    {
        if (sender is FrameworkElement { Tag: string tag } && Enum.TryParse<TodoSmartFilter>(tag, out var filter))
        {
            ExitSharedMode();
            ViewModel.SelectSmartFilter(filter);
            SyncAllUiFromViewModel();
        }
    }

    private void SelectCustomListFromSidebar(string listId)
    {
        ExitSharedMode();
        ViewModel.SelectCustomList(listId);
        SyncAllUiFromViewModel();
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

        var dialog = new ContentDialog
        {
            Title = "删除清单",
            Content = "删除后该清单中的待办将自动移至「任务 (收件箱)」，确定继续？",
            PrimaryButtonText = "删除",
            CloseButtonText = "取消",
            XamlRoot = RootGrid.XamlRoot,
        };

        if (await dialog.ShowAsync() == ContentDialogResult.Primary)
            await ViewModel.DeleteListAsync(listId);
    }

    private void RebuildPersonalListsSidebar(bool isDark)
    {
        PersonalListsContainer.Children.Clear();
        var buckets = ViewModel.ListGroupBuckets;
        var dropBrush = Application.Current.Resources["AccentFillColorDefaultBrush"] as Brush
            ?? TodoViewTheme.TodayBrush(isDark);

        for (var i = 0; i < buckets.Count; i++)
        {
            var bucket = buckets[i];
            var index = i;
            var groupPanel = new StackPanel { Spacing = 2 };
            var groupBorder = new Border
            {
                CornerRadius = new CornerRadius(6),
                BorderBrush = dropBrush,
                BorderThickness = new Thickness(0),
                AllowDrop = true,
                Child = groupPanel,
            };

            var headerGrid = new Grid
            {
                ColumnDefinitions =
                {
                    new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) },
                    new ColumnDefinition { Width = GridLength.Auto },
                },
                ColumnSpacing = 2,
                CanDrag = buckets.Count > 1,
            };
            headerGrid.DragStarting += (_, args) =>
            {
                _draggingListId = null;
                _draggingGroupId = bucket.GroupId;
                args.Data.RequestedOperation = DataPackageOperation.Move;
                args.Data.SetText($"group:{bucket.GroupId}");
            };
            headerGrid.DropCompleted += (_, _) =>
            {
                _draggingGroupId = null;
                _draggingListId = null;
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
            }

            toggleBtn.Content = toggleContent;
            toggleBtn.Click += async (_, _) => await ViewModel.ToggleListGroupCollapsedAsync(bucket.GroupId);

            headerGrid.ContextFlyout = CreateGroupMenuFlyout(bucket, index, buckets.Count);

            var moreBtn = new Button
            {
                Style = Application.Current.Resources["SubtleIconButtonStyle"] as Style,
                Width = 26,
                Height = 26,
                Content = new FontIcon { Glyph = "\uE712", FontSize = 11 },
                Flyout = CreateGroupMenuFlyout(bucket, index, buckets.Count),
            };
            ToolTipService.SetToolTip(moreBtn, "分组操作");

            Grid.SetColumn(toggleBtn, 0);
            Grid.SetColumn(moreBtn, 1);
            headerGrid.Children.Add(toggleBtn);
            headerGrid.Children.Add(moreBtn);
            groupPanel.Children.Add(headerGrid);

            if (!bucket.IsCollapsed)
            {
                foreach (var list in bucket.Lists)
                    groupPanel.Children.Add(CreateSidebarCustomListRow(list, indented: true, dropBrush: dropBrush, isDark: isDark));
            }

            groupBorder.DragOver += (_, args) =>
            {
                if (_draggingGroupId is string draggedGid
                    && !string.Equals(draggedGid, bucket.GroupId, StringComparison.OrdinalIgnoreCase))
                {
                    args.AcceptedOperation = DataPackageOperation.Move;
                    args.DragUIOverride.Caption = "移动到此处";
                    var insertAfter = args.GetPosition(groupBorder).Y >= groupBorder.ActualHeight / 2;
                    groupBorder.BorderThickness = insertAfter
                        ? new Thickness(0, 0, 0, 2)
                        : new Thickness(0, 2, 0, 0);
                }
                else if (_draggingListId is not null)
                {
                    args.AcceptedOperation = DataPackageOperation.Move;
                    args.DragUIOverride.Caption = $"移入「{bucket.Name}」";
                    groupBorder.BorderThickness = new Thickness(1);
                }
            };
            groupBorder.DragLeave += (_, _) =>
            {
                groupBorder.BorderThickness = new Thickness(0);
            };
            groupBorder.Drop += async (_, args) =>
            {
                groupBorder.BorderThickness = new Thickness(0);
                if (_draggingGroupId is string draggedGid
                    && !string.Equals(draggedGid, bucket.GroupId, StringComparison.OrdinalIgnoreCase))
                {
                    var insertAfter = args.GetPosition(groupBorder).Y >= groupBorder.ActualHeight / 2;
                    _draggingGroupId = null;
                    _draggingListId = null;

                    var currentIds = ViewModel.ListGroupBuckets.Select(b => b.GroupId).ToList();
                    var remaining = currentIds
                        .Where(id => !string.Equals(id, draggedGid, StringComparison.OrdinalIgnoreCase))
                        .ToList();
                    var targetIdx = remaining.FindIndex(id => string.Equals(id, bucket.GroupId, StringComparison.OrdinalIgnoreCase));
                    if (targetIdx >= 0)
                    {
                        var insertAt = insertAfter ? targetIdx + 1 : targetIdx;
                        remaining.Insert(insertAt, draggedGid);
                        await ViewModel.ReorderListGroupsAsync(remaining);
                    }
                }
                else if (_draggingListId is string draggedLid)
                {
                    _draggingGroupId = null;
                    _draggingListId = null;
                    await ViewModel.SetListGroupAsync(draggedLid, bucket.GroupId, bucket.Name);
                }
            };

            PersonalListsContainer.Children.Add(groupBorder);
        }

        foreach (var list in ViewModel.UngroupedLists)
            PersonalListsContainer.Children.Add(CreateSidebarCustomListRow(list, indented: false, dropBrush: dropBrush, isDark: isDark));
    }

    private MenuFlyout CreateGroupMenuFlyout(TodoListGroupBucket bucket, int index, int total)
    {
        var flyout = new MenuFlyout();
        if (index > 0)
        {
            var moveUpItem = new MenuFlyoutItem { Text = "上移分组", Icon = new FontIcon { Glyph = "\uE74A" } };
            moveUpItem.Click += async (_, _) => await ViewModel.MoveListGroupAsync(bucket.GroupId, -1);
            flyout.Items.Add(moveUpItem);
        }
        if (index < total - 1)
        {
            var moveDownItem = new MenuFlyoutItem { Text = "下移分组", Icon = new FontIcon { Glyph = "\uE74B" } };
            moveDownItem.Click += async (_, _) => await ViewModel.MoveListGroupAsync(bucket.GroupId, 1);
            flyout.Items.Add(moveDownItem);
        }
        if (total > 1)
            flyout.Items.Add(new MenuFlyoutSeparator());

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

    private UIElement CreateSidebarCustomListRow(TodoListItem list, bool indented, Brush dropBrush, bool isDark)
    {
        var isSelected = !_isSharedMode
            && ViewModel.CurrentFilter == TodoSmartFilter.CustomList
            && string.Equals(ViewModel.SelectedListId, list.Id, StringComparison.OrdinalIgnoreCase);

        var accent = TodoViewTheme.GetCustomListColor(list.Id, isDark);
        var accentBrush = TodoViewTheme.Brush(accent);
        var rowBackground = isSelected
            ? TodoViewTheme.Brush(TodoViewTheme.WithAlpha(accent, isDark ? (byte)38 : (byte)24))
            : TodoViewTheme.TransparentBrush;

        var container = new Border
        {
            CornerRadius = new CornerRadius(6),
            Background = rowBackground,
            BorderBrush = dropBrush,
            BorderThickness = new Thickness(0),
            Margin = indented ? new Thickness(16, 0, 0, 0) : new Thickness(0),
            CanDrag = true,
            AllowDrop = !indented,
            ContextFlyout = CreateListMenuFlyout(list.Id),
        };
        container.DragStarting += (_, args) =>
        {
            _draggingGroupId = null;
            _draggingListId = list.Id;
            args.Data.RequestedOperation = DataPackageOperation.Move;
            args.Data.SetText($"list:{list.Id}");
        };
        container.DropCompleted += (_, _) =>
        {
            _draggingGroupId = null;
            _draggingListId = null;
        };
        if (!indented)
        {
            container.DragOver += (_, args) =>
            {
                if (_draggingListId is not null)
                {
                    args.AcceptedOperation = DataPackageOperation.Move;
                    args.DragUIOverride.Caption = "移出分组";
                    container.BorderThickness = new Thickness(1);
                }
            };
            container.DragLeave += (_, _) =>
            {
                container.BorderThickness = new Thickness(0);
            };
            container.Drop += async (_, _) =>
            {
                container.BorderThickness = new Thickness(0);
                if (_draggingListId is string draggedLid)
                {
                    _draggingGroupId = null;
                    _draggingListId = null;
                    await ViewModel.SetListGroupAsync(draggedLid, null, null);
                }
            };
        }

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
        selectBtn.Click += (_, _) => SelectCustomListFromSidebar(list.Id);

        var moreBtn = new Button
        {
            Style = Application.Current.Resources["SubtleIconButtonStyle"] as Style,
            Width = 26,
            Height = 26,
            Content = new FontIcon { Glyph = "\uE712", FontSize = 11, Foreground = TodoViewTheme.MutedBrush(isDark) },
            Flyout = CreateListMenuFlyout(list.Id),
        };
        ToolTipService.SetToolTip(moreBtn, "清单操作");

        Grid.SetColumn(selectBtn, 0);
        Grid.SetColumn(moreBtn, 1);
        grid.Children.Add(selectBtn);
        grid.Children.Add(moreBtn);

        container.Child = grid;
        return container;
    }

    private void RebuildTagsSidebar(bool isDark)
    {
        TagsContainer.Children.Clear();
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
            btn.Click += (_, _) =>
            {
                ExitSharedMode();
                ViewModel.SelectTagFilter(tagCopy);
                SyncAllUiFromViewModel();
            };

            TagsContainer.Children.Add(new Border
            {
                CornerRadius = new CornerRadius(6),
                Background = rowBg,
                Child = btn,
            });
        }
    }

    private void RebuildSharedListsSidebar(bool isDark)
    {
        SharedListsContainer.Children.Clear();
        var collabColor = TodoViewTheme.GetSharedListColor(isDark);
        var collabBrush = TodoViewTheme.Brush(collabColor);
        var activeSharedId = _activeSharedListIdForFilter ?? _activeSharedSnapshot?.List.Id;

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
            textStack.Children.Add(new TextBlock
            {
                Text = shared.Title,
                FontWeight = isSelected ? FontWeights.SemiBold : FontWeights.Normal,
                TextTrimming = TextTrimming.CharacterEllipsis,
            });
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
                _isSharedMode = true;
                _selectedSharedTask = null;
                if (!string.Equals(_activeSharedListIdForFilter, sharedId, StringComparison.Ordinal))
                {
                    _activeSharedListIdForFilter = sharedId;
                    _sharedTagFilter = TodoTagFilter.All;
                }
                await LoadSharedSnapshotAsync(sharedId, forceRefresh: false);
            };

            SharedListsContainer.Children.Add(new Border
            {
                CornerRadius = new CornerRadius(6),
                Background = rowBg,
                Child = btn,
            });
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

        QuickAddBox.Text = "";
        if (_isSharedMode && _activeSharedSnapshot is not null)
        {
            await CreateSharedTaskAsync(title);
            return;
        }
        await ViewModel.QuickAddTaskAsync(title);
    }

    private static void PlayTaskInteractionSound(bool isCompleting)
    {
        try
        {
            ElementSoundPlayer.Play(isCompleting ? ElementSoundKind.Invoke : ElementSoundKind.MovePrevious);
        }
        catch
        {
            // Ignore audio playback issues in headless or unsupported audio configurations.
        }
    }

    private async void OnTaskRowToggleCompletedClick(object sender, RoutedEventArgs e)
    {
        if (sender is not FrameworkElement { Tag: string taskId })
            return;

        if (_isSharedMode)
            await ToggleSharedTaskCompletedAsync(taskId);
        else
            await TogglePersonalTaskCompletedAsync(taskId);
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

    private async Task TogglePersonalTaskCompletedAsync(string taskId)
    {
        var existing = ViewModel.ActiveTasks.FirstOrDefault(t => string.Equals(t.Id, taskId, StringComparison.OrdinalIgnoreCase))
            ?? ViewModel.CompletedTasks.FirstOrDefault(t => string.Equals(t.Id, taskId, StringComparison.OrdinalIgnoreCase));
        var isCompleting = existing is null || !existing.IsCompleted;
        await ViewModel.ToggleTaskCompletedAsync(taskId);
        PlayTaskInteractionSound(isCompleting);
    }

    private void OnTaskSelectionChanged(object sender, SelectionChangedEventArgs e)
    {
        if (_suppressTaskSelectionEvents)
            return;

        if (sender is ListView lv && lv.SelectedItem is TaskRowViewModel { PersonalTask: { } selected })
        {
            _suppressTaskSelectionEvents = true;
            try
            {
                if (ReferenceEquals(lv, ActiveTasksView))
                    CompletedTasksView.SelectedItem = null;
                else
                    ActiveTasksView.SelectedItem = null;
            }
            finally
            {
                _suppressTaskSelectionEvents = false;
            }

            ViewModel.SelectTask(selected);
            SyncAllUiFromViewModel();
        }
    }

    private async void OnInspectorToggleCompleteClick(object sender, RoutedEventArgs e)
    {
        if (ViewModel.SelectedTask is { } task)
            await TogglePersonalTaskCompletedAsync(task.Id);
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
        InspectorReminderPickers.Visibility = InspectorReminderToggle.IsOn ? Visibility.Visible : Visibility.Collapsed;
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
        await SaveInspectorDraftFieldsAsync();
    }

    private async void OnReminderTomorrowMorningClick(object sender, RoutedEventArgs e)
    {
        ViewModel.DraftReminderEnabled = true;
        ViewModel.DraftReminderDate = new DateTimeOffset(DateTime.Today.AddDays(1));
        ViewModel.DraftReminderTime = new TimeSpan(9, 0, 0);
        await SaveInspectorDraftFieldsAsync();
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
        if (sender is FrameworkElement { Tag: string stepId })
            await ViewModel.RemoveChecklistStepAsync(stepId);
    }

    private async void OnUploadAttachmentClick(object sender, RoutedEventArgs e)
    {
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
        if (file is null)
            return;

        try
        {
            var (result, bytes) = await _app.AttachmentClient.UploadImageFileAsync(task.Id, file.Path, subject);
            Directory.CreateDirectory(_app.AttachmentCacheRoot);
            var ext = System.IO.Path.GetExtension(result.Attachment.Name);
            await File.WriteAllBytesAsync(System.IO.Path.Combine(_app.AttachmentCacheRoot, $"{result.Attachment.Id}{ext}"), bytes);
            await ViewModel.ApplyAttachmentServerRecordAsync(result.Record);
            ViewModel.StatusBannerMessage = $"已上传附件：{result.Attachment.Name}";
        }
        catch (Exception ex)
        {
            ViewModel.StatusBannerMessage = $"上传图片失败：{ex.Message}";
        }
    }

    private async void OnPreviewAttachmentClick(object sender, RoutedEventArgs e)
    {
        var subject = _app.Coordinator.AuthClient.CurrentSnapshot.Subject;
        if (sender is not FrameworkElement { Tag: string attachmentId } || string.IsNullOrWhiteSpace(subject))
            return;

        var attachment = ViewModel.SelectedAttachments.FirstOrDefault(a => string.Equals(a.Id, attachmentId, StringComparison.OrdinalIgnoreCase));
        try
        {
            var dl = await _app.AttachmentClient.GetDownloadUrlAsync(attachmentId, subject);
            var bytes = await _app.AttachmentClient.DownloadBytesAsync(dl.DownloadUrl);
            Directory.CreateDirectory(_app.AttachmentCacheRoot);
            var ext = System.IO.Path.GetExtension(attachment?.Name ?? ".img");
            if (string.IsNullOrEmpty(ext))
                ext = $".{YunleTodo.Core.Sync.TodoAttachmentImageInspector.ExtensionForContentType(attachment?.ContentType ?? "image/png")}";
            var cachePath = System.IO.Path.Combine(_app.AttachmentCacheRoot, $"{attachmentId}{ext}");
            await File.WriteAllBytesAsync(cachePath, bytes);
            var storageFile = await Windows.Storage.StorageFile.GetFileFromPathAsync(cachePath);
            await Launcher.LaunchFileAsync(storageFile);
        }
        catch (Exception ex)
        {
            ViewModel.StatusBannerMessage = $"下载附件失败：{ex.Message}";
        }
    }

    private async void OnDeleteAttachmentClick(object sender, RoutedEventArgs e)
    {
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
            await ViewModel.ApplyAttachmentServerRecordAsync(result.Record);
        }
        catch (Exception ex)
        {
            ViewModel.StatusBannerMessage = $"删除附件失败：{ex.Message}";
        }
    }

    private async void OnSaveInspectorClick(object sender, RoutedEventArgs e) =>
        await SaveInspectorDraftFieldsAsync();

    private async Task SaveInspectorDraftFieldsAsync()
    {
        ViewModel.DraftTitle = InspectorTitleBox.Text;
        ViewModel.DraftNote = InspectorNoteBox.Text;
        ViewModel.DraftTagsText = InspectorTagsBox.Text;
        await ViewModel.SaveSelectedTaskDraftAsync();
    }

    private async void OnDeleteInspectorClick(object sender, RoutedEventArgs e) =>
        await ViewModel.DeleteSelectedTaskAsync();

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
        if (_isSharedMode && _activeSharedSnapshot is not null)
            await LoadSharedSnapshotAsync(_activeSharedSnapshot.List.Id, forceRefresh: false);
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
        var subject = _app.Coordinator.AuthClient.CurrentSnapshot.Subject;
        if (ViewModel.AuthStatus != AuthSessionStatus.Authenticated || string.IsNullOrWhiteSpace(subject))
            return;

        await SyncSharedProfileIfNeededAsync(subject);

        var store = _app.GetActiveSharedListsStore();
        if (store is not null)
        {
            var cached = await store.GetCachedListsAsync();
            if (cached.Count > 0 && _sharedLists.Count == 0)
            {
                foreach (var item in cached)
                    _sharedLists.Add(item);
                RebuildSharedListsSidebar(IsDarkTheme);
            }
        }

        try
        {
            var lists = await _app.SharedApiClient.ListSharedListsAsync(subject);
            _sharedLists.Clear();
            foreach (var l in lists)
                _sharedLists.Add(l);
            if (store is not null)
                await store.SaveListsAsync(lists);
            RebuildSharedListsSidebar(IsDarkTheme);
        }
        catch (Exception ex)
        {
            ViewModel.StatusBannerMessage = $"拉取共享清单失败：{ex.Message}";
        }
    }

    private async void OnRefreshSelectedSharedClick(object sender, RoutedEventArgs e)
    {
        if (_activeSharedSnapshot is not null)
            await LoadSharedSnapshotAsync(_activeSharedSnapshot.List.Id, forceRefresh: true);
    }

    private async Task LoadSharedSnapshotAsync(string listId, bool forceRefresh)
    {
        var subject = _app.Coordinator.AuthClient.CurrentSnapshot.Subject;
        if (string.IsNullOrWhiteSpace(subject))
            return;

        var store = _app.GetActiveSharedListsStore();
        if (store is not null && !forceRefresh)
        {
            var (cached, cachedEtag) = await store.GetSnapshotAsync(listId);
            if (cached is not null)
            {
                _activeSharedSnapshot = cached;
                _activeSharedEtag = cachedEtag;
                PopulateSharedTasks();
            }
        }

        try
        {
            var knownRev = forceRefresh ? null : _activeSharedEtag;
            var res = await _app.SharedApiClient.FetchSnapshotAsync(listId, knownRev, subject);
            if (!res.NotModified && res.Snapshot is not null)
            {
                _activeSharedSnapshot = res.Snapshot;
                _activeSharedEtag = res.ETag;
                if (store is not null)
                    await store.SaveSnapshotAsync(listId, res.Snapshot, res.ETag);
                PopulateSharedTasks();
            }
        }
        catch (SharedApiException ex) when (ex.Code == "not_a_member")
        {
            if (store is not null)
                await store.DeleteListCacheAsync(listId);
            ExitSharedMode();
            await RefreshSharedListsAsync();
            ViewModel.StatusBannerMessage = ex.Message;
            SyncAllUiFromViewModel();
        }
        catch (Exception ex)
        {
            ViewModel.StatusBannerMessage = $"同步共享清单失败：{ex.Message}";
        }
    }

    private void PopulateSharedTasks()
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
                    _sharedActiveTasks.Add(task);
            }

            if (_selectedSharedTask is not null)
            {
                _selectedSharedTask = _activeSharedSnapshot.Tasks
                    .FirstOrDefault(t => string.Equals(t.Id, _selectedSharedTask.Id, StringComparison.Ordinal) && t.DeletedAt is null);
            }
        }

        SyncAllUiFromViewModel();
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
        var dialog = new ContentDialog
        {
            Title = "新建共享协作清单",
            Content = box,
            PrimaryButtonText = "创建",
            CloseButtonText = "取消",
            DefaultButton = ContentDialogButton.Primary,
            XamlRoot = RootGrid.XamlRoot,
        };

        if (await dialog.ShowAsync() == ContentDialogResult.Primary && !string.IsNullOrWhiteSpace(box.Text))
        {
            try
            {
                var created = await _app.SharedApiClient.CreateSharedListAsync(
                    id: Guid.NewGuid().ToString("D").ToLowerInvariant(),
                    title: box.Text.Trim(),
                    displayName: ViewModel.AccountDisplayName,
                    expectedSubject: subject,
                    avatarUrl: ViewModel.AccountAvatarUrl);
                await RefreshSharedListsAsync();
                _isSharedMode = true;
                _activeSharedListIdForFilter = created.Id;
                await LoadSharedSnapshotAsync(created.Id, forceRefresh: true);
            }
            catch (Exception ex)
            {
                ViewModel.StatusBannerMessage = $"创建共享清单失败：{ex.Message}";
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
            ViewModel.StatusBannerMessage = "请先登录云乐坊账号后再加入共享清单";
            return;
        }

        var input = new TextBox
        {
            Header = "邀请链接或邀请口令（#token=...）",
            Text = prefillInput ?? "",
            PlaceholderText = "https://todo.yunle.fun/join#token=... 或 fun.yunle.todo://join#token=...",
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

            try
            {
                var preview = await _app.SharedApiClient.PreviewInviteAsync(token, subject);
                var joined = await _app.SharedApiClient.JoinInviteAsync(token, ViewModel.AccountDisplayName, subject, ViewModel.AccountAvatarUrl);
                await RefreshSharedListsAsync();
                _isSharedMode = true;
                _activeSharedListIdForFilter = joined.List.Id;
                await LoadSharedSnapshotAsync(joined.List.Id, forceRefresh: true);
                ViewModel.StatusBannerMessage = $"已加入共享清单「{preview.ListTitle}」";
            }
            catch (Exception ex)
            {
                ViewModel.StatusBannerMessage = $"加入共享清单失败：{ex.Message}";
            }
        }
    }

    private async void OnManageSharedListClick(object sender, RoutedEventArgs e)
    {
        var subject = _app.Coordinator.AuthClient.CurrentSnapshot.Subject;
        if (_activeSharedSnapshot is null || string.IsNullOrWhiteSpace(subject))
            return;

        var list = _activeSharedSnapshot.List;
        var stack = new StackPanel { Spacing = 10 };
        var shareLinkBox = new TextBox { Header = "最新邀请链接", IsReadOnly = true, PlaceholderText = "点击「生成邀请链接」创建" };

        if (list.IsOwner)
        {
            var createInviteBtn = new Button { Content = "生成 7 天邀请链接" };
            createInviteBtn.Click += async (_, _) =>
            {
                try
                {
                    var created = await _app.SharedApiClient.CreateInviteAsync(list.Id, 24 * 7, 20, subject);
                    shareLinkBox.Text = SharedInviteTokenParser.BuildShareUrl(_app.Deployment.WebOrigin, created.Token);
                }
                catch (Exception ex)
                {
                    ViewModel.StatusBannerMessage = ex.Message;
                }
            };
            stack.Children.Add(createInviteBtn);
            stack.Children.Add(shareLinkBox);

            var suppressPolicyToggle = false;
            var collabDeleteToggle = new ToggleSwitch
            {
                Header = "允许协作者删除任意待办",
                OnContent = "已开启（所有协作者均可删）",
                OffContent = "仅拥有者或提出人可删",
                IsOn = list.AllowCollaboratorDelete,
            };
            collabDeleteToggle.Toggled += async (_, _) =>
            {
                if (suppressPolicyToggle)
                    return;
                var nextAllow = collabDeleteToggle.IsOn;
                collabDeleteToggle.IsEnabled = false;
                try
                {
                    var updated = await _app.SharedApiClient.UpdateSharedListAsync(
                        list.Id,
                        title: null,
                        allowCollaboratorDelete: nextAllow,
                        subject);
                    if (_activeSharedSnapshot is not null && string.Equals(_activeSharedSnapshot.List.Id, list.Id, StringComparison.Ordinal))
                    {
                        _activeSharedSnapshot = _activeSharedSnapshot with
                        {
                            List = _activeSharedSnapshot.List with
                            {
                                AllowCollaboratorDelete = updated.AllowCollaboratorDelete,
                                ListRevision = updated.ListRevision,
                                UpdatedAt = updated.UpdatedAt,
                            },
                        };
                        SyncSharedInspectorFromSelection();
                    }
                    await RefreshSharedListsAsync();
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
                    : "协作删除权限：仅拥有者或待办提出人可删",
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
                var removeBtn = new Button { Content = "移除" };
                Grid.SetColumn(removeBtn, 2);
                removeBtn.Click += async (_, _) =>
                {
                    await _app.SharedApiClient.RemoveMemberAsync(list.Id, member.Uid, subject);
                    removeBtn.IsEnabled = false;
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

        if (await dialog.ShowAsync() == ContentDialogResult.Primary)
        {
            try
            {
                if (list.IsOwner)
                    await _app.SharedApiClient.DissolveSharedListAsync(list.Id, subject);
                else
                    await _app.SharedApiClient.LeaveSharedListAsync(list.Id, subject);

                if (_app.GetActiveSharedListsStore() is { } store)
                    await store.DeleteListCacheAsync(list.Id);
                ExitSharedMode();
                await RefreshSharedListsAsync();
                SyncAllUiFromViewModel();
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
        if (_activeSharedSnapshot is null || string.IsNullOrWhiteSpace(subject))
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

        if (sender is ListView lv && lv.SelectedItem is TaskRowViewModel { SharedTask: { } selected })
        {
            _suppressTaskSelectionEvents = true;
            try
            {
                if (ReferenceEquals(lv, SharedActiveTasksView))
                    SharedCompletedTasksView.SelectedItem = null;
                else
                    SharedActiveTasksView.SelectedItem = null;
            }
            finally
            {
                _suppressTaskSelectionEvents = false;
            }

            _selectedSharedTask = selected;
            SyncAllUiFromViewModel();
        }
    }

    private async Task ToggleSharedTaskCompletedAsync(string taskId)
    {
        var subject = _app.Coordinator.AuthClient.CurrentSnapshot.Subject;
        if (_activeSharedSnapshot is not null && !string.IsNullOrWhiteSpace(subject))
        {
            var existing = _activeSharedSnapshot.Tasks.FirstOrDefault(t => string.Equals(t.Id, taskId, StringComparison.OrdinalIgnoreCase));
            if (existing?.Value is not { } val)
                return;

            var isCompleting = !val.IsCompleted;
            var next = val with { Status = isCompleting ? TodoStatus.Completed : TodoStatus.NotStarted };
            await ExecuteSharedMutationAsync(existing.Id, existing.Version, next, subject);
            PlayTaskInteractionSound(isCompleting);
        }
    }

    private async Task ToggleSharedTaskImportantAsync(string taskId)
    {
        var subject = _app.Coordinator.AuthClient.CurrentSnapshot.Subject;
        if (_activeSharedSnapshot is not null && !string.IsNullOrWhiteSpace(subject))
        {
            var existing = _activeSharedSnapshot.Tasks.FirstOrDefault(t => string.Equals(t.Id, taskId, StringComparison.OrdinalIgnoreCase));
            if (existing?.Value is not { } val)
                return;

            var next = val with { Importance = val.IsImportant ? TodoImportance.Normal : TodoImportance.High };
            await ExecuteSharedMutationAsync(existing.Id, existing.Version, next, subject);
        }
    }

    private async void OnSharedInspectorCompleteClick(object sender, RoutedEventArgs e)
    {
        if (_selectedSharedTask?.Value is { } val && _app.Coordinator.AuthClient.CurrentSnapshot.Subject is { } subject)
        {
            var next = val with { Status = val.IsCompleted ? TodoStatus.NotStarted : TodoStatus.Completed };
            await ExecuteSharedMutationAsync(_selectedSharedTask.Id, _selectedSharedTask.Version, next, subject);
        }
    }

    private async void OnSharedInspectorImportantClick(object sender, RoutedEventArgs e)
    {
        if (_selectedSharedTask?.Value is { } val && _app.Coordinator.AuthClient.CurrentSnapshot.Subject is { } subject)
        {
            var next = val with { Importance = val.IsImportant ? TodoImportance.Normal : TodoImportance.High };
            await ExecuteSharedMutationAsync(_selectedSharedTask.Id, _selectedSharedTask.Version, next, subject);
        }
    }

    private void OnSharedDueTodayClick(object sender, RoutedEventArgs e) =>
        SharedDuePicker.Date = new DateTimeOffset(DateTime.Today);

    private void OnSharedDueTomorrowClick(object sender, RoutedEventArgs e) =>
        SharedDuePicker.Date = new DateTimeOffset(DateTime.Today.AddDays(1));

    private void OnSharedDueClearClick(object sender, RoutedEventArgs e) =>
        SharedDuePicker.Date = null;

    private async void OnSaveSharedInspectorClick(object sender, RoutedEventArgs e)
    {
        if (_selectedSharedTask?.Value is not { } current
            || _app.Coordinator.AuthClient.CurrentSnapshot.Subject is not { } subject)
        {
            return;
        }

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

        var next = current with
        {
            Title = nextTitle,
            Body = nextNote,
            DueDateTime = nextDue,
            AssigneeUid = nextAssignee,
            Tags = nextTags.Count > 0 ? nextTags : null,
        };
        await ExecuteSharedMutationAsync(_selectedSharedTask.Id, _selectedSharedTask.Version, next, subject);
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
            SyncAllUiFromViewModel();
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
            SyncAllUiFromViewModel();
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
            ViewModel.SelectTask(task);
            await ViewModel.ToggleSelectedTaskMyDayAsync();
            SyncAllUiFromViewModel();
        };
        flyout.Items.Add(toggleMyDayItem);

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
                SyncAllUiFromViewModel();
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
        if (_activeSharedSnapshot is null || string.IsNullOrWhiteSpace(subject))
            return;
        if (!_activeSharedSnapshot.List.CanDeleteTask(task, subject))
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
        if (await confirm.ShowAsync() == ContentDialogResult.Primary)
        {
            if (_selectedSharedTask is not null && string.Equals(_selectedSharedTask.Id, task.Id, StringComparison.Ordinal))
                _selectedSharedTask = null;
            await ExecuteSharedMutationAsync(task.Id, task.Version, value: null, subject);
        }
    }

    private async Task ExecuteSharedMutationAsync(string taskId, int expectedVersion, SharedTaskValue? value, string subject)
    {
        if (_activeSharedSnapshot is null)
            return;

        try
        {
            _ = await _app.SharedApiClient.MutateTaskAsync(
                _activeSharedSnapshot.List.Id,
                Guid.NewGuid().ToString("D").ToLowerInvariant(),
                taskId,
                _activeSharedSnapshot.List.MembershipInstanceId,
                expectedVersion,
                value,
                subject);
            await LoadSharedSnapshotAsync(_activeSharedSnapshot.List.Id, forceRefresh: true);
        }
        catch (SharedApiException ex) when (ex.Code == "version_conflict")
        {
            ViewModel.StatusBannerMessage = ex.Message;
            await LoadSharedSnapshotAsync(_activeSharedSnapshot.List.Id, forceRefresh: true);
        }
        catch (Exception ex)
        {
            ViewModel.StatusBannerMessage = $"共享清单更新失败：{ex.Message}";
        }
    }

    private TodoTaskViewMode GetCurrentSharedViewMode(string listId) =>
        _sharedViewModeByListId.TryGetValue(listId, out var mode) ? mode : TodoTaskViewMode.Flat;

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
            var dir = System.IO.Path.GetDirectoryName(ViewModesSettingsPath);
            if (!string.IsNullOrWhiteSpace(dir))
                Directory.CreateDirectory(dir);

            var payload = new PersistedViewModes
            {
                Personal = new Dictionary<string, string>(ViewModel.ExportViewModes(), StringComparer.Ordinal),
                Shared = _sharedViewModeByListId.ToDictionary(
                    kvp => kvp.Key,
                    kvp => kvp.Value == TodoTaskViewMode.ByTag ? "byTag" : "flat",
                    StringComparer.Ordinal),
            };
            File.WriteAllText(ViewModesSettingsPath, JsonSerializer.Serialize(payload));
        }
        catch
        {
            // Ignore IO errors when saving non-critical UI preferences.
        }
    }

    private void OnToggleViewModeClick(object sender, RoutedEventArgs e)
    {
        if (_isSharedMode && _activeSharedSnapshot is not null)
        {
            var listId = _activeSharedSnapshot.List.Id;
            var next = GetCurrentSharedViewMode(listId) == TodoTaskViewMode.ByTag
                ? TodoTaskViewMode.Flat
                : TodoTaskViewMode.ByTag;
            _sharedViewModeByListId[listId] = next;
        }
        else
        {
            var next = ViewModel.CurrentViewMode == TodoTaskViewMode.ByTag
                ? TodoTaskViewMode.Flat
                : TodoTaskViewMode.ByTag;
            ViewModel.SetViewMode(next);
        }

        SavePersistedViewModes();
        SyncAllUiFromViewModel();
    }

    private void RebuildPersonalTagFilterStrip(bool isDark)
    {
        TagFilterStripPanel.Children.Clear();
        if (ViewModel.CurrentFilter == TodoSmartFilter.Tag)
        {
            TagFilterStripScroll.Visibility = Visibility.Collapsed;
            return;
        }

        var tags = ViewModel.CurrentViewTags;
        var uncategorized = ViewModel.UncategorizedCount;
        if (tags.Count == 0 && uncategorized == 0 && ViewModel.InViewTagFilter.IsAll)
        {
            TagFilterStripScroll.Visibility = Visibility.Collapsed;
            return;
        }

        PopulateTagFilterChips(
            activeFilter: ViewModel.InViewTagFilter,
            tags: tags,
            uncategorizedCount: uncategorized,
            isDark: isDark,
            onSelect: filter =>
            {
                ViewModel.SetInViewTagFilter(filter);
                SyncAllUiFromViewModel();
            });
    }

    private void RebuildSharedTagFilterStrip(bool isDark)
    {
        TagFilterStripPanel.Children.Clear();
        if (_activeSharedSnapshot is null)
        {
            TagFilterStripScroll.Visibility = Visibility.Collapsed;
            return;
        }

        var (tags, uncategorized) = ComputeSharedActiveTagCounts();
        if (tags.Count == 0 && uncategorized == 0 && _sharedTagFilter.IsAll)
        {
            TagFilterStripScroll.Visibility = Visibility.Collapsed;
            return;
        }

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
        QuickAddAutocompletePanel.Children.Clear();
        var trailing = TodoTagHelper.DetectTrailingTagQuery(QuickAddBox.Text ?? "");
        if (trailing is null)
        {
            QuickAddAutocompleteScroll.Visibility = Visibility.Collapsed;
            return;
        }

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

    private void RebuildPersonalGroupedTasks(IReadOnlyList<TagGroupBucket<TodoTaskItem>> groups, bool isDark, DateOnly today)
    {
        PersonalGroupedTasksPanel.Children.Clear();
        var selectedId = ViewModel.SelectedTask?.Id;

        foreach (var group in groups)
        {
            var card = BuildTagGroupCard(
                group: group,
                isDark: isDark,
                buildRow: task =>
                {
                    var isSelected = string.Equals(task.Id, selectedId, StringComparison.OrdinalIgnoreCase);
                    var rowVm = TaskRowViewModel.FromPersonal(
                        task,
                        _currentTheme,
                        ViewModel.CurrentFilter,
                        ViewModel.ResolveListTitle,
                        today,
                        isSelected,
                        isDark);
                    return BuildGroupedTaskRow(
                        rowVm,
                        onSelect: () =>
                        {
                            ViewModel.SelectTask(task);
                            SyncAllUiFromViewModel();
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
        if (_activeSharedSnapshot is null)
            return;

        var selectedId = _selectedSharedTask?.Id;
        var memberNames = _activeSharedSnapshot.Members.ToDictionary(
            m => m.Uid,
            m => string.IsNullOrWhiteSpace(m.DisplayName) ? m.Uid : m.DisplayName,
            StringComparer.Ordinal);

        foreach (var group in groups)
        {
            var card = BuildTagGroupCard(
                group: group,
                isDark: isDark,
                buildRow: task =>
                {
                    var isSelected = string.Equals(task.Id, selectedId, StringComparison.Ordinal);
                    var rowVm = TaskRowViewModel.FromShared(task, _currentTheme, memberNames, today, isSelected, isDark);
                    return BuildGroupedTaskRow(
                        rowVm,
                        onSelect: () =>
                        {
                            _selectedSharedTask = task;
                            SyncAllUiFromViewModel();
                        });
                },
                onInlineQuickAdd: group.IsUncategorized
                    ? null
                    : text => CreateSharedTaskAsync(text, new[] { group.Label }));
            SharedGroupedTasksPanel.Children.Add(card);
        }
    }

    private Border BuildTagGroupCard<T>(
        TagGroupBucket<T> group,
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

            Grid.SetColumn(inlineBox, 0);
            Grid.SetColumn(addBtn, 1);
            quickGrid.Children.Add(inlineBox);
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

    private UIElement BuildGroupedTaskRow(TaskRowViewModel rowVm, Action onSelect)
    {
        var cardGrid = new Grid
        {
            ColumnSpacing = 10,
            DataContext = rowVm,
        };
        cardGrid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        cardGrid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        cardGrid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });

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

        var textStack = new StackPanel { Spacing = 4, VerticalAlignment = VerticalAlignment.Center };
        textStack.Children.Add(new TextBlock
        {
            Text = rowVm.Title,
            FontSize = 14,
            TextWrapping = TextWrapping.Wrap,
        });

        if (rowVm.MetadataRowVisibility == Visibility.Visible)
        {
            var metaRow = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 10 };
            if (rowVm.ListVisibility == Visibility.Visible)
            {
                metaRow.Children.Add(new TextBlock
                {
                    Text = rowVm.ListLabel,
                    Style = Application.Current.Resources["CaptionTextBlockStyle"] as Style,
                    Foreground = rowVm.MutedBrush,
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
                var tagsWrap = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 4, VerticalAlignment = VerticalAlignment.Center };
                foreach (var badge in rowVm.TagBadges)
                {
                    var pillContent = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 4 };
                    pillContent.Children.Add(new Ellipse { Width = 6, Height = 6, Fill = badge.DotBrush, VerticalAlignment = VerticalAlignment.Center });
                    pillContent.Children.Add(new TextBlock { Text = badge.Label, FontSize = 11, Foreground = badge.ForegroundBrush, VerticalAlignment = VerticalAlignment.Center });
                    tagsWrap.Children.Add(new Border
                    {
                        CornerRadius = new CornerRadius(10),
                        Padding = new Thickness(6, 1, 6, 1),
                        Background = badge.BackgroundBrush,
                        Child = pillContent,
                    });
                }
                metaRow.Children.Add(tagsWrap);
            }
            textStack.Children.Add(metaRow);
        }

        var textBtn = new Button
        {
            HorizontalAlignment = HorizontalAlignment.Stretch,
            HorizontalContentAlignment = HorizontalAlignment.Left,
            Background = TodoViewTheme.TransparentBrush,
            BorderThickness = new Thickness(0),
            Padding = new Thickness(2, 0, 2, 0),
            Content = textStack,
        };
        textBtn.Click += (_, _) => onSelect();

        var starBtn = new Button
        {
            Style = Application.Current.Resources["TaskStarIconButtonStyle"] as Style,
            Tag = rowVm.TaskId,
            VerticalAlignment = VerticalAlignment.Top,
            Margin = new Thickness(0, -2, 0, 0),
            Content = new FontIcon { Glyph = rowVm.StarGlyph, Foreground = rowVm.StarForeground, FontSize = 15 },
        };
        ToolTipService.SetToolTip(starBtn, "切换重要标记");
        starBtn.Click += OnTaskRowToggleImportantClick;

        Grid.SetColumn(checkBtn, 0);
        Grid.SetColumn(textBtn, 1);
        Grid.SetColumn(starBtn, 2);
        cardGrid.Children.Add(checkBtn);
        cardGrid.Children.Add(textBtn);
        cardGrid.Children.Add(starBtn);

        var cardBorder = new Border
        {
            CornerRadius = new CornerRadius(8),
            Padding = new Thickness(10, 8, 10, 8),
            Background = Application.Current.Resources["CardBackgroundFillColorDefaultBrush"] as Brush,
            BorderBrush = rowVm.CardBorderBrush,
            BorderThickness = new Thickness(1),
            DataContext = rowVm,
            Child = cardGrid,
        };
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

        var listId = _activeSharedSnapshot.List.Id;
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
            try
            {
                var updated = await _app.SharedApiClient.UpdateSharedListGroupTagsAsync(listId, normalized, subject);
                currentTags = updated.GroupTags.ToList();
                if (_activeSharedSnapshot is not null && string.Equals(_activeSharedSnapshot.List.Id, listId, StringComparison.Ordinal))
                {
                    _activeSharedSnapshot = _activeSharedSnapshot with
                    {
                        List = _activeSharedSnapshot.List with
                        {
                            GroupTags = updated.GroupTags,
                            ListRevision = updated.ListRevision,
                            UpdatedAt = updated.UpdatedAt,
                        },
                    };
                    var store = _app.GetActiveSharedListsStore();
                    if (store is not null)
                        await store.SaveSnapshotAsync(listId, _activeSharedSnapshot, _activeSharedEtag);
                    PopulateSharedTasks();
                }
                await RefreshSharedListsAsync();
                statusText.Text = $"已更新 {currentTags.Count} 个分组标签";
                rebuild();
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
            try
            {
                var res = await _app.SharedApiClient.RenameSharedListTagAsync(listId, fromTag, toTag, subject);
                currentTags = res.List.GroupTags.ToList();
                await LoadSharedSnapshotAsync(listId, forceRefresh: true);
                await RefreshSharedListsAsync();
                statusText.Text = $"已将 #{res.FromTag} 重命名为 #{res.ToTag}（更新 {res.UpdatedTaskCount} 条待办）";
                renameFromBox.Text = res.ToTag;
                renameToBox.Text = "";
                RebuildDialogBody();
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
        await dialog.ShowAsync();
    }

    private sealed class PersistedViewModes
    {
        public Dictionary<string, string> Personal { get; set; } = new(StringComparer.Ordinal);
        public Dictionary<string, string> Shared { get; set; } = new(StringComparer.Ordinal);
    }
}
