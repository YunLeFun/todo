using System.Globalization;
using System.Runtime.InteropServices.WindowsRuntime;
using Microsoft.UI;
using Microsoft.UI.Dispatching;
using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Media;
using Microsoft.UI.Xaml.Media.Imaging;
using Windows.ApplicationModel.DataTransfer;
using Windows.Storage;
using Windows.Storage.Pickers;
using Windows.Storage.Streams;
using Windows.System;
using Windows.UI;
using WinRT.Interop;
using Yunle.Auth;
using YunTodo.Core.Models;
using YunTodo.Core.SharedLists;
using YunTodo.Core.Sync;
using YunTodo.Core.ViewModels;
using DispatcherQueue = Microsoft.UI.Dispatching.DispatcherQueue;

namespace YunTodo.App.UI;

internal static class SmartAddDialogHelper
{
    private const int MaxInputLength = 2000;

    private static readonly string[] Examples =
    [
        "明早 9 点开会并标为重要，顺便买牛奶",
        "本周五前交月报，周六上午 10 点看牙医",
        "今晚 8 点跑步，给妈妈打个电话",
    ];

    private enum MembershipState
    {
        Unknown,
        Checking,
        Member,
        NotMember,
        Unavailable,
    }

    private sealed class MutableDraft
    {
        public string Id { get; set; } = Guid.NewGuid().ToString("D");
        public string? ListId { get; set; }
        public string? Membership { get; set; }
        public List<string> Inherited { get; set; } = [];
        public string MutationId { get; set; } = Guid.NewGuid().ToString("D");
        public string Title { get; set; } = "";
        public string Date { get; set; } = "";
        public string Time { get; set; } = "";
        public bool Important { get; set; }

        public void MarkContentEdited() =>
            MutationId = Guid.NewGuid().ToString("D");

        public void ApplyTarget(string? listId, string? membership)
        {
            ListId = listId;
            Membership = membership;
            Inherited.Clear();
            if (membership is not null)
                Time = "";
            Id = Guid.NewGuid().ToString("D");
            MutationId = Guid.NewGuid().ToString("D");
        }

        public SmartAddDraft ToImmutable() => new()
        {
            Id = Id, ListId = ListId, Membership = Membership, Inherited = Inherited.ToList(), MutationId = MutationId,
            Title = Title,
            Date = Date,
            Time = Time,
            Important = Important,
        };
    }

