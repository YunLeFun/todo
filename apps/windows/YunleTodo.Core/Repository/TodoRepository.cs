using YunleTodo.Core.Backup;
using YunleTodo.Core.Models;
using YunleTodo.Core.Storage;
using YunleTodo.Core.Sync;

namespace YunleTodo.Core.Repository;

public sealed record TodoListItem(
    string Id,
    string Title,
    TodoListGroup? Group,
    long Version,
    int ActiveTaskCount
)
{
    public string ActiveTaskCountText => ActiveTaskCount.ToString();
}

public sealed record TodoListGroupBucket(
    string GroupId,
    string Name,
    bool IsCollapsed,
    IReadOnlyList<TodoListItem> Lists,
    int OpenTaskCount
)
{
    public static IReadOnlyList<TodoListGroupBucket> BuildBuckets(
        IReadOnlyList<TodoListItem> lists,
        ListGroupPreferences prefs,
        IReadOnlyDictionary<string, string>? updatedAtByListId = null)
    {
        var grouped = new Dictionary<string, (string Name, string UpdatedAt, string SourceListId, List<TodoListItem> Lists)>(StringComparer.OrdinalIgnoreCase);

        foreach (var list in lists)
        {
            var gid = list.Group?.Id?.Trim();
            var gname = list.Group?.Name?.Trim();
            if (string.IsNullOrEmpty(gid) || string.IsNullOrEmpty(gname))
                continue;

            var updatedAt = updatedAtByListId is not null && updatedAtByListId.TryGetValue(list.Id, out var ts) ? ts : "";
            if (!grouped.TryGetValue(gid, out var existing))
            {
                grouped[gid] = (gname, updatedAt, list.Id, [list]);
            }
            else
            {
                existing.Lists.Add(list);
                var isNewer = string.CompareOrdinal(updatedAt, existing.UpdatedAt) > 0
                    || (string.Equals(updatedAt, existing.UpdatedAt, StringComparison.Ordinal)
                        && string.CompareOrdinal(list.Id, existing.SourceListId) < 0);
                if (isNewer)
                {
                    grouped[gid] = (gname, updatedAt, list.Id, existing.Lists);
                }
            }
        }

        var orderIndex = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
        for (var i = 0; i < prefs.GroupOrder.Count; i++)
            orderIndex[prefs.GroupOrder[i]] = i;

        return grouped
            .Select(kvp =>
            {
                var sortedLists = kvp.Value.Lists
                    .OrderBy(l => l.Title, StringComparer.CurrentCultureIgnoreCase)
                    .ToList();
                var openCount = sortedLists.Sum(l => l.ActiveTaskCount);
                return new TodoListGroupBucket(
                    GroupId: kvp.Key,
                    Name: kvp.Value.Name,
                    IsCollapsed: prefs.IsCollapsed(kvp.Key),
                    Lists: sortedLists,
                    OpenTaskCount: openCount);
            })
            .OrderBy(b => orderIndex.TryGetValue(b.GroupId, out var idx) ? idx : int.MaxValue)
            .ThenBy(b => b.Name, StringComparer.CurrentCultureIgnoreCase)
            .ThenBy(b => b.GroupId, StringComparer.OrdinalIgnoreCase)
            .ToList();
    }
}

public sealed record TodoTaskItem(
    string Id,
    TodoTaskValue Value,
    long Version,
    string UpdatedAt
)
{
    public string Title => Value.Title;
    public bool IsCompleted => Value.IsCompleted;
    public bool IsImportant => Value.IsImportant;
    public DateOnly? DueDate => Value.DueDate;
    public string? MyDayDate => Value.MyDayDate;
    public string? ListId => Value.ListId;
    public string NoteText => Value.Body?.Content ?? "";
    public IReadOnlyList<TodoChecklistItem> ChecklistItems => Value.ChecklistItems ?? [];
    public TodoRecurrence? Recurrence => Value.Recurrence;
    public IReadOnlyList<string> Tags => Value.Tags ?? [];
    public IReadOnlyList<TodoCloudAttachment> Attachments => Value.Attachments ?? [];
    public TodoDateTime? ReminderDateTime => Value.ReminderDateTime;
    public bool IsReminderOn => Value.IsReminderOn == true;
    public string CheckGlyph => IsCompleted ? "\uE73E" : "\uEA3A";
    public string StarGlyph => IsImportant ? "\uE735" : "\uE734";
    public bool IsInMyDay(DateOnly today) => string.Equals(MyDayDate, TodoJson.FormatDateKey(today), StringComparison.Ordinal);
    public bool IsOverdue(DateOnly today) => !IsCompleted && DueDate.HasValue && DueDate.Value < today;
    public string Subtitle
    {
        get
        {
            var parts = new List<string>();
            if (DueDate is { } due)
                parts.Add($"截止 {TodoJson.FormatDateKey(due)}");
            if (IsReminderOn && ReminderDateTime is not null)
                parts.Add("提醒");
            if (Recurrence is not null)
                parts.Add("重复");
            if (Tags.Count > 0)
                parts.Add(string.Join(", ", Tags.Take(3).Select(t => $"#{t}")));
            if (Attachments.Count > 0)
                parts.Add($"图片 {Attachments.Count}");
            if (ChecklistItems.Count > 0)
            {
                var done = ChecklistItems.Count(s => s.IsChecked);
                parts.Add($"步骤 {done}/{ChecklistItems.Count}");
            }
            if (!string.IsNullOrWhiteSpace(NoteText))
                parts.Add("备注");
            return string.Join(" · ", parts);
        }
    }
}

