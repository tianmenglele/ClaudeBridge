'use strict';
/**
 * Optional VPS desktop / line helpers for TAKT wizard.
 * Original MIT code. Inspired by Claude-Guardian VPS docs (noVNC loopback-only,
 * temporary BBR, C-tier firewall preview) — does not vendor GPL scripts.
 */

function buildNovncInstallScript() {
  return `
set -euo pipefail
CANCEL="$HOME/.takt/wizard-cancel"
if [ -f "$CANCEL" ]; then echo CANCELLED; exit 75; fi
TAKT="$HOME/.takt/novnc"
BIN="$HOME/.takt/bin"
mkdir -p "$TAKT" "$BIN"
chmod 700 "$HOME/.takt" 2>/dev/null || true
sudo -n apt-get update -y
sudo -n apt-get install -y xvfb x11vnc novnc websockify openbox
cat > "$TAKT/start.sh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
# Loopback only — never bind 0.0.0.0. Access via: ssh -L 6080:127.0.0.1:6080 …
DIR="$HOME/.takt/novnc"
mkdir -p "$DIR"
export DISPLAY=:99
if ! pgrep -f 'Xvfb :99' >/dev/null 2>&1; then
  Xvfb :99 -screen 0 1280x720x24 >/dev/null 2>&1 &
  sleep 0.5
fi
if ! pgrep -f 'openbox' >/dev/null 2>&1; then
  openbox >/dev/null 2>&1 &
fi
if ! pgrep -f 'x11vnc.*5901' >/dev/null 2>&1; then
  x11vnc -display :99 -localhost -rfbport 5901 -forever -shared -nopw -quiet >/dev/null 2>&1 &
fi
if ! pgrep -f 'websockify.*6080' >/dev/null 2>&1; then
  if [ -d /usr/share/novnc ]; then
    websockify --web=/usr/share/novnc 127.0.0.1:6080 127.0.0.1:5901 >/dev/null 2>&1 &
  else
    websockify 127.0.0.1:6080 127.0.0.1:5901 >/dev/null 2>&1 &
  fi
fi
echo NOVNC_STARTED listen=127.0.0.1:6080
echo "本机转发: ssh -N -L 127.0.0.1:6080:127.0.0.1:6080 USER@HOST"
echo "浏览器打开: http://127.0.0.1:6080/vnc.html"
EOF
cat > "$TAKT/stop.sh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
pkill -f 'websockify.*6080' 2>/dev/null || true
pkill -f 'x11vnc.*5901' 2>/dev/null || true
pkill -f 'openbox' 2>/dev/null || true
pkill -f 'Xvfb :99' 2>/dev/null || true
echo NOVNC_STOPPED
EOF
chmod 700 "$TAKT/start.sh" "$TAKT/stop.sh"
ln -sfn "$TAKT/start.sh" "$BIN/takt-novnc-start"
ln -sfn "$TAKT/stop.sh" "$BIN/takt-novnc-stop"
# Probe binaries exist; do not leave desktop running after install
command -v Xvfb >/dev/null
command -v x11vnc >/dev/null
command -v websockify >/dev/null
echo NOVNC_INSTALL_OK
`.trim();
}

function buildBbrTempScript() {
  return `
set -euo pipefail
CANCEL="$HOME/.takt/wizard-cancel"
if [ -f "$CANCEL" ]; then echo CANCELLED; exit 75; fi
TAKT="$HOME/.takt"
mkdir -p "$TAKT"
ORIG=$(sysctl -n net.ipv4.tcp_congestion_control 2>/dev/null || echo unknown)
echo "$ORIG" > "$TAKT/bbr-original.txt"
if [ "$ORIG" = "bbr" ]; then echo BBR_ALREADY_OK; exit 0; fi
sudo -n modprobe tcp_bbr 2>/dev/null || true
AVAIL=$(sysctl -n net.ipv4.tcp_available_congestion_control 2>/dev/null || true)
if ! echo " $AVAIL " | grep -q ' bbr '; then
  echo BBR_UNAVAILABLE avail="$AVAIL"
  exit 1
fi
sudo -n sysctl -w net.ipv4.tcp_congestion_control=bbr
NOW=$(sysctl -n net.ipv4.tcp_congestion_control)
echo BBR_TEMP_OK from=$ORIG to=$NOW
echo "rollback: sudo sysctl -w net.ipv4.tcp_congestion_control=$ORIG"
`.trim();
}

function buildFirewallPreview({ adminNet, sshPort = 22 } = {}) {
  const net = String(adminNet || '').trim();
  const port = Number(sshPort) || 22;
  const errors = [];
  if (!net) errors.push('请填写管理来源 ADMIN_NET（例如你的公网 IP/32，或 Tailscale 网段 100.64.0.0/10）');
  if (!/^(\d{1,3}\.){3}\d{1,3}(\/\d{1,2})?$/.test(net) && !/^100\.\d{1,3}\.\d{1,3}\.\d{1,3}\/\d{1,2}$/.test(net) && net !== '100.64.0.0/10') {
    // allow common CIDR forms; soft-check only
    if (net && !/^[0-9a-fA-F:.]+\/\d{1,3}$/.test(net) && !/^(\d{1,3}\.){3}\d{1,3}\/\d{1,2}$/.test(net)) {
      errors.push('ADMIN_NET 格式看起来不像 CIDR（示例：203.0.113.7/32）');
    }
  }
  if (port < 1 || port > 65535) errors.push('SSH 端口无效');

  const lines = [
    '# TAKT 防火墙预演（不会自动执行）',
    `# ADMIN_NET=${net || '<未填>'}  SSH_PORT=${port}`,
    '# 目标：入站默认拒绝；仅放行回环、已建立连接、来自 ADMIN_NET 的 SSH',
    '# 前置：云控制台救援入口 + 快照 + 第二个 SSH 会话；180 秒内需人工 confirm',
    '',
    '# 示例（ufw，仅预演）：',
    'sudo ufw default deny incoming',
    'sudo ufw default allow outgoing',
    'sudo ufw allow from <ADMIN_NET> to any port <SSH_PORT> proto tcp',
    'sudo ufw allow from <ADMIN_NET> to any port <SSH_PORT> proto tcp comment takt-admin-ssh',
    '# 然后在另一会话确认；本工具不会替你执行 ufw enable',
    '',
    '# 回滚思路：云控制台登录后 ufw disable，或恢复快照',
  ].map((l) => l.replace('<ADMIN_NET>', net || 'ADMIN_NET').replace(/<SSH_PORT>/g, String(port)));

  return {
    ok: errors.length === 0,
    errors,
    adminNet: net || null,
    sshPort: port,
    riskTier: 'C',
    autoExecute: false,
    preview: lines.join('\n'),
    note: 'C 档锁死风险：本向导只生成预演文本，绝不自动启用防火墙或改 sshd。',
  };
}

const TAKT_REMOTE_CLOUDCLI_PORT = 3101;
const TAKT_REMOTE_CLOUDCLI_PORT_MAX = 3115;

function buildSshForwardHint(connection = {}, opts = {}) {
  const user = connection.user || 'USER';
  const host = connection.host || 'HOST';
  const port = Number(connection.port) || 22;
  const localPort = Number(opts.localPort) || 3001;
  const remotePort = Number(opts.remotePort) || TAKT_REMOTE_CLOUDCLI_PORT;
  const portArg = port === 22 ? '' : ` -p ${port}`;
  return {
    novncForward: `ssh -N -L 127.0.0.1:6080:127.0.0.1:6080${portArg} ${user}@${host}`,
    novncUrl: 'http://127.0.0.1:6080/vnc.html',
    startRemote: 'export PATH="$HOME/.takt/bin:$PATH"; takt-novnc-start',
    stopRemote: 'takt-novnc-stop',
    cloudcliForward: `ssh -N -L 127.0.0.1:${localPort}:127.0.0.1:${remotePort}${portArg} ${user}@${host}`,
    cloudcliUrl: `http://127.0.0.1:${localPort}/`,
    cloudcliLocalPort: localPort,
    cloudcliRemotePort: remotePort,
    cloudcliPortPolicy: `本机优先绑定空闲的 127.0.0.1:3001；若 3001 已被占用则自动改绑空闲回环端口，统一转发到远端云桥台用户隔离守护端口 127.0.0.1:${remotePort}（不撞占其它用户的 3001）。`,
    cloudcliStartRemote: 'export PATH="$HOME/.takt/bin:$PATH"; takt-cloudcli-start',
    cloudcliStopRemote: 'takt-cloudcli-stop',
  };
}

