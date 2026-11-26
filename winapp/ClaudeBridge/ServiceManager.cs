using System.Collections.Generic;
using System.Diagnostics;
using System.Linq;
using System.Net.Http;
using System.Net.Sockets;
using System.Net.NetworkInformation;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
namespace ClaudeBridge;
sealed class ServiceStatus
{
    public bool Ok { get; set; }
    public int UiPort { get; set; }
    public int McpPort { get; set; }
    public string UiUrl { get; set; } = "";
    public string WizardUrl { get; set; } = "";
    public string? TaktHome { get; set; }
}
sealed class ServiceManager
{
    readonly AppPaths _paths;
    public string TaktHome { get; }
    public int UiPort { get; }
    public int McpPort { get; }
    public ServiceManager(AppPaths paths)
    {
        _paths = paths;
        TaktHome = AppPaths.ResolveDataHome();
        UiPort = AppPaths.ResolvePort("CLAUDEBRIDGE_PORT", "TAKT_PORT", 3080);
        McpPort = AppPaths.ResolvePort("CLAUDEBRIDGE_MCP_PORT", "TAKT_MCP_PORT", 18765);
        Directory.CreateDirectory(TaktHome);
        Directory.CreateDirectory(Path.Combine(TaktHome, "run"));
        Directory.CreateDirectory(Path.Combine(TaktHome, "logs"));
    }
    static int ParsePort(string? s, int fallback)
        => int.TryParse(s, out var p) && p > 0 && p < 65536 ? p : fallback;
    public string StatusJsonPath => Path.Combine(TaktHome, "run", "status.json");
    public ServiceStatus ReadStatus()
    {
        try
        {
            if (File.Exists(StatusJsonPath))
            {
                var json = File.ReadAllText(StatusJsonPath, Encoding.UTF8);
                using var doc = JsonDocument.Parse(json);
                var r = doc.RootElement;
                var uiPort = r.TryGetProperty("uiPort", out var up) ? up.GetInt32() : UiPort;
                var mcpPort = r.TryGetProperty("mcpPort", out var mp) ? mp.GetInt32() : McpPort;
                var uiUrl = r.TryGetProperty("uiUrl", out var uu) ? uu.GetString() ?? "" : $"http://127.0.0.1:{uiPort}/";
                var wizardUrl = r.TryGetProperty("wizardUrl", out var wu) ? wu.GetString() ?? "" : $"http://127.0.0.1:{uiPort}/wizard.html";
                return new ServiceStatus
                {
                    Ok = r.TryGetProperty("ok", out var ok) && ok.ValueKind == JsonValueKind.True,
                    UiPort = uiPort,
                    McpPort = mcpPort,
                    UiUrl = uiUrl,
                    WizardUrl = wizardUrl,
                    TaktHome = r.TryGetProperty("taktHome", out var th) ? (th.GetString() ?? TaktHome) : TaktHome
                };
            }
        }
        catch { }
        return new ServiceStatus
        {
            Ok = false,
            UiPort = UiPort,
            McpPort = McpPort,
            UiUrl = $"http://127.0.0.1:{UiPort}/",
            WizardUrl = $"http://127.0.0.1:{UiPort}/wizard.html",
            TaktHome = TaktHome
        };
    }
    public static bool PortListening(int port)
    {
        if (port <= 0 || port > 65535) return false;
        try
        {
            // Non-blocking OS listen-table query. Replaces TcpClient.BeginConnect
            // plus a 250ms wait handle that RefreshStatus used to run on the UI thread
            // (uiMs around 260). WebView2's COM pump can also stretch wait handles.
            var listeners = IPGlobalProperties.GetIPGlobalProperties().GetActiveTcpListeners();
            foreach (var ep in listeners)
            {
                if (ep.Port == port) return true;
            }
            return false;
        }
        catch { return false; }
    }
        public const int RequiredAssetProto = 1;
    // Exact version preferred; prefix keeps older shells from bricking after a server-only bump.
    public const string RequiredUiAssetsVersionExact = "LAYOUT-20261118-redesign-v3";
    public static readonly string[] RequiredUiAssetsVersionPrefixes =
    {
        "LAYOUT-20261118-",
        "LAYOUT-20261117-",
    };

