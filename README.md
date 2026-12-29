# Pulse

**Run overlapping checks once across Git worktrees.** Pulse is an experimental local service for developers and coding agents using Node.js, TypeScript and esbuild.

## The goal

Six agents can change six different files and still spend most of their time running the same tests. Pulse aims to make the cost of validating those branches track **how much code actually differs**.

The first milestone is one machine, one worker budget and a result each agent can verify. Pulse discovers tests, follows their dependencies and runs matching jobs once when you opt into reuse. Every agent gets a report showing which checks ran, which results came from another checkout and how to force a clean run.

Run `pulse run --explain` to see which inputs changed or which checkout supplied a pass. The dashboard lets you filter executed jobs by the change that triggered them. [Shadow validation](#shadow-validation) can independently rerun a sample of reused tests in the background and disable reuse when a result disagrees.

[Try the demo](#try-the-demo) · [Configure your project](#configure-your-project) · [Read the benchmarks](bench/six/README.md) · [MIT license](LICENSE)

![Pulse dashboard showing 451 executed jobs and 617 reused results across six GraphQL.js worktrees](docs/timeline.png)

*Six GraphQL.js worktrees requested 1,068 test files after an edit in each checkout. Pulse ran 451 and reused 617 results. Colors identify worktrees. Each row represents one concurrent job slot.*

## Where it helps

With runtime input tracking and 2% shadow sampling, six GraphQL.js clients finished in **6.15 seconds** after six edits. Independent Node runs took **9.86 seconds**. Pulse ran 469 of 1,068 files and reused 599. Unchanged requests took a median **359 ms**, with 30 files rerun each time. [See the verification details and tradeoffs.](docs/testing.md#runtime-input-tracking)

### Earlier measurements

The dashboard image and table below predate the stricter reuse checks. The private benchmark also overlaps builds and tests that the reference ran in sequence.

In the original GraphQL.js trial, all six clients finished in **5.79 seconds with Pulse** and **9.77 seconds with independent Node runs**. In Commander.js, the edits affected all 654 requested jobs. Pulse took 2.23 seconds against Node’s 2.07 seconds.

| Six clients, one source edit each | Independent Node | Pulse | Jobs reused |
| --- | ---: | ---: | ---: |
| GraphQL.js | 9.77 s | 5.79 s | 617 / 1,068 |
| Commander.js | 2.07 s | 2.23 s | 0 / 654 |
| fast-json-stringify | 4.18 s | 3.71 s | 10 / 450 |
| Private simulation suite with builds | 126.80 s | 10.05 s | 856 / 978 |

These are individual measurements on one workstation with controlled source edits and an already running service. The speedup depends on the dependency graph. [See the cold runs, unchanged repeats, limitations and reproduction steps.](bench/six/README.md)

## Try the demo

Tested on Linux x86-64 with [Blood](https://github.com/anomalyco/blood) 0.0.25 and Node.js 26.15.1. Put both on your `PATH`. Keep the binary beside `runtime/`.

```sh
git clone https://github.com/tkh44/pulse.git
cd pulse
npm ci --omit=dev --ignore-scripts
blood build --release pulse.main -o ./pulse
npm run demo
```

The [demo](examples/demo.cjs) starts a private session, changes one module in a temporary checkout and cleans up on exit. It checks the following results.

```text
Two identical checkouts — 2 executed, 2 reused
One price edit in beta — 1 executed, 3 reused
No further edits — 0 executed, 4 reused
```

## Configure your project

Create `pulse.config.json` in the Pulse checkout. Replace the two roots and point `scope` at the directories containing all relevant source files, fixtures and tests. Start with trusted, deterministic `node:test` projects. For cross-worktree reuse, both checkouts must resolve the same immutable `node_modules` installation. Separate installs have separate cache identities.

```json
{
  "roots": ["/work/app", "/work/app-feature"],
  "slots": 6,
  "suite": {
    "scope": ["src", "test"],
    "patterns": ["test/**/*.test.js", "test/**/*.test.ts"],
    "reuse": true
  },
  "monitor": { "port": 4788 },
  "trace": "activity.ndjson"
}
```

Start the service in one terminal.

```sh
./pulse serve pulse.config.json
```

In another terminal, run the client from a registered checkout root. Substitute the actual location of your Pulse binary.

```sh
export PATH="/path/to/pulse:$PATH"
cd /work/app-feature
pulse run --explain
pulse run test/parser.test.js --json
pulse run --fresh
pulse status
```

Open [the local dashboard](http://127.0.0.1:4788/) to inspect the last 16 batches. Select a batch and filter the slowest jobs by file, worktree or reason. The dashboard timer measures service activity. Benchmark times include the client round trip.

![Executed jobs in GraphQL.js sorted by duration, with the changed dependency, checkout, input count and result for each file](docs/jobs.png)

## Shadow validation

Add a top-level `"shadow": { "rate": 0.02, "maxPending": 64 }` to the example configuration to sample about 2% of eligible reused tests. Start a new session with that configuration. Only enable this for tests that can be safely repeated and interrupted. It is off by default.

```sh
pulse run --explain
pulse shadow
pulse shadow --wait --json
```

Pulse returns the original result immediately. During idle time it checks sampled passes in fresh Node processes in the receiving worktree. A failure or changed test identity disables reuse for that test across the session. **A mismatch can be discovered after an agent has already received a pass.** Keep independent release checks in place.

![Pulse dashboard showing 124 fresh matches across 6,424 eligible GraphQL.js results](docs/shadow.png)

Before runtime input tracking, six GraphQL.js clients finished unchanged runs in a median **29 ms** with 2% sampling and **26 ms** with it disabled. The 124 background checks took 10.74 seconds of additional work across seven batches. [Read the measurements](docs/testing.md#shadow-validation) and [configure sampling and quarantine](docs/configuration.md#shadow-validation).

## What an agent can rely on

- **A shared pass has an origin.** `pulse run --json` includes each job’s mode, reason, source checkout, input key, duration and test names or artifact digest. `cached` indicates a prior pass from this checkout. `shared` indicates a pass from another checkout.
- **Failures stay local.** If a matching job fails, Pulse runs the other checkout’s copy independently. Failed results never enter the cache. A detected input change during validation discards the batch.
- **Fresh runs are explicit.** `--rerun` bypasses saved results and allows warm workers. `--fresh` also bypasses warm workers and incremental build contexts. `pulse clear` removes session results, workers and temporary bundles. `pulse stop` ends the service.
- **The service runs trusted code with your permissions.** It uses a private Unix socket and an optional loopback dashboard. Keep traces private because they contain local paths and input hashes.
- **Reuse depends on complete inputs.** Static analysis cannot see every filesystem access, loader, environment variable, network call or clock dependency. Keep required CI and release checks in place, and restart after changes to installed dependencies or the service environment.

[Configuration and execution details](docs/configuration.md) cover the dependency graph, named tasks, warm CommonJS workers, esbuild bundles and trace replay.

## Development

The [Blood daemon](src/main.blood) accepts up to six overlapping clients per batch and maintains the result cache. The [Node host](runtime/host.cjs) builds the dependency graph and schedules jobs. Mutable workers and build contexts stay bound to their own checkout and task.

Install development dependencies for Oxfmt, Oxlint and Vitest. Use `npm run format` to format JavaScript and TypeScript. The full check verifies formatting without editing files and runs both Vitest unit tests and Node integration tests.

```sh
npm ci --ignore-scripts
npm run check
npm run soak -- --json local/soak.json
```

The [testing guide](docs/testing.md) covers fault injection, independent Node comparisons, six-worktree benchmarks and the 24-client stress run.

[MIT](LICENSE)
