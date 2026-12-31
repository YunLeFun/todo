using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;
using YunTodo.Core.Models;

namespace YunTodo.Core.SharedLists;

public sealed record SharedMemberPreview
{
    public string Uid { get; init; } = "";
    public string DisplayName { get; init; } = "";
    public string? AvatarUrl { get; init; }
    public bool IsAdmin { get; init; }
    public string Role { get; init; } = "editor";
}

public sealed record SharedListSummary
{
    public string MembershipInstanceId { get; init; } = "";
    private IReadOnlyList<string> _groupTags = [];

    public string Id { get; init; } = "";
    public string Title { get; init; } = "";
    public bool IsAdmin { get; init; }
    public string Role { get; init; } = "member";
    public string ListRevision { get; init; } = "";
    public bool AllowCollaboratorDelete { get; init; }

    [JsonPropertyName("groupTags")]
    public IReadOnlyList<string> GroupTags
    {
        get => _groupTags;
        init => _groupTags = TodoTagHelper.NormalizeGroupTags(value);
    }

    public int MemberCount { get; init; }
    public IReadOnlyList<SharedMemberPreview> MembersPreview { get; init; } = [];
    public string CreatedAt { get; init; } = "";
    public string UpdatedAt { get; init; } = "";

    [JsonIgnore]
    public bool IsOwner => string.Equals(Role, "owner", StringComparison.OrdinalIgnoreCase);

    [JsonIgnore]
    public string RoleDisplay => IsOwner ? "创建者" : IsAdmin ? "管理员" : "协作者";

    [JsonIgnore]
    public string SubtitleText => $"{RoleDisplay} · {MemberCount} 人";
}

public sealed record SharedListMember
{
    public string Uid { get; init; } = "";
    public string DisplayName { get; init; } = "";
    public string? AvatarUrl { get; init; }
    public bool IsAdmin { get; init; }
    public string Role { get; init; } = "member";
    public string JoinedAt { get; init; } = "";
    public string MembershipInstanceId { get; init; } = "";

    [JsonIgnore]
    public bool IsOwner => string.Equals(Role, "owner", StringComparison.OrdinalIgnoreCase);

    [JsonIgnore]
    public string RoleLabel => IsOwner ? "创建者" : IsAdmin ? "管理员" : "成员";
}

public sealed record SharedProfileSyncResult
{
    public string DisplayName { get; init; } = "";
    public string? AvatarUrl { get; init; }
}

public sealed record SharedRenameTagResult
{
    public SharedListSummary List { get; init; } = new();
    public string FromTag { get; init; } = "";
    public string ToTag { get; init; } = "";
    public int UpdatedTaskCount { get; init; }
}

public sealed record SharedListHeader
{
    private IReadOnlyList<string> _groupTags = [];

    public string Id { get; init; } = "";
    public string Title { get; init; } = "";
    public string OwnerUid { get; init; } = "";
    public bool IsAdmin { get; init; }
    public string Role { get; init; } = "member";
    public string ListRevision { get; init; } = "";
    public string MembershipInstanceId { get; init; } = "";
    public string CreatedAt { get; init; } = "";
    public string UpdatedAt { get; init; } = "";

    [JsonIgnore]
    public bool IsOwner => string.Equals(Role, "owner", StringComparison.OrdinalIgnoreCase);

    public bool AllowCollaboratorDelete { get; init; }

    [JsonPropertyName("groupTags")]
    public IReadOnlyList<string> GroupTags
    {
        get => _groupTags;
        init => _groupTags = TodoTagHelper.NormalizeGroupTags(value);
    }

    public bool CanDeleteTask(SharedTaskRecord task, string? currentUid) =>
        IsOwner
        || IsAdmin
        || AllowCollaboratorDelete
        || (!string.IsNullOrWhiteSpace(currentUid) && string.Equals(task.CreatedByUid, currentUid, StringComparison.Ordinal));
}

public sealed record SharedTaskValue : IJsonOnDeserialized
{
    private IReadOnlyList<string>? _tags;

    public required string Title { get; init; }
    public TodoStatus Status { get; init; } = TodoStatus.NotStarted;
    public TodoImportance? Importance { get; init; }
    public TodoBody? Body { get; init; }
    public TodoDateTime? DueDateTime { get; init; }
    public IReadOnlyList<TodoChecklistItem>? ChecklistItems { get; init; }
    public IReadOnlyList<TodoLinkedResource>? LinkedResources { get; init; }
    public string? AssigneeUid { get; init; }

