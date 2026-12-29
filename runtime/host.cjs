'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { createRequire } = require('node:module');
const { fork } = require('node:child_process');
const { createInterface } = require('node:readline');
const { tmpdir } = require('node:os');
const assert = require('node:assert/strict');
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const cfg = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const roots = new Set(cfg.roots.map((p) => fs.realpathSync.native(p)));
const slots = cfg.slots ?? 6,
  maxWorkers = cfg.maxWorkers ?? slots * 2;
assert(roots.size && Number.isInteger(slots) && slots >= 1 && slots <= 32);
assert(Number.isInteger(maxWorkers) && maxWorkers >= slots && maxWorkers <= 64);
const tasks = cfg.tasks ?? {};
const graph = cfg.suite ? require('./graph.cjs').createGraph(cfg.suite) : null;
const { native, killAll: killAllNative } = require('./native.cjs');
const reads = require('./inputs.cjs').runtimeInputs();
const audit = cfg.shadow == null ? null : require('./shadow.cjs');
let shadow = audit?.createShadow(cfg, emit);
assert(Object.keys(tasks).length || graph);
const monitor = cfg.monitor ? require('./monitor.cjs').monitor(cfg.monitor) : null;
let sequence = 0;
let trace = cfg.trace ? fs.openSync(cfg.trace, 'a', 0o600) : null;
function emit(event, fields = {}) {
  if (!monitor && trace === null) return;
  const record = { time: Date.now(), batch: sequence, event, ...fields };
  monitor?.event(record);
  if (trace !== null) fs.writeSync(trace, JSON.stringify(record) + '\n');
}
assert(Number.isInteger(cfg.timeoutMs ?? 30000) && (cfg.timeoutMs ?? 30000) > 0);
const manifests = ['package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock'];
function manifestKey(root) {
  return hash(
    JSON.stringify(
      manifests.map((p) => {
        const abs = path.join(root, p);
        return fs.existsSync(abs) ? hash(fs.readFileSync(abs)) : null;
      })
    )
  );
}
const donor = cfg.modulesFrom ? fs.realpathSync.native(cfg.modulesFrom) : null;
const donorKey = donor && manifestKey(donor);
if (donor) {
  assert(
    fs.existsSync(path.join(donor, 'package.json')) &&
      manifests.slice(1).some((m) => fs.existsSync(path.join(donor, m))),
    'modulesFrom needs a package manifest and lockfile'
  );
  assert(fs.statSync(path.join(donor, 'node_modules')).isDirectory());
}
function dependencies(root) {
  const own = path.join(root, 'node_modules');
  const fallback = donor && !fs.existsSync(own);
  if (fallback) {
    assert(
      manifestKey(root) === donorKey && manifestKey(donor) === donorKey,
      'shared dependency manifests changed or differ'
    );
    for (let dir = path.dirname(root); ; dir = path.dirname(dir)) {
      assert(
        !fs.existsSync(path.join(dir, 'node_modules')),
        'ancestor node_modules shadows fallback'
      );
      if (dir === path.dirname(dir)) break;
    }
  }
  const dir = fallback ? path.join(donor, 'node_modules') : own;
  return {
    install: fs.existsSync(dir) ? fs.realpathSync.native(dir) : root,
    modulesRoot: fallback ? donor : root,
  };
}
const nameOK = (s) =>
  typeof s === 'string' &&
  /^[A-Za-z0-9_:.-]+$/.test(s) &&
  s !== '.' &&
  s !== '..' &&
  !s.includes('..');
function rel(p) {
  assert(
    typeof p === 'string' &&
      !path.isAbsolute(p) &&
      !p.split('/').some((x) => !x || x === '.' || x === '..'),
    'expected relative path'
  );
  return p;
}
for (const [name, t] of Object.entries(tasks)) {
  assert(
    nameOK(name) && ['test', 'bundle'].includes(t.kind),
    'invalid task ' + name + ' (allowed characters: A-Za-z0-9_:.-, no path traversal)'
  );
  rel(t.entry);
  if (t.kind === 'test') assert(t.entry.endsWith('.cjs'), 'expected CommonJS test');
  assert(Array.isArray(t.inputs) && t.inputs.length, 'declare task inputs');
  t.inputs.forEach(rel);
  (t.exclude || []).forEach(rel);
}
const pool = new Map(),
  contexts = new Map(),
  history = new Map(),
  fileHashCache = new Map();
