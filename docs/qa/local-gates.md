# Local gate environment

A committed container that reproduces the Linux gate environment, so the checks that most often
turn required CI red can be run before pushing instead of discovered a full CI cycle later.

Available to every contributor and every agent working in this repository — same image, same
versions, no local setup beyond Docker.

## Why this exists

The Next development child bounds its optional npm framework-version metadata request to five
seconds and retains Next's existing `unknown` fallback. A stalled diagnostic lookup therefore
settles before compiler startup. The product BFF's release transport keeps its own verification and
deadlines. The end-to-end server-readiness budget remains 120 seconds.

Over the twelve most recent failing CI runs the causes were:

| Cause                    | Runs | Reproducible locally  |
| ------------------------ | ---: | --------------------- |
| SonarCloud findings      |    5 | partially (see below) |
| D12 performance evidence |    4 | yes — see below       |
| Dependency audits        |    4 | yes                   |
| Release smoke E2E        |    2 | yes                   |
| Coverage quality gates   |    2 | yes                   |
| UI typecheck             |    1 | yes                   |

A full required-CI cycle costs roughly 123 weighted runner-minutes. Finding a lint error, a
typecheck break or a smoke regression there rather than here wastes a cycle per attempt.

## Usage

```bash
npm run gates:local          # cheap deterministic gates + the local-only #3347 micro-benchmark
npm run gates:local:tests    # + unit and UI suites with coverage
npm run gates:local:e2e      # + release smoke E2E (downloads chromium on first run)
npm run gates:local:full     # + build, static export, package surface
npm run gates:local:shell    # interactive session in the same environment
```

The container runs as the image's non-root `node` user. If you used an earlier build, its named
volumes are root-owned and `npm ci` inside will fail with `Permission denied`; recreate them once
with `docker compose -f docker/gates/docker-compose.yml down -v`.

The first run builds the image and installs the workspaces into a named volume; later runs reuse
both. `node_modules` deliberately lives in that volume rather than a bind mount: a macOS host tree
and a Linux container cannot share one install without swapping platform-native binaries under each
other.

## Repairing drift in one command

When a value derived from the tree is stale (the op catalog after moved lines, the support-code
inventory, the tool catalog, a shifted zizmor anchor, a coverage source count after a new file, the
workflow Node lane inventory after a new job, a ledger entry that may now shrink), run:

```bash
npm run fix:generated      # node scripts/fix-gate-drift.mjs
```

It rebuilds the packages the generators read, runs every repair, formats what they changed, runs
the freshness checks for evidence only a re-measurement can renew, and lists the files each repair
changed. Review and commit them like any other edit. It never records a measurement, a new ratchet
entry or an approval pin, so a gate it does not repair is a finding to fix at its source.

`npm run verify:generated` runs the same and fails when any file changed. It runs in the pre-push
hook, in CI (Core quality) and inside `npm run set-version`.
[`generated-values.md`](generated-values.md) lists every such value, its generator and its check.

## Pinned toolchain for a local `npm test`

Run `npm test` under **Node.js 26.13.1 with npm 11.20.0**, the sole approved exact pair.
Development accepts Node `>=26.13.1 <27` and npm `>=11.20.0 <12`; CI, portable artifacts and
measurements use the exact pair. Run `node scripts/check-runtime-toolchain.mjs --exact` before
qualification. Node 24 is no longer supported (owner decision, 2026-11-15).

The default `gates` service now uses Node 26. The former `gates-node26` compatibility service is
retired. Compose reuses an existing image and dependency volume until explicitly refreshed. After
the Node 26 migration, and after later toolchain or lockfile changes, refresh both:

```bash
docker compose -f docker/gates/docker-compose.yml build gates
docker compose -f docker/gates/docker-compose.yml run --rm gates npm ci --ignore-scripts
```

Both gate runners check the exact Node/npm pair before installation or verification and fail on a
stale image. A narrow Linux test selection installs and builds first when its volumes are empty:

```bash
docker compose -f docker/gates/docker-compose.yml run --rm gates \
  ./docker/gates/run-vitest.sh packages/keiko-activity-log/src/log-level.test.ts
```

Any Vitest file or filter may follow `run-vitest.sh`. Native macOS and Windows checks still run on
those operating systems. Their CI smoke lane also runs the path, timezone, certificate and runtime
regressions that a Linux-only complete suite cannot qualify. Test fixtures resolve temporary-root
aliases and state their group assumptions explicitly; no global `TMPDIR` override is required.

## Test worker count

