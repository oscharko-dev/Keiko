# ADR-0098: Git client repository state, history, remotes, and fetch/pull sync API — read-route reuse plus a non-governing sync executor with a sibling evidence ledger

## Status

Accepted (Issue #1573, Epic #1572, 2026-06-27; amended 2026-08-31)

## Version

0.3.0

## Context

Epic #1572 redesigns Keiko's local Git surface into a single GitHub-Desktop-inspired window.
The reuse contract for that epic (`docs/git-delivery/git-client-desktop-reuse-contract.md`)
audited every Desktop flow against an existing Keiko building block and found that **most of the
surface is already satisfied by reuse**: the Changes list, per-file/scope diff, branch list, and
clone reads exist as `GET /api/git/status` / `/api/git/diff` / `/api/git/branches` in
`gitRoutes.ts`; the entire governed mutation/publish/PR/merge/evidence write surface exists under
`gitDelivery/*` and the `keiko-tools` gateways; and the window registry, rail, and design tokens
exist in `keiko-ui`. The write contract is frozen — no child issue adds a BFF mutation route.

Issue #1573 is the **API foundation** child. Its job is precisely the small set of genuine gaps the
reuse contract isolated in its Section 3, plus the read-only/preview/execute sync surface the
History and Sync panes need. It began as backend + contracts only. The later continuity-evidence
correction extends only the existing sync outcome union with `authority-denied`; it adds no route or
mutation authority.

Three forces shape this ADR.

**Force 1 — Three server-side reads are genuine gaps, not parallel implementations.** The reuse
contract §3 named exactly three reads that do not exist today and that the History tab, remote
management, and the Fetch/Pull/Push sync banner require:

1. **Commit history / log.** No `git log` endpoint exists; `gitRoutes.ts` exposes status/diff/
   branches only. The History pane cannot render a commit timeline or per-commit detail without
   one. (Hand-off: #1573 produces it, #1576 consumes it.)
2. **Remotes list.** `repositoryUrlAllowed`/clone handle a clone URL, but there is no `git remote -v`
   read endpoint to enumerate the configured remotes and fetch/push URLs of an already-open
   repository. The repository and sync surfaces need this. (Hand-off: #1573 → #1576.)
3. **Ahead/behind sync state.** The existing `parseBranch` deliberately strips the upstream tracking
   segment and `parseBranches` returns local `refs/heads` only with no upstream, so there is no
   ahead/behind/upstream datum for a fetch/pull/push sync UI. (Hand-off: #1573 → #1576 sync banner.)

Each gap is a real missing read, not a re-derivation of something that already exists. The reuse
contract §3 mandated that each be added as a **sibling `GET` in `gitRoutes.ts`** reusing
`resolveRepository`, the hardened runner, `redacted()`, and the `GitRouteOptions` byte-cap/timeout
pattern, registered alongside the existing reads. This ADR ratifies that placement.

**Force 2 — Fetch and pull are network Git, but they are not governed mutations.** The History and
Remotes gaps are pure local reads, but the Sync banner additionally needs to **execute** a fetch or
a pull. The governed Git delivery stack already has an execution kernel (`runGitMutation`, ADR-0081)
fronted by the closed `GitDeliveryActionKind` taxonomy (ADR-0080). The naive move would be to add
`fetch`/`pull` as two new action kinds and route them through the kernel. The #1572 reuse contract
§3 forbids this: the governed write contract is **frozen**, and the action-kind taxonomy is a
control-plane invariant the governed epic (#470) holds. `GitDeliveryActionKind` carries no
fetch/pull, and adding them would force a change across every exhaustive per-kind policy/risk/
preview table, widening the governed authority surface for two operations that — unlike a push,
commit, or merge — do not write to the local refs the governance model exists to protect a
fast-forward-only pull updates tracking refs and fast-forwards the current branch; a fetch updates
only remote-tracking refs. This is the deliberate reuse boundary D4 records.

**Force 3 — Sync must still be evidence-compatible and content-free.** Declining to govern fetch/pull
through the kernel must not mean declining to audit them. The governed stack's evidence pattern
(`mutationEvidenceLedger.ts`, ADR-0083) — one date-bucketed document per UTC day via
`EvidenceStore.update ?? get+put`, `deepRedactStrings`, a bounded bucket, fail-closed on corruption,
best-effort so an audit write never throws into the caller — is the proven reuse target. Sync mirrors
it in a **sibling** module rather than extending the mutation ledger, because the mutation ledger's
records are keyed to kernel outcomes and the fetch/pull outcome taxonomy is different (D5).

Clone DNS preflight refuses loopback, link-local and unspecified destinations. A DNS lookup
failure or its two-second deadline returns an explicit `403 DENIED`, without starting Git or
including the hostname in diagnostics. SSH-only aliases and proxy-only names that the BFF cannot
resolve are not supported by this preflight; use a DNS-resolvable repository hostname. A valid
URL is never reported as malformed merely because name resolution failed. This preflight does
not claim to pin SSH/Git transport resolution.

### Scope boundary (Issue #1573)

In scope: three read contracts (`git-repository-summary.ts`, `git-history.ts`, plus the read fields
of `git-sync.ts`) and the sync request/response/outcome contracts; the three read routes
(`gitRepositoryReads.ts`) plus a shared porcelain-v2 parser (`gitPorcelainStatus.ts`); the
non-governing sync executor (`gitDelivery/syncExecution.ts`), its sibling evidence ledger
(`gitDelivery/syncEvidence.ts`), and its routes (`gitDelivery/syncRoutes.ts`); the barrel exports and
route registrations; tests; and this documentation.

Out of scope: conflict resolution, merge, or push (push remains the governed publish gateway,
ADR-0085); any widening of the governed mutation taxonomy; and unrelated route or contract changes.
The additive `authority-denied` sync outcome is in scope because it is the durable reconstruction of
the already-required continuity gate, not a new execution capability.

## Decision

### D1 — Three additive read contracts reusing the existing repository-state unions

Three strict-leaf contract modules live in `keiko-contracts`, each pure (no filesystem, process,
clock, or crypto) and each reusing the `GitRepositoryState`, `GitUnavailableReason`, and
`GitRepositoryValidation` unions already exported by `git-repository.ts` (Issue #1386). The
repository-state unions remain unchanged; `GitSyncOutcome` is additively extended as described
below.

- `git-repository-summary.ts` — `GitRepositorySummary` (branch, detached, `GitUpstreamSummary`,
  ahead/behind, staged/unstaged/untracked/conflicted counts, clean flag, `GitRemoteSummary[]`,
  optional `GitLastSyncMetadata`, truncated) and a dedicated `GitRemotesResponse` reusing
  `GitRemoteSummary`. `GIT_REPOSITORY_SUMMARY_SCHEMA_VERSION = "1"`. Validators
  `validateGitRepositorySummary` / `validateGitRemotesResponse`.
- `git-history.ts` — `GitHistoryEntry` (sha, shortSha, subject, author, ISO date, refs[],
  parentCount, changedFileCount) and the paginated `GitHistoryResponse` (entries, limit, skip,
  truncated). `GIT_HISTORY_SCHEMA_VERSION = "1"`. Validator `validateGitHistoryResponse`.
- `git-sync.ts` — the sync contracts (D3): `GitSyncOperation`, `GitSyncOutcome` (16 members),
  `GitSyncBlockReason`, `GitSyncExecuteRequest`, `GitSyncPreview`, `GitSyncExecuteResponse`,
  `GIT_SYNC_SCHEMA_VERSION = "1"`, the frozen `GIT_SYNC_OPERATIONS` / `GIT_SYNC_OUTCOMES` /
  `GIT_SYNC_BLOCK_REASONS` arrays, the `isGitSyncOperation` / `isGitSyncOutcome` guards, and the
  `validateGitSyncPreview` / `validateGitSyncExecuteResponse` validators. `GitSyncPreview` imports
  `GitUpstreamSummary` from `git-repository-summary.ts`, so the upstream shape is defined once.

The barrel (`index.ts`) re-exports each module in its own `export type {…}` + `export {…}` block,
following the existing `git-repository.js` block (isolatedModules: runtime values in the value block,
types in the type block). The exports are additive; `KEIKO_CONTRACTS_VERSION` is untouched.

### D2 — The read routes reuse the hardened `gitRoutes.ts` seams unchanged in behavior

`gitRepositoryReads.ts` adds three GET handlers — `handleGitSummary` (`/api/git/summary`),
`handleGitHistory` (`/api/git/history`), `handleGitRemotes` (`/api/git/remotes`) — each wrapped in
`runFilesHandler` and each reusing the existing `gitRoutes.ts` building blocks:

- `resolveRepository(ctx, deps, options)` for selected-root containment, `rev-parse --show-toplevel`,
  and unsafe-owner / missing classification. An unavailable resolution short-circuits to a
  content-free `available: false` envelope with zeroed counts and empty remotes.
- `optionsWithDefaults` for the byte-cap/timeout normalization, and `options.runner` for the
  bounded process effect through fixed argv and the hardened `gitEnv()` (`GIT_TERMINAL_PROMPT=0`,
  `GIT_PAGER=cat`, `GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL=/dev/null`, no system/global
  config), with spawn-error → exit code 127 and a byte-cap/timeout truncation flag. Since the
  activity-log wiring (AGENTS.md §8 Rule 1), `options.runner` is the supplied runner (defaulting to
  `defaultGitProcessRunner`) wrapped by `observedGitRunner`, so an UNDECLARED non-zero outcome —
  including the spawn-boundary refusal — leaves one body-free line under the request's correlation
  id. A call site may declare an expected non-zero exit through `expectedExitCodes` (`git diff
--no-index` exits 1 to say "the files differ"), and a declared one is a success that stays off
  the log rather than a `warn` contradicting the 200 the route returns. The
  process effect is unchanged: the wrapper returns the underlying result untouched. The
  UNOBSERVED runner remains reachable as `options.runnerIdentity` for one purpose only, the
  git-summary cache's runner partition, because `runner` is now a fresh per-request closure.
- `classifyFailure` to map a non-zero status read to the existing reason union (`git-missing`,
  `unsafe-repository`, `not-a-repository`, `timeout`, `git-error`).
- `deps.redactor` applied to every response body, so any URL inside a remote is redacted at the
  boundary.

The only edit to `gitRoutes.ts` was **behavior-preserving**: `resolveRepository`,
`optionsWithDefaults`, `classifyFailure`, `interface RepositoryContext`, and
`interface NormalizedGitRouteOptions` gain `export` so the sibling file can consume them. No logic
in `gitRoutes.ts` changed, and the existing `/api/git/status` / `/api/git/diff` /
`/api/git/branches` routes were byte-for-byte unchanged. `optionsWithDefaults` has since taken the
request's correlation id as a second parameter so the activity-log wiring above can bind to it; the
response projections remain unchanged.

The three routes are registered in `routes.ts` immediately after `/api/git/branches`, each as
`handler: (ctx, deps) => handleX(ctx, deps, deps.gitRouteOptions)`, matching the existing reads'
injection of `gitRouteOptions` so tests can supply a fake runner.

#### Keiko files in the Git window (#5050)

The window requests `hideKeikoFiles=true` on status reads, including refresh probes. The server
counts unstaged changes and untracked files under the running composition's data roots and the
installation layouts of ADR-0121 D9 before it fills the row budget. It returns `hiddenKeikoCount`
separately. A byte cut still means an incomplete listing. Staged entries, renames and conflicts
stay visible because commits take the entire index and conflicts block staging. A hidden-only
checkout stays dirty. The unfiltered read, scoped reads and ignored-file metadata retain their
existing semantics.

Show Keiko files reads the ordinary listing. Stage all selects the listed unstaged and untracked
paths in each complete view. If a folder replaces a tracked file, even Git's literal pathspec
would add its hidden descendants. The window disables staging that row and Stage all until the
person shows the files. Changing the view leaves Git's index and ignore rules alone.

#### Repository-bound Chat (#4615)

A Chat bound to a single registered project root reads through the typed Git read owners.
Read views apply the current repository scope, bounded projections and the Chat content boundary.
A status, branch, remote or history list longer than one answer is shortened and marked truncated
instead of refused, so a large repository still answers with its first entries.

Every local Git write the Git client window offers has one Chat path, the `git.write` tool
(`gitDelivery/chatGitWrite.ts`). It works with any remote and needs no Pod. Each operation runs
on the existing owner, so the Chat adds no Git engine:

- stage and unstage use the governed Git mutation and its index transaction. Both the Git window and
  Chat take a staged rename back whole: unstaging its new name also restores the old one, so no
  deletion stays staged for the next commit;
- branch creation and switching use the same governed mutation;
- a commit is bound to the exact HEAD, branch and staged tree it shows, so anything staged or
  moved while the card is open makes the kernel refuse it; the commit-message policy and the
  staged conflict-marker check run when it is planned and again after the decision;
- fetch and pull use the D4 sync executor and record its sync evidence; the sync preview is read
  again after the decision, and a changed branch, remote or upstream refuses the sync as
  `changed-since-review`;
- push uses the governed publish gateway with the exact current commit, never forces, and sets
  upstream tracking only when the branch has none;
- initialization uses the initialization route's fixed `git init --initial-branch=main`.

The repository's own policy pack still applies; the default pack refuses commit and push on a
protected branch such as `main`, before a card is shown. Every write except initialization also
requires the connected folder to be its repository's own root.

The Chat's access mode decides who approves, through the product-wide matrix (ADR-0138 D2):

- index, branch and initialization changes are `workspace-contained`;
- fetch and pull reach the network and count as `internet`;
- commit and push are `delivery`.

So Ask for approval asks for every write. Supervised workspace asks for fetch, pull, commit and
push. Full access asks only for commit and push, and for a pull that names a `strategy`:
outside an accepted Code task, delivery stays approval-gated in every mode, and a merge or rebase
pull creates or rewrites commits, so it asks with a card in every mode, Full access included. A plain
fast-forward pull (no `strategy`) follows the mode as listed above. An approval binds the digest of every governed step the write runs.
For a branch creation that is the creation and the switch to it. The approval card shows the
paths, branch, remote, commit (in Git's 12-character short form) and commit message that digest
covers; a commit card lists the staged paths it takes, and the change's result does not repeat
them. A push card also names every destination, the remote's push addresses as Git resolves them
then, shown as host and path without user name, password, query or fragment, and an international
host in its ASCII form. It reads an address as Git does (a backslash is not a slash, and a tab or a
zero-width mark is not dropped, and in the scp form `user@host:path` the host ends at the first
colon and follows the last "@", as ssh reads it), and a character that would hide or reorder text,
such as a bidirectional override, a zero-width mark or a space other than the ASCII one, shows as a
replacement mark. The listed paths follow the same rule, and so does the commit message, whose line
breaks, tabs and the spaces of its language stay text; the commit itself takes the message exactly
as written. A push whose destinations do not fit
the card, or that has more push addresses than one bounded read holds, is refused as
`destination-too-long`; one whose scp path carries an "@" of its own, which would read as another
login, or whose address Git ends at a bracketed host after an "@" past the login (Git ends the
host at the "]" after the first "@[" anywhere in the address, even past the first "/"), or whose
login holds a bracket (Git ends a host that starts with "[" at the first "]", so
`[evil.example]@github.com:o/r` goes to `evil.example`), as `destination-ambiguous`; and one the executor would not push to (a password, a login outside ssh,
`git+ssh` and `ssh+git`, or a host Keiko cannot check) as `destination-not-allowed`, so nobody
approves an address they could not read or a push that could not run. A drive letter is a folder
only on Windows; elsewhere Git reads `c:/x` as the ssh host `c`, and so does the card. The push compares the reviewed addresses in the same read that decides where Git
pushes (the push preparation's read of the remote's push URLs, whose result is pinned for the
transport), so a remote re-pointed while the card is open, or before dispatch, is never pushed to;
the publish gateway records it as the closed rejection `destination-changed`, and Chat reports it
as `changed-since-review`. A fetch or pull card names where it reads from the same way, as the
transport the run selects reaches it: for a remote of a connected GitHub repository, the
repository address its Pod binds, which the native fetch contacts and no user URL rewrite reaches;
otherwise the one address Git fetches from (the remote's first URL, read in the fetch's own config
scope: the user's URL rewrites apply, the system scope is off as it is for the fetch). Both share
the `destination-too-long` and `destination-ambiguous` refusals. A fetch or pull given no remote
reads from the branch's configured remote (`branch.<name>.remote`), else the only remote, else
`origin`, never the prefix of the remote-tracking ref, which a fetch refspec may map anywhere; a
fetch names that remote to Git, so the run reads from the remote the card showed, and a fetch that
cannot tell (several remotes, none of them `origin`) is refused as `no-remote`. The approved run
resolves the remote and its address again after the decision and refuses with
`changed-since-review`, fetching nothing, when the remote or the branch's remote was re-pointed
while the card was open. Git then never resolves the remote again: the run reads the remote's
effective address once in the network run's own config scope, compares it with the reviewed one
and hands Git a private remote pinned to exactly that address (an include file carrying the
remote's other settings, from its refspecs, tag option and pruning to its proxy, upload-pack command
and partial-clone filter; `followRemoteHEAD` alone is not carried, as Git applies it only under the
fetching remote's own name, so the run applies it for the original remote itself, below). A pull
first fetches every refspec of the remote through it, as a plain pull does, then names to Git the
remote branch it merges. The card captures the upstream it shows together with the remote branch
that upstream names (`origin/main` and `refs/heads/main`, or whatever branch a custom fetch mapping
gives that name); right before Git runs, the branch's upstream is read once more and its name,
remote and remote branch must all still be the card's, so a `branch.<name>.merge` or fetch mapping
written afterwards is never followed, and a mapping the card already showed is kept. Because Git
records `refs/remotes/<remote>/HEAD` only under the fetching remote's own name, the run then asks the
reviewed address for its HEAD and records it for the original remote as
`remote.<name>.followRemoteHEAD` says, as a plain fetch would. The private remote's URL is a random
placeholder that one rewrite rule maps to the address; Git rewrites a URL once, by the longest
matching rule, so no rewrite rule of the user's, even one written during the run, can redirect it.
A remote re-pointed during a pull's write gate or Git's credential discovery is therefore never
fetched from; one that no longer reaches the reviewed address stops before the network as
`changed-since-review`, and a setting that cannot be carried over stops it unread. The connected
GitHub transport fetches only when the repository its Pod binds is the reviewed one, and its local
import of a pull is held to the same reviewed upstream: it imports every refspec, then pulls the
card's remote branch by name, and stops before the import when the branch tracks another one. It
does not record `refs/remotes/<remote>/HEAD`, as its credentialed transfer reads no symbolic ref; a
clone already has that ref, and the gap for a repository set up with `git remote add` is tracked on
the GitHub connector epic (#4601). A
branch creation whose switch then fails reports
`branch-created-switch-failed`, so the model and the person know the branch exists. A write that
cannot run is refused before anyone is asked; examples are nothing staged, a protected branch, a
stage or unstage whose paths have nothing to change or do not exist (a selection only partly
stageable is refused whole, with its own reason), an unborn HEAD, a commit or push from a detached
HEAD, an existing branch name or an already initialized folder. A branch may be created from a
detached HEAD (the way to save work done there) and, with an optional `startPoint`, at a local
branch, a remote-tracking branch or a commit: the start point is validated against option and
revision-expression forms and resolved with `rev-parse --verify --end-of-options <name>^{commit}`,
and the kernel's `base-branch-missing` preflight does not apply to such a start
(`startPointKind: "revision"`). A commit, stage, unstage, branch, pull or pull request checkout is
also refused before anyone is asked during a merge, rebase, cherry-pick or revert, each with a
reason naming the operation even when that operation left changed files behind
(`merge-in-progress`, `rebase-in-progress`, `cherry-pick-in-progress`, `revert-in-progress`), and
beside unresolved conflicts (`unresolved-conflicts`), because such an index has no single tree a
card could bind; a pull checks this again when it runs, and a fetch leaves the working tree alone
and stays possible. The Git window and the Chat's status and summary reads carry the same facts: the
`headCommit` a detached HEAD names and the `operationInProgress` the repository waits in. The Git
window shows that notice above the changed files, never in their place, so the conflicted files stay
listed during an operation and the work on a detached HEAD stays visible. Its New branch dialog
offers the detached HEAD's own commit as the start, sent as `startPointKind: "revision"` on the
local branch-create route (which accepts no other start kind), and its commit gate names a detached
HEAD as having no branch checked out rather than calling it a protected branch.
`git.pr-checkout` fetches `refs/pull/<n>/head` from a named remote (default `origin`) through the
same reviewed, pinned destination as a fetch and switches to a new local branch (default
`pull/<n>`) at the fetched commit; it is refused before anyone is asked on a dirty tree, a detached
or unborn HEAD or an existing branch name. A remote bound to a connected GitHub Pod fetches this
one refspec through the connection like any other fetch: from the address the Pod binds, into a
private scratch repository, and imported into FETCH_HEAD alone, so a private repository needs no
credential of the person's own. The connected plan admits exactly `refs/pull/<n>/head` and stops
anything else before it reaches GitHub; a remote that no Pod binds is fetched by Git. `git.pull` with a `strategy` (`rebase` or `merge`) joins a diverged branch behind a
card in every mode, Full access included, refused on a dirty tree; when the pull stops in the middle of a merge or rebase, the
run reads the conflicted files, aborts the operation, proves HEAD and the absence of any operation
are as before and reports `pull-conflicts` with the files (`pull-abort-failed` when it could not
prove that). Without a strategy a pull still only fast-forwards. A commit
whose index holds a staged path Keiko may not show, such as `.env` added with `git add -f`
outside Keiko, is refused as `protected-paths-staged` instead of being reviewed with a partial
list, and one beside a path only marked with `git add -N`, which `write-tree` leaves out, as
`intent-to-add-staged`. The commit card marks each listed path as added, modified or deleted and
counts every deletion, listed or not, so a commit that removes a file is never approved unseen.
A commit reads HEAD against the index only, so the number of tracked
files, or a tracked and unchanged file whose name the status scan cannot represent (`a\b.txt`),
never refuses one; such a name staged is `unrepresentable-path`. A stage or unstage still needs
that scan, which cannot tell whether such a file changed, so beside one it is
`unrepresentable-path` too, and beside more than 10,000 changed paths, or more changed content than
one read holds, `output-truncated`. A completed stage, unstage or commit tells the model which
files it took, as many as one tool result holds next to the full count, so the next step rests
on what Git did rather than on a count. A separate native read can verify every result without trusting Chat's account of it.
A connected-folder turn scopes the grounded rule "cite every repository claim with a file
reference" to claims taken from a file excerpt and tells the model to report a Git result in plain
words, without a bracketed marker or a link it did not return; under the unscoped rule a local
model cited Git answers with invented markers that the Chat showed as written. A label that still
names one of the connected folder's tools, such as `[git_write]` or `[[git-read:summary]]`, is
dropped from the shown and copied answer like an echoed source label; other brackets and link text
stay, and the stored answer keeps the label.

The person's wording is not parsed. The earlier standalone stage-instruction gate offered the
index tool only on a turn whose message was an English or German stage or unstage instruction,
and asked in every mode when the model staged more than the person named. It is retired
deliberately: a keyword parser cannot be the authority boundary for every Git write in every
language, and ADR-0138 D2 already assigns workspace-contained changes to the access mode the
person chose. The stricter guarantee moved to delivery: commit and push ask in every mode, also
after staging nobody asked for, and the commit card shows exactly what the commit takes. Tests in
`connected-folder-chat-turn.test.ts` pin that a `git.write` call on a turn that never asked for
Git reaches neither commit nor push without a card.

### D3 — A shared porcelain-v2 parser is the single source of branch/ahead-behind/dirty truth

`gitPorcelainStatus.ts` exports `parsePorcelainV2Branch(stdout)` returning a `PorcelainV2Status`
(branch, detached, `GitUpstreamSummary`, ahead, behind, staged/unstaged/untracked/conflicted counts,
dirty). It parses `git status --porcelain=v2 --branch -z`: the `# branch.head` / `# branch.upstream`
/ `# branch.ab` headers, the ordinary (`1 `) and rename/copy (`2 `) XY change records (X = index/
staged status, Y = worktree/unstaged status), the unmerged (`u `) and untracked (`? `) records, and
the extra NUL-separated original-path field that rename records carry. Both `gitRepositoryReads.ts`
(for `handleGitSummary`) and `gitDelivery/syncExecution.ts` (for the sync preview and post-op
re-read) consume this one parser, so the ahead/behind/dirty semantics are audited in one place and
cannot diverge between the read and sync surfaces.

The Git window's settled Fetch/Pull result uses only the execute response's post-operation counts
(#4414, 2026-11-16). It shows each known ahead/behind count and omits unknown counts; the cached
summary from before the operation never supplies these values. Push has no post-operation counts
in its response, so its result carries status and duration alone. No extra read is added for these
metrics. Settling Fetch or Pull clears the shared server summary cache before the caller can ask
for a refresh. This covers a Pull that changes tracking refs before its join fails. The client
stage lifecycle records `git-sync-outcome` when the current
scope accepts a result presentation, with no repository or text content; this immediate presentation
decision has duration zero, independently of the operation duration shown in the window.
It records `git-repository-closed` the same way when a person closes the shown repository. Closing
only changes the window's own saved configuration: the window stays on its start page, also after a
reload, until a repository is chosen or opened there again. Removing a repository from Keiko's list
in this window uses the Coding Workbench's confirmation and removal unchanged (#4666, #4667).
A successful Fetch that observes a deleted upstream omits the incomparable counts. The
window offers a normal Push to that tracking branch and names the deletion while the selected
branch and its tracking state match the observation.

The toolbar can identify local branch divergence before a push review. While a confirmation is
open, the toolbar and the question use the same server-reviewed delivery count when their
repository, remote, source branch and target branch agree.

### D4 — Fetch/pull deliberately do NOT enter `GitDeliveryActionKind` / `runGitMutation`

This is the load-bearing reuse-vs-new boundary. `gitDelivery/syncExecution.ts` runs fetch/pull
through a dedicated bounded executor, **not** the #472 kernel:

- It reuses `defaultGitProcessRunner` (the same hardened, fixed-argv, fixed-env, byte-capped,
  timeout-bounded runner the read routes use) but composes its own argv:
  `fetch --no-tags [remote]` and `pull --ff-only --no-edit [remote]`. The `--ff-only` flag makes a
  pull refuse anything but a fast-forward, so a pull can never create a merge commit or rewrite local
  history outside the governed surface.
- Since the activity-log wiring (AGENTS.md §8 Rule 1), `normalizeSeams` wraps BOTH the local read
  runner and the credential-capable network runner with `observedGitRunner`, and the route handlers
  supply `ctx.correlationId` per request. Sync answers every failure with a content-free typed code,
  so without those lines an auth failure, an unreachable remote, a non-fast-forward or a
  spawn-boundary refusal on this path left no trace at all. The process effect and the typed
  response are unchanged; only the operator's evidence is.
- It does **not** import `runGitMutation`, the policy packs, the approval-token gate, or any
  `GitDeliveryActionKind`. `GitDeliveryActionKind` carries no `fetch`/`pull` member, and this ADR
  does not add one.

The rationale is reuse-vs-new discipline (the Stop Condition against widening a frozen control
plane): adding two action kinds would ripple through every exhaustive per-kind policy/risk/preview/
recovery table in the governed contract and would extend the kernel's authority to two operations
the governance model was not built to mediate. A fetch writes only remote-tracking refs; a
fast-forward-only pull advances the current branch by replay, never by a mutation the kernel's
preflight/approval lifecycle is needed to guard. The control surface fetch/pull actually need is the
fixed argv plus the hardened environment of the reused runner, which is exactly what this executor
provides — without taking on the kernel's heavier governance machinery or weakening it by widening
its taxonomy. The deliberate boundary is documented here so a future maintainer does not "fix" the
asymmetry by routing fetch/pull through the kernel.

#### D4a — Two process environments: hardened for local reads, credential-capable for network sync

> **Amended by [ADR-0115](ADR-0115-governed-git-core-package.md) (2026-07-07):**
> `gitEnv` / `networkGitEnv` described below were subsequently relocated from `@oscharko-dev/keiko-server`
> into the leaf package `@oscharko-dev/keiko-git`, which also fixed a locale-passthrough defect (the
> network profile no longer inherits the host `LANG`/`LC_ALL` — `LC_ALL=C` is now pinned). See
> `packages/keiko-git/src/env.ts` for the current implementation; `packages/keiko-server/src/gitRoutes.ts`
> now only re-exports these symbols. The security posture below is unchanged; only the module location and
> the locale-pinning behaviour were tightened.

The reused runner holds the spawn, byte cap, timeout and spawn-error handling. Local reads and
network sync use different credential environments:

- **`gitEnv` (local reads — `defaultGitProcessRunner`).** Fully config-isolated: `HOME` and
  `XDG_CONFIG_HOME` are pointed at `/nonexistent`, `GIT_CONFIG_GLOBAL` at the null device, and
  `GIT_CONFIG_NOSYSTEM=1`. A `status`/`diff`/`branches`/`summary`/`history`/`remote` read never
  authenticates to a remote, so it must not be able to load a user `~/.gitconfig`, a credential
  helper, or an SSH identity. This is the correct behavior for every read route and for
  the sync preview and the post-op ahead/behind re-read. One exception is data, not code: the
  effective `core.autocrlf` and `core.eol` (Git for Windows sets `autocrlf=true` in its system
  scope) are read back with a config-only query, checked against the closed values
  `true|false|input` and `lf|crlf|native`, and forwarded as `-c` for `status`/`diff`-family reads,
  so a CRLF checkout the user's own Git calls clean is not shown as modified. Any other key or
  value is dropped (`line-ending-config.ts`). These reads also set `core.safecrlf=false`: Git's
  notice about each file it would convert shares the byte limit with the answer, and a change to
  many files then returned no diff.
- **`networkGitEnv` (the fetch/pull command only — `defaultGitNetworkProcessRunner`).** A fetch or
  pull against a private or SSH remote _must_ be able to authenticate, so this env preserves an
  allowlist of account and SSH-agent state, including Windows credential-store profile paths.
  The runner admits only direct system/global credential-helper entries after clearing inherited
  helpers; this restores Git Credential Manager and macOS `osxkeychain` without executing helpers
  from repository configuration or includes (#4411; ADR-0115). Fetch and pull also clear
  matching helpers on GitHub.com, the published Enterprise Cloud data residency hosts and the
  configured Enterprise Server origins. Git evaluates these resets against the effective web
  credential context after URL resolution. Public and SSH access retain their existing transport.
  For a connected GitHub HTTPS remote, the server resolves the selected remote to a current Pod
  repository and creates a one-use fetch credential. Native Git acquires it in a temporary bare
  repository with isolated Git configuration, HTTPS only, TLS verification and redirects disabled.
  The private fetch follows the checkout's configured source refspecs and tag behavior. It uses
  existing tracking tips and the checkout's read-only object store to negotiate a smaller transfer
  for a complete checkout. Shallow checkouts, partial clones and checkouts with their own alternates
  fetch into the private store independently of the local objects, so they transfer the full
  history within the sync's time limit. The native fetch and push run with Keiko's isolated Git
  configuration: the person's proxy and certificate settings (`http.proxy`, `http.sslCAInfo`) do
  not apply to them, like the connection's own requests.
  The private object directory lives under the installation's state. Startup reclaims fetch
  directories older than 24 hours, and completion removes the current directory.
  A second native invocation imports the refs from that repository over the local file transport,
  with account helpers disabled, and performs the existing fast-forward-only pull when requested.
  The import runs with the person's own Git configuration, without the system file and without
  any credential helper, like their ordinary pull, so line endings and checkout filters convert
  the files the same way (ADR-0128). Configuration that runs a command therefore still runs in the
  import: global and repository-local filter drivers (`clean`, `smudge`, `process`) and a global
  `uploadpack.packObjectsHook` for the local transfer. Hooks, `core.fsmonitor`, `core.sshCommand`,
  `credential.helper` and aliases stay inert, and the fast-forward-only pull opens no editor and
  runs no external diff. The connection transfers Git objects only: Git LFS objects are not
  downloaded over it, so checking out LFS-tracked changes depends on objects already in the local
  LFS store.
  The import rechecks authority, remote continuity, refspec and tag settings and, for pull, the
  branch and upstream. Git validates native branch refs before they enter the isolated fetch
  configuration. If removing the temporary object directory fails after the operation settles,
  the recorded fetch or pull result stands and the Activity Log records the cleanup failure.
  Unconnected public GitHub remotes can fetch anonymously. An anonymous authentication refusal or
  missing-repository response reports `github-connection-required` with recovery in Knowledge Pods.
  A connected credential's rejection remains `auth-failed`.
  No ambient secrets or caller `GIT_*` overrides are inherited. It still **never prompts**:
  `GIT_TERMINAL_PROMPT=0` and
  `GIT_SSH_COMMAND="ssh -oBatchMode=yes -oStrictHostKeyChecking=yes"` force the operation to
  **fail closed** when no stored credential satisfies the remote (`auth-failed`) or when SSH cannot
  verify a known host key (`untrusted-host-key`), rather than hang on an interactive prompt or trust
  a first-use host implicitly.

`syncExecution.ts` resolves the two runners: the local read runner
(`seams.runner ?? defaultGitProcessRunner`) drives `buildSyncPreview` and the pre/post ahead-behind
re-reads, while the network runner (`seams.runner ?? defaultGitNetworkProcessRunner`) drives **only**
the actual `git fetch` / `git pull` operation through its configured GitHub origin policy.
Because tests inject `seams.runner`, both runners
collapse to the single fake runner under test, so determinism is preserved; only in production do the
two environments diverge. This corrects a latent availability defect: routing the network command
through the config-isolated `gitEnv` hid every stored credential and pointed SSH key discovery at
`/nonexistent/.ssh`, so an authenticated fetch/pull failed `auth-failed` regardless of valid
credentials. The split keeps the security posture of the local reads exactly as before while making
sync functional for private remotes outside the protected GitHub web origins and for SSH remotes. The deliberate output-display follow-ups (the shared
redactor not stripping the colon-less `https://<token>@host` token form, and git-output strings not
being stripped of bidi/zero-width characters before reaching the browser) are recorded as
low-severity items and are out of scope for #1573.

### D5 — Sync is evidence-compatible through a sibling ledger, not the mutation ledger

`gitDelivery/syncEvidence.ts` is a sibling of `mutationEvidenceLedger.ts` and mirrors its persistence
shape exactly: ONE document per UTC date bucket (run id `git-sync-evidence-YYYY-MM-DD` via
`gitSyncEvidenceRunIdFor`), written through `EvidenceStore.update ?? get+put`, redacted leaf-by-leaf
with `deepRedactStrings`, bounded to the most recent N records
(`GIT_SYNC_EVIDENCE_DEFAULT_BUCKET_CAP = 500`), fail-closed on a corrupt bucket (it throws rather
than overwrite existing audit evidence), and best-effort (`recordGitSyncEvidence` never throws into
the caller; a persistence failure is reported through an injectable `onPersistError` sink).

The record (`GitSyncEvidenceRecord`) is content-free by construction: the operation, the typed
`GitSyncOutcome`, a content-free `repoIdHash = sha256Hex(workspace.root).slice(0, 24)` (never the
path itself), the branch and remote **names**, the ahead/behind counts before and after, and an
epoch-ms timestamp. No URL, secret, or command output enters the record. A separate ledger (not an
extension of the mutation ledger) keeps the two outcome taxonomies — kernel terminal status vs the
fetch/pull `GitSyncOutcome` — structurally distinct, consistent with the domain-separation precedent
in ADR-0083.

### D6 — The sync routes mirror the push route structure but never govern

`gitDelivery/syncRoutes.ts` mirrors `pushRoutes.ts`: the same bounded body read
(`readGitDeliveryBody`), allowed-key whitelist (`schemaVersion`, `projectId`, `remote`), credential-
shape and unsafe-format-char scans (`scanForbiddenStrings` / `scanUnsafeFormatChars`), an
`isSafeGitRef` operand guard on the optional remote alias (rejecting whitespace, a leading `-`, a
`:`, and control characters so a malformed remote is a clean 400 rather than an internal error), a
configured-remote check that prevents the optional alias from becoming an arbitrary Git
`<repository>` operand,
content-free typed error envelopes (`GitDeliverySyncErrorCode`), and a
`createGitDeliverySyncRouteGroup(options)` factory with an injectable `execution` seam plus a
`GIT_DELIVERY_SYNC_ROUTE_GROUP` default export. CSRF and JSON content-type are enforced **centrally**
in `server.ts` for every POST and are not re-checked here.

The group registers four POST routes:

- `/api/git-delivery/fetch/preview` and `/api/git-delivery/pull/preview` — READ-ONLY readiness. They
  resolve the workspace through `resolveProjectWorkspace(deps, projectId)` (404 when the project is
  unknown), run `buildSyncPreview` (a 409 when the worktree cannot be inspected), and return the
  redacted `GitSyncPreview`. They never mutate and never record evidence.
- `/api/git-delivery/fetch/execute` and `/api/git-delivery/pull/execute` — require a successful
  executable pre-op preview before network Git runs. Inspectable blocked previews return a typed
  `GitSyncOutcome` and append content-free `recordGitSyncEvidence`; uninspectable worktrees return a
  409 without invoking network Git.

The execute routes also require the server-owned accepted-run Authority Envelope and re-check its
identity immediately before the network command. A continuity denial returns the same correlated
403 contract as admission, emits the body-free no-spawn marker, and appends a content-free
`authority-denied` sync-evidence record. It never fabricates `git-error`: the distinct outcome says
that no fetch or pull attempt occurred and preserves the denial in the durable reconstruction
ledger. This runtime-authority gate does not route fetch/pull through the governed mutation kernel
or widen its frozen action-kind taxonomy.

The group is registered in `routes.ts` by spreading `...GIT_DELIVERY_SYNC_ROUTE_GROUP` next to the
other git-delivery groups, with a comment citing #1573.

### D7 — Routes remain unchanged; the sync outcome extension is additive

No route is added or re-shaped. `/api/projects`, `/api/git/status|diff|branches`, and the
`gitDelivery/*` endpoint envelopes remain unchanged. `/api/repositories/clone` keeps its success
envelope; since #4616 each refusal carries its own code (`REPOSITORY_URL_INVALID` 400,
`REPOSITORY_HOST_UNVERIFIED` 403, `DESTINATION_EXISTS` 409, `DESTINATION_INVALID` 400,
`DESTINATION_DENIED` 403) instead of a shared invalid-request or denied code; a well-formed address
refused for its host, a loopback or private literal included, answers `REPOSITORY_HOST_UNVERIFIED`,
never the malformed-address code. An ssh address may name the user `git`, as the `git@host:path`
form does; any other user name and any password stay `REPOSITORY_URL_INVALID`, and so does an
address whose host Git or ssh would read differently from Keiko (a second `@`, one after `?` or `#`,
or an scp `@[…]` host), checked by `classifyWorkspaceRemoteHost`. The native folder
dialog answers a folder Keiko may not use with `NATIVE_DIALOG_SELECTION_DENIED` (422) without
echoing the path.
`GitSyncOutcome` gains the additive `authority-denied` member so the sibling sync ledger can record
a mid-flight continuity refusal without misclassifying it as `git-error`. `GitDeliveryActionKind`,
the governed policy packs, the mutation kernel, and `mutationEvidenceLedger.ts` remain untouched;
the extension grants no new authority and requires no schema-version bump.

## Consequences

### Positive

- The three reuse-contract §3 gaps (history, remotes, ahead/behind) are closed with sibling reads
  that reuse `resolveRepository` / `defaultGitProcessRunner` / `redacted()` rather than a parallel
  Git read subsystem (D2), exactly as the reuse contract mandated.
- The shared porcelain-v2 parser (D3) makes the summary read and the sync preview consume identical
  branch/ahead-behind/dirty logic, so the two surfaces cannot disagree.
- Fetch/pull gain an audited, bounded execution path without widening the frozen governed mutation
  taxonomy (D4), preserving the #470 control-plane invariant the reuse contract protects.
- The local reads stay fully config-isolated while the fetch/pull command alone runs with a
  credential-capable, non-interactive, fail-closed environment (D4a), so authenticated private/SSH
  remotes work without relaxing the security posture of any read route.
- Sync remains fully evidence-compatible through a sibling ledger that mirrors the proven mutation-
  ledger pattern (D5), so an operator can audit every executed sync with a content-free record.
- Every response body and evidence record is content-free (counts, typed codes, branch/remote names,
  ISO dates, hashes) and passes through `deps.redactor`, so a remote URL or credential never reaches
  the browser or the ledger.
- The current correction is additive end to end (D7): no route or schema version moves, and the
  sync contract gains only the fail-closed `authority-denied` terminal outcome.

### Negative

- The fetch/pull execution path and the kernel mutation path are now two execution surfaces in
  `gitDelivery/`. The asymmetry is deliberate (D4) and documented, but a maintainer must understand
  why sync does not route through `runGitMutation` before changing either.
- The sync evidence ledger is a second ledger alongside the mutation ledger. The duplication of the
  bounded-bucket/redaction/fail-closed mechanics is accepted in exchange for keeping the two outcome
  taxonomies structurally separate (D5), mirroring the domain-separation reasoning of ADR-0083.
- A `pull --ff-only` refuses any non-fast-forward, so a divergent branch reports `not-fast-forward`
  and the user must resolve it through the governed merge gateway. This is intentional: the sync
  executor never creates a merge commit on its own. The Chat's `git.pull` may name a `strategy`
  (`rebase` or `merge`) behind an approval card in every mode, Full access included; that path undoes
  a conflicting run exactly.

### Neutral

- The read routes are always registered (no deployment enable flag), consistent with the existing
  `/api/git/status|diff|branches` reads; each handler still degrades to a typed `available: false`
  envelope when Git is missing, the path is not a repository, or the owner is unsafe.
- A `git status` that the runner's byte cap ended (a large untracked tree) is a bounded, truncated
  read, not an unavailable repository (owned by `gitStatusBounded.ts`, shared by the status route,
  the summary route and the sync preview, like the diff cut of #4113). Only a run the cap itself
  ended counts; an incomplete last record and a rename or copy whose old-path record was cut are
  dropped, the branch header must survive, and the response keeps its shape with `truncated: true`
  and `clean: false`. The sync preview reports `dirty: true` for such a cut (no new wire field), and
  the cut is recorded body-free as `git.status.bounded` rather than as a failed git run. The
  History read uses the same operation with `surface: history` when its page ends early, adding
  `unreadableRecordCount` for records that could not be read. The Git
  change snapshot reader keeps its own fail-closed `metadata-truncated` rule. See
  [the operator entry](../troubleshooting/git-status-many-untracked-files.md).
- `GitSyncPreview` reuses `GitUpstreamSummary` from `git-repository-summary.ts`, so the upstream
  shape is defined once and shared across the summary and sync contracts.
- The sync routes use `resolveProjectWorkspace` (a `projectId` that is the workspace root path,
  authorized through the project store), the same authorization seam the governed push/commit routes
  use, so an unregistered path cannot drive a fetch or pull.

## Alternatives Considered

### Alternative 1: Add `fetch` and `pull` as governed `GitDeliveryActionKind` members through the kernel

- **Pros**: one execution authority for every network and local Git operation; sync would inherit the
  kernel's policy/approval/evidence lifecycle for free.
- **Cons**: the governed write contract and the action-kind taxonomy are frozen by the #1572 reuse
  contract §3 and are a #470 control-plane invariant. Adding two kinds ripples through every
  exhaustive per-kind policy/risk/preview/recovery table and extends the kernel's authority to
  operations it was not built to mediate — a fetch touches only remote-tracking refs and a
  fast-forward-only pull advances by replay, neither of which is the local-ref write the governance
  model exists to guard. It would weaken the control plane for no governance benefit.
- **Why rejected**: D4. Reuse the hardened runner, not the kernel; keep the taxonomy frozen.

### Alternative 2: Record sync outcomes in the existing mutation evidence ledger

- **Pros**: one ledger, one bounded bucket, one export path.
- **Cons**: the mutation ledger's records are keyed to kernel terminal outcomes; the fetch/pull
  `GitSyncOutcome` taxonomy is different, and conflating them would couple two unrelated outcome
  domains at the storage layer and complicate independent retention. ADR-0083 already establishes
  that evidence domains stay structurally separate even when their infrastructure is similar.
- **Why rejected**: D5. A sibling ledger mirrors the proven pattern without conflating taxonomies.

### Alternative 3: Add ahead/behind and history by extending the existing `parseBranch` / status route

- **Pros**: no new contract or route; the sync UI would read everything from one enriched status
  envelope.
- **Cons**: the existing `/api/git/status` response is consumed byte-for-byte by the Changes pane and
  its tests; widening it would change a frozen contract (violating "only ADD code"), and `parseBranch`
  deliberately strips the upstream segment. History in particular is a paginated `git log` read with
  a different shape that does not belong in the status envelope.
- **Why rejected**: D1/D7. Additive sibling contracts keep the existing status route unchanged and
  give history its own paginated envelope.

### Alternative 4: Duplicate the porcelain-v2 parsing in the read route and the sync executor

- **Pros**: each module is self-contained with no shared import.
- **Cons**: the XY change-record and `# branch.*` header semantics are subtle (rename records carry
  an extra NUL field; ahead/behind is `+A -B`); two copies would drift, and a single-line mutation in
  one copy could pass while the other is correct, exactly the divergence the summary-vs-sync surfaces
  must not have.
- **Why rejected**: D3. One `parsePorcelainV2Branch` consumed by both surfaces is audited once.

## Presentation convention

The git-client surfaces that consume these routes compose existing `globals.css` design-system
tokens and introduce no `globals.css` changes. What stands inside the window is styled by one CSS
Module, `GitClient.module.css`, because container queries and hover states cannot be inline styles.
The shell, whose two columns become rows in a narrow window, keeps its inline styles in
`git-client-styles.ts`; the dialogs keep inline styles of their own and share a few from that file.
Every action button of the window and its dialogs is the shared `Button`; the pull request and merge
views keep their own buttons, and tabs, rows, menu options and the diff scope switch are native
controls (#4967). The surfaces respect the
[ADR-0051](ADR-0051-design-system-visual-regression-and-acceptance-gate.md) visual-regression and
acceptance gate by construction: no new token, theme override, or global rule is added, so the
`#1300` `globals.css.test.ts` proof remains untouched.

## Related

- [ADR-0080](ADR-0080-governed-git-delivery-contracts.md): the governed Git delivery contracts and
  the frozen `GitDeliveryActionKind` taxonomy this ADR deliberately does not extend (D4).
- [ADR-0081](ADR-0081-governed-git-mutation-execution-kernel.md): the `runGitMutation` kernel the
  sync executor deliberately does not enter (D4).
- [ADR-0083](ADR-0083-governed-git-mutation-evidence-ledger.md): the bounded, date-bucketed,
  redacted, fail-closed evidence-ledger pattern the sync ledger mirrors in a sibling module (D5).
- [ADR-0085](ADR-0085-governed-remote-publish-gateway.md): the governed push authority; push remains
  governed and is out of scope for #1573's read/preview/execute sync surface.
- `docs/git-delivery/git-client-desktop-reuse-contract.md`: the #1572 reuse contract whose §3
  isolated the three read gaps this ADR closes and whose §3 froze the write contract.
- `docs/git-delivery/git-client-repository-api.md`: the endpoint reference for the routes this ADR
  ratifies (query/body, response shapes, the `GitSyncOutcome` taxonomy, and the reused safety
  constraints).
- Epic [#1572](https://github.com/oscharko-dev/Keiko/issues/1572); Issue
  [#1573](https://github.com/oscharko-dev/Keiko/issues/1573); consuming UI issue
  [#1576](https://github.com/oscharko-dev/Keiko/issues/1576).

## Date

2026-06-27
