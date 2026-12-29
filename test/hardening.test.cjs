'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { createGraph } = require('../runtime/graph.cjs');

const execFileAsync = promisify(execFile);
const binary = path.resolve(__dirname, '../pulse');

function writeFile(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

async function waitForFile(file, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(file)) return;
    await delay(10);
  }
  assert.fail('timed out waiting for ' + file);
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

async function waitForPidDead(pid, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await delay(20);
  }
  return !isPidAlive(pid);
}

async function getFreePort() {
  const srv = net.createServer();
  srv.listen(0, '127.0.0.1');
  await once(srv, 'listening');
  const { port } = srv.address();
  srv.close();
  await once(srv, 'close');
  return port;
}

function httpGetJson(port, urlPath) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: urlPath }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (body += c));
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, json: JSON.parse(body) });
        } catch (err) {
          reject(err);
        }
      });
    });
    req.on('error', reject);
  });
}

async function startDaemon(t, base, config) {
  fs.mkdirSync(base, { recursive: true });
  const sock = path.join(base, 'pulse.sock');
  const cfgPath = path.join(base, 'pulse.config.json');
  fs.writeFileSync(cfgPath, JSON.stringify(config));
  const env = { ...process.env, PULSE_SOCKET: sock };
  delete env.NODE_TEST_CONTEXT;
  let stderr = '';
  const daemon = spawn(binary, ['serve', cfgPath], {
    env,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  daemon.stderr.setEncoding('utf8');
  daemon.stderr.on('data', (d) => (stderr += d));
  const closed = once(daemon, 'exit');

  const call = async (cwd, ...args) => {
    try {
      const res = await execFileAsync(binary, [...args, '--json'], {
        cwd,
        env,
        timeout: 20000,
        maxBuffer: 64 << 20,
      });
      return { code: 0, json: JSON.parse(res.stdout), stdout: res.stdout, stderr: res.stderr };
    } catch (err) {
      if (err.stdout) {
        return {
          code: err.code,
          json: JSON.parse(err.stdout),
          stdout: err.stdout,
          stderr: err.stderr,
        };
      }
      throw err;
    }
  };

  t.after(async () => {
    if (daemon.exitCode === null) {
      await call(base, 'stop').catch(() => daemon.kill('SIGTERM'));
      await Promise.race([closed, delay(3000)]);
      if (daemon.exitCode === null) daemon.kill('SIGKILL');
    }
    await closed.catch(() => {});
  });

  await waitForFile(sock);
  return { daemon, sock, lock: sock + '.lock', env, closed, call, getStderr: () => stderr };
}

function writeMockEsbuild(modulesRoot) {
  writeFile(
    modulesRoot,
    'node_modules/esbuild/package.json',
    JSON.stringify({ name: 'esbuild', main: 'index.js' })
  );
  writeFile(
    modulesRoot,
    'node_modules/esbuild/index.js',
    `
'use strict';
const fs = require('node:fs');
const path = require('node:path');
function buildOne(opts) {
  const entry = opts.entryPoints[0];
  const abs = path.resolve(opts.absWorkingDir, entry);
  const src = fs.readFileSync(abs, 'utf8');
  const inputs = { [entry]: { bytes: Buffer.byteLength(src) } };
  const depMatch = src.match(/from\\s+['"](.+?)['"]/);
  let depSrc = '';
  if (depMatch) {
    const depAbs = path.resolve(path.dirname(abs), depMatch[1]);
    const depRel = path.relative(opts.absWorkingDir, depAbs).split(path.sep).join('/');
    depSrc = fs.readFileSync(depAbs, 'utf8');
    inputs[depRel] = { bytes: Buffer.byteLength(depSrc) };
  }
  return {
    metafile: { inputs },
    outputFiles: [{ contents: Buffer.from(src + '\\n' + depSrc) }],
  };
}
module.exports = {
  async build(opts) { return buildOne(opts); },
  async context(opts) {
    return {
      async rebuild() { return buildOne(opts); },
      async dispose() {},
    };
  },
};
`
  );
}

// ============================================================================
// 1. Cache Soundness Regressions (C2, C3, C4, C5, C6, C7, C8, C12, Edge/Reset)
// ============================================================================

test('C2: node:sqlite and node:test snapshot tests disable reuse and catch disk mutations', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-c2-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'repo');
  fs.mkdirSync(path.join(root, 'node_modules'), { recursive: true });
  writeFile(root, 'package.json', '{"name":"c2-fixture"}');

  // SQLite test (no fs import!)
  writeFile(
    root,
    'src/db.test.cjs',
    `
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
test('reads sqlite db', () => {
  const db = new DatabaseSync('outside.db');
  const row = db.prepare('SELECT v FROM kv WHERE k = ?').get('a');
  db.close();
  assert.equal(row.v, 1);
});
`
  );
  // Seed SQLite DB outside scope
  const { DatabaseSync } = require('node:sqlite');
  const dbPath = path.join(root, 'outside.db');
  {
    const db = new DatabaseSync(dbPath);
    db.exec("CREATE TABLE kv (k TEXT PRIMARY KEY, v INTEGER); INSERT INTO kv VALUES ('a', 1);");
    db.close();
  }

  // Snapshot test (no fs import!)
  writeFile(
    root,
    'src/snap.test.cjs',
    `
const { test } = require('node:test');
test('matches snapshot', (t) => {
  t.assert.snapshot({ v: 1 });
});
`
  );
  writeFile(
    root,
    'src/snap.test.cjs.snapshot',
    'exports[`matches snapshot 1`] = `\n{\n  "v": 1\n}\n`;\n'
  );

  const suite = { scope: ['src'], patterns: ['src/*.test.cjs'], reuse: true };
  const graph = createGraph(suite);
  const plan = graph.snapshot(root, 'deps', []);
  for (const job of plan) {
    assert.equal(job.unresolved, true, `${job.name} must be unresolved`);
    assert.equal(job.key, '', `${job.name} must disable reuse key`);
  }

  const daemon = await startDaemon(t, base, { roots: [root], suite });
  const r1 = await daemon.call(root, 'run');
  assert.equal(r1.code, 0);
  assert(r1.json.rows.every((r) => r.usable === false && r.mode === 'process'));

  // Mutate outside SQLite DB and snapshot file
  {
    const db = new DatabaseSync(dbPath);
    db.exec("UPDATE kv SET v = 999 WHERE k = 'a';");
    db.close();
  }
  writeFile(
    root,
    'src/snap.test.cjs.snapshot',
    'exports[`matches snapshot 1`] = `\n{\n  "v": 999\n}\n`;\n'
  );

  const r2 = await daemon.call(root, 'run');
  assert.equal(r2.code, 1);
  assert.equal(r2.json.rows.find((r) => r.name === 'src/db.test.cjs').ok, false);
  assert.equal(r2.json.rows.find((r) => r.name === 'src/snap.test.cjs').ok, false);
});

