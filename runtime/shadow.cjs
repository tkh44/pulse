'use strict';
const assert = require('node:assert/strict');
const { Worker } = require('node:worker_threads');
const { sha } = require('./graph.cjs');
const { native } = require('./native.cjs');

// Order can vary across successful executions. Preserve multiplicity and the
// hierarchical case identities from the TAP parser.
function proof(row) {
  return sha(
    JSON.stringify([row.tests, row.skipped, [...row.cases].sort(), [...row.omitted].sort()])
  );
}

function createShadow(cfg, emit) {
  const { rate, maxPending = 32, seed = 2026 } = cfg.shadow;
  assert(cfg.suite?.reuse === true, 'shadow requires suite.reuse');
  assert(Number.isFinite(rate) && rate > 0 && rate <= 1, 'shadow.rate must be in (0, 1]');
  assert(
    Number.isInteger(maxPending) && maxPending >= 1 && maxPending <= 1024,
    'invalid shadow.maxPending'
  );
  assert(Number.isSafeInteger(seed), 'invalid shadow.seed');
  const banned = new Set(),
    queue = new Map();
  let state = seed >>> 0,
    worker,
    timer,
    active,
    paused = true,
    closed = false;
  const counters = {
    eligible: 0,
    sampled: 0,
    backgroundMs: 0,
    preemptions: 0,
    matched: 0,
    mismatched: 0,
    inconclusive: 0,
    dropped: 0,
    lastMismatch: '',
  };
  function status() {
    return {
      enabled: true,
      ...counters,
      running: active ? 1 : 0,
      pending: queue.size,
      quarantined: [...banned],
    };
  }
  function random() {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  }
  function offer(batches, rows, proofs, batch) {
    const saved = new Map(proofs);
    const samples = [];
    for (const { jobs } of batches)
      for (const j of jobs) {
        if (!j.key || j.t.kind !== 'native' || j.isolated || banned.has(j.name)) continue;
        const row = rows.get(j);
        if (row && row.mode !== 'shared') continue;
        const expected = row ? row.proof : saved.get(j.key);
        assert(expected, 'missing shadow proof');
        counters.eligible++;
        if (random() >= rate) continue;
        counters.sampled++;
        const id = JSON.stringify([j.root, j.key]);
        if (queue.has(id) || active?.job.id === id) {
          counters.dropped++;
          continue;
        }
        samples.push({
          id,
          batch,
          root: j.root,
          name: j.name,
          key: j.key,
          t: j.t,
          runtimeInputs: j.runtimeInputs,
          expected,
        });
      }
    // Randomize admission so a full queue doesn't always favor the first root.
    for (let i = samples.length - 1; i > 0; i--) {
      const k = Math.floor(random() * (i + 1));
      [samples[i], samples[k]] = [samples[k], samples[i]];
    }
    for (const job of samples) {
      if (queue.size + (active ? 1 : 0) >= maxPending) {
        counters.dropped++;
        continue;
      }
      queue.set(job.id, job);
    }
    emit('shadow-queue', { batch, shadow: status() });
  }
  function stable({ root, name, key, runtimeInputs }) {
    if (!worker) {
      worker = new Worker(require.resolve('./shadow-scan.cjs'), { workerData: cfg.suite });
      worker.on('error', (e) => console.error('Pulse shadow scanner error · ' + e.message));
      const current = worker;
      current.once('exit', () => {
        if (worker === current) worker = null;
      });
    }
    const scanner = worker;
    return new Promise((resolve) => {
      const done = (value) => {
        scanner.off('message', done);
        scanner.off('exit', failed);
        resolve(value);
      };
      const failed = () => done(false);
      scanner.once('message', done);
      scanner.once('exit', failed);
      scanner.postMessage({ root, name, key, runtimeInputs });
    });
  }
  function schedule(delay = 30) {
    if (paused || active || closed || timer || !queue.size) return;
    timer = setTimeout(run, delay);
  }
  async function run() {
    timer = null;
    const job = queue.values().next().value;
    queue.delete(job.id);
    const controller = new AbortController();
    active = { job, controller };
    const { signal } = controller;
    const start = performance.now();
    const fields = { batch: job.batch, root: job.root, name: job.name, key: job.key };
    emit('shadow-start', { ...fields, shadow: status() });
    let outcome = 'inconclusive',
      reason = 'inputs changed or unavailable';
    try {
      if ((await stable(job)) && !signal.aborted) {
        const actual = await native(job, cfg, signal);
        if (!signal.aborted && (await stable(job))) {
          if (actual.interrupted) reason = 'process interrupted or output unavailable';
          else if (!actual.ok) {
            outcome = 'mismatched';
            reason = 'fresh run failed';
          } else if (proof(actual) !== job.expected) {
            outcome = 'mismatched';
            reason = 'test identities, counts or skips changed';
          } else {
            outcome = 'matched';
            reason = 'fresh pass matched';
          }
        }
      }
    } catch {
      reason = 'unable to verify inputs';
    }
    active = null;
    if (closed) return;
    const ms = Math.round(performance.now() - start);
    counters.backgroundMs += ms;
    if (signal.aborted) {
      counters.preemptions++;
      queue.set(job.id, job);
    } else {
      counters[outcome]++;
      if (outcome === 'mismatched') {
        banned.add(job.name);
        counters.lastMismatch = job.name + ' in ' + job.root + ' · ' + reason;
        console.error('Pulse shadow mismatch · ' + counters.lastMismatch + ' · reuse quarantined');
        for (const [id, other] of queue)
          if (other.name === job.name) {
            queue.delete(id);
            counters.dropped++;
          }
      }
    }
    emit('shadow-end', {
      ...fields,
      outcome: signal.aborted ? 'deferred' : outcome,
      reason: signal.aborted ? 'foreground request' : reason,
      ms,
      shadow: status(),
    });
    schedule(0);
  }
  return {
    status,
    offer,
    quarantined: (name) => banned.has(name),
    pause() {
      paused = true;
      clearTimeout(timer);
      timer = null;
      active?.controller.abort();
    },
    resume() {
      paused = false;
      schedule();
    },
    async close() {
      closed = true;
      clearTimeout(timer);
      queue.clear();
      active?.controller.abort();
      await worker?.terminate();
    },
  };
}
module.exports = { createShadow, proof };
