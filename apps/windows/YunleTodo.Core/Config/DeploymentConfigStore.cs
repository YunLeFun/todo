using System.Text.Json;

namespace YunleTodo.Core.Config;

/// <summary>
/// Persists the active deployment configuration (official vs self-hosted overrides)
/// under %LOCALAPPDATA%\YunLeFun\Todo\deployment.json.
/// </summary>
public sealed class DeploymentConfigStore
{
    private readonly string _filePath;
    private readonly SemaphoreSlim _ioLock = new(1, 1);

    public DeploymentConfigStore(string? rootDirectory = null)
    {
        var baseDir = rootDirectory
            ?? Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "YunLeFun",
                "Todo");
        _filePath = Path.Combine(baseDir, "deployment.json");
    }

    public async Task<TodoDeploymentConfig> LoadAsync(CancellationToken cancellationToken = default)
    {
        await _ioLock.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            if (!File.Exists(_filePath))
                return TodoDeploymentConfig.Official;

            var bytes = await File.ReadAllBytesAsync(_filePath, cancellationToken).ConfigureAwait(false);
            var loaded = JsonSerializer.Deserialize<TodoDeploymentConfig>(bytes);
            if (loaded is null || string.IsNullOrWhiteSpace(loaded.DeploymentKey))
                return TodoDeploymentConfig.Official;

            return string.Equals(loaded.DeploymentKey, TodoDeploymentConfig.Official.DeploymentKey, StringComparison.Ordinal)
                ? TodoDeploymentConfig.Official
                : loaded;
        }
        catch (Exception ex) when (ex is JsonException or IOException)
        {
            return TodoDeploymentConfig.Official;
        }
        finally
        {
            _ioLock.Release();
        }
    }

    public async Task SaveAsync(TodoDeploymentConfig config, CancellationToken cancellationToken = default)
    {
        await _ioLock.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var dir = Path.GetDirectoryName(_filePath);
            if (!string.IsNullOrEmpty(dir))
                Directory.CreateDirectory(dir);

            var bytes = JsonSerializer.SerializeToUtf8Bytes(config, new JsonSerializerOptions { WriteIndented = true });
            var tempPath = $"{_filePath}.{Guid.NewGuid():N}.tmp";
            await File.WriteAllBytesAsync(tempPath, bytes, cancellationToken).ConfigureAwait(false);
            File.Move(tempPath, _filePath, overwrite: true);
        }
        finally
        {
            _ioLock.Release();
        }
    }
}
