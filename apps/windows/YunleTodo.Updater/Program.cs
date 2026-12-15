using System.Diagnostics;
using System.Runtime.InteropServices;
using YunleTodo.Updater;

if (!OperatingSystem.IsWindows() || args.Length != 2 || !int.TryParse(args[0], out var pid))
    return 1;

try
{
    using var parent = Process.GetProcessById(pid);
    var executable = parent.MainModule?.FileName;
    if (executable is null || !string.Equals(Path.GetFileName(executable), "YunTodo.exe", StringComparison.OrdinalIgnoreCase))
        return 1;
    var destination = Path.GetDirectoryName(executable)!;
    using var ready = EventWaitHandle.OpenExisting(args[1]);
    ready.Set();
    if (!parent.WaitForExit(60000))
        return 1;
    var launch = new ProcessStartInfo(executable) { WorkingDirectory = destination };
    try
    {
        PortableInstall.Apply(AppContext.BaseDirectory, destination, () =>
        {
            using var next = Process.Start(launch) ?? throw new IOException("无法启动新版本。");
            if (next.WaitForExit(5000) && next.ExitCode != 0)
                throw new IOException("新版启动失败。");
        });
    }
    catch (Exception error) when (error is not AggregateException)
    {
        if (File.Exists(executable))
            Process.Start(launch)?.Dispose();
        throw;
    }
    return 0;
}
catch (Exception error)
{
    MessageBoxW(0, $"更新未完成，请检查安装目录和备份。\n{error.Message}", "云待办", 0x10);
    return 1;
}

[DllImport("user32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
static extern int MessageBoxW(nint window, string message, string title, uint type);