public sealed record TodoWorkspaceSnapshot(
    TodoPartitionKey Partition,
    IReadOnlyList<TodoListItem> Lists,
    IReadOnlyList<TodoTaskItem> Tasks,
    int MyDayCount,
    int ImportantCount,
    int PlannedCount,
    int AllActiveCount,
    int InboxCount,
    int PendingOutboxCount,
    string Cursor,
    long? LastSyncedAtMs,
    int MigratableGuestCount,
    ListGroupPreferences? GroupPreferences = null,
    int OverdueCount = 0
)
{
    public ListGroupPreferences ResolvedGroupPreferences => GroupPreferences ?? ListGroupPreferences.Empty;
}

/// <summary>
/// Offline-first repository managing partitioned SQLite persistence,
/// CRUD transitions, deterministic guest-to-cloud migration, and sync orchestration.
/// </summary>
public sealed class TodoRepository : IAsyncDisposable
{
    private const string ListGroupPrefsMetaKey = "list_group_prefs";

    private readonly string _storageRoot;
    private readonly Func<long> _nowMs;
    private readonly Lock _stampLock = new();
    private long _lastStampMs;

    private TodoPartitionKey _activePartition = TodoPartitionKey.Guest();
    private SqliteTodoStore _activeStore;

    public TodoPartitionKey ActivePartition => _activePartition;
    public bool IsLocalOnly => string.Equals(_activePartition.Subject, "guest", StringComparison.Ordinal);

    public TodoRepository(string? storageRoot = null, Func<long>? nowMs = null)
    {
        _storageRoot = storageRoot
            ?? Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "YunLeFun",
                "Todo",
                "partitions");
        _nowMs = nowMs ?? (() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
        _activeStore = new SqliteTodoStore(_activePartition, _storageRoot);
    }

    public async Task InitializeAsync(TodoPartitionKey? partition = null, CancellationToken cancellationToken = default)
    {
        if (partition is not null && partition != _activePartition)
        {
            await _activeStore.DisposeAsync().ConfigureAwait(false);
            _activePartition = partition;
            _activeStore = new SqliteTodoStore(_activePartition, _storageRoot);
        }

        await _activeStore.InitializeAsync(cancellationToken).ConfigureAwait(false);
    }

    public async Task SwitchPartitionAsync(TodoPartitionKey nextPartition, CancellationToken cancellationToken = default)
    {
        if (nextPartition == _activePartition)
            return;

        await _activeStore.DisposeAsync().ConfigureAwait(false);
        _activePartition = nextPartition;
        _activeStore = new SqliteTodoStore(_activePartition, _storageRoot);
        await _activeStore.InitializeAsync(cancellationToken).ConfigureAwait(false);
    }

    public async Task<TodoWorkspaceSnapshot> LoadSnapshotAsync(DateOnly today, CancellationToken cancellationToken = default)
    {
        var records = await _activeStore.GetAllRecordsAsync(includeDeleted: false, cancellationToken).ConfigureAwait(false);
        var outbox = await _activeStore.GetOutboxAsync(cancellationToken).ConfigureAwait(false);
        var cursor = await _activeStore.GetCursorAsync(cancellationToken).ConfigureAwait(false);
        var lastSyncedAt = await _activeStore.GetLastSyncedAtAsync(cancellationToken).ConfigureAwait(false);

        var parsedLists = new List<(string Id, TodoListValue Value, long Version, string UpdatedAt)>();
        var tasks = new List<TodoTaskItem>();

        foreach (var rec in records)
        {
            if (rec.Kind == TodoRecordKind.List)
            {
                var listVal = TodoJson.ParseListValue(rec.ValueJson);
                if (listVal is not null)
                    parsedLists.Add((rec.Id, listVal, rec.Version, rec.UpdatedAt));
            }
            else
            {
                var taskVal = TodoJson.ParseTaskValue(rec.ValueJson);
                if (taskVal is not null)
                    tasks.Add(new TodoTaskItem(rec.Id, taskVal, rec.Version, rec.UpdatedAt));
            }
        }

        var todayKey = TodoJson.FormatDateKey(today);
        var activeTasks = tasks.Where(t => !t.IsCompleted).ToList();
        var listCounts = activeTasks
            .Where(t => !string.IsNullOrWhiteSpace(t.ListId))
            .GroupBy(t => t.ListId!, StringComparer.OrdinalIgnoreCase)
            .ToDictionary(g => g.Key, g => g.Count(), StringComparer.OrdinalIgnoreCase);

        var listItems = parsedLists
            .OrderBy(l => l.Value.Title, StringComparer.CurrentCultureIgnoreCase)
            .Select(l => new TodoListItem(
                l.Id,
                l.Value.Title,
                l.Value.Group,
                l.Version,
                listCounts.TryGetValue(l.Id, out var c) ? c : 0))
            .ToList();

        var myDayCount = activeTasks.Count(t => string.Equals(t.MyDayDate, todayKey, StringComparison.Ordinal));
        var importantCount = activeTasks.Count(t => t.IsImportant);
        var plannedCount = activeTasks.Count(t => t.DueDate.HasValue);
        var overdueCount = activeTasks.Count(t => t.DueDate.HasValue && t.DueDate.Value < today);
        var inboxCount = activeTasks.Count(t => string.IsNullOrWhiteSpace(t.ListId));

        var migratableGuestCount = await GetMigratableGuestCountAsync(cancellationToken).ConfigureAwait(false);
        var groupPrefs = await GetListGroupPreferencesAsync(cancellationToken).ConfigureAwait(false);

        return new TodoWorkspaceSnapshot(
            Partition: _activePartition,
            Lists: listItems,
            Tasks: tasks,
            MyDayCount: myDayCount,
            ImportantCount: importantCount,
            PlannedCount: plannedCount,
            AllActiveCount: activeTasks.Count,
            InboxCount: inboxCount,
            PendingOutboxCount: outbox.Count,
            Cursor: cursor,
            LastSyncedAtMs: lastSyncedAt,
            MigratableGuestCount: migratableGuestCount,
            GroupPreferences: groupPrefs,
            OverdueCount: overdueCount);
    }

