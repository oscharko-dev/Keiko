# All-round release lab

Epic [#4857](https://github.com/oscharko-dev/Keiko/issues/4857). One lab that exercises as close to
every user-facing function as possible, pushes each to its limits, and keeps every customer-reported
defect as a permanent case. It sits next to the specific labs (Coding Workbench live lab, connector
labs, memory and RAG benchmarks, hardened browser lab, Windows cross-test machine) and replaces none
of them. Its instrument entries are `release-lab-tier1`, `release-lab-tier2` and
`release-lab-explorer` in the [instrument register](instruments/register.json).

| Tier | What                                                                                       | State     |
| ---- | ------------------------------------------------------------------------------------------ | --------- |
| 1    | Every catalogued journey once, against the installed artifact, scripted model, zero flakes | built     |
| 2    | Nightly: real model, limits, chaos proxy, macOS and Windows                                | not built |
| 3    | Agent testers on demand, through the real UI, with personas and a time budget              | not built |

## Tier 1 in one command

```bash
npm run build && npm run prepare:bin && npm run build:ui   # only for the default --from checkout
npm run lab:release                                       # pack this checkout, install, run, report
npm run lab:release -- --from npm 1.5.18                  # a published release
npm run lab:release -- --from tarball /path/keiko.tgz     # a given package
npm run lab:release -- --out /tmp/lab --grep uf-4757      # another output folder, a subset
```

`scripts/testing/release-lab/prepare-artifact.mjs` installs the package into
`<out>/artifact/install` with `npm install --ignore-scripts` (optional dependencies included, no
install script, as the owner decisions for the folder packages require), and writes
`<out>/artifact/artifact.json`. Of the 38 catalogued journeys, 23 have a Tier 1 (`@smoke`) case,
7 are covered only by other lanes (nightly or per-issue suites) and report `not-run`, and 8 have no
case yet and report `gap`. With `KEIKO_E2E_ARTIFACT` naming that record,
`tests/e2e/config/playwright.config.ts` starts the installed `keiko ui` instead of the development
runner, with the same isolated state directory, fixture configuration, hermetic outbound traffic and
test pairing secret, and no `NODE_ENV` or development switch. Without the variable every lane runs
exactly as before.

The default output folder is `.keiko-lab/release/` (ignored by git). A run replaces only a missing or
empty folder or one it wrote itself. Exit code 0 means at least one case ran and every executed case
passed. Exit code 1 means a case failed or was flaky, even when it was the only case. Exit code 2
means the lab could not produce trustworthy evidence, for example when the artifact could not start,
the report was missing, or every selected case was skipped.

### Reading the result

`<out>/result.json` and `<out>/summary.md` are body-free. The report includes the product and lab
versions, install source, toolchain, test counts and each journey's state. The summary links the
journey to its user finding and notes any coverage gaps. For failed or flaky cases it records the
case title and available trace paths relative to the checkout. The JSON result marks an exit-2
report with `trustworthy: false`.

| State        | Meaning                                                                  |
| ------------ | ------------------------------------------------------------------------ |
| `green`      | Every case of a fully covered journey passed                             |
| `partial`    | Every case passed, but the catalogue names part of the goal as uncovered |
| `red`        | A case failed or was flaky                                               |
| `partly-run` | Some cases passed, others were not selected or skipped                   |
| `not-run`    | The journey has cases, none ran (they live in another lane or `--grep`)  |
| `gap`        | The catalogue names the goal, no case exists yet                         |

The lab version is the catalogue's `labVersion` number plus a digest of present tracked and
untracked non-ignored sources under `tests/e2e/` and `scripts/testing/release-lab/`. It hashes the
bytes of each file, including binary fixtures. Compare results that share a lab version so an
instrument change never reads as product progress.

## The journey catalogue

`tests/e2e/journeys/catalogue.json` counts coverage in user goals, not code lines. Each journey has
a goal in the person's words, a status (`covered`, `partial` with the missing part in `gap`, or
`gap`), its cases and the user findings it guards. A case names a spec file and the literal text of
its test title. A parameterised title includes its `${…}` expressions as written in the source and
at least one literal part. A final placeholder can match any non-empty suffix.
`tests/e2e/journey-catalogue.static.test.ts` fails when a case names no active test or a status
disagrees with its cases. The same matcher
(`scripts/testing/release-lab/journey-match.mjs`) decides what the report counts.

A `covered` catalogue entry reports `green` once all its cases pass. A `partial` entry retains its
coverage gap even when its cases all pass. A journey covered only in other lanes reports `not-run`
in Tier 1. Run outcomes also distinguish test failures, incomplete selections and wholly skipped
cases as described in the state table.

To add a journey: append it with the next free id and its cases, or as a `gap` without cases.

## Customer defects as permanent cases

Every customer-reported defect gets a case in `tests/e2e/user-findings.spec.ts` named
`uf-<issue> <the customer's expectation> @smoke`, and its journey lists the issue under
`userFindings`. A case references the public issue only; no customer data, logs or environment
details. A user finding counts as fixed when its case is green in the lab, and the case must be red
against the last release that still had the defect.

## Calibration

The lab is a calibrated instrument: it must go red on a known-bad build and green on a known-good
one, before its results count and again whenever the lab changes.

### Calibration record

**2026-12-18, negative control** (commits of #4857, lab version `1+056741ee92ec` before the case
moved to J16):

| Build                   | Command                                                   | Result                                          |
| ----------------------- | --------------------------------------------------------- | ----------------------------------------------- |
| npm 1.5.15 (known bad)  | `npm run lab:release -- --from npm 1.5.15 --grep uf-4757` | exit 1: the answer never carried the PDF's text |
| npm 1.5.18 (known good) | `npm run lab:release -- --from npm 1.5.18 --grep uf-4757` | exit 0                                          |

The pairing fixture names the pre-1.5.16 session cookie path only for an installed release older
than 1.5.16, the release that put the workspace routes behind pairing (#4673), so such a control can
start at all. Every current build must still issue the workspace cookie.

**2026-12-18, repeatability on npm 1.5.18** (all chromium `@smoke` cases, Linux):

- First run: the accessibility checks failed because they injected axe as an inline script, which
  the artifact's Content-Security-Policy refuses. They now inject through the DevTools protocol, so
  the policy stays enforced during every journey. After that fix all cases passed.
- Three further full runs with `npm run lab:release -- --from npm 1.5.18`: 156 of 157 passed in
  9.4 minutes (the one failure, in the memory journal, passed 3 of 3 times when repeated alone, and
  the run shared the machine with a memory-heavy type check), then 157 of 157 passed twice in a row
  on an otherwise idle machine, in 7.1 and 7.0 minutes, with identical case outcomes.
