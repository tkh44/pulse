# Running Pulse

Start `pulse serve CONFIG` with a JSON configuration. Keep one service per session. Roots are trusted checkout directories, resolved when the service starts. The client uses its current working directory as the checkout root. To change the list, stop and restart the service.

The default socket is `$XDG_RUNTIME_DIR/pulse.sock` with mode 0600. To run a separate instance, set `PULSE_SOCKET` to the same absolute socket path in both terminals. Use a directory accessible only to your account.

## Test discovery

The [quick start](../README.md#configure-your-project) uses automatic discovery. The suite scans the declared scope, matches patterns against root-relative paths and identifies jobs by their test entry. An empty selection fails. Run a single file by passing its relative path after `pulse run`.

The TypeScript parser follows literal local imports, re-exports, require calls and dynamic imports through cycles. It omits type-only imports and exports for native Node type stripping. Pulse runs discovered files with the installed version of Node. TypeScript syntax must be executable by that runtime.

The graph includes transitive file bytes, common manifests, Node version, the resolved dependency installation and directory membership. A metadata cache uses device, inode, size and nanosecond change and modification times to avoid hashing unchanged files twice. Adding or removing files can invalidate more jobs than a content-only edit.

| Suite option | Meaning |
| --- | --- |
| `scope` | Existing files or directories to consider. Include every code and fixture directory needed by the suite. |
| `patterns` | Root-relative glob patterns selecting test entries inside the scope. |
| `exclude` | Exact paths to omit during directory traversal. Only exclude irrelevant generated content. |
| `reuse` | Opt into sharing deterministic successful results. Defaults to false. |
| `isolated` | Test paths that run separately before the general queue. Identical requests can share a success within one batch when reuse is enabled. No result persists for the next batch. |
| `allowedSkips` | Exact skipped case names that are permitted in discovered tests. The default rejects skips. |
| `commands` | Named Node scripts with an `entry`, optional `args` and additional module roots in `imports`. Success follows the exit code. Standard output is included in the JSON row. |

Recognized filesystem access, indirect loaders, subprocesses and workers can widen a job to the entire scope. A literal relative import that Pulse cannot resolve in scope, an absolute path or a file URL disables reuse for the affected job. The file can still run. Check `--explain` and add missing input directories to `scope`. A reviewed `suite.extra` entry can replace that fallback with explicit additional inputs. Its key is the module path, and its value is an object with the reviewed source's `sha256` and an `inputs` array. Any change to that module disables the override.

For discovered Node tests that import third-party packages or use unreviewed indirect loaders, Pulse also observes file reads during execution. A package might read a fixture relative to the working directory even when the test never imports it. Pulse adds the observed file paths and content hashes to the key and checks them in the receiving checkout before sharing. It scans again before returning a batch, including batches made up entirely of cache hits. Clearing the cache also drops the learned paths.

The preload observes common public Node filesystem APIs and module loads. Missing paths, reads outside the snapshot and immutable installation, incomplete reports, and detected workers or child process modules prevent sharing. The trace records the number of extra inputs in `runtimeInputs` and flags unverifiable runs with `unsafeReads`. A reviewed override can supply the inputs of that module's indirect loader. Reachable explicit package imports still trigger observation.

A Node wrapper can launch a subprocess or load a compiled addon in the current process. Both can read files without calling Node’s filesystem APIs. During observation Pulse treats `process.dlopen` as an incomplete read set, including when CommonJS loads a `.node` binding directly. A tracked test can pass while remaining ineligible for reuse.

This is a content check for trusted, deterministic tests. It does not sandbox Node or cover every native call, path lookup, metadata change or read made by another process. Tests that only import built-ins and ordinary local files still rely on the declared scope and graph. Leave reuse off for tests that depend on untracked state.

The graph cannot infer all custom loaders, aliases, dynamically constructed paths, network calls or environmental inputs. Transient changes reversed between snapshots can escape detection. Use `--fresh` for state-sensitive validation. Only share results between trusted checkouts with matching immutable dependencies.

## Understanding a rerun

`pulse run --explain` prints the reason and origin below each job. The same fields appear as `reason` and `source` in `--json` rows. The dashboard shows reasons for executed jobs and accepts changed paths in its filter.

Pulse compares each checkout with its previous scan. When inputs change, the reason lists up to five relative paths. A dependency change identifies files in the job's graph. A full-scope change may be unrelated to the job because the loader or filesystem access required a conservative fallback. A scope or manifest change can affect module resolution for the entire checkout. Jobs outside the preceding selection can appear as first scans. A matching pass always reports its reuse and origin.

Pulse checks metadata and hashes changed inputs before and after execution. When directory membership, manifests and installation match, a job whose inputs have identical digests can keep its previous graph. `pulse clear` drops these plans along with saved passes.

## Shadow validation

Set `suite.reuse` to `true` and add a top-level `shadow` object. Omit the object to turn background validation off.

```json
{
  "shadow": { "rate": 0.02, "maxPending": 64, "seed": 2026 }
}
```

Each eligible reused verdict has probability `rate` of being sampled, greater than zero and at most one. The default seed is 2026. A fixed seed repeats sampling decisions for the same sequence of requests and batch boundaries. Order can change with concurrent clients. The queue accepts 1 to 1,024 outstanding samples, including the running one, with a default of 32. When space is limited, Pulse shuffles candidates from the current batch before admitting them.

### What gets checked

Pulse samples cached and shared passes from discovered `node:test` files, including successes shared in the same batch. It excludes isolated files, named tasks, bundles and commands. It runs one sample at a time. An incoming validation interrupts the background process and requeues its sample. Use this feature only with trusted, repeatable tests. A killed test can leave files or subprocesses behind. Under continuous load, samples may be delayed indefinitely.

The service compares test counts, hierarchical case names including duplicates, skip counts and skipped names against a digest of the served pass. It ignores case order and timing. The comparison cannot detect changes in behavior that preserve those observations. The verifier uses a separate graph and a new Node process, but shares the foreground parser and configuration.

- **Matched** means the test passed with the same identities and skips.
- **Mismatched** means the fresh run failed validation or the identities differed. Pulse warns on the service console and subsequent runs, then quarantines the test by relative name for all roots. Every later request for that file executes it independently.
- **Inconclusive** covers input changes detected before or after the check, missing checkouts, interruptions by the operating system and timeouts. Inputs that change and revert between scans may escape detection.
- **Dropped** includes queue overflow, an already outstanding sample for the same checkout and key, and queued samples removed by quarantine.

### Reading the result

`pulse shadow` returns a session snapshot without draining the queue. `pulse shadow --wait` polls until the queue drains or the ten-minute polling deadline passes. New requests can add work. Use `--json` to inspect `shadow` in either report. Status and normal runs also include the counters. `backgroundMs` accumulates wall time spent scanning and executing samples, including preempted attempts. It excludes idle queue time.

| Exit | Meaning for `pulse shadow --wait` |
| --- | --- |
| 0 | All sampled checks completed and agreed. Check `matched` because a session with no samples also returns 0. |
| 1 | A mismatch occurred. Inspect `lastMismatch` and `quarantined`. |
| 2 | Disabled, incomplete, dropped, timed out or unavailable. |

Run the affected file with `--fresh` in each checkout and check for undeclared inputs or nondeterminism. Fix the cause before using `pulse clear`, which cancels outstanding samples and clears the session cache, counters and quarantine. Restart the daemon to pick up configuration changes. Shutdown cancels remaining work. Trace files include local paths and keys and should stay private.

## Named tasks

You can configure individual tasks for CommonJS tests and single-output ESM bundles. A configuration can include both a suite and named tasks. Use distinct names.

```json
{
  "roots": ["/work/main", "/work/topic"],
  "modulesFrom": "/work/main",
  "slots": 6,
  "maxWorkers": 12,
  "tasks": {
    "parser": {
      "kind": "test",
      "entry": "test/parser.test.cjs",
      "inputs": ["src", "test/fixtures"],
      "reuse": true,
      "warm": true
    },
    "app": {
      "kind": "bundle",
      "entry": "src/main.js",
      "inputs": ["src"],
      "reuse": true
    }
  }
}
```

* List every relevant file or directory in inputs. Paths are root-relative. The entry is always included. Exact exclusions use `exclude`. Set `ignoreTestFiles` only when other `.test.cjs` entries are independent. Symlinks inside declared source inputs are rejected. Optional `defaults` selects task names for a bare run. Bundles accept esbuild `define` values and a `base64` map of symbols to declared files.
* Both `reuse` and `warm` default off. Enable reuse only for deterministic, path-independent jobs. The service hashes file paths and bytes, task options, common project manifests, Node version and the resolved dependency install identity before and after each run. It checks observed CommonJS modules and esbuild inputs, but cannot discover arbitrary reads, system state, time, network, environment, native or dynamic dependencies. Transient changes reversed between snapshots can escape detection.
* For named tasks only, optional `modulesFrom` supplies esbuild and CommonJS dependency lookup when a checkout lacks node_modules and its package manifest and lockfiles match the donor. Separate installs have separate identities. Keep dependencies and the service environment fixed. Restart after changing either. Native ESM package resolution may require an actual installation.
* Warm tests reload their entry and retain dependencies, process state and globals. Only opt in for repeatable tests. Workers expire on a dependency change, failure, timeout, eviction or after 64 runs. The default timeout for named tests is 30 seconds. Native discovery and commands default to 120 seconds. Set `timeoutMs` to override these defaults. Use `--fresh` for state-sensitive checks.
* Up to six normal requests from different roots can share a batch when they arrive during planning. Duplicate jobs use a successful result once. On failure the peer executes independently. Later arrivals queue. Forced runs are separate. A detected input change during validation discards the batch.
* Only run trusted code. The session executes code with your permissions. It retains up to 2,048 successful results and up to 128 bundle versions. Artifact paths are temporary and can disappear on eviction, clear or stop.

## Dashboard and traces

Use a top-level `monitor` block to enable the read-only server on 127.0.0.1. To replay a previous trace alongside live work, set `monitor.replay` to the path of an existing NDJSON file. Use a different file for the current session.

```json
{
  "monitor": { "port": 4788, "replay": "previous.ndjson" },
  "trace": "current.ndjson"
}
```

The dashboard keeps the last 16 batches. Each timeline row shows a concurrent job slot. The trace appends scan, plan, schedule, start, end, complete and error events. Rotate logs between sessions. The loopback dashboard has no authentication. Leave it disabled on machines where other local users should not see project and job names.

## Client results

| Exit | Meaning |
| ---: | --- |
| 0 | All selected tasks passed. Inspect the mode of each row to distinguish execution and reuse. |
| 1 | A task failed. Check its detail field. |
| 2 | Invalid configuration, service problem or unstable inputs. Retry if files changed during a run. |

Use `pulse run --json` for automation. The top-level `clients` field counts requests in the batch. The source field identifies the checkout that produced the result. Artifact paths are temporary and can disappear on eviction, clear or stop. The service inherits its environment at startup.
