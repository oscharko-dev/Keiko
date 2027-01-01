# Public API surface — 1.8.1

This document summarizes the current approved customer-facing surface for
`@oscharko-dev/keiko`. It is current-state only: the heading names the product version whose surface
this describes, so a reader can tell at a glance whether it still applies. The stability notes below
keep every earlier release reason, including the compatibility-only symbols published at 0.2.15.

## Root product package — `@oscharko-dev/keiko`

| Surface                                     | Resolution                                                          | Contract                                                                  |
| ------------------------------------------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `import { ... } from "@oscharko-dev/keiko"` | `package.json` `exports["."]` → `dist/index.js` / `dist/index.d.ts` | Stable public root barrel.                                                |
| `npx keiko ...` / installed `keiko` bin     | `package.json` `bin.keiko` → `dist/cli/index.js`                    | Stable CLI entrypoint.                                                    |
| Bundled UI static export                    | `dist/ui/static/**` served by `@oscharko-dev/keiko-server`          | Runtime artifact is stable; hashed filenames may change between releases. |

The root manifest exports only `"."`. There are no root subpath exports. This monolithic root
surface is the approved external install-time and import-time contract. The authoritative
machine-readable export allowlist lives in
[`scripts/root-package-surface.contract.json`](../scripts/root-package-surface.contract.json) and is enforced
against both the packaged JavaScript surface and the packaged declaration surface.

## Bundled internal workspace packages

The root product depends on and bundles the following private runtime packages as implementation
details of the shipped artifact:

```text
@oscharko-dev/keiko-activity-log
@oscharko-dev/keiko-cli
@oscharko-dev/keiko-connector-runtime
@oscharko-dev/keiko-connectors
@oscharko-dev/keiko-contracts
@oscharko-dev/keiko-evaluations
@oscharko-dev/keiko-evidence
@oscharko-dev/keiko-git
@oscharko-dev/keiko-harness
@oscharko-dev/keiko-local-knowledge
@oscharko-dev/keiko-memory-capture
@oscharko-dev/keiko-memory-consolidation
@oscharko-dev/keiko-memory-governance
@oscharko-dev/keiko-memory-retrieval
@oscharko-dev/keiko-memory-vault
@oscharko-dev/keiko-mcp
@oscharko-dev/keiko-model-gateway
@oscharko-dev/keiko-quality-intelligence
@oscharko-dev/keiko-sandbox
@oscharko-dev/keiko-sdk
@oscharko-dev/keiko-security
@oscharko-dev/keiko-server
@oscharko-dev/keiko-tool-catalog
@oscharko-dev/keiko-tools
@oscharko-dev/keiko-verification
@oscharko-dev/keiko-workflows
@oscharko-dev/keiko-workspace
```

These package names document the composition of the shipped product for architecture and verification
purposes only. They are not an approved customer install-time API surface, and consumers should not
treat their package names or package-local `exports` maps as a supported contract. The supported
external contract remains the root `@oscharko-dev/keiko` surface, the `keiko` CLI, and the bundled
UI runtime assets listed above.

`@oscharko-dev/keiko-ui` is intentionally not bundled as a runtime package. The shipped runtime
artifact is the static export under `dist/ui/static/`.

## Programmatic SDK

`@oscharko-dev/keiko-sdk` owns the programmatic SDK implementation surface inside the monorepo. The
root product barrel may compose SDK-facing exports, but the approved external contract is still the
root `@oscharko-dev/keiko` import surface. The compatibility alias `SDK_VERSION` is defined by
`@oscharko-dev/keiko-sdk` and consumed internally by the CLI and server from that package directly.

### Reviewed workspace and readiness helpers

1.2.1 adds the Workbench integration helpers below to the root barrel. They reuse their
original workspace and gateway implementations; exporting them does not create a runtime
authority grant or activate the original OpenCode host.

