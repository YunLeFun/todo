using System.Net;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using Yunle.Auth;
using YunleTodo.Core.Auth;
using YunleTodo.Core.Config;
using YunleTodo.Core.Models;
using YunleTodo.Core.Storage;

namespace YunleTodo.Core.Sync;

public sealed class SessionSwitchedException(string message) : Exception(message);

public sealed class TodoApiException : Exception
{
    public int StatusCode { get; }
    public string Code { get; }
    public SyncRecord? ConflictRecord { get; }

    public TodoApiException(
        int statusCode,
        string code,
        string message,
        SyncRecord? conflictRecord = null)
        : base(message)
    {
        StatusCode = statusCode;
        Code = code;
        ConflictRecord = conflictRecord;
    }
}

public interface ITodoApiClient
{
    string DeploymentKey { get; }

    Task<SyncResponse> SyncPageAsync(
        string cursor,
        int limit,
        string expectedSubject,
        CancellationToken cancellationToken = default);

    Task<MutationResponse> ApplyMutationAsync(
        OutboxMutation mutation,
        string expectedSubject,
        CancellationToken cancellationToken = default);
}

public sealed class HttpTodoApiClient : ITodoApiClient
{
    private readonly TodoDeploymentConfig _deployment;
    private readonly YunleAuthClient _authClient;
    private readonly HttpClient _httpClient;

    public string DeploymentKey => _deployment.DeploymentKey;

    public HttpTodoApiClient(
        TodoDeploymentConfig deployment,
        YunleAuthClient authClient,
        HttpClient? httpClient = null)
    {
        _deployment = deployment;
        _authClient = authClient;
        _httpClient = httpClient ?? new HttpClient();
    }

