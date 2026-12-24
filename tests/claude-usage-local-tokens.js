#!/usr/bin/env node
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { countLocalTokens, countLocalTokensAsync } = require('../server/claude-usage');

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-local-tok-'));
  try {
    const nowIso = new Date().toISOString();
    const recentFile = path.join(tmp, 'recent.jsonl');
    const oldFile = path.join(tmp, 'old.jsonl');

    const linesRecent = [
      JSON.stringify({
        timestamp: nowIso,
        message: { model: 'claude-sonnet', usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 20 } },
      }),
      JSON.stringify({
        timestamp: nowIso,
        message: { model: 'claude-opus', usage: { input_tokens: 200, output_tokens: 80, cache_creation_input_tokens: 10 } },
      }),
    ];
    fs.writeFileSync(recentFile, linesRecent.join('\n') + '\n', 'utf8');

    // File with mtime 8 days ago (and old timestamp inside) should be ignored by both sync and async
    const eightDaysAgo = new Date(Date.now() - 8 * 24 * 3600 * 1000);
    fs.writeFileSync(oldFile, JSON.stringify({
      timestamp: eightDaysAgo.toISOString(),
      message: { model: 'claude-old', usage: { input_tokens: 9999, output_tokens: 9999 } },
    }) + '\n', 'utf8');
    fs.utimesSync(oldFile, eightDaysAgo, eightDaysAgo);

    const syncRes = countLocalTokens(tmp);
    const asyncRes1 = await countLocalTokensAsync(tmp);
    assert.equal(asyncRes1.fiveHour.turns, syncRes.fiveHour.turns);
    assert.equal(asyncRes1.fiveHour.turns, 2);
    assert.equal(asyncRes1.sevenDay.total, syncRes.sevenDay.total);
    assert.equal(asyncRes1.sevenDay.total, 460);

    // Second call hits file mtime/size cache and produces identical totals
    const asyncRes2 = await countLocalTokensAsync(tmp);
    assert.equal(asyncRes2.fiveHour.turns, 2);
    assert.equal(asyncRes2.sevenDay.total, 460);

    console.log(JSON.stringify({ ok: true, turns: asyncRes2.fiveHour.turns, total: asyncRes2.sevenDay.total }));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
