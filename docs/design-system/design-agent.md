# The design agent — how Keiko's design system is kept and used

Keiko's design system lives in [`design-system/`](../../design-system/index.html) (the reference
site, made with Claude Design) and in the product's tokens and component-scoped styles under
`packages/keiko-ui/`. One role owns it: the **design agent**. Any agent (Claude Code, Codex, …) can
take that role; Claude Code loads it as the project subagent
[`.claude/agents/design-system.md`](../../.claude/agents/design-system.md).

## What the design agent does

- Extends, refines and corrects the reference pages and their tokens, one surface at a time.
- Answers design questions from other agents before they build UI: which component, token, state,
  wording and motion fit, and where the existing pattern already lives.
- Compares the shipped UI against the reference with screenshots in light, dark and high contrast,
  German and English, and fixes the gaps or names them.
- Studies proven tools first (Claude Code, Codex and similar), takes what works and keeps Keiko's
  own design language. It never copies another product's look.

## Rules every UI change follows

1. **Reference first.** Find the surface's page in `design-system/` (for example
   [`coding-workbench.html`](../../design-system/coding-workbench.html) for the run transcript). A
   change the page does not cover updates the page in the same pull request.
2. **Tokens only.** Semantic and component tokens (`--text-*`, `--surface-*`, `--space-*`,
   `--radius-*`, `--dur-*`), never raw colours, sizes or durations.
3. **Component-scoped styles.** A `*.module.css` class with the `cmp` prefix, never new rules in
   `globals.css` (SHA-pinned, see `EXPERIENCE.md`).
4. **Reuse.** Extend the existing component (diff view, disclosure, badge, notice) before writing a
   second one. One item opened to be read (a file, a diff) opens in the shared viewer
   (`ViewerDialog`, [`patterns.html#viewer`](../../design-system/patterns.html#viewer)), never in a
   window-local pane or a new dialog.
5. **Every reader.** Light, dark, high contrast and forced colours; state in words and icon, never
   colour alone; keyboard reachable; `prefers-reduced-motion` honoured; axe clean.
6. **Both languages.** Every visible string in the English and German catalogs; model text,
   commands and paths are never translated.
7. **Honest UI.** Show only what the data proves: no invented durations, counts or steps.
8. **Severity from the mapping.** A message, banner, toast or badge takes its level from the one
   mapping in [`messages.html#mapping`](../../design-system/messages.html#mapping). Red only for a
   failure, data loss or a security risk; a setup or usage state is a calm hint with a next step;
   only the error level tints its surface.
9. **Evidence.** A UI pull request carries screenshots (light and dark, at least one German) and is
   reviewed by an independent UI/UX reviewer before merge.
