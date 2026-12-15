using System.Net;
using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Yunle.Auth;
using YunleTodo.Core.Auth;
using YunleTodo.Core.Config;
using YunleTodo.Core.Models;

namespace YunleTodo.Core.Sync;

public static class TodoAttachmentImageInspector
{
    public const int MaxUploadBytes = 10 * 1024 * 1024;

    public static string? DetectContentType(ReadOnlySpan<byte> data)
    {
        if (data.Length >= 8
            && data[0] == 0x89 && data[1] == 0x50 && data[2] == 0x4E && data[3] == 0x47
            && data[4] == 0x0D && data[5] == 0x0A && data[6] == 0x1A && data[7] == 0x0A)
        {
            return "image/png";
        }

        if (data.Length >= 3 && data[0] == 0xFF && data[1] == 0xD8 && data[2] == 0xFF)
            return "image/jpeg";

        if (data.Length >= 12
            && data[0] == 0x52 && data[1] == 0x49 && data[2] == 0x46 && data[3] == 0x46
            && data[8] == 0x57 && data[9] == 0x45 && data[10] == 0x42 && data[11] == 0x50)
        {
            return "image/webp";
        }

        if (data.Length >= 6
            && data[0] == 0x47 && data[1] == 0x49 && data[2] == 0x46 && data[3] == 0x38
            && (data[4] == 0x37 || data[4] == 0x39) && data[5] == 0x61)
        {
            return "image/gif";
        }

        if (data.Length >= 12 && data[4] == 0x66 && data[5] == 0x74 && data[6] == 0x79 && data[7] == 0x70)
        {
            var brand = Encoding.ASCII.GetString(data[8..12]);
            if (brand is "heic" or "heix" or "hevc" or "hevx" or "mif1" or "msf1")
                return "image/heic";
        }

        return null;
    }

    public static string ExtensionForContentType(string contentType) => contentType.ToLowerInvariant() switch
    {
        "image/png" => "png",
        "image/jpeg" => "jpg",
        "image/webp" => "webp",
        "image/gif" => "gif",
        "image/heic" => "heic",
        _ => "img",
    };

    public static string Sha256Hex(ReadOnlySpan<byte> data) =>
        Convert.ToHexString(SHA256.HashData(data)).ToLowerInvariant();
}

public sealed record TodoAttachmentPresignResponse(
    string AttachmentId,
    string UploadUrl,
    string Method,
    IReadOnlyDictionary<string, string> Headers,
    string ExpiresAt);

public sealed record TodoAttachmentCommitResponse(
    TodoCloudAttachment Attachment,
    SyncRecord Record);

public sealed record TodoAttachmentDownloadResponse(
    string DownloadUrl,
    string ExpiresAt);

public sealed record TodoAttachmentDeleteResponse(
    SyncRecord Record);

public interface ITodoAttachmentApiClient
{
    Task<TodoAttachmentPresignResponse> PresignUploadAsync(
        string taskId,
        string mutationId,
        string filename,
        string contentType,
        int size,
        string sha256,
        int? width,
        int? height,
        string expectedSubject,
        CancellationToken cancellationToken = default);

    Task UploadBytesAsync(
        string uploadUrl,
        string method,
        IReadOnlyDictionary<string, string> headers,
        byte[] data,
        CancellationToken cancellationToken = default);

    Task<TodoAttachmentCommitResponse> CommitUploadAsync(
        string taskId,
        string attachmentId,
        string mutationId,
        string expectedSubject,
        CancellationToken cancellationToken = default);

    Task<TodoAttachmentDownloadResponse> GetDownloadUrlAsync(
        string attachmentId,
        string expectedSubject,
        CancellationToken cancellationToken = default);

    Task<byte[]> DownloadBytesAsync(string downloadUrl, CancellationToken cancellationToken = default);

    Task<TodoAttachmentDeleteResponse> DeleteAttachmentAsync(
        string taskId,
        string attachmentId,
        string expectedSubject,
        CancellationToken cancellationToken = default);
}

public sealed class HttpTodoAttachmentApiClient : ITodoAttachmentApiClient
{
    private readonly TodoDeploymentConfig _deployment;
    private readonly YunleAuthClient _authClient;
    private readonly HttpClient _httpClient;

