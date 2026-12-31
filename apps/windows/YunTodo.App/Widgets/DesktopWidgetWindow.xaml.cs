using System.ComponentModel;
using System.Runtime.InteropServices;
using Microsoft.UI.Text;
using Microsoft.UI.Windowing;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Media;
using Microsoft.UI.Xaml.Shapes;
using Windows.Graphics;
using Windows.System;
using WinRT.Interop;
using YunTodo.App.UI;
using YunTodo.Core.Models;
using YunTodo.Core.Repository;
using YunTodo.Core.ViewModels;
using YunTodo.Core.Widgets;

namespace YunTodo.App.Widgets;

public sealed partial class DesktopWidgetWindow : Window
{
    private const uint WmNcLButtonDown = 0x00A1;
    private const nint HtCaption = 0x0002;

    private readonly TodoWorkspaceViewModel _viewModel;
    private readonly DesktopWidgetPreferencesStore _prefsStore;
    private readonly Action<string?> _onOpenMainWindow;
    private readonly Action? _onVisibilityChanged;
    private readonly nint _hwnd;
    private readonly Lock _refreshLock = new();
    private readonly Lock _prefsSaveLock = new();
    private readonly SemaphoreSlim _prefsSaveGate = new(1, 1);
    private readonly Microsoft.UI.Dispatching.DispatcherQueueTimer? _prefsSaveTimer;

    private DesktopWidgetPreferences _prefs;
    private DesktopWidgetPreferences? _pendingPrefsSnapshot;
    private TodoSmartFilter _activeFilter;
    private bool _isWidgetVisible;
    private bool _allowClose;
    private bool _suppressGeometrySave;
    private bool _disposed;
    private bool _refreshQueued;
    private bool _pendingAnimateSwitch;

    public bool IsWidgetVisible => _isWidgetVisible;
    internal bool HasQuickAddDraft => !string.IsNullOrWhiteSpace(WidgetQuickAddBox.Text);

    private bool IsDarkTheme => WidgetRootGrid.ActualTheme == ElementTheme.Dark;

    public DesktopWidgetWindow(
        TodoWorkspaceViewModel viewModel,
        DesktopWidgetPreferencesStore prefsStore,
        Action<string?> onOpenMainWindow,
        Action? onVisibilityChanged = null)
    {
        _viewModel = viewModel;
        _prefsStore = prefsStore;
        _onOpenMainWindow = onOpenMainWindow;
        _onVisibilityChanged = onVisibilityChanged;

        InitializeComponent();
        _hwnd = WindowNative.GetWindowHandle(this);

        _prefs = _prefsStore.Load();
        _activeFilter = ParseFilter(_prefs.Filter);

        ConfigureWindowChrome();
        FluentMotionHelper.EnsureTranslationEnabled(WidgetTasksHost);

        _viewModel.PropertyChanged += OnViewModelPropertyChanged;
        _viewModel.SnapshotReloaded += OnViewModelSnapshotReloaded;
        WidgetRootGrid.ActualThemeChanged += (_, _) => ScheduleRefresh();
        Closed += OnWindowClosed;

        _prefsSaveTimer = DispatcherQueue.CreateTimer();
        _prefsSaveTimer.Interval = TimeSpan.FromMilliseconds(350);
        _prefsSaveTimer.IsRepeating = false;
        _prefsSaveTimer.Tick += (_, _) => EnqueuePrefsSave(_prefs);
    }

    public void ShowWidget()
    {
        if (_disposed)
            return;

        _isWidgetVisible = true;
        if (!_prefs.IsOpen)
        {
            _prefs = _prefs with { IsOpen = true };
            EnqueuePrefsSave(_prefs);
        }

        try
        {
            AppWindow?.Show();
        }
        catch
        {
            Activate();
        }

        RefreshUi();
        _onVisibilityChanged?.Invoke();
    }

    public void HideWidget()
    {
        if (_disposed)
            return;

        _isWidgetVisible = false;
        if (_prefs.IsOpen)
            _prefs = _prefs with { IsOpen = false };
        FlushPrefsSaveSync(_prefs);

        try
        {
            AppWindow?.Hide();
        }
        catch
        {
            // Ignore when AppWindow is unavailable.
        }

        _onVisibilityChanged?.Invoke();
    }

