using System.Net;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using Yunle.Auth;
using YunTodo.Core.Auth;
using YunTodo.Core.Config;
using YunTodo.Core.Models;
using YunTodo.Core.Sync;

namespace YunTodo.Core.SharedLists;

public interface ISharedListApiClient
{
    Task<SharedProfileSyncResult> UpsertProfileAsync(
        string displayName,
        string expectedSubject,
        string? avatarUrl = null,
        bool updateAvatar = false,
        CancellationToken cancellationToken = default);
    Task<IReadOnlyList<SharedListSummary>> ListSharedListsAsync(string expectedSubject, CancellationToken cancellationToken = default);
    Task<SharedListSummary> CreateSharedListAsync(
        string? id,
        string title,
        string? displayName,
        string expectedSubject,
        string? avatarUrl = null,
        CancellationToken cancellationToken = default);
    Task<SharedListSummary> UpdateSharedListAsync(
        string listId,
        string? title,
        bool? allowCollaboratorDelete,
        string expectedSubject,
        CancellationToken cancellationToken = default);
    Task<SharedListSummary> UpdateSharedListGroupTagsAsync(
        string listId,
        IReadOnlyList<string> groupTags,
        string expectedSubject,
        CancellationToken cancellationToken = default);
    Task<SharedRenameTagResult> RenameSharedListTagAsync(
        string listId,
        string fromTag,
        string toTag,
        string expectedSubject,
        CancellationToken cancellationToken = default);
    Task<SharedListSummary> RenameSharedListAsync(string listId, string title, string expectedSubject, CancellationToken cancellationToken = default);
    Task DissolveSharedListAsync(string listId, string expectedSubject, CancellationToken cancellationToken = default);
    Task LeaveSharedListAsync(string listId, string expectedSubject, CancellationToken cancellationToken = default);
    Task<SharedSnapshotFetchResult> FetchSnapshotAsync(string listId, string? knownRevision, string expectedSubject, CancellationToken cancellationToken = default);
    Task<SharedMutationOutcome> MutateTaskAsync(
        string listId,
        string mutationId,
        string taskId,
        string membershipInstanceId,
        int expectedVersion,
        SharedTaskValue? value,
        string expectedSubject,
        CancellationToken cancellationToken = default);
    Task<IReadOnlyList<SharedInviteSummary>> ListInvitesAsync(string listId, string expectedSubject, CancellationToken cancellationToken = default);
    Task<CreatedSharedInvite> CreateInviteAsync(string listId, int? expiresInHours, int? maxUses, string expectedSubject, CancellationToken cancellationToken = default);
    Task RevokeInviteAsync(string listId, string inviteId, string expectedSubject, CancellationToken cancellationToken = default);
    Task SetAdminAsync(string listId, string targetUid, bool isAdmin, string listRevision, string expectedSubject, CancellationToken cancellationToken = default);
    Task RemoveMemberAsync(string listId, string targetUid, string expectedSubject, CancellationToken cancellationToken = default);
    Task<SharedInvitePreview> PreviewInviteAsync(string token, string expectedSubject, CancellationToken cancellationToken = default);
    Task<JoinSharedInviteResult> JoinInviteAsync(
        string token,
        string? displayName,
        string expectedSubject,
        string? avatarUrl = null,
        CancellationToken cancellationToken = default);
}

public sealed class HttpSharedListApiClient : ISharedListApiClient
{
    private readonly TodoDeploymentConfig _deployment;
    private readonly YunleAuthClient _authClient;
    private readonly HttpClient _httpClient;

    public HttpSharedListApiClient(
        TodoDeploymentConfig deployment,
        YunleAuthClient authClient,
        HttpClient? httpClient = null)
    {
        _deployment = deployment;
        _authClient = authClient;
        _httpClient = httpClient ?? new HttpClient();
    }