    public static int HttpStatus(string url, int timeoutMs = 2000, int readBytes = 512)
    {
        try
        {
            var uri = new Uri(url);
            if (uri.Scheme != "http") return -1;
            using var client = new TcpClient();
            var ar = client.BeginConnect(uri.Host, uri.Port, null, null);
            if (!ar.AsyncWaitHandle.WaitOne(timeoutMs)) return -1;
            client.EndConnect(ar);
            client.ReceiveTimeout = timeoutMs;
            client.SendTimeout = timeoutMs;
            using var stream = client.GetStream();
            var path = string.IsNullOrEmpty(uri.PathAndQuery) ? "/" : uri.PathAndQuery;
            var req = $"GET {path} HTTP/1.1\r\nHost: {uri.Host}:{uri.Port}\r\nConnection: close\r\nUser-Agent: ClaudeBridge\r\n\r\n";
            var bytes = Encoding.ASCII.GetBytes(req);
            stream.Write(bytes, 0, bytes.Length);
            var buf = new byte[Math.Max(256, readBytes)];
            var n = stream.Read(buf, 0, buf.Length);
            if (n <= 0) return -1;
            var text = Encoding.ASCII.GetString(buf, 0, n);
            var m = Regex.Match(text, @"^HTTP/1\.\d\s+(\d{3})");
            if (!m.Success) return -1;
            return int.Parse(m.Groups[1].Value);
        }
        catch { return -1; }
    }

    public static bool HttpHealthy(string url, int timeoutMs = 2000)
    {
        // Port/service liveness only (API may 401). Do NOT use for static asset presence.
        var code = HttpStatus(url, timeoutMs);
        return code >= 200 && code < 500;
    }

    public static bool HttpOk200(string url, int timeoutMs = 2000)
        => HttpStatus(url, timeoutMs) == 200;

    public sealed class CompatProbeResult
    {
        public bool Ok { get; init; }
        public string Summary { get; init; } = "";
        public List<string> Failures { get; init; } = new();
        public int? PlatformAssetProto { get; init; }
        public string? PlatformUiAssetsVersion { get; init; }
    }

    public CompatProbeResult ProbeRequiredAssets(ServiceStatus? st = null)
    {
        st ??= ReadStatus();
        var baseUrl = st.UiUrl.TrimEnd('/');
        var fails = new List<string>();
        void need(string path, string label)
        {
            var code = HttpStatus(baseUrl + path);
            if (code != 200)
                fails.Add($"{label}（{path}）返回 {code}，需要 200。旧后台常见英文找不到页面提示。");
        }
        need("/welcome.html", "欢迎页");
        need("/wizard.html", "服务器准备页");
        need("/wizard-app.js", "向导脚本");
        need("/home.html", "概览主页");
        need("/bridge.html", "本机桥接页");
        need("/updates.html", "组件更新页");
        need("/more.html", "更多页");
        need("/monitor.html", "监测页");
        // platform must carry protocol fields from current server.js
        var api = baseUrl + "/api/platform";
        var code = HttpStatus(api, readBytes: 2048);
        int? proto = null;
        string? ver = null;
        if (code != 200)
            fails.Add($"平台接口（/api/platform）返回 {code}，需要 200。");
        else
        {
            try
            {
                // light body fetch via second read helper
                var body = HttpGetBody(api, 4000) ?? "";
                var pm = Regex.Match(body, "\"assetProto\"\\s*:\\s*(\\d+)");
                if (pm.Success) proto = int.Parse(pm.Groups[1].Value);
                var vm = Regex.Match(body, "\"uiAssetsVersion\"\\s*:\\s*\"([^\"]+)\"");
                if (vm.Success) ver = vm.Groups[1].Value;
                if (proto is null || proto < RequiredAssetProto)
                    fails.Add($"后台协议版本不足（assetProto={proto?.ToString() ?? "无"}，需要 ≥ {RequiredAssetProto}）。说明仍在跑旧 server 进程。");
                var verOk = !string.IsNullOrWhiteSpace(ver) &&
                    RequiredUiAssetsVersionPrefixes.Any(p => ver!.StartsWith(p, StringComparison.Ordinal));
                if (!verOk)
                    fails.Add($"界面资源版本不匹配（uiAssetsVersion={ver ?? "无"}）。");
            }
            catch (Exception ex)
            {
                fails.Add("读取 /api/platform 内容失败：" + ex.Message);
            }
        }
        var ok = fails.Count == 0;
        return new CompatProbeResult
        {
            Ok = ok,
            Summary = ok ? "本机后台与界面资源匹配。" : "检测到旧本机后台，与当前程序不兼容。需要重启「本工具服务」后才能打开欢迎页/配置（不会连接或改 VPS）。",
            Failures = fails,
            PlatformAssetProto = proto,
            PlatformUiAssetsVersion = ver
        };
    }

