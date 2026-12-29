// Exercise the public CLI with two temporary checkouts on a private socket.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFile, spawn } = require('node:child_process');
const { once } = require('node:events');
const { promisify } = require('node:util');
const { setTimeout: delay } = require('node:timers/promises');
const assert = require('node:assert/strict');
const run = promisify(execFile);
const bin = path.resolve(__dirname, '../pulse');

async function main() {
  fs.accessSync(bin, fs.constants.X_OK);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-demo-'));
  const roots = ['alpha', 'beta'].map((name) => path.join(dir, name));
  const env = { ...process.env, PULSE_SOCKET: path.join(dir, 'pulse.sock') };
  const cli = (cwd, ...args) => run(bin, [...args, '--json'], { cwd, env, timeout: 15000 });
  let service, closed;
  try {
    fs.mkdirSync(path.join(dir, 'dependencies'));
    for (const root of roots) {
      fs.mkdirSync(path.join(root, 'src'), { recursive: true });
      fs.symlinkSync(path.join(dir, 'dependencies'), path.join(root, 'node_modules'), 'dir');
      fs.writeFileSync(path.join(root, 'package.json'), '{"name":"example"}');
      for (const name of ['price', 'tax']) {
        fs.writeFileSync(path.join(root, 'src', name + '.js'), 'module.exports = 10;');
        fs.writeFileSync(
          path.join(root, 'src', name + '.test.cjs'),
          `const {test} = require('node:test');
           test('${name}', () => require('node:assert/strict').equal(require('./${name}.js'), 10));`
        );
      }
    }
    const config = path.join(dir, 'config.json');
    fs.writeFileSync(
      config,
      JSON.stringify({
        roots,
        suite: { scope: ['src'], patterns: ['src/*.test.cjs'], reuse: true },
      })
    );
    service = spawn(bin, ['serve', config], { env, stdio: 'inherit' });
    closed = once(service, 'exit');
    for (let n = 0; n < 500 && !fs.existsSync(env.PULSE_SOCKET) && service.exitCode === null; n++)
      await delay(10);
    async function batch(label) {
      const results = await Promise.all(roots.map((root) => cli(root, 'run')));
      const rows = results.flatMap((r) => JSON.parse(r.stdout).rows);
      const executed = rows.filter((row) => row.mode === 'process').length;
      console.log(label + ' — ' + executed + ' executed, ' + (rows.length - executed) + ' reused');
      assert.equal(rows.length, 4);
      return executed;
    }
    assert.equal(await batch('Two identical checkouts'), 2);
    fs.writeFileSync(path.join(roots[1], 'src/price.js'), 'module.exports = 5 + 5;');
    assert.equal(await batch('One price edit in beta'), 1);
    assert.equal(await batch('No further edits'), 0);
  } finally {
    if (service && service.exitCode === null) await cli(dir, 'stop').catch(() => service.kill());
    await closed;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
