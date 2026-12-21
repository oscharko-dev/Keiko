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

Admitted paths: `packages/<workspace>/src/**`, root `src/**`, root `tests/**/*.test.ts` (not
`tests/e2e/`, `tests/support/`, `tests/fixtures/`), `docs/**`, `design-system/**`, `CHANGELOG.md`,
`release-impact.catalog.json`, and `package.json`, `package-lock.json` and
`packages/<workspace>/package.json` when only versions moved (the own `version`, internal
`@oscharko-dev/*` pins, and the root and workspace entries of the lockfile).

Everything else refuses the lane, and the `Change scope` job **fails** with every refused path:
workflows and `.github/`, `scripts/`, `.githooks/`, configs (`eslint`, `tsconfig`, `vitest`, …),
`native/`, e2e tests, and any manifest change beyond versions (a dependency, a script, a field). A
refused hotfix never falls back to a silently lean run. Move the extra change to an ordinary pull
request, which runs the full matrix.

## What runs

| Check                                                                                                                                                          | Hotfix lane                       | Why                                                          |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- | ------------------------------------------------------------ |
| Change scope, protected branch, verified tree, secret scan                                                                                                     | runs                              | admission and security                                       |
| Core quality: typecheck, `verify:generated`, version and release-impact checks, format, every repository gate (Activity Log, retrieval, context, ADR index, …) | runs                              | finishes beside CodeQL once the whole-repository lint is out |
| Whole-repository `npm run lint` (about 27 min)                                                                                                                 | replaced                          | the Hotfix lane job lints the changed files                  |
| Hotfix lane job: lint of the changed files, `vitest related` for the changed files                                                                             | runs                              | the tests whose imports the fix reaches                      |
| Build, scan, SBOM, smoke; CodeQL; Dependency Review; Socket                                                                                                    | runs                              | they protect the published artifact                          |
| `ui`, SonarJS rules, semantic duplication, portable secure-read smoke                                                                                          | runs                              | shorter than CodeQL, no time to win                          |
| Cross-platform smoke                                                                                                                                           | macOS proof + Windows install leg | the install smokes on both customer platforms                |
| Windows full leg and Windows optional-install leg                                                                                                              | skipped                           | about 25 and 19 min, longer than CodeQL                      |
| Coverage shards, Coverage suite (keiko-ui), Coverage and SonarCloud                                                                                            | skipped                           | replaced by the related tests                                |
| Firefox and WebKit smokes                                                                                                                                      | skipped                           | Chromium (`ui`) stays; engine parity is no hotfix concern    |

The skipped lanes run on the next ordinary pull request: its candidate merge tree contains the
hotfix. The `ci` aggregate accepts an admitted hotfix only when the Hotfix lane job and every gate
above succeeded and exactly the skipped jobs skipped.

## After the merge

The squash merge carries the identical tree. The `dev` run reuses the hotfix pull request's
proof (ADR-0178): the resolver accepts that run on a `dev` push only, names it
`evidence-lane=hotfix`, and the coverage chain and the browser engines are not measured a
second time. The dev run therefore takes about 4 minutes, and `release-advance.yml` dispatches the
publish as soon as the stable tag build is green. The whole-project SonarCloud analysis skips that
one dev push (it has no coverage to analyze); the next dev push analyzes the hotfix with it.

Nothing on the release side is skipped: the stable tag build, the Ed25519 release-trust signing,
npm provenance through trusted publishing, the npm runtime qualification and the release-required
checks (including CodeQL on the `dev` commit) all stay.

## Minutes, push to npm

Measured from the GitHub job durations of PR #4934 (first CI run, 2026-12-21) and the 1.7.1 release
(2026-12-20), times in minutes:

| Stage                                   |  Before | Hotfix lane | Source                                                |
| --------------------------------------- | ------: | ----------: | ----------------------------------------------------- |
| Pull-request CI to green                |      48 |      ~22-25 | Core quality 46.6 (lint 27.0); CodeQL 20-25; macOS 22 |
| Merge                                   |       1 |           1 | owner                                                 |
| dev CI on the merge commit              |   4-48¹ |           4 | 1.7.1 reuse 3.7                                       |
| Stable tag build (parallel: CodeQL dev) |      24 |          24 | Windows staging 18.5; CodeQL dev 20                   |
| Release run until npm accepts           |      18 |          18 | stage 4.6, npm runtime qualification 7.6, publish 5.5 |
| npm processing until installable        |      15 |          15 | external, `TAG pending` 15 min on 1.7.1               |
| **Push to npm accepted**                |  **95** |     **~68** |                                                       |
| **Push to installable**                 | **110** |     **~83** |                                                       |

¹ 4 when the PR run reused its proof; a full matrix of about 48 when it did not.

The lane removes about 27 minutes, all of them on the pull request. The release side (57 minutes,
15 of them npm's own processing) is untouched, so this lane alone does not reach one hour. The
remaining levers are in the publish chain and need the owner's decision: stage and qualify the npm
tarball inside the stable tag build, in parallel with the portable assets (about -13 min), and let
the tag build reuse the pull request's secure-read harness proof on the identical tree (about -4
min). Together they bring push to npm accepted to about 52 minutes.
