using System.Drawing;
using System.Drawing.Drawing2D;
using System.Reflection;
using System.Runtime.InteropServices;

namespace ClaudeBridge;

/// <summary>
/// Loads the embedded multi-size ClaudeBridge application icon and enforces
/// taskbar/Alt+Tab/caption/tray branding across borderless WinForms windows.
/// </summary>
static class AppIcon
{
    public const string ResourceName = "ClaudeBridge.app.ico";
    public const string AppUserModelId = "ClaudeBridge.Workbench.Desktop";

    const int WmSetIcon = 0x0080;
    const int IconSmall = 0;
    const int IconBig = 1;
    const int IconSmall2 = 2;

    public static void SetProcessAppUserModelId(string appId = AppUserModelId)
    {
        try
        {
            SetCurrentProcessExplicitAppUserModelID(appId);
        }
        catch
        {
            // Older Windows or constrained hosts can fall back silently.
        }
    }

    public static Icon LoadFormIcon() => LoadSized(48);

    public static Icon LoadBigIcon() => LoadSized(64);

    public static Icon LoadSmallIcon()
    {
        var s = Math.Max(16, SystemInformation.SmallIconSize.Width);
        return LoadSized(s);
    }

    public static Icon LoadTrayIcon()
    {
        var s = Math.Max(16, SystemInformation.SmallIconSize.Width);
        return LoadSized(s);
    }

    public static Bitmap? LoadCaptionBitmap(int size = 18)
    {
        try
        {
            using var icon = LoadSized(Math.Max(24, size * 2));
            using var raw = icon.ToBitmap();
            var bmp = new Bitmap(size, size, System.Drawing.Imaging.PixelFormat.Format32bppArgb);
            using var g = Graphics.FromImage(bmp);
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.InterpolationMode = InterpolationMode.HighQualityBicubic;
            g.PixelOffsetMode = PixelOffsetMode.HighQuality;
            g.Clear(Color.Transparent);
            g.DrawImage(raw, new Rectangle(0, 0, size, size));
            return bmp;
        }
        catch
        {
            return null;
        }
    }

    public static Icon LoadSized(int size)
    {
        try
        {
            using var stream = OpenIconStreamCopy();
            if (stream != null)
            {
                return new Icon(stream, new Size(size, size));
            }
        }
        catch
        {
            // Fall through to executable icon fallback.
        }

        try
        {
            var assoc = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
            if (assoc != null)
            {
                using (assoc) return new Icon(assoc, new Size(size, size));
            }
        }
        catch
        {
            // Ignore and use system fallback.
        }

        return (Icon)SystemIcons.Application.Clone();
    }

    public static void ApplyToWindow(Form form, Icon? big, Icon? small)
    {
        if (form.IsDisposed || !form.IsHandleCreated) return;
        try
        {
            if (big != null) SendMessage(form.Handle, WmSetIcon, (IntPtr)IconBig, big.Handle);
            if (small != null)
            {
                SendMessage(form.Handle, WmSetIcon, (IntPtr)IconSmall, small.Handle);
                SendMessage(form.Handle, WmSetIcon, (IntPtr)IconSmall2, small.Handle);
            }
        }
        catch
        {
            // Best-effort native window icon sync.
        }
    }

    static MemoryStream? OpenIconStreamCopy()
    {
        var asm = Assembly.GetExecutingAssembly();
        using var res = asm.GetManifestResourceStream(ResourceName);
        if (res != null)
        {
            var ms = new MemoryStream();
            res.CopyTo(ms);
            ms.Position = 0;
            return ms;
        }

        var diskPath = Path.Combine(AppContext.BaseDirectory, "Assets", "claudebridge.ico");
        if (File.Exists(diskPath))
        {
            var ms = new MemoryStream(File.ReadAllBytes(diskPath), writable: false);
            return ms;
        }
        return null;
    }

    [DllImport("shell32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern int SetCurrentProcessExplicitAppUserModelID(string appId);

    [DllImport("user32.dll", CharSet = CharSet.Auto)]
    static extern IntPtr SendMessage(IntPtr hWnd, int msg, IntPtr wParam, IntPtr lParam);
}
