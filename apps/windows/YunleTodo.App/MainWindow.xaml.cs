using System.Collections.ObjectModel;
using System.ComponentModel;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Windows.Storage.Pickers;
using Windows.System;
using WinRT.Interop;
using Yunle.Auth;
using YunleTodo.App.Services;
using YunleTodo.Core.Auth;
using YunleTodo.Core.Config;
using YunleTodo.Core.Models;
using YunleTodo.Core.Repository;
using YunleTodo.Core.SharedLists;
using YunleTodo.Core.ViewModels;

namespace YunleTodo.App;

public sealed partial class MainWindow : Window
{
    private readonly App _app;
    private readonly ObservableCollection<SharedListSummary> _sharedLists = [];
    private readonly ObservableCollection<SharedTaskRecord> _sharedActiveTasks = [];
    private readonly ObservableCollection<SharedTaskRecord> _sharedCompletedTasks = [];
    private readonly WindowsDesktopShellService? _desktopShell;

    private bool _suppressInspectorEvents;
    private bool _isSharedMode;
    private bool _allowExit;
    private SharedListSnapshot? _activeSharedSnapshot;
    private string? _activeSharedEtag;
    private SharedTaskRecord? _selectedSharedTask;

    public TodoWorkspaceViewModel ViewModel => _app.ViewModel;

    public MainWindow(App app)
    {
        _app = app;
        InitializeComponent();

        CustomListsView.ItemsSource = ViewModel.CustomLists;
        CategoriesListView.ItemsSource = ViewModel.Categories;
        SharedListsView.ItemsSource = _sharedLists;
        ActiveTasksView.ItemsSource = ViewModel.ActiveTasks;
        CompletedTasksView.ItemsSource = ViewModel.CompletedTasks;
        SharedActiveTasksView.ItemsSource = _sharedActiveTasks;
        SharedCompletedTasksView.ItemsSource = _sharedCompletedTasks;
        ChecklistView.ItemsSource = ViewModel.SelectedChecklistItems;
        AttachmentsListView.ItemsSource = ViewModel.SelectedAttachments;
        NoticesListView.ItemsSource = ViewModel.Notices;

        ViewModel.PropertyChanged += OnViewModelPropertyChanged;

        try
        {
            _desktopShell = new WindowsDesktopShellService(
                this,
                onQuickAddActivated: () => DispatcherQueue.TryEnqueue(() => QuickAddBox.Focus(FocusState.Programmatic)),
                onExitRequested: () => DispatcherQueue.TryEnqueue(ExitApplication));
        }
        catch
        {
            _desktopShell = null;
        }

        Closed += OnWindowClosed;
        _ = InitializeOnLoadAsync();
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
        DispatcherQueue.TryEnqueue(async () => await OpenJoinSharedInviteDialogAsync(token));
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
        Close();
    }

