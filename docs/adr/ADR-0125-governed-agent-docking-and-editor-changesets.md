# ADR-0125: Governed agent docking and editor changesets

## Status

Accepted (Issue #2114, 2026-07-09).

> **Ordinary Editor retirement (owner decision, 2026-10-03).** As recorded in ADR-0061, the
> normal Editor no longer acts as an agent bridge or accepts Chat code proposals. Shared governed
> changeset execution remains for its independent active consumers. This retirement does not
> change the separate Coding Workbench or its headless bridge.

> **One patch cap (owner decision, 2026-10-29, #4110).** Every patch path takes its per-patch byte
> bound from the single contract constant `GOVERNED_PATCH_MAX_BYTES` (8 MiB), not only the editor
> changeset: D3 below records the decision, replacing the earlier position that the other
> workflows keep 64 KiB.

> **Amended by [ADR-0138](ADR-0138-monotonic-product-wide-autonomy-semantics-and-code-task-terminology.md).**
> D1's mode policy matrix and the **Approve for me** label are superseded: `supervised-coding` is
> displayed as **Supervised workspace**, `governed-assist` workspace-contained mutations are
> approval-required at every risk, and supervised external-file/internet effects are
> approval-required at every risk. Docking, transaction, budget, and review mechanics remain in force.

## Amends

This decision supersedes in part the stale review, mutation-owner, action-set, and autonomy-mode
semantics in ADR-0058, ADR-0059, ADR-0060, ADR-0061, ADR-0062, and ADR-0124. Their unaffected
containment, concurrency, queueing, browser ownership, audit, Authority Envelope, and evidence
decisions remain in force.

ADR-0125 was allocated after refreshing `origin/dev` and checking all open pull requests on
2026-07-09. `origin/dev` ended at ADR-0124 and there were no open pull requests claiming ADR-0125.

Epic #2091 trust-path hardening (2026-07-10) additionally binds browser decisions to a random,
memory-only bridge capability whose digest is held by the live session registry. A browser-reviewed
changeset commit requires that valid live bridge lease and a current matching snapshot. An already
authorized Coding Workbench workspace changeset instead uses the server-owned runtime mutation
lease and current run-root capability described in D3. Both paths retain complete applicable
version/hash counterparts, dirty checks, and disk revalidation before the atomic transaction. This
does not add per-action approval or change the three-mode policy.

Issue #2121 (2026-07-10) wires that policy into the existing editor-agent decision path. An
Authority reference remains an opaque run id plus envelope digest; no caller-supplied mode is
trusted. The server resolves the full validated envelope from a bounded registry, revalidates its
workspace, expiry, deployment ceiling, action classes, and digest, derives deterministic action
risk, and composes the baseline editor security decision with the central matrix using
stricter-wins. The registry also enforces elapsed runtime, cumulative tool-call, and cumulative
patch-byte budgets atomically for admitted editor actions.

Issue #2298 (2026-07-11) amends that mapping for bounded, local repository queries. `queryGit` uses
a dedicated editor `workspace-read` effect mapped to the existing Workbench `workspace-read` /
`workspace-contained` vocabulary at low risk. It is therefore non-exempt: a valid Authority
Envelope is required and the existing tool-call and elapsed-runtime budgets are reserved. The read
remains workspace-contained and sensitive-path-gated, performs no Git mutation, is not an external
or delivery effect, and requires no delivery approval. Its additive audit target metadata is a
bounded basename and server-computed SHA-256 path hash; the full path is omitted and contracts do
not compute the digest. The shared action-class mapping is consistent with ADR-0129's product-wide
authority rule and introduces no parallel editor-local envelope.

Epic #2091 closeout makes registration of the same run-id/envelope-digest pair idempotent without
resetting registration time or cumulative usage. Runtime- or usage-exhausted records remain denied
until envelope expiry or explicit revocation, so re-confirming identical authority cannot restart a
budget.

## Context

Keiko has two compatible foundations that now need one docking contract: the Coding Workbench's
three machine autonomy values and Authority Envelope, and the editor-agent route/session/bridge
control plane. Earlier editor ADRs assumed every content mutation required a per-patch browser
review and that the browser was the only mutation owner. ADR-0124 also described
`governed-assist` as read-mostly and unable to write or execute commands. Those assumptions are no
longer the product policy.

The corrected policy exposes Codex-like user modes while preserving the existing machine values.
Normal workspace-contained edits, saves, and commands are allowed in every mode. Approval varies
by resource scope and risk; it is not a blanket save prohibition. The Authority Envelope,
deployment ceiling, workspace containment, deny lists, secret-exfiltration prevention, platform
restrictions, and delivery controls remain independent gates.

The epic's ordered children apply this decision across policy evaluation, producer tools, server
transactions, Monaco reconciliation, and review UI behavior.

## Decision

### D1 - One tri-state policy over the existing three modes

The machine values remain exactly:

- `governed-assist`, displayed as **Ask for approval**
- `supervised-coding`, displayed as **Approve for me**
- `autonomous-delivery`, displayed as **Full access**

The exact descriptions are contract data in `CODING_WORKBENCH_MODE_POLICIES`. No second mode or risk
taxonomy is introduced. Policy reuses `CodingWorkbenchApprovalRisk` (`low`, `medium`, `high`,
`critical`) and adds only the closed resource scopes `workspace-contained`, `external-file`,
`internet`, and `delivery` plus the effects `allowed`, `approval-required`, and `denied`.

The complete mode policy is:

| Mode | Workspace-contained | External-file | Internet | Delivery |
| --- | --- | --- | --- | --- |
| Ask for approval | all risks allowed | all risks approval-required | all risks approval-required | all risks approval-required |
| Approve for me | low/medium allowed; high/critical approval-required | low/medium allowed; high/critical approval-required | low/medium allowed; high/critical approval-required | all risks approval-required |
| Full access | all risks allowed | all risks allowed | all risks allowed | all risks approval-required |

The legacy class ceiling is corrected consistently for all three modes: every
`CODING_WORKBENCH_ACTION_CLASSES` value is class-admissible, and `allowsWorkspaceWrites`,
`allowsCommandExecution`, and `allowsDeliverySubstrate` are true. These booleans mean an action can
be represented and evaluated; they do not mean it is pre-approved. The tri-state resource
evaluator, not the legacy class gate, determines whether external-file, internet, or delivery work
needs approval. The editor-agent route adopts that evaluator through the composition in D5.

Independent gates combine with **stricter wins**: `denied` is stricter than `approval-required`,
which is stricter than `allowed`. Missing, invalid, or expired authority; unsupported actions;
secret exfiltration; and platform restrictions are denied regardless of mode. Invalid, expired, or
consumed one-use approvals are denied. Delivery actions follow the governing deployment contract.
For accepted Keiko repository work targeting `dev`, ADR-0135 allows branch commits, pushes, and PR
updates and delegates final merge authority to the direct app-bound required checks. Unknown or
missing mode values still fall back to `governed-assist`, and the effective mode remains capped by
the deployment ceiling. ADR-0124 D2's owner amendment (2026-09-27) makes all three Coding
modes available by default without additional configuration. This is a surface availability
ceiling, not a selected run mode: the human still chooses the mode, the default selection remains
Ask for approval, and explicit narrower configuration still applies. Memory keeps its
`governed-assist` baseline for its modes and standing maintenance when no ceiling is configured;
routine facts need no approval unless an operator configured that ceiling (ADR-0146 D2, #4206).

### D2 - Dock onto the existing editor-agent control plane

Agent producers reuse the existing editor-owned changeset transaction. Producers requiring human
review call the existing `/api/editor/agent/*` route family and reuse its session registry, bounded
queue, idempotency handling, SSE events, and browser bridge. Already authorized Workbench changesets
reach the same transaction through an internal server-composed capability. This decision creates
no second transport, session model, control plane, or external-file broker.

The producer transport accepts only a loopback HTTP origin, follows no redirects, bounds response
time and bytes, and sends the BFF's `X-Keiko-CSRF: 1` mutation guard on POST requests. Shared action
and result parsing emits a deep canonical projection of every recognized wire field before route or
SSE handling. Unknown top-level or nested fields are not retained, so callers cannot smuggle bridge
capabilities, Authority Envelope bodies, or parallel policy data through structurally valid actions.
Snapshot/action/result wrappers require exact schema version `"1"`, exact kind, and closed outer
key sets. Action payload fields are type-discriminated; server-prepared `applyPatch` text edits are
allowed, while a foreign patch on `applyTextEdits` is rejected before admission or byte accounting.

`EditorAgentAction` gains optional, content-free references:

- `authorityRef`: run id plus SHA-256 Authority Envelope digest. The server accepts an external
  envelope only with a server-minted, one-use confirmation and stores the validated full envelope
  behind this opaque reference.
- `approvalRef`: approval id, bound action id, proof digest, and expiry. An unissued reference fails
  closed; the contract never carries a reusable bearer secret.

Both fields stay optional so existing schema-version-`1` actions validate unchanged. Missing or
invalid authority is a governance outcome, not a reason to reinterpret old V1 payloads.

Issue #2119 additionally adds optional `origin: "agent" | "chat"` on the same action envelope.
Omission is the legacy harness/agent producer and canonicalizes to `agent`; `chat` identifies the
chat producer. The bounded marker is carried through the existing queue and governance paths and
does not change authority, approval, risk, or disposition.

The explicit local **Apply to editor** command and its exclusive bridge-action wrapper are retired
with the ordinary Editor integration (2026-10-03). The retained `origin` marker is provenance for
the shared protocol, never authority. Independent producers continue to require their existing
validated authority; producers requiring a browser decision also require a live execution bridge.

For emitted `applyPatch` and `applyChangeset` actions, the server adds an optional
`requiresReview` boolean derived from the composed decision. `review-required` always emits `true`;
an admitted `allowed` action emits `false` unless its trusted workflow explicitly requests extra
review. A caller-provided `false` can never weaken policy because the server overwrites it. Omission
retains the legacy browser-review behavior, so old V1 producers and mixed-version deployments fail
closed rather than applying silently.

### D3 - `applyChangeset` is one bounded, fail-closed action

`applyChangeset` is a new content-mutation action with:

- one action-level `idempotencyKey`, with per-file idempotency keys rejected;
- one UTF-8 patch capped by `EDITOR_AGENT_CHANGESET_MAX_PATCH_BYTES` (8 MiB, 8,388,608 bytes);
- one non-empty, unique file list capped by `EDITOR_AGENT_CHANGESET_MAX_FILES` (50 files);
- a workspace-relative path and at least one version/hash precondition for every file; and
- optional, unique `selectedFiles` drawn only from the declared file list.

The size bounds are the runaway-model safeguard of the editor trust boundary, sized so normal work
(a 66 KB data file, a generated fixture) is never refused (owner decision, 2026-10-28; they were
65,536 bytes and 2,000 changed lines). The per-patch byte bound is the shared
`GOVERNED_PATCH_MAX_BYTES` (8 MiB) of `patch-limits.ts`, the one place the number is defined (see
"One patch cap for every path" below). The editor constants are defined once in `editor-agent.ts`:
`EDITOR_AGENT_CHANGESET_MAX_PATCH_BYTES` for the patch (that shared cap),
`EDITOR_AGENT_CHANGESET_MAX_CHANGED_LINES`
(1,000,000) for added plus removed lines, `EDITOR_AGENT_CHANGESET_PATCH_LIMITS` for the patch
inspection of `inspectPatch`, `validatePatch` and `applyPatch` on the editor path (the
`DEFAULT_PATCH_LIMITS` of `keiko-tools` share the byte bound and keep their smaller changed-line and
file-count bounds for the other workflows),
`EDITOR_AGENT_CHANGESET_PROJECTION_PATCH_LIMITS` for the re-rendered projection (which spells every
hunk count out and can be longer than what was sent by less than half), and
`EDITOR_AGENT_ACTION_MAX_BODY_BYTES` (three caps and 1 MiB) for the request body of one editor action,
which carries the patch and its prepared whole-file preview; the session, snapshot and scope requests
keep the 1 MiB body bound. The contract guards count UTF-8 bytes without encoding a copy of the
patch. The change review of a changeset parses the whole patch up to this cap instead of the 512 KB
display cut. A modified file still has to be readable (the 1,000,000-byte patch source bound of
`keiko-tools` and the 1 MiB governed read ceiling); a created file is bounded by the patch cap.

The same cap governs every path to an edit, so no hop refuses file content the cap admits (owner
decision, 2026-10-28). The model-facing `keiko_changeset_edit` call carries one `oldString` or
`newString` of up to `EDITOR_AGENT_CHANGESET_MAX_PATCH_BYTES` UTF-8 bytes and one call of up to
`EDITOR_AGENT_ACTION_MAX_BODY_BYTES`, declared once as `CHANGESET_EDIT_ARGUMENT_LIMITS` in
`governed-tool-catalog.ts`; the generic catalog ceilings (256 KiB per call, 64 KiB per string) stay
what every other tool is held to (ADR-0175 D4). The gateway capture, the descriptor bound, the
wire schema the model sees, the tool request body (`CODING_TOOL_MAX_REQUEST_BODY_BYTES`, while the
response bound stays 256 KiB; the runtime's model-visible `tool_output` cap is a different limit, at upstream parity of 50 KiB and 2,000 lines), the invocation registry entry, the lifecycle
evidence and the runtime's history gate all read that one declaration; the model-facing prompt
states the cap from the contract constants. A native OpenCode edit (`edit`, `write`, `patch`) is
held to the same cap before the run's patch budget is charged: the policy admission refuses a diff
over it with the closed reason `patch-too-large`, the class the mapped materializer uses, and spends
neither the tool call nor patch budget. An agent run's apply reserves one changeset
(`EDITOR_AGENT_CHANGESET_MAX_PATCH_BYTES`) as its envelope `maxPatchBytes`.

`selectedFiles` represents partial acceptance. Absence means the complete declared changeset;
presence means the selected non-empty subset. It does not weaken validation: the server must parse,
contain, policy-check, secret-check, and verify preconditions for the whole submitted action before
any file is eligible. Any unverifiable action or file precondition fails the whole action closed and
applies nothing. After selection, the selected subpatch is derived and revalidated before one atomic
transaction; a selected transaction either applies every selected file or rolls back every file.

**The governed sidecar's edit form (#3873 and its follow-up).** The managed OpenCode sidecar never
writes a patch: `keiko_changeset_edit` takes ordered exact-text replacements (`changeset.edits`:
`file`, `oldString` copied from the latest governed read, `newString`, `replaceAll`; an empty
`oldString` creates a file), whole-file deletions (`changeset.deletions`) and moves
(`changeset.renames`: `from`, `to`), and the server materializes them against the hash-bound current
text into the unified-diff changeset this decision governs: a deletion as the file's full pre-image
to `/dev/null`, a rename as that deletion plus the creation of `to` with identical content. Within
one call renames apply first, then edits (an edit addresses a moved file by its new path), then
deletions. An edit or deletion of a path that no longer exists after the renames, a rename target
that collides with another path in the call or already exists, a duplicate deletion, a deletion of
an edited file, and a touched path missing from `files` or `selectedFiles` are refused closed with
the existing `INVALID_EDITS`/`PRECONDITION_REQUIRED` codes before any editor action exists; a
supplied `selectedFiles` must therefore cover every touched path, never select half a rename. The
materialization reads are the same governed workspace reads the model's own `keiko_workspace_read`
uses, logged with their purpose, and its preconditions use the digest those reads report. A created
file and a rename target are paths that are not there, and the read answers that as `not-found`
(recorded as the `absent` state of the read line). The native secure-read helper has no such
status and answers every path it cannot open `access-denied`, so until 2026-10-07 (F27, #3876) every
creation and every rename target was refused as `denied`. The secure read now settles the helper's
refusal as `not-found` only when a no-follow walk under the live root proves the path absent: a
missing component below real directories on the root's device. A path that exists, a link (a
dangling one included), a file used as a directory, another device and an unusable root stay
`denied`, and the always-on deny list (ADR-0005 D3) answers `denied` first, whether or not the path
exists, so neither answer probes what the policy hides or what lies beyond a link. The walk's
closed verdict rides out with the read result and is written as `absence` on the
`coding-runtime.workspace-read` line, set only when the helper answered `access-denied`: `absent`
(the path is proved missing), `exists`, `link`, `not-directory`, `foreign-device`, `probe-failed`
(a metadata probe failed for a reason other than ENOENT), `root-unusable` and `aborted` (the request
was aborted or timed out, which discards an absence the walk reached). A creation refused `denied`
can therefore be told apart in the log, one closed word and never the path or an error text
(#3873 review). `not-found`
grants nothing: the apply path re-validates containment, aliasing and the deny list and refuses to
overwrite a file that appeared in between. Every
touched path, both halves of a rename included, counts against the 50-file cap; an edited file may
not grow past the governed read ceiling, projected from the match count before any result is built;
the rendered changeset is held to the 8 MiB cap; and the run's `maxPatchBytes` is charged
with the materialized diff, not merely with the replacement text the model sent. The rendered diff
is also held to the editor route's changed-line limit before the budget is charged (#3873 review).
The Coding Workbench review shows a diff of more than 2,000 lines one file and one 1,000-line page at a
time, with a file list that carries sizes and a visible total, so an 8 MiB changeset opens without
mounting every line; no line is dropped and Apply and Reject act on the whole changeset (#4108).
A deletion or a rename renders its whole file and cannot be split, so a file whose rendering alone
exceeds the byte cap or the 1,000,000 changed lines, or that the governed read cannot return as text
(binary, or above the 1 MiB read ceiling) cannot be moved or deleted with this tool; each is
refused with a closed class (`whole-file-too-large`, or the read's own reason) and a message that
tells the model to leave the file in place and report it, never to "split" the call. A charge the
authority refuses for any reason other than an exhausted budget is recorded as the guard's denial,
never as `patch-budget-exhausted`. The result travels through the same review decision,
containment, denied-path and hash gates as any other `applyChangeset` — a deletion or a rename at
the same `medium` risk as an edit (owner decision Q2, 2026-10-07, ADR-0138 D2) — and the settled
and refused edit lines record the edit form with body-free deletion and rename counts and, for a
refusal, its closed class.

**Line-break text in a rendered diff (PR #3876 review).** `keiko-tools` refuses any diff whose text
carries a literal backslash-n followed by `+`, `-` or a space: its guard against a model that
collapses a diff's lines into one and separates them with escaped line breaks. A replacement
changeset never reaches that guard as model text. The server renders its diff itself, from the bytes
of a governed read of the real file, so a body line that spells a backslash and an "n" (a table
header, an escaped string in a test) is file text, and refusing it refused ordinary edits, moves and
deletions until the run ended with its edit retries exhausted. The patch operations therefore take
`lineBreakMarkers: "reject" | "verbatim"` (default `"reject"`), which lifts that one heuristic and
no other check. The edit port registers the SHA-256 of the exact patch text it renders in a
server-owned, bounded registry once the run's budget has taken the diff (1,024 digests, each kept
for the editor's review timeout plus one minute, so a changeset awaiting the human's decision never
loses it), and the editor route validates and applies a changeset with `"verbatim"` only when its
patch text is registered: at admission, again when the browser reports its review (a lookup does not
consume a registration), and for the diff it projects from the selected files, which only drops
files from a diff that was validated whole. The model and the browser never supply the provenance.
A diff a caller wrote, a text that differs by one byte, an expired registration and a composition
without the registry all keep the default heuristic, and a changeset whose registration ended during
its review fails closed with the engine's own reason. Each decision writes one body-free
`editor.agent.changeset-provenance` line (stage, what the registry answered, patch size and digest,
and the registry's entry, eviction and expiry counts), so that refusal reads as an ended
registration and not as an engine defect. The `escaped-line-break` refusal class and the
pre-checks that raised it are removed.

**A UTF-8 byte order mark is the file's encoding, not its text (2026-11-06).** Every governed
reader of a workspace file decodes a leading U+FEFF away, as WHATWG UTF-8 decoding does: the secure
read whose whole-file digest `keiko_workspace_read` reports and whose text the materializer edits,
and the editor's document read whose version hash a document precondition carries. The patch
inspection of `keiko-tools` read the raw text and hashed the mark with it, so every edit of a file
that starts with one (a BOM + CRLF file as Windows PowerShell 5 writes it) was refused
`CONTENT_HASH_MISMATCH` on the review path and the server path alike. The inspection now binds a
file to the same decoded text: `sourceContentHash` and the source version's `contentHash` are the
SHA-256 of the text without the mark, and an empty or mark-only file hashes as the empty text.
A diff that does not spell the mark (every diff the server renders, and a model's own diff of the
text it read) is matched against that text, and the write puts the mark back in front of what the
diff produced, so an edit keeps the file's encoding; a rollback restores the raw original. A diff
whose first old-side line starts with the mark (a full-file rewrite of the raw text, such as the
workspace replace preflight, or Git's own diff of the file) addresses the raw text it spells, as it
always did, and so can also remove the mark. The inspected file reports which reading applied
(`byteOrderMark`: `none`, `signature`, `diff-text`), and the route writes one body-free
`editor.agent.changeset-byte-order-mark` line (stage, file count and the two counts) for each
admission or result inspection that met a mark. The secure read's own BOM handling is unchanged:
its text read strips the mark and its snapshot read keeps the physical bytes.

The server routes this through the existing `keiko-tools` patch validation and
atomic apply/rollback path. Closed files may be changed by that governed server workspace
transaction after the mode and Authority Envelope permit it. Dirty targets include retained,
ownership-bound passive Editor safety publications, even when no Workbench browser is connected.
Their roots are recorded canonically without changing the human's selected folder presentation;
unrelated unavailable roots do not block another workspace, while unresolved overlapping roots
fail closed. Version/hash and dirty-state conflicts remain file-attributed. Connected consumers
reconcile from authoritative disk state through their existing refresh paths.
Browser reconciliation is not a second apply engine.

Normal contained edits and saves do not gain a new per-action review merely because they are editor
actions. When the mode matrix yields `approval-required`, admission requires an implemented explicit
review mechanism. `applyPatch` and `applyChangeset` use the existing browser review; an action with
no such mechanism fails as `APPROVAL_REQUIRED`. The human's explicit local activation of the task,
mode, and Authority Envelope establishes bounded authority; no mode authorizes work outside that
envelope.

When the composed effect is `allowed`, `applyPatch` skips visible review but first checks the current
browser content hash and sends the existing terminal confirmation. The server re-resolves authority
and repeats structural preflight before the browser mutates the active buffer. An allowed
Coding Workbench `applyChangeset` with an exact registered runtime lease whose server-owned
`requiresReview` value is `false` reaches the same revalidated atomic server transaction directly.
It needs no mounted Workbench, session-discovery wait, or browser acknowledgement. The transaction
rechecks the matching run, envelope digest, workspace identity/root digest, action id, idempotency
key, live authority guard, current granted root capability, target containment, dirty state and
content preconditions before claiming the one-use lease and writing. For both reviewed and
pre-authorized runtime changesets, the server rechecks the claimed lease before each forward
effect. Cancellation, revoked authority or expiry prevents further edits. Restoration of effects
already applied stays available after expiry. A successful tool outcome waits for this
exact lease's terminal result. The internal transaction context is never published as an Editor
agent session. An absent or `true` review requirement continues to require the actual human review
channel; neither a model hint nor browser disconnection grants approval. Existing activity-log
settled/refused operations record the body-free execution path (`server` or `browser`).

The runtime projects the workspace key and hashes the canonical root once per authority
binding. The lease carries those values with the run, envelope, action, idempotency key and
session. Only the saved private workspace key may select a checkout. For a Local edit the
server reopens it for that run and verifies both digests before each transaction. The internal
server transaction uses the run's private edit session. A browser decision requires the exact
Workbench review session for the run and its selected root, even when another Workbench has
the same checkout open. For a headless review in a multi-root manifest, the server derives the
session binding only from the live runtime authority, the run's retained workspace and the current
root grant and manifest identity. Only a matching review lease can use that server-bound snapshot
to supply a missing changeset binding. Supplied bindings and target paths still pass the root
checks at admission and again before commit. Native OpenCode sessions have their own run and
parent checks.

The server returns the cause of a refused edit to the tool and the person via a closed reason
code. A failed editor session lookup reports that no edit was submitted. A lost action response
requires checking the files when the server cannot confirm the outcome.
A typed refusal before claim or a person's rejection leaves the prior mutation outcome
unchanged. A browser review that fails to load or returns an invalid result counts as a failure
even before claim (#3625). A claimed edit reports whether Keiko wrote no file, restored the files,
or could not confirm restoration. A lost permission and a cancellation each retain their own
reason after restoration. A successful claim receipt counts the applied edit once even when
cancellation wins the tool response. A committed code change invalidates earlier verification
before the reply arrives. The run never infers a write from a discarded response.
Incomplete rollback blocks further edits even when another in-flight
edit succeeds. Neither a missing result nor a lost connection authorizes a repeat write.

An incomplete restoration stays on the run independently of its terminal reason, including a
receipt arriving after Stop or Takeover. Reopening the run or its latest task shows the instruction
to inspect the workspace. A later run or an imported transcript cannot inherit this receipt.

The ordinary Editor remains a human-operated editor and its safety-only publications never make
it discoverable or executable by agents. Pane-scoped sessions retained by active browser consumers
remain the browser ownership boundary from ADR-0061. Discovery returns only
sessions with a live authenticated SSE bridge. A random page-scoped stream id lets a reconnect
supersede the same page's previous liveness contribution even if socket-close notification is
delayed; the id and bridge capabilities are scrubbed from request URLs after authentication.
After a successful multi-file commit, `EditorWidget` queues content-free `{file, kind}`
reconciliation requests only for other affected panes. The bounded per-pane FIFO serializes
commits, compacts at its cap, and is pruned on pane removal or workspace replacement. Every target
runtime rechecks active identity and dirty state after its disk read before adopting authoritative
content into its own cache and Monaco model.

Results gain bounded file-attributed entries with `succeeded`, `failed`, `conflict`, or
`not-selected` status, and conflict details may name a contained file. The file result list shares
the 50-file cap. This supports conflict review and partial acceptance without raw patch content in
results or evidence.

#### One patch cap for every path (owner decision, 2026-10-29, #4110)

The 2026-10-28 decision raised the Coding Workbench to 8 MiB per patch and left the other patch paths
at 64 KiB because their outputs are reviewed proposals. That distinction is withdrawn: the same
limit stopped a bug-investigation or workflow proposal for a large generated file as it stopped the
Workbench. Every patch path now takes its per-patch byte bound from the one contract constant
`GOVERNED_PATCH_MAX_BYTES` (`keiko-contracts` `patch-limits.ts`, a leaf module that imports nothing):
`EDITOR_AGENT_CHANGESET_MAX_PATCH_BYTES`, `DEFAULT_PATCH_LIMITS` (the tool host, `validatePatch`,
`applyPatch` and the unit-test workflow), `DEFAULT_LIMITS.maxPatchBytes` (the harness),
`DEFAULT_BUG_WORKFLOW_LIMITS.maxPatchBytes` and `DEFAULT_PATCH_SCOPE_LIMITS.maxPatchBytes` (the
workflow patch scope). No second literal of the number exists. Only that byte bound is shared:
changed lines, file counts, context bytes, wall time and the per-run patch budget keep their own
limits, and a caller-supplied limit still wins over a default. The request body of the editor patch
apply route follows the cap (a cap-sized diff after JSON escaping plus 1 MiB of envelope) so the
transport never refuses what validation admits. The legacy `propose_patch` and `apply_patch` tools
take the diff as a model tool argument, so they follow the shared patch ceiling too: their
`toolArgumentLimits` entry is the changeset ceiling and their descriptors declare the matching
`maxArgumentBytes` (ADR-0175 D4); the generic catalog ceilings (256 KiB per call, 64 KiB per string)
stay what every other tool is held to. The result of `propose_patch` stays inside the legacy
catalog's 64 KiB result string by carrying the verdict, the counts and at most 50 listed files,
rejections and conflicts, not the hunks or the normalized diff the model sent.

A refused patch leaves its closed reason in the Activity Log. A harness run over the bound ends as
`harness.run.failed` with the code `HARNESS_LIMIT_PATCH_SIZE`; a refused unit-test or
bug-investigation validation is recorded by `runs.patch.refused` (workflow, closed reason such as
`size-limit`, patch bytes, file count) under the run's own id; the Workbench keeps
`coding-runtime.native-policy.decided` with `patch-too-large`. A refusal by the workflow patch
scope reads `out-of-scope` there, as it does in the workflow's own retry feedback.

### D4 - Bounded diagnostics and live editor context

The ordinary Editor stopped publishing agent context on 2026-10-03 (ADR-0061). Its passive
buffer-safety projection excludes selection, text, diagnostics and language context. The shared
optional context contracts below remain for independent consumers; they do not connect normal
Chat to the ordinary Editor.

`EditorAgentSessionSnapshot` keeps the counts-only `diagnosticsSummary` and gains optional
`diagnosticsDetail`. Each item contains only severity, an existing `LanguageRange`, and a message.
The list is capped by `EDITOR_AGENT_DIAGNOSTICS_MAX_ITEMS` (128), each message is capped by
`EDITOR_AGENT_DIAGNOSTIC_MESSAGE_MAX_CHARS` (1,024 characters), and `truncated` is mandatory when
detail is present. Runtime guards reject malformed or oversized detail.

Coding context gains the additive `editor-state` pack source, tiered as
`first-party-workspace`. It is distinct from `files-focus`, which remains an explicit-path disk-read
source. A later provider derives editor-state context from the live `EditorAgentSessionSnapshot`:
active file, selection, dirty set, and bounded diagnostics. Content-bearing excerpts remain
server-internal and redacted; citations and evidence remain content-free.

`editor-state` is added directly to `CodingContextSourceKind`, `CODING_CONTEXT_SOURCE_KINDS`, and the
total tier map. `CodingContextCitation` and `CodingContextOmission` therefore represent editor-state
provenance directly. Exhaustive consumers must add the new source; no compatibility side-union may
hide that contract change.

### D5 - Policy effects drive enforcement, not audit-only labels

The editor's existing disposition vocabulary remains for compatibility. A total mapping projects
central policy effects as follows:

- `allowed` -> `allowed`
- `approval-required` -> `review-required`
- `denied` -> `denied`

`applyChangeset` maps to `content-mutation` and deterministic high risk. Issue #2121 maps
`content-mutation` to `workspace-write` / `workspace-contained`, while pure editor navigation and
layout remain outside the envelope. Issue #2298 maps bounded local repository reads to
`workspace-read` / `workspace-contained` at low risk; future `external-effect` maps to
`delivery-substrate` / `delivery`. Closed reason codes cover missing/invalid/expired
authority, invalid/expired/consumed approval references, unsupported actions, secret exfiltration,
platform restrictions, mode/risk approval, and separately approved delivery. The existing
classifier supplies the immutable containment/sensitivity baseline. The existing server decision
path evaluates the central matrix and maps the stricter result to the editor disposition before
queueing; approval-required changesets still pass through the existing bridge review before the
server transaction can commit, while allowed changesets confirm directly. The Authority Envelope
is resolved again immediately before that transaction, and every declared changeset target
participates in policy and audit classification.

Each non-exempt admitted action, including `queryGit`, atomically reserves one Authority Envelope
tool call and its patch body or inserted text-edit bytes when applicable. Reservations are
cumulative per server-owned authority record; exceeding `maxToolCalls`, `maxPatchBytes`, or elapsed
`maxRuntimeMs` fails as
`authority-budget-exceeded`. Idempotent replay returns the retained result before reservation and
therefore does not double-charge. The envelope carries no prompt-token allowance (owner decision
2026-11-11, ADR-0137 D2); a legacy `maxPromptTokens` key validates and is ignored.

Audit and evidence remain redacted and body-free: ids, digests, modes, effects, reason codes, the
bounded `agent | chat` action origin, contained file labels, counts, byte counts, statuses, and
hashes only. Patch bodies, diagnostics messages, file contents, prompts, selections, credentials,
command logs, and private endpoints do not enter governance evidence.

### D6 - Schema compatibility

`EDITOR_AGENT_SCHEMA_VERSION`, `EDITOR_AGENT_AUDIT_SCHEMA_VERSION`,
`CODING_WORKBENCH_SCHEMA_VERSION`, and `CODING_CONTEXT_SCHEMA_VERSION` remain `"1"`. All fields added
to existing V1 envelopes are optional, and `applyChangeset` is a new action variant with its own
required shape. This includes the optional Issue #2119 action/audit origin and the server-derived
`requiresReview` hint; builders resolve an omitted action origin to `agent`, while browsers treat an
omitted review hint as review-required. Existing V1 snapshots, actions, results, and context
contracts continue to validate. Every new editor-agent wire shape has a runtime guard.

Issue #2298's optional audit `targetBasename` and `targetPathHash` fields are additive V1 metadata.
Runtime guards bound the basename and require a lowercase SHA-256 hex digest when present;
`queryGit` records reject a full `targetPath`. The producing server, not the contracts leaf,
computes the digest.

## Human-control invariant

This decision changes obsolete blanket review semantics; it does not remove human control. A local
human explicitly selects or accepts the task, mode, Authority Envelope, and deployment ceiling.
Keiko then acts only inside that validated authority. Invalid or expired authority fails closed.

Commit, push, pull-request creation, merge, and authority-envelope widening are not ordinary file or
network operations. They require the governing delivery contract. ADR-0135 provides a narrow
repository exception after a maintainer accepts a task: an agent may update its PR branch and the
platform may auto-merge only after the direct required checks validate the exact current head. Direct
`dev` pushes, force pushes, gate bypasses, and authority-envelope widening remain denied or require
separate explicit authority. No contract in this issue performs a write, bypasses required
authority, launches a process, or grants network access by itself.

## Consequences

- Mode labels and approval behavior have one shared, testable contract matrix.
- Ask for approval permits normal contained coding work instead of behaving as read-only mode.
- Multi-file and closed-file changes use one governed atomic server transaction after any
  policy-required review.
- Partial acceptance, diagnostics detail, and file conflicts are representable without schema churn.
- Runtime consumers use the tri-state evaluator and transaction/reconciliation design through the
  existing editor-owned transaction; browser review retains its route, session and bridge, while
  already authorized Workbench changesets use the internal runtime capability.
- New named symbols are additive module exports and remain covered by the package-surface gate.

## Alternatives considered

### Keep Ask for approval read-only

Rejected. It contradicts the maintained product semantics and turns approval into a blanket
workspace-edit prohibition.

### Add a second editor-specific mode or risk taxonomy

Rejected. Editor policy reuses the existing three machine modes and four approval risks.

### Keep all application in the browser

Rejected for multi-file closed files. The browser cannot atomically transact closed workspace files;
the existing governed server patch transaction owns that operation, with Monaco reconciliation for
open files.

### Validate only selected files

Rejected. A hostile or stale unselected file could otherwise hide an invalid whole action. Whole
action validation remains fail-closed before selected-file projection.
