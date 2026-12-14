using System.Runtime.InteropServices;
using Microsoft.Windows.Widgets.Providers;
using WinRT;

namespace YunleTodo.App.Widgets;

/// <summary>
/// Registers `TodoWidgetProvider` with Windows OLE/COM out-of-process activation
/// when the MSIX executable is launched with `-RegisterProcessAsComServer`.
/// </summary>
internal static class ComWidgetHost
{
    private const uint ClsctxLocalServer = 0x4;
    private const uint RegclsMultipleUse = 0x1;
    private const uint RegclsSuspended = 0x4;
    private const int ClassENoAggregation = unchecked((int)0x80040110);
    private const int ENoInterface = unchecked((int)0x80004002);
    private static readonly Guid IUnknownGuid = new("00000000-0000-0000-C000-000000000046");

    public static int Run()
    {
        var clsid = Guid.Parse(TodoWidgetProvider.ProviderClsid);
        var factory = new WidgetProviderFactory();

        var hr = CoRegisterClassObject(
            ref clsid,
            factory,
            ClsctxLocalServer,
            RegclsMultipleUse | RegclsSuspended,
            out var cookie);
        Marshal.ThrowExceptionForHR(hr);

        try
        {
            Marshal.ThrowExceptionForHR(CoResumeClassObjects());
            TodoWidgetProvider.WaitUntilDisposedOrIdle();
        }
        finally
        {
            CoRevokeClassObject(cookie);
        }

        return 0;
    }

    [ComImport]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    [Guid("00000001-0000-0000-C000-000000000046")]
    private interface IClassFactory
    {
        [PreserveSig]
        int CreateInstance(nint pUnkOuter, ref Guid riid, out nint ppvObject);

        [PreserveSig]
        int LockServer([MarshalAs(UnmanagedType.Bool)] bool fLock);
    }

    private sealed class WidgetProviderFactory : IClassFactory
    {
        public int CreateInstance(nint pUnkOuter, ref Guid riid, out nint ppvObject)
        {
            ppvObject = 0;
            if (pUnkOuter != 0)
                return ClassENoAggregation;

            if (riid == typeof(TodoWidgetProvider).GUID || riid == typeof(IWidgetProvider).GUID || riid == IUnknownGuid)
            {
                ppvObject = MarshalInspectable<IWidgetProvider>.FromManaged(new TodoWidgetProvider());
                return 0;
            }

            return ENoInterface;
        }

        public int LockServer(bool fLock) => 0;
    }

    [DllImport("ole32.dll")]
    private static extern int CoRegisterClassObject(
        ref Guid rclsid,
        [MarshalAs(UnmanagedType.Interface)] object pUnk,
        uint dwClsContext,
        uint flags,
        out uint lpdwRegister);

    [DllImport("ole32.dll")]
    private static extern int CoResumeClassObjects();

    [DllImport("ole32.dll")]
    private static extern int CoRevokeClassObject(uint dwRegister);
}
