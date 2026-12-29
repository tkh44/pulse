'use strict';
// One trusted CommonJS entry per process. Drop its cache entry on each pass.
// Keeping the IPC channel unreferenced lets node:test finish via beforeExit.
const { run } = require('node:test');
const { tap } = require('node:test/reporters');
const file = process.argv[2];
process.argv = [process.execPath, file];
process.on('message', async () => {
  process.channel.unref();
  await new Promise((resolve) => setImmediate(resolve));
  let output = '',
    failure = '',
    summary;
  const cases = [];
  const events = run({
    files: [],
    isolation: 'none',
    setup() {
      try {
        delete require.cache[file];
        require(file);
      } catch (e) {
        failure = String(e.stack || e);
      }
    },
  });
  events.on('test:summary', (s) => {
    summary = s;
  });
  events.on('test:start', (s) => cases.push(s.name));
  for await (const part of events.compose(tap)) output += part;
  const { tests, skipped, passed, failed, cancelled, todo } = summary?.counts ?? {};
  const ok =
    !!summary?.success &&
    !failure &&
    !process.exitCode &&
    tests > 0 &&
    skipped === 0 &&
    passed === tests &&
    failed === 0 &&
    cancelled === 0 &&
    todo === 0;
  const loaded = Object.keys(require.cache).filter((p) => p !== __filename);
  const pos = output.indexOf('not ok');
  const detail = ok ? '' : failure || output.slice(Math.max(0, pos - 60), Math.max(0, pos) + 2500);
  process.channel.ref();
  process.send({ ok, tests: tests || 0, skipped: skipped || 0, cases, detail, loaded });
});
process.on('disconnect', () => process.exit());