    public async Task<string> CreateListAsync(string title, CancellationToken cancellationToken = default)
    {
        var trimmed = title.Trim();
        if (string.IsNullOrEmpty(trimmed))
            throw new ArgumentException("清单名称不能为空", nameof(title));

        var listId = Guid.NewGuid().ToString("D").ToLowerInvariant();
        var (createdAtMs, nowIso) = AllocateStamp();
        var json = TodoJson.SerializeListValue(new TodoListValue { Title = trimmed });

        await _activeStore.MutateRecordAndEnqueueAsync(
            listId,
            TodoRecordKind.List,
            IsLocalOnly,
            createdAtMs,
            nowIso,
            _ => new MutationDraft(json),
            cancellationToken: cancellationToken).ConfigureAwait(false);

        return listId;
    }

    public async Task RenameListAsync(string listId, string newTitle, CancellationToken cancellationToken = default)
    {
        var trimmed = newTitle.Trim();
        if (string.IsNullOrEmpty(trimmed))
            throw new ArgumentException("清单名称不能为空", nameof(newTitle));

        var (createdAtMs, nowIso) = AllocateStamp();
        await _activeStore.MutateRecordAndEnqueueAsync(
            listId,
            TodoRecordKind.List,
            IsLocalOnly,
            createdAtMs,
            nowIso,
            existing =>
            {
                if (existing is null || existing.DeletedAt is not null)
                    return null;
                var current = TodoJson.ParseListValue(existing.ValueJson);
                if (current is null)
                    return null;

                // Always preserve Group on native rename because omitted-group preservation is Web-only.
                var next = current with { Title = trimmed };
                return new MutationDraft(TodoJson.SerializeListValue(next));
            },
            cancellationToken: cancellationToken).ConfigureAwait(false);
    }

    public async Task SetListGroupAsync(
        string listId,
        string? groupId,
        string? groupTitle,
        CancellationToken cancellationToken = default)
    {
        var normalizedGroupId = string.IsNullOrWhiteSpace(groupId) ? null : groupId.Trim().ToLowerInvariant();
        var trimmedGroupTitle = groupTitle?.Trim();
        var removeGroup = string.IsNullOrEmpty(normalizedGroupId) || string.IsNullOrEmpty(trimmedGroupTitle);

        var (createdAtMs, nowIso) = AllocateStamp();
        await _activeStore.MutateRecordAndEnqueueAsync(
            listId,
            TodoRecordKind.List,
            IsLocalOnly,
            createdAtMs,
            nowIso,
            existing =>
            {
                if (existing is null || existing.DeletedAt is not null)
                    return null;
                var current = TodoJson.ParseListValue(existing.ValueJson);
                if (current is null)
                    return null;

                var nextGroup = removeGroup
                    ? null
                    : new TodoListGroup
                    {
                        Id = normalizedGroupId!,
                        Name = trimmedGroupTitle!,
                    };

                var next = current with { Group = nextGroup };
                return new MutationDraft(TodoJson.SerializeListValue(next), RemoveGroup: removeGroup);
            },
            cancellationToken: cancellationToken).ConfigureAwait(false);

        if (!removeGroup && normalizedGroupId is not null)
            await ExpandGroupIfCollapsedAsync(normalizedGroupId, cancellationToken).ConfigureAwait(false);
    }

    public async Task<ListGroupPreferences> GetListGroupPreferencesAsync(CancellationToken cancellationToken = default)
    {
        var raw = await _activeStore.GetMetaValueAsync(ListGroupPrefsMetaKey, cancellationToken).ConfigureAwait(false);
        return ListGroupPreferences.Parse(raw);
    }

    public async Task<ListGroupPreferences> ToggleListGroupCollapsedAsync(string groupId, CancellationToken cancellationToken = default)
    {
        var current = await GetListGroupPreferencesAsync(cancellationToken).ConfigureAwait(false);
        var updated = current.WithToggledCollapsed(groupId);
        if (!updated.ValueEquals(current))
            await _activeStore.SetMetaValueAsync(ListGroupPrefsMetaKey, updated.ToJson(), cancellationToken).ConfigureAwait(false);
        return updated;
    }

    public async Task<ListGroupPreferences> SetListGroupCollapsedAsync(string groupId, bool collapsed, CancellationToken cancellationToken = default)
    {
        var current = await GetListGroupPreferencesAsync(cancellationToken).ConfigureAwait(false);
        var updated = current.WithCollapsed(groupId, collapsed);
        if (!updated.ValueEquals(current))
            await _activeStore.SetMetaValueAsync(ListGroupPrefsMetaKey, updated.ToJson(), cancellationToken).ConfigureAwait(false);
        return updated;
    }

