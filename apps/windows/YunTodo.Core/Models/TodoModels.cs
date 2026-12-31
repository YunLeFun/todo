using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;

namespace YunTodo.Core.Models;

[JsonConverter(typeof(JsonStringEnumConverter<TodoStatus>))]
public enum TodoStatus
{
    [JsonStringEnumMemberName("notStarted")]
    NotStarted,
    [JsonStringEnumMemberName("inProgress")]
    InProgress,
    [JsonStringEnumMemberName("completed")]
    Completed,
    [JsonStringEnumMemberName("waitingOnOthers")]
    WaitingOnOthers,
    [JsonStringEnumMemberName("deferred")]
    Deferred,
}

public static class TodoStatusPresentation
{
    public static string GetDisplayLabel(TodoStatus status) => status switch
    {
        TodoStatus.NotStarted => "未开始",
        TodoStatus.InProgress => "进行中",
        TodoStatus.Completed => "已完成",
        TodoStatus.WaitingOnOthers => "等待他人",
        TodoStatus.Deferred => "已推迟",
        _ => "未开始",
    };

    public static string? GetSecondaryBadgeLabel(TodoStatus status) => status switch
    {
        TodoStatus.InProgress or TodoStatus.WaitingOnOthers or TodoStatus.Deferred => GetDisplayLabel(status),
        _ => null,
    };

    public static bool HasSecondaryBadge(TodoStatus status) =>
        GetSecondaryBadgeLabel(status) is not null;

    public static TodoStatus ResolveDisplayedStatus(TodoStatus status, bool isVisuallyCompleted) =>
        isVisuallyCompleted ? TodoStatus.Completed : status;

    public static bool HasTaskRowMetadata(TodoStatus displayedStatus, params bool[] otherFlags)
    {
        if (HasSecondaryBadge(displayedStatus))
            return true;
        foreach (var flag in otherFlags)
        {
            if (flag)
                return true;
        }
        return false;
    }
}

[JsonConverter(typeof(JsonStringEnumConverter<TodoImportance>))]
public enum TodoImportance
{
    [JsonStringEnumMemberName("low")]
    Low,
    [JsonStringEnumMemberName("normal")]
    Normal,
    [JsonStringEnumMemberName("high")]
    High,
}

[JsonConverter(typeof(JsonStringEnumConverter<TodoRecordKind>))]
public enum TodoRecordKind
{
    [JsonStringEnumMemberName("list")]
    List,
    [JsonStringEnumMemberName("task")]
    Task,
}

public enum TodoRecurrencePreset
{
    None,
    Daily,
    Weekdays,
    Weekly,
    Monthly,
    Yearly,
}

public sealed record TodoListGroup
{
    [JsonPropertyName("id")]
    public required string Id { get; init; }

    [JsonPropertyName("name")]
    public required string Name { get; init; }
}

/// <summary>
/// Native clients must always serialize the full list object (including Group when present
/// or explicitly omitted when ungrouped) because server omitted-group preservation is Web-only.
/// </summary>
public sealed record TodoListValue
{
    [JsonPropertyName("title")]
    public required string Title { get; init; }

    [JsonPropertyName("group")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public TodoListGroup? Group { get; init; }

    [JsonExtensionData]
    public Dictionary<string, JsonElement>? AdditionalProperties { get; init; }
}

public sealed record TodoDateTime
{
    [JsonPropertyName("dateTime")]
    public required string DateTime { get; init; }

    [JsonPropertyName("timeZone")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? TimeZone { get; init; }
}

public sealed record TodoReminderEntry
{
    public const string PrimaryId = "primary";
    public const int MaxPerTask = 5;

    [JsonPropertyName("id")]
    public required string Id { get; init; }

    [JsonPropertyName("dateTime")]
    public required string DateTime { get; init; }

    [JsonPropertyName("timeZone")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? TimeZone { get; init; }

    public TodoDateTime AsDateTime() => new() { DateTime = DateTime, TimeZone = TimeZone };
}

public sealed record NormalizedRemindersResult(
    bool IsReminderOn,
    TodoDateTime? Primary,
    IReadOnlyList<TodoReminderEntry> Additional);

public static class TodoReminderNormalizer
{
    private sealed record Candidate(
        TodoReminderEntry Entry,
        int Order,
        DateTimeOffset? InstantUtc,
        string FallbackKey);

    public static IReadOnlyList<TodoReminderEntry> GetEffectiveReminders(TodoTaskValue task)
    {
        if (task.IsReminderOn == false)
            return [];

        var candidates = new List<Candidate>();
        var order = 0;

        if (task.ReminderDateTime is { } primary && !string.IsNullOrWhiteSpace(primary.DateTime))
        {
            var dt = primary.DateTime.Trim();
            var tz = string.IsNullOrWhiteSpace(primary.TimeZone) ? null : primary.TimeZone.Trim();
            DateTimeOffset? instant = TodoReminderSelection.TryParseReminderUtc(new TodoDateTime { DateTime = dt, TimeZone = tz }, out var utc)
                ? utc
                : null;
            candidates.Add(new Candidate(
                new TodoReminderEntry { Id = TodoReminderEntry.PrimaryId, DateTime = dt, TimeZone = tz },
                order++,
                instant,
                $"{dt}|{tz ?? ""}"));
        }

        if (task.AdditionalReminders is { Count: > 0 })
        {
            foreach (var raw in task.AdditionalReminders)
            {
                if (raw is null || string.IsNullOrWhiteSpace(raw.DateTime))
                    continue;
                var dt = raw.DateTime.Trim();
                var tz = string.IsNullOrWhiteSpace(raw.TimeZone) ? null : raw.TimeZone.Trim();
                var rawId = raw.Id?.Trim() ?? "";
                var id = !string.IsNullOrEmpty(rawId) && !string.Equals(rawId, TodoReminderEntry.PrimaryId, StringComparison.OrdinalIgnoreCase)
                    ? rawId
                    : $"rem-{order + 1}";
                DateTimeOffset? instant = TodoReminderSelection.TryParseReminderUtc(new TodoDateTime { DateTime = dt, TimeZone = tz }, out var utc)
                    ? utc
                    : null;
                candidates.Add(new Candidate(
                    new TodoReminderEntry { Id = id, DateTime = dt, TimeZone = tz },
                    order++,
                    instant,
                    $"{dt}|{tz ?? ""}"));
            }
        }

        return DedupAndSort(candidates)
            .Take(TodoReminderEntry.MaxPerTask)
            .Select(c => c.Entry)
            .ToArray();
    }

