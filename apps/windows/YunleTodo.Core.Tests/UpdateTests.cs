using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Xunit;
using YunleTodo.Core.Updates;
using YunleTodo.Updater;

namespace YunleTodo.Core.Tests;

public sealed class UpdateTests
{
    private static readonly DateTimeOffset Now = DateTimeOffset.UnixEpoch;

    [Fact]
    public void AutomaticChecksAreDailyAndLaterOverridesTheInterval()
    {
        var settings = new UpdatePreferences();
        Assert.True(settings.Due(Now));
        settings = settings.Checked(Now);
        Assert.False(settings.Due(Now.AddHours(23)));
        Assert.True(settings.Due(Now.AddDays(1)));
        settings = settings.Later(Now);
        Assert.False(settings.Due(Now.AddHours(3)));
        Assert.True(settings.Due(Now.AddHours(4)));
        Assert.False((settings with { Automatic = false }).Due(Now.AddDays(5)));
    }

    [Fact]
    public void ManualCheckOverridesDisabledAndSkippedAndANewerReleaseStillAppears()
    {
        var preferences = new UpdatePreferences().Skip("1.2.0.0");
        Assert.False(preferences.ShouldOffer("1.2.0.0", false));
        Assert.True(preferences.ShouldOffer("1.2.1.0", false));
        Assert.True(preferences.ShouldOffer("1.2.0.0", true));
        Assert.True((preferences with { Automatic = false }).ShouldOffer("1.2.0.0", true));
        Assert.True(preferences.Later(Now).ShouldOffer("1.2.0.0", false));
    }

    [Fact]
    public void SettingsSurviveRestartAndCorruptionDoesNotOptIn()
    {
        var dir = Directory.CreateTempSubdirectory();
        try
        {
            var path = Path.Combine(dir.FullName, "preferences.json");
            var store = new UpdatePreferencesStore(path);
            Assert.True(store.Load().Automatic);
            var expected = new UpdatePreferences(false, Now, "1.2.0.0", Now.AddHours(4));
            store.Save(expected);
            Assert.Equal(expected, new UpdatePreferencesStore(path).Load());
            File.WriteAllText(path, "{");
            Assert.False(store.Load().Automatic);
        }
        finally { dir.Delete(true); }
    }

    [Fact]
    public void StableWindowsReleasesUseNumericVersionsAndRequireMatchingArchitecture()
    {
        const string zip = "yuntodo-windows-x64.zip";
        static object Release(string tag, bool draft = false, bool prerelease = false, string name = zip) =>
            new { tag_name = tag, draft, prerelease, assets = new[] { new { name }, new { name = name + ".sig" } } };
        var feed = JsonSerializer.SerializeToElement(new[]
        {
            Release("android-v9.0.0"), Release("windows-v3.0.0", draft: true),
            Release("windows-v4.0.0", prerelease: true), Release("windows-v1.10.0.1"),
            Release("windows-v1.9.9"), Release("windows-v5.0.0", name: "yuntodo-windows-arm64.zip"),
            Release("windows-v6.0.0-beta"), Release("windows-v65536.0.0")
        });
        var best = WindowsRelease.Find(feed, zip, new Version(1, 0, 0, 0));
        Assert.NotNull(best);
        Assert.Equal(new Version(1, 10, 0, 1), best.Version);
        Assert.True(best.HasSignature);
        Assert.Null(WindowsRelease.Find(feed, zip, best.Version));
        Assert.Null(WindowsRelease.Find(feed, zip, new Version(2, 0, 0, 0)));
    }

    [Fact]
    public void SignatureBindsDigestTagAndAssetName()
    {
        using var key = RSA.Create(2048);
        var publicKey = Convert.ToBase64String(key.ExportSubjectPublicKeyInfo());
        var hex = Convert.ToHexStringLower(SHA256.HashData("test"u8));
        var release = new WindowsRelease(new Version(1, 0, 0, 0), "windows-v1.0.0", "x64.zip", "sha256:" + hex, true);
        var signature = key.SignData(Encoding.UTF8.GetBytes($"windows-v1.0.0\nx64.zip\nsha256:{hex}"),
            HashAlgorithmName.SHA256, RSASignaturePadding.Pss);
        release.VerifyDigest(hex.ToUpperInvariant());
        release.VerifySignature(publicKey, signature);
        Assert.Throws<InvalidDataException>(() => release.VerifyDigest("00"));
        Assert.Throws<CryptographicException>(() => (release with { FileName = "arm64.zip" }).VerifySignature(publicKey, signature));
        Assert.Throws<CryptographicException>(() => (release with { Tag = "windows-v2.0.0" }).VerifySignature(publicKey, signature));
        Assert.Throws<CryptographicException>(() => (release with { Digest = "sha256:00" }).VerifySignature(publicKey, signature));
    }

    [Theory]
    [InlineData("../outside.txt")]
    [InlineData("C:\\outside.txt")]
    [InlineData("file:stream")]
    public void InvalidInventoryCannotReplaceFilesOutsideTheInstallation(string invalidPath)
    {
        var root = Directory.CreateTempSubdirectory();
        try
        {
            var old = root.CreateSubdirectory("installed").FullName;
            var stage = root.CreateSubdirectory("stage").FullName;
            File.WriteAllText(Path.Combine(old, "YunTodo.files"), $"YunTodo.exe\n{invalidPath}");
            File.WriteAllText(Path.Combine(old, "YunTodo.exe"), "old");
            File.WriteAllText(Path.Combine(root.FullName, "outside.txt"), "keep");
            foreach (var name in new[] { "YunTodo.exe", "YunTodo.dll", "YunTodo.Updater.exe", "YunTodo.files" })
                File.WriteAllText(Path.Combine(stage, name), "new");
            Assert.Throws<InvalidDataException>(() => PortableInstall.Apply(stage, old, () => { }));
            Assert.Equal("old", File.ReadAllText(Path.Combine(old, "YunTodo.exe")));
            Assert.Equal("keep", File.ReadAllText(Path.Combine(root.FullName, "outside.txt")));
        }
        finally { root.Delete(true); }
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public void ReplaceOnlyManagedFilesAndRecoverFromStartupFailure(bool fail)
    {
        var root = Directory.CreateTempSubdirectory();
        try
        {
            var old = root.CreateSubdirectory("installed").FullName;
            var stage = root.CreateSubdirectory("stage").FullName;
            File.WriteAllText(Path.Combine(old, "YunTodo.files"), "YunTodo.exe\nobsolete.dll");
            File.WriteAllText(Path.Combine(old, "YunTodo.exe"), "old");
            File.WriteAllText(Path.Combine(old, "obsolete.dll"), "old");
            File.WriteAllText(Path.Combine(old, "user.txt"), "keep");
            foreach (var name in new[] { "YunTodo.exe", "YunTodo.dll", "YunTodo.Updater.exe", "YunTodo.files" })
                File.WriteAllText(Path.Combine(stage, name), "new");
            if (fail)
                Assert.Throws<IOException>(() => PortableInstall.Apply(stage, old, () => throw new IOException()));
            else
                PortableInstall.Apply(stage, old, () => { });
            Assert.Equal(fail ? "old" : "new", File.ReadAllText(Path.Combine(old, "YunTodo.exe")));
            Assert.Equal(fail, File.Exists(Path.Combine(old, "obsolete.dll")));
            Assert.Equal(!fail, File.Exists(Path.Combine(old, "YunTodo.dll")));
            Assert.Equal("keep", File.ReadAllText(Path.Combine(old, "user.txt")));
            Assert.Empty(Directory.GetDirectories(old));
        }
        finally { root.Delete(true); }
    }
}
