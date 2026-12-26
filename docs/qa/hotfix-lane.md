# Hotfix lane

A hotfix repairs one urgent defect and ships at once ([release policy › Hotfix path](../release/release-policy.md#hotfix-path)).
It must not take as long as a weekly train. The hotfix lane is the CI path that proves such a
change with the checks its size needs, and never measures the merged tree a second time.

## Who gets it

A pull request gets the lane when all of these hold:

- its head branch starts with `hotfix/` and lives in this repository (never a fork);
- it targets `dev`;
- it changes only the fix and the version cut. `scripts/check-hotfix-lane.mjs` decides that from the
  **base** revision, so the pull request cannot edit the rule that admits it.

A committed search-quality record under `docs/release/search-quality/` is not admitted: a hotfix
that commits one is an ordinary pull request.

Admitted changes:

- `packages/<workspace>/src/**`, root `src/**` and root `tests/**/*.test.ts` (not `tests/e2e/`,
  `tests/support/`, `tests/fixtures/`); a deleted test file refuses the lane;
- prose (`docs/**/*.md`), fully generated files (`docs/**/*.generated.*`, which `verify:generated`
  proves) and design-system pages (not its JSON);
- `CHANGELOG.md` and `release-impact.catalog.json`;
- `package.json`, `package-lock.json` and `packages/<workspace>/package.json` when only versions
  moved: the own `version`, internal `@oscharko-dev/*` pins that stay plain versions, and the
  root and workspace entries of the lockfile;
- `docs/qa/package-coverage-baseline.json` when only the per-package `files` counts moved, and
  `docs/release/*-perf-evidence.json` when only measurements moved (no budget, floor or harness).

Everything else refuses the lane, and the `Change scope` job **fails** with every refused path:
workflows and `.github/`, `scripts/`, `.githooks/`, configs (`eslint`, `tsconfig`, `vitest`, …),
`native/`, e2e tests, every other file under `docs/` (baselines, registers and pins that gates
read), and any manifest change beyond versions (a dependency, a script, a field). A
refused hotfix never falls back to a silently lean run. Move the extra change to an ordinary pull
request, which runs the full matrix.

## What runs

| Check                                                                                                                                                          | Hotfix lane                       | Why                                                                |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- | ------------------------------------------------------------------ |
| Change scope, protected branch, verified tree, secret scan                                                                                                     | runs                              | admission and security                                             |
| Core quality: typecheck, `verify:generated`, version and release-impact checks, format, every repository gate (Activity Log, retrieval, context, ADR index, …) | runs                              | finishes beside CodeQL                                             |
| Repository lint, two legs: whole-repository `npm run lint`                                                                                                     | skipped                           | the Hotfix lane job lints the changed files                        |
| Hotfix lane job: lint of the changed files, `vitest related` for the changed files                                                                             | runs                              | see the limit below                                                |
| Build, scan, SBOM, smoke; CodeQL; Dependency Review; Socket                                                                                                    | runs                              | they protect the published artifact                                |
| `ui`, `ui journeys`, SonarJS rules, semantic duplication, portable secure-read smoke                                                                           | runs                              | shorter than CodeQL, no time to win                                |
| Windows native quality gate, a step of the Windows secure-read job                                                                                             | skipped                           | it was part of the Windows full leg until #4931                    |
| Cross-platform smoke                                                                                                                                           | macOS proof + Windows install leg | the install smokes on both customer platforms                      |
| Windows full leg and Windows optional-install leg                                                                                                              | skipped                           | took about 25 and 19 min when this was decided, longer than CodeQL |
| Coverage shards, Coverage suite (keiko-ui), Coverage and SonarCloud                                                                                            | skipped                           | replaced by the related tests                                      |
| Firefox and WebKit smokes                                                                                                                                      | skipped                           | Chromium (`ui`) stays; engine parity is no hotfix concern          |

`vitest related` follows imports inside the root suite. Workspace packages import each other
through their built `dist/`, so it selects the changed package's own tests and the root tests that
reach the change, not the tests of dependent packages. `keiko-ui` files run under the UI suite's
own configuration.

The skipped lanes run on the next ordinary pull request: its candidate merge tree contains the
hotfix. The `ci` aggregate accepts an admitted hotfix only when the Hotfix lane job and every gate
above succeeded and exactly the skipped jobs skipped.

## After the merge

The squash merge carries the identical tree, and the pull request's last head must have a complete
green CI run before the merge: Keiko 1.7.2 was merged without one, its `dev` run found no proof to
reuse and ran the full matrix, and the publish waited about 45 minutes for it. The `dev` run reuses
the hotfix pull request's proof (ADR-0178): the resolver accepts that run on a `dev` push only, names it
`evidence-lane=hotfix`, and the coverage chain and the browser engines are not measured a
second time. The dev run therefore takes about 4 minutes, and `release-advance.yml` dispatches the
publish as soon as the stable tag build is green. That dev push merges no coverage, so the nightly
SonarCloud analysis takes the hotfix with the next dev push that does.

The coverage floors and the whole-project SonarCloud analysis of a hotfix are first measured with the
next `dev` push that merges coverage (the analysis that night), after the hotfix shipped. The lane refuses gate data and test deletions so that
this deferral cannot loosen a floor; a hotfix that edits a test is still reviewed like any change.

## Release side

The stable tag build stages the npm root tarball, or takes the one the release pull request built
(ADR-0178 D10), and qualifies it on the three native targets in
parallel with the portable assets (`portable-assets.yml`, jobs `stage-npm-root` and
`qualify-npm-runtime`), after `release-inputs` validated the stable tag. That is every release,
not only a hotfix. The release run then only authorizes, re-checks and publishes: the publisher
(`scripts/release-publish.mjs`) binds the npm root and its native receipts to the successful tag
build that `authorize` names, the same run whose portable assets ship, and binds the publish to its
own authorized, active `npm-publish` job. Before #4931 the release run staged and qualified its own
copy after the tag build had finished, twelve minutes in series.

Nothing protecting the published artifact is skipped: the exact staged tarball is still qualified
on every native target and verified byte for byte against those receipts, the Ed25519
release-trust signing, npm provenance through trusted publishing, and the release-required checks
(including CodeQL on the `dev` commit) all stay. The customer-shape journey and the macOS native
boundary run in the release unless the pull request proved them on the same tree (ADR-0178 D7).

## Minutes, push to npm

Job durations measured on GitHub for the first CI run of PR #4934 (Keiko 1.7.2, 2026-12-21) and
the 1.7.1 release (PR #4929, 2026-12-20). The hotfix-lane column is an estimate from those
durations, not yet a measured run.

| Stage                                   | Measured | Hotfix lane (estimate) | Basis                                                          |
| --------------------------------------- | -------: | ---------------------: | -------------------------------------------------------------- |
| Pull-request CI to green                |       48 |                  22-25 | Core quality 46.6, of it lint 27.0; CodeQL 20-25; macOS 22     |
| Merge                                   |        1 |                      1 |                                                                |
| dev CI on the merge commit              |    4-48¹ |                      4 | 1.7.1 reused its proof in 3.7                                  |
| Stable tag build (parallel: CodeQL dev) |       24 |                     24 | Windows staging 18.5; npm stage and qualification 14 beside it |
| Release run until npm accepts           |       18 |                    6-7 | authorize 0.7, publish 5.5; staging and qualification moved    |
| npm processing until installable        |       15 |                     15 | external; 1.7.1 waited 15 min for the registry                 |

¹ 4 when the dev run reused the pull request's proof; about 48 for a full matrix.

Push to npm accepted: about 57 minutes (25 + 1 + 24 + 7), about 72 until npm serves the version.
The lane takes about 25 minutes out of the pull request and keeps the dev run at the reuse time;
moving the npm qualification into the tag build takes about 12 minutes out of the release run. A
release run that has to execute the customer-shape journey or the macOS native boundary itself
takes that job's time on top. An attempt that publishes the version and succeeds reports the measured minutes from
the merge to the publish time npm records in the run summary (`scripts/report-release-timing.mjs`), to compare with the rows
after the merge.