    public IReadOnlyList<string>? Tags
    {
        get => _tags;
        init => _tags = value;
    }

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

public sealed record SharedTaskRecord
{
    public string Id { get; init; } = "";
    public int Version { get; init; }
    public SharedTaskValue? Value { get; init; }
    public string CreatedByUid { get; init; } = "";
    public string UpdatedByUid { get; init; } = "";
    public string? CompletedByUid { get; init; }
    public string? CompletedAt { get; init; }
    public string CreatedAt { get; init; } = "";
    public string UpdatedAt { get; init; } = "";
    public string? LastActivityAt { get; init; }
    public string? DeletedAt { get; init; }

    [JsonIgnore]
    public string Title => Value?.Title ?? "(已删除)";

    [JsonIgnore]
    public bool IsCompleted => Value?.IsCompleted == true;

    [JsonIgnore]
    public bool IsImportant => Value?.IsImportant == true;

    [JsonIgnore]
    public string CheckGlyph => IsCompleted ? "\uE73E" : "\uEA3A";

    [JsonIgnore]
    public string StarGlyph => IsImportant ? "\uE735" : "\uE734";

    [JsonIgnore]
    public string SubtitleText
    {
        get
        {
            var parts = new List<string>();
            if (!IsCompleted && Value is not null && TodoStatusPresentation.GetSecondaryBadgeLabel(Value.Status) is { } statusLabel)
                parts.Add(statusLabel);
            if (Value?.DueDate is { } due)
                parts.Add($"截止 {TodoJson.FormatDateKey(due)}");
            if (Value?.Tags is { Count: > 0 } tags)
                parts.Add(string.Join(", ", tags.Select(t => $"#{t}")));
            if (Value?.ChecklistItems is { Count: > 0 } steps)
                parts.Add($"步骤 {steps.Count(s => s.IsChecked)}/{steps.Count}");
            if (!string.IsNullOrWhiteSpace(Value?.Body?.Content))
                parts.Add("备注");
            return string.Join(" · ", parts);
        }
    }
}

public sealed record SharedListSnapshot
{
    public required SharedListHeader List { get; init; }
    public IReadOnlyList<SharedListMember> Members { get; init; } = [];
    public IReadOnlyList<SharedTaskRecord> Tasks { get; init; } = [];
}

public sealed record SharedSnapshotFetchResult(
    bool NotModified,
    SharedListSnapshot? Snapshot,
    string? ETag);

public sealed record SharedInviteSummary
{
    public string Id { get; init; } = "";
    public string ExpiresAt { get; init; } = "";
    public int MaxUses { get; init; }
    public int UseCount { get; init; }
    public string CreatedAt { get; init; } = "";

    [JsonIgnore]
    public string UsageSummary => $"已使用 {UseCount}/{MaxUses} · 过期 {ExpiresAt}";
}

public sealed record CreatedSharedInvite
{
    public required SharedInviteSummary Invite { get; init; }
    public string Token { get; init; } = "";
}

public sealed record SharedInvitePreview
{
    public string ListId { get; init; } = "";
    public string ListTitle { get; init; } = "";
    public string? OwnerDisplayName { get; init; }
    public string? OwnerAvatarUrl { get; init; }
    public int MemberCount { get; init; }
    public int MaxMembers { get; init; }
    public bool AlreadyMember { get; init; }
    public string ExpiresAt { get; init; } = "";
}

public sealed record JoinSharedInviteResult
{
    public string Status { get; init; } = "";
    public required SharedListSummary List { get; init; }
}

public sealed record SharedMutationOutcome
{
    public SharedTaskRecord? Task { get; init; }
    public string ListRevision { get; init; } = "";
}

public sealed class SharedApiException : Exception
{
    public int StatusCode { get; }
    public string Code { get; }
    public SharedTaskRecord? ConflictTask { get; }
    public string? ListRevision { get; }

    public SharedApiException(
        int statusCode,
        string code,
        string message,
        SharedTaskRecord? conflictTask = null,
        string? listRevision = null)
        : base(message)
    {
        StatusCode = statusCode;
        Code = code;
        ConflictTask = conflictTask;
        ListRevision = listRevision;
    }
}

public static partial class SharedInviteTokenParser
{
    [GeneratedRegex("^[A-Za-z0-9_-]{16,}$")]
    private static partial Regex RawTokenRegex();

