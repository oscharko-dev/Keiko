# Decisions for adoption

These reference choices let design work continue. They grant no new product permission, feature visibility, delivery authority or release approval.

| Topic                                  | Working rule                                                                                                                                                                                                                                                                                                                                                                                                     | Owner decision still open                                                                                                                                                              |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Command and policy outcomes            | The [owner decision](../docs/owner-decisions.md#red-only-for-real-errors-2026-12-18) and [mapping](messages.html#mapping) settle the [Workbench table](coding-workbench.html#outcomes). Denial by policy is information. Approval waits are amber. A real failure is red. The previous table used amber for recoverable tool errors and red for governance stops. That distinction is historical only.           | Only product rollout timing remains open. Use the same mapping for transcript, history and details.                                                                                    |
| Narrow model chip                      | Approved Chat keeps one row and uses an icon with the full tooltip and accessible name when controls narrow. The [shared proposal](workspace.html#compose) wraps the final actions before truncating a visible label, preserving identification without hover.                                                                                                                                                   | Decide whether both windows adopt wrapping or share the compact icon. Retain the full tooltip and accessible name either way.                                                          |
| Release overlap                        | [1.6.0](https://github.com/oscharko-dev/Keiko/pull/4873) landed at `9dd31a0d2`. Its [speed gauge](../packages/keiko-ui/src/app/components/desktop/model-speed/ModelSpeedGauge.module.css) uses the [documented exception](../docs/owner-decisions.md#red-only-for-real-errors-2026-12-18) of red for slow and amber for moderate. The reference shows the same scale; the needle and text are the redundant cue. | None. A neutral gauge would need a new owner decision first.                                                                                                                           |
| Verification                           | Keep the reference suite a targeted command while only the design system is in scope. Audit snapshots describe a specific revision.                                                                                                                                                                                                                                                                              | Decide CI ownership at migration. Keep token publication and interaction tests blocking. Report new files separately as a review list before activating inventory checks in shared CI. |
| Destructive actions, diff and debugger | Confirm destructive scope with a neutral verb. A deleted line gets a minus and a quiet red fill, the named exception beside the speed gauge. A breakpoint uses a distinct shape. Red means an actual failure. Green confirms success and amber marks attention or a to-do. Brand and syntax tokens do not assign state.                                                                                          | Settled 2026-12-23: removed lines stay red as the product shows them; <code>--change-removed</code> follows. Do not edit pinned input values independently of their consumers.         |
| Workbench frame                        | Respect the [1.7 frame brief](https://github.com/oscharko-dev/Keiko/issues/4876). Keep the shared input geometry. Only expose turn-specific review, undo or queue actions when runtime data supports them.                                                                                                                                                                                                       | Reconcile the final frame page and slot order with the in-flight branch before migration.                                                                                              |
| Density                                | Comfortable is the default. Compact reduces row and control padding only. The reference selector changes the local example.                                                                                                                                                                                                                                                                                      | Decide whether to expose a persisted user preference. No storage or settings change is implied.                                                                                        |
| Retained features                      | Follow [the existing offer policy](../packages/keiko-ui/src/app/components/desktop/windows/interfaceOffer.ts). Historical examples do not enable anything. The ordinary Editor remains human-operated.                                                                                                                                                                                                           | The four feature families remain subject to [#4846](https://github.com/oscharko-dev/Keiko/issues/4846). No placeholder, shortcut or restoration exception.                             |
| Evidence and ownership                 | This work adds reference-only aliases without changing the product bindings or the nine pinned design inputs. [Migration](MIGRATION.md) assigns their adoption to the owning package.                                                                                                                                                                                                                            | Integration and evidence acceptance remain with the existing repository owners.                                                                                                        |

## Native semantics in the reference

- Use native checkboxes, radios, disclosure, progress, range and numeric elements for their semantics.
  The reference owns the marks, focus, track, value and spacing. Number edits keep the native
  keyboard, paste and range validation. Keiko draws the nudge buttons where the design calls for them.
- Use the reference calendar dialog for schedule selection. Keep the date input for direct editing,
  value conversion and validation. The platform may present a native date editor on mobile when the
  user chooses to edit the date directly. That editor belongs to the platform input method.
- Use a hidden file input behind the named Keiko button. File selection opens the system chooser
  because the browser owns the consent and filesystem boundary.
- Keep browser scroll behavior and platform preferences. A user can scroll a long value list
  with the keyboard. In forced colours use the system ink and highlight where the OS needs them.
- Keep the platform search clear action where it is available and paint it with the Lift close
  mark. If the reference has a named Clear control, use that one. The library search can also
  clear with Escape, including in browsers that omit the in-field pointer action.

## Keiko avatar library

Keep the [eight original assets](avatars.html) under descriptive names. The two submitted GIFs are identical. The green orca remains Keiko in product copy. The whiteboard and the desk follow the existing [empty surface contract](patterns.html#empty). The other poses are reference material. New placements need a surface-specific purpose and a review of the still image in both themes. Do not introduce a floating assistant or an animated presence indicator. The motion file is an opt-in design preview and stays out of application bundles and landing page demos.

## Public product site

The [landing page](../site/index.html) is a static export. It uses the project logo and working product examples. The owner chooses the hosting service, domain and production publication date. [Deployment instructions](../site/README.md) keep source files out of the web root.

Use npm for the corporate installation and upgrade example. Registry routing and outbound gateway policy are separate decisions. A proxy address alone did not authorise the CLI metadata request in the isolated check. The site makes no promise that an internal mirror supplies public release metadata. Keep the existing hostname policy intact.

### Documentation, blog and motion

Use [Documentation](../site/docs.html) for task instructions and the [blog](../site/blog.html) for worked examples, articles and video lessons. Publish reviewed HTML, first-party media, captions and transcripts through Git. Keep the teaching videos separate from the six live HTML product examples. The site stores just an explicit palette choice in the browser when available. It follows the system until the reader chooses a theme.

Use the workspace palette, local typography, Keiko logo and Lift glyphs in both themes. Keep the product examples readable at rest. Scroll connects a checked passage to a human instruction. The example makes no promise of automatic transfer. Omit pinning on short or narrow displays. Always leave the final passage and instruction readable with reduced motion.

Keep public examples aligned with [authority](../docs/adr/ADR-0129-product-wide-authority-and-autonomy-model.md), [the three modes](../docs/adr/ADR-0138-monotonic-product-wide-autonomy-semantics-and-code-task-terminology.md) and [the data boundary](../docs/trust/what-leaves-your-machine.md). State local storage and model processing separately. A count check alone cannot establish that the release owner approved.

### Website review and publication

The [website guide](WEBSITE.md) maps public surfaces to Keiko components. Keep the website independent of the installed product and the public export independent of review artifacts. The owner selects the hosting environment, cache policy and publication date. No hosting or analytics is enabled by this change.

Under reduced motion, show the result and explanatory text. For motion-enabled examples, offer a direct route to each step with an announcement, plus explicit pause and resume. The temporary review recordings only document playback. Tutorial recordings require editorial review, captions and a transcript before publication.

### Selecting a condition

In the release example the reader can choose between counting approvals and checking the release owner. This changes only the example instruction. The subsequent Workbench demonstration checks the number of approvals. Always state that coverage boundary.

### Website colour and type

Offer the two standard product themes on the public site. Keep the operating system’s forced colours available. The app’s optional high contrast palette stays in the app. Use the product font stacks and common colours in both themes. Mix the existing accent and ink for small editorial text so it remains legible over a tint. Require 7 to 1 text contrast on these pages, including demo stops and secondary labels. Visible control boundaries and focus indicators need 3 to 1 against their neighbours.

## MemoriaViva · proposed for 2.0

The [Memory study](memory.html) uses fictional records in a disposable browser session. Keep all product entry points hidden under [#4846](https://github.com/oscharko-dev/Keiko/issues/4846) until the rebuilt engine and release decision support them. The [existing consent rule](../docs/owner-decisions.md#memory-is-off-until-a-person-allows-it-2026-12-17) remains the minimum.

| Topic                   | Working design                                                                                                                                                                                                                                           | Owner decision before adoption                                                                                                                                                                                                                        |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Access                  | Organisation policy caps the allowed kinds and lifetime. Start off. Require personal consent and conversation permission. Paused allows existing authorised recall. Off stops both learning and recall.                                                  | Define management and export rights during a policy lock, retention expiry and loss of access. The example uses a fictional 180-day cap and withholds content during an access check.                                                                 |
| Scope                   | Each list, search, selection and export belongs to one named space. The permanent wipe names all spaces and includes hidden search results.                                                                                                              | Decide how to distinguish private project notes from any future shared records. This proposal provides private scopes only.                                                                                                                           |
| Source and history      | Keep the exact quote distinct from the current wording. Record manual edits separately from the original source. Suppress stale values in retrieval, current search results and answer markers.                                                          | Decide which earlier versions can be retained, and for how long. Remove history and quotes with the memory. Redact revoked sources across all readers.                                                                                                |
| Forget and wrong        | Both remove the entry from use and prevent automatic relearning. Wrong records a correction signal. The last reversible change has a ten-second Undo window that pauses on hover or focus and can be kept open. A confirmed all-space wipe is permanent. | Define a content-free suppression mechanism and cancellation of in-flight reads and learning. Gate the no-relearning promise on durable confirmation, including after a wipe or restore. Determine the allowed recovery window before final deletion. |
| Conversation privacy    | The same chip in Chat and Coding Workbench stops learning from this conversation, including pending work. Existing saved memories remain manageable. A marker points only to an authorised, unchanged source that actually influenced that answer.       | Define the scope of consent across restored sessions and how to handle already running learning passes. Restoring consent must never import excluded turns retrospectively.                                                                           |
| Export and Activity Log | JSON contains current statements and minimal provenance for one space. Activity shows time, operation, outcome and count. Limit export to a deliberate local download.                                                                                   | Confirm the export schema and retention of content-free events. The activity examples illustrate required outcomes and introduce no runtime operation names.                                                                                          |

### Rendered examples

These are 2× lossless WebP captures from Chromium of the interactive study with synthetic content. The open history separates the current statement from its previous value and the original quotation.

| View                                        | Light                                                   | Dark                                                  |
| ------------------------------------------- | ------------------------------------------------------- | ----------------------------------------------------- |
| Saved memories and history                  | [Light list](examples/mem-view-light.webp)              | [Dark list](examples/mem-view-dark.webp)              |
| Use and learning controls in both composers | [Light composers](examples/mem-conversation-light.webp) | [Dark composers](examples/mem-conversation-dark.webp) |
| Narrow layout at 320 CSS pixels             | [Light mobile](examples/mem-mobile-light.webp)          | [Dark mobile](examples/mem-mobile-dark.webp)          |

#### Sampled contrast

All six captures above pass the [reference thresholds](accessibility.html#contrast) at the sampled
positions. The check covered the saved list, expanded history, search field and both composers.
It used solid pixels from the decoded WebPs, excluding antialiased edges. Compare the unrounded
sRGB luminance ratios against 4.5:1 for regular text and 3:1 for controls and meaningful graphics.

| Sample                                    | Light                           | Dark                            |
| ----------------------------------------- | ------------------------------- | ------------------------------- |
| Search placeholder against the input      | `#484f4b` on `#eaeeec` · 7.19:1 | `#a9abaa` on `#0b0d0c` · 8.44:1 |
| Composer placeholder against the card     | `#484f4b` on `#ffffff` · 8.42:1 | `#a9abaa` on `#1d1f1d` · 7.18:1 |
| Source and date inside the expanded entry | `#484f4b` on `#f0f3f1` · 7.53:1 | `#a9abaa` on `#242624` · 6.60:1 |
| Checkbox outline against its fill         | `#767676` on `#ffffff` · 4.54:1 | `#858585` on `#3b3b3b` · 3.04:1 |
| Learning status glyph against its panel   | `#247631` on `#f0f3f1` · 5.07:1 | `#71c178` on `#242624` · 6.97:1 |

The dark checkbox has the smallest margin. Recheck its border and fill together after a theme
or capture change. The learning state also appears in words beside the check mark.
