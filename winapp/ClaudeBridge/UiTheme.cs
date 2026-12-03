using System.Drawing;
using System.Linq;
using System.Runtime.InteropServices;
using System.Windows.Forms;

namespace ClaudeBridge;

static class UiTheme
{
    // Linear/Raycast-inspired Obsidian Cobalt dark chrome aligned 1:1 with WebUI.
    public static readonly Color Bg = Color.FromArgb(9, 11, 16);
    public static readonly Color Panel = Color.FromArgb(12, 16, 24);
    public static readonly Color Card = Color.FromArgb(17, 22, 34);
    public static readonly Color Line = Color.FromArgb(29, 37, 53);
    public static readonly Color LineAcc = Color.FromArgb(38, 51, 74);
    public static readonly Color Text = Color.FromArgb(238, 242, 248);
    public static readonly Color Muted = Color.FromArgb(140, 152, 173);
    public static readonly Color Acc = Color.FromArgb(91, 157, 255);
    public static readonly Color AccHi = Color.FromArgb(152, 200, 255);
    public static readonly Color AccDeep = Color.FromArgb(52, 118, 220);
    public static readonly Color AccSoft = Color.FromArgb(24, 38, 64);
    public static readonly Color AccGlow = Color.FromArgb(28, 36, 52);
    public static readonly Color Ok = Color.FromArgb(107, 207, 142);
    public static readonly Color Warn = Color.FromArgb(240, 193, 77);
    public static readonly Color Danger = Color.FromArgb(255, 170, 170);
    public static readonly Color DangerSoft = Color.FromArgb(58, 28, 34);
    public static readonly Color Caption = Color.FromArgb(13, 16, 23);

    public const int CaptionHeight = 38;

    public static void ApplyDarkForm(Form form)
    {
        form.BackColor = Bg;
        form.ForeColor = Text;
        TryImmersiveDarkMode(form);
    }