test('C3: #imports and self-referencing exports outside scope disable reuse', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-c3-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'repo');
  fs.mkdirSync(path.join(root, 'node_modules'), { recursive: true });
  writeFile(
    root,
    'package.json',
    JSON.stringify({
      name: 'selfpkg',
      imports: {
        '#out': './outside/val.cjs',
        '#inside': './src/in.cjs',
      },
      exports: {
        './out': './outside/val.cjs',
        './inside': './src/in.cjs',
      },
    })
  );
  writeFile(root, 'outside/val.cjs', 'module.exports = 1;');
  writeFile(root, 'src/in.cjs', 'module.exports = 10;');
  writeFile(
    root,
    'src/hash.test.cjs',
    "const { test } = require('node:test'); const assert = require('node:assert/strict'); test('hash', () => assert.equal(require('#out'), 1));"
  );
  writeFile(
    root,
    'src/self.test.cjs',
    "const { test } = require('node:test'); const assert = require('node:assert/strict'); test('self', () => assert.equal(require('selfpkg/out'), 1));"
  );
  writeFile(
    root,
    'src/in.test.cjs',
    "const { test } = require('node:test'); const assert = require('node:assert/strict'); test('in', () => assert.equal(require('#inside'), 10));"
  );

  const suite = { scope: ['src'], patterns: ['src/*.test.cjs'], reuse: true };
  const plan = createGraph(suite).snapshot(root, 'deps', []);
  assert.equal(plan.find((j) => j.name === 'src/hash.test.cjs').unresolved, true);
  assert.equal(plan.find((j) => j.name === 'src/hash.test.cjs').key, '');
  assert.equal(plan.find((j) => j.name === 'src/self.test.cjs').unresolved, true);
  assert.equal(plan.find((j) => j.name === 'src/self.test.cjs').key, '');
  assert.equal(plan.find((j) => j.name === 'src/in.test.cjs').unresolved, false);
  assert.ok(plan.find((j) => j.name === 'src/in.test.cjs').key);

  const daemon = await startDaemon(t, base, { roots: [root], suite });
  const r1 = await daemon.call(root, 'run');
  assert.equal(r1.code, 0);

  writeFile(root, 'outside/val.cjs', 'module.exports = 999;');
  const r2 = await daemon.call(root, 'run');
  assert.equal(r2.code, 1);
  assert.equal(r2.json.rows.find((r) => r.name === 'src/hash.test.cjs').ok, false);
  assert.equal(r2.json.rows.find((r) => r.name === 'src/self.test.cjs').ok, false);
  assert.equal(r2.json.rows.find((r) => r.name === 'src/in.test.cjs').mode, 'cached');
});

