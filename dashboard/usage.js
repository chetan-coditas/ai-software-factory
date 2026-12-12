'use strict';

// Token and call counts for the Factory Floor report.
//
// opencode keeps exact per-session totals in its own SQLite database, which is
// the only place the real numbers exist: `opencode run` prints none, and
// `opencode stats` rounds them to "282.4K". So we read the database directly,
// read-only, and treat every failure as "no usage this minute" — these numbers
// are a nice-to-have on a screen, and must never be able to stop a run.
//
// This reaches into another tool's storage, so it is written to fail quietly if
// opencode ever changes its schema.

const os = require('os');
const path = require('path');

const DEFAULT_DB = path.join(os.homedir(), '.local', 'share', 'opencode', 'opencode.db');

function openDb(dbPath) {
  const { DatabaseSync } = require('node:sqlite');
  return new DatabaseSync(dbPath, { readOnly: true });
}

// Rows store the model as JSON: {"id":"qwen3-coder-next","providerID":"therixai"}
// which is exactly the "provider/model" id we use everywhere else.
function modelName(raw) {
  try {
    const m = JSON.parse(raw);
    if (m && m.providerID && m.id) return `${m.providerID}/${m.id}`;
    if (m && m.id) return String(m.id);
  } catch (e) { /* fall through */ }
  return typeof raw === 'string' && raw ? raw.slice(0, 80) : 'unknown';
}

function createUsageReader(opts = {}) {
  const dbPath = opts.dbPath || DEFAULT_DB;
  const since = Number.isFinite(opts.since) ? opts.since : Date.now();
  let broken = false;

  return function readUsage() {
    if (broken) return null;
    let db;
    try {
      db = openDb(dbPath);

      const rows = db.prepare(`
        SELECT model,
               SUM(COALESCE(tokens_input, 0))       AS input_tokens,
               SUM(COALESCE(tokens_output, 0))      AS output_tokens,
               SUM(COALESCE(tokens_cache_read, 0))  AS cache_read_tokens,
               SUM(COALESCE(tokens_cache_write, 0)) AS cache_write_tokens,
               SUM(COALESCE(cost, 0))               AS cost_usd
        FROM session
        WHERE time_created >= ?
        GROUP BY model
      `).all(since);

      // One opencode session is one agent run, but many calls to the model.
      // Assistant messages are the closest honest count of actual calls.
      let llmCalls = 0;
      try {
        const r = db.prepare(`
          SELECT COUNT(*) AS c
          FROM message m
          JOIN session s ON s.id = m.session_id
          WHERE s.time_created >= ? AND json_extract(m.data, '$.role') = 'assistant'
        `).get(since);
        llmCalls = (r && r.c) || 0;
      } catch (e) { /* older schema: fall back to the session count below */ }

      const byModel = [];
      for (const row of rows) {
        const entry = {
          model: modelName(row.model),
          input_tokens: Number(row.input_tokens) || 0,
          output_tokens: Number(row.output_tokens) || 0,
          cache_read_tokens: Number(row.cache_read_tokens) || 0,
        };
        if (Number(row.cache_write_tokens)) entry.cache_write_tokens = Number(row.cache_write_tokens);
        // Only claim a cost we actually have. Left out, the organisers price it
        // themselves, which is better than us asserting a confident 0.
        const cost = Number(row.cost_usd) || 0;
        if (cost > 0) entry.cost_usd = Math.round(cost * 10000) / 10000;
        byModel.push(entry);
      }

      if (!byModel.length) return null;
      if (!llmCalls) llmCalls = rows.length;
      return { llm_calls: llmCalls, by_model: byModel };
    } catch (e) {
      // One failure is enough: if the schema moved, it will not move back.
      broken = true;
      return null;
    } finally {
      try { if (db) db.close(); } catch (e) { /* ignore */ }
    }
  };
}

// Test counts for the `tests` field. The factory already stores raw test output;
// this turns the common shapes into {passed, failed} and gives up quietly.
function parseTestCounts(output) {
  if (!output || typeof output !== 'string') return null;
  const text = output.replace(/\u001b\[[0-9;]*m/g, '');

  // jest / vitest:  Tests:  3 failed, 41 passed, 44 total
  let m = text.match(/Tests:\s+(?:(\d+)\s+failed,\s*)?(?:\d+\s+skipped,\s*)?(\d+)\s+passed/i);
  if (m) return { passed: Number(m[2]), failed: Number(m[1] || 0) };

  // mocha:  41 passing / 3 failing
  const passing = text.match(/(\d+)\s+passing/i);
  const failing = text.match(/(\d+)\s+failing/i);
  if (passing) return { passed: Number(passing[1]), failed: Number(failing ? failing[1] : 0) };

  // pytest:  === 41 passed, 3 failed in 1.2s ===
  const pyPassed = text.match(/(\d+)\s+passed/i);
  const pyFailed = text.match(/(\d+)\s+failed/i);
  if (pyPassed || pyFailed) {
    return { passed: Number(pyPassed ? pyPassed[1] : 0), failed: Number(pyFailed ? pyFailed[1] : 0) };
  }

  // go test: count the per-package verdicts
  const goOk = (text.match(/^ok\s+\S+/gim) || []).length;
  const goFail = (text.match(/^FAIL\s+\S+/gim) || []).length;
  if (goOk || goFail) return { passed: goOk, failed: goFail };

  // cargo:  test result: ok. 41 passed; 3 failed
  m = text.match(/test result:.*?(\d+)\s+passed;\s*(\d+)\s+failed/i);
  if (m) return { passed: Number(m[1]), failed: Number(m[2]) };

  return null;
}

module.exports = { createUsageReader, parseTestCounts, modelName, DEFAULT_DB };
