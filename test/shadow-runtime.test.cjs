'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createGraph } = require('../runtime/graph.cjs');
const { createShadow, proof } = require('../runtime/shadow.cjs');

test('case order can vary, but duplicate cases and skipped names matter', () => {
  const row = { tests: 3, skipped: 1, cases: ['A', 'B', 'A'], omitted: ['B'] };
  assert.equal(proof(row), proof({ ...row, cases: ['B', 'A', 'A'] }));
  assert.notEqual(proof(row), proof({ ...row, cases: ['B', 'B', 'A'] }));
  assert.notEqual(proof(row), proof({ ...row, omitted: ['A'] }));
});

test(
  'the background worker checks a saved pass against a fresh Node process',
  { timeout: 15000 },
  async (t) => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-runtime-')));
    fs.mkdirSync(root + '/src');
    fs.writeFileSync(root + '/package.json', '{}');
    const file = 'src/a.test.cjs';
    fs.writeFileSync(root + '/' + file, "require('node:test')('sample',()=>{})");
    const suite = { scope: ['src'], patterns: ['src/*.test.cjs'], reuse: true };
    const [job] = createGraph(suite).snapshot(root, root, []);
    const { promise, resolve } = Promise.withResolvers();
    const shadow = createShadow({ suite, shadow: { rate: 1 } }, (event, result) => {
      if (event === 'shadow-end') resolve(result);
    });
    t.after(async () => {
      await shadow.close();
      fs.rmSync(root, { recursive: true, force: true });
    });
    const saved = proof({ tests: 1, skipped: 0, cases: [JSON.stringify(['sample'])], omitted: [] });
    shadow.offer([{ jobs: [job] }], new Map(), [[job.key, saved]], 1);
    shadow.resume();
    const result = await promise;
    assert.equal(result.outcome, 'matched', result.reason);
    assert.equal(result.shadow.matched, 1);
    assert.equal(result.shadow.pending + result.shadow.running, 0);
  }
);