test('C4: symlink in scope pointing outside scope disables reuse for outside sibling edits', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-c4-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'repo');
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.mkdirSync(path.join(root, 'node_modules'), { recursive: true });
  writeFile(root, 'package.json', '{"name":"c4"}');
  writeFile(root, 'outside/sibling.cjs', 'module.exports = 1;');
  writeFile(root, 'outside/target.cjs', "module.exports = require('./sibling.cjs');");
  fs.symlinkSync('../outside/target.cjs', path.join(root, 'src/linked.cjs'));
  writeFile(
    root,
    'src/link.test.cjs',
    "const { test } = require('node:test'); const assert = require('node:assert/strict'); test('link', () => assert.equal(require('./linked.cjs'), 1));"
  );

  const suite = { scope: ['src'], patterns: ['src/*.test.cjs'], reuse: true };
  const [job] = createGraph(suite).snapshot(root, 'deps', []);
  assert.equal(job.unresolved, true);
  assert.equal(job.key, '');

  const daemon = await startDaemon(t, base, { roots: [root], suite });
  assert.equal((await daemon.call(root, 'run')).code, 0);

  writeFile(root, 'outside/sibling.cjs', 'module.exports = 999;');
  const r2 = await daemon.call(root, 'run');
  assert.equal(r2.code, 1);
  assert.equal(r2.json.rows[0].ok, false);
});

test('C5 & C6: named test task catches await import(), ../other/node_modules, and delete require.cache', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-c56-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'repo');
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.mkdirSync(path.join(root, 'node_modules'), { recursive: true });
  writeFile(root, 'package.json', '{"name":"c56"}');
  writeFile(root, 'package-lock.json', '{}');
  writeFile(root, 'src/declared.cjs', 'module.exports = 1;');
  writeFile(root, 'outside/secret.mjs', 'export const val = 1;');
  writeFile(root, 'outside/hidden.cjs', 'module.exports = 1;');
  writeFile(base, 'other/node_modules/ext.cjs', 'module.exports = 1;');

  writeFile(
    root,
    't-esm.test.cjs',
    `
const { test } = require('node:test');
const assert = require('node:assert/strict');
test('esm import outside inputs', async () => {
  const mod = await import('./outside/secret.mjs');
  assert.equal(mod.val, 1);
});
`
  );
  writeFile(
    root,
    't-extnm.test.cjs',
    `
const { test } = require('node:test');
const assert = require('node:assert/strict');
test('external node_modules outside root', () => {
  assert.equal(require('../other/node_modules/ext.cjs'), 1);
});
`
  );
  writeFile(
    root,
    't-delcache.test.cjs',
    `
const { test } = require('node:test');
const assert = require('node:assert/strict');
test('delete require.cache bypass', () => {
  const p = require.resolve('./outside/hidden.cjs');
  assert.equal(require(p), 1);
  delete require.cache[p];
});
`
  );

  const daemon = await startDaemon(t, base, {
    roots: [root],
    modulesFrom: root,
    tasks: {
      esm: { kind: 'test', entry: 't-esm.test.cjs', inputs: ['src'], reuse: true, warm: true },
      extnm: { kind: 'test', entry: 't-extnm.test.cjs', inputs: ['src'], reuse: true, warm: true },
      delcache: {
        kind: 'test',
        entry: 't-delcache.test.cjs',
        inputs: ['src'],
        reuse: true,
        warm: true,
      },
    },
  });

  for (const [taskName, expectedSub] of [
    ['esm', 'outside/secret.mjs'],
    ['extnm', 'other/node_modules/ext.cjs'],
    ['delcache', 'outside/hidden.cjs'],
  ]) {
    const res = await daemon.call(root, 'run', taskName);
    assert.equal(res.code, 1, `${taskName} must fail on undeclared input`);
    assert.equal(res.json.rows[0].ok, false);
    assert.match(res.json.rows[0].detail, /undeclared (?:input|module)/);
    assert.ok(
      res.json.rows[0].detail.includes(expectedSub),
      `expected ${expectedSub} in ${res.json.rows[0].detail}`
    );
  }
});