    /// <summary>
    /// Borderless dark caption + resize edges. DWM immersive dark often stays light
    /// when Windows itself uses a light theme; self-draw keeps chrome matching WebUI.
    /// </summary>
    public static Panel AttachDarkCaption(Form form)
    {
        form.FormBorderStyle = FormBorderStyle.None;
        form.Padding = new Padding(1);
        form.BackColor = Line;

        var caption = new Panel
        {
            Name = "taktDarkCaption",
            Dock = DockStyle.Top,
            Height = CaptionHeight,
            BackColor = Caption,
            Padding = new Padding(10, 0, 2, 0)
        };

        var captionBmp = AppIcon.LoadCaptionBitmap(18);
        PictureBox? iconBox = null;
        if (captionBmp != null)
        {
            iconBox = new PictureBox
            {
                Name = "taktCaptionIcon",
                Dock = DockStyle.Left,
                Width = 24,
                BackColor = Caption,
                Image = captionBmp,
                SizeMode = PictureBoxSizeMode.CenterImage,
                Margin = Padding.Empty,
                Padding = Padding.Empty
            };
            form.FormClosed += (_, _) =>
            {
                try
                {
                    if (iconBox.Image != null)
                    {
                        var img = iconBox.Image;
                        iconBox.Image = null;
                        img.Dispose();
                    }
                }
                catch { }
            };
        }

        // Right button strip first so title never paints under window controls.
        var btnBar = new Panel
        {
            Name = "taktCaptionButtons",
            Dock = DockStyle.Right,
            Width = 46 * 3,
            BackColor = Caption,
            Margin = Padding.Empty,
            Padding = Padding.Empty
        };

        var title = new Label
        {
            Text = form.Text,
            Dock = DockStyle.Fill,
            TextAlign = ContentAlignment.MiddleLeft,
            ForeColor = Color.FromArgb(182, 192, 210),
            BackColor = Caption,
            Font = new Font("Microsoft YaHei UI", 9.5F, FontStyle.Bold),
            Cursor = Cursors.Default,
            AutoEllipsis = true,
            Padding = new Padding(4, 0, 8, 0)
        };
        form.TextChanged += (_, _) => title.Text = form.Text;

        void DragMove(object? s, MouseEventArgs e)
        {
            if (e.Button != MouseButtons.Left) return;
            ReleaseCapture();
            SendMessage(form.Handle, 0xA1, (IntPtr)2, IntPtr.Zero); // WM_NCLBUTTONDOWN, HTCAPTION
        }
        title.MouseDown += DragMove;
        caption.MouseDown += DragMove;
        btnBar.MouseDown += DragMove;
        title.DoubleClick += (_, _) => ToggleMax(form);
        caption.DoubleClick += (_, _) => ToggleMax(form);
        if (iconBox != null)
        {
            iconBox.MouseDown += DragMove;
            iconBox.DoubleClick += (_, _) => ToggleMax(form);
        }

        Button MkBtn(string glyph, Action act, bool danger = false)
        {
            var b = new Button
            {
                Text = glyph,
                Dock = DockStyle.Right,
                Width = 46,
                FlatStyle = FlatStyle.Flat,
                BackColor = Caption,
                ForeColor = danger ? Danger : Text,
                Font = new Font("Segoe UI Symbol", 9F),
                Cursor = Cursors.Hand,
                TabStop = false
            };
            b.FlatAppearance.BorderSize = 0;
            b.FlatAppearance.MouseOverBackColor = danger
                ? Color.FromArgb(180, 50, 50)
                : Color.FromArgb(40, 50, 70);
            b.Click += (_, _) => act();
            return b;
        }

        // Dock.Right lays out last-added first → add Min→Max→Close so Close is far right (Windows order).
        var btnMin = MkBtn("\u2014", () => form.WindowState = FormWindowState.Minimized);
        var btnMax = MkBtn("\u25A1", () => ToggleMax(form));
        var btnClose = MkBtn("\u2715", () => form.Close(), danger: true);
        btnBar.Controls.Add(btnMin);
        btnBar.Controls.Add(btnMax);
        btnBar.Controls.Add(btnClose);

        var capRule = new Panel { Name = "taktCaptionRule", Dock = DockStyle.Bottom, Height = 1, BackColor = LineAcc };
        caption.Controls.Add(title);
        if (iconBox != null) caption.Controls.Add(iconBox);
        caption.Controls.Add(btnBar);
        caption.Controls.Add(capRule);
        title.BringToFront();
        title.Name = "taktCaptionTitle";
        btnClose.Name = "taktCaptionClose";
        btnMax.Name = "taktCaptionMax";
        btnMin.Name = "taktCaptionMin";

        form.Controls.Add(caption);
        caption.BringToFront();

        // Keep resize grips via native NC hit-test on a message filter / WndProc hook.
        var hook = new CaptionNativeWindow(form);
        form.Tag = hook; // keep alive

        void ApplyDwm()
        {
            TryImmersiveDarkMode(form);
            TrySetPreferredAppModeDark();
            // Prefer dark mode attribute variants used across builds.
            try
            {
                var h = form.Handle;
                int one = 1;
                DwmSetWindowAttribute(h, 20, ref one, sizeof(int));
                DwmSetWindowAttribute(h, 19, ref one, sizeof(int));
            }
            catch { }
        }
        if (form.IsHandleCreated) ApplyDwm();
        form.HandleCreated += (_, _) => ApplyDwm();
        form.Shown += (_, _) => ApplyDwm();

        return caption;
    }

    static void ToggleMax(Form form)
    {
        form.WindowState = form.WindowState == FormWindowState.Maximized
            ? FormWindowState.Normal
            : FormWindowState.Maximized;
    }

    public static void StyleToolStrip(ToolStrip ts)
    {
        ts.BackColor = Panel;
        ts.ForeColor = Text;
        ts.Renderer = new DarkToolStripRenderer();
        foreach (ToolStripItem it in ts.Items)
            StyleItem(it);
    }

    static void StyleItem(ToolStripItem it)
    {
        it.ForeColor = Text;
        it.BackColor = Panel;
        if (it is ToolStripDropDownButton dd)
        {
            dd.DropDown.BackColor = Card;
            dd.DropDown.ForeColor = Text;
            foreach (ToolStripItem sub in dd.DropDownItems)
                StyleItem(sub);
        }
        if (it is ToolStripMenuItem mi)
        {
            mi.DropDown.BackColor = Card;
            mi.DropDown.ForeColor = Text;
        }
    }

    public static void StyleLabel(Label lb, bool muted = false)
    {
        lb.BackColor = Panel;
        lb.ForeColor = muted ? Muted : Text;
    }

