# ADR-0084: Governed Local Git Flows and Commit-Intent Composition

## Status

Accepted

## Context

Epic #470 has established the governed Git delivery foundation in three prior slices:

- ADR-0080 (#471): typed contract surface — action kinds, risk taxonomy, lifecycle envelope, policy evaluator.
- ADR-0081 (#472): mutation kernel — single execution authority (`runGitMutation`), preflight evaluators, narrow adapter port, no-shell spawn boundary.
- ADR-0082 (#473): approval and preview presentation layer — content-free action sheet, BFF projection route.
- ADR-0083 (#474): evidence ledger — bounded append-only record for every terminal outcome, audit-export route.

Issue #475 assembles these layers into the first end-user-visible governed local write flows: branch creation and switching, staging and unstaging, and commit with interactive preview. It also introduces commit-intent composition — typed quality warnings and a deterministic suggested prefix derived from the staged changeset — without touching the Model Gateway.

Six forces constrain the design:

**Force 1 — Kernel as sole execution authority.** Every local mutation must flow through `runGitMutation`. No parallel orchestrator, no generic shell escape, no widening of the read-only terminal allowlist (`isTerminalCommandAllowed`, ADR-0018).

**Force 2 — Reuse the ledger.** Evidence for the new flows is recorded by the existing `recordGitDeliveryMutationEvidence` and the existing `buildGitDeliveryEvidenceRecord` builder. No parallel evidence subsystem.

**Force 3 — Strict leaf purity.** keiko-contracts is IO-free, clock-free, and depends on no `@oscharko-dev/*` package. New contract modules must honour this invariant; `arch:check` enforces it.

**Force 4 — Content-free invariant.** Warnings, violations, and evidence records carry typed codes, counts, byte-lengths, and branch names — never raw commit message bodies, diff content, file contents, or path strings beyond the top-level structural areas already permitted by the kernel snapshot.

**Force 5 — Deterministic-first posture.** Suggestions and quality analysis are heuristics computed from typed structural facts (staged file count, distinct top-level path areas, a WIP marker regex). No Model Gateway call is required for #475.

**Force 6 — No terminal-allowlist widening.** `git switch` (branch switching) must be routed through a new governed kind, not through the existing read-only terminal policy. The contract must grow by one kind; the terminal allowlist must not.

### Scope boundary (Issue #475)

In scope: new keiko-contracts leaves for commit message policy and commit intent; the `branch-switch` kind addition to the existing action-kind union; a read-only snapshot reader and staged-path summary in keiko-tools; server execution routes for branch/staging/commit reusing the kernel and ledger; a keiko-ui governed flow surface.

Out of scope: remote push, PR creation, or merge (#476–#478); hunk-level staging (path-level only); Model Gateway calls; a new evidence schema or a new ledger; breaking-change detection; session correlation beyond what the existing evidence record carries.

**Amendment (Issue #3494, 2026-09-15).** The desktop project header projects the checked-out
repository branch through the existing read-only branch snapshot and governed create/switch flows;
a Task Workspace identifier is never presented as a Git branch. A selected non-Git project may be
initialized only after explicit confirmation through the bounded
`POST /api/git-delivery/repository/initialize` bootstrap route. That route accepts the server-owned
`projectId` and the literal initial branch `main`, resolves the path from the project catalog, and
constructs the fixed `git init --quiet --initial-branch=main` argument vector. It accepts no path,
remote, credential, or free Git argument, rejects already initialized or unresolved projects, and
emits body-free correlated activity. Once the repository exists, every branch mutation continues
to use the governed D1/D5 execution path below.

### Cross-branch ADR numbering

The governed-git feat branch uses ADR numbers 0058–0062. An independent feat branch (voice digital twin) independently used numbers 0058–0069. These are non-conflicting while both branches are un-merged to `dev`; the numbers are per-branch-local until a feat-to-dev PR is opened. The merge coordinator must verify that the final ADR numbering on `dev` is globally sequential and adjust if needed before merging.

## Decision

We will introduce two new strict-leaf modules in keiko-contracts, extend the existing action-kind union by one kind, add a read-only snapshot reader and intent summary builder in keiko-tools, add two new server route groups that reuse the existing kernel and ledger, and add a governed local flow surface in keiko-ui.

### D1 — Layer placement

**keiko-contracts** gains two new strict leaf modules:

- `git-commit-policy.ts`: a pure commit message policy validator. Its public surface is `GitCommitMessagePolicy` (config: conventional-commit type/scope prefix, optional DCO signoff trailer, optional issue-key pattern, subject byte length cap), `GitCommitMessageViolationCode` (closed string-literal union: `empty-subject | missing-conventional-prefix | disallowed-type | subject-too-long | missing-issue-key | missing-signoff`), `GitCommitMessageValidation` (discriminated union on `ok`), `validateGitCommitMessage(message, policy)` (pure; content in, typed codes out — no raw message content retained), and `KEIKO_DEFAULT_COMMIT_MESSAGE_POLICY` (conventional-commit enabled with the 11 types this repository uses; issue-key and signoff disabled by default). Each rule is a separate helper to stay within the 50-line/complexity-10 lint envelope.

- `git-commit-intent.ts`: a pure deterministic quality analyser. Its public surface is `GitCommitChangeSummary` (produced in keiko-tools: `stagedFileCount`, `areaCount`, `areas` as distinct top-level path segments bounded to 12, `touchesTests`), `GitCommitQualityWarningCode` (closed union: `mixed-scope | wip-marker | large-change | empty-body | non-conventional-subject`), `GitCommitIntentAnalysis` (warnings, mixed-scope flag, WIP flag, optional suggested type / scope / subject-prefix scaffold), and `analyzeGitCommitIntent({summary, message?, largeChangeThreshold?})` (pure; no IO, no model call).

The `branch-switch` action kind is added to the existing `GitDeliveryActionKind` union in `git-delivery.ts` (10 → 11 kinds), assigned `local-mutation` risk class in `GIT_DELIVERY_ACTION_RISK_DEFAULTS`, and given its own `GitDeliveryBranchSwitchInputs` member in `GitDeliveryResolvedInputs`. All exhaustive per-kind tables (preflight dispatch, preview file count, action-sheet `affectedBranchOf`) receive the new case; a compile error in any exhaustive mapped type or switch enforces this at the kernel and server layers.

**keiko-tools** gains:

- A read-only worktree snapshot reader (`git-worktree-snapshot-node.ts`) using a dedicated read-only command rule set (subcommands: `status --porcelain=v2 --branch`, `rev-parse`, `branch --list`, `remote`, `diff --cached --name-only`). This is structurally separate from `GIT_MUTATION_COMMAND_RULES` and does not widen the mutation allowlist.
- A pure `summarizeStagedChangeset(stagedPaths)` builder producing `GitCommitChangeSummary` (area = first path segment; tests detected by pattern; areas bounded to 12 distinct values).
- The `branch-switch` kind wired through `runGitMutation`: new `switchBranch` method on `GitLocalMutationAdapter`, `buildBranchSwitchArgv` pure builder, `preflightBranchSwitch` preflight evaluator (blocking finding `switch-target-missing` when the target is not in known local branches; advisory `detached-head` when HEAD is already detached), and `GitBranchSwitchCommand` in `GitMutationCommand`.

**keiko-server** gains two new route groups under `packages/keiko-server/src/gitDelivery/`:

- `localMutationRoutes.ts`: `POST /api/git-delivery/local-branch/create`, `/local-branch/switch`, `/staging/stage`, `/staging/unstage`. Each handler admits writes only through the active server-owned runtime Authority Envelope, validates the typed envelope (allowed keys, secret-shape scan, unsafe-format-char scan), reads a fresh snapshot via the snapshot reader, calls `runGitMutation`, records evidence via `recordGitDeliveryMutationEvidence`, and returns a content-free outcome.
- `commitRoutes.ts`: `POST /api/git-delivery/commit/preview` (read-only: snapshot + staged paths → `analyzeGitCommitIntent` + `validateGitCommitMessage` + `evaluateGitPreflight` + `evaluateGitPolicy`; returns a content-free preview object; no mutation) and `POST /api/git-delivery/commit/execute` (message-policy gate first; if violations present, record blocked evidence and return typed violation codes before the kernel runs; else `runGitMutation` → evidence → content-free outcome).

**keiko-ui** gains a `GovernedGitFlowCard` desktop window (`registerWindowRender` type `"governedGitFlow"`) walking the Branch → Staging → Commit composer sequence, calling the new API routes, and rendering intent warnings and message-policy violations as text badges with `aria-live` regions. Inline styles via CSS custom properties only; `globals.css` is not touched.

### D2 — Commit-message policy is enforced at the server route, before the kernel

`validateGitCommitMessage` runs in the commit-execute handler before `runGitMutation` is called. A policy violation produces a content-free 409 with typed `GitCommitMessageViolationCode[]` and records a blocked evidence entry via `recordGitDeliveryMutationEvidence`. The kernel never sees a message that violates policy. The policy configuration is injected server-side from trusted config; it cannot be overridden from the request body.

This placement ensures the kernel remains a narrow execution primitive that knows only `messageByteLength` from the evidence perspective — it does not validate message semantics — while the policy gate is fully covered by server-route tests independently of kernel tests.

### D3 — Suggestions are deterministic heuristics, not model calls

`analyzeGitCommitIntent` derives its output entirely from `GitCommitChangeSummary` facts and the optional draft message string: `mixedScope` from `areaCount > 1`, `isWip` from a regex on the subject, `large-change` from a configurable file-count threshold, `suggestedScope` from the dominant single area, `suggestedType` from structural signals (`touchesTests` + single test area → `"test"`; single docs area → `"docs"`), `suggestedSubjectPrefix` assembled when both type and scope are derivable. No gateway call, no latency, no non-determinism.

### D4 — Content-free invariant is maintained by construction

`GitCommitMessageValidation` returns only `GitCommitMessageViolationCode[]`, never a substring of the message. `GitCommitIntentAnalysis` returns typed codes, flags, and a scaffold string assembled from derived structural tokens — never the raw staged paths or diff content. `GitCommitChangeSummary` carries `areas` (top-level path segments, bounded, low-sensitivity structural tokens) and counts; no full file paths, no diff hunks, no commit message body. Evidence records for this flow carry the same content-free fields as the ledger already defines (ADR-0083 D3).

### D5 — `branch-switch` is a governed kind, not a generic checkout

`git switch` modifies HEAD, can trigger repository hooks, and is a mutation. Routing it through the governed surface means it is subject to the same preflight evaluation (D1), policy evaluation, evidence recording, and approval model as every other local mutation kind. The alternative — routing branch switching through the read-only terminal policy or through an ungoverned shell call — would create a mutation path outside the kernel's authority, which ADR-0081 D1 prohibits.

## Consequences

### Positive

- The first end-user-visible governed local write surface (branch / staging / commit) is built entirely on the existing kernel, ledger, and policy evaluator — no new orchestration logic, no new evidence schema, no new approval model.
- Commit message policy is enforced fail-closed at the server before the kernel executes; a new type or team convention can be added by changing the injected `GitCommitMessagePolicy` config, not code.
- Quality warnings and suggested prefixes are deterministic and instantaneous; they require no model availability and produce reproducible output for the same staged changeset.
- The `branch-switch` addition is purely additive and compile-enforced: every exhaustive per-kind table becomes a compile error until the new case is handled.
- Staging (path-level) and branch switching are now governed and evidenced, closing a gap where local mutations could otherwise occur outside the audit record.

### Negative

- Adding `branch-switch` to the action-kind union requires coordinated updates across every exhaustive per-kind table in `keiko-contracts`, `keiko-tools`, and `keiko-server`. This is mechanical but spans multiple files.
- The commit-preview route performs a snapshot read and three pure evaluations on every preview call. For large repositories with many staged files, the porcelain parse has measurable latency; this is a local single-host deployment (ADR-0019 architecture thesis) so it is acceptable at the current scale, but a hot-preview path (on every keystroke) would require debouncing in the UI.
- Path-level staging only — no hunk editor. Users who want partial-file staging must use a separate tool for this flow; this is an explicit scope cut.
- Remote check linking (CI status, branch protection checks) is not surfaced in the commit preview. The preview shows local verification context only; linking to remote check runs is deferred to #476 / #477, where the provider adapter is introduced.

### Neutral

- The read-only snapshot reader has its own command rule set, structurally separate from `GIT_MUTATION_COMMAND_RULES`. Adding a new read-only subcommand to the snapshot reader does not touch the mutation allowlist, and vice versa.
- `KEIKO_DEFAULT_COMMIT_MESSAGE_POLICY` mirrors this repository's own commit style (11 conventional-commit types; issue-key and signoff disabled). Teams with stricter policies override it via injected server config. Amended (G-4, #4491): Keiko no longer imposes the convention on every repository. With no explicit `gitCommitMessagePolicy` setting, the governed commit applies the Conventional check only when the repository declares one (a commitlint configuration, or a `commitlint` key or `@commitlint/*` dependency in `package.json`); otherwise `repository-native` applies and the repository's own hooks stay authoritative. A person's explicit setting always wins, and an unreadable settings read fails closed to the Conventional check. The activity log records `messagePolicyMode` and `messagePolicySource` on a message-policy block, and the model's instructions name what each violation code asks for.
- Amended (G-4/G-5, #4491): the verified-commit review is built from Git's exact `--numstat` counts (rename detection on, so a pure rename is one entry), not from a size-bounded patch. A change larger than the 50-path list says so (`pathsTruncated` with the true `fileCount`) and still reaches the person; the commit stays bound to the staged tree digest, never to the display. `review-incomplete` remains only for a path the review cannot place or a payload its contract refuses. A stage review reads each side within 8 MiB; a larger side, a change past the line-search bound or an unsettled line-ending conversion sets `countsUnavailable` instead of failing or counting zero (the card then shows no line counts), and a failed read names its closed `readFailure` (`truncated`, `exit-nonzero`, `spawn-failed`) on the stage-propose line.
- Amended (U-26, #4491; owner decision 2026-11-24, work-ending limits): a file's size never fails the raw status read or a staging. A regular file above the governed stdin contract (64 KiB; 1 MiB for the status comparison) is never read whole: it is inspected as a size-and-identity handle, streamed in 1 MiB chunks for its blob id and candidate digest, and hashed by Git itself by path (`hash-object [-w] -- <path>`, same filter-driver neutralisation and line-ending pins as the stdin form). The identity (device, inode, size, mtime, ctime) is re-checked after Git read the file, so a file edited or swapped for a link meanwhile fails closed as `git-stage-file-changed` (a transient drift, not a permanent cause). Git reads the file by path and so follows a symlinked parent directory: the object id Git names must therefore equal the id streamed from the validated descriptor (the raw blob id, or the LF-form id for a converted file), or the stage fails closed as `git-stage-file-changed` and the index is not promoted; an object Git wrote before the mismatch is an unreferenced loose object that `git gc` prunes, and this also covers filesystems with coarse timestamps. A directory, a device or a hard-linked file above the inline bound is the permanent `git-stage-file-not-regular` / `git-stage-file-hard-linked`, not a retryable change. A large file that changes while the status streams it is reported modified instead of failing the read. Every streamed read checks the run's abort signal between chunks, and a run that reads a large file by path gets a deadline of one minute plus 100 ms per MiB (never less than the lane's own), so no healthy multi-gigabyte file is ended by a fixed timeout. The Activity Log carries `git.large-files-streamed` (`phase` `status` or `stage-propose`, `largeFileCount`, `streamedBytes`; counts only). `MAX_CHANGED_PATHS` (10,000) in the raw scan is a runaway guard on the change list, not a limit on healthy work: it counts changed paths after a converted file's settlement, never tracked files, so a repository of any size reads, and only more than 10,000 changed paths read as truncated (until 2026-12-07 it counted every tracked path, so a repository with more than 10,000 tracked files and one change could not be staged). A Chat commit reads HEAD against the index only (`readGitStagedChangesAtHead`): the working tree is no part of a commit, so neither the number of tracked files nor an unchanged file whose name the scan cannot represent refuses one; a staged name it cannot represent is counted with the staged paths the card may not show. The candidate aggregate bound is gone; the only size bound left is the explicit in-memory read (`git-stage-file-too-large`). No status or staging path refuses a file with it, but the status re-read of a small file (`unchangedSinceRead`) still passes `MAX_CONTENT_BYTES`: a file that grew past it since the first read fails that re-read, which the scan hands to its observer while the file stays modified, never failing the read as a whole. And the status content budget still counts the bytes of small files it holds.
- Amended (interactive commit binding, #4491): the bound lane (`write-tree`, `commit-tree -F -` on a bounded standard input, one `update-ref` with an expected old value) records the same message bytes as `git commit -m` for every effective `commit.cleanup`. The cleanup is made by Git itself: the mode is read through the repository's own Git (`default`, `whitespace` and `scissors` clean an unedited message like `whitespace`; `strip` also drops comment lines with the configured comment character; `verbatim` keeps it and only completes the last line), the text is cleaned with `git stripspace [--strip-comments]`, and an unreadable or invalid mode, a cut-short or scrubbed answer is a refusal (`cleanup-unavailable`), never a hand-made guess. `auto` is resolved the way Git resolves it and is refused in every mode when all ten candidates start a line; a multi-character `core.commentChar` is read as a comment string, as Git 2.56 does, and a missing or empty marker makes every Git command fail, so the lane refuses before any write. Keiko no longer pins `commit.cleanup`. The lane otherwise leaves what `git commit` leaves: the reflog entry `commit: <first line>` or `commit (initial): <first line>` on the branch and on HEAD (Git writes the first line only, verified against Git 2.56; the subject is cut at 1,024 code points), and removal of `MERGE_MSG`, `MERGE_MODE` and `SQUASH_MSG`. The effective message (without its closing line break) is at most 65,535 bytes; the same limit is the closed policy violation `message-too-large` before the kernel runs, and both lanes refuse the same input. A branch that moved before the ref update is a `conflict`; a failed `update-ref` with the branch unmoved is a plain `precondition-failed`; a failed `update-ref` after which the branch names the new commit is a success that records `landed-after-failure`. The sequencer probe never reads an unreadable gitdir entry as absent.
- The governed-git branch uses ADR numbers 0058–0062. An independent voice-digital-twin branch independently used 0058–0069. Numbers are per-branch-local until a feat-to-dev merge; the merge coordinator must resolve the global sequence.

### Explicit model-assisted draft generation (implementation correction, 2026-09-27)

The implemented Git window offers a separate, user-triggered `/api/git-delivery/commit/draft`
operation. Ordinary previews remain deterministic and never call the model. The draft reads only
staged changes through the existing sandboxed Git reader. One Git invocation returns the NUL-delimited
file list and the patch from the same staged view. Its default output allowance is 4 MiB
(explicit narrower policies still apply); truncation is rejected, never accepted as a complete read.
Both sides of a rename or copy are checked against the workspace path denial policy before the
patch is sent to the model. Generating a whole-index draft requires the root of an active Git
worktree. A nested project receives instructions to open the worktree root. A bare repository has
no worktree and is refused before the index read. The route re-proves managed workspace authority
before reading the patch, before model dispatch and before releasing a completed suggestion.

The composer binds a suggestion to the staged patch digest when available. Discovering the branch
list later leaves that binding intact. Commit and draft generation are disabled while an index
mutation is pending. An uncertain staging failure refreshes the index and commit preview before
commit is available again. The composer retains manually entered text.

Draft assembly uses the shared context-token counter, including the response schema, output
reserve and model safety margin. The model compares removed and added content and leads with the
most consequential change. Complete patches retain blank-line edits because they can affect
rendered text, document structure or program behavior. For context-limited patches, the draft first
drops unchanged context, then bounds excerpts per file.
Original hunk coordinates locate the excerpts in the staged patch. The prompt identifies omissions
and retains the complete staged-file list. A selection whose minimal evidence cannot fit fails
explicitly. The presence of test files is insufficient evidence of successful verification.

The server normalizes the validated answer into a single-line subject, a blank line, a `-` bullet
list, a blank line and the existing Keiko footer. Trailer values retain continuation lines and paragraph breaks (Conventional Commits 1.0.0 §10); their block begins at a paragraph boundary, and reference-style `Refs #123` separators are also preserved. Ordinary trailer tokens belong to the final group of token-led or indented continuation paragraphs. A later unindented body paragraph returns earlier ambiguous labels such as `Note:` or `Summary:` to the normalized list. Explicit `BREAKING CHANGE`/`BREAKING-CHANGE`, reference tokens with a `#` value (including `Refs #123` and `Refs: #123`), and hyphenated trailer names such as `Reviewed-by` may also span unindented paragraphs. Plain colon labels remain ambiguous and follow the terminal-paragraph rule; they do not absorb subsequent body prose. Trailers, including `BREAKING CHANGE`, retain
their paragraph only when separated from prose by a blank line or occupying the whole body. Sampling uses temperature zero, with a seed only
when the model declares support. These sampling parameters alone do not guarantee identical
answers: a bounded, process-local cache retains up to 32 successful drafts per server dependency
scope, keyed by a digest of the complete staged diff, selected paths, workspace, policy, instruction and
model configuration. Concurrent identical requests serialize through the existing keyed mutex.
Unchanged inputs reuse the validated text; errors and cancelled results are never retained. This
cache is ephemeral and does not promise reproducibility after restart or eviction.

One corrective generation is allowed after invalid output, including a formatting-only subject
that overlooks evidenced nonblank edits, or after output exhaustion when a
larger allowance fits the model's declared output/context limits. Both generations share the
same deadline, armed after acquiring the draft mutex, and independently traverse gateway spend
admission. A structured response request receiving HTTP 501 may use that same corrective attempt
to request plain JSON from the same model. No policy check is weakened
and no generic success message substitutes for an unusable answer. Completion evidence records
prompt bounds, compaction, generation count and reuse without diff or message content. The same line records normalization version/rule, whether formatting changed, input trailer-like line count, output bullet/trailer counts, continuation/paragraph-break counts, and reference/breaking-marker counts. These describe the selected normalization result and persist unchanged on cache reuse; absent fields mean the selected result did not reach normalization. Each preparation/generation attempt records `git.commit.draft.attempt.completed` with its ordinal, outcome, closed failure code, bounds and any normalization evidence under the request correlation. This preserves the first rejection and its formatting even if recovery fails before normalization, is refused by the context budget, or returns a different result. Cache hits emit no attempt event. If only
the repair prompt exceeds context, preserve the original model failure and its actual call bounds;
do not report that already-processed selected changes exceeded context. Context refusal retains
the measured minimum prompt and budget. Generated and reused outcomes carry the same body-free
draft-key digest so their correlations can be joined; the cache key hashes the staged read before
gateway processing and does not imply that the route redacted the diff.

## Alternatives Considered

### Alternative 1: Model-generated commit message suggestions

- **Pros**: Higher-quality suggestions that consider full diff semantics; no need for heuristic rules.
- **Cons**: Introduces a Model Gateway dependency on every commit preview call, adding latency, non-determinism, and a new failure mode (model unavailable → preview blocked). Violates Force 5 (deterministic-first posture) and the architecture pattern established across this epic. Suggestions that depend on raw diff content also threaten the content-free invariant if the model output is persisted.
- **Why rejected**: Force 5 is explicit. Deterministic heuristics from typed structural facts are sufficient for the scoped warnings (#475) — quality warnings and a prefix scaffold, not a full drafted message. This rejection applies to automatic preview-time model calls. The separate explicit draft action is documented in the implementation correction above.

### Alternative 2: Single combined server route for all local mutations

- **Pros**: One route, one request-guard path, less code.
- **Cons**: A single route conflates the semantically distinct concerns of branch management, staging, and commit (which has a unique message-policy gate and a two-phase preview/execute lifecycle). Adding the commit preview as a read-only operation to a mutation route is architecturally incorrect — it would receive CSRF enforcement that the read-only preview does not require. Separate route groups mirror the existing `actionSheetRoutes.ts` / `evidenceRoutes.ts` pattern and give each concern one reason to change.
- **Why rejected**: Separation of concerns; the preview route is intentionally read-only and must not be conflated with mutating handlers.

### Alternative 3: Route `branch-switch` through the read-only terminal policy

- **Pros**: No contract change; no kernel extension; reuses the existing `isTerminalCommandAllowed` gate.
- **Cons**: `git switch` is a mutation. Routing it through the read-only terminal allowlist would either require widening that allowlist (explicitly prohibited by ADR-0080 D7 and Force 6) or introduce an ungoverned execution path outside the kernel's authority (prohibited by ADR-0081 D1). Either path breaks a hard invariant of the governed delivery architecture.
- **Why rejected**: Both options violate documented hard invariants. Branch switching must be a governed kind, evidenced and policy-checked like every other local mutation.

### Alternative 4: Infer commit-message policy from the repository's `.commitlintrc`

- **Pros**: Zero additional config; automatically aligned with repo conventions; familiar to developers who already use commitlint.
- **Cons**: Reading and parsing a `.commitlintrc` at runtime introduces IO in the server request path, creates a new class of config-parse failures, and requires understanding commitlint's plugin system — significantly out of scope. An untrusted `.commitlintrc` in the project root could also be crafted to widen policy, creating a trust boundary issue.
- **Why rejected**: The injected `GitCommitMessagePolicy` is the minimal typed surface that covers the concrete requirements. Commitlint integration can be a future addition that maps commitlint config to `GitCommitMessagePolicy` before injection; the gate itself does not need to know about commitlint.

### Alternative 5: Skip the commit-preview route; validate only at execute time

- **Pros**: Simpler server surface; one route per lifecycle phase instead of two.
- **Cons**: Without a preview route, the UI cannot surface intent warnings, message-policy violations, or preflight findings before the user commits. The user discovers a policy block only after submitting — a poor experience for a governed surface. The preview route also keeps `validateGitCommitMessage` out of the kernel (where it does not belong, per D2).
- **Why rejected**: The preview route is the architectural device that keeps policy validation outside the kernel while delivering feedback before execution. It is the same pattern as `POST /api/git-delivery/action-sheet` (ADR-0082 D2): read-only, projection only, no side effects.

## Related

- ADR-0080: Governed Git delivery contracts (action kinds, risk taxonomy, lifecycle envelope — extended by one kind here)
- ADR-0081: Governed Git mutation execution kernel (`runGitMutation`, preflight dispatch, adapter port — extended by one kind here)
- ADR-0082: Governed Git approval and preview surface (action-sheet BFF pattern reused for preview route)
- ADR-0083: Governed Git mutation evidence ledger (`recordGitDeliveryMutationEvidence` reused for all five new routes)
- ADR-0019: Modular Package Architecture (leaf-package rule; dependency direction contracts ← tools ← server; `arch:check` enforcement)
- ADR-0018: Terminal allowlist (read-only git baseline preserved; `git switch` explicitly NOT added)
- Issue #475: Governed local branch / staging / commit flows + commit-intent composition (this ADR)
- Issues #476–#478: Remote push, PR, merge (next children; will extend provider execution and check-linking)
- Issue #470: Epic — governed end-to-end Git delivery

## Date

2026-06-25
