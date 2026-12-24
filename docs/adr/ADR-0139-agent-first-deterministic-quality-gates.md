# ADR-0139: Agent-first deterministic quality gates

## Status

Accepted (2026-07-16); amended for the local-only #3347 diagnostic on 2026-09-01; amended
2026-09-03 to make required pull-request Sonar analysis dev-equivalent and non-incremental.

## Amends

- [ADR-0135](ADR-0135-deterministic-dev-delivery-and-keiko-for-quality.md) — keeps the bounded
  delivery envelope, direct-check merge authority, and advisory classification, and re-partitions
  _which_ verifications run inside the pull-request critical path.
- [ADR-0042](ADR-0042-editor-architecture.md) D3.6 performance budgets stay authoritative and
  unchanged; this record only moves _where_ wall-clock budgets are enforced.

## Context

Keiko is delivered predominantly by autonomous coding agents inside human-validated authority
envelopes (ADR-0129, ADR-0135). The Foundation-wave integration (PR #2463) produced hard evidence
that the gate _cost model_ — not the gate _strictness_ — was misfitted to that delivery mode:

1. **Whole-tree evidence binding.** The committed D12 performance comparison bound its
   `sourceTreeSha256` to effectively every tracked path (`packages/`, `scripts/`, `tests/`,
   `.github/workflows/`, `src/`). Any commit — including changes to scripts that are never loaded
   by the measured product — invalidated the evidence and forced a ~2 h Linux paired-measurement
   regeneration. Combined with the strict "branch up to date with `dev`" requirement, an active
   integration branch turned this into an unbounded regenerate/merge race: four regenerations were
   required in one integration, of which exactly one was caused by a change to the measured
   product.
2. **Non-deterministic assertions in required checks.** The required `ui` job executed single-shot
   wall-clock budgets (`stop p75 ≤ 200 ms`, `max long task ≤ 50 ms`) on shared two-core runners,
   with a session-wide `PerformanceObserver` that was never scoped to the measured window. The
   identical suite passes reproducibly on controlled hardware. The repository's own policy already
   states that hosted-runner performance evidence runs outside the PR critical path; the required
   path had drifted from that policy.
3. **Local/CI asymmetry.** `npm run agent:pre-pr` did not cover everything the required checks
   execute (e.g. the packaging smoke's shell-spawn guardrail), so agents discovered CI-only gates
   only after pushing — the exact failure mode the local-first policy exists to prevent.
4. **Repeat cost.** The pre-PR gate is fail-fast and non-incremental: a one-line fix to a test file
   re-ran ~65 minutes of checks whose inputs had not changed.
5. **External-service outages as code failures.** A SonarCloud-side HTTP 504 during JRE
   provisioning consumed a required check and demanded a manual re-run.

The corrective direction is not weaker gates. The gates caught four real defects during the same
integration. The direction is: **deterministic checks become cheap and non-repeating; inherently
noisy measurements move to controlled contexts with scheduled automation.**

## Decision

### D1 — The required PR path is deterministic by construction

A check may be GitHub-required for `dev` integration only if it is deterministic for a given
source tree: type checking, linting, formatting, hermetic unit/integration tests, coverage
ratchets, architecture rules, static security scans, packaging smokes, bounded-behaviour e2e
assertions (caps, counts, markers, redaction), and validation of committed evidence documents.
Authoritative wall-clock verdicts (latency percentiles, long-task ceilings, memory-over-time) are
enforced only against controlled measurement evidence. The official D12 producer records the full
samples and the evidence gate judges their budgets; ADR-0156 D1/D6 supersedes the former producer
assertions and scheduled measurement. The scheduled workflow checks drift, not a hosted clock. Stop latency begins at the actual pointer
activation and ends after the stop request has settled, terminal SSE has arrived, and the terminal
UI has painted. A received response must be HTTP 200 and complete; an invalidated request may instead
settle with the browser's explicit `net::ERR_ABORTED`, because the terminal stream event advances
the existing session fence and cancels obsolete requests. Other transport failures do not qualify.
The witness subscribes to the exact request's `requestfinished` or `requestfailed` event before
dispatch. It does not wait on `Response.finished()`: that separate observation promise can remain
pending after headers and cancellation, even though the request has emitted its terminal event.
The authoritative stopped/evicted server projection remains a separate mandatory assertion. The
request witness runs independently of that assertion's polling; polling delay is test overhead,
not product latency. Request settlement, terminal SSE, painted terminal UI, the server-state proof
and the 200 ms budget remain mandatory.
In required-runner context the same specs still verify their bounded-cap composition (byte,
marker, retained-entry, and variable caps) but reduce the repeated latency-sampling loops that feed
percentiles — a full ten-sample stop/flood loop can exceed the E2E timeout on a shared two-core
runner even when nothing regressed. A shared-runner scheduling spike can therefore neither fail a
budget assertion nor time out an integration. The budgets themselves are unchanged and continue to
be enforced deterministically at PR time through the committed D12 evidence document, which was
measured under the controlled environment with the full sample count.

Separately, focused developer pre-flight regression pins run in the version-pinned local Linux
gate container, outside every required CI context. `npm run gates:local:performance` runs the
workspace-pattern algorithm pin and the physical-line public-handler pin sequentially, setting
`KEIKO_ENFORCE_WALL_CLOCK_BUDGETS=1` only for those child processes. The latter measures the actual
handler, workspace file reads and Activity Log with a bounded provider fixture; it is not a
pure-CPU benchmark or a live-model measurement. Ordinary tests retain the exact source content,
path admission, source-currentness checks and body-free work ceilings, with no whole-case skip.
The controlled handler child uses the same coverage configuration and unchanged 5000 ms budget.
These checks must run on an idle machine before delivery; the local gate propagates either child
failure. They do not produce D12 evidence, confer a hosted integration verdict, or replace the
official performance evidence. This allowance keeps both the 1000 ms algorithm pin and the
5000 ms handler pin enforced without letting shared-runner scheduling decide them.

### D2 — Performance evidence binds the measured product, not the repository

`sourceTreeSha256` for editor performance evidence is computed over the measured surfaces only:
the editor and UI packages, the server editor subsystem, the shared contracts package, the runtime entry wiring (`src/`), the root lockfile, and the TypeScript configuration (package.json itself is not a subject; a build-script change that alters the bundle is caught by the deterministic bundle-evidence rebuild). The D12 measurement toolchain keeps its
own dedicated digest (`measurementHarnessSha256`) exactly as before. Paths that cannot alter the
measured product — repository tooling under `scripts/` outside the toolchain list, workflows,
non-e2e tests, documentation — no longer invalidate evidence. Freshness stays fail-closed: stale,
tampered, dirty, or non-canonical evidence is still rejected; what changes is that "stale" now
means "the measured product changed", not "any file changed".

### D3 — Scheduled automation owns evidence drift; agents own evidence causality

A scheduled workflow (`nightly-perf-evidence`) re-runs the official D12 producer against the
pinned baseline on a clean Linux environment. If the refreshed document differs from the committed
one, the workflow opens a bot pull request through the normal required-check path (API-signed
commits, no gate bypass). Pull-request agents regenerate evidence only when their own change
touches a measured surface (D2; superseded by D10 — since 2026-07-19 only a measurement-toolchain
edit regenerates in-flight) — using the repository-provided
one-command producer wrapper (`npm run perf:evidence:regen`), which encodes the container
orchestration (pinned Node/npm image, bubblewrap, Playwright provisioning, baseline checkout,
independent re-validation) so the procedure is reproducible and not session folklore.

### D4 — Local-first parity is mechanical, and iteration is incremental

> Superseded (2026-07-19): [ADR-0145](ADR-0145-retire-the-agent-pre-pr-aggregate-gate.md) retires
> the `agent:pre-pr` aggregate wrapper this decision introduced; the underlying deterministic
> checks and the required CI matrix remain unchanged.

Every deterministic required check is represented as a step of `npm run agent:pre-pr`, including
the packaging shell-spawn guardrail and the installable-package smoke (platform-skipped where the
authoritative platform is Linux, with the container path documented). The pre-PR gate maintains a
content-addressed step cache (`.agent/pre-pr-cache.json`): each step declares its input scope, and
a step re-runs only when the content hash of its inputs changes. Cache entries record the input
digest and the step's last verdict; `--no-cache` bypasses the cache (diff scoping still applies —
combine with `--full` to force complete re-execution), and CI never uses the cache.
This turns the fix-iteration loop from ~65 minutes into minutes without removing any check.

The gate is additionally diff-scoped by default: it computes the change set versus the
integration base and runs only the steps whose declared input scope that change set intersects,
reporting every out-of-scope step visibly with its reason (steps without a declared scope always
run, and a cache group runs as one unit). Agents iterate in fresh worktrees where the step cache
starts cold, so content addressing alone still paid the full matrix once per session; scoping
makes the first run proportional to the change as well. `--full` restores the complete sequence,
and the required CI run on the pull request remains the authoritative full matrix — scoping moves
local verification effort, never the enforcement bar.

"Full matrix" includes the analysis surface inside each required check. SonarCloud's default PR
sensor cache previously made that sentence false: the workflow ran, but its JavaScript/TypeScript
analyzer freshly processed only changed files and could miss a full-tree warning that appeared on
the subsequent `dev` push. Required Sonar scans therefore disable the analysis cache and the
scanner-log validator proves full-project breadth before accepting the result.

The matrix also shares one immutable integration subject. Full-tree lanes check out `github.sha`
and run the repository's merge-candidate consistency script immediately after Node setup and before
any other repository command. It verifies that the checked-out PR merge commit is clean and that
its parents exactly match the event base and head. This is not adversarial isolation from a
candidate-controlled workflow; branch protection, workflow-change review, and exact-current-head
required checks own that trust boundary. Combined with strict required-status-check branch
protection, concurrent agents are serialized by GitHub's candidate invalidation and re-check
semantics rather than by post-merge agent monitoring.

CI admits `pull_request` events only while the event's pull request is `open`. Metadata edits
after closure or merge have no live merge candidate: GitHub may check out the signed squash
commit on `dev` while retaining the old PR base/head. Every CI candidate job, including the
aggregate, rejects that lifecycle before checkout. The strict merge-candidate verifier is unchanged.
Open/synchronize/reopen/ready events, merge groups, protected pushes and manual dispatch run fresh
required checks. Since #4931 an edit of an open pull request runs `workflow hygiene` only, which
judges the title, the description and the base branch (ADR-0178 D6). The e2e wiring inventory
models a live PR explicitly; unknown conditions continue to fail closed (#4042).

### D5 — Static guards prefer precision to suppression

Guardrail scanners must not require suppression markers for provably safe constructs. The
shell-spawn guardrail's pattern is corrected so `shell: false` (in any spacing) never matches,
via a lookahead anchored before whitespace consumption; `SECURITY-SHELL-OK:` markers remain
reserved for genuine `shell: true` usages with their justification. False-positive fixes of this
class are treated as gate defects, not as occasions for suppression comments.

### D6 — External-service steps retry before they fail

Required steps that call external services (SonarCloud scanner provisioning and analysis
submission, npm's shipped-dependency audit endpoint, and the artifact service that hands a release
tree from one job to the next) wrap the call in bounded retry. The scanner and audit calls wait
between attempts; the artifact download runs a second bounded attempt at once after the first one
timed out and its partial download was discarded. A persistent outage still fails closed — availability of the review product remains a
quality property (ADR-0135 D4) — but a transient network failure or 5xx no longer consumes an
integration attempt. Audit retries preserve npm's original non-zero advisory verdict and bound
npm's own fetch timeout so all three permitted attempts fit inside the job timeout. The
coverage/Sonar job has a 150-minute timeout and bounds each scanner attempt at 45 minutes: full
scans on `dev` measured 18 to 34 minutes (2026-11-30 to 2026-12-11), and the former 50-minute job
bound, sized for 15-minute scans, killed a slow first attempt on 2026-12-11 and turned `dev` red
after a green pull request. An attempt that outlives its bound exits 124 and is retried; three
attempts with 30- and 60-second backoff fit the job bound, so it includes the designed worst case
rather than terminating the final permitted attempt.
The analysis report upload has its own bound: `sonar.scanner.socketTimeout=300` in
`sonar-project.properties`, because the roughly 89 MB report outgrew the scanner's 60-second default
on 2026-11-27 and turned three dev runs red on a clean analysis; a persistent outage still fails
closed. Scanner 8.1 reports the former `sonar.ws.timeout` key with a deprecation WARN, which the
full-analysis log check rejects, so `scripts/sonar-analysis-scope.mjs` refuses deprecated scanner
keys before a pull request can carry one to `dev`.
The scanner loop also retries a 5xx from any SonarCloud endpoint and a request timeout: on
2026-12-04 an HTTP 500 from the architecture endpoint failed the compute task of a clean analysis
and turned `dev` red. A Node.js heap exhaustion repeats on every attempt and is not retried.
An artifact download is bounded per attempt with `timeout-minutes` and attempted twice, because
`actions/download-artifact` retries only a stream that stays silent for 30 seconds: on 2026-12-10 a
958 MB tree that normally arrives in under a minute trickled for 23 minutes and the qualification
job ran out of its budget. The first attempt runs with `continue-on-error`, its partial download is
discarded, and the second attempt is the last; its failure fails the job.

### D7 — Merge-queue readiness removes the up-to-date race

All required workflows also trigger on `merge_group` so that GitHub's merge queue can validate the
true integration result once, serially, instead of every open branch re-validating against a
moving `dev`. Enabling the queue itself is a branch-protection change and stays a human decision;
with D2 in place the evidence source-tree binding remains valid across queue integration whenever
the queued merge does not alter measured surfaces, and the scheduled refresh (D3) corrects the
residual drift.

### D8 — The scanner-log gate proves warnings and full-analysis breadth

`check-sonar-analysis-log.mjs` fails closed on any scanner `WARN`/`ERROR`, with one precisely
scoped exception: `File '<path>' was detected as changed but without having changed lines`. This
warning is SCM metadata — SonarCloud's git blame attributed zero changed lines to a file that is
still in the changed-file set, which is routine when pull-request analysis runs against the GitHub
merge ref. It carries no rule, coverage, or rating signal, and the SonarCloud quality gate keeps
enforcing all of those independently. The exemption matches only that exact wording, so every other
warning — including any real SCM failure such as a missing revision — still fails the gate.

The same direct CLI invocation uses `--require-full-analysis`. It requires exactly zero JavaScript/
TypeScript cache hits, one complete cache-miss receipt, a completed source set, and an explicit
80-percent floor against the indexed-file inventory for both fresh inventories. Architecture proof
binds the combined receipt total to SonarJasmin's plan when that plan is emitted and requires each
receipt independently to be complete, so offsetting `51/50` and `49/50` receipts cannot pass by
summing to `100/100`. Scanner `8.1.0.6389` PR analysis can omit the plan while still running both
full architecture sensors. In that shape, and only when no plan or legacy UDG inventory exists, the
gate requires a closed producer-consumer lifecycle: the separately verified full fresh JS/TS
inventory must complete before exactly one `JsArchitectureSensor` and one `TsArchitectureSensor`
run in order; each sensor must discover exactly one matching language-specific UDG location, read
that producer directory, load exactly its complete positive inventory, and finish before the
architecture upload receipt and scanner success. Additional, off-sensor, mismatched, malformed, or
out-of-order receipts fail closed. No ratio approximates UDG breadth because Sonar does not produce
a UDG for every analyzed source file. Generic scanner success is never architecture evidence. The
receipt grammar is recorded against scanner CLI `8.1.0.6389` and hosted plugin `13.8.0.44569`;
future hosted wording or analyzer changes fail closed until the parser and fixtures are
deliberately updated.

### D9 — D12 binds dependency state per revision

The pinned baseline and candidate are each provisioned from the exact `package-lock.json` at their
respective commit. The execution manifest and immutable comparison bind both digests by revision;
every raw measurement and bundle input must match the digest for the revision it measured. Runtime,
browser, hardware, warm-up, and measurement-toolchain provenance must still match across revisions.
This makes dependency changes part of the measured candidate while preserving the exact pinned
baseline. Requiring both commits to have an identical lockfile would deadlock the first dependency
change after a baseline was pinned; substituting either lockfile into the other checkout would no
longer measure an exact commit. Both failure modes are therefore rejected.

The pinned baseline is identified by exact commit and by the source-tree and lockfile digests the
evidence independently re-derives; it does not need to be a Git ancestor of the candidate. This keeps
the same D12 reference usable after squash-only integrations without weakening the trust boundary:
the producer still refuses a dirty baseline checkout, a baseline checkout at any commit other than
the pin, or a document whose pinned-baseline digest no longer matches the checked-out baseline.

### D10 — The pull-request lane checks evidence integrity; the regeneration lane owns source freshness

D2 narrowed the performance subject; in practice the subject still spans surfaces broad enough
(the whole UI and contracts packages plus the root lockfile) that unrelated merged work invalidated
committed timing evidence several times per day, and every invalidation demanded a ~35-minute
Linux re-measurement from whichever pull request happened to be open — an unwinnable race against
integration velocity that measured nothing new about the pull request itself.

The freshness gate therefore runs in two modes. The pull-request lane (default,
`check:perf-evidence:editor` in CI and `agent:pre-pr`) validates evidence integrity: canonical
structure, budgets, stamps, the pinned-baseline anchor digest, and the measurement-toolchain
digest (changing the ruler still requires re-measuring, on the pull request that changes it). It
no longer requires the recorded source tree, the current lockfile, or a clean subject working tree
to match HEAD. The regeneration lane (`--enforce-source-freshness`, asserted by
`perf:evidence:regen` immediately after producing evidence, where the tree matches by
construction) enforces the full exact-tree contract unchanged. The measurement-toolchain digest
itself binds only files that shape produced measurements — producers, the checker the producer
self-check imports, the measuring specs, their configs, fixtures, and support; pure harness
consumers (unit tests, static spec-structure tests) are not part of the digest, so editing a test
never forces a re-measurement.

**Amendment 2026-12-17 (#4808, owner decision):** the integrity check no longer runs on pull
requests or merge groups. The ruler check on a pull request was the most frequent red `ui` step and
still forced re-measurements mid-review. Committed performance evidence (editor D12, workspace,
coding runtime, tool catalog) is judged by `prepack` when the release tarball is staged (base ref
empty, so the toolchain digest is evaluated unconditionally); a push to `dev` usually reuses the pull
request's `ui` evidence (ADR-0178) and does not judge it, and the nightly lane reports drift first. A pull request that moves a
ruler therefore merges, and the re-measurement is owed before the next release.

**Amendment 2026-12-18 (owner decision, after the 1.5.19 publish stopped on a stale editor
toolchain digest):** the release-cut pull request, the one that changes the root package version,
judges every check that otherwise first runs in the release path and fails on the same checks
`prepack` runs (`scripts/check-release-pr-evidence.mjs`, `ui` job). Every other pull request runs the same
deterministic checks for a warning annotation only, so an ordinary pull request that moves a ruler
still merges. `scripts/__tests__/release-pr-evidence.test.mjs` derives the release-only set from
`release.yml`, `prepack` and the pull-request workflows and fails when a new release-only check is
not judged there.

Per-pull-request performance protection does not regress: the deterministic bundle gates
(`check:editor-release-evidence`, `check:editor-bundle-size`) rebuild the shipped editor on every
pull request and fail on any change to what users load, and the scheduled nightly lane (D3)
re-measures `dev` daily and fails loudly on a budget breach. Timing evidence may lag `dev` by at
most one nightly cycle; it can no longer be silently wrong, hand-edited, or measured with a
different toolchain. This supersedes the D2/D3 expectation that a pull request touching a measured
surface regenerates timing evidence in-flight.

### D11 — Coding-runtime performance has a native reference and its own ruler (#2952)

The coding runtime has its own performance target, calibration, and measured document. Its
deterministic pull-request judge is `check:perf-evidence:coding-runtime`. It validates the closed,
body-free schema, canonical bytes, sample-derived aggregates, reviewed calibration anchor, measured
budgets, and the ruler digest when the current diff moved that ruler. It does not start a sidecar
or assert a hosted runner's wall clock. An unresolved diff base enforces ruler freshness.

The native producer, `perf:evidence:coding-runtime`, exercises production discovery of the approved
macOS arm64 OpenCode payload, the native supervisor, real managed Git workspaces, authenticated
mounted HTTP routes, and the protected activity channel. Only the provider response is a bounded,
deterministic fixture. The recorded class is functional performance evidence; it does not qualify a
live model, a platform signature, or the complete release journey. Cold start means a new sidecar
process and new runtime state, with operating-system caches left intact. Readiness is the public
preflight request; first byte is the first runtime SSE data frame, including its initial replay;
bounded throughput measures the fixed streamed response through native completion and separately
requires exact output delivery in the authenticated channel.

This target uses a dedicated, explicitly stamped native macOS arm64 reference. It must not inherit
the editor's Linux container numbers or compare them with hosted Linux/macOS measurements. Two
warmups precede thirty retained samples. Initial p95 ceilings derive mechanically from each
metric's observed maximum plus its full observed range; all samples remain in the calibration.
The frozen calibration digest and derived ceilings live in the reviewed budget document. Regular
generation never changes them. Recalibration is a separate, explicit review of the ruler and
reference class, not an automatic response to a regression. The evidence judge remains responsible
for overruns after the producer writes trustworthy measurements (ADR-0156 D1/D5).

The producer refuses dirty or changing measured inputs. The reference/release judge adds
`--enforce-source-freshness`; scheduled hosted automation checks drift and reports the native
regeneration command rather than producing incomparable timings. ADR-0162 applies unchanged:
`--report-subject-drift` reports source-tree and candidate-lockfile drift as advisories only when
full source evaluation is enabled; dirty inputs, ruler drift and evidence defects remain fatal.
The measured subject includes
the server and its production package dependencies, entry wiring, native helpers, TypeScript
configuration and lockfile. UI/editor sources, tests and documentation are excluded; imported
fixture support and measurement scripts are bound by the separate ruler digest. The complete
procedure and artifact locations are in [the performance runbook](../qa/perf-evidence.md).

## Invariants that do not change

Performance budgets, coverage ratchet floors and per-file floors, architecture and trust-boundary
rules, evidence redaction, signed commits, fail-closed behaviour on invalid authority or tampered
evidence, the advisory (non-required) status of unbounded analyses, and the ADR-0135 delivery
envelope all remain exactly as governed. This record moves _where_ and _how often_ verifications
execute; it does not lower any threshold.

## Consequences

- Unrelated `dev` movement no longer invalidates performance evidence; since D10 the
  regenerate/merge race is gone entirely — editor and non-editor work alike trigger no per-PR
  regeneration, and only a measurement-toolchain edit re-measures in-flight.
- Required checks become reproducible for agents: a red required check implies a real defect in
  the change (or a gate defect to be fixed at the gate), never runner weather.
- The scheduled workflow adds one nightly Linux run and occasional bot pull requests.
- The pre-PR cache introduces declared input scopes per step; an over-narrow scope could skip a
  necessary re-run, so scopes are deliberately conservative and the cache is content-addressed,
  versioned, and disabled in CI.