    public static void StyleOverlay(Panel overlay, Label text, Button btn)
    {
        // Opaque dark fills so CaptureForm/DrawToBitmap keeps Chinese label text.
        overlay.BackColor = Bg;
        text.ForeColor = Muted;
        text.BackColor = Color.Transparent;
        btn.FlatStyle = FlatStyle.Flat;
        btn.FlatAppearance.BorderSize = 0;
        btn.FlatAppearance.MouseOverBackColor = AccHi;
        btn.FlatAppearance.MouseDownBackColor = AccDeep;
        btn.BackColor = Acc;
        btn.ForeColor = Color.FromArgb(6, 12, 22);
        btn.Font = new Font("Microsoft YaHei UI", 10.5F, FontStyle.Bold);
        btn.Cursor = Cursors.Hand;
    }

    /// <summary>
    /// Close-button chooser: Yes = tray, No = exit, Cancel = stay.
    /// </summary>
    public static (DialogResult Result, bool Remember) ShowCloseActionDialog(IWin32Window? owner)
    {
        using var f = new Form
        {
            Text = AppI18n.T("关闭云桥台", "Close ClaudeBridge"),
            FormBorderStyle = FormBorderStyle.None,
            StartPosition = owner is null ? FormStartPosition.CenterScreen : FormStartPosition.CenterParent,
            MinimizeBox = false,
            MaximizeBox = false,
            ShowInTaskbar = false,
            Width = 520,
            Height = 280,
            BackColor = Line,
            ForeColor = Text,
            Font = new Font("Microsoft YaHei UI", 9.5F),
            Padding = new Padding(1)
        };
        var inner = new Panel { Dock = DockStyle.Fill, BackColor = Card, Padding = new Padding(18, 16, 18, 12) };
        var cap = new Label
        {
            Text = AppI18n.T("关闭云桥台", "Close ClaudeBridge"),
            Dock = DockStyle.Top,
            Height = 28,
            ForeColor = Acc,
            BackColor = Card,
            Font = new Font("Microsoft YaHei UI", 10.5F, FontStyle.Bold)
        };
        var body = new Label
        {
            Text = AppI18n.T(
                "点击关闭按钮时，希望退出软件还是最小化到系统托盘？",
                "When you click Close, exit the app or minimize to the system tray?"),
            Dock = DockStyle.Top,
            Height = 52,
            ForeColor = Text,
            BackColor = Card
        };
        var remember = new CheckBox
        {
            Text = AppI18n.T("记住我的选择（可在设置页修改）", "Remember my choice (changeable in Settings)"),
            Dock = DockStyle.Top,
            Height = 32,
            ForeColor = Muted,
            BackColor = Card,
            Checked = false
        };
        var bar = new FlowLayoutPanel
        {
            Dock = DockStyle.Bottom,
            Height = 48,
            FlowDirection = FlowDirection.RightToLeft,
            BackColor = Card,
            Padding = new Padding(0, 8, 0, 0),
            WrapContents = false
        };
        DialogResult result = DialogResult.Cancel;
        Button Mk(string text, DialogResult r, bool primary, bool danger)
        {
            var b = new Button
            {
                Text = text,
                AutoSize = true,
                MinimumSize = new Size(118, 34),
                Height = 34,
                FlatStyle = FlatStyle.Flat,
                BackColor = primary ? Acc : (danger ? Color.FromArgb(140, 48, 48) : Panel),
                ForeColor = primary ? Color.FromArgb(8, 16, 24) : Text,
                Margin = new Padding(8, 0, 0, 0),
                Cursor = Cursors.Hand
            };
            b.FlatAppearance.BorderColor = Line;
            b.Click += (_, _) => { result = r; f.Close(); };
            bar.Controls.Add(b);
            return b;
        }
        // RightToLeft: first added appears rightmost
        Mk(AppI18n.T("取消", "Cancel"), DialogResult.Cancel, false, false);
        Mk(AppI18n.T("退出软件", "Exit app"), DialogResult.No, false, true);
        var primary = Mk(AppI18n.T("最小化到托盘", "Minimize to tray"), DialogResult.Yes, true, false);
        f.AcceptButton = primary;
        f.CancelButton = bar.Controls.OfType<Button>().FirstOrDefault(b => b.Text.Contains("取消") || b.Text.Contains("Cancel"));
        inner.Controls.Add(bar);
        inner.Controls.Add(remember);
        inner.Controls.Add(body);
        inner.Controls.Add(cap);
        f.Controls.Add(inner);
        TryImmersiveDarkMode(f);
        f.ShowDialog(owner);
        return (result, remember.Checked);
    }

