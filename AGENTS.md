# AGENTS.md — Working on Keiko

The shared contract for every contributor and every agent (Claude Code, Codex, Cursor, …). Read it
before you touch code. §3 says when a change is done, §11 how the team works.

This file holds only rules every change must respect. Where a gate, test or script already enforces
a rule, this file names the gate instead of restating it. Detail lives in
[`docs/owner-decisions.md`](docs/owner-decisions.md) (long form of the owner decisions in §1),
[`docs/observability/operation-notes.md`](docs/observability/operation-notes.md) (what each Activity
Log operation records), [`docs/feature-contracts.md`](docs/feature-contracts.md) (per-feature
contracts), and the ADRs in
[`docs/adr/`](docs/adr/). A change to such behaviour updates that document, not this one.

**Working, clean, secure, verified code is authoritative.** ADRs are guardrails and memory, not
executable truth. When verified safe behaviour contradicts an ADR, fix the code and update the
affected ADR sections in the same change; never defend a defect with an ADR, and do not write a
"superseding" ADR just to repair outdated text. `AGENTS.md`, [`CONTRIBUTING.md`](CONTRIBUTING.md)
and the ADRs converge in the same change.

---

## 1. What Keiko is (and the one rule you cannot break)

Keiko is a **governed, local-first agentic workspace** for regulated engineering and knowledge
work: a TypeScript monorepo (npm workspaces, Node >=26.13.1 <27). The product bundle contains both
connectors; a separate npm distribution provides standalone Jira and GitHub MCP servers (ADR-0186).

**The human-control invariant — non-negotiable:**

> A local human selects or accepts the task, autonomy mode, and Authority Envelope within the
> server-owned deployment ceiling. Keiko may then act inside that validated, bounded authority
> without per-action approval when policy says `allowed`. For accepted repository work targeting
> `dev`, agents may commit, push their feature branch, and maintain the pull request. Only the
> repository owner account `oscharko` and the integrator account `HendrikD2005` may authorize and
> execute integration into `dev`, including enabling native auto-merge. Agents acting under that
> account operate within the owner's explicit authorization. Integration additionally requires the
> app-bound required checks to succeed on the exact current head and every review conversation to
> be resolved. Direct pushes to `dev`, force pushes, gate bypasses, and authority widening remain
> denied or separately approved. Manifest-producing surfaces emit **redacted** evidence for
> deterministic gate evaluation.

That delivery sentence governs Keiko's own `dev` branch (ADR-0135). It is no promise for the
end-user Governed Merge Gateway, which keeps an explicit, approval-gated merge and no autonomous
auto-merge (ADR-0087).

Three user-facing modes (ADR-0129, ADR-0124, ADR-0125, ADR-0135, ADR-0138):

- **Ask for approval** (`governed-assist`): reads and planning; asks before workspace edits,
  commands, external files, internet use or delivery.
- **Supervised workspace** (`supervised-coding`): routine contained edits, vetted commands and
  verification; asks before risky contained work, external files, internet use or delivery.
- **Full access** (`autonomous-delivery`): file and internet work inside the validated Authority
  Envelope without per-action approval. `allowed` is a ceiling: a surface still needs an implemented
  execution path (ADR-0138 D4).

Hard denials hold in every mode and fail closed: invalid or expired authority, workspace escape,
denied sensitive paths, secret exfiltration, unsupported actions, exhausted budgets, platform
restrictions.

Therefore:

- **Never** weaken a trust boundary, redaction or a governance gate to make something pass. If a
  gate blocks you, the gate is usually right.
- Secrets stay out of code, logs, evidence, config and tests. Evidence and diagnostics are
  body-free: counts, hashes, redacted summaries.
- Every runtime change ships its own body-free Activity Log evidence, and the log is what you read
  first when you debug (§8).

### Standing owner decisions

Binding. Read the long form in [`docs/owner-decisions.md`](docs/owner-decisions.md) before you
change the area.

- **Models:** an activated model survives restarts and updates and is restored without any model
  request until its connection changes, Deactivate or a proven failure (ADR-0171 D2).
- **Coding modes:** all three offered; ceiling `autonomous-delivery`, default **Ask for approval**;
  repositories are read only through Keiko's Maven/npm relay (ADR-0124 D2, ADR-0184 D6).
- **Editor:** human-operated only; its agent surfaces stay retired (ADR-0061).
- **No work-ending limits:** slow gateways and MCP servers are waited for while alive (retry only
  retryable pre-content failures; calm wait notice, never an alarm); no prompt-token cap; runs and
  turns get 480 min and 10,000 tool calls; a bound stays only for memory, security, the context
  window or a runaway loop; trimming is shown; never lower a raised default.
