# Coverage truth model

One table, one rule: **every coverage question has exactly one measuring artifact and exactly one
enforcement point.** If you are about to add a check that answers a question already in this table,
you are adding an eleventh ruler — extend the existing one instead.

Governed by [ADR-0158](../adr/ADR-0158-one-coverage-ruler-per-question.md), which is the record of
how ten overlapping rulers became this table. [ADR-0157](../adr/ADR-0157-sharded-coverage-evidence-and-cached-provisioning.md)
owns the job topology; [ADR-0156](../adr/ADR-0156-measurement-and-verdict-separation.md) D1 is the
governing principle (one verdict, one place).

## The map

| Question                                                        | Measuring artifact (produced once)                                                                                             | Enforcement point (evaluated once)                                                                                                                 | Threshold                                                          | Tolerance                                            |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ | ---------------------------------------------------- |
| Does a workspace package hold its **lines** floor?              | `coverage/packages/coverage-summary.json` (merged from six shards) + `packages/keiko-ui/coverage/coverage-summary.json`        | `check:coverage:quality` → package ratchet                                                                                                         | `min(85, recorded baseline)`, or 85 where no baseline exists       | 0.1pp when ratcheted below target, 0.004pp otherwise |
| …its **statements**, **branches**, **functions** floor?         | same two summaries, same parse                                                                                                 | `check:coverage:quality` → package ratchet (`--all-metrics`)                                                                                       | as above, per metric                                               | as above                                             |
| Does `keiko-ui` hold its **release lines target**?              | `packages/keiko-ui/coverage/coverage-summary.json`                                                                             | `check:coverage:quality` → `--release-target keiko-ui=88`                                                                                          | 88, strict (no ratchet)                                            | 0.004pp                                              |
| Does `keiko-cli` hold its **release lines target**?             | `coverage/packages/coverage-summary.json`                                                                                      | `check:coverage:quality` → `--release-target keiko-cli=87`                                                                                         | 87, strict (no ratchet)                                            | 0.004pp                                              |
| Did a **governed file** regress?                                | package and UI summaries, plus the governed script entries from `coverage/scripts/coverage-summary.json`                       | `check:coverage:quality` → `--enforce-file-floors` against `fileFloors` in [`package-coverage-baseline.json`](package-coverage-baseline.json)      | per entry; `ratcheted` = recorded measurement, `absolute` = policy | `ratcheted` 0.5pp, `absolute` 0pp                    |
| Do the **governed gate scripts** hold their four-metric floors? | `coverage/scripts/coverage-summary.json`                                                                                       | same engine — `governance: "absolute"` entries in the same store                                                                                   | branches 85 / functions 90 / lines 90 / statements 90              | 0pp                                                  |
| Is **new code** covered?                                        | `coverage/packages/lcov.info`, `packages/keiko-ui/coverage/lcov.info`, `coverage/scripts/lcov.info` (merged from three shards) | SonarCloud `Keiko Banking Grade` (`new_coverage`), arbitrated by `check-sonar-pr-quality-gate.mjs` — locally mirrored by `check:coverage:new-code` | 85 (`KEIKO_REPOSITORY_GATE_CONTRACT.newCodeCoverageMinimum`)       | none                                                 |
| Is every changed production source **mapped into LCOV** at all? | the same three LCOV reports                                                                                                    | `check-lcov-source-mapping.mjs`                                                                                                                    | every coverable source needs an `SF:` record                       | none                                                 |

Two properties are not in the table because they are structural rather than thresholded: a governed
file that **vanished** from the summary fails as `missing` rather than passing silently, and a
release target whose package was **not measured** fails as `not-measured` rather than reading as met.

## The one constant

`85` appears in this table three times and is defined **once**, in
`KEIKO_REPOSITORY_GATE_CONTRACT.newCodeCoverageMinimum` (`scripts/sonar-quality-gate-contract.mjs`).
`check-package-coverage.mjs` imports it as its default target and as the value the generated baseline
records; a committed baseline whose `target` disagrees fails the gate closed. Do not write the
literal `85` into a coverage gate — import the constant.

## The one ruler with two mirrors

New-code coverage is the single case where two artifacts answer the same question, deliberately:

- `npm run check:coverage:new-code` (`scripts/check-new-code-coverage.mjs`) **confirms** the answer
  locally, before the push. It reads the same threshold constant, the same main-scope predicate
  (`isCoverableProductSource`), and the same LCOV reports SonarCloud ingests.
- SonarCloud's `Keiko Banking Grade` gate, read by `check-sonar-pr-quality-gate.mjs`, **arbitrates**.
  It is the required check; the local mirror has no authority.

