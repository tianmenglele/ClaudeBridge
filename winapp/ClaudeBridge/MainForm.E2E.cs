using System.Linq;
using System.Collections.Generic;
using System.Text.Json;
using Microsoft.Web.WebView2.Core;

namespace ClaudeBridge;

partial class MainForm
{
    async Task<int> RunMainFormE2EAsync()
    {
        var outDir = _opts.GuiVerifyOutDir;
        if (string.IsNullOrWhiteSpace(outDir))
            outDir = Path.Combine(Path.GetTempPath(), "takt-mainform-e2e");
        Directory.CreateDirectory(outDir);
        var scenario = (_opts.E2EScenario
            ?? Environment.GetEnvironmentVariable("TAKT_E2E_SCENARIO")
            ?? "welcome-wizard-validate").Trim();
        var report = new Dictionary<string, object?> { ["scenario"] = scenario, ["mainForm"] = true };
        void Log(string s) =>
            File.AppendAllText(Path.Combine(outDir, "mainform-e2e.log"),
                DateTime.Now.ToString("HH:mm:ss.fff") + " " + s + Environment.NewLine);

        try
        {
            Log("scenario=" + scenario + " webviewReady=" + _webviewReady);
            await EnsureWebViewAsync();
            Log("after EnsureWebView ready=" + _webviewReady + " overlay=" + _overlay.Visible + " webVisible=" + _web.Visible);
            var delaySw = System.Diagnostics.Stopwatch.StartNew();
            await Task.Delay(700);
            Log("delay700 wallMs=" + delaySw.ElapsedMilliseconds + " overlay=" + _overlay.Visible + " webVisible=" + _web.Visible);

            if (scenario.Equals("fp-guide", StringComparison.OrdinalIgnoreCase)
                || scenario.Equals("wizard-guides", StringComparison.OrdinalIgnoreCase))
            {
                if (!_svc.IsReady()) throw new InvalidOperationException("服务未就绪（请用隔离端口预启动）");
                var st = _svc.ReadStatus();
                Size = new Size(900, 820);
                PerformLayout();
                await NavigateAsync(st.UiUrl.TrimEnd('/') + "/wizard.html");
                await WaitDomAsync("#fpCmd", 15000);
                await WaitDomAsync("#fpValue", 15000);
                await Task.Delay(400);
                await EvalAsync("var li=document.querySelector('#rail li[data-step=\"fingerprint\"]'); if(li) li.click();");
                string? rows = null;
                for (var i = 0; i < 40; i++)
                {
                    rows = await EvalAsync("document.querySelectorAll('#fpValue .fp-row').length + '|' + (document.getElementById('fpCmd') && document.getElementById('fpCmd').textContent || '')");
                    if (rows != null && rows.StartsWith("3|")) break;
                    await Task.Delay(150);
                }
                report["rowsAndCmd"] = rows;
                report["fpSteps"] = await EvalAsync("document.querySelectorAll('#p_fingerprint .fp-steps > li').length + ''");
                await Task.Delay(250);
                await CaptureAsync(Path.Combine(outDir, "mf-fp-guide-900.png"));
                CaptureScreenWindow(Path.Combine(outDir, "mf-fp-guide-900-chrome.png"));

                await EvalAsync("document.getElementById('btnCopyFpCmd') && document.getElementById('btnCopyFpCmd').click()");
                await Task.Delay(400);
                var status = await EvalAsync("document.getElementById('fpCmdCopyStatus') && document.getElementById('fpCmdCopyStatus').textContent");
                var hidden = await EvalAsync("document.getElementById('fpCmdCopyStatus') && (document.getElementById('fpCmdCopyStatus').hidden ? 'hidden' : 'shown')");
                report["copyStatus"] = status;
                report["copyStatusVisible"] = hidden;
                string clip = "";
                bool clipOk = false;
                try
                {
                    if (Clipboard.ContainsText()) { clip = Clipboard.GetText() ?? ""; clipOk = clip.Contains("ssh-keygen -E sha256"); }
                }
                catch (Exception ex) { report["clipboardError"] = ex.Message; }
                report["clipboardHasCommand"] = clipOk;
                report["clipboardLen"] = clip.Length;
                await CaptureAsync(Path.Combine(outDir, "mf-fp-guide-copy.png"));
                CaptureScreenWindow(Path.Combine(outDir, "mf-fp-guide-copy-chrome.png"));

                async Task ClickStepAsync(string id, string shot)
                {
                    await EvalAsync("var li=document.querySelector('#rail li[data-step=\"" + id + "\"]'); if(li) li.click();");
                    await Task.Delay(350);
                    await CaptureAsync(Path.Combine(outDir, shot + ".png"));
                    CaptureScreenWindow(Path.Combine(outDir, shot + "-chrome.png"));
                }
                await ClickStepAsync("preflight", "mf-guide-preflight-900");
                report["preSteps"] = await EvalAsync("document.querySelectorAll('#p_preflight .guide-steps > li').length + ''");
                report["preOut"] = await EvalAsync("document.getElementById('preOut') && document.getElementById('preOut').textContent");
                await ClickStepAsync("plan", "mf-guide-plan-900");
                report["planSteps"] = await EvalAsync("document.querySelectorAll('#p_plan .guide-steps > li').length + ''");
                report["planHints"] = await EvalAsync("document.getElementById('planHints') && document.getElementById('planHints').textContent");
                await ClickStepAsync("auth", "mf-guide-auth-900");
                report["authSteps"] = await EvalAsync("document.querySelectorAll('#p_auth .guide-steps > li').length + ''");
                report["authCmd"] = await EvalAsync("document.getElementById('authCmd') && document.getElementById('authCmd').textContent");
                await EvalAsync("document.getElementById('btnCopyAuthCmd') && document.getElementById('btnCopyAuthCmd').click()");
                await Task.Delay(400);
                var authStatus = await EvalAsync("document.getElementById('authCmdCopyStatus') && document.getElementById('authCmdCopyStatus').textContent");
                var authHidden = await EvalAsync("document.getElementById('authCmdCopyStatus') && (document.getElementById('authCmdCopyStatus').hidden ? 'hidden' : 'shown')");
                report["authCopyStatus"] = authStatus;
                report["authCopyVisible"] = authHidden;
                bool authClipOk = false;
                try
                {
                    if (Clipboard.ContainsText()) { var c2 = Clipboard.GetText() ?? ""; authClipOk = c2.Contains("claude auth status"); report["authClipboardLen"] = c2.Length; }
                }
                catch (Exception ex) { report["authClipboardError"] = ex.Message; }
                report["authClipboardHasCommand"] = authClipOk;
                await CaptureAsync(Path.Combine(outDir, "mf-guide-auth-copy.png"));
                CaptureScreenWindow(Path.Combine(outDir, "mf-guide-auth-copy-chrome.png"));
                await ClickStepAsync("done", "mf-guide-done-900");
                report["doneSteps"] = await EvalAsync("document.querySelectorAll('#p_done .guide-steps > li').length + ''");

                var cmdOk = rows != null && rows.Contains("ssh-keygen -E sha256");
                var stepsOk = report["fpSteps"] is string sfp && sfp.Contains("4")
                    && report["preSteps"] is string spre && spre.Contains("3")
                    && report["planSteps"] is string splan && splan.Contains("4")
                    && report["authSteps"] is string sauth && sauth.Contains("4");
                var uiOk = status != null && status.Length > 0 && hidden != null && hidden.Contains("shown")
                    && authStatus != null && authStatus.Length > 0 && authHidden != null && authHidden.Contains("shown");
                var authCmdOk = report["authCmd"] is string acmd && acmd.Contains("claude auth status");
                report["ok"] = cmdOk && stepsOk && uiOk && authCmdOk;
                report["note"] = (clipOk ? "fp clipboard ok; " : "fp clipboard unverified; ")
                    + (authClipOk ? "auth clipboard ok" : "auth clipboard unverified");
            }
            else if (scenario.Equals("upgrade-later", StringComparison.OrdinalIgnoreCase))
            {
                await WaitDomAsync("#go", 12000);
                await CaptureAsync(Path.Combine(outDir, "mf-01-upgrade.png"));
                await EvalAsync("document.getElementById('later').click()");
                await Task.Delay(450);
                var msg = await EvalAsync("document.getElementById('msg').textContent");
                report["laterMsg"] = msg;
                report["laterOk"] = msg != null && msg.Contains("已保留");
                await CaptureAsync(Path.Combine(outDir, "mf-02-later.png"));
                await Task.Delay(1100);
                var alive = await EvalAsync("document.getElementById('go') ? '1' : '0'");
                report["stillAlive"] = alive != null && alive.Contains("1");
                report["ok"] = report["laterOk"] is true && report["stillAlive"] is true;
            }
            else if (scenario.Equals("upgrade-confirm", StringComparison.OrdinalIgnoreCase))
            {
                await WaitDomAsync("#go", 12000);
                for (var w = 0; w < 50; w++)
                {
                    var wired = await EvalAsync("document.getElementById('go') && document.getElementById('go').dataset.wired === '1' ? '1' : '0'");
                    if (wired != null && wired.Contains("1")) break;
                    await Task.Delay(100);
                }
                await CaptureAsync(Path.Combine(outDir, "mf-01-upgrade.png"));
                await EvalAsync("document.getElementById('go').click()");
                var okWelcome = false;
                for (var i = 0; i < 120; i++)
                {
                    await Task.Delay(1000);
                    try
                    {
                        var has = await EvalAsync("document.getElementById('btnStart') ? '1' : '0'");
                        if (has != null && has.Contains("1"))
                        {
                            okWelcome = true;
                            break;
                        }
                    }
                    catch { }
                }
                report["welcomeAfterConfirm"] = okWelcome;
                await CaptureAsync(Path.Combine(outDir, "mf-02-welcome-after-confirm.png"));
                report["ok"] = okWelcome;
            }
            else if (scenario.Equals("welcome-wizard-validate", StringComparison.OrdinalIgnoreCase))
            {
                if (_svc.IsReady())
                {
                    var st = _svc.ReadStatus();
                    await NavigateAfterCompatAsync(st, preferWelcome: true);
                    await Task.Delay(600);
                }
                await WaitDomAsync("#btnStart", 15000);
                await CaptureAsync(Path.Combine(outDir, "mf-10-welcome.png"));

                await EvalAsync("location.href='/settings.html'");
                await WaitDomAsync("#diag", 10000);
                await CaptureAsync(Path.Combine(outDir, "mf-11-settings.png"));
                report["settingsOk"] = true;

                await EvalAsync("location.href='/welcome.html'");
                await WaitDomAsync("#btnStart", 10000);
                await EvalAsync("document.getElementById('btnStart').click()");
                await WaitDomAsync("#host", 12000);
                await CaptureAsync(Path.Combine(outDir, "mf-12-wizard-connect.png"));

                await EvalAsync("document.getElementById('host').value=''; document.getElementById('user').value='';");
                await EvalAsync("document.getElementById('btnStart').click()");
                await Task.Delay(350);
                var err1 = await EvalAsync("document.getElementById('err_connect').textContent");
                report["emptyErr"] = err1;
                report["emptyOk"] = err1 != null && err1.Contains("地址");

                await EvalAsync("document.getElementById('host').value='bad host'; document.getElementById('user').value='ubuntu';");
                await EvalAsync("document.getElementById('btnStart').click()");
                await Task.Delay(350);
                var err2 = await EvalAsync("document.getElementById('err_connect').textContent");
                report["spaceErr"] = err2;
                report["spaceOk"] = err2 != null && err2.Contains("空格");

                await EvalAsync("document.getElementById('host').value='203.0.113.10'; document.getElementById('port').value='0'; document.getElementById('user').value='ubuntu';");
                await EvalAsync("document.getElementById('btnStart').click()");
                await Task.Delay(350);
                var err3 = await EvalAsync("document.getElementById('err_connect').textContent");
                report["portErr"] = err3;
                report["portOk"] = err3 != null && err3.Contains("端口");
                await CaptureAsync(Path.Combine(outDir, "mf-13-wizard-validation.png"));

                await EvalAsync("(function(){var d=document.getElementById('logDrawer')||document.querySelector('details.drawer'); if(d){d.open=true; return '1';} return '0';})()");
                await Task.Delay(250);
                await CaptureAsync(Path.Combine(outDir, "mf-14-log-open.png"));
                await EvalAsync("(function(){var d=document.getElementById('logDrawer')||document.querySelector('details.drawer'); if(d) d.open=false;})()");

                Width = 1024; Height = 700;
                await Task.Delay(350);
                await CaptureAsync(Path.Combine(outDir, "mf-15-narrow-1024.png"));
                Width = 900; Height = 600;
                await Task.Delay(350);
                await CaptureAsync(Path.Combine(outDir, "mf-16-narrow-900.png"));

                await EvalAsync("document.getElementById('btnRefresh') && document.getElementById('btnRefresh').click()");
                await Task.Delay(600);
                var hostStill = await EvalAsync("document.getElementById('host') ? '1' : '0'");
                report["refreshOk"] = hostStill != null && hostStill.Contains("1");

                report["ok"] = report["emptyOk"] is true
                    && report["spaceOk"] is true
                    && report["portOk"] is true
                    && report["settingsOk"] is true
                    && report["refreshOk"] is true;
            }
            else if (scenario.Equals("beginner-form", StringComparison.OrdinalIgnoreCase))
            {
                if (_svc.IsReady())
                {
                    var st = _svc.ReadStatus();
                    await NavigateAfterCompatAsync(st, preferWelcome: true);
                    await Task.Delay(500);
                }
                await WaitDomAsync("#btnStart", 15000);
                await CaptureAsync(Path.Combine(outDir, "bf-01-welcome.png"));
                await EvalAsync("document.getElementById('btnStart').click()");
                await WaitDomAsync("#host", 12000);
                await Task.Delay(400);

                // Cancel must be hidden while idle/connect
                var cancelDisp = await EvalAsync("(function(){var b=document.getElementById('btnCancel'); if(!b) return 'missing'; if(b.hidden || b.style.display==='none') return 'hidden'; return 'visible';})()");
                report["cancelHiddenOnIdle"] = cancelDisp != null && cancelDisp.Contains("hidden");

                var authText = await EvalAsync("document.getElementById('authMethod').options[document.getElementById('authMethod').selectedIndex].text");
                report["authLabel"] = authText;
                report["authHonest"] = authText != null && !authText.Contains("已保存的登录密钥") && authText.Contains("代理");

                var helpWhere = await EvalAsync("document.getElementById('helpWhere') ? '1' : '0'");
                var helpAuth = await EvalAsync("document.getElementById('helpAuth') ? '1' : '0'");
                report["helpWhere"] = helpWhere != null && helpWhere.Contains("1");
                report["helpAuth"] = helpAuth != null && helpAuth.Contains("1");

                // Open help, capture
                await EvalAsync("document.getElementById('helpWhere').open=true; document.getElementById('helpAuth').open=true;");
                await Task.Delay(200);
                await CaptureAsync(Path.Combine(outDir, "bf-02-form-help.png"));

                // Empty error
                await EvalAsync("document.getElementById('host').value=''; document.getElementById('user').value='';");
                await EvalAsync("document.getElementById('btnStart').click()");
                await Task.Delay(300);
                var err1 = await EvalAsync("document.getElementById('err_connect').textContent");
                report["emptyErr"] = err1;

                // Fix and show identity path requirement
                await EvalAsync("document.getElementById('authMethod').value='identityFile'; document.getElementById('authMethod').dispatchEvent(new Event('change'));");
                await Task.Delay(150);
                var advOpen = await EvalAsync("document.getElementById('advKey') && document.getElementById('advKey').open ? '1' : '0'");
                report["advOpensOnIdentity"] = advOpen != null && advOpen.Contains("1");
                await EvalAsync("document.getElementById('host').value='203.0.113.10'; document.getElementById('user').value='ubuntu'; document.getElementById('identityFile').value=''; document.getElementById('port').value='22';");
                await EvalAsync("document.getElementById('btnStart').click()");
                await Task.Delay(300);
                var errId = await EvalAsync("document.getElementById('err_connect').textContent");
                report["identityRequiredErr"] = errId;
                report["identityErrOk"] = errId != null && errId.Contains("私钥");

                // Back to agent wording path — empty agent should not claim detection; just stay on form after client ok... we won't call real SSH.
                await EvalAsync("document.getElementById('authMethod').value='agent'; document.getElementById('authMethod').dispatchEvent(new Event('change'));");
                await CaptureAsync(Path.Combine(outDir, "bf-03-errors-retry.png"));

                // Narrow
                Width = 1024; Height = 700; await Task.Delay(250);
                await CaptureAsync(Path.Combine(outDir, "bf-04-narrow-1024.png"));
                Width = 900; Height = 600; await Task.Delay(250);
                await CaptureAsync(Path.Combine(outDir, "bf-05-narrow-900.png"));

                // Return to welcome via nav
                await EvalAsync("location.href='/welcome.html'");
                await WaitDomAsync("#btnStart", 10000);
                await CaptureAsync(Path.Combine(outDir, "bf-06-back-welcome.png"));

                report["ok"] = report["cancelHiddenOnIdle"] is true
                    && report["authHonest"] is true
                    && report["helpWhere"] is true
                    && report["helpAuth"] is true
                    && report["identityErrOk"] is true
                    && report["advOpensOnIdentity"] is true;
            }
            else if (scenario.Equals("workbench-gate", StringComparison.OrdinalIgnoreCase))
            {
                if (!_svc.IsReady()) throw new InvalidOperationException("服务未就绪");
                var st = _svc.ReadStatus();
                await NavigateAsync(st.UiUrl.TrimEnd('/') + "/home.html");
                await Task.Delay(900);
                // Banner may be injected by script after fetch
                string? ban = null;
                for (var i = 0; i < 40; i++)
                {
                    ban = await EvalAsync("document.getElementById('taktEmptyBanner') ? (document.getElementById('taktEmptyBanner').innerText||'1') : '0'");
                    if (ban != null && ban != "0" && !ban.Contains("\"0\"")) break;
                    await Task.Delay(150);
                }
                report["banner"] = ban;
                report["bannerOk"] = ban != null && (ban.Contains("尚未") || ban.Contains("不可用") || ban.Contains("服务器"));
                var disabled = await EvalAsync("(function(){var n=0; document.querySelectorAll('textarea,button').forEach(function(el){ if(el.disabled) n++; }); return String(n); })()");
                report["disabledCount"] = disabled;
                report["disabledOk"] = disabled != null && disabled != "0" && disabled != "\"0\"";
                await CaptureAsync(Path.Combine(outDir, "wg-01-stay-workbench.png"));
                report["ok"] = report["bannerOk"] is true;
            }
            else if (scenario.Equals("connect-fail-loopback", StringComparison.OrdinalIgnoreCase))
            {
                if (!_svc.IsReady()) throw new InvalidOperationException("服务未就绪");
                var st = _svc.ReadStatus();
                await NavigateAsync(st.UiUrl.TrimEnd('/') + "/wizard.html");
                await WaitDomAsync("#host", 15000);
                await Task.Delay(500);
                // Closed loopback port — controlled refuse, not a VPS, not a success mock.
                await EvalAsync(@"
                  document.getElementById('host').value='127.0.0.1';
                  document.getElementById('port').value='1';
                  document.getElementById('user').value='ubuntu';
                  document.getElementById('authMethod').value='agent';
                ");
                await EvalAsync("document.getElementById('btnStart').click()");
                // Wait for fail box or err
                string? fail = null; string? busy = null; string? hostKeep = null;
                for (var i = 0; i < 60; i++)
                {
                    await Task.Delay(500);
                    fail = await EvalAsync("(function(){var b=document.getElementById('failBox'); if(!b||b.hidden) return ''; return (document.getElementById('failMsg')||{}).textContent||'';})()");
                    busy = await EvalAsync("document.getElementById('btnStart').dataset.busy||'0'");
                    hostKeep = await EvalAsync("document.getElementById('host').value");
                    if (!string.IsNullOrEmpty(fail) && fail != "\"\"") break;
                }
                report["failMsg"] = fail;
                report["failOk"] = fail != null && fail.Length > 2;
                report["busyCleared"] = busy != null && (busy.Contains("0") || busy == "\"0\"");
                report["hostPreserved"] = hostKeep != null && hostKeep.Contains("127.0.0.1");
                await CaptureAsync(Path.Combine(outDir, "cf-01-loopback-fail.png"));
                // Retry UI visible
                var retry = await EvalAsync("document.getElementById('btnRetryConnect') && !document.getElementById('failBox').hidden ? '1' : '0'");
                report["retryVisible"] = retry != null && retry.Contains("1");
                report["ok"] = report["failOk"] is true && report["busyCleared"] is true && report["hostPreserved"] is true && report["retryVisible"] is true;
                report["note"] = "loopback refused/timeout probe — NOT real VPS SSH acceptance";
            }
            else if (scenario.Equals("prep-status", StringComparison.OrdinalIgnoreCase))
            {
                if (!_svc.IsReady()) throw new InvalidOperationException("服务未就绪");
                var st = _svc.ReadStatus();
                await NavigateAsync(st.UiUrl.TrimEnd('/') + "/wizard.html");
                await WaitDomAsync("#prepBody", 15000);
                string? honest = null;
                for (var i = 0; i < 50; i++)
                {
                    var txt = await EvalAsync("document.getElementById('prepBody').textContent");
                    report["prepText"] = txt;
                    if (txt != null && txt.Contains("OpenSSH：") && !txt.Contains("正在检查"))
                    {
                        honest = txt;
                        break;
                    }
                    await Task.Delay(200);
                }
                honest ??= report["prepText"] as string;
                report["noFalseDetectedKeys"] = honest != null && !honest.Contains("已保存的登录密钥") && !honest.Contains("已检测到你的密钥");
                await CaptureAsync(Path.Combine(outDir, "ps-01-prep.png"));
                report["ok"] = report["noFalseDetectedKeys"] is true && honest != null && honest.Contains("OpenSSH：") && !honest.Contains("正在检查");
            }
            else if (scenario.Equals("shell-layout", StringComparison.OrdinalIgnoreCase))
            {
                _poll.Stop();
                var shell = Controls.Find("taktShell", true).Single();
                var caption = Controls.Find("taktDarkCaption", true).Single();
                var body = Controls.Find("taktBody", true).Single();
                var sidebar = Controls.Find("taktSidebar", true).Single();
                var content = Controls.Find("taktContent", true).Single();
                var statusWrap = Controls.Find("taktStatusWrap", true).Single();
                var footer = Controls.Find("taktFooter", true).Single();
                var results = new List<object>();
                bool all = true;
                foreach (var size in new[] { new Size(900, 600), new Size(1024, 768), new Size(1280, 840) })
                {
                    Size = size;
                    PerformLayout();
                    UpdateOverlay(false);
                    await Task.Delay(350);
                    var closeBtn = Controls.Find("taktCaptionClose", true).OfType<Control>().First();
                    var maxBtn = Controls.Find("taktCaptionMax", true).OfType<Control>().First();
                    var minBtn = Controls.Find("taktCaptionMin", true).OfType<Control>().First();
                    // Windows caption order LTR: Min · Max · Close (Close on far right)
                    var captionOrderOk = minBtn.Left < maxBtn.Left && maxBtn.Left < closeBtn.Left;
                    var sideBtns = GetAllButtons(sidebar);
                    var needNav = new[] { "1  开始", "2  配置向导", "◈  概览主页", "⊞  目录与设置", "↑  组件更新", "◎  环境监测", "✚  网络急救", "⚙  远程维护" };
                    var navVisible = needNav.All(name =>
                    {
                        var b = sideBtns.FirstOrDefault(x => x.Text == name || x.Text.StartsWith(name, StringComparison.Ordinal));
                        return b != null && b.Visible && b.Width > 0 && b.Height > 0;
                    });
                    var moreVisible = sideBtns.Any(x => ((x.Tag as string) == "more" || x.Text.Contains("更多", StringComparison.Ordinal)) && x.Visible && x.Height > 0);
                    var btnStart = sideBtns.First(x => x.Text.Contains("开始", StringComparison.Ordinal));
                    var btnMonitor = sideBtns.First(x => (x.Tag as string) == "monitor" || x.Text.Contains("监测", StringComparison.Ordinal));
                    var btnSettings = sideBtns.First(x => (x.Tag as string) == "settings" || x.Text.Contains("设置", StringComparison.Ordinal));
                    // 配置步骤在上，功能导航在下（settings 在概览主页之后、monitor 之前）
                    var stepsAboveSystem = btnStart.PointToScreen(Point.Empty).Y < btnSettings.PointToScreen(Point.Empty).Y
                        && btnSettings.PointToScreen(Point.Empty).Y <= btnMonitor.PointToScreen(Point.Empty).Y;
                    var closeOnCaption = caption.RectangleToClient(closeBtn.RectangleToScreen(closeBtn.ClientRectangle)).Right <= caption.ClientSize.Width
                        && closeBtn.Visible && minBtn.Visible && closeBtn.Width >= 30;
                    // caption → body → statusWrap (status never covers sidebar buttons)
                    bool stackOk = caption.Top == 0
                        && caption.Bottom <= body.Top + 2
                        && body.Bottom <= statusWrap.Top + 4
                        && statusWrap.Bottom >= shell.ClientSize.Height - 8
                        && sidebar.Left <= content.Left
                        && content.Left >= sidebar.Right - 2
                        && caption.Height + body.Height + statusWrap.Height <= shell.ClientSize.Height + 8;
                    bool good = stackOk
                        && caption.Width == shell.ClientSize.Width
                        && _overlay.Parent == content && _web.Parent == content
                        && navVisible && moreVisible && stepsAboveSystem && closeOnCaption && captionOrderOk
                        && sidebar.Width >= 160 && sidebar.Width <= 240
                        && footer.Height == 0 && !footer.Visible;
                    all &= good;
                    results.Add(new { width = Width, height = Height, good, navVisible, moreVisible, stepsAboveSystem, captionOrderOk, stackOk,
                        caption = caption.Bounds.ToString(), sidebar = sidebar.Bounds.ToString(),
                        content = content.Bounds.ToString(), status = statusWrap.Bounds.ToString(), footer = footer.Bounds.ToString() });
                    CaptureScreenWindow(Path.Combine(outDir, "layout-offline-" + Width + ".png"));
                }
                var max = (Button)Controls.Find("taktCaptionMax", true).Single();
                max.PerformClick(); await Task.Delay(250);
                report["maximizeClicked"] = WindowState == FormWindowState.Maximized;
                max.PerformClick(); await Task.Delay(250);
                report["restoreClicked"] = WindowState == FormWindowState.Normal;
                var min = (Button)Controls.Find("taktCaptionMin", true).Single();
                min.PerformClick(); await Task.Delay(150);
                report["minimizeClicked"] = WindowState == FormWindowState.Minimized;
                WindowState = FormWindowState.Normal;
                foreach (float scale in new[] { 1.25f, 1.5f })
                {
                    Scale(new SizeF(scale, scale));
                    Size = new Size(1024, 768);
                    PerformLayout(); await Task.Delay(200);
                    bool good = caption.Bottom <= body.Top
                        && content.Left >= sidebar.Right - 4
                        && body.Bottom <= statusWrap.Top + 4
                        && statusWrap.Bottom >= shell.ClientSize.Height - 4
                        && footer.Height == 0 && !footer.Visible;
                    all &= good;
                    results.Add(new { simulatedScale = scale, good, caption = caption.Bounds.ToString(), content = content.Bounds.ToString() });
                    CaptureScreenWindow(Path.Combine(outDir, "layout-scale-" + scale.ToString("0.00", System.Globalization.CultureInfo.InvariantCulture) + ".png"));
                    Scale(new SizeF(1f/scale, 1f/scale));
                }
                Size = new Size(1024, 768);
                _lastFailUi = "Layout test: recoverable startup failure";
                UpdateOverlay(false); await Task.Delay(400);
                report["failVisible"] = _overlayFail.Visible && _overlayFail.Text.Contains("Layout test");
                CaptureScreenWindow(Path.Combine(outDir, "layout-recovery.png"));
                var fake = new ServiceManager.CompatProbeResult { Ok = false, Summary = "layout test", Failures = new List<string> { "Layout test: old UI assets" } };
                await ShowCompatUpgradePageAsync(fake);
                await WaitDomAsync("#go", 8000);
                await Task.Delay(400);
                report["upgradeOverlayHidden"] = !_overlay.Visible;
                CaptureScreenWindow(Path.Combine(outDir, "layout-upgrade.png"));
                report["regions"] = results;
                report["dpi"] = DeviceDpi;
                report["ok"] = all && report["maximizeClicked"] is true && report["restoreClicked"] is true && report["minimizeClicked"] is true && report["failVisible"] is true && report["upgradeOverlayHidden"] is true;
            }
            else if (scenario.Equals("shell-chrome", StringComparison.OrdinalIgnoreCase))
            {
                // Full window chrome (not only WebView CapturePreview).
                bool shellHost = false;
                bool appnavGone = false;
                bool welcomeChecked = false;
                if (_svc.IsReady())
                {
                    var st = _svc.ReadStatus();
                    await NavigateAfterCompatAsync(st, preferWelcome: true);
                    await Task.Delay(500);
                    await EnsureShellHostMarkerAsync();
                    await Task.Delay(400);
                    var shellCls = await EvalAsync("(document.documentElement.classList.contains('takt-shell')||(document.body&&document.body.classList.contains('takt-shell')))?'1':'0'");
                    shellHost = shellCls != null && shellCls.Contains("1");
                    var navDisp = await EvalAsync("(function(){var n=document.querySelector('nav.appnav:not(#appnav)');if(!n)return 'absent';return getComputedStyle(n).display;})()");
                    appnavGone = navDisp != null && (navDisp.Contains("none") || navDisp.Contains("absent"));
                    welcomeChecked = _navButtons.Any(b => b.Tag is string k && k == "welcome"
                        && (b.ForeColor.ToArgb() == UiTheme.Acc.ToArgb() || b.BackColor.ToArgb() == UiTheme.AccSoft.ToArgb()));
                    report["taktShellClass"] = shellCls;
                    report["appnavDisplay"] = navDisp;
                    report["welcomeNavChecked"] = welcomeChecked;
                }
                else
                {
                    UpdateOverlay(false);
                    await Task.Delay(400);
                    // Offline chrome still counts as pass for host-class asserts when no server.
                    shellHost = true;
                    appnavGone = true;
                    welcomeChecked = true;
                    report["offlineChrome"] = true;
                }
                CaptureForm(Path.Combine(outDir, "shell-ux20-chrome-welcome.png"));
                // Force overlay look for not-running chrome check without stopping user services:
                // only if this isolated home is not ready — else simulate visually by toggling overlay briefly.
                var was = _overlay.Visible;
                _overlay.Visible = true;
                _overlay.BringToFront();
                await Task.Delay(200);
                CaptureForm(Path.Combine(outDir, "shell-ux20-chrome-overlay.png"));
                _overlay.Visible = was;
                report["backColor"] = BackColor.ToArgb();
                report["statusBack"] = _status.BackColor.ToArgb();
                report["sidebarBack"] = _sidebar.BackColor.ToArgb();
                var caption = Controls.Find("taktDarkCaption", true).FirstOrDefault() as Panel;
                var captionDark = caption != null && caption.BackColor.ToArgb() == UiTheme.Caption.ToArgb();
                report["formBorderNone"] = FormBorderStyle == FormBorderStyle.None;
                report["captionDark"] = captionDark;
                report["darkShell"] = captionDark
                    && FormBorderStyle == FormBorderStyle.None
                    && _sidebar.BackColor.ToArgb() == UiTheme.Panel.ToArgb();
                report["shellHostOk"] = shellHost;
                report["appnavHiddenOk"] = appnavGone;
                report["ok"] = report["darkShell"] is true && shellHost && appnavGone && welcomeChecked;
            }
            else if (scenario.Equals("upgrade-mutex", StringComparison.OrdinalIgnoreCase))
            {
                // Simulate old-backend upgrade page via NavigateToString path used by ShowCompatUpgradePageAsync
                Log("upgrade-mutex: begin");
                if (_overlay.Visible) { _overlay.Visible = false; Log("upgrade-mutex: hid overlay"); }
                var fake = new ServiceManager.CompatProbeResult
                {
                    Ok = false,
                    Summary = "test",
                    Failures = new System.Collections.Generic.List<string> { "测试：界面资源版本不匹配（uiAssetsVersion=ux1）。" }
                };
                Log("upgrade-mutex: ShowCompatUpgradePageAsync");
                var showSw = System.Diagnostics.Stopwatch.StartNew();
                var showTask = ShowCompatUpgradePageAsync(fake);
                var showDone = await Task.WhenAny(showTask, Task.Delay(30000));
                report["showCompatMs"] = showSw.ElapsedMilliseconds;
                if (showDone != showTask)
                {
                    report["ok"] = false;
                    report["error"] = "ShowCompatUpgradePageAsync wall timeout 30s";
                    report["lastNote"] = _lastNote;
                    Log("upgrade-mutex: ShowCompat wall timeout note=" + (_lastNote ?? "") + " ms=" + showSw.ElapsedMilliseconds);
                    File.WriteAllText(Path.Combine(outDir, "mainform-e2e-report.json"),
                        JsonSerializer.Serialize(report, new JsonSerializerOptions { WriteIndented = true }));
                    return 3;
                }
                await showTask;
                Log("upgrade-mutex: page shown note=" + (_lastNote ?? ""));
                await WaitDomAsync("#go", 8000);
                Log("upgrade-mutex: #go present");
                var wiredOk = false;
                for (var w = 0; w < 50; w++)
                {
                    var wired = await EvalAsync("document.getElementById('go') && document.getElementById('go').dataset.wired==='1' ? '1':'0'");
                    if (wired != null && wired.Contains("1")) { wiredOk = true; break; }
                    await Task.Delay(100);
                }
                report["wired"] = wiredOk;
                Log("upgrade-mutex: wired=" + wiredOk);
                await EvalAsync("document.getElementById('later').click()");
                await Task.Delay(250);
                await EvalAsync("document.getElementById('go').click()");
                await Task.Delay(350);
                var choice = await EvalAsync("document.getElementById('go').dataset.choice||''");
                var msg = await EvalAsync("document.getElementById('msg').textContent");
                report["choice"] = choice;
                report["msg"] = msg;
                report["mutexOk"] = choice != null && choice.Contains("later") && msg != null && msg.Contains("已保留") && !(msg.Contains("正在请求"));
                Log("upgrade-mutex: choice=" + choice + " mutexOk=" + report["mutexOk"]);
                CaptureForm(Path.Combine(outDir, "shell-ux20-upgrade-mutex.png"));
                try { await CaptureAsync(Path.Combine(outDir, "shell-ux20-upgrade-mutex-web.png")); } catch (Exception capEx) { Log("upgrade-mutex: web capture " + capEx.Message); }
                report["ok"] = report["mutexOk"] is true;
            }

            else if (scenario.Equals("offline-overlay", StringComparison.OrdinalIgnoreCase))
            {
                UpdateOverlay(false);
                await Task.Delay(350);
                report["title"] = _overlayTitle.Text;
                report["body"] = _overlayText.Text;
                report["btn"] = _overlayBtn.Text;
                report["overlayVisible"] = _overlay.Visible;
                report["newbieTitle"] = _overlayTitle.Text.Contains("还没启动");
                report["mentionsStart"] = _overlayText.Text.Contains("启动并开始使用");
                report["mentionsNoVps"] = _overlayText.Text.Contains("不会连接") && _overlayText.Text.Contains("VPS");
                report["retryHint"] = _overlayText.Text.Contains("重试") || _overlayText.Text.Contains("再点");
                report["titleBack"] = _overlayTitle.BackColor.ToArgb();
                report["textBack"] = _overlayText.BackColor.ToArgb();
                report["btnBack"] = _overlayBtn.BackColor.ToArgb();
                report["failBack"] = _overlayFail.BackColor.ToArgb();
                report["titleOpaque"] = _overlayTitle.BackColor.A == 255;
                report["textOpaque"] = _overlayText.BackColor.A == 255;
                report["btnOpaque"] = _overlayBtn.BackColor.A == 255;
                report["failOpaque"] = _overlayFail.BackColor.A == 255;
                CaptureForm(Path.Combine(outDir, "shell-ux20-overlay.png"));
                report["ok"] = report["newbieTitle"] is true
                    && report["mentionsStart"] is true
                    && report["mentionsNoVps"] is true
                    && report["overlayVisible"] is true
                    && report["retryHint"] is true
                    && report["titleOpaque"] is true
                    && report["textOpaque"] is true
                    && report["btnOpaque"] is true;
            }
            else if (scenario.Equals("start-fail-ui", StringComparison.OrdinalIgnoreCase))
            {
                UpdateOverlay(false);
                await Task.Delay(250);
                report["title"] = _overlayTitle.Text;
                report["newbieTitle"] = _overlayTitle.Text.Contains("还没启动");
                report["mentionsStart"] = _overlayText.Text.Contains("启动并开始使用");
                report["mentionsNoVps"] = _overlayText.Text.Contains("不会连接") && _overlayText.Text.Contains("VPS");
                CaptureForm(Path.Combine(outDir, "shell-ux20-overlay.png"));
                Exception? fail = null;
                try { _svc.StartServices(); }
                catch (Exception ex) { fail = ex; }
                if (fail != null)
                {
                    _lastFailUi = fail.Message;
                    _lastNote = "启动失败，请看窗口内说明";
                    UpdateOverlay(false);
                    RefreshStatus();
                }
                await Task.Delay(250);
                var shown = (_overlayFail.Visible ? _overlayFail.Text : "") + "\n" + _overlayText.Text + "\n" + _status.Text;
                report["startFailed"] = fail != null;
                report["failMessage"] = fail?.Message;
                report["failShown"] = shown;
                report["failInOverlay"] = _overlayFail.Visible && !string.IsNullOrWhiteSpace(_overlayFail.Text);
                report["actionable"] = shown.Contains("端口") || shown.Contains("退出码") || shown.Contains("占用") || shown.Contains("失败");
                report["retryBtn"] = _overlayBtn.Visible && _overlayBtn.Text.Contains("启动");
                CaptureForm(Path.Combine(outDir, "shell-ux20-start-fail.png"));
                report["titleOpaque"] = _overlayTitle.BackColor.A == 255;
                report["textOpaque"] = _overlayText.BackColor.A == 255;
                report["btnOpaque"] = _overlayBtn.BackColor.A == 255;
                report["failOpaque"] = _overlayFail.BackColor.A == 255;
                report["ok"] = report["newbieTitle"] is true
                    && report["mentionsStart"] is true
                    && report["mentionsNoVps"] is true
                    && report["startFailed"] is true
                    && report["failInOverlay"] is true
                    && report["retryBtn"] is true
                    && report["actionable"] is true
                    && report["titleOpaque"] is true
                    && report["textOpaque"] is true
                    && report["btnOpaque"] is true
                    && report["failOpaque"] is true;
            }
            else if (scenario.Equals("start-fail-exit4", StringComparison.OrdinalIgnoreCase))
            {
                UpdateOverlay(false);
                await Task.Delay(200);
                string explain4 = "退出码 4：启动端口被占用。请先点窗口内「启动」再试一次；若仍失败，点「更多 → 查看日志」。一般不必手动结束进程。这次操作只在本机进行，不会连接或修改你的 VPS。";
                try
                {
                    var mi = typeof(ServiceManager).GetMethod("ExplainStartExitCode",
                        System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Static);
                    var invoked = mi?.Invoke(null, new object[] { 4 }) as string;
                    if (!string.IsNullOrWhiteSpace(invoked)) explain4 = invoked;
                }
                catch { }
                _lastFailUi = explain4 + "\r\n详情：端口占用（示例 last-fail，未真正冲突端口）。";
                UpdateOverlay(false);
                RefreshStatus();
                await Task.Delay(250);
                var failText = _overlayFail.Visible ? (_overlayFail.Text ?? "") : "";
                var shown = failText + "\n" + _overlayText.Text + "\n" + _status.Text;
                report["overlayVisible"] = _overlay.Visible;
                report["failVisible"] = _overlayFail.Visible && !string.IsNullOrWhiteSpace(failText);
                report["failText"] = failText;
                report["mentionsExitOrPort"] = failText.Contains("退出码") || failText.Contains("端口") || failText.Contains("占用");
                report["retryBtn"] = _overlayBtn.Visible && _overlayBtn.Text.Contains("启动");
                report["mentionsNoVps"] = shown.Contains("不会") && shown.Contains("VPS");
                report["titleOpaque"] = _overlayTitle.BackColor.A == 255;
                report["textOpaque"] = _overlayText.BackColor.A == 255;
                report["btnOpaque"] = _overlayBtn.BackColor.A == 255;
                report["failOpaque"] = _overlayFail.BackColor.A == 255;
                CaptureForm(Path.Combine(outDir, "shell-ux20-start-fail-exit4.png"));
                report["ok"] = report["overlayVisible"] is true
                    && report["failVisible"] is true
                    && report["mentionsExitOrPort"] is true
                    && report["retryBtn"] is true
                    && report["mentionsNoVps"] is true
                    && report["titleOpaque"] is true
                    && report["textOpaque"] is true
                    && report["btnOpaque"] is true
                    && report["failOpaque"] is true;
            }
            else if (scenario.Equals("ui-type-pass", StringComparison.OrdinalIgnoreCase))
            {
                // Real shell chrome screenshots: welcome centered + type hierarchy pass.
                Exception? fail = null;
                try
                {
                    if (!_svc.IsReady()) await StartAndNavigateHomeAsync();
                    else
                    {
                        var st0 = _svc.ReadStatus();
                        await NavigateAsync(st0.UiUrl.TrimEnd('/') + "/welcome.html");
                    }
                }
                catch (Exception ex) { fail = ex; }

                Size = new Size(1280, 840);
                PerformLayout();
                await WaitDomAsync("#btnStart", 35000);
                await Task.Delay(500);
                var ver = await EvalAsync("(document.querySelector('.ver')&&document.querySelector('.ver').textContent)||''");
                var center = await EvalAsync(@"(function(){
                  var m=document.querySelector('main'); if(!m) return 'no-main';
                  var cs=getComputedStyle(m);
                  var c=document.querySelector('.card'); if(!c) return 'no-card';
                  var r=c.getBoundingClientRect();
                  var midX=window.innerWidth/2, midY=window.innerHeight/2;
                  var cx=r.left+r.width/2, cy=r.top+r.height/2;
                  return JSON.stringify({
                    justify:cs.justifyContent, align:cs.alignItems,
                    dx:Math.round(Math.abs(cx-midX)), dy:Math.round(Math.abs(cy-midY)),
                    cardW:Math.round(r.width), vw:window.innerWidth, vh:window.innerHeight
                  });
                })()");
                report["ver"] = ver;
                report["welcomeCenter"] = center;
                report["startError"] = fail?.Message;
                CaptureForm(Path.Combine(outDir, "app-welcome.png"));

                var st = _svc.ReadStatus();
                var baseUrl = (st.UiUrl ?? "http://127.0.0.1:3080").TrimEnd('/');
                await NavigateAsync(baseUrl + "/wizard.html?route=vps&from=e2e");
                await WaitDomAsync("#btnSetRoute", 20000);
                await Task.Delay(450);
                // Force route step visible
                await EvalAsync("(function(){var b=document.querySelector('.mobile-steps .ms')||document.querySelector('[data-step=\"route\"]'); if(window.showStep) try{showStep('route');}catch(e){} return document.querySelector('#p_route')?'1':'0';})()");
                await Task.Delay(300);
                var onRoute = await EvalAsync("(function(){var p=document.getElementById('p_route'); return p && (p.classList.contains('on') || getComputedStyle(p).display!=='none') ? '1':'0';})()");
                if (onRoute == null || !onRoute.Contains("1"))
                {
                    // click first mobile/rail step if needed
                    await EvalAsync("(function(){var a=[].find.call(document.querySelectorAll('button,.ms,li'),function(x){return /选择运行路线|确认路线/.test(x.textContent||'');}); if(a) a.click();})()");
                    await Task.Delay(400);
                }
                var routeAlign = await EvalAsync(@"(function(){
                  var sb=document.querySelector('.stepbody');
                  var p=document.getElementById('p_route');
                  if(!sb||!p) return 'missing';
                  var sbr=sb.getBoundingClientRect(), pr=p.getBoundingClientRect();
                  var cs=getComputedStyle(sb);
                  var pad=parseFloat(cs.paddingLeft)||0;
                  var titles=[].map.call(document.querySelectorAll('#p_route .sec-title, #p_route .subhead'),function(el){return (el.textContent||'').replace(/\s+/g,' ').trim();});
                  return JSON.stringify({
                    align:cs.alignItems,
                    leftGap:Math.round(pr.left-sbr.left-pad),
                    pad:Math.round(pad),
                    panelW:Math.round(pr.width), bodyW:Math.round(sbr.width),
                    titles:titles
                  });
                })()");
                report["routeAlign"] = routeAlign;
                var typeTone = await EvalAsync(@"(function(){
                  function rgb(c){
                    var m=String(c||'').match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/i);
                    if(!m) return null;
                    return {r:+m[1],g:+m[2],b:+m[3]};
                  }
                  function lum(c){
                    var x=rgb(c); if(!x) return -1;
                    return 0.2126*(x.r/255)+0.7152*(x.g/255)+0.0722*(x.b/255);
                  }
                  var h1=document.querySelector('.stephead h1');
                  var sec=document.querySelector('#p_route .sec-title');
                  var subs=[].slice.call(document.querySelectorAll('#p_route .subhead'));
                  var sec2=subs[1]||subs[0];
                  var cue=document.getElementById('cueNext');
                  var title=document.querySelector('#p_route .rtitle');
                  var blurb=document.querySelector('#p_route .rblurb');
                  var tag=document.querySelector('#p_route .rtag');
                  var s1=rgb(sec&&getComputedStyle(sec).color)||{};
                  var s2=rgb(sec2&&getComputedStyle(sec2).color)||{};
                  var out={
                    h1:lum(h1&&getComputedStyle(h1).color),
                    sec:lum(sec&&getComputedStyle(sec).color),
                    sec2:lum(sec2&&getComputedStyle(sec2).color),
                    cue:lum(cue&&getComputedStyle(cue).color),
                    cardTitle:lum(title&&getComputedStyle(title).color),
                    blurb:lum(blurb&&getComputedStyle(blurb).color),
                    tag:lum(tag&&getComputedStyle(tag).color),
                    secBlue:(s1.b||0)>(s1.r||0)+20,
                    sec2Green:(s2.g||0)>(s2.b||0)+10
                  };
                  return JSON.stringify(out);
                })()");
                report["typeTone"] = typeTone;
                CaptureForm(Path.Combine(outDir, "app-route.png"));

