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
using YunleTodo.App.UI;
using YunleTodo.Core.Models;
using YunleTodo.Core.Repository;
using YunleTodo.Core.ViewModels;
using YunleTodo.Core.Widgets;

namespace YunleTodo.App.Widgets;

public sealed partial class DesktopWidgetWindow : Window
{
    private const uint WmNcLButtonDown = 0x00A1;
    private const nint HtCaption = 0x0002;

    private readonly TodoWorkspaceViewModel _viewModel;
    private readonly DesktopWidgetPreferencesStore _prefsStore;
    private readonly Action<string?> _onOpenMainWindow;
    private readonly Action? _onVisibilityChanged;
    private readonly nint _hwnd;

    private DesktopWidgetPreferences _prefs;
    private TodoSmartFilter _activeFilter;
    private bool _isWidgetVisible;
    private bool _allowClose;
    private bool _suppressGeometrySave;
    private bool _disposed;

    public bool IsWidgetVisible => _isWidgetVisible;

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

        _viewModel.PropertyChanged += OnViewModelPropertyChanged;
        WidgetRootGrid.ActualThemeChanged += (_, _) => RefreshUi();
        Closed += OnWindowClosed;

        RefreshUi();
    }

    public void ShowWidget()
    {
        if (_disposed)
            return;

        _isWidgetVisible = true;
        if (!_prefs.IsOpen)
        {
            _prefs = _prefs with { IsOpen = true };
            _prefsStore.Save(_prefs);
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
        {
            _prefs = _prefs with { IsOpen = false };
            _prefsStore.Save(_prefs);
        }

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
        _viewModel.PropertyChanged -= OnViewModelPropertyChanged;
        try
        {
            if (AppWindow is { } appWindow)
                appWindow.Changed -= OnAppWindowChanged;
        }
        catch
        {
            // Ignore detach errors.
        }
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
        _prefsStore.Save(_prefs);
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
        if (_disposed)
            return;
        DispatcherQueue.TryEnqueue(RefreshUi);
    }

    private void RefreshUi()
    {
        if (_disposed)
            return;

        var isDark = IsDarkTheme;
        var today = _viewModel.Today;
        var tasks = _viewModel.GetWidgetTasks(_activeFilter, 30);
        var theme = ResolveWidgetTheme(_activeFilter, tasks.Count, today, isDark);

        WidgetThemeTintLayer.Background = theme.CanvasGradientBrush;
        WidgetHeaderIconBadge.Background = theme.IconBadgeBackgroundBrush;
        WidgetHeaderIcon.Glyph = theme.IconGlyph;
        WidgetHeaderIcon.Foreground = theme.AccentBrush;
        WidgetQuickAddIcon.Foreground = theme.AccentBrush;
        WidgetTitleText.Text = GetFilterLabel(_activeFilter);
        WidgetCountText.Text = tasks.Count > 0 ? $"{tasks.Count}" : "";
        WidgetCountText.Visibility = tasks.Count > 0 ? Visibility.Visible : Visibility.Collapsed;

        // Pin & Lock states
        WidgetPinIcon.Foreground = _prefs.IsAlwaysOnTop ? theme.AccentBrush : TodoViewTheme.MutedBrush(isDark);
        WidgetLockIcon.Glyph = _prefs.IsLocked ? "\uE72E" : "\uE785";
        WidgetLockIcon.Foreground = _prefs.IsLocked ? theme.AccentBrush : TodoViewTheme.MutedBrush(isDark);

        var pinLabel = _prefs.IsAlwaysOnTop ? "置顶悬浮" : "贴于桌面";
        var lockLabel = _prefs.IsLocked ? "已锁定位置" : "拖动顶部可移动";
        WidgetStatusText.Text = $"{pinLabel} · {lockLabel}";
        WidgetSyncText.Text = _viewModel.LastSyncedText;

        WidgetTasksPanel.Children.Clear();
        if (tasks.Count == 0)
        {
            WidgetTasksScroll.Visibility = Visibility.Collapsed;
            WidgetEmptyPanel.Visibility = Visibility.Visible;
            WidgetEmptyIconBadge.Background = theme.SoftTintBrush;
            WidgetEmptyIcon.Glyph = theme.IconGlyph;
            WidgetEmptyIcon.Foreground = theme.AccentBrush;
            WidgetEmptyTitleText.Text = $"{GetFilterLabel(_activeFilter)} 暂无待办";
            return;
        }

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
            await _viewModel.ToggleTaskCompletedAsync(task.Id);
            PlayTaskInteractionSound(isCompleting: true);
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

        if (rowVm.DueDateVisibility == Visibility.Visible || rowVm.TagsVisibility == Visibility.Visible)
        {
            var metaRow = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8 };
            if (rowVm.DueDateVisibility == Visibility.Visible)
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
            if (rowVm.TagsVisibility == Visibility.Visible)
            {
                foreach (var badge in rowVm.TagBadges.Take(2))
                {
                    var pillContent = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 3 };
                    pillContent.Children.Add(new Ellipse { Width = 5, Height = 5, Fill = badge.DotBrush, VerticalAlignment = VerticalAlignment.Center });
                    pillContent.Children.Add(new TextBlock { Text = badge.Label, FontSize = 10, Foreground = badge.ForegroundBrush, VerticalAlignment = VerticalAlignment.Center });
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
            HorizontalContentAlignment = HorizontalAlignment.Left,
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
                _prefsStore.Save(_prefs);
                RefreshUi();
            };
            flyout.Items.Add(item);
        }

        flyout.ShowAt(WidgetViewPickerBtn);
    }

    private void OnToggleAlwaysOnTopClick(object sender, RoutedEventArgs e)
    {
        var next = !_prefs.IsAlwaysOnTop;
        _prefs = _prefs with { IsAlwaysOnTop = next };
        _prefsStore.Save(_prefs);

        try
        {
            if (AppWindow?.Presenter is OverlappedPresenter presenter)
                presenter.IsAlwaysOnTop = next;
        }
        catch
        {
            // Ignore presenter errors.
        }

        RefreshUi();
    }

    private void OnToggleLockClick(object sender, RoutedEventArgs e)
    {
        var next = !_prefs.IsLocked;
        _prefs = _prefs with { IsLocked = next };
        _prefsStore.Save(_prefs);

        try
        {
            if (AppWindow?.Presenter is OverlappedPresenter presenter)
                presenter.IsResizable = !next;
        }
        catch
        {
            // Ignore presenter errors.
        }

        RefreshUi();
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
        var gradient = new LinearGradientBrush
        {
            StartPoint = new Windows.Foundation.Point(0, 0),
            EndPoint = new Windows.Foundation.Point(0, 1),
        };
        gradient.GradientStops.Add(new GradientStop
        {
            Color = TodoViewTheme.WithAlpha(accent, isDark ? (byte)42 : (byte)28),
            Offset = 0.0,
        });
        gradient.GradientStops.Add(new GradientStop
        {
            Color = Windows.UI.Color.FromArgb(0, accent.R, accent.G, accent.B),
            Offset = 0.65,
        });

        return new ViewThemeSpec(
            AccentColor: accent,
            AccentBrush: TodoViewTheme.Brush(accent),
            CanvasGradientBrush: gradient,
            IconBadgeBackgroundBrush: TodoViewTheme.Brush(TodoViewTheme.WithAlpha(accent, isDark ? (byte)52 : (byte)36)),
            SoftTintBrush: TodoViewTheme.Brush(TodoViewTheme.WithAlpha(accent, isDark ? (byte)38 : (byte)24)),
            ActiveNavBackgroundBrush: TodoViewTheme.Brush(TodoViewTheme.WithAlpha(accent, isDark ? (byte)38 : (byte)24)),
            IconGlyph: glyph,
            Subtitle: $"{count} 项",
            EmptyTitle: "暂无待办",
            EmptyDescription: "");
    }

    private static void PlayTaskInteractionSound(bool isCompleting)
    {
        try
        {
            ElementSoundPlayer.Play(isCompleting ? ElementSoundKind.Invoke : ElementSoundKind.MovePrevious);
        }
        catch
        {
            // Ignore audio playback errors.
        }
    }

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool ReleaseCapture();

    [DllImport("user32.dll")]
    private static extern nint SendMessageW(nint hWnd, uint msg, nint wParam, nint lParam);
}