    public static async Task ShowAsync(
        App app,
        TodoWorkspaceViewModel viewModel,
        XamlRoot xamlRoot,
        DispatcherQueue dispatcherQueue,
        IntPtr windowHandle,
        Func<Task> onRequestSignIn,
        Func<IReadOnlyList<SharedListSummary>> getSharedLists,
        SharedListSnapshot? start,
        string? preset,
        Func<SmartAddDraft, CancellationToken, Task> saveSharedTaskAsync,
        string initialText = "",
        Action? onSaved = null)
    {
        var fixedList = viewModel.CurrentFilter == TodoSmartFilter.CustomList ? viewModel.SelectedListId : null;
        MutableDraft Route(MutableDraft draft)
        {
            var parsedTitle = TodoTagHelper.ParseQuickAddTags(draft.Title);
            if (start is not null)
            {
                draft.ListId = start.List.Id;
                draft.Membership = start.List.MembershipInstanceId ?? "";
                draft.Time = "";
                var sharedCandidates = start.List.GroupTags
                    .Concat(start.Tasks.SelectMany(t => t.Value?.Tags ?? []));
                draft.Inherited = SmartAddRouting.SuggestTags(
                    draft.Title,
                    sharedCandidates,
                    parsedTitle.Tags,
                    preset).ToList();
                return draft;
            }
            var suggestedListId = fixedList ?? SmartAddRouting.SuggestList(
                draft.Title,
                viewModel.CustomLists.Select(l => (l.Id, l.Title)));
            draft.ListId = suggestedListId;
            draft.Membership = null;
            draft.Inherited = viewModel.SuggestedTags(
                draft.Title,
                suggestedListId,
                parsedTitle.Tags,
                preset).ToList();
            return draft;
        }

        var initialAuth = app.Coordinator.AuthClient.CurrentSnapshot;
        var expectedDeploymentKey = app.Deployment.DeploymentKey;
        var isAuthenticated = initialAuth.Status == AuthSessionStatus.Authenticated
            && !string.IsNullOrWhiteSpace(initialAuth.Subject);
        var expectedSubject = isAuthenticated ? initialAuth.Subject! : null;

        using var dialogCts = new CancellationTokenSource();
        var membershipState = MembershipState.Unknown;
        SmartAddImageCapability? cloudImageCapability = null;
        Task<MembershipState>? preflightTask = null;
        PreparedSmartAddImage? attachedImage = null;
        var imageCoordinator = new SmartAddImageCoordinator();

        string? CurrentSubject() => app.Coordinator.AuthClient.CurrentSnapshot.Subject;
        var drafts = new List<MutableDraft>();
        var draftsFromDirectAdd = false;
        var totalSavedCount = 0;
        var isBusy = false;
        var isClosed = false;

        var titleIcon = new FontIcon
        {
            Glyph = "\uE945",
            FontSize = 16,
            Foreground = new SolidColorBrush(Color.FromArgb(255, 37, 99, 235)),
            VerticalAlignment = VerticalAlignment.Center,
        };
        var titleText = new TextBlock
        {
            Text = "智能添加",
            FontSize = 18,
            FontWeight = FontWeights.SemiBold,
            VerticalAlignment = VerticalAlignment.Center,
        };
        var memberBadge = new Border
        {
            CornerRadius = new CornerRadius(10),
            Padding = new Thickness(8, 2, 8, 2),
            Background = new SolidColorBrush(Color.FromArgb(30, 37, 99, 235)),
            VerticalAlignment = VerticalAlignment.Center,
            Child = new TextBlock
            {
                Text = "会员",
                FontSize = 11,
                FontWeight = FontWeights.SemiBold,
                Foreground = new SolidColorBrush(Color.FromArgb(255, 37, 99, 235)),
            },
        };
        var titlePanel = new StackPanel
        {
            Orientation = Orientation.Horizontal,
            Spacing = 8,
            Children = { titleIcon, titleText, memberBadge },
        };

        var subtitleText = new TextBlock
        {
            Text = "文字、语音（Win+H）或图片，自动拆分为待办",
            Style = Application.Current.Resources["CaptionTextBlockStyle"] as Style,
            Foreground = Application.Current.Resources["TextFillColorSecondaryBrush"] as Brush,
            TextWrapping = TextWrapping.Wrap,
        };

        var recheckBtn = new Button { Content = "重新检查" };
        var nonMemberBar = new InfoBar
        {
            Title = "智能添加仅对会员账号开放",
            Message = "开通或续费会员后可点击重新检查。",
            Severity = InfoBarSeverity.Warning,
            IsClosable = false,
            IsOpen = false,
            Visibility = Visibility.Collapsed,
            ActionButton = recheckBtn,
        };

        var errorBar = new InfoBar
        {
            Severity = InfoBarSeverity.Error,
            IsClosable = false,
            IsOpen = false,
            Visibility = Visibility.Collapsed,
        };

        var guestPanel = new Border
        {
            CornerRadius = new CornerRadius(8),
            Padding = new Thickness(16),
            Background = Application.Current.Resources["CardBackgroundFillColorDefaultBrush"] as Brush,
            BorderBrush = Application.Current.Resources["CardStrokeColorDefaultBrush"] as Brush,
            BorderThickness = new Thickness(1),
            Visibility = Visibility.Collapsed,
            Child = new TextBlock
            {
                Text = "智能添加仅限会员使用，请先登录云乐坊账号后再继续。",
                TextWrapping = TextWrapping.Wrap,
            },
        };

        var inputBox = new TextBox
        {
            AcceptsReturn = true,
            TextWrapping = TextWrapping.Wrap,
            MaxLength = MaxInputLength,
            MinHeight = 96,
            MaxHeight = 180,
            PlaceholderText = "输入待办、Win+H 语音，或 Ctrl+V 粘贴图片…",
            Text = initialText,
        };

        var previewThumbImage = new Image
        {
            Width = 48,
            Height = 48,
            Stretch = Stretch.UniformToFill,
        };
        var previewThumbBorder = new Border
        {
            Width = 48,
            Height = 48,
            CornerRadius = new CornerRadius(6),
            BorderBrush = Application.Current.Resources["CardStrokeColorDefaultBrush"] as Brush,
            BorderThickness = new Thickness(1),
            Child = previewThumbImage,
        };
        var previewNameText = new TextBlock
        {
            FontWeight = FontWeights.SemiBold,
            TextTrimming = TextTrimming.CharacterEllipsis,
        };
        var previewMetaText = new TextBlock
        {
            Style = Application.Current.Resources["CaptionTextBlockStyle"] as Style,
            Foreground = Application.Current.Resources["TextFillColorSecondaryBrush"] as Brush,
        };
        var previewTextStack = new StackPanel
        {
            Spacing = 2,
            VerticalAlignment = VerticalAlignment.Center,
            Children = { previewNameText, previewMetaText },
        };
        var removeImageBtn = new Button
        {
            Content = "移除",
            Padding = new Thickness(10, 4, 10, 4),
            VerticalAlignment = VerticalAlignment.Center,
        };
        var previewCardGrid = new Grid
        {
            ColumnDefinitions =
            {
                new ColumnDefinition { Width = GridLength.Auto },
                new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) },
                new ColumnDefinition { Width = GridLength.Auto },
            },
            ColumnSpacing = 10,
        };
        previewCardGrid.Children.Add(previewThumbBorder);
        Grid.SetColumn(previewTextStack, 1);
        previewCardGrid.Children.Add(previewTextStack);
        Grid.SetColumn(removeImageBtn, 2);
        previewCardGrid.Children.Add(removeImageBtn);

        var imagePreviewCard = new Border
        {
            CornerRadius = new CornerRadius(8),
            Padding = new Thickness(10),
            Background = Application.Current.Resources["CardBackgroundFillColorDefaultBrush"] as Brush,
            BorderBrush = Application.Current.Resources["CardStrokeColorDefaultBrush"] as Brush,
            BorderThickness = new Thickness(1),
            Visibility = Visibility.Collapsed,
            Child = previewCardGrid,
        };

        var pickImageLabel = new TextBlock { Text = "图片" };
        var pickImageBtn = new Button
        {
            Content = new StackPanel
            {
                Orientation = Orientation.Horizontal,
                Spacing = 6,
                Children =
                {
                    new FontIcon { Glyph = "\uE91B", FontSize = 14 },
                    pickImageLabel,
                },
            },
            Padding = new Thickness(10, 4, 10, 4),
        };
        var pasteImageBtn = new Button
        {
            Content = new StackPanel
            {
                Orientation = Orientation.Horizontal,
                Spacing = 6,
                Children =
                {
                    new FontIcon { Glyph = "\uE77F", FontSize = 14 },
                    new TextBlock { Text = "粘贴" },
                },
            },
            Padding = new Thickness(10, 4, 10, 4),
        };
        var imageProcessingRing = new ProgressRing
        {
            Width = 14,
            Height = 14,
            IsActive = false,
        };
        var imageProcessingRow = new StackPanel
        {
            Orientation = Orientation.Horizontal,
            Spacing = 6,
            VerticalAlignment = VerticalAlignment.Center,
            Visibility = Visibility.Collapsed,
            Children =
            {
                imageProcessingRing,
                new TextBlock
                {
                    Text = "压缩中…",
                    Style = Application.Current.Resources["CaptionTextBlockStyle"] as Style,
                    Foreground = Application.Current.Resources["TextFillColorSecondaryBrush"] as Brush,
                },
            },
        };
        var imageUnavailableHint = new TextBlock
        {
            Text = "暂未开启识图",
            Style = Application.Current.Resources["CaptionTextBlockStyle"] as Style,
            Foreground = Application.Current.Resources["TextFillColorSecondaryBrush"] as Brush,
            VerticalAlignment = VerticalAlignment.Center,
            Visibility = Visibility.Collapsed,
        };
        var imageActionsPanel = new StackPanel
        {
            Orientation = Orientation.Horizontal,
            Spacing = 6,
            Children =
            {
                pickImageBtn,
                pasteImageBtn,
                imageProcessingRow,
                imageUnavailableHint,
            },
        };

        var charCountText = new TextBlock
        {
            Text = $"{inputBox.Text.Length} / {MaxInputLength}",
            Style = Application.Current.Resources["CaptionTextBlockStyle"] as Style,
            Foreground = Application.Current.Resources["TextFillColorSecondaryBrush"] as Brush,
            HorizontalAlignment = HorizontalAlignment.Right,
            VerticalAlignment = VerticalAlignment.Center,
            Visibility = string.IsNullOrEmpty(inputBox.Text) ? Visibility.Collapsed : Visibility.Visible,
        };
        var composerToolbarGrid = new Grid
        {
            ColumnDefinitions =
            {
                new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) },
                new ColumnDefinition { Width = GridLength.Auto },
            },
        };
        composerToolbarGrid.Children.Add(imageActionsPanel);
        Grid.SetColumn(charCountText, 1);
        composerToolbarGrid.Children.Add(charCountText);

        var examplesButtonsPanel = new StackPanel { Spacing = 4 };
        foreach (var sample in Examples)
        {
            var captured = sample;
            var sampleBtn = new Button
            {
                Content = captured,
                HorizontalAlignment = HorizontalAlignment.Left,
                FontSize = 12,
                Padding = new Thickness(10, 4, 10, 4),
                CornerRadius = new CornerRadius(14),
            };
            sampleBtn.Click += (_, _) =>
            {
                inputBox.Text = captured;
                errorBar.IsOpen = false;
                errorBar.Visibility = Visibility.Collapsed;
                inputBox.Focus(FocusState.Programmatic);
            };
            examplesButtonsPanel.Children.Add(sampleBtn);
        }

        var examplesSection = new StackPanel
        {
            Spacing = 5,
            Children =
            {
                new TextBlock
                {
                    Text = "示例",
                    Style = Application.Current.Resources["CaptionTextBlockStyle"] as Style,
                    Foreground = Application.Current.Resources["TextFillColorSecondaryBrush"] as Brush,
                },
                examplesButtonsPanel,
            },
        };

        var inputPanel = new StackPanel
        {
            Spacing = 10,
            AllowDrop = true,
            Children = { inputBox, imagePreviewCard, composerToolbarGrid, examplesSection },
        };

        var draftsCountText = new TextBlock
        {
            FontWeight = FontWeights.SemiBold,
            VerticalAlignment = VerticalAlignment.Center,
        };
        var inboxBadge = new Border
        {
            CornerRadius = new CornerRadius(10),
            Padding = new Thickness(8, 2, 8, 2),
            Background = Application.Current.Resources["CardBackgroundFillColorDefaultBrush"] as Brush,
            BorderBrush = Application.Current.Resources["CardStrokeColorDefaultBrush"] as Brush,
            BorderThickness = new Thickness(1),
            VerticalAlignment = VerticalAlignment.Center,
            Child = new TextBlock
            {
                Text = "可逐条调整清单",
                Style = Application.Current.Resources["CaptionTextBlockStyle"] as Style,
                Foreground = Application.Current.Resources["TextFillColorSecondaryBrush"] as Brush,
            },
        };
        var addBlankBtn = new Button
        {
            Content = "+ 加一条",
            Padding = new Thickness(10, 4, 10, 4),
        };
        var draftsHeaderGrid = new Grid
        {
            ColumnDefinitions =
            {
                new ColumnDefinition { Width = GridLength.Auto },
                new ColumnDefinition { Width = GridLength.Auto },
                new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) },
                new ColumnDefinition { Width = GridLength.Auto },
            },
            ColumnSpacing = 8,
        };
        draftsHeaderGrid.Children.Add(draftsCountText);
        Grid.SetColumn(inboxBadge, 1);
        draftsHeaderGrid.Children.Add(inboxBadge);
        Grid.SetColumn(addBlankBtn, 3);
        draftsHeaderGrid.Children.Add(addBlankBtn);

        var draftsListPanel = new StackPanel { Spacing = 8 };
        var draftsScroll = new ScrollViewer
        {
            MaxHeight = 320,
            VerticalScrollBarVisibility = ScrollBarVisibility.Auto,
            HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled,
            Content = draftsListPanel,
        };
        var draftsPanel = new StackPanel
        {
            Spacing = 10,
            Visibility = Visibility.Collapsed,
            Children = { draftsHeaderGrid, draftsScroll },
        };

        var busyRing = new ProgressRing { Width = 16, Height = 16, IsActive = false };
        var busyText = new TextBlock
        {
            VerticalAlignment = VerticalAlignment.Center,
            Foreground = Application.Current.Resources["TextFillColorSecondaryBrush"] as Brush,
        };
        var busyRow = new StackPanel
        {
            Orientation = Orientation.Horizontal,
            Spacing = 8,
            Visibility = Visibility.Collapsed,
            Children = { busyRing, busyText },
        };

        var footerHintText = new TextBlock
        {
            Text = "将发送输入内容和今天的日期给 DeepSeek，保存前可逐项核对",
            Style = Application.Current.Resources["CaptionTextBlockStyle"] as Style,
            Foreground = Application.Current.Resources["TextFillColorSecondaryBrush"] as Brush,
            TextWrapping = TextWrapping.Wrap,
        };

        var rootContainer = new StackPanel
        {
            Spacing = 12,
            MinWidth = 440,
            Children =
            {
                subtitleText,
                nonMemberBar,
                guestPanel,
                inputPanel,
                draftsPanel,
                errorBar,
                busyRow,
                footerHintText,
            },
        };

        var dialog = new ContentDialog
        {
            Title = titlePanel,
            Content = rootContainer,
            DefaultButton = ContentDialogButton.Primary,
            XamlRoot = xamlRoot,
        };

        var showUsage = false;
        var usageButton = new Button { Content = "查看账户余额" };
        usageButton.Click += (_, _) => { showUsage = true; dialog.Hide(); };
        void SetError(string? message)
        {
            errorBar.ActionButton = null;
            if (string.IsNullOrWhiteSpace(message))
            {
                errorBar.IsOpen = false;
                errorBar.Visibility = Visibility.Collapsed;
                errorBar.Message = "";
            }
            else
            {
                errorBar.Message = message;
                errorBar.Visibility = Visibility.Visible;
                errorBar.IsOpen = true;
            }
        }

        bool CloudImageEnabled() =>
            membershipState == MembershipState.Member && cloudImageCapability?.Enabled == true;

        void ClearAttachedImage()
        {
            imageCoordinator.Reset();
            attachedImage = null;
            previewThumbImage.Source = null;
            previewNameText.Text = "";
            previewMetaText.Text = "";
            imagePreviewCard.Visibility = Visibility.Collapsed;
        }

        void UpdateActionButtons()
        {
            if (!isAuthenticated)
            {
                dialog.PrimaryButtonText = "登录云乐坊账号";
                dialog.SecondaryButtonText = "";
                dialog.CloseButtonText = "关闭";
                dialog.IsPrimaryButtonEnabled = !isBusy;
                dialog.IsSecondaryButtonEnabled = false;
                return;
            }

            if (drafts.Count == 0)
            {
                dialog.PrimaryButtonText = "开始识别";
                dialog.SecondaryButtonText = "直接添加";
                dialog.CloseButtonText = "取消";
                var trimmedLen = inputBox.Text.Trim().Length;
                var canSubmitText = trimmedLen > 0;
                var canSubmitImage = attachedImage is not null && CloudImageEnabled();
                dialog.IsPrimaryButtonEnabled = !isBusy
                    && !imageCoordinator.IsProcessing
                    && inputBox.Text.Length <= MaxInputLength
                    && membershipState != MembershipState.NotMember
                    && (canSubmitText || canSubmitImage);
                dialog.IsSecondaryButtonEnabled = !isBusy
                    && !imageCoordinator.IsProcessing
                    && inputBox.Text.Length <= MaxInputLength
                    && canSubmitText
                    && attachedImage is null;
            }
            else
            {
                dialog.PrimaryButtonText = $"添加 {drafts.Count} 条待办";
                dialog.SecondaryButtonText = "返回修改";
                dialog.CloseButtonText = "取消";
                var allValid = drafts.All(d => SmartAddDraftValidator.IsValid(d.ToImmutable()));
                dialog.IsPrimaryButtonEnabled = !isBusy && allValid;
                dialog.IsSecondaryButtonEnabled = !isBusy;
            }
        }

        void RebuildDraftCards()
        {
            draftsListPanel.Children.Clear();
            draftsCountText.Text = draftsFromDirectAdd
                ? $"待添加 {drafts.Count} 条待办"
                : $"已识别 {drafts.Count} 条待办";
            addBlankBtn.IsEnabled = !isBusy && drafts.Count < 20;

            foreach (var draft in drafts)
            {
                var currentDraft = draft;
                var suppressEvents = false;

                var titleBox = new TextBox
                {
                    Text = currentDraft.Title,
                    PlaceholderText = "输入待办标题…",
                    MaxLength = 200,
                    IsEnabled = !isBusy,
                };

                var starIcon = new FontIcon
                {
                    Glyph = currentDraft.Important ? "\uE735" : "\uE734",
                    FontSize = 15,
                    Foreground = currentDraft.Important
                        ? new SolidColorBrush(Color.FromArgb(255, 245, 158, 11))
                        : Application.Current.Resources["TextFillColorSecondaryBrush"] as Brush,
                };
                var starBtn = new Button
                {
                    Style = Application.Current.Resources["SubtleIconButtonStyle"] as Style,
                    Content = starIcon,
                    IsEnabled = !isBusy,
                };
                ToolTipService.SetToolTip(starBtn, currentDraft.Important ? "取消重要标记" : "标记为重要");

                var removeBtn = new Button
                {
                    Style = Application.Current.Resources["SubtleIconButtonStyle"] as Style,
                    Content = new FontIcon { Glyph = "\uE74D", FontSize = 14 },
                    IsEnabled = !isBusy,
                };
                ToolTipService.SetToolTip(removeBtn, "移除");

                var row1 = new Grid
                {
                    ColumnDefinitions =
                    {
                        new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) },
                        new ColumnDefinition { Width = GridLength.Auto },
                        new ColumnDefinition { Width = GridLength.Auto },
                    },
                    ColumnSpacing = 4,
                };
                row1.Children.Add(titleBox);
                Grid.SetColumn(starBtn, 1);
                row1.Children.Add(starBtn);
                Grid.SetColumn(removeBtn, 2);
                row1.Children.Add(removeBtn);

                var datePicker = new CalendarDatePicker
                {
                    PlaceholderText = "设置日期",
                    Width = 148,
                    IsEnabled = !isBusy,
                };
                if (DateOnly.TryParseExact(currentDraft.Date, "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out var parsedDate))
                {
                    var localMid = parsedDate.ToDateTime(TimeOnly.MinValue);
                    datePicker.Date = new DateTimeOffset(localMid, TimeZoneInfo.Local.GetUtcOffset(localMid));
                }

                var clearDateBtn = new Button
                {
                    Style = Application.Current.Resources["SubtleIconButtonStyle"] as Style,
                    Content = new FontIcon { Glyph = "\uE711", FontSize = 12 },
                    Visibility = string.IsNullOrEmpty(currentDraft.Date) ? Visibility.Collapsed : Visibility.Visible,
                    IsEnabled = !isBusy,
                };
                ToolTipService.SetToolTip(clearDateBtn, "清除日期");

                var reminderCheck = new CheckBox
                {
                    Content = "提醒",
                    MinWidth = 0,
                    IsChecked = !string.IsNullOrEmpty(currentDraft.Time),
                    VerticalAlignment = VerticalAlignment.Center,
                    IsEnabled = !isBusy,
                };

                var timePicker = new TimePicker
                {
                    ClockIdentifier = "24HourClock",
                    Visibility = string.IsNullOrEmpty(currentDraft.Time) ? Visibility.Collapsed : Visibility.Visible,
                    IsEnabled = !isBusy,
                };
                timePicker.Time = SmartAddDraftValidator.TryParseHourMinute(currentDraft.Time, out var parsedTime)
                    ? parsedTime
                    : new TimeSpan(9, 0, 0);

                titleBox.TextChanged += (_, _) =>
                {
                    if (suppressEvents)
                        return;
                    currentDraft.Title = titleBox.Text;
                    currentDraft.MarkContentEdited();
                    SetError(null);
                    UpdateActionButtons();
                };

                starBtn.Click += (_, _) =>
                {
                    currentDraft.Important = !currentDraft.Important;
                    currentDraft.MarkContentEdited();
                    starIcon.Glyph = currentDraft.Important ? "\uE735" : "\uE734";
                    starIcon.Foreground = currentDraft.Important
                        ? new SolidColorBrush(Color.FromArgb(255, 245, 158, 11))
                        : Application.Current.Resources["TextFillColorSecondaryBrush"] as Brush;
                    ToolTipService.SetToolTip(starBtn, currentDraft.Important ? "取消重要标记" : "标记为重要");
                };

                removeBtn.Click += (_, _) =>
                {
                    drafts.Remove(currentDraft);
                    SetError(null);
                    RefreshUi();
                };

                datePicker.DateChanged += (_, args) =>
                {
                    if (suppressEvents)
                        return;
                    suppressEvents = true;
                    try
                    {
                        if (args.NewDate is { } chosen)
                        {
                            currentDraft.Date = TodoJson.FormatDateKey(DateOnly.FromDateTime(chosen.DateTime));
                            clearDateBtn.Visibility = Visibility.Visible;
                        }
                        else
                        {
                            currentDraft.Date = "";
                            currentDraft.Time = "";
                            clearDateBtn.Visibility = Visibility.Collapsed;
                            reminderCheck.IsChecked = false;
                            timePicker.Visibility = Visibility.Collapsed;
                        }
                        currentDraft.MarkContentEdited();
                        UpdateActionButtons();
                    }
                    finally
                    {
                        suppressEvents = false;
                    }
                };

                clearDateBtn.Click += (_, _) =>
                {
                    suppressEvents = true;
                    try
                    {
                        currentDraft.Date = "";
                        currentDraft.Time = "";
                        currentDraft.MarkContentEdited();
                        datePicker.Date = null;
                        clearDateBtn.Visibility = Visibility.Collapsed;
                        reminderCheck.IsChecked = false;
                        timePicker.Visibility = Visibility.Collapsed;
                        UpdateActionButtons();
                    }
                    finally
                    {
                        suppressEvents = false;
                    }
                };

                reminderCheck.Checked += (_, _) =>
                {
                    if (suppressEvents)
                        return;
                    suppressEvents = true;
                    try
                    {
                        if (string.IsNullOrEmpty(currentDraft.Date))
                        {
                            var today = viewModel.Today;
                            currentDraft.Date = TodoJson.FormatDateKey(today);
                            var localMid = today.ToDateTime(TimeOnly.MinValue);
                            datePicker.Date = new DateTimeOffset(localMid, TimeZoneInfo.Local.GetUtcOffset(localMid));
                            clearDateBtn.Visibility = Visibility.Visible;
                        }
                        var t = timePicker.Time;
                        currentDraft.Time = $"{t.Hours:D2}:{t.Minutes:D2}";
                        currentDraft.MarkContentEdited();
                        timePicker.Visibility = Visibility.Visible;
                        UpdateActionButtons();
                    }
                    finally
                    {
                        suppressEvents = false;
                    }
                };

                reminderCheck.Unchecked += (_, _) =>
                {
                    if (suppressEvents)
                        return;
                    suppressEvents = true;
                    try
                    {
                        currentDraft.Time = "";
                        currentDraft.MarkContentEdited();
                        timePicker.Visibility = Visibility.Collapsed;
                        UpdateActionButtons();
                    }
                    finally
                    {
                        suppressEvents = false;
                    }
                };

                timePicker.TimeChanged += (_, e) =>
                {
                    if (suppressEvents || reminderCheck.IsChecked != true)
                        return;
                    suppressEvents = true;
                    try
                    {
                        if (string.IsNullOrEmpty(currentDraft.Date))
                        {
                            var today = viewModel.Today;
                            currentDraft.Date = TodoJson.FormatDateKey(today);
                            var localMid = today.ToDateTime(TimeOnly.MinValue);
                            datePicker.Date = new DateTimeOffset(localMid, TimeZoneInfo.Local.GetUtcOffset(localMid));
                            clearDateBtn.Visibility = Visibility.Visible;
                        }
                        currentDraft.Time = $"{e.NewTime.Hours:D2}:{e.NewTime.Minutes:D2}";
                        currentDraft.MarkContentEdited();
                        UpdateActionButtons();
                    }
                    finally
                    {
                        suppressEvents = false;
                    }
                };

                var row2 = new StackPanel
                {
                    Orientation = Orientation.Horizontal,
                    Spacing = 8,
                    Children = { datePicker, clearDateBtn, reminderCheck, timePicker },
                };

                var sharedLists = getSharedLists();
                var targets = new List<(string Label, string? Id, string? Membership)> { ("收集箱", null, null) };
                foreach (var list in viewModel.GetQuickAddLists())
                    targets.Add((list.Title, list.Id, null));
                foreach (var list in sharedLists)
                    targets.Add(("共享 · " + list.Title, list.Id, list.MembershipInstanceId ?? ""));

                var selectedIndex = targets.FindIndex(t => t.Id == currentDraft.ListId && t.Membership == currentDraft.Membership);
                var placeholder = currentDraft.Membership is not null
                    ? (sharedLists.Any(l => l.Id == currentDraft.ListId) ? "成员已变更，请重选" : "共享清单不可用，请重选")
                    : "清单不可用，请重选";
                var picker = new ComboBox
                {
                    ItemsSource = targets.Select(t => t.Label).ToList(),
                    SelectedIndex = selectedIndex,
                    PlaceholderText = placeholder,
                    IsEnabled = !isBusy,
                };
                Microsoft.UI.Xaml.Automation.AutomationProperties.SetAutomationId(picker, "smart_add.draft_target");
                if (selectedIndex < 0 && Application.Current.Resources["SystemFillColorCriticalBrush"] is Brush criticalBrush)
                    picker.BorderBrush = criticalBrush;
                picker.SelectionChanged += (_, _) =>
                {
                    if (picker.SelectedIndex < 0)
                        return;
                    var next = targets[picker.SelectedIndex];
                    currentDraft.ApplyTarget(next.Id, next.Membership);
                    SetError(null);
                    RebuildDraftCards();
                    UpdateActionButtons();
                };
                var targetPanel = new StackPanel { Spacing = 6, Children = { picker } };
                if (currentDraft.Inherited.Count > 0)
                {
                    var tagsPanel = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 6 };
                    foreach (var tag in currentDraft.Inherited)
                    {
                        var capturedTag = tag;
                        var remove = new Button
                        {
                            Content = "#" + capturedTag + " ×",
                            FontSize = 12,
                            Padding = new Thickness(8, 2, 8, 2),
                            CornerRadius = new CornerRadius(12),
                            IsEnabled = !isBusy,
                        };
                        remove.Click += (_, _) =>
                        {
                            currentDraft.Inherited.Remove(capturedTag);
                            currentDraft.MarkContentEdited();
                            RebuildDraftCards();
                        };
                        tagsPanel.Children.Add(remove);
                    }
                    targetPanel.Children.Add(new ScrollViewer
                    {
                        HorizontalScrollBarVisibility = ScrollBarVisibility.Auto,
                        HorizontalScrollMode = ScrollMode.Enabled,
                        VerticalScrollMode = ScrollMode.Disabled,
                        Content = tagsPanel,
                    });
                }
                if (currentDraft.Membership != null)
                {
                    reminderCheck.Visibility = Visibility.Collapsed;
                    timePicker.Visibility = Visibility.Collapsed;
                    targetPanel.Children.Add(new TextBlock
                    {
                        Text = "成员可见 · 仅保存日期，不设提醒",
                        Style = Application.Current.Resources["CaptionTextBlockStyle"] as Style,
                        Foreground = Application.Current.Resources["TextFillColorSecondaryBrush"] as Brush,
                    });
                }
                var card = new Border
                {
                    CornerRadius = new CornerRadius(8),
                    Padding = new Thickness(10),
                    Background = Application.Current.Resources["CardBackgroundFillColorDefaultBrush"] as Brush,
                    BorderBrush = Application.Current.Resources["CardStrokeColorDefaultBrush"] as Brush,
                    BorderThickness = new Thickness(1),
                    Child = new StackPanel
                    {
                        Spacing = 8,
                        Children = { row1, targetPanel, row2 },
                    },
                };
                draftsListPanel.Children.Add(card);
            }
        }

        void RefreshUi()
        {
            if (!isAuthenticated)
            {
                titleText.Text = "智能添加";
                subtitleText.Text = "文字、语音（Win+H）或图片，自动拆分为待办";
                nonMemberBar.IsOpen = false;
                nonMemberBar.Visibility = Visibility.Collapsed;
                guestPanel.Visibility = Visibility.Visible;
                inputPanel.Visibility = Visibility.Collapsed;
                draftsPanel.Visibility = Visibility.Collapsed;
                footerHintText.Visibility = Visibility.Collapsed;
            }
            else if (drafts.Count == 0)
            {
                titleText.Text = "智能添加";
                subtitleText.Text = "文字、语音（Win+H）或图片，自动拆分为待办";
                guestPanel.Visibility = Visibility.Collapsed;
                inputPanel.Visibility = Visibility.Visible;
                draftsPanel.Visibility = Visibility.Collapsed;
                footerHintText.Visibility = Visibility.Visible;
                footerHintText.Text = attachedImage is not null
                    ? "图片已去除元数据，仅用于云端识别，不保存原图"
                    : "云端拆解，保存前可逐项核对";
                inputBox.PlaceholderText = attachedImage is not null
                    ? "补充说明（可选），如「只保留本周」…"
                    : "输入待办、Win+H 语音，或 Ctrl+V 粘贴图片…";
                pickImageLabel.Text = attachedImage is null ? "图片" : "换图";
                charCountText.Visibility = string.IsNullOrEmpty(inputBox.Text) ? Visibility.Collapsed : Visibility.Visible;

                var showNonMember = membershipState == MembershipState.NotMember;
                nonMemberBar.Visibility = showNonMember ? Visibility.Visible : Visibility.Collapsed;
                nonMemberBar.IsOpen = showNonMember;
                recheckBtn.IsEnabled = !isBusy;
                inputBox.IsEnabled = !isBusy;

                var imageEnabled = CloudImageEnabled();
                var processingImage = imageCoordinator.IsProcessing;
                pickImageBtn.IsEnabled = !isBusy && !processingImage && imageEnabled;
                pasteImageBtn.IsEnabled = !isBusy && !processingImage && imageEnabled;
                removeImageBtn.IsEnabled = !isBusy;
                imageProcessingRing.IsActive = processingImage;
                imageProcessingRow.Visibility = processingImage ? Visibility.Visible : Visibility.Collapsed;
                imageUnavailableHint.Visibility = !processingImage && cloudImageCapability is { Enabled: false }
                    ? Visibility.Visible
                    : Visibility.Collapsed;
                imagePreviewCard.Visibility = attachedImage is not null ? Visibility.Visible : Visibility.Collapsed;
                if (attachedImage is not null)
                {
                    previewNameText.Text = attachedImage.Name;
                    previewMetaText.Text = $"{attachedImage.Width} × {attachedImage.Height} · {Math.Max(1, attachedImage.SizeBytes / 1024)} KB";
                }

                examplesSection.Visibility = string.IsNullOrWhiteSpace(inputBox.Text) && attachedImage is null
                    ? Visibility.Visible
                    : Visibility.Collapsed;
            }
            else
            {
                titleText.Text = "核对待办";
                subtitleText.Text = "核对清单和标签后添加";
                nonMemberBar.IsOpen = false;
                nonMemberBar.Visibility = Visibility.Collapsed;
                guestPanel.Visibility = Visibility.Collapsed;
                inputPanel.Visibility = Visibility.Collapsed;
                draftsPanel.Visibility = Visibility.Visible;
                footerHintText.Visibility = Visibility.Visible;
                footerHintText.Text = "个人待办填写时间后将开启提醒";
                RebuildDraftCards();
            }

            busyRow.Visibility = isBusy ? Visibility.Visible : Visibility.Collapsed;
            busyRing.IsActive = isBusy;
            busyText.Text = drafts.Count == 0 ? "正在拆解…" : "正在添加…";
            UpdateActionButtons();
        }

        Task<MembershipState> StartPreflight(bool force)
        {
            if (!force && preflightTask is not null)
                return preflightTask;

            if (!isAuthenticated || expectedSubject is null)
            {
                membershipState = MembershipState.Unknown;
                cloudImageCapability = null;
                preflightTask = Task.FromResult(MembershipState.Unknown);
                return preflightTask;
            }

            var targetSubject = expectedSubject;
            membershipState = MembershipState.Checking;
            async Task<MembershipState> CheckAsync()
            {
                try
                {
                    var access = await app.ApiClient.GetEntitlementsAsync(
                        refresh: true,
                        expectedSubject: targetSubject,
                        cancellationToken: dialogCts.Token);
                    if (isClosed || dialogCts.IsCancellationRequested)
                        return MembershipState.Unknown;

                    var resolved = access.Tier == "member" && access.MembershipActive
                        ? MembershipState.Member
                        : string.Equals(access.MembershipStatus, "unavailable", StringComparison.Ordinal)
                            ? MembershipState.Unavailable
                            : MembershipState.NotMember;
                    cloudImageCapability = resolved == MembershipState.Member
                        ? access.SmartAddImage ?? new SmartAddImageCapability
                        {
                            Enabled = false,
                            MaxImageBytes = SmartAddImageOutputValidator.ClientMaxImageBytes,
                        }
                        : null;
                    if (cloudImageCapability?.Enabled != true && attachedImage is not null)
                        ClearAttachedImage();

                    membershipState = resolved;
                    RefreshUi();
                    return resolved;
                }
                catch (OperationCanceledException)
                {
                    return MembershipState.Unknown;
                }
                catch
                {
                    if (!isClosed)
                    {
                        membershipState = MembershipState.Unavailable;
                        cloudImageCapability = null;
                        preflightTask = null;
                        RefreshUi();
                    }
                    return MembershipState.Unavailable;
                }
            }

            preflightTask = CheckAsync();
            return preflightTask;
        }

        bool IsSessionStillValid()
        {
            var latest = app.Coordinator.AuthClient.CurrentSnapshot;
            return !isClosed && !dialogCts.IsCancellationRequested
                && expectedSubject is not null
                && string.Equals(app.Deployment.DeploymentKey, expectedDeploymentKey, StringComparison.Ordinal)
                && latest.Status == AuthSessionStatus.Authenticated
                && string.Equals(latest.Subject, expectedSubject, StringComparison.Ordinal);
        }

        async Task RunImageAcquisitionAsync(Func<long?, CancellationToken, Task<PreparedSmartAddImage?>> acquireAndPrepare)
        {
            if (isBusy || imageCoordinator.IsProcessing || !isAuthenticated || expectedSubject is null || !IsSessionStillValid())
                return;

            var ticket = imageCoordinator.BeginAcquisition(expectedSubject);
            SetError(null);
            RefreshUi();

            try
            {
                var resolvedMembership = membershipState switch
                {
                    MembershipState.Member when cloudImageCapability is not null => MembershipState.Member,
                    MembershipState.NotMember => MembershipState.NotMember,
                    _ => await (preflightTask ?? StartPreflight(force: true)),
                };
                if (!imageCoordinator.IsCurrent(ticket, CurrentSubject()) || !IsSessionStillValid())
                    return;

                if (resolvedMembership != MembershipState.Member)
                {
                    SetError(resolvedMembership == MembershipState.Unavailable
                        ? "暂时无法验证会员身份，请稍后重试"
                        : "智能添加仅限会员使用");
                    return;
                }
                if (cloudImageCapability?.Enabled != true)
                {
                    SetError("当前服务端暂未开启云端识图功能");
                    return;
                }

                var prepared = await acquireAndPrepare(cloudImageCapability?.MaxImageBytes, dialogCts.Token);
                if (prepared is null || isClosed || dialogCts.IsCancellationRequested || !imageCoordinator.IsCurrent(ticket, CurrentSubject()) || !IsSessionStillValid())
                    return;

                using var previewStream = new InMemoryRandomAccessStream();
                await previewStream.WriteAsync(prepared.PreviewBytes.AsBuffer());
                previewStream.Seek(0);
                var bitmap = new BitmapImage();
                await bitmap.SetSourceAsync(previewStream);

                if (isClosed || dialogCts.IsCancellationRequested || !imageCoordinator.IsCurrent(ticket, CurrentSubject()) || !IsSessionStillValid())
                    return;

                attachedImage = prepared;
                previewThumbImage.Source = bitmap;
            }
            catch (OperationCanceledException)
            {
            }
            catch (Exception ex)
            {
                if (imageCoordinator.IsCurrent(ticket, CurrentSubject()) && !isClosed)
                    SetError(string.IsNullOrWhiteSpace(ex.Message) ? "图片处理失败，请更换图片重试" : ex.Message);
            }
            finally
            {
                var stillCurrent = imageCoordinator.CompleteProcessing(ticket, CurrentSubject());
                if (stillCurrent && !isClosed)
                    RefreshUi();
            }
        }

        async Task HandleDataPackageImageAsync(DataPackageView dataView, string fallbackName)
        {
            await RunImageAcquisitionAsync(async (maxBytes, ct) =>
            {
                if (dataView.Contains(StandardDataFormats.Bitmap))
                {
                    var streamRef = await dataView.GetBitmapAsync();
                    if (streamRef is null)
                        throw new InvalidOperationException("无法读取剪贴板中的图片");
                    return await SmartAddImageHelper.PrepareFromStreamReferenceAsync(streamRef, fallbackName, maxBytes, ct);
                }

                if (dataView.Contains(StandardDataFormats.StorageItems))
                {
                    var items = await dataView.GetStorageItemsAsync();
                    var file = items
                        .OfType<StorageFile>()
                        .FirstOrDefault(item => SmartAddImageHelper.IsSupportedImageFileName(item.Name));
                    if (file is null)
                        throw new InvalidOperationException("未检测到受支持的图片文件（JPG / PNG / WebP 等）");
                    return await SmartAddImageHelper.PrepareFromFileAsync(file, maxBytes, ct);
                }

                throw new InvalidOperationException("未在剪贴板或拖放内容中发现可用图片");
            });
        }

        async Task<bool> RunRecognizeAsync()
        {
            if (isBusy || imageCoordinator.IsProcessing || !isAuthenticated || expectedSubject is null)
                return false;

            var rawText = inputBox.Text;
            var textSnapshot = rawText.Trim();
            var imageSnapshot = attachedImage?.DataUrl;

            if (rawText.Length > MaxInputLength)
            {
                SetError($"补充说明不能超过 {MaxInputLength} 个字符");
                return false;
            }
            if (imageSnapshot is null && string.IsNullOrEmpty(textSnapshot))
            {
                SetError($"请输入 1 到 {MaxInputLength} 个字符或添加一张图片");
                return false;
            }

            isBusy = true;
            totalSavedCount = 0;
            SetError(null);
            RefreshUi();
            try
            {
                var resolvedMembership = membershipState switch
                {
                    MembershipState.Member when imageSnapshot is null || cloudImageCapability is not null => MembershipState.Member,
                    MembershipState.NotMember => MembershipState.NotMember,
                    _ => await (preflightTask ?? StartPreflight(force: true)),
                };
                if (!IsSessionStillValid())
                    return false;

                if (resolvedMembership != MembershipState.Member)
                {
                    SetError(resolvedMembership == MembershipState.Unavailable
                        ? "暂时无法验证会员身份，请稍后重试"
                        : "智能添加仅限会员使用");
                    return false;
                }

                if (imageSnapshot is not null && cloudImageCapability?.Enabled != true)
                {
                    SetError("当前服务端暂未开启云端识图功能");
                    return false;
                }

                var todayKey = TodoJson.FormatDateKey(viewModel.Today);
                var requestId = Guid.NewGuid().ToString("D").ToLowerInvariant();
                var result = await app.ApiClient.SmartAddAsync(
                    text: string.IsNullOrEmpty(textSnapshot) ? null : textSnapshot,
                    imageDataUrl: imageSnapshot,
                    today: todayKey,
                    requestId: requestId,
                    expectedSubject: expectedSubject,
                    cancellationToken: dialogCts.Token);

                if (!IsSessionStillValid())
                    return false;

                draftsFromDirectAdd = false;
                drafts = result.Select(t => Route(new MutableDraft
                {
                    Id = t.Id,
                    Title = t.Title,
                    Date = t.Date,
                    Time = t.Time,
                    Important = t.Important,
                })).ToList();
                return true;
            }
            catch (OperationCanceledException)
            {
                return false;
            }
            catch (Exception ex)
            {
                SetError(string.IsNullOrWhiteSpace(ex.Message) ? "识别失败，请稍后重试" : ex.Message);
                if (ex is TodoApiException { StatusCode: 402, Code: "ai_points_insufficient" } &&
                    app.Deployment == YunTodo.Core.Config.TodoDeploymentConfig.Official)
                    errorBar.ActionButton = usageButton;
                return false;
            }
            finally
            {
                isBusy = false;
                if (!isClosed)
                    RefreshUi();
            }
        }

        async Task<bool> RunSaveAsync()
        {
            if (isBusy || drafts.Count == 0 || expectedSubject is null || !IsSessionStillValid())
                return false;

            var immutableDrafts = drafts.Select(d => d.ToImmutable()).ToList();
            if (immutableDrafts.Any(d => !SmartAddDraftValidator.IsValid(d)))
            {
                SetError("请确保每条待办标题非空且不超过 200 个字符");
                return false;
            }

            isBusy = true;
            SetError(null);
            RefreshUi();
            try
            {
                var result = await viewModel.SaveSmartAddTasksAsync(
                    immutableDrafts,
                    expectedSubject,
                    dialogCts.Token,
                    saveSharedTaskAsync);
                if (result.SavedCount > 0)
                {
                    totalSavedCount += result.SavedCount;
                    var removeCount = Math.Min(result.SavedCount, drafts.Count);
                    if (removeCount > 0)
                        drafts.RemoveRange(0, removeCount);
                }
                if (!IsSessionStillValid())
                    return false;

                if (drafts.Count > 0)
                {
                    if (immutableDrafts.Take(result.SavedCount).Any(d => d.Membership is null))
                        _ = viewModel.SyncNowAsync();
                    var detail = string.IsNullOrWhiteSpace(result.ErrorMessage) ? "保存失败，请重试" : result.ErrorMessage;
                    SetError(SmartAddRouting.FormatPartialSaveError(result.SavedCount, drafts.Count, detail));
                    return false;
                }

                var finalSavedCount = totalSavedCount;
                totalSavedCount = 0;
                _ = viewModel.SyncNowAsync();
                viewModel.StatusBannerMessage = result.RefreshFailed
                    ? $"已添加 {finalSavedCount} 条待办（列表稍后同步）"
                    : $"已添加 {finalSavedCount} 条待办";
                onSaved?.Invoke();
                return true;
            }
            catch (OperationCanceledException)
            {
                return false;
            }
            catch (Exception ex)
            {
                if (IsSessionStillValid())
                    SetError(string.IsNullOrWhiteSpace(ex.Message) ? "保存失败，请重试" : ex.Message);
                return false;
            }
            finally
            {
                isBusy = false;
                if (!isClosed)
                    RefreshUi();
            }
        }

        inputBox.TextChanged += (_, _) =>
        {
            charCountText.Text = $"{inputBox.Text.Length} / {MaxInputLength}";
            charCountText.Visibility = string.IsNullOrEmpty(inputBox.Text) ? Visibility.Collapsed : Visibility.Visible;
            examplesSection.Visibility = string.IsNullOrWhiteSpace(inputBox.Text) && attachedImage is null
                ? Visibility.Visible
                : Visibility.Collapsed;
            SetError(null);
            UpdateActionButtons();
        };

        pickImageBtn.Click += async (_, _) =>
        {
            if (isBusy || imageCoordinator.IsProcessing || !CloudImageEnabled())
                return;

            await RunImageAcquisitionAsync(async (maxBytes, ct) =>
            {
                var picker = new FileOpenPicker
                {
                    SuggestedStartLocation = PickerLocationId.PicturesLibrary,
                };
                picker.FileTypeFilter.Add(".png");
                picker.FileTypeFilter.Add(".jpg");
                picker.FileTypeFilter.Add(".jpeg");
                picker.FileTypeFilter.Add(".webp");
                picker.FileTypeFilter.Add(".bmp");
                InitializeWithWindow.Initialize(picker, windowHandle);

                var file = await picker.PickSingleFileAsync();
                if (file is null || ct.IsCancellationRequested)
                    return null;

                return await SmartAddImageHelper.PrepareFromFileAsync(file, maxBytes, ct);
            });
        };

        pasteImageBtn.Click += async (_, _) =>
        {
            if (isBusy || imageCoordinator.IsProcessing)
                return;
            try
            {
                var content = Clipboard.GetContent();
                await HandleDataPackageImageAsync(content, "剪贴板图片");
            }
            catch
            {
                SetError("无法访问系统剪贴板");
            }
        };

        removeImageBtn.Click += (_, _) =>
        {
            if (isBusy)
                return;
            ClearAttachedImage();
            SetError(null);
            RefreshUi();
        };

        inputPanel.DragOver += (_, args) =>
        {
            if (!isBusy
                && !imageCoordinator.IsProcessing
                && CloudImageEnabled()
                && (args.DataView.Contains(StandardDataFormats.Bitmap)
                    || args.DataView.Contains(StandardDataFormats.StorageItems)))
            {
                args.AcceptedOperation = DataPackageOperation.Copy;
            }
            else
            {
                args.AcceptedOperation = DataPackageOperation.None;
            }
        };

        inputPanel.Drop += async (_, args) =>
        {
            if (isBusy || imageCoordinator.IsProcessing)
                return;
            var deferral = args.GetDeferral();
            try
            {
                await HandleDataPackageImageAsync(args.DataView, "拖入图片");
            }
            finally
            {
                deferral.Complete();
            }
        };

        var submitAccelerator = new KeyboardAccelerator
        {
            Key = VirtualKey.Enter,
            Modifiers = VirtualKeyModifiers.Control,
        };
        submitAccelerator.Invoked += async (_, args) =>
        {
            args.Handled = true;
            if (!isAuthenticated || drafts.Count > 0 || isBusy || imageCoordinator.IsProcessing || membershipState == MembershipState.NotMember)
                return;
            if (inputBox.Text.Length > MaxInputLength)
                return;
            if (string.IsNullOrWhiteSpace(inputBox.Text) && (attachedImage is null || !CloudImageEnabled()))
                return;
            try
            {
                await RunRecognizeAsync();
            }
            catch
            {
                // RunRecognizeAsync captures and surfaces errors via SetError.
            }
        };
        inputBox.KeyboardAccelerators.Add(submitAccelerator);

        var pasteAccelerator = new KeyboardAccelerator
        {
            Key = VirtualKey.V,
            Modifiers = VirtualKeyModifiers.Control,
        };
        pasteAccelerator.Invoked += async (_, args) =>
        {
            if (isBusy || imageCoordinator.IsProcessing || drafts.Count > 0)
                return;
            DataPackageView content;
            try
            {
                content = Clipboard.GetContent();
            }
            catch
            {
                return;
            }
            // Only intercept image clipboard payloads; keep ordinary text paste untouched.
            if (content.Contains(StandardDataFormats.Bitmap)
                || (content.Contains(StandardDataFormats.StorageItems) && !content.Contains(StandardDataFormats.Text)))
            {
                args.Handled = true;
                try
                {
                    await HandleDataPackageImageAsync(content, "剪贴板图片");
                }
                catch
                {
                    // Errors surfaced via SetError inside HandleDataPackageImageAsync.
                }
            }
        };
        inputBox.KeyboardAccelerators.Add(pasteAccelerator);

        recheckBtn.Click += (_, _) =>
        {
            if (isBusy)
                return;
            SetError(null);
            _ = StartPreflight(force: true);
            RefreshUi();
        };

        addBlankBtn.Click += (_, _) =>
        {
            if (isBusy || drafts.Count >= 20)
                return;
            drafts.Add(Route(new MutableDraft()));
            SetError(null);
            RefreshUi();
        };

        dialog.PrimaryButtonClick += async (_, args) =>
        {
            if (isBusy)
            {
                args.Cancel = true;
                return;
            }

            if (!isAuthenticated)
                return;

            if (drafts.Count == 0)
            {
                args.Cancel = true;
                var recognizeDeferral = args.GetDeferral();
                try
                {
                    await RunRecognizeAsync();
                }
                finally
                {
                    recognizeDeferral.Complete();
                }
                return;
            }

            var saveDeferral = args.GetDeferral();
            try
            {
                var ok = await RunSaveAsync();
                if (!ok)
                    args.Cancel = true;
            }
            finally
            {
                saveDeferral.Complete();
            }
        };

        dialog.SecondaryButtonClick += (_, args) =>
        {
            if (isBusy)
            {
                args.Cancel = true;
                return;
            }
            if (drafts.Count == 0)
            {
                args.Cancel = true;
                if (!isAuthenticated || imageCoordinator.IsProcessing || attachedImage is not null || inputBox.Text.Length > MaxInputLength)
                    return;

                var parsed = SmartAddRouting.ParseDirectDraftTitles(inputBox.Text);
                switch (parsed)
                {
                    case DirectDraftParseResult.Failure failure:
                        SetError(failure.ErrorMessage);
                        return;
                    case DirectDraftParseResult.Success success:
                        drafts = success.Titles.Select(title => Route(new MutableDraft { Title = title })).ToList();
                        totalSavedCount = 0;
                        draftsFromDirectAdd = true;
                        SetError(null);
                        RefreshUi();
                        return;
                }
            }
            if (drafts.Count > 0)
            {
                args.Cancel = true;
                drafts.Clear();
                draftsFromDirectAdd = false;
                totalSavedCount = 0;
                SetError(null);
                RefreshUi();
            }
        };

        dialog.Closing += (_, args) =>
        {
            if (isBusy)
                args.Cancel = true;
        };

        void HandleAuthChanged(object? sender, AuthSnapshot next)
        {
            if (isClosed)
                return;

            var deploymentMismatch = !string.Equals(app.Deployment.DeploymentKey, expectedDeploymentKey, StringComparison.Ordinal);
            var subjectChanged = expectedSubject is not null
                && (next.Status != AuthSessionStatus.Authenticated
                    || !string.Equals(next.Subject, expectedSubject, StringComparison.Ordinal));
            if (deploymentMismatch || subjectChanged)
            {
                // Invalidate the batch before the UI queue runs, including sign-out followed by same-account login.
                try { dialogCts.Cancel(); }
                catch (ObjectDisposedException) { return; }
                dispatcherQueue.TryEnqueue(() =>
                {
                    if (isClosed)
                        return;
                    isBusy = false;
                    cloudImageCapability = null;
                    ClearAttachedImage();
                    dialog.Hide();
                });
            }
        }

        app.Coordinator.AuthClient.SnapshotChanged += HandleAuthChanged;
        try
        {
            RefreshUi();
            if (isAuthenticated)
                _ = StartPreflight(force: true);

            var dialogResult = await dialog.ShowAsync();
            if (showUsage && expectedSubject != null && ReferenceEquals(app.Coordinator.AuthClient.CurrentSnapshot, initialAuth))
                await AccountUsageDialog.ShowAsync(app, xamlRoot, expectedSubject);
            if (!isAuthenticated && dialogResult == ContentDialogResult.Primary)
                await onRequestSignIn();
        }
        finally
        {
            isClosed = true;
            ClearAttachedImage();
            cloudImageCapability = null;
            app.Coordinator.AuthClient.SnapshotChanged -= HandleAuthChanged;
            dialogCts.Cancel();
        }
    }
}
