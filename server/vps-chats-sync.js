'use strict';
/**
 * VPS ~/.claude/projects <-> 本机 chatsRoot 无大小上限增量追加同步与冷归档模块。
 * 核心不变量：
 * 1. 远端同步偏移仅记录在独立的 `.vps-sync-state.json`，绝不拿本机文件 st.size 当远端偏移，
 *    从而 100% 兼容 `chats-jsonl-slim.js` 对本机大 .jsonl 的可逆瘦身。
 * 2. 64 MB 分块 gzip 流式拉取，按换行符边界对齐防半行，每块落盘后立即原子更新 state，支持断点续传。
 * 3. 冷归档移出 VPS 前必须通过三重铁门：合法主 .jsonl、非活跃且距今 > 120s 无写入、
 *    定向追平后远端与本机全文件字节数与 SHA256 100% 一致。
 */
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const { once } = require('node:events');
const { Client } = require('ssh2');
const { shSingleQuote, writeJsonAtomic } = require('./utils');

const STATE_FILENAME = '.vps-sync-state.json';
const DEFAULT_CHUNK_BYTES = 64 * 1024 * 1024;
const DEFAULT_AUTOSYNC_INTERVAL_MS = 10 * 60 * 1000;
const TAIL_VERIFY_BYTES = 4096;
const COLD_DEFAULT_MIN_BYTES = 20 * 1024 * 1024;
const ACTIVE_GRACE_SEC = 120;
const EXTRA_LINE_SCAN_MAX_BYTES = 16 * 1024 * 1024;
const REMOTE_PROJECTS_ROOT_EXPR = 'os.path.expanduser("~/.claude/projects")';

const syncStatus = {
  running: false,
  startedAt: null,
  finishedAt: null,
  lastOk: null,
  lastError: null,
  currentFile: '',
  completedFiles: 0,
  totalFiles: 0,
  transferredBytes: 0,
  lastSummary: null,
};

function getSyncStatus() {
  return {
    ...syncStatus,
    intervalMs: DEFAULT_AUTOSYNC_INTERVAL_MS,
    chunkBytes: DEFAULT_CHUNK_BYTES,
    lastSummary: syncStatus.lastSummary ? { ...syncStatus.lastSummary } : null,
  };
}

function toBase64Unix(script) {
  return Buffer.from(String(script).replace(/\r\n/g, '\n'), 'utf8').toString('base64');
}

function wrapRemoteBash(script) {
  return `printf '%s' '${toBase64Unix(script)}' | base64 -d | bash`;
}

function wrapRemotePython(pyCode) {
  return `printf '%s' '${toBase64Unix(pyCode)}' | base64 -d | python3 -`;
}

/**
 * 校验并规范化相对 ~/.claude/projects 的 .jsonl 路径。
 * 拒绝空串、绝对路径、..、.ssh、隐藏目录段、反斜杠及控制字符。
 */
