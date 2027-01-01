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
`<out>/artifact/artifact.json`. Of the 39 catalogued journeys, 30 have a Tier 1 (`@smoke`) title,
5 have cases in dedicated lanes and report `not-run` in the default selection, and 4 have no
case yet and report `gap`. With `KEIKO_E2E_ARTIFACT` naming that record,
`tests/e2e/config/playwright.config.ts` starts the installed `keiko ui` instead of the development
runner, with the same isolated state directory, fixture configuration, hermetic outbound traffic and
test pairing secret, and no `NODE_ENV` or development switch. Without the variable every lane runs
exactly as before.

J02, J03, J04 and J06 share the Chromium model lifetime case. Its private instance starts twice
against the same data directory. Each start checks the served shell against the installed package.
The loopback model serves a paced reply so the case can cancel it and send another message.

Run the Knowledge Pod migration separately with
`npm run test:e2e:local-knowledge -- --grep @pod-migration` using its isolated server and corpus.
Each of the English and German cases captures the per-Pod decision in light and dark
mode, then submits the selection through the UI. Check all four `pod-migration-*.png`
captures under the configured evidence root. The test checks the accepted request,
the active model, the indexed document count and the return of the Chat action.

For J39, start on a supported host with neither Docker nor Podman on the search path.
Prepare the checkout with `npm ci` and `npm run build:packages` so the journey can read the
host capability probe. Install Chromium with `npx playwright install chromium` on a fresh lab.
Run `npm run lab:release -- --from tarball /path/keiko.tgz --grep @installed-verification`.
The installed Editor must pass Typecheck and show a failed Lint for the deliberately failing
script. Expect exit 0 and one passing case. J39 stays `partial` because the native host
qualification has its own receipt. Keep the two together. On Windows, also run the native
step lab to establish AppContainer identity and the independent command-runner verdict.

The default output folder is `.keiko-lab/release/` (ignored by git). A run replaces only a missing or
empty folder or one it wrote itself. Exit code 0 means every selected case passed, 1 a case failed or
was flaky, 2 the lab could not produce a trustworthy result (install, start or report missing, no
case passed, or any selected case was skipped, an optional one too). The default smoke run also requires a passing J22 time-advance case
(`uf-4630`). A missing or skipped case invalidates the run even when other journeys pass.
An expected failure cannot qualify a release. A focused `--grep` run only covers its selection.

### Reading the result

`<out>/result.json` and `<out>/summary.md` are body-free: product version, how it was installed,
the lab version, test counts and every journey's state. The JSON includes the UTC date, Node, OS
and Playwright versions, journey counts by state and `trustworthy`. Exit 2 marks the evidence as
untrustworthy. A failed preparation or missing report leaves a metadata-only result. A completed
report lists failed and flaky cases and the count of runner errors under **Failures** when present.

| State        | Meaning                                                                  |
| ------------ | ------------------------------------------------------------------------ |
| `green`      | Every case of a fully covered journey passed                             |
| `partial`    | Every case passed, but the catalogue names part of the goal as uncovered |
| `red`        | A case failed or was flaky                                               |
| `partly-run` | Some cases passed, others were not selected or skipped                   |
| `not-run`    | The journey has cases, none ran (they live in another lane or `--grep`)  |
| `gap`        | The catalogue names the goal, no case exists yet                         |

The lab version is the catalogue's `labVersion` number plus a digest of the working sources (including untracked additions and excluding ignored additions and deleted files) under
`tests/e2e/` and `scripts/testing/release-lab/`. It changes with any journey or lab change, so a
result is only compared with another of the same lab version; an instrument change never reads as
product progress.

## The journey catalogue

`tests/e2e/journeys/catalogue.json` counts coverage in user goals, not code lines. Each journey has
a goal in the person's words, a status (`covered`, `partial` with the missing part in `gap`, or
`gap`), its cases and the user findings it guards. A case names a spec file and a test title exactly
as written in the source; `${…}` placeholders each match at least one character. Include literal text outside the placeholders so a case cannot match every test in a file. Keep escapes as written in the spec.
`tests/e2e/journey-catalogue.static.test.ts` fails when a case names no active test or a status
disagrees with its cases. The same matcher
(`scripts/testing/release-lab/journey-match.mjs`) decides what the report counts.

Every new journey with cases requires a referenced test whose own title contains
`@smoke`. The static catalogue check also pins the outstanding installed cases.
J17 and J19 use a separate indexing server and corpus. J24 needs the issue provider
fixture, J31 uses a dedicated update server and J39 requires the host described above.
Move each into the default selection with a case that works against the installed
artifact, then remove its id from the outstanding set. A matching title proves
selection intent. The installed receipt supplies the verdict.

To add a journey, append it with the next free id and its cases, or as a `gap` without cases.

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
