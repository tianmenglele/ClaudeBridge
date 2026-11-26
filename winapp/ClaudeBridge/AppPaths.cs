using System.Windows.Forms;
namespace ClaudeBridge;
sealed class AppPaths
{
    /// <summary>
    /// Resolve data directory with seamless legacy compatibility:
    /// CLAUDEBRIDGE_HOME → TAKT_HOME → existing ~/.claudebridge → existing ~/.takt-ai → ~/.claudebridge.
    /// </summary>
    public static string ResolveDataHome()
    {
        var explicitHome = Environment.GetEnvironmentVariable("CLAUDEBRIDGE_HOME");
        if (string.IsNullOrWhiteSpace(explicitHome))
            explicitHome = Environment.GetEnvironmentVariable("TAKT_HOME");
        if (!string.IsNullOrWhiteSpace(explicitHome))
            return Path.GetFullPath(explicitHome.Trim());

        var userProfile = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        var nextDir = Path.Combine(userProfile, ".claudebridge");
        if (Directory.Exists(nextDir)) return nextDir;
        var legacyDir = Path.Combine(userProfile, ".takt-ai");
        if (Directory.Exists(legacyDir)) return legacyDir;
        return nextDir;
    }

    public static int ResolvePort(string primaryEnv, string legacyEnv, int fallback)
    {
        var raw = Environment.GetEnvironmentVariable(primaryEnv);
        if (string.IsNullOrWhiteSpace(raw))
            raw = Environment.GetEnvironmentVariable(legacyEnv);
        return int.TryParse(raw, out var p) && p > 0 && p < 65536 ? p : fallback;
    }

    public string ExePath { get; init; } = "";
    public string ExeDir { get; init; } = "";
    public string RepoRoot { get; init; } = "";
    public string StartPs1 { get; init; } = "";
    public string StopPs1 { get; init; } = "";
    public string WebView2RuntimeDir { get; init; } = "";
    public static AppPaths Resolve()
    {
        var exePath = Environment.ProcessPath ?? Application.ExecutablePath;
        var exeDir = Path.GetDirectoryName(exePath) ?? AppContext.BaseDirectory;
        var repo = FindRepoRoot(exeDir) ?? FindRepoRoot(Directory.GetCurrentDirectory());
        if (repo is null)
            throw new InvalidOperationException(
                "找不到项目根目录（缺少 scripts\\start.ps1）。请把 ClaudeBridge.exe 放在项目根目录，或从项目内启动。");
        // Prefer complete Fixed Version packages. A folder that only has
        // msedgewebview2.exe (partial copy) causes CreateAsync 0x80070002.
        var wvCandidates = new List<string>();
        try
        {
            var fixedRoot = Path.Combine(repo, "winapp", "webview2-fixed", "runtime");
            if (Directory.Exists(fixedRoot))
            {
                foreach (var sub in Directory.GetDirectories(fixedRoot)
                             .OrderByDescending(d => d, StringComparer.OrdinalIgnoreCase))
                    wvCandidates.Add(sub);
                wvCandidates.Add(fixedRoot);
            }
        }
        catch { }
        wvCandidates.Add(Path.Combine(exeDir, "WebView2Runtime"));
        wvCandidates.Add(Path.Combine(repo, "WebView2Runtime"));
        var wv = wvCandidates.FirstOrDefault(IsCompleteFixedRuntime);
        return new AppPaths
        {
            ExePath = exePath,
            ExeDir = exeDir,
            RepoRoot = repo,
            StartPs1 = Path.Combine(repo, "scripts", "start.ps1"),
            StopPs1 = Path.Combine(repo, "scripts", "stop.ps1"),
            WebView2RuntimeDir = wv ?? ""
        };
    }
    /// <summary>Fixed Version Runtime needs more than the launcher exe.</summary>
    public static bool IsCompleteFixedRuntime(string dir)
    {
        try
        {
            if (string.IsNullOrWhiteSpace(dir) || !Directory.Exists(dir)) return false;
            if (!File.Exists(Path.Combine(dir, "msedgewebview2.exe"))) return false;
            if (!File.Exists(Path.Combine(dir, "msedge.dll"))) return false;
            // resources.pak + Locales are present in a real Fixed Version unpack;
            // partial copies under repo root historically missed both → 0x80070002.
            if (!File.Exists(Path.Combine(dir, "resources.pak"))) return false;
            if (!Directory.Exists(Path.Combine(dir, "Locales"))) return false;
            return true;
        }
        catch { return false; }
    }
    static string? FindRepoRoot(string start)
    {
        try
        {
            var dir = new DirectoryInfo(start);
            for (int i = 0; i < 8 && dir is not null; i++, dir = dir.Parent)
            {
                var startPs1 = Path.Combine(dir.FullName, "scripts", "start.ps1");
                var serverJs = Path.Combine(dir.FullName, "server", "server.js");
                if (File.Exists(startPs1) && File.Exists(serverJs))
                    return dir.FullName;
            }
        }
        catch { }
        return null;
    }
}
