using System.Security.Cryptography;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace YunleTodo.Core.Updates;

public sealed record WindowsRelease(Version Version, string Tag, string FileName, string Digest, bool HasSignature)
{
    public byte[]? IndexSignature { get; init; }
    public string ReleaseUrl => $"https://github.com/YunLeFun/todo/releases/tag/{Tag}";
    public string AssetUrl => $"https://github.com/YunLeFun/todo/releases/download/{Tag}/{FileName}";

    // Android and Windows share the same repository. The repository's "latest" is not our feed.
    public static WindowsRelease? Find(JsonElement releases, string fileName, Version installed)
    {
        WindowsRelease? best = null;
        foreach (var release in releases.EnumerateArray())
        {
            if (release.GetProperty("draft").GetBoolean() || release.GetProperty("prerelease").GetBoolean())
                continue;
            var tag = release.GetProperty("tag_name").GetString() ?? "";
            if (!Regex.IsMatch(tag, @"\Awindows-v[0-9]{1,5}(?:\.[0-9]{1,5}){2,3}\z"))
                continue;
            var version = Version.Parse(tag[9..] + (tag.Count(c => c == '.') == 2 ? ".0" : ""));
            if (version.Major > 65535 || version.Minor > 65535 || version.Build > 65535 || version.Revision > 65535 ||
                version <= (best?.Version ?? installed))
                continue;
            var assets = release.GetProperty("assets").EnumerateArray().ToArray();
            var asset = assets.FirstOrDefault(a => a.GetProperty("name").GetString() == fileName);
            if (asset.ValueKind == JsonValueKind.Undefined)
                continue;
            var digest = asset.TryGetProperty("digest", out var hash) ? hash.GetString() ?? "" : "";
            var signature = asset.TryGetProperty("signature", out var value) ? value.GetBytesFromBase64() : null;
            best = new(version, tag, fileName, digest,
                signature is not null || assets.Any(a => a.GetProperty("name").GetString() == fileName + ".sig"))
                { IndexSignature = signature };
        }
        return best;
    }

    public void VerifyDigest(string hex)
    {
        if (!string.Equals(Digest, "sha256:" + hex, StringComparison.OrdinalIgnoreCase))
            throw new InvalidDataException("安装包 SHA-256 校验失败。");
    }

    public void VerifySignature(string publicKey, byte[] signature)
    {
        using var rsa = RSA.Create();
        rsa.ImportSubjectPublicKeyInfo(Convert.FromBase64String(publicKey), out _);
        // Bind the tag and architecture as well as the bytes to prevent replay under a newer tag.
        var payload = System.Text.Encoding.UTF8.GetBytes($"{Tag}\n{FileName}\n{Digest.ToLowerInvariant()}");
        if (rsa.KeySize < 2048 || !rsa.VerifyData(payload, signature, HashAlgorithmName.SHA256, RSASignaturePadding.Pss))
            throw new CryptographicException("更新签名无效，已停止安装。");
    }
}