    public HttpTodoAttachmentApiClient(
        TodoDeploymentConfig deployment,
        YunleAuthClient authClient,
        HttpClient? httpClient = null)
    {
        _deployment = deployment;
        _authClient = authClient;
        _httpClient = httpClient ?? new HttpClient();
    }

    public async Task<TodoAttachmentPresignResponse> PresignUploadAsync(
        string taskId,
        string mutationId,
        string filename,
        string contentType,
        int size,
        string sha256,
        int? width,
        int? height,
        string expectedSubject,
        CancellationToken cancellationToken = default)
    {
        var escapedTaskId = Uri.EscapeDataString(taskId);
        var payload = new PresignRequest(mutationId, filename, contentType, size, sha256, width, height);
        var resp = await SendJsonAsync<PresignRequest, PresignEnvelope>(
            HttpMethod.Post,
            $"/v1/todos/tasks/{escapedTaskId}/attachments/presign",
            payload,
            expectedSubject,
            cancellationToken).ConfigureAwait(false);

        if (string.IsNullOrWhiteSpace(resp.AttachmentId) || string.IsNullOrWhiteSpace(resp.UploadUrl))
            throw new TodoApiException(502, "invalid_response", "上传授权响应格式无效");

        return new TodoAttachmentPresignResponse(
            resp.AttachmentId,
            resp.UploadUrl,
            string.IsNullOrWhiteSpace(resp.Method) ? "PUT" : resp.Method,
            resp.Headers ?? new Dictionary<string, string>(),
            resp.ExpiresAt ?? "");
    }

    public async Task UploadBytesAsync(
        string uploadUrl,
        string method,
        IReadOnlyDictionary<string, string> headers,
        byte[] data,
        CancellationToken cancellationToken = default)
    {
        using var request = new HttpRequestMessage(new HttpMethod(method), new Uri(uploadUrl, UriKind.Absolute))
        {
            Content = new ByteArrayContent(data),
        };
        foreach (var (k, v) in headers)
        {
            if (string.Equals(k, "Content-Type", StringComparison.OrdinalIgnoreCase))
                request.Content.Headers.ContentType = MediaTypeHeaderValue.Parse(v);
            else
                request.Headers.TryAddWithoutValidation(k, v);
        }

        using var response = await _httpClient.SendAsync(request, cancellationToken).ConfigureAwait(false);
        if (!response.IsSuccessStatusCode)
            throw new TodoApiException((int)response.StatusCode, "upload_failed", $"图片上传失败 (HTTP {(int)response.StatusCode})");
    }

    public async Task<TodoAttachmentCommitResponse> CommitUploadAsync(
        string taskId,
        string attachmentId,
        string mutationId,
        string expectedSubject,
        CancellationToken cancellationToken = default)
    {
        var escapedTaskId = Uri.EscapeDataString(taskId);
        var escapedAttachmentId = Uri.EscapeDataString(attachmentId);
        var resp = await SendJsonAsync<CommitRequest, CommitEnvelope>(
            HttpMethod.Post,
            $"/v1/todos/tasks/{escapedTaskId}/attachments/{escapedAttachmentId}/commit",
            new CommitRequest(mutationId),
            expectedSubject,
            cancellationToken).ConfigureAwait(false);

        if (resp.Attachment is null || resp.Record is null)
            throw new TodoApiException(502, "invalid_response", "确认附件上传响应无效");

        return new TodoAttachmentCommitResponse(resp.Attachment, resp.Record);
    }

    public async Task<TodoAttachmentDownloadResponse> GetDownloadUrlAsync(
        string attachmentId,
        string expectedSubject,
        CancellationToken cancellationToken = default)
    {
        var escapedAttachmentId = Uri.EscapeDataString(attachmentId);
        var resp = await SendJsonAsync<object, DownloadEnvelope>(
            HttpMethod.Get,
            $"/v1/todos/attachments/{escapedAttachmentId}/download-url",
            body: null,
            expectedSubject,
            cancellationToken).ConfigureAwait(false);

        var url = !string.IsNullOrWhiteSpace(resp.Url) ? resp.Url : resp.DownloadUrl;
        if (string.IsNullOrWhiteSpace(url))
            throw new TodoApiException(502, "invalid_response", "获取下载链接响应无效");

        return new TodoAttachmentDownloadResponse(url, resp.ExpiresAt ?? "");
    }

