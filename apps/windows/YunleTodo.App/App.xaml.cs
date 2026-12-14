using Microsoft.UI.Xaml;
using Microsoft.Windows.AppLifecycle;
using Windows.ApplicationModel.Activation;
using Yunle.Auth;
using Yunle.Auth.WinUI;
using YunleTodo.App.Services;
using YunleTodo.App.Widgets;
using YunleTodo.Core.Auth;
using YunleTodo.Core.Config;
using YunleTodo.Core.Repository;
using YunleTodo.Core.SharedLists;
using YunleTodo.Core.Sync;
using YunleTodo.Core.ViewModels;

namespace YunleTodo.App;

public partial class App : Application
{
    private readonly DeploymentConfigStore _deploymentStore = new();
    private readonly DpapiAuthSessionStorage _authStorage = new();
    private readonly WinUiProtocolAuthBroker _authBroker = new();
    private readonly TodoRepository _repository = new();
    private readonly WindowsReminderScheduler _reminderScheduler = new();
    private readonly string _appCacheRoot = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
        "YunLeFun",
        "Todo");

    private TodoDeploymentConfig _deployment = TodoDeploymentConfig.Official;
    private TodoAuthCoordinator _coordinator;
    private HttpTodoApiClient _apiClient;
    private HttpSharedListApiClient _sharedApiClient;
    private HttpTodoAttachmentApiClient _attachmentClient;
    private TodoSyncEngine _syncEngine;
    private SharedListsStore? _sharedListsStore;
    private readonly TodoWorkspaceViewModel _viewModel;

    private AppActivationArguments? _initialActivation;
    private string? _pendingInviteToken;
    private (string Action, string TaskId)? _pendingToastAction;
    private MainWindow? _window;

    public App()
    {
        InitializeComponent();
        _coordinator = new TodoAuthCoordinator(_deployment, _authStorage);
        _apiClient = new HttpTodoApiClient(_deployment, _coordinator.AuthClient);
        _sharedApiClient = new HttpSharedListApiClient(_deployment, _coordinator.AuthClient);
        _attachmentClient = new HttpTodoAttachmentApiClient(_deployment, _coordinator.AuthClient);
        _syncEngine = new TodoSyncEngine(_apiClient);
        _viewModel = new TodoWorkspaceViewModel(_repository, () => _syncEngine);
        _viewModel.PropertyChanged += OnViewModelChangedForNativeHooks;
    }

    public TodoDeploymentConfig Deployment => _deployment;
    public TodoAuthCoordinator Coordinator => _coordinator;
    public WinUiProtocolAuthBroker AuthBroker => _authBroker;
    public TodoWorkspaceViewModel ViewModel => _viewModel;
    public HttpSharedListApiClient SharedApiClient => _sharedApiClient;
    public HttpTodoAttachmentApiClient AttachmentClient => _attachmentClient;
    public string AttachmentCacheRoot => Path.Combine(_appCacheRoot, "attachments");

    public async Task InitializeWorkspaceAsync()
    {
        var loadedDeployment = await _deploymentStore.LoadAsync();
        RebuildAuthAndSyncPipeline(loadedDeployment);

        var snapshot = await _coordinator.AuthClient.InitializeAsync();
        await SwitchSharedStoreForSessionAsync(_deployment, snapshot);
        await _viewModel.InitializeAsync(_deployment, snapshot);

        if (snapshot.Status == AuthSessionStatus.Authenticated)
            _ = _viewModel.SyncNowAsync();

        await FlushPendingActivationsAsync();
    }

    public async Task SwitchDeploymentAsync(TodoDeploymentConfig nextDeployment)
    {
        _reminderScheduler.ClearAll();
        await _deploymentStore.SaveAsync(nextDeployment);
        RebuildAuthAndSyncPipeline(nextDeployment);

        var snapshot = await _coordinator.AuthClient.InitializeAsync();
        await SwitchSharedStoreForSessionAsync(_deployment, snapshot);
        await _viewModel.ApplyAuthChangeAsync(_deployment, snapshot, triggerSync: true);
    }

    public async Task HandleAuthStateTransitionAsync(AuthSnapshot snapshot, bool triggerSync)
    {
        _reminderScheduler.ClearAll();
        await SwitchSharedStoreForSessionAsync(_deployment, snapshot);
        await _viewModel.ApplyAuthChangeAsync(_deployment, snapshot, triggerSync);
        TodoWidgetProvider.TryPushRefreshAllWidgets();
    }

    public async Task ClearCurrentSharedCacheAsync()
    {
        if (_sharedListsStore is not null)
        {
            await _sharedListsStore.ClearAllAsync();
            await _sharedListsStore.DisposeAsync();
            _sharedListsStore = null;
        }
    }

    public SharedListsStore? GetActiveSharedListsStore() => _sharedListsStore;

    internal void SetInitialActivation(AppActivationArguments activation)
    {
        _initialActivation = activation;
    }

    internal void HandleActivation(AppActivationArguments activation)
    {
        if (activation.Kind == ExtendedActivationKind.Protocol
            && activation.Data is IProtocolActivatedEventArgs protocolArgs)
        {
            var uri = protocolArgs.Uri;
            if (string.Equals(uri.Scheme, TodoDeploymentConfig.WindowsRedirectScheme, StringComparison.OrdinalIgnoreCase))
            {
                _authBroker.TryDeliverActivationUri(uri);
                _window?.RestoreAndActivate();
                return;
            }

            if (string.Equals(uri.Scheme, TodoDeploymentConfig.BusinessDeepLinkScheme, StringComparison.OrdinalIgnoreCase))
            {
                var inviteToken = SharedInviteTokenParser.ExtractToken(uri);
                if (!string.IsNullOrEmpty(inviteToken))
                {
                    _pendingInviteToken = inviteToken;
                    _ = FlushPendingActivationsAsync();
                }
                else
                {
                    _window?.NotifyDeepLinkReceived(uri);
                }
                _window?.RestoreAndActivate();
            }
            return;
        }

        if (activation.Kind == ExtendedActivationKind.ToastNotification
            && activation.Data is IToastNotificationActivatedEventArgs toastArgs)
        {
            var parsed = WindowsReminderScheduler.ParseActivationArguments(toastArgs.Argument);
            if (parsed.HasValue)
            {
                _pendingToastAction = parsed.Value;
                _ = FlushPendingActivationsAsync();
            }
            return;
        }

        // Restore main window when re-launched from Start Menu / Taskbar while running or hidden to tray.
        _window?.RestoreAndActivate();
    }

    protected override void OnLaunched(Microsoft.UI.Xaml.LaunchActivatedEventArgs args)
    {
        _window = new MainWindow(this);
        _window.Activate();

        if (_initialActivation is not null)
        {
            HandleActivation(_initialActivation);
            _initialActivation = null;
        }
    }

    private void RebuildAuthAndSyncPipeline(TodoDeploymentConfig nextDeployment)
    {
        if (nextDeployment == _deployment)
            return;

        _coordinator.Dispose();
        _deployment = nextDeployment;
        _coordinator = new TodoAuthCoordinator(_deployment, _authStorage);
        _apiClient = new HttpTodoApiClient(_deployment, _coordinator.AuthClient);
        _sharedApiClient = new HttpSharedListApiClient(_deployment, _coordinator.AuthClient);
        _attachmentClient = new HttpTodoAttachmentApiClient(_deployment, _coordinator.AuthClient);
        _syncEngine = new TodoSyncEngine(_apiClient);
    }

    private async Task SwitchSharedStoreForSessionAsync(TodoDeploymentConfig deployment, AuthSnapshot snapshot)
    {
        if (_sharedListsStore is not null)
        {
            await _sharedListsStore.DisposeAsync();
            _sharedListsStore = null;
        }

        if (snapshot.Status != AuthSessionStatus.Guest && !string.IsNullOrWhiteSpace(snapshot.Subject))
        {
            var root = Path.Combine(_appCacheRoot, "shared-cache");
            _sharedListsStore = new SharedListsStore(deployment.DeploymentKey, snapshot.Subject, root);
        }
    }

    private void OnViewModelChangedForNativeHooks(object? sender, System.ComponentModel.PropertyChangedEventArgs e)
    {
        if (e.PropertyName is nameof(TodoWorkspaceViewModel.AllActiveCount)
            or nameof(TodoWorkspaceViewModel.LastSyncedText)
            or nameof(TodoWorkspaceViewModel.CurrentViewTitle))
        {
            _reminderScheduler.Reschedule(_viewModel.GetActiveReminderTasks());
            TodoWidgetProvider.TryPushRefreshAllWidgets();
        }
    }

    private async Task FlushPendingActivationsAsync()
    {
        if (_window is null)
            return;

        if (!string.IsNullOrEmpty(_pendingInviteToken))
        {
            var token = _pendingInviteToken;
            _pendingInviteToken = null;
            await _window.HandlePendingInviteTokenAsync(token);
        }

        if (_pendingToastAction is { } toastAction)
        {
            _pendingToastAction = null;
            await _window.HandleToastActionAsync(toastAction.Action, toastAction.TaskId);
        }
    }
}
