// Dependency-free constants leaf for the coding workbench runtime contract (KEIKO-0532).
//
// coding-workbench-runtime.ts and coding-workbench-runtime-api-validation.ts both need the runtime
// contract version and the two closed runtime vocabularies (state names, failure codes), and
// coding-workbench-runtime.ts also imports validation primitives FROM
// coding-workbench-runtime-api-validation.ts. If either validation module re-declared these
// constants instead of sharing one source, or if coding-workbench-runtime-api-validation.ts kept
// importing them from coding-workbench-runtime.ts the way it used to, the two modules would form an
// import cycle. Hosting the shared values here — a leaf with zero imports of its own — lets both
// modules depend inward on the same source without depending on each other for it.
//
// Leaf-package rule (ADR-0019): pure types and frozen const tables only. No imports.

export const CODING_WORKBENCH_RUNTIME_CONTRACT_VERSION = "1" as const;

// KEIKO-0539: `unavailable` was removed as a legal FSM state — no orchestrator code path
// (snapshot(), status(), CodingRuntimeOrchestratorState.idle()) ever produced it, and every
// current consumer already reads host-qualification exclusively through the unrelated
// `codingRuntimeUnavailableReason` field (deps.ts:buildCodingRuntimeControlPlaneDeps), which
// carries richer information than a bare state value ever could. That field remains the sole
// host-qualification signal.
export type CodingWorkbenchRuntimeStateName =
  | "idle"
  | "starting"
  | "ready"
  | "running"
  | "paused"
  | "awaiting-approval"
  | "stopping"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "taken-over"
  | "recovery-required";

export const CODING_WORKBENCH_RUNTIME_STATE_NAMES: readonly CodingWorkbenchRuntimeStateName[] =
  Object.freeze([
    "idle",
    "starting",
    "ready",
    "running",
    "paused",
    "awaiting-approval",
    "stopping",
    "succeeded",
    "failed",
    "cancelled",
    "taken-over",
    "recovery-required",
  ] as const);

// A resume can fail while reading the retained session. Only the closed cause travels with
// the run, never the session contents or transport error text.
export const CODING_SESSION_READ_FAILURE_CODES = Object.freeze([
  "session-read-unavailable",
  "session-read-timeout",
  "session-read-incomplete",
  "session-read-invalid",
  "session-read-oversized",
] as const);

