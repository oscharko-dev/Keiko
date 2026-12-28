# Governed GitHub Pull Request Command Center (Issue #477)

Epic #470 · ADR-0086 · builds on the #476 governed remote publish gateway.

## Purpose

Turn a published branch into a review-ready GitHub pull request through an explicit, governed workflow
rather than a thin API call. The slice delivers a provider-neutral PR orchestration seam with a
GitHub-first adapter, deterministic metadata synthesis, a readiness model that distinguishes "the remote
PR object exists" from "the PR is ready for review", a draft-versus-ready recommendation, reviewer /
label / linkage suggestions, normalized provider-failure states, and content-free evidence for every PR
operation.

## Architecture

The PR layer is a **parallel** execution authority to the publish gateway — never an extension of it. A
pull request is a typed request over the configured GitHub connection, not `git push`; the two are
structurally independent (different transport, output shape, failure taxonomy).

| Layer        | Module                                                                      | Responsibility                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------ | --------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| contracts    | `keiko-contracts/src/git-pull-request.ts`                                   | Provider-neutral, content-free leaf: the readiness model (`GitPullRequestReadinessSummary` with `objectExists` / `reviewReady` and severity-ranked blockers), the deterministic metadata synthesizer (`synthesizePullRequestMetadata`), the draft-vs-ready recommendation, reviewer/label/linkage suggestions, and the neutral `GitPullRequestRejectionReason` taxonomy with exhaustive disposition/error-code tables. Pure: no IO, no clock, no provider field names. |
| tools        | `keiko-tools/src/git-pr-gateway.ts`                                         | The pure PR gateway: `GitPullRequestCommand` (carries the actual title/body), the narrow `GitPullRequestAdapter` port, request validation (`assertPrCreateRequest` / `assertPrUpdateRequest`), `classifyGitPullRequestRejection`, `evaluateGitPullRequestEffectivePolicy`, and `runGitPullRequest` returning a kernel-shaped `GitMutationLifecycleResult` the #474 evidence builder consumes unchanged.                                                                |
| tools (Node) | `keiko-tools/src/git-pr-node.ts` (on the `./internal/git-mutation` subpath) | `createNodeGitPullRequestAdapter`: keeps the approval, live-head and native-identity checks and reaches GitHub only through the typed pull-request provider.                                                                                                                                                                                                                                                                                                           |
| server       | `keiko-server/src/gitDelivery/githubPullProvider.ts`                        | `createGitHubPullProvider`: the typed create, update and draft-state requests over the GitHub connection the repository's Pod admits. The credential stays in the connection's custody; output is credential-redacted before classification.                                                                                                                                                                                                                           |
| server       | `keiko-server/src/gitDelivery/prExecution.ts` + `prRoutes.ts`               | `POST /api/git-delivery/pr/preview` (read-only metadata + readiness + recommendation + policy) and `POST /api/git-delivery/pr/execute` (governed create/update + evidence). Reuses the policy/evidence path. Default `KEIKO_DEFAULT_PR_POLICY_PACK`.                                                                                                                                                                                                                   |
| ui           | `keiko-ui/.../cards/GovernedPullRequestCard.tsx`                            | The pull request view (`design-system/git-window.html#pull-request`): the target, title and body, one confirmation for a new pull request, the answer in words with its next step, then the readiness and description panels. The answer's codes stand only under Technical details.                                                                                                                                                                                   |

## Transport and the token boundary (ADR-0086 D2)

The pull-request provider sends typed requests over the configured GitHub connection (no `@octokit`
npm dependency and no `gh` process). It issues only:

- `POST /repos/{owner}/{repo}/pulls` (create)
- `PATCH /repos/{owner}/{repo}/pulls/{number}` (update title / body / base)
- `graphql` `markPullRequestReadyForReview` / `convertPullRequestToDraft` (the REST update endpoint
  cannot toggle draft state)

