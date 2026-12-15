using System.Runtime.InteropServices;
using Microsoft.UI.Xaml;
using WinRT.Interop;

namespace YunleTodo.App.Services;

/// <summary>
/// Native Win32 system tray icon (Shell_NotifyIconW), global hotkey (`Ctrl+Alt+T`),
/// and window show/restore/hide lifecycle for the main WinUI 3 window on x64 and ARM64.
/// </summary>
public sealed class WindowsDesktopShellService : IDisposable
{
    private const int GwlWndProc = -4;
    private const int WmHotkey = 0x0312;
    private const int WmCommand = 0x0111;
    private const int WmDestroy = 0x0002;
    private const int WmLButtonUp = 0x0202;
    private const int WmLButtonDblClk = 0x0203;
    private const int WmRButtonUp = 0x0205;
    private const int WmTrayCallback = 0x8000 + 101;

    private const uint ModAlt = 0x0001;
    private const uint ModControl = 0x0002;
    private const uint ModNoRepeat = 0x4000;
    private const uint VkT = 0x54;
    private const int HotkeyQuickAddId = 1;

    private const uint NimAdd = 0x00000000;
    private const uint NimDelete = 0x00000002;
    private const uint NifMessage = 0x00000001;
    private const uint NifIcon = 0x00000002;
    private const uint NifTip = 0x00000004;

    private const uint MfString = 0x00000000;
    private const uint MfSeparator = 0x00000800;
    private const uint TpmReturnCmd = 0x0100;
    private const uint TpmRightButton = 0x0002;

    private const int CmdShowWindow = 1001;
    private const int CmdQuickAdd = 1002;
    private const int CmdExitApp = 1003;
    private const int CmdToggleWidget = 1004;

    private const int SwHide = 0;
    private const int SwShow = 5;
    private const int SwRestore = 9;
    private const uint IdiApplication = 32512;

    private readonly nint _hwnd;
    private readonly Action _onQuickAddActivated;
    private readonly Action _onExitRequested;
    private readonly Action? _onToggleWidgetRequested;
    private readonly WndProcDelegate _wndProcDelegate;
    private nint _prevWndProc;
    private nint _trayIconHandle;
    private bool _ownsTrayIconHandle;
    private bool _trayAdded;
    private bool _hotkeyRegistered;
    private bool _disposed;

    public bool IsHotkeyRegistered => _hotkeyRegistered;
    public bool IsTrayRegistered => _trayAdded;

    public WindowsDesktopShellService(
        Window window,
        Action onQuickAddActivated,
        Action onExitRequested,
        Action? onToggleWidgetRequested = null)
    {
        _hwnd = WindowNative.GetWindowHandle(window);
        _onQuickAddActivated = onQuickAddActivated;
        _onExitRequested = onExitRequested;
        _onToggleWidgetRequested = onToggleWidgetRequested;
        _wndProcDelegate = WindowProc;

        _prevWndProc = SetWindowLongPtrW(_hwnd, GwlWndProc, Marshal.GetFunctionPointerForDelegate(_wndProcDelegate));
        RegisterQuickAddHotkey();
        AddTrayIcon();
    }

    public void ShowAndActivate()
    {
        if (_hwnd == 0)
            return;

        ShowWindow(_hwnd, SwRestore);
        ShowWindow(_hwnd, SwShow);
        SetForegroundWindow(_hwnd);
    }

    public void HideToTray()
    {
        if (_hwnd == 0)
            return;

        ShowWindow(_hwnd, SwHide);
    }

    private void RegisterQuickAddHotkey()
    {
        if (_hwnd == 0 || _hotkeyRegistered)
            return;

        _hotkeyRegistered = RegisterHotKey(_hwnd, HotkeyQuickAddId, ModControl | ModAlt | ModNoRepeat, VkT);
    }

    private void AddTrayIcon()
    {
        if (_hwnd == 0 || _trayAdded)
            return;

        var exePath = Environment.ProcessPath;
        if (!string.IsNullOrEmpty(exePath))
        {
            var extracted = ExtractIconW(0, exePath, 0);
            if (extracted != 0 && extracted != 1)
            {
                _trayIconHandle = extracted;
                _ownsTrayIconHandle = true;
            }
        }

        if (_trayIconHandle == 0)
        {
            _trayIconHandle = LoadIconW(0, new nint((int)IdiApplication));
            _ownsTrayIconHandle = false;
        }

        var data = new NotifyIconData
        {
            cbSize = Marshal.SizeOf<NotifyIconData>(),
            hWnd = _hwnd,
            uID = 1,
            uFlags = NifMessage | NifIcon | NifTip,
            uCallbackMessage = WmTrayCallback,
            hIcon = _trayIconHandle,
            szTip = "云待办 (YunTodo) - Ctrl+Alt+T 快速添加",
        };

        _trayAdded = Shell_NotifyIconW(NimAdd, ref data);
    }

    private void RemoveTrayIcon()
    {
        if (!_trayAdded)
            return;

        var data = new NotifyIconData
        {
            cbSize = Marshal.SizeOf<NotifyIconData>(),
            hWnd = _hwnd,
            uID = 1,
        };
        Shell_NotifyIconW(NimDelete, ref data);
        _trayAdded = false;
    }

