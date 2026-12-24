'use strict';

/**
 * Pure JSON-RPC / CLI / prompt / idle-noise / error-classification helpers
 * for server/acp-stdio-proxy.js.
 *
 * Never write diagnostic logs to stdout (JSON-RPC only).
 */

function parseProxyArgs(argv) {
  const input = Array.isArray(argv) ? argv.slice() : [];
  let ccRemote = '';
  let mountsPath = '';
  let prefsPath = '';
  let mediaBaseUrl = '';
  let rolesPath = '';
  const forward = [];
  for (let i = 0; i < input.length; i += 1) {
    const a = input[i];
    if (a === '--cc-remote' && input[i + 1] != null) {
      ccRemote = String(input[++i]);
      continue;
    }
    if (a === '--mounts' && input[i + 1] != null) {
      mountsPath = String(input[++i]);
      continue;
    }
    if (a === '--prefs' && input[i + 1] != null) {
      prefsPath = String(input[++i]);
      continue;
    }
    if (a === '--media-base-url' && input[i + 1] != null) {
      mediaBaseUrl = String(input[++i]);
      continue;
    }
    if (a === '--roles' && input[i + 1] != null) {
      rolesPath = String(input[++i]);
      continue;
    }
    if (typeof a === 'string' && a.startsWith('--cc-remote=')) {
      ccRemote = a.slice('--cc-remote='.length);
      continue;
    }
    if (typeof a === 'string' && a.startsWith('--mounts=')) {
      mountsPath = a.slice('--mounts='.length);
      continue;
    }
    if (typeof a === 'string' && a.startsWith('--prefs=')) {
      prefsPath = a.slice('--prefs='.length);
      continue;
    }
    if (typeof a === 'string' && a.startsWith('--media-base-url=')) {
      mediaBaseUrl = a.slice('--media-base-url='.length);
      continue;
    }
    if (typeof a === 'string' && a.startsWith('--roles=')) {
      rolesPath = a.slice('--roles='.length);
      continue;
    }
    forward.push(a);
  }
  return { ccRemote, mountsPath, prefsPath, mediaBaseUrl, rolesPath, forwardArgs: forward };
}

function sessionIdOf(msg) {
  if (!msg || typeof msg !== 'object') return '';
  const p = msg.params || {};
  return String(p.sessionId || p.session_id || '' || '');
}

function isAgentMessageChunk(msg) {
  if (!msg || msg.method !== 'session/update') return false;
  const update = (msg.params && (msg.params.update || msg.params)) || {};
  const kind = update.sessionUpdate || update.session_update || '';
  return kind === 'agent_message_chunk';
}

function getChunkContent(msg) {
  const update = msg.params && msg.params.update ? msg.params.update : (msg.params || {});
  return update.content;
}

function setChunkText(msg, text) {
  const srcParams = (msg && msg.params && typeof msg.params === 'object') ? msg.params : {};
  const hasUpdate = Boolean(srcParams.update && typeof srcParams.update === 'object');
  const srcUpdate = hasUpdate ? srcParams.update : srcParams;
  const srcContent = srcUpdate.content;
  let nextContent;
  if (srcContent && typeof srcContent === 'object' && !Array.isArray(srcContent)) {
    if (srcContent.type === 'text' || srcContent.text != null) {
      nextContent = { ...srcContent, type: 'text', text };
    } else {
      nextContent = { ...srcContent };
    }
  } else if (Array.isArray(srcContent)) {
    let filled = false;
    nextContent = srcContent.map((item) => {
      if (item && typeof item === 'object' && item.type === 'text') {
        const nextItem = { ...item, text: filled ? '' : text };
        filled = true;
        return nextItem;
      }
      return item;
    });
    if (!filled) nextContent.push({ type: 'text', text });
  } else {
    nextContent = { type: 'text', text };
  }
  if (hasUpdate) {
    return {
      ...msg,
      params: {
        ...srcParams,
        update: { ...srcUpdate, content: nextContent },
      },
    };
  }
  return {
    ...msg,
    params: { ...srcParams, content: nextContent },
  };
}

