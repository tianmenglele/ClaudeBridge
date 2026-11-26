using System.Drawing;
using System.Runtime.InteropServices;

namespace ClaudeBridge;

/// <summary>
/// Compact dark tray popup (260×182): status / ports / dirs / uptime + three actions.
/// </summary>
sealed class TrayPopupForm : Form
{
    readonly Label _title = new();
    readonly Label _statusBadge = new();
    readonly Label _portsLine = new();
    readonly Label _metaLine = new();
    readonly Label _tipFooter = new();
    readonly Button _btnShow;
    readonly Button _btnWork;
    readonly Button _btnExit;
    readonly Action _onShowMain;
    readonly Action _onOpenWorkbench;
    readonly Action _onExit;

    public long LastDeactivatedTick { get; private set; }

    public TrayPopupForm(Action onShowMain, Action onOpenWorkbench, Action onExit)
    {
        _onShowMain = onShowMain;
        _onOpenWorkbench = onOpenWorkbench;
        _onExit = onExit;

        FormBorderStyle = FormBorderStyle.None;
        ShowInTaskbar = false;
        TopMost = true;
        var popIcon = AppIcon.LoadFormIcon();
        Icon = popIcon;
        FormClosed += (_, _) => { try { popIcon.Dispose(); } catch { } };
        StartPosition = FormStartPosition.Manual;
        KeyPreview = true;
        AutoScaleMode = AutoScaleMode.Dpi;
        ClientSize = new Size(260, 182);
        BackColor = UiTheme.LineAcc;
        ForeColor = UiTheme.Text;
        Font = new Font("Microsoft YaHei UI", 8.5F);
        Padding = new Padding(1);

        var root = new Panel
        {
            Dock = DockStyle.Fill,
            BackColor = UiTheme.Card,
            Padding = new Padding(12, 11, 12, 11),
        };

        var header = new Panel { Dock = DockStyle.Top, Height = 26, BackColor = UiTheme.Card };
        _title.Dock = DockStyle.Fill;
        _title.ForeColor = UiTheme.Text;
        _title.BackColor = UiTheme.Card;
        _title.Font = new Font("Microsoft YaHei UI", 9.5F, FontStyle.Bold);
        _title.TextAlign = ContentAlignment.MiddleLeft;
        _statusBadge.Dock = DockStyle.Right;
        _statusBadge.Width = 84;
        _statusBadge.TextAlign = ContentAlignment.MiddleRight;
        _statusBadge.Font = new Font("Microsoft YaHei UI", 8F, FontStyle.Bold);
        _statusBadge.BackColor = UiTheme.Card;
        _statusBadge.ForeColor = UiTheme.Ok;
        header.Controls.Add(_title);
        header.Controls.Add(_statusBadge);

        var infoBox = new Panel
        {
            Dock = DockStyle.Top,
            Height = 76,
            BackColor = Color.FromArgb(14, 18, 28),
            Padding = new Padding(10, 9, 10, 8),
        };
        infoBox.Paint += (_, e) =>
        {
            using var pen = new Pen(UiTheme.Line);
            e.Graphics.DrawRectangle(pen, 0, 0, infoBox.Width - 1, infoBox.Height - 1);
        };

        _portsLine.Dock = DockStyle.Top;
        _portsLine.Height = 26;
        _portsLine.ForeColor = UiTheme.AccHi;
        _portsLine.BackColor = Color.FromArgb(14, 18, 28);
        _portsLine.Font = new Font("Consolas", 8.5F, FontStyle.Regular);
        _portsLine.TextAlign = ContentAlignment.MiddleLeft;

        _metaLine.Dock = DockStyle.Fill;
        _metaLine.ForeColor = UiTheme.Muted;
        _metaLine.BackColor = Color.FromArgb(14, 18, 28);
        _metaLine.Font = new Font("Microsoft YaHei UI", 8F, FontStyle.Regular);
        _metaLine.TextAlign = ContentAlignment.MiddleLeft;

        infoBox.Controls.Add(_metaLine);
        infoBox.Controls.Add(_portsLine);

        var spacer = new Panel { Dock = DockStyle.Top, Height = 10, BackColor = UiTheme.Card };

        var btnGrid = new TableLayoutPanel
        {
            Dock = DockStyle.Top,
            Height = 30,
            ColumnCount = 3,
            RowCount = 1,
            BackColor = UiTheme.Card,
            Margin = Padding.Empty,
            Padding = Padding.Empty,
        };
        btnGrid.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 32F));
        btnGrid.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 36F));
        btnGrid.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 32F));
        btnGrid.RowStyles.Add(new RowStyle(SizeType.Absolute, 28));

        _btnShow = MakeActionButton("", primary: false, danger: false, onClick: _onShowMain);
        _btnWork = MakeActionButton("", primary: true, danger: false, onClick: _onOpenWorkbench);
        _btnExit = MakeActionButton("", primary: false, danger: true, onClick: _onExit);
        btnGrid.Controls.Add(_btnShow, 0, 0);
        btnGrid.Controls.Add(_btnWork, 1, 0);
        btnGrid.Controls.Add(_btnExit, 2, 0);

        _tipFooter.Dock = DockStyle.Bottom;
        _tipFooter.Height = 16;
        _tipFooter.ForeColor = Color.FromArgb(95, 108, 130);
        _tipFooter.BackColor = UiTheme.Card;
        _tipFooter.Font = new Font("Microsoft YaHei UI", 7.5F);
        _tipFooter.TextAlign = ContentAlignment.BottomCenter;

        root.Controls.Add(_tipFooter);
        root.Controls.Add(btnGrid);
        root.Controls.Add(spacer);
        root.Controls.Add(infoBox);
        root.Controls.Add(header);
        Controls.Add(root);

        Deactivate += (_, _) => DismissQuietly();
        KeyDown += (_, e) =>
        {
            if (e.KeyCode == Keys.Escape)
            {
                e.Handled = true;
                DismissQuietly();
            }
        };

        ApplyLocale();
    }

    public void ApplyLocale()
    {
        _title.Text = AppI18n.T(AppBrand.Name + " · 守护中", AppBrand.NameEn + " · Watching");
        _btnShow.Text = AppI18n.T("主界面", "Main");
        _btnWork.Text = AppI18n.T("工作台", "Workbench");
        _btnExit.Text = AppI18n.T("安全退出", "Exit");
        _tipFooter.Text = AppI18n.T("右键托盘图标可查看更多操作", "Right-click tray for more");
    }

    protected override CreateParams CreateParams
    {
        get
        {
            var cp = base.CreateParams;
            cp.ExStyle |= 0x00000080; // WS_EX_TOOLWINDOW — hide from Alt+Tab
            return cp;
        }
    }

    Button MakeActionButton(string text, bool primary, bool danger, Action onClick)
    {
        var b = new Button
        {
            Text = text,
            Dock = DockStyle.Fill,
            Height = 28,
            Margin = new Padding(primary ? 4 : 0, 0, primary ? 4 : 0, 0),
            FlatStyle = FlatStyle.Flat,
            BackColor = primary ? Color.FromArgb(36, 62, 110) : Color.FromArgb(26, 34, 48),
            ForeColor = danger ? UiTheme.Danger : UiTheme.Text,
            Font = new Font("Microsoft YaHei UI", 8.25F, primary ? FontStyle.Bold : FontStyle.Regular),
            Cursor = Cursors.Hand,
            TabStop = false,
        };
        b.FlatAppearance.BorderSize = 1;
        b.FlatAppearance.BorderColor = primary ? Color.FromArgb(61, 107, 181) : UiTheme.Line;
        b.FlatAppearance.MouseOverBackColor = danger
            ? Color.FromArgb(92, 34, 42)
            : (primary ? Color.FromArgb(48, 82, 144) : Color.FromArgb(36, 46, 64));
        b.Click += (_, _) =>
        {
            DismissQuietly();
            onClick();
        };
        return b;
    }

    void DismissQuietly()
    {
        if (!Visible) return;
        LastDeactivatedTick = Environment.TickCount64;
        Hide();
    }

    public void ShowNearCursor(bool serviceUp, int uiPort, int cloudCliPort, int dirCount, TimeSpan uptime, int projectCount = 1)
    {
        ApplyLocale();
        _statusBadge.Text = serviceUp
            ? AppI18n.T("● 守护中", "● Watching")
            : AppI18n.T("● 待启动", "● Idle");
        _statusBadge.ForeColor = serviceUp ? UiTheme.Ok : UiTheme.Warn;
        _portsLine.Text = $"UI :{uiPort}  |  CloudCLI :{cloudCliPort}";
        var mins = (int)uptime.TotalMinutes;
        var secs = uptime.Seconds;
        var dur = mins >= 60
            ? $"{(int)uptime.TotalHours:D2}:{uptime.Minutes:D2}:{secs:D2}"
            : $"{mins:D2}:{secs:D2}";
        _metaLine.Text = AppI18n.T(
            $"项目：{Math.Max(1, projectCount)} 个 ({Math.Max(1, dirCount)} 目录)  ·  {dur}",
            $"Projects: {Math.Max(1, projectCount)} ({Math.Max(1, dirCount)} dirs)  ·  {dur}");

        var pt = Cursor.Position;
        var wa = Screen.FromPoint(pt).WorkingArea;
        var x = Math.Max(wa.Left + 8, Math.Min(wa.Right - Width - 8, pt.X - Width / 2));
        var y = Math.Max(wa.Top + 8, Math.Min(wa.Bottom - Height - 8, wa.Bottom - Height - 10));
        Location = new Point(x, y);

        Show();
        Activate();
        try { SetForegroundWindow(Handle); } catch { }
    }

    [DllImport("user32.dll")]
    static extern bool SetForegroundWindow(IntPtr hWnd);
}
