namespace YunleTodo.Updater;

public static class PortableInstall
{
    // Only touch files owned by the distribution. Users may have unpacked into a shared folder.
    public static void Apply(string source, string destination, Action start)
    {
        const string inventory = "YunTodo.files";
        var comparer = StringComparer.OrdinalIgnoreCase;
        var files = Directory.EnumerateFiles(source, "*", SearchOption.AllDirectories)
            .Select(p => Path.GetRelativePath(source, p)).ToHashSet(comparer);
        if (!files.IsSupersetOf([inventory, "YunTodo.exe", "YunTodo.dll", "YunTodo.Updater.exe"]))
            throw new InvalidDataException("更新文件不完整。");
        var old = File.ReadAllLines(Path.Combine(destination, inventory)).Append(inventory).ToHashSet(comparer);
        var backup = Path.Combine(destination, ".YunTodo-backup-" + Guid.NewGuid().ToString("N"));
        var moved = new List<string>();
        var written = new List<string>();
        Directory.CreateDirectory(backup);
        try
        {
            foreach (var name in old.Union(files, comparer))
            {
                if (Path.IsPathRooted(name) || name.Contains(':') || name.Split('/', '\\').Any(s => s is "" or "." or ".."))
                    throw new InvalidDataException("无效的安装路径。");
                var target = Path.Combine(destination, name);
                for (var dir = Path.GetDirectoryName(target); dir != destination; dir = Path.GetDirectoryName(dir))
                    if (dir is null || (Directory.Exists(dir) && File.GetAttributes(dir).HasFlag(FileAttributes.ReparsePoint)))
                        throw new IOException("安装目录包含链接。");
                if (!File.Exists(target))
                    continue;
                if (!old.Contains(name))
                    throw new IOException("安装目录包含同名文件。");
                var save = Path.Combine(backup, name);
                Directory.CreateDirectory(Path.GetDirectoryName(save)!);
                File.Move(target, save);
                moved.Add(name);
            }
            foreach (var name in files)
            {
                var target = Path.Combine(destination, name);
                Directory.CreateDirectory(Path.GetDirectoryName(target)!);
                using var input = File.OpenRead(Path.Combine(source, name));
                using var output = new FileStream(target, FileMode.CreateNew, FileAccess.Write, FileShare.None);
                written.Add(target);
                input.CopyTo(output);
            }
            start();
        }
        catch
        {
            // Restore originals even if a newly added file has since been locked.
            var failures = new List<Exception>();
            foreach (var target in written)
            {
                try { File.Delete(target); }
                catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { failures.Add(ex); }
            }
            foreach (var name in moved)
            {
                try { File.Move(Path.Combine(backup, name), Path.Combine(destination, name), overwrite: true); }
                catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { failures.Add(ex); }
            }
            if (failures.Count != 0)
                throw new AggregateException($"回滚未完成，请检查备份目录 {backup}", failures);
            TryClean(backup);
            throw;
        }
        TryClean(backup);
    }

    private static void TryClean(string backup)
    {
        try { Directory.Delete(backup, recursive: true); }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
    }
}
