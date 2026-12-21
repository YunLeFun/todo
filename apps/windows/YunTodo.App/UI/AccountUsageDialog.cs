using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Windows.System;
using Yunle.Auth;
using YunTodo.Core.Config;

namespace YunTodo.App.UI;

internal static class AccountUsageDialog
{
    internal static async Task ShowAsync(App app, XamlRoot root, string subject, YunleAccountBalances? preview = null)
    {
        var coordinator = app.Coordinator;
        var owner = coordinator.AuthClient.CurrentSnapshot;
        if (app.Deployment != TodoDeploymentConfig.Official || owner.Status != AuthSessionStatus.Authenticated || owner.Subject != subject)
            return;
        using var lifetime = new CancellationTokenSource();
        var token = lifetime.Token;
        var balance = new TextBlock { Text = "AI 点数 — · 云币 —" };
        var month = new TextBlock { Text = "本月云待办消耗    AI 点数 —" };
        var list = new StackPanel { Spacing = 12 };
        var more = new Button { Content = "正在加载…", IsEnabled = false };
        Microsoft.UI.Xaml.Automation.AutomationProperties.SetAutomationId(more, "AccountUsageAction");
        var history = new HyperlinkButton { Content = "查看全部账户明细 ↗" };
        history.Click += async (_, _) => await Launcher.LaunchUriAsync(new Uri(YunleAccountBalances.HistoryUrl));
        var panel = new StackPanel
        {
            Spacing = 16, MinWidth = 300,
            Children = { balance, month, new TextBlock { Text = "最近使用" }, list, more, history },
        };
        var dialog = new ContentDialog
        {
            XamlRoot = root, Title = "账户余额", CloseButtonText = "完成",
            Content = new ScrollViewer { Content = panel, MaxHeight = 450 },
        };
        var ids = new HashSet<string>();
        string? cursor = null;
        var balances = preview?.Uid == subject ? preview : null;
        YunleAccountUsageSummary? summary = null;
        bool current() => !token.IsCancellationRequested && ReferenceEquals(app.Coordinator, coordinator)
            && ReferenceEquals(coordinator.AuthClient.CurrentSnapshot, owner);
        void Changed(object? sender, AuthSnapshot snapshot)
        {
            lifetime.Cancel();
            dialog.DispatcherQueue.TryEnqueue(() =>
            {
                panel.Children.Clear();
                ids.Clear();
                cursor = null;
                dialog.Hide();
            });
        }
        async Task LoadAsync()
        {
            more.IsEnabled = false;
            more.Content = "正在加载…";
            try
            {
                if (ids.Count == 0)
                {
                    balances ??= await coordinator.FetchBalancesAsync(subject, token);
                    if (!current()) return;
                    balance.Text = $"AI 点数 {balances.FormattedPoints} · 云币 {balances.Coin}";
                    summary ??= await coordinator.FetchUsageSummaryAsync(subject, token);
                    if (!current()) return;
                    month.Text = $"本月云待办消耗    AI 点数 {summary.AiPoints.NetChargedMicroPoints / 1000m:0.###}";
                }
                var page = await coordinator.ListUsageTransactionsAsync(subject, cursor, token);
                if (!current()) return;
                foreach (var item in page.Items)
                {
                    if (!ids.Add(item.Id)) continue;
                    var name = item.AppId == "todo-vision" ? "图片智能识别" : "文字智能识别";
                    if (item.Type == "refund") name += " · 退回";
                    var date = DateTimeOffset.FromUnixTimeMilliseconds(item.CreatedAt).ToLocalTime();
                    list.Children.Add(new TextBlock { Text = $"{name}    {-item.ChargedMicroPoints / 1000m:+0.###;-0.###}\n{date:g}" });
                }
                cursor = page.NextCursor;
                if (ids.Count == 0) list.Children.Add(new TextBlock { Text = "暂无使用记录" });
                more.Visibility = cursor == null ? Visibility.Collapsed : Visibility.Visible;
                more.Content = "查看更多记录";
            }
            catch (Exception) when (token.IsCancellationRequested) { }
            catch (Exception) { more.Content = "加载失败，重试"; }
            finally { if (current()) more.IsEnabled = true; }
        }
        more.Click += async (_, _) => await LoadAsync();
        dialog.Opened += async (_, _) => await LoadAsync();
        coordinator.AccountSessionChanged += Changed;
        try { await dialog.ShowAsync(); }
        finally
        {
            coordinator.AccountSessionChanged -= Changed;
            lifetime.Cancel();
        }
    }
}
