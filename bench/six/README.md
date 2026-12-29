# Six simultaneous worktrees

The chart shows the original release. Current builds rerun more jobs when inputs cannot be verified. See [runtime input tracking](../../docs/testing.md#runtime-input-tracking) for newer figures.

![Time for all six clients to finish, grouped by project and scenario](comparison.svg)

[Original measurements](results.json) · [Independent rerun of the public workloads](verification.json) · [Chart generator](chart.cjs)

## What was measured

Six independent CLI processes requested validation from six Git worktrees on one Linux machine with an AMD Ryzen 9 9950X3D and Node 26.15.1. Each checkout used the same dependency installation. These are controlled workloads simulating agent requests. No language model time is included.

Each project started at the revision below. A different source module in each worktree received a unique module-load marker. The [project definitions](projects.cjs) list the exact paths. Each scenario measures the time until **all six clients finish**.

- **First run** starts with an empty result cache and six different source trees.
- **Unchanged** repeats the same request without modifying the trees. The comparison uses the original Node baseline.
- **Six edits** changes each marker’s value and requests another complete validation. The comparison uses an independent Node run with the same modified files.

Each independent Node client used four file slots. Pulse shared a budget of 24 slots across all six clients. Pulse ran each discovered test entry in a fresh process with the Node TAP reporter. Elapsed time excludes dependency installation, worktree preparation, daemon startup and comparison of the reports. The dashboard measures activity inside the service. Its timer excludes client overhead.

## Selections and checks

| Project and revision | Selection per worktree | Files | Cases |
| --- | --- | ---: | ---: |
| [GraphQL.js](https://github.com/graphql/graphql-js/tree/c26e00088bdc4d048566da6d7015e985d0817ffc) | `src/**/__tests__/**/*-test.ts` | 178 | 3,539 |
| [Commander.js](https://github.com/tj/commander.js/tree/6d7d1143f1a681dae2116f216cf255212a6208f8) | Top-level `*.test.js`, `*.test.cjs` and `*.test.mjs` under `tests` | 109 | 1,430 |
| [fast-json-stringify](https://github.com/fastify/fast-json-stringify/tree/8ad2b5f6f4ef8f6aa6c154b58936b15f573bd93f) | `test/**/*.test.js` | 75 | 856 |
| Private simulation suite | Node tests, a deterministic simulation audit and two esbuild bundles | 160 | 1,081 |

The [verifier](check.cjs) compares the selected files, nested case names including duplicates, totals and skipped names against fresh Node runs. All public cases passed without skips. Type checks, lint, coverage, packaging, integration commands and fuzzing are outside these measurements.

The private suite includes 10 optional browser fixture skips per tree. We checked the two bundle hashes and the audit’s deterministic fields across worktrees. The reference ran the simulation audit after the tests while Pulse could overlap independent jobs. The gain includes scheduling as well as reuse. One preliminary Pulse run and two independent clients exceeded a 2 ms timing threshold under load. We excluded those failed runs and reran the edited reference in full with the timing check first. Pulse runs the two timing-sensitive tasks separately in every batch. Only aggregate measurements are published for this workload.

## Interpreting the numbers

These are individual observations. The rerun reproduced every public test signature and job count. Small timing differences can vary between runs. The largest savings came from skipping repeated deterministic work. In the Commander.js source-edit trial, every checkout invalidated every file. Pulse paid the cost of planning and executed all 654 jobs.

## Reproduce the public runs

Build Pulse from the [main instructions](../../README.md#try-the-demo). Prepare a trusted local checkout of each project at the linked revision with its dependencies installed. Run the following from the Pulse repository. The helper creates disposable Git worktrees under `local/six`, links the supplied dependency directory and edits files only in those worktrees. Run preparation once.

```sh
node bench/six/projects.cjs graphql /path/to/graphql-js
node bench/six/projects.cjs commander /path/to/commander.js
node bench/six/projects.cjs stringify /path/to/fast-json-stringify
```

```sh
for id in graphql commander stringify; do
  node bench/six/baseline.cjs "$id" 1 || exit 1
  node bench/six/clients.cjs "$id" 2 || exit 1
  node bench/six/baseline.cjs "$id" edit || exit 1
done
node bench/six/check.cjs 2
```

The verifier writes `local/six/verified.json`. Per-client reports and raw traces remain in `local/six/<project>/pulse-2/`. Keep these local because they can contain full workstation paths.