    public async Task<ListGroupPreferences> MoveListGroupAsync(string groupId, int delta, CancellationToken cancellationToken = default)
    {
        var current = await GetListGroupPreferencesAsync(cancellationToken).ConfigureAwait(false);
        var orderedIds = await GetCurrentBucketIdsAsync(current, cancellationToken).ConfigureAwait(false);
        var updated = current.WithMovedGroup(groupId, delta, orderedIds);
        if (!updated.ValueEquals(current))
            await _activeStore.SetMetaValueAsync(ListGroupPrefsMetaKey, updated.ToJson(), cancellationToken).ConfigureAwait(false);
        return updated;
    }

    public async Task<ListGroupPreferences> ReorderListGroupsAsync(IReadOnlyList<string> orderedIds, CancellationToken cancellationToken = default)
    {
        var current = await GetListGroupPreferencesAsync(cancellationToken).ConfigureAwait(false);
        var currentBucketIds = await GetCurrentBucketIdsAsync(current, cancellationToken).ConfigureAwait(false);
        var incomingSet = new HashSet<string>(orderedIds.Select(id => id.Trim()), StringComparer.OrdinalIgnoreCase);
        var merged = orderedIds.Concat(currentBucketIds.Where(id => !incomingSet.Contains(id))).ToList();
        var updated = current.WithReorderedGroups(merged);
        if (!updated.ValueEquals(current))
            await _activeStore.SetMetaValueAsync(ListGroupPrefsMetaKey, updated.ToJson(), cancellationToken).ConfigureAwait(false);
        return updated;
    }

    public async Task<int> RenameListGroupAsync(string groupId, string newName, CancellationToken cancellationToken = default)
    {
        var normalizedGroupId = string.IsNullOrWhiteSpace(groupId) ? null : groupId.Trim();
        var trimmedName = newName.Trim();
        if (string.IsNullOrEmpty(normalizedGroupId) || string.IsNullOrEmpty(trimmedName))
            return 0;

        var records = await _activeStore.GetAllRecordsAsync(includeDeleted: false, cancellationToken).ConfigureAwait(false);
        var count = 0;
        foreach (var rec in records)
        {
            if (rec.Kind != TodoRecordKind.List || rec.DeletedAt is not null)
                continue;
            var parsed = TodoJson.ParseListValue(rec.ValueJson);
            if (parsed?.Group is null || !string.Equals(parsed.Group.Id, normalizedGroupId, StringComparison.OrdinalIgnoreCase))
                continue;

            var (createdAtMs, nowIso) = AllocateStamp();
            await _activeStore.MutateRecordAndEnqueueAsync(
                rec.Id,
                TodoRecordKind.List,
                IsLocalOnly,
                createdAtMs,
                nowIso,
                existing =>
                {
                    if (existing is null || existing.DeletedAt is not null)
                        return null;
                    var currentVal = TodoJson.ParseListValue(existing.ValueJson);
                    if (currentVal?.Group is null || !string.Equals(currentVal.Group.Id, normalizedGroupId, StringComparison.OrdinalIgnoreCase))
                        return null;
                    var next = currentVal with
                    {
                        Group = new TodoListGroup { Id = currentVal.Group.Id, Name = trimmedName },
                    };
                    return new MutationDraft(TodoJson.SerializeListValue(next));
                },
                cancellationToken: cancellationToken).ConfigureAwait(false);
            count++;
        }
        return count;
    }

    public async Task<int> UngroupListsAsync(string groupId, CancellationToken cancellationToken = default)
    {
        var normalizedGroupId = string.IsNullOrWhiteSpace(groupId) ? null : groupId.Trim();
        if (string.IsNullOrEmpty(normalizedGroupId))
            return 0;

        var records = await _activeStore.GetAllRecordsAsync(includeDeleted: false, cancellationToken).ConfigureAwait(false);
        var count = 0;
        foreach (var rec in records)
        {
            if (rec.Kind != TodoRecordKind.List || rec.DeletedAt is not null)
                continue;
            var parsed = TodoJson.ParseListValue(rec.ValueJson);
            if (parsed?.Group is null || !string.Equals(parsed.Group.Id, normalizedGroupId, StringComparison.OrdinalIgnoreCase))
                continue;

            var (createdAtMs, nowIso) = AllocateStamp();
            await _activeStore.MutateRecordAndEnqueueAsync(
                rec.Id,
                TodoRecordKind.List,
                IsLocalOnly,
                createdAtMs,
                nowIso,
                existing =>
                {
                    if (existing is null || existing.DeletedAt is not null)
                        return null;
                    var currentVal = TodoJson.ParseListValue(existing.ValueJson);
                    if (currentVal?.Group is null || !string.Equals(currentVal.Group.Id, normalizedGroupId, StringComparison.OrdinalIgnoreCase))
                        return null;
                    var next = currentVal with { Group = null };
                    return new MutationDraft(TodoJson.SerializeListValue(next), RemoveGroup: true);
                },
                cancellationToken: cancellationToken).ConfigureAwait(false);
            count++;
        }

        if (count > 0)
        {
            var currentPrefs = await GetListGroupPreferencesAsync(cancellationToken).ConfigureAwait(false);
            var updatedPrefs = currentPrefs.WithRemovedGroup(normalizedGroupId);
            if (!updatedPrefs.ValueEquals(currentPrefs))
                await _activeStore.SetMetaValueAsync(ListGroupPrefsMetaKey, updatedPrefs.ToJson(), cancellationToken).ConfigureAwait(false);
        }
        return count;
    }

