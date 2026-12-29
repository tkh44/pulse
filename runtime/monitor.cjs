'use strict';
const http = require('node:http'),
  path = require('node:path'),
  fs = require('node:fs');
function monitor({ port, replay }) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Error('invalid dashboard port');
  const history = [];
  const rootLabels = new Map();
  let current;
  function disambiguate(fullPath, used) {
    const parts = fullPath.split(path.sep).filter(Boolean);
    for (let depth = 2; depth <= parts.length; depth++) {
      const candidate = parts.slice(-depth).join('/');
      if (!used.has(candidate)) return candidate;
    }
    let i = 2;
    const base = path.basename(fullPath);
    while (used.has(base + '#' + i)) i++;
    return base + '#' + i;
  }
  function labelFor(fullPath) {
    if (!fullPath) return '';
    if (rootLabels.has(fullPath)) return rootLabels.get(fullPath);
    const base = path.basename(fullPath);
    const used = new Set(rootLabels.values());
    if (!used.has(base)) {
      rootLabels.set(fullPath, base);
      return base;
    }
    for (const [otherPath, otherLabel] of rootLabels) {
      if (otherLabel === base) {
        const next = disambiguate(otherPath, used);
        rootLabels.set(otherPath, next);
        used.add(next);
        for (const batch of history) {
          batch.roots = batch.roots.map((r) => (r === base ? next : r));
          for (const j of batch.jobs) if (j.root === base) j.root = next;
          if (batch.lastCheck?.root === base) batch.lastCheck.root = next;
        }
        break;
      }
    }
    const label = disambiguate(fullPath, new Set(rootLabels.values()));
    rootLabels.set(fullPath, label);
    return label;
  }
  function event(e, archived = false) {
    // Background events can arrive after a newer batch has completed.
    // Keep them out of the foreground timeline and omit absolute paths.
    if (e.event.startsWith('shadow-')) {
      if (!current || current.archived !== archived) return;
      const { lastMismatch: _lastMismatch, ...stats } = e.shadow;
      current.shadow = stats;
      if (e.event === 'shadow-reset') delete current.lastCheck;
      if (e.event === 'shadow-end' && e.outcome !== 'deferred') {
        current.lastCheck = {
          name: e.name,
          root: labelFor(e.root),
          ms: e.ms,
          outcome: e.outcome,
          reason: e.reason,
        };
      }
      return;
    }
    if (!current || current.batch !== e.batch || current.archived !== archived) {
      current = { batch: e.batch, start: e.time, archived, roots: [], jobs: [], state: 'Planning' };
      history.unshift(current);
      if (history.length > 16) history.pop();
    }
    const b = current;
    const root = labelFor(e.root);
    if (e.event === 'scan') b.roots.push(root);
    if (e.event === 'schedule')
      Object.assign(b, {
        requested: e.requested,
        queued: e.queued,
        duplicates: e.duplicates,
        state: 'Running',
      });
    if (e.event === 'start') {
      const busy = new Set(b.jobs.filter((j) => j.end == null).map((j) => j.slot));
      let slot = 0;
      while (busy.has(slot)) slot++;
      b.jobs.push({
        name: e.name,
        root,
        slot,
        start: e.time - b.start,
        files: e.files,
        reason: e.reason,
        broad: e.broad,
      });
    }
    if (e.event === 'end') {
      const j = b.jobs.findLast((j) => j.name === e.name && j.root === root && j.end == null);
      if (j)
        Object.assign(j, {
          end: e.time - b.start,
          ms: e.ms,
          ok: e.ok,
          tests: e.tests,
          skipped: e.skipped,
        });
    }
    if (e.event === 'error' || e.event === 'complete') {
      b.end = e.time;
      b.state = e.event === 'error' ? 'Discarded' : e.failures ? 'Failed' : 'Passed';
    }
  }
  if (replay)
    for (const line of fs.readFileSync(replay, 'utf8').trim().split('\n')) {
      if (!line) continue;
      try {
        event(JSON.parse(line), true);
      } catch {}
    }
  const page = fs.readFileSync(path.join(__dirname, 'monitor.html'));
  const server = http.createServer((req, res) => {
    if (
      req.headers.host !== '127.0.0.1:' + port ||
      req.method !== 'GET' ||
      !['/', '/activity'].includes(req.url)
    ) {
      res.writeHead(404);
      res.end();
      return;
    }
    const data = req.url === '/activity';
    res.writeHead(200, {
      'Content-Type': data ? 'application/json' : 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy':
        "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-ancestors 'none'",
    });
    res.end(data ? JSON.stringify(history) : page);
  });
  server.on('error', (err) => {
    console.error('Pulse dashboard unavailable · ' + (err.code || err.message));
  });
  server.listen(port, '127.0.0.1');
  server.unref();
  return {
    event,
    close() {
      try {
        server.close();
        server.closeAllConnections();
      } catch {}
    },
  };
}
module.exports = { monitor };
