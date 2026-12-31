using Microsoft.UI.Xaml;
using Microsoft.Windows.AppLifecycle;
using Windows.ApplicationModel.Activation;
using Yunle.Auth;
using Yunle.Auth.WinUI;
using YunTodo.App.Services;
using YunTodo.App.Widgets;
using YunTodo.Core.Auth;
using YunTodo.Core.Config;
using YunTodo.Core.Models;
using YunTodo.Core.Repository;
using YunTodo.Core.SharedLists;
using YunTodo.Core.Sync;
using YunTodo.Core.ViewModels;

namespace YunTodo.App;

public partial class App : Application
{
    private readonly DeploymentConfigStore _deploymentStore = new();
    private readonly DpapiAuthSessionStorage _authStorage = new();
    private readonly ResilientAuthSessionStorage _resilientAuthStorage;
    private readonly object _retiringLock = new();
    private readonly Dictionary<string, Task> _retiringCoordinatorsByDeployment = new(StringComparer.Ordinal);
    private bool _isShuttingDown;
    private sealed record BrowserAttempt(AuthRedirect Redirect, string State, string Issuer, WinUiProtocolAuthBroker Broker);
    private volatile BrowserAttempt? _browserAttempt;
    private readonly TodoRepository _repository = new();
    private readonly WindowsReminderScheduler _reminderScheduler = new();
    private readonly string _appCacheRoot = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
        "YunLeFun",
        "Todo");

    private TodoDeploymentConfig _deployment = TodoDeploymentConfig.Official;
    private TodoAuthCoordinator _coordinator;
    private TodoAuthCoordinator? _observedCoordinator;
    private HttpTodoApiClient _apiClient;
    private HttpSharedListApiClient _sharedApiClient;
    private HttpTodoAttachmentApiClient _attachmentClient;
    private TodoSyncEngine _syncEngine;
    private SharedListsStore? _sharedListsStore;
    private readonly TodoWorkspaceViewModel _viewModel;
    private readonly SemaphoreSlim _nativeHooksGate = new(1, 1);
    private readonly object _nativeHooksStateLock = new();
    private CancellationTokenSource? _nativeHooksDelayCts;
    private long _nativeHooksGeneration;
    private int _nativeHooksSuspendDepth;
    private string? _lastReminderSignature;
    private System.Threading.Timer? _reminderWindowTimer;
    private bool _workspaceInitialized;

    private AppActivationArguments? _initialActivation;
    private string? _pendingInviteToken;
    private (string Action, string TaskId, string? PartitionToken, string? ReminderId)? _pendingToastAction;
    private MainWindow? _window;

    public App()
    {
        InitializeComponent();
        _resilientAuthStorage = new ResilientAuthSessionStorage(_authStorage);
        _coordinator = new TodoAuthCoordinator(_deployment, _resilientAuthStorage, reauthReasonStorePath: ReauthReasonStorePath);
        AttachCoordinatorObserver(_coordinator);
        _apiClient = new HttpTodoApiClient(_deployment, _coordinator.AuthClient);
        _sharedApiClient = new HttpSharedListApiClient(_deployment, _coordinator.AuthClient);
        _attachmentClient = new HttpTodoAttachmentApiClient(_deployment, _coordinator.AuthClient);
        _syncEngine = new TodoSyncEngine(_apiClient);
        _viewModel = new TodoWorkspaceViewModel(_repository, () => _syncEngine, playCompletionSound: CompletionSound.Play);
        _viewModel.SnapshotReloaded += OnViewModelSnapshotReloaded;
    }

    public TodoDeploymentConfig Deployment => _deployment;
    public TodoAuthCoordinator Coordinator => _coordinator;
    public TodoWorkspaceViewModel ViewModel => _viewModel;
    public HttpTodoApiClient ApiClient => _apiClient;
    public HttpSharedListApiClient SharedApiClient => _sharedApiClient;
    public HttpTodoAttachmentApiClient AttachmentClient => _attachmentClient;
    public string AttachmentCacheRoot => Path.Combine(_appCacheRoot, "attachments");

    public async Task InitializeWorkspaceAsync()
    {
        var loadedDeployment = await _deploymentStore.LoadAsync();
        RebuildAuthAndSyncPipeline(loadedDeployment);

        var snapshot = await _coordinator.AuthClient.InitializeAsync();
        await SwitchSharedStoreForSessionAsync(_deployment, snapshot);
        await _viewModel.InitializeAsync(
            _deployment,
            snapshot,
            knownReauthReason: _coordinator.GetClassifiedReauthReason(snapshot.Subject));

        if (snapshot.Status == AuthSessionStatus.Authenticated)
            _ = _viewModel.SyncNowAsync();

        _workspaceInitialized = true;
        await FlushPendingActivationsAsync();
    }

    public async Task SwitchDeploymentAsync(TodoDeploymentConfig nextDeployment)
    {
        var transitioned = false;
        TodoAuthCoordinator? nextCoordinator = null;
        lock (_retiringLock)
        {
            if (_isShuttingDown)
                return;
        }
        await BeginNativeHooksTransitionAsync();
        try
        {
            Task? pendingRetirement;
            lock (_retiringLock)
            {
                if (_isShuttingDown)
                    return;
                _retiringCoordinatorsByDeployment.TryGetValue(nextDeployment.DeploymentKey, out pendingRetirement);
            }
            if (pendingRetirement is not null)
            {
                await pendingRetirement;
                lock (_retiringLock)
                {
                    if (_retiringCoordinatorsByDeployment.TryGetValue(nextDeployment.DeploymentKey, out var current)
                        && ReferenceEquals(current, pendingRetirement))
                    {
                        _retiringCoordinatorsByDeployment.Remove(nextDeployment.DeploymentKey);
                    }
                }
            }

            lock (_retiringLock)
            {
                if (_isShuttingDown)
                    return;
            }
            nextCoordinator = new TodoAuthCoordinator(nextDeployment, _resilientAuthStorage, reauthReasonStorePath: ReauthReasonStorePath);
            var snapshot = await nextCoordinator.AuthClient.InitializeAsync();
            lock (_retiringLock)
            {
                if (_isShuttingDown)
                    return;
            }
            await _deploymentStore.SaveAsync(nextDeployment);

            if (nextDeployment != _deployment)
            {
                lock (_retiringLock)
                {
                    if (_isShuttingDown)
                        return;
                }
                var previousDeploymentKey = _deployment.DeploymentKey;
                var previousCoordinator = _coordinator;
                DetachCoordinatorObserver();
                _deployment = nextDeployment;
                _coordinator = nextCoordinator;
                nextCoordinator = null;
                AttachCoordinatorObserver(_coordinator);
                _apiClient = new HttpTodoApiClient(_deployment, _coordinator.AuthClient);
                _sharedApiClient = new HttpSharedListApiClient(_deployment, _coordinator.AuthClient);
                _attachmentClient = new HttpTodoAttachmentApiClient(_deployment, _coordinator.AuthClient);
                _syncEngine = new TodoSyncEngine(_apiClient);

                // Retire old coordinator asynchronously without disposing its locks while a refresh is active.
                var retirement = previousCoordinator.RetireAndDisposeAsync();
                lock (_retiringLock)
                {
                    _retiringCoordinatorsByDeployment[previousDeploymentKey] = retirement;
                }
                _ = retirement.ContinueWith(
                    _ =>
                    {
                        lock (_retiringLock)
                        {
                            if (_retiringCoordinatorsByDeployment.TryGetValue(previousDeploymentKey, out var current)
                                && ReferenceEquals(current, retirement))
                            {
                                _retiringCoordinatorsByDeployment.Remove(previousDeploymentKey);
                            }
                        }
                    },
                    CancellationToken.None,
                    TaskContinuationOptions.ExecuteSynchronously,
                    TaskScheduler.Default);
            }
            else
            {
                await nextCoordinator.RetireAndDisposeAsync();
                nextCoordinator = null;
            }

            await SwitchSharedStoreForSessionAsync(_deployment, snapshot);
            await _viewModel.ApplyAuthChangeAsync(
                _deployment,
                snapshot,
                triggerSync: true,
                knownReauthReason: _coordinator.GetClassifiedReauthReason(snapshot.Subject));
            transitioned = true;
        }
        finally
        {
            if (nextCoordinator is not null)
                await nextCoordinator.RetireAndDisposeAsync();
            EndNativeHooksTransition(refreshIfResumed: transitioned);
        }
    }

    public async Task HandleAuthStateTransitionAsync(AuthSnapshot snapshot, bool triggerSync)
    {
        var transitioned = false;
        await BeginNativeHooksTransitionAsync();
        try
        {
            await SwitchSharedStoreForSessionAsync(_deployment, snapshot);
            await _viewModel.ApplyAuthChangeAsync(
                _deployment,
                snapshot,
                triggerSync,
                knownReauthReason: _coordinator.GetClassifiedReauthReason(snapshot.Subject));
            transitioned = true;
        }
        finally
        {
            EndNativeHooksTransition(refreshIfResumed: transitioned);
        }
    }

    public async Task DrainAllCoordinatorsForShutdownAsync(TimeSpan timeout)
    {
        var deadline = DateTimeOffset.UtcNow + (timeout < TimeSpan.Zero ? TimeSpan.Zero : timeout);
        TodoAuthCoordinator currentCoordinator;
        Task[] retiring;
        lock (_retiringLock)
        {
            _isShuttingDown = true;
            currentCoordinator = _coordinator;
            retiring = _retiringCoordinatorsByDeployment.Values.ToArray();
        }

        var remaining = deadline - DateTimeOffset.UtcNow;
        if (remaining < TimeSpan.Zero)
            remaining = TimeSpan.Zero;
        await currentCoordinator.DrainShutdownAsync(remaining).ConfigureAwait(false);

        if (retiring.Length > 0)
        {
            remaining = deadline - DateTimeOffset.UtcNow;
            if (remaining > TimeSpan.Zero)
            {
                await Task.WhenAny(Task.WhenAll(retiring), Task.Delay(remaining)).ConfigureAwait(false);
            }
        }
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

    public SharedListsStore? GetActiveSharedListsStoreForPartition(string deploymentKey, string subject)
    {
        var store = _sharedListsStore;
        return store is not null && store.MatchesPartition(deploymentKey, subject) ? store : null;
    }

    public SharedListsStore CreateSharedListsStoreForPartition(string deploymentKey, string subject) =>
        new(deploymentKey, subject, Path.Combine(_appCacheRoot, "shared-cache"));

    internal void SetInitialActivation(AppActivationArguments activation)
    {
        _initialActivation = activation;
    }

    internal async Task<Uri> AuthenticateAsync(
        Uri authorizationUri, AuthRedirect redirect, string state, CancellationToken token = default)
    {
#if YUNTODO_UNPACKAGED
        // ZIP distributions have no manifest to register the browser callback.
        var executable = Environment.ProcessPath ?? throw new InvalidOperationException("无法获取应用路径");
        Microsoft.Windows.AppLifecycle.ActivationRegistrationManager.RegisterForProtocolActivation(
            TodoDeploymentConfig.WindowsRedirectScheme, executable + ",0", "云待办", executable);
#endif
        var attempt = new BrowserAttempt(redirect, state, _deployment.AuthIssuerUrl, new WinUiProtocolAuthBroker());
        _browserAttempt?.Broker.CancelPending();
        _browserAttempt = attempt;
        try
        {
            return await attempt.Broker.AuthenticateAsync(authorizationUri, cancellationToken: token);
        }
        finally
        {
            if (ReferenceEquals(_browserAttempt, attempt))
                _browserAttempt = null;
        }
    }

    internal void HandleActivation(AppActivationArguments activation)
    {
        if (activation.Kind == ExtendedActivationKind.Protocol
            && activation.Data is IProtocolActivatedEventArgs protocolArgs)
        {
            var uri = protocolArgs.Uri;
            if (string.Equals(uri.Scheme, TodoDeploymentConfig.WindowsRedirectScheme, StringComparison.OrdinalIgnoreCase))
            {
                if (_browserAttempt is { } attempt
                    && TodoAuthCoordinator.MatchesBrowserAttempt(attempt.Redirect, attempt.State, uri, attempt.Issuer)
                    && attempt.Broker.TryDeliverActivationUri(uri))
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
            var parsed = WindowsReminderScheduler.ParseActivationArgumentsWithReminder(toastArgs.Argument);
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

        DetachCoordinatorObserver();
        _coordinator.Dispose();
        _deployment = nextDeployment;
        _coordinator = new TodoAuthCoordinator(_deployment, _resilientAuthStorage, reauthReasonStorePath: ReauthReasonStorePath);
        AttachCoordinatorObserver(_coordinator);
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

    private async Task BeginNativeHooksTransitionAsync()
    {
        CancellationTokenSource? previousDelayCts;
        System.Threading.Timer? timerToDispose;
        lock (_nativeHooksStateLock)
        {
            _nativeHooksSuspendDepth++;
            _nativeHooksGeneration++;
            previousDelayCts = _nativeHooksDelayCts;
            _nativeHooksDelayCts = null;
            _lastReminderSignature = null;
            timerToDispose = _reminderWindowTimer;
            _reminderWindowTimer = null;
        }

        timerToDispose?.Dispose();

        try
        {
            previousDelayCts?.Cancel();
        }
        catch (ObjectDisposedException)
        {
            // Previous delay source already completed and disposed.
        }

        await Task.Run(async () =>
        {
            await _nativeHooksGate.WaitAsync().ConfigureAwait(false);
            try
            {
                _reminderScheduler.ClearAll();
                lock (_nativeHooksStateLock)
                {
                    _lastReminderSignature = null;
                }
            }
            finally
            {
                _nativeHooksGate.Release();
            }
        }).ConfigureAwait(false);
    }

    private void EndNativeHooksTransition(bool refreshIfResumed)
    {
        bool resumed;
        lock (_nativeHooksStateLock)
        {
            if (_nativeHooksSuspendDepth > 0)
                _nativeHooksSuspendDepth--;
            resumed = _nativeHooksSuspendDepth == 0;
        }

        if (resumed && refreshIfResumed)
            ScheduleNativeHooksRefresh(_viewModel.GetActiveReminderTasks(), _viewModel.ActivePartition.PartitionToken);
    }

    private void OnViewModelSnapshotReloaded(object? sender, EventArgs e)
    {
        ScheduleNativeHooksRefresh(_viewModel.GetActiveReminderTasks(), _viewModel.ActivePartition.PartitionToken);
    }

    private void ScheduleNativeHooksRefresh(IReadOnlyList<TodoTaskItem> reminderTasks, string partitionToken)
    {
        CancellationTokenSource? previousDelayCts;
        var nextDelayCts = new CancellationTokenSource();
        long generation;
        lock (_nativeHooksStateLock)
        {
            if (_nativeHooksSuspendDepth > 0)
                return;

            generation = _nativeHooksGeneration;
            previousDelayCts = _nativeHooksDelayCts;
            _nativeHooksDelayCts = nextDelayCts;
        }

        try
        {
            previousDelayCts?.Cancel();
        }
        catch (ObjectDisposedException)
        {
            // Previous source already completed and disposed.
        }

        _ = RunNativeHooksBackgroundAsync(reminderTasks, partitionToken, generation, nextDelayCts);
    }

    private async Task RunNativeHooksBackgroundAsync(
        IReadOnlyList<TodoTaskItem> reminderTasks,
        string partitionToken,
        long generation,
        CancellationTokenSource delayCts)
    {
        var ct = delayCts.Token;
        try
        {
            await Task.Delay(150, ct).ConfigureAwait(false);
            await Task.Run(async () =>
            {
                await _nativeHooksGate.WaitAsync(ct).ConfigureAwait(false);
                try
                {
                    if (ct.IsCancellationRequested || !IsCurrentNativeHooksGeneration(generation))
                        return;

                    var plan = TodoReminderSelection.BuildSchedulePlan(reminderTasks, DateTimeOffset.UtcNow);
                    var signature = $"{partitionToken}\n{TodoReminderSelection.BuildSignature(plan.Entries)}";

                    bool shouldReschedule;
                    lock (_nativeHooksStateLock)
                    {
                        if (!IsCurrentNativeHooksGeneration(generation))
                            return;

                        shouldReschedule = !string.Equals(_lastReminderSignature, signature, StringComparison.Ordinal);
                        if (shouldReschedule)
                            _lastReminderSignature = null;
                    }

                    var scheduleOk = !shouldReschedule;
                    if (shouldReschedule)
                    {
                        scheduleOk = _reminderScheduler.RescheduleUpcoming(
                            plan.Entries,
                            partitionToken,
                            plan.ActiveReminderFireTimesUtc,
                            () => ct.IsCancellationRequested || !IsCurrentNativeHooksGeneration(generation));

                        lock (_nativeHooksStateLock)
                        {
                            if (scheduleOk && !ct.IsCancellationRequested && IsCurrentNativeHooksGeneration(generation))
                                _lastReminderSignature = signature;
                        }
                    }

                    if (!ct.IsCancellationRequested && scheduleOk)
                        UpdateReminderWindowWakeup(generation, plan.NextOverflowRefillUtc);

                    if (ct.IsCancellationRequested || !IsCurrentNativeHooksGeneration(generation))
                        return;

                    TodoWidgetProvider.TryPushRefreshAllWidgets();
                }
                finally
                {
                    _nativeHooksGate.Release();
                }
            }, CancellationToken.None).ConfigureAwait(false);
        }
        catch (OperationCanceledException)
        {
            // Coalesced by a newer snapshot reload or transition.
        }
        finally
        {
            CleanupDelayCts(delayCts);
        }
    }

    private void UpdateReminderWindowWakeup(long generation, DateTimeOffset? earliestFireAtUtc)
    {
        System.Threading.Timer? timerToDispose = null;
        lock (_nativeHooksStateLock)
        {
            if (_nativeHooksGeneration != generation || _nativeHooksSuspendDepth > 0 || !earliestFireAtUtc.HasValue)
            {
                timerToDispose = _reminderWindowTimer;
                _reminderWindowTimer = null;
            }
            else
            {
                var delay = earliestFireAtUtc.Value - DateTimeOffset.UtcNow + TimeSpan.FromSeconds(3);
                var dueMs = (long)Math.Clamp(delay.TotalMilliseconds, 2_000, 86_400_000);
                if (_reminderWindowTimer is null)
                {
                    _reminderWindowTimer = new System.Threading.Timer(
                        static state => ((App)state!).OnReminderWindowTimerElapsed(),
                        this,
                        dueMs,
                        Timeout.Infinite);
                }
                else
                {
                    _reminderWindowTimer.Change(dueMs, Timeout.Infinite);
                }
            }
        }

        timerToDispose?.Dispose();
    }

    private void OnReminderWindowTimerElapsed()
    {
        var dq = _window?.DispatcherQueue;
        if (dq is not null)
        {
            dq.TryEnqueue(() => ScheduleNativeHooksRefresh(_viewModel.GetActiveReminderTasks(), _viewModel.ActivePartition.PartitionToken));
            return;
        }

        ScheduleNativeHooksRefresh(_viewModel.GetActiveReminderTasks(), _viewModel.ActivePartition.PartitionToken);
    }

    private bool IsCurrentNativeHooksGeneration(long generation)
    {
        lock (_nativeHooksStateLock)
            return _nativeHooksGeneration == generation;
    }

    private void CleanupDelayCts(CancellationTokenSource delayCts)
    {
        lock (_nativeHooksStateLock)
        {
            if (ReferenceEquals(_nativeHooksDelayCts, delayCts))
                _nativeHooksDelayCts = null;
        }
        try
        {
            delayCts.Dispose();
        }
        catch (ObjectDisposedException)
        {
            // Already disposed.
        }
    }

    private string ReauthReasonStorePath => Path.Combine(_appCacheRoot, "auth-reauth-reason.json");

    private void AttachCoordinatorObserver(TodoAuthCoordinator coordinator)
    {
        DetachCoordinatorObserver();
        _observedCoordinator = coordinator;
        coordinator.AccountSessionChanged += OnActiveCoordinatorSessionChanged;
        coordinator.ReauthReasonClassified += OnActiveCoordinatorReauthReasonClassified;
    }

    private void DetachCoordinatorObserver()
    {
        if (_observedCoordinator is not null)
        {
            _observedCoordinator.AccountSessionChanged -= OnActiveCoordinatorSessionChanged;
            _observedCoordinator.ReauthReasonClassified -= OnActiveCoordinatorReauthReasonClassified;
            _observedCoordinator = null;
        }
    }

    private void OnActiveCoordinatorReauthReasonClassified(object? sender, (string Subject, AuthReauthReason Reason) args)
    {
        if (!_workspaceInitialized || !ReferenceEquals(sender, _coordinator))
            return;

        void ApplyClassified()
        {
            if (!ReferenceEquals(sender, _coordinator))
                return;
            var latest = _coordinator.AuthClient.CurrentSnapshot;
            if (latest.Status != AuthSessionStatus.ReauthRequired)
                return;
            if (!string.Equals(latest.Subject, args.Subject, StringComparison.Ordinal))
                return;
            var samePartition = string.Equals(_viewModel.ActivePartition.DeploymentKey, _deployment.DeploymentKey, StringComparison.Ordinal)
                && string.Equals(_viewModel.ActivePartition.Subject, args.Subject, StringComparison.Ordinal);
            if (samePartition)
                _viewModel.UpdateAuthStatusPreservingSelection(_deployment, latest, args.Reason);
        }

        var dq = _window?.DispatcherQueue;
        if (dq is not null)
        {
            dq.TryEnqueue(ApplyClassified);
            return;
        }

        ApplyClassified();
    }

    private void OnActiveCoordinatorSessionChanged(object? sender, AuthSnapshot snapshot)
    {
        if (!_workspaceInitialized || !ReferenceEquals(sender, _coordinator))
            return;
        if (snapshot.Status != AuthSessionStatus.ReauthRequired || _viewModel.AuthStatus == AuthSessionStatus.ReauthRequired)
            return;

        void ApplyReauthSnapshot(AuthSnapshot targetSnapshot)
        {
            if (!ReferenceEquals(sender, _coordinator))
                return;
            if (targetSnapshot.Status != AuthSessionStatus.ReauthRequired || _viewModel.AuthStatus == AuthSessionStatus.ReauthRequired)
                return;
            var knownReason = _coordinator.GetClassifiedReauthReason(targetSnapshot.Subject);
            var samePartition = !string.IsNullOrWhiteSpace(targetSnapshot.Subject)
                && string.Equals(_viewModel.ActivePartition.DeploymentKey, _deployment.DeploymentKey, StringComparison.Ordinal)
                && string.Equals(_viewModel.ActivePartition.Subject, targetSnapshot.Subject, StringComparison.Ordinal);
            if (samePartition)
            {
                // Preserve SelectedTask and unsaved inspector drafts when background refresh expires for the active account.
                _viewModel.UpdateAuthStatusPreservingSelection(_deployment, targetSnapshot, knownReason);
                return;
            }
            _ = HandleAuthStateTransitionAsync(targetSnapshot, triggerSync: false);
        }

        var dq = _window?.DispatcherQueue;
        if (dq is not null)
        {
            dq.TryEnqueue(() => ApplyReauthSnapshot(_coordinator.AuthClient.CurrentSnapshot));
            return;
        }

        ApplyReauthSnapshot(snapshot);
    }

    private async Task FlushPendingActivationsAsync()
    {
        if (!_workspaceInitialized || _window is null)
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
            await _window.HandleToastActionAsync(toastAction.Action, toastAction.TaskId, toastAction.PartitionToken, toastAction.ReminderId);
        }
    }
}
