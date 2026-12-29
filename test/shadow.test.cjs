'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const run = promisify(execFile);
const binary = path.resolve(__dirname, '../pulse');
const name = 'src/fixture.test.cjs';
const testBody = `
const fs=require('node:fs');
const flag=fs.existsSync('flag')?fs.readFileSync('flag','utf8'):'';
require('node:test')(flag==='rename'?'different':'original',async()=>{
 if(flag==='block'){
   fs.writeFileSync('started','');
   for(let i=0;i<500&&!fs.existsSync('release');i++) await new Promise(r=>setTimeout(r,10));
   if(!fs.existsSync('release'))throw Error('timed out');
 }
 if(flag==='fail') throw Error('undeclared input');
});`;
async function waitFor(file) {
  for (let i = 0; i < 500 && !fs.existsSync(file); i++) await delay(10);
  assert(fs.existsSync(file), 'missing ' + file);
}
async function setup(t, shadow = { rate: 1 }) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-shadow-'));
  const env = { ...process.env, PULSE_SOCKET: base + '/sock' };
  delete env.NODE_TEST_CONTEXT;
  const roots = [base + '/left', base + '/right'];
  fs.mkdirSync(base + '/deps');
  for (const root of roots) {
    fs.mkdirSync(root + '/src', { recursive: true });
    fs.symlinkSync(base + '/deps', root + '/node_modules', 'dir');
    fs.writeFileSync(root + '/package.json', '{}');
    fs.writeFileSync(root + '/' + name, testBody);
    fs.writeFileSync(root + '/src/second.test.cjs', "require('node:test')('ok',()=>{});");
  }
  const trace = base + '/trace';
  fs.writeFileSync(
    base + '/config',
    JSON.stringify({
      roots,
      trace,
      slots: 1,
      shadow,
      suite: { scope: ['src'], patterns: ['src/*.test.cjs'], reuse: true },
    })
  );
  const daemon = spawn(binary, ['serve', base + '/config'], { env, stdio: 'ignore' });
  const done = once(daemon, 'exit');
  const call = async (cwd, ...args) => {
    const reply = await run(binary, [...args, '--json'], { env, cwd, timeout: 15000 }).catch(
      (e) => {
        if (e.stdout) return e;
        throw e;
      }
    );
    const data = JSON.parse(reply.stdout);
    assert.equal(data.code, reply.code ?? 0);
    return data;
  };
  const [a, b] = roots;
  t.after(async () => {
    if (daemon.exitCode === null) await call(a, 'stop').catch(() => daemon.kill());
    await done;
    fs.rmSync(base, { recursive: true, force: true });
  });
  await waitFor(env.PULSE_SOCKET);
  return { a, b, call, trace, env, drain: () => call(a, 'shadow', '--wait') };
}
test('a stale pass is reported and quarantined across roots until clear', async (t) => {
  const { a, b, call, trace, drain } = await setup(t);
  assert.equal((await call(a, 'run', name)).code, 0);
  fs.writeFileSync(b + '/flag', 'fail');
  const cached = await call(b, 'run', name);
  assert.equal(cached.rows[0].mode, 'shared');
  assert.equal(cached.code, 0);
  assert.equal(cached.shadow.pending, 1);
  const report = await drain();
  assert.equal(report.code, 1);
  assert.equal(report.shadow.mismatched, 1);
  assert.deepEqual(report.shadow.quarantined, [name]);
  assert.match(report.shadow.lastMismatch, /fresh run failed/);
  const retry = await call(b, 'run', name);
  assert.equal(retry.code, 1);
  assert.match(retry.rows[0].reason, /quarantined/);
  assert.equal((await call(a, 'run', name)).rows[0].mode, 'process');
  assert.equal((await call(a, 'run', name)).rows[0].mode, 'process');
  assert.match(fs.readFileSync(trace, 'utf8'), /"outcome":"mismatched"/);
  await call(a, 'clear');
  assert.equal((await drain()).shadow.mismatched, 0);
  assert.equal((await call(a, 'run', name)).rows[0].mode, 'process');
  assert.equal((await call(a, 'run', name)).rows[0].mode, 'cached');
  assert.equal((await drain()).shadow.matched, 1);
});
test('a passing result with changed case names is a mismatch', async (t) => {
  const { a, call, drain } = await setup(t);
  await call(a, 'run', name);
  fs.writeFileSync(a + '/flag', 'rename');
  await call(a, 'run', name);
  const result = await drain();
  assert.equal(result.code, 1);
  assert.match(result.shadow.lastMismatch, /identities/);
});
test('a blocked background check lets the client return and rejects a moving snapshot', async (t) => {
  const { a, call, drain } = await setup(t);
  await call(a, 'run', name);
  fs.writeFileSync(a + '/flag', 'block');
  const hit = await call(a, 'run', name);
  assert.equal(hit.rows[0].mode, 'cached');
  await waitFor(a + '/started');
  assert.equal((await call(a, 'status')).shadow.running, 1);
  fs.appendFileSync(a + '/' + name, '\n// changed');
  fs.writeFileSync(a + '/release', '');
  const report = await drain();
  assert.equal(report.code, 2);
  assert.equal(report.shadow.inconclusive, 1);
  assert.deepEqual(report.shadow.quarantined, []);
});
test('foreground requests preempt checks and the deferred sample resumes', async (t) => {
  const { a, call, drain, trace } = await setup(t);
  await call(a, 'run', name);
  fs.writeFileSync(a + '/flag', 'block');
  await call(a, 'run', name);
  await waitFor(a + '/started');
  const pending = drain();
  const next = await call(a, 'run', 'src/second.test.cjs');
  assert.equal(next.code, 0);
  fs.writeFileSync(a + '/release', '');
  const report = await pending;
  assert.equal(report.code, 0);
  assert.equal(report.shadow.matched, 1);
  assert.equal(report.shadow.preemptions, 1);
  assert(report.shadow.backgroundMs > 0);
  assert.match(fs.readFileSync(trace, 'utf8'), /"outcome":"deferred"/);
});
test('a full queue reports lost coverage and forced runs create no samples', async (t) => {
  const { a, call, drain } = await setup(t, { rate: 1, maxPending: 1 });
  await call(a, 'run');
  assert.equal((await call(a, 'run', '--fresh')).shadow.eligible, 0);
  await call(a, 'run');
  const report = await drain();
  assert.equal(report.code, 2);
  assert.equal(report.shadow.matched, 1);
  assert.equal(report.shadow.dropped, 1);
});
test('disabled by default', async (t) => {
  const { a, call, drain } = await setup(t, null);
  await call(a, 'run', name);
  assert.equal((await call(a, 'run', name)).shadow.enabled, false);
  assert.equal((await drain()).code, 2);
});
test('clear cancels in-flight samples without leaking old outcomes into a new session', async (t) => {
  const { a, call, drain } = await setup(t);
  await call(a, 'run', name);
  fs.writeFileSync(a + '/flag', 'block');
  await call(a, 'run', name);
  await waitFor(a + '/started');
  await call(a, 'clear');
  fs.writeFileSync(a + '/release', '');
  const result = await drain();
  assert.equal(result.code, 0);
  assert.equal(result.shadow.sampled, 0);
  assert.equal((await call(a, 'run', name)).rows[0].mode, 'process');
});
test('same-batch reuse checks the receiving checkout even with an empty cache', async (t) => {
  const { a, b, call, env, drain } = await setup(t);
  const peers = [a, b].map(() => require('node:net').createConnection(env.PULSE_SOCKET));
  await Promise.all(peers.map((s) => once(s, 'connect')));
  fs.writeFileSync(b + '/flag', 'fail');
  const results = await Promise.all(
    peers.map(async (s, i) => {
      let body = '';
      s.setEncoding('utf8');
      s.on('data', (chunk) => (body += chunk));
      const done = once(s, 'end');
      s.end(JSON.stringify({ action: 'run', root: i ? b : a, tasks: [name] }));
      await done;
      return JSON.parse(body);
    })
  );
  assert.deepEqual(
    results.map((r) => r.rows[0].mode),
    ['process', 'shared']
  );
  assert.equal(results[1].clients, 2);
  const report = await drain();
  assert.equal(report.code, 1);
  assert(report.shadow.lastMismatch.includes(b));
  assert.equal((await call(b, 'run', name)).code, 1);
});
