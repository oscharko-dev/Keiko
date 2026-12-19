# Issue #3186 — Quality Intelligence degraded terminal truth

> **Frozen while Quality Intelligence is hidden.** Since the owner decision of 2026-12-18 (#4846)
> the interface does not offer Quality Intelligence, so its windows cannot be opened or restored
> and the browser journey below was removed from the repository together with the way in. The
> captures and proofs here record the last verified state. Before Quality Intelligence is offered
> again, restore `tests/e2e/quality-intelligence-3186.spec.ts` from git history and regenerate.

This evidence set proves that persisted model-stage failures are presented consistently as a
degraded terminal outcome in the Quality Intelligence run list, run detail, and live launcher.

Regenerate on the pinned Node 26 runtime (`engines.node` in `package.json`) with:

```bash
npm run build:packages && npm run build:ui
KEIKO_WRITE_TRACKED_EVIDENCE=1 npx playwright test \
  tests/e2e/quality-intelligence-3186.spec.ts \
  --config tests/e2e/config/playwright.config.ts \
  --project=chromium
```

The browser journey captures dark and light screenshots and runs axe-core over the complete seeded
workspace. The JSON proofs bind the captures to the contracts, server projection, and UI source
files by SHA-256; `manifest.json` records the exact journey and assertions. Fixtures contain only
synthetic ids, counts, and redaction-safe reason codes.