    public void ForceClose()
    {
        if (_disposed)
            return;

        _disposed = true;
        _allowClose = true;
        _prefsSaveTimer?.Stop();
        _viewModel.PropertyChanged -= OnViewModelPropertyChanged;
        _viewModel.SnapshotReloaded -= OnViewModelSnapshotReloaded;
        try
        {
            if (AppWindow is { } appWindow)
                appWindow.Changed -= OnAppWindowChanged;
        }
        catch
        {
            // Ignore detach errors.
        }
        FlushPrefsSaveSync(_prefs);
        Close();
    }

    private void ConfigureWindowChrome()
    {
        try
        {
            if (AppWindow is not { } appWindow)
                return;

            appWindow.IsShownInSwitchers = false;

            if (appWindow.Presenter is OverlappedPresenter presenter)
            {
                presenter.SetBorderAndTitleBar(hasBorder: true, hasTitleBar: false);
                presenter.IsMinimizable = false;
                presenter.IsMaximizable = false;
                presenter.IsAlwaysOnTop = _prefs.IsAlwaysOnTop;
                presenter.IsResizable = !_prefs.IsLocked;
            }

            var workArea = DisplayArea.GetFromWindowId(appWindow.Id, DisplayAreaFallback.Primary).WorkArea;
            var width = Math.Clamp(_prefs.Width, 260, Math.Max(260, workArea.Width - 24));
            var height = Math.Clamp(_prefs.Height, 260, Math.Max(260, workArea.Height - 24));
            var defaultX = workArea.X + Math.Max(0, workArea.Width - width - 24);
            var defaultY = workArea.Y + 24;
            var x = Math.Clamp(_prefs.X ?? defaultX, workArea.X, workArea.X + Math.Max(0, workArea.Width - width));
            var y = Math.Clamp(_prefs.Y ?? defaultY, workArea.Y, workArea.Y + Math.Max(0, workArea.Height - height));

            _suppressGeometrySave = true;
            try
            {
                appWindow.MoveAndResize(new RectInt32(x, y, width, height));
            }
            finally
            {
                _suppressGeometrySave = false;
            }

            appWindow.Changed += OnAppWindowChanged;
        }
        catch
        {
            // Ignore window chrome configuration issues in headless environments.
        }
    }

    private void OnAppWindowChanged(AppWindow sender, AppWindowChangedEventArgs args)
    {
        if (_suppressGeometrySave || _disposed || !_isWidgetVisible)
            return;

        if (!args.DidPositionChange && !args.DidSizeChange)
            return;

        var pos = sender.Position;
        var size = sender.Size;
        _prefs = _prefs with
        {
            X = pos.X,
            Y = pos.Y,
            Width = Math.Clamp(size.Width, 260, 720),
            Height = Math.Clamp(size.Height, 260, 1000),
        };
        ScheduleDebouncedPrefsSave();
    }

    private void ScheduleDebouncedPrefsSave()
    {
        if (_prefsSaveTimer is null)
        {
            EnqueuePrefsSave(_prefs);
            return;
        }

        _prefsSaveTimer.Stop();
        _prefsSaveTimer.Start();
    }

    private void EnqueuePrefsSave(DesktopWidgetPreferences snapshot)
    {
        lock (_prefsSaveLock)
            _pendingPrefsSnapshot = snapshot;

        _ = Task.Run(DrainPrefsSaveAsync);
    }

    private async Task DrainPrefsSaveAsync()
    {
        await _prefsSaveGate.WaitAsync().ConfigureAwait(false);
        try
        {
            while (true)
            {
                DesktopWidgetPreferences? next;
                lock (_prefsSaveLock)
                {
                    next = _pendingPrefsSnapshot;
                    _pendingPrefsSnapshot = null;
                }
                if (next is null)
                    break;

                _prefsStore.Save(next);
            }
        }
        catch
        {
            // Ignore non-critical widget preference write errors.
        }
        finally
        {
            _prefsSaveGate.Release();
        }
    }

    private void FlushPrefsSaveSync(DesktopWidgetPreferences snapshot)
    {
        _prefsSaveTimer?.Stop();
        lock (_prefsSaveLock)
            _pendingPrefsSnapshot = null;

        _prefsSaveGate.Wait();
        try
        {
            _prefsStore.Save(snapshot);
        }
        catch
        {
            // Ignore non-critical widget preference write errors.
        }
        finally
        {
            _prefsSaveGate.Release();
        }
    }