function validateRelPath(rawRel) {
  if (typeof rawRel !== 'string') return null;
  if (!rawRel || rawRel.includes('\\')) return null;
  for (let i = 0; i < rawRel.length; i += 1) {
    const code = rawRel.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return null;
  }
  if (/[`$"';|&<>()]/.test(rawRel)) return null;
  if (rawRel.startsWith('/') || /^[a-zA-Z]:/.test(rawRel)) return null;
  const parts = rawRel.split('/');
  if (!parts.length) return null;
  for (const seg of parts) {
    if (!seg || seg === '.' || seg === '..' || seg === '.ssh' || seg.startsWith('.')) {
      return null;
    }
  }
  const normalized = parts.join('/');
  if (!normalized.toLowerCase().endsWith('.jsonl')) return null;
  return normalized;
}

function isSubagentRel(rel) {
  return String(rel || '').split('/').includes('subagents');
}

function extractSessionInfoFromRel(rel) {
  const parts = String(rel || '').split('/');
  if (parts.length < 2) {
    const base = path.posix.basename(String(rel || ''), '.jsonl');
    return { projectDir: '', sessionId: base, isSubagent: false };
  }
  const projectDir = parts[0];
  if (parts.includes('subagents') && parts.length >= 4) {
    return { projectDir, sessionId: parts[1], isSubagent: true };
  }
  return {
    projectDir,
    sessionId: parts[parts.length - 1].slice(0, -6),
    isSubagent: false,
  };
}

function stateFilePath(chatsRoot) {
  return path.join(chatsRoot, STATE_FILENAME);
}

function emptyState() {
  return {
    version: 1,
    updatedAt: null,
    files: {},
  };
}

function loadSyncState(chatsRoot) {
  const fp = stateFilePath(chatsRoot);
  try {
    if (!fs.existsSync(fp)) return emptyState();
    const raw = fs.readFileSync(fp, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return emptyState();
    const files = parsed.files && typeof parsed.files === 'object' && !Array.isArray(parsed.files)
      ? parsed.files
      : {};
    return {
      version: 1,
      updatedAt: parsed.updatedAt || null,
      files,
    };
  } catch {
    return emptyState();
  }
}

function saveSyncStateAtomic(chatsRoot, state) {
  fs.mkdirSync(chatsRoot, { recursive: true });
  const fp = stateFilePath(chatsRoot);
  const next = {
    version: 1,
    updatedAt: new Date().toISOString(),
    files: (state && state.files && typeof state.files === 'object') ? state.files : {},
  };
  writeJsonAtomic(fp, next);
  return next;
}

/**
 * 在同一事件循环 tick 内同步完成单键读-改-写，避免并发任务拿旧整表互相覆盖。
 */
function updateSyncStateEntry(chatsRoot, rel, updater) {
  const cur = loadSyncState(chatsRoot);
  const prev = Object.prototype.hasOwnProperty.call(cur.files, rel) ? cur.files[rel] : null;
  const nextVal = typeof updater === 'function' ? updater(prev) : updater;
  if (nextVal == null) {
    delete cur.files[rel];
  } else {
    cur.files[rel] = nextVal;
  }
  return saveSyncStateAtomic(chatsRoot, cur);
}

function pickTransferPlan(remoteItem, prevEntry, localExists) {
  if (!remoteItem || !prevEntry || !localExists) {
    return { action: 'full', startOffset: 0 };
  }
  const rIno = Number(remoteItem.ino);
  const pIno = Number(prevEntry.remoteInode);
  const rSize = Number(remoteItem.size);
  const pOff = Number(prevEntry.remoteOffset);
  if (!Number.isFinite(rIno) || !Number.isFinite(pIno) || rIno !== pIno) {
    return { action: 'full', startOffset: 0 };
  }
  if (!Number.isFinite(rSize) || !Number.isFinite(pOff) || pOff < 0 || rSize < pOff) {
    return { action: 'full', startOffset: 0 };
  }
  if (pOff > 0) {
    if (!remoteItem.tailSha || !prevEntry.tailSha256 || remoteItem.tailSha !== prevEntry.tailSha256) {
      return { action: 'full', startOffset: 0 };
    }
  }
  if (rSize === pOff) {
    return { action: 'skip', startOffset: pOff };
  }
  return { action: 'append', startOffset: pOff };
}

function buildRemoteScanScript(prevOffsetsByRel) {
  const prevMap = prevOffsetsByRel && typeof prevOffsetsByRel === 'object' ? prevOffsetsByRel : {};
  const prevB64 = Buffer.from(JSON.stringify(prevMap), 'utf8').toString('base64');
  return [
    'import base64, hashlib, json, os, re, subprocess, time',
    `TAIL_LEN = ${TAIL_VERIFY_BYTES}`,
    `root = ${REMOTE_PROJECTS_ROOT_EXPR}`,
    `prev_offsets = json.loads(base64.b64decode('${prevB64}').decode('utf-8'))`,
    'now = time.time()',
    'active_ids = set()',
    'try:',
    "    ps_out = subprocess.check_output(['ps', '-eww', '-o', 'pid,user,args'], text=True, stderr=subprocess.DEVNULL, timeout=8)",
    "    uuid_re = re.compile(r'--(?:resume|session-id)=([0-9a-fA-F-]{36})')",
    '    for ln in ps_out.splitlines():',
    "        if 'claude' in ln:",
    '            for m in uuid_re.findall(ln):',
    '                active_ids.add(m.lower())',
    'except Exception:',
    '    pass',
    'tool_results_bytes = {}',
    'items = []',
    'if os.path.isdir(root):',
    '    for dp, dns, fns in os.walk(root):',
    "        dns[:] = [d for d in dns if d != '.ssh' and not d.startswith('.')]",
    "        parts = dp.replace('\\\\', '/').split('/')",
    "        if '.ssh' in parts:",
    '            continue',
    "        if os.path.basename(dp) == 'tool-results':",
    '            rel_dir = os.path.relpath(dp, root).replace(os.sep, "/")',
    '            rparts = rel_dir.split("/")',
    '            if len(rparts) >= 3:',
    '                key = rparts[0] + "/" + rparts[1]',
    '                tr_sum = 0',
    '                for tr_dp, _tr_dns, tr_fns in os.walk(dp):',
    '                    for tf in tr_fns:',
    '                        try:',
    '                            tr_sum += os.lstat(os.path.join(tr_dp, tf)).st_size',
    '                        except Exception:',
    '                            pass',
    '                tool_results_bytes[key] = tool_results_bytes.get(key, 0) + tr_sum',
    '            continue',
    '        for fn in fns:',
    "            if not fn.endswith('.jsonl'):",
    '                continue',
    '            fp = os.path.join(dp, fn)',
    '            try:',
    '                st = os.lstat(fp)',
    '                if not os.path.isfile(fp) or os.path.islink(fp):',
    '                    continue',
    '            except Exception:',
    '                continue',
    '            rel = os.path.relpath(fp, root).replace(os.sep, "/")',
    "            if rel.startswith('.') or '/.' in rel or '.ssh/' in rel:",
    '                continue',
    '            rparts = rel.split("/")',
    '            is_sub = "subagents" in rparts',
    '            proj_dir = rparts[0] if len(rparts) >= 2 else ""',
    '            if is_sub and len(rparts) >= 4:',
    '                sid = rparts[1]',
    '            else:',
    '                sid = fn[:-6]',
    '            tail_sha = ""',
    '            prev_off = prev_offsets.get(rel)',
    '            if isinstance(prev_off, int) and prev_off > 0 and prev_off <= st.st_size:',
    '                try:',
    '                    start = max(0, prev_off - TAIL_LEN)',
    '                    with open(fp, "rb") as f:',
    '                        f.seek(start)',
    '                        buf = f.read(prev_off - start)',
    '                    tail_sha = hashlib.sha256(buf).hexdigest()',
    '                except Exception:',
    '                    tail_sha = ""',
    '            tr_key = (proj_dir + "/" + sid) if proj_dir else ""',
    '            items.append({',
    '                "rel": rel,',
    '                "projectDir": proj_dir,',
    '                "sessionId": sid,',
    '                "isSubagent": is_sub,',
    '                "isActive": sid.lower() in active_ids,',
    '                "size": int(st.st_size),',
    '                "mtime": int(st.st_mtime),',
    '                "ino": int(st.st_ino),',
    '                "tailSha": tail_sha,',
    '                "toolResultsBytes": int(tool_results_bytes.get(tr_key, 0)) if not is_sub else 0,',
    '            })',
    'for it in items:',
    '    if not it["isSubagent"] and it["projectDir"]:',
    '        tr_key = it["projectDir"] + "/" + it["sessionId"]',
    '        it["toolResultsBytes"] = int(tool_results_bytes.get(tr_key, 0))',
    'print("TAKT_VPS_CHATS_SCAN_JSON:" + json.dumps({"now": int(now), "activeIds": sorted(active_ids), "files": items}, ensure_ascii=False, separators=(",", ":")))',
  ].join('\n');
}

function buildRemoteSliceGzipScript(relPath, startOffset, maxChunkBytes) {
  const safeRel = validateRelPath(relPath);
  if (!safeRel) throw new Error(`非法相对路径: ${relPath}`);
  const start = Math.max(0, Math.floor(Number(startOffset) || 0));
  const chunk = Math.max(64, Math.floor(Number(maxChunkBytes) || DEFAULT_CHUNK_BYTES));
  return [
    'import hashlib, json, os, sys, time, zlib',
    `TAIL_LEN = ${TAIL_VERIFY_BYTES}`,
    `ACTIVE_GRACE = ${ACTIVE_GRACE_SEC}`,
    `EXTRA_SCAN = ${EXTRA_LINE_SCAN_MAX_BYTES}`,
    `rel = ${JSON.stringify(safeRel)}`,
    `start = ${start}`,
    `max_chunk = ${chunk}`,
    `fp = os.path.join(${REMOTE_PROJECTS_ROOT_EXPR}, *rel.split("/"))`,
    'def emit_meta(meta):',
    '    sys.stderr.write("SLICE_META:" + json.dumps(meta, separators=(",", ":")) + "\\n")',
    '    sys.stderr.flush()',
    'def empty_gz():',
    '    co = zlib.compressobj(level=1, wbits=31)',
    '    sys.stdout.buffer.write(co.flush())',
    '    sys.stdout.buffer.flush()',
    'if not os.path.isfile(fp) or os.path.islink(fp):',
    '    sys.stderr.write("MISSING_FILE\\n")',
    '    raise SystemExit(2)',
    'st = os.lstat(fp)',
    'fsize = int(st.st_size)',
    'mtime = int(st.st_mtime)',
    'ino = int(st.st_ino)',
    'now = time.time()',
    'if start >= fsize:',
    '    tail_sha = ""',
    '    if fsize > 0:',
    '        with open(fp, "rb") as f:',
    '            s0 = max(0, fsize - TAIL_LEN)',
    '            f.seek(s0)',
    '            tail_sha = hashlib.sha256(f.read(fsize - s0)).hexdigest()',
    '    empty_gz()',
    '    emit_meta({"start": start, "end": fsize, "bytes": 0, "fileSize": fsize, "mtime": mtime, "ino": ino, "tailSha": tail_sha, "eof": True})',
    '    raise SystemExit(0)',
    'limit = min(fsize, start + max_chunk)',
    'need_nl = (limit < fsize) or ((now - mtime) < ACTIVE_GRACE)',
    'with open(fp, "rb") as f:',
    '    end = limit',
    '    if need_nl:',
    '        found = -1',
    '        pos = limit',
    '        step = 65536',
    '        while pos > start:',
    '            rd_start = max(start, pos - step)',
    '            f.seek(rd_start)',
    '            buf = f.read(pos - rd_start)',
    '            idx = buf.rfind(b"\\n")',
    '            if idx >= 0:',
    '                found = rd_start + idx + 1',
    '                break',
    '            pos = rd_start',
    '        if found > start:',
    '            end = found',
    '        elif limit < fsize:',
    '            # 单行超过 max_chunk：向右最多额外扫描 16 MB 找换行符，避免死循环。',
    '            f.seek(limit)',
    '            scan_left = min(EXTRA_SCAN, fsize - limit)',
    '            cur = limit',
    '            ext_found = -1',
    '            while scan_left > 0:',
    '                rd = f.read(min(65536, scan_left))',
    '                if not rd:',
    '                    break',
    '                idx = rd.find(b"\\n")',
    '                if idx >= 0:',
    '                    ext_found = cur + idx + 1',
    '                    break',
    '                cur += len(rd)',
    '                scan_left -= len(rd)',
    '            if ext_found > start:',
    '                end = ext_found',
    '            else:',
    '                # 超大单行仍未结束，截到 limit 确保进度可推进；仅当不在写入窗口才这样做。',
    '                end = limit if (now - mtime) >= ACTIVE_GRACE else start',
    '        else:',
    '            # 正在写入且未以换行符结尾，留待下一轮拉取。',
    '            end = start',
    '    tail_sha = ""',
    '    if end > 0:',
    '        t_start = max(0, end - TAIL_LEN)',
    '        f.seek(t_start)',
    '        tail_sha = hashlib.sha256(f.read(end - t_start)).hexdigest()',
    '    co = zlib.compressobj(level=1, wbits=31)',
    '    f.seek(start)',
    '    remain = end - start',
    '    sent = 0',
    '    while remain > 0:',
    '        chunk_buf = f.read(min(65536, remain))',
    '        if not chunk_buf:',
    '            break',
    '        out = co.compress(chunk_buf)',
    '        if out:',
    '            sys.stdout.buffer.write(out)',
    '        sent += len(chunk_buf)',
    '        remain -= len(chunk_buf)',
    '    sys.stdout.buffer.write(co.flush())',
    '    sys.stdout.buffer.flush()',
    'emit_meta({"start": start, "end": start + sent, "bytes": sent, "fileSize": fsize, "mtime": mtime, "ino": ino, "tailSha": tail_sha, "eof": (start + sent) >= fsize})',
  ].join('\n');
}

function parseSliceMeta(stderrText) {
  const lines = String(stderrText || '').split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const ln = lines[i].trim();
    if (ln.startsWith('SLICE_META:')) {
      return JSON.parse(ln.slice('SLICE_META:'.length));
    }
  }
  return null;
}

function parseTaggedJson(text, prefix) {
  const lines = String(text || '').split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const idx = lines[i].indexOf(prefix);
    if (idx >= 0) {
      return JSON.parse(lines[i].slice(idx + prefix.length));
    }
  }
  return null;
}

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    let bytes = 0;
    const rs = fs.createReadStream(filePath);
    rs.on('data', (chunk) => {
      bytes += chunk.length;
      hash.update(chunk);
    });
    rs.on('error', reject);
    rs.on('end', () => resolve({ sha256: hash.digest('hex'), bytes }));
  });
}

function unlinkSafe(p) {
  try {
    if (p && fs.existsSync(p)) fs.unlinkSync(p);
  } catch { /* ignore */ }
}

function openSshClient({ conn, sshExec, timeoutMs, sshClientFactory }) {
  const merged = sshExec && typeof sshExec.mergeConn === 'function'
    ? sshExec.mergeConn(conn || {})
    : (conn || {});
  const client = typeof sshClientFactory === 'function' ? sshClientFactory() : new Client();
  let aborted = false;
  let cfgObj = null;
  const connectPromise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      aborted = true;
      try { client.end(); } catch { /* ignore */ }
      reject(new Error(`SSH 连接/传输超时 (>${Math.round(timeoutMs / 1000)}s)`));
    }, timeoutMs);
    const doneOk = (val) => {
      if (aborted) return;
      aborted = true;
      clearTimeout(timer);
      resolve(val);
    };
    const doneErr = (err) => {
      if (aborted) return;
      aborted = true;
      clearTimeout(timer);
      try { client.end(); } catch { /* ignore */ }
      reject(err);
    };
    cfgObj = sshExec.buildSsh2ConnectConfig(merged, timeoutMs, (info) => {
      doneErr(new Error((info && info.stderr) || 'SSH 认证或主机校验失败'));
    });
    if (!cfgObj) {
      if (!aborted) doneErr(new Error('SSH 连接配置无效'));
      return;
    }
    client.on('keyboard-interactive', (_n, _i, _l, prompts, finish) => {
      if (merged.password) finish(prompts.map(() => merged.password));
      else finish(prompts.map(() => ''));
    });
    client.on('error', doneErr);
    client.on('ready', () => doneOk(client));
    try {
      client.connect(cfgObj);
    } catch (e) {
      doneErr(e);
    }
  });
  return { client, connectPromise };
}

async function streamSliceFromVps({
  conn,
  sshExec,
  rel,
  startOffset,
  maxChunkBytes,
  tmpPath,
  timeoutMs = 240000,
  sshClientFactory,
}) {
  const py = buildRemoteSliceGzipScript(rel, startOffset, maxChunkBytes);
  const remoteCmd = wrapRemotePython(py);
  fs.mkdirSync(path.dirname(tmpPath), { recursive: true });
  unlinkSafe(tmpPath);

  const merged = sshExec.mergeConn(conn || {});
  return new Promise((resolve, reject) => {
    let settled = false;
    let activeStream = null;
    let activeGunzip = null;
    let activeWs = null;
    const client = typeof sshClientFactory === 'function' ? sshClientFactory() : new Client();
    const timer = setTimeout(() => {
      fail(new Error(`分块流式拉取超时 (>${Math.round(timeoutMs / 1000)}s)`));
    }, timeoutMs);

    function finishOk(res) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { client.end(); } catch { /* ignore */ }
      resolve(res);
    }

    function fail(err) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { client.end(); } catch { /* ignore */ }
      try { if (activeStream && typeof activeStream.destroy === 'function') activeStream.destroy(); } catch { /* ignore */ }
      try { if (activeGunzip && typeof activeGunzip.destroy === 'function') activeGunzip.destroy(); } catch { /* ignore */ }
      const wsToClose = activeWs;
      const done = () => {
        unlinkSafe(tmpPath);
        reject(err);
      };
      if (wsToClose && !wsToClose.destroyed && !wsToClose.closed) {
        let called = false;
        const onceDone = () => {
          if (called) return;
          called = true;
          done();
        };
        wsToClose.once('close', onceDone);
        wsToClose.once('error', onceDone);
        try { wsToClose.destroy(); } catch { onceDone(); }
        const unlinkTimer = setTimeout(onceDone, 1000);
        if (unlinkTimer && typeof unlinkTimer.unref === 'function') unlinkTimer.unref();
      } else {
        done();
      }
    }

    const cfgObj = sshExec.buildSsh2ConnectConfig(merged, timeoutMs, (info) => {
      fail(new Error((info && info.stderr) || 'SSH 认证或主机校验失败'));
    });
    if (!cfgObj) {
      if (!settled) fail(new Error('SSH 连接配置无效'));
      return;
    }

    client.on('keyboard-interactive', (_n, _i, _l, prompts, finish) => {
      if (merged.password) finish(prompts.map(() => merged.password));
      else finish(prompts.map(() => ''));
    });
    client.on('error', fail);
    client.on('ready', () => {
      client.exec(remoteCmd, (err, stream) => {
        if (err) return fail(err);
        const gunzip = zlib.createGunzip();
        const ws = fs.createWriteStream(tmpPath);
        activeStream = stream;
        activeGunzip = gunzip;
        activeWs = ws;
        let receivedBytes = 0;
        let stderr = '';
        let streamClosed = false;
        let wsFinished = false;
        let exitCode = null;

        function maybeDone() {
          if (!streamClosed || !wsFinished) return;
          if (exitCode !== null && exitCode !== 0) {
            return fail(new Error(`远端切片脚本退出码 ${exitCode}: ${stderr.slice(-300)}`));
          }
          let meta = null;
          try { meta = parseSliceMeta(stderr); } catch (e) { return fail(e); }
          if (!meta || typeof meta.bytes !== 'number') {
            return fail(new Error(`缺少远端 SLICE_META: ${stderr.slice(-300)}`));
          }
          if (receivedBytes !== meta.bytes) {
            return fail(new Error(`分块字节数不一致: got=${receivedBytes} expect=${meta.bytes}`));
          }
          finishOk(meta);
        }

        stream.stderr.on('data', (d) => { stderr += d.toString(); });
        stream.on('error', fail);
        gunzip.on('error', fail);
        ws.on('error', fail);
        gunzip.on('data', (chunk) => { receivedBytes += chunk.length; });
        ws.on('finish', () => {
          wsFinished = true;
          maybeDone();
        });
        stream.on('close', (code) => {
          exitCode = code == null ? 0 : code;
          streamClosed = true;
          maybeDone();
        });
        stream.pipe(gunzip).pipe(ws);
      });
    });

    try {
      client.connect(cfgObj);
    } catch (e) {
      fail(e);
    }
  });
}

async function appendFileStream(srcPath, destPath) {
  await new Promise((resolve, reject) => {
    const rs = fs.createReadStream(srcPath);
    const ws = fs.createWriteStream(destPath, { flags: 'a' });
    let failed = false;
    const onErr = (e) => {
      if (failed) return;
      failed = true;
      rs.destroy();
      ws.destroy();
      reject(e);
    };
    rs.on('error', onErr);
    ws.on('error', onErr);
    ws.on('finish', () => { if (!failed) resolve(); });
    rs.pipe(ws);
  });
}

function countLocalSessions(chatsRoot) {
  let cnt = 0;
  function walk(dir) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name === '.ssh' || e.name.startsWith('.')) continue;
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) walk(abs);
      else if (e.isFile() && e.name.endsWith('.jsonl')) cnt += 1;
    }
  }
  walk(chatsRoot);
  return cnt;
}

async function defaultRunRemote(conn, sshExec, script, timeoutMs = 90000, isPython = false) {
  const cmd = isPython ? wrapRemotePython(script) : wrapRemoteBash(script);
  return sshExec.execCommand(conn, cmd, { timeoutMs });
}

async function scanRemoteFiles({ conn, sshExec, state, runRemote }) {
  const prevOffsetsByRel = {};
  const filesMap = (state && state.files) || {};
  for (const [rel, entry] of Object.entries(filesMap)) {
    if (entry && typeof entry.remoteOffset === 'number' && entry.remoteOffset > 0) {
      prevOffsetsByRel[rel] = Math.floor(entry.remoteOffset);
    }
  }
  const py = buildRemoteScanScript(prevOffsetsByRel);
  const res = runRemote
    ? await runRemote({ kind: 'scan', script: py, isPython: true, prevOffsetsByRel })
    : await defaultRunRemote(conn, sshExec, py, 90000, true);
  if (res && res.exitCode != null && res.exitCode !== 0) {
    throw new Error(`远端对话扫描失败 (exit=${res.exitCode}): ${String(res.stderr || '').slice(0, 300)}`);
  }
  const blob = `${(res && res.stdout) || ''}\n${(res && res.stderr) || ''}`;
  const parsed = parseTaggedJson(blob, 'TAKT_VPS_CHATS_SCAN_JSON:');
  if (!parsed || !Array.isArray(parsed.files)) {
    throw new Error(`未能解析远端对话清单: ${blob.slice(0, 300)}`);
  }
  return parsed;
}

/**
 * 增量流式同步 VPS ~/.claude/projects 到本机 chatsRoot（无 20 MB 上限，64 MB 分块断点续传）。
 */
async function syncVpsChatsIncremental(opts = {}) {
  const {
    conn,
    chatsRoot,
    sshExec,
    chunkBytes = DEFAULT_CHUNK_BYTES,
    maxFilesPerRun = 0,
    maxTimeMs = 0,
    filterRel = null,
    fetchSlice = null,
    runRemote = null,
    onProgress = null,
    timeoutMs = 240000,
    sshClientFactory = null,
  } = opts;

  if (!chatsRoot) throw new Error('缺少 chatsRoot');
  fs.mkdirSync(chatsRoot, { recursive: true });
  const tStart = Date.now();
  const safeFilter = filterRel ? validateRelPath(filterRel) : null;
  if (filterRel && !safeFilter) {
    throw new Error(`非法 filterRel: ${filterRel}`);
  }
  const shouldTrackStatus = opts.trackStatus != null ? !!opts.trackStatus : !safeFilter;

  if (shouldTrackStatus) {
    syncStatus.running = true;
    syncStatus.startedAt = new Date(tStart).toISOString();
    syncStatus.currentFile = '';
    syncStatus.completedFiles = 0;
    syncStatus.totalFiles = 0;
    syncStatus.transferredBytes = 0;
    syncStatus.lastError = null;
  }

  let syncedFiles = 0;
  let syncedChunks = 0;
  let totalBytes = 0;
  let skippedUnchanged = 0;
  const errors = [];

  try {
    const state = loadSyncState(chatsRoot);
    const scan = await scanRemoteFiles({ conn, sshExec, state, runRemote });

    const tasks = [];
    for (const rawItem of scan.files) {
      const rel = validateRelPath(rawItem && rawItem.rel);
      if (!rel) continue;
      if (safeFilter && rel !== safeFilter) continue;
      const item = { ...rawItem, rel };
      const localPath = path.join(chatsRoot, ...rel.split('/'));
      const localExists = fs.existsSync(localPath);
      const prev = state.files[rel] || null;
      const plan = pickTransferPlan(item, prev, localExists);
      if (plan.action === 'skip') {
        if (prev && prev.offloadedAt) {
          updateSyncStateEntry(chatsRoot, rel, (curPrev) => {
            if (!curPrev) return curPrev;
            const next = { ...curPrev };
            delete next.offloadedAt;
            return next;
          });
        }
        skippedUnchanged += 1;
        continue;
      }
      const pendingBytes = Math.max(0, Number(item.size || 0) - Number(plan.startOffset || 0));
      tasks.push({ item, localPath, plan, pendingBytes });
    }

    // 小文件优先，确保新对话秒级落盘，大文件随后分块续传。
    tasks.sort((a, b) => a.pendingBytes - b.pendingBytes || a.item.rel.localeCompare(b.item.rel));
    const limitedTasks = maxFilesPerRun > 0 ? tasks.slice(0, maxFilesPerRun) : tasks;
    if (shouldTrackStatus) syncStatus.totalFiles = limitedTasks.length;

    for (let i = 0; i < limitedTasks.length; i += 1) {
      if (maxTimeMs > 0 && (Date.now() - tStart) >= maxTimeMs) break;
      const { item, localPath, plan } = limitedTasks[i];
      const { rel } = item;
      if (shouldTrackStatus) syncStatus.currentFile = rel;
      fs.mkdirSync(path.dirname(localPath), { recursive: true });
      const tmpPath = `${localPath}.sync.tmp`;

      let curOffset = plan.action === 'append' ? plan.startOffset : 0;
      let isFirstWrite = plan.action === 'full';
      let fileTransferred = 0;
      let fileFailed = false;
      let maxChunksGuard = 0;
      const maxChunks = Math.max(64, Math.ceil(Math.max(1, item.size) / Math.max(64, chunkBytes)) + 16);

      while (maxChunksGuard < maxChunks) {
        maxChunksGuard += 1;
        if (maxTimeMs > 0 && (Date.now() - tStart) >= maxTimeMs) break;
        try {
          const meta = fetchSlice
            ? await fetchSlice({ rel, startOffset: curOffset, maxChunkBytes: chunkBytes, tmpPath, item })
            : await streamSliceFromVps({
              conn,
              sshExec,
              rel,
              startOffset: curOffset,
              maxChunkBytes: chunkBytes,
              tmpPath,
              timeoutMs,
              sshClientFactory,
            });
          const sliceBytes = Number(meta.bytes || 0);
          const nextOffset = Number(meta.end != null ? meta.end : (curOffset + sliceBytes));

          if (sliceBytes > 0) {
            if (isFirstWrite) {
              fs.renameSync(tmpPath, localPath);
              isFirstWrite = false;
            } else {
              await appendFileStream(tmpPath, localPath);
              unlinkSafe(tmpPath);
            }
            fileTransferred += sliceBytes;
            totalBytes += sliceBytes;
            syncedChunks += 1;
            if (shouldTrackStatus) syncStatus.transferredBytes = totalBytes;
          } else {
            unlinkSafe(tmpPath);
            if (isFirstWrite && Number(meta.fileSize || 0) === 0 && !fs.existsSync(localPath)) {
              fs.writeFileSync(localPath, Buffer.alloc(0));
              isFirstWrite = false;
            }
          }

          if (sliceBytes > 0 || meta.eof || (Number(meta.fileSize || 0) === 0 && nextOffset === 0)) {
            updateSyncStateEntry(chatsRoot, rel, (curPrev) => {
              const next = {
                ...(curPrev || {}),
                remoteInode: Number(meta.ino != null ? meta.ino : item.ino),
                remoteOffset: nextOffset,
                remoteSize: Number(meta.fileSize != null ? meta.fileSize : item.size),
                remoteMtime: Number(meta.mtime != null ? meta.mtime : item.mtime),
                tailSha256: String(meta.tailSha || ''),
                syncedAt: new Date().toISOString(),
              };
              delete next.offloadedAt;
              return next;
            });
          }

          curOffset = nextOffset;
          if (typeof onProgress === 'function') {
            try { await onProgress({ rel, curOffset, totalSize: Number(meta.fileSize || item.size), fileTransferred, eof: !!meta.eof }); } catch { /* ignore */ }
          }

          if (meta.eof || sliceBytes === 0) break;
        } catch (err) {
          unlinkSafe(tmpPath);
          fileFailed = true;
          errors.push({ rel, offset: curOffset, error: (err && err.message) || String(err) });
          break;
        }
      }

      if (!fileFailed && fileTransferred > 0) {
        syncedFiles += 1;
        try {
          const curEntry = loadSyncState(chatsRoot).files[rel];
          const mt = Number((curEntry && curEntry.remoteMtime) || item.mtime || 0);
          if (mt > 0 && fs.existsSync(localPath)) fs.utimesSync(localPath, mt, mt);
        } catch { /* ignore */ }
      }
      if (shouldTrackStatus) syncStatus.completedFiles = i + 1;
    }

    const summary = {
      ok: errors.length === 0 || syncedFiles > 0 || skippedUnchanged === scan.files.length,
      chatsRoot,
      syncedFiles,
      syncedChunks,
      bytes: totalBytes,
      scanned: scan.files.length,
      skippedUnchanged,
      errors,
      syncedAt: new Date().toISOString(),
      totalSessions: countLocalSessions(chatsRoot),
    };
    if (shouldTrackStatus) {
      syncStatus.finishedAt = summary.syncedAt;
      syncStatus.lastOk = summary.ok;
      syncStatus.lastError = errors.length ? errors[0].error : null;
      syncStatus.currentFile = '';
      syncStatus.lastSummary = summary;
    }
    return summary;
  } catch (e) {
    const errMsg = (e && e.message) || String(e);
    if (shouldTrackStatus) {
      syncStatus.finishedAt = new Date().toISOString();
      syncStatus.lastOk = false;
      syncStatus.lastError = errMsg;
      syncStatus.currentFile = '';
    }
    throw e;
  } finally {
    if (shouldTrackStatus) syncStatus.running = false;
  }
}

function listLocalLargeMainJsonl(chatsRoot, minBytes) {
  const out = [];
  function walk(dir, relPrefix) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name.startsWith('.') || e.name === '.ssh' || e.name === '.archive' || e.name === 'node-1' || e.name.startsWith('_vps_large_backup_')) {
        continue;
      }
      const abs = path.join(dir, e.name);
      const rel = relPrefix ? `${relPrefix}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (e.name === 'subagents' || e.name === 'tool-results') continue;
        walk(abs, rel);
      } else if (e.isFile() && e.name.endsWith('.jsonl')) {
        const safe = validateRelPath(rel);
        if (!safe || isSubagentRel(safe)) continue;
        let st;
        try { st = fs.statSync(abs); } catch { continue; }
        if (st.size < minBytes) continue;
        const info = extractSessionInfoFromRel(safe);
        out.push({
          rel: safe,
          projectDir: info.projectDir,
          sessionId: info.sessionId,
          localSize: st.size,
          localSizeMb: Number((st.size / 1048576).toFixed(1)),
          localMtime: Math.floor(st.mtimeMs / 1000),
        });
      }
    }
  }
  walk(chatsRoot, '');
  return out;
}

