using System.Globalization;
using Microsoft.UI;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Media;
using Windows.Foundation;
using Windows.UI;
using YunTodo.Core.Models;
using YunTodo.Core.SharedLists;
using YunTodo.Core.ViewModels;

namespace YunTodo.App.UI;

public sealed record ViewThemeSpec(
    Color AccentColor,
    Brush AccentBrush,
    Brush CanvasGradientBrush,
    Brush IconBadgeBackgroundBrush,
    Brush SoftTintBrush,
    Brush ActiveNavBackgroundBrush,
    string IconGlyph,
    string Subtitle,
    string EmptyTitle,
    string EmptyDescription
);

public sealed record TagBadgeViewModel(
    string Label,
    Brush DotBrush,
    Brush BackgroundBrush,
    Brush ForegroundBrush
);

public sealed record SecondaryStatusBadgeViewModel(
    string Label,
    string Glyph,
    Brush BackgroundBrush,
    Brush ForegroundBrush
);

public static class TodoViewTheme
{
    [ThreadStatic]
    private static Dictionary<uint, SolidColorBrush>? s_brushCache;

    [ThreadStatic]
    private static Dictionary<(uint Color, bool IsDark, bool IsWidget), LinearGradientBrush>? s_gradientCache;

    [ThreadStatic]
    private static Dictionary<(string Label, bool IsDark), TagBadgeViewModel>? s_tagBadgeCache;

    [ThreadStatic]
    private static TagBadgeViewModel? s_emptyTagBadge;

    [ThreadStatic]
    private static Dictionary<(TodoStatus Status, bool IsDark), SecondaryStatusBadgeViewModel>? s_statusBadgeCache;

    [ThreadStatic]
    private static SecondaryStatusBadgeViewModel? s_emptySecondaryStatusBadge;

    public static Brush TransparentBrush => Brush(Colors.Transparent);
    public static Brush WhiteBrush => Brush(Colors.White);

    public static TagBadgeViewModel EmptyTagBadge =>
        s_emptyTagBadge ??= new TagBadgeViewModel("", TransparentBrush, TransparentBrush, TransparentBrush);

    public static SecondaryStatusBadgeViewModel EmptySecondaryStatusBadge =>
        s_emptySecondaryStatusBadge ??= new SecondaryStatusBadgeViewModel("", "", TransparentBrush, TransparentBrush);

    private static readonly (Color Light, Color Dark)[] CustomListPalette =
    [
        (FromRgb(37, 99, 235), FromRgb(96, 165, 250)),     // Blue
        (FromRgb(13, 148, 136), FromRgb(45, 212, 191)),    // Teal
        (FromRgb(79, 70, 229), FromRgb(129, 140, 248)),    // Indigo
        (FromRgb(219, 39, 119), FromRgb(244, 114, 182)),   // Rose
        (FromRgb(217, 119, 6), FromRgb(251, 191, 36)),     // Amber
        (FromRgb(22, 163, 74), FromRgb(74, 222, 128)),     // Emerald
    ];

    private static readonly (Color Light, Color Dark)[] TagPalette =
    [
        (FromRgb(225, 29, 72), FromRgb(251, 113, 133)),    // 0: Red
        (FromRgb(234, 88, 12), FromRgb(251, 146, 60)),     // 1: Orange
        (FromRgb(202, 138, 4), FromRgb(250, 204, 21)),     // 2: Amber
        (FromRgb(22, 163, 74), FromRgb(74, 222, 128)),     // 3: Green
        (FromRgb(37, 99, 235), FromRgb(96, 165, 250)),     // 4: Blue
        (FromRgb(124, 58, 237), FromRgb(167, 139, 250)),   // 5: Purple
    ];

    public static Color FromRgb(byte r, byte g, byte b, byte a = 255) =>
        Color.FromArgb(a, r, g, b);

    public static Color WithAlpha(Color c, byte alpha) =>
        Color.FromArgb(alpha, c.R, c.G, c.B);

    public static SolidColorBrush Brush(Color c)
    {
        var key = PackColorKey(c);
        var cache = s_brushCache ??= new Dictionary<uint, SolidColorBrush>(64);
        if (cache.TryGetValue(key, out var existing))
            return existing;

        var created = new SolidColorBrush(c);
        cache[key] = created;
        return created;
    }

