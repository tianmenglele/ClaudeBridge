(function (root) {
  "use strict";

  var AUTH_NEXT = "在VPS的ubuntu环境完成官方授权，再重新验证";
  var NEED = [
    { key: "cliRunnable", label: "CLI 可运行" },
    { key: "tmuxAttachable", label: "tmux" },
    { key: "authStatus", label: "授权状态" }
  ];

  function extractJsonObject(text) {
    var s = String(text == null ? "" : text).trim();
    if (!s) return { ok: false, reason: "empty" };
    try { return { ok: true, value: JSON.parse(s) }; } catch (e) {}
    var a = s.indexOf("{");
    var b = s.lastIndexOf("}");
    if (a >= 0 && b > a) {
      try { return { ok: true, value: JSON.parse(s.slice(a, b + 1)) }; } catch (e2) {}
    }
    return { ok: false, reason: "invalid_json" };
  }

  function expiryTime(loginExpiresAt) {
    if (loginExpiresAt == null || loginExpiresAt === "") return null;
    if (typeof loginExpiresAt === "number" && isFinite(loginExpiresAt)) {
      return loginExpiresAt < 1e12 ? loginExpiresAt * 1000 : loginExpiresAt;
    }
    var t = Date.parse(String(loginExpiresAt));
    if (isNaN(t)) return null;
    return t;
  }

  function interpretClaudeAuthStatus(text, exitCode) {
    var raw = String(text == null ? "" : text);
    var trimmed = raw.trim();
    var codeNum = exitCode == null || exitCode === "" ? null : Number(exitCode);

    if (codeNum != null && !isNaN(codeNum) && codeNum !== 0) {
      return {
        ok: false,
        code: "auth_exit",
        reason: "授权检查命令没有成功结束，不能把这次输出当成已授权。",
        next: AUTH_NEXT,
        raw: raw
      };
    }
    if (!trimmed) {
      return {
        ok: false,
        code: "auth_empty",
        reason: "没有得到授权状态输出，不能推断成功。",
        next: AUTH_NEXT,
        raw: raw
      };
    }
    if (/NO_CLI/i.test(trimmed)) {
      return {
        ok: false,
        code: "no_cli",
        reason: "服务器上没有可用的 Claude CLI。",
        next: AUTH_NEXT,
        raw: raw
      };
    }

    var parsed = extractJsonObject(trimmed);
    if (!parsed.ok) {
      if (/not logged\s*in|login required/i.test(trimmed)) {
        return { ok: false, code: "not_logged_in", reason: "授权未完成。", next: AUTH_NEXT, raw: raw };
      }
      return {
        ok: false,
        code: "auth_unparsed",
        reason: "无法确认授权状态，不能推断成功。",
        next: AUTH_NEXT,
        raw: raw
      };
    }
    var j = parsed.value;
    if (!j || typeof j !== "object" || Array.isArray(j)) {
      return { ok: false, code: "auth_invalid", reason: "授权状态格式无效，不能推断成功。", next: AUTH_NEXT, raw: raw };
    }
    if (!Object.prototype.hasOwnProperty.call(j, "loggedIn")) {
      return {
        ok: false,
        code: "auth_missing_loggedIn",
        reason: "授权状态缺少 loggedIn 字段，不能推断成功。",
        next: AUTH_NEXT,
        raw: raw,
        parsed: j
      };
    }
    if (j.loggedIn === true) {
      var exp = expiryTime(j.loginExpiresAt);
      if (exp != null && exp <= Date.now()) {
        return {
          ok: false,
          code: "auth_expired",
          reason: "登录已过期，需要重新授权。",
          next: AUTH_NEXT,
          raw: raw,
          parsed: j
        };
      }
      var method = j.authMethod == null ? "" : String(j.authMethod);
      if (method && method.toLowerCase() === "none") {
        return {
          ok: false,
          code: "auth_method_none",
          reason: "授权方法为 none，不能当作已授权。",
          next: AUTH_NEXT,
          raw: raw,
          parsed: j
        };
      }
      return {
        ok: true,
        code: "logged_in",
        reason: "官方授权状态显示已登录。",
        next: "",
        raw: raw,
        parsed: j,
        method: method || "login"
      };
    }
    return {
      ok: false,
      code: "not_logged_in",
      reason: "授权未完成。",
      next: AUTH_NEXT,
      raw: raw,
      parsed: j,
      method: j.authMethod == null ? "" : String(j.authMethod)
    };
  }

  function formatExecLocation(loc) {
    if (loc == null || loc === "") return "未记录";
    if (typeof loc === "string") return loc;
    if (typeof loc !== "object") return String(loc);
    var parts = [];
    if (loc.model === "vps") parts.push("命令在 VPS 上执行");
    else if (loc.model) parts.push("执行位置：" + String(loc.model));
    if (loc.projectSource === "windows") parts.push("项目来源是 Windows 本机");
    else if (loc.projectSource) parts.push("项目来源：" + String(loc.projectSource));
    var plat = loc.platform || loc.engines;
    if (plat) parts.push("工作台环境：" + String(plat));
    return parts.length ? parts.join("；") : "已记录执行位置";
  }

  function requiredEvidenceReady(ev) {
    var checks = ev && ev.checks ? ev.checks : {};
    var missing = [];
    for (var i = 0; i < NEED.length; i++) {
      var item = NEED[i];
      if (item.key === "authStatus") {
        var chk = checks.authStatus;
        var verdict = interpretClaudeAuthStatus(
          chk && (chk.detail != null ? chk.detail : chk.raw),
          chk && chk.exitCode
        );
        if (!verdict.ok) missing.push(item.label);
      } else if (!(checks[item.key] && checks[item.key].ok)) {
        missing.push(item.label);
      }
    }
    return { ok: missing.length === 0, missing: missing };
  }

  function canEnterDone(w) {
    return !!(w && requiredEvidenceReady(w.evidence).ok);
  }

  function sanitizeEvidence(ev) {
    if (!ev || typeof ev !== "object") return ev;
    var checks = ev.checks ? Object.assign({}, ev.checks) : {};
    if (checks.authStatus) {
      var v = interpretClaudeAuthStatus(
        checks.authStatus.detail != null ? checks.authStatus.detail : checks.authStatus.raw,
        checks.authStatus.exitCode
      );
      checks.authStatus = Object.assign({}, checks.authStatus, {
        ok: !!v.ok,
        code: v.code,
        reason: v.reason
      });
    }
    if (checks.localReadonlyTool) {
      var d = String(checks.localReadonlyTool.detail || "");
      if (checks.localReadonlyTool.placeholder || checks.localReadonlyTool.unverified || /占位|集成测试补齐|尚不可用|尚未验证/.test(d)) {
        checks.localReadonlyTool = Object.assign({}, checks.localReadonlyTool, { ok: false, unverified: true });
      }
    }
    if (checks.executionLocation && checks.executionLocation.detail && typeof checks.executionLocation.detail === "object") {
      checks.executionLocation = Object.assign({}, checks.executionLocation, {
        detail: formatExecLocation(checks.executionLocation.detail)
      });
    }
    return Object.assign({}, ev, { checks: checks });
  }

  var api = {
    AUTH_NEXT: AUTH_NEXT,
    NEED: NEED,
    interpretClaudeAuthStatus: interpretClaudeAuthStatus,
    formatExecLocation: formatExecLocation,
    requiredEvidenceReady: requiredEvidenceReady,
    canEnterDone: canEnterDone,
    sanitizeEvidence: sanitizeEvidence
  };

  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) {
    root.interpretClaudeAuthStatus = interpretClaudeAuthStatus;
    root.formatExecLocation = formatExecLocation;
    root.requiredEvidenceReady = requiredEvidenceReady;
    root.canEnterDone = canEnterDone;
    root.sanitizeEvidence = sanitizeEvidence;
  }
})(typeof window !== "undefined" ? window : typeof global !== "undefined" ? global : this);
