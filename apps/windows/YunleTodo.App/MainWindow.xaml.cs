using Microsoft.UI.Xaml;
using Yunle.Auth;
using YunleTodo.Core.Auth;
using YunleTodo.Core.Config;

namespace YunleTodo.App;

public sealed partial class MainWindow : Window
{
    private readonly App _app;
    private readonly SemaphoreSlim _deploymentSwitchLock = new(1, 1);
    private int _deploymentGeneration;
    private CancellationTokenSource? _pendingSignInCts;
    private Task? _activeSignInTask;

    public MainWindow(App app)
    {
        _app = app;
        InitializeComponent();
        Closed += (_, _) =>
        {
            _deploymentGeneration += 1;
            _pendingSignInCts?.Cancel();
            _app.AuthBroker.CancelPending();
        };
        _ = InitializeAuthAsync();
    }

    public void NotifyDeepLinkReceived(Uri uri)
    {
        DispatcherQueue.TryEnqueue(() =>
        {
            DeepLinkText.Text = $"收到深链：{uri.Scheme}://{uri.Host}{uri.AbsolutePath}";
        });
    }

    private async Task InitializeAuthAsync()
    {
        var generation = _deploymentGeneration;
        var coordinator = _app.Coordinator;
        var snapshot = await coordinator.AuthClient.InitializeAsync();
        if (generation != _deploymentGeneration || !ReferenceEquals(coordinator, _app.Coordinator))
        {
            return;
        }
        UpdateSnapshotUi(snapshot);
    }

    private async void OnSignInClick(object sender, RoutedEventArgs e)
    {
        _pendingSignInCts?.Cancel();
        _app.AuthBroker.CancelPending();
        if (_activeSignInTask is { } previousSignIn)
        {
            try
            {
                await previousSignIn;
            }
            catch
            {
                // Previous attempt cleanup errors are already handled inside RunSignInAsync.
            }
        }

        var signInCts = new CancellationTokenSource();
        _pendingSignInCts = signInCts;
        var generation = _deploymentGeneration;
        var coordinator = _app.Coordinator;
        var task = RunSignInAsync(signInCts, generation, coordinator);
        _activeSignInTask = task;
        await task;
    }

    private async Task RunSignInAsync(
        CancellationTokenSource signInCts,
        int generation,
        TodoAuthCoordinator coordinator)
    {
        Guid? attemptId = null;

        SignInButton.IsEnabled = false;
        try
        {
            var pending = await coordinator.AuthClient.BeginSignInAsync(
                cancellationToken: signInCts.Token);
            attemptId = pending.AttemptId;
            var callbackUri = await _app.AuthBroker.AuthenticateAsync(
                pending.AuthorizationUri,
                cancellationToken: signInCts.Token);
            if (signInCts.IsCancellationRequested || generation != _deploymentGeneration || !ReferenceEquals(coordinator, _app.Coordinator))
            {
                await CancelSupersededAttemptAsync(coordinator.AuthClient, attemptId);
                return;
            }
            var snapshot = await coordinator.AuthClient.CompleteCallbackAsync(
                callbackUri,
                pending.AttemptId,
                cancellationToken: signInCts.Token);
            if (signInCts.IsCancellationRequested || generation != _deploymentGeneration || !ReferenceEquals(coordinator, _app.Coordinator))
            {
                await CancelSupersededAttemptAsync(coordinator.AuthClient, attemptId);
                return;
            }
            attemptId = null;
            UpdateSnapshotUi(snapshot);
        }
        catch (OperationCanceledException) when (signInCts.IsCancellationRequested || generation != _deploymentGeneration)
        {
            await CancelSupersededAttemptAsync(coordinator.AuthClient, attemptId);
        }
        catch (YunleAuthException ex) when (ex.Code == YunleAuthErrorCode.Canceled && (signInCts.IsCancellationRequested || generation != _deploymentGeneration))
        {
            await CancelSupersededAttemptAsync(coordinator.AuthClient, attemptId);
        }
        catch (Exception ex)
        {
            await CancelSupersededAttemptAsync(coordinator.AuthClient, attemptId);
            if (generation == _deploymentGeneration)
            {
                StatusText.Text = $"登录失败：{ex.Message}";
            }
        }
        finally
        {
            if (ReferenceEquals(_pendingSignInCts, signInCts))
            {
                _pendingSignInCts = null;
                _activeSignInTask = null;
                SignInButton.IsEnabled = true;
            }
            signInCts.Dispose();
        }
    }

    private static async Task CancelSupersededAttemptAsync(YunleAuthClient authClient, Guid? attemptId)
    {
        if (!attemptId.HasValue)
        {
            return;
        }
        try
        {
            await authClient.CancelSignInAsync(attemptId);
        }
        catch
        {
            // Best-effort cleanup of superseded pending flow.
        }
    }

    private async void OnSignOutClick(object sender, RoutedEventArgs e)
    {
        var generation = _deploymentGeneration;
        var coordinator = _app.Coordinator;
        await coordinator.AuthClient.SignOutAsync();
        if (generation != _deploymentGeneration || !ReferenceEquals(coordinator, _app.Coordinator))
        {
            return;
        }
        UpdateSnapshotUi(coordinator.AuthClient.CurrentSnapshot);
    }

    private async void OnApplyDeploymentClick(object sender, RoutedEventArgs e)
    {
        TodoDeploymentConfig next;
        try
        {
            var raw = DeploymentOriginBox.Text.Trim();
            next = string.IsNullOrEmpty(raw)
                ? TodoDeploymentConfig.Official
                : TodoDeploymentConfig.CreateSelfHosted(raw, allowLocalhostHttp: raw.StartsWith("http://", StringComparison.OrdinalIgnoreCase));
        }
        catch (Exception ex)
        {
            StatusText.Text = $"部署配置无效：{ex.Message}";
            return;
        }

        await _deploymentSwitchLock.WaitAsync();
        try
        {
            _deploymentGeneration += 1;
            _pendingSignInCts?.Cancel();
            _app.AuthBroker.CancelPending();
            if (_activeSignInTask is { } activeSignIn)
            {
                try
                {
                    await activeSignIn;
                }
                catch
                {
                    // Cleanup errors are handled inside RunSignInAsync.
                }
            }
            _pendingSignInCts = null;
            _activeSignInTask = null;
            _app.SwitchDeployment(next);
            SignInButton.IsEnabled = true;
            await InitializeAuthAsync();
        }
        catch (Exception ex)
        {
            StatusText.Text = $"部署配置无效：{ex.Message}";
        }
        finally
        {
            _deploymentSwitchLock.Release();
        }
    }

    private void UpdateSnapshotUi(AuthSnapshot snapshot)
    {
        var partition = _app.Coordinator.GetActivePartition();
        StatusText.Text = snapshot.Status == AuthSessionStatus.Authenticated
            ? $"已登录 ({snapshot.Profile?.DisplayName ?? snapshot.Subject}) · 分区: {partition.DeploymentKey}/{partition.Subject}"
            : $"状态: {snapshot.Status} · 分区: {partition.DeploymentKey}/{partition.Subject}";
        SignOutButton.IsEnabled = snapshot.Status != AuthSessionStatus.Guest;
    }
}