    private async Task ExpandGroupIfCollapsedAsync(string groupId, CancellationToken cancellationToken)
    {
        var current = await GetListGroupPreferencesAsync(cancellationToken).ConfigureAwait(false);
        if (!current.IsCollapsed(groupId))
            return;
        var updated = current.WithCollapsed(groupId, false);
        await _activeStore.SetMetaValueAsync(ListGroupPrefsMetaKey, updated.ToJson(), cancellationToken).ConfigureAwait(false);
    }

    private async Task<IReadOnlyList<string>> GetCurrentBucketIdsAsync(ListGroupPreferences prefs, CancellationToken cancellationToken)
    {
        var records = await _activeStore.GetAllRecordsAsync(includeDeleted: false, cancellationToken).ConfigureAwait(false);
        var listItems = new List<TodoListItem>();
        var updatedAtById = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (var rec in records)
        {
            if (rec.Kind != TodoRecordKind.List || rec.DeletedAt is not null)
                continue;
            var parsed = TodoJson.ParseListValue(rec.ValueJson);
            if (parsed is null)
                continue;
            listItems.Add(new TodoListItem(rec.Id, parsed.Title, parsed.Group, rec.Version, 0));
            updatedAtById[rec.Id] = rec.UpdatedAt;
        }
        return TodoListGroupBucket.BuildBuckets(listItems, prefs, updatedAtById)
            .Select(b => b.GroupId)
            .ToList();
    }

    public Task<bool> DeleteListAsync(string listId, CancellationToken cancellationToken = default)
    {
        var (createdAtMs, nowIso) = AllocateStamp(reserve: 64);
        return _activeStore.DeleteListAndMoveTasksToInboxAsync(
            listId,
            IsLocalOnly,
            createdAtMs,
            nowIso,
            cancellationToken);
    }

    public async Task<string> CreateTaskAsync(
        string title,
        string? listId = null,
        bool important = false,
        DateOnly? dueDate = null,
        bool addToMyDay = false,
        DateOnly? today = null,
        CancellationToken cancellationToken = default)
    {
        var trimmed = title.Trim();
        if (string.IsNullOrEmpty(trimmed))
            throw new ArgumentException("待办标题不能为空", nameof(title));

        var resolvedToday = today ?? DateOnly.FromDateTime(DateTime.Now);
        var taskId = Guid.NewGuid().ToString("D").ToLowerInvariant();
        var (createdAtMs, nowIso) = AllocateStamp();

        var taskValue = new TodoTaskValue
        {
            Title = trimmed,
            Status = TodoStatus.NotStarted,
            Importance = important ? TodoImportance.High : TodoImportance.Normal,
            ListId = string.IsNullOrWhiteSpace(listId) ? null : listId.Trim().ToLowerInvariant(),
            DueDateTime = dueDate.HasValue ? TodoJson.EncodeDueDate(dueDate.Value) : null,
            MyDayDate = addToMyDay ? TodoJson.FormatDateKey(resolvedToday) : null,
        };

        var json = TodoJson.SerializeTaskValue(taskValue);
        await _activeStore.MutateRecordAndEnqueueAsync(
            taskId,
            TodoRecordKind.Task,
            IsLocalOnly,
            createdAtMs,
            nowIso,
            _ => new MutationDraft(json),
            cancellationToken: cancellationToken).ConfigureAwait(false);

        return taskId;
    }

    public async Task<RecurringCompletionOutcome?> ToggleTaskCompletedAsync(
        string taskId,
        DateOnly today,
        CancellationToken cancellationToken = default)
    {
        var existing = await _activeStore.GetRecordAsync(taskId, cancellationToken).ConfigureAwait(false);
        var parsed = existing is not null ? TodoJson.ParseTaskValue(existing.ValueJson) : null;
        if (parsed is null)
            return null;

        var targetStatus = parsed.IsCompleted ? TodoStatus.NotStarted : TodoStatus.Completed;
        var (createdAtMs, nowIso) = AllocateStamp(reserve: 2);

        return await _activeStore.CompleteTaskAtomicallyAsync(
            taskId,
            targetStatus,
            IsLocalOnly,
            today,
            _activePartition.Subject,
            createdAtMs,
            nowIso,
            cancellationToken).ConfigureAwait(false);
    }

    public Task ToggleTaskImportantAsync(string taskId, CancellationToken cancellationToken = default)
    {
        var (createdAtMs, nowIso) = AllocateStamp();
        return _activeStore.MutateRecordAndEnqueueAsync(
            taskId,
            TodoRecordKind.Task,
            IsLocalOnly,
            createdAtMs,
            nowIso,
            existing =>
            {
                var current = existing is { DeletedAt: null } ? TodoJson.ParseTaskValue(existing.ValueJson) : null;
                if (current is null)
                    return null;
                var next = current with
                {
                    Importance = current.IsImportant ? TodoImportance.Normal : TodoImportance.High,
                };
                return new MutationDraft(TodoJson.SerializeTaskValue(next));
            },
            cancellationToken: cancellationToken);
    }

