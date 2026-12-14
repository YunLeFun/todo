using System.Text.Json;
using System.Text.Json.Serialization;

namespace YunleTodo.Core.Models;

public sealed record ListGroupPreferences
{
    public static readonly ListGroupPreferences Empty = new([], []);

    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
    };

    [JsonPropertyName("collapsedGroupIds")]
    public IReadOnlyList<string> CollapsedGroupIds { get; init; }

    [JsonPropertyName("groupOrder")]
    public IReadOnlyList<string> GroupOrder { get; init; }

    [JsonConstructor]
    public ListGroupPreferences(
        IReadOnlyList<string>? collapsedGroupIds,
        IReadOnlyList<string>? groupOrder)
    {
        CollapsedGroupIds = NormalizeIds(collapsedGroupIds);
        GroupOrder = NormalizeIds(groupOrder);
    }

    public bool IsCollapsed(string groupId)
    {
        var normalized = NormalizeId(groupId);
        return normalized is not null
            && CollapsedGroupIds.Contains(normalized, StringComparer.OrdinalIgnoreCase);
    }

    public ListGroupPreferences WithToggledCollapsed(string groupId)
    {
        var normalized = NormalizeId(groupId);
        if (normalized is null)
            return this;
        return WithCollapsed(normalized, !IsCollapsed(normalized));
    }

    public ListGroupPreferences WithCollapsed(string groupId, bool collapsed)
    {
        var normalized = NormalizeId(groupId);
        if (normalized is null)
            return this;

        var next = CollapsedGroupIds
            .Where(id => !string.Equals(id, normalized, StringComparison.OrdinalIgnoreCase))
            .ToList();
        if (collapsed)
            next.Add(normalized);

        return new ListGroupPreferences(next, GroupOrder);
    }

    public ListGroupPreferences WithRemovedGroup(string groupId)
    {
        var normalized = NormalizeId(groupId);
        if (normalized is null)
            return this;

        return new ListGroupPreferences(
            CollapsedGroupIds.Where(id => !string.Equals(id, normalized, StringComparison.OrdinalIgnoreCase)).ToList(),
            GroupOrder.Where(id => !string.Equals(id, normalized, StringComparison.OrdinalIgnoreCase)).ToList());
    }

    public ListGroupPreferences WithMovedGroup(string groupId, int delta, IReadOnlyList<string> currentOrderedIds)
    {
        var normalized = NormalizeId(groupId);
        if (normalized is null || delta == 0)
            return this;

        var baseOrder = NormalizeIds(currentOrderedIds).ToList();
        var index = baseOrder.FindIndex(id => string.Equals(id, normalized, StringComparison.OrdinalIgnoreCase));
        if (index < 0)
            return this;

        var step = delta < 0 ? -1 : 1;
        var targetIndex = index + step;
        if (targetIndex < 0 || targetIndex >= baseOrder.Count)
            return this;

        var moved = baseOrder[index];
        baseOrder.RemoveAt(index);
        baseOrder.Insert(targetIndex, moved);
        return WithReorderedGroups(baseOrder);
    }

    public ListGroupPreferences WithReorderedGroups(IReadOnlyList<string> orderedIds)
    {
        var incoming = NormalizeIds(orderedIds);
        var incomingSet = new HashSet<string>(incoming, StringComparer.OrdinalIgnoreCase);
        var merged = new List<string>(incoming.Count + GroupOrder.Count);
        merged.AddRange(incoming);
        foreach (var existing in GroupOrder)
        {
            if (!incomingSet.Contains(existing))
                merged.Add(existing);
        }
        return new ListGroupPreferences(CollapsedGroupIds, merged);
    }

    public string ToJson() => JsonSerializer.Serialize(this, JsonOptions);

    public static ListGroupPreferences Parse(string? json)
    {
        if (string.IsNullOrWhiteSpace(json))
            return Empty;
        try
        {
            return JsonSerializer.Deserialize<ListGroupPreferences>(json, JsonOptions) ?? Empty;
        }
        catch (JsonException)
        {
            return Empty;
        }
    }

    public bool ValueEquals(ListGroupPreferences? other)
    {
        if (other is null)
            return false;
        return CollapsedGroupIds.SequenceEqual(other.CollapsedGroupIds, StringComparer.OrdinalIgnoreCase)
            && GroupOrder.SequenceEqual(other.GroupOrder, StringComparer.OrdinalIgnoreCase);
    }

    private static string? NormalizeId(string? raw)
    {
        if (string.IsNullOrWhiteSpace(raw))
            return null;
        return raw.Trim().ToLowerInvariant();
    }

    private static IReadOnlyList<string> NormalizeIds(IReadOnlyList<string>? ids)
    {
        if (ids is null || ids.Count == 0)
            return [];
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var result = new List<string>(ids.Count);
        foreach (var raw in ids)
        {
            var normalized = NormalizeId(raw);
            if (normalized is not null && seen.Add(normalized))
                result.Add(normalized);
        }
        return result;
    }
}
