using System.Runtime.InteropServices;
using YunTodo.Core.Models;
using YunTodo.Core.ViewModels;

namespace YunTodo.App.Services;

internal static class CompletionSound
{
    private const uint Async = 0x0001;
    private const uint NoDefault = 0x0002;
    private const uint FileName = 0x00020000;

    [DllImport("winmm.dll", EntryPoint = "PlaySoundW", ExactSpelling = true, CharSet = CharSet.Unicode)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool PlaySound(string path, nint module, uint flags);

    private static readonly CompletionFeedback Feedback = new(new StartupViewPreferencesStore(), () =>
    {
        var path = Path.Combine(AppContext.BaseDirectory, "Assets", "completion.wav");
        // Never substitute a system sound when the asset or audio device is unavailable.
        _ = PlaySound(path, 0, FileName | Async | NoDefault);
    });

    public static void Play() => Feedback.Play();
}