function extractTextFromContent(content) {
  if (content == null) return null;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((c) => (c && c.type === 'text' ? String(c.text || '') : '')).join('');
  }
  if (typeof content === 'object' && (content.type === 'text' || content.text != null)) {
    return String(content.text || '');
  }
  return null;
}

function createNdjsonFramer(onLine) {
  let chunks = [];
  let totalLen = 0;
  return {
    push(chunk) {
      const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (incoming.length === 0) return;
      let nlIdx = incoming.indexOf(0x0a);
      if (nlIdx < 0) {
        chunks.push(incoming);
        totalLen += incoming.length;
        return;
      }
      let firstLine;
      if (chunks.length === 0) {
        firstLine = incoming.subarray(0, nlIdx);
      } else {
        chunks.push(incoming.subarray(0, nlIdx));
        firstLine = Buffer.concat(chunks, totalLen + nlIdx);
        chunks = [];
        totalLen = 0;
      }
      onLine(firstLine.toString('utf8'), firstLine);
      let start = nlIdx + 1;
      while (start < incoming.length) {
        nlIdx = incoming.indexOf(0x0a, start);
        if (nlIdx < 0) {
          const rest = incoming.subarray(start);
          chunks.push(rest);
          totalLen = rest.length;
          return;
        }
        const lineBuf = incoming.subarray(start, nlIdx);
        onLine(lineBuf.toString('utf8'), lineBuf);
        start = nlIdx + 1;
      }
    },
    flush() {
      if (totalLen > 0) {
        const lineBuf = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, totalLen);
        chunks = [];
        totalLen = 0;
        onLine(lineBuf.toString('utf8'), lineBuf);
      }
    },
  };
}

function writeLine(stream, objOrText) {
  const line = typeof objOrText === 'string' ? objOrText : JSON.stringify(objOrText);
  stream.write(line.endsWith('\n') ? line : `${line}\n`);
}

function isLoopbackUrlHost(hostname) {
  const h = String(hostname || '').trim().toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
}

function normalizeConfigOptionKey(rawCid) {
  const low = String(rawCid || '').trim().toLowerCase();
  if (low === 'effort' || low === 'thought_level' || low === 'reasoning_effort') return 'effort';
  return low;
}

function cloneConfigOptions(list) {
  if (!Array.isArray(list)) return null;
  try {
    return JSON.parse(JSON.stringify(list));
  } catch {
    return null;
  }
}

function buildFallbackConfigOption(configId, value) {
  const cid = String(configId || '').trim();
  const low = cid.toLowerCase();
  const val = String(value == null ? '' : value);
  const isEffort = low === 'effort' || low === 'thought_level' || low === 'reasoning_effort';
  return {
    id: cid || (isEffort ? 'effort' : 'model'),
    category: isEffort ? 'thought_level' : (low || 'model'),
    name: isEffort ? 'Effort' : 'Model',
    type: 'select',
    option_type: 'select',
    currentValue: val,
    current_value: val,
    options: val ? [{ value: val, name: val }] : [],
  };
}

function mergeConfigOptionValue(list, configId, value) {
  const cloned = Array.isArray(list) ? (cloneConfigOptions(list) || []) : [];
  const cid = String(configId || '').trim().toLowerCase();
  if (!cid) return cloned.length ? cloned : null;
  const isEffortKey = cid === 'effort' || cid === 'thought_level' || cid === 'reasoning_effort';
  let updated = false;
  for (const opt of cloned) {
    if (!opt || typeof opt !== 'object') continue;
    const optId = String(opt.id || '').trim().toLowerCase();
    const optCat = String(opt.category || '').trim().toLowerCase();
    const matched = isEffortKey
      ? (optId === 'effort' || optId === 'thought_level' || optId === 'reasoning_effort'
        || optCat === 'thought_level' || optCat === 'reasoning_effort')
      : (optId === cid || optCat === cid);
    if (matched) {
      opt.currentValue = value;
      opt.current_value = value;
      updated = true;
    }
  }
  if (!updated && value != null) {
    cloned.push(buildFallbackConfigOption(configId, value));
  }
  return cloned.length ? cloned : null;
}