    private static uint PackColorKey(Color c) =>
        ((uint)c.A << 24) | ((uint)c.R << 16) | ((uint)c.G << 8) | c.B;

    public static Color GetSmartFilterColor(TodoSmartFilter filter, bool isDark) => filter switch
    {
        TodoSmartFilter.MyDay => isDark ? FromRgb(251, 191, 36) : FromRgb(200, 109, 0),
        TodoSmartFilter.Important => isDark ? FromRgb(244, 114, 141) : FromRgb(196, 49, 75),
        TodoSmartFilter.Planned => isDark ? FromRgb(45, 212, 191) : FromRgb(14, 124, 123),
        TodoSmartFilter.All => isDark ? FromRgb(159, 162, 255) : FromRgb(91, 95, 199),
        TodoSmartFilter.Inbox => isDark ? FromRgb(76, 194, 255) : FromRgb(0, 120, 212),
        _ => isDark ? FromRgb(76, 194, 255) : FromRgb(0, 120, 212),
    };

    public static string GetSmartFilterGlyph(TodoSmartFilter filter) => filter switch
    {
        TodoSmartFilter.MyDay => "\uE706",
        TodoSmartFilter.Important => "\uE734",
        TodoSmartFilter.Planned => "\uE787",
        TodoSmartFilter.All => "\uE71D",
        TodoSmartFilter.Inbox => "\uE80F",
        TodoSmartFilter.Tag => "\uE8EC",
        _ => "\uE8FD",
    };

    public static Color GetCustomListColor(string? listId, bool isDark)
    {
        var key = (listId ?? "").Trim().ToLowerInvariant();
        uint hash = 0;
        foreach (var ch in key)
            hash = unchecked(hash * 31u + ch);
        var pair = CustomListPalette[(int)(hash % (uint)CustomListPalette.Length)];
        return isDark ? pair.Dark : pair.Light;
    }

    private static readonly Dictionary<string, int> TagColors = new();
    private static string? tagColorScope;

    public static void ActivateTagColors(string scope)
    {
        if (tagColorScope == scope) return;
        tagColorScope = scope;
        TagColors.Clear();
        s_tagBadgeCache?.Clear();
    }