async function listArchiveCandidates({
  conn,
  chatsRoot,
  sshExec,
  minBytes = COLD_DEFAULT_MIN_BYTES,
  runRemote = null,
}) {
  const state = loadSyncState(chatsRoot);
  const scan = await scanRemoteFiles({ conn, sshExec, state, runRemote });
  const remoteRelSet = new Set();
  const remoteLarge = [];

  for (const rawItem of scan.files) {
    const rel = validateRelPath(rawItem && rawItem.rel);
    if (!rel) continue;
    remoteRelSet.add(rel);
    if (rawItem.isSubagent) continue;
    const size = Number(rawItem.size || 0);
    if (size < minBytes) continue;
    const localPath = path.join(chatsRoot, ...rel.split('/'));
    const localExists = fs.existsSync(localPath);
    let localSize = 0;
    if (localExists) {
      try { localSize = fs.statSync(localPath).size; } catch { localSize = 0; }
    }
    const prev = state.files[rel] || null;
    const syncedComplete = Boolean(
      localExists
      && prev
      && Number(prev.remoteInode) === Number(rawItem.ino)
      && Number(prev.remoteOffset) >= size
      && (!rawItem.tailSha || rawItem.tailSha === prev.tailSha256)
    );
    remoteLarge.push({
      rel,
      projectDir: rawItem.projectDir || '',
      sessionId: rawItem.sessionId || '',
      size,
      sizeMb: Number((size / 1048576).toFixed(1)),
      mtime: Number(rawItem.mtime || 0),
      isActive: !!rawItem.isActive,
      localExists,
      localSize,
      localSizeMb: Number((localSize / 1048576).toFixed(1)),
      syncedComplete,
      toolResultsBytes: Number(rawItem.toolResultsBytes || 0),
      toolResultsMb: Number((Number(rawItem.toolResultsBytes || 0) / 1048576).toFixed(1)),
    });
  }
  remoteLarge.sort((a, b) => b.size - a.size);

  const localLarge = listLocalLargeMainJsonl(chatsRoot, minBytes);
  const offloadedOnly = localLarge
    .filter((f) => !remoteRelSet.has(f.rel))
    .map((f) => ({
      ...f,
      offloadedAt: (state.files[f.rel] && state.files[f.rel].offloadedAt) || null,
      sha256: (state.files[f.rel] && state.files[f.rel].sha256) || null,
    }))
    .sort((a, b) => b.localSize - a.localSize);

  return {
    ok: true,
    chatsRoot,
    minBytes,
    remoteLarge,
    offloadedOnly,
  };
}

