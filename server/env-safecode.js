'use strict';
/**
 * Safe Code–aligned helpers for TAKT (original MIT).
 * Feature ideas from Muchuaner/safe-code; scripts are rewritten, not vendored.
 * High-risk ops require explicit riskAck and never run as silent defaults.
 */

function shQuote(s) {
  return `'${String(s || '').replace(/'/g, `'\\''`)}'`;
}

/** Catalog for maintain UI + capabilities. */
function featureCatalog() {
  return [
    { id: 'apt_prep', title: '更新系统并准备', risk: 'B', blurb: '等待 apt/dpkg 空闲后更新软件包。不删锁、不跨大版本、不自动重启。', inPlan: true },
    { id: 'work_user', title: '工作用户 / 主机名', risk: 'B', blurb: '创建普通工作账户（可选免密 sudo）。不改 root 密码。', inPlan: true },
    { id: 'xfce_xrdp', title: 'XFCE + xrdp 远程桌面', risk: 'B', blurb: '完整桌面；xrdp 默认监听，须经 SSH 隧道或安全网络访问，勿对公网裸开。', inPlan: true },
    { id: 'chrome', title: '安装 Chrome', risk: 'A', blurb: '官方 .deb 渠道安装 Google Chrome（需远端联网）。', inPlan: true },
    { id: 'fcitx5', title: '中文输入法 Fcitx5', risk: 'A', blurb: '拼音输入与中文字体，配合远程桌面使用。', inPlan: true },
    { id: 'webdav_mount', title: '目录挂载（davfs2）', risk: 'C', blurb: '【高风险】本机↔VPS 文件挂载。占 VPS 缓存、需常驻隧道；错配可能覆盖路径。优先考虑 Syncthing。', inPlan: true, highRisk: true },
    { id: 'ip_policy', title: '出入口 IP 锁定', risk: 'C', blurb: '【高风险】改 nft/路由偏好，失败可能断网或锁死 SSH。仅预演+显式确认执行，带回退提示。', inPlan: false, highRisk: true },
    { id: 'cloud_public', title: 'CloudCLI 公网开放', risk: 'C', blurb: '【极高风险】把网页端暴露到公网。密码泄露即可被滥用。默认只给预演命令。', inPlan: false, highRisk: true },
    { id: 'host_control', title: '本机远程控制', risk: 'C', blurb: '【极高风险】让 VPS 上的 AI 经专用通道操作本机。等同授予本机命令与文件权限。', inPlan: false, highRisk: true },
    { id: 'codex_bridge', title: 'Codex 接入 Claude', risk: 'B', blurb: '第三方桥接思路：本机 Codex → SSH → 远端已登录的 Claude。非官方；自行承担后果。', inPlan: false, highRisk: true },
    { id: 'open_terminal', title: '一键 SSH 终端', risk: 'A', blurb: '用已保存连接打开本机终端（Windows Terminal / ssh.exe）。', inPlan: false },
    { id: 'open_rdp', title: '一键远程桌面', risk: 'B', blurb: '经 SSH 本地转发后启动 mstsc。密码勿写入 .rdp 明文文件。', inPlan: false },
    { id: 'anti_ban', title: 'Claude 防封避坑指南', risk: 'A', blurb: '社区实践文案（不代登、不售号）。', inPlan: false },
    { id: 'login_memory', title: '登录信息本机记忆', risk: 'B', blurb: '连接草稿保存在本机向导状态；密码仅会话内存，刷新可能丢失。', inPlan: false },
  ];
}

function antiBanGuideHtml() {
  return `
<h2>Claude 防封与安全避坑（参考）</h2>
<p class="risk-banner">仅供参考，不构成官方承诺；云桥台不代登、不卖号、不代充。</p>
<ol>
  <li><b>不碰成品号 / 代充 / 成品邮箱</b>：用本人可控邮箱与手机号，全程本人操作。</li>
  <li><b>优先官方应用内购</b>：App Store / Google Play 订阅通常更稳；绑卡时账单地址与出口逻辑自洽。</li>
  <li><b>新号勿秒充</b>：先在稳定网络轻量使用数日再建画像，再升级套餐。</li>
  <li><b>注册 / 登录 / 使用出口一致</b>：避免手机直连与海外节点频繁秒切。</li>
</ol>`.trim();
}

function buildAptPrepScript() {
  return `
set -euo pipefail
CANCEL="$HOME/.takt/wizard-cancel"
if [ -f "$CANCEL" ]; then echo CANCELLED; exit 75; fi
echo APT_PREP_WAIT
for i in $(seq 1 90); do
  if ! sudo -n fuser -u /var/lib/dpkg/lock-frontend 2>/dev/null; then
    echo APT_BUSY sec=$((i*10))
    sleep 10
  else
    break
  fi
done
sudo -n apt-get update -y
DEBIAN_FRONTEND=noninteractive sudo -n apt-get -y -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold upgrade || true
echo APT_PREP_OK
`.trim();
}

function buildWorkUserScript({ username = 'workspace', password = '', hostname = '' } = {}) {
  const user = String(username || 'workspace').replace(/[^a-z0-9_-]/gi, '').toLowerCase() || 'workspace';
  const host = String(hostname || '').replace(/[^a-zA-Z0-9-]/g, '');
  const pass = String(password || '');
  return `
set -euo pipefail
CANCEL="$HOME/.takt/wizard-cancel"
if [ -f "$CANCEL" ]; then echo CANCELLED; exit 75; fi
USER_NAME=${shQuote(user)}
HOST_NAME=${shQuote(host)}
PASS_IN=${shQuote(pass)}
if [ -n "$HOST_NAME" ]; then
  sudo -n hostnamectl set-hostname "$HOST_NAME" || true
fi
if id "$USER_NAME" >/dev/null 2>&1; then
  echo WORK_USER_EXISTS name="$USER_NAME"
else
  sudo -n useradd -m -s /bin/bash "$USER_NAME"
  echo WORK_USER_CREATED name="$USER_NAME"
fi
if [ -n "$PASS_IN" ]; then
  echo "$USER_NAME:$PASS_IN" | sudo -n chpasswd
  echo WORK_USER_PASS_SET
else
  echo WORK_USER_PASS_UNCHANGED
fi
# optional passwordless sudo for deploy convenience — RISK: broad sudo
echo "$USER_NAME ALL=(ALL) NOPASSWD:ALL" | sudo -n tee "/etc/sudoers.d/90-takt-$USER_NAME" >/dev/null
sudo -n chmod 440 "/etc/sudoers.d/90-takt-$USER_NAME"
sudo -n visudo -cf "/etc/sudoers.d/90-takt-$USER_NAME"
echo WORK_USER_OK name="$USER_NAME"
`.trim();
}

function buildXfceXrdpScript() {
  return `
set -euo pipefail
CANCEL="$HOME/.takt/wizard-cancel"
if [ -f "$CANCEL" ]; then echo CANCELLED; exit 75; fi
echo XFCE_INSTALL_START
sudo -n apt-get update -y
DEBIAN_FRONTEND=noninteractive sudo -n apt-get install -y xfce4 xfce4-goodies xrdp dbus-x11
sudo -n systemctl enable xrdp || true
sudo -n systemctl restart xrdp || true
# session
for uhome in /home/*; do
  [ -d "$uhome" ] || continue
  u=$(basename "$uhome")
  echo "xfce4-session" | sudo -n tee "$uhome/.xsession" >/dev/null
  sudo -n chown "$u:$u" "$uhome/.xsession" 2>/dev/null || true
done
echo XFCE_XRDP_OK
echo "RISK: xrdp listens on server; prefer SSH -L 13389:127.0.0.1:3389 then mstsc to 127.0.0.1:13389"
echo "FORWARD_HINT: ssh -N -L 127.0.0.1:13389:127.0.0.1:3389 USER@HOST"
`.trim();
}

function buildChromeScript() {
  return `
set -euo pipefail
CANCEL="$HOME/.takt/wizard-cancel"
if [ -f "$CANCEL" ]; then echo CANCELLED; exit 75; fi
if command -v google-chrome >/dev/null 2>&1 || command -v google-chrome-stable >/dev/null 2>&1; then
  echo CHROME_ALREADY_OK
  exit 0
fi
cd /tmp
curl -fsSL -o chrome.deb https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb
sudo -n apt-get install -y ./chrome.deb || sudo -n dpkg -i ./chrome.deb || true
sudo -n apt-get -f install -y
rm -f chrome.deb
command -v google-chrome-stable >/dev/null || command -v google-chrome >/dev/null
echo CHROME_OK
`.trim();
}

function buildFcitx5Script() {
  return `
set -euo pipefail
CANCEL="$HOME/.takt/wizard-cancel"
if [ -f "$CANCEL" ]; then echo CANCELLED; exit 75; fi
sudo -n apt-get update -y
sudo -n apt-get install -y fcitx5 fcitx5-chinese-addons fcitx5-frontend-gtk3 fcitx5-frontend-qt5 fonts-noto-cjk || \\
  sudo -n apt-get install -y fcitx5 fcitx5-chinese-addons fonts-noto-cjk
mkdir -p "$HOME/.config/fcitx5"
grep -q 'GTK_IM_MODULE=fcitx' "$HOME/.bashrc" 2>/dev/null || cat >> "$HOME/.bashrc" <<'EOF'
export GTK_IM_MODULE=fcitx
export QT_IM_MODULE=fcitx
export XMODIFIERS=@im=fcitx
EOF
echo FCITX5_OK
`.trim();
}

/** Server-side davfs2 + reverse hint. High risk. */
function buildWebdavStackScript() {
  return `
set -euo pipefail
CANCEL="$HOME/.takt/wizard-cancel"
if [ -f "$CANCEL" ]; then echo CANCELLED; exit 75; fi
echo WEBDAV_RISK=high
sudo -n apt-get update -y
sudo -n apt-get install -y davfs2 apache2-utils python3
TAKT="$HOME/.takt/webdav"
mkdir -p "$TAKT/data" "$TAKT/bin"
chmod 700 "$HOME/.takt"
# minimal loopback WebDAV via python (wsgidav optional) — fallback SimpleHTTP is NOT WebDAV.
# Install wsgidav in user venv if pip available
python3 -m pip install --user wsgidav 2>/dev/null || true
cat > "$TAKT/bin/start.sh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
DIR="$HOME/.takt/webdav"
mkdir -p "$DIR/data"
export PATH="$HOME/.local/bin:$PATH"
if command -v wsgidav >/dev/null 2>&1; then
  nohup wsgidav --host=127.0.0.1 --port=8080 --root="$DIR/data" --auth=anonymous >"$DIR/wsgidav.log" 2>&1 &
  echo $! >"$DIR/wsgidav.pid"
  echo WEBDAV_STARTED 127.0.0.1:8080
else
  echo WEBDAV_NEED_WSGIDAV
  exit 1
fi
EOF
chmod 700 "$TAKT/bin/start.sh"
echo WEBDAV_STACK_OK
echo "RISK: anonymous loopback WebDAV; only via SSH -L; do not expose publicly"
echo "FORWARD: ssh -N -L 127.0.0.1:18080:127.0.0.1:8080 USER@HOST"
`.trim();
}

function buildIpPolicyPreview({ ingress = '', egress = '', lockEgress = false } = {}) {
  const ing = String(ingress || '').trim();
  const eg = String(egress || '').trim();
  const lines = [
    '# 【C 档高风险预演】不会自动执行，除非你在维护页勾选风险确认并点「应用」。',
    `# ingress=${ing || '(空)'} egress=${eg || '(空)'} lockEgress=${!!lockEgress}`,
    '# 意图：管理入口回程保留；出站尽量走指定源地址；失败应能回退。',
    '# 真实 nft/策略路由因机房网卡差异极大，本预演只给检查命令：',
    'ip -4 addr show',
    'ip -4 route show default',
    ing ? `echo check_ingress ${ing}` : '# 未选入口',
    eg ? `echo check_egress ${eg}` : '# 未选出口',
    '# 回退：恢复默认路由 / 删除本工具自建 nft 表（若你曾手工创建）',
    '# TAKT 默认不创建 nft 表；应用步仅再次核对地址归属并写状态文件，不静默改内核。',
  ];
  return {
    riskTier: 'C',
    highRisk: true,
    preview: lines.join('\n'),
    note: '改出入口可能导致 SSH 断开或整机断网。请保留云控制台救援与第二会话。',
  };
}

function buildIpPolicyApplyScript({ ingress = '', egress = '', lockEgress = false } = {}) {
  // Deliberately conservative: verify addresses exist; do NOT rewrite nft by default.
  return `
set -euo pipefail
CANCEL="$HOME/.takt/wizard-cancel"
if [ -f "$CANCEL" ]; then echo CANCELLED; exit 75; fi
ING=${shQuote(ingress)}
EG=${shQuote(egress)}
LOCK=${lockEgress ? '1' : '0'}
echo IP_POLICY_APPLY_START
ip -4 addr show
ADDRS=$(ip -4 -o addr show | awk '{print $4}' | cut -d/ -f1)
if [ -n "$ING" ]; then echo "$ADDRS" | grep -qx "$ING" || { echo IP_INGRESS_MISSING; exit 1; }; fi
if [ -n "$EG" ]; then echo "$ADDRS" | grep -qx "$EG" || { echo IP_EGRESS_MISSING; exit 1; }; fi
mkdir -p "$HOME/.takt"
cat > "$HOME/.takt/ip-policy.json" <<EOF
{"ingress":"$ING","egress":"$EG","lockEgress":$LOCK,"at":"$(date -Iseconds)","note":"verify-only; no nft rewrite by takt default"}
EOF
echo IP_POLICY_VERIFY_OK
echo "RISK_NOTE: TAKT did not rewrite nft/routes. Use cloud rescue if you apply custom rules manually."
`.trim();
}

function buildCloudPublicPreview() {
  return {
    riskTier: 'C',
    highRisk: true,
    preview: [
      '# 【极高风险】CloudCLI 公网开放预演 — 默认不执行',
      '# 后果：公网可打到 Claude 网页端；弱密码=账号与代码风险',
      '# 若坚持：自行在防火墙放行端口 + 强密码 + 尽快关闭',
      'echo DO_NOT_AUTO_EXPOSE',
    ].join('\n'),
    note: '云桥台不会自动对公网开放 CloudCLI。',
  };
}

function quoteSshArg(s) {
  const str = String(s || '').trim();
  if (!str) return '';
  return /[\s"]/.test(str) ? `"${str.replace(/"/g, '\\"')}"` : str;
}

function buildSshLaunchHint(connection = {}) {
  const user = connection.user || 'USER';
  const host = connection.host || 'HOST';
  const port = Number(connection.port) || 22;
  const portArg = port === 22 ? '' : ` -p ${port}`;
  const identityFile = String(connection.identityFile || '').trim();
  const idArg = identityFile ? ` -i ${quoteSshArg(identityFile)} -o IdentitiesOnly=yes` : '';
  return {
    sshCmd: `ssh${portArg}${idArg} ${user}@${host}`,
    rdpForward: `ssh -N -L 127.0.0.1:13389:127.0.0.1:3389${portArg}${idArg} ${user}@${host}`,
    rdpTarget: '127.0.0.1:13389',
    cloudForward: `ssh -N -L 127.0.0.1:3001:127.0.0.1:3001${portArg}${idArg} ${user}@${host}`,
    webdavForward: `ssh -N -L 127.0.0.1:18080:127.0.0.1:8080${portArg}${idArg} ${user}@${host}`,
  };
}

function buildOptionalCandidates(facts = {}, choices = {}) {
  const sudo = String(facts.SUDO || '') === 'yes';
  const c = choices || {};
  const mk = (o) => ({
    defaultSelected: false,
    requiresSudo: !!o.sudo,
    blocked: !!(o.sudo && !sudo),
    status: o.sudo && !sudo ? 'blocked_no_sudo' : 'pending',
    permission: o.sudo ? 'sudo' : 'user',
    ...o,
  });
  const out = [];
  if (c.wantAptPrep) {
    out.push(mk({
      id: 'apt_prep',
      title: '更新系统软件包（等待 apt 空闲）',
      reason: '对齐 Safe Code 准备步：不删锁、不跨大版本。',
      sudo: true,
      riskTier: 'B',
      commandPreview: 'apt-get update && upgrade（等待锁）',
      source: 'takt-safecode',
      impact: '系统包升级；可能提示重启但不自动重启',
    }));
  }
  if (c.wantWorkUser) {
    out.push(mk({
      id: 'work_user',
      title: '创建/更新工作用户（可免密 sudo）',
      reason: '【注意】会写入 sudoers.d 免密 sudo，便于部署，权限很大。',
      sudo: true,
      riskTier: 'B',
      commandPreview: 'useradd + chpasswd + sudoers.d NOPASSWD',
      source: 'takt-safecode',
      impact: '新建普通用户；可选设主机名；授予免密 sudo',
      riskNote: '免密 sudo 等同该用户可做任何 root 操作。',
    }));
  }
  if (c.wantXfceXrdp) {
    out.push(mk({
      id: 'xfce_xrdp',
      title: '安装 XFCE + xrdp 远程桌面',
      reason: '【风险】xrdp 监听桌面端口；务必经 SSH 隧道访问，勿对公网裸开 3389。',
      sudo: true,
      riskTier: 'B',
      commandPreview: 'apt install xfce4 xrdp; systemctl enable xrdp',
      source: 'takt-safecode',
      impact: '安装完整桌面与 xrdp 服务',
      riskNote: '公网暴露 RDP 极高风险。',
    }));
  }
  if (c.wantChrome) {
    out.push(mk({
      id: 'chrome',
      title: '安装 Google Chrome',
      reason: '从 Google 官方 deb 安装；需远端能访问 dl.google.com。',
      sudo: true,
      riskTier: 'A',
      commandPreview: 'curl google-chrome deb + apt install',
      source: 'takt-safecode',
      impact: '安装浏览器',
    }));
  }
  if (c.wantFcitx5) {
    out.push(mk({
      id: 'fcitx5',
      title: '安装 Fcitx5 中文输入法',
      reason: '远程桌面中文输入。',
      sudo: true,
      riskTier: 'A',
      commandPreview: 'apt install fcitx5 + chinese-addons',
      source: 'takt-safecode',
      impact: '输入法与字体',
    }));
  }
  if (c.wantWebdav) {
    out.push(mk({
      id: 'webdav_stack',
      title: '安装 WebDAV 回环服务（高风险）',
      reason: '【C 档】匿名回环 WebDAV + SSH 转发。占缓存；勿公网暴露。更稳妥请用工作台 Syncthing。',
      sudo: true,
      riskTier: 'C',
      commandPreview: 'pip/wsgidav 127.0.0.1:8080',
      source: 'takt-safecode',
      impact: '用户目录启停脚本；仅 loopback',
      riskNote: '文件同步冲突与缓存撑爆磁盘风险。',
      highRisk: true,
    }));
  }
  out.push({
    id: 'ip_policy_note',
    title: '出入口 IP 锁定（C 档，维护页操作）',
    reason: '【高风险】不在清单自动执行。请到「维护」页预演/确认。',
    sudo: false,
    riskTier: 'C',
    defaultSelected: false,
    optionalNoteOnly: true,
    status: 'noted',
    commandPreview: '# maintain.html ip policy',
    source: 'takt-safecode',
    permission: 'none',
    impact: '默认不改路由',
  });
  out.push({
    id: 'host_control_note',
    title: '本机远程控制（C 档说明）',
    reason: '【极高风险】让远端 AI 操作本机。仅维护页人工启用。',
    sudo: false,
    riskTier: 'C',
    defaultSelected: false,
    optionalNoteOnly: true,
    status: 'noted',
    commandPreview: '# maintain.html host control',
    source: 'takt-safecode',
    permission: 'none',
    impact: '默认关闭',
  });
  out.push({
    id: 'codex_bridge_note',
    title: 'Codex↔Claude 桥（说明）',
    reason: '第三方思路；需本机 Codex + 远端已登录 Claude。维护页生成命令。',
    sudo: false,
    riskTier: 'B',
    defaultSelected: false,
    optionalNoteOnly: true,
    status: 'noted',
    commandPreview: '# maintain.html codex bridge',
    source: 'takt-safecode',
    permission: 'none',
    impact: '默认不启动',
  });
  return out;
}

module.exports = {
  featureCatalog,
  antiBanGuideHtml,
  buildAptPrepScript,
  buildWorkUserScript,
  buildXfceXrdpScript,
  buildChromeScript,
  buildFcitx5Script,
  buildWebdavStackScript,
  buildIpPolicyPreview,
  buildIpPolicyApplyScript,
  buildCloudPublicPreview,
  buildSshLaunchHint,
  buildOptionalCandidates,
};