    public static DialogResult ShowDarkMessage(IWin32Window? owner, string title, string body, MessageBoxButtons buttons = MessageBoxButtons.OK)
    {
        using var f = new Form
        {
            Text = title,
            FormBorderStyle = FormBorderStyle.None,
            StartPosition = owner is null ? FormStartPosition.CenterScreen : FormStartPosition.CenterParent,
            MinimizeBox = false,
            MaximizeBox = false,
            ShowInTaskbar = false,
            Width = 520,
            Height = 300,
            BackColor = Line,
            ForeColor = Text,
            Font = new Font("Microsoft YaHei UI", 9.5F),
            Padding = new Padding(1)
        };
        var inner = new Panel { Dock = DockStyle.Fill, BackColor = Card, Padding = new Padding(16) };
        var cap = new Label
        {
            Text = title,
            Dock = DockStyle.Top,
            Height = 28,
            ForeColor = Acc,
            BackColor = Card,
            Font = new Font("Microsoft YaHei UI", 10F, FontStyle.Bold)
        };
        var tb = new TextBox
        {
            Multiline = true,
            ReadOnly = true,
            BorderStyle = BorderStyle.None,
            Dock = DockStyle.Fill,
            BackColor = Card,
            ForeColor = Text,
            Text = body,
            ScrollBars = ScrollBars.Vertical
        };
        var bar = new FlowLayoutPanel
        {
            Dock = DockStyle.Bottom,
            Height = 44,
            FlowDirection = FlowDirection.RightToLeft,
            BackColor = Card,
            Padding = new Padding(0, 8, 0, 0)
        };
        DialogResult result = DialogResult.OK;
        void AddBtn(string text, DialogResult r, bool primary)
        {
            var b = new Button
            {
                Text = text,
                Width = 100,
                Height = 32,
                DialogResult = r,
                FlatStyle = FlatStyle.Flat,
                BackColor = primary ? Acc : Panel,
                ForeColor = primary ? Color.FromArgb(8, 16, 24) : Text,
                Margin = new Padding(8, 0, 0, 0)
            };
            b.FlatAppearance.BorderColor = Line;
            b.Click += (_, _) => { result = r; f.Close(); };
            bar.Controls.Add(b);
            if (primary) f.AcceptButton = b;
        }
        if (buttons == MessageBoxButtons.YesNo)
        {
            AddBtn("否", DialogResult.No, false);
            AddBtn("是", DialogResult.Yes, true);
        }
        else if (buttons == MessageBoxButtons.OKCancel)
        {
            AddBtn("取消", DialogResult.Cancel, false);
            AddBtn("确定", DialogResult.OK, true);
        }
        else if (buttons == MessageBoxButtons.YesNoCancel)
        {
            AddBtn("取消", DialogResult.Cancel, false);
            AddBtn("否", DialogResult.No, false);
            AddBtn("是", DialogResult.Yes, true);
        }
        else
        {
            AddBtn("知道了", DialogResult.OK, true);
        }
        inner.Controls.Add(tb);
        inner.Controls.Add(bar);
        inner.Controls.Add(cap);
        f.Controls.Add(inner);
        TryImmersiveDarkMode(f);
        f.ShowDialog(owner);
        return result;
    }

