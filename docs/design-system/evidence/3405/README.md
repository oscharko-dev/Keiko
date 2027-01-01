# Updater reliability evidence — #3405 / #3403

> Since 2027-01-01 these records are history. No check compares them with the sources; the update
> window is judged by `npm run test:e2e:update-ui-1696` on every pull request.

The browser evidence proves that the startup notice yields only while a visible, foreground
**ready** Update window owns the same critical context and actions. The notice returns when that
window is backgrounded or minimized and remains available while the foreground updater is loading
or contains only a load error. Keyboard modality is established with a real Tab press before moving
focus; programmatic focus after a pointer click must not steal the foreground.

This set was regenerated on 2026-10-12 (UTC) from PR #3913 signed source head
`2eb5752bc9f5192b19a79117df4a5964d9707c57` in the main macOS arm64 checkout using Node 24.18.0,
npm 11.16.0, Next.js 16.3.8, and Playwright 1.63.0. The unchanged eight-test Chromium suite passed
in 41.6 seconds, including the real-BFF outage journey. The unchanged evidence freshness gate and
its three focused contract controls also passed. All eight UI source hashes and four harness
hashes match that inspected source head.

The original producer recreated all 17 tracked artifacts: 14 screenshots and three JSON records.
`11-progress-state.png` and `13-reconnecting-state-mocked.png` changed PNG bytes relative to the
previous committed set; the other 12 screenshots remained
byte-identical. All three JSON records now bind the actual inspected
sources. This is macOS browser and fixture qualification; it does not claim Linux execution,
production update success, native N−1→N replacement, or final integrated-head acceptance.

The current suite includes the real-BFF outage journey. Both the main server and the outage
harness use isolated copies of the fake-key gateway fixture, preserving the tracked source
through normal CLI credential migration and subsequent restarts.

The source-label cleanup in PR #4039 regenerated this evidence again on 2026-10-16 using the
same Node 24.18.0 runtime. All eight unchanged tests passed; only `11-progress-state.png` changed
PNG bytes, and the three JSON records now bind the updated English/German message sources.
The evidence freshness check passed. This remains updater fixture evidence, not Chat scope proof.

The source-intent repair for #4040 regenerated the original producer again on 2026-10-18
using Node 24.18.0. All eight unchanged Chromium cases passed in 46.7 seconds, including
the real-BFF outage case. Two PNGs changed bytes (`10-responsive-manual-path.png` and
`11-progress-state.png`); the three JSON records now bind the current message catalogs.
The evidence freshness gate passed. This remains updater evidence, not Chat acceptance.