| Root exports                                                                                                                                 | Existing boundary and owning proof                                                                                                                                                                                                                                                                                                                                                                 |
| -------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `discoverWorkspacePaths`, `WORKSPACE_PATH_DISCOVERY_MODES`, `WORKSPACE_PATH_DISCOVERY_LIMITS`, `WORKSPACE_PATH_DISCOVERY_TRUNCATION_REASONS` | Workspace-contained, denied-path-aware metadata discovery with closed requests, bounded output and explicit incomplete coverage. `workspacePathDiscovery.test.ts` and the root-surface tests cover invalid scopes before IO, excluded paths and output limits.                                                                                                                                     |
| `executionControlledWorkspaceFs`, `StructuralExecutionStoppedError`                                                                          | Cancellation/deadline decoration of a caller's existing filesystem port, preserving its exact owned-root authority. This wrapper grants no new filesystem access and performs no redaction itself; callers must retain the owning contained read lane. `structuralExecution.test.ts` covers authority preservation and stopped IO; the root-surface tests invoke the same exported implementation. |
| `readGatewayReadinessChatCompletionResponse`                                                                                                 | Bounded decoding of a supplied JSON/SSE response through the original gateway stream assembler. It does not send a provider request or claim model availability. The gateway readiness tests retain stream, compatibility and cancellation controls; the root-surface tests cover JSON decoding and the response-size refusal.                                                                     |

The associated declaration-only additions are `StructuralExecutionControl` and the
`WorkspacePathDiscoveryEntry`, `WorkspacePathDiscoveryMode`, `WorkspacePathDiscoveryRequest`,
`WorkspacePathDiscoveryResult`, `WorkspacePathDiscoveryStats` and
`WorkspacePathDiscoveryTruncationReason` types. The runtime and declaration allowlists are
derived from the actual fresh root build by the existing package-surface producer. No root
export is removed, no root package entry point is added, and no raw filesystem adapter is exported.

The same release adds `CallerAttemptAdmissionError` to distinguish refusal by the caller's
remaining grant from provider context overflow; the declaration-only `GatewayRetryNotice` and
`GatewayRetryObserver` types describe bounded retry observations. `decodeHtmlEntities`,
`decodeHtmlAttributeEntities` and `decodeXmlEntities` expose the existing document decoding
semantics. The source-query helpers
`containsNumberedCompoundQueryTerm`, `isNumberedCompoundQueryTerm` and
`hasRecursiveTraversalQuery` classify query intent; they grant no source authority or budget.

The internal contracts package also provides `runtime/coding-app-session-pairing` so desktop
startup can import the existing pairing codecs without loading channel/history validators. The
existing `runtime/coding-app-session` path re-exports the same functions and constants. Malformed
fragments still return `undefined`; unexpected decoder faults reach the existing body-free client
diagnostic boundary. This internal leaf is not a new root product API or a pairing authority grant.

In the same way, `runtime/task-workspace-primitives` carries the caller-facing
`WorkspaceFailureClass` vocabulary with `isWorkspaceFailureClass` and the in-place workspace id
namespaces with `isInPlaceWorkspaceId`, so desktop startup reads them without loading the
task-workspace lifecycle, binding and reconciliation validators. The existing
`runtime/task-workspace` path re-exports the same functions and constants. This internal leaf
grants no workspace authority and adds no root product API.

## Version ownership

The single authoritative product version constant is `KEIKO_PRODUCT_VERSION` in
`@oscharko-dev/keiko-contracts`. `@oscharko-dev/keiko-sdk` re-exports that value as `SDK_VERSION`
for compatibility. The root `package.json` `"version"` field is kept in lockstep with
`KEIKO_PRODUCT_VERSION`.

## Stability notes

- 1.16.0: CLI entrypoints are unchanged. The root runtime exports add `isEgressOnlyConfigFile` from
  the model gateway, which tells whether a configuration file only carries valid proxy and
  certificate settings.
- 1.14.0: The root exports and CLI entrypoints are unchanged. Stable releases can first appear on
  npm `next` with an exact version. The updater continues to follow npm `latest` and GitHub Latest.
  The catalog's `publicationChannel` records the initial release decision. Its `distTag` continues
  to identify the installed client's update contract.