function rewriteParamsSessionId(obj, nextSid, cloneFirst = false) {
  if (!obj || typeof obj !== 'object' || !obj.params || typeof obj.params !== 'object' || !nextSid) {
    return obj;
  }
  const target = cloneFirst ? { ...obj, params: { ...obj.params } } : obj;
  const hasCamel = Object.prototype.hasOwnProperty.call(target.params, 'sessionId');
  const hasSnake = Object.prototype.hasOwnProperty.call(target.params, 'session_id');
  if (hasCamel || !hasSnake) target.params.sessionId = nextSid;
  if (hasSnake) target.params.session_id = nextSid;
  return target;
}

function buildContinuationPromptPayload(promptObj, fallbackSid = '') {
  const sid = (promptObj && promptObj.sessionId) || fallbackSid;
  return {
    jsonrpc: '2.0',
    id: promptObj.id,
    method: 'session/prompt',
    params: {
      sessionId: sid,
      prompt: [
        {
          type: 'text',
          text: '[连接短暂波动自动恢复] 刚才远端连接中断，会话已无感恢复。请先核对当前会话已有上下文与输出，不要重复已完成的文件修改或工具调用，直接承接断点继续完成刚才未完成的任务与回复。',
        },
      ],
    },
  };
}

/**
 * Safely prepend a team-roles reminder text into session/prompt params without mutating input.
 */
function injectTeamRolesPolicyIntoPrompt(msg, reminder) {
  if (!reminder || !msg || typeof msg !== 'object' || msg.method !== 'session/prompt' || !msg.params || typeof msg.params !== 'object') {
    return msg;
  }
  const nextParams = { ...msg.params };
  const prependIntoBlocks = (blocks) => {
    const arr = blocks.slice();
    const idx = arr.findIndex((b) => b && typeof b === 'object' && b.type === 'text' && typeof b.text === 'string');
    if (idx >= 0) {
      arr[idx] = { ...arr[idx], text: `${reminder}\n\n${arr[idx].text}` };
    } else {
      arr.unshift({ type: 'text', text: reminder });
    }
    return arr;
  };
  if (Array.isArray(msg.params.prompt)) {
    nextParams.prompt = prependIntoBlocks(msg.params.prompt);
    return { ...msg, params: nextParams };
  }
  if (typeof msg.params.prompt === 'string') {
    nextParams.prompt = `${reminder}\n\n${msg.params.prompt}`;
    return { ...msg, params: nextParams };
  }
  if (Array.isArray(msg.params.content)) {
    nextParams.content = prependIntoBlocks(msg.params.content);
    return { ...msg, params: nextParams };
  }
  if (typeof msg.params.content === 'string') {
    nextParams.content = `${reminder}\n\n${msg.params.content}`;
    return { ...msg, params: nextParams };
  }
  return msg;
}

/**
 * Safely append text to the target text block of a session/prompt message without mutating input.
 */
