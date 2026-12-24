'use strict';
/**
 * Claude account usage / quota probe — all Anthropic HTTP calls run ON the VPS
 * via vpsWizard.runRemoteScript. Windows host never dials anthropic.com.
 */
const fs = require('node:fs');
const fsp = fs.promises;
const os = require('node:os');
const path = require('node:path');

const USAGE_TTL_MS = 180 * 1000;
const FORCE_COOLDOWN_MS = 8 * 1000;
const RATE_LIMIT_DEFAULT_SEC = 300;
const _usageRefreshListeners = new Set();

function onUsageRefreshed(fn) {
  if (typeof fn !== 'function') return () => {};
  _usageRefreshListeners.add(fn);
  return () => { _usageRefreshListeners.delete(fn); };
}

function emitUsageRefreshed(result) {
  for (const fn of Array.from(_usageRefreshListeners)) {
    try { fn(result); } catch { /* isolate listener errors */ }
  }
}
const ACCOUNT_PUBLIC_KEYS = [
  'loggedIn', 'authType', 'subscription', 'tier', 'maskedEmail', 'tokenValid', 'tokenExpiresAt',
];

/** Module-top cache (never inside an HTTP request callback). */
let _usageCache = { at: 0, value: null, forceAt: 0 };
let _rateLimitUntil = 0;
let _lastGood = null;
let _refreshInFlight = null;
let _usageInFlight = null;
let _refreshGen = 0;

function getCachedUsage() {
  if (_usageCache.value && (Date.now() - _usageCache.at) < USAGE_TTL_MS) {
    return { ..._usageCache.value, cached: true, cooldownRemainingSec: 0 };
  }
  return null;
}

function peekCachedUsage() {
  return _usageCache.value || null;
}

function maskEmail(email) {
  const s = String(email || '').trim();
  const at = s.indexOf('@');
  if (at <= 0) return s ? (s[0] + '***') : null;
  const user = s.slice(0, at);
  const domain = s.slice(at + 1);
  const head = user.slice(0, 1) || '*';
  return `${head}***@${domain}`;
}

function resetInText(isoOrMs) {
  if (isoOrMs == null || isoOrMs === '') return null;
  let t;
  if (typeof isoOrMs === 'number') {
    t = isoOrMs > 1e12 ? isoOrMs : isoOrMs * 1000;
  } else {
    t = Date.parse(String(isoOrMs));
  }
  if (!Number.isFinite(t)) return null;
  const sec = Math.max(0, Math.floor((t - Date.now()) / 1000));
  if (sec <= 0) return '即将重置';
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 48) return `${Math.floor(h / 24)} 天 ${h % 24} 小时后`;
  if (h > 0) return `${h} 小时 ${m} 分钟后`;
  if (m > 0) return `${m} 分 ${s} 秒后`;
  return `${s} 秒后`;
}

function emptyTokenBucket() {
  return { input: 0, output: 0, cacheRead: 0, cacheCreate: 0, total: 0, turns: 0, models: {} };
}

function accumulateUsage(bucket, usage, model) {
  if (!usage || typeof usage !== 'object') return;
  const inp = Number(usage.input_tokens || usage.inputTokens || 0) || 0;
  const out = Number(usage.output_tokens || usage.outputTokens || 0) || 0;
  const cr = Number(usage.cache_read_input_tokens || usage.cacheReadInputTokens || 0) || 0;
  const cc = Number(usage.cache_creation_input_tokens || usage.cacheCreationInputTokens || 0) || 0;
  bucket.input += inp;
  bucket.output += out;
  bucket.cacheRead += cr;
  bucket.cacheCreate += cc;
  bucket.total += inp + out + cr + cc;
  bucket.turns += 1;
  const m = String(model || usage.model || 'unknown');
  if (!bucket.models[m]) bucket.models[m] = { input: 0, output: 0, total: 0, turns: 0 };
  bucket.models[m].input += inp;
  bucket.models[m].output += out;
  bucket.models[m].total += inp + out + cr + cc;
  bucket.models[m].turns += 1;
}

/** Count tokens from local chatsDir jsonl (supplement / offline). */
function countLocalTokens(chatsRoot) {
  const fiveHour = emptyTokenBucket();
  const today = emptyTokenBucket();
  const sevenDay = emptyTokenBucket();
  const now = Date.now();
  const fiveAgo = now - 5 * 3600 * 1000;
  const dayStart = Date.UTC(
    new Date(now).getUTCFullYear(),
    new Date(now).getUTCMonth(),
    new Date(now).getUTCDate()
  );
  const sevenAgo = now - 7 * 24 * 3600 * 1000;
  if (!chatsRoot || !fs.existsSync(chatsRoot)) {
    return { fiveHour, today, sevenDay };
  }
  function walk(dir) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name === '.ssh' || e.name.startsWith('.')) continue;
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) walk(abs);
      else if (e.isFile() && e.name.endsWith('.jsonl')) {
        let raw;
        try { raw = fs.readFileSync(abs, 'utf8'); } catch { continue; }
        for (const line of raw.split(/\n/)) {
          if (!line) continue;
          let j;
          try { j = JSON.parse(line); } catch { continue; }
          const msg = (j && j.message) || j;
          const usage = (msg && msg.usage) || j.usage || null;
          if (!usage) continue;
          let ts = j.timestamp || j.ts || (msg && msg.timestamp) || null;
          let ms = ts ? (typeof ts === 'number' ? (ts > 1e12 ? ts : ts * 1000) : Date.parse(String(ts))) : 0;
          if (!Number.isFinite(ms) || ms <= 0) {
            try { ms = fs.statSync(abs).mtimeMs; } catch { ms = now; }
          }
          const model = (msg && msg.model) || j.model || null;
          if (ms >= fiveAgo) accumulateUsage(fiveHour, usage, model);
          if (ms >= dayStart) accumulateUsage(today, usage, model);
          if (ms >= sevenAgo) accumulateUsage(sevenDay, usage, model);
        }
      }
    }
  }
  walk(chatsRoot);
  return { fiveHour, today, sevenDay };
}

const MAX_LOCAL_JSONL_BYTES = 30 * 1024 * 1024;
const MAX_LOCAL_TOKEN_CACHE_ENTRIES = 256;
const _localTokensFileCache = new Map();
const _localTokensInflight = new Map();

