using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace TaktWindows;

/// <summary>
/// Shell locale helper. Reads ~/.takt-ai/ui-prefs.json (or TAKT_HOME) locale;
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

    public static void SetLocale(string locale)
    {
        _locale = Normalize(locale);
    }

    public static void PersistLocale(string locale)
    {
        _locale = Normalize(locale);
        try
        {
            var path = PrefsPath();
            Directory.CreateDirectory(Path.GetDirectoryName(path)!);
            JsonObject root;
            if (File.Exists(path))
            {
                var text = File.ReadAllText(path, Encoding.UTF8);
                root = JsonNode.Parse(string.IsNullOrWhiteSpace(text) ? "{}" : text) as JsonObject
                       ?? new JsonObject();
            }
            else root = new JsonObject();
            root["locale"] = _locale;
            File.WriteAllText(path, root.ToJsonString(new JsonSerializerOptions { WriteIndented = true }),
                new UTF8Encoding(encoderShouldEmitUTF8Identifier: false));
        }
        catch { }
    }

    public static string PrefsPath()
    {
        var home = Environment.GetEnvironmentVariable("TAKT_HOME");
        if (string.IsNullOrWhiteSpace(home))
            home = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
                ".takt-ai");
        return Path.Combine(home, "ui-prefs.json");
    }

    static string Normalize(string? v)
    {
        if (string.IsNullOrWhiteSpace(v)) return "zh-CN";
        v = v.Trim();
        if (v.StartsWith("en", StringComparison.OrdinalIgnoreCase)) return "en";
        return "zh-CN";
    }
}