function appendTextToPromptMessage(msg, suffix) {
  if (!suffix || !msg || typeof msg !== 'object' || msg.method !== 'session/prompt' || !msg.params || typeof msg.params !== 'object') {
    return msg;
  }
  const nextParams = { ...msg.params };
  const appendIntoBlocks = (blocks) => {
    const arr = blocks.slice();
    let idx = arr.findIndex((b) => b && typeof b === 'object' && b.type === 'text' && typeof b.text === 'string' && /^\s*\/compact\s*$/i.test(b.text));
    if (idx < 0) idx = arr.findIndex((b) => b && typeof b === 'object' && b.type === 'text' && typeof b.text === 'string');
    if (idx >= 0) {
      arr[idx] = { ...arr[idx], text: `${arr[idx].text.replace(/\s+$/, '')}${suffix}` };
      return arr;
    }
    return blocks;
  };
  if (Array.isArray(msg.params.prompt)) {
    const nextPrompt = appendIntoBlocks(msg.params.prompt);
    if (nextPrompt !== msg.params.prompt) {
      nextParams.prompt = nextPrompt;
      return { ...msg, params: nextParams };
    }
    return msg;
  }
  if (typeof msg.params.prompt === 'string') {
    nextParams.prompt = `${msg.params.prompt.replace(/\s+$/, '')}${suffix}`;
    return { ...msg, params: nextParams };
  }
  if (Array.isArray(msg.params.content)) {
    const nextContent = appendIntoBlocks(msg.params.content);
    if (nextContent !== msg.params.content) {
      nextParams.content = nextContent;
      return { ...msg, params: nextParams };
    }
    return msg;
  }
  if (typeof msg.params.content === 'string') {
    nextParams.content = `${msg.params.content.replace(/\s+$/, '')}${suffix}`;
    return { ...msg, params: nextParams };
  }
  return msg;
}

const COMPACT_RETENTION_SUFFIX = ' 请输出结构化交接压缩摘要，保留以下五项：1) 核心目标；2) 已完成里程碑与实测结论；3) 已改文件精确相对路径（对照 git status --short 与 git diff --stat）；4) 未完待办与约束雷区；5) 下一步写边界。本轮仅生成精简交接摘要，严禁调用任何工具。';

function detectCompactCommand(promptTextBlocks) {
  const blocks = Array.isArray(promptTextBlocks) ? promptTextBlocks : [];
  const firstNonEmptyBlock = blocks.find((t) => String(t || '').trim().length > 0) || '';
  const isCompactCmd = /^\s*\/compact(?:\s|$)/i.test(String(firstNonEmptyBlock));
  const isBareCompactCmd = isCompactCmd
    && /^\s*\/compact\s*$/i.test(String(firstNonEmptyBlock))
    && blocks.every((t) => !String(t || '').trim() || /^\s*\/compact\s*$/i.test(String(t || '')));
  return { isCompactCmd, isBareCompactCmd };
}

const DEFAULT_DOWNLINK_TOOL_IMAGE_MAX_B64 = 65536;

function estimateBase64Bytes(b64) {
  const s = String(b64 == null ? '' : b64).replace(/\s+/g, '');
  if (!s) return 0;
  let pad = 0;
  if (s.endsWith('==')) pad = 2;
  else if (s.endsWith('=')) pad = 1;
  return Math.max(0, Math.floor((s.length * 3) / 4) - pad);
}

function formatOmittedImageText(mime, approxBytes) {
  const kb = Math.max(1, Math.round((Number(approxBytes) || 0) / 1024));
  return `[图片已由模型查看，已省略历史内嵌大图（${mime || 'image'}，约 ${kb} KB）以防会话膨胀]`;
}

function extractLargeBase64ImageInfo(node, maxB64) {
  if (!node || typeof node !== 'object' || node.type !== 'image') return null;
  if (node.source && typeof node.source === 'object' && typeof node.source.data === 'string') {
    const data = node.source.data;
    if (data.length > maxB64) {
      return {
        mime: node.source.media_type || node.source.mimeType || node.mimeType || node.media_type || 'image',
        bytes: estimateBase64Bytes(data),
      };
    }
    return null;
  }
  if (typeof node.data === 'string' && node.data.length > maxB64) {
    return {
      mime: node.mimeType || node.media_type || 'image',
      bytes: estimateBase64Bytes(node.data),
    };
  }
  return null;
}