    /// <summary>
    /// CloudCLI ensure failure dialog: Retry / copy-without-close / Cancel.
    /// Returns DialogResult.Retry or DialogResult.Cancel.
    /// </summary>
    public static DialogResult ShowCloudcliDiagDialog(IWin32Window? owner, string title, string diagBody)
    {
        using var f = new Form
        {
            Text = title,
            FormBorderStyle = FormBorderStyle.None,
            StartPosition = owner is null ? FormStartPosition.CenterScreen : FormStartPosition.CenterParent,
            MinimizeBox = false,
            MaximizeBox = false,
            ShowInTaskbar = false,
            Width = 560,
            Height = 380,
            BackColor = Line,
            ForeColor = Text,
            Font = new Font("Microsoft YaHei UI", 9.5F),
            Padding = new Padding(1)
        };
        var inner = new Panel { Dock = DockStyle.Fill, BackColor = Card, Padding = new Padding(16) };
        var cap = new Label
        {
            Text = string.IsNullOrWhiteSpace(title) ? "CloudCLI 不可用" : title,
            Dock = DockStyle.Top,
            Height = 28,
            ForeColor = Acc,
            BackColor = Card,
            Font = new Font("Microsoft YaHei UI", 10F, FontStyle.Bold)
        };
        var tb = new TextBox
        {
            Multiline = true,
            ReadOnly = true,
            BorderStyle = BorderStyle.None,
            Dock = DockStyle.Fill,
            BackColor = Card,
            ForeColor = Text,
            Text = diagBody ?? "",
            ScrollBars = ScrollBars.Vertical
        };
        var bar = new FlowLayoutPanel
        {
            Dock = DockStyle.Bottom,
            Height = 48,
            FlowDirection = FlowDirection.RightToLeft,
            BackColor = Card,
            Padding = new Padding(0, 8, 0, 0)
        };
        DialogResult result = DialogResult.Cancel;

        var btnClose = new Button
        {
            Text = "关闭",
            Width = 88,
            Height = 32,
            FlatStyle = FlatStyle.Flat,
            BackColor = Panel,
            ForeColor = Text,
            Margin = new Padding(8, 0, 0, 0)
        };
        btnClose.FlatAppearance.BorderColor = Line;
        btnClose.Click += (_, _) => { result = DialogResult.Cancel; f.Close(); };

        var btnCopy = new Button
        {
            Text = "复制诊断信息",
            Width = 128,
            Height = 32,
            FlatStyle = FlatStyle.Flat,
            BackColor = Panel,
            ForeColor = Text,
            Margin = new Padding(8, 0, 0, 0)
        };
        btnCopy.FlatAppearance.BorderColor = Line;
        btnCopy.Click += (_, _) =>
        {
            try
            {
                Clipboard.SetText(diagBody ?? "");
                btnCopy.Text = "已复制";
            }
            catch
            {
                btnCopy.Text = "复制失败";
            }
        };

        var btnRetry = new Button
        {
            Text = "立即重试",
            Width = 100,
            Height = 32,
            FlatStyle = FlatStyle.Flat,
            BackColor = Acc,
            ForeColor = Color.FromArgb(8, 16, 24),
            Margin = new Padding(8, 0, 0, 0)
        };
        btnRetry.FlatAppearance.BorderColor = Line;
        btnRetry.Click += (_, _) => { result = DialogResult.Retry; f.Close(); };

        bar.Controls.Add(btnClose);
        bar.Controls.Add(btnCopy);
        bar.Controls.Add(btnRetry);
        f.AcceptButton = btnRetry;
        f.CancelButton = btnClose;

        inner.Controls.Add(tb);
        inner.Controls.Add(bar);
        inner.Controls.Add(cap);
        f.Controls.Add(inner);
        TryImmersiveDarkMode(f);
        f.ShowDialog(owner);
        return result;
    }

    public static void TryImmersiveDarkMode(Form form)
    {
        try
        {
            var hWnd = form.Handle;
            if (hWnd == IntPtr.Zero) return;
            int useDark = 1;
            DwmSetWindowAttribute(hWnd, 20, ref useDark, sizeof(int));
            DwmSetWindowAttribute(hWnd, 19, ref useDark, sizeof(int));
        }
        catch { }
    }

    static void TrySetPreferredAppModeDark()
    {
        try
        {
            // Undocumented uxtheme: allow dark menus/scrollbars for unpackaged apps.
            SetPreferredAppMode(2); // ForceDark
            FlushMenuThemes();
        }
        catch { }
    }

    [DllImport("dwmapi.dll")]
    static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int attrValue, int attrSize);

    [DllImport("user32.dll")]
    static extern bool ReleaseCapture();

    [DllImport("user32.dll")]
    static extern IntPtr SendMessage(IntPtr hWnd, int msg, IntPtr wParam, IntPtr lParam);

    [DllImport("uxtheme.dll", EntryPoint = "#135", SetLastError = true)]
    static extern int SetPreferredAppMode(int appMode);

    [DllImport("uxtheme.dll", EntryPoint = "#136", SetLastError = true)]
    static extern void FlushMenuThemes();
}

/// <summary>Native subclass for borderless form resize hit-testing.</summary>
sealed class CaptionNativeWindow : NativeWindow
{
    readonly Form _form;
    const int WM_NCHITTEST = 0x84;
    const int WM_GETMINMAXINFO = 0x24;
    const int HTCLIENT = 1;
    const int HTLEFT = 10;
    const int HTRIGHT = 11;
    const int HTTOP = 12;
    const int HTTOPLEFT = 13;
    const int HTTOPRIGHT = 14;
    const int HTBOTTOM = 15;
    const int HTBOTTOMLEFT = 16;
    const int HTBOTTOMRIGHT = 17;
    const int Grip = 8;

