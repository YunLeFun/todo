using Microsoft.UI.Xaml;
using Microsoft.Windows.AppLifecycle;
using Windows.ApplicationModel.Activation;
using Yunle.Auth.WinUI;
using YunleTodo.Core.Auth;
using YunleTodo.Core.Config;
using YunleTodo.Core.Repository;
using YunleTodo.Core.Sync;
using YunleTodo.Core.ViewModels;

namespace YunleTodo.App;

public partial class App : Application
{
    private readonly DeploymentConfigStore _deploymentStore = new();
    private readonly DpapiAuthSessionStorage _authStorage = new();
    private readonly WinUiProtocolAuthBroker _authBroker = new();
    private readonly TodoRepository _repository = new();

    private TodoDeploymentConfig _deployment = TodoDeploymentConfig.Official;
    private TodoAuthCoordinator _coordinator;
    private HttpTodoApiClient _apiClient;
    private TodoSyncEngine _syncEngine;
    private readonly TodoWorkspaceViewModel _viewModel;

    private AppActivationArguments? _initialActivation;
    private MainWindow? _window;

    public App()
    {
        InitializeComponent();
        _coordinator = new TodoAuthCoordinator(_deployment, _authStorage);
        _apiClient = new HttpTodoApiClient(_deployment, _coordinator.AuthClient);
        _syncEngine = new TodoSyncEngine(_apiClient);
        _viewModel = new TodoWorkspaceViewModel(_repository, () => _syncEngine);
    }

    public TodoDeploymentConfig Deployment => _deployment;
    public TodoAuthCoordinator Coordinator => _coordinator;
    public WinUiProtocolAuthBroker AuthBroker => _authBroker;
    public TodoWorkspaceViewModel ViewModel => _viewModel;

    public async Task InitializeWorkspaceAsync()
    {
        var loadedDeployment = await _deploymentStore.LoadAsync();
        RebuildAuthAndSyncPipeline(loadedDeployment);

        var snapshot = await _coordinator.AuthClient.InitializeAsync();
        await _viewModel.InitializeAsync(_deployment, snapshot);

        if (snapshot.Status == Yunle.Auth.AuthSessionStatus.Authenticated)
            _ = _viewModel.SyncNowAsync();
    }

    public async Task SwitchDeploymentAsync(TodoDeploymentConfig nextDeployment)
    {
        await _deploymentStore.SaveAsync(nextDeployment);
        RebuildAuthAndSyncPipeline(nextDeployment);

        var snapshot = await _coordinator.AuthClient.InitializeAsync();
        await _viewModel.ApplyAuthChangeAsync(_deployment, snapshot, triggerSync: true);
    }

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
                return;
            }

            if (string.Equals(uri.Scheme, TodoDeploymentConfig.BusinessDeepLinkScheme, StringComparison.OrdinalIgnoreCase))
            {
                _window?.NotifyDeepLinkReceived(uri);
            }
        }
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
        _syncEngine = new TodoSyncEngine(_apiClient);
    }
}