function slimImageTree(value, maxB64, depth = 0) {
  if (depth > 10 || value == null) return { value, changed: false };
  if (typeof value === 'string') {
    if (value.length > maxB64) {
      let nextStr = value;
      let strChanged = false;
      const fullMatch = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/i.exec(nextStr);
      if (fullMatch && fullMatch[2].length > maxB64) {
        return {
          value: formatOmittedImageText(fullMatch[1], estimateBase64Bytes(fullMatch[2])),
          changed: true,
        };
      }
      if (nextStr.includes('data:image/')) {
        nextStr = nextStr.replace(/data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]{1024,})/gi, (all, mime, b64) => {
          if (b64.length > maxB64) {
            strChanged = true;
            return formatOmittedImageText(mime, estimateBase64Bytes(b64));
          }
          return all;
        });
      }
      if (nextStr.includes('"data"') && nextStr.length > maxB64) {
        nextStr = nextStr.replace(/("data"\s*:\s*")([A-Za-z0-9+/=\s]{1024,})(")/g, (all, p1, b64, p3) => {
          if (b64.length > maxB64) {
            strChanged = true;
            return `${p1}${formatOmittedImageText('image', estimateBase64Bytes(b64))}${p3}`;
          }
          return all;
        });
      }
      if (strChanged) {
        return { value: nextStr, changed: true };
      }
    }
    return { value, changed: false };
  }
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const r = slimImageTree(item, maxB64, depth + 1);
      if (r.changed) changed = true;
      return r.value;
    });
    return { value: changed ? next : value, changed };
  }
  if (typeof value !== 'object') return { value, changed: false };

  const directImg = extractLargeBase64ImageInfo(value, maxB64);
  if (directImg) {
    return {
      value: { type: 'text', text: formatOmittedImageText(directImg.mime, directImg.bytes) },
      changed: true,
    };
  }

  if (value.type === 'content' && value.content && typeof value.content === 'object') {
    const innerImg = extractLargeBase64ImageInfo(value.content, maxB64);
    if (innerImg) {
      return {
        value: {
          ...value,
          content: { type: 'text', text: formatOmittedImageText(innerImg.mime, innerImg.bytes) },
        },
        changed: true,
      };
    }
  }

  let changed = false;
  let nextObj = null;
  const keys = Object.keys(value);
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i];
    const r = slimImageTree(value[k], maxB64, depth + 1);
    if (r.changed) {
      if (!changed) {
        nextObj = { ...value };
        changed = true;
      }
      nextObj[k] = r.value;
    }
  }
  return { value: changed ? nextObj : value, changed };
}

/**
 * Strip oversized embedded base64 images from ACP downlink tool_call / tool_call_update
 * records so AionUi SQLite conversation history does not bloat to hundreds of MB,
 * while never affecting model-side image reads or markdown images in chat replies.
 */
