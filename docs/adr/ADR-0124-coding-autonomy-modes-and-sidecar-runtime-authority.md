# ADR-0124: Coding autonomy modes and sidecar runtime authority

## Status

Accepted (Issue #1986, 2026-07-07).

> **Superseded in part by [ADR-0125](ADR-0125-governed-agent-docking-and-editor-changesets.md).**
> `governed-assist` is displayed as **Ask for approval** and permits contained edits, saves, and
> commands. All action classes are capability-admissible in every mode but are not thereby
> pre-approved. The three machine values remain unchanged; tri-state resource/risk policy replaces
> the stale read-mostly and blanket-write assumptions.

> **Amended by [ADR-0138](ADR-0138-monotonic-product-wide-autonomy-semantics-and-code-task-terminology.md).**
> `supervised-coding` is displayed as **Supervised workspace**, the mode/resource/risk policy is the
> total monotonic matrix in ADR-0138 D2, and "sidecar" is retired in favor of the canonical
> runtime artifact/process/adapter/host vocabulary. The three machine values remain unchanged.

## Context

Epic #1982 introduces the governed Coding Workbench. Later child issues will add the sidecar
runtime, Model Gateway routing, UI surfaces, connector execution, and delivery runners, but those
surfaces need one shared contract and policy vocabulary first. Without one decision record, every
child would be forced to invent its own mode names, approval envelope, event shapes, and evidence
rules, which would create policy drift precisely at a trust boundary.

Keiko already enforces the human-control invariant, keeps contract code browser-safe and
dependency-free in `@oscharko-dev/keiko-contracts`, isolates provider SDKs inside
`@oscharko-dev/keiko-model-gateway`, and requires content-free evidence for governed actions.
Coding Workbench contracts must extend those rules instead of creating a second authority stack.

This ADR defines the first shared contract baseline only. It does not authorize process launch, Git
mutation, connector execution, or delivery automation by itself.

## Scope

In scope:

- the three Coding Workbench autonomy modes,
- the fail-closed deployment-ceiling and effective-mode rule,
- the Authority Envelope contract and required fields,
- sidecar runtime authority boundaries and event vocabulary,
- permission-request vocabulary,
- runtime-source and model-source separation,
- source-control and issue-tracker connector scopes,
- content-free coding evidence and redaction requirements.

Out of scope:

- process launcher mechanics,
- Model Gateway endpoint implementation,
- Codex or ChatGPT subscription adapter implementation,
- Git execution,
- connector-specific behavior,
- UI behavior,
- delivery-runner implementation details.

## Decision

### D1 — Coding Workbench has exactly three autonomy modes

The shared mode vocabulary is:

- `governed-assist`
- `supervised-coding`
- `autonomous-delivery`

These names are closed contract values, not display copy. Call sites must use the shared types
rather than local string literals.

`governed-assist` is the lowest authority posture. It is for read-mostly guided assistance,
verification-oriented activity, and content-free connector metadata. It does not authorize
workspace mutation, local command execution, or delivery-substrate activity.

`supervised-coding` adds governed workspace writes and governed command execution under an explicit
Authority Envelope and approval gates. Delivery-substrate activity is not excluded outright —
ADR-0138 D2 corrects this: every delivery effect (commit, fetch, pull, push, pull-request, merge)
remains separately approval-required in this mode, never a flat, unredeemable denial.

`autonomous-delivery` is the highest mode. It may include delivery-substrate actions once the
Authority Envelope explicitly grants them and a later child implements the corresponding surface,
but a delivery effect is never admitted from the mode label alone: ADR-0138 D2 keeps delivery
separately governed. The accepted Code-task path may use the live, action-specific Full access
envelope as policy authorization for commit, push, and draft-pull-request execution without a
per-action operator claim; Ask and Supervised still require that claim, and merge remains explicit.
Naming the mode here does not implement the runner.

### D2 — Effective mode is the fail-closed minimum of request and deployment ceiling

The effective mode is computed as the minimum of:

- the requested mode for the current task, and
- the server-owned deployment ceiling resolved for the surface.

**Owner amendment, 2026-09-27:** a normal Coding Workbench installation resolves an absent
configuration to `autonomous-delivery`, exposing all three modes without an extra setup step.
The selected mode still defaults to `governed-assist`; an explicit human selection (including a
persisted selection) bounds the run. An explicit narrower ceiling is honored, and malformed or
unknown explicit values fail closed. Missing or invalid requested modes and missing envelope
ceilings still fail closed to `governed-assist` at admission. Availability is resolved at production
composition, not inferred from a successfully launched runtime.

This amendment is scoped to Coding. Memory retains the previous explicitly configured ceiling or
`governed-assist` when absent; Coding availability must not promote legacy captures or widen
persisted Memory maintenance authority. Both surfaces continue to use the same canonical mode
ordering and minimum calculation.

**Owner amendment, 2026-10-30 (folder workspaces):** the Coding Workbench always works, also in a
plain folder that is not a Git repository. Git delivery (stage, commit, push, pull request, sync, CI)
is an optional capability of a workspace that has a repository, never a precondition for a run. For a
folder workspace (ADR-0088 D1) the trusted context carries `workspaceKind: "folder"` with the
contract's branch and head stand-ins; run admission uses the folder's identity instead of a Git HEAD,
launch preparation reads no repository identity, and no commit, stage, draft-delivery or CI service
exists for the run. File edits, vetted commands and `keiko_verification` are Git-independent and work
as in a repository. Every Git and delivery tool stays registered (the plugin's fixed tool list is
unchanged) and answers with the closed reason `repository-required`, recorded as
`coding-runtime.tool-result` with `state: "refused"` and `reason: "repository-required"` under the
run's correlation id; the model is told the workspace is a plain folder and not to initialize a
repository or run Git another way. Containment, deny lists, sensitive-path denials and budgets are
unchanged, and `worktree_create` answers `unavailable` because there is no branch to cut from.

**Owner amendment, 2026-11-06 (scheduled continuations, #4271):** a schedule a native run's model
created continues its task at its due time as a scheduled wake run that the server starts (ADR-0137,
"Scheduled continuations"). Its requested mode is the narrower of the narrowest mode any run that held
the schedule was in and the requested mode of the task's latest run; the deployment ceiling then
applies as for every start. A person's acceptance of the task and its mode is therefore the only
source of a wake's authority, and a wake can never exceed what that person selected.

No caller may widen authority by passing a higher requested mode than the environment allows. Explicit composition options and environment ceilings are intersected: neither can widen or conceal an invalid value in the other. The retained legacy delivery-ceiling option can only narrow this same Coding/connector result (#4083). The
effective mode, not the requested mode, is the authority-bearing value for validation, runtime
policy, and evidence.

**Amendment, 2026-11-28 (live run posture in readiness, U-37, #4491):** while a live run holds its
minted Authority Envelope, the readiness read confirms that run's own ceiling-clamped posture, in
either direction, and marks the answer `liveRunAnchored: true`. A reloaded window that selects a
narrower mode than its live run is thus told what the run actually holds. The browser contract check
accepts an effective mode wider than the request only for an answer so marked, and never wider than
the deployment ceiling; every other readiness answer keeps the minimum of request and ceiling. A
failed readiness read is re-read with bounded backoff instead of staying on screen.

### D3 — Every governed coding run carries an Authority Envelope

The Authority Envelope is the single shared contract for a governed coding run. It must include:

- run id,
- local user identity,
- task references,
- workspace identity,
- branch constraints,
- requested mode,
- deployment ceiling,
- effective mode,
- runtime source,
- action classes,
- connector scopes,
- model profile,
- command policy,
- network policy,
- gates,
- budget,
- expiry,
- approval proof digest.

Validation is fail-closed. Missing expiry, missing action classes, unknown connector scopes, missing
workspace identity, or an invalid approval-proof digest reject the envelope.
Documentation and Confluence connectors remain deferred out of this epic's connector scope.

The envelope is content-free. It names digests, ids, counts, and closed enums, never prompts,
diffs, file bodies, credentials, private URLs, command logs, or full paths.

### D4 — Sidecar runtime authority is additive and split from delivery substrate

The sidecar runtime owns coding-run execution authority only for the action classes explicitly
granted by the Authority Envelope. It does not own unconditional delivery authority.

Delivery-substrate authority is modeled as its own action class and stays separately governed.
Issue #1983 owns the D10 implementation split for that substrate. This ADR fixes the contract
boundary now so later children do not blur coding assistance with delivery execution.

Successful workspace verification is independent of commit eligibility. The model-facing result
reports `verification.status: passed` and the completed check kinds. Optional `verification.commit`
evidence may still refuse a commit because the candidate is unstaged or has drifted. That refusal
never reclassifies executed checks as unrun and never requires staging for ordinary coding work.
Staging and fresh commit proof remain mandatory only for an accepted commit/delivery action.

An applied edit invalidates the run's previous verification. Only an edited task requires a
nonempty verification to pass after the final edit. A read-only diagnostic task can report failed
or partial checks without Keiko initiating repairs outside the accepted scope. Applied edits and
completed verification summaries still count while an admitted tool waits on script trust. Each selected verification target retains its own outcome using the
existing body-free target digest: a different green check cannot erase a failing check, and an edit
invalidates every selected target's previous pass. The verifier captures the same server-owned edit
revision at admission; a result from an earlier revision or without that provenance cannot prove an
edit. A skipped-only or unavailable check supplies no pass or failure and does not erase a prior
executed result. Actual passing checks remain usable alongside skipped checks. This requires only the checks already selected
for the task, not a global quality run. A model turn ending normally does not establish that proof. Up to two
continuations use the existing task dispatcher and unchanged authority to inspect results, repair
the diagnosed cause, and retest. A refused continuation or exhausted continuation budget settles
`verification-not-evidenced`, except for a run that ran no check at all, which keeps the outcome its
turn reported and records the gap on the Activity Log (owner decision 2026-11-28, ADR-0137);
ordinary read-only tasks need no invented verification work.
A follow-up of a task whose last change still has no passing check inherits that verification debt
(#4492): a check it runs must pass, or it settles `verification-not-evidenced` too, while a
follow-up that runs no check (a question, a summary) settles normally and hands the debt on to the
next one, until a check passes. A restart keeps only the debt a run's own settlement records.
A human-denied verification command or an actually unavailable selected verifier stops automatic
repair continuation without claiming verification. An unavailable unrelated verifier does not
introduce a new proof obligation or block repair of the selected test. A target-scoped refusal
(no project, no runnable step, script trust, an unavailable runner, a check that did not run)
blocks repair only for a selected target that has not passed: while no target is selected, the
refused target is unrelated to any proof, so the continuation still runs, and the repository's own
check in the model's shell can evidence the edit (#4271). Only a line whose exit status is the
check's own counts there (the check alone, or `&&` with `cd` and other checks; never a pipe, `;`,
`||` or `&`), and the continuation intent and the verifier and commit guidance say so. The
`not-evidenced` continuation line names the blocker that stopped repair as a closed
`blockedReason`. The existing ledger records
these producer-owned facts. A later actually executed, still-authorized verifier may clear its
applicable blocker through an invocation-local admission callback; a verifier admitted before a
subsequent human denial cannot clear that denial by completing later. Edits do not clear denials.

Runtime event contracts are content-free and closed. The shared event family includes:

- runtime start/stop/health,
- task submission,
- streaming observations,
- permission requests,
- diff summaries,
- verification summaries,
- final artifact summaries,
- redacted failures.

These events carry ids, counts, digests, status enums, and safe labels only.

The runtime snapshot may also carry optional, provider-reported context-window accounting. Current
input occupancy, reserved output, free capacity, and cumulative run prompt usage remain distinct
facts. Keiko validates exact token geometry and shows only breakdown or compaction fields supplied
by the runtime; it never invents a model capacity, a compaction threshold, or attribution such as
skills, memory files, or deferred tools. Missing telemetry is an explicit unavailable state rather
than a guessed limit. The corresponding activity event contains only counts and an opaque sample
digest.

### D5 — Runtime source and model source stay separate

The runtime source and the model source are different contract axes and must not be conflated.

Runtime source answers: which governed runtime path executed the workbench task?

Model source answers: which governed model-routing posture backed the model profile?

The shared model-source vocabulary is:

- `keiko-model-gateway`
- `openai-api-key-through-gateway`
- `chatgpt-codex-subscription-profile`

This separation is load-bearing. ChatGPT/Codex subscription credentials are not modeled as OpenAI
Platform API keys or generic provider credentials. They remain a distinct subscription/profile path.

Opening the Workbench reads the selected provider profile and model catalog. While the gateway
is the selected model source, the profile read also lets the server verify what the Workbench
needs and the stored configuration does not prove — an expired or missing tool-call proof, and a
context window below the coding minimum that the gateway never declared — so the operator is not
sent to Gateway Settings for something Keiko can determine itself (owner decision for 1.1.1,
amending #3561; mechanics and log lines in ADR-0173). That verification is bounded: only chat
models, one attempt per deployment identity within a six-hour cooldown, under the existing probe
spend ledger. A model claims tool calling when it is admitted to call tools or when Keiko's forced
tool-call probe verified it before. The gateway config loader stores a proof that aged out, or that
is bound to another deployment configuration, as `toolCalling: false`; such a model still claims
tool calling and gets its proof renewed, so a restart the day after setup does not leave the
Workbench blocked (1.1.8 lab). A chat model nobody has proven tool calling for, or whose earlier
probe never concluded, is asked for its first proof by the same verification, behind any gateway
(#3578): the profile read of a plain OpenAI-compatible or Azure endpoint probes it exactly as the
startup readiness of a recognised LiteLLM connection does, and the model is admitted once the probe
proves tool calling. A model whose probe refuted tool calling (`unsupported`) and a model that is
no chat model are not probed from here. Only a fresh proof admits a model to a run. It never runs
when a subscription source is selected, when the deployment policy disables the gateway source, or
when the gateway is not configured. The same gateway capability evidence gates all models.

A run start admits the chosen model — the default one or one picked in the model selector — only
when its prompt window holds the coding minimum, the rule the default model's readiness already
applies (#3603). A model below it is refused before any runtime starts, as `model-unavailable` with
the body-free `modelRefusalReason` `model-context-window-insufficient`, or
`model-verification-pending` while the automatic probe that could prove a larger window is still
running, and the Workbench names that reason in both locales. When the gateway route refuses the
runtime's readiness challenge request, a deterministic 400, the start ends at once as
`gateway-challenge-failed` (handshake diagnostic reason `gateway-refused`) instead of waiting out
the start timeout.

### D6 — Permission requests are typed, explicit, and content-free

The sidecar runtime may request additional approval only through the shared permission-request
contract. Request kinds are closed and action-class aligned, including:

- workspace write,
- command execution,
- network egress,
- connector access,
- delivery substrate.

A permission request carries only ids, enums, expiry, requested connector scopes, and redacted safe
labels. It never carries raw command logs, file contents, prompts, or credentials.

What a person approves is shown on the separate, authenticated approval-review channel, never in the
permission request. A governed verification ask (`test`, `typecheck`, `lint`, `build`) names only its
verifier class, so the server resolves the command lines the runner would plan for it
(`VerificationRunnerManager.previewCommands`, a strictly side-effect-free read: no trust decision,
no isolation probe, no spawn, no evidence, no log line) and carries them as the review's
`verificationPreview`. The lines are what a person reads, so they pass the credential floor
(`redactContent` with `preserve`) and then the strict `redact` for flag shapes such as `--password=`;
at most 8 lines of 1,024 characters, a cut line ending in an ellipsis. A targeted test and an
unresolved monorepo package name no command yet and say so in a plain sentence; a failed lookup
falls back to the class label with a closed reason (`workspace-unresolved`, `no-runnable-step`,
`preview-failed`) logged body-free on `coding-runtime.approval`, and never blocks the decision. The
preview never enters a runtime event, snapshot, evidence or the Activity Log. Known gap: the floor
does not mask a Maven `-Dpassword=` system property; the preview therefore also masks
credential-named options itself (`--name=v`, `--name v`, `-Dname=v`, `NAME=v` prefixes, quoted
whole arguments, `-u user:pass`, URL userinfo) in `commandLineRedaction.ts`, a linear scan local to
this one line. Names are split on camelCase and non-alphanumeric runs: a credential word as the last
segment, or a strong secret word anywhere unless a non-secret suffix such as `file` or `id` ends
the name, marks the value for masking; `Bearer`/`Basic` scheme values and statement separators are
handled so a separator after a masked value stays visible.

The card deadline is checked when the server redeems the approval for its exact call. A
redeemed approval does not interrupt that call when the card's deadline passes. The original
request's cancellation signal and the run's authority, scope and budgets still govern its
effects and the acceptance of its result.

The shown plan is bound to the approval, not to the child's claim. The ask carries the digest of
the shown command lines (command, arguments, folder, script body) and marks that it showed any;
`observePermission` stores both on the pending record, activation moves them to the approved-action
record, and the one consumption that spends that record hands the digest to the call that spends
it (`takeApprovedPlan`). A child that asks under another `actionId` than the call runs with
therefore spends nothing and receives no digest. Consumption fails closed: an approval that showed
commands but holds no digest, or a full hand-over table, is not spent. The run then plans again
exactly as the preview did (one planning function, the ask's package folder; a `targetPath` exists
only for `targeted-test`, which shows and binds nothing) and refuses a differing plan with the closed
reason `verification-plan-changed`. The approval proof's own digest does not cover the package
folder; the plan digest does, through each step's folder, command and script body. A runner that
cannot plan again while the card showed commands fails closed with the same reason, so a call never
runs unbound. Accepted residual: between that re-plan and the runner's own
plan the workspace could change again (a TOCTOU window); runs are serial and the runner plans from
the same files immediately after, so the window is accepted. Fields are body-free in the Activity
Log.

The V2 governed ask a generated OpenCode plugin sends (`action: "permission-request"`) also names the
tool call it asks for (`actionId`, the call's own `sessionID:id` identity, bound to the ask id). It is
body-free. The approval registry validates the ask fail-closed with exact keys, so an ask that names
another call or session, or carries any other field, never reaches the human (#3612). An ask that
arrives after the run's approval registry closed is cancelled and reaches no one.

A file edit raises no governed ask in any mode (owner decision, 2026-09-26). A routine,
workspace-contained edit uses the ADR-0138 medium-risk policy at mutation registration:
`governed-assist` reviews the exact change before writing, while `supervised-coding` and
`autonomous-delivery` apply it through the same governed patch boundary without a per-edit
decision. Higher-risk actions and hard denials retain their independent policy gates. The editor
route refuses a stale base
(`CONTENT_HASH_MISMATCH`, with re-read guidance for the model) before the review is shown. Until
1.1.10 an edit in "Ask for approval" took two decisions for the same change — an ask with the file
list, then Apply on the diff — and the edit ask carried the changeset's base digests so a stale base
could be refused before the first of them; with the ask gone, that pre-ask check went with it.

Rejecting the change in its review is that human decision's "no" for the one edit. The editor route
completes the run's mutation lease as `rejected` before anything is claimed or written, so the
rejection never counts as a failed mutation of the run (a run whose last edit was rejected can still
succeed); `coding-runtime.editor-mutation.settled` records `rejected` at info level under the run's
correlation, and the model receives the same declined-step result and guidance as a declined ask,
so the timeline reads the step as `denied`. Before this, the review's "no" settled as a failed
mutation (`EDIT_MUTATION_FAILED`, `errorKind` `internal`), the model was told its edit had failed,
and the run failed with `mutation-failed` when that edit was its last. Closing the review card is
routine and reports nothing from the browser; the server line above is the review's evidence.

A human's "no" rejects one step, not the run (owner decision, 2026-09-26). The run returns to
`running`, or to its next queued ask, under a new revision; `Stop` remains the way to end a run. The
model learns why the step did not happen and goes on without it: a denied or expired plugin ask
answers 409 with the call's own result (`status` `denied`, or `cancelled` for an expired one, no
evidence, and a fixed guidance sentence), which the plugin returns to the model in place of the
call, and a denied native OpenCode ask is rejected with that guidance as its `message`, which
OpenCode 2.0.10 hands to the model as the correction for that call so its loop goes on (a bare
reject would end the turn). A cancelled or unavailable ask stays a bare refusal. Every decision on
the run's active approval writes `coding-runtime.approval.decided` (`approved` or `denied`) under the
run's correlation (1.1.10 lab: an approval left no coding-runtime line of its own). Before 1.1.10 a
denial stopped the run as `failed`/`revoked`. The tool call a refused ask ends is settled with the
human's verdict — `denied`, or `cancelled` for an expired or cancelled ask — so the timeline shows it
instead of the generic failure OpenCode reports for a refused call.

A Git stage, commit, push or pull-request proposal is asked for by the server itself, not by a child
process, and its tool call waits on the server for the operator's decision. An approval releases
that wait by issuing the proposal's approval; a denial releases it through the run's approval bridge,
which records the decline for that run and proposal, so the call answers at once with the same
declined-step result and guidance, and `coding-runtime.tool-result` records the settled wait with
reason `denied` at info level. Before this, nothing answered a denied proposal: the run ending on a
denial had released the wait by its abort, and with the run going on the call held until the
approval ceiling (1.1.10 e2e: a denied commit left its call pending and the run silent).

A review remains live only while its server-owned request and the run's authority hold. Cancellation
or timeout withdraws the review in each window and prevents a late decision from starting work.
A timely decision for a Git proposal releases at most one execution of that proposal. Its separate
execution call rechecks the proposal's repository, checkout, candidate and, where applicable, the
remote and its head before dispatch. A change to the reviewed facts requires a fresh proposal and
decision. Stop and teardown discard the run's approvals. Workbench approval records are held in
memory and do not survive restart.

The lifetime of an ask is server-owned: the child's `permissionRequest.expiresAt` must be a valid
future instant but never sets the lifetime, in either direction. A shorter value is extended to the
human-decision wait and a longer one is not honored, so the card deadline, the challenge expiry and
the minted approval TTL are one instant. The same wait is the lifetime of every governed Git
proposal (stage, commit, draft delivery) and the default of both approval stores (W-6: a 5-minute
ask lost a run's commit after the person stepped away). `coding-runtime.approval.waiting` records
`expiresInMs`. A verification's proof for a commit proposal is bound to its candidate by content
(head, base, staged-tree digest, repository digest and the run context), not by the clock (V-2: a
slow local model's turn took 6 minutes and a 5-minute wall-clock bound ended a healthy run as
`verification-stale`). The same facts in the same run are as true after 6 or 59 minutes. Only a
backstop remains: a proof older than the longest run (`MAX_RUNTIME_MAX_DURATION_MINUTES`, 480) is
`verification-stale`. A changed candidate is `candidate-drift` and a different run context is
`verification-stale`; both result lines carry `proofAgeMs`.

The run's own wait on an approval ends at the same instant as the ask's
(`MAX_APPROVAL_CHALLENGE_TTL_MS` is the human-decision wait): an active approval nobody decided in
time is retired, the run returns to `running`, or to the next queued ask, under a new revision, so
the Workbench stops offering a card nothing can decide; an ask that arrives after the expiry is never
queued behind the expired one: the oldest live queued ask takes the card first and the late ask
queues behind it, and only when no live queued ask waits does the late ask take the expired one's
place. A queued ask whose wait ran out before its turn is retired as well instead of stopping the
run. Each retirement writes `coding-runtime.approval.retired` with `reason=expired`, whose `replaced`
is true only when the late ask took the expired one's place (1.1.9 lab: the expired card stayed on
screen, approving it failed as `invalid-intent`, and the model's next ask expired unseen behind it).
An approval that is decided, retired, or whose run settles takes its expiry timer with it.
A change review for which no decision reached Keiko within the editor's review timeout reads the
same way: the model and the row read an expired approval, not an editor that did not respond. The log keeps the
closed code `TIMED_OUT` on the refusal line (2026-12-24).

The per-run queue of waiting asks is bounded at 64 (`MAX_QUEUED_APPROVALS_PER_RUN`) to protect
memory only. The 65th and every later ask is denied through the permission port, like any rejected
step, and written as `coding-runtime.approval.retired` with `reason=queue-full`; the run keeps going
and the 64 queued asks are served in order (owner decision 2026-11-24, work-ending limits: a bound
never ends healthy work). Only a denial the runtime cannot settle fails the run closed, as every
unsettled decision does.

A mapped research fetch (`keiko_research_fetch`, #2387) asks through the research grant, not
through an approval proof. Below Full access a deployment opens research only through the
`governed-egress` network policy, and the tool facade hands such an `egress` request to the research
port, whose fetch needs a human-approved grant bound to the exact request line. When no grant covers
the request, the port raises the content-free `network-egress` request
(`coding-runtime.approval.waiting`), fails the call closed, and the next ask after approval fetches
under the minted grant. Any other envelope below Full access still refuses `egress` at the facade
(`coding-runtime.tool-authority.denied`); in particular, narrowing keeps `governed-egress` only for
an envelope already minted with it, so a broad envelope narrowed below Full access stays refused.
From #3394 until this repair the facade required an approval proof that `egress` cannot carry, so
research could not ask in Ask for approval or Supervised workspace.

### D7 — Coding evidence is content-free by construction

Coding Workbench evidence records are contract-validated and redacted before persistence or review.

Allowed evidence content is limited to:

- ids,
- digests,
- counts,
- booleans,
- closed enums,
- safe labels that pass evidence-safe validation.

Rejected evidence content includes:

- raw prompts,
- raw model output,
- raw diffs,
- file contents,
- command logs,
- issue bodies,
- credentials,
- private URLs,
- full paths.

Redaction helpers may over-redact after detecting a private path or token-bearing string. That
conservative posture is correct. Losing detail is acceptable; leaking sensitive or content-bearing
material is not.

## Consequences

### Positive

- Later Coding Workbench issues can share one contract vocabulary instead of redefining local
  variants.
- Deployment policy can cap authority without trusting a caller-supplied requested mode.
- The runtime, UI, and server surfaces can agree on one permission and event model.
- Model Gateway routing and Codex-subscription routing stay separated at the contract level.
- Evidence review remains content-free and compatible with Keiko governance.

### Negative

- The first contract set is intentionally conservative and may require additive extension in later
  children.
- Some later runtime or UI work may need to map richer internal states down to the shared closed
  event vocabulary.
- Delivery-substrate behavior remains intentionally deferred, so the highest mode is named before it
  is executable.

## Alternatives considered

### A1 — Let each child issue define its own coding-workbench vocabulary

Rejected. That would duplicate policy concepts across runtime, UI, connectors, and delivery
surfaces, making trust-boundary review harder and enforcement inconsistent.

### A2 — Use one open-ended “agent mode” string with optional flags

Rejected. Open-ended strings plus per-call flags are harder to validate, easier to widen by
mistake, and weaker at package boundaries than a small closed mode set.

### A3 — Treat Codex subscription routing as just another API-key provider

Rejected. Subscription-backed Codex/ChatGPT routing has different credential semantics and must not
be represented as a generic OpenAI Platform API key.

## Amendment — native OpenCode actions ask through the same lane (2026-10-23, #3897)

With the native tool profile (ADR-0137 D10) the sidecar runtime no longer asks through a mapped
`keiko_governed_action` permission. OpenCode evaluates its own permission for every tool call and
the server-owned policy decides the final effect per mode: D1's reads and planning stay allowed in
every mode; workspace edits follow the owner decision of 2026-09-26 (an ask in Ask for approval,
applied in Supervised workspace and Full access); vetted verification commands are routine in
Supervised workspace while other commands and internet use ask below Full access; the
mode-independent hard denials refuse the action outright. An ask that reaches the human is the
same typed, content-free permission request of D6, carrying a closed `native-*` label; the action's
own command, paths or address, and the change of an edit, ride the authenticated approval-review
channel only. A denied or
expired ask answers the native call with the D6 guidance so the native loop continues without it.

## Amendment — a Jira Pod the human chose for a run (2026-10-30, #3907)

The Workbench composer lets the human choose one of their own Jira Pods for the next run. The
choice is an explicit, per-run grant of the Pod's Jira read tools (allowed in all three modes);
the Pod's write tools are external effects that follow the mode matrix: Ask for approval and
Supervised workspace ask, Full access acts inside the validated Authority Envelope. An invalid,
revoked, changed, not-ready or foreign Pod is a mode-independent hard denial that fails closed
before any request. A run without a choice has no Jira tools and is unchanged. See
[ADR-0181](ADR-0181-shared-managed-mcp-host.md) for the mechanism.

## Amendment — the Windows runtime gateway is installed with Keiko (2026-11-17)

> **Amended 2026-11-19 by ADR-0043 D21 (#4068):** no Windows launch uses the `KeikoRuntimeGateway`
> broker any more. The supervisor confines every run as the signed-in standard user in an
> AppContainer, so `keiko start` installs or repairs nothing, readiness reads no service state, the
> Workbench offers no Repair, and the reasons `gateway-service-absent`, `-stopped`, `-stale`,
> `-unknown` and `-managed-outside` are removed (`gateway-service-unqualified` remains for a
> Windows runtime without a verified supervisor pin). Windows Coding needs no administrator and no
> UAC prompt. The rest of this amendment (no mode, ceiling or Authority Envelope change; the
> `npm-runtime-package-missing`, `portable-runtime-unverified` and managed-install reasons; hard
> denials stay) is unchanged. The text below is the superseded 1.5.x behavior.

On Windows every runtime launch needs the `KeikoRuntimeGateway` broker (ADR-0043 D19). Setting it
up is a host installation step, not a coding action: it sits outside the three modes, grants no run
authority and changes no Authority Envelope, deployment ceiling or mode default. A healthy
`keiko start` (first launch, the relaunch after an update, an npm start) brings the broker to the
current helper, and the Workbench offers one Repair action for an absent, stopped, stale or
unreadable broker. In both cases Windows asks the local human through UAC, so the decision stays
the human's; a declined approval changes nothing and is not repeated until the helper changes. A
runtime that no lane offers names the installation kind the server found
(`npm-runtime-package-missing`, `portable-runtime-unverified`), so the Workbench states the one step
for it. An installation that declares itself managed outside the app (a folder package, an
IT-managed deployment) has its own two reasons, `managed-runtime-package-missing` and
`managed-runtime-unverified`: the person installs and updates nothing there, so it is pointed to
its administrator and never to an installer or an in-app update. No install kind relaxes a hard
denial or the fail-closed launch.