    public static NormalizedRemindersResult Normalize(IEnumerable<TodoReminderEntry> entries)
    {
        var candidates = new List<Candidate>();
        var order = 0;

        foreach (var raw in entries)
        {
            if (raw is null || string.IsNullOrWhiteSpace(raw.DateTime))
                continue;
            var dt = raw.DateTime.Trim();
            var tz = string.IsNullOrWhiteSpace(raw.TimeZone) ? null : raw.TimeZone.Trim();
            var rawId = raw.Id?.Trim() ?? "";
            DateTimeOffset? instant = TodoReminderSelection.TryParseReminderUtc(new TodoDateTime { DateTime = dt, TimeZone = tz }, out var utc)
                ? utc
                : null;
            candidates.Add(new Candidate(
                new TodoReminderEntry { Id = rawId, DateTime = dt, TimeZone = tz },
                order++,
                instant,
                $"{dt}|{tz ?? ""}"));
        }

        var ordered = DedupAndSort(candidates).Take(TodoReminderEntry.MaxPerTask).ToList();
        if (ordered.Count == 0)
            return new NormalizedRemindersResult(false, null, []);

        var first = ordered[0].Entry;
        var primary = new TodoDateTime { DateTime = first.DateTime, TimeZone = first.TimeZone };
        if (ordered.Count == 1)
            return new NormalizedRemindersResult(true, primary, []);

        var usedIds = new HashSet<string>(StringComparer.Ordinal) { TodoReminderEntry.PrimaryId };
        var additional = new List<TodoReminderEntry>(ordered.Count - 1);
        for (var i = 1; i < ordered.Count; i++)
        {
            var item = ordered[i].Entry;
            var id = item.Id;
            if (string.IsNullOrEmpty(id)
                || string.Equals(id, TodoReminderEntry.PrimaryId, StringComparison.OrdinalIgnoreCase)
                || usedIds.Contains(id)
                || id.Length > 64)
            {
                id = Guid.NewGuid().ToString("D").ToLowerInvariant();
            }
            usedIds.Add(id);
            additional.Add(new TodoReminderEntry { Id = id, DateTime = item.DateTime, TimeZone = item.TimeZone });
        }

        return new NormalizedRemindersResult(true, primary, additional);
    }

    private static List<Candidate> DedupAndSort(List<Candidate> candidates)
    {
        var seenInstants = new HashSet<long>();
        var seenFallback = new HashSet<string>(StringComparer.Ordinal);
        var deduped = new List<Candidate>(candidates.Count);

        foreach (var item in candidates)
        {
            if (item.InstantUtc.HasValue)
            {
                if (!seenInstants.Add(item.InstantUtc.Value.ToUnixTimeMilliseconds()))
                    continue;
            }
            else
            {
                if (!seenFallback.Add(item.FallbackKey))
                    continue;
            }
            deduped.Add(item);
        }

        deduped.Sort((a, b) =>
        {
            if (a.InstantUtc.HasValue && b.InstantUtc.HasValue && a.InstantUtc.Value != b.InstantUtc.Value)
                return a.InstantUtc.Value.CompareTo(b.InstantUtc.Value);
            if (a.InstantUtc.HasValue && !b.InstantUtc.HasValue)
                return -1;
            if (!a.InstantUtc.HasValue && b.InstantUtc.HasValue)
                return 1;
            return a.Order.CompareTo(b.Order);
        });

        return deduped;
    }
}

public sealed record TodoBody
{
    [JsonPropertyName("content")]
    public required string Content { get; init; }

