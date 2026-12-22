using System.Globalization;
using System.Text;

namespace YunTodo.Core.Models;

public enum DirectDraftParseFailureReason
{
    Empty,
    TooManyLines,
    LineTooLong,
}

public abstract record DirectDraftParseResult
{
    public sealed record Success(IReadOnlyList<string> Titles) : DirectDraftParseResult;
    public sealed record Failure(DirectDraftParseFailureReason Reason, string ErrorMessage) : DirectDraftParseResult;
}

public static class SmartAddRouting
{
    public const int MaxDirectDrafts = 20;
    public const int MaxDirectTitleLength = 200;
    // <smart-add-topics:start>
    public static readonly string[][] Topics =
    [
        ["购物", "采购", "买", "超市"],
        ["工作", "开会", "会议", "周报", "月报", "季度报告", "汇报"],
        ["运动", "健身", "跑步", "游泳", "训练"],
        ["bug", "闪退", "崩溃", "修复"],
        ["学习", "复习", "背单词", "课程"],
    ];
    // <smart-add-topics:end>

    private static bool IsAsciiAlphaNum(char ch) =>
        (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9');

    private static int CountCodePoints(string value) =>
        value.EnumerateRunes().Count();

    private static string TruncateByCodePoints(string value, int maxCodePoints)
    {
        if (CountCodePoints(value) <= maxCodePoints)
            return value;
        var sb = new StringBuilder();
        var count = 0;
        foreach (var rune in value.EnumerateRunes())
        {
            if (count >= maxCodePoints)
                break;
            sb.Append(rune.ToString());
            count++;
        }
        return sb.ToString().TrimEnd();
    }

    public static bool ContainsToken(string haystack, string needle)
    {
        if (string.IsNullOrWhiteSpace(haystack) || string.IsNullOrWhiteSpace(needle))
            return false;

        var text = haystack.Trim().Normalize(NormalizationForm.FormC).ToLowerInvariant();
        var token = needle.Trim().Normalize(NormalizationForm.FormC).ToLowerInvariant();
        if (text.Length == 0 || token.Length == 0 || token.Length > text.Length)
            return false;

        var startsAscii = IsAsciiAlphaNum(token[0]);
        var endsAscii = IsAsciiAlphaNum(token[^1]);
        if (!startsAscii && !endsAscii)
            return text.Contains(token, StringComparison.Ordinal);

        var startIndex = 0;
        while (startIndex <= text.Length - token.Length)
        {
            var idx = text.IndexOf(token, startIndex, StringComparison.Ordinal);
            if (idx < 0)
                return false;

            var after = idx + token.Length;
            var leftOk = !startsAscii || idx == 0 || !IsAsciiAlphaNum(text[idx - 1]);
            var rightOk = !endsAscii || after == text.Length || !IsAsciiAlphaNum(text[after]);
            if (leftOk && rightOk)
                return true;

            startIndex = idx + 1;
        }
        return false;
    }

    public static bool MatchesTopic(string title, string name)
    {
        if (string.IsNullOrWhiteSpace(title) || string.IsNullOrWhiteSpace(name))
            return false;

        var cleanTitle = title.Trim();
        var cleanName = name.Trim();
        if (ContainsToken(cleanTitle, cleanName))
            return true;

        var lowerName = cleanName.Normalize(NormalizationForm.FormC).ToLowerInvariant();
        return Topics.Any(words =>
            words.Any(word => string.Equals(word, lowerName, StringComparison.OrdinalIgnoreCase))
            && words.Any(word => ContainsToken(cleanTitle, word)));
    }

    public static string? SuggestList(string title, IEnumerable<(string Id, string Title)> personalLists)
    {
        string? matchedId = null;
        foreach (var (id, listTitle) in personalLists)
        {
            if (!MatchesTopic(title, listTitle))
                continue;
            if (matchedId is not null)
                return null;
            matchedId = id;
        }
        return matchedId;
    }

    public static IReadOnlyList<string> SuggestTags(
        string title,
        IEnumerable<string> candidateTags,
        IEnumerable<string>? explicitTags = null,
        string? presetTag = null)
    {
        var explicitKeys = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        if (explicitTags is not null)
        {
            foreach (var raw in explicitTags)
            {
                var clean = TodoTagHelper.NormalizeSingle(raw, maxLength: null);
                if (!string.IsNullOrEmpty(clean))
                    explicitKeys.Add(clean);
            }
        }

        string? validPreset = null;
        if (!string.IsNullOrWhiteSpace(presetTag))
        {
            var cleanPreset = TodoTagHelper.NormalizeSingle(presetTag, maxLength: null);
            if (!string.IsNullOrEmpty(cleanPreset)
                && CountCodePoints(cleanPreset) <= TodoTagHelper.MaxLength
                && !explicitKeys.Contains(cleanPreset))
            {
                validPreset = cleanPreset;
            }
        }

        var suggestions = new List<string>();
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var raw in candidateTags)
        {
            var clean = TodoTagHelper.NormalizeSingle(raw, maxLength: null);
            if (string.IsNullOrEmpty(clean) || CountCodePoints(clean) > TodoTagHelper.MaxLength)
                continue;
            if (explicitKeys.Contains(clean)
                || (validPreset is not null && string.Equals(clean, validPreset, StringComparison.OrdinalIgnoreCase))
                || !seen.Add(clean))
            {
                continue;
            }
            if (MatchesTopic(title, clean))
            {
                suggestions.Add(clean);
                if (suggestions.Count >= 2)
                    break;
            }
        }

        if (validPreset is null)
            return suggestions.Take(TodoTagHelper.MaxCount).ToList();

        var combined = new List<string>(1 + suggestions.Count) { validPreset };
        combined.AddRange(suggestions);
        return combined.Take(TodoTagHelper.MaxCount).ToList();
    }

