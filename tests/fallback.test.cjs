// Automatic model fallback and speculative hedging tests: node --test tests/fallback.test.cjs
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const Fallback = require('../fallback.js');

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test('chainFor steps down from stronger to weaker Vertex models without Hydrogen or Argon targets', () => {
  assert.deepEqual(Fallback.chainFor('gemini-4-neon-low'), [
    'gemini-4-neon-low', 'gemini-4-carbon-low', 'gemini-3.8-flash-low', 'gemini-3.6-flash-minimal'
  ]);
  assert.deepEqual(Fallback.chainFor('gemini-4-argon-low'), [
    'gemini-4-argon-low', 'gemini-4-carbon-low', 'gemini-3.8-flash-low', 'gemini-3.6-flash-minimal'
  ]);
  assert.deepEqual(Fallback.chainFor('gemini-4-carbon-low'), [
    'gemini-4-carbon-low', 'gemini-3.8-flash-low', 'gemini-3.6-flash-minimal'
  ]);
  assert.deepEqual(Fallback.chainFor('gemini-3.6-flash-minimal'), ['gemini-3.6-flash-minimal']);
  assert.deepEqual(Fallback.chainFor('gemma-translation'), ['gemma-translation']);
});

test('healthy primary fails once -> falls back sequentially down the chain', async () => {
  const tracker = Fallback.createTracker();
  const calls = [];
  const notes = [];
  const res = await Fallback.run({
    chain: Fallback.chainFor('gemini-4-neon-low'),
    tracker,
    onNote: (n) => notes.push(n),
    call: async (model) => {
      calls.push(model);
      if (model === 'gemini-4-neon-low') throw new Error('Inference server HTTP 429: Resource exhausted');
      if (model === 'gemini-4-carbon-low') throw new Error('Vertex HTTP 502: timed out');
      return `ok:${model}`;
    }
  });
  assert.equal(res, 'ok:gemini-3.8-flash-low');
  assert.deepEqual(calls, ['gemini-4-neon-low', 'gemini-4-carbon-low', 'gemini-3.8-flash-low']);
  assert.equal(notes.length, 2);
  assert.equal(tracker.snapshot('gemini-4-neon-low').consecutiveFailures, 1);
  assert.equal(tracker.snapshot('gemini-3.8-flash-low').consecutiveFailures, 0);
});