- 1.14.0 (#3897): The UI store upgrades to schema 117 on first start. Migration 116 recorded the
  former Windows run choice; its table stays as installation history. Migration 117 adds opaque
  Chat composer write ownership, retained draft text and message-scoped draft recovery.
- 1.14.0 (#4931) removes the Windows per-project run preference endpoint. The authenticated
  `PUT /api/coding-workbench/protection-notice` also accepts `{ "shown": true }` and returns
  `{ "show": true }` for the first native Windows notice in this installation. The existing
  session close operation keeps its own lifetime.
- 1.8.1: CLI entrypoints and root exports are unchanged. `@oscharko-dev/keiko-contracts` adds
  `verificationOverallStatus`, and a verified-commit result adds the reason `earlier-check-failed`
  with the field `failedChecks`. A verification report with a skipped step now has the verdict `skipped`,
  and the report guard rejects it labelled `passed`. A cancelled, failed, timed-out, resource-exceeded
  or denied step, and a cancelled, refused, failed or timed-out dependency bootstrap, take precedence
  over `skipped`.
- 1.8.0: CLI entrypoints and root exports are unchanged. The server adds the authenticated route
  `/api/coding-workbench/protection-notice`, which remembers until the next start that a person
  closed the notice about a missing process guard (#4931). The task-workspace routes `/active`,
  `/local`, `/folder` and `/folder/attempt` accept `placeChosen: true`. Without it `/active`,
  `/local` and `/folder` answer 409 `PLACE_CHOICE_REQUIRED` when the selection would move a Workbench
  from a worktree into the person's own folder; `/folder/attempt` binds nothing, and its token is
  valid only for a `/folder` request with the same choice. `/folder` names a repository with
  `FOLDER_IS_REPOSITORY`; it answered `INVALID_REQUEST` before (#4931). The first start upgrades the
  UI store to schema 113, which earlier versions refuse to open (#4931).
- 1.7.2: CLI entrypoints, root exports and server routes are unchanged. A settled Chat turn
  releases its tool authority, and revoked authorities no longer hold live capacity (#4931). A
  runtime sandbox attestation may carry `isolation: "process-guard-unavailable"` when a Windows run
  started without its process supervisor (#4931).
- 1.7.1: CLI entrypoints, root exports and server routes are unchanged. The gateway's `NO_PROXY`
  matcher is shared with the server's verifier registry (#4924); it is not a root product export.
- 1.7.0: CLI entrypoints and root exports are unchanged. The server adds the source confirmation
  for broad Knowledge Pod folders (`local-knowledge.source.confirmation-required`) and the
  internal workspace packages add the source-breadth and macOS step-custody helpers (#4899, #4878);
  none of them is a root product export.
- 1.6.0: CLI entrypoints and root exports are unchanged. The server adds the authenticated route
  `GET`/`PUT /api/coding-workbench/model-choice`, which keeps the Coding Workbench's model choice
  across restarts, browsers and updates; a new Chat without an explicit model starts with the chat
  model the person used last (#4849).
- 1.5.19: CLI entrypoints are unchanged. `@oscharko-dev/keiko-contracts/bff-wire` adds
  `isMemoriaVivaOffered()`, the one decision whether the release offers MemoriaViva (#4846), and the
  workspace refusal reason `keiko-data-folder` (#4847). The internal contracts leaf
  `runtime/task-workspace-primitives` is new and re-exported unchanged by `runtime/task-workspace`
  (#4756).
- 1.5.18: CLI entrypoints are unchanged. `@oscharko-dev/keiko-contracts` adds
  `CODING_APP_SESSION_PAIRING_MAX_AGE_MS`, the shared bound of a launcher pairing link (#4801).
- 1.5.17: CLI entrypoints and root exports are unchanged. The Coding runtime failure codes in
  `@oscharko-dev/keiko-contracts` gain `runtime-path-lookup-denied` (#4774).
- 1.5.16: CLI entrypoints are unchanged. The root barrel only adds exports: the document port of the
  connected-folder tool (`ConnectedFolderDocuments`, `ConnectedDocumentRead`, `ScopeDocumentSearch`,
  `searchScopeDocuments`, `connectedDocumentLines`, `rankConnectedDocumentLines`) (#4757). The
  `@oscharko-dev/keiko-contracts` barrel adds the Coding run selection, run memory, Chat model status
  and launcher secret exports, and drops the retired memory proposal, consolidation and health scan
  wire types and constants together with `validateMemoryAcceptance`, `validateMemoryArchive` and
  `validateMemoryRejection` (#4214, #4681, #4679).
- 1.5.15: CLI entrypoints, root exports and UI stores are unchanged. The
  `@oscharko-dev/keiko-contracts` barrel adds the `GitHubChatToolAuthoritySubject` type for the
  GitHub connector. The new private package `@oscharko-dev/keiko-connector-runtime`, split out
  of the server in #4618, is bundled like the other workspace packages.
- 1.5.14: CLI entrypoints, root exports, UI stores and the contracts barrel are unchanged.
- 1.5.13: CLI entrypoints, root exports and UI stores are unchanged. The
  `@oscharko-dev/keiko-contracts` barrel adds the per-call tool detail types
  `CodingSafeActivityToolDetail` and `CodingAppSessionToolDetailResponse`, read through the new
  authenticated app-session route `GET /api/coding-workbench/app-session/channel/tool-detail`.
- 1.5.12: CLI entrypoints, root exports and UI stores are unchanged. The
  `@oscharko-dev/keiko-contracts` barrel adds the attached-file prompt reference types
  `CodingWorkbenchPromptAttachedFile` and `CodingWorkbenchPromptWorkspaceReference` and the coding
  activity message attachment types `CodingSafeActivityAttachmentKind` and
  `CodingSafeActivityMessageAttachment`, and drops `ALLOWED_DOCUMENT_MIME_PREFIXES` and
  `ALLOWED_DOCUMENT_MIME_LITERALS`, because every document format is accepted. Its
  `./runtime/bff-wire` subpath adds the attachment reader wire types `AttachmentTextRequestWire` and
  `AttachmentTextResponseWire` with `ATTACHMENT_TEXT_MAX_BYTES` and `ATTACHMENT_TEXT_PARSED_FORMATS`,
  and the server adds `POST /api/desktop/chat/attachments/text` (#4491).
- 1.5.11: CLI entrypoints and UI stores are unchanged. The root barrel only adds exports:
  `scriptTableDigest`, `previewLifecycleScripts`, `SCRIPTS_CHANGED_DENIAL_PREFIX`,
  `SCRIPTS_UNBOUND_DENIAL_PREFIX`, `SCRIPT_BINDING_OUTCOMES` and the types `PreviewLifecycleScripts`,
  `BoundScriptRefusal` and `ScriptBindingOutcome`, the approved package scripts of a verification
  step and the closed vocabulary for scripts that cannot be run unbound (#4491). The MCP Settings API
  gains `POST /api/mcp/servers/import`, which previews a batch and saves it against the preview's
  revision, and the Git commit draft route gains the closed `GIT_DELIVERY_COMMIT_DRAFT_PATH_DENIED`
  and `GIT_DELIVERY_COMMIT_WORKSPACE_AUTHORITY_REVOKED` codes; `@oscharko-dev/keiko-model-gateway`
  adds the internal `./internal/generated-json` subpath (#4575).
- 1.5.10: CLI entrypoints, root exports and UI stores are unchanged. The Git status response gains
  the optional `stagedDigest` field, which older clients ignore, and `keiko start` and
  `keiko restart` refuse a state directory inside the start folder (#4491).
- 1.5.9: CLI entrypoints are unchanged. The root barrel only adds exports: the connected-folder
  Chat tool (`createConnectedFolderToolBudget`, `executeConnectedFolderToolRequest` and their
  types), the turn-scoped workspace index, the workspace path-case and ignore helpers
  (`workspacePathCase`, `platformPathCase`, `isCaseInsensitivePathCase`, `compileWorkspaceIgnore`,
  `isCredentialNamedSegment`, `isSystemNoiseEntry`, `isWindowsDriveRoot`) and the Maven step
  planner (`isMavenProject`, `mavenTestArguments`, `planMavenSteps`). The UI store moves to schema
  84, which rebuilds the coding run snapshot table for the Windows step supervisor's closed causes
  and carries every row forward (#4491).
- 1.5.8: CLI entrypoints, root exports and UI stores are unchanged. Long work keeps running: a
  Coding run or Chat turn may work 480 minutes and make 10,000 tool calls, and one terminal, task,
  container or governed Coding command may run 30 minutes. The terminal policy summary
  (`GET /api/terminal/policy`) reports that value as `limits.defaultTimeoutMs`. A Chat tool
  transcript may carry an optional `contextElision` marker (#4491).
- 1.5.7: CLI entrypoints, root exports and UI stores are unchanged. On macOS a coding run reads
  the person's Maven and npm repositories through Keiko's repository relay (ADR-0184), and its
  shell can no longer write an opened repository's `.git/hooks` (#4491).
- 1.5.6: CLI entrypoints, root exports and UI stores are unchanged. A second `keiko start` while
  Keiko runs leaves a live, verified instance running when its health answers late (#4504).
- 1.5.5: CLI entrypoints, root exports and UI stores are unchanged; the Windows coding-runtime
  package pin moves to 1.1.7 (#4068).
- 1.5.4: CLI entrypoints remain stable, and no root export is removed. The root barrel adds the
  constant `ISOLATION_UNAVAILABLE_DENIAL_PREFIX`, the closed opening of a verification step denied
  because no enforcing isolation backend is qualified on the computer. Windows coding runs are confined without an
  installed service (ADR-0043 D21), so `POST /api/coding-workbench/runtime/gateway-service/repair`
  and its five service-state unavailable reasons are removed; `keiko gateway-service` stays so an
  existing service can be uninstalled. UI schema 80 and 81 carry existing stores forward.

- 1.5.3: root exports and CLI entrypoints remain stable. Every stable `latest` release carries the
  standalone folder package of each desktop target as a release asset: `keiko-macos-arm64.standalone.zip`,
  `keiko-macos-x64.standalone.zip` and `keiko-windows-x64.standalone.zip`. The npm folder package is
  not a release asset; an administrator builds it from the published release as described in
  [the npm folder package guide](release/standalone-npm-package.md#build-a-package). The Jira
  template API adds `POST /api/skills/jira-templates/options` for guided template editing.
  `keiko start` and `keiko restart` accept `--launch-order MS`, and `keiko stop` accepts
  `--unless-launched-after MS`, which leaves Keiko open with exit code 3 when a start with a later
  order opened it; a start without `--launch-order` is ordered by the time it began. Every start
  records its order in the state directory (`ui.launch-order`), and a stop clears it. The npm folder
  package's start files order their starts and Stops this way. Figma
  Snapshot records without a provenance version stay readable. Existing stores carry forward
  unchanged.

- 1.5.2: root exports remain stable. `keiko start` accepts `--provisioned-config PATH`, which adopts an
  administrator's gateway configuration for the standalone folder package; `keiko portable launch`
  accepts `--in-place` for the same package. Chat models are activated in Settings > Models; the
  readiness API adds `POST /api/gateway/readiness/deactivation`. Existing stores carry forward
  unchanged.

- 1.5.1: root exports and CLI entrypoints remain stable. Verification history can include the optional denied count. UI schema 79 adds bounded Jira report downloads to the existing store, with existing Chats and history carried forward.

- 1.5.0: root exports and CLI entrypoints remain stable. npm installations now require Node.js
  `>=26.13.1 <27` and npm `>=11.20.0 <12`; portable distributions carry their own runtime. Jira
  workflows, memory learning and document parsing expand within the existing product surfaces.
  The UI store moves from schema 58 to 78, Memory Vault from 11 to 13 and Knowledge from 33 to 34.
  Migrations preserve existing state, but a downgrade needs a matching pre-update backup and its keys.

- 1.4.0: root exports and CLI entrypoints remain stable. Chat adds Jira write, draft and report
  tools, requirement tools on Knowledge Pods and PowerPoint indexing. The UI store moves from schema
  56 to 58 with additive migrations.

- 1.3.5: root exports and CLI entrypoints remain stable. The Coding Workbench sidecar profile
  judges the selected model's own readiness and accepts `check=1` to check it; an unanswered
  tool-calling check reports `tool-calling-unverified`. No schema migration.

- 1.3.4: root exports and CLI entrypoints remain stable. Chat adds revision-bound private
  continuity checkpoints and bounded archive discovery; original messages remain canonical,
  and token-estimate provenance does not imply a model-independent memory-quality guarantee.
  Local SQLite schema migrations 55/56 are automatic. Coding Workbench adds governed task
  branch creation and issue-free draft PR delivery while preserving protected integration.

- Removing a root-barrel export or renaming a CLI flag is a breaking change.
- 1.3.3: root exports and CLI entrypoints remain stable. Authenticated MCP Settings routes add
  shared OAuth start, status, cancellation and revocation for Chat and Coding Workbench. Existing
  server definitions remain readable; unbound legacy OAuth records require central sign-in again.
  Provider ownership and credential-generation checks remain internal execution boundaries.
- 1.3.2: root exports, CLI entrypoints and local server routes remain unchanged. The release fixes
  server-sent event flow control (a large frame is queued until the reader drains instead of ending
  the stream), raises the Coding changeset limits to 8 MiB per changeset and 64 MiB per run, returns
  a byte-capped Git diff as a bounded truncated view, and keeps a proven chat model selectable while
  its provider is busy. The model gateway package adds the `ProviderResponseInvalidError` export.
  No customer database schema migration is introduced.
- Unreleased: `KEIKO_CONTENT_REDACTION` reads differently (owner decision, 2026-11-04). What a person
  reads and what the model receives lose only the credential floor by default; only `on` lowers the
  threshold back to the strict projection, and an unrecognized value warns and keeps redaction.
- 1.3.1: root exports, CLI entrypoints and local server routes remain unchanged. The release fixes
  Coding Workbench, editor, Git-change Chat and Linux sandbox behaviour. The server reads the new
  deployment environment variable `KEIKO_CONTENT_REDACTION` once at startup: only the exact value
  `off` lets Chat preserve authorized document content. Coding Workbench model answers are
  preserved in every installation, with the same credential floor. The workspace packages add the matching
  content-policy contract and security exports. No customer database schema migration is introduced.
- 1.3.0: root exports and CLI entrypoints remain unchanged. The macOS optional coding-runtime
  dependencies move to 1.1.4 (OpenCode 2.1.4). The local server adds authenticated Coding History
  import and export routes for the Workbench UI. No customer database schema migration is introduced.
- 1.2.7: root exports and CLI entrypoints remain unchanged. Portable update coordination, locking
  and recovery share the canonical runtime-state directory independently of UI database storage.
  No customer database schema migration is introduced. Published source updaters require the
  documented one-time bootstrap before using the corrected handoff.
- 1.2.6: root exports and CLI entrypoints remain unchanged. Portable updater admission consumes
  authenticated future release-impact entries and measured archive expansion metadata. Native
  macOS application ownership is independent of the optional Endpoint Security Coding backend.
  Existing workspace state and database schemas are retained.
- 1.2.5: the root exports and CLI entrypoints remain unchanged. Existing authenticated local
  session routes add bounded browser approval, expiration and revocation. Forward-only SQLite
  migrations V45 and V46 persist browser approvals and shared Chat creation intents. Source
  ownership, updater recovery and syntax-preserving privacy are hardened through existing
  contracts. Compact test-generation skills add instructions without execution authority or
  a demonstrated universal model-quality guarantee; unfulfilled acceptance remains in #4051.
- 1.2.4: the root exports and CLI entrypoints remain unchanged. Chat gateway waiting,
  connected-source selection, restored source presentation and repository retrieval are hardened
  through existing contracts. Java/Spring Boot and React/MUI/Vitest Markdown skill candidates
  remain reviewable instructions, with qualification limits tracked in #4040. Windows OpenCode
  metadata and home resolution remain confined to private host state.
- 1.2.3: the root exports and CLI entrypoints are unchanged from v1.2.2. Authenticated
  local Chat routes add private draft revision handling, backed by forward-only SQLite migration
  V44. Speech transcription retains its route contract while browser clips are normalized before
  upload. Skill recovery and source-reference validation extend existing application contracts;
  no public package entrypoint or execution authority is added.
- 1.2.2: the root runtime/declaration export contract and CLI entrypoints are unchanged from
  v1.2.1. Private Markdown skills extend authenticated local Chat routes and the existing UI
  store, including explicit per-chat selection and protected context accounting. Document-to-skill
  drafting is an optional output kind of the existing Prompt Enhancer. These local application
  contracts do not add a public root package entrypoint or an OpenCode skill API. SQLite migrations
  V42 and V43 are forward-only; existing chats initially have no selected skill.
- 1.2.1: relative to the actual v1.2.0 export contract, the root adds
  `CallerAttemptAdmissionError`, `StructuralExecutionStoppedError`,
  `WORKSPACE_PATH_DISCOVERY_LIMITS`, `WORKSPACE_PATH_DISCOVERY_MODES`,
  `WORKSPACE_PATH_DISCOVERY_TRUNCATION_REASONS`, `containsNumberedCompoundQueryTerm`,
  `decodeHtmlAttributeEntities`, `decodeHtmlEntities`, `decodeXmlEntities`,
  `discoverWorkspacePaths`,
  `executionControlledWorkspaceFs`, `hasRecursiveTraversalQuery`,
  `isNumberedCompoundQueryTerm` and `readGatewayReadinessChatCompletionResponse`.
  Declaration-only additions are `GatewayRetryNotice`, `GatewayRetryObserver`,
  `StructuralExecutionControl`, `WorkspacePathDiscoveryEntry`, `WorkspacePathDiscoveryMode`,
  `WorkspacePathDiscoveryRequest`, `WorkspacePathDiscoveryResult`, `WorkspacePathDiscoveryStats`
  and `WorkspacePathDiscoveryTruncationReason`. No root export is removed. The root package still
  exports only `"."` and keeps the existing `keiko` CLI entrypoint. The source, runtime and
  declaration allowlists are verified against the assembled package.
- 1.2.0: relative to 1.1.13, the root surface adds `assumedChatCapability`,
  `decodeTextFileBytes`, `discoverGatewayContextWindow`, `hasSymbolRelationshipQuery` and
  `requestedSourceInspectionExtensions`, plus the declaration-only types `ContextWindowReport`,
  `GatewayContextWindowDiscovery` and `GatewayContextWindowDiscoveryRequest`. No root export is
  removed or renamed in the machine-readable allowlist. Workbench discovery and controlled
  filesystem helpers documented above first appear in 1.2.1, not the published v1.2.0 contract.
  Support tooling uses `keiko support export` to create a private canonical report and
  `keiko support analyze FILE --json` to validate it before machine consumption. `--out` selects a
  directory, not a filename; raw logs, legacy bundles and inclusion flags are refused. Browser
  downloads use the canonical compressed report. The UI Support ID is a local selection key;
  exported reports use artifact-local references. See the
  [support workspace guide](observability/support-workspace.md) for the accepted input contract and
  compatibility limits. These report semantics must not be inferred from unchanged command names.
  The owner-selected 1.2.0 release records this support CLI compatibility exception in its release
  catalog. Existing scripts and retired bundles have no verified automatic conversion, so the
  updater requires manual review rather than offering a one-click carry-forward.
- 1.0.0 (2026-09-12): the first stable major. The customer-facing surface is unchanged from
  0.3.17 — no root-barrel export, CLI flag, or package entry point was added, removed, or
  renamed by the bump itself. What changes is the promise around that surface: `1.x` is now the
  supported line (see SECURITY.md), so a breaking change to it requires a new major release.
- 1.0.1 (2026-09-14): the first published 1.x release, with the 1.0.0 surface unchanged. The
  v1.0.0 GitHub release could not receive its downloads under immutable releases, and its tag
  name can never carry another release, so 1.0.0 was never published.
- 1.0.2 through 1.0.5 (2026-09-15 through 2026-09-18): release automation, Coding Workbench
  reliability, update/install hardening and build-tool maintenance changed without adding, removing
  or renaming a root export, CLI flag or package entry point. The approved external surface remains
  the 1.0.1 surface described above.
- 1.1.0 (2026-09-20): Activity Log Wave 1 (machine-reconstruction contract, segments,
  readiness, loss, proofs, incidents, quality gate and queries), Workbench migration to
  OpenCode 2 with per-conversation task history, turn-based Digital Twin voice, one-button
  release automation, and various chat/workbench UX polish changed without adding, removing or
  renaming a root export, CLI top-level command, or package entry point. The approved external
  surface remains the 1.0.1 surface described above.
- 1.1.1 (2026-09-21): the customer patch for self-hosted LiteLLM gateways — the Coding Workbench
  admits every chat model with a fresh tool-calling proof, proves an undeclared context window
  and renews an expired tool-calling proof by itself, and Knowledge Pod indexing shortens an
  embedding input the endpoint rejects for its size — changed without adding, removing or
  renaming a root export, CLI top-level command, or package entry point. The approved external
  surface remains the 1.0.1 surface described above.
- 1.1.5 (2026-09-22, #3565): the Coding Workbench starts runs in repositories whose origin is not
  on github.com (a foreign-origin repository identity inside the server) — changed without adding,
  removing or renaming a root export, CLI top-level command, or package entry point. The approved
  external surface remains the 1.0.1 surface described above.
- 1.1.4 (2026-09-22, #3565): the Coding Workbench runtime failure-code union gains
  `model-unavailable` and `workspace-unqualified` (`CodingWorkbenchRuntimeFailureCode`,
  `CODING_WORKBENCH_RUNTIME_FAILURE_CODES` in `@oscharko-dev/keiko-contracts`), the codes a refused
  run start answers with instead of the generic `authority-resolution-failed`. Additive: no root
  export, CLI top-level command, or package entry point changes. The approved external surface
  remains the 1.0.1 surface described above.
- 1.1.3 (2026-09-22, #3565): the npm tarball is back in the 1.1.1 shape. 1.1.2 embedded the
  external runtime dependency closure (20 third-party packages) to repair `npm install -g`, which
  doubled the artefact, and a repository firewall in front of a customer's registry could not
  evaluate it. The publisher and the install smoke now stage the vendored workspaces only and
  declare third-party runtime dependencies — changed without adding, removing or renaming a root
  export, CLI top-level command, or package entry point. The approved external surface remains the
  1.0.1 surface described above.
- 1.1.2 (2026-09-21, PR #3577): the Coding Workbench runs on an npm installation through the
  digest-verified runtime packages, optional dependencies of the main package,
  `@oscharko-dev/keiko-coding-runtime-darwin-arm64` and `@oscharko-dev/keiko-coding-runtime-darwin-x64`,
  and binds repositories whose base branch uses parentheses or `+ @ = ,` — changed without adding,
  removing or renaming a root export, CLI top-level command, or package entry point of
  `@oscharko-dev/keiko`. The runtime packages export nothing; Keiko locates them by name and
  verifies their content. The approved external surface remains the 1.0.1 surface described above.
- 0.3.17 (2026-09-10, PR #3452): the root barrel gains `boundWorkspaceFs` from
  `@oscharko-dev/keiko-workspace` — the filesystem port a consumer should resolve paths through for a
  `WorkspaceInfo` (the owned-root port the managed-worktree prover bound to it, else the caller's
  fallback). Additive: it lets every spawn boundary that only holds a `WorkspaceInfo` act under a
  Keiko-managed root's own authority instead of re-admitting it under the user-workspace rules;
  minting that authority stays on the pinned internal subpath and is not part of the root surface.
- The published 0.2.15 realtime voice/default/tool symbols remain compatibility-only exports. The
  productive Twin pipeline requires explicit deployment aliases and never consumes those defaults,
  provider-native tools, voices, or assistant-response configuration.
- Internal workspace packages are private implementation details; adding, removing, renaming, or
  ceasing to expose a package-local export is not by itself a supported customer contract change
  unless the root product surface changes.
- The static UI export's internal filenames, hashes, and chunk layout are not part of the public contract.

## Verification

`npm run check:package-surface:assembled`, `npm run check:version-consistency`, and
`npm run smoke:install` enforce the packaged-surface baseline before publish. The assembled surface
command performs the build, CLI-mode preparation, static UI export, and required build-artifact and
host-native pruning before invoking the standalone fail-closed `check:package-surface` checker.