Vitest is capped (GEN-TEST-FLAKE-001/002): the integration tests start servers, parse PDFs and build
large temporary trees, and fanning out over every core starves them into false-red failures. The cap
is decided in one place, `scripts/lib/vitest-workers.mjs`, and every capped config imports it: two
workers when `CI` is set (the small shared runner, exactly as before), four on a development machine,
and `KEIKO_VITEST_MAX_WORKERS` (an integer from 1 to 16; anything else is ignored) chooses. Set it to
`2` to reproduce CI when a full local run shows a starvation flake. This container sets `CI=true`
itself, which alone would pin it to two, so local gate jobs run with four workers by default (the
compose file passes the host's `KEIKO_VITEST_MAX_WORKERS` through and defaults it to 4), and
`KEIKO_VITEST_MAX_WORKERS=2 npm run gates:local` reproduces CI's count exactly when a starvation flake
is suspected. Real CI on GitHub does not use this compose file and is unchanged.

## The sandbox inside this container

The product's verification sandbox wraps a command in bubblewrap's strict profile, which mounts a
fresh procfs in its new root. Docker masks parts of the container's `/proc` by default and refuses
that mount (`bwrap: Can't mount proc on /newroot/proc: Operation not permitted`), so every command the
sandbox ran exited 1 in a few milliseconds and the six `runVerifyCli` tests in `keiko-cli` failed here
while they pass on a GitHub runner, which is not a container. The compose file therefore starts the
local gate container with `systempaths=unconfined`, which unmasks `/proc` so the sandbox runs as it
does on a runner; like the seccomp and apparmor settings beside it, it applies to this local container
only. GitHub CI does not use this compose file and is untouched.

## What the image carries that the distribution does not

Git is built from the upstream release (2.56.1, kernel.org, pinned by SHA-256 in
`docker/gates/Dockerfile`) because the product's lazy-fetch guard needs git 2.45 or newer and
Debian bookworm ships 2.39; CI's runners carry a current git. `iproute2` is installed because the
sandbox's unshare fallback needs the `ip` tool to bring loopback up in its namespace. A host without
either keeps the product's closed refusal for the case; the image simply matches what CI has.

## Measured option, not built: externalising the server package under vitest

A test that lazily imports `@oscharko-dev/keiko-server` makes vitest transform about 2,590 built
workspace files one by one (26 to 29 s in this container against 3.5 s for a plain Node import)
because workspace packages resolve outside `node_modules` and are inlined. Externalising only that
package for the test projects that do not mock its internals should bring the load to roughly 4 s.
It is not done: it needs a run of the keiko-cli and keiko-server suites to prove no test relies on
mocking modules inside the server graph.

## Git worktrees

A linked worktree's `.git` is a file pointing at the parent checkout, which is outside the mount, so
git inside the container cannot resolve it. The suite detects this, says so, and skips only the
gates that read the git index; everything else runs normally. Run those few from a normal clone, or
add the parent checkout as a second mount.

## What is authoritative here — and what is not

**Reliable in this container.** Anything deterministic: type checking, linting, formatting,
architecture rules, ADR index, dependency hygiene, the waiver-scope gate, `npm audit` over the
shipped graph, unit and UI suites, the release smoke E2E, builds and the package surface. These
behave identically to CI because they depend on the source tree, not on the machine.

The **coverage ratchet** is deterministic too, but it is not in the list above, because it is
evaluated exactly once against all three suites' summaries at once (ADR-0158 D2) and this container
deliberately does not run the twenty-minute package suite. Run it where its inputs exist:
`npm run test:coverage:quality` measures all three suites and then judges them in one pass. What
each ruler answers is in [`coverage-truth-model.md`](coverage-truth-model.md).

**Not authoritative here.**

- **D12 wall-clock performance evidence — not because it cannot be produced here, but because it is
  produced somewhere else.** The declared reference environment for those budgets is the pinned
  `node:26.13.1-bookworm` container on a developer machine: linux/arm64, >=14 logical cores. Every
  committed evidence document was measured there, and no hosted runner matches it. Use
  `npm run perf:evidence:regen` (which refuses to run outside that container and prints the exact
  `docker run` line), not this suite, and not a `workflow_dispatch` of the scheduled lane — that lane
  detects drift and no longer measures. See [`perf-evidence.md`](perf-evidence.md).
- **SonarCloud's duplication and hotspot metrics.** Need `SONAR_TOKEN` and the hosted analysis.
  Its **rule engine** and its **new-code coverage condition** are not — `npm run check:coverage:new-code`
  computes the same metric here, from the same LCOV artefacts, against the same threshold pinned in
  `sonar-quality-gate-contract.mjs`, and names the exact uncovered lines. Run it before pushing:
  arriving at SonarCloud to learn that a diff is under the coverage bar is a wasted CI cycle, and
  the answer was always available locally. `npm run check:sonar-rules` does the same for the rules —
  `eslint-plugin-sonarjs` carries 279 of SonarCloud's rules, layered on this repository's own ESLint
  configuration and scoped to the files the branch changed, matching Sonar's new-code period. It is
  not the complete analyser — SonarCloud implements some rules server-side only (S7781 among them) —
  so a clean local run is a strong signal, not a guarantee. It does cover the classes that have
  actually blocked us: cognitive complexity (S3776), super-linear regexes (S8786), and executables
  resolved through `PATH` (S4036).
- **Windows and macOS smoke.** A Linux container cannot answer them.
- **Build provenance attestations.** Require the workflow's OIDC identity.

`KEIKO_LOCAL_GATE_CONTAINER=1` is set inside the container so nothing downstream mistakes a local
run for authoritative measurement evidence.

## Controlled local grounding performance pins

The relocated #3347 S8786 algorithm pin and the line-9000 public-handler scenario keep their
wall-clock verdicts out of required shared Vitest runs (ADR-0139 D1). The full handler case still
runs there: exact fitted source content, admitted path, logging and content-read work ceilings
remain unconditional, with the production source-currentness guards unchanged. The local gate
container's `fast` suite (and therefore its `tests`, `e2e`, and `full` supersets) runs both focused
pins sequentially and fails if either child fails. This is the
version-pinned local Linux developer-machine pre-flight path; it standardizes Linux userland but
neither controls host CPU contention nor supplies reference-hardware evidence. It is not wired into
`npm test` or a hosted required workflow as a wall-clock verdict.

On an idle machine, run the container-owned check with `npm run gates:local`. To repeat only this
focused pair from an already controlled environment, use:

```bash
npm run check:grounded-workspace-pattern-performance
```

The command builds the workspace packages and launches separate sequential Vitest children for
`grounded-orchestrator.workspace-pattern.test.ts` and
`grounded-symbol-line.public-handler.test.ts`. Each child sets
`KEIKO_ENFORCE_WALL_CLOCK_BUDGETS=1`; no other suite inherits it. The first preserves the 1000 ms
ceiling on the 320k adversarial blocked-slash input. The second runs the unchanged 10,000-line
source, query, handler and 5000 ms predicate with `vitest.coverage.packages.config.ts --coverage`.
Its coverage output goes to `coverage/grounded-line-performance`, leaving package-gate coverage
untouched. Its 90-second process deadline includes setup and coverage serialization; it does not
raise the measured handler budget. This scenario includes real file and log IO with a fixture
provider, not a pure-CPU algorithm or a native-provider qualification. Keep the machine idle for
the pair and retain the first outcome; do not retry a slow run into a pass. The checks are
mandatory local pre-flight diagnostics, not D12 evidence or a substitute for
`npm run perf:evidence:regen` on the declared reference architecture. The container retains
`KEIKO_LOCAL_GATE_CONTAINER=1`, so the pre-flight cannot be mistaken for the official producer.

## What a macOS host cannot answer — and where the suite will not tell you

The section above is about what this container cannot answer. The reverse gap is sharper, because it
is silent: a suite that skips on your platform reports as green.

**Governed debugging (DAP) has Linux-only coverage.** Two tests in
`packages/keiko-server/src/editor/dap/dapProductionService.test.ts` drive the real namespace sandbox
backend and are `skipIf(process.platform !== "linux")`. On macOS they do not execute — `18 passed |
2 skipped` — and #2643 is what that costs: a production launch failure (`INVALID_CAPSULE_PLAN` in
layer-2 validation, from a workspace-identity digest formula that drifted from its producer) that
both tests caught on Linux CI while every local run stayed green. Their titles now carry
`[linux-only: namespace sandbox]` so the skip names its own reason.