    public async Task<byte[]> DownloadBytesAsync(string downloadUrl, CancellationToken cancellationToken = default)
    {
        using var response = await _httpClient.GetAsync(new Uri(downloadUrl, UriKind.Absolute), cancellationToken).ConfigureAwait(false);
        if (!response.IsSuccessStatusCode)
            throw new TodoApiException((int)response.StatusCode, "download_failed", $"下载图片附件失败 (HTTP {(int)response.StatusCode})");
        return await response.Content.ReadAsByteArrayAsync(cancellationToken).ConfigureAwait(false);
    }

    public async Task<TodoAttachmentDeleteResponse> DeleteAttachmentAsync(
        string taskId,
        string attachmentId,
        string expectedSubject,
        CancellationToken cancellationToken = default)
    {
        var escapedTaskId = Uri.EscapeDataString(taskId);
        var escapedAttachmentId = Uri.EscapeDataString(attachmentId);
        var resp = await SendJsonAsync<object, DeleteEnvelope>(
            HttpMethod.Delete,
            $"/v1/todos/tasks/{escapedTaskId}/attachments/{escapedAttachmentId}",
            body: null,
            expectedSubject,
            cancellationToken).ConfigureAwait(false);

        if (resp.Record is null)
            throw new TodoApiException(502, "invalid_response", "删除附件响应无效");

        return new TodoAttachmentDeleteResponse(resp.Record);
    }

    public async Task<(TodoAttachmentCommitResponse Result, byte[] Bytes)> UploadImageFileAsync(
        string taskId,
        string filePath,
        string expectedSubject,
        CancellationToken cancellationToken = default)
    {
        var fileInfo = new FileInfo(filePath);
        if (!fileInfo.Exists || fileInfo.Length == 0 || fileInfo.Length > TodoAttachmentImageInspector.MaxUploadBytes)
            throw new TodoApiException(413, "payload_too_large", "图片大小需在 1B 到 10 MB 之间");

        var bytes = await File.ReadAllBytesAsync(filePath, cancellationToken).ConfigureAwait(false);
        if (bytes.Length == 0 || bytes.Length > TodoAttachmentImageInspector.MaxUploadBytes)
            throw new TodoApiException(413, "payload_too_large", "图片大小需在 1B 到 10 MB 之间");

        var contentType = TodoAttachmentImageInspector.DetectContentType(bytes)
            ?? throw new TodoApiException(415, "unsupported_media_type", "仅支持 PNG、JPEG、WebP、HEIC 或 GIF 图片");

        var ext = TodoAttachmentImageInspector.ExtensionForContentType(contentType);
        var rawName = Path.GetFileName(filePath);
        var filename = string.IsNullOrWhiteSpace(rawName) ? $"image.{ext}" : rawName;
        var sha256 = TodoAttachmentImageInspector.Sha256Hex(bytes);
        var mutationId = Guid.NewGuid().ToString("D").ToLowerInvariant();

        var presign = await PresignUploadAsync(
            taskId,
            mutationId,
            filename,
            contentType,
            bytes.Length,
            sha256,
            width: null,
            height: null,
            expectedSubject,
            cancellationToken).ConfigureAwait(false);

        await UploadBytesAsync(presign.UploadUrl, presign.Method, presign.Headers, bytes, cancellationToken).ConfigureAwait(false);
        var committed = await CommitUploadAsync(taskId, presign.AttachmentId, mutationId, expectedSubject, cancellationToken).ConfigureAwait(false);
        return (committed, bytes);
    }