There is **no** merge, delete, or project-board request in this provider (merge is the separate #478).
The connection holds the credential; the pull-request layer never reads it.

## Content-free guarantee (ADR-0086 D3)

PR title and body strings flow command → adapter → GitHub and command → UI (for the editable draft). They
**never** enter the evidence record: the ledger stores only `titleByteLength` / `bodyByteLength` (already
defined on `GitDeliveryPrCreateInputs` / `GitDeliveryPrUpdateInputs`). `synthesizePullRequestMetadata`
accepts no file paths, no diff content, and no commit message bodies — only counts, coarse area tokens,
typed enums, and branch names — so the user-editable draft it produces is a derivation, not raw content.

## Readiness ≠ merge-readiness (ADR-0086 D4)

The readiness model answers two distinct questions the existing preflight and provider types do not
express together:

- `objectExists` — has the provider confirmed the PR remote object exists?
- `reviewReady` — is the PR in a non-draft, non-conflict, non-error state appropriate to request review?

Readiness is a **pure derivation** in the contracts leaf, fed by the provider-state interfaces
(`GitDeliveryPullRequestState`, `GitDeliveryChecksState`, `GitDeliveryMergeReadiness`); it is NOT placed
in the snapshot preflight (which has no network access). Merge-readiness (checks passing, approvals
satisfied) belongs to the #478 merge-governance slice.

## Policy (ADR-0086 D6)

`KEIKO_DEFAULT_PR_POLICY_PACK` permits `pr-create` / `pr-update` whose **base** branch is a legitimate
integration target (`dev`, `main`, `release/*`, `feat/*`) within the `protected-or-merge` ceiling; a base
outside the allow-list is blocked with `policy-pack-blocked`. The repository's own default branch, as
the checkout records it, is always a permitted base (ADR-0086). The pack is built in; no
setting replaces it (`runGitPullRequest` also supports the `approval-gated` → `approval-required` path).
The PR surface is always registered. It becomes operational when the project worktree is known, a GitHub
connection in the Knowledge Pods hub admits the repository, provider readiness is available, and policy
allows or approval-gates the requested action.

## A person's own pull request (ADR-0085 D7)

A person creates a pull request from the Git window without a coding run. The preview returns what
would be sent and a digest of it, the person confirms once, and the grant holds for exactly that
content over exactly that GitHub connection. `KEIKO_GIT_PUSH=off` forbids it.

## Mandatory commit pinning and the live-head re-read (ADR-0086 D12)

`GitDeliveryPrCreateInputs` / `GitDeliveryPrUpdateInputs` carry a mandatory `verifiedCommitSha` (a
complete Git object id, contract-validated) — a request shaped without it is a `400`, never a silent
default. Immediately before dispatching the create/update request, the Node adapter re-reads
the named branch's live head and refuses with `precondition-failed` (no mutation call at all) when it no
longer matches; after a successful mutation it re-reads once more and reports drift rather than a false
"succeeded" if the branch moved in that narrow window. This closes the same approval-vs-drift gap
ADR-0085 D6 closes for `push`: an approval binds a claim to a specific `verifiedCommitSha`, but only a
live re-read proves the target branch still points there when the claim is redeemed. The PR preview
response carries `headCommitSha` from the live snapshot for `GovernedPullRequestCard.tsx` to capture and
resubmit as `verifiedCommitSha` on approve/execute — the user never types a commit SHA by hand.

## Tests and evidence

- contracts: `git-pull-request.test.ts` (synthesis determinism, readiness derivation, recommendation,
  exhaustive rejection taxonomy, guards).
- contracts: `git-delivery.test.ts` — `verifiedCommitSha` is mandatory and validated on `pr-create` /
  `pr-update` inputs (PR #3394 review).
- tools: `git-pr-gateway.test.ts` (argv builders, GitHub-error classifier, effective policy, lifecycle
  gates with a fake adapter).
- tools: `git-pr-node.test.ts` — the reviewer's exact #3394 scenario: a `pr-create` claim approved
  against head commit A is replayed after the branch moved to commit C; the pre-dispatch live-head
  check refuses with `precondition-failed` and the create mutation is never spawned. The equivalent
  case is proven for `pr-update`.
- server: `gitDelivery/prRoutes.test.ts` (route guards, policy block, content-free evidence,
  normalized rejection, approval-gated hold — all with a fake adapter, no network).
- ui: `GovernedPullRequestCard.test.tsx` + `.a11y.test.tsx` (metadata seeding, dispatch payloads,
  confirmation, the answer in words, WCAG 2.2 AA).
- browser evidence (non-gating, coordinator): `tests/e2e/config/playwright.issue-477-pr-command-center.config.ts` +
  `tests/e2e/pr-command-center-477.spec.ts` drive the real packaged app, proving the UI PR path reaches
  the governed BFF routes and surfaces the policy block with no client-side escape. Run with
  `npm run test:e2e:pr-command-center-477`. Evidence under `docs/git-delivery/evidence/477/`.
