using YunTodo.Core.Models;

namespace YunTodo.Core.ViewModels;

public sealed class CompletionFeedback(StartupViewPreferencesStore preferences, Action play)
{
    public void Play()
    {
        if (!preferences.Load().CompletionSoundEnabled)
            return;
        try
        {
            play();
        }
        catch (Exception ex)
        {
            // A missing audio backend must never invalidate a committed mutation.
            System.Diagnostics.Debug.WriteLine(ex.Message);
        }
    }
}
