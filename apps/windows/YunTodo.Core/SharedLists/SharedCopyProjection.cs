using System.Globalization;
using System.Net;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using YunTodo.Core.Models;
using YunTodo.Core.Repository;

namespace YunTodo.Core.SharedLists;

public sealed record SharedProjectedTask(
    string TaskId,
    string MutationId,
    SharedTaskValue Value);

public sealed record SharedCopyProjectionResult
{
    public IReadOnlyList<SharedProjectedTask> Included { get; init; } = [];
    public IReadOnlyList<string> SkippedTitles { get; init; } = [];
    public int TruncatedTaskCount { get; init; }
    public int CompletedSkippedCount { get; init; }
    public int DroppedAttachmentsCount { get; init; }
    public int DroppedRecurrenceCount { get; init; }
    public int DroppedMyDayCount { get; init; }
    public int DroppedHtmlBodyCount { get; init; }
    public int TruncatedBodyCount { get; init; }
    public int DroppedInvalidLinkCount { get; init; }
    public int TruncatedLinkCount { get; init; }
    public int TruncatedChecklistCount { get; init; }
    public int TagsTrimmedCount { get; init; }

    public IReadOnlyList<string> DowngradeSummaryLines
    {
        get
        {
            var lines = new List<string>();
            if (CompletedSkippedCount > 0)
                lines.Add($"跳过 {CompletedSkippedCount} 条已完成待办");
            if (TruncatedTaskCount > 0)
                lines.Add($"超出单次 {SharedCopyProjection.MaxCopyTasks} 项复制上限，剩余 {TruncatedTaskCount} 项未纳入本次复制");
            if (DroppedAttachmentsCount > 0)
                lines.Add($"{DroppedAttachmentsCount} 项任务的私有图片附件不会带入共享清单");
            if (DroppedRecurrenceCount > 0)
                lines.Add($"{DroppedRecurrenceCount} 项任务的重复规则与本地提醒不会带入共享清单");
            if (DroppedMyDayCount > 0)
                lines.Add($"{DroppedMyDayCount} 项任务的「我的一天」标记不会带入");
            if (DroppedHtmlBodyCount > 0)
                lines.Add($"{DroppedHtmlBodyCount} 项任务的 HTML 备注已转为纯文本");
            if (TruncatedBodyCount > 0)
                lines.Add($"{TruncatedBodyCount} 项任务的备注超过 20,000 个字符，已自动截断");
            if (DroppedInvalidLinkCount > 0)
                lines.Add($"{DroppedInvalidLinkCount} 个非 HTTP(S) 链接或不支持的资源已过滤");
            if (TruncatedLinkCount > 0)
                lines.Add($"{TruncatedLinkCount} 个超出单任务 {SharedCopyProjection.MaxLinkedResources} 条上限的链接未带入");
            if (TruncatedChecklistCount > 0)
                lines.Add($"{TruncatedChecklistCount} 项任务的超长或超出 {SharedCopyProjection.MaxChecklistItems} 条上限的子步骤已裁剪");
            if (TagsTrimmedCount > 0)
                lines.Add($"{TagsTrimmedCount} 条待办的超限标签已按共享规范裁剪或略过");
            if (SkippedTitles.Count > 0)
                lines.Add($"{SkippedTitles.Count} 项任务超过 32 KB 单条体积限制，未纳入复制");
            return lines;
        }
    }
}

public static partial class SharedCopyProjection
{
    public const int MaxPayloadBytes = 32 * 1024;
    public const int MaxCopyTasks = 50;
    public const int MaxChecklistItems = 100;
    public const int MaxLinkedResources = 20;
    public const int MaxListTitleCodePoints = 200;
    public const int MaxLinkDisplayNameCodePoints = 256;
    public const int MaxBodyCodePoints = 20_000;

    [GeneratedRegex(@"<br\s*/?>", RegexOptions.IgnoreCase)]
    private static partial Regex HtmlBreakRegex();

    [GeneratedRegex(@"</p\s*>|</div\s*>|</li\s*>", RegexOptions.IgnoreCase)]
    private static partial Regex HtmlBlockEndRegex();

    [GeneratedRegex(@"<[^>]+>")]
    private static partial Regex HtmlTagRegex();