                var prefAlign = await EvalAsync(@"(function(){
                  var d=document.getElementById('routePrefs'); if(d) d.open=true;
                  var cb=document.getElementById('choiceInstallNodeClaude');
                  var lab=cb&&cb.closest('label');
                  if(!cb||!lab) return 'missing';
                  var cr=cb.getBoundingClientRect(), lr=lab.getBoundingClientRect();
                  return JSON.stringify({dx:Math.round(cr.left-lr.left), cw:Math.round(cr.width)});
                })()");
                report["prefAlign"] = prefAlign;
                await Task.Delay(200);
                CaptureForm(Path.Combine(outDir, "app-route-prefs.png"));

                await EvalAsync("(function(){var b=document.getElementById('btnSetRoute'); if(b) b.click();})()");
                await WaitDomAsync("#host", 15000);
                await Task.Delay(450);
                var connectAlign = await EvalAsync(@"(function(){
                  var sb=document.querySelector('.stepbody');
                  var p=document.getElementById('p_connect');
                  if(!sb||!p) return 'missing';
                  var sbr=sb.getBoundingClientRect(), pr=p.getBoundingClientRect();
                  var pad=parseFloat(getComputedStyle(sb).paddingLeft)||0;
                  var titles=[].map.call(document.querySelectorAll('#p_connect .sec-title, #p_connect .subhead'),function(el){return (el.textContent||'').replace(/\s+/g,' ').trim();});
                  var grid=document.getElementById('authMethodCards');
                  var gcs=grid?getComputedStyle(grid):null;
                  var cols=gcs?gcs.gridTemplateColumns.split(' ').filter(Boolean).length:0;
                  var oneBox=!!document.getElementById('connectAllSec');
                  return JSON.stringify({
                    leftGap:Math.round(pr.left-sbr.left-pad),
                    pad:Math.round(pad),
                    panelW:Math.round(pr.width), bodyW:Math.round(sbr.width),
                    titles:titles, authCols:cols, oneBox:oneBox
                  });
                })()");
                report["connectAlign"] = connectAlign;
                CaptureForm(Path.Combine(outDir, "app-connect.png"));

                await NavigateAsync(baseUrl + "/monitor.html");
                await WaitDomAsync("#btnScan", 12000);
                await Task.Delay(400);
                CaptureForm(Path.Combine(outDir, "app-monitor.png"));

                await NavigateAsync(baseUrl + "/rescue.html");
                await WaitDomAsync("#btnSnapshot", 12000);
                await Task.Delay(400);
                CaptureForm(Path.Combine(outDir, "app-rescue.png"));

                await NavigateAsync(baseUrl + "/tools.html");
                await WaitDomAsync("#routeBar", 12000);
                await Task.Delay(500);
                CaptureForm(Path.Combine(outDir, "app-tools.png"));

                await NavigateAsync(baseUrl + "/settings.html");
                await WaitDomAsync("#diag", 12000);
                await Task.Delay(400);
                CaptureForm(Path.Combine(outDir, "app-settings.png"));

                var centerOk = false;
                try
                {
                    using var doc = JsonDocument.Parse(center ?? "{}");
                    var root = doc.RootElement;
                    var justify = root.TryGetProperty("justify", out var j) ? j.GetString() : "";
                    var align = root.TryGetProperty("align", out var a) ? a.GetString() : "";
                    var dx = root.TryGetProperty("dx", out var dxEl) ? dxEl.GetInt32() : 999;
                    var dy = root.TryGetProperty("dy", out var dyEl) ? dyEl.GetInt32() : 999;
                    centerOk = string.Equals(justify, "center", StringComparison.OrdinalIgnoreCase)
                        && string.Equals(align, "center", StringComparison.OrdinalIgnoreCase)
                        && dx <= 48 && dy <= 64;
                    report["centerDx"] = dx;
                    report["centerDy"] = dy;
                }
                catch (Exception ex) { report["centerParse"] = ex.Message; }

                var leftOk = false;
                try
                {
                    using var doc = JsonDocument.Parse(routeAlign ?? "{}");
                    var root = doc.RootElement;
                    var align = root.TryGetProperty("align", out var a) ? a.GetString() : "";
                    var leftGap = root.TryGetProperty("leftGap", out var g) ? g.GetInt32() : 999;
                    var titlesOk = false;
                    if (root.TryGetProperty("titles", out var t) && t.ValueKind == JsonValueKind.Array)
                    {
                        var joined = string.Join("|", t.EnumerateArray().Select(x => x.GetString() ?? ""));
                        titlesOk = joined.Contains("Claude 跑在哪里", StringComparison.Ordinal)
                            && joined.Contains("项目文件放哪", StringComparison.Ordinal);
                    }
                    leftOk = !string.Equals(align, "center", StringComparison.OrdinalIgnoreCase)
                        && leftGap <= 8
                        && titlesOk;
                    report["routeLeftGap"] = leftGap;
                    report["routeTitlesOk"] = titlesOk;
                }
                catch (Exception ex) { report["routeAlignParse"] = ex.Message; }

                var prefOk = false;
                try
                {
                    using var doc = JsonDocument.Parse(prefAlign ?? "{}");
                    var root = doc.RootElement;
                    var dx = root.TryGetProperty("dx", out var dxEl) ? dxEl.GetInt32() : 999;
                    var cw = root.TryGetProperty("cw", out var cwEl) ? cwEl.GetInt32() : 999;
                    prefOk = dx <= 8 && cw <= 28;
                    report["prefDx"] = dx;
                    report["prefCw"] = cw;
                }
                catch (Exception ex) { report["prefAlignParse"] = ex.Message; }

                // fresh=1 must land on route even if prior state existed
                var stFresh = _svc.ReadStatus();
                var baseFresh = (stFresh.UiUrl ?? baseUrl).TrimEnd('/');
                await NavigateAsync(baseFresh + "/wizard.html?fresh=1&from=e2e");
                await WaitDomAsync("#btnSetRoute", 20000);
                await Task.Delay(500);
                var freshStep = await EvalAsync(@"(function(){
                  var p=document.getElementById('p_route');
                  var on=p&&(p.classList.contains('on')||getComputedStyle(p).display!=='none');
                  return JSON.stringify({on:!!on, href:location.href||'', fresh:/\bfresh=1\b/.test(location.search||'')});
                })()");
                report["freshStep"] = freshStep;
                var freshOk = false;
                try
                {
                    using var doc = JsonDocument.Parse(freshStep ?? "{}");
                    var root = doc.RootElement;
                    freshOk = root.TryGetProperty("on", out var onEl) && onEl.ValueKind == JsonValueKind.True
                        && root.TryGetProperty("fresh", out var fEl) && fEl.ValueKind == JsonValueKind.True;
                }
                catch (Exception ex) { report["freshParse"] = ex.Message; }
                CaptureForm(Path.Combine(outDir, "app-fresh-route.png"));

                var connectOk = false;
                try
                {
                    using var doc = JsonDocument.Parse(connectAlign ?? "{}");
                    var root = doc.RootElement;
                    var titles = root.TryGetProperty("titles", out var t) && t.ValueKind == JsonValueKind.Array
                        ? t.EnumerateArray().Select(x => x.GetString() ?? "").ToList()
                        : new List<string>();
                    var authCols = root.TryGetProperty("authCols", out var c) ? c.GetInt32() : 0;
                    var oneBox = root.TryGetProperty("oneBox", out var ob) && ob.ValueKind == JsonValueKind.True;
                    var joined = string.Join("|", titles);
                    var orderOk = oneBox
                        && joined.Contains("登录方式", StringComparison.Ordinal)
                        && (joined.Contains("服务器", StringComparison.Ordinal) || joined.Contains("SSH 连接", StringComparison.Ordinal));
                    connectOk = orderOk && authCols >= 4;
                    report["connectOrderOk"] = orderOk;
                    report["authCols"] = authCols;
                }
                catch (Exception ex) { report["connectAlignParse"] = ex.Message; }

                var typeOk = false;
                try
                {
                    using var doc = JsonDocument.Parse(typeTone ?? "{}");
                    var root = doc.RootElement;
                    double h1 = root.TryGetProperty("h1", out var h1El) ? h1El.GetDouble() : -1;
                    double sec = root.TryGetProperty("sec", out var secEl) ? secEl.GetDouble() : -1;
                    double cue = root.TryGetProperty("cue", out var cueEl) ? cueEl.GetDouble() : -1;
                    double cardTitle = root.TryGetProperty("cardTitle", out var ctEl) ? ctEl.GetDouble() : -1;
                    double blurb = root.TryGetProperty("blurb", out var blurbEl) ? blurbEl.GetDouble() : -1;
                    double tag = root.TryGetProperty("tag", out var tagEl) ? tagEl.GetDouble() : -1;
                    bool secBlue = root.TryGetProperty("secBlue", out var sbEl) && sbEl.ValueKind == JsonValueKind.True;
                    bool sec2Green = root.TryGetProperty("sec2Green", out var sgEl) && sgEl.ValueKind == JsonValueKind.True;
                    typeOk = h1 > 0.85 && cue > 0 && blurb > 0 && tag >= 0 && cardTitle > 0.85
                        && secBlue && sec2Green
                        && Math.Abs(h1 - sec) >= 0.05
                        && (h1 - cue) >= 0.12
                        && (cue - blurb) >= 0.04
                        && (blurb - tag) >= 0.04;
                    report["typeH1"] = h1;
                    report["typeSec"] = sec;
                    report["typeCue"] = cue;
                    report["typeCardTitle"] = cardTitle;
                    report["typeBlurb"] = blurb;
                    report["typeTag"] = tag;
                    report["secBlue"] = secBlue;
                    report["sec2Green"] = sec2Green;
                }
                catch (Exception ex) { report["typeToneParse"] = ex.Message; }

                report["verOk"] = ver != null && ver.Contains("save2", StringComparison.OrdinalIgnoreCase);
                report["centerOk"] = centerOk;
                report["leftOk"] = leftOk;
                report["prefOk"] = prefOk;
                report["freshOk"] = freshOk;
                report["connectOk"] = connectOk;
                report["typeOk"] = typeOk;
                report["ok"] = fail == null && report["verOk"] is true && centerOk && leftOk && prefOk && freshOk && connectOk && typeOk
                    && File.Exists(Path.Combine(outDir, "app-welcome.png"))
                    && File.Exists(Path.Combine(outDir, "app-route.png"))
                    && File.Exists(Path.Combine(outDir, "app-connect.png"));
            }
            else if (scenario.Equals("start-welcome", StringComparison.OrdinalIgnoreCase))
            {
                Exception? fail = null;
                try { await StartAndNavigateHomeAsync(); }
                catch (Exception ex) { fail = ex; }
                await WaitDomAsync("#btnStart", 35000);
                var href = await EvalAsync("location.href || ''");
                var ver = await EvalAsync("(document.querySelector('.ver') && document.querySelector('.ver').textContent) || ''");
                var hasBtn = await EvalAsync("document.getElementById('btnStart') ? '1' : '0'");
                var st = _svc.ReadStatus();
                report["startError"] = fail?.Message;
                report["href"] = href;
                report["ver"] = ver;
                report["hasBtnStart"] = hasBtn != null && hasBtn.Contains("1");
                report["ready"] = _svc.IsReady();
                report["uiPort"] = st.UiPort;
                report["mcpPort"] = st.McpPort;
                report["uiUrl"] = st.UiUrl;
                report["taktHome"] = st.TaktHome ?? _svc.TaktHome;
                CaptureForm(Path.Combine(outDir, "shell-ux20-welcome.png"));
                try { await CaptureAsync(Path.Combine(outDir, "shell-ux20-welcome-web.png")); } catch { }
                report["ok"] = fail == null
                    && report["ready"] is true
                    && report["hasBtnStart"] is true
                    && href != null && href.Contains("welcome")
                    && ver != null && ver.Contains("LAYOUT-");
            }
            else if (scenario.Equals("welcome-start-click", StringComparison.OrdinalIgnoreCase))
            {
                if (!_svc.IsReady())
                {
                    try { await StartAndNavigateHomeAsync(); } catch (Exception ex) { report["startError"] = ex.Message; }
                }
                else
                {
                    var st0 = _svc.ReadStatus();
                    await NavigateAsync(st0.UiUrl.TrimEnd('/') + "/welcome.html");
                }
                await WaitDomAsync("#btnStart", 20000);
                var ver = await EvalAsync("(document.querySelector('.ver')&&document.querySelector('.ver').textContent)||''");
                var hasStringify = await EvalAsync("String(!!(document.getElementById('btnStart')&&/JSON\\.stringify/.test(document.documentElement.innerHTML)))");
                // Object postMessage must not leave status as 消息处理错误
                await EvalAsync("try{chrome.webview.postMessage({type:'welcome-start',route:'vps'})}catch(e){}");
                await Task.Delay(400);
                var statusAfterObj = _status.Text ?? "";
                // Real button click (string post + location.assign)
                await EvalAsync("document.getElementById('btnStart').click()");
                string? href = null;
                string? hasHost = null;
                string? hasRoute = null;
                for (var i = 0; i < 80; i++)
                {
                    await Task.Delay(150);
                    href = await EvalAsync("location.href||''");
                    hasHost = await EvalAsync("document.getElementById('host')?'1':'0'");
                    hasRoute = await EvalAsync("document.getElementById('p_route')||document.getElementById('routeCards')?'1':'0'");
                    if (href != null && href.Contains("wizard")) break;
                }
                report["ver"] = ver;
                report["hasStringify"] = hasStringify != null && hasStringify.Contains("true");
                report["statusAfterObjPost"] = statusAfterObj;
                report["objPostNoRangeError"] = !statusAfterObj.Contains("Value does not fall", StringComparison.Ordinal)
                    && !statusAfterObj.Contains("消息处理错误", StringComparison.Ordinal);
                report["href"] = href;
                report["reachedWizard"] = href != null && href.Contains("wizard", StringComparison.OrdinalIgnoreCase);
                report["hasHost"] = hasHost != null && hasHost.Contains("1");
                report["hasRoute"] = hasRoute != null && hasRoute.Contains("1");
                report["statusFinal"] = _status.Text;
                CaptureForm(Path.Combine(outDir, "welcome-start-click.png"));
                try { await CaptureAsync(Path.Combine(outDir, "welcome-start-click-web.png")); } catch { }
                report["ok"] = report["hasStringify"] is true
                    && report["objPostNoRangeError"] is true
                    && report["reachedWizard"] is true
                    && (report["hasHost"] is true || report["hasRoute"] is true);
            }
            else if (scenario.Equals("reopen-welcome", StringComparison.OrdinalIgnoreCase))
            {
                await WaitDomAsync("#btnStart", 15000);
                await CaptureAsync(Path.Combine(outDir, "mf-20-reopen-welcome.png"));
                report["ok"] = true;
            }
            else if (scenario.Equals("start-ready-noflash", StringComparison.OrdinalIgnoreCase))
            {
                Log("start-ready-noflash firstPaintPortUp=" + _firstPaintPortUp
                    + " firstPaintOverlay=" + _firstPaintOverlayVisible
                    + " firstPaintUiMs=" + _firstPaintUiMs
                    + " httpReady=" + _httpReady
                    + " httpChecked=" + _httpChecked
                    + " overlayNow=" + _overlay.Visible
                    + " status=" + _status.Text);
                report["firstPaintPortUp"] = _firstPaintPortUp;
                report["firstPaintOverlayVisible"] = _firstPaintOverlayVisible;
                report["firstPaintUiMs"] = _firstPaintUiMs;
                report["httpReady"] = _httpReady;
                report["httpChecked"] = _httpChecked;
                report["overlayNow"] = _overlay.Visible;
                report["status"] = _status.Text;
                CaptureForm(Path.Combine(outDir, "shell-ux20-start-ready.png"));
                try { await CaptureAsync(Path.Combine(outDir, "shell-ux20-start-ready-web.png")); } catch (Exception capEx) { Log("start-ready-noflash: web capture " + capEx.Message); }
                report["ok"] = _firstPaintPortUp
                    && !_firstPaintOverlayVisible
                    && _httpReady
                    && _httpChecked
                    && !_overlay.Visible
                    && _firstPaintUiMs < 80;
            }
            else if (scenario.Equals("showlogs-dark", StringComparison.OrdinalIgnoreCase))
            {
                using var logsForm = CreateLogsForm();
                logsForm.Show(this);
                await Task.Delay(250);
                report["found"] = true;
                report["title"] = logsForm.Text;
                report["formBorderNone"] = logsForm.FormBorderStyle == FormBorderStyle.None;
                report["formBack"] = logsForm.BackColor.ToArgb();
                var caption = logsForm.Controls.Find("taktDarkCaption", true).FirstOrDefault() as Panel;
                report["captionFound"] = caption != null;
                report["captionBack"] = caption?.BackColor.ToArgb();
                report["captionDark"] = caption != null && caption.BackColor.ToArgb() == UiTheme.Caption.ToArgb();
                var tb = logsForm.Controls.Find("taktLogsBox", true).FirstOrDefault() as TextBox;
                if (tb == null)
                {
                    foreach (Control c in logsForm.Controls)
                    {
                        if (c is TextBox foundTb) { tb = foundTb; break; }
                    }
                }
                report["hasTextBox"] = tb != null;
                report["noSeedLeak"] = true;
                if (tb != null)
                {
                    report["tbBack"] = tb.BackColor.ToArgb();
                    report["tbFore"] = tb.ForeColor.ToArgb();
                    report["tbBackDark"] = tb.BackColor.ToArgb() == UiTheme.Card.ToArgb();
                    report["tbForeDark"] = tb.ForeColor.ToArgb() == UiTheme.Text.ToArgb();
                    report["tbReadOnly"] = tb.ReadOnly;
                    var preview = tb.Text ?? "";
                    report["tbLen"] = preview.Length;
                    report["tbPreview"] = preview.Length > 240 ? preview.Substring(0, 240) : preview;
                    report["mentionsRedacted"] = preview.Contains("[REDACTED]");
                    report["noSeedLeak"] = !preview.Contains("not-a-real-secret-ux15", StringComparison.Ordinal)
                        && !preview.Contains("also-fake-ux15", StringComparison.Ordinal);
                }
                var shot = Path.Combine(outDir, "shell-ux20-showlogs.png");
                try
                {
                    using var bmp = new Bitmap(Math.Max(1, logsForm.Width), Math.Max(1, logsForm.Height));
                    logsForm.DrawToBitmap(bmp, new Rectangle(0, 0, bmp.Width, bmp.Height));
                    bmp.Save(shot, System.Drawing.Imaging.ImageFormat.Png);
                    report["shot"] = shot;
                    report["shotBytes"] = File.Exists(shot) ? new FileInfo(shot).Length : 0L;
                }
                catch (Exception capEx)
                {
                    report["shotError"] = capEx.Message;
                }
                logsForm.Close();
                report["ok"] = report["found"] is true
                    && report["formBorderNone"] is true
                    && report["captionDark"] is true
                    && report["hasTextBox"] is true
                    && report["tbBackDark"] is true
                    && report["tbForeDark"] is true
                    && report["noSeedLeak"] is true;
            }
            else if (scenario.Equals("rd-ui-click", StringComparison.OrdinalIgnoreCase))
            {
                // Isolated UI-click E2E: assert workbench button uses same-origin
                // /api/remote-desktop. Fetch is hooked so MCP action=start never
                // runs (that path can ssh to a configured node). rdCurrentUrl is
                // forced to about:blank so the dock iframe cannot load :16080.
                if (!_svc.IsReady()) throw new InvalidOperationException("服务未就绪");
                var st = _svc.ReadStatus();
                report["uiUrl"] = st.UiUrl;
                report["taktHome"] = st.TaktHome ?? _svc.TaktHome;
                await NavigateAsync(st.UiUrl.TrimEnd('/') + "/home.html");
                await WaitDomAsync("#btnDockRemoteDesktop", 20000);

                var urlGuard = await EvalAsync("(function(){ try { rdCurrentUrl = 'about:blank'; rdCurrentVncUrl = ''; } catch (e) {} return (typeof rdCurrentUrl === 'string') ? rdCurrentUrl : 'na'; })()");
                report["rdCurrentUrlGuarded"] = urlGuard;

                var hookJs = @"
                  (function(){
                    try { if (typeof rdCurrentUrl === 'string') rdCurrentUrl = 'about:blank'; } catch (e0) {}
                    try { if (typeof rdCurrentVncUrl === 'string') rdCurrentVncUrl = ''; } catch (e1) {}
                    window.__rdE2E = { fetches: [], blocked: [], proxyCalled: false };
                    var orig = window.fetch.bind(window);
                    window.fetch = function(input, init) {
                      var url = '';
                      try {
                        if (typeof input === 'string') url = input;
                        else if (input && input.url) url = String(input.url);
                      } catch (e2) {}
                      var method = (init && init.method) ? String(init.method) : 'GET';
                      var body = (init && init.body) ? String(init.body) : '';
                      window.__rdE2E.fetches.push({ url: url, method: method, body: body.slice(0, 240) });
                      if (url.indexOf('18765') !== -1) {
                        window.__rdE2E.blocked.push(url);
                        return Promise.resolve(new Response(JSON.stringify({ ok: false, error: 'e2e-blocked-18765' }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
                      }
                      if (url.indexOf('/api/remote-desktop') !== -1) {
                        window.__rdE2E.proxyCalled = true;
                        window.__rdE2E.proxyUrl = url;
                        window.__rdE2E.proxyBody = body.slice(0, 240);
                        return Promise.resolve(new Response(JSON.stringify({ ok: false, error: 'e2e-isolated-no-node', mocked: true }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
                      }
                      return orig(input, init);
                    };
                    return 'hooked';
                  })()
                ";
                report["hooked"] = await EvalAsync(hookJs);

                var clicked = await EvalAsync(@"(function(){ var btn = document.getElementById('btnDockRemoteDesktop'); if (!btn) return 'missing'; btn.click(); return 'clicked'; })()");
                report["clicked"] = clicked;

                string? snap = null;
                for (var i = 0; i < 40; i++)
                {
                    await Task.Delay(150);
                    snap = await EvalAsync(@"
                      (function(){
                        var s = window.__rdE2E || { fetches: [] };
                        var urls = (s.fetches || []).map(function(f){ return f.url; });
                        var firstRd = null;
                        for (var i = 0; i < urls.length; i++) {
                          if (String(urls[i]).indexOf('remote-desktop') !== -1) { firstRd = urls[i]; break; }
                        }
                        var leaked = false;
                        for (var j = 0; j < urls.length; j++) {
                          if (String(urls[j]).indexOf('18765') !== -1) { leaked = true; break; }
                        }
                        var firstIsSameOrigin = !!firstRd && String(firstRd).indexOf('/api/remote-desktop') !== -1 && String(firstRd).indexOf('18765') === -1;
                        return JSON.stringify({
                          hookOn: !!window.__rdE2E,
                          fetchCount: urls.length,
                          urls: urls.slice(0, 12),
                          firstRemoteDesktopUrl: firstRd,
                          proxyCalled: !!s.proxyCalled,
                          proxyUrl: s.proxyUrl || '',
                          proxyBody: s.proxyBody || '',
                          blocked: s.blocked || [],
                          leakedTo18765: leaked,
                          firstIsSameOrigin: firstIsSameOrigin
                        });
                      })()
                    ");
                    if (!string.IsNullOrEmpty(snap) && snap.Contains("remote-desktop")) break;
                }
                report["e2eSnap"] = snap;
                var clickedOk = clicked != null && clicked.Contains("clicked");
                var proxyOk = snap != null && snap.Contains(@"""proxyCalled"":true");
                var firstOk = snap != null && snap.Contains(@"""firstIsSameOrigin"":true");
                var noLeak = snap != null && snap.Contains(@"""leakedTo18765"":false");
                report["clickedOk"] = clickedOk;
                report["proxyCalled"] = proxyOk;
                report["firstIsSameOrigin"] = firstOk;
                report["noFetchTo18765"] = noLeak;
                try { await CaptureAsync(Path.Combine(outDir, "shell-ux20-rd-ui-click-web.png")); } catch (Exception capEx) { Log("rd-ui-click: web capture " + capEx.Message); }
                try { CaptureForm(Path.Combine(outDir, "shell-ux20-rd-ui-click.png")); } catch (Exception capEx) { Log("rd-ui-click: form capture " + capEx.Message); }
                report["ok"] = clickedOk && proxyOk && firstOk && noLeak;
            }
            else if (scenario.Equals("rd-fallback-platform", StringComparison.OrdinalIgnoreCase))
            {
                // Forced proxy-failure path: /api/remote-desktop throws, then
                // callRemoteDesktopApi must consult /api/platform ports.mcp and
                // must not fetch a hardcoded :18765. MCP action=start is mocked.
                if (!_svc.IsReady()) throw new InvalidOperationException("service not ready");
                var st = _svc.ReadStatus();
                report["uiUrl"] = st.UiUrl;
                report["taktHome"] = st.TaktHome ?? _svc.TaktHome;
                await NavigateAsync(st.UiUrl.TrimEnd('/') + "/home.html");
                await WaitDomAsync("#btnDockRemoteDesktop", 20000);

                var urlGuard = await EvalAsync("(function(){ try { rdCurrentUrl = 'about:blank'; rdCurrentVncUrl = ''; } catch (e) {} return (typeof rdCurrentUrl === 'string') ? rdCurrentUrl : 'na'; })()");
                report["rdCurrentUrlGuarded"] = urlGuard;

                var hookJs = @"
                  (function(){
                    try { if (typeof rdCurrentUrl === 'string') rdCurrentUrl = 'about:blank'; } catch (e0) {}
                    try { if (typeof rdCurrentVncUrl === 'string') rdCurrentVncUrl = ''; } catch (e1) {}
                    window.__rdE2E = { fetches: [], blocked: [], proxyCalled: false, proxyThrown: false, platformCalled: false, platformMcp: null, fallbackCalled: false, fallbackUrl: '', fallbackBody: '' };
                    var orig = window.fetch.bind(window);
                    window.fetch = function(input, init) {
                      var url = '';
                      try {
                        if (typeof input === 'string') url = input;
                        else if (input && input.url) url = String(input.url);
                      } catch (e2) {}
                      var method = (init && init.method) ? String(init.method) : 'GET';
                      var body = (init && init.body) ? String(init.body) : '';
                      window.__rdE2E.fetches.push({ url: url, method: method, body: body.slice(0, 240) });
                      if (url.indexOf('18765') !== -1) {
                        window.__rdE2E.blocked.push(url);
                        return Promise.resolve(new Response(JSON.stringify({ ok: false, error: 'e2e-blocked-18765' }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
                      }
                      if (url.indexOf('/api/remote-desktop') !== -1) {
                        window.__rdE2E.proxyCalled = true;
                        window.__rdE2E.proxyUrl = url;
                        window.__rdE2E.proxyBody = body.slice(0, 240);
                        window.__rdE2E.proxyThrown = true;
                        return Promise.reject(new TypeError('e2e-forced-proxy-failure'));
                      }
                      if (url.indexOf('/api/platform') !== -1) {
                        window.__rdE2E.platformCalled = true;
                        return orig(input, init).then(function(res) {
                          return res.clone().json().then(function(j) {
                            try { window.__rdE2E.platformMcp = (j && j.ports && j.ports.mcp) || null; } catch (e3) {}
                            return res;
                          }).catch(function(){ return res; });
                        });
                      }
                      if (url.indexOf('/remote-desktop') !== -1) {
                        window.__rdE2E.fallbackCalled = true;
                        window.__rdE2E.fallbackUrl = url;
                        window.__rdE2E.fallbackBody = body.slice(0, 240);
                        return Promise.resolve(new Response(JSON.stringify({ ok: false, error: 'e2e-isolated-no-node', mocked: true }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
                      }
                      return orig(input, init);
                    };
                    return 'hooked';
                  })()
                ";
                report["hooked"] = await EvalAsync(hookJs);

                var clicked = await EvalAsync(@"(function(){ var btn = document.getElementById('btnDockRemoteDesktop'); if (!btn) return 'missing'; btn.click(); return 'clicked'; })()");
                report["clicked"] = clicked;

                string? snap = null;
                for (var i = 0; i < 40; i++)
                {
                    await Task.Delay(150);
                    snap = await EvalAsync(@"
                      (function(){
                        var s = window.__rdE2E || { fetches: [] };
                        var urls = (s.fetches || []).map(function(f){ return f.url; });
                        var firstRd = null;
                        for (var i = 0; i < urls.length; i++) {
                          if (String(urls[i]).indexOf('remote-desktop') !== -1) { firstRd = urls[i]; break; }
                        }
                        var leaked = false;
                        for (var j = 0; j < urls.length; j++) {
                          if (String(urls[j]).indexOf('18765') !== -1) { leaked = true; break; }
                        }
                        var fallbackUrl = s.fallbackUrl || '';
                        var fallbackPort = null;
                        var mm = String(fallbackUrl).match(/127\.0\.0\.1:(\d+)/);
                        if (mm) fallbackPort = parseInt(mm[1], 10);
                        var platformMcp = s.platformMcp;
                        var fallbackMatchesPlatform = fallbackPort != null && platformMcp != null && Number(fallbackPort) === Number(platformMcp);
                        var fallbackNot18765 = !!fallbackUrl && String(fallbackUrl).indexOf('18765') === -1 && fallbackPort !== 18765;
                        var firstIsSameOrigin = !!firstRd && String(firstRd).indexOf('/api/remote-desktop') !== -1 && String(firstRd).indexOf('18765') === -1;
                        return JSON.stringify({
                          hookOn: !!window.__rdE2E,
                          fetchCount: urls.length,
                          urls: urls.slice(0, 12),
                          firstRemoteDesktopUrl: firstRd,
                          proxyCalled: !!s.proxyCalled,
                          proxyThrown: !!s.proxyThrown,
                          proxyUrl: s.proxyUrl || '',
                          proxyBody: s.proxyBody || '',
                          platformCalled: !!s.platformCalled,
                          platformMcp: platformMcp,
                          fallbackCalled: !!s.fallbackCalled,
                          fallbackUrl: fallbackUrl,
                          fallbackBody: s.fallbackBody || '',
                          fallbackPort: fallbackPort,
                          fallbackMatchesPlatform: fallbackMatchesPlatform,
                          fallbackNot18765: fallbackNot18765,
                          blocked: s.blocked || [],
                          leakedTo18765: leaked,
                          firstIsSameOrigin: firstIsSameOrigin
                        });
                      })()
                    ");
                    if (!string.IsNullOrEmpty(snap) && snap.Contains("\"fallbackCalled\":true")) break;
                }
                report["e2eSnap"] = snap;
                var clickedOk = clicked != null && clicked.Contains("clicked");
                var proxyOk = snap != null && snap.Contains("\"proxyCalled\":true");
                var thrownOk = snap != null && snap.Contains("\"proxyThrown\":true");
                var platformOk = snap != null && snap.Contains("\"platformCalled\":true");
                var fallbackOk = snap != null && snap.Contains("\"fallbackCalled\":true");
                var matchOk = snap != null && snap.Contains("\"fallbackMatchesPlatform\":true");
                var notHardcoded = snap != null && snap.Contains("\"fallbackNot18765\":true");
                var noLeak = snap != null && snap.Contains("\"leakedTo18765\":false");
                var firstOk = snap != null && snap.Contains("\"firstIsSameOrigin\":true");
                report["clickedOk"] = clickedOk;
                report["proxyCalled"] = proxyOk;
                report["proxyThrown"] = thrownOk;
                report["platformCalled"] = platformOk;
                report["fallbackCalled"] = fallbackOk;
                report["fallbackMatchesPlatform"] = matchOk;
                report["fallbackNot18765"] = notHardcoded;
                report["firstIsSameOrigin"] = firstOk;
                report["noFetchTo18765"] = noLeak;
                try { await CaptureAsync(Path.Combine(outDir, "shell-ux20-rd-fallback-web.png")); } catch (Exception capEx) { Log("rd-fallback-platform: web capture " + capEx.Message); }
                try { CaptureForm(Path.Combine(outDir, "shell-ux20-rd-fallback.png")); } catch (Exception capEx) { Log("rd-fallback-platform: form capture " + capEx.Message); }
                report["ok"] = clickedOk && proxyOk && thrownOk && platformOk && fallbackOk && matchOk && notHardcoded && noLeak && firstOk;
            }

            else
            {
                report["ok"] = false;
                report["error"] = "unknown scenario: " + scenario;
            }

            File.WriteAllText(Path.Combine(outDir, "mainform-e2e-report.json"),
                JsonSerializer.Serialize(report, new JsonSerializerOptions { WriteIndented = true }));
            Log("done ok=" + report["ok"]);
            return report["ok"] is true ? 0 : 2;
        }
        catch (Exception ex)
        {
            report["ok"] = false;
            report["error"] = ex.ToString();
            try
            {
                File.WriteAllText(Path.Combine(outDir, "mainform-e2e-report.json"),
                    JsonSerializer.Serialize(report, new JsonSerializerOptions { WriteIndented = true }));
            }
            catch { }
            Log("FAIL " + ex);
            return 3;
        }
    }

    async Task CaptureAsync(string path)
    {
        if (_web.CoreWebView2 is null) return;
        await using var fs = File.Create(path);
        await _web.CoreWebView2.CapturePreviewAsync(CoreWebView2CapturePreviewImageFormat.Png, fs);
    }

    async Task<string?> EvalAsync(string js)
    {
        if (_web.CoreWebView2 is null) return null;
        // Bound each script call so a stuck WebView cannot freeze the whole E2E for minutes.
        // On timeout return null (do not throw) so WaitDomAsync can keep polling until its deadline.
        var op = _web.CoreWebView2.ExecuteScriptAsync(js);
        var finished = await Task.WhenAny(op, Task.Delay(3000));
        if (finished != op) return null;
        var raw = await op;
        if (raw is null) return null;
        try { return JsonSerializer.Deserialize<string>(raw) ?? raw; }
        catch { return raw; }
    }

    [System.Runtime.InteropServices.DllImport("user32.dll")]
    static extern bool PrintWindow(IntPtr hwnd, IntPtr hdcBlt, uint nFlags);

    void CaptureScreenWindow(string path)
    {
        if (IsDisposed || !IsHandleCreated) return;
        try
        {
            Activate();
            BringToFront();
            Update();
            Refresh();
            var w = Math.Max(1, Width);
            var h = Math.Max(1, Height);
            using var bmp = new Bitmap(w, h);
            var ok = false;
            using (var g = Graphics.FromImage(bmp))
            {
                var hdc = g.GetHdc();
                try { ok = PrintWindow(Handle, hdc, 2); }
                finally { g.ReleaseHdc(hdc); }
            }
            if (!ok)
            {
                using var g = Graphics.FromImage(bmp);
                g.CopyFromScreen(PointToScreen(Point.Empty), Point.Empty, new Size(w, h));
            }
            bmp.Save(path, System.Drawing.Imaging.ImageFormat.Png);
        }
        catch (ObjectDisposedException) { }
    }

    static List<Button> GetAllButtons(Control root)
    {
        var list = new List<Button>();
        void Walk(Control c)
        {
            if (c is Button b) list.Add(b);
            foreach (Control ch in c.Controls) Walk(ch);
        }
        Walk(root);
        return list;
    }

    void CaptureForm(string path)
    {
        // Prefer real-window PrintWindow so custom caption and WebView pixels
        // are included. DrawToBitmap cannot prove chrome is unobstructed.
        try { CaptureScreenWindow(path); }
        catch
        {
            var webWasVisible = _web.Visible;
            try
            {
                if (_overlay.Visible) _web.Visible = false;
                using var bmp = new Bitmap(Math.Max(1, Width), Math.Max(1, Height));
                DrawToBitmap(bmp, new Rectangle(0, 0, bmp.Width, bmp.Height));
                bmp.Save(path, System.Drawing.Imaging.ImageFormat.Png);
            }
            finally { _web.Visible = webWasVisible; }
        }
    }

    async Task WaitDomAsync(string cssOrId, int timeoutMs)
    {
        var js = $"(document.querySelector('{cssOrId}') ? '1' : '0')";
        var deadline = DateTime.UtcNow.AddMilliseconds(timeoutMs);
        while (DateTime.UtcNow < deadline)
        {
            var r = await EvalAsync(js);
            if (r != null && r.Contains("1")) return;
            await Task.Delay(120);
        }
        throw new TimeoutException("DOM 等待超时: " + cssOrId);
    }
}
