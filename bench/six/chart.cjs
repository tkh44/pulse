const data = require('./results.json');
const fs = require('node:fs');
const labels = {
  simulation: 'Simulation suite',
  graphql: 'GraphQL.js',
  commander: 'Commander.js',
  stringify: 'fast-json-stringify',
};
const ms = (v) => (v >= 1000 ? (v / 1000).toFixed(2) + ' s' : v + ' ms');
let svg =
  '<svg width="980" height="717" viewBox="0 0 980 717" xmlns="http://www.w3.org/2000/svg" role="img" aria-labelledby="title"><title id="title">Six concurrent worktrees. Each set of bars has its own time scale.</title><rect width="980" height="717" rx="14" fill="#101820"/><g font-family="DejaVu Sans,sans-serif" font-size="14" fill="#e1e9f2">';
function text(x, y, s, style = '') {
  svg += '<text x="' + x + '" y="' + y + '" ' + style + '>' + s + '</text>';
}
function rect(x, y, w, h, fill) {
  svg +=
    '<rect x="' +
    x +
    '" y="' +
    y +
    '" width="' +
    w +
    '" height="' +
    h +
    '" rx="3" fill="' +
    fill +
    '"/>';
}
const gray = '#98adc7',
  mint = '#5ad7bc',
  orange = '#ffb98b';
text(30, 44, 'Six simultaneous worktrees', 'font-size="26" font-weight="bold"');
text(
  30,
  74,
  'Wall time until every client finished  /  Shorter is better  /  Scale varies by project',
  'fill="#afc1d6"'
);
rect(673, 31, 13, 13, gray);
text(694, 43, 'Independent Node');
rect(865, 31, 13, 13, mint);
text(887, 43, 'Pulse');
for (const [i, id] of Object.keys(labels).entries()) {
  const y = 108 + i * 145,
    d = data[id];
  const max = Math.max(...Object.values(d).flatMap((r) => [r.baseline, r.elapsed]));
  rect(30, y - 11, 920, 1, '#334153');
  text(30, y + 24, labels[id], 'font-weight="bold" font-size="17"');
  text(30, y + 48, d.cold.tests.toLocaleString('en-US') + ' cases / tree', 'fill="#9fb5ca"');
  text(30, y + 71, d.cold.files + ' files', 'fill="#9fb5ca"');
  for (const [j, [name, label]] of [
    ['cold', 'First run'],
    ['edit', 'Six edits'],
    ['repeat', 'Unchanged'],
  ].entries()) {
    const r = d[name],
      v = y + 41 * j,
      delta = 100 * (r.elapsed / r.baseline - 1);
    text(213, v + 20, label);
    for (const [k, n] of [r.baseline, r.elapsed].entries()) {
      const w = (445 * n) / max;
      rect(316, v + 1 + k * 16, Math.max(1, w), 11, k ? mint : gray);
      text(324 + w, v + 12 + k * 16, ms(n), 'font-size="13"');
    }
    text(
      947,
      v + 20,
      (delta < 0 ? '−' : '+') + Math.abs(delta).toFixed(1) + '%',
      'text-anchor="end" font-weight="bold" fill="' + (delta > 0 ? orange : mint) + '"'
    );
  }
}
text(
  30,
  694,
  'Observed runs on one machine  /  One source file changed per checkout  /  Service startup excluded',
  'fill="#9fb5ca" font-size="13"'
);
fs.writeFileSync(__dirname + '/comparison.svg', svg + '</g></svg>\n');
