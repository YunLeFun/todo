using System.ComponentModel;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Media;
using YunTodo.Core.Models;
using YunTodo.Core.Repository;
using YunTodo.Core.SharedLists;
using YunTodo.Core.ViewModels;

namespace YunTodo.App.UI;

public sealed class TaskRowViewModel : INotifyPropertyChanged
{
    private bool _isSelected;
    private bool _isMultiSelectMode;
    private bool _isMultiSelected;
    private Brush _cardBorderBrush = null!;

    public event PropertyChangedEventHandler? PropertyChanged;

    public required string TaskId { get; init; }
    public required string Title { get; init; }
    public bool IsCompleted { get; init; }
    public bool IsImportant { get; init; }
    public bool IsSelected
    {
        get => _isSelected;
        init => _isSelected = value;
    }
    public bool IsMultiSelectMode
    {
        get => _isMultiSelectMode;
        init => _isMultiSelectMode = value;
    }
    public bool IsMultiSelected
    {
        get => _isMultiSelected;
        init => _isMultiSelected = value;
    }
    public Visibility MultiSelectVisibility => _isMultiSelectMode ? Visibility.Visible : Visibility.Collapsed;
    public Visibility CheckButtonVisibility => _isMultiSelectMode ? Visibility.Collapsed : Visibility.Visible;
    public Visibility StarButtonVisibility => _isMultiSelectMode ? Visibility.Collapsed : Visibility.Visible;
    public string MultiSelectGlyph => _isMultiSelected ? "\uE73E" : "";
    public Brush MultiSelectBackground { get; set; } = TodoViewTheme.TransparentBrush;
    public Brush MultiSelectBorderBrush { get; set; } = TodoViewTheme.TransparentBrush;
    public TodoTaskItem? PersonalTask { get; init; }
    public SharedTaskRecord? SharedTask { get; init; }

    public required Brush CheckCircleBackground { get; init; }
    public required Brush CheckCircleBorderBrush { get; init; }
    public Visibility CheckGlyphVisibility { get; init; }

    public required string StarGlyph { get; init; }
    public required Brush StarForeground { get; init; }

    public Visibility MetadataRowVisibility { get; init; }
    public SecondaryStatusBadgeViewModel StatusBadge { get; init; } = TodoViewTheme.EmptySecondaryStatusBadge;
    public Visibility StatusBadgeVisibility { get; init; } = Visibility.Collapsed;
    public string ListLabel { get; init; } = "";
    public Visibility ListVisibility { get; init; } = Visibility.Collapsed;
    public Visibility MyDayVisibility { get; init; } = Visibility.Collapsed;
    public required Brush MyDayForeground { get; init; }

    public string DueDateLabel { get; init; } = "";
    public Visibility DueDateVisibility { get; init; } = Visibility.Collapsed;
    public required Brush DueDateForeground { get; init; }

    public Visibility ReminderVisibility { get; init; } = Visibility.Collapsed;
    public string ReminderCountLabel { get; init; } = "";
    public Visibility ReminderCountVisibility { get; init; } = Visibility.Collapsed;
    public string ReminderToolTip { get; init; } = "已设置提醒";
    public Visibility RecurrenceVisibility { get; init; } = Visibility.Collapsed;

    public string ChecklistLabel { get; init; } = "";
    public Visibility ChecklistVisibility { get; init; } = Visibility.Collapsed;

    public string AttachmentsLabel { get; init; } = "";
    public Visibility AttachmentsVisibility { get; init; } = Visibility.Collapsed;

    public Visibility NoteVisibility { get; init; } = Visibility.Collapsed;

    public string AssigneeLabel { get; init; } = "";
    public Visibility AssigneeVisibility { get; init; } = Visibility.Collapsed;