    public async Task<SyncResponse> SyncPageAsync(
        string cursor,
        int limit,
        string expectedSubject,
        CancellationToken cancellationToken = default)
    {
        var baseOrigin = _deployment.ApiOrigin.TrimEnd('/');
        var uri = new Uri($"{baseOrigin}/v1/todos/sync?cursor={Uri.EscapeDataString(cursor)}&limit={limit}", UriKind.Absolute);

        using var response = await SendAuthorizedAsync(
            () =>
            {
                var req = new HttpRequestMessage(HttpMethod.Get, uri);
                req.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));
                return req;
            },
            expectedSubject,
            requireSubjectHeader: true,
            cancellationToken).ConfigureAwait(false);

        var body = await response.Content.ReadAsStringAsync(cancellationToken).ConfigureAwait(false);
        return JsonSerializer.Deserialize<SyncResponse>(body, TodoJson.SerializerOptions)
            ?? throw new TodoApiException((int)response.StatusCode, "invalid_response", "同步响应为空");
    }

    public async Task<MutationResponse> ApplyMutationAsync(
        OutboxMutation mutation,
        string expectedSubject,
        CancellationToken cancellationToken = default)
    {
        var baseOrigin = _deployment.ApiOrigin.TrimEnd('/');
        var uri = new Uri($"{baseOrigin}/v1/todos/mutations", UriKind.Absolute);

        JsonElement? parsedValue = null;
        if (!string.IsNullOrWhiteSpace(mutation.PayloadJson))
        {
            using var doc = JsonDocument.Parse(mutation.PayloadJson);
            parsedValue = doc.RootElement.Clone();
        }

        var payload = new MutationRequest
        {
            MutationId = mutation.MutationId,
            Id = mutation.RecordId,
            Kind = mutation.Kind,
            Version = mutation.BaseVersion,
            Value = parsedValue,
            RemoveGroup = mutation.Kind == TodoRecordKind.List && mutation.RemoveGroup ? true : null,
        };
        var jsonPayload = JsonSerializer.Serialize(payload, TodoJson.SerializerOptions);

        using var response = await SendAuthorizedAsync(
            () =>
            {
                var req = new HttpRequestMessage(HttpMethod.Post, uri)
                {
                    Content = new StringContent(jsonPayload, Encoding.UTF8, "application/json"),
                };
                req.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));
                return req;
            },
            expectedSubject,
            requireSubjectHeader: false,
            cancellationToken).ConfigureAwait(false);

        var body = await response.Content.ReadAsStringAsync(cancellationToken).ConfigureAwait(false);
        return JsonSerializer.Deserialize<MutationResponse>(body, TodoJson.SerializerOptions)
            ?? throw new TodoApiException((int)response.StatusCode, "invalid_response", "变更回执响应为空");
    }

    private async Task<HttpResponseMessage> SendAuthorizedAsync(
        Func<HttpRequestMessage> buildRequest,
        string expectedSubject,
        bool requireSubjectHeader,
        CancellationToken cancellationToken)
    {
        var forceRefresh = false;

        for (var attempt = 0; attempt < 2; attempt++)
        {
            var token = await TodoAuthCoordinator.AcquireAccessTokenForSubjectAsync(
                _authClient,
                expectedSubject,
                forceRefresh,
                cancellationToken).ConfigureAwait(false);
            using var request = buildRequest();
            request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);

            var response = await _httpClient.SendAsync(request, cancellationToken).ConfigureAwait(false);

            if (response.StatusCode == HttpStatusCode.Unauthorized && attempt == 0)
            {
                response.Dispose();
                forceRefresh = true;
                continue;
            }

            if (response.Headers.TryGetValues(TodoAuthCoordinator.SubjectHeaderName, out var subjectValues))
            {
                var actualSubject = subjectValues.FirstOrDefault()?.Trim();
                if (!string.Equals(actualSubject, expectedSubject, StringComparison.Ordinal))
                {
                    response.Dispose();
                    throw new SessionSwitchedException("服务端返回账号与当前分区不一致，已中止同步。");
                }
            }
            else if (response.IsSuccessStatusCode && requireSubjectHeader)
            {
                response.Dispose();
                throw new SessionSwitchedException($"服务端响应缺少 {TodoAuthCoordinator.SubjectHeaderName} 身份头，已中止同步。");
            }

            if (!response.IsSuccessStatusCode)
            {
                var body = await response.Content.ReadAsStringAsync(cancellationToken).ConfigureAwait(false);
                var status = (int)response.StatusCode;
                response.Dispose();
                throw ParseApiException(status, body);
            }

            return response;
        }

        throw new TodoApiException(401, "unauthorized", "登录凭证已过期，请重新登录。");
    }

    private static TodoApiException ParseApiException(int statusCode, string body)
    {
        var code = "http_error";
        var message = $"HTTP {statusCode}";
        SyncRecord? conflictRecord = null;

        if (!string.IsNullOrWhiteSpace(body))
        {
            try
            {
                using var doc = JsonDocument.Parse(body);
                if (doc.RootElement.ValueKind == JsonValueKind.Object)
                {
                    if (doc.RootElement.TryGetProperty("error", out var errEl) && errEl.ValueKind == JsonValueKind.String)
                        code = errEl.GetString()?.Trim() ?? code;
                    else if (doc.RootElement.TryGetProperty("code", out var codeEl) && codeEl.ValueKind == JsonValueKind.String)
                        code = codeEl.GetString()?.Trim() ?? code;

                    if (doc.RootElement.TryGetProperty("message", out var msgEl) && msgEl.ValueKind == JsonValueKind.String)
                        message = msgEl.GetString()?.Trim() ?? message;

                    if (doc.RootElement.TryGetProperty("record", out var recEl) && recEl.ValueKind == JsonValueKind.Object)
                    {
                        conflictRecord = JsonSerializer.Deserialize<SyncRecord>(recEl.GetRawText(), TodoJson.SerializerOptions);
                    }
                }
            }
            catch (JsonException)
            {
            }
        }

        return new TodoApiException(statusCode, code, message, conflictRecord);
    }
}