function slimDownlinkToolCallImages(msg, opts = {}) {
  if (!msg || typeof msg !== 'object' || msg.method !== 'session/update' || !msg.params || typeof msg.params !== 'object') {
    return msg;
  }
  const update = msg.params.update;
  if (!update || typeof update !== 'object') return msg;
  const kind = update.sessionUpdate || update.session_update;
  if (kind !== 'tool_call_update' && kind !== 'tool_call') return msg;

  const maxB64 = Number.isFinite(Number(opts.maxBase64Chars)) && Number(opts.maxBase64Chars) > 0
    ? Number(opts.maxBase64Chars)
    : DEFAULT_DOWNLINK_TOOL_IMAGE_MAX_B64;

  let updateChanged = false;
  let nextUpdate = update;
  for (const field of ['rawOutput', 'raw_output', 'content', '_meta']) {
    if (update[field] === undefined) continue;
    const r = slimImageTree(update[field], maxB64, 0);
    if (r.changed) {
      if (!updateChanged) {
        nextUpdate = { ...update };
        updateChanged = true;
      }
      nextUpdate[field] = r.value;
    }
  }

  // 避免同一工具结果同时留在 raw_output/rawOutput 与 content 双份膨胀 SQLite
  const DUP_META_MIN_LEN = 2048;
  if (Array.isArray(nextUpdate.content) && nextUpdate.content.length > 0) {
    for (const k of ['raw_output', 'rawOutput']) {
      const val = nextUpdate[k];
      if (val === undefined || val === null) continue;
      try {
        const rawLen = JSON.stringify(val).length;
        if (rawLen > DUP_META_MIN_LEN) {
          const placeholder = `[已省略重复 raw_output，正文见 content，约 ${Math.max(1, Math.round(rawLen / 1024))} KB]`;
          if (!updateChanged) {
            nextUpdate = { ...update };
            updateChanged = true;
          }
          if (val && typeof val === 'object' && !Array.isArray(val)) {
            const keptPaths = {};
            let hasPath = false;
            for (const pk of ['saved_path', 'file_path', 'path']) {
              if (typeof val[pk] === 'string' && val[pk]) {
                keptPaths[pk] = val[pk];
                hasPath = true;
              }
            }
            nextUpdate[k] = hasPath ? { ...keptPaths, _cbRawOutDedup: placeholder } : placeholder;
          } else {
            nextUpdate[k] = placeholder;
          }
        }
      } catch { /* ignore */ }
    }
  }

  let metaChanged = false;
  let nextMeta = msg.params._meta;
  if (msg.params._meta !== undefined) {
    const mr = slimImageTree(msg.params._meta, maxB64, 0);
    if (mr.changed) {
      nextMeta = mr.value;
      metaChanged = true;
    }
  }

  // 避免同一工具结果同时留在 rawOutput/content 与 _meta.claudeCode.toolResponse 双份膨胀 SQLite
  const hasPrimaryResult = Boolean(
    (nextUpdate.rawOutput !== undefined && nextUpdate.rawOutput !== null)
    || (nextUpdate.raw_output !== undefined && nextUpdate.raw_output !== null)
    || (Array.isArray(nextUpdate.content) && nextUpdate.content.length > 0)
  );
  if (hasPrimaryResult && nextUpdate._meta && nextUpdate._meta.claudeCode && nextUpdate._meta.claudeCode.toolResponse !== undefined) {
    try {
      const trSerializedLen = JSON.stringify(nextUpdate._meta.claudeCode.toolResponse).length;
      if (trSerializedLen > DUP_META_MIN_LEN) {
        if (!updateChanged) {
          nextUpdate = { ...update };
          updateChanged = true;
        }
        nextUpdate._meta = {
          ...nextUpdate._meta,
          claudeCode: {
            ...nextUpdate._meta.claudeCode,
            toolResponse: `[已省略重复工具响应副本，约 ${Math.max(1, Math.round(trSerializedLen / 1024))} KB]`,
          },
        };
      }
    } catch { /* ignore */ }
  }
  if (hasPrimaryResult && nextMeta && nextMeta.claudeCode && nextMeta.claudeCode.toolResponse !== undefined) {
    try {
      const trSerializedLen = JSON.stringify(nextMeta.claudeCode.toolResponse).length;
      if (trSerializedLen > DUP_META_MIN_LEN) {
        nextMeta = {
          ...nextMeta,
          claudeCode: {
            ...nextMeta.claudeCode,
            toolResponse: `[已省略重复工具响应副本，约 ${Math.max(1, Math.round(trSerializedLen / 1024))} KB]`,
          },
        };
        metaChanged = true;
      }
    } catch { /* ignore */ }
  }

  if (!updateChanged && !metaChanged) return msg;
  const nextParams = { ...msg.params };
  if (updateChanged) nextParams.update = nextUpdate;
  if (metaChanged) nextParams._meta = nextMeta;
  return { ...msg, params: nextParams };
}

const IDLE_TEAMMATE_XML_RE = /<teammate-message[^>]*>\s*(?:idle|idle_notification)\s*<\/teammate-message>/gi;
const IDLE_LINE_PROTECT_RE = /【派单|【改完|【退单|【验收|SHA256|\/workspace\//i;
const IDLE_LINE_RE = /^\s*(?:[-*]\s*)?(?:\[[^\]]{1,48}\]\s*)?(?:(?:teammate|agent|member|成员)[^\n]{0,40}\b(?:is\s+now\s+idle|became\s+idle|is\s+idle|idle_notification|已空闲|进入空闲)\b[^\n]{0,24}|idle_notification|idle)\s*$/i;
const IDLE_MARKER_TOKEN = '__CB_IDLE_NOISE_HIT__';

