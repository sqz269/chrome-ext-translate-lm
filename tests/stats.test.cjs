// Reader request-latency and failure aggregation tests: node --test tests/stats.test.cjs
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../reader.js'), 'utf8');
const start = source.indexOf('function percentile(');
const end = source.indexOf('const fmtLat =');
const summarizeCalls = vm.runInNewContext(source.slice(start, end) + '; summarizeCalls', {});

test('summarizeCalls computes overall and per-model latency percentiles, failures, and fallbacks', () => {
  const calls = [
    { model: 'gemini-4-neon-low', ok: false, fallback: false, ttft: null, ms: 30000, error: 'timed out' },
    { model: 'gemini-4-carbon', ok: true, fallback: true, ttft: 4000, ms: 9000 },
    { model: 'gemini-4-neon', ok: true, fallback: false, ttft: 8000, ms: 14000 },
    { model: 'gemini-4-neon', ok: true, fallback: false, ttft: 12000, ms: 20000 },
    { model: 'gemini-3.6-flash', ok: true, fallback: false, ttft: 1000, ms: 3000 }
  ];
  const { overall, byModel } = summarizeCalls(calls);

  assert.equal(overall.total, 5);
  assert.equal(overall.ok, 4);
  assert.equal(overall.failed, 1);
  assert.equal(overall.fallbacks, 1);
  assert.equal(overall.failRate, 0.2);
  // Successful TTFTs: [1000, 4000, 8000, 12000] -> avg 6250, p95 12000
  assert.equal(overall.ttftAvg, 6250);
  assert.equal(overall.ttftP95, 12000);
  // Successful totals: [3000, 9000, 14000, 20000] -> avg 11500, p95 20000
  assert.equal(overall.msAvg, 11500);
  assert.equal(overall.msP95, 20000);

  // Per-model sorted by call count desc
  assert.equal(byModel[0].model, 'gemini-4-neon');
  assert.equal(byModel[0].total, 3);
  assert.equal(byModel[0].ok, 2);
  assert.equal(byModel[0].failed, 1);
  assert.equal(byModel[0].ttftAvg, 10000);
  assert.equal(byModel[0].msAvg, 17000);

  const carbon = byModel.find((m) => m.model === 'gemini-4-carbon');
  assert.equal(carbon.fallbacks, 1);
  assert.equal(carbon.failed, 0);
});

test('summarizeCalls handles all-failed and empty lists cleanly', () => {
  const empty = summarizeCalls([]);
  assert.equal(empty.overall.total, 0);
  assert.equal(empty.overall.ttftAvg, null);
  assert.equal(empty.byModel.length, 0);

  const failed = summarizeCalls([{ model: null, ok: false, ttft: null, ms: 5000 }]);
  assert.equal(failed.overall.failed, 1);
  assert.equal(failed.overall.failRate, 1);
  assert.equal(failed.overall.msAvg, null);
  assert.equal(failed.byModel[0].model, 'unknown');
});