export type CodingWorkbenchRuntimeFailureCode =
  | "runtime-unavailable"
  | "active-run-conflict"
  | "invalid-intent"
  | "approval-activation-failed"
  | "authority-resolution-failed"
  | "authority-expired"
  | "authority-replayed"
  | "task-drift"
  | "workspace-drift"
  | "project-drift"
  | "branch-drift"
  | "scope-drift"
  | "budget-drift"
  | "authority-budget-exceeded"
  | "source-drift"
  | "runtime-failed"
  | "native-memory-bound"
  | "native-process-bound"
  | "native-resource-monitor-unavailable"
  | "revoked"
  | "recovery-required"
  // KEIKO-0722: distinct code for the per-run replay-dedup bookkeeping cap being exhausted
  // (RuntimeOperationReplayCoordinator.reserve returns undefined at committed.size >= 512).
  // Distinct from "invalid-intent" so callers can distinguish a malformed request from a
  // long-lived run whose replay budget is spent.
  | "replay-cap-exhausted"
  // #3390: a start against a durable issue binding with no fresh pasted reference (a retry/resume
  // after the transient in-memory attachment was lost, e.g. a server restart) re-resolves the
  // attachment through the same authorized reader the preview uses. Distinct from "invalid-intent"
  // so the Workbench can render a specific, actionable message instead of a generic rejection when
  // that re-resolution itself fails (authorization revoked, issue gone, provider failure) — the
  // start never proceeds context-free.
  | "issue-context-unavailable"
  // Owner audit finding F-question-answer-rejected (PR #3394): a free-text answer to a question
  // whose options carry no `custom` flag is refused by the runtime reply itself (not by authority
  // resolution). Distinct from "authority-resolution-failed" so the coordinator can tell a runtime
  // rejection of the answer's shape apart from a real authority failure, and the Workbench can show
  // an actionable "pick one of the listed options" message instead of a generic authority error.
  | "question-answer-rejected"
  // Run 10 of the Coding Workbench engagement (2026-09-10): a run started from an accepted issue
  // stopped after its verification was refused and settled `succeeded` although it had verified,
  // committed, pushed and delivered nothing. "The model stopped emitting tool calls" is not
  // delivery, and reporting it as success is a false claim the operator sees as green. An
  // issue-bound run that ends with no durable delivery evidence settles under this code instead.
  | "delivery-not-evidenced"
  // An edited task or failed verification needs a nonempty pass after its final edit.
  | "verification-not-evidenced"
  // #3565 Observation 17: a start whose launch could not be resolved names its cause instead of
  // collapsing into `authority-resolution-failed`. `model-unavailable`: the selected model is not
  // admitted for a coding run right now (tool-calling proof missing or aged out, context window
  // insufficient, credentials or provider missing). `workspace-unqualified`: the bound repository
  // could not be qualified for the run (non-canonical or symlinked path, inactive or drifted
  // workspace instance, repository identity unreadable).
  | "model-unavailable"
  | "workspace-unqualified"
  // F9 (#3873, live Gemma qualification): a run whose last turn ended on one of its own bounds or on
  // a failed model call names that cause instead of `runtime-failed`, which the Workbench renders as
  // an internal error. `prompt-allowance-exhausted` is LEGACY and never produced any more (#4346,
  // Keiko does not limit tokens): the literal stays only so a run settled by an older Keiko still
  // decodes from the durable snapshot store, whose CHECK constraint admits it.
  // `envelope-duration-exhausted`: the run's Authority Envelope ran out of time (its `expiresAt`, or
  // `maxRuntimeMs` since minting). `output-exhausted-repeated`: the most recent model call spent the
  // whole output budget again without a tool call or an answer, after the gateway's steered repair
  // or the runtime's retries. `provider-unavailable`: the model provider could not be reached or
  // stopped answering on the most recent model call. `model-turn-failed`: the most recent model call
  // failed for a cause the failed turn itself names (a provider or Workbench-guard rejection, an
  // unusable model answer). `runtime-failed` stays the code of a run that ended with no such cause
  // on record: the runtime crashed or failed internally.
  | "prompt-allowance-exhausted"
  | "envelope-duration-exhausted"
  | "output-exhausted-repeated"
  // `output-limit-reached`: the gateway ended the most recent model call itself at the output bound
  // of one step (no repair ran first), before the model answered or called a tool.
  | "output-limit-reached"
  | "provider-unavailable"
  | "model-turn-failed"
  // F5 (#3873, live Gemma qualification): a run whose edits were refused again and again settles
  // with the refusal class instead of looping until an operator stops it. `edits-blocked`: three
  // refusals since the run's last applied edit that the model cannot repair by changing its edit —
  // no connected Workbench, lost workspace access, a denied path or policy, a governed read of a
  // file that cannot be edited. An incomplete rollback stops on the first failure for review.
  // `edit-retries-exhausted`: fifteen refusals of any kind since then (an
  // edit that does not apply, a stale base), alone or mixed with those. The settlement line names
  // the latest refusal's closed reason.
  | "edits-blocked"
  | "edit-retries-exhausted"
  // #4068 (Windows): the native runtime supervisor refused the launch and said at which step, so a
  // run no longer settles as the internal `runtime-failed`. `runtime-supervisor-grants-acl`: Windows
  // refused to set permissions on a folder the run needs granted (Keiko's own or its data folder,
  // typically when another account installed Keiko). `runtime-supervisor-grants-directory`: a granted
  // folder could not be opened. `runtime-supervisor-grants-capability`: the managed worktree's
  // capability could not be granted. `runtime-supervisor-gateway-connect` and
  // `runtime-supervisor-gateway-admit`: the runtime gateway service could not be reached, or did not
  // admit the run. `runtime-supervisor-no-desktop` (#4495): Keiko runs without a signed-in desktop
  // session (over SSH or as a service), where Windows starts no confined process.
  // `runtime-supervisor-image-path` (#4495): Keiko's folder path is too long for the runtime to be
  // started from it. `runtime-supervisor-refused`: Windows refused direct runtime creation or the
  // supervisor refused at a step with no sentence of its own. Each carries no path, identifier or
  // Windows error text.
  // `runtime-path-lookup-denied` (#4774): the confined runtime started, but Windows refused its first
  // path lookup, so it ended before it was ready. It names the symptom, not the missing permission.
  | "runtime-supervisor-grants-acl"
  | "runtime-supervisor-grants-directory"
  | "runtime-supervisor-grants-capability"
  | "runtime-supervisor-gateway-connect"
  | "runtime-supervisor-gateway-admit"
  | "runtime-supervisor-no-desktop"
  | "runtime-supervisor-image-path"
  | "runtime-supervisor-refused"
  | "runtime-path-lookup-denied"
  | (typeof CODING_SESSION_READ_FAILURE_CODES)[number];