    static string? HttpGetBody(string url, int timeoutMs = 3000)
    {
        try
        {
            var uri = new Uri(url);
            using var client = new TcpClient();
            var ar = client.BeginConnect(uri.Host, uri.Port, null, null);
            if (!ar.AsyncWaitHandle.WaitOne(timeoutMs)) return null;
            client.EndConnect(ar);
            client.ReceiveTimeout = timeoutMs;
            client.SendTimeout = timeoutMs;
            using var stream = client.GetStream();
            var path = string.IsNullOrEmpty(uri.PathAndQuery) ? "/" : uri.PathAndQuery;
            var req = $"GET {path} HTTP/1.1\r\nHost: {uri.Host}:{uri.Port}\r\nConnection: close\r\nUser-Agent: ClaudeBridge\r\n\r\n";
            stream.Write(Encoding.ASCII.GetBytes(req));
            using var ms = new MemoryStream();
            stream.CopyTo(ms);
            var raw = Encoding.UTF8.GetString(ms.ToArray());
            var idx = raw.IndexOf("\r\n\r\n", StringComparison.Ordinal);
            return idx >= 0 ? raw.Substring(idx + 4) : raw;
        }
        catch { return null; }
    }

    public bool IsReady(ServiceStatus? st = null)
    {
        st ??= ReadStatus();
        // Fast loopback listen-table short-circuit avoids 4s TCP timeout on cold start.
        if (!PortListening(st.UiPort)) return false;
        var api = st.UiUrl.TrimEnd('/') + "/api/platform";
        return HttpHealthy(api) || HttpHealthy(st.UiUrl);
    }

    /// <summary>Fast disk check (before 3080 starts): wizard stage=done + enabled node with sshHost.</summary>
    public bool HasConfiguredWorkbenchOnDisk()
    {
        try
        {
            var wizPath = Path.Combine(TaktHome, "wizard", "state.json");
            var nodesPath = Path.Combine(TaktHome, "nodes.json");
            if (!File.Exists(wizPath) || !File.Exists(nodesPath)) return false;
            using (var wdoc = JsonDocument.Parse(File.ReadAllText(wizPath, Encoding.UTF8)))
            {
                var stage = wdoc.RootElement.TryGetProperty("stage", out var sg) ? (sg.GetString() ?? "") : "";
                if (!string.Equals(stage, "done", StringComparison.OrdinalIgnoreCase))
                    return false;
            }
            using (var ndoc = JsonDocument.Parse(File.ReadAllText(nodesPath, Encoding.UTF8)))
            {
                if (!ndoc.RootElement.TryGetProperty("nodes", out var arr) || arr.ValueKind != JsonValueKind.Array)
                    return false;
                foreach (var n in arr.EnumerateArray())
                {
                    var enabled = !n.TryGetProperty("enabled", out var en) || en.ValueKind != JsonValueKind.False;
                    var host = n.TryGetProperty("sshHost", out var h) ? (h.GetString() ?? "") : "";
                    if (enabled && !string.IsNullOrWhiteSpace(host)) return true;
                }
            }
        }
        catch { }
        return false;
    }