/**
 * 安全移出已校验备份的冷对话（三重铁门）。
 */
async function offloadSessionsFromVps({
  conn,
  chatsRoot,
  sshExec,
  relPaths,
  runRemote = null,
  fetchSlice = null,
  chunkBytes = DEFAULT_CHUNK_BYTES,
}) {
  const list = Array.isArray(relPaths) ? relPaths : [];
  const state = loadSyncState(chatsRoot);
  const results = [];
  let totalFreedBytes = 0;

  for (const rawRel of list) {
    const rel = validateRelPath(rawRel);
    if (!rel || isSubagentRel(rel)) {
      results.push({ rel: String(rawRel || ''), ok: false, error: 'invalid_rel_path' });
      continue;
    }
    const { projectDir, sessionId } = extractSessionInfoFromRel(rel);
    const localPath = path.join(chatsRoot, ...rel.split('/'));

    // 铁门 1 & 2：实时扫描远端进程与 mtime。
    const preScan = await scanRemoteFiles({ conn, sshExec, state, runRemote });
    const target = preScan.files.find((f) => validateRelPath(f && f.rel) === rel);
    if (!target) {
      results.push({ rel, ok: false, error: 'remote_missing' });
      continue;
    }
    const nowSec = Number(preScan.now || Math.floor(Date.now() / 1000));
    if (target.isActive) {
      results.push({ rel, ok: false, error: 'session_active' });
      continue;
    }
    if ((nowSec - Number(target.mtime || 0)) < ACTIVE_GRACE_SEC) {
      results.push({ rel, ok: false, error: 'recently_written' });
      continue;
    }

    // 铁门 3a：先定向增量追平到本机（隔离全局 syncStatus，不干扰后台全量同步显示）。
    await syncVpsChatsIncremental({
      conn,
      chatsRoot,
      sshExec,
      chunkBytes,
      filterRel: rel,
      trackStatus: false,
      fetchSlice,
      runRemote,
    });
    if (!fs.existsSync(localPath)) {
      results.push({ rel, ok: false, error: 'local_backup_missing' });
      continue;
    }

    // 铁门 3b：比对远端与本机全文件字节数和 SHA256。
    const localMeta = await sha256File(localPath);
    const remoteMetaPy = [
      'import hashlib, json, os, re, subprocess, time',
      `rel = ${JSON.stringify(rel)}`,
      `fp = os.path.join(${REMOTE_PROJECTS_ROOT_EXPR}, *rel.split("/"))`,
      `sid = ${JSON.stringify(sessionId)}`,
      'active = False',
      'try:',
      "    ps_out = subprocess.check_output(['ps', '-eww', '-o', 'pid,user,args'], text=True, stderr=subprocess.DEVNULL, timeout=8)",
      "    for ln in ps_out.splitlines():",
      "        if 'claude' in ln and sid.lower() in ln.lower():",
      '            active = True; break',
      'except Exception:',
      '    pass',
      'if not os.path.isfile(fp) or os.path.islink(fp):',
      '    print("TAKT_VERIFY_JSON:" + json.dumps({"ok": False, "error": "missing"}))',
      '    raise SystemExit(0)',
      'st = os.lstat(fp)',
      'h = hashlib.sha256()',
      'with open(fp, "rb") as f:',
      '    while True:',
      '        b = f.read(1048576)',
      '        if not b: break',
      '        h.update(b)',
      'print("TAKT_VERIFY_JSON:" + json.dumps({"ok": True, "size": int(st.st_size), "mtime": int(st.st_mtime), "sha256": h.hexdigest(), "active": active, "now": int(time.time())}))',
    ].join('\n');

    const vr = runRemote
      ? await runRemote({ kind: 'verify', rel, script: remoteMetaPy, isPython: true })
      : await defaultRunRemote(conn, sshExec, remoteMetaPy, 180000, true);
    const vJson = parseTaggedJson(`${(vr && vr.stdout) || ''}\n${(vr && vr.stderr) || ''}`, 'TAKT_VERIFY_JSON:');
    if (!vJson || !vJson.ok) {
      results.push({ rel, ok: false, error: (vJson && vJson.error) || 'remote_verify_failed' });
      continue;
    }
    if (vJson.active) {
      results.push({ rel, ok: false, error: 'session_active' });
      continue;
    }
    if ((Number(vJson.now || nowSec) - Number(vJson.mtime || 0)) < ACTIVE_GRACE_SEC) {
      results.push({ rel, ok: false, error: 'recently_written' });
      continue;
    }
    if (Number(vJson.size) !== localMeta.bytes || String(vJson.sha256 || '').toLowerCase() !== localMeta.sha256.toLowerCase()) {
      results.push({
        rel,
        ok: false,
        error: 'hash_mismatch',
        remoteSize: Number(vJson.size),
        localSize: localMeta.bytes,
      });
      continue;
    }

    // 校验 100% 通过：删除远端主 .jsonl 及同会话 tool-results/ 内普通文件。
    const delPy = [
      'import hashlib, json, os, shutil',
      `rel = ${JSON.stringify(rel)}`,
      `proj_dir = ${JSON.stringify(projectDir)}`,
      `sid = ${JSON.stringify(sessionId)}`,
      `expect_size = ${localMeta.bytes}`,
      `expect_sha = ${JSON.stringify(localMeta.sha256)}`,
      `root = ${REMOTE_PROJECTS_ROOT_EXPR}`,
      'fp = os.path.join(root, *rel.split("/"))',
      'freed = 0',
      'if not os.path.isfile(fp) or os.path.islink(fp):',
      '    print("TAKT_OFFLOAD_JSON:" + json.dumps({"ok": False, "error": "missing"}))',
      '    raise SystemExit(0)',
      'st = os.lstat(fp)',
      'if int(st.st_size) != expect_size:',
      '    print("TAKT_OFFLOAD_JSON:" + json.dumps({"ok": False, "error": "size_changed"}))',
      '    raise SystemExit(0)',
      'h = hashlib.sha256()',
      'with open(fp, "rb") as f:',
      '    while True:',
      '        b = f.read(1048576)',
      '        if not b: break',
      '        h.update(b)',
      'if h.hexdigest() != expect_sha:',
      '    print("TAKT_OFFLOAD_JSON:" + json.dumps({"ok": False, "error": "hash_changed"}))',
      '    raise SystemExit(0)',
      'os.unlink(fp)',
      'freed += int(st.st_size)',
      'tr_dir = os.path.join(root, proj_dir, sid, "tool-results") if (proj_dir and sid) else ""',
      'tr_del = 0',
      'if tr_dir and os.path.isdir(tr_dir) and not os.path.islink(tr_dir):',
      '    for rdp, _dns, fns in os.walk(tr_dir, followlinks=False):',
      '        for fn in fns:',
      '            tf = os.path.join(rdp, fn)',
      '            try:',
      '                tst = os.lstat(tf)',
      '                if os.path.isfile(tf) and not os.path.islink(tf):',
      '                    os.unlink(tf)',
      '                    freed += int(tst.st_size)',
      '                    tr_del += 1',
      '            except Exception:',
      '                pass',
      'print("TAKT_OFFLOAD_JSON:" + json.dumps({"ok": True, "freedBytes": freed, "toolResultsDeleted": tr_del}))',
    ].join('\n');

    const dr = runRemote
      ? await runRemote({ kind: 'delete', rel, script: delPy, isPython: true, projectDir, sessionId, expectSha: localMeta.sha256, expectSize: localMeta.bytes })
      : await defaultRunRemote(conn, sshExec, delPy, 180000, true);
    const dJson = parseTaggedJson(`${(dr && dr.stdout) || ''}\n${(dr && dr.stderr) || ''}`, 'TAKT_OFFLOAD_JSON:');
    if (!dJson || !dJson.ok) {
      results.push({ rel, ok: false, error: (dJson && dJson.error) || 'remote_delete_failed' });
      continue;
    }

    updateSyncStateEntry(chatsRoot, rel, (curPrev) => ({
      ...(curPrev || {}),
      offloadedAt: new Date().toISOString(),
      sha256: localMeta.sha256,
      size: localMeta.bytes,
    }));
    const freed = Number(dJson.freedBytes || localMeta.bytes);
    totalFreedBytes += freed;
    results.push({
      rel,
      ok: true,
      freedBytes: freed,
      freedMb: Number((freed / 1048576).toFixed(1)),
      toolResultsDeleted: Number(dJson.toolResultsDeleted || 0),
    });
  }

  let disk = null;
  if (!runRemote) {
    try {
      const dfRes = await defaultRunRemote(conn, sshExec, "df -Pm / | awk 'NR==2 {print $2,$3,$4,$5}'", 15000, false);
      const parts = String(dfRes.stdout || '').trim().split(/\s+/);
      if (parts.length >= 4) {
        disk = {
          totalMb: Number(parts[0]) || 0,
          usedMb: Number(parts[1]) || 0,
          availMb: Number(parts[2]) || 0,
          usePct: Number(String(parts[3]).replace('%', '')) || 0,
        };
      }
    } catch { /* ignore */ }
  }

  return {
    ok: results.every((r) => r.ok),
    freedBytes: totalFreedBytes,
    freedMb: Number((totalFreedBytes / 1048576).toFixed(1)),
    results,
    disk,
  };
}