test('C7 & C8: new Function(...) and require.resolve(spec, { paths }) disable reuse', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-c78-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'repo');
  fs.mkdirSync(path.join(root, 'node_modules'), { recursive: true });
  writeFile(root, 'package.json', '{"name":"c78"}');
  writeFile(root, 'outside/secret.txt', 'OK');
  writeFile(root, 'outside/alt/leaf.cjs', 'module.exports = 1;');
  writeFile(root, 'src/leaf.cjs', 'module.exports = 1;');

  writeFile(
    root,
    'src/fn.test.cjs',
    `
const { test } = require('node:test');
const assert = require('node:assert/strict');
test('new Function dynamic read', () => {
  const reader = new Function('p', 'return process.getBuiltinModule("fs").readFileSync(p, "utf8")');
  assert.equal(reader('outside/secret.txt'), 'OK');
});
`
  );
  writeFile(
    root,
    'src/resolve.test.cjs',
    `
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
test('require.resolve with paths', () => {
  const resolved = require.resolve('./leaf.cjs', { paths: [path.resolve(__dirname, '../outside/alt')] });
  assert.equal(require(resolved), 1);
});
`
  );

  const suite = { scope: ['src'], patterns: ['src/*.test.cjs'], reuse: true };
  const plan = createGraph(suite).snapshot(root, 'deps', []);
  assert.equal(plan.find((j) => j.name === 'src/fn.test.cjs').unresolved, true);
  assert.equal(plan.find((j) => j.name === 'src/fn.test.cjs').key, '');
  assert.equal(plan.find((j) => j.name === 'src/resolve.test.cjs').unresolved, true);
  assert.equal(plan.find((j) => j.name === 'src/resolve.test.cjs').key, '');

  const daemon = await startDaemon(t, base, { roots: [root], suite });
  assert.equal((await daemon.call(root, 'run')).code, 0);

  writeFile(root, 'outside/secret.txt', 'BROKEN');
  writeFile(root, 'outside/alt/leaf.cjs', 'module.exports = 999;');
  const r2 = await daemon.call(root, 'run');
  assert.equal(r2.code, 1);
  assert.equal(r2.json.rows.find((r) => r.name === 'src/fn.test.cjs').ok, false);
  assert.equal(r2.json.rows.find((r) => r.name === 'src/resolve.test.cjs').ok, false);
});

test('C12: out-of-scope fs.readFileSync disables reuse across worktrees (zero stale shared passes)', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-c12-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const wt1 = path.join(base, 'wt-1');
  const wt2 = path.join(base, 'wt-2');
  const testCode = `
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
test('reads fixture outside scope', () => {
  const data = JSON.parse(fs.readFileSync(path.join(__dirname, '../../../outside.json'), 'utf8'));
  assert.equal(data.ok, true);
});
`;
  const relLiteralCode = `
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
test('reads literal relative path escaping scope', () => {
  const data = JSON.parse(fs.readFileSync('packages/../outside.json', 'utf8'));
  assert.equal(data.ok, true);
});
`;
  for (const root of [wt1, wt2]) {
    fs.mkdirSync(path.join(root, 'node_modules'), { recursive: true });
    writeFile(root, 'package.json', '{"name":"c12"}');
    writeFile(root, 'outside.json', '{"ok":true}');
    writeFile(root, 'packages/pkg/test/c12-join.test.cjs', testCode);
    writeFile(root, 'packages/pkg/test/c12-lit.test.cjs', relLiteralCode);
  }

  const suite = {
    scope: ['packages'],
    patterns: ['packages/*/test/*.test.cjs'],
    reuse: true,
  };
  // Also verify direct literal fs.readFileSync('../../../outside.json') at graph level
  const graphOnlyRoot = path.join(base, 'graph-only');
  writeFile(graphOnlyRoot, 'package.json', '{"name":"c12-lit"}');
  writeFile(
    graphOnlyRoot,
    'packages/pkg/test/direct.test.cjs',
    "const fs = require('node:fs'); fs.readFileSync('../../../outside.json', 'utf8');"
  );
  const directPlan = createGraph(suite).snapshot(graphOnlyRoot, 'deps', []);
  assert.equal(directPlan[0].unresolved, true);
  assert.equal(directPlan[0].key, '');
  const plan = createGraph(suite).snapshot(wt1, 'deps', []);
  for (const j of plan) {
    assert.equal(j.unresolved, true, `${j.name} should be unresolved`);
    assert.equal(j.key, '', `${j.name} should disable reuse`);
  }

  const daemon = await startDaemon(t, base, { roots: [wt1, wt2], suite });
  const r1 = await daemon.call(wt1, 'run');
  assert.equal(r1.code, 0);
  assert(r1.json.rows.every((r) => r.usable === false));

  // Mutate wt-2 outside.json ONLY; wt-2 must NOT get a stale shared pass from wt-1
  writeFile(wt2, 'outside.json', '{"ok":false}');
  const r2 = await daemon.call(wt2, 'run');
  assert.equal(r2.code, 1);
  assert(r2.json.rows.every((r) => r.ok === false && r.mode === 'process'));
});

