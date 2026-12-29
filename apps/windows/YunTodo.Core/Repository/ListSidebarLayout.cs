using YunTodo.Core.Models;

namespace YunTodo.Core.Repository;

public readonly record struct SidebarItem
{
    public string Id { get; }
    public bool IsGroup { get; }
    public string Key => IsGroup ? $"group:{Id}" : $"list:{Id}";

    private SidebarItem(string id, bool isGroup) => (Id, IsGroup) = (id.Trim().ToLowerInvariant(), isGroup);

    public static SidebarItem Group(string id) => new(id, true);
    public static SidebarItem List(string id) => new(id, false);
}

public sealed record SidebarRow(SidebarItem Item, string? ParentId, TodoListItem? List, TodoListGroupBucket? Group);
public sealed record SidebarTarget(string? GroupId, SidebarItem? Before);
public enum SidebarEdge { Before, After, Inside }
public sealed record SidebarDrop(SidebarTarget Target, SidebarItem Marker, SidebarEdge Edge);

public sealed class ListSidebarLayout
{
    public IReadOnlyList<TodoListGroupBucket> Groups { get; }
    public IReadOnlyList<TodoListItem> Ungrouped { get; }
    public IReadOnlyList<SidebarItem> Roots => _roots;
    public IReadOnlyList<SidebarRow> Rows { get; }
    private readonly Dictionary<SidebarItem, SidebarRow> _items = [];
    private readonly Dictionary<string, List<SidebarItem>> _children = new(StringComparer.OrdinalIgnoreCase);
    private readonly List<SidebarItem> _roots;

    public ListSidebarLayout(
        IReadOnlyList<TodoListItem> lists,
        ListGroupPreferences prefs,
        IReadOnlyDictionary<string, string>? updatedAtById = null)
    {
        Groups = TodoListGroupBucket.BuildBuckets(lists, prefs, updatedAtById);
        var roots = new List<SidebarItem>();
        foreach (var bucket in Groups)
        {
            var group = SidebarItem.Group(bucket.GroupId);
            roots.Add(group);
            _items[group] = new(group, null, null, bucket);
            var children = new List<SidebarItem>();
            foreach (var list in bucket.Lists)
            {
                var child = SidebarItem.List(list.Id);
                _items[child] = new(child, group.Id, list, null);
                children.Add(child);
            }
            _children[group.Id] = children;
        }

        foreach (var list in lists.OrderBy(l => l.Title, StringComparer.CurrentCultureIgnoreCase))
        {
            var item = SidebarItem.List(list.Id);
            if (_items.TryAdd(item, new(item, null, list, null)))
                roots.Add(item);
        }
        var ranks = prefs.RootOrder.Select((key, index) => (key, index))
            .ToDictionary(x => x.key, x => x.index, StringComparer.OrdinalIgnoreCase);
        _roots = roots.OrderBy(item => ranks.GetValueOrDefault(item.Key, int.MaxValue)).ToList();
        Ungrouped = _roots.Where(item => !item.IsGroup).Select(item => _items[item].List!).ToList();
        var rows = new List<SidebarRow>();
        foreach (var item in _roots)
        {
            rows.Add(_items[item]);
            if (_items[item].Group is { IsCollapsed: false })
                rows.AddRange(_children[item.Id].Select(child => _items[child]));
        }
        Rows = rows;
    }

    private List<SidebarItem>? Siblings(string? groupId) =>
        groupId is null ? _roots : _children.GetValueOrDefault(groupId);

    public SidebarTarget? Step(SidebarItem item, int delta)
    {
        if (delta is not (-1 or 1) || !_items.TryGetValue(item, out var row) || Siblings(row.ParentId) is not { } siblings)
            return null;
        var index = siblings.IndexOf(item);
        if (index < 0 || index + delta < 0 || index + delta >= siblings.Count)
            return null;
        return new(row.ParentId, delta < 0 ? siblings[index - 1] : index + 2 < siblings.Count ? siblings[index + 2] : null);
    }

