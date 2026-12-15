using Microsoft.UI.Dispatching;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using YunleTodo.Core.Updates;

namespace YunleTodo.App.Updates;

internal sealed class UpdateCoordinator
{
    private readonly MainWindow _owner;
    private readonly IUpdateProvider _provider;
    private readonly Version _installed;
    private readonly DispatcherQueueTimer _timer;
    private readonly UpdatePreferencesStore _store;
    private UpdatePreferences _preferences;
    private bool _busy;
    private bool _closed;
    private bool _settingsOpen;
    private CancellationTokenSource? _download;
    private DateTimeOffset _retryAfter;

    public UpdateCoordinator(MainWindow owner)
    {
        _owner = owner;
        (_installed, _provider) = UpdateProviders.Create(owner);
        _store = new(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "YunLeFun", "Todo", $"updates-{_provider.Channel}.json"));
        _preferences = _store.Load();
        _timer = owner.DispatcherQueue.CreateTimer();
        _timer.Interval = TimeSpan.FromSeconds(15);
        _timer.Tick += async (_, _) =>
        {
            _timer.Interval = TimeSpan.FromMinutes(15);
            await CheckAutomaticallyAsync();
        };
        _timer.Start();
        owner.VisibilityChanged += (_, e) =>
        {
            if (e.Visible && !_closed && _preferences.Due(DateTimeOffset.UtcNow))
                _timer.Interval = TimeSpan.FromSeconds(15);
        };
    }

    public void Stop()
    {
        _closed = true;
        _download?.Cancel();
        _timer.Stop();
    }

    private void Save(UpdatePreferences next)
    {
        _store.Save(next);
        _preferences = next;
    }

    public FrameworkElement Settings(ContentDialog dialog, Func<bool> deploymentEdited)
    {
        _settingsOpen = true;
        var check = new Button { Content = "检查更新" };
        var toggle = new ToggleSwitch { Header = "每天自动检查更新", IsOn = _preferences.Automatic };
        var info = new TextBlock { TextWrapping = TextWrapping.Wrap, FontSize = 12 };
        info.Text = $"当前版本 {_installed} · {_provider.Channel}" +
            (_preferences.Skipped is null ? "" : "\n已跳过一个版本，手动检查可重新查看。") +
            (_provider is StoreProvider ? "\n此设置仅控制应用内提醒，商店仍可自动更新。" : "");
        toggle.Toggled += (_, _) =>
        {
            if (toggle.IsOn == _preferences.Automatic)
                return;
            try { Save(_preferences with { Automatic = toggle.IsOn }); }
            catch
            {
                toggle.IsOn = _preferences.Automatic;
                info.Text = "无法保存设置，请检查本地目录权限。";
            }
        };
        UpdateOffer? selected = null;
        check.Click += async (_, _) =>
        {
            if (_busy)
            {
                info.Text = "正在检查更新，请稍候再试。";
                return;
            }
            _busy = true;
            check.IsEnabled = false;
            info.Text = "正在检查更新…";
            try
            {
                var offer = await _provider.CheckAsync();
                if (!_settingsOpen || _closed || !dialog.IsLoaded)
                    return;
                Save(_preferences.Checked(DateTimeOffset.UtcNow));
                if (offer is null)
                    info.Text = $"当前已是最新版本（{_installed}）。";
                else if (deploymentEdited())
                    info.Text = $"{offer.Title}。请先保存部署设置，再检查更新。";
                else
                {
                    selected = offer;
                    dialog.Hide();
                }
            }
            catch (Exception ex)
            {
                DelayRetry(ex);
                info.Text = $"检查更新失败：{ex.Message}";
            }
            finally
            {
                check.IsEnabled = true;
                _busy = false;
            }
        };
        dialog.Closed += async (_, _) =>
        {
            _settingsOpen = false;
            if (selected is not null && !_closed)
            {
                _busy = true;
                try { await ShowOfferAsync(selected); }
                catch (Exception ex) { _owner.ViewModel.StatusBannerMessage = $"无法完成更新操作：{ex.Message}"; }
                finally { _busy = false; }
            }
        };
        return new Expander
        {
            Header = "应用更新",
            HorizontalAlignment = HorizontalAlignment.Stretch,
            HorizontalContentAlignment = HorizontalAlignment.Stretch,
            Content = new StackPanel { Spacing = 8, Children = { info, toggle, check } }
        };
    }

    private async Task CheckAutomaticallyAsync()
    {
        var now = DateTimeOffset.UtcNow;
        if (_closed || _busy || _settingsOpen || !_owner.Visible || now < _retryAfter || !_preferences.Due(now))
            return;
        _busy = true;
        try
        {
            var offer = await _provider.CheckAsync();
            if (_closed || _settingsOpen || !_preferences.Automatic || !_owner.Visible)
                return;
            if (offer is null || !_preferences.ShouldOffer(offer.Id, false))
                Save(_preferences.Checked(DateTimeOffset.UtcNow));
            else
                await ShowOfferAsync(offer);
        }
        catch (Exception ex)
        {
            DelayRetry(ex);
            System.Diagnostics.Debug.WriteLine(ex);
        }
        finally { _busy = false; }
    }

    private void DelayRetry(Exception error)
    {
        _retryAfter = DateTimeOffset.UtcNow.AddMinutes(error is HttpRequestException
            { StatusCode: System.Net.HttpStatusCode.TooManyRequests or System.Net.HttpStatusCode.Forbidden } ? 60 : 15);
    }

    private async Task ShowOfferAsync(UpdateOffer offer)
    {
        var body = new TextBlock { Text = offer.Explanation, TextWrapping = TextWrapping.Wrap };
        var progress = new ProgressBar { IsIndeterminate = true, Visibility = Visibility.Collapsed };
        var cancel = new Button { Content = "取消下载", Visibility = Visibility.Collapsed };
        cancel.Click += (_, _) => _download?.Cancel();
        var dialog = new ContentDialog
        {
            XamlRoot = _owner.Content.XamlRoot,
            Title = offer.Title,
            Content = new StackPanel { Spacing = 12, Children = { body, progress, cancel } },
            PrimaryButtonText = offer.ManualDownload ? "查看发布页" : "立即升级",
            SecondaryButtonText = "跳过此版本",
            CloseButtonText = "稍后升级",
            DefaultButton = ContentDialogButton.Close
        };
        var exit = false;
        var installing = false;
        dialog.Closing += (_, e) => e.Cancel = installing;
        dialog.PrimaryButtonClick += async (_, e) =>
        {
            if (!_owner.ReadyForUpdate && !offer.ManualDownload)
            {
                body.Text = "请先保存编辑内容并等待同步完成，再从设置中检查更新。";
                e.Cancel = true;
                return;
            }
            var deferral = e.GetDeferral();
            installing = true;
            dialog.IsPrimaryButtonEnabled = dialog.IsSecondaryButtonEnabled = false;
            progress.Visibility = Visibility.Visible;
            body.Text = "正在准备更新，请稍候…";
            using var download = new CancellationTokenSource();
            _download = download;
            if (offer.CanCancel)
                cancel.Visibility = Visibility.Visible;
            try { exit = await offer.Install(download.Token); }
            catch (OperationCanceledException) when (download.IsCancellationRequested)
            {
                e.Cancel = true;
                body.Text = "已取消下载。可重试或稍后升级。";
            }
            catch (Exception ex)
            {
                e.Cancel = true;
                body.Text = $"更新未完成：{ex.Message}";
            }
            finally
            {
                installing = false;
                _download = null;
                cancel.Visibility = Visibility.Collapsed;
                dialog.IsPrimaryButtonEnabled = dialog.IsSecondaryButtonEnabled = true;
                progress.Visibility = Visibility.Collapsed;
                deferral.Complete();
            }
        };
        var result = await dialog.ShowAsync();
        if (exit)
        {
            _owner.ExitForUpdate();
            return;
        }
        var now = DateTimeOffset.UtcNow;
        var next = _preferences.Checked(now);
        Save(result switch
        {
            ContentDialogResult.Secondary => next.Skip(offer.Id),
            ContentDialogResult.None => next.Later(now),
            _ => next with { Skipped = null }
        });
    }
}