    /// <summary>True when wizard stage=done and at least one enabled node has SSH host.</summary>
    public bool HasConfiguredWorkbench(ServiceStatus? st = null)
    {
        try
        {
            st ??= ReadStatus();
            using var http = new HttpClient { Timeout = TimeSpan.FromSeconds(3) };
            // Prefer dashboard: stage=done + accessOk
            try
            {
                var dashUrl = st.UiUrl.TrimEnd('/') + "/api/dashboard";
                var dashJson = http.GetStringAsync(dashUrl).GetAwaiter().GetResult();
                using var dash = JsonDocument.Parse(dashJson);
                var root = dash.RootElement;
                var configured = root.TryGetProperty("configured", out var cfg) && cfg.ValueKind == JsonValueKind.True;
                var stage = root.TryGetProperty("stage", out var sg) ? (sg.GetString() ?? "") : "";
                var accessOk = root.TryGetProperty("accessOk", out var ao) && ao.ValueKind == JsonValueKind.True;
                if (configured || (stage == "done" && accessOk)) return true;
                if (stage == "done" && accessOk == false) return false;
            }
            catch { /* fall back to nodes */ }

            var url = st.UiUrl.TrimEnd('/') + "/api/nodes";
            var json = http.GetStringAsync(url).GetAwaiter().GetResult();
            using var doc = JsonDocument.Parse(json);
            if (!doc.RootElement.TryGetProperty("nodes", out var nodes) || nodes.ValueKind != JsonValueKind.Array)
                return false;
            foreach (var n in nodes.EnumerateArray())
            {
                var enabled = !n.TryGetProperty("enabled", out var en) || en.ValueKind != JsonValueKind.False;
                var host = n.TryGetProperty("sshHost", out var h) ? (h.GetString() ?? "") : "";
                if (enabled && !string.IsNullOrWhiteSpace(host)) return true;
            }
        }
        catch { }
        return false;
    }

