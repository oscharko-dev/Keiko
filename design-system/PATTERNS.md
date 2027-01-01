# Building a Keiko surface

Start from the [surface guide](guide.html) and the [state matrix](controls.html#matrix). Every control inherits the interaction, disabled, loading, error and recovery rules there. A passive cell, badge, icon or paragraph has no independent hover, disabled or focus state. Apply the rules to its owning interactive control. The [token reference](tokens.html) lists each role and its constraints. Never import the reference site into the app.

## Interaction contracts

| Component and reference                                          | Use                                                                                                                                                     | Avoid                                                                                | Keyboard and access                                                                                                                                                       |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Button and icon button](components.html#buttons)                | One clear verb and object. Keep the hit box stable through progress.                                                                                    | A destructive default, red Close or icon-only primary decision.                      | Space and Enter activate. Name the action, keep focus, guard re-entry and expose progress next to it.                                                                     |
| [Toggle, checkbox and radio](inputs.html)                        | Switch an immediate setting, check independent options or select one radio in a group.                                                                  | Changing the label with state or applying a risky change on focus.                   | Native controls, fieldset and legend. Space toggles. Arrows move radio selection. Show a mark and text.                                                                   |
| [Text, number, slider and date](inputs.html)                     | Label above, help then correction below, units and range before submission.                                                                             | Placeholder-only names, wheel surprises and red usage errors.                        | Use described-by and invalid state. Allow typed values and paste. Keep the step controls named and bounded.                                                               |
| [Combobox and tag picker](inputs.html)                           | Reuse the existing select unless searching or multi-selecting. Keep search text distinct from selection.                                                | Implicit selection during loading or on pointer hover.                               | Arrows explore, Enter commits, Escape cancels. Identify the active option and restored value. Announce removed tags.                                                      |
| [File chooser](guide.html#composer)                              | Present browse, paste and drop through one item list with independent outcomes.                                                                         | Drop-only activation and silent omissions.                                           | Keyboard browse, named remove actions and a polite item count.                                                                                                            |
| [Tabs, breadcrumb and pagination](nav-components.html)           | Tabs replace a view. Links navigate to another location. Pagination preserves the sort and filter.                                                      | Using tabs as command buttons or announcing hidden panels.                           | One active tab in Tab order. Arrows, Home and End move focus. Activate costly tabs explicitly. Name current ancestors and page.                                           |
| [Menus, popovers and tooltips](nav-components.html)              | Menu for commands, popover for richer content, tooltip for supplementary detail.                                                                        | Hover-only help, interactive tooltip content or a menu for a long form.              | Open from a button, support Escape and return focus. Menus use arrows. Interactive content remains reachable on Tab.                                                      |
| [List, tree and toolbar](guide.html#files)                       | Use a list for independent rows, a tree for expandable hierarchy and a toolbar for related actions.                                                     | Nested buttons, selected state on non-selectable text or one tab stop per tree item. | Name the group. Tree arrows follow visible hierarchy. A roving toolbar uses axis arrows. Keep focused items mounted during virtualization.                                |
| [Table, grid and comparison](data-grid.html)                     | Native table for reading, grid only for cell interaction. Keep labels and units near numeric values.                                                    | Losing the row identity on sort or shrinking text to fit.                            | Caption, row and column headers, aria-sort and explicit select-all scope. Grid arrows move cells. Label a scrollable exception and provide a stacked view where possible. |
| [Card, window and splitter](guide.html#shell)                    | Use a titled region and named actions. Keep the reading pane stable as details expand.                                                                  | Card-wide click with embedded commands or drag-only control.                         | Keyboard move and resize, reset and numeric size alternative. Focus cannot vanish under floating controls.                                                                |
| [Modal, sheet and viewer](guide.html#dialogs)                    | One item in ViewerDialog. A blocking decision uses a labelled modal with consequences first.                                                            | A second viewer, auto-confirmation or modal for routine feedback.                    | Contain Tab, close the top layer with Escape, restore focus and supply a visible exit. A non-modal sheet leaves context reachable.                                        |
| [Badge, chip, notice, banner and toast](messages.html#mapping)   | Badge reports state, chip carries scope, inline status gives the next step, banner reports a shared interruption and toast confirms a completed action. | Multiple notices for the same cause or timed dismissal of required information.      | Verb and icon accompany colour. Only actionable chips receive focus. Deduplicate announcements.                                                                           |
| [Skeleton, progress, meter and stepper](controls.html)           | Reserve space during first load. Use progress for a known task, meter for a bounded value and steps for a confirmed sequence.                           | Shimmer loops, fake completion or a blank screen on refresh.                         | Hide decorative skeletons. Label values and units, announce phase changes outside the busy region and keep cancel reachable.                                              |
| [Transcript, tool card and approval](guide.html#workbench)       | Show actor, action, scope, result and a disclosure for details. Keep approvals attached to exact requests.                                              | Treating a policy stop as an error or guessing work performed.                       | Maintain scroll anchor. Expose status once, name each disclosure and provide neutral choices without a default grant.                                                     |
| [Composer](workspace.html#compose)                               | Share the shell, height, chip limits, model, input and action order. Keep the notice separate.                                                          | Divergent per-window overrides and automatic retries of failed sends.                | Preserve selection, composition and multiline editing. Focus the draft after cancellation. Explain disabled Send in text.                                                 |
| [Charts, gauges and connection lines](dataviz.html)              | Label values, units, origin and uncertainty. Provide a text table or relationship list.                                                                 | Severity inferred from series hue, animation or unverified confidence.               | Offer keyboard details and patterns or labels. Distinguish zero, unavailable and omitted values.                                                                          |
| [Code, Markdown, mathematics and documents](guide.html#evidence) | Source stays selectable. Preserve whitespace and give rendered content a labelled alternative.                                                          | Raw HTML insertion or silently treating an incomplete excerpt as complete.           | Named scroll regions, keyboard zoom, fallback source and a route back to the original citation or line.                                                                   |

## Choosing one value

Use [KeikoSelect](components.html#select) to choose one value from a fixed set. Its searchable
variant filters a long fixed set inside the popup. Use a [combobox](inputs.html#combo-section) when
typing itself edits the field or supplies a new value. Keep a few short choices in a segmented
control when all of them fit and benefit from being visible at once. Use a
[menu](nav-components.html#open-actions) for commands, where activating an item does something.

The selected mark stays beside the committed value. Arrow keys, Home, End, typeahead and hovering
move the active row without committing. Enter or a click chooses it. Escape dismisses the list and
returns focus to the field. Tab and Shift+Tab dismiss the list and move to the next or previous
control in the form.

## Reading and recovery

- Start at body or body-lg, normal leading, up to 72 characters per line for prose. Use relaxed mono for code. Use captions only for redundant detail. Prefer a single reading column, restrained borders and one raised layer. Give people control over long answers and automatic following.
- Use the existing light and dark palettes. Check ordinary text at 4.5:1, large text and meaningful controls at 3:1. Keep targets at least 24 by 24 CSS pixels, aim for 44 on coarse pointers, and retain visible focus in forced colours. Honour reduced motion. Provide alternatives to dragging and timed interactions.
- An empty view explains its purpose and offers one next step. A filtered empty view offers clear. During a refresh keep prior results labelled. On real failure name the failed operation, what remains, and the safest next action. When a write result is unknown, check state before retrying.
- Validate on submit or blur, retain valid fields and point to the first correction. Do not ask for the same information twice. Allow password managers, paste and accessible authentication paths. Keep help in a consistent place.
- Check keyboard-only completion, speech output, pointer cancellation, zoom, long translations, increased text spacing, reduced motion and colour-independent meaning against [WCAG 2.2](https://www.w3.org/TR/WCAG22/). A clean automated scan alone cannot establish AA conformance.

## Setup and return

- [Browser connection](flows.html#auth) follows the [trusted launcher](../docs/adr/ADR-0141-authenticated-local-app-session-channel.md#simple-local-browser-connection-owner-decision-2026-11-04). Offer **Connect browser** when a profile has no session. Disable the action while connecting. A new window may belong to another profile. Wait for a verified session here before showing the workspace. On failure, **Retry** repeats the failed step, either checking the session or asking the launcher to open Keiko. Explain where to continue if another window received the connection. Preserve drafts after a confirmed restart and allow remembered browsers to reconnect automatically.
- [First launch](flows.html#onboarding) keeps the required connection step in view until the gateway passes its check. Preserve valid input on failure. Announce what needs attention without echoing credentials. Examples cannot accept secrets.
- [Model activation](flows.html#settings) returns to the same draft. Checking a model, sending a message and granting permission are separate decisions. Keep the original cursor position, attachments and text.
- [Navigation](nav-components.html) changes the content associated with its selected tab or page. When a disabled pagination arrow would strand focus, move it to the current page. Row actions support keyboard entry, arrow navigation, Escape, Tab and pointer dismissal. A hovered command cannot take focus from a keyboard user.

## Reading and finding guidance

Use the [reference navigation](index.html) for the design library. Keep theme and contrast controls above the page list, and keep texture behind illustrations and workspace previews only. Paragraphs need a quiet surface. Use the reading measure for instructions. Keep the wider area for comparisons, editor panes and tables.

- **Find a page** filters names and topics locally. Keep group labels with matching links. Announce the count or a recovery hint. Tab to a result, then press Enter. In the search field, Escape clears the query. On a result or in the empty field, Escape closes the small-screen menu and returns focus to Browse. Never make a global shortcut intercept typing in another example.
- **Responsive navigation** keeps the focused result, query and current page during zoom or reflow. Widening with Browse focused transfers focus to search. Never move focus away from the document. Underline the current page in forced colours.
- **Guide links** can address one disclosure, such as [Knowledge Pods](guide.html#pods). Open that disclosure on arrival and on browser Back. Preserve other open examples. Leave focus and scrolling to the browser.
- **Motion previews** need an accessible alternative at rest. For the [avatar preview](avatars.html#motion), keep both the portrait and the entire Stop target visible throughout playback. Return to the still on clipping, tab hiding or a reduced-motion request. Move focus to the status only if its control disappears while focused.

### Avatar delivery

Keep the original downloads separate from [display assets](avatars.html). Supply both native densities of the shipping desk and whiteboard as lossless WebP. Preserve the full frame and transparency. The dialog chooses a preview only after the person asks. Use the small JPEG for the portrait and load the original animation only on explicit play. Keep the original file names and sizes on the download controls.

Regenerate the WebP files from the repository root with libwebp. The four product assets retain their exact pixel dimensions. Dialog previews fit 720 × 544 and 1440 × 1088 boxes. Encode the resized pixels losslessly. Verify the 1× and 2× choices with the avatar reference tests.

```sh
out=design-system/assets/avatars/preview
for name in desk desk@2x whiteboard whiteboard@2x; do
  cwebp -lossless -m 5 "packages/keiko-ui/public/avatar/keiko-avatar-$name.png" -o "$out/scene-$name.webp"
done
for name in planning planning-compact desk desk-motto peek guide; do
  case $name in peek|guide) height=544;; *) height=540;; esac
  original="design-system/assets/avatars/$name.png"
  cwebp -lossless -m 5 -resize 0 "$height" "$original" -o "$out/$name.webp"
  cwebp -lossless -m 5 -resize 0 "$((height*2))" "$original" -o "$out/$name@2x.webp"
done
```