    public IReadOnlyList<TagBadgeViewModel> TagBadges { get; init; } = [];
    public Visibility TagsVisibility { get; init; } = Visibility.Collapsed;
    public TagBadgeViewModel TagBadge0 { get; init; } = TodoViewTheme.EmptyTagBadge;
    public Visibility TagBadge0Visibility { get; init; } = Visibility.Collapsed;
    public TagBadgeViewModel TagBadge1 { get; init; } = TodoViewTheme.EmptyTagBadge;
    public Visibility TagBadge1Visibility { get; init; } = Visibility.Collapsed;
    public TagBadgeViewModel TagBadge2 { get; init; } = TodoViewTheme.EmptyTagBadge;
    public Visibility TagBadge2Visibility { get; init; } = Visibility.Collapsed;

    public required Brush CardBorderBrush
    {
        get => _cardBorderBrush;
        init => _cardBorderBrush = value;
    }
    public required Brush MutedBrush { get; init; }

    public void SetSelected(bool isSelected, Brush accentBrush, bool isDark)
    {
        var nextBorder = isSelected ? accentBrush : TodoViewTheme.CardStrokeBrush(isDark);
        if (_isSelected == isSelected && ReferenceEquals(_cardBorderBrush, nextBorder))
            return;

        _isSelected = isSelected;
        _cardBorderBrush = nextBorder;
        PropertyChanged?.Invoke(this, new PropertyChangedEventArgs(nameof(CardBorderBrush)));
    }

    public void SetMultiSelectState(bool isMode, bool isChecked, Brush accentBrush, bool isDark)
    {
        _isMultiSelectMode = isMode;
        _isMultiSelected = isChecked;
        MultiSelectBackground = isChecked ? accentBrush : TodoViewTheme.TransparentBrush;
        MultiSelectBorderBrush = isChecked ? accentBrush : TodoViewTheme.CheckCircleBorderIdleBrush(isDark);
        _cardBorderBrush = (isMode && isChecked) || (!isMode && _isSelected)
            ? accentBrush
            : TodoViewTheme.CardStrokeBrush(isDark);
        PropertyChanged?.Invoke(this, new PropertyChangedEventArgs(nameof(IsMultiSelectMode)));
        PropertyChanged?.Invoke(this, new PropertyChangedEventArgs(nameof(IsMultiSelected)));
        PropertyChanged?.Invoke(this, new PropertyChangedEventArgs(nameof(MultiSelectVisibility)));
        PropertyChanged?.Invoke(this, new PropertyChangedEventArgs(nameof(CheckButtonVisibility)));
        PropertyChanged?.Invoke(this, new PropertyChangedEventArgs(nameof(StarButtonVisibility)));
        PropertyChanged?.Invoke(this, new PropertyChangedEventArgs(nameof(MultiSelectGlyph)));
        PropertyChanged?.Invoke(this, new PropertyChangedEventArgs(nameof(MultiSelectBackground)));
        PropertyChanged?.Invoke(this, new PropertyChangedEventArgs(nameof(MultiSelectBorderBrush)));
        PropertyChanged?.Invoke(this, new PropertyChangedEventArgs(nameof(CardBorderBrush)));
    }

