const { specs, dir, paths, git } = require('./projects.cjs');
const fs = require('node:fs'),
  path = require('node:path'),
  cp = require('node:child_process');
const run = require('node:util').promisify(cp.execFile);
const [id, round = '1'] = process.argv.slice(2),
  spec = specs[id];
const roots = paths(id),
  out = path.join(dir, id, 'node-' + round);
fs.mkdirSync(out, { recursive: true });
const files = fs.globSync(spec.patterns, { cwd: roots[0] }).sort();
async function measure() {
  const t = performance.now();
  const snap = () => Math.round(performance.now() - t);
  async function client(cwd, i) {
    const spawn = async (args, type) => {
      const start = snap();
      const res = await run(process.execPath, args, {
        cwd,
        maxBuffer: 60 << 20,
        timeout: 480000,
      }).catch((e) => e);
      const end = snap();
      fs.writeFileSync(path.join(out, i + '.' + type), res.stdout || '');
      if (res.stderr) fs.writeFileSync(path.join(out, i + '.' + type + '.err'), res.stderr);
      return { start, end, code: res.code ?? 0 };
    };
    const tests = await spawn(
      ['--test', '--test-concurrency=4', '--test-reporter=tap', ...files],
      'tap'
    );
    console.log(id, i, snap(), tests.code);
    return { tests, elapsed: snap() };
  }
  return Promise.all(roots.map(client)).then((rows) => {
    const result = {
      elapsed: Math.max(...rows.map((r) => r.elapsed)),
      rows,
      files: files.length,
      revision: git(roots[0], 'rev-parse', 'HEAD'),
      node: process.version,
    };
    fs.writeFileSync(out + '/times.json', JSON.stringify(result));
    if (rows.some((r) => r.tests.code)) process.exitCode = 1;
  });
}
if (round.startsWith('edit')) require('./edit.cjs').edited(id, measure);
else measure();
