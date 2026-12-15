using Microsoft.UI.Dispatching;
using Microsoft.UI.Xaml;
using Microsoft.Windows.AppLifecycle;
using WinRT;

namespace YunleTodo.App;

public static class Program
{
#if YUNTODO_UNPACKAGED
    private const string MainInstanceKey = "fun.yunle.todo.unpacked";
#else
    private const string MainInstanceKey = "fun.yunle.todo.main";
#endif

    [STAThread]
    public static int Main(string[] args)
    {
        ComWrappersSupport.InitializeComWrappers();

        // Windows 11 Widget COM activation launches the packaged executable
        // with -RegisterProcessAsComServer when hosted headless in a Single-Project MSIX.
        if (args.Any(arg => string.Equals(arg, "-RegisterProcessAsComServer", StringComparison.OrdinalIgnoreCase)))
            return Widgets.ComWidgetHost.Run();

        var activatedArgs = AppInstance.GetCurrent().GetActivatedEventArgs();
        var mainInstance = AppInstance.FindOrRegisterForKey(MainInstanceKey);

        if (!mainInstance.IsCurrent)
        {
            mainInstance.RedirectActivationToAsync(activatedArgs).AsTask().GetAwaiter().GetResult();
            return 0;
        }

        Application.Start(_ =>
        {
            var context = new DispatcherQueueSynchronizationContext(DispatcherQueue.GetForCurrentThread());
            SynchronizationContext.SetSynchronizationContext(context);
            var app = new App();
            mainInstance.Activated += (_, e) => app.HandleActivation(e);
            app.SetInitialActivation(activatedArgs);
        });

        return 0;
    }
}
