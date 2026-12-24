using System.Linq;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing.Drawing2D;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;
namespace ClaudeBridge;
sealed partial class MainForm : Form
{
    public static int LastE2EExitCode { get; private set; } = 0;
    readonly AppPaths _paths;
    readonly CliOptions _opts;
    readonly ServiceManager _svc;
    readonly WebView2 _web = new() { Dock = DockStyle.Fill };
    readonly Label _status = new();
    readonly TextBox _urlBox = new() { ReadOnly = true };
    readonly Panel _sidebar = new() { Name = "taktSidebar" };
    readonly Panel _navSteps = new();
    readonly Panel _navSystem = new();
    readonly List<Button> _navButtons = new();
    readonly ContextMenuStrip _moreMenu = new();
    readonly Panel _overlay = new();
    readonly Label _overlayText = new();
    readonly Label _overlayTitle = new();
    readonly Label _overlayFail = new();
    readonly Button _overlayBtn = new();
    readonly System.Windows.Forms.Timer _poll = new() { Interval = 3000 };
    TableLayoutPanel? _sidebarRoot;
    Control? _stepsHead;
    Control? _stepsGap;
    Label? _featHead;
    Label? _brandTag;
    const int SidebarWidth = 206;
    bool _setupMode = true;
    int _pendingUpdatesCount;
    long _lastUpdatesProbeTick;
    string _notifiedAppVersion = "";
    bool _balloonActionAppUpdate;
    bool _webviewReady;
    Task? _webviewInitTask;
    CoreWebView2Environment? _webviewEnv;
    bool _webviewHandlersWired;
    bool _httpReady;
    bool _httpChecked;
    int _httpFailStreak;
    ServiceManager.CompatProbeResult? _compatProbeCache;
    DateTime _compatProbeAt;
    bool _firstPaintCaptured;
    bool _firstPaintPortUp;
    bool _firstPaintOverlayVisible;
    long _firstPaintUiMs;
    bool _showingUpgradePage;
    bool _upgradeBusy;
    bool _autoStarting;
    bool _wizardBusy;
    string _wizardBusyLabel = "";
    string _upgradeChoice = "";
    string _lastNote = "";
    string _lastFailUi = "";
    Color _statusAccent = UiTheme.Muted;
    Icon? _appIcon;
    Icon? _appIconBig;
    Icon? _appIconSmall;
    Icon? _trayIcon;
    Bitmap? _brandMarkBmp;
    NotifyIcon? _tray;
    ContextMenuStrip? _trayMenu;
    EventWaitHandle? _wakeEvent;
    Thread? _wakeThread;
    volatile bool _wakeStop;
    int _wakeRequested;
    System.Windows.Forms.Timer? _wakePollTimer;
    SynchronizationContext? _uiSync;
    bool _shownOnce;
    bool _restoringFromTray;
    bool _forceExit;
    bool _trayBalloonShownThisRun;
    Button? _localeBtn;
    Label? _brandName;
    ToolStripMenuItem? _miTrayOpen;
    ToolStripMenuItem? _miTrayFriday;
    ToolStripMenuItem? _miTrayShow;
    ToolStripMenuItem? _miTrayExit;
    readonly Stopwatch _uptime = Stopwatch.StartNew();
    int _lastCloudCliPort = 3001;
    TrayPopupForm? _trayPopup;
    public MainForm(AppPaths paths, CliOptions opts)
    {
        _paths = paths;
        _opts = opts;
        _svc = new ServiceManager(paths);
        AppI18n.ReloadFromDisk();
        _appIcon = AppIcon.LoadFormIcon();
        _appIconBig = AppIcon.LoadBigIcon();
        _appIconSmall = AppIcon.LoadSmallIcon();
        _trayIcon = AppIcon.LoadTrayIcon();
        Text = AppBrand.Caption;
        Width = 1280;
        Height = 820;
        StartPosition = FormStartPosition.CenterScreen;
        Font = new Font("Microsoft YaHei UI", 9F);
        MinimumSize = new Size(900, 600);
        ShowInTaskbar = true;
        Icon = _appIcon;
        if (_opts.StartMinimized && !_opts.MainFormE2E && !_opts.GuiVerify)
        {
            WindowState = FormWindowState.Minimized;
            Opacity = 0;
        }
        UiTheme.ApplyDarkForm(this);
        var caption = UiTheme.AttachDarkCaption(this);
        HandleCreated += (_, _) =>
        {
            UiTheme.TryImmersiveDarkMode(this);
            AppIcon.ApplyToWindow(this, _appIconBig, _appIconSmall);
        };
        Shown += (_, _) =>
        {
            _shownOnce = true;
            _uiSync = SynchronizationContext.Current ?? _uiSync;
            AppIcon.ApplyToWindow(this, _appIconBig, _appIconSmall);
            Program.LogSingleInstance($"mainform: Shown hwnd=0x{Handle.ToInt64():X} vis={Visible} state={WindowState} bounds={Bounds}");
        };
        VisibleChanged += (_, _) =>
        {
            Program.LogSingleInstance($"mainform: VisibleChanged vis={Visible} state={WindowState} bounds={Bounds}");
        };
        _uiSync = SynchronizationContext.Current;
        InitTrayAndWake();
        // Minimize button → system tray (with guards against restore/close races).
        Resize += (_, _) =>
        {
            if (_opts.MainFormE2E || _opts.GuiVerify || !_shownOnce || _restoringFromTray || _forceExit) return;
            if (WindowState == FormWindowState.Minimized)
                HideToTray();
        };
        _web.DefaultBackgroundColor = Color.FromArgb(31, 31, 31);
        _status.Name = "taktStatusBar";
        _status.AutoSize = false;
        _status.Dock = DockStyle.Fill;
        _status.Text = "状态：初始化…";
        _status.TextAlign = ContentAlignment.MiddleLeft;
        _status.AutoEllipsis = true;
        _status.Padding = new Padding(22, 0, 16, 0);
        _status.BackColor = UiTheme.Caption;
        _status.ForeColor = UiTheme.Muted;
        _status.BorderStyle = BorderStyle.None;
        _status.Font = new Font("Microsoft YaHei UI", 8.25F);
        _status.Paint += (_, e) =>
        {
            e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
            using var brush = new SolidBrush(_statusAccent);
            var y = Math.Max(4, (_status.Height - 7) / 2);
            e.Graphics.FillEllipse(brush, 10, y, 7, 7);
        };
        _urlBox.Dock = DockStyle.Top;
        _urlBox.Visible = false;
        _urlBox.Height = 0;
        BuildSidebar();
        BuildOfflineOverlay();
        var host = new Panel { Name = "taktContent", Dock = DockStyle.Fill, BackColor = UiTheme.Bg, Margin = Padding.Empty, Padding = new Padding(1, 0, 0, 0) };
        // Left hairline separates content from sidebar
        var contentEdge = new Panel { Dock = DockStyle.Left, Width = 1, BackColor = UiTheme.Line };
        host.Controls.Add(_overlay);
        host.Controls.Add(_web);
        host.Controls.Add(contentEdge);

        // Keep a zero-size footer marker for layout E2E / future tips; do not steal vertical space.
        var hint = new Label
        {
            Name = "taktFooter",
            Dock = DockStyle.Fill,
            Margin = Padding.Empty,
            Height = 0,
            Visible = false,
            Text = "关闭窗口会停止本机 workbench/MCP（可用 --keep-services 保留）。说明已收入左侧「更多」。",
            BackColor = UiTheme.Panel,
            ForeColor = UiTheme.Muted,
            Padding = Padding.Empty,
            TextAlign = ContentAlignment.MiddleLeft
        };
        // caption | body(sidebar + content) | status | footer — no overlap
        Controls.Remove(caption);
        caption.Dock = DockStyle.Fill;
        caption.Margin = Padding.Empty;
        var body = new TableLayoutPanel
        {
            Name = "taktBody", Dock = DockStyle.Fill, ColumnCount = 2, RowCount = 1,
            Margin = Padding.Empty, Padding = Padding.Empty, BackColor = UiTheme.Line
        };
        body.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, SidebarWidth));
        body.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
        body.RowStyles.Add(new RowStyle(SizeType.Percent, 100));
        body.Controls.Add(_sidebar, 0, 0);
        body.Controls.Add(host, 1, 0);
        var shell = new TableLayoutPanel
        {
            Name = "taktShell", Dock = DockStyle.Fill, ColumnCount = 1, RowCount = 4,
            Margin = Padding.Empty, Padding = Padding.Empty, BackColor = UiTheme.Line
        };
        shell.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
        shell.RowStyles.Add(new RowStyle(SizeType.Absolute, UiTheme.CaptionHeight));
        shell.RowStyles.Add(new RowStyle(SizeType.Percent, 100));
        shell.RowStyles.Add(new RowStyle(SizeType.Absolute, 26)); // full-width slim status bar
        shell.RowStyles.Add(new RowStyle(SizeType.Absolute, 0));
        var statusWrap = new Panel { Name = "taktStatusWrap", Dock = DockStyle.Fill, BackColor = UiTheme.Caption, Padding = new Padding(0, 1, 0, 0) };
        var statusTopLine = new Panel { Dock = DockStyle.Top, Height = 1, BackColor = UiTheme.Line };
        statusWrap.Controls.Add(_status);
        statusWrap.Controls.Add(statusTopLine);
        shell.Controls.Add(caption, 0, 0);
        shell.Controls.Add(body, 0, 1);
        shell.Controls.Add(statusWrap, 0, 2);
        shell.Controls.Add(hint, 0, 3);
        Controls.Add(shell);
        _poll.Tick += (_, _) => { try { RefreshStatus(); } catch { } };
        Shown += async (_, _) =>
        {
            if (_opts.StartMinimized && !_opts.MainFormE2E && !_opts.GuiVerify)
            {
                _trayBalloonShownThisRun = true;
                HideToTray();
                Opacity = 1;
            }
            _poll.Start();
            await Safe(InitAsync);
            if (_opts.MainFormE2E)
            {
                if (!_webviewReady || IsDisposed)
                {
                    LastE2EExitCode = 3;
                    try { Close(); } catch { }
                    return;
                }
                await Safe(async () =>
                {
                    LastE2EExitCode = await RunMainFormE2EAsync();
                    Close();
                });
            }
        };
        var stoppedOnClose = false;
        FormClosing += (_, e) =>
        {
            // Close button: ask / tray / exit (tray menu & TrayPopup set _forceExit to skip the prompt).
            if (!_forceExit && !_opts.MainFormE2E && !_opts.GuiVerify && e.CloseReason == CloseReason.UserClosing)
            {
                AppI18n.ReloadFromDisk();
                var closeAction = AppI18n.ReadCloseAction();
                if (closeAction == "tray")
                {
                    e.Cancel = true;
                    HideToTray();
                    return;
                }
                if (closeAction != "exit")
                {
                    e.Cancel = true;
                    var (choice, remember) = UiTheme.ShowCloseActionDialog(this);
                    if (choice == DialogResult.Yes)
                    {
                        if (remember) AppI18n.PersistCloseAction("tray");
                        HideToTray();
                    }
                    else if (choice == DialogResult.No)
                    {
                        if (remember) AppI18n.PersistCloseAction("exit");
                        _forceExit = true;
                        BeginInvoke(new Action(() =>
                        {
                            try { Close(); } catch { }
                        }));
                    }
                    return;
                }
            }
            if (_wizardBusy && !(_opts.MainFormE2E) && !_forceExit)
            {
                var ask = UiTheme.ShowDarkMessage(
                    this,
                    "关闭窗口",
                    "向导仍在进行：" + (string.IsNullOrWhiteSpace(_wizardBusyLabel) ? "请稍候" : _wizardBusyLabel)
                    + "。\n\n关闭窗口会停止本机 workbench/MCP 后台服务。确定关闭？",
                    MessageBoxButtons.YesNo);
                if (ask != DialogResult.Yes)
                {
                    e.Cancel = true;
                    return;
                }
            }
            _poll.Stop();
            StopWakeListener();
            try
            {
                if (_trayPopup != null)
                {
                    _trayPopup.Close();
                    _trayPopup.Dispose();
                    _trayPopup = null;
                }
            }
            catch { }
            try
            {
                if (_tray != null)
                {
                    _tray.Visible = false;
                    _tray.Dispose();
                    _tray = null;
                }
            }
            catch { }
            try { _trayMenu?.Dispose(); } catch { }
            _trayMenu = null;
            if (!_opts.KeepServicesOnExit && !stoppedOnClose)
            {
                try { _svc.StopServices(); stoppedOnClose = true; } catch { }
            }
        };
        FormClosed += (_, _) =>
        {
            try { _trayIcon?.Dispose(); } catch { }
            try { _appIconSmall?.Dispose(); } catch { }
            try { _appIconBig?.Dispose(); } catch { }
            try { _appIcon?.Dispose(); } catch { }
            try { _brandMarkBmp?.Dispose(); } catch { }
            _trayIcon = null;
            _appIconSmall = null;
            _appIconBig = null;
            _appIcon = null;
            _brandMarkBmp = null;
            // If FormClosing was cancelled earlier or stop failed, try once more.
            if (_opts.KeepServicesOnExit || stoppedOnClose) return;
            try { _svc.StopServices(); } catch { }
        };
    }

    void InitTrayAndWake()
    {
        if (_opts.MainFormE2E || _opts.GuiVerify) return;
        try
        {
            _trayMenu = new ContextMenuStrip();
            _trayMenu.BackColor = UiTheme.Card;
            _trayMenu.ForeColor = UiTheme.Text;
            _trayMenu.Renderer = new ToolStripProfessionalRenderer(new DarkColorTable());
            _miTrayOpen = new ToolStripMenuItem();
            _miTrayOpen.Click += (_, _) => _ = Safe(OpenWorkbenchInBrowserAsync);
            _miTrayFriday = new ToolStripMenuItem();
            _miTrayFriday.Click += (_, _) => _ = Safe(OpenFridayWorkbenchAsync);
            _miTrayShow = new ToolStripMenuItem();
            _miTrayShow.Click += (_, _) => ShowFromTray();
            _miTrayExit = new ToolStripMenuItem();
            _miTrayExit.Click += (_, _) =>
            {
                _forceExit = true;
                try { Close(); } catch { }
            };
            _trayMenu.Items.Add(_miTrayOpen);
            _trayMenu.Items.Add(_miTrayFriday);
            _trayMenu.Items.Add(_miTrayShow);
            _trayMenu.Items.Add(new ToolStripSeparator());
            _trayMenu.Items.Add(_miTrayExit);

            _tray = new NotifyIcon
            {
                Text = AppBrand.Caption,
                Icon = _trayIcon ?? _appIcon ?? SystemIcons.Application,
                Visible = true,
                ContextMenuStrip = _trayMenu
            };
            ApplyTrayLocale();
            _tray.MouseUp += (_, e) =>
            {
                if (e.Button == MouseButtons.Left)
                    BeginInvoke(new Action(ShowTrayPopup));
            };
            _tray.DoubleClick += (_, _) => ShowFromTray();
            _tray.BalloonTipClicked += (_, _) =>
            {
                if (!_balloonActionAppUpdate) return;
                _balloonActionAppUpdate = false;
                try
                {
                    BeginInvoke(new Action(() =>
                    {
                        ShowFromTray();
                        if (!WizardBusyBlocks(NavLabel("updates")))
                            _ = Safe(() => OpenAppPageAsync("/updates.html"));
                    }));
                }
                catch { }
            };
        }
        catch
        {
            // Tray is best-effort; shell still works without it.
        }

        try
        {
            _wakePollTimer = new System.Windows.Forms.Timer { Interval = 150 };
            _wakePollTimer.Tick += (_, _) =>
            {
                if (Interlocked.Exchange(ref _wakeRequested, 0) == 1)
                    ShowFromTray();
            };
            _wakePollTimer.Start();

            _wakeEvent = new EventWaitHandle(false, EventResetMode.AutoReset, Program.WakeEventName);
            _wakeStop = false;
            _wakeThread = new Thread(() =>
            {
                while (!_wakeStop)
                {
                    try
                    {
                        if (_wakeEvent == null) break;
                        if (!_wakeEvent.WaitOne(500)) continue;
                        if (_wakeStop) break;
                        Interlocked.Exchange(ref _wakeRequested, 1);
                        try
                        {
                            var ctx = _uiSync;
                            if (ctx != null) ctx.Post(_ =>
                            {
                                if (Interlocked.Exchange(ref _wakeRequested, 0) == 1)
                                    ShowFromTray();
                            }, null);
                            else if (IsHandleCreated) BeginInvoke(new Action(() =>
                            {
                                if (Interlocked.Exchange(ref _wakeRequested, 0) == 1)
                                    ShowFromTray();
                            }));
                        }
                        catch { }
                    }
                    catch { break; }
                }
            })
            {
                IsBackground = true,
                Name = "takt-wake"
            };
            _wakeThread.Start();
        }
        catch { }
    }

    void StopWakeListener()
    {
        _wakeStop = true;
        try { _wakePollTimer?.Stop(); _wakePollTimer?.Dispose(); } catch { }
        _wakePollTimer = null;
        try { _wakeEvent?.Set(); } catch { }
        try { _wakeEvent?.Dispose(); } catch { }
        _wakeEvent = null;
    }

    void ShowTrayPopup()
    {
        if (_opts.MainFormE2E || _opts.GuiVerify) return;
        try
        {
            if (_trayPopup == null || _trayPopup.IsDisposed)
            {
                _trayPopup = new TrayPopupForm(
                    onShowMain: ShowFromTray,
                    onExit: () =>
                    {
                        _forceExit = true;
                        try { Close(); } catch { }
                    });
            }
            if (_trayPopup.Visible)
            {
                _trayPopup.Hide();
                return;
            }
            if (Environment.TickCount64 - _trayPopup.LastDeactivatedTick < 220)
                return;
            var up = ServiceManager.PortListening(_svc.UiPort);
            var (projCount, dirCount) = CountConfiguredDirs();
            _trayPopup.ShowNearCursor(up, _svc.UiPort, _lastCloudCliPort, dirCount, _uptime.Elapsed, projCount);
        }
        catch { }
    }

    (int Projects, int Dirs) CountConfiguredDirs()
    {
        try
        {
            var prefsPath = Path.Combine(_svc.TaktHome, "ui-prefs.json");
            if (!File.Exists(prefsPath)) return (1, 1);
            using var doc = System.Text.Json.JsonDocument.Parse(File.ReadAllText(prefsPath));
            if (doc.RootElement.TryGetProperty("projects", out var projs) &&
                projs.ValueKind == System.Text.Json.JsonValueKind.Array &&
                projs.GetArrayLength() > 0)
            {
                int dirTotal = 0;
                foreach (var p in projs.EnumerateArray())
                {
                    dirTotal += 1;
                    if (p.TryGetProperty("subDirs", out var subs) && subs.ValueKind == System.Text.Json.JsonValueKind.Array)
                        dirTotal += subs.GetArrayLength();
                }
                return (projs.GetArrayLength(), Math.Max(1, dirTotal));
            }
            if (doc.RootElement.TryGetProperty("extraDirs", out var extra) &&
                extra.ValueKind == System.Text.Json.JsonValueKind.Array)
            {
                return (1, 1 + extra.GetArrayLength());
            }
        }
        catch { }
        return (1, 1);
    }

    void HideToTray()
    {
        if (_opts.MainFormE2E || _opts.GuiVerify || _restoringFromTray) return;
        try
        {
            // Never toggle ShowInTaskbar on a WebView2 host Form: toggling ShowInTaskbar calls
            // RecreateHandle() and breaks the HWND/WebView2 parent. Hide() already removes it from taskbar.
            if (_tray == null)
            {
                // No tray icon to restore from: never hide, fall back to a taskbar minimize.
                if (WindowState != FormWindowState.Minimized)
                    WindowState = FormWindowState.Minimized;
                return;
            }
            // Hide first so un-minimizing below does not flash the window back on screen.
            Hide();
            if (WindowState == FormWindowState.Minimized)
                WindowState = FormWindowState.Normal;
            if (_tray != null)
            {
                _tray.Visible = true;
                // Once per process: explain retreat-to-tray so users don't think the window crashed.
                if (!_trayBalloonShownThisRun)
                {
                    _trayBalloonShownThisRun = true;
                    try
                    {
                        _tray.ShowBalloonTip(
                            4000,
                            AppI18n.T("云桥台已在后台守护运行", "ClaudeBridge is watching in the tray"),
                            AppI18n.T(
                                "工作台已在系统浏览器打开，桌面管家已为你收进右下角托盘（保持 VPS 隧道不断开）。双击此图标可随时唤出改设置、监测或急救。",
                                "Workbench opened in your browser. The desktop hub is in the tray so the VPS tunnel stays up. Double-click to reopen settings, monitor, or rescue."),
                            ToolTipIcon.Info);
                    }
                    catch { }
                }
            }
        }
        catch { }
    }

    void ShowFromTray()
    {
        if (_restoringFromTray) return;
        _restoringFromTray = true;
        try
        {
            if (IsDisposed) return;
            Program.LogSingleInstance($"mainform: ShowFromTray start vis={Visible} state={WindowState} bounds={Bounds}");
            if (WindowState == FormWindowState.Minimized)
                WindowState = FormWindowState.Normal;
            if (Opacity < 1.0) Opacity = 1.0;
            if (!Visible) Show();
            if (WindowState == FormWindowState.Minimized)
                WindowState = FormWindowState.Normal;
            // Guard against Windows saving (-32000, -32000) coordinates when previously minimized.
            if (Left < -10000 || Top < -10000 || Width < 400 || Height < 300)
            {
                var wa = Screen.PrimaryScreen?.WorkingArea ?? new Rectangle(0, 0, 1280, 800);
                Width = Math.Max(Width, 1080);
                Height = Math.Max(Height, 720);
                Location = new Point(
                    wa.Left + Math.Max(0, (wa.Width - Width) / 2),
                    wa.Top + Math.Max(0, (wa.Height - Height) / 2));
            }
            try
            {
                if (WindowState == FormWindowState.Minimized || IsIconic(Handle))
                    ShowWindow(Handle, 9); // SW_RESTORE only when minimized
                else
                    ShowWindow(Handle, 5); // SW_SHOW — preserve maximized
            }
            catch { }
            TopMost = true;
            TopMost = false;
            Activate();
            BringToFront();
            try { SetForegroundWindow(Handle); } catch { }
            // Brief UI pulse so Windows finishes composing after Hide→Show without flipping ShowInTaskbar.
            var wake = new System.Windows.Forms.Timer { Interval = 150 };
            wake.Tick += (_, _) =>
            {
                wake.Stop();
                wake.Dispose();
                try
                {
                    if (IsDisposed || _forceExit) return;
                    if (WindowState == FormWindowState.Minimized)
                        WindowState = FormWindowState.Normal;
                    Activate();
                    BringToFront();
                    try { SetForegroundWindow(Handle); } catch { }
                }
                catch { }
            };
            wake.Start();
            Program.LogSingleInstance($"mainform: ShowFromTray done hwnd=0x{Handle.ToInt64():X} vis={Visible} state={WindowState} bounds={Bounds}");
        }
        catch { }
        finally
        {
            _restoringFromTray = false;
        }
    }
    bool WizardBusyBlocks(string action)
    {
        if (!_wizardBusy) return false;
        var label = string.IsNullOrWhiteSpace(_wizardBusyLabel) ? "请稍候" : _wizardBusyLabel;
        _lastNote = "向导正在进行（" + label + "），暂不执行「" + action + "」，以免打断当前步骤。";
        RefreshStatus();
        return true;
    }
    void BuildOfflineOverlay()
    {
        _overlay.Dock = DockStyle.Fill;
        _overlay.BackColor = UiTheme.Bg;
        _overlay.Visible = false;
        _overlay.AutoScroll = true;
        _overlay.Padding = new Padding(40, 36, 40, 28);
        typeof(Panel).GetProperty("DoubleBuffered", System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.NonPublic)
            ?.SetValue(_overlay, true);
        _overlay.Paint += (_, e) =>
        {
            e.Graphics.Clear(UiTheme.Bg);
        };

        var stack = new TableLayoutPanel
        {
            Name = "taktOverlayStack",
            Dock = DockStyle.Top,
            AutoSize = true,
            AutoSizeMode = AutoSizeMode.GrowAndShrink,
            ColumnCount = 1,
            RowCount = 5,
            Margin = Padding.Empty,
            Padding = Padding.Empty,
            BackColor = Color.Transparent
        };
        stack.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
        for (var i = 0; i < 5; i++)
            stack.RowStyles.Add(new RowStyle(SizeType.AutoSize));

        var kicker = new Label
        {
            Text = AppBrand.OverlayKicker,
            Dock = DockStyle.Top,
            AutoSize = true,
            Padding = new Padding(0, 0, 0, 10),
            Font = new Font("Microsoft YaHei UI", 9F),
            ForeColor = UiTheme.Muted,
            BackColor = Color.Transparent
        };

        _overlayTitle.Dock = DockStyle.Top;
        _overlayTitle.AutoSize = true;
        _overlayTitle.MaximumSize = new Size(720, 0);
        _overlayTitle.Padding = new Padding(0, 0, 0, 12);
        _overlayTitle.Font = new Font("Microsoft YaHei UI", 18F);
        _overlayTitle.ForeColor = UiTheme.Text;
        _overlayTitle.BackColor = Color.Transparent;
        _overlayTitle.Text = "本机服务还没启动";

        _overlayText.Dock = DockStyle.Top;
        _overlayText.AutoSize = true;
        _overlayText.MaximumSize = new Size(580, 0);
        _overlayText.Padding = new Padding(0, 0, 0, 18);
        _overlayText.ForeColor = UiTheme.Muted;
        _overlayText.BackColor = Color.Transparent;
        _overlayText.Font = new Font("Microsoft YaHei UI", 10.25F);
        _overlayText.Text =
            "请点下方「启动并开始使用」。\r\n" +
            AppI18n.T("只会在本机启动云桥台服务，不会连接或修改 VPS。\r\n",
                "Only starts ClaudeBridge services on this PC — never connects to or changes the VPS.\r\n") +
            "未配置时进入配置向导；已配置时会打开浏览器工作台，本窗口留下日常工具。";

        _overlayFail.Dock = DockStyle.Top;
        _overlayFail.AutoSize = true;
        _overlayFail.MaximumSize = new Size(720, 0);
        _overlayFail.Padding = new Padding(14, 12, 14, 12);
        _overlayFail.Margin = new Padding(0, 0, 0, 14);
        _overlayFail.ForeColor = UiTheme.Danger;
        _overlayFail.BackColor = UiTheme.DangerSoft;
        _overlayFail.Font = new Font("Microsoft YaHei UI", 9.5F);
        _overlayFail.Text = "";
        _overlayFail.Visible = false;

        var btnRow = new Panel { Dock = DockStyle.Top, Height = 52, BackColor = Color.Transparent };
        _overlayBtn.Text = "启动并开始使用";
        _overlayBtn.Width = 200;
        _overlayBtn.Height = 36;
        _overlayBtn.Location = new Point(0, 0);
        _overlayBtn.Anchor = AnchorStyles.Left | AnchorStyles.Top;
        UiTheme.StyleOverlay(_overlay, _overlayText, _overlayBtn);
        SoftRound(_overlayBtn, 4);
        _overlayBtn.Click += async (_, _) => await Safe(StartAndNavigateHomeAsync);
        btnRow.Controls.Add(_overlayBtn);

        stack.Controls.Add(kicker, 0, 0);
        stack.Controls.Add(_overlayTitle, 0, 1);
        stack.Controls.Add(_overlayText, 0, 2);
        stack.Controls.Add(_overlayFail, 0, 3);
        stack.Controls.Add(btnRow, 0, 4);
        _overlay.Controls.Add(stack);
    }

    void BuildSidebar()
    {
        _sidebar.Dock = DockStyle.Fill;
        _sidebar.BackColor = UiTheme.Panel;
        _sidebar.Padding = new Padding(0);
        _sidebar.Margin = Padding.Empty;

        // Upper: 配置步骤 only. Lower: independent features. No overlap / no content cover.
        var root = new TableLayoutPanel
        {
            Dock = DockStyle.Fill,
            ColumnCount = 1,
            RowCount = 7,
            Margin = Padding.Empty,
            Padding = new Padding(0, 0, 0, 8),
            BackColor = UiTheme.Panel
        };
        root.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
        root.RowStyles.Add(new RowStyle(SizeType.Absolute, 72));  // brand — crisp obsidian header
        root.RowStyles.Add(new RowStyle(SizeType.Absolute, 24));  // 配置 head
        root.RowStyles.Add(new RowStyle(SizeType.Absolute, 84));  // 配置 items (2)
        root.RowStyles.Add(new RowStyle(SizeType.Absolute, 14));  // divider
        root.RowStyles.Add(new RowStyle(SizeType.Absolute, 24));  // 功能 head
        root.RowStyles.Add(new RowStyle(SizeType.Percent, 100));  // 功能 items
        root.RowStyles.Add(new RowStyle(SizeType.Absolute, 36));  // locale toggle

        var brand = new Panel
        {
            Name = "taktBrand",
            Dock = DockStyle.Fill,
            Padding = new Padding(12, 10, 10, 8),
            BackColor = UiTheme.Panel,
            Margin = Padding.Empty
        };
        typeof(Panel).GetProperty("DoubleBuffered", System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.NonPublic)
            ?.SetValue(brand, true);
        brand.Paint += (_, e) =>
        {
            var g = e.Graphics;
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.Clear(UiTheme.Panel);
            using var div = new Pen(UiTheme.Line);
            g.DrawLine(div, 12, brand.Height - 1, Math.Max(12, brand.Width - 12), brand.Height - 1);
        };

        var brandInner = new TableLayoutPanel
        {
            Dock = DockStyle.Fill,
            ColumnCount = 2,
            RowCount = 2,
            Margin = Padding.Empty,
            Padding = new Padding(2, 2, 0, 2),
            BackColor = UiTheme.Panel
        };
        brandInner.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 36));
        brandInner.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
        brandInner.RowStyles.Add(new RowStyle(SizeType.Percent, 58));
        brandInner.RowStyles.Add(new RowStyle(SizeType.Percent, 42));

        var mark = new Panel
        {
            Dock = DockStyle.Fill,
            Margin = new Padding(0, 4, 8, 4),
            BackColor = UiTheme.Panel
        };
        _brandMarkBmp ??= AppIcon.LoadCaptionBitmap(64);
        mark.Paint += (_, e) =>
        {
            var g = e.Graphics;
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.InterpolationMode = InterpolationMode.HighQualityBicubic;
            g.PixelOffsetMode = PixelOffsetMode.HighQuality;
            var side = Math.Max(12, Math.Min(Math.Min(mark.Width - 2, mark.Height - 2), 30));
            var dx = Math.Max(0, (mark.Width - side) / 2);
            var dy = Math.Max(0, (mark.Height - side) / 2);
            var dest = new Rectangle(dx, dy, side, side);
            if (_brandMarkBmp != null)
            {
                g.DrawImage(_brandMarkBmp, dest);
                return;
            }
            // Fallback: minimal rounded placeholder (no text) if embedded icon fails to load.
            using var path = new GraphicsPath();
            var rr = 8;
            path.AddArc(dest.X, dest.Y, rr, rr, 180, 90);
            path.AddArc(dest.Right - rr, dest.Y, rr, rr, 270, 90);
            path.AddArc(dest.Right - rr, dest.Bottom - rr, rr, rr, 0, 90);
            path.AddArc(dest.X, dest.Bottom - rr, rr, rr, 90, 90);
            path.CloseFigure();
            using var bg = new SolidBrush(Color.FromArgb(48, UiTheme.Acc));
            g.FillPath(bg, path);
            using var ring = new Pen(Color.FromArgb(140, UiTheme.Acc), 1.1f);
            g.DrawPath(ring, path);
        };

        var brandName = new Label
        {
            Name = "taktBrandName",
            Text = AppI18n.IsEn ? AppBrand.NameEn : AppBrand.Name,
            Dock = DockStyle.Fill,
            Font = new Font("Microsoft YaHei UI", 12F, FontStyle.Bold),
            ForeColor = UiTheme.Text,
            BackColor = UiTheme.Panel,
            TextAlign = ContentAlignment.BottomLeft,
            AutoEllipsis = true,
            Padding = new Padding(0, 0, 4, 0)
        };
        var brandTag = new Label
        {
            Name = "taktBrandTag",
            Text = AppBrand.Tagline,
            Dock = DockStyle.Fill,
            Font = new Font("Microsoft YaHei UI", 7.75F),
            ForeColor = UiTheme.Muted,
            BackColor = UiTheme.Panel,
            TextAlign = ContentAlignment.TopLeft,
            AutoEllipsis = true,
            Padding = new Padding(0, 1, 4, 0)
        };
        brandInner.Controls.Add(mark, 0, 0);
        brandInner.SetRowSpan(mark, 2);
        brandInner.Controls.Add(brandName, 1, 0);
        brandInner.Controls.Add(brandTag, 1, 1);
        brand.Controls.Add(brandInner);

        _brandName = brandName;
        _brandTag = brandTag;
        _stepsHead = SectionLabel(AppI18n.T("配置步骤", "Setup"), UiTheme.Acc);
        _navSteps.Name = "taktNavConfig";
        _navSteps.Dock = DockStyle.Fill;
        _navSteps.AutoScroll = false;
        _navSteps.Padding = new Padding(8, 2, 8, 4);
        _navSteps.BackColor = UiTheme.Panel;
        var stepDefs = new (string Text, string Key, EventHandler Click)[]
        {
            (AppI18n.T("1. 开始", "1. Start"), "welcome", async (_, _) => { if (WizardBusyBlocks(AppI18n.T("开始", "Start"))) return; await Safe(OpenWelcomeAsync); }),
            (AppI18n.T("2. 配置向导", "2. Wizard"), "wizard", async (_, _) => { if (WizardBusyBlocks(AppI18n.T("配置向导", "Wizard"))) return; await Safe(OpenWizardAsync); }),
        };
        for (var i = stepDefs.Length - 1; i >= 0; i--)
        {
            var d = stepDefs[i];
            var b = NavBtn(d.Text, d.Key, d.Click, stepStyle: true);
            b.Dock = DockStyle.Top;
            b.Margin = new Padding(0, 0, 0, 2);
            _navSteps.Controls.Add(b);
        }

        _stepsGap = new Panel { Dock = DockStyle.Fill, BackColor = UiTheme.Panel, Padding = new Padding(12, 6, 12, 6) };
        _stepsGap.Paint += (_, e) =>
        {
            using var pen = new Pen(UiTheme.Line);
            var y = _stepsGap.Height / 2;
            e.Graphics.DrawLine(pen, 8, y, _stepsGap.Width - 8, y);
        };

        _featHead = SectionLabel(AppI18n.T("功能导航", "Navigate"), UiTheme.Muted);
        _navSystem.Name = "taktNavFeatures";
        _navSystem.Dock = DockStyle.Fill;
        _navSystem.AutoScroll = true;
        _navSystem.Padding = new Padding(8, 4, 8, 8);
        _navSystem.BackColor = UiTheme.Panel;
        // 9 single-purpose navigation items — no "刷新" button and no duplicate "启动工作台" CTA in sidebar.
        var featDefs = new (string Text, string Key, EventHandler Click)[]
        {
            (NavLabel("home"), "home", async (_, _) => { if (WizardBusyBlocks(NavLabel("home"))) return; await Safe(() => OpenAppPageAsync("/home.html")); }),
            (NavLabel("settings"), "settings", async (_, _) => { if (WizardBusyBlocks(NavLabel("settings"))) return; await Safe(() => OpenAppPageAsync("/settings.html")); }),
            (NavLabel("bridge"), "bridge", async (_, _) => { if (WizardBusyBlocks(NavLabel("bridge"))) return; await Safe(() => OpenAppPageAsync("/bridge.html")); }),
            (NavLabel("modules"), "modules", async (_, _) => { if (WizardBusyBlocks(NavLabel("modules"))) return; await Safe(() => OpenAppPageAsync("/modules")); }),
            (NavLabel("updates"), "updates", async (_, _) => { if (WizardBusyBlocks(NavLabel("updates"))) return; await Safe(() => OpenAppPageAsync("/updates.html")); }),
            (NavLabel("monitor"), "monitor", async (_, _) => { if (WizardBusyBlocks(NavLabel("monitor"))) return; await Safe(() => OpenAppPageAsync("/monitor.html")); }),
            (NavLabel("rescue"), "rescue", async (_, _) => { if (WizardBusyBlocks(NavLabel("rescue"))) return; await Safe(() => OpenAppPageAsync("/rescue.html")); }),
            (NavLabel("maintain"), "maintain", async (_, _) => { if (WizardBusyBlocks(NavLabel("maintain"))) return; await Safe(() => OpenAppPageAsync("/maintain.html")); }),
            (NavLabel("more"), "more", async (_, _) => { if (WizardBusyBlocks(NavLabel("more"))) return; await Safe(() => OpenAppPageAsync("/more.html")); }),
        };
        BuildMoreMenu();
        // Dock Top: add bottom-first so visual order matches featDefs top-to-bottom.
        for (var i = featDefs.Length - 1; i >= 0; i--)
        {
            var d = featDefs[i];
            var b = NavBtn(d.Text, d.Key, d.Click, stepStyle: false);
            b.Dock = DockStyle.Top;
            b.Margin = new Padding(0, 0, 0, 3);
            _navSystem.Controls.Add(b);
        }

        _localeBtn = new Button
        {
            Name = "taktLocaleToggle",
            Dock = DockStyle.Fill,
            FlatStyle = FlatStyle.Flat,
            BackColor = UiTheme.Panel,
            ForeColor = UiTheme.Muted,
            Font = new Font("Microsoft YaHei UI", 8.5F, FontStyle.Bold),
            Cursor = Cursors.Hand,
            TabStop = false,
            Margin = new Padding(10, 2, 10, 4),
            TextAlign = ContentAlignment.MiddleCenter,
        };
        _localeBtn.FlatAppearance.BorderSize = 1;
        _localeBtn.FlatAppearance.BorderColor = UiTheme.Line;
        _localeBtn.FlatAppearance.MouseOverBackColor = UiTheme.AccGlow;
        _localeBtn.Click += async (_, _) => await ToggleLocaleAsync();

        _sidebarRoot = root;
        root.Controls.Add(brand, 0, 0);
        root.Controls.Add(_stepsHead, 0, 1);
        root.Controls.Add(_navSteps, 0, 2);
        root.Controls.Add(_stepsGap, 0, 3);
        root.Controls.Add(_featHead, 0, 4);
        root.Controls.Add(_navSystem, 0, 5);
        root.Controls.Add(_localeBtn, 0, 6);
        _sidebar.Controls.Add(root);
        ApplyShellMode(setup: true);
        SetNavSelected("welcome");
        ApplyLocale();
    }

    static string NavLabel(string key) => key switch
    {
        "home" => AppI18n.T("概览", "Overview"),
        "settings" => AppI18n.T("目录与设置", "Paths and Settings"),
        "bridge" => AppI18n.T("本机工具", "Local Tools"),
        "modules" => AppI18n.T("模块", "Modules"),
        "updates" => AppI18n.T("更新", "Updates"),
        "monitor" => AppI18n.T("环境检测", "Monitor"),
        "rescue" => AppI18n.T("网络修复", "Network Fix"),
        "maintain" => AppI18n.T("远程维护", "Maintenance"),
        "more" => AppI18n.T("更多", "More"),
        "welcome" => AppI18n.T("1. 开始", "1. Start"),
        "wizard" => AppI18n.T("2. 配置向导", "2. Wizard"),
        _ => key
    };

    void ApplyTrayLocale()
    {
        if (_miTrayOpen != null) _miTrayOpen.Text = AppI18n.T("打开 CloudCLI 工作台", "Open CloudCLI Workbench");
        if (_miTrayFriday != null) _miTrayFriday.Text = AppI18n.TrayOpenFriday;
        if (_miTrayShow != null) _miTrayShow.Text = AppI18n.T("显示桌面管家", "Show Desktop Hub");
        if (_miTrayExit != null) _miTrayExit.Text = AppI18n.T("退出云桥台", "Exit ClaudeBridge");
        if (_tray != null) _tray.Text = AppI18n.T(AppBrand.Name + " · 桌面管家", AppBrand.NameEn + " · Desktop Hub");
    }

    void ApplyLocale()
    {
        Text = AppBrand.Caption;
        if (_brandName != null)
            _brandName.Text = AppI18n.IsEn ? AppBrand.NameEn : AppBrand.Name;
        if (_brandTag != null)
            _brandTag.Text = _setupMode
                ? AppI18n.T(AppBrand.Tagline, AppBrand.TaglineEn)
                : AppI18n.T(AppBrand.TaglineDaily, AppBrand.TaglineDailyEn);
        if (_stepsHead != null) _stepsHead.Text = AppI18n.T("配置步骤", "Setup");
        if (_featHead != null)
            _featHead.Text = _setupMode
                ? AppI18n.T("配置完成后可用", "Available after setup")
                : AppI18n.T("日常工具", "Daily tools");
        foreach (var b in _navButtons)
        {
            if (b.Tag is string key)
                b.Text = NavLabel(key);
        }
        if (_localeBtn != null)
            _localeBtn.Text = AppI18n.IsEn ? "中" : "EN";
        ApplyTrayLocale();
        try { _trayPopup?.ApplyLocale(); } catch { }
        try
        {
            var title = Controls.Find("taktCaptionTitle", true).OfType<Label>().FirstOrDefault();
            if (title != null) title.Text = AppBrand.Caption;
        }
        catch { }
    }

    async Task ToggleLocaleAsync()
    {
        var next = AppI18n.IsEn ? "zh-CN" : "en";
        AppI18n.PersistLocale(next);
        ApplyLocale();
        try
        {
            if (_svc.IsReady())
            {
                var st = _svc.ReadStatus();
                using var http = new System.Net.Http.HttpClient { Timeout = TimeSpan.FromSeconds(8) };
                using var content = new System.Net.Http.StringContent(
                    System.Text.Json.JsonSerializer.Serialize(new { locale = next }),
                    System.Text.Encoding.UTF8,
                    "application/json");
                await http.PostAsync(st.UiUrl.TrimEnd('/') + "/api/ui-prefs", content);
            }
        }
        catch { }
        try
        {
            if (_webviewReady && _web.CoreWebView2 != null)
            {
                var js = "(function(l){try{document.documentElement.lang=l;" +
                         "window.dispatchEvent(new CustomEvent('takt-locale',{detail:{locale:l}}));" +
                         "if(window.taktSetLocale)window.taktSetLocale(l);" +
                         "}catch(e){}})(" + System.Text.Json.JsonSerializer.Serialize(next) + ")";
                await _web.CoreWebView2.ExecuteScriptAsync(js);
            }
        }
        catch { }
    }

    /// <summary>Setup mode shows wizard steps; daily mode hides them and focuses daily navigation.</summary>
    void ApplyShellMode(bool setup)
    {
        _setupMode = setup;
        if (_stepsHead != null) _stepsHead.Visible = setup;
        _navSteps.Visible = setup;
        if (_stepsGap != null) _stepsGap.Visible = setup;
        if (_sidebarRoot != null && _sidebarRoot.RowStyles.Count >= 4)
        {
            _sidebarRoot.RowStyles[1].Height = setup ? 24 : 0;
            _sidebarRoot.RowStyles[2].Height = setup ? 84 : 0;
            _sidebarRoot.RowStyles[3].Height = setup ? 14 : 0;
        }
        if (_featHead != null)
            _featHead.Text = setup
                ? AppI18n.T("配置完成后可用", "Available after setup")
                : AppI18n.T("日常工具", "Daily tools");
        if (_brandTag != null)
            _brandTag.Text = setup
                ? AppI18n.T(AppBrand.Tagline, AppBrand.TaglineEn)
                : AppI18n.T(AppBrand.TaglineDaily, AppBrand.TaglineDailyEn);
    }

    async Task EnterDailyModeAsync(ServiceStatus? st = null, bool openBrowser = true)
    {
        st ??= _svc.ReadStatus();
        ApplyShellMode(setup: false);
        if (openBrowser && !_opts.MainFormE2E)
        {
            try { _ = Safe(OpenWorkbenchInBrowserAsync); }
            catch (Exception ex) { _lastNote = "打开工作台失败：" + ex.Message; }
        }
        await EnsureWebViewAsync();
        var companion = st.UiUrl.TrimEnd('/') + "/home.html";
        if (_webviewReady) await NavigateAsync(companion);
        else if (!_opts.MainFormE2E) Process.Start(new ProcessStartInfo(companion) { UseShellExecute = true });
        SetNavSelected("home");
        _lastNote = openBrowser ? "日常模式 · 工作台已在浏览器打开" : "日常模式 · 配置已收起";
        RefreshStatus(st);
    }

    void BuildMoreMenu()
    {
        _moreMenu.BackColor = UiTheme.Card;
        _moreMenu.ForeColor = UiTheme.Text;
        _moreMenu.Renderer = new ToolStripProfessionalRenderer(new DarkColorTable());
        void Add(string text, EventHandler onClick, bool enabled = true)
        {
            var mi = new ToolStripMenuItem(text) { Enabled = enabled };
            mi.Click += onClick;
            _moreMenu.Items.Add(mi);
        }
        Add("启动工作台（浏览器）", async (_, _) => { if (WizardBusyBlocks("启动工作台")) return; await Safe(OpenWorkbenchInBrowserAsync); });
        _moreMenu.Items.Add(new ToolStripSeparator());
        Add("重新配置（开始页）", async (_, _) => {
            if (WizardBusyBlocks("重新配置")) return;
            ApplyShellMode(setup: true);
            await Safe(OpenWelcomeAsync);
        });
        Add("打开配置向导", async (_, _) => {
            if (WizardBusyBlocks("配置向导")) return;
            ApplyShellMode(setup: true);
            await Safe(OpenWizardAsync);
        });
        Add("查看日志", (_, _) => ShowLogs());
        Add("停止本工具服务", async (_, _) => { if (WizardBusyBlocks("停止本工具服务")) return; await Safe(StopAsync); });
        _moreMenu.Items.Add(new ToolStripSeparator());
        Add("高级：用系统浏览器打开当前页", (_, _) => { if (WizardBusyBlocks("用系统浏览器打开")) return; OpenExternal(); });
        Add("关闭窗口会停止本机服务（可用 --keep-services 保留）", (_, _) => { }, enabled: false);
    }

    static Label SectionLabel(string text, Color accent) => new()
    {
        Text = text,
        Dock = DockStyle.Fill,
        Padding = new Padding(18, 6, 12, 0),
        Font = new Font("Microsoft YaHei UI", 8.5F, FontStyle.Bold),
        ForeColor = accent,
        BackColor = UiTheme.Panel,
        TextAlign = ContentAlignment.MiddleLeft
    };

    static void SoftRound(Control c, int radius)
    {
        void Apply()
        {
            if (c.Width <= 0 || c.Height <= 0) return;
            using var path = new GraphicsPath();
            var r = Math.Min(radius * 2, Math.Min(c.Width, c.Height));
            var rect = new Rectangle(0, 0, c.Width, c.Height);
            path.AddArc(rect.X, rect.Y, r, r, 180, 90);
            path.AddArc(rect.Right - r, rect.Y, r, r, 270, 90);
            path.AddArc(rect.Right - r, rect.Bottom - r, r, r, 0, 90);
            path.AddArc(rect.X, rect.Bottom - r, r, r, 90, 90);
            path.CloseFigure();
            c.Region = new Region(path);
        }
        c.Resize += (_, _) => Apply();
        Apply();
    }

    Button NavBtn(string text, string? navKey, EventHandler onClick, bool stepStyle)
    {
        var hovered = false;
        var b = new Button
        {
            Name = "nav_" + (navKey ?? text),
            Text = text,
            Tag = navKey,
            Height = 32,
            FlatStyle = FlatStyle.Flat,
            TextAlign = ContentAlignment.MiddleLeft,
            Padding = new Padding(12, 0, 8, 0),
            Font = new Font("Microsoft YaHei UI", 9.25F),
            ForeColor = stepStyle ? UiTheme.Text : Color.FromArgb(206, 206, 206),
            BackColor = UiTheme.Panel,
            Cursor = Cursors.Hand,
            TabStop = true
        };
        b.FlatAppearance.BorderSize = 0;
        b.FlatAppearance.MouseOverBackColor = UiTheme.Panel;
        b.FlatAppearance.MouseDownBackColor = UiTheme.AccSoft;
        b.MouseEnter += (_, _) => { hovered = true; b.Invalidate(); };
        b.MouseLeave += (_, _) => { hovered = false; b.Invalidate(); };
        b.AccessibleDescription = stepStyle ? "step" : "system";
        b.Paint += (_, e) =>
        {
            var g = e.Graphics;
            g.SmoothingMode = SmoothingMode.AntiAlias;
            var selected = b.BackColor.ToArgb() == UiTheme.AccSoft.ToArgb();
            if (selected || hovered)
            {
                g.Clear(UiTheme.Panel);
                var rc = new Rectangle(4, 2, Math.Max(10, b.Width - 8), Math.Max(10, b.Height - 4));
                using var path = new GraphicsPath();
                const int d = 8;
                path.AddArc(rc.X, rc.Y, d, d, 180, 90);
                path.AddArc(rc.Right - d, rc.Y, d, d, 270, 90);
                path.AddArc(rc.Right - d, rc.Bottom - d, d, d, 0, 90);
                path.AddArc(rc.X, rc.Bottom - d, d, d, 90, 90);
                path.CloseFigure();
                using var fill = new SolidBrush(selected ? Color.FromArgb(45, 45, 45) : Color.FromArgb(37, 37, 37));
                g.FillPath(fill, path);
                if (selected)
                {
                    // Windows 11 style: short accent pill on the left edge, no outline.
                    var barH = Math.Min(16, Math.Max(10, b.Height - 16));
                    using var bar = new SolidBrush(UiTheme.Acc);
                    using var barPath = new GraphicsPath();
                    var br0 = new Rectangle(5, (b.Height - barH) / 2, 3, barH);
                    barPath.AddArc(br0.X, br0.Y, 3, 3, 180, 180);
                    barPath.AddArc(br0.X, br0.Bottom - 3, 3, 3, 0, 180);
                    barPath.CloseFigure();
                    g.FillPath(bar, barPath);
                }
                var textW = string.Equals(navKey, "updates", StringComparison.Ordinal) && _pendingUpdatesCount > 0
                    ? Math.Max(40, b.Width - 50)
                    : Math.Max(40, b.Width - 20);
                TextRenderer.DrawText(
                    g,
                    b.Text,
                    b.Font,
                    new Rectangle(16, 0, textW, b.Height),
                    UiTheme.Text,
                    TextFormatFlags.Left | TextFormatFlags.VerticalCenter | TextFormatFlags.EndEllipsis);
            }
            if (string.Equals(navKey, "updates", StringComparison.Ordinal) && _pendingUpdatesCount > 0)
            {
                var badgeText = _pendingUpdatesCount > 99 ? "99+" : _pendingUpdatesCount.ToString();
                var bw = badgeText.Length > 1 ? 26 : 20;
                var br = new Rectangle(Math.Max(8, b.Width - bw - 10), (b.Height - 18) / 2, bw, 18);
                using var bpath = new GraphicsPath();
                bpath.AddArc(br.X, br.Y, 12, 12, 180, 90);
                bpath.AddArc(br.Right - 12, br.Y, 12, 12, 270, 90);
                bpath.AddArc(br.Right - 12, br.Bottom - 12, 12, 12, 0, 90);
                bpath.AddArc(br.X, br.Bottom - 12, 12, 12, 90, 90);
                bpath.CloseFigure();
                using var bfill = new SolidBrush(Color.FromArgb(58, 46, 24));
                g.FillPath(bfill, bpath);
                using var bf = new Font("Microsoft YaHei UI", 7.5F);
                TextRenderer.DrawText(g, badgeText, bf, br, UiTheme.Warn,
                    TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter);
            }
        };
        b.Click += onClick;
        if (navKey != null) _navButtons.Add(b);
        return b;
    }

    void SetNavSelected(string? key)
    {
        foreach (var b in _navButtons)
        {
            var step = b.AccessibleDescription == "step";
            var on = key != null && b.Tag is string nav && string.Equals(nav, key, StringComparison.Ordinal);
            if (on)
            {
                b.BackColor = UiTheme.AccSoft;
                b.ForeColor = UiTheme.Acc; // E2E/shell-chrome asserts Acc
                b.Font = new Font("Microsoft YaHei UI", 9.25F, FontStyle.Regular);
                b.FlatAppearance.MouseOverBackColor = UiTheme.AccSoft;
            }
            else
            {
                b.BackColor = UiTheme.Panel;
                b.ForeColor = step ? UiTheme.Text : Color.FromArgb(206, 206, 206);
                b.Font = new Font("Microsoft YaHei UI", 9.25F, FontStyle.Regular);
                b.FlatAppearance.MouseOverBackColor = UiTheme.AccGlow;
            }
            b.Invalidate();
        }
    }

    void SyncNavHighlight(string url)
    {
        try
        {
            var key = "home";
            // Prefer wizard over welcome — continue URLs may mention both.
            if (url.IndexOf("wizard", StringComparison.OrdinalIgnoreCase) >= 0) key = "wizard";
            else if (url.IndexOf("welcome", StringComparison.OrdinalIgnoreCase) >= 0) key = "welcome";
            else if (url.IndexOf("home", StringComparison.OrdinalIgnoreCase) >= 0) key = "home";
            else if (url.IndexOf("modules", StringComparison.OrdinalIgnoreCase) >= 0) key = "modules";
            else if (url.IndexOf("updates", StringComparison.OrdinalIgnoreCase) >= 0) key = "updates";
            else if (url.IndexOf("monitor", StringComparison.OrdinalIgnoreCase) >= 0) key = "monitor";
            else if (url.IndexOf("rescue", StringComparison.OrdinalIgnoreCase) >= 0) key = "rescue";
            else if (url.IndexOf("maintain", StringComparison.OrdinalIgnoreCase) >= 0) key = "maintain";
            else if (url.IndexOf("tools", StringComparison.OrdinalIgnoreCase) >= 0) key = "tools";
            else if (url.IndexOf("bridge", StringComparison.OrdinalIgnoreCase) >= 0) key = "bridge";
            else if (url.IndexOf("settings", StringComparison.OrdinalIgnoreCase) >= 0) key = "settings";
            else if (url.IndexOf("more", StringComparison.OrdinalIgnoreCase) >= 0) key = "more";
            if (key is "wizard" or "welcome") ApplyShellMode(setup: true);
            else if (key is "home" or "modules" or "updates" or "monitor" or "rescue" or "maintain" or "tools" or "bridge" or "settings" or "more")
                ApplyShellMode(setup: false);
            SetNavSelected(key);
        }
        catch { }
    }
    async Task Safe(Func<Task> action)
    {
        try { await action(); }
        catch (Exception ex)
        {
            _status.Text = "错误：" + ex.Message;
            // E2E must never block on a modal dialog — that hung upgrade-mutex for 240s.
            if (_opts.MainFormE2E)
            {
                try
                {
                    var dir = string.IsNullOrWhiteSpace(_opts.GuiVerifyOutDir)
                        ? Path.Combine(Path.GetTempPath(), "takt-mainform-e2e")
                        : _opts.GuiVerifyOutDir;
                    Directory.CreateDirectory(dir);
                    File.AppendAllText(Path.Combine(dir, "mainform-e2e.log"),
                        DateTime.Now.ToString("HH:mm:ss.fff") + " SAFE-FAIL " + ex + Environment.NewLine);
                }
                catch { }
                LastE2EExitCode = 3;
                try { Close(); } catch { }
                return;
            }
            UiTheme.ShowDarkMessage(this, "出错了", ex.Message, MessageBoxButtons.OK);
        }
    }
    void Safe(Action action)
    {
        try { action(); }
        catch (Exception ex)
        {
            _status.Text = "错误：" + ex.Message;
            UiTheme.ShowDarkMessage(this, "出错了", ex.Message, MessageBoxButtons.OK);
        }
    }
    async Task InitAsync()
    {
        var portUpNow = ServiceManager.PortListening(_svc.UiPort);
        var configuredOnDisk = !_opts.MainFormE2E && !_opts.GuiVerify && _svc.HasConfiguredWorkbenchOnDisk();
        if (configuredOnDisk)
        {
            // Show daily sidebar immediately so configured restarts never flash wizard steps.
            ApplyShellMode(setup: false);
        }

        bool initReady;
        if (!portUpNow && configuredOnDisk)
        {
            // Cold start when already configured: paint clean loading state at t=0 and boot WebView2 + services in parallel.
            _autoStarting = true;
            _lastNote = "正在自动启动本机守护服务…";
            UpdateOverlay(false);
            RefreshStatus();

            var webTask = EnsureWebViewAsync();
            _compatProbeCache = null;
            var startTask = Task.Run(() => _svc.StartServices());
            await webTask;
            try
            {
                await startTask;
                initReady = await Task.Run(() => _svc.IsReady());
            }
            catch (Exception startEx)
            {
                _lastFailUi = startEx.Message;
                initReady = false;
            }
            finally
            {
                _httpChecked = true;
                _autoStarting = false;
            }
        }
        else
        {
            RefreshStatus();
            await EnsureWebViewAsync();
            // IsReady uses HttpHealthy -> WaitOne on a TCP connect. Doing that on the
            // UI/STA thread after WebView2 init pumps COM messages and can stretch a
            // 2s timeout to ~21s, starving Task.Delay and Navigate completions.
            initReady = await Task.Run(() => _svc.IsReady());
            _httpChecked = true;
        }

        if (initReady)
        {
            var st = _svc.ReadStatus();
            _httpReady = true;
            RefreshStatus(st);
            var configured = !_opts.MainFormE2E && await Task.Run(() => _svc.HasConfiguredWorkbench(st));
            if (configured)
            {
                // Manual launch mode: show /home.html in front-end console instead of auto-popping browser or hiding to tray.
                await EnterDailyModeAsync(st, openBrowser: false);
                _lastNote = "守护就绪 · 点击「启动工作台」即可在浏览器打开";
                RefreshStatus(st);
            }
            else
            {
                ApplyShellMode(setup: true);
                await NavigateAfterCompatAsync(st, preferWelcome: true);
            }
        }
        else
        {
            // Do not leave a silent cached impression — show overlay and offer start.
            _httpReady = false;
            ApplyShellMode(setup: true);
            UpdateOverlay(false);
        }
    }

    Task EnsureWebViewAsync()
    {
        if (_webviewReady && _web.CoreWebView2 != null) return Task.CompletedTask;
        if (_webviewInitTask != null) return _webviewInitTask;
        _webviewInitTask = EnsureWebViewCoreAsync();
        return _webviewInitTask;
    }

    void WireWebViewHandlersOnce()
    {
        if (_web.CoreWebView2 == null) return;
        _web.CoreWebView2.Settings.AreDefaultContextMenusEnabled = true;
        _web.CoreWebView2.Settings.IsStatusBarEnabled = false;
        _web.CoreWebView2.Settings.IsWebMessageEnabled = true;
        _web.CoreWebView2.WebMessageReceived -= OnWebMessage;
        _web.CoreWebView2.WebMessageReceived += OnWebMessage;
        _web.CoreWebView2.NavigationCompleted -= OnNavCompleted;
        _web.CoreWebView2.NavigationCompleted += OnNavCompleted;
        _web.CoreWebView2.NavigationStarting -= OnNavStarting;
        _web.CoreWebView2.NavigationStarting += OnNavStarting;
        _webviewHandlersWired = true;
    }

    async Task EnsureWebViewCoreAsync()
    {
        if (_webviewReady && _web.CoreWebView2 != null) return;
        try
        {
            if (_web.CoreWebView2 != null)
            {
                WireWebViewHandlersOnce();
                _webviewReady = true;
                if (_overlay.Visible) _web.Visible = false;
                RefreshStatus();
                return;
            }

            var userData = Path.Combine(_svc.TaktHome, "webview2-userdata");
            Directory.CreateDirectory(userData);
            string runtimeNote = "系统 Runtime";
            if (_webviewEnv == null)
            {
                try
                {
                    if (!string.IsNullOrEmpty(_paths.WebView2RuntimeDir) &&
                        AppPaths.IsCompleteFixedRuntime(_paths.WebView2RuntimeDir))
                    {
                        _webviewEnv = await CoreWebView2Environment.CreateAsync(
                            browserExecutableFolder: _paths.WebView2RuntimeDir,
                            userDataFolder: userData);
                        runtimeNote = "Fixed Runtime";
                    }
                    else
                    {
                        _webviewEnv = await CoreWebView2Environment.CreateAsync(userDataFolder: userData);
                        runtimeNote = "系统 Runtime";
                    }
                }
                catch (Exception fixedEx)
                {
                    // Incomplete private Fixed Runtime previously caused 0x80070002;
                    // fall back to the machine Edge WebView2 Runtime before giving up.
                    try
                    {
                        _webviewEnv = await CoreWebView2Environment.CreateAsync(userDataFolder: userData);
                        runtimeNote = "系统 Runtime（Fixed 失败回退）";
                        _lastNote = "Fixed Runtime 不可用，已改用系统 WebView2：" + fixedEx.Message;
                    }
                    catch
                    {
                        throw fixedEx;
                    }
                }
            }

            if (_web.CoreWebView2 == null)
            {
                await _web.EnsureCoreWebView2Async(_webviewEnv);
            }
            WireWebViewHandlersOnce();
            // Mark pages as desktop-shell host so HTML duplicate nav can hide.
            await _web.CoreWebView2!.AddScriptToExecuteOnDocumentCreatedAsync(
                "(function(){try{" +
                "document.documentElement.classList.add('takt-shell');" +
                "function apply(){if(document.body)document.body.classList.add('takt-shell');}" +
                "if(document.body)apply();else document.addEventListener('DOMContentLoaded',apply);" +
                "var l=document.createElement('link');l.rel='stylesheet';l.href='/claudebridge-shell.css';" +
                "(document.head||document.documentElement).appendChild(l);" +
                "}catch(e){}})();");

            _webviewReady = true;
            // Covering WebView2's HWND with the offline overlay after first init starves the
            // WinForms message pump (Task.Delay(700) was observed at ~23s wall). Hide the
            // native control while the overlay is up.
            if (_overlay.Visible) _web.Visible = false;
            _lastNote = "WebView2 已就绪 · " + runtimeNote;
            RefreshStatus();
        }
        catch (Exception ex)
        {
            // If another in-flight caller already initialized CoreWebView2, keep it ready and never show a false error.
            if (_web.CoreWebView2 != null)
            {
                if (!_webviewHandlersWired) WireWebViewHandlersOnce();
                _webviewReady = true;
                if (_overlay.Visible) _web.Visible = false;
                RefreshStatus();
                return;
            }
            _webviewReady = false;
            _webviewInitTask = null;
            var msg =
                "无法初始化 WebView2 嵌入窗口：\n" + ex.Message +
                "\n\n请确认 WebView2Runtime\\ 已就位，或安装 Edge WebView2 Runtime。不会静默联网安装。";
            if (_opts.NoBrowserFallback)
                throw new InvalidOperationException(msg);
            UiTheme.ShowDarkMessage(this, "WebView2", msg + "\n\n将退化为外部浏览器打开。", MessageBoxButtons.OK);
        }
    }
        async Task StartAndNavigateHomeAsync()
    {
        try
        {
            _compatProbeCache = null;
            var st = await Task.Run(() => _svc.StartServices());
            _lastFailUi = "";
            _lastNote = "";
            RefreshStatus(st);
            var configured = !_opts.MainFormE2E && _svc.HasConfiguredWorkbench(st);
            if (configured)
            {
                await EnterDailyModeAsync(st, openBrowser: false);
                _lastNote = "守护就绪 · 点击「启动工作台」即可在浏览器打开";
                RefreshStatus(st);
            }
            else
            {
                ApplyShellMode(setup: true);
                await NavigateAfterCompatAsync(st, preferWelcome: true);
            }
        }
        catch (Exception ex)
        {
            _lastFailUi = ex.Message;
            _lastNote = "启动失败，请看窗口内说明";
            RefreshStatus();
            if (!_opts.MainFormE2E)
            {
                UiTheme.ShowDarkMessage(this, "启动未成功",
                    ex.Message + "\n\n窗口内也显示了同一说明。可再点「启动并开始使用」重试，或打开「更多 → 查看日志」。不会连接或修改 VPS。",
                    MessageBoxButtons.OK);
            }
        }
    }
        async Task OpenWizardAsync()
    {
        if (!_svc.IsReady())
        {
            UpdateOverlay(false);
            throw new InvalidOperationException("服务未运行。请先点「启动/刷新主界面」。");
        }
        var st = _svc.ReadStatus();
        RefreshStatus(st);
        var probe = _svc.ProbeRequiredAssets(st);
        if (!probe.Ok)
        {
            await ShowCompatUpgradePageAsync(probe);
            return;
        }
        if (_webviewReady) await NavigateAsync(st.WizardUrl);
        else Process.Start(new ProcessStartInfo(st.WizardUrl) { UseShellExecute = true });
    }

        async Task OpenWelcomeAsync()
    {
        if (!_svc.IsReady())
        {
            UpdateOverlay(false);
            throw new InvalidOperationException("服务未运行。请先点「启动/刷新主界面」。");
        }
        var st = _svc.ReadStatus();
        RefreshStatus(st);
        await NavigateAfterCompatAsync(st, preferWelcome: true);
    }

    /// <summary>Open an in-app page inside the TAKT window. Workbench (/) always opens in the system browser.</summary>
    async Task OpenAppPageAsync(string path)
    {
        if (!_httpReady)
        {
            var ready = await Task.Run(() => _svc.IsReady());
            if (!ready)
            {
                UpdateOverlay(false);
                if (_opts.MainFormE2E)
                {
                    _lastNote = "E2E：服务未运行，跳过 " + path;
                    RefreshStatus();
                    return;
                }
                throw new InvalidOperationException("服务未运行。请先点窗口内「启动并开始使用」。");
            }
            _httpReady = true;
        }
        var st = _svc.ReadStatus();
        RefreshStatus(st);
        var probe = _compatProbeCache;
        var cacheValid = probe != null && probe.Ok && (DateTime.UtcNow - _compatProbeAt) < TimeSpan.FromMinutes(10);
        if (!cacheValid)
        {
            probe = await Task.Run(() => _svc.ProbeRequiredAssets(st));
            if (probe.Ok)
            {
                _compatProbeCache = probe;
                _compatProbeAt = DateTime.UtcNow;
            }
        }
        if (!probe!.Ok)
        {
            _compatProbeCache = null;
            await ShowCompatUpgradePageAsync(probe);
            return;
        }
        var rel = string.IsNullOrWhiteSpace(path) ? "/" : (path.StartsWith('/') ? path : "/" + path);
        var url = st.UiUrl.TrimEnd('/') + rel;
        if (!_opts.MainFormE2E && IsWorkbenchUrl(url))
        {
            OpenUrlInSystemBrowser(url);
            return;
        }
        await EnsureWebViewAsync();
        if (_webviewReady) await NavigateAsync(url);
        else throw new InvalidOperationException("软件界面尚未就绪，请稍后再点一次。");
    }

    async Task NavigateAfterCompatAsync(ServiceStatus st, bool preferWelcome = true)
    {
        var probe = _svc.ProbeRequiredAssets(st);
        ApplyCompatStatus(probe);
        if (!probe.Ok)
        {
            await ShowCompatUpgradePageAsync(probe);
            return;
        }
        // Tool window stays on welcome/config pages; workbench is browser-only.
        if (!preferWelcome && !_opts.MainFormE2E)
        {
            await OpenWorkbenchInBrowserAsync();
            return;
        }
        var url = st.UiUrl.TrimEnd('/') + "/welcome.html";
        if (_webviewReady) await NavigateAsync(url);
        else Process.Start(new ProcessStartInfo(url) { UseShellExecute = true });
    }

    void PostOpenWorkbenchResult(bool ok, string? url, string? primary, string? guide, string? error)
    {
        void Send()
        {
            try
            {
                if (IsDisposed || !_webviewReady || _web.CoreWebView2 == null) return;
                var json = System.Text.Json.JsonSerializer.Serialize(new
                {
                    type = "takt-open-workbench-result",
                    ok,
                    url,
                    primary,
                    guide,
                    error
                });
                _web.CoreWebView2.PostWebMessageAsJson(json);
            }
            catch { }
        }
        try
        {
            if (InvokeRequired) BeginInvoke(new Action(Send));
            else Send();
        }
        catch { }
    }

    /// <summary>
    /// Tray / menu: POST /api/friday/open. Success only closes the popup (caller already hid it).
    /// Missing install, unpaired, 404, or any transport error opens the overview instead of throwing.
    /// Node shutdown still goes through ServiceManager.StopServices(); this method does not touch ssh.exe.
    /// </summary>
    async Task OpenFridayWorkbenchAsync()
    {
        bool opened;
        try
        {
            var baseUrl = stSafeUiUrl();
            opened = await Task.Run(() => TryPostFridayOpen(baseUrl));
        }
        catch
        {
            opened = false;
        }
        if (opened)
        {
            _lastNote = AppI18n.TrayFridayOpened;
            try { RefreshStatus(); } catch { }
            return;
        }
        try
        {
            ShowFromTray();
            ApplyShellMode(setup: false);
            SetNavSelected("home");
            _lastNote = AppI18n.TrayFridayNeedPair;
            try { RefreshStatus(); } catch { }
            const string home = "/home.html";
            if (_svc.IsReady())
                await OpenAppPageAsync(home);
            else
            {
                await EnsureWebViewAsync();
                if (_webviewReady) await NavigateAsync(stSafeUiUrl() + home);
            }
        }
        catch
        {
            try
            {
                ShowFromTray();
                _lastNote = AppI18n.TrayFridayNeedPair;
                RefreshStatus();
            }
            catch { }
        }
    }

    static bool TryPostFridayOpen(string baseUrl)
    {
        try
        {
            var port = 3080;
            var root = (baseUrl ?? "").Trim().TrimEnd('/');
            if (Uri.TryCreate(root, UriKind.Absolute, out var origin) && origin.Port > 0 && origin.Port < 65536)
                port = origin.Port;
            var authority = "http://127.0.0.1:" + port.ToString(System.Globalization.CultureInfo.InvariantCulture);
            using var http = new System.Net.Http.HttpClient { Timeout = TimeSpan.FromSeconds(6) };
            using var req = new System.Net.Http.HttpRequestMessage(
                System.Net.Http.HttpMethod.Post, authority + "/api/friday/open");
            req.Headers.Host = "127.0.0.1:" + port.ToString(System.Globalization.CultureInfo.InvariantCulture);
            req.Headers.TryAddWithoutValidation("Origin", authority);
            var content = new System.Net.Http.ByteArrayContent(System.Text.Encoding.UTF8.GetBytes("{}"));
            content.Headers.ContentType = new System.Net.Http.Headers.MediaTypeHeaderValue("application/json");
            req.Content = content;
            using var resp = http.Send(req);
            if ((int)resp.StatusCode != 200) return false;
            var body = resp.Content.ReadAsStringAsync().GetAwaiter().GetResult();
            using var doc = System.Text.Json.JsonDocument.Parse(string.IsNullOrWhiteSpace(body) ? "{}" : body);
            return doc.RootElement.TryGetProperty("ok", out var okEl)
                && okEl.ValueKind == System.Text.Json.JsonValueKind.True;
        }
        catch
        {
            return false;
        }
    }

    /// <returns>True when /api/cloudcli/ensure succeeded (browser opened or url ready).</returns>
    async Task<bool> OpenWorkbenchInBrowserAsync()
    {
        if (!_svc.IsReady())
        {
            UpdateOverlay(false);
            if (_opts.MainFormE2E)
            {
                _lastNote = "E2E：服务未运行，跳过打开工作台";
                RefreshStatus();
                return false;
            }
            var notReadyMsg = "服务未运行。请先点窗口内「启动并开始使用」。";
            PostOpenWorkbenchResult(false, null, null, null, notReadyMsg);
            await ShowCloudcliEnsureFailureAsync("SERVICE_NOT_READY", notReadyMsg, new[] { "在云桥台窗口点击「启动并开始使用」", "启动完成后再打开工作台" }, notReadyMsg);
            return false;
        }
        var st = _svc.ReadStatus();
        RefreshStatus(st);
        var probe = _svc.ProbeRequiredAssets(st);
        if (!probe.Ok)
        {
            PostOpenWorkbenchResult(false, null, null, null, "旧后台不兼容，请先重启本工具服务");
            await ShowCompatUpgradePageAsync(probe);
            return false;
        }
        if (_opts.MainFormE2E)
        {
            await EnsureWebViewAsync();
            if (_webviewReady) await NavigateAsync(st.UiUrl.TrimEnd('/') + "/home.html");
            return true;
        }

        _lastNote = "正在就绪 CloudCLI 工作台…";
        RefreshStatus(st);

        var ensure = await Task.Run(() =>
        {
            try
            {
                using var http = new System.Net.Http.HttpClient { Timeout = TimeSpan.FromSeconds(120) };
                using var content = new System.Net.Http.StringContent(
                    System.Text.Json.JsonSerializer.Serialize(new { openBrowser = false }),
                    System.Text.Encoding.UTF8,
                    "application/json");
                var resp = http.PostAsync(st.UiUrl.TrimEnd('/') + "/api/cloudcli/ensure", content).GetAwaiter().GetResult();
                var body = resp.Content.ReadAsStringAsync().GetAwaiter().GetResult();
                using var doc = System.Text.Json.JsonDocument.Parse(string.IsNullOrWhiteSpace(body) ? "{}" : body);
                var root = doc.RootElement;
                var ok = root.TryGetProperty("ok", out var okEl) && okEl.ValueKind == System.Text.Json.JsonValueKind.True;
                string? url = null;
                string? guide = null;
                string? primary = null;
                string? error = null;
                string? errorCode = null;
                string? reason = null;
                string? evidence = null;
                var fixSteps = new List<string>();
                if (root.TryGetProperty("url", out var u) && u.ValueKind == System.Text.Json.JsonValueKind.String)
                    url = u.GetString();
                if (root.TryGetProperty("guide", out var g) && g.ValueKind == System.Text.Json.JsonValueKind.String)
                    guide = g.GetString();
                if (root.TryGetProperty("primary", out var p) && p.ValueKind == System.Text.Json.JsonValueKind.String)
                    primary = p.GetString();
                if (root.TryGetProperty("error", out var errEl) && errEl.ValueKind == System.Text.Json.JsonValueKind.String)
                    error = errEl.GetString();
                if (root.TryGetProperty("errorCode", out var ec) && ec.ValueKind == System.Text.Json.JsonValueKind.String)
                    errorCode = ec.GetString();
                if (root.TryGetProperty("reason", out var rs) && rs.ValueKind == System.Text.Json.JsonValueKind.String)
                    reason = rs.GetString();
                if (root.TryGetProperty("evidence", out var ev) && ev.ValueKind == System.Text.Json.JsonValueKind.String)
                    evidence = ev.GetString();
                if (root.TryGetProperty("fixSteps", out var fs) && fs.ValueKind == System.Text.Json.JsonValueKind.Array)
                {
                    foreach (var item in fs.EnumerateArray())
                    {
                        if (item.ValueKind == System.Text.Json.JsonValueKind.String)
                        {
                            var s = item.GetString();
                            if (!string.IsNullOrWhiteSpace(s)) fixSteps.Add(s!);
                        }
                    }
                }
                return (Ok: ok, Url: url, Guide: guide, Primary: primary, Error: error, ErrorCode: errorCode, Reason: reason, Evidence: evidence, FixSteps: fixSteps);
            }
            catch (Exception ex)
            {
                return (Ok: false, Url: (string?)null, Guide: (string?)null, Primary: (string?)null, Error: (string?)ex.Message, ErrorCode: (string?)"ENSURE_TIMEOUT", Reason: (string?)ex.Message, Evidence: (string?)ex.Message, FixSteps: new List<string>());
            }
        });

        var ensureOk = false;
        if (!string.IsNullOrWhiteSpace(ensure.Url) &&
            Uri.TryCreate(ensure.Url, UriKind.Absolute, out var ensuredUri) &&
            ensuredUri.Port > 0)
        {
            _lastCloudCliPort = ensuredUri.Port;
        }
        if (ensure.Ok && !string.IsNullOrWhiteSpace(ensure.Url) && IsCloudCliUrl(ensure.Url))
        {
            try
            {
                OpenUrlInSystemBrowser(ensure.Url!);
                _lastNote = "已打开 CloudCLI 工作台 · " + (string.IsNullOrWhiteSpace(ensure.Guide) ? "若没看见请看任务栏" : ensure.Guide);
                RefreshStatus(st);
                PostOpenWorkbenchResult(true, ensure.Url!, "cloudcli", ensure.Guide, null);
                ensureOk = true;
            }
            catch (Exception ex)
            {
                _lastNote = "拉起浏览器失败：" + ex.Message;
                RefreshStatus(st);
                PostOpenWorkbenchResult(false, ensure.Url!, "cloudcli", ensure.Guide, ex.Message);
                await ShowCloudcliEnsureFailureAsync("BROWSER_OPEN_FAILED", ex.Message, new[] { "检查系统默认浏览器", "稍后重试" }, ex.Message);
                ensureOk = false;
            }
        }
        else
        {
            // Never open DockTerm / :3080 / arbitrary browser fallback — show Chinese diagnostics in-shell.
            var rejected3080 = !string.IsNullOrWhiteSpace(ensure.Url) && ensure.Url!.Contains(":3080", StringComparison.OrdinalIgnoreCase);
            var code = rejected3080
                ? "WORKBENCH_URL_REJECTED"
                : (string.IsNullOrWhiteSpace(ensure.ErrorCode) ? "REMOTE_PORT_NOT_LISTENING" : ensure.ErrorCode!);
            if (rejected3080)
            {
                _lastNote = "拒绝打开 :3080。工作台必须用系统外置浏览器打开 http://127.0.0.1:3001/ 。";
                RefreshStatus(st);
                PostOpenWorkbenchResult(false, null, null, null, _lastNote);
                await ShowCloudcliEnsureFailureAsync(code, _lastNote, new[] { "确认 CloudCLI 监听在 127.0.0.1:3001", "不要把伴侣页 :3080 当作工作台打开" }, ensure.Url ?? "");
                if (_setupMode) ApplyShellMode(setup: false);
                SetNavSelected("home");
                return false;
            }
            var reason = string.IsNullOrWhiteSpace(ensure.Reason) ? (ensure.Error ?? "CloudCLI 未能就绪") : ensure.Reason!;
            var steps = (ensure.FixSteps != null && ensure.FixSteps.Count > 0)
                ? ensure.FixSteps.ToArray()
                : new[] { "确认 VPS SSH 已连接", "在云桥台点击重试 ensure", "查看诊断证据后处理" };
            _lastNote = $"[{code}] {reason}";
            RefreshStatus(st);
            PostOpenWorkbenchResult(false, null, null, null, reason);
            await ShowCloudcliEnsureFailureAsync(code, reason, steps, ensure.Evidence ?? ensure.Error ?? "");
            ensureOk = false;
        }

        if (_setupMode) ApplyShellMode(setup: false);
        SetNavSelected("home");
        return ensureOk;
    }

    async Task ShowCloudcliEnsureFailureAsync(string errorCode, string reason, string[] fixSteps, string evidence)
    {
        ShowFromTray();
        var stepsText = fixSteps == null || fixSteps.Length == 0
            ? "请检查 VPS 连接后重试。"
            : string.Join("\n", fixSteps.Select((s, i) => $"{i + 1}. {s}"));
        var diag = $"错误码：{errorCode}\n原因：{reason}\n\n处理步骤：\n{stepsText}\n\n证据（已脱敏）：\n{evidence}";
        var page = stSafeUiUrl() + "/";
        try
        {
            await EnsureWebViewAsync();
            if (_webviewReady) await NavigateAsync(page);
        }
        catch { /* ignore */ }

        var r = UiTheme.ShowCloudcliDiagDialog(this, "CloudCLI 不可用", diag);
        if (r == DialogResult.Retry)
        {
            await OpenWorkbenchInBrowserAsync();
        }
    }

    string stSafeUiUrl()
    {
        try
        {
            var st = _svc.ReadStatus();
            if (!string.IsNullOrWhiteSpace(st.UiUrl)) return st.UiUrl.TrimEnd('/');
        }
        catch { }
        return "http://127.0.0.1:3080";
    }

    void ScheduleFocusBrowserWindow()
    {
        _ = Task.Run(async () =>
        {
            await Task.Delay(400);
            try { BeginInvoke(new Action(TryFocusBrowserWindow)); } catch { }
            await Task.Delay(700);
            try
            {
                BeginInvoke(new Action(() =>
                {
                    try
                    {
                        var fg = GetForegroundWindow();
                        if (fg == IntPtr.Zero) return;
                        GetWindowThreadProcessId(fg, out var fgPid);
                        if (fgPid == (uint)Environment.ProcessId) TryFocusBrowserWindow();
                    }
                    catch { }
                }));
            }
            catch { }
        });
    }

    static bool IsWorkbenchUrl(string? uri)
    {
        if (string.IsNullOrWhiteSpace(uri)) return false;
        if (!Uri.TryCreate(uri, UriKind.Absolute, out var u)) return false;
        if (!string.Equals(u.Scheme, "http", StringComparison.OrdinalIgnoreCase)
            && !string.Equals(u.Scheme, "https", StringComparison.OrdinalIgnoreCase))
            return false;
        var p = (u.AbsolutePath ?? "/").TrimEnd('/');
        return p.Length == 0 || p == "/" || p.Equals("/index.html", StringComparison.OrdinalIgnoreCase);
    }

    bool IsCloudCliUrl(string? uri)
    {
        if (string.IsNullOrWhiteSpace(uri)) return false;
        if (!Uri.TryCreate(uri, UriKind.Absolute, out var u)) return false;
        if (!string.Equals(u.Scheme, "http", StringComparison.OrdinalIgnoreCase)
            && !string.Equals(u.Scheme, "https", StringComparison.OrdinalIgnoreCase))
            return false;
        if (!string.Equals(u.Host, "127.0.0.1", StringComparison.OrdinalIgnoreCase)
            && !string.Equals(u.Host, "localhost", StringComparison.OrdinalIgnoreCase))
            return false;
        // Workbench is CloudCLI only. Never the companion UI on :3080.
        // 127.0.0.1:3001
        return u.Port == 3001;
    }

    static string[] GetBrowserPriorityOrder()
    {
        var order = new List<string>();
        try
        {
            using var key = Microsoft.Win32.Registry.CurrentUser.OpenSubKey(
                @"Software\Microsoft\Windows\Shell\Associations\UrlAssociations\http\UserChoice");
            var progId = (key?.GetValue("ProgId") as string ?? "").ToLowerInvariant();
            if (progId.Contains("chrome")) order.Add("chrome");
            else if (progId.Contains("edge")) order.Add("msedge");
            else if (progId.Contains("firefox")) order.Add("firefox");
            else if (progId.Contains("brave")) order.Add("brave");
            else if (progId.Contains("opera")) order.Add("opera");
            else if (progId.Contains("vivaldi")) order.Add("vivaldi");
        }
        catch { }
        foreach (var b in new[] { "chrome", "msedge", "firefox", "brave", "opera", "vivaldi" })
        {
            if (!order.Contains(b)) order.Add(b);
        }
        return order.ToArray();
    }

    static string? FindFallbackBrowserExe(string[] priority)
    {
        var pf = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
        var pf86 = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86);
        var localApp = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        var candidates = new List<string>();
        foreach (var p in priority)
        {
            if (p == "chrome")
            {
                candidates.Add(Path.Combine(pf, "Google", "Chrome", "Application", "chrome.exe"));
                candidates.Add(Path.Combine(pf86, "Google", "Chrome", "Application", "chrome.exe"));
                candidates.Add(Path.Combine(localApp, "Google", "Chrome", "Application", "chrome.exe"));
            }
            else if (p == "msedge")
            {
                candidates.Add(Path.Combine(pf86, "Microsoft", "Edge", "Application", "msedge.exe"));
                candidates.Add(Path.Combine(pf, "Microsoft", "Edge", "Application", "msedge.exe"));
            }
        }
        foreach (var c in candidates)
        {
            if (!string.IsNullOrWhiteSpace(c) && File.Exists(c)) return c;
        }
        return null;
    }

    void OpenUrlInSystemBrowser(string url)
    {
        if (string.IsNullOrWhiteSpace(url)) throw new InvalidOperationException("尚无 URL");
        if (!IsCloudCliUrl(url))
            throw new InvalidOperationException("工作台只能用系统外置浏览器打开 http://127.0.0.1:3001/ ，已拒绝其他地址（包括 :3080 与内置页面）。");
        try { AllowSetForegroundWindow(-1); } catch { }

        Exception? lastErr = null;
        var started = false;
        var chrome = FindFallbackBrowserExe(new[] { "chrome" });
        if (!string.IsNullOrWhiteSpace(chrome))
        {
            try
            {
                Process.Start(new ProcessStartInfo(chrome) { UseShellExecute = false, Arguments = url });
                started = true;
            }
            catch (Exception exChrome) { lastErr = exChrome; }
        }
        if (!started)
        {
            try
            {
                Process.Start(new ProcessStartInfo(url) { UseShellExecute = true });
                started = true;
            }
            catch (Exception ex1) { lastErr = ex1; }
        }

        if (!started)
        {
            try
            {
                Process.Start(new ProcessStartInfo("explorer.exe", url) { UseShellExecute = false });
                started = true;
            }
            catch (Exception ex2) { lastErr = ex2; }
        }

        if (!started)
        {
            var exe = FindFallbackBrowserExe(GetBrowserPriorityOrder());
            if (!string.IsNullOrWhiteSpace(exe))
            {
                try
                {
                    Process.Start(new ProcessStartInfo(exe) { UseShellExecute = false, Arguments = url });
                    started = true;
                }
                catch (Exception ex3) { lastErr = ex3; }
            }
        }

        if (!started)
        {
            throw new InvalidOperationException("无法拉起系统浏览器：" + (lastErr?.Message ?? "未知错误"), lastErr);
        }

        _lastNote = "已在系统默认浏览器打开工作台 · 若没看见请看任务栏";
        RefreshStatus();
        // Browser often opens behind this tool window; nudge it forward after a short delay.
        ScheduleFocusBrowserWindow();
    }

    void TryFocusBrowserWindow()
    {
        try
        {
            var order = GetBrowserPriorityOrder();
            var fg = GetForegroundWindow();
            if (fg != IntPtr.Zero)
            {
                GetWindowThreadProcessId(fg, out var fgPid);
                try
                {
                    var fgProc = Process.GetProcessById((int)fgPid);
                    var fgName = (fgProc.ProcessName ?? "").ToLowerInvariant();
                    if (Array.IndexOf(order, fgName) >= 0) return; // Already focused on a browser window.
                }
                catch { }
            }

            var pidToProc = new Dictionary<uint, string>();
            foreach (var name in order)
            {
                try
                {
                    foreach (var p in Process.GetProcessesByName(name))
                    {
                        pidToProc[(uint)p.Id] = name;
                    }
                }
                catch { }
            }
            if (pidToProc.Count == 0) return;

            IntPtr bestHwnd = IntPtr.Zero;
            int bestScore = int.MinValue;
            var preferred = order.Length > 0 ? order[0] : "chrome";

            EnumWindows((h, _) =>
            {
                if (!IsWindowVisible(h) && !IsIconic(h)) return true;
                GetWindowThreadProcessId(h, out var pid);
                if (!pidToProc.TryGetValue(pid, out var procName)) return true;
                var len = GetWindowTextLength(h);
                if (len <= 0) return true;
                var sb = new System.Text.StringBuilder(len + 1);
                GetWindowText(h, sb, sb.Capacity);
                var title = sb.ToString().Trim();
                if (string.IsNullOrEmpty(title)) return true;

                int score = 1;
                if (procName == preferred) score += 20;
                if (title.Contains("CloudCLI", StringComparison.OrdinalIgnoreCase)
                    || title.Contains("Claude", StringComparison.OrdinalIgnoreCase)
                    || title.Contains("127.0.0.1", StringComparison.OrdinalIgnoreCase))
                {
                    score += 100;
                }
                if (IsWindowVisible(h) && !IsIconic(h)) score += 5;
                if (score > bestScore)
                {
                    bestScore = score;
                    bestHwnd = h;
                }
                return true;
            }, IntPtr.Zero);

            if (bestHwnd == IntPtr.Zero) return;
            if (IsIconic(bestHwnd)) ShowWindow(bestHwnd, 9); // SW_RESTORE only when minimized
            AllowSetForegroundWindow(-1);
            BringWindowToTop(bestHwnd);
            SetForegroundWindow(bestHwnd);
        }
        catch { }
    }

    private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [System.Runtime.InteropServices.DllImport("user32.dll")]
    private static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

    [System.Runtime.InteropServices.DllImport("user32.dll")]
    private static extern IntPtr GetForegroundWindow();

    [System.Runtime.InteropServices.DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

    [System.Runtime.InteropServices.DllImport("user32.dll")]
    private static extern bool IsWindowVisible(IntPtr hWnd);

    [System.Runtime.InteropServices.DllImport("user32.dll", CharSet = System.Runtime.InteropServices.CharSet.Unicode)]
    private static extern int GetWindowText(IntPtr hWnd, System.Text.StringBuilder lpString, int nMaxCount);

    [System.Runtime.InteropServices.DllImport("user32.dll", CharSet = System.Runtime.InteropServices.CharSet.Unicode)]
    private static extern int GetWindowTextLength(IntPtr hWnd);

    [System.Runtime.InteropServices.DllImport("user32.dll")]
    private static extern bool AllowSetForegroundWindow(int dwProcessId);

    [System.Runtime.InteropServices.DllImport("user32.dll")]
    private static extern bool SetForegroundWindow(IntPtr hWnd);

    [System.Runtime.InteropServices.DllImport("user32.dll")]
    private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

    [System.Runtime.InteropServices.DllImport("user32.dll")]
    private static extern bool IsIconic(IntPtr hWnd);

    [System.Runtime.InteropServices.DllImport("user32.dll")]
    private static extern bool BringWindowToTop(IntPtr hWnd);

    void ApplyCompatStatus(ServiceManager.CompatProbeResult probe)
    {
        if (probe.Ok)
            _lastNote = "界面与后台匹配 · " + (probe.PlatformUiAssetsVersion ?? "");
        else
            _lastNote = "旧后台不兼容 · 需确认重启本工具服务";
        RefreshStatus();
    }

    async Task ShowCompatUpgradePageAsync(ServiceManager.CompatProbeResult probe)
    {
        await EnsureWebViewAsync();
        _showingUpgradePage = true;
        _upgradeBusy = false;
        _upgradeChoice = "";
        var sb = new System.Text.StringBuilder();
        foreach (var f in probe.Failures)
            sb.Append("<li>").Append(System.Net.WebUtility.HtmlEncode(f)).Append("</li>");
        // Avoid putting the exact English phrase "Not found" in body text: NavigationCompleted
        // used to substring-match that phrase and re-navigate this page in a loop, which made
        // both buttons look dead.
        var html =
            "<!DOCTYPE html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\"/>" +
            "<meta http-equiv=\"Cache-Control\" content=\"no-store\"/>" +
            "<title>需要更新本机服务</title>" +
            "<style>body{margin:0;font:15px/1.55 system-ui,sans-serif;background:#0f1218;color:#e7ecf3;padding:28px}" +
            ".card{max-width:640px;margin:0 auto;background:#1a2030;border:1px solid #2a3344;border-radius:14px;padding:22px}" +
            "h1{font-size:22px;margin:0 0 10px}p{color:#9aa6b2}ul{margin:12px 0;padding-left:1.2em}li{margin:6px 0}" +
            "button{margin-top:12px;margin-right:8px;border:0;border-radius:10px;padding:12px 16px;font:600 14px system-ui;cursor:pointer}" +
            ".primary{background:#6ea8fe;color:#081018}.secondary{background:#121826;color:#e7ecf3;border:1px solid #2a3344}.ok{color:#3ddc97}</style></head><body><div class=\"card\">" +
            "<h1>检测到旧本机后台</h1>" +
            "<p>当前程序已是新版本，但本机仍在运行旧工作台服务，所以会看到空白或找不到页面。</p>" +
            "<p><b>不会</b>连接或修改你的 VPS，也<b>不会</b>删除配置。只会停止并重启「本工具」在本机的服务。</p>" +
            "<ul>" + sb.ToString() + "</ul>" +
            "<p>请确认后继续。若有重要任务，可先取消再点。</p>" +
            "<button type=\"button\" class=\"primary\" id=\"go\">确认重启本工具服务</button>" +
            "<button type=\"button\" class=\"secondary\" id=\"later\">暂不重启</button>" +
            "<p id=\"msg\" class=\"ok\"></p>" +
            "</div></body></html>";
        _urlBox.Text = "(upgrade-required)";
        // Hide offline overlay and restore the WebView HWND before any navigation.
        TraceUpgrade("begin hide-overlay webVisible=" + _web.Visible);
        if (_overlay.Visible) _overlay.Visible = false;
        _web.Visible = true;
        try { _web.BringToFront(); } catch { }
        TraceUpgrade("webview visible, warm about:blank");
        await WarmWebViewForStringNavAsync();
        TraceUpgrade("NavigateToString");
        await NavigateToStringAndWaitAsync(html, 6000);
        TraceUpgrade("NavigateToString settled src=" + (_web.CoreWebView2?.Source ?? ""));
        await WireUpgradeButtonsAsync();
        TraceUpgrade("wired note=" + (_lastNote ?? ""));
    }

    async Task WireUpgradeButtonsAsync()
    {
        // Do not stack unbounded ExecuteScriptAsync before the document is ready —
        // each poll is timed so a stuck WebView cannot freeze ShowCompat.
        var sawGo = false;
        for (var i = 0; i < 12; i++)
        {
            try
            {
                var ready = await ExecuteScriptTimedAsync(
                    "(document.getElementById('go') && document.getElementById('later')) ? '1' : '0'", 400);
                if (ready != null && ready.Contains("1"))
                {
                    sawGo = true;
                    break;
                }
            }
            catch { }
            await Task.Delay(50);
        }
        if (!sawGo)
        {
            _lastNote = "升级页未就绪（#go 等待超时）";
            TraceUpgrade(_lastNote);
            RefreshStatus();
            return;
        }
        const string js =
            @"(function(){
  var go=document.getElementById('go');
  var later=document.getElementById('later');
  var msg=document.getElementById('msg');
  if(!go||!later||!msg) return 'missing';
  if(go.dataset.wired==='1') return 'already';
  go.dataset.wired='1';
  later.dataset.wired='1';
  function lock(which){
    go.disabled=true; later.disabled=true;
    go.style.opacity='0.55'; later.style.opacity='0.55';
    go.dataset.choice=which; later.dataset.choice=which;
  }
  go.addEventListener('click', function(){
    if(go.dataset.choice) return;
    lock('confirm');
    msg.textContent='正在请求重启本工具服务…';
    msg.style.color='#6ea8fe';
    try {
      if (window.chrome && window.chrome.webview && window.chrome.webview.postMessage) {
        window.chrome.webview.postMessage(JSON.stringify({type:'takt-confirm-upgrade'}));
      } else {
        msg.textContent='无法与窗口通信（chrome.webview 不可用）。请关闭后重新打开本程序。';
        msg.style.color='#ffb4b4';
        go.disabled=false; later.disabled=false;
        delete go.dataset.choice; delete later.dataset.choice;
      }
    } catch (e) {
      msg.textContent='发送确认失败：'+(e && e.message ? e.message : e);
      msg.style.color='#ffb4b4';
    }
  });
  later.addEventListener('click', function(){
    if(later.dataset.choice) return;
    lock('later');
    msg.textContent='已保留当前本机服务。可稍后在「更多」里再试升级。';
    msg.style.color='#3ddc97';
    try {
      if (window.chrome && window.chrome.webview && window.chrome.webview.postMessage) {
        window.chrome.webview.postMessage(JSON.stringify({type:'takt-upgrade-later'}));
      }
    } catch (e) {}
  });
  return 'ok';
})()";
        
        try
        {
            var r = await ExecuteScriptTimedAsync(js, 1500);
            _lastNote = "升级页按钮已就绪" + (r != null ? (" · " + r.Trim('"')) : " · (script timeout)");
            RefreshStatus();
        }
        catch (Exception ex)
        {
            _lastNote = "升级页按钮绑定失败：" + ex.Message;
            RefreshStatus();
        }
    }

    async Task ShowNavErrorPageAsync(string url, string detail)
    {
        await EnsureWebViewAsync();
        var html =
            "<!DOCTYPE html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\"/><title>页面打开失败</title>" +
            "<style>body{font:15px system-ui;background:#0f1218;color:#e7ecf3;padding:24px}button{margin-top:12px;padding:10px 14px;border-radius:8px;border:0;background:#6ea8fe;color:#081018;font-weight:600}</style></head><body>" +
            "<h1>打不开这个页面</h1><p>" + System.Net.WebUtility.HtmlEncode(detail) + "</p>" +
            "<p>地址：" + System.Net.WebUtility.HtmlEncode(url) + "</p>" +
            "<p>常见原因：本机仍是旧后台。请确认重启本工具服务。</p>" +
            "<button onclick=\"chrome.webview.postMessage(JSON.stringify({type:'takt-show-upgrade'}))\">查看升级说明</button>" +
            "</body></html>";
        _web.CoreWebView2.NavigateToString(html);
    }

    async Task ConfirmUpgradeRestartAsync()
    {
        _showingUpgradePage = false;
        _lastNote = "正在按你的确认重启本工具服务…";
        RefreshStatus();
        try
        {
            _compatProbeCache = null;
            var st = await Task.Run(() => _svc.RestartServicesForUpgrade());
            _lastNote = "";
            RefreshStatus(st);
            var probe = _svc.ProbeRequiredAssets(st);
            ApplyCompatStatus(probe);
            if (!probe.Ok)
                throw new InvalidOperationException("重启后仍不匹配：\n" + string.Join("\n", probe.Failures));
            await NavigateAsync(st.UiUrl.TrimEnd('/') + "/welcome.html");
        }
        catch (Exception ex)
        {
            _lastNote = "重启失败：" + ex.Message;
            RefreshStatus();
            var detail = ex.Message + "\n\n可点「更多」查看日志后重试。未改动你的 VPS 或配置。";
            await ShowNavErrorPageAsync("(upgrade-failed)", detail);
            if (!_opts.MainFormE2E)
                throw;
        }
    }

    async Task NavigateAsync(string url)
    {
        _showingUpgradePage = false;
        _urlBox.Text = url;
        if (_web.CoreWebView2 is null) return;
        if (!_opts.MainFormE2E && string.Equals(_web.CoreWebView2.Source, url, StringComparison.OrdinalIgnoreCase))
            return;
        _web.CoreWebView2.Navigate(url);
        await Task.CompletedTask;
    }
    void ApplyStatusTone(bool ready, bool portUp)
    {
        _statusAccent = ready ? UiTheme.Ok : portUp ? UiTheme.Warn : UiTheme.Muted;
        _status.ForeColor = ready
            ? Color.FromArgb(148, 160, 178)
            : portUp
                ? UiTheme.Warn
                : UiTheme.Muted;
        _status.Invalidate();
    }

    void UpdatePendingBadge(int count)
    {
        var normalized = Math.Max(0, count);
        if (_pendingUpdatesCount == normalized) return;
        _pendingUpdatesCount = normalized;
        var updBtn = _navButtons.FirstOrDefault(b => b.Tag as string == "updates");
        updBtn?.Invalidate();
    }

    void RefreshStatus(ServiceStatus? st = null)
    {
        st ??= _svc.ReadStatus();
        var sw = Stopwatch.StartNew();
        var portUp = ServiceManager.PortListening(st.UiPort);
        _urlBox.Text = st.UiUrl;
        var ready = _httpReady;
        var baseText = ready
            ? "本机服务运行中"
            : portUp
                ? "本机服务启动中或异常"
                : "本机服务未运行";
        if (!string.IsNullOrEmpty(_lastNote))
            baseText += " · " + _lastNote;
        ApplyStatusTone(ready, portUp);
        _status.Text = baseText;
        // Skip the first overlay flash when the UI port is already listening but the
        // async HTTP readiness writeback has not arrived yet.
        var overlayReady = ready || (!_httpChecked && portUp);
        UpdateOverlay(overlayReady);
        sw.Stop();
        if (!_firstPaintCaptured)
        {
            _firstPaintCaptured = true;
            _firstPaintPortUp = portUp;
            _firstPaintOverlayVisible = _overlay.Visible;
            _firstPaintUiMs = sw.ElapsedMilliseconds;
        }
        if (_opts.MainFormE2E)
        {
            try
            {
                if (!string.IsNullOrWhiteSpace(_opts.GuiVerifyOutDir))
                    File.AppendAllText(Path.Combine(_opts.GuiVerifyOutDir, "mainform-e2e.log"),
                        DateTime.Now.ToString("HH:mm:ss.fff") + " RefreshStatus uiMs=" + sw.ElapsedMilliseconds + " portUp=" + portUp + " httpReady=" + _httpReady + " httpChecked=" + _httpChecked + " overlayReady=" + overlayReady + " overlay=" + _overlay.Visible + Environment.NewLine);
            }
            catch { }
        }
        ScheduleHttpReadyCheck(st);
    }

    void ScheduleHttpReadyCheck(ServiceStatus st)
    {
        var nowTick = Environment.TickCount64;
        var shouldProbeUpdates = !_opts.MainFormE2E && _httpReady && (nowTick - _lastUpdatesProbeTick > 25000);
        if (shouldProbeUpdates) _lastUpdatesProbeTick = nowTick;

        _ = Task.Run(() =>
        {
            bool httpReady;
            try { httpReady = _svc.IsReady(st); }
            catch { httpReady = false; }
            int? updCount = null;
            string? notifyNewVer = null;
            if (httpReady && shouldProbeUpdates)
            {
                try
                {
                    using var http = new System.Net.Http.HttpClient { Timeout = TimeSpan.FromSeconds(2) };
                    var json = http.GetStringAsync(st.UiUrl.TrimEnd('/') + "/api/updates/overview").GetAwaiter().GetResult();
                    using var doc = System.Text.Json.JsonDocument.Parse(json);
                    if (doc.RootElement.TryGetProperty("totalUpdates", out var tu) && tu.ValueKind == System.Text.Json.JsonValueKind.Number)
                        updCount = tu.GetInt32();
                    if (doc.RootElement.TryGetProperty("app", out var appEl) && appEl.ValueKind == System.Text.Json.JsonValueKind.Object)
                    {
                        var appHasUp = appEl.TryGetProperty("hasUpdate", out var hu) && hu.ValueKind == System.Text.Json.JsonValueKind.True;
                        var latestVer = appEl.TryGetProperty("latestVersion", out var lv) && lv.ValueKind == System.Text.Json.JsonValueKind.String
                            ? (lv.GetString() ?? "").Trim() : "";
                        if (appHasUp && !string.IsNullOrEmpty(latestVer) && !string.Equals(latestVer, _notifiedAppVersion, StringComparison.OrdinalIgnoreCase))
                        {
                            _notifiedAppVersion = latestVer;
                            notifyNewVer = latestVer;
                        }
                    }
                }
                catch { }
            }
            try
            {
                if (!IsHandleCreated || IsDisposed) return;
                BeginInvoke(new Action(() =>
                {
                    if (IsDisposed) return;
                    if (updCount.HasValue) UpdatePendingBadge(updCount.Value);
                    if (!string.IsNullOrEmpty(notifyNewVer) && !_opts.MainFormE2E && !_opts.GuiVerify && _tray != null)
                    {
                        try
                        {
                            _tray.Visible = true;
                            _balloonActionAppUpdate = true;
                            _tray.ShowBalloonTip(
                                6000,
                                AppI18n.T("云桥台发现新版本 v" + notifyNewVer, "ClaudeBridge v" + notifyNewVer + " available"),
                                AppI18n.T("点击打开「组件更新」一键下载并自动重启升级", "Click to open Updates and install automatically"),
                                ToolTipIcon.Info);
                        }
                        catch { }
                    }
                    var portUp = ServiceManager.PortListening(st.UiPort);
                    if (httpReady)
                    {
                        _httpFailStreak = 0;
                    }
                    else if (_httpReady && portUp && ++_httpFailStreak < 2)
                    {
                        // 偶发单次心跳超时且端口仍在监听时不粗暴切回离线遮罩
                        return;
                    }
                    var wasChecked = _httpChecked;
                    var sameReady = _httpReady == httpReady;
                    _httpChecked = true;
                    _httpReady = httpReady;
                    if (sameReady && wasChecked) return;
                    var baseText = httpReady
                        ? "本机服务运行中"
                        : portUp
                            ? "本机服务启动中或异常"
                            : "本机服务未运行";
                    if (!string.IsNullOrEmpty(_lastNote))
                        baseText += " · " + _lastNote;
                    ApplyStatusTone(httpReady, portUp);
                    _status.Text = baseText;
                    UpdateOverlay(httpReady);
                }));
            }
            catch { }
        });
    }
    void UpdateOverlay(bool ready)
    {
        // While the compat upgrade page is showing, never re-cover or hide the WebView
        // (RefreshStatus / the 3s poll would otherwise bring the offline overlay back).
        if (_showingUpgradePage)
        {
            if (_overlay.Visible) _overlay.Visible = false;
            if (!_web.Visible) _web.Visible = true;
            return;
        }
        _overlay.Visible = !ready;
        if (!ready)
        {
            _overlay.BringToFront();
            if (_webviewReady) _web.Visible = false;
            if (_autoStarting || (!_httpChecked && !_opts.MainFormE2E && !_opts.GuiVerify))
            {
                _overlayTitle.Text = _autoStarting ? "正在启动本机服务…" : "正在连接本机服务…";
                _overlayText.Text =
                    "正在拉起本地控制台与 MCP 守护进程，通常只需 2～4 秒。\r\n" +
                    "就绪后将自动进入概览主页，不会自动连接或修改 VPS。";
                _overlayFail.Text = "";
                _overlayFail.Visible = false;
                _overlayBtn.Visible = false;
                return;
            }
            _overlayBtn.Visible = true;
            _overlayTitle.Text = "本机服务还没启动";
            _overlayText.Text =
                "请点下方「启动并开始使用」。\r\n" +
                AppI18n.T("只会在本机启动云桥台服务，不会连接或修改 VPS。\r\n\r\n",
                    "Only starts ClaudeBridge services on this PC — never connects to or changes the VPS.\r\n\r\n") +
                "未配置 → 进入配置向导；已配置 → 进入概览主页，按需手动启动工作台。";
            var fail = _lastFailUi;
            if (string.IsNullOrWhiteSpace(fail))
                fail = _svc.ReadLastFailNote();
            if (!string.IsNullOrWhiteSpace(fail))
            {
                var recovery = "可点下方按钮再试一次。不会自动连接 VPS。";
                var portFail = fail.Contains("端口") || fail.Contains("占用") || fail.Contains("退出码 4");
                if (portFail)
                    recovery = "端口被占用时，请先点下方「启动」重试；仍失败再点「更多 → 查看日志」。一般不必手动结束进程。重试是安全的，不会自动连接 VPS。";
                _overlayFail.Text = "上次启动未成功：\r\n" + fail + "\r\n\r\n" + recovery;
                _overlayFail.Visible = true;
            }
            else
            {
                _overlayFail.Text = "";
                _overlayFail.Visible = false;
            }
        }
        else
        {
            _web.Visible = true;
        }
    }
    Form CreateLogsForm()
    {
        var text = _svc.ReadRedactedLogs();
        var f = new Form
        {
            Text = AppBrand.Name + " 日志（已脱敏）",
            Width = 900,
            Height = 600,
            StartPosition = FormStartPosition.CenterParent,
            Font = new Font("Consolas", 9F),
            ShowInTaskbar = false
        };
        UiTheme.ApplyDarkForm(f);
        var tb = new TextBox
        {
            Name = "taktLogsBox",
            Multiline = true,
            ReadOnly = true,
            ScrollBars = ScrollBars.Both,
            Dock = DockStyle.Fill,
            Text = string.IsNullOrWhiteSpace(text) ? "(暂无日志)" : text,
            WordWrap = false,
            BackColor = UiTheme.Card,
            ForeColor = UiTheme.Text,
            BorderStyle = BorderStyle.None
        };
        f.Controls.Add(tb);
        UiTheme.AttachDarkCaption(f);
        return f;
    }
    void ShowLogs()
    {
        using var f = CreateLogsForm();
        f.ShowDialog(this);
    }
    async Task StopAsync()
    {
        var confirm = UiTheme.ShowDarkMessage(this, "确认停止",
            "确认停止「本工具」在本机的服务？\n不会连接或修改你的 VPS，也不会删除配置。",
            MessageBoxButtons.YesNo);
        if (confirm != DialogResult.Yes)
        {
            _lastNote = "已取消停止";
            RefreshStatus();
            return;
        }
        _compatProbeCache = null;
        _svc.StopServices();
        await Task.Delay(500);
        _lastNote = "已请求停止（仅本工具 PID；请以下方实时状态为准）";
        RefreshStatus();
        // If still ready, make that obvious — do not pretend stopped.
        if (_svc.IsReady())
        {
            _lastNote = "已发停止请求，但健康检查仍通过（可能停止失败或非本工具实例）";
            RefreshStatus();
        }
    }

    void OnWebMessage(object? sender, CoreWebView2WebMessageReceivedEventArgs e)
    {
        try
        {
            // Prefer string payload. Object postMessage fails TryGetWebMessageAsString
            // ("Value does not fall within the expected range") — fall back to JSON.
            string? raw = null;
            try { raw = e.TryGetWebMessageAsString(); }
            catch (Exception)
            {
                try { raw = e.WebMessageAsJson; }
                catch { return; }
            }
            if (string.IsNullOrWhiteSpace(raw))
            {
                try { raw = e.WebMessageAsJson; } catch { return; }
            }
            if (string.IsNullOrWhiteSpace(raw)) return;
            raw = raw.Trim();
            // WebMessageAsJson quotes a string payload: "\"{...}\"" → unwrap once.
            if (raw.Length >= 2 && raw[0] == '"' && raw[^1] == '"')
            {
                try { raw = System.Text.Json.JsonSerializer.Deserialize<string>(raw) ?? raw; }
                catch { }
            }
            string? type = null;
            string route = "vps";
            if (raw == "takt-confirm-upgrade" || raw == "takt-show-upgrade")
                type = raw;
            else
            {
                try
                {
                    using var doc = System.Text.Json.JsonDocument.Parse(raw);
                    type = doc.RootElement.TryGetProperty("type", out var tp) ? tp.GetString() : "";
                    if (doc.RootElement.TryGetProperty("route", out var rt) && rt.ValueKind == System.Text.Json.JsonValueKind.String)
                        route = string.IsNullOrWhiteSpace(rt.GetString()) ? "vps" : rt.GetString()!;
                }
                catch
                {
                    _status.Text = "未知网页消息：" + raw.Substring(0, Math.Min(40, raw.Length));
                    return;
                }
            }
            if (type == "takt-confirm-upgrade")
            {
                if (_upgradeBusy || _upgradeChoice == "later") return;
                _upgradeBusy = true;
                _upgradeChoice = "confirm";
                _lastNote = "已收到确认，准备重启本工具服务…";
                RefreshStatus();
                _ = Safe(ConfirmUpgradeRestartAsync);
            }
            else if (type == "takt-upgrade-later")
            {
                if (_upgradeBusy || _upgradeChoice == "confirm") return;
                _upgradeChoice = "later";
                _lastNote = "已保留当前本机服务";
                RefreshStatus();
            }
            else if (type == "takt-show-upgrade")
            {
                _ = Safe(async () =>
                {
                    _compatProbeCache = null;
                    var st = _svc.IsReady() ? _svc.ReadStatus() : _svc.StartServices();
                    await ShowCompatUpgradePageAsync(_svc.ProbeRequiredAssets(st));
                });
            }
            else if (type == "takt-open-ssh")
            {
                var cmd = "";
                try
                {
                    using var doc = System.Text.Json.JsonDocument.Parse(raw);
                    if (doc.RootElement.TryGetProperty("cmd", out var c) && c.ValueKind == System.Text.Json.JsonValueKind.String)
                        cmd = c.GetString() ?? "";
                }
                catch { }
                if (string.IsNullOrWhiteSpace(cmd))
                {
                    _lastNote = "没有可用的 SSH 命令";
                    RefreshStatus();
                    return;
                }
                try
                {
                    // Prefer Windows Terminal; fallback to ssh in cmd
                    var psi = new System.Diagnostics.ProcessStartInfo
                    {
                        FileName = "wt.exe",
                        Arguments = "new-tab -- " + cmd,
                        UseShellExecute = true
                    };
                    System.Diagnostics.Process.Start(psi);
                    _lastNote = "已打开 SSH 终端";
                }
                catch
                {
                    try
                    {
                        System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo
                        {
                            FileName = "cmd.exe",
                            Arguments = "/k " + cmd,
                            UseShellExecute = true
                        });
                        _lastNote = "已打开 SSH 终端（cmd）";
                    }
                    catch (Exception ex)
                    {
                        _lastNote = "打开终端失败：" + ex.Message;
                    }
                }
                RefreshStatus();
            }
            else if (type == "takt-open-rdp")
            {
                try
                {
                    System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo
                    {
                        FileName = "mstsc.exe",
                        Arguments = "/v:127.0.0.1:13389",
                        UseShellExecute = true
                    });
                    _lastNote = "已启动 mstsc → 127.0.0.1:13389（请先开 SSH 转发）";
                }
                catch (Exception ex)
                {
                    _lastNote = "启动远程桌面失败：" + ex.Message;
                }
                RefreshStatus();
            }
            else if (type == "welcome-start" || type == "welcome-continue" || type == "welcome-ready")
            {
                if (WizardBusyBlocks(type == "welcome-continue" ? "继续上次" : (type == "welcome-ready" ? "快速接入" : "开始配置"))) return;
                var path = type == "welcome-continue"
                    ? "/wizard.html?continue=1&from=welcome"
                    : type == "welcome-ready"
                        ? "/wizard.html?fresh=1&route=" + Uri.EscapeDataString(route) + "&mode=ready&from=welcome"
                        : "/wizard.html?fresh=1&route=" + Uri.EscapeDataString(route) + "&from=welcome";
                _lastNote = type == "welcome-continue"
                    ? "继续上次配置"
                    : (type == "welcome-ready"
                        ? ("环境已配好 · 快速接入（" + route + "）")
                        : ("开始配置（从头 · " + route + "）"));
                RefreshStatus();
                SetNavSelected("wizard");
                // Skip ProbeRequiredAssets here: welcome already loaded from the same server.
                // Full OpenAppPageAsync probe can race the in-page location.assign and flash upgrade UI.
                _ = Safe(async () =>
                {
                    if (!_svc.IsReady())
                    {
                        UpdateOverlay(false);
                        return;
                    }
                    var st = _svc.ReadStatus();
                    var url = st.UiUrl.TrimEnd('/') + path;
                    await EnsureWebViewAsync();
                    if (_webviewReady) await NavigateAsync(url);
                });
            }
            else if (type == "takt-setup-done")
            {
                // Wizard finished: leave setup chrome, keep shell on companion pages.
                _wizardBusy = false;
                _wizardBusyLabel = "";
                var openBrowser = false;
                try
                {
                    using var doc = System.Text.Json.JsonDocument.Parse(raw);
                    if (doc.RootElement.TryGetProperty("openBrowser", out var ob))
                        openBrowser = ob.ValueKind == System.Text.Json.JsonValueKind.True;
                }
                catch { }
                _ = Safe(() => EnterDailyModeAsync(null, openBrowser));
            }
            else if (type == "takt-open-workbench")
            {
                // Finish / reopen while busy may still be on — must not block.
                _wizardBusy = false;
                _wizardBusyLabel = "";
                string? preferUrl = null;
                try
                {
                    using var doc = System.Text.Json.JsonDocument.Parse(raw);
                    if (doc.RootElement.TryGetProperty("url", out var u) && u.ValueKind == System.Text.Json.JsonValueKind.String)
                        preferUrl = u.GetString();
                }
                catch { }
                _ = Safe(async () =>
                {
                    if (_setupMode) ApplyShellMode(setup: false);
                    // Only reopen CloudCLI URLs directly; never DockTerm / stay=1 workbench.
                    if (!string.IsNullOrWhiteSpace(preferUrl) && IsCloudCliUrl(preferUrl))
                    {
                        try
                        {
                            OpenUrlInSystemBrowser(preferUrl!);
                            PostOpenWorkbenchResult(true, preferUrl!, "cloudcli", "已在系统默认浏览器重新唤起工作台。", null);
                        }
                        catch (Exception ex)
                        {
                            PostOpenWorkbenchResult(false, preferUrl!, null, null, ex.Message);
                            throw;
                        }
                        SetNavSelected("home");
                        return;
                    }
                    await OpenWorkbenchInBrowserAsync();
                });
            }
            else if (type == "takt-updates-count")
            {
                var cnt = 0;
                try
                {
                    using var doc = System.Text.Json.JsonDocument.Parse(raw);
                    if (doc.RootElement.TryGetProperty("count", out var cEl) && cEl.ValueKind == System.Text.Json.JsonValueKind.Number)
                        cnt = cEl.GetInt32();
                }
                catch { }
                UpdatePendingBadge(cnt);
            }
            else if (type == "takt-pick-folder" || type == "takt-pick-file")
            {
                var reqId = "";
                var title = type == "takt-pick-folder" ? "选择文件夹" : "选择可执行文件";
                var initialDir = "";
                var filter = "可执行文件 (*.exe;*.bat;*.cmd)|*.exe;*.bat;*.cmd|所有文件 (*.*)|*.*";
                try
                {
                    using var doc = System.Text.Json.JsonDocument.Parse(raw);
                    if (doc.RootElement.TryGetProperty("reqId", out var rEl) && rEl.ValueKind == System.Text.Json.JsonValueKind.String)
                        reqId = rEl.GetString() ?? "";
                    if (doc.RootElement.TryGetProperty("title", out var tEl) && tEl.ValueKind == System.Text.Json.JsonValueKind.String && !string.IsNullOrWhiteSpace(tEl.GetString()))
                        title = tEl.GetString()!;
                    if (doc.RootElement.TryGetProperty("initialDir", out var iEl) && iEl.ValueKind == System.Text.Json.JsonValueKind.String)
                        initialDir = (iEl.GetString() ?? "").Trim().Trim('"');
                    if (doc.RootElement.TryGetProperty("filter", out var fEl) && fEl.ValueKind == System.Text.Json.JsonValueKind.String && !string.IsNullOrWhiteSpace(fEl.GetString()))
                        filter = fEl.GetString()!;
                }
                catch { }
                var isFolder = type == "takt-pick-folder";
                BeginInvoke(new Action(() =>
                {
                    string? picked = null;
                    bool cancelled = true;
                    try
                    {
                        if (isFolder)
                        {
                            using var dlg = new FolderBrowserDialog
                            {
                                Description = title,
                                UseDescriptionForTitle = true,
                                ShowNewFolderButton = true
                            };
                            if (!string.IsNullOrWhiteSpace(initialDir) && Directory.Exists(initialDir))
                                dlg.InitialDirectory = initialDir;
                            if (dlg.ShowDialog(this) == DialogResult.OK && !string.IsNullOrWhiteSpace(dlg.SelectedPath))
                            {
                                picked = dlg.SelectedPath;
                                cancelled = false;
                            }
                        }
                        else
                        {
                            using var dlg = new OpenFileDialog
                            {
                                Title = title,
                                Filter = filter,
                                CheckFileExists = true
                            };
                            if (!string.IsNullOrWhiteSpace(initialDir))
                            {
                                if (File.Exists(initialDir))
                                {
                                    dlg.InitialDirectory = Path.GetDirectoryName(initialDir) ?? "";
                                    dlg.FileName = Path.GetFileName(initialDir);
                                }
                                else if (Directory.Exists(initialDir))
                                {
                                    dlg.InitialDirectory = initialDir;
                                }
                            }
                            if (dlg.ShowDialog(this) == DialogResult.OK && !string.IsNullOrWhiteSpace(dlg.FileName))
                            {
                                picked = dlg.FileName;
                                cancelled = false;
                            }
                        }
                    }
                    catch { }
                    try
                    {
                        var payload = System.Text.Json.JsonSerializer.Serialize(new
                        {
                            type = "takt-pick-result",
                            reqId,
                            ok = !cancelled && !string.IsNullOrEmpty(picked),
                            cancelled,
                            path = picked ?? ""
                        });
                        _web.CoreWebView2?.PostWebMessageAsJson(payload);
                    }
                    catch { }
                }));
            }
            else if (type == "takt-show-logs")
            {
                BeginInvoke(new Action(ShowLogs));
            }
            else if (type == "takt-stop-service")
            {
                _ = Safe(StopAsync);
            }
            else if (type == "takt-open-external")
            {
                string? url = null;
                try
                {
                    using var doc = System.Text.Json.JsonDocument.Parse(raw);
                    if (doc.RootElement.TryGetProperty("url", out var u) && u.ValueKind == System.Text.Json.JsonValueKind.String)
                        url = u.GetString();
                }
                catch { }
                if (!string.IsNullOrWhiteSpace(url))
                {
                    try
                    {
                        Process.Start(new ProcessStartInfo(url) { UseShellExecute = true });
                        _lastNote = "已用系统浏览器打开当前页";
                    }
                    catch (Exception ex)
                    {
                        _lastNote = "打开失败：" + ex.Message;
                    }
                    RefreshStatus();
                }
                else
                {
                    OpenExternal();
                }
            }
            else if (type == "takt-wizard-busy")
            {
                bool on = false;
                string label = "";
                try
                {
                    using var doc2 = System.Text.Json.JsonDocument.Parse(raw);
                    if (doc2.RootElement.TryGetProperty("on", out var onEl))
                        on = onEl.ValueKind == System.Text.Json.JsonValueKind.True
                            || (onEl.ValueKind == System.Text.Json.JsonValueKind.String && string.Equals(onEl.GetString(), "true", StringComparison.OrdinalIgnoreCase));
                    if (doc2.RootElement.TryGetProperty("label", out var lEl) && lEl.ValueKind == System.Text.Json.JsonValueKind.String)
                        label = lEl.GetString() ?? "";
                }
                catch { }
                _wizardBusy = on;
                if (on)
                {
                    _wizardBusyLabel = label ?? "";
                    _lastNote = string.IsNullOrWhiteSpace(label) ? "向导正在进行，请稍候。冲突操作已暂时屏蔽。" : label;
                }
                else
                {
                    var prevLabel = _wizardBusyLabel ?? "";
                    if (!string.IsNullOrEmpty(_lastNote) &&
                        (_lastNote == prevLabel
                         || _lastNote == label
                         || _lastNote.StartsWith("正在", StringComparison.Ordinal)
                         || _lastNote.Contains("向导正在", StringComparison.Ordinal)
                         || _lastNote.Contains("冲突操作已暂时屏蔽", StringComparison.Ordinal)
                         || _lastNote.Contains("请稍候", StringComparison.Ordinal)))
                        _lastNote = "";
                    _wizardBusyLabel = "";
                }
                RefreshStatus();
            }
        }
        catch (Exception ex)
        {
            _status.Text = "消息处理错误：" + ex.Message;
        }
    }

    void OnNavCompleted(object? sender, CoreWebView2NavigationCompletedEventArgs e)
    {
        try
        {
            if (_showingUpgradePage) return;
            var url = _web.CoreWebView2?.Source ?? "";
            if (url.StartsWith("data:", StringComparison.OrdinalIgnoreCase) ||
                url.Equals("about:blank", StringComparison.OrdinalIgnoreCase) ||
                url.IndexOf("upgrade-required.html", StringComparison.OrdinalIgnoreCase) >= 0)
                return;
            if (!e.IsSuccess)
            {
                // A superseded navigation (common when warming then NavigateToString)
                // must not start a competing error-page NavigateToString.
                if (e.WebErrorStatus == CoreWebView2WebErrorStatus.OperationCanceled ||
                    e.WebErrorStatus == CoreWebView2WebErrorStatus.ConnectionAborted)
                    return;
                _ = ShowNavErrorPageAsync(url, "导航失败：" + e.WebErrorStatus);
                return;
            }
            SyncNavHighlight(url);
            _ = EnsureShellHostMarkerAsync();
            // Detect plain "Not found" body from old server
            _ = InspectNotFoundAsync(url);
        }
        catch { }
    }

    async Task EnsureShellHostMarkerAsync()
    {
        try
        {
            if (_web.CoreWebView2 is null) return;
            // Inline CSS so hide-nav works even if /claudebridge-shell.css is cached/missing.
            await _web.CoreWebView2.ExecuteScriptAsync(
                "(function(){try{" +
                "document.documentElement.classList.add('takt-shell');" +
                "if(document.body)document.body.classList.add('takt-shell');" +
                "if(!document.getElementById('taktShellInlineCss')){" +
                "var s=document.createElement('style');s.id='taktShellInlineCss';" +
                "s.textContent=" +
                "'html.takt-shell nav.appnav,html.takt-shell #taktAppNav,html.takt-shell #appnav{display:none!important}" +
                "html.takt-shell .rail{display:none!important}" +
                "html.takt-shell .layout{grid-template-columns:1fr!important}';" +
                "(document.head||document.documentElement).appendChild(s);}" +
                "if(!document.querySelector('link[data-takt-shell]')){" +
                "var l=document.createElement('link');l.rel='stylesheet';l.href='/claudebridge-shell.css?shell2';l.setAttribute('data-takt-shell','1');" +
                "(document.head||document.documentElement).appendChild(l);}" +
                "}catch(e){}})();");
        }
        catch { }
    }

    async Task InspectNotFoundAsync(string url)
    {
        try
        {
            if (_showingUpgradePage) return;
            if (string.Equals(_urlBox.Text, "(upgrade-required)", StringComparison.Ordinal)) return;
            var src = _web.CoreWebView2?.Source ?? "";
            if (src.StartsWith("data:", StringComparison.OrdinalIgnoreCase) ||
                src.Equals("about:blank", StringComparison.OrdinalIgnoreCase) ||
                src.IndexOf("upgrade-required.html", StringComparison.OrdinalIgnoreCase) >= 0 ||
                src.IndexOf("takt.local", StringComparison.OrdinalIgnoreCase) >= 0)
                return;
            // Exact bare 404 body only — never substring-match explanatory Chinese pages.
            if (_web.CoreWebView2 is null) return;
            var body = await _web.CoreWebView2.ExecuteScriptAsync(
                "(function(){var t=(document.body&&document.body.innerText||'').trim(); return t;})()");
            if (body is null) return;
            // ExecuteScriptAsync returns a JSON string literal, e.g. ""Not found"".
            var text = System.Text.Json.JsonSerializer.Deserialize<string>(body) ?? "";
            text = text.Trim();
            if (!string.Equals(text, "Not found", StringComparison.OrdinalIgnoreCase))
                return;
            var st = _svc.ReadStatus();
            await ShowCompatUpgradePageAsync(_svc.ProbeRequiredAssets(st));
        }
        catch { }
    }




    void TraceUpgrade(string s)
    {
        _lastNote = s;
        try
        {
            if (_opts.MainFormE2E && !string.IsNullOrWhiteSpace(_opts.GuiVerifyOutDir))
            {
                Directory.CreateDirectory(_opts.GuiVerifyOutDir);
                File.AppendAllText(Path.Combine(_opts.GuiVerifyOutDir, "mainform-e2e.log"),
                    DateTime.Now.ToString("HH:mm:ss.fff") + " ShowCompat: " + s + Environment.NewLine);
            }
        }
        catch { }
    }

    async Task WarmWebViewForStringNavAsync()
    {
        if (_web.CoreWebView2 is null) return;
        var sw = Stopwatch.StartNew();
        try
        {
            await NavigateAndWaitAsync("about:blank", 4000);
            TraceUpgrade("warm ok " + sw.ElapsedMilliseconds + "ms");
        }
        catch (Exception ex)
        {
            TraceUpgrade("warm skip " + sw.ElapsedMilliseconds + "ms " + ex.Message);
        }
    }

    async Task NavigateToStringAndWaitAsync(string html, int timeoutMs)
    {
        if (_web.CoreWebView2 is null)
            throw new InvalidOperationException("WebView2 尚未就绪");
        var tcs = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        void Handler(object? sender, CoreWebView2NavigationCompletedEventArgs e)
        {
            try { _web.CoreWebView2.NavigationCompleted -= Handler; } catch { }
            tcs.TrySetResult(e.IsSuccess);
        }
        _web.CoreWebView2.NavigationCompleted += Handler;
        try
        {
            _web.CoreWebView2.NavigateToString(html);
            var finished = await Task.WhenAny(tcs.Task, Task.Delay(timeoutMs));
            if (finished != tcs.Task)
            {
                try { _web.CoreWebView2.NavigationCompleted -= Handler; } catch { }
                TraceUpgrade("NavigateToString wait timeout " + timeoutMs + "ms");
                return;
            }
            TraceUpgrade("NavigateToString completed ok=" + await tcs.Task);
        }
        catch (Exception ex)
        {
            try { _web.CoreWebView2.NavigationCompleted -= Handler; } catch { }
            TraceUpgrade("NavigateToString error " + ex.Message);
        }
    }

    async Task NavigateAndWaitAsync(string url, int timeoutMs)
    {
        if (_web.CoreWebView2 is null)
            throw new InvalidOperationException("WebView2 尚未就绪");
        var tcs = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        void Handler(object? sender, CoreWebView2NavigationCompletedEventArgs e)
        {
            _web.CoreWebView2.NavigationCompleted -= Handler;
            tcs.TrySetResult(e.IsSuccess);
        }
        _web.CoreWebView2.NavigationCompleted += Handler;
        try
        {
            _web.CoreWebView2.Navigate(url);
            var finished = await Task.WhenAny(tcs.Task, Task.Delay(timeoutMs));
            if (finished != tcs.Task)
            {
                try { _web.CoreWebView2.NavigationCompleted -= Handler; } catch { }
                throw new TimeoutException("导航等待超时: " + url);
            }
            if (!await tcs.Task)
                throw new InvalidOperationException("导航失败: " + url);
        }
        catch
        {
            try { _web.CoreWebView2.NavigationCompleted -= Handler; } catch { }
            throw;
        }
    }

    async Task<string?> ExecuteScriptTimedAsync(string js, int timeoutMs)
    {
        if (_web.CoreWebView2 is null) return null;
        var op = _web.CoreWebView2.ExecuteScriptAsync(js);
        var finished = await Task.WhenAny(op, Task.Delay(timeoutMs));
        if (finished != op) return null;
        return await op;
    }

    void OpenExternal()
    {
        var st = _svc.ReadStatus();
        if (string.IsNullOrWhiteSpace(st.UiUrl)) throw new InvalidOperationException("尚无 URL");
        Process.Start(new ProcessStartInfo(st.UiUrl) { UseShellExecute = true });
    }

    void OnNavStarting(object? sender, CoreWebView2NavigationStartingEventArgs e)
    {
        try
        {
            // Keep CloudCLI out of the tool WebView; open OS browser instead.
            // Root "/" is now the CloudCLI diagnostic page — allow it in-window.
            if (_opts.MainFormE2E) return;
            if (e.IsRedirected) return;
            var isCli = IsCloudCliUrl(e.Uri);
            if (!isCli) return;
            e.Cancel = true;
            OpenUrlInSystemBrowser(e.Uri);
            _lastNote = "CloudCLI 已在系统浏览器打开 · 本窗口只做日常工具";
            RefreshStatus();
            SetNavSelected("home");
            var cur = _web.CoreWebView2?.Source ?? "";
            if (IsCloudCliUrl(cur) || string.IsNullOrWhiteSpace(cur) || cur.StartsWith("about:", StringComparison.OrdinalIgnoreCase))
            {
                var st = _svc.ReadStatus();
                var companion = (st.UiUrl ?? "http://127.0.0.1:3080").TrimEnd('/') + "/home.html";
                _ = Safe(async () =>
                {
                    await EnsureWebViewAsync();
                    if (_webviewReady) await NavigateAsync(companion);
                    SetNavSelected("home");
                });
            }
        }
        catch (Exception ex)
        {
            _lastNote = "打开工作台失败：" + ex.Message;
            RefreshStatus();
        }
    }
}