function compactIdleNoiseInText(text) {
  if (typeof text !== 'string' || !text) return text;
  let hits = 0;
  const marked = text.replace(IDLE_TEAMMATE_XML_RE, (m) => {
    if (IDLE_LINE_PROTECT_RE.test(m)) return m;
    hits += 1;
    return IDLE_MARKER_TOKEN;
  });

  const lines = marked.split(/\r?\n/);
  const kept = [];
  let firstSlot = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() === IDLE_MARKER_TOKEN) {
      if (firstSlot < 0) firstSlot = kept.length;
      continue;
    }
    if (!IDLE_LINE_PROTECT_RE.test(line) && IDLE_LINE_RE.test(line)) {
      hits += 1;
      if (firstSlot < 0) firstSlot = kept.length;
      continue;
    }
    if (line.includes(IDLE_MARKER_TOKEN)) {
      const stripped = line.split(IDLE_MARKER_TOKEN).join('').trim();
      if (firstSlot < 0) firstSlot = kept.length;
      if (stripped) kept.push(stripped);
      continue;
    }
    kept.push(line);
  }

  if (hits < 2) return text;
  const summary = `[已自动折叠 ${hits} 条重复的成员空闲通知]`;
  const insertAt = firstSlot >= 0 ? firstSlot : kept.length;
  kept.splice(insertAt, 0, summary);
  return kept.join('\n').replace(/\n{3,}/g, '\n\n');
}

function compactUplinkMailboxNoise(msg) {
  if (!msg || typeof msg !== 'object' || msg.method !== 'session/prompt' || !msg.params || typeof msg.params !== 'object') {
    return msg;
  }
  const compactBlocks = (blocks) => {
    let changed = false;
    const next = blocks.map((b) => {
      if (!b || typeof b !== 'object' || b.type !== 'text' || typeof b.text !== 'string') return b;
      const compacted = compactIdleNoiseInText(b.text);
      if (compacted !== b.text) {
        changed = true;
        return { ...b, text: compacted };
      }
      return b;
    });
    return { blocks: changed ? next : blocks, changed };
  };

  let changed = false;
  const nextParams = { ...msg.params };
  if (Array.isArray(msg.params.prompt)) {
    const r = compactBlocks(msg.params.prompt);
    if (r.changed) { nextParams.prompt = r.blocks; changed = true; }
  } else if (typeof msg.params.prompt === 'string') {
    const c = compactIdleNoiseInText(msg.params.prompt);
    if (c !== msg.params.prompt) { nextParams.prompt = c; changed = true; }
  }
  if (Array.isArray(msg.params.content)) {
    const r = compactBlocks(msg.params.content);
    if (r.changed) { nextParams.content = r.blocks; changed = true; }
  } else if (typeof msg.params.content === 'string') {
    const c = compactIdleNoiseInText(msg.params.content);
    if (c !== msg.params.content) { nextParams.content = c; changed = true; }
  }
  return changed ? { ...msg, params: nextParams } : msg;
}

function extractPromptTexts(msg) {
  if (!msg || typeof msg !== 'object' || !msg.params || typeof msg.params !== 'object') return [];
  const out = [];
  const collect = (val) => {
    if (typeof val === 'string') {
      if (val) out.push(val);
    } else if (Array.isArray(val)) {
      for (const b of val) {
        if (b && typeof b === 'object' && b.type === 'text' && typeof b.text === 'string' && b.text) {
          out.push(b.text);
        }
      }
    }
  };
  collect(msg.params.prompt);
  collect(msg.params.content);
  return out;
}

const TEAM_MAILBOX_MARKER_RE = /<teammate-message\b|idle_notification|Task assigned to you|【占用(?:开始|结束)|【派单/i;

