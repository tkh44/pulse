const { specs, paths, dir, git } = require('./projects.cjs');
const fs = require('node:fs'),
  path = require('node:path'),
  assert = require('node:assert/strict');
async function edited(id, fn) {
  const saved = paths(id).map((root, i) => {
    const p = path.join(root, specs[id].edits[i]);
    assert.equal(fs.realpathSync(p), p);
    assert.equal(
      git(root, 'rev-parse', '--path-format=absolute', '--git-common-dir'),
      path.join(dir, id, 'base/.git')
    );
    const text = fs.readFileSync(p, 'utf8');
    const suffix =
      'Object.defineProperty(globalThis,"__pulseLoad' + i + '",{value:true,configurable:true});\n';
    assert(text.endsWith(suffix));
    return {
      p,
      text,
      modified: text.slice(0, -suffix.length) + suffix.replace('value:true', 'value:2'),
    };
  });
  try {
    for (const { p, modified } of saved) fs.writeFileSync(p, modified);
    await fn();
  } finally {
    for (const { p, text, modified } of saved)
      if (fs.readFileSync(p, 'utf8') === modified) fs.writeFileSync(p, text);
  }
}
module.exports = { edited };
