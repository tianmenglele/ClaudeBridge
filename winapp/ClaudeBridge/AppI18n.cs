using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace ClaudeBridge;

/// <summary>
/// Shell locale helper. Reads ~/.claudebridge/ui-prefs.json (with ~/.takt-ai fallback);
/// default zh-CN, supports en. Persist via PersistLocale / POST /api/ui-prefs.
/// </summary>
static class AppI18n
{
    static string _locale = "zh-CN";

    public static string CurrentLocale => _locale;
    public static bool IsEn =>
        _locale.StartsWith("en", StringComparison.OrdinalIgnoreCase);

    public static void ReloadFromDisk()
    {
        try
        {
            var path = PrefsPath();
            if (!File.Exists(path))
            {
                _locale = "zh-CN";
                return;
            }
            using var doc = JsonDocument.Parse(File.ReadAllText(path, Encoding.UTF8));
            if (doc.RootElement.TryGetProperty("locale", out var loc) &&
                loc.ValueKind == JsonValueKind.String)
            {
                var v = (loc.GetString() ?? "").Trim();
                _locale = Normalize(v);
                return;
            }
        }
        catch { }
        _locale = "zh-CN";
    }

    public static string T(string zh, string en) => IsEn ? en : zh;

    /// <summary>Tray popup and tray menu, parallel to「打开 CloudCLI 工作台」.</summary>
    public static string TrayOpenFriday => T("打开 Friday 工作台", "Open Friday Workbench");

    public static string TrayFridayOpened => T("已打开 Friday 工作台", "Opened Friday Workbench");

    public static string TrayFridayNeedPair => T(
        "Friday 未安装或未配对，已打开概览主页",
        "Friday is not installed or paired. Overview is open.");

    public static void SetLocale(string locale)
    {
        _locale = Normalize(locale);
    }

    public static void PersistLocale(string locale)
    {
        _locale = Normalize(locale);
        try
        {
            var root = ReadPrefsObject();
            root["locale"] = _locale;
            WritePrefsObject(root);
        }
        catch { }
    }

    /// <summary>Read closeAction from ui-prefs.json: ask | tray | exit (default ask).</summary>
    public static string ReadCloseAction()
    {
        try
        {
            var path = PrefsPath();
            if (!File.Exists(path)) return "ask";
            using var doc = JsonDocument.Parse(File.ReadAllText(path, Encoding.UTF8));
            if (doc.RootElement.TryGetProperty("closeAction", out var ca) &&
                ca.ValueKind == JsonValueKind.String)
            {
                return NormalizeCloseAction(ca.GetString());
            }
        }
        catch { }
        return "ask";
    }

    public static void PersistCloseAction(string action)
    {
        try
        {
            var root = ReadPrefsObject();
            root["closeAction"] = NormalizeCloseAction(action);
            WritePrefsObject(root);
        }
        catch { }
    }

    public static string PrefsPath()
    {
        return Path.Combine(AppPaths.ResolveDataHome(), "ui-prefs.json");
    }

    static JsonObject ReadPrefsObject()
    {
        var path = PrefsPath();
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        if (File.Exists(path))
        {
            var text = File.ReadAllText(path, Encoding.UTF8);
            return JsonNode.Parse(string.IsNullOrWhiteSpace(text) ? "{}" : text) as JsonObject
                   ?? new JsonObject();
        }
        return new JsonObject();
    }

    static void WritePrefsObject(JsonObject root)
    {
        var path = PrefsPath();
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        File.WriteAllText(path, root.ToJsonString(new JsonSerializerOptions { WriteIndented = true }),
            new UTF8Encoding(encoderShouldEmitUTF8Identifier: false));
    }

    static string NormalizeCloseAction(string? v)
    {
        var s = (v ?? "").Trim().ToLowerInvariant();
        if (s == "tray" || s == "exit" || s == "ask") return s;
        return "ask";
    }

    static string Normalize(string? v)
    {
        if (string.IsNullOrWhiteSpace(v)) return "zh-CN";
        v = v.Trim();
        if (v.StartsWith("en", StringComparison.OrdinalIgnoreCase)) return "en";
        return "zh-CN";
    }
}
