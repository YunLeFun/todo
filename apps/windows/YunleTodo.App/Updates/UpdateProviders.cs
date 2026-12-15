using System.Diagnostics;
using System.IO.Compression;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text.Json;
using System.Xml.Linq;
using Windows.ApplicationModel;
using Windows.Services.Store;
using Windows.Storage;
using Windows.System;
using WinRT.Interop;
using YunleTodo.Core.Updates;

namespace YunleTodo.App.Updates;

internal record UpdateOffer(string Id, string Title, string Explanation, Func<CancellationToken, Task<bool>> Install,
    bool ManualDownload = false, bool CanCancel = false);

internal interface IUpdateProvider
{
    string Channel { get; }
    Task<UpdateOffer?> CheckAsync();
}

internal static class UpdateProviders
{
    public static (Version Version, IUpdateProvider Provider) Create(MainWindow owner)
    {
#if YUNTODO_UNPACKAGED
        var version = Assembly.GetExecutingAssembly().GetName().Version!;
        var arch = RuntimeInformation.ProcessArchitecture == Architecture.Arm64 ? "arm64" : "x64";
        return (version, new ReleaseProvider(owner, version, $"yuntodo-windows-{arch}.zip", null));
#else
        var package = Package.Current;
        var version = ToVersion(package.Id.Version);
        return (version, package.SignatureKind == PackageSignatureKind.Store
            ? new StoreProvider(owner, version)
            : new ReleaseProvider(owner, version, "yuntodo-windows.msixbundle", package.Id));
#endif
    }

    public static Version ToVersion(PackageVersion value) => new(value.Major, value.Minor, value.Build, value.Revision);
}

internal sealed class StoreProvider(MainWindow owner, Version installed) : IUpdateProvider
{
    public string Channel => "Microsoft Store";

    public async Task<UpdateOffer?> CheckAsync()
    {
        var store = StoreContext.GetDefault();
        InitializeWithWindow.Initialize(store, WindowNative.GetWindowHandle(owner));
        var updates = await store.GetAppAndOptionalStorePackageUpdatesAsync();
        if (updates.Count == 0)
            return null;
        var main = updates.FirstOrDefault(u => u.Package.Id.FamilyName == Package.Current.Id.FamilyName);
        if (main is null)
            return null;
        var version = UpdateProviders.ToVersion(main.Package.Id.Version);
        // Some Store versions only expose the installed package, not the target version.
        var title = version > installed ? $"发现新版本 {version}" : "Microsoft Store 有可用更新";
        return new(main.Package.Id.FullName, title, "商店会确认安装，云待办可能需要重启。", async _ =>
        {
            var result = await store.RequestDownloadAndInstallStorePackageUpdatesAsync(updates);
            if (result.OverallState != StorePackageUpdateState.Completed)
                throw new IOException("商店未完成更新，请稍后重试。");
            return false;
        });
    }
}

