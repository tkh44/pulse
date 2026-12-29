const fs = require('node:fs'),
  path = require('node:path'),
  cp = require('node:child_process');
const specs = {
  graphql: {
    patterns: ['src/**/__tests__/**/*-test.ts'],
    edits: [
      'capitalize',
      'FifoQueue',
      'SetMap',
      'AccumulatorMap',
      'concatIterables',
      'isSameSet',
    ].map((n) => 'src/jsutils/' + n + '.ts'),
  },
  commander: {
    patterns: ['tests/*.test.js', 'tests/*.test.cjs', 'tests/*.test.mjs'],
    edits: ['argument', 'command', 'error', 'help', 'option', 'suggestSimilar'].map(
      (n) => 'lib/' + n + '.js'
    ),
  },
  stringify: {
    patterns: ['test/**/*.test.js'],
    edits: [
      'location',
      'merge-schemas',
      'projection',
      'read-property',
      'serializer',
      'validator',
    ].map((n) => 'lib/' + n + '.js'),
  },
};
const dir = path.resolve(__dirname, '../../local/six');
const paths = (id) => Array.from({ length: 6 }, (_, i) => path.join(dir, id, 'agent-' + (i + 1)));
const git = (cwd, ...args) => cp.execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
function prepare(id, src) {
  if (!Object.hasOwn(specs, id)) throw Error('Unknown benchmark project');
  const area = path.join(dir, id),
    base = path.join(area, 'base');
  fs.mkdirSync(area, { recursive: true });
  if (fs.existsSync(base)) throw Error('already prepared ' + id);
  git(area, 'clone', '--quiet', '--local', '--no-checkout', src, 'base');
  const revision = git(base, 'rev-parse', 'HEAD');
  for (const [i, root] of paths(id).entries()) {
    git(base, 'worktree', 'add', '--quiet', '-b', 'pulse/' + path.basename(root), root, revision);
    fs.symlinkSync(
      fs.realpathSync(path.join(src, 'node_modules')),
      path.join(root, 'node_modules'),
      'dir'
    );
    const p = path.join(root, specs[id].edits[i]);
    if (fs.realpathSync(p) !== p) throw Error('not a local file');
    fs.appendFileSync(
      p,
      '\n// Worktree-specific load instrumentation.\nObject.defineProperty(globalThis,"__pulseLoad' +
        i +
        '",{value:true,configurable:true});\n'
    );
  }
  console.log(id, revision);
}
if (require.main === module) prepare(process.argv[2], path.resolve(process.argv[3]));
module.exports = { specs, dir, paths, git };