test('Edge cases: scope:["."], missing package.json, and reset() preserving --explain', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-edge-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'repo');
  fs.mkdirSync(path.join(root, 'node_modules'), { recursive: true });
  // Intentionally NO package.json!
  const started = path.join(root, 'started.flag');
  const slowFlag = path.join(root, 'slow.flag');
  writeFile(root, 'val.cjs', 'module.exports = 1;');
  writeFile(
    root,
    'dot.test.cjs',
    `
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
test('dot scope without package.json', async () => {
  if (fs.existsSync('slow.flag')) {
    fs.writeFileSync('started.flag', '1');
    await new Promise((r) => setTimeout(r, 250));
  }
  assert.equal(require('./val.cjs'), 1);
});
`
  );

  const suite = { scope: ['.'], patterns: ['*.test.cjs'], reuse: true };
  const graph = createGraph(suite);
  const snap = graph.snapshot(root, 'deps', []);
  assert.equal(snap.length, 1);
  assert.ok(snap[0].key);

  const daemon = await startDaemon(t, base, { roots: [root], suite });
  // 1. Clean run with scope:["."] and no package.json succeeds
  const clean = await daemon.call(root, 'run');
  assert.equal(clean.code, 0);
  assert.equal(clean.json.rows[0].ok, true);

  // 2. Mid-batch edit triggers reset() -> must call graph.clear() so next run has clean explain
  fs.writeFileSync(slowFlag, '1');
  const midPromise = daemon.call(root, 'run', '--fresh');
  await waitForFile(started);
  writeFile(root, 'val.cjs', 'module.exports = 2;');
  const mid = await midPromise;
  assert.equal(mid.code, 2);

  fs.rmSync(slowFlag, { force: true });
  fs.rmSync(started, { force: true });
  const afterReset = await daemon.call(root, 'run');
  assert.equal(afterReset.code, 1);
  assert.equal(afterReset.json.rows[0].reason, 'first scan of this selection');

  // 3. Subsequent edit reports exact changed file in --explain
  writeFile(root, 'val.cjs', 'module.exports = 1;');
  const recovered = await daemon.call(root, 'run');
  assert.equal(recovered.code, 0);
  assert.match(recovered.json.rows[0].reason, /changed · val\.cjs$/);
});

// ============================================================================
// 2. IPC, Daemon Lifecycle, Process Safety & Dashboard (H1..H6, Monitor)
// ============================================================================

test('H1: half-open client Unix socket does not deadlock daemon', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-h1-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'repo');
  fs.mkdirSync(path.join(root, 'node_modules'), { recursive: true });
  writeFile(root, 'package.json', '{}');
  writeFile(root, 'src/a.test.cjs', "require('node:test')('ok', () => {});");

  const daemon = await startDaemon(t, base, {
    roots: [root],
    suite: { scope: ['src'], patterns: ['src/*.test.cjs'], reuse: true },
  });

  // Open a Slowloris client that writes partial JSON and never closes its write half
  const slow = net.createConnection(daemon.sock);
  t.after(() => slow.destroy());
  await once(slow, 'connect');
  slow.write('{"action":"status"'); // intentionally incomplete & half-open

  // Wait briefly so daemon accepts slow socket, then verify pulse status still completes fast
  await delay(50);
  const t0 = Date.now();
  const status = await daemon.call(root, 'status');
  const elapsed = Date.now() - t0;
  assert.equal(status.code, 0);
  assert.ok(elapsed < 5000, `daemon stalled too long (${elapsed}ms)`);
});

