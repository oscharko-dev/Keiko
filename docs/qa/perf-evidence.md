# Performance evidence — producer runbook (ADR-0139)

The committed performance evidence documents live in `docs/release/`:

| Document                                 | Content                                                               | Judged by (release stage, nightly)           |
| ---------------------------------------- | --------------------------------------------------------------------- | -------------------------------------------- |
| `1209-perf-evidence.json`                | Immutable D12 baseline/candidate paired performance comparison        | `npm run check:perf-evidence:editor`         |
| `1209-bundle-evidence.json`              | Editor release bundle measurement (B1/B2/B3) of the production export | `npm run check:editor-release-evidence`      |
| `1580-workspace-perf-evidence.json`      | Workspace browser-performance measurement                             | `npm run check:perf-evidence:workspace`      |
| `2952-coding-runtime-calibration.json`   | Frozen native coding-runtime reference samples and provenance         | `npm run check:perf-evidence:coding-runtime` |
| `2952-coding-runtime-perf-evidence.json` | Native coding-runtime candidate measurements                          | `npm run check:perf-evidence:coding-runtime` |
| `3415-tool-catalog-calibration.json`     | Tool-catalog reference samples and pair provenance                    | `npm run check:tool-catalog-performance`     |
| `3415-tool-catalog-perf-evidence.json`   | Tool-catalog candidate compiler and lookup measurements               | `npm run check:tool-catalog-performance`     |

## When evidence must be regenerated

