// INTENTIONAL ADR-0188 VIOLATION FIXTURE. The Ask Human owner depends only on keiko-contracts and
// keiko-security and has no I/O capability of its own. `scripts/arch-check-negative.mjs` asserts
// that each import below fires its rule:
//   - `adr-0188-ask-human-only-contracts-security` (.dependency-cruiser.cjs): the server source
//     and the Activity Log implementation;
//   - `adr-0188-ask-human-no-io` (scripts/check-import-policy.mjs): node:fs, node:sqlite,
//     node:vm, node:module and core module subpaths.
// Kept out of type-check, build, lint and knip like every fixture under this folder.
import "../../../../packages/keiko-server/src/index.js";
import "@oscharko-dev/keiko-activity-log";
import "node:fs";
import "node:sqlite";
import "node:vm";
import "node:module";
import "node:dns/promises";
import "node:inspector/promises";
