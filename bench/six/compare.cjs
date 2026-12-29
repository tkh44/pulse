'use strict';
// Run from this checkout so both builds receive identical scope and edits.
// Supply an older binary with its own sibling runtime/ directory.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { verify } = require('./check.cjs');
const { dir, specs } = require('./projects.cjs');
const assert = require('node:assert/strict');
const [previous] = process.argv.slice(2);
assert(previous, 'Usage: node bench/six/compare.cjs PATH_TO_OLD_BINARY | --summarize');
const builds = { base: path.resolve(previous), candidate: path.resolve(__dirname, '../../pulse') };
const repeats = 7;
const labels = [
  'cold',
  ...Array.from({ length: repeats }, (_, i) => (i ? 'repeat' + (i + 1) : 'repeat')),
  'edit',
];
const projects = {};
function stats(samples) {
  const sorted = [...samples].sort((x, y) => x - y);
  return { medianMs: sorted[Math.floor(sorted.length / 2)], samplesMs: samples };
}
for (let round = 1; round <= 3; round++) {
  const order = Object.keys(builds);
  if (round === 2) order.reverse();
  for (const variant of order) {
    const label = variant + round;
    for (const id of Object.keys(specs)) {
      if (previous !== '--summarize')
        execFileSync(process.execPath, [path.join(__dirname, 'clients.cjs'), id, label], {
          stdio: 'inherit',
          env: {
            ...process.env,
            PULSE_BENCH_BINARY: builds[variant],
            PULSE_BENCH_REPEATS: String(repeats),
          },
        });
      const project = (projects[id] ??= {});
      const times = (project[variant] ??= { cold: [], repeat: [], edit: [] });
      const counts = (project.executed ??= {});
      const executed = (counts[variant] ??= { cold: [], repeat: [], edit: [] });
      for (const phase of labels) {
        const result = verify(id, label, phase, phase === 'edit' ? 'edit' : '1');
        const name = phase.startsWith('repeat') ? 'repeat' : phase;
        times[name].push(result.elapsed);
        project.revision ??= result.revision;
        assert.equal(result.revision, project.revision);
        // A conservative planner can intentionally rerun unverifiable jobs.
        executed[name].push(result.actual);
      }
    }
  }
}
for (const [id, groups] of Object.entries(projects)) {
  for (const variant of Object.keys(builds)) {
    const times = groups[variant];
    for (const name of Object.keys(times)) times[name] = stats(times[name]);
    console.log(id, variant, ...Object.values(times).map((row) => row.medianMs + 'ms'));
  }
}
fs.writeFileSync(
  path.join(dir, 'comparison.json'),
  JSON.stringify({ node: process.version, projects }, null, 2) + '\n'
);