    public static IReadOnlyList<string> NormalizeCombinedTags(
        IEnumerable<string> explicitTags,
        IEnumerable<string> inheritedTags)
    {
        var result = new List<string>();
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var raw in explicitTags.Concat(inheritedTags))
        {
            var clean = TodoTagHelper.NormalizeSingle(raw, maxLength: null);
            if (string.IsNullOrEmpty(clean))
                continue;
            var truncated = TruncateByCodePoints(clean, TodoTagHelper.MaxLength);
            if (string.IsNullOrEmpty(truncated) || !seen.Add(truncated))
                continue;
            result.Add(truncated);
            if (result.Count >= TodoTagHelper.MaxCount)
                break;
        }
        return result;
    }

    public static string FormatPartialSaveError(int savedCount, int remainingCount, string detail) =>
        savedCount > 0
            ? string.Create(CultureInfo.InvariantCulture, $"已保存前 {savedCount} 条待办，剩余 {remainingCount} 条未保存：{detail}")
            : detail;

    public static DirectDraftParseResult ParseDirectDraftTitles(string? raw)
    {
        if (string.IsNullOrEmpty(raw))
            return new DirectDraftParseResult.Failure(DirectDraftParseFailureReason.Empty, "请输入待办内容");

        var titles = raw
            .Replace("\r\n", "\n", StringComparison.Ordinal)
            .Replace("\r", "\n", StringComparison.Ordinal)
            .Split('\n')
            .Select(line => line.Trim())
            .Where(line => line.Length > 0)
            .ToList();

        if (titles.Count == 0)
            return new DirectDraftParseResult.Failure(DirectDraftParseFailureReason.Empty, "请输入待办内容");

        if (titles.Count > MaxDirectDrafts)
        {
            return new DirectDraftParseResult.Failure(
                DirectDraftParseFailureReason.TooManyLines,
                "直接添加一次最多支持 20 条待办，请减少行数或使用智能识别");
        }

        if (titles.Any(title => title.Length > MaxDirectTitleLength))
        {
            return new DirectDraftParseResult.Failure(
                DirectDraftParseFailureReason.LineTooLong,
                "单条待办标题不能超过 200 个字符，请换行拆分或使用智能识别");
        }

        return new DirectDraftParseResult.Success(titles);
    }
}