    [GeneratedRegex(@"\n{3,}")]
    private static partial Regex ExtraNewlineRegex();

    public static int CountCodePoints(string raw)
    {
        var count = 0;
        foreach (var _ in raw.EnumerateRunes())
            count++;
        return count;
    }

    public static string PrefixCodePoints(string raw, int limit)
    {
        if (limit <= 0 || string.IsNullOrEmpty(raw))
            return "";
        var sb = new StringBuilder();
        var count = 0;
        foreach (var rune in raw.EnumerateRunes())
        {
            if (count >= limit)
                break;
            sb.Append(rune);
            count++;
        }
        return sb.ToString();
    }

    public static string BuildSharedCopyTitle(string sourceTitle, string suffix = "（共享）")
    {
        var cleanSource = SanitizeControlFree(sourceTitle).Trim();
        if (string.IsNullOrEmpty(cleanSource))
            return "";
        var suffixCount = CountCodePoints(suffix);
        var maxBaseCount = Math.Max(1, MaxListTitleCodePoints - suffixCount);
        if (CountCodePoints(cleanSource) <= maxBaseCount)
            return $"{cleanSource}{suffix}";
        return $"{PrefixCodePoints(cleanSource, maxBaseCount).TrimEnd()}{suffix}";
    }

    public static SharedCopyProjectionResult ProjectPersonalTasks(
        IReadOnlyList<TodoTaskItem> tasks,
        bool includeCompleted = false,
        int maxTasks = MaxCopyTasks,
        string? timeZoneId = null)
    {
        var resolvedTz = string.IsNullOrWhiteSpace(timeZoneId) ? TimeZoneInfo.Local.Id : timeZoneId.Trim();
        var eligible = new List<TodoTaskItem>(tasks.Count);
        var completedSkippedCount = 0;
        foreach (var task in tasks)
        {
            if (task.IsCompleted && !includeCompleted)
            {
                completedSkippedCount++;
                continue;
            }
            eligible.Add(task);
        }

        var batch = eligible.Take(maxTasks).ToList();
        var truncatedTaskCount = Math.Max(0, eligible.Count - batch.Count);
        var included = new List<SharedProjectedTask>(batch.Count);
        var skippedTitles = new List<string>();
        var droppedAttachmentsCount = 0;
        var droppedRecurrenceCount = 0;
        var droppedMyDayCount = 0;
        var droppedHtmlBodyCount = 0;
        var truncatedBodyCount = 0;
        var droppedInvalidLinkCount = 0;
        var truncatedLinkCount = 0;
        var truncatedChecklistCount = 0;
        var tagsTrimmedCount = 0;

        foreach (var task in batch)
        {
            var v = task.Value;
            if (v.Attachments is { Count: > 0 })
                droppedAttachmentsCount++;
            if (v.Recurrence is not null || v.IsReminderOn == true || v.ReminderDateTime is not null || v.AdditionalReminders is { Count: > 0 })
                droppedRecurrenceCount++;
            if (!string.IsNullOrWhiteSpace(v.MyDayDate))
                droppedMyDayCount++;

            var rawTitle = SanitizeControlFree(v.Title).Trim();
            var safeTitle = string.IsNullOrEmpty(rawTitle) ? "未命名待办" : PrefixCodePoints(rawTitle, 512);

            TodoBody? bodyValue = null;
            if (v.Body is not null)
            {
                var isHtml = string.Equals(v.Body.ContentType, "html", StringComparison.OrdinalIgnoreCase);
                var plain = SanitizeControlFree(ExtractPlainText(v.Body.Content, isHtml)).Trim();
                if (!string.IsNullOrEmpty(plain))
                {
                    if (isHtml)
                        droppedHtmlBodyCount++;
                    if (CountCodePoints(plain) > MaxBodyCodePoints)
                    {
                        plain = PrefixCodePoints(plain, MaxBodyCodePoints - 1) + "…";
                        truncatedBodyCount++;
                    }
                    bodyValue = new TodoBody { Content = plain, ContentType = "text" };
                }
            }

            TodoDateTime? dueValue = null;
            if (v.DueDateTime is not null)
            {
                var cleanDateTime = SanitizeControlFree(v.DueDateTime.DateTime).Trim();
                if (!string.IsNullOrEmpty(cleanDateTime)
                    && cleanDateTime.Length <= 64
                    && DateTimeOffset.TryParse(cleanDateTime, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out _))
                {
                    var cleanTz = string.IsNullOrWhiteSpace(v.DueDateTime.TimeZone)
                        ? null
                        : PrefixCodePoints(SanitizeControlFree(v.DueDateTime.TimeZone).Trim(), 100);
                    dueValue = new TodoDateTime { DateTime = cleanDateTime, TimeZone = cleanTz };
                }
            }
            if (dueValue is null && v.DueDate is { } dueDate)
            {
                dueValue = new TodoDateTime
                {
                    DateTime = $"{TodoJson.FormatDateKey(dueDate)}T00:00:00",
                    TimeZone = resolvedTz,
                };
            }

            var seenChecklistIds = new HashSet<string>(StringComparer.Ordinal);
            var checklist = new List<TodoChecklistItem>();
            var checklistWasTrimmed = false;
            if (v.ChecklistItems is { Count: > 0 })
            {
                foreach (var item in v.ChecklistItems)
                {
                    var displayName = SanitizeControlFree(item.DisplayName).Trim();
                    if (string.IsNullOrEmpty(displayName))
                        continue;
                    if (checklist.Count >= MaxChecklistItems)
                    {
                        checklistWasTrimmed = true;
                        break;
                    }
                    var cid = SanitizeControlFree(item.Id ?? "").Trim();
                    if (string.IsNullOrEmpty(cid) || cid.Length > 64 || !seenChecklistIds.Add(cid))
                    {
                        cid = Guid.NewGuid().ToString("D").ToLowerInvariant();
                        seenChecklistIds.Add(cid);
                    }
                    checklist.Add(new TodoChecklistItem
                    {
                        Id = cid,
                        DisplayName = PrefixCodePoints(displayName, 512),
                        IsChecked = item.IsChecked,
                    });
                }
            }

            var validLinks = new List<TodoLinkedResource>();
            if (v.LinkedResources is { Count: > 0 })
            {
                foreach (var link in v.LinkedResources)
                {
                    var safeUrl = SafeHttpUrl(link.WebUrl);
                    if (safeUrl is null)
                    {
                        droppedInvalidLinkCount++;
                        continue;
                    }
                    if (validLinks.Count >= MaxLinkedResources)
                    {
                        truncatedLinkCount++;
                        continue;
                    }
                    var rawName = SanitizeControlFree(link.DisplayName ?? "").Trim();
                    validLinks.Add(new TodoLinkedResource
                    {
                        Id = string.IsNullOrWhiteSpace(link.Id) ? null : PrefixCodePoints(SanitizeControlFree(link.Id).Trim(), 64),
                        WebUrl = safeUrl,
                        DisplayName = string.IsNullOrEmpty(rawName) ? null : PrefixCodePoints(rawName, MaxLinkDisplayNameCodePoints),
                    });
                }
            }

            var rawTags = v.Tags ?? [];
            var projectedTags = TodoTagHelper.Normalize(rawTags, TodoTagHelper.MaxCount, TodoTagHelper.MaxLength);
            var taskTagsTrimmed = rawTags.Count != projectedTags.Count
                || rawTags.Where((t, idx) => !string.Equals(t, projectedTags[idx], StringComparison.Ordinal)).Any();

            var candidate = new SharedTaskValue
            {
                Title = safeTitle,
                Status = v.Status,
                Importance = v.Importance,
                Body = bodyValue,
                DueDateTime = dueValue,
                ChecklistItems = checklist.Count > 0 ? checklist : null,
                LinkedResources = validLinks.Count > 0 ? validLinks : null,
                AssigneeUid = null,
                Tags = projectedTags.Count > 0 ? projectedTags : null,
            };

            if (candidate.ChecklistItems is { Count: > 0 } initialChecklist && ExceedsPayloadLimit(candidate))
            {
                var mutable = initialChecklist.ToList();
                while (mutable.Count > 0 && ExceedsPayloadLimit(candidate))
                {
                    mutable.RemoveAt(mutable.Count - 1);
                    candidate = candidate with { ChecklistItems = mutable.Count > 0 ? mutable : null };
                }
                checklistWasTrimmed = true;
            }
            if (checklistWasTrimmed)
                truncatedChecklistCount++;

            if (candidate.Tags is { Count: > 0 } && ExceedsPayloadLimit(candidate))
            {
                candidate = candidate with { Tags = null };
                taskTagsTrimmed = true;
            }
            if (taskTagsTrimmed)
                tagsTrimmedCount++;

            if (ExceedsPayloadLimit(candidate))
            {
                skippedTitles.Add(safeTitle);
                continue;
            }

            included.Add(new SharedProjectedTask(
                TaskId: Guid.NewGuid().ToString("D").ToLowerInvariant(),
                MutationId: Guid.NewGuid().ToString("D").ToLowerInvariant(),
                Value: candidate));
        }

        return new SharedCopyProjectionResult
        {
            Included = included,
            SkippedTitles = skippedTitles,
            TruncatedTaskCount = truncatedTaskCount,
            CompletedSkippedCount = completedSkippedCount,
            DroppedAttachmentsCount = droppedAttachmentsCount,
            DroppedRecurrenceCount = droppedRecurrenceCount,
            DroppedMyDayCount = droppedMyDayCount,
            DroppedHtmlBodyCount = droppedHtmlBodyCount,
            TruncatedBodyCount = truncatedBodyCount,
            DroppedInvalidLinkCount = droppedInvalidLinkCount,
            TruncatedLinkCount = truncatedLinkCount,
            TruncatedChecklistCount = truncatedChecklistCount,
            TagsTrimmedCount = tagsTrimmedCount,
        };
    }

