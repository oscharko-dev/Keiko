# ADR-0128: Atlassian connector authority and security design

## Status

Accepted (Issue #2239, Epic #2238, 2026-07-11).

> **Narrowed by [ADR-0138](ADR-0138-monotonic-product-wide-autonomy-semantics-and-code-task-terminology.md).**
> The D4 **Approve for me** column (now **Supervised workspace**) is recomputed under the ADR-0138
> matrix: every connector action is `review-required` in `supervised-coding`. Scope gating,
> envelope admission, risk tiers, and all other decisions remain unchanged.

ADR-0128 was allocated after refreshing `origin/dev` and checking all open pull requests on
2026-07-11. The product-wide authority record it builds on was drafted as ADR-0127 and renumbered to
[ADR-0129](ADR-0129-product-wide-authority-and-autonomy-model.md) during this epic's integration,
because `origin/dev` had meanwhile accepted its own ADR-0127 (editor Git reads and conflict
semantics, Epic #2093). ADR-0128 keeps its number — no committed `origin/dev` ADR claims 0128 — and
this epic renumbers only its own not-yet-committed authority record; no existing ADR was renumbered.

## Amends

This decision does not amend or supersede any existing record. It is the first forward-citation
consumer of [ADR-0129](ADR-0129-product-wide-authority-and-autonomy-model.md) (D6): it maps the
Confluence/Jira connector lane onto the shared three-mode authority model instead of inventing a
connector-local autonomy vocabulary. It extends
[ADR-0046](ADR-0046-local-credential-vault.md)'s local secret vault to a new credential namespace
and extends [ADR-0038](ADR-0038-outbound-egress.md)'s shared proxy/CA-aware egress transport to a
new connector family, in both cases by composition, not by re-implementation.

## Confluence creation receipts (#2953)

A 2xx acknowledgement with an interrupted or unusable receipt for a page or comment creation
settles as `succeeded-unconfirmed`. The route and activity record carry that outcome. Keiko asks
the person to check the page before trying again. Only the closed outcome and ordinary body-free
metadata reach the log. The transport sends a mutation once.

## Context

Epic #2238 adds a governed Atlassian connector lane: explicit, user-triggered synchronization of
Confluence spaces and Jira projects into Local Knowledge pods, an ad-hoc live Jira JQL read action
(#2248), and governed Confluence/Jira write actions (#2244) — create/update/transition/comment.
Every later child issue in the epic (contracts in #2240, custody in a follow-on, HTTP adapters,
write-action wiring, live search, evidence, UI) depends on this record fixing the trust boundaries
first, mirroring the role Epic #1857's ADR (#1896) played for the editor-agent docking work.

Three architectural risks are unique to this lane and must be decided before any implementation
child starts:

1. **Long-lived third-party credentials.** Unlike the editor or workspace surfaces, this lane holds
   a durable Atlassian API token or PAT that must never leave the local machine in cleartext, in a
   log line, in a model prompt, or in an evidence record — while still being usable, at execution
   time, to authenticate outbound HTTPS calls.
2. **A second class of outbound egress.** Keiko already has one hardened, proxy- and
   custom-CA-aware outbound transport (`gatewayFetch`, ADR-0038) living inside
   `keiko-model-gateway`, and one egress-free crawl leaf (`keiko-local-knowledge`, ADR-0019
   trust-9) whose network calls are supplied by an injected port that `keiko-server` implements
   with that same transport. The Atlassian connector needs the identical trust shape (a leaf
   package with no direct network capability, real egress supplied by the composition root) without
   creating a second proxy/CA/redirect implementation.
3. **A policy vocabulary gap.** `CodingWorkbenchConnectorScope` in
   `packages/keiko-contracts/src/coding-workbench.ts` currently defines only
   `source-control.read|write` and `issue-tracker.read|write`. Confluence read/write operations have
   no scope to attach to. Issue #2240 is blocked on this ADR resolving that gap before the contract
   module can be written.

Existing reuse anchors verified in this repository (read before writing this record, not assumed):

- `packages/keiko-contracts/src/coding-workbench.ts` — `CodingWorkbenchActionClass`
  (`connector-access`, `connector-write` is a `CodingWorkbenchSupervisedActionKind`, not an action
  class — see D4), `CodingWorkbenchConnectorScope`, `CodingWorkbenchNetworkMode`
  (`connector-scoped-egress` already exists), `CODING_WORKBENCH_MODE_POLICIES` (the `internet`
  resource-scope row is the one this lane composes with), `decideCodingWorkbenchActionForMode`,
  `strictestCodingWorkbenchPolicyEffect`.
- `packages/keiko-contracts/src/editor-agent-governance.ts` — the effect-class →
  action-class/resource-scope/risk mapping-table pattern (`EDITOR_AGENT_ACTION_EFFECT_CLASS`,
  `EDITOR_AGENT_WORKBENCH_ACTION_CLASS`, `EDITOR_AGENT_WORKBENCH_RESOURCE_SCOPE`,
  `EDITOR_AGENT_ACTION_APPROVAL_RISK`) that D4 mirrors for connector actions, and the tri-state
  disposition vocabulary (`allowed | review-required | denied`) with exactly one content-free
  reason.
- `packages/keiko-security/src/secret-vault.ts` — `resolveLocalVaultKey` (env → macOS Keychain →
  `0600` keyfile, namespaced per domain) and `createLocalSecretVault` (`get`/`set`/`replaceAll`/
  `delete`/`has`/`list` over a sealed, atomically-written multi-entry store), already generalized
  by [ADR-0046](ADR-0046-local-credential-vault.md) for model-gateway provider keys and reused
  as-is here for a new credential domain — no new crypto, no new package.
- `packages/keiko-model-gateway/src/http.ts` (`gatewayFetch`, exported at the
  `@oscharko-dev/keiko-model-gateway/internal/http` subpath) — the single hardened proxy-,
  custom-CA-, and DNS-rebinding-aware outbound transport (ADR-0038). It is already consumed
  **outside** `keiko-model-gateway` by `keiko-server`'s Figma connector port
  (`packages/keiko-server/src/qualityIntelligence/figma/figmaHttpPort.ts`), which builds its
  concrete transport from this subpath import while the Figma connector's own request/response
  typing stays independent. This is the direct, working precedent for composing a connector's
  network calls without giving the connector's own code a Model Gateway dependency.
- `packages/keiko-local-knowledge/src/crawl/types.ts` (`ManualCrawlFetcher` port) and its
  accompanying comment: `keiko-local-knowledge` performs no network egress by construction
  (ADR-0019 trust-9); for a local manual the port reads through `WorkspaceFs`, and for an intranet
  manual `keiko-server` supplies a `gatewayFetch`-backed implementation. This is the second,
  independent precedent for the same shape: pure leaf + injected transport port + `keiko-server`
  composition.
- `packages/keiko-local-knowledge/src/manual-page-fingerprints.ts` and
  `manual-refresh-change-summary.ts` (Epic #1856) — per-item SHA-256 content fingerprinting,
  atomic fingerprint-set replacement per run, and a body-free `added/changed/removed/unchanged`
  change-summary with a closed outcome/reason-code vocabulary. D5 generalizes this pattern (by
  shape, not by literal reuse of the HTML-manual-specific table, since Atlassian items are keyed by
  stable provider identifiers, not crawled paths).
- `packages/keiko-contracts/src/local-knowledge-pods.ts` (`KnowledgePodReadiness`:
  `draft | indexing | ready | stale | degraded | unavailable | error`) — the readiness vocabulary
  D5 maps sync job states onto, rather than inventing a connector-local readiness taxonomy.
- `packages/keiko-security/src/hashing.ts` (`sha256Hex`, `canonicalise`) — the deterministic
  hashing primitives D5 and D6 reuse for item fingerprints and hashed JQL, already reachable from
  `keiko-connectors` because both depend on `keiko-security`.
- `packages/keiko-local-knowledge/src/crawl/scope-guard.ts` and
  `packages/keiko-server/src/qualityIntelligence/figma/figmaHttpPort.ts` — the fail-closed,
  no-redirect-follow, credentialed-URL-refusing posture D3 adopts for the connector transport.
- `docs/adr/ADR-0038-outbound-egress.md` — proxy/CA composition, coded failure taxonomy
  (`OutboundHttpEgressError`), and the explicit statement that proxy URLs must not embed
  credentials.
- `docs/adr/ADR-0046-local-credential-vault.md` — the credential-vault pattern and its explicit
  "no new package" alternative-rejection, reused verbatim in D2.

## Decision

### D1 — Package home and host composition

[ADR-0185](ADR-0185-host-agnostic-jira-provider.md) records the provider and governed HTTP
package boundaries. `keiko-connectors` owns the host-agnostic Jira provider and Atlassian adapters.
It depends on `keiko-contracts`, `keiko-security`, and the pure `keiko-tool-catalog`. It owns:

- The operation registry, descriptors and schemas, discovery, tool guidance and result projections.
- Connector descriptor and scope validation, document and metadata mapping, and deterministic
  Jira ADF and Confluence storage formatting.
- Bounded pagination, credential custody logic over injected stores, and typed transport, auth and
  scope errors.
- The injectable `AtlassianHttpPort`. The import policy denies direct network and filesystem
  capability in this package, including every Model Gateway import.

`keiko-connector-runtime` supplies the concrete `AtlassianHttpPort`, body port, target admission,
and request lifecycle using `gatewayFetch` from `@oscharko-dev/keiko-model-gateway/internal/http`.
Credential custody, saved-target storage, logging, and before-dispatch and response observation
are injected through ports.

`keiko-server` supplies the Keiko composition. It owns the credential vault instance, descriptor
and target stores, sync orchestration, routes, Chat and Coding bindings, approval and journal
state, and the Local Knowledge projection of synced content. It resolves the Authority Envelope
and composes D4 with the central matrix before an action executes. The connector and Local
Knowledge packages remain independent. The transport uses the governed HTTP entry point and
connector execution imports no model-provider SDK.

[ADR-0186](ADR-0186-standalone-connector-mcp-servers.md) adds the standalone composition.
It supplies connection configuration, local credential references and state, and stdio
admission to the same Jira and GitHub providers, governed transport and shared journal.
Standalone write authority comes from the operator's profile and write switch, with
provider-specific confirmation rules. Keiko continues to use the Authority Envelope in D4.

### D2 — Credential custody: a dedicated secret vault, opaque `authRef`, write-only surface

**GitHub connection custody (#4603).** GitHub uses the same connector custody transaction,
lease and current-generation primitives as Jira. Its connection route accepts a fine-grained or
classic personal access token, stored in the dedicated `github-connector-credentials.vault`
domain. A connection ID and a generation identify the public metadata. The token can only be
resolved by the server-owned transport for the matching generation. Rotation advances the
generation and unstored or retired credentials cannot authorize a request. Cleanup faults are
classified in the Activity Log and reclaimed on a later authorized vault open. Existing Jira
metadata, vault paths, authentication schemes and live-Pod intents keep their existing formats.

**Git Delivery push custody (#4614).** The server checks that the fetch and push URLs name the
same verified GitHub host and repository. It uses the installation's canonical HTTPS push URL,
including for SSH clones, and prepares a single-use credential channel for the repository ID and
credential generation. The channel is a local socket that the server opens for this one Git
process: a named pipe with a random name on Windows, and elsewhere a Unix socket inside a new
directory under the temporary directory that only the server's account may enter (mode `0700`,
created before Git starts and removed when Git ends; an existing directory is refused). Git for
Windows starts `!` helpers through MSYS `sh.exe`, which does not hand an inherited descriptor to
the helper, so a descriptor channel cannot work there. The dedicated Git helper receives the
endpoint in its arguments and a random nonce in its environment, never the token. Arguments are
visible to other local accounts; the environment is not, and Git's hooks are disabled for these
commands. The server accepts exactly one connection and stops listening as soon as it arrives.
The nonce proves that the connection comes from the helper of this Git process: a connection
with a wrong nonce gets nothing and is recorded as `channel-refused`. It does not protect against
a process of the same account, which could read Git's environment; the owner-only directory and
the single connection bound that exposure to the account that already holds the custody. Any
connection, even a refused one, consumes the single slot, so a competing process can only make
the push fail closed. At redemption the server checks the nonce, the HTTPS host and repository
path, current authority and generation. An endpoint that cannot be created or cannot listen is
recorded as `channel-unavailable` with a closed `channelError` class, and the server ends Git at
once. The token exists in custody and in the private exchange with Git. Git's environment,
arguments, configuration files and logs carry no token. The channel closes at its first
connection or at process exit. The Coding run's own shell has no access to the channel.

*Named limitation (qualification):* the Windows named-pipe form of this channel has never been run on a Windows host and is unqualified; if the pipe cannot be created or listened on, the channel records `channel-unavailable`, Git is ended at once and the push fails without any credential being released.

**Git Delivery HTTPS fetch custody (#4614).** Connected native Fetch and Pull use a separate
one-use fetch channel. The channel resolves the connection's existing token, which can have write
permission. A configuration-isolated temporary Git repository receives the token for the exact
verified destination. The runner admits only HTTPS fetch. The owning sync operation imports the
result over the file transport after rechecking the authority and the checkout binding. The import
runs with the person's own Git configuration and no credential helper, so line endings and
checkout filters convert files exactly as their ordinary pull does.

**Governed proxy and CA for connected transfers.** A connected clone, fetch and push run with no
global Git configuration, so the person's own `http.proxy` and `http.sslCAInfo` never reach them.
Keiko hands them the same egress configuration its GitHub API calls use (ADR-0038) as explicit
`-c http.proxy` and `-c http.sslCAInfo` values; for a host the configuration exempts, Git gets no
proxy and `NO_PROXY=*` instead of the rules. Git's `http.sslCAInfo`
replaces Git's own roots, while the gateway adds a configured bundle to Node's roots, so Keiko writes
one combined bundle to `<stateDir>/git-trust/ca-<sha256>.pem` (mode 0600, written atomically and
reused). A value Git cannot be given safely (a CA bundle that cannot be written, a control character)
stops the transfer before any credential is released: a clone or fetch is refused, and a push records
`transport-unavailable` on `github.push.preflight`; a bundle that cannot be written is also recorded as
the body-free server diagnostic `git.transport.ca-bundle` under the transfer's correlation id. A certificate Git does not trust is named
`certificate-not-trusted` instead of an unknown failure.

### Git transfers using machine credentials

A machine transfer carries no connector grant. Keiko decides routing for the admitted HTTP(S)
address with the gateway's own proxy, bypass and CA policy. A bypass is explicit even when the
account would otherwise use a proxy. Without a decision for a setting, Git resolves direct system
and global entries with includes off in a fresh directory outside the checkout. The adapter accepts
only `http.proxy`, `sslCAInfo`, `sslCAPath`, `sslBackend`, `schannelUseSSLCAInfo`, `proxySSLCAInfo`,
`proxyAuthMethod` in the HTTP section and `remote.<reviewed alias>.proxy`. A named remote
overrides an HTTP default, including with an empty value. Keiko passes accepted settings explicitly
in the Git child's counted environment. Invalid settings stop dispatch. Account helpers still pass
their separate authorization check. Git never receives a trust bypass through this projection.

An authenticated account proxy belongs only to machine Git. Git receives the setting through its
environment so the process arguments carry no proxy credential. The account and password belong
to the output scrub set. The correlation's `git.machine.transport` records only the route source,
destination count and decision status. The connected push, fetch and clone keep their governed
configuration and the existing refusal of embedded credentials. Local checkout filters receive
no connector token. Recursive submodule transfers stay disabled.

**Relocation of the retired `gh` regression pins (#4614, AC3 "never relaxed").** No Git Delivery
regression test was deleted or weakened when the `gh` transport retired. The `gh` executors and argv
builders moved to fixtures under `packages/keiko-tools/src/git-push-cli-regression/`,
`packages/keiko-server/src/coding-context/github-cli-regression/` and
`tests/support/github-cli-regression/`, excluded from production builds; the original tests keep
asserting against those fixtures, and the connector layer now holds the same invariant in its own
tests. `scripts/__tests__/github-cli-retired.test.mjs` and
`scripts/__tests__/git-delivery-connector-runtime.test.mjs` prove that no product source starts `gh`
or imports a fixture. Mapping from the retired pin to the test that now holds it:

| Retired `gh` pin (still run against its fixture) | Connector-layer test that holds the assertion |
| --- | --- |
| `git-pr-node.test.ts`, `git-pr-gateway.test.ts`: PR create, update and reconciliation reads, exact head SHA, typed rejection, credential-reflecting output refused | `gitDelivery/githubPullProvider.test.ts` (live-head checks without spawning `gh`, remote change between preflight and dispatch, body-only PATCH, truncated or credential-bearing create unconfirmed, refused update message redacted); `keiko-connectors` `deliveryObservationWire.test.ts` |
| `git-merge-node.test.ts`, `git-merge-gateway.test.ts`: readiness, branch protection read, unreadable merge settings, review and check pagination, head-pinned merge, guarded branch deletion | `gitDelivery/githubMergeProvider.test.ts` (immutable repository readiness, opaque protection 404, base changed after readiness, settings without merge methods read as unknown, exact-head write with readback, lost acknowledgement, retained head branch, review and check pagination) |
| `git-ci-node.test.ts`, `git-ci-read-argv.test.ts`, `git-ci-failure-argv.test.ts`, `git-ci-failure-context*.test.ts`, `git-journey-node.test.ts`, `git-provider-observation.test.ts`: exact-head CI, journey and failure facts | `gitDelivery/githubObservationProvider.test.ts` (rate limits, sanitized failure text, credential refusal, workflow repository inside the Pod only, installation and immutable repository binding); `git-ci-node.test.ts` connector cases (typed observation without a process, fail closed without a connector) |
| `git-push-authentication.test.ts`: `gh` as Git's credential helper, repository-local `gh` refused, helper quoting | `github/pushCredentialChannel.test.ts` (one redemption, other host, repository or port refused, oversized request, nonce), `gitDelivery/githubPushPreparation.test.ts` (destination, SSH mapping, Pod scope), `keiko-git` `runner.connector-isolation.test.ts` (the run's own shell gets no credential), `scripts/__tests__/github-native-https.test.mjs` (real Git push over loopback HTTPS without `gh`: one redemption, second push, other repository and other host refused, no token in processes, arguments or configuration) |
| `coding-context/codeContextConnector.test.ts`: read-only `gh api` argv for GitHub context (`GH_CODE_CONTEXT_COMMAND_RULES`) | `coding-context/githubConnectorCodeContextPort.test.ts` (typed reads by immutable repository ID, bounded conversations, rate limit versus plain 403, other repository refused, Pod rechecked before the response) |
| `tests/e2e/support/git-change-chat-3400-gh.mjs` (deleted, replaced) | `tests/e2e/servers/git-change-chat-3400-connector.mts`; the `gh` journey variant survives as `tests/e2e/servers/coding-issue-delivery-cli-regression.mts` |

A GitHub connection has no page of its own (owner decision 2026-12-03). The GitHub Pod form in the
Knowledge Pods hub creates it, and the Pod's card checks it and replaces its token. Whether a
connection is still in use is decided by the server alone, under the lease that serializes every
Pod write: removing a Pod retires the stored token when no other Pod names the connection, and a
request to remove a connection that a Pod names is refused as `connection-in-use`, whoever asks.
A form that saved a connection and closed without a Pod asks for its removal, which therefore
cannot delete a token a saved Pod uses. The Pod form lists the account's repositories page by
page and also takes a repository by `owner/name`
(`GET /api/github-connectors/connections/:id/repository`), proven like one added to a saved Pod
and stored by nothing until the Pod is saved; a repository found that way joins the selection as
it is when GitHub answered, once and within the repository limit; a name the full selection could
not take stays in the field next to the limit notice. A Pod moved to another
connection takes the connection it left along, with its token, when no Pod, active or being
removed, uses it any more and no unfinished token replacement names it. The connection it left is
recorded in the same Pod-store write as the move, so a request that stops right after the move, or
a token that cannot be removed then, is retired by the next listing. Only the exact generation the
Pod used goes, on a move and on a removal alike: a token saved under the connection since stays. A
token that cannot be removed is reported while the move stays saved. A token is replaced without
overwriting the working one:
the new token becomes a connection of its own, each Pod moves onto it only after its repositories
were proven with it, and the previous connection goes once no Pod is left on it. The server owns
that replacement as one request (`POST /api/github-connectors/connections/:id/rotate`): a record
that names both connections with the generation it owns is durable before the new token is
stored. The new token must belong to the same GitHub account as the one it replaces: a Pod keeps
the account it reads as, and custody compares the account before it stores anything, so a token
of another account never becomes a connection. The new token is also verified at the network class
(public or private) its connection was admitted with: only a change of the connection itself may
admit an Enterprise Server host under another class. A
connection stored under the same id at another generation holds a token saved since; the rotation
neither moves Pods away from it nor removes it. The repositories of
the affected Pods are proven once each under one concurrency bound. The work goes in steps of at
most 250 distinct repositories: the Pods a step completes move in a single write. Each attempt
has a durable record (`github-token-rotations.metadata.json`, at most 64) that names the Pods
admitted at the start with their revision and what became of each: `moved`, `kept` or `pending`.
A Pod the new token cannot serve, and one that changed or went since it was admitted, is `kept`
on its working token. A rate limit or an unreachable GitHub pauses the rotation: the steps
before it are written and the Pods after it stay `pending`, so GitHub's hourly limit costs one
step and not the whole replacement. A refusal of the new token itself ends the rotation, and the
Pods still pending stay on the previous token. A paused rotation is shown on every Pod of its
two connections with the operation it is, and goes on from either of them without the token
(`POST /api/github-connectors/connections/:id/rotation/resume`), or by a repeat with its key, and
only for the Pods still pending. A rotation stays `running`, and its process's, until the request
that runs it wrote how it ended: a pause is written once, by that request, so no other process can
take the rotation up or end it while that request still has its pause to write, and a request writes
nothing more of a rotation another process took up. The owner can also end it
(`POST /api/github-connectors/connections/:id/rotation/end`, refused as busy while it runs): the
Pods still pending keep their working token, a token no Pod uses any more goes, GitHub is asked nothing, and the connections can
be given a further token. Going on and ending both name the operation the card shows, so a view
that is out of date cannot act on a later rotation of the same connection. A paused rotation whose replaced connection has a token saved
since, or whose new token is gone, can never go on: the next listing finishes it, and its
pending Pods keep the token they have. So does one whose pending Pods were all removed, changed or
moved to another connection meanwhile; a finished rotation then retires each of its two tokens,
at the generation it owns, that no Pod uses. A finished rotation is terminal: a repeat with its key, also
after a restart, is answered from the record, asks GitHub nothing and moves no Pod admitted
later. A request for a connection no Pod uses stores nothing and keeps no record. One connection is rotated by one request at a time and has at most one open rotation; a
paused one that moved no Pod gives way to a new attempt and its stored token goes with it. A
running record names the process that runs it. Another runtime or process on the same state
leaves a running rotation alone while that process lives and refuses to go on with it as busy;
one whose process is gone, or whose runtime in this process stopped, is settled. A
rotation that stopped anywhere is settled by its repeat or by the next listing: with Pods on the
new token it is paused, without it is undone and its stored token removed, and no further token
is stored for a connection while one that no Pod took could not be removed. When the store
already holds its 32 connections, the rotation may hold the new token as a 33rd while it runs and
moves every admitted Pod or none, so a full store can still replace a token. Custody decides this
under the lease that stores the new token, so a store that filled while the token was verified is
treated the same way. That 33rd connection is staged: only its rotation reads it, no listing shows
it, and no Pod can be bound to it, nor its repositories listed or its token removed, until the
rotation moves every Pod onto it. It is then promoted, and the replaced connection goes, in one
metadata write, so the store never lists more than 32 connections; a rotation stopped after its
Pods moved and before that write is promoted by the next listing. A token saved under the replaced
connection since its Pods moved stays only while the store has room for it beside the promoted
one; otherwise it goes in that write too, since no Pod uses it. Until that write, the replaced
connection takes no further Pod, because the store has room for only one of the two. The store
holds at most one staged connection and counts it apart from its bound. No Pod moves while a Pod the
rotation did not admit, active or being removed, would keep the replaced token, because the store
would then stay over its bound. Such a rotation keeps the repositories it proved with its record,
in batches that each keep the time GitHub was asked for them, so one a rate limit paused goes on
after the last step it proved; a batch older than one window of GitHub's primary rate limit (an
hour) is asked again, and the age of every proof is checked once more before the Pods move. It
asks again once: when its proofs grow too old a second time, the rotation cannot move its Pods
inside the time a proof stands for and finishes with every Pod on its working token, for the
reason it paused. When a new attempt
would bring the records past 32, the oldest finished records whose token is gone are dropped; a
record whose token could not be removed yet is never dropped. A Pod removal
is durable before its Chats are detached and is finished by a retry or the next listing. Central
Settings keeps MCP servers only; it has no connections tab.

**Auth scheme is a closed enum, not a fork:** `AtlassianConnectorAuthScheme = "basic-api-token" |
"bearer-pat"`. Cloud connectors use `basic-api-token`
(`Authorization: Basic base64(email:api_token)`). The additive Jira Data Center variant
uses `Authorization: Bearer <PAT>` and requires explicit `deployment: data-center` with
`provider: jira`; it has no account-email field. Absent deployment on legacy metadata
continues to mean Cloud. Both variants use the same custody, encrypted vault and execution-only
resolver. Data Center metadata starts at credential generation 1 (#4082).

**Storage construction (fixed, no alternative left open for the implementing child):** a new,
dedicated instance of the existing `@oscharko-dev/keiko-security/secret-vault` primitives —
`createLocalSecretVault` sealing entries with the existing AES-256-GCM `secretbox` construction
(`sealString`/`openString`/`isSealed`), keyed by `resolveLocalVaultKey` with:

- `vaultDir`: `<config-dir>/credentials/`
- `storePath`: `<config-dir>/credentials/atlassian-connector-credentials.vault`
- `envVarName`: `KEIKO_ATLASSIAN_CONNECTOR_CREDENTIALS_KEY`
- `keychainService`: `keiko-atlassian-connector-credentials-vault`
- `keyfileName`: `atlassian-connector-credentials-vault.key`

This is a **new vault domain with its own key**, not a shared key with the provider-credentials
vault (ADR-0046) or the Figma PAT vault (ADR-0037). Per ADR-0046's key-separation rationale, a
ciphertext sealed for one vault fails GCM authentication under another vault's key regardless of
AAD, so no cross-domain replay is possible even before considering reference-namespacing. Key
resolution tier (`env` > `keychain` > `keyfile`) is unchanged from the existing primitive; the
weakest tier (keyfile beside the store) is the documented floor for machines without a keychain,
exactly as ADR-0046 already documents for provider credentials.

**`authRef` indirection:** the connector descriptor (`AtlassianConnectorDescriptor`, #2240) carries
an opaque `authRef` string, generated server-side at credential-write time as
`atlassian-cred:<16 random bytes, base64url>` — independent of the connector's display id, provider,
or base URL, so renaming or re-pointing a connector's non-secret metadata never requires rekeying
the vault. `authRef` is the vault's reference key (`vault.set(authRef, secret)`); the descriptor
never carries the secret itself, matching the existing `apiKeySecretRef` pattern from ADR-0046 D2.

**Write-only-after-creation is an API-surface rule, not a new vault primitive.** The existing
`LocalSecretVault.get()` must remain available — the outbound HTTP adapter needs the live secret to
build the `Authorization` header — but exactly one caller in the whole system may invoke it: the
concrete `AtlassianHttpPort` adapter in `keiko-connector-runtime`, immediately before issuing the outbound
request, mirroring the existing comment in `figmaHttpPort.ts` ("materialised into that header ONLY
by the default adapter, immediately before the platform `fetch` call — it is never logged here and
never re-emitted by the port"). Every other server route that creates, lists, updates, or reads a
connector descriptor returns only the non-secret projection (`id`, `provider`, `displayName`,
`baseUrl`, `authScheme`, `authRef`); none of them may call `vault.get()`. The create/rotate route
accepts the raw secret in the request body exactly once, calls `vault.set(authRef, secret)`, and
discards the request-body value after that call returns.

Both concrete HTTP ports materialize that header through the gateway's final preparation callback,
after pinned DNS/body preparation and, when proxied, CONNECT/TLS. A server-owned synchronous
admission callback runs before credential resolution against the immutable request snapshot. Only
an explicit `true` admits; custody/admission exceptions retain their identity instead of becoming
retriable network failures. POST and PUT use the gateway's single-attempt transport with configured
CA trust from the first attempt. An optional synchronous response observer records the HTTP status
before body consumption, so truncated or failed body reads cannot erase an observed acknowledgement.
Observer failures release the unread body, emit a content-free server diagnostic and propagate.
For authenticated GET requests, a successful response explicitly marked `X-AUSERNAME: anonymous`
is classified as 401 before observation and body consumption. Jira can otherwise accept an invalid
PAT anonymously and return an empty collection (JRASERVER-78126). No header value crosses the port.
Mutation acknowledgements retain their observed status; this read safeguard must never conceal an
already dispatched remote effect.
These callbacks do not themselves grant authority: the composing owner must supply the current
binding, mode, approval, budget and durable mutation checks before exposing a write operation.

**Deletion:** removing a connector calls `vault.delete(authRef)` and deletes the descriptor row in
the same server-side operation; `LocalSecretVault.delete` is already atomic and crash-safe.

**Exfiltration is a mode-independent hard denial (ADR-0129 D3).** By construction, the resolved
secret exists only inside the `AtlassianHttpPort` adapter's closure in `keiko-connector-runtime` — it is never
passed into `keiko-connectors`' pure domain logic, never enters a model prompt or context pack,
never enters an evidence or audit record (D6), and never appears in an error message (transport
errors carry status codes and typed reasons, never response headers or request bodies that could
carry a reflected `Authorization` value). This holds in every mode, including Full access: no
autonomy mode can request or receive the raw credential.

### D3 — Governed egress: single-host allowlist, shared transport, fail-closed redirects

**GitHub target admission (#4603).** The connection URL determines fixed REST and GraphQL roots.
GitHub.com uses `api.github.com`, data-resident Enterprise Cloud uses `api.<tenant>.ghe.com`, and
Enterprise Server uses `/api/v3` and `/api/graphql` under the saved HTTPS origin and context path.
Hosted targets are pinned to public addresses. Enterprise Server may use a public or private
target class bound by verification. Each request applies the same governed connector HTTP, DNS
and proxy pinning, and custom CA trust as Jira. GitHub rejects loopback, metadata addresses and
redirects, with the one exception below. The Enterprise Server metadata probe carries no token, unless the server answers it
with 401 as one in private mode does; it is then asked again with the token, at the address the
person entered for it. Otherwise only the authenticated identity probe and scoped API reads
receive the token, subject to current connection authority. Enterprise Server 3.20, the lowest
release the connector was qualified against, is the supported floor; a later release is admitted
as observed, as Jira Data Center is, so a customer's server does not wait for a Keiko release. The
address a person types is kept with `https://` added when no scheme was typed, the host in lower
case and its default port dropped; another scheme, user information, a query, a fragment and an
ambiguous path are still refused. An on-premises network's NO_PROXY may name address ranges
(`10.0.0.0/8`); a range bypasses the proxy for a target written as an address in it.

**The connection also names the server for code delivery (2026-12-24).** The Coding Workbench and the
Git Client have no list of GitHub servers, no client and no token of their own. A checkout belongs to
an Enterprise server only while a current GitHub Pod holds its repository, and every read and write
goes through that Pod's connection (ADR-0086 D13).

**A failed job's log follows one redirect (owner decision 2026-12-08).** GitHub answers
`GET /repositories/{id}/actions/jobs/{job_id}/logs` with a redirect to its log storage. Only that
route, without a query or a body, may follow it, and only once. The storage address must be absolute
HTTPS without user information and at most 8,192 characters long, and it must not spell the
connection's credential. For GitHub.com and Enterprise Cloud it must be one of GitHub's own storage
hosts (`*.blob.core.windows.net`, `*.actions.githubusercontent.com`); an Enterprise Server may name
the storage its operator chose. The second request goes through the same governed connector egress
for the connection's own address class, carries no `Authorization` header and no GitHub header,
and a further redirect is refused. Reading stops past 16 MiB; only the last 64 KiB are kept,
decoded from a whole character and a line start, and tested for the credential. The provider keeps
the lines up to GitHub's last `##[error]` mark, at most 40 and 2 KiB, for at most two failed jobs
per read, as untrusted, redacted text. A log that cannot be read leaves the rest of the analysis
intact and is named in its summary. `github.check-log.read` records the outcome, the storage class
(`github-storage` or `other`) and byte counts, never the address or the log. A run's log archive is
a ZIP of every job's logs and is not read.

**A GitHub read is bound to the approved repository ID.** A Pod stores the ID GitHub reported at
admission. REST reads address the repository by that ID (`/repositories/{id}/…`), so a slug that
later names another repository cannot redirect a bound Chat or Coding run. Two reads have no ID
route and are bound in their own way, after `GET /repositories/{id}` returned the approved ID and
the stored slug. Review threads are looked up in GraphQL by the node ID that check returned, and
the answer must carry the approved `databaseId`. The review queue is a search by name, so every
item it returns is confirmed by an ID-addressed read of that pull request whose node ID must
equal the item's. A mismatch refuses the whole read with no content. The exact credential floor is applied
twice: by the transport on the wire response, and again on every text a projection decodes from
it, through a check the transport supplies, so the token never leaves the transport.

**GitHub content never authorizes a write.** A Chat that also binds a Jira Pod offers and admits no
Jira write while GitHub content is before the model: after a GitHub read in the current turn, and
in every later turn while the Chat's stored history holds a GitHub result, because earlier
answers and receipts may carry that content to the model, although the read itself is not replayed. Reads stay
available. A person who wants to write to Jira after reading a pull request does so in a Chat
without that history. A pull request the person linked stays authoritative for its number: when
the message names that number nowhere outside the link, a read of it addresses the linked
repository whatever repository the model supplies, so a link outside the Pod is refused with the
add-repository offer instead of being answered from another repository.

**Allowlist derivation:** at connector creation, the base URL is validated (HTTPS only; no
userinfo; no query string; no fragment — mirroring the #2240 AC for `AtlassianConnectorDescriptor`)
and its host is extracted as the connector's **sole** allowlisted egress host. A connector's
requests may only target that host; there is no cross-connector or wildcard allowlist. This is
enforced twice: once at connector-creation validation, and again at request-construction time in
the `AtlassianHttpPort` adapter (defense in depth, mirroring the existing
`outboundTargetBlockedReason` literal hostname/address-shape re-check in
`keiko-model-gateway/src/http.ts`, applied by the connector adapter before credential resolution). That literal-shape check runs unconditionally, proxied or not; the
gateway's *DNS-resolved* address re-check (`enforceOutboundTargetPolicy` with `resolveDns: true`)
additionally requires `egress.pinProxiedConnectTarget` when this connector's traffic is proxied
(ADR-0038 D6) — proxied deployments are first-class for this lane (below).

**Saved Data Center target admission (owner correction, 2026-11-04; #4082).**
Fixed native experimental and permission-attribute request opt-ins retain the same HTTPS floor,
including for loopback. They do not introduce an HTTP exception. The concrete HTTP owner checks
the configured origin and context-path containment before constructing the opt-in lifecycle or
materializing credentials; a path suffix alone never authorizes an outbound target.

The canonical HTTPS base URL explicitly saved through the authenticated Jira Data Center
connection form is the target authority. A second entry in `atlassian.privateTargets` is
not required. That legacy configuration block remains readable for compatibility but no
longer grants or revokes connector access; setup cannot turn it into a broader egress grant.

On the first explicit verification, the server derives and privately persists one address
class (`public`, `private`, or `loopback`) beside the existing credential metadata. No new
form field, confirmation or configuration-file edit is involved. DNS names may bind only
to a uniform public or private answer set. Loopback is admitted only for an explicitly
entered loopback IP or `localhost`, never by a DNS name resolving to a local service.
The class and canonical URL including port and context path remain bound to the saved
connection across restart and credential rotation. Concurrent or stale verification cannot
change this binding or recreate a removed credential. New bindings are established by
explicit verification, not ordinary Chat or tool requests.

Every request still validates the exact saved origin and context path before credential
resolution, rechecks current metadata identity and listener ports, validates every DNS
answer against the retained class, and pins direct and proxied connects to those vetted
addresses. Mixed DNS classes, later class changes, metadata/link-local/multicast targets,
and active BFF loopback ports stay denied. TLS trust, manual redirects, bounded bodies,
timeouts and last-moment credential-generation checks remain mandatory. Noncanonical paths,
encoded traversal/separators, URL credentials and fragments fail before credentials are
resolved. The private address-class map is excluded from credential API projections, logs
and support exports. The Activity Log records only the admission source, closed outcome
and address class, making policy refusal distinguishable from a remote connection failure.

**Correction (#3156, 2026-08-15).** The platform-level default for `pinProxiedConnectTarget` stays
off for a generic `gatewayFetch` caller (ADR-0038 D6: a caller must construct it explicitly, exactly
like `denyLoopback`) — nothing about that default changes here. This connector is one such caller,
and it opts in on every call: `connectorEgressConfig` in `httpPort.ts` unconditionally sets
`pinProxiedConnectTarget` to `true`. `denyLoopback` is also true except for the exact saved-connection
Data Center admission described above, so a proxied connector's DNS-resolved address is independently re-validated after
resolution against the same loopback/private/link-local/metadata policy as the direct path, not
merely covered by the literal-shape check. This text previously said the connector left that
opt-in off in v1, covering a proxied deployment's resolved address by the literal check alone; two
independent reviewers flagged that a DNS name classified as safe by its literal shape but resolving
into blocked address space was therefore unvetted whenever this connector was proxied — a live
SSRF and internal-reconnaissance path, not a theoretical one, since operators commonly point
connectors at internal reverse proxies.
The accepted trade-off is that a corporate proxy filtering CONNECT by hostname rather than by
resolved address could reject the now-pinned, IP-literal CONNECT authority; that is an
operator-visible, diagnosable failure, weighed as preferable to a silent internal-address bypass for
a lane whose target is already a single, human-selected saved host. See `httpPort.ts`'s `connectorEgressConfig` guard for the current implementation and ADR-0038 D6 for what the two flags do and do
not permit individually.

**Transport:** the concrete adapter is built from `gatewayFetch` (ADR-0038), reusing its existing
proxy/CA composition unchanged — no connector-specific proxy or CA logic is introduced. Proxy
configuration (`KEIKO_HTTPS_PROXY` > `HTTPS_PROXY` > `https_proxy`, `NO_PROXY` rules) remains
operator-level configuration. When an HTTP(S) proxy resolves a hostname, the gateway configuration
file must additionally set `egress.acknowledgeProxiedHostnamePolicy: true`; that explicit
acknowledgement records the delegated-resolution risk and is never inherited from an environment
variable. Trusted CAs (Node bundled roots ∪ OS trust store ∪ `NODE_EXTRA_CA_CERTS` ∪ configured
bundle) remain part of the existing operator-level configuration; this connector does not gain its
own proxy/CA settings surface. Both enterprise-proxied and direct-internet deployments are
first-class because the transport is unchanged from the model-gateway/Figma path that already
supports both.

**Redirects and protocol downgrade fail closed.** The adapter issues requests with no redirect
following (mirroring `figmaHttpPort.ts`'s `redirect: "manual"`): any 3xx response is surfaced as a
typed transport error, never followed. A redirect target on a different host, a non-`https:`
target, or an `http:` downgrade is refused before any connection is attempted — the single-host
allowlist and the HTTPS-only base-URL validation make this the same check twice, which is
intentional (fail-closed defense in depth, not redundant complexity to remove).

**URL-embedded credentials are refused,** consistent with ADR-0038's proxy-URL rule: a base URL or
any derived request URL containing `username`/`password` userinfo is rejected at validation time
and, as defense in depth, at request-construction time.

**Connection identity verification (#4082).** Cloud verification reads at most 64 KiB of
JSON from the authenticated current-user endpoint within one 30-second deadline. Jira Cloud
requires a nonempty account ID and an active user; Confluence Cloud requires a nonempty
account ID and a known user. HTML/SSO pages, malformed or truncated JSON and anonymous
identities fail closed. Data Center uses the same bounded parser for REST-v2 `serverInfo`
and `myself` within a shared deadline. Remote identities and bodies are neither logged nor
returned; only the closed verification outcome enters the existing Activity Log.
The endpoint contracts are the official
[Jira Cloud current-user API](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-myself/)
and [Confluence Cloud current-user API](https://developer.atlassian.com/cloud/confluence/rest/v1/api-group-users/).

**Bounded timeouts:** 30 000 ms per request for interactive write/read actions (issue and page
CRUD, transitions, comments); 60 000 ms per paginated fetch for bulk sync requests (matching
`FigmaHttpPort`'s existing `DEFAULT_TIMEOUT_MS`); 60 000 ms for the live JQL search action (#2248;
15 000 ms until the 2026-11-24 owner decision), the HTTP port's per-request ceiling. Chat's governed
Jira reads and the report call get the same 60 000 ms (`JIRA_READ_DURATION_MS`, formerly 15 000 and
30 000 ms). Sync-run timeouts are additionally bounded
by the overall `maxDurationMs` run budget (D5).

**Bounded read backoff for 429/5xx:** GET requests use exponential backoff starting at 500 ms, factor 2, capped at 8 000
ms per attempt, maximum 5 attempts, honoring a `Retry-After` response header when present (itself
capped at the same 8 000 ms ceiling so a hostile or misconfigured upstream cannot stall a run past
its budget). 4xx responses other than 429 are not retried; they fail immediately as typed,
content-free errors (`auth-failed`, `permission-denied`, `malformed-payload`, per the #2240 job
failure-reason vocabulary).
POST and PUT mutations are dispatched at most once, including responses carrying
`Retry-After`. HTTP method idempotency does not establish that no effect occurred:
a committed mutation may lose its response, and a repeated PUT may overwrite an
intervening actor's change. The invocation owner retains the original intent and
reconciles observed remote state; uncertain effects never trigger an automatic resend
(#4081/#4083). A transport failure reason does not prove absence of a mutation. The durable Chat
journal treats a post-dispatch non-2xx response as an unknown effect, and a status alone never
proves otherwise: a proxy may replace a response after an upstream commit. The one exception
(amended 2026-11-01, #4176 AC4) is a definitive rejection. Data Center validates a whole request
before it applies anything, so a 4xx other than 408, 409 and 429 that carries Jira's own parsable
error document (`errors` and/or `errorMessages`, kept as the failure detail) applied nothing. The
composing caller then settles the write as `rejected` and passes the document as proof
(`settle(..., { jiraErrorDocument: true })`); without that proof, or for any other status, the
journal refuses `rejected` after a response. A rejected write is not a held write and does not
block the turn, so the model corrects the refused fields and retries in the same turn. The line on
the Activity Log carries the closed `rejection: jira-error-document`, never the document. A 4xx
without a parsable Jira error document, 408/409/429, every 5xx, a lost answer and a 2xx without a
parsable body stay `unknown` and fail closed (#2953: no automatic replay), as does a crash between
the response and the settlement. A known local rejection before dispatch is unchanged; its settled
line carries Keiko's own closed `refusalReason` (the connector write-failure vocabulary) and, for a
field refusal, the closed `fieldValidation` class, never the field or its value (#4173). Neither
field appears once Jira answered, so a local refusal and Jira's own rejection stay distinguishable.
The shared HTTP transport and existing action Activity Log remain the
owners of per-request and terminal evidence. The managed catalog envelope retains its own
cancellation/denial and settlement status; a matching journal outcome is projected separately as
`exchange.mutationOutcome`, with exact actor, Chat, binding, credential, canonical-turn, action and
argument identity checks. Transcript reload and model-history projection keep that outcome paired
with the original call/result IDs. A later abort or authority loss cannot erase an already observed
remote effect or imply rollback, and an orphaned pending record never authorizes takeover/replay.
The journal commits before any dispatch and keeps its records, so a reviewed call of an ended turn
with no journal record under its approval's invocation id was never sent: it projects as
`not-dispatched` without a result. A call with a journal record and no outcome stays `unknown`,
whatever its card says.
A human waited for keeps the whole decision time: asking for a write approval restarts a granted
read in that Chat, forward only, within the approval lifetime and under the same consent proof, so the
remainder of an older read grant no longer shortens the card. Restart is a store transition, not a
new consent; a revoked or expired grant is never restarted.
Running turns stream each call as it starts and settles (`tool-exchange`, approval excluded, which
keeps its own event). While a decision is open, the composer says the turn waits for the human, the
card comes into view and carries the only row for that call. A finished turn's card has nothing to
refresh or decide and shows the stored outcome.


**Bounded Jira field validation (#4083).** The connector owns one metadata-driven field matrix
for its managed Jira provider. It admits standard text, finite numbers, calendar dates,
millisecond datetime values, user/option references and explicit bounded list types. Core Jira
custom-field types are named explicitly; a core custom type without an explicit entry takes the
kind its declared schema type states only when that type is a plain scalar (string, number, date,
datetime) and is otherwise `opaque`, so a choice, user or composite type whose full shape is not
implemented is never narrowed to a simpler validator. Jira's cascading select is the exception that
is implemented: an `option` field whose `schemaType` is `option-with-child` takes `{ id }` for the
parent (checked against the allowed parents) with an optional `child` of the same one-`id` shape and
no other key; a grandchild, another key or a non-object child is refused, and Jira validates that
the child belongs to the parent. Every field Jira offers is writable (owner decision
2026-10-31, #4176): a plugin field (any custom type outside Jira's own namespace, e.g. Epic Name,
Epic Link, Sprint) and a non-routing system field without an explicit entry are `opaque`. Their
meaning is never guessed from a familiar base schema: an opaque value is bounded plain JSON
(depth 4, 100 items, 50 keys, 4096 characters per string, 16 KiB serialized, no control characters
or prototype keys), forwarded as given, never converted to rich text, and Jira's own validation is
authoritative; read-back confirms presence or clearing, not equality, because Jira reshapes such
values on read. The system `parent` field is an `issue` reference (`{ key }`, `{ id }` or a bare
key, canonicalized to one identity). `attachment`, `issuelinks`, `comment`, routing and computed
system fields stay outside plain field writes and are written through their own tools or
arguments. Issue links are the `links` kind: `jira.create` and `jira.edit` take a bounded `links`
argument (at most 20 `{ type, direction, issueKey }` entries; duplicates collapse); `outward` means
this issue → `issueKey`. Linking is an action of its own in Jira, not a screen field, and a default
edit screen does not offer it, so the screen only decides how a link travels and Jira's Link Issues
permission decides whether it lands. Jira Data Center and Cloud both refuse a create or edit with
more than one `issuelinks` operation (JRASERVER-66329, unresolved; a Data Center 10.3 answers 400
"We support at most 1 operation for this field"), so the request itself carries at most one
`update.issuelinks` add, only when current metadata offers `add` on the canonical `array:issuelinks`
field, and every other link is its own `POST /rest/api/2/issueLink` (`inwardIssue` is the link's
source: an `outward` link names this issue there) after the issue exists, in order, each dispatched
at most once. An edit that changes nothing else sends no empty issue request; when Jira refuses its
first link call nothing happened, so it stays a plain refusal. Those calls are the same approved mutation, not new ones: no new operation or approval path
exists, the server dispatches them only after the invocation's own write was acknowledged and under
the same current-authority and approval guards (at most the approved count, the journal record
unchanged), and the connector writes only the approved links, none that the read before an edit
already shows (Jira does not de-duplicate links). A failure stops the sequence, nothing is resent,
and the issue is read back: if it was created or edited, the result is `succeeded-unconfirmed`,
names the issue and lists the requested links that are missing (`linksMissing`; `linksUnconfirmed`
when the links could not be read back), so the model repairs the links instead of creating the
issue again. That result is declared within the encoded worst case of what it can carry (twenty
missing links whose type names are 255 UTF-16 units of any script, beside the usual result), so a
non-ASCII link type cannot make the catalog reject the receipt after the issue was created. A
replayed invocation returns its journal outcome and sends nothing. Jira validates the
link type and the target; read-back confirms every requested link in its requested direction (a
symmetric link type, whose inward and outward names are equal, has none), existing links are kept,
and a link read returns `{ type, direction, issueKey }` JSON text only for the complete set:
more than 100 links, or one entry that cannot be read, leaves the field `unavailable` (never a
truncated `value`), so a caller treats the links as unknown rather than absent. The Activity Log records only
link counts (requested, present afterwards, missing) on the existing mutation line. Field
metadata projects Jira's declared `schemaType` so a caller can shape an opaque value. A refused
write returns, to the model only, the refused field with Keiko's closed validation reason, or
Jira's own bounded field errors and messages (at most 8 and 3, each cut on code-point boundaries
to 200 UTF-8 bytes of its JSON encoding, control characters removed, so quotes and non-ASCII text
cannot push one string past its bound); none of it is logged. A field error also
carries the field's display name (`fieldName`) when the request's current metadata knows it, so the
model and the person see "Risk class", not only `customfield_10000`. Every mutation descriptor's
result bound is the encoded worst case of what the producer can emit, derived from those limits: the
usual 4 KiB result plus eight named field errors and three messages, plus, for the operations the
issue-template gate can refuse (create, edit, transition), 25 violations at their worst-case
encoding, plus, for create and edit, the requested links; a refusal never loses its correction
detail to the catalog's byte bound. Every result also carries a
fixed `guidance` sentence, never derived from remote text: after a definitive rejection it tells the
model to correct the named fields and send the corrected change once, and to explain in plain
language which field is the problem if Jira refuses again; after an uncertain outcome
(`unknown`, `succeeded-unconfirmed`, or a write blocked behind one) it tells the model not to
repeat the change, to make no further change in the turn, and to tell the user in plain language
that the change may or may not have been applied and what to check in Jira. Keiko's users are
knowledge workers: a refused or uncertain write ends the turn with a usable answer, never a stall. A choice list above 500 entries makes only that field
unsupported; other fields remain usable, and a required field without a server default still
blocks creation. Plugin choice structures are not interpreted. Known-field structural errors
remain malformed metadata. Offered verbs are intersected with the implemented field/verb matrix;
opaque and issue fields offer only `set`, links only `add`, and unsupported fields advertise no operations. Choice labels are display-only and never replace the deployment-specific identity in mutation arguments. Current metadata operations and allowed references constrain values.
A bare string is accepted for a user and for a choice and is canonicalized to the one reference the
deployment admits (lab S05, #4176): a user name becomes `{ name }` on Data Center and
`{ accountId }` on Cloud and stays bound by any listed users; a choice matches the offered
`allowedValues` by exact id, value or name, only when exactly one entry matches, and becomes
`{ id }` (a string that is one choice's id and another's value or name is refused as ambiguous,
with a message for the model; without a list, only a numeric id is taken; anything else is
refused). The
object forms are unchanged. Omission preserves an edit; null/empty clearing requires an optional field and an allowed set.
Create may leave a Jira-declared default omitted without copying or fabricating it. The system
`reporter` is the one required field Keiko also lets a create omit: Jira assigns the authenticated
caller as reporter when the field is absent although create metadata lists it as required without a
default (lab S17, #4176). A supplied reporter is validated like any user; every other required
field still blocks the create, and edit and transition are unaffected. Add/remove is
limited to labels; replacement and additive changes cannot target the same field in one action.
Cloud rich text uses the existing ADF composer. A Data Center description string stays
byte-for-byte native Jira wiki text unless it uses a construct wiki never writes (`**strong**`, a
`[text](url)` link or a backtick/tilde fence) and none that only wiki writes (`hN.` headings,
`[text|url]` links, wiki macros, `||` table headers, consecutive `# ` list lines): `#` alone is
also a valid wiki list marker and never proves Markdown provenance. Owner decision 2026-11-07
(#4173 AC2): models write Markdown as a plain string, and Data Center rendered it as literal
asterisks and broken links, so such a string is converted like the strict explicit value
`{ format: "markdown", text: "..." }`, which remains advertised on the description field's create
metadata. That advertised schema states the contract the projection applies: in a string, `h2. Title`
is a heading and a `#` or `##` line is a numbered-list item, and Markdown headings need the explicit
object. Its earlier wording ("Markdown is converted") led a model to send `## Title` strings, which
stayed native wiki and failed every required template section (LIM28). Both serialize supported ATX and setext headings as native `hN.` wiki headings through
the bounded canonical heading reader, then emphasis, inline code, links, lists, rules, tables and
fences as wiki markup (`jira-markdown-wiki.ts`); code, fences, wiki macros and quoted lines are
copied verbatim, and an unterminated fence keeps the heading-only result. It preserves code/fences,
quoted source, acceptance criteria and source text; other fields and Cloud values keep their
existing contracts. The same contracts-leaf projection supplies template validation and the human
approval preview without changing submitted staged values, their digest or journal identity.
The writer validates the explicit value before adding the existing trace footer, then validates the
final serialized string against the existing field bounds. An actual mutation attempt carries only
its positive converted-heading count internally. Chat records it on the existing `chat.tool-mutation`
settled event, Coding on the existing `coding-runtime.jira-pod` action `serialize-description`;
neither count claims remote success, and pure preflight or journal replay emits no such metric.
The count never enters the model result or mutation receipt. User references respect each
deployment's identity scheme.
A rich-text value written to Jira without any real line break, with at
least two escaped ones (the two characters `\n`) that would produce a heading or a list item at the
start of a line, is refused with one fixed sentence for the model, on both deployments (lab S07,
#4178): some models escape line breaks twice inside tool arguments, and Jira would store the escapes
as visible text and collapse the document's sections into one line. Keiko never decodes those escapes;
one literal escape, escapes beside real line breaks, and escapes in prose (a description of the
pattern `/\n\n/`) remain ordinary text and are accepted, and single-line text fields are unaffected.
The rule judges what is written only: a stored description is projected by a read exactly as stored. Fresh metadata, authority and dispatch remain separate
provider obligations; the pure validator grants no execution authority.

Issue reads may select at most 20 additional field IDs. Their `names`/`schema` expansion is
interpreted by the same field matrix and value validator; no edit permission is inferred from
readable values. Missing values or schemas remain unavailable, null/empty values remain empty,
and opaque values are returned as bounded serialized JSON text; an issue reference reads as its
key; a cascading select reads as its parent reference followed by its child reference, and any other
shape is unavailable. User/option
references retain only the deployment identity and bounded display label; email addresses and
self links are omitted. Datetimes accept both ISO offsets and Jira's compact offset representation.
The expanded `jira.issue` input/result contract is version 3; its ordinary unexpanded read remains
compatible. The transport's overall byte bound still applies to the selected result.


The Data Center mutation executor refreshes create metadata through the post-9.0 paginated
endpoint (at most ten pages and 500 fields), edit metadata through `editmeta`, and transition fields
through `transitions.fields`. Duplicate or inconsistent pages fail closed. A selected transition and
its validated fields are sent together. Creation binds numeric project/issue-type identities;
editing those routing fields or adding undeclared compound effects is unsupported. Assignment of a
named active user checks the current issue-scoped assignable-user endpoint without requiring edit
permission; unassignment additionally requires metadata that permits clearing. Comments remain
Data Center plain text. The executor snapshots inputs before metadata I/O, shares one aggregate
deadline across phases, and rechecks admission for every request. The HTTP response observer
records a successful status in the durable journal before response-body consumption. Only the
operation's documented 201/204 response, required identity and successful bounded direct readback
establish a confirmed result. Confirmation checks the affected resource: returned creation/comment identity and
requested content, edited field values, assignment identity, or the transition's current target
status and requested fields. Edit/assignment/transition capture the relevant state before dispatch.
For an edit or assignment, a state that already matched before dispatch does not establish a new effect. An edit or assignment
that the captured state verifiably already holds, or a transition without fields to the status the
issue already has, is therefore refused before any write, and the journal settles it as rejected, so
it cannot block the turn's later writes as an uncertain one. For an edit, an opaque value proves this only when
identical, because Jira may reshape it on read; otherwise the write proceeds and an unchanged readback stays unconfirmed. A transition that carries fields is sent
also when it leads back to the same status: Jira's 204 attributes it, and a readback with the target
status and the requested fields confirms it.
Known limit: a loop transition without fields whose only effect is a post function is refused the same
way, so its post function does not run. The result says that the issue already holds this and that
nothing was written; it does not mention the post function. Keiko reads a transition's id, name, target
status and fields, and none of them tells such a loop from a global transition that is offered again
once the issue is in its target status. Sending both would let a new call repeat a move that already
succeeded, and its post functions with it: the journal stops a replay of the same call and a write
after an uncertain one, not a new call after a confirmed one. A loop transition that offers a field is
sent when that field goes with it, also with a value the issue already holds; one that offers no field
has to be run in Jira itself.
Label updates compare only the requested membership changes, while
replacement sets ignore ordering and reference labels never substitute for identities. Failed or
contradictory readback remains acknowledged-but-unconfirmed in the server composer and never permits
automatic mutation replay. These checks observe the requested result; they do not promise exclusive
causation or atomic protection against concurrent Jira updates. Managed-provider defaults expose
reads. Write declarations require an explicitly injected server executor that composes the durable
journal, current admission and final HTTP port; the connector cannot dispatch through its read
connection instead. Arguments and connection selection are captured before asynchronous execution.
The five canonical write descriptors use closed top-level arguments and result states. Dynamic
field values are additionally validated against fresh Jira metadata, while additive updates are
restricted to implemented label verbs. Assignment clearing is explicit (`clearAssignee: true`),
mutually exclusive with `assigneeName`; absence never means clearing. This composition does not
confer normal Chat binding, read-grant or approval authority on its own.

Authorized tool results include instance-qualified issue links derived from the private selected
connection and validated issue keys, preserving the context path. Jira-supplied `self` URLs are never
used for them. Links are added after journal composition and stay out of receipts, journal rows and
Activity Log evidence. A replay of a create without a retained issue identity does not fabricate a
link. Read and mutation descriptors carry the additive result field in their new contract versions
(reads v2, issue read and mutations v3). Mutation schemas share the connector validator's
50-update bound. Complete read-page byte accounting includes the links and
reserves the existing catalog envelope budget. When a page exceeds that budget, a fitting prefix
is returned with `nextStartAt` pointing to its first unreturned item; an item that cannot fit alone
produces the existing bounded failure instead of a misleading empty page.

The existing private credential metadata owner also holds optional Jira Live-Pod identity:
an independent Pod UUID, server-supplied owner digest, creation-request UUID and bounded verification
revision/status. The creation intent is unique within its owner and is checked before another vault
write; reuse returns an explicit conflict, never a claim that a different submitted token was applied.
No Pod identity or verification status confers Chat authority. Verification completion is single-use
and checks the current credential generation and latest probe revision against the retained record;
it cannot recreate deleted metadata. Failed verification advances the authorization generation.
Starting a new check retains previously observed readiness until that check has a result.
It clears the previous private compatibility observation. A successful current ticket may retain
validated release numbers, the declared Server/Data Center deployment and the observed REST-v2
identity capability. These facts belong to that credential record and verification revision;
failed or aborted checks, observed authentication failure, token rotation and deletion clear them.
Legacy records have no inferred compatibility observation. These facts are neither a permission
grant nor evidence of Agile support.

Authenticated credential creation obtains the existing local operator identity from the server;
the request cannot select an owner. List, verify and delete enforce that owner for Live Pods.
The legacy credential GET/Create responses use an explicit public field projection and exclude
the entire private Live-Pod block, including owner and creation-intent digests. Listing emits
only the visible count; unavailable or foreign records share the existing not-found rejection.
The ordinary Chat consumer needs no Coding session to establish this server-owned actor identity.

The existing Verify route starts a generation-checked ticket and completes only that current
revision. A successful check retains its generation; failed checks and internally aborted probes
advance it. Aborted probes return to unverified readiness. A check the process did not live to
finish is released when Keiko starts (`action=startup`): the stored status stays, the compatibility
facts it had dropped return with the next verification. A busy or unconfirmed answer stores nothing:
after a busy one a Pod last verified stays ready while the card says the check did not happen, after
an unconfirmed one the card shows it as not confirmed. Late answers after a newer check or
deletion return conflict and cannot overwrite current state. The existing connection-check event
distinguishes applied and stale observations without response content. This verification state
does not itself grant Chat read or mutation authority.

The custody owner notifies server composition when a current failed/aborted probe advances the
credential generation, or after retaining a durable deletion intent and before removing ciphertext.
This also covers the direct credential-management routes. The existing UI store atomically advances every matching Chat's
binding generation, retaining its Pod association on credential invalidation and disconnecting on
removal. Older/repeated generation notifications are harmless. The existing Chat turn serializer
then interrupts affected generations; other Pods' Chats remain untouched. A running tool turn that
already holds a write takes a scope change itself (2026-11-03, S17): it stops at once and answers from
its transcript, naming those writes, with `authority-invalid` on `chat.tool-turn.ended`. A turn with
no write to report, a human stop and queued turns stay cancellations. Observed authentication
revocation is carried as a server-owned interruption reason from custody through the same
serializer, including the running tool-turn callback. A turn that holds a write finishes with its
saved receipt answer and explicit re-verification guidance; its closed Activity Log end reason is
`authentication-failed`. The answer distinguishes acknowledged and uncertain effects and never
invents a key absent from the receipt. Other interrupted turns terminate with
`JIRA_AUTHENTICATION_FAILED` in buffered, streamed and grounded Chat; a stream that already
started emits the stable code in its terminal error frame. A completed response takes precedence
over a later signal change. The cause is
not inferred from mutable credential state after cancellation, so a later successful verification
cannot rewrite the interrupted request’s outcome. HTTP 409 denotes the invalidated bound Jira
credential, not failed local app-session authentication; EN/DE remediation points to the
Local Knowledge window. Neither the old request nor its effects are retried. Applied scope changes
and requested cancellation use the registered `chat.scope.update` event. Request correlation passes
through custody and invalidation, linking the HTTP result, binding effects and cancellation; only
operations outside a request mint a fresh server correlation. Cleanup failure cannot restore access: incomplete token replacement
and deletion are retained in private metadata, with a new generation and unverified readiness, before ciphertext changes.
Execution and verification refuse these pending records before reading the vault. Token replacement
settles only after the new sealed value and metadata are both written; a failed replacement requires
an explicit replacement at the current generation. Deletion may retry its retained intent. Rename
keeps authorization stable. These custody primitives preserve Pod identity and reject stale updates.
The authenticated credential resource accepts PATCH with `expectedGeneration` and `displayName`,
`apiToken`, or both. The existing CSRF and owner checks apply before custody mutation; the response
uses the same public metadata allowlist and cannot expose the private lifecycle block or token.
Applied rename/replacement events record only action and generation on the existing Activity Log.
A logging fault after commit produces a diagnostic without converting success into a retryable
mutation failure. The Local Knowledge window's rename, token replacement, reverify and removal controls
use these same authenticated owners. Public metadata is refetched after a lifecycle request settles
(including an uncertain failure) and on window focus; a browser notification carries no credential,
readiness or authority. Matching Chat bindings and grants/approvals are invalidated by the same
lifecycle owner, including mutations through the direct credential routes. The current qualification
coverage, including restart cases, remains explicit in the epic evidence matrix.

Both outbound HTTP factories forward the private dispatch/response hooks so the same current
policy guard can run after transport preparation and before credential materialization. A
response observer captures the selected Live Pod generation and verification revision by value.
An ordinary observed 401 invalidates only that still-current verified credential, advances its generation
and notifies the existing dependent-Chat lifecycle owner. A newer/pending verification, rotation,
deletion or 403 permission denial cannot revoke another/current credential. Response acknowledgement
runs before invalidation and body consumption; the existing Activity Log distinguishes observed
request status from explicit connection verification. Connection-verification probes mark their server-owned
purpose explicitly and omit the observed-request handler; the existing verification owner records
the result once. This classification does not depend on a possibly stale metadata snapshot.
This does not introduce credential polling.

Jira Data Center answers 401 for a missing WebSudo, administrator or view permission as well as for
a failed authentication. The retained native API documents this on workflow-scheme, screen, cluster,
index-snapshot, user-column and issue-link resources, and the lab observed it on
`GET /project/{key}/role` (#4353), which no list contained. The model reaches about 450 operations
through discovery, so a hand-maintained list of ambiguous routes is incomplete by construction and
has been removed. The structural rule is: a 401 from any request to the instance, read or write,
except the identity route itself (`GET /rest/api/2/myself`), is decided by one bounded
same-target `myself` read, and the credential is discarded only when that identity read itself
answers 401 (or reports the anonymous user). A 401 from the identity route stays definitive, and
requests outside the saved instance origin and context path are not classified. The original status and
synchronous response acknowledgement remain unchanged. The identity read retains ordinary saved
target admission, the original authority guard, signal, remaining deadline and captured credential
generation/verification revision; it neither retries nor begins connection verification. The cost is
one bounded probe per 401. A current,
active identity adds the closed port observation `authentication: "confirmed"`, which classifies
the original 401 as an operation permission denial without granting authority or changing stored
compatibility; a write is never retried and never borrows another route's facts. An explicit
authentication failure still invalidates through the existing custody
owner. Timeout, malformed data, revoked authority, cancellation or stale observations are not proof
of credential failure. Upstream JSON cannot supply this port-owned observation. The earlier
expectations are unchanged: 401 means unauthenticated and 403 means a missing permission (#4305,
#4306, #4309), and an administrative 401 of a screen or workflow resource cannot revoke a valid
credential (#4314 AC6); only the mechanism moved from route lists to the identity read.

One owner wraps every credential-bearing port: the ordinary read/body ports and the PAT port of the
private-session owner (`createJiraPrivatePorts`, used by Chat and the coding-runtime Jira MCP) all
pass through the same observed wrapper, and all of them pin the credential generation and
verification revision by value, so a caller mutating its metadata object cannot move what a port
observes. The private owner's PAT port today reads only the identity route, which stays definitive;
the wrapper is there so that a later PAT route cannot become a second, unobserved path. Session
ports (login, WebSudo, logout) never use it, because a session 401 says nothing about the token.

The identity read has three closed outcomes. `confirmed` keeps the credential and reports the 401
as a permission denial. `rejected` (the identity read itself answered 401 or the anonymous user) discards
the credential. Everything else is `inconclusive`: a timeout, a refused deadline, throttling, a
server error, a redirect, non-JSON data, an inactive identity, a caller cancellation, a stale
observation (the credential changed meanwhile) and any exception thrown out of the probe port. An
inconclusive 401 is returned as `authentication: "unconfirmed"`, the request is refused with the
closed write-failure reason `auth-unverified`, the credential is kept and the Hub still shows its
verified state. The next step depends on the operation. The message carries no host or identity
and makes no claim about token expiry. A probe exception is reported once
through the diagnostic port with its class and frames. A positive identity read is reused for the
same credential generation and verification revision for a fixed ten seconds
(`JIRA_IDENTITY_PROBE_WINDOW_MS`), which bounds a tool loop of permission 401s to one identity read
per window; a rejected or inconclusive result is never cached and a new generation or revision never
inherits a window. `atlassian.connection.checked` carries the closed `decision`
(`identity-route`, `probe`, `probe-window`) and `routeClass` (`identity`, `other`) so a discard
decided by the probe is distinguishable from the identity route's own 401, and the closed outcome
`probe-inconclusive` records an unsettled probe. A token replacement invalidates the Pod's verification at the one custody point and the same
`PATCH` request then runs the existing verification (same probe, bounds, policies and
credential-epoch check as an explicit verification), so no client needs a second call and a closed
tab cannot leave the Pod silently unverified (#4353). The answer is the Pod's metadata with the
state the probe left: verified, a closed failure status such as `auth-failed`, `timeout` or
`unreachable`, or `unverified` when a newer change superseded the token before the probe ended
(that change owns the Pod's verification) or the answer was unconfirmed (`auth-unverified`, `busy`;
see below), which is never stored. The token stays stored whatever the probe finds; no retry
loop. The same operation records the check as `atlassian.connection.checked` with
`action=verify-after-replace` under the replacement's correlation id; a result for an older token
never marks a newer one verified. A rename invalidates nothing and verifies nothing; the URL and
the certificate authority are not editable on an existing Pod, so no other edit needs this rule.

Only a 401 that Jira itself authored can show a rejected token. Jira behind a corporate single
sign-on proxy answers 401 for every request, `myself` included, once the proxy session ends, and a
captcha or login lock adds `X-Authentication-Denied-Reason`; neither may cost a person their token.
The transport (`httpAuthenticationFailure.ts`, used by both HTTP ports and the response observer)
therefore derives a closed fact from the response headers, never exposing a value:
`authenticationFailure` is `jira`, `denied` or `foreign`. Observed on the laboratory Jira Data
Center 10.3 with read-only requests (no person's credential involved): a request with an unknown
bearer token, which is also how Jira sees an expired or a revoked personal access token, and a
request without credentials both answer 401 with `X-AREQUESTID`, `X-AUSERNAME: anonymous`,
`WWW-Authenticate: OAuth realm=…`, a JSON content type and the body
`{"message":"Client must be authenticated to access this resource.","status-code":401,"sub-code":-1}`,
and no `X-Authentication-Denied-Reason`. The marker is therefore: Jira's request id plus the
anonymous-user marker and no denial reason is `jira`; a denial reason is `denied`; everything else
is `foreign`. A personal access token created for a throwaway test and then revoked through Jira's own token
endpoint, and another one whose expiry was moved into the past by editing the expiry column of its
own row in the laboratory database (a day-long token cannot age in a test), both answer exactly as
an unknown token does: 401 with `X-AREQUESTID`, `X-AUSERNAME: anonymous`,
`WWW-Authenticate: OAuth realm=…`, a JSON body with exactly the keys `message`, `status-code` and
`sub-code`, and no `X-Authentication-Denied-Reason` and no `X-Seraph-LoginReason`; a valid token
answers 200 with `X-Seraph-LoginReason: OK` and a named `X-AUSERNAME`. So the marker holds for all
three kinds of dead token. Not observed: the captcha header on a live Jira (it would have meant
locking a laboratory account), so `denied` rests on Jira's documented behavior and is pinned as a
fixture only. Only `jira`
discards a credential, on the identity route and for the identity read alike. `denied` and
`foreign` leave the credential and the Pod untouched and return the unconfirmed outcome, so the
person reads the retry wording, never an expired token. An anonymous 200 that Jira served and the
transport rewrites into a 401 keeps the three markers, so it stays Jira-authored.

The explicit connection check in Settings follows the same rule. On Data Center a 401 that Jira
did not author ends the verification as the closed status `auth-unverified` ("could not confirm"):
the Pod keeps its previous status, generation and compatibility facts, nothing is invalidated, and
replacing the token stays possible at any time; only a Jira-authored 401 is the definitive
`auth-failed`. A rate limit (429) or a server error (5xx) during a check is the closed status
`busy` and follows the same rule: it says nothing about the connection, so a ready Pod stays ready
and offered to chats (#4905). The shared identity read has its own bounded deadline
(`JIRA_IDENTITY_PROBE_DEADLINE_MS`) and a count of the callers waiting on it: a caller that
cancels or runs out of time leaves it to the others, and it is torn down only when every caller has
given up. A waiter's `probe-shared` line carries the cause the shared read ended with and a
parent correlation to the caller that started it. In the Confluence comment lane an unconfirmed
401 stops the run like the item path; a confirmed one is a missing permission and degrades to a
page without comments, exactly like a 403.

For a Jira read with `auth-unverified`, Chat and Coding Workbench ask the person to verify the Jira
connection in Knowledge Pods. The model receives the same next step. The warning makes no inference
about whether the call was sent or whether a token expired. The existing `atlassian.connection.checked`
line carries the probe outcome. Only the closed failure reason drives the notice. Incomplete reports
retain their progress, and the Workbench keeps the original message in Technical details.

The decision reaches every read, not only the write executor. The single status-to-reason owner for
reads (`failureReasonForResponse`, used by the live search, the sync adapters and the report read)
maps a 401 with `confirmed` to `permission-denied` and with `unconfirmed` to the closed reason
`auth-unverified`; a 401 without a decision (Cloud, or the identity request itself) remains
`auth-failed`. At most one identity read is in flight per credential generation and revision;
concurrent 401s share its result (`decision: probe-shared`), and a positive result is reused for
the fixed window. An inconclusive read records its closed `probeCause` (`timeout`, `network`,
`http-429`, `http-4xx`, `http-5xx`, `redirect`, `invalid-body`, `foreign-401`, `captcha`, `stale`,
`cancelled-or-expired`, `probe-error`) on the registered operation. On a non-identity route the
original response is acknowledged first and its body is consumed before the identity read starts, so
body consumption before the invalidation is inherent to the probe path; the invalidation never
precedes the acknowledgement on any route class.

The public Pod view carries the closed state `compatibilityFacts: "missing"` when a verified Pod has
no retained compatibility facts (a record from before they existed). The Pod card then tells the
person that verifying the connection again obtains them and that no permission is added; no version
or capability fact ever reaches the view.

Refusals at the connection are readable and name the remedy (#4353), in English and German. A
rejected token yields the closed `JIRA_AUTHENTICATION_FAILED` Chat refusal, which says that the
token may have expired or been revoked, names replacing the token on the Jira Pod in the Knowledge
Pods hub, and states that the Chat and its draft are kept; the Pod dialog and the Chat's Pod
selection give the same remedy. A release below Data Center 10.3.0 is refused as
`unsupported-version` before the identity request, and the message names the 10.3.0 floor and
upgrading or choosing another instance. A certificate failure names the documented
`KEIKO_CA_BUNDLE_PATH` trust path and never suggests disabling verification. A Pod switch, Pod
deletion, token replacement, authentication failure, disconnect, mode change and expired authority
each invalidate pending work and current grants through the existing lifecycle owners; a remote
effect that already completed is not undone, and no invalidation retries remotely.

Screen-tab create, rename and delete remain high-risk actions in the existing authority and
approval pipeline. Admission binds the current screen ID/name and the complete tab snapshot;
deletion also matches the reviewed ordered field IDs and requires another tab to remain.
Each invocation performs at most one mutation. A fresh same-parent read confirms the observed
tab ID and name, or exact absence with a remaining tab. Creation without an acknowledged new
tab ID stays unknown; a name match cannot recover identity. A journal replay never calls the
provider or starts automatic reconciliation, and private receipts remain in the existing
transcript, not in new journal columns. Reading an exactly matching durable journal outcome is
also permitted after its original turn ended, including after startup recovery. The journal
checks the complete mutation identity before returning that outcome; a changed identity, a new
write, attachment retirement or dispatch still requires a current turn. A replay returns the
stored outcome and replay marker, without reconstructing private resource receipts from journal
fields. The native documented 400 refusals, delete-only 412,
and positively classified administrator 401 on the screen-tab writes settle as rejected only with
the existing structured Jira error-document proof. Other responses retain uncertainty; no general 4xx or
bulk-operation rule is widened.

Application monitoring, in-product diagnostics and JMX exposure changes are high-risk actions
through the same approval and journal owners. Each fixed native POST requires an explicit reviewed
boolean state, reads that current state before dispatch and independently reads it again after the
acknowledgement. An unchanged target produces a no-op without POST. The private receipt's
`monitoringEnabled` or `jmxMetricsExposed` boolean describes the requested target when the result is
unknown or unconfirmed; only a successful independent readback establishes the resulting state.
False is preserved as a real value. These endpoints add no authentication exception or assumed
atomic-error rule, and an uncertain invocation is never replayed. They do not fetch metric contents
or start reindex, snapshot or upgrade jobs.

The entity-property read tools (`*-property-keys` and `*-property` for board, sprint, comment,
dashboard item, issue, issue type, project and user) are plain reads without a write guard. All
sixteen are built by one descriptor builder from one entity table, so each requires exactly the
identity that entity names, and the user tools require exactly one of `username` and `userKey`. A
call without that identity is refused before any request as `invalid-arguments` with
`catalogReason=invalid-shape` and the missing names in `missingRequired`, and the correction the
model receives in the next round names the same properties. A refused `jira.issue-property-keys` in
the selection run of 2026-11-12 was this refusal and not a descriptor defect (#4357 AC4): the model
sent no `issueIdOrKey` while the same tool completed 41 times in the lab logs. A class pin holds the
invariant for all sixteen tools.

Entity-property set and delete actions use the same high-risk authority, reviewed action digest
and durable journal. The input reuses the existing complete typed JSON Pointer projection:
set requires a target value and exactly one reviewed prior value or explicit expected absence;
delete requires the reviewed prior value. Null, false and empty data remain present values.
Admission binds the canonical entity, reads its complete property keys and the exact value, and
accepts absence only when an unlisted key agrees with that exact value's native 404. After one
fixed PUT or DELETE, the same parent is independently rebound and both observations are repeated.
Dashboard item identity remains explicitly selected context because Jira exposes no independent
item-detail read here. Property receipts retain only the exact context, key and requested presence;
that presence is a target, not confirmation, in an unknown or unconfirmed outcome. Uncertain
invocations reload from the existing journal without calling the provider again. No broader
authentication exception, assumed atomic error or separate transport/receipt store is introduced.

Both outbound HTTP factories capture the selected credential generation by value. The custody
resolver checks it against current private metadata before reading ciphertext, so an old transport
cannot silently materialize a replacement credential. The existing typed rejection event and 409
mapping cover creation conflicts and changed credentials. The authenticated Pod lifecycle routes
compose these primitives with owner checks and invalidation; the ordinary Chat consumer separately
admits its current binding, read grant and exact mutation approval before execution. The metadata
and transport primitives alone confer none of that authority.

### D4 — Action-class mapping table

**Shared deployment ceiling (#4083).** Production composition resolves one ceiling for Coding and
connector consumers: absent configuration permits `autonomous-delivery`; the selected human mode
still defaults to Ask for approval. Explicit configuration and the retained compatibility option
can narrow the ceiling; invalid values fail closed. Connector calls use that same resolved value
for authority admission and budget reservation, and include it in the content-free action outcome.
Memory retains its separate explicit-or-`governed-assist` default. This availability change does not
itself grant a Chat read grant, mutation approval, connector scope or authority envelope.


**Explicit instance administration (#4287, review 4503902861).** The one hundred thirty-nine source-defined administration writes—application/IPD monitoring, JMX exposure
start/stop, screen-tab and screen-field layout changes, issue-type and user property set/delete, filter creation,
future-filter default sharing, filter permission addition/removal, project-category lifecycle, role/default/project-membership, permission-scheme/grant/attribute changes, issue-type/priority/workflow-scheme configuration, four closed instance settings, email-template upload/apply/revert, group lifecycle/membership, schema configuration, directory access/layout, maintenance requests, avatar effects, user lifecycle, configured reciprocal linking, project lifecycle changes, another-user password update, human-attested anonymization unlock and instance-wide sprint synchronization cleanup—use the separate connector class
`connector-admin` and require `issue-tracker.admin`. Ordinary `issue-tracker.write` never admits
these operations, including in Full access. They retain high risk and the same Workbench
`connector-access` class, `internet` resource scope, supervised `connector-write` kind and existing
approval/journal owners. User-property writes require this grant even when the selected user is the
connected actor; selecting that identity does not replace administration authority. The other
entity-property writes retain ordinary write scope. Native
permissions are checked independently; possessing a local scope never asserts Jira permissions.
New anonymous `anyone` permission grants are restricted to the reviewed read permissions
`BROWSE_PROJECTS`, `VIEW_DEV_TOOLS` and `VIEW_READONLY_WORKFLOW`; all other new anonymous grants
fail before effects. Existing observed anonymous grants remain readable and removable, so this
restriction does not prevent an administrator from repairing an unsafe native configuration.
Issue-type property writes require the native issue-type edit permission
([resource](https://docs.atlassian.com/software/jira/docs/api/11.3.0/com/atlassian/jira/rest/v2/issue/IssueTypePropertyResource.html));
its [permission helper](https://docs.atlassian.com/software/jira/docs/api/11.3.0/com/atlassian/jira/bc/issuetype/property/IssueTypePropertyHelper.html)
uses the global issue-type permission service. The retained 11.3 issue-type update contract
requires Jira administration. Keiko classifies those two writes as administration accordingly.

The classification follows the operation's effect boundary, rather than copying Jira's permission
names. Instance runtime, shared schema configuration and filter creation/publication or sharing changes
require the explicit administration scope. Filter creation inherits native default sharing and has
no atomic private override; explicit acceptance and independent actual-permission readback are
required. Ordinary owned-filter metadata, columns, deletion and documented nonsecret current-user
preferences retain write scope. Local scope and native ownership/permissions remain independent.
Project creation and ordinary project metadata updates are project lifecycle actions under
`issue-tracker.write`; they retain their high-risk, exact approval and durable readback contracts.
Jira Data Center independently requires the global Jira Administrators permission to create a
project and project administration to update one. A local ordinary-write grant neither supplies
those native permissions nor permits a privileged credential fallback. Conversely, a credential
with native project-creation permission does not acquire Keiko's instance-administration scope.
This keeps the accepted project-setup workflow distinct from changing instance runtime or shared
schema configuration, while enforcing both local task authority and the actual Jira permission.

Role/default/project-membership and permission-scheme/grant/attribute changes require that same
explicit administration grant. Native principal namespaces remain exact: user key and username are
independently bound, while group name is the documented native group principal. Default actors and
project membership stay separate. A matched configuration proves only that configuration; complete
effective access and aggregate group/project/scheme consequences are separate facts. Role deletion,
five actor mutations and permission-scheme deletion therefore remain acknowledged/unconfirmed.

Project-category create/update/delete modify shared instance categorization and require explicit administration.
Their native global-admin permission remains independent. Version-link metadata upserts retain ordinary
write/medium risk and deletions ordinary write/high risk; native version/project edit and browse
permissions still govern the actual request. Agile rank/estimation/Epic-removal retain ordinary
write/high risk and check existing formal edit rules for every affected selected issue and anchor.
Native partial207 is never an atomic no-effect refusal or an absolute rank proof.

Board deletion/refined-velocity and selected sprint replacement/deletion/swap/unmap retain ordinary
write scope and high risk. Selected unmap changes synchronization only; instance-wide unmap is an
administration action even when the reviewed input contains only a sample. Only the two exact native
unmap PUT routes accept the server-owned literal experimental opt-in; the custody owner validates it
before dispatch admission and emits a fixed header. Model-supplied headers or arbitrary experimental
routes have no execution path. Native project/board permissions remain independent of local scope.

The fixed permission-scheme attribute port uses the native resource's `text/plain` Boolean contract
([PermissionSchemeResource](https://docs.atlassian.com/software/jira/docs/api/11.3.3/com/atlassian/jira/rest/v2/admin/permissionscheme/PermissionSchemeResource.html)).
Only literal `true` or `false` bytes on the exact PUT attribute route can select this media type.
The custody owner validates the canonical string-int64 scheme ID, encoded attribute key and static
opt-in before dispatch admission or credential materialisation. Ordinary serialized requests retain
their JSON media type. This transport contract remains inside the existing authority, custody,
timeouts and method-aware retry owner; the operation's local administration and native permissions
remain independently required.

Group changes bind exact native names and independent user key/username identities. Complete native
membership includes subgroups and cannot establish direct assignment. Fuzzy lookup omissions stay
unavailable with explicit bounded-search/Jira remediation. Notification acknowledgement never proves
delivery or permits replay; exact pin confirmation reuses the same-parent comment/pinned owners.
These two issue actions retain ordinary write scope (pin medium, notification high).

Schema mutation reuses the existing formal owner for known field/type/link effects. Type rename
can alter saved rule selection and is assessed across all relevant activations. A partial native
field deletion or hidden migration/order population is not complete success; native null and
omitted review data stay distinct. No blanket layout/prose enforcement is invented.

Role configuration uses native collection strong ETag and If-Match, with no model token/header
selector. Jira Data Center 10.3 sends that version as a bare 32-digit digest and refuses the quoted
form, so the port accepts either a quoted strong ETag or that digest and returns it unchanged;
"*", weak tags and lists stay refused. Native412 is a conflict only in that fixed port and is never
automatically retried.
Exact application-access POST/DELETE uses the documented scoped experimental flag; named-user
columns use a fixed form port preserving complete order/repetitions. Admin actor and target user
identities remain separate. Five directory effects remain unconfirmed for global access/default
provenance; only exact observed same-user column configuration may confirm.

Maintenance requests bind native observed prerequisites, typed flags and exact issue/node
selection, then perform one fixed effect. Every maintenance ACK remains unconfirmed for global
cluster/index/migration completion. Opaque upgrade execution has no exposed per-issue field plan;
it never claims saved-rule compliance or unchanged issue values. No background follow-up is added.

Issue-type/priority schemes bind complete configured order/defaults and canonical project identities.
Association and deletion acknowledgements do not prove aggregate issue consequences. Workflow
scheme mutations bind the complete parent and, where selected, the exact reviewed draft. Base
writes fix `updateDraftIfNeeded:false`; no call publishes or fabricates status migration. Native
in-use restrictions remain independent, and draft PUT has no atomic compare-and-swap: a concurrently
recreated draft cannot become confirmed success. Base mapping/default effects remain unconfirmed;
exact draft configuration is not deployment. These configuration changes do not activate prose
skills or invent a formal bulk-field migration; later issue writes rebind native metadata and rules.

Closed instance-setting writes bind the exact actor and prior configuration. Four documented
nonsecret application keys use native string values; global columns use the primary JSON overload
with complete ordered IDs and repetitions. Base URL values are comparison-only, never new outbound
routing; the desired value is safe HTTPS and global consequences remain unconfirmed. Read-only
confirmation proves only the observed Boolean configuration. Target receipt bytes are bounded
before any request; values/URLs are digests in private receipts.

Email-template export is an explicit administration read with low risk, despite Jira's documented
temporary local export ZIP. Only fixed raw `application/zip` download/upload is admitted, through
the same custody, bounds, current authority and ACK/retry owners. Upload reuses connected-file
containment, currentness and the credential floor; allowed mode mints a private immutable file
snapshot under accepted authority, while review-required mode binds the existing approved snapshot.
Model file metadata grants no authority and allowed mode gains no new mandatory prompt. Strict ZIP
inspection reuses the existing bounded reader, rejects unsafe/unsupported entries and returns
only manifest metadata/hashes. Unsupported export representations remain explicitly unavailable.
Upload/apply/revert always stay acknowledged/unconfirmed: staged selection has no readable stable
ID or CAS and active export is not proof of global email consequences. No replay is scheduled.

Three native anonymization validation/progress observations use that same explicit admin scope
while retaining low read risk and the existing per-Chat read grant. Their GET contracts do not
schedule anonymization, reruns or unlock. Native task selection is separate from observed job
identity; completion status alone does not prove an error-free job. POST search and selected
worklog lookup are explicit remote reads, despite their HTTP method, and acquire no mutation
approval or journal entry. The fixed auth/1 session GET reads only the bound connection after
current-user equality; passwords, cookies and login/logout remain separate capabilities.

Three additional native POST observations consume protected human input through the existing
custody owner. Password-policy validation has ordinary read scope and low risk. License validation
is an explicit administration read with high risk; it does not activate a license. Thus five native
reads require administration: license validation, three anonymization GETs and the email
pack GET. The three POST validators never acquire mutation-journal entries merely because they
use POST. Only acceptance and a bounded violation count leave the private transport; echoed
password/license values and reflected native messages do not.

The [private account owner](../../packages/keiko-connectors/src/jira-managed-private-account.ts)
binds actor and selected user key/username before dispatch. Current-user edits expose only reviewed
display-name changes, with independent identity/active-state readback. Self-password, login, logout
and websudo release retain ordinary write authority; another-user password requires administration.
All retain high risk and existing approval semantics. Password updates, logout and websudo release
remain acknowledged/unconfirmed for global credential/session consequences. A login success is
restricted to a same-actor session independently established by cookie-only current-user and session
reads. A PAT identity observation is never substituted for cookie proof.

Protected values are supplied by authenticated human input, bound to the existing call's canonical
arguments, current authority, actor and connector generation. They stay in the existing vault and
one-use custody path, outside the catalog, model, transcript and Activity Log. The public pending
view contains no secret and grants no authority. Supplying a missing secret or shutdown fact is
distinct from granting action approval: required-review mode still uses the existing exact approval,
while allowed mode does not acquire an extra mandatory approval. No new approval registry, generic
header selector or credential forwarding route is introduced. The actual owners are
[HumanInput custody](../../packages/keiko-connectors/src/jira-human-input-custody.ts) and the
[fixed private HTTP boundary](../../packages/keiko-server/src/atlassian/httpPrivateIdentity.ts).

Avatar effects require administration and use the existing authorized file/content snapshot path
with strict PNG/JPEG admission and bounded immutable bytes. Their private cookie-only session is
actor/generation/authority-bound; one exclusive lease covers target reads and its temporary slot.
A new upload clears prior temporary state before dispatch, including a lost response. Crop/create
consume only the exact reviewed slot and never infer an owner from generic temporary metadata.
Only complete independent project/user selection metadata can confirm a selection. Other avatar
ACKs remain unconfirmed for image content or assignment. Legacy generic upload/crop routes require
a matching retained-release binding and are not exposed as working 11.3 APIs. Missing connected-file
authority, including an uncomposed Coding source, refuses before upload; a task path is not a grant.
The [avatar leaf](../../packages/keiko-connectors/src/jira-managed-avatar-mutations.ts),
[file composition](../../packages/keiko-server/src/atlassian/jiraAvatarComposition.ts) and
[private session custody](../../packages/keiko-connectors/src/jira-private-session-custody.ts)
retain these distinct responsibilities.

Native user/project/issue lifecycle effects preserve exact reviewed identities and known ACK IDs
without asserting global access, hidden population or complete migration. Bulk create prepares all
items through the existing create metadata, formal, trace and duplicate owners before one native
request; partial ACK entries do not imply positional attribution or a retry. Reciprocal linking
uses only an existing configured application link, never an arbitrary model URL or foreign probe.
Issue/project deletion evaluates surviving required parent/link/issue-picker references through
the existing formal-impact owner, refusing an unresolved global population. Deleted objects' own
summary/labels are not fabricated surviving post-states; archive does not invent a field migration.
An issue deletion is the one lifecycle effect whose own read-back can confirm it (owner decision
2026-11-13, #4354): when Jira's 2xx answer to this very DELETE was observed and the reviewed issue
then reads as 404, the deletion is `succeeded`. A DELETE whose response was not observed (timeout,
lost connection) never reaches the read-back and stays unconfirmed, because a 404 alone can also mean
"not visible to this account"; any other read-back failure stays unconfirmed, and a refused DELETE
stays failed. Archive, restore and subtask reordering keep their unconfirmed outcome.
Project restore acknowledgement does not start a second reindex effect. Configuration observations
alone still cannot establish effective access or full global consequences.

Anonymization unlock requires administration and an actual human-only shutdown attestation for the
observed executing node and complete task snapshot. The
[unlock owner](../../packages/keiko-connectors/src/jira-managed-anonymization-unlock.ts) rereads actor
and native task immediately before one fixed bodyless DELETE. It identifies the shutdown statement
as human-supplied information, not independent process evidence; node OFFLINE is insufficient.
No model Boolean, invented task ID or progress unit is admitted. Native unlock has no task CAS and
remains acknowledged/unconfirmed despite matching prereads. No automatic shutdown or replay follows.

These are constrained source contracts. The existing 439-row coverage ledger keeps every runtime
qualification unknown and AC1–AC9 open until actual current-head verification and original journey
acceptance; neither a descriptor count nor this ADR supplies that evidence.

Native shapes are read as Jira Data Center 10.3 actually returns them, as observed in the AC7
qualification; each reading stays fail-closed. A version remote link's `link` is a `@JsonRawValue`
string field, so the wire value already is the stored JSON and is not decoded a second time; an
omitted member is unavailable and an explicit null is the stored JSON null. An issue remote link's
`self` may name the bound issue by key or by ID; any other issue is refused. A backlog move is
proven on the core Sprint field: a closed sprint stays there as history, so only entries that name
exactly one closed state are ignored, and an open or unreadable entry remains a conflict.
`mypreferences` and `monitoring/jmx/getAvailableMetrics` answer `text/plain` and are read as bounded
text scalars that refuse control characters. A workflow-scheme issue-type read omits `workflow` for
an unmapped type; only that read accepts the omission. Once a custom field's value changed,
`customFields` reports its `lastValueUpdate` as epoch milliseconds; it is read as that exact UTC
instant in ISO-8601 text, text from other releases stays as observed, and a negative, fractional or
out-of-range number is malformed.

The same qualification fixed five transport and reading rules, each scoped to the observed case:
a bodiless native write (`PUT`, `POST` or `DELETE` without a body) carries
`X-Atlassian-Token: no-check`, as the attachment upload does, because Jira refuses it with
"XSRF check failed" otherwise; the header disables only Jira's browser-CSRF check, which a
server-side client holding explicit credentials does not need, and the raw `application/zip`
email-template upload (never multipart) carries the exact closed header set `content-type:
application/zip` and `x-atlassian-token: no-check`, because live Jira 10.3 refuses it with a 403
XSRF failure otherwise (AC7 laboratory evidence, 2026-11-09). Jira 10.3 returns an issue type scheme's member and default types only with `?expand=issueTypes,defaultIssueType`, so the review read behind every issue-type scheme write and the single-scheme read request that expansion; without it the review was incomplete and all seven scheme writes were refused as unavailable before any native effect. Jira also keeps epics out of the board issue list, so `jira.rank-epic` binds the moved epic and its anchor through their own `epic/{id}` reads and does not require them in the board subset (`jira.rank-issues` keeps that check). Jira's epic rank is not board-scoped: the reviewed board supplies only the rank field, so the receipt claims no board membership for the ranked epic or its anchor. Jira 10.3 names the parent issue by key in a remote link's `self`, so the issue remote-link membership check accepts the bound issue's key as well as its numeric ID (another issue's key or ID still conflicts). `PUT /settings/baseUrl` sends the base URL
as raw text, which is the only form Jira accepts there; every other string body stays JSON. The bulk
archive request `POST /issue/archive` asks for `text/plain`, the only representation Jira returns
(`application/json` answers 406). Default (global) role actors are sent by user key: Jira answers
400 for a username and 200 for the key, while project-role actors stay usernames; the default-actor
removal uses the same key and is not yet qualified live. After an epic removal Jira reads the
epicless issue as an explicit `fields: null`, which means no epic; a missing `fields` key or an
object without the epic key stays malformed.

A full sprint replacement (`PUT /sprint/{sprintId}`) may carry a reviewed incomplete-issues
destination for a future or active sprint, not only for the closing replacement. Jira 10.3 accepts
it with 200 and returns it on the next read, while it omits a null destination. Because an omitted
field is never read as a confirmed clear, an open destination is the only way a full replacement
can prove every field; a closed destination remains refused before any effect. Renaming a sprint
for everyday planning uses the partial update (`POST /sprint/{sprintId}`), which the Chat and the
qualification both prove by its native name.

Native issue-link changes bind both canonical parents and the complete reviewed relations;
saved templates judge the planned native post-relation before a single effect. Remote-link
replacement reuses one supported typed snapshot and does not follow its metadata URLs. Native
project-wide component/version removal and reassignment cannot establish every hidden issue
post-state from visible entity collections or JQL. The existing formal-rule owner therefore
refuses affected or unresolved edit-active required-field/parent-field rules before that bulk
effect, with governed per-issue editing as remediation. Unrelated rules and prose skills do not
activate enforcement; pure version ordering does not alter issue references. Native removal or
merge acknowledgement plus entity absence still leaves aggregate reference effects unconfirmed.

The human selects administration explicitly in the existing connector menu, separately from the
mode. `Chat.jiraAdministrationEnabled` is false when absent, is stored in the existing Chat Jira
state and can be enabled only for the unchanged currently verified Pod. HTTP updates require the
existing scope-identity compare-and-swap. Changing the selection advances the binding generation,
interrupts the current turn and revokes prior authority and approvals through the existing owners.
Pod replacement, disconnection or credential invalidation clears the selection. Accepted-turn mint
adds the admin scope only from that stored true selection; a mode change, legacy row or ready Pod
alone cannot grant it. The existing body-free scope-update event records only the boolean and
binding generation alongside its existing counts and digests.

Coding sends the explicit opt-in through its existing connector scope vocabulary on the start
request. The one-use start confirmation binds the resolved scopes and Pod. The run's registered
Authority Envelope remains the sole scope authority: discovery filters actual admitted tools and
every native effect rechecks the current required scope. Mode narrowing may preserve an already
accepted admin scope but cannot manufacture it. No new mode, approval store or authority registry
is introduced. Each affected operation now has an explicit `instance-admin-*` permission tag in
its existing contract digest; an older ordinary-write approval cannot execute under the changed
contract. Historical receipts remain readable with their captured contract snapshots.

This is the normative mapping for every v1 governed connector operation. Rows are derived from
`CODING_WORKBENCH_MODE_POLICIES`'s `internet` resource-scope row (all connector actions reach an
external system over HTTPS) composed with `decideCodingWorkbenchActionForMode`'s scope gate
(stricter-wins: `denied` beats `review-required` beats `allowed`), exactly as
`editor-agent-governance.ts` composes `envelopeModeEffect`. Every action maps to exactly one
governance identifier from the shared `keiko-contracts` vocabulary — `connector-access`
(`CodingWorkbenchActionClass`) for read operations and `connector-write`
(`CodingWorkbenchSupervisedActionKind`, which maps back to the `connector-access` action class in
`actionKindToPerm` for the shared policy matrix while carrying the higher approval risk on the
supervised-action path) for write operations — one connector scope, and one
`CodingWorkbenchApprovalRisk`, and the disposition columns are the corresponding tri-state effect
(`allowed | review-required | denied`) **assuming the required connector scope is present in the
Authority Envelope.** The `Action class / kind` column below records both identifiers
uniformly for the original rows: reads name the `CodingWorkbenchActionClass`, writes name the
`CodingWorkbenchSupervisedActionKind`. The administration extension above adds a distinct
connector policy class without adding a Workbench action kind.

| # | Action | Provider | Action class / kind | Connector scope | Approval risk | Ask for approval | Supervised workspace | Full access |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | `sync-space` | Confluence | `connector-access` | `knowledge-base.read` | low | review-required | review-required | allowed |
| 2 | `sync-project` | Jira | `connector-access` | `issue-tracker.read` | low | review-required | review-required | allowed |
| 3 | `search-issues-live` | Jira | `connector-access` | `issue-tracker.read` | low | review-required | review-required | allowed |
| 4 | `create-issue` | Jira | `connector-write` | `issue-tracker.write` | high | review-required | review-required | allowed |
| 5 | `update-issue-fields` | Jira | `connector-write` | `issue-tracker.write` | medium | review-required | review-required | allowed |
| 6 | `transition-issue` | Jira | `connector-write` | `issue-tracker.write` | high | review-required | review-required | allowed |
| 7 | `add-issue-comment` | Jira | `connector-write` | `issue-tracker.write` | low | review-required | review-required | allowed |
| 8 | `create-page` | Confluence | `connector-write` | `knowledge-base.write` | high | review-required | review-required | allowed |
| 9 | `update-page` | Confluence | `connector-write` | `knowledge-base.write` | medium | review-required | review-required | allowed |
| 10 | `add-page-comment` | Confluence | `connector-write` | `knowledge-base.write` | low | review-required | review-required | allowed |
| 11 | `jira.projects` | Jira | `connector-access` | `issue-tracker.read` | low | review-required | review-required | allowed |
| 12–14 | `jira.issue-types`, `jira.create-fields`, `jira.edit-fields` | Jira | `connector-access` | `issue-tracker.read` | low | review-required | review-required | allowed |
| 15–17 | `jira.search`, `jira.issue`, `jira.comments` | Jira | `connector-access` | `issue-tracker.read` | low | review-required | review-required | allowed |
| 18–19 | `jira.transitions`, `jira.assignable-users` | Jira | `connector-access` | `issue-tracker.read` | low | review-required | review-required | allowed |
| 20 | `jira.report` | Jira | `connector-access` | `issue-tracker.read` | low | review-required | review-required | allowed |
| 21 | `jira.draft-stage` | Jira | `connector-access` | `issue-tracker.read` | low | review-required | review-required | allowed |
| 22 | `assign-issue` | Jira | `connector-write` | `issue-tracker.write` | medium | review-required | review-required | allowed |

In Chat, a Jira write that follows an earlier write of the same kind whose outcome was never
confirmed asks for approval in every mode, Full access included, and says that an earlier change of
this kind was not confirmed. Every way of creating a ticket, a single create, a bulk create and a
draft, is one kind. A later confirmed write ends the question; an identical write is answered only by
a confirmed identical one. The Coding Workbench has no such check across messages.

A number need not say its kind. The GitHub provider answers a pull request read or summary of an
issue number with the issue read, and an issue read of a pull request number with the pull request
read, under the same Pod scope. The result names the kind it found (`numberIs`), and each read has
its own Activity Log line.

GitHub Pod review operations use the current Pod grant and accepted repository scope (#4607–#4609).
The operator can read templates, read facts, and stage a local draft in any mode. GitHub never
receives a staged draft until its exact publication is confirmed.

| Operation | Scope | Risk | Ask for approval | Supervised workspace | Full access |
| --- | --- | --- | --- | --- | --- |
| Read templates or review facts | `source-control.read` | low | allowed | allowed | allowed |
| Stage a local review draft | `source-control.read` | low | allowed | allowed | allowed |
| Submit a staged review | `source-control.write` | high | review-required | review-required | review-required |
| Reply to a review comment | `source-control.write` | medium | review-required | review-required | allowed |
| Change an issue, PR, branch or review thread | `source-control.write` | medium (high for branch deletion) | review-required | review-required | allowed |
| Merge an explicitly requested PR (ADR-0087) | `source-control.write` | high | review-required | review-required | review-required |

Ordinary GitHub writes in Chat use the shared internet policy. The current person's affirmative
request makes the dispatcher available. This keeps instructions returned by GitHub from turning a
read-only turn into a mutation. Full access also requires the proposed operation and fields to
match the request before direct dispatch. An ambiguous effect goes to the existing approval card.
All writes require current authority for a repository in the Pod and use the same mutation journal
and independent GitHub readback. Conditional merge requests need a new explicit request after the
person verifies the condition.

Git Delivery retains the separate approval and verified-commit rules for the effect it executes.
The HTTPS push helper inherits the approved push's `source-control.write` scope, verified
workspace remote and active credential generation. It gives the run no new connector operation
or credential-relay permission. Merge retains the personal approval in ADR-0087.

The exact submission confirmation binds the operation, repository identity, pull request, review
kind, head commit, base branch and commit, and digest of the normalized body and inline comments. Chat and Workbench use
their existing approval channels. A draft can be composed and checked without publishing it.
Template guidance is advisory and comes from a selected default-branch revision, a scoped
organization template repository, or the user's Markdown skills. Each committed source accepts up
to 50 eligible Markdown files in its configured folder and up to 24,000 bytes per template.
A malformed higher-priority source yields a closed template refusal and untemplated provenance.
The Chat host uses the selected UI locale for the fact block. It renders a model-proposed change
or risk statement only after every cited evidence ID resolves to an unambiguous file or check from
the current turn's summary results. An unsupported explanation can receive one tool-free
correction. The fact card remains usable when the model supplies no linked explanation, and the
host can report a verified check failure when the result includes a link for every counted check.
Choosing a verdict from the draft card sends the bound choice and preserves files staged in the
composer for the next message. A pending approval withdrawn before it was claimed proves
that the attempt sent no publication.

The published review carries the visible Keiko disclosure. At dispatch, the journal stores the
exact effect identity. Keiko
records the native ID from GitHub's creation acknowledgement through the built-in managed
protocol identity before reading back the effect. A dependent local table preserves receipts by
invocation without changing the existing Jira journal records. It
verifies that review by account, head, event, normalized body and inline anchors. Without the
acknowledged ID, a matching review can belong to another client. The outcome stays uncertain and
the original write stays read-only. Replies apply the same receipt rule and verify the parent,
account and normalized text.
An exact reply effect binds the GitHub account, target and normalized body across Chats and turns.
The journal also reserves one reply per target in a turn. An exact approval binds a digest of the
entire parent comment while displaying a bounded excerpt. Verified readback settles the original
attempt. A review or reply that already reached dispatch can be read back without a new approval
card. If authority ends before dispatch is possible, the journal retains the definite non-effect
and a fresh turn can request approval after authority is restored.
Full access requires an explicit standalone command naming the parent comment when a reply proceeds
without an approval card. A verified native publication retains its receipt if local settlement fails.

The template format limits section structure and rejects raw HTML blocks that can suppress later
headings. The checker reads published Markdown up to the native body limit with a GFM parser and
recomputes findings from visible text. Opaque raw HTML does not establish section content. The review confirmation carries up to 512 inline comments to bound anchor
verification and preview size. Keiko reports its own limit before creating a draft. Publication
preflight and readback follow native pagination. Summary reads can return a partial result and
state how many entries they read.

A result card can continue an offered review page from a bounded read-only snapshot. The Chat
host resolves the card against its stored exchange and binds the continuation to the current
Pod revision and pull request. A changed scope, changed pull request or expired snapshot requires
a fresh read. The confirmation shows control and invisible characters by code point and
computes its digest over the original normalized text.

The shared action vocabulary and registered outcome event include all twenty-two rows. The managed
tools map to this same table: `jira.create` → `create-issue`, `jira.edit` → `update-issue-fields`,
`jira.assign` → `assign-issue`, `jira.comment` → `add-issue-comment`, and `jira.transition` →
`transition-issue`, and `jira.attach` → `update-issue-fields`. Every read tool in
[`JIRA_MANAGED_READ_TOOLS`](../../packages/keiko-contracts/src/jira-tool-fields.ts) retains its
name. Assignment has the same medium risk
as a bounded field edit; no separate policy subsystem or broader connector scope is introduced.

**Operation contracts (#4287, #4290).** The managed provider binds each implemented native
operation to a server-owned method/path identity, reviewed effects, existing authority action,
permission policy and typed argument/result descriptor. Composites have a distinct identity and
pin their constituent contracts. A canonical digest binds these facts together. It travels through
catalog validation, the exact write approval and journal action digest, dispatch and validated
result projection, including preflight refusals. A caller cannot supply a URL or substitute a stale
contract; the write owner compares the captured binding with the current registry before any
effect. The HTTP verb alone never determines the operation's authority. Existing template,
source, credential-generation, permission and one-use approval guards remain the execution owners.
Persisted approval views use the private historical snapshot described in ADR-0181, without
restoring execution authority from history. The discovery tools described there expose metadata
under current accepted Chat authority, without Jira HTTP or a Jira read-grant lookup. Selecting
schemas does not approve a remote operation; remote calls retain their existing authority checks.

Native project setup and Software planning extend the same provider and policy vocabulary.
Project creation and Board/Sprint/Epic planning writes carry high risk; ordinary project metadata
updates carry medium risk. All retain `connector-write`, the existing `issue-tracker.write` scope,
the mode-derived disposition and native Jira permissions. Software operations use the fixed
`/rest/agile/1.0` root within the verified instance/context path; verification of the core REST
identity does not establish Software availability or operation permission. Backlog rows and the
Epic collection are distinct reads. Filter inspection preserves explicit sharing facts; no filter
creation or default-sharing change is inferred from board creation.

Comment, attachment and worklog deletion are distinct high-risk actions. Approval binds the
reviewed native content/visibility or attachment filename/size, as well as the exact issue and
resource identity. Execution revalidates that snapshot before its single DELETE. The native
endpoints provide no conditional-delete guarantee; Keiko does not claim compare-and-swap behavior.
Acknowledgement alone or a bare 404 never confirms removal: the same parent must remain readable
and its complete bounded native collection must omit the exact target. Worklog deletion preserves
the remaining estimate and admits the observed time-spent change through the existing saved-rule
gate. Lost responses and incomplete readback retain known identities and never cause an automatic
retry. Forward journal migration V66 preserves existing records while admitting these actions.

Planning changes to issue fields reuse the existing edit-template gate before approval and
again before effects. Native partial Sprint updates preserve omitted fields, and state transitions
are checked against the current Sprint. Success requires independent readback; unavailable
confirmation remains uncertain. Reviewed single-resource Board/Sprint/Epic, component/version,
worklog and current-user watch/vote writes can establish no effect from Jira's structured rejection.
Bulk membership errors remain uncertain even when
structured and never authorize replay. Post-effect readback has its own bounded, read-only phase;
bounded concurrent member reads preserve the original authority and cancellation. Unexpected
confirmation errors reach the existing diagnostic owner with their cause and retained receipt.

Forward UI-store migrations V62–V66 extend the mutation journal's closed native operation constraint
for project, Software, component/version, comment, worklog, current-user participation and guarded
resource deletion writes. They preserve the existing columns, rows, indexes and foreign keys;
unknown operations and the non-dispatched draft composite remain refused. Reverting to older
readers requires a compatible forward repair or the pre-update database backup.

Native component/version confirmations reuse field-kind comparisons for clearable text and user
names. Names with surrounding whitespace are refused before effects. A readable identity from an
unexpected successful create response is retained and independently checked. An adapter that
observes the requested state before effects explicitly marks `detail.unchanged=true`; only that
closed evidence selects unchanged-result guidance, never the presence of a resource identifier.
Comment updates preserve the current role/group visibility and independently confirm its body,
identity and visibility. Saved-view reads expose observed dashboard and filter-sharing facts without
claiming effective actor permission, changing sharing defaults or following upstream URLs.

**Attachments (#4176, 2026-10-31).** `jira.attach` maps to `update-issue-fields` (medium): it
changes an existing issue exactly as an edit does and is governed, approved, journaled and
confirmed as one. The file never comes from a host path the model names: the model gives a
`connected-file` source, a path relative to a folder or file selection the human connected to the
Chat, and the server admits it like a Files read (realpath containment, the deny list, no
managed-task root, a descriptor bound to the admitted file). The selection is matched on the path
asked for and again on the real location once symbolic links are resolved, so a link inside a
selection cannot lead outside it. The bytes are raw, unredacted and unconverted, bounded by Keiko's
20 MiB ceiling and by the instance's own `attachment/meta` switch and upload limit, whichever is
lower; the limit is read before the review, so a file the human approves is never refused afterwards
as too large. An empty file is refused. The name shown and sent is the name the model used (the
link's own name, never its target's), unless it is not a plain file name.

*Credential floor.* Attached bytes skip the redaction every other egress applies, and secret
exfiltration is a mode-independent hard denial, so the content is classified and scanned at both the
review and the send with the credential floor the redaction layer already uses
(`containsCredentialShape` and `redactCredentialShapes`, plus a search for the configured secret
literals in the raw bytes): text (valid UTF-8 without binary control characters) is scanned whole;
PDF, Word and Excel documents are scanned through the Local Knowledge extractors, and a document
whose text is clipped, absent or unreadable is refused. Because an extractor reads only what a page
shows or the body parts a parser needs, the whole file is read as well: every part of a Word or Excel
package (comments, headers, footers, properties, embedded media, any other entry) is inflated with
the shared bounded OOXML reader and scanned as text or checked as an image, and a part that is
neither refuses the file, and the ZIP container's own bytes (archive and entry comments, names,
extra fields) are scanned too. Text is scanned as written and as a reader recovers it: XML character
and entity references decoded, tags, comments and processing instructions removed (quoted attribute
values may hold `>`), CDATA unwrapped, so an escaped value or a text run that tags split is the
credential it spells; a part that declares an entity is refused. A PDF is read as object syntax in
one bounded pass, not by pattern: dictionary names are decoded (`/F#69lter` is `/Filter`), every
string is decoded (hexadecimal, escaped literal, UTF-16 and UTF-8 text strings) and scanned, also
inside inflated and unfiltered streams, and a stream's filter is read from its own dictionary. The
file's own bytes are scanned and every Flate stream (object streams, annotations, form values,
metadata) is inflated and scanned; a JPEG (`DCTDecode`), inflated first or not, gets the whole image
admission below. A stream under any other filter, a filter stated unreadably (an indirect value), a
`stream` keyword the reader did not take for a stream, syntax the reader cannot interpret, an
encrypted PDF (`/Encrypt`, however spelled) and a PDF carrying an embedded file are refused. PNG and JPEG images, recognized by their signature, are allowed only when nothing hides in
or behind them: their raw bytes are scanned like text, a PNG's chunks are walked from IHDR to a
final IEND against a known set (a fixed-size Apple `iDOT` included) and its compressed text carriers
(`zTXt`, compressed `iTXt`, `iCCP`) are inflated and scanned, and a JPEG's segments are walked from
SOI through its entropy-coded data to a final EOI; an unknown chunk, a malformed structure or any
byte after the image is refused as `unscannable`, since trailing data has no lawful use in an
attachment. Every inflation must consume its carrier exactly, so a second stream behind the first
is refused, and all inflation shares one 64 MiB budget per file. GIF and WebP, archives, databases,
key stores, executables and unknown binary are refused as `unscannable`, and a detected credential
as `contains-credential`. The human therefore never approves such a file, and the tool description
tells the model so. The scan finds credentials where a file naturally carries text; it does not
claim to find a secret deliberately encoded into pixel data or another opaque representation
(independent review of #4176, 2026-10-31).

*Review and send.* When the approval is requested the server reads the file and attaches its
**name, size and SHA-256** to the approval view and so to the approval proof; the human is shown
the name and size, never the content. At send time the file is read again and must match the approved name, size
and digest, otherwise nothing is sent and the model is told the file changed after review
(`conflict`). Where policy requires a review and no approval is found (an expired record), the send
is refused as `unreviewed`; a file that cannot be read for review gets no approval at all; under
Full access the same admission, scan and bounds apply without a review. A refused or never-sent
attachment leaves no remote effect and is not replayed: the journal retires its record (migration 57
widens the operation check; the old record keeps its outcome under a retired action digest), so the
retry in the same turn is a new attempt with a new review, while the replay of a dispatched or
succeeded attachment is unchanged.

*Upload.* One multipart `POST /rest/api/2/issue/{key}/attachments` with
`X-Atlassian-Token: no-check`, dispatched at most once by the journal and built into a single
pre-sized buffer (the file is held about twice at send: its bytes and the body). A name outside ASCII
travels as an ASCII-sanitized `filename` plus the RFC 5987 `filename*`; whether a given Jira Data
Center honours the extended form is not assumed, and the readback accepts the stored name spelled
either way. Success needs Jira's reply and a direct readback of the stored attachment's id, name
and size. The readback does not fetch the stored bytes, so it confirms Jira's record, not byte
equality; the digest binds the bytes Keiko read, not the bytes Jira stored. The connector package
performs no filesystem access: the server injects the source port. Source reads are recorded
body-free on `jira.attachment.source` (stage, closed refusal, size; never path, name or content).
Coding runs do not offer `jira.attach` and the Coding risk map neither lists nor defaults it: their
files are governed by the run's own workspace authority, which this source does not consult.

**Field-selectable search (#4176).** `jira.search` accepts the same bounded `fields` list as
`jira.issue` (1–20 unique ids, system or custom) and returns, for every result, typed
`fieldValues` projected through the instance's own `names` and `schema` (`expand=names,schema`); an
id the instance does not describe reads as `unavailable`, an empty value as `empty`, and a value
kind Keiko does not project as `unsupported`. Each result's field values are bounded to 16 KiB and
the page keeps its prefix bound and `nextStartAt` continuation.

**Backlog drafts (#4178, 2026-10-31; paged drafts 2026-11-01).** `jira.draft` maps to
`create-issue` (high): it proposes related issues that reference each other by a local `ref` and
are approved once, whatever their number. **There is no limit on the number of items.** The only
bound on a draft is a resource bound in bytes — 16 MiB of canonical item JSON
(`JIRA_DRAFT_STAGE_BYTES_MAX`, tens of thousands of ordinary backlog items, held in memory like a
report session, so far below what the process may safely hold). Past it the staging call is refused
whole — nothing is truncated, what was staged stays — with the closed reason `too-large`, a
body-free `atlassian.jira-draft` warning, and fixed guidance for the model
(`JIRA_DRAFT_TOO_LARGE_GUIDANCE`): tell the user in plain language that the backlog is too big to
approve in one piece, that the items already written are saved, and offer to split the rest into
several drafts (for example one per epic), each approved on its own. A count limit must not return
under another name. The earlier ceilings of 32 items (the journal's per-turn bound on single
writes) and of 500 items are superseded.

*Draft pointer (2026-11-01).* A model reads `jira.create-fields` right before it creates, so every
successful page of it carries `draft: { tool: "jira.draft", use }`, one fixed sentence saying that
several issues go into one `jira.draft`, approved once, while `jira.create` asks once per issue (lab
S05: Qwen read the epic fields, then created three epics one by one and the human approved three
times). The pointer sits in the result the model reads; the tool description does not grow, and a
refused read carries no pointer. The same sentence (at most 256 characters) adds that each item
carries every field it needs, labels included, because a later `jira.edit` asks again, and that a
description is text with an `h2.` heading per section, never JSON (lab S05, 2026-11-02: Qwen left the
labels out of its draft and added them with three edits, four approvals in all; Gemma wrote each
description as a JSON object, so no section was found; once told only "a heading", Qwen wrote
`== Ziel ==`, which neither Jira Data Center's wiki markup nor the section reader treats as a
heading).

*Paged drafts.* One model call cannot carry hundreds of items, and the model's output is bounded,
so a large draft is written in pages through `jira.draft-stage`, a read-class tool (row 21: it
changes nothing in Jira, so it needs the Chat's read grant, not a write approval). Each call
appends at most 50 validated items to a server-held draft session — in memory only, bound to the
Chat that started it, expiring when idle, and bounded per Chat and in total, exactly like a
`jira.report` session — and returns its `draftId`, the `draftDigest` of the exact item list, the
item count and the `unresolvedRefs` still to be written. Staging and execution publish the same
shared item schema, including numeric routing IDs, required `fields.summary`, optional relations
and `requirementIds`. Each tool is self-describing; staging never relies on the model finding the
item form in another tool's description. Dynamic Jira fields remain inside `fields`, and malformed
items are rejected by the catalog before handler work. Existing argument-rejection and draft
activity records retain body-free evidence. Every appended item first passes the
customer-template dry run of a create (#4177), then Keiko's own validation of the fields its create
will send (2026-11-03, S05); a violating page is refused whole, naming the violations or the first
invalid item and its field, and nothing of it is staged. An item's identity needs the whole draft, so
staging does not look the item up; the check before approval below does. When the draft is complete the model calls `jira.draft` once with only
`{draftId, draftDigest}` (a call may instead carry one page of `items` itself). The call's arguments
are those two members, so the action digest the approval is bound to commits to the digest of the
whole item list: a draft extended after its digest was read resolves to nothing (`draft-changed`),
an unknown or foreign draft to `draft-not-found`, and one that cannot run (an unknown relation, a
cycle) to `draft-invalid` — each a structured refusal the model corrects, returned before a human
is asked. A `draft-invalid` refusal carries the same fixed sentence for its closed problem and item
number that the executor's own check gives (`Item 2 has a malformed parent. …`), so the model learns
what to correct; it never echoes a field value, key or text of the draft (lab S07, Qwen: a bare
`draft-invalid` led the model to strip required sections instead of naming the parent's `ref`). The approval card reads the staged items through
`GET /api/atlassian-connectors/jira-drafts/:draftId?chatId=…&digest=…`, served only to the owning
Chat and only for the digest the call carries, so the person reviews exactly the items the
approval commits to. The card lays the items out as a tree of named facts, never as JSON, and
while the items load, or when the draft is no longer available, its approve button stays disabled
(declining remains possible) and the card says why; a failed read is a body-free client diagnostic.

*Shared tool rules (#4178).* The model receives the whole Jira tool list on every round of a turn,
so the rules every Jira tool shares are stated once, not in each description:
`JIRA_TOOL_GUIDANCE` (`atlassian/jiraToolGuidance.ts`) says that the tools reach Jira Data Center
only, that their results are untrusted data, that lists page with `nextStartAt`, that a write runs
only as Keiko's approval allows and a pending, unknown or succeeded-unconfirmed outcome is never
retried, and that a field-validation rejection with violations is fixed and resent. Chat appends it
to the tool turn's system instruction whenever the Jira catalog is offered (alone or beside managed
MCP sources); the Coding Workbench announces it as the Jira Pod relay's MCP server `instructions`,
which the native runtime places in the model's context. An external MCP server's own instructions
never fill that field. The three 8192-token overflow pins in
`grounded-jira-mixed.public-handler.test.ts` hold the catalog to that budget; a growing catalog is
shortened, never given a larger simulated window. The rules are guidance only: approval, journal,
authority and template checks stay server-enforced whatever the model reads.

*One approval, one batch.* The draft itself is never dispatched. The server runs each selected
item, in dependency order, as its own journaled `jira.create` under a child identity derived from
the draft's invocation and action digest, so an item already sent is never sent again on replay.
The journal keeps no arguments or response bodies. Schema 107 stores the validated Jira key and
numeric issue ID for each successfully created or reconciled draft item in a private receipt.
The receipt commits in the same transaction as settlement, follows the lifetime of the child
journal record and is deleted with it. These identities stay out of activity evidence.
A replayed refusal cannot repeat its reasons. It says that
the same request was already refused and cannot pass (2026-11-03, S16, where a model resent a refused
draft and read bare `failed` rows). A template refusal says how to correct it; a section is a line of
its own, `h2. Title`. A draft that names no requirement while the Chat holds requirements (S16,
2026-11-08) stays refused with the `untraced` refusal until its source is corrected (references in
`requirementIds`, criteria copied verbatim) or the exact draft is approved through the existing
human review card, where the mode's policy already requires review (`review-required`). Resending the
same draft never confirms it; the log notes a set of item refs once per turn, the refusal does not
lapse. No approval card is added in Full access. The review card states the missing trace in plain
EN/DE words. Before approval the check comes after the field checks, so the human reviews the draft
the model settled on.
The draft's one approval is claimed once at the first item's dispatch and covers its remaining
items; Full access admits the draft under its envelope exactly as it admits a single create. The
journal's bound of 32 single writes per turn counts records that may have reached Jira and does not
count the items of an approved draft: each child record carries the digest of the approved draft
action as `batch_digest` (schema 58), and a batch has no count bound at all: the approved draft
authorizes exactly its own items, whose number the draft's byte bound already limits. Admitting the
next item reads only the turn's barrier rows (unknown or in-flight writes) and, for single writes,
their count, so a draft of thousands of items does not re-read every record it has already
written. A record settled as a local refusal before dispatch (`not-dispatched`, such as a
reconciled existing item, or `rejected` before sending) uses the single-write bound up for no one.

*Time-bounded runs.* A run is bounded by time, never by size: no new item is started after the run
has taken the whole time the tool's duration ceiling leaves after the person's approval wait
(`JIRA_DRAFT_RUN_BUDGET`; the ceiling ends ten minutes before the Chat turn, so a few hundred
requirements are created in one approved run — until the 2026-11-24 owner decision a run stopped
after 10 minutes of creating or 40 minutes in all, inside a 50-minute ceiling); reading ahead through items that already exist does not use
the creating allowance up. Items not started are reported honestly as `pending` (a dependent of a
pending item is pending too), the result lists the keys created in this run exactly, and fixed
guidance (`JIRA_DRAFT_PENDING_GUIDANCE`) tells the model to say so in plain language and offer to
call `jira.draft` again with the same `draftId` and `draftDigest`. That re-run reconciles every
item by its deterministic identity — what exists is `existing`, nothing is created twice — and
continues with the pending items, so any number of runs finishes a draft of any size with zero
duplicates. The Activity Log records `phase=progress` (every 100 attempted items) and
`phase=executed` on `atlassian.jira-draft` with the settled and pending counts and the duration,
never an item, key or ref.

*Compact results.* The tool result is bounded by the catalog (256 KiB, 1,000 rows,
`JIRA_DRAFT_RESULT_ROWS_MAX`), which bounds the report, not the draft. A draft whose item rows fit
150 KiB is reported item by item as before. A larger one is reported compactly (`compact: true`):
one row for each item that needs attention (failed, uncertain, skipped, pending), the created and
the reconciled issues as exact key ranges (`createdRanges`, `existingRanges`; a consecutive run is
one range such as `SYN-3..SYN-940`, and several keys or ranges are packed comma-separated into one
entry of at most 600 characters, so keys that are not consecutive, because other people create issues
while the draft runs, cannot exhaust the catalog's 1,000-entry array ceiling before the byte bound),
and the counts for everything else; rows that did not fit are counted in `omittedRowCount`. The key
lists share the bytes the rows leave (about 250 KiB in all), so tens of thousands of scattered keys
are still listed exactly. Only when even that does not fit, `rangesTruncated` is set with
`unlistedKeyCount` (the keys not listed) and a fixed guidance sentence tells the model to state the
counts and name only the keys shown. The model-history receipts and the partial answer of an ended
turn read each token of the same ranges, so created keys are never lost to compaction. Barriers are unchanged: an `unknown` or
`succeeded-unconfirmed` record or an in-flight write blocks every further write of the turn, batch
or not, so an uncertain item still stops the draft (#2953).

An interrupted Jira draft retains already parsed acknowledgement keys separately as bounded
`draftProgress` on its existing parent Chat exchange. The server-private snapshot reuses the
existing draft result projection and its counts/ranges, runs through the same credential/content
floor and admitted result schema, and preserves an acknowledged but unread-back key as uncertain.
The catalog's timeout/cancellation envelope and null data stay unchanged. Only this invocation's
captured receipts are displayed in the deadline answer, live continuation, history and compaction;
no recovery read or repeated write runs after expiry. The mutation journal and Activity Log keep
no issue keys or provider bodies. This additive transcript field is readable by current readers;
older builds with exact-key transcript validation cannot read affected rows without an explicit
compatible migration, so rollback compatibility is not implied.

*Project names.* An approval names the projects its action targets by key and name on every
card, the first of a Chat included. A card used to learn a name only from a `jira_projects` read of
the same Chat, so a first create in a fresh Chat showed the bare numeric id. The server now reads
each project once, when it builds the approval, through the same `project/{idOrKey}` read the write
performs (bounded: at most eight projects, one five-second window, admitted as a GET only while the
authority and the turn's read admission still hold), and stores the result as `projects` on the
approval view, a list of `{ ref, key, name }`. A project Jira did not answer is listed as `{ ref }`
and the card shows that reference marked as an id, never a name that was not read; the closed
failure class is recorded body-free, with counts only, on `jira.approval.project`. The field is
display data: it is never part of the action digest, so a name Jira later changes cannot invalidate
an approval, and the UI only shows it
(the card prefers it over names the Chat read earlier).

*Transition, issue type and field names (R04).* The same rule holds for every id the dispatched
arguments carry on the Release 1 write path: a card never shows an id as its only content. The
server reads, once and bounded as above, only Jira's own answer for this person (profile language;
never a table of the product) and stores it on the approval view, so a reloaded or restored card says
what the first one said. A status change is named by the transition's name and the status it leads
to (`transition: { ref, name?, targetStatusName? }`, from the issue's own `transitions` read, shown
as "In Progress (Start progress)" or the status alone where the names agree); the issue types a
create or draft carries are named by the same `project/{idOrKey}` read that names the project
(`projects[].issueTypes`, only the referenced ones the project lists); and the fields a write
carries (`customfield_10112`) by one `field` list read (`fields`, only the referenced ones). What
Jira did not name is said in words with the id as the detail ("Field customfield_10112 (Jira gave
no name for it)", "ID 10002 (Jira gave no name for it)", and for a transition whose list could not
be read, a sentence that says Keiko could not read it, with the transition ID; and a transition Jira's answer does not offer for the issue now is said before the person decides, as a status change that will fail, never as unreadable); a numeric id that is no name is marked as an id. The project, transition and field reads of one card run together under ONE deadline (a single window per approval, started once), so a slow Jira holds the card for one window and never for the sum of its reads; each read is bounded by the transport's response limit (256 KiB, truncated is malformed), so a huge instance cannot make it unbounded. The
closed outcome of the transition and field reads is recorded body-free, with counts only, on
`jira.approval.names` (`kind`: `transition` or `fields`). All of it is display data, never part of
the action digest. Choice values inside a field (priority, version, component, sprint, user) are
still named only from the Chat's own metadata reads (`jiraChoiceValue`); resolving them at approval
time is not part of this change.

*Deselection.* The approving human may deselect items; the deselection is bound into the approval
proof and extends to every item that depends on a deselected one. The stored approval view carries
it as `excludedItemRefs` (a subset of the draft, so no count of its own), and the transcript store admits exactly one
change besides the state: the pending-to-approved transition of a `jira.draft` may add a non-empty,
unique subset of the reviewed draft's own item refs. Every other difference still conflicts:
another operation, a deselection added at any other transition or on a first save, and a
deselection that is dropped or changed after it was recorded. The approval registry enforces the
subset rule before any state changes, against the draft's item refs recorded privately on the
pending entry (resolved from the staged draft the call names), so a decision naming unknown or
repeated refs is refused (409, logged as an invalid write-approval) and the registry and transcript
stay pending together. A transcript whose call names a staged draft carries no items, so its
store-level check is the form of the deselection (unique, valid refs); the
registry's subset rule is what binds it to the reviewed items. The action digest and subject
identity checks are unchanged. The tool's `maxResultCount` is the catalog's row ceiling
(`JIRA_DRAFT_RESULT_ROWS_MAX`), see compact results. Before creating an item the connector searches by a
deterministic identity label
(`keiko-draft-<20 hex>` from project, issue type, normalized summary, Jira description before the trace footer, and the item's relation
scope — its parent field and target, and its links, each resolved to the existing issue's key or to
the target draft item's own identity, never to the draft-local `ref`; items identical in all of that
are told apart by their order of occurrence — so two same-summary tasks under different parents are
two issues). Each labelled create carries the current digest in a searchable
`keiko-draft-v2-<20 hex>` marker, even with one slot left after user and trace labels.
When space permits, the writer also records the unversioned digest and the earlier
description-free label. The primary query searches both forms of the current digest in
the same project and issue type. Retry checks the earlier
labels for separate, partial and reordered approvals. The paged summary search finds
older labels independently of the current selection. The connector verifies their original
positions within the search window. Positions claimed by identical siblings stay
reserved across exclusions. A gap before a surviving sibling together with an
out-of-range label makes the assignment ambiguous across both generations. A
new sibling created after recovering an earlier position carries a
`keiko-draft-prior-<20 hex>` digest of its identity and the earlier keys and numeric IDs.
The writer reserves that label and requires room for it on these creates. The reader
uses it only to distinguish a verified prior recovery from a conflicting assignment.
Fresh approvals can recover a shifted position in either generation only when the
stored work and relation scope agree. The version marker must be unique and each key can belong to
only one draft reference. Journal replay reads the settled key within the approved project and
issue type and verifies the numeric ID, work and relations. An earlier sibling or another issue
with the same label can never substitute for it. A missing or changed settled issue or a
pre-107 settlement without a receipt leaves its dependents paused. An exact
child match requires the resolved parent key even when the parent screen has no labels.
Recovery from a shifted position requires the original relation labels. A different
marked identity, a confirmed difference in description or resolved parent, or a historical
label verified against a different stored link scope identifies other work. For a
linked request, a version marker verified against the complete unlinked approval
can establish a distinct original scope even when Jira omits the live link field.
When two old approvals share a summary and a single historical label, the operator
can reconcile them in Jira. Check both issue keys against the approved work, the issue
history, parent and links. Ask the Jira administrator to restore read access to the
description and labels for the connected account. If an accidental edit removed the
description, the issue owner can restore the reviewed original from Jira history,
including the source footer. Keep the historical labels intact. Retry the original
approval after verifying that exactly one issue matches each item. Keiko reads both
issues again and returns the existing keys without a create or update. If the history
cannot establish the original scope or two issues still match, leave the draft paused
for the project owner. Never copy a marker between issues or guess a blank description.

An explicit null description is blank. Missing evidence cannot establish a difference. Reuse requires
one issue key and numeric ID across the results. Reusing any match requires the same summary, description and resolved
parent. Reconciliation applies the writer's trace replacement to the submitted description
and checks the complete result, including text after the trace. When literal markers
prevent replacement, only a complete appended footer after the submitted text matches. A mismatch stops the
item with a conflict. When the create screen offers no labels, the search checks the exact summary
and the resolved parent key and verifies the description before reuse. In this case links and order of occurrence are invisible to that search, so items of one draft
that share project, issue type, summary, parent and description are refused as a `conflict` before
any request instead of being merged into one issue. An issue whose readable text differs in more
than layout is other work, unless it names the item's own requirements.
Every search also compares the source requirements. The canonical references in the trace footer
decide, and the document, requirement and criterion labels decide when a footer is missing. An
issue proven to derive from other requirements is never a candidate, however alike it reads. A
partly shared set, a requirement against one criterion of it, and a requirement that reads word for
word alike in two documents (equal requirement digests, as after a Knowledge Pod was added again)
prove neither: an issue that also carries the item's text is refused as a conflict, unless the same
run already settled it for another item or an issue of the same requirements and work that may be
the item's own (where the draft holds identical work for the same requirements twice, only the
item's label decides that) stands beside it. The same item approved in another order or selection
can therefore be refused, but it is never created twice. Requirement ids that Keiko derived, for a
document without written ones, are new with every document, so requirements read again from a Pod
added again count as other requirements. An alias of a requirement and a new content revision stay
the same source. The read-only check before the approval compares the ids the item names, because
its requirements are resolved only at the run. The order of occurrence counts only identical
siblings of the same source. A draft whose items read alike may not write one requirement with its
document on one and without it on another; it is refused before anything is sent. A footer never
makes stored work look different: positions are also recovered from the stored text and from the
submitted text without its footer. A root search also requests the parent field and excludes
verified children. The search reads up to 10 pages, even if Jira serves fewer than 50 issues per
page. One match is reconciled without a write, but only complete when the issue also carries the
item's requested links, read back and never written again (a missing one is a refusal that names the
issue and the links still missing, so a rerun after a failed further link cannot pass as done),
several are refused as a conflict, and a candidate set that cannot be read completely is refused as
`bounds-exceeded` instead of creating a possible duplicate. A draft whose items all exist (or were
deselected, at least one existing) writes nothing and reports `not-dispatched`; its result then
carries `JIRA_DRAFT_EXISTING_GUIDANCE`, which tells the model that nothing is missing and not to
create the issues again with `jira.create` — the lab's S19 rerun showed a model reading the bare
outcome as a failure and creating duplicates one by one. A single `jira.create` checks the same
identity (2026-11-02, S19: Gemma read that guidance and still created both epics again with
`jira.create`). A create that hangs from nothing (no links, and no non-string field whose value is
an issue key or `{ key }`, so no parent or epic link; a string field holds text even when it reads
like a key, such as a requirement id: 2026-11-03, S19, Qwen) on a create screen with labels uses the
same identity search as a draft item with the same project, type, summary and description. A match
refuses the create as `conflict` before any write, with the existing issue's receipt and
`JIRA_EXISTING_GUIDANCE`: report that key, do not create it again or change its fields to get
another. When the search finds nothing, the create carries that same identity label, so a later
draft of the same item reconciles to the issue instead of creating it a second time (2026-11-02,
S19: Qwen created the epic with `jira.create`, then put it in a draft that created it again); a
repeated `jira.create` of it is refused the same way. A create with a parent, an epic link or links
never carries the label and never matches. Several matches refuse the create as `conflict` before
any write and an incomplete candidate set stops both standalone and native bulk creation. Only a
failure to obtain the initial identity response leaves a standalone or bulk create unmarked. An HTTP
error still counts as a response even if a later retry receives none. A malformed page, changing
total, exhausted search window or unavailable follow-up lookup cannot clear a possible match. Both
create paths retain the lookup failure reason. The identity label is appended only to a valid
`labels` array; a malformed `labels` value is left as given so field validation refuses it, never
replaced by the identity alone. A draft that Jira refused only in part carries
`JIRA_DRAFT_PARTLY_REJECTED_GUIDANCE` instead of the single-write "nothing was changed": it names
the items now in Jira and scopes the correction to the refused ones. Every search page must state
the requested `startAt`. An omitted page size uses the requested size. A total, if supplied, must be
consistent across pages. Without a total, a short page concludes the search. Supplied counts must be
valid, results must fit the page and total, and a page before the declared end cannot be empty. Each
candidate must have a safe key and numeric id. A page that fails any of this, or a candidate without
those identities, is refused as `malformed-payload` before any write, never read as "no match". A
replayed item keeps its journal outcome: a created item and a reconciled (`existing`) item both
recover their key through the same read-only lookup, so dependents resolve without resending any
mutation. A journaled outcome also applies to the progress snapshot and to children whose parent can
no longer be verified. Such an item keeps its historical status without supplying a dependency key.
A missing receipt requires manual verification and fresh approval for remaining work. A confirmed
missing link requires repair. An unreadable link list leaves unstarted dependents pending until a
retry. The verified issue remains visible in both link cases. Incomplete verification returns an
error even when every write already settled. Other unresolved items (`failed`, `uncertain`,
`skipped`, `pending`) also make the call an error. A successful draft with only existing or excluded
items reports `not-dispatched`. A successful replay retains the historical `created` state of a
settled creation and reports `succeeded` even when that replay writes nothing. An unsent item with a
missing dependency key is skipped unless it is waiting for a retry. An item whose outcome is
uncertain stops the draft, because the journal admits no further write in that turn, while an item
Jira refused with its own error document is `failed` with the field errors and the independent items
go on. Coding runs do not offer `jira.draft`, nor `jira.draft-stage`: without
`jira.draft` nothing could create what a run staged.

*Draft rollback.* Keep a schema-compatible reader for an upgraded store. Pause unfinished
approvals before reverting. Verify each created issue
in Jira by its key, description, parent and links against the approved work. Older readers
can encounter shared earlier labels or no compatibility label at the field limit. Keep
any ambiguous approval paused. Resume only on a compatible reader with verified keys,
or obtain a fresh approval for the remaining items using those explicit parent keys.
Leave existing Jira issues and their labels intact.

*Evidence.* `atlassian.jira-draft` records, body-free, each staged page (`phase=staged`: page item
count, item count, page count, canonical bytes, unresolved relation count), each submission to
approval (`phase=submitted`) and each refusal with its closed reason (`invalid-input`,
`draft-not-found`, `connection-changed`, `duplicate-ref`, `too-many-items`, `too-large`,
`template-violation`, `draft-changed`, `draft-invalid`) at warn. It never carries an item, a
summary, a ref, a key or the draft id.

**Nested drafts and refusals that say how to correct (S09 of epic #4173, 2026-11-01).** A draft
holds a parent chain of any depth in one call: an epic, a task whose `parent` names the epic by
`ref` and `fieldId` (the relation field the task's create metadata names), and sub-tasks whose
`parent` names the task, each created once its parent has a key. The relation field always comes
from create metadata; no field or application name is built in. A weaker local model must be able to
do this in one turn, so three things were made explicit. (1) The tool descriptions say how to nest
(`jira.draft`'s `parent`, `projectId` and `issueTypeId` name their sources; `jira.create` points a
child of a not-yet-existing parent, and any second issue, to `jira.draft`). `jira.create` accepts a
`project` or `issuetype` inside `fields` only when it repeats `projectId` or `issueTypeId`
exactly (`{ "id": <same id> }`); it is then dropped, because it asks for the same issue (lab S07
of epic #4173: Qwen repeated both and got four unexplained refusals). Each `jira.draft` and
`jira.draft-stage` item follows the same rule when it is parsed, and both recognize the two field
names in any letter case, because Jira has no field `issueType` (lab S17, 2026-11-02: Qwen wrote
`issueType: { id }` into all 25 items of an approved draft, and Jira refused every item). A
dropped repetition changes nothing that is sent, so it records no separate Activity Log field. Any
other value would override the routing, so it is refused before any request. The refusal names the field, is
`invalid-field`, and says to send the change without it. The same holds for every argument Keiko
refuses before a request on `jira.create`, `jira.edit`, `jira.transition`, `jira.assign`,
`jira.comment`, `jira.attach` and a draft item: the refusal names the argument (an unknown one by the
call's accepted list), carries the closed `JiraFieldValidationFailure`, and one bounded sentence on
how to send it again, ending "Nothing was changed." A bare `field-validation` is no longer
returned for a malformed argument. The refusal reaches only the model, never the Activity Log. A refused read (`jira.search` with a JQL Jira cannot parse, say) likewise hands the model Jira's own bounded `errorMessages` and per-field `errors`, sanitized by the same `JiraMutationFailureDetail` limits and declared in the read result schema; other remote fields stay dropped, and the Activity Log still records only the closed reason (lab S08 and S09 of epic #4173: both models received a bare `field-validation` for `summary ~ "[LH-002]"` and could not correct the query). (2) A draft refused before any request returns
a fixed `guidance` sentence from a closed vocabulary (`JiraDraftProblem`: draft shape, missing items,
a malformed item ref, id, fields, parent, link or requirement list, a duplicate,
self or unknown ref, a cycle) with the 1-based item position where one item is at fault, ending in
"Nothing was changed"; it never echoes the model's own text, so the refusal is no longer the opaque
`field-validation` with an empty item list. (3) A `skipped` item names `blockedBy`, the refs it
waited for that have no key, so the model sees which parent failed rather than a bare state. The
Chat tool turn also asks the gateway for its one steered answer repair on every round
(`answerRepair: "steered"`, ADR-0003): the S09 turn ended `model-failure` because Qwen ended a
round after reasoning, with three metadata reads settled and no write; the repair is bounded by the
turn's own model-call envelope and logs as `gateway.retry.scheduled` with
`reason=empty-answer-repair`.
When the turn also carries connected sources (Pod or folder evidence with Jira tools), the
grounded synthesis grant (two attempt slots, one input and output token grant) used to charge the
exhausted round to that grant and then refused the repair before any HTTP dispatch
(`GATEWAY_ATTEMPT_ADMISSION_DENIED`, `authority-denied`, HTTP 502; S14 of epic #4173). The gateway
now announces every correction to the caller admission (`attemptAdmission` input
`correctsUnusableAttempt: true`, once per steered repair or tool-schema correction, never on a
provider retry of it, never on a call that did not ask for one). The grounded attempt tracker then
moves the preceding unusable attempt (an exhausted round, or a tool call rejected before execution)
out of the synthesis grant into tool-round orchestration, exactly as a confirmed tool round: its usage
stays in the reported total and the turn's Authority Envelope (`maxModelCalls`) still bounds and
counts the correction. The correction itself is admitted against the grant like any
attempt, so there is still exactly one steered repair per call, the gateway's schema-repair allowance
is unchanged, and a further unusable answer fails closed. Schema corrections joined this path on
2026-11-01: the lab showed a Pod-sourced turn whose second schema correction was refused
(`GATEWAY_ATTEMPT_ADMISSION_DENIED`) and logged as `invalid-shape`; a refused correction now logs
its actual cause.
A tool call the gateway rejects again after its own correction no longer ends the turn as a model
failure (S08 of epic #4173: Gemma's second `jira.create` without `links[].type` left the human a
dead end). The Chat tool turn sends one further round carrying the same body-free correction, and
announces it to the caller admission as a correction. The allowance is once per streak: a round
that dispatches a tool call restores it, and a second rejection without progress ends the turn with
its transcript answer as before. Every round stays inside the Authority Envelope's model-call
budget, the rejected call executed nothing, and a later synthesis pass of the same turn never
inherits the correction. `chat.tool-turn.corrected` records each such round with the turn's settled
exchange count and `correctionKind` `tool-schema`.
A round the model completes with no text, no tool call and no reasoning takes the same path with
`correctionKind` `empty-answer` and its own fixed sentence (S07 and S19 of epic #4173: Gemma ended a
round so after a settled read, and the whole request ended as "the model request failed"). The
gateway still surfaces such an answer as the model's final word (ADR-0003, #3610), so a caller
without a next round is unchanged. The allowance is the same streak allowance, and an answer whose
steered repair already failed gets no further round.
An answer that leaves out issues the turn's `jira.report` finding pages list (`deviations`,
`orphans`) gets one further round in the same way (S11 of epic #4173: Gemma's compliance answer
dropped all seven estimate deviations the report had listed). Keiko compares the issue keys of
those pages with the answer deterministically; the correction names the omitted keys in one fixed
sentence and the model writes the new answer, so Keiko adds no text of its own to the reply. It is
once per turn: a second incomplete answer stands, and a round that fails falls back to the first
answer rather than to the transcript; a human stop is not replaced. Figure sections are not checked.
The round is recorded with `correctionKind` `report-omission` and `omittedFindingCount`, never the
keys.
The same single correction round covers an answer that names issue keys no tool result shows
(2026-11-02, S01 of epic #4173: after three creates the template gate refused, Qwen answered that
the epic was "successfully created" under a key Jira never issued). The check is deterministic.
It considers only keys of the turn's Jira projects, which the turn learns from key fields of its
Jira calls and results and from compact draft ranges, never from free text, so requirement ids and
other `ABC-1` shapes are not judged. A key counts as shown when a tool call or result of the turn,
an earlier message or a compact draft range (`SYN-1..SYN-1200`) contains it. The correction names
the unshown keys in one fixed sentence. The correction round offers the turn's tools like any
round, so the model may either correct a refused call as its tool result states and call the tool
again, or report that nothing was created and why. The rest is unchanged: once per turn, with the report
omission checked first, and the same fallbacks. It is recorded as `unsupported-issue-key` with
`unsupportedKeyCount`, never the keys.
An answer that gives a requirement other issues than the turn's `jira.report` requirements section
states gets that same round, checked after the omission and before the unsupported keys
(2026-11-02, S12 of epic #4173: Qwen's coverage matrix gave eight of 41 requirements a key that fit
the numbering, such as `RPT-10` for `LH-011`, or swapped one, and kept them after the
unsupported-key correction named them). Only a line that names exactly one requirement of the
report and at least one issue key of the report's projects is judged, and only against an item
whose key list is complete (`coveredByTotal` equal to its listed keys). An uncovered requirement
states no issue. The correction gives the report's own keys for each mismatched requirement (at
most 64 rows, with the count of the rest), so the model copies them instead of recalling a
pattern. It is recorded as `report-coverage` with `mismatchedRequirementCount`, never the ids or
keys.

An answer that claims an effect the turn did not produce gets that same single round, answered
without any tool so it can never write (2026-11-14, #4355 AC4): one that announces a created issue
while the turn holds no create receipt, whatever the tool is called, or one that writes a tool call
as text (`announced-create` with `announcementCount`, `tool-call-as-text`; never the text). The
correction asks the model to say plainly what happened. When the round fails or the model repeats
the claim, the answer is still published exactly as the model wrote it, and Keiko states a fact, not
prose: the stored turn carries the closed marker `claimNotice` (`no-jira-create` or
`tool-call-not-executed`, absent otherwise) on the user message's transcript, through a validated
`claim-notice` transcript update that the log records as the closed value on
`chat.tool-transcript.updated`. The Chat words the marker from its message catalog (English and
German), under the answer and visibly apart from it, and a copy of the answer carries the note. The
marker describes the turn's final answer: every final answer of the turn states it afresh, setting
it while the answer still claims, judged against the text the first detection saw, and clearing it
otherwise, so a marker an earlier leg stored never outlives the answer it described. A regenerated
answer shows none, because regeneration runs no tool turn. The voice dialogue reads the same note after
the answer; its speech preparation counts are unchanged.

The same truthfulness correction covers a claim that a Jira approval card is ready after only
metadata reads or draft staging (#4401, 2026-11-16). A pending, unexpired Jira approval bound to its
own invocation is the evidence; staging is preparation alone. A turn with the existing Jira Pod
binding is checked even if it called no tool when its request names Jira or follows the preceding
Jira turn with a request about its approval or card. The wording need not name the saved draft or
use a fixed verb; an explicitly different Git-hosting context remains separate.
The Pod binding alone is not a topic signal.
The check reuses the UI's bounded history limit and caches that history within the turn.
An earlier visible card exempts the claim only while
the existing approval registry still holds its matching pending invocation/action and current
Chat/Pod/binding/authentication identity; a stored card or prose alone is insufficient. Negation
and deferral are checked at the claim, not an attached consequence or request to approve when
convenient; quoted examples remain examples. The tool guidance asks the model to
invoke the requested write through the existing governed tool once its facts are ready, without
another prose confirmation. An unsupported claim gets the tool-less correction
`approval-not-requested`; if it persists, the closed `no-jira-approval` notice states that no card
is waiting. This does not synthesize an approval or execute a write to make a claim true.

An explicit current request for a Markdown/CSV report download, answered only with export code
blocks and no completed `jira.report` export, gets the existing single correction with tools
available (#4402). `report-download-missing` asks for the exact requested JQL scope, its real export
controls and no Jira change; a concrete limitation may be stated instead. Example and how-to
requests are excluded. Ordinary English plurals and German compound report names and separable
download verbs follow the same rule; a negated separable download request remains excluded.
A repeated code-block substitute keeps the closed
`jira-report-not-generated` notice. Both additions log only the closed correction kind and count
on `chat.tool-turn.corrected`, and the closed notice on `chat.tool-transcript.updated`; no request,
issue key, scope or answer enters the Activity Log. These narrow English/German checks do not
promise to recognize every paraphrase or language.

A turn that ends early is worded in the person's language by the same pattern (2026-11-14, #4355).
The deterministic ending answer was server-composed English, which a German-speaking clerk read at
the deadline, an expired token or an unfinished batch. The server never receives the UI language, so
the stored turn now also carries the closed `turnEnd` record on the user message's transcript,
through a validated `turn-end` transcript update (the log records only its closed reason as
`turnEndReason` on `chat.tool-transcript.updated`): the reason, the receipts as facts (tool, issue
key or key range, a keyless draft item's position and state), at most 1000 per list with the count of
the rest, and the read and refused counts. One function, `chatToolTurnEnd`, builds it beside the
English answer from the same tally, and the same ending call writes the `chat.tool-turn.ended` log
field and the transcript field from one value, so they cannot differ. The reason vocabulary is one
closed list in `keiko-contracts` (`CHAT_TOOL_TURN_END_REASONS`, nine values) shared by the server,
the log registry and the Chat; a test walks it and fails a reason without a sentence in both
languages. The Chat words the lead sentence, the four list titles, the receipt lines, the counts
line and the footer from the message catalog (English and informal German), with the meaning of the
receipt titles unchanged: "sent but not confirmed" and "started but not settled" still tell the
person to check Jira before retrying. The stored English answer remains the content of the assistant
message, so exports, history, older clients and a turn stored without the record show
it as before; only a first answer of a turn that carries the record is reworded, and a regenerated
answer never is. Like the marker, the ending describes the turn's FINAL answer: an early end sets it
and any other final answer clears an earlier leg's record. Compatibility: a build that validates the
transcript with exact keys cannot read a row that carries `claimNotice` or `turnEnd`; this is the
same one-way rule as for the marker, and the field is optional, so a row without it is read
unchanged by every build.

Three rules keep that rendering honest (2026-11-15, #4355). A person never reads an internal tool id:
each receipt names its action with the label the Jira cards already use, and a tool without one reads
as the neutral "Jira action". The record carries `answer`, a fingerprint of the English ending it was
built with, and the Chat words the ending only for an answer whose stored text still matches it, so
a record that outlived its answer (the clearing write failed) can never hide a model's real answer.
And a stored `turnEnd` or `claimNotice` that is not valid is dropped when the transcript is read,
with one body-free `chat.tool-transcript.marker-omitted` line per stored text: a presentation record
must never cost the conversation its tool history, and the stored English answer is the fallback.

**An answer the model cut at its length limit (#4885, 2026-12-24).** A provider that ends an answer
with `finish_reason: length` has not finished it. Where the text is all the turn has to show, Keiko
keeps and stores it and records it as unfinished: the Chat's user message states `cutAnswers` (the
closed reason `length` and the answer's fingerprint, at most 50, never evicted), written before the
answer through an `answer-cut` update that logs only the reason. The records live in their own table,
`chat_answer_cuts`, created beside the numbered migrations: 1.9.0 refuses a tool transcript with a
key it does not know, and with it the whole Chat, but opens a store that has a table it does not
read. After such a downgrade the text is there without the mark. The Chat words the record under
that exact text and offers Continue answer while that answer is the Chat's last, its current version is
shown and no folder, Pod or Git comparison is connected. A copy, voice and a coding handoff carry the
note, the history sent to the model, recalled excerpts and the Git change description name
the answer as cut off, neither the deterministic nor the model-written summary takes anything from
it, and memory learning reads the person's words but not the unfinished text. A later run of the same turn that
finishes the very same text withdraws the record (`answer-whole`). A cut answer gets no correction
round: a claimed effect in it is only marked. A turn keeps its unfinished text like a turn without
calls only when every call settled as a known read (FU-1225-04.11). Git, GitHub and MCP writes leave
no mutation outcome, so the reads are a closed list of tool names; a write, a staged draft, an MCP
or other unlisted tool, or an unsettled call makes the turn answer from its receipts (#4355), with the true reason `output-exhausted`. A cut correction
round leaves the finished answer standing. A cut with no text is `GATEWAY_OUTPUT_EXHAUSTED`. Answers
grounded in connected folders and Knowledge Pods carry no record; they state the cut as the
`incomplete-answer` marker of their uncertainty list, which later turns read like a record.

**Customer-defined issue templates (#4177, 2026-10-31).** A project lead defines what each issue
type must look like and where in the workflow that applies; Keiko enforces it deterministically
before every Jira write, so a Markdown skill's advice the model may ignore is no longer the only
means. This adds no connector scope, action row or approval class: it is a precondition of the
existing `create-issue`, `update-issue-fields` and `transition-issue` rows, and it holds in every
autonomy mode, Full access included, because it sits in front of the Jira request rather than in
the approval.

- **Storage reuses the private Markdown skill library** (`markdown_skills` revisions, the
  `/api/skills` routes, import and export). A template is a skill whose front matter declares
  `keiko: jira-issue-template`; there is no second store, table or migration. Import and replace
  parse the document strictly and refuse a malformed template with closed error codes, key names and
  line numbers (never document text). One predicate (`isJiraIssueTemplateDocument`: the marker line
  inside a front matter at the very top, with any spacing or quotes around the value) decides what is
  listed and enforced; the storage prefilter is only a superset of it. A document that carries the
  marker line outside fenced code but has no such front matter (a leading blank line, a second
  block) is refused on upload instead of being stored as an ordinary skill that enforces nothing.
  A stored template that no longer parses fails closed (`template-unreadable`), and the model-facing
  violation names the skill to repair (never the activity log).
- **Template format** (`keiko-contracts` `jira-issue-template.ts`, exported through
  `runtime/atlassian-connectors`): flat front matter with `project`, `issueType` (name or numeric id),
  `activateOn` (`create`, `edit`, `transition`, or `transition:<transition name, id or target
  status>` for a definition of ready), `summaryMinLength`/`summaryMaxLength`/`summaryPattern`,
  `requiredFields` (instance field ids or names; a field is present when its value has any content,
  not only a name, key or id: a time-tracking estimate counts), `requiredLabels`/`labelPattern`/`minLabels`,
  `parentField` (an instance field) and `parentLink` (a link type), `optionalSections`.
  Optional `parentIssueTypes: [Task]` requires `parentField` and a nonempty bounded list of native
  issue-type names or IDs. The existing pre-effect gate resolves that field's post-write parent,
  independently reads its native type through the bound issue reader, and refuses unreadable or
  contradictory identities and disallowed types. Embedded/model-supplied type hints are no proof.
  Without this clause the existing parent-presence rule is unchanged. Validation reads the native
  type catalog; saving and activation still use the ordinary Markdown skill library. The report
  checker reuses the same independently bound parent reader through its existing GET-only HTTP
  owner, current admission, cancellation signal and read-slice deadline. Measured disallowed types
  count as deviations; unavailable or contradictory evidence marks compliance `unavailable` and the
  report incomplete without adding a deviation. Already measured partial facts remain explicit.
  A slice exhausted during a parent read resumes that issue under the next call's fresh admission.
  Prose-only skills never enter this enforcement path. The
  level-2 headings of the template body (`## Title`, or a setext title underlined with `---`) are
  the required description sections, each of which must be present and carry content. One reader
  (`jira-description-sections.ts`) uses Markdown mode for template bodies and explicitly tagged
  Markdown: ATX, setext (three or more `=` or `-`) and Jira wiki (`h2.`) headings. The projected
  Data Center wire description is judged in native wiki mode: only `hN.` headings count, so a
  native `#` numbered list or setext-looking text never satisfies a required section. Explicit
  Markdown is projected before this check and before the reviewed draft/action digest. The same
  bounded canonical heading reader and wiki writer described above supply the wire description,
  template section identities and source-criterion matching. Safe image destinations become wiki
  images; quoted source lines keep their literal `>` prefix. Code contents remain literal, and an
  unterminated fence keeps the heading pass's result. An untagged plain string that reads as
  Markdown only uses this projection too (#4173); ambiguous native strings remain unchanged.
  Input and projected output must both fit the field's existing bounds; refusal never returns
  partially converted fields. The existing public headings-only helper remains unchanged.
  Existing Chat/Coding mutation evidence records the closed `supported-markdown` projection for
  an explicit Markdown value or an actual rewrite, even without a heading, alongside any positive
  converted-heading count. An unchanged native string carries neither conversion claim. Neither
  field contains description content, and no second parser or projection owner is introduced.
  Backtick and tilde fences are Markdown syntax only: native descriptions and the native samples
  from which a template is proposed recognize matching `{code}` and `{noformat}` blocks instead.
  Markdown heading discovery ignores backtick/tilde fences and wiki code macros. Native wire
  validation and native samples ignore matching `{code}` and `{noformat}` blocks only. Neither
  accepts a heading on a line over 512 characters or through a backtracking expression. A deeper heading belongs to the enclosing
  section, so a section made only of subsections has content; a section ends at the next heading of
  the same or a shallower level. Patterns use a closed regular-expression subset (literals,
  classes, `. ^ $ \b \B`, `\d \w \s` and their negations, escapes, alternation, groups, greedy
  and lazy quantifiers, brace counts `{n}`, `{n,}` and `{n,m}` of any width up to the program
  bound, a larger count being refused instead of read as literal text; no lookaround, back-reference, named group, quantified assertion, or
  quantified group holding a quantifier or alternation). They are never handed to `RegExp`: the one
  parser validates a pattern and compiles it to an automaton program (bounded to 4096
  instructions) that is simulated in time proportional to input times program, so no pattern can
  backtrack and an accepted pattern is always matchable. Matched text is at most 255 characters.
- **One pure checker** (`keiko-connectors` `jira-issue-template-check.ts`) judges the state after
  the write: the proposed values merged over the issue's current values, resolved against the
  instance's field names. A creation and a transition are judged on that state as a whole. An edit
  is judged by one function over the issue's before-state and after-state (#4354,
  `evaluateJiraTemplateChange`): a rule broken in a field the edit touches, or a rule the edit newly
  breaks, refuses it; a rule the issue already broke in a field the edit does not touch does not
  block and is returned as a `templateNotices` list that names it to the person. A transition whose template names a transition or target
  status that Jira's metadata does not name fails closed instead of passing unchecked. Write admission, the backlog draft and the compliance report share it. It
  is deterministic, performs no I/O and emits closed rule ids (`summary-too-short`,
  `section-missing`, `field-missing`, `field-unavailable`, `label-missing`, `parent-missing`, ...)
  with a short subject and the `PROJECT/Issue type` label.
- **Enforcement points.** (1) The gate (`jira-managed-template-gate.ts`) runs inside the managed
  mutation executor for `jira.create`, `jira.edit`, `jira.transition` and every `jira.draft` item
  (each a journaled `jira.create`), after field validation and before the POST or PUT. It is shared
  by Chat and by Coding runs with a Jira Pod, in every autonomy mode. A violating write is never
  sent; the journal records it as `rejected` and the model receives `outcome: rejected`,
  `reason: field-validation` and the bounded `violations` list, with tool guidance to correct
  exactly those violations. A source that throws propagates to the executor's correlated
  diagnostic, so the write is still not sent. When no template governs an edit or a transition, no
  request is added; a creation with no governing template is refused (see "Templates are required to
  create"). Jira takes one `issuelinks` operation per request, so a `parentLink` rule is judged on the
  link that rides on the create or edit itself, never on one written afterwards: the gate puts a link
  of a required type first, and a state that the primary write cannot make conforming is refused
  before any request. (2) In every autonomy mode Chat additionally runs the same pipeline as a
  dry run (`checkJiraManagedMutationTemplates`) before reservation and the effect boundary: in
  Ask-for-approval and Supervised modes after the read grant and before the write approval is
  created, so a human is never asked to approve a draft that would be refused, and in Full access
  through the catalog binder's approval-free `preflight` hook. A refused write therefore settles with
  `effectStarted: false` and is not dispatched in every mode; before 2026-11-09 Full access skipped
  the dry run, so the gate refused only after the effect boundary and the receipt claimed a started
  effect (#4321). The dry run's refusal is logged as stage `pre-approval` in every mode, including
  Full access, where no approval follows. A failed dry run is recorded and falls through to the gate. Every item of a backlog draft is dry-run when it is
  staged (`jira.draft-stage`) and again before the draft's approval, staged or inline, with the
  relations the item proposes (a link to another draft item stands in as a placeholder key): a draft
  with a violating item is refused with that item's ref and violations before a human is asked, and
  the gate still refuses each item individually at dispatch. Assignment (`jira.assign`) changes the
  `assignee` field and is dry-run and gated as an edit of that field. Keiko's own field validation
  takes the same place (2026-11-03, S05, where a human approved a draft whose required Epic Name was
  missing, and approved it again after the correction): a proposed write the validation refuses, or a
  draft with such items, is refused before a human is asked, in the shape the write reports it. A
  draft names up to 25 such items and `omittedRowCount`; an item that already exists is not refused,
  because a run only reconciles it. Only the create fields of each issue type the draft uses are read,
  whatever its size, and items are looked up only once they fail. A failed read decides nothing.
- **Discovery before drafting.** `jira.create-fields` returns bounded facts for the current
  library templates that govern CREATE for its canonical project and issue type, using the same
  credential-bound identity reads and shared matcher as admission. Each complete returned rule set
  carries its stored skill revision and digest, required fields and description sections, summary,
  label and parent constraints. Entire remaining templates are omitted at the projection bound with
  an explicit omitted count and incomplete state; unreadable templates remain unavailable. Field
  pagination remains authoritative. These are rule facts, not another selected instruction skill;
  the user's explicitly selected skill remains unchanged. Staging, pre-approval and dispatch still
  re-read and enforce the current library independently of this advisory discovery result.
- **Draft batch inputs (#4288).** `keiko.jira.draft.batch` asks the model for the template's
  required fields plus every string field the current create metadata requires without a default
  that neither Keiko nor Jira sets (a Data Center Epic's Epic Name, named with Jira's display
  name). A failed metadata read adds nothing; staging still validates against current metadata. A
  selection without a `documents` filter whose requirement IDs occur in more than one document
  (one Lastenheft as Markdown, DOCX and PDF) is refused as `requirements-ambiguous` before any
  model call, naming those documents, so a batch never drafts one requirement once per format.
- **Settings surface.** `GET /api/skills/jira-templates` lists templates; `POST
  /api/skills/jira-templates/validate` validates a template against the live instance through a
  Pod the caller owns (unknown project, issue type, field, ambiguous field name, link type or
  transition target); `POST /api/skills/jira-templates/propose` drafts one template per issue type
  of an existing project from its create metadata and the description headings most sampled issues
  share. Both read Jira with GET only and never write to Jira or the library; the lead edits and
  saves what is proposed through the skill routes.
  `POST /api/skills/jira-templates/options` supplies the Skills editor with visible projects, their
  native issue types and the selected type's create fields and workflow statuses, through the same
  authenticated Pod and bounded GET transport. The editor writes choices into the existing
  Markdown front matter. The YAML source remains editable for advanced rules. A binding returned
  after a save advances the open editor's saved revision and preserves any edits made in the meantime.
  A read for a project waits until its key has stayed unchanged for 300 ms, so a key typed into the
  YAML reaches Jira once; a project Jira does not know is an answer (404), not a client failure.
  While the YAML does not read as rules, the editor holds the last form that did, disabled, instead
  of removing it and reading Jira again. Choosing another project or issue type removes every
  binding line, so the next check binds afresh. Required fields resolve by the one contracts rule
  `resolveJiraTemplateFieldIds` (bound id, else exact id, else every same-named field) that the
  write gate and the report use; a reference the selected type's create fields do not resolve is
  marked as not offered, and a field a reference already names is not offered again. Transition
  targets are not marked: a target may name a transition rather than a status.
  The options read records only response status and counts on `skills.library.operation`.
- **Evidence.** `jira.template.metadata` records only matched, returned, omitted and unreadable
  template counts through the composing owner's existing Activity Log port; no template reference,
  field name, section title or body enters it. `jira.template.admission` (warn, stage `pre-approval` or `dispatch`) records the
  operation, the violation count and the closed rule ids under the write's correlation id. It
  never records a field name, section title, label or value; `ruleIds` is a closed vocabulary and
  the registration is pinned to the contract's `JIRA_TEMPLATE_RULE_IDS` by a test.
  `chat.tool-authority.operation` records a repeated guard's allowed decision once per correlation
  and phase until it changes (2026-11-03: a large report's unchanged decisions were 67% of a lab's log
  bytes); every refusal is written. `jira.field.admission` records a pre-approval refusal by Keiko's own field validation: the
  closed operation class `jira-write`, the SHA-256 `operationDigest` of the exact tool name,
  the refused count and the closed validation classes, never a property key or value. A refusal at
  dispatch also carries `stage=dispatch`, the closed `fieldClass` (`system`, `custom`, `other`), the
  `systemFieldId` only for a closed allow-list of system fields (never a custom field id) and the
  `templateViolationCount`.
  This log-only projection leaves the execution and approval identity unchanged. The skill
  library lines gain the actions `jira-template-list`, `-validate` and `-propose`.
- **Scope.** Comments carry no field state and are not governed; an assignment is an edit of the
  `assignee` field and is. Organization-wide
  distribution is the skill library's import and export. No fixed hierarchy or issue model is
  built in.
- **Templates are required to create, and govern every edit of their type (#4354, owner decision
  2026-11-13).** Creating an issue (`jira.create`, each item of `jira.create-issues` and of a
  `jira.draft`, a sub-task included) needs a saved template whose project and issue type (by name or
  numeric id, whatever the instance calls it) govern it, and the new issue must conform fully. With no
  library, no template for the type, or only `transition:<target>` templates, the gate refuses before
  any effect with the closed rule ids `template-missing` or `template-not-activated` (naming
  `PROJECT/Issue type`), and the guidance leads the person to Skills, "Propose from project" (the
  proposal from an existing project) to create one. Any plain activation (`create` or `edit`) governs
  both creating and editing the issues of its type; the word only records the era the file was
  written for, no stored file changes and nothing migrates. `transition:<target>` only adds rules when
  an issue enters that status, and a plain activation never governs a transition. An edit of an issue
  whose type has no template always works. Comments, watchers and votes are never template-checked.
  An edit that carries `project` or `issuetype` is refused before any request with the way out (Jira's
  Move, or create the issue again): the template is chosen by those two, so Keiko does not change them.
  **Attachments are not part of Release 1:** `jira.attach` and `jira.delete-attachment` stay in the
  code and the registry behind one switch (`JIRA_ATTACHMENTS_AVAILABLE`, `jira-release-scope.ts`),
  are not offered (Chat base set, discovery, describe, Coding) and are refused with a readable
  message and no request in the executor and its dry run; Release 2 flips the switch.
  **Retirement, named plainly:** the four legacy Jira write actions of
  `POST /api/atlassian-connectors/credentials/:authRef/actions` (`create-issue`,
  `update-issue-fields`, `transition-issue`, `add-issue-comment`) are retired in this change. The
  route answers each of them, for every caller and in every autonomy mode, with the closed denial
  `connector-write-denied` before any approval is created, any budget is reserved or any request is sent, and
  records one body-free activity record. Their executors are removed; `jira-write-actions.ts` keeps only
  the two shared bounds and the failure type the Confluence executors and the BFF's input validation
  still use. They
  created and changed issues with no template gate, had no caller in the product (UI, CLI, SDK, MCP,
  scripts) and used the Jira Cloud REST shape, which is outside the supported scope. The action names
  and their policy-class rows stay: the governed Jira tools map onto the same rows (`jira.create` is
  `create-issue`, and so on), and the contract types are removed only after Release 1. The Confluence
  actions of the same route are unchanged.
- **Templates are matched by id where the product can bind them, by name where it cannot (#4354).**
  Jira Data Center localizes per user: in a German profile the system fields (41 of 55 measured on 10.3),
  the statuses, the transition names, the resolutions and the issue types are German, while link types,
  priority names and custom fields were not in the lab. A template types its names once, in its
  author's language. The product therefore resolves what Jira localizes to its stable ids in
  the author's own view of the project (`POST /api/skills/jira-templates/bind`, called by the Skills editor
  after every save of a Jira template, and again once a Pod is available when the first save found none; the
  button stays as a re-check) and writes them into the template's front matter. **By id:** the issue type
  (`issueTypeId`), the allowed parent types (`parentIssueTypeIds`), every required field, system or custom
  (`requiredFieldIds`, aligned to the typed list), the parent-link field (`parentFieldId`), and the target of
  each status-bound transition rule (`transitionStatusIds`, the id of the status; Jira keeps that id under
  every profile language). An entry that did not resolve is written as `none` and that one entry is matched by
  name. **By name, because nothing stable answers it:** link types, priorities, labels, section and summary
  text, the project key (language independent already), and a transition typed as a transition id (an id
  already). The file stays a plain Markdown document and the binding travels with an exported copy.
  Validation and binding supplement an unresolved field name with the selected project/type's bounded
  create metadata, using the write gate's field-catalog merge. Data Center omits `parent` from `GET field`;
  its localized name (for example `Übergeordnet`) is supplied by Sub-task create metadata. If that needed
  read fails, fields remain explicitly unchecked. A re-check fills newly resolvable `none` field slots
  while preserving existing bound ids, including under another profile language (#4390). Validation
  records catalog/finding counts and binding records its update count on `skills.library.operation`.
  **The binding is in force only for what it was resolved from:** `jiraBinding` is one digest (version 2) over
  the Jira's identity (a digest of its normalised base URL), the typed names and every written id, and the
  single source of templates (`jiraTemplateForInstance`) drops a binding whose digest no longer matches
  (another Jira, an edited typed name or id), so that template is matched by name again; ids without a digest
  or with counts that do not align with the typed lists are no binding at all, not a parse error. One matcher
  (`jiraTemplateIssueTypeMatches`, `jiraTemplateParentEntryMatches`, `jiraTemplateBoundFieldId`,
  `jiraTemplateBoundStatusId`) decides for the gate, the report, the settings validator and the
  offered-template metadata. A gated write is refused with the closed rule `template-binding-unresolved` when
  a template of its project that is matched by name names an issue type nobody sees in this Jira (a name in
  another profile language), and likewise a transition beside a template that governs this very issue (its
  type matches by the one matcher; a template of another type is not this rule's business) and has a
  transition rule that nothing explains: a target counts as explained when it is bound to a status id, is
  the name or the id of one of the transitions THIS issue offers now (a numeric target is a transition id
  only where the issue offers that id, never assumed), or is a status name of the project; the normal
  matching then decides. Only a target that is none of these could belong to another language, and a
  transition must not pass unchecked on that doubt. The
  refusal names that template and the two ways out (write the name as this Jira shows it and save the
  template, or have the author check it against Jira), and the bind route's 422 says the same. A template that
  is bound for this Jira whose bound id is no type of the project is **dead**: it governs nothing and blocks
  nothing, and the template list says so; a bound field id the instance no longer has is `field-unavailable`,
  never satisfied, and a bound status the project no longer has makes the transition rule dead. When Jira's
  project read lists no issue types (or more than the gate reads), the unresolved rule cannot be judged and the
  write goes on, as before, but the decision is recorded on `jira.template.admission`
  (`gateFacts: ["type-list-unavailable"]`). The unreadable status list is the one case where a transition
  rule typed in another language is not applied: a Jira that cannot list statuses would otherwise block
  every transition of every template, so the transition goes on, and the log shows it
  (`gateFacts: ["status-list-unavailable"]`); a numeric target that is no transition id of the issue is
  still refused, as it needs no status list. When
  several templates govern one write, every one of them must be met: each violation carries its
  template's place (`#N`), a rule that several of them require is named once (by the first), and the
  guidance says so. The template list marks the templates that share a type by the same rule
  (`jiraTemplatesShareIssueType`, over each template as it governs the caller's ready Jiras), so list and
  gate cannot disagree. A report issue record without a type id is
  neither covered nor uncovered by a bound template: the report says the check is unavailable instead of
  counting it "without template".
- **Write-path inventory (#4354).** 224 mutation operations. Every operation that creates or changes
  the fields or relations of an issue reaches `gateJiraMutationByTemplates` through the managed
  executor `executeJiraManagedMutation`, the only production caller of which is `mutationTool`
  (`jira-managed-tools.ts`), shared by Chat and by the Coding Workbench Jira Pod in every autonomy
  mode (the gate sits below the modes). Operation to gate call site: `jira.create`, each item of
  `jira.create-issues` and `jira.draft` (`createTemplateGate` in `jira-managed-mutations.ts`);
  `jira.edit`, `jira.transition` (`admitFieldMutation`); `jira.assign` (`admitAssignment`);
  `create-issue-link`, `delete-issue-link` (`jira-managed-issue-link-mutations.ts`); the four remote
  link operations (`jira-managed-remote-link-mutations.ts`); `create-reciprocal-remote-link`
  (`jira-managed-reciprocal-link.ts`); `create-worklog`, `update-worklog`, `delete-worklog`
  (`jira-managed-worklog-mutations.ts`, `jira-managed-worklog-delete.ts`); `sprint-move-issues`,
  `backlog-move-issues`, `epic-move-issues` (`jira-agile-membership.ts`); `epic-update`
  (`jira-agile-mutations.ts`); `epic-remove-issues`, `rank-epic`, `rank-issues`,
  `set-issue-estimation` (`jira-agile-planning-admission.ts`). 13 operations change issues in bulk or remove
  them under the rule-impact gates (`gateJiraBulkReferenceChange`, `gateJiraSchemaRuleImpact`):
  `sprint-update`, `delete-sprint`, `replace-sprint`, `delete-component`, `merge-version`,
  `remove-and-swap-version`, `delete-issue`, `delete-project`, `delete-issue-type`,
  `update-issue-type`, `delete-custom-fields`, `delete-link-type` and `update-link-type`. They refuse
  when a saved rule names the field they re-reference or the issue they delete, and they never write a template-governed value into an issue. Four operations
  have no template check because they change no governed field: `archive-issues`, `archive-issue`,
  `restore-issue` (archive state) and `move-subtask` (position among siblings). Not template-governed,
  by reason: comments, attachments (off), watchers, votes, notifications and entity properties carry no
  field a template describes; the 172 administration operations (projects, versions, components,
  workflows, schemes, users, groups, filters, boards, screens, instance, cluster, avatars) touch no
  issue field. In Chat the same pipeline also runs as a dry run before any approval is asked. The
  Coding Workbench raises its approval in OpenCode's own permission hook: when the autonomy mode
  would ask the human about a write of the run's bound Jira Pod, the composition first calls the
  Pod's `preflightWrite` (`checkJiraManagedMutation` with the template library, logged as stage
  `pre-approval`), and a refusal becomes the model's deny message with the closed policy outcome
  `template-refused`, so no card is raised for a write that cannot proceed. In Full access nothing
  is asked and the dry run is skipped. A dry run that cannot complete decides nothing: the card is
  asked and the executor gate refuses afterwards. The executor gate stays authoritative everywhere.
  `JIRA_TEMPLATE_GOVERNANCE` (`jira-template-governance.ts` in `keiko-contracts`) classifies every
  registered mutation exactly once (`create`, `create-batch`, `draft`, `edit`, `transition`,
  `bulk-impact`, or `not-governed` with a closed reason) as a `Record` over the operation union, so
  an unclassified operation does not compile; archive, restore and `move-subtask` (which
  reorders the subtasks of one parent and never reparents) are named there as `issue-lifecycle`.
  A template skill that no longer parses refuses every governed write and names the skill in the
  refusal; it is repaired in Skills. A `transition:<target>` activation compares the target status
  name Jira reports, so an instance in another language (German "In Bearbeitung") needs the
  localized name in the template.

**Deterministic project report (#4181, 2026-10-31).** `jira.report` is a tenth read tool (low risk,
`issue-tracker.read`) and the one place where Keiko, not the model, produces project numbers. For a
project (`projectKey`), a JQL scope (`jql`) or both, the connector pages Jira's search to
completion itself and computes, as plain arithmetic over what it read: issues per status category
and per issue type and status name, own estimates done/total/remaining, unassigned and overdue open issues, progress per
container (an epic, or any root issue holding non-sub-task work; hierarchy comes from `parent`,
from app-defined fields the instance lists with an opaque value shape — schema type `any`, a custom
type, no Jira system role — whose values are issue keys on the issues read, or from caller-named
`parentFieldIds`. No field id, app or plugin type key is ever named in code, so an instance whose
hierarchy app uses other type keys reads identically. Every candidate is read: there is no cap on
their number, and a field list too long for one request is split across requests of at most 4000
characters of field ids, merged by issue key. Only an observed nonempty value other than an issue
key or an object carrying one disqualifies a discovered field and retracts its earlier proposals.
An omitted field or an empty value leaves the other issues' proposals intact. Caller-named
`parentFieldIds` always keep their mapping. A discovered field the caller did not name still rests
on the shape of its values alone, however consistent: the report counts such fields that supplied a
parent as `hierarchy.inferredFieldCount` and states in the summary, the Markdown export, the Jira
comment and the report card that the relation is not verified, instead of asserting it), epics without members (a container is an
issue of a type that holds work for another issue and is never held itself, so an empty epic is
found without reading an Epic Name field; a scope in which nothing holds work — only new empty
epics, or a JQL that leaves out their children — cannot tell a container from a standalone issue,
and the report states that as `coverage.containerRoles: unobserved` instead of listing no empty
epic), issues without an
epic or parent (orphans; an issue link rescues an issue only when it reaches a container), the
fields the instance requires on create per issue type from current create metadata (rule
`required-field-empty`; project scope only), the deviations of the shared template checker when
one is active (`UiHandlerDeps.jiraReportChecker`, #4177; the report asks for the checker's fields
in the same reads and never interprets a template; the Jira connection's template source — the
one the write gate reads — builds the checker, so the report and the gate cannot disagree. The
report judges each issue as the state its next edit would leave. The templates that define an
issue's structure apply, which are those activated on `create` or on `edit`: the template the
product itself proposes is activated on create only, and a lead who evaluates existing issues
against it expects the issues that predate it to be named (lab S11, 2026-11-01; this amends the
earlier rule that only edit templates apply, so the report is a superset of the edit gate for a
create-only template and names an existing violation without blocking any write). A template
activated only on a transition is a definition of ready for that step and never applies to the
report. Each deviation also carries the template element it concerns (`details`, `ruleId: subject`
such as `section-missing: Abgrenzung`; a field is named by the instance's own field name), taken
from the template and never from an issue's text; an unreadable library, or a name that cannot be resolved because the instance's
field list was not read, makes the report incomplete with reason `template-unreadable` and
compliance `checker: unavailable` instead of zero deviations), and coverage of declared `requirementIds`
(an issue can name the exact identifier in its summary, description, a bare label or a
`keiko-req-<id>` trace label. An exact declared literal label takes precedence when
both meanings are possible. In prose the exact token takes precedence over interpreting a
final period as punctuation. Coverage includes descendants and, for containers, linked issues).
**Estimate field selection (#4321 C4, 2026-11-08).** An explicit `estimateFieldId` wins.
Otherwise, a project report reads its Agile board configurations with the existing item bound
and worker-pool concurrency bound. A board field is eligible only when the project's create
screens expose that numeric field; `timeoriginalestimate` requires `timetracking` on the screens.
One consistent eligible board field wins. If the boards have no consistent usable field or their
configuration cannot be read, the report selects a unique numeric Story Points field from the
project's screens, then screen-backed `timetracking` as `timeoriginalestimate` in seconds.
A global field name alone does not establish applicability. Without an applicable field, or when
the board inventory exceeds its bound, the report records a closed unavailability reason and
`estimate: null` and per-type `estimated`/`unestimated` of `null`, never invented zero totals or an
invented unestimated-issue count (#4356: with a selected field, `unestimated` counts every issue
without a numeric estimate, an issue of a type that carries no estimate field included; the project
figure and the per-type counts use that one test and sum). Cancellation
and denied effect admission still stop the read. A JQL-only scope without a project preserves the
original-time-estimate default in seconds. The summary and card name the selected field; model
figures, exports and the report comment disclose unavailable estimates. The existing
`atlassian.jira-report` line records `estimateSource` (`explicit-field`, `board-configuration`,
`project-screen`, `time-tracking`, `time-tracking-fallback`, `field-fallback`, `unavailable`) and an optional closed
`estimateUnavailableReason`, with no field id or display name.

**Complete and truthful reports (#4356, 2026-11-13).** Seven rules keep a figure from
overstating what Jira allowed Keiko to read.
(1) *Estimate applicability.* The report requests the selected estimate field for every hit, but
Jira leaves a field out of a hit for two different reasons: the issue's type is outside the field's
context (by default Story Points on a Bug or Task), whether or not any create screen lists the
field, or the account does not get it. The first is an unestimated issue; only the second makes the
read incomplete (`omittedFields`, reason `read-failed`, failure `permission`; an unreadable
estimate never becomes a complete zero, an explicit `null` stays unestimated and a numeric zero is
a measured zero). Keiko decides from the create metadata it already reads per issue type
(`estimateByType`): an omission hides a value when that type's create screen lists the field, or
when the metadata read was partial, denied or failed. When only another type's screen lists it, the
type does not have it. When neither settles it (no screen lists the field, as in a report without a
project, or the metadata does not name the type), Keiko asks whether Jira delivers the field in the
omitting issue's project: a hit of that project that carries it, even empty, or else one probe of
that project for an issue that holds a value (`cf[N] is not EMPTY`, custom fields only; activity
`estimateProbeCount`). The answer holds for that project only. A probe that gets no answer is a
failed read with its own cause, retried like a page, never a statement about permission. If Jira
refuses to search the field (HTTP 400, as for a field hidden from the account) or shows it nowhere
in that project, the omission counts as hidden. So in a project where nobody has estimated yet, a
report that reaches a type without the field before any hit that carries it stays incomplete. Only a
custom field is vouched for this way, and a project and type pair whose hit has carried the field
counts a later omission as hidden. Only the independently measured prefix is kept when a later page
withholds the field.
(2) *An incomplete report says so first.* `report.figures` of an incomplete report opens with one
`INCOMPLETE REPORT: <read> of <total> issues were read (<closed cause>)` line that states every
figure below covers only the issues read; a complete report is unchanged. The export, comment
and card already carry the status; an unavailable estimate stays `unavailable`, never zero.
(3) *Epic scope.* `epicKey` is an additive scope (activity `scopeKind` `epic`), combinable with
`projectKey` and `jql`, which it never widens. Keiko addresses the Epic Link field by its id,
resolved from the instance's field list through Jira's own schema key
(`com.pyxis.greenhopper.jira:gh-epic-link`) as `cf[N]`, never by a display name that an instance
may localize or rename. The Epic and its members are read through `key = E OR cf[N] = E OR parent
= E`. A field list that holds no such field (an instance whose Epics are parents) is read by
`parent` alone and the scope says `epicLink: absent`; an unreadable or ambiguous field list, or a
clause the instance refuses, is an initialization failure and ends the report incomplete after the
bounded retry; it is never read by a narrower clause. No single JQL clause names the sub-tasks of
an Epic's members, so Keiko reads the members that can hold sub-tasks first and then selects their
sub-tasks with `parent in (<member keys>)`, in as many queries ("windows") as the 2,500 character
bound of one GET requires; the windows are read one after another, an issue selected twice counts
once, and the total is the sum of the windows' totals less those duplicates. The scope states the
clause that selects the Epic and its members (`scope.jql`), the member count and the digest of the
member keys (`epicMemberCount`, `epicMembersDigest`), which is what a reader needs to reconcile
the sub-task windows. The member read is complete or it is not a success: pages must start where
asked and hold no more than the total leaves, an empty page before the stated total, a total that
changes between pages, a repeated key and an enumerated count other than the total end the report
incomplete (`read-failed`, or `scope-changed` for a moved list). Inside one window a repeated key
still ends the read as `scope-changed` (a drifted offset); only a key an earlier window selected
counts as a duplicate. A field list cut at its bound is unreadable, never "no Epic Link". An Epic that is not visible fails as `not-found`, one beyond 10,000 members
as `bounds-exceeded`; neither becomes an empty or silently narrowed scope.
(4) *Derived requirement handles are reported beside the headline.* A `DRV-` handle is detected
from a statement without an identifier, so a context sentence that contains an obligation phrase
can become one. With explicit requirement identifiers in the documents the coverage figure counts
those only; the derived units are reported beside it (`coverage.requirements.derived`, with their
own covered and uncovered counts and their names), never mixed into the headline and never
dropped. A document with no explicit identifier has the derived units as its requirements and they
form the figure as before. The rule is deterministic and needs no language detector. A derived
handle's name (section and the start of its statement, redacted like other model-visible content)
is untrusted document text: it is neutralised as data (control, format and line-break characters,
markup and the report's delimiters removed, at most 120 characters) and rendered as one quoted
value, `id;"statement"`, under a header that calls it data and never an instruction. It appears in
`report.figures`, on the requirement section page (`derived: true`, `label`), in the Markdown
export, in the CSV (kind `derived-requirement`, name in the `summary` column); the Jira comment
carries identifiers and counts only.
(5) *Per-type estimates.* A type whose create screen carries no estimate field reads
`estimateField: "not-carried"` in `progress.byType` beside the unestimated count, only when no
issue of the type holds a value (a value on such an issue still counts in the sums and the type is
not flagged), so the answer can
say "not estimable" where an issue type that carries the field has issues nobody estimated yet.
(6) *The estimate figure never says zero for one field while another estimate field in use
holds values, without saying so (2026-11-13).* The same search that reads the configured field
also reads one alternate estimate field, never a request per issue: native `timeoriginalestimate`
beside a custom field, and the project's unique numeric Story Points screen field beside time
tracking. After the last page, on the issues read: when the configured field holds a value on at
least one issue it stays the figure, and when the alternate also holds values one line names it
(`scope.estimateAlso`: field, issue count, total, the hours computed once in the figures from the
seconds); when the configured field holds none and the alternate does, the alternate becomes the
figure under the closed source `time-tracking-fallback` or `field-fallback`, the configured field
is named as unused (`scope.estimateConfigured`), and the per-type `not-carried` flags are not
evaluated for the fallback field, which the sentence says; when neither holds a value the figure is
as before (zero estimated, every issue unestimated). A field the caller named
(`estimateFieldId`) is never replaced, only accompanied; a withheld configured field still ends the
report incomplete; an alternate a hit omits is simply no value. The sentences carry counts and
neutralised, quoted field names only, appear in `report.figures`, the Markdown export and the
comment, and the Activity Log records only the closed source value.
(7) *A continuation may repeat its scope.* A call naming a `reportId` takes `reportId`, `section`,
`startAt` and `maxResults` and may repeat `projectKey`, `jql` or `epicKey`. The invariant is that a
continuation can never change a report's scope: a repeat is accepted only when each supplied value
equals, character for character, the scope the report was started with, and then answers exactly
like the call without it; a different value, or a scope the report did not have, is refused as
`invalid-input` naming the argument with a plain-words message. Owner binding, bounds and every
other refusal are unchanged.
Known limits: derived ids are salted by the document's identity, so the same text in two formats
gets two derived ids (explicit ids are identical); a statement cell without a modal verb yields no
unit for a row without an identifier; an Epic report does not follow sub-tasks of sub-tasks;
board and sprint scope belong to the Agile surface and no history is invented.

`requirementsFromPods: true` makes Keiko list the requirement identifiers of the Chat's
Knowledge Pods itself (the read `knowledge.requirements` serves; stable derived `DRV-` handles are
listed with the explicit ones, because an issue can name them in a trace footer or `keiko-req-` label
and leaving them out would shrink the coverage denominator) and merge them with any `requirementIds` the model named, so a model with a
small window never copies dozens of identifiers into a call. A Chat without a readable list, a Pod
that is not ready, a cut list or more than 1000 identifiers is refused as
`requirements-unavailable` with a plain-words `message` that names the fix (pass `requirementIds`
yourself); no report is started.
The model supplies scope and options only and narrates the result; the digest of the report
excludes read timing so the same Jira data always yields the same digest.

Estimates use the selected field's unit: original time estimates are seconds, while numeric
custom fields keep their own unit. The report, exports and tool description state the unit. Overdue is judged on an explicit UTC date (`asOf`, default the day of the first call),
recorded in the report and in the digest, which also covers a hash of every export row. Lists sort
by Unicode code point, never by locale.

A read is never silently partial and no absence is read as a value. A search page counts only with
Jira's own pagination coordinates (a non-negative integer `total`, a `startAt` equal to the offset
asked, no more issues than the total leaves); otherwise the read ends `read-failed` with failure
`malformed-payload`. A hit that leaves out a field the report requested (the assignee, a field
required on create) ends it `read-failed` with failure `permission`: Jira states a missing value as
`null`, so an omitted field is evidence the account could not read. A create-metadata page ends its
collection only by `isLast` or a reached total, and the two must agree: a page that calls itself
last without reaching a total it states, or that states a total that is not a count, is malformed,
as is an empty page without either statement. A rule's
count is the number of issues that break it, once each, however many fields or template elements
they break (`deviationCount` counts every deviation). Labels are kept whole: the trace and the
requirement identifiers are read from them and the memory budget below charges each one. The page size adapts to the 256 KiB transport cap (a truncated
body halves it; a single issue that still does not fit ends the read as `issue-too-large`); the
result of a call is `reading` (with `issuesRead`/`issuesTotal` progress and `reportId`, to be
called again), `complete`, or `incomplete` with a closed reason (`read-failed`, `scope-changed` —
the total moved, an issue repeated, or the page that starts at the last issue read did not begin with it (that start proves nothing was inserted or removed before the cursor) —, `memory-budget`, `issue-too-large`,
`template-unreadable` — the compliance section was not evaluated). Each call
reads for at most 60 s under its own report-page budget (15 s until the 2026-11-24 owner decision); the internal managed host honors the
validated tool duration within the native timer ceiling. There is no issue-count limit.
Hierarchy discovery and the create-metadata rules are fetched before the first page; when either
cannot be read the next call asks again and a second failure ends the report as `incomplete`
(`read-failed`), never as a complete one with silently missing rules. A failure carries a closed
word (`invalid-jql`, `auth`, `permission`, `not-found`, `rate-limited`, `timeout`, `unavailable`,
`malformed-payload`, `bounds-exceeded`) beside the reason. A caller clause must have balanced
parentheses outside quoted strings and, without a `projectKey`, must contain more than ordering, so
it can neither escape the project scope nor read the whole instance. Report reading sessions live in memory,
bound to the Chat (or, for a Coding run, the Pod binding) that started them and to the Jira
instance and credential identity they were started with (a resume against another is refused as
`connection-changed`). They expire after four idle hours (an export does not renew that), one owner
keeps at most four and the owner holding the most is trimmed first beyond the shared byte budget, so
one Chat cannot push out another's reports. Finished Chat reports also retain their server-rendered
Markdown and CSV files in the existing UI SQLite store (#4390, 2026-11-16). Their original Chat
foreign key, report identity and content digest bind the files; deleting the Chat or project
cascades to them. The existing content policy projects them before storage and again on download,
so a newly configured credential cannot leak through an older file. The artifact store uses the
same four-per-Chat and 768 MiB total bounds, charging UTF-8 bytes and trimming the largest owner
first. Its four-hour expiry follows the report's last tool use; downloads and restarts never renew
it. Only finished download files survive a restart, not partial reads, Jira connections, grants,
approvals or remote execution authority. The card's downloads therefore survive a same-store
restart within their lifetime without reopening Jira. The existing `atlassian.jira-report` line
records `phase=retain`, a retained report count and a closed failure on storage refusal; exports
state only the closed source `memory` or `retained`, never file text, scope or issue keys.
One report may hold 192 MiB of derived records, charged
at a realistic per-issue cost that includes the build peak; beyond it the read ends as
`memory-budget`. Tool results cap every per-requirement and per-epic list at 25 entries with its
true total beside it; the exports carry everything. The CSV starts with a byte order mark so a
spreadsheet reads it as UTF-8; the Markdown escapes every Markdown and HTML metacharacter in Jira
text and collapses line breaks. A report never states a figure Jira did not state: no zero for a
missing remaining estimate, no estimate columns where no estimate field applies, and a failed read
of the working day is named as such. Person days use the hours per day of Jira's time tracking
settings. A sprint history (`sprintBoardId`, `sprintCount`, at most 12 closed sprints plus the
running ones) states each sprint from the tickets' change history; a ticket moved out before the
sprint ended is in none of its figures. The bounded result carries the summary
(15 entries per list), `reportId` and `figures`: every count per issue type and status, every
container's issues and done issues, and the estimate totals (with hours beside the seconds of the
default estimate) as plain `;`-separated lines derived from the computed report, so a model that
quotes a line states exactly what the report holds instead of reshaping JSON (lab S10, #4181 AC2; a
list beyond 300 lines, or beyond what fits the tool result's 65,536-byte string bound in UTF-8,
says how many it left out); the full lists are paged through `section` (`statuses`,
`epics`, `deviations`, `orphans`, `uncovered`, `requirements`, `assignees`, `sprints`) and `section: "comment"` returns the
exact numbers-and-keys text for `jira.comment`, so posting the report stays a normal approved write.
In a report turn or Workbench run the connector checks a comment with figures against that computed
text before dispatch, including edits and Full access (#4235). It renders the body again from the
owner's complete report on the current connection. A mismatch is a local field refusal. The model
can fetch the comment section and submit its exact text. This keeps the reviewed arguments, journal
digest and dispatched body in agreement. The current report id stays private to the turn or run.
Follow-up messages use the owner's newest retained report until another report is selected.
The existing provider result and mutation journal record the refusal without the figures.
A section page the model does not size is the largest one (100 entries), and every page is cut
before the entry that would take its items past half of the tool's result bound; `nextStartAt`
continues from there. Each further page is another model round over a growing context: in lab S12
(2026-11-02) Qwen paged a 41-row coverage list as 15 + 25 rows, never read the last row and reasoned
until its output was exhausted. The `section` line of `atlassian.jira-report` records
`sectionItemCount`, `sectionItemTotal` and `sectionByteFitted`.
Every section page keeps the `progress` and `exports` envelope of the summary, so the Chat report
card shows the status, an incomplete report's warning and both export buttons for it too.
A new report may name the `section` (with `startAt`/`maxResults`) it wants; once the report
completes in that call the page is returned with the `reportId`, otherwise the call reports
`reading` as before. Every section page also carries `report` with only the report's identity:
`digest`, `generatedAt` and `completeness`. A model that asks for the comment on its first call
never sees the summary (lab S13 of epic #4173, 2026-11-01), yet the posted text must still be
traceable to one report version and its exports, and an incomplete report must remain visible. An `invalid-input` refusal lists `invalidArguments`: the argument names to fix
(unknown or invalid ones, or `jql`/`projectKey` when a new report names no scope), never their
values, so the model can correct the call instead of abandoning the report (lab S10/S11, #4181).
Because a weaker model picks the wrong tool when its description is the only steering (lab S11/S12:
45 `jira.issue` reads and no report), the tool description opens with the questions it answers, the
descriptions of `jira.search` and `jira.issue` point to it, and the grounded tool-turn guidance names
it for progress, template compliance and requirement coverage across a project.
`GET /api/atlassian-connectors/jira-reports/:reportId/export?chatId=…&format=markdown|csv`
renders the stored report (the model's prose is never the source) for the browser's own download;
CSV neutralizes spreadsheet formulas. Evidence is `atlassian.jira-report` (phase, status, closed
reason, scope kind, counts including `invalidArgumentCount` on a refusal, how the parent relation
was found — `hierarchyDiscovery` `complete|unavailable`, `hierarchyFieldCount` candidates and
`hierarchyObservedFieldCount` fields that held a parent, `hierarchyRejectedFieldCount` fields shown
to hold none, `hierarchyInferredFieldCount` observed fields the caller did not name — and rule ids; never scope text, keys, summaries or report content) beside
the existing `atlassian.action.outcome` line for the call.

**Template coverage and list continuation (#4181, 2026-11-01).** "No deviation" only describes an
issue something judged. The template checker therefore also reports whether at least one template
of the issue's project and issue type applies (`covers`, the same matching as the write gate), and
the report's compliance counts `issuesChecked` as the issues a template judged when the checker is
`applied` (`issuesJudged` is the separate denominator of every deviation count: the issues a template
or the required-field rules of their type judged, so "N of M issues deviate" never exceeds 100 %), with `issuesWithoutTemplate` and `withoutTemplateByType` (largest first, then by name)
for the rest, so a lab project whose Bugs and Sub-tasks have no template no longer reads as
181 compliant issues. With `none` every issue is without a template and `issuesChecked` is the
issues read (only required-field rules could have judged them); with `unavailable` coverage is not
told (0 and an empty list) and the report is incomplete. The per-issue flag `templateJudged`, the
two counts, the Markdown export and the Jira comment text carry this, and the digest covers it. A
summary list cut at 15 entries (or 60 statuses) now names its `section` and `nextStartAt`, the
offset `jiraReportSectionPage` continues from, instead of leaving a weaker model to guess (lab S11:
an answer after 40 of 46 deviating issues). Lists shown whole carry neither; caps are unchanged.
One table is never handed over twice (#4356, 2026-11-14; contract change to the summary shape): where
`figures` states a table in full (type and status rows, epic and container rows, assignee rows, the
uncovered requirements and the uncovered derived units), the summary lists it only when the whole table fits
under its cap (15 entries, 60 statuses); a larger one is `{ total, section, nextStartAt }` with no
`items`, the pointer where the section pages it. A cut copy beside the complete lines read as "the
list": in the lab a model quoted 15 of 37 epics from it and went on as if that were all. Lists that
`figures` does not state (deviations, orphans, epics without members, covered requirements) stay
cut windows with their pointers, and the section views page exactly as before.
A complete summary also carries `comment: { section: "comment", use }`, the one sentence that says
the text to post as a Jira comment is that section's, verbatim, and not the figures (lab S13: asked
for the comment text the report computed, Gemma posted `report.figures`, which names no digest). The
pointer sits in the result the model reads; the tool description does not grow.

**Complete, traceable requirement derivation (#4179, 2026-10-31).** Grounded Q&A keeps its ranked
excerpts for ordinary questions, so a request for _all_ requirements of a specification would
silently miss some. No keyword rule decides when that matters: the model asks for the full list
through a deterministic read tool, `knowledge.requirements`, hosted by the existing governed Chat
tool catalog (the `jira-chat` profile) next to the Jira reads. The tool reuses the catalog's schema
admission, call budget, cancellation, transcript reservation and continuation fitting; it adds no
retrieval, citation or tool subsystem. Because the catalog is the Jira catalog, the tool is offered
to a Chat that has a Jira binding; Knowledge-only, folder and hybrid Chats are unchanged. The
model learns that it needs the tool from two facts, never from a keyword rule on the question. The
grounded tool-turn guidance states that the supplied evidence is ranked excerpts and that a task
covering every item of a document reads them all with an offered tool. When the Chat's Pods hold
more detected requirements than the sent excerpts mention, one more sentence names both counts and
the tool; the per-turn inventory read is the one the tool reuses. The live lab showed why: with the
guidance alone, a model still listed 13 of 41 requirements from the excerpts; with the counts it
paged the tool and listed 41 of 41. `chat.grounded-tool-round.completed` records both counts
(`requirementUnitCount`, `excerptRequirementCount`). The guidance replaces redundant wording, so the
mixed Jira/Data overflow pin keeps its budget. An answer built from tool results carries no excerpt
markers; the optional citation repair runs only while a synthesis attempt slot is free and otherwise
keeps the completed answer instead of failing the turn. Citation repair requests bounded marker
insertions through the same admitted, turn-metered model port; it advertises no tools and never
re-enters the catalog/binder loop. It preserves the completed answer unless the locally checked
insertion plan adds supported markers without changing the prose. Unexpected returned tool calls
are refused with their usage retained. The original input/output, deadline, readiness, current
authority, physical-attempt and spend grants remain binding; an admission refusal keeps the
completed answer. Existing answer-details and gateway admission evidence records the disposition
without answer or tool-result bodies.
`search.citations.reconciled` records the outcome in `citationRepairDisposition`
(`rejected-truncated` for every interrupted repair, `rejected-uncited`, `applied`,
`skipped-budget`, `not-needed`).

- _Authority._ The tool is a read: the current Chat authority admits it, exactly as it admits a
  grounded answer over an attached Knowledge Pod. No Jira read grant or consent is involved, and
  the tool never reaches Jira. The scope is the Chat's attached Pods (plural scope list first);
  indexing, stale, error, not-ready and policy-denied Pods are refused with a closed reason, as a
  grounded answer would refuse them. Document text is redacted with the Chat content policy before
  it reaches the model.
- _Inventory._ `keiko-quality-intelligence` derives, deterministically and without a model, the
  requirement units of each document in document order: identifier, title, priority, acceptance
  criteria (`<id>/AC<n>`), section path, source span, closed quality findings and a content digest
  of the normalized content only (no location, format or inventory version). The digest covers the
  complete statement and every criterion; the 4,000-character clip is presentation only, so a
  change after it still moves the digest and the revision label. A statement key (`Anforderung:`,
  `Description:`, ...) and the middle dot a slide uses to join the fields of a record on one line
  are presentation, not content, so a conversion of the same specification keeps its digests.
  An explicit identifier
  follows `[A-Z][A-Z0-9]*(?:[-_][A-Z0-9]+)*-?\d+` (`LH-001`, `R-12`, `REQ-FUNC-001`, `REQ_003`);
  technical tokens (`HTTP-2`, `AES-256`, `ISO-27001`, `UTF-8`, `SHA-256`, `TLS-1`, ...) are reserved
  data, not requirements. Candidates are headings, strong lines (bracketed, separated), table rows
  with an id/statement/priority column, rows of a table extraction (`Sheet!2: ID=FR-1 | Titel=Foo`,
  `Table row 2: ...`; the identifier is the column the header names as such, or else the first cell;
  the lines of a multi-line cell read as separate criteria; the sheet name is read up to its first
  colon, so `=`, `|` and `!` in a name are legal; a blank line ends the table, because no parser
  writes one inside a row), and, in HTML and slides, recorded section headings; a
  heading needs a body or a second identifier of its prefix. Priority, criteria, metadata keys and
  modal verbs are data in several languages (DE, EN, FR, ES, IT) and extensible through the
  vocabulary, never code branches. A definition with a body wins over a table-of-contents mention of
  the same identifier; two different bodies under one identifier in one document are reported as
  conflicting, never merged. A sentence with a modal verb on the line of the identifier
  (`FR-1: Das System muss X speichern.`) is that requirement's statement and body; a plain title
  stays a title. Every document parser follows one block contract in its stored text: a
  blank line ends a block, only the items of one list and the rows of one table stay on adjacent
  lines, a table row holds no blank line, a PDF heading is a block of its own and a paragraph running
  over a PDF page break stays one block. A unit ends at the next heading or section boundary, wrapped
  paragraphs are merged, and an extractor-flattened HTML block is read from its inline keys. Under
  this contract a requirement's statement, key lines and criteria are separate blocks in every format,
  and flat text has no recorded headings, so a blank line does not end a unit when an unfinished
  sentence goes on behind it, the next paragraph leads into a key line, or criteria or further prose
  of the unit run on ahead of the next unit. An unrelated paragraph behind the last unit stays out, and
  a short line without a closing mark counts as a chapter heading ahead of the next unit or behind the
  block's closing field (lab corpus as PDF, 2026-11-03: a requirement crossing a page lost its priority
  and criteria to a phantom unit `Priorität: Soll.`, and chapter headings ended up in the statement
  before). A statement with a
  modal verb and no identifier gets `DRV-<8 letters>`, the SHA-256 of the document identity and the
  normalized statement (plus an occurrence index for exact repeats), so it survives insertion and
  renumbering and is not shared between documents. Such a statement names its subject (ISO/IEC/IEEE
  29148): one that opens with a personal obligation phrase is a checklist fragment, not a
  requirement (lab S14, 2026-11-01: the Jira structure guide's "- Muss dem Epic der Anforderung
  zugeordnet sein" was reported twice as an untraced requirement). Impersonal phrases that carry
  their own subject (`il faut`, `è necessario`) may open one, and so may a conditional clause with
  its own subject and predicate whose main clause states the obligation (`Should a connection fail,
  the gateway must retry the request.`, `Sollte die Verbindung abbrechen, muss das System den
  Vorgang wiederholen.`); those lists are vocabulary data too.
  A compound such as `Soll-Ablauf` or `must-have` and the result line of a calculation (`= 12 EUR`)
  state no obligation. A table with a statement column and no identifier column yields such a unit
  from each row whose statement cell states an obligation, with the row's title, priority and
  criteria; a row holding only criteria extends the row above it. A statement cell without a modal
  verb yields no unit, because a description column looks the same and a glossary must not become
  requirements.
  A lone priority word in a statement column is a rating, not a statement.
  The same specification yields the same
  identifiers, titles, priorities, criteria and digests from Markdown, plain text, HTML, Word,
  PowerPoint, PDF and Excel extraction (`requirement-inventory-formats.integration`,
  `requirement-parser-contract.integration`, and the lab corpus through the production parsers in
  `jira-lab-corpus-requirement-parity`, PDF included). A PDF is rebuilt from its layout, so wrapped
  lines and a paragraph over a page break are joined and repeated page headers and footers are
  removed; where the layout gives no evidence a line stays a line. Scanned documents (OCR) are not
  read. The result is a set of
  _detected units_, never claimed to be complete: the detector can miss or over-read, and says so.
- _Reading._ The tool takes `{ view?, documents?, query?, ids?, priorities?, cursor?, limit?, reportId?, projectKey? }`.
  Units are paged in document order under an item bound (25, at most 50) and a byte bound (24,000
  bytes) that fit a 32k-token model; statements, criteria and findings are clipped, never silently
  dropped. Every page states honest totals: detected and matched units, documents scanned,
  documents not text-extracted, documents and units omitted by the collection bounds (64 documents,
  4M characters per document, 16M in total, 5,000 units), the cut reasons and a cursor until the
  last page. The whole result, totals and cursor included, stays within the descriptor's byte bound:
  one unit is rendered within 12,000 UTF-8 bytes (its character caps shrink together, flagged by
  `statementTruncated` / `criteriaTruncated`), and a page budgets its items against the rest of the
  result. A cursor binds the selection and the document revisions it was issued for (the `documents`
  view binds the ordered document scopes and revisions); a changed selection, order or document
  answers `cursor-stale` instead of skipping or repeating units. That refusal carries a fixed
  `nextStep`: repeat the issuing call's own arguments with the cursor, read again without one if it
  is refused again, and never report the requirements as complete before the last page (2026-11-02,
  S17 of epic #4173: Qwen sent a `priorities` page's cursor without the filter, got a bare
  `cursor-stale` and created epics for 22 of 25 requirements as if they were all). Within one turn, later pages and
  the trace reuse the first read only while the resolved Pods are unchanged and still pass the
  lifecycle and model-use floor; a Pod made stale or sealed meanwhile is refused as in a new turn. The
  `documents` view lists the documents read; `change-queries` returns label-only JQL batches. When a
  tool result is later compacted, the receipt keeps each unit's scoped reference, title and
  priority so the model can still list or reference units it has read.
- _Identity and traceability._ A unit is referenced as `<documentScope>:<id>` (the first eight hex
  digits of the SHA-256 of the document identity) or, when unique, by its plain identifier. An
  identifier defined in several documents is reported as ambiguous and must be referenced with its
  scope; the last definition never wins. An identifier one document defines twice with different
  content has no single definition: a reference to it is refused as ambiguous, scoped or not.
  `jira.create`, `jira.edit` and each `jira.draft` item take
  an explicit `requirementIds` list (at most 8); a consumer with no resolver for it (a Coding run)
  has the connector refuse the list with the field named, instead of writing the issue untraced. The server validates every reference before
  anything is sent; an unknown, ambiguous or malformed reference, or unreadable Pods, refuses the
  call (the whole draft) with the closed reason and the offending references. Nothing is read from
  summaries, labels or descriptions. A valid reference adds the labels `keiko-requirement`,
  `keiko-doc-<scope>`, `keiko-req-<id>`, `keiko-rev-<12 hex of the content digest>` (and
  `keiko-ac-<id>-AC<n>` for each criterion). When the same issue traces both a whole requirement
  and one of its criteria, `keiko-ac-<id>-all` keeps both references recoverable from labels alone.
  A legacy criterion label with its parent and no such marker keeps the narrower meaning.
  Keiko also writes a plain-text footer `----` / `Keiko traceability` with the source
  location, the document and requirement digests and the closed finding codes, closed by the line
  `End of Keiko traceability`. The footer passes the Chat content redactor and is neutralized for
  Jira wiki markup. On create the connector applies them only where the create screen offers the
  fields; on edit it reads the issue, replaces `keiko-rev-*` and rewrites the footer in place: only
  the block from its start line to its end line is replaced, so the human text before and after it
  is kept, and a start without an end line is not an owned block. A description the read did not
  return is unavailable evidence (an explicit `null` is empty), so the footer is not written over
  it and `footerApplied` says so. The caller's own label intent (a replacement set or add/remove
  updates) is applied first and the trace merged into the one legal field mutation, so it neither
  conflicts with it nor removes trace labels the caller's set left out. What the instance dropped is returned in the tool
  result as `trace {labelsApplied, footerApplied, droppedLabels}` and counted on the log. The item
  identity and existing journal remain authoritative; `jira.draft` keeps its byte bound and no item-count limit.
  The traced labels and footer are part of the item the customer-template gate (#4177) judges, so a
  template that governs `description` or `labels` sees the final values, not the model's draft; the
  pre-approval dry run judges the prepared source-derived values before asking for approval.
  Preparation binds the canonical description, applied footer and labels, and complete document and
  requirement revision digests. This private source digest participates in the exact action digest
  and is persisted before approval or effects; truncated display digests are insufficient. A staged
  draft commits to its prepared items and private source bindings before returning its preview.
  Execution rechecks the bound revisions and refuses changed or unavailable sources rather than
  substituting a new footer under an old approval. A traced staged draft without that binding must
  be staged again. Unreferenced writes do not open the Local Knowledge window.
  A traced draft also preserves the original acceptance criteria before a page is staged, before
  human approval and again before final execution. Each referenced unit requires all its original
  criteria; an explicit criterion reference requires that exact criterion. The canonical description
  projection must contain each criterion as a whole active paragraph or list item, or the complete
  ordered criterion set as one paragraph. Unicode normalization and whitespace wrapping may differ;
  prefixes, substrings, headings, quotes and code do not establish preservation. A criterion the
  author's description lacks is written by Keiko itself, verbatim from the source, into its own
  replaceable trace block (owner decision, 2026-11-10, #4335). This happens during preparation, before the digest, the preview
  and the human approval, so the payload the person approves already carries it and no approved
  description is rewritten afterwards. The completed description is checked again; a criterion that
  is still missing, or one without checkable text (for example a macro), refuses the draft with
  `acceptance-criteria-missing` before a digest, approval or Jira mutation.
  `knowledge.requirement-trace.applied` counts the completed criteria. This proves content
  preservation, not semantic implementation or fulfillment of a criterion. The existing source lifecycle and model-use guards,
  preview digest, template checks, journal and idempotent reconciliation continue to apply.
  Direct create and edit calls apply the same criterion check whenever they supply a description.
- _Change check._ A new document version is compared with the backlog through the labels alone;
  no earlier inventory is kept anywhere, so the baseline is what Jira holds. `change-queries`
  returns, per document, label-only JQL batches under the JQL length bound for items whose revision
  label is outdated (`stale`; one clause per requirement and its own current revision, so a current
  revision of one requirement never hides an outdated one on the same item), the traced set per
  document (`traced`) and, only where it fits the
  bound, items whose requirement is gone (`removed`). Running those queries and merging them is
  derivation a local model's output budget does not carry (lab S14: the comparison turn ran out of
  budget after two inventory reads), so the `changes` view returns the result. The model first reads
  the backlog with `jira.report` (scope of its choice, under the Chat's own Jira read grant) and then
  calls `{ view: "changes", projectKey }`. It needs no report id (lab S14, 2026-11-01: a local model
  that had to carry one from a second tool never asked for the view at all, read the units, searched
  Jira and compared by hand in a synthesis that ended at its 300-second limit; its tool description
  named the precondition last): without `reportId` the
  baseline is the Chat's newest finished report **of this turn** (of `projectKey`, case-insensitively,
  when given), and `reportId` names one deliberately. A report read in an earlier turn is not taken
  implicitly because the backlog may have been edited since; the refusal says so. The tool reads no
  Jira itself and accepts only a report of the same Chat, so it cannot widen the Chat's authority.
  Every refusal carries a `nextStep` sentence with the exact call to make: `report-required` (no
  report of this turn: call `jira.report` with the project and repeat until `finished`, then repeat
  this call), `report-reading` (a named report is still being read: continue it with its
  `reportId`), `report-not-found` (unknown or another Chat's: omit `reportId`). The tool description
  leads with this comparison and the two-call recipe. The report row now keeps the issue's labels (bounded: 64 labels of 255
  characters). `keiko-quality-intelligence` compares them with the current inventory, purely and
  without a model: per requirement of the current document, `changed` when an item that traces it
  (document label and requirement label) lacks the current `keiko-rev-*` label (an item naming the
  requirement without any revision label counts as outdated), `unchanged` when every such item has
  it, `untraced` when no item of the report traces it; per item requirement label whose document is
  still among the Pods but whose id that document no longer states, `removed`, provided that
  document's inventory is complete: a cut inventory (units beyond its bound) has not proved a
  deletion, so such ids are listed apart as `unverifiedRemoved` and are neither removed nor
  affected. An item of a
  document that is not in the Pods proves nothing and is only counted (`unmatchedIssueCount`). Each
  requirement of an item that traces several is judged on its own revision label. The result
  carries `baseline` (report complete, issues read and total, traced and unmatched item counts),
  exact `counts`, the changed requirements (id, title, outdated item keys), the removed ones (id,
  item keys), the unchanged and untraced ids and the `affectedIssues` (every item that traces a changed or
  removed requirement, Jira-key ordered), each list bounded (60, 60, 200, 200 and 120, and 10 item
  keys under one requirement with `issueCount` stating the rest) with the cut lists named in
  `truncated`; the lists shrink together until the whole object fits the descriptor's byte bound,
  the counts always staying exact; `baseline` also states when the report was generated. The honest limits: `untraced` means no item of the compared report
  traces the requirement, which is a new requirement or one not yet derived; the labels cannot tell
  them apart, so the tool never calls it "new". A report that is incomplete (`baseline.complete`
  false) cannot prove a requirement untraced, and the scope of the report is the scope of the
  comparison. `jira.report` runs on Jira Data Center; on Cloud the `change-queries` view remains.
  Proposing the edits as one backlog draft needs edit items in `jira.draft`, which creates issues only
  today; that part is tracked in #4196.
- _Quality._ The existing requirement-quality checks run over every unit and add the closed code
  `missing-acceptance-criteria`; the codes reach the tool result and the footer.
- _Evidence on the log._ `knowledge.requirements.read` records each call (view, closed disposition
  `served`/`refused`/`cursor-stale`/`unavailable`, whether a cursor was used, detected, matched and
  returned counts, documents scanned, not extracted and omitted, units omitted, result bytes, next
  page; the `changes` view adds the changed, removed, untraced, unchanged and affected-item counts,
  the traced baseline item count, whether the baseline report was complete, and the closed refusal
  `report-required`, `report-reading` or `report-not-found` and the closed `baselineSource`
  `explicit`/`turn`, never an identifier or key);
  `knowledge.requirement-trace.applied` records, per create, edit or draft, the traced,
  refused and problem counts, the labels, footers and dropped labels applied, and how many source
  acceptance criteria Keiko wrote verbatim into its own trace block of a written description
  (`acceptanceCriteriaCompletedCount`). Counts and closed words only.
- _Limits stated openly._ The tool is available only in a Chat with a Jira binding. The `removed`
  query is omitted when it would exceed the JQL bound. HTML flattening is a heuristic. PDF
  inventories depend on the extracted line structure. The detector is evaluated on the lab corpus
  and the unit tests, not proven complete.

**Risk-tier rationale (fixed here so #2244 does not have to invent it):** reads are uniformly `low`
— every read is non-mutating, trivially reversible (re-run the query), and bounded by D5/D3.
Additive, non-destructive writes with no lasting external side effect beyond their own content
(`add-issue-comment`, `add-page-comment`) are `low`. Bounded edits to an existing artifact's known
fields (`update-issue-fields`, `update-page`) are `medium` — they mutate existing state but cannot
create new externally-visible artifacts and, for Confluence, are protected by the existing
optimistic-version conflict check (#2244 Scope 4). Actions that create a new durable,
externally-visible artifact or change workflow state with side effects Keiko does not control
(`create-issue`, `create-page`, `transition-issue` — a transition can trigger the customer's own
Jira automations/webhooks and is not guaranteed reversible) are `high`. No v1 action reaches
`critical`; that tier is reserved by the shared vocabulary for classes of action this lane does not
have (e.g. destructive/delete actions, explicitly out of scope — D7).

**Disposition derivation, spelled out once:** both `governed-assist` (Ask for approval) and
`supervised-coding` (Supervised workspace) require review for every connector write's `internet`
resource scope, regardless of risk tier (ADR-0138). Connector reads within the current binding and
authority need no per-call review in any mode (owner decision 2026-11-02, see D4 below). Risk tiers describe the action and inform its
review; they do not exempt comments or field edits from approval. `autonomous-delivery` (Full
access) allows these actions only within a valid authority envelope, the required connector scopes
and the resolved deployment ceiling. A missing read/write scope is denied in every mode, including
Full access. Invalid explicit ceilings fail closed; narrower configured ceilings still apply.
Connector authority never grants repository delivery authority; commit/push/PR/merge remain on
the existing delivery path.

**Contract extension decided here, implemented in #2240:** `CodingWorkbenchConnectorScope` gains
two new closed values, `"knowledge-base.read"` and `"knowledge-base.write"`, added to
`CODING_WORKBENCH_CONNECTOR_SCOPES` in `packages/keiko-contracts/src/coding-workbench.ts` alongside
the existing `source-control.*`/`issue-tracker.*` pairs. This is a genuine capability gap, not a
connector-local scope: Confluence read/write operations have no existing scope to attach to, and
`knowledge-base` (rather than `confluence`) is chosen so a future wiki-like connector (e.g. Notion)
can reuse the same scope pair instead of each wiki connector inventing its own. The governance
identifiers themselves are unchanged: `connector-access` already exists as a
`CodingWorkbenchActionClass` and is the sole class the policy matrix evaluates for connector work;
`connector-write` already exists as a `CodingWorkbenchSupervisedActionKind` whose `actionKindToPerm`
mapping resolves back to `connector-access`, carrying the additional approval-risk signal on the
supervised-action path. Only the scope enum grows.

Managed Jira catalog operations use the same `connector-access` effect class. The current
project, issue-type, create/edit metadata, search, issue, comment, transition-metadata and assignable-user read capabilities map to `issue-tracker.read` (low risk). In ordinary Chat, every mode
requires the current binding's read grant before HTTP; a valid grant permits subsequent read-class
calls only within the current authority, binding and credential generation. The server establishes
that grant itself when the first read is admitted (owner decision 2026-11-02: reads never ask the
person); the former human read-consent route and Chat card are retired. The established grant is
recorded `granted` in the turn's transcript and published on the existing `tool-read-consent` event,
as evidence of the authority the turn read under; the Chat shows nothing for it. The grant never approves
writes and is still revalidated at every use against actor, mode, binding, authority and
verification generations. Missing or
expired authority is denied. The ordinary buffered and streaming Chat paths compose this admission
under #4084/#4091 through the shared catalog binder and managed host described in
[ADR-0181](ADR-0181-shared-managed-mcp-host.md). The provider factory and SDK host never confer
consumer authority themselves. The descriptor keeps the catalog's conservative server-generated
invocation key requirement for external connector effects.

The authenticated Chat PATCH and serializer own the single Jira binding and saved human mode.
Responses add the server-resolved ceiling and effective mode without replacing the saved selection.
The Connectors control shares a synchronous publication guard between confirmed PATCH replies and
canonical focus reads. An older reply cannot replace an already published revision before React renders.
The server's monotonic `jiraBindingGeneration` also orders replies with the same millisecond timestamp;
a read started before an intervening publication cannot replace an equally versioned publication.
Unmounting the control closes its publication boundary, so navigating away and back cannot let an old
read or PATCH reply overwrite the current selection.
Focus reads never submit a mode change. The existing client stage lifecycle records selection/refresh
outcomes (`applied`, `stale`, `dropped`, `failed`) without Chat identities or content (#4390).
The Chat composer's Connectors menu, the Local Knowledge window and workspace ports use that same
PATCH; a presentation edge appears only after confirmation for the exact requested Chat and Pod.
The Connectors menu switches the bound Pod (or none) and the Chat's MCP server selection directly;
switching to another Pod replaces the binding and invalidates the earlier binding's grants and
approvals. Cancelled/superseded UI requests and late replies cannot create an edge for a different
selection. A workspace node, drag payload or display of a verified Pod never grants authority. The
menu's Access control disables modes above the ceiling. An unselected Chat resolves to Full access
within the deployment ceiling (owner decision 2026-11-02); a narrower explicit ceiling still caps
it.

Ask for approval and Supervised workspace require a concrete write approval. Full access omits
per-action write approval only inside current validated authority. Approvals bind the canonical turn,
action digest, arguments and current subject generations; the mutation journal claims an approval
once at actual mutation dispatch, after metadata reads. Metadata reads that prepare a mutation use
the same server-established read grant as any other read. Mixed Data-Pod/Jira turns preserve
existing grounding citations and attribute Jira results separately; their orchestration phases share
the accepted turn's Authority Envelope, while the grounded answer keeps its own synthesis grant
(ADR-0181, amended for #4175).
A turn's deadline answers from its transcript or cancels by WHICH signal fired, never by re-reading the
wall clock inside the timer's callback (#4355, CI run 43596154016: a person was told "Request failed ...
CANCELLED" for a turn whose write Jira had accepted). The deadline signal carries a `TimeoutError`
reason; a person's stop, a dropped request and an authority revocation carry their own, and the first
cause to fire is the one a signal carries. A deadline that fires first answers when the turn settled an
exchange (known in memory, never through a store read inside the abort listener; an unreadable store
answers "unknown" under the closed `chat.tool-turn.state-unreadable` diagnostic and the settled exchanges
are still the receipt); a deadline with no settled exchange stays a cancellation; a stop or drop that
fires first cancels with its own reason, and one that follows a deadline answer cancels only the delivery
to that request. The catalog settlement names a call that reached the same signal `timeout`, not
`cancelled`. `chat.tool-turn.ended` records `deadline-cancelled` and `request-aborted` (a person's Stop
and a dropped connection are one signal to the server) beside the existing reasons.

### D5 — Sync bounds and lifecycle

**Explicit, user-triggered sync only.** No scheduled, webhook-driven, or automatic background sync
ships in v1 (D7).

**Bounded, declared defaults** (narrowable but not wideneable by a later child, mirroring
`DEFAULT_DOCUMENTATION_MANUAL_SCOPE_LIMITS`'s existing convention):

| Bound | Default | Applies to |
| --- | --- | --- |
| `maxItems` | 20 000 | issues or pages per sync run |
| `maxBytes` | 256 000 000 (256 MB) | total normalized content per sync run |
| `maxDurationMs` | 7 200 000 (120 min) | wall-clock budget for one sync run |
| `maxConcurrency` | 4 | concurrent paginated fetch requests |
| `maxResults` (live search only, #2248) | 100 | results per `search-issues-live` call |

The 2026-11-24 owner decision raised the first three from 2 000 items, 50 MB and 15 minutes. The
byte bound stays at 256 MB because a run gathers every fetched item in memory until it is applied
as a whole, so it is also the run's memory ceiling. One pod runs one sync at a time
(`SYNC_ALREADY_RUNNING`), but runs of different pods may overlap, so the process holds up to this
ceiling per pod that is syncing. A process-wide bound across pods would queue a later run instead of
refusing it; it needs the sync lane's own Activity Log operations first (the lane records only its
failure diagnostic today) and is tracked as a follow-up.

**Fingerprint-based change detection generalizes the Epic #1856 model** (it is not the literal
HTML-manual table, because Atlassian items are keyed by a stable provider identifier — a Jira issue
key or a Confluence page id — not a crawled relative path): for each synced item, a content
fingerprint is computed as `sha256Hex(canonicalise(normalizedItemContent))` using the existing
`keiko-security/hashing` primitives (`sha256Hex`, `canonicalise` — already reachable from
`keiko-connectors`, no new hashing logic). The full fingerprint set for a source is replaced
atomically per completed run, mirroring `replaceManualPageFingerprints`. A completed run's diff
against the prior fingerprint set produces `addedItems | changedItems | removedItems |
unchangedItems` counts plus `failedItems` and `deniedItems` — the same closed shape as
`ManualRefreshChangeCounts` minus `movedPages`/`movedItems`, which does not apply: Atlassian item
keys are stable identifiers assigned by the provider, not resolved paths, so there is no rename/move
case to detect. A temporary item fetch failure keeps its last indexed content, citation target and
fingerprint. The sync reports that item as failed and clears the incremental cutoff so the next
sync fetches it again. The provider also retries items outside the baseline on the next sync.
A confirmed permission denial or departure from the approved enumeration
withdraws the item. Removing the documents from a Pod keeps its approved connector scope so a
later sync can refill it. Removing the connector source itself revokes that approval.
A run that did not apply (cancelled, or failed before the sync baseline is published) reports zero for
added/changed/removed in its sync summary. A complete enumeration still withdraws verified
departures and denials before indexing. A failed replacement leaves those withdrawals in force.
HTML manual refresh similarly withholds inferred changes from an unapplied crawl and reports
independently confirmed and stored withdrawals.

**Degradation states map onto the existing `KnowledgePodReadiness` vocabulary** rather than
inventing a connector-local status set:

| Sync job state (#2240) | Pod readiness |
| --- | --- |
| `pending` | `draft` (no completed sync yet, or queued) |
| `running` | `indexing` |
| `succeeded` | `ready` |
| `partial` | `degraded` |
| `failed` | `error` |
| `cancelled` | unchanged (the pod keeps its pre-run readiness; a cancelled run neither advances nor downgrades it, mirroring the existing "not applied" handling in `computeManualRefreshChangeSummary`) |

**Cancellation semantics.** Pause names the admitted connector job and passes its abort signal
through fetching and indexing. A cancelled fetch leaves the previous index usable. Once indexing
starts, a complete replacement is published with its passages and vectors in one transaction per
document. A document whose replacement was interrupted keeps its previous published content if
the source still permits it. Cancellation leaves the previous sync baseline available for the
next retry and reports the terminal job as cancelled.

An open change of the central search model can prevent a sync from applying its fetched items.
The sync reports this wait separately and keeps the previous index and the connector approval.

### D6 — Evidence and audit shape

The existing server action owner also projects SyncRun completion through the registered
`atlassian.action.outcome` Activity Log operation. The connector activity ring remains the UI
projection; it is not the sole audit store. A partial sync is explicitly `partial` in the global
log, with a warning level and the actual closed failure reason rather than a governance rationale.
Partial sync-only failure reasons remain classified as failures in the global projection; governance approval reasons are not reclassified as execution failures.

Malformed list/metadata JSON, individual Jira/Confluence item bodies and live-search responses
are covered through the real routes and the existing log reader. Managed Jira tools use the shared
`mcp.managed.lifecycle` producer; HTTP/provider failures are refused through that owner. No response
body, URL, credential reference or token is copied into these registered projections.

Connector attempts retain the existing local activity ring for ordinary UI target identities.
The global Activity Log instead records closed action classes, provider, disposition, reason,
correlation, duration and outcome; it carries no connector or target key, remote URL or content.
Managed Jira reads and writes use the bounded `jira-read` / `jira-write` classes. The exact original
policy action type remains joinable through `actionTypeDigest`; Coding records the corresponding
`toolClass` and `toolDigest` of the exact tool name. These SHA-256 digests cover server-owned
operation names, not arguments. The real policy and execution types remain unchanged. This keeps
the existing closed-enum bound as the operation inventory grows; it introduces no arbitrary log
labels or wider authority. A sync run additionally records the D5 counts, the outcome enum, and the run's
fingerprint-set digest. Rejected content in every audit and evidence record: issue/page bodies,
comment text, ADF/storage-format payloads, field values, raw JQL, tokens, and any token-bearing
URL — the same rejected-content list ADR-0124 D7 already fixes for coding evidence, applied here
without modification.

**JQL is hashed or omitted, never verbatim**, per the #2248 acceptance criterion: an audit record
for `search-issues-live` may carry `sha256Hex(jql)` (reusing the same `keiko-security/hashing`
primitive as D5) for correlation across repeated queries, or omit the field entirely; it never
carries the query text itself, since JQL is user-authored free text that may reference project or
business-sensitive terms.

**This is distinct from the synced knowledge content itself.** The audit/evidence redaction rule in
this section governs the *governance trail* — the record of what was attempted and its
disposition. It does not apply to the actual synced Confluence/Jira content that becomes the
connector pod's retrievable knowledge product: that content legitimately carries real field values,
titles, and body text, exactly as any other Local Knowledge source does, and is protected the same
way — encrypted at rest via `keiko-local-knowledge`'s existing `StoreContentCipher` construction
(ADR-0047), not by the content-free audit rule. Conflating the two would either make the connector
pod useless (a knowledge pod with no retrievable content) or weaken audit redaction (an audit trail
that leaks synced bodies); this record keeps them structurally separate, mirroring how
`editor-agent-governance.ts`'s bounded audit record is content-free while the actual file content it
describes is not redacted at the workspace layer.

### D7 — Qualified platforms and named follow-ups

Cloud REST behavior remains supported. Epic #4081 added the bounded Jira Data Center REST-v2/PAT
connection path, initially pinned to 10.3.26. Under #4287, connection admission requires a released
version of **10.3.0 or later**, coherent numeric release/deployment facts and an active REST-v2
identity. The lower bound is the oldest supported
[official API source baseline](https://developer.atlassian.com/server/jira/platform/jira_software_dc_10003_swagger.v3.json),
not a claim that all earlier releases lack REST v2. In particular, successful identity probes alone
cannot establish compatibility with the split create-metadata endpoints
[introduced in Jira 8.4](https://developer.atlassian.com/server/jira/platform/jira-rest-api-examples/).
The same baseline validation applies to privately persisted compatibility facts; lower releases
are refused after `serverInfo`, before requesting identity. There is no exact patch allow-list or
upper-version ceiling. Coherent later releases, including versions newer than 11.3, may pass the
two probes as observed releases but remain unqualified until their live acceptance is recorded.
Bounded `serverInfo` and `myself` JSON reads share one deadline; HTML, redirects, authentication,
permission, malformed or inconsistent version evidence, TLS and network failures have closed
outcomes. Context paths are preserved. Compatibility facts record REST-v2 identity verification
and leave Agile unverified; they do not claim that every operation exists or that the actor has
permission to execute it. Task-required metadata and actual operation responses remain authoritative.
There are no continuous probes or write-based discovery calls.

Connection compatibility is not live qualification: real lab and model acceptance is recorded
separately from deterministic protocol tests, including
[the existing epic evidence matrix](../qa/jira-chat-pods-4081.md). Qualify the 10.3, 10.4, 11.2 and 11.3
baselines where an environment exists; unavailable environments remain explicit limitations.
Confluence Data Center remains unsupported. The existing sync lane remains Cloud-only.

The following capabilities remain deferred:
- **OAuth 2.0 (3LO).** API-token Basic auth is sufficient for a single local user's own credential
  and requires no redirect-based consent flow, browser round-trip, or refresh-token custody. OAuth
  is deferred until multi-user or app-marketplace distribution creates an actual need for it.
- **Webhooks.** v1 sync is pull-based and explicitly user-triggered (D5); webhook ingestion would
  require an inbound listener and a different trust boundary (accepting unsolicited external input)
  that this ADR does not evaluate.
- **Attachments and worklog indexing.** Out of scope for the #2243/#2246 document/metadata mapping
  this ADR's action table assumes; deferred as a scope extension of the sync content model, not a
  policy change.
- **Scheduled/background sync.** Deferred until explicit-trigger sync (D5) has shipped and proven
  its bounds in production; a scheduler changes the "explicit user action" framing this ADR's D4
  mode dispositions assume for reads (a `review-required` disposition presumes a human is present to
  review).
- **Deletion actions** (issue deletion, page deletion/archival, comment deletion). Deliberately
  excluded from v1's action union entirely (D4 has no delete row) because a destructive, generally
  irreversible action against a customer's system of record needs its own risk-tier and disposition
  decision this ADR does not make; adding it later is an additive D4 table extension, not a
  reopening of this record.

### D8 — Honest permissions posture

The GitHub Pod card reports only the classic scopes present in GitHub's authentication response.
An absent fine-grained permissions declaration remains **not yet verified**. The GitHub Pod's
repository selection proves bounded metadata and pull-request read access. Other observations
remain unproven until an operation can verify them. Keiko never turns incomplete observations
into permissions or widens the token's access.

A synced pod, and every live read or write action, reflects the visibility and permissions of the
**token identity at the moment of the call** — a point-in-time snapshot, not a live or continuously
re-evaluated permission set. Keiko does not replicate Confluence space permissions or Jira
project/issue-level security schemes into a local ACL over synced content. Ordinary Chat calls
additionally require the current Keiko actor-owned binding, authority, server-established read
grant and any concrete write approval; those checks never widen the Atlassian identity's permissions. The synced-content
limitation must be documented wherever a connector or its persisted knowledge is presented.

**Guidance for regulated deployments:** use a dedicated service-account API token scoped to only
the projects/spaces the deployment intends to expose, rather than a broad personal token — the
local pod inherits that token's full read scope for every local user of the workspace the pod is
part of. Rotate the token on the organization's existing credential-rotation cadence. The `authRef`
and Live-Pod identity stay stable, while custody and matching Chat bindings advance their
generations and access remains unavailable until verification succeeds again. Treat a synced
pod as equivalent, from an access-control perspective,
to a local export of everything that token could read at sync time, and govern its local retention
and distribution accordingly.

## Consequences

### Positive

- Every child issue (#2240 onward) has one normative mapping table, one fixed credential
  construction, and one fixed egress construction to implement against — no child re-decides a
  trust boundary this record already fixed.
- Zero new cryptographic primitives, zero new egress engines, and zero new package-graph edges to
  the Model Gateway: credential custody reuses ADR-0046's vault generalization verbatim, and egress
  reuses ADR-0038's `gatewayFetch` through the same server-composition pattern already proven by
  the Figma connector and the Local Knowledge intranet-manual fetcher.
- `keiko-connectors` stays a small, independently testable leaf (fixture-injected transport port),
  matching the dependency shape of every other domain leaf package in the repository.
- The mapping table retains concrete risk descriptions for reads/comments, field edits and
  creates/transitions. Under ADR-0138, Ask for approval and Supervised workspace require approval
  for connector writes at every tier; Full access still requires current bounded authority.

### Negative

- `keiko-connectors` cannot unit-test a real network call end-to-end within its own package; its
  tests are necessarily fixture/port-based, and the `gatewayFetch`-backed adapter can only be
  exercised inside `keiko-server`'s test suite. This mirrors the existing
  `keiko-local-knowledge`/Figma testing shape and is an accepted, not a new, cost.
- The `knowledge-base.*` connector scope is coined here for a capability (Confluence) whose
  contract does not exist until #2240 lands; until then this ADR's D4 table describes a
  not-yet-implementable scope, which is the intended and necessary order (ADR before contract, per
  ADR-0129 D6).
- The permissions posture in D8 is a genuine limitation, not a mitigated risk: a regulated deployer
  must actively choose a narrowly scoped service token, because Keiko enforces nothing beyond what
  the token already restricts.

### Neutral

- The v1 action union has ten rows and no delete action; a future delete-action extension is an
  additive table row under this same ADR's D4 pattern, not a new ADR, unless it also changes the
  credential, egress, or package-boundary decisions (D1-D3), in which case it would need its own
  record referencing this one.
- `bearer-pat` is implemented for explicitly selected Jira Data Center connections; existing
  Cloud credential envelopes and metadata remain readable without rewriting their stored shape.

## Alternatives Considered

### Alternative 1: Give `keiko-connectors` a direct `keiko-model-gateway` dependency for egress

- **Pros**: one fewer indirection; the connector package could call `gatewayFetch` directly instead
  of going through an injected port that `keiko-server` implements.
- **Cons**: violates the issue's explicit "no Model Gateway involvement" boundary for the connector
  package; blurs the isolation `keiko-model-gateway` exists to hold (AGENTS.md: it is "the only
  place provider SDKs ... may be imported" and the composition root for credentialed provider
  routing); would make `keiko-connectors` untestable without a live/mocked gateway rather than a
  plain fixture; breaks the working `keiko-local-knowledge` and Figma precedent of leaf-plus-port.
- **Why rejected**: the injected-port shape already exists twice in this codebase and is proven to
  satisfy `arch:check`; there is no capability gap it fails to cover.

### Alternative 2: A second, connector-specific proxy/CA-aware HTTP client inside `keiko-connectors`

- **Pros**: keeps the connector package fully self-contained with zero dependency on how
  `keiko-server` wires transport.
- **Cons**: directly violates the reuse-first rule (AGENTS.md §5) by duplicating ADR-0038's
  DNS-rebinding defense, CONNECT-tunnel proxy handling, and CA-fallback logic — roughly 700 lines
  of already-hardened, already-audited code — as a second implementation that would need its own
  security review and would drift from the first over time (a proxy fix applied to `gatewayFetch`
  would not propagate here).
- **Why rejected**: this is exactly the "second subsystem" AGENTS.md §5 prohibits; the injected-port
  pattern (Alternative chosen) gets the same proxy/CA correctness for zero new lines.

### Alternative 3: Store the Atlassian credential in the existing provider-credentials vault (reuse the same vault instance as model-gateway keys)

- **Pros**: one fewer vault file, one fewer key-resolution namespace to document.
- **Cons**: breaks ADR-0046's explicit key-separation security property — a leaked or
  misconfigured provider-credentials vault key would also expose Atlassian tokens, and vice versa;
  conflates two independently rotatable, independently scoped credential domains (model-provider
  API keys vs. a user's own Atlassian identity) that a regulated deployer may need to rotate,
  audit, or revoke on different schedules and by different people.
- **Why rejected**: ADR-0046 itself designs key separation as the replay defense, not the AAD;
  sharing a vault instance across unrelated credential domains defeats that defense for a marginal
  file-count saving.

### Alternative 4: Model connector writes as `CodingWorkbenchActionClass: "delivery-substrate"` instead of `connector-write`/`internet`

- **Pros**: writes to an external system of record (Jira, Confluence) feel closer to "delivery" than
  to ordinary internet access; reusing the `delivery` resource scope would make every write
  `approval-required` in every mode including Full access, which reads as maximally conservative.
- **Cons**: `delivery` is reserved by ADR-0124/ADR-0129 D4 for git commit/push/PR/merge and
  "authority widening" — actions with a categorically different reversibility and blast-radius
  profile (rewriting the project's source-control history and triggering CI/release automation) than
  adding a Jira comment. Folding connector writes into `delivery` would make Full access unable to
  create a Jira issue without a human in the loop even when the epic's explicit intent (#2244
  Purpose) is that Full access executes writes "inside the validated Authority Envelope" without
  per-action approval when the write scope is present. It would also make the mode matrix's
  low/medium/high/critical risk tiers meaningless for this action class, since every `delivery` cell
  is `approval-required` regardless of risk.
- **Why rejected**: `connector-write`/`internet` already exists, is already the action class Epic
  #2238's own issues (#2244, #2248) describe dispositions against, and preserves the risk-tier
  distinction D4 relies on. `delivery` remains reserved for source-control/release actions, per
  ADR-0129 D4's unchanged definition.

## References

- [ADR-0129](ADR-0129-product-wide-authority-and-autonomy-model.md) — the product-wide three-mode
  authority model this record maps onto (D6 forward-citation rule satisfied here).
- [ADR-0124](ADR-0124-coding-autonomy-modes-and-sidecar-runtime-authority.md) — connector scopes,
  Authority Envelope, content-free evidence rules (D7) reused unmodified.
- [ADR-0125](ADR-0125-governed-agent-docking-and-editor-changesets.md) — the effect-class mapping
  and tri-state disposition pattern D4 mirrors.
- [ADR-0019](ADR-0019-modular-package-architecture.md) — required dependency direction; trust-9
  (local-knowledge no-egress) is the direct precedent for D1's `keiko-connectors` no-egress rule.
- [ADR-0038](ADR-0038-outbound-egress.md) — the shared `gatewayFetch` proxy/CA transport reused by
  D3.
- [ADR-0046](ADR-0046-local-credential-vault.md) — the local secret-vault construction and
  key-separation rationale reused by D2.
- [ADR-0047](ADR-0047-local-knowledge-content-encryption.md) — the Local Knowledge content
  encryption-at-rest boundary D6 defers the synced-content question to.
- Epic #2238 and its children #2240 (contracts), #2243 (Jira adapter/document mapping), #2244
  (write actions), #2248 (live JQL read).
- `packages/keiko-local-knowledge/src/manual-page-fingerprints.ts`,
  `manual-refresh-change-summary.ts` — the Epic #1856 fingerprint/change-summary model D5
  generalizes.

## Date

2026-07-11


### Lost acknowledgement of an issue state assignment

The journal records the uncertain dispatch. A person can ask in a later turn of the same Chat
to set that issue to the same open or closed state on the same connection. Read the identified
issue from the authorised repository. If the requested state is visible, report that observation.
Otherwise show the action card even under full access. A fresh approval, matching native issue
identity and contrary state on a second read, and a durable reservation against that specific
earlier attempt are all required. Preserve the earlier outcome in history. A declined card,
local refusal or crash before dispatch keeps the uncertainty barrier in force. GitHub has no
compare-and-set for this operation. A change after the last read can still race GitHub's PATCH.
Creations, comments, pull requests and multi-field changes keep their existing reconciliation
rules.