    public CaptionNativeWindow(Form form)
    {
        _form = form;
        if (form.IsHandleCreated) AssignHandle(form.Handle);
        form.HandleCreated += (_, _) => AssignHandle(form.Handle);
        form.HandleDestroyed += (_, _) => ReleaseHandle();
    }

    protected override void WndProc(ref Message m)
    {
        if (m.Msg == WM_NCHITTEST && _form.WindowState != FormWindowState.Maximized)
        {
            base.WndProc(ref m);
            if (m.Result == (IntPtr)HTCLIENT)
            {
                var screen = new Point(m.LParam.ToInt32() & 0xFFFF, (m.LParam.ToInt32() >> 16) & 0xFFFF);
                // signed short for multi-monitor
                int x = (short)(m.LParam.ToInt32() & 0xFFFF);
                int y = (short)((m.LParam.ToInt32() >> 16) & 0xFFFF);
                var pt = _form.PointToClient(new Point(x, y));
                var r = _form.ClientRectangle;
                bool left = pt.X <= Grip;
                bool right = pt.X >= r.Width - Grip;
                bool top = pt.Y <= Grip;
                bool bottom = pt.Y >= r.Height - Grip;
                if (top && left) m.Result = (IntPtr)HTTOPLEFT;
                else if (top && right) m.Result = (IntPtr)HTTOPRIGHT;
                else if (bottom && left) m.Result = (IntPtr)HTBOTTOMLEFT;
                else if (bottom && right) m.Result = (IntPtr)HTBOTTOMRIGHT;
                else if (left) m.Result = (IntPtr)HTLEFT;
                else if (right) m.Result = (IntPtr)HTRIGHT;
                else if (top) m.Result = (IntPtr)HTTOP;
                else if (bottom) m.Result = (IntPtr)HTBOTTOM;
            }
            return;
        }
        base.WndProc(ref m);
    }
}

sealed class DarkToolStripRenderer : ToolStripProfessionalRenderer
{
    public DarkToolStripRenderer() : base(new DarkColorTable()) { }
    protected override void OnRenderToolStripBorder(ToolStripRenderEventArgs e) { }
}

sealed class DarkColorTable : ProfessionalColorTable
{
    public override Color ToolStripGradientBegin => UiTheme.Panel;
    public override Color ToolStripGradientMiddle => UiTheme.Panel;
    public override Color ToolStripGradientEnd => UiTheme.Panel;
    public override Color MenuStripGradientBegin => UiTheme.Panel;
    public override Color MenuStripGradientEnd => UiTheme.Panel;
    public override Color ImageMarginGradientBegin => UiTheme.Card;
    public override Color ImageMarginGradientMiddle => UiTheme.Card;
    public override Color ImageMarginGradientEnd => UiTheme.Card;
    public override Color MenuBorder => UiTheme.Line;
    public override Color MenuItemBorder => UiTheme.Line;
    public override Color MenuItemSelected => Color.FromArgb(36, 50, 81);
    public override Color MenuItemSelectedGradientBegin => Color.FromArgb(36, 50, 81);
    public override Color MenuItemSelectedGradientEnd => Color.FromArgb(36, 50, 81);
    public override Color MenuItemPressedGradientBegin => UiTheme.Card;
    public override Color MenuItemPressedGradientEnd => UiTheme.Card;
    public override Color SeparatorDark => UiTheme.Line;
    public override Color SeparatorLight => UiTheme.Line;
    public override Color ToolStripDropDownBackground => UiTheme.Card;
    public override Color ButtonSelectedHighlight => Color.FromArgb(36, 50, 81);
    public override Color ButtonSelectedBorder => UiTheme.Line;
    public override Color ButtonPressedBorder => UiTheme.Line;
    public override Color ButtonCheckedHighlight => Color.FromArgb(36, 50, 81);
    public override Color ButtonCheckedGradientBegin => Color.FromArgb(36, 50, 81);
    public override Color ButtonCheckedGradientMiddle => Color.FromArgb(36, 50, 81);
    public override Color ButtonCheckedGradientEnd => Color.FromArgb(36, 50, 81);
    public override Color ButtonCheckedHighlightBorder => Color.FromArgb(91, 157, 255);
}