    public Task ToggleTaskMyDayAsync(string taskId, DateOnly today, CancellationToken cancellationToken = default)
    {
        var todayKey = TodoJson.FormatDateKey(today);
        var (createdAtMs, nowIso) = AllocateStamp();
        return _activeStore.MutateRecordAndEnqueueAsync(
            taskId,
            TodoRecordKind.Task,
            IsLocalOnly,
            createdAtMs,
            nowIso,
            existing =>
            {
                var current = existing is { DeletedAt: null } ? TodoJson.ParseTaskValue(existing.ValueJson) : null;
                if (current is null)
                    return null;
                var isInMyDay = string.Equals(current.MyDayDate, todayKey, StringComparison.Ordinal);
                var next = current with { MyDayDate = isInMyDay ? null : todayKey };
                return new MutationDraft(TodoJson.SerializeTaskValue(next));
            },
            cancellationToken: cancellationToken);
    }

    public Task UpdateTaskDetailsAsync(
        string taskId,
        string? title = null,
        string? note = null,
        DateOnly? dueDate = null,
        bool clearDueDate = false,
        TodoRecurrencePreset? recurrencePreset = null,
        string? moveToListId = null,
        bool moveToInbox = false,
        IReadOnlyList<TodoChecklistItem>? checklistItems = null,
        IReadOnlyList<string>? tags = null,
        TodoDateTime? reminderDateTime = null,
        bool? isReminderOn = null,
        bool clearReminder = false,
        DateOnly? today = null,
        CancellationToken cancellationToken = default)
    {
        var resolvedToday = today ?? DateOnly.FromDateTime(DateTime.Now);
        var (createdAtMs, nowIso) = AllocateStamp();

        return _activeStore.MutateRecordAndEnqueueAsync(
            taskId,
            TodoRecordKind.Task,
            IsLocalOnly,
            createdAtMs,
            nowIso,
            existing =>
            {
                var current = existing is { DeletedAt: null } ? TodoJson.ParseTaskValue(existing.ValueJson) : null;
                if (current is null)
                    return null;

                var nextTitle = title is not null && !string.IsNullOrWhiteSpace(title)
                    ? title.Trim()
                    : current.Title;

                var nextBody = note is null
                    ? current.Body
                    : string.IsNullOrEmpty(note.Trim())
                        ? null
                        : new TodoBody { Content = note, ContentType = "text" };

                var nextDueDateTime = clearDueDate
                    ? null
                    : dueDate.HasValue
                        ? TodoJson.EncodeDueDate(dueDate.Value)
                        : current.DueDateTime;

                var effectiveDue = TodoJson.TryParseDateOnly(nextDueDateTime?.DateTime) ?? resolvedToday;
                var nextRecurrence = recurrencePreset.HasValue
                    ? TodoRecurrenceEngine.BuildRecurrence(recurrencePreset.Value, effectiveDue)
                    : current.Recurrence;

                if (recurrencePreset is > TodoRecurrencePreset.None && nextDueDateTime is null)
                    nextDueDateTime = TodoJson.EncodeDueDate(effectiveDue);

                var nextListId = moveToInbox
                    ? null
                    : moveToListId is not null
                        ? (string.IsNullOrWhiteSpace(moveToListId) ? null : moveToListId.Trim().ToLowerInvariant())
                        : current.ListId;

                var nextChecklist = checklistItems ?? current.ChecklistItems;
                var nextTags = tags is not null
                    ? NormalizeTags(tags)
                    : current.Tags;

                var nextReminderDateTime = clearReminder
                    ? null
                    : reminderDateTime ?? current.ReminderDateTime;
                var nextIsReminderOn = clearReminder
                    ? false
                    : isReminderOn ?? current.IsReminderOn;

                var next = current with
                {
                    Title = nextTitle,
                    Body = nextBody,
                    DueDateTime = nextDueDateTime,
                    Recurrence = nextRecurrence,
                    ListId = nextListId,
                    ChecklistItems = nextChecklist,
                    Tags = nextTags is { Count: > 0 } ? nextTags : null,
                    ReminderDateTime = nextReminderDateTime,
                    IsReminderOn = nextIsReminderOn,
                };

                return new MutationDraft(TodoJson.SerializeTaskValue(next));
            },
            cancellationToken: cancellationToken);
    }

    public Task SnoozeTaskReminderAsync(
        string taskId,
        DateTimeOffset snoozeUntilUtc,
        CancellationToken cancellationToken = default)
    {
        var reminder = new TodoDateTime
        {
            DateTime = snoozeUntilUtc.ToUniversalTime().ToString("O"),
            TimeZone = "UTC",
        };
        return UpdateTaskDetailsAsync(
            taskId,
            reminderDateTime: reminder,
            isReminderOn: true,
            cancellationToken: cancellationToken);
    }

    public static IReadOnlyList<string> NormalizeTags(IEnumerable<string>? rawTags)
    {
        if (rawTags is null)
            return [];

        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var result = new List<string>();
        foreach (var raw in rawTags)
        {
            var cleaned = raw.Trim().TrimStart('#').Trim();
            if (string.IsNullOrEmpty(cleaned))
                continue;
            if (cleaned.Length > 32)
                cleaned = cleaned[..32];
            if (seen.Add(cleaned))
                result.Add(cleaned);
            if (result.Count >= 12)
                break;
        }
        return result;
    }

