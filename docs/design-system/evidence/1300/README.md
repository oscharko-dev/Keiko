# Historical evidence — Issue #1300 (Design System 0.4.0 visual-regression + acceptance capstone)

Consolidated, re-runnable historical proof that the migrated 0.4.0 surfaces (children #1292–#1299) resolved to the
governed reference, render across the full theme/contrast/motion/viewport matrix, pass accessibility, and have
been visually accepted. The narrative, surface matrix, tolerance, retention, designer-acceptance notes and the
final variance register are in [`../../visual-regression.md`](../../visual-regression.md); the governance gates
are in [ADR-0051](../../../adr/ADR-0051-design-system-visual-regression-and-acceptance-gate.md).

The commands below retain historical fixture scope. They are not direct CI entry points, but current UI
regression tests verify their committed proofs against the declared source inputs. When those inputs change,
regenerate the original producers before claiming those tests pass. Their non-zero assertions remain active;
these fixture proofs do not replace applicable product journeys or qualify capabilities they do not exercise.

Since #4809 (2026-12-17) the manifests bind the proofs through projections in
[`scripts/lib/design-evidence-sources.mjs`](../../../../scripts/lib/design-evidence-sources.mjs) instead of
their raw bytes:

- the root `package.json` is no longer an input: no stylesheet, fixture, capture or producer reads its
  scripts or metadata, and every dependency it declares reaches the proofs through the lockfile;
- `package-lock.json` is hashed as the resolved closure of `packages/keiko-ui` (its build and test
  toolchain included) and of the producers' own packages (`playwright`, `@playwright/test`,
  `axe-core`, `postcss`): path, version and integrity of every package in that closure. Keiko's own
  release version and internal `@oscharko-dev/*` specifiers are left out;
- `packages/keiko-ui/package.json` is hashed without its `version` and internal specifiers.

A dependency bump outside the render closure, a script rename or a release version change therefore
no longer touches the proofs. Any change inside the closure, and any change to another declared input,
still requires the rerun. A required closure package that does not resolve fails the digest closed.

The #4809 change itself rebound the committed digests without a rerun: the four proofs matched the
previous digests of the same files on `dev` 608aa39f, no file a producer renders with changed, and only
the digest function (`design-evidence-sources.mjs`, a declared input that computes hashes and renders
nothing) and the input list changed.

## How to reproduce

From the repo root, after `npm ci` and `npx playwright install chromium`:

```bash
# 1. Component reference fidelity + accessibility smoke + performance smoke (0-diff gate, dark+light)
node docs/design-system/evidence/1300/equivalence-harness.mjs

# 2. Running-app cross-theme / cross-viewport screenshot bundle (builds its exact static export)
node docs/design-system/evidence/1300/browser/capture.mjs

# 3. Editor matrix: token-tier fidelity (0-diff gate) + the seven editor reference pages
node docs/design-system/evidence/1300/editor/capture.mjs

# 4. Accessibility: axe-core WCAG 2.1 A/AA across the seven modes (zero serious/critical,
#    with unresolved incomplete findings requiring a checked-in disposition)
node docs/design-system/evidence/1300/a11y/axe-proof.mjs
```

Each script exits non-zero on a gate failure. The component harness also fails on missing selector probes,
stale CSS hashes, a non-scrollable bounded-row smoke, scroll-position failure, or sticky-header drift. The
browser harness rebuilds the static export, records a digest of its emitted CSS, serves it through a
realpath-confined loopback server, blocks non-loopback outbound requests, and fails on page errors, missing
required selectors, visible error notices, crashed window bodies, unexpected API requests, or unavailable
workspace trust in any scenario. Its manifest records the SHA-256 of the capture harness itself so committed
artifacts cannot be reused after the generator changes. The editor harness fails unless all 14 expected
reference-page captures are present and error-free. The running editor (Monaco registration, tabs/splits, diagnostics, find/replace,
ghost text, agent prompts) is proven by
`npm run test:e2e:editor-fidelity-1295` and `-1296`, whose captures are committed under
[`../1295/editor/`](../1295/editor/) and [`../1296/editor/`](../1296/editor/).

## Environment

- Headless Chromium via Playwright 1.64.1 (`chromium`), Node 26.13.1 and npm 11.20.0.
- Fidelity gates use `page.setContent` / `file://` (no server — CodeQL-safe); the running-app capture serves
  `packages/keiko-ui/out` over a realpath-confined loopback server and stubs same-origin API responses with
  deterministic `keiko.workspace.v4` workspace-window state.
- axe-core is injected from the workspace dependency (`node_modules/axe-core/axe.min.js`); no network.

## Tolerance & retention

- **Tolerance:** computed-value fidelity, colours canonicalised to sRGB via an in-page `<canvas>`, **≤ 1 LSB
  per channel**. 0-diff gated in Dark + Light; HC / forced-colors / reduced-motion / accent-derived recorded.
- **Retention:** all PNG + JSON artifacts are committed in-repo here, so the baseline travels with the source
  it proves; the `Issue #1300` vitest block pins the proofs against the product CSS and independently rejects
  a browser manifest whose LF-normalized capture-source digest differs from the checked-in harness.

## Review template parser dependency refresh

The four producers were rerun on 2026-12-04 after the root dependency manifest changed for the
review template parser's independent Markdown tests. Component and editor fidelity retained 427
and 160 passing probes respectively. All 108 running-app captures and 14 editor reference captures
were produced. The seven accessibility modes reported zero serious or critical findings and zero
unresolved incomplete findings.

The four producers ran again on 2026-12-04 from `771b840fc` after `marked` became a production
dependency. Component and editor fidelity passed with zero gated differences. All 108 running-app
and 14 editor reference captures completed. The seven accessibility modes reported zero violations
and zero unresolved incomplete findings.

The four producers ran again on 2026-12-22 (Linux x64, Node 26.13.1) after `es-toolkit`, which Mermaid
loads, moved to 1.53.1 for GHSA-mc5p-3gj7-h877. The app fixture now answers the read of the embedding
model migration, which the interface has sent since #4888. Component and editor fidelity passed with
zero gated differences, all 108 running-app and 14 editor reference captures completed, and the seven
accessibility modes reported zero serious or critical and zero unresolved incomplete findings.

The four producers ran again on 2026-12-23 (Linux x64, Node 26.13.1) after the design system's style
sheets and pages changed for the packages joined after 1.8.0. Component and editor fidelity passed
with zero gated differences, all running-app and editor reference captures completed, and the
accessibility modes reported zero serious or critical and zero unresolved incomplete findings.