    public void EnsureNodeAndDeps()
    {
        if (string.IsNullOrEmpty(FindNode(_paths.RepoRoot)))
            throw new InvalidOperationException(
                "未找到 Node.js。请安装 Node.js LTS，或把 node.exe 加入 PATH。本程序不会静默联网安装。");
        var pty = Path.Combine(_paths.RepoRoot, "node_modules", "node-pty");
        if (!Directory.Exists(pty))
            throw new InvalidOperationException(
                "项目依赖未安装（缺少 node_modules\\node-pty）。请在项目目录手动运行一次 npm install。本程序不会自动联网安装依赖。");
    }
    public static string? FindNode(string? repoRoot = null)
    {
        if (!string.IsNullOrWhiteSpace(repoRoot))
        {
            try
            {
                var bundled = Path.Combine(repoRoot, "runtime", "node", "node.exe");
                if (File.Exists(bundled)) return bundled;
            }
            catch { }
        }
        var path = Environment.GetEnvironmentVariable("PATH") ?? "";
        foreach (var dir in path.Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries))
        {
            try
            {
                var cand = Path.Combine(dir.Trim('"'), "node.exe");
                if (File.Exists(cand)) return cand;
            }
            catch { }
        }
        return null;
    }
    public ServiceStatus StartServices()
    {
        EnsureNodeAndDeps();
        // If port is up but exact uiAssetsVersion mismatches, smoothly restart stale node
        // so 3080 never stays on old in-memory code after a layout bump.
        if (IsReady())
        {
            var live = ReadStatus();
            var probe = ProbeRequiredAssets(live);
            var exact = probe.PlatformUiAssetsVersion ?? "";
            if (string.Equals(exact, RequiredUiAssetsVersionExact, StringComparison.Ordinal))
                return live;
            try { return RestartServicesForUpgrade(); }
            catch
            {
                // Soft restart failed — fall through to normal start path.
            }
        }
        var psi = new ProcessStartInfo
        {
            FileName = "powershell.exe",
            Arguments = $"-NoProfile -ExecutionPolicy Bypass -File \"{_paths.StartPs1}\"",
            WorkingDirectory = _paths.RepoRoot,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
        };
        psi.Environment["CLAUDEBRIDGE_HOME"] = TaktHome;
        psi.Environment["TAKT_HOME"] = TaktHome;
        psi.Environment["CLAUDEBRIDGE_PORT"] = UiPort.ToString();
        psi.Environment["TAKT_PORT"] = UiPort.ToString();
        psi.Environment["CLAUDEBRIDGE_MCP_PORT"] = McpPort.ToString();
        psi.Environment["TAKT_MCP_PORT"] = McpPort.ToString();
        var reqTok = Environment.GetEnvironmentVariable("CLAUDEBRIDGE_REQUIRE_MCP_TOKEN");
        if (string.IsNullOrEmpty(reqTok))
            reqTok = Environment.GetEnvironmentVariable("TAKT_REQUIRE_MCP_TOKEN");
        if (string.IsNullOrEmpty(reqTok))
        {
            psi.Environment["CLAUDEBRIDGE_REQUIRE_MCP_TOKEN"] = "1";
            psi.Environment["TAKT_REQUIRE_MCP_TOKEN"] = "1";
        }
        else
        {
            psi.Environment["CLAUDEBRIDGE_REQUIRE_MCP_TOKEN"] = reqTok;
            psi.Environment["TAKT_REQUIRE_MCP_TOKEN"] = reqTok;
        }
        using var p = Process.Start(psi) ?? throw new InvalidOperationException("无法启动 start.ps1");
        // Drain async to avoid pipe deadlock; keep for diagnosis.
        var stdoutBuf = new StringBuilder();
        var stderrBuf = new StringBuilder();
        p.OutputDataReceived += (_, e) => { if (e.Data != null) stdoutBuf.AppendLine(e.Data); };
        p.ErrorDataReceived += (_, e) => { if (e.Data != null) stderrBuf.AppendLine(e.Data); };
        try { p.BeginOutputReadLine(); p.BeginErrorReadLine(); } catch { }
        var deadlineStart = DateTime.UtcNow.AddSeconds(90);
        while (DateTime.UtcNow < deadlineStart)
        {
            if (IsReady())
            {
                // start.ps1 may keep the console open briefly; services are already healthy
                try { if (!p.HasExited) p.Kill(entireProcessTree: false); } catch { }
                return ReadStatus();
            }
            if (p.HasExited) break;
            Thread.Sleep(400);
        }
        if (!p.HasExited)
        {
            try { p.Kill(entireProcessTree: false); } catch { }
        }
        else if (p.ExitCode != 0 && !IsReady())
        {
            var failNote = ReadLastFailNote();
            if (string.IsNullOrWhiteSpace(failNote))
                failNote = (stdoutBuf.ToString() + "\n" + stderrBuf.ToString()).Trim();
            var explain = ExplainStartExitCode(p.ExitCode);
            throw new InvalidOperationException(explain + (string.IsNullOrWhiteSpace(failNote) ? "" : ("\n\n详情：\n" + failNote)));
        }
        var deadline = DateTime.UtcNow.AddSeconds(25);
        while (DateTime.UtcNow < deadline)
        {
            if (IsReady()) return ReadStatus();
            Thread.Sleep(400);
        }
        var st = ReadStatus();
        throw new InvalidOperationException($"服务已尝试启动，但界面健康检查未通过：{st.UiUrl}");
    }

    void WriteStatus(ServiceStatus st)
    {
        var obj = new Dictionary<string, object?>
        {
            ["ok"] = st.Ok,
            ["uiPort"] = st.UiPort,
            ["mcpPort"] = st.McpPort,
            ["uiUrl"] = st.UiUrl,
            ["wizardUrl"] = st.WizardUrl,
            ["taktHome"] = st.TaktHome ?? TaktHome,
            ["updatedAt"] = DateTime.Now.ToString("o")
        };
        var json = JsonSerializer.Serialize(obj);
        File.WriteAllText(StatusJsonPath, json, Encoding.UTF8);
    }


    static string ExplainStartExitCode(int code)
    {
        return code switch
        {
            2 => "退出码 2：未找到 Node.js。请先安装 Node.js LTS，再点窗口内「启动」重试。不会连接或修改你的 VPS。",
            3 => "退出码 3：项目依赖缺失（node_modules）。请在项目目录手动运行一次 npm install，再点窗口内「启动」重试。不会连接或修改你的 VPS。",
            4 => "退出码 4：启动端口被占用。请先点窗口内「启动」再试一次；若仍失败，点「更多 → 查看日志」。一般不必手动结束进程。这次操作只在本机进行，不会连接或修改你的 VPS。",
            5 => "退出码 5：服务进程启动后异常退出。请点「更多 → 查看日志」查看原因，再点窗口内「启动」重试。不会连接或修改你的 VPS。",
            _ => $"启动脚本失败（退出码 {code}）。请点窗口内重试，或点「更多 → 查看日志」。不会连接或修改你的 VPS。"
        };
    }

    public string ReadLastFailNote()
    {
        try
        {
            var path = Path.Combine(TaktHome, "run", "last-fail.txt");
            if (!File.Exists(path)) return "";
            var txt = File.ReadAllText(path, Encoding.UTF8).Trim();
            // Stop-script WMI race residue ("refusing to kill") must never masquerade as a start failure.
            if (txt.Contains("refusing to kill", StringComparison.OrdinalIgnoreCase))
            {
                try { File.Delete(path); } catch { }
                return "";
            }
            if (txt.Length > 800) txt = txt.Substring(0, 800) + "…";
            return txt;
        }
        catch { return ""; }
    }

    public ServiceStatus RestartServicesForUpgrade()
    {
        // Caller must have obtained explicit UI confirmation.
        try { StopServices(); } catch { }
        Thread.Sleep(600);

        // Stale status.json may still point at the old (incompatible) URL.
        // Seed a pending status for the ports we are about to start so readiness
        // checks do not keep probing the dead mock forever.
        try
        {
            var pending = new ServiceStatus
            {
                Ok = false,
                UiPort = UiPort,
                McpPort = McpPort,
                UiUrl = $"http://127.0.0.1:{UiPort}/",
                WizardUrl = $"http://127.0.0.1:{UiPort}/wizard.html",
                TaktHome = TaktHome
            };
            WriteStatus(pending);
        }
        catch { }

        var psi = new ProcessStartInfo
        {
            FileName = "powershell.exe",
            Arguments = $"-NoProfile -ExecutionPolicy Bypass -File \"{_paths.StartPs1}\"",
            WorkingDirectory = _paths.RepoRoot,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
        };
        psi.Environment["CLAUDEBRIDGE_HOME"] = TaktHome;
        psi.Environment["TAKT_HOME"] = TaktHome;
        psi.Environment["CLAUDEBRIDGE_PORT"] = UiPort.ToString();
        psi.Environment["TAKT_PORT"] = UiPort.ToString();
        psi.Environment["CLAUDEBRIDGE_MCP_PORT"] = McpPort.ToString();
        psi.Environment["TAKT_MCP_PORT"] = McpPort.ToString();
        var reqTok = Environment.GetEnvironmentVariable("CLAUDEBRIDGE_REQUIRE_MCP_TOKEN");
        if (string.IsNullOrEmpty(reqTok))
            reqTok = Environment.GetEnvironmentVariable("TAKT_REQUIRE_MCP_TOKEN");
        if (string.IsNullOrEmpty(reqTok))
        {
            psi.Environment["CLAUDEBRIDGE_REQUIRE_MCP_TOKEN"] = "1";
            psi.Environment["TAKT_REQUIRE_MCP_TOKEN"] = "1";
        }
        else
        {
            psi.Environment["CLAUDEBRIDGE_REQUIRE_MCP_TOKEN"] = reqTok;
            psi.Environment["TAKT_REQUIRE_MCP_TOKEN"] = reqTok;
        }
        using var p = Process.Start(psi) ?? throw new InvalidOperationException("无法启动 start.ps1");
        var stdoutBuf = new StringBuilder();
        var stderrBuf = new StringBuilder();
        p.OutputDataReceived += (_, e) => { if (e.Data != null) stdoutBuf.AppendLine(e.Data); };
        p.ErrorDataReceived += (_, e) => { if (e.Data != null) stderrBuf.AppendLine(e.Data); };
        try { p.BeginOutputReadLine(); p.BeginErrorReadLine(); } catch { }
        var deadline = DateTime.UtcNow.AddSeconds(90);
        var targetApi = $"http://127.0.0.1:{UiPort}/api/platform";
        var targetRoot = $"http://127.0.0.1:{UiPort}/";
        while (DateTime.UtcNow < deadline)
        {
            var portReady = PortListening(UiPort) && (HttpHealthy(targetApi) || HttpHealthy(targetRoot));
            if (portReady || IsReady())
            {
                try { if (!p.HasExited) p.Kill(entireProcessTree: false); } catch { }
                var st = ReadStatus();
                if (st.UiPort != UiPort || string.IsNullOrWhiteSpace(st.UiUrl))
                {
                    st.UiPort = UiPort;
                    st.McpPort = McpPort;
                    st.UiUrl = targetRoot;
                    st.WizardUrl = targetRoot.TrimEnd('/') + "/wizard.html";
                    st.Ok = true;
                    try { WriteStatus(st); } catch { }
                }
                var probe = ProbeRequiredAssets(st);
                if (!probe.Ok)
                    throw new InvalidOperationException("服务已重启，但资源仍不匹配：\n" + string.Join("\n", probe.Failures));
                return st;
            }
            if (p.HasExited && p.ExitCode != 0)
            {
                try
                {
                    var combined = (stdoutBuf.ToString() + "\n" + stderrBuf.ToString()).Trim();
                    File.WriteAllText(Path.Combine(TaktHome, "run", "last-start-output.txt"), combined, Encoding.UTF8);
                }
                catch { }
                var failNote = ReadLastFailNote();
                if (string.IsNullOrWhiteSpace(failNote))
                    failNote = (stdoutBuf.ToString() + "\n" + stderrBuf.ToString()).Trim();
                var explain = ExplainStartExitCode(p.ExitCode);
                throw new InvalidOperationException(explain + (string.IsNullOrWhiteSpace(failNote) ? "" : ("\n\n详情：\n" + failNote)));
            }
            Thread.Sleep(400);
        }
        throw new InvalidOperationException("重启后等待服务就绪超时。请查看「更多 → 查看日志」。");
    }

    public void StopServices()
    {
        var psi = new ProcessStartInfo
        {
            FileName = "powershell.exe",
            Arguments = $"-NoProfile -ExecutionPolicy Bypass -File \"{_paths.StopPs1}\"",
            WorkingDirectory = _paths.RepoRoot,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = false,
            RedirectStandardError = false,
        };
        psi.Environment["CLAUDEBRIDGE_HOME"] = TaktHome;
        psi.Environment["TAKT_HOME"] = TaktHome;
        psi.Environment["CLAUDEBRIDGE_PORT"] = UiPort.ToString();
        psi.Environment["TAKT_PORT"] = UiPort.ToString();
        psi.Environment["CLAUDEBRIDGE_MCP_PORT"] = McpPort.ToString();
        psi.Environment["TAKT_MCP_PORT"] = McpPort.ToString();
        using var p = Process.Start(psi);
        if (p is null) return;
        p.WaitForExit(30_000);
    }
    public string ReadRedactedLogs(int lines = 80)
    {
        var logDir = Path.Combine(TaktHome, "logs");
        var names = new[] { "workbench.log", "workbench.err.log", "mcp-server.log", "mcp-server.err.log" };
        var sb = new StringBuilder();
        foreach (var n in names)
        {
            var f = Path.Combine(logDir, n);
            if (!File.Exists(f)) continue;
            sb.AppendLine("===== " + n + " =====");
            try
            {
                var all = File.ReadAllLines(f, Encoding.UTF8);
                var take = all.Skip(Math.Max(0, all.Length - lines));
                foreach (var line in take) sb.AppendLine(line);
            }
            catch (Exception ex) { sb.AppendLine("(read error: " + ex.Message + ")"); }
        }
        var t = sb.ToString();
        t = Regex.Replace(t, @"(?i)(api[_-]?key|token|password|secret|authorization)\s*[:=]\s*\S+", "$1=[REDACTED]");
        t = Regex.Replace(t, @"(?i)Bearer\s+[A-Za-z0-9\-._~+/]+=*", "Bearer [REDACTED]");
        return t;
    }
    static string TrimErr(string err)
    {
        err = (err ?? "").Trim();
        if (err.Length > 300) err = err.Substring(0, 300) + "...";
        return err;
    }
}
