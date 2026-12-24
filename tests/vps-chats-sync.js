'use strict';
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const vpsChatsSync = require('../server/vps-chats-sync');
const envDesktop = require('../server/env-desktop');

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function tailSha(buf, end) {
  const s = Math.max(0, end - vpsChatsSync.TAIL_VERIFY_BYTES);
  return sha256(buf.subarray(s, end));
}

async function runTests() {
  // 1. validateRelPath 正负用例
  assert.equal(vpsChatsSync.validateRelPath('proj-a/11111111-1111-1111-1111-111111111111.jsonl'), 'proj-a/11111111-1111-1111-1111-111111111111.jsonl');
  assert.equal(vpsChatsSync.validateRelPath('proj-a/sess/subagents/agent-1.jsonl'), 'proj-a/sess/subagents/agent-1.jsonl');
  for (const bad of [
    '',
    '/abs/path.jsonl',
    'C:/win/a.jsonl',
    'proj/../secret.jsonl',
    'proj/.ssh/id.jsonl',
    '.hidden/a.jsonl',
    'proj\\a.jsonl',
    'proj/a.txt',
    'proj/a\nb.jsonl',
  ]) {
    assert.equal(vpsChatsSync.validateRelPath(bad), null, `should reject: ${JSON.stringify(bad)}`);
  }

  // 2. pickTransferPlan 全分支 + 兼容 chats-jsonl-slim 瘦身
  const baseItem = { rel: 'p/s.jsonl', ino: 101, size: 500, tailSha: 'abc' };
  assert.deepEqual(vpsChatsSync.pickTransferPlan(baseItem, null, false), { action: 'full', startOffset: 0 });
  assert.deepEqual(
    vpsChatsSync.pickTransferPlan(baseItem, { remoteInode: 101, remoteOffset: 500, tailSha256: 'abc' }, true),
    { action: 'skip', startOffset: 500 }
  );
  assert.deepEqual(
    vpsChatsSync.pickTransferPlan({ ...baseItem, size: 700 }, { remoteInode: 101, remoteOffset: 500, tailSha256: 'abc' }, true),
    { action: 'append', startOffset: 500 }
  );
  assert.deepEqual(
    vpsChatsSync.pickTransferPlan(baseItem, { remoteInode: 999, remoteOffset: 500, tailSha256: 'abc' }, true),
    { action: 'full', startOffset: 0 }
  );
  assert.deepEqual(
    vpsChatsSync.pickTransferPlan({ ...baseItem, tailSha: 'xyz' }, { remoteInode: 101, remoteOffset: 500, tailSha256: 'abc' }, true),
    { action: 'full', startOffset: 0 }
  );
  assert.deepEqual(
    vpsChatsSync.pickTransferPlan({ ...baseItem, size: 300 }, { remoteInode: 101, remoteOffset: 500, tailSha256: 'abc' }, true),
    { action: 'full', startOffset: 0 }
  );
  assert.deepEqual(
    vpsChatsSync.pickTransferPlan(baseItem, { remoteInode: 101, remoteOffset: 500, tailSha256: 'abc' }, false),
    { action: 'full', startOffset: 0 }
  );

  // 3. 分块断点续传 + 行边界对齐 + 本机瘦身后仍精准增量追加
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-vps-sync-test-'));
  try {
    const rel = 'proj-1/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.jsonl';
    const lines = [];
    for (let i = 0; i < 40; i += 1) {
      lines.push(JSON.stringify({ idx: i, text: 'hello-world-'.repeat(3) }) + '\n');
    }
    let remoteBuf = Buffer.from(lines.join(''), 'utf8');
    const remoteIno = 777;
    const oldMtime = Math.floor(Date.now() / 1000) - 600;
    let failOnChunkCall = 2;
    let chunkCall = 0;

    const makeRunRemote = () => async (req) => {
      if (req.kind === 'scan') {
        const off = req.prevOffsetsByRel[rel];
        const ts = (typeof off === 'number' && off > 0 && off <= remoteBuf.length) ? tailSha(remoteBuf, off) : '';
        return {
          exitCode: 0,
          stdout: 'TAKT_VPS_CHATS_SCAN_JSON:' + JSON.stringify({
            now: Math.floor(Date.now() / 1000),
            activeIds: [],
            files: [{
              rel,
              projectDir: 'proj-1',
              sessionId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
              isSubagent: false,
              isActive: false,
              size: remoteBuf.length,
              mtime: oldMtime,
              ino: remoteIno,
              tailSha: ts,
              toolResultsBytes: 0,
            }],
          }),
          stderr: '',
        };
      }
      throw new Error(`unexpected runRemote kind=${req.kind}`);
    };

    const makeFetchSlice = () => async ({ startOffset, maxChunkBytes, tmpPath }) => {
      chunkCall += 1;
      if (failOnChunkCall > 0 && chunkCall === failOnChunkCall) {
        failOnChunkCall = 0;
        throw new Error('simulated mid-transfer drop');
      }
      const limit = Math.min(remoteBuf.length, startOffset + maxChunkBytes);
      let end = limit;
      if (limit < remoteBuf.length) {
        const slice = remoteBuf.subarray(startOffset, limit);
        const nl = slice.lastIndexOf(0x0a);
        if (nl >= 0) end = startOffset + nl + 1;
      } else {
        // 模拟末尾存在未闭合半行时仅同步到最后一个 \n
        const slice = remoteBuf.subarray(startOffset, limit);
        if (slice.length > 0 && slice[slice.length - 1] !== 0x0a) {
          const nl = slice.lastIndexOf(0x0a);
          end = nl >= 0 ? (startOffset + nl + 1) : startOffset;
        }
      }
      const data = remoteBuf.subarray(startOffset, end);
      fs.writeFileSync(tmpPath, data);
      return {
        start: startOffset,
        end,
        bytes: data.length,
        fileSize: remoteBuf.length,
        mtime: oldMtime,
        ino: remoteIno,
        tailSha: end > 0 ? tailSha(remoteBuf, end) : '',
        eof: end >= remoteBuf.length,
      };
    };

    // 第 1 轮：chunk 2 故意断流，验证 chunk 1 已落盘且 state 记下断点
    const r1 = await vpsChatsSync.syncVpsChatsIncremental({
      chatsRoot: tmpDir,
      chunkBytes: 300,
      runRemote: makeRunRemote(),
      fetchSlice: makeFetchSlice(),
    });
    assert.equal(r1.errors.length, 1);
    const localFile = path.join(tmpDir, ...rel.split('/'));
    assert.ok(fs.existsSync(localFile));
    const st1 = vpsChatsSync.loadSyncState(tmpDir);
    assert.ok(st1.files[rel].remoteOffset > 0 && st1.files[rel].remoteOffset < remoteBuf.length);

    // 第 2 轮：从断点继续完成
    const r2 = await vpsChatsSync.syncVpsChatsIncremental({
      chatsRoot: tmpDir,
      chunkBytes: 300,
      runRemote: makeRunRemote(),
      fetchSlice: makeFetchSlice(),
    });
    assert.equal(r2.errors.length, 0);
    assert.deepEqual(fs.readFileSync(localFile), remoteBuf);

    // 模拟本机被 chats-jsonl-slim 瘦身后变小，同时远端追加了半行 + 完整行
    const slimLocal = Buffer.from('{"slim":true}\n', 'utf8');
    fs.writeFileSync(localFile, slimLocal);
    const partialLine = Buffer.from('{"idx":40,"part":', 'utf8');
    remoteBuf = Buffer.concat([remoteBuf, partialLine]);

    const r3 = await vpsChatsSync.syncVpsChatsIncremental({
      chatsRoot: tmpDir,
      chunkBytes: 300,
      runRemote: makeRunRemote(),
      fetchSlice: makeFetchSlice(),
    });
    assert.equal(r3.errors.length, 0);
    assert.equal(fs.readFileSync(localFile).equals(slimLocal), true, '半行不应写入');

    // 补全换行符后再次同步，应只追加这一新行而不是覆盖已瘦身的本机文件
    const finishLine = Buffer.from('"ok"}\n', 'utf8');
    remoteBuf = Buffer.concat([remoteBuf, finishLine]);
    const r4 = await vpsChatsSync.syncVpsChatsIncremental({
      chatsRoot: tmpDir,
      chunkBytes: 300,
      runRemote: makeRunRemote(),
      fetchSlice: makeFetchSlice(),
    });
    assert.equal(r4.errors.length, 0);
    assert.equal(
      fs.readFileSync(localFile).toString('utf8'),
      '{"slim":true}\n{"idx":40,"part":"ok"}\n'
    );

    // 4. offloadSessionsFromVps 三重安全铁门
    const coldRel = 'proj-1/bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb.jsonl';
    const coldBuf = Buffer.from('{"hello":"cold"}\n', 'utf8');
    const coldSha = sha256(coldBuf);
    const coldLocal = path.join(tmpDir, ...coldRel.split('/'));
    fs.mkdirSync(path.dirname(coldLocal), { recursive: true });
    fs.writeFileSync(coldLocal, coldBuf);
    let deletedRemote = false;

    const makeOffloadRunRemote = ({ isActive, badSha }) => async (req) => {
      if (req.kind === 'scan') {
        const off = req.prevOffsetsByRel[coldRel];
        const ts = (typeof off === 'number' && off > 0 && off <= coldBuf.length) ? tailSha(coldBuf, off) : '';
        return {
          exitCode: 0,
          stdout: 'TAKT_VPS_CHATS_SCAN_JSON:' + JSON.stringify({
            now: oldMtime + 600,
            activeIds: isActive ? ['bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'] : [],
            files: [{
              rel: coldRel,
              projectDir: 'proj-1',
              sessionId: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
              isSubagent: false,
              isActive,
              size: coldBuf.length,
              mtime: oldMtime,
              ino: 888,
              tailSha: ts,
              toolResultsBytes: 123,
            }],
          }),
          stderr: '',
        };
      }
      if (req.kind === 'verify') {
        return {
          exitCode: 0,
          stdout: 'TAKT_VERIFY_JSON:' + JSON.stringify({
            ok: true,
            size: coldBuf.length,
            mtime: oldMtime,
            sha256: badSha ? '0'.repeat(64) : coldSha,
            active: isActive,
            now: oldMtime + 600,
          }),
          stderr: '',
        };
      }
      if (req.kind === 'delete') {
        deletedRemote = true;
        return {
          exitCode: 0,
          stdout: 'TAKT_OFFLOAD_JSON:' + JSON.stringify({
            ok: true,
            freedBytes: coldBuf.length + 123,
            toolResultsDeleted: 2,
          }),
          stderr: '',
        };
      }
      throw new Error(`unexpected kind=${req.kind}`);
    };

    const coldFetch = async ({ startOffset, tmpPath }) => {
      const data = coldBuf.subarray(startOffset);
      fs.writeFileSync(tmpPath, data);
      return {
        start: startOffset,
        end: coldBuf.length,
        bytes: data.length,
        fileSize: coldBuf.length,
        mtime: oldMtime,
        ino: 888,
        tailSha: tailSha(coldBuf, coldBuf.length),
        eof: true,
      };
    };

    // 4a. 活跃会话拒绝
    const offActive = await vpsChatsSync.offloadSessionsFromVps({
      chatsRoot: tmpDir,
      relPaths: [coldRel],
      runRemote: makeOffloadRunRemote({ isActive: true, badSha: false }),
      fetchSlice: coldFetch,
    });
    assert.equal(offActive.ok, false);
    assert.equal(offActive.results[0].error, 'session_active');
    assert.equal(deletedRemote, false);

    // 4b. SHA256 不一致拒绝
    const offBadSha = await vpsChatsSync.offloadSessionsFromVps({
      chatsRoot: tmpDir,
      relPaths: [coldRel],
      runRemote: makeOffloadRunRemote({ isActive: false, badSha: true }),
      fetchSlice: coldFetch,
    });
    assert.equal(offBadSha.ok, false);
    assert.equal(offBadSha.results[0].error, 'hash_mismatch');
    assert.equal(deletedRemote, false);

    // 4c. 非活跃且 SHA256 完全一致 -> 放行并标记 offloadedAt
    const offOk = await vpsChatsSync.offloadSessionsFromVps({
      chatsRoot: tmpDir,
      relPaths: [coldRel],
      runRemote: makeOffloadRunRemote({ isActive: false, badSha: false }),
      fetchSlice: coldFetch,
    });
    assert.equal(offOk.ok, true);
    assert.equal(deletedRemote, true);
    const stFinal = vpsChatsSync.loadSyncState(tmpDir);
    assert.ok(stFinal.files[coldRel].offloadedAt);
    assert.equal(stFinal.files[coldRel].sha256, coldSha);

    // 5. env-desktop prune snippet 断言
    const pruneSnippet = envDesktop.buildPruneExpiredToolResultsSnippet();
    assert.match(pruneSnippet, /tool-results/);
    assert.match(pruneSnippet, /active_ids/);
    assert.match(pruneSnippet, /86400/);
    assert.doesNotMatch(pruneSnippet, /unlink[^\n]*\.jsonl/i);

    const guardApply = envDesktop.buildVpsDiskGuardApplyScript({ actions: ['cron', 'pruneNow'] });
    assert.match(guardApply, /tool-results/);
    assert.doesNotMatch(guardApply, /unlink[^\n]*\.jsonl/i);

    // 6. 并发单键状态更新互不覆盖 + 定向追平不污染全局 syncStatus
    const relA = 'proj-c/11111111-1111-1111-1111-111111111111.jsonl';
    const relB = 'proj-c/22222222-2222-2222-2222-222222222222.jsonl';
    const bufA = Buffer.from('{"a":1}\n{"a":2}\n', 'utf8');
    const bufB = Buffer.from('{"b":1}\n', 'utf8');
    let concurrentDone = false;
    let statusDuringFull = null;

    const concRunRemote = async (req) => {
      if (req.kind === 'scan') {
        return {
          exitCode: 0,
          stdout: 'TAKT_VPS_CHATS_SCAN_JSON:' + JSON.stringify({
            now: oldMtime + 600,
            activeIds: [],
            files: [
              { rel: relA, projectDir: 'proj-c', sessionId: '11111111-1111-1111-1111-111111111111', isSubagent: false, isActive: false, size: bufA.length, mtime: oldMtime, ino: 901, tailSha: '', toolResultsBytes: 0 },
              { rel: relB, projectDir: 'proj-c', sessionId: '22222222-2222-2222-2222-222222222222', isSubagent: false, isActive: false, size: bufB.length, mtime: oldMtime, ino: 902, tailSha: '', toolResultsBytes: 0 },
            ],
          }),
          stderr: '',
        };
      }
      throw new Error(`unexpected kind=${req.kind}`);
    };
    const concFetch = async ({ rel: targetRel, startOffset, maxChunkBytes, tmpPath }) => {
      const src = targetRel === relA ? bufA : bufB;
      const limit = Math.min(src.length, startOffset + maxChunkBytes);
      let end = limit;
      if (limit < src.length) {
        const nl = src.subarray(startOffset, limit).lastIndexOf(0x0a);
        if (nl >= 0) end = startOffset + nl + 1;
      }
      const data = src.subarray(startOffset, end);
      fs.writeFileSync(tmpPath, data);
      return { start: startOffset, end, bytes: data.length, fileSize: src.length, mtime: oldMtime, ino: targetRel === relA ? 901 : 902, tailSha: tailSha(src, end), eof: end >= src.length };
    };

    const fullRes = await vpsChatsSync.syncVpsChatsIncremental({
      chatsRoot: tmpDir,
      chunkBytes: 10,
      runRemote: concRunRemote,
      fetchSlice: concFetch,
      onProgress: async () => {
        if (!concurrentDone) {
          concurrentDone = true;
          // 在全量同步中途并发写入 relA 的 offloadedAt，并跑一次定向 trackStatus:false 的 relB 同步
          vpsChatsSync.updateSyncStateEntry(tmpDir, relA, (prev) => ({ ...(prev || {}), offloadedAt: '2026-12-23T13:30:00.000Z' }));
          await vpsChatsSync.syncVpsChatsIncremental({
            chatsRoot: tmpDir,
            filterRel: relB,
            trackStatus: false,
            runRemote: concRunRemote,
            fetchSlice: concFetch,
          });
          statusDuringFull = vpsChatsSync.getSyncStatus();
        }
      },
    });
    assert.equal(fullRes.ok, true);
    assert.equal(statusDuringFull.running, true, '定向追平不应把全量同步状态误置为 running=false');
    assert.equal(statusDuringFull.totalFiles, 2, '定向追平不应重置全量同步 totalFiles');
    assert.equal(vpsChatsSync.getSyncStatus().lastSummary.scanned, 2, 'lastSummary 应归属全量同步');
    // 同步结束后若 relA 被重新拉取会清除 offloadedAt；单独验证另一键 relOffload 与 relB 同时共存
    const relOff = 'proj-c/33333333-3333-3333-3333-333333333333.jsonl';
    vpsChatsSync.updateSyncStateEntry(tmpDir, relOff, () => ({ offloadedAt: '2026-12-23T13:31:00.000Z', size: 123 }));
    await vpsChatsSync.syncVpsChatsIncremental({
      chatsRoot: tmpDir,
      filterRel: relB,
      trackStatus: false,
      runRemote: concRunRemote,
      fetchSlice: concFetch,
    });
    const stAfterConc = vpsChatsSync.loadSyncState(tmpDir);
    assert.equal(stAfterConc.files[relOff].offloadedAt, '2026-12-23T13:31:00.000Z');
    assert.equal(stAfterConc.files[relB].remoteOffset, bufB.length);

    console.log('ok vps-chats-sync');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
