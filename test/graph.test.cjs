const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'),
  os = require('node:os'),
  path = require('node:path');
const { createGraph, sha } = require('../runtime/graph.cjs');
const { parse } = require('../runtime/native.cjs');
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const run = promisify(execFile);
const binary = path.resolve(__dirname, '../pulse');
function project(root) {
  fs.mkdirSync(root + '/src', { recursive: true });
  fs.writeFileSync(root + '/package.json', '{"name":"fixture"}');
  fs.writeFileSync(
    root + '/src/a.test.cjs',
    "require('node:test')('a',()=>require('node:assert/strict').equal(require('./helper'),1));"
  );
  fs.writeFileSync(root + '/src/b.test.cjs', "require('node:test')('b',()=>{});");
  fs.writeFileSync(root + '/src/helper.js', "module.exports=require('./leaf.js');");
  fs.writeFileSync(root + '/src/leaf.js', 'module.exports=1;');
}
const config = { scope: ['src'], patterns: ['src/*.test.cjs'], reuse: true };
test('transitive invalidation, cycles, new test discovery and unknown dynamic reads', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-graph-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  project(root);
  const write = (file, data) => fs.writeFileSync(root + '/src/' + file, data);
  const dynamic = "const fs=require('node:fs');";
  write('c.test.cjs', dynamic);
  write('d.test.cjs', "import './cycle.ts'");
  write('cycle.ts', "export * from './d.test.cjs'; import('./leaf.js')");
  const graph = createGraph(config);
  const keys = () => graph.snapshot(root, 'deps', []).map((j) => j.key);
  const before = keys();
  write('leaf.js', 'module.exports=2;');
  const after = keys();
  assert.deepEqual(
    after.map((k, i) => k === before[i]),
    [false, true, false, false]
  );
  const pinned = createGraph({
    ...config,
    extra: { 'src/c.test.cjs': { sha256: sha(dynamic), inputs: ['src/leaf.js'] } },
  });
  assert.equal(pinned.snapshot(root, 'deps', ['src/c.test.cjs'])[0].broad, false);
  write('c.test.cjs', dynamic + 'fs.readFileSync("more");');
  assert.equal(pinned.snapshot(root, 'deps', ['src/c.test.cjs'])[0].broad, true);
  write('new.test.cjs', '');
  assert.equal(keys().length, 5);
  fs.symlinkSync('/etc/hosts', root + '/src/escape');
  assert.throws(keys, /outside root/);
});
test('TAP identities include Unicode separators and reject incomplete runs', () => {
  const txt =
    '# Subtest: line\u2028separator\n# tests 1\n# suites 0\n# pass 1\n# fail 0\n# skipped 0\n# cancelled 0\n# todo 0\n';
  assert.equal(parse(txt).tests, 1);
  assert.throws(() => parse(txt.replace('pass 1', 'pass 0')));
  assert.throws(() => parse(''));
});
test('six clients, two different dependencies, timing checks and a one-tree failure', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-group-'));
  const env = { ...process.env, PULSE_SOCKET: base + '/test.sock' };
  delete env.NODE_TEST_CONTEXT;
  fs.mkdirSync(base + '/modules');
  const roots = Array.from({ length: 6 }, (_, i) => base + '/' + i);
  for (const [i, root] of roots.entries()) {
    project(root);
    fs.symlinkSync(base + '/modules', root + '/node_modules', 'dir');
    if (i >= 3) fs.appendFileSync(root + '/src/leaf.js', '// variant');
  }
  const trace = base + '/trace';
  fs.writeFileSync(
    base + '/cfg',
    JSON.stringify({ roots, trace, suite: { ...config, isolated: ['src/b.test.cjs'] } })
  );
  const daemon = spawn(binary, ['serve', base + '/cfg'], { env, stdio: 'ignore' });
  const closed = once(daemon, 'exit');
  const call = (cwd, ...args) =>
    run(binary, [...args, '--json'], { cwd, env, timeout: 20000 })
      .catch((e) => {
        if (e.stdout) return e;
        throw e;
      })
      .then((r) => JSON.parse(r.stdout));
  t.after(async () => {
    if (daemon.exitCode === null) await call(base, 'stop').catch(() => daemon.kill());
    await closed;
    fs.rmSync(base, { recursive: true, force: true });
  });
  for (let i = 0; i < 500 && !fs.existsSync(env.PULSE_SOCKET); i++) await delay(10);
  // Establish every connection before releasing the first request. Small fixture
  // snapshots can otherwise finish before the OS launches all six CLI processes.
  async function batch() {
    const peers = roots.map(() => require('node:net').createConnection(env.PULSE_SOCKET));
    await Promise.all(peers.map((s) => once(s, 'connect')));
    return Promise.all(
      peers.map(async (s, i) => {
        let body = '';
        s.setEncoding('utf8');
        s.on('data', (chunk) => (body += chunk));
        const end = once(s, 'end');
        s.end(JSON.stringify({ action: 'run', root: roots[i] }));
        await end;
        return JSON.parse(body);
      })
    );
  }
  const first = await batch();
  assert(first.every((r) => r.code === 0 && r.rows.length === 2));
  assert.equal(
    first.flatMap((r) => r.rows).filter((j) => j.name === 'src/a.test.cjs' && j.mode === 'process')
      .length,
    2
  );
  assert(first.some((r) => r.clients === 6));
  const next = await batch();
  assert(
    next.every(
      (r) => r.rows.find((j) => j.name === 'src/a.test.cjs').reason === 'matching successful result'
    )
  );
  const explanation = await run(binary, ['run', 'src/a.test.cjs', '--explain'], {
    cwd: roots[0],
    env,
  });
  assert.match(explanation.stdout, /matching successful result/);
  assert(
    next
      .flatMap((r) => r.rows)
      .filter((j) => j.mode === 'process')
      .every((j) => j.name === 'src/b.test.cjs')
  );
  assert(
    next.flatMap((r) => r.rows).some((j) => j.name === 'src/b.test.cjs' && j.mode === 'process')
  );
  fs.writeFileSync(roots[2] + '/src/leaf.js', 'module.exports=7;');
  const bad = await batch();
  assert.deepEqual(
    bad.map((r) => r.code),
    [0, 0, 1, 0, 0, 0]
  );
  assert.equal(bad[2].rows.find((j) => !j.ok).reason, 'dependency changed · src/leaf.js');
  const retry = await call(roots[2], 'run', 'src/a.test.cjs');
  assert.equal(retry.code, 1);
  assert.equal(retry.rows[0].reason, 'no matching successful result');
  fs.writeFileSync(roots[2] + '/src/leaf.js', 'module.exports=1;');
  const fresh = await call(roots[2], 'run', 'src/a.test.cjs', '--fresh');
  assert.equal(fresh.code, 0);
  assert.equal(fresh.rows[0].reason, 'fresh execution requested');
  assert(fs.readFileSync(trace, 'utf8').includes('"clients":6'));
});
