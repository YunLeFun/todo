using YunTodo.Core.Models;
using YunTodo.Core.SharedLists;

namespace YunTodo.Core.ViewModels;

public sealed record TodoTaskSortOptions(TodoSortMode Mode = TodoSortMode.Default, bool IgnoreOrganizing = false)
{
    public long UpdatedKey(string updatedAt, string? lastActivityAt)
    {
        var activity = Mode == TodoSortMode.Updated && IgnoreOrganizing && lastActivityAt is not null
            ? CompletedCleanupTimestampHelper.ParseTimestamp(lastActivityAt)
            : null;
        return (activity ?? CompletedCleanupTimestampHelper.ParseTimestamp(updatedAt) ?? DateTimeOffset.UnixEpoch)
            .ToUnixTimeMilliseconds();
    }

    public IEnumerable<SharedTaskRecord> SortShared(IEnumerable<SharedTaskRecord> source)
    {
        long Recent(SharedTaskRecord task) => UpdatedKey(task.UpdatedAt, task.LastActivityAt);
        IOrderedEnumerable<SharedTaskRecord> sorted = Mode switch
        {
            TodoSortMode.Created => source.OrderByDescending(t =>
                CompletedCleanupTimestampHelper.ParseTimestamp(t.CreatedAt)?.ToUnixTimeMilliseconds() ?? Recent(t)),
            TodoSortMode.DueDate => source.OrderBy(t => t.Value?.DueDate ?? DateOnly.MaxValue)
                .ThenByDescending(t => t.IsImportant).ThenByDescending(Recent),
            TodoSortMode.Importance => source.OrderByDescending(t => t.IsImportant)
                .ThenBy(t => t.Value?.DueDate ?? DateOnly.MaxValue).ThenByDescending(Recent),
            _ => source.OrderByDescending(Recent),
        };
        return sorted.ThenBy(t => t.Id, StringComparer.Ordinal);
    }
}