    private async Task<TRes> SendJsonAsync<TReq, TRes>(
        HttpMethod method,
        string path,
        TReq? body,
        string expectedSubject,
        CancellationToken cancellationToken)
    {
        var uri = new Uri($"{_deployment.ApiOrigin.TrimEnd('/')}{path}", UriKind.Absolute);
        var jsonBody = body is null ? null : JsonSerializer.Serialize(body, TodoJson.CamelCaseOptions);

        var token = await GetTokenAsync(expectedSubject, forceRefresh: false, cancellationToken).ConfigureAwait(false);
        var response = await SendOnceAsync(method, uri, jsonBody, token, cancellationToken).ConfigureAwait(false);

        if (response.StatusCode == HttpStatusCode.Unauthorized)
        {
            response.Dispose();
            var refreshed = await GetTokenAsync(expectedSubject, forceRefresh: true, cancellationToken).ConfigureAwait(false);
            response = await SendOnceAsync(method, uri, jsonBody, refreshed, cancellationToken).ConfigureAwait(false);
        }

        if (response.Headers.TryGetValues(TodoAuthCoordinator.SubjectHeaderName, out var subjectValues))
        {
            var actualSubject = subjectValues.FirstOrDefault()?.Trim();
            if (!string.IsNullOrWhiteSpace(actualSubject)
                && !string.Equals(actualSubject, expectedSubject, StringComparison.Ordinal))
            {
                response.Dispose();
                throw new SessionSwitchedException($"账号已切换 ({expectedSubject} -> {actualSubject})");
            }
        }

        var raw = await response.Content.ReadAsStringAsync(cancellationToken).ConfigureAwait(false);
        var status = (int)response.StatusCode;
        var ok = response.IsSuccessStatusCode;
        response.Dispose();

        if (!ok)
            throw ParseError(status, raw);

        return JsonSerializer.Deserialize<TRes>(raw, TodoJson.CamelCaseOptions)
            ?? throw new TodoApiException(status, "invalid_response", "服务端返回了空响应");
    }

    private async Task<HttpResponseMessage> SendOnceAsync(
        HttpMethod method,
        Uri uri,
        string? jsonBody,
        string accessToken,
        CancellationToken cancellationToken)
    {
        using var req = new HttpRequestMessage(method, uri);
        req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", accessToken);
        req.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));
        if (jsonBody is not null)
            req.Content = new StringContent(jsonBody, Encoding.UTF8, "application/json");
        return await _httpClient.SendAsync(req, cancellationToken).ConfigureAwait(false);
    }

    private async Task<string> GetTokenAsync(string expectedSubject, bool forceRefresh, CancellationToken cancellationToken)
    {
        var accessToken = await TodoAuthCoordinator.AcquireAccessTokenForSubjectAsync(
            _authClient,
            expectedSubject,
            forceRefresh,
            cancellationToken).ConfigureAwait(false);

        if (string.IsNullOrWhiteSpace(accessToken))
            throw new TodoApiException(401, "unauthenticated", "请先登录云乐坊账号");

        return accessToken;
    }

    private static TodoApiException ParseError(int status, string raw)
    {
        if (!string.IsNullOrWhiteSpace(raw))
        {
            try
            {
                var env = JsonSerializer.Deserialize<ErrorEnvelope>(raw, TodoJson.CamelCaseOptions);
                if (env is not null)
                {
                    var code = string.IsNullOrWhiteSpace(env.Error) ? $"http_{status}" : env.Error;
                    var msg = string.IsNullOrWhiteSpace(env.Message) ? FriendlyError(status, code) : env.Message;
                    return new TodoApiException(status, code, msg);
                }
            }
            catch
            {
                // Ignore JSON error parsing failures.
            }
        }

        return new TodoApiException(status, $"http_{status}", FriendlyError(status, $"http_{status}"));
    }

    private static string FriendlyError(int status, string code) => (status, code) switch
    {
        (_, "attachments_unavailable") or (501, _) => "当前服务端暂未开启图片附件功能。",
        (409, "attachment_limit_exceeded") => "单条待办最多保留 20 个附件。",
        (409, "quota_exceeded") or (402, _) => "当前附件存储配额已满。",
        (413, _) => "图片大小超过 10 MB 上限。",
        (415, _) => "仅支持 PNG、JPEG、WebP、HEIC 或 GIF 图片。",
        _ => $"附件操作失败 (HTTP {status})",
    };

    private sealed record PresignRequest(
        string MutationId,
        string Filename,
        string ContentType,
        int Size,
        string Sha256,
        int? Width,
        int? Height);

    private sealed record PresignEnvelope(
        string? AttachmentId,
        string? UploadUrl,
        string? Method,
        Dictionary<string, string>? Headers,
        string? ExpiresAt);

    private sealed record CommitRequest(string MutationId);
    private sealed record CommitEnvelope(TodoCloudAttachment? Attachment, SyncRecord? Record);
    private sealed record DownloadEnvelope(string? Url, string? DownloadUrl, string? ExpiresAt);
    private sealed record DeleteEnvelope(SyncRecord? Record);
    private sealed record ErrorEnvelope(string? Error, string? Message);
}