test('H2: SIGTERM mid-batch leaves 0 orphan processes and removes socket + 0600 lockfile', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-h2-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'repo');
  fs.mkdirSync(path.join(root, 'node_modules'), { recursive: true });
  writeFile(root, 'package.json', '{}');
  const pidFile = path.join(base, 'pids.json');
  writeFile(
    root,
    'src/slow.test.cjs',
    `
const { test } = require('node:test');
const fs = require('node:fs');
test('long running', async () => {
  fs.writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ testPid: process.pid, hostPid: process.ppid }));
  await new Promise((r) => setTimeout(r, 15000));
});
`
  );

  const port = await getFreePort();
  const daemon = await startDaemon(t, base, {
    roots: [root],
    monitor: { port },
    suite: { scope: ['src'], patterns: ['src/*.test.cjs'], reuse: true },
  });

  // Lockfile must exist with strict 0600 permissions while daemon runs
  assert.equal(fs.statSync(daemon.sock).mode & 0o777, 0o600);
  assert.equal(fs.statSync(daemon.lock).mode & 0o777, 0o600);

  // Start mid-batch run and wait until test child has spawned
  const clientPromise = daemon.call(root, 'run').catch(() => null);
  await waitForFile(pidFile);
  const { testPid, hostPid } = JSON.parse(fs.readFileSync(pidFile, 'utf8'));
  assert.ok(isPidAlive(hostPid), 'host.cjs should be alive before SIGTERM');
  assert.ok(isPidAlive(testPid), 'test child should be alive before SIGTERM');

  // Send SIGTERM to daemon mid-batch
  daemon.daemon.kill('SIGTERM');
  const [exitCode, exitSig] = await Promise.race([
    daemon.closed,
    delay(5000).then(() => ['TIMEOUT', null]),
  ]);
  assert.notEqual(exitCode, 'TIMEOUT', 'daemon must exit promptly on SIGTERM');
  assert.equal(exitSig, null);

  await clientPromise;

  // Verify 0 orphan host.cjs and test processes
  assert.equal(await waitForPidDead(hostPid, 3000), true, `orphan host.cjs pid=${hostPid}`);
  assert.equal(await waitForPidDead(testPid, 3000), true, `orphan test child pid=${testPid}`);

  // Verify socket and lockfile removed
  assert.equal(fs.existsSync(daemon.sock), false, 'socket must be removed on SIGTERM');
  assert.equal(fs.existsSync(daemon.lock), false, 'lockfile must be removed on SIGTERM');

  // Verify monitor port was closed (can bind immediately)
  const checkSrv = net.createServer();
  checkSrv.listen(port, '127.0.0.1');
  await once(checkSrv, 'listening');
  checkSrv.close();
  await once(checkSrv, 'close');
});

test('H3: >8 MB command output does not crash the daemon', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-h3-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'repo');
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.mkdirSync(path.join(root, 'node_modules'), { recursive: true });
  writeFile(root, 'package.json', '{}');
  writeFile(root, 'package-lock.json', '{}');
  writeFile(root, 'src/ok.txt', '1');
  // Emit 10 MB of stdout (> old 8 MB Blood exchange() ceiling)
  writeFile(root, 'src/ok.test.cjs', "require('node:test')('ok', () => {});");
  writeFile(root, 'src/big.cjs', "process.stdout.write('A'.repeat(10 * 1024 * 1024));");

  const daemon = await startDaemon(t, base, {
    roots: [root],
    suite: {
      scope: ['src'],
      patterns: ['src/*.test.cjs'],
      reuse: true,
      commands: {
        big: { kind: 'command', entry: 'src/big.cjs' },
      },
    },
  });

  const res = await daemon.call(root, 'run', 'big');
  assert.equal(res.code, 0);
  assert.equal(res.json.rows[0].ok, true);
  assert.equal(res.json.rows[0].output.length, 10 * 1024 * 1024);

  // Daemon must still be alive and healthy
  const status = await daemon.call(root, 'status');
  assert.equal(status.code, 0);
});

test('H4: timeout kills grandchildren via process group', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-h4-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'repo');
  fs.mkdirSync(path.join(root, 'node_modules'), { recursive: true });
  writeFile(root, 'package.json', '{}');
  const gcPidFile = path.join(base, 'grandchild.pid');
  writeFile(
    root,
    'src/hang.test.cjs',
    `
const { test } = require('node:test');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
test('spawns grandchild and hangs', async () => {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
  fs.writeFileSync(${JSON.stringify(gcPidFile)}, String(child.pid));
  await new Promise((r) => setTimeout(r, 30000));
});
`
  );

  const daemon = await startDaemon(t, base, {
    roots: [root],
    timeoutMs: 500,
    suite: { scope: ['src'], patterns: ['src/*.test.cjs'], reuse: true },
  });

  const res = await daemon.call(root, 'run');
  assert.equal(res.code, 1);
  assert.equal(res.json.rows[0].ok, false);
  assert.match(res.json.rows[0].detail, /timed out/i);

  assert.ok(fs.existsSync(gcPidFile), 'grandchild pid file should have been written');
  const gcPid = Number(fs.readFileSync(gcPidFile, 'utf8').trim());
  t.after(() => {
    try {
      process.kill(gcPid, 'SIGKILL');
    } catch {}
  });
  assert.equal(
    await waitForPidDead(gcPid, 2000),
    true,
    `grandchild pid=${gcPid} leaked after timeout`
  );
});