/** Async variant of countLocalTokens: non-blocking fs + per-file mtime/size cache + 7d skip + event-loop yield. */
async function countLocalTokensAsync(chatsRoot) {
  const key = chatsRoot ? String(chatsRoot) : '';
  if (_localTokensInflight.has(key)) {
    return _localTokensInflight.get(key);
  }
  const run = (async () => {
    const fiveHour = emptyTokenBucket();
    const today = emptyTokenBucket();
    const sevenDay = emptyTokenBucket();
    const now = Date.now();
    const fiveAgo = now - 5 * 3600 * 1000;
    const dayStart = Date.UTC(
      new Date(now).getUTCFullYear(),
      new Date(now).getUTCMonth(),
      new Date(now).getUTCDate()
    );
    const sevenAgo = now - 7 * 24 * 3600 * 1000;
    if (!chatsRoot) return { fiveHour, today, sevenDay };
    try {
      await fsp.access(chatsRoot);
    } catch {
      return { fiveHour, today, sevenDay };
    }

    const seenFiles = new Set();
    async function walk(dir) {
      let entries;
      try {
        entries = await fsp.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (e.name === '.ssh' || e.name.startsWith('.')) continue;
        const abs = path.join(dir, e.name);
        if (e.isDirectory()) {
          await walk(abs);
        } else if (e.isFile() && e.name.endsWith('.jsonl')) {
          seenFiles.add(abs);
          let st;
          try { st = await fsp.stat(abs); } catch { continue; }
          if (st.mtimeMs < sevenAgo) continue;
          // 跳过超大 jsonl，避免单文件整读拖垮事件循环和内存。
          if (st.size > MAX_LOCAL_JSONL_BYTES) {
            _localTokensFileCache.delete(abs);
            continue;
          }

          const cached = _localTokensFileCache.get(abs);
          let records;
          if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
            records = cached.records;
          } else {
            let raw;
            try { raw = await fsp.readFile(abs, 'utf8'); } catch { continue; }
            records = [];
            for (const line of raw.split(/\n/)) {
              if (!line) continue;
              let j;
              try { j = JSON.parse(line); } catch { continue; }
              const msg = (j && j.message) || j;
              const usage = (msg && msg.usage) || j.usage || null;
              if (!usage) continue;
              const ts = j.timestamp || j.ts || (msg && msg.timestamp) || null;
              let ms = ts ? (typeof ts === 'number' ? (ts > 1e12 ? ts : ts * 1000) : Date.parse(String(ts))) : 0;
              if (!Number.isFinite(ms) || ms <= 0) {
                ms = Number.isFinite(st.mtimeMs) && st.mtimeMs > 0 ? st.mtimeMs : now;
              }
              const model = (msg && msg.model) || j.model || null;
              records.push({ ms, usage, model });
            }
            if (_localTokensFileCache.has(abs)) _localTokensFileCache.delete(abs);
            _localTokensFileCache.set(abs, { mtimeMs: st.mtimeMs, size: st.size, records });
            // 按 FIFO 顺序淘汰最老插入项，控制缓存上限为 256 条。
            while (_localTokensFileCache.size > MAX_LOCAL_TOKEN_CACHE_ENTRIES) {
              const oldestKey = _localTokensFileCache.keys().next().value;
              if (oldestKey === undefined) break;
              _localTokensFileCache.delete(oldestKey);
            }
          }

          for (const rec of records) {
            if (rec.ms >= fiveAgo) accumulateUsage(fiveHour, rec.usage, rec.model);
            if (rec.ms >= dayStart) accumulateUsage(today, rec.usage, rec.model);
            if (rec.ms >= sevenAgo) accumulateUsage(sevenDay, rec.usage, rec.model);
          }
          await new Promise((resolve) => setImmediate(resolve));
        }
      }
    }

    await walk(chatsRoot);
    for (const k of _localTokensFileCache.keys()) {
      if (!seenFiles.has(k)) _localTokensFileCache.delete(k);
    }
    return { fiveHour, today, sevenDay };
  })();

  _localTokensInflight.set(key, run);
  try {
    return await run;
  } finally {
    _localTokensInflight.delete(key);
  }
}

