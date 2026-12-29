'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { native } = require('../runtime/native.cjs');
const { runtimeInputs } = require('../runtime/inputs.cjs');

async function observe(t, source) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-observe-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const entry = 'read.test.mjs';
  fs.writeFileSync(path.join(root, entry), source);
  const job = { root, trackReads: true, t: { kind: 'native', entry } };
  const result = await native(job, { suite: {}, timeoutMs: 10000 });
  assert.equal(result.ok, true, result.detail);
  return { job, result };
}

test('the preload records callback, promise, stream and missing reads from ESM', async (t) => {
  const { job, result } = await observe(
    t,
    `
    import { test } from 'node:test';
    import { writeFileSync, createReadStream, exists, readFile } from 'node:fs';
    import { readFile as read } from 'node:fs/promises';
    import { promisify } from 'node:util';
    test('read', async () => {
      for (const name of ['a', 'b', 'c']) writeFileSync(name, name);
      await promisify(readFile)(Buffer.from('a'));
      await read(new URL('./b', import.meta.url));
      for await (const chunk of createReadStream('c')) {}
      await promisify(exists)('missing');
    });
  `
  );
  for (const file of ['a', 'b', 'c', 'missing'])
    assert(result.observed.includes(path.join(job.root, file)), 'missing observation ' + file);
  Object.assign(job, {
    files: [job.t.entry],
    digests: new Map([job.t.entry, 'a', 'b', 'c'].map((p) => [p, 'digest'])),
    install: job.root,
    version: 'v1',
    key: 'v1',
  });
  runtimeInputs().finish(job, result);
  assert.equal(result.usable, false, 'a missing file could be created later');
});

for (const [name, operation] of [
  ['subprocess API', "process.getBuiltinModule('child_process');"],
  [
    'worker',
    `const { Worker } = await import('node:worker_threads');
    const worker = new Worker('0', { eval: true });
    await new Promise(resolve => worker.once('exit', resolve));`,
  ],
  ['incomplete report', "process.removeAllListeners('exit');"],
]) {
  test(name + ' prevents reuse of a tracked success', async (t) => {
    const { result } = await observe(
      t,
      `
      import { test } from 'node:test';
      test('sample', async () => { ${operation} });
    `
    );
    assert.equal(result.tests, 1);
    assert.equal(result.observed, null);
  });
}

test('a Node wrapper loading the native Oxlint binding cannot supply a reusable read set', async (t) => {
  // Use the platform binding npm installed for this host. CommonJS can load
  // a .node addon without calling the module load hook for its URL.
  const manifest = require.resolve('oxlint/package.json');
  const bindings = Object.keys(require(manifest).optionalDependencies);
  const binding = bindings.find((id) => {
    if (!id.startsWith('@oxlint/binding-')) return false;
    try {
      return require.resolve(id, { paths: [path.dirname(manifest)] }).endsWith('.node');
    } catch {
      return false;
    }
  });
  assert(binding, 'expected the platform-specific Oxlint addon');
  const { result } = await observe(
    t,
    `
    import { test } from 'node:test';
    import { createRequire } from 'node:module';
    test('native addon', () => {
      const require = createRequire(${JSON.stringify(manifest)});
      require(${JSON.stringify(binding)});
    });
  `
  );
  assert.equal(result.tests, 1);
  assert.equal(result.observed, null);
});