/**
 * #4068: a protected Windows folder is refused before launch as `workspace-location-unsupported`.
 * The verified supervisor must first answer its probe before the AppContainer volume restriction
 * applies. A different volume then returns `workspace-volume-unsupported` and the pending run
 * settles as failed. Neither refusal code is stored as a run failure code.
 * `workspace-selection-mismatch` is the same kind: the start stated a repository other than the
 * server's active workspace (the Workbench showed one folder while the global pointer was on
 * another) and is refused before any authority, snapshot or history exists.
 * `expected-workspace-missing` is the same kind: the start stated no repository at all (a window
 * whose bundle predates the field), so the guard above cannot run. The start stays refused, and the
 * window is told to reload rather than shown a contract error.
 * `knowledge-pod-unavailable` names a selected Knowledge Pod that went away since the picker read
 * it, so the Workbench can ask the person to refresh or remove the Pod instead of checking their files.
 * `pod-runtime-unsupported` names a selected Jira, GitHub or Knowledge Pod on a runtime that cannot
 * serve Pods at all (it runs Keiko's mapped tools, not OpenCode's native ones); readiness reports
 * `podTools` so the Workbench offers none there, and a direct caller gets this closed reason.
 * `jira-pod-unavailable` and `github-pod-unavailable` name a selected Jira or GitHub Pod that is
 * not ready, changed or gone at admission: a Workbench keeps a chosen Pod chosen while its list
 * cannot say otherwise, so the server's refusal is what names it (#4698).
 * `mcp-server-name-reserved` names a configured MCP server the run selected whose name is one of
 * Keiko's own managed servers: it is refused, never hidden behind the managed one.
 * `mcp-runtime-unsupported` refuses a named configured MCP selection when the qualified runtime
 * has no configured MCP surface. Readiness reports that same policy to the Workbench.
 * `mcp-server-unavailable` names a configured MCP server the start selected by name that the run
 * cannot admit as chosen: it is missing or disabled now. The start is refused rather than run
 * without it (#4698). A Retry whose server changed under the same name is `retry-binding-changed`.
 * `retry-selection-widened` refuses a recovery Retry that asks for a broader access mode than its
 * predecessor was last allowed; the refusal names `requestedMode` (#4698). A Retry states no
 * selection, so no selection field can widen.
 * `retry-predecessor-unreadable` refuses a Retry of a run whose start selection cannot be read or
 * was never frozen: it has nothing to inherit, so the person starts a new task (#4698 review).
 * `retry-binding-changed` refuses a Retry whose interrupted run's Jira Pod credential identity or
 * configured MCP server definition changed since that run admitted it, or whose run recorded no
 * identity to compare. No restore mends that, so the person starts a new task (#4698 review).
 * `git-unavailable` refuses a start because Git gave no answer when Keiko checked the repository.
 * `unprotected-choice-required` is no failure: Windows does not start Keiko's sandbox helper, and
 * nobody has allowed a run without it since Keiko started. The refusal names the reason, the
 * Workbench asks, and the same start is sent again after a yes (ADR-0043 D21).
 */