    public SidebarTarget? AfterGroup(string groupId)
    {
        var index = _roots.IndexOf(SidebarItem.Group(groupId));
        if (index < 0) return null;
        return new(null, index + 1 < _roots.Count ? _roots[index + 1] : null);
    }

    public SidebarDrop? Drop(SidebarItem source, SidebarItem hover, double fraction)
    {
        if (!_items.ContainsKey(source) || !_items.TryGetValue(hover, out var row)
            || (source.IsGroup && source.Id == row.ParentId))
            return null;

        if (!source.IsGroup && hover.IsGroup && fraction is >= 0.3 and <= 0.7)
            return new(new(hover.Id, null), hover, SidebarEdge.Inside);

        var parent = row.ParentId;
        var anchor = hover;
        if (parent is not null && (source.IsGroup || (fraction > 0.78 && _children[parent][^1] == hover)))
        {
            anchor = SidebarItem.Group(parent);
            parent = null;
        }
        else if (source == hover)
            return null;
        else if (fraction < 0.5)
            return new(new(parent, hover), hover, SidebarEdge.Before);

        var siblings = Siblings(parent)!;
        var index = siblings.IndexOf(anchor);
        var marker = _items[anchor].Group is { IsCollapsed: false } ? _children[anchor.Id][^1] : anchor;
        return new(new(parent, index + 1 < siblings.Count ? siblings[index + 1] : null), marker, SidebarEdge.After);
    }

    // Resolve against a fresh snapshot in the write transaction. Only membership changes need an outbox record.
    internal (ListGroupPreferences Preferences, bool MembershipChanged, TodoListGroup? Group)? Move(
        ListGroupPreferences prefs, SidebarItem item, SidebarTarget target)
    {
        if (!_items.TryGetValue(item, out var source) || (item.IsGroup && target.GroupId is not null)
            || Siblings(target.GroupId) is not { } siblings)
            return null;
        var next = siblings.Where(other => other != item).ToList();
        var index = target.Before is { } before ? next.IndexOf(before) : next.Count;
        if (index < 0) return null;
        next.Insert(index, item);
        if (next.SequenceEqual(siblings)) return null;

        var roots = target.GroupId is null ? next : _roots.Where(other => other != item).ToList();
        var changed = !string.Equals(source.ParentId, target.GroupId, StringComparison.OrdinalIgnoreCase);
        var orders = new Dictionary<string, IReadOnlyList<string>>(StringComparer.OrdinalIgnoreCase);
        foreach (var (id, children) in _children)
        {
            if (string.Equals(id, target.GroupId, StringComparison.OrdinalIgnoreCase))
                orders[id] = next.Select(child => child.Id).ToList();
            else if (children.Count == 1 && children[0] == item)
                roots.Remove(SidebarItem.Group(id));
            else if (prefs.ListOrderByGroup.TryGetValue(id, out var saved))
                orders[id] = saved.Where(key => SidebarItem.List(key) != item && _items.GetValueOrDefault(SidebarItem.List(key))?.ParentId == id).ToList();
        }

        var groups = roots.Where(key => key.IsGroup).Select(key => key.Id);
        var updated = prefs with
        {
            GroupOrder = target.GroupId is null ? groups.ToList()
                : groups.Intersect(prefs.GroupOrder, StringComparer.OrdinalIgnoreCase).ToList(),
            RootOrder = target.GroupId is null ? roots.Select(key => key.Key).ToList()
                : roots.Select(key => key.Key).Intersect(prefs.RootOrder, StringComparer.OrdinalIgnoreCase).ToList(),
            ListOrderByGroup = orders,
        };
        TodoListGroup? group = null;
        if (target.GroupId is not null)
        {
            var bucket = _items[SidebarItem.Group(target.GroupId)].Group!;
            group = new TodoListGroup { Id = bucket.GroupId, Name = bucket.Name };
            if (changed) updated = updated.WithCollapsed(bucket.GroupId, false);
        }
        return (updated, changed, group);
    }
}