test('non-fallback errors (401, policy block, network down) do not trigger fallback', async () => {
  for (const msg of [
    'Inference server HTTP 401: Missing or wrong bridge token.',
    'Blocked by Google content policy (PROHIBITED_CONTENT).',
    'Failed to fetch'
  ]) {
    const tracker = Fallback.createTracker();
    const calls = [];
    await assert.rejects(
      Fallback.run({
        chain: Fallback.chainFor('gemini-4-neon-low'),
        tracker,
        call: async (model) => { calls.push(model); throw new Error(msg); }
      }),
      new RegExp(msg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    );
    assert.deepEqual(calls, ['gemini-4-neon-low']);
    assert.equal(tracker.snapshot('gemini-4-neon-low').consecutiveFailures, 0);
  }
});

test('friend allowlist 403 skips disallowed model without marking it unhealthy', async () => {
  const tracker = Fallback.createTracker();
  const calls = [];
  const res = await Fallback.run({
    chain: Fallback.chainFor('gemini-4-neon-low'),
    tracker,
    call: async (model) => {
      calls.push(model);
      if (model !== 'gemini-3.6-flash-minimal') {
        throw new Error(`Inference server HTTP 403: This bridge account may not use ${model}.`);
      }
      return 'ok:flash';
    }
  });
  assert.equal(res, 'ok:flash');
  assert.deepEqual(calls, [
    'gemini-4-neon-low', 'gemini-4-carbon-low', 'gemini-3.8-flash-low', 'gemini-3.6-flash-minimal'
  ]);
  assert.equal(tracker.snapshot('gemini-4-neon-low').consecutiveFailures, 0);
});

test('moderate failure pattern (2 failures) triggers delayed concurrent hedge and aborts slow primary', async () => {
  let clock = 1000;
  const tracker = Fallback.createTracker({ now: () => clock, hedgeDelayMs: 25, minHedgeDelayMs: 10 });
  tracker.recordFailure('gemini-4-neon-low');
  tracker.recordFailure('gemini-4-neon-low');
  assert.equal(tracker.hedgeDelayFor('gemini-4-neon-low'), 25);

  const started = [];
  const aborted = [];
  const suppressed = {};
  const primaryDef = deferred();

  const runPromise = Fallback.run({
    chain: Fallback.chainFor('gemini-4-neon-low'),
    tracker,
    now: () => clock,
    call: (model, { signal, isSuppressed }) => {
      started.push(model);
      signal.addEventListener('abort', () => {
        aborted.push(model);
        suppressed[model] = isSuppressed();
      });
      if (model === 'gemini-4-neon-low') return primaryDef.promise;
      return Promise.resolve(`hedged:${model}`);
    }
  });

  // Immediately after launch (before hedgeDelay), only primary has started.
  await Promise.resolve();
  assert.deepEqual(started, ['gemini-4-neon-low']);

  const res = await runPromise;
  assert.equal(res, 'hedged:gemini-4-carbon-low');
  assert.deepEqual(started, ['gemini-4-neon-low', 'gemini-4-carbon-low']);
  assert.deepEqual(aborted, ['gemini-4-neon-low']);
  assert.equal(suppressed['gemini-4-neon-low'], true);
});

test('delayed hedge is skipped if primary is already streaming, but still falls back if primary fails mid-stream', async () => {
  const tracker = Fallback.createTracker({ hedgeDelayMs: 15, minHedgeDelayMs: 10 });
  tracker.recordFailure('gemini-4-neon-low');
  tracker.recordFailure('gemini-4-neon-low');

  const started = [];
  const primaryDef = deferred();
  const runPromise = Fallback.run({
    chain: Fallback.chainFor('gemini-4-neon-low'),
    tracker,
    call: (model, { onProgress }) => {
      started.push(model);
      if (model === 'gemini-4-neon-low') {
        onProgress({ tokens: 3, ttft: 5 });
        return primaryDef.promise;
      }
      return Promise.resolve(`fallback:${model}`);
    }
  });

  await new Promise((r) => setTimeout(r, 35));
  // Because primary was already streaming tokens, hedgeTimer did not launch a redundant call.
  assert.deepEqual(started, ['gemini-4-neon-low']);

  // If primary then fails mid-stream (e.g. output limit / dropped stream), it immediately falls back.
  primaryDef.reject(new Error('The response reached its output limit.'));
  const res = await runPromise;
  assert.equal(res, 'fallback:gemini-4-carbon-low');
  assert.deepEqual(started, ['gemini-4-neon-low', 'gemini-4-carbon-low']);
});

test('strong failure pattern (3 consecutive failures) starts fallback immediately in parallel; fast primary still wins', async () => {
  const tracker = Fallback.createTracker();
  tracker.recordFailure('gemini-4-neon-low');
  tracker.recordFailure('gemini-4-neon-low');
  tracker.recordFailure('gemini-4-neon-low');
  assert.equal(tracker.hedgeDelayFor('gemini-4-neon-low'), 0);

  const started = [];
  const aborted = [];
  const primaryDef = deferred();
  const hedgeDef = deferred();

  const runPromise = Fallback.run({
    chain: Fallback.chainFor('gemini-4-neon-low'),
    tracker,
    call: (model, { signal }) => {
      started.push(model);
      signal.addEventListener('abort', () => aborted.push(model));
      return model === 'gemini-4-neon-low' ? primaryDef.promise : hedgeDef.promise;
    }
  });

  // Wait a microtask for Promise.resolve().then(...)
  await Promise.resolve();
  assert.deepEqual(started, ['gemini-4-neon-low', 'gemini-4-carbon-low']);

  primaryDef.resolve('primary-recovered');
  const res = await runPromise;
  assert.equal(res, 'primary-recovered');
  assert.deepEqual(aborted, ['gemini-4-carbon-low']);
  // Primary recovery resets consecutiveFailures and clears immediate hedging.
  assert.equal(tracker.snapshot('gemini-4-neon-low').consecutiveFailures, 0);
});

test('hedging skips a fallback that is itself repeatedly failing, and continues remaining chain if both fail', async () => {
  const tracker = Fallback.createTracker();
  for (let i = 0; i < 3; i++) {
    tracker.recordFailure('gemini-4-neon-low');
    tracker.recordFailure('gemini-4-carbon-low');
  }
  const calls = [];
  const res = await Fallback.run({
    chain: Fallback.chainFor('gemini-4-neon-low'),
    tracker,
    call: async (model) => {
      calls.push(model);
      if (model === 'gemini-4-neon-low' || model === 'gemini-3.8-flash-low') {
        throw new Error('Vertex HTTP 503: UNAVAILABLE');
      }
      if (model === 'gemini-4-carbon-low') throw new Error('Vertex HTTP 429: Resource exhausted');
      return `final:${model}`;
    }
  });
  assert.equal(res, 'final:gemini-3.6-flash-minimal');
  // Hedge picked 3.8-flash over unhealthy carbon, then fell through remaining models to 3.6-flash.
  assert.equal(calls[0], 'gemini-4-neon-low');
  assert.equal(calls[1], 'gemini-3.8-flash-low');
  assert.ok(calls.includes('gemini-3.6-flash-minimal'));
});

test('when primary is already streaming tokens, fallback waits briefly before preempting', async () => {
  const tracker = Fallback.createTracker({ streamingGraceMs: 40 });
  for (let i = 0; i < 3; i++) tracker.recordFailure('gemini-4-neon-low');

  const primaryDef = deferred();
  const runPromise = Fallback.run({
    chain: Fallback.chainFor('gemini-4-neon-low'),
    tracker,
    call: (model, { onProgress }) => {
      if (model === 'gemini-4-neon-low') {
        onProgress({ tokens: 5, ttft: 100 });
        setTimeout(() => primaryDef.resolve('primary-streamed'), 10);
        return primaryDef.promise;
      }
      return Promise.resolve('hedge-fast');
    }
  });

  const res = await runPromise;
  assert.equal(res, 'primary-streamed');
});

test('failure pattern decays after windowMs so primary returns to normal', () => {
  let clock = 0;
  const tracker = Fallback.createTracker({ windowMs: 1000, now: () => clock });
  tracker.recordFailure('gemini-4-neon-low');
  tracker.recordFailure('gemini-4-neon-low');
  tracker.recordFailure('gemini-4-neon-low');
  assert.equal(tracker.hedgeDelayFor('gemini-4-neon-low'), 0);
  clock = 1500;
  assert.equal(tracker.hedgeDelayFor('gemini-4-neon-low'), null);
});

test('parent signal abort cancels both primary and hedged fallback cleanly', async () => {
  const tracker = Fallback.createTracker();
  for (let i = 0; i < 3; i++) tracker.recordFailure('gemini-4-neon-low');

  const ctl = new AbortController();
  const aborted = [];
  const runPromise = Fallback.run({
    chain: Fallback.chainFor('gemini-4-neon-low'),
    tracker,
    signal: ctl.signal,
    call: (model, { signal }) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => {
        aborted.push(model);
        reject(new Error('Cancelled.'));
      });
    })
  });

  await Promise.resolve();
  ctl.abort();
  await assert.rejects(runPromise, /Cancelled/);
  assert.deepEqual(aborted.sort(), ['gemini-4-carbon-low', 'gemini-4-neon-low']);
});
