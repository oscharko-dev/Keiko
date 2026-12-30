# Mutation testing — security-critical modules

## Purpose

Coverage proves that a line executed; mutation testing checks whether the tests detect a harmful
change to that line. Keiko therefore mutation-tests the code that enforces redaction, encryption,
integrity, authority, and other trust-boundary decisions.

The toolchain is reproducible: `@stryker-mutator/core` and
`@stryker-mutator/vitest-runner` are exact-version development dependencies in the root lockfile.
The workflow never downloads an unpinned package through `npx`. Vitest is pinned to the patched
4.1.11 line for mutation testing compatibility: Vitest 5.0.0 makes the Stryker Vitest runner's
per-test mutant execution report zero killed mutants even when the dry run proves the tests cover
the mutated code (#3474).

## Covered modules

The authoritative scope is the `mutate` array in [`stryker.security.conf.json`](../../stryker.security.conf.json).
It currently covers the security primitives, evidence redaction and integrity checks, memory-vault
encryption and redaction, model-gateway response redaction, and the Figma snapshot host allowlist.
Governed debugging adds a
separate 100-percent configuration in
[`stryker.debug-launch.security.conf.json`](../../stryker.debug-launch.security.conf.json) for the
DAP parser, process hardening, capsule isolation, closed launch policy, registry, and teardown
boundaries required by ADR-0136.

## Execution policy

Full mutation testing is deliberately outside the pull-request critical path. The focused Stryker
configuration can take hours on a large trust-boundary change, so making its completion a Required
Check creates an availability dependency rather than a bounded quality decision. The daily
scheduled workflow runs the complete critical configuration, and maintainers can start the same
complete run through `workflow_dispatch`. It may use `continue-on-error` only around the mutation
command to file or update the tracking issue; the lane must then fail explicitly.

Pull requests remain blocked by deterministic coverage ratchets, Sonar New Code analysis,
architecture checks, sandbox isolation, typecheck/lint, security scans, and affected functional and
E2E tests. [`scripts/check-mutation-scope.mjs`](../../scripts/check-mutation-scope.mjs) remains the
local tool for selecting critical changed files when a focused mutation run is practical, but it
does not create a GitHub branch-protection requirement. It invokes `/usr/bin/git` directly, accepts
only repository-relative safe paths, and distinguishes the dedicated debug-launch scope so local
runs can select the strict DAP configuration without widening an unrelated mutation run.

The scope is measured in parts: `gateway-1` and `-2`, `stores-1` and `-2`, `authority` and
`debug-launch-1` to `-5`
([`security-mutation-parts.mjs`](../../scripts/lib/security-mutation-parts.mjs)). In the workflow
every part has a machine of its own and ends before the time at which one run of everything lost its
machine every night (#4814). A part of the general scope runs the tests of its area. Those of
`keiko-workflows` and `keiko-sandbox` are in none: they load the build of the mutated packages,
which Stryker does not touch, so they could never find a mutant and only cost time. Every
debug-launch part runs all tests of its configuration. Within `keiko-server`, `stores` runs the
tests of `qualityIntelligence` and `authority` those of `editor`; the others, among them all of
`coding-runtime`, only load the mutated module on the way to other modules. A test that does more
than that must stay: a mutant that runs while a module loads, and that no other test runs, counts as
static and is not judged. What the debug-launch configuration judges at 100 percent is not mutated a
second time by the general one. The sources of an area with several machines are dealt out by size,
the largest first; a single file is cut between two top-level statements, and the verdict joins its
halves again.

A part answers only whether it measured. The verdict runs afterwards on a separate machine: it joins
the reports of each configuration and asks both repository-owned ratchets exactly once each,
whatever Stryker's own exit code was. If a part left no report, or one about other sources than the
present ones, the verdict says `NOT MEASURED` with the name of the part, exits 3 and judges nothing,
because a result for some of the sources must not look like one for all of them. The tracking issue
carries these lines, so the first missing result is visible the same night; the [process
control](process-control.md) reports it as well.

Each heartbeat reports the runner's free memory, planned and completed mutants, timeouts and the
Stryker process tree. On Linux, `cpuPercent` sums the lifetime CPU averages of live descendants
and their parent (100 per busy core). RSS can count shared pages more than once. Compare both
figures with the progress between samples when a runner disconnects.

## How to run

```sh
npm run test:mutation:security
node scripts/run-security-mutation-suite.mjs --part stores-1
npm run test:mutation:debug-launch-security
```

The first command is the complete regression, all parts one after the other. The second measures one
part. The third is the focused 100-percent debug-launch proof for local repair loops.

The general parts write an HTML report to `reports/mutation/security/index.html`, so the last one
stays; the JSON reports are in `reports/mutation/parts/`. Temporary worktrees and reports are
ignored by Git and ESLint. On a four-core machine the general configuration starts three runners
(75 percent) and debug-launch starts two (50 percent). Each runner and its test process used 1.6 GB
in an earlier measurement. Five parts distribute the same whole debug-launch sources across ten
worker slots. The verdict requires each planned source in its assigned report with mutants and
matching source text. The focused Stryker test matrix keeps the hermetic `keiko-sandbox` unit tests
but intentionally excludes
`packages/keiko-sandbox/src/egress.test.ts`: that file is a live host-network proof for the regular
sandbox CI job, and its nested isolation backend can fail closed before printing the expected
`BLOCKED`/`TIMEOUT` marker inside Stryker worker sandboxes. Excluding it from mutation testing does
not weaken the runtime gate; the normal `@oscharko-dev/keiko-sandbox` test job still executes the
live proof.

The same class applies to
`packages/keiko-server/src/coding-runtime/productionOpenCodeBackend.functional.test.ts`. That file
drives a scripted OpenCode child, a loopback BFF, and a model-gateway round-trip. Nested process
isolation inside Stryker workers fails closed (`functional-scenario-failed`) before the dry-run can
score mutants (#3349). A `!`-prefixed `testFiles` entry _does_ negate in minimatch, but Stryker
OR-combines each `testFiles` entry over the whole tree, so a `!` entry cannot subtract — it would
select almost every test. `ignorePatterns` with a `**` glob hangs the full-tree crawl, so the
coding-runtime glob is
`**/!(*.functional).test.ts`: hermetic unit tests stay in the matrix and the functional pipeline
never enters the dry-run. The ordinary vitest job still executes the functional proof.

## Thresholds

| Level              | Score |
| ------------------ | ----- |
| target (`high`)    | 90 %  |
| warning (`low`)    | 80 %  |
| repository ratchet | 80 %  |

The target remains at least 90 percent and the hard target remains 80 percent. The first complete
run on 2026-07-11 established that the pre-existing critical scope starts at 61.66 percent, with
591 survivors and 126 no-coverage mutants. That debt is recorded by exact, location-bound
fingerprints in [`security-mutation-baseline.json`](security-mutation-baseline.json); it is not
reclassified as acceptable quality.

Until the remediation reaches 80 percent, every complete run is guarded by a fail-closed ratchet:

- the aggregate score may not decrease;
- survivor and no-coverage counts may not increase;
- no new survivor or no-coverage fingerprint is allowed;
- removing existing debt is accepted without rewriting the baseline downward.

A focused pre-publication run for changed critical production code is stricter: it must score at
least 80 percent and have zero surviving and zero no-coverage mutants. A numerical aggregate never
excuses a new mutant in a trust-boundary, redaction, secret, authority, integrity, or merge decision.

The dedicated debug-launch configuration has no historical-debt allowance: the repository-owned
`check:mutation:debug-launch` ratchet requires a 100 percent score, zero surviving mutants, and zero
no-coverage mutants. Stryker's native `break` value is also 100, so direct focused runs fail at the
same boundary. The suite orchestrator does not short-circuit on that exit: Stryker writes the JSON
report before applying its threshold, and `run-security-mutation-suite.mjs` still executes both
repository-owned ratchets and names every failed one.

`coverageAnalysis: "perTest"` limits each mutant to tests that cover it after the focused security
test matrix has run. The Vitest runner's `related` discovery is intentionally disabled for this
gate: these trust-boundary tests often exercise routes, stores, and gateways indirectly, and related
test discovery can otherwise produce no covering tests for changed security code. Stryker emits
machine-readable JSON; `scripts/check-mutation-quality.mjs` is the authoritative ratchet/scoped
decision. The script also fails a report that has mutants and coverage but zero killed or timed-out
mutants, because that shape is an instrumentation failure rather than meaningful test-quality
evidence.
The repository-owned decision therefore evaluates historical fingerprints and current results even
when Stryker's native threshold has already rejected the focused run.

Static module-initialization mutants are excluded because Stryker cannot reliably activate them
after an ESM module has been cached by a reused Vitest worker. Exact required-check names, immutable
producer IDs, event dispatch tables, and exported worker wiring remain asserted by ordinary tests;
all runtime trust and merge decisions remain mutation-tested.

## Supply-chain policy

Stryker remains permitted only while npm audit, OSV, Dependency Review, Socket, lockfile integrity,
and provenance evidence remain acceptable. The current transitive Socket findings are documented
in [`supply-chain-risk-acceptances.json`](supply-chain-risk-acceptances.json). Each acceptance is
bound to an exact package version and integrity digest; the repository test fails closed when the
lockfile changes, so an upgrade cannot inherit an old decision.

## Extending the scope

Add the smallest security-relevant production files to `mutate` and the corresponding path family
to `scripts/check-mutation-scope.mjs`. Add behavioural tests that kill all relevant mutants, then
run the complete configuration locally. Do not lower thresholds or add mutation/coverage ignore
comments to make a change pass.
