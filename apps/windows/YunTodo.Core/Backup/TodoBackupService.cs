using System.Text.Json;
using System.Text.Json.Serialization;
using YunTodo.Core.Models;
using YunTodo.Core.Storage;

namespace YunTodo.Core.Backup;

public sealed record TodoBackupRecord
{
    public required string Id { get; init; }
    public required TodoRecordKind Kind { get; init; }
    public long? Version { get; init; }
    public required JsonElement Value { get; init; }
    public string? CreatedAt { get; init; }
    public string? UpdatedAt { get; init; }
    public string? LastActivityAt { get; init; }
    public string? DeletedAt { get; init; }
}

public sealed record TodoBackupFile
{
    public required string Format { get; init; }
    public required int Version { get; init; }
    public required string ExportedAt { get; init; }
    public string? Source { get; init; }
    public required IReadOnlyList<TodoBackupRecord> Records { get; init; }
}

public sealed record TodoBackupImportOutcome(
    int ListsImported,
    int TasksImported,
    int SkippedInvalidOrDeleted,
    int SkippedDuplicate);

/// <summary>
/// Portable `yunlefun/todo-backup` v1 JSON exporter & importer matching Web / iOS / Android / macOS.
/// Personal lists & tasks only (collaborative shared lists are never included).
/// </summary>
public static class TodoBackupService
{
    public const string FormatId = "yunlefun/todo-backup";
    public const int CurrentVersion = 1;

    private static readonly JsonSerializerOptions PrettyOptions = new(TodoJson.CamelCaseOptions)
    {
        WriteIndented = true,
    };

    public static string SerializeExport(
        IReadOnlyList<StoredTodoRecord> activeRecords,
        DateTimeOffset? exportedAt = null,
        string source = "windows")
    {
        var exportRecords = new List<TodoBackupRecord>();
        foreach (var rec in activeRecords)
        {
            if (rec.DeletedAt is not null || string.IsNullOrWhiteSpace(rec.ValueJson))
                continue;

            var effectiveValueJson = rec.ValueJson;
            if (rec.Kind == TodoRecordKind.Task)
            {
                using var checkDoc = JsonDocument.Parse(effectiveValueJson);
                if (checkDoc.RootElement.ValueKind == JsonValueKind.Object && checkDoc.RootElement.TryGetProperty("categories", out _))
                {
                    if (TodoJson.ParseTaskValue(effectiveValueJson) is { } parsedTask)
                        effectiveValueJson = TodoJson.SerializeTaskValue(parsedTask);
                }
            }

            using var doc = JsonDocument.Parse(effectiveValueJson);
            exportRecords.Add(new TodoBackupRecord
            {
                Id = rec.Id,
                Kind = rec.Kind,
                Version = rec.Version,
                Value = doc.RootElement.Clone(),
                CreatedAt = rec.CreatedAt,
                UpdatedAt = rec.UpdatedAt,
                LastActivityAt = rec.LastActivityAt,
            });
        }

        var file = new TodoBackupFile
        {
            Format = FormatId,
            Version = CurrentVersion,
            ExportedAt = (exportedAt ?? DateTimeOffset.UtcNow).ToUniversalTime().ToString("O"),
            Source = source,
            Records = exportRecords,
        };

        return JsonSerializer.Serialize(file, PrettyOptions);
    }

    public static TodoBackupFile ParseBackupJson(string rawJson)
    {
        if (string.IsNullOrWhiteSpace(rawJson))
            throw new InvalidDataException("备份文件为空。");

        var parsed = JsonSerializer.Deserialize<TodoBackupFile>(rawJson, TodoJson.CamelCaseOptions)
            ?? throw new InvalidDataException("无法解析备份文件 JSON。");

        if (!string.Equals(parsed.Format, FormatId, StringComparison.Ordinal))
            throw new InvalidDataException($"不支持的备份格式：{parsed.Format}（期望 {FormatId}）。");

        if (parsed.Version != CurrentVersion)
            throw new InvalidDataException($"不支持的备份版本：v{parsed.Version}（当前支持 v{CurrentVersion}）。");

        return parsed;
    }

    /// <summary>
    /// Computes the deterministic record ID for imported backup items so repeated imports into the same
    /// partition remain idempotent across retries and devices.
    /// </summary>
    public static string DeterministicBackupImportId(string partitionSubject, string sourceRecordId) =>
        TodoRecurrenceEngine.DeterministicMigrationId($"backup-v1:{partitionSubject}", sourceRecordId);
}
