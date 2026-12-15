using System.Text.Json;
using YunleTodo.Core.Models;

namespace YunleTodo.Core.Widgets;

public sealed record DesktopWidgetPreferences
{
    public bool IsOpen { get; init; }
    public bool IsAlwaysOnTop { get; init; }
    public bool IsLocked { get; init; }
    public string Filter { get; init; } = "MyDay";
    public int? X { get; init; }
    public int? Y { get; init; }
    public int Width { get; init; } = 340;
    public int Height { get; init; } = 460;
}

public sealed class DesktopWidgetPreferencesStore
{
    private readonly string _filePath;

    public DesktopWidgetPreferencesStore(string? filePath = null)
    {
        _filePath = filePath ?? Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "YunLeFun",
            "Todo",
            "desktop-widget.json");
    }

    public DesktopWidgetPreferences Load()
    {
        try
        {
            if (!File.Exists(_filePath))
                return new DesktopWidgetPreferences();

            var json = File.ReadAllText(_filePath);
            var parsed = JsonSerializer.Deserialize<DesktopWidgetPreferences>(json, TodoJson.CamelCaseOptions);
            if (parsed is null)
                return new DesktopWidgetPreferences();

            return parsed with
            {
                Filter = string.IsNullOrWhiteSpace(parsed.Filter) ? "MyDay" : parsed.Filter,
                Width = Math.Clamp(parsed.Width, 260, 720),
                Height = Math.Clamp(parsed.Height, 260, 1000),
            };
        }
        catch
        {
            return new DesktopWidgetPreferences();
        }
    }

    public void Save(DesktopWidgetPreferences prefs)
    {
        try
        {
            var dir = Path.GetDirectoryName(_filePath);
            if (!string.IsNullOrWhiteSpace(dir))
                Directory.CreateDirectory(dir);

            var normalized = prefs with
            {
                Filter = string.IsNullOrWhiteSpace(prefs.Filter) ? "MyDay" : prefs.Filter,
                Width = Math.Clamp(prefs.Width, 260, 720),
                Height = Math.Clamp(prefs.Height, 260, 1000),
            };
            var payload = JsonSerializer.Serialize(normalized, TodoJson.CamelCaseOptions);
            var tmpPath = $"{_filePath}.{Guid.NewGuid():N}.tmp";
            try
            {
                File.WriteAllText(tmpPath, payload);
                File.Move(tmpPath, _filePath, overwrite: true);
            }
            finally
            {
                if (File.Exists(tmpPath))
                {
                    try { File.Delete(tmpPath); } catch { }
                }
            }
        }
        catch
        {
            // Ignore non-critical IO failures when saving window geometry.
        }
    }
}