    public static IReadOnlyList<TodoTaskItem> ComputeMyDaySuggestions(
        IEnumerable<TodoTaskItem> allTasks,
        DateOnly today,
        int limit = 20)
    {
        var todayKey = TodoJson.FormatDateKey(today);
        return allTasks
            .Where(t => !t.IsCompleted && !string.Equals(t.MyDayDate, todayKey, StringComparison.Ordinal))
            .OrderByDescending(t => t.DueDate.HasValue && t.DueDate.Value <= today)
            .ThenByDescending(t => t.IsImportant)
            .ThenBy(t => t.DueDate ?? DateOnly.MaxValue)
            .ThenByDescending(t => t.UpdatedAt, StringComparer.Ordinal)
            .Take(Math.Max(1, limit))
            .ToList();
    }

    public Task<bool> ApplyServerRecordAsync(SyncRecord serverRecord, CancellationToken cancellationToken = default) =>
        _activeStore.UpsertAuthoritativeRecordAsync(serverRecord, cancellationToken);

    public async Task<string> ExportBackupJsonAsync(CancellationToken cancellationToken = default)
    {
        var activeRecords = await _activeStore.GetAllRecordsAsync(includeDeleted: false, cancellationToken).ConfigureAwait(false);
        return TodoBackupService.SerializeExport(activeRecords);
    }

    public async Task<TodoBackupImportOutcome> ImportBackupJsonAsync(
        string rawJson,
        CancellationToken cancellationToken = default)
    {
        var backup = TodoBackupService.ParseBackupJson(rawJson);
        var subject = _activePartition.Subject;
        var listIdMap = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);

        var listsImported = 0;
        var tasksImported = 0;
        var skippedInvalid = 0;
        var skippedDuplicate = 0;

        var listRecords = backup.Records.Where(r => r.Kind == TodoRecordKind.List).ToList();
        var taskRecords = backup.Records.Where(r => r.Kind == TodoRecordKind.Task).ToList();

        foreach (var rec in listRecords)
        {
            if (rec.DeletedAt is not null || rec.Value.ValueKind != System.Text.Json.JsonValueKind.Object)
            {
                skippedInvalid++;
                continue;
            }

            var parsedList = TodoJson.ParseListValue(rec.Value.GetRawText());
            if (parsedList is null || string.IsNullOrWhiteSpace(parsedList.Title))
            {
                skippedInvalid++;
                continue;
            }

            var destListId = TodoBackupService.DeterministicBackupImportId(subject, rec.Id);
            listIdMap[rec.Id] = destListId;

            var existing = await _activeStore.GetRecordAsync(destListId, cancellationToken).ConfigureAwait(false);
            if (existing is not null)
            {
                skippedDuplicate++;
                continue;
            }

            var (createdAtMs, nowIso) = AllocateStamp();
            var mutId = TodoBackupService.DeterministicBackupImportId($"{subject}:mut", rec.Id);
            await _activeStore.MutateRecordAndEnqueueAsync(
                destListId,
                TodoRecordKind.List,
                IsLocalOnly,
                createdAtMs,
                nowIso,
                _ => new MutationDraft(TodoJson.SerializeListValue(parsedList)),
                mutationIdOverride: mutId,
                cancellationToken: cancellationToken).ConfigureAwait(false);
            listsImported++;
        }

        foreach (var rec in taskRecords)
        {
            if (rec.DeletedAt is not null || rec.Value.ValueKind != System.Text.Json.JsonValueKind.Object)
            {
                skippedInvalid++;
                continue;
            }

            var parsedTask = TodoJson.ParseTaskValue(rec.Value.GetRawText());
            if (parsedTask is null || string.IsNullOrWhiteSpace(parsedTask.Title))
            {
                skippedInvalid++;
                continue;
            }

            var destTaskId = TodoBackupService.DeterministicBackupImportId(subject, rec.Id);
            var existing = await _activeStore.GetRecordAsync(destTaskId, cancellationToken).ConfigureAwait(false);
            if (existing is not null)
            {
                skippedDuplicate++;
                continue;
            }

            var mappedListId = parsedTask.ListId is not null && listIdMap.TryGetValue(parsedTask.ListId, out var mapped)
                ? mapped
                : null;
            // Drop environment-bound attachment pointers on backup import; portable text/structure remain intact.
            var sanitizedTask = parsedTask with
            {
                ListId = mappedListId,
                Attachments = null,
            };

            var (createdAtMs, nowIso) = AllocateStamp();
            var mutId = TodoBackupService.DeterministicBackupImportId($"{subject}:mut", rec.Id);
            await _activeStore.MutateRecordAndEnqueueAsync(
                destTaskId,
                TodoRecordKind.Task,
                IsLocalOnly,
                createdAtMs,
                nowIso,
                _ => new MutationDraft(TodoJson.SerializeTaskValue(sanitizedTask)),
                mutationIdOverride: mutId,
                cancellationToken: cancellationToken).ConfigureAwait(false);
            tasksImported++;
        }