function streamGzipPushToVps({ conn, sshExec, localPath, rel, timeoutMs = 600000, sshClientFactory }) {
  const safeRel = validateRelPath(rel);
  if (!safeRel) throw new Error(`非法相对路径: ${rel}`);
  const remoteAbs = `$HOME/.claude/projects/${safeRel}`;
  const relFromHome = remoteAbs.slice('$HOME/'.length);
  const relTmpFromHome = `${relFromHome}.restore.tmp`;
  const relDirFromHome = path.posix.dirname(relFromHome);
  const remoteDir = `"$HOME"/${shSingleQuote(relDirFromHome)}`;
  const remoteTmp = `"$HOME"/${shSingleQuote(relTmpFromHome)}`;
  const sh = [
    'set -euo pipefail',
    `mkdir -p -- ${remoteDir}`,
    `gunzip -c > ${remoteTmp}`,
    `stat -c '%s %Y %i' -- ${remoteTmp}`,
    `sha256sum -- ${remoteTmp}`,
  ].join('\n');
  const remoteCmd = wrapRemoteBash(sh);
  const merged = sshExec.mergeConn(conn || {});

  return new Promise((resolve, reject) => {
    let settled = false;
    let activeStream = null;
    let activeRs = null;
    let activeGz = null;
    const client = typeof sshClientFactory === 'function' ? sshClientFactory() : new Client();
    const timer = setTimeout(() => fail(new Error('流式推回 VPS 超时')), timeoutMs);

    function ok(val) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { client.end(); } catch { /* ignore */ }
      resolve(val);
    }

    function fail(err) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { if (activeRs && typeof activeRs.destroy === 'function') activeRs.destroy(); } catch { /* ignore */ }
      try { if (activeGz && typeof activeGz.destroy === 'function') activeGz.destroy(); } catch { /* ignore */ }
      try { if (activeStream && typeof activeStream.destroy === 'function') activeStream.destroy(); } catch { /* ignore */ }
      try { client.end(); } catch { /* ignore */ }
      reject(err);
    }

    const cfgObj = sshExec.buildSsh2ConnectConfig(merged, timeoutMs, (info) => {
      fail(new Error((info && info.stderr) || 'SSH 认证或主机校验失败'));
    });
    if (!cfgObj) {
      if (!settled) fail(new Error('SSH 连接配置无效'));
      return;
    }
    client.on('keyboard-interactive', (_n, _i, _l, prompts, finish) => {
      if (merged.password) finish(prompts.map(() => merged.password));
      else finish(prompts.map(() => ''));
    });
    client.on('error', fail);
    client.on('ready', () => {
      client.exec(remoteCmd, (err, stream) => {
        if (err) return fail(err);
        activeStream = stream;
        let stdout = '';
        let stderr = '';
        stream.on('data', (d) => { stdout += d.toString(); });
        stream.stderr.on('data', (d) => { stderr += d.toString(); });
        stream.on('error', fail);
        stream.on('close', (code) => {
          if (code && code !== 0) {
            return fail(new Error(`远端接收失败 (exit=${code}): ${stderr.slice(-300)}`));
          }
          const lines = stdout.trim().split(/\r?\n/);
          const stParts = String(lines[0] || '').trim().split(/\s+/);
          const shaParts = String(lines[1] || '').trim().split(/\s+/);
          ok({
            remoteSize: Number(stParts[0]),
            remoteMtime: Number(stParts[1]),
            remoteInode: Number(stParts[2]),
            remoteSha: String(shaParts[0] || '').toLowerCase(),
          });
        });
        const rs = fs.createReadStream(localPath);
        const gz = zlib.createGzip({ level: 1 });
        activeRs = rs;
        activeGz = gz;
        rs.on('error', fail);
        gz.on('error', fail);
        rs.pipe(gz).pipe(stream);
      });
    });
    try {
      client.connect(cfgObj);
    } catch (e) {
      fail(e);
    }
  });
}