    private async Task InitializeOnLoadAsync()
    {
        try
        {
            await _app.InitializeWorkspaceAsync();
            SyncAllUiFromViewModel();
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

    private void OnViewModelPropertyChanged(object? sender, PropertyChangedEventArgs e)
    {
        DispatcherQueue.TryEnqueue(SyncAllUiFromViewModel);
    }

    private void SyncAllUiFromViewModel()
    {
        AccountStatusText.Text = $"{ViewModel.AccountDisplayName} · 分区: {ViewModel.PartitionLabel} · {ViewModel.DeploymentOriginDisplay}";
        LastSyncedTextBlock.Text = ViewModel.LastSyncedText;
        SyncProgressRing.IsActive = ViewModel.IsSyncing;
        SyncProgressRing.Visibility = ViewModel.IsSyncing ? Visibility.Visible : Visibility.Collapsed;
        SyncButton.IsEnabled = !ViewModel.IsSyncing && ViewModel.AuthStatus == AuthSessionStatus.Authenticated;

        var isGuest = ViewModel.AuthStatus == AuthSessionStatus.Guest;
        SignInButton.Visibility = isGuest ? Visibility.Visible : Visibility.Collapsed;
        SwitchAccountButton.Visibility = isGuest ? Visibility.Collapsed : Visibility.Visible;
        SignOutButton.Visibility = isGuest ? Visibility.Collapsed : Visibility.Visible;
        SharedListsHintText.Visibility = isGuest ? Visibility.Visible : Visibility.Collapsed;
        UploadAttachmentButton.IsEnabled = !isGuest;

        MyDayCountText.Text = ViewModel.MyDayCount.ToString();
        ImportantCountText.Text = ViewModel.ImportantCount.ToString();
        PlannedCountText.Text = ViewModel.PlannedCount.ToString();
        AllCountText.Text = ViewModel.AllActiveCount.ToString();
        InboxCountText.Text = ViewModel.InboxCount.ToString();

        CategoriesSection.Visibility = ViewModel.Categories.Count > 0 ? Visibility.Visible : Visibility.Collapsed;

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
            CurrentViewTitleText.Text = $"{_activeSharedSnapshot.List.Title} (共享)";
            PendingOutboxText.Text = $"成员 {_activeSharedSnapshot.Members.Count} 人";
            PersonalTasksScroll.Visibility = Visibility.Collapsed;
            SharedTasksScroll.Visibility = Visibility.Visible;
            MyDaySuggestionsButton.Visibility = Visibility.Collapsed;
            SharedManageButton.Visibility = Visibility.Visible;
            SharedRefreshButton.Visibility = Visibility.Visible;
            SyncSharedInspectorFromSelection();
        }
        else
        {
            CurrentViewTitleText.Text = ViewModel.CurrentViewTitle;
            PendingOutboxText.Text = ViewModel.PendingOutboxCount > 0 ? $"待同步变更: {ViewModel.PendingOutboxCount}" : "";
            PersonalTasksScroll.Visibility = Visibility.Visible;
            SharedTasksScroll.Visibility = Visibility.Collapsed;
            MyDaySuggestionsButton.Visibility = ViewModel.CurrentFilter == TodoSmartFilter.MyDay
                ? Visibility.Visible
                : Visibility.Collapsed;
            SharedManageButton.Visibility = Visibility.Collapsed;
            SharedRefreshButton.Visibility = Visibility.Collapsed;
            CompletedExpander.Header = $"已完成 ({ViewModel.CompletedTasks.Count})";
            SyncInspectorFromViewModel();
        }
    }

    private void ExitSharedMode()
    {
        _isSharedMode = false;
        _selectedSharedTask = null;
        SharedListsView.SelectedItem = null;
    }

    private void SyncInspectorFromViewModel()
    {
        SharedInspectorScroll.Visibility = Visibility.Collapsed;
        var task = ViewModel.SelectedTask;
        if (task is null)
        {
            InspectorEmptyPanel.Visibility = Visibility.Visible;
            InspectorContentScroll.Visibility = Visibility.Collapsed;
            return;
        }

        InspectorEmptyPanel.Visibility = Visibility.Collapsed;
        InspectorContentScroll.Visibility = Visibility.Visible;

        _suppressInspectorEvents = true;
        try
        {
            InspectorTitleBox.Text = ViewModel.DraftTitle;
            InspectorNoteBox.Text = ViewModel.DraftNote;
            InspectorCategoriesBox.Text = ViewModel.DraftCategoriesText;
            InspectorDuePicker.Date = ViewModel.DraftDueDate;

            InspectorReminderToggle.IsOn = ViewModel.DraftReminderEnabled;
            InspectorReminderPickers.Visibility = ViewModel.DraftReminderEnabled ? Visibility.Visible : Visibility.Collapsed;
            InspectorReminderDatePicker.Date = ViewModel.DraftReminderDate;
            InspectorReminderTimePicker.Time = ViewModel.DraftReminderTime;

            InspectorCompleteBtn.Content = ViewModel.IsSelectedTaskCompleted ? "取消完成" : "标记完成";
            InspectorMyDayBtn.Content = ViewModel.IsSelectedTaskInMyDay ? "移出我的一天" : "添加到我的一天";
            InspectorImportantBtn.Content = ViewModel.IsSelectedTaskImportant ? "取消重要" : "标为重要";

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
        var task = _selectedSharedTask;
        if (task is null || _activeSharedSnapshot is null)
        {
            InspectorEmptyPanel.Visibility = Visibility.Visible;
            SharedInspectorScroll.Visibility = Visibility.Collapsed;
            return;
        }

        InspectorEmptyPanel.Visibility = Visibility.Collapsed;
        SharedInspectorScroll.Visibility = Visibility.Visible;

        SharedInspectorTitleBox.Text = task.Value?.Title ?? "";
        SharedNoteBox.Text = task.Value?.Body?.Content ?? "";
        SharedCategoriesBox.Text = task.Value?.Categories is { Count: > 0 } c ? string.Join(", ", c) : "";
        SharedDuePicker.Date = task.Value?.DueDate is { } due
            ? new DateTimeOffset(due.ToDateTime(TimeOnly.MinValue))
            : null;
        SharedCompleteBtn.Content = task.IsCompleted ? "取消完成" : "标记完成";
        SharedImportantBtn.Content = task.IsImportant ? "取消重要" : "标为重要";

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
    }

    private async void OnSignInClick(object sender, RoutedEventArgs e) =>
        await RunSignInFlowAsync(AuthSignInMode.Standard);

    private async void OnSwitchAccountClick(object sender, RoutedEventArgs e) =>
        await RunSignInFlowAsync(AuthSignInMode.SwitchAccount);

    private async Task RunSignInFlowAsync(AuthSignInMode mode)
    {
        SignInButton.IsEnabled = false;
        SwitchAccountButton.IsEnabled = false;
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
            SwitchAccountButton.IsEnabled = true;
        }
    }

    private async void OnSignOutClick(object sender, RoutedEventArgs e)
    {
        ExitSharedMode();
        _sharedLists.Clear();
        _activeSharedSnapshot = null;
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

        var panel = new StackPanel { Spacing = 10 };
        panel.Children.Add(apiBox);
        panel.Children.Add(issuerBox);
        panel.Children.Add(startupToggle);
        panel.Children.Add(new TextBlock { Text = hotkeyText, TextWrapping = TextWrapping.Wrap });
        panel.Children.Add(backupRow);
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
            CustomListsView.SelectedItem = null;
            CategoriesListView.SelectedItem = null;
            ViewModel.SelectSmartFilter(filter);
            SyncAllUiFromViewModel();
        }
    }

