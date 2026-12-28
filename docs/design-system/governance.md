# Design System governance — ownership, status, and the rules for change

Issue [#1299](https://github.com/oscharko-dev/Keiko/issues/1299) · Epic [#1290](https://github.com/oscharko-dev/Keiko/issues/1290) · Design System 0.4.0.

Reference: `design-system/governance.html` (the binding governance scaffold and visual-regression ground
truth). This document keeps the Design System accurate after the epic closes: it gives every component a
status, a named owner, and a single rule for changing it. A system stays trustworthy only when each part can
be located on the register, traced to the child PR that shipped it, and changed through a contribution path
that resolves to reviewed tokens and carries its own evidence. Governance is the scaffold that holds those
three facts — status, owner, change rule — in one place so the system does not drift back into one-off values
and unreviewed Light Mode patches.

## Design System 0.4.0 baseline

Design System 0.4.0 — shipped by [PR #1398](https://github.com/oscharko-dev/Keiko/pull/1398) — is the current
implementation baseline. Product implementation consumes the Tier-2/3/4 tokens layered onto
`packages/keiko-ui/src/app/globals.css` by [#1292](https://github.com/oscharko-dev/Keiko/issues/1292); it
never wires components directly to raw Tier-1 primitives. Every component family in the register below was
migrated onto those semantic/component tokens by its child issue, and the
[token-component-reuse-map.md](token-component-reuse-map.md) records the per-asset reuse decisions that keep a
single theme engine and a single token source.

**One stale label, reconciled.** The governance reference (`design-system/governance.html`) carries a single
internal inconsistency: its changelog prose for v0.4.0 says "Data-viz foundation in draft", while the same
page's component register lists **Data Visualisation = Ready (v0.4)**. The register is correct.
[#1297](https://github.com/oscharko-dev/Keiko/issues/1297) shipped the data-display foundation — the
`.c-table*` data grid **and** the `.viz*` data-visualisation layer — as **Ready**, ported verbatim into
`globals.css` and adopted by live surfaces (see [data-display-migration.md](data-display-migration.md)).

Resolution: **the register is authoritative for current status.** The "draft" changelog line predates the
data-viz Ready promotion and is superseded by it. The merged reference HTML is **not** edited to repair the
prose — it is the visual-regression ground truth under [ADR-0049](../adr/ADR-0049-design-system-fidelity-gates.md),
so changing it would invalidate the pixel baseline. The reconciliation is recorded here instead: where the
changelog prose and the register disagree, the register wins, and Data Visualisation is Ready as of v0.4.

## Component register

Every component carries a status and an owning area. **Ready** ships and is safe to depend on; **Deprecated**
has a named replacement and a migration path; **Draft** means in-progress and not yet safe to depend on. The
register maps each row to the epic child that shipped it and to its Keiko Product Delivery board state.
Implementation status is distinct from documentation-spine coverage: the shipped #1292-#1298 families remain
Ready because their migrations landed and were accepted, while [component-template.md](component-template.md)
records whether each family has full, partial, or worked-example coverage against the ten-section spine.

| Component                       | Status     | Owner     | Since                            | Shipped by          | Board status        |
| ------------------------------- | ---------- | --------- | -------------------------------- | ------------------- | ------------------- |
| Button / Field / Toggle / Tabs  | Ready      | @core-ui  | v0.1                             | #1293/#1294         | Done                |
| Messages & Feedback             | Ready      | @core-ui  | v0.2                             | #1294               | Done                |
| Table & Data Grid               | Ready      | @data-ui  | v0.4                             | #1297               | Done                |
| Inputs & Forms (extended)       | Ready      | @core-ui  | v0.4                             | #1298               | Done                |
| Navigation set                  | Ready      | @core-ui  | v0.4                             | #1298               | Done                |
| AI & Agent surfaces             | Ready      | @agent-ux | v0.4                             | #1296               | Done                |
| Data Visualisation              | Ready      | @data-ui  | v0.4                             | #1297               | Done                |
| Update experience window repair | Draft      | @core-ui  | Existing surface; current repair | #1696; repair #3405 | In Progress (#3405) |
| Coding Workbench                | Draft      | @agent-ux | v0.2.12 candidate                | #1990-#1994         | In Progress         |
| Legacy 2-way theme toggle       | Deprecated | @core-ui  | migration target: theme-control  | replaced            | Done                |

**Draft** applies to the in-progress rows above; it does not invalidate the previously accepted shipped
families. The updater's #1696 issue closed on 2026-06-30. Its current Draft row tracks #3405's repair
and fresh production-BFF/fidelity evidence, not an unmerged #1696 delivery. Register status labels
must agree with the **Keiko Product Delivery** board: a
component shown Ready here must not sit in a board state that contradicts shipped delivery, and vice versa.
This is a Stop Condition — status labels must not conflict with delivery-board states. When the two disagree,
reconcile before treating either as authoritative (the data-viz reconciliation above is the worked example).

## Component styling register

The product has a global token source and several component-scoped styling conventions. This
register records the shipped conventions and their migration status; it is separate from the
component maturity register above.

For new components, the canonical convention is a CSS Module with local class names prefixed with
`cmp` (for example, `.cmpPanel` or `.cmpAction`). New component styles must consume the existing
design tokens and must not add rules to `globals.css`, which remains protected by the #1300 visual
proof gate.

The remaining entries are documented compatibility exceptions, not alternative defaults for new
components. Their number is shrink-only: do not add a new surface using an exception, and migrate
an existing surface opportunistically when a feature change already makes the work local and safe.
The complete, machine-readable **CSS Module** exception inventory lives in
[`styling-exceptions.json`](styling-exceptions.json). Its UI test fails for an unregistered
exception, a stale entry, or an increase above the committed inventory size; the same test pins
the separately documented native-control baseline. This makes the exception budget a ratchet
rather than a review convention.

| Surface / source                      | Convention                                                                                                               | Status                                           | Evidence                                                      | Migration expectation                                                                                                                                                                                   |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------ | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `WorkspaceTrust.module.css`           | CSS Module with `cmp`-prefixed local classes                                                                             | Canonical                                        | Existing shipped surface; retrospectively registered in #3124 | Use as the pattern for new component styles.                                                                                                                                                            |
| `WorkspaceSelection.module.css`       | CSS Module with unprefixed local classes                                                                                 | Legacy exception (shrink-only)                   | Workspace-selection overlay, #2150                            | Keep the overlap-safe overlay isolated; rename its local classes to `cmp*` when that surface is next changed.                                                                                           |
| `CodingWorkbenchWindow.module.css`    | CSS Module with unprefixed local classes and a narrowly scoped `:global(.window):has(.shell)` host selector              | Legacy exception (shrink-only)                   | Coding Workbench, #1990-#1994                                 | The host selector is coupled to the desktop window contract; do not extend it or introduce a new global host coupling. Rename local classes to `cmp*` when the workbench is next substantially changed. |
| `connectors.module.css`               | Scoped selector using `.scope` with `:global()`                                                                          | Legacy exception (shrink-only)                   | Connector styling boundary, #2245                             | Use only to bridge an existing external or global class contract; new component rules stay local to a `cmp`-prefixed module.                                                                            |
| `git-client-styles.ts`                | Inline `CSSProperties` objects of the window's shell and a few shared by the dialogs; the rest is `GitClient.module.css` | Legacy exception (shrink-only)                   | Git client shell, #1574 and #1575; window moved in #4967      | Keep inline styles only for values that are genuinely runtime-dynamic; move static presentation to a `cmp`-prefixed CSS Module when modifying the surface.                                              |
| `globals.css` native-control baseline | Global `button` reset and pointer-modality focus suppression                                                             | Foundation compatibility exception (shrink-only) | WCAG focus-modality contract, #627                            | Do not add bare native-element styling; component styles stay scoped and use `cmp*` classes. The existing baseline may only be narrowed after all consumers are migrated.                               |

The register does not authorize a second token system, a parallel theme engine, or product-specific
global selectors. If a proposed component cannot follow the canonical convention, document the
constraint in the relevant component record before adding a new exception.

## Per-component documentation template

The canonical ten-section template — Overview, When (not) to use, Anatomy, Variants & sizes, States,
Accessibility, Tokens, Do / Don't, Status & owner, Changelog — lives in
[component-template.md](component-template.md). For new component promotions after #1299, a component's register
status cannot move to **Ready** until the full template is shipped for it, with the **States** section proven
across the colour / contrast / motion evidence set and the **Accessibility** section completed (roles, focus
order, keyboard, contrast). Existing shipped families that have only migration-note coverage remain
implementation Ready, but their documentation coverage must be labelled as partial until a spine-complete page
exists.

## Contribution rules

A change enters the system through three rules, each enforced by a real gate in this repository:

1. **Resolve to existing tokens.** A change that needs a new colour, hue, or one-off value is a **token
   proposal first**, not a component change. Enforcement: the scope-wide drift guards in
   `packages/keiko-ui/src/app/globals.css.test.ts` parse every in-scope rule and fail when a migrated surface
   carries a raw, unreviewed value instead of a `--*` token. The same gate scans every CSS Module and
   production TSX component: a custom-property reference must resolve to a token declared in `globals.css`
   or provide an explicit safe fallback. New literals and phantom token names cannot land silently.
2. **Ship the full template before future Ready promotions.** States and accessibility are included; a new or
   promoted component cannot move to Ready until the [component-template.md](component-template.md) spine is
   complete (see above). Existing Ready families with partial migration-note coverage must stay labelled as
   partial documentation coverage until a spine-complete page exists. Enforcement: the per-component pins in
   `globals.css.test.ts`, the `*.a11y.test.tsx` (jest-axe) suites, and PR review gate the States and
   Accessibility sections.
3. **An owner reviews; the changelog is part of the change.** The area owner named in the register reviews the
   contribution, and the changelog entry ships with it, not as an afterthought. Enforcement: PR review plus
   this governance document plus the formal acceptance contract in
   [ADR-0050](../adr/ADR-0050-component-state-and-governance-contract.md).

## Deprecation rules

A component leaves the system through three rules:

1. **Mark Deprecated with a named replacement and the version it lands in.** The register row must name the
   successor (the Legacy 2-way theme toggle names `theme-control`).
2. **Keep it working for one minor cycle.** Emit nothing breaking while consumers migrate — the deprecated
   component continues to render and behave as before for at least one minor version.
3. **Remove only after zero internal consumers.** Deletion is allowed only once the component's migration note
   shows no internal consumers remain.

## Migration and variance-note expectations

Every future component PR carries a **migration note** that classifies each change as one of two kinds:

- **value-preserving** — no resolved colour changes in any mode. This is proved the same way the shipped
  children proved it: an equivalence harness captures `getComputedStyle` across the mode matrix and reports
  **0 differences** (the established harnesses live under the evidence directories, e.g.
  [`evidence/1297/`](evidence/1297/README.md) and [`evidence/1298/`](evidence/1298/README.md)).
- **deliberate appearance change / DS 0.4.0 alignment** — an intentional visual change, named as such, with
  its rationale (for example `.pe-scorecards` adopting the full `.c-table` component in
  [data-display-migration.md](data-display-migration.md)).

Light Mode mismatches must be resolved **through tokens**, never through new one-off `[data-theme="light"]`
overrides — the one-off override layer is the defect the epic forbids. The
[light-mode-deviation-register.md](light-mode-deviation-register.md) is the Light Mode sign-off list: every
mismatch is classified **blocking** / **required** / **approved deviation** with a reproduction path, and a
new component must not add a row to it without that classification and sign-off. This is how governance
prevents both unreviewed raw visual values and Light Mode regressions from re-entering the system.

## Evidence requirements

Acceptance is a hierarchy, and the top of it is the running UI:

- **Primary acceptance** is autonomous **App Browser or Playwright visual inspection of the running UI**
  across Dark, Light, and High-Contrast (plus reduced-motion and compact/responsive where relevant). The
  7-mode screenshot set (`01-dark` … `07-reduced-motion`) under `docs/design-system/evidence/<issue>/` is the
  canonical capture — see [`evidence/1296/`](evidence/1296/README.md), [`evidence/1297/`](evidence/1297/README.md),
  and [`evidence/1298/`](evidence/1298/README.md).
- **Supporting evidence** is the automated token / contrast / pixel checks: the `globals.css.test.ts` drift
  gates, the axe / jest-axe a11y suites, and the equivalence harnesses. These confirm token discipline and
  guard against regression, but they are **not a substitute** for UI acceptance.

Future agents **must inspect the running UI visually** — Dark, Light, and High-Contrast — before closing any
pixel-fidelity work. A green test suite alone does not close a fidelity task.

## How governance connects to implementation and review

Each register row points to a real artifact triple: its implementing child PR, its evidence directory under
`docs/design-system/evidence/<issue>/`, and its `Issue #<n>` describe block in
`packages/keiko-ui/src/app/globals.css.test.ts`. The contribution and deprecation rules above gate real PRs —
a contribution that bypasses the token drift guard or the a11y suite does not merge — and
[ADR-0050](../adr/ADR-0050-component-state-and-governance-contract.md) is the formal acceptance contract that
binds the register, the template, and the evidence hierarchy together. Governance here is connected to actual
implementation and review evidence at every row; it is never process for its own sake (a Stop Condition).

## See also

[state-matrix.md](state-matrix.md) · [component-template.md](component-template.md) ·
[editor-governance.md](editor-governance.md) · [update-experience.md](update-experience.md) ·
[visual-qa-matrix.md](visual-qa-matrix.md) ·
[ADR-0050](../adr/ADR-0050-component-state-and-governance-contract.md).