    private nint WindowProc(nint hWnd, uint msg, nint wParam, nint lParam)
    {
        switch (msg)
        {
            case WmHotkey when wParam == HotkeyQuickAddId:
                ShowAndActivate();
                _onQuickAddActivated();
                return 0;

            case WmTrayCallback:
                var mouseMsg = (uint)(lParam.ToInt64() & 0xFFFF);
                if (mouseMsg is WmLButtonUp or WmLButtonDblClk)
                {
                    ShowAndActivate();
                }
                else if (mouseMsg == WmRButtonUp)
                {
                    ShowTrayContextMenu();
                }
                return 0;

            case WmCommand:
                var cmd = (int)(wParam.ToInt64() & 0xFFFF);
                if (cmd == CmdShowWindow)
                    ShowAndActivate();
                else if (cmd == CmdQuickAdd)
                {
                    ShowAndActivate();
                    _onQuickAddActivated();
                }
                else if (cmd == CmdToggleWidget)
                {
                    _onToggleWidgetRequested?.Invoke();
                }
                else if (cmd == CmdExitApp)
                {
                    _onExitRequested();
                }
                break;

            case WmDestroy:
                CleanupNativeResources();
                break;
        }

        return CallWindowProcW(_prevWndProc, hWnd, msg, wParam, lParam);
    }

    private void ShowTrayContextMenu()
    {
        var menu = CreatePopupMenu();
        if (menu == 0)
            return;

        try
        {
            AppendMenuW(menu, MfString, CmdShowWindow, "显示云待办");
            AppendMenuW(menu, MfString, CmdQuickAdd, "快速添加 (Ctrl+Alt+T)");
            if (_onToggleWidgetRequested is not null)
                AppendMenuW(menu, MfString, CmdToggleWidget, "显示/隐藏桌面挂件");
            AppendMenuW(menu, MfSeparator, 0, null);
            AppendMenuW(menu, MfString, CmdExitApp, "退出云待办");

            GetCursorPos(out var pt);
            SetForegroundWindow(_hwnd);
            var selected = TrackPopupMenu(menu, TpmReturnCmd | TpmRightButton, pt.X, pt.Y, 0, _hwnd, 0);
            if (selected == CmdShowWindow)
                ShowAndActivate();
            else if (selected == CmdQuickAdd)
            {
                ShowAndActivate();
                _onQuickAddActivated();
            }
            else if (selected == CmdToggleWidget)
            {
                _onToggleWidgetRequested?.Invoke();
            }
            else if (selected == CmdExitApp)
            {
                _onExitRequested();
            }
        }
        finally
        {
            DestroyMenu(menu);
        }
    }

    private void CleanupNativeResources()
    {
        if (_hotkeyRegistered && _hwnd != 0)
        {
            UnregisterHotKey(_hwnd, HotkeyQuickAddId);
            _hotkeyRegistered = false;
        }

        RemoveTrayIcon();

        if (_ownsTrayIconHandle && _trayIconHandle != 0)
        {
            DestroyIcon(_trayIconHandle);
        }
        _trayIconHandle = 0;
        _ownsTrayIconHandle = false;
    }

    public void Dispose()
    {
        if (_disposed)
            return;
        _disposed = true;

        CleanupNativeResources();
        if (_prevWndProc != 0 && _hwnd != 0)
        {
            SetWindowLongPtrW(_hwnd, GwlWndProc, _prevWndProc);
            _prevWndProc = 0;
        }
    }

    private delegate nint WndProcDelegate(nint hWnd, uint msg, nint wParam, nint lParam);

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct NotifyIconData
    {
        public int cbSize;
        public nint hWnd;
        public uint uID;
        public uint uFlags;
        public uint uCallbackMessage;
        public nint hIcon;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)]
        public string szTip;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PointStruct
    {
        public int X;
        public int Y;
    }

    [DllImport("user32.dll", SetLastError = true)]
    private static extern nint SetWindowLongPtrW(nint hWnd, int nIndex, nint dwNewLong);

    [DllImport("user32.dll")]
    private static extern nint CallWindowProcW(nint lpPrevWndFunc, nint hWnd, uint msg, nint wParam, nint lParam);

    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool RegisterHotKey(nint hWnd, int id, uint fsModifiers, uint vk);

    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool UnregisterHotKey(nint hWnd, int id);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool ShowWindow(nint hWnd, int nCmdShow);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetForegroundWindow(nint hWnd);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetCursorPos(out PointStruct lpPoint);

    [DllImport("user32.dll")]
    private static extern nint CreatePopupMenu();

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool AppendMenuW(nint hMenu, uint uFlags, nuint uIdNewItem, string? lpNewItem);

    [DllImport("user32.dll")]
    private static extern int TrackPopupMenu(nint hMenu, uint uFlags, int x, int y, int nReserved, nint hWnd, nint prcRect);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool DestroyMenu(nint hMenu);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool DestroyIcon(nint hIcon);

    [DllImport("user32.dll")]
    private static extern nint LoadIconW(nint hInstance, nint lpIconName);

    [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
    private static extern nint ExtractIconW(nint hInst, string pszExeFileName, uint nIconIndex);

    [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool Shell_NotifyIconW(uint dwMessage, ref NotifyIconData lpData);
}