The four producers ran again on 2026-12-26 (Linux x64, Node 26.15.1, the preinstalled Chromium of a
cloud container) after `globals.css` lost the Chat History rules that no element uses any more (#4931).
Component and editor fidelity passed with zero gated differences, all 108 running-app and 14 editor
reference captures completed, and the seven accessibility modes reported zero serious or critical and
zero unresolved incomplete findings. The four records bind the new style sheet.
None of the captures shows the Chat History. The 12 of the Relationships window on tablet and phone were
committed as produced: since release 1.10.0 that window puts its detail below the list there. The other
captures that came out with other bytes were not kept; the committed captures stay.

The four producers ran again on 2027-01-01 (Linux x64, Node 26.13.1) after the editor got its own
colours for forced colours (#5012). The app fixture now answers the read of damaged databases, which
the interface sends at the start since this release. Component and editor fidelity passed with zero
gated differences, all 108 running-app and 14 editor reference captures completed, and the seven
accessibility modes reported zero serious or critical and zero unresolved incomplete findings. The
captures are committed as produced: they also show the one-row composer and the named model in Chat.

## Artifact index

| File                                                                                         | What                                                                                              |
| -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `consolidated-fidelity-proof.json`                                                           | component reference fidelity (427 probes, 0 gated diffs), a11y smoke, perf smoke, accent record   |
| `01-dark.png` … `07-reduced-motion.png`                                                      | component union rendered in the 7 modes                                                           |
| `08-compact-density.png`, `09-responsive.png`, `10-focus-visible.png`, `11-bounded-rows.png` | density / responsive / focus / perf-smoke renders                                                 |
| `browser/manifest.json` + `browser/{desktop,tablet,mobile}__*__*.png`                        | running-app shell + seeded high-traffic surfaces, 6 scenarios × 6 modes × 3 viewports (108 shots) |
| `editor/editor-fidelity-proof.json`                                                          | editor token fidelity (160 gated probes, 0 diffs) + accent + reference-only buckets               |
| `editor/ref-editor-*-{dark,light}.png`                                                       | the 7 editor reference pages (14 shots)                                                           |
| `a11y/a11y-proof.json`                                                                       | axe-core results per mode (0 serious/critical, 40 passes/mode)                                    |

## Results (committed run)

- Component reference fidelity: **427 probes, 0 gated diffs** (Dark + Light); 0 recorded diffs in HC/forced/reduced. `PASS`.
- Editor token fidelity: **160 gated probes, 0 gated diffs**; 10 accent-derived recorded; 3 reference-only recorded (→ #1373/#1390). `PASS`.
- Accessibility: axe-core 4.12.0, **0 serious/critical** in all 7 modes (40 passes/mode); unresolved
  incomplete findings are 0 after the checked-in `color-contrast` disposition. `PASS`.
- Performance smoke: 250-row bounded table, ~0.1 ms, sticky-header delta 0 px. `PASS`.
- Running-app bundle: **108 shots** (shell plus chat/Quality Intelligence/Local Knowledge,
  MemoriaViva/Relationships, Files/Editor, and desktop/constrained Git-client scenarios), shell present
  in every mode/viewport, required selectors present, and 0 page errors, visible error notices, crashed
  window bodies, unexpected API requests, or unavailable workspace-trust states.

## SonarCloud CSS maintenance — 2026-10-24

The original four producers were regenerated for the reported CSS maintenance on Node 24.22.0
(macOS arm64). Component fidelity retains 427 probes with zero gated or recorded differences;
editor token fidelity retains zero gated differences and all 14 reference captures; the seven-mode
accessibility proof retains zero serious/critical violations and zero unresolved incomplete findings.
The 108 running-app captures retain zero page errors, unexpected API requests, missing selectors,
crashed windows or unavailable workspace-trust states. The browser fixture now supplies the three
existing browser-approval, empty-draft and absent-skill reads through exact paths and canonical empty
responses. Unexpected requests still fail closed.

The additional [CSS preservation producer](../sonarcloud-2026-10-24/css-preservation.mjs) compares
32 fixtures against the pinned pre-change source, including interaction states, pseudo-elements,
late-loaded Monaco styles and the changed CSS Modules. It records 34,944 equal computed values and
binds the producer and source digests in its sibling proof JSON. This remains fixture qualification.
The separate running-editor smoke is not green; its menu-selection and desktop-hover failures also
reproduce with the original stylesheet. See the complete
[SonarCloud review record](../../../qa/sonarcloud-blocker-medium-2026-10-24.json) for the actual gate
outcomes and limitations. No failure or rule was suppressed to produce these artifacts.

## Merge into PR #4064 — 2026-10-24

The producers bind `package.json`, `package-lock.json` and `packages/keiko-ui/package.json`, which
the merge of `dev` into PR #4064 changes (its own dependency and package updates). The same four
original producers were rerun on the merged tree on Node 24.22.0 (macOS arm64) and all passed:
component fidelity with zero gated differences and no missing selectors, editor token fidelity with
all 14 reference captures, the seven-mode accessibility proof with zero serious/critical violations
and zero unresolved incomplete findings, and all 108 running-app captures with zero page errors,
unexpected API requests, missing selectors, crashed windows or unavailable workspace-trust states.
No gate, fixture or rule was changed.

## Coding runtime pin 1.1.4 — 2026-10-26

The pin of the optional coding-runtime packages to 1.1.4 changes `package.json` and
`package-lock.json`, which these producers bind. The same four original producers were rerun on the
pinned tree on Node 24.22.0 (macOS arm64) and all passed: component fidelity with 427 probes and
zero gated or recorded differences, editor token fidelity with 160 gated probes, zero gated
differences and all 14 reference captures, the seven-mode accessibility proof with zero
serious/critical violations and zero unresolved incomplete findings, and all 108 running-app
captures with zero page errors, unexpected API requests, missing selectors, crashed windows or
unavailable workspace-trust states. No gate, fixture or rule was changed.

## Coding runtime pin 1.1.5 — 2026-11-15

The pin of the optional coding-runtime packages to 1.1.5 (OpenCode 2.2.5, #4359) changes
`package.json` and `package-lock.json`, whose digests these four proofs bind. Only those two input
digests were updated in the proofs; the producers were not rerun, because no stylesheet, fixture,
token or component changed and the captures bind nothing but those source bytes. No gate, fixture or
rule was changed.

## Release 1.3.0 — 2026-10-26

The 1.3.0 version bump changes `package.json`, `package-lock.json` and
`packages/keiko-ui/package.json`, which these producers bind. The same four original producers were
rerun on the release tree on Node 24.22.0 (macOS arm64) and all passed: component fidelity with 427
probes and zero gated or recorded differences, editor token fidelity with 160 gated probes, zero
gated differences and all 14 reference captures, the seven-mode accessibility proof with zero
serious/critical violations and zero unresolved incomplete findings, and all 108 running-app
captures with zero page errors, unexpected API requests, missing selectors, crashed windows or
unavailable workspace-trust states. No gate, fixture or rule was changed.

## qs override 6.16.1 — 2026-10-27

Raising the `qs` override to 6.16.1 for GHSA-6pq8-jhm2-2vcw (#4098) changes `package.json` and
`package-lock.json`, which these producers bind. The same four original producers were rerun on that
tree on Node 24.18.0 (macOS arm64) and all passed: component fidelity with zero gated differences,
editor token fidelity with all 14 reference captures, the seven-mode accessibility proof with zero
serious/critical violations and zero unresolved incomplete findings, and all 108 running-app captures
with zero page errors, unexpected API requests, missing selectors, crashed windows or unavailable
workspace-trust states. No gate, fixture or rule was changed.

## Release 1.3.1 — 2026-10-27

The 1.3.1 version bump changes `package.json`, `package-lock.json` and
`packages/keiko-ui/package.json`, which these producers bind. The same four original producers were
rerun on the release tree after `dev` (including the `qs` override above) was merged into it, on
Node 24.18.0 (macOS arm64), and all passed: component
fidelity with 427 probes and zero gated or recorded differences, editor token fidelity with 160 gated
probes, zero gated differences and all 14 reference captures, the seven-mode accessibility proof with zero
serious/critical violations and zero unresolved incomplete findings, and all 108 running-app
captures with zero page errors, unexpected API requests, missing selectors, crashed windows or
unavailable workspace-trust states. No gate, fixture or rule was changed.

## MCP and Jira Chat integration — 2026-10-28

The original four producers were regenerated in the isolated Linux arm64 environment with Node 24.18.0
and npm 11.16.0 from `01e3858cd`, plus the MCP CSS class-prefix repair and the exact empty connector-list
fixture. The first complete browser run rejected 18 previously unstubbed `GET` requests from the new
Jira-pod view. The fixture now answers only `/api/atlassian-connectors/credentials` with the existing
`{ credentials: [] }` envelope; unexpected paths and methods still fail closed. All four producers were
then rerun, so their 29 declared source fingerprints also bind the updated harness.

Component fidelity passed 427 probes with zero gated differences. Editor fidelity passed 160 probes with
zero gated differences and all 14 reference captures; the previously recorded, non-gated dark high-contrast
bracket-color difference remains recorded. The seven-mode accessibility proof has zero violations and zero
unresolved incomplete findings. All 108 running-app captures have zero page errors, missing selectors,
error notices, crashed windows, unavailable trust states and unexpected API requests. All 287 unchanged
CSS/proof tests and 25 producer/freshness tests passed. No threshold, exception or suppression changed.

The regenerated browser and editor-reference captures were visually inspected. The historical canvas
fixtures retain window positions extending beyond narrow viewports, as the prior baseline did; these images
are not a complete mobile interaction qualification. Reference pages depicting an agent in the Editor
remain historical design references, not evidence of an available Editor agent. MCP/Jira live effects and
model behavior are qualified separately in the epic evidence.

## Release 1.3.2 — 2026-10-28

The 1.3.2 version bump changes `package.json`, `package-lock.json` and
`packages/keiko-ui/package.json`, which these producers bind. The same four original producers were
rerun on the release tree on Node 24.18.0 (macOS arm64), and all passed: component
fidelity with 427 probes and zero gated or recorded differences, editor token fidelity with 160 gated
probes, zero gated differences and all 14 reference captures, the seven-mode accessibility proof with zero
serious/critical violations and zero unresolved incomplete findings, and all 108 running-app
captures with zero page errors, unexpected API requests, missing selectors, crashed windows or
unavailable workspace-trust states. No gate, fixture or rule was changed.

## PR #4093 exact Linux producer run — 2026-10-29

The four original producers passed in the clean Linux checkout at exact source
`4c129452229068c2cbde5d454b5add0d02187933` (Node 24.18.0, npm 11.16.0,
Playwright 1.64.1). Component fidelity covered 427 probes with zero gated or
recorded differences. Editor token fidelity covered 160 gated probes with zero
gated differences and all 14 reference captures; ten accent differences remain
recorded and three tokens remain reference-only. The seven-mode axe proof had zero
violations and zero unresolved incomplete findings. All 108 running-app captures
had zero page errors, missing selectors, visible error notices, crashed windows,
unavailable workspace-trust states or unexpected API requests. The refreshed Linux
release bundle record measures 388 static-export files; B1/B2/B3 and the editor
bundle-size gate pass. No producer assertions, tolerances or budgets changed.

These are synthetic visual fixtures; real MCP/Jira effects and model behavior are
qualified separately.

## minimatch and glob advisory overrides — 2026-10-31

GHSA-g3hv-75wg-m249 and GHSA-3g3m-2fjr-6pw4 moved the root overrides to minimatch 11.0.3 and glob
14.0.3, which changes `package.json` and `package-lock.json`, two of the declared source inputs. The
four original producers were rerun on that tree on Node 24.18.0 (macOS arm64), as for release 1.3.2,
and all passed: component fidelity with zero gated differences and no missing selectors, editor
token fidelity with zero gated differences and all 14 reference captures, the seven-mode
accessibility proof with zero serious/critical violations and zero unresolved incomplete findings,
and all 108 running-app captures with zero page errors, unexpected API requests, missing selectors,
crashed windows or unavailable workspace-trust states. No gate, fixture or rule was changed.


## Release 1.3.4 input refresh — 2026-10-31

The canonical version cut changes the root/workspace manifests and lockfile, which
are declared producer inputs. All four original producers were rerun against the
1.3.4 source on macOS arm64, Node 24.22.0, npm 11.19.1 and Playwright 1.64.1.
The normalized third-party dependency graph is unchanged by this version cut.
Component and editor fidelity passed with zero gated differences and no missing
selectors; all 14 editor references and 108 running-app captures completed without
errors. The seven-mode accessibility proof has zero serious/critical violations
and zero unresolved incomplete findings. The source-input regression passes all
281 tests. No producer assertion, tolerance, budget or source stylesheet changed.
These remain synthetic historical fixtures; they do not qualify model behavior.

## Release 1.3.5 input refresh — 2026-11-01

The canonical version cut changes the root/workspace manifests and lockfile, which are declared
producer inputs. All four
original producers were rerun against the 1.3.5 source on macOS arm64, Node 24.18.0. Component
and editor fidelity passed with zero gated differences and no missing selectors; all 14 editor
references and 108 running-app captures completed without errors. The seven-mode accessibility
proof has zero serious/critical violations and zero unresolved incomplete findings. No producer
assertion, tolerance, budget or source stylesheet changed. These remain synthetic historical
fixtures; they do not qualify model behavior.

## PR #4182 Jira requirements integration input refresh — 2026-11-02

The per-package repository lint changes `package.json`, a declared producer input. The four original
producers were rerun on macOS arm64, Node 24.18.0, as for releases 1.3.4 and 1.3.5. The first browser
run rejected one previously unstubbed `GET /api/mcp/servers`, read by the new Chat Connectors menu,
in all 18 chat-quality captures. The fixture now answers only that path with an empty MCP settings
snapshot (`{ revision, servers: [] }`); other paths and methods still fail closed. All four producers
were then rerun, so the declared source fingerprints also bind the updated harness. Component
fidelity passed with zero gated differences and no missing selectors; editor fidelity passed with
zero gated differences and all 14 reference captures; the seven-mode accessibility proof has zero
serious/critical violations and zero unresolved incomplete findings; all 108 running-app captures
have zero page errors, unexpected API requests, missing selectors, crashed windows or unavailable
workspace-trust states. No producer assertion, tolerance, budget or source stylesheet changed.

## PR #4182 composer wrap input refresh — 2026-11-02

The composer's controls now wrap below a 400 px container instead of overlapping, which changes
`globals.css`, a declared producer input. The four original producers were rerun on macOS arm64, Node
24.18.0. Component fidelity passed with zero gated differences and no missing selectors; editor
fidelity passed with zero gated differences and all 14 reference captures; the seven-mode
accessibility proof has zero serious/critical violations and zero unresolved incomplete findings; all
108 running-app captures passed. No producer assertion, tolerance or budget changed.

## Release 1.4.0 input refresh — 2026-11-03

The canonical version cut changes the root/workspace manifests and lockfile, which are declared
producer inputs. All four original producers were rerun against the 1.4.0 source on macOS arm64,
Node 24.18.0. Component and editor fidelity passed with zero gated differences and no missing
selectors; all 14 editor references and 108 running-app captures completed without errors. The
seven-mode accessibility proof has zero serious/critical violations and zero unresolved incomplete
findings. No producer assertion, tolerance, budget or source stylesheet changed. These remain
synthetic historical fixtures; they do not qualify model behavior.

## PR #4292 PDF citation frame input refresh — 2026-11-07

The PDF citation preview gained two prefixed classes (`.cmpPageLayer`, `.cmpCitationBox`) in
`PdfCitationPreviewWindow.module.css`, a declared producer input. All four original producers were
rerun on macOS arm64, Node 24.22.0, npm 11.19.1 and Playwright 1.64.1. Since #4260 the desktop boot
boundary reads `GET /api/workspace/state` and scopes the persisted layout keys by its `storageId`, so
the running-app capture fixture now answers that one path with a fixed storage identity and no
server-side layout and seeds its windows under the scoped keys; every other path and method still
fails closed. Component fidelity passed with 427 probes and zero gated or recorded differences and no
missing selectors; editor fidelity passed with zero gated differences and all 14 reference captures;
the seven-mode accessibility proof has zero serious/critical violations and zero unresolved
incomplete findings; all 108 running-app captures have zero page errors, unexpected API requests,
missing selectors, crashed windows or unavailable workspace-trust states. No producer assertion,
tolerance or budget changed.

## Jira UI regression closeout — 2026-11-08

The four original producers were rerun in the isolated Linux arm64 container with Node 24.18.0
for PR #4288. The inherited `package.json` fingerprint was stale; no source-input list, fixture,
assertion or threshold was relaxed. Component fidelity retains 427 probes with zero gated or
recorded differences. Editor fidelity retains all 14 reference captures and zero gated differences;
its previously documented accent and reference-only differences remain recorded. Accessibility
retains zero serious/critical violations and zero unresolved incomplete findings. All 108 browser
captures retain zero page errors, unexpected API requests, missing selectors, crashed windows,
visible error notices and unavailable workspace-trust states. Representative browser and editor
captures were visually inspected. These historical design fixtures do not qualify live Jira effects.

## PR #4288 lab script input refresh — 2026-11-09

The Jira lab role-journey scripts added six entries to `package.json`, a declared producer input. The
four original producers were rerun in the isolated Linux arm64 container with Node 24.18.0 and the
Playwright Chromium revision the lockfile pins. Component fidelity retains 427 probes with zero gated
or recorded differences and no missing selectors. Editor fidelity retains all 14 reference captures
and zero gated differences; its previously documented accent and reference-only differences remain
recorded. Accessibility retains zero serious/critical violations and zero unresolved incomplete
findings across the seven modes. All 108 browser captures retain zero page errors, unexpected API
requests, missing selectors, crashed windows, visible error notices and unavailable workspace-trust
states. No producer assertion, tolerance, fixture or budget changed.

## PR #4288 production build type-check input — 2026-11-10

`packages/keiko-ui/next.config.mjs`, a declared producer input, now points the production build's
type check at `tsconfig.build.json`, so the build fits a 2 GB V8 heap. The four original producers
were rerun in the isolated Linux arm64 container with Node 24.18.0 and the Playwright Chromium
revision the lockfile pins. Component fidelity retains 427 probes with zero gated or recorded
differences and no missing selectors. Editor fidelity retains all 14 reference captures and zero gated
differences. Accessibility retains zero serious/critical violations and zero unresolved incomplete
findings across the seven modes. All 108 browser captures retain zero page errors, unexpected API
requests, missing selectors, crashed windows, visible error notices and unavailable workspace-trust
states. The records rebind only the `next.config.mjs` digest; the committed captures are kept. No
producer assertion, tolerance, fixture or budget changed.

## PR #4375 dependency input refresh — 2026-11-12

Dependabot #4350 and #4326, taken within the seven-day cooldown, change the root and `keiko-ui`
manifests and the lockfile (Next.js 16.4.5, Vite 8.3.5, PostCSS 8.5.32, KaTeX 0.19.1 and the
ProseMirror patches among them), all declared producer inputs. The four original producers were
rerun in the isolated Linux arm64 container with Node 24.18.0 and the Playwright Chromium revision
the lockfile pins. Component fidelity retains 427 probes with zero gated or recorded differences and
no missing selectors. Editor fidelity retains all 14 reference captures and zero gated differences;
its previously documented accent and reference-only differences remain recorded. Accessibility
retains zero serious/critical violations and zero unresolved incomplete findings across the seven
modes. All 108 browser captures retain zero page errors, unexpected API requests, missing selectors,
crashed windows, visible error notices and unavailable workspace-trust states. The captures are
committed as recaptured: the memory-relationships workspace now shows the current Memory autonomy
copy (the kept 2026-11-10 captures predated it), and the editor references move by a few pixels of
line height with unchanged content. Representative captures were visually inspected. No producer
assertion, tolerance, fixture or budget changed.

## Release 1.5.0 and Node 26 — 2026-11-15

All four original producers were rerun from `860edf47877a205feab6aa18e0db4154d60b885a`
in the isolated Linux arm64 gate container with Node 26.13.1, npm 11.20.0 and the locked
Playwright 1.64.1 browsers. All 133 PNGs and four JSON records were regenerated and imported;
their 29 declared source fingerprints match the release inputs.

Component fidelity passed all 427 probes with zero gated or recorded differences and no missing
selectors. Editor fidelity passed 160 gated probes and all 14 reference captures; the existing
non-gated dark high-contrast bracket-color difference remains recorded. The seven-mode axe proof
has zero serious/critical violations and zero unresolved incomplete findings. All 108 browser
captures have zero page errors, unexpected API requests, missing selectors, crashed windows,
visible error notices or unavailable workspace-trust states. No producer, tolerance, disposition,
fixture or budget changed.

Representative desktop, mobile, constrained Git, high-contrast and editor-reference captures were
independently inspected. The fixed fixture windows retain their existing clipping on narrow
viewports, and the browser's historical health mock retains its fixture version; these captures
are neither complete responsive interaction qualification nor evidence of the product version.
The editor references remain historical design pages. Existing non-gated differences and the
accessibility disposition are unchanged.

Editor bundle-size and B1/B2/B3 release-evidence checks remain separate gates, as does D12 performance
qualification. These are synthetic fixture proofs; the independently audited Jira AC1/AC3
measurements and the fresh 1.5.0 build/reload supplement are recorded separately in
[`4390-release-evidence.json`](../../../qa/4390-release-evidence.json).

## Release 1.5.1 input metadata — 2026-11-16

The release changes three of the 29 declared shared inputs (`package.json`, `package-lock.json`
and `packages/keiko-ui/package.json`). The `designEvidenceSourceHashes` producer recalculates the
ordered list for each of the four proofs. The other 26 digests match the prior input inventory.
The proofs retain their Linux captures, rendered CSS digest, measurements, tolerances and
accessibility records.

A separate macOS arm64 run used Node.js 26.13.1, npm 11.20.0 and the locked Playwright browsers.
All 427 component probes, 160 editor fidelity probes, 14 editor reference captures and 108 browser
captures passed. The seven accessibility modes reported zero serious or critical violations and
zero unresolved findings. System-font rasterization and line height differed from the Linux
captures. The macOS measurements and captures carry their own local run metadata.

## Release 1.5.2 and retired surfaces — 2026-11-17

PR #4448 retires the standalone Documentation Browser and the Agent preset launcher, which changes
the rendered product. All four original producers were rerun from
`2a1171e4efa17f14c760ab5856a6a741abf2bcf8` in the isolated Linux arm64 gates container with Node
26.13.1, npm 11.20.0 and the locked Playwright browsers. All 133 PNGs and four JSON records were
regenerated. The 29 declared source inputs are unchanged since that run.

Component fidelity passed all 427 probes with zero gated or recorded differences and no missing
selectors. Editor fidelity passed with all 14 reference captures and no capture errors. All 108
browser captures have zero page errors, unexpected API requests, missing selectors, crashed
windows, visible error notices or unavailable workspace-trust states. The seven accessibility modes
reported zero serious or critical violations and zero unresolved incomplete findings. No producer,
tolerance, disposition, fixture or budget changed. These remain synthetic fixture proofs.

## Release 1.5.3 input metadata — 2026-11-18

The release changes three of the 29 declared shared inputs (`package.json`, `package-lock.json`
and `packages/keiko-ui/package.json`), and only in their version fields. The
`designEvidenceSourceHashes` producer recalculates the ordered list for each of the four proofs,
as for release 1.5.1. The other 26 digests match the 1.5.2 input inventory. The proofs retain
their Linux captures, rendered CSS digest, measurements, tolerances and accessibility records; no
producer was rerun for this metadata change.

## Connected-retrieval scale gate input metadata — 2026-11-19

PR #4461 adds the `check:retrieval-scale` script to the root `package.json`, one of the 29 declared
shared inputs. The `designEvidenceSourceHashes` producer recalculates the ordered list for each of
the four proofs; only the `package.json` digest changes, and the other 28 digests match the 1.5.3
input inventory. The proofs retain their captures, rendered CSS digest, measurements, tolerances and
accessibility records, because no rendered input changed.

## Release 1.5.4 input metadata — 2026-11-19

The release changes the same three of the 29 declared shared inputs (`package.json`,
`package-lock.json` and `packages/keiko-ui/package.json`), and only in their version fields. The
`designEvidenceSourceHashes` producer recalculates the ordered list for each of the four proofs,
as for release 1.5.3. The other 26 digests match the 1.5.3 input inventory. The proofs retain
their Linux captures, rendered CSS digest, measurements, tolerances and accessibility records; no
producer was rerun for this metadata change.

## Release 1.5.5 input metadata — 2026-11-20

The release changes the same three of the 29 declared shared inputs (`package.json`,
`package-lock.json` and `packages/keiko-ui/package.json`): their version fields and, in the two
root files, the new optional dependency `@oscharko-dev/keiko-coding-runtime-win32-x64` (#4068),
which no stylesheet or capture reads. The
`designEvidenceSourceHashes` producer recalculates the ordered list for each of the four proofs,
as for release 1.5.4. The other 26 digests match the 1.5.4 input inventory. The proofs retain
their Linux captures, rendered CSS digest, measurements, tolerances and accessibility records; no
producer was rerun for this metadata change.

## Release 1.5.6 input metadata — 2026-11-22

The release changes the same three of the 29 declared shared inputs (`package.json`,
`package-lock.json` and `packages/keiko-ui/package.json`), only in their version fields (#4504),
which no stylesheet or capture reads. The `designEvidenceSourceHashes` producer recalculates the
ordered list for each of the four proofs, as for release 1.5.5. The other 26 digests match the
1.5.5 input inventory. The proofs retain their Linux captures, rendered CSS digest, measurements,
tolerances and accessibility records; no producer was rerun for this metadata change.

## PR #4514 dependency input refresh — 2026-11-22

Dependabot #4514 changes three of the 29 declared shared inputs (`package.json`, `package-lock.json`
and `packages/keiko-ui/package.json`) with real producer inputs: Next.js 16.4.6, Vite 8.3.8,
PostCSS 8.5.33 and the `keiko-ui` TypeScript compiler 5.9.3 among them; Playwright stays on
1.64.1 (#4524). All four original producers were rerun from
`88f98466a0dc38f79796fc4a3506e4831451d89f` in the isolated Linux arm64 gates container with Node
26.13.1, npm 11.20.0 and the locked Playwright 1.64.1 Chromium.

Component fidelity passed all 427 probes with zero gated or recorded differences and no missing
selectors. Editor fidelity passed 160 gated probes and all 14 reference captures with no capture
errors; its previously documented accent and reference-only differences remain recorded. The seven
accessibility modes reported zero serious or critical violations and zero unresolved incomplete
findings. All 108 browser captures have zero page errors, unexpected API requests, missing
selectors, crashed windows, visible error notices or unavailable workspace-trust states. The
rendered CSS bundle digest moved with the Next.js/PostCSS update; the shared stylesheet digest is
unchanged. The 56 recaptured PNGs were committed as produced, and representative captures were
inspected without a visible difference. No producer assertion, tolerance, disposition, fixture or
budget changed. These remain synthetic fixture proofs.

## Held-update refresh: Mermaid 12, axe-core 4.14, jsdom 31, PDF.js 6.5 — 2026-11-22

This change takes the updates #4514 held: Mermaid 12.3.0, axe-core 4.14.0, jsdom 31, entities 9,
knip 6.45.1 and PDF.js 6.5.438 (#4378, #4379, #4517, #4525, #4518). Playwright stays on 1.64.1
(#4524). All four original producers were rerun from `f99e9382a1ef8369396092c3222475a23137b208`
in the isolated Linux arm64 gates container with Node 26.13.1, npm 11.20.0 and the locked
Playwright 1.64.1 Chromium.

One fixture changed, not a disposition: axe-core 4.14 reports `label-content-name-mismatch` as
incomplete when an icon-only button's visible text is a single symbol ("×", "‹", "›"), even when the
symbol is `aria-hidden`. The accessibility proof's three icon-only controls now draw their icon as an
`aria-hidden` SVG, as the product's icon buttons do. No rule, threshold, tolerance or budget changed.

Component fidelity passed all 427 probes with zero gated or recorded differences and no missing
selectors. Editor fidelity passed 160 gated probes and all 14 reference captures with no capture
errors; its previously documented accent and reference-only differences remain recorded. The seven
accessibility modes reported zero serious or critical violations and zero unresolved incomplete
findings. All 108 browser captures were written without page errors. The 60 recaptured PNGs were
committed as produced. These remain synthetic fixture proofs.

## PR #4523 acceptance provisioning script — 2026-11-22

The Coding acceptance task (#4492) adds the `provision:acceptance-maven` script to the root
`package.json`, whose digest these four proofs bind. Only that input digest was updated in the
proofs; the producers were not rerun, because no stylesheet, fixture, token, component or dependency
changed and the captures bind nothing but those source bytes. No gate, fixture or rule was changed.
After the merge with the held-update refresh above, the proofs bind the digest of the merged
`package.json`, which carries both changes.

## Release 1.5.7 input metadata — 2026-11-23

The release changes the same three of the 29 declared shared inputs (`package.json`,
`package-lock.json` and `packages/keiko-ui/package.json`), only in their version fields (#4491),
which no stylesheet or capture reads. Only those three input digests were updated in the four
proofs, as for release 1.5.6; the other 26 digests are unchanged. The proofs retain their Linux
captures, rendered CSS digest, measurements, tolerances and accessibility records; no producer was
rerun for this metadata change.

## Release 1.5.8 input metadata — 2026-11-24

As for 1.5.7, the release changes only the version fields of `package.json`, `package-lock.json`
and `packages/keiko-ui/package.json` (#4491). Only those three input digests were updated in the
four proofs; the other 26 digests, the Linux captures, the rendered CSS digest, the measurements,
the tolerances and the accessibility records are unchanged, and no producer was rerun.

## Coding runtime 1.1.8 pins — 2026-11-26

The root `optionalDependencies` move the three coding-runtime packages to the published 1.1.8
(#4491), which changes `package.json` and `package-lock.json` only in those version, resolved and
integrity fields. No stylesheet or capture reads them. Only those two input digests were updated in
the four proofs. The other declared digests, the Linux captures, the rendered CSS digest, the
measurements, the tolerances and the accessibility records are unchanged, and no producer was rerun.

## Release 1.5.9 input metadata and coding runtime 1.1.9 pins — 2026-11-26

The release changes the version fields of `package.json`, `package-lock.json` and
`packages/keiko-ui/package.json`, and the root `optionalDependencies` move the three coding-runtime
packages to the published 1.1.9 (#4491), which changes `package.json` and `package-lock.json` only
in those version, resolved and integrity fields. No stylesheet or capture reads them. Only those
three input digests were updated in the four proofs; the other digests, the Linux captures, the
rendered CSS digest, the measurements, the tolerances and the accessibility records are unchanged,
and no producer was rerun.

## Release 1.5.10 input metadata — 2026-11-27

The release changes the version fields of `package.json`, `package-lock.json` and
`packages/keiko-ui/package.json` (#4491). No stylesheet or capture reads them. The diff of the three
files against `dev` was checked: every changed line is a `version` field or an internal
`@oscharko-dev/*` version specifier, so the version-only exception above applies. Only those three
input digests were updated in the four proofs; the other digests, the Linux captures, the rendered
CSS digest, the measurements, the tolerances and the accessibility records are unchanged, and no
producer was rerun.

## Release 1.5.11 input metadata — 2026-11-29

The release changes the version fields of `package.json`, `package-lock.json` and
`packages/keiko-ui/package.json` (#4575). No stylesheet or capture reads them. The diff of the three
files against `v1.5.10` was checked: every changed line is a `version` field or an internal
`@oscharko-dev/*` version specifier, so the version-only exception above applies. Only those three
input digests were updated in the four proofs; the other digests, the Linux captures, the rendered
CSS digest, the measurements, the tolerances and the accessibility records are unchanged, and no
producer was rerun.

## PR #4579 dependency input refresh — 2026-11-29

Dependabot #4577 changes three of the declared shared inputs (`package.json`, `package-lock.json`
and `packages/keiko-ui/package.json`) with real producer inputs: autoprefixer 10.7.0, the
ProseMirror composer packages and `@napi-rs/canvas` 1.2.0 among them; Playwright stays on 1.64.1
(#4524). All four original producers were rerun from `62b56d738300d6879e3af5d9a88dd7f63161ace3` in
the isolated Linux arm64 gates container with Node 26.13.1, npm 11.20.0 and the locked Playwright
1.64.1 Chromium.

Component fidelity passed with zero gated differences and no missing selectors. Editor fidelity
passed its gated probes and all 14 reference captures with no capture errors; its previously
documented accent and reference-only differences remain recorded. The seven accessibility modes
reported zero serious or critical violations and zero unresolved incomplete findings. All 108 browser
captures have zero page errors, unexpected API requests, missing selectors, crashed windows, visible
error notices or unavailable workspace-trust states. The rendered CSS bundle digest moved with
autoprefixer 10.7.0; the shared stylesheet digest is unchanged.

The 101 recaptured PNGs were committed as produced. The previous captures date from 2026-11-22, and
the product UI they show changed since then: the Editor window now carries its own folder field and
Git file tree, and it opens inside the visible canvas instead of reaching past its lower
edge. Representative captures of each scenario were inspected; the remaining differences are glyph
anti-aliasing. No producer assertion, tolerance, disposition, fixture or budget changed. These remain
synthetic fixture proofs.

## Release 1.5.12 input metadata — 2026-11-29

The release changes the version fields of `package.json`, `package-lock.json` and
`packages/keiko-ui/package.json` (#4491). No stylesheet or capture reads them. The diff of the three
files against `v1.5.11` was checked: every changed line is a `version` field or an internal
`@oscharko-dev/*` version specifier, so the version-only exception above applies. Only those three
input digests were updated in the four proofs; the other digests, the Linux captures, the rendered
CSS digest, the measurements, the tolerances and the accessibility records are unchanged, and no
producer was rerun.

## Workspace zoom in the header, Files in the rail — 2026-11-30

The workspace zoom moved from a control row under the canvas into the header, the "New window"
button and the window-launcher palette were removed, and Files joined the left rail under New chat
(owner decision 2026-11-30, #4586). `globals.css`, a declared producer input, lost the `.ws-zoom`,
`.ws-fab` and palette rules and gained the rail's launch-group spacing. All four original producers
were rerun in the isolated Linux arm64 gates container (`docker/gates`) with Node 26.13.1 and the
Playwright Chromium revision the lockfile pins, after `npm ci` and `npm run build:packages` in that
container.

Component fidelity passed with zero gated differences and no missing selectors. Editor fidelity
passed its gated probes and all 14 reference captures with no capture errors; its documented accent
and reference-only differences remain recorded. The seven accessibility modes reported zero serious
or critical violations and zero unresolved incomplete findings. All 108 browser captures have zero
page errors, unexpected API requests, missing selectors, crashed windows, visible error notices or
unavailable workspace-trust states. The recaptured PNGs were committed as produced: the shell
captures show the header zoom, the Files rail button and the canvas reaching its frame's lower edge. No producer
assertion, tolerance, disposition, fixture or budget changed. These remain synthetic fixture proofs.

## Release 1.5.13 input metadata — 2026-11-30

The release changes the version fields of `package.json`, `package-lock.json` and
`packages/keiko-ui/package.json` (#4586). No stylesheet or capture reads them. The diff of the three
files against `dev` was checked: every changed line is a `version` field or an internal
`@oscharko-dev/*` version specifier, so the version-only exception above applies. Only those three
input digests were updated in the four proofs; the other digests, the captures of the 2026-11-30
rerun, the rendered CSS digest, the measurements, the tolerances and the accessibility records are
unchanged, and no producer was rerun.

## glob 14.0.6 lockfile rerun — 2026-12-01

The root override `"glob@^13"` moves from 14.0.3 to 14.0.6 (GHSA-qxr8-q827-836c), a non-version
change of `package-lock.json`, so the version-only exception does not apply. All four producers
were rerun in the Linux gates container (Node 26.13.1) on a copy that carries the real commit, and
each passed: equivalence harness, browser capture, editor capture and the accessibility proof
(0 serious or critical violations). The proofs now record that commit as `repoHeadSha`.

## cross-spawn 7.1.0 lockfile rerun — 2026-12-01

`keiko-mcp` pins `cross-spawn` 7.1.0 (GHSA-ghv9-86vm-4v8m), a non-version change of
`package-lock.json`, so the version-only exception does not apply. All four producers were rerun in
the Linux gates container (Node 26.13.1) on a copy that carries the real commit, and each passed:
equivalence harness, browser capture, editor capture and the accessibility proof (0 serious or
critical violations).

## Dialog header styles rerun — 2026-12-01

The dialog header rules lost with the retired launcher palette came back as dialog-owned `.dlg-*`
rules in `globals.css`, which changes the pinned stylesheet digest. All four producers were rerun in
the Linux gates container (Node 26.13.1) on a copy that carries the real commit, and each passed:
equivalence harness, browser capture, editor capture and the accessibility proof (0 serious or
critical violations).

## Release 1.5.16 input metadata — 2026-12-17

The release changes the version fields of `package.json`, `package-lock.json` and
`packages/keiko-ui/package.json`. No stylesheet or capture reads them. The diff of the three files
against `dev` was checked: every changed line is a `version` field or an internal
`@oscharko-dev/*` version specifier, so the version-only exception above applies. Only those three
input digests were updated in the four proofs; the other digests, captures, the rendered CSS digest,
the measurements, the tolerances and the accessibility records are unchanged, and no producer was
rerun.

## Release 1.5.15 input metadata — 2026-12-04

The release changes the version fields of `package.json`, `package-lock.json` and
`packages/keiko-ui/package.json`. No stylesheet or capture reads them. The diff of the three files
against `dev` was checked: every changed line is a `version` field or an internal
`@oscharko-dev/*` version specifier, so the version-only exception above applies. Only those three
input digests were updated in the four proofs; the other digests, captures, the rendered CSS digest,
the measurements, the tolerances and the accessibility records are unchanged, and no producer was
rerun.

PR #4629 uses the same exception when merging this release into the GitHub connector integration.
The three declared manifests differ from its measured Linux run only in internal version fields and
specifiers. The shared source hash generator updated those three input digests in all four proofs.
The proofs retain the captures and verification results from that Linux run.

## Release 1.5.14 input metadata — 2026-12-01

The release changes the version fields of `package.json`, `package-lock.json` and
`packages/keiko-ui/package.json`. No stylesheet or capture reads them. The diff of the three files
against `dev` was checked: every changed line is a `version` field or an internal
`@oscharko-dev/*` version specifier, so the version-only exception above applies. Only those three
input digests were updated in the four proofs; the other digests, the captures of the dialog header
rerun, the rendered CSS digest, the measurements, the tolerances and the accessibility records are
unchanged, and no producer was rerun.

## Window header title rerun — 2026-12-01

The window header's path pill gives way before the title down to its 72px floor, lets that floor
yield only in a header too narrow for it and drops out of a header too narrow for the pill; the
content zoom group keeps its full width and drops out of a header narrower than 360px (440px next
to a path pill) unless the window is zoomed, where the path pill, the title and the icon give way
before the zoom buttons and the reset always stays. This
changes the pinned stylesheet digest. All four producers were rerun in the Linux gates container
(Node 26.13.1) on a copy that carries the real commit, and each passed: equivalence harness,
browser capture (108 captures), editor capture and the accessibility proof (0 serious or critical
violations).

## Jira provider package relocation — 2026-12-02

The four original producers ran in isolated Linux arm64 with Node 26.13.1 and npm 11.20.0.
The package manifests add the bundled connector runtime. The component replay passed all 427
probes with zero gated differences. The editor replay passed its token checks and retained all
14 reference captures. The accessibility replay found zero serious or critical violations and
zero unresolved incomplete findings. The browser replay captured all 108 scenarios with zero
page errors, unexpected API requests, missing selectors, crashes, visible error notices or
unavailable workspace trust.

## GitHub API inventory command — 2026-12-02

PR #4622 adds the offline `check:github-api-inventory` command to the root `package.json`.
The shared evidence hash generator recalculated the four source inventories. The other
28 inputs matched the Jira relocation run. The Linux captures, CSS digests, measurements,
tolerances and accessibility records retain the Jira relocation run's provenance.

## DOMPurify 3.4.18 lockfile and GitHub Pods rerun — 2026-12-03

PR #4622 raises the root DOMPurify override to 3.4.18 (GHSA-qm7q-q8h9-jg8q), a non-version change of
`package.json` and `package-lock.json` that the UI loads, so the version-only exception does not
apply. The browser fixture now answers the GitHub Pod listings that Local Knowledge reads, empty,
like the Atlassian credentials. The first rerun found a real defect: the built UI requested the
GitHub connection list about 840 times a second, so the capture never reached network idle; the
connector choice hooks were repaired in the same PR. All four producers were then rerun in the
Linux gates container (Node 26.13.1) on a copy that carries the real commit `e0422a617`, and each
passed: equivalence harness (427 probes, 0 gated differences), browser capture (108 scenarios,
zero page errors and unexpected API requests), editor capture (14 of 14 reference captures) and
the accessibility proof (0 serious or critical violations, 0 unresolved incomplete findings).

## DOMPurify 3.5.1 lockfile rerun — 2026-12-04

The `dev` repair after PR #4622 raises the root DOMPurify override to 3.5.1 (GHSA-hrxw-jjj6-2g2j), a
non-version change of `package.json` and `package-lock.json` that the UI loads, so the version-only
exception does not apply. All four producers were rerun in the Linux gates container (Node 26.13.1)
on a copy that carries the real commit `e984b9daa`, and each passed: equivalence harness (427
probes, 0 gated differences), browser capture (108 scenarios, zero page errors and unexpected API
requests), editor capture (14 of 14 reference captures) and the accessibility proof (0 serious or
critical violations, 0 unresolved incomplete findings).

## Standalone connector package rerun — 2026-12-05

The root manifest and lockfile register the standalone MCP composition and its bundler.
All four original producers passed in the isolated Linux gates container (Node 26.13.1,
npm 11.20.0) at `4d8c068ea`. Component and editor fidelity passed 427 and 160 probes
respectively. The browser replay captured all 108 scenarios without page errors, unexpected API
requests, missing selectors, crashes, visible error notices or unavailable workspace trust.
The editor captured all 14 reference pages, and the seven accessibility modes reported zero
serious or critical violations and zero unresolved incomplete findings. The checked-in PNGs
retain their original capture provenance. The generated JSON records the new run.

## minimatch 11.0.10 lockfile rerun — 2026-12-05

PR #4638 raises the root minimatch override to 11.0.10 (GHSA-3924-r96c-gp9w), a non-version change
of `package.json` and `package-lock.json`. All four original producers passed in the Linux gates
container (Node 26.13.1, npm 11.20.0) on a copy that carries the real commit `6a77482a4`.
Component and editor fidelity passed 427 and 160 probes with zero gated differences. The browser
replay captured all 108 scenarios, the editor all 14 reference pages, and the seven accessibility
modes reported zero serious or critical violations and zero unresolved incomplete findings. The
checked-in PNGs retain their original capture provenance. The generated JSON records the new run.

## MemoriaViva after the GitHub Chat merge — 2026-12-05

The four original producers ran against signed source `5f94133d1436f45add73772aa30d8c2b8bbc0c08` on
Linux arm64 with Node 26.13.1 and Playwright 1.64.1. The source produced all 108 workspace
captures and 14 editor reference captures. The 427 component and 160 editor probes recorded zero
gated differences. The seven Axe modes recorded zero serious or critical findings and zero
unresolved incomplete findings. The browser manifest binds the CSS and capture inputs of the same
source tree.

## Dependabot #4668 lockfile rerun — 2026-12-10

PR #4667 integrates the Dependabot group #4668 (Monaco 0.58.0, Mermaid 12.4.1, Vite 8.4.1 and the
other updates recorded in `docs/release/2296-dependency-security-closeout.md`), a change of
`package.json`, `package-lock.json` and `packages/keiko-ui/package.json`. All four original producers
passed in the Linux gates image (Node 26.13.1) on a copy of the branch's pre-rebase head (a local commit that was never pushed). The sources that
the records hash are the ones pushed in `3b3ce60d7` of PR #4667, whose tree is the one to check out.
Component and editor fidelity passed with zero gated differences, the browser replay captured all 108
scenarios without page errors, unexpected API requests, missing selectors, crashes, visible error
notices or unavailable workspace trust, the editor captured all 14 reference pages, and the seven
accessibility modes reported zero serious or critical violations and zero unresolved incomplete
findings. The checked-in PNGs retain their original capture provenance. The generated JSON records
the new run.

## Repository removal review rounds — 2026-12-10 (#4667)

`packages/keiko-ui/src/app/globals.css` gained `overflow-wrap: anywhere` on `.ksel-option-desc`, so a
long repository path in the Coding Workbench picker wraps inside its option. The first-load message
catalogs lost 23 dead copies of Settings strings, and the `workspaceTrust.*` strings moved to the
optional widget catalogs, which keeps the first-load JavaScript under its unchanged ceiling. The
German catalog names the Workspace Trust window "Arbeitsbereichsvertrauen". All four original
producers passed in the Linux gates image (Node 26.13.1) on a clean export of `afd18b372`.
Component fidelity recorded zero gated differences and no missing selectors, the browser replay
captured all 108 scenarios, the editor recorded zero gated differences over 160 probes and captured
all 14 reference pages, and the seven accessibility modes reported zero serious or critical
violations and zero unresolved incomplete findings. The checked-in PNGs retain their original capture
provenance. The generated JSON records the new run.

## Root package scripts rerun — 2026-12-12 (PR #4673)

PR #4673 changes the root `package.json` scripts: the smoke entry points build before Playwright. No
producer reads those scripts, but `package.json` is a declared input and the version-only exception
does not apply. All four producers were rerun in the Linux gates container (arm64, Node 26.13.1, npm
11.20.0, the locked Playwright 1.64.1 Chromium) on a clean checkout of
`89fe5ab6dda547c4e281d0298dbd92cd130c7b44`, and each passed. Component and editor fidelity recorded
zero gated differences over 427 and 160 probes. The browser replay captured all 108 scenarios without
page errors, unexpected API requests, missing selectors, crashes, visible error notices or
unavailable workspace trust, the editor captured all 14 reference pages, and the seven accessibility
modes reported zero serious or critical violations and zero unresolved incomplete findings.

The generated JSON and the 69 PNGs that differ were committed as produced. The previous PNGs date from
2026-12-06 or earlier. The size and layout of the product captures are unchanged. One difference is
clearly visible: in forced colors, the branch and "New" buttons of the constrained Git window now
have a white instead of a green border. The Git window sources changed in #4644, #4657, #4659 and
#4667 since the previous captures and not in #4673; the exact cause was not traced. The editor
reference pages `agent`, `panels` and `theme` moved by a few pixels of line height; their sources are
unchanged. The chat and quality captures record 35 more text characters, the screen-reader text
"Open run …" that #4675 added to the run list.

## Integration PR #4681: package.json and globals.css changed — 2026-12-13

PR #4681 adds a spec to the root `test:e2e:workspace-surfaces` script and a `.chatw-wait-status` spacing
rule to `globals.css`, so two declared inputs and the pinned stylesheet digest change. All four
producers were rerun in the Linux gates container (arm64, Node 26.13.1, npm 11.20.0, the locked
Playwright 1.64.1 Chromium) on a clean checkout of `471204b57149ade0d799557cdaf64528c81d1afc`, and each
passed. Component and editor fidelity recorded zero gated differences over 427 and 160 probes. The
browser replay captured all 108 scenarios without page errors, unexpected API requests, missing
selectors, crashes, visible error notices or unavailable workspace trust, the editor captured all 14
reference pages, and the seven accessibility modes reported zero serious or critical violations and
zero unresolved incomplete findings.

The generated JSON and the 120 PNGs that differ were committed as produced. The visible change is the
left rail: New chat and Coding Workbench sit together in a framed group, and an open chat shows its
count. The chat and quality captures record 20 more text characters, that count and its label "1 of 5
chats open". The editor reference pages moved by a few pixels of line height; their sources are
unchanged.

## Coding runtime pin 1.1.11 — 2026-12-16 (#4707)

The diff from `0707a6079` changes only the three optional coding-runtime version specifiers in
`package.json` and the corresponding specifiers, versions, resolved URLs and integrity hashes in
`package-lock.json`. The other 29 declared inputs match the recorded proofs. Under the documented
metadata-only exception, the two manifest digests were rebound in all four existing proof records.
The captures and results retain their original provenance.

## Release 1.5.17 input metadata — 2026-12-17

The release changes the version fields of `package.json`, `package-lock.json` and
`packages/keiko-ui/package.json`. No stylesheet or capture reads them. The diff of the three files
against `dev` was checked: every changed line is a `version` field or an internal
`@oscharko-dev/*` version specifier, so the version-only exception above applies. Only those three
input digests were updated in the four proofs; everything else in them is unchanged, and no producer
was rerun.

## Release 1.5.18 dependency updates — 2026-12-17 (PR #4818)

The dependency updates of 1.5.18 change packages inside the render closure, so the proofs had to be
produced again. All four producers ran in the Linux gates container (arm64, Node 26.13.1, npm 11.20.0,
the locked Playwright Chromium) on a clean checkout of the final release tree
`ec1486e4d`, and
each passed. Component and editor fidelity recorded zero gated differences over 427 and 160 probes. The
editor captured all 14 reference pages, and the seven accessibility modes reported zero serious or
critical violations and zero unresolved incomplete findings.

The generated JSON and the 68 PNGs that differ were committed as produced. The one change of content
that was inspected is in the 18 empty-shell captures: they show Keiko's avatar, which the empty
workspace has carried since 1.5.17 (#4783), and record 47 fewer text characters. The other captures
were not inspected one by one; their proofs pass.

## Editor status, dialog, focus ring and connect handle — 2026-12-26

The four producers ran again on 2026-12-26 (Linux x64, Node 26.15.1, preinstalled Chromium) for the
editor status, dialog, focus ring and connect handle changes. All four exited with code 0, and the
records and captures of that run came from it alone. Captures with the same pixels as
before were left as they are.

## Unused update note section rules — 2026-12-26 (#5002)

The Update window shows release-note sections as disclosures, so `globals.css` lost the unused
`.upd-note-section` rules. All four original producers were run again on Linux x64 with Node 26 and
passed: component fidelity, editor fidelity, the accessibility proof and the 108 browser captures.
The captures and records that run wrote are the committed ones.

## Merged sources of the failed-check and dialog changes and the release-note sections — 2026-12-26 (#5002)

All four original producers were run again on the merged sources on Linux x64 with Node 26 and passed.
The captures and records that run wrote are the committed ones.

## Window availability input — 2026-12-30 (#4887)

The browser fixture reads the set of available windows from `interfaceOffer.ts`. That module calls
`isMemoriaVivaOffered()` in `packages/keiko-contracts/src/bff-wire.ts`. The four records now pin
that source so changing the offer invalidates the evidence.

Before extending the input list, all four records matched the 32 declared inputs. Compared with
the browser manifest revision `061996cee`, the contract gained three optional interface fields.
TypeScript emitted identical JavaScript for both revisions with comments removed. Each record now
contains the contract digest and the revised list digest. The original captures and measurements
retain their provenance under the input-list precedent in #4809. No producer ran for this update.

## Lockfile closure and contract input — 2026-12-30 (#4887)

A later change to the shared Node declarations moved the render closure in `package-lock.json`, and
the merged `bff-wire.ts` carries the recall-evidence fields. All four producers were run again on
these sources on Linux x64 with Node 26 and passed. The captures and records that run wrote are the
committed ones.
