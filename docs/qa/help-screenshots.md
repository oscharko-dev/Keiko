# Help screenshots

Keiko's guides are text only. The product ships no picture of itself, and no check compares one with
the interface, so a change to a window never needs new images (#4709). The pictures are for the
illustrated handbook, which is a separate package (#4711).

## Generate

```bash
npm run generate:help-screenshots
```

Docker must be running. The command builds Keiko inside the pinned gates image
(`docker/gates/Dockerfile`), captures every figure in English and German and writes them to
`tests/e2e/help-screenshots/output/`. Git ignores that folder; nothing in it goes into the product.
`keiko-version.txt` beside the pictures names the Keiko version they show; `npm run package:handbook`
refuses pictures of another version.
Always use this command, also on Linux: the fonts and the anti-aliasing of a host would otherwise
end up in a picture.

Two runs on one machine type produce identical bytes. An arm64 and an x64 machine may round single
colour values differently.

## Add or change a figure

1. Declare the step and size in `tests/e2e/help-screenshots/helpFigures.ts`. `region` is a selector
   inside the window when the figure shows only a part of it. A wrong size fails the run, which
   prints the real one.
2. If the window needs another state, change its scene in `tests/e2e/help-screenshots/scenes.ts`.

## What may appear on an image

Only the producer's fixture: an invented shop in `/projects/demo-shop`, models named
`demo-chat-model` and `demo-embedding-model` with a fake key, a fixed clock and texts from
`fixture-content.ts`. No model is asked; a loopback stand-in answers the activation check. Never
point the producer at a real configuration or state directory.