This is one ruler with two mirrors, not two rulers (ADR-0156, issue #2699). The mirror exists so the
required gate _confirms_ a known answer instead of _discovering_ it. That only holds while the mirror
reads the same inputs — `LCOV_CANDIDATES` in `check-new-code-coverage.mjs` must stay identical to
`sonar.javascript.lcov.reportPaths` in `sonar-project.properties`. It drifted once (it listed a
`coverage/ui/lcov.info` that nothing writes and omitted the real keiko-ui report, so it measured zero
keiko-ui new code) and was corrected in ADR-0158.

## Where each suite executes — exactly once per pull request

| Suite    | Configuration                                 | Job                            | Evidence handed on                                                    |
| -------- | --------------------------------------------- | ------------------------------ | --------------------------------------------------------------------- |
| packages | `vitest.coverage.packages.config.ts`          | `coverage-packages` (6 shards) | vitest blob reports, merged by `coverage-sonar` with `--mergeReports` |
| keiko-ui | `packages/keiko-ui/vitest.coverage.config.ts` | `coverage-ui`                  | `lcov.info` + `coverage-summary.json` artifact                        |
| scripts  | `vitest.coverage.scripts.config.ts`           | `coverage-scripts` (3 shards)  | vitest blob reports, merged by `coverage-sonar` with `--mergeReports` |

With a valid proof of the project's own Mac a job restores the files measured there for the same tree
instead of executing its suite ([`local-ci.md`](local-ci.md); switched off). `coverage-sonar` judges them
the same way.

`coverage-sonar` downloads all three, reassembles the package and script summaries from their blobs, and is the only job that
evaluates anything. No other job measures coverage — the `ui` job used to run the keiko-ui suite a
second time and judge its own discarded copy; ADR-0158 D4 removed it.

### Measuring product hits from script tests

For a paired check, keep the same checkout, Node, V8 provider and product source
include list for both runs. Select the corresponding workspace tests in one run and
the importing script tests in the other. Write their JSON reports to separate scratch
directories. Use Istanbul's coverage map merge on the two `coverage-final.json` files.
Compare covered counts per file and metric against the package-only map, checking
that the source locations and denominators agree. A line reached by both runs counts
once. Keep probe reports outside the directories used by the gates.

A local Node 26.13.1 and Vitest 4.1.12 sample measured the five workspace tests for
`macos-url-opener`, `windows-url-opener`, `local-knowledge-file-selection`,
`npmLaneRuntimeApprovals` and `ripgrepRuntime`. The script sample used
`loopback-opener-parity.property`, both platform `*-stdin-opener` tests,
`check-file-type-icons`, `check-publish-manifests`, `customer-shape-ripgrep` and
`stage-portable-ripgrep`.

| Product file                   | Package lines | Script lines | Union lines | Additional covered functions |
| ------------------------------ | ------------- | ------------ | ----------- | ---------------------------- |
| macos-url-opener               | 7/7           | 6/7          | 7/7         | 0                            |
| windows-url-opener             | 7/7           | 7/7          | 7/7         | 0                            |
| local-knowledge-file-selection | 16/16         | 16/16        | 16/16       | 0                            |
| npmLaneRuntimeApprovals        | 12/12         | 12/12        | 12/12       | 0                            |
| ripgrepRuntime                 | 91/93         | 67/93        | 92/93       | 1                            |

For `ripgrepRuntime.ts`, the union also raises statements from 101/105 to 102/105
and keeps branches at 116/121. The sample demonstrates an incremental hit on a
product file outside the script report's include list. A repository-wide estimate
requires the same comparison across the full inventories.

## No vitest configuration judges

No `coverage.thresholds` block exists in any vitest configuration, and
`scripts/__tests__/vitest-config-parity.test.mjs` fails if one reappears. Two things depend on that:

- **Sharding stays safe.** vitest evaluates thresholds against whatever a run produced, so a shard
  measuring a third of the suite would judge it against the whole suite's floors (ADR-0157 D1). With
  no thresholds anywhere, that cannot happen — it is structural, not maintained by a second
  configuration file.
- **The per-file floor store stays single.** A threshold block is a second floor engine with its own
  storage and its own noise policy. That split is exactly what ADR-0158 D1 removed.

Per-file floors go in `fileFloors`. All four metrics are expressible there.

## Changing a floor

| You want to…                             | Do this                                                                                                                                    |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Raise a package floor after adding tests | `npm run check:coverage:write-baseline` — re-derives package values and `ratcheted` file floors from the current measurement               |
| Govern a new critical file               | Let `check:coverage:write-baseline` record it (files at or below 50% lines are recorded automatically), or add an `absolute` entry by hand |
| Change a gate script's floor             | Edit its `absolute` entry in `fileFloors`; `check-package-coverage.test.mjs` pins the current values and will name the change              |
| Lower any floor or widen any tolerance   | Don't. If a floor is genuinely wrong, that is an issue with a rationale, not a baseline edit                                               |

`check:coverage:write-baseline` never erases an `absolute` entry: those encode policy rather than
measurement, and the gate scripts sit far above the ratchet threshold that decides which files
get recorded, so a measurement-only regeneration would drop every one of them.

## Pull-request selection

The `Change scope` job reads the exact Node pin, verifies Node and npm, and runs
`scripts/select-ci-tests.mjs` from the same base revision of the pull request.
For an eligible workspace source change it measures the changed
workspace and every reverse dependency, including imports discovered in workspace tests and
their helpers. The scoped root integration test registers the Activity Log, operation catalogue drift and
tool catalogue conformance tests listed in `SCOPED_GUARDS`. Their script coverage still comes
from the full scripts lane. Root integration tests still run because npm
workspace dependencies do not describe them. The remaining script tests
must have no direct input among the reviewed source paths. The
`ci-scoped-test-inputs.test.mjs` check looks for named reads and imports in the skipped
tests. A guard that starts enumerating sources dynamically needs a full plan or an
explicit change to the selection policy. Browser journeys and platform qualification
keep their existing owning lanes. Full Vitest coverage for a verified documentation
or back-end change preserves the existing platform and browser classification.
The gate applies every existing package, file and release floor for the measured
workspaces. Only full runs can rewrite the baseline or refresh its source inventory.

Running a root integration test does not qualify every file it touches. On a scoped pull
request, `scopedFileFloors` in `scripts/check-package-coverage.mjs` applies floors only to
`packages/<selected>/`. The inventory check in `scripts/check-lcov-source-mapping.mjs` uses
the same boundary. For example, an editor test can cover a branch in `src/` even when
the other tests that cover it did not run. That partial count cannot establish whether the
file met its floor. Root `src/` and `scripts/` floors therefore wait for the full plan.
The separate check for **changed** executable files still requires an LCOV entry for every
changed source. A change to a root source or script selects the full plan.

In a full run, script tests run once in their
own lane, which supplies the absolute script floors and SonarCloud's script coverage. A byte-identical
merge to `dev` can combine still-available scoped blobs with the omitted tests'
coverage, avoiding a second execution of previously measured tests. Scoped reuse
requires a single unexpired plan artifact matching the receipt's exact package list.
Missing or mismatched evidence restores full measurement.

Set the repository Actions variable `KEIKO_CI_FULL_TESTS=true` to restore full runs. The switch
fails towards more tests: every value except the empty string and the exact word `false`, `0` and
`off` included, forces a full run.
The nightly CI run and release cuts always use full coverage. Repository-wide inputs,
workspace manifests, lockfiles, release and updater paths, security and data handling,
and changes outside the source allowlist also use full coverage.

A scoped run keeps its skipped Vitest file inventory for 30 days. A green test
control that freshly measures the full suite settles eligible scoped evidence for later
runs in that interval only when the green commit is an ancestor of the current control.
An unavailable commit leaves the evidence open. A dev coverage supplement can report escapes in the tests it
measures. When the next eligible
full control fails, its job summary names matching skipped files and source runs.
A failure on the same candidate or identical integrated tree confirms an escape.
A failure on a later tree is flagged as a candidate until its cause is reproduced.
The skipped-file and green-control artifacts are written by the pull request's own workflow run,
so an attribution is only as trustworthy as that workflow. It guides diagnosis; the red full run
is the actual catch.
The scheduled control has distinct check names from the required release checks.

## Reading a public site result

A path such as `site/export.ts` can appear in the packages report without contributing to
a workspace percentage. The package calculation groups paths under `packages/<name>/`.
The file calculation reads the raw summaries separately. A measured site file can therefore
earn a ratcheted floor on the next full baseline refresh. The gate checks only the file
entries already recorded in `fileFloors`. A missing entry there gives no per-file verdict.

To check a full run, compare the entry for `site/export.ts` in
`coverage/packages/coverage-summary.json` with `fileFloors["site/export.ts"]` in
`docs/qa/package-coverage-baseline.json`. Read the measured percentage, floor and tolerance
together. The exporter also has a command-line branch, so importing its functions alone
can leave lines uncovered. Chromium journeys run under Node’s test runner and contribute
no Vitest counters.

## Running it locally

```bash
npm run test:coverage:quality
```

That measures all three suites and then runs the one consolidated evaluation. To re-judge without
re-measuring (the summaries are already on disk):

```bash
npm run check:coverage:quality
```