test('H5: passing test logging # Subtest: fake passes cleanly', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-h5-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'repo');
  fs.mkdirSync(path.join(root, 'node_modules'), { recursive: true });
  writeFile(root, 'package.json', '{}');
  writeFile(
    root,
    'src/noisy.test.cjs',
    `
const { test } = require('node:test');
const assert = require('node:assert/strict');
test('prints spoofed TAP lines', () => {
  console.log('# Subtest: fake');
  console.log('  # Subtest: odd indent');
  console.log('# tests 999');
  console.log('ok 1 - spoofed # SKIP');
  console.log('not ok 99 - fake fail');
  assert.equal(1 + 1, 2);
});
`
  );

  const daemon = await startDaemon(t, base, {
    roots: [root],
    suite: { scope: ['src'], patterns: ['src/*.test.cjs'], reuse: true },
  });

  const res = await daemon.call(root, 'run');
  assert.equal(res.code, 0);
  assert.equal(res.json.rows[0].ok, true);
  assert.equal(res.json.rows[0].tests, 1);
  assert.equal(res.json.rows[0].skipped, 0);
});

test('H6 & monitor: EADDRINUSE handled cleanly and duplicate worktree basenames disambiguated', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-h6-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  // Part A: EADDRINUSE on monitor.port does NOT crash the daemon
  const blocker = net.createServer();
  blocker.listen(0, '127.0.0.1');
  await once(blocker, 'listening');
  t.after(() => blocker.close());
  const busyPort = blocker.address().port;

  const rBusy = path.join(base, 'busy-repo');
  fs.mkdirSync(path.join(rBusy, 'node_modules'), { recursive: true });
  writeFile(rBusy, 'package.json', '{}');
  writeFile(rBusy, 'src/a.test.cjs', "require('node:test')('ok', () => {});");

  const dBusy = await startDaemon(t, path.join(base, 'd1'), {
    roots: [rBusy],
    monitor: { port: busyPort },
    suite: { scope: ['src'], patterns: ['src/*.test.cjs'], reuse: true },
  });
  const resBusy = await dBusy.call(rBusy, 'run');
  assert.equal(resBusy.code, 0);
  assert.equal(resBusy.json.rows[0].ok, true);

  // Part B: Duplicate worktree basenames (/v1/app and /v2/app) disambiguated in /activity
  const app1 = path.join(base, 'v1', 'app');
  const app2 = path.join(base, 'v2', 'app');
  for (const r of [app1, app2]) {
    fs.mkdirSync(path.join(r, 'node_modules'), { recursive: true });
    writeFile(r, 'package.json', '{}');
    writeFile(r, 'src/a.test.cjs', "require('node:test')('ok', () => {});");
  }
  const monPort = await getFreePort();
  const d2Dir = path.join(base, 'd2');
  fs.mkdirSync(d2Dir, { recursive: true });
  const dMon = await startDaemon(t, d2Dir, {
    roots: [app1, app2],
    monitor: { port: monPort },
    suite: { scope: ['src'], patterns: ['src/*.test.cjs'], reuse: true },
  });

  // Connect both simultaneously so both appear in one batch
  const peers = [app1, app2].map(() => net.createConnection(dMon.sock));
  await Promise.all(peers.map((s) => once(s, 'connect')));
  await Promise.all(
    peers.map(async (s, i) => {
      let body = '';
      s.setEncoding('utf8');
      s.on('data', (c) => (body += c));
      const end = once(s, 'end');
      s.end(JSON.stringify({ action: 'run', root: [app1, app2][i] }));
      await end;
      assert.equal(JSON.parse(body).code, 0);
    })
  );

  const { status, json: activity } = await httpGetJson(monPort, '/activity');
  assert.equal(status, 200);
  assert.ok(activity.length >= 1);
  const rootsSeen = [...new Set(activity.flatMap((b) => b.roots))].sort();
  assert.deepEqual(rootsSeen, ['v1/app', 'v2/app']);
});

// ============================================================================
// 3. Monorepo Edge Cases (Scenario D colons, C11, C16, C17/C20, D7)
// ============================================================================