    public static bool ExceedsPayloadLimit(SharedTaskValue value)
    {
        var json = JsonSerializer.Serialize(value, TodoJson.CamelCaseOptions);
        if (Encoding.UTF8.GetByteCount(json) > MaxPayloadBytes)
            return true;
        return MeasurePgJsonbTextBytes(json) > MaxPayloadBytes;
    }

    public static int MeasurePgJsonbTextBytes(string json)
    {
        using var doc = JsonDocument.Parse(json);
        return Encoding.UTF8.GetByteCount(FormatPgJsonb(doc.RootElement));
    }

    private static string FormatPgJsonb(JsonElement element)
    {
        switch (element.ValueKind)
        {
            case JsonValueKind.Null:
            case JsonValueKind.Undefined:
                return "null";
            case JsonValueKind.True:
                return "true";
            case JsonValueKind.False:
                return "false";
            case JsonValueKind.Number:
                return element.GetRawText();
            case JsonValueKind.String:
                return JsonSerializer.Serialize(element.GetString());
            case JsonValueKind.Array:
                return "[" + string.Join(", ", element.EnumerateArray().Select(FormatPgJsonb)) + "]";
            case JsonValueKind.Object:
                var props = element.EnumerateObject()
                    .OrderBy(p => Encoding.UTF8.GetByteCount(p.Name))
                    .ThenBy(p => p.Name, StringComparer.Ordinal)
                    .Select(p => $"{JsonSerializer.Serialize(p.Name)}: {FormatPgJsonb(p.Value)}");
                return "{" + string.Join(", ", props) + "}";
            default:
                return "null";
        }
    }

    private static string SanitizeControlFree(string raw) => raw.Replace("\0", "", StringComparison.Ordinal);

    private static string ExtractPlainText(string raw, bool isHtml)
    {
        if (!isHtml)
            return raw;
        var withBreaks = HtmlBreakRegex().Replace(raw, "\n");
        var withBlocks = HtmlBlockEndRegex().Replace(withBreaks, "\n");
        var stripped = HtmlTagRegex().Replace(withBlocks, "");
        var decoded = WebUtility.HtmlDecode(stripped).Replace("\r\n", "\n").Replace('\r', '\n');
        return ExtraNewlineRegex().Replace(decoded, "\n\n").Trim();
    }

    private static string? SafeHttpUrl(string? raw)
    {
        var trimmed = raw?.Trim();
        if (string.IsNullOrEmpty(trimmed) || trimmed.Length > 2048)
            return null;
        if (!Uri.TryCreate(trimmed, UriKind.Absolute, out var uri))
            return null;
        if (uri.Scheme is not ("http" or "https") || string.IsNullOrWhiteSpace(uri.Host))
            return null;
        return uri.AbsoluteUri;
    }
}
