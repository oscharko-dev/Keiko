# Deliverable 2 — Light Mode Deviation Register

Parent Epic: [#1290](https://github.com/oscharko-dev/Keiko/issues/1290). Issue: [#1291](https://github.com/oscharko-dev/Keiko/issues/1291).
Companion: [README.md](README.md) · [fidelity-matrix.md](fidelity-matrix.md) · [token-component-reuse-map.md](token-component-reuse-map.md).

Every known Light Mode mismatch is enumerated here with exact `path:line` evidence, a reproduction path, and a
classification of **blocking** / **required** / **approved deviation** (acceptance criterion B). Target file:
[packages/keiko-ui/src/app/globals.css](../../packages/keiko-ui/src/app/globals.css) (22,658 lines).

## Architecture (sound) and the defect pattern

Light Mode uses a **token-override model**: `:root` (lines 19–80) holds the dark token set; `[data-theme="light"]`
(lines 582–622) re-declares the **same** custom-property names with light values, including light-tuned shadow
tokens (`--shadow-card`/`--shadow-pop` use `rgba(20,30,25,…)` ink instead of black at lines 620–621) and
AA-darkened text/status tones carrying inline WCAG-ratio comments (lines 594–618). The editor tier mirrors the
pattern (dark lines 656–724, light 725–751). This is mature and correct — the design-system rates Light Mode 5/5.

The **defect** is the one-off override layer the epic forbids: **49 component-scoped `[data-theme="light"] .selector`
rules** patch individual components that hardcoded dark-biased literals (raw `rgba(0,0,0,…)` shadows,
`oklch(1 0 0/…)` white insets) instead of routing through tokens. Where a component has the same raw-shadow
defect but was **never** given a patch, it leaks a dark shadow into Light Mode. The canonical example was `.ws-fab`
(retired with the window launcher on 2026-11-30): a code comment in `globals.css` ("C415 — `.ws-fab` keeps a hardcoded 50%-black drop shadow in light theme")
documents that the fix for a raw `rgba(0,0,0,0.55)` shadow was a per-component light override rather than tokenising
the shadow. The correct fix is to route every shadow/overlay through a token (`--shadow-card`/`--shadow-pop` or a
new `--overlay-scrim`/`--shadow-*`) so light values flow automatically. This work is owned by
[#1292](https://github.com/oscharko-dev/Keiko/issues/1292) (token foundations) and
[#1293](https://github.com/oscharko-dev/Keiko/issues/1293)/[#1295](https://github.com/oscharko-dev/Keiko/issues/1295) (surface migration).

> **#1293 disposition (shipped).** The #1293 shell/chrome migration is a value-preserving consumer migration
> (no Light-Mode visual change — proven by the 840-probe, 0-diff computed-value harness in
> [evidence/1293](evidence/1293/)). It therefore **kept all eight `[data-theme="light"]` shell overrides
> verbatim** — they are genuine per-mode WCAG corrections (rows A7, B "Link/focus/control ink", "Status-badge
> ink flips", "Connection-edge colours"), approved deviations that ADR-0049 gate 4 forbids removing. The three
> shell `required` Light shadow rows below — **A2 `.hd-tool-cta`, A3 `.ws-zoom`, A7 `.ws-fab` (C415)** — are a
> Light-Mode _visual change_ (tokenising a dark-biased shadow so Light adapts) and remain owned by **#1295**
> ("resolve the Light Mode `required` rows by tokenising shadows/scrims"), not #1293.

> **#1294 disposition (shipped).** The #1294 reusable-control / component-primitive migration is the same
> value-preserving consumer migration applied to the reusable controls and the modal/dialog chrome (no Light-Mode
> visual change — proven by the 1106-probe, 0-diff computed-value harness across 7 modes in
> [evidence/1294](evidence/1294/)). It routed 363 control rules / ~550 declarations from raw primitives to the
> Tier-3/4 semantic/component tokens (`--button-*`, `--input-*`, `--text-*`, `--surface-*`, `--border-*`,
> `--feedback-*`, `--card-*`, `--popover-*`, `--combobox-*`, `--focus-ring`), so **zero `[data-theme="light"]`
> rows changed** — Table A and Table B below are unchanged. The migration **kept all approved
> `[data-theme="light"]` deviations verbatim** (Table B "Status-badge ink flips", "Link/focus/control ink",
> e.g. `.modesw-av`, `.cmp-budget-badge-low`, the blanket Light focus-ring rule — ADR-0049 gate 4 forbids
> removing them), kept the accent-family brand primitives and the no-token raw literals (`#fff`, `oklch` amber
> inks, green Light scrims, disabled opacities `0.45 / 0.55 / 0.6`) as documented non-migrations, and left the
> `required` Light shadow/scrim rows — **A1 `.ksel-menu`, A4 `.cmp-model-menu`, A5 `.qi-source-kind-option`,
> A7 `.ws-fab` (C415)** and the Table B overlay-scrim group (`.dlg-overlay`, `.cmdk-overlay`,
> `.mc-dialog-backdrop`, `.wf-dialog-overlay`, `.gw-setup-backdrop`) — owned by **#1295** (shadow/scrim
> tokenisation is a Light visual change, out of scope for this no-visual-change migration). Out-of-scope
> follow-ups noted by the migration: the duplicate `[data-theme="light"] .mc-dialog-backdrop` (lines 15242 and
> 15791, dead duplicate) and a shared `--dialog-scrim` token _definition_ both belong to #1295.

> **#1295 disposition (shipped).** The #1295 high-traffic product-surface migration resolves the Light Mode
> `required` shadow/scrim rows via a new mode-aware primitive `--shadow-ink-rgb` (dark: 0 0 0; light: 20 30 25)
> routed through Table A rows A1 / A2 / A4 / A5 / A6 — proven byte-identical in dark and intentionally adapted
> to warm light ink by the 2324-probe, 0-diff computed-value harness across 7 modes in
> [evidence/1295](evidence/1295/). Centralised the overlay-scrim group via a light redefinition of
> `--overlay-scrim` (routed `.mc-dialog-backdrop` and deduped its duplicate); kept `.dlg-overlay`,
> `.wf-dialog-overlay`, `.cmdk-overlay`, and `.gw-setup-backdrop` as documented deviations (their dark bases
> differ from the token so the centralisation would alter their Light appearance — not a regression, a rationale
> for deferral). Migrated the product-content surface classes (chat-, chatw-, grounded-, wf-, qi-\*, mc-/memoria-,
> rel-/rb-, lk-/lkd-/connector-, figma-, fpv-/hl-) from raw neutral primitives to Tier-3 semantic tokens
> (~330 rules / ~466+30 declarations, Category A/B value-preserving, Category C is the shadow-ink and scrim
> adaptation). See also the deferrals: #1296 (AI/agent patterns), #1297 (data-grid/lists),
> #1298 (systematic spacing/typography/density/breakpoint), #1300 (deeper Monaco editor visual-regression).

## Classification scheme

- **blocking** — breaks mode-correctness or token governance for an interactive/overlay surface; must be fixed
  before the epic can claim Light Mode fidelity.
- **required** — a real Light Mode mismatch or a forbidden one-off override that must be migrated to a token.
- **approved deviation** — a legitimate, intentional per-mode token correction (WCAG ink flip, editor syntax
  palette, accent-text-on-white) that is correct today; it should be migrated to the semantic/component token
  layer opportunistically but is not a defect.

## Reproduction harness

Theme is published on `<html data-theme>` by [hooks/useTheme.ts](../../packages/keiko-ui/src/app/components/desktop/hooks/useTheme.ts)
(storage key **`keiko.theme`**, default `dark`) and bootstrapped pre-paint in `app/layout.tsx:40`. To reproduce any
row: set `localStorage["keiko.theme"] = "light"` and reload (the bootstrap applies `data-theme=light` before first
paint), **or** toggle the sun/moon control in the left rail (`LeftRail.tsx:151-163`), **or** in devtools run
`document.documentElement.dataset.theme = "light"`. Then navigate to the named surface. (Note: the design-system
reference pages use a different key, `keiko-ds-theme`; the product key is `keiko.theme`.)

## Table A — visible Light Mode defects (hardcoded dark-biased values)

These components hardcode a dark-biased shadow/inset/glow and have **no** correct light treatment.

| #   | Surface                                                          | Location                               | Defect                                                                                                                                                                                                                    | Class                                                     | Reproduction                                                                                                                                     |
| --- | ---------------------------------------------------------------- | -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| A1  | Select/tooltip popover `.ksel-menu`                              | `globals.css:685-696`                  | shadow now `rgb(var(--shadow-ink-rgb) / 0.85)` (mode-aware ink) — resolved. Residual `color-mix(--popover-surface 98%, black)` bg tint (line 691) is a tracked approved deviation                                         | resolved required (residual bg tint = approved deviation) | theme=light; open any KeikoSelect dropdown (model picker, source-kind selectors)                                                                 |
| A2  | Header tool CTA `.hd-tool-cta`                                   | `globals.css:1842-1860`                | shadow now `rgb(var(--shadow-ink-rgb) / 0.75)` (mode-aware) — resolved. Retains the white inset bevel `oklch(1 0 0/0.04)` (approved deviation, invisible-but-inert in light)                                              | resolved required                                         | theme=light; header tool CTA in top bar                                                                                                          |
| A3  | Workspace zoom control `.ws-zoom`                                | `globals.css:2236-2252`                | shadow now `rgb(var(--shadow-ink-rgb) / 0.9)` (mode-aware) — resolved. Retains white inset bevel (approved deviation)                                                                                                     | resolved required                                         | theme=light; workspace zoom % control                                                                                                            |
| A4  | Composer model menu `.cmp-model-menu`                            | `globals.css:3459-3463`                | shadow now `rgb(var(--shadow-ink-rgb) / 0.8)` (mode-aware) — resolved                                                                                                                                                     | resolved required                                         | theme=light; open model selector in chat composer                                                                                                |
| A5  | QI source-kind tooltip `.qi-source-kind-option[data-tip]::after` | `globals.css:17381-17405`              | shadow now `rgb(var(--shadow-ink-rgb) / 0.85)` (mode-aware) — resolved. Residual `color-mix(--popover-surface 96%, black)` bg tint (line 17393) is a tracked approved deviation                                           | resolved required (residual bg tint = approved deviation) | theme=light; hover a QI source-kind option with a tooltip                                                                                        |
| A6  | Chat brand logo `.chat-msg-brand img`                            | `globals.css:9578-9600`                | `drop-shadow(… rgb(var(--shadow-ink-rgb) / 0.72))` (static + keyframes) now mode-aware — resolved                                                                                                                         | resolved required                                         | theme=light; open a chat thread; brand avatar (animated when `data-pulsing=true`)                                                                |
| A7  | Workspace FAB base `.ws-fab`                                     | `globals.css:7411-7427`                | base shadow now `rgb(var(--shadow-ink-rgb) / 0.55)` (mode-aware) — resolved. The C415 `[data-theme="light"] .ws-fab` override (line 22233) is retained as an intentional per-mode density correction (approved deviation) | resolved required (light override = approved deviation)   | theme=light; inspect both `.ws-fab` rules in devtools                                                                                            |
| A8  | Generation-pref slider thumb `.gpref-slider` thumb               | `globals.css:6258-6269`                | `box-shadow … rgba(0,0,0,0.35)` on `::-webkit/::-moz` thumbs; mild over-darkening, low impact                                                                                                                             | approved deviation                                        | theme=light; open generation preferences slider                                                                                                  |
| A9  | Window frame inset highlight `.win` frame                        | `globals.css:1583-1600`                | inset `oklch(1 0 0/0.025)` top-bevel assumes dark surface; invisible (dead style) in light                                                                                                                                | approved deviation                                        | theme=light; inspect a workspace window frame top edge                                                                                           |
| A10 | Workflow log wells + Figma image preview                         | `globals.css` (`color-mix` well group) | `color-mix()` over `--bg`/`--card` (88-92%) darkened with black is theme-blind → flat light-gray well in light                                                                                                            | approved deviation                                        | theme=light; open a workflow run log well / Figma image window                                                                                   |
| A11 | Strong danger fill `color-mix(--danger 75%, black)`              | `globals.css:10980-10981`              | black-mix darken on `--danger`; stays legible (dark on light); direction happens to be correct                                                                                                                            | approved deviation                                        | theme=light; trigger strong/active danger button state                                                                                           |
| A12 | Product chrome — forced-colors / Windows HCM                     | `globals.css:1321-1337`                | originally **zero** product `@media (forced-colors: active)` blocks; #1292 added the product forced-colors block and #1293 proves shell/chrome parity in forced-colors mode                                               | resolved required                                         | enable OS forced-colors (Windows HC or devtools Rendering → forced-colors: active); product chrome uses system colours for focus and frame edges |

## Table B — the one-off `[data-theme="light"]` override layer (49 component-scoped rules)

The full enumeration of every component-scoped `[data-theme="light"] .selector` rule, classified. (The **five**
token/architecture `[data-theme="light"]` blocks at lines **582**, **637**, **725**, **774**, and **814** are the
legitimate per-mode token redefinition, not a deviation — 637 and 774 sit inside `@media (prefers-contrast: more)`
and 814 is `[data-hc="more"][data-theme="light"]`; lines 13782 and 14503 are comments, not rules.)

| Group                         | Selectors (line)                                                                                                                                                                                                                                                                                                                                             | Purpose                                                                                      | Class                                                                                                                        |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Overlay scrims                | `.dlg-overlay` (832), `.wf-dialog-overlay` (13085), `.cmdk-overlay` (13357), `.gw-setup-backdrop` (13360), `.mc-dialog-backdrop` (14507 **and** 15056 — duplicated)                                                                                                                                                                                          | Per-component light scrim re-stated by value; should be one `--overlay-scrim` token          | **required** (tokenise; dedupe the duplicate)                                                                                |
| FAB / primary shadow          | `.ws-fab` (1381 and 22233), `.dlg-primary` (1382), `.cmp-send[data-on]` (1383)                                                                                                                                                                                                                                                                               | C415 shadow/fill patches that paper over hardcoded dark shadows                              | **required** (route through `--shadow-*`)                                                                                    |
| Editor syntax palette (light) | `.fpv-code` (4167), `.fpv-src` (4170), `.hl-key` (4173), `.hl-str` (4176), `.hl-num`/`.hl-lit` (4182–4183), `.hl-fn`/`.hl-key2` (4186–4187), `.hl-type` (4190), `.hl-punct` (4193), `.fpv-num`/`.ed-num`/`.hl-com` (13503–13505)                                                                                                                             | Documented light syntax palette for the FilePreview highlighter                              | approved deviation (migrate to `--ed-syn-*` tokens — see [token-component-reuse-map.md](token-component-reuse-map.md) D-row) |
| Status-badge ink flips        | `.qi-badge-succeeded`/`-running`/`-cancelled` (841–843), `.qi-cand-risk` (11358), `.run-summary-card-status[succeeded/completed]` (13284–13285), `.mc-badge-proposed` (13581), `.cmp-budget-badge-low` (13784), `.lk-badge[indexing]` (15042)                                                                                                                | WCAG ink-inverse / darkened-tone corrections so badge text clears contrast on light tints    | approved deviation (legitimate; fold into `--feedback-*` semantic tokens)                                                    |
| Link + focus + control ink    | `.sm-link` (9760), `.sm-link:hover` (9763), `.sm-link:focus-visible` (9766), `:focus-visible` (13454), `.rv-truncated a:focus-visible` (13458), `.win-close:hover` (13493), `.arun-btn.danger:hover` (13497), `.modesw-av`/`.ft-you` (13718–13719), `.qi-btn-approve` (15395), `.qi-btn-reject` (15399), `.install-banner-btn-dismiss`/`-desc` (10381–10382) | Accent-text / danger-ink / focus-ring corrections for ≥4.5:1 (text) or ≥3:1 (focus) on white | approved deviation (legitimate WCAG corrections; fold into `--text-accent`/`--feedback-*`/`--focus-ring`)                    |
| Connection-edge colours       | `.conn-path` (15735), `.conn-dot`/`.conn-particle` (15738–15739), `.win-port` (15742)                                                                                                                                                                                                                                                                        | Accent-text edge colour so connectors clear 3:1 on white (WCAG 1.4.11 non-text)              | approved deviation (legitimate; fold into `--ai-source-*`/semantic accent tokens)                                            |

Count: 5 token/architecture blocks (582, 637, 725, 774, 814) + 49 component-scoped override selectors + 2 comment
false-positives = 56 `[data-theme="light"]` occurrences. Of the 49 overrides, **10 are `required`** (overlay scrim
group = 6, FAB/primary shadow group = 4) and **39 are approved deviations** (legitimate per-mode corrections to
migrate into the semantic/component token tier).

## Related blocking item (token governance, affects overlay mode-correctness)

`z-index` has **no token scale**: 38 raw values with collisions at 9000/9999/10000/99999 across portalled
dialogs, command palette, overlays, and the install banner (`globals.css:313,473,…,14723`). This is classified
**blocking** in the [token-component-reuse-map.md](token-component-reuse-map.md) systemic-gaps table; it affects
the stacking correctness of the same overlay surfaces listed in Table B and must be resolved by a named layer
scale under #1292.

## Acceptance criterion B — coverage statement

Every known Light Mode mismatch is classified: Table A (12 visible defects: 8 required at audit time — the
forced-colors gap (A12) plus the seven hardcoded-dark-shadow rows A1–A7 are now **resolved**, since #1295 routed
every one of those shadows through the mode-aware `rgb(var(--shadow-ink-rgb) / α)` primitive so Light adapts
automatically; the only residuals are the two approved `color-mix(…, black)` popover-surface tints on `.ksel-menu`
(A1) and the QI tooltip (A5), tracked as approved deviations — and 4 approved deviations) and Table B (all 49
component-scoped `[data-theme="light"]` overrides: 10 required, 39 approved deviations), plus the related blocking
`z-index` governance item. No `[data-theme="light"]` rule and no hardcoded-dark-shadow surface is left
unclassified. Reproduction steps are provided for every row in Table A; Table B rows reproduce via the same
theme-toggle harness and the cited selector.

**2026-11-30:** the workspace zoom control (A3, `.ws-zoom`) moved into the header, where it uses
the header tool buttons, and the workspace FAB (A7, `.ws-fab`, including its C415 light override)
was removed together with the window-launcher palette (owner decision, see
[`../owner-decisions.md`](../owner-decisions.md)). Their rows remain as history; no `.ws-zoom` or
`.ws-fab` rule is left in `globals.css`.
