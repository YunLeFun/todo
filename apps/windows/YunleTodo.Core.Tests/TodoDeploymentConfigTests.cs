using Xunit;
using Yunle.Auth;
using YunleTodo.Core.Config;

namespace YunleTodo.Core.Tests;

public sealed class TodoDeploymentConfigTests
{
    [Fact]
    public void OfficialDefaultsMatchContract()
    {
        var official = TodoDeploymentConfig.Official;
        Assert.Equal("todo-windows", official.ClientId);
        Assert.Equal("todo.windows.official", official.StorageNamespace);
        Assert.Equal("https://auth.yunle.fun/api/auth", official.AuthIssuerUrl);
        Assert.Equal("https://todo-api.yunle.fun", official.TodoResource);
        Assert.Equal("https://todo.yunle.fun/?action=microsoft-import", official.MicrosoftImportUrl);
        Assert.Equal("https://todo.yunle.fun/?action=integrations", official.IntegrationsUrl);

        var authConfig = official.ToYunleAuthConfig();
        Assert.Equal("fun.yunle.todo.windows:/oauth/callback", authConfig.Redirect.UriString);
        Assert.Contains("todos:write", authConfig.Scopes);
        Assert.Contains("todos:read", authConfig.Scopes);
        Assert.DoesNotContain("account:deletion:read", authConfig.Scopes);
        Assert.DoesNotContain("account:deletion:write", authConfig.Scopes);
    }

    [Fact]
    public void SelfHostedConfigNormalizesOriginsAndIsolatesStorageNamespace()
    {
        var selfHosted = TodoDeploymentConfig.CreateSelfHosted("https://todo.example.com/custom-path/");
        Assert.StartsWith("selfhosted.", selfHosted.DeploymentKey, StringComparison.Ordinal);
        Assert.NotEqual(TodoDeploymentConfig.Official.StorageNamespace, selfHosted.StorageNamespace);
        Assert.Equal("https://todo.example.com", selfHosted.ApiOrigin);
        Assert.Equal("https://todo.example.com/api/auth", selfHosted.AuthIssuerUrl);
        Assert.Equal("https://todo.example.com", selfHosted.TodoResource);
        Assert.Equal("https://todo.example.com/?action=microsoft-import", selfHosted.MicrosoftImportUrl);
        Assert.Equal("https://todo.example.com/?action=integrations", selfHosted.IntegrationsUrl);
    }

    [Fact]
    public void SettingsResetAndNormalizeOrigin()
    {
        Assert.Same(TodoDeploymentConfig.Official, TodoDeploymentConfig.FromSettings(" ", "https://old.example/api/auth"));
        var deployment = TodoDeploymentConfig.FromSettings(" https://NAS.example:443/ ", "");
        Assert.Equal("https://nas.example/api/auth", deployment.AuthIssuerUrl);
        Assert.Equal("https://nas.example:8443", TodoDeploymentConfig.FromSettings("https://nas.example:8443", "").ApiOrigin);
    }

    [Theory]
    [InlineData("https://nas/api")]
    [InlineData("https://user@nas")]
    [InlineData("https://nas?x")]
    [InlineData("https://nas#x")]
    [InlineData("http://nas")]
    public void SettingsRejectInvalidOrigin(string input)
    {
        Assert.Throws<ArgumentException>(() => TodoDeploymentConfig.FromSettings(input, ""));
    }

    [Fact]
    public void SelfHostedRejectsInsecureNonLoopbackHttp()
    {
        Assert.Throws<ArgumentException>(() =>
            TodoDeploymentConfig.CreateSelfHosted("http://todo.example.com", allowLocalhostHttp: true));

        var local = TodoDeploymentConfig.CreateSelfHosted("http://127.0.0.1:8787", allowLocalhostHttp: true);
        Assert.Equal("http://127.0.0.1:8787", local.ApiOrigin);
    }
}
