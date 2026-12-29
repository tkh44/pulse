const { dir, specs, paths } = require('./projects.cjs');
const fs = require('node:fs'),
  path = require('node:path'),
  assert = require('node:assert/strict');
const { parse } = require('../../runtime/native.cjs'),
  { sha } = require('../../runtime/graph.cjs');
const read = (f) => fs.readFileSync(f, 'utf8'),
  json = (f) => JSON.parse(read(f));
const signature = (rows) => sha(JSON.stringify(rows.sort()));
function verify(id, round, name, ref) {
  const base = path.join(dir, id, 'node-' + ref),
    out = path.join(dir, id, 'pulse-' + round);
  const times = json(base + '/times.json'),
    metric = json(out + '/' + name + '.json');
  let jobs = 0,
    actual = 0,
    example;
  for (let i = 0; i < 6; i++) {
    const expected = times.rows[i];
    assert.equal(expected.tests.code, 0);
    const tap = parse(read(base + '/' + i + '.tap'));
    const r = json(out + '/' + name + '-' + i + '.json');
    assert.equal(r.code, 0);
    const files = fs.globSync(specs[id].patterns, { cwd: paths(id)[i] }).sort();
    assert.deepEqual(
      r.rows
        .filter((x) => x.tests)
        .map((x) => x.name)
        .sort(),
      files
    );
    assert.equal(r.rows.length, files.length);
    assert(r.rows.every((j) => j.ok));
    assert.equal(
      signature(r.rows.flatMap((j) => j.cases)),
      signature(tap.cases),
      id + ' case identities ' + i
    );
    assert.deepEqual(r.rows.flatMap((j) => j.omitted).sort(), tap.omitted.sort());
    assert.equal(
      r.rows.reduce((n, j) => n + j.tests, 0),
      tap.tests
    );
    jobs += r.rows.length;
    actual += r.rows.filter((j) => !['cached', 'shared'].includes(j.mode)).length;
    example = {
      files: files.length,
      tests: tap.tests,
      skips: tap.skipped,
      signature: signature(tap.cases),
    };
  }
  return {
    id,
    revision: times.revision,
    baseline: times.elapsed,
    elapsed: metric.elapsed,
    startup: metric.startup,
    clients: metric.rows.map((r) => r.clients),
    jobs,
    actual,
    ...example,
  };
}
module.exports = { verify };
if (require.main === module) {
  const results = {};
  for (const id of Object.keys(specs)) {
    const entries = {};
    for (const name of ['cold', 'repeat', 'edit']) {
      const ref = name === 'edit' ? 'edit' : '1';
      const j = verify(id, process.argv[2] || '2', name, ref);
      assert(j.clients.every((c) => c === 6));
      console.log(id, name, j.tests, j.jobs, j.actual, j.baseline, j.elapsed);
      entries[name] = j;
    }
    results[id] = entries;
  }
  fs.writeFileSync(path.join(dir, 'verified.json'), JSON.stringify(results, null, 2) + '\n');
}