    private void OnWindowClosed(object sender, WindowEventArgs args)
    {
        if (!_allowClose)
        {
            args.Handled = true;
            HideWidget();
        }
    }

    private void OnViewModelPropertyChanged(object? sender, PropertyChangedEventArgs e)
    {
        if (_disposed || !_isWidgetVisible)
            return;
        if (string.Equals(e.PropertyName, nameof(TodoWorkspaceViewModel.LastSyncedText), StringComparison.Ordinal))
        {
            DispatcherQueue.TryEnqueue(() =>
            {
                if (!_disposed && _isWidgetVisible)
                    WidgetSyncText.Text = _viewModel.LastSyncedText;
            });
        }
        else if (string.Equals(e.PropertyName, nameof(TodoWorkspaceViewModel.MyDayDisplayMode), StringComparison.Ordinal))
        {
            ScheduleRefresh();
        }
    }

    private void OnViewModelSnapshotReloaded(object? sender, EventArgs e)
    {
        if (_disposed || !_isWidgetVisible)
            return;
        ScheduleRefresh();
    }

    private void ScheduleRefresh(bool animateViewSwitch = false)
    {
        if (_disposed || !_isWidgetVisible)
            return;

        lock (_refreshLock)
        {
            _pendingAnimateSwitch |= animateViewSwitch;
            if (_refreshQueued)
                return;
            _refreshQueued = true;
        }

        if (!DispatcherQueue.TryEnqueue(() =>
        {
            bool animate;
            lock (_refreshLock)
            {
                _refreshQueued = false;
                animate = _pendingAnimateSwitch;
                _pendingAnimateSwitch = false;
            }
            if (!_disposed && _isWidgetVisible)
                RefreshUi(animateViewSwitch: animate);
        }))
        {
            lock (_refreshLock)
                _refreshQueued = false;
        }
    }

    private void RefreshUi(bool animateViewSwitch = false)
    {
        if (_disposed)
            return;

        var isDark = IsDarkTheme;
        var today = _viewModel.Today;
        var (tasks, totalCount) = _viewModel.GetWidgetTasksWithTotal(_activeFilter, 30);
        var theme = ResolveWidgetTheme(_activeFilter, totalCount, today, isDark);

        WidgetThemeTintLayer.Background = theme.CanvasGradientBrush;
        WidgetHeaderIconBadge.Background = theme.IconBadgeBackgroundBrush;
        WidgetHeaderIcon.Glyph = theme.IconGlyph;
        WidgetHeaderIcon.Foreground = theme.AccentBrush;
        WidgetQuickAddIcon.Foreground = theme.AccentBrush;
        WidgetTitleText.Text = GetFilterLabel(_activeFilter);
        WidgetCountText.Text = totalCount > 0 ? $"{totalCount}" : "";
        WidgetCountText.Visibility = totalCount > 0 ? Visibility.Visible : Visibility.Collapsed;

        UpdateChromeOnly(theme.AccentBrush, isDark);

        WidgetTasksPanel.Children.Clear();
        if (tasks.Count == 0)
        {
            WidgetTasksScroll.Visibility = Visibility.Collapsed;
            WidgetEmptyPanel.Visibility = Visibility.Visible;
            WidgetEmptyIconBadge.Background = theme.SoftTintBrush;
            WidgetEmptyIcon.Glyph = theme.IconGlyph;
            WidgetEmptyIcon.Foreground = theme.AccentBrush;
            WidgetEmptyTitleText.Text = $"{GetFilterLabel(_activeFilter)} 暂无待办";
        }
        else
        {
            WidgetEmptyPanel.Visibility = Visibility.Collapsed;
            WidgetTasksScroll.Visibility = Visibility.Visible;

            foreach (var task in tasks)
            {
                var rowVm = TaskRowViewModel.FromPersonal(
                    task,
                    theme,
                    _activeFilter,
                    _viewModel.ResolveListTitle,
                    today,
                    isSelected: false,
                    isDark);
                WidgetTasksPanel.Children.Add(BuildWidgetTaskCard(task, rowVm));
            }
        }

        if (animateViewSwitch)
            FluentMotionHelper.AnimateWidgetContentSwitch(WidgetTasksHost, WidgetHeaderIconBadge);
    }

