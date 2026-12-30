# ADR-0131: CI-based SonarCloud analysis and the Keiko Banking Grade quality gate

## Status

Accepted (2026-07-11); amended 2026-09-03 to require dev-equivalent full-project analysis on every
pull request targeting `dev`; amended 2026-11-21 to run the full analysis after integration only
(see "Amendment 2026-11-21" below, which supersedes the pull-request parts of D1 and D2); amended
2026-12-05 to analyse the files a pull request changed with the same scanner (see "Amendment
2026-12-05" below, which restores D2 for pull requests on that bounded scope); amended 2026-12-19 to
run the full analysis of `dev` after CI as a signal, not a release gate (see "Amendment 2026-12-19 —
the dev analysis is a signal" below); amended 2026-12-22 to add an early, advisory SonarCloud answer
to a pull request (see "Amendment 2026-12-22" below); amended 2026-12-23 to run the `dev` analysis
once a night instead of after every merge (see "Amendment 2026-12-23" below); amended 2026-12-24 to
count open issues across the whole project in the nightly analysis (see "Amendment 2026-12-24" below);
amended 2026-12-25 to give the early answer with the local analyzer and to refuse an analysis without coverage (see
"Amendment 2026-12-25" below).

## Context

Keiko is developed almost exclusively by coding agents (Agentic Engineering) for regulated banking
and insurance customers. An independent, externally verifiable static-analysis gate is a natural
complement to the local ESLint/typecheck/arch:check gates: it is not written by the same agents
that write the product code, and it is the artifact regulated customers expect to see.

A 2026-07-11 audit of the SonarCloud project `oscharko-dev_Keiko` (organization `oscharko-dev`)
found:

- Analysis ran via **Automatic Analysis** (Autoscan): no `sonar-project.properties`, no Sonar step
  in `.github/workflows/*`, no `SONAR_TOKEN` secret. Only two analyses existed, both from the audit
  day itself.
- **Automatic Analysis does not support monorepos.** Keiko is an npm-workspaces monorepo
  (`packages/*`) — this alone makes Autoscan structurally unable to analyze the repository
  correctly, independent of any Quality Gate question.
- **Automatic Analysis cannot import coverage reports** for JavaScript/TypeScript. The measured
  `new_coverage` Quality Gate condition (`< 80`) was consequently unevaluable — `coverage` measured
  as "no data" on the project, not merely under a lenient value.
- The Quality Gate was the unmodified built-in **"Sonar way"**, New Code Definition
  `mode=previous_version` with a `VERSION` event of `"not provided"` (Autoscan never sets
  `sonar.projectVersion`).
- The project carried 3,558 OPEN/CONFIRMED issues (40 BLOCKER, 463 CRITICAL, 1,375 MAJOR, 1,676
  MINOR; 69 VULNERABILITY, 143 BUG, 3,346 CODE_SMELL) accumulated before this ADR, with no
  governance decision recorded for how to treat them.

## Decision

### D1 — Parallel CI-based analysis with a fail-closed required `ci` aggregate

Automatic Analysis is replaced by CI-based analysis using the Sonar Scanner CLI, downloaded and
SHA-256-verified directly from `binaries.sonarsource.com` rather than via
`SonarSource/sonarqube-scan-action`: that action's repository is licensed LGPL-3.0, which trips the
`Review dependency diff (dev/main)` required check's license denylist (`GPL-2.0, GPL-3.0, AGPL-3.0,
LGPL-2.1, LGPL-3.0`) — discovered when the first version of this PR failed that check. Rather than
weakening the denylist (a repository-wide supply-chain gate, not a per-dependency exception), the
scan step avoids the Action dependency entirely, mirroring the existing `actionlint` job in the same
workflow, which already downloads and checksum-verifies a binary directly instead of using a
marketplace action. The scanner CLI zip ships its own bundled JRE, so this introduces no other
toolchain dependency.

Coverage and Sonar run in the dedicated `coverage-sonar` job in parallel with the long-running
`core-quality` job. The existing required check name `ci` is retained as a minimal fail-closed
aggregate that runs with `always()` and succeeds only when the protected-branch gate, core quality,
and coverage/Sonar jobs all report `success`. Missing, cancelled, skipped, or failed dependencies
therefore keep the required `ci` check red without forcing Sonar to wait behind unrelated package,
retrieval, editor, and architecture gates. The scan itself still runs after "Coverage quality
gates" so both LCOV reports exist. The full analysis runs only for pushes to `dev` and manual
dispatches (amendment 2026-11-21); a pull request targeting `dev` gets the analysis of its changed
files (amendment 2026-12-05).

The scanner cache is disabled for the required analysis. This is deliberate even though it makes a
pull-request scan take approximately as long as the subsequent `dev` scan: a cached pull-request
analysis is not integration evidence. Incident #3377 demonstrated the mismatch directly: its green
pull-request scan freshly analyzed 91 JavaScript/TypeScript files and restored 4,753 cached results,
while the merged `dev` revision freshly analyzed 4,844 files and failed on an architecture-graph
warning in an unchanged source. `check-sonar-analysis-log.mjs` now rejects every warning except the
exact SCM metadata warning `File '<path>' was detected as changed but without having changed lines`,
and verifies fresh-cache receipts, an 80-percent breadth floor against the scanner's indexed
inventory, and individually complete architecture receipts bound to SonarJasmin's plan. A cached
or narrowly incremental scan therefore fails the required PR context before GitHub can integrate it.

### D2 — Native gate plus commit-bound fail-closed verification

The scan step passes `-Dsonar.qualitygate.wait=true`, which makes the scanner poll the
server-computed Quality Gate result and exit non-zero when it is red. The same `coverage-sonar` job
then runs `scripts/check-sonar-pr-quality-gate.mjs` for pull requests targeting `dev`; its result is
transitively mandatory through the required `ci` aggregate. The verifier
queries SonarCloud for the exact PR and rejects stale analysis revisions, a native gate other than
`OK`, any unresolved issue or new violation, new-code coverage below 85 percent, new-code
duplication above 3 percent, or less than 100 percent hotspot review. Missing analysis or metrics
fail closed. The verifier is independently covered by deterministic API-shaped fixtures.

This compensating check is required because the current SonarCloud plan cannot activate the
custom `Keiko Banking Grade` gate even though its conditions can be created. The required `ci`
check therefore enforces those conditions without weakening the native Sonar result.

### D3 — lcov coverage wiring

`"lcov"` is added to the `reporter` array of the two coverage-gated Vitest configs
(`vitest.coverage.packages.config.ts` and `packages/keiko-ui/vitest.coverage.config.ts`), alongside
the existing `text`/`json`/`json-summary` reporters used by the local coverage-baseline ratchet
(`scripts/check-package-coverage.mjs`), which are unchanged. `sonar-project.properties` points
`sonar.javascript.lcov.reportPaths` at both `coverage/packages/lcov.info` and
`packages/keiko-ui/coverage/lcov.info`. `sonar.javascript.lcov.reportPaths` covers both JavaScript
and TypeScript; the equivalent `sonar.typescript.lcov.reportPaths` key is deprecated upstream and is
deliberately not set.

Coverage-report existence is not accepted as proof that newly added executable source was
instrumented. `scripts/check-lcov-source-mapping.mjs` compares the exact PR base/head diff with the
two LCOV reports and fails when a changed production TypeScript/JavaScript source file has no `SF:`
entry. The three repository quality-gate scripts are explicitly included in package coverage and
have per-file minimums of 90 percent for lines, statements, and functions and 85 percent for
branches. Coverage-ignore directives are not used to satisfy these thresholds.

### D4 — New Code Definition: keep `previous_version`, fix the data defect

The New Code Definition is **not** changed to Reference Branch, even though Sonar's own guidance
recommends Reference Branch for trunk-based development without a PR workflow. Keiko's workflow is
PR-gated (branch protection on `dev`, no direct pushes), and SonarCloud's PR analysis always
computes "new code" as the diff between the PR branch and its target branch regardless of the
project's New Code Definition setting — so Reference Branch would add no precision here. Instead,
the underlying defect (Autoscan never sets `sonar.projectVersion`, so the `previous_version` period
degrades to an unnamed `"not provided"` marker) is fixed by resolving the project version from
`package.json` at scan time and passing it via `-Dsonar.projectVersion`.

### D5 — Quality Gate hardening (New Code only, zero-tolerance for new findings)

The built-in "Sonar way" gate is kept as the baseline; the following changes harden it for a
regulated, agent-authored codebase (implemented as a copy of "Sonar way",
**"Keiko Banking Grade"**, id `156389` in the `oscharko-dev` organization):

| Condition | Change | Rationale |
| --- | --- | --- |
| `new_violations > 0` (metric `new_violations`, verified present and not hidden via `api/metrics/search`) | **added** | Explicit maintainer decision (2026-07-11): a PR is only green with **zero new findings of any severity** on new code — not merely an acceptable rating. Since new code is authored almost exclusively by coding agents, there is no reason to tolerate a new Minor/Info finding that a rating-based condition would silently allow; the agent fixes it before the PR is done. This subsumes and is strictly stronger than the four rating-based conditions below, which are kept for their per-dimension (security/reliability/maintainability) diagnostic signal in the Sonar UI. |
| `new_coverage < 80` | tightened to `< 85` | Explicit maintainer decision (2026-07-11): raises the bar on new-code test coverage beyond the Sonar-way default, once CI-based analysis (D1–D3) makes coverage measurable at all. |
| `security_hotspots_reviewed < 100` (overall, not `new_`) | added | Free to add: 0 hotspots existed at audit time, so this fixes today's clean state as a floor that must never regress. |
| `new_duplicated_lines_density > 3` | **kept at the Sonar-way default** | An initial tightening to `> 2` was reverted per explicit maintainer decision (2026-07-11): `new_violations > 0` already fails the gate on any new duplication-related finding, so a separate, stricter duplication-density threshold added no coverage and stayed at the built-in default. |

Any condition on **overall** (non-new-code) ratings was deliberately **not** added: overall
Reliability/Security ratings measured D/E at audit time due to the pre-existing 3,558 issues, and a
gate condition on overall ratings would fail permanently regardless of the current change —
contradicting Sonar's own Clean-as-You-Code guidance, which scopes gates to new code specifically
so legacy debt does not block delivery. `new_violations = 0` does not have this problem: it is
already scoped to new code only, so D6's legacy-debt acceptance is unaffected.

The final condition set, as applied via the SonarCloud API (`qualitygates/copy`,
`create_condition`, `update_condition`):

```
new_security_rating              GT  1
new_reliability_rating           GT  1
new_maintainability_rating       GT  1
new_coverage                     LT  85
new_duplicated_lines_density     GT  3
new_security_hotspots_reviewed   LT  100
security_hotspots_reviewed       LT  100
new_violations                   GT  0
```

**Known limitation at authoring time**: assigning "Keiko Banking Grade" to the project (via
`qualitygates/select`) and setting it as the organization default (via `qualitygates/set_as_default`)
both failed with `HTTP 403 "Organization ... is not allowed to modify Quality gates"` — a SonarCloud
plan/tier restriction on activating a non-built-in gate, not a permissions or configuration error.
Gate creation and condition management are unrestricted on the current plan; gate activation is
not. Resolving this requires either a SonarCloud plan change or confirming via the SonarCloud UI
whether it permits what the API currently rejects — both are human-executed follow-ups (D7).

### D6 — The 3,558 pre-existing issues are accepted legacy debt, not blocking

Per explicit maintainer decision (2026-07-11): the pre-existing issue backlog (40 BLOCKER, 463
CRITICAL, 1,375 MAJOR, 1,676 MINOR across 69 VULNERABILITY / 143 BUG / 3,346 CODE_SMELL) is tracked
as visible legacy debt in the SonarCloud dashboard and is **not** subject to a remediation quota or
deadline by this ADR. Only new code is gated (D5). This decision is recorded here so it is not
silently reinterpreted as an oversight later; revisiting it requires an amendment to this ADR.

### D7 — SonarCloud project administration

The following require a SonarCloud UI action and are explicitly **out of scope** for this ADR's
repository diff. Each was confirmed (2026-07-11, via `api/webservices/list`) to have **no
corresponding public API action on this SonarCloud plan** — these are not merely permission-blocked
like the Quality Gate activation in D5, the endpoints do not exist at all for this org/plan, so
there is no API path to automate them even with an admin token:

- **Automatic Analysis is disabled.** This was completed in the SonarCloud UI on 2026-07-11 after
  CI-based analysis was introduced. The repository CI is now the sole analysis source; re-enabling
  Automatic Analysis would reintroduce conflicting and coverage-incomplete analyses and is not an
  accepted configuration.
- **AI Code Assurance activation** (`contains_ai_code` project flag + qualifying gate assignment).
  No `set_contains_ai_code`-equivalent action exists in this instance's public API (only a read-only
  `api/project_badges/ai_code_assurance` badge-image endpoint was found). Human action: Project
  Settings → General → AI Code Assurance → mark "Contains AI-generated code", then assign a
  qualifying gate — which is blocked by the same plan restriction as D5 until resolved.
- Any change to the "Administer Issues" permission template (who may reclassify issues as Won't
  Fix/False Positive) — a governance decision, not a technical one, and never an action this ADR's
  automation performs regardless of API availability.

## Amendment 2026-11-21 — full analysis after integration only

Owner decision of 2026-11-21. The whole-project analysis outgrew the hosted runner: one TypeScript
program over 6359 root files needed a Node.js bridge heap of about 10 GB beside a 4–6 GB scanner
engine on a 15983 MB runner, so the pull-request verdict depended on swap and on which runner ran
the job (#4481). Splitting the program into three parts left the largest part at 4518 of 6370
program files, because imports pull the server into every part, and a 6144 MB bridge still ran out
of memory. The gate had become the dominant source of pull-request runs that said nothing about the
change.

- The full SonarCloud analysis, its full-analysis log proof and the dev-evidence verifier run on
  every push to `dev` and on a manual dispatch, never on a pull request. A finding on `dev` turns
  that run red and is repaired by the next pull request. (`scripts/check-sonar-pr-quality-gate.mjs`
  left CI with this amendment and returned on 2026-12-05 for the changed-file analysis.)
- On a pull request, Core quality runs `npm run check:sonar-rules -- --scope=changed` (the SonarJS
  rule engine over the changed files, against the pull-request base), so the `ci` aggregate still
  fails on a SonarJS finding the plugin can detect. A pull request that changes the rule engine (the
  script, its profile snapshot, or the locked `eslint`, `eslint-plugin-sonarjs` or
  `typescript-eslint` version) is also checked over the whole tree, so the findings a new rule
  reports in untouched files are repaired in that pull request and never surface first on `dev`
  (#4667). That whole-tree analysis runs in its own required job, `sonar-rules-engine`
  (`--scope=engine`), beside Core quality, whose bound it outlasted.
  It builds the packages first, as Core quality's typecheck does, because keiko-ui reads the shared
  packages' types through their built declarations. Without an engine change it lints nothing.
- Once at the end of a pull request, the author runs `npm run gates:sonar`: the real SonarJS
  analyzer over the changed files in the self-hosted local SonarQube. It covers the rules the plugin
  does not ship. The `.githooks/pre-push` hook that runs it on every push is optional (amended
  2026-12-19). No workflow enforces the local scan; the changed-file analysis on the pull request
  and the full analysis on `dev` are the backstop.
- `SonarCloud Code Analysis` is no longer a required status check of `dev`; it was removed from the
  branch protection on 2026-11-21, which now requires nine checks.

## Amendment 2026-12-05 — changed-file analysis on pull requests

Owner order of 2026-12-05: a pull request that is green must not turn `dev` red. Measured on the 60
`ci` runs of `dev` between 2026-11-15 and 2026-12-05: 18 were red, every one in `coverage-sonar`.

| Cause on `dev`                                                        | Runs | Visible on the pull request before this amendment |
| --------------------------------------------------------------------- | ---- | ------------------------------------------------- |
| A scanner warning the analysis-log check rejects                      | 6    | no                                                |
| An unresolved issue of a rule the local analyzer does not carry       | 4    | no                                                |
| New-code coverage below the gate                                      | 1    | no                                                |
| Scanner or SonarCloud failure (bridge disconnect, HTTP 500, timeout)  | 5    | not a property of the change                      |
| A flaky test in a coverage shard                                      | 2    | not a property of the change                      |

Eleven runs failed on something only the SonarCloud scanner reports. The local pre-push scan could
not stand in for it: it runs a different analyzer build against a local server, and a reproduction
of the three warning classes of 2026-11-23 and 2026-11-26 in it emitted none of them.

- A pull request targeting `dev` runs the SonarCloud scanner in `coverage-sonar`, after the merged
  LCOV reports exist, **bounded to the files it changed**. `scripts/sonar-pull-request-scope.mjs`
  writes the scope: `sonar.inclusions` and `sonar.test.inclusions` name the changed files exactly
  and stay disjoint (the partition of the local scan), `sonar.typescript.tsconfigPaths` names
  programs rooted at the changed files (the generator of the local scan), and
  `sonar.javascript.lcov.reportPaths` names copies of the merged reports reduced to the analysed
  sources (written under `coverage/sonar-pull-request/`), because the scanner warns about every
  LCOV record whose file it did not index. When no analysed source has a record, the property
  names one empty report, because the scanner also warns when it names no report it can read.
- The memory reason of the 2026-11-21 amendment stands. A whole-project scan never runs on a pull
  request: the scope step fails closed when a changed path cannot be named exactly (a comma, a
  wildcard, a line break, leading or trailing white space, bytes that are not UTF-8; this holds
  for an excluded path too, unlike the local scan, which widens to the whole project) or one scope
  argument would exceed 120,000 bytes, and the scan step refuses to start on a pull request whose
  scope file is missing or does not begin with a non-empty `sonar.inclusions`.
- The pull-request log is held to the same rule as `dev`'s: every scanner warning fails
  (`scripts/check-sonar-analysis-log.mjs`). It is not presented to the full-analysis proof or to
  the memory-budget proof; those stay with `dev`.
- D2 applies again: the scanner waits for the native gate, and
  `scripts/check-sonar-pr-quality-gate.mjs` then requires the analysis of the exact head, the
  native gate `OK`, no unresolved issue, no new violation and the new-code thresholds.
- The analysis is skipped, with a line that says so, in two cases only: a Dependabot or fork pull
  request, to which GitHub gives no SonarCloud credential, and a pull request whose every changed
  file is excluded in `sonar-project.properties`. A missing credential on any other pull request
  fails the scope step. A documentation-only, workflow-only or lockfile-only pull request is
  analysed: those files are in SonarCloud's scope. `dev`'s full analysis remains the backstop for
  the skipped cases and for what a changed-file analysis cannot see: a finding in an unchanged
  file that a changed file causes, and the vendor and runner failures in the table.
- `SonarCloud Code Analysis` stays out of the required status checks. The verdict reaches branch
  protection through `coverage-sonar` and the required `ci` aggregate, as before 2026-11-21.
- `check:sonar-rules` in Core quality and the local `npm run gates:sonar` stay: both answer within
  minutes, the changed-file analysis only after the coverage shards.

## Amendment 2026-12-19 — the local scan runs once, the hook is optional

- The local scan needs Docker and several minutes. Run on every push by several contributors or
  agents on one machine, it overloads that machine and repeats what `ci` checks anyway.
- `npm run gates:sonar` therefore runs once, when the pull request is complete. It stays mandatory
  for the author of a pull request with code (AGENTS.md §3); only the hook is optional.
  `node scripts/install-git-hooks.mjs` is no longer part of the checkout setup; whoever wants the
  scan on every push can still install `.githooks/pre-push`, and it stays fail-closed.
- No pull-request check changes: `check:sonar-rules` over the changed files, the SonarCloud
  analysis in `coverage-sonar` and the required `ci` aggregate hold every pull request as before.

## Amendment 2026-12-19 — the dev analysis is a signal

Owner decision of 2026-12-17 (quality-gate audit, #4812). The whole-project analysis measured 18 to
37 minutes on `dev`. It ran inside CI's `coverage-sonar` job, the required `ci` aggregate waited for
it, and the release button (`release-advance.yml`) starts a publish only after the whole CI run of
the requested commit completed, so every release waited for the scan. On 1.5.18 it was the last
37 minutes of a 38-minute `dev` run.

- The full analysis, its full-analysis log proof and the dev-evidence verifier moved to
  `sonar-dev-analysis.yml`. It runs after a green CI run of a `dev` push or dispatch completed, on
  the coverage that run merged (`coverage-sonar` uploads it as `sonar-dev-coverage`), and only
  while that run's head is still the default-branch commit the workflow checks out; a newer `dev`
  push has its own CI run, whose completion analyses it. The scanner, its pinned digest, the memory
  caps and swap, the three-attempt retry of ADR-0139 D6 and both proofs are unchanged.
- A finding there turns that workflow and `dev`'s SonarCloud overview red, and is repaired by the
  next pull request, as before. It no longer turns the `ci` aggregate red and gates no release.
- Nothing about pull requests changes: the changed-file analysis of the 2026-12-05 amendment stays
  in `coverage-sonar`, blocking, through the required `ci` aggregate.
- A manual CI dispatch on `dev` still merges coverage and, once green, is analysed the same way. A
  `dev` run that ends red is not analysed; the next green run analyses its successor. (When it runs
  changed on 2026-12-23: see the amendment above the next one.)

## Amendment 2026-12-23 — the dev analysis runs at night, never after a merge

Owner decision of 2026-12-23 (#4947): after a merge of a tree the pull request measured, no check runs
again. The whole-project analysis of `dev` repeated a 25 to 35 minute scan after every merge, although
the pull request had analysed every changed file and nothing waited for the result.

- `sonar-dev-analysis.yml` runs once a night and by hand. It analyses the newest commit of `dev` whose
  CI run is green and merged coverage, on that coverage; it measures no coverage itself. It skips a
  commit that SonarCloud already analysed when its last run was green.
- SonarCloud marks a pull request's findings against the newest `dev` analysis and documents that one
  as needing to be current. An analysis of up to a day ago cannot hide a finding of a pull request; it
  can at most report one that a merge of the last day brought in, and the pull-request gate admits no
  new finding, so a merge brings in none. A hotfix merge skips that analysis and is the exception.
- A red run raises an alarm on the notice board (`docs/qa/process-control.md`), because nobody waits
  for it. A missing run raises one too.

## Amendment 2026-12-22 — an early SonarCloud answer that decides nothing

The first four points below are replaced by the amendment of 2026-12-25; the requirement of the
fifth stays.

The changed-file verdict of the 2026-12-05 amendment arrives behind the coverage shards, and the
local scan cannot carry every SonarCloud rule (no `githubactions`, shell, `powershelldre` or taint
rules). A finding of those rules therefore surfaced only at the end of a run.

- The `Sonar early signal` job analyses the changed files of a pull request of this repository with
  SonarCloud, with coverage excluded, at the start of the run, and is red on any open issue. A scan that
  did not finish, or an analysis of another commit, is red and reported as not measured. It stays
  outside the required `ci` result.
- It runs the pull request's own code with `SONAR_TOKEN` under the same conditions as
  `coverage-sonar`: never for a fork or Dependabot pull request, which keeps the local scan. A
  hotfix keeps it too, because no `coverage-sonar` analysis would follow.
- `coverage-sonar` needs the job, for order only, and both share one concurrency group (ADR-0157
  D5), so analyses of a pull request arrive in turn.
- Until the final analysis is processed, the `SonarCloud Code Analysis` check of a head shows the
  early one. It says nothing about coverage.
- The final gate now also requires that SonarCloud's latest analysis was made after its own scan
  started. A head's commit alone no longer identifies an analysis, because the early one carries the
  same commit and no coverage. The thresholds of the Banking Grade gate are unchanged.

## Amendment 2026-12-24 — the night counts the whole project

The dev-evidence verifier counted new code only (`sinceLeakPeriod`, `new_violations`). A change to the
analysis configuration made SonarCloud read the scripts under `design-system/` for the first time, and
their findings, all in old code, stayed open on `dev` while every pull request and every night was
green. A pull request cannot show them: its analysis reports only what its own changes introduce.

- `scripts/check-sonar-main-quality-gate.mjs` is also red when `dev` has an open issue anywhere in the
  project, by the stored `violations` measure or by the issue list. The red run raises the alarm of the
  nightly analysis on the notice board.
- The night analyzes an unchanged commit again while the issue list is not empty.
- Still open: a pull request that changes what SonarCloud analyses is not measured on the whole
  project before the merge. The free plan of the organization analyzes no branch but `dev`.

## Amendment 2026-12-25 — only an analysis with coverage is published

The early analysis of 2026-12-22 ran with coverage excluded. SonarCloud publishes such an analysis
like any other: the pull request showed the quality gate as passed with 0.0 % coverage, and it has no
setting that keeps one analysis off the pull request. A verdict without coverage must not look like a
pass.

- The `Sonar early signal` job runs the local SonarJS analyzer on the new lines, for every pull
  request against `dev`, as it did for forks. It asks SonarCloud nothing and holds no credential.
  SonarCloud's taint, GitHub Actions, shell and PowerShell findings arrive with `coverage-sonar`
  where that asks SonarCloud; a fork, Dependabot or hotfix pull request has no such analysis.
- `coverage-sonar` no longer waits for the job. The requirement that SonarCloud's latest analysis be
  made after the gate's own scan started stays, and a run that cannot name that start is refused.
- For a change of coverable product source, the pull-request gate is also red when this run's
  coverage reports recorded new lines and SonarCloud judged none, or when no report is there to
  compare with. An analysis made without
  coverage has no rate to fail, and SonarCloud's own gate calls it passed.

## Consequences

### Positive

- The monorepo is analyzed correctly (Automatic Analysis could not do this at all).
- Coverage becomes measurable and gate-relevant for the first time.
- The Quality Gate becomes real merge-blocking pressure on new code without any branch-protection
  admin change.
- The New Code Definition's underlying data defect (missing project version) is fixed rather than
  papered over by switching modes.

### Negative

- The `ci` job grows by scanner, source-mapping, Quality Gate polling, and commit-bound evidence
  verification steps, adding to its runtime.
- Pull-request Sonar analysis no longer reuses the target-branch sensor cache; it pays the
  full-project analysis cost so its verdict predicts the `dev` push analysis rather than merely
  checking changed files.
- A `SONAR_TOKEN` secret is now a dependency of the required `ci` check; if it expires or is
  revoked, `ci` fails closed for every PR until it is rotated.
- `new_violations > 0` is strict: a single new Minor/Info finding blocks the merge, with no
  built-in exception path other than fixing it or an explicit, reviewed issue-status change in
  SonarCloud (see D7 on who may make that change). This is intentional (D5), not an oversight.

### Neutral

- The 3,558 pre-existing issues remain visible in the SonarCloud dashboard as accepted legacy debt
  (D6), not as a blocking condition.
- AI Code Assurance and permission-template governance remain follow-up human actions. Automatic
  Analysis is already disabled and must remain disabled.

## Alternatives Considered

### Alternative 1: Keep Automatic Analysis

Rejected outright: Automatic Analysis does not support monorepos and cannot import JS/TS coverage
reports. Both limitations are structural, not configuration issues, so no Quality Gate tuning could
have made Automatic Analysis fit for this repository.

### Alternative 2: New dedicated GitHub Actions job/required check for Sonar

**Pros**: Gate failure is visible as its own named check. **Cons**: requires a branch-protection
configuration change (adding a new required check) needing admin coordination. **Why rejected**:
embedding the scan and commit-bound verifier inside the already-required `ci` job achieves the
same merge-blocking effect with zero branch-protection changes, mirroring the exact trade-off in
[ADR-0020](ADR-0020-workspace-tooling-and-architecture-gate.md) Alternative 4 for the
`arch:check` gate.

### Alternative 3: New Code Definition = Reference Branch (`dev`)

**Pros**: Sonar's documented default recommendation for trunk-based development. **Cons**: Keiko
does not do trunk-based development without PRs — it requires PRs via branch protection, and
SonarCloud's PR analysis already diffs against the target branch regardless of the project-level
New Code Definition. Reference Branch would add configuration without adding precision.
**Why rejected**: no material benefit for this workflow; the actual defect (missing project
version) is a data problem, not a mode problem.

### Alternative 4: Gate blocking on overall (non-new-code) ratings

**Pros**: maximally strict; fully closes the "known vulnerability" gap, including legacy debt.
**Cons**: overall ratings are D/E today purely from pre-existing debt — a gate on them fails
permanently starting from this ADR, blocking every future PR regardless of its own quality.
**Why rejected**: contradicts Clean-as-You-Code, which scopes gates to new code specifically so
that legacy debt doesn't block delivery; revisit only after D6's legacy backlog has been
substantively reduced. This is distinct from `new_violations = 0` (D5), which is scoped to new code
only and was adopted, not rejected.

## Awareness of concurrent work (not a dependency)

At authoring time, [Epic #2291](https://github.com/oscharko-dev/Keiko/issues/2291) (dependency/runtime
modernization: generated-secret prevention, Node 24 LTS, React 19) and
[Epic #2266](https://github.com/oscharko-dev/Keiko/issues/2266) (native TypeScript 7 compiler
adoption) are in flight in parallel. Neither is a prerequisite for this ADR:

- This diff does not touch `package.json` or `package-lock.json`, so it does not conflict with the
  serialized manifest/lockfile write ownership both epics establish between themselves.
- Epic #2266's current phase keeps the TypeScript **API** at 6.0.3 and only swaps the native `tsc`
  **binary** for build speed; it is not a language/syntax version jump. SonarCloud's TypeScript
  analyzer uses its own bundled parser, independent of the project's installed `typescript` version,
  so `sonar-project.properties` and the scan step need no adjustment for this phase. Re-verify once
  #2270 (final TypeScript 7 API migration and compatibility-layer removal) lands, in case a later
  phase does introduce syntax the Sonar analyzer version in use does not yet parse.
- Epic #2294 (Node 24 LTS, part of #2291) is likely to touch `.github/workflows/ci.yml`'s
  `actions/setup-node` step — the same file this ADR changes. No logical conflict is expected (different
  steps), but the two PRs should be sequenced/rebased deliberately rather than merged concurrently
  without review.

## Investigated non-issue: PR comment timing

During this PR's own review, a stale-looking `sonarqubecloud[bot]` PR comment ("Quality Gate
failed") caused confusion after a fix had already been pushed. Investigation (both the official
docs and direct inspection of this PR's comment history via the GitHub API) confirmed SonarCloud
**replaces** its own summary comment on each analysis (delete-and-repost, not append) — this PR's
comment history shows exactly one `sonarqubecloud[bot]` comment at any point in time across
multiple analyses. The apparent staleness was purely a timing artifact: the comment for a given
commit's analysis is only visible until the next commit's analysis completes and replaces it, so a
comment can lag a few minutes behind a just-pushed fix. `sonar.pullrequest.github.summary_comment`
(already `true`, instance default) controls only whether a summary comment is posted at all, not
its update behavior — there is no configuration gap to close here. The reliable, always-current
signal for a specific commit is the `SonarCloud Code Analysis` GitHub check, not the PR comment.

## Related

- [ADR-0019](ADR-0019-modular-package-architecture.md) — the monorepo topology that Automatic
  Analysis cannot handle.
- [ADR-0020](ADR-0020-workspace-tooling-and-architecture-gate.md) — the embed-in-existing-job
  precedent this ADR reuses (Alternative 4).
- [ADR-0021](ADR-0021-publish-strategy-bundled-monorepo-product.md) — bundled monorepo product
  context.
- [ADR-0025](ADR-0025-forward-only-0-2-0-modular-baseline.md) — current package baseline this
  analysis covers.
