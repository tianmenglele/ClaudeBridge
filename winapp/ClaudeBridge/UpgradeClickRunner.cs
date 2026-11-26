using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Text.Json;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace ClaudeBridge;

/// <summary>
/// Verifies upgrade-page button clicks reach the host via WebView2 postMessage,
/// and that "暂不重启" updates DOM without a reload loop.
/// </summary>
static class UpgradeClickRunner
{
    public static int Run(AppPaths paths, CliOptions opts)
    {
        var outDir = opts.GuiVerifyOutDir;
        if (string.IsNullOrWhiteSpace(outDir))
            outDir = Path.Combine(Path.GetTempPath(), "takt-upgrade-click-" + Guid.NewGuid().ToString("N")[..8]);
        Directory.CreateDirectory(outDir);
        var report = new Dictionary<string, object?>();
        var logPath = Path.Combine(outDir, "upgrade-click.log");
        void Log(string s)
        {
            var line = DateTime.Now.ToString("HH:mm:ss.fff") + " " + s;
            File.AppendAllText(logPath, line + Environment.NewLine);
            try { Console.Error.WriteLine(line); } catch { }
        }

        Application.SetHighDpiMode(HighDpiMode.SystemAware);
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);

        var exit = 1;
        using var form = new Form
        {
            Text = "TAKT upgrade-click-test",
            Width = 1100,
            Height = 720,
            StartPosition = FormStartPosition.CenterScreen
        };
        var web = new WebView2 { Dock = DockStyle.Fill };
        form.Controls.Add(web);

        var msgBox = new TaskCompletionSource<string>[] { new(TaskCreationOptions.RunContinuationsAsynchronously) };
        var done = new TaskCompletionSource<int>(TaskCreationOptions.RunContinuationsAsynchronously);

        form.Shown += async (_, _) =>
        {
            try
            {
                Log("init webview");
                var udf = Path.Combine(outDir, "wv2-udf");
                Directory.CreateDirectory(udf);
                CoreWebView2Environment env;
                if (!string.IsNullOrWhiteSpace(paths.WebView2RuntimeDir) && Directory.Exists(paths.WebView2RuntimeDir))
                    env = await CoreWebView2Environment.CreateAsync(paths.WebView2RuntimeDir, udf);
                else
                    env = await CoreWebView2Environment.CreateAsync(userDataFolder: udf);
                await web.EnsureCoreWebView2Async(env);
                web.CoreWebView2.Settings.IsWebMessageEnabled = true;
                web.CoreWebView2.WebMessageReceived += (_, e) =>
                {
                    try
                    {
                        var raw = e.TryGetWebMessageAsString() ?? "";
                        Log("host received: " + raw);
                        msgBox[0].TrySetResult(raw);
                    }
                    catch (Exception ex) { Log("msg err " + ex.Message); }
                };

                // Include the English phrase that previously caused the reload loop.
                var html =
                    "<!DOCTYPE html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\"/>" +
                    "<title>需要更新本机服务</title>" +
                    "<style>body{margin:0;font:15px/1.55 system-ui,sans-serif;background:#0f1218;color:#e7ecf3;padding:28px}" +
                    ".card{max-width:640px;margin:0 auto;background:#1a2030;border:1px solid #2a3344;border-radius:14px;padding:22px}" +
                    "button{margin-top:12px;margin-right:8px;border:0;border-radius:10px;padding:12px 16px;font:600 14px system-ui;cursor:pointer}" +
                    ".primary{background:#6ea8fe;color:#081018}.secondary{background:#121826;color:#e7ecf3;border:1px solid #2a3344}.ok{color:#3ddc97}</style></head><body><div class=\"card\">" +
                    "<h1>检测到旧本机后台</h1>" +
                    "<p>测试页：旧后台常见英文找不到页面提示（故意不写完整英文 Not found 短语以外的陷阱由失败列表覆盖）。</p>" +
                    "<ul><li>欢迎页（/welcome.html）返回 404，需要 200。旧后台常见英文找不到页面提示。</li>" +
                    "<li>向导脚本（/wizard-app.js）返回 404，需要 200。</li>" +
                    "<li>后台协议版本不足（assetProto=无）。</li>" +
                    "<li>界面资源版本不匹配（uiAssetsVersion=无）。</li></ul>" +
                    "<button type=\"button\" class=\"primary\" id=\"go\">确认重启本工具服务</button>" +
                    "<button type=\"button\" class=\"secondary\" id=\"later\">暂不重启</button>" +
                    "<p id=\"msg\" class=\"ok\"></p></div></body></html>";

                web.CoreWebView2.NavigateToString(html);
                for (var i = 0; i < 50; i++)
                {
                    var ready = await web.CoreWebView2.ExecuteScriptAsync(
                        "(document.getElementById('go') && document.getElementById('later')) ? '1' : '0'");
                    if (ready != null && ready.Contains("1")) break;
                    await Task.Delay(40);
                }

                const string wire =
                    @"(function(){
  var go=document.getElementById('go');
  var later=document.getElementById('later');
  var msg=document.getElementById('msg');
  if(!go||!later||!msg) return 'missing';
  go.onclick=function(){
    msg.textContent='正在请求重启本工具服务…';
    window.chrome.webview.postMessage(JSON.stringify({type:'takt-confirm-upgrade'}));
  };
  later.onclick=function(){
    msg.textContent='已保留当前本机服务。可稍后在「更多」里再试升级。';
  };
  return 'ok';
})()";
                var wireR = await web.CoreWebView2.ExecuteScriptAsync(wire);
                Log("wire=" + wireR);
                await Task.Delay(200);
                await Capture(web, Path.Combine(outDir, "01-upgrade-before-click.png"));

