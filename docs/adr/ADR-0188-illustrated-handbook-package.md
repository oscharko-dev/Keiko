# ADR-0188: Illustrated handbook package

- Status: Accepted
- Date: 2026-12-21
- Issues: #4711, #4709, #4656

## Context

Keiko's Help window explains every window with a text guide. The product ships no picture of itself,
because almost every second change to the interface would have made one stale (#4709). Pictures are
still useful for training and for reading without Keiko, and they need not follow every change.
ADR-0186 is the precedent for a second npm distribution beside the product.

## Decisions

### D1 — A third distribution that holds documents only

The handbook ships as `@oscharko-dev/keiko-handbook`: static HTML and a PDF, in every guide language.
The package has no dependency, no script, no install hook and no executable, and its pages contain
no script and no external address. The builder names every packed file one by one, so an undeclared
file never reaches the package. Keiko does not depend on the handbook and does not offer it.

The package carries the Keiko version it was made for. The cover and the first page name it, and the
builder refuses pictures that were captured from another version.

### D2 — One source for texts and pictures

The builder evaluates the modules that own the guides: the message catalogs, the guide structure and
the closed list of guides. It copies no text, so the handbook speaks as the guides do, including
their form of address; its own few labels address nobody. The pictures come from the producer of
#4652 and show its invented fixture data only.

### D3 — Built on demand, published by the release owner

`npm run package:handbook` builds the package from the captured pictures without network access. The
manually started workflow `handbook.yml` captures the pictures, builds the package and keeps it as a
run artifact. No pull request starts it, no other workflow calls it and it is no required check. It
holds no publication right: the release owner authorizes and performs each npm publication
separately.

## Consequences

- A handbook can be older than the interface it shows. The version on its cover says for which Keiko
  it was made.
- A change to a guide or a window needs no handbook work. A figure that names a missing guide step
  fails the next handbook build, not the pull request that removed the step.
- The product, its release assets and its update path are unchanged, so the release-impact catalog
  needs no entry.

## Verification

`scripts/__tests__/handbook-package.test.mjs` packs a small handbook and pins the exact file list, the
manifest without scripts and dependencies, the version check, and that only the manually started
workflow builds the handbook. See the [release workflow](../release/release-publish-workflow.md) for
the commands.
