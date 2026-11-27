// Automatic model fallback and speculative hedging for Vertex presets.
// Pure state machine + async race coordinator so it runs in the MV3 service worker
// (via importScripts('fallback.js')) and in Node unit tests (require('../fallback.js')).
'use strict';

const Fallback = (() => {
  // Ordered stronger -> weaker fallback ladders per Vertex bridge alias.
  // Hydrogen is omitted as a fallback target because eval-v2 showed poor box placement on images;
  // Argon is omitted as a fallback target because it shares high latency and capacity pressure.
  const CHAIN = {
    'gemini-4-neon-low': ['gemini-4-carbon-low', 'gemini-3.8-flash-low', 'gemini-3.6-flash-minimal'],
    'gemini-4-argon-low': ['gemini-4-carbon-low', 'gemini-3.8-flash-low', 'gemini-3.6-flash-minimal'],
    'gemini-4-carbon-low': ['gemini-3.8-flash-low', 'gemini-3.6-flash-minimal'],
    'gemini-4-hydrogen-low': ['gemini-3.8-flash-low', 'gemini-3.6-flash-minimal'],
    'gemini-3.8-flash-low': ['gemini-3.6-flash-minimal'],
    'gemini-3.6-flash-minimal': []
  };

  // Errors where trying a weaker/faster model can recover the request.
  // Auth (401), unreachable server ("Failed to fetch"), user cancellation, and Google content-policy blocks
  // are intentionally excluded.
  const FALLBACK_ERROR = /HTTP 429|HTTP 50[0234]|Resource exhausted|UNAVAILABLE|timed out|no complete answer|output limit|returned no translation|Empty response|may not use/i;
  const PERMISSION_SKIP = /may not use/i;

  const isAbortError = (err) => err?.name === 'AbortError' || /^Cancelled\.?$/i.test(err?.message || '');
  const shouldFallback = (err) => !isAbortError(err) && FALLBACK_ERROR.test(err?.message || '');
  const countsAsUnhealthy = (err) => shouldFallback(err) && !PERMISSION_SKIP.test(err?.message || '');

  function chainFor(model) {
    if (!model) return [];
    const rest = CHAIN[model];
    return rest ? [model, ...rest] : [model];
  }

  function median(nums) {
    if (!nums.length) return null;
    const s = [...nums].sort((a, b) => a - b);
    const m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  }

  function createTracker({
    windowMs = 5 * 60 * 1000,
    maxEvents = 6,
    hedgeDelayMs = 6000,
    minHedgeDelayMs = 3000,
    immediateConsecutive = 3,
    streamingGraceMs = 2000,
    now = () => Date.now()
  } = {}) {
    const models = new Map();

    function entry(model) {
      let s = models.get(model);
      if (!s) {
        s = { events: [], consecutiveFailures: 0 };
        models.set(model, s);
      }
      const cutoff = now() - windowMs;
      if (s.events.length) {
        s.events = s.events.filter((e) => e.t >= cutoff);
        if (!s.events.length) s.consecutiveFailures = 0;
      }
      return s;
    }

    function recordSuccess(model, ms) {
      const s = entry(model);
      s.events.push({ t: now(), ok: true, ms: Number.isFinite(ms) ? ms : null });
      if (s.events.length > maxEvents) s.events.shift();
      s.consecutiveFailures = 0;
    }

    function recordFailure(model) {
      const s = entry(model);
      s.events.push({ t: now(), ok: false, ms: null });
      if (s.events.length > maxEvents) s.events.shift();
      s.consecutiveFailures++;
    }

    // Decide whether to speculate with a weaker model concurrently:
    //   null  -> primary looks healthy, run primary alone
    //   0     -> strong failure pattern (3+ consecutive failures), start fallback immediately in parallel
    //   >0 ms -> moderate failure pattern (2+ recent failures / >=50% fail rate), start fallback after delay
    function hedgeDelayFor(model) {
      const s = entry(model);
      if (s.consecutiveFailures >= immediateConsecutive) return 0;
      const fails = s.events.filter((e) => !e.ok).length;
      if (s.consecutiveFailures >= 2 || (fails >= 2 && fails / s.events.length >= 0.5)) {
        const latencies = s.events.filter((e) => e.ok && e.ms != null).map((e) => e.ms);
        const med = median(latencies);
        if (med != null) return Math.round(Math.max(minHedgeDelayMs, Math.min(hedgeDelayMs, med * 0.6)));
        return hedgeDelayMs;
      }
      return null;
    }

    // Prefer the strongest fallback candidate that isn't itself failing repeatedly.
    function pickHedgeTarget(fallbacks) {
      for (const m of fallbacks) {
        if (entry(m).consecutiveFailures < immediateConsecutive) return m;
      }
      return fallbacks[0];
    }

    return {
      recordSuccess,
      recordFailure,
      hedgeDelayFor,
      pickHedgeTarget,
      streamingGraceMs,
      snapshot(model) {
        const s = entry(model);
        return { consecutiveFailures: s.consecutiveFailures, events: [...s.events] };
      }
    };
  }

  async function runSequential(models, { tracker, signal, call, onNote, onProgress, now, prevModel = null }) {
    let lastErr;
    for (let i = 0; i < models.length; i++) {
      if (signal?.aborted) throw new Error('Cancelled.');
      const model = models[i];
      if (prevModel) onNote?.(`${prevModel} failed; falling back to ${model}`);
      const t0 = now();
      try {
        const res = await call(model, { signal, onProgress, isSuppressed: () => false });
        tracker.recordSuccess(model, now() - t0);
        return res;
      } catch (err) {
        if (signal?.aborted) throw err;
        if (countsAsUnhealthy(err)) tracker.recordFailure(model);
        if (i === models.length - 1 || !shouldFallback(err)) throw err;
        lastErr = err;
        prevModel = model;
      }
    }
    throw lastErr;
  }

  function run({
    chain,
    tracker,
    signal,
    call,
    onNote,
    onProgress,
    now = () => Date.now(),
    setTimer = setTimeout,
    clearTimer = clearTimeout
  }) {
    if (!chain?.length) return Promise.reject(new Error('No model configured.'));
    if (signal?.aborted) return Promise.reject(new Error('Cancelled.'));

    const primary = chain[0];
    const hedgeDelay = chain.length > 1 ? tracker.hedgeDelayFor(primary) : null;
    if (chain.length === 1 || hedgeDelay === null) {
      return runSequential(chain, { tracker, signal, call, onNote, onProgress, now });
    }

    const hedgeModel = tracker.pickHedgeTarget(chain.slice(1));
    const remaining = chain.slice(1).filter((m) => m !== hedgeModel);

    return new Promise((resolve, reject) => {
      let settled = false;
      let primaryDone = false;
      let primaryStreaming = false;
      let primaryAbortedByWinner = false;
      let hedgeStarted = false;
      let hedgeDone = false;
      let hedgeErr = null;
      let hedgeResult = null;
      let hedgeAbortedByWinner = false;
      let hedgeTimer = null;
      let graceTimer = null;

      const primaryCtl = new AbortController();
      const hedgeCtl = new AbortController();

      const cleanup = () => {
        if (hedgeTimer != null) { clearTimer(hedgeTimer); hedgeTimer = null; }
        if (graceTimer != null) { clearTimer(graceTimer); graceTimer = null; }
        signal?.removeEventListener('abort', onParentAbort);
      };

      const win = (value, abortOther) => {
        if (settled) return;
        settled = true;
        cleanup();
        abortOther?.();
        resolve(value);
      };

      const failAll = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        primaryCtl.abort();
        hedgeCtl.abort();
        reject(err);
      };

      const onParentAbort = () => failAll(new Error('Cancelled.'));
      signal?.addEventListener('abort', onParentAbort, { once: true });

      const finishWithRemaining = (lastErr, failedModel) => {
        if (!remaining.length || !shouldFallback(lastErr)) {
          failAll(lastErr);
          return;
        }
        runSequential(remaining, { tracker, signal, call, onNote, onProgress, now, prevModel: failedModel })
          .then((res) => win(res, null))
          .catch((err) => failAll(err));
      };

      const startHedge = (note) => {
        if (settled || hedgeStarted || signal?.aborted) return;
        hedgeStarted = true;
        if (hedgeTimer != null) { clearTimer(hedgeTimer); hedgeTimer = null; }
        onNote?.(note);
        const tHedge = now();
        Promise.resolve()
          .then(() => call(hedgeModel, {
            signal: hedgeCtl.signal,
            isSuppressed: () => hedgeAbortedByWinner,
            onProgress: (p) => { if (primaryDone && !settled) onProgress?.(p); }
          }))
          .then((res) => {
            if (settled || hedgeAbortedByWinner) return;
            hedgeDone = true;
            tracker.recordSuccess(hedgeModel, now() - tHedge);
            if (primaryDone) {
              win(res, null);
            } else if (!primaryStreaming) {
              tracker.recordFailure(primary);
              onNote?.(`${hedgeModel} answered while ${primary} was still waiting; using ${hedgeModel}`);
              win(res, () => { primaryAbortedByWinner = true; primaryCtl.abort(); });
            } else {
              hedgeResult = res;
              graceTimer = setTimer(() => {
                if (settled) return;
                tracker.recordFailure(primary);
                onNote?.(`${hedgeModel} finished first; using ${hedgeModel}`);
                win(hedgeResult, () => { primaryAbortedByWinner = true; primaryCtl.abort(); });
              }, tracker.streamingGraceMs);
            }
          })
          .catch((err) => {
            if (settled || hedgeAbortedByWinner || signal?.aborted) return;
            hedgeDone = true;
            hedgeErr = err;
            if (countsAsUnhealthy(err)) tracker.recordFailure(hedgeModel);
            if (primaryDone) finishWithRemaining(err, hedgeModel);
          });
      };

      const tPrimary = now();
      Promise.resolve()
        .then(() => call(primary, {
          signal: primaryCtl.signal,
          isSuppressed: () => primaryAbortedByWinner,
          onProgress: (p) => {
            if (p?.tokens > 0) primaryStreaming = true;
            if (!settled) onProgress?.(p);
          }
        }))
        .then((res) => {
          if (settled || primaryAbortedByWinner) return;
          primaryDone = true;
          tracker.recordSuccess(primary, now() - tPrimary);
          win(res, hedgeStarted ? () => { hedgeAbortedByWinner = true; hedgeCtl.abort(); } : null);
        })
        .catch((err) => {
          if (settled || primaryAbortedByWinner || signal?.aborted) return;
          primaryDone = true;
          if (countsAsUnhealthy(err)) tracker.recordFailure(primary);
          if (!shouldFallback(err)) {
            failAll(err);
            return;
          }
          if (hedgeResult !== null) {
            win(hedgeResult, null);
            return;
          }
          if (!hedgeStarted) {
            startHedge(`${primary} failed; falling back to ${hedgeModel}`);
            return;
          }
          if (hedgeDone) {
            finishWithRemaining(hedgeErr || err, hedgeModel);
            return;
          }
          onNote?.(`${primary} failed; waiting on ${hedgeModel}`);
        });

      if (hedgeDelay === 0) {
        startHedge(`${primary} failing repeatedly; running ${hedgeModel} in parallel`);
      } else {
        hedgeTimer = setTimer(() => {
          hedgeTimer = null;
          if (settled || primaryDone || primaryStreaming || signal?.aborted) return;
          startHedge(`${primary} slow after recent failures; hedging with ${hedgeModel}`);
        }, hedgeDelay);
      }
    });
  }

  return { CHAIN, FALLBACK_ERROR, shouldFallback, countsAsUnhealthy, chainFor, createTracker, run };
})();

if (typeof module !== 'undefined') module.exports = Fallback;
