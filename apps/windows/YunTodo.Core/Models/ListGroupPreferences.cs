using System.Text.Json;
using System.Text.Json.Serialization;

namespace YunTodo.Core.Models;

public sealed record ListGroupPreferences
{
    public static readonly ListGroupPreferences Empty = new([], []);

    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
    };

    public long? SidebarRevision { get; init; }
    public string? SidebarToken { get; init; }
    public IReadOnlyList<string> SidebarMoves { get; init; } = [];

    public ListGroupPreferences MarkMoved(IEnumerable<string> keys) => this with
    {
        SidebarToken = Guid.NewGuid().ToString(),
        SidebarMoves = SidebarMoves.Concat(keys).Distinct().ToArray(),
    };

    public string? SidebarBody()
    {
        if (SidebarToken is null && SidebarRevision.HasValue) return null;
        var order = ListOrderByGroup.Where(p => p.Value.Count > 0)
            .ToDictionary(p => $"group:{p.Key}", p => p.Value.Select(id => $"list:{id}").ToArray());
        var roots = RootOrder.Count > 0 ? RootOrder : GroupOrder.Select(id => $"group:{id}").ToArray();
        if (roots.Count > 0) order["root"] = roots.ToArray();
        if (order.Count == 0) return null;
        var moved = SidebarMoves.Intersect(order.Values.SelectMany(items => items)).ToHashSet();
        if (SidebarRevision.HasValue && moved.Count > 0)
            order = order.Where(p => moved.Overlaps(p.Value)).ToDictionary();
        return JsonSerializer.Serialize(new
        {
            order,
            token = SidebarToken ?? Guid.NewGuid().ToString(),
            moved,
        });
    }

    public ListGroupPreferences Accept(SidebarResponse remote, ListGroupPreferences sent)
    {
        if (SidebarToken != sent.SidebarToken || SidebarRevision != sent.SidebarRevision) return this;
        var root = remote.Order.GetValueOrDefault("root") ?? [];
        var groups = root.Where(k => k.StartsWith("group:", StringComparison.Ordinal)).Select(k => k[6..]).ToList();
        var children = remote.Order.Where(p => p.Key.StartsWith("group:", StringComparison.Ordinal))
            .ToDictionary(p => p.Key[6..], p => (IReadOnlyList<string>)p.Value.Select(k => k[5..]).ToList());
        return new ListGroupPreferences(CollapsedGroupIds, groups, root, children) { SidebarRevision = remote.Revision };
    }

    [JsonPropertyName("collapsedGroupIds")]
    public IReadOnlyList<string> CollapsedGroupIds { get; init; }

    [JsonPropertyName("groupOrder")]
    public IReadOnlyList<string> GroupOrder { get; init; }

    public IReadOnlyList<string> RootOrder { get; init; }

    public IReadOnlyDictionary<string, IReadOnlyList<string>> ListOrderByGroup { get; init; }

    [JsonConstructor]
    public ListGroupPreferences(
        IReadOnlyList<string>? collapsedGroupIds,
        IReadOnlyList<string>? groupOrder,
        IReadOnlyList<string>? rootOrder = null,
        IReadOnlyDictionary<string, IReadOnlyList<string>>? listOrderByGroup = null)
    {
        CollapsedGroupIds = NormalizeIds(collapsedGroupIds);
        GroupOrder = NormalizeIds(groupOrder);
        RootOrder = NormalizeIds(rootOrder);
        var children = new Dictionary<string, IReadOnlyList<string>>(StringComparer.OrdinalIgnoreCase);
        if (listOrderByGroup is not null)
        {
            foreach (var (key, ids) in listOrderByGroup)
                if (NormalizeId(key) is { } id) children[id] = NormalizeIds(ids);
        }
        ListOrderByGroup = children;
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

        return this with { CollapsedGroupIds = next };
    }

    public ListGroupPreferences WithRemovedGroup(string groupId)
    {
        var normalized = NormalizeId(groupId);
        if (normalized is null)
            return this;

        return new ListGroupPreferences(
            CollapsedGroupIds.Where(id => !string.Equals(id, normalized, StringComparison.OrdinalIgnoreCase)).ToList(),
            GroupOrder.Where(id => !string.Equals(id, normalized, StringComparison.OrdinalIgnoreCase)).ToList(),
            RootOrder.Where(key => key != $"group:{normalized}").ToList(),
            ListOrderByGroup.Where(pair => pair.Key != normalized).ToDictionary())
        { SidebarRevision = SidebarRevision, SidebarToken = SidebarToken, SidebarMoves = SidebarMoves };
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
        if (RootOrder.Count == 0)
            return this with { GroupOrder = merged };
        var groups = new Queue<string>(incoming);
        var roots = new List<string>();
        foreach (var key in RootOrder)
        {
            if (!key.StartsWith("group:", StringComparison.Ordinal))
                roots.Add(key);
            else if (incomingSet.Contains(key[6..]) && groups.TryDequeue(out var next))
                roots.Add($"group:{next}");
        }
        roots.AddRange(groups.Select(id => $"group:{id}"));
        return this with { GroupOrder = merged, RootOrder = roots };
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
        return SidebarToken == other.SidebarToken && SidebarRevision == other.SidebarRevision
            && CollapsedGroupIds.SequenceEqual(other.CollapsedGroupIds, StringComparer.OrdinalIgnoreCase)
            && GroupOrder.SequenceEqual(other.GroupOrder, StringComparer.OrdinalIgnoreCase)
            && RootOrder.SequenceEqual(other.RootOrder, StringComparer.OrdinalIgnoreCase)
            && ListOrderByGroup.Count == other.ListOrderByGroup.Count
            && ListOrderByGroup.All(pair => other.ListOrderByGroup.TryGetValue(pair.Key, out var ids)
                && pair.Value.SequenceEqual(ids, StringComparer.OrdinalIgnoreCase));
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