    private static string TagColorKey(string key) =>
        "tagColor.v1." + Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(
            System.Text.Encoding.UTF8.GetBytes($"{tagColorScope}\0{key}")));

    public static int SelectedTagColor(string tag)
    {
        if (tagColorScope is null) return -1;
        var key = TodoTagHelper.TagKey(tag);
        if (TagColors.TryGetValue(key, out var index)) return index;
#if YUNTODO_UNPACKAGED
        using var settings = Microsoft.Win32.Registry.CurrentUser.OpenSubKey(@"Software\YunLeFun\YunTodo\TagColors");
        var saved = settings?.GetValue(TagColorKey(key));
#else
        Windows.Storage.ApplicationData.Current.LocalSettings.Values.TryGetValue(TagColorKey(key), out var saved);
#endif
        return TagColors[key] = saved is int value && value >= 0 && value < TagPalette.Length ? value : -1;
    }

    public static void SetTagColor(string tag, int index)
    {
        var key = TodoTagHelper.TagKey(tag);
#if YUNTODO_UNPACKAGED
        using var settings = Microsoft.Win32.Registry.CurrentUser.CreateSubKey(@"Software\YunLeFun\YunTodo\TagColors");
        if (index < 0) settings.DeleteValue(TagColorKey(key), throwOnMissingValue: false);
        else settings.SetValue(TagColorKey(key), index);
#else
        var settings = Windows.Storage.ApplicationData.Current.LocalSettings.Values;
        if (index < 0) settings.Remove(TagColorKey(key));
        else settings[TagColorKey(key)] = index;
#endif
        TagColors[key] = index;
        if (s_tagBadgeCache is { } badges)
        {
            // Labels preserve capitalization, but both themes share the same preference.
            foreach (var entry in badges.Keys.Where(k => string.Equals(k.Label, tag, StringComparison.OrdinalIgnoreCase)).ToArray())
                badges.Remove(entry);
        }
    }

    public static Color GetTagColor(string tagName, bool isDark)
    {
        var idx = SelectedTagColor(tagName);
        if (idx < 0) idx = TodoTagHelper.ColorIndex(tagName);
        var pair = TagPalette[idx % TagPalette.Length];
        return isDark ? pair.Dark : pair.Light;
    }

    public static Color GetSharedListColor(bool isDark) =>
        isDark ? FromRgb(34, 211, 238) : FromRgb(8, 145, 178);

    public static Color OverdueColor(bool isDark) =>
        isDark ? FromRgb(248, 113, 113) : FromRgb(220, 38, 38);

    public static Brush OverdueBrush(bool isDark) => Brush(OverdueColor(isDark));

    public static Color TodayColor(bool isDark) =>
        isDark ? FromRgb(76, 194, 255) : FromRgb(0, 120, 212);

    public static Brush TodayBrush(bool isDark) => Brush(TodayColor(isDark));

    public static Brush MyDayBadgeBrush(bool isDark) =>
        Brush(isDark ? FromRgb(251, 191, 36) : FromRgb(200, 109, 0));

    public static Brush ImportantStarBrush(bool isDark) =>
        Brush(isDark ? FromRgb(244, 114, 141) : FromRgb(196, 49, 75));

    public static Brush FolderIconBrush(bool isDark) =>
        Brush(isDark ? FromRgb(251, 191, 36) : FromRgb(217, 119, 6));

    public static Brush MutedBrush(bool isDark)
    {
        if (Application.Current.Resources.TryGetValue("TextFillColorSecondaryBrush", out var obj) && obj is Brush brush)
            return brush;
        return Brush(isDark ? FromRgb(161, 161, 170) : FromRgb(96, 96, 102));
    }

    public static Brush CardStrokeBrush(bool isDark)
    {
        if (Application.Current.Resources.TryGetValue("CardStrokeColorDefaultBrush", out var obj) && obj is Brush brush)
            return brush;
        return Brush(isDark ? FromRgb(60, 60, 64) : FromRgb(226, 228, 233));
    }

    public static Brush CheckCircleBorderIdleBrush(bool isDark) =>
        Brush(isDark ? FromRgb(148, 152, 160) : FromRgb(138, 142, 150));

    public static SecondaryStatusBadgeViewModel? BuildSecondaryStatusBadge(TodoStatus status, bool isDark)
    {
        var label = TodoStatusPresentation.GetSecondaryBadgeLabel(status);
        if (label is null)
            return null;

        var cache = s_statusBadgeCache ??= new Dictionary<(TodoStatus Status, bool IsDark), SecondaryStatusBadgeViewModel>(6);
        if (cache.TryGetValue((status, isDark), out var existing))
            return existing;

        var (glyph, fg, bg) = status switch
        {
            TodoStatus.InProgress => (
                "\uE768",
                isDark ? FromRgb(147, 197, 253) : FromRgb(29, 78, 216),
                isDark ? WithAlpha(FromRgb(96, 165, 250), 38) : WithAlpha(FromRgb(37, 99, 235), 24)),
            TodoStatus.WaitingOnOthers => (
                "\uE823",
                isDark ? FromRgb(252, 211, 77) : FromRgb(180, 83, 9),
                isDark ? WithAlpha(FromRgb(251, 191, 36), 38) : WithAlpha(FromRgb(245, 158, 11), 28)),
            TodoStatus.Deferred => (
                "\uE769",
                isDark ? FromRgb(203, 213, 225) : FromRgb(71, 85, 105),
                isDark ? WithAlpha(FromRgb(148, 163, 184), 38) : WithAlpha(FromRgb(100, 116, 139), 24)),
            _ => ("", Colors.Transparent, Colors.Transparent),
        };
        var created = new SecondaryStatusBadgeViewModel(label, glyph, Brush(bg), Brush(fg));
        cache[(status, isDark)] = created;
        return created;
    }

    public static IReadOnlyList<TagBadgeViewModel> BuildTagBadges(
        IEnumerable<string>? tags,
        bool isDark,
        int maxCount = 3)
    {
        var clean = TodoTagHelper.ReadTaskTags(tags);
        if (clean.Count == 0)
            return [];

        var cache = s_tagBadgeCache ??= new Dictionary<(string Label, bool IsDark), TagBadgeViewModel>(64);
        if (cache.Count > 512)
            cache.Clear();

        var result = new List<TagBadgeViewModel>(Math.Min(maxCount, clean.Count));
        foreach (var tag in clean.Take(maxCount))
        {
            if (!cache.TryGetValue((tag, isDark), out var badge))
            {
                var color = GetTagColor(tag, isDark);
                badge = new TagBadgeViewModel(
                    Label: $"#{tag}",
                    DotBrush: Brush(color),
                    BackgroundBrush: Brush(WithAlpha(color, isDark ? (byte)36 : (byte)22)),
                    ForegroundBrush: Brush(color));
                cache[(tag, isDark)] = badge;
            }
            result.Add(badge);
        }
        return result;
    }

    public static ViewThemeSpec ResolvePersonalTheme(
        TodoWorkspaceViewModel viewModel,
        DateOnly today,
        bool isDark)
    {
        var activeCount = viewModel.ActiveTasks.Count;
        var filter = viewModel.CurrentFilter;

        if (filter == TodoSmartFilter.CustomList)
        {
            var listId = viewModel.SelectedListId ?? "";
            var list = viewModel.CustomLists.FirstOrDefault(l => string.Equals(l.Id, listId, StringComparison.OrdinalIgnoreCase));
            var accent = GetCustomListColor(listId, isDark);
            var groupName = list?.Group?.Name?.Trim();
            var subtitle = !string.IsNullOrEmpty(groupName)
                ? $"分组：{groupName} · {activeCount} 项待办"
                : (activeCount > 0 ? $"{activeCount} 项待办" : "自定义个人清单");

            return BuildSpec(
                accent,
                "\uE8FD",
                subtitle,
                "这个清单还是空的",
                "在上方输入标题并按 Enter 添加第一条待办",
                isDark);
        }

        if (filter == TodoSmartFilter.Tag)
        {
            var tagName = viewModel.SelectedTagFilter ?? "";
            var accent = GetTagColor(tagName, isDark);
            var subtitle = activeCount > 0 ? $"标签筛选 · {activeCount} 项未完成" : "按标签聚合待办";
            return BuildSpec(
                accent,
                "\uE8EC",
                subtitle,
                $"#{tagName} 下暂无待办",
                "在上方快速添加任务，系统会自动附上此标签",
                isDark);
        }

        var smartAccent = GetSmartFilterColor(filter, isDark);
        var glyph = GetSmartFilterGlyph(filter);
        return filter switch
        {
            TodoSmartFilter.MyDay => BuildSpec(
                smartAccent,
                glyph,
                today.ToDateTime(TimeOnly.MinValue).ToString("yyyy年M月d日 · dddd", CultureInfo.GetCultureInfo("zh-CN")),
                "今天还没有安排任务",
                "在上方写下今日计划，或点击右上角「建议」挑选待办",
                isDark),
            TodoSmartFilter.Important => BuildSpec(
                smartAccent,
                glyph,
                activeCount > 0 ? $"{activeCount} 项星标重要待办" : "聚焦高优先级事项",
                "暂无星标重要待办",
                "点击任意待办右侧星标，或在此直接创建高优先级事项",
                isDark),
            TodoSmartFilter.Planned => BuildSpec(
                smartAccent,
                glyph,
                viewModel.OverdueCount > 0
                    ? $"{activeCount} 项日程 · {viewModel.OverdueCount} 项已逾期"
                    : (activeCount > 0 ? $"{activeCount} 项已安排截止日期" : "按截止日期追踪日程安排"),
                "还没有安排截止日期的任务",
                "为待办设置今天、明天或具体日期，日程将在此集中呈现",
                isDark),
            TodoSmartFilter.All => BuildSpec(
                smartAccent,
                glyph,
                activeCount > 0 ? $"共 {activeCount} 项未完成待办" : "当前工作区所有待办",
                "所有待办都已妥当",
                "按 Ctrl+N 快速记录新的想法与任务",
                isDark),
            _ => BuildSpec(
                smartAccent,
                "\uE80F",
                activeCount > 0 ? $"{activeCount} 项未归类待办" : "默认任务收集箱",
                "收件箱已经清空",
                "在这里快速记下待办，稍后随时整理到自定义清单",
                isDark),
        };
    }

    public static ViewThemeSpec ResolveSharedTheme(SharedListSnapshot snapshot, bool isDark)
    {
        var accent = GetSharedListColor(isDark);
        var roleDisplay = snapshot.List.IsOwner ? "创建者" : "协作者";
        var subtitle = $"{roleDisplay} · {snapshot.Members.Count} 位成员协作中";
        return BuildSpec(
            accent,
            "\uE716",
            subtitle,
            "共享清单暂无待办",
            "在上方添加任务，所有协作成员将实时同步",
            isDark);
    }

    public static ViewThemeSpec ResolveSharedPlaceholderTheme(string subtitle, bool isDark) =>
        BuildSpec(
            GetSharedListColor(isDark),
            "\uE716",
            subtitle,
            "正在加载共享清单...",
            "请稍候",
            isDark);

    private static ViewThemeSpec BuildSpec(
        Color accent,
        string glyph,
        string subtitle,
        string emptyTitle,
        string emptyDesc,
        bool isDark) =>
        new(
            AccentColor: accent,
            AccentBrush: Brush(accent),
            CanvasGradientBrush: CreateCanvasGradient(accent, isDark),
            IconBadgeBackgroundBrush: Brush(WithAlpha(accent, isDark ? (byte)48 : (byte)34)),
            SoftTintBrush: Brush(WithAlpha(accent, isDark ? (byte)36 : (byte)22)),
            ActiveNavBackgroundBrush: Brush(WithAlpha(accent, isDark ? (byte)38 : (byte)24)),
            IconGlyph: glyph,
            Subtitle: subtitle,
            EmptyTitle: emptyTitle,
            EmptyDescription: emptyDesc);

    public static LinearGradientBrush GetWidgetCanvasGradient(Color accent, bool isDark)
    {
        var cache = s_gradientCache ??= new Dictionary<(uint Color, bool IsDark, bool IsWidget), LinearGradientBrush>(32);
        var key = (PackColorKey(accent), isDark, IsWidget: true);
        if (cache.TryGetValue(key, out var existing))
            return existing;

        var gradient = new LinearGradientBrush
        {
            StartPoint = new Point(0, 0),
            EndPoint = new Point(0, 1),
        };
        gradient.GradientStops.Add(new GradientStop
        {
            Color = WithAlpha(accent, isDark ? (byte)42 : (byte)28),
            Offset = 0.0,
        });
        gradient.GradientStops.Add(new GradientStop
        {
            Color = Color.FromArgb(0, accent.R, accent.G, accent.B),
            Offset = 0.65,
        });
        cache[key] = gradient;
        return gradient;
    }

    private static LinearGradientBrush CreateCanvasGradient(Color accent, bool isDark)
    {
        var cache = s_gradientCache ??= new Dictionary<(uint Color, bool IsDark, bool IsWidget), LinearGradientBrush>(32);
        var key = (PackColorKey(accent), isDark, IsWidget: false);
        if (cache.TryGetValue(key, out var existing))
            return existing;

        var gradient = new LinearGradientBrush
        {
            StartPoint = new Point(0, 0),
            EndPoint = new Point(0, 1),
        };
        gradient.GradientStops.Add(new GradientStop
        {
            Color = WithAlpha(accent, isDark ? (byte)38 : (byte)26),
            Offset = 0.0,
        });
        gradient.GradientStops.Add(new GradientStop
        {
            Color = WithAlpha(accent, isDark ? (byte)16 : (byte)10),
            Offset = 0.38,
        });
        gradient.GradientStops.Add(new GradientStop
        {
            Color = Color.FromArgb(0, accent.R, accent.G, accent.B),
            Offset = 1.0,
        });
        cache[key] = gradient;
        return gradient;
    }
}
