using Microsoft.UI.Xaml;
using Microsoft.Windows.AppLifecycle;
using Windows.ApplicationModel.Activation;
using Yunle.Auth.WinUI;
using YunleTodo.Core.Auth;
using YunleTodo.Core.Config;

namespace YunleTodo.App;

public partial class App : Application
{
    private readonly DpapiAuthSessionStorage _authStorage = new();
    private readonly WinUiProtocolAuthBroker _authBroker = new();
    private TodoAuthCoordinator _coordinator;
    private AppActivationArguments? _initialActivation;
    private MainWindow? _window;

    public App()
    {
        InitializeComponent();
        _coordinator = new TodoAuthCoordinator(TodoDeploymentConfig.Official, _authStorage);
    }

    public TodoAuthCoordinator Coordinator => _coordinator;
    public WinUiProtocolAuthBroker AuthBroker => _authBroker;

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

    public void SwitchDeployment(TodoDeploymentConfig deployment)
    {
        _coordinator.Dispose();
        _coordinator = new TodoAuthCoordinator(deployment, _authStorage);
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
}