export type CodingWorkbenchRuntimeStartRefusalCode =
  | "unprotected-choice-required"
  | "git-unavailable"
  | "workspace-location-unsupported"
  | "workspace-volume-unsupported"
  | "workspace-selection-mismatch"
  | "expected-workspace-missing"
  | "knowledge-pod-unavailable"
  | "pod-runtime-unsupported"
  | "jira-pod-unavailable"
  | "github-pod-unavailable"
  | "mcp-runtime-unsupported"
  | "mcp-server-name-reserved"
  | "mcp-server-unavailable"
  | "retry-selection-widened"
  | "retry-predecessor-unreadable"
  | "retry-binding-changed";

/** Why a run would work without the Windows sandbox: its helper was refused, or gave no answer. */
export const CODING_WORKBENCH_UNPROTECTED_REASONS = ["blocked", "unanswered"] as const;
export type CodingWorkbenchUnprotectedReason =
  (typeof CODING_WORKBENCH_UNPROTECTED_REASONS)[number];

/** What a refused start answers with: a run failure code, or a start-only refusal (#4068). */
export type CodingWorkbenchRuntimeStartFailureCode =
  CodingWorkbenchRuntimeFailureCode | CodingWorkbenchRuntimeStartRefusalCode;

/**
 * Redacted facts about the model gateway under a coding turn (#3873 review). `model-gateway-retrying`:
 * the gateway met a failure that says the provider is unavailable — a timeout, a refused connection,
 * a retryable 5xx, a rate limit — with a retry, or holds a call at its admission behind the circuit
 * breaker or a provider cooldown before its first attempt, and keeps going for its outage window.
 * `model-gateway-recovered`: a call it had been retrying or holding was answered.
 * `model-gateway-retry-stopped`: a call it had been retrying or holding ended with no answer and no
 * failure frame of its own, because the run cancelled it (the client went away, the transport was
 * cut, the route deadline ran out), so the gateway is no longer retrying anything for that call —
 * not an answer, which is what `recovered` says, and not a failure, which the turn-failure frame
 * says. SSE-only, like the per-turn causes below, and never adapter events: the runtime does not
 * produce them, the sidecar gateway route does. They carry no count, text, identifier or failure
 * code.
 */
export type CodingWorkbenchGatewayEventKind =
  "model-gateway-retrying" | "model-gateway-recovered" | "model-gateway-retry-stopped";

export const CODING_WORKBENCH_GATEWAY_EVENT_KINDS: readonly CodingWorkbenchGatewayEventKind[] =
  Object.freeze([
    "model-gateway-retrying",
    "model-gateway-recovered",
    "model-gateway-retry-stopped",
  ] as const);

/** Redacted per-turn gateway causes. These are SSE-only, not durable run failure states. */
export type CodingWorkbenchTurnFailureCode =
  | "provider-failed"
  | "stream-incomplete"
  | "turn-rejected"
  // #3591 (1.1.7): the model spent its whole output budget (usually on reasoning) before any
  // content or tool call — a budget to raise, not a broken stream.
  | "output-exhausted"
  // #3610: the answer completed with neither content nor a tool call — the model's result, not a
  // broken stream and not a connection problem.
  | "empty-answer"
  // The model's tool call did not parse or did not match the tool's schema, on every attempt the
  // gateway made — the model's result, not a provider rejection (1.1.8 lab run).
  | "invalid-tool-call"
  // keiko-lab #54: the conversation is longer than the model's context window; the runtime compacts.
  | "context-overflow";

