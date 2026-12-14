using System.Net.Http.Headers;
using Yunle.Auth;
using YunleTodo.Core.Config;
using YunleTodo.Core.Storage;

namespace YunleTodo.Core.Auth;

/// <summary>
/// Coordinates Yunle.Auth with Todo API's authoritative Yunle-Todo-Subject probe,
/// ensuring cloud SQLite partitions are opened only after subject verification succeeds.
/// </summary>
public sealed class TodoAuthCoordinator : IDisposable
{
    public const string SubjectHeaderName = "Yunle-Todo-Subject";

    private readonly HttpClient _httpClient;

    public TodoDeploymentConfig Deployment { get; }
    public YunleAuthClient AuthClient { get; }

    public TodoAuthCoordinator(
        TodoDeploymentConfig deployment,
        IAuthSessionStorage? storage = null,
        HttpClient? httpClient = null,
        Func<long>? nowMs = null)
    {
        Deployment = deployment;
        _httpClient = httpClient ?? new HttpClient();
        AuthClient = new YunleAuthClient(
            deployment.ToYunleAuthConfig(),
            storage,
            _httpClient,
            subjectValidator: (accessToken, userInfoSubject, ct) =>
                ProbeAuthoritativeSubjectAsync(_httpClient, deployment, accessToken, userInfoSubject, ct),
            nowMs: nowMs);
    }

    public YunleAccountClient CreateAccountClient() =>
        new(Deployment.ToYunleAuthConfig(), Deployment.PlatformApiOrigin, _httpClient);

    public TodoPartitionKey GetActivePartition()
    {
        var snapshot = AuthClient.CurrentSnapshot;
        if (snapshot.Status == AuthSessionStatus.Guest || string.IsNullOrWhiteSpace(snapshot.Subject))
            return TodoPartitionKey.Guest(Deployment.DeploymentKey);

        return new TodoPartitionKey(Deployment.DeploymentKey, snapshot.Subject);
    }

    private static async Task<string> ProbeAuthoritativeSubjectAsync(
        HttpClient httpClient,
        TodoDeploymentConfig deployment,
        string accessToken,
        string userInfoSubject,
        CancellationToken cancellationToken)
    {
        var probeUri = new Uri($"{deployment.ApiOrigin.TrimEnd('/')}/v1/todos/sync?cursor=0&limit=1", UriKind.Absolute);
        using var request = new HttpRequestMessage(HttpMethod.Get, probeUri);
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", accessToken);
        request.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));

        using var response = await httpClient.SendAsync(request, cancellationToken).ConfigureAwait(false);
        if (!response.IsSuccessStatusCode)
        {
            throw new YunleAuthException(
                YunleAuthErrorCode.SubjectMismatch,
                $"待办服务准入校验失败 (HTTP {(int)response.StatusCode})",
                (int)response.StatusCode);
        }

        if (!response.Headers.TryGetValues(SubjectHeaderName, out var values))
        {
            throw new YunleAuthException(
                YunleAuthErrorCode.SubjectMismatch,
                $"待办服务响应缺少 {SubjectHeaderName} 权威身份头");
        }

        var headerSubject = values.FirstOrDefault()?.Trim();
        if (string.IsNullOrWhiteSpace(headerSubject))
        {
            throw new YunleAuthException(
                YunleAuthErrorCode.SubjectMismatch,
                $"{SubjectHeaderName} 权威身份头为空");
        }

        return headerSubject;
    }

    public void Dispose()
    {
        AuthClient.Dispose();
    }
}