        return new TodoBackupImportOutcome(listsImported, tasksImported, skippedInvalid, skippedDuplicate);
    }

    public Task DeleteTaskAsync(string taskId, CancellationToken cancellationToken = default)
    {
        var (createdAtMs, nowIso) = AllocateStamp();
        return _activeStore.MutateRecordAndEnqueueAsync(
            taskId,
            TodoRecordKind.Task,
            IsLocalOnly,
            createdAtMs,
            nowIso,
            _ => new MutationDraft(null, IsDelete: true),
            cancellationToken: cancellationToken);
    }

    public async Task<int> GetMigratableGuestCountAsync(CancellationToken cancellationToken = default)
    {
        if (IsLocalOnly)
            return 0;

        await using var guestStore = new SqliteTodoStore(TodoPartitionKey.Guest(), _storageRoot);
        var guestRecords = await guestStore.GetAllRecordsAsync(includeDeleted: false, cancellationToken).ConfigureAwait(false);
        if (guestRecords.Count == 0)
            return 0;

        var count = 0;
        var uid = _activePartition.Subject;
        foreach (var guest in guestRecords)
        {
            var destId = TodoRecurrenceEngine.DeterministicMigrationId(uid, guest.Id);
            var existing = await _activeStore.GetRecordAsync(destId, cancellationToken).ConfigureAwait(false);
            if (existing is null)
                count++;
        }

        return count;
    }

    public async Task<GuestMigrationOutcome> MigrateGuestDataToActiveAccountAsync(CancellationToken cancellationToken = default)
    {
        if (IsLocalOnly)
            return new GuestMigrationOutcome(0, 0);

        await using var guestStore = new SqliteTodoStore(TodoPartitionKey.Guest(), _storageRoot);
        var guestRecords = await guestStore.GetAllRecordsAsync(includeDeleted: false, cancellationToken).ConfigureAwait(false);
        if (guestRecords.Count == 0)
            return new GuestMigrationOutcome(0, 0);

        var uid = _activePartition.Subject;
        var liveListIdMap = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        var listsMigrated = 0;
        var tasksMigrated = 0;

        var guestLists = guestRecords.Where(r => r.Kind == TodoRecordKind.List && !string.IsNullOrWhiteSpace(r.ValueJson)).ToList();
        var guestTasks = guestRecords.Where(r => r.Kind == TodoRecordKind.Task && !string.IsNullOrWhiteSpace(r.ValueJson)).ToList();

        foreach (var list in guestLists)
        {
            var destListId = TodoRecurrenceEngine.DeterministicMigrationId(uid, list.Id);
            var existing = await _activeStore.GetRecordAsync(destListId, cancellationToken).ConfigureAwait(false);
            if (existing is null)
            {
                var (createdAtMs, nowIso) = AllocateStamp();
                var mutId = TodoRecurrenceEngine.DeterministicMigrationId($"{uid}:mut", list.Id);
                await _activeStore.MutateRecordAndEnqueueAsync(
                    destListId,
                    TodoRecordKind.List,
                    localOnly: false,
                    createdAtMs,
                    nowIso,
                    _ => new MutationDraft(list.ValueJson),
                    mutationIdOverride: mutId,
                    cancellationToken).ConfigureAwait(false);
                liveListIdMap[list.Id] = destListId;
                listsMigrated++;
            }
            else if (existing.DeletedAt is null && existing.ValueJson is not null)
            {
                liveListIdMap[list.Id] = destListId;
            }
        }

        foreach (var task in guestTasks)
        {
            var destTaskId = TodoRecurrenceEngine.DeterministicMigrationId(uid, task.Id);
            var existing = await _activeStore.GetRecordAsync(destTaskId, cancellationToken).ConfigureAwait(false);
            if (existing is not null)
                continue;

            var parsedTask = TodoJson.ParseTaskValue(task.ValueJson);
            if (parsedTask is null)
                continue;

            var mappedListId = parsedTask.ListId is not null && liveListIdMap.TryGetValue(parsedTask.ListId, out var destList)
                ? destList
                : null;
            var migratedJson = string.Equals(parsedTask.ListId, mappedListId, StringComparison.OrdinalIgnoreCase)
                ? task.ValueJson!
                : TodoJson.SerializeTaskValue(parsedTask with { ListId = mappedListId });

            var (createdAtMs, nowIso) = AllocateStamp();
            var mutId = TodoRecurrenceEngine.DeterministicMigrationId($"{uid}:mut", task.Id);
            await _activeStore.MutateRecordAndEnqueueAsync(
                destTaskId,
                TodoRecordKind.Task,
                localOnly: false,
                createdAtMs,
                nowIso,
                _ => new MutationDraft(migratedJson),
                mutationIdOverride: mutId,
                cancellationToken).ConfigureAwait(false);
            tasksMigrated++;
        }

        return new GuestMigrationOutcome(listsMigrated, tasksMigrated);
    }

    public async Task<SyncRunResult?> SyncNowAsync(TodoSyncEngine syncEngine, CancellationToken cancellationToken = default)
    {
        if (IsLocalOnly)
            return null;

        return await syncEngine.SyncPartitionAsync(_activeStore, _activePartition.Subject, cancellationToken).ConfigureAwait(false);
    }

    public Task<IReadOnlyList<OutboxMutation>> GetOutboxAsync(CancellationToken cancellationToken = default) =>
        _activeStore.GetOutboxAsync(cancellationToken);

    private (long CreatedAtMs, string NowIso) AllocateStamp(long reserve = 1)
    {
        var nowMs = _nowMs();
        lock (_stampLock)
        {
            var createdAt = Math.Max(nowMs, _lastStampMs + 1);
            _lastStampMs = createdAt + Math.Max(0, reserve - 1);
            var iso = TodoJson.Iso8601NowString(DateTimeOffset.FromUnixTimeMilliseconds(createdAt));
            return (createdAt, iso);
        }
    }

    public async ValueTask DisposeAsync()
    {
        await _activeStore.DisposeAsync().ConfigureAwait(false);
    }
}