function isPureIdleNotificationPrompt(msg) {
  const texts = extractPromptTexts(msg);
  if (!texts.length) return false;
  let sawAnyNonEmpty = false;
  for (const t of texts) {
    const strippedXml = String(t).replace(IDLE_TEAMMATE_XML_RE, '');
    const lines = strippedXml.split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      sawAnyNonEmpty = true;
      if (IDLE_LINE_PROTECT_RE.test(trimmed) || !IDLE_LINE_RE.test(trimmed)) {
        return false;
      }
    }
  }
  return sawAnyNonEmpty || texts.some((t) => IDLE_TEAMMATE_XML_RE.test(String(t)));
}

function hasTeamMailboxMarker(msg) {
  const texts = extractPromptTexts(msg);
  if (!texts.length) return false;
  return texts.some((t) => TEAM_MAILBOX_MARKER_RE.test(String(t)));
}

const NON_RECOVERABLE_ERR_RE = /Authentication required|auth_required|invalid_api_key|You've hit your .* limit|rate_limit|weekly limit/i;
const RECOVERABLE_STDERR_RE = /Connection reset|Connection timed out|Broken pipe|Unterminated string|JSON Parse error|exited with code 255|ECONNRESET|EPIPE/i;
const RECOVERABLE_RPC_ERR_RE = /Claude Agent process exited unexpectedly|exited with code 255|Connection reset|Connection timed out|Incoming transport closed|Resource not found|-32002/i;
const TRANSPORT_OR_TIMEOUT_RESUME_RE = /synthetic_timeout|child_exited|child_unavailable|empty_response|write_failed|Connection reset|Connection timed out|Incoming transport closed|exited with code 255/i;

function isNonRecoverableText(text) {
  return NON_RECOVERABLE_ERR_RE.test(String(text || ''));
}

function isRecoverableStdErr(text) {
  return RECOVERABLE_STDERR_RE.test(String(text || ''));
}

function isRecoverableRpcError(text) {
  return RECOVERABLE_RPC_ERR_RE.test(String(text || ''));
}

function isTransportOrTimeoutResumeError(text) {
  return TRANSPORT_OR_TIMEOUT_RESUME_RE.test(String(text || ''));
}

function isMissingRemoteSessionError(errObj, stderrTail) {
  if (!errObj) return false;
  const errTxt = typeof errObj === 'string' ? errObj : JSON.stringify(errObj);
  if (NON_RECOVERABLE_ERR_RE.test(errTxt)) return false;
  if (typeof errObj === 'object' && Number(errObj.code) === -32002) return true;
  if (/resource not found|session not found|no conversation found/i.test(errTxt)) return true;
  if (/no conversation found with session id/i.test(String(stderrTail || ''))) return true;
  return false;
}

module.exports = {
  parseProxyArgs,
  sessionIdOf,
  isAgentMessageChunk,
  getChunkContent,
  setChunkText,
  extractTextFromContent,
  createNdjsonFramer,
  writeLine,
  isLoopbackUrlHost,
  normalizeConfigOptionKey,
  cloneConfigOptions,
  buildFallbackConfigOption,
  mergeConfigOptionValue,
  rewriteParamsSessionId,
  buildContinuationPromptPayload,
  injectTeamRolesPolicyIntoPrompt,
  appendTextToPromptMessage,
  COMPACT_RETENTION_SUFFIX,
  detectCompactCommand,
  DEFAULT_DOWNLINK_TOOL_IMAGE_MAX_B64,
  estimateBase64Bytes,
  formatOmittedImageText,
  extractLargeBase64ImageInfo,
  slimImageTree,
  slimDownlinkToolCallImages,
  compactIdleNoiseInText,
  compactUplinkMailboxNoise,
  extractPromptTexts,
  isPureIdleNotificationPrompt,
  hasTeamMailboxMarker,
  NON_RECOVERABLE_ERR_RE,
  RECOVERABLE_STDERR_RE,
  RECOVERABLE_RPC_ERR_RE,
  isNonRecoverableText,
  isRecoverableStdErr,
  isRecoverableRpcError,
  isTransportOrTimeoutResumeError,
  isMissingRemoteSessionError,
};