    private void OnCustomListSelectionChanged(object sender, SelectionChangedEventArgs e)
    {
        if (CustomListsView.SelectedItem is TodoListItem list)
        {
            ExitSharedMode();
            CategoriesListView.SelectedItem = null;
            ViewModel.SelectCustomList(list.Id);
            SyncAllUiFromViewModel();
        }
    }

    private void OnCategorySelectionChanged(object sender, SelectionChangedEventArgs e)
    {
        if (CategoriesListView.SelectedItem is string category)
        {
            ExitSharedMode();
            CustomListsView.SelectedItem = null;
            ViewModel.SelectCategoryFilter(category);
            SyncAllUiFromViewModel();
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
                var row = new Grid { ColumnDefinitions = { new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) }, new ColumnDefinition { Width = GridLength.Auto } }, ColumnSpacing = 8 };
                row.Children.Add(new TextBlock { Text = $"{item.Title}{(string.IsNullOrEmpty(item.Subtitle) ? "" : $" · {item.Subtitle}")}", TextWrapping = TextWrapping.Wrap, VerticalAlignment = VerticalAlignment.Center });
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
            Text = existing?.Group?.Title ?? "",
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
                var matched = ViewModel.CustomLists.FirstOrDefault(l => string.Equals(l.Group?.Title, title, StringComparison.OrdinalIgnoreCase))?.Group;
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

