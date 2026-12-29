'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { sha } = require('./graph.cjs');

// Derive the same key for a candidate recipient, the before/after scans
// and the independent shadow scanner. No observation means no extra key.
function runtimeKey(job, inputs) {
  if (!inputs) return job.version;
  return sha(JSON.stringify([job.version, inputs.map((p) => [p, job.digests.get(p)])]));
}

function extraFiles(job, observed) {
  if (!Array.isArray(observed)) return null;
  const inputs = new Set(job.runtimeInputs);
  const known = new Set(job.files);
  for (const file of observed) {
    const rel = path.relative(job.root, file);
    if (job.digests.has(rel)) {
      if (!known.has(rel)) inputs.add(rel);
      continue;
    }
    // Reuse assumes one immutable installation. Resolve package symlinks
    // before trusting it. Missing paths, directories and outside reads
    // cannot be vouched for by the checkout's snapshot.
    if (job.install === job.root) return null;
    if (!file.startsWith(job.install + path.sep) && !rel.startsWith('node_modules' + path.sep))
      return null;
    let real;
    try {
      real = fs.realpathSync.native(file);
    } catch {
      return null;
    }
    if (real !== job.install && !real.startsWith(job.install + path.sep)) return null;
  }
  return [...inputs].sort();
}

function runtimeInputs() {
  // Bounded hints only. Eviction forces a fresh observation because an
  // unobserved plan key is never used to store a tracked success.
  const hints = new Map();
  function remember(version, inputs) {
    if (!hints.has(version) && hints.size >= 16384) hints.delete(hints.keys().next().value);
    hints.set(version, inputs);
  }
  function plan(job) {
    if (!job.trackReads) return job;
    const inputs = hints.get(job.version);
    // Start jobs we could not verify in the first scheduling wave instead
    // of waiting for a sibling to finish and discovering they cannot share.
    if (inputs === null) return { ...job, independent: true };
    const changes =
      inputs?.length && job.changes
        ? [...job.changes, ...inputs.filter((p) => job.changed.has(p))].slice(0, 5)
        : job.changes;
    return { ...job, changes, runtimeInputs: inputs, key: job.key ? runtimeKey(job, inputs) : '' };
  }
  function finish(job, result) {
    const { observed } = result;
    delete result.observed;
    if (!job.trackReads || !result.ok) return;
    const inputs = extraFiles(job, observed);
    if (!inputs) {
      job.unsafeReads = true;
      remember(job.version, null);
      result.usable = false;
      result.reason = 'runtime reads outside the snapshot or incomplete tracking, reuse disabled';
      return;
    }
    job.runtimeInputs = inputs;
    if (job.key) {
      const prior = hints.get(job.version);
      const merged = prior?.length ? [...new Set([...prior, ...inputs])].sort() : inputs;
      remember(job.version, merged);
      const finalKey = runtimeKey(job, inputs);
      if (finalKey !== job.key) {
        result.plannedKey = job.key;
        job.key = finalKey;
      }
    }
  }
  function canShare(original, copy) {
    if (!original.trackReads) return true;
    if (original.unsafeReads) return false;
    const inputs = original.runtimeInputs;
    if (runtimeKey(copy, inputs) !== runtimeKey(original, inputs)) return false;
    copy.runtimeInputs = inputs;
    copy.key = original.key;
    return true;
  }
  function unchanged(job, after) {
    if (job.version !== after.version) return false;
    if (!job.runtimeInputs?.length) return true;
    return job.runtimeInputs.every((p) => job.digests.get(p) === after.digests.get(p));
  }
  return { plan, finish, canShare, unchanged, clear: () => hints.clear() };
}
module.exports = { runtimeInputs, runtimeKey };
