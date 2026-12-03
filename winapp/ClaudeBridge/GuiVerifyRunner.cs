using System.Drawing.Imaging;

using System.Text;

using System.Text.Json;

using Microsoft.Web.WebView2.Core;

using Microsoft.Web.WebView2.WinForms;

namespace ClaudeBridge;

/// <summary>

/// Real WebView2 verification: EnsureCoreWebView2Async, navigate, DOM checks, CapturePreviewAsync.

/// Does not connect to a real VPS; empty-host validation only.

/// </summary>

static class GuiVerifyRunner

{

    static string? _logPath;

    static void Log(string msg)

    {

        try

        {

            var line = DateTime.Now.ToString("HH:mm:ss.fff") + " " + msg + Environment.NewLine;

            if (!string.IsNullOrEmpty(_logPath)) File.AppendAllText(_logPath, line, Encoding.UTF8);

            TryConsole(line.TrimEnd());

        }

        catch { }

    }

    public static int Run(AppPaths paths, CliOptions opts)

    {

        var outDir = opts.GuiVerifyOutDir;

        if (string.IsNullOrWhiteSpace(outDir))

            outDir = Path.Combine(paths.RepoRoot, "winapp", "gui-verify-evidence");

        Directory.CreateDirectory(outDir);

        _logPath = Path.Combine(outDir, "guiverify-steps.log");

        try { File.WriteAllText(_logPath, "", Encoding.UTF8); } catch { }

        Log("Run begin outDir=" + outDir);

        var report = new Dictionary<string, object?>

        {

            ["ok"] = false,

            ["mode"] = "GuiVerify",

            ["guiShown"] = true,

            ["guiOperatedByHuman"] = false,

            ["embeddedWebView"] = false,

            ["note"] = "Automated WebView2 capture; human click path may still differ"

        };

        ServiceManager? svc = null;

        try

        {

            svc = new ServiceManager(paths);

            Log("TaktHome=" + svc.TaktHome + " port=" + svc.UiPort);

            report["taktHome"] = svc.TaktHome;

            report["webView2RuntimeDir"] = paths.WebView2RuntimeDir;

            report["webView2RuntimePresent"] = !string.IsNullOrEmpty(paths.WebView2RuntimeDir);

            Log("StartServices...");

            var st = svc.StartServices();

            Log("services ui=" + st.UiUrl + " wiz=" + st.WizardUrl + " ok=" + st.Ok);

            report["uiUrl"] = st.UiUrl;

            report["wizardUrl"] = st.WizardUrl;

            report["uiHealthy"] = svc.IsReady(st);

            Log("uiHealthy=" + report["uiHealthy"]);

            var form = new Form

            {

                Text = "TAKT GuiVerify (auto)",

                Width = 1100,

                Height = 780,

                StartPosition = FormStartPosition.CenterScreen,

                ShowInTaskbar = true,

                TopMost = true,

                WindowState = FormWindowState.Normal,

                Visible = true

            };

            var web = new WebView2 { Dock = DockStyle.Fill };

            form.Controls.Add(web);

            var tcs = new TaskCompletionSource<int>(TaskCreationOptions.RunContinuationsAsynchronously);

            form.Shown += async (_, _) =>

            {

                Log("Shown fired");

                try

                {

                    var userData = Path.Combine(svc.TaktHome, "webview2-userdata-verify-" + Guid.NewGuid().ToString("N").Substring(0, 8));

                    Directory.CreateDirectory(userData);

                    Log("EnsureCoreWebView2 userData=" + userData);

                    CoreWebView2Environment env;

                    if (!string.IsNullOrEmpty(paths.WebView2RuntimeDir) &&

                        File.Exists(Path.Combine(paths.WebView2RuntimeDir, "msedgewebview2.exe")))

                    {

                        env = await CoreWebView2Environment.CreateAsync(paths.WebView2RuntimeDir, userData);

                    }

                    else

                    {

                        env = await CoreWebView2Environment.CreateAsync(userDataFolder: userData);

                    }

                    await web.EnsureCoreWebView2Async(env);

                    Log("WebView2 ready");

                    report["embeddedWebView"] = true;

                    report["ensureCoreWebView2Async"] = true;

                    Log("nav home " + st.UiUrl);

                    var welcomeUrl = st.UiUrl.TrimEnd('/') + "/welcome.html";
                    await NavigateAndWait(web, welcomeUrl);
                    for (int i = 0; i < 20; i++)
                    {
                        var w1 = await web.CoreWebView2.ExecuteScriptAsync("document.getElementById('btnStart') ? '1' : '0'");
                        if (w1 != null && w1.Contains("1")) break;
                        await Task.Delay(200);
                    }
                    Log("capture 00-welcome");
                    await Capture(web, Path.Combine(outDir, "00-welcome.png"));
                    var welcomeDom = await web.CoreWebView2.ExecuteScriptAsync("(() => ({hasStart:!!document.getElementById('btnStart'), hasContinue:!!document.getElementById('btnContinue'), title:(document.querySelector('h1')||{}).textContent||''}))()");
                    report["welcomeDom"] = welcomeDom;
                    await NavigateAndWait(web, st.UiUrl.TrimEnd('/') + "/home.html");
                    for (int i = 0; i < 30; i++)
                    {
                        var n = await web.CoreWebView2.ExecuteScriptAsync("document.getElementById('taktAppNav') ? '1' : '0'");
                        if (n != null && n.Contains("1")) break;
                        await Task.Delay(200);
                    }
                    Log("capture 01-home");
                    await Capture(web, Path.Combine(outDir, "01-home.png"));

                    var homeDom = await web.CoreWebView2.ExecuteScriptAsync(

                        "(() => ({hasNav:!!document.getElementById('taktAppNav'), hasWizardLink:!!document.querySelector('a[href=\\'/wizard.html\\']'), title:document.title, ctx:(document.getElementById('ctxPath')||{}).textContent||'', cta:(document.getElementById('btnStartDefaultSessionLabel')||{}).textContent||''}))()");

                    report["homeDom"] = homeDom;

                    var emptyCta = await web.CoreWebView2.ExecuteScriptAsync("(() => ({label:(document.getElementById('btnStartDefaultSessionLabel')||{}).textContent||'', mode:(document.getElementById('btnStartDefaultSession')||{}).dataset.mode||''}))()");

                    report["emptyCta"] = emptyCta;

                    Log("nav wizard " + st.WizardUrl);

                    await NavigateAndWait(web, st.WizardUrl);

                    for (int i = 0; i < 25; i++)

                    {

                        var t = await web.CoreWebView2.ExecuteScriptAsync("(document.getElementById('rail')||{}).innerText||''");

                        if (t != null && t.Contains("填写")) break;

                        await Task.Delay(200);

                    }

                    Log("capture 02-wizard");

                    await Capture(web, Path.Combine(outDir, "02-wizard.png"));

                    var wizDom = await web.CoreWebView2.ExecuteScriptAsync(

                        "(() => ({rail:!!document.getElementById('rail'), connectPanel:!!document.getElementById('p_connect'), title:(document.getElementById('title')||{}).textContent||'', hostPh:(document.getElementById('host')||{}).placeholder||'', userDefault:(document.getElementById('user')||{}).value||'', btn:(document.getElementById('btnStart')||{}).textContent||'', logDrawer:!!document.querySelector('details.drawer')}))()");

                    report["wizardDom"] = wizDom;
                    var staticOk = await web.CoreWebView2.ExecuteScriptAsync("(() => { const host=document.getElementById('host'); const rail=document.getElementById('rail'); const style=host?getComputedStyle(host):null; const panel=document.getElementById('p_connect'); return JSON.stringify({host:!!host, hostDisplay:style&&style.display, panelOn:!!(panel&&panel.classList.contains('on')), railLis:(rail?rail.querySelectorAll('li').length:0), hasBanner:!!document.getElementById('bootBanner'), ver:(document.getElementById('uiVer')||{}).textContent||'', app:!!window.__TAKT_WIZARD_APP__}); })()");
                    report["staticFormVisible"] = staticOk;

                    await web.CoreWebView2.ExecuteScriptAsync("window.alert=function(m){window.__taktLastAlert=String(m);};");

                    var emptyHost = await web.CoreWebView2.ExecuteScriptAsync(

                        "(() => { try { document.getElementById('host').value=''; document.getElementById('user').value='ubuntu'; document.getElementById('btnStart').click(); return JSON.stringify({cfgErr:(document.getElementById('err_connect')||{}).textContent||'', alert:window.__taktLastAlert||''}); } catch(e){ return JSON.stringify({err:e.message}); } })()");

                    report["emptyHostValidation"] = emptyHost;

                    await Task.Delay(400);

                    Log("capture 03-empty-host");

                    await Capture(web, Path.Combine(outDir, "03-wizard-empty-host.png"));

                    await web.CoreWebView2.ExecuteScriptAsync("(() => { const d=document.querySelector('details.drawer'); if(d){ d.open=true; } const a=document.querySelector('#p_connect details'); if(a){ a.open=true; } })()");

                    await Task.Delay(300);

                    Log("capture 04-log-advanced");

                    await Capture(web, Path.Combine(outDir, "04-wizard-log-advanced.png"));
                    await web.CoreWebView2.ExecuteScriptAsync("if(window.taktShowBoot){taktShowBoot(\"[TEST] script-fail banner; form must stay visible\");}");
                    await Task.Delay(300);
                    await Capture(web, Path.Combine(outDir, "05-wizard-script-fail-banner.png"));
                    var bannerDom = await web.CoreWebView2.ExecuteScriptAsync("(() => ({bannerOn:!!(document.getElementById('bootBanner')&&document.getElementById('bootBanner').classList.contains('on')), host:!!document.getElementById('host'), panelOn:!!(document.getElementById('p_connect')&&document.getElementById('p_connect').classList.contains('on'))}))()");
                    report["scriptFailBanner"] = bannerDom;
                    // Simulate old-backend probe failure UX (NavigateToString) without touching user :3080
                    var fakeFail = new ServiceManager.CompatProbeResult
                    {
                        Ok = false,
                        Summary = "检测到旧本机后台，与当前程序不兼容。",
                        Failures = new System.Collections.Generic.List<string>
                        {
                            "欢迎页（/welcome.html）返回 404，需要 200。旧后台常见「Not found」。",
                            "向导脚本（/wizard-app.js）返回 404，需要 200。",
                            "后台协议版本不足（assetProto=无，需要 ≥ 1）。"
                        }
                    };
                    var sb = new StringBuilder();
                    foreach (var f in fakeFail.Failures)
                        sb.Append("<li>").Append(System.Net.WebUtility.HtmlEncode(f)).Append("</li>");
                    var upHtml =
                        "<!DOCTYPE html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\"/><title>需要更新本机服务</title>" +
                        "<style>body{margin:0;font:15px/1.55 system-ui;background:#0f1218;color:#e7ecf3;padding:28px}.card{max-width:640px;margin:0 auto;background:#1a2030;border:1px solid #2a3344;border-radius:14px;padding:22px}button{margin-top:12px;padding:12px 16px;border:0;border-radius:10px;background:#6ea8fe;color:#081018;font-weight:600}</style></head><body><div class=\"card\">" +
                        "<h1>检测到旧本机后台</h1><p>" + System.Net.WebUtility.HtmlEncode(fakeFail.Summary) + "</p><ul>" + sb +
                        "</ul><button>确认重启本工具服务</button></div></body></html>";
                    web.CoreWebView2.NavigateToString(upHtml);
                    await Task.Delay(400);
                    await Capture(web, Path.Combine(outDir, "06-upgrade-required.png"));
                    report["upgradePageShown"] = true;


                    var liveProbe = svc.ProbeRequiredAssets(st);
                    report["compatProbe"] = new Dictionary<string, object?> {
                        ["ok"] = liveProbe.Ok,
                        ["failures"] = liveProbe.Failures,
                        ["assetProto"] = liveProbe.PlatformAssetProto,
                        ["uiAssetsVersion"] = liveProbe.PlatformUiAssetsVersion
                    };
                    report["ok"] = report["embeddedWebView"] is true && report["uiHealthy"] is true && liveProbe.Ok;

                    Log("done ok=" + report["ok"]);

                    tcs.TrySetResult((bool)report["ok"]! ? 0 : 1);

                }

                catch (Exception ex)

                {

                    Log("ERROR " + ex);

                    report["error"] = ex.ToString();

                    tcs.TrySetResult(1);

                }

                finally

                {

                    try { form.Close(); } catch { }

                    try { Application.ExitThread(); } catch { }

                    try { Application.Exit(); } catch { }

                }

            };

            Log("Application.Run");

            Application.Run(form);

            Log("Application.Run returned");

            if (!tcs.Task.Wait(5000))

            {

                Log("tcs timeout");

                report["error"] = (report.GetValueOrDefault("error")?.ToString() ?? "") + "; tcs timeout";

            }

            var code = tcs.Task.IsCompleted ? tcs.Task.Result : 1;

            var home = svc.TaktHome;

            if (home.Contains("Temp", StringComparison.OrdinalIgnoreCase) ||

                home.Contains("gui-verify", StringComparison.OrdinalIgnoreCase) ||

                home.Contains("takt-layout", StringComparison.OrdinalIgnoreCase) ||

                home.Contains("takt-exe", StringComparison.OrdinalIgnoreCase))

            {

                // keep services for reuse; do not stop isolated stack here

                report["stoppedIsolated"] = false;

                report["keepIsolatedServices"] = true;

            }

            var jsonPath = Path.Combine(outDir, "report.json");

            report["evidenceDir"] = outDir;

            File.WriteAllText(jsonPath, JsonSerializer.Serialize(report, new JsonSerializerOptions { WriteIndented = true }), new UTF8Encoding(true));

            TryConsole(JsonSerializer.Serialize(report, new JsonSerializerOptions { WriteIndented = true }));

            Log("exit " + code);

            return code;

        }

        catch (Exception ex)

        {

            Log("FATAL " + ex);

            report["error"] = ex.ToString();

            try

            {

                Directory.CreateDirectory(outDir);

                File.WriteAllText(Path.Combine(outDir, "report.json"),

                    JsonSerializer.Serialize(report, new JsonSerializerOptions { WriteIndented = true }), new UTF8Encoding(true));

            }

            catch { }

            TryConsole(ex.ToString());

            return 1;

        }

    }

    static async Task NavigateAndWait(WebView2 web, string url)

    {

        Log("Navigate " + url);

        var tcs = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);

        void Handler(object? s, CoreWebView2NavigationCompletedEventArgs e)

        {

            web.CoreWebView2.NavigationCompleted -= Handler;

            Log("NavCompleted success=" + e.IsSuccess);

            tcs.TrySetResult(e.IsSuccess);

        }

        web.CoreWebView2.NavigationCompleted += Handler;

        web.CoreWebView2.Navigate(url);

        var completed = await Task.WhenAny(tcs.Task, Task.Delay(20000));

        if (completed != tcs.Task) throw new TimeoutException("Navigation timeout: " + url);

        await Task.Delay(500);

    }

    static async Task Capture(WebView2 web, string path)

    {

        await using var ms = new MemoryStream();

        await web.CoreWebView2.CapturePreviewAsync(CoreWebView2CapturePreviewImageFormat.Png, ms);

        await File.WriteAllBytesAsync(path, ms.ToArray());

        Log("wrote " + path + " bytes=" + new FileInfo(path).Length);

    }

    static void TryConsole(string s)

    {

        try { Console.OutputEncoding = Encoding.UTF8; Console.WriteLine(s); } catch { }

    }

}

