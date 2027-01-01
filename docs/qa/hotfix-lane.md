# Hotfix lane

A hotfix repairs one urgent defect and ships at once ([release policy › Hotfix path](../release/release-policy.md#hotfix-path)).
CI runs the same checks for it as for every other pull request. What `hotfix/` adds is a
restriction: such a branch may carry only the fix and the version cut.

## Who gets it

A pull request is judged as a hotfix when all of these hold:

- its head branch starts with `hotfix/` and lives in this repository (never a fork);
- it targets `dev`;
- it changes only the fix and the version cut. `scripts/check-hotfix-lane.mjs` decides that from the
  **base** revision, so the pull request cannot edit the rule that admits it.

A committed search-quality record under `docs/release/search-quality/` is not admitted: a hotfix
that commits one is an ordinary pull request.

Admitted changes:

- `packages/<workspace>/src/**`, root `src/**` and root `tests/**/*.test.ts` (not `tests/e2e/`,
  `tests/support/`, `tests/fixtures/`); a deleted test file refuses the restriction;
- prose (`docs/**/*.md`), fully generated files (`docs/**/*.generated.*`, which `verify:generated`
  proves) and design-system pages (not its JSON);
- `CHANGELOG.md` and `release-impact.catalog.json`;
- `package.json`, `package-lock.json` and `packages/<workspace>/package.json` when only versions
  moved: the own `version`, internal `@oscharko-dev/*` pins that stay plain versions, and the
  root and workspace entries of the lockfile;
- `docs/qa/package-coverage-baseline.json` when only the per-package `files` counts moved, and
  `docs/release/*-perf-evidence.json` when only measurements moved (no budget, floor or harness).

Everything else is refused, and the `Branch, hotfix and secrets` job **fails** with every refused path:
workflows and `.github/`, `scripts/`, `.githooks/`, configs (`eslint`, `tsconfig`, `vitest`, …),
`native/`, e2e tests, every other file under `docs/` (baselines, registers and pins that gates
read), and any manifest change beyond versions (a dependency, a script, a field). Move the
extra change to an ordinary pull request.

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
