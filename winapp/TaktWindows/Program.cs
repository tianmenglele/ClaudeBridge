using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using System.Windows.Forms;
namespace TaktWindows;
static class Program
{
    const string SingleInstanceMutexName = @"Local\ClaudeBridge-desktop-single";
    /// <summary>Named event: second exe instance signals the tray-hidden MainForm to ShowFromTray.</summary>
    public const string WakeEventName = @"Local\ClaudeBridge-desktop-wake";

    [STAThread]
    static int Main(string[] args)
    {
        AppIcon.SetProcessAppUserModelId();
        Encoding.RegisterProvider(CodePagesEncodingProvider.Instance);
        ApplicationConfiguration.Initialize();
        Application.SetHighDpiMode(HighDpiMode.PerMonitorV2);
        AppI18n.ReloadFromDisk();
        var opts = CliOptions.Parse(args);
        var paths = AppPaths.Resolve();
        if (opts.SelfCheck)
        {
            return SelfCheckRunner.Run(paths, opts);
        }
        if (opts.GuiVerify)
        {
            return GuiVerifyRunner.Run(paths, opts);
        }
        if (opts.CompatProbe)
        {
            return CompatProbeRunner.Run(paths);
        }
        if (opts.UpgradeClickTest)
        {
            return UpgradeClickRunner.Run(paths, opts);
        }

        Mutex? mutex = null;
        // Real double-click path is single-instance. --mainform-e2e skips the mutex
        // so isolation scenarios can open a window without fighting a leftover test.
        if (!opts.MainFormE2E && !TryAcquireSingleInstance(out mutex))
        {
            var woke = TrySignalWakeExisting();
            var activated = TryActivateExistingWindow();
            if (woke || activated)
            {
                LogSingleInstance("second-instance: wake=" + woke + " activated=" + activated);
            }
            else
            {
                LogSingleInstance("second-instance: no existing window; showing notice");
                UiTheme.ShowDarkMessage(null, AppI18n.T("云桥台已经在运行", "ClaudeBridge is already running"),
                    AppI18n.T(
                        "云桥台已经在运行（可能在系统托盘）。请双击托盘图标或右键「显示桌面管家」，不必再启动一次。\n\n这次不会重复启动本机服务，也不会连接或修改 VPS。",
                        "ClaudeBridge is already running (possibly in the system tray). Double-click the tray icon or choose Show Desktop Hub — no need to start again.\n\nThis will not restart local services or touch the VPS."),
                    MessageBoxButtons.OK);
            }
            return 0;
        }

        try
        {
            LogSingleInstance("primary: starting MainForm pid=" + Environment.ProcessId);
            Application.Run(new MainForm(paths, opts));
            LogSingleInstance("primary: Application.Run returned pid=" + Environment.ProcessId);
            if (opts.MainFormE2E)
                return MainForm.LastE2EExitCode;
            return 0;
        }
        catch (Exception ex)
        {
            UiTheme.ShowDarkMessage(null, AppI18n.T("启动失败", "Startup failed"),
                AppI18n.T("云桥台启动失败：\n", "ClaudeBridge failed to start:\n") + ex.Message +
                AppI18n.T("\n\n不会静默联网安装依赖。请查看 winapp/README.md。",
                    "\n\nDependencies will not be installed silently. See winapp/README.md."),
                MessageBoxButtons.OK);
            return 1;
        }
        finally
        {
            try { mutex?.ReleaseMutex(); } catch { }
            try { mutex?.Dispose(); } catch { }
        }
    }

    static bool TryAcquireSingleInstance(out Mutex? mutex)
    {
        mutex = new Mutex(initiallyOwned: false, name: SingleInstanceMutexName);
        try
        {
            if (mutex.WaitOne(0, false))
                return true;
        }
        catch (AbandonedMutexException)
        {
            return true;
        }
        try { mutex.Dispose(); } catch { }
        mutex = null;
        return false;
    }

    static bool TrySignalWakeExisting()
    {
        try
        {
            using var wake = EventWaitHandle.OpenExisting(WakeEventName);
            wake.Set();
            // Give the primary instance enough time (wake timer = 150ms) to run ShowFromTray before EnumWindows.
            Thread.Sleep(350);
            return true;
        }
        catch
        {
            return false;
        }
    }

    static bool TryActivateExistingWindow()
    {
        var myPid = Environment.ProcessId;
        foreach (var name in new[] { "ClaudeBridge", "TAKT-Windows-layout", "TAKT-Windows" })
        {
            foreach (var p in Process.GetProcessesByName(name))
            {
                try
                {
                    if (p.Id == myPid) continue;
                    // Prefer MainWindowHandle; when hidden in tray it is often Zero — EnumWindows by PID.
                    var h = p.MainWindowHandle;
                    if (h == IntPtr.Zero)
                        h = FindTopLevelWindowForProcess(p.Id);
                    if (h == IntPtr.Zero) continue;
                    ShowWindow(h, 9); // SW_RESTORE
                    ShowWindow(h, 5); // SW_SHOW
                    SetForegroundWindow(h);
                    LogSingleInstance("second-instance: activated hwnd=0x" + h.ToInt64().ToString("X") + " pid=" + p.Id + " name=" + name);
                    return true;
                }
                catch { }
                finally { p.Dispose(); }
            }
        }
        return false;
    }