- **No check run is not a failed run;** failed checks and spent budgets still fail (ADR-0137).
- **Attachments:** every document format; a model that cannot read one gets its text from the
  attachment reader; images need an image model; an SVG goes as text.
- **Tool calls** show input, output and error in the UI, never in logs or evidence (ADR-0137).
- **Workspace:** zoom in the header, no launcher or "New window", windows from the left rail, up to
  `KEIKO_PARALLEL_SESSION_LIMIT` (default 5) Chats and Workbenches (ADR-0187).
- **Keiko never works in its own folders**, any folder inside or around them, or a project's
  `.keiko`; one predicate decides it for every path, and a first start shows setup hints, not errors (#4847, #4848).
- **Git window:** a person pushes and opens a pull request there without a run, after one
  confirmation; `KEIKO_GIT_PUSH=off` forbids it there, in Chat and in runs (ADR-0085 D7).
- **Knowledge Pods:** local, no sharing; connections only in the Knowledge Pods hub (ADR-0128 D2).
- **Memory:** off without a stored **Allow memory** decision (`memory-enablement.ts`); a clear
  "Merke dir"/"Vergiss das" acts at once after the hard denials; memory logic
  stays in `keiko-memory-*` / `memory-*.ts`, never in the chat path (ADR-0146 D4e, #4637).
- **Hidden surfaces:** MemoriaViva, Prompt Enhancer, Quality Intelligence and Figma Snapshot stay out
  of the interface until re-decided before 2.0 (`INTERFACE_HIDDEN_WINDOW_TYPES`, #4846).
- **Colours:** red only for real failures, data loss or security risk; blocked is never red; setup
  states are calm hints; two named exceptions: slow on the speed gauge, and
  removed diff lines (`design-system/messages.html#mapping`).
- **Answer language:** the question's, via `ANSWER_LANGUAGE_RULE` (ADR-0107 D4).
- **Integration and releases:** `oscharko` and `HendrikD2005` integrate; releases and review
  dismissal stay with `oscharko`; release policy in §11.
- **Linux** is a community tier: no parity promise, no archive, but red Linux CI is fixed (ADR-0183).
- **Packages:** never modify the folder payloads, let them install anything, run an install script
  or weaken download checks; keep the dot before the form in asset names; portable updates need
  no Apple Developer subscription (ADR-0121 D7, D9).
- **Redaction:** content loses only the credential floor by default (`KEIKO_CONTENT_REDACTION=on`
  for strict); evidence, audit and memory proposals stay strict; source redaction keeps syntax but
  never exempts credentials, and a failed projection is unavailable evidence; the Activity Log
  carries no personal data (ADR-0003 D7, ADR-0022).
- **Failed-check logs** follow GitHub's one redirect over HTTPS, without credential, through
  governed egress, reading only the bounded end (ADR-0128 D3).
- **Also binding:** the native browser launcher and layout binding (ADR-0027).

---

## 2. Setup and the commands you will actually run

```bash
npm install               # all workspaces from the single root lockfile (npm only, no other lockfile)
npm run provision:usearch # ONCE per checkout — without it `npm test` is red on purpose
npm run provision:ripgrep # ONCE per checkout for the coding runtime's search tools
npm run build             # build:packages (tsc -b) then the root build
npm run dev:start         # BFF + UI on one loopback URL, port 1983 or the next free one
npm run dev:stop
```

`npm test --workspace <pkg>` needs a prior `npm run build:packages`; root `npm test` does it once.
Toolchain details: [`docs/runtime-toolchain.md`](docs/runtime-toolchain.md).

---

## 3. The green bar — how to know a change is actually done

A change is done only when the gates that apply to it pass. **Heavy checks run once, at the very
end**, when the pull request is complete: while you work, run only the light checks (`typecheck`,
`lint`, `format:check` and the targeted tests of the files you changed). The full suites, e2e,
evidence regeneration and anything that needs Docker run once at the end, in GitHub CI or once
locally, never per step or per push; the quick check before a push (`npm run check:before-push`) runs
the suites of the packages a change reaches. `gates:sonar` runs once locally, because no workflow runs it.
CI is the final arbiter, never your test loop. The independent review before every push (§11) stays.

> **`npm test` (vitest) does NOT type-check or lint.** Run them separately, every time.

```bash
# while you work
npm run typecheck
npm run lint             # zero warnings, packages + root + keiko-ui
npm run format:check
npm run verify:generated # catalogs, inventories, counts; the pre-push hook and CI run it too
# once at the end
npm test
npm run arch:check
npm run arch:check:negative
npm run gates:sonar      # every pull request with code: the real SonarJS analyzer
```

`npm run gates:sonar` is mandatory because the `ci` plugin step lacks many analyzer rules
([`docs/qa/local-sonar.md`](docs/qa/local-sonar.md)). `npm run ci:local` runs the pull
request's own workflow jobs on your machine before a push and names what only GitHub can check
([`docs/qa/local-ci.md`](docs/qa/local-ci.md)).

When a required CI gate goes red, reproduce that exact failure locally before pushing a fix: rerun
only that gate, also when it is a heavy one. Report
only runs you actually executed; if a gate cannot run locally, say so in the PR. Never replace
CI/Linux evidence with macOS values unless the repository documents macOS as authoritative.

### When you touched these areas, also run

Once at the end of the pull request, like the full suites; a light one may run earlier.

| You changed…                                    | Also run                                                                                                                                                                                                                                                 |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Anything under `packages/keiko-ui/`             | `npm run typecheck --workspace @oscharko-dev/keiko-ui`, `npm run lint --workspace @oscharko-dev/keiko-ui`, `npm run test:coverage:ui`, `npm run check:editor-release-evidence`, and `npm run check:update-ui-evidence` when a source it declares changed |
| A package's **public exports** / a new package  | `npm run check:package-surface:assembled` (read §9 first)                                                                                                                                                                                                |
| Retrieval / RAG / grounding                     | `check:retrieval-quality`, `check:grounded-retrieval-quality`, `check:grounded-faithfulness`                                                                                                                                                             |
| Workspace pattern or symbol-line grounding      | `npm run gates:local:performance` on an idle machine; no hosted run judges these time limits                                                                                                                                                             |
| Context lanes / compaction                      | `check:context-quality`                                                                                                                                                                                                                                  |
| Server error handling / diagnostics             | `check:error-observability`                                                                                                                                                                                                                              |
| A new or changed activity-log line or `op`      | `npm run generate:op-catalog`, then `npm run check:activity-log` (§8)                                                                                                                                                                                    |
| An ADR (added/renumbered)                       | `npm run check:adr-index`                                                                                                                                                                                                                                |
| Anything under `tests/e2e/` — including an edit | `npm run check:e2e-suite-wiring` after `npm run build:packages`                                                                                                                                                                                          |
| The ESLint toolchain or `eslint.config.*`       | `npm run check:eslint-lane` and `npm run check:dependency-hygiene`                                                                                                                                                                                       |
| Any file under `.github/workflows/`             | **`npm run list:workflow-consumers` FIRST**, then `npm run check:zizmor-anchors` (`-- --fix` re-pins anchors that only shifted)                                                                                                                          |
| A pinned GitHub Action                          | `npm run check:dependency-currency`                                                                                                                                                                                                                      |
| Package versions / release metadata             | `check:version-consistency`, `check:release-impact`                                                                                                                                                                                                      |
| Coverage-sensitive code                         | `npm run test:coverage:quality` (also before you call a release-affecting change green)                                                                                                                                                                  |

---

## 4. Architecture and package boundaries

`packages/` holds the packages, root `src/` the entrypoints, `tests/` integration and Playwright
e2e, `scripts/` the `.mjs` tooling. Dependencies point one way, enforced by `arch:check` (ADR-0019):

- **`keiko-contracts`** is the leaf: cross-package types go here.
- **`keiko-security`** depends only on contracts; most domain packages on contracts + security.
- **`keiko-activity-log`** owns writer, store and reader; server and CLI compose it, domain
  packages get log ports, the UI never imports it (ADR-0179).
- **`keiko-mcp`** is the only home of MCP SDK imports (ADR-0181). Central Settings owns
  connections; native runs get scoped relay capabilities, never external OAuth tokens. Keep
  credential epochs, app-session-bound one-use callbacks, scope binding and no-replay intact.
- **`keiko-model-gateway`** is the only place provider SDKs may be imported.
- **`keiko-tools` / `keiko-harness` / `keiko-workflows`** never touch `node:fs` outside the
  workspace; file patches route through `keiko-tools`.
- **`keiko-server`** may use domain packages; domain packages never depend on the server, and the
  server never on `keiko-editor`.
- **`keiko-ui`** talks to the server only through contract types.

If `arch:check` rejects an edge, move the code to the owning layer; do not add an exception.

---

## 5. Reuse first — do not grow a second subsystem

Search for an existing helper, contract or subsystem first and extend it. Never add a parallel
workspace, graph, policy, evidence, memory, connector, workflow or UI subsystem; new surface needs a
documented capability gap in the linked issue.

**UI follows the design system:** read the surface's page in
[`design-system/`](design-system/index.html) and
[`docs/design-system/design-agent.md`](docs/design-system/design-agent.md) before you build; a UI
change the page does not cover updates the page in the same PR.

---

## 6. Code style and idioms

Typecheck, ESLint (zero warnings, complexity ≤ 10, 50 lines per function) and Prettier enforce the
style; their configs are the reference. Beyond them:

- No `any`, explicit return types, discriminated unions instead of casts.
- `keiko-ui`'s `eslint-suppressions.json` only shrinks: after removing a violation run
  `npm run lint:prune-suppressions --workspace @oscharko-dev/keiko-ui`.
- Match the file you are in. Delete dead code; no `TODO` that hides an unfinished branch.
- **English only** in code, comments, docs, commits, issues and PRs.

---

## 7. Landing a change — patterns reviewers hold you to

- **Prove the failure first:** a regression test fails before the fix and passes after.
- **Fix the class at the owning layer,** in one place every entry path passes through, with a test
  per path. At the second variant of a defect, replace the cases with one fail-closed rule.
- **A fixture derives expectations from the production entry point,** never restates its formula;
  a mock never simplifies past the violation it guards (#2643).
- **No silent failures:** no empty `catch`; server errors carry a correlation id
  (`check:error-observability`).
- **Fail closed on trust boundaries:** workspace input, model output and connector data are hostile;
  model-produced code runs behind the sandbox egress boundary, never around it. One exception: Workbench tasks on Windows run without the sandbox and the person is informed once (owner decision 2026-12-28, [`docs/owner-decisions.md`](docs/owner-decisions.md)).
- **Tests are hermetic:** no network, shared state, sleeps, wall-clock races or fixed ports; no test
  reaches the real keychain (`realKeychainWithheld`, `KEIKO_OS_KEYCHAIN=off`).
- **A regression pin may move or tighten, never relax** (#2627).
- Record behavioural decisions in the ADR, release-impacting changes in the release-impact catalog.

---

## 8. Logging is part of every change — and the first thing you read when something breaks

The Activity Log ([ADR-0173](docs/adr/ADR-0173-server-activity-log-v2-machine-reconstruction-contract.md),
[`docs/observability/`](docs/observability/README.md)) must let an agent rebuild a customer's
defect without access to that machine. This applies to every runtime change, with no "too small to
log"; `scripts/` tooling keeps its `PASS`/`FAIL` output.

### Rule 1 — every change ships its own logging, on the existing system

- Emit through the owning layer's existing port: `ServerLogSink` / `emitServerDiagnostic` on the
  server, the injected log port in domain packages, `reportClientDiagnostic` in the browser. Never
  `console.*`, a private logger or a second log.
- Declare each `op` with `defineActivityLogOperation`, emit it with `activityLogEvent`, and commit
  the regenerated catalog (`npm run generate:op-catalog`; never hand-edit it).
- Every line of one operation carries its `correlationId`, a spawned job its
  `parentCorrelationId`; rebind with `withActivityLogCorrelation`, never an object spread.
- Failures take the structured path: closed `errorKind`, `extra.frames` / `extra.causeChain`, a
  correlation id. The legacy failure-path register only shrinks.
- Body-free, always: counts, statuses, ids, hashes, sizes, durations; never prompts, responses,
  file contents, secrets, paths, endpoints or PII. New fields go through `log-redaction.ts`.
- Loss is explicit, never a silent gap; SSE writes go through `writeSseFrame` (flow-controlled,
  never size-limited); one bounded log of immutable segments. A support export is written only
  by a person's local action, never uploaded or attached automatically; content-bearing sections
  need explicit consent, and a new destination is a separate privacy decision.
- Every supported failure class is exercised by fault-injection tests, and a test asserts the
  emitted lines (`op`, `correlationId`, `errorKind`, evidence fields). A user-visible or
  failure-prone surface is checked in `keiko support analyze`'s timeline.
- **The gate:** `npm run check:activity-log` checks the whole registered inventory, failure-class
  coverage and identity rules. Run it before every PR that changes runtime behaviour.

### Rule 2 — when you debug, the log is your primary source

Before reading code or asking for a screenshot: export the report (`keiko support export --incident
<id>`), validate and project it (`keiko support analyze report.json --json`), build the timeline
for the correlation and run `keiko investigate --from-timeline timeline.json`, then turn the seed
into a red-then-green test ([reproduction harness](docs/observability/reproduction-harness.md)).
Give agents only the validated projection, never unvalidated report bytes, and never assume a
historical PID is running locally.
Never replace a named evidence gap with invented text. If the log cannot locate a defect, that gap
is the first defect to fix.

---

## 9. Traps specific to this repo (learn these once)

Each line is dated; delete it when its cause is gone. Prefer turning a trap into a test or gate.

- 2026-10-19 — `keiko-ui` `globals.css` is SHA-pinned by the #1300 visual proof: style with
  component-scoped classes.
- 2026-10-19 — Editor perf evidence is regenerated (`npm run perf:evidence:regen`) only when a diff
  touches the measurement toolchain; measure on the reference machine, never a hosted runner, which
  reads about 2x slower ([`docs/qa/perf-evidence.md`](docs/qa/perf-evidence.md)).
- 2026-10-19 — `check:package-surface:assembled` prunes the live `node_modules`: run it last or
  `npm install` afterwards.
- 2026-10-19 — A new long-lived branch goes into every workflow branch list
  (`npm run check:workflow-branch-parity`).
- 2026-10-19 — Coverage has one per-file floor store and one evaluation
  (`npm run check:coverage:quality`); never add `coverage.thresholds` or a literal `85`.
- 2026-10-19 — Delegated agents may edit a throwaway worktree: confirm their changes landed here.
- 2026-11-04 — Commit new runtime files before HEAD-bound qualification; the source digest reads Git.
- 2026-11-19 — Test fixtures on a POSIX root break on Windows: use `memoryFixturePath` /
  `portableFixtureFs` (`packages/keiko-workspace/src/_memfs.ts`).
- 2026-11-19 — `fs.cp` copies a Windows junction as a real directory: refuse links in the `filter`.
- 2026-11-29 — Bun's `fetch` drops a quiet request after 5 min: generated sidecar calls pass
  `timeout: false`.
- 2026-12-03 — In `keiko-ui`, an import cycle or a function identity in effect dependencies breaks
  only the built bundle: keep constants in leaf modules and read injected readers via
  `useEffectEvent`.

Reviewers use the [review standards](docs/qa/review-standards.md).

---

## 10. Tests

- Co-located `foo.test.ts`; vitest `node` for packages, jsdom + `axe` for `keiko-ui` and
  `keiko-editor`; Playwright e2e in `tests/e2e/`, chromium as reference.
- Cover empty, boundary, malformed and hostile inputs, and both branches of every guard.
- Pure text rules also get seeded property tests on
  [`tests/support/property-testing.ts`](tests/support/property-testing.ts) (its header explains
  replay and scaling), proven red against their defect class first.
- The test-determinism lint and the root `eslint-suppressions.json` (shrink-only) enforce timing
  rules.

---

## 11. How we work — review, cycles, branches and pull requests

The one place that says how the team works. [`CONTRIBUTING.md`](CONTRIBUTING.md) says who may
contribute; this section binds everyone who does, every maintainer included, person or agent.

### Review before every push

- **No push without an independent review.** It is recorded per file content; without that record the quick
  check is red, outside a listed contributor's clone ([`docs/qa/pre-push-review.md`](docs/qa/pre-push-review.md), "The record"). A reviewer who did not write the change checks the
  whole system, not only the diff: entry paths and callers, architecture (§4), security and
  privacy, logging (§8), tests that would fail without the change, UI/UX against
  [`design-system/`](design-system/index.html) (every function reachable unless an owner decision
  hides it), and public text (no stale, self-deprecating or unverified caveats). Critical but
  constructive; name the defect class.
- **Hard blockers are fixed, and the repair reviewed, before the push:** incorrect behaviour, a
  security or privacy defect, a weakened boundary or gate, data loss, a regression, an unreachable
  UI function, a red gate. Every confirmed defect the change itself introduces, including a text or
  test it makes wrong, is fixed before the push as well, whatever its severity.
- **Cause, never symptom:** for every fix the author names the cause, how it was proven and why the
  change removes it; the reviewer checks exactly that.
- **Small parts:** every changed file, documents and tests included, is read in one small part by a
  fresh reviewer, and every later commit again, fixes included. Generated files and merges without
  conflicts are the exceptions the method names
  ([`docs/qa/pre-push-review.md`](docs/qa/pre-push-review.md)).
- **Everything else goes into the day's `Review follow-ups YYYY-MM-DD` issue** with a severity
  (`high`, `medium`, `low`), area and consequence. Report one too many rather than one too few.
  Security-sensitive findings are worded neutrally; details go through [`SECURITY.md`](SECURITY.md).
- **The daily count is a process measure.** Each follow-up issue states its count per severity. If
  it does not fall across cycles, fix the process at its root.
- **Every push gets a review note** on the PR: reviewers by role, scope, blockers and fix commits,
  link to the follow-up entries.
- The review before a push follows its versioned procedure
  ([`docs/qa/pre-push-review.md`](docs/qa/pre-push-review.md)): it names one model, so that runs can be compared
  (owner decision), and an outside command line as a last look. The review adds to the gates (§3), CI and CodeRabbit and
  never replaces them.
- **Every maintainer reviews an open pull request with the one reviewer-auditor brief,**
  [`docs/qa/reviewer-auditor.md`](docs/qa/reviewer-auditor.md). It is a living document: improve it
  there, never in a private copy.

### Cycles

Development sprints alternate with consolidation periods; the owner sets them with the maintainers.
In consolidation no new feature starts and the team works off follow-ups, highest severity first.
Security defects and release-blocking regressions are repaired in either phase.

### Branches, commits and integration

- Signed commits. Branches `type/short-slug` (`feat/`, `fix/`, `issue/<n>-`, `codex/`, `claude/`,
  `release/`). Conventional commit subjects with the issue or PR (`fix: … (#1234)`).
- `dev` is the integration branch: linear history, signed squash merges. Only `oscharko` and
  `HendrikD2005` integrate, through native auto-merge only, after green required checks on the exact
  head and resolved conversations (ADR-0135, ADR-0178 D8). Close an issue only after verified merge.
- Never work or push on `dev` directly, force-push, bypass a check or dismiss a finding to get
  green. Accepting a contributor's task grants no integration authority.
- The `dev` run reuses a PR's evidence only for a byte-identical tree (ADR-0178).
- Pull requests carry 130 to 200 changed files and may combine topics, each in its own commits.
  Start CI on a further pull request only while fewer than three run. Push again only after the
  previous push's CI has finished, and bring every finding of that run, CI and review, in one push
  ([`docs/qa/review-settlement.md`](docs/qa/review-settlement.md)).
- GitHub Actions are pinned to full commit SHAs with a version comment.

### Releases and versions

From 1.6.0, [`docs/release/release-policy.md`](docs/release/release-policy.md) is binding: strict
SemVer; the version is derived from Conventional Commits, never chosen (a breaking marker makes a
major, any `feat` a minor, anything else a patch); a weekly train from `dev`;
a hotfix lands on `dev` and ships at once; every release has a curated `CHANGELOG.md` entry from the
approved catalog rows, and the GitHub Release carries the same text. Any developer prepares the
release-cut PR; the release owner account approves the catalog and presses the release button.

### Pull-request review settlement

- Required checks are listed in [`CONTRIBUTING.md`](CONTRIBUTING.md). Every CodeRabbit inline
  finding blocks until repaired or refuted with evidence it accepts on the current head. Qodo, Keiko
  for Quality and the ADR-0169 dashboard stay retired.
- React within 10 minutes of a finding on the current head: prepare one repair covering every
  published real finding and post an evidenced refutation for each false one; the repair's review
  counts inside that time. Push it under the rule above: after the running CI has finished
  ([`docs/qa/review-settlement.md`](docs/qa/review-settlement.md)).
- Never resolve a thread without a reply: a fix reference (root cause, class, central fix, failing
  test) or an evidenced refutation. Temporary containment is labelled and never resolves a finding.
- Fill in the [PR template](.github/pull_request_template.md) truthfully.

---

## 12. Decisions and docs

- A new ADR takes the next free number and joins the index (`check:adr-index`); never renumber.
- From 1.6.0 the root `CHANGELOG.md` holds one curated entry per release (§11); earlier notes stay
  in GitHub Releases.
- Operator failure modes go in [`docs/troubleshooting/`](docs/troubleshooting/) using its template,
  redacted.

---

## 13. When you are unsure

Stop and ask rather than guess across a trust boundary, a governance gate, a release process or the
human-control invariant. A blocked gate is a signal: understand why it exists. Reuse beats rebuild;
redaction beats disclosure; failing closed beats a convenient bypass.