internal sealed class ReleaseProvider(MainWindow owner, Version installed, string asset, PackageId? identity) : IUpdateProvider
{
    private static readonly HttpClient Client = new()
    {
        Timeout = TimeSpan.FromMinutes(10),
        DefaultRequestHeaders = { { "User-Agent", "YunTodo-Windows" } }
    };
    private readonly string _cache = identity is null
        ? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "YunLeFun", "Todo", "updates")
        : Path.Combine(ApplicationData.Current.TemporaryFolder.Path, "updates");
    public string Channel => identity is null ? "ZIP" : "MSIX";

    private async Task<WindowsRelease?> ReadFeedAsync(string url, CancellationToken token)
    {
        using var response = await Client.GetAsync(url, token);
        if (response.StatusCode is System.Net.HttpStatusCode.TooManyRequests or System.Net.HttpStatusCode.Forbidden)
            throw new HttpRequestException("GitHub 暂时限制了更新请求，请稍后重试。", null, response.StatusCode);
        response.EnsureSuccessStatusCode();
        using var json = JsonDocument.Parse(await response.Content.ReadAsByteArrayAsync(token));
        return WindowsRelease.Find(json.RootElement, asset, installed);
    }

    public async Task<UpdateOffer?> CheckAsync()
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(30));
        const string api = "https://api.github.com/repos/YunLeFun/todo/releases?per_page=100";
        const string index = "https://raw.githubusercontent.com/YunLeFun/todo/main/apps/windows/updates.json";
        WindowsRelease? release;
        try
        {
            release = await ReadFeedAsync(api, timeout.Token);
        }
        catch (HttpRequestException) when (identity is null)
        {
            release = await ReadFeedAsync(index, timeout.Token);
        }
        if (identity is null && release is { HasSignature: false })
        {
            try
            {
                var signed = await ReadFeedAsync(index, timeout.Token);
                if (signed?.Tag == release.Tag && signed.Digest == release.Digest)
                    release = signed;
            }
            catch (HttpRequestException) { /* Keep the manual release link. */ }
        }
        if (release is null)
            return null;

        var keyFile = Path.Combine(AppContext.BaseDirectory, "YunTodo.update-key");
        var key = identity is null && File.Exists(keyFile) ? File.ReadAllText(keyFile).Trim() : "";
        var title = $"发现新版本 {release.Version}";
        if (release.Digest.Length != 71 || (identity is null &&
            (!release.HasSignature || key.Length == 0 || !File.Exists(Path.Combine(AppContext.BaseDirectory, "YunTodo.files")))))
            return new(release.Version.ToString(), title,
                "缺少自动安装所需的验证信息。请在官方发布页核对后手动更新。", async _ =>
                {
                    if (!await Launcher.LaunchUriAsync(new Uri(release.ReleaseUrl)))
                        throw new IOException("无法打开发布页。");
                    return false;
                }, ManualDownload: true);

        return new(release.Version.ToString(), title, identity is null
            ? "下载并验证后将退出云待办，替换程序文件并重新启动。"
            : "下载并验证后，将打开 Windows 应用安装程序。请确认更新。", token => InstallAsync(release, key, token), CanCancel: true);
    }

    private async Task<bool> InstallAsync(WindowsRelease release, string key, CancellationToken token)
    {
        var directory = Path.Combine(_cache, Guid.NewGuid().ToString("N"));
        var file = Path.Combine(directory, asset);
        await Task.Run(async () =>
        {
            Directory.CreateDirectory(directory);
            foreach (var old in Directory.EnumerateDirectories(_cache))
            {
                if (!Guid.TryParseExact(Path.GetFileName(old), "N", out _) ||
                    Directory.GetCreationTimeUtc(old) > DateTime.UtcNow.AddDays(-1))
                    continue;
                try { Directory.Delete(old, true); }
                catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { }
            }
            if (identity is null)
                release.VerifySignature(key, release.IndexSignature ?? await Client.GetByteArrayAsync(release.AssetUrl + ".sig", token));
            await using (var output = File.Create(file))
            {
                using var timeout = CancellationTokenSource.CreateLinkedTokenSource(token);
                timeout.CancelAfter(TimeSpan.FromMinutes(10));
                using var response = await Client.GetAsync(release.AssetUrl, HttpCompletionOption.ResponseHeadersRead, timeout.Token);
                response.EnsureSuccessStatusCode();
                await response.Content.CopyToAsync(output, timeout.Token);
                output.Position = 0;
                release.VerifyDigest(Convert.ToHexString(await SHA256.HashDataAsync(output, timeout.Token)));
            }
        });

        token.ThrowIfCancellationRequested();
        if (identity is not null)
        {
            using (var bundle = ZipFile.OpenRead(file))
            {
                var manifest = bundle.GetEntry("AppxMetadata/AppxBundleManifest.xml");
                if (manifest is null || bundle.GetEntry("AppxSignature.p7x") is null)
                    throw new InvalidDataException("此版本未提供签名安装包。");
                using var stream = manifest.Open();
                var root = XElement.Load(stream);
                var id = root.Element(root.Name.Namespace + "Identity");
                if ((string?)id?.Attribute("Name") != identity.Name ||
                    (string?)id?.Attribute("Publisher") != identity.Publisher ||
                    (string?)id?.Attribute("Version") != release.Version.ToString())
                    throw new InvalidDataException("安装包标识、发布者或版本不匹配。");
            }
            EnsureReady();
            Process.Start(new ProcessStartInfo(file) { UseShellExecute = true })?.Dispose();
            return false;
        }

        var staged = Path.Combine(directory, "app");
        await Task.Run(() => ZipFile.ExtractToDirectory(file, staged));
        token.ThrowIfCancellationRequested();
        if (AssemblyName.GetAssemblyName(Path.Combine(staged, "YunTodo.dll")).Version != release.Version)
            throw new InvalidDataException("程序版本与发布标签不符。");
        EnsureReady();
        var signal = $"YunTodo-{Guid.NewGuid():N}";
        using var ready = new EventWaitHandle(false, EventResetMode.ManualReset, signal);
        using var helper = Process.Start(new ProcessStartInfo(Path.Combine(staged, "YunTodo.Updater.exe"))
        {
            WorkingDirectory = staged,
            ArgumentList = { Environment.ProcessId.ToString(), signal }
        });
        if (helper is null || !await Task.Run(() => ready.WaitOne(TimeSpan.FromSeconds(15))))
            throw new IOException("无法启动升级程序。");
        return true;
    }

    private void EnsureReady()
    {
        if (!owner.ReadyForUpdate)
            throw new InvalidOperationException("请先保存编辑内容并等待同步完成。");
    }
}
