const fs = require('node:fs'),
  path = require('node:path'),
  cp = require('node:child_process'),
  os = require('node:os');
const { setTimeout: delay } = require('node:timers/promises');
const { once } = require('node:events');
const { dir, paths } = require('./projects.cjs');
const { profile } = require('./profile.cjs');
const pulse = path.resolve(
  process.env.PULSE_BENCH_BINARY || path.resolve(__dirname, '../../pulse')
);
const rate = Number(process.env.PULSE_BENCH_SHADOW_RATE ?? 0);
if (!(rate >= 0 && rate <= 1)) throw Error('Expected a shadow rate from zero to one');
const repeats = Number(process.env.PULSE_BENCH_REPEATS ?? 1);
if (!Number.isInteger(repeats) || repeats < 1 || repeats > 100)
  throw Error('Expected 1–100 repeats');
const run = require('node:util').promisify(cp.execFile);
async function session(id, round, callback) {
  const roots = paths(id),
    out = path.join(dir, id, 'pulse-' + round);
  fs.mkdirSync(out, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-six-'));
  const env = { ...process.env, PULSE_SOCKET: path.join(tmp, 'pulse.sock') };
  const cfg = profile(id, roots, out + '/trace.ndjson');
  if (rate) cfg.shadow = { rate, maxPending: 1024 };
  fs.writeFileSync(out + '/config.json', JSON.stringify(cfg));
  fs.writeFileSync(out + '/trace.ndjson', '');
  const start = performance.now();
  const server = cp.spawn(pulse, ['serve', out + '/config.json'], {
    env,
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  const closed = once(server, 'exit');
  const call = (cwd, ...args) =>
    run(pulse, [...args, '--json'], { cwd, env, maxBuffer: 40 << 20, timeout: 620000 }).catch(
      (e) => {
        if (e.stdout) return e;
        throw e;
      }
    );
  try {
    for (let i = 0; i < 500 && !fs.existsSync(env.PULSE_SOCKET) && server.exitCode === null; i++)
      await delay(10);
    await call(roots[0], 'status');
    const startup = Math.round(performance.now() - start);
    async function batch(name, selected = roots, args = []) {
      const t = performance.now();
      const replies = await Promise.all(
        selected.map(async (root) => {
          const result = await call(root, 'run', ...args);
          return { ms: Math.round(performance.now() - t), text: result.stdout };
        })
      );
      const rows = replies.map(({ ms, text }, i) => {
        fs.writeFileSync(path.join(out, name + '-' + i + '.json'), text);
        const r = JSON.parse(text),
          modes = {};
        for (const row of r.rows) modes[row.mode] = (modes[row.mode] || 0) + 1;
        if (r.code !== 0)
          console.error(
            name,
            i,
            r.message,
            r.rows
              .filter((x) => !x.ok)
              .map((x) => x.name)
              .slice(0, 5)
          );
        return { ms, clients: r.clients, modes, code: r.code };
      });
      const record = { startup, elapsed: Math.max(...rows.map((r) => r.ms)), rows };
      fs.writeFileSync(out + '/' + name + '.json', JSON.stringify(record));
      console.log(
        id,
        round,
        name,
        record.elapsed,
        rows.map((r) => r.clients),
        rows.map((r) => (r.modes.process || 0) + (r.modes.cold || 0) + (r.modes.incremental || 0))
      );
      if (rate) {
        // Let the agent finish before waiting on background verification.
        // Keep worktrees stable until every sampled rerun completes.
        const started = performance.now();
        const report = JSON.parse((await call(roots[0], 'shadow', '--wait')).stdout);
        const drainMs = Math.round(performance.now() - started);
        fs.writeFileSync(
          path.join(out, name + '-shadow.json'),
          JSON.stringify({ drainMs, ...report.shadow })
        );
        console.log(id, name, 'background drain', drainMs, 'ms', report.message);
        if (!report.shadow.enabled || report.code) throw Error('shadow verification failed');
      }
      return record;
    }
    await callback({ roots, batch, call, out });
  } finally {
    if (server.exitCode === null) await call(roots[0], 'stop').catch(() => server.kill());
    await closed;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
async function bench(id, round) {
  await session(id, round, async ({ batch }) => {
    for (const name of [
      'cold',
      'repeat',
      ...Array.from({ length: repeats - 1 }, (_, i) => 'repeat' + (i + 2)),
    ]) {
      const result = await batch(name);
      if (result.rows.some((r) => r.code)) throw Error('invalid ' + name + ' trial');
    }
    await require('./edit.cjs').edited(id, async () => {
      const r = await batch('edit');
      if (r.rows.some((row) => row.code)) throw Error('invalid edit trial');
    });
  });
}
if (require.main === module)
  bench(process.argv[2], process.argv[3] || '1').catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
module.exports = { session };