const written = new Map();
const outputs = fs.mkdtempSync(path.join(tmpdir(), 'pulse-output-'));
let current = null;
let executing = false;
let shuttingDown = false;
const duration = (since) => Math.round(performance.now() - since);

function killGroup(child) {
  if (!child?.pid) return;
  if (process.platform !== 'win32') {
    try {
      process.kill(-child.pid, 'SIGKILL');
      return;
    } catch {}
  }
  try {
    child.kill('SIGKILL');
  } catch {}
}

function isAllowedNodeModule(absFile, root, install) {
  let realFile = absFile;
  if (fs.existsSync(absFile)) {
    try {
      realFile = fs.realpathSync.native(absFile);
    } catch {}
  }
  if (install !== root && (realFile === install || realFile.startsWith(install + path.sep))) {
    return true;
  }
  const relPath = path.relative(root, realFile);
  if (!relPath.startsWith('..') && !path.isAbsolute(relPath)) {
    if (relPath.split(path.sep).includes('node_modules')) return true;
  }
  return false;
}

function manual(root, names) {
  assert(roots.has(root), 'checkout not registered in this session');
  const { install, modulesRoot } = dependencies(root);
  const files = new Map(),
    groups = new Map();
  const nowMs = Date.now();
  function file(p) {
    if (!files.has(p)) {
      const abs = path.join(root, p);
      const st = fs.lstatSync(abs, { bigint: true });
      assert(
        !st.isSymbolicLink() && fs.realpathSync.native(abs) === abs && st.isFile(),
        'not a regular local input: ' + p
      );
      const token = [st.dev, st.ino, st.size, st.ctimeNs, st.mtimeNs].join('/');
      const racy =
        Math.abs(nowMs - Number(st.mtimeNs) / 1e6) < 1000 ||
        Math.abs(nowMs - Number(st.ctimeNs) / 1e6) < 1000;
      let cached = !racy ? fileHashCache.get(abs) : undefined;
      if (!cached || cached.token !== token) {
        const digest = hash(fs.readFileSync(abs));
        if (fileHashCache.size >= 32000) fileHashCache.delete(fileHashCache.keys().next().value);
        cached = { token, digest };
        fileHashCache.set(abs, cached);
      }
      files.set(p, cached.digest);
    }
    return files.get(p);
  }
  function group(t) {
    const key = JSON.stringify([t.inputs, t.exclude, t.ignoreTestFiles]);
    if (groups.has(key)) return groups.get(key);
    const selected = new Set();
    function walk(p) {
      if (t.exclude?.includes(p)) return;
      const abs = path.join(root, p),
        stat = fs.lstatSync(abs);
      assert(
        !stat.isSymbolicLink() && fs.realpathSync.native(abs) === abs,
        'symlinked input: ' + p
      );
      if (stat.isDirectory()) {
        for (const leaf of fs.readdirSync(abs)) walk(p + '/' + leaf);
      } else if (!t.ignoreTestFiles || !p.endsWith('.test.cjs')) selected.add(p);
    }
    t.inputs.forEach(walk);
    for (const manifest of [...manifests, 'tsconfig.json', 'jsconfig.json']) {
      if (fs.existsSync(path.join(root, manifest))) selected.add(manifest);
    }
    const list = [...selected].sort().map((p) => [p, file(p)]);
    const signature = hash(JSON.stringify([install, process.version, list]));
    const value = { signature, selected };
    groups.set(key, value);
    return value;
  }
  return names.map((name) => {
    assert(nameOK(name) && Object.hasOwn(tasks, name), 'unknown task: ' + name);
    const t = tasks[name];
    try {
      const { signature, selected } = group(t);
      const version = hash(JSON.stringify([name, t, signature, file(t.entry)]));
      return {
        name,
        t,
        root,
        install,
        modulesRoot,
        signature,
        selected,
        version,
        key: t.reuse === true ? version : '',
      };
    } catch (e) {
      // D7: Isolate missing/deleted entry or input file errors per-task instead of aborting the batch.
      if (e?.code === 'ENOENT') {
        const msg = String(e.message || e);
        return {
          name,
          t,
          root,
          install,
          modulesRoot,
          signature: 'missing:' + name,
          selected: new Set(),
          version: hash(JSON.stringify(['missing', name, t.entry, msg])),
          key: '',
          missingError: msg,
        };
      }
      throw e;
    }
  });
}
function snapshot(root, selection) {
  assert(roots.has(root), 'checkout not registered in this session');
  const selected = selection.filter((name) => Object.hasOwn(tasks, name));
  const jobs = manual(root, selection.length ? selected : Object.keys(tasks));
  if (graph && (!selection.length || selected.length !== selection.length)) {
    const { install, modulesRoot } = dependencies(root);
    assert(modulesRoot === root, 'native tests require locally resolvable dependencies');
    const extra = graph.snapshot(
      root,
      install,
      selection.filter((n) => !Object.hasOwn(tasks, n))
    );
    for (const j of extra) assert(!Object.hasOwn(tasks, j.name), 'name collision ' + j.name);
    jobs.push(...extra);
  } else assert(!selection.length || selected.length === selection.length, 'unknown task');
  return jobs;
}
function drop(id) {
  const w = pool.get(id);
  if (w) {
    pool.delete(id);
    killGroup(w.child);
  }
}
function executeTest(job, fresh) {
  const { name, t, root, signature } = job;
  const id = JSON.stringify([root, name]);
  let w = pool.get(id);
  if (
    w &&
    (fresh ||
      w.signature !== signature ||
      w.modulesRoot !== job.modulesRoot ||
      w.rounds >= 64 ||
      !w.child.connected)
  ) {
    drop(id);
    w = null;
  }
  const mode = w ? 'warm' : 'cold';
  if (!w) {
    while (pool.size >= maxWorkers) {
      const idle = [...pool].find(([, worker]) => !worker.busy);
      assert(idle, 'worker budget exceeded');
      drop(idle[0]);
    }
    const child = fork(path.join(__dirname, 'test-worker.cjs'), [path.join(root, t.entry)], {
      cwd: root,
      silent: true,
      detached: process.platform !== 'win32',
      execArgv: [],
      env: {
        ...process.env,
        PWD: root,
        ...(job.modulesRoot !== root ? { NODE_PATH: job.install } : {}),
      },
    });
    w = { child, signature, modulesRoot: job.modulesRoot, rounds: 0, log: '' };
    for (const stream of [child.stdout, child.stderr])
      stream.on('data', (b) => {
        w.log = (w.log + b).slice(-2000);
      });
    child.on('exit', () => {
      if (pool.get(id) === w) pool.delete(id);
    });
  }
  pool.delete(id);
  pool.set(id, w);
  w.busy = true;
  w.rounds++;
  w.log = '';
  return new Promise((resolve) => {
    const child = w.child;
    let settled = false;
    const lost = (code) =>
      finish({ ok: false, detail: 'test process exited or failed: ' + code + ' ' + w.log });
    const timer = setTimeout(() => lost('timeout'), cfg.timeoutMs ?? 30000);
    function finish(result) {
      if (settled) return;
      settled = true;
      w.busy = false;
      clearTimeout(timer);
      child.off('message', finish);
      child.off('exit', lost);
      child.off('error', lost);
      for (const file of result.loaded ?? []) {
        const p = path.relative(root, file).split(path.sep).join('/');
        if (
          !isAllowedNodeModule(file, root, job.install) &&
          p !== t.entry &&
          !job.selected.has(p)
        ) {
          result.ok = false;
          result.detail = 'undeclared module: ' + p;
          break;
        }
      }
      delete result.loaded;
      if (!result.ok || fresh || !t.warm) drop(id);
      resolve({ ...result, mode });
    }
    child.once('message', finish);
    child.once('exit', lost);
    child.once('error', lost);
    try {
      child.send('run');
    } catch (e) {
      lost(e.code || e.message || 'send');
    }
  });
}
function withTimeout(promise, ms, onTimeout) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => {
        try {
          onTimeout?.();
        } catch {}
        reject(Error('bundle timed out after ' + ms + 'ms'));
      }, ms);
    }),
  ]).finally(() => clearTimeout(timer));
}
async function bundle(job, fresh) {
  const { t, name, root, selected } = job;
  const id = JSON.stringify([root, name]);
  const timeoutMs = cfg.timeoutMs ?? 30000;
  const esbuild = createRequire(path.join(job.modulesRoot, 'package.json'))('esbuild');
  const define = { ...t.define };
  for (const [symbol, p] of Object.entries(t.base64 || {})) {
    assert(selected.has(p), 'embedded file must be a declared input');
    define[symbol] = JSON.stringify(fs.readFileSync(path.join(root, p), 'base64'));
  }
  const opts = {
    absWorkingDir: root,
    nodePaths: job.modulesRoot === root ? [] : [job.install],
    entryPoints: [t.entry],
    format: 'esm',
    bundle: true,
    minify: true,
    metafile: true,
    write: false,
    logLevel: 'silent',
    define,
  };
  const options = JSON.stringify([opts, job.install]);
  let ctx = contexts.get(id);
  if (ctx && (fresh || ctx.options !== options)) {
    await ctx.engine.dispose();
    contexts.delete(id);
    ctx = null;
  }
  const mode = ctx ? 'incremental' : 'cold';
  if (!ctx && !fresh) {
    ctx = {
      options,
      engine: await withTimeout(esbuild.context(opts), timeoutMs),
    };
    contexts.set(id, ctx);
  }
  let result;
  try {
    result = await withTimeout(ctx ? ctx.engine.rebuild() : esbuild.build(opts), timeoutMs, () => {
      if (ctx) {
        contexts.delete(id);
        ctx.engine.dispose().catch(() => {});
      }
    });
  } catch (e) {
    if (ctx) {
      contexts.delete(id);
      ctx.engine.dispose().catch(() => {});
    }
    throw e;
  }
  for (const p of Object.keys(result.metafile.inputs)) {
    if (p.startsWith('<define:') && p.endsWith('>') && Object.hasOwn(define, p.slice(8, -1)))
      continue;
    const abs = path.resolve(root, p);
    const local = path.relative(root, abs).split(path.sep).join('/');
    assert(
      local === t.entry || selected.has(local) || isAllowedNodeModule(abs, root, job.install),
      'undeclared input: ' + p
    );
  }
  assert.equal(result.outputFiles.length, 1);
  const bytes = result.outputFiles[0].contents;
  const digest = hash(bytes);
  const artifact = path.join(outputs, digest + '.js');
  const prior = written.get(job.version);
  if (prior && prior !== digest)
    throw Error('different output for identical inputs, restart the session');
  if (!validArtifact(digest)) {
    const tmp = artifact + '.' + process.pid + '.' + Math.random().toString(36).slice(2) + '.tmp';
    try {
      fs.writeFileSync(tmp, bytes, { flag: 'wx', mode: 0o400 });
      fs.renameSync(tmp, artifact);
    } catch (e) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {}
      if (!validArtifact(digest)) throw e;
    }
  }
  written.delete(job.version);
  written.set(job.version, digest);
  while (written.size > 128) {
    const first = written.keys().next().value;
    const old = written.get(first);
    written.delete(first);
    if (![...written.values()].includes(old))
      fs.rmSync(path.join(outputs, old + '.js'), { force: true });
  }
  return { ok: true, mode, digest, artifact };
}
function validArtifact(digest) {
  if (!digest) return false;
  try {
    return hash(fs.readFileSync(path.join(outputs, digest + '.js'))) === digest;
  } catch {
    return false;
  }
}
async function reset() {
  for (const id of pool.keys()) drop(id);
  killAllNative();
  await Promise.allSettled([...contexts.values()].map((c) => c.engine.dispose()));
  contexts.clear();
  history.clear();
  fileHashCache.clear();
  graph?.clear();
}
function cleanupSync() {
  for (const id of pool.keys()) drop(id);
  killAllNative();
  try {
    monitor?.close();
  } catch {}
  if (trace !== null) {
    try {
      fs.closeSync(trace);
    } catch {}
    trace = null;
  }
  try {
    fs.rmSync(outputs, { recursive: true, force: true });
  } catch {}
}
async function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  cleanupSync();
  await Promise.allSettled([
    ...[...contexts.values()].map((c) => c.engine.dispose()),
    shadow?.close(),
  ]);
  contexts.clear();
  cleanupSync();
  process.exit(code);
}
process.on('SIGTERM', () => {
  shutdown(0);
});
process.on('SIGINT', () => {
  shutdown(0);
});
process.on('exit', cleanupSync);
process.stdout.on('error', () => {
  shutdown(0);
});
process.stdin.on('end', () => {
  if (executing) shutdown(0);
});
process.stdin.on('close', () => {
  if (executing) shutdown(0);
});

