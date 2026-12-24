# ADR-0186: Standalone connector MCP servers

- Status: Accepted
- Date: 2026-12-05
- Issues: #4601, #4610 Part B, #4611

## Context

People use the Jira and GitHub connectors from ordinary Keiko and from other MCP clients. The
standalone processes need their own fixed configuration, local state and credential references.
The same native operations, template rules, readback and mutation journal govern both hosts.

## Decisions

### D1 — Composition and distribution

`keiko-connector-mcp` supplies the two stdio entry points. It imports the shared protocol host,
providers, governed transport and journal, tool metadata, credential boundary, and Activity Log
writer. Architecture rules keep UI, BFF, CLI, and model-provider SDKs beyond its dependency
boundary. Its durable journal uses the same SQL state machine with a standalone consumer
admission function. Draft storage uses the same in-process rules and a SQLite-backed record port.

Both entry points ship as `@oscharko-dev/keiko-mcp-connectors`. The distributable bundles the
reachable shared code and pins the exact external dependency closure and integrity digests in
its npm shrinkwrap. It has no install hooks and requests npm publication provenance.
Keiko contains both connectors internally and has no dependency on the standalone package.
The release owner authorizes and performs the npm first-publication bootstrap separately.

### D2 — A bounded stdio profile and shared operations

The stdio host accepts protocol revisions 2026-07-28, 2025-11-25, 2025-06-18, 2025-03-26,
2024-11-05 and 2024-10-07 through the pinned SDK. Modern requests use request metadata and
discovery. Legacy versions use SDK initialization and its prescribed version negotiation.
Each small default tool list offers a direct read and fixed discovery, description, and read
execution tools. Its serialized tool definitions stay within 8 KiB; tests pin this bound for
both connectors. An enabled write profile adds the fixed write executor. Executors bind each
request to the registered operation's identity, digest, typed arguments and limits.
The fixed envelope has separate schema bounds for its routing fields. Connections carry no
discovery selection state.

The provider instructions tell the client how to find the full workflow. Structured results use
the operation contracts. Listed tools advertise a compact object envelope as their output schema,
the direct read included; `connector_describe` returns an operation's full result contract, and
the host validates every result against that contract before it returns it. Legacy clients also
receive a bounded text copy. Prompts and the MCP skills extension expose templates using the same
source admission as the providers.
GitHub prompt catalogs cache results per repository for one minute. Template identities include
the exact source revision. One bounded refresh queries repositories sequentially and retains
available catalogs when another repository fails. Draft staging resolves the current template.

### D3 — Authority, confirmation and durable evidence

The person selects the instance, credentials and profile in an owner-private local configuration
file. On Windows the ACL check identifies the same descriptor that the connector reads. GitHub
requests stay within the explicitly configured repository IDs. Writes start disabled. Enabling
writes requires both the write profile and the write switch. Jira enforces its template checks
and requires a protocol confirmation by default. An explicit `unconfirmedWrites` setting in the
enabled write profile permits unattended Jira writes on clients without forms. The startup
Activity Log records this setting, and capable clients still prompt. After verifying the Jira actor,
the connector can replay the outcome of an existing key on a client without forms. GitHub requires an accepted
protocol confirmation for every review or reply. Its request identifies the target, head,
review kind and exact text. Modern confirmation
state is signed, bound to the exact invocation and consumed once. Legacy clients use form
elicitation when their negotiated revision and capabilities support it. The connector sees the
answer supplied by the client. Whether a client displayed it to a person is outside the protocol.

The enabled GitHub write profile discovers issue, pull request, reviewer, branch and review-thread
changes from the shared provider registry. Each change uses the same protocol confirmation,
durable journal and independent GitHub readback. Keiko Chat owns explicit merge requests because
it can verify a current human-authored merge instruction and present the ADR-0087 preview.

GitHub loads the team template from the default branch and applies the same template selection,
facts, checker, provenance, readback and uncertainty rules used by Keiko. An unsupported client
can read and stage the same text and the person can publish it directly in GitHub.

Each process acquires the exclusive writer lock for its owner-private state directory and uses
the existing Activity Log writer. A directory belongs to a single provider database.
The directory check, the exclusive guard and the private configuration read live in
`keiko-security` (`owner-private-state`), so a further standalone server can share them.
On shutdown the stdio host closes admission and waits for started provider work to settle
before releasing the journal and writer lock. The invocation deadline bounds the client
response. The provider can still record a late result. Shutdown cancels the shared GitHub
template refresh. Cancellation of an individual template request leaves other waiters on
the same refresh. Shutdown allows the longest enabled operation or template refresh deadline
plus five seconds. At that ceiling, the server records the unsettled invocation count, attempts
state cleanup and exits with an error. A Jira write dispatched without a recorded outcome stays
in the journal. Replaying that key reports `unknown`.
The connector logs closed outcomes, correlation identifiers and action digests. Credentials come
from references and stay in the governed transport boundary. Tool results, diagnostics, receipts
and process arguments carry no credential material.

Jira verifies the native account when staging a draft or admitting a write. Read-only tools
start and respond independently of that identity check. A per-state SQLite guard serializes
Jira writes across local processes. After a process stops, a later call can settle a matching
reservation that never dispatched. A dispatched or acknowledged effect still requires native
reconciliation when its outcome is uncertain. The journal binds the write key to the exact
arguments and records the normalized primary request digest in the transaction that admits
dispatch. A different key with the same uncertain effect cannot dispatch. If the connector
cannot verify the account or read the journal, it returns an unresolved outcome. When a prior
effect blocks a new write, the refusal identifies the earlier action and the exact attempt.
After verifying that Jira made no change, the local state owner may record that finding for
that attempt in an interactive terminal. The Activity Log records verification before the
journal can commit the release and records the release after the commit. The original
observation stays in the journal, and recording the finding sends no Jira request.

## Verification

The protocol tests exercise every served revision. Keiko's own external MCP host is one of the servers' clients: tests require that it
admits every listed tool of both servers, with writes enabled and disabled, so no input schema
carries a pattern its bound refuses. Provider tests cover template rejection,
confirmation, repository admission and retry behavior. The package builder checks its emitted
module graph and packs both bins without npm lifecycle scripts. Follow the [operator guide](
../standalone-connector-mcp.md) and [lab qualification](../qa/github-connector-lab.md) for
installation, third-party client runs and body-free receipts.
