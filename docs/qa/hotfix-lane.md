# Hotfix lane

A hotfix repairs one urgent defect and ships at once ([release policy › Hotfix path](../release/release-policy.md#hotfix-path)).
The hotfix lane checks that the PR contains the fix and its release cut. A source change runs the
complete PR matrix. The trusted documentation-only classifier can activate the reduced lane for a
prose-only candidate. Both paths reuse their proof after the merge.

## Who gets it

A pull request enters hotfix admission when all of these hold:

- its head branch starts with `hotfix/` and lives in this repository (never a fork);
- it targets `dev`;
- it changes only the fix and the version cut. `scripts/check-hotfix-lane.mjs` decides that from the
  **base** revision, so the pull request cannot edit the rule that admits it.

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

## Documentation-only fast lane

The reduced job list below applies when the trusted base classifier confirms a documentation-only
diff. Source changes and release cuts that modify runtime inputs keep the full coverage, browser, and
platform matrices. The stable artifact still gets its macOS and Windows install qualifications.

| Check                                                                                                                                                          | Hotfix lane                       | Why                                                          |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- | ------------------------------------------------------------ |
| Change scope, protected branch, verified tree, secret scan                                                                                                     | runs                              | admission and security                                       |
| Core quality: typecheck, `verify:generated`, version and release-impact checks, format, every repository gate (Activity Log, retrieval, context, ADR index, …) | runs                              | finishes beside CodeQL once the whole-repository lint is out |
| Whole-repository `npm run lint` (about 27 min)                                                                                                                 | replaced                          | the Hotfix lane job lints the changed files                  |
| Hotfix lane job: lint of the changed files, `vitest related` for the changed files                                                                             | runs                              | see the limit below                                          |
| Build, scan, SBOM, smoke; CodeQL; Dependency Review; Socket                                                                                                    | runs                              | they protect the published artifact                          |
| `ui`, SonarJS rules, semantic duplication, Linux sandbox egress                                                                                                | runs                              | Chromium and enforced sandbox isolation stay in the PR       |
| Secure-read protocol on the pinned native targets                                                                                                              | tag build                         | native source qualification has no documentation PR receipt  |
| Cross-platform smoke                                                                                                                                           | macOS proof + Windows install leg | the install smokes on both customer platforms                |
| Windows full leg and Windows optional-install leg                                                                                                              | skipped                           | about 25 and 19 min, longer than CodeQL                      |
| Coverage shards, Coverage suite (keiko-ui), Coverage and SonarCloud                                                                                            | skipped                           | replaced by the related tests                                |
| Firefox and WebKit smokes                                                                                                                                      | skipped                           | Chromium (`ui`) stays; engine parity is no hotfix concern    |

`vitest related` follows imports inside the root suite. Workspace packages import each other
through their built `dist/`, so it selects the changed package's own tests and the root tests that
reach the change, not the tests of dependent packages. `keiko-ui` files run under the UI suite's
own configuration.

The `ci` aggregate accepts the reduced plan only with the trusted documentation scope and a
green Hotfix lane verdict.

## After the merge

Use GitHub native auto-merge with a signed squash merge into `dev`. The squash and the PR head must
share the identical Git tree, and every app-bound required check must already have passed when the
merge occurred. The `dev` proof job and Release Advance refuse an incomplete proof. Release-specific
performance evidence pins have a separate green receipt on the same tree.

The stable tag build stages one npm root tarball alongside the portable archives and release input
verification. The native matrix consumes that exact tarball and proves Windows x64, macOS arm64,
and Intel macOS independently. Customer-shape and macOS boundary proofs carry over when the PR
proved them. Otherwise, the tag build supplies those gates before publication. Release publishes the
reviewed artifacts and checks registry visibility.

See the [check execution map](check-execution-map.md) for baseline runs, measured durations and
acceptance timestamps.