The selected-skill handoff for governed agent runs (#4025 AC1, PR #4064) regenerated the original
producer on 2026-10-24 with Node 24.22.0, because it changes `api.ts` and the optional message
catalogs. All nine Chromium cases passed in 1.1 minutes, including the real-BFF outage case.
Twelve PNGs changed bytes at unchanged dimensions; the three JSON records now bind the current
sources. The evidence freshness gate passed. This remains updater evidence, not skill acceptance.

Merging `dev` with the Sonar repair (#4069) into PR #4064 moved the record to source provenance
version 2 while this branch still changes `api.ts` and the message catalogs, so the original
producer ran again on 2026-10-24 with Node 24.22.0. All nine Chromium cases passed in 1.1 minutes,
including the real-BFF outage case; only `11-progress-state.png` changed bytes. The three JSON
records bind the merged sources, and the evidence freshness gate passed.

The Jira Chat changes (Epic #4081, PR #4093) regenerated the complete original producer on
2026-10-27 with Node 24.22.0, npm 11.19.1 and Playwright 1.64.1 after a fresh production package/UI
build. All nine Chromium cases passed in 49.1 seconds, including the real-BFF outage case. Three
PNGs changed bytes (`10-responsive-manual-path.png`, `11-progress-state.png` and
`13-reconnecting-state-mocked.png`); their rendered output was inspected. The other eleven PNGs
remain byte-identical. The three JSON records now bind all 25 declared source digests and four
harness digests from the worktree. The unchanged freshness gate and 23 focused updater/editor
evidence contract tests pass. This remains updater fixture evidence; Jira-specific visual
acceptance and the platform-sensitive Linux editor bundle fingerprint are separate obligations.

The Jira accessibility repair regenerated this producer again on 2026-10-27 (UTC) in an isolated
Linux arm64 container with an init process, Node 24.18.0, npm 11.16.0, Playwright 1.64.1 and
Chromium 156.0.8078.4. The source was signed head `6c63f33a0f7aa37335ac48a6a02ea59b2d1565d2`
plus the question-map target-size repair in `globals.css`. The unchanged freshness gate first
rejected that stylesheet's old digest. The complete original nine-case producer then passed in
59.7 seconds, including real BFF stop/restart. All 14 PNGs changed on Linux and were visually
inspected; all three producer-generated JSON records bind the exact 25 source and four harness
digests in the reviewed worktree. The unchanged freshness gate, 23 updater/editor evidence
contract tests and both Linux Editor bundle gates pass. No numerical ceiling changed and the
Editor fingerprint remains unchanged. This qualifies the updater fixtures and BFF recovery,
not native update installation, real Jira/model behavior or final integrated-head acceptance.

The connector-verification guidance repair regenerated this original producer on 2026-10-28 (UTC)
from signed head `71d84996cf6308e714e17c7bfe1b44031c5f7604` in the same isolated Linux arm64
runtime. The unchanged freshness gate first rejected the previous message-catalog hashes. All nine
canonical Chromium cases then passed in 1.0 minute, including real BFF stop/restart. Twelve PNGs
remain byte-identical to the previously inspected set; the changed progress and reconnect captures
were inspected again. All 25 source hashes and four harness hashes match the reviewed checkout.
The unchanged freshness gate, 23 updater/editor evidence contract tests and both Linux Editor
bundle gates pass; no baseline or numerical ceiling changed. This remains updater fixture evidence.

The Jira backlog-draft review (#4178, PR #4182) adds draft-tree strings to both optional message
catalogs, so the unchanged freshness gate rejected their previous digests. The complete original
nine-case producer ran again on 2026-10-31 (UTC) on macOS arm64 with Node 24.22.0 and passed in
1.1 minutes, including real BFF stop/restart. All 14 captures were rewritten by this host's
renderer; the three records again bind every declared source and harness digest. No updater
behavior, baseline or numerical ceiling changed. This remains updater fixture evidence.

The partly refused draft guidance (#4178, PR #4182) changed the optional German message catalog
again. The complete original nine-case producer ran on 2026-11-01 (UTC) on macOS arm64 with Node
24.22.0 and passed in 1.4 minutes, including real BFF stop/restart; this host's renderer rewrote two
captures and the three records rebind every declared digest. No updater behavior, baseline or
numerical ceiling changed. This remains updater fixture evidence.

PR #4279 (#4271) shares identical mount reads in `packages/keiko-ui/src/lib/api.ts`, which made the
freshness gate reject that source's old digest. On 2026-11-07 (UTC) the complete original nine-case
producer ran in the Linux gates container, with `--init` and Node 24.18.0. It passed in 1.6 minutes,
including the real BFF stop and restart. The three records rebind only the `api.ts` digest.
That host's Chromium renderer drew all 14 captures with fallback fonts. No visible updater state
changed. No record binds capture bytes, so the existing macOS captures from 2026-11-06 are kept, which
keeps one renderer across the set; the new `generatedAt` describes the three records, not the captures. No updater behavior, baseline or numerical ceiling changed. This remains
updater fixture evidence.

On 2026-11-10 (UTC) the production build moved its type check to `tsconfig.build.json`
(`packages/keiko-ui/next.config.mjs`), and the optional EN/DE catalogs gained the Jira
`invalidInput` refusal text. The complete original nine-case producer ran in the Linux gates
container (`--init`, Node 24.18.0) and passed in 1.5 minutes, including the real BFF stop and
restart. The three records rebind only those source digests. No record binds capture bytes, so the
existing captures are kept to preserve one renderer across the set. No updater behavior, baseline
or numerical ceiling changed.

The MemoriaViva chain (#4213, #4206, #4228) changes Memory strings in the core and optional English
and German message catalogs, so the four catalog digests moved. On 2026-11-11 (UTC) the complete
original nine-case producer ran in the Linux arm64 gates container (Node 24.18.0, `--init`) on the
chain merged with current `dev`: **9 passed (1.6m)**, and `npm run check:update-ui-evidence`
passes. Only the four catalog digests and `generatedAt` in the three records were taken from this
run; its fallback-font captures were discarded and the 14 committed captures are unchanged. No
updater behavior, fixture, assertion or numerical ceiling changed. This remains updater fixture
evidence.

Checking only the models in use (#4351) adds the Chat picker's "checking" and "not ready" notice, its
two English and German optional-catalog strings and the selection request in `api.ts`, so the
unchanged freshness gate rejected those digests. The notice style lives in the existing
`ChatWindow.module.css`, so `globals.css` and the #1300 evidence stay untouched. On 2026-11-13 (UTC)
the complete original nine-case producer ran in the Linux gates container (`--init`, Node 24.18.0):
**9 passed (1.6m)**, including the real BFF stop and restart. Only the declared source digests and
`generatedAt` in the three records were taken from this run; its fallback-font captures were discarded
and the 14 committed captures are unchanged. No updater behavior, fixture, assertion or numerical
ceiling changed. This remains updater fixture evidence.

The follow-up of the same change adds the first-use check on Send and Start, the `check=use` read of a
mounted Workbench window, one error message in both optional catalogs and the profile read mode in
`api.ts`-adjacent provider code, so the freshness gate rejected the catalog and `api.ts` digests
again; the producer was rerun on the final sources the same way (Linux gates container, `--init`,
Node 24.18.0, 9 passed) and only the three records were kept.

Integrating the browser session notice (#4370) and the models-in-use check (#4351) on the Release 1
integration branch moved the catalog and `api.ts` digests once more; both changes edit the same
sources. On 2026-11-13 (UTC) the complete original nine-case producer ran on the combined sources in
the Linux gates container (`--init`, Node 24.18.0): **9 passed (1.9m)**, and
`npm run check:update-ui-evidence` passes. Only the three records were kept; its fallback-font
captures were discarded and the 14 committed captures are unchanged. No updater behavior, fixture,
assertion or numerical ceiling changed. This remains updater fixture evidence.

Integrating the Windows readiness work (#4358) on the Release 1 integration branch changed `api.ts` and
the message catalogs, so the freshness gate rejected their digests. On 2026-11-13 (UTC) the complete
original nine-case producer ran on the combined sources in the Linux gates container (`--init`,
Node 24.18.0): **9 passed (1.9m)**, and `npm run check:update-ui-evidence` passes. Only the three
records were kept; its fallback-font captures were discarded and the 14 committed captures are
unchanged. No updater behavior, fixture, assertion or numerical ceiling changed. This remains updater
fixture evidence.

Integrating the Chat shell repair for the Jira path (#4371) on the Release 1 integration branch moved
the catalog and `api.ts` digests again. On 2026-11-13 (UTC) the complete original nine-case producer
ran on the combined sources in the Linux gates container (`--init`, Node 24.18.0): **9 passed
(1.8m)**, and `npm run check:update-ui-evidence` passes. Only the three records were kept; its
fallback-font captures were discarded and the 14 committed captures are unchanged. No updater
behavior, fixture, assertion or numerical ceiling changed. This remains updater fixture evidence.

Integrating the Jira connection and credentials work (#4353) on the Release 1 integration branch
changed the core message catalogs (the Jira authentication notice) next to the Chat shell repair, so
the freshness gate rejected their digests. On 2026-11-13 (UTC) the complete original nine-case
producer ran on the combined sources in the Linux gates container (`--init`, Node 24.18.0):
**9 passed (1.8m)**, and `npm run check:update-ui-evidence` passes. Only the three records were kept;
its fallback-font captures were discarded and the 14 committed captures are unchanged. No updater
behavior, fixture, assertion or numerical ceiling changed. This remains updater fixture evidence.

The readable Jira result rows, the approval preview and the refusal hints of the results work (#4355)
added catalog keys to both optional catalogs, so the freshness gate rejected their digests. On
2026-11-13 (UTC) the complete original nine-case producer ran on the merged sources in the Linux
gates container (`--init`, Node 24.18.0): **9 passed**, and `npm run check:update-ui-evidence`
passes. Only the three records were kept; its fallback-font captures were discarded and the 14
committed captures are unchanged. No updater behavior, fixture, assertion or numerical ceiling
changed. This remains updater fixture evidence.

The Knowledge text citation repair (#4443) changed `api.ts` and both optional catalogs. On
2026-11-17 (UTC) the original nine Chromium cases passed in 1.8 minutes in an isolated Linux
arm64 container with Node 26.13.1. The three JSON records now bind the updated source hashes.
The 14 committed screenshots, updater assertions and harness inputs retain their existing values.

The New chat repair for a remembered project whose folder is gone (#4455, PR #4460) changed
`api.ts`: chat creation now clears the project-list cache. On 2026-11-17 (UTC) the original nine
Chromium cases passed in 1.5 minutes in the Linux gates container with an init process and Node
26.13.1, and `npm run check:update-ui-evidence` passes. Only the three records were kept; the 14
committed screenshots, updater assertions and harness inputs retain their existing values.

The guided Jira template metadata (PR #4466, integrated in PR #4464) added two strings to both
optional catalogs: the notice for a held form while its rules do not read, and the mark for a
required field the selected issue type does not offer. On 2026-11-18 (UTC) the original nine
Chromium cases passed in 1.5 minutes in the Linux gates image with an init process and Node
26.13.1, and `npm run check:update-ui-evidence` passes. Only the three records were kept; the 14
committed screenshots, updater assertions and harness inputs retain their existing values.

The third review round of the guided Jira template editor (PR #4464) added the notices for a
same-named field that only its id can choose and for a numeric status name to both optional
catalogs. On 2026-11-18 (UTC) the original nine Chromium cases passed in 1.6 minutes in the Linux
gates image with an init process and Node 26.13.1, `npm run check:update-ui-evidence` passes and
the Linux Editor bundle gates pass unchanged. Only the three records were kept; the 14 committed
screenshots, updater assertions and harness inputs retain their existing values.

A later review round of the guided Jira template editor (PR #4464) added the notice that guided
rule edits wait until the template metadata parses to both optional catalogs. On 2026-11-18 (UTC)
the original nine Chromium cases passed in 1.7 minutes in the Linux gates image with an init process
and Node 26.13.1, `npm run check:update-ui-evidence` passes and the Linux Editor bundle gates pass
unchanged. Only the three records were kept; the 14 committed screenshots, updater assertions and
harness inputs retain their existing values.

The connected-folder Chat tool (`folder.files`, owner proposal 2026-11-21, ADR-0181) added its step
labels, card labels, result summary and one sentence per closed refusal reason to both optional
catalogs, so the freshness gate rejected their digests. On 2026-11-21 (UTC) the original nine
Chromium cases passed in 1.7 minutes in the Linux gates image with an init process and Node
26.13.1, and `npm run check:update-ui-evidence` passes. The run used the image's own filesystem: on
a bind mount from a Windows host the same nine cases took 6.2 minutes and the real BFF start of the
`@real-bff-outage` case exceeded its 90 s lifecycle timeout. Only the three records were kept; the
14 committed screenshots, updater assertions and harness inputs retain their existing values.
`npm run check:editor-release-evidence` passes in the same image.

The tool then moved to its own branch on top of current `dev`, where both optional catalogs differ
from either earlier record. On 2026-11-22 (UTC) the producer was rerun the same way on those final
sources: the nine cases passed in 1.7 minutes, both evidence checks pass, and only the three
records were kept.

## Reproduce

Use the repository's supported Node runtime and the checkout's own dependencies:

```bash
KEIKO_WRITE_TRACKED_EVIDENCE=1 npm run test:e2e:update-ui-1696
npm run check:update-ui-evidence
```

The retained command name now captures this directory, not historical #1696. Run only one owner
against the suite's configured port/build tree. Container runs need an init process, for example
`docker run --init`, so detached BFF processes are reaped after the real stop/restart journey.
The required CI subset is:

```bash
npm run test:e2e:update-ui-1696 -- --grep @real-bff-outage
```

## Evidence and limits

- [Manifest](manifest.json): 14 screenshots, the proof documents, 25 declared source digests
  (including style/token/translation dependencies), and four harness provenance hashes.
- [Fidelity proof](update-experience-fidelity-proof.json): seven canonical modes, responsive/manual,
  progress, critical notice, portable eligibility, reconnect and remediation captures.
- [Accessibility proof](a11y-proof.json): axe-core reported no violations in its 12 recorded
  captures, run and labelled by the locked axe-core 4.14.0; the suite also asserts English/German control, focus and polite-live-region parity.
- The ready-marker selector lives in `UpdateWindow.module.css` because it bridges the existing
  desktop-window and startup-notice contracts in compact viewports (≤720px), with 320px browser
  proof. Its scoped `:global()` references are registered in the Design System exception inventory;
  no shared stylesheet rule was added.
- `13-reconnecting-state-mocked.png` deliberately uses a deterministic transport-failure fixture.
  All screenshots use mocked update API responses and prove rendered UI behavior only.
- The separate real-BFF test passed actual HTTP start acceptance, process stop/restart, retained
  progress, reconnect and durable recovery-required projection. Its release metadata and
  non-mutating execution remain fixtures; it does not prove a native N−1→N replacement.

The manifest records all 17 artifacts and their current source hashes. This set is not final
accessibility acceptance. Final integrated-head verification remains required.
Subjective visual and assistive-technology judgment belongs to the final human review.
Production-signed release qualification is tracked separately in the
[repair ledger](../../../qa/built-in-updater-repair-3405.md).

Historical #1696 screenshots and JSON remain in [their original directory](../1696/README.md).

## Customer updater presentation — #4047

The startup notice uses availability-specific headings and distinguishes a required portable setup
from a confirmed newer version. Its notice-only translations follow the already-lazy widget into
the existing optional catalog. The original freshness producer now binds eleven UI sources,
including both optional catalogs and their translation owner; four harness inputs remain separate.
Three failure-first controls demonstrate that changing any newly bound translation source was
previously missed. The original eight-case browser producer plus the new setup-only reload/details regression
regenerated all 17 original artifacts on macOS arm64 with pinned Node 24.18.0. The nine
Chromium cases passed in 54.6 seconds, including real-BFF outage and the normal/critical
setup-only reload/details checks. All three records bind 11 UI sources and 4 harness inputs;
`10-responsive-manual-path.png`, `11-progress-state.png`, and
`13-reconnecting-state-mocked.png` changed PNG bytes. The unchanged numerical freshness and
Editor isolation gates pass. This remains UI/fixture evidence; actual signed package replacement,
restart and SSD qualification are separate #4047 obligations.

The subsequent #4047 repair preserves the unchanged startup import-boundary control: the thin
preflight/dismissal controller loads its optional-catalog view only when a visible notice is
admitted. A current or suppressed report does not load that view. The original control reproduced
locally as 1 failure/3 healthy controls before the repair and all four pass afterwards. Two existing
UI lint suppressions were removed. The final nine-case producer passed in 47.3 seconds and binds
12 UI sources, including the deferred presentation, plus the same four harness inputs. All 17
artifacts were regenerated through the original producer with tracked evidence enabled; only
`10-responsive-manual-path.png`, `11-progress-state.png`, and
`13-reconnecting-state-mocked.png` changed screenshot bytes in this increment. This still qualifies UI and the declared BFF recovery fixture, not native replacement.

A rejected optional notice-view import is contained locally. The failure-first control uses the
installed Next.js App Router loader and the real shell boundary, rather than the different Pages
loader that plain test resolution selects. It reproduces one desktop-loss failure with one healthy
suppressed-current control before repair. The repaired path records body-free failure evidence,
keeps the workspace mounted, and offers the existing Updates entry and dismissal using core
translations. The final three owning suites pass 77 cases, complete UI coverage passes 10,694 cases
(one existing skip), and the original nine-case browser producer passes again in 1.3 minutes.

The immediate-dismissal correction for #4047 then adds four failure-first action controls. The
common dismissal owner emits the existing presentation transition when the action occurs,
including the optional-view load-failure fallback. Its three owning suites pass 80 cases and
complete UI coverage passes 10,697 cases with one existing skip. The original nine-case browser
producer passes in 1.4 minutes and regenerates the same 17 artifacts, binding the same twelve UI
sources and four harness inputs. This does not establish native package replacement or restart.

The browser-approval integration for #4043 regenerated these updater artifacts again on
2026-10-19 using the original nine-case producer and Node 24.18.0. All nine cases passed
in 1.1 minutes after the final Sonar repairs, including the real-BFF outage and setup-only
notification controls.
All 17 artifacts were regenerated; 12 screenshot files changed bytes, while the three JSON
records bind the current twelve UI sources and four harness inputs. The evidence freshness
gate passes. This is updater presentation and declared BFF recovery evidence; native package
replacement, process-generation ownership and SSD qualification remain separate obligations.

The SonarCloud CSS maintenance on 2026-10-24 regenerated the original nine-case Chromium producer
on macOS arm64 with Node 24.22.0. All nine cases passed in 56.8 seconds, including the real-BFF
outage case; the unchanged freshness gate passed. These updater fixtures qualify presentation and
BFF recovery only. They do not replace the separate Editor smoke or native update qualification.

Source provenance version 2 stores each owned input as an explicit `{ path, sha256 }` record.
The checker rejects duplicates, extra row fields, unsupported versions and any changed source path
or digest. Harness hashes retain their existing exact map. This identifies public checksums as
checksums while preserving the complete input binding and all visual/accessibility thresholds.

## MCP Chat final-source refresh — 2026-10-28

The original nine-case producer passed in 1.7 minutes in the isolated Linux arm64 environment on Node
24.18.0/npm 11.16.0, from `01e3858cd` plus the MCP CSS class-prefix repair. This includes the real BFF
stop/restart journey. All 25 declared source hashes and four harness hashes are fresh. All 14 screenshots
were inspected; 11 are byte-identical to the preceding set, while Settings navigation, progress and
reconnecting-state captures changed. The unchanged updater freshness gate, 287 CSS/proof tests, 25
producer/freshness tests and both Editor bundle gates pass. No numerical ceiling, exception or suppression
changed. This remains updater fixture evidence; it does not prove native installation or MCP/Jira effects.

## Current source-bound regeneration — 2026-10-29

The original nine-case Chromium producer was rerun with tracked evidence enabled on the exact
source commit `4c129452229068c2cbde5d454b5add0d02187933` in the isolated Linux arm64 environment
(Node 24.18.0, npm 11.16.0). All nine cases passed in 1.1 minutes, including the real-BFF outage
journey. The run regenerated all 17 declared artifacts (14 screenshots and three JSON records).
The manifest binds all 25 declared UI sources and four harness inputs; `npm run check:update-ui-evidence`
passes against the current worktree. I visually reviewed the dark update window, Settings entry point,
and reconnecting-state captures. This remains updater presentation and declared BFF recovery evidence;
it does not prove native installation, replacement or restart.

## Registry dist-tags refresh — 2026-10-29 (#3904)

The update preflight now reads the registry's dist-tags document instead of the packument, so the
real-BFF harness (`tests/e2e/support/update-bff-outage-3405.mjs`) answers that document. The
unchanged freshness gate rejected the harness digest, and the original nine-case producer was
rerun with tracked evidence enabled on source commit `92c82e031` in an isolated Linux arm64
container (Node 24.18.0, npm 11.16.0, Playwright 1.64.1, Chromium build 1248, `fonts-liberation`
installed). All nine cases passed in 2.4 minutes, including the real-BFF outage journey. Thirteen
screenshots are pixel-identical to the previous set; `11-progress-state.png` differs in 58 pixels
along the progress bar's edge and was inspected. The three JSON records bind the same 25 UI sources
and four harness inputs; only the outage harness digest changed. A first run in the same image
without `fonts-liberation` rendered every capture in DejaVu Sans and was discarded: reproduce this
set with the Liberation fonts installed. This remains updater presentation and declared BFF recovery
evidence; it does not prove native installation, replacement or restart.

The Jira Pod create form's Data Center placeholders (PR #4182) changed both optional message
catalogs. The complete original nine-case producer ran on 2026-11-02 (UTC) on macOS arm64 with
Node 24.22.0 and passed in 1.1 minutes, including the real-BFF outage journey; only
`11-progress-state.png` changed bytes and was inspected, and the three records rebind every
declared digest. No updater behavior, baseline or numerical ceiling changed. This remains updater
fixture evidence.

The connector selection, Jira Pod card and read-grant changes of the same pull request changed the
optional message catalogs again. The complete original nine-case producer ran on 2026-11-02 (UTC)
on macOS arm64 with Node 26.13.0, npm 11.19.1 and Playwright 1.64.1 and passed in 48.0 seconds,
including the real-BFF outage journey; only `11-progress-state.png` changed bytes (the progress
bar's captured position) and was inspected, and the three records rebind every declared digest.
The evidence freshness gate passed. No updater behavior, baseline or numerical ceiling changed.

The Jira report card's two new messages (PR #4182, review repairs) changed the optional catalogs, so
the original producer ran again on 2026-11-02 with Node 24.18.0. All cases passed, including the
real-BFF outage journey, and the three records rebind every declared digest. The evidence freshness
gate passed. No updater behavior, baseline or numerical ceiling changed.

The requirements read's Chat row label and partial-list note (PR #4182) changed the optional catalogs
again, so the original producer ran on 2026-11-02 with Node 24.18.0. All cases passed, including the
real-BFF outage journey; only `11-progress-state.png` changed bytes (the progress bar's captured
position), and the three records rebind every declared digest. The evidence freshness gate passed.
No updater behavior, baseline or numerical ceiling changed.

The Chat's waiting status and the attachment and requirements labels (PR #4182) changed the core and
optional catalogs, so the original producer ran on 2026-11-02 with Node 24.18.0. All nine cases
passed, including the real-BFF outage journey, and the three records rebind every declared digest. The
evidence freshness gate passed. No updater behavior, baseline or numerical ceiling changed.

The approval card's link label (PR #4182) changed the optional catalogs again, so the original
producer ran on 2026-11-02 with Node 24.18.0. All nine cases passed, and the three records rebind
every declared digest. The evidence freshness gate passed. No updater behavior, baseline or
numerical ceiling changed.

## Message catalog translation — 2026-11-04 (#4183)

Moving hard-coded English texts into the message catalogs (PR #4198) changes the digests of the
declared UI sources `i18n-messages.{en,de}.ts` and `i18n-messages.optional.{en,de}.ts`. The original
producer ran with tracked evidence enabled on Windows 11 (Node 24.21.0, Playwright Chromium headless
shell build 1248) after merging `dev` (1.4.0). That Windows run recorded eight passes and one
failure in "routes default updater JSON and PNG evidence into one untracked output root" while
tracked evidence was enabled. It did not establish a nine-case pass. All 17 declared artifacts
were rewritten. The recorded source digests hash LF line endings, as CI does, because a Windows
checkout may hold CRLF copies. This is Windows rendering, not the Linux Liberation-font set used for
earlier captures, so the 14 PNGs differ in bytes from that set; the update window itself did not
change. A Linux regeneration remains preferable if byte-comparable captures are wanted.

## Source-bound Linux artifact refresh — 2026-11-04

The complete original nine-case producer ran on the exact signed source commit
`db8d4bc4d5cf3a776be135a37d1c278ba61a5db8` in an isolated Linux arm64 checkout, using Node 24.18.0,
npm 11.16.0, Playwright 1.64.1, Chromium build 1248 and Liberation Sans. All nine cases passed in
2.0 minutes, including the real-BFF stop/restart and default evidence-routing cases. The original
producer regenerated all 17 artifacts. All 14 PNGs differ from the preceding Windows set at unchanged
dimensions and were visually inspected; the three JSON records bind all 25 declared UI sources and
nine harness inputs. The unchanged freshness gate and all 65 updater/editor evidence contracts pass.

The same actual Linux production export regenerated the Editor B1/B2/B3 record through the original
producer, and its unchanged gate passes. The initial JavaScript totals 349,126 B gzip across 22
scripts against the unchanged 349,184 B ceiling, leaving 58 B. This artifact run used a 2-CPU quota
and a 20-GiB memory limit. It qualifies updater presentation and the declared BFF recovery fixture,
not D12, workspace or native-runtime performance, native update installation, or final integrated-head
acceptance.

## Chat memory sentences — 2026-11-05 (#4211)

The optional message catalogs are declared sources, and #4211 changed them: the Chat now confirms a
clear remember or forget statement in one sentence, and the former proposal texts are gone. The
producer ran with `KEIKO_WRITE_TRACKED_EVIDENCE=1` on macOS and rewrote all 17 declared artifacts;
`npm run check:update-ui-evidence` passes against this worktree. The update window itself did not
change, and this is macOS rendering, so the 14 PNGs differ in bytes from earlier captures. A Linux
regeneration remains preferable if byte-comparable captures are wanted.

## Keychain-free harness — 2026-11-05 (#4271)

The producer's Playwright configuration is a declared harness input, and #4271 added
`KEIKO_OS_KEYCHAIN: "off"` to its web server so the updater journey never reaches a real login
keychain. The complete original nine-case producer ran with `KEIKO_WRITE_TRACKED_EVIDENCE=1` on
source head `f98c0a4d7` in the Linux arm64 gates container, using Node 24.18.0, npm 11.16.0,
Playwright 1.64.1 and Chromium build 1248. All nine cases passed in 2.1 minutes, including the
real-BFF outage case. All 14 PNGs differ in bytes from the preceding macOS set because this is Linux
rendering; their dimensions are unchanged and they were visually inspected. The three JSON records
bind the current sources and harness inputs, and `npm run check:update-ui-evidence` passes. The
update window itself did not change.

The Jira tool-turn progress poll for #4292 changed `packages/keiko-ui/src/lib/api.ts`, a bound
source. The original nine-case producer ran again in the local gates container (Linux, Node
24.18.0, Chromium build 1248, with an init process). All nine cases passed in 1.6 minutes,
including the real-BFF outage case, and `npm run check:update-ui-evidence` passes. The three JSON
records bind the new API digest. Two screenshots changed bytes, without a visible change to the update window:
`06-update-window-forced-colors.png` and `13-reconnecting-state-mocked.png`.

## Jira UI verification refresh — 2026-11-08

The inherited API and translation fingerprints were refreshed with the complete original producer
on signed UI source head `575997e6caec9f86843cab1cae7f291569043164`, in the isolated Linux arm64
container with Node 24.18.0, Liberation fonts and a Tini subreaper for the BFF lifecycle. All nine
unchanged Chromium cases passed in 1.6 minutes, including the real-BFF stop/restart journey. The
producer regenerated all 17 artifacts, and the source/harness freshness gate passes. Representative
update-window and reconnect captures were visually inspected. No updater behavior, fixture,
assertion or threshold changed; this remains updater fixture and BFF recovery evidence.

## Jira report estimate field refresh — 2026-11-08

The C4 report-card translations changed the declared optional catalog digests. The complete
original producer ran in the Linux arm64 container with Node 24.18.0, an init process and Liberation
fonts: all nine tests passed in 2.4 minutes, including real BFF stop/restart. All source provenance
records were regenerated; the progress and reconnect captures changed and were visually inspected.
No updater behavior, fixture, assertion or numerical ceiling changed. This is updater presentation
and recovery evidence; it does not qualify native installation or a live Jira instance.

## Memory withholding and recovered delivery — 2026-11-08 (#4321)

The additive Memory health projection and its English/German notices changed the declared API
and optional-catalog fingerprints. The complete original producer ran on signed source head
`e5176a23e` in the recovered Linux arm64 worktree, with Node 24.18.0, Playwright 1.64.1 and
Chromium build 1248. All nine cases passed in 2.2 minutes, including real BFF stop/restart.
The container had a two-CPU quota, and the producer used its existing single worker. Each heavy
run required the machine governor's headroom admission.

The producer regenerated all 17 artifacts. All 14 captures changed bytes and were visually
inspected, including contrast modes, the narrow manual path, install progress and reconnect
state. The three JSON records bind the current sources and harness inputs; the unchanged
freshness gate passes. No updater fixture, assertion, behavior or numerical ceiling changed.
The Editor release-evidence checker also passes against the actual rebuilt export. These
records qualify updater presentation and the declared recovery fixture, not native installation
or overall integrated-head acceptance.

## Stream wire split and catalog refresh — 2026-11-09 (#4287)

The stream wire split changed `packages/keiko-ui/src/lib/api.ts`, and later Jira work changed the
German core catalog and both optional catalogs, so the freshness gate rejected their digests.

The 14 committed captures are not from this run. They are the set committed before it (#4321,
2026-11-08), and their glyphs show the DejaVu Sans fallback, not Liberation Sans. That run therefore
did not have `fonts-liberation` installed, although this README names Liberation as the reference.

On 2026-11-09 the complete original nine-case producer ran on the current sources in the Linux arm64
gates container (`keiko-ac12ci-gates`: Node 24.18.0, Chromium build 1248, `--init`) after
`apt-get install fonts-liberation`. All nine cases passed in 1.9 minutes, including real BFF stop
and restart, and `npm run check:update-ui-evidence` passes. Only the four stale source digests and
`generatedAt` in the three records were taken from this run.

Its Liberation captures differed from the committed set only in font rendering, with no visible
updater state change. No record binds capture bytes, so the committed captures are kept, as in
#4279. The reference environment remains Linux arm64 with Liberation Sans. The next regeneration
that replaces captures must install `fonts-liberation` first. The gates image does not ship it, so
confirm `fc-list | grep -i liberation` before the run. No updater behavior, baseline or numerical
ceiling changed.

## Jira AC9 continuation and readable fields — 2026-11-09 (#4288)

The bounded pending-approval continuation changed the API source, and readable Jira field
labels changed the declared English/German catalogs. The complete original nine-case producer
ran against the final sources in a private Linux arm64 gates container with Node 24.18.0,
Playwright 1.64.1, Chromium build 1248, Liberation fonts and `--init`: **9 passed (1.6m)**.
All 17 artifacts were regenerated by that producer, including all 14 PNG captures, which were
visually inspected. The unchanged `check:update-ui-evidence` freshness gate passed.

The preceding run without `--init` had eight passing cases and failed BFF cleanup because the
exited server remained a zombie under PID 1. Its Activity Log confirmed completed shutdown;
the unchanged suite passed with the documented init process. No fixture, assertion, timeout,
updater behavior or numerical ceiling was changed. These records qualify the declared updater
presentation and recovery fixture, not native installation or a live Jira deployment.

## Review status notice — 2026-11-09 (#4288)

The plain "review status unknown" notice added one message to both core catalogs
(`i18n-messages.en.ts`, `i18n-messages.de.ts`), so the freshness gate rejected their digests. The
complete original nine-case producer ran on source head `6be223a28` in the Linux arm64 gates
container (`keiko-ac12ci-gates`, Node 24.18.0, `--init`): **9 passed (1.9m)**, including the real BFF
stop and restart, and `npm run check:update-ui-evidence` passes. Only the two catalog digests and
`generatedAt` in the three records were taken from this run.

That container did not have `fonts-liberation` installed, so its captures used the DejaVu Sans
fallback and were discarded. The 14 committed captures remain the complete Liberation set of the AC9
run above, all from one producer run in the reference environment. No record binds capture bytes.
No updater behavior, fixture, assertion or numerical ceiling changed. This remains updater fixture
evidence.

## Jira batch refusal and read-failure wording — 2026-11-09 (#4288)

Readable draft-batch refusal and stop reasons and the Jira read-refusal notice added messages to both
optional catalogs; together with earlier changes on this branch to `api.ts` and both core catalogs,
the freshness gate rejected five source digests. The complete original nine-case producer ran in the
Linux arm64 gates container (Node 24.18.0, `--init`): **9 passed (1.8m)**, including the real BFF
stop and restart, and `npm run check:update-ui-evidence` passes. Only the five source digests and
`generatedAt` in the three records were taken from this run. Its captures used the container's
fallback fonts and were discarded; the 14 committed captures remain the complete Liberation set of
the AC9 run. No record binds capture bytes. No updater behavior, fixture, assertion or numerical
ceiling changed. This remains updater fixture evidence.

## Chat History deletion wording — 2026-11-10 (#4335)

The recoverable Chat History delete and its purge confirmation added messages to both optional
catalogs, so the freshness gate rejected their two digests. The complete original nine-case
producer ran in the Linux arm64 gates container (Node 24.18.0, `--init`): **9 passed (1.5m)**,
including the real BFF stop and restart, and `npm run check:update-ui-evidence` passes. Only the
two catalog digests and `generatedAt` in the three records were taken from this run. Its captures
used the container's fallback fonts and were discarded; the 14 committed captures remain the
complete Liberation set of the AC9 run. No record binds capture bytes. No updater behavior,
fixture, assertion or numerical ceiling changed. This remains updater fixture evidence.

## Chat History move-failure wording — 2026-11-10 (#4335)

The move-failure message in both optional catalogs changed to "Moving to Deleted failed:
{detail}", so the two catalog digests moved again. The complete original nine-case producer ran
in the Linux arm64 gates container (Node 24.18.0, `--init`): **9 passed (1.7m)**, and
`npm run check:update-ui-evidence` passes. Only the two catalog digests and `generatedAt` in the
three records were taken from this run; its fallback-font captures were discarded and the 14
committed captures are unchanged. No updater behavior, fixture, assertion or numerical ceiling
changed. This remains updater fixture evidence.

## Chat shell picker and composer wording — 2026-11-13 (#4371)

The Knowledge Pod picker no longer hides known pods during a refresh, and the Chat composer's stop
control is a separate element beside an inert Send. Both added messages to the optional catalogs, so
the freshness gate rejected their digests (the stop control's styles live in a component CSS module,
not in `globals.css`). The complete original nine-case producer ran with
`KEIKO_WRITE_TRACKED_EVIDENCE=1` in the Linux arm64 gates container (Node 24.18.0): **9 passed
(2.0m)**, including the real BFF stop and restart, and `npm run check:update-ui-evidence` passes.
Only the source digests and `generatedAt` in the three records were taken from this run; its
fallback-font captures were discarded and the 14 committed captures are unchanged. No updater

## Browser restart notice wording — 2026-11-13 (#4370)

The notice that tells a person Keiko was restarted added messages to both optional catalogs (the
full text and a short visible line for the compact header), and the
health reader in `api.ts` now keeps the server instance identity only in its closed shape, so the
freshness gate rejected three source digests. The complete original nine-case producer ran in the
Linux arm64 gates container (Node 24.18.0, existing Chromium cache mounted read-only): **9 passed
(1.8m)**, and `npm run check:update-ui-evidence` passes. Only the three source digests and
`generatedAt` in the three records were taken from this run; its fallback-font captures were
discarded and the 14 committed captures are unchanged. No record binds capture bytes. No updater
behavior, fixture, assertion or numerical ceiling changed. This remains updater fixture evidence.

## Chat refusal codes in the core catalogs — 2026-11-13 (#4371)

Five closed error codes (the unavailable Knowledge Pod and Knowledge Pod store, and a Jira Pod that is
gone, needs verifying again or whose connection changed) gained localized notices in both core
catalogs, so the freshness gate rejected their digests. The complete original nine-case producer ran
with `KEIKO_WRITE_TRACKED_EVIDENCE=1` in the Linux arm64 gates container (Node 24.18.0): **9 passed
(1.6m)**, including the real BFF stop and restart, and `npm run check:update-ui-evidence` passes. Only
the source digests and `generatedAt` in the three records were taken from this run; its fallback-font
captures were discarded and the 14 committed captures are unchanged. No updater behavior, fixture,
assertion or numerical ceiling changed. This remains updater fixture evidence.

The final correction round of the same change (stale check re-validation on Send, Start ownership,
the closed `cooldown` outcome and its message, wildcard-route and asserted-model wording) changed the
catalog and `api.ts` digests once more; the producer was rerun the same way on 2026-11-13 (Linux gates
container, `--init`, Node 24.18.0, 9 passed in 1.6m) and only the three records were kept.

The last round of the same change (the Start bound to its model, its plain "model changed" message
in both Workbench catalogs, and the clearer not-verified wording of the Gateway Setup notice in both
core catalogs) moved the catalog digests once more; the producer was rerun on 2026-11-13 the same way
(Linux gates container, `--init`, Node 24.18.0, 9 passed in 1.7m) and only the three records were kept.

## Jira connection refusal wording — 2026-11-13 (#4353)

The expired-token, unsupported-release and certificate refusals now name their remedy in both core
and optional catalogs, so the freshness gate rejected the four catalog digests. The complete
original nine-case producer ran in the Linux arm64 gates container (Node 24.18.0): **9 passed
(1.9m)**, including the real BFF stop and restart. Only the four catalog digests and `generatedAt`
in the three records were taken from this run; its fallback-font captures were discarded and the 14
committed captures are unchanged. No updater behavior, fixture, assertion or numerical ceiling
changed. This remains updater fixture evidence.

## Jira connection refusal wording, second pass — 2026-11-13 (#4353)

The new `auth-unverified` refusal, the missing-compatibility notice and the single German spelling
"Jira Pod" changed the optional catalogs again, so the freshness gate rejected the catalog digests.
The complete original nine-case producer ran in the Linux arm64 gates container (Node 24.18.0):
**9 passed (1.7m)**. Only the catalog digests and `generatedAt` in the three records were taken from
this run; its fallback-font captures were discarded and the 14 committed captures are unchanged. No
updater behavior, fixture, assertion or numerical ceiling changed. This remains updater fixture
evidence.

## Jira connection refusal wording, third pass — 2026-11-13 (#4353)

The sync-failure reason `auth-unverified` and its messages changed both optional catalogs once
more, so the freshness gate rejected their digests. The complete original nine-case producer ran in
the Linux arm64 gates container (Node 24.18.0): **9 passed (1.7m)**. Only the catalog digests and
`generatedAt` in the three records were taken from this run; its fallback-font captures were
discarded and the 14 committed captures are unchanged. No updater behavior, fixture, assertion or
numerical ceiling changed. This remains updater fixture evidence.

## Jira connection verification wording, fourth pass — 2026-11-13 (#4353)

The verification status `auth-unverified` ("could not confirm") and the single German form of
address "Sie" changed both catalogs again, so the freshness gate rejected their digests. The
complete original nine-case producer ran in the Linux arm64 gates container (Node 24.18.0): **9
passed (1.6m)**. Only the catalog digests and `generatedAt` in the three records were taken from
this run; its fallback-font captures were discarded and the 14 committed captures are unchanged. No
updater behavior, fixture, assertion or numerical ceiling changed. This remains updater fixture
evidence.

## Jira connection German wording, informal address — 2026-11-13 (#4353)

The German connection-refusal messages now address the person informally, like their neighbours, so
the freshness gate rejected the two German catalog digests. The complete original nine-case producer
ran in the Linux arm64 gates container (Node 24.18.0): all nine passed. Only the catalog digests and
`generatedAt` in the three records were taken from this run; its fallback-font captures were
discarded and the 14 committed captures are unchanged. No updater behavior, fixture, assertion or
numerical ceiling changed. This remains updater fixture evidence.

## Chat shell control names and Local Knowledge window label — 2026-11-14 (#4371, #4351)

The Chat shell controls gained their accessible names and the Local Knowledge window label was
aligned, so the freshness gate rejected the changed catalog digests. The complete original
nine-case producer ran in the Linux arm64 gates container (Node 24.18.0): all nine passed. Only the
catalog digests and `generatedAt` in the three records were taken from this run; its fallback-font
captures were discarded and the 14 committed captures are unchanged. No updater behavior, fixture,
assertion or numerical ceiling changed. This remains updater fixture evidence.

## Windows local-volume refusal and update reasons — 2026-11-14 (#4358, #4351)

The update copy and window gained the typed Windows local-volume verdict and its two closed update
reasons with English and German texts, so the freshness gate rejected the changed digests. The
complete original nine-case producer ran in the Linux arm64 gates container (Node 24.18.0): all nine
passed. Only the source digests and `generatedAt` in the three records were taken from this run; its
fallback-font captures were discarded and the 14 committed captures are unchanged. No updater
behavior, fixture, assertion or numerical ceiling changed. This remains updater fixture evidence.

## Jira result claim marker in Chat — 2026-11-14 (#4355, #4351)

The Chat window and the message catalogs gained the claim marker wording for Jira results, so the
freshness gate rejected the changed digests. The complete original nine-case producer ran in the
Linux arm64 gates container (Node 24.18.0): all nine passed. Only the source digests and
`generatedAt` in the three records were taken from this run; its fallback-font captures were
discarded and the 14 committed captures are unchanged. No updater behavior, fixture, assertion or
numerical ceiling changed. This remains updater fixture evidence.

## Jira claim note read aloud — 2026-11-14 (#4355, #4351)

The Chat window now reads the claim note aloud after the first answer of a turn, so the freshness
gate rejected the changed `ChatWindow.tsx` digest. The complete original nine-case producer ran in
the Linux arm64 gates container (Node 24.18.0): all nine passed. Only the source digests and
`generatedAt` in the changed records were taken from this run; its fallback-font captures were
discarded and the 14 committed captures are unchanged. No updater behavior, fixture, assertion or
numerical ceiling changed. This remains updater fixture evidence.

## Jira write path template rule — 2026-11-14 (#4354, #4351)

The Jira Chat tools and the optional message catalogs gained the wording of the template rule on
every Jira write, so the freshness gate rejected the changed digests. The complete original nine-case
producer ran in the Linux arm64 gates container (Node 24.18.0): all nine passed. Only the source
digests and `generatedAt` in the three records were taken from this run; its fallback-font captures
were discarded and the 14 committed captures are unchanged. No updater behavior, fixture, assertion
or numerical ceiling changed. This remains updater fixture evidence.

## Jira dependent results and refusal texts — 2026-11-14 (#4355, #4351)

The Jira Chat tools, the write approval card and the optional message catalogs gained the texts for
dependent results and refusals, so the freshness gate rejected the changed digests. The complete
original nine-case producer ran in the Linux arm64 gates container (Node 24.18.0): all nine passed.
Only the source digests and `generatedAt` in the changed records were taken from this run; its
fallback-font captures were discarded and the 14 committed captures are unchanged. No updater
behavior, fixture, assertion or numerical ceiling changed. This remains updater fixture evidence.

## Jira report card compliance and German wording — 2026-11-14 (#4356, #4351)

The report card now says which issues no template checked, and the optional English and German
message catalogs changed (new compliance sentences, the German Keiko sentence, the estimate field
without its id), so the freshness gate rejected the two catalog digests. The complete original
nine-case producer ran in the Linux arm64 gates container (Node 24.18.0, `--init`,
`KEIKO_WRITE_TRACKED_EVIDENCE=1`): all nine passed. Only the source digests and `generatedAt` in the
three records were taken from this run; its fallback-font captures were discarded and the 14
committed captures are unchanged. No updater behavior, fixture, assertion or numerical ceiling
changed. This remains updater fixture evidence.

## Replace-token verification wording — 2026-11-14 (#4353)

The optional English and German message catalogs changed again (the replace-token explanation now says
Keiko verifies the new token right away, plus one sentence for a Pod that stays unverified), so the freshness gate rejected the two catalog digests
once more. The complete original nine-case producer ran in the Linux arm64 gates container (Node
24.18.0, `--init`, `KEIKO_WRITE_TRACKED_EVIDENCE=1`): all nine passed. Only the source digests and
`generatedAt` in the three records were taken from this run; its fallback-font captures were
discarded and the 14 committed captures are unchanged. No updater behavior, fixture, assertion or
numerical ceiling changed. This remains updater fixture evidence.

## Jira template proposal accounting — 2026-11-14 (#4354)

A template proposal now answers for every issue type of the project (a proposal, or one plain line
with its reason, and the count), so the optional English and German message catalogs changed and the
freshness gate rejected their digests. The complete original nine-case producer ran in the Linux
arm64 gates container (Node 24.18.0, `KEIKO_WRITE_TRACKED_EVIDENCE=1`): all nine passed, and
`npm run check:update-ui-evidence` passes. Only the source digests and `generatedAt` in the three
records were taken from this run; its fallback-font captures were discarded and the 14 committed
captures are unchanged. No updater behavior, fixture, assertion or numerical ceiling changed. This
remains updater fixture evidence.

## Jira discovery card and Chat picker wording — 2026-11-14 (#4371)

The Jira discovery card and the Chat source picker changed their wording, so the optional English
and German message catalogs changed and the freshness gate rejected the two catalog digests again.
The complete original nine-case producer ran in the Linux arm64 gates container (Node 24.18.0,
`KEIKO_WRITE_TRACKED_EVIDENCE=1`): all nine passed. Only the source digests and `generatedAt` in
the three records were taken from this run; its fallback-font captures were discarded and the 14
committed captures are unchanged. No updater behavior, fixture, assertion or numerical ceiling
changed. This remains updater fixture evidence.

## Chat error texts, browser-open notice and approval-card names — 2026-11-15 (#4355, #4370)

The core and optional English and German message catalogs changed (every Chat-path error code now
has text by what the person can do, the browser-open notice says what happened, the write-approval
card names what the person approves), so the freshness gate rejected the catalog digests again. The
complete original nine-case producer ran in the Linux arm64 gates container (Node 24.18.0,
`KEIKO_WRITE_TRACKED_EVIDENCE=1`): all nine passed. Only the source digests and `generatedAt` in
the three records were taken from this run; its fallback-font captures were discarded and the 14
committed captures are unchanged. No updater behavior, fixture, assertion or numerical ceiling
changed. This remains updater fixture evidence.

## Final Release 1 merge: template binding, one OpenCode, skills and card texts — 2026-11-15 (#4354, #4359)

The last three heads of Jira Pod Release 1 changed the optional English and German message catalogs
again (the template binding notes, the outdated-runtime notice of the Coding Workbench), so the
freshness gate rejected the catalog digests. The complete original nine-case producer ran in the
Linux arm64 gates container (Node 24.18.0, `KEIKO_WRITE_TRACKED_EVIDENCE=1`): all nine passed. Only
the source digests and `generatedAt` in the three records were taken from this run; its
fallback-font captures were discarded and the 14 committed captures are unchanged. No updater
behavior, fixture, assertion or numerical ceiling changed. This remains updater fixture evidence.

## Windows legacy setup and Chat copy follow-up — 2026-11-16 (#4400, #4405, #4407)

The complete original nine-case producer ran with the locked dependencies in the Linux arm64
gates container with `--init` and Node 26.13.1.
`KEIKO_WRITE_TRACKED_EVIDENCE=1 npm run test:e2e:update-ui-1696` passed all nine cases, and
`npm run check:update-ui-evidence` passed. The three provenance records use the new source digests
and generation time. The runner substituted fallback fonts, so the fourteen captures keep their
original renderer's typography.

## Jira starter templates in Skills — 2026-11-16

The localized starter drafts change the optional English and German catalogs. All nine original
updater cases passed again in the Linux arm64 gates container with the locked dependencies,
Node 26.13.1 and `KEIKO_WRITE_TRACKED_EVIDENCE=1`. The freshness gate passed. The three
producer-generated records bind the updated source digests and generation time. The fourteen
captures retain the typography of their original renderer.

### Gateway credential guidance (#4441)

The English and German gateway credential guidance changes the optional catalogs. The original
nine updater cases passed in the Linux arm64 gates container with Node 26.13.1 and
`KEIKO_WRITE_TRACKED_EVIDENCE=1`. The three records use that run's source digests and generation
time where recorded. The captures retain their original typography.

### Git signing recovery (#4444)

All nine original updater cases passed again in the Linux arm64 gates container with Node 26.13.1
and `KEIKO_WRITE_TRACKED_EVIDENCE=1` after the final English and German signing-tool guidance.
The three records bind those catalog digests. The committed captures retain the typography of their
original renderer.

### Git conflict recovery (#4445)

The nine original updater cases passed again in the Linux arm64 gates container with Node 26.13.1
and `KEIKO_WRITE_TRACKED_EVIDENCE=1`. The three records bind the conflict recovery strings in
both optional catalogs. The committed captures retain their original renderer's typography.

The review of #4444 and #4445 aligned the German conflict and signing instructions with the
formal address used by Git Sync. All nine original updater cases passed again in the same Linux
environment. The three records incorporate the new German catalog digest and the generation time
where recorded.

## Release 1.5.2: Windows Workbench causes and model activation — 2026-11-17 (#4404, #4410, #4450)

The named Windows checkout causes, the manual model activation in Settings > Models and the
retired surfaces of #4448 change the core and optional English and German catalogs, `api.ts` and
`globals.css`. All nine original updater cases passed again in the Linux arm64 gates container with
`--init`, Node 26.13.1 and `KEIKO_WRITE_TRACKED_EVIDENCE=1`, and `npm run check:update-ui-evidence`
passed. The three producer-generated records bind the updated source digests and generation time.
The fourteen committed captures retain the typography of their original renderer.

## MemoriaViva profile disclosure — 2026-11-18 (#4215)

The new Chat disclosure labels update both optional message catalogs. The original nine Chromium
cases passed in 2.4 minutes in the Linux arm64 gates container with Node 26.13.1, an init process,
and Liberation fonts. The three records bind the new catalog digests. The committed screenshots
show the previously qualified updater rendering. The Editor B1–B3 gates also passed against the
Linux static export with the existing measurement fingerprint.

## Figma Snapshot status messages — 2026-11-18

All nine updater cases passed in the Linux arm64 gates container with Node 26.13.1, a fresh
lockfile install and `KEIKO_WRITE_TRACKED_EVIDENCE=1`. The three producer records bind the
English and German optional catalogs after the Figma status changes. The fourteen committed
captures retain their original renderer's typography. The freshness gate passed.

## MemoriaViva hardening merged with Keiko 1.5.3 — 2026-11-19 (#4205)

Merging `dev` into the Memoria Viva hardening branch combines the profile disclosure labels with
the Figma status messages in both optional catalogs. All nine updater cases passed in 1.8 minutes
in the Linux arm64 gates container with an init process and Node 26.13.1, with
`KEIKO_WRITE_TRACKED_EVIDENCE=1`, and `npm run check:update-ui-evidence` passed. Only the three
producer records were kept; the fourteen committed captures retain their original renderer's
typography.

## Chat notice without an activated model — 2026-11-19 (#4482)

The Chat notice for an installation without an activated model added one string to both optional
catalogs. On 2026-11-19 (UTC) all nine updater cases passed in 1.9 minutes in the Linux arm64 gates
container with an init process and Node 26.13.1, with `KEIKO_WRITE_TRACKED_EVIDENCE=1`, and
`npm run check:update-ui-evidence` and `npm run check:editor-release-evidence` passed. Only the
three producer records were kept; the fourteen committed captures, updater assertions and harness
inputs retain their existing values.

## Two module-local workspace storage constants — 2026-11-20 (#4482)

`WORKSPACE_STORAGE_CHANGED_STATUS` and `WORKSPACE_STORAGE_CHANGED_CODE` in the workspace storage
hook lost an export nobody consumed, which changed one harness input digest. On 2026-11-20 (UTC)
all nine updater cases passed in 1.5 minutes in the Linux arm64 gates container with an init
process and Node 26.13.1, with `KEIKO_WRITE_TRACKED_EVIDENCE=1`, and
`npm run check:update-ui-evidence` and `npm run check:editor-release-evidence` passed. Only the
three producer records were kept; the fourteen committed captures, updater assertions and other
harness inputs retain their existing values.

## Question-map marker name — 2026-11-22 (#4378)

axe-core 4.14 reports `label-content-name-mismatch` for the Chat question-map markers: the card a
marker reveals shows the question preview and its time, while the accessible name began with "Jump
to question". The English and German optional catalogs now start that name with the preview and
time, which changed two catalog digests. On 2026-11-22 (UTC) all nine updater cases passed in 1.5
minutes in the Linux arm64 gates container with Node 26.13.1 and `KEIKO_WRITE_TRACKED_EVIDENCE=1`,
and `npm run check:update-ui-evidence` and `npm run check:editor-release-evidence` passed. Only the
three producer records were kept; the fourteen committed captures, updater assertions and harness
inputs retain their existing values.

The same rule then reported the multi-root Files roots and the Editor file history rows. The Focus
action of the focused root and every file history row now name themselves by their visible words
first, which moved the same two optional-catalog digests again; the producer was rerun on the final
sources the same way and only the three records were kept.

## Context elision note — 2026-11-24 (#4491)

A Chat answer now carries a short Keiko note when older tool results reached the model only as a
summary, with a singular and a plural form in both optional catalogs, which changed their two digests. On
2026-11-24 (UTC) all nine updater cases passed in 1.5 minutes in the Linux arm64 gates container
with Node 26.13.1 and `KEIKO_WRITE_TRACKED_EVIDENCE=1`, and `npm run check:update-ui-evidence` and
`npm run check:editor-release-evidence` passed there. Only the three producer records were kept;
the fourteen committed captures, updater assertions and harness inputs retain their existing
values.

## Connected-folder tool merged with the context elision note — 2026-11-24 (#4429)

The connected-folder Chat tool branch (#4535) merged `dev` with the context elision note (#4491).
Both sides add messages to the two optional catalogs, so the merged catalogs match neither earlier
record. On 2026-11-24 (UTC) the producer was rerun on the merged sources: all nine updater cases
passed in 1.7 minutes in the Linux x86-64 gates image on its own filesystem with Node 26.13.1 and
`KEIKO_WRITE_TRACKED_EVIDENCE=1`, and `npm run check:update-ui-evidence` and
`npm run check:editor-release-evidence` passed there. Only the three producer records were kept;
the fourteen committed captures, updater assertions and harness inputs retain their existing
values.

## Chunk-load notice — 2026-11-24 (#4103)

A window whose code a tab can no longer load after a Keiko update now shows its own notice with a
**Reload Keiko** action, with English and German strings in both required catalogs, which changed
their two digests. After merging `dev` with the connected-folder tool above, the producer was rerun
on the merged sources on 2026-11-24 (UTC): all nine updater cases passed in 1.6 minutes in the
Linux arm64 gates image with an init process, Node 26.13.1 and `KEIKO_WRITE_TRACKED_EVIDENCE=1`, and
`npm run check:update-ui-evidence` and `npm run check:editor-release-evidence` passed there. Only
the three producer records were kept; the fourteen committed captures, updater assertions and
harness inputs retain their existing values.

The forced-colours repair of the startup update notice (#4103) gives the notice, its text and its
buttons system colours under `forced-colors: active`. The rules live in the component-owned
`UpdateStartupNotice.module.css`, now a declared source, not in `globals.css`. On 2026-11-25 (UTC)
the original nine Chromium cases passed in 1.7 minutes in the Linux gates image with an init process
and Node 26.13.1, and `npm run check:update-ui-evidence` passes. Only the three producer records
were kept; the fourteen committed captures, updater assertions and harness inputs retain their
existing values.

## Notice specificity on the merged M1 head — 2026-11-26 (#4103, #4491)

#4556 is carried on the Milestone 1 pull request #4562. A review found that the notice's own
forced-colours rule tied the critical notice's rule in `globals.css` at specificity (0,2,0), so in
the critical severity the result still depended on the stylesheet order. The rule now uses the
doubled class (0,3,0). On 2026-11-26 (UTC), on the merged sources, the notice's a11y smoke passed in
Chromium and Firefox (six cases each), the original nine updater cases passed in 1.6 minutes in the
Linux gates image with an init process, Node 26.13.1 and `KEIKO_WRITE_TRACKED_EVIDENCE=1`, and
`npm run check:update-ui-evidence` and `npm run check:editor-release-evidence` passed there. Only
the three producer records were kept; the fourteen committed captures, updater assertions and
harness inputs retain their existing values.

## Workbench review fixes on the night branch — 2026-11-28 (#4491)

The Workbench review fixes of PR #4573 changed `packages/keiko-ui/src/lib/api.ts`, a declared source
(the model activation, the aborted branch, summary and status reads, the Git probe and the closed
git-delivery execution note), so the freshness gate rejected its old digest. On 2026-11-28 (UTC),
after the last of these changes, the original nine updater cases passed in 5.2 minutes in the Linux
gates image with an init process, Node 26.13.1 and `KEIKO_WRITE_TRACKED_EVIDENCE=1`, and
`npm run check:update-ui-evidence` passed there. Only the three producer records were kept; the
fourteen committed captures, updater assertions and harness inputs retain their existing values.

The next review round of the same pull request added the Browser widget's live-event notice to
both optional catalogs and removed 77 unreferenced keys from both eager catalogs, which keeps the
static-export first-load JavaScript under its unchanged ceiling; the freshness gate then rejected
the catalogs' old digests. On 2026-11-28 (UTC) the original nine updater cases passed in 1.7 minutes
in the Linux gates image with an init process, Node 26.13.1 and `KEIKO_WRITE_TRACKED_EVIDENCE=1`,
and `npm run check:update-ui-evidence`, `npm run check:editor-release-evidence` and
`npm run check:editor-bundle-size -- --require-static-export` passed there. Only the three producer
records were kept; the fourteen committed captures, updater assertions and harness inputs retain
their existing values.

## Git staging counts and commit draft feedback — 2026-11-28

Localized Git staging counts, the staging-in-progress hint and draft feedback changed the English
and German optional message catalogs. The nine Chromium updater cases passed in 2.9 minutes on
macOS arm64 with Node 26.13.1, including the real BFF outage case. The three producer records bind
the updated catalogs. The fourteen committed updater captures retain their existing renderer.

## Commit draft refusals and MCP import labels — 2026-11-28

Localized commit draft refusals (protected staged file, no staged changes, no model, context
window, validation, generic failure) and the MCP import preview labels changed the English and
German optional message catalogs after the merge of `dev`. The updater cases passed in the Linux
gate container (Chromium, Node 26.13.1), and the three producer records bind the updated catalogs.
The fourteen committed updater captures retain their existing renderer.

## Attachment reader route and attachment notices — 2026-11-29

Every attachment format reaches the model through Keiko's attachment reader (owner decision
2026-11-29): `api.ts` gained the reader's client call under the desktop chat path, and the English
and German catalogs changed the attachment notices. The freshness gate rejected those digests. On
2026-11-29 (UTC) the original nine updater cases passed in 1.7 minutes in the Linux gates image
(Node 26.13.1, `KEIKO_WRITE_TRACKED_EVIDENCE=1`), including the real BFF outage case, and
`npm run check:update-ui-evidence` passed there. Only the three producer records were kept; the
fourteen committed captures, updater assertions and harness inputs retain their existing values.

## Header workspace zoom and rail Files button — 2026-11-30

The workspace zoom moved into the header, Files joined the left rail and the window launcher was
removed (owner decision 2026-11-30, #4586): `globals.css` and the English and German catalogs
changed, and the freshness gate rejected their digests. The nine Chromium updater cases passed in
1.3 minutes on macOS arm64 with Node 26.13.1 (`KEIKO_WRITE_TRACKED_EVIDENCE=1`), including the real
BFF outage case. Only the three producer records were kept; the fourteen committed captures,
updater assertions and harness inputs retain their existing values.

## Dialog header styles — 2026-12-01

The dialog header rules lost with the launcher palette came back as dialog-owned `.dlg-*` rules in
`globals.css`, and the freshness gate rejected its digest. The nine Chromium updater cases passed in
1.3 minutes on macOS arm64 with Node 26.13.1 (`KEIKO_WRITE_TRACKED_EVIDENCE=1`), including the real
BFF outage case. Only the three producer records were kept; the fourteen committed captures,
updater assertions and harness inputs retain their existing values.

## Window header title — 2026-12-01

`globals.css` makes the window header's path pill give way before the title (shrink weight, a
72px floor that yields only in a narrow header, and no pill in a header too narrow for it), and
keeps the content zoom group whole, dropping it from a header narrower than 360px (440px next to a
path pill) unless the window is zoomed, where the path pill, the title and the icon give way before
the zoom buttons and the reset always stays. The three
producer records were refreshed with
`KEIKO_WRITE_TRACKED_EVIDENCE=1 npm run test:e2e:update-ui-1696` (9 passed); the PNG captures were
kept as committed, and `npm run check:update-ui-evidence` passes.

## GitHub Pod and pull request Chat — 2026-12-02

GitHub Chat binding changed the shared client API, and the Pod and result cards changed both
optional locale catalogs. All nine updater Chromium cases passed in the Linux arm64 gates image
with Node 26.13.1, including real BFF outage recovery. The three producer records were refreshed
there and pass `npm run check:update-ui-evidence`.

The same Linux arm64 gates image recorded the editor bundle evidence for `daecbf12a`, with Node
26.13.1. The Linux build of `dev` at `8aaa5c32f` referenced 21 first-load scripts. On the branch,
Turbopack grouped the first-load modules from `2xp13moj0-sko.js` and `3aohqfkx-c-9e.js` into
`1rexk3jxkuua0.js`. The latter contains all 16 module IDs from the second chunk and 28 of 29 IDs
from the first. The resulting static export has 418 files and loads 20 scripts with zero Monaco
markers. All editor byte budgets passed `npm run check:editor-release-evidence`.

## GitHub Pod and its connection in one place — 2026-12-03

The GitHub Pod card and form moved onto the Jira Pod pattern and the Settings connections tab was
removed, which changed both optional locale catalogs and the Settings panel. All nine updater
Chromium cases passed in 1.6 minutes in the Linux arm64 gates image with Node 26.13.1, from a clean
export of `c681425b0`, including real BFF outage recovery. The three producer records were
refreshed there and pass `npm run check:update-ui-evidence`; the fourteen committed captures were
kept. The same image recorded the editor bundle evidence for that commit, and
`npm run check:editor-release-evidence` passed there.

The review repairs that followed (result card notices and continuation, Pod card states) changed
the optional locale catalogs and the result view again. The same Linux arm64 gates image, Node
26.13.1, regenerated both records from a clean export on 2026-12-03, last for `e0422a617`: all nine
updater Chromium cases passed in 1.6 minutes, the three producer records were refreshed and pass
`npm run check:update-ui-evidence`, the fourteen captures were kept, and the editor bundle evidence
recorded there passes `npm run check:editor-release-evidence`.

The DOMPurify 3.5.1 override that repaired `dev` after PR #4622 (GHSA-hrxw-jjj6-2g2j) changed the
lockfile again. The same Linux arm64 gates image, Node 26.13.1, regenerated both records from a
clean export of `e984b9daa` on 2026-12-04: all nine updater Chromium cases passed in 1.6 minutes,
the three producer records were refreshed and pass `npm run check:update-ui-evidence`, the
fourteen captures were kept, and the editor bundle evidence recorded there passes
`npm run check:editor-release-evidence`.

## GitHub review workflow labels — 2026-12-04 (#4629)

The original nine Chromium cases passed in 1.7 minutes in an isolated Linux arm64 checkout of
`43bbeac9d` with Node 26.13.1 and Liberation fonts. The three updater records bind the English and
German catalogs from that run, and the freshness check passed. The same build passed Editor B1,
B2 and B3 with a byte-identical committed editor bundle record.

The next review changes to the English and German notices were measured from `771b840fc`. The same
Linux arm64 image passed the nine Chromium cases in 1.7 minutes and the updater freshness check. The
editor bundle passed B1, B2 and B3 with 424 files and the same measurement fingerprint.

The localized review receipts changed again during review of #4629. The original nine Chromium
cases passed in 1.6 minutes in Linux arm64 with Node 26.13.1. The three updater records bind the
revised catalogs and pass the freshness gate. The Editor bundle record remained byte-identical.

The English and German verified-reply labels were added during the review. The original nine
Chromium cases passed in 1.3 minutes on macOS arm64 with the approved Node 26.13.1 release,
including real BFF outage recovery. The three updater records bind the revised catalogs. The
committed captures remain from the earlier Linux run.

The audit follow-up added English and German wording for the publication decision and the review
receipt. The complete nine-case producer passed in 1.6 minutes on Linux arm64 with Node 26.13.1,
including real BFF outage recovery. The updater freshness and editor release checks passed. The
three producer records bind the revised catalogs, and the published captures retain their renderer.

The final label pass renamed the GitHub review details summary in English and German. The complete
nine-case producer passed on Linux arm64 with Node 26.13.1, including real BFF outage recovery.
The three producer records bind the revised catalogs and pass the freshness gate; the published
captures are kept from the earlier run.

The Release 2 gate repair (#4613) changed the German optional catalog and the GitHub result view.
The complete nine-case producer passed in 2.3 minutes on Linux arm64 with Node 26.13.1, including
real BFF outage recovery. The three producer records bind the revised sources and pass the
freshness gate; the published captures are kept from the earlier run. The same Linux build recorded
the editor bundle evidence (423 static export files), which passes
`npm run check:editor-release-evidence`.

## MemoriaViva after the GitHub Chat merge — 2026-12-05

The original producer ran against signed source `5f94133d1436f45add73772aa30d8c2b8bbc0c08` on
Linux arm64 with Node 26.13.1, Playwright 1.64.1 and the OS keychain off. All nine Chromium cases
passed, including real BFF outage recovery. The three generated records bind the combined
MemoriaViva and GitHub Chat sources. The updater evidence freshness gate passed.

The final #4214 audit named the evidence button of each unused memory entry in English and German
and removed two unused autonomy-mode messages from the base catalogs. The complete nine-case
producer passed in 1.4 minutes on macOS arm64 with Node 26.13.1 and the OS keychain off, including
real BFF outage recovery. The three producer records bind the revised catalogs and pass the
freshness gate; the published captures are kept from the earlier Linux run.

## GitHub merge confirmation — 2026-12-06 (#4614)

The original producer passed all nine Chromium cases in 1.9 minutes, including real BFF outage
recovery. The isolated Linux arm64 gates image used Node 26.13.1, npm 11.20.0 and Playwright
1.64.1 with the OS keychain off. The three generated records bind the API change and the English
and German merge confirmation labels to the existing capture set and pass the updater freshness
gate. The static export passed the Editor B1, B2 and B3 bundle gates with a byte-identical
editor evidence record.

The follow-up review added recovery wording for an unknown GitHub merge result and guidance for a
missing GitHub connection. The same Linux arm64 toolchain passed all nine Chromium cases in 2.5
minutes, including real BFF outage recovery. The three refreshed records bind the updated API and
language sources to the existing capture set and pass the updater freshness gate. The Editor bundle
record matches the committed measurement.

## Chat Git index approval labels — 2026-12-06 (#4615)

The original nine Chromium cases passed in 2.0 minutes on Linux arm64 with Node 26.13.1,
including real BFF outage recovery. The three updater records bind the revised Chat message
catalogs and pass the freshness gate. The same static export passed the Editor B1, B2 and B3
budgets and supplied the updated bundle measurement.

## Composer repository admission — 2026-12-06 (#4616)

The composer's Clone repository… and Open folder… entries and the plain-language refusals of the
Add repository dialog changed both optional catalogs, after the `dev` merge had already changed the
German one. The original nine Chromium cases passed in 1.8 minutes in the Linux gates image with an
init process, Node 26.13.1 and the OS keychain off, including real BFF outage recovery. Only the
three records were kept; they bind the revised catalogs and pass the freshness gate. The 14
committed screenshots keep their values. The same static export passed the Editor B1, B2 and B3
budgets with a byte-identical bundle record.

The same day, the Chat Git confirmation card title (#4615) changed both optional catalogs again.
The nine Chromium cases passed again in 1.7 minutes in the same image, and only the three records
were renewed. The Editor budgets and bundle record stayed unchanged.

The Chat Git refusal sentences for a push address that cannot be shown unambiguously (#4615)
changed both optional catalogs once more. The nine Chromium cases passed in 1.6 minutes in the same
image, only the three records were renewed, and the Editor budgets passed with the committed bundle
record.

## Chat Git review round — 2026-12-07 (#4614, #4615, #4616)

The refusal sentences for an unknown Git outcome, a local branch race, a refused Git step, a
destination Keiko may not push to and a missing remote repository, and the localized
Add repository dialog sentences, changed both optional catalogs. The nine Chromium cases passed in
1.6 minutes in the Linux gates image with Node 26.13.1 and the OS keychain off, including real BFF
outage recovery. Only the three records were renewed; they bind the revised catalogs and pass the
freshness gate. The Editor B1, B2 and B3 budgets passed with the committed, byte-identical bundle
record.

## Chat Git and GitHub decline review round — 2026-12-07, second pass (#4614, #4615, #4616)

The sentences for a Git change that did not run and for Git output that was cut off, and the formal
German Git client hint, changed both optional catalogs. The nine Chromium cases passed in 1.6 minutes
in the Linux gates image with Node 26.13.1, including real BFF outage recovery. Only the three
records were renewed; they bind the revised catalogs and pass the freshness gate. The Editor B1, B2
and B3 budgets passed with the committed, byte-identical bundle record.

## Chat Git review round — 2026-12-07, third pass (#4614, #4615)

The sentences for a change list too long to show for review and for a repository with a file name
Keiko cannot show changed both optional catalogs. The nine Chromium cases passed in the Linux gates
image with Node 26.13.1, including real BFF outage recovery. Only the three records were renewed;
they bind the revised catalogs and pass the freshness gate. The Editor B1, B2 and B3 budgets passed
with the committed, byte-identical bundle record.

## Chat Git review round — 2026-12-07, fourth pass (#4615)

The commit card's change marks (new, changed, deleted), its total line and the label of its
scrollable file list changed both optional catalogs. The nine Chromium cases passed in the Linux
gates image with Node 26.13.1, including real BFF outage recovery. Only the three records were
renewed; they bind the revised catalogs and pass the freshness gate. The Editor B1, B2 and B3
budgets passed with the committed, byte-identical bundle record.

## GitHub Release 3 review round — 2026-12-08 (#4617)

The release publication card's fact labels and values (attached files, whether the release becomes
the latest one, yes and no in place of true and false, the release ID) and the failed-checks and
audit result texts changed both optional catalogs. The nine Chromium cases passed in the Linux gates
image with Node 26.13.1, including real BFF outage recovery. Only the three records were renewed;
they bind the revised catalogs and pass the freshness gate. The Editor B1, B2 and B3 budgets passed
with the committed, byte-identical bundle record.

## GitHub Release 3 second review round — 2026-12-08 (#4617)

The release publication card now writes its file sizes in the person's language, and the result
card's audit and failed-checks texts name unjudged reviews and incomplete check details. The nine
Chromium cases passed in the Linux gates image with Node 26.13.1, including real BFF outage
recovery. Only the three records were renewed; they bind the revised sources and pass the freshness
gate. The Editor B1, B2 and B3 budgets passed with the committed, byte-identical bundle record.

## GitHub connector story completion — 2026-12-08 (#4612, #4615)

The Git window keeps the changed files below an operation or detached-HEAD notice, its New branch
dialog offers a detached HEAD's commit, the commit gate names a missing branch, and the result card
views and the token guide changed with the story's gaps. The nine Chromium cases passed in the Linux
gates image with Node 26.13.1, including real BFF outage recovery. The three records and the Editor
bundle record were renewed from a clean export of `2fdd72a28`; the B1, B2 and B3 budgets passed and
`check:package-surface:assembled` passed in the same container.

## Failed job log excerpts — 2026-12-08 (#4617)

The failed checks card shows the end of a failed job's log. The nine Chromium cases passed in the
Linux gates image with Node 26.13.1, including real BFF outage recovery. Only the three records were
renewed, from a clean export of `c5d7a9537`; the Editor B1, B2 and B3 budgets passed with the
committed, byte-identical bundle record.

## Review rounds 2 and 3 on the story — 2026-12-08 (#4659)

The review cards show dismissed reviews and a rewritten or uncountable moved head, the pull card
names the upstream branch, and the Git window disables branch switching and creation during an
unfinished operation, with German strings in du-form. The nine Chromium cases passed in the Linux
gates image with Node 26.13.1, including real BFF outage recovery. The three records and the Editor
bundle record were renewed from a clean export of `10b0c63ae`; the B1, B2 and B3 budgets passed.
After the German operation notices and the remaining formal Git window strings were corrected in
`85c740bf7`, the three records were renewed again from a clean export of that commit; the nine cases
and the three budgets passed again and the Editor bundle record did not change.

## Review round 4 on the story — 2026-12-08 (#4659)

The re-run hint table names a re-run of an older commit (`run-not-current`). The nine Chromium cases
passed in the Linux gates image with Node 26.13.1. The three records were renewed from a clean export
of `95a5d91cb`; the B1, B2 and B3 budgets passed and the Editor bundle record did not change.

After the German name of a window's connection ports changed in `3d15d1fef` ("über die obere
Kante"), the three records were renewed again from a clean export of that commit; the nine cases and
the B1, B2 and B3 budgets passed, and the Editor bundle record did not change.

## Review round 6 on the story — 2026-12-09 (#4659)

The UI client (`packages/keiko-ui/src/lib/api.ts`) and the i18n catalogs changed with the clone and
review-audit fixes. The nine Chromium cases passed in the Linux gates image with Node 26.13.1. The
three records were renewed from a clean export of `6fe1ee6aa`; the B1, B2 and B3 budgets passed and
the Editor bundle record did not change.

## Review round 8 on the story — 2026-12-09 (#4659)

The i18n catalogs changed with the clone refusal for a destination that already holds the
requested repository, the review decisions by non-writers and the translated branch control of the
Git window. The nine Chromium cases passed in the Linux gates image with Node 26.13.1. The three
records were renewed from a clean export of `4428e1747`; the B1, B2 and B3 budgets passed and the
Editor bundle record did not change.

## External MCP server confirmation — 2026-12-10 (#4663)

The i18n catalogs changed with the Chat card that shows an external MCP server's own confirmation
question and the "Not confirmed" outcome when the person declines it. The nine Chromium cases passed
in the Linux gates image with Node 26.13.1. The three records were renewed from a clean export of
`f10e3d03f`; the B1, B2 and B3 budgets passed and the Editor bundle record did not change.

The window focus restoration changed with the fix that keeps focus a person placed on a surviving
control after a close. The nine Chromium cases passed again in the Linux gates image; the records
were renewed from a clean export of `6ce0b0589`, the B1, B2 and B3 budgets passed and the Editor
bundle record did not change.

## Repository removal client — 2026-12-10 (#4666)

`packages/keiko-ui/src/lib/api.ts` changed with the repository removal request that carries the
explicit Coding History confirmation. The nine Chromium cases passed in the Linux gates image with
Node 26.13.1. The records were renewed from a clean export of `72e9cb3bf` (this branch merged with
`dev` after #4663); the B1, B2 and B3 budgets passed and the Editor bundle record did not change.

## Workspace refusal catalogs and lazy bind sequence — 2026-12-10 (#4666)

The optional widget catalogs gained the run-active refusal the task workspace manager shows, and the
first-load catalogs returned to their earlier entries. The nine Chromium cases passed in the Linux
gates image with Node 26.13.1. The records were renewed from a clean export of `e3bb36a90`; the B1,
B2 and B3 budgets passed. The Editor bundle record counts one more static-export file, the lazily
loaded task-workspace bind sequence; its Monaco measurements did not change.

## Repository removal review catalogs — 2026-12-10 (#4667)

The optional widget catalogs gained the unavailable-repository label and note of the Git window.
The nine Chromium cases passed in the Linux gates image with Node 26.13.1. The records were renewed
from a clean export of `93ca8da2e`; the B1, B2 and B3 budgets passed and the Editor bundle record
did not change.

## First-load catalog reclaim — 2026-12-10 (#4667)

`globals.css` gained the wrap rule for long picker option descriptions. The first-load message
catalogs lost 23 dead copies of Settings strings, and the `workspaceTrust.*` strings moved to the
optional widget catalogs, so the first-load JavaScript stays under its unchanged ceiling. The German
catalog names the Workspace Trust window "Arbeitsbereichsvertrauen". The nine Chromium cases passed
in the Linux gates image with Node 26.13.1. The records were renewed from a clean export of
`afd18b372`; the B1, B2 and B3 budgets passed and the Editor bundle record did not
change.

## Repository list read after a removal — 2026-12-12

`packages/keiko-ui/src/lib/api.ts` changed: a repository list read that was on its way during a
removal no longer refills the list cache, and a removal in another tab ends the list this tab
holds. The nine Chromium cases passed in the Linux gates image
with Node 26.13.1, from a clean clone of this branch. `11-progress-state.png` and
`13-reconnecting-state-mocked.png` changed bytes and were inspected; the Editor bundle record did
not change.

Parallel Coding Workbenches and the Chat cap (PR #4681) changed `api.ts` (every Workbench request
names its slot) and the optional message catalogs (the type-limit notice and the rail launcher
counts moved there). Because the main server now answers its workspace routes only to a
launcher-paired browser (#4673), the suite's configuration pairs one browser in its global setup and
the two capture contexts carry that session. On 2026-12-12 (UTC) the eight cases outside the
`@real-bff-outage` journey passed in 2.2 minutes in a Linux container with Node 26.15.0, and
`npm run check:update-ui-evidence` passes. Only the three records were kept, now binding the
changed harness inputs too; the 14 committed screenshots and the updater assertions retain their
existing values. After `dev` (which changed `api.ts` as well) was merged into the branch, the same eight
cases passed again in 2.7 minutes and the three records were regenerated the same way.
## Browser re-pairing after an outage — 2026-12-13 (#4682)

The real BFF outage journey pairs its browser before reading protected state and redeems a new
launcher attestation in the same tab after restart. The Update window reloads authorized status
after pairing and discards results from older reads. All nine Chromium cases passed in the Linux
gates image with Node 26.13.1. The three generated records bind that run, and the Editor B1, B2 and
B3 budget checks passed against the committed bundle record. The same nine cases and all three
Editor checks passed again after the manual-install state handling was consolidated.

## Git Client Pull preview binding — 2026-12-13 (#4682)

The shared UI API now carries the reviewed Pull target to Execute. All nine updater Chromium
cases passed again in the Linux gates image with Node 26.13.1. The generated records bind the
updated API source. Editor B1, B2 and B3 passed against the committed bundle record.

## Connected document texts — 2026-12-16 (#4757)

The optional message catalogs now explain why a connected document cannot be read and no longer name
a 2 MB limit. No updater text changed. The nine Chromium cases passed in the Linux gates image with
Node 26.13.1, and the three records were renewed from a clean clone of `5f37e08c7`; the Editor bundle
record did not change. The captures differed only in the fallback font of that container and were kept
as committed.

## Merged message catalogs — 2026-12-16 (#4713)

Merging `dev` combined two changes to the optional message catalogs. All nine Chromium cases passed
on macOS arm64 with Node 26.13.1, and the three records bind the merged sources. The captures kept
their dimensions; three inspected pairs differed only in the macOS system font, so the committed
Linux captures stay.

## Memory notice in Chat — 2026-12-17 (1.5.16)

The optional message catalogs gained the Chat texts that name why memory is off. No updater text
changed. All nine Chromium cases passed on macOS arm64 with Node 26.13.1, and the three records
bind the new sources. The macOS captures were not kept; the committed Linux captures stay.

## Avatar empty states — 2026-12-17 (1.5.17)

The workspace empty state now shows Keiko's avatar without text, so the two workspace caption
strings left the message catalogs. No updater text changed. All nine Chromium cases passed on Linux
x64 with Node 26.15.0, and the three records bind the new sources. The captures were not kept; the
committed Linux captures stay.

## Git read deadline — 2026-12-17 (1.5.17)

The shared UI API now waits longer for Git reads. No updater text or layout changed. All nine Chromium
cases passed on macOS arm64 with Node 26.13.1, and the three records bind the new source. The macOS
captures were not kept; the committed Linux captures stay.

## Git read deadline comment — 2026-12-17 (1.5.18)

A comment in the shared UI API changed to describe the whole-read Git deadline. No updater text or
layout changed. All nine Chromium cases passed on Linux x64 with Node 26.15.0, and the three records
bind the new source. The captures were not kept; the committed Linux captures stay.

## Memory journal text — 2026-12-17 (1.5.18)

One reason text of the memory journal changed in the optional message catalogs. No updater text or
layout changed. All nine Chromium cases passed on macOS arm64 with Node 26.13.1, and the three records
bind the new sources. The macOS captures were not kept; the committed Linux captures stay.

## Composer speed gauge — 2026-12-18 (1.5.20)

The optional message catalogs gained the texts of the composer's model speed gauge, and the speed
details now say "First output". No updater text or layout changed. All nine Chromium cases passed on
Linux x64 with Node 26.15.1, and the three records bind the new sources. The captures were not kept;
the committed Linux captures stay.

## Knowledge Pod search texts on 1.5.18 — 2026-12-18 (#4797)

The branch carrying the Knowledge Pod follow-up search label was merged with the 1.5.18 message
catalogs. No updater text or layout changed. All nine Chromium cases passed on Linux x64 with Node
26.15.1, and the three records bind the merged sources. The captures were not kept; the committed
Linux captures stay.

## Knowledge Pod search texts on 1.5.19 — 2026-12-18 (#4797)

The same branch was merged with the 1.5.19 message catalogs. No updater text or layout changed. All
nine Chromium cases passed on Linux x64 with Node 26.15.1, and the three records bind the merged
sources. The captures were not kept; the committed Linux captures stay.

## Knowledge Pod search texts on 1.6.0 — 2026-12-19 (#4831)

The release branch merged the Knowledge Pod search label into the 1.6.0 message catalogs. No updater
text or layout changed. All nine Chromium cases passed on macOS arm64 with Node 26.13.1, and the
three records bind the merged sources. The macOS captures were not kept; the committed Linux
captures stay.

## Knowledge Pods name and glossary — 2026-12-19 (1.7.0)

The message catalogs now name the Local Knowledge window "Knowledge Pods" and carry the new Knowledge
Pods texts, including the broad-folder confirmation, on top of the 1.6.0 catalogs. No updater text or
layout changed. All nine Chromium cases passed on Linux x64 with Node 26.15.1, and the three records
bind the new sources. The captures were not kept; the committed Linux captures stay.

## Git remotes failure text — 2026-12-22 (#4952)

The optional message catalogs gained one text for a failed Git remotes read, and the shared UI API
passes cancellation and the correlation id to that read, and cancellation to the blame read. No updater text or layout changed. All nine
Chromium cases passed on Linux x64 with Node 26.15.1, and the three records bind the new sources. The
captures were not kept; the committed Linux captures stay.

## Connector lists and chat error texts — 2026-12-22 (#4931)

The message catalogs gained texts for connector lists, Jira drafts and voices, and the chat error texts
moved out of the base catalog into the module that shows them. No updater text or layout changed. All
nine Chromium cases passed on Linux x64 with Node 26.15.1, and the three records bind the new sources.
The captures were not kept; the committed captures stay.

## Texts of lazily loaded windows and Windows checks — 2026-12-22 (#4902, #4794, #4923)

80 texts per language moved from the base catalog into the optional one, and the custody notice names the
new Windows answer. No updater text or layout changed. All nine Chromium cases passed on Linux x64 with
Node 26.13.1, and the three records bind the new sources. The captures were not kept; the committed
captures stay.

## Workbench windows, coding history name and PDF preview — 2026-12-22 (#4931, #4905)

The message catalogs name the coding history the same way in every German text and carry the Workbench
texts of 1.8.0. No updater text or layout changed. All nine Chromium cases passed on Linux x64 with Node
26.15.1, and the three records bind the new sources. The captures were not kept; the committed captures
stay.

## Count of a selection — 2026-12-23 (#4931)

The message catalogs changed the text that counts the options of a selection, so that German no longer
shows the English word. No updater text or layout changed. All nine Chromium cases passed on Linux x64
with Node 26.13.1, and the three records bind the new sources. The captures were not kept; the
committed captures stay.

## Ended coding runs — 2026-12-23 (#4944)

The message for a task workspace that a coding run still uses no longer asks to confirm a recovery. No
updater text or layout changed. All nine Chromium cases passed on Linux x64 with Node 26.15.1, and the
three records bind the new sources. The captures were not kept; the committed captures stay.

## Chat History of every folder — 2026-12-26 (#4931)

`api.ts` reads the chats of every folder for the Chat History. The optional message catalogs gained a
text for a list that could not be read and the number of sources, and lost the line above the heading. No updater text or layout changed. All nine Chromium cases
passed on Linux x64 with Node 26.15.1, and the three records bind the new sources. The captures were not
kept; the committed captures stay. The nine cases ran again after `globals.css` lost the rules of the old
Chat History, with the same result.

## Update release-note sections — 2026-12-26 (#5002)

The Update window makes every projected release-note section available through a keyboard-operated
disclosure. The real BFF outage journey opens a section and verifies an entry past the former
preview boundary before accepting the update. The original producer passed all nine Chromium
cases on macOS arm64 with Node 26.13.1 and Playwright 1.64.1. All 14 captures and three evidence
records were regenerated against the integrated Update view and current Chat History catalogs.

## Windows tool preparation (#3897)

The integrated browser-pairing copy changes both optional message catalogs. The original nine
Chromium cases passed on macOS arm64 with Node 26.13.1, including the real BFF outage. The three
producer records bind the integrated sources and harness. The existing published captures retain
their renderer.

## Git client reads and merge form — 2026-12-26 (#5002)

`api.ts` recognises a Git read whose repository cannot be read, and the optional message catalogs gained
the texts for a difference that is not available and for the merge strategies. No updater text or layout
changed. All nine Chromium cases passed on Linux x64 with Node 26.13.1, and the three records bind the
new sources. The captures were not kept; the committed captures stay.

## Merged sources of the Git client reads and the release-note sections — 2026-12-26 (#5002)

The evidence was produced again on the merged sources. The producing case passed on Linux x64 with
Node 26 and Chromium, and the three records bind the merged sources. The captures it changed are the
committed ones.

The records were produced once more after the evidence path helper accepted Windows separators. All
nine Chromium cases passed on Linux x64 with Node 26, and the captures that run replaced (04, 11 and
13) are the committed ones.

The records were produced again after `globals.css` lost the unused `.upd-note-section` rules. All nine
Chromium cases passed on Linux x64 with Node 26, and the captures that run replaced are the committed
ones.

The records were produced again on the sources merged with `dev`'s failed-check and dialog changes.
All nine Chromium cases passed on Linux x64 with Node 26, and the captures that run replaced are the
committed ones.

The records were produced again on the sources merged with `dev`'s typed chat text and Jira and GitHub
outcomes. All nine Chromium cases passed on Linux x64 with Node 26, and the captures that run replaced
are the committed ones.

## Windows Workbench integration (#3897)

All nine Chromium cases passed on macOS arm64 with Node 26.13.1, including the real BFF outage.
The run refreshed the 14 captures and three producer records from the merged sources and harness.

## Chat and Windows Workbench base (#3897)

All nine Chromium cases passed in 1.4 minutes on macOS arm64 with Node 26.13.1, including the
real BFF outage. The tracked producer ran from signed integration commit
`d8abf89d64448cb93331916274a8b03adc8ce54f` after rebuilding packages and the UI. It reproduced
14 captures and renewed the three source-bound records. Only `11-progress-state.png` changed
among the captures. The updater freshness check and the second generated-file pass succeeded.

## Windows-native delivery merged with dev (#3897)

All nine Chromium cases passed on macOS arm64 with Node 26.13.1, including the real BFF outage.
The producer refreshed the captures and their three evidence records from the merged sources
and test harness.

## Chat and Workbench with the current Windows delivery (#3897)

All nine Chromium cases passed in 1.8 minutes on macOS arm64 with Node 26.13.1. The run included
the real BFF outage and the release-note section controls. The tracked producer ran from signed
merge `ec86689552eaa3820638ec80dcb0193aced2399d` after rebuilding packages and the UI.
It refreshed the captures and renewed the source and harness digests in all three evidence records.
The only changed capture was `13-reconnecting-state-mocked.png`. The updater freshness check
and the second generated-file pass succeeded.

## Live Files with several connected sources — 2026-12-27 (#4987)

The optional message catalogs carry one new reason in the chat's grounding picker for a chat with several
connected folders or files and no Knowledge Pod. No updater text or layout changed. All nine Chromium
cases passed on Linux x64 with Node 26.13.1, and the three records bind the new sources. The captures were
not kept; the committed captures stay.

## Chat and Workbench with the merged dev catalogs

Both optional message catalogs carry the Workbench texts and the Live Files disclosure. Their
combined source digests differed from both sets of prior evidence. The owning Chromium producer
passed all nine cases on macOS arm64 with Node 26.13.1. It regenerated the three evidence records
and changed captures 10, 11 and 13. The updater evidence freshness check passed.

## Workbench, Chat and Editor fixes

The shared English and German catalogs changed. The tracked updater evidence producer
ran on macOS arm64 with Node 26.13.1 on signed source
`004f4ae028285ead3b515db9d8a7e96a82379cc6`. All nine Chromium cases passed in 1.9 minutes,
including the BFF outage. The three evidence records and captures 10, 11 and 13 changed.
The updater evidence freshness check passed.

The Windows Workbench, draft keeping and draft hardening work (#4931, #5012) regenerated the
original producer on 2026-12-28 on Linux x64 with Node 26.13.1, because it changes `api.ts` and the
message catalogs. All nine Chromium cases passed, including the real-BFF outage case. The PNG bytes
differ from the earlier set, which was captured on another platform. This remains updater fixture
evidence, not Workbench acceptance.

## Ask Human (#4954)

The English and German message catalogs gained the Ask Human card. The updater evidence
producer ran on macOS arm64 with Node 26.13.1 on 2026-12-29. All nine Chromium cases passed, including
the real BFF outage. The three generated records now bind the current catalogs.
The tracked reference screenshots come from the earlier Linux capture.

The late-response labels changed both shared catalogs again. The same producer passed all nine
Chromium cases on macOS arm64 on 2026-12-29. The three generated records track this revision.
The Linux reference images still apply to this unchanged updater.

## One-row composer, interrupted undo and missing parts (#5012)

`api.ts` and the message catalogs changed again. The same producer ran on 2027-01-01 on Linux x64
with Node 26.13.1. All nine Chromium cases passed, including the real BFF outage. The three evidence
records and captures 11 and 13 changed; the other captures are byte-identical.

## Contrast colours of the editor (#5012)

The editor's shared token sheet and `globals.css` changed for forced colours. The same producer ran on
2027-01-01 on Linux x64 with Node 26.13.1. All nine Chromium cases passed, including the real BFF
outage. The three evidence records bind the new sources. Captures 11 and 13 changed slightly; the
others are byte-identical.
