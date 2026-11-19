(function (root) {
  "use strict";
  var NEED = [
    { key: "cliRunnable", label: "CLI 可运行" },
    { key: "tmuxAttachable", label: "tmux" },
    { key: "authStatus", label: "授权状态" }
  ];

  function evidenceReady(ev) {
    var impl = typeof requiredEvidenceReady === "function" ? requiredEvidenceReady : null;
    if (!impl) {
      try { impl = require("./wizard-auth-status").requiredEvidenceReady; } catch (e) { impl = null; }
    }
    if (impl) return impl(ev);
    return { ok: false, missing: ["授权状态"] };
  }

  function canEnterDone(w) {
    var impl = typeof root !== "undefined" && root && typeof root.canEnterDone === "function" && root.canEnterDone !== canEnterDone
      ? root.canEnterDone
      : null;
    if (!impl) {
      try { impl = require("./wizard-auth-status").canEnterDone; } catch (e) { impl = null; }
    }
    if (impl) return !!impl(w);
    return !!(w && evidenceReady(w.evidence).ok);
  }

  function fingerprintConfirmState(fp, busy) {
    if (busy && busy.on) {
      return { disabled: true, why: "正在处理当前步骤，确认已暂时锁定。请稍候，不要重复点击。", skipDisabled: true };
    }
    if (!fp) {
      return { disabled: true, why: "还没有扫描到主机指纹，不能确认或跳过。请先在第 1 步点「测试连接」。", skipDisabled: true };
    }
    if (fp.confirmed) {
      return {
        disabled: true,
        skipDisabled: true,
        why: fp.skipped
          ? "已跳过控制台核对（已信任本机扫描结果）。若要换主机，请点「不一致，拒绝并返回」。"
          : "这台主机的指纹已经确认。若要换主机，请点「不一致，拒绝并返回」。"
      };
    }
    return {
      disabled: false,
      skipDisabled: false,
      why: "建议先在服务商控制台按算法对照指纹后点「指纹一致，确认」。若你确认地址无误、暂时无法对照，也可点「跳过核对，继续」（仍会写入本机扫描到的主机钥）。"
    };
  }

  function cancelButtonShouldShow(w, busy) {
    if (busy && busy.on) return true;
    if (w && w.activeJob) return true;
    var st = (w && w.stage) || "idle";
    return st === "executing";
  }



  function isTestedStatus(st) {
    st = String(st || "untested").trim();
    return !!st && st !== "untested";
  }
  function asProbeSection(section) {
    if (section == null) return { status: "untested", label: "\u672a\u6d4b", detail: "" };
    if (typeof section !== "object") return { status: "untested", label: "\u672a\u6d4b", detail: String(section) };
    return {
      status: String(section.status || "untested").trim() || "untested",
      label: section.label || "",
      detail: section.detail || section.message || "",
      code: section.code || null
    };
  }
  function normalizeProbe(probe) {
    if (probe == null || typeof probe !== "object") return null;
    var reachable = probe.reachable;
    var identity = probe.identity;
    var auth = probe.auth;
    if (reachable == null && probe.network != null) reachable = probe.network;
    if (identity == null && (probe.hostIdentity != null || probe.host != null)) identity = probe.hostIdentity || probe.host;
    if (auth == null && (probe.account != null || probe.sshAuth != null)) auth = probe.account || probe.sshAuth;
    return {
      reachable: asProbeSection(reachable),
      identity: asProbeSection(identity),
      auth: asProbeSection(auth),
      next: probe.next || "",
      secretSent: !!probe.secretSent,
      tech: probe.tech || ""
    };
  }
  function probeHasEvidence(probe) {
    var p = normalizeProbe(probe);
    if (!p) return false;
    return isTestedStatus(p.reachable.status) || isTestedStatus(p.identity.status) || isTestedStatus(p.auth.status);
  }
  function isTechnicalExceptionMessage(msg) {
    return /cannot read propert|typeerror|referenceerror|undefined is not|is not a function|unexpected token|syntaxerror/i.test(String(msg || ""));
  }
  function humanizeWizardError(err) {
    var raw = err && (err.message || err.error) ? String(err.message || err.error) : String(err || "");
    if (isTechnicalExceptionMessage(raw) || !String(raw).trim()) {
      return {
        message: "\u6d4b\u8bd5\u672a\u5b8c\u6210\uff0c\u6ca1\u6709\u5f97\u5230\u53ef\u7528\u7ed3\u679c\u3002\u8bf7\u91cd\u8bd5\u3002",
        next: "\u8bf7\u518d\u70b9\u300c\u6d4b\u8bd5\u8fde\u63a5\u300d\u3002\u4e0d\u4f1a\u6539\u670d\u52a1\u5668\u3002",
        code: (err && err.code) || "probe_failed",
        tech: String(raw || "").slice(0, 200)
      };
    }
    return {
      message: String(raw).slice(0, 220),
      next: (err && err.next) || "\u8bf7\u67e5\u770b\u8bf4\u660e\u540e\u91cd\u8bd5\u3002\u4e0d\u4f1a\u6539\u670d\u52a1\u5668\u3002",
      code: (err && err.code) || null,
      tech: err && err.tech ? String(err.tech).slice(0, 200) : ""
    };
  }

  function shortProbeText(s) {
    s = String(s || "").replace(/\s+/g, " ").trim();
    if (s.length > 72) s = s.slice(0, 70) + "\u2026";
    return s;
  }
  function describeProbeResult(probe, w) {
    w = w || {};
    var untested = {
      kind: "untested",
      cueKind: "idle",
      status: "\u5f85\u586b\u5199",
      title: "\u5c1a\u672a\u6d4b\u8bd5",
      reason: "\u586b\u5199\u5730\u5740\u540e\u70b9\u300c\u6d4b\u8bd5\u8fde\u63a5\u300d\u3002\u626b\u5230\u6307\u7eb9\u8fd8\u4e0d\u7b49\u4e8e\u767b\u5f55\u6210\u529f\u3002",
      action: "test",
      actionLabel: "\u6d4b\u8bd5\u8fde\u63a5",
      actionId: "btnTestConnect",
      showNextFingerprint: false
    };
    var incomplete = {
      kind: "bad",
      cueKind: "bad",
      status: "\u672a\u83b7\u5f97\u6d4b\u8bd5\u7ed3\u679c",
      title: "\u672a\u83b7\u5f97\u6d4b\u8bd5\u7ed3\u679c\uff0c\u8bf7\u91cd\u8bd5",
      reason: "\u8fd9\u6b21\u6ca1\u6709\u6536\u5230\u53ef\u7528\u7684\u5206\u9879\u7ed3\u679c\uff0c\u4e0d\u80fd\u5224\u65ad\u662f\u5426\u5df2\u7ecf\u8fde\u4e0a\u3002",
      action: "retry",
      actionLabel: "\u91cd\u65b0\u6d4b\u8bd5\u8fde\u63a5",
      actionId: "btnProbeAction",
      showNextFingerprint: false
    };
    if (!probe) return untested;
    var p = normalizeProbe(probe);
    if (!p || !probeHasEvidence(p)) return incomplete;
    var r = p.reachable;
    var ident = p.identity;
    var auth = p.auth;
    var reachBad = r.status && ["unreachable","timeout","refused","resolve","failed","error"].indexOf(r.status) >= 0;
    if (reachBad) {
      var title = r.status === "timeout" ? "\u8fde\u63a5\u8d85\u65f6" : (r.status === "refused" ? "\u8fde\u63a5\u88ab\u62d2\u7edd" : "\u65e0\u6cd5\u8fde\u4e0a\u670d\u52a1\u5668");
      return {
        kind: "bad",
        cueKind: "bad",
        status: title,
        title: title,
        reason: shortProbeText(r.detail || r.label || probe.next || "\u8bf7\u68c0\u67e5\u5730\u5740\u3001\u7aef\u53e3\u548c\u5b89\u5168\u7ec4\u540e\u91cd\u8bd5\u3002\u4e0d\u4f1a\u6539\u670d\u52a1\u5668\u3002"),
        action: "retry",
        actionLabel: "\u91cd\u65b0\u6d4b\u8bd5\u8fde\u63a5",
        actionId: "btnProbeAction",
        showNextFingerprint: false
      };
    }
    if (ident.status === "conflict" || ident.status === "changed") {
      return {
        kind: "bad",
        cueKind: "bad",
        status: "\u6307\u7eb9\u51b2\u7a81",
        title: "\u4e3b\u673a\u8eab\u4efd\u4e0e\u5df2\u5b58\u8bb0\u5f55\u51b2\u7a81",
        reason: shortProbeText(ident.detail || "\u5df2\u963b\u6b62\u628a\u767b\u5f55\u51ed\u636e\u53d1\u7ed9\u8fd9\u53f0\u4e3b\u673a\u3002\u8bf7\u5148\u6838\u5bf9\u6307\u7eb9\uff0c\u4e0d\u8981\u5f53\u6210\u767b\u5f55\u6210\u529f\u3002"),
        action: "fingerprint",
        actionLabel: "\u53bb\u6838\u5bf9\u8be5\u6307\u7eb9",
        actionId: "btnProbeAction",
        showNextFingerprint: true
      };
    }
    if (ident.status === "pending" || auth.status === "skipped_pending_identity") {
      return {
        kind: "wait",
        cueKind: "wait",
        status: "\u5f85\u6838\u5bf9\u6307\u7eb9",
        title: "\u5df2\u8fde\u4e0a\uff0c\u5f85\u6838\u5bf9\u6307\u7eb9",
        reason: "\u626b\u5230\u4e3b\u673a\u6307\u7eb9\uff0c\u8fd8\u4e0d\u80fd\u7b97\u767b\u5f55\u6210\u529f\u3002\u8bf7\u5148\u5728\u63a7\u5236\u53f0\u6309\u7b97\u6cd5\u5bf9\u7167\u540e\u518d\u786e\u8ba4\u3002",
        action: "fingerprint",
        actionLabel: "\u4e0b\u4e00\u6b65\uff1a\u6838\u5bf9\u6307\u7eb9",
        actionId: "btnProbeAction",
        showNextFingerprint: true
      };
    }
    if (auth.status === "skipped_missing_secret") {
      return {
        kind: "need",
        cueKind: "wait",
        status: "\u8bf7\u8865\u586b\u51ed\u636e",
        title: "\u8bf7\u5148\u8865\u586b\u767b\u5f55\u4fe1\u606f",
        reason: "\u5df2\u8fde\u4e0a\u4e14\u4e3b\u673a\u8eab\u4efd\u5339\u914d\uff0c\u4f46\u5f53\u524d\u4f1a\u8bdd\u6ca1\u6709\u53ef\u7528\u5bc6\u7801\u6216\u5bc6\u94a5\uff0c\u8fd8\u4e0d\u80fd\u7b97\u767b\u5f55\u6210\u529f\u3002",
        action: "fill",
        actionLabel: "\u8865\u586b\u767b\u5f55\u4fe1\u606f",
        actionId: "btnProbeAction",
        showNextFingerprint: false
      };
    }
    if (auth.status === "failed" || auth.status === "auth_failed" || auth.status === "blocked") {
      var blocked = auth.status === "blocked";
      return {
        kind: "bad",
        cueKind: "bad",
        status: blocked ? "\u5df2\u963b\u6b62\u8ba4\u8bc1" : "\u8d26\u53f7\u8ba4\u8bc1\u672a\u901a\u8fc7",
        title: blocked ? "\u5df2\u963b\u6b62\u53d1\u9001\u51ed\u636e" : "\u8d26\u53f7\u8ba4\u8bc1\u672a\u901a\u8fc7",
        reason: shortProbeText(auth.detail || "\u8bf7\u68c0\u67e5\u7528\u6237\u540d\u548c\u5bc6\u7801\u6216\u5bc6\u94a5\u540e\u91cd\u8bd5\u3002\u4e0d\u4f1a\u6539\u670d\u52a1\u5668\u3002"),
        action: blocked ? "fingerprint" : "fill",
        actionLabel: blocked ? "\u53bb\u6838\u5bf9\u8be5\u6307\u7eb9" : "\u8865\u586b\u767b\u5f55\u4fe1\u606f",
        actionId: "btnProbeAction",
        showNextFingerprint: !!blocked
      };
    }
    if (auth.status === "success") {
      var confirmed = !!(w.fingerprint && w.fingerprint.confirmed);
      return {
        kind: "ok",
        cueKind: "ok",
        status: "\u8d26\u53f7\u8ba4\u8bc1\u6210\u529f",
        title: "\u8d26\u53f7\u8ba4\u8bc1\u6210\u529f",
        reason: confirmed
          ? "\u670d\u52a1\u5668\u53ef\u8fbe\uff0c\u4e3b\u673a\u8eab\u4efd\u5df2\u5339\u914d\uff0c\u8d26\u53f7\u8ba4\u8bc1\u5df2\u901a\u8fc7\u3002\u53ef\u7ee7\u7eed\u73af\u5883\u68c0\u67e5\u3002"
          : "\u670d\u52a1\u5668\u53ef\u8fbe\uff0c\u4e3b\u673a\u8eab\u4efd\u5df2\u5339\u914d\uff0c\u8d26\u53f7\u8ba4\u8bc1\u5df2\u901a\u8fc7\u3002\u82e5\u672c\u6b21\u4f1a\u8bdd\u8fd8\u672a\u786e\u8ba4\u6307\u7eb9\uff0c\u8bf7\u5148\u5bf9\u7167\u786e\u8ba4\u3002",
        action: confirmed ? "continue" : "fingerprint",
        actionLabel: confirmed ? "\u4e0b\u4e00\u6b65\uff1a\u73af\u5883\u68c0\u67e5" : "\u4e0b\u4e00\u6b65\uff1a\u6838\u5bf9\u6307\u7eb9",
        actionId: "btnProbeAction",
        showNextFingerprint: !confirmed
      };
    }
    if (r.status === "reachable") {
      return {
        kind: "wait",
        cueKind: "wait",
        status: "\u5df2\u8fde\u4e0a",
        title: "\u5df2\u8fde\u4e0a\u670d\u52a1\u5668",
        reason: shortProbeText(p.next || ident.detail || "\u670d\u52a1\u5668\u53ef\u8fbe\uff0c\u4f46\u8fd8\u4e0d\u80fd\u7b97\u767b\u5f55\u6210\u529f\u3002\u8bf7\u67e5\u770b\u8be6\u60c5\u540e\u51b3\u5b9a\u4e0b\u4e00\u6b65\u3002"),
        action: ident.status === "pending" ? "fingerprint" : "retry",
        actionLabel: ident.status === "pending" ? "\u4e0b\u4e00\u6b65\uff1a\u6838\u5bf9\u6307\u7eb9" : "\u91cd\u65b0\u6d4b\u8bd5\u8fde\u63a5",
        actionId: "btnProbeAction",
        showNextFingerprint: ident.status === "pending"
      };
    }
    return incomplete;
  }

  function describeWizardStep(id, w, busy) {
    w = w || {};
    if (busy && busy.on) {
      return {
        status: "进行中",
        kind: "busy",
        where: "本软件",
        next: (busy.label || "正在处理") + " 请稍候，不要重复点击或切换步骤。",
        mainId: null,
        why: "正在处理当前步骤，其他可冲突操作已暂时锁定。"
      };
    }
    var fp = w.fingerprint || null;
    var plan = w.plan || null;
    var st = w.stage || "idle";

    if (id === "route") {
      var hasRoute = !!(w && w.route);
      var readyMode = !!(w.routeChoices && w.routeChoices.skipInstall)
        || (typeof document !== "undefined" && document.getElementById("choiceSkipInstall") && document.getElementById("choiceSkipInstall").checked)
        || (typeof location !== "undefined" && /(?:\?|&)mode=ready(?:&|$)/.test(location.search || ""));
      return {
        status: readyMode ? (hasRoute ? "快速接入 · 已选路线" : "快速接入 · 待确认") : (hasRoute ? "已选路线，可改" : "待选择"),
        kind: "idle",
        where: "本软件",
        next: readyMode
          ? (hasRoute
            ? "已勾选「环境已就绪」。确认路线后只需：填 SSH → 核对指纹 → 验证授权。"
            : "已勾选「环境已就绪」。选 VPS/虚拟机后点「确认路线并继续」，将跳过安装清单。")
          : (hasRoute
            ? "可改选本机 / 虚拟机 / VPS，并勾选偏好后点「确认路线并继续」。"
            : "先选 Claude 主要跑在本机、虚拟机还是 VPS，再勾选项目源与可选能力，点「确认路线并继续」。"),
        mainId: "btnSetRoute",
        why: readyMode
          ? "快速接入假定远端已装好 Claude；若验证失败，取消勾选后走完整检查与清单。"
          : "三条路线并列，不是升级顺序；后续步骤会按你的选择变化。"
      };
    }

    if (id === "connect") {
      var failed = st === "failed" && w.lastError && !fp;
      var scanned = !!(fp && fp.sha256);
      var probeView = describeProbeResult(w.lastProbe, w);
      if (w.lastProbe != null && probeView && probeView.kind !== "untested") {
        return {
          status: probeView.status,
          kind: probeView.cueKind || "idle",
          where: "\u672c\u8f6f\u4ef6",
          next: "",
          mainId: probeView.actionId || "btnTestConnect",
          why: ""
        };
      }
      return {
        status: failed ? "\u672a\u6210\u529f" : (scanned ? "\u5df2\u63a2\u6d4b\uff0c\u5f85\u6838\u5bf9\u8eab\u4efd" : "\u5f85\u586b\u5199"),
        kind: failed ? "bad" : "idle",
        where: "\u672c\u8f6f\u4ef6",
        next: failed
          ? "\u5148\u6309\u9875\u5185\u8bf4\u660e\u6539\u5730\u5740\u6216\u767b\u5f55\u65b9\u5f0f\uff0c\u518d\u70b9\u300c\u6d4b\u8bd5\u8fde\u63a5\u300d\u3002\u4e0d\u4f1a\u6539\u4f60\u7684\u670d\u52a1\u5668\uff0c\u4e5f\u4e0d\u4f1a\u628a\u5931\u8d25\u8bf4\u6210\u5df2\u767b\u5f55\u3002"
          : (scanned
            ? "\u5df2\u8054\u7cfb\u5230\u670d\u52a1\u5668\uff0c\u4f46\u8fd8\u4e0d\u80fd\u7b97\u767b\u5f55\u6210\u529f\u3002\u8bf7\u70b9\u300c\u4e0b\u4e00\u6b65\uff1a\u6838\u5bf9\u6307\u7eb9\u300d\uff0c\u5728\u63a7\u5236\u53f0\u5bf9\u7167\u540e\u518d\u786e\u8ba4\u3002"
            : "\u5148\u9009\u767b\u5f55\u65b9\u5f0f\u5e76\u586b\u51ed\u8bc1\uff0c\u518d\u586b\u670d\u52a1\u5668\u5730\u5740\u4e0e\u7528\u6237\u540d\uff0c\u7136\u540e\u70b9\u300c\u6d4b\u8bd5\u8fde\u63a5\u300d\u3002\u5148\u770b\u80fd\u4e0d\u80fd\u8fde\u4e0a\u548c\u4e3b\u673a\u8eab\u4efd\uff0c\u4e0d\u4f1a\u5b89\u88c5\u8f6f\u4ef6\uff0c\u4e5f\u4e0d\u4f1a\u628a\u626b\u5230\u6307\u7eb9\u8bf4\u6210\u767b\u5f55\u6210\u529f\u3002"),
        mainId: scanned ? "btnStart" : "btnTestConnect",
        why: failed ? (w.lastError || "") : ""
      };
    }

    if (id === "fingerprint") {
      if (!fp) {
        return {
          status: "还没有指纹",
          kind: "idle",
          where: "本软件",
          next: "请先回到「填写连接信息」，点「测试连接」完成主机指纹探测。",
          mainId: "btnBackConnect",
          why: "还不能确认指纹：本机还没有扫描结果。请先在连接步骤点「测试连接」。"
        };
      }
      if (fp.confirmed) {
        var readyDone = !!(w.routeChoices && w.routeChoices.skipInstall) || !!(w.plan && w.plan.skippedInstall);
        return {
          status: fp.skipped ? "已跳过核对" : "已确认",
          kind: "ok",
          where: "本软件",
          next: readyDone ? "环境已就绪：可直接去做 Claude 授权验证。" : "可进入环境检查。",
          mainId: readyDone ? "btnSkipInstallFp" : null,
          why: fp.skipped
            ? "已跳过控制台核对。确认与跳过按钮已关闭。若要换主机，请点「不一致，拒绝并返回」。"
            : "指纹已确认，确认按钮已关闭。若需要改主机，请点「不一致，拒绝并返回」。"
        };
      }
      var readyFp = !!(w.routeChoices && w.routeChoices.skipInstall)
        || (typeof document !== "undefined" && document.getElementById("choiceSkipInstall") && document.getElementById("choiceSkipInstall").checked);
      return {
        status: "待你对照（可跳过）",
        kind: "idle",
        where: "先到 VPS 控制台，再回本软件",
        next: readyFp
          ? "确认或跳过指纹后，将跳过安装，直接进入授权验证。"
          : "建议在服务商控制台按算法对照后点「指纹一致，确认」；暂时无法对照时可点「跳过核对，继续」。",
        mainId: "btnConfirmFp",
        why: readyFp
          ? "快速接入模式：指纹通过后不再走环境检查与变更清单。"
          : "确认与跳过均可用。跳过不会省略主机钥写入，只是不做人工对照。"
      };
    }

    if (id === "preflight") {
      if (w.preflight) {
        var os = w.preflight.osInfo || {};
        if (w.preflight.skipped) {
          return {
            status: "已跳过检查",
            kind: "ok",
            where: "本软件",
            next: "已跳过环境检查。可进入变更清单，但项可能不准；执行前请自行确认。",
            mainId: "btnToPlan",
            why: "跳过是软门：清单仍可用，不保证与真实环境一致。"
          };
        }
        if (os.supported === false) {
          return {
            status: "已检查，不能自动安装",
            kind: "bad",
            where: "本软件",
            next: "预检已完成，但这台系统不在自动安装支持列表。请看页内原因，不要盲点执行安装。",
            mainId: "btnToPlan",
            why: "可以查看清单，但自动安装不可用。"
          };
        }
        return {
          status: "预检成功（只读）",
          kind: "ok",
          where: "本软件",
          next: "只读检查已完成，没有在服务器上安装软件。请点「下一步：变更清单」。",
          mainId: "btnToPlan",
          why: ""
        };
      }
      if (w.lastError && (st === "failed" || w.lastErrorCode)) {
        return {
          status: "预检失败",
          kind: "bad",
          where: "本软件",
          next: "先按页内恢复说明处理，再点「开始检查」重试；也可「跳过检查，先看清单」。",
          mainId: "btnPreflight",
          why: "还没有成功的只读预检；可用跳过作为软门继续。"
        };
      }
      return {
        status: "尚未运行（可跳过）",
        kind: "idle",
        where: "本软件",
        next: "建议点「开始检查」做只读预检；若只想先看清单，可点「跳过检查，先看清单」。",
        mainId: "btnPreflight",
        why: "预检是软门：可跳过，但清单可能不准。"
      };
    }

    if (id === "plan") {
      if (!plan) {
        return {
          status: "还没有清单",
          kind: "idle",
          where: "本软件",
          next: "请先完成只读预检，才会生成变更清单。",
          mainId: "btnBackPre",
          why: "还不能确认或执行：还没有变更清单。请先完成环境检查。"
        };
      }
      if (plan.canAutoInstall === false || plan.stopReason) {
        return {
          status: "不能自动安装",
          kind: "bad",
          where: "本软件",
          next: (plan.stopReason ? (plan.stopReason + "。") : "当前系统不能由本工具自动安装。") + "请看页内原因，不要盲点执行。",
          mainId: null,
          why: "「确认清单」和「执行安装」已关闭：自动安装不可用。"
        };
      }
      if (plan.expired) {
        return {
          status: "清单已过期",
          kind: "bad",
          where: "本软件",
          next: "请返回环境检查，重新做只读预检后再确认。",
          mainId: "btnBackPre",
          why: "清单已过期，不能确认或执行。请重新预检。"
        };
      }
      if (st === "await_confirm" || plan.confirmed) {
        return {
          status: "已确认，待执行",
          kind: "ok",
          where: "本软件（将在服务器上写入已确认的项）",
          next: "请点「执行安装」。只会按已确认清单执行；取消不会假装后台已经立刻停止。",
          mainId: "btnExecute",
          why: ""
        };
      }
      if (st === "executing") {
        return {
          status: "正在执行",
          kind: "busy",
          where: "本软件（正在服务器上按清单写入）",
          next: "请等待当前安装步骤结束。取消只会请求停止后续项，当前写入项会先安全结束。",
          mainId: null,
          why: "正在执行安装。"
        };
      }
      return {
        status: "待你确认",
        kind: "idle",
        where: "本软件",
        next: "先看清单里每一项，再点「确认清单」。确认前不会在服务器上安装。",
        mainId: "btnConfirmPlan",
        why: "还不能点「执行安装」，请先确认清单。"
      };
    }

    if (id === "auth") {
      var ev = w.evidence || null;
      var ready = evidenceReady(ev);
      var authChk = ev && ev.checks && ev.checks.authStatus;
      var authFn = typeof interpretClaudeAuthStatus === "function" ? interpretClaudeAuthStatus : null;
      if (!authFn) {
        try { authFn = require("./wizard-auth-status").interpretClaudeAuthStatus; } catch (e3) { authFn = null; }
      }
      var authV = authFn ? authFn(authChk && (authChk.detail != null ? authChk.detail : authChk.raw), authChk && authChk.exitCode) : { ok: false };
      if (ready.ok) {
        return {
          status: "授权已确认",
          kind: "ok",
          where: "本软件",
          next: "可进入完成。这不代表 MCP 隧道或全部功能已就绪。",
          mainId: "btnToDone",
          why: ""
        };
      }
      if (ev && authV && authV.ok === false) {
        return {
          status: "授权未完成",
          kind: "bad",
          where: "先到 VPS 的 ubuntu 环境，再回本软件",
          next: "在VPS的ubuntu环境完成官方授权，再重新验证",
          mainId: "btnVerify",
          why: ""
        };
      }
      return {
        status: ev ? "验证未齐" : "待你在服务器授权",
        kind: ev ? "bad" : "idle",
        where: "先到 VPS 的 ubuntu 环境，再回本软件",
        next: ev
          ? ("还缺：" + ready.missing.join("、") + "。处理后再点「我已完成授权，开始验证」。")
          : "请在 VPS 的 ubuntu 环境按官方说明完成 Claude 登录（本工具不代登）。完成后回本页点「我已完成授权，开始验证」。",
        mainId: "btnVerify",
        why: ev ? "" : "还不能进入完成：还没有通过必要的验证（CLI 可运行、tmux、授权状态）。"
      };
    }

    if (id === "done") {
      if (!canEnterDone(w)) {
        return describeWizardStep("auth", w, busy);
      }
      return {
        status: "已完成",
        kind: "ok",
        where: "本软件",
        next: "点「完成配置」结束向导。必要检查已通过，不代表 MCP 隧道或全部功能已就绪。本工具不会代登 Claude。",
        mainId: "btnGoHome",
        why: ""
      };
    }

    return {
      status: "进行中",
      kind: "idle",
      where: "本软件",
      next: "请按本页说明操作。",
      mainId: null,
      why: ""
    };
  }

  var api = {
    describeWizardStep: describeWizardStep,
    evidenceReady: evidenceReady,
    canEnterDone: canEnterDone,
    fingerprintConfirmState: fingerprintConfirmState,
    describeProbeResult: describeProbeResult,
    normalizeProbe: normalizeProbe,
    probeHasEvidence: probeHasEvidence,
    humanizeWizardError: humanizeWizardError,
    isTechnicalExceptionMessage: isTechnicalExceptionMessage,
    cancelButtonShouldShow: cancelButtonShouldShow
  };
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) {
    root.describeWizardStep = describeWizardStep;
    root.evidenceReady = evidenceReady;
    root.canEnterDone = canEnterDone;
    root.fingerprintConfirmState = fingerprintConfirmState;
    root.describeProbeResult = describeProbeResult;
    root.normalizeProbe = normalizeProbe;
    root.probeHasEvidence = probeHasEvidence;
    root.humanizeWizardError = humanizeWizardError;
    root.isTechnicalExceptionMessage = isTechnicalExceptionMessage;
    root.cancelButtonShouldShow = cancelButtonShouldShow;
  }
})(typeof window !== "undefined" ? window : typeof global !== "undefined" ? global : this);