    [JsonPropertyName("contentType")]
    public string ContentType { get; init; } = "text";
}

public sealed record TodoChecklistItem
{
    [JsonPropertyName("id")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? Id { get; init; }

    [JsonPropertyName("displayName")]
    public required string DisplayName { get; init; }

    [JsonPropertyName("isChecked")]
    public bool IsChecked { get; init; }

    [JsonExtensionData]
    public Dictionary<string, JsonElement>? AdditionalProperties { get; init; }

    [JsonIgnore]
    public string CheckGlyph => IsChecked ? "\uE73E" : "\uEA3A";
}

public sealed record TodoLinkedResource
{
    [JsonPropertyName("id")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? Id { get; init; }

    [JsonPropertyName("webUrl")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? WebUrl { get; init; }

    [JsonPropertyName("applicationName")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? ApplicationName { get; init; }

    [JsonPropertyName("displayName")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? DisplayName { get; init; }

    [JsonPropertyName("externalId")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? ExternalId { get; init; }

    [JsonExtensionData]
    public Dictionary<string, JsonElement>? AdditionalProperties { get; init; }
}

public sealed record TodoRecurrencePattern
{
    [JsonPropertyName("type")]
    public required string Type { get; init; }

    [JsonPropertyName("interval")]
    public int Interval { get; init; } = 1;

    [JsonPropertyName("daysOfWeek")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public IReadOnlyList<string>? DaysOfWeek { get; init; }

    [JsonPropertyName("dayOfMonth")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public int? DayOfMonth { get; init; }

    [JsonPropertyName("month")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public int? Month { get; init; }

    [JsonPropertyName("firstDayOfWeek")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? FirstDayOfWeek { get; init; }

    [JsonPropertyName("index")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? Index { get; init; }

    [JsonExtensionData]
    public Dictionary<string, JsonElement>? AdditionalProperties { get; init; }
}

public sealed record TodoRecurrenceRange
{
    [JsonPropertyName("type")]
    public required string Type { get; init; }

    [JsonPropertyName("startDate")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? StartDate { get; init; }

    [JsonPropertyName("endDate")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? EndDate { get; init; }

    [JsonPropertyName("numberOfOccurrences")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public int? NumberOfOccurrences { get; init; }

    [JsonExtensionData]
    public Dictionary<string, JsonElement>? AdditionalProperties { get; init; }
}

public sealed record TodoRecurrence
{
    [JsonPropertyName("pattern")]
    public required TodoRecurrencePattern Pattern { get; init; }

    [JsonPropertyName("range")]
    public required TodoRecurrenceRange Range { get; init; }

    [JsonExtensionData]
    public Dictionary<string, JsonElement>? AdditionalProperties { get; init; }
}

public sealed record TodoCloudAttachment
{
    [JsonPropertyName("id")]
    public required string Id { get; init; }

    [JsonPropertyName("name")]
    public required string Name { get; init; }

    [JsonPropertyName("contentType")]
    public required string ContentType { get; init; }

    [JsonPropertyName("size")]
    public long Size { get; init; }

    [JsonPropertyName("sha256")]
    public required string Sha256 { get; init; }

    [JsonPropertyName("width")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public int? Width { get; init; }

    [JsonPropertyName("height")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public int? Height { get; init; }

    [JsonIgnore]
    public string DisplayLabel => $"{Name} ({Math.Max(1, Size / 1024)} KB)";
}

public sealed record TodoTaskValue : IJsonOnDeserialized
{
    private IReadOnlyList<string>? _tags;

    [JsonPropertyName("title")]
    public required string Title { get; init; }

    [JsonPropertyName("status")]
    public TodoStatus Status { get; init; } = TodoStatus.NotStarted;

    [JsonPropertyName("importance")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public TodoImportance? Importance { get; init; }

    [JsonPropertyName("listId")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? ListId { get; init; }

    [JsonPropertyName("body")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public TodoBody? Body { get; init; }

    [JsonPropertyName("dueDateTime")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public TodoDateTime? DueDateTime { get; init; }

    [JsonPropertyName("completedDateTime")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public TodoDateTime? CompletedDateTime { get; init; }

    [JsonPropertyName("reminderDateTime")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public TodoDateTime? ReminderDateTime { get; init; }

    [JsonPropertyName("isReminderOn")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public bool? IsReminderOn { get; init; }

    [JsonPropertyName("additionalReminders")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public IReadOnlyList<TodoReminderEntry>? AdditionalReminders { get; init; }

    [JsonPropertyName("recurrence")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public TodoRecurrence? Recurrence { get; init; }

    [JsonPropertyName("myDayDate")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? MyDayDate { get; init; }

    [JsonPropertyName("tags")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public IReadOnlyList<string>? Tags
    {
        get => _tags;
        init => _tags = value;
    }

    [JsonPropertyName("checklistItems")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public IReadOnlyList<TodoChecklistItem>? ChecklistItems { get; init; }

    [JsonPropertyName("linkedResources")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public IReadOnlyList<TodoLinkedResource>? LinkedResources { get; init; }

    [JsonPropertyName("attachments")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public IReadOnlyList<TodoCloudAttachment>? Attachments { get; init; }

    [JsonPropertyName("sortOrder")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public double? SortOrder { get; init; }

    [JsonExtensionData]
    public Dictionary<string, JsonElement>? AdditionalProperties { get; init; }

    void IJsonOnDeserialized.OnDeserialized()
    {
        if (AdditionalProperties is null || !AdditionalProperties.Remove("categories", out var legacyCategories))
            return;

        if (_tags is null && legacyCategories.ValueKind == JsonValueKind.Array)
        {
            var extracted = new List<string>();
            foreach (var item in legacyCategories.EnumerateArray())
            {
                if (item.ValueKind == JsonValueKind.String && item.GetString() is { } s)
                    extracted.Add(s);
            }
            if (extracted.Count > 0)
                _tags = extracted;
        }
    }

    [JsonIgnore]
    public bool IsCompleted => Status == TodoStatus.Completed;

    [JsonIgnore]
    public bool IsImportant => Importance == TodoImportance.High;

    [JsonIgnore]
    public DateOnly? DueDate => TodoJson.TryParseDateOnly(DueDateTime?.DateTime);
}

public sealed record SyncRecord
{
    [JsonPropertyName("id")]
    public required string Id { get; init; }

    [JsonPropertyName("kind")]
    public required TodoRecordKind Kind { get; init; }

    [JsonPropertyName("version")]
    public long Version { get; init; }

    [JsonPropertyName("value")]
    [JsonIgnore(Condition = JsonIgnoreCondition.Never)]
    public JsonElement? Value { get; init; }

    [JsonPropertyName("createdAt")]
    public string? CreatedAt { get; init; }

    [JsonPropertyName("updatedAt")]
    public required string UpdatedAt { get; init; }

    [JsonPropertyName("lastActivityAt")]
    public string? LastActivityAt { get; init; }

    [JsonPropertyName("deletedAt")]
    public string? DeletedAt { get; init; }
}

public sealed record SidebarResponse(
    [property: JsonPropertyName("revision")] long Revision,
    [property: JsonPropertyName("order")] Dictionary<string, string[]> Order);

public sealed record SyncResponse
{
    [JsonPropertyName("sidebar")]
    public SidebarResponse? Sidebar { get; init; }

    [JsonPropertyName("records")]
    public IReadOnlyList<SyncRecord> Records { get; init; } = [];

    [JsonPropertyName("cursor")]
    public string Cursor { get; init; } = "0";

    [JsonPropertyName("hasMore")]
    public bool HasMore { get; init; }
}

public sealed record MutationRequest
{
    [JsonPropertyName("mutationId")]
    public required string MutationId { get; init; }

    [JsonPropertyName("id")]
    public required string Id { get; init; }

    [JsonPropertyName("kind")]
    public required TodoRecordKind Kind { get; init; }

    [JsonPropertyName("version")]
    public long Version { get; init; }

    [JsonPropertyName("value")]
    [JsonIgnore(Condition = JsonIgnoreCondition.Never)]
    public JsonElement? Value { get; init; }

    [JsonPropertyName("removeGroup")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public bool? RemoveGroup { get; init; }
}

public sealed record MutationResponse
{
    [JsonPropertyName("record")]
    public required SyncRecord Record { get; init; }
}

public sealed record SmartAddImageCapability
{
    [JsonPropertyName("enabled")]
    public bool Enabled { get; init; }

    [JsonPropertyName("maxImageBytes")]
    public long MaxImageBytes { get; init; } = 1_048_576;
}

public sealed record TodoEntitlementsSnapshot
{
    [JsonPropertyName("tier")]
    public string Tier { get; init; } = "free";

    [JsonPropertyName("membershipActive")]
    public bool MembershipActive { get; init; }

    [JsonPropertyName("membershipStatus")]
    public string MembershipStatus { get; init; } = "inactive";

    [JsonPropertyName("smartAddImage")]
    public SmartAddImageCapability? SmartAddImage { get; init; }
}

public sealed record SmartAddRequest
{
    [JsonPropertyName("text")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? Text { get; init; }

    [JsonPropertyName("image")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? Image { get; init; }

    [JsonPropertyName("today")]
    public required string Today { get; init; }

    [JsonPropertyName("requestId")]
    public required string RequestId { get; init; }
}

public static class SmartAddImageOutputValidator
{
    public const long ClientMaxImageBytes = 1_048_576;
    public const long MinServerImageBytes = 65_536;
    private const string JpegDataUrlPrefix = "data:image/jpeg;base64,";

    public static long ResolveEffectiveMaxBytes(long? serverMaxBytes) =>
        serverMaxBytes is >= MinServerImageBytes
            ? Math.Min(ClientMaxImageBytes, serverMaxBytes.Value)
            : ClientMaxImageBytes;

    public static bool IsValidDataUrl(string? dataUrl, long? serverMaxBytes = null)
    {
        if (string.IsNullOrEmpty(dataUrl) || !dataUrl.StartsWith(JpegDataUrlPrefix, StringComparison.Ordinal))
            return false;

        var encoded = dataUrl.AsSpan(JpegDataUrlPrefix.Length);
        if (encoded.IsEmpty || encoded.Length % 4 != 0)
            return false;

        var padding = encoded.EndsWith("==") ? 2 : encoded.EndsWith("=") ? 1 : 0;
        var estimatedBytes = (encoded.Length / 4L) * 3L - padding;
        return estimatedBytes >= 32 && estimatedBytes <= ResolveEffectiveMaxBytes(serverMaxBytes);
    }
}

public sealed record SmartAddResponse
{
    [JsonPropertyName("tasks")]
    public IReadOnlyList<SmartAddDraft> Tasks { get; init; } = [];
}

public sealed record SmartAddDraft
{
    [JsonIgnore] public string? ListId { get; init; }
    [JsonIgnore] public string? Membership { get; init; }
    [JsonIgnore] public IReadOnlyList<string> Inherited { get; init; } = [];
    [JsonIgnore] public string MutationId { get; init; } = Guid.NewGuid().ToString("D");

    public static bool Matches(string title, string name) =>
        SmartAddRouting.MatchesTopic(title, name);

    public SmartAddDraft WithEditedContent(
        string? title = null,
        string? date = null,
        string? time = null,
        bool? important = null,
        IReadOnlyList<string>? inherited = null)
    {
        var nextTitle = title ?? Title;
        var nextDate = date ?? Date;
        var nextTime = time ?? Time;
        var nextImportant = important ?? Important;
        var nextInherited = inherited ?? Inherited;
        var changed = !string.Equals(nextTitle, Title, StringComparison.Ordinal)
            || !string.Equals(nextDate, Date, StringComparison.Ordinal)
            || !string.Equals(nextTime, Time, StringComparison.Ordinal)
            || nextImportant != Important
            || !nextInherited.SequenceEqual(Inherited, StringComparer.Ordinal);
        if (!changed)
            return this;
        return this with
        {
            Title = nextTitle,
            Date = nextDate,
            Time = nextTime,
            Important = nextImportant,
            Inherited = nextInherited,
            MutationId = Guid.NewGuid().ToString("D"),
        };
    }

    public SmartAddDraft WithTarget(string? listId, string? membership) => this with
    {
        ListId = listId,
        Membership = membership,
        Inherited = [],
        Time = membership is not null ? "" : Time,
        Id = Guid.NewGuid().ToString("D"),
        MutationId = Guid.NewGuid().ToString("D"),
    };

    [JsonIgnore]
    public string Id { get; init; } = Guid.NewGuid().ToString("D");

    [JsonPropertyName("title")]
    public string Title { get; init; } = "";

    [JsonPropertyName("date")]
    public string Date { get; init; } = "";

    [JsonPropertyName("time")]
    public string Time { get; init; } = "";

    [JsonPropertyName("important")]
    public bool Important { get; init; }
}

public static class SmartAddDraftValidator
{
    public static bool IsValid(SmartAddDraft draft)
    {
        var trimmed = draft.Title?.Trim() ?? "";
        if (trimmed.Length == 0 || trimmed.Length > 200)
            return false;

        var isShared = draft.Membership is not null;
        if (string.IsNullOrEmpty(draft.Date))
            return isShared || string.IsNullOrEmpty(draft.Time);

        if (!DateOnly.TryParseExact(draft.Date, "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out _))
            return false;

        if (isShared || string.IsNullOrEmpty(draft.Time))
            return true;

        return TryParseHourMinute(draft.Time, out _);
    }

    public static bool TryParseHourMinute(string? raw, out TimeSpan time)
    {
        time = default;
        if (string.IsNullOrEmpty(raw) || raw.Length != 5 || raw[2] != ':')
            return false;

        if (!TimeOnly.TryParseExact(raw, "HH:mm", CultureInfo.InvariantCulture, DateTimeStyles.None, out var parsed))
            return false;

        time = parsed.ToTimeSpan();
        return true;
    }

    public static TodoDateTime? TryBuildUtcReminder(SmartAddDraft draft, TimeZoneInfo? localZone = null)
    {
        if (!IsValid(draft) || string.IsNullOrEmpty(draft.Date) || string.IsNullOrEmpty(draft.Time))
            return null;

        if (!DateOnly.TryParseExact(draft.Date, "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out var date))
            return null;

        if (!TimeOnly.TryParseExact(draft.Time, "HH:mm", CultureInfo.InvariantCulture, DateTimeStyles.None, out var time))
            return null;

        var zone = localZone ?? TimeZoneInfo.Local;
        var localDateTime = date.ToDateTime(time, DateTimeKind.Unspecified);
        var offset = zone.GetUtcOffset(localDateTime);
        var utc = new DateTimeOffset(localDateTime, offset).ToUniversalTime();
        return new TodoDateTime
        {
            DateTime = utc.ToString("O"),
            TimeZone = "UTC",
        };
    }
}

public enum SyncNoticeKind
{
    Info,
    Conflict,
    Error,
}

public sealed record SyncNotice(
    string Id,
    SyncNoticeKind Kind,
    string Message
);

public sealed record SyncRunResult(
    int PulledCount,
    int FlushedCount,
    IReadOnlyList<SyncNotice> Notices,
    string Cursor,
    long LastSyncedAtMs
);

public sealed record GuestMigrationOutcome(
    int ListsMigrated,
    int TasksMigrated
);

public sealed record SmartAddSaveResult(
    int SavedCount,
    bool RefreshFailed,
    string? ErrorMessage
);

public readonly record struct SmartAddImageTicket(
    int Epoch,
    string Subject
);

public sealed class SmartAddImageCoordinator
{
    public int Epoch { get; private set; }
    public bool IsProcessing { get; private set; }

    public SmartAddImageTicket BeginAcquisition(string subject)
    {
        Epoch++;
        IsProcessing = true;
        return new SmartAddImageTicket(Epoch, subject);
    }

    public bool IsCurrent(SmartAddImageTicket ticket, string? currentSubject) =>
        ticket.Epoch == Epoch && string.Equals(ticket.Subject, currentSubject, StringComparison.Ordinal);

    public bool CompleteProcessing(SmartAddImageTicket ticket, string? currentSubject)
    {
        var stillCurrent = IsCurrent(ticket, currentSubject);
        if (ticket.Epoch == Epoch)
            IsProcessing = false;
        return stillCurrent;
    }

    public void Reset()
    {
        Epoch++;
        IsProcessing = false;
    }
}

public static class TodoJson
{
    // Match server semantics while offline. DeepEquals respects array order
    // but ignores object key order across different platform encoders.
    internal static bool HasSameActivity(string previousJson, string nextJson)
    {
        try
        {
            using var previous = JsonDocument.Parse(previousJson);
            using var next = JsonDocument.Parse(nextJson);
            return HasSameActivity(previous.RootElement, next.RootElement);
        }
        catch (JsonException)
        {
            return false;
        }
    }

    private static bool HasSameActivity(JsonElement a, JsonElement b)
    {

        static JsonElement Field(JsonElement item, string name) =>
            item.ValueKind == JsonValueKind.Object && item.TryGetProperty(name, out var value) ? value : default;

        static string Text(JsonElement item, string key, string fallback = "") =>
            Field(item, key) is { ValueKind: JsonValueKind.String } value ? value.GetString()! : fallback;

        static (string, string) Body(JsonElement item)
        {
            var body = Field(item, "body");
            return (Text(body, "contentType", "text"),
                body.ValueKind == JsonValueKind.String ? body.GetString()! : Text(body, "content"));
        }

        static bool SameItems(JsonElement left, JsonElement right, string key)
        {
            var x = Field(left, key);
            var y = Field(right, key);
            static bool Empty(JsonElement items) => items.ValueKind is JsonValueKind.Undefined or JsonValueKind.Null
                || (items.ValueKind == JsonValueKind.Array && items.GetArrayLength() == 0);
            return Empty(x) ? Empty(y) : !Empty(y) && JsonElement.DeepEquals(x, y);
        }

        return Text(a, "title") == Text(b, "title")
            && Text(a, "status") == Text(b, "status")
            && Text(a, "importance", "normal") == Text(b, "importance", "normal")
            && Body(a) == Body(b)
            && SameItems(a, b, "checklistItems")
            && SameItems(a, b, "linkedResources")
            && SameItems(a, b, "attachments");
    }

    public static readonly JsonSerializerOptions SerializerOptions = new()
    {
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
        PropertyNamingPolicy = null,
    };

    public static readonly JsonSerializerOptions CamelCaseOptions = new(JsonSerializerDefaults.Web)
    {
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        PropertyNameCaseInsensitive = true,
    };

    public static TodoListValue? ParseListValue(string? rawJson)
    {
        if (string.IsNullOrWhiteSpace(rawJson))
            return null;
        try
        {
            return JsonSerializer.Deserialize<TodoListValue>(rawJson, SerializerOptions);
        }
        catch (JsonException)
        {
            return null;
        }
    }

    public static TodoTaskValue? ParseTaskValue(string? rawJson)
    {
        if (string.IsNullOrWhiteSpace(rawJson))
            return null;
        try
        {
            return JsonSerializer.Deserialize<TodoTaskValue>(rawJson, SerializerOptions);
        }
        catch (JsonException)
        {
            return null;
        }
    }

    public static string SerializeListValue(TodoListValue value) =>
        JsonSerializer.Serialize(value, SerializerOptions);

    public static string SerializeTaskValue(TodoTaskValue value) =>
        JsonSerializer.Serialize(value, SerializerOptions);

    public static TodoDateTime EncodeDueDate(DateOnly date) =>
        new()
        {
            DateTime = $"{date:yyyy-MM-dd}T00:00:00",
            TimeZone = TimeZoneInfo.Local.Id,
        };

    public static TodoDateTime EncodeCompletedNow(DateTimeOffset? now = null)
    {
        var utc = (now ?? DateTimeOffset.UtcNow).UtcDateTime;
        return new TodoDateTime
        {
            DateTime = utc.ToString("yyyy-MM-dd'T'HH:mm:ss", CultureInfo.InvariantCulture),
            TimeZone = "UTC",
        };
    }

    public static DateOnly? TryParseDateOnly(string? raw)
    {
        if (string.IsNullOrWhiteSpace(raw))
            return null;
        var trimmed = raw.Trim();
        if (trimmed.Length < 10)
            return null;
        return DateOnly.TryParseExact(trimmed[..10], "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out var parsed)
            ? parsed
            : null;
    }

    public static string FormatDateKey(DateOnly date) =>
        date.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture);

    public static string Iso8601NowString(DateTimeOffset? now = null) =>
        (now ?? DateTimeOffset.UtcNow).UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture);
}

public enum TodoTagFilterKind
{
    All,
    Uncategorized,
    Tag,
}

public readonly record struct TodoTagFilter(TodoTagFilterKind Kind, string? Tag = null)
{
    public static TodoTagFilter All => new(TodoTagFilterKind.All, null);
    public static TodoTagFilter Uncategorized => new(TodoTagFilterKind.Uncategorized, null);
    public static TodoTagFilter ForTag(string tag) => new(TodoTagFilterKind.Tag, tag);

    public bool IsAll => Kind == TodoTagFilterKind.All;
    public string? SelectedTagString => Kind == TodoTagFilterKind.Tag ? Tag : null;

    public bool Matches(IEnumerable<string>? tags)
    {
        var clean = TodoTagHelper.ReadTaskTags(tags);
        if (Kind == TodoTagFilterKind.Uncategorized)
            return clean.Count == 0;
        if (Kind == TodoTagFilterKind.Tag && !string.IsNullOrWhiteSpace(Tag))
        {
            var targetKey = TodoTagHelper.TagKey(Tag);
            return clean.Any(t => string.Equals(TodoTagHelper.TagKey(t), targetKey, StringComparison.OrdinalIgnoreCase));
        }
        return true;
    }
}

public enum TodoTaskViewMode
{
    Flat,
    ByTag,
}

public sealed record TodoTagCountItem(string Label, int Count);

public sealed record QuickAddParseResult(string Title, IReadOnlyList<string> Tags);

public sealed record TrailingTagQuery(string Query, int RangeStart, int RangeEnd);

public sealed record TagGroupBucket<T>(
    string Id,
    string Label,
    string? Tag,
    bool IsPinned,
    bool IsUncategorized,
    IReadOnlyList<T> Items);

public static class TodoTagHelper
{
    public const int MaxCount = 10;
    public const int MaxLength = 32;
    public const int MaxGroupTags = 50;
    public const string UncategorizedLabel = "未分类";

    public static readonly IReadOnlyList<string> Presets =
    [
        "红色类别",
        "橙色类别",
        "黄色类别",
        "绿色类别",
        "蓝色类别",
        "紫色类别",
    ];

    private static readonly Dictionary<string, int> PresetColorAliases = new(StringComparer.OrdinalIgnoreCase)
    {
        ["红色类别"] = 0,
        ["red category"] = 0,
        ["red"] = 0,
        ["红色"] = 0,
        ["橙色类别"] = 1,
        ["orange category"] = 1,
        ["orange"] = 1,
        ["橙色"] = 1,
        ["黄色类别"] = 2,
        ["yellow category"] = 2,
        ["yellow"] = 2,
        ["黄色"] = 2,
        ["绿色类别"] = 3,
        ["green category"] = 3,
        ["green"] = 3,
        ["绿色"] = 3,
        ["蓝色类别"] = 4,
        ["blue category"] = 4,
        ["blue"] = 4,
        ["蓝色"] = 4,
        ["紫色类别"] = 5,
        ["purple category"] = 5,
        ["purple"] = 5,
        ["紫色"] = 5,
    };

    private static readonly Regex QuickAddTagTokenRegex = new(@"(?:^|\s)([#＃][^\s#＃]+)", RegexOptions.Compiled);
    private static readonly Regex TrailingTagQueryRegex = new(@"(?:^|\s)([#＃]([^\s#＃]*))$", RegexOptions.Compiled);
    private static readonly Regex MultiSpaceRegex = new(@"[ \t]{2,}", RegexOptions.Compiled);
    private static readonly Regex ControlSpaceRegex = new(@"[\r\n\t]+", RegexOptions.Compiled);

    public static string StripUnsafeCharacters(string raw)
    {
        if (string.IsNullOrEmpty(raw))
            return "";
        var sb = new StringBuilder(raw.Length);
        foreach (var ch in raw)
        {
            if (ch != '\0')
                sb.Append(ch);
        }
        return sb.ToString();
    }

    public static string NormalizeSingle(string raw, int? maxLength = MaxLength)
    {
        var safe = StripUnsafeCharacters(raw).Normalize(NormalizationForm.FormC);
        var collapsed = ControlSpaceRegex.Replace(safe, " ").Trim();
        var cleaned = collapsed.TrimStart('#', '＃', ' ', '\t').Trim();
        if (string.IsNullOrEmpty(cleaned))
            return "";
        if (maxLength.HasValue && cleaned.Length > maxLength.Value)
            cleaned = cleaned[..maxLength.Value].TrimEnd();
        return cleaned;
    }

    public static IReadOnlyList<string> ReadTaskTags(IEnumerable<string>? raw)
    {
        if (raw is null)
            return [];
        var result = new List<string>();
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var item in raw)
        {
            if (string.IsNullOrWhiteSpace(item))
                continue;
            var cleaned = ControlSpaceRegex.Replace(StripUnsafeCharacters(item).Normalize(NormalizationForm.FormC), " ").Trim();
            if (string.IsNullOrEmpty(cleaned))
                continue;
            if (seen.Add(cleaned))
                result.Add(cleaned);
        }
        return result;
    }

    public static IReadOnlyList<string> Normalize(IEnumerable<string>? raw, int maxItems = MaxCount, int? maxLength = MaxLength)
    {
        if (raw is null)
            return [];
        var result = new List<string>();
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var item in raw)
        {
            var cleaned = NormalizeSingle(item, maxLength);
            if (string.IsNullOrEmpty(cleaned))
                continue;
            if (seen.Add(cleaned))
            {
                result.Add(cleaned);
                if (result.Count >= maxItems)
                    break;
            }
        }
        return result;
    }

    public static IReadOnlyList<string> NormalizeGroupTags(IEnumerable<string>? rawTags) =>
        Normalize(rawTags, MaxGroupTags, MaxLength);

    public static string TagKey(string raw)
    {
        var safe = StripUnsafeCharacters(raw).Normalize(NormalizationForm.FormC);
        return ControlSpaceRegex.Replace(safe, " ").Trim().ToLowerInvariant();
    }

    public static string CanonicalKey(string raw) =>
        NormalizeSingle(raw, maxLength: null).ToLowerInvariant();

    public static int ColorIndex(string raw)
    {
        var canonical = CanonicalKey(raw);
        var key = string.IsNullOrEmpty(canonical) ? TagKey(raw) : canonical;
        if (PresetColorAliases.TryGetValue(key, out var presetIdx))
            return presetIdx;

        uint hash = 0;
        foreach (var ch in key)
            hash = unchecked(hash * 31u + ch);
        return (int)(hash % 6u);
    }

    public static IReadOnlyList<TodoTagCountItem> TagCountsFromLists(IEnumerable<IEnumerable<string>> tagLists)
    {
        var counts = new Dictionary<string, (string Label, int Count)>(StringComparer.OrdinalIgnoreCase);
        foreach (var list in tagLists)
        {
            foreach (var tag in ReadTaskTags(list))
            {
                if (counts.TryGetValue(tag, out var existing))
                    counts[tag] = (existing.Label, existing.Count + 1);
                else
                    counts[tag] = (tag, 1);
            }
        }
        return counts.Values
            .OrderByDescending(v => v.Count)
            .ThenBy(v => v.Label, StringComparer.OrdinalIgnoreCase)
            .Select(v => new TodoTagCountItem(v.Label, v.Count))
            .ToList();
    }

    public static QuickAddParseResult ParseQuickAddTags(string rawInput, IEnumerable<string>? presetTags = null)
    {
        var trimmed = rawInput.Trim();
        var presetList = ReadTaskTags(presetTags);
        if (string.IsNullOrEmpty(trimmed))
            return new QuickAddParseResult("", presetList);

        var matches = QuickAddTagTokenRegex.Matches(trimmed);
        if (matches.Count == 0)
            return new QuickAddParseResult(trimmed, presetList);

        var extracted = new List<string>();
        var sb = new StringBuilder(trimmed);
        for (var i = matches.Count - 1; i >= 0; i--)
        {
            var group = matches[i].Groups[1];
            if (!group.Success)
                continue;
            var clean = NormalizeSingle(group.Value, MaxLength);
            if (!string.IsNullOrEmpty(clean))
            {
                extracted.Insert(0, clean);
                sb.Remove(group.Index, group.Length);
            }
        }

        var strippedTitle = MultiSpaceRegex.Replace(sb.ToString(), " ").Trim();
        if (string.IsNullOrEmpty(strippedTitle))
            return new QuickAddParseResult(trimmed, presetList);

        var normalizedExtracted = Normalize(extracted, MaxCount, MaxLength);
        var resultTags = new List<string>(presetList);
        var seen = new HashSet<string>(resultTags, StringComparer.OrdinalIgnoreCase);
        foreach (var tag in normalizedExtracted)
        {
            if (seen.Add(tag))
            {
                resultTags.Add(tag);
                if (resultTags.Count >= MaxCount)
                    break;
            }
        }
        return new QuickAddParseResult(strippedTitle, resultTags);
    }

    public static TrailingTagQuery? DetectTrailingTagQuery(string rawInput)
    {
        if (string.IsNullOrEmpty(rawInput))
            return null;
        var match = TrailingTagQueryRegex.Match(rawInput);
        if (!match.Success)
            return null;
        var tokenGroup = match.Groups[1];
        var queryGroup = match.Groups[2];
        if (!tokenGroup.Success)
            return null;
        var query = NormalizeSingle(queryGroup.Success ? queryGroup.Value : "", maxLength: null);
        return new TrailingTagQuery(query, tokenGroup.Index, tokenGroup.Index + tokenGroup.Length);
    }

    public static IReadOnlyList<string> AutocompleteCandidates(
        string query,
        IEnumerable<string>? groupTags = null,
        IEnumerable<string>? existingTags = null,
        IEnumerable<string>? excludeTags = null,
        int limit = 8)
    {
        var needle = NormalizeSingle(query, maxLength: null).ToLowerInvariant();
        var excluded = new HashSet<string>(
            (excludeTags ?? []).Select(TagKey).Where(k => !string.IsNullOrEmpty(k)),
            StringComparer.OrdinalIgnoreCase);
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var result = new List<string>();
        var ordered = (groupTags ?? []).Concat(existingTags ?? []).Concat(Presets);
        foreach (var raw in ordered)
        {
            var clean = NormalizeSingle(raw, maxLength: null);
            if (string.IsNullOrEmpty(clean))
                continue;
            var key = clean.ToLowerInvariant();
            if (excluded.Contains(key) || !seen.Add(key))
                continue;
            if (!string.IsNullOrEmpty(needle) && !key.Contains(needle, StringComparison.OrdinalIgnoreCase))
                continue;
            result.Add(clean);
            if (result.Count >= limit)
                break;
        }
        return result;
    }

    public static string ApplyTagAutocomplete(string rawInput, string selectedTag)
    {
        var cleanTag = NormalizeSingle(selectedTag, MaxLength);
        if (string.IsNullOrEmpty(cleanTag))
            return rawInput;
        var trailing = DetectTrailingTagQuery(rawInput);
        if (trailing is null)
        {
            var prefix = rawInput.TrimEnd();
            return string.IsNullOrEmpty(prefix) ? $"#{cleanTag} " : $"{prefix} #{cleanTag} ";
        }
        return string.Concat(rawInput.AsSpan(0, trailing.RangeStart), $"#{cleanTag} ");
    }

    public static IReadOnlyList<TagGroupBucket<T>> GroupTasksByTag<T>(
        IEnumerable<T> items,
        Func<T, IEnumerable<string>> tagsForItem,
        IEnumerable<string>? groupTags = null,
        TodoTagFilter? tagFilter = null,
        string? searchQuery = null)
    {
        var pinned = NormalizeGroupTags(groupTags);
        var pinnedKeys = new List<string>();
        var unpinnedKeys = new List<string>();
        var bucketMap = new Dictionary<string, List<T>>(StringComparer.OrdinalIgnoreCase);
        var bucketMeta = new Dictionary<string, (string Label, bool IsPinned)>(StringComparer.OrdinalIgnoreCase);

        foreach (var tag in pinned)
        {
            var key = TagKey(tag);
            if (string.IsNullOrEmpty(key) || bucketMap.ContainsKey(key))
                continue;
            pinnedKeys.Add(key);
            bucketMap[key] = [];
            bucketMeta[key] = (tag, true);
        }

        var uncategorized = new List<T>();
        foreach (var item in items)
        {
            var cleanTags = ReadTaskTags(tagsForItem(item));
            if (cleanTags.Count == 0)
            {
                uncategorized.Add(item);
                continue;
            }
            var matchedPinned = pinnedKeys.FirstOrDefault(pKey => cleanTags.Any(t => string.Equals(TagKey(t), pKey, StringComparison.OrdinalIgnoreCase)));
            if (matchedPinned is not null)
            {
                bucketMap[matchedPinned].Add(item);
                continue;
            }
            var firstTag = cleanTags[0];
            var firstKey = TagKey(firstTag);
            if (!bucketMap.TryGetValue(firstKey, out var list))
            {
                list = [];
                bucketMap[firstKey] = list;
                unpinnedKeys.Add(firstKey);
                bucketMeta[firstKey] = (firstTag, false);
            }
            list.Add(item);
        }

        var filter = tagFilter ?? TodoTagFilter.All;
        var hasSearch = !string.IsNullOrWhiteSpace(searchQuery);
        var filterKey = filter.SelectedTagString is { } ft ? TagKey(ft) : null;
        var result = new List<TagGroupBucket<T>>();

        var bucketOrder = pinnedKeys.Concat(unpinnedKeys
            .OrderBy(k => PresetColorAliases.GetValueOrDefault(k, int.MaxValue))
            .ThenBy(k => k, StringComparer.Ordinal));
        foreach (var key in bucketOrder)
        {
            var bucketItems = bucketMap[key];
            var meta = bucketMeta[key];
            var include = filter.Kind == TodoTagFilterKind.All && !hasSearch
                ? (meta.IsPinned || bucketItems.Count > 0)
                : (bucketItems.Count > 0 || (!hasSearch && meta.IsPinned && filter.Kind == TodoTagFilterKind.Tag && filterKey is not null && string.Equals(TagKey(meta.Label), filterKey, StringComparison.OrdinalIgnoreCase)));
            if (include)
            {
                result.Add(new TagGroupBucket<T>(
                    Id: $"tag:{key}",
                    Label: meta.Label,
                    Tag: meta.Label,
                    IsPinned: meta.IsPinned,
                    IsUncategorized: false,
                    Items: bucketItems));
            }
        }

        if (uncategorized.Count > 0)
        {
            result.Add(new TagGroupBucket<T>(
                Id: "uncategorized",
                Label: UncategorizedLabel,
                Tag: null,
                IsPinned: false,
                IsUncategorized: true,
                Items: uncategorized));
        }

        return result;
    }
}

[JsonConverter(typeof(JsonStringEnumConverter<CompletedCleanupMode>))]
public enum CompletedCleanupMode
{
    [JsonStringEnumMemberName("older_than_days")]
    OlderThanDays,
    [JsonStringEnumMemberName("all")]
    All,
}

public enum CompletedCleanupPreset
{
    Days30,
    Days90,
    Days365,
    All,
}

public static class CompletedCleanupPresetExtensions
{
    public static string Key(this CompletedCleanupPreset preset) => preset switch
    {
        CompletedCleanupPreset.Days30 => "30d",
        CompletedCleanupPreset.Days90 => "90d",
        CompletedCleanupPreset.Days365 => "365d",
        _ => "all",
    };

    public static string Title(this CompletedCleanupPreset preset) => preset switch
    {
        CompletedCleanupPreset.Days30 => "30 天前已完成",
        CompletedCleanupPreset.Days90 => "90 天前已完成",
        CompletedCleanupPreset.Days365 => "1 年前已完成",
        _ => "全部已完成",
    };

    public static string Subtitle(this CompletedCleanupPreset preset) => preset switch
    {
        CompletedCleanupPreset.Days30 => "保留近一个月的完成记录",
        CompletedCleanupPreset.Days90 => "推荐：保留近一季度的完成记录",
        CompletedCleanupPreset.Days365 => "保留近一年的完成记录",
        _ => "清空所有已勾选完成的待办",
    };

    public static CompletedCleanupMode Mode(this CompletedCleanupPreset preset) =>
        preset == CompletedCleanupPreset.All ? CompletedCleanupMode.All : CompletedCleanupMode.OlderThanDays;

    public static int? OlderThanDays(this CompletedCleanupPreset preset) => preset switch
    {
        CompletedCleanupPreset.Days30 => 30,
        CompletedCleanupPreset.Days90 => 90,
        CompletedCleanupPreset.Days365 => 365,
        _ => null,
    };
}

public sealed record CompletedCleanupRequest
{
    [JsonPropertyName("mode")]
    public required CompletedCleanupMode Mode { get; init; }

    [JsonPropertyName("olderThanDays")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public int? OlderThanDays { get; init; }

    [JsonPropertyName("dryRun")]
    public bool DryRun { get; init; }

    [JsonPropertyName("limit")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public int? Limit { get; init; }
}

public sealed record CompletedCleanupUsage
{
    [JsonPropertyName("activeTasks")]
    public int ActiveTasks { get; init; }

    [JsonPropertyName("totalLiveTasks")]
    public int TotalLiveTasks { get; init; }

    [JsonPropertyName("totalLiveLists")]
    public int TotalLiveLists { get; init; }
}

public sealed record CompletedCleanupResponse
{
    [JsonPropertyName("mode")]
    public CompletedCleanupMode Mode { get; init; }

    [JsonPropertyName("olderThanDays")]
    public int? OlderThanDays { get; init; }

    [JsonPropertyName("cutoffIso")]
    public string? CutoffIso { get; init; }

    [JsonPropertyName("dryRun")]
    public bool DryRun { get; init; }

    [JsonPropertyName("matchedCount")]
    public int MatchedCount { get; init; }

    [JsonPropertyName("deletedCount")]
    public int DeletedCount { get; init; }

    [JsonPropertyName("remainingCount")]
    public int RemainingCount { get; init; }

    [JsonPropertyName("hasMore")]
    public bool HasMore { get; init; }

    [JsonPropertyName("affectedAttachmentCount")]
    public int AffectedAttachmentCount { get; init; }

    [JsonPropertyName("cursor")]
    public string Cursor { get; init; } = "0";

    [JsonPropertyName("usage")]
    public CompletedCleanupUsage Usage { get; init; } = new();
}

public sealed record CompletedCleanupExecutionSummary(
    int MatchedCount,
    int DeletedCount,
    int AffectedAttachmentCount,
    bool IsCloud);

public static class CompletedCleanupTimestampHelper
{
    private static readonly Regex IsoRegex = new(
        @"^\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:?\d{2})?$",
        RegexOptions.Compiled);

    private static readonly Regex HasTzRegex = new(
        @"(?:[Zz]|[+-]\d{2}:?\d{2})$",
        RegexOptions.Compiled);

    public static DateTimeOffset? ParseTimestamp(string? raw)
    {
        if (string.IsNullOrWhiteSpace(raw))
            return null;

        var trimmed = raw.Trim();
        if (!IsoRegex.IsMatch(trimmed))
            return null;

        var normalized = trimmed.Replace(' ', 'T');
        if (!HasTzRegex.IsMatch(normalized))
            normalized += "Z";

        return DateTimeOffset.TryParse(
            normalized,
            CultureInfo.InvariantCulture,
            DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal,
            out var parsed)
            ? parsed
            : null;
    }

    public static DateTimeOffset? ParseCompletedDateTime(TodoDateTime? completedDateTime)
    {
        if (completedDateTime is null || string.IsNullOrWhiteSpace(completedDateTime.DateTime))
            return null;

        var raw = completedDateTime.DateTime.Trim();
        if (!IsoRegex.IsMatch(raw))
            return null;

        var normalized = new TodoDateTime
        {
            DateTime = raw.Replace(' ', 'T'),
            TimeZone = string.IsNullOrWhiteSpace(completedDateTime.TimeZone)
                ? "UTC"
                : completedDateTime.TimeZone.Trim(),
        };

        return TodoReminderSelection.TryParseReminderUtc(normalized, out var utc)
            ? utc
            : null;
    }

    public static DateTimeOffset? ResolveCompletedTimestampOrNull(TodoTaskValue value) =>
        ParseTimestamp(value.CompletedDateTime?.DateTime);

    public static DateTimeOffset ResolveCompletedTimestamp(TodoTaskValue value, string updatedAt) =>
        ParseTimestamp(value.CompletedDateTime?.DateTime)
        ?? ParseTimestamp(updatedAt)
        ?? DateTimeOffset.UnixEpoch;

    public static bool MatchesPreset(
        TodoTaskValue value,
        string updatedAt,
        CompletedCleanupPreset preset,
        DateTimeOffset now)
    {
        if (!value.IsCompleted)
            return false;

        var days = preset.OlderThanDays();
        if (days is null)
            return true;

        var completedAt = ResolveCompletedTimestampOrNull(value);
        if (completedAt is null)
            return false;

        var cutoff = now.AddDays(-days.Value);
        return completedAt.Value <= cutoff;
    }
}