async function execute(msg) {
  const batches = current;
  current = null;
  executing = true;
  try {
    const pending = batches.flatMap(({ jobs }, index) => {
      const byName = new Map(jobs.map((j) => [j.name, j]));
      return msg.groups[index].map((name) => byName.get(name));
    });
    // One queue, one concurrency budget. Only share successful opt-in results.
    const unique = new Map(),
      duplicates = new Map(),
      queue = [];
    for (const job of pending) {
      const identity =
        job.key ||
        (job.isolated && !job.unresolved && cfg.suite?.reuse === true ? job.version : '');
      if (!job.independent && identity && unique.has(identity))
        duplicates.set(job, unique.get(identity));
      else {
        if (!job.independent && identity) unique.set(identity, job);
        queue.push(job);
      }
    }
    const weight = (j) => history.get(j.name) ?? cfg.priority?.[j.name] ?? 0;
    queue.sort((a, b) => weight(b) - weight(a));
    emit('schedule', {
      clients: batches.length,
      requested: batches.reduce((n, b) => n + b.jobs.length, 0),
      queued: queue.length,
      duplicates: duplicates.size,
    });
    const rows = new Map();
    async function drain(work) {
      while (work.length) {
        const j = work.shift(),
          start = performance.now();
        let result;
        try {
          emit('start', {
            root: j.root,
            name: j.name,
            broad: j.broad,
            files: j.files?.length,
            reason: j.reason,
            key: j.key,
          });
          if (j.missingError) {
            result = { ok: false, mode: 'error', detail: j.missingError };
          } else {
            result = await (j.t.kind === 'test'
              ? executeTest(j, msg.fresh)
              : j.t.kind === 'bundle'
                ? bundle(j, msg.fresh)
                : native(j, cfg));
          }
        } catch (e) {
          result = { ok: false, mode: 'error', detail: String(e.stack || e).slice(0, 2400) };
        }
        reads.finish(j, result);
        const ms = duration(start);
        if (result.ok) history.set(j.name, ms);
        if (shadow && j.t.kind === 'native' && j.key && result.ok)
          result.proof = audit.proof(result);
        emit('end', {
          root: j.root,
          name: j.name,
          ms,
          ok: result.ok,
          runtimeInputs: j.runtimeInputs?.length,
          unsafeReads: j.unsafeReads,
          tests: result.tests,
          skipped: result.skipped,
        });
        rows.set(j, {
          name: j.name,
          key: j.key,
          usable: Boolean(j.key),
          source: j.root,
          reason: j.reason,
          ms,
          ...result,
        });
      }
    }
    async function runQueue() {
      const waiting = queue.splice(0);
      const isolated = waiting.filter((j) => j.isolated);
      if (isolated.length) await drain(isolated);
      const regular = waiting.filter((j) => !j.isolated);
      await Promise.all(
        Array.from({ length: Math.min(slots, regular.length) }, () => drain(regular))
      );
    }
    await runQueue();
    for (const [copy, original] of duplicates) {
      const row = rows.get(original);
      if (row.ok && reads.canShare(original, copy))
        rows.set(copy, { ...row, mode: 'shared', ms: 0, reason: 'same inputs in this batch' });
      else {
        copy.reason = row.ok
          ? 'runtime inputs differ or could not be verified'
          : 'matching job failed in another worktree';
        queue.push(copy);
      }
    }
    if (queue.length) await runQueue();
    // A cached pass can change while other clients are still joining the batch.
    for (const { root, names, jobs } of batches) {
      const after = snapshot(root, names);
      if (after.length !== jobs.length || after.some((j, i) => !reads.unchanged(jobs[i], j))) {
        await reset();
        emit('error', { message: 'inputs changed' });
        return { code: 2, message: 'Inputs changed during validation. Results discarded, retry.' };
      }
    }
    shadow?.offer(batches, rows, msg.proofs, sequence);
    emit('complete', {
      clients: batches.length,
      failures: [...rows.values()].filter((r) => !r.ok).length,
    });
    return { rows: pending.map((j) => rows.get(j)), shadow: shadow?.status() };
  } finally {
    executing = false;
  }
}
function explain(job, msg) {
  if (msg.fresh) return 'fresh execution requested';
  if (msg.rerun) return 'rerun requested';
  if (job.missingError) return 'missing task entry or input';
  if (job.quarantined) return 'shadow mismatch, reuse quarantined';
  if (job.unresolved) return 'unresolved local import, result reuse disabled';
  if (job.isolated) return 'isolated check, no reuse across batches';
  if (!job.key) return 'reuse disabled';
  if (
    job.t.kind === 'bundle' &&
    written.has(job.version) &&
    !validArtifact(written.get(job.version))
  )
    return 'missing or damaged output';
  if (job.installChanged) return 'dependency installation changed';
  if (job.changes === null) return 'first scan of this selection';
  if (job.changes?.length) {
    const kind = job.shapeChanged ? 'scope or manifest' : job.broad ? 'full scope' : 'dependency';
    return kind + ' changed · ' + job.changes.join(', ');
  }
  if (job.shapeChanged) return 'directory membership changed';
  return 'no matching successful result';
}
async function dispatch(msg) {
  const stats = shadow?.status();
  const summary = stats
    ? 'shadow · ' +
      stats.matched +
      ' matched · ' +
      stats.mismatched +
      ' mismatched · ' +
      stats.inconclusive +
      ' inconclusive · ' +
      (stats.pending + stats.running) +
      ' outstanding · ' +
      stats.dropped +
      ' dropped · ' +
      stats.backgroundMs +
      'ms background' +
      (stats.lastMismatch ? ' · ' + stats.lastMismatch : '')
    : 'shadow disabled';
  if (msg.action === 'shadow')
    return { code: stats ? (stats.mismatched ? 1 : 0) : 2, shadow: stats, message: summary };
  if (msg.action === 'status')
    return {
      shadow: stats,
      message:
        roots.size +
        ' worktrees · ' +
        slots +
        ' slots · ' +
        pool.size +
        ' resident tests · ' +
        contexts.size +
        ' bundle contexts · ' +
        Object.keys(tasks).join(', ') +
        (graph ? ' · ' + cfg.suite.patterns.join(', ') : '') +
        (stats ? ' · ' + summary : ''),
    };
  if (msg.action === 'clear') {
    if (shadow) {
      await shadow.close();
      shadow = audit.createShadow(cfg, emit);
      emit('shadow-reset', { shadow: shadow.status() });
    }
    await reset();
    reads.clear();
    written.clear();
    for (const p of fs.readdirSync(outputs)) fs.unlinkSync(path.join(outputs, p));
    return { message: 'cache and workers cleared' };
  }
  if (msg.action === 'run' || msg.action === 'append') {
    if (msg.action === 'run') {
      shadow?.pause();
      sequence++;
    }
    const names = msg.tasks.length ? msg.tasks : (cfg.defaults ?? []);
    assert(names.length === new Set(names).size, 'empty or duplicate task selection');
    const jobs = snapshot(msg.root, names).map((job) => {
      job = reads.plan(job);
      if (shadow?.quarantined(job.name)) job = { ...job, key: '', quarantined: true };
      return { ...job, reason: explain(job, msg) };
    });
    assert(jobs.length, 'empty selection');
    emit('scan', { root: msg.root });
    emit('plan', {
      root: msg.root,
      jobs: jobs.map((j) => ({ name: j.name, key: j.key, broad: j.broad, files: j.files?.length })),
    });
    const batch = { root: msg.root, names, jobs };
    if (msg.action === 'append') current.push(batch);
    else current = [batch];
    return {
      rows: jobs.map(({ name, key, t, version }) => ({
        name,
        key,
        usable: Boolean(key) && (t.kind !== 'bundle' || validArtifact(written.get(version))),
      })),
    };
  }
  if (msg.action === 'execute' && current) return execute(msg);
  throw Error('bad request');
}
async function main() {
  const input = createInterface({ input: process.stdin });
  try {
    for await (const line of input) {
      let response, msg;
      try {
        msg = JSON.parse(line);
        response = await dispatch(msg);
      } catch (e) {
        if (msg?.action !== 'append') {
          current = null;
          await reset();
          emit('error', { message: e.message });
        }
        response = { code: 2, message: e.message };
      }
      process.stdout.write(JSON.stringify(response) + '\n');
      if (!current) shadow?.resume();
    }
  } finally {
    await reset();
    await shadow?.close();
    cleanupSync();
  }
}
main().catch((e) => {
  console.error(e);
  process.exit(2);
});