Run them where they run, in about two seconds once the image is warm:

```bash
git clone --no-local --no-hardlinks . /tmp/keiko-dap
docker run --rm -v /tmp/keiko-dap:/repo -w /repo node:26.13.1-bookworm bash -lc '
  git config --global --add safe.directory "*"
  apt-get update -qq && apt-get install -y -qq bubblewrap
  npm ci --no-audit --no-fund && npm run build:packages
  npx vitest run packages/keiko-server/src/editor/dap/dapProductionService.test.ts'
```

Clone fully rather than shallowly — a shallow clone loses the baseline the suite reads.

**No `--privileged`.** The recipe #2643 was diagnosed with carried it; the suite does not need it —
all 20 tests pass on Docker Desktop with no added capabilities at all, measured before this line was
written. It matters because this command runs `npm ci`, the package build and the suite **as root
over a working tree**: with `--privileged` a hostile checkout is one container escape from the
developer's host, and reviewing someone else's branch is exactly when you would reach for this. Run
it on a checkout you trust, or in a disposable VM.

On a host that restricts unprivileged user namespaces (`kernel.apparmor_restrict_unprivileged_userns
= 1` on recent Ubuntu), bubblewrap cannot create its namespace and the two tests fail on setup
rather than on the behaviour under test. Grant the narrowest thing that fixes it —
`--cap-add SYS_ADMIN --security-opt seccomp=unconfined`, or relax the sysctl on the host — rather
than reaching for `--privileged`. Docker Desktop needs neither: its LinuxKit VM exposes no AppArmor.

**A platform-gated test is not the only proof available.** Where the underlying defect is ordinary
logic that merely _surfaced_ on one platform, pin it with a test that runs everywhere as well.
#2643's root cause was a digest derived by two different formulas, which is platform-independent;
`debugLaunchPlan.test.ts` accordingly asserts that the validator accepts the identity its production
producer emits, and that test runs on every platform. Prefer that pin: the sandbox tests tell you
the launch works, and this one tells you _why_ it stopped working, on the machine you are sitting
at.

## Relation to the required checks

This is a pre-flight, not a replacement. The required checks on the pull request remain the complete
arbiter — see [`AGENTS.md`](../../AGENTS.md) §3. The purpose is narrower and concrete: stop paying a
CI cycle to learn something a local run would have told us in minutes.
