# ADR-0117: Type-aware memory decay (semanticization) — per-type disuse half-life, env-gated rollout

## Status

Accepted (MemoriaViva forgetting-model milestone). Amended by Issue #2885 (2026-08-02) to wire
explicit retention and tombstone purge into the bounded maintenance pass.

## Version

0.1.0

## Context

MemoriaViva's forgetting model (Epic #204) decays every memory at ONE disuse half-life (45 days),
shared between the retrieval reinforcement curve
([`strength.ts`](../../packages/keiko-memory-retrieval/src/strength.ts)) and the maintenance
archive/forget planner ([`maintenance.ts`](../../packages/keiko-memory-governance/src/maintenance.ts)).
A single rate is not how human memory forgets. The complementary-learning-systems model
(McClelland/McNaughton/O'Reilly) distinguishes a fast-learning, fast-FADING episodic store
(hippocampal — specific events) from a slow-consolidating, durable semantic/procedural store
(neocortical — gist facts and skills). "Semanticization" is the transfer between them: the specific
dinner fades in weeks; that the user is vegetarian persists for years. Under a flat half-life, an
aging episodic detail is retained exactly as long as an aging semantic fact — the model forgets the
wrong things.

## Decision

### D1 — A per-type decay half-life multiplier, in the leaf contract

`keiko-contracts` gains a frozen, TOTAL-over-`MemoryType` preset
`MEMORY_TYPE_DECAY_HALF_LIFE_MULTIPLIERS` plus a pure lookup `decayHalfLifeMultiplierForType(type,
overrides?)`. The values are MULTIPLIERS on the base disuse half-life
(`effectiveHalfLife = baseHalfLife * multiplier`): episodic `0.5` (fades fastest), procedural `2`
(most durable — skills persist), semantic-fact / preference `1.5`, decision `1.25`, and
correction / negative / pinned `1` (governance artifacts whose retention is driven by
supersession/conflict semantics, and pinned never decays anyway). The lookup is fail-safe: a
malformed override (`0`, negative, NaN, Infinity) is ignored in favour of the preset, so a
misconfiguration can never zero or invert a memory's decay. A new `MemoryType` surfaces as a
compile+runtime gap rather than silently defaulting.

### D2 — Applied at the owning forgetting layer, byte-identical by default

The maintenance planner's `effectiveStrength` gains an optional per-type multiplier map. Because
`effectiveStrength` already receives the full `MemoryRecord`, `record.type` is available with no new
plumbing. When the map is ABSENT, every type uses the flat `halfLifeMs` — byte-identical to the
pre-semanticization curve, honouring the established convention that every optional memory signal is
byte-identical when the caller does not opt in. A partial override tunes one type while untuned types
fall back to the recommended preset (never a silent `1`). Retrieval-side ranking is unchanged in this
milestone (the reinforcement subscore is keyed by access stats without record type); semanticization
is scoped to the archive/forget decision where "Vergessen" actually lives.

A record that a newer fact replaced (status `superseded`, #4223) is history, not a fading belief.
The planning phases of the pass (strength, archive, expire, forget) never read it, never forget it
and never send it to the model: it stays until the person deletes it or the opt-in retention policy
of D4 removes it. Recall leaves it out of its read windows the same way.

### D3 — Env-gated rollout (default OFF), mirroring `KEIKO_MEMORY_FUSION`

Type-aware decay is a behavioural change to forgetting with a broad blast radius on which memories
archive/forget and when. Following how RRF fusion shipped (behind `KEIKO_MEMORY_FUSION` before
becoming default), the server enables it only under `KEIKO_MEMORY_SEMANTICIZATION=1`, resolved once by
`memorySemanticizationMultipliers(env)` and threaded through both the on-demand
(`POST /api/memory/maintenance`) and the bounded autonomous (post-chat, O-V4) maintenance passes.
Default OFF keeps existing forgetting behaviour — and its retrieval/forgetting evaluation evidence —
unchanged. Flipping the default to ON is a deliberate follow-up gated on eval evidence, not a silent
behaviour change here.

### D4 — Absolute retention is explicit, config-driven, and uses the same bounded pass

The separate absolute-retention engine runs as phase four of `runMemoryMaintenance`, after
consolidation and strength-based fade. It reuses the pass's scope snapshot and deterministic clock,
so the manual route and rate-limited post-chat trigger exercise the same implementation. No timer or
second maintenance subsystem is introduced.

There are deliberately no deletion defaults. Operators opt into any subset of the policy through
positive safe-integer environment values:

- `KEIKO_MEMORY_RETENTION_MAX_AGE_DAYS`
- `KEIKO_MEMORY_RETENTION_MAX_RECORDS_PER_SCOPE`
- `KEIKO_MEMORY_RETENTION_PURGE_FORGOTTEN_AFTER_DAYS`

The retention phase is the exception to the planning phases' view of history: it lists every
record of every scope, superseded ones included, because `KEIKO_MEMORY_RETENTION_MAX_RECORDS_PER_SCOPE`
bounds storage and so counts them. Overflow eviction removes superseded records first, oldest
first, and live ones only once no history remains, so the cap never deletes a fact the person
relies on while replaced values survive.

Stored proposals retain their status until the person deletes them (#4214). The legacy
`KEIKO_MEMORY_RETENTION_EXPIRE_PROPOSALS_AFTER_DAYS` setting has no effect, and proposals
do not count toward the overflow cap.

Absent values leave that dimension disabled; an invalid value disables the retention phase and
emits a content-free operator diagnostic. Pinned records remain ineligible. Scope enumeration
includes tombstone-only scopes so later passes can actually purge forgotten ledgers after their last
live record is gone. `GET /api/memory/tombstones` exposes an authorized, content-free audit
projection without body hashes or forgotten body content. It reads a bounded storage page ordered
by a stable keyset and returns an opaque continuation cursor, so every older record remains
inspectable without materializing or decrypting the complete ledger.

Semantic forget suppression is deletion-grade across the complete retained tombstone ledger, except
tombstones written by an explicitly unattended surface, `memory-maintenance` and operator
`retention`: those record that Keiko removed a record under a storage policy, not that a person
refused the fact, so neither exact nor semantic suppression reads them (#4223). Tombstones from the
person's forget (`chat-statement`, `memory-center`) and from any unknown surface still refuse
(fail closed). The classification lives once in the vault package (ADR-0146). Retention and
maintenance never revive a fact the person rejected: an unattended tombstone of a `rejected` record
still refuses.

Sealed vectors are traversed in fixed-size pages through the scope/time/id index and compared
exactly, short-circuiting on a match. The implementation deliberately does not persist a plaintext ANN
sidecar for forgotten content and never drops older refusals merely to cap an in-memory array. A
no-match scan is therefore linear in retained vector-bearing tombstones; operators with high-volume
forget activity should configure `KEIKO_MEMORY_RETENTION_PURGE_FORGOTTEN_AFTER_DAYS` to bound that
cost according to their retention obligations.

## Consequences

### Positive

- Aged episodic details fade — and archive/forget — sooner than durable semantic facts, preferences,
  decisions, and skills, so MemoriaViva forgets the volatile and keeps the durable, as a human memory
  does. Demonstrated at three layers: the contract lookup, the pure `effectiveStrength`/planner (an
  episodic memory archives at an age where an identical-confidence semantic fact does not), and the
  server route under the env flag.
- Zero behavioural change and zero test churn by default (opt-in), preserving the green bar and the
  ratcheted coverage baseline.

### Negative / Neutral

- Confidence remains immutable provenance (O-V2): semanticization changes the decay RATE, never a
  memory's captured confidence.
- The preset values are a first, defensible calibration; tuning them (or flipping the default on) is a
  follow-up backed by the retrieval/forgetting evaluation gates.

## Related

- Epic [#204] — MemoriaViva governed enterprise memory vault; O-V1 outcome-driven forgetting, O-V2
  confidence immutability, O-V4 bounded autonomous maintenance.
- [`packages/keiko-memory-governance/src/maintenance.ts`](../../packages/keiko-memory-governance/src/maintenance.ts) —
  the maintenance planner where the multiplier is applied.
- [ADR-0116](ADR-0116-realtime-voice-live-memory-recall.md) — the conversational-memory sibling
  milestone (plasticity/recall); this ADR is the forgetting sibling.

## Date

2026-07-07
