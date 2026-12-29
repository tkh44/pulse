const { specs, paths } = require('./projects.cjs');
const fs = require('node:fs');
const scopes = {
  graphql: ['src', 'resources'],
  commander: ['index.js', 'lib', 'tests', 'examples', 'typings'],
  stringify: ['index.js', 'lib', 'test', 'types', 'examples', 'build', 'benchmark/fixtures'],
};
function profile(id, roots, trace) {
  const suite = { patterns: specs[id].patterns, scope: scopes[id], reuse: true };
  const tasks = {},
    priority = {};
  return { roots, priority, slots: 24, maxWorkers: 24, timeoutMs: 240000, suite, tasks, trace };
}
if (require.main === module) {
  const [id, ...args] = process.argv.slice(2);
  const config = profile(
    id,
    args.length ? args.map((p) => fs.realpathSync(p)) : paths(id),
    process.env.PULSE_TRACE
  );
  if (process.env.PULSE_PORT)
    config.monitor = { port: Number(process.env.PULSE_PORT), replay: process.env.PULSE_REPLAY };
  console.log(JSON.stringify(config, null, 2));
}
module.exports = { profile };