Never on an ordinary pull request (ADR-0139 D10, amended by #4808). Committed evidence is judged after
integration: `prepack` runs the integrity and toolchain checks for every target
(`check:perf-evidence:editor`, `check:perf-evidence:workspace`,
`check:perf-evidence:coding-runtime`, `check:tool-catalog-performance`) when the release tarball is
staged and blocks the release on drift, and `nightly-perf-evidence` reports drift first. The
release-cut pull request (the one that changes the root package version) runs the same checks and
fails on them before the tag. A change to the approved OpenCode entry or the runtime package
pins must pass the coding performance gate on that pull request. The evidence must name the
selected upstream version and bind the current harness, source and lockfile. An unreadable
comparison blocks approval. Other pull requests receive a warning for drift
(`scripts/check-release-pr-evidence.mjs`, ADR-0139 amendment 2026-12-18). The integrity check validates
canonical structure, budgets, stamps, the pinned-baseline anchor, and the measurement-toolchain
digest, and deliberately does **not** require the recorded source tree, lockfile, or working tree to
match HEAD. Per-PR performance protection comes from the deterministic bundle gates
(`check:editor-release-evidence`, `check:editor-bundle-size`), which rebuild the shipped editor on
every pull request.

You owe a regeneration before the next release only when your change edits the **measurement toolchain itself**
(the scripts listed in `scripts/d12-measurement-toolchain.mjs`) — changing the ruler requires
re-measuring with it. The gate that judges the evidence (`scripts/perf-evidence-gate.mjs`, behind
`check:perf-evidence*`) is deliberately **not** a digest member: the ruler lives in
`check-perf-evidence.mjs`, the judge imports it, and editing the judge — a log sink, an exit code,
a usage string — costs no re-measurement. That separation exists because the opposite was measured:
three gate-only edits in one day each invalidated a 35-minute measurement they could not have
influenced. The regeneration wrapper validates its own output with the full
source-freshness contract (`--enforce-source-freshness`), which additionally requires exact
source-tree equality, the current lockfile, and a clean subject working tree.

The scheduled workflow `nightly-perf-evidence` asks that same deterministic question against `dev`
every night. It does not re-measure and does not open a bot pull request: only the reference
environment below can produce comparable numbers, so drift detection is automatic and repair is a
deliberate local run (ADR-0156 D6).

It files a tracking issue only for drift a re-measurement repairs for good — a moved measurement
toolchain, an unsound document, a broken pinned anchor, a missing stamp, a dirty subject tree, a
budget overrun (ADR-0162). It does **not** fail for the measured subject having moved on: that is
what every merge into `packages/keiko-editor/`, `packages/keiko-ui/`, `packages/keiko-contracts/`,
`packages/keiko-server/src/editor/`, `src/` or the root lockfile does, and the next such merge
undoes any repair. That finding is reported in the run's job summary instead, where it says how far
the committed numbers have travelled from the product without pretending anyone owes work for it.

### Editor release bundle evidence (B1/B2/B3)

`1209-bundle-evidence.json` describes the actual packaged static export. Its freshness check is
separate from the immutable D12 performance record above: changed assets or asset inventory may
require a new bundle record even when the measurement toolchain and editor byte budgets are unchanged.

Use Linux and the Node version pinned by the required UI job in `.github/workflows/ci.yml`. The
existing [local-gates image](local-gates.md) supplies that environment. Keep Linux dependencies and
build outputs isolated from a macOS checkout; when another qualification is using its `dist`, build
an independent source snapshot that also includes the intended uncommitted changes. The snapshot
must use the same lockfile, source files and canonical build scripts. Never copy host `node_modules`
into the container. A local deterministic bundle check is valid evidence here; it is not a D12
wall-clock performance measurement.

From that isolated Linux source tree:

```bash
npm ci --ignore-scripts --no-audit --no-fund
npm run build
npm run prepare:bin
npm run build:ui
npm run check:editor-release-evidence
```

A mismatch reported on macOS or Windows proves nothing about the committed record, because CI
compares the Linux build: confirm it on Linux first. If the fresh export differs there, inspect the
reported discrepancy and run the canonical producer against that same actual export, then rerun the
unchanged gate:

```bash
node scripts/editor-release-evidence.mjs --json
npm run check:editor-release-evidence
npx vitest run scripts/__tests__/editor-release-evidence.test.mjs scripts/__tests__/editor-bundle-size.test.mjs
```

Only copy back the generated JSON after the budgets and validation pass and the measured source
inputs still match the intended change. Review its diff; do not substitute a macOS fingerprint,
hand-edit hashes or raise budgets to obtain a pass. No D12 baseline/candidate record is regenerated
by this procedure.

### Workspace browser-performance evidence

The workspace measurement has its own toolchain digest, defined by
`scripts/workspace-performance-measurement-toolchain.mjs`. A change to any listed member requires
a fresh workspace measurement; a mismatched digest is always rejected so an evidence document cannot
be re-stamped without running the producer.

**Its reference environment is Linux**, and that is evidenced rather than asserted: `ci.yml`
refreshes this document on every `push` to `dev` (`ubuntu-latest`) and only _validates_ its freshness
on a pull request. A pull request that moves the workspace ruler must therefore bring a
Linux-produced document with it; nothing else makes `check:perf-evidence:workspace` green.

Unlike the editor D12 document, this one records no per-machine provenance and its budgets carry
wide headroom — it is a browser-performance regression detector, not an absolute instrument
calibrated to one machine class. That is why `ubuntu-latest` and the pinned `arm64` container are
both acceptable producers, and why a macOS host is not: the harness serves the packaged CLI through
Chromium, which is what CI exercises.

One command, from any host with Docker. It provisions the self-contained clone, runs the pinned
container, and copies the document back:

```bash
npm run perf:evidence:regen:workspace
```

Equivalent when you are already on Linux with the dependencies installed:

```bash
rm -f docs/release/1580-workspace-perf-evidence.json
npm run test:e2e:workspace-perf
```

Deleting first is part of the contract, not tidiness: the gate rejects a stale extra project entry,
so a re-measurement must not be able to silently narrow the committed run set.

The committed document has an exact, intentionally Chromium-only run set: `chromium` and
`chromium-mixed-windows`. The first is the representative workspace journey and the second proves
the heavy-widget fixture. `webkit` remains a local cross-browser functional aid, but is deliberately
not committed as timing evidence: its headless renderer does not produce comparable frame-gap or
write-coalescing measurements, and CI installs and runs Chromium only. The gate rejects both a
missing required run and an additional stale project entry, so deleting the prior document before
the Chromium producer cannot silently narrow the evidence contract.

Commit the resulting document as the final change that moves the workspace measurement ruler.

## Tool-catalog compiler evidence (#3415)

This target measures the shipped tool-catalog producer through its built package. It covers the
legacy native profile, the shipped OpenCode V2 managed profile (including closed-object schema
projection), and a 300-tool synthetic profile, the largest stable fixture below the
producer's 262,144-byte catalog bound. A separate 320-tool fixture must be rejected with
`input-bound`. Each case retains two warmups and then thirty samples. Lookup work is bounded by
6,000 comparisons per sample, so the release-stage gate proves complete work without using a
host-dependent timeout as a performance threshold.

The initial committed ceiling uses the same percentile and derivation policy as the native
coding-runtime target: nearest-rank p95 with a ceiling no wider than the calibration maximum plus
its full observed range. The budget then freezes those reviewed values as explicit non-widening
ceilings. A ruler recalibration rebinds the calibration digest but carries every prior maximum
forward unchanged; it cannot widen or opportunistically tighten a threshold from one noisy run.
The candidate binds the measured tool-catalog source tree and lockfile; both documents bind the
measurement ruler and reference environment. A routine source or lockfile update therefore writes
a new candidate against the frozen calibration and budget in the original container procedure;
the portable procedure below replaces both measurements while preserving the budget. Neither moves
the threshold.
`npm run check:tool-catalog-performance` runs a fresh deterministic work check on every invocation,
then evaluates the committed reference evidence. Fresh local or CI wall-clock values are reported
for diagnosis and are never compared with the reference threshold.

There are two explicit reference procedures. The original reference environment is the pinned
Linux arm64 Node image below with at least 14 logical cores.
The repository command creates a self-contained clone at the exact source revision, installs and
builds inside the container, supplies the image identity to the producer, validates the candidate,
and copies only the candidate document back. It refuses a dirty working tree because a clean clone
could not reproduce that subject.

```bash
npm run perf:evidence:regen:tool-catalog
```

For a machine without that original environment, or to refresh an existing portable pair, use:

```bash
npm run perf:evidence:regen:tool-catalog:portable -- --baseline origin/dev
```

Start from an installed checkout with `npm run build:packages` completed so the producer's workspace
imports exist. Commit the implementation first and fetch the intended baseline before this command.
It requires a clean checkout, a baseline that is an ancestor of HEAD, Node 26.13.1, npm 11.20.0,
and a dedicated Linux, macOS or Windows x64/arm64 host with at least 14 logical cores. It archives
the baseline into a separate directory, installs both lockfiles with `npm ci --ignore-scripts`,
and builds both package trees. Two fresh Node processes then measure the baseline and candidate
with the candidate's identical measurement ruler. Do not run other builds or benchmarks concurrently.

Schema 2 (`functional-performance-paired-host`) records both commit IDs, the previous calibration
and budget digests, and matching host fingerprints: OS release, CPU model digest, core count,
memory, Node version and Node binary digest. It replaces calibration and candidate together and
carries all six numeric maxima and ceilings forward exactly. Both runs must pass those limits;
there is no host-speed multiplier or automatic threshold recalibration. Case identities and the
complete sampling procedure must match, and source, ruler or host changes during the run abort it.
The old single-candidate writer refuses a portable calibration. A portable refresh always measures
both revisions again; it cannot attach new samples to a previous host's measurements.

A schema 2 calibration has no single-candidate rebind writer. When a reviewed producer change
intentionally moves a case identity (catalog revision or projection digest) without changing the
ruler, the lockfile, the case inventory or any tool count, pass the first commit that carries the
new identity as `--baseline`. The pair then calibrates and measures the new producer on one host and
carries all six maxima and ceilings forward exactly, which is the schema 1 rebind's semantics.
State the reason and the unchanged ruler, lockfile and tool counts in the pull request.

Review and commit all three generated documents. Their commit IDs identify the measured source
commits before the evidence-only commit; the documents themselves are outside the subject digest.
The retained baseline directory allows inspection. This procedure applies only to the tool-catalog
target and does not change the editor D12 or coding-runtime reference environments.
If either run exceeds a budget, both completed measurements are retained as `failed-pair.json`
in the scratch directory for diagnosis. The command fails and leaves governed evidence untouched;
inspect host load and the measured values before deciding whether another run is justified.

The V2 case is added with the explicit one-time extension mode:

```bash
npm run perf:evidence:regen:tool-catalog -- --extend-managed-runtime
```

This mode accepts only the previous two-case inventory and the same reference environment and
case identities. It derives the new managed-case ceiling from fresh calibration samples, preserves
both previous numeric maxima and ceilings exactly, and records an independent candidate run.
The normal gate requires all three cases; it cannot accept evidence that omits the managed path.

When a reviewed producer-only change intentionally changes the catalog revision or projection
digest without changing the measurement ruler, reference environment, case inventory, or tool
counts, use the explicit case-identity rebind mode:

```bash
npm run perf:evidence:regen:tool-catalog -- --rebind-case-identity
```

The rebind refuses ruler, environment, and tool-count drift. It writes a fresh calibration and an
independent candidate while carrying every existing numeric maximum and ceiling forward exactly.
It also refuses a no-op rebind so routine changes continue to use candidate measurement mode.

If and only if the measurement ruler itself intentionally changes, use the explicit recalibration
mode in the reviewed change:

```bash
npm run perf:evidence:regen:tool-catalog -- --recalibrate
```

Recalibration refuses a different reference environment or case identity and carries every
existing numeric ceiling forward unchanged. Tightening a reviewed ceiling requires a separate,
explicit budget change with representative evidence; one unusually fast recalibration run cannot
silently convert measurement noise into a stricter release gate. Initial calibration is a separate
`--calibrate` operation and refuses to overwrite existing calibration or budget files.

This is functional compiler and lookup performance evidence. It does not qualify provider latency,
live-model behavior, or production customer workloads.

## How to regenerate (one command)

```bash
npm run perf:evidence:regen:container
```

Run it whenever you decide to — it starts immediately. It provisions the self-contained clone,
runs the pinned container against it, and copies both documents back for you to review and commit.
Give it a machine that is yours for the duration (see **Single occupancy** below); a busy host does
not produce a slower number, it produces a broken run.

On Linux you can also drive the producer directly, without the container:

```bash
npm run perf:evidence:regen
```

On Linux this provisions two clean checkouts (pinned baseline
`18750d079e2a61c7d7044f3f6ec977a104b9884f`, candidate = your HEAD), runs the official D12 producer
(warm-ups, six alternating Common runs, three cap runs, at full sample depth via
`KEIKO_D12_FULL_SAMPLE_DEPTH=1`), refreshes the bundle
evidence from a fresh production build, validates everything with the independent checker, and
copies both documents back — review and commit them as your final commit (the documents are not
subject paths, so committing them does not invalidate what they bind).

On macOS/Windows the command fails closed and prints the pinned container invocation
(`node:26.13.1-bookworm`, `--privileged` for Bubblewrap, Playwright Chromium). A bind mount
installs Linux binaries into the mounted repo's `node_modules` — irrelevant with the recommended
throwaway clone below; only after mounting your working checkout directly re-run `npm install`.

**Container prerequisites (hard-won, all real):**

- **Full, non-worktree checkout.** In a git worktree, `$PWD/.git` is a file pointing at the main
  repository and the container cannot resolve it. Make a self-contained clone first —
  `git clone --no-local . <dest>` — and mount that alone. The wrapper fetches the exact pinned
  baseline commit when needed; it may be a squash-only foreign commit, so Git ancestry is not the
  trust anchor. Commit identity, clean checkouts, source-tree digests, lockfile digests, and the
  independent evidence checker are. Name the clone directory `*.noindex` so Spotlight does not
  index-storm the host during the run.
- **Single occupancy.** Measurement is exclusive: before starting, check
  `docker ps` for any other `node:26*` measurement container (other agents measure too) and do
  not run builds/tests/gates on the host for the duration. A budget verdict measured on a loaded
  host is an environment verdict, not a product regression — fix the load, not the code. Since
  ADR-0156 D5 the run still completes and writes its document, so you can read the numbers and
  decide; before that, an overrun destroyed the evidence that would have shown it.
- **VM sizing (macOS Docker Desktop, original container procedure).** The default VM allocation
  (~8 GiB) is marginal for the cap budgets. Against a schema 1 tool-catalog calibration, the
  container writer modes (`--rebind-case-identity`, `--recalibrate`, `--extend-managed-runtime`,
  `--write-measurement`) require exactly its recorded environment. The historical calibration
  before #4050 recorded 16 logical cores and `totalMemoryBytes` 67302940672 (a 64 GiB VM).
  A schema 2 calibration instead requires the complete portable pair procedure described above.
  Configure the VM at 64 GiB / 16 CPUs
  (`~/Library/Group Containers/group.com.docker/settings-store.json`: `MemoryMiB`, `Cpus`) and
  verify it before a rebind; an 8 GiB VM fails with
  `catalog case-identity rebind reference environment differs`:

  ```bash
  docker run --rm --platform linux/arm64 <pinned node image> node -e 'const o=require("os");console.log(o.totalmem(),o.cpus().length)'
  ```

**Reference environment.** These budgets are absolute numbers, calibrated on the pinned container as
run on a developer machine: `platform: linux`, `architecture: arm64`, >=14 logical cores. Every
committed editor evidence document records exactly that, and each one carries its own provenance so
the claim is checkable rather than folklore. A hosted GitHub runner is x86_64 with 4 logical cores;
the same stopped-projection scenario measures 250-257 ms there against a 200 ms budget. That gap is a
machine class, not a regression — across two weeks and eighteen documents, including the M11 merge,
the reference environment measured 122.8-142.2 ms. Nothing needs to assert the environment: a
document measured on an under-provisioned machine fails its own budget check, so the requirement is
self-enforcing. Changing the reference class is
[#2587](https://github.com/oscharko-dev/Keiko/issues/2587).

**Scheduled lane.** `nightly-perf-evidence` detects drift; it does not measure (ADR-0156 D6). It runs
the deterministic freshness contract — digests, plus every budget re-derived from the committed
samples — and files a tracking issue naming this command when the committed evidence stops holding
on `dev`. It used to run the full producer on a hosted runner, which failed 12 of 12 times and
published nothing. Repair is yours to run here.

To ask the same question locally, exactly as that lane asks it:

```bash
npm run check:perf-evidence:editor -- --enforce-source-freshness --report-subject-drift
```

Drop `--report-subject-drift` to get the regeneration wrapper's stricter reading, where the measured
subject having moved on is fatal too — which is what you want right after producing evidence, and
misleading anywhere else.

## Invariants

The editor invariants in this section retain their existing ruler. The coding-runtime target's
distinct native procedure follows below.

- Baseline and candidate each bind their own commit-exact `package-lock.json` digest; the producer
  provisions both checkouts with `npm ci --ignore-scripts` under a deterministic environment
  allowlist. A dependency change is therefore measured as part of the candidate instead of making
  evidence generation impossible or silently substituting dependency state.
- The pinned baseline is exact by commit and digest, not by being an ancestor of the candidate.
  This keeps the same reference usable after squash-only integrations while still refusing a dirty
  checkout or a document whose baseline digest no longer matches the pinned commit.
- Budgets are enforced in exactly one place: `scripts/perf-evidence-gate.mjs` (`npm run check:perf-evidence`), reading the committed
  document on every pull request (ADR-0156 D1/D5). Measurement lanes — this one and the scheduled
  workflow — measure and record; they never abort on a budget verdict, because the document that
  would report the regression must survive it. A failure that says the measurement cannot be
  trusted still aborts the producer, and a defect never rides along with a verdict.
- Never hand-edit the documents: schemas are exact-key closed, canonical-byte checked, and every
  aggregate is independently recomputed from the raw samples.

## Native coding-runtime evidence (#2952)

This target covers the coding-runtime portion of #2952. Atlassian sync and connector-window
performance require their own target and calibration; these numbers do not qualify that surface.

The producer reuses the existing canonical artifact bytes, nearest-rank percentile calculation,
byte-framed measurement digest, governed host-executable lookup and diff-owned freshness policy.
It discovers the approved OpenCode payload through the production dev lane, creates a real local
Git repository and managed task workspace for each sample, pairs through the real launcher
attestation, and exercises the mounted BFF. The only substituted execution is a deterministic model
response: 64 chunks of 32 ASCII characters, one gateway call, no tool requests. The exact 2,048
characters must arrive in the protected activity channel. No prompts, responses, paths, endpoints,
bearers, raw CPU model names or customer content are written to the evidence.

| Metric                | Start                       | End                                          | What it proves                                                                                        |
| --------------------- | --------------------------- | -------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `coldStartMs`         | Authenticated run POST      | Parsed running snapshot                      | Fresh sidecar process, production admission and native readiness handshake, initial turn accepted     |
| `readinessMs`         | Readiness GET               | Parsed available projection                  | Preflight route with its honest functional evidence class                                             |
| `sseFirstByteMs`      | Runtime event-stream GET    | First nonempty SSE data frame                | Mounted stream's time to first data, including initial state replay; not model-token latency          |
| `boundedThroughputMs` | First fixture gateway delta | Observed successful native terminal snapshot | Completion of a fixed 2,048-character streamed workload; exact delivered output is checked separately |

Terminal observation polls every 5 ms and therefore includes that bounded sampling quantization.
For interpretation, throughput in characters/second is `2048 * 1000 / boundedThroughputMs`; the
judge uses duration of the fixed workload so all four ceilings share the same direction. The
60-second operational deadline is a deadlock/invalid-measurement bound, not the performance budget.
Two warmups are discarded, followed by three contiguous groups of ten retained samples. Each has
fresh runtime state and a new sidecar; the BFF module process remains warm and OS caches are not
flushed. Neither retries nor outlier deletion are permitted.

The reference is native **macOS arm64**, with exact comparability to the committed calibration's
environment: kernel release, core count, memory, hashed CPU model, Node/npm/Git versions, approved
runtime version, executable digest and secure-read helper digest. There is no claim that this
developer machine is a named CI worker. Linux editor timings and hosted runner results are
incompatible and must not be substituted, even if they are faster. As with the D12 reference,
reserve the host for one measurement: stop other benchmark containers and wait for builds, tests,
coverage and analyzers to finish before starting. Keep that quiet window through both runs.

An approved OpenCode upgrade changes the measured payload itself. For that explicit migration,
`npm run perf:evidence:coding-runtime -- --recalibrate-runtime` permits only the runtime version
and payload digest to differ from the previous calibration. The host, toolchain and secure-read
helper must still match exactly, and both runtime fields must change. Production discovery still
verifies the approved payload during every sample. This mode uses the same shrink-only budget
ratchet as `--recalibrate`; it cannot widen a previously reviewed ceiling. Follow it with a
separate ordinary candidate measurement and the full freshness check. Ordinary recalibration
continues to reject runtime changes.

From a clean checkout on that reference:

```sh
npm ci
npm run build:packages
npm run dev:coding-runtime:stage
npm run perf:evidence:coding-runtime
npm run check:perf-evidence:coding-runtime -- --enforce-source-freshness
```

Use the pinned official Node 26.13.1/npm 11.20.0 installation. Staging uses the existing approved-payload
downloader/verifier and builds the secure-read helper; production discovery checks their integrity
again for the measurement. The producer compiles the existing test-only production-composition
support before collecting samples. Source, ruler and environment stamps must remain equal before
and after sampling. Dirty measured files or ruler inputs refuse generation, including new untracked
production files; unrelated documentation changes do not invalidate the subject.

Initial calibration is a separate operation:

```sh
npm run perf:evidence:coding-runtime -- --calibrate
npm run perf:evidence:coding-runtime
npm run check:perf-evidence:coding-runtime -- --enforce-source-freshness
```

`--calibrate` refuses to overwrite an existing calibration or budget. It writes
`docs/release/2952-coding-runtime-calibration.json` and
`scripts/coding-runtime-performance-budget.json`. For each metric, the reviewed policy is
`maximumP95Ms = observed maximum + (observed maximum - observed minimum)` across the thirty samples.
This empirical regression allowance is derived before seeing candidate results. It is not an SLO
or a statistical confidence interval. The budget anchors the calibration's whole-document digest;
the judge independently re-derives both percentiles and ceilings. Calibration and candidate must
also carry the same ruler digest: a changed measurement definition requires an explicitly reviewed
calibration run, not just a candidate measured against incompatible old thresholds. Ordinary
generation only writes `docs/release/2952-coding-runtime-perf-evidence.json`.

When a reviewed ruler change makes the frozen calibration incomparable, use the explicit
non-widening path in the same quiet machine window, followed by an independent candidate run:

```sh
npm run perf:evidence:coding-runtime -- --recalibrate
npm run perf:evidence:coding-runtime
npm run check:perf-evidence:coding-runtime -- --enforce-source-freshness
```

The 2026-11-15 owner decision retires Node 24. For that exact toolchain migration,
`--recalibrate-toolchain` accepts only the newly governed Node/npm pair while requiring every other
recorded host, Git, OpenCode payload and helper identity to match the previous calibration. It uses
the same non-widening budget ratchet as ordinary recalibration. Then record an independent candidate
measurement. The tool-catalog paired producer validates historical documents with the baseline
revision's checker and measures both revisions under Node 26 with the candidate's ruler; its six
ceilings remain unchanged. D12 and workspace measurements use the Node 26 reference container.

`--recalibrate` requires the exact existing reference environment and a valid existing calibration
and budget. It derives ceilings from the new samples but writes the minimum of each new ceiling and
its previously reviewed value, so recalibration can only preserve or tighten a budget. A wider
ceiling is rejected by the judge even when its calibration digest is valid. Use this operation only
for an explicitly reviewed ruler change; never recalibrate simply to erase a regression or change
the reference class.

When the reference environment itself no longer exists — the reference Mac's operating system was
upgraded, so `--recalibrate`, which demands the exact previous environment, can no longer run — the
reference is re-established, never improvised. It is an owner decision recorded here, dated, with
the old and new ceilings side by side so a regression cannot hide in the move, in the same pull
request as the new evidence:

1. Record the decision and the reason the previous environment is gone (below).
2. From a clean checkout at the head under review, with the pinned Node/npm installation: delete
   `docs/release/2952-coding-runtime-calibration.json`, `scripts/coding-runtime-performance-budget.json`
   and `docs/release/2952-coding-runtime-perf-evidence.json` (the one sanctioned removal), then run
   `npm ci`, `npm run build:packages`, `npm run dev:coding-runtime:stage`,
   `npm run perf:evidence:coding-runtime -- --calibrate`, an independent
   `npm run perf:evidence:coding-runtime`, and
   `npm run check:perf-evidence:coding-runtime -- --enforce-source-freshness`, in one quiet window.
3. Compare every new ceiling with the old one in the table below. A ceiling that rose is explained
   (environment, not code) or the change under review is profiled before the move is accepted.

**A ceiling that only the host moved (owner decision, 2026-12-18, #4852).** When a ceiling fails
while the code is not slower, a paired baseline settles the change without a separate owner
decision; it falls under the owner's standing release mandate. The baseline must hold all of this:

1. The previous release and the head under review are measured alternately, at least three times
   each, on the same host, in the same session, with the same measuring functions.
2. The host is quiet before and during the runs: no model loaded, no virtual machine or container
   doing work, no benchmark queue.
3. At least one run of the previous release itself exceeds the old ceiling.
4. The head's median is within 2 % of the previous release's, and the mean of the head's p95 values
   is not above the mean of the previous release's p95 values. Equal medians alone do not settle it:
   a worse tail is a regression.

The new ceiling is the highest p95 of all paired runs, rounded up to the next 100 ms, and never above
the fresh calibration ceiling. After the shrink-only `--recalibrate`, only that metric's value in
`maximumP95Ms` of `scripts/coding-runtime-performance-budget.json` changes; the judge reads that file.
The pull request records the old and new ceilings, the measured p95, both paired series and the host
state in a dated entry below, like the other entries. Every other ceiling stays unchanged, and a head
that fails these conditions is a regression to profile, never a ceiling to move.

**Reference re-established, 2026-10-07 (owner decision, PR #3876).** The functional test support
(`productionOpenCodeBackend.functional/_support.ts`, a ruler input) moved to the replacement edit
form, so the evidence had to be re-measured; the reference Mac had moved from kernel 25.6.0 to
27.0.0, so the previous environment was gone. Measured at `7e967370e` with Node 24.18.0 / npm 11.16.0
(official tarball, SHA-256 verified), darwin arm64, 16 cores, 128 GiB, the same CPU model digest and
OpenCode 2.0.10 with the same payload digest; the secure-read helper was rebuilt for the new OS.

| Metric                | Old ceiling (kernel 25.6.0) | New ceiling (kernel 27.0.0) | Change |
| --------------------- | --------------------------- | --------------------------- | ------ |
| `coldStartMs`         | 1764.1                      | 1562.4                      | −11 %  |
| `readinessMs`         | 3.07                        | 3.26                        | +6 %   |
| `sseFirstByteMs`      | 3.15                        | 4.65                        | +48 %  |
| `boundedThroughputMs` | 123.1                       | 98.4                        | −20 %  |

The two metrics that rose are millisecond-scale loopback timings of the mounted BFF: a readiness GET
and the first SSE data frame including the initial state replay. Neither path changed in this pull
request (the change under review touched the model gateway, the sidecar's edit materializer and the
test support, not the BFF route or the event stream); the policy's allowance is the observed range
(`maximum + (maximum - minimum)`), and 1.5 ms on a sub-5-ms loopback read is within the scheduling
variance of the new kernel. The two workload metrics that the change could plausibly affect, the
cold start and the bounded throughput, both tightened. The next ordinary re-measurement on this
reference uses `--recalibrate` and its shrink-only ratchet again.

**Reference re-established, 2026-10-23 (epic #3897, PR #4064).** Two inputs of the recorded
environment moved, so neither `--recalibrate` nor `--recalibrate-runtime` could match the
2026-10-07 calibration. First, the approved runtime moved from OpenCode 2.0.10 to 2.1.4 (new
payload digest), which `--recalibrate-runtime` permits on its own. Second, the secure-read helper
digest changed (`8fabdaf2…` to `1c758e0c…`), because `dev` commit `040bcc685` (#3895, 2026-10-09)
changed `native/secure-workspace-read/secure_workspace_read.c` without re-measuring. Both modes
therefore refuse with `recalibration-reference-environment-differs`, and the committed calibration
was already unreachable on `dev`. Host, kernel 27.0.0, cores, memory, CPU model digest and the
Node 24.18.0 / npm 11.16.0 pair are unchanged. Measured with the step 2 procedure (fresh
`--calibrate`, an independent measurement, the freshness check), then the shrink-only ratchet was
applied against the previously reviewed budget, so no ceiling widened.

| Metric                | Previous ceiling (2026-10-07) | Fresh calibration ceiling | Committed ceiling | Measured p95 |
| --------------------- | ----------------------------- | ------------------------- | ----------------- | ------------ |
| `coldStartMs`         | 1562.4                        | 1519.1                    | 1519.1            | 1426.4       |
| `readinessMs`         | 3.26                          | 8.99                      | 3.26              | 1.81         |
| `sseFirstByteMs`      | 4.65                          | 4.78                      | 4.65              | 2.18         |
| `boundedThroughputMs` | 98.4                          | 115.7                     | 98.4              | 79.9         |

The fresh calibration's own ranges are wider for three metrics. The committed budget keeps the
previously reviewed ceiling for those three and takes the tighter cold-start ceiling. Every measured
p95 is below its committed ceiling, so the move hides no regression.

**Reference re-established, 2026-10-25 (owner decision, PR #4064, #3907 AC7).** The functional
test support (`productionOpenCodeBackend.functional/_support.ts`, a ruler input) gained the #3899,
#3901 and #3902 real-binary journeys, so the ruler moved and the evidence had to be measured again.
The host, kernel 27.0.0, cores, memory, CPU model digest, Node 24.18.0 / npm 11.16.0, Apple Git
2.54.0, OpenCode 2.1.4 and the secure-read helper digest are unchanged. The shrink-only
`--recalibrate` was run first and could not settle: its candidate exceeded the reviewed
cold-start and throughput ceilings. The owner decided to re-establish the reference once the
change was profiled.

Profiling first measured the previous reference revision (`5b77de7bc`) and the head under identical
conditions, then bisected the 192 first-parent commits with an eight-sample bench. Three changes
accounted for the increase:

- `49bec8b28` lets native Git read a linked task worktree's proven metadata (#3902). OpenCode's
  git-backed snapshots, which native undo needs (#3904), and its project detection (#3902 AC1) now
  run, where before they failed with "not a git repository". This adds about 48 ms to the end of a
  run and 80 ms to its start.
- `1f4562c55` keeps a succeeded run's undo for a bounded window (#3904), about 15 ms.
- The macOS process sweep and a 200 ms native plugin readiness poll. Both were reduced in this pull
  request (`387a71e61`): the sweep asks the kernel instead of listing processes, and the poll asks
  every 10 ms within the same 10-second bound. Together this saves about 30 ms at the end of each
  run and 80 ms at its start.

The step 2 procedure produced a fresh `--calibrate`, an independent measurement and the freshness
check. Readiness and the first SSE byte have no profiled cause to rise, so both keep their
previously reviewed ceilings. Cold start and bounded throughput take the fresh calibration
ceilings, which are wider.

| Metric                | Previous ceiling (2026-10-23) | Fresh calibration ceiling | Committed ceiling | Measured p95 |
| --------------------- | ----------------------------- | ------------------------- | ----------------- | ------------ |
| `coldStartMs`         | 1519.1                        | 1771.7                    | 1771.7            | 1591.1       |
| `readinessMs`         | 3.26                          | 3.75                      | 3.26              | 1.97         |
| `sseFirstByteMs`      | 4.65                          | 6.34                      | 4.65              | 2.21         |
| `boundedThroughputMs` | 98.4                          | 177.9                     | 177.9             | 135.8        |

The measured p95 of cold start and bounded throughput rose by 4.7 % and 38 % over the previous
ceilings. Both rises are the profiled feature work above; neither is an unexplained regression.

**Ruler recalibrated, 2026-10-26 (PR #4064, #3902 AC2, #3903 AC3).** The functional test support
gained the governed fetch/pull and web search journeys, so the ruler moved again. The recorded
environment is unchanged, so the shrink-only `--recalibrate` ran at `1049404b6`, followed by an
independent measurement and the freshness check. No ceiling widened; two tightened.

| Metric                | Previous ceiling (2026-10-25) | Fresh calibration ceiling | Committed ceiling | Measured p95 |
| --------------------- | ----------------------------- | ------------------------- | ----------------- | ------------ |
| `coldStartMs`         | 1771.7                        | 1614.3                    | 1614.3            | 1481.0       |
| `readinessMs`         | 3.26                          | 3.59                      | 3.26              | 1.92         |
| `sseFirstByteMs`      | 4.65                          | 4.91                      | 4.65              | 2.11         |
| `boundedThroughputMs` | 177.9                         | 160.0                     | 160.0             | 128.4        |

The committed candidate was measured again after the Sonar repair at `4428bcb19` against this
calibration: p95 1525.4, 1.89, 2.37 and 140.6 ms, each below its committed ceiling.
After the await-in-loop review at `1ddc81669` it was measured again: p95 1565.8, 2.00, 2.19
and 154.6 ms, each below its committed ceiling.
After the op catalog was regenerated at `363d2cb5d` it was measured again: p95 1566.3, 1.89,
2.08 and 130.3 ms, each below its committed ceiling.
After the search key redaction and the process-table mark at `37367b1cc` it was measured again:
p95 1497.9, 2.17, 2.11 and 139.2 ms, each below its committed ceiling.
After the task import, the version facts and the offline network deadlines at `e8a6d5ec7` it
was measured again: p95 1533.3, 1.93, 2.20 and 131.6 ms, each below its committed ceiling.
After the shared Coding History transfer line at `08fbb9bec` it was measured again: p95 1534.6,
2.11, 2.57 and 129.0 ms, each below its committed ceiling.
After the bounded DNS lookups at `7789da5c4` it was measured again: p95 1524.8, 1.95, 2.37 and
142.6 ms, each below its committed ceiling.
After the support code inventory was regenerated at `def82bff7` it was measured again: p95
1465.6, 1.86, 2.02 and 128.5 ms, each below its committed ceiling.
After the optional runtime packages were pinned to 1.1.4 at `05bb62655` (the lockfile is part of
the subject) it was measured again: p95 1551.9, 1.93, 2.32 and 136.6 ms, each below its committed
ceiling.

**Ruler recalibrated, 2026-10-26 (#3897, nightly real-binary journey).** The functional test support
now scripts the runtime's own `grep`, `read`, `skill` and `edit` tools instead of the mapped
`keiko_*` tools a native run no longer offers, so the ruler moved again. The recorded environment is
unchanged, so the shrink-only `--recalibrate` ran at `15af8b5c3`, followed by an independent
measurement and the freshness check. No ceiling widened; one tightened.

| Metric                | Previous ceiling (2026-10-26) | Fresh calibration ceiling | Committed ceiling | Measured p95 |
| --------------------- | ----------------------------- | ------------------------- | ----------------- | ------------ |
| `coldStartMs`         | 1614.3                        | 1798.4                    | 1614.3            | 1512.6       |
| `readinessMs`         | 3.26                          | 3.59                      | 3.26              | 1.91         |
| `sseFirstByteMs`      | 4.65                          | 4.48                      | 4.48              | 2.42         |
| `boundedThroughputMs` | 160.0                         | 179.3                     | 160.0             | 129.6        |

The three follow-up branches (task import and offline network tools, the 1.1.4 runtime pin and this
journey repair) were combined into one delivery at `6bfb9e129` and measured again against this
calibration: p95 1547.2, 1.92, 2.51 and 138.9 ms, each below its committed ceiling.
After the 1.3.0 version bump at `ae84d3a73` (the lockfile and package versions are part of the
subject) it was measured again: p95 1508.3, 2.15, 2.28 and 141.2 ms, each below its committed
ceiling.
After the 1.3.1 version bump at `a6f1f5238`, which also carries the coding-runtime fixes of #4095
and #4096, it was measured again: p95 1527.1, 1.79, 2.40 and 129.5 ms, each below its committed
ceiling.
After the 1.3.2 version bump at `434b407e7`, which also carries the stream flow-control and
parity fixes of #4102 and #4116, it was measured again: p95 1570.2, 2.18, 2.39 and 149.7 ms, each
below its committed ceiling. The host was shared with other work, and five earlier complete runs
of the producer on the same tree exceeded the cold-start or throughput ceiling; the committed run
is the first in a quieter window, with no sample deleted or retried within it.

**Reference re-established, 2026-10-31 (owner decision, PR #4170, #3907 AC3).** The functional test
support (`productionOpenCodeBackend.functional/_support.ts`, a ruler input) gained the task-branch
journey, so the ruler moved and the evidence had to be measured again. The recorded environment is
unchanged: host, kernel 27.0.0, cores, memory, CPU model digest, Node 24.18.0 / npm 11.16.0,
Apple Git 2.54.0, OpenCode 2.1.4 and the secure-read helper digest. The host itself had drifted:

- At first, `fseventsd` had been pinned at 100 % CPU for days, and every revision measured several times
  slower. That included the 1.3.2 commit `434b407e7`: bounded throughput p50 1.1 s instead of about
  120 ms.
- After `fseventsd` was restarted, throughput returned to its previous range, but cold start did not.
  In the same quiet window, the shrink-only `--recalibrate` candidate measured cold start at p95
  1672.0 at the head under review, 1692.1 at the merge base `d273b65c6` and 1728.1 at `434b407e7`.
  The last of these measured 1570.2 when it was committed four days earlier.

The rise is therefore the host, not code: the head under review is the fastest of the three. The
owner decided to re-establish the reference.

The step 2 procedure ran at `6a3c8a7b5` in one quiet window: a fresh `npm ci`, `--calibrate`, an
independent measurement and the freshness check. The fresh calibration's cold-start range includes
one 1827.2 ms sample, which makes its ceiling 2206.9. By owner decision, the committed cold-start
ceiling is 1907.0 instead. That is the same policy (`maximum + (maximum - minimum)`) applied to the
outlier-free 32-sample shrink-only calibration of the same tree in the same quiet window, earlier
the same morning. It is tighter than the fresh ceiling, so the judge accepts it. Readiness, the
first SSE byte and bounded throughput have no cause to rise and keep their previously reviewed
ceilings.

| Metric                | Previous ceiling (2026-10-26) | Fresh calibration ceiling | Committed ceiling | Measured p95 |
| --------------------- | ----------------------------- | ------------------------- | ----------------- | ------------ |
| `coldStartMs`         | 1614.3                        | 2206.9                    | 1907.0            | 1678.8       |
| `readinessMs`         | 3.26                          | 3.83                      | 3.26              | 1.72         |
| `sseFirstByteMs`      | 4.48                          | 5.09                      | 4.48              | 2.03         |
| `boundedThroughputMs` | 160.0                         | 271.8                     | 160.0             | 128.7        |

The cold-start ceiling rose by 18 %. The measured p95 rose by 7 % over the 1.3.2 measurement, and the
unchanged 1.3.2 commit itself rose by 10 % on the same host. The next ordinary re-measurement on this
reference uses `--recalibrate` and its shrink-only ratchet again.

**Reference re-established, 2026-11-06 (owner decision, PR #4275, #4271).** The OpenCode upgrade
from 2.1.4 to 2.2.5 changed the runtime version and payload digest, and three ruler inputs moved
(`productionOpenCodeBackend.functional/_support.ts`, `portable-runtime-approvals.json` and
`scripts/coding-runtime-performance-harness.mjs`). The rest of the recorded environment is
unchanged: kernel 27.0.0, cores, memory, CPU model digest, Node 24.18.0 / npm 11.16.0, Apple Git
2.54.0 and the secure-read helper digest. The shrink-only ratchet of #4260 had tightened the
cold-start ceiling to 1512.4 on 2026-11-05, from a measurement of 1478.6.

The 2.2.5 upgrade is not slower, but the host drifted:

- First, `--recalibrate-runtime` ran. Its candidate was within every ceiling except cold start.
- An A/B in the same quiet window, with the lab models unloaded, measured cold start at p95 1685.0
  on 2.2.5 at the head under review and 1682.1 on the unchanged 2.1.4 merge base `033dd3bc2`.
- Bounded throughput was faster on 2.2.5: 138.7 against 159.0.
- An earlier attempt the same night, while two lab models were serving inference, measured p95
  3158.4 on the head and 2520.0 on the base. Those runs were discarded as host load.

The ratchet cannot raise the cold-start ceiling, so the owner decided to re-establish the
reference for cold start only.

The step 2 procedure ran at `343e103f6` in one quiet window: `npm ci`, the staged runtime,
`--calibrate`, an independent measurement and the freshness check. Only cold start takes its fresh
ceiling. Readiness, the first SSE byte and bounded throughput keep their previously reviewed,
tighter ceilings.

| Metric                | Previous ceiling (2026-11-05) | Fresh calibration ceiling | Committed ceiling | Measured p95 |
| --------------------- | ----------------------------- | ------------------------- | ----------------- | ------------ |
| `coldStartMs`         | 1512.4                        | 1799.9                    | 1799.9            | 1775.0       |
| `readinessMs`         | 3.18                          | 5.09                      | 3.18              | 2.60         |
| `sseFirstByteMs`      | 3.25                          | 4.03                      | 3.25              | 2.30         |
| `boundedThroughputMs` | 160.0                         | 162.5                     | 160.0             | 142.3        |

The cold-start ceiling rose by 19 %. Lower it again with `--recalibrate` once the host measures
the base below it.

**Ruler recalibrated, 2026-12-12 (PR #4673).** Two ruler inputs moved: the performance harness gained
the dedicated runtime listener with one owner for its faults
(`scripts/coding-runtime-performance-harness.mjs`), and the functional test support followed
(`productionOpenCodeBackend.functional/_support.ts`). The recorded environment is unchanged, so the
shrink-only `--recalibrate` ran at `3e9c7b7f6`, followed by an independent measurement and the
freshness check, in one window without other heavy jobs. No ceiling widened and none tightened.

| Metric                | Previous ceiling (2026-11-28) | Fresh calibration ceiling | Committed ceiling | Measured p95 |
| --------------------- | ----------------------------- | ------------------------- | ----------------- | ------------ |
| `coldStartMs`         | 1744.0                        | 1958.3                    | 1744.0            | 1700.9       |
| `readinessMs`         | 0.695                         | 1.163                     | 0.695             | 0.557        |
| `sseFirstByteMs`      | 0.817                         | 2.186                     | 0.817             | 0.803        |
| `boundedThroughputMs` | 138.4                         | 147.5                     | 138.4             | 136.0        |

The same measuring functions were run twice on this pull request at `33717e3cf` and twice on `dev`
at `3dad0a78e`, alternating, on the quiet host earlier that morning. Bounded throughput p95 was
129.3 and 131.2 against 129.0 and 128.8, and cold start p50 was equal within 6 ms. Cold start p95
was 1648.8 and 1666.8 against 1656.2 and 1823.4; the last one, on `dev`, exceeded the ceiling.

**Ruler recalibrated again, 2026-12-12 (PR #4673).** The D12 measurement toolchain, which the
coding-runtime ruler digest includes, gained the browser-pairing helpers. The recorded environment is
unchanged, so the shrink-only `--recalibrate` ran at `66c612e8e`, followed by an independent
measurement and the freshness check, in one quiet window. A first calibration attempt was stopped by
the load guard when a macOS system process took the host, and wrote nothing. No ceiling widened and
none tightened.

| Metric                | Previous ceiling (2026-12-12) | Fresh calibration ceiling | Committed ceiling | Measured p95 |
| --------------------- | ----------------------------- | ------------------------- | ----------------- | ------------ |
| `coldStartMs`         | 1744.0                        | 1825.5                    | 1744.0            | 1720.6       |
| `readinessMs`         | 0.695                         | 1.344                     | 0.695             | 0.593        |
| `sseFirstByteMs`      | 0.817                         | 1.404                     | 0.817             | 0.671        |
| `boundedThroughputMs` | 138.4                         | 227.8                     | 138.4             | 137.4        |

**Cold-start ceiling widened, 2026-12-18 (owner decision, PR #4818).** The measurement toolchain
and the lockfile moved with the 1.5.18 dependency updates and the gate changes, so the ruler was
recalibrated on the release tree `c658be4e6` with the shrink-only `--recalibrate`, followed by an
independent measurement and the freshness check. The cold-start ceiling of 1744.0 ms no longer held
on this host: a measurement of the release tree on 2026-12-17 on a quiet host (no model loaded, no
benchmark queue) measured a cold-start p95 of 2014.2 ms at a median of 1601 ms. The owner decided to
widen only the cold-start ceiling, to 2100 ms. The other three ceilings are unchanged.

| Metric                | Previous ceiling (2026-12-12) | Fresh calibration ceiling | Committed ceiling | Measured p95 |
| --------------------- | ----------------------------- | ------------------------- | ----------------- | ------------ |
| `coldStartMs`         | 1744.0                        | 2564.8                    | 2100.0            | 1779.2       |
| `readinessMs`         | 0.695                         | 1.205                     | 0.695             | 0.648        |
| `sseFirstByteMs`      | 0.817                         | 0.863                     | 0.817             | 0.593        |
| `boundedThroughputMs` | 138.4                         | 176.0                     | 138.4             | 133.8        |

The widening comes from the host, not the code. The same measuring functions ran alternately, three
times each, at 1.5.17 (`608aa39f1`) and at the release tree, in two checkouts that Spotlight does not
index:

| Window (2026-12-17)         | 1.5.17 p50 / p95 (ms)                 | 1.5.18 p50 / p95 (ms)                 |
| --------------------------- | ------------------------------------- | ------------------------------------- |
| 21:44 to 21:51, `48603f981` | 1595 / 1628, 1606 / 1629, 1602 / 1734 | 1601 / 1674, 1597 / 1675, 1601 / 1682 |
| 23:45 to 23:53, `212abe599` | 1606 / 1903, 1596 / 2018, 1613 / 1970 | 1604 / 2047, 1594 / 1898, 1606 / 1797 |

The medians are equal in both windows. In the later window 1.5.17 exceeds the old ceiling as often
as 1.5.18 does; in the earlier window both stay below it. A paired gate that compares a release with
its predecessor on the same host, instead of an absolute ceiling, is tracked in #4838.

**Readiness ceiling widened once, 2026-12-23 (owner decision, PR #4970).** One measured support file
moved with 1.8.0, so the ruler was recalibrated at `e50f92178` with the shrink-only `--recalibrate`,
followed by an independent measurement, on a quiet host (load 3.8 before, 5.6 after). Readiness
measured a p95 of 0.740 ms against the ceiling of 0.695 ms. An earlier run of the same day passed with
0.665 ms, but the host was under load (16 before, 28 after), so it does not count. The owner decided
to widen only the readiness ceiling, once for 1.8.0, and never above 1 ms. The calibration formula
gives 1.227 ms, so 1 ms applies. The other three ceilings are unchanged.

| Metric                | Previous ceiling (2026-12-18) | Fresh calibration ceiling | Committed ceiling | Measured p95 |
| --------------------- | ----------------------------- | ------------------------- | ----------------- | ------------ |
| `coldStartMs`         | 2100.0                        | 3486.5                    | 2100.0            | 1872.5       |
| `readinessMs`         | 0.695                         | 1.227                     | 1.000             | 0.740        |
| `sseFirstByteMs`      | 0.817                         | 1.154                     | 0.817             | 0.780        |
| `boundedThroughputMs` | 138.4                         | 158.7                     | 138.4             | 135.2        |

The rise since 1.5.9 comes from the code, not the host, and it was there before 1.8.0: the median of
1.8.0 equals that of 1.5.19. The same measuring functions ran alternately on this host on
2026-12-23, six rounds and 60 samples per version (load 2.2 to 5.1):

| Version                         | Commit      | p50 (ms) | p95 (ms) |
| ------------------------------- | ----------- | -------- | -------- |
| 1.5.9, when the ceiling was set | `bcf3dceed` | 0.488    | 0.586    |
| 1.5.19                          | `4bf5f8913` | 0.618    | 0.779    |
| 1.8.0                           | `e50f92178` | 0.623    | 0.896    |

The rule was fixed before the run: 1.8.0 counts as slower than 1.5.19 when its median is more than
0.05 ms higher and higher in at least five of six rounds. It was 0.005 ms higher, and higher in
three of six. The p95 of 1.8.0 lies higher as well, but each p95 rests on the three slowest of 60
samples. Making the readiness answer cheaper and lowering the ceiling again is follow-up work.

Homebrew Git 2.56.0 precedes Apple Git on this host's default `PATH`, and the producer records the
Git it finds first. Put `/usr/bin` ahead of `/opt/homebrew/bin` with the pinned Node, or the
environment no longer matches the reference.

The PR lane runs `check:perf-evidence:coding-runtime` and the hermetic ruler tests
(`test:perf:coding-runtime`). It checks integrity and budgets unconditionally. Set
`KEIKO_PERF_EVIDENCE_BASE_REF` to the PR/merge-group base for diff-owned toolchain freshness, as for
the editor target; an absent or unresolvable base checks the ruler rather than skipping. A change
only to unrelated package metadata does not move the bound producer command. The reference/release
lane adds `--enforce-source-freshness`. Scheduled hosted checks add
`--enforce-source-freshness --report-subject-drift`: source-tree and candidate-lockfile drift are
evaluated and reported as advisories under ADR-0162; ruler drift, dirty inputs, malformed evidence
and budget overruns still fail. The advisory flag is refused without full source evaluation.
Scheduled checks must not run the native producer or compare their clocks.

Trustworthy budget overruns are written, then rejected by the separate judge. Missing/invalid
samples, a changed source, incomplete output, a tampered calibration or a foreign environment are
measurement defects and do not produce candidate evidence. The emitted class is
`functional-performance-not-platform-qualified`: these controlled provider calls are neither an
approved live-model qualification nor platform-signature or release-closeout evidence.

**Cold-start and throughput ceilings widened temporarily, 2026-12-28 (owner decision, #5012,
1.13.0).** This is an explicit decision of the repository owner for this release. It is not an
application of "A ceiling that only the host moved", whose conditions were not shown to hold. The
ceilings are temporary: they are to be narrowed again once the causes are found and fixed.

The OpenCode upgrade from 2.5.1 to 2.6.7 moved the runtime version, the payload digest and two ruler
inputs (`packages/keiko-server/src/coding-app-session/_support.ts` and
`portable-runtime-approvals.json`). `--recalibrate-runtime` and then an independent measurement ran
on the measuring host at `48bce16f6` (10:22 UTC): `9843cc782` plus the renewed tool-catalog
evidence, a commit that exists only on that host. The managed OpenCode tool-catalog identity moved with the same upgrade,
so its portable evidence (#3415) was measured again against the baseline `62aa7cc74`, within its
unchanged ceilings. 1.13.0 was merged before this measurement; the commit that carries it is the release commit.

| Metric                | Previous ceiling | New ceiling | Measured p95 (median) |
| --------------------- | ---------------- | ----------- | --------------------- |
| `coldStartMs`         | 1621.7           | 2783.5      | 2148.8 (1772.5)       |
| `readinessMs`         | 0.949            | unchanged   | 0.707 (0.524)         |
| `sseFirstByteMs`      | 0.817            | unchanged   | 0.755 (0.556)         |
| `boundedThroughputMs` | 136.8            | 237.5       | 148.4 (131.1)         |

Each new ceiling is the fresh calibration's own (maximum plus range of its thirty samples).

Earlier attempts of the same day are not evidence. They ran at lowered priority (`nice 5`), and
until 10:53 local time the host's file-event service (`fseventsd`) had grown to 52 GB and delivered
file events more than a second late. The accepted run had normal priority and a restarted service,
but the host was not quiet: its load average was about 14 to 22.

The one paired run against the previous release available at the time of the decision, `v1.12.0`
then 1.13.0, p95 (median):

| Metric                | `v1.12.0`     | 1.13.0        |
| --------------------- | ------------- | ------------- |
| `coldStartMs`         | 2089 (1694)   | 2085 (1843)   |
| `sseFirstByteMs`      | 0.73 (0.59)   | 0.80 (0.60)   |
| `boundedThroughputMs` | 140.0 (128.3) | 138.7 (132.5) |

The previous release exceeds the old cold-start and throughput ceilings too. The cold-start median,
however, is about 150 ms higher in 1.13.0: a possible regression that is still to be investigated.
