'use strict';
// Keep expensive graph scans off the service's event loop. This graph never
// reads or updates the foreground planner's metadata or previous selections.
const { parentPort, workerData } = require('node:worker_threads');
const fs = require('node:fs');
const path = require('node:path');
const { runtimeKey } = require('./inputs.cjs');
const graph = require('./graph.cjs').createGraph(workerData);
parentPort.on('message', ({ root, name, key, runtimeInputs }) => {
  try {
    const local = path.join(root, 'node_modules');
    const install = fs.existsSync(local) ? fs.realpathSync.native(local) : root;
    const [job] = graph.snapshot(root, install, [name]);
    parentPort.postMessage(
      !!job.key && job.t.kind === 'native' && runtimeKey(job, runtimeInputs) === key
    );
  } catch {
    // Deletions, broken links and disappearing checkouts are inconclusive.
    parentPort.postMessage(false);
  }
});
