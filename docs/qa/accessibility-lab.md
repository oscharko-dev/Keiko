# Accessibility lab

Issue [#4958](https://github.com/oscharko-dev/Keiko/issues/4958), task 7 of epic
[#4953](https://github.com/oscharko-dev/Keiko/issues/4953). A bench that finds every window, dialog
and tab view a person can reach in Keiko, and measures each one for keyboard use, zoom and reflow,
contrast and target size, in both themes and both languages. It adds to the axe smoke contract in
`tests/e2e/a11y.smoke.spec.ts` and replaces nothing. It changes no product code and starts no CI.

The bench measures what a machine can decide and lists the rest for a person. **It never claims
conformity** with WCAG 2.2 or EN 301 549: a clean run means "the bench found nothing", not
"accessible".

## In one command

```bash
npm run build:packages && npm run build:ui   # once; the lab never builds on its own
npm run lab:accessibility                    # the standard run
npm run lab:accessibility -- --compare .keiko-lab/accessibility/<earlier>/result.json
npm run lab:accessibility -- --quick         # English, dark, 100 % only; never a complete run
npm run lab:accessibility -- --full          # every measurement under every condition (slow)
npm run lab:accessibility -- --keep          # keep the throwaway state and fixture folders
```

`scripts/testing/accessibility-lab/run.mjs` takes four free loopback ports, creates a throwaway state
folder and fixture folder under the system temp folder, writes a runtime configuration that points
at the local model mock, and runs Playwright (chromium, headless) with its own configuration. The
server is the development runner with the same hermetic settings as the e2e suite
(`tests/e2e/support/dev-server-env.ts`): OS keychain off, all outbound traffic to a closed loopback
proxy, a random pairing secret per run. Nothing leaves the machine.

Output goes to `.keiko-lab/accessibility/<run>/` (ignored by git):

| File                  | What                                                                                                                                              |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `report.md`           | The report: coverage, the table by window and criterion, every finding, the review list                                                           |
| `result.json`         | The same as data: ids, roles, control names, statuses, counts, durations, digests                                                                 |
| `screenshots/`        | One outlined screenshot per finding that has an element box (not for page-wide scrolling or an axe node inside a frame), named by the finding key |
| `control/`            | The negative control's screenshots                                                                                                                |
| `raw/`, `playwright/` | What the two specs wrote (redacted like the report), and Playwright's own output (not redacted: page snapshots of a failed test)                  |

Exit codes: **0** no findings; **1** findings; **2** the run does not count
(the server did not start, the negative control missed a planted defect or produced a finding or unexpected review on the clean
page, discovery missed a contract surface, a surface could not be replayed, a measurement failed, or
`--compare` found different findings, or Playwright failed for another reason). A `--quick` run
exits 0 or 1 like a full one, but its report says "Partial run": it measures a subset.

## What it does

1. **Negative control first.** Two local pages, `fixtures/negative-control.html` with 38 planted
   defects and its clean twin `fixtures/clean.html`, go through the same measurements. Each planted
   defect must be found (thirteen as review items). The clean page must have zero findings and zero
   unexpected reviews. Its controls for the documented manual-review limits, such as a transparent
   overlay and a visually hidden input with a visible stand-in, can still produce their expected
   review items. Otherwise the Keiko measurement is skipped and the run exits 2.
2. **Fixture data.** A Git repository with one committed and then changed file is registered as a
   project; the mock chat model is activated through the same check Settings > Models sends
   (ADR-0171 D2); a chat gets one answered turn through the chat window. Windows then show content,
   not only their empty states.
3. **Discovery**, once per language. From the empty workspace and the command palette dialog the
   bench presses, breadth first and each probe in a fresh browser context, every control the interface
   offers as an opener: rail entries, `aria-haspopup`/`aria-expanded="false"` controls, labels ending
   in "…", unselected tabs, the fixture items' entries and context menus. Up to three levels deep.
   It never presses a confirm, submit or send control and skips destructive, global or starting
   actions by name (English and German). Two documented exceptions: a dialog's "Open …" button (it
   opens the window the dialog prepares), and menu entries or controls outside a dialog whose labels
   end in "…". By convention these open a confirmation or a form, which the bench measures and closes
   with Escape, **never confirming**. Inside a dialog the bench presses only its "Open …" button and
   popups. It skips other openers, including ordinary buttons ending in "…", disclosures and tabs.
   The report lists each skipped control with its reason,
   also one that opened nothing within its wait (2.5 s; 8 s for a popup, "…", rail or fixture entry), one a probe
   could not press and one discovery cannot find again for replay.

   Every browser context of the bench aborts HTTP requests beyond loopback (WebSockets are not
   routed) and every delete request (`DELETE`, or another write to a `…/delete`, `…/remove`,
   `…/trash`, `…/forget`, `…/revoke` or `…/deleted-…` path). The native file picker is reported as unsupported,
   so no operating-system window opens on the desktop; Keiko then shows its manual path fields, and
   the bench measures those. The report lists what the guard stopped; a stopped delete or picker
   request, or a fixture file missing or its uncommitted change gone after the run, makes it exit 2.

4. **Coverage minimum.** The surfaces found are compared with `A11Y_SURFACES`, the axe smoke contract.
   A contract surface discovery did not reach makes the run exit 2. The startup update notice cannot
   be reached by pressing controls; the bench routes the update preflight to "update available", as
   the smoke does, and measures the notice as its own surface.
5. **Measurement.** Every surface is opened anew by replaying its path, in each session of the plan
   below, and measured. A surface that does not come up the same way (another kind, another window
   type) is a bench error.
6. **Report.** Observations merge into findings by a key over measurement, criterion, rule and a
   language-neutral signature of the element (role, stable classes, anchor attributes). The same
   defect in two windows is one finding with two places.

## Conditions

Themes `light` and `dark`, contrast modes `baseline`, `high-contrast` (the in-product setting) and
`forced-colors` (emulated), languages `en` and `de`, zoom 100, 200 and 400 %: 36 conditions per
surface. Zoom is WCAG's method: a 1280 × 1024 window at 200 % is 640 × 512 CSS pixels, at 400 %
320 × 256. The bench sets that CSS viewport with a device pixel ratio of 1.

The standard run measures each criterion where it means something:

| Step                 | Measurements                                                                                     |
| -------------------- | ------------------------------------------------------------------------------------------------ |
| baseline, 100 %      | axe, Tab walk; pointer-only controls, positive tabindex and target size in the dark session only |
| high-contrast, 100 % | axe                                                                                              |
| forced-colors, 100 % | axe; the Tab walk in the dark session only (forced colours replace the theme)                    |
| baseline, 200 %      | resize text                                                                                      |
| baseline, 400 %      | reflow, Tab walk                                                                                 |
| focus return         | every dialog opened from a control, both themes and languages, 100 %                             |
| reduced motion       | every surface, both themes, English                                                              |

Standard and full runs each have four sessions (light/dark × en/de). `--quick` has one session
(dark, English). The standard run measures reduced motion in English and the full run in both languages.
In each session `--full` runs axe and the Tab walk at all nine contrast × zoom steps. In each contrast
mode it also checks pointer-only controls, positive tabindex and target size at 100 %, resize text
at 200 % and reflow at 400 %.

## Measurements, criteria and EN 301 549

Criteria are WCAG 2.2 (W3C Recommendation of 5 October 2023, updated 12 December 2024). Clauses are
ETSI EN 301 549 V4.1.1 (2026-09), the version ETSI published on 2 September 2026, which moves to
WCAG 2.2: web content clause 9.x.y.z is WCAG criterion x.y.z (9.2.4.11 is 2.4.11). Until V4.1.1 is
cited in the Official Journal of the EU, V3.2.1 (WCAG 2.1) stays the cited version; the report says so.
2.3.3 is level AAA and has no clause.

| Measurement    | Criterion | Clause   | Method                                                                                                                                                                                                                                                                                                                                                                         |
| -------------- | --------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| axe            | per rule  | per rule | axe-core with the WCAG 2.0, 2.1 and 2.2 A/AA tags, through `tests/e2e/support/axe.ts`, once per replayed document state and condition. Document rules share one report location. Element results inside the measured surface are attributed to it, also a node that can no longer be found; element results outside it are not recorded for that surface.                      |
| keyboard-reach | 2.1.1     | 9.2.1.1  | visible, enabled elements with a pointer cursor that are not in the Tab order (not focusable, or `tabindex="-1"`), not inside a focusable control or a composite the keyboard can enter (a native list box included) and not a label of a control; one hidden from assistive technology (`aria-hidden`) and a container around a rendered control Tab reaches are review items |
| keyboard-trap  | 2.1.2     | 9.2.1.2  | the Tab walk cycles in a non-modal surface and neither Shift+Tab nor Escape leaves                                                                                                                                                                                                                                                                                             |
| focus-order    | 2.4.3     | 9.2.4.3  | positive tabindex; Tab reaching anything outside an open modal; page body active while a modal stays open, or Shift+Tab failing to retrace Tab (review)                                                                                                                                                                                                                        |
| focus-visible  | 2.4.7     | 9.2.4.7  | at 100 %, pixels of the focused control and 6 px around it compared with the same control unfocused (animations off, caret hidden)                                                                                                                                                                                                                                             |
| focus-obscured | 2.4.11    | 9.2.4.11 | every sample point of the focused control covered by other content                                                                                                                                                                                                                                                                                                             |
| focus-return   | 2.4.3     | 9.2.4.3  | dialog opened with Enter on its focused opener (an opener that does not take or keep the focus gets no key: review), closed with Escape: focus still on the page body or a removed element 1.5 s later is a finding (the palette opens by shortcut: a return to the body is right there)                                                                                       |
| resize-text    | 1.4.4     | 9.1.4.4  | at 200 %, controls reachable at 100 % that a person cannot scroll into view (only `auto` and `scroll` boxes and the page are scrolled, never `overflow: hidden`) or that are covered at their centre                                                                                                                                                                           |
| reflow         | 1.4.10    | 9.1.4.10 | at 400 %, the same, plus horizontal scrolling of the page or of any visible scroll box in the surface, where a person can scroll it (a box in or around 2-D content is review)                                                                                                                                                                                                 |
| target-size    | 2.5.8     | 9.2.5.8  | targets under 24 × 24 CSS pixels whose 24 pixel circle meets another target; only what takes pointer input counts (nothing with `pointer-events: none`, and a plain focusable element such as a scroll region only with an acting cursor); links inline in text and unstyled native inputs exempt                                                                              |
| reduced-motion | 2.3.3     | none     | with `prefers-reduced-motion: reduce`, animations of position or transform longer than 50 ms from the opening step until 2.5 s after the surface came up (fades are not motion)                                                                                                                                                                                                |

Each measurement has a written limit in `criteria.mjs` (what a machine cannot judge); the report
lists them under "What a machine cannot judge". Uncertain results go to the review list, never to
the findings:

- axe results marked incomplete, such as text over a gradient whose contrast needs a person,
  and contrast results under forced colours;
- a large pointer-only area (backdrop or drop zone), or a pointer-only control inside a tree, list or
  grid item whose keys may operate it;
- a clickable container (a card, a row) around a control Tab reaches: that control may do the same or
  something else;
- a rendered, enabled Tab candidate present before and after a walk that left the surface or
  repeated a stop, but that the walk never visited. Native groups enter through the checked radio
  or one member of an unchecked group. Arrow-key widgets with roving tabindex contribute their
  current Tab stop. A transparent control can still take focus, and image-map links use their
  associated image's box. A person checks whether the missed control has another keyboard path. A
  surface that closed before this comparison, with stops not yet visited, is a review item too.
  Editing hosts and audio or video players with controls can enter the comparison without an explicit
  `tabindex`. A nested editable region needs its own non-negative `tabindex`;
- Tab leaving an open modal with the page body active. Chromium does this at a bare native
  `showModal()` boundary when it loses document focus, then the next Tab returns to the first
  control. Keiko's command palette keeps focus in its search field. The body reading needs human
  review because it does not identify a focusable control behind the modal;
- a text field whose only focus indicator is the caret, and a focused control that is not rendered
  visibly (a stand-in may show its focus);
- a surface that closes when the viewport shrinks (a window that swaps its content for a "too small"
  notice closes an open dialog with it), and a surface the workspace draws smaller at 200 or 400 %,
  with the magnification its text really gets;
- controls shown at 100 % and clipped, hidden or no longer in the surface at a zoom level,
  horizontal scrolling around an editor or a
  table, and a box that scrolls horizontally although the bench finds no text or element that reaches
  past its sides (a hidden tooltip or generated content may widen it);
- a surface reached in one language only, endless animations, a Tab walk longer than 150 stops,
  Escape that does not close a dialog.

## Two runs, one result

A run is deterministic for the same commit: fixed fixture data, fixed viewport, animations disabled
for every pixel comparison, findings sorted by criterion and key. `--compare <result.json>` compares
the finding keys of two runs and exits 2 when they differ or when the earlier run used another mode
(`--quick` against a full run); review items and places are not compared.

## Limits and deviations from the plan

- Focus return is measured at 100 % only; zoom does not change where focus goes.
- A surface reached in one language only is a review item, not a finding: it can be a translation
  difference that changes what discovery presses.
- Zoom is a CSS viewport change at device pixel ratio 1, not browser zoom; layout follows the CSS
  viewport either way, but a focus ring the workspace scales down can fall below one pixel where
  real zoom would still draw it. Focus visibility is therefore compared at 100 % only; the walk at
  400 % still checks traps and obscured focus.
- A control lost at 200 or 400 % counts only when it was reachable at 100 %: a skip link parked off
  screen is no zoom defect. Look-alike controls (the same action in every row) are paired one by one
  with those at 100 %, by name where they have different ones. A control that exists only at a zoom
  level, or that a script gives another class there, is not checked for loss.
- For a control that showed at 100 %, the zoom probe intersects its box with the viewport and
  overflow clipping edges inside ancestor borders. It tries the permitted scroll placements before
  judging the visible part. A control needs review if only the middle of the visible fragment
  is clear, or either visible dimension falls below three quarters of its full size or below
  24 CSS pixels (the whole dimension for a smaller control). The fraction is a review heuristic.
  The 24-pixel reference comes from minimum pointer target size. A person checks whether the label
  can be read and the control operated. [WCAG 2.2, Target Size (Minimum)](https://www.w3.org/TR/WCAG22/#target-size-minimum).
- The Tab walk puts every scroll position back: focus also scrolls boxes a person cannot scroll.
- The bench measures chromium only.
- Entries of a list, such as the command palette's commands, are choices, not openers: discovery
  does not select them and lists them under the skipped controls. A surface reachable only through
  one is not measured; the coverage check names it missing only if it is in `A11Y_SURFACES`.
- Discovery opens a fixture file's context menu, not the file itself: the editor's text area
  (Monaco) is not walked. Monaco takes Tab for indentation; its exit (Ctrl+M) is a manual check.
- Target size is measured for targets inside the 1280 × 1024 viewport; the scrolled-off part of a
  long list is not measured.
- The Tab walk starts on the surface itself, not where the app put focus: a surface that does not
  take focus gets a temporary `tabindex="-1"` (outside the Tab order) for the start, and the first
  Tab press enters its first control. A surface that focuses a later control is still walked
  whole, and the real key press makes the browser show its `:focus-visible` styles.
- Screenshots show the page as drawn, including the throwaway fixture folder's path where Keiko
  displays it; the JSON and Markdown report redact paths, the images cannot. Look at an image before
  you share it.
- The pixel and cover checks need content that paints: a transparent layer above a control hides
  nothing, and a control clipped to one pixel (the visually-hidden pattern) is a review item, because
  its label or another stand-in may show the focus.
- Sonar counts `scripts/testing/**` as test code (`sonar.test.inclusions`): it applies its test rules
  but measures no new-code coverage for the lab; its logic is unit-tested in
  `scripts/__tests__/accessibility-lab-*.test.mjs`.
- The Workbench frame changed during development: before a measurement is used for a decision, run
  the bench again on the then-current branch.

## Files

`scripts/testing/accessibility-lab/`: `run.mjs` (command line), `playwright.config.mjs`,
`negative-control.spec.mjs` and `bench.spec.mjs` (the two Playwright projects), `discover.mjs`,
`surface.mjs` (opening, replaying and the request guard), `bench-run.mjs` (runs the plan over the
surfaces), `lab-env.mjs` (the variables between runner and suite), `lab-fixtures.mjs`,
`conditions.mjs`, `criteria.mjs`,
`measure-*.mjs`, `page-lib.mjs` (the in-page helpers, one source string), `recorder.mjs`,
`findings.mjs`, `report.mjs`, `negative-control.mjs` and `fixtures/`.