    private async void OnMigrateGuestClick(object sender, RoutedEventArgs e) =>
        await ViewModel.MigrateGuestDataAsync();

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

    private async void OnToggleTaskCompletedClick(object sender, RoutedEventArgs e)
    {
        if (sender is FrameworkElement { Tag: string taskId })
            await ViewModel.ToggleTaskCompletedAsync(taskId);
    }

    private async void OnToggleTaskImportantClick(object sender, RoutedEventArgs e)
    {
        if (sender is FrameworkElement { Tag: string taskId })
            await ViewModel.ToggleTaskImportantAsync(taskId);
    }

    private void OnTaskSelectionChanged(object sender, SelectionChangedEventArgs e)
    {
        if (sender is ListView lv && lv.SelectedItem is TodoTaskItem selected)
        {
            if (ReferenceEquals(lv, ActiveTasksView))
                CompletedTasksView.SelectedItem = null;
            else
                ActiveTasksView.SelectedItem = null;

            ViewModel.SelectTask(selected);
            SyncInspectorFromViewModel();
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
            var ext = Path.GetExtension(result.Attachment.Name);
            await File.WriteAllBytesAsync(Path.Combine(_app.AttachmentCacheRoot, $"{result.Attachment.Id}{ext}"), bytes);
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
            var ext = Path.GetExtension(attachment?.Name ?? ".img");
            if (string.IsNullOrEmpty(ext))
                ext = $".{YunleTodo.Core.Sync.TodoAttachmentImageInspector.ExtensionForContentType(attachment?.ContentType ?? "image/png")}";
            var cachePath = Path.Combine(_app.AttachmentCacheRoot, $"{attachmentId}{ext}");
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
        ViewModel.DraftCategoriesText = InspectorCategoriesBox.Text;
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

    private async Task RefreshSharedListsAsync()
    {
        var subject = _app.Coordinator.AuthClient.CurrentSnapshot.Subject;
        if (ViewModel.AuthStatus != AuthSessionStatus.Authenticated || string.IsNullOrWhiteSpace(subject))
            return;

        var store = _app.GetActiveSharedListsStore();
        if (store is not null)
        {
            var cached = await store.GetCachedListsAsync();
            if (cached.Count > 0 && _sharedLists.Count == 0)
            {
                foreach (var item in cached)
                    _sharedLists.Add(item);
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
        }
        catch (Exception ex)
        {
            ViewModel.StatusBannerMessage = $"拉取共享清单失败：{ex.Message}";
        }
    }

    private async void OnSharedListSelectionChanged(object sender, SelectionChangedEventArgs e)
    {
        if (SharedListsView.SelectedItem is SharedListSummary selected)
        {
            CustomListsView.SelectedItem = null;
            CategoriesListView.SelectedItem = null;
            _isSharedMode = true;
            _selectedSharedTask = null;
            await LoadSharedSnapshotAsync(selected.Id, forceRefresh: false);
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
            foreach (var task in _activeSharedSnapshot.Tasks)
            {
                if (task.DeletedAt is not null || task.Value is null)
                    continue;
                if (task.IsCompleted)
                    _sharedCompletedTasks.Add(task);
                else
                    _sharedActiveTasks.Add(task);
            }
        }

        SharedCompletedExpander.Header = $"已完成 ({_sharedCompletedTasks.Count})";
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
                    expectedSubject: subject);
                await RefreshSharedListsAsync();
                _isSharedMode = true;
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
        var previewText = new TextBlock { TextWrapping = TextWrapping.Wrap, Text = "粘贴邀请链接后点击「预览/加入」" };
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
                var joined = await _app.SharedApiClient.JoinInviteAsync(token, ViewModel.AccountDisplayName, subject);
                await RefreshSharedListsAsync();
                _isSharedMode = true;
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
        }

        stack.Children.Add(new TextBlock { Text = $"成员列表（{_activeSharedSnapshot.Members.Count} 人）", Style = Application.Current.Resources["BodyStrongTextBlockStyle"] as Style });
        foreach (var member in _activeSharedSnapshot.Members)
        {
            var row = new Grid { ColumnDefinitions = { new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) }, new ColumnDefinition { Width = GridLength.Auto } }, ColumnSpacing = 8 };
            row.Children.Add(new TextBlock { Text = $"{(string.IsNullOrWhiteSpace(member.DisplayName) ? member.Uid : member.DisplayName)} · {member.RoleLabel}", VerticalAlignment = VerticalAlignment.Center });
            if (list.IsOwner && !member.IsOwner)
            {
                var removeBtn = new Button { Content = "移除" };
                Grid.SetColumn(removeBtn, 1);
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

    private async Task CreateSharedTaskAsync(string title)
    {
        var subject = _app.Coordinator.AuthClient.CurrentSnapshot.Subject;
        if (_activeSharedSnapshot is null || string.IsNullOrWhiteSpace(subject))
            return;

        await ExecuteSharedMutationAsync(
            taskId: Guid.NewGuid().ToString("D").ToLowerInvariant(),
            expectedVersion: 0,
            value: new SharedTaskValue { Title = title, Status = TodoStatus.NotStarted },
            subject);
    }

    private void OnSharedTaskSelectionChanged(object sender, SelectionChangedEventArgs e)
    {
        if (sender is ListView lv && lv.SelectedItem is SharedTaskRecord selected)
        {
            if (ReferenceEquals(lv, SharedActiveTasksView))
                SharedCompletedTasksView.SelectedItem = null;
            else
                SharedActiveTasksView.SelectedItem = null;

            _selectedSharedTask = selected;
            SyncSharedInspectorFromSelection();
        }
    }

    private async void OnToggleSharedTaskCompletedClick(object sender, RoutedEventArgs e)
    {
        var subject = _app.Coordinator.AuthClient.CurrentSnapshot.Subject;
        if (sender is FrameworkElement { Tag: string taskId }
            && _activeSharedSnapshot is not null
            && !string.IsNullOrWhiteSpace(subject))
        {
            var existing = _activeSharedSnapshot.Tasks.FirstOrDefault(t => string.Equals(t.Id, taskId, StringComparison.OrdinalIgnoreCase));
            if (existing?.Value is not { } val)
                return;

            var next = val with { Status = val.IsCompleted ? TodoStatus.NotStarted : TodoStatus.Completed };
            await ExecuteSharedMutationAsync(existing.Id, existing.Version, next, subject);
        }
    }

    private async void OnToggleSharedTaskImportantClick(object sender, RoutedEventArgs e)
    {
        var subject = _app.Coordinator.AuthClient.CurrentSnapshot.Subject;
        if (sender is FrameworkElement { Tag: string taskId }
            && _activeSharedSnapshot is not null
            && !string.IsNullOrWhiteSpace(subject))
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
        var nextCategories = TodoRepository.NormalizeCategories(
            SharedCategoriesBox.Text.Split([',', '，', ';', '；'], StringSplitOptions.RemoveEmptyEntries));

        var next = current with
        {
            Title = nextTitle,
            Body = nextNote,
            DueDateTime = nextDue,
            AssigneeUid = nextAssignee,
            Categories = nextCategories.Count > 0 ? nextCategories : null,
        };
        await ExecuteSharedMutationAsync(_selectedSharedTask.Id, _selectedSharedTask.Version, next, subject);
    }

    private async void OnDeleteSharedInspectorClick(object sender, RoutedEventArgs e)
    {
        if (_selectedSharedTask is { } task && _app.Coordinator.AuthClient.CurrentSnapshot.Subject is { } subject)
        {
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
}
