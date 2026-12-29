'use strict';
// A fresh Node process decides each result. No Pulse graph or TAP parser is used
// to generate the reference verdicts.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { parseArgs, promisify } = require('node:util');
const { execFile, spawn } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const assert = require('node:assert/strict');
const exec = promisify(execFile);
const { values } = parseArgs({
  options: {
    clients: { type: 'string', default: '6' },
    rounds: { type: 'string', default: '12' },
    seed: { type: 'string', default: '2026' },
    'shadow-rate': { type: 'string', default: '0' },
    binary: { type: 'string', default: path.resolve(__dirname, '../pulse') },
    json: { type: 'string' },
  },
});
const clients = Number(values.clients),
  rounds = Number(values.rounds),
  seed = Number(values.seed);
assert(Number.isInteger(clients) && clients >= 1 && clients <= 24);
assert(Number.isInteger(rounds) && rounds > 0);
assert(Number.isSafeInteger(seed));
const shadowRate = Number(values['shadow-rate']);
assert(shadowRate >= 0 && shadowRate <= 1);
let state = seed >>> 0;
function random(n) {
  state = (Math.imul(1664525, state) + 1013904223) >>> 0;
  // Scale the full word. Taking the low bits correlates consecutive choices.
  return Math.floor((state / 0x100000000) * n);
}
const binary = path.resolve(values.binary);
const cases = [
  ['plain', '', "require('./helper')", 'src/leaf.js'],
  ['alias', 'const read=require;', "read('./alias.js')", 'src/alias.js'],
  [
    'loader',
    "const load=require('node:module').createRequire(__filename);",
    "load('./loader.js')",
    'src/loader.js',
  ],
  ['folder', '', "require('./pkg')", 'src/pkg/index.js'],
  [
    'builtin',
    '',
    "Number(process.getBuiltinModule('fs').readFileSync('src/flag.txt','utf8'))",
    'src/flag.txt',
  ],
  ['fixture', '', "Number(require('node:fs').readFileSync('src/data.txt','utf8'))", 'src/data.txt'],
  ['dynamic', "const name='dynamic';", "require('./'+name+'.js')", 'src/dynamic.js'],
  ['json', '', "require('./value.json').value", 'src/value.json'],
  ['esm', '', "(await import('./barrel.mjs')).value", 'src/esm.mjs'],
  ['extra', '', "require('./extra.js')", 'src/extra.js'],
];
function write(root, name, data) {
  fs.writeFileSync(path.join(root, name), data);
}
function valueFile(file, n) {
  if (file.endsWith('.txt')) return String(n);
  if (file.endsWith('.json')) return JSON.stringify({ value: n });
  if (file.endsWith('.mjs')) return 'export const value=' + n + ';';
  return 'module.exports=' + n + ';';
}
function addTest(root, [id, setup, expr]) {
  write(
    root,
    'src/' + id + '.test.cjs',
    setup +
      "require('node:test')('probe-" +
      id +
      "',async()=>{require('node:assert/strict').equal(" +
      expr +
      ',1)});'
  );
}
function create(root, shared) {
  fs.mkdirSync(root + '/src/pkg', { recursive: true });
  fs.symlinkSync(shared, root + '/node_modules', 'dir');
  write(root, 'package.json', '{"name":"pulse-fixture","type":"commonjs"}');
  write(root, 'src/pkg.cjs', 'module.exports=1;');
  write(root, 'src/helper.js', "module.exports=require('./leaf');");
  write(root, 'src/barrel.mjs', "export {value} from './esm.mjs';");
  for (const entry of cases) {
    write(root, entry[3], valueFile(entry[3], 1));
    addTest(root, entry);
  }
}
function mutate(root, round, index) {
  if (!round) return null;
  const slot = round <= cases.length ? (index + round - 1) % cases.length : random(cases.length);
  // Always repair the previous fault, then introduce a new one. A rewrite
  // with the same size, or an atomic rename, must invalidate the right pass.
  for (const [, , , file] of cases) write(root, file, valueFile(file, 1));
  const file = cases[slot][3];
  const inject = round <= cases.length || random(4) !== 0;
  if (inject) {
    const tmp = round % 2 === 0 ? file + '.tmp' : file;
    write(root, tmp, valueFile(file, 2));
    if (tmp !== file) fs.renameSync(root + '/' + tmp, root + '/' + file);
  }
  if (round > cases.length) {
    if (slot !== cases.length - 1 && random(3) === 0)
      fs.rmSync(root + '/src/extra.test.cjs', { force: true });
    else addTest(root, cases.at(-1));
    if (random(5) === 0) write(root, 'package-lock.json', JSON.stringify({ version: round }));
  }
  return inject ? cases[slot][0] : null;
}
async function main() {
  fs.accessSync(binary, fs.constants.X_OK);
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-soak-'));
  const env = { ...process.env, PULSE_SOCKET: base + '/service.sock' };
  delete env.NODE_TEST_CONTEXT;
  const roots = Array.from({ length: clients }, (_, i) => base + '/agent-' + i);
  const shared = base + '/deps';
  const run = async (cwd, bin, args) => {
    try {
      return {
        ...(await exec(bin, args, { cwd, env, timeout: 90000, maxBuffer: 16 << 20 })),
        code: 0,
      };
    } catch (e) {
      if (e.code === 1 && e.stdout) return e;
      throw e;
    }
  };
  const report = {
    clients,
    rounds,
    seed,
    node: process.version,
    checks: 0,
    failuresInjected: 0,
    recoveries: 0,
    falsePasses: 0,
    falseFailures: 0,
    reused: 0,
    disagreements: [],
    batches: [],
    elapsedMs: 0,
  };
  let daemon, closed;
  const start = performance.now();
  try {
    fs.mkdirSync(shared);
    for (const root of roots) create(root, shared);
    const config = {
      roots,
      slots: 8,
      suite: { scope: ['src'], patterns: ['src/*.test.cjs'], reuse: true },
    };
    if (shadowRate) config.shadow = { rate: shadowRate, maxPending: clients * cases.length, seed };
    write(base, 'cfg', JSON.stringify(config));
    daemon = spawn(binary, ['serve', base + '/cfg'], {
      env,
      stdio: ['ignore', 'ignore', 'inherit'],
    });
    closed = once(daemon, 'exit');
    for (let i = 0; i < 500 && !fs.existsSync(env.PULSE_SOCKET) && daemon.exitCode === null; i++)
      await delay(10);
    let previousFaults = [];
    for (let round = 0; round < rounds; round++) {
      const faults = roots.map((root, i) => mutate(root, round, i));
      const then = performance.now();
      const actual = await Promise.all(roots.map((root) => run(root, binary, ['run', '--json'])));
      const pulseMs = Math.round(performance.now() - then);
      const refStart = performance.now();
      const oracle = await Promise.all(
        roots.map((root) =>
          run(root, process.execPath, [
            '--test',
            '--test-isolation=none',
            '--test-reporter=tap',
            'src/*.test.cjs',
          ])
        )
      );
      const batch = {
        round,
        pulseMs,
        referenceMs: Math.round(performance.now() - refStart),
        executed: 0,
        reused: 0,
      };
      for (let i = 0; i < clients; i++) {
        const expected = new Map();
        for (const m of oracle[i].stdout.matchAll(/^(not ok|ok) \d+ - probe-(\w+)$/gm)) {
          assert(!expected.has(m[2]));
          expected.set(m[2], m[1] === 'ok');
        }
        const names = fs
          .readdirSync(roots[i] + '/src')
          .filter((p) => p.endsWith('.test.cjs'))
          .map((p) => p.split('.')[0])
          .sort();
        assert.deepEqual([...expected.keys()].sort(), names, oracle[i].stdout.slice(0, 500));
        const failedNames = [...expected.keys()].filter((name) => !expected.get(name));
        assert.deepEqual(
          failedNames,
          faults[i] ? [faults[i]] : [],
          'Node did not observe the intended fault'
        );
        const failed = failedNames.length;
        assert.equal(oracle[i].code, Number(failed > 0));
        const response = JSON.parse(actual[i].stdout);
        assert.equal(response.code, actual[i].code);
        assert.equal(response.code, Number(response.rows.some((row) => !row.ok)));
        assert.deepEqual(
          response.rows.map((row) => row.name).sort(),
          names.map((n) => 'src/' + n + '.test.cjs')
        );
        for (const row of response.rows) {
          const id = path.basename(row.name, '.test.cjs'),
            ok = expected.get(id);
          report.checks++;
          report.failuresInjected += Number(!ok);
          if (row.mode === 'shared' || row.mode === 'cached') {
            batch.reused++;
            report.reused++;
          } else batch.executed++;
          if (row.ok !== ok) {
            if (row.ok) report.falsePasses++;
            else report.falseFailures++;
            if (report.disagreements.length < 30)
              report.disagreements.push({
                round,
                client: i,
                id,
                mode: row.mode,
                expected: ok,
                actual: row.ok,
              });
          }
        }
      }
      report.recoveries += faults.filter((fault, i) => !fault && previousFaults[i]).length;
      previousFaults = faults;
      report.batches.push(batch);
      if (shadowRate) {
        // Wait before mutating the next round, never inside the Pulse timing.
        const response = await run(base, binary, ['shadow', '--wait', '--json']);
        const { code, shadow } = JSON.parse(response.stdout);
        report.shadow = shadow;
        assert(
          shadow.enabled && code === 0,
          'shadow disagreement or incomplete run in round ' + round
        );
        assert.equal(shadow.eligible, report.reused);
        assert.equal(shadow.sampled, shadow.matched);
      }
    }
  } finally {
    if (daemon && daemon.exitCode === null)
      await run(base, binary, ['stop']).catch(() => daemon.kill());
    await closed;
    fs.rmSync(base, { recursive: true, force: true });
  }
  report.elapsedMs = Math.round(performance.now() - start);
  if (values.json) {
    fs.mkdirSync(path.dirname(values.json), { recursive: true });
    fs.writeFileSync(values.json, JSON.stringify(report, null, 2) + '\n');
  }
  const { batches: _batches, disagreements, ...summary } = report;
  console.log(JSON.stringify(summary));
  if (disagreements.length) {
    console.error(disagreements.slice(0, 6));
    process.exitCode = 1;
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