test('Monorepo: colon task names (bundle:api) work, traversal rejected, and D7 deleted entry isolated', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-mono-bundle-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'repo');
  fs.mkdirSync(path.join(root, 'packages/api/src'), { recursive: true });
  fs.mkdirSync(path.join(root, 'packages/cli/src'), { recursive: true });
  writeFile(root, 'package.json', '{"name":"mono"}');
  writeFile(root, 'package-lock.json', '{}');
  writeMockEsbuild(root);
  writeFile(root, 'packages/api/src/entry.ts', 'export const api = 1;');
  writeFile(root, 'packages/cli/src/entry.ts', 'export const cli = 2;');

  const daemon = await startDaemon(t, base, {
    roots: [root],
    modulesFrom: root,
    defaults: ['bundle:api', 'bundle:cli'],
    tasks: {
      'bundle:api': {
        kind: 'bundle',
        entry: 'packages/api/src/entry.ts',
        inputs: ['packages/api/src'],
        reuse: true,
      },
      'bundle:cli': {
        kind: 'bundle',
        entry: 'packages/cli/src/entry.ts',
        inputs: ['packages/cli/src'],
        reuse: true,
      },
    },
  });

  // Scenario D: colon task names work cleanly
  const r1 = await daemon.call(root, 'run');
  assert.equal(r1.code, 0);
  assert.deepEqual(
    r1.json.rows.map((r) => [r.name, r.ok]),
    [
      ['bundle:api', true],
      ['bundle:cli', true],
    ]
  );

  // D7: delete bundle:cli entry -> ONLY bundle:cli fails, bundle:api still succeeds!
  fs.rmSync(path.join(root, 'packages/cli/src/entry.ts'));
  const r2 = await daemon.call(root, 'run');
  assert.equal(r2.code, 1);
  assert.equal(r2.json.rows.length, 2);
  const apiRow = r2.json.rows.find((r) => r.name === 'bundle:api');
  const cliRow = r2.json.rows.find((r) => r.name === 'bundle:cli');
  assert.equal(apiRow.ok, true);
  assert.equal(cliRow.ok, false);
  assert.equal(cliRow.mode, 'error');
  assert.match(cliRow.detail, /ENOENT/);

  // Verify invalid path-traversal task names are still rejected at daemon boot
  const badDir = path.join(base, 'bad-task');
  fs.mkdirSync(badDir, { recursive: true });
  const badCfg = path.join(badDir, 'cfg.json');
  fs.writeFileSync(
    badCfg,
    JSON.stringify({
      roots: [root],
      modulesFrom: root,
      tasks: {
        '../evil': {
          kind: 'bundle',
          entry: 'packages/api/src/entry.ts',
          inputs: ['packages/api/src'],
        },
      },
    })
  );
  await assert.rejects(
    execFileAsync(binary, ['serve', badCfg], {
      env: { ...process.env, PULSE_SOCKET: path.join(badDir, 'bad.sock') },
      timeout: 5000,
    }),
    (err) => err.code !== 0
  );
});

test('Monorepo: C11 usable:false, C16 real skipped count, C17 empty 0-test file & early exit guard', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-mono-suite-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'repo');
  fs.mkdirSync(path.join(root, 'node_modules'), { recursive: true });
  writeFile(root, 'package.json', '{"name":"mono-suite"}');
  writeFile(root, 'outside.cjs', 'module.exports = 42;');

  // C11: unresolved local import outside scope -> usable: false
  writeFile(
    root,
    'src/c11-unresolved.test.cjs',
    "const { test } = require('node:test'); const assert = require('node:assert/strict'); test('out', () => assert.equal(require('../outside.cjs'), 42));"
  );
  // C16: skipped test fails by default AND reports real skipped count
  writeFile(
    root,
    'src/c16-skip.test.cjs',
    "const { test } = require('node:test'); test('passes', () => {}); test.skip('skipped case', () => {});"
  );
  // C17: empty 0-test file matches stock node --test (passes with tests: 0)
  writeFile(root, 'src/c17-empty.test.cjs', '// intentionally registers zero tests\n');
  // C20: early process.exit(0) inside a registered test still fails
  writeFile(
    root,
    'src/c20-early-exit.test.cjs',
    "const { test } = require('node:test'); test('exits early', () => { process.exit(0); }); test('never runs', () => { throw Error('boom'); });"
  );

  const daemon = await startDaemon(t, base, {
    roots: [root],
    suite: { scope: ['src'], patterns: ['src/*.test.cjs'], reuse: true },
  });

  // C11
  const c11 = await daemon.call(root, 'run', 'src/c11-unresolved.test.cjs');
  assert.equal(c11.code, 0);
  assert.equal(c11.json.rows[0].ok, true);
  assert.equal(c11.json.rows[0].usable, false);
  assert.equal(c11.json.rows[0].mode, 'process');

  // C16
  const c16 = await daemon.call(root, 'run', 'src/c16-skip.test.cjs');
  assert.equal(c16.code, 1);
  assert.equal(c16.json.rows[0].ok, false);
  assert.equal(c16.json.rows[0].tests, 2);
  assert.equal(c16.json.rows[0].skipped, 1);
  assert.match(c16.json.rows[0].detail, /unexpected skip: skipped case/);

  // C17
  const c17 = await daemon.call(root, 'run', 'src/c17-empty.test.cjs');
  assert.equal(c17.code, 0);
  assert.equal(c17.json.rows[0].ok, true);
  assert.equal(c17.json.rows[0].tests, 0);

  // C20
  const c20 = await daemon.call(root, 'run', 'src/c20-early-exit.test.cjs');
  assert.equal(c20.code, 1);
  assert.equal(c20.json.rows[0].ok, false);
});
