using System.Text.Json;

namespace YunleTodo.Core.Updates;

public sealed record UpdatePreferences(
    bool Automatic = true,
    DateTimeOffset? LastCheck = null,
    string? Skipped = null,
    DateTimeOffset? RemindAfter = null)
{
    public bool Due(DateTimeOffset now) =>
        Automatic && (RemindAfter is { } reminder
            ? now >= reminder || reminder > now.AddDays(1)
            : LastCheck is not { } last || last > now || now - last >= TimeSpan.FromDays(1));

    public bool ShouldOffer(string id, bool manual) => manual || (Automatic && id != Skipped);

    public UpdatePreferences Checked(DateTimeOffset now) => this with { LastCheck = now, RemindAfter = null };
    public UpdatePreferences Later(DateTimeOffset now) => this with { Skipped = null, RemindAfter = now.AddHours(4) };
    public UpdatePreferences Skip(string id) => this with { Skipped = id, RemindAfter = null };
}

public sealed class UpdatePreferencesStore(string path)
{
    public UpdatePreferences Load()
    {
        try
        {
            return JsonSerializer.Deserialize<UpdatePreferences>(File.ReadAllText(path)) ?? new();
        }
        catch (FileNotFoundException) { return new(); }
        catch (DirectoryNotFoundException) { return new(); }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or JsonException)
        {
            // An unreadable preference must not silently opt the user back in.
            return new(Automatic: false);
        }
    }

    public void Save(UpdatePreferences value)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        var temp = path + "." + Guid.NewGuid().ToString("N");
        try
        {
            File.WriteAllText(temp, JsonSerializer.Serialize(value));
            File.Move(temp, path, overwrite: true);
        }
        finally { File.Delete(temp); }
    }
}
