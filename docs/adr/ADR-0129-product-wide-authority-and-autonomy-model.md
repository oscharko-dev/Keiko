# ADR-0129: Product-wide authority and autonomy model

## Status

Accepted (2026-07-10; renumbered to 0129 on 2026-07-11 during epic integration).

> **Amended by [ADR-0138](ADR-0138-monotonic-product-wide-autonomy-semantics-and-code-task-terminology.md).**
> Display labels become **Ask for approval**, **Supervised workspace**, and **Full access**, and the
> shared policy matrix is replaced by ADR-0138's total monotonic matrix. The three machine values,
> product-wide adoption rule, hard denials, and delivery contract remain unchanged.

This record was first drafted as ADR-0127. During integration of Epic #2238, `origin/dev` had
advanced to include ADR-0127 (editor Git reads, diff rendering, and conflict-editing semantics,
Epic #2093) and the connector ADR-0128 from this epic. To avoid a number collision it was renumbered
to ADR-0129 — the next free number after refreshing `origin/dev` and checking all open pull requests
on 2026-07-11 — with no change to its decision content. Existing ADR numbers were not renumbered.

## Amends

This decision extends the scope of
[ADR-0124](ADR-0124-coding-autonomy-modes-and-sidecar-runtime-authority.md) and
[ADR-0125](ADR-0125-governed-agent-docking-and-editor-changesets.md) from the Coding Workbench and
editor surfaces to the whole product. It does not change any mode semantics, policy-matrix entry,
Authority Envelope field, budget rule, or hard denial that those records define. Where older
records still carry pre-three-mode, per-action-approval framing, ADR-0125 already stamped the
affected decisions (ADR-0058, ADR-0059, ADR-0060, ADR-0061, ADR-0062, ADR-0124); this record adds
no further supersessions.

## Surface availability clarification (owner decision, 2026-09-27)

The shared policy and hard denials remain product-wide. ADR-0124 D2 and ADR-0163 D7 resolve an
unconfigured **Coding Workbench** ceiling to `autonomous-delivery`, while the selected mode defaults
to Ask for approval. This exposes all three modes without requiring a configuration step. Explicit
narrower deployment configuration continues to clamp the selection. Memory and unconfigured
non-Coding admission retain their fail-closed default; Coding availability is not authorization
for unattended Memory acceptance or maintenance. Missing or invalid requested modes and missing
or invalid envelope ceilings remain fail-closed. Git-change description turns use the explicit
accepted Coding mode and the Coding deployment ceiling; their authority must not be clamped
through the independent Memory capture policy, even though the Chat wire carries that mode in
the shared request field. Existing description-scope and envelope validation still apply.

Epic #4081 / #4084 adds ordinary Chat's persisted tool-mode selection and one opaque Jira Pod
binding with monotonic binding/authentication generations. An unselected Chat resolves to Full
access within the deployment ceiling (owner decision 2026-11-02: "full access is generally
allowed"). A stored mode is a saved selection and is kept until the person changes it: the former
version-1 writer stored Ask for approval both when a person selected it and as the default of a
Chat that only connected a tool source, and the two rows cannot be told apart, so every saved
version-1 mode, Ask included, is preserved and only a Chat with no stored row resolves the Full
access default. The same Chat row stores an optional MCP server selection:
absent offers every enabled server, a list offers exactly those, and an unselected server
contributes no tools and no context.
The authenticated Chat PATCH path requires the current scope identity for Jira or mode intent,
rejects server-owned generation fields, resolves only a verified Pod belonging to the server's
current operator, and rechecks that selection inside the existing serialized application path.
Its effects, denials and conflicts use the existing body-free Chat scope event without duplicate
application records. The selection and binding are state, not an Authority Envelope or consent. They do not advertise
or execute tools by themselves. Schema 49 keeps this state in the existing Chat row; an atomic
update checks the current grounding identity and advances the binding generation for an effective
mode, Pod or authentication-generation change. Disconnect retains that generation. Legacy Chats
without Jira state retain their previous grounding identity. Endpoint and credential custody stay
outside the Chat database. Registered scope-update evidence records counts, generation and mode,
without Pod identifiers or content. Read grants and approvals must still be composed with this Pod
resolution through the shared authority owner before the persisted selection can authorize effects.

## Context

ADR-0124 defined the three Coding Workbench autonomy modes (`governed-assist`,
`supervised-coding`, `autonomous-delivery`), the fail-closed deployment ceiling, and the Authority
Envelope. ADR-0125 docked those modes into the editor as **Ask for approval**, **Approve for me**,
and **Full access**, replaced the stale read-mostly and per-patch-review assumptions, and
established the shared mode/resource/risk policy matrix with tri-state dispositions.

Keiko's original posture restricted almost every autonomous action behind per-action approval.
Pilot deployments with customers and feedback from open-source users showed that this posture made
the product impractical: users could not delegate bounded work without constant interruption. The
maintainers decided that the three-mode model is the product's authority model, not an
editor-local convenience.

Keiko is growing autonomy-capable surfaces beyond coding: connectors to external systems
(issue trackers, wikis, source control), knowledge ingestion and refresh, browser and
documentation capture, memory operations, and workflows. Without one binding rule, each new
surface would invent its own approval vocabulary and envelope semantics — exactly the policy drift
at trust boundaries that ADR-0124 was written to prevent inside the Coding Workbench.

## Decision

### D1 — The three modes are the product-wide authority model

Every autonomy-capable surface in Keiko — current and future — is governed by the three modes
defined in ADR-0124 and corrected by ADR-0125 and ADR-0138, displayed as **Ask for approval**
(`governed-assist`), **Supervised workspace** (`supervised-coding`), and **Full access**
(`autonomous-delivery`). No surface may introduce an additional user-facing autonomy mode, a
surface-local approval envelope, or a parallel authority stack.

**Owner amendment, 2026-11-06 (scheduled continuations, #4271):** a Coding task whose run created a
schedule is continued at its due time by a run the server starts (ADR-0137, "Scheduled
continuations"). That run is not a new mode or a background authority: it resumes the task a person
accepted, in the narrower of the mode every run that held the schedule was in and the mode of the
task's latest run, under the same deployment ceiling and hard denials. Creating a schedule maps onto
the existing risky contained-work disposition (asked in Ask for approval and Supervised workspace,
allowed in Full access), and the person can pause or delete it in the Workbench.

**Owner amendment, 2026-11-22 (repository credential relay, #4530):** a native Coding run reaches
the Maven and npm repositories the person configured in their own user-level settings through
Keiko's repository credential relay in every mode
([ADR-0184](ADR-0184-repository-credential-relay-for-coding-runs.md) D6). Below Full access it is
the one path to those repositories, beside the person's read-only Maven cache, and it gives the run
no network route of its own: the run asks Keiko's attested loopback origin, and Keiko reads from
the configured repository with `GET` and `HEAD` only and adds the credential on the host. Whether a
build command may run is still decided by the mode's command rule; the relay read itself needs no
approval, and the policy matrix is unchanged.

### D2 — One policy vocabulary, mapped through action classes

A surface expresses its operations as action or effect classes that map onto the shared workbench
policy vocabulary in `@oscharko-dev/keiko-contracts` (action classes, resource scopes, approval
risk, connector scopes, network modes), following the mapping pattern ADR-0125 established for the
editor agent. Dispositions remain tri-state (`allowed`, `review-required`, `denied`), are derived
from the central mode/resource/risk matrix, and compose with surface-specific baseline decisions
using stricter-wins. Genuinely new action classes are added to the shared contracts with an ADR
note; they are never declared surface-locally.

### D2a — The agent repository facade is an admission layer, not new Git authority

The typed agent repository facade applies this product-wide ceiling before it delegates an
operation: reads and previews remain available in every mode; workspace-contained executes require
at least `supervised-coding`; remote delivery executes (fetch, pull, push, pull request, merge) are
approval-required at every risk tier in every mode under ADR-0138 D2's total matrix, including
`autonomous-delivery` — reaching that mode alone never admits a delivery execute through this
facade, which has no approval channel of its own, so `approval-required` reads as inadmissible here
regardless of mode. A missing or invalid ceiling fails closed to `governed-assist`. Admission runs
before idempotency reservation or delegation, so a denied request cannot mutate the repository or
occupy a replay slot.

**Correction (KEIKO-0227, 2026-08-15).** This paragraph previously read "remote delivery executes
require `autonomous-delivery`," describing an independently-maintained threshold that admitted
delivery outright once that mode was reached, with no approval channel — consistent with neither
ADR-0138 D2's matrix (delivery is approval-required at every mode, including autonomous-delivery)
nor D4 below (delivery remains a separately governed action; ADR-0087 requires an explicit,
approval-gated merge). The facade's admission now derives from the same shared
`CODING_WORKBENCH_MODE_POLICIES` table D4 and ADR-0087 already govern, rather than an independently
maintained one; the text above reflects that convergence rather than the threshold it replaced.

The facade grants no shell, provider, credential, or Git execution authority of its own. An
admitted request still traverses the existing Git read or governed-delivery route and remains
subject to its Authority Envelope, policy pack, approval, preflight, workspace containment, and
mode-independent hard denials. The facade may narrow those authorities; it may never bypass or
widen them.

### D3 — Hard denials stay mode-independent

Invalid or expired authority, workspace escape, denied sensitive paths, secret exfiltration
(including stored connector credentials and tokens), unsupported actions, exhausted budgets, and
platform restrictions fail closed in every mode, on every surface.

A directory the operator explicitly accepted as a read-only external reference for native coding
runs (`KEIKO_CODING_EXTERNAL_READ_ROOTS`, ADR-0137) is not workspace escape: it is named before
the run, bound into the kernel read allowlist, and each read there is an `external-file` action of
the run's mode. Writing there, and every directory that was not accepted, stays a hard denial.

### D4 — Delivery follows the governing deployment contract

Product delivery and authority widening remain separately governed delivery actions. For Keiko
repository work targeting `dev`, ADR-0135 supersedes the former per-action human approval rule:
accepted task authority permits branch commits, pushes, and pull-request updates, while the direct
app-bound required checks authorize GitHub native auto-merge. Direct pushes
to `dev`, force pushes, gate bypasses, and authority widening remain denied or separately approved.

This `dev` rule governs how agents contribute accepted work to the Keiko repository. It does not
add autonomous or background auto-merge scheduling to Keiko's end-user Governed Merge Gateway.
That product feature remains governed by ADR-0087: merge is an explicit, approval-gated action and
auto-merge scheduling is out of scope.

For an accepted end-user Code task in Full access, the validated live Authority Envelope may also
authorize the task's separate commit, push, and draft-pull-request execute calls without minting a
local-operator approval for each action. The execution service passes the existing
`{ required: false }` policy requirement to the Git kernel only while the exact capability,
workspace binding, action classes, connector scopes, deployment ceiling, and expiry all remain
valid. Ask for approval and Supervised workspace retain their exact, one-use operator approvals.
This narrow Code-task path does not apply to merge.

### D5 — Vocabulary home and naming

The machine vocabulary keeps its current home and module naming in
`@oscharko-dev/keiko-contracts` (the `coding-workbench` contract family). Rehoming or renaming to
a workload-neutral module is a cosmetic follow-up that requires its own ADR because it changes the
public package surface; until then, non-coding surfaces import the existing vocabulary. Semantics
defined here and in ADR-0124/ADR-0125 take precedence over module naming.

Ordinary Chat tool authority uses the additive `ChatToolAuthorityEnvelope` contract
(Epic #4081, #4084). Its subject binds the server-owned actor digest, Chat, Jira Pod and
binding/credential generations. It reuses the existing mode resolver, action-class vocabulary
and budget dimensions; file-patch capacity is exactly zero. Only Jira connector scopes are
admissible, with a narrower read-only scope supported. No synthetic repository, branch or
Coding/Editor session is needed. Unknown fields, invalid generations, inconsistent effective
modes and non-Jira capabilities fail structural validation with content-free diagnostics.
This contract does not itself confer authority: registration, current-state revalidation,
read grants, approvals and budget reservation remain server responsibilities.

The existing `EditorAgentAuthorityRegistry` retains both Coding and Chat variants in one
bounded store. Its historical name does not imply an Editor session. Consumer-specific
resolution refuses the other variant; Chat resolution compares the current actor, Chat, Pod,
both generations and deployment ceiling on every use. Chat records retain an immutable private
snapshot. Both variants use the same cumulative budget rule, expiry handling and capacity;
re-registering an identical authority does not reset usage or revive revocation. Chat-wide
revocation leaves other Chats and Coding records untouched. Registered
`chat.tool-authority.operation` evidence carries closed decisions, digests, generations and
counts on the existing Activity Log. Product entrypoints still have to establish human
acceptance and current live facts before calling this private registry.

Production Chat instances of this owner belong to the composed server dependency graph;
there is no process-singleton fallback for Chat. Graph disposal clears its authority without
touching another graph. Committed Jira binding/mode changes, Chat closure/deletion and the
credential owner's invalidation callback revoke affected Chat authorities. A preview, stale
update conflict or unchanged mode does not revoke them. Current-state checking at dispatch
remains mandatory in addition to this lifecycle invalidation.

The private Jira/Chat resolver loads current Chat and owned credential facts from their existing
owners for each resolution, including verification/custody readiness and the current principal.
It compares the current mode and generations before returning the registry-approved envelope
and private connection metadata. Connection PATCH shares the same readiness predicate, so a
previous successful verification cannot authorize attachment while a new probe is pending.
This resolver alone does not grant a read grant, approve an action, reserve a budget or dispatch
an external effect; consumers must compose those existing gates before execution.

Coding and Chat pass the same mode, action-class and connector-scope facets to the existing
Atlassian action policy. Its strictest disposition remains authoritative; a review-required
read needs the accepted Chat read grant, and a review-required write needs its concrete action
approval. Policy inspection does not reserve budget. Chat reservation refreshes owned live
facts before charging the same cumulative authority owner. Neither helper dispatches tools or
substitutes for the server-established read grant that covers model transmission.

Publishing a GitHub pull request review requires exact human confirmation in every mode in Chat
and Workbench. The server binds the decision to the staged content, review kind, repository,
pull request, and head commit. The connector journal consumes authority for that one publication
before it reaches GitHub. Comment replies use the ordinary connector disposition. See ADR-0128 D4.

The private Jira read-grant contract separately binds actor, Chat, Pod, generations and expiry.
Its versioned disclosure covers model transmission and conversation retention, without write
or import authority. Granted state needs a consent-proof digest; pending or rejected state
cannot claim one. Runtime owners must establish acceptance and invalidate these records;
structural validation alone never grants access, and browser projections exclude private
actor/proof facts.

The existing Atlassian approval owner retains these Chat read grants in its same bounded map,
with a discriminator that excludes them from legacy approval retrieval and consumption.
Pending grants retain the original authority reference; an active grant can be reused only for
the same current subject while the execution path independently establishes fresh valid
authority. Acceptance is idempotent without extending TTL or replacing its proof. The owner
snapshots private facts, handles expiry and supports per-Chat revocation and isolated disposal.
These retention APIs do not themselves establish a human decision or replace lifecycle and
execution admission at their callers.

Production lifecycle composition now supplies that same approval owner together with the
existing authority owner to credential invalidation. Committed Chat binding/mode changes,
closure/deletion, project removal and credential invalidation revoke retained read grants;
optimistic previews, stale conflicts and unchanged selections do not. Graph disposal resets
only its own owner with the disposal correlation. Observed tool-call auth failures still require
their execution-entrypoint integration.

Reads never ask the person (owner decision 2026-11-02). The former human read-consent
subresource of the approval API and its Chat card are retired; the server accepts its own pending
read grant when the read is admitted, computing the acceptance evidence itself after re-resolving
ownership, binding, verification, original authority, read scope and grant lifetime. Legacy
approval routes cannot consume these grants. Acceptance changes only the existing retained record
and never dispatches a tool. The current-state authority owner requests/reuses the grant through
that same bounded approval owner. It preserves a retained
request's issuing authority and expiry, validates both current and issuing authority on reuse,
and does not automatically repeat a rejected request within the same authority. Expiry is
bounded by the issuing authority and existing approval TTL. The private ordinary-Chat read
consumer uses the shared catalog binder and MCP routes without a Coding session. Its admission
ports require that grant in every mode, re-resolve current authority before reservation and
recheck grant/authority at each HTTP effect and again before publishing the read result.
A server-accepted read grant, in every mode, is the connection's consent, not a human decision: while
a running invocation's effect guard proves the current authority, binding generations, subject and
mode, a granted grant restarts its time on every passing check once 30 s have elapsed since its last start (sliding
window), forward only, capped by the envelope expiry of the invocation's current authority, to which the
grant is re-bound (a grant issued under the previous turn's authority follows the running turn;
the subject never changes) (`renewRunningReadGrant`). A long tool such as a requirements batch therefore
outlives the approval lifetime (sixty minutes since the 2026-11-24 owner decision, ten before). A pending, rejected, revoked or expired grant is never
renewed, and every hard denial still ends the invocation.
A successful response arriving after access loss is discarded without exposing its data; its
already-performed effect retains the shared budget charge and one terminal settlement. A completed UI notification is not approval; the
existing approval owner must contain the accepted record. Catalog offers create no read-grant
requests. The existing Harness counter owner is available to non-Coding compositions; the binder
retains reservation, cancellation and settlement ownership. Concrete write approval, ordinary Chat orchestration and UI composition remain integration
requirements. The application graph owns the lazy shared host (ADR-0181). Turn
settlement must preserve a valid Chat read grant within its retained scope and expiry; the normal-Chat
lifecycle must still prove that it does not revoke the issuing authority at each turn boundary.

Accepted-turn authority minting reads the persisted human user message and current owned,
verified Chat binding. It derives mode/ceiling and acceptance evidence server-side, retains
the existing authority registry and grants no read grant or concrete write approval. The
same turn deadline bounds `expiresAt` and runtime. The envelope budget is the turn's only bound
(#4175, owner decision 2026-10-31): the shared Chat tool loop derives its iteration and model-call
ceilings from it rather than from the coding-harness defaults, and the stored tool transcript holds
one exchange per admitted tool call. The default (`CHAT_TOOL_TURN_BUDGET`) is sized for backlog
work — 480 minutes and 10,000 tool calls since the 2026-11-24 owner decision (60 minutes and 250
calls before), with no prompt-token bound (owner decision 2026-11-11, ADR-0137 D2; the earlier
5,000,000-token allowance is removed) — and a composition may
narrow it; a request cannot. A composed value above the default is clamped to it field by field,
because the default is also the stored transcript's exchange bound. Jira and MCP sources of one turn
share it. A round past the tool-call budget is refused before any model call. Before a call starts,
the turn reserves its worst-case transcript bytes (arguments, the descriptor's result bound, the
result binding and a fixed envelope share) beside the transcript's actual stored bytes, the worst
case of the calls still in flight and a 64 KiB base share kept free for the schema, read grants and
markers; a settled call stops holding its worst case, because the stored transcript then carries
its actual result (2026-11-24: summing every earlier call's worst case ended a turn of small reads
after about sixty calls). A call that would exceed the transcript's 16 MiB
bound ends the turn as `budget-exhausted` instead of starting work whose result could not be
persisted. When older tool results reach the model only as a summary to fit its context window, the
transcript records their count (`contextElision`) and the Chat shows a Keiko note under the answer:
the trimming is shown, never silent. When a turn that already settled tool calls ends early
(budget, deadline, authority change, unsettled tool call, output exhaustion, context overflow or
another model failure), its answer is built from the stored transcript, not from the model: it lists
the acknowledged writes with their issue keys, unconfirmed writes separately, calls that started
but never settled (one may have reached Jira before bookkeeping failed), and the counts of reads and
refused calls; a human stop is not replaced. `chat.tool-turn.ended` records the closed reason, those
counts (including `unsettledCount`) and the envelope bounds. A backlog draft contributes each
item's key and state. An attempt refusal by the turn's own envelope (for example exhaustion of its
tool-call budget) ends the turn as `budget-exhausted` with that answer; a cap the caller supplied keeps
its nonretryable 403. A deadline answer is delivered on the streamed and the grounded path too: it is already built
from the stored transcript and admits no further tool or model work. The grounded route cancels on a human stop or an
authority revocation at once, and on the deadline only while no exchange has settled; once one has, the deadline stops
provider dispatch through the turn's own signal and the synthesis grants but the grounded route returns the transcript
answer (200, persisted, turn completed) instead of a 499. Older tool results in the copy sent to the model are
compacted, oldest first and never the newest, to a closed record (status, reason, mutation outcome,
issue key, and each draft item's key and state) when the continuation would exceed its share of the model window;
`chat.tool-turn.context-fitted` records the count. That share is taken from the window every
surface plans with (`effectiveContextWindow`), never from the raw `contextWindow` of a model whose
window nobody declared: fitted to that setup placeholder, every earlier result was compacted each
round and the model repeated its reads (corrected 2026-11-21). The stored transcript is unchanged. A dispatch
fault on the grounded route maps to the same closed response as the desktop route. A deterministic identity derived from the stored Chat/message pair makes duplicate minting
idempotent, with the registry refusing any changed envelope under that identity. The stored human
message must still be the latest accepted pending turn (or the current legacy user message); its
stored timestamp fixes the deadline. The caller retains this registration across tool, model and
retry phases. Registration does not revoke a previous
turn's valid consent issuer. Component tests prove grant reuse across independently accepted
turns; the ordinary Chat entrypoint still needs the integrated lifecycle proof.

### D6 — Forward rule for decision records

New ADRs and epics for autonomy-capable surfaces must cite this record and document their
action-class mapping onto the shared vocabulary. Where a pre-three-mode record conflicts with this
model and is not already stamped, the conflicting part is treated as legacy and must be stamped
with the existing supersession convention before the new surface ships.

## Consequences

- Users get one authority model everywhere: the mode they select means the same thing in the
  editor, in connectors, in knowledge operations, and in future surfaces.
- Reviewers get one enforcement path to audit; policy drift between surfaces becomes an
  architecture violation instead of a review-time discovery.
- The coding-flavored contract names serve non-coding surfaces until a dedicated rehoming ADR
  lands; this is accepted noise, bounded by D5.
- Extending the action-class vocabulary is deliberately heavier than declaring a local one; this
  is the intended cost that keeps the matrix reviewable.

## References

- [ADR-0124](ADR-0124-coding-autonomy-modes-and-sidecar-runtime-authority.md) — mode definitions,
  Authority Envelope, connector scopes, evidence rules.
- [ADR-0125](ADR-0125-governed-agent-docking-and-editor-changesets.md) — corrected mode semantics,
  policy matrix, editor docking, supersession of stale per-action-approval records.
- [ADR-0135](ADR-0135-deterministic-dev-delivery-and-keiko-for-quality.md) — deterministic,
  human-free repository delivery to `dev` through bounded direct required checks.
- `AGENTS.md` — human-control invariant and the three user-facing modes.
