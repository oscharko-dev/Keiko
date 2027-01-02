# ADR-0175: Canonical governed-tool catalog and invocation contract

## Status

Accepted for implementation by [#3411](https://github.com/oscharko-dev/Keiko/issues/3411),
2026-09-04. This decision and its executable architecture gates precede runtime delivery.
The catalog package, binder and migrated consumers are **not implemented by this decision**.

Version: 1.0

## Context

The [audited inventory](../architecture/governed-tool-contract.v1.json) identifies independent
name/schema/action definitions in gateway, legacy tools, managed OpenCode, Editor and the read-only
child. Launch configuration, protocol, IPC, readiness and event sinks can disagree with those
surfaces. Catalog membership does not establish either an executable backend or permission.

The package DAG (ADR-0019), existing policy and Authority Envelopes (ADR-0124/ADR-0138), workspace
ownership (ADR-0005/ADR-0152/ADR-0165), harness (ADR-0004), disabled Codex composition (ADR-0163) and
activity log (ADR-0173) remain authoritative. This decision converges descriptive metadata and
binds it to those owners; it adds no parallel execution, policy, search or evidence subsystem.

## Decision

### D1 — One owner per responsibility

| Responsibility | Sole owner | Delivery |
| --- | --- | --- |
| Generic cross-package types and closed envelopes | `keiko-contracts` | #3406; additive invocation bridge only #3409 |
| Validated canonicalization and SHA-256 primitives | existing `keiko-security/src/hashing.ts` | #3406 reuses, validates before calling |
| Concrete descriptors, profiles, compiler and compatibility | new pure `keiko-tool-catalog` | #3406 |
| Provider schema transport | `keiko-model-gateway` using compiled projections | #3409 |
| Existing effects/handlers | existing domain owners; coding work with #3386 | handler implementations retain ownership |
| Live action, risk and Authority Envelope policy | existing policy evaluators | #3413 invokes; metadata never authorizes |
| Bound/ready/offer/dispatch and one invocation settlement | server composition | #3413 |
| Outer run counters, run AbortSignal and one run settlement | existing harness | #3409 |
| Raw search/read coordinate computation | existing workspace owner | #3386 H1 |
| Durable activity and diagnostics | existing server log/diagnostic ports | #3412 generator; #3413 runtime/analyzer |
| Adapter projection semantics | catalog compiler | consumers materialize only the compiled result |
| Approved-skill state and effects | existing server-approved skill catalog and governed skill handler; the catalog owns only the `keiko.skill.discover` descriptor and its projection | #3417 |

The pure package's internal dependencies are only contracts and security. Its external-schema
compiler alone may import exactly `ajv`, `ajv/dist/2019.js`, `ajv/dist/2020.js` and `ajv-formats`
for bounded synchronous validation (D3), without a remote schema loader or I/O configuration.
Every other third-party import, arbitrary validator internal subpath, and validator import outside
that owner remains denied. It cannot import I/O, providers, handlers, credentials, readiness,
log sinks or policy evaluators. Server composition alone injects
live authority, root, action, correlation, idempotency, handler and budget ports. Generic types do
not reference the server. Browser types remain JSON-safe BFF projections with no handlers,
Authority Envelopes, approval proofs, environment, credentials, filesystem handles or server roots.
No package or runtime scaffolding is introduced by #3411.

**#3409 catalog-B disposition (native-catalog composition).** `createNativeCatalogToolPort` and
`WorkspaceToolHost` exist and are unit-tested but were never wired into the CLI or server dry-run
compositions (`packages/keiko-cli/src/run.ts`, `packages/keiko-server/src/run-engine.ts`), which
still construct `DryRunToolPort` with no `bindToolCatalog`. This decision keeps it that way: both
call sites run their sessions with `AgentConfig.dryRun: true`, and `session.ts` binds a catalog only
when `dryRun` is false, so wiring `bindToolCatalog` there today would be dead composition — it could
never take effect without also flipping `dryRun`. Flipping it is out of scope for #3409 because
neither call site holds a server-validated Authority Envelope (ADR-0129/ADR-0138): the CLI is an
unauthenticated local process invocation and the server's `dispatchExplain` composition is a
read-only, single-model-call plan explainer with no bound/ready/offer/dispatch owner of its own —
that responsibility belongs solely to server composition under #3413 (D1's table, above), which has
not landed. Wiring a productive catalog here ahead of #3413 would let a bare invocation gain
executable tools outside any validated authority boundary, which ADR-0129's monotonic-authority
invariant forbids. The native harness therefore stays intentionally non-productive for these two
call sites: `DryRunToolPort` advertises the compiled `legacy-native@1` catalog projection for honest
discovery (`listTools()`, sourced from the real `keiko-tool-catalog` producer, never a restated
list) while unconditionally refusing every execution with a closed harness error, and its
`legacyDefinitions` constructor parameter — dead since no caller definitions could ever make it
productive — is removed. The productive path for these tasks remains the managed OpenCode runtime
(#3414) once #3413's binder exists; #3409 does not anticipate that work by pre-wiring a factory
nothing yet authorizes. `docs/architecture/governed-tool-migration.md`'s `cli-composition` and
`server-composition` rows, and the frozen inventory's identical "default dry-run remains
nonproductive" scope text, already record and gate-check this disposition (`checkInventoryProbes`
requires each row's `DryRunToolPort` probe substring to remain present).

### D2 — Identity and independent version axes

The normative version-1 table is [governed-tool-contract.v1.json](../architecture/governed-tool-contract.v1.json).
Its `owners`, `axes`, `interfaces`, `statuses`, `budgetDispositions`, `phases`, `bounds` and `consumers` sections are checked
by `check:governed-tool-contract`. Every interface lists its full field vocabulary and sole issue
owner; the rules below determine types, optionality and trust direction.

`ToolRef = {canonicalId, contractVersion}`. Canonical IDs match
`^keiko\.[a-z][a-z0-9]*(\.[a-z][a-z0-9]*)+$`; contract versions are positive safe integers.
Breaking input, output, effect, idempotency or cancellation semantics require a new version.
An alias matches `^[a-z][a-z0-9_]{0,63}$`, is unique within a profile including native extensions,
and never resolves outside that profile. Restricting identifiers to ASCII rejects confusables;
normalization must not silently turn rejected text into a different valid identity.

Profile and adapter dialect are `{id, version}`. Adapter runtime is `{id, version}` with an exact
pinned version, never a range or `latest`. Catalog revision, descriptor digest and projection digest
are distinct lowercase 64-hex SHA-256 identities. A change to any relevant axis invalidates bound
sets, offers, cursors and generated artifacts. Presentation aliases may remain across versions only
inside explicitly selected immutable profiles. A run pins all axes plus workspace identity/revision
and its server-held Authority Envelope; it cannot inherit a mutable catalog singleton.

Initial identity reservations (all version 1):

| Surface | Canonical identity | Profile-local alias disposition |
| --- | --- | --- |
| Legacy file read/list/scripts/command/patch proposal/application | `keiko.file.read`, `keiko.file.list`, `keiko.package.scripts`, `keiko.command.run`, `keiko.patch.propose`, `keiko.patch.apply` | Existing six aliases only in `legacy-native@1` |
| Managed path discovery/ranged read/changeset/verification | `keiko.workspace.discover`, `keiko.workspace.read`, `keiko.changeset.edit`, `keiko.verification.run` | Existing managed aliases in `managed-opencode@1` |
| Managed research/skill/child | `keiko.research.fetch`, `keiko.skill.invoke`, `keiko.child.run` | Absent from offers unless bound, ready and authorized |
| Local content search | `keiko.repo.search` | #3414 alone owns `keiko_repository_search`; H1 owns no alias |
| Managed Git status/diff/stage (with `unstage: true`, #3902 AC2) and delivery proposal (propose-phase only; the model never commits, pushes or opens a pull request directly) | `keiko.git.status`, `keiko.git.diff`, `keiko.git.stage`, `keiko.git.commit`, `keiko.git.push`, `keiko.git.pullrequest` | New `keiko_git_status`/`keiko_git_diff`/`keiko_git_stage`/`keiko_git_commit`/`keiko_git_push`/`keiko_pull_request` aliases in `managed-opencode@1` (#3386/#3387) |
| Shared approved-proposal redemption and CI observation | `keiko.git.execute`, `keiko.ci.status` | New `keiko_git_execute`/`keiko_ci_status` aliases in `managed-opencode@1`; execution redemption is gated on the existing VerifiedCommitService/draft-delivery approval channel, never on model authority alone (#3386/#3387/#3388) |
| Governed fetch and fast-forward pull (#3902 AC2) | `keiko.git.sync` | New `keiko_git_sync` alias in `managed-opencode@1`; the Git sync owner decides and executes it (ADR-0138 D3 item 5), below Full access only after the operator approves the exact call |
| Governed task branch (#3907) | `keiko.git.branch` | New `keiko_git_branch` alias in `managed-opencode@1` (input `name`); the Git kernel creates the branch at the current commit and switches the run to it, Full access without an ask, below it only after the operator approves the exact name |
| Read-only child read | `keiko.child.workspace.read` | New `keiko_child_workspace_read`; old `read_file` only in expiring old-digest profile |
| Editor | `keiko.editor.sessions`, `keiko.editor.snapshot`, `keiko.editor.navigate`, `keiko.editor.symbol`, `keiko.editor.search`, `keiko.editor.git`, `keiko.editor.edit`, `keiko.editor.changeset`, `keiko.editor.verify` | Existing nine aliases in versioned Editor profile; active subset is separately governed |

Different read contracts remain different identities; a profile cannot disguise a lossy transform as
equivalence. OpenCode V2 native `question` is an exhaustively declared native extension,
not a Keiko tool or compatibility exception. The clean-cut V2 integration (#3561) removes V1
`todowrite` from the runtime catalog, history projection, and controlled journey tool inventory;
planning stays in the agent conversation rather than an invented replacement tool. Qualification
still requires the complete governed read, edit, verification, and delivery inventory and its
real-model evidence. Arbitrary sidecar tool definitions remain transport data and cannot register
a descriptor, handler, effect or authority. The native OpenCode profile (ADR-0137 D10) registers
exactly Keiko's delivery tools (the Git, CI and verification entries above) through a generated
plugin built from the unchanged `managed-opencode@1` tool source: their definitions reach the
gateway as the same transport data as OpenCode's own, no descriptor, alias or digest changes, and
authority remains the facade request each call makes against the existing descriptors, handlers and
approval channel, never the advertisement. Codex remains disabled.

### D3 — Digest inputs and compatibility

The `digests` table enumerates exact field sets and distinct domains. For each digest use the
existing security producer over `canonicalise({domain, ...fields})`, then `sha256Hex`. Sort sets by
ASCII identity and reject duplicates before hashing; preserve semantically ordered arrays. Reject
undefined, non-finite numbers, prototypes, accessors, functions, symbols, cycles, unsafe refs,
unknown keys and inputs exceeding the table's depth/width/byte bounds before canonicalization.
Internal schemas retain their closed, bounded JSON Schema subset; unsupported dialect semantics
are incompatibility, never silently omitted keywords. #3406 owns that keyword allowlist and its
equivalence tests. Configured external MCP tools (#4081/#4089, PR #4093) use a separate explicit
JSON Schema dialect through `compileExternalCatalogSchema`: 2020-12 by MCP default, or an explicit
2019-09 or draft-07 declaration. Ajv validates the exact admitted schema, including optional fields,
open objects, schema-valued maps, unions, composition, local references and supported standard
formats. Defaults remain annotations; validation never inserts defaults, coerces values, removes
properties or prunes constraints. Gateway projections retain the admitted schema. Existing managed
OpenCode built-in projections retain their lossless closed/required-field invariant.

The server-owned `jira.draft` declaration also explicitly selects this existing standard dialect
to express its two closed input forms: either nonempty `items` alone or `draftId` and
`draftDigest` together. The same bounded compiler, argument validator and lossless gateway
projection apply; this does not add composition keywords to the internal subset. Stored draft
ownership, existence and current digest remain handler checks.

External schemas are untrusted metadata. Before either catalog compilation or the external MCP
SDK's argument/result validation, the shared contracts guard bounds the schema to 64 KiB, JSON
depth 16, 128 entries per container, 2,048 JSON nodes, 256 schema nodes and 2,048 expanded reference
work units. References must resolve locally through JSON Pointers and form an acyclic graph of
height at most 16; remote references, IDs/anchors, dynamic/recursive references and asynchronous
schemas are unsupported. Regex admission uses the existing conservative safety check plus an
explicit linear exception: one completely anchored ASCII character-class or character-escape
atom with at most one quantifier. Groups, competing repetitions and other unsupported regex
grammar do not acquire an exception. The `regex` data format is refused. Ajv's format support is
explicitly limited to date/time/duration, URI/reference/template, email/hostname, IP, UUID and JSON
Pointer formats; unknown keywords or formats fail closed. The compiler cache is bounded to 64
entries. These are compatibility limits, not claims to implement every JSON Schema extension.

Descriptor/projection/catalog digest inputs are local source declarations or admitted external
MCP tool metadata, **never tool arguments or results**. Description, transformed input/result schemas, effects/actions/policy references,
handler requirement, bounds, alias, profile, catalog revision and exact adapter identity all bind
the projection. Native extensions and accepted compatibility transforms bind it too. Generated
manifests expose IDs, versions, digests, bounds and enums; omit descriptions and schemas.

The request/cursor domains serve a different, transient binder purpose. Canonical arguments can
enter an invocation-scoped request digest only inside server memory; include a server nonce chosen once for that server-held idempotency binding, reused only for request comparisons inside the same binding. A new binding receives a fresh nonce. Same-key/same-arguments replay therefore retains the same request identity; low-entropy queries cannot be recovered from a stable public hash. Neither arguments, nonce nor
request/cursor digest enter the generated catalog or durable evidence. Opaque cursor tokens address
server-held entries; the catalog compiler never creates cursors or handles customer input. The request and cursor v2 domains include the captured consumer-scope digest:
workspace identity/revision for Coding, or the server-owned scope of another consumer.
An offer, admitted invocation and continuation must still match that scope. A newer
offer cannot refresh the scope of an invocation already in flight. These transient
in-memory cursors expire normally and do not migrate across server restarts. Consumer
scope fields are never accepted from model arguments or written to lifecycle evidence.


Compatibility entries are `{from, to, profile, adapter, transformId, ownerIssue, expiresAt,
removalIssue}` with exact versions/digests, an explicit direction and tested non-widening transforms.
No reverse or transitive compatibility is inferred. Maximum lifetime is seven days and the removal
checkpoint may end it earlier. Unknown, expired, downgraded or stale work cannot bind to latest.
Unsupported persisted bindings yield `invalid / recovery-required`; only a human-selected restart
creates a new binding/invocation. Rollback restores an exact compatible deployed artifact; it does
not reactivate expired aliases or replay uncertain effects.

The clean-cut OpenCode V2 profile uses closed, all-required custom-tool input objects. The
canonical descriptor declares these constraints, including nested objects; compilation preserves
them exactly and rejects open boundaries or optional arguments that this profile cannot represent.
It must not silently close a V1 open-object descriptor. The existing catalog/projection digests in
bound and offered activity-log evidence identify this changed descriptor set; handlers and authority
checks remain unchanged.

### D4 — Offer, dispatch and bounded data

`offer = profile intent ∩ representable ∩ bound-and-ready ∩ live-authority-eligible ∩ budgeted`.

The native OpenCode offer minted for one model request lives as long as that request can: its expiry is the
request deadline the gateway enforces for the model (the provider's `timeoutMs`) plus the bridge's
settlement grace, never a fixed constant. A fixed 30 s offer expired under a legitimately long
generation (a ~6k-token changeset call took 49 s), the response's calls bound against a dead offer as
`expired-compatibility`, and the run failed as if the model had emitted a malformed call
(2026-09-10). A response later than the deadline has already been aborted, so the deadline-derived
lifetime refuses nothing legitimate and admits nothing stale; the bridge logs the offer's remaining
lifetime at projection time so an expiry is reconstructable from the activity log alone.
For the shared server catalog binder, the existing consumer deadline and authority expiry jointly
bound the offer: `min(consumer.deadlineAt, authorityExpiresAt)`. This adds no grace or budget to the
consumer. Its former fixed 30-second offer also refused valid normal-Chat Jira responses when model
generation outlasted that lease (2026-10-29). The regression admits a response at49 seconds inside
a90-second turn and refuses arrivals at either admitted bound; no new deadline is created.
Capturing a bound advertisement or invocation binding copies and re-verifies only what can still
change. A catalog and projection that are deeply frozen (every reachable object frozen, data
properties only) cannot change once captured, so the gateway bridge keeps their identity and copies
only the offer, and the invocation binding reuses the verification and projection compiled for that
exact frozen pair; descriptors the catalog itself issued, deeply frozen at issue, skip
re-verification. The offer, its expiry and its tool subset are still captured anew on every request,
a frozen pair that failed verification is never remembered, and anything not deeply frozen takes the
full copy, bounds and verification path as before. Re-capturing the unchanged catalog on every Chat
tool round had made a long Jira turn copy and hash every descriptor dozens of times (#4173).
The one copy of a binding — catalog, projection and offer (`captureCatalogBinding`) — bounds each part by the
envelope limit for itself (262,144 bytes); the total is bounded by their sum, not by one bound across all
three. The projection is derived from the catalog and compared with its recompilation, so a single bound
across both would only halve what a catalog may hold: it refused a Chat's selection of two to twenty
natives in the round after the selection had been admitted. The gateway binds a round with this copy and
the Chat tool turn admits a selection with it, so the two cannot disagree; a selection the gateway could
not bind is refused as `selection-too-large` and the earlier selection kept. The limit that governs what a
model can take remains its context window, which the existing selection admission checks separately and
refuses with `budget-exhausted`.
An offer bounds admission, not the call it admitted: an invocation admitted under a live offer keeps
it through its own settlement, bounded by its descriptor's budget, the live authority, the workspace
revision and its handler's readiness, so an effect that starts after a long step or a human decision
is never refused merely because the offer that admitted it has since expired. Checking the facade's
30 s targeted offer against the clock refused every verification that ran longer (PR #3452).
A tool that waits in place for a human decision (the stage, commit, push and pull-request proposals
waiting for their approval, and the verification tool waiting for a package-script trust grant)
declares that wait in its settlement budget: its own work budget, the contract's one human-decision
wait (keiko-contracts `GOVERNED_TOOL_HUMAN_DECISION_WAIT_MS`) and the settlement grace. Every layer
such a call crosses derives its bound from that one declaration and outlives the layer before it:
the governed-invocation registry holds the call for the budget plus one grace, the sidecar tool
bridge admits it for the same, and the generated plugin client waits one grace and a margin longer;
a bridge deadline that stops a call leaves a `coding-runtime.tool-bridge` diagnostic naming the
deadline. A fixed 30 s default in the registry, the catalog and the bridge cut a waiting approval
off long before its own five-minute ceiling (F43/F44, PR #3452).
The governed Git read tools (`keiko_git_status`, `keiko_git_diff`) declare
`GOVERNED_GIT_TOOL_MAX_DURATION_MS` in `maxDurationMs`. A raw status is a
sequence of Git processes, and on a host with slow process creation (Windows with a real-time
scanner) a six-file status took 14 s, so the fixed 30 s default ended healthy work (#4491, W-4).
The same scan streams a whole tracked large file whose index stat no longer matches (a modified
6 GiB file at 10 MiB/s needs 614.4 s), so the reads share the bounded-lifetime budget of
`keiko.git.execute` below (eight hours) and the
call still ends earlier at the run's authority expiry, on Stop or on revocation. The former ten
minutes cut that read while execute already allowed it. Hang protection is unchanged where it
belongs: every Git process keeps its own sandbox timeout and the scan is bounded in paths and
bytes, so the budget only caps a runaway sequence of healthy reads.
Because the budget exceeds the sandbox default, these tools join the long-hold lane of the facade
and the bridge. When such a call ends under the run, the `git.runtime-action` line names the cause
(`deadline-exceeded`, `signal-aborted` or `authority-revoked`); the model-facing refusal is unchanged.
A redeemed git delivery proposal (`keiko.git.execute`: stage, unstage, commit, push, pull request)
declares `GOVERNED_GIT_TOOL_MAX_DURATION_MS` (eight hours, the longest run an Authority Envelope
can authorize, `MAX_RUNTIME_MAX_DURATION_MINUTES`) instead of the 30 s sandbox default. It runs many
git subprocesses, each bounded by its own command timeout (a large-file hash by its size-proportional
deadline) and cancelled by Stop or authority revocation, and the catalog deadline is the earlier of
that budget and the run's authority expiry, so the budget is only a runaway backstop. The fixed 30 s
ended healthy delivery on a loaded host and on Windows with slow git or antivirus scanning in a large
repository, and the later ten minutes still cut a healthy 6 GiB stage whose own hash deadline is
674.4 s (2026-11-24 work-ending-limits owner decision; fixed in 2026-11-27 and 2026-11-28 for #4491).
The workspace scans (`keiko_repository_search`, `keiko_workspace_discover`) declare the same budget
(`GOVERNED_WORKSPACE_SCAN_TOOL_MAX_DURATION_MS`): at 30 s a search of 100,000 files ended without its
answer (32 s on Linux, about 70 s on Windows). The walk is finite, Stop and revocation cancel it, and
the call still ends at the run's authority expiry. A scan waits for nobody, so it is the one tool
above the sandbox default that stays in the ordinary in-flight lane. The default for every other tool is
unchanged, and the bridge and client deadlines derive from this budget like any other. A call that
does hit a budget settles `timeout`/`deadline-exceeded` and its `tool-catalog.invocation-settled`
line carries `budgetMs`, the bound that fired. A git execute call with a budget above 30 s is counted in
the operator lane (`openCodeToolMayAwaitOperator`) rather than the ordinary in-flight lane, like every
tool whose budget exceeds the sandbox default except the workspace scans; that is intended. Facade and
bridge take the lane from that one predicate, never from the deadline alone.
A Chat write tool waits the same way: Jira and external MCP write descriptors declare their own work
budget plus the approval lifetime (`ATLASSIAN_ACTION_APPROVAL_TTL_MS`, sixty minutes since the
2026-11-24 owner decision, ten before) in `maxDurationMs`, and a read tool keeps its work budget (an
external MCP call the client's own 300 s ceiling plus the 15 s settlement grace since that decision,
so the client's own timeout answers first). A write budget of 90 s (Jira) or 60 s (MCP)
ended the turn while its approval card still offered a decision (#4173).
An approval-required action is eligible only when the current mode/envelope permits that action
and a valid approval channel can complete the existing approval protocol; listing is not approval.
All three ADR-0138 modes preserve monotonic authority and mode-independent hard denials.
Dry-run, unsupported and unavailable backends are readiness states, never productive availability.

A descriptor redeeming multiple operation kinds declares the union of their possible effects.
In particular, `keiko_git_execute` declares workspace-write, delivery-substrate and network-egress;
its selected stage/commit/push/PR handler still performs the exact per-kind authority check.
An incomplete shared effect floor cannot substitute for that conservative advertisement.

Before every dispatch, validate the exact offer/tool/version/projection and untrusted arguments,
then recheck current authority, root/revision, readiness, cancellation/deadline, budget and
idempotency. An argument rejection carries the schema's own account of the mismatch — the missing
required properties and the invalid properties as schema paths, undeclared properties as a count,
never the arguments — on the rejection line and in the one bounded correction the model receives;
a correction that only asked the model to "match the schema" let the same omission exhaust the
retry budget (2026-09-10). No model/browser/adapter field may override composition-owned fields. A revoked or
unoffered call cannot reserve an effect. The binder invokes existing handlers in process through
ports, not loopback HTTP. Missing/wrong handlers fail closed before advertising; loss after offer
returns `failed / handler-unavailable` or `handler-mismatch` without effect.

Bounds in the normative table are **maximum safety ceilings, not performance targets**. Each
handler/profile may tighten them; neither model nor adapter may enlarge them. The one reviewed
exception is the governed changeset edit, whose arguments are file content: its call and each of
its strings are bounded by the changeset cap of ADR-0125 D3 (`CHANGESET_EDIT_ARGUMENT_LIMITS`,
owner decision 2026-10-28), named by the contract (`toolArgumentLimits`) and honoured by the
descriptor, the capture and the history gate alike; the native file-content tools `edit`, `write`
and `patch` are captured under the same ceilings. The legacy patch tools `propose_patch` and
`apply_patch` (`keiko.patch.propose`, `keiko.patch.apply`) follow the same shared patch ceiling
(`GOVERNED_PATCH_MAX_BYTES`, owner decision 2026-10-29, #4110): their one `diff` argument and their
descriptor `maxArgumentBytes` are the changeset ceilings, and their model-facing result stays inside
the table's string ceiling by carrying the verdict, counts and at most 50 listed files, rejections
and conflicts, never the hunks or the normalized diff. Every other tool keeps the table verbatim,
and the table itself is unchanged. #2952 measures
performance and #3415 calibrates narrower catalog-specific thresholds. JSON object depth is root=1;
width is keys per object, byte bounds count UTF-8 serialization, and integer metrics are finite,
nonnegative safe integers. Input and output limits apply before parsing/allocation where possible.

The ceilings also bound the sidecar's durable record of a call. OpenCode persists each governed
call's arguments in its `message.part.updated.1` rows (`state.input` on every status, the raw
argument text `state.raw` while pending), and the fail-closed history gate that admits those rows
re-applies `TOOL_CATALOG_LIMITS` to them rather than its 4096-character metadata bound: a body the
catalog admitted cannot be refused by the record of its own dispatch. The per-pull history response
budget is derived from the same ceilings (the ordinary metadata rows plus eight catch-up calls of
three argument-bearing rows each, one of which may be a changeset-edit call at its own ceiling:
one whole such call fits a pull, a second per pull is outside the budget and fails closed). A 19 KiB `keiko_changeset_edit` patch — inside the 64 KiB patch
contract — was refused by the metadata bound on 2026-09-10 and the run ended `runtime-failed` on its
first edit, with a diagnostic naming only the digest of the event type; the refused part's closed
labels (type, tool, status, byte size, refusing gate) now travel in that diagnostic's `code`.

Repository search v1 is local lexical/literal/safe-regex/symbol search through the workspace owner.
It caps query characters at 200, hits at 50, file bytes at an inclusive 2 MiB, snippets at
512 bytes and result at 64 KiB. Discovery and scanning do not impose an arbitrary file-count,
depth or source-search time ceiling on the selected folder. An explicit request deadline,
cancellation and output caps still apply, with incomplete coverage reported explicitly. Source-search
waiting is separate from the model gateway's execution budgets. Each include and exclude list has at
most 32 globs of 200 characters. Yield after at most 32 candidates. Search must reject dangerous
regexes, honor cancellation during inventory and scanning, and report omitted coverage. Existing
`repoSearch` defaults of 200 hits do not widen the coding projection's 50-hit cap.

The governed repository tool declares the existing sandbox settlement budget explicitly. Its
server-private execution guard carries the catalog's effective deadline and clock, including any
shorter authority deadline; model arguments cannot replace them. Inside that invocation, the
handler reserves up to one second each for validated snippet projection and final bounded-result
settlement (at most one quarter of the remaining invocation for each phase). Reaching either soft
phase deadline returns already validated hits with `time-limit` and incomplete `timeout` coverage.
Optional semantic reranking is then skipped with `budget-exhausted` provenance so it cannot consume
the settlement reserve. A user cancellation, revoked authority, or the catalog's hard deadline still
withholds content. Direct searches without a caller deadline remain unlimited in elapsed time;
these settlement phases introduce no corpus file-count or source eligibility limit.

Recursive search does not require Git metadata. In an ordinary folder, directory names such as
`build`, `dist` or `generated` alone do not classify text documents as code noise; Git repositories
retain their coding-noise exclusions. Both scopes retain the same sensitive-path, containment,
symlink, binary and image denials. The ordinary Chat can search a connected folder; launching a
Coding Workbench write task still requires its existing verified Git workspace authority.

The policy mode is selected by Git metadata at the connected root (`.git`), not by a parent
directory or a nested repository. File eligibility uses the inclusive 2 MiB byte bound and
excludes image formats, including SVG, before decoding. Text is decoded as UTF-8 or detected
UTF-16; HTML also supports declared legacy encodings through the shared decoder. A byte-order
mark takes precedence over an HTML declaration. An unsupported explicit HTML encoding is an
`io-error`, not a silently excluded binary file. Decoded NULs, malformed text and an excessive
control-character ratio identify binary content; ordinary tabs and line endings remain text.
Default content scans and direct coding reads share the guarded UTF-aware binary-head inspection.
It reuses complete files of at most 4 KiB and rejects binary heads before full-file I/O. Larger text
receives its full decoder check after the head, with the same file snapshot required across reads.
Binary, image and oversized exclusions are policy decisions, distinct from incomplete search
coverage. The executable bounds table uses `null` only for the unbounded search file-count,
inventory-count and duration fields; query, file-byte and result-size bounds remain finite.

The governed model prompt describes the actual search result: bounded hits and
`truncationReasons`, without a continuation cursor. The agent refines a truncated search with a
more selective query or `includeGlobs`, reads the matched line window before editing, and cannot
infer absence from an empty result whose coverage is incomplete. Literal mode matches an exact
phrase; lexical mode searches concepts; symbol and safe-regex modes retain their explicit semantics.
Unreadable eligible files disclose `io-error`, including when other files produce valid hits.
Whole-scan binary, oversized, and unreadable counts are independent of the bounded omitted-path
sample. The existing handler settlement records the policy mode, applied low-value rescue,
coverage reasons and exclusion counts without queries or paths. Cancellation retains available
scan observations and labels unavailable progress explicitly rather than implying zero work.
`keiko_workspace_discover` stays path-only. Optional semantic reranking follows #3416/#2554 below;
its availability never gates recursive lexical search. The same prompt distinguishes existing-file
reads from new-file creation: existing edits bind the latest whole-file read digest; creation uses
a `/dev/null` source diff and the empty-content digest already owned by the changeset contract.

### D5 — Version-1 result, paging and recovery table

Exactly seven **terminal** statuses exist; `statuses` enumerates all reason/status pairs.
`none` is exclusive to completed results. `recovery-required` belongs exclusively to `invalid` and
only to the persisted-binding condition in `recovery`. No unavailable, unsupported, partial,
truncated, recovery-required or running status may enter this envelope.

| Field | Required shape and condition |
| --- | --- |
| `schemaVersion` | Literal `1`, all results |
| `invocationId` | Server-generated opaque ID, all results including pre-dispatch rejection |
| `toolRef` | Exact validated ToolRef, or `null` for requests rejected before identity resolution |
| `projectionDigest` | Exact bound digest, or `null` before binding resolution; never a model-supplied value |
| `status`, `reason` | Exactly one allowed pair from `statuses` |
| `effectStarted` | Boolean; false for pre-effect rejection, conservative true if an effect may have started |
| `metrics` | `{inputBytes, outputBytes, resultCount, durationMs}` bounded integers, no content |
| `page` | Completed only: `{truncated, reason, cursor}`; otherwise `null` |
| `data` | Completed: descriptor-schema-validated bounded JSON. `failed` / `provider-reported-error`: descriptor-schema-validated bounded JSON object. Otherwise `null` |

Managed providers may return an explicit structured error under `failed` /
`provider-reported-error`. It retains `page=null` and `resultCount=0`, requires the current bound
descriptor, and accounts for the exact serialized data bytes. All other failed, cancelled,
timed-out and rejected results keep `data=null`. Error data is consumer output, never Activity Log
evidence. This protocol status does not classify the remote mutation effect: a provider's closed
domain outcome may report an unknown effect or an acknowledged but unconfirmed result, and its
consumer must preserve that distinction and the durable dispatch record. The legacy string-returning
ToolPort adapter cannot emit this structured-error variant.

A completed empty result is valid and distinct from a failed search. `page.reason` is one of
`none`, `result-cap`, `byte-cap`, `file-cap`, `inventory-cap`, `time-cap`, `cancelled`, `oversized-file`,
`denied-file`, `stale-index`; reason `none` requires `truncated=false` and `cursor=null`. Every
incomplete result requires `truncated=true`. A handler can complete with partial data only **before**
authoritative cancellation/deadline settlement; afterward the binder discards it. A cursor is null
unless more safely repeatable work exists. No count may imply complete coverage when inventory was
capped. Error results carry no partial customer data.

Cursors are opaque random handles, capped at 4 KiB, expiring within five minutes; server-held
`CursorBinding` pins tool/version, invocation-scoped request digest, workspace identity/revision,
profile/projection, expiry, budget reservation, nonce and page sequence. Tokens are single-use;
consume/reserve atomically, reject tamper/replay/cross-root/stale revision, and reauthorize and
re-budget every page. Pages retain the original request identity and each receives a distinct reservation and exactly-one settlement receipt; neither cursor creation nor paging reuses a prior page charge. No filesystem path or query appears in the token. Restart invalidates
in-memory cursors instead of attempting implicit recovery.

### D6 — One invocation state machine, one independent outer run

The binder (#3413) owns `received → validated → reserved → running → settled`. Validation may
settle without reservation. `reserved` is the atomic server-owned approval/effect/idempotency and
budget reservation boundary; reserve before effect, then check cancellation/deadline again.
`running` means the one permitted effect may have begun. The outer harness (#3409) retains its
existing run/model/tool/command/wall-time counters, run AbortSignal and run terminal state.

The injected budget port returns an opaque `reservationId` for an `invocationId`; exactly one
`InvocationReceipt` carries `settlementId`, `budgetDisposition` (`committed`, `released`, `not-reserved`, `commit-uncertain` or `release-uncertain`),
`effectStarted` and terminal status. Pre-effect reservations release; started work commits its
charge even if cancelled/failed. Reservation and settlement are idempotent by invocation identity;
the harness consumes the receipt and never independently charges or terminalizes the invocation.
A returned commit/release acknowledgement permits `committed`/`released`; a thrown acknowledgement
produces `failed / budget-port-failed` with `commit-uncertain`/`release-uncertain`. Both require an
existing reservation; commit uncertainty requires `effectStarted=true`, release uncertainty requires
false. Neither permits another effect, a repeated accounting attempt, or compensating accounting.
The receipt reports uncertainty whether the port threw before or after changing its accounting.
A pre-reservation rejection carries `reservationId=null` and `budgetDisposition="not-reserved"`; it has no charge to release. Model/run counters remain outside this receipt. Budget-port failure before effect returns failed;
a failure after an uncertain effect cannot authorize retry and uses `effect-outcome-unknown`.

| Observation | Required transition/result |
| --- | --- |
| Pre-dispatch explicit/parent abort | `cancelled`, no effect or committed charge |
| Authoritative deadline reached | `timeout / deadline-exceeded`; check deadline before an explicit abort observed at the same clock instant |
| Mid-flight abort | Cooperatively abort; at most the already-started effect; settle once |
| Same in-flight idempotency key and same request | `busy / invocation-in-flight`, no second reservation |
| Same key, different bound request | `invalid / replay-conflict`, no effect |
| Completed key replay | Recheck exact binding and live authority, then return the immutable body-free receipt only; no cached result, second effect or charge |
| Malformed/oversize result before settlement | `failed / result-contract-failed`, data withheld |
| Throw/rejection before settlement | `failed / handler-failed` with structured sanitized diagnostics |
| Result arrives after settled | Discard content; one nonterminal observation may record the existing settlement ID |
| Cancellation arrives after settled | Ignore; no second terminal or effect |
| Restart with known terminal receipt | Return the existing receipt if exact binding and authority remain valid |
| Restart with a possibly started effect and no terminal receipt | `failed / effect-outcome-unknown`; no automated retry |
| Restart with unsupported/stale persisted binding | `invalid / recovery-required`, human-selected new invocation only |

The #3413 implementation reuses `CodingToolInvocationRegistry` for invocation payloads and bounded
cursor entries. Cursor identities occupy a reserved namespace that ordinary dispatch rejects;
issuing one never evicts an approved invocation. Both share the existing eight live entries per run,
2 MiB aggregate capacity and run revocation/zeroization. A cursor lives at most 30 seconds; an
invocation lives as long as the catalog may take to settle it (its descriptor's budget plus one
settlement grace, still capped by the authority's expiry), because one fixed 30-second life
cancelled the verification tool and every proposal waiting for an approval long before their own
budgets ended (PR #3452). A server-only
`dispatchPage` consumes the cursor and repeats current schema, workspace, compatibility, authority
and budget admission; the model receives only the opaque token. Handler output may contain only a
cursor minted by that invocation, and discarded/failed output invalidates its unpublished cursor.
Handler context exposes `pageSequence`, `createCursor` and the existing final-effect guard. The six
initial descriptor schemas do not acquire pagination arguments until their #3414 consumer migrates.

`keiko-tool-catalog` owns the single `keiko.tool-handler-set.v1` digest over `projectionDigest` and
the ordered immutable binding identities (`toolRef`, `descriptorDigest`, `handlerId`,
`handlerVersion`, `catalogAction`; absent bindings use null handler fields). The server binder and
portable harness adapters call that same owner. `createCatalogToolBinder` retains exact raw
descriptors even when projection compilation adapts schema syntax. Portable adapters must supply an
explicit per-alias handler attestation that matches the descriptor requirement and action; a
missing, duplicate, or mismatched attestation cannot advertise a ready binding. This identifies
declared composition; readiness, policy and effect eligibility are always live checks. Authority preview is non-consuming.
The injected budget owner provides availability, reservation, reservation revalidation, commit and
release; the binder owns no outer-run counters. A retained receipt does not recreate discarded
result data. Its replay eligibility checks current authority without consuming an approval again.

Exactly-one logical settlement does not promise exactly-once external effects across a crash.
An uncertain effect fails closed. No retry may hide that uncertainty.

**Production mounting (F8, #3413 closeout).** `createCatalogToolBinder`'s public `offer`/`dispatch`
pair is shaped for a model that first receives a compiled projection and dispatches back a
catalog-schema `{toolRef, projectionDigest, offerId, arguments}` invocation -- it is not, by
itself, a drop-in wrapper for `codingToolFacade.ts`'s existing dispatch path, which already
receives a validated, IPC-shaped `CodingToolActionRequest` with no catalog offer in front of it.
`packages/keiko-server/src/tool-catalog/catalogToolFacadeBridge.ts` is the composition-owned
bridge that actually mounts the real production catalog (the same
`createOpenCodeGatewayToolCatalogAdvertisement` catalog the model-visible schema is compiled from)
onto that path: `createRuntimeCodingToolFacade` (`codingToolAuthorityPort.ts`) resolves a real
catalog descriptor for each dispatched action `catalogIdFor` covers, and settles
success/denied/handler-failed around the existing governed delegate call using the same
`tool-catalog.invocation-started` / `tool-catalog.invocation-settled` operations, receipt shape and
body-free redaction this section describes -- without a second authority check (the existing
`CodingToolAuthorityPort` admission is reused verbatim as the dispatch's authority disposition,
never re-derived) and without moving the existing admission boundary. Coverage is every action with
a real, unambiguous production catalog descriptor: `discover`, `search`, `edit`, `verification`,
`egress` (`keiko.research.fetch`), `skill`, `child-agent`, `git`'s `status`/`diff`/`stage`
(`propose` -> `keiko.git.stage`, `execute` -> `keiko.git.execute`)/`ci` operations, and `delivery`'s
`commit`/`push`/`pull-request` intents (`propose` -> their own proposal tool, `execute` -> the one
shared `keiko.git.execute` redemption tool regardless of which intent is being redeemed). An action
request this bridge does not cover -- `read` (below), `command` (no catalog descriptor yet) and `connector` (available only after provider descriptors and handler bindings are admitted under ADR-0181), `git`'s low-level `read`/`write` operations, `delivery`'s
`merge` intent (no proposal tool models it) and a `delivery` request with no `phase` (not
model-facing) -- keeps its exact prior dispatch behaviour AND now records one body-free
`tool-catalog.dispatch-unbound` line (the dispatched `action` only) instead of running with zero
catalog evidence, so an operator reading the activity log can always tell "not catalog-covered"
apart from "the catalog silently dropped this call". `read` is the one action with a real 1:1
catalog tool (`keiko.workspace.read`) left deliberately uncovered: the catalog's model-facing schema
requires `startLine`/`maxLines` (`opencode.ts`'s `readSpec`, matching the real wire schema in
`opencodeToolSchemas.ts`, which already requires both) while `CodingToolActionRequest`'s `read`
variant keeps them optional for internal callers outside this work's reach
(`codingToolIpc.ts`'s `readRequest` parser, `opencodeRuntimeAdapter.ts`); binding it without a
verified-safe default for every internal caller would risk silently changing read-window bounds, so
it is reported rather than guessed. Widening to the full offer/dispatch cursor and
idempotency-registry machinery the rest of this section describes remains open follow-up work.

The bridge does not, however, re-derive its own exception vocabulary alongside `CatalogInvocation`'s
(`catalogToolSettlement.ts`). It reuses the same lower-level primitives `catalogToolRuntimeAuthority.ts`
exports for exactly this purpose, independent of the offer/dispatch negotiation the bridge cannot
reuse: `CatalogDispatchFault` (the one exception type that carries a settled `status`/`reason` pair
out of a dispatch) and `catalogBudgetOperation` (the wrapper that turns a throwing budget-port call
into a `CatalogDispatchFault("failed", "budget-port-failed")` instead of an unclassified error). A
budget denial throws `CatalogDispatchFault("denied", "budget-exhausted")` -- the identical fault a
`CatalogInvocation.reserve()` denial raises -- so `codingToolFacade.ts` branches on one exception
class regardless of which settlement path produced it, not on a bridge-local error type. The bridge
also mirrors `CatalogInvocation.account()`'s discipline of accounting a reservation exactly once:
a commit failure after a successful handler run settles as `budget-port-failed` /
`commit-uncertain` (the same canonical `ToolBudgetDisposition` values `CatalogInvocation` emits) and
fails the call closed, rather than additionally calling `release()` on a reservation whose true
state the failed commit already left uncertain. The bridge also mirrors `executeInvocation`'s
(`catalogToolDispatch.ts`) guarantee that a failure BEFORE reservation is never silently unlogged:
if the budget port's `available()` or `reserve()` call itself throws, the bridge settles a
`failed`/`budget-port-failed` terminal record (`reservationId=null`,
`budgetDisposition="not-reserved"`) before rethrowing, exactly as it would for a handler failure
after reservation -- a pre-reservation budget-port exception used to propagate with zero
`tool-catalog.*` evidence even though the call still failed closed to the caller. What remains
genuinely unshared between the two implementations is the offer/dispatch/cursor/idempotency-registry
state machine itself -- the part that requires a prior `offer()` and a catalog-schema `arguments`
object neither of which `codingToolFacade.ts`'s already-parsed `CodingToolActionRequest` carries --
not the fault-shaping or accounting discipline, which are shared.

**Decision recorded (#3413 F8 review, finding b1-1).** `catalogToolFacadeBridge.ts` remains the one
production dispatch owner; `createCatalogToolBinder`/`CatalogInvocation` and their offer/dispatch/
cursor/idempotency-registry state machine are kept as an independently-tested reference
implementation of this section's full contract, not deleted, but are never wired into a production
composition -- reshaping either side to fit the other would reintroduce the exact shape mismatch
this section already documents, and AGENTS.md section 5 forbids growing a second parallel dispatch
path regardless. Acceptance criteria that need real production behaviour are closed inside the
bridge's own construction and dispatch path instead: a canonical id `catalogIdFor` maps a request to
but the composed catalog does not contain fails closed with a real `tool-catalog.bind-unavailable`
line (readiness `unavailable`, reason `unknown-tool`) instead of running the action unbound;
`CatalogFacadeBridgeInput.catalog` accepts a `() => ToolCatalog` provider in addition to a static
value, and `dispatchCovered` re-derives the projection identity from it before every dispatch,
settling `invalid`/`projection-mismatch` the moment a live catalog source drifts from what was
compiled at construction (a static catalog, today's only production wiring, cannot drift and this
check is a guaranteed no-op for it); and every dispatch races the handler against
`descriptor.bounds.maxDurationMs`, settling `timeout`/`deadline-exceeded` when the deadline wins and
quarantining (`tool-catalog.completion-discarded`) a handler resolution/rejection that arrives after
that settlement instead of double-settling or silently dropping it. `busy`/cross-process-restart
dedup, opaque cursors, and a result schema/size bound before `completed` remain genuinely open: they
need, respectively, the same `CodingToolInvocationRegistry` idempotency discipline
`codingToolFacade.ts` already applies to `edit` extended to every catalog-bridged action family, a
registry threaded into the bridge from its composition layer plus a page/cursor-shaped return
contract on the `search`/`discover` domain handlers, and a verified-safe result contract for each of
the ~9 covered action families individually -- each is a composition or domain-handler change
outside `catalogToolFacadeBridge.ts`'s own write scope, not a gap this file can close by itself.

### D7 — Phase-valid activity evidence

The `phases` table freezes operation names for #3412's existing generator; it is not a second
operation catalog or a runtime emission claim. #3412 produces generated provenance/fixtures;
\#3413 emits and analyzes those operations. Projection/readiness events have correlation,
catalog/profile/projection identity and readiness; they do not invent invocation IDs. Started
records use `state="started"`, `reason="none"` and a reservation ID, **no terminal status**.
Terminal records require the result pair and settlement receipt, including `reservationId`
(null only with `budgetDisposition="not-reserved"` before reservation). A discarded completion references
the prior settlement and reason `late-completion`; it is not a second terminal.
For a terminal rejection before tool identity resolution, `toolRef=null` records that absence
without inventing an identity. This requires a non-completed status, `effectStarted=false`,
`reservationId=null`, and `budgetDisposition="not-reserved"`. Started/discarded events and
completed or reserved invocations require the exact resolved ToolRef. The bound lifecycle
projection remains the server-owned identity even when a caller supplied an invalid projection.

Only `evidenceAllowed` fields can enter durable lifecycle evidence. `frames`/`causeChain` use the
existing dist-anchored sanitized stack producer, never free text. Errors require a closed existing
`errorKind`, sanitized structured frames/cause chain and correlation. Query/path/snippet/symbol/
file content and all other `evidenceForbidden` fields are rejected, including nested fields.
Opaque IDs must come from trusted composition, not be arbitrary customer strings in an ID slot.
The only fallback correlation is `UNKNOWN_CORRELATION_ID`.

Lifecycle validation runs before the existing log redactor. The primary activity-write attempt
precedes any auxiliary sink. Injected sink failures use the same structured diagnostic operation
`tool-catalog.lifecycle-sink-failed` and closed sources `tool-catalog-lifecycle-primary` or
`tool-catalog-lifecycle-auxiliary`; an auxiliary exception cannot suppress the primary attempt.
Physical file-write failure retains the existing independent stderr warning. Redactor omission of
null reservations and empty diagnostic arrays is interpreted only under the exact terminal
accounting contract; a missing event is never manufactured from those field rules.

With a healthy primary sink, one logical terminal has at most one primary durable-write attempt.
An auxiliary failure cannot suppress that attempt. Primary failure preserves ADR-0173 sequence
gap and independent stderr warning; support analysis reports unknown, never fabricates a terminal.
Transient UI/child event sinks and a sink persisting only run terminals do not satisfy this contract.

### D8 — Raw-coordinate lane and delivery dependency

Search-hit revalidation reuses the scan's physical-line normalization, including CRLF stripping
for matching, and supplies the same source classification to natural-language matchers. Excerpt
coordinates and redacted output remain tied to the unchanged raw source's physical lines; the
projected snippet folds CRLF terminators into LF, so a CRLF copy returns the same snippet as its
LF copy (#4439). Line-ending differences alone cannot turn a verified hit into a source-change
failure.

ADR-0165 D2/D3 define the prerequisite lane: only workspace code computes coding-search raw
coordinates through its existing guarded reads; snippets are separately redacted afterward. A
coding server handler cannot select `contentLane`, import the raw reader, or publish raw text into
evidence. The existing Editor search route keeps its exact lane selector. The public-barrel bypass
is now rejected by the import-policy AST gate even when the lane value is a variable or shorthand.
The negative fixture is an architecture proof, not a productive H1 implementation.

The owner-selected delivery route consolidates #3411, H1 and the mandatory catalog children into
existing PR #3394. The #3411 architecture and negative gates are verified before their consumers
change shared contracts. H1 then supplies the non-advertised typed workspace/server handler,
readiness and tests under #3386; only #3414 owns its later model-visible projection. This producer
order does not require a separate dev merge, another PR or closure of #3386.

The durable H1 handoff uses `H1Provenance`: `schemaVersion`, `integrationPr` (#3394), `sourceHead`
(the final signed PR source commit), `treeDigest` (the SHA-256 identity of the dependency-derived
H1-owned source closure), `verificationRef`,
`reviewRef`, `catalogRevision`, `profile`, `projectionDigest`, `handlerSetDigest` and `currentHead`
(GitHub's dev-reachable merge commit). Verification and reviewer acceptance reference the actual
producer source and its prerequisite #3411 contract. Before integration, the consumer verifies
producer-to-consumer ancestry and the owned source contents with existing Git identity and evidence
helpers. Later producer changes invalidate earlier verification or review acceptance and require a
fresh checkpoint. A branch name, uncommitted tree, issue status, unrelated green check or assumed
cherry-pick is insufficient. No placeholder reference qualifies a consumer.

PR #3394 was squash-merged to `dev` as `96188897e245d8fa5f02949e8655854ad08a7e86` from final
signed source `41aeca96072d30de30d6bf84e1102c1efece65b3`. Squash integration deliberately does not claim
commit ancestry between those identities. The postmerge receipt instead binds both commits to the
same complete Git tree `69523c6020188993fa26368a7a58570b80825847`, re-derives the owned-source
digest at the dev-reachable merge, and pins the source-head required checks and settled GitHub
review threads. The final source refresh was required because the dependency-derived H1 closure
grew after the earlier intermediate checkpoint. The verification and review receipts are body-free,
exact-schema JSON whose bytes are SHA-256-pinned by `H1Provenance`; extra fields, incomplete checks,
unresolved current review threads, identity drift, or a mismatched merge tree fail closed. H1
provenance survives removal of the temporary pending-H1 migration entry, is independently
revalidated by #3415, and never enters a semantic projection digest. #3390 consumes the retained
closeout reference before live qualification. The temporary entry is now removed from the generated
migration document. `GOVERNED_TOOL_CONTRACT_PINS.h1Provenance` retains only the landing identities
and dependency-closure seeds required for permanent validation; it is not a migration row or a
runtime authority input.


## Migration, verification and consequences

The [migration and threat matrix](../architecture/governed-tool-migration.md) freezes bilateral
ownership and deferred scopes. #2958 had already removed the unmounted `autonomousDeliveryPolicy.ts` stack from the integration
branch. Its historical inventory row is retained; the migration pins the reviewed removal
commit and verifies absence of the old source, and current authority-port, shared monotonic-policy and mounted
Git-delivery owner probes. Missing owners, restored scaffolding and changed migration mappings fail
closed. The machine table contains these reproducible file/token probes, complete producer/consumer
interface mappings and negative consistency tests. #3406 extends the existing migration checker
and introduces the finite shrink-only duplicate register; #3415 expands it and removes all parallel definitions and the
sole #3409 compatibility bridge. #3411 neither scaffolds that runtime nor claims packaged/live
qualification from documentation fixtures.

The #3406 producer is the pure `keiko-tool-catalog` package (contracts/security dependencies only).
It generates `tool-catalog-manifest.v1.json` from validated immutable descriptors and profiles,
and separately generates `tool-catalog-migration.v1.json` for the frozen 43-source inventory.
The existing gateway `report_readiness` probe is classified separately only at its exact file,
function, alias and closed `status=ok` schema; it is not a governed dispatch tool or a 44th legacy
source. Negative tests reject changes to that classification. Initial projections preserve the
six legacy handlers; H1 remains unadvertised until its binding and migration are implemented.

Content verification and projection compilation are clock-free and prove identity, not current
compatibility eligibility. Catalog construction compares actual prior/current descriptors and a
supplied reference time. The #3413 invocation owner must select the exact directional mapping,
profile and adapter and call the exported compatibility-time validator with its trusted clock on
every invocation. A digest, a previous successful invocation or a generated migration record
cannot authorize an expired or mismatched binding.

Every later implementation must update this decision and the table if verified safe code requires a
contract correction. An incomplete owner, axis, status, bound, interface field or consumer mapping
fails the architecture consistency gate. Runtime conformance, performance and live-model proof
remain #3415/#3390 delivery criteria. This imposes explicit migration work but prevents silent
schema drift, false readiness and competing authority systems.

## Amendment — post-landing producer changes carry their own owner-issued checkpoint (PR #3452, 2026-09-10)

The durable H1 records (`h1-provenance.v1.json`, `h1-producer-checkpoint.v1.json`) certify the
producer identity that landed with #3394. Their identity check compared that historical identity to
the CURRENT producer, so every later producer change — however well verified and reviewed — could
only be admitted by rewriting a historical record. Producer changes still require fresh verification
and review evidence (this ADR, D3); that evidence now has a durable place that does not rewrite
history.

`docs/architecture/tool-catalog-producer-lineage.v1.json` is an append-only lineage of owner-issued
producer checkpoints. Each entry names the identity it replaces (`predecessor`), the identity it
introduces (`catalogRevision`, `projectionDigest`, `handlerSetDigest`), the source commit and
integration PR that carry the change, a closed `reason`, and two SHA-256-pinned receipts under
`docs/qa/evidence/tool-catalog-producer-<sequence>-{verification,review}.v1.json`: a passing
deterministic managed verification of the producer at that source commit, and an independent
source-and-evidence audit that accepts every stated criterion. `producerLineageFailures`
(check-tool-catalog-conformance.mjs) is the one identity check for both H1 records: the recompiled
current producer must equal the record's identity, or be the last identity of a lineage whose first
entry continues exactly that identity, with consecutive sequences, each entry continuing the one
before it, and every receipt bound to its entry. A producer changed again without a new entry fails
`lineage stale`; an entry that does not continue the record fails `lineage broken`; a receipt
edited after pinning fails `stale receipt`. Without a lineage file the check reports exactly the
historical mismatch it always did.

An entry is issued by the owner, never by the change it certifies (review finding on PR #3452,
2026-09-11). Each receipt must carry an `evidenceRef` in the H1 receipts' form, bound to the entry's
integration PR at its own source commit: the required checks for the verification receipt, the review
threads for the review receipt. The source commit must resolve to a real commit and tree, must be an
ancestor of the commit being checked, and the last entry's source commit must still hold the producer
source (`packages/keiko-tool-catalog/src` unchanged since it). An unresolvable commit fails; it is
never tolerated. The first entry recorded on PR #3452 was self-issued with agent-written receipts and
no external evidence, and was withdrawn: the derived verification budget stays uncertified until the
owner issues an entry that meets these rules.

## Amendment — approved-skill discovery is a catalog descriptor over the approved skill catalog (PR #3452, 2026-09-11)

Issue #3417 makes approved skills discoverable without moving skill state, bodies, credentials or
execution authority into the catalog. The OpenCode profile registers one more descriptor,
`keiko.skill.discover` (alias `keiko_skill_discover`): it takes no argument, reads the workspace,
is idempotent and read-only, carries the sandbox default budget and names its own handler,
`opencode-skill-discovery-port`. That descriptor and its projection are all the catalog owns. The
server-approved skill catalog (`coding-runtime/skillCatalog.ts`) stays the one authority for skill
state and the governed skill handler (`productionAuxiliaryPorts`) the one authority for effects; no
second registry, index or policy path exists.

- **Closed projection.** A discovery answers with `SkillDiscoveryResultV1` (keiko-contracts
  `coding-skill-discovery`): per skill its pinned id, version, a SHA-256 of its canonical
  definition, one closed category, a sorted, bounded set of capability ids the compiled catalog
  holds, the profile range it is compatible with and a closed readiness state. There is no
  free-form field, and the facade refuses a listing that leaves the contract.
- **One readiness decision.** Discovery and invocation apply the same decision: enabled,
  compatible with the bound profile, a mounted handler for the category, a live authority that
  still allows the workspace read, and budget for the one delegated read, which the authority
  answers without reserving it (`delegationFits`, `canChargeDelegatedRead`). The model sees only
  the ready skills it may invoke now: implicit ones, or one the operator's turn requested.
- **Atomic invalidation.** The skill catalog changes only by admitting a whole next set: one frozen
  snapshot with one new revision and digest. Installing, removing, updating, disabling or revoking
  a skill each invalidate the prior digest. A run is bound to the digest of its last discovery; an
  invocation after the catalog changed is refused as `skill-discovery-stale` until the model
  discovers again, every invocation re-checks readiness before its effect, and one whose entry was
  replaced while its read ran is refused as `skill-changed`. The catalog holds one version per
  skill and at most 32 skills, so a downgraded or confusable id cannot sit beside the approved one;
  replay and cross-workspace protection stay with the dispatch identity, offer and workspace
  revision described above.
- **Availability.** Both skill tools are absent together (#3414-AC9) unless an approved skill is
  enabled, compatible and handled for the run.
- **Evidence.** Each discovery writes one `coding-runtime.skill-discovery` line: the run, the
  catalog revision and digest, the approved and listed counts, the unavailable counts per closed
  reason and the duration — never a skill body, path, prompt, argument, output or credential.

## Semantic reranking of the governed repository search (Issue #3416)

`keiko.repo.search@1` answers lexically and may then be REORDERED by the repository index the
operator already built. The rerank is a property of the governed port, not a new tool and not a new
mode: the model-visible descriptor, its input schema and the shared result schema are untouched, so
the catalog revision and the projection digest do not move.

It happens above the handler, never inside it. The handler owns the editor lane -- raw bytes, real
line and column coordinates -- and `repoSearch.ts` refuses to open a semantic session on that lane
by design (ADR-0165): file text reaching an embedding provider is an evidence-lane egress path. What
the index is handed here is the hits' already-redacted excerpts, the same text the result hands the
model, and only the operator's query is embedded; the repository's own content was embedded when the
operator indexed the pod.

The result discloses which order it is: a ranking, the index identity, its freshness, the hits placed
and left, and one bounded reason when no rerank happened. A rerank that cannot happen -- no bound
index, no provider, no fresh candidate, a failed index query, no authority or budget -- returns the
deterministic lexical order with that reason attached, never an error. Whole-request cancellation
and timeout stay terminal and perform no fallback and no further model call.

Two of those disclosures are structural, and the contract refuses a record that breaks either. A
ranking other than `lexical` must name the index it read -- a record saying in one breath that an
index answered and that none was read is a self-contradiction, so a lease that cannot name its index
discloses the stated lexical order instead of an index the operator could not identify. And an order
the index placed no hit into is lexical whatever the index returned: a provider answering with stale
or unknown coordinates leaves the handler's own order in place, and naming a rerank there would
misstate what the operator is reading.

The operator sees the same projection through the run's authenticated app-session channel
(`GET /runs/:runId/skills`, ADR-0141), with the readiness the catalog can tell on its own; nothing
of a skill's body, path, prompt, argument or output reaches either surface.

The descriptor is a producer change, and no lineage entry admits it yet. The one entry issued in
this pull request was withdrawn (1.4: the owner issues an entry, never the change it certifies),
and the owner issues the next one once, for the final producer of PR #3452. Until then the
producer-identity conformance cases and the catalog performance evidence stay red on that pull
request, as its description states.

## Version History

| Version | Date | Change |
| --- | --- | --- |
| 1.10 | 2026-11-01 | D4: capture reuses deeply frozen catalogs, projections and catalog-issued descriptors by identity and captures only the offer anew; non-frozen input keeps the full copy and verification (#4173). |
| 1.9 | 2026-10-29 | D4: the legacy patch tools `propose_patch` and `apply_patch` follow the shared patch ceiling of ADR-0125 D3 (`GOVERNED_PATCH_MAX_BYTES`, #4110); their descriptors move (argument bound), so the `legacy-native@1` catalog revision, projection digest and the manifest were regenerated. |
| 1.8 | 2026-10-23 | The native OpenCode profile registers Keiko's Git, CI and verification tools through a generated plugin so a native run delivers through the existing facade, approval channel and verified-commit path (ADR-0137 D10, #3897); D2 holds unchanged, since the tools are the `managed-opencode@1` entries' own source, no descriptor, alias or digest moves, and an advertisement still binds no handler, effect or authority. |
| 1.7 | 2026-10-23 | The native OpenCode profile (ADR-0137 D10, #3897) advertises the runtime's own tools to the provider as a bounded `native` advertisement forwarded verbatim and bound by name only; D2 holds unchanged, since no runtime-supplied definition registers a handler, effect or authority, and the governed catalog keeps serving the mapped profiles and every other product surface. |
| 1.6 | 2026-09-12 | Semantic reranking of the governed repository search runs above the handler on the evidence lane's redacted excerpts, moves neither the catalog revision nor the projection digest, and discloses a body-free provenance whose non-lexical rankings must name their index and whose unplaced orders stay lexical; whole-request cancellation is terminal (#3416, PR #3452). |
| 1.5 | 2026-09-11 | Approved-skill discovery: the catalog owns only the `keiko.skill.discover` descriptor over the server-approved skill catalog, with one readiness decision, atomic invalidation and a closed, body-free projection (#3417, PR #3452). |
| 1.4 | 2026-09-11 | Lineage entries are owner-issued: receipts carry evidence refs bound to the integration PR at the entry's source commit, which must resolve, precede the checked commit and still hold the producer; the self-issued first entry was withdrawn. |
| 1.3 | 2026-09-10 | Post-landing producer changes are admitted through an append-only lineage of owner-issued checkpoints with pinned verification and independent-review receipts; the H1 records keep their historical identity (PR #3452). |
| 1.2 | 2026-09-10 | D4: the catalog ceilings also bound the arguments recorded in the sidecar's durable tool-part rows and derive the history response budget; a refused part row is named body-free in the reconciliation diagnostic (PR #3452). |
| 1.1 | 2026-09-09 | Record the completed #3394 squash-delivery semantics: final signed source and dev-reachable merge are distinct identities with equal complete Git trees; pin exact-schema required-check and review-settlement receipts and the refreshed owned-source closure (#3414, #3415). |
| 1.0 | 2026-09-04 | Accept the governed-tool ownership, pure package boundary, version/digest/result/state/evidence contract and workspace-only coding raw-coordinate lane (#3411); implementation belongs to the named delivery owners. Consolidate delivery into owner-selected PR #3394 with reviewed producer checkpoints instead of dedicated dev merges. |


### Native alias correction in Chat (2026-11-06, PR #4276)

An unknown native function name is never bound or executed. When the current catalog, projection
and offer still validate, the existing Chat turn may spend its single correction allowance to show
a fixed protocol instruction containing only current offered aliases (at most 128 names and 8192
UTF-8 bytes). The model must issue a new valid call; Keiko never guesses a closest name or replays
arguments. This correction does not make the gateway error retryable and grants no provider retry.
The next call still enters ordinary authority and caller-budget admission. A second unusable round
without tool progress ends with nonretryable `GATEWAY_MALFORMED_TOOL_CALL` (HTTP 502); the human turn
is retained. Invalid catalog identities, altered offer bindings, expired metadata and OpenCode's
separate native-extension transport retain their hard refusal and never receive spelling guidance.
