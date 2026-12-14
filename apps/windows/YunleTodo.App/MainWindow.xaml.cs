using System.ComponentModel;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Windows.System;
using Yunle.Auth;
using YunleTodo.Core.Config;
using YunleTodo.Core.Models;
using YunleTodo.Core.Repository;
using YunleTodo.Core.ViewModels;

namespace YunleTodo.App;

public sealed partial class MainWindow : Window
{
    private readonly App _app;
    private bool _suppressInspectorEvents;

    public TodoWorkspaceViewModel ViewModel => _app.ViewModel;

    public MainWindow(App app)
    {
        _app = app;
        InitializeComponent();

        CustomListsView.ItemsSource = ViewModel.CustomLists;
        ActiveTasksView.ItemsSource = ViewModel.ActiveTasks;
        CompletedTasksView.ItemsSource = ViewModel.CompletedTasks;
        ChecklistView.ItemsSource = ViewModel.SelectedChecklistItems;
        NoticesListView.ItemsSource = ViewModel.Notices;

        ViewModel.PropertyChanged += OnViewModelPropertyChanged;
        _ = InitializeOnLoadAsync();
    }

    public void NotifyDeepLinkReceived(Uri uri)
    {
        DispatcherQueue.TryEnqueue(() =>
        {
            ViewModel.StatusBannerMessage = $"收到外部深链：{uri.Scheme}://{uri.Host}{uri.AbsolutePath}";
        });
    }

    private async Task InitializeOnLoadAsync()
    {
        try
        {
            await _app.InitializeWorkspaceAsync();
            SyncAllUiFromViewModel();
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

        MyDayCountText.Text = ViewModel.MyDayCount.ToString();
        ImportantCountText.Text = ViewModel.ImportantCount.ToString();
        PlannedCountText.Text = ViewModel.PlannedCount.ToString();
        AllCountText.Text = ViewModel.AllActiveCount.ToString();
        InboxCountText.Text = ViewModel.InboxCount.ToString();

        CurrentViewTitleText.Text = ViewModel.CurrentViewTitle;
        PendingOutboxText.Text = ViewModel.PendingOutboxCount > 0 ? $"待同步变更: {ViewModel.PendingOutboxCount}" : "";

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

        CompletedExpander.Header = $"已完成 ({ViewModel.CompletedTasks.Count})";

        SyncInspectorFromViewModel();
    }

    private void SyncInspectorFromViewModel()
    {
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
            InspectorDuePicker.Date = ViewModel.DraftDueDate;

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
            await ViewModel.ApplyAuthChangeAsync(_app.Deployment, snapshot, triggerSync: true);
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
        await _app.Coordinator.AuthClient.SignOutAsync();
        await ViewModel.ApplyAuthChangeAsync(_app.Deployment, _app.Coordinator.AuthClient.CurrentSnapshot, triggerSync: false);
    }

    private async void OnSyncClick(object sender, RoutedEventArgs e) =>
        await ViewModel.SyncNowAsync();

    private async void OnDeploymentSettingsClick(object sender, RoutedEventArgs e)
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
        var panel = new StackPanel { Spacing = 10 };
        panel.Children.Add(apiBox);
        panel.Children.Add(issuerBox);

        var dialog = new ContentDialog
        {
            Title = "部署设置",
            Content = panel,
            PrimaryButtonText = "应用",
            CloseButtonText = "取消",
            DefaultButton = ContentDialogButton.Primary,
            XamlRoot = RootGrid.XamlRoot,
        };

        var result = await dialog.ShowAsync();
        if (result != ContentDialogResult.Primary)
            return;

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

            await _app.SwitchDeploymentAsync(next);
        }
        catch (Exception ex)
        {
            ViewModel.StatusBannerMessage = $"部署配置无效：{ex.Message}";
        }
    }

    private void OnSmartNavClick(object sender, RoutedEventArgs e)
    {
        if (sender is FrameworkElement { Tag: string tag } && Enum.TryParse<TodoSmartFilter>(tag, out var filter))
        {
            CustomListsView.SelectedItem = null;
            ViewModel.SelectSmartFilter(filter);
            SyncAllUiFromViewModel();
        }
    }

    private void OnCustomListSelectionChanged(object sender, SelectionChangedEventArgs e)
    {
        if (CustomListsView.SelectedItem is TodoListItem list)
        {
            ViewModel.SelectCustomList(list.Id);
            SyncAllUiFromViewModel();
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

    private async void OnSaveInspectorClick(object sender, RoutedEventArgs e) =>
        await SaveInspectorDraftFieldsAsync();

    private async Task SaveInspectorDraftFieldsAsync()
    {
        ViewModel.DraftTitle = InspectorTitleBox.Text;
        ViewModel.DraftNote = InspectorNoteBox.Text;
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
    }
}
