'use strict';
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');

const activeChildren = new Set();
let tapDir = null;
let tapSeq = 0;

function ensureTapDir() {
  if (!tapDir) {
    tapDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-tap-'));
  }
  return tapDir;
}

function killGroup(child) {
  if (!child?.pid) return;
  if (process.platform !== 'win32') {
    try {
      process.kill(-child.pid, 'SIGKILL');
      return;
    } catch {}
  }
  try {
    child.kill('SIGKILL');
  } catch {}
}

function killAll() {
  for (const child of activeChildren) killGroup(child);
  activeChildren.clear();
  if (tapDir) {
    try {
      fs.rmSync(tapDir, { recursive: true, force: true });
    } catch {}
    tapDir = null;
  }
}

process.once('exit', () => {
  if (tapDir) {
    try {
      fs.rmSync(tapDir, { recursive: true, force: true });
    } catch {}
    tapDir = null;
  }
});

function parse(tap) {
  const totals = {},
    stack = [],
    cases = [],
    omitted = [];
  // If TAP version header is present, ignore any stray user stdout printed before it.
  const lines = tap.split('\n');
  const startIdx = lines.findIndex((l) => l === 'TAP version 13');
  const body = startIdx >= 0 ? lines.slice(startIdx + 1) : lines;
  for (const line of body) {
    const m = /^# (tests|suites|pass|fail|cancelled|skipped|todo) (\d+)$/.exec(line);
    if (m) totals[m[1]] = Number(m[2]);
    const title = /^( *)# Subtest: (.*)$/s.exec(line);
    if (title && title[1].length % 4 === 0) {
      stack.length = title[1].length / 4;
      stack.push(title[2]);
      cases.push(JSON.stringify(stack));
    }
    const skip = /^ *ok \d+ - (.*) # SKIP(?: |$)/.exec(line);
    if (skip) omitted.push(skip[1]);
  }
  const { tests, suites, pass, skipped, fail, cancelled, todo } = totals;
  assert(
    Number.isInteger(tests) &&
      tests >= 0 &&
      Number.isInteger(suites) &&
      suites >= 0 &&
      fail === 0 &&
      cancelled === 0 &&
      todo === 0 &&
      pass + skipped === tests,
    'invalid TAP totals ' + JSON.stringify(totals)
  );
  assert.equal(cases.length, tests + suites, 'TAP identity count');
  assert.equal(omitted.length, skipped, 'TAP skipped count');
  return { tests, skipped, cases, omitted };
}

function runChild(args, { cwd, env, signal, timeout, maxBuffer }) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({
        code: null,
        sig: 'ABORT',
        stdout: '',
        stderr: '',
        timedOut: false,
        aborted: true,
        overflow: false,
        spawnError: null,
      });
      return;
    }
    const child = spawn(process.execPath, args, {
      cwd,
      env,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    activeChildren.add(child);
    let timedOut = false,
      aborted = false,
      overflow = false,
      spawnError = null;
    let outBytes = 0,
      errBytes = 0;
    const outChunks = [],
      errChunks = [];
    let settled = false;

    const finish = (code, sig) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      activeChildren.delete(child);
      resolve({
        code,
        sig,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
        timedOut,
        aborted,
        overflow,
        spawnError,
      });
    };

    const onAbort = () => {
      aborted = true;
      killGroup(child);
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      killGroup(child);
    }, timeout);
    timer.unref?.();

    child.stdout.on('data', (chunk) => {
      outBytes += chunk.length;
      if (outBytes > maxBuffer) {
        overflow = true;
        killGroup(child);
        return;
      }
      outChunks.push(chunk);
    });
    child.stderr.on('data', (chunk) => {
      errBytes += chunk.length;
      if (errBytes > maxBuffer) {
        overflow = true;
        killGroup(child);
        return;
      }
      errChunks.push(chunk);
    });
    child.on('error', (err) => {
      spawnError = err;
      finish(null, null);
    });
    child.on('close', (code, sig) => finish(code, sig));
  });
}

