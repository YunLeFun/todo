using YunTodo.Core.Backup;
using YunTodo.Core.Models;
using YunTodo.Core.Storage;
using YunTodo.Core.Sync;

namespace YunTodo.Core.Repository;

public sealed record TodoListItem(
    string Id,
    string Title,
    TodoListGroup? Group,
    long Version,
    int ActiveTaskCount
)
{
    public string? CreatedAt { get; init; }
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
                var order = prefs.ListOrderByGroup.GetValueOrDefault(kvp.Key) ?? [];
                var ranks = order.Select((id, index) => (id, index))
                    .ToDictionary(x => x.id, x => x.index, StringComparer.OrdinalIgnoreCase);
                var sortedLists = kvp.Value.Lists
                    .OrderBy(l => ranks.GetValueOrDefault(l.Id, int.MaxValue))
                    .ThenBy(l => l.Title, StringComparer.CurrentCultureIgnoreCase)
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
    string UpdatedAt,
    string? CreatedAt = null,
    string? LastActivityAt = null
)
{
    public string Title => Value.Title;
    public TodoStatus Status => Value.Status;
    public bool IsCompleted => Value.IsCompleted;
    public bool IsImportant => Value.IsImportant;
    public DateOnly? DueDate => Value.DueDate;
    public TodoDateTime? CompletedDateTime => Value.CompletedDateTime;
    public string? MyDayDate => Value.MyDayDate;
    public string? ListId => Value.ListId;
    public string NoteText => Value.Body?.Content ?? "";
    public IReadOnlyList<TodoChecklistItem> ChecklistItems => Value.ChecklistItems ?? [];
    public TodoRecurrence? Recurrence => Value.Recurrence;
    public IReadOnlyList<string> Tags => Value.Tags ?? [];
    public IReadOnlyList<TodoCloudAttachment> Attachments => Value.Attachments ?? [];
    public TodoDateTime? ReminderDateTime => Value.ReminderDateTime;
    public bool IsReminderOn => Value.IsReminderOn == true;
    public IReadOnlyList<TodoReminderEntry> AdditionalReminders => Value.AdditionalReminders ?? [];
    public IReadOnlyList<TodoReminderEntry> EffectiveReminders => TodoReminderNormalizer.GetEffectiveReminders(Value);
    public string CheckGlyph => IsCompleted ? "\uE73E" : "\uEA3A";
    public string StarGlyph => IsImportant ? "\uE735" : "\uE734";
    public bool IsInMyDay(DateOnly today) => string.Equals(MyDayDate, TodoJson.FormatDateKey(today), StringComparison.Ordinal);
    public bool IsDueToday(DateOnly today) => DueDate.HasValue && DueDate.Value == today;
    public bool IsDueTodayOrOverdue(DateOnly today) => DueDate.HasValue && DueDate.Value <= today;
    public bool IsCompletedToday(DateOnly today, TimeZoneInfo? localTimeZone = null)
    {
        if (!IsCompleted)
            return false;
        var completedAtUtc = CompletedCleanupTimestampHelper.ParseCompletedDateTime(CompletedDateTime);
        if (completedAtUtc is null)
            return false;
        var tz = localTimeZone ?? TimeZoneInfo.Local;
        var localDate = DateOnly.FromDateTime(TimeZoneInfo.ConvertTime(completedAtUtc.Value, tz).DateTime);
        return localDate == today;
    }
    public bool MatchesMyDayDisplayMode(DateOnly today, MyDayDisplayMode mode)
    {
        if (IsInMyDay(today))
            return true;
        return mode switch
        {
            MyDayDisplayMode.TodayOnly => IsDueToday(today),
            MyDayDisplayMode.ManualOnly => false,
            _ => IsDueToday(today) || (IsDueTodayOrOverdue(today) && (!IsCompleted || IsCompletedToday(today))),
        };
    }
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
    int OverdueCount = 0,
    long LoadSequence = 0,
    long PartitionGeneration = 0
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
    internal const string ListGroupPrefsMetaKey = "list_group_prefs";

    private readonly string _storageRoot;
    private readonly Func<long> _nowMs;
    private readonly Lock _stampLock = new();
    private readonly Lock _partitionStateLock = new();
    private long _lastStampMs;
    private long _partitionGeneration = 1;
    private int? _cachedMigratableGuestCount;
    private long _cachedMigratableGuestGen = -1;

    private TodoPartitionKey _activePartition = TodoPartitionKey.Guest();
    private SqliteTodoStore _activeStore;

    public TodoPartitionKey ActivePartition
    {
        get
        {
            lock (_partitionStateLock)
                return _activePartition;
        }
    }

    public long PartitionGeneration
    {
        get
        {
            lock (_partitionStateLock)
                return _partitionGeneration;
        }
    }

    public bool IsLocalOnly
    {
        get
        {
            lock (_partitionStateLock)
                return string.Equals(_activePartition.Subject, "guest", StringComparison.Ordinal);
        }
    }

    private (SqliteTodoStore Store, TodoPartitionKey Partition, long Generation, bool IsLocalOnly) SnapshotPartitionState()
    {
        lock (_partitionStateLock)
        {
            var isLocalOnly = string.Equals(_activePartition.Subject, "guest", StringComparison.Ordinal);
            return (_activeStore, _activePartition, _partitionGeneration, isLocalOnly);
        }
    }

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
        SqliteTodoStore? previousStore = null;
        SqliteTodoStore targetStore;

        lock (_partitionStateLock)
        {
            if (partition is not null && partition != _activePartition)
            {
                previousStore = _activeStore;
                _activePartition = partition;
                _activeStore = new SqliteTodoStore(_activePartition, _storageRoot);
                _partitionGeneration++;
                _cachedMigratableGuestCount = null;
                _cachedMigratableGuestGen = -1;
            }
            targetStore = _activeStore;
        }

        if (previousStore is not null)
            await previousStore.DisposeAsync().ConfigureAwait(false);

        await Task.Run(() => targetStore.InitializeAsync(cancellationToken), cancellationToken).ConfigureAwait(false);
    }

    public async Task SwitchPartitionAsync(TodoPartitionKey nextPartition, CancellationToken cancellationToken = default)
    {
        SqliteTodoStore? previousStore = null;
        SqliteTodoStore targetStore;

        lock (_partitionStateLock)
        {
            if (nextPartition == _activePartition)
                return;

            previousStore = _activeStore;
            _activePartition = nextPartition;
            _activeStore = new SqliteTodoStore(_activePartition, _storageRoot);
            _partitionGeneration++;
            _cachedMigratableGuestCount = null;
            _cachedMigratableGuestGen = -1;
            targetStore = _activeStore;
        }

        if (previousStore is not null)
            await previousStore.DisposeAsync().ConfigureAwait(false);

        await Task.Run(() => targetStore.InitializeAsync(cancellationToken), cancellationToken).ConfigureAwait(false);
    }

    public Task<TodoWorkspaceSnapshot> LoadSnapshotAsync(
        DateOnly today,
        CancellationToken cancellationToken = default,
        MyDayDisplayMode myDayMode = MyDayDisplayMode.IncludeOverdue)
    {
        var (store, partition, gen, isLocalOnly) = SnapshotPartitionState();
        return Task.Run(async () =>
        {
            var inputs = await store.LoadSnapshotInputsAsync(ListGroupPrefsMetaKey, cancellationToken).ConfigureAwait(false);

            var parsedLists = new List<(string Id, TodoListValue Value, long Version, string? CreatedAt)>();
            var tasks = new List<TodoTaskItem>();
            var listCounts = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);

            var myDayCount = 0;
            var importantCount = 0;
            var plannedCount = 0;
            var overdueCount = 0;
            var inboxCount = 0;
            var allActiveCount = 0;

            foreach (var rec in inputs.Records)
            {
                if (rec.Kind == TodoRecordKind.List)
                {
                    var listVal = TodoJson.ParseListValue(rec.ValueJson);
                    if (listVal is not null)
                        parsedLists.Add((rec.Id, listVal, rec.Version, rec.CreatedAt));
                }
                else
                {
                    var taskVal = TodoJson.ParseTaskValue(rec.ValueJson);
                    if (taskVal is null)
                        continue;

                    var item = new TodoTaskItem(rec.Id, taskVal, rec.Version, rec.UpdatedAt, rec.CreatedAt, rec.LastActivityAt);
                    tasks.Add(item);

                    if (!item.IsCompleted)
                    {
                        allActiveCount++;
                        if (!string.IsNullOrWhiteSpace(item.ListId))
                            listCounts[item.ListId!] = listCounts.TryGetValue(item.ListId!, out var c) ? c + 1 : 1;
                        else
                            inboxCount++;

                        if (item.MatchesMyDayDisplayMode(today, myDayMode))
                            myDayCount++;
                        if (item.IsImportant)
                            importantCount++;
                        if (item.DueDate is { } due)
                        {
                            plannedCount++;
                            if (due < today)
                                overdueCount++;
                        }
                    }
                }
            }

            var listItems = parsedLists
                .OrderBy(l => l.Value.Title, StringComparer.CurrentCultureIgnoreCase)
                .Select(l => new TodoListItem(
                    l.Id,
                    l.Value.Title,
                    l.Value.Group,
                    l.Version,
                    listCounts.TryGetValue(l.Id, out var c) ? c : 0) { CreatedAt = l.CreatedAt })
                .ToList();

            int migratableGuestCount;
            int? cachedGuest;
            lock (_partitionStateLock)
                cachedGuest = _cachedMigratableGuestGen == gen ? _cachedMigratableGuestCount : null;

            if (cachedGuest.HasValue)
            {
                migratableGuestCount = cachedGuest.Value;
            }
            else
            {
                migratableGuestCount = await ComputeMigratableGuestCountAsync(store, partition, isLocalOnly, cancellationToken).ConfigureAwait(false);
                lock (_partitionStateLock)
                {
                    if (_partitionGeneration == gen)
                    {
                        _cachedMigratableGuestCount = migratableGuestCount;
                        _cachedMigratableGuestGen = gen;
                    }
                }
            }

            var groupPrefs = ListGroupPreferences.Parse(inputs.GroupPrefsJson);

            return new TodoWorkspaceSnapshot(
                Partition: partition,
                Lists: listItems,
                Tasks: tasks,
                MyDayCount: myDayCount,
                ImportantCount: importantCount,
                PlannedCount: plannedCount,
                AllActiveCount: allActiveCount,
                InboxCount: inboxCount,
                PendingOutboxCount: inputs.PendingOutboxCount,
                Cursor: inputs.Cursor,
                LastSyncedAtMs: inputs.LastSyncedAtMs,
                MigratableGuestCount: migratableGuestCount,
                GroupPreferences: groupPrefs,
                OverdueCount: overdueCount,
                LoadSequence: inputs.ReadSequence,
                PartitionGeneration: gen);
        }, cancellationToken);
    }

    public Task<string> CreateListAsync(string title, CancellationToken cancellationToken = default)
    {
        var trimmed = title.Trim();
        if (string.IsNullOrEmpty(trimmed))
            throw new ArgumentException("清单名称不能为空", nameof(title));

        var (store, _, _, localOnly) = SnapshotPartitionState();
        var listId = Guid.NewGuid().ToString("D").ToLowerInvariant();
        var (createdAtMs, nowIso) = AllocateStamp();
        var json = TodoJson.SerializeListValue(new TodoListValue { Title = trimmed });

        return Task.Run(async () =>
        {
            await store.MutateRecordAndEnqueueAsync(
                listId,
                TodoRecordKind.List,
                localOnly,
                createdAtMs,
                nowIso,
                _ => new MutationDraft(json),
                cancellationToken: cancellationToken).ConfigureAwait(false);

            return listId;
        }, cancellationToken);
    }

    public Task RenameListAsync(string listId, string newTitle, CancellationToken cancellationToken = default)
    {
        var trimmed = newTitle.Trim();
        if (string.IsNullOrEmpty(trimmed))
            throw new ArgumentException("清单名称不能为空", nameof(newTitle));

        var (store, _, _, localOnly) = SnapshotPartitionState();
        var (createdAtMs, nowIso) = AllocateStamp();
        return Task.Run(() => store.MutateRecordAndEnqueueAsync(
            listId,
            TodoRecordKind.List,
            localOnly,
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
            cancellationToken: cancellationToken), cancellationToken);
    }

    public Task SetListGroupAsync(
        string listId,
        string? groupId,
        string? groupTitle,
        CancellationToken cancellationToken = default)
    {
        var normalizedGroupId = string.IsNullOrWhiteSpace(groupId) ? null : groupId.Trim().ToLowerInvariant();
        var trimmedGroupTitle = groupTitle?.Trim();
        var removeGroup = string.IsNullOrEmpty(normalizedGroupId) || string.IsNullOrEmpty(trimmedGroupTitle);

        var (store, _, _, localOnly) = SnapshotPartitionState();
        var (createdAtMs, nowIso) = AllocateStamp();

        return Task.Run(async () =>
        {
            await store.MutateRecordAndEnqueueAsync(
                listId,
                TodoRecordKind.List,
                localOnly,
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
                await ExpandGroupIfCollapsedAsync(store, normalizedGroupId, cancellationToken).ConfigureAwait(false);
        }, cancellationToken);
    }

    public async Task<bool> MoveSidebarItemAsync(
        SidebarItem item,
        SidebarTarget target,
        long expectedGeneration,
        CancellationToken cancellationToken = default)
    {
        var (store, _, generation, localOnly) = SnapshotPartitionState();
        if (generation != expectedGeneration) return false;

        SqliteTodoStore.SidebarEdit? Resolve(IReadOnlyList<StoredTodoRecord> records, ListGroupPreferences prefs)
        {
            if (generation != PartitionGeneration) return null;
            var layout = ReadListLayout(records, prefs);
            if (layout.Move(prefs, item, target) is not { } edit) return null;
            if (!edit.MembershipChanged)
                return new(edit.Preferences.MarkMoved([item.Key]));

            var record = records.FirstOrDefault(r => string.Equals(r.Id, item.Id, StringComparison.OrdinalIgnoreCase));
            if (record is null || TodoJson.ParseListValue(record.ValueJson) is not { } current) return null;
            var value = current with { Group = edit.Group };
            var (createdAtMs, nowIso) = AllocateStamp();
            var draft = new MutationDraft(TodoJson.SerializeListValue(value), RemoveGroup: edit.Group is null);
            return new(edit.Preferences.MarkMoved([item.Key]), new(record, draft, localOnly, createdAtMs, nowIso));
        }

        try
        {
            var result = await Task.Run(() => store.EditSidebarAsync(ListGroupPrefsMetaKey, readLists: true,
                Resolve, cancellationToken), cancellationToken).ConfigureAwait(false);
            return result.Applied;
        }
        catch (ObjectDisposedException) when (generation != PartitionGeneration)
        {
            return false;
        }
    }

    public Task<ListGroupPreferences> GetListGroupPreferencesAsync(CancellationToken cancellationToken = default)
    {
        var (store, _, _, _) = SnapshotPartitionState();
        return Task.Run(async () =>
        {
            var raw = await store.GetMetaValueAsync(ListGroupPrefsMetaKey, cancellationToken).ConfigureAwait(false);
            return ListGroupPreferences.Parse(raw);
        }, cancellationToken);
    }

    public Task<ListGroupPreferences> ToggleListGroupCollapsedAsync(string groupId, CancellationToken cancellationToken = default)
    {
        var (store, _, _, _) = SnapshotPartitionState();
        return Task.Run(() => EditGroupPreferencesAsync(store, prefs => prefs.WithToggledCollapsed(groupId),
            cancellationToken), cancellationToken);
    }

    public Task<ListGroupPreferences> SetListGroupCollapsedAsync(string groupId, bool collapsed, CancellationToken cancellationToken = default)
    {
        var (store, _, _, _) = SnapshotPartitionState();
        return Task.Run(() => EditGroupPreferencesAsync(store, prefs => prefs.WithCollapsed(groupId, collapsed),
            cancellationToken), cancellationToken);
    }

    public Task<ListGroupPreferences> MoveListGroupAsync(string groupId, int delta, CancellationToken cancellationToken = default) =>
        EditGroupOrderAsync((prefs, ids) => prefs.WithMovedGroup(groupId, delta, ids), cancellationToken);

    public Task<ListGroupPreferences> ReorderListGroupsAsync(IReadOnlyList<string> orderedIds, CancellationToken cancellationToken = default) =>
        EditGroupOrderAsync((prefs, ids) =>
        {
            var incoming = new HashSet<string>(orderedIds.Select(id => id.Trim()), StringComparer.OrdinalIgnoreCase);
            return prefs.WithReorderedGroups(orderedIds.Concat(ids.Where(id => !incoming.Contains(id))).ToList());
        }, cancellationToken);

    private Task<ListGroupPreferences> EditGroupOrderAsync(
        Func<ListGroupPreferences, IReadOnlyList<string>, ListGroupPreferences> update,
        CancellationToken cancellationToken)
    {
        var (store, _, _, _) = SnapshotPartitionState();
        return Task.Run(async () =>
        {
            var result = await store.EditSidebarAsync(ListGroupPrefsMetaKey, readLists: true, (records, prefs) =>
            {
                var ids = ReadListLayout(records, prefs).Groups.Select(b => b.GroupId).ToList();
                var next = update(prefs, ids);
                return next.ValueEquals(prefs) ? null : new(next.MarkMoved(next.GroupOrder.Select(id => $"group:{id}")));
            }, cancellationToken).ConfigureAwait(false);
            return result.Preferences;
        }, cancellationToken);
    }

    public Task<int> RenameListGroupAsync(string groupId, string newName, CancellationToken cancellationToken = default)
    {
        var normalizedGroupId = string.IsNullOrWhiteSpace(groupId) ? null : groupId.Trim();
        var trimmedName = newName.Trim();
        if (string.IsNullOrEmpty(normalizedGroupId) || string.IsNullOrEmpty(trimmedName))
            return Task.FromResult(0);

        var (store, _, _, localOnly) = SnapshotPartitionState();
        return Task.Run(async () =>
        {
            var records = await store.GetAllRecordsAsync(includeDeleted: false, cancellationToken).ConfigureAwait(false);
            var count = 0;
            foreach (var rec in records)
            {
                if (rec.Kind != TodoRecordKind.List || rec.DeletedAt is not null)
                    continue;
                var parsed = TodoJson.ParseListValue(rec.ValueJson);
                if (parsed?.Group is null || !string.Equals(parsed.Group.Id, normalizedGroupId, StringComparison.OrdinalIgnoreCase))
                    continue;

                var (createdAtMs, nowIso) = AllocateStamp();
                await store.MutateRecordAndEnqueueAsync(
                    rec.Id,
                    TodoRecordKind.List,
                    localOnly,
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
        }, cancellationToken);
    }

    public Task<int> UngroupListsAsync(string groupId, CancellationToken cancellationToken = default)
    {
        var normalizedGroupId = string.IsNullOrWhiteSpace(groupId) ? null : groupId.Trim();
        if (string.IsNullOrEmpty(normalizedGroupId))
            return Task.FromResult(0);

        var (store, _, _, localOnly) = SnapshotPartitionState();
        return Task.Run(async () =>
        {
            var records = await store.GetAllRecordsAsync(includeDeleted: false, cancellationToken).ConfigureAwait(false);
            var count = 0;
            foreach (var rec in records)
            {
                if (rec.Kind != TodoRecordKind.List || rec.DeletedAt is not null)
                    continue;
                var parsed = TodoJson.ParseListValue(rec.ValueJson);
                if (parsed?.Group is null || !string.Equals(parsed.Group.Id, normalizedGroupId, StringComparison.OrdinalIgnoreCase))
                    continue;

                var (createdAtMs, nowIso) = AllocateStamp();
                await store.MutateRecordAndEnqueueAsync(
                    rec.Id,
                    TodoRecordKind.List,
                    localOnly,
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
                await EditGroupPreferencesAsync(store, prefs => prefs.WithRemovedGroup(normalizedGroupId), cancellationToken)
                    .ConfigureAwait(false);
            return count;
        }, cancellationToken);
    }

    private static Task ExpandGroupIfCollapsedAsync(SqliteTodoStore store, string groupId, CancellationToken cancellationToken) =>
        EditGroupPreferencesAsync(store, prefs => prefs.WithCollapsed(groupId, false), cancellationToken);

    private static async Task<ListGroupPreferences> EditGroupPreferencesAsync(
        SqliteTodoStore store, Func<ListGroupPreferences, ListGroupPreferences> update, CancellationToken cancellationToken)
    {
        var result = await store.EditSidebarAsync(ListGroupPrefsMetaKey, readLists: false,
            (_, prefs) => new(update(prefs)), cancellationToken).ConfigureAwait(false);
        return result.Preferences;
    }

    private static ListSidebarLayout ReadListLayout(IReadOnlyList<StoredTodoRecord> records, ListGroupPreferences prefs)
    {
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
        return new ListSidebarLayout(listItems, prefs, updatedAtById);
    }

    public Task<bool> DeleteListAsync(string listId, bool deleteTasks = false, CancellationToken cancellationToken = default)
    {
        var (store, _, _, localOnly) = SnapshotPartitionState();
        var (createdAtMs, nowIso) = AllocateStamp(reserve: 1024);
        return Task.Run(
            () => store.DeleteListAsync(listId, deleteTasks, localOnly, createdAtMs, nowIso, cancellationToken),
            cancellationToken);
    }

    public Task<int> BatchDeleteTasksAsync(IReadOnlyList<string> taskIds, CancellationToken cancellationToken = default)
    {
        var (store, _, _, localOnly) = SnapshotPartitionState();
        var (createdAtMs, nowIso) = AllocateStamp(Math.Max(1, taskIds.Count));
        return Task.Run(
            () => store.BatchDeleteTasksAsync(taskIds, localOnly, createdAtMs, nowIso, cancellationToken),
            cancellationToken);
    }

    public Task<int> BatchMoveTasksToListAsync(
        IReadOnlyList<string> taskIds,
        string? targetListId,
        CancellationToken cancellationToken = default)
    {
        var (store, _, _, localOnly) = SnapshotPartitionState();
        var (createdAtMs, nowIso) = AllocateStamp(Math.Max(1, taskIds.Count));
        return Task.Run(
            () => store.BatchMoveTasksToListAsync(taskIds, targetListId, localOnly, createdAtMs, nowIso, cancellationToken),
            cancellationToken);
    }

    internal Task<bool> SaveTaskOrderAsync(
        IReadOnlyList<TodoTaskItem> tasks, int movedIndex, long expectedGeneration, CancellationToken cancellationToken)
    {
        var (store, _, generation, localOnly) = SnapshotPartitionState();
        if (generation != expectedGeneration)
            return Task.FromResult(false);

        // Preserve the displayed order even when dragging out of an automatic sort.
        const double step = 1024;
        var updates = new Dictionary<string, double>();
        var remaining = tasks.Where((_, i) => i != movedIndex).Select(t => t.Value.SortOrder).ToArray();
        if (remaining.All(x => x is double n && double.IsFinite(n))
            && remaining.Zip(remaining.Skip(1), (a, b) => a < b).All(x => x))
        {
            var left = movedIndex > 0 ? remaining[movedIndex - 1] : null;
            var right = movedIndex < remaining.Length ? remaining[movedIndex] : null;
            var rank = (left, right) switch
            {
                (double a, double b) when b - a >= 1e-4 => a / 2 + b / 2,
                (double a, null) => a + step,
                (null, double b) => b - step,
                _ => double.NaN,
            };
            if (double.IsFinite(rank) && (left is null || rank > left) && (right is null || rank < right))
                updates[tasks[movedIndex].Id] = rank;
        }
        if (updates.Count == 0)
            for (var i = 0; i < tasks.Count; i++)
                updates[tasks[i].Id] = (i + 1) * step;

        var (createdAtMs, nowIso) = AllocateStamp(updates.Count);
        return Task.Run(() => store.SaveTaskOrderAsync(tasks, updates, localOnly, createdAtMs, nowIso, cancellationToken),
            cancellationToken);
    }

    public Task<int> BatchSetTasksImportantAsync(
        IReadOnlyList<string> taskIds,
        bool important,
        CancellationToken cancellationToken = default)
    {
        var (store, _, _, localOnly) = SnapshotPartitionState();
        var (createdAtMs, nowIso) = AllocateStamp(Math.Max(1, taskIds.Count));
        return Task.Run(
            () => store.BatchSetTasksImportantAsync(taskIds, important, localOnly, createdAtMs, nowIso, cancellationToken),
            cancellationToken);
    }

    public Task<int> BatchSetTasksMyDayAsync(
        IReadOnlyList<string> taskIds,
        bool inMyDay,
        DateOnly today,
        CancellationToken cancellationToken = default)
    {
        var (store, _, _, localOnly) = SnapshotPartitionState();
        var (createdAtMs, nowIso) = AllocateStamp(Math.Max(1, taskIds.Count));
        return Task.Run(
            () => store.BatchSetTasksMyDayAsync(taskIds, inMyDay, today, localOnly, createdAtMs, nowIso, cancellationToken),
            cancellationToken);
    }

    public Task<int> BatchSetTasksCompletedAsync(
        IReadOnlyList<string> taskIds,
        bool completed,
        DateOnly today,
        CancellationToken cancellationToken = default)
    {
        var (store, partition, _, localOnly) = SnapshotPartitionState();
        var (createdAtMs, nowIso) = AllocateStamp(Math.Max(2, taskIds.Count * 2));
        return Task.Run(
            () => store.BatchSetTasksCompletedAsync(
                taskIds,
                completed,
                today,
                partition.Subject,
                localOnly,
                createdAtMs,
                nowIso,
                cancellationToken),
            cancellationToken);
    }

    public Task<string> CreateTaskAsync(
        string title,
        string? listId = null,
        bool important = false,
        DateOnly? dueDate = null,
        bool addToMyDay = false,
        DateOnly? today = null,
        CancellationToken cancellationToken = default,
        TodoDateTime? reminderDateTime = null,
        bool isReminderOn = false,
        IReadOnlyList<string>? tags = null)
    {
        var trimmed = title.Trim();
        if (string.IsNullOrEmpty(trimmed))
            throw new ArgumentException("待办标题不能为空", nameof(title));

        var (store, _, _, localOnly) = SnapshotPartitionState();
        var resolvedToday = today ?? DateOnly.FromDateTime(DateTime.Now);
        var taskId = Guid.NewGuid().ToString("D").ToLowerInvariant();
        var (createdAtMs, nowIso) = AllocateStamp();
        var hasReminder = isReminderOn && reminderDateTime is not null;

        var taskValue = new TodoTaskValue
        {
            Title = trimmed,
            Tags = tags is { Count: > 0 } ? tags : null,
            Status = TodoStatus.NotStarted,
            Importance = important ? TodoImportance.High : TodoImportance.Normal,
            ListId = string.IsNullOrWhiteSpace(listId) ? null : listId.Trim().ToLowerInvariant(),
            DueDateTime = dueDate.HasValue ? TodoJson.EncodeDueDate(dueDate.Value) : null,
            ReminderDateTime = hasReminder ? reminderDateTime : null,
            IsReminderOn = hasReminder ? true : null,
            MyDayDate = addToMyDay ? TodoJson.FormatDateKey(resolvedToday) : null,
        };

        var json = TodoJson.SerializeTaskValue(taskValue);
        return Task.Run(async () =>
        {
            await store.MutateRecordAndEnqueueAsync(
                taskId,
                TodoRecordKind.Task,
                localOnly,
                createdAtMs,
                nowIso,
                _ => new MutationDraft(json),
                cancellationToken: cancellationToken).ConfigureAwait(false);

            return taskId;
        }, cancellationToken);
    }

    public Task<RecurringCompletionOutcome?> ToggleTaskCompletedAsync(
        string taskId,
        DateOnly today,
        CancellationToken cancellationToken = default)
    {
        var (store, partition, _, localOnly) = SnapshotPartitionState();
        var (createdAtMs, nowIso) = AllocateStamp(reserve: 2);
        return Task.Run(
            () => store.CompleteTaskAtomicallyAsync(
                taskId,
                targetStatus: null,
                localOnly,
                today,
                partition.Subject,
                createdAtMs,
                nowIso,
                cancellationToken),
            cancellationToken);
    }

    public Task<bool> MarkTaskCompletedAsync(
        string taskId,
        DateOnly today,
        CancellationToken cancellationToken = default)
    {
        var (store, partition, _, localOnly) = SnapshotPartitionState();
        var (createdAtMs, nowIso) = AllocateStamp(reserve: 2);
        return Task.Run(
            () => store.MarkTaskCompletedAtomicallyAsync(
                taskId,
                today,
                localOnly,
                partition.Subject,
                createdAtMs,
                nowIso,
                cancellationToken),
            cancellationToken);
    }

    public Task ToggleTaskImportantAsync(string taskId, CancellationToken cancellationToken = default)
    {
        var (store, _, _, localOnly) = SnapshotPartitionState();
        var (createdAtMs, nowIso) = AllocateStamp();
        return Task.Run(() => store.MutateRecordAndEnqueueAsync(
            taskId,
            TodoRecordKind.Task,
            localOnly,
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
            cancellationToken: cancellationToken), cancellationToken);
    }

    public Task ToggleTaskMyDayAsync(string taskId, DateOnly today, CancellationToken cancellationToken = default)
    {
        var (store, _, _, localOnly) = SnapshotPartitionState();
        var todayKey = TodoJson.FormatDateKey(today);
        var (createdAtMs, nowIso) = AllocateStamp();
        return Task.Run(() => store.MutateRecordAndEnqueueAsync(
            taskId,
            TodoRecordKind.Task,
            localOnly,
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
            cancellationToken: cancellationToken), cancellationToken);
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
        IReadOnlyList<TodoReminderEntry>? additionalReminders = null,
        bool replaceAdditionalReminders = false,
        bool clearReminder = false,
        DateOnly? today = null,
        CancellationToken cancellationToken = default)
    {
        var (store, _, _, localOnly) = SnapshotPartitionState();
        var resolvedToday = today ?? DateOnly.FromDateTime(DateTime.Now);
        var (createdAtMs, nowIso) = AllocateStamp();

        return Task.Run(() => store.MutateRecordAndEnqueueAsync(
            taskId,
            TodoRecordKind.Task,
            localOnly,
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
                var nextAdditionalReminders = clearReminder || nextIsReminderOn == false
                    ? null
                    : replaceAdditionalReminders
                        ? (additionalReminders is { Count: > 0 } ? additionalReminders : null)
                        : current.AdditionalReminders;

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
                    AdditionalReminders = nextAdditionalReminders,
                    IsReminderOn = nextIsReminderOn,
                };

                return new MutationDraft(TodoJson.SerializeTaskValue(next));
            },
            cancellationToken: cancellationToken), cancellationToken);
    }

    public Task<bool> ToggleChecklistStepAsync(string taskId, string stepId, CancellationToken cancellationToken = default)
    {
        var (store, _, _, localOnly) = SnapshotPartitionState();
        var (createdAtMs, nowIso) = AllocateStamp();
        return Task.Run(async () =>
        {
            var newlyChecked = false;
            await store.MutateRecordAndEnqueueAsync(
                taskId, TodoRecordKind.Task, localOnly, createdAtMs, nowIso,
                existing =>
                {
                    var current = existing is { DeletedAt: null } ? TodoJson.ParseTaskValue(existing.ValueJson) : null;
                    if (current?.ChecklistItems is not { } steps)
                        return null;
                    var next = steps.ToList();
                    var index = next.FindIndex(step => string.Equals(step.Id, stepId, StringComparison.OrdinalIgnoreCase));
                    if (index < 0)
                        return null;
                    newlyChecked = !next[index].IsChecked;
                    next[index] = next[index] with { IsChecked = newlyChecked };
                    return new MutationDraft(TodoJson.SerializeTaskValue(current with { ChecklistItems = next }));
                },
                cancellationToken: cancellationToken).ConfigureAwait(false);
            return newlyChecked;
        }, cancellationToken);
    }

    public const int MaxChecklistStepLength = 512;

    public static int CountCodePoints(string text) => text.EnumerateRunes().Count();

    private static int ResolveChecklistTargetIndex(
        IReadOnlyList<TodoChecklistItem> list,
        string? expectedStepId,
        string? expectedOriginalDisplayName,
        int expectedOccurrence,
        bool wasUniqueId)
    {
        if (!string.IsNullOrEmpty(expectedStepId))
        {
            var matches = new List<int>();
            for (var i = 0; i < list.Count; i++)
            {
                if (string.Equals(list[i].Id, expectedStepId, StringComparison.Ordinal))
                    matches.Add(i);
            }
            if (wasUniqueId)
                return matches.Count == 1 ? matches[0] : -1;
            if (expectedOccurrence >= 0
                && expectedOccurrence < matches.Count
                && expectedOriginalDisplayName is not null
                && string.Equals(list[matches[expectedOccurrence]].DisplayName, expectedOriginalDisplayName, StringComparison.Ordinal))
            {
                return matches[expectedOccurrence];
            }
            return -1;
        }
        if (expectedOriginalDisplayName is not null)
        {
            var seen = 0;
            for (var i = 0; i < list.Count; i++)
            {
                if (string.IsNullOrEmpty(list[i].Id)
                    && string.Equals(list[i].DisplayName, expectedOriginalDisplayName, StringComparison.Ordinal))
                {
                    if (seen == expectedOccurrence)
                        return i;
                    seen++;
                }
            }
        }
        return -1;
    }

    public Task<bool> AddChecklistStepAsync(
        string taskId,
        string displayName,
        CancellationToken cancellationToken = default)
    {
        var trimmed = displayName.Trim();
        if (string.IsNullOrEmpty(trimmed) || CountCodePoints(trimmed) > MaxChecklistStepLength)
            return Task.FromResult(false);

        var (store, _, _, localOnly) = SnapshotPartitionState();
        var (createdAtMs, nowIso) = AllocateStamp();
        return Task.Run(async () =>
        {
            var changed = false;
            await store.MutateRecordAndEnqueueAsync(
                taskId,
                TodoRecordKind.Task,
                localOnly,
                createdAtMs,
                nowIso,
                existing =>
                {
                    var current = existing is { DeletedAt: null } ? TodoJson.ParseTaskValue(existing.ValueJson) : null;
                    if (current is null)
                        return null;
                    var next = (current.ChecklistItems ?? []).ToList();
                    next.Add(new TodoChecklistItem
                    {
                        Id = Guid.NewGuid().ToString("D").ToLowerInvariant(),
                        DisplayName = trimmed,
                        IsChecked = false,
                    });
                    changed = true;
                    return new MutationDraft(TodoJson.SerializeTaskValue(current with { ChecklistItems = next }));
                },
                cancellationToken: cancellationToken).ConfigureAwait(false);
            return changed;
        }, cancellationToken);
    }

    public Task<bool> RemoveChecklistStepAsync(
        string taskId,
        string? expectedStepId,
        string? expectedOriginalDisplayName,
        int expectedOccurrence,
        bool wasUniqueId = true,
        CancellationToken cancellationToken = default)
    {
        var (store, _, _, localOnly) = SnapshotPartitionState();
        var (createdAtMs, nowIso) = AllocateStamp();
        return Task.Run(async () =>
        {
            var changed = false;
            await store.MutateRecordAndEnqueueAsync(
                taskId,
                TodoRecordKind.Task,
                localOnly,
                createdAtMs,
                nowIso,
                existing =>
                {
                    var current = existing is { DeletedAt: null } ? TodoJson.ParseTaskValue(existing.ValueJson) : null;
                    var list = current?.ChecklistItems;
                    if (current is null || list is null || list.Count == 0)
                        return null;

                    var targetIdx = ResolveChecklistTargetIndex(
                        list,
                        expectedStepId,
                        expectedOriginalDisplayName,
                        expectedOccurrence,
                        wasUniqueId);
                    if (targetIdx < 0)
                        return null;

                    var next = list.ToList();
                    next.RemoveAt(targetIdx);
                    changed = true;
                    return new MutationDraft(TodoJson.SerializeTaskValue(current with { ChecklistItems = next }));
                },
                cancellationToken: cancellationToken).ConfigureAwait(false);
            return changed;
        }, cancellationToken);
    }

    public Task<bool> RenameChecklistStepAsync(
        string taskId,
        int index,
        string? expectedStepId,
        string newDisplayName,
        string? expectedOriginalDisplayName = null,
        int expectedOccurrence = 0,
        bool wasUniqueId = true,
        CancellationToken cancellationToken = default)
    {
        _ = index;
        var trimmed = newDisplayName.Trim();
        if (string.IsNullOrEmpty(trimmed) || CountCodePoints(trimmed) > MaxChecklistStepLength)
            return Task.FromResult(false);

        var (store, _, _, localOnly) = SnapshotPartitionState();
        var (createdAtMs, nowIso) = AllocateStamp();
        return Task.Run(async () =>
        {
            var changed = false;
            await store.MutateRecordAndEnqueueAsync(
                taskId,
                TodoRecordKind.Task,
                localOnly,
                createdAtMs,
                nowIso,
                existing =>
                {
                    var current = existing is { DeletedAt: null } ? TodoJson.ParseTaskValue(existing.ValueJson) : null;
                    var list = current?.ChecklistItems;
                    if (current is null || list is null || list.Count == 0)
                        return null;

                    var targetIdx = ResolveChecklistTargetIndex(
                        list,
                        expectedStepId,
                        expectedOriginalDisplayName,
                        expectedOccurrence,
                        wasUniqueId);
                    if (targetIdx < 0)
                        return null;

                    if (string.Equals(list[targetIdx].DisplayName, trimmed, StringComparison.Ordinal))
                        return null;

                    var next = list.ToList();
                    next[targetIdx] = next[targetIdx] with { DisplayName = trimmed };
                    changed = true;
                    return new MutationDraft(TodoJson.SerializeTaskValue(current with { ChecklistItems = next }));
                },
                cancellationToken: cancellationToken).ConfigureAwait(false);
            return changed;
        }, cancellationToken);
    }

    public Task<bool> MoveChecklistStepAsync(
        string taskId,
        int fromIndex,
        int toIndex,
        string? expectedStepId = null,
        DateOnly? today = null,
        CancellationToken cancellationToken = default)
    {
        var (store, _, _, localOnly) = SnapshotPartitionState();
        var (createdAtMs, nowIso) = AllocateStamp();
        _ = today;

        return Task.Run(async () =>
        {
            var changed = false;
            await store.MutateRecordAndEnqueueAsync(
                taskId,
                TodoRecordKind.Task,
                localOnly,
                createdAtMs,
                nowIso,
                existing =>
                {
                    var current = existing is { DeletedAt: null } ? TodoJson.ParseTaskValue(existing.ValueJson) : null;
                    var list = current?.ChecklistItems;
                    if (current is null || list is null || list.Count <= 1)
                        return null;

                    var sourceIdx = -1;
                    if (!string.IsNullOrEmpty(expectedStepId))
                    {
                        var matches = 0;
                        var firstMatch = -1;
                        for (var i = 0; i < list.Count; i++)
                        {
                            if (string.Equals(list[i].Id, expectedStepId, StringComparison.Ordinal))
                            {
                                matches++;
                                firstMatch = i;
                            }
                        }
                        if (matches == 1)
                            sourceIdx = firstMatch;
                        else if (matches > 1 && fromIndex >= 0 && fromIndex < list.Count)
                            sourceIdx = fromIndex;
                        else
                            return null;
                    }
                    else if (fromIndex >= 0 && fromIndex < list.Count)
                    {
                        sourceIdx = fromIndex;
                    }
                    else
                    {
                        return null;
                    }

                    var targetIdx = Math.Clamp(toIndex, 0, list.Count - 1);
                    if (sourceIdx == targetIdx)
                        return null;

                    var reordered = list.ToList();
                    var moved = reordered[sourceIdx];
                    reordered.RemoveAt(sourceIdx);
                    reordered.Insert(targetIdx, moved);
                    changed = true;

                    var next = current with { ChecklistItems = reordered };
                    return new MutationDraft(TodoJson.SerializeTaskValue(next));
                },
                cancellationToken: cancellationToken).ConfigureAwait(false);
            return changed;
        }, cancellationToken);
    }

    public Task<bool> CommitChecklistOrderAsync(
        string taskId,
        IReadOnlyList<string>? orderedUniqueIds,
        IReadOnlyList<TodoChecklistItem> fallbackItems,
        DateOnly? today = null,
        CancellationToken cancellationToken = default)
    {
        var (store, _, _, localOnly) = SnapshotPartitionState();
        var (createdAtMs, nowIso) = AllocateStamp();
        _ = today;

        return Task.Run(async () =>
        {
            var changed = false;
            await store.MutateRecordAndEnqueueAsync(
                taskId,
                TodoRecordKind.Task,
                localOnly,
                createdAtMs,
                nowIso,
                existing =>
                {
                    var current = existing is { DeletedAt: null } ? TodoJson.ParseTaskValue(existing.ValueJson) : null;
                    var existingList = current?.ChecklistItems;
                    if (current is null || existingList is null || existingList.Count <= 1)
                        return null;

                    List<TodoChecklistItem> nextList;
                    if (orderedUniqueIds is { Count: > 0 })
                    {
                        var remaining = existingList.ToList();
                        nextList = new List<TodoChecklistItem>(existingList.Count);
                        foreach (var id in orderedUniqueIds)
                        {
                            if (string.IsNullOrEmpty(id))
                                continue;
                            var matchIdx = remaining.FindIndex(item => string.Equals(item.Id, id, StringComparison.Ordinal));
                            if (matchIdx >= 0)
                            {
                                nextList.Add(remaining[matchIdx]);
                                remaining.RemoveAt(matchIdx);
                            }
                        }
                        // Preserve any concurrently added remote steps at the end.
                        nextList.AddRange(remaining);
                    }
                    else
                    {
                        var knownIds = new HashSet<string>(
                            fallbackItems.Select(i => i.Id).Where(id => !string.IsNullOrEmpty(id))!,
                            StringComparer.Ordinal);
                        nextList = fallbackItems.ToList();
                        foreach (var item in existingList)
                        {
                            if (!string.IsNullOrEmpty(item.Id) && !knownIds.Contains(item.Id))
                                nextList.Add(item);
                        }
                    }

                    if (!SharedLists.SharedChecklistHelper.HasOrderOrContentChanged(existingList, nextList))
                        return null;

                    changed = true;
                    var next = current with { ChecklistItems = nextList };
                    return new MutationDraft(TodoJson.SerializeTaskValue(next));
                },
                cancellationToken: cancellationToken).ConfigureAwait(false);
            return changed;
        }, cancellationToken);
    }

    public async Task<TodoTaskItem?> GetTaskAsync(string taskId, CancellationToken cancellationToken = default)
    {
        var (store, _, generation, _) = SnapshotPartitionState();
        var record = await store.GetRecordAsync(taskId, cancellationToken).ConfigureAwait(false);
        if (generation != PartitionGeneration || record is not { Kind: TodoRecordKind.Task, DeletedAt: null }
            || TodoJson.ParseTaskValue(record.ValueJson) is not { } value)
            return null;
        return new TodoTaskItem(record.Id, value, record.Version, record.UpdatedAt, record.CreatedAt, record.LastActivityAt);
    }

    public async Task SnoozeTaskReminderAsync(
        string taskId,
        DateTimeOffset snoozeUntilUtc,
        string? reminderId = null,
        CancellationToken cancellationToken = default)
    {
        var existing = await GetTaskAsync(taskId, cancellationToken).ConfigureAwait(false);
        if (existing is null)
            return;
        var targetId = string.IsNullOrWhiteSpace(reminderId)
            ? TodoReminderEntry.PrimaryId
            : reminderId.Trim();
        var snoozedIso = snoozeUntilUtc.ToUniversalTime().ToString("O");
        var current = existing.EffectiveReminders;
        var replaced = false;
        var updated = new List<TodoReminderEntry>(current.Count + 1);
        foreach (var entry in current)
        {
            if (string.Equals(entry.Id, targetId, StringComparison.Ordinal))
            {
                replaced = true;
                updated.Add(new TodoReminderEntry { Id = entry.Id, DateTime = snoozedIso, TimeZone = "UTC" });
            }
            else
            {
                updated.Add(entry);
            }
        }
        if (!replaced)
        {
            var newId = string.Equals(targetId, TodoReminderEntry.PrimaryId, StringComparison.OrdinalIgnoreCase)
                ? TodoReminderEntry.PrimaryId
                : targetId;
            updated.Add(new TodoReminderEntry { Id = newId, DateTime = snoozedIso, TimeZone = "UTC" });
        }
        var normalized = TodoReminderNormalizer.Normalize(updated);
        await UpdateTaskDetailsAsync(
            taskId,
            reminderDateTime: normalized.Primary,
            isReminderOn: normalized.IsReminderOn,
            additionalReminders: normalized.Additional,
            replaceAdditionalReminders: true,
            clearReminder: !normalized.IsReminderOn,
            cancellationToken: cancellationToken).ConfigureAwait(false);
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

    public Task<IReadOnlyDictionary<string, DateOnly?>> BatchUpdateOverdueDueDateAsync(
        IReadOnlyList<string> taskIds,
        DateOnly? nextDueDate,
        DateOnly today,
        CancellationToken cancellationToken = default)
    {
        var (store, _, _, localOnly) = SnapshotPartitionState();
        var (createdAtMs, nowIso) = AllocateStamp(Math.Max(1, taskIds.Count));
        return Task.Run<IReadOnlyDictionary<string, DateOnly?>>(
            async () => await store.BatchUpdateTasksDueDateAsync(
                taskIds,
                nextDueDate,
                onlyOverdue: true,
                today,
                localOnly,
                createdAtMs,
                nowIso,
                cancellationToken).ConfigureAwait(false),
            cancellationToken);
    }

    public Task<int> RestoreTasksDueDatesAsync(
        IReadOnlyDictionary<string, DateOnly?> previousByTaskId,
        CancellationToken cancellationToken = default)
    {
        var (store, _, _, localOnly) = SnapshotPartitionState();
        var (createdAtMs, nowIso) = AllocateStamp(Math.Max(1, previousByTaskId.Count));
        return Task.Run(
            () => store.RestoreTasksDueDatesAsync(
                previousByTaskId,
                localOnly,
                createdAtMs,
                nowIso,
                cancellationToken),
            cancellationToken);
    }

    public static IReadOnlyList<TodoTaskItem> ComputeMyDaySuggestions(
        IEnumerable<TodoTaskItem> allTasks,
        DateOnly today,
        int limit = 20,
        MyDayDisplayMode myDayMode = MyDayDisplayMode.IncludeOverdue)
    {
        return allTasks
            .Where(t => !t.IsCompleted && !t.MatchesMyDayDisplayMode(today, myDayMode))
            .OrderByDescending(t => t.DueDate.HasValue && t.DueDate.Value <= today)
            .ThenByDescending(t => t.IsImportant)
            .ThenBy(t => t.DueDate ?? DateOnly.MaxValue)
            .ThenByDescending(t => t.UpdatedAt, StringComparer.Ordinal)
            .Take(Math.Max(1, limit))
            .ToList();
    }

    public Task<bool> ApplyServerRecordAsync(SyncRecord serverRecord, CancellationToken cancellationToken = default)
    {
        var (store, _, _, _) = SnapshotPartitionState();
        return Task.Run(() => store.UpsertAuthoritativeRecordAsync(serverRecord, cancellationToken), cancellationToken);
    }

    public Task<string> ExportBackupJsonAsync(CancellationToken cancellationToken = default)
    {
        var (store, _, _, _) = SnapshotPartitionState();
        return Task.Run(async () =>
        {
            var activeRecords = await store.GetAllRecordsAsync(includeDeleted: false, cancellationToken).ConfigureAwait(false);
            return TodoBackupService.SerializeExport(activeRecords);
        }, cancellationToken);
    }

    public Task<TodoBackupImportOutcome> ImportBackupJsonAsync(
        string rawJson,
        CancellationToken cancellationToken = default)
    {
        var (store, partition, _, localOnly) = SnapshotPartitionState();
        return Task.Run(async () =>
        {
            var backup = TodoBackupService.ParseBackupJson(rawJson);
            var subject = partition.Subject;
            var listIdMap = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);

            var listsImported = 0;
            var tasksImported = 0;
            var skippedInvalid = 0;
            var skippedDuplicate = 0;

            var existingIds = await store.GetAllRecordIdsAsync(cancellationToken).ConfigureAwait(false);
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

                if (existingIds.Contains(destListId))
                {
                    skippedDuplicate++;
                    continue;
                }

                var (createdAtMs, nowIso) = AllocateStamp();
                var mutId = TodoBackupService.DeterministicBackupImportId($"{subject}:mut", rec.Id);
                await store.MutateRecordAndEnqueueAsync(
                    destListId,
                    TodoRecordKind.List,
                    localOnly,
                    createdAtMs,
                    nowIso,
                    _ => new MutationDraft(TodoJson.SerializeListValue(parsedList)),
                    mutationIdOverride: mutId,
                    cancellationToken: cancellationToken).ConfigureAwait(false);
                existingIds.Add(destListId);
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
                if (existingIds.Contains(destTaskId))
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
                await store.MutateRecordAndEnqueueAsync(
                    destTaskId,
                    TodoRecordKind.Task,
                    localOnly,
                    createdAtMs,
                    nowIso,
                    _ => new MutationDraft(TodoJson.SerializeTaskValue(sanitizedTask)),
                    mutationIdOverride: mutId,
                    cancellationToken: cancellationToken).ConfigureAwait(false);
                existingIds.Add(destTaskId);
                tasksImported++;
            }

            return new TodoBackupImportOutcome(listsImported, tasksImported, skippedInvalid, skippedDuplicate);
        }, cancellationToken);
    }

    public Task DeleteTaskAsync(string taskId, CancellationToken cancellationToken = default)
    {
        var (store, _, _, localOnly) = SnapshotPartitionState();
        var (createdAtMs, nowIso) = AllocateStamp();
        return Task.Run(() => store.MutateRecordAndEnqueueAsync(
            taskId,
            TodoRecordKind.Task,
            localOnly,
            createdAtMs,
            nowIso,
            _ => new MutationDraft(null, IsDelete: true),
            cancellationToken: cancellationToken), cancellationToken);
    }

    public Task<int> GetMigratableGuestCountAsync(CancellationToken cancellationToken = default)
    {
        var (store, partition, _, isLocalOnly) = SnapshotPartitionState();
        return Task.Run(
            () => ComputeMigratableGuestCountAsync(store, partition, isLocalOnly, cancellationToken),
            cancellationToken);
    }

    private async Task<int> ComputeMigratableGuestCountAsync(
        SqliteTodoStore destinationStore,
        TodoPartitionKey partition,
        bool isLocalOnly,
        CancellationToken cancellationToken)
    {
        if (isLocalOnly)
            return 0;

        await using var guestStore = new SqliteTodoStore(TodoPartitionKey.Guest(), _storageRoot);
        if (!guestStore.DatabaseFileExists)
            return 0;

        var guestRecords = await guestStore.GetAllRecordsAsync(includeDeleted: false, cancellationToken).ConfigureAwait(false);
        if (guestRecords.Count == 0)
            return 0;

        var existingIds = await destinationStore.GetAllRecordIdsAsync(cancellationToken).ConfigureAwait(false);
        var count = 0;
        var uid = partition.Subject;
        foreach (var guest in guestRecords)
        {
            var destId = TodoRecurrenceEngine.DeterministicMigrationId(uid, guest.Id);
            if (!existingIds.Contains(destId))
                count++;
        }

        return count;
    }

    public Task<GuestMigrationOutcome> MigrateGuestDataToActiveAccountAsync(CancellationToken cancellationToken = default)
    {
        var (store, partition, gen, isLocalOnly) = SnapshotPartitionState();
        return Task.Run(async () =>
        {
            if (isLocalOnly)
                return new GuestMigrationOutcome(0, 0);

            await using var guestStore = new SqliteTodoStore(TodoPartitionKey.Guest(), _storageRoot);
            if (!guestStore.DatabaseFileExists)
                return new GuestMigrationOutcome(0, 0);

            var guestRecords = await guestStore.GetAllRecordsAsync(includeDeleted: false, cancellationToken).ConfigureAwait(false);
            if (guestRecords.Count == 0)
                return new GuestMigrationOutcome(0, 0);

            var uid = partition.Subject;
            var liveListIdMap = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            var listsMigrated = 0;
            var tasksMigrated = 0;

            var existingRecords = await store.GetAllRecordsAsync(includeDeleted: true, cancellationToken).ConfigureAwait(false);
            var existingById = existingRecords.ToDictionary(r => r.Id, StringComparer.OrdinalIgnoreCase);

            var guestLists = guestRecords.Where(r => r.Kind == TodoRecordKind.List && !string.IsNullOrWhiteSpace(r.ValueJson)).ToList();
            var guestTasks = guestRecords.Where(r => r.Kind == TodoRecordKind.Task && !string.IsNullOrWhiteSpace(r.ValueJson)).ToList();

            foreach (var list in guestLists)
            {
                var destListId = TodoRecurrenceEngine.DeterministicMigrationId(uid, list.Id);
                if (!existingById.TryGetValue(destListId, out var existing))
                {
                    var (createdAtMs, nowIso) = AllocateStamp();
                    var mutId = TodoRecurrenceEngine.DeterministicMigrationId($"{uid}:mut", list.Id);
                    await store.MutateRecordAndEnqueueAsync(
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
                if (existingById.ContainsKey(destTaskId))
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
                await store.MutateRecordAndEnqueueAsync(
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

            lock (_partitionStateLock)
            {
                if (_partitionGeneration == gen)
                {
                    _cachedMigratableGuestCount = 0;
                    _cachedMigratableGuestGen = gen;
                }
            }

            return new GuestMigrationOutcome(listsMigrated, tasksMigrated);
        }, cancellationToken);
    }

    public async Task<SyncRunResult?> SyncNowAsync(TodoSyncEngine syncEngine, CancellationToken cancellationToken = default)
    {
        var (store, partition, _, isLocalOnly) = SnapshotPartitionState();
        if (isLocalOnly || !string.Equals(partition.DeploymentKey, syncEngine.DeploymentKey, StringComparison.Ordinal))
            return null;

        return await syncEngine.SyncPartitionAsync(store, partition.Subject, cancellationToken).ConfigureAwait(false);
    }

    public async Task<CompletedCleanupExecutionSummary> PreviewCompletedCleanupAsync(
        CompletedCleanupPreset preset,
        YunTodo.Core.Sync.ITodoApiClient? apiClient,
        DateTimeOffset? nowOverride = null,
        CancellationToken cancellationToken = default)
    {
        var (store, partition, _, isLocalOnly) = SnapshotPartitionState();
        if (!isLocalOnly && apiClient is not null && string.Equals(partition.DeploymentKey, apiClient.DeploymentKey, StringComparison.Ordinal))
        {
            var res = await apiClient.CleanupCompletedTasksAsync(
                new CompletedCleanupRequest
                {
                    Mode = preset.Mode(),
                    OlderThanDays = preset.OlderThanDays(),
                    DryRun = true,
                },
                partition.Subject,
                cancellationToken).ConfigureAwait(false);
            return new CompletedCleanupExecutionSummary(
                MatchedCount: res.MatchedCount,
                DeletedCount: 0,
                AffectedAttachmentCount: res.AffectedAttachmentCount,
                IsCloud: true);
        }

        var now = nowOverride ?? DateTimeOffset.UtcNow;
        var records = await store.GetAllRecordsAsync(includeDeleted: false, cancellationToken).ConfigureAwait(false);
        var matchedCount = records
            .Where(r => r.Kind == TodoRecordKind.Task && r.ValueJson is not null)
            .Count(r =>
            {
                var value = TodoJson.ParseTaskValue(r.ValueJson!);
                return value is not null && CompletedCleanupTimestampHelper.MatchesPreset(value, r.UpdatedAt, preset, now);
            });
        return new CompletedCleanupExecutionSummary(
            MatchedCount: matchedCount,
            DeletedCount: 0,
            AffectedAttachmentCount: 0,
            IsCloud: false);
    }

    public async Task<CompletedCleanupExecutionSummary> ExecuteCompletedCleanupAsync(
        CompletedCleanupPreset preset,
        YunTodo.Core.Sync.ITodoApiClient? apiClient,
        TodoSyncEngine? syncEngine,
        DateTimeOffset? nowOverride = null,
        CancellationToken cancellationToken = default)
    {
        var (store, partition, _, isLocalOnly) = SnapshotPartitionState();
        if (!isLocalOnly && apiClient is not null && string.Equals(partition.DeploymentKey, apiClient.DeploymentKey, StringComparison.Ordinal))
        {
            if (syncEngine is not null)
            {
                try
                {
                    await syncEngine.SyncPartitionAsync(store, partition.Subject, cancellationToken).ConfigureAwait(false);
                }
                catch
                {
                    // Best-effort pre-sync; server enforces status == 'completed'.
                }
            }

            var matchedCount = 0;
            var deletedCount = 0;
            var affectedAttachmentCount = 0;
            for (var round = 0; round < 100; round++)
            {
                var (_, currentPartition, _, _) = SnapshotPartitionState();
                if (!string.Equals(currentPartition.Subject, partition.Subject, StringComparison.Ordinal))
                    throw new SessionSwitchedException("账号已切换，已停止清理。");

                var res = await apiClient.CleanupCompletedTasksAsync(
                    new CompletedCleanupRequest
                    {
                        Mode = preset.Mode(),
                        OlderThanDays = preset.OlderThanDays(),
                        DryRun = false,
                        Limit = 200,
                    },
                    partition.Subject,
                    cancellationToken).ConfigureAwait(false);
                if (round == 0)
                    matchedCount = res.MatchedCount;
                deletedCount += res.DeletedCount;
                affectedAttachmentCount += res.AffectedAttachmentCount;
                if (!res.HasMore || res.DeletedCount == 0)
                    break;
            }

            if (syncEngine is not null)
            {
                try
                {
                    await syncEngine.SyncPartitionAsync(store, partition.Subject, cancellationToken).ConfigureAwait(false);
                }
                catch
                {
                    // Best-effort post-sync.
                }
            }

            return new CompletedCleanupExecutionSummary(
                MatchedCount: matchedCount,
                DeletedCount: deletedCount,
                AffectedAttachmentCount: affectedAttachmentCount,
                IsCloud: true);
        }

        var now = nowOverride ?? DateTimeOffset.UtcNow;
        var records = await store.GetAllRecordsAsync(includeDeleted: false, cancellationToken).ConfigureAwait(false);
        var targets = records
            .Where(r => r.Kind == TodoRecordKind.Task && r.ValueJson is not null)
            .Select(r => (Record: r, Value: TodoJson.ParseTaskValue(r.ValueJson!)))
            .Where(x => x.Value is not null && CompletedCleanupTimestampHelper.MatchesPreset(x.Value!, x.Record.UpdatedAt, preset, now))
            .OrderBy(x => CompletedCleanupTimestampHelper.ResolveCompletedTimestamp(x.Value!, x.Record.UpdatedAt))
            .ThenBy(x => x.Record.Id, StringComparer.Ordinal)
            .Select(x => x.Record.Id)
            .ToList();

        foreach (var taskId in targets)
        {
            await DeleteTaskAsync(taskId, cancellationToken).ConfigureAwait(false);
        }

        return new CompletedCleanupExecutionSummary(
            MatchedCount: targets.Count,
            DeletedCount: targets.Count,
            AffectedAttachmentCount: 0,
            IsCloud: false);
    }

    public Task<IReadOnlyList<OutboxMutation>> GetOutboxAsync(CancellationToken cancellationToken = default)
    {
        var (store, _, _, _) = SnapshotPartitionState();
        return Task.Run(() => store.GetOutboxAsync(cancellationToken), cancellationToken);
    }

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
        SqliteTodoStore store;
        lock (_partitionStateLock)
        {
            store = _activeStore;
        }
        await store.DisposeAsync().ConfigureAwait(false);
    }
}