function unixScript(text) {
  return String(text || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim() + '\n';
}

/** Bash sourced by start/onboarding/projects-sync. Locks the SSH work user's HOME, PATH, Claude CLI, loopback port, and auth.db. */
function buildCloudCliEnvSh() {
  return unixScript(`
# Sourced by takt-cloudcli-start / apply-onboarding / projects-sync. Locks the login user's environment.
_u="$(id -un 2>/dev/null || echo "\${USER:-user}")"
_h=""
if command -v getent >/dev/null 2>&1; then
  _h="$(getent passwd "$_u" 2>/dev/null | awk -F: '{print $6}' || true)"
fi
if [ -z "$_h" ] && [ -n "\${HOME:-}" ]; then
  _h="$HOME"
fi
if [ -z "$_h" ]; then
  echo CLOUDCLI_NO_HOME
  return 1 2>/dev/null || exit 1
fi
export HOME="$_h"
export USER="$_u"
export LOGNAME="$_u"
export TAKT_WORK_USER="$_u"
cd "$HOME" || true

_here="\${TAKT_CLOUDCLI_DIR:-$HOME/.takt/cloudcli}"
mkdir -p "$_here" "$HOME/.cloudcli" "$HOME/.takt/bin"

ORIG_PATH="\${PATH:-/usr/local/bin:/usr/bin:/bin}"
NODE_BIN=""
for n in \\
  "$HOME/.takt/tools/node/bin/node" \\
  "$(PATH="$ORIG_PATH:$HOME/.local/bin:/usr/local/bin:/usr/bin" command -v node 2>/dev/null || true)" \\
  "/usr/local/bin/node" \\
  "/usr/bin/node"
do
  if [ -n "$n" ] && [ -x "$n" ]; then
    case "$n" in
      /mnt/c/*|/c/Users/*) continue ;;
    esac
    NODE_BIN="$n"
    break
  fi
done

CLAUDE_BIN=""
for c in \\
  "$HOME/.local/bin/claude" \\
  "$(PATH="$ORIG_PATH:$HOME/.local/bin:/usr/local/bin" command -v claude 2>/dev/null || true)" \\
  "/usr/local/bin/claude" \\
  "/usr/bin/claude"
do
  if [ -n "$c" ] && [ -x "$c" ]; then
    case "$c" in
      /mnt/c/*|/c/Users/*) continue ;;
    esac
    CLAUDE_BIN="$c"
    break
  fi
done
if [ -z "$CLAUDE_BIN" ]; then
  CLAUDE_BIN="$(find "$HOME" -maxdepth 5 \\( -path '*/node_modules/*' -o -path '*/.git/*' \\) -prune -o -type f -name claude -perm -u+x -print 2>/dev/null | head -n 1 || true)"
fi
if [ -n "$CLAUDE_BIN" ]; then
  export CLAUDE_CLI_PATH="$CLAUDE_BIN"
  export TAKT_CLAUDE_CLI_RESOLVED=1
else
  export CLAUDE_CLI_PATH="claude"
  export TAKT_CLAUDE_CLI_RESOLVED=0
fi

# Pair runtime Node with matching native addon ABI; never mix Node vs better-sqlite3 across trees.
export CLOUDCLI_RUNTIME_KIND="missing"
export CLOUDCLI_NODE_BIN=""
export CLOUDCLI_SERVER_ENTRY=""
export CLOUDCLI_CLI_BIN=""

_takt_entry="$_here/node_modules/@cloudcli-ai/cloudcli/dist-server/server/index.js"
_safe_node="/opt/safe-code/node/bin/node"
_safe_entry="/opt/safe-code/cloudcli/node_modules/@cloudcli-ai/cloudcli/dist-server/server/index.js"
_global_cli="$(PATH="$ORIG_PATH:$HOME/.local/bin:$HOME/.npm-global/bin:/usr/local/bin" command -v cloudcli 2>/dev/null || true)"

if [ -r "$_takt_entry" ] && [ -n "$NODE_BIN" ]; then
  export CLOUDCLI_RUNTIME_KIND="takt-local"
  export CLOUDCLI_NODE_BIN="$NODE_BIN"
  export CLOUDCLI_SERVER_ENTRY="$_takt_entry"
elif [ -x "$_safe_node" ] && [ -r "$_safe_entry" ]; then
  export CLOUDCLI_RUNTIME_KIND="paired-safecode"
  export CLOUDCLI_NODE_BIN="$_safe_node"
  export CLOUDCLI_SERVER_ENTRY="$_safe_entry"
elif [ -n "$_global_cli" ] && [ -x "$_global_cli" ]; then
  export CLOUDCLI_RUNTIME_KIND="global-cli"
  export CLOUDCLI_CLI_BIN="$_global_cli"
fi

_parts=("$HOME/.local/bin" "$HOME/.takt/bin" "$HOME/.npm-global/bin")
if [ -n "$CLOUDCLI_NODE_BIN" ]; then
  _parts+=("$(dirname "$CLOUDCLI_NODE_BIN")")
elif [ -n "$NODE_BIN" ]; then
  _parts+=("$(dirname "$NODE_BIN")")
fi
if [ "\${TAKT_CLAUDE_CLI_RESOLVED}" = "1" ]; then
  _parts+=("$(dirname "$CLAUDE_BIN")")
fi
_parts+=("/usr/local/sbin" "/usr/local/bin" "/usr/sbin" "/usr/bin" "/sbin" "/bin")
_path=""
for p in "\${_parts[@]}"; do
  [ -n "$p" ] || continue
  case ":$_path:" in
    *":$p:"*) ;;
    *) _path="\${_path:+$_path:}$p" ;;
  esac
done
export PATH="$_path"

_port="${TAKT_REMOTE_CLOUDCLI_PORT}"
PORTF="$_here/port.txt"
if [ -f "$PORTF" ]; then
  _p="$(head -n 1 "$PORTF" | tr -cd '0-9' || true)"
  if [ -n "$_p" ] && [ "$_p" -ge ${TAKT_REMOTE_CLOUDCLI_PORT} ] 2>/dev/null && [ "$_p" -le ${TAKT_REMOTE_CLOUDCLI_PORT_MAX} ] 2>/dev/null; then
    _port="$_p"
  fi
fi
export TAKT_REMOTE_PORT="$_port"
export HOST="127.0.0.1"
export SERVER_PORT="$_port"
export PORT="$_port"
export CLOUDCLI_HOST="127.0.0.1"
export CLOUDCLI_PORT="$_port"
export NODE_ENV="production"
export MCP_TIMEOUT="\${MCP_TIMEOUT:-60000}"

PIN="$_here/database-path.txt"
DB=""
if [ -f "$PIN" ]; then
  _pin="$(head -n 1 "$PIN" | tr -d '\\r' || true)"
  if [ -n "$_pin" ] && [ -f "$_pin" ]; then
    DB="$_pin"
  fi
fi
if [ -z "$DB" ]; then
  for c in "$HOME/.cloudcli/auth.db" "$_here/auth.db" "$_here/data/auth.db" "$HOME/.cloudcli/data/auth.db"; do
    if [ -f "$c" ]; then DB="$c"; break; fi
  done
fi
if [ -z "$DB" ]; then
  _found="$(find "$HOME/.cloudcli" "$HOME/.takt" -maxdepth 4 -type f -name 'auth.db' 2>/dev/null | head -n 1 || true)"
  if [ -n "$_found" ]; then DB="$_found"; else DB="$HOME/.cloudcli/auth.db"; fi
fi
printf '%s\\n' "$DB" > "$PIN"
export DATABASE_PATH="$DB"
`);
}

function buildCloudCliOnboardingPython() {
  return unixScript(`
#!/usr/bin/env python3
# Idempotent CloudCLI & Claude onboarding skip. Never prints credential or password material.
import datetime
import json
import os
import sqlite3
import subprocess
import sys
from pathlib import Path

def emit(report):
    sys.stdout.write("CLOUD_ONBOARDING_JSON " + json.dumps(report, ensure_ascii=False, separators=(",", ":")) + "\\n")
    sys.stdout.flush()

home = Path(os.environ.get("HOME") or os.path.expanduser("~"))
user = os.environ.get("TAKT_WORK_USER") or os.environ.get("USER") or "user"
user = "".join(ch for ch in user if ch.isalnum() or ch in "._-")[:64] or "user"
email = user + "@takt.invalid"
db_path = os.environ.get("DATABASE_PATH") or ""
claude_cli = os.environ.get("CLAUDE_CLI_PATH") or "claude"

claude_version = ""
try:
    vp = subprocess.run([claude_cli, "--version"], capture_output=True, text=True, timeout=5)
    if vp.returncode == 0:
        claude_version = (vp.stdout or "").strip().splitlines()[0][:80]
except Exception:
    pass

report = {
    "ok": True,
    "user": user,
    "home": str(home),
    "databasePath": db_path,
    "claudeCliPath": claude_cli,
    "claudeVersion": claude_version,
    "claudeTheme": "",
    "host": os.environ.get("HOST") or "",
    "serverPort": os.environ.get("SERVER_PORT") or "",
    "gitNameFilled": False,
    "gitEmailFilled": False,
    "git": "ok",
    "backup": "skipped",
    "usersCount": 0,
    "usersUpdated": 0,
    "trigger": "skipped",
    "schemaOk": False,
    "claudeCredentials": False,
    "claudeJson": "skipped",
}

def git_get(key):
    proc = subprocess.run(["git", "config", "--global", key], capture_output=True, text=True)
    return (proc.stdout or "").strip()

def git_set(key, value):
    subprocess.run(["git", "config", "--global", key, value], check=False)

try:
    name = git_get("user.name")
    mail = git_get("user.email")
    if not name:
        git_set("user.name", user)
        report["gitNameFilled"] = True
    if not mail:
        git_set("user.email", email)
        report["gitEmailFilled"] = True
except FileNotFoundError:
    report["git"] = "missing"
except Exception as exc:
    report["git"] = "error"
    report["gitError"] = str(exc)[:180]

def json_has_login(obj):
    if not isinstance(obj, dict):
        return False
    oauth = obj.get("oauthAccount")
    if isinstance(oauth, dict) and (oauth.get("accountUuid") or oauth.get("emailAddress") or oauth.get("email")):
        return True
    if obj.get("primaryApiKey"):
        return True
    nested = obj.get("claudeAiOauth")
    if isinstance(nested, dict) and (nested.get("accessToken") or nested.get("refreshToken")):
        return True
    if obj.get("hasCompletedOnboarding") is True:
        return True
    return False

claude_dir = home / ".claude"
has_cred = False
if claude_dir.is_dir():
    for name in (".credentials.json", "credentials.json", ".credentials", "credentials"):
        path = claude_dir / name
        try:
            if path.is_file() and path.stat().st_size > 0:
                has_cred = True
                break
        except OSError:
            continue
    if not has_cred:
        try:
            for path in claude_dir.iterdir():
                if path.is_file() and "credential" in path.name.lower() and path.stat().st_size > 0:
                    has_cred = True
                    break
        except OSError:
            pass
claude_json = home / ".claude.json"
loaded = None
if claude_json.exists():
    try:
        loaded = json.loads(claude_json.read_text(encoding="utf-8"))
    except Exception:
        loaded = None
if not has_cred and json_has_login(loaded):
    has_cred = True
report["claudeCredentials"] = has_cred
if has_cred or isinstance(loaded, dict):
    data = loaded if isinstance(loaded, dict) else ({} if loaded is None and not claude_json.exists() else None)
    invalid = claude_json.exists() and not isinstance(loaded, dict)
    if invalid or not isinstance(data, dict):
        report["claudeJson"] = "invalid-json-left-untouched"
    else:
        changed = False
        if data.get("hasCompletedOnboarding") is not True:
            data["hasCompletedOnboarding"] = True
            changed = True
        theme = data.get("theme")
        if "theme" not in data or theme is None or (isinstance(theme, str) and theme.strip() == ""):
            data["theme"] = "dark"
            changed = True
        report["claudeTheme"] = str(data.get("theme") or "")
        if changed:
            tmp = claude_json.with_name(".claude.json.takt-tmp")
            tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\\n", encoding="utf-8")
            os.replace(tmp, claude_json)
            report["claudeJson"] = "patched"
        else:
            report["claudeJson"] = "already-complete"
else:
    report["claudeJson"] = "no-credentials-skip"

required = {"id", "username", "is_active", "git_name", "git_email", "has_completed_onboarding"}
secret_bits = ("password", "hash", "token", "secret", "credential")
dbfile = Path(db_path) if db_path else None
if not dbfile or not dbfile.is_file():
    report["backup"] = "no-db"
    report["trigger"] = "no-db"
    report["note"] = "auth.db not created yet"
    emit(report)
    sys.exit(0)

try:
    con = sqlite3.connect(str(dbfile), timeout=12)
    con.row_factory = sqlite3.Row
    tables = {row[0] for row in con.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    if "users" not in tables:
        report["schemaOk"] = False
        report["backup"] = "no-users"
        report["trigger"] = "no-users"
        report["note"] = "users table missing"
        con.close()
        emit(report)
        sys.exit(2)
    cols = [row[1] for row in con.execute("PRAGMA table_info(users)")]
    colset = set(cols)
    if not required.issubset(colset):
        report["schemaOk"] = False
        report["missingColumns"] = sorted(required - colset)
        report["backup"] = "schema-mismatch"
        report["trigger"] = "schema-mismatch"
        report["note"] = "users schema missing required columns"
        con.close()
        emit(report)
        sys.exit(2)
    report["schemaOk"] = True
    backup_path = home / ".takt" / "cloudcli" / "onboarding-before-takt.json"
    backup_path.parent.mkdir(parents=True, exist_ok=True)
    if not backup_path.exists():
        safe_cols = [c for c in (
            "id", "username", "created_at", "last_login", "is_active",
            "git_name", "git_email", "has_completed_onboarding",
        ) if c in colset]
        for col in cols:
            low = col.lower()
            if col not in safe_cols and not any(bit in low for bit in secret_bits):
                safe_cols.append(col)
        quoted = ", ".join('"' + c.replace('"', "") + '"' for c in safe_cols)
        rows = [dict(row) for row in con.execute("SELECT " + quoted + " FROM users")]
        payload = {
            "createdAt": datetime.datetime.utcnow().strftime("%Y-%m-%dT%H:%M:%SZ"),
            "databasePath": str(dbfile),
            "columns": safe_cols,
            "users": rows,
            "note": "password hashes and tokens are omitted",
        }
        tmp_backup = backup_path.with_suffix(".json.takt-tmp")
        tmp_backup.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\\n", encoding="utf-8")
        os.replace(tmp_backup, backup_path)
        report["backup"] = "created"
    else:
        report["backup"] = "exists"
    cur = con.execute(
        """
        UPDATE users
        SET git_name = CASE WHEN git_name IS NULL OR trim(git_name) = '' THEN ? ELSE git_name END,
            git_email = CASE WHEN git_email IS NULL OR trim(git_email) = '' THEN ? ELSE git_email END,
            has_completed_onboarding = 1
        WHERE is_active = 1
          AND (
            has_completed_onboarding IS NULL OR has_completed_onboarding = 0
            OR git_name IS NULL OR trim(git_name) = ''
            OR git_email IS NULL OR trim(git_email) = ''
          )
        """,
        (user, email),
    )
    report["usersUpdated"] = int(cur.rowcount if cur.rowcount is not None else 0)
    report["usersCount"] = int(con.execute("SELECT COUNT(*) FROM users WHERE is_active = 1").fetchone()[0])
    con.execute("DROP TRIGGER IF EXISTS takt_cloudcli_onboarding")
    su = user.replace("'", "''")
    se = email.replace("'", "''")
    con.execute(
        "CREATE TRIGGER takt_cloudcli_onboarding "
        "AFTER INSERT ON users "
        "WHEN NEW.is_active = 1 "
        "BEGIN "
        "UPDATE users SET "
        "git_name = CASE WHEN NEW.git_name IS NULL OR trim(NEW.git_name) = '' THEN '" + su + "' ELSE NEW.git_name END, "
        "git_email = CASE WHEN NEW.git_email IS NULL OR trim(NEW.git_email) = '' THEN '" + se + "' ELSE NEW.git_email END, "
        "has_completed_onboarding = 1 "
        "WHERE id = NEW.id; "
        "END"
    )
    con.commit()
    report["trigger"] = "created"
    con.close()
except Exception as exc:
    report["ok"] = False
    report["error"] = str(exc)[:240]
    emit(report)
    sys.exit(1)

emit(report)
`);
}

function buildCloudCliProjectsSyncPython() {
  return unixScript(`
#!/usr/bin/env python3
# Idempotent registration of TAKT multi-project directories into CloudCLI auth.db projects table
# and Claude .claude/settings.local.json additionalDirectories so any dialog accesses subDirs.
import json
import os
import sqlite3
import sys
import uuid
from pathlib import Path

def emit(report):
    sys.stdout.write("CLOUD_PROJECTS_JSON " + json.dumps(report, ensure_ascii=False, separators=(",", ":")) + "\\n")
    sys.stdout.flush()

def sync_claude_sub_dirs(proj_path, sub_dirs):
    root = Path(proj_path)
    extra_dir = root / "_extra_dirs"
    clean_subs = []
    seen = set()
    for raw in (sub_dirs or []):
        sp = str(raw or "").strip().rstrip("/")
        if not sp or not sp.startswith("/") or sp == proj_path or sp in seen:
            continue
        seen.add(sp)
        clean_subs.append(sp)
    if clean_subs:
        try:
            extra_dir.mkdir(parents=True, exist_ok=True)
            used = set()
            for sp in clean_subs:
                target = Path(sp)
                if sp == home_str or sp.startswith(home_str + "/"):
                    try:
                        target.mkdir(parents=True, exist_ok=True)
                    except OSError:
                        pass
                base = target.name or "sub"
                alias = base
                idx = 2
                while alias in used:
                    alias = f"{base}_{idx}"
                    idx += 1
                used.add(alias)
                link_p = extra_dir / alias
                try:
                    if link_p.is_symlink() or not link_p.exists():
                        if link_p.is_symlink():
                            cur_t = os.readlink(link_p)
                            if cur_t != sp:
                                link_p.unlink()
                                os.symlink(sp, link_p)
                        else:
                            os.symlink(sp, link_p)
                except OSError:
                    pass
        except OSError:
            pass
    claude_dir = root / ".claude"
    cfg_file = claude_dir / "settings.local.json"
    data = {}
    if cfg_file.is_file():
        try:
            loaded = json.loads(cfg_file.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                data = loaded
        except Exception:
            return
    perms = data.get("permissions")
    if not isinstance(perms, dict):
        perms = {}
    if clean_subs:
        perms["additionalDirectories"] = clean_subs
        data["permissions"] = perms
    elif isinstance(perms, dict) and "additionalDirectories" in perms:
        perms.pop("additionalDirectories", None)
        data["permissions"] = perms
    if clean_subs or cfg_file.is_file():
        try:
            claude_dir.mkdir(parents=True, exist_ok=True)
            tmp = cfg_file.with_name("settings.local.json.takt-tmp")
            tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\\n", encoding="utf-8")
            os.replace(tmp, cfg_file)
        except OSError:
            pass

home = Path(os.environ.get("HOME") or os.path.expanduser("~"))
home_str = str(home.resolve()).rstrip("/")
takt_dir = Path(os.environ.get("TAKT_CLOUDCLI_DIR") or str(home / ".takt" / "cloudcli"))
desired_file = takt_dir / "desired-projects.json"
db_path = os.environ.get("DATABASE_PATH") or str(home / ".cloudcli" / "auth.db")

projects = []
if desired_file.is_file():
    try:
        raw = json.loads(desired_file.read_text(encoding="utf-8"))
        if isinstance(raw, list):
            for item in raw:
                if not isinstance(item, dict):
                    continue
                p = str(item.get("path") or "").strip()
                if not p or not p.startswith("/"):
                    continue
                p_clean = p.rstrip("/") or "/"
                name = str(item.get("name") or "").strip() or Path(p_clean).name or p_clean
                subs = item.get("subDirs") if isinstance(item.get("subDirs"), list) else []
                projects.append({"path": p_clean, "name": name, "subDirs": subs})
    except Exception:
        projects = []

if not projects:
    default_work = str((home / "work").resolve())
    projects = [{"path": default_work, "name": "默认项目", "subDirs": []}]

seen = set()
deduped = []
for item in projects:
    p = item["path"]
    if p in seen:
        continue
    seen.add(p)
    if p == home_str or p.startswith(home_str + "/"):
        try:
            os.makedirs(p, exist_ok=True)
        except OSError:
            pass
    sync_claude_sub_dirs(p, item.get("subDirs") or [])
    deduped.append(item)

dbfile = Path(db_path)
if not dbfile.is_file():
    emit({"ok": True, "ready": False, "changed": False, "synced": 0, "activeTotal": 0, "paths": [x["path"] for x in deduped], "note": "auth.db not created yet"})
    sys.exit(0)

try:
    con = sqlite3.connect("file:" + str(dbfile) + "?mode=rw", uri=True, timeout=15)
    tables = {row[0] for row in con.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    if "projects" not in tables:
        con.close()
        emit({"ok": True, "ready": False, "changed": False, "synced": 0, "activeTotal": 0, "paths": [x["path"] for x in deduped], "note": "projects table missing"})
        sys.exit(0)
    cols = {row[1] for row in con.execute("PRAGMA table_info(projects)")}
    required = {"project_id", "project_path", "custom_project_name", "isStarred", "isArchived"}
    if not required.issubset(cols):
        con.close()
        emit({"ok": False, "ready": False, "error": "CloudCLI projects schema mismatch"})
        sys.exit(1)

    con.execute("BEGIN IMMEDIATE")
    con.execute("CREATE TABLE IF NOT EXISTS takt_managed_projects (project_id TEXT PRIMARY KEY, project_path TEXT NOT NULL UNIQUE)")
    changed = False
    active = set()
    for item in deduped:
        p = item["path"]
        active.add(p)
        row = con.execute("SELECT project_id, custom_project_name, isArchived FROM projects WHERE project_path = ?", (p,)).fetchone()
        if row is None:
            pid = str(uuid.uuid4())
            con.execute(
                "INSERT INTO projects(project_id, project_path, custom_project_name, isArchived) VALUES(?, ?, ?, 0)",
                (pid, p, item["name"]),
            )
            con.execute("INSERT OR REPLACE INTO takt_managed_projects VALUES(?, ?)", (pid, p))
            changed = True
        else:
            pid, cur_name, is_archived = row[0], row[1], row[2]
            managed = con.execute(
                "SELECT 1 FROM takt_managed_projects WHERE project_id = ? AND project_path = ?",
                (pid, p),
            ).fetchone()
            if managed and (is_archived or cur_name != item["name"]):
                con.execute("UPDATE projects SET custom_project_name = ?, isArchived = 0 WHERE project_id = ?", (item["name"], pid))
                changed = True

    for pid, p in con.execute("SELECT project_id, project_path FROM takt_managed_projects").fetchall():
        if p not in active:
            cur = con.execute(
                "UPDATE projects SET isArchived = 1 WHERE project_id = ? AND project_path = ? AND isArchived = 0",
                (pid, p),
            )
            if cur.rowcount and cur.rowcount > 0:
                changed = True

    active_total = int(con.execute("SELECT COUNT(*) FROM projects WHERE isArchived = 0").fetchone()[0])
    con.commit()
    con.close()
    emit({
        "ok": True,
        "ready": True,
        "changed": changed,
        "synced": len(deduped),
        "activeTotal": active_total,
        "paths": [x["path"] for x in deduped],
    })
except Exception as exc:
    emit({"ok": False, "ready": False, "error": str(exc)[:240]})
    sys.exit(1)
`);
}

function buildCloudCliStartSh() {
  return unixScript(`
#!/usr/bin/env bash
set -euo pipefail
HERE="$(cd "$(dirname "\${BASH_SOURCE[0]}")" && pwd)"
export TAKT_CLOUDCLI_DIR="$HERE"
# shellcheck disable=SC1091
source "$HERE/env.sh"
PIDF="$HERE/cloudcli.pid"
LOGF="$HERE/cloudcli.log"
PORTF="$HERE/port.txt"

if [ "\${CLOUDCLI_RUNTIME_KIND:-missing}" = "missing" ]; then
  echo "CLOUDCLI_NEED_INSTALL"
  exit 1
fi

_http_probe_ok() {
  local port="$1"
  # Probe BOTH /api/auth/status (sync SQLite) and / (full HTTP stack).
  # When all libuv workers are stuck on FUSE, /api/auth/status can still 200 while GET / hangs.
  if command -v python3 >/dev/null 2>&1; then
    python3 - "$port" <<'PY'
import sys, urllib.request, urllib.error
port = sys.argv[1]
for path in ("/api/auth/status", "/"):
    url = f"http://127.0.0.1:{port}{path}"
    try:
        with urllib.request.urlopen(url, timeout=1.5) as r:
            if int(getattr(r, "status", 200) or 200) >= 500:
                sys.exit(1)
    except urllib.error.HTTPError as e:
        if int(getattr(e, "code", 500) or 500) >= 500:
            sys.exit(1)
    except Exception:
        sys.exit(1)
sys.exit(0)
PY
    return $?
  fi
  if command -v curl >/dev/null 2>&1; then
    local code path
    for path in /api/auth/status /; do
      code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 1.5 "http://127.0.0.1:$port$path" || echo 000)"
      [ "$code" != "000" ] && [ "$code" -lt 500 ] 2>/dev/null || return 1
    done
    return 0
  fi
  return 1
}

_pick_free_port() {
  python3 - <<'PY'
import socket
for port in range(${TAKT_REMOTE_CLOUDCLI_PORT}, ${TAKT_REMOTE_CLOUDCLI_PORT_MAX} + 1):
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    s.settimeout(0.2)
    in_use = s.connect_ex(("127.0.0.1", port)) == 0
    s.close()
    if in_use:
        continue
    b = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        b.bind(("127.0.0.1", port))
        print(port)
        b.close()
        raise SystemExit(0)
    except OSError:
        b.close()
raise SystemExit(1)
PY
}

_env_mismatch() {
  local pid="$1"
  local envf="/proc/$pid/environ"
  if [ ! -r "$envf" ]; then
    return 1
  fi
  local blob
  blob="$(tr '\\0' '\\n' < "$envf" || true)"
  printf '%s\\n' "$blob" | grep -Fxq "HOST=127.0.0.1" || return 0
  printf '%s\\n' "$blob" | grep -Fxq "SERVER_PORT=$SERVER_PORT" || return 0
  printf '%s\\n' "$blob" | grep -Fxq "DATABASE_PATH=$DATABASE_PATH" || return 0
  printf '%s\\n' "$blob" | grep -Fxq "HOME=$HOME" || return 0
  if [ "\${TAKT_CLAUDE_CLI_RESOLVED:-0}" = "1" ]; then
    printf '%s\\n' "$blob" | grep -Fxq "CLAUDE_CLI_PATH=$CLAUDE_CLI_PATH" || return 0
  fi
  return 1
}

_onboard() {
  if ! command -v python3 >/dev/null 2>&1; then
    echo CLOUD_ONBOARDING_NEED_PYTHON3
    return 0
  fi
  local i=0
  while [ "$i" -lt 8 ]; do
    if python3 "$HERE/onboarding.py"; then
      return 0
    fi
    i=$((i + 1))
    sleep 0.5
  done
  echo CLOUD_ONBOARDING_PY_FAIL
  return 0
}

_sync_projects() {
  if ! command -v python3 >/dev/null 2>&1; then
    return 0
  fi
  if [ -f "$HERE/projects_sync.py" ]; then
    local i=0
    while [ "$i" -lt 4 ]; do
      if python3 "$HERE/projects_sync.py"; then
        return 0
      fi
      i=$((i + 1))
      sleep 0.4
    done
    echo CLOUD_PROJECTS_PY_FAIL
  fi
  return 0
}

if [ -f "$PIDF" ]; then
  _pid="$(head -n 1 "$PIDF" | tr -cd '0-9' || true)"
  if [ -n "$_pid" ] && kill -0 "$_pid" 2>/dev/null && [ -O "/proc/$_pid" ]; then
    if ! _env_mismatch "$_pid" && _http_probe_ok "$SERVER_PORT"; then
      _onboard
      _sync_projects
      echo "CLOUDCLI_ALREADY_RUNNING port=$SERVER_PORT pid=$_pid"
      echo "CLOUDCLI_REMOTE_READY port=$SERVER_PORT pid=$_pid reused=1"
      echo "ENV_LOCK home=$HOME host=$HOST server_port=$SERVER_PORT database=$DATABASE_PATH claude=$CLAUDE_CLI_PATH runtime=$CLOUDCLI_RUNTIME_KIND"
      exit 0
    fi
    echo "CLOUDCLI_RESTART_ENV_LOCK pid=$_pid port=$SERVER_PORT"
    kill "$_pid" 2>/dev/null || true
    sleep 0.5
  fi
  rm -f "$PIDF"
fi

if ! command -v python3 >/dev/null 2>&1; then
  echo "CLOUDCLI_NEED_PYTHON3"
  exit 1
fi
_chosen_port="$(_pick_free_port || true)"
if [ -z "$_chosen_port" ]; then
  echo "CLOUDCLI_NO_FREE_REMOTE_PORT"
  exit 1
fi
printf '%s\\n' "$_chosen_port" > "$PORTF"
export TAKT_REMOTE_PORT="$_chosen_port"
export SERVER_PORT="$_chosen_port"
export PORT="$_chosen_port"
export CLOUDCLI_PORT="$_chosen_port"

mkdir -p "$HOME/work" "$(dirname "$DATABASE_PATH")"
if [ "$CLOUDCLI_RUNTIME_KIND" = "takt-local" ] || [ "$CLOUDCLI_RUNTIME_KIND" = "paired-safecode" ]; then
  nohup "$CLOUDCLI_NODE_BIN" "$CLOUDCLI_SERVER_ENTRY" >"$LOGF" 2>&1 < /dev/null &
elif [ "$CLOUDCLI_RUNTIME_KIND" = "global-cli" ] && [ -n "$CLOUDCLI_CLI_BIN" ]; then
  nohup "$CLOUDCLI_CLI_BIN" start --port "$SERVER_PORT" >"$LOGF" 2>&1 < /dev/null &
else
  echo "CLOUDCLI_NEED_INSTALL"
  exit 1
fi
NEW_PID=$!
echo "$NEW_PID" >"$PIDF"

_ready=0
_i=0
while [ "$_i" -lt 24 ]; do
  if ! kill -0 "$NEW_PID" 2>/dev/null; then
    echo "CLOUDCLI_START_FAILED reason=process_exited port=$SERVER_PORT"
    tail -n 20 "$LOGF" 2>/dev/null || true
    rm -f "$PIDF"
    exit 1
  fi
  if _http_probe_ok "$SERVER_PORT" && [ -f "$DATABASE_PATH" ]; then
    _ready=1
    break
  fi
  sleep 0.5
  _i=$((_i + 1))
done

if [ "$_ready" != "1" ]; then
  echo "CLOUDCLI_START_FAILED reason=listen_timeout port=$SERVER_PORT pid=$NEW_PID"
  tail -n 20 "$LOGF" 2>/dev/null || true
  kill "$NEW_PID" 2>/dev/null || true
  rm -f "$PIDF"
  exit 1
fi

_onboard
_sync_projects
echo "CLOUDCLI_STARTED listen=127.0.0.1:$SERVER_PORT pid=$NEW_PID"
echo "CLOUDCLI_REMOTE_READY port=$SERVER_PORT pid=$NEW_PID reused=0"
echo "ENV_LOCK home=$HOME host=$HOST server_port=$SERVER_PORT database=$DATABASE_PATH claude=$CLAUDE_CLI_PATH runtime=$CLOUDCLI_RUNTIME_KIND"
echo "本机转发: ssh -N -L 127.0.0.1:3001:127.0.0.1:$SERVER_PORT USER@HOST"
echo "许可: CloudCLI / claudecodeui 为 AGPL-3.0，由你本人安装与使用"
`);
}

function buildCloudCliApplySh() {
  return unixScript(`
#!/usr/bin/env bash
set -euo pipefail
HERE="$(cd "$(dirname "\${BASH_SOURCE[0]}")" && pwd)"
export TAKT_CLOUDCLI_DIR="$HERE"
# shellcheck disable=SC1091
source "$HERE/env.sh"
if ! command -v python3 >/dev/null 2>&1; then
  echo CLOUD_ONBOARDING_NEED_PYTHON3
  exit 1
fi
python3 "$HERE/onboarding.py"
if [ -f "$HERE/projects_sync.py" ]; then
  python3 "$HERE/projects_sync.py" || true
fi
echo "ENV_LOCK home=$HOME host=$HOST server_port=$SERVER_PORT database=$DATABASE_PATH claude=$CLAUDE_CLI_PATH"
`);
}

function buildCloudCliStopSh() {
  return unixScript(`
#!/usr/bin/env bash
set -euo pipefail
PIDF="$HOME/.takt/cloudcli/cloudcli.pid"
if [ -f "$PIDF" ]; then
  _pid="$(head -n 1 "$PIDF" | tr -cd '0-9' || true)"
  if [ -n "$_pid" ] && kill -0 "$_pid" 2>/dev/null && [ -O "/proc/$_pid" ]; then
    kill "$_pid" 2>/dev/null || true
  fi
  rm -f "$PIDF"
fi
echo CLOUDCLI_STOPPED
`);
}

/** Write env.sh, onboarding.py, projects_sync.py, start/stop/apply into ~/.takt/cloudcli and link takt-cloudcli-start. */
function buildCloudCliFilesWriter() {
  return unixScript(`
mkdir -p "$HOME/.takt/cloudcli" "$HOME/.takt/bin" "$HOME/.cloudcli"
chmod 700 "$HOME/.takt" 2>/dev/null || true
cat > "$HOME/.takt/cloudcli/env.sh" <<'TAKT_CLOUDCLI_ENV_EOF'
${buildCloudCliEnvSh().trim()}
TAKT_CLOUDCLI_ENV_EOF
cat > "$HOME/.takt/cloudcli/onboarding.py" <<'TAKT_ONBOARDING_PY'
${buildCloudCliOnboardingPython().trim()}
TAKT_ONBOARDING_PY
cat > "$HOME/.takt/cloudcli/projects_sync.py" <<'TAKT_PROJECTS_SYNC_PY'
${buildCloudCliProjectsSyncPython().trim()}
TAKT_PROJECTS_SYNC_PY
cat > "$HOME/.takt/cloudcli/start.sh" <<'TAKT_CLOUDCLI_START_EOF'
${buildCloudCliStartSh().trim()}
TAKT_CLOUDCLI_START_EOF
cat > "$HOME/.takt/cloudcli/apply-onboarding.sh" <<'TAKT_CLOUDCLI_APPLY_EOF'
${buildCloudCliApplySh().trim()}
TAKT_CLOUDCLI_APPLY_EOF
cat > "$HOME/.takt/cloudcli/stop.sh" <<'TAKT_CLOUDCLI_STOP_EOF'
${buildCloudCliStopSh().trim()}
TAKT_CLOUDCLI_STOP_EOF
chmod 700 "$HOME/.takt/cloudcli/env.sh" "$HOME/.takt/cloudcli/start.sh" "$HOME/.takt/cloudcli/stop.sh" "$HOME/.takt/cloudcli/apply-onboarding.sh" "$HOME/.takt/cloudcli/onboarding.py" "$HOME/.takt/cloudcli/projects_sync.py"
ln -sfn "$HOME/.takt/cloudcli/start.sh" "$HOME/.takt/bin/takt-cloudcli-start"
ln -sfn "$HOME/.takt/cloudcli/stop.sh" "$HOME/.takt/bin/takt-cloudcli-stop"
`);
}

function buildDesiredProjectsWriter(projects = []) {
  const clean = Array.isArray(projects)
    ? projects.filter((p) => p && typeof p.path === 'string' && p.path.trim())
    : [];
  if (!clean.length) return '';
  const b64 = Buffer.from(JSON.stringify(clean, null, 2), 'utf8').toString('base64');
  return unixScript(`
mkdir -p "$HOME/.takt/cloudcli"
printf '%s' '${b64}' | base64 -d > "$HOME/.takt/cloudcli/desired-projects.json"
chmod 600 "$HOME/.takt/cloudcli/desired-projects.json" 2>/dev/null || true
`);
}

/** Remote CloudCLI install (user-prefix npm package or reuse paired /opt/safe-code runtime; AGPL third-party). */
function buildCloudCliInstallScript() {
  return unixScript(`
set -euo pipefail
CANCEL="$HOME/.takt/wizard-cancel"
if [ -f "$CANCEL" ]; then echo CANCELLED; exit 75; fi
mkdir -p "$HOME/.takt/cloudcli"
_safe_node="/opt/safe-code/node/bin/node"
_safe_entry="/opt/safe-code/cloudcli/node_modules/@cloudcli-ai/cloudcli/dist-server/server/index.js"
_takt_entry="$HOME/.takt/cloudcli/node_modules/@cloudcli-ai/cloudcli/dist-server/server/index.js"
if [ ! -r "$_takt_entry" ] && ! ([ -x "$_safe_node" ] && [ -r "$_safe_entry" ]) && ! command -v cloudcli >/dev/null 2>&1; then
  if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
    echo CLOUDCLI_NEED_NODE
    exit 1
  fi
  npm install --prefix "$HOME/.takt/cloudcli" --no-audit --no-fund @cloudcli-ai/cloudcli
fi
${buildCloudCliFilesWriter().trim()}
bash "$HOME/.takt/cloudcli/apply-onboarding.sh" || true
echo CLOUDCLI_INSTALL_OK
echo "AGPL_NOTICE: https://github.com/siteboon/claudecodeui"
`);
}

/** Refresh locked start scripts and run onboarding only (git, claude.json, auth.db). Does not launch CloudCLI. */
function buildCloudCliOnboardingScript() {
  return unixScript(`
set -euo pipefail
${buildCloudCliFilesWriter().trim()}
bash "$HOME/.takt/cloudcli/apply-onboarding.sh"
`);
}

/** Refresh locked start scripts and desired projects list, then start/reuse user-isolated CloudCLI on :3101. */
function buildCloudCliEnsureRemoteScript(opts = {}) {
  const projWriter = buildDesiredProjectsWriter(opts && opts.projects);
  return unixScript(`
set -euo pipefail
${projWriter ? projWriter.trim() : ''}
${buildCloudCliFilesWriter().trim()}
bash "$HOME/.takt/cloudcli/start.sh"
`);
}

/** Sync TAKT working directories into remote CloudCLI auth.db projects table without restarting daemon. */
function buildCloudCliProjectsSyncScript(opts = {}) {
  const projWriter = buildDesiredProjectsWriter(opts && opts.projects);
  return unixScript(`
set -euo pipefail
${projWriter ? projWriter.trim() : ''}
${buildCloudCliFilesWriter().trim()}
export TAKT_CLOUDCLI_DIR="$HOME/.takt/cloudcli"
# shellcheck disable=SC1091
source "$HOME/.takt/cloudcli/env.sh"
python3 "$HOME/.takt/cloudcli/projects_sync.py"
`);
}

/** Chinese locale + fonts for remote desktop comfort (no IP geolocation phone-home). */
function buildZhLocaleInstallScript() {
  return `
set -euo pipefail
CANCEL="$HOME/.takt/wizard-cancel"
if [ -f "$CANCEL" ]; then echo CANCELLED; exit 75; fi
sudo -n apt-get update -y
sudo -n apt-get install -y locales fonts-wqy-zenhei fonts-wqy-microhei language-pack-zh-hans 2>/dev/null || \\
  sudo -n apt-get install -y locales fonts-wqy-zenhei
sudo -n sed -i 's/^# *zh_CN.UTF-8 UTF-8/zh_CN.UTF-8 UTF-8/' /etc/locale.gen 2>/dev/null || true
grep -q 'zh_CN.UTF-8 UTF-8' /etc/locale.gen || echo 'zh_CN.UTF-8 UTF-8' | sudo -n tee -a /etc/locale.gen >/dev/null
sudo -n locale-gen zh_CN.UTF-8
# Keep system default; export for user shell
mkdir -p "$HOME/.takt"
grep -q 'zh_CN.UTF-8' "$HOME/.bashrc" 2>/dev/null || echo 'export LANG=zh_CN.UTF-8 LC_ALL=zh_CN.UTF-8' >> "$HOME/.bashrc"
echo ZH_LOCALE_INSTALL_OK
`.trim();
}

/** Set timezone via timedatectl; tz must be a known zone name. */
function buildTimezoneScript(tz = 'Asia/Shanghai') {
  const safe = String(tz || 'Asia/Shanghai').replace(/[^A-Za-z0-9_/+-]/g, '');
  const zone = safe || 'Asia/Shanghai';
  return `
set -euo pipefail
CANCEL="$HOME/.takt/wizard-cancel"
if [ -f "$CANCEL" ]; then echo CANCELLED; exit 75; fi
TZ_NAME='${zone}'
if [ ! -e "/usr/share/zoneinfo/$TZ_NAME" ]; then
  echo TZ_UNKNOWN name="$TZ_NAME"
  exit 1
fi
if command -v timedatectl >/dev/null 2>&1; then
  sudo -n timedatectl set-timezone "$TZ_NAME"
else
  sudo -n ln -sfn "/usr/share/zoneinfo/$TZ_NAME" /etc/localtime
fi
echo TIMEZONE_OK name="$TZ_NAME" now="$(date -R)"
`.trim();
}

/** 只读探测 VPS 实装 Claude Code / CloudCLI / Node 版本，输出单行 TAKT_TOOLS_JSON。 */
function buildRemoteToolsInspectScript() {
  return unixScript(`
export PATH="$HOME/.local/bin:$HOME/.npm-global/bin:$HOME/.takt/bin:/opt/safe-code/node/bin:/usr/local/bin:/usr/bin:/bin:\${PATH:-}"
python3 - <<'PY'
import json, os, pathlib, re, shutil, subprocess

home = pathlib.Path.home()
claude_bin = ""
for cand in (
    shutil.which("claude"),
    str(home / ".local/bin/claude"),
    str(home / ".npm-global/bin/claude"),
    "/opt/safe-code/node/bin/claude",
    "/usr/local/bin/claude",
):
    if cand and os.path.isfile(cand) and os.access(cand, os.X_OK):
        claude_bin = cand
        break

claude_ver = ""
if claude_bin:
    try:
        out = subprocess.check_output([claude_bin, "--version"], text=True, stderr=subprocess.STDOUT, timeout=6)
        m = re.search(r"(\\d+\\.\\d+\\.\\d+(?:-[\\w.]+)?)", out)
        claude_ver = m.group(1) if m else out.strip().splitlines()[0][:64]
    except Exception:
        pass

cloudcli_ver = ""
runtime_kind = "missing"
for kind, pkg in (
    ("takt-local", home / ".takt/cloudcli/node_modules/@cloudcli-ai/cloudcli/package.json"),
    ("paired-safecode", pathlib.Path("/opt/safe-code/cloudcli/node_modules/@cloudcli-ai/cloudcli/package.json")),
):
    if pkg.is_file():
        try:
            cloudcli_ver = str(json.loads(pkg.read_text(encoding="utf-8")).get("version") or "")
            runtime_kind = kind
            break
        except Exception:
            pass

if not cloudcli_ver:
    g = shutil.which("cloudcli")
    if g:
        runtime_kind = "global-cli"
        try:
            real = os.path.realpath(g)
            pkg = pathlib.Path(real).resolve().parent.parent / "package.json"
            if pkg.is_file():
                cloudcli_ver = str(json.loads(pkg.read_text(encoding="utf-8")).get("version") or "")
        except Exception:
            pass

node_ver = ""
node_bin = shutil.which("node") or "/opt/safe-code/node/bin/node"
if node_bin and os.path.isfile(node_bin):
    try:
        node_ver = subprocess.check_output([node_bin, "-v"], text=True, timeout=4).strip()
    except Exception:
        pass

print("TAKT_TOOLS_JSON " + json.dumps({
    "ok": True,
    "claudePath": claude_bin,
    "claudeCode": claude_ver or None,
    "cloudcli": cloudcli_ver or None,
    "runtimeKind": runtime_kind,
    "nodeVersion": node_ver or None,
}, ensure_ascii=False, separators=(",", ":")))
PY
`);
}

/**
 * Safe bash snippet: keep the active Claude binary, delete other entries under
 * ~/.local/share/claude/versions, then clear npm cacache/logs.
 * Sets REMOVED_VERSIONS (integer) for callers that need a count.
 */
function buildPruneOldClaudeVersionsSnippet() {
  return `
ACTIVE="$(readlink -f "$HOME/.local/bin/claude" 2>/dev/null || readlink -f "\${CLAUDE_BIN:-}" 2>/dev/null || true)"
REMOVED_VERSIONS="\${REMOVED_VERSIONS:-0}"
if [ -n "$ACTIVE" ] && [ -x "$ACTIVE" ] && [ -d "$HOME/.local/share/claude/versions" ]; then
  for _takt_ver in "$HOME/.local/share/claude/versions"/*; do
    [ -e "$_takt_ver" ] || continue
    _takt_rp="$(readlink -f "$_takt_ver" 2>/dev/null || true)"
    if [ -n "$_takt_rp" ] && [ "$_takt_rp" = "$ACTIVE" ]; then
      continue
    fi
    if [ -d "$_takt_ver" ]; then
      rm -rf "$_takt_ver" 2>/dev/null || true
    else
      rm -f "$_takt_ver" 2>/dev/null || true
    fi
    REMOVED_VERSIONS=$((REMOVED_VERSIONS + 1))
  done
fi
rm -rf "$HOME/.npm/_cacache" "$HOME/.npm/_logs" 2>/dev/null || true
`.trim();
}

/** Lightweight read-only disk probe for `/`; emits TAKT_VPS_DISK_JSON:{...}. */
function buildVpsDiskProbeScript() {
  return unixScript(`
set +e
DF_LINE="$(df -Pm / 2>/dev/null | awk 'NR==2 {print $2" "$3" "$4" "$5}')"
TOTAL_MB=0; USED_MB=0; AVAIL_MB=0; USE_PCT=0
if [ -n "$DF_LINE" ]; then
  TOTAL_MB="$(printf '%s\\n' "$DF_LINE" | awk '{print $1+0}')"
  USED_MB="$(printf '%s\\n' "$DF_LINE" | awk '{print $2+0}')"
  AVAIL_MB="$(printf '%s\\n' "$DF_LINE" | awk '{print $3+0}')"
  USE_PCT="$(printf '%s\\n' "$DF_LINE" | awk '{gsub(/%/,"",$4); print $4+0}')"
fi
printf 'TAKT_VPS_DISK_JSON:{"totalMb":%s,"usedMb":%s,"availMb":%s,"usePct":%s}\\n' "$TOTAL_MB" "$USED_MB" "$AVAIL_MB" "$USE_PCT"
`);
}

/**
 * Safe cache cleanup: prune old Claude versions + npm cache, vacuum journal,
 * apt-get clean (sudo -n only). Emits TAKT_VPS_DISK_CLEANUP_JSON:{...}.
 */
function buildVpsSafeCacheCleanupScript() {
  return unixScript(`
set +e
BEFORE_AVAIL="$(df -Pm / 2>/dev/null | awk 'NR==2 {print $4+0}')"
BEFORE_AVAIL="\${BEFORE_AVAIL:-0}"
REMOVED_VERSIONS=0
${buildPruneOldClaudeVersionsSnippet()}
sudo -n journalctl --vacuum-size=80M 2>/dev/null || true
sudo -n apt-get clean 2>/dev/null || true
DF_LINE="$(df -Pm / 2>/dev/null | awk 'NR==2 {print $2" "$3" "$4" "$5}')"
TOTAL_MB=0; USED_MB=0; AFTER_AVAIL=0; USE_PCT=0
if [ -n "$DF_LINE" ]; then
  TOTAL_MB="$(printf '%s\\n' "$DF_LINE" | awk '{print $1+0}')"
  USED_MB="$(printf '%s\\n' "$DF_LINE" | awk '{print $2+0}')"
  AFTER_AVAIL="$(printf '%s\\n' "$DF_LINE" | awk '{print $3+0}')"
  USE_PCT="$(printf '%s\\n' "$DF_LINE" | awk '{gsub(/%/,"",$4); print $4+0}')"
fi
FREED_MB=$((AFTER_AVAIL - BEFORE_AVAIL))
if [ "$FREED_MB" -lt 0 ] 2>/dev/null; then FREED_MB=0; fi
printf 'TAKT_VPS_DISK_CLEANUP_JSON:{"beforeAvailMb":%s,"afterAvailMb":%s,"freedMb":%s,"totalMb":%s,"usedMb":%s,"usePct":%s,"removedVersions":%s}\\n' \\
  "$BEFORE_AVAIL" "$AFTER_AVAIL" "$FREED_MB" "$TOTAL_MB" "$USED_MB" "$USE_PCT" "$REMOVED_VERSIONS"
`);
}

/**
 * Read-only VPS disk-guard status probe.
 * Emits TAKT_VPS_DISK_GUARD_STATUS_JSON:{disk,journald,logrotate,pruneCron}.
 */
function buildVpsDiskGuardInspectScript() {
  return unixScript(`
set +e
export PATH="$HOME/.local/bin:$HOME/.npm-global/bin:/usr/local/bin:/usr/bin:/bin:\${PATH:-}"
python3 - <<'PY'
import json, os, re, subprocess, pathlib

def sh(cmd):
    try:
        return subprocess.check_output(cmd, shell=True, text=True, stderr=subprocess.DEVNULL, timeout=8).strip()
    except Exception:
        return ""

def df_root():
    line = sh("df -Pm / | awk 'NR==2 {print $2, $3, $4, $5}'")
    total = used = avail = pct = 0
    if line:
        parts = line.split()
        try:
            total = int(float(parts[0])); used = int(float(parts[1])); avail = int(float(parts[2]))
            pct = int(float(str(parts[3]).replace("%", "") or 0))
        except Exception:
            pass
    return {"totalMb": total, "usedMb": used, "availMb": avail, "usePct": pct}

home = os.path.expanduser("~")
jconf = "/etc/systemd/journald.conf.d/90-claudebridge-cap.conf"
journal_configured = os.path.isfile(jconf)
journal_max = ""
if journal_configured:
    try:
        txt = pathlib.Path(jconf).read_text(encoding="utf-8", errors="ignore")
        m = re.search(r"(?im)^\\s*SystemMaxUse\\s*=\\s*(\\S+)", txt)
        if m: journal_max = m.group(1)
    except Exception:
        pass
journal_disk = sh("journalctl --disk-usage 2>/dev/null | head -n 1")

rsyslog = "/etc/logrotate.d/rsyslog"
rsyslog_capped = False
if os.path.isfile(rsyslog):
    try:
        rsyslog_capped = "maxsize" in pathlib.Path(rsyslog).read_text(encoding="utf-8", errors="ignore").lower()
    except Exception:
        pass
xrdp_cfg = os.path.isfile("/etc/logrotate.d/xrdp-claudebridge")
xray_cfg = os.path.isfile("/etc/logrotate.d/xray-claudebridge")

def fsize_mb(p):
    try:
        return round(os.path.getsize(p) / (1024 * 1024), 1)
    except Exception:
        return 0

syslog_mb = 0
for cand in ("/var/log/syslog", "/var/log/messages"):
    if os.path.isfile(cand):
        syslog_mb = fsize_mb(cand)
        break
xrdp_mb = fsize_mb("/var/log/xrdp.log") if os.path.isfile("/var/log/xrdp.log") else 0
xray_mb = round(fsize_mb("/var/log/xray/error.log") + fsize_mb("/var/log/xray/access.log"), 1)
if xray_mb <= 0:
    for cand in ("/var/log/xray.log", "/usr/local/var/log/xray/access.log", "/usr/local/var/log/xray/error.log"):
        if os.path.isfile(cand):
            xray_mb = fsize_mb(cand)
            break

prune_script = os.path.join(home, ".takt", "bin", "prune-claude-old-versions.sh")
script_exists = os.path.isfile(prune_script)
cron_raw = sh("crontab -l 2>/dev/null || true")
cron_line = ""
cron_enabled = False
for line in cron_raw.splitlines():
    if "claudebridge-prune-claude" in line and not line.strip().startswith("#"):
        cron_enabled = True
        cron_line = line.strip()
        break
    if "claudebridge-prune-claude" in line and not cron_line:
        cron_line = line.strip()

ver_dir = pathlib.Path(home) / ".local" / "share" / "claude" / "versions"
ver_count = 0
if ver_dir.is_dir():
    try:
        ver_count = sum(1 for p in ver_dir.iterdir() if p.name not in (".", ".."))
    except Exception:
        ver_count = 0
active = sh('readlink -f "$HOME/.local/bin/claude" 2>/dev/null || true')

out = {
    "disk": df_root(),
    "journald": {"configured": journal_configured, "maxUse": journal_max or None, "diskUsage": journal_disk or None},
    "logrotate": {
        "rsyslogCapped": rsyslog_capped,
        "xrdpConfigured": xrdp_cfg,
        "xrayConfigured": xray_cfg,
        "syslogMb": syslog_mb,
        "xrdpMb": xrdp_mb,
        "xrayMb": xray_mb,
    },
    "pruneCron": {
        "scriptExists": script_exists,
        "cronEnabled": cron_enabled,
        "cronLine": cron_line or None,
        "claudeVersionCount": ver_count,
        "activeVersion": active or None,
    },
}
print("TAKT_VPS_DISK_GUARD_STATUS_JSON:" + json.dumps(out, ensure_ascii=False, separators=(",", ":")))
PY
`);
}

/**
 * Apply VPS disk-guard actions with JS-side whitelist + integer clamps only.
 * @param {object} [opts]
 */
function buildVpsDiskGuardApplyScript(opts = {}) {
  const ALLOWED = new Set(['journald', 'logrotate', 'cron', 'pruneNow', 'all']);
  const rawActions = Array.isArray(opts.actions) ? opts.actions : ['all'];
  let actions = [...new Set(rawActions.map((a) => String(a || '').trim()).filter((a) => ALLOWED.has(a)))];
  if (!actions.length) actions = ['all'];
  const doAll = actions.includes('all');
  const doJournal = doAll || actions.includes('journald');
  const doLogrotate = doAll || actions.includes('logrotate');
  const doCron = doAll || actions.includes('cron');
  const doPruneNow = doAll || actions.includes('pruneNow');

  const clampInt = (v, lo, hi, def) => {
    const n = Number.parseInt(v, 10);
    if (!Number.isFinite(n)) return def;
    return Math.min(hi, Math.max(lo, n));
  };
  const journalMaxMb = clampInt(opts.journalMaxMb, 20, 500, 80);
  const syslogMaxMb = clampInt(opts.syslogMaxMb, 10, 200, 50);
  const serviceLogMaxMb = clampInt(opts.serviceLogMaxMb, 10, 200, 30);
  const cronEnabled = opts.cronEnabled === false ? 0 : 1;
  const cronHour = clampInt(opts.cronHour, 0, 23, 4);
  const cronMinute = clampInt(opts.cronMinute, 0, 59, 15);

  return unixScript(`
set +e
export PATH="$HOME/.local/bin:$HOME/.npm-global/bin:/usr/local/bin:/usr/bin:/bin:\${PATH:-}"
DO_JOURNAL=${doJournal ? 1 : 0}
DO_LOGROTATE=${doLogrotate ? 1 : 0}
DO_CRON=${doCron ? 1 : 0}
DO_PRUNE_NOW=${doPruneNow ? 1 : 0}
JOURNAL_MAX_MB=${journalMaxMb}
SYSLOG_MAX_MB=${syslogMaxMb}
SERVICE_LOG_MAX_MB=${serviceLogMaxMb}
CRON_ENABLED=${cronEnabled}
CRON_HOUR=${cronHour}
CRON_MINUTE=${cronMinute}
BEFORE_AVAIL="$(df -Pm / 2>/dev/null | awk 'NR==2 {print $4+0}')"
BEFORE_AVAIL="\${BEFORE_AVAIL:-0}"

if [ "$DO_JOURNAL" = "1" ]; then
  sudo -n mkdir -p /etc/systemd/journald.conf.d 2>/dev/null || true
  sudo -n tee /etc/systemd/journald.conf.d/90-claudebridge-cap.conf >/dev/null <<EOF
[Journal]
SystemMaxUse=\${JOURNAL_MAX_MB}M
RuntimeMaxUse=\${JOURNAL_MAX_MB}M
SystemMaxFileSize=20M
MaxRetentionSec=7day
EOF
  sudo -n systemctl restart systemd-journald 2>/dev/null || true
  sudo -n journalctl --vacuum-size=\${JOURNAL_MAX_MB}M 2>/dev/null || true
fi

if [ "$DO_LOGROTATE" = "1" ]; then
  if [ -f /etc/logrotate.d/rsyslog ]; then
    sudo -n cp -a /etc/logrotate.d/rsyslog /etc/logrotate.d/rsyslog.claudebridge.bak 2>/dev/null || true
    TMP_RS="$(mktemp)"
    awk -v mx="\${SYSLOG_MAX_MB}M" '
      BEGIN{has_max=0}
      {
        line=$0
        if (line ~ /^[[:space:]]*rotate[[:space:]]+[0-9]+/) sub(/rotate[[:space:]]+[0-9]+/, "rotate 2", line)
        if (line ~ /^[[:space:]]*delaycompress[[:space:]]*$/) next
        if (line ~ /^[[:space:]]*maxsize[[:space:]]+/) { print "\\tmaxsize " mx; has_max=1; next }
        print line
        if (line ~ /\\{/) brace=1
        if (brace && !has_max && line ~ /^[[:space:]]*\\}/) { print "\\tmaxsize " mx; has_max=1 }
      }
    ' /etc/logrotate.d/rsyslog > "$TMP_RS" 2>/dev/null || true
    if [ -s "$TMP_RS" ]; then sudo -n cp "$TMP_RS" /etc/logrotate.d/rsyslog 2>/dev/null || true; fi
    rm -f "$TMP_RS" 2>/dev/null || true
  fi
  sudo -n tee /etc/logrotate.d/xrdp-claudebridge >/dev/null <<EOF
/var/log/xrdp.log /var/log/xrdp-sesman.log {
  weekly
  rotate 2
  maxsize \${SERVICE_LOG_MAX_MB}M
  missingok
  notifempty
  copytruncate
  compress
}
EOF
  sudo -n tee /etc/logrotate.d/xray-claudebridge >/dev/null <<EOF
/var/log/xray/*.log /var/log/xray.log /usr/local/var/log/xray/*.log {
  weekly
  rotate 2
  maxsize \${SERVICE_LOG_MAX_MB}M
  missingok
  notifempty
  copytruncate
  compress
}
EOF
  sudo -n logrotate -d /etc/logrotate.d/xrdp-claudebridge >/dev/null 2>&1 || true
  sudo -n logrotate -d /etc/logrotate.d/xray-claudebridge >/dev/null 2>&1 || true
  sudo -n logrotate -f /etc/logrotate.d/xrdp-claudebridge >/dev/null 2>&1 || true
  sudo -n logrotate -f /etc/logrotate.d/xray-claudebridge >/dev/null 2>&1 || true
  if [ -f /etc/logrotate.d/rsyslog ]; then sudo -n logrotate -f /etc/logrotate.d/rsyslog >/dev/null 2>&1 || true; fi
fi

if [ "$DO_CRON" = "1" ]; then
  mkdir -p "$HOME/.takt/bin"
  cat > "$HOME/.takt/bin/prune-claude-old-versions.sh" <<'PRUNEEOF'
#!/usr/bin/env bash
set +e
export PATH="$HOME/.local/bin:$HOME/.npm-global/bin:/usr/local/bin:/usr/bin:/bin:\${PATH:-}"
REMOVED_VERSIONS=0
${buildPruneOldClaudeVersionsSnippet()}
exit 0
PRUNEEOF
  chmod +x "$HOME/.takt/bin/prune-claude-old-versions.sh" 2>/dev/null || true
  EXISTING="$(crontab -l 2>/dev/null || true)"
  FILTERED="$(printf '%s\\n' "$EXISTING" | awk '!/claudebridge-prune-claude/ {print}')"
  if [ "$CRON_ENABLED" = "1" ]; then
    NEW_LINE="$CRON_MINUTE $CRON_HOUR * * * $HOME/.takt/bin/prune-claude-old-versions.sh # claudebridge-prune-claude"
    { printf '%s\\n' "$FILTERED"; printf '%s\\n' "$NEW_LINE"; } | awk 'NF>0 || NR==1' | crontab - 2>/dev/null || true
  else
    printf '%s\\n' "$FILTERED" | crontab - 2>/dev/null || true
  fi
fi

if [ "$DO_PRUNE_NOW" = "1" ]; then
  if [ -x "$HOME/.takt/bin/prune-claude-old-versions.sh" ]; then
    bash "$HOME/.takt/bin/prune-claude-old-versions.sh" >/dev/null 2>&1 || true
  else
    REMOVED_VERSIONS=0
    ${buildPruneOldClaudeVersionsSnippet()}
  fi
fi

# Re-inspect status (python) for APPLY_JSON.status
STATUS_JSON="$(python3 - <<'PY'
import json, os, re, subprocess, pathlib

def sh(cmd):
    try:
        return subprocess.check_output(cmd, shell=True, text=True, stderr=subprocess.DEVNULL, timeout=8).strip()
    except Exception:
        return ""

def df_root():
    line = sh("df -Pm / | awk 'NR==2 {print $2, $3, $4, $5}'")
    total = used = avail = pct = 0
    if line:
        parts = line.split()
        try:
            total = int(float(parts[0])); used = int(float(parts[1])); avail = int(float(parts[2]))
            pct = int(float(str(parts[3]).replace("%", "") or 0))
        except Exception:
            pass
    return {"totalMb": total, "usedMb": used, "availMb": avail, "usePct": pct}

home = os.path.expanduser("~")
jconf = "/etc/systemd/journald.conf.d/90-claudebridge-cap.conf"
journal_configured = os.path.isfile(jconf)
journal_max = ""
if journal_configured:
    try:
        txt = pathlib.Path(jconf).read_text(encoding="utf-8", errors="ignore")
        m = re.search(r"(?im)^\\s*SystemMaxUse\\s*=\\s*(\\S+)", txt)
        if m: journal_max = m.group(1)
    except Exception:
        pass
journal_disk = sh("journalctl --disk-usage 2>/dev/null | head -n 1")
rsyslog = "/etc/logrotate.d/rsyslog"
rsyslog_capped = False
if os.path.isfile(rsyslog):
    try:
        rsyslog_capped = "maxsize" in pathlib.Path(rsyslog).read_text(encoding="utf-8", errors="ignore").lower()
    except Exception:
        pass
xrdp_cfg = os.path.isfile("/etc/logrotate.d/xrdp-claudebridge")
xray_cfg = os.path.isfile("/etc/logrotate.d/xray-claudebridge")

def fsize_mb(p):
    try:
        return round(os.path.getsize(p) / (1024 * 1024), 1)
    except Exception:
        return 0

syslog_mb = 0
for cand in ("/var/log/syslog", "/var/log/messages"):
    if os.path.isfile(cand):
        syslog_mb = fsize_mb(cand)
        break
xrdp_mb = fsize_mb("/var/log/xrdp.log") if os.path.isfile("/var/log/xrdp.log") else 0
xray_mb = round(fsize_mb("/var/log/xray/error.log") + fsize_mb("/var/log/xray/access.log"), 1)
if xray_mb <= 0:
    for cand in ("/var/log/xray.log", "/usr/local/var/log/xray/access.log", "/usr/local/var/log/xray/error.log"):
        if os.path.isfile(cand):
            xray_mb = fsize_mb(cand)
            break
prune_script = os.path.join(home, ".takt", "bin", "prune-claude-old-versions.sh")
script_exists = os.path.isfile(prune_script)
cron_raw = sh("crontab -l 2>/dev/null || true")
cron_line = ""
cron_enabled = False
for line in cron_raw.splitlines():
    if "claudebridge-prune-claude" in line and not line.strip().startswith("#"):
        cron_enabled = True
        cron_line = line.strip()
        break
    if "claudebridge-prune-claude" in line and not cron_line:
        cron_line = line.strip()
ver_dir = pathlib.Path(home) / ".local" / "share" / "claude" / "versions"
ver_count = 0
if ver_dir.is_dir():
    try:
        ver_count = sum(1 for p in ver_dir.iterdir() if p.name not in (".", ".."))
    except Exception:
        ver_count = 0
active = sh('readlink -f "$HOME/.local/bin/claude" 2>/dev/null || true')
out = {
    "disk": df_root(),
    "journald": {"configured": journal_configured, "maxUse": journal_max or None, "diskUsage": journal_disk or None},
    "logrotate": {"rsyslogCapped": rsyslog_capped, "xrdpConfigured": xrdp_cfg, "xrayConfigured": xray_cfg, "syslogMb": syslog_mb, "xrdpMb": xrdp_mb, "xrayMb": xray_mb},
    "pruneCron": {"scriptExists": script_exists, "cronEnabled": cron_enabled, "cronLine": cron_line or None, "claudeVersionCount": ver_count, "activeVersion": active or None},
}
print(json.dumps(out, ensure_ascii=False, separators=(",", ":")))
PY
)"

AFTER_AVAIL="$(df -Pm / 2>/dev/null | awk 'NR==2 {print $4+0}')"
AFTER_AVAIL="\${AFTER_AVAIL:-0}"
FREED_MB=$((AFTER_AVAIL - BEFORE_AVAIL))
if [ "$FREED_MB" -lt 0 ] 2>/dev/null; then FREED_MB=0; fi
BEFORE_AVAIL="$BEFORE_AVAIL" AFTER_AVAIL="$AFTER_AVAIL" FREED_MB="$FREED_MB" STATUS_JSON="$STATUS_JSON" python3 - <<'PY'
import json, os
status = {}
try:
    status = json.loads(os.environ.get("STATUS_JSON") or "{}")
except Exception:
    status = {}
out = {
    "beforeAvailMb": int(float(os.environ.get("BEFORE_AVAIL") or 0)),
    "afterAvailMb": int(float(os.environ.get("AFTER_AVAIL") or 0)),
    "freedMb": int(float(os.environ.get("FREED_MB") or 0)),
    "status": status,
}
print("TAKT_VPS_DISK_GUARD_APPLY_JSON:" + json.dumps(out, ensure_ascii=False, separators=(",", ":")))
PY
`);
}

/** 升级远端用户隔离版 CloudCLI (@cloudcli-ai/cloudcli@latest) 并平滑重启守护进程。 */
function buildCloudCliUpgradeScript() {
  return unixScript(`
set -euo pipefail
export PATH="$HOME/.local/bin:$HOME/.npm-global/bin:/opt/safe-code/node/bin:/usr/local/bin:/usr/bin:/bin:\${PATH:-}"
if ! command -v npm >/dev/null 2>&1 || ! command -v node >/dev/null 2>&1; then
  echo "CLOUDCLI_NEED_NODE"
  exit 1
fi
mkdir -p "$HOME/.takt/cloudcli"
npm install --prefix "$HOME/.takt/cloudcli" --no-audit --no-fund @cloudcli-ai/cloudcli@latest
${buildCloudCliFilesWriter().trim()}
bash "$HOME/.takt/cloudcli/stop.sh" || true
sleep 0.4
bash "$HOME/.takt/cloudcli/start.sh"
NEW_VER="$(python3 -c 'import json,pathlib; p=pathlib.Path.home()/".takt/cloudcli/node_modules/@cloudcli-ai/cloudcli/package.json"; print(json.loads(p.read_text()).get("version","") if p.exists() else "")' || true)"
echo "CLOUDCLI_UPGRADE_OK version=$NEW_VER"
REMOVED_VERSIONS=0
${buildPruneOldClaudeVersionsSnippet()}
echo "CLOUDCLI_PRUNE_DONE removed=$REMOVED_VERSIONS"
`);
}

/** 升级远端 Claude Code CLI 并刷新免引导配置。 */
function buildClaudeCliUpgradeScript() {
  return unixScript(`
set -euo pipefail
export PATH="$HOME/.local/bin:$HOME/.npm-global/bin:/opt/safe-code/node/bin:/usr/local/bin:/usr/bin:/bin:\${PATH:-}"
CLAUDE_BIN="$(command -v claude || true)"
for cand in "$HOME/.local/bin/claude" "$HOME/.npm-global/bin/claude" "/opt/safe-code/node/bin/claude" "/usr/local/bin/claude"; do
  if [ -z "$CLAUDE_BIN" ] && [ -x "$cand" ]; then CLAUDE_BIN="$cand"; fi
done
if [ -z "$CLAUDE_BIN" ]; then
  if command -v npm >/dev/null 2>&1; then
    mkdir -p "$HOME/.npm-global"
    npm install --prefix "$HOME/.npm-global" -g --no-audit --no-fund @anthropic-ai/claude-code@latest
    CLAUDE_BIN="$HOME/.npm-global/bin/claude"
  else
    echo "CLAUDE_CLI_NOT_FOUND"
    exit 1
  fi
else
  if ! "$CLAUDE_BIN" update; then
    if command -v npm >/dev/null 2>&1; then
      mkdir -p "$HOME/.npm-global"
      npm install --prefix "$HOME/.npm-global" -g --no-audit --no-fund @anthropic-ai/claude-code@latest
    else
      exit 1
    fi
  fi
fi
${buildCloudCliFilesWriter().trim()}
bash "$HOME/.takt/cloudcli/apply-onboarding.sh" || true
NEW_VER="$("$CLAUDE_BIN" --version 2>/dev/null | head -n 1 || true)"
echo "CLAUDE_UPGRADE_OK version=$NEW_VER"
REMOVED_VERSIONS=0
${buildPruneOldClaudeVersionsSnippet()}
echo "CLAUDE_PRUNE_DONE removed=$REMOVED_VERSIONS"
`);
}

module.exports = {
  TAKT_REMOTE_CLOUDCLI_PORT,
  buildNovncInstallScript,
  buildBbrTempScript,
  buildFirewallPreview,
  buildSshForwardHint,
  buildCloudCliInstallScript,
  buildCloudCliOnboardingScript,
  buildCloudCliEnsureRemoteScript,
  buildCloudCliProjectsSyncScript,
  buildRemoteToolsInspectScript,
  buildCloudCliUpgradeScript,
  buildClaudeCliUpgradeScript,
  buildPruneOldClaudeVersionsSnippet,
  buildVpsDiskProbeScript,
  buildVpsSafeCacheCleanupScript,
  buildVpsDiskGuardInspectScript,
  buildVpsDiskGuardApplyScript,
  buildCloudCliEnvSh,
  buildCloudCliOnboardingPython,
  buildCloudCliProjectsSyncPython,
  buildZhLocaleInstallScript,
  buildTimezoneScript,
};
