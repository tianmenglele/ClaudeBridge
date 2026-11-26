using System.Text;
using System.Text.Json;

namespace ClaudeBridge;

static class SelfCheckRunner
{
    public static int Run(AppPaths paths, CliOptions opts)
    {
        var report = new Dictionary<string, object?>
        {
            ["ok"] = false,
            ["mode"] = "SelfCheck",
            ["guiShown"] = false,
            ["guiOperatedByHuman"] = false,
            ["embeddedWebView"] = false,
            ["exePath"] = paths.ExePath,
            ["repoRoot"] = paths.RepoRoot,
            ["webView2RuntimeDir"] = paths.WebView2RuntimeDir,
            ["webView2RuntimePresent"] = !string.IsNullOrEmpty(paths.WebView2RuntimeDir),
            ["note"] = "Headless self-check; human UI observation not performed"
        };

        try
        {
            var svc = new ServiceManager(paths);
            report["node"] = ServiceManager.FindNode(paths.RepoRoot);
            report["depsOk"] = Directory.Exists(Path.Combine(paths.RepoRoot, "node_modules", "node-pty"));
            report["taktHome"] = svc.TaktHome;

            var already = svc.IsReady();
            report["alreadyRunning"] = already;
            var st = svc.StartServices();
            report["uiUrl"] = st.UiUrl;
            report["wizardUrl"] = st.WizardUrl;
            report["uiPort"] = st.UiPort;
            report["uiHealthy"] = svc.IsReady(st);
            report["mcpPortListening"] = ServiceManager.PortListening(st.McpPort);
            report["statusJson"] = svc.StatusJsonPath;

            var st2 = svc.StartServices();
            report["duplicateStartOk"] = svc.IsReady(st2);
            report["processPath"] = Environment.ProcessPath;
            report["isLoopbackUrl"] = st.UiUrl.StartsWith("http://127.0.0.1:", StringComparison.Ordinal);

            var ok = (bool)report["uiHealthy"]!
                      && (bool)report["depsOk"]!
                      && report["node"] is string
                      && (bool)report["duplicateStartOk"]!
                      && (bool)report["isLoopbackUrl"]!;
            report["ok"] = ok;

            var home = svc.TaktHome;
            if ((home.Contains("takt-", StringComparison.OrdinalIgnoreCase) ||
                 home.Contains("claudebridge-", StringComparison.OrdinalIgnoreCase)) &&
                (home.Contains("Temp", StringComparison.OrdinalIgnoreCase) ||
                 home.Contains("tmp", StringComparison.OrdinalIgnoreCase)))
            {
                try { svc.StopServices(); report["stoppedIsolated"] = true; }
                catch (Exception ex) { report["stopWarning"] = ex.Message; }
            }
            else
            {
                report["stoppedIsolated"] = false;
                report["stopNote"] = "Non-temp CLAUDEBRIDGE_HOME left running (do not kill user services)";
            }

            WriteOut(opts.SelfCheckOut, report);
            TryWriteConsole(JsonSerializer.Serialize(report, new JsonSerializerOptions { WriteIndented = true }));
            return ok ? 0 : 1;
        }
        catch (Exception ex)
        {
            report["ok"] = false;
            report["error"] = ex.Message;
            WriteOut(opts.SelfCheckOut, report);
            TryWriteConsole(JsonSerializer.Serialize(report, new JsonSerializerOptions { WriteIndented = true }));
            return 1;
        }
    }

    static void TryWriteConsole(string text)
    {
        try
        {
            Console.OutputEncoding = Encoding.UTF8;
            Console.WriteLine(text);
        }
        catch
        {
            // WinExe may have no stdout handle
        }
    }

    static void WriteOut(string? path, Dictionary<string, object?> report)
    {
        if (string.IsNullOrWhiteSpace(path)) return;
        var dir = Path.GetDirectoryName(path);
        if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
        var json = JsonSerializer.Serialize(report, new JsonSerializerOptions { WriteIndented = true });
        File.WriteAllText(path, json, new UTF8Encoding(encoderShouldEmitUTF8Identifier: true));
    }
}