    public async Task<SharedProfileSyncResult> UpsertProfileAsync(
        string displayName,
        string expectedSubject,
        string? avatarUrl = null,
        bool updateAvatar = false,
        CancellationToken cancellationToken = default)
    {
        var normalizedAvatar = string.IsNullOrWhiteSpace(avatarUrl) ? null : avatarUrl.Trim();
        if (updateAvatar)
        {
            return await SendJsonAsync<ProfileWithAvatarBody, SharedProfileSyncResult>(
                HttpMethod.Put,
                "/v1/shared-lists/me/profile",
                new ProfileWithAvatarBody(displayName, normalizedAvatar),
                expectedSubject,
                cancellationToken).ConfigureAwait(false);
        }

        return await SendJsonAsync<DisplayNameBody, SharedProfileSyncResult>(
            HttpMethod.Put,
            "/v1/shared-lists/me/profile",
            new DisplayNameBody(displayName),
            expectedSubject,
            cancellationToken).ConfigureAwait(false);
    }

    public async Task<IReadOnlyList<SharedListSummary>> ListSharedListsAsync(string expectedSubject, CancellationToken cancellationToken = default)
    {
        var resp = await SendJsonAsync<object, ListsResponse>(
            HttpMethod.Get,
            "/v1/shared-lists",
            body: null,
            expectedSubject,
            cancellationToken).ConfigureAwait(false);
        return resp.Lists;
    }

    public async Task<SharedListSummary> CreateSharedListAsync(
        string? id,
        string title,
        string? displayName,
        string expectedSubject,
        string? avatarUrl = null,
        CancellationToken cancellationToken = default)
    {
        var normalizedAvatar = string.IsNullOrWhiteSpace(avatarUrl) ? null : avatarUrl.Trim();
        var resp = await SendJsonAsync<CreateListBody, ListEnvelope>(
            HttpMethod.Post,
            "/v1/shared-lists",
            new CreateListBody(id, title, displayName, normalizedAvatar),
            expectedSubject,
            cancellationToken).ConfigureAwait(false);
        return resp.List;
    }

    public async Task<SharedListSummary> UpdateSharedListAsync(
        string listId,
        string? title,
        bool? allowCollaboratorDelete,
        string expectedSubject,
        CancellationToken cancellationToken = default)
    {
        var escapedId = Uri.EscapeDataString(listId);
        var resp = await SendJsonAsync<UpdateListBody, ListEnvelope>(
            HttpMethod.Patch,
            $"/v1/shared-lists/{escapedId}",
            new UpdateListBody(title, allowCollaboratorDelete, null),
            expectedSubject,
            cancellationToken).ConfigureAwait(false);
        return resp.List;
    }

    public async Task<SharedListSummary> UpdateSharedListGroupTagsAsync(
        string listId,
        IReadOnlyList<string> groupTags,
        string expectedSubject,
        CancellationToken cancellationToken = default)
    {
        var escapedId = Uri.EscapeDataString(listId);
        var resp = await SendJsonAsync<UpdateListBody, ListEnvelope>(
            HttpMethod.Patch,
            $"/v1/shared-lists/{escapedId}",
            new UpdateListBody(null, null, TodoTagHelper.NormalizeGroupTags(groupTags)),
            expectedSubject,
            cancellationToken).ConfigureAwait(false);
        return resp.List;
    }

    public Task<SharedRenameTagResult> RenameSharedListTagAsync(
        string listId,
        string fromTag,
        string toTag,
        string expectedSubject,
        CancellationToken cancellationToken = default)
    {
        var escapedId = Uri.EscapeDataString(listId);
        return SendJsonAsync<RenameTagBody, SharedRenameTagResult>(
            HttpMethod.Post,
            $"/v1/shared-lists/{escapedId}/tags/rename",
            new RenameTagBody(fromTag, toTag),
            expectedSubject,
            cancellationToken);
    }

    public Task<SharedListSummary> RenameSharedListAsync(
        string listId,
        string title,
        string expectedSubject,
        CancellationToken cancellationToken = default) =>
        UpdateSharedListAsync(listId, title, allowCollaboratorDelete: null, expectedSubject, cancellationToken);

    public async Task DissolveSharedListAsync(string listId, string expectedSubject, CancellationToken cancellationToken = default)
    {
        var escapedId = Uri.EscapeDataString(listId);
        _ = await SendJsonAsync<object, OkResponse>(
            HttpMethod.Delete,
            $"/v1/shared-lists/{escapedId}",
            body: null,
            expectedSubject,
            cancellationToken).ConfigureAwait(false);
    }