    public static TaskRowViewModel FromPersonal(
        TodoTaskItem task,
        ViewThemeSpec theme,
        TodoSmartFilter currentFilter,
        Func<string?, string> resolveListTitle,
        DateOnly today,
        bool isSelected,
        bool isDark,
        bool isMultiSelectMode = false,
        bool isMultiSelected = false)
    {
        var muted = TodoViewTheme.MutedBrush(isDark);
        var showList = currentFilter is not TodoSmartFilter.CustomList and not TodoSmartFilter.Inbox;
        var listLabel = showList ? resolveListTitle(task.ListId) : "";
        var listVis = showList && !string.IsNullOrWhiteSpace(listLabel) ? Visibility.Visible : Visibility.Collapsed;

        var inMyDay = currentFilter != TodoSmartFilter.MyDay && task.IsInMyDay(today);
        var myDayVis = inMyDay ? Visibility.Visible : Visibility.Collapsed;

        var (dueLabel, dueBrush, dueVis) = FormatDueDate(task.DueDate, today, task.IsCompleted, isDark, muted);
        var effectiveReminders = task.EffectiveReminders;
        var reminderVis = effectiveReminders.Count > 0 ? Visibility.Visible : Visibility.Collapsed;
        var reminderCountVis = effectiveReminders.Count > 1 ? Visibility.Visible : Visibility.Collapsed;
        var reminderCountLabel = effectiveReminders.Count > 1 ? effectiveReminders.Count.ToString() : "";
        var reminderToolTip = effectiveReminders.Count > 1
            ? $"已设置 {effectiveReminders.Count} 个提醒"
            : "已设置提醒";
        var recurrenceVis = task.Recurrence is not null ? Visibility.Visible : Visibility.Collapsed;

        var steps = task.ChecklistItems;
        var checklistVis = steps.Count > 0 ? Visibility.Visible : Visibility.Collapsed;
        var checklistLabel = steps.Count > 0 ? $"{steps.Count(s => s.IsChecked)}/{steps.Count}" : "";

        var attCount = task.Attachments.Count;
        var attVis = attCount > 0 ? Visibility.Visible : Visibility.Collapsed;
        var attLabel = attCount > 0 ? attCount.ToString() : "";

        var noteVis = !string.IsNullOrWhiteSpace(task.NoteText) ? Visibility.Visible : Visibility.Collapsed;
        var tagBadges = TodoViewTheme.BuildTagBadges(task.Tags, isDark);
        var tagsVis = tagBadges.Count > 0 ? Visibility.Visible : Visibility.Collapsed;

        var displayedStatus = TodoStatusPresentation.ResolveDisplayedStatus(task.Status, task.IsCompleted);
        var statusBadge = TodoViewTheme.BuildSecondaryStatusBadge(displayedStatus, isDark);
        var statusBadgeVis = statusBadge is not null ? Visibility.Visible : Visibility.Collapsed;

        var hasMetadata = TodoStatusPresentation.HasTaskRowMetadata(
            displayedStatus,
            listVis == Visibility.Visible,
            myDayVis == Visibility.Visible,
            dueVis == Visibility.Visible,
            reminderVis == Visibility.Visible,
            recurrenceVis == Visibility.Visible,
            checklistVis == Visibility.Visible,
            attVis == Visibility.Visible,
            noteVis == Visibility.Visible,
            tagsVis == Visibility.Visible);

        return new TaskRowViewModel
        {
            TaskId = task.Id,
            Title = task.Title,
            IsCompleted = task.IsCompleted,
            IsImportant = task.IsImportant,
            IsSelected = isSelected,
            IsMultiSelectMode = isMultiSelectMode,
            IsMultiSelected = isMultiSelected,
            MultiSelectBackground = isMultiSelected ? theme.AccentBrush : TodoViewTheme.TransparentBrush,
            MultiSelectBorderBrush = isMultiSelected ? theme.AccentBrush : TodoViewTheme.CheckCircleBorderIdleBrush(isDark),
            PersonalTask = task,
            CheckCircleBackground = task.IsCompleted ? theme.AccentBrush : TodoViewTheme.TransparentBrush,
            CheckCircleBorderBrush = task.IsCompleted
                ? theme.AccentBrush
                : (task.IsImportant ? TodoViewTheme.ImportantStarBrush(isDark) : TodoViewTheme.CheckCircleBorderIdleBrush(isDark)),
            CheckGlyphVisibility = task.IsCompleted ? Visibility.Visible : Visibility.Collapsed,
            StarGlyph = task.IsImportant ? "\uE735" : "\uE734",
            StarForeground = task.IsImportant ? TodoViewTheme.ImportantStarBrush(isDark) : muted,
            MetadataRowVisibility = hasMetadata ? Visibility.Visible : Visibility.Collapsed,
            StatusBadge = statusBadge ?? TodoViewTheme.EmptySecondaryStatusBadge,
            StatusBadgeVisibility = statusBadgeVis,
            ListLabel = listLabel,
            ListVisibility = listVis,
            MyDayVisibility = myDayVis,
            MyDayForeground = TodoViewTheme.MyDayBadgeBrush(isDark),
            DueDateLabel = dueLabel,
            DueDateVisibility = dueVis,
            DueDateForeground = dueBrush,
            ReminderVisibility = reminderVis,
            ReminderCountLabel = reminderCountLabel,
            ReminderCountVisibility = reminderCountVis,
            ReminderToolTip = reminderToolTip,
            RecurrenceVisibility = recurrenceVis,
            ChecklistLabel = checklistLabel,
            ChecklistVisibility = checklistVis,
            AttachmentsLabel = attLabel,
            AttachmentsVisibility = attVis,
            NoteVisibility = noteVis,
            TagBadges = tagBadges,
            TagsVisibility = tagsVis,
            TagBadge0 = tagBadges.Count > 0 ? tagBadges[0] : TodoViewTheme.EmptyTagBadge,
            TagBadge0Visibility = tagBadges.Count > 0 ? Visibility.Visible : Visibility.Collapsed,
            TagBadge1 = tagBadges.Count > 1 ? tagBadges[1] : TodoViewTheme.EmptyTagBadge,
            TagBadge1Visibility = tagBadges.Count > 1 ? Visibility.Visible : Visibility.Collapsed,
            TagBadge2 = tagBadges.Count > 2 ? tagBadges[2] : TodoViewTheme.EmptyTagBadge,
            TagBadge2Visibility = tagBadges.Count > 2 ? Visibility.Visible : Visibility.Collapsed,
            CardBorderBrush = (isMultiSelectMode ? isMultiSelected : isSelected) ? theme.AccentBrush : TodoViewTheme.CardStrokeBrush(isDark),
            MutedBrush = muted,
        };
    }

