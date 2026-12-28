# ADR-0087: Governed Merge Gateway, Protected-Branch Enforcement, and Guided Recovery

## Status

Accepted

## Context

Epic #470 has built the governed Git delivery stack through seven prior slices:

- ADR-0080 (#471): typed contract surface — action kinds, risk taxonomy, lifecycle envelope, policy evaluator. The `merge` action kind, `GitDeliveryMergeInputs`, `GitDeliveryMergeStrategyHint`, and the `GitDeliveryMergeBlockReason` taxonomy were defined here but never wired into an execution authority.
- ADR-0081 (#472): mutation kernel — single local execution authority, preflight evaluators (`merge` already maps to `preflightNoLocalPrecondition`), narrow local adapter port.
- ADR-0082 (#473): approval and preview presentation layer — content-free action sheet, BFF projection route.
- ADR-0083 (#474): evidence ledger — bounded append-only record for every terminal outcome, audit-export route. Its `buildGitDeliveryEvidenceRecord` is generic over the action kind (the `merge` envelope flows through unchanged).
- ADR-0084 (#475): first end-user-visible local flows — branch / staging / commit with interactive preview and commit-intent composition.
- ADR-0085 (#476): governed publish gateway — dedicated remote push authority with its own allowlist, rejection taxonomy, and policy pack.
- ADR-0086 (#477): governed pull request gateway — dedicated PR-orchestration authority (GitHub connection since #4614) (create / update / draft-toggle), readiness model, rejection taxonomy. Explicitly deferred merge execution to this slice.

Issue #478 adds the **governed merge layer**: the highest-risk delivery action. It turns a review-ready pull request into a merged change through an explicit, governed workflow that reasons about merge readiness (required checks, approvals, branch protection, conflicts, merge-queue position), enforces policy and final approval *before* the merge call, supports only repo-and-provider-compatible merge strategies, surfaces precise structured blockers and recovery advice for blocked or failed merges, and records content-free evidence for every terminal outcome. Merge is treated as a governed release decision, never a convenience click.

Seven forces constrain the design:

**Force 1 — Separate merge authority, not a PR-gateway or publish-gateway extension.** The ADR-0086 PR gateway calls the PR create / update / draft-toggle operations of the GitHub connection; its operation set explicitly excludes merge and delete. The ADR-0085 publish gateway shells `git push`. A merge operation is a different provider REST call (`PUT /repos/{owner}/{repo}/pulls/{number}/merge`) with a different failure taxonomy (405 not-mergeable, 409 head-modified, 422 required-status-checks). Merging this into either gateway would erode their narrow-port and one-purpose-allowlist invariants. The merge gateway is a third parallel execution authority with its own narrow port, its own dedicated allowlist, and its own GitHub-error classifier.

*Amended by #4614 (Release 2):* the merge and its readiness reads use the configured GitHub
connection instead of `gh api` (see D2 below); the separate merge authority, its narrow port and
its classifier are unchanged. The rejected alternatives below record the reasoning of the original
decision.

**Force 2 — Readiness must be evaluated and visible before execution, not discovered by attempting the merge.** AC1 requires that merge cannot execute until required policy, approval, and readiness conditions are satisfied *and visible to the user*. The authoritative source of readiness (which checks are required, which are passing, how many approvals are present, whether the base advanced, whether a merge queue is active) is the provider, not the local worktree. The gateway therefore reads a content-free merge-readiness snapshot from the provider *before* the merge call, derives a structured blocker list the user can see, and refuses to call the merge endpoint when a blocking blocker is present — in addition to the provider's own server-side enforcement, which remains the ultimate authority.

**Force 3 — Allowed merge strategy is data, not a UI default.** AC2 requires the permitted merge strategy to be derived from repo policy and provider capability, never an implicit UI default. The contract layer derives the eligible strategy set as the intersection of the strategies the deployment policy permits and the strategies the provider repository allows, and a requested strategy outside that set is a structured block (`strategy-unavailable`), never a silent substitution.

**Force 4 — Provider neutrality at the contract layer.** The ADR-0080 rule — no provider field names or values in keiko-contracts — must hold. GitHub's `mergeable_state` enumeration (`clean`, `blocked`, `dirty`, `behind`, `unstable`, `draft`, `unknown`), its `merge_method` values, and its HTTP error envelope must not appear in the contracts leaf. The neutral merge-readiness model and rejection taxonomy live in contracts; the GitHub-specific `mergeable_state` mapper and error classifier live in keiko-tools.

**Force 5 — Content-free invariant and evidence reuse.** A merge carries no user-authored free content (no title/body): its content-free inputs are the opaque PR external id, the typed strategy enum, and the delete-branch flag (`GitDeliveryMergeInputs`, already defined in ADR-0080). The gateway produces a kernel-shaped `GitMutationLifecycleResult` so the #474 evidence builder records the merge with no schema change. No new evidence field is required.

**Force 6 — Final approval semantics belong to merge.** ADR-0086 deliberately kept the default PR policy pack `constrained` (not `approval-gated`), noting that the approval gate for *merging* is this slice. The default merge policy pack therefore makes `merge` `approval-gated`: a merge cannot proceed without a satisfied, unexpired approval token. This is the explicit high-risk confirmation AC1 requires; the gateway fully supports the `approval-gated` → `approval-required` path the kernel already implements.

**Force 7 — Guided recovery for blocked and failed merges.** AC3 requires precise blocker and recovery information. Every neutral blocker code and every neutral rejection reason maps (via exhaustive tables reusing the #473/#474 recovery vocabulary) to a recovery disposition (`retryable` / `user-fixable` / `policy-forbidden` / `none`) and, where one fits cleanly, a recovery action hint. Branch deletion after a successful merge is honoured as a guarded, non-fatal best-effort follow-up: a failed deletion never fails the merge, and a protected head branch is never deleted absent the `protected-branch-delete` provider capability.

### Scope boundary (Issue #478)

In scope: a new contracts leaf `git-merge.ts` (merge-readiness model + neutral blocker taxonomy reusing `GitDeliveryMergeBlockReason`, strategy-eligibility derivation, merge recommendation, rejection taxonomy + exhaustive disposition/error-code tables, pure derivations and guards); a dedicated merge gateway in keiko-tools (pure orchestrator + narrow two-method `GitMergeAdapter` port + merge-only connector operation set + GitHub merge-error classifier + `mergeable_state` mapper); a merge adapter backed by the GitHub connection that reads readiness and executes the merge, with a guarded non-fatal branch-deletion follow-up; server merge preview/execute routes reusing the gateway, the ledger, and a default-safe `approval-gated` merge policy pack; a new sibling UI card `GovernedMergeCard.tsx`.

*Amended by #4614 (Release 2):* the `GitMergeAdapter` port is now served by the configured GitHub
connection (`createGitHubMergeProvider`): readiness reads, the head-pinned merge write and the
guarded branch deletion are connection requests, and no product path shells `gh api`. The `gh`
argv builders survive only as test fixtures.

Out of scope: autonomous or background auto-merge scheduling; merge-queue *submission* (queue *position* is read and surfaced as a blocker, but the gateway does not enqueue); general history-rewrite tooling; non-GitHub provider rollout (provider-neutral seams preserved, not implemented for a second provider); merge-conflict *resolution* tooling (conflicts are surfaced as a blocker with recovery advice, not resolved).

**Clarification (Issue #2865, 2026-07-31).** ADR-0135's GitHub native auto-merge rule governs
Keiko's own contribution workflow for pull requests targeting this repository's `dev` branch. It
does not amend this product-feature boundary. The Governed Merge Gateway continues to execute only
an explicit, approval-gated merge request after visible readiness evaluation; it does not arm,
schedule, or background-monitor provider auto-merge.

**GitHub Pod in Chat (#4613).** The connector registers an explicit merge request that reuses the
neutral readiness and strategy contracts. Chat identifies the repository through its bound Pod and
uses the existing connector publication confirmation in every autonomy mode. Chat recognizes
affirmative merge commands in English and German. A person using another language can request
the merge in either supported language. Each request identifies one numbered pull request, and
any explicitly named repository or strategy must match the proposed change. The Chat rules for
repository location phrases and reciprocal Jira–pull request links also recognize English and
German. The confirmation shows
the target PR, head and base revisions, base branch and strategy. After approval, the provider
rechecks the approved head, applicable reviews, app-bound checks, branch rules and required
conversation resolution. The preview pins the current GitHub branch tip from
`baseRef.target.oid` and confirms it with the REST branch-detail endpoint. The PR's
`baseRefOid` and REST `base.sha` can retain an earlier commit after that branch advances.
Immediately before dispatch, Keiko reads the open PR again to match its head and destination
repository and ref, then reads that live branch again to match the approved base SHA. It sends
the approved head as the native merge
request’s `sha`. GitHub checks the head atomically. Its merge endpoint has no base-SHA
precondition, so the base may change between the last read and the write. Success also requires
an independent PR read with `merged: true`, the approved head and base branch, the same base
repository and the exact merge commit reported by the write. An uncertain outcome stays in the
existing durable publication journal to prevent a replay.

### Cross-branch ADR numbering

The governed-git feat branch uses ADR numbers 0058–0065. An independent voice-digital-twin / editor feat branch independently reused some of these numbers. These are non-conflicting while the branches are un-merged to `dev`; numbers are per-branch-local until a feat-to-dev PR is opened. The merge coordinator must verify global ADR sequencing on `dev` before merging.

## Decision

We will introduce a new contracts leaf, a dedicated merge gateway and Node executor in keiko-tools, two new server routes reusing the kernel machinery and the ledger, a default-safe `approval-gated` merge policy pack, and a new sibling UI card. keiko-contracts existing modules are **not** modified — the `merge` action kind, `GitDeliveryMergeInputs`, `GitDeliveryMergeStrategyHint`, `GitDeliveryMergeBlockReason`, the provider-state interfaces (`GitDeliveryPullRequestState`, `GitDeliveryChecksState`, `GitDeliveryMergeReadiness`, `GitDeliveryBranchProtection`), the execution error codes, and the recovery vocabulary they define are sufficient.

### D1 — The merge gateway is a third parallel execution authority in keiko-tools

`packages/keiko-tools/src/git-merge-gateway.ts` (pure) defines:

- `GitMergeCommand` — `{ kind: "merge", ownerAndRepo, prExternalId, baseBranchName, headBranchName, mergeStrategy: GitDeliveryMergeStrategyHint, deleteBranchAfterMerge, expectedHeadRefHash? }`. The branch names are structured operands the content-free `GitDeliveryMergeInputs` deliberately omits; they are needed for policy targeting (base) and the optional branch deletion (head). The optional `expectedHeadRefHash` is forwarded as the GitHub merge `sha` guard so the merge fails closed if the head advanced after readiness was read.
- `GitMergeAdapter` — the narrow provider port with exactly two typed methods: `readMergeReadiness(req)` (a read of the provider's neutral merge-readiness facts) and `mergePullRequest(req)` (the merge execution). No generic `run(args)` escape hatch and no delete method on the port surface beyond what `mergePullRequest` performs internally as a guarded follow-up.
- `classifyGitMergeRejection(output)` maps redacted GitHub provider failures to a neutral `GitMergeRejectionReason`. Rate-limit phrases precede permission-denied phrases, and head-modified phrases precede not-mergeable phrases.
- `evaluateGitMergeEffectivePolicy(decision, base, capabilities)` — preview-predicts-execute, mirroring the PR/publish gateways.
- `runGitMerge(request, deps)` — the merge lifecycle orchestrator. It reuses `evaluateGitPreflight` (`merge` → `preflightNoLocalPrecondition`, unchanged), `evaluateGitPolicy`, and the `GitMutationLifecycleResult` shape. After preflight and the policy/approval gate pass, it reads readiness through the adapter, evaluates the **readiness gate** (block when a blocking blocker is present), and only then calls `mergePullRequest`. It returns a `GitMergeLifecycleResult` wrapping the lifecycle result with the readiness summary and the live rejection descriptor.

The local kernel, the local adapter, the publish gateway, and the PR gateway are **unchanged**.

### D2 — Workspace-bound GitHub connector transport (#4614)

`packages/keiko-tools/src/git-merge-node.ts` implements `GitMergeAdapter`. Git Delivery binds
each request to the active GitHub connection and immutable repository ID verified from the
workspace remote. The shared provider builds typed read requests for pull facts, repository merge
strategies, reviews, head checks and branch protection. The existing gateway maps their bounded
projections to the provider-neutral readiness and rejection vocabulary. An opaque protection
404 requires an independent branch metadata read with `protected: false`. Review reads page
within a fixed count and the original deadline. An incomplete list leaves readiness unknown.

CI observation, failure details and the delivery journey use closed operations on the same
connection. They retain the existing revision, pagination, deadline and response-size checks.
When a required workflow cannot be established inside the workspace repository scope, readiness
remains unknown. Missing connector ports fail closed. Git Delivery uses native Git for local
checkout facts such as the workspace remote. The former GitHub CLI adapters and argv builders
are removed from the shipped runtime. Scripted subprocess and argv regression fixtures live
under `tests/support/github-cli-regression`.

A required workflow may live in another repository in the current GitHub Pod. The connector
checks its immutable repository ID and slug before reading the workflow revision. A policy which
names a repository outside that Pod cannot be verified through the workspace binding.

A person confirms the exact merge in every autonomy mode. Immediately before dispatch, the adapter
reads the pull request again and requires the approved repository, base branch and head on an open,
ready pull request. The GitHub merge request carries the head SHA as a provider-side guard. GitHub's
endpoint supplies no atomic compare for the base branch. A separate native pull request read
confirms the merged result for the approved head and base branch in the exact repository. When the
write receipt includes a merge commit, the read must also match that commit. An acknowledged merge
with missing confirmation is recorded as unconfirmed. A potentially dispatched merge with an
unusable receipt and no confirmation is recorded as unknown. In both cases Preview refreshes the
pull request before the UI offers another merge. An explicit native refusal or a known
pre-dispatch stop retains its own outcome.

If the person approved deleting the head branch, the adapter verifies that the observed merge used
that branch in the workspace repository. The connector's existing branch-deletion preview and its
fresh read verify that the branch still points to the approved head and has stable impact. The
optional cleanup refuses default or protected branches and any branch that another open pull
request uses. A cleanup refusal leaves the confirmed merge successful. The connector holds credential custody under
ADR-0128 D2 and logs body-free operation outcomes. ADR-0135 continues to govern integration
into Keiko's protected development branch.

### D3 — Neutral merge-readiness model and blocker taxonomy in the contracts leaf

The shared protection reader distinguishes `protected`, `unprotected`, `unknown` and unavailable
transport. A protection-endpoint 404 alone is ambiguous; only a successful bounded branch metadata
read with the exact requested name and `protected=false` establishes absence. A protected or
unreadable branch remains unknown. A failed, truncated or timed-out review read likewise does not
establish zero reviews. Readiness retains observed PR/protection blockers and reports provider
uncertainty with `ready=false`; the same uncertainty prevents signing-preflight and action-sheet
readiness from treating the target as unprotected. Ruleset union, complete check/status pagination
and exact-head technical-readiness projection are the further #3388 work on this same owner.

`packages/keiko-contracts/src/git-merge.ts` defines `GitMergeReadinessSummary` (`schemaVersion`, `mergeable: boolean`, severity-ranked `blockers: GitMergeReadinessBlocker[]`). The blocker code vocabulary **reuses** `GitDeliveryMergeBlockReason` (`checks-failing` / `approvals-missing` / `conflicts` / `branch-protection` / `merge-queue-position` / `provider-policy`) plus a `pr-not-open` / `pr-already-merged` / `draft-pr` set for lifecycle states, so the #471 seam is the canonical taxonomy. `gitMergeReadinessFor(input)` derives the summary purely from the provider-state facts (`GitDeliveryPullRequestState`, `GitDeliveryChecksState`, `GitDeliveryBranchProtection`) the server gathers and passes in — no IO, no network. Blocking blockers precede advisory blockers by construction.

### D4 — Strategy eligibility is the intersection of policy-permitted and provider-capable strategies

`GitMergeStrategyPolicy` (`allowedStrategies: GitDeliveryMergeStrategyHint[]`) expresses the deployment's permitted strategies; the provider repository advertises its capable strategies. `deriveEligibleMergeStrategies(requested, policy, providerCapable)` returns the eligible set (intersection), a deterministic default selection, and whether the requested strategy is eligible. A requested strategy outside the eligible set yields a `strategy-unavailable` block. The UI strategy selector is populated from the eligible set returned by the preview; it never defaults to a hard-coded strategy (AC2).

Preview distinguishes a verified empty intersection from a read that could not verify the provider's
capabilities or branch rules. An incomplete read reports unknown requested-strategy eligibility and
offers no strategies. A new Preview retires the previous choices until its own response arrives.
The correlated readiness observation records the provider strategy count only for a complete read.
Preview and the live merge gate project these facts through the same provider readiness evaluation.


### D5 — Provider-failure normalization: neutral rejection enum in contracts, GitHub classifier in keiko-tools

`GitMergeRejectionReason` is a closed union: `not-mergeable | checks-failing | approvals-missing | conflict | head-modified | strategy-unavailable | branch-protection | already-merged | not-found | permission-denied | rate-limited | provider-unavailable | unknown`. Exhaustive `GIT_MERGE_REJECTION_ERROR_CODE` and `GIT_MERGE_REJECTION_DISPOSITION` tables map each reason to a `GitDeliveryExecutionErrorCode` and a `GitDeliveryRecoveryDisposition` (both reused). `classifyGitMergeRejection` (keiko-tools) matches GitHub's English error tokens against an ordered phrase table; the neutral enum and tables (contracts) change slowly and are test-driven in isolation.

### D6 — Default merge policy pack: merge is approval-gated and bound to the active Authority Envelope

`KEIKO_DEFAULT_MERGE_POLICY_PACK` (server) authorises `merge` as `approval-gated` (`requiredApprovers: []` — at least one approver of any identity), with `defaultRule: { decision: "blocked" }` so every other action kind is fail-closed. This is the explicit final-approval gate AC1 requires. Base-branch namespace and risk-ceiling enforcement happen in the readiness layer (which is where merge prerequisites live); the policy pack governs *authorization* (may this action proceed, and does it need approval). Governed merge additionally requires a current server-owned runtime Authority Envelope -- or, once the delivering Code task run has settled, that run's durable delivery record for exactly the pull request being merged (ADR-0086 D10, #3390), which binds the merge approval to the same `runId` and `envelopeDigest` the run delivered under; no environment switch grants delivery authority. The pack is built in; no setting replaces it.

Preview checks the same admission using the observed pull request head and reports a read-only
availability verdict. A missing accepted task or a delivery for a different revision leaves Merge
disabled and links to the pull request on its repository's GitHub server. The Preview check issues
no approval or execution claim. The correlated `git.delivery.readiness.observed` line carries a
closed `mergeAuthority` value. If the local lookup fails, the preview keeps the repository link and
records the failure on its readiness line.

The Authority Envelope is re-checked immediately before provider dispatch. If continuity is lost
before the write, the route returns the correlated 403 and records the `blocked`, `authority-denied`
and `policy-forbidden` disposition. Confirmation and branch cleanup still check continuity after
a potentially dispatched write. A refusal at either step preserves the observed write disposition.
The terminal activity log carries the body-free outcome for each governed merge.

### D7 — Git opens the governed merge card

`GovernedMergeCard.tsx` is the Merge pane opened by the Git window's **Merge…** action. It owns
strategy selection, readiness and blockers, final high-risk approval, and recovery. The Git window
supplies the selected repository context. Submitting a merge retires the preview and passes the
captured target and approval requirements to the route. A further attempt requires a fresh Preview.
#4876 retires the standalone `governedMerge` window type.

### D8 — AC5 test strategy: fake-adapter unit/integration tests gate CI; Playwright e2e covers preview and blocked states

Contract tests prove the pure readiness/strategy/rejection derivations. keiko-tools tests inject a deterministic fake `GitMergeAdapter` (no `gh`, no network) and prove: the readiness gate blocks a not-mergeable PR before `mergePullRequest` is called; the policy/approval gate blocks without a token; the classifier's ordering invariant holds; and the gateway never calls anything but the narrow adapter (no-bypass). Typed connector tests exercise merge strategy mapping, pinning and branch-deletion rules. The retained scripted spawn fixtures replay historical command envelopes through the typed adapter to preserve the readiness and rejection regressions. Server integration tests inject the seam and prove policy/approval/readiness blocking, content-free evidence append, and rejection→recovery projection. These run in the required `ci` job with no live GitHub credentials. A non-gating Playwright e2e (`tests/e2e/config/playwright.issue-478-merge-governance.config.ts`) drives the packaged app for the read-only preview and blocked-merge state.

## Consequences

### Positive

- Merge becomes a governed release decision: policy + final approval + readiness gate + provider enforcement + content-free evidence, with no second policy system, no new evidence schema, and no npm dependency.
- The neutral `GitDeliveryMergeBlockReason` seam left by #471 is finally wired into a readiness model and an execution authority.
- The content-free invariant holds by construction: merge inputs carry no free content; readiness facts are counts/enums; the classifier operates only on redacted output.
- The narrow two-method `GitMergeAdapter` port keeps the connector transport independent of the orchestrator.

### Negative

- A current, authorized GitHub connection and workspace repository binding are required. The readiness and confirmation reads add bounded GitHub requests to each merge attempt.

### Neutral

- `GIT_MERGE_COMMAND_RULES` is structurally independent of the mutation, publish, and PR allowlists. Adding a merge sub-path touches only the merge rules.
- `KEIKO_DEFAULT_MERGE_POLICY_PACK` encodes the approval-gated default; it is built in, and only tests inject another. No default behaviour changes until governed git delivery is explicitly enabled.
- Branch deletion after merge is honoured as a guarded, non-fatal follow-up; deployments that prefer GitHub's own auto-delete-head-branch setting can pass `deleteBranchAfterMerge: false`.

## Alternatives Considered

These record the reasoning of the original #478 decision. The `gh api` transport they compare
against was retired by #4614; the separate merge authority they argue for still stands.

### Alternative 1: Discover readiness by attempting the merge and classifying the rejection

- **Pros**: No extra provider read; one round-trip; the provider is the ultimate authority anyway.
- **Cons**: AC1 requires readiness to be *visible* before execution and the merge to be *blocked* when prerequisites are missing — not attempted-and-rejected. A speculative merge call also risks partial side effects on some providers and produces a worse user experience (a failed attempt instead of a clear pre-merge blocker list).
- **Why rejected**: Force 2. Readiness must be read and shown before the merge call; the provider rejection remains the backstop, not the primary signal.

### Alternative 2: Extend the PR gateway (git-pr-gateway.ts) to add a merge method

- **Pros**: One gateway; reuses the PR `gh api` adapter infrastructure.
- **Cons**: The PR allowlist explicitly excludes merge/delete (ADR-0086 D1); the PR port has create/update methods only; the merge failure taxonomy (405/409/422-required-checks) is distinct. Adding merge would erode the PR gateway's no-merge invariant and widen its allowlist.
- **Why rejected**: Force 1. Merge is a structurally independent operation with its own endpoint, allowlist, and taxonomy.

### Alternative 3: Encode base-branch and strategy constraints in the merge policy pack instead of the readiness layer

- **Pros**: One place (the policy pack) for all gating.
- **Cons**: The policy evaluator selects one decision per action kind; it cannot express "approval-gated AND base-restricted AND strategy-restricted" in a single rule. Merge prerequisites (checks, approvals, conflicts, strategy compatibility) are provider facts that belong in the readiness model, not in a static policy pack.
- **Why rejected**: Force 6 / D6. Policy governs authorization (proceed + approval); readiness governs release conditions. Keeping them separate matches the policy model and keeps the pack simple.

### Alternative 4: Add @octokit/rest as an npm dependency for the merge call

- **Pros**: Type-safe; no subprocess.
- **Cons**: Adds supply-chain surface and makes Keiko the token custodian, breaking the token-isolation invariant.
- **Why rejected**: Force 4 / ADR-0086 Alternative 2. The `gh api` subprocess preserves token isolation at the process boundary.

## Related

- ADR-0080: Governed Git delivery contracts (`merge` action kind, `GitDeliveryMergeInputs`, `GitDeliveryMergeStrategyHint`, `GitDeliveryMergeBlockReason`, provider-state interfaces reused unchanged)
- ADR-0081: Governed Git mutation execution kernel (`merge` → `preflightNoLocalPrecondition` unchanged; lifecycle result shape reused)
- ADR-0082: Governed Git approval and preview surface (read-only BFF preview pattern)
- ADR-0083: Governed Git mutation evidence ledger (`buildGitDeliveryEvidenceRecord` records the merge envelope unchanged)
- ADR-0085: Governed remote publish gateway (parallel gateway pattern mirrored; publish gateway unchanged)
- ADR-0086: Governed pull request gateway (parallel gateway pattern mirrored; PR gateway unchanged; merge was deferred to this slice)
- ADR-0019: Modular Package Architecture (leaf-package rule; dependency direction; `arch:check`; god-module threshold)
- ADR-0051: Design System visual-regression and acceptance gate (globals.css untouched; inline CSS vars only)
- ADR-0043: Enforced Execution Isolation (sandbox network policy; since #4614 the merge and its readiness reads are GitHub connection requests and no `gh` process is started)
- Issue #478: Merge governance, protected-branch enforcement, and guided recovery flows (this ADR)
- Issue #470: Epic — governed end-to-end Git delivery

## Date

2026-06-26
