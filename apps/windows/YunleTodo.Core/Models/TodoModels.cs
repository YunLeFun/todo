using System.Globalization;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace YunleTodo.Core.Models;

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

public sealed record TodoTaskValue
{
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

    [JsonPropertyName("recurrence")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public TodoRecurrence? Recurrence { get; init; }

    [JsonPropertyName("myDayDate")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? MyDayDate { get; init; }

    [JsonPropertyName("categories")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public IReadOnlyList<string>? Categories { get; init; }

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
    public JsonElement? Value { get; init; }

    [JsonPropertyName("updatedAt")]
    public required string UpdatedAt { get; init; }

    [JsonPropertyName("deletedAt")]
    public string? DeletedAt { get; init; }
}

public sealed record SyncResponse
{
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

public static class TodoJson
{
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
