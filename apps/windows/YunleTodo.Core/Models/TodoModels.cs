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

    [JsonPropertyName("reminderDateTime")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public TodoDateTime? ReminderDateTime { get; init; }

    [JsonPropertyName("categories")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public IReadOnlyList<string>? Categories { get; init; }

    [JsonPropertyName("checklistItems")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public IReadOnlyList<TodoChecklistItem>? ChecklistItems { get; init; }

    [JsonPropertyName("attachments")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public IReadOnlyList<TodoCloudAttachment>? Attachments { get; init; }

    [JsonPropertyName("isMyDay")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public bool? IsMyDay { get; init; }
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