function readObserved(file) {
  try {
    if (fs.statSync(file).size > 4 * 1024 * 1024) return null;
    const paths = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (Array.isArray(paths) && paths.every((p) => typeof p === 'string' && path.isAbsolute(p))) {
      return paths;
    }
  } catch {}
  return null;
}

async function native(job, cfg, signal) {
  const { root, t } = job;
  const audit = t.kind === 'command';
  const tapFile = audit ? null : path.join(ensureTapDir(), process.pid + '-' + ++tapSeq + '.tap');
  const report = job.trackReads === true && t.kind === 'native' ? tapFile + '.reads' : null;
  const args = audit
    ? [t.entry, ...(t.args || [])]
    : ['--test-reporter=tap', '--test-reporter-destination=' + tapFile, '--', t.entry];
  try {
    // The parent may itself be running under node --test. Its child protocol
    // would override the TAP reporter in the new process.
    const env = { ...process.env, PWD: root };
    delete env.NODE_TEST_CONTEXT;
    if (report) {
      env.PULSE_NATIVE_READ_REPORT = report;
      args.unshift('--require', require.resolve('./read-tracker.cjs'));
    }
    const ran = await runChild(args, {
      cwd: root,
      signal,
      env,
      timeout: cfg.timeoutMs ?? 120000,
      maxBuffer: 32 << 20,
    });
    const tap = tapFile && fs.existsSync(tapFile) ? fs.readFileSync(tapFile, 'utf8') : null;
    if (
      ran.spawnError ||
      ran.timedOut ||
      ran.aborted ||
      ran.overflow ||
      ran.sig ||
      ran.code !== 0
    ) {
      const diag = tap || ran.stdout || '';
      const at = Math.max(0, diag.indexOf('not ok'));
      const reason = ran.timedOut
        ? 'Error: Command timed out'
        : ran.aborted
          ? 'AbortError: The operation was aborted'
          : ran.overflow
            ? 'RangeError [ERR_CHILD_PROCESS_STDIO_MAXBUFFER]: maxBuffer length exceeded'
            : ran.spawnError
              ? String(ran.spawnError)
              : 'Error: Command failed: ' +
                (ran.sig ? 'signal ' + ran.sig : 'exit code ' + ran.code);
      return {
        ok: false,
        interrupted: !!(ran.timedOut || ran.aborted || ran.overflow || ran.sig || ran.spawnError),
        mode: 'process',
        detail: [reason.slice(0, 400), diag.slice(at, at + 1600), ran.stderr?.slice(-500)].join(
          '\n'
        ),
      };
    }
    if (audit) return { ok: true, mode: 'process', output: ran.stdout };
    // C17: Match stock `node --test` on empty 0-test files. Node does not create
    // the TAP destination file when zero tests are registered, whereas an early
    // process.exit(0) inside a registered test creates an empty/incomplete file.
    const res = tap === null ? { tests: 0, skipped: 0, cases: [], omitted: [] } : parse(tap);
    // C16: Report real skipped/test counts when rejecting unexpected skips.
    const unexpected = res.omitted.find((name) => !cfg.suite.allowedSkips?.includes(name));
    if (unexpected !== undefined) {
      return {
        ok: false,
        interrupted: false,
        mode: 'process',
        ...res,
        detail: 'AssertionError [ERR_ASSERTION]: unexpected skip: ' + unexpected,
      };
    }
    if (report) res.observed = readObserved(report);
    return { ok: true, mode: 'process', ...res };
  } catch (error) {
    return {
      ok: false,
      interrupted: !!(
        error.killed ||
        error.signal ||
        (typeof error.code === 'string' && error.code !== 'ERR_ASSERTION')
      ),
      mode: 'process',
      detail: String(error).slice(0, 1600),
    };
  } finally {
    if (tapFile) {
      try {
        fs.rmSync(tapFile, { force: true });
        if (report) fs.rmSync(report, { force: true });
      } catch {}
    }
  }
}
module.exports = { native, parse, killAll };
