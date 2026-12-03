'use strict';
/**
 * 对超大的 Claude Code 会话 .jsonl 做可逆备份瘦身：
 * 只清理最新 `/compact` 边界（compact_boundary）之前已经归档摘要的 base64 历史截图与 `api-request-blob` 冗余块，
 * 压缩边界及之后的活跃对话一字节不动；执行前必须先做完整备份并校验大小一致。
 */
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const readline = require('node:readline');
const { once } = require('node:events');

const DEFAULT_MIN_BYTES = 40 * 1024 * 1024;
const DEFAULT_MIN_IDLE_MS = 5 * 60 * 1000;
const DEFAULT_MIN_BASE64_LEN = 4096;
const DEFAULT_PLACEHOLDER = '[历史截图已归档，原图已备份至本机 .archive]';

function formatTimestampCompact(d = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

function stripImageBlocksInArray(arr, placeholder, minBase64Len) {
  let replaced = 0;
  const next = arr.map((item) => {
    if (!item || typeof item !== 'object') return item;
    if (
      item.type === 'image'
      && item.source
      && item.source.type === 'base64'
      && String(item.source.data || '').length > minBase64Len
    ) {
      replaced += 1;
      return { type: 'text', text: placeholder };
    }
    if (item.type === 'tool_result' && Array.isArray(item.content)) {
      const inner = stripImageBlocksInArray(item.content, placeholder, minBase64Len);
      if (inner.replaced > 0) {
        replaced += inner.replaced;
        return { ...item, content: inner.items };
      }
    }
    return item;
  });
  return { items: replaced > 0 ? next : arr, replaced };
}

/**
 * 仅替换单条 JSONL 记录 message.content 与 toolUseResult 中的超长 base64 图片块，保留 uuid / parentUuid / 文本结构。
 */
function stripImageBlocksInRecord(record, opts = {}) {
  const placeholder = opts.placeholder || DEFAULT_PLACEHOLDER;
  const minBase64Len = Number(opts.minBase64Len) > 0 ? Number(opts.minBase64Len) : DEFAULT_MIN_BASE64_LEN;
  if (!record || typeof record !== 'object') {
    return { record, replaced: 0 };
  }
  let replaced = 0;
  let nextRecord = record;
  if (record.message && Array.isArray(record.message.content)) {
    const res = stripImageBlocksInArray(record.message.content, placeholder, minBase64Len);
    if (res.replaced > 0) {
      replaced += res.replaced;
      nextRecord = {
        ...nextRecord,
        message: {
          ...record.message,
          content: res.items,
        },
      };
    }
  }
  if (Array.isArray(record.toolUseResult)) {
    const res = stripImageBlocksInArray(record.toolUseResult, placeholder, minBase64Len);
    if (res.replaced > 0) {
      replaced += res.replaced;
      nextRecord = { ...nextRecord, toolUseResult: res.items };
    }
  } else if (record.toolUseResult && typeof record.toolUseResult === 'object' && Array.isArray(record.toolUseResult.content)) {
    const res = stripImageBlocksInArray(record.toolUseResult.content, placeholder, minBase64Len);
    if (res.replaced > 0) {
      replaced += res.replaced;
      nextRecord = {
        ...nextRecord,
        toolUseResult: { ...record.toolUseResult, content: res.items },
      };
    }
  }
  return { record: nextRecord, replaced };
}

async function writeLineWithBackpressure(ws, line) {
  if (!ws.write(line)) {
    await once(ws, 'drain');
  }
}

async function renameWithRetry(src, dest, attempts = 3) {
  let lastErr = null;
  for (let i = 0; i < attempts; i += 1) {
    try {
      await fsp.rename(src, dest);
      return;
    } catch (e) {
      lastErr = e;
      if (i + 1 < attempts) {
        await new Promise((r) => setTimeout(r, 150));
      }
    }
  }
  throw lastErr;
}

function buildBackupPath(filePath, opts = {}) {
  const stamp = formatTimestampCompact();
  const baseName = `${path.basename(filePath)}.${stamp}.bak.jsonl`;
  const archiveDir = opts.archiveDir
    ? path.resolve(opts.archiveDir)
    : (opts.chatsRoot ? path.join(path.resolve(opts.chatsRoot), '.archive') : path.join(path.dirname(filePath), '.archive'));
  if (opts.chatsRoot) {
    const rootAbs = path.resolve(opts.chatsRoot);
    const dirRel = path.relative(rootAbs, path.dirname(filePath));
    if (dirRel && !dirRel.startsWith('..') && !path.isAbsolute(dirRel)) {
      return path.join(archiveDir, dirRel, baseName);
    }
  }
  return path.join(archiveDir, baseName);
}

/**
 * 流式两遍扫描并可逆瘦身单个超大 Claude 会话 .jsonl。
 */
async function slimSessionJsonl(filePath, opts = {}) {
  const minBytes = opts.minBytes != null ? Number(opts.minBytes) : DEFAULT_MIN_BYTES;
  const minIdleMs = opts.minIdleMs != null ? Number(opts.minIdleMs) : DEFAULT_MIN_IDLE_MS;
  const minBase64Len = opts.minBase64Len != null ? Number(opts.minBase64Len) : DEFAULT_MIN_BASE64_LEN;
  const placeholder = opts.placeholder || DEFAULT_PLACEHOLDER;

  let st;
  try {
    st = await fsp.stat(filePath);
  } catch (e) {
    return { ok: false, skipped: true, reason: 'stat_failed', error: e && e.message ? e.message : String(e) };
  }
  if (!st.isFile()) return { ok: true, skipped: true, reason: 'not_file' };
  const origBytes = st.size;
  if (origBytes < minBytes) {
    return { ok: true, skipped: true, reason: 'below_min_bytes', origBytes };
  }
  const idleMs = Date.now() - Number(st.mtimeMs || 0);
  if (minIdleMs > 0 && idleMs < minIdleMs) {
    return { ok: true, skipped: true, reason: 'recently_modified', origBytes, idleMs };
  }

  // Pass 1：流式定位最后一个 compact_boundary 行号
  let lastCompactLine = 0;
  let totalLines = 0;
  {
    const rs = fs.createReadStream(filePath, { encoding: 'utf8' });
    const rl = readline.createInterface({ input: rs, crlfDelay: Infinity });
    try {
      for await (const line of rl) {
        totalLines += 1;
        if (!line.includes('compact_boundary')) continue;
        try {
          const d = JSON.parse(line);
          if (d && d.type === 'system' && d.subtype === 'compact_boundary') {
            lastCompactLine = totalLines;
          }
        } catch { /* ignore malformed line */ }
      }
    } finally {
      rl.close();
    }
  }

  if (lastCompactLine <= 1) {
    return { ok: true, skipped: true, reason: 'no_compact_boundary', origBytes, totalLines };
  }

  // 先完整备份并校验字节大小完全一致
  const backupPath = buildBackupPath(filePath, opts);
  await fsp.mkdir(path.dirname(backupPath), { recursive: true });
  await fsp.copyFile(filePath, backupPath);
  const bakStat = await fsp.stat(backupPath);
  if (bakStat.size !== origBytes) {
    try { await fsp.unlink(backupPath); } catch { /* ignore */ }
    return {
      ok: false,
      error: `backup_size_mismatch: expected=${origBytes} actual=${bakStat.size}`,
      origBytes,
      backupPath,
    };
  }

  // Pass 2：写入临时文件（compact_boundary 之前瘦身，之后原样写出）
  const tmpPath = `${filePath}.slim.tmp`;
  let droppedBlobs = 0;
  let replacedImages = 0;
  let keptActiveLines = 0;
  let lineNum = 0;
  const ws = fs.createWriteStream(tmpPath, { encoding: 'utf8' });
  const finishPromise = new Promise((resolve, reject) => {
    ws.once('finish', resolve);
    ws.once('error', reject);
  });

  try {
    const rs2 = fs.createReadStream(filePath, { encoding: 'utf8' });
    const rl2 = readline.createInterface({ input: rs2, crlfDelay: Infinity });
    try {
      for await (const line of rl2) {
        lineNum += 1;
        if (lineNum >= lastCompactLine) {
          keptActiveLines += 1;
          await writeLineWithBackpressure(ws, line + '\n');
          continue;
        }
        if (!line) {
          await writeLineWithBackpressure(ws, '\n');
          continue;
        }
        const mightDropBlob = line.includes('"api-request-blob"');
        const mightHaveImage = line.includes('"base64"') && line.includes('"image"');
        if (!mightDropBlob && !mightHaveImage) {
          await writeLineWithBackpressure(ws, line + '\n');
          continue;
        }
        let parsed = null;
        try {
          parsed = JSON.parse(line);
        } catch {
          await writeLineWithBackpressure(ws, line + '\n');
          continue;
        }
        if (parsed && parsed.type === 'api-request-blob') {
          droppedBlobs += 1;
          continue;
        }
        const stripped = stripImageBlocksInRecord(parsed, { placeholder, minBase64Len });
        if (stripped.replaced > 0) {
          replacedImages += stripped.replaced;
          await writeLineWithBackpressure(ws, JSON.stringify(stripped.record) + '\n');
        } else {
          await writeLineWithBackpressure(ws, line + '\n');
        }
      }
    } finally {
      rl2.close();
    }
    ws.end();
    await finishPromise;
  } catch (e) {
    try { ws.destroy(); } catch { /* ignore */ }
    try { await fsp.unlink(tmpPath); } catch { /* ignore */ }
    return { ok: false, error: e && e.message ? e.message : String(e), origBytes, backupPath };
  }

  const tmpStat = await fsp.stat(tmpPath);
  if (keptActiveLines === 0 || tmpStat.size >= origBytes * 0.85) {
    try { await fsp.unlink(tmpPath); } catch { /* ignore */ }
    try { await fsp.unlink(backupPath); } catch { /* ignore */ }
    return {
      ok: true,
      skipped: true,
      reason: 'not_worth_slimming',
      origBytes,
      candidateBytes: tmpStat.size,
      keptActiveLines,
    };
  }

  try {
    await renameWithRetry(tmpPath, filePath, 3);
  } catch (e) {
    try { await fsp.unlink(tmpPath); } catch { /* ignore */ }
    return { ok: false, error: `rename_failed: ${e && e.message ? e.message : String(e)}`, origBytes, backupPath };
  }

  return {
    ok: true,
    slimmed: true,
    filePath,
    backupPath,
    origBytes,
    newBytes: tmpStat.size,
    droppedBlobs,
    replacedImages,
    lastCompactLine,
    keptActiveLines,
  };
}

/**
 * 扫描 chatsRoot 下超过阈值且闲置一段时间的 .jsonl，串行执行可逆瘦身（跳过点目录与 .archive）。
 */
async function slimChatsRootIfNeeded(chatsRoot, opts = {}) {
  const summary = { ok: true, checked: 0, slimmedCount: 0, results: [] };
  if (!chatsRoot || typeof chatsRoot !== 'string') return summary;
  const rootAbs = path.resolve(chatsRoot);
  if (!fs.existsSync(rootAbs)) return summary;

  const minBytes = opts.minBytes != null ? Number(opts.minBytes) : DEFAULT_MIN_BYTES;
  const archiveDir = opts.archiveDir || path.join(rootAbs, '.archive');
  const candidates = [];

  function walk(dir) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) {
        walk(abs);
      } else if (e.isFile() && e.name.endsWith('.jsonl') && !e.name.endsWith('.bak.jsonl')) {
        try {
          const st = fs.statSync(abs);
          if (st.size >= minBytes) candidates.push(abs);
        } catch { /* ignore */ }
      }
    }
  }

  try {
    walk(rootAbs);
    for (const file of candidates) {
      summary.checked += 1;
      const res = await slimSessionJsonl(file, {
        ...opts,
        chatsRoot: rootAbs,
        archiveDir,
      });
      summary.results.push(res);
      if (res && res.slimmed) summary.slimmedCount += 1;
    }
  } catch (e) {
    summary.ok = false;
    summary.error = e && e.message ? e.message : String(e);
  }
  return summary;
}

module.exports = {
  DEFAULT_MIN_BYTES,
  DEFAULT_MIN_IDLE_MS,
  DEFAULT_MIN_BASE64_LEN,
  DEFAULT_PLACEHOLDER,
  stripImageBlocksInRecord,
  slimSessionJsonl,
  slimChatsRootIfNeeded,
};
