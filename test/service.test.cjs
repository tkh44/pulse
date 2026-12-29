const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFile, spawn } = require('node:child_process');
const { promisify } = require('node:util');
const { setTimeout: delay } = require('node:timers/promises');
const { once } = require('node:events');
const run = promisify(execFile);
const binary = path.resolve(__dirname, '../pulse');
async function waitFor(file) {
  for (let i = 0; i < 300 && !fs.existsSync(file); i++) await delay(10);
  assert(fs.existsSync(file), 'missing ' + file);
}
test('session controls, concurrent worktrees and failure isolation', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-test-'));
  const [a, b] = ['a', 'b'].map((name) => path.join(dir, name));
  const env = { ...process.env, PULSE_SOCKET: path.join(dir, 'test.sock') };
  delete env.NODE_TEST_CONTEXT;
  const entry =
    "const test=require('node:test'); const assert=require('node:assert/strict'); test('math',()=>assert.equal(require('./src/value.cjs'),42));";
  for (const root of [a, b]) {
    fs.mkdirSync(root + '/src', { recursive: true });
    fs.writeFileSync(root + '/src/value.cjs', 'module.exports=42');
    fs.writeFileSync(root + '/math.test.cjs', entry);
    fs.writeFileSync(root + '/package.json', '{}');
    fs.writeFileSync(root + '/package-lock.json', '{}');
  }
  fs.mkdirSync(a + '/node_modules');
  const config = dir + '/config.json';
  const math = { kind: 'test', entry: 'math.test.cjs', inputs: ['src'], reuse: true, warm: true };
  fs.writeFileSync(
    config,
    JSON.stringify({
      roots: [a, b],
      modulesFrom: a,
      slots: 2,
      tasks: { math, plain: { ...math, reuse: false, warm: false } },
    })
  );
  const service = spawn(binary, ['serve', config], { env, stdio: 'ignore' });
  const closed = once(service, 'exit');
  const invoke = async (cwd, ...args) =>
    JSON.parse((await run(binary, [...args, '--json'], { cwd, env })).stdout);
  const check = (cwd, ...args) => invoke(cwd, 'run', 'math', ...args);
  const expectError = async (promise, code, re) =>
    assert.rejects(promise, (e) => e.code === code && re.test(e.stdout));
  t.after(async () => {
    if (service.exitCode === null) await invoke(a, 'stop').catch(() => service.kill());
    await closed;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await waitFor(env.PULSE_SOCKET);
  assert.equal(fs.statSync(env.PULSE_SOCKET).mode & 0o777, 0o600);
  await assert.rejects(run(binary, ['serve', config], { env, timeout: 2000 }), { code: 2 });
  const pair = await Promise.all([check(a), check(b)]);
  assert.deepEqual(pair.map((r) => r.rows[0].mode).sort(), ['cold', 'shared']);
  assert.equal((await invoke(a, 'status')).executions, 1);
  assert.equal((await check(a, '--fresh')).rows[0].mode, 'cold');
  assert.equal((await check(a)).rows[0].mode, 'cached');
  assert.equal((await check(b)).rows[0].source, a);
  await check(b, '--rerun');
  assert.equal((await check(b, '--rerun')).rows[0].mode, 'warm');
  const input = b + '/src/value.cjs';
  fs.writeFileSync(input, 'module.exports=13');
  await invoke(a, 'clear');
  const [good] = await Promise.all([check(a), expectError(check(b), 1, /math/)]);
  assert.equal(good.rows[0].source, a);
  assert.equal(good.rows[0].ok, true);
  await expectError(check(b), 1, /math/);
  assert.equal((await check(a)).code, 0);
  fs.writeFileSync(input, 'module.exports=42');
  await expectError(check(dir), 2, /not registered/);
  await Promise.all([check(b), expectError(check(a, 'nope'), 2, /unknown task/)]);
  await expectError(check(a, 'math'), 2, /duplicate/);
  fs.writeFileSync(b + '/package-lock.json', '{"change":1}');
  await expectError(check(b), 2, /manifests/);
  fs.writeFileSync(b + '/package-lock.json', '{}');
  for (let i = 0; i < 2; i++) assert.equal((await invoke(a, 'run', 'plain')).rows[0].mode, 'cold');
  const testFile = b + '/math.test.cjs';
  for (const bad of [
    'process.exit(1)',
    '',
    "require('node:test').skip('ignored',()=>{})",
    "require('./outside.cjs');" + entry,
  ]) {
    fs.writeFileSync(b + '/outside.cjs', '');
    fs.writeFileSync(testFile, bad);
    await expectError(check(b), 1, /"ok":false/);
  }
  // A failed forced run must evict a prior verdict even with the same key.
  fs.writeFileSync(
    testFile,
    "if(require('node:fs').existsSync('fail'))throw Error('probe');" + entry
  );
  await check(b);
  fs.writeFileSync(b + '/fail', '');
  await expectError(check(b, '--rerun'), 1, /probe/);
  await expectError(check(b), 1, /probe/);
  fs.writeFileSync(
    testFile,
    entry +
      "require('node:fs').writeFileSync('started',''); test('wait',()=>new Promise(r=>setTimeout(r,250)));"
  );
  const pending = expectError(check(b), 2, /changed during/);
  await waitFor(b + '/started');
  fs.writeFileSync(input, 'module.exports=7');
  await pending;
  const clear = await invoke(a, 'clear');
  assert.equal(clear.entries + clear.executions + clear.hits, 0);
  assert.equal((await invoke(a, 'stop')).code, 0);
  assert.equal((await closed)[0], 0);
  assert(!fs.existsSync(env.PULSE_SOCKET));
});