    public async Task LeaveSharedListAsync(string listId, string expectedSubject, CancellationToken cancellationToken = default)
    {
        var escapedId = Uri.EscapeDataString(listId);
        _ = await SendJsonAsync<object, OkResponse>(
            HttpMethod.Post,
            $"/v1/shared-lists/{escapedId}/leave",
            body: null,
            expectedSubject,
            cancellationToken).ConfigureAwait(false);
    }

    public async Task<SharedSnapshotFetchResult> FetchSnapshotAsync(
        string listId,
        string? knownRevision,
        string expectedSubject,
        CancellationToken cancellationToken = default)
    {
        var escapedId = Uri.EscapeDataString(listId);
        using var response = await SendAuthorizedAsync(
            () =>
            {
                var req = new HttpRequestMessage(HttpMethod.Get, BuildUri($"/v1/shared-lists/{escapedId}/snapshot"));
                req.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));
                if (!string.IsNullOrWhiteSpace(knownRevision))
                    req.Headers.TryAddWithoutValidation("If-None-Match", $"\"{knownRevision}\"");
                return req;
            },
            expectedSubject,
            allowNotModified: true,
            cancellationToken).ConfigureAwait(false);

        var etag = response.Headers.ETag?.Tag?.Trim('"');
        if (response.StatusCode == HttpStatusCode.NotModified)
            return new SharedSnapshotFetchResult(NotModified: true, Snapshot: null, ETag: etag);

        var body = await response.Content.ReadAsStringAsync(cancellationToken).ConfigureAwait(false);
        var snapshot = JsonSerializer.Deserialize<SharedListSnapshot>(body, TodoJson.CamelCaseOptions)
            ?? throw new SharedApiException((int)response.StatusCode, "invalid_response", "共享清单快照响应无效");
        return new SharedSnapshotFetchResult(NotModified: false, Snapshot: snapshot, ETag: etag ?? snapshot.List.ListRevision);
    }

    public Task<SharedMutationOutcome> MutateTaskAsync(
        string listId,
        string mutationId,
        string taskId,
        string membershipInstanceId,
        int expectedVersion,
        SharedTaskValue? value,
        string expectedSubject,
        CancellationToken cancellationToken = default)
    {
        var escapedId = Uri.EscapeDataString(listId);
        return SendJsonAsync<MutateBody, SharedMutationOutcome>(
            HttpMethod.Post,
            $"/v1/shared-lists/{escapedId}/mutations",
            new MutateBody(mutationId, taskId, membershipInstanceId, expectedVersion, value),
            expectedSubject,
            cancellationToken);
    }

    public async Task<IReadOnlyList<SharedInviteSummary>> ListInvitesAsync(string listId, string expectedSubject, CancellationToken cancellationToken = default)
    {
        var escapedId = Uri.EscapeDataString(listId);
        var resp = await SendJsonAsync<object, InvitesResponse>(
            HttpMethod.Get,
            $"/v1/shared-lists/{escapedId}/invites",
            body: null,
            expectedSubject,
            cancellationToken).ConfigureAwait(false);
        return resp.Invites;
    }

    public Task<CreatedSharedInvite> CreateInviteAsync(
        string listId,
        int? expiresInHours,
        int? maxUses,
        string expectedSubject,
        CancellationToken cancellationToken = default)
    {
        var escapedId = Uri.EscapeDataString(listId);
        return SendJsonAsync<CreateInviteBody, CreatedSharedInvite>(
            HttpMethod.Post,
            $"/v1/shared-lists/{escapedId}/invites",
            new CreateInviteBody(expiresInHours, maxUses),
            expectedSubject,
            cancellationToken);
    }

    public async Task RevokeInviteAsync(string listId, string inviteId, string expectedSubject, CancellationToken cancellationToken = default)
    {
        var escapedListId = Uri.EscapeDataString(listId);
        var escapedInviteId = Uri.EscapeDataString(inviteId);
        _ = await SendJsonAsync<object, OkResponse>(
            HttpMethod.Delete,
            $"/v1/shared-lists/{escapedListId}/invites/{escapedInviteId}",
            body: null,
            expectedSubject,
            cancellationToken).ConfigureAwait(false);
    }

    public async Task SetAdminAsync(string listId, string targetUid, bool isAdmin, string listRevision, string expectedSubject, CancellationToken cancellationToken = default)
    {
        var escapedListId = Uri.EscapeDataString(listId);
        var escapedUid = Uri.EscapeDataString(targetUid);
        _ = await SendJsonAsync<object, OkResponse>(
            HttpMethod.Patch,
            $"/v1/shared-lists/{escapedListId}/members/{escapedUid}",
            body: new { isAdmin, listRevision },
            expectedSubject,
            cancellationToken).ConfigureAwait(false);
    }
    public async Task RemoveMemberAsync(string listId, string targetUid, string expectedSubject, CancellationToken cancellationToken = default)
    {
        var escapedListId = Uri.EscapeDataString(listId);
        var escapedUid = Uri.EscapeDataString(targetUid);
        _ = await SendJsonAsync<object, OkResponse>(
            HttpMethod.Delete,
            $"/v1/shared-lists/{escapedListId}/members/{escapedUid}",
            body: null,
            expectedSubject,
            cancellationToken).ConfigureAwait(false);
    }

    public Task<SharedInvitePreview> PreviewInviteAsync(string token, string expectedSubject, CancellationToken cancellationToken = default) =>
        SendJsonAsync<PreviewInviteBody, SharedInvitePreview>(
            HttpMethod.Post,
            "/v1/shared-invites/preview",
            new PreviewInviteBody(token),
            expectedSubject,
            cancellationToken);

    public Task<JoinSharedInviteResult> JoinInviteAsync(
        string token,
        string? displayName,
        string expectedSubject,
        string? avatarUrl = null,
        CancellationToken cancellationToken = default)
    {
        var normalizedAvatar = string.IsNullOrWhiteSpace(avatarUrl) ? null : avatarUrl.Trim();
        return SendJsonAsync<JoinInviteBody, JoinSharedInviteResult>(
            HttpMethod.Post,
            "/v1/shared-invites/join",
            new JoinInviteBody(token, displayName, normalizedAvatar),
            expectedSubject,
            cancellationToken);
    }

    private async Task<TRes> SendJsonAsync<TReq, TRes>(
        HttpMethod method,
        string path,
        TReq? body,
        string expectedSubject,
        CancellationToken cancellationToken)
    {
        string? jsonBody = body is null
            ? null
            : JsonSerializer.Serialize(body, TodoJson.CamelCaseOptions);

        using var response = await SendAuthorizedAsync(
            () =>
            {
                var req = new HttpRequestMessage(method, BuildUri(path));
                req.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));
                if (jsonBody is not null)
                    req.Content = new StringContent(jsonBody, Encoding.UTF8, "application/json");
                return req;
            },
            expectedSubject,
            allowNotModified: false,
            cancellationToken).ConfigureAwait(false);

        var raw = await response.Content.ReadAsStringAsync(cancellationToken).ConfigureAwait(false);
        return JsonSerializer.Deserialize<TRes>(raw, TodoJson.CamelCaseOptions)
            ?? throw new SharedApiException((int)response.StatusCode, "invalid_response", "共享清单响应为空");
    }

    private async Task<HttpResponseMessage> SendAuthorizedAsync(
        Func<HttpRequestMessage> buildRequest,
        string expectedSubject,
        bool allowNotModified,
        CancellationToken cancellationToken)
    {
        var refreshed = false;
        var retriedGateway = false;
        var forceRefresh = false;
        HttpResponseMessage response;
        while (true)
        {
            var token = await GetTokenAsync(expectedSubject, forceRefresh, cancellationToken).ConfigureAwait(false);
            using var request = buildRequest();
            request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
            response = await _httpClient.SendAsync(request, cancellationToken).ConfigureAwait(false);
            forceRefresh = false;
            if (response.StatusCode == HttpStatusCode.Unauthorized && !refreshed)
            {
                response.Dispose();
                refreshed = true;
                forceRefresh = true;
                continue;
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

            if (request.Method == HttpMethod.Get && response.StatusCode == HttpStatusCode.BadGateway && !retriedGateway)
            {
                response.Dispose();
                retriedGateway = true;
                await Task.Delay(750, cancellationToken).ConfigureAwait(false);
                continue;
            }
            break;
        }

        if ((allowNotModified && response.StatusCode == HttpStatusCode.NotModified) || response.IsSuccessStatusCode)
            return response;

        var rawError = await response.Content.ReadAsStringAsync(cancellationToken).ConfigureAwait(false);
        var status = (int)response.StatusCode;
        response.Dispose();

        throw ParseError(status, rawError);
    }

    private async Task<string> GetTokenAsync(string expectedSubject, bool forceRefresh, CancellationToken cancellationToken)
    {
        var accessToken = await TodoAuthCoordinator.AcquireAccessTokenForSubjectAsync(
            _authClient,
            expectedSubject,
            forceRefresh,
            cancellationToken).ConfigureAwait(false);

        if (string.IsNullOrWhiteSpace(accessToken))
            throw new SharedApiException(401, "not_authenticated", "请先登录账号后再使用共享清单");

        return accessToken;
    }

    private Uri BuildUri(string path) =>
        new($"{_deployment.ApiOrigin.TrimEnd('/')}{path}", UriKind.Absolute);

    private static SharedApiException ParseError(int status, string raw)
    {
        if (!string.IsNullOrWhiteSpace(raw))
        {
            try
            {
                var env = JsonSerializer.Deserialize<ErrorEnvelope>(raw, TodoJson.CamelCaseOptions);
                if (env is not null)
                {
                    var code = string.IsNullOrWhiteSpace(env.Error) ? $"http_{status}" : env.Error;
                    var msg = string.IsNullOrWhiteSpace(env.Message) ? HumanReadableError(code, status) : env.Message;
                    return new SharedApiException(status, code, msg, env.Task, env.ListRevision);
                }
            }
            catch
            {
                // Fall back to generic status error below.
            }
        }

        return new SharedApiException(status, $"http_{status}", HumanReadableError($"http_{status}", status));
    }

    private static string HumanReadableError(string code, int status) => code switch
    {
        "not_a_member" => "你已不再是该共享清单成员，或清单已被解散",
        "version_conflict" => "该待办刚被协作成员更新，已拉取最新版本",
        "membership_changed" => "你的成员资格已变更，请刷新后重试",
        "mutation_reused" => "同步请求编号重复，请重试",
        "invalid_assignee" => "所选负责人已不在该共享清单中",
        "forbidden_delete" => "只有清单创建者或该待办创建者可以删除（拥有者可在共享设置中开启协作者删除权限）",
        "owner_required" => "仅清单拥有者可修改该设置",
        "payload_too_large" => "待办内容超过 32 KB 上限",
        "owned_list_limit_reached" => "你创建的共享清单数量已达上限",
        "joined_list_limit_reached" => "你参与的共享清单数量已达上限",
        "list_task_limit_reached" => "该共享清单待办数量已达上限",
        "invite_limit_reached" => "该清单有效邀请链接数量已达上限",
        _ => $"共享清单请求失败 (HTTP {status})",
    };

    private sealed record DisplayNameBody(string DisplayName);
    private sealed record ProfileWithAvatarBody(
        string DisplayName,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.Never)] string? AvatarUrl);
    private sealed record CreateListBody(string? Id, string Title, string? DisplayName, string? AvatarUrl = null);
    private sealed record UpdateListBody(
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Title,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] bool? AllowCollaboratorDelete,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] IReadOnlyList<string>? GroupTags = null);
    private sealed record RenameTagBody(string FromTag, string ToTag);
    private sealed record CreateInviteBody(int? ExpiresInHours, int? MaxUses);
    private sealed record PreviewInviteBody(string Token);
    private sealed record JoinInviteBody(string Token, string? DisplayName, string? AvatarUrl = null);
    private sealed record ListsResponse(IReadOnlyList<SharedListSummary> Lists);
    private sealed record InvitesResponse(IReadOnlyList<SharedInviteSummary> Invites);
    private sealed record ListEnvelope(SharedListSummary List);
    private sealed record OkResponse(bool Ok);

    private sealed record MutateBody(
        string MutationId,
        string TaskId,
        string MembershipInstanceId,
        int ExpectedVersion,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.Never)] SharedTaskValue? Value);

    private sealed record ErrorEnvelope(
        string? Error,
        string? Message,
        SharedTaskRecord? Task,
        string? ListRevision);
}
