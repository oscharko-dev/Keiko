# Enterprise Memory Vault — Verification Matrix

This document is the closure-evidence artifact for Epic
[#204](https://github.com/oscharko-dev/Keiko/issues/204). It maps every
epic-level acceptance criterion to the package, file, and test that
satisfies it, and records the integration evidence used to keep the
Enterprise Memory Vault releasable on `release/0.2.0`.

It is retained as release evidence for the memory product area. It does not
replace the current modular-baseline verification index or the current local
runtime state contract for the live `0.2.0` product.

> **Correction note (2026-12-05).** This is a dated record. The statements below are left as
> written, except for the pointer to the runtime state contract. Today:
>
> - `arch:check:negative` no longer pins `EXPECTED_RULES=19`. `scripts/arch-check-negative.mjs`
>   holds `EXPECTED_DEPCRUISER_RULE_COUNTS` and `EXPECTED_IMPORT_POLICY_RULE_COUNTS`.
> - `.github/workflows/release.yml` has no `smoke:install:memory` step. `.github/workflows/ci.yml`
>   runs it in the job `build-scan-sbom-smoke`, which is skipped when the tree is already verified.
> - `tests/memory-eval/eval-runner.test.ts` runs 14 scenarios, not 10. The four scenarios added
>   after this record are `graded-retrieval-quality`, `abstention`, `forgetting-accuracy` and
>   `reinforcement-ranking`.

## Target outcomes (from epic #204)

| #   | Target outcome                                                                                                                                                                                                                                | Where satisfied                                                                                    |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| 1   | Local Enterprise Memory Vault with typed records, temporal-graph relationships, optional embeddings, provenance, confidence, sensitivity, namespace scopes                                                                                    | `@oscharko-dev/keiko-memory-vault` (#206) + `@oscharko-dev/keiko-contracts/memory*` (#205)         |
| 2   | Durable memory candidate capture from explicit instructions, accepted workflow corrections, repeated preferences, reviewed reflection outputs                                                                                                 | `@oscharko-dev/keiko-memory-capture` (#207)                                                        |
| 3   | Consolidate, link, update, supersede, selectively forget without unbounded hidden background activity                                                                                                                                         | `@oscharko-dev/keiko-memory-consolidation` (#208) + `@oscharko-dev/keiko-memory-governance` (#209) |
| 4   | Compact memory context block for Conversation Center and workflows with included-memory explanations                                                                                                                                          | `@oscharko-dev/keiko-memory-retrieval` (#210)                                                      |
| 5   | Inspect, edit, approve, reject, pin, archive, delete, audit memory through MemoriaViva                                                                                                                                                        | MemoriaViva routes + UI (#211)                                                                     |
| 6   | Conversation Center uses memory before PWA work, without implementing memory logic inside chat UI                                                                                                                                             | Conv Center BFF routes (#212)                                                                      |
| 7   | Verification matrix tests accurate retrieval, long-range understanding, governed test-time learning, selective forgetting, stale-memory, blocked-memory suppression, cross-scope isolation, workspace-scale boundaries, and error propagation | `tests/memory-eval/` (#215) + this document                                                        |

## Architecture invariants

| Invariant                                                                                      | Enforcement                                                                                                                                                                                                             |
| ---------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Existing architecture, quality gates, security, evidence, deterministic verification preserved | ADR-0019 direction rules `3f`–`3j` at `error` severity; `arch:check:negative` pins `EXPECTED_RULES=19`                                                                                                                  |
| Productive model calls behind the Model Gateway                                                | Memory packages do not import `keiko-model-gateway` directly; consolidation `summaryGenerator` is a port (no default wiring); see `packages/keiko-memory-consolidation/src/types.ts`                                    |
| Workflow authority explicit                                                                    | `MemoryWorkflowPort` is optional on workflow factory options (#213); memory does not grant write or execution authority                                                                                                 |
| Memory local to user runtime state                                                             | SQLite file at `KEIKO_MEMORY_DIR/keiko-memory.db`; documented in [`docs/local-runtime-state-contract.md`](local-runtime-state-contract.md) (the memory vault row; ladder in `packages/keiko-memory-vault/src/paths.ts`) |
| Memory scoped by namespace                                                                     | `MemoryScope` discriminated union (user/workspace/project/workflow/global); two-column SQL filter (`scope_kind`, `scope_coordinate`) in `packages/keiko-memory-vault/src/memories.ts`                                   |
| Memory provenance with source / timestamp / model / confidence / sensitivity / validity        | `MemoryProvenance` in `packages/keiko-contracts/src/memory-records.ts`                                                                                                                                                  |
| Memory writes through policy gate, inspectable before/after acceptance                         | Capture (#207) → governance (#209) → vault (#206) with revalidation at every boundary                                                                                                                                   |
| Memory retrieval bounded, explainable, visible                                                 | `retrieveMemoryContext` returns `included` + `omitted` with typed reasons (#210); Conv Center BFF (#212) and MemoriaViva UI (#211) expose to user                                                                       |
| Memory supports update, correction, supersession, deletion, selective forgetting               | `keiko-memory-governance` (#209): `buildCorrection`, `buildConflictTransitions`, `selectMemoriesForForget`, `buildForgetOperations`, `buildPin/Unpin/ArchiveOperation`, `buildExpirationUpdate`                         |
| No silent cross-trust-boundary leakage                                                         | Scope isolation enforced at SQL level (vault), at retrieval port (`isScopeReachable`), and at governance selection (`protectPinned` is on for every selector except one entry the person names by id)                   |
| Audit evidence excludes secrets / customer content                                             | Persist-time `redactString` in `createMemoryAuditHandler` (#214); body-free `exportMemoryDiagnostics`                                                                                                                   |

## Eval scorecard

The deterministic evaluation scorecard schema is defined in
[`tests/memory-eval/scorecard.ts`](../tests/memory-eval/scorecard.ts), and the
eval runner (`tests/memory-eval/eval-runner.test.ts`) can emit a local
`tests/memory-eval/scorecard.json` artifact when
`KEIKO_WRITE_MEMORY_EVAL_SCORECARD=1` is set for PR evidence generation. The
runner records pass/fail for each synthetic-fixture scenario during every test
run, and JSON artifact emission remains opt-in.

| Scenario                   | AC covered                                                                                   |
| -------------------------- | -------------------------------------------------------------------------------------------- |
| `accurate-retrieval`       | Top-1 retrieval matches the queried preference                                               |
| `long-range-understanding` | Graph-proximity subscore lifts linked memories                                               |
| `test-time-learning`       | Captured proposal is suppressed until explicit acceptance, then retrievable on the next call |
| `correction-handling`      | Newer correction outranks older fact                                                         |
| `selective-forgetting`     | `selectMemoriesForForget` removes targeted memories from retrieval                           |
| `cross-scope-isolation`    | Request scope `A` never includes memories from scope `B`                                     |
| `no-memory-mode`           | `maxIncluded=0` / `budgetTokens=0` yields empty context block                                |
| `error-propagation`        | Vault validator + retrieval port wrap invalid input as typed errors, not crashes             |
| `suppressed-memory`        | Low-confidence, expired, rejected, and conflicted memories are omitted                       |
| `workspace-scale-boundary` | Workspace-only retrieval honours the 500-record fetch cap without cross-workspace leakage    |

Determinism is asserted on every test run by executing the scorecard twice and
comparing byte-equal JSON output.

## Integration evidence

Each child PR ran cold-cache 8/8 from repo root before merge into the
epic branch (`typecheck` + `lint --max-warnings=0` + `arch:check` +
`arch:check:negative` with `EXPECTED_RULES=19` + `test` + `build`). The
final epic PR re-runs the same suite from the epic branch HEAD so the
integration evidence is the latest test count, file count, and module
count on the merged tree.

| Child issue                                              | PR                                                     | Squashed commit | Tests added                       |
| -------------------------------------------------------- | ------------------------------------------------------ | --------------- | --------------------------------- |
| [#205](https://github.com/oscharko-dev/Keiko/issues/205) | [#321](https://github.com/oscharko-dev/Keiko/pull/321) | `58e784db`      | 105                               |
| [#206](https://github.com/oscharko-dev/Keiko/issues/206) | [#322](https://github.com/oscharko-dev/Keiko/pull/322) | `382a2212`      | 86                                |
| [#207](https://github.com/oscharko-dev/Keiko/issues/207) | [#324](https://github.com/oscharko-dev/Keiko/pull/324) | `5a63a17f`      | 91                                |
| [#208](https://github.com/oscharko-dev/Keiko/issues/208) | [#325](https://github.com/oscharko-dev/Keiko/pull/325) | `cade35d4`      | 106                               |
| [#209](https://github.com/oscharko-dev/Keiko/issues/209) | [#326](https://github.com/oscharko-dev/Keiko/pull/326) | `a92e5133`      | 83                                |
| [#210](https://github.com/oscharko-dev/Keiko/issues/210) | [#327](https://github.com/oscharko-dev/Keiko/pull/327) | `41a77770`      | 74                                |
| [#211](https://github.com/oscharko-dev/Keiko/issues/211) | [#328](https://github.com/oscharko-dev/Keiko/pull/328) | `26805b4f`      | 33 (UI) + 12 (BFF)                |
| [#212](https://github.com/oscharko-dev/Keiko/issues/212) | [#333](https://github.com/oscharko-dev/Keiko/pull/333) | `55e5d81b`      | 11 (BFF)                          |
| [#213](https://github.com/oscharko-dev/Keiko/issues/213) | [#335](https://github.com/oscharko-dev/Keiko/pull/335) | `13781487`      | (workflow ports)                  |
| [#214](https://github.com/oscharko-dev/Keiko/issues/214) | [#338](https://github.com/oscharko-dev/Keiko/pull/338) | `410d45db`      | (audit + retention + diagnostics) |
| [#215](https://github.com/oscharko-dev/Keiko/issues/215) | [#340](https://github.com/oscharko-dev/Keiko/pull/340) | `8481784f`      | 17 (eval scenarios + runner)      |

Memory test totals at epic-branch HEAD: 3,861 tests + 1 skipped across 278 test files.

The `release/0.2.0` line carries later #215 hardening from PR
[#1052](https://github.com/oscharko-dev/Keiko/pull/1052):

- the scorecard now records 10/10 passing scenarios, including
  `workspace-scale-boundary`;
- `test-time-learning` models the governed proposal path by suppressing a
  proposed record until explicit acceptance;
- fixture validation rejects obvious secret, customer-data, private-log, and
  credential markers before scorecard evidence is generated;
- vault-backed eval scenarios use a deterministic test key so local verification
  does not depend on platform keychain state.

## Additional closure notes

### Issue #208 release hardening

The `release/0.2.0` line carries additional hardening for the #208
consolidation contract:

- Consolidation jobs admit a bounded number of accepted records before the
  duplicate and conflict scans run, and results report `recordsInspected` plus
  `truncated` when a selection exceeds that budget.
- The consolidation engine emits safe duplicate metadata (`derived-from`,
  `related`, `temporal-precedes`) as auto-applicable proposed edges, while
  conflict and merge decisions carry review-only proposed edges
  (`conflicts-with`, `corrects`, `supersedes`) on the `ReviewItem`.
- The maintenance route and `keiko memory maintain` surface unresolved
  consolidation review items instead of silently demoting accepted memories.
  Supersession still requires an explicit governed review path that preserves
  provenance and audit history.

The following notes clarify how Issue #216 closure evidence maps to the current
`release/0.2.0` integration and release surfaces:

- **Fresh packed-artifact install verification** — the root `scripts/installable-package-smoke.mjs` remains the generic tarball-install gate, and `scripts/installable-memory-smoke.mjs` adds the memory-specific packaged-artifact flow (shipped UI/BFF start, page fetch, create/use/correct/forget/delete, scope isolation, restart persistence). `.github/workflows/ci.yml` runs both `npm run smoke:install` and `npm run smoke:install:memory` for pushes to `dev` and `release/**`, and for pull requests targeting `dev` or `release/**`.
- **Release workflow verification** — `.github/workflows/release.yml` runs `npm run smoke:install:memory` after build, UI static export, package-surface verification, and generic installable-package smoke, before security audit and SBOM generation.
- **Package-surface verification** — `scripts/check-package-surface.mjs` remains part of the root release chain (`prepack` / `prepublishOnly`), CI build/smoke, UI package-surface, and the release workflow.
- **Final regression evidence artifact** — the deterministic eval runner executes on every `npm test` run; writing `tests/memory-eval/scorecard.json` is optional and enabled only when `KEIKO_WRITE_MEMORY_EVAL_SCORECARD=1` is set.
- **Conversation Center memory toggle UI affordance** — the current Conversation Center UI already ships a memory enable/disable toggle and budget control in `packages/keiko-ui/src/app/components/desktop/ChatWindow.tsx`, alongside the BFF routes from #212.
- **No duplicate memory implementation** — user-facing memory remains MemoriaViva (in-desktop `memoria` window, owned by #1295; `/api/memory/*` routes and governed vault/audit/retention) plus the Conversation Center disclosure/toggle over the same BFF retrieval path. The former `/memoriaviva` route stubs were deleted in #2894 (KEIKO-0129); bookmarked deep links fall through the server's `serveStatic` fallback onto the desktop shell. The desktop Twin panel has regression coverage ensuring it does not expose a separate localStorage-backed memory store.
- **Workflow omitted-memory evidence (#400 / #213 D2)** — the in-tree `MemoryWorkflowPort` records `memory:workflow-omitted` audit evidence inside `getContextForWorkflow`, where retrieval still has the omitted `MemoryId` and reason set. Workflow packages do not fabricate omitted-memory events from the reduced `MemoryWorkflowContext`; `packages/keiko-workflows/src/bug-investigation/memory.test.ts` pins that boundary, and `packages/keiko-server/src/memory-workflow-port.test.ts` verifies omitted audit events remain body-free.
- **Audit ledger integrity and bounded workflow omission writes** — Evidence store operations target the canonical evidence base and reject symlinked or hardlinked manifests before mutation. Workflow retrieval commits its audit batch to one bounded segment, then advances the day's fixed-size tail checkpoint under the day lock. The checkpoint records the segment index, sequence and final event digest. A partial restore that retains the checkpoint and loses a committed segment or its final events fails verification and cannot extend the day. Before accepting a write, the ledger checks segment names for gaps and verifies the checkpointed segment and any recovered extension. On the first write to a day, the Node store copies existing flat records into that day's private evidence directory and publishes the route only after the verified copy is durable. An ordinary append lists just that day's names; other history is outside the write path. Retained flat days remain readable. Restore a routed day with its root routing record and its complete day directory, including the checkpoint. Replay verifies the full chain. Replay refreshes the day's listing if a concurrent rotation advances beyond its original listing. A chained segment written just before a crash can still extend the previous checkpoint. Legacy days without a checkpoint can verify the events that survive and cannot independently establish their original tail. The writability preflight checks both records. On-demand Coding recall keeps its existing body-free retrieved event and omitted counts by reason (#4698 review).
- **Memory learning with invalid startup configuration** — An invalid operator switch keeps ordinary waiting marks. After the current pending pass reaches parked work, the scheduler stops ordinary reads and reports `operator-parked` with no active continuation. A valid configuration restarts the pending learning. An admitted Forget can wake the pass. Bounded erasure-only pages process each Chat’s marked requests past a parked ordinary turn while leaving the learning position and the stored erasure marks in place. A transient erasure or person-setting read failure still retries.
- **Memory UI accessibility hardening** — Conversation Center memory actions keep focus on the disclosure chip after successful Accept / Reject / Forget actions and announce results through a persistent `role="status"` region. MemoriaViva switches meet the WCAG 2.5.8 24px target-size minimum, disclosure IDs are per-instance, and consolidation polling announces only compact state transitions rather than the full job card.

## Current Issue #216 release verification checklist

The final release verification run for Issue #216 should attach the following
evidence to the release PR and the GitHub issue before closure:

| Requirement                                                                                       | Evidence source                                                                                                                |
| ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Packed artifact can create, use, correct, forget, and delete memory from a clean sandbox          | `npm run smoke:install:memory`                                                                                                 |
| Memory remains available after Keiko restart when not deleted                                     | `scripts/installable-memory-smoke.mjs` restart assertion                                                                       |
| Conversation Center shows included memory context and supports memory-off mode                    | `scripts/installable-memory-smoke.mjs` prompt/context assertions plus browser smoke of `ChatWindow` memory disclosure          |
| Deleted or out-of-scope memory is not included in model calls                                     | `scripts/installable-memory-smoke.mjs`, `tests/memory-eval`, and server memory context tests                                   |
| PWA epic can proceed with memory behavior already implemented and verified                        | green CI/build/UI/package gates on the release PR                                                                              |
| Evidence excludes customer data, private logs, secrets, real credentials, and private screenshots | synthetic fixtures, temporary fake provider, no committed scorecard, and issue/PR comments without screenshots or runtime logs |

## Closure request

Once the final epic PR is merged into `dev` and the consumer-facing
artifact is republished, the human maintainer or Codex should close
issues #205–#216 (auto-closure via the epic PR's `Closes #` trailers).