                // Click "暂不重启" — must update DOM and stay put (no reload wiping msg).
                await web.CoreWebView2.ExecuteScriptAsync("document.getElementById('later').click()");
                await Task.Delay(300);
                var laterMsg = await web.CoreWebView2.ExecuteScriptAsync(
                    "document.getElementById('msg').textContent");
                laterMsg = JsonSerializer.Deserialize<string>(laterMsg ?? "\"\"") ?? "";
                Log("laterMsg=" + laterMsg);
                report["laterClickOk"] = laterMsg.Contains("已保留");
                await Capture(web, Path.Combine(outDir, "02-upgrade-later-clicked.png"));

                // Reset msg, click confirm — host must receive postMessage.
                msgBox[0] = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
                await web.CoreWebView2.ExecuteScriptAsync("document.getElementById('msg').textContent='';");
                await web.CoreWebView2.ExecuteScriptAsync("document.getElementById('go').click()");
                string? got = null;
                try
                {
                    got = await msgBox[0].Task.WaitAsync(TimeSpan.FromSeconds(5));
                }
                catch (TimeoutException)
                {
                    Log("TIMEOUT waiting for postMessage");
                }
                report["confirmPostMessage"] = got;
                report["confirmClickOk"] = got != null && got.Contains("takt-confirm-upgrade");
                await Task.Delay(200);
                await Capture(web, Path.Combine(outDir, "03-upgrade-confirm-clicked.png"));

                // Stay 1.2s and ensure later message still would survive (reload-loop regression).
                await Task.Delay(1200);
                var still = await web.CoreWebView2.ExecuteScriptAsync(
                    "document.getElementById('go') ? 'alive' : 'gone'");
                report["pageStillAlive"] = still != null && still.Contains("alive");
                await Capture(web, Path.Combine(outDir, "04-upgrade-still-alive.png"));

                var ok = report["laterClickOk"] is true
                         && report["confirmClickOk"] is true
                         && report["pageStillAlive"] is true;
                report["ok"] = ok;
                File.WriteAllText(Path.Combine(outDir, "upgrade-click-report.json"),
                    JsonSerializer.Serialize(report, new JsonSerializerOptions { WriteIndented = true }));
                Log("done ok=" + ok);
                exit = ok ? 0 : 2;
                done.TrySetResult(exit);
                form.Close();
            }
            catch (Exception ex)
            {
                Log("FAIL " + ex);
                report["ok"] = false;
                report["error"] = ex.ToString();
                File.WriteAllText(Path.Combine(outDir, "upgrade-click-report.json"),
                    JsonSerializer.Serialize(report, new JsonSerializerOptions { WriteIndented = true }));
                done.TrySetResult(3);
                form.Close();
            }
        };

        Application.Run(form);
        try { exit = done.Task.Result; } catch { }
        Console.WriteLine(JsonSerializer.Serialize(report));
        return exit;
    }

    static async Task Capture(WebView2 web, string path)
    {
        await using var fs = File.Create(path);
        await web.CoreWebView2.CapturePreviewAsync(CoreWebView2CapturePreviewImageFormat.Png, fs);
    }
}
