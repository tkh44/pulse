'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { execFile, spawn } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const run = require('node:util').promisify(execFile);

async function until(ready) {
  const deadline = Date.now() + 5000;
  while (!ready()) {
    assert(Date.now() < deadline, 'timed out waiting for the service');
    await delay(2);
  }
}

test('an input edit while gathering an all-hit batch invalidates both replies', async (t) => {
  const binary = path.resolve(__dirname, '../pulse');
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-recheck-'));
  const roots = [base + '/left', base + '/right'];
  const trace = base + '/trace.ndjson';
  const env = { ...process.env, PULSE_SOCKET: base + '/test.sock' };
  delete env.NODE_TEST_CONTEXT;
  fs.mkdirSync(base + '/deps');
  for (const root of roots) {
    fs.mkdirSync(root + '/src', { recursive: true });
    fs.symlinkSync(base + '/deps', root + '/node_modules', 'dir');
    fs.writeFileSync(root + '/package.json', '{}');
    fs.writeFileSync(root + '/src/leaf.js', 'module.exports = 1;');
    fs.writeFileSync(
      root + '/src/a.test.cjs',
      "require('node:test')('a', () => require('node:assert/strict').equal(require('./leaf'), 1));"
    );
  }
  const suite = { scope: ['src'], patterns: ['src/*.test.cjs'], reuse: true };
  fs.writeFileSync(base + '/config', JSON.stringify({ roots, trace, suite }));
  const daemon = spawn(binary, ['serve', base + '/config'], { env, stdio: 'ignore' });
  const closed = once(daemon, 'exit');
  const call = (...args) =>
    run(binary, [...args, '--json'], { cwd: roots[0], env, timeout: 10000 });
  const peers = [];
  t.after(async () => {
    for (const peer of peers) peer.destroy();
    if (daemon.exitCode === null) await call('stop').catch(() => daemon.kill());
    await closed;
    fs.rmSync(base, { recursive: true, force: true });
  });

  await until(() => fs.existsSync(env.PULSE_SOCKET));
  const initial = JSON.parse((await call('run')).stdout);
  assert.equal(initial.rows[0].mode, 'process');
  assert.equal(initial.entries, 1);

  // Queue the second connection before releasing the first, then withhold its
  // request until the trace confirms the first snapshot has been taken.
  while (peers.length < roots.length) {
    const peer = net.createConnection(env.PULSE_SOCKET);
    peers.push(peer);
    await once(peer, 'connect');
  }
  const replies = peers.map(async (peer) => {
    let body = '';
    peer.setEncoding('utf8');
    peer.on('data', (chunk) => (body += chunk));
    await once(peer, 'end');
    return JSON.parse(body);
  });
  peers[0].end(JSON.stringify({ action: 'run', root: roots[0] }));
  await until(() => {
    const lines = fs.readFileSync(trace, 'utf8').split('\n');
    return lines.slice(0, -1).some((line) => {
      const event = JSON.parse(line);
      return event.batch === 2 && event.event === 'plan' && event.root === roots[0];
    });
  });
  fs.writeFileSync(roots[0] + '/src/leaf.js', 'module.exports = 2;');
  peers[1].end(JSON.stringify({ action: 'run', root: roots[1] }));

  for (const report of await Promise.all(replies)) {
    assert.equal(report.clients, 2);
    assert.equal(report.code, 2);
    assert.match(report.message, /changed during validation/i);
    assert.deepEqual(report.rows, []);
    assert.equal(report.executions, 1);
  }
  await assert.rejects(call('run', '--fresh'), { code: 1 });
});