async function restoreSessionToVps({
  conn,
  chatsRoot,
  sshExec,
  relPath,
  runRemote = null,
  pushFile = null,
  sshClientFactory = null,
}) {
  const rel = validateRelPath(relPath);
  if (!rel || isSubagentRel(rel)) {
    throw new Error('非法会话相对路径');
  }
  const localPath = path.join(chatsRoot, ...rel.split('/'));
  if (!fs.existsSync(localPath)) {
    throw new Error(`本机备份不存在: ${rel}`);
  }
  const localMeta = await sha256File(localPath);
  const pushed = pushFile
    ? await pushFile({ rel, localPath, localMeta })
    : await streamGzipPushToVps({ conn, sshExec, localPath, rel, sshClientFactory });

  const remoteAbs = `$HOME/.claude/projects/${rel}`;
  const remoteTmp = `${remoteAbs}.restore.tmp`;

  if (
    Number(pushed.remoteSize) !== localMeta.bytes
    || String(pushed.remoteSha || '').toLowerCase() !== localMeta.sha256.toLowerCase()
  ) {
    if (!runRemote) {
      try { await defaultRunRemote(conn, sshExec, `rm -f "${remoteTmp}"`, 15000, false); } catch { /* ignore */ }
    }
    throw new Error(`推回校验不一致: local=${localMeta.bytes}/${localMeta.sha256.slice(0, 12)} remote=${pushed.remoteSize}/${String(pushed.remoteSha || '').slice(0, 12)}`);
  }

  const mvScript = [
    'set -euo pipefail',
    `mv -f "${remoteTmp}" "${remoteAbs}"`,
    `stat -c '%s %Y %i' -- "${remoteAbs}"`,
  ].join('\n');
  const mvRes = runRemote
    ? await runRemote({ kind: 'restore_mv', rel, script: mvScript, isPython: false })
    : await defaultRunRemote(conn, sshExec, mvScript, 30000, false);
  if (mvRes && mvRes.exitCode != null && mvRes.exitCode !== 0) {
    throw new Error(`远端原子落位失败: ${String(mvRes.stderr || '').slice(0, 200)}`);
  }

  const parts = String((mvRes && mvRes.stdout) || '').trim().split(/\s+/);
  // 推回成功后标记新的 inode 与偏移（尾部 sha 置空，下轮扫描会自动回填，不影响一致性）。
  updateSyncStateEntry(chatsRoot, rel, () => ({
    remoteInode: Number(parts[2]) || Number(pushed.remoteInode) || 0,
    remoteOffset: localMeta.bytes,
    remoteSize: localMeta.bytes,
    remoteMtime: Number(parts[1]) || Number(pushed.remoteMtime) || Math.floor(Date.now() / 1000),
    tailSha256: '',
    syncedAt: new Date().toISOString(),
  }));

  return {
    ok: true,
    rel,
    bytes: localMeta.bytes,
    mb: Number((localMeta.bytes / 1048576).toFixed(1)),
    sha256: localMeta.sha256,
  };
}

module.exports = {
  STATE_FILENAME,
  DEFAULT_CHUNK_BYTES,
  DEFAULT_AUTOSYNC_INTERVAL_MS,
  TAIL_VERIFY_BYTES,
  COLD_DEFAULT_MIN_BYTES,
  ACTIVE_GRACE_SEC,
  getSyncStatus,
  validateRelPath,
  shSingleQuote,
  loadSyncState,
  saveSyncStateAtomic,
  updateSyncStateEntry,
  pickTransferPlan,
  buildRemoteScanScript,
  buildRemoteSliceGzipScript,
  parseSliceMeta,
  syncVpsChatsIncremental,
  listArchiveCandidates,
  offloadSessionsFromVps,
  restoreSessionToVps,
  streamSliceFromVps,
};
