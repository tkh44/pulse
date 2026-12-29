# Testing Pulse

A wrong pass blocks a release. Start by measuring whether every client gets the same answer as a fresh Node run. Measure latency separately on a workstation with as little competing work as possible.

## Release checks

Use the [tested toolchain](../README.md#try-the-demo) and run the commands from the repository root.

```sh
npm ci --ignore-scripts
npm run check
npm run soak -- --json local/soak.json
```

- `npm run check` runs Blood checks, lint, uncached tests, a release build, the Node integration tests, the two-checkout demo and the short differential test.
- `npm run stress` tests the existing binary with six clients over 12 rounds. Pass `-- --seed 42 --clients 8 --rounds 50 --json local/run.json` to change the workload and save a report.
- `npm run soak` launches 24 clients per round for 64 rounds. The daemon accepts up to six per batch and the harness gives it eight execution slots. This tests queuing across batches.
- GitHub Actions runs the [graph tests](../test/invalidation.test.cjs) on Node 26, including 96 comparisons against independently rebuilt graphs. The full local checks require Blood.

### Fault injection

The [stress harness](../bench/stress.cjs) launches its own service on a private socket. Each client has a temporary checkout directory and shares the same empty dependency installation. These tests exercise filesystem behavior without Git. The public project benchmarks below use real Git worktrees.

After a clean round the harness injects faults for ten rounds, rotating through every input in every checkout. It rewrites files in place, performs atomic replacements, repairs prior failures and exercises CommonJS loaders, package resolution, transitive dependencies, ESM re-exports, JSON and filesystem reads. Later rounds mix in test creation and deletion, lockfile edits and clean runs.

For each checkout and round a separate Node process executes all probes. The harness checks that Node observed the intended fault, matches the exact set of discovered files and compares each verdict and exit status against Pulse. A missing file, incomplete reference or disagreement fails the command. The JSON report includes per-round times and reuse counts, plus up to 30 disagreements with their round, client, probe and execution mode.

To reproduce a disagreement, use the reported seed, client count and at least the failing round number plus one. Keep the entire sequence from round zero. Test files are stable during a round. A separate integration test edits a declared input during execution and requires rejection of that batch.

### Recorded checks

The default seed was `2026` on Node 26.15.1. Each check is a single file verdict for one checkout in one round.

| Build | Clients × rounds | Checks | Injected failures | False passes | False failures |
| --- | ---: | ---: | ---: | ---: | ---: |
| Initial release `f822019` | 6 × 12 | 718 | 64 | 25 | 0 |
| Updated planner | 6 × 12 | 718 | 64 | 0 | 0 |
| Updated planner | 24 × 64 | 14,932 | 1,199 | 0 | 0 |

The initial release missed aliased `require`, `createRequire`, filesystem access through `process.getBuiltinModule` and an extensionless directory import next to a `.cjs` file. The larger run reused 10,461 results and covered 231 transitions from failing to clean checkouts. These are deliberately challenging fixtures. They cannot establish a real-world error rate or guarantee correct reuse on arbitrary projects.

## Comparing two builds

Build each binary in its own checkout with its own adjacent `runtime/` and installed dependencies. Follow the [six-worktree instructions](../bench/six/README.md#reproduce-the-public-runs) to prepare public projects and independent Node references. Then run the following from the candidate checkout.

```sh
node bench/stress.cjs --binary /path/to/previous/pulse --json local/before.json
node bench/stress.cjs --json local/after.json
node bench/six/compare.cjs /path/to/previous/pulse
```

The first command should exit with a failure on the initial release. The comparison uses the same project profiles for both binaries. It alternates build order over three rounds and collects seven unchanged repeats per session. It verifies the reports against recorded Node cases, counts and skips, checks that unchanged runs execute no files, and writes `local/six/comparison.json`. Use `--summarize` in place of the binary path to recheck an existing run. The comparison replaces the six numbered benchmark output directories for each project. Preserve prior raw reports separately if needed.

## Results on one workstation

These [six-client measurements](../bench/six/comparison.json) compare the initial build `f822019` with the incremental planner during development. Both builds used the same source edits and profiles, including the fast-json-stringify benchmark fixtures. Each cell shows the initial and candidate median time until every client finished, in milliseconds.

| Project | Empty cache, 3 trials | Unchanged, 21 trials | Six edits, 3 trials |
| --- | ---: | ---: | ---: |
| GraphQL.js | 8,623 → 8,988 | 114 → 32 | 7,128 → 6,282 |
| Commander.js | 2,737 → 2,665 | 30 → 17 | 2,453 → 2,474 |
| fast-json-stringify | 4,721 → 4,879 | 26 → 13 | 4,419 → 5,055 |

Unchanged requests improved across all three projects. Edited and first-run times varied. The final fast-json-stringify candidate trial overlapped other validation work and remains in the data. Some six-client requests split across multiple batches. The measurements include that scheduling cost. Use more trials on an idle machine before drawing conclusions about cold or edited runs.

## Shadow validation

The [shadow integration tests](../test/shadow.test.cjs) deliberately omit a fixture from the scope to reproduce a stale pass. They verify that Pulse reports the disagreement, reruns quarantined files in every worktree and detects changed case names even if the test still passes. They also cover a moving checkout, queue overflow, preemption, cancellation and simultaneous clients sharing a result. GitHub Actions runs the [worker and case comparison tests](../test/shadow-runtime.test.cjs) without needing a Blood toolchain.

Run the following after building the current binary. The stress harness waits for samples before mutating the next round. It checks the shadow counters against the number of reused files. The independent Node comparison still runs on every file.

```sh
npm run stress -- --shadow-rate 1 --json local/all-samples.json
npm run soak -- --shadow-rate 0.02 --json local/sampled.json
```

| Node 26.15.1, seed 2026 | File verdicts | Reused | Fresh shadow matches | Disagreements |
| --- | ---: | ---: | ---: | ---: |
| 6 clients, 12 rounds, 100% | 718 | 582 | 582 | 0 |
| 24 clients, 64 rounds, 2% | 14,932 | 10,461 | 211 | 0 |

Neither run dropped a sample or recorded an inconclusive check. The workload with 100% sampling spent 22.91 seconds on background work. The 2% run spent 6.54 seconds. These are different workloads. Sampling controls extra work and cannot establish that every returned pass was correct.

### Six GraphQL.js worktrees

Prepare the [benchmark worktrees and Node references](../bench/six/README.md#reproduce-the-public-runs). The benchmark allows 1,024 outstanding samples and waits for the queue between phases, after recording foreground latency. Reports named `*-shadow.json` contain per-phase drain latency and cumulative counters.

```sh
PULSE_BENCH_REPEATS=5 node bench/six/clients.cjs graphql shadow-off
PULSE_BENCH_REPEATS=5 PULSE_BENCH_SHADOW_RATE=0.02 node bench/six/clients.cjs graphql shadow-final
```

| Phase | Sampling off | 2% sampling | Additional wait to drain |
| --- | ---: | ---: | ---: |
| Cold | 7,463 ms | 7,321 ms | 803 ms |
| Unchanged, median of five | 26 ms | 29 ms | 1,908 ms |
| Six edits | 5,686 ms | 5,703 ms | 704 ms |

The five unchanged client times were 30, 28, 26, 26 and 25 ms with sampling disabled and 30, 29, 29, 28 and 28 ms with it enabled. The shadow worker spent 10.74 seconds checking 124 of 6,424 eligible results across the seven phases. All 124 matched. All foreground reports matched the recorded Node case identities, counts and skips. The two sessions ran sequentially on one machine, so small timing differences can reflect host load. Normal clients can keep working without waiting for the background queue.
