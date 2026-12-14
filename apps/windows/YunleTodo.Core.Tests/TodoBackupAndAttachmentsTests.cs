using System.Net;
using System.Text;
using System.Text.Json;
using Xunit;
using Yunle.Auth;
using YunleTodo.Core.Auth;
using YunleTodo.Core.Backup;
using YunleTodo.Core.Config;
using YunleTodo.Core.Models;
using YunleTodo.Core.Repository;
using YunleTodo.Core.Storage;
using YunleTodo.Core.Sync;

namespace YunleTodo.Core.Tests;

public sealed class TodoBackupAndAttachmentsTests : IAsyncLifetime
{
    private readonly string _tempDir = Path.Combine(Path.GetTempPath(), $"yunle-backup-attach-tests-{Guid.NewGuid():N}");

    public Task InitializeAsync()
    {
        Directory.CreateDirectory(_tempDir);
        return Task.CompletedTask;
    }

    public Task DisposeAsync()
    {
        if (Directory.Exists(_tempDir))
            Directory.Delete(_tempDir, recursive: true);
        return Task.CompletedTask;
    }

    private sealed class StubHttpMessageHandler(Func<HttpRequestMessage, HttpResponseMessage> handler) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken) =>
            Task.FromResult(handler(request));
    }

    [Fact]
    public async Task BackupExportAndImportAreLosslessAndIdempotent()
    {
        await using var sourceRepo = new TodoRepository(_tempDir);
        await sourceRepo.InitializeAsync(TodoPartitionKey.Guest());

        var listId = await sourceRepo.CreateListAsync("工作清单");
        var taskId = await sourceRepo.CreateTaskAsync("提交报告", listId: listId, important: true, addToMyDay: true);
        await sourceRepo.UpdateTaskDetailsAsync(
            taskId,
            note: "附上图表",
            tags: ["Q4", "汇报"]);

        // Seed an environment-bound cloud attachment + legacy "categories" key to verify migration & stripping.
        await sourceRepo.ApplyServerRecordAsync(new SyncRecord
        {
            Id = taskId,
            Kind = TodoRecordKind.Task,
            Version = 2,
            UpdatedAt = "2026-12-14T08:00:00Z",
            Value = JsonDocument.Parse($$"""
                {
                  "title": "提交报告",
                  "status": "notStarted",
                  "importance": "high",
                  "listId": "{{listId}}",
                  "body": { "content": "附上图表", "contentType": "text" },
                  "categories": ["Q4", "汇报"],
                  "attachments": [
                    { "id": "att-1", "name": "chart.png", "contentType": "image/png", "size": 1024, "sha256": "deadbeef" }
                  ]
                }
                """).RootElement.Clone(),
        });

        var exportedJson = await sourceRepo.ExportBackupJsonAsync();
        Assert.DoesNotContain("\"categories\"", exportedJson, StringComparison.Ordinal);
        Assert.Contains("\"tags\"", exportedJson, StringComparison.Ordinal);
        var parsed = TodoBackupService.ParseBackupJson(exportedJson);
        Assert.Equal(TodoBackupService.FormatId, parsed.Format);
        Assert.Equal(TodoBackupService.CurrentVersion, parsed.Version);
        Assert.Equal(2, parsed.Records.Count);

        await using var targetRepo = new TodoRepository(_tempDir);
        await targetRepo.InitializeAsync(new TodoPartitionKey("official", "uid-target"));

        var firstOutcome = await targetRepo.ImportBackupJsonAsync(exportedJson);
        Assert.Equal(1, firstOutcome.ListsImported);
        Assert.Equal(1, firstOutcome.TasksImported);
        Assert.Equal(0, firstOutcome.SkippedDuplicate);

        var snapshot = await targetRepo.LoadSnapshotAsync(new DateOnly(2026, 12, 14));
        Assert.Single(snapshot.Lists);
        Assert.Single(snapshot.Tasks);
        Assert.Equal("工作清单", snapshot.Lists[0].Title);
        Assert.Equal(snapshot.Lists[0].Id, snapshot.Tasks[0].ListId);
        Assert.Equal(["Q4", "汇报"], snapshot.Tasks[0].Tags);
        Assert.Empty(snapshot.Tasks[0].Attachments);

        // SharedTaskValue also supports legacy "categories" deserialization and writes pure "tags".
        var legacyShared = JsonSerializer.Deserialize<YunleTodo.Core.SharedLists.SharedTaskValue>(
            """{"title":"旧共享标签","status":"notStarted","categories":["历史","P0"]}""",
            TodoJson.CamelCaseOptions);
        Assert.NotNull(legacyShared);
        Assert.Equal(["历史", "P0"], legacyShared!.Tags);
        var encodedShared = JsonSerializer.Serialize(legacyShared, TodoJson.CamelCaseOptions);
        Assert.DoesNotContain("\"categories\"", encodedShared, StringComparison.Ordinal);
        Assert.Contains("\"tags\"", encodedShared, StringComparison.Ordinal);

        // Re-importing the exact same backup must be idempotent and skip duplicates.
        var secondOutcome = await targetRepo.ImportBackupJsonAsync(exportedJson);
        Assert.Equal(0, secondOutcome.ListsImported);
        Assert.Equal(0, secondOutcome.TasksImported);
        Assert.Equal(2, secondOutcome.SkippedDuplicate);
    }

    [Theory]
    [InlineData("not-json")]
    [InlineData("""{"format":"other/format","version":1,"exportedAt":"2026-12-14T00:00:00Z","records":[]}""")]
    [InlineData("""{"format":"yunlefun/todo-backup","version":99,"exportedAt":"2026-12-14T00:00:00Z","records":[]}""")]
    public void RejectsInvalidOrUnsupportedBackupPayloads(string payload)
    {
        Assert.ThrowsAny<Exception>(() => TodoBackupService.ParseBackupJson(payload));
    }

    [Fact]
    public void DetectsMagicBytesAndComputesSha256()
    {
        Assert.Equal("image/png", TodoAttachmentImageInspector.DetectContentType([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00]));
        Assert.Equal("image/jpeg", TodoAttachmentImageInspector.DetectContentType([0xFF, 0xD8, 0xFF, 0xE0]));
        Assert.Equal("image/webp", TodoAttachmentImageInspector.DetectContentType([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]));
        Assert.Equal("image/gif", TodoAttachmentImageInspector.DetectContentType("GIF89a..."u8));
        Assert.Equal("image/heic", TodoAttachmentImageInspector.DetectContentType([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63]));
        Assert.Null(TodoAttachmentImageInspector.DetectContentType([0x01, 0x02, 0x03, 0x04]));
        Assert.Equal("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad", TodoAttachmentImageInspector.Sha256Hex("abc"u8));
    }

    [Fact]
    public async Task UploadsCommitsAndDeletesCloudAttachmentAndUpdatesLocalRecordWithoutOutboxDuplicate()
    {
        var uploadedToCos = false;
        var seenCosHeader = "";

        var handler = new StubHttpMessageHandler(req =>
        {
            var path = req.RequestUri!.AbsolutePath;
            if (req.RequestUri.Host == "cos.example.com")
            {
                uploadedToCos = req.Method == HttpMethod.Put;
                seenCosHeader = req.Headers.TryGetValues("x-cos-meta-test", out var v) ? v.FirstOrDefault() ?? "" : "";
                return new HttpResponseMessage(HttpStatusCode.OK);
            }
            if (path.EndsWith("/oauth2/token", StringComparison.Ordinal))
            {
                return new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent("""{"access_token":"at-att","refresh_token":"rt-att","expires_in":300}""", Encoding.UTF8, "application/json"),
                };
            }
            if (path.EndsWith("/oauth2/userinfo", StringComparison.Ordinal))
            {
                return new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent("""{"sub":"uid-att"}""", Encoding.UTF8, "application/json"),
                };
            }
            if (path.EndsWith("/v1/todos/sync", StringComparison.Ordinal))
            {
                var res = new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent("""{"records":[],"cursor":"0","hasMore":false}""", Encoding.UTF8, "application/json"),
                };
                res.Headers.Add(TodoAuthCoordinator.SubjectHeaderName, "uid-att");
                return res;
            }
            if (path.EndsWith("/attachments/presign", StringComparison.Ordinal))
            {
                var body = JsonSerializer.Serialize(new
                {
                    attachmentId = "att-100",
                    uploadUrl = "https://cos.example.com/upload/att-100",
                    method = "PUT",
                    headers = new Dictionary<string, string>
                    {
                        ["Content-Type"] = "image/png",
                        ["x-cos-meta-test"] = "yes",
                    },
                    expiresAt = "2026-12-14T12:00:00Z",
                });
                var res = new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent(body, Encoding.UTF8, "application/json"),
                };
                res.Headers.Add(TodoAuthCoordinator.SubjectHeaderName, "uid-att");
                return res;
            }
            if (path.EndsWith("/attachments/att-100/commit", StringComparison.Ordinal))
            {
                var body = JsonSerializer.Serialize(new
                {
                    attachment = new
                    {
                        id = "att-100",
                        name = "pic.png",
                        contentType = "image/png",
                        size = 10,
                        sha256 = "abcd",
                    },
                    record = new
                    {
                        id = "task-att-1",
                        kind = "task",
                        version = 3,
                        updatedAt = "2026-12-14T09:00:00Z",
                        value = new
                        {
                            title = "带附件待办",
                            status = "notStarted",
                            attachments = new[]
                            {
                                new { id = "att-100", name = "pic.png", contentType = "image/png", size = 10, sha256 = "abcd" },
                            },
                        },
                    },
                });
                var res = new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent(body, Encoding.UTF8, "application/json"),
                };
                res.Headers.Add(TodoAuthCoordinator.SubjectHeaderName, "uid-att");
                return res;
            }
            if (req.Method == HttpMethod.Delete && path.EndsWith("/attachments/att-100", StringComparison.Ordinal))
            {
                var body = JsonSerializer.Serialize(new
                {
                    record = new
                    {
                        id = "task-att-1",
                        kind = "task",
                        version = 4,
                        updatedAt = "2026-12-14T09:05:00Z",
                        value = new { title = "带附件待办", status = "notStarted" },
                    },
                });
                var res = new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent(body, Encoding.UTF8, "application/json"),
                };
                res.Headers.Add(TodoAuthCoordinator.SubjectHeaderName, "uid-att");
                return res;
            }

            throw new InvalidOperationException($"Unexpected URI: {req.RequestUri}");
        });

        using var coordinator = new TodoAuthCoordinator(TodoDeploymentConfig.Official, new InMemoryAuthSessionStorage(), new HttpClient(handler));
        await coordinator.AuthClient.InitializeAsync();
        var pending = await coordinator.AuthClient.BeginSignInAsync();
        var cb = new Uri($"fun.yunle.todo.windows:/oauth/callback?code=c&state={Uri.EscapeDataString(pending.State)}&iss={Uri.EscapeDataString(TodoDeploymentConfig.OfficialAuthIssuerUrl)}");
        await coordinator.AuthClient.CompleteCallbackAsync(cb, pending.AttemptId);

        var imagePath = Path.Combine(_tempDir, "pic.png");
        await File.WriteAllBytesAsync(imagePath, [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x01, 0x02]);

        var client = new HttpTodoAttachmentApiClient(TodoDeploymentConfig.Official, coordinator.AuthClient, new HttpClient(handler));
        var (commit, bytes) = await client.UploadImageFileAsync("task-att-1", imagePath, "uid-att");

        Assert.True(uploadedToCos);
        Assert.Equal("yes", seenCosHeader);
        Assert.Equal("att-100", commit.Attachment.Id);
        Assert.Equal(10, bytes.Length);

        await using var repo = new TodoRepository(_tempDir);
        await repo.InitializeAsync(new TodoPartitionKey("official", "uid-att"));
        Assert.True(await repo.ApplyServerRecordAsync(commit.Record));

        var snapshot = await repo.LoadSnapshotAsync(new DateOnly(2026, 12, 14));
        Assert.Single(snapshot.Tasks);
        Assert.Single(snapshot.Tasks[0].Attachments);
        Assert.Empty(await repo.GetOutboxAsync());

        var deleted = await client.DeleteAttachmentAsync("task-att-1", "att-100", "uid-att");
        Assert.True(await repo.ApplyServerRecordAsync(deleted.Record));
        snapshot = await repo.LoadSnapshotAsync(new DateOnly(2026, 12, 14));
        Assert.Empty(snapshot.Tasks[0].Attachments);
    }
}