    private void UpdateChromeOnly(Brush? accentBrush = null, bool? isDarkOverride = null)
    {
        var isDark = isDarkOverride ?? IsDarkTheme;
        var accent = accentBrush ?? TodoViewTheme.Brush(TodoViewTheme.GetSmartFilterColor(_activeFilter, isDark));

        WidgetPinIcon.Foreground = _prefs.IsAlwaysOnTop ? accent : TodoViewTheme.MutedBrush(isDark);
        WidgetLockIcon.Glyph = _prefs.IsLocked ? "\uE72E" : "\uE785";
        WidgetLockIcon.Foreground = _prefs.IsLocked ? accent : TodoViewTheme.MutedBrush(isDark);

        var pinLabel = _prefs.IsAlwaysOnTop ? "置顶悬浮" : "贴于桌面";
        var lockLabel = _prefs.IsLocked ? "已锁定位置" : "拖动顶部可移动";
        WidgetStatusText.Text = $"{pinLabel} · {lockLabel}";
        WidgetSyncText.Text = _viewModel.LastSyncedText;
    }

    private UIElement BuildWidgetTaskCard(TodoTaskItem task, TaskRowViewModel rowVm)
    {
        var grid = new Grid { ColumnSpacing = 8 };
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });

        var checkCircle = new Border
        {
            Width = 18,
            Height = 18,
            CornerRadius = new CornerRadius(9),
            BorderThickness = new Thickness(1.75),
            Background = rowVm.CheckCircleBackground,
            BorderBrush = rowVm.CheckCircleBorderBrush,
            Child = new FontIcon
            {
                Glyph = "\uE73E",
                FontSize = 10,
                Foreground = TodoViewTheme.WhiteBrush,
                Visibility = rowVm.CheckGlyphVisibility,
            },
        };
        var checkBtn = new Button
        {
            Style = Application.Current.Resources["TaskCheckHitButtonStyle"] as Style,
            Width = 24,
            Height = 24,
            VerticalAlignment = VerticalAlignment.Top,
            Content = checkCircle,
        };
        ToolTipService.SetToolTip(checkBtn, "标记完成");
        checkBtn.Click += async (_, _) =>
        {
            await _viewModel.MarkTaskCompletedAsync(task.Id);
        };

        var contentStack = new StackPanel { Spacing = 3, VerticalAlignment = VerticalAlignment.Center };
        contentStack.Children.Add(new TextBlock
        {
            Text = rowVm.Title,
            FontSize = 13,
            TextWrapping = TextWrapping.Wrap,
            MaxLines = 2,
            TextTrimming = TextTrimming.CharacterEllipsis,
        });

        var hasStatus = rowVm.StatusBadgeVisibility == Visibility.Visible;
        var hasDue = rowVm.DueDateVisibility == Visibility.Visible;
        var hasTags = rowVm.TagsVisibility == Visibility.Visible;
        var maxTags = (hasStatus, hasDue) switch
        {
            (true, true) => 0,
            (true, false) => 1,
            _ => 2,
        };
        if (hasStatus || hasDue || (hasTags && maxTags > 0))
        {
            var metaRow = new FlowWrapPanel { HorizontalSpacing = 6, VerticalSpacing = 4 };
            if (hasStatus)
            {
                var statusContent = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 3 };
                statusContent.Children.Add(new FontIcon { Glyph = rowVm.StatusBadge.Glyph, FontSize = 10, Foreground = rowVm.StatusBadge.ForegroundBrush, VerticalAlignment = VerticalAlignment.Center });
                statusContent.Children.Add(new TextBlock { Text = rowVm.StatusBadge.Label, FontSize = 10, Foreground = rowVm.StatusBadge.ForegroundBrush, VerticalAlignment = VerticalAlignment.Center });
                var statusBorder = new Border
                {
                    CornerRadius = new CornerRadius(8),
                    Padding = new Thickness(5, 1, 5, 1),
                    Background = rowVm.StatusBadge.BackgroundBrush,
                    Child = statusContent,
                };
                Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(statusBorder, $"状态：{rowVm.StatusBadge.Label}");
                metaRow.Children.Add(statusBorder);
            }
            if (hasDue)
            {
                var dueStack = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 3, VerticalAlignment = VerticalAlignment.Center };
                dueStack.Children.Add(new FontIcon { Glyph = "\uE787", FontSize = 10, Foreground = rowVm.DueDateForeground });
                dueStack.Children.Add(new TextBlock
                {
                    Text = rowVm.DueDateLabel,
                    FontSize = 11,
                    Foreground = rowVm.DueDateForeground,
                });
                metaRow.Children.Add(dueStack);
            }
            if (hasTags && maxTags > 0)
            {
                foreach (var badge in rowVm.TagBadges.Take(maxTags))
                {
                    var pillContent = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 3 };
                    pillContent.Children.Add(new Ellipse { Width = 5, Height = 5, Fill = badge.DotBrush, VerticalAlignment = VerticalAlignment.Center });
                    pillContent.Children.Add(new TextBlock
                    {
                        Text = badge.Label,
                        FontSize = 10,
                        Foreground = badge.ForegroundBrush,
                        VerticalAlignment = VerticalAlignment.Center,
                        TextTrimming = TextTrimming.CharacterEllipsis,
                        MaxWidth = 84,
                    });
                    metaRow.Children.Add(new Border
                    {
                        CornerRadius = new CornerRadius(8),
                        Padding = new Thickness(5, 1, 5, 1),
                        Background = badge.BackgroundBrush,
                        Child = pillContent,
                    });
                }
            }
            contentStack.Children.Add(metaRow);
        }

        var openBtn = new Button
        {
            HorizontalAlignment = HorizontalAlignment.Stretch,
            HorizontalContentAlignment = HorizontalAlignment.Stretch,
            Background = TodoViewTheme.TransparentBrush,
            BorderThickness = new Thickness(0),
            Padding = new Thickness(2, 0, 2, 0),
            Content = contentStack,
        };
        openBtn.Click += (_, _) => _onOpenMainWindow(task.Id);

        var starBtn = new Button
        {
            Style = Application.Current.Resources["TaskStarIconButtonStyle"] as Style,
            Width = 26,
            Height = 26,
            VerticalAlignment = VerticalAlignment.Top,
            Content = new FontIcon { Glyph = rowVm.StarGlyph, Foreground = rowVm.StarForeground, FontSize = 13 },
        };
        ToolTipService.SetToolTip(starBtn, "切换重要标记");
        starBtn.Click += async (_, _) => await _viewModel.ToggleTaskImportantAsync(task.Id);

        Grid.SetColumn(checkBtn, 0);
        Grid.SetColumn(openBtn, 1);
        Grid.SetColumn(starBtn, 2);
        grid.Children.Add(checkBtn);
        grid.Children.Add(openBtn);
        grid.Children.Add(starBtn);

        return new Border
        {
            CornerRadius = new CornerRadius(8),
            Padding = new Thickness(8, 7, 6, 7),
            Background = Application.Current.Resources["CardBackgroundFillColorDefaultBrush"] as Brush,
            BorderBrush = TodoViewTheme.CardStrokeBrush(IsDarkTheme),
            BorderThickness = new Thickness(1),
            Child = grid,
        };
    }

    private void OnHeaderPointerPressed(object sender, PointerRoutedEventArgs e)
    {
        if (_prefs.IsLocked || _hwnd == 0)
            return;

        if (!e.GetCurrentPoint(WidgetHeaderGrid).Properties.IsLeftButtonPressed)
            return;

        if (e.OriginalSource is DependencyObject source && IsInsideButton(source))
            return;

        ReleaseCapture();
        SendMessageW(_hwnd, WmNcLButtonDown, HtCaption, 0);
    }

    private bool IsInsideButton(DependencyObject source)
    {
        DependencyObject? cur = source;
        while (cur is not null && !ReferenceEquals(cur, WidgetHeaderGrid))
        {
            if (cur is ButtonBase)
                return true;
            cur = VisualTreeHelper.GetParent(cur);
        }
        return false;
    }

    private void OnViewPickerClick(object sender, RoutedEventArgs e)
    {
        var isDark = IsDarkTheme;
        var flyout = new MenuFlyout();
        TodoSmartFilter[] choices =
        [
            TodoSmartFilter.MyDay,
            TodoSmartFilter.Important,
            TodoSmartFilter.Planned,
            TodoSmartFilter.All,
        ];

        foreach (var filter in choices)
        {
            var color = TodoViewTheme.Brush(TodoViewTheme.GetSmartFilterColor(filter, isDark));
            var item = new MenuFlyoutItem
            {
                Text = GetFilterLabel(filter),
                Icon = new FontIcon
                {
                    Glyph = TodoViewTheme.GetSmartFilterGlyph(filter),
                    Foreground = color,
                },
            };
            var selected = filter;
            item.Click += (_, _) =>
            {
                _activeFilter = selected;
                _prefs = _prefs with { Filter = selected.ToString() };
                EnqueuePrefsSave(_prefs);
                RefreshUi(animateViewSwitch: true);
            };
            flyout.Items.Add(item);
        }

        flyout.ShowAt(WidgetViewPickerBtn);
    }

    private void OnToggleAlwaysOnTopClick(object sender, RoutedEventArgs e)
    {
        var next = !_prefs.IsAlwaysOnTop;
        _prefs = _prefs with { IsAlwaysOnTop = next };
        EnqueuePrefsSave(_prefs);

        try
        {
            if (AppWindow?.Presenter is OverlappedPresenter presenter)
                presenter.IsAlwaysOnTop = next;
        }
        catch
        {
            // Ignore presenter errors.
        }

        UpdateChromeOnly();
    }

    private void OnToggleLockClick(object sender, RoutedEventArgs e)
    {
        var next = !_prefs.IsLocked;
        _prefs = _prefs with { IsLocked = next };
        EnqueuePrefsSave(_prefs);

        try
        {
            if (AppWindow?.Presenter is OverlappedPresenter presenter)
                presenter.IsResizable = !next;
        }
        catch
        {
            // Ignore presenter errors.
        }

        UpdateChromeOnly();
    }

    private void OnOpenMainWindowClick(object sender, RoutedEventArgs e) =>
        _onOpenMainWindow(null);

    private void OnHideWidgetClick(object sender, RoutedEventArgs e) =>
        HideWidget();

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
        var raw = WidgetQuickAddBox.Text.Trim();
        if (string.IsNullOrEmpty(raw))
            return;

        WidgetQuickAddBox.Text = "";
        await _viewModel.QuickAddTaskForFilterAsync(raw, _activeFilter);
    }

    private static TodoSmartFilter ParseFilter(string? raw) => raw switch
    {
        "Important" => TodoSmartFilter.Important,
        "Planned" => TodoSmartFilter.Planned,
        "All" => TodoSmartFilter.All,
        _ => TodoSmartFilter.MyDay,
    };

    private static string GetFilterLabel(TodoSmartFilter filter) => filter switch
    {
        TodoSmartFilter.Important => "重要",
        TodoSmartFilter.Planned => "计划内",
        TodoSmartFilter.All => "全部待办",
        _ => "我的一天",
    };

    private static ViewThemeSpec ResolveWidgetTheme(TodoSmartFilter filter, int count, DateOnly today, bool isDark)
    {
        var accent = TodoViewTheme.GetSmartFilterColor(filter, isDark);
        var glyph = TodoViewTheme.GetSmartFilterGlyph(filter);

        return new ViewThemeSpec(
            AccentColor: accent,
            AccentBrush: TodoViewTheme.Brush(accent),
            CanvasGradientBrush: TodoViewTheme.GetWidgetCanvasGradient(accent, isDark),
            IconBadgeBackgroundBrush: TodoViewTheme.Brush(TodoViewTheme.WithAlpha(accent, isDark ? (byte)52 : (byte)36)),
            SoftTintBrush: TodoViewTheme.Brush(TodoViewTheme.WithAlpha(accent, isDark ? (byte)38 : (byte)24)),
            ActiveNavBackgroundBrush: TodoViewTheme.Brush(TodoViewTheme.WithAlpha(accent, isDark ? (byte)38 : (byte)24)),
            IconGlyph: glyph,
            Subtitle: $"{count} 项",
            EmptyTitle: "暂无待办",
            EmptyDescription: "");
    }

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool ReleaseCapture();

    [DllImport("user32.dll")]
    private static extern nint SendMessageW(nint hWnd, uint msg, nint wParam, nint lParam);
}
