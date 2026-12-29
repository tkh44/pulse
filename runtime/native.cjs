'use strict';
const exec = require('node:util').promisify(require('node:child_process').execFile);
const assert = require('node:assert/strict');
function parse(tap) {
  const totals = {},
    stack = [],
    cases = [],
    omitted = [];
  for (const line of tap.split('\n')) {
    const m = /^# (tests|suites|pass|fail|cancelled|skipped|todo) (\d+)$/.exec(line);
    if (m) totals[m[1]] = Number(m[2]);
    const title = /^( *)# Subtest: (.*)$/s.exec(line);
    if (title) {
      stack.length = title[1].length / 4;
      stack.push(title[2]);
      cases.push(JSON.stringify(stack));
    }
    const skip = /^ *ok \d+ - (.*) # SKIP(?: |$)/.exec(line);
    if (skip) omitted.push(skip[1]);
  }
  const { tests, suites, pass, skipped, fail, cancelled, todo } = totals;
  assert(
    tests > 0 && fail === 0 && cancelled === 0 && todo === 0 && pass + skipped === tests,
    'invalid TAP totals ' + JSON.stringify(totals)
  );
  assert.equal(cases.length, tests + suites, 'TAP identity count');
  assert.equal(omitted.length, skipped, 'TAP skipped count');
  return { tests, skipped, cases, omitted };
}
async function native(job, cfg, signal) {
  const { root, t } = job;
  const audit = t.kind === 'command';
  const args = audit ? [t.entry, ...(t.args || [])] : ['--test-reporter=tap', '--', t.entry];
  try {
    // The parent may itself be running under node --test. Its child protocol
    // would override the TAP reporter in the new process.
    const env = { ...process.env, PWD: root };
    delete env.NODE_TEST_CONTEXT;
    const { stdout } = await exec(process.execPath, args, {
      cwd: root,
      signal,
      env,
      timeout: cfg.timeoutMs ?? 120000,
      maxBuffer: 32 << 20,
      killSignal: 'SIGKILL',
    });
    if (audit) return { ok: true, mode: 'process', output: stdout };
    const res = parse(stdout);
    for (const name of res.omitted)
      assert(cfg.suite.allowedSkips?.includes(name), 'unexpected skip: ' + name);
    return { ok: true, mode: 'process', ...res };
  } catch (error) {
    const stdout = error.stdout || '',
      at = Math.max(0, stdout.indexOf('not ok'));
    return {
      ok: false,
      interrupted: !!(
        error.killed ||
        error.signal ||
        (typeof error.code === 'string' && error.code !== 'ERR_ASSERTION')
      ),
      mode: 'process',
      detail: [
        String(error).slice(0, 400),
        stdout.slice(at, at + 1600),
        error.stderr?.slice(-500),
      ].join('\n'),
    };
  }
}
module.exports = { native, parse };
