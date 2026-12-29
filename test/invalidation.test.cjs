'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createGraph } = require('../runtime/graph.cjs');

const config = { scope: ['src'], patterns: ['src/*.test.cjs'], reuse: true };
const a = 'src/a.test.cjs',
  b = 'src/b.test.cjs';
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-inputs-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = (file, source) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), source);
  };
  write('package.json', '{"name":"example"}');
  write(a, "require('./helper')");
  write(b, "require('node:test')");
  write('src/helper.js', "require('./leaf')");
  write('src/leaf.js', 'module.exports=1');
  const graph = createGraph(config);
  const scan = (selection = [], deps = 'deps') => graph.snapshot(root, deps, selection);
  return { root, write, graph, scan };
}

test('CJS directory resolution respects explicit extensions and package entry points', (t) => {
  const { scan, write } = fixture(t);
  write(a, "require('./lib')");
  write('src/lib.cjs', '');
  write('src/lib/index.js', '');
  assert.deepEqual(scan()[0].files, [a, 'src/lib/index.js']);
  write('src/lib.js', '');
  assert.deepEqual(scan()[0].files, [a, 'src/lib.js']);
  write(a, "require('./lib/')");
  assert.deepEqual(scan()[0].files, [a, 'src/lib/index.js']);
  write('src/lib/package.json', '{"main":"start.cjs"}');
  write('src/lib/start.cjs', '');
  assert.deepEqual(scan()[0].files, [a, 'src/lib/start.cjs']);
});

test('indirect loaders fall back to scope while literal diagnostics retain precision', (t) => {
  const { scan, write } = fixture(t);
  for (const source of [
    "const load = require; load('./helper')",
    "const f = require.bind(null); f('./helper')",
    "require('node:module').createRequire(__filename)('./helper')",
    "process.getBuiltinModule('fs').readFileSync('src/leaf.js')",
    'const {getBuiltinModule} = process',
    "module['require']('./helper')",
    'eval(code)',
  ]) {
    write(a, source);
    assert.equal(scan()[0].broad, true, source);
  }
  write(a, "process.getBuiltinModule('diagnostics_channel')");
  assert.deepEqual(scan()[0].files, [a]);
});

test('a missing local input behind an opaque parent also disables reuse', (t) => {
  const { scan, write } = fixture(t);
  write(a, "require('node:fs');require('./helper')");
  write('outside.js', 'module.exports=1');
  write('src/helper.js', "require('../outside')");
  const [result] = scan();
  assert(result.broad && result.unresolved);
  assert.equal(result.key, '');
  write('src/helper.js', "require('./leaf')");
  assert(scan()[0].key);
});

test('incremental plans agree with independent rebuilds across edits and selections', (t) => {
  const { root, write, graph, scan } = fixture(t);
  const first = scan();
  write('src/leaf.js', 'module.exports=2');
  const edited = scan();
  assert.deepEqual(edited[0].changes, ['src/leaf.js']);
  assert.deepEqual(edited[1].changes, []);
  assert.equal(first[1].key, edited[1].key);
  const comparable = ({ name, version, key, files, broad, unresolved }) => ({
    name,
    version,
    key,
    files,
    broad,
    unresolved,
  });
  for (let i = 0; i < 96; i++) {
    const selection = [[], [a], [b], [b, a]][i % 4];
    const deps = 'install' + Math.floor(i / 13);
    switch (i % 7) {
      case 0:
        write('src/helper.js', i % 2 ? "require('./second')" : "require('./leaf')");
        break;
      case 1:
        write('src/second.js', 'module.exports=' + i);
        break;
      case 2:
        write('src/leaf.js', 'module.exports=' + i);
        break;
      case 3:
        write('package-lock.json', JSON.stringify({ i }));
        break;
      case 4:
        write('src/c.test.cjs', "require('./helper')");
        break;
      case 5:
        fs.rmSync(root + '/src/c.test.cjs');
        break;
      case 6:
        fs.rmSync(root + '/src/second.js');
        break;
    }
    const clean = createGraph(config).snapshot(root, deps, selection);
    assert.deepEqual(scan(selection, deps).map(comparable), clean.map(comparable), 'edit ' + i);
  }
  graph.clear();
  assert(scan().every((job) => job.changes === null));
});

test('declared binary fixtures invalidate consumers without widening the scope', (t) => {
  const { root, write } = fixture(t);
  const source = "require('node:fs').readFileSync('src/mesh.bin')";
  write(a, source);
  write('src/mesh.bin', Buffer.from([42]));
  const graph = createGraph({
    ...config,
    extra: {
      [a]: { sha256: require('../runtime/graph.cjs').sha(source), inputs: ['src/mesh.bin'] },
    },
  });
  const first = graph.snapshot(root, 'deps', [])[0];
  assert.deepEqual(first.files, [a, 'src/mesh.bin']);
  assert(!first.broad);
  write('src/mesh.bin', Buffer.from([43]));
  assert.notEqual(graph.snapshot(root, 'deps', [])[0].key, first.key);
  write(a, "require('./mesh.bin')");
  assert(graph.snapshot(root, 'deps', [])[0].broad);
});

test('absolute imports cannot inherit another checkout’s pass', (t) => {
  const { scan, write } = fixture(t);
  for (const source of ["require('/tmp/external.cjs')", "import('file:///tmp/external.mjs')"]) {
    write(a, source);
    assert.equal(scan()[0].key, '');
  }
});
