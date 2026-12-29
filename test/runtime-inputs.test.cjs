'use strict';

const assert = require('node:assert/strict');
const { execFile, spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { promisify } = require('node:util');

const binary = path.resolve(__dirname, '../pulse');
const exec = promisify(execFile);

// Both checkouts import identical, immutable package code. Only that package
// knows the path to the mutable fixture in the receiving checkout.
async function setup(t, { ext, source, file, shadow }) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-runtime-inputs-'));
  const roots = [base + '/left', base + '/right'];
  const env = { ...process.env, PULSE_SOCKET: base + '/service.sock' };
  delete env.NODE_TEST_CONTEXT;

  const pkg = base + '/deps/disk-reader';
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(
    pkg + '/package.json',
    JSON.stringify({ name: 'disk-reader', exports: './index.' + ext })
  );
  fs.writeFileSync(pkg + '/index.' + ext, source);
  const name = 'src/value.test.' + ext;
  const imports =
    ext === 'mjs'
      ? "import test from 'node:test'; import assert from 'node:assert/strict'; import read from 'disk-reader';"
      : "const test = require('node:test'), assert = require('node:assert/strict'), read = require('disk-reader');";
  for (const root of roots) {
    fs.mkdirSync(root + '/src', { recursive: true });
    fs.symlinkSync(base + '/deps', root + '/node_modules', 'dir');
    fs.writeFileSync(root + '/package.json', '{}');
    fs.writeFileSync(
      root + '/' + name,
      imports + "\ntest('value', async () => assert.equal(await read(), 'ok', 'fixture mismatch'));"
    );
    if (file) fs.writeFileSync(root + '/' + file, 'ok');
  }
  const config = { roots, shadow, suite: { scope: ['src'], patterns: [name], reuse: true } };
  fs.writeFileSync(base + '/config', JSON.stringify(config));
  const daemon = spawn(binary, ['serve', base + '/config'], { env, stdio: 'ignore' });
  const closed = once(daemon, 'exit');
  const call = async (cwd, ...args) => {
    const result = await exec(binary, [...args, '--json'], { cwd, env, timeout: 15000 }).catch(
      (e) => {
        if (e.code === 1 && e.stdout) return e;
        throw e;
      }
    );
    const report = JSON.parse(result.stdout);
    assert.equal(report.code, result.code ?? 0);
    return report;
  };
  t.after(async () => {
    try {
      if (daemon.exitCode === null) await call(base, 'stop').catch(() => daemon.kill());
      await closed;
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
  for (let i = 0; i < 500 && daemon.exitCode === null && !fs.existsSync(env.PULSE_SOCKET); i++)
    await delay(10);
  assert(fs.existsSync(env.PULSE_SOCKET), 'service failed to start');

  // Queue both peers before releasing the first request to test sharing
  // inside a cold batch, independently of previously cached passes.
  async function pair() {
    const peers = roots.map(() => net.createConnection(env.PULSE_SOCKET));
    try {
      await Promise.all(peers.map((peer) => once(peer, 'connect')));
      return await Promise.all(
        peers.map(async (peer, i) => {
          let data = '';
          peer.setEncoding('utf8');
          peer.setTimeout(15000, () => peer.destroy(Error('batch timed out')));
          peer.on('data', (chunk) => (data += chunk));
          const end = once(peer, 'end');
          peer.end(JSON.stringify({ action: 'run', root: roots[i] }));
          await end;
          const report = JSON.parse(data);
          assert.equal(report.clients, 2);
          return report;
        })
      );
    } finally {
      for (const peer of peers) peer.destroy();
    }
  }
  async function breakFixture(root) {
    fs.writeFileSync(root + '/' + file, 'no');
    // Confirm the receiving checkout fails independently of Pulse's cache and runner.
    await assert.rejects(
      exec(process.execPath, ['--test', '--test-reporter=tap', name], {
        cwd: root,
        env,
        timeout: 15000,
      }),
      (e) => e.code === 1 && /fixture mismatch/.test(e.stdout)
    );
  }
  return {
    roots,
    run: (root) => call(root, 'run'),
    pair,
    breakFixture,
    drain: () => call(roots[0], 'shadow', '--wait'),
  };
}

const readers = [
  {
    ext: 'cjs',
    file: 'src/value.txt',
    source:
      "const fs = require('node:fs'); module.exports = () => fs.readFileSync('src/value.txt', 'utf8');",
  },
  {
    ext: 'mjs',
    file: 'value.txt',
    source: `import { readFile } from 'node:fs/promises';
      import { pathToFileURL } from 'node:url';
      export default () => readFile(pathToFileURL('value.txt'), 'utf8');`,
  },
];

function assertFailure(report, root) {
  assert.equal(report.code, 1, 'reused a pass for a changed dependency input');
  const [row] = report.rows;
  assert.equal(row.ok, false);
  assert.equal(row.source, root);
  assert.match(row.detail, /fixture mismatch/);
}

for (const reader of readers) {
  test(`dependency reads in .${reader.ext} observe same-size edits to ${reader.file}`, async (t) => {
    const {
      roots: [root, other],
      run,
      breakFixture,
    } = await setup(t, reader);
    assert.equal((await run(root)).code, 0);
    await breakFixture(root);
    assertFailure(await run(root), root);
    fs.writeFileSync(root + '/' + reader.file, 'ok');
    assert.equal((await run(root)).code, 0);
    await breakFixture(other);
    assertFailure(await run(other), other);
  });

  test(`a .${reader.ext} package cannot hide divergent inputs in one cold batch`, async (t) => {
    const {
      roots: [a, b],
      pair,
      run,
      breakFixture,
    } = await setup(t, reader);
    await breakFixture(b);
    const [left, right] = await pair();
    assert.equal(left.code, 0);
    assert.equal(left.rows[0].source, a);
    assertFailure(right, b);
    assertFailure(await run(b), b);
  });
}

test('a pure third-party package still permits local and cross-checkout reuse', async (t) => {
  const {
    roots: [a, b],
    run,
  } = await setup(t, { ext: 'cjs', source: "module.exports = () => 'ok';" });
  assert.equal((await run(a)).code, 0);
  const local = await run(a);
  const other = await run(b);
  assert.equal(local.rows[0].mode, 'cached');
  assert.equal(other.rows[0].mode, 'shared');
  assert.equal(other.rows[0].source, a);
});

test('observed files allow sharing, independent of unrelated edits, with shadow verification', async (t) => {
  const {
    roots: [a, b],
    pair,
    run,
    drain,
  } = await setup(t, { ...readers[0], shadow: { rate: 1 } });
  for (const root of [a, b]) fs.writeFileSync(root + '/src/other.txt', 'unused');
  const both = await pair();
  assert.deepEqual(
    both.map((r) => r.rows[0].mode),
    ['process', 'shared']
  );
  assert.equal((await drain()).shadow.matched, 1);
  fs.writeFileSync(b + '/src/other.txt', 'edited');
  assert.equal((await run(b)).rows[0].mode, 'shared');
  assert.equal((await drain()).shadow.matched, 2);
  fs.writeFileSync(b + '/src/value.txt', 'no');
  const fail = await run(b);
  assertFailure(fail, b);
  assert.match(fail.rows[0].reason, /src\/value.txt/);
  assert.equal((await run(a)).rows[0].mode, 'cached');
});
test('an outside observation never enters the cache, even on success', async (t) => {
  const {
    roots: [a],
    run,
  } = await setup(t, readers[1]);
  for (let i = 0; i < 2; i++) {
    const result = await run(a);
    assert.equal(result.code, 0);
    assert.equal(result.rows[0].mode, 'process');
    assert.equal(result.rows[0].usable, false);
    assert.equal(result.entries, 0);
  }
});
test('a dependency read changing during execution discards the batch', async (t) => {
  const {
    roots: [a],
    run,
  } = await setup(t, {
    ...readers[0],
    source: `
 const fs=require('node:fs');
 module.exports=async()=>{
 const text=fs.readFileSync('src/value.txt','utf8');
 fs.writeFileSync('ready','');
 await new Promise(resolve=>setTimeout(resolve,300));
 return text;
 };`,
  });
  const result = assert.rejects(
    run(a),
    (e) => e.code === 2 && /changed during validation/.test(e.stdout)
  );
  for (let i = 0; i < 500 && !fs.existsSync(a + '/ready'); i++) await delay(10);
  assert(fs.existsSync(a + '/ready'));
  fs.writeFileSync(a + '/src/value.txt', 'no');
  await result;
});