    static IntPtr FindTopLevelWindowForProcess(int pid)
    {
        IntPtr found = IntPtr.Zero;
        EnumWindows((hWnd, _) =>
        {
            GetWindowThreadProcessId(hWnd, out uint wpid);
            if ((int)wpid != pid) return true;
            if (!IsWindow(hWnd)) return true;
            // Skip owned/tool windows; keep the first top-level form for this process.
            if (GetWindow(hWnd, 4) != IntPtr.Zero) return true; // GW_OWNER
            var len = GetWindowTextLength(hWnd);
            if (len <= 0 && !IsWindowVisible(hWnd)) return true;
            found = hWnd;
            return false;
        }, IntPtr.Zero);
        return found;
    }

    internal static void LogSingleInstance(string detail)
    {
        try
        {
            var home = Environment.GetEnvironmentVariable("TAKT_HOME");
            if (string.IsNullOrWhiteSpace(home))
                home = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".takt-ai");
            var dir = Path.Combine(home, "run");
            Directory.CreateDirectory(dir);
            File.AppendAllText(Path.Combine(dir, "single-instance.log"),
                DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + " " + detail + Environment.NewLine,
                Encoding.UTF8);
        }
        catch { }
    }

    [DllImport("user32.dll")]
    static extern bool SetForegroundWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

    [DllImport("user32.dll")]
    static extern bool IsIconic(IntPtr hWnd);

    [DllImport("user32.dll")]
    static extern bool IsWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    static extern bool IsWindowVisible(IntPtr hWnd);

    [DllImport("user32.dll")]
    static extern IntPtr GetWindow(IntPtr hWnd, uint uCmd);

    [DllImport("user32.dll")]
    static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

    [DllImport("user32.dll")]
    static extern int GetWindowTextLength(IntPtr hWnd);

    delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [DllImport("user32.dll")]
    static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
}
sealed class CliOptions
{
    public bool SelfCheck { get; init; }
    public string? SelfCheckOut { get; init; }
    public bool NoBrowserFallback { get; init; }
    /// <summary>Default false: closing the window stops workbench/MCP. Use --keep-services to leave them running.</summary>
    public bool KeepServicesOnExit { get; init; } = false;
    public bool GuiVerify { get; init; }
    public string? GuiVerifyOutDir { get; init; }
    public bool CompatProbe { get; init; }
    public bool UpgradeClickTest { get; init; }
    public bool MainFormE2E { get; init; }
    public string? E2EScenario { get; init; }
    public static CliOptions Parse(string[] args)
    {
        bool selfCheck = false;
        string? selfOut = null;
        bool noFallback = false;
        // Closing the desktop shell must stop Node services by default (user request).
        bool keep = false;
        bool keepExplicit = false;
        bool guiVerify = false;
        string? guiOut = null;
        bool compatProbe = false;
        bool upgradeClick = false;
        bool mainFormE2E = false;
        string? e2eScenario = null;
        for (int i = 0; i < args.Length; i++)
        {
            var a = args[i];
            if (a.Equals("--self-check", StringComparison.OrdinalIgnoreCase) ||
                a.Equals("-SelfCheck", StringComparison.OrdinalIgnoreCase))
                selfCheck = true;
            else if ((a.Equals("--out", StringComparison.OrdinalIgnoreCase) ||
                      a.Equals("-SelfCheckOut", StringComparison.OrdinalIgnoreCase)) && i + 1 < args.Length)
                selfOut = args[++i];
            else if (a.Equals("--no-browser-fallback", StringComparison.OrdinalIgnoreCase))
                noFallback = true;
            else if (a.Equals("--stop-on-exit", StringComparison.OrdinalIgnoreCase))
            {
                keep = false;
                keepExplicit = true;
            }
            else if (a.Equals("--keep-services", StringComparison.OrdinalIgnoreCase) ||
                     a.Equals("--keep-services-on-exit", StringComparison.OrdinalIgnoreCase))
            {
                keep = true;
                keepExplicit = true;
            }
            else if (a.Equals("--gui-verify", StringComparison.OrdinalIgnoreCase))
                guiVerify = true;
            else if ((a.Equals("--gui-verify-out", StringComparison.OrdinalIgnoreCase) ||
                      a.Equals("--e2e-out", StringComparison.OrdinalIgnoreCase)) && i + 1 < args.Length)
                guiOut = args[++i];
            else if (a.Equals("--compat-probe", StringComparison.OrdinalIgnoreCase))
                compatProbe = true;
            else if (a.Equals("--upgrade-click-test", StringComparison.OrdinalIgnoreCase))
                upgradeClick = true;
            else if (a.Equals("--mainform-e2e", StringComparison.OrdinalIgnoreCase))
                mainFormE2E = true;
            else if (a.Equals("--e2e-scenario", StringComparison.OrdinalIgnoreCase) && i + 1 < args.Length)
                e2eScenario = args[++i];
        }
        // Automated E2E against a shared home should not tear down the user's services
        // unless the caller explicitly asked for stop-on-exit.
        if (mainFormE2E && !keepExplicit)
            keep = true;
        return new CliOptions
        {
            SelfCheck = selfCheck,
            SelfCheckOut = selfOut,
            NoBrowserFallback = noFallback,
            KeepServicesOnExit = keep,
            GuiVerify = guiVerify,
            GuiVerifyOutDir = guiOut,
            CompatProbe = compatProbe,
            UpgradeClickTest = upgradeClick,
            MainFormE2E = mainFormE2E,
            E2EScenario = e2eScenario
        };
    }
}
