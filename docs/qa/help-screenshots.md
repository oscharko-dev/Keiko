# Help screenshots

The Help window shows real screenshots of Keiko's windows in English and German. They are generated
from the running product, never captured by hand, and a pull request cannot merge with a stale one:
an old image is a wrong guide (#4652).

## Regenerate

```bash
npm run generate:help-screenshots
```

Docker must be running. The command builds Keiko inside the pinned gates image
(`docker/gates/Dockerfile`), captures every figure and rewrites
`packages/keiko-ui/public/help/` with its `manifest.json`. Commit the whole folder. Always use this
command, also on Linux: the fonts and the anti-aliasing of a host would otherwise end up in a guide.

Two runs on one machine type produce identical bytes. An arm64 and an x64 machine may round single
colour values differently, so images can change when the other architecture regenerates them.

## The gate

`npm run check:help-screenshots` runs in the required `ci` job. It renders nothing. It measures the
inputs again and compares them with the manifest, and it fails when

- a source a window renders from changed. These sources are the import graph that starts at the
  window's component (`HELP_WINDOW_ENTRIES` in `scripts/lib/help-screenshot-sources.mjs`), plus the
  window frame, the global styles and the design tokens. The guide texts do not count, because no image
  shows the guide itself;
- a message those sources name changed, per language. Other messages in the shared catalogs do not
  count;
- the producer, its fixtures or a figure's declaration changed;
- an image is missing, was replaced, has another size, or belongs to no guide;
- images and manifest together exceed the budget in `docs/release/1209-bundle-evidence.json`
  (`b2.budgetBytes`).

## Add or change a figure

1. Declare the step and size in `packages/keiko-ui/src/app/components/desktop/help/helpFigures.ts`.
   `region` is a selector inside the window when the figure shows only a part of it. A wrong size
   fails the run, which prints the real one.
2. Reference the figure with its caption in the guide's step.
3. If the window needs another state, change its scene in `tests/e2e/help-screenshots/scenes.ts`.
4. Regenerate.

## What may appear on an image

Only the producer's fixture: an invented shop in `/projects/demo-shop`, models named
`demo-chat-model` and `demo-embedding-model` with a fake key, a fixed clock and texts from
`fixture-content.ts`. No model is asked; a loopback stand-in answers the activation check. Never
point the producer at a real configuration or state directory.