    public static string? ExtractToken(string? rawInput)
    {
        if (string.IsNullOrWhiteSpace(rawInput))
            return null;

        var trimmed = rawInput.Trim();
        if (RawTokenRegex().IsMatch(trimmed))
            return trimmed;

        if (trimmed.StartsWith('#'))
            return ExtractTokenFromFragment(trimmed);

        if (trimmed.StartsWith("/join#", StringComparison.OrdinalIgnoreCase)
            || trimmed.StartsWith("/join/#", StringComparison.OrdinalIgnoreCase)
            || trimmed.StartsWith("/shared-lists/join#", StringComparison.OrdinalIgnoreCase))
        {
            var idx = trimmed.IndexOf('#');
            if (idx >= 0)
                return ExtractTokenFromFragment(trimmed[idx..]);
        }

        if (Uri.TryCreate(trimmed, UriKind.Absolute, out var uri))
            return ExtractToken(uri);

        return null;
    }

    public static string? ExtractToken(Uri? uri)
    {
        if (uri is null || string.IsNullOrWhiteSpace(uri.Fragment))
            return null;

        return ExtractTokenFromFragment(uri.Fragment);
    }

    public static string BuildShareUrl(string webOrigin, string token) =>
        $"{webOrigin.TrimEnd('/')}/join#token={Uri.EscapeDataString(token)}";

    private static string? ExtractTokenFromFragment(string fragment)
    {
        var raw = fragment.TrimStart('#');
        foreach (var pair in raw.Split('&', StringSplitOptions.RemoveEmptyEntries))
        {
            var eq = pair.IndexOf('=');
            if (eq <= 0)
                continue;
            var key = Uri.UnescapeDataString(pair[..eq]);
            var val = Uri.UnescapeDataString(pair[(eq + 1)..]);
            if (string.Equals(key, "token", StringComparison.OrdinalIgnoreCase) && RawTokenRegex().IsMatch(val))
                return val;
        }
        return null;
    }
}

public static class SharedChecklistHelper
{
    public static bool HasConfirmedCompletion(SharedTaskValue? previous, SharedTaskValue? requested, SharedTaskValue? saved)
    {
        if (previous is null || requested is null || saved is null)
            return false;
        if (!previous.IsCompleted && requested.IsCompleted && saved.IsCompleted)
            return true;
        var uncheckedIds = (previous.ChecklistItems ?? [])
            .Where(step => !step.IsChecked && !string.IsNullOrEmpty(step.Id))
            .Select(step => step.Id).ToHashSet();
        uncheckedIds.IntersectWith((requested.ChecklistItems ?? []).Where(step => step.IsChecked).Select(step => step.Id));
        return saved.ChecklistItems?.Any(step => step.IsChecked && uncheckedIds.Contains(step.Id)) == true;
    }

    public static IReadOnlyList<TodoChecklistItem>? MoveStep(
        IReadOnlyList<TodoChecklistItem>? items,
        int fromIndex,
        int toIndex)
    {
        if (items is null || items.Count <= 1)
            return null;
        if (fromIndex < 0 || fromIndex >= items.Count)
            return null;
        var targetIndex = Math.Clamp(toIndex, 0, items.Count - 1);
        if (fromIndex == targetIndex)
            return null;

        var copy = items.ToList();
        var moved = copy[fromIndex];
        copy.RemoveAt(fromIndex);
        copy.Insert(targetIndex, moved);
        return copy;
    }

    public static bool HasOrderOrContentChanged(
        IReadOnlyList<TodoChecklistItem>? original,
        IReadOnlyList<TodoChecklistItem> current)
    {
        var origCount = original?.Count ?? 0;
        if (origCount != current.Count)
            return true;
        if (original is null)
            return false;
        for (var i = 0; i < origCount; i++)
        {
            if (!string.Equals(original[i].Id, current[i].Id, StringComparison.Ordinal)
                || !string.Equals(original[i].DisplayName, current[i].DisplayName, StringComparison.Ordinal)
                || original[i].IsChecked != current[i].IsChecked)
            {
                return true;
            }
        }
        return false;
    }
}