function isReadableDir(dir) {
  if (!dir) return false;
  try {
    fs.accessSync(dir, fs.constants.R_OK);
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

function buildRemoteUsagePy(opts = {}) {
  const skipRemoteJsonl = !!(opts && opts.skipRemoteJsonl);
  return `
import json, os, time, sys, base64, re, atexit
from datetime import datetime, timezone
for _s_name in ('stdout', 'stderr'):
    _s = getattr(sys, _s_name, None)
    if not _s:
        continue
    try:
        _s.reconfigure(encoding='utf-8', errors='replace')
    except Exception:
        try:
            import io
            if getattr(_s, 'buffer', None) is not None:
                setattr(sys, _s_name, io.TextIOWrapper(_s.buffer, encoding='utf-8', errors='replace', line_buffering=True))
        except Exception:
            pass

_printed = False
def out(obj):
    global _printed
    if _printed:
        return
    print("TAKT_CLAUDE_USAGE:" + json.dumps(obj, ensure_ascii=False))
    _printed = True

def _ensure_usage_printed():
    if _printed:
        return
    print("TAKT_CLAUDE_USAGE:" + json.dumps({
        "ok": True,
        "source": "offline",
        "oauthNote": "探测脚本中断，已返回以免误判未登录。",
        "account": {"loggedIn": False, "authType": "unknown", "subscription": None, "tier": None, "maskedEmail": None, "tokenValid": False, "tokenExpiresAt": None},
        "windows": {},
        "tokens": {},
        "fetchedAt": "",
    }, ensure_ascii=False))

atexit.register(_ensure_usage_printed)

home = os.path.expanduser("~")
cred = {}
cj = {}
try:
    with open(os.path.join(home, ".claude", ".credentials.json"), "r", encoding="utf-8") as f:
        raw = json.load(f) or {}
    cred = raw.get("claudeAiOauth") or raw.get("oauth") or {}
    if not isinstance(cred, dict):
        cred = {}
except Exception:
    cred = {}
try:
    with open(os.path.join(home, ".claude.json"), "r", encoding="utf-8") as f:
        cj = json.load(f)
    if not isinstance(cj, dict):
        cj = {}
except Exception:
    cj = {}

tok = cred.get("accessToken") if isinstance(cred.get("accessToken"), str) else ""
# NEVER echo tokens
exp = cred.get("expiresAt") or 0
try:
    exp_n = float(exp)
except Exception:
    exp_n = 0
live = bool(tok) and (not exp_n or exp_n / 1000.0 > time.time() + 30)
email = ""
for k in ("email", "accountEmail", "userEmail"):
    if isinstance(cred.get(k), str) and cred.get(k):
        email = cred.get(k); break
if not email and isinstance(cj.get("oauthAccount"), dict):
    email = (
        cj["oauthAccount"].get("email")
        or cj["oauthAccount"].get("emailAddress")
        or cj["oauthAccount"].get("accountEmail")
        or ""
    )
if not email and isinstance(cj.get("userEmail"), str):
    email = cj.get("userEmail")
masked = None
if email and "@" in email:
    u, d = email.split("@", 1)
    masked = (u[:1] if u else "*") + "***@" + d
elif email:
    masked = email[:1] + "***"

sub = cred.get("subscriptionType") or cred.get("subscription") or cj.get("subscriptionType") or ""
tier = cred.get("organizationRole") or cred.get("rateLimitTier") or cj.get("rateLimitTier") or sub or ""
auth_type = "oauth" if tok else ("api_key" if cj.get("apiKeyHelper") or os.path.exists(os.path.join(home, ".claude", "api_key")) else "unknown")

account = {
    "loggedIn": bool(tok or email or sub),
    "authType": auth_type,
    "subscription": sub or None,
    "tier": tier or None,
    "maskedEmail": masked,
    "tokenValid": live,
    "tokenExpiresAt": (datetime.fromtimestamp(exp_n/1000.0, tz=timezone.utc).isoformat().replace("+00:00","Z") if exp_n > 1e11 else None),
}

# Claude Code version for User-Agent
ua_ver = "2.0.0"
try:
    import subprocess
    r = subprocess.run(["claude", "--version"], capture_output=True, text=True, timeout=4)
    m = re.search(r"(\\d+\\.\\d+[\\w.-]*)", (r.stdout or "") + (r.stderr or ""))
    if m:
        ua_ver = m.group(1)
except Exception:
    pass

oauth_note = ""
http_status = None
retry_after_sec = None
windows = {"fiveHour": None, "sevenDay": None, "sonnet": None, "opus": None, "scoped": [], "extraUsage": None}
source = "offline"

def pick(u, key):
    v = u.get(key) if isinstance(u, dict) else None
    if not isinstance(v, dict):
        return None
    util = v.get("utilization")
    if util is None:
        util = v.get("pct")
    if util is None:
        util = v.get("percent")
    resets = v.get("resets_at") or v.get("resetsAt")
    return {"utilization": util, "resets_at": resets, "pct": util}

def pick_limit_kind(u, want_kind):
    limits = u.get("limits") if isinstance(u, dict) else None
    if not isinstance(limits, list):
        return None
    for item in limits:
        if not isinstance(item, dict) or item.get("kind") != want_kind:
            continue
        util = item.get("percent")
        if util is None:
            util = item.get("utilization")
        if util is None:
            util = item.get("percent_precise")
        if util is None:
            continue
        return {"utilization": util, "resets_at": item.get("resets_at") or item.get("resetsAt"), "pct": util}
    return None

def pick_scoped(u):
    limits = u.get("limits") if isinstance(u, dict) else None
    if not isinstance(limits, list):
        return []
    shares = {}
    raw_shares = u.get("weekly_scoped_shares")
    if isinstance(raw_shares, list):
        for sh in raw_shares:
            if isinstance(sh, dict) and isinstance(sh.get("limit_index"), int):
                shares[sh["limit_index"]] = sh
    out = []
    for idx, item in enumerate(limits):
        if not isinstance(item, dict):
            continue
        kind = str(item.get("kind") or "")
        scope = item.get("scope") if isinstance(item.get("scope"), dict) else {}
        model = scope.get("model") if isinstance(scope.get("model"), dict) else {}
        if kind != "weekly_scoped" and not model:
            continue
        name = str(model.get("display_name") or model.get("id") or "").strip()
        if not name:
            continue
        util = item.get("percent")
        if util is None:
            util = item.get("utilization")
        if util is None:
            util = item.get("percent_precise")
        if num_or_none(util) is None:
            continue
        slug = re.sub(r"[^a-z0-9_-]+", "-", name.lower()).strip("-") or ("scoped-" + str(idx))
        sh = shares.get(idx) or {}
        out.append({
            "id": slug,
            "name": name,
            "kind": kind or "weekly_scoped",
            "group": str(item.get("group") or "weekly"),
            "utilization": num_or_none(util),
            "pct": num_or_none(util),
            "resets_at": item.get("resets_at") or item.get("resetsAt"),
            "allowancePercentOfWeekly": num_or_none(sh.get("allowance_percent_of_weekly")),
            "usedPercentOfWeekly": num_or_none(sh.get("used_percent_of_weekly")),
        })
    return out

def num_or_none(x):
    if isinstance(x, bool) or x is None:
        return None
    try:
        return float(x)
    except Exception:
        return None

def pick_extra(u):
    v = u.get("extra_usage") if isinstance(u, dict) else None
    if not isinstance(v, dict):
        return None
    util = v.get("utilization")
    if util is None:
        util = v.get("pct")
    enabled = v.get("is_enabled")
    if enabled is None:
        enabled = v.get("isEnabled")
    return {
        "isEnabled": bool(enabled) if enabled is not None else None,
        "monthlyLimit": num_or_none(v.get("monthly_limit") if v.get("monthly_limit") is not None else v.get("monthlyLimit")),
        "usedCredits": num_or_none(v.get("used_credits") if v.get("used_credits") is not None else v.get("usedCredits")),
        "utilization": util,
        "pct": util,
        "resets_at": v.get("resets_at") or v.get("resetsAt"),
    }

def pick_reset_card(u):
    """Parse limit-reset / cedar_ember grants. Never invent counts."""
    if not isinstance(u, dict):
        return {
            "checked": False, "available": False, "count": None,
            "source": "unknown", "note": "用量接口无有效载荷，未核验重置卡",
            "eligible": None, "ineligibleReason": None,
        }
    # Legacy / alternate top-level numeric fields (explicit numbers only)
    for key in ("reset_card_count", "available_reset_cards", "extra_resets", "limit_resets", "reset_cards"):
        if key not in u:
            continue
        raw = u.get(key)
        if isinstance(raw, (int, float)) and not isinstance(raw, bool):
            n = int(raw)
            return {
                "checked": True, "available": n > 0, "count": max(0, n),
                "source": "api", "note": "来自字段 " + key,
                "eligible": True if n > 0 else None, "ineligibleReason": None,
            }
        if isinstance(raw, list):
            n = len(raw)
            return {
                "checked": True, "available": n > 0, "count": n,
                "source": "api", "note": "来自字段 " + key + "（列表长度）",
                "eligible": True if n > 0 else None, "ineligibleReason": None,
            }
    # Official Claude Code surface: cedar_ember (requires ?cedar_ember=1 + claude-cli UA)
    if "cedar_ember" not in u:
        return {
            "checked": False, "available": False, "count": None,
            "source": "unknown",
            "note": "用量响应未含 cedar_ember，未核验重置卡数量",
            "eligible": None, "ineligibleReason": None,
        }
    cedar = u.get("cedar_ember")
    if cedar is None:
        return {
            "checked": True, "available": False, "count": 0,
            "source": "api",
            "note": "cedar_ember 为空：当前账号无可用重置卡额度",
            "eligible": False, "ineligibleReason": None,
        }
    if not isinstance(cedar, dict):
        return {
            "checked": False, "available": False, "count": None,
            "source": "unknown",
            "note": "cedar_ember 字段类型异常，未核验",
            "eligible": None, "ineligibleReason": None,
        }
    eligible = cedar.get("eligible")
    reason = cedar.get("ineligible_reason") or cedar.get("ineligibleReason")
    grants = cedar.get("grants") if isinstance(cedar.get("grants"), list) else []
    usable_left = 0
    total_left = 0
    for g in grants:
        if not isinstance(g, dict):
            continue
        left = g.get("resets_left")
        if left is None:
            left = g.get("resetsLeft")
        try:
            left_n = int(left)
        except Exception:
            left_n = 0
        if left_n < 0:
            left_n = 0
        total_left += left_n
        if g.get("paused") is True:
            continue
        if g.get("usable_now") is False or g.get("usableNow") is False:
            continue
        usable_left += left_n
    note = ""
    if eligible is False:
        note = "API 判定当前表面不可用重置卡" + (("：" + str(reason)) if reason else "")
    elif usable_left > 0:
        note = "可用重置卡 " + str(usable_left) + " 张"
    elif total_left > 0:
        note = "有额度但暂不可用（paused/未到可用时间），合计 resets_left=" + str(total_left)
    else:
        note = "无可用重置卡（0 张）"
    return {
        "checked": True,
        "available": usable_left > 0,
        "count": usable_left,
        "source": "api",
        "note": note,
        "eligible": bool(eligible) if isinstance(eligible, bool) else None,
        "ineligibleReason": str(reason) if reason else None,
    }

u = None
if live:
    try:
        import urllib.request
        # cedar_ember=1 + claude-cli UA required for reset-card grants (surface gate)
        req = urllib.request.Request(
            "https://api.anthropic.com/api/oauth/usage?cedar_ember=1",
            headers={
                "Authorization": "Bearer " + tok,
                "anthropic-beta": "oauth-2025-04-20",
                "anthropic-version": "2023-06-01",
                "User-Agent": "claude-cli/" + ua_ver + " (external, cli)",
                "Accept": "application/json",
            },
        )
        with urllib.request.urlopen(req, timeout=6) as resp:
            u = json.loads(resp.read().decode("utf-8"))
        source = "oauth-live"
    except Exception as e:
        err = str(e)
        code = getattr(e, "code", None)
        try:
            http_status = int(code) if code is not None else None
        except Exception:
            http_status = None
        hdrs = getattr(e, "headers", None)
        if hdrs is not None:
            try:
                ra = hdrs.get("Retry-After") or hdrs.get("retry-after")
                if ra:
                    retry_after_sec = int(float(str(ra).strip()))
            except Exception:
                retry_after_sec = None
        if http_status == 429 or "429" in err:
            if http_status is None:
                http_status = 429
            oauth_note = "额度接口限流 (429)，已改用缓存/会话统计。"
        elif "401" in err or "403" in err or http_status in (401, 403):
            oauth_note = "OAuth 令牌无效或权限不足，已改用本机会话统计（温和降级）。"
        else:
            oauth_note = "额度接口暂不可用，已改用缓存/会话统计。"
        source = "oauth-error"

# Live plan detection: credentials file keeps the plan from login time (stale after upgrade).
if live:
    try:
        import urllib.request as _ur
        preq = _ur.Request(
            "https://api.anthropic.com/api/oauth/profile",
            headers={
                "Authorization": "Bearer " + tok,
                "anthropic-beta": "oauth-2025-04-20",
                "anthropic-version": "2023-06-01",
                "User-Agent": "claude-cli/" + ua_ver + " (external, cli)",
                "Accept": "application/json",
            },
        )
        with _ur.urlopen(preq, timeout=5) as presp:
            prof = json.loads(presp.read().decode("utf-8"))
        org = prof.get("organization") if isinstance(prof.get("organization"), dict) else {}
        acct = prof.get("account") if isinstance(prof.get("account"), dict) else {}
        otype = str(org.get("organization_type") or "").lower()
        rtier = str(org.get("rate_limit_tier") or "")
        live_plan = ""
        if "max" in otype or acct.get("has_claude_max") is True:
            live_plan = "max"
            if "20x" in rtier:
                live_plan = "max 20x"
            elif "5x" in rtier:
                live_plan = "max 5x"
        elif "team" in otype:
            live_plan = "team"
        elif "enterprise" in otype:
            live_plan = "enterprise"
        elif "pro" in otype or acct.get("has_claude_pro") is True:
            live_plan = "pro"
        if live_plan:
            account["subscription"] = live_plan
            account["planSource"] = "oauth-profile"
        if rtier:
            account["tier"] = rtier
    except Exception:
        pass
if not isinstance(u, dict):
    cu = cj.get("cachedUsageUtilization") if isinstance(cj.get("cachedUsageUtilization"), dict) else {}
    if isinstance(cu.get("utilization"), dict):
        u = cu["utilization"]
        if source == "offline":
            source = "cache"
        elif source == "oauth-error":
            source = "cache-fallback"

reset_card = {
    "checked": False, "available": False, "count": None,
    "source": "unknown", "note": "尚未查询重置卡",
    "eligible": None, "ineligibleReason": None,
}
if isinstance(u, dict):
    windows["fiveHour"] = pick(u, "five_hour") or pick_limit_kind(u, "session")
    windows["sevenDay"] = pick(u, "seven_day") or pick_limit_kind(u, "weekly_all")
    windows["sonnet"] = pick(u, "seven_day_sonnet")
    windows["opus"] = pick(u, "seven_day_opus")
    windows["scoped"] = pick_scoped(u)
    windows["extraUsage"] = pick_extra(u)
    reset_card = pick_reset_card(u)

# Token stats from ~/.claude/projects/**/*.jsonl
def empty():
    return {"input":0,"output":0,"cacheRead":0,"cacheCreate":0,"total":0,"turns":0,"models":{}}

five = empty(); today = empty(); seven = empty()
now_ms = int(time.time() * 1000)
five_ago = now_ms - 5 * 3600 * 1000
seven_ago = now_ms - 7 * 24 * 3600 * 1000
day_start = int(datetime.now(timezone.utc).replace(hour=0, minute=0, second=0, microsecond=0).timestamp() * 1000)
root = os.path.join(home, ".claude", "projects")

def acc(b, usage, model):
    if not isinstance(usage, dict):
        return
    inp = int(usage.get("input_tokens") or usage.get("inputTokens") or 0)
    outp = int(usage.get("output_tokens") or usage.get("outputTokens") or 0)
    cr = int(usage.get("cache_read_input_tokens") or usage.get("cacheReadInputTokens") or 0)
    cc = int(usage.get("cache_creation_input_tokens") or usage.get("cacheCreationInputTokens") or 0)
    b["input"] += inp; b["output"] += outp; b["cacheRead"] += cr; b["cacheCreate"] += cc
    b["total"] += inp + outp + cr + cc; b["turns"] += 1
    m = str(model or usage.get("model") or "unknown")
    if m not in b["models"]:
        b["models"][m] = {"input":0,"output":0,"total":0,"turns":0}
    b["models"][m]["input"] += inp; b["models"][m]["output"] += outp
    b["models"][m]["total"] += inp + outp + cr + cc; b["models"][m]["turns"] += 1

skip_remote_jsonl = ${skipRemoteJsonl ? 'True' : 'False'}
scan_budget_s = 3.0
scan_deadline = time.monotonic() + scan_budget_s
scan_hit_budget = False

def scan_over_budget():
    global scan_hit_budget
    if time.monotonic() >= scan_deadline:
        scan_hit_budget = True
        return True
    return False

if (not skip_remote_jsonl) and os.path.isdir(root):
    try:
        for dp, dns, fns in os.walk(root):
            if scan_over_budget():
                break
            dns[:] = [d for d in dns if d != ".ssh" and not d.startswith(".")]
            if ".ssh" in dp.replace("\\\\","/").split("/"):
                continue
            for fn in fns:
                if scan_over_budget():
                    break
                if not fn.endswith(".jsonl"):
                    continue
                p = os.path.join(dp, fn)
                try:
                    st = os.stat(p)
                except Exception:
                    continue
                if (st.st_mtime * 1000) < seven_ago:
                    continue
                if st.st_size > 30 * 1024 * 1024:
                    continue
                try:
                    with open(p, "r", encoding="utf-8", errors="ignore") as f:
                        for line in f:
                            if scan_over_budget():
                                break
                            line = line.strip()
                            if not line:
                                continue
                            try:
                                j = json.loads(line)
                            except Exception:
                                continue
                            msg = j.get("message") if isinstance(j.get("message"), dict) else j
                            usage = None
                            if isinstance(msg, dict):
                                usage = msg.get("usage")
                            if usage is None:
                                usage = j.get("usage")
                            if not isinstance(usage, dict):
                                continue
                            ts = j.get("timestamp") or j.get("ts") or (msg.get("timestamp") if isinstance(msg, dict) else None)
                            ms = 0
                            if isinstance(ts, (int, float)):
                                ms = int(ts if ts > 1e12 else ts * 1000)
                            elif isinstance(ts, str):
                                try:
                                    ms = int(datetime.fromisoformat(ts.replace("Z","+00:00")).timestamp() * 1000)
                                except Exception:
                                    ms = 0
                            if ms <= 0:
                                ms = int(st.st_mtime * 1000)
                            model = (msg.get("model") if isinstance(msg, dict) else None) or j.get("model")
                            if ms >= five_ago:
                                acc(five, usage, model)
                            if ms >= day_start:
                                acc(today, usage, model)
                            if ms >= seven_ago:
                                acc(seven, usage, model)
                except Exception:
                    continue
            if scan_hit_budget:
                break
    except Exception:
        scan_hit_budget = True
if scan_hit_budget:
    budget_note = "远端 jsonl 扫描达到 3.0 秒预算，已返回已读部分。"
    oauth_note = (oauth_note + " " + budget_note) if oauth_note else budget_note

out({
    "ok": True,
    "source": source,
    "oauthNote": oauth_note,
    "account": account,
    "windows": windows,
    "resetCard": reset_card,
    "tokens": {"fiveHour": five, "today": today, "sevenDay": seven},
    "fetchedAt": datetime.now(timezone.utc).isoformat().replace("+00:00","Z"),
    "httpStatus": http_status,
    "retryAfterSec": retry_after_sec,
})
`.trim();
}

function emptyResetCard(note) {
  return {
    checked: false,
    available: false,
    count: null,
    source: 'unknown',
    note: note || '',
    eligible: null,
    ineligibleReason: null,
  };
}

function normalizeResetCard(raw) {
  if (!raw || typeof raw !== 'object') return emptyResetCard('未核验重置卡');
  const checked = raw.checked === true;
  let count = null;
  if (raw.count != null && Number.isFinite(Number(raw.count))) {
    count = Math.max(0, Math.floor(Number(raw.count)));
  } else if (checked) {
    count = 0;
  }
  const available = checked && count != null && count > 0;
  return {
    checked,
    available,
    count: checked ? count : null,
    source: raw.source === 'api' || raw.source === 'browser' ? raw.source : (checked ? 'api' : 'unknown'),
    note: String(raw.note || ''),
    eligible: typeof raw.eligible === 'boolean' ? raw.eligible : null,
    ineligibleReason: raw.ineligibleReason != null ? String(raw.ineligibleReason)
      : (raw.ineligible_reason != null ? String(raw.ineligible_reason) : null),
  };
}

function normalizeScopedItem(v, idx = 0) {
  if (!v || typeof v !== 'object') return null;
  const rawPct = v.utilization != null ? v.utilization : (v.pct != null ? v.pct : v.percent);
  const pct = rawPct != null && typeof rawPct !== 'boolean' && Number.isFinite(Number(rawPct)) ? Number(rawPct) : null;
  if (pct === null) return null;
  const name = String(v.name || v.displayName || v.id || '').trim();
  if (!name) return null;
  const id = String(v.id || name).trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || `scoped-${idx}`;
  const toNum = (x) => (x == null || typeof x === 'boolean' || !Number.isFinite(Number(x)) ? null : Number(x));
  const resets = v.resets_at || v.resetsAt || null;
  return {
    id,
    name,
    kind: String(v.kind || 'weekly_scoped'),
    group: String(v.group || 'weekly'),
    utilization: pct,
    pct,
    resets_at: resets,
    resetInText: resetInText(resets),
    allowancePercentOfWeekly: toNum(v.allowancePercentOfWeekly != null ? v.allowancePercentOfWeekly : v.allowance_percent_of_weekly),
    usedPercentOfWeekly: toNum(v.usedPercentOfWeekly != null ? v.usedPercentOfWeekly : v.used_percent_of_weekly),
  };
}

function enrichWindows(windows) {
  const out = {};
  for (const [k, v] of Object.entries(windows || {})) {
    if (k === 'scoped') {
      out.scoped = Array.isArray(v)
        ? v.map((item, idx) => normalizeScopedItem(item, idx)).filter(Boolean)
        : [];
      continue;
    }
    if (!v || typeof v !== 'object') {
      out[k] = null;
      continue;
    }
    const rawPct = v.utilization != null ? v.utilization : v.pct;
    const pct = rawPct != null && typeof rawPct !== 'boolean' && Number.isFinite(Number(rawPct)) ? Number(rawPct) : null;
    out[k] = {
      utilization: pct,
      pct,
      resets_at: v.resets_at || v.resetsAt || null,
      resetInText: resetInText(v.resets_at || v.resetsAt),
    };
    if (k === 'extraUsage') {
      const toNum = (x) => (x == null || typeof x === 'boolean' || !Number.isFinite(Number(x)) ? null : Number(x));
      out[k].isEnabled = typeof v.isEnabled === 'boolean' ? v.isEnabled
        : (typeof v.is_enabled === 'boolean' ? v.is_enabled : null);
      out[k].monthlyLimit = toNum(v.monthlyLimit != null ? v.monthlyLimit : v.monthly_limit);
      out[k].usedCredits = toNum(v.usedCredits != null ? v.usedCredits : v.used_credits);
    }
  }
  return out;
}

function mergeTokenBuckets(a, b) {
  const r = emptyTokenBucket();
  for (const src of [a, b]) {
    if (!src) continue;
    r.input += Number(src.input) || 0;
    r.output += Number(src.output) || 0;
    r.cacheRead += Number(src.cacheRead) || 0;
    r.cacheCreate += Number(src.cacheCreate) || 0;
    r.total += Number(src.total) || 0;
    r.turns += Number(src.turns) || 0;
    const models = src.models || {};
    for (const [m, v] of Object.entries(models)) {
      if (!r.models[m]) r.models[m] = { input: 0, output: 0, total: 0, turns: 0 };
      r.models[m].input += Number(v.input) || 0;
      r.models[m].output += Number(v.output) || 0;
      r.models[m].total += Number(v.total) || 0;
      r.models[m].turns += Number(v.turns) || 0;
    }
  }
  return r;
}

function usageLastGoodPath() {
  const explicit = String(process.env.CLAUDEBRIDGE_USAGE_LAST_GOOD_FILE || '').trim();
  if (explicit) return path.resolve(explicit);
  const home = String(process.env.CLAUDEBRIDGE_HOME || process.env.TAKT_HOME || '').trim()
    || path.join(os.homedir(), '.takt-ai');
  return path.join(home, 'claude-usage-last-good.json');
}

function sanitizeAccount(acc) {
  const src = acc && typeof acc === 'object' ? acc : {};
  const out = {};
  for (const k of ACCOUNT_PUBLIC_KEYS) {
    if (Object.prototype.hasOwnProperty.call(src, k)) out[k] = src[k];
  }
  return out;
}

function snapshotHasSecret(obj) {
  const s = JSON.stringify(obj == null ? {} : obj);
  return /accessToken|refreshToken|refresh_token|access_token|authorization|Bearer\s|BEGIN [A-Z ]*PRIVATE KEY|mcp-token|id_rsa|password/i.test(s);
}

function atomicWriteJson(file, obj) {
  if (snapshotHasSecret(obj)) {
    const err = new Error('refusing to persist usage snapshot that contains secret material');
    err.code = 'usage_snapshot_secret';
    throw err;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj), { encoding: 'utf8' });
  try {
    fs.renameSync(tmp, file);
  } catch {
    try { fs.rmSync(file, { force: true }); } catch { /* replace */ }
    fs.renameSync(tmp, file);
  }
}

function loadLastGood() {
  if (_lastGood) return _lastGood;
  let raw;
  try { raw = JSON.parse(fs.readFileSync(usageLastGoodPath(), 'utf8')); } catch { return null; }
  if (!raw || typeof raw !== 'object' || snapshotHasSecret(raw)) return null;
  _lastGood = {
    windows: raw.windows && typeof raw.windows === 'object' ? raw.windows : {},
    account: sanitizeAccount(raw.account),
    windowsFetchedAt: String(raw.windowsFetchedAt || raw.fetchedAt || ''),
  };
  return _lastGood;
}

function saveLastGood(windows, account, fetchedAt) {
  const snap = {
    version: 1,
    windowsFetchedAt: fetchedAt || new Date().toISOString(),
    windows: windows && typeof windows === 'object' ? windows : {},
    account: sanitizeAccount(account),
  };
  if (snapshotHasSecret(snap) || !windowsLookValid(snap.windows)) return false;
  _lastGood = snap;
  try { atomicWriteJson(usageLastGoodPath(), snap); } catch { return false; }
  return true;
}

function resetsAtMs(v) {
  const raw = v && (v.resets_at || v.resetsAt);
  if (raw == null || raw === '') return null;
  if (typeof raw === 'number') return raw > 1e12 ? raw : raw * 1000;
  const t = Date.parse(String(raw));
  return Number.isFinite(t) ? t : null;
}

function windowHasPct(v) {
  if (!v || typeof v !== 'object') return false;
  const pct = v.utilization != null ? Number(v.utilization) : (v.pct != null ? Number(v.pct) : NaN);
  return Number.isFinite(pct);
}

function rehydrateWindows(windows, now = Date.now()) {
  const src = enrichWindows(windows || {});
  const out = {};
  let any = false;
  for (const [k, v] of Object.entries(src)) {
    if (k === 'scoped') {
      const kept = (Array.isArray(v) ? v : []).filter((item) => {
        if (!windowHasPct(item)) return false;
        const exp = resetsAtMs(item);
        return exp == null || exp > now;
      }).map((item) => ({
        ...item,
        resetInText: resetInText(item.resets_at || item.resetsAt),
      }));
      out.scoped = kept;
      if (kept.length) any = true;
      continue;
    }
    if (!windowHasPct(v)) {
      out[k] = null;
      continue;
    }
    const exp = resetsAtMs(v);
    if (exp != null && exp <= now) {
      out[k] = null;
      continue;
    }
    out[k] = {
      ...v,
      resetInText: resetInText(v.resets_at || v.resetsAt),
    };
    any = true;
  }
  return { windows: out, any };
}

function windowsLookValid(windows) {
  return rehydrateWindows(windows).any;
}

function resetUsageProbeStateForTests() {
  _refreshGen += 1;
  _refreshInFlight = null;
  _usageInFlight = null;
  _usageCache = { at: 0, value: null, forceAt: 0 };
  _rateLimitUntil = 0;
  _lastGood = null;
}

function staleUsageSnapshot() {
  if (_usageCache.value) {
    const hydrated = rehydrateWindows(_usageCache.value.windows);
    if (hydrated.any) {
      return {
        ..._usageCache.value,
        windows: hydrated.windows,
        cached: true,
        windowsStale: true,
        refreshing: true,
        windowsFetchedAt: _usageCache.value.windowsFetchedAt || _usageCache.value.fetchedAt || null,
        cooldownRemainingSec: 0,
      };
    }
  }
  const snap = loadLastGood();
  if (!snap || !windowsLookValid(snap.windows)) return null;
  const hydrated = rehydrateWindows(snap.windows);
  if (!hydrated.any) return null;
  return {
    ok: true,
    source: 'cache-fallback',
    cached: true,
    fetchedAt: snap.windowsFetchedAt || new Date().toISOString(),
    cooldownRemainingSec: 0,
    oauthNote: '',
    account: sanitizeAccount(snap.account),
    windows: hydrated.windows,
    windowsStale: true,
    refreshing: true,
    windowsFetchedAt: snap.windowsFetchedAt || null,
    resetCard: emptyResetCard('沿用最近一次额度窗口'),
    tokens: {
      fiveHour: emptyTokenBucket(),
      today: emptyTokenBucket(),
      sevenDay: emptyTokenBucket(),
    },
  };
}

function scheduleUsageRefresh(deps) {
  if (_refreshInFlight) return _refreshInFlight;
  if (_usageInFlight) return _usageInFlight;
  const gen = _refreshGen;
  let done;
  const pending = new Promise((resolve) => { done = resolve; });
  _refreshInFlight = pending;
  setImmediate(() => {
    fetchClaudeUsage(deps, { force: false, _background: true, _gen: gen })
      .catch(() => null)
      .finally(() => {
        if (_refreshInFlight === pending) _refreshInFlight = null;
        done();
      });
  });
  return pending;
}

function applyLastGoodWindows(result) {
  const snap = loadLastGood();
  if (!snap) {
    result.windowsStale = false;
    result.windowsFetchedAt = null;
    return result;
  }
  const hydrated = rehydrateWindows(snap.windows);
  result.windows = hydrated.windows;
  result.windowsStale = true;
  result.windowsFetchedAt = snap.windowsFetchedAt || null;
  const cachedAcc = sanitizeAccount(snap.account);
  const cur = sanitizeAccount(result.account);
  if (!cur.subscription && !cur.tier && (cachedAcc.subscription || cachedAcc.tier)) {
    result.account = { ...cur, ...cachedAcc };
  } else if (!result.account) {
    result.account = cachedAcc;
  }
  return result;
}

function degradedSource(source) {
  return source === 'oauth-error' || source === 'local-fallback' || source === 'offline' || source === 'cache-fallback' || source === 'cache';
}

/**
 * @param {object} deps
 * @param {object} deps.vpsWizard
 * @param {() => string} deps.getChatsRoot
 * @param {{ force?: boolean }} [opts]
 */
async function fetchClaudeUsage(deps, opts = {}) {
  const force = !!(opts && opts.force);
  const now = Date.now();

  if (_rateLimitUntil > now) {
    const remain = Math.ceil((_rateLimitUntil - now) / 1000);
    const cachedHydrated = _usageCache.value ? rehydrateWindows(_usageCache.value.windows, now) : null;
    const base = (cachedHydrated && cachedHydrated.any)
      ? { ..._usageCache.value, windows: cachedHydrated.windows }
      : applyLastGoodWindows({
        ok: true,
        source: 'oauth-error',
        fetchedAt: new Date().toISOString(),
        oauthNote: '额度接口限流 (429)，已改用缓存/会话统计。',
        account: null,
        windows: {},
        resetCard: emptyResetCard('额度接口限流，沿用最近一次窗口'),
        tokens: { fiveHour: emptyTokenBucket(), today: emptyTokenBucket(), sevenDay: emptyTokenBucket() },
      });
    return {
      ...base,
      cached: true,
      windowsStale: true,
      cooldownRemainingSec: remain,
      oauthNote: base.oauthNote || `额度接口限流 (429)，冷却中，请 ${remain} 秒后再试。`,
    };
  }

  const effectiveTtlMs = (opts && Number(opts.maxAgeMs) > 0)
    ? Math.min(USAGE_TTL_MS, Number(opts.maxAgeMs))
    : USAGE_TTL_MS;
  if (!force && _usageCache.value && (now - _usageCache.at) < effectiveTtlMs) {
    const hydrated = rehydrateWindows(_usageCache.value.windows, now);
    return {
      ..._usageCache.value,
      windows: hydrated.windows,
      cached: true,
      cooldownRemainingSec: 0,
    };
  }

  if (force && _usageInFlight) {
    return _usageInFlight;
  }

  if (force && _usageCache.forceAt && (now - _usageCache.forceAt) < FORCE_COOLDOWN_MS) {
    const remain = Math.ceil((FORCE_COOLDOWN_MS - (now - _usageCache.forceAt)) / 1000);
    if (_usageCache.value) {
      const hydrated = rehydrateWindows(_usageCache.value.windows, now);
      return {
        ..._usageCache.value,
        windows: hydrated.windows,
        cached: true,
        cooldownRemainingSec: remain,
        oauthNote: (_usageCache.value.oauthNote || '') || `刷新冷却中，请 ${remain} 秒后再试。`,
      };
    }
    return {
      ok: false,
      source: 'cooldown',
      cached: true,
      fetchedAt: new Date().toISOString(),
      cooldownRemainingSec: remain,
      oauthNote: `刷新冷却中，请 ${remain} 秒后再试。`,
      account: null,
      windows: {},
      resetCard: emptyResetCard('刷新冷却中，请稍后再查询重置卡'),
      tokens: { fiveHour: emptyTokenBucket(), today: emptyTokenBucket(), sevenDay: emptyTokenBucket() },
    };
  }

  if (!force && !opts._background && !(opts && opts.awaitRefresh)) {
    const stale = staleUsageSnapshot();
    if (stale) {
      scheduleUsageRefresh(deps);
      return stale;
    }
  }

  if (_usageInFlight) {
    return _usageInFlight;
  }

  // 强制刷新一旦发起立即记录 forceAt，防止并发点击打爆 SSH。
  if (force) {
    _usageCache.forceAt = Date.now();
  }

  const run = (async () => {
    try {
      const vpsWizard = deps.vpsWizard;
      const chatsRoot = typeof deps.getChatsRoot === 'function' ? deps.getChatsRoot() : '';
      const localTokens = await countLocalTokensAsync(chatsRoot);

      let remote = null;
      let oauthNote = '';
      try {
        const wst = vpsWizard.loadState() || {};
        if (!wst.connection || !(wst.fingerprint && wst.fingerprint.confirmed)) {
          throw new Error('尚未完成 VPS SSH 与指纹确认');
        }
        const py = buildRemoteUsagePy({ skipRemoteJsonl: isReadableDir(chatsRoot) });
        const b64 = Buffer.from(py, 'utf8').toString('base64');
        const rem = await vpsWizard.runRemoteScript(
          `python3 -c "import base64;exec(base64.b64decode('${b64}'))"`,
          { timeoutMs: 18000, keepTail: true }
        );
        const text = String((rem && rem.output) || '');
        // 按行精准匹配并取最后一行，避免 motd 尾部花括号污染 JSON 解析。
        const lineRe = /^TAKT_CLAUDE_USAGE:(\{[^\r\n]+\})\s*$/gm;
        let lastJsonLine = null;
        let m;
        while ((m = lineRe.exec(text)) !== null) {
          lastJsonLine = m[1];
        }
        if (lastJsonLine) {
          try { remote = JSON.parse(lastJsonLine); } catch { remote = null; }
        }
        if (!remote) {
          oauthNote = 'VPS 探测未返回额度数据，已使用本机归档会话统计。';
        }
        if (rem && (rem.timedOut || Number(rem.exitCode) === 124)) {
          const tip = '远端额度探测超时。';
          oauthNote = oauthNote ? (String(oauthNote).includes('超时') ? oauthNote : `${oauthNote} ${tip}`) : tip;
        }
      } catch (e) {
        oauthNote = '无法连接 VPS 查询额度：' + (e && e.message ? e.message : String(e));
      }

      const windows = enrichWindows((remote && remote.windows) || {});
      const remoteTokens = (remote && remote.tokens) || {};
      // Prefer VPS project stats; if empty, fall back / merge with local chatsDir
      const pickTok = (key) => {
        const r = remoteTokens[key];
        const l = localTokens[key];
        if (r && Number(r.total) > 0) return r;
        if (l && Number(l.total) > 0) return mergeTokenBuckets(r, l);
        return r || l || emptyTokenBucket();
      };

      const resetCard = normalizeResetCard(
        (remote && remote.resetCard)
          || (oauthNote
            ? emptyResetCard('无法经 VPS 核验重置卡：' + oauthNote)
            : emptyResetCard('尚未核验重置卡'))
      );

      const result = {
        ok: true,
        source: (remote && remote.source) || (oauthNote ? 'local-fallback' : 'offline'),
        cached: false,
        fetchedAt: (remote && remote.fetchedAt) || new Date().toISOString(),
        cooldownRemainingSec: 0,
        oauthNote: (remote && remote.oauthNote) || oauthNote || '',
        account: sanitizeAccount((remote && remote.account) || {
          loggedIn: false,
          authType: 'unknown',
          subscription: null,
          tier: null,
          maskedEmail: null,
          tokenValid: false,
          tokenExpiresAt: null,
        }),
        windows,
        windowsStale: false,
        windowsFetchedAt: null,
        resetCard,
        tokens: {
          fiveHour: pickTok('fiveHour'),
          today: pickTok('today'),
          sevenDay: pickTok('sevenDay'),
        },
      };

      const accept = opts._gen == null || opts._gen === _refreshGen;
      const freshWindows = windowsLookValid(result.windows);
      if (accept && freshWindows && !degradedSource(result.source)) {
        result.windowsFetchedAt = result.fetchedAt;
        saveLastGood(result.windows, result.account, result.fetchedAt);
        _rateLimitUntil = 0;
      } else if (!freshWindows) {
        applyLastGoodWindows(result);
      } else if (result.source === 'cache-fallback' || result.source === 'cache') {
        // 缓存兜底不得覆盖 claude-usage-last-good.json，且须标记为过期窗口。
        result.windowsStale = true;
        const snap = loadLastGood();
        result.windowsFetchedAt = (snap && snap.windowsFetchedAt) || result.fetchedAt;
      } else if (accept) {
        result.windowsFetchedAt = result.fetchedAt;
        saveLastGood(result.windows, result.account, result.fetchedAt);
      }

      const httpStatus = Number(remote && (remote.httpStatus != null ? remote.httpStatus : remote.http_status));
      const noted429 = /429/.test(String(result.oauthNote || ''));
      if (accept && (httpStatus === 429 || noted429)) {
        let sec = Number(remote && (remote.retryAfterSec != null ? remote.retryAfterSec : remote.retry_after_sec));
        if (!Number.isFinite(sec) || sec <= 0) sec = RATE_LIMIT_DEFAULT_SEC;
        sec = Math.min(3600, Math.max(1, Math.floor(sec)));
        _rateLimitUntil = Date.now() + sec * 1000;
        result.cooldownRemainingSec = sec;
        if (!freshWindows) result.windowsStale = true;
      }

      if (accept) {
        _usageCache = {
          at: Date.now(),
          value: { ...result, cached: false, refreshing: false },
          // Always stamp forceAt so the first successful fetch also starts the force cooldown
          forceAt: Date.now(),
        };
        if (freshWindows && !degradedSource(result.source)) {
          emitUsageRefreshed(result);
        }
      }
      return result;
    } finally {
      if (_usageInFlight === run) _usageInFlight = null;
    }
  })();

  _usageInFlight = run;
  return run;
}

/**
 * Force a VPS-side usage probe and return only the resetCard gate structure.
 * Never invents counts; never dials Anthropic from the Windows host.
 */
async function checkResetCards(deps, opts = {}) {
  const usage = await fetchClaudeUsage(deps, { force: !!(opts && opts.force !== false) });
  const resetCard = normalizeResetCard(usage && usage.resetCard);
  return {
    ok: true,
    resetCard,
    fetchedAt: (usage && usage.fetchedAt) || new Date().toISOString(),
    source: (usage && usage.source) || 'unknown',
    oauthNote: (usage && usage.oauthNote) || '',
  };
}

module.exports = {
  USAGE_TTL_MS,
  FORCE_COOLDOWN_MS,
  onUsageRefreshed,
  getCachedUsage,
  peekCachedUsage,
  fetchClaudeUsage,
  checkResetCards,
  emptyResetCard,
  normalizeResetCard,
  maskEmail,
  resetInText,
  countLocalTokens,
  countLocalTokensAsync,
  buildRemoteUsagePy,
  isReadableDir,
  usageLastGoodPath,
  sanitizeAccount,
  rehydrateWindows,
  saveLastGood,
  resetUsageProbeStateForTests,
  RATE_LIMIT_DEFAULT_SEC,
};