    public static TaskRowViewModel FromShared(
        SharedTaskRecord task,
        ViewThemeSpec theme,
        IReadOnlyDictionary<string, string> memberNamesByUid,
        DateOnly today,
        bool isSelected,
        bool isDark)
    {
        var muted = TodoViewTheme.MutedBrush(isDark);
        var val = task.Value;
        var (dueLabel, dueBrush, dueVis) = FormatDueDate(val?.DueDate, today, task.IsCompleted, isDark, muted);

        var steps = val?.ChecklistItems;
        var checklistVis = steps is { Count: > 0 } ? Visibility.Visible : Visibility.Collapsed;
        var checklistLabel = steps is { Count: > 0 } ? $"{steps.Count(s => s.IsChecked)}/{steps.Count}" : "";

        var noteVis = !string.IsNullOrWhiteSpace(val?.Body?.Content) ? Visibility.Visible : Visibility.Collapsed;

        var assigneeUid = val?.AssigneeUid;
        var assigneeLabel = "";
        var assigneeVis = Visibility.Collapsed;
        if (!string.IsNullOrWhiteSpace(assigneeUid))
        {
            assigneeLabel = memberNamesByUid.TryGetValue(assigneeUid, out var resolved) && !string.IsNullOrWhiteSpace(resolved)
                ? resolved
                : assigneeUid;
            assigneeVis = Visibility.Visible;
        }

        var tagBadges = TodoViewTheme.BuildTagBadges(val?.Tags, isDark);
        var tagsVis = tagBadges.Count > 0 ? Visibility.Visible : Visibility.Collapsed;

        var displayedStatus = TodoStatusPresentation.ResolveDisplayedStatus(val?.Status ?? TodoStatus.NotStarted, task.IsCompleted);
        var statusBadge = TodoViewTheme.BuildSecondaryStatusBadge(displayedStatus, isDark);
        var statusBadgeVis = statusBadge is not null ? Visibility.Visible : Visibility.Collapsed;

        var hasMetadata = TodoStatusPresentation.HasTaskRowMetadata(
            displayedStatus,
            dueVis == Visibility.Visible,
            checklistVis == Visibility.Visible,
            noteVis == Visibility.Visible,
            assigneeVis == Visibility.Visible,
            tagsVis == Visibility.Visible);

        return new TaskRowViewModel
        {
            TaskId = task.Id,
            Title = task.Title,
            IsCompleted = task.IsCompleted,
            IsImportant = task.IsImportant,
            IsSelected = isSelected,
            SharedTask = task,
            CheckCircleBackground = task.IsCompleted ? theme.AccentBrush : TodoViewTheme.TransparentBrush,
            CheckCircleBorderBrush = task.IsCompleted
                ? theme.AccentBrush
                : (task.IsImportant ? TodoViewTheme.ImportantStarBrush(isDark) : TodoViewTheme.CheckCircleBorderIdleBrush(isDark)),
            CheckGlyphVisibility = task.IsCompleted ? Visibility.Visible : Visibility.Collapsed,
            StarGlyph = task.IsImportant ? "\uE735" : "\uE734",
            StarForeground = task.IsImportant ? TodoViewTheme.ImportantStarBrush(isDark) : muted,
            MetadataRowVisibility = hasMetadata ? Visibility.Visible : Visibility.Collapsed,
            StatusBadge = statusBadge ?? TodoViewTheme.EmptySecondaryStatusBadge,
            StatusBadgeVisibility = statusBadgeVis,
            MyDayForeground = TodoViewTheme.MyDayBadgeBrush(isDark),
            DueDateLabel = dueLabel,
            DueDateVisibility = dueVis,
            DueDateForeground = dueBrush,
            ChecklistLabel = checklistLabel,
            ChecklistVisibility = checklistVis,
            NoteVisibility = noteVis,
            AssigneeLabel = assigneeLabel,
            AssigneeVisibility = assigneeVis,
            TagBadges = tagBadges,
            TagsVisibility = tagsVis,
            TagBadge0 = tagBadges.Count > 0 ? tagBadges[0] : TodoViewTheme.EmptyTagBadge,
            TagBadge0Visibility = tagBadges.Count > 0 ? Visibility.Visible : Visibility.Collapsed,
            TagBadge1 = tagBadges.Count > 1 ? tagBadges[1] : TodoViewTheme.EmptyTagBadge,
            TagBadge1Visibility = tagBadges.Count > 1 ? Visibility.Visible : Visibility.Collapsed,
            TagBadge2 = tagBadges.Count > 2 ? tagBadges[2] : TodoViewTheme.EmptyTagBadge,
            TagBadge2Visibility = tagBadges.Count > 2 ? Visibility.Visible : Visibility.Collapsed,
            CardBorderBrush = isSelected ? theme.AccentBrush : TodoViewTheme.CardStrokeBrush(isDark),
            MutedBrush = muted,
        };
    }

    private static (string Label, Brush Foreground, Visibility Visibility) FormatDueDate(
        DateOnly? due,
        DateOnly today,
        bool isCompleted,
        bool isDark,
        Brush muted)
    {
        if (!due.HasValue)
            return ("", muted, Visibility.Collapsed);

        var d = due.Value;
        var diff = d.DayNumber - today.DayNumber;
        var label = diff switch
        {
            0 => "今天",
            1 => "明天",
            -1 => "昨天",
            _ when d.Year == today.Year => $"{d.Month}月{d.Day}日",
            _ => $"{d.Year}/{d.Month}/{d.Day}",
        };

        Brush fg;
        if (!isCompleted && diff < 0)
            fg = TodoViewTheme.OverdueBrush(isDark);
        else if (!isCompleted && diff == 0)
            fg = TodoViewTheme.TodayBrush(isDark);
        else
            fg = muted;

        return (label, fg, Visibility.Visible);
    }
}