/**
 * Why a run that changed code settled `verification-not-evidenced` (#4491): the concrete gap the
 * Workbench names instead of a generic "not verified". `no-check-run`: no check ran after the last
 * change; since the 2026-11-28 owner decision this gap no longer fails a run, it is recorded on the
 * Activity Log and the value stays admissible only for a row an older Keiko stored. `check-failed`: a check ran after the last change and failed. `check-not-started`: a check
 * could not start (it was refused or blocked). `budget-exhausted`: the run's tool-call or patch
 * budget was used up before a check ran. A closed word, never inferred from text.
 */
export const CODING_WORKBENCH_VERIFICATION_GAPS = [
  "no-check-run",
  "check-failed",
  "check-not-started",
  "budget-exhausted",
] as const;

export type CodingWorkbenchVerificationGap = (typeof CODING_WORKBENCH_VERIFICATION_GAPS)[number];

/**
 * Why a `cancelled` run ended when the person did not press Stop (U-31): Keiko itself was closed.
 * `server-shutdown-waiting`: the run was held for a decision only the person can make, so no action
 * was in flight. `server-shutdown-working`: the run was doing work, so what it had started is not
 * known to be complete. Absent on a person's own Stop and on a run settled by an older Keiko. A
 * closed word, never inferred from text.
 */
export const CODING_WORKBENCH_STOP_CAUSES = [
  "server-shutdown-waiting",
  "server-shutdown-working",
] as const;

export type CodingWorkbenchStopCause = (typeof CODING_WORKBENCH_STOP_CAUSES)[number];

/**
 * What a `check-failed` verification gap adds (U-38). `unchanged-after-continuation`: Keiko asked the
 * model once to look at the failing check and the model changed no code afterwards, so the check is
 * still red and this run did not change it (the failure may predate the run). A closed word, never
 * inferred from text; absent on every other gap.
 */
export const CODING_WORKBENCH_VERIFICATION_GAP_DETAILS = ["unchanged-after-continuation"] as const;

export type CodingWorkbenchVerificationGapDetail =
  (typeof CODING_WORKBENCH_VERIFICATION_GAP_DETAILS)[number];

export const CODING_WORKBENCH_RUNTIME_FAILURE_CODES: readonly CodingWorkbenchRuntimeFailureCode[] =
  Object.freeze([
    "runtime-unavailable",
    "active-run-conflict",
    "invalid-intent",
    "approval-activation-failed",
    "authority-resolution-failed",
    "authority-expired",
    "authority-replayed",
    "task-drift",
    "workspace-drift",
    "project-drift",
    "branch-drift",
    "scope-drift",
    "budget-drift",
    "authority-budget-exceeded",
    "source-drift",
    "runtime-failed",
    "native-memory-bound",
    "native-process-bound",
    "native-resource-monitor-unavailable",
    "revoked",
    "recovery-required",
    "replay-cap-exhausted",
    "issue-context-unavailable",
    "question-answer-rejected",
    "delivery-not-evidenced",
    "verification-not-evidenced",
    "model-unavailable",
    "workspace-unqualified",
    "prompt-allowance-exhausted",
    "envelope-duration-exhausted",
    "output-exhausted-repeated",
    "output-limit-reached",
    "provider-unavailable",
    "model-turn-failed",
    "edits-blocked",
    "edit-retries-exhausted",
    "runtime-supervisor-grants-acl",
    "runtime-supervisor-grants-directory",
    "runtime-supervisor-grants-capability",
    "runtime-supervisor-gateway-connect",
    "runtime-supervisor-gateway-admit",
    "runtime-supervisor-no-desktop",
    "runtime-supervisor-image-path",
    "runtime-supervisor-refused",
    "runtime-path-lookup-denied",
    ...CODING_SESSION_READ_FAILURE_CODES,
  ] as const);
