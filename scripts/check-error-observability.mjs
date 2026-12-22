#!/usr/bin/env node
// RB-6 release gate (GEN-OBS-DIAGNOSTICS-901, CORRELATION-103/402/601) — Server error observability.
//
// Drives the REAL built artifacts (packages/*/dist) across a STRATIFIED SAMPLE of >=10 distinct
// emitServerDiagnostic / structural-log-port call sites, one per package/lane this epic touched:
//
//   1. server.top-level-catch          — keiko-server, the request-entry catch (unchanged, full HTTP
//                                         round trip: opaque 500, header echo, no-leak, UI-id honoured)
//   2. sink.terminal-event-tee         — keiko-server, the harness/workflow terminal-event tee (sink.ts)
//   3. memory-handlers.handleGetMemory — keiko-server, a memory-handlers route catch
//   4. memory-handlers.handleListMemories — keiko-server, a second, differently-shaped memory-handlers catch
//   5. memory-handlers.handlePinMemory — keiko-server, a third memory-handlers catch
//   6. voice-realtime.negotiation-failure — keiko-server, the voice control-plane negotiation failure
//   7. memory-maintenance-handlers.resolveMemoryRetentionPolicy — keiko-server, an env-driven catch
//   8. memory-maintenance-handlers.resolveMaintenanceAutonomyMode — keiko-server, a store-driven catch
//   9. memory-consolidation.log-port.sink-failed — keiko-memory-consolidation's own structural log port
//  10. memory-consolidation.summary-fallback — keiko-memory-consolidation's runConsolidation fallback path
//  11. security.macos-keychain.fallback — keiko-security's own structural log port
//  12. quality-intelligence.capsule-store-open — keiko-server, the QI capsule resolver's store-open
//                                         catch, which swallowed the failure before #3532
//
// Before this widening the gate forced exactly ONE synchronous throw through the top-level server.ts
// catch and asserted against exactly one produced record — real coverage of the other ~100
// emitServerDiagnostic/structural-log-port call sites across the repo was zero. Each site below is
// exercised by calling the REAL production function (imported from its built dist, or its public
// package export) with a fault injected at the narrowest possible seam, then asserting the SHAPE of
// the diagnostic/log record it produces (operation/op, category/source, errorClass, and any
// site-specific fields) — not merely that "some emit call happened".
//
// It goes RED against the pre-RB-6 defect (site 1: a bare `.catch(() => { ... })` that discards the
// error and emits an id-less 500) and against a bare `catch {}`/dropped-diagnostic regression at any
// of sites 2-11 (each fails closed with `records.length !== 1` or a shape mismatch, never a silent
// pass). This is the standalone, workflow-wired counterpart to the in-suite regression tests
// (server.test.ts / chat-stream-handlers.test.ts / memory-handlers.test.ts / voice-realtime.test.ts /
// sink.test.ts / consolidate.test.ts / log-port.test.ts, one per site above).

import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { URL, fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

const here = dirname(fileURLToPath(import.meta.url));
const scriptPath = fileURLToPath(import.meta.url);
const serverEntry = resolve(here, "../packages/keiko-server/dist/index.js");

const SECRET_MARKER = "gate-secret-DO-NOT-LEAK";
const ID_PATTERN = /^[A-Za-z0-9._-]{8,128}$/;
const HOST = "127.0.0.1";
const REPO_ROOT = resolve(here, "..");

export const SERVER_TOP_LEVEL_SITE_ID = "server.top-level-catch";
export const MIN_STRATIFIED_SITES = 10;

function fail(message) {
  console.error(`check:error-observability FAIL — ${message}`);
  process.exit(1);
}

// Throws (never exits the process) so both `main()`'s CLI failure path and a vitest assertion can
// use the same shape checks — `fail()` is reserved for `main()`'s own top-level orchestration.
function check(condition, message) {
  if (!condition) throw new Error(message);
}

function propertyNameText(name) {
  return ts.isIdentifier(name) ||
    ts.isPrivateIdentifier(name) ||
    ts.isStringLiteral(name) ||
    ts.isNumericLiteral(name)
    ? name.text
    : name.getText();
}

function isClassMember(node) {
  return (
    (ts.isMethodDeclaration(node) ||
      ts.isGetAccessorDeclaration(node) ||
      ts.isSetAccessorDeclaration(node) ||
      ts.isConstructorDeclaration(node) ||
      ts.isPropertyDeclaration(node)) &&
    ts.isClassLike(node.parent)
  );
}

// Class members get their own owner, `Class.member`, so two catches in different methods of one
// class never share a key: the legacy register counts findings per owner, and a shared key would
// let a new silent catch in one method hide behind a fixed one in another.
function classMemberName(member) {
  const className = member.parent.name?.text ?? "<class>";
  if (ts.isConstructorDeclaration(member)) return `${className}.constructor`;
  const memberName = propertyNameText(member.name);
  if (ts.isGetAccessorDeclaration(member)) return `${className}.get ${memberName}`;
  if (ts.isSetAccessorDeclaration(member)) return `${className}.set ${memberName}`;
  return `${className}.${memberName}`;
}

function functionOwnerName(node) {
  if (ts.isFunctionDeclaration(node) && node.name !== undefined) return node.name.text;
  if (isClassMember(node) && !ts.isPropertyDeclaration(node)) return classMemberName(node);
  if (!ts.isFunctionExpression(node) && !ts.isArrowFunction(node)) return undefined;
  const holder = node.parent;
  if (ts.isVariableDeclaration(holder) && ts.isIdentifier(holder.name)) return holder.name.text;
  return isClassMember(holder) ? classMemberName(holder) : undefined;
}

function catchFunctionName(node) {
  for (let current = node.parent; current !== undefined; current = current.parent) {
    const owner = functionOwnerName(current);
    if (owner !== undefined) return owner;
  }
  return "<anonymous>";
}

// Exact, reviewed clean-up boundaries only. A naming convention is not authority to discard a
// failure: every exception must identify one source file and one function, with its reason kept
// beside the gate. Additions are review-visible and cannot accidentally exempt a same-named catch
// elsewhere.
const REVIEWED_FAILURE_PATH_EXEMPTIONS = new Map(
  Object.entries({
    "packages/keiko-tools/src/git-mutation-node.ts:reportConversionCleanup":
      "A cleanup report port that throws cannot replace the conversion's result; the lost report, like an absent port, surfaces only as the closed Node process warning KEIKO_GIT_CONVERSION_CLEANUP_UNREPORTED (the same accepted gap as KEIKO_GIT_CLEANUP_UNREPORTED); the port the server wires (logGitIndexCleanupIncomplete) is a plain log write that does not throw (#4573).",
    "packages/keiko-tools/src/git-mutation-node.ts:sequencerRefusal":
      "An unreadable merge, cherry-pick or revert state is returned with its error as the closed refusal sequencer-unreadable; the caller refuses the commit with it and records it on the registered git.delivery.commit-refused line (failureKind, frames and causeChain of the error, the mutation's correlation id). An unreadable state is refused like one that is present; nothing is committed (#4573).",
    "packages/keiko-workspace/src/gitConversionSandbox.ts:withGitConversionSandbox":
      "A private conversion Git directory that cannot be removed is passed to the caller's onCleanupFailure port, which the staging runner records as git.index-transaction.cleanup-incomplete (directories 1, the error's failureKind, frames and causeChain, the operation's correlation id). The conversion's own result is never replaced by a cleanup failure (#4573).",
    "packages/keiko-workspace/src/gitIndexTransaction.ts:stepFailed":
      "A cleanup step that threw is counted into the GitIndexCleanupReport / GitRefLockCleanupReport the caller's log port receives (git.index-transaction.cleanup-incomplete, with the mutation's correlation id); the settled transaction result is never replaced by a cleanup failure and the error class is intentionally not recorded, because every class leaves the same leftover (#4491).",
    "packages/keiko-tools/src/git-mutation-node.ts:deliverCommitRefusal":
      "A log port that throws cannot replace the closed commit refusal it was told about; the lost line surfaces only as the closed Node process warning KEIKO_GIT_COMMIT_REFUSAL_UNREPORTED, which no product code forwards to the Activity Log today (the same accepted gap as KEIKO_GIT_CLEANUP_UNREPORTED); the port the server wires (logGitCommitRefused) is a plain log write that does not throw (#4491).",
    "packages/keiko-workspace/src/gitIndexTransaction.ts:attempt":
      "A lock or directory check that threw is treated as an unreleased lock in the cleanup report the caller's log port receives (git.index-transaction.cleanup-incomplete); the check cannot change the settled result (#4491).",
    "packages/keiko-workspace/src/gitIndexTransaction.ts:deliverCleanupReport":
      "A report port that throws cannot replace the settled transaction result; the failure surfaces only as the closed Node process warning KEIKO_GIT_CLEANUP_UNREPORTED. No product code forwards process warnings to the Activity Log today, so a throwing or absent port is a known observability gap: the port the server wires (logGitIndexCleanupIncomplete) is a plain log write that does not throw, and the gap is accepted rather than hidden (#4491).",
    "packages/keiko-server/src/coding-runtime/opencodeTurnIndex.ts:readAt":
      "A throwing index read inside a governed transaction becomes the closed state `failed`; readGovernedTransitions reports it as the closed reason `index-read-failed` and RuntimeGitService.mutateIndex writes it as `indexUnproven` on the registered git.runtime-action line of the mutation's correlation id, after which the Undo owns nothing the read could not prove. The I/O error class is intentionally not recorded, because every class leaves the same unproven state (#4491).",
    "packages/keiko-server/src/editor/windowsStepSupervisor.ts:realDrivePath":
      "A folder whose real path cannot be resolved cannot be shown to be the folder a grant reads, so it is no folder: a named toolchain home is left out, a step's own toolchain folder is refused before launch, and an unresolvable profile leaves profileKnown=false on the registered Windows step supervisor line and refuses every step. A protected credential location (a file or a folder) that cannot be resolved keeps its named path in every comparison. The I/O error class is intentionally not recorded, because every class leads to the same fail-closed outcome (#4496).",
    "packages/keiko-server/src/editor/windowsStepSupervisor.ts:listEntryNames":
      "An unlistable toolchain folder cannot be shown free of credentials, so it is refused fail-closed. The refusal reason `unlistable` is closed and counted in readRootRefusedUnlistableCount on the registered Windows step supervisor line; the I/O error class is intentionally not recorded, because every class leads to the same refusal (#4496).",
    "packages/keiko-server/src/mcp/mcpCredentialRelay.ts:startsToolCall":
      "Pure classification of a relayed MCP body. A body that is not JSON is read as one that may start a tool call (fail closed), so it passes the run's pause gate and authority like one; the MCP server then refuses it, and the exchange records its outcome on the registered coding-runtime.mcp-relay line with the run's correlation id. No parser diagnostic or body text is recorded (#4698).",
    "packages/keiko-connectors/src/atlassian-sync-classify.ts:parseAtlassianJsonValue":
      "Pure bounded JSON syntax validation returns unavailable data. Write transport, sync classification, and Jira/Confluence sync adapters propagate malformed-payload. Existing action/live-search and SyncRun owners project atlassian.action.outcome; real transition, live-search, both provider metadata and item-sync regressions reconstruct failures. Managed Jira arrays delegate to mcp.managed.lifecycle, proven through the real gateway/binder/SDK with malformed JSON. This replaces the retired legacy parseJsonRecord catch; no generic parser exemption.",
    "packages/keiko-connectors/src/atlassian-verification-probe.ts:parseAtlassianVerificationProbe":
      "Pure bounded remote-JSON validation returns the closed invalid-response outcome, never remote text or a parser diagnostic. The credential route owns atlassian.connection.checked; the real Cloud client/route integration asserts exactly one registered invalid-response event for Jira and Confluence HTML responses.",
    "packages/keiko-cli/src/ui.ts:prepareUiProcessScope":
      "Native identity refusal precedes all durable writers. Fixed content-free CLI stderr reports the refusal and startup returns before constructing state; actual absent-port and SQLite controls verify this boundary.",
    "packages/keiko-security/src/native-process-scope.ts:retirePort":
      "Best-effort close during initial admission refusal or after permanent port retirement. Failure grants no authority, does not assert successful closure and cannot reactivate a failed port.",
    "packages/keiko-security/src/native-process-scope.ts:exchange":
      "A failed bounded lookup permanently retires the port. Existing process start/heartbeat exposes unavailable observation; guarded storage refusal uses existing writer-loss evidence. Metadata grants no ownership and liveness remains unknown. Logging through guarded I/O here would recurse.",
    "packages/keiko-security/src/process-scope.ts:localLiveness":
      "This read-only kernel predicate distinguishes confirmed ESRCH from unknown. Unknown retains persistent ownership and cannot authorize reclamation; it is never converted to death.",
    "packages/keiko-security/src/process-scope.ts:observation":
      "A failed observation callback returns the closed unavailable state emitted by the existing process start/heartbeat owner; it cannot restore a failed channel or grant authority.",
    "packages/keiko-security/src/process-scope.ts:liveness":
      "A failed process probe returns unknown to the persistent-state owner. Existing locks and publication guards retain ownership rather than treating callback failure as process death.",
    "packages/keiko-security/src/process-scope.ts:createProcessScope":
      "A failed file-owner callback returns no UID. The existing guarded-I/O owner refuses access and owns its failure evidence; logging from this lower-level ownership probe would recursively require the same authorization.",
    "packages/keiko-server/src/grounded-preselection-reranker.ts:rerankGroundedCandidates":
      "The catch preserves the original error in PreselectionRerankerResult.failure. The connected-context owner persists failureKind, frames and causeChain on selection-details; cancellation is rethrown.",
    "packages/keiko-server/src/grounded-repo-semantic-search.ts:fingerprintPreflight":
      "A failed metadata or containment probe returns unavailable and admits no fingerprint read. The existing semantic freshness observer records the resulting unavailableFileCount on the connected-context source/selection evidence.",
    "packages/keiko-server/src/grounded-worktree-recency.ts:admittedPath":
      "A failed fresh containment or safe-file metadata probe is the fail-closed false result of this path eligibility predicate; it cannot admit a recency path or source read.",
    "packages/keiko-server/src/atlassian/jiraDraftBatchPrompt.ts:parsedObject":
      "Pure parsing of one JSON candidate inside a model answer: a candidate that is not JSON is skipped. An answer without a usable object is a refused page; the batch owner retries it with a correction and records the page outcome and failure on atlassian.jira-draft-batch.",
    "packages/keiko-ui/src/app/components/desktop/jira-tool-outcome.ts:webLink":
      "Pure parsing of a stored browse link: a malformed or non-web link maps to no link, and the issue key is still shown unlinked. It performs no navigation or request.",
    "packages/keiko-workflows/src/bug-investigation/failure-parse.ts:sourceFile":
      "Pure pasted file-URL parsing maps malformed, unsupported or hostile locations to no frame; it performs no filesystem operation or source admission.",
    "packages/keiko-workspace/src/structuralAdapterRequestContext.ts:currentCandidateContentSnapshot":
      "A failed fresh file snapshot cannot certify retained source reuse; the existing live reader revalidates it. Path-denial, workspace-escape and request-stop errors are rethrown before this fail-closed metadata predicate returns absent.",
    "packages/keiko-workspace/src/workspaceIndexStreaming.ts:StreamingWorkspaceIndex.loadSnapshot":
      "The observed index adapter owns durable load-failure evidence. The request marks acceleration unavailable, returns no cached result and retains fresh live traversal; an expired request remains fenced by structural execution control.",
    "packages/keiko-workspace/src/workspaceIndexStreaming.ts:StreamingWorkspaceIndex.finalize":
      "The observed index adapter owns durable save-failure evidence. The request marks acceleration unavailable and stops publication; already collected live source evidence and request cancellation remain authoritative.",
    "packages/keiko-workspace/src/workspaceIndexContent.ts:decodeWorkspaceIndexContent":
      "#4457: a stored lane text that does not inflate within its bound to its recorded length and SHA-256 is a cache miss, never content: the streaming index counts a dropped record (indexSearchMode=persistent-reconciled on the existing completion-details line) and the file is read live through the redacting reader.",
    "packages/keiko-model-gateway/src/http.ts:dispatchGatewayPost":
      "gatewayFetch writes the registered http.gateway-fetch.failed line (closed errorKind, endpoint class, policy reason) for every failure before it rethrows; this catch only maps that already recorded failure to the calling adapter's closed outcome (cancelled, timeout, egress code, transport), which the embedding, speech-to-text and text-to-speech adapters return as their failed result.",
    "packages/keiko-activity-log/src/reader/support-analyze.ts:registeredRecordClassification":
      "The catch deterministically classifies hostile persisted evidence as incomplete or corrupt.",
    "packages/keiko-sandbox/src/darwin-git.ts:chooseAttestedDarwinGit":
      "A rejected selected Git retries only the fixed Command Line Tools candidate under identical attestation. The runtime.confinement.spawned line records the chosen closed source; a second refusal still throws.",
    "packages/keiko-cli/src/ui.ts:safeCliErrorKind":
      "The catch bounds a hostile error classifier to the closed unknown kind before durable logging.",
    "packages/keiko-cli/src/ui.ts:runShutdownHook":
      "The caught hook failure returns as its closed kind, which the process.exiting line records.",
    "packages/keiko-cli/src/gateway-service.ts:resolveRunHelper":
      "The caught resolution failure is carried unchanged in HelperResolution; runAction rethrows it inside its own catch, which persists the registered helper-unavailable failure line with the error's closed kind.",
    "packages/keiko-cli/src/windows-smart-app-control.ts:probeSmartAppControlState":
      "#4569: only the trusted resolver's own refused-system-root and missing-reg.exe errors become the closed unknown that portable.launch.failed records as smartAppControl; every other error propagates. The probe is a diagnostic read after a start already failed and never the owner of the refusal, which keeps its single line on the surface that uses the system root (pinned by the hostile shortcut host root test in portable.test.ts).",
    "packages/keiko-cli/src/node-support.ts:declaredNodeRange":
      "An absent, unreadable or invalid own manifest declares no Node.js range; the verdict becomes the closed unknown value that process.started records as nodeSupport. Start is never refused on it.",
    "packages/keiko-server/src/connected-document-reader.ts:containDocument":
      "A path that cannot be resolved or contained is refused as outside-scope before any byte is read. The owner of the request counts the refusal on its registered line: deniedCount on search.connected-context.document-details, or the closed reason scope-denied on folder.files.operation. The error class is intentionally not recorded, because every class leads to the same refusal (#4757).",
    "packages/keiko-server/src/connected-document-reader.ts:statDocument":
      "A document whose metadata cannot be read becomes the closed omission tool-unavailable, or budget-exhausted past the deadline. The owner of the request records it on its registered line with the request's correlation id: unavailableCount or budgetExhaustedCount on search.connected-context.document-details, or the closed reason unreadable on folder.files.operation (#4757).",
    "packages/keiko-server/src/connected-document-reader.ts:readDocumentBytes":
      "documentReadFailure rethrows a cancellation and turns every other read failure into the closed omission budget-exhausted, outside-scope or tool-unavailable. The owner of the request records it on search.connected-context.document-details or folder.files.operation with the request's correlation id (#4757).",
    "packages/keiko-server/src/launch-directory.ts:resolveSystemName":
      "The resolution failure becomes a closed outcome: an absent path (ENOENT/ENOTDIR) keeps its lexical spelling, which insideProgramFolder still compares, and every other failure is `failed`, which the denying checks read as cannot-be-shown-outside and refuse. Callers record that refusal on the registered body-free workspace-root denial line. The predicate only adds refusals to the read surface and grants nothing.",
    "packages/keiko-server/src/launch-directory.ts:resolveSystemNameAsync":
      "The non-blocking twin of resolveSystemName with the same closed outcome: ENOENT/ENOTDIR keep the lexical spelling insideProgramFolder still compares, every other failure is `failed`, which the denying checks read as cannot-be-shown-outside and refuse. Every asynchronous caller that refuses a request or marks a project unreadable (Files roots, the folder dialog, the clone destination, project creation, the project listing and the chat envelope) asks through pathDeniedAsyncRecorded or the request-scoped projectReadable, which write that refusal once per denied path and request on the registered body-free workspace-root denial line (closed reason, no path) with the request's correlation id. The one unrecorded asynchronous use is the file-search eligibility filter for a nested Git root (canExposeFileSearchGitRoot): it silently leaves a denied nested root out of the results, which is an ordinary exclusion, not a refusal. The predicate itself grants nothing.",
    "packages/keiko-server/src/editor/windowsStepNode.ts:privateStepNode":
      "The caught copy failure is carried unchanged in the refused PrivateStepNode's failure after the partial copy is removed; privateStepNodeFor persists it through emitServerDiagnostic (operation verification.step-node-copy, with frames and the request's correlation id) and refuses the run with StepNodePinMismatchError. No unpinned Node.js ever runs.",
    "packages/keiko-tools/src/git-mutation-node.ts:execUnbornBranch":
      "A failed HEAD or snapshot read or an unavailable ref lock throws before anything is written. failureFromUnbornBranchThrow maps it to a closed GitDeliveryExecutionResult: a ref lock another process holds (EEXIST) is `failed` with errorCode `conflict`; a lock that cannot be created for another reason (for example EACCES) and any Git read failure are `failed` with `precondition-failed`; a timeout or cancellation keeps its own `timeout` or `aborted` result; any other throw (for example a denied command) stays `internal-error`. The governed mutation owner records that result in the git delivery evidence ledger under the action's actionId (not on the Activity Log by correlation id). The re-point never runs on an unproven branch.",
    "packages/keiko-activity-log/src/activity-log-readiness.ts:activityLogCatalogCoherent":
      "A formatter rejection becomes the closed catalog-mismatch reason the readiness line persists.",
    "packages/keiko-activity-log/src/server-logger.ts:isMandatoryActivityLogEvent":
      "A hostile registration accessor makes the event ordinary instead of failing the emitting call.",
    "packages/keiko-contracts/src/observability.ts:registrationMatchesCanonical":
      "The contract boundary converts hostile proxy access into a registration mismatch rejection.",
    "packages/keiko-sandbox/src/seatbelt-execution-root.ts:copyRuntimeGatewayFilesystem":
      "Pure filesystem capability validation returns absent data. The owning planner returns gateway-filesystem-isolation-unsupported or the confinement producer throws runtime-gateway-policy-invalid before execution.",
    "packages/keiko-server/src/coding-runtime/opencodeScheduledWakeTurn.ts:fireVerdict":
      "The catch returns the failed verdict with its error; settleWatch persists it on the registered coding-runtime.schedule.lease line (outcome failed, frames, causeChain), holds the lease again and cancels the wake turn (#4271).",
    "packages/keiko-server/src/coding-runtime/secureWorkspaceTextRead.ts:decodeSnapshotHelperResponse":
      "Malformed rich helper frames become the closed protocol-invalid result and transient bytes are wiped. The governed read owner persists the failed coding-runtime.workspace-read line with its purpose and path hash, never response content.",
    "packages/keiko-server/src/coding-runtime/secureWorkspaceTextRead.ts:SecureWorkspaceTextReadPortImpl.nativeRun":
      "The private one-shot process failure becomes the existing closed processRunFailure result. The guarded native primitive owner in codingToolReadEditPorts records that actual refusal on coding-runtime.workspace-read; the new path has no model-facing or native-host ingress.",
    "packages/keiko-server/src/coding-runtime/secureWorkspaceTextRead.ts:decodeNativeHelperResponse":
      "Pure KSS3 frame validation becomes protocol-invalid, and response bytes are wiped. The guarded native primitive owner records the closed refusal on the existing coding-runtime.workspace-read line before returning it.",
    "packages/keiko-server/src/coding-runtime/secureWorkspaceTextRead.ts:nativeListResult":
      "Pure directory payload validation becomes protocol-invalid with no partial entries, and bytes are wiped. The same guarded native primitive owner records the closed refusal through coding-runtime.workspace-read.",
    "packages/keiko-server/src/coding-runtime/nativeWriteGate.ts:realpathOfExistingAncestor":
      "A folder that does not exist yet (or cannot be resolved) is keyed by the real path of its nearest resolvable ancestor with the rest appended, so a native and a human write that name it the same way still compare alike. It is an ordinary path condition, not a failure: the key decides only which writes wait for each other (a wait that runs out is refused and logged as write-gate-timeout on coding-runtime.revert.refused); an alias through a link below an unresolvable folder is not recognized as the same folder, so those two writes are not ordered (#4573).",
    "packages/keiko-server/src/coding-runtime/opencodeRevert.ts:fileSignatureOrUnknown":
      "A file that cannot be read when a turn's first native edit is admitted has an explicitly unknown start. It is handled like a file only a shell command changed: no expectation, its Undo witness is `unverifiable`, and a later Restore of it is refused and recorded on the registered coding-runtime.revert.refused line (reason workspace-changed, the run's correlation id). Nothing is restored over a file the start could not prove (#4573).",
    "packages/keiko-server/src/coding-runtime/opencodeRevertGuard.ts:readSettled":
      "A failed read of the files after a native revert is retried a bounded number of times; when it still fails the post-check has no evidence, and the revert is recorded as uncertain on the registered coding-runtime.revert.refused line (reason outcome-uncertain, uncertainReason unreadable, the closed errorKind of the last read failure, and the correlation id of the request, or the unknown id where none exists). It is never reported as applied or as failed (#4573).",
    "packages/keiko-verification/src/detect.ts:readPackageManifest":
      "An absent, unreadable, oversized, malformed or denied package.json (including a workspace-escape or denied-path refusal of the read) is no manifest. Script detection then detects no scripts (the plan marks those kinds skipped, as before #4573), and a bound package-script step treats it as a changed script table: the step is denied and recorded on the registered editor.verification.script-binding line (outcome scripts-changed, the run's correlation id). No script runs from a manifest the approval digest could not be proven on; the closed outcome does not name which read condition it was.",
    "packages/keiko-verification/src/orchestrator.ts:packageManagerPath":
      "A package manager that cannot be resolved on the host leaves `npm_execpath` out of the bound script's environment, as npm's own environment omits it when absent. It is an ordinary environment condition, not a failure: the bound bytes, the sandbox and the step's own result are unchanged, and a bound script step reports its outcome on the registered editor.verification.script-binding line (#4573).",
    "packages/keiko-tools/src/exec.ts:realWindowsSearchPathEntry":
      "A missing or unreadable PATH entry is an ordinary search-path condition, not a failure: it has no real folder, stays as written and changes no grant (#4492).",
    "packages/keiko-contracts/src/observability.ts:activityLogEvent":
      "A validation failure becomes the rejection sentinel the sink drops with one bounded notice.",
    "packages/keiko-model-gateway/src/http.ts:logEndpointClass":
      "The logging reducer drops an invalid endpoint instead of retaining raw URL content.",
    "packages/keiko-security/src/fs-hardening.ts:closeDescriptorIgnoringErrors":
      "Best-effort close after the primary filesystem result is already fixed.",
    "packages/keiko-security/src/fs-hardening.ts:directoryGuardStillMatches":
      "A failed identity read is the fail-closed false result of this trust-boundary predicate.",
    "packages/keiko-server/src/coding-runtime/productionWorkspaceHeadReader.ts:hasNoSymbolicLinkComponents":
      "A failed no-follow path probe is the fail-closed false result of this filesystem trust-boundary predicate.",
    "packages/keiko-server/src/coding-runtime/secureWorkspaceTextReadAbsence.ts:probeComponent":
      "A failed no-follow metadata probe is returned as the closed failed component and reported as the probe-failed verdict, which the secure read hands to the governed read's coding-runtime.workspace-read line as `absence`: only ENOENT below real directories is read as absent, the helper's own denial stays the answer for every other failure, and the log says which kind of probe failure left it standing without the path or the error text.",
    "packages/keiko-security/src/fs-hardening.ts:closeDirectoryGuards":
      "Individual close failures are aggregated and propagated as one closed safe-file error.",
    "packages/keiko-security/src/fs-hardening.ts:samePathNode":
      "A failed identity read is the fail-closed false result of this trust-boundary predicate.",
    "packages/keiko-security/src/fs-hardening.ts:linkedArchiveMatches":
      "A failed identity read is the fail-closed false result of this trust-boundary predicate.",
    "packages/keiko-security/src/fs-hardening.ts:movedArchiveMatches":
      "A failed identity read is the fail-closed false result of this trust-boundary predicate.",
    "packages/keiko-security/src/fs-hardening.ts:pathHasIdentity":
      "A failed identity read is the fail-closed false result of this trust-boundary predicate.",
    "packages/keiko-security/src/fs-hardening.ts:directoryGuardStillOwnerOnly":
      "A failed identity read is the fail-closed false result of this trust-boundary predicate.",
    "packages/keiko-security/src/fs-hardening.ts:processIsAlive":
      "The catch maps the closed ESRCH result while conservatively treating unknown failures as alive.",
    "packages/keiko-security/src/fs-hardening.ts:releasePublicationOwnerAfterFailure":
      "Best-effort rollback after the owning publication failure is already emitted and propagated.",
    "packages/keiko-security/src/safe-artifact-directory-mutation-runtime.ts:parseExpectedIdentity":
      "Invalid untrusted integer input is rejected by the helper protocol before mutation.",
    "packages/keiko-security/src/safe-artifact-directory-mutation-runtime.ts:runSafeArtifactDirectoryMutation":
      "The isolated helper maps mutation failure to a closed process exit code returned to its owner.",
    "packages/keiko-security/src/safe-artifact-directory-mutation.ts:directoryMatches":
      "A failed identity read is the fail-closed false result of this isolated helper predicate.",
    "packages/keiko-security/src/safe-artifact-directory-mutation.ts:entryMatches":
      "A failed identity read refuses the unlink as an entry mismatch in this isolated helper.",
    "packages/keiko-security/src/safe-artifact-directory-mutation.ts:readRequest":
      "Malformed helper-protocol input is rejected before any filesystem mutation.",
    "packages/keiko-security/src/secret-vault.ts:safeErrorProperty":
      "A hostile error accessor is reduced to absent data before the registered failure event.",
    "packages/keiko-server/src/grounded-orchestrator.ts:connectedContextFailureKind":
      "A hostile error classifier is reduced to the closed unknown kind before the failure event.",
    "packages/keiko-activity-log/src/server-log.ts:safeArtifactErrorKind":
      "A hostile prototype trap is reduced to absent data inside the last-resort log sink.",
    // #3530 segmented Activity Log store: fail-closed probes, and failure outcomes that a registered
    // storage event persists.
    "packages/keiko-activity-log/src/activity-log-store.ts:regularFileStat":
      "A vanished or unreadable entry is classified as absent from the Activity Log listing.",
    "packages/keiko-activity-log/src/activity-log-store.ts:readPinRecord":
      "An unreadable pin record protects nothing; the caller removes it and persists pin.expired invalid-record.",
    "packages/keiko-activity-log/src/activity-log-store.ts:processIsAlive":
      "The catch maps the closed ESRCH result while conservatively treating unknown failures as alive.",
    "packages/keiko-activity-log/src/activity-log-store.ts:lastCompleteLineOp":
      "An unparsable tail line is classified as carrying no seal line.",
    "packages/keiko-activity-log/src/activity-log-store.ts:lineSeq":
      "An unparsable line is classified as carrying no sequence number.",
    "packages/keiko-activity-log/src/activity-log-store.ts:activityLogSegmentSeqSpan":
      "An unreadable span is reported as unknown in the registered quota-exhaustion marker.",
    "packages/keiko-activity-log/src/activity-log-store.ts:activityLogFreeBytes":
      "Free space that cannot be measured is reported as absent, never as plenty.",
    // #3554 store policy (review comment 4050604711 on PR #3554): every outcome below is one branch
    // of resolveActivityLogStorePolicy's fail-safe fallback, and any branch that actually changes what
    // governs the store is reported through the registered activity-log.policy.conflict line the very
    // next time this process writes.
    "packages/keiko-activity-log/src/activity-log-store.ts:readActivityLogPolicyRecord":
      "An unreadable or corrupt policy record is treated as absent; the caller republishes it, or " +
      "adopts a live peer's record and persists activity-log.policy.conflict when it still differs.",
    "packages/keiko-activity-log/src/activity-log-store.ts:publishPolicy":
      "A failed publish — including the expected exclusive-create race loss — is reported false; the " +
      "caller re-reads the record and persists activity-log.policy.conflict when its own values differ.",
    "packages/keiko-activity-log/src/activity-log-store.ts:repairPolicy":
      "A failed removal of an already-corrupt or already-gone record is not retried; the publish that " +
      "follows, or a peer's own resolution, is what actually decides the store's governing policy.",
    "packages/keiko-activity-log/src/activity-log-store.ts:replacePolicy":
      "A failed removal of the stale record does not block the replacement publish that follows; " +
      "whether it lands or a racing peer's does, the outcome is what activity-log.policy.conflict reports.",
    "packages/keiko-activity-log/src/activity-log-store.ts:resolveActivityLogStorePolicy":
      "Any unexpected filesystem failure falls back to this process's own requested values, " +
      "unpersisted — the same ungoverned behavior the store had before this policy existed.",
    // #3531 segment-manifest store: derived, rebuildable metadata. Every outcome below is counted in
    // the registered support.manifest.rebuilt event, and nothing is ever trusted after a failure.
    "packages/keiko-activity-log/src/reader/support-segment-manifest.ts:parseSegmentManifest":
      "A stored manifest that is not JSON is invalid; it is rebuilt from its sealed segment, never trusted.",
    "packages/keiko-activity-log/src/reader/support-segment-manifest.ts:ensureSegmentManifestDirectory":
      "A store that cannot be created keeps manifests in memory; support.manifest.rebuilt persists persisted=false.",
    "packages/keiko-activity-log/src/reader/support-segment-manifest.ts:readStoredSegmentManifest":
      "An unreadable or invalid stored manifest is rebuilt from its segment; support.manifest.rebuilt counts it.",
    "packages/keiko-activity-log/src/reader/support-segment-scan.ts:persistManifest":
      "A manifest that cannot be written serves the pass from memory; support.manifest.rebuilt counts the failure.",
    "packages/keiko-activity-log/src/reader/support-segment-scan.ts:removeOrphanManifests":
      "An orphan manifest that cannot be removed is counted by support.manifest.rebuilt and retried next pass.",
    // #3533 SupportIncident store: the same fail-closed probes as the Activity Log pin records.
    "packages/keiko-activity-log/src/support-incident-store.ts:regularFileState":
      "A vanished or unreadable entry is classified as absent from the incident store listing.",
    "packages/keiko-activity-log/src/support-incident-store.ts:readRecord":
      "An unreadable incident record describes nothing; the next sweep removes it and persists support.incident.expired invalid-record.",
    "packages/keiko-activity-log/src/server-log.ts:activeLogKey":
      "A directory that cannot be resolved is keyed by its lexical path; opening it still fails closed.",
    "packages/keiko-activity-log/src/server-log.ts:closeQuietly":
      "Best-effort close of a descriptor the writer has already stopped using.",
    "packages/keiko-activity-log/src/server-log.ts:currentSegmentSize":
      "A failed identity read makes the caller treat the segment as mutated and fail closed.",
    "packages/keiko-activity-log/src/server-log.ts:sharesInode":
      "A failed identity read is the fail-closed false result of this trust-boundary predicate.",
    "packages/keiko-activity-log/src/server-log.ts:pathMissing":
      "The catch classifies the closed ENOENT result of an existence probe.",
    "packages/keiko-activity-log/src/server-log.ts:readSealedTail":
      "An unreadable tail is persisted as tailState unknown in the registered recovery event.",
    "packages/keiko-activity-log/src/server-log.ts:finishInterruptedSeal":
      "The catch returns a failed recovery outcome the registered segment.recovered event persists.",
    "packages/keiko-activity-log/src/server-log.ts:settleOrphanDescriptor":
      "Best-effort fsync and read-only mode on a recovered segment; the sealing rename still decides.",
    "packages/keiko-activity-log/src/server-log.ts:recoverOrphanedSegment":
      "The catch returns a failed recovery outcome the registered segment.recovered event persists.",
    "packages/keiko-activity-log/src/server-log.ts:removePinRecordQuietly":
      "A failed removal is persisted by the registered pin.expired event and retried after a backoff.",
    "packages/keiko-activity-log/src/activity-log-readiness.ts:storageCheck":
      "A throwing storage check becomes the closed storage-check-failed reason the readiness line persists.",
    "packages/keiko-activity-log/src/server-log.ts:listingOrUndefined":
      "An unlistable directory becomes a storage-unavailable outcome the registered pin events persist.",
    "packages/keiko-activity-log/src/server-log.ts:tightenLegacyFile":
      "A legacy file that cannot be narrowed stays in place; the retention event persists the failure.",
    "packages/keiko-activity-log/src/server-log.ts:removeRetentionTarget":
      "A failed deletion is persisted by the registered retention event and retried after a backoff.",
    "packages/keiko-activity-log/src/server-log.ts:withdrawSegment":
      "A segment left in place is this process's abandoned segment; maintenance seals it with evidence.",
    "packages/keiko-activity-log/src/server-log.ts:restrictSealedMode":
      "Best-effort read-only mode after a successful seal; the segment stays owner-private.",
    "packages/keiko-activity-log/src/server-log.ts:descriptorAtPath":
      "A failed identity read is the fail-closed false result of this trust-boundary predicate.",
    "packages/keiko-activity-log/src/server-log.ts:persistPostWriteMutation":
      "The mutation evidence stays queued; the caller reports the event whose location is unknown.",
    "packages/keiko-activity-log/src/server-log.ts:createPin":
      "The catch returns the closed storage-unavailable rejection the registered pin.created event persists.",
    "packages/keiko-activity-log/src/server-log.ts:ownedDirectory":
      "A failed ownership read is the fail-closed false result of this trust-boundary predicate.",
    "packages/keiko-activity-log/src/server-log.ts:batchIsWritable":
      "An unformattable batch is deferred to its caller before any line is written.",
    "packages/keiko-activity-log/src/server-log.ts:syncActiveSegment":
      "A failed fsync is returned as the closed durability-uncertain deferral of the batch.",
    "packages/keiko-server/src/coding-runtime/opencodeRipgrepLaunch.ts:isFile":
      "A metadata probe failure other than a missing path is the fail-closed true result of this ripgrep-provider predicate: the entry leaves the degraded PATH. coding-runtime.ripgrep.resolved records the launch outcome without paths.",
    "packages/keiko-local-knowledge/src/bounded-ooxml-package.ts:readBoundedOoxmlPackage":
      "The catch returns the closed classifyOoxmlZipError reason (cancelled, budget or malformed) as the read result; the Jira attachment owner refuses the file as unscannable and records it on jira.attachment.source with refusal=unscannable (#4176).",
    "packages/keiko-server/src/atlassian/jiraAttachmentContentPolicy.ts:inflateBounded":
      "zlib rejects data that is not one bounded zlib stream; the catch returns undefined, the content policy refuses the file as unscannable, and jira.attachment.source records refusal=unscannable under the request correlation (#4176).",
    "packages/keiko-local-knowledge/src/parsers/pptx-parser.ts:asyncParse":
      "The catch returns the closed classifyOoxmlZipError parser diagnostic (cancelled, budget, inflate bound or malformed archive) as the parser result; the indexing owner records it on indexing.document.extraction-failed with its failureKind. This is the same parser boundary docx and xlsx hold in the legacy register (#4180).",
    "packages/keiko-server/src/update-package-review.ts:parsed":
      "Pure JSON validation of untrusted package content; the caller refuses the package and records package-mismatch or impact-missing on update.package.review.",
    "packages/keiko-server/src/update-package-review.ts:measured":
      "refusalOf reports an unexpected error through emitServerDiagnostic, and settle records every refusal with its closed reason on update.package.review.",
    "packages/keiko-server/src/update-package-review.ts:removeReviewFolder":
      "refusalOf reports the failure through emitServerDiagnostic as update.package.review; what was read stays valid, and a later start removes the folder.",
    "packages/keiko-server/src/update-package-stage.ts:jsonFile":
      "A missing or cut-off file is absent data. For the staged package publish then refuses the stage and records the closed reason on update.package.stage; a cut-off result.json, which is only ever written by a rename, ends the update as not switched in on update.session.lifecycle.",
  }),
);

const EVIDENCE_MANIFEST_LOCK_OWNER = "packages/keiko-evidence/src/store.ts";
REVIEWED_FAILURE_PATH_EXEMPTIONS.set(
  `${EVIDENCE_MANIFEST_LOCK_OWNER}:releaseManifestLock`,
  "A failed release returns its closed EvidenceWriteError. Local acquisition propagates it. A completed update retains its exact owner stamp for retry and emits KEIKO_EVIDENCE_LOCK_RELEASE_PENDING once if both inline attempts fail. The locking tests cover failure to read or unlink, idle exclusive retry, and another live owner.",
);
REVIEWED_FAILURE_PATH_EXEMPTIONS.set(
  `${EVIDENCE_MANIFEST_LOCK_OWNER}:warnPendingManifestLockRelease`,
  "A throwing terminal Node warning channel must preserve the already settled write or transform refusal. The exact owner stamp is already retained and queued before the warning. The locking test forces this warning failure and proves original-outcome preservation and exact recovery.",
);
const PACKAGE_ACTIVATOR_EXEMPTIONS = {
  readRecord:
    'A missing or cut-off record means "no such record"; every caller handles that as the state on disk (ADR-0099, npm updates). The switch it decides about ends in result.json, which the next Keiko writes as update.package.activation.',
  isLink:
    "An unreadable command file is classified as no link; readShim then reads it as a file or finds none.",
  readShim:
    "A command file this platform does not have, or one that cannot be read, is not Keiko's to repoint and is left alone.",
  readText:
    "A lock file that vanished while it was read belongs to a switch or a preparation that just ended.",
  lockSign:
    "A lock file that vanished while it was read belongs to a switch or a preparation that just ended.",
  removeAbandoned:
    "ENOENT only: another start took the abandoned lock aside first, and the caller tries again. Every other failure is thrown on.",
  heldBy:
    "One missed sign of life of a held lock; the next one follows two seconds later, and a lock counts as abandoned only after about 20 seconds without any. A lock file that cannot be removed when the work is done counts as abandoned after the same time.",
  restoreShims:
    "The `keiko` command still leads through the activator and works. The person is told on the terminal, and the next command, or the next update, restores the file.",
  isMissing:
    "ENOENT is the question asked; a folder that cannot be listed counts as installed, which the caller then classifies as installation-changed in result.json. An empty folder that is still held is removed again before every try to move a version there, and that move reports its failure.",
  switchFolders:
    "The failure ends the switch with the old version in place; its closed file system code is carried as failureCode in result.json, which the next Keiko writes as update.package.activation with the update's correlation id.",
  databasesBelow:
    'A missing folder holds no store, and in a folder this account cannot list the start, which runs under the same account, cannot convert one either; a store that exists but cannot be read is compared as "unreadable".',
  forgetPending:
    "Only the two records that name a finished stage are left behind, so Keiko starts instead of stopping; the person is told on the terminal. A refused removal of the pending record itself is thrown on, and the outcome stands in result.json, which the next Keiko writes as update.package.activation.",
  removeLeftovers:
    "Files still in use are left behind, told to the person on the terminal, and removed by the next Keiko after a day, which reports a failed removal as update.package.stage.",
  goBack:
    "The failure keeps the new version; its closed file system code is carried as failureCode in result.json, which the next Keiko writes as update.package.activation with the update's correlation id.",
  processAlive:
    "The catch maps the closed ESRCH result while conservatively treating EPERM as alive.",
  sqliteStoreVersion:
    'A store that cannot be opened is compared as "unreadable"; becoming unreadable counts as migrated, so Keiko never goes back over it.',
  "<anonymous>":
    "The switching process runs outside Keiko and has no log port. It prints the closed file system code and exits with 1; the pending record stays, so the next start repairs the installation and its outcome is logged.",
  noteInterruption:
    "The note about an interrupted switch could not be written either. The caller rethrows the interruption itself, which is printed with its closed code; the pending record stays, so the next start repairs the installation.",
  runPackageActivation:
    "Only an account that may not write to the installation is answered here, on the terminal and with the installed version; every other failure is thrown on. The update stays prepared, and its activation is recorded once an account that may write starts Keiko.",
};
for (const [owner, reason] of Object.entries(PACKAGE_ACTIVATOR_EXEMPTIONS)) {
  REVIEWED_FAILURE_PATH_EXEMPTIONS.set(
    `packages/keiko-server/src/update-package-activator.ts:${owner}`,
    reason,
  );
}

function isReviewedFailurePath(path, owner) {
  return REVIEWED_FAILURE_PATH_EXEMPTIONS.has(`${path}:${owner}`);
}

function hasRawConsoleCall(node) {
  let found = false;
  const visit = (child) => {
    if (
      ts.isCallExpression(child) &&
      ts.isPropertyAccessExpression(child.expression) &&
      ts.isIdentifier(child.expression.expression) &&
      child.expression.expression.text === "console"
    ) {
      found = true;
      return;
    }
    ts.forEachChild(child, visit);
  };
  visit(node.block);
  return found;
}

const EVIDENCE_METHOD_NAMES = new Set(["emit", "error", "info", "record", "warn", "write"]);

function evidenceReceiverName(expression) {
  if (ts.isIdentifier(expression)) return expression.text;
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
  return undefined;
}

function isEvidenceCall(node) {
  if (!ts.isCallExpression(node)) return false;
  if (ts.isIdentifier(node.expression)) {
    const name = node.expression.text;
    return (
      name === "activityLogEvent" ||
      name === "writeStderrNotice" ||
      /^(?:emit|log|record|report)[A-Z_]/u.test(name)
    );
  }
  if (!ts.isPropertyAccessExpression(node.expression)) return false;
  const method = node.expression.name.text;
  const receiver = evidenceReceiverName(node.expression.expression);
  return (
    receiver !== undefined &&
    EVIDENCE_METHOD_NAMES.has(method) &&
    /(?:^(?:log|logger|sink|diagnostic|diagnostics)$|(?:Log|Logger|Sink|Diagnostic|Diagnostics)$)/u.test(
      receiver,
    )
  );
}

function caughtErrorName(node) {
  const name = node.variableDeclaration?.name;
  return name !== undefined && ts.isIdentifier(name) ? name.text : undefined;
}

function receivesCaughtError(call, node) {
  return (
    call.arguments.length === 1 &&
    ts.isIdentifier(call.arguments[0]) &&
    call.arguments[0].text === caughtErrorName(node)
  );
}

function referenceArgument(type, name) {
  if (!ts.isTypeReferenceNode(type) || !ts.isIdentifier(type.typeName)) return undefined;
  return type.typeName.text === name && type.typeArguments?.length === 1
    ? type.typeArguments[0]
    : undefined;
}

function indexedType(type, index) {
  if (!ts.isIndexedAccessTypeNode(type) || !ts.isLiteralTypeNode(type.indexType)) return undefined;
  const literal = type.indexType.literal;
  return ts.isNumericLiteral(literal) && literal.text === index ? type.objectType : undefined;
}

function isPromiseRejectType(type) {
  if (type === undefined) return false;
  const parameters = indexedType(type, "1");
  if (parameters === undefined) return false;
  const constructor = referenceArgument(parameters, "Parameters");
  if (constructor === undefined) return false;
  const constructorParameters = indexedType(constructor, "0");
  if (constructorParameters === undefined) return false;
  const promise = referenceArgument(constructorParameters, "ConstructorParameters");
  return (
    promise !== undefined &&
    ts.isTypeReferenceNode(promise) &&
    ts.isIdentifier(promise.typeName) &&
    promise.typeName.text === "PromiseConstructor"
  );
}

function promiseRejectParameter(call) {
  let owner = call.parent;
  while (owner !== undefined) {
    if (ts.isFunctionLike(owner)) {
      const parameter = owner.parameters.find(
        (entry) => ts.isIdentifier(entry.name) && entry.name.text === call.expression.text,
      );
      // Stop at the closest binding: a shadowed callback is not the Promise's rejection port.
      if (parameter !== undefined) return isPromiseRejectType(parameter.type);
    }
    owner = owner.parent;
  }
  return false;
}

function isPromiseFailurePropagation(call, node) {
  return (
    ts.isCallExpression(call) &&
    ts.isIdentifier(call.expression) &&
    receivesCaughtError(call, node) &&
    promiseRejectParameter(call)
  );
}

function namedCall(expression, name, argument) {
  return (
    ts.isCallExpression(expression) &&
    ts.isIdentifier(expression.expression) &&
    expression.expression.text === name &&
    expression.arguments.length === 1 &&
    ts.isIdentifier(expression.arguments[0]) &&
    expression.arguments[0].text === argument
  );
}

function boundedFailureKind(expression, argument) {
  if (!ts.isCallExpression(expression) || !ts.isIdentifier(expression.expression)) return false;
  if (expression.expression.text !== "activityLogErrorKindOr") return false;
  const [classified, fallback] = expression.arguments;
  return (
    classified !== undefined &&
    namedCall(classified, "errorKindOf", argument) &&
    fallback !== undefined &&
    ts.isStringLiteral(fallback) &&
    fallback.text === "internal" &&
    expression.arguments.length === 2
  );
}

function boundedReasonGuard(expression, argument) {
  return (
    ts.isBinaryExpression(expression) &&
    expression.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword &&
    ts.isIdentifier(expression.left) &&
    expression.left.text === argument &&
    ts.isIdentifier(expression.right) &&
    expression.right.text === "SupportReportError"
  );
}

function boundedFailureReason(expression, argument) {
  if (!ts.isConditionalExpression(expression)) return false;
  if (!boundedReasonGuard(expression.condition, argument)) return false;
  const reason = expression.whenTrue;
  return (
    ts.isPropertyAccessExpression(reason) &&
    ts.isIdentifier(reason.expression) &&
    reason.expression.text === argument &&
    reason.name.text === "reason" &&
    ts.isStringLiteral(expression.whenFalse) &&
    expression.whenFalse.text === "unavailable"
  );
}

function boundedFailureField(property, argument) {
  const value = property.initializer;
  switch (property.name.text) {
    case "ok":
      return value.kind === ts.SyntaxKind.FalseKeyword;
    case "reason":
      return boundedFailureReason(value, argument);
    case "failureKind":
      return boundedFailureKind(value, argument);
    case "frames":
      return namedCall(value, "keikoStackFrames", argument);
    case "causeChain":
      return namedCall(value, "causeChain", argument);
    default:
      return false;
  }
}

function unknownFailureArgument(factory) {
  if (factory.parameters.length !== 1) return undefined;
  const parameter = factory.parameters[0];
  return ts.isIdentifier(parameter.name) && parameter.type?.kind === ts.SyntaxKind.UnknownKeyword
    ? parameter.name.text
    : undefined;
}

function importedTransportSymbol(source, symbol, module) {
  return source.statements.some((statement) => {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier))
      return false;
    if (statement.moduleSpecifier.text !== module) return false;
    const bindings = statement.importClause?.namedBindings;
    return (
      bindings !== undefined &&
      ts.isNamedImports(bindings) &&
      bindings.elements.some(
        (entry) => entry.name.text === symbol && entry.propertyName === undefined,
      )
    );
  });
}

function boundedWorkerImports(source) {
  return (
    importedTransportSymbol(source, "parentPort", "node:worker_threads") &&
    importedTransportSymbol(
      source,
      "SupportReportError",
      "@oscharko-dev/keiko-activity-log/reader",
    ) &&
    ["errorKindOf", "keikoStackFrames", "causeChain"].every((symbol) =>
      importedTransportSymbol(source, symbol, "@oscharko-dev/keiko-activity-log"),
    ) &&
    importedTransportSymbol(
      source,
      "activityLogErrorKindOr",
      "@oscharko-dev/keiko-contracts/runtime/observability",
    )
  );
}

function hasWorkerFailureReturnType(factory) {
  return (
    factory.type !== undefined &&
    ts.isTypeReferenceNode(factory.type) &&
    ts.isIdentifier(factory.type.typeName) &&
    factory.type.typeName.text === "SupportReportWorkerFailure"
  );
}

function typedWorkerFailureObject(factory) {
  if (!hasWorkerFailureReturnType(factory)) return undefined;
  const statements = factory.body?.statements;
  if (statements?.length !== 1 || !ts.isReturnStatement(statements[0])) return undefined;
  const expression = statements[0].expression;
  return expression !== undefined && ts.isObjectLiteralExpression(expression)
    ? expression
    : undefined;
}

function typedWorkerFailureReturn(factory) {
  const expression = typedWorkerFailureObject(factory);
  const argument = unknownFailureArgument(factory);
  if (expression === undefined || argument === undefined) return false;
  const expected = new Set(["ok", "reason", "failureKind", "frames", "causeChain"]);
  if (expression.properties.length !== expected.size) return false;
  return expression.properties.every(
    (property) =>
      ts.isPropertyAssignment(property) &&
      ts.isIdentifier(property.name) &&
      expected.delete(property.name.text) &&
      boundedFailureField(property, argument),
  );
}

function workerFailureSerializer(call, node) {
  if (!ts.isCallExpression(call) || !ts.isIdentifier(call.expression)) return false;
  if (!receivesCaughtError(call, node)) return false;
  const factory = node
    .getSourceFile()
    .statements.find(
      (statement) =>
        ts.isFunctionDeclaration(statement) && statement.name?.text === call.expression.text,
    );
  return (
    factory !== undefined &&
    boundedWorkerImports(node.getSourceFile()) &&
    typedWorkerFailureReturn(factory)
  );
}

function isWorkerFailurePropagation(call, node) {
  if (!ts.isCallExpression(call) || !ts.isPropertyAccessExpression(call.expression)) return false;
  if (call.expression.name.text !== "postMessage" || call.arguments.length !== 1) return false;
  const receiver = call.expression.expression;
  // The imported worker parent port transports to the main route; arbitrary message sinks do not.
  if (!ts.isIdentifier(receiver) || receiver.text !== "parentPort") return false;
  return workerFailureSerializer(call.arguments[0], node);
}

function hasEvidenceOrPropagation(node) {
  let found = false;
  const visit = (child) => {
    if (
      ts.isThrowStatement(child) ||
      isEvidenceCall(child) ||
      isPromiseFailurePropagation(child, node) ||
      isWorkerFailurePropagation(child, node)
    ) {
      found = true;
      return;
    }
    ts.forEachChild(child, visit);
  };
  visit(node.block);
  return found;
}

function failurePathFinding(sourceFile, node, path) {
  const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
  const owner = catchFunctionName(node);
  if (hasRawConsoleCall(node)) return { path, line, owner, kind: "raw-console-catch" };
  if (!hasEvidenceOrPropagation(node) && !isReviewedFailurePath(path, owner)) {
    return { path, line, owner, kind: "unregistered-catch" };
  }
  return undefined;
}

export function unregisteredFailurePathViolations(source, path = "fixture.ts") {
  const sourceFile = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const findings = [];
  const visit = (node) => {
    if (ts.isCatchClause(node)) {
      const finding = failurePathFinding(sourceFile, node, path);
      if (finding !== undefined) findings.push(finding);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return findings;
}

// ─── The legacy failure-path register (#3540) ───────────────────────────────────────────────────
//
// The catch-clause rule runs over EVERY production TypeScript file under packages/ on every run; no
// base ref and no diff decides what is checked. Failure paths that predate this full-tree rule are
// listed per file, enclosing owner and kind in a committed register that may only shrink: a finding
// beyond its register count fails the gate wherever it is, and a register entry the tree no longer
// has fails it too, until `--prune-register` lowers the entry. Nothing adds to the register; a new
// failure path is fixed, or reviewed into REVIEWED_FAILURE_PATH_EXEMPTIONS with its reason.

export const FAILURE_PATH_REGISTER_PATH = "docs/observability/legacy-failure-path-register.json";
const FAILURE_PATH_KINDS = new Set(["unregistered-catch", "raw-console-catch"]);
const SKIPPED_DIRECTORIES = new Set(["node_modules", "dist", "coverage", "out", "__tests__"]);

function isProductionTypeScript(path) {
  return path.endsWith(".ts") && !path.endsWith(".d.ts") && !path.endsWith(".test.ts");
}

function collectTypeScript(repoRoot, relative, out) {
  for (const entry of readdirSync(resolve(repoRoot, relative), { withFileTypes: true })) {
    if (entry.name.startsWith(".") || SKIPPED_DIRECTORIES.has(entry.name)) continue;
    const path = `${relative}/${entry.name}`;
    if (entry.isDirectory()) collectTypeScript(repoRoot, path, out);
    else if (entry.isFile() && isProductionTypeScript(path)) out.push(path);
  }
}

// Code-unit order: the same on every host and locale, which `localeCompare` is not.
function compareCodeUnits(left, right) {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

// Every production TypeScript file on disk, tracked or not, in code-unit order.
export function productionTypeScriptFiles(repoRoot = REPO_ROOT) {
  const out = [];
  collectTypeScript(repoRoot, "packages", out);
  return out.toSorted(compareCodeUnits);
}

export function scanFailurePaths(repoRoot = REPO_ROOT) {
  return productionTypeScriptFiles(repoRoot).flatMap((path) =>
    unregisteredFailurePathViolations(readFileSync(resolve(repoRoot, path), "utf8"), path),
  );
}

function failurePathKey(entry) {
  return `${entry.path}\u0000${entry.owner}\u0000${entry.kind}`;
}

function validRegisterEntry(entry) {
  return (
    typeof entry === "object" &&
    entry !== null &&
    typeof entry.path === "string" &&
    entry.path.startsWith("packages/") &&
    typeof entry.owner === "string" &&
    FAILURE_PATH_KINDS.has(entry.kind) &&
    Number.isSafeInteger(entry.count) &&
    entry.count > 0 &&
    Object.keys(entry).length === 4
  );
}

// Fails closed on any shape but the exact one `--prune-register` writes: sorted, unique, positive.
export function parseFailurePathRegister(text) {
  const parsed = JSON.parse(text);
  const entries = parsed?.entries;
  const valid =
    parsed?.schemaVersion === 1 &&
    Object.keys(parsed).length === 2 &&
    Array.isArray(entries) &&
    entries.every(validRegisterEntry) &&
    entries.every(
      (entry, index) => index === 0 || failurePathKey(entries[index - 1]) < failurePathKey(entry),
    );
  if (!valid) throw new Error("error-observability-register-invalid");
  return entries;
}

export function serializeFailurePathRegister(entries) {
  return `${JSON.stringify({ schemaVersion: 1, entries }, null, 2)}\n`;
}

// Findings the register does not cover, and register entries the tree no longer holds in full.
export function failurePathRegisterDiff(findings, entries) {
  const found = Map.groupBy(findings, failurePathKey);
  const registered = new Map(entries.map((entry) => [failurePathKey(entry), entry.count]));
  const unregistered = [...found].flatMap(([key, sites]) =>
    sites.length > (registered.get(key) ?? 0) ? sites : [],
  );
  const stale = entries.filter(
    (entry) => (found.get(failurePathKey(entry))?.length ?? 0) < entry.count,
  );
  return { unregistered, stale };
}

// Lowers every entry to what the tree still holds and drops the ones it no longer has. It never
// raises a count or adds an entry, so pruning cannot register a new failure path.
export function prunedFailurePathRegister(findings, entries) {
  const found = Map.groupBy(findings, failurePathKey);
  return entries.flatMap((entry) => {
    const count = Math.min(entry.count, found.get(failurePathKey(entry))?.length ?? 0);
    return count > 0 ? [{ ...entry, count }] : [];
  });
}

function readFailurePathRegister(repoRoot) {
  return parseFailurePathRegister(
    readFileSync(resolve(repoRoot, FAILURE_PATH_REGISTER_PATH), "utf8"),
  );
}

export function failurePathRegisterViolations(repoRoot = REPO_ROOT) {
  const { unregistered, stale } = failurePathRegisterDiff(
    scanFailurePaths(repoRoot),
    readFailurePathRegister(repoRoot),
  );
  return [
    ...unregistered,
    ...stale.map((entry) => ({ ...entry, line: 0, kind: "stale-register-entry" })),
  ];
}

export function pruneFailurePathRegister(repoRoot = REPO_ROOT) {
  const entries = readFailurePathRegister(repoRoot);
  const pruned = prunedFailurePathRegister(scanFailurePaths(repoRoot), entries);
  writeFileSync(
    resolve(repoRoot, FAILURE_PATH_REGISTER_PATH),
    serializeFailurePathRegister(pruned),
  );
  return { before: entries.length, after: pruned.length };
}

function distPath(pkg, file) {
  return resolve(here, "..", "packages", pkg, "dist", file);
}

function moduleUrl(path) {
  return pathToFileURL(path).href;
}

function rawGet(port, path, headers = {}) {
  return new Promise((resolvePromise, reject) => {
    const req = request(
      { host: HOST, port, path, method: "GET", headers: { host: `${HOST}:${port}`, ...headers } },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () =>
          resolvePromise({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.on("error", reject);
    req.end();
  });
}

async function loadServerModule() {
  let mod;
  try {
    mod = await import(moduleUrl(serverEntry));
  } catch (error) {
    fail(
      `could not import built server at ${serverEntry} — run \`npm run build\` first (${String(error)})`,
    );
  }
  const required = [
    "createUiServer",
    "buildRedactor",
    "createInMemoryUiStore",
    "createRunRegistry",
    "buildCspHeader",
  ];
  for (const name of required) {
    if (typeof mod[name] !== "function") fail(`built server does not export ${name}`);
  }
  return mod;
}

function throwingDeps(mod, records) {
  const store = mod.createInMemoryUiStore();
  return {
    config: undefined,
    configPresent: false,
    evidenceStore: { put: () => "", list: () => [], get: () => undefined, delete: () => undefined },
    env: {},
    redactor: mod.buildRedactor({}),
    diagnostics: { record: (r) => records.push(r) },
    registry: mod.createRunRegistry(),
    modelPortFactory: () => undefined,
    store: {
      ...store,
      listProjects: () => {
        throw Object.assign(new Error(SECRET_MARKER), {
          code: "OBSERVABILITY_GATE_FAILURE",
          requestId: "observability-gateway-request-7",
          partialUsage: { promptTokens: 13, completionTokens: 5 },
        });
      },
    },
  };
}

async function pairedBrowserFixture() {
  const builtSession = (name) =>
    import(moduleUrl(distPath("keiko-server", `coding-app-session/${name}.js`)));
  const [
    { createSessionRegistry },
    { createCodingAppSessionChannel },
    { APP_SESSION_COOKIE_NAME },
  ] = await Promise.all([
    builtSession("sessionRegistry"),
    builtSession("sessionChannel"),
    builtSession("sessionCookie"),
  ]);
  const registry = createSessionRegistry();
  const { cookieToken } = registry.mint("observability-gate");
  return {
    channel: createCodingAppSessionChannel({ registry }),
    cookie: `${APP_SESSION_COOKIE_NAME}=${cookieToken}`,
  };
}

// Two-phase bind so the Host/Origin allow-check validates against the real listening port.
async function startServer(mod, records) {
  const browser = await pairedBrowserFixture();
  const probe = mod.createUiServer({ staticRoot: here, csp: mod.buildCspHeader([]), port: 0 });
  const port = await new Promise((res) => {
    probe.listen(0, HOST, () => res(probe.address().port));
  });
  await new Promise((res) => probe.close(res));
  const server = mod.createUiServer({
    staticRoot: here,
    csp: mod.buildCspHeader([]),
    port,
    handlerDeps: { ...throwingDeps(mod, records), codingAppSessionChannel: browser.channel },
  });
  await new Promise((res) => server.listen(port, HOST, res));
  return { server, port, cookie: browser.cookie };
}

function parse500Body(res) {
  if (res.status !== 500) fail(`expected 500 on handler throw, got ${res.status}`);
  try {
    return JSON.parse(res.body);
  } catch {
    return fail(`500 body is not JSON: ${res.body.slice(0, 200)}`);
  }
}

function assertNoLeak(res) {
  const headerBlob = Object.entries(res.headers)
    .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(",") : v}`)
    .join("\n");
  if (res.body.includes(SECRET_MARKER) || headerBlob.includes(SECRET_MARKER)) {
    fail("raw cause leaked into the client-visible response");
  }
}

function assertOpaque500WithId(res) {
  const parsed = parse500Body(res);
  const cid = parsed?.error?.correlationId;
  if (typeof cid !== "string" || !ID_PATTERN.test(cid)) {
    fail(`500 body carries no well-formed error.correlationId (got ${JSON.stringify(cid)})`);
  }
  if (parsed.error.code !== "INTERNAL")
    fail(`expected error.code INTERNAL, got ${parsed.error.code}`);
  if (res.headers["x-keiko-correlation-id"] !== cid) {
    fail(`X-Keiko-Correlation-Id (${res.headers["x-keiko-correlation-id"]}) != body id (${cid})`);
  }
  assertNoLeak(res);
  return cid;
}

function assertDiagnosticIdentity(record, cid) {
  if (record.correlationId !== cid)
    fail("diagnostic record correlationId does not match the 500 id");
  if (record.source !== "server.top-level-catch")
    fail(`unexpected diagnostic source ${record.source}`);
  if (record.operation !== "server.request") fail(`unexpected operation ${record.operation}`);
  if (record.errorClass !== "Error") fail(`unexpected errorClass ${record.errorClass}`);
}

function assertDiagnosticMachineMetadata(record) {
  if (record.message !== "server-operation-failed")
    fail(`unexpected body-free summary ${record.message}`);
  if (record.code !== "OBSERVABILITY_GATE_FAILURE")
    fail(`machine error code was not retained (${record.code})`);
  if (record.gatewayRequestId !== "observability-gateway-request-7")
    fail(`gateway request id was not retained (${record.gatewayRequestId})`);
  if (record.partialUsage?.promptTokens !== 13 || record.partialUsage?.completionTokens !== 5)
    fail("partial usage counts were not retained");
}

function assertDiagnosticCaptured(records, cid) {
  if (records.length !== 1) fail(`expected exactly 1 diagnostic record, got ${records.length}`);
  const [record] = records;
  assertDiagnosticIdentity(record, cid);
  assertDiagnosticMachineMetadata(record);
  if (JSON.stringify(record).includes(SECRET_MARKER))
    fail("raw cause leaked into the operator diagnostic record");
}

async function assertClientIdHonoured(port, cookie) {
  const clientId = "gate-ui-req-0123456789";
  const echoed = await rawGet(port, "/api/projects", {
    cookie,
    "x-keiko-correlation-id": clientId,
  });
  const parsed = JSON.parse(echoed.body);
  if (
    echoed.headers["x-keiko-correlation-id"] !== clientId ||
    parsed.error.correlationId !== clientId
  ) {
    fail("a well-formed UI-supplied correlation id was not honoured end to end");
  }
}

// ─── Site probes 2-11: narrow, direct fault-injection against the real built dist ────────────────
//
// Each probe imports the REAL production module (never a fixture that restates its logic), injects
// a fault at the narrowest seam that reaches the site's own `emitServerDiagnostic`/log-port call,
// and returns the record(s) it produced. `assertShape` then checks the site-specific fields a
// regression at that exact call site would break. A bare `catch {}` regression at any site makes
// `run()` return zero records, which `runProbe` below turns into a hard gate failure.

function makeSinkTerminalTeeProbe() {
  const runId = `gate-sink-run-${randomUUID()}`;
  return {
    id: "sink.terminal-event-tee",
    async run() {
      const mod = await import(moduleUrl(distPath("keiko-server", "sink.js")));
      const records = [];
      const sink = new mod.QueueEventSink({ diagnostics: { record: (r) => records.push(r) } });
      sink.emit({
        schemaVersion: "1",
        runId,
        fingerprint: "gate-fingerprint",
        seq: 1,
        ts: Date.now(),
        type: "run:failed",
      });
      return records;
    },
    assertShape(record) {
      check(
        record.correlationId === runId,
        `sink tee correlationId mismatch: ${record.correlationId}`,
      );
      check(record.operation === "harness.run.failed", `sink tee operation: ${record.operation}`);
      check(record.source === "sink.terminal-event", `sink tee source: ${record.source}`);
      check(record.errorClass === "HarnessRunFailed", `sink tee errorClass: ${record.errorClass}`);
      check(
        typeof record.message === "string" && record.message.length > 0,
        "sink tee message missing",
      );
    },
  };
}

async function loadVaultModule() {
  return import("@oscharko-dev/keiko-memory-vault");
}

function makeMemoryHandlerVaultProbe(id, operation, source, throwingVault) {
  return {
    id,
    async run() {
      const mod = await import(moduleUrl(distPath("keiko-server", "memory-handlers.js")));
      const vaultMod = await loadVaultModule();
      const records = [];
      const vault = throwingVault(vaultMod);
      const deps = {
        memoryVault: vault,
        diagnostics: { record: (r) => records.push(r) },
        redactor: (value) => value,
      };
      const ctx = { params: { id: "gate-memory-id" }, url: new URL("http://127.0.0.1/api/memory") };
      const result = mod[operation.handlerName](ctx, deps);
      check(result.status === 500, `${id} expected 500, got ${result.status}`);
      return records;
    },
    assertShape(record) {
      check(record.operation === operation.label, `${id} operation: ${record.operation}`);
      check(record.source === source, `${id} source: ${record.source}`);
      check(record.errorClass === "MemoryStorageError", `${id} errorClass: ${record.errorClass}`);
      check(
        typeof record.correlationId === "string" && record.correlationId.length > 0,
        `${id} correlationId missing`,
      );
    },
  };
}

function makeMemoryGetProbe() {
  return makeMemoryHandlerVaultProbe(
    "memory-handlers.handleGetMemory",
    { handlerName: "handleGetMemory", label: "memory.get" },
    "memory-handlers.handleGetMemory",
    (vaultMod) => ({
      getMemory() {
        throw new vaultMod.MemoryStorageError("internal", "gate-vault-get-failure");
      },
    }),
  );
}

function makeMemoryListProbe() {
  return makeMemoryHandlerVaultProbe(
    "memory-handlers.handleListMemories",
    { handlerName: "handleListMemories", label: "memory.list" },
    "memory-handlers.handleListMemories",
    (vaultMod) => ({
      listMemoryCenterPage() {
        throw new vaultMod.MemoryStorageError("internal", "gate-vault-list-failure");
      },
    }),
  );
}

function makeMemoryPinProbe() {
  return makeMemoryHandlerVaultProbe(
    "memory-handlers.handlePinMemory",
    { handlerName: "handlePinMemory", label: "memory.pin" },
    "memory-handlers.handlePinMemory",
    (vaultMod) => ({
      getMemory() {
        throw new vaultMod.MemoryStorageError("internal", "gate-vault-pin-failure");
      },
    }),
  );
}

const VOICE_OFFER_SDP =
  "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=sendonly\r\n";

function voiceGateSession() {
  return {
    sessionId: "gate-sess-1",
    idempotencyKey: "gate-idem-1",
    profile: "full-realtime",
    capabilities: { speechToText: true, speechOutput: false, realtimeVoice: true },
    providerLocality: undefined,
    chatContext: undefined,
    hostSeq: 0,
    lastClientSeq: 0,
    replay: [],
    replayStart: 0,
    detachedAt: undefined,
    terminal: false,
  };
}

function makeVoiceRealtimeNegotiationProbe() {
  const correlationId = `gate-voice-${randomUUID()}`;
  return {
    id: "voice-realtime.negotiation-failure",
    async run() {
      const mod = await import(moduleUrl(distPath("keiko-server", "voice-realtime.js")));
      const records = [];
      const conn = new mod.VoiceControlConnection({
        socket: {
          send() {
            // No-op fake socket: this probe only drives the negotiation-failure diagnostic, never
            // asserts on outbound frames.
          },
          close() {
            // No-op: see above.
          },
        },
        session: voiceGateSession(),
        negotiate: () => Promise.resolve({ ok: false, kind: "transport" }),
        redact: (value) => value,
        correlationId,
        diagnostics: { record: (r) => records.push(r) },
      });
      conn.start(false);
      await conn.receive(
        JSON.stringify({
          protocolVersion: "1",
          sessionId: "gate-sess-1",
          seq: 1,
          direction: "client-to-host",
          kind: "signal.sdp.offer",
          sdp: VOICE_OFFER_SDP,
        }),
      );
      return records;
    },
    assertShape(record) {
      check(
        record.correlationId === correlationId,
        `voice negotiate correlationId: ${record.correlationId}`,
      );
      check(
        record.operation === "voice.realtime.negotiate",
        `voice negotiate operation: ${record.operation}`,
      );
      check(record.source === "voice.realtime", `voice negotiate source: ${record.source}`);
      check(record.code === "transport", `voice negotiate code: ${record.code}`);
    },
  };
}

function makeRetentionPolicyProbe() {
  return {
    id: "memory-maintenance-handlers.resolveMemoryRetentionPolicy",
    async run() {
      const mod = await import(
        moduleUrl(distPath("keiko-server", "memory-maintenance-handlers.js"))
      );
      const records = [];
      const deps = {
        env: { KEIKO_MEMORY_RETENTION_MAX_AGE_DAYS: "not-a-number" },
        diagnostics: { record: (r) => records.push(r) },
        redactor: (value) => value,
      };
      const resolution = mod.resolveMemoryRetentionPolicy(deps);
      check(resolution.ok === false, "resolveMemoryRetentionPolicy did not fail closed");
      return records;
    },
    assertShape(record) {
      check(
        record.operation === "memory.maintenance.retention-policy",
        `retention-policy operation: ${record.operation}`,
      );
      check(
        record.source === "memory-maintenance-handlers.resolveMemoryRetentionPolicy",
        `retention-policy source: ${record.source}`,
      );
      check(record.errorClass === "TypeError", `retention-policy errorClass: ${record.errorClass}`);
    },
  };
}

function makeAutonomyModeProbe() {
  return {
    id: "memory-maintenance-handlers.resolveMaintenanceAutonomyMode",
    async run() {
      const mod = await import(
        moduleUrl(distPath("keiko-server", "memory-maintenance-handlers.js"))
      );
      const records = [];
      const deps = {
        store: {
          readMemoryAutonomyPolicy() {
            throw new Error("gate-store-unreadable");
          },
        },
        diagnostics: { record: (r) => records.push(r) },
        redactor: (value) => value,
      };
      mod.resolveMaintenanceAutonomyMode(deps);
      return records;
    },
    assertShape(record) {
      check(
        record.operation === "memory.maintenance.autonomy-mode",
        `autonomy-mode operation: ${record.operation}`,
      );
      check(
        record.source === "memory-maintenance-handlers.resolveMaintenanceAutonomyMode",
        `autonomy-mode source: ${record.source}`,
      );
      check(record.errorClass === "Error", `autonomy-mode errorClass: ${record.errorClass}`);
    },
  };
}

function makeConsolidationLogPortProbe() {
  return {
    id: "memory-consolidation.log-port.sink-failed",
    async run() {
      const mod = await import(moduleUrl(distPath("keiko-memory-consolidation", "log-port.js")));
      const records = [];
      let calls = 0;
      const sink = {
        write(event) {
          calls += 1;
          if (calls === 1) throw new Error("gate-consolidation-sink-write-failure");
          records.push(event);
        },
      };
      mod.emitConsolidationLogEvent(sink, { category: "consolidation", op: "gate.probe.op" });
      return records;
    },
    assertShape(record) {
      check(
        record.category === "diagnostic",
        `consolidation log-port category: ${record.category}`,
      );
      check(
        record.op === "consolidation.log.sink-failed",
        `consolidation log-port op: ${record.op}`,
      );
      check(record.level === "error", `consolidation log-port level: ${record.level}`);
      check(
        record.extra?.droppedOpDigest === "2b1c9df7297b97cf",
        "consolidation log-port droppedOpDigest not retained",
      );
      check(record.extra?.droppedOp === undefined, "consolidation log-port leaked droppedOp");
      check(
        typeof record.errorKind === "string" && record.errorKind.length > 0,
        "consolidation log-port errorKind missing",
      );
    },
  };
}

const CONSOLIDATION_CLUSTER_BODIES = ["use tabs", "prefer compact diffs", "keep PR titles short"];

async function buildConsolidationClusterRecords() {
  const fixtures = await import("@oscharko-dev/keiko-contracts/memory-fixtures");
  return CONSOLIDATION_CLUSTER_BODIES.map((body, index) =>
    fixtures.makeMemoryRecord({
      id: `gate-consolidation-m-${String(index)}`,
      body,
      createdAt: 100 * (index + 1),
      updatedAt: 100 * (index + 1),
    }),
  );
}

function consolidationOptions(_records, sink) {
  let edgeCounter = 0;
  let reviewCounter = 0;
  const nextEdgeId = () => {
    edgeCounter += 1;
    return `gate-edge-${String(edgeCounter)}`;
  };
  const nextReviewItemId = () => {
    reviewCounter += 1;
    return `gate-review-${String(reviewCounter)}`;
  };
  return {
    nowMs: 1_700_000_000_000,
    newEdgeId: nextEdgeId,
    newReviewItemId: nextReviewItemId,
    jaccardThreshold: 0,
    staleConfidenceThreshold: 0.3,
    maxAgeMs: 90 * 24 * 60 * 60 * 1000,
    maxClustersPerRun: 100,
    maxRecordsPerRun: 1000,
    summaryGenerator: () => {
      throw new Error("gate-summary-generator-failure");
    },
    logSink: sink,
  };
}

function makeConsolidationSummaryFallbackProbe() {
  return {
    id: "memory-consolidation.summary-fallback",
    async run() {
      const mod = await import(moduleUrl(distPath("keiko-memory-consolidation", "consolidate.js")));
      const records = [];
      const sink = { write: (event) => records.push(event) };
      const clusterRecords = await buildConsolidationClusterRecords();
      mod.runConsolidation(clusterRecords, consolidationOptions(clusterRecords, sink));
      return records;
    },
    assertShape(record) {
      check(record.category === "consolidation", `summary-fallback category: ${record.category}`);
      check(record.op === "consolidation.summary.fallback", `summary-fallback op: ${record.op}`);
      check(
        record.extra?.reason === "generator-threw",
        `summary-fallback reason: ${record.extra?.reason}`,
      );
    },
  };
}

function makeKeychainFallbackProbe() {
  return {
    id: "security.macos-keychain.fallback",
    async run() {
      const mod = await import(moduleUrl(distPath("keiko-security", "macos-keychain.js")));
      const records = [];
      const sink = { write: (event) => records.push(event) };
      const error = Object.assign(new Error("gate-keychain-failure"), { code: "ENOENT" });
      mod.emitKeychainFallback(sink, error, () => 42);
      return records;
    },
    assertShape(record) {
      check(record.category === "security", `keychain fallback category: ${record.category}`);
      check(record.op === "security.keychain.fallback", `keychain fallback op: ${record.op}`);
      check(record.level === "warn", `keychain fallback level: ${record.level}`);
      check(record.durationMs === 42, `keychain fallback durationMs: ${record.durationMs}`);
      check(typeof record.extra?.reasonKind === "string", "keychain fallback reasonKind missing");
      check(
        typeof record.extra?.boundedExitKind === "string",
        "keychain fallback boundedExitKind missing",
      );
    },
  };
}

// #3532: the Quality Intelligence capsule resolver used to swallow a knowledge-store open failure
// and degrade silently to QI_CAPSULE_UNAVAILABLE. The failure is now reported once, on the operator
// diagnostic path, before the resolver degrades to its empty result.
function makeQualityIntelligenceCapsuleStoreProbe() {
  const correlationId = `gate-qi-capsule-${randomUUID()}`;
  return {
    id: "quality-intelligence.capsule-store-open",
    async run() {
      const mod = await import(
        moduleUrl(distPath("keiko-server", "qualityIntelligence/capsuleAdapter.js"))
      );
      const root = mkdtempSync(join(tmpdir(), "keiko-gate-qi-capsule-"));
      try {
        // A regular file where the knowledge-store directory belongs makes every open fail.
        writeFileSync(join(root, "local-knowledge"), "occupied");
        const records = [];
        const resolver = mod.makeCapsuleResolver(
          { uiDbPath: join(root, "ui.db"), diagnostics: { record: (r) => records.push(r) } },
          correlationId,
        );
        const documents = resolver?.capsule("gate-capsule");
        check(
          Array.isArray(documents) && documents.length === 0,
          "qi capsule resolver did not degrade to an empty result",
        );
        resolver?.close();
        return records;
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
    assertShape(record) {
      check(
        record.correlationId === correlationId,
        `qi capsule correlationId: ${record.correlationId}`,
      );
      check(
        record.operation === "quality-intelligence.capsule-source",
        `qi capsule operation: ${record.operation}`,
      );
      check(record.source === "qi.capsule-adapter", `qi capsule source: ${record.source}`);
      check(
        record.message ===
          "Quality Intelligence could not open the knowledge store for a capsule source.",
        `qi capsule message: ${record.message}`,
      );
      check(
        typeof record.errorClass === "string" && record.errorClass.length > 0,
        "qi capsule errorClass missing",
      );
    },
  };
}

export const SITE_PROBES = [
  makeSinkTerminalTeeProbe(),
  makeMemoryGetProbe(),
  makeMemoryListProbe(),
  makeMemoryPinProbe(),
  makeVoiceRealtimeNegotiationProbe(),
  makeRetentionPolicyProbe(),
  makeAutonomyModeProbe(),
  makeConsolidationLogPortProbe(),
  makeConsolidationSummaryFallbackProbe(),
  makeKeychainFallbackProbe(),
  makeQualityIntelligenceCapsuleStoreProbe(),
];

async function runProbe(probe, exercised) {
  let records;
  try {
    records = await probe.run();
  } catch (error) {
    fail(`site '${probe.id}' threw while exercising: ${String(error?.stack ?? error)}`);
    return;
  }
  if (records.length !== 1) {
    fail(`site '${probe.id}' expected exactly 1 record, got ${records.length}`);
    return;
  }
  try {
    probe.assertShape(records[0]);
  } catch (error) {
    fail(`site '${probe.id}' shape assertion failed: ${String(error?.stack ?? error)}`);
    return;
  }
  exercised.push(probe.id);
}

async function runServerTopLevelSite(exercised) {
  const mod = await loadServerModule();
  const records = [];
  const { server, port, cookie } = await startServer(mod, records);
  try {
    const cid = assertOpaque500WithId(await rawGet(port, "/api/projects", { cookie }));
    assertDiagnosticCaptured(records, cid);
    await assertClientIdHonoured(port, cookie);
    exercised.push(SERVER_TOP_LEVEL_SITE_ID);
  } finally {
    await new Promise((res) => server.close(res));
  }
}

// The static check scans the whole tree against the legacy register. Tests of the probe wiring pass
// their own findings, so they do not depend on the tree they run in.
export async function main(findStaticViolations = failurePathRegisterViolations) {
  const staticViolations = findStaticViolations();
  if (staticViolations.length > 0) {
    const sites = staticViolations
      .map(
        (finding) => `${finding.path}:${String(finding.line)} ${finding.owner} (${finding.kind})`,
      )
      .join(", ");
    fail(
      `failure path(s) outside ${FAILURE_PATH_REGISTER_PATH}: ${sites}. Record the failure through ` +
        "the owning log port or rethrow it; a stale-register-entry means a listed path is gone: run " +
        "`node scripts/check-error-observability.mjs --prune-register` and commit the smaller register.",
    );
  }
  const exercised = [];
  await runServerTopLevelSite(exercised);
  // Exercise the runtime sites in registration order so the receipt is deterministic.
  await Array.fromAsync(SITE_PROBES, (probe) => runProbe(probe, exercised));
  if (exercised.length < MIN_STRATIFIED_SITES) {
    fail(`only ${exercised.length} distinct sites were exercised, need >= ${MIN_STRATIFIED_SITES}`);
  }
  console.log(
    `check:error-observability PASS — ${String(exercised.length)} distinct call sites verified ` +
      `(${exercised.join(", ")}).`,
  );
}

if (process.argv[1] === scriptPath) {
  try {
    if (process.argv.includes("--prune-register")) {
      const { before, after } = pruneFailurePathRegister();
      console.log(
        `check:error-observability register pruned: ${String(before)} -> ${String(after)} entries.`,
      );
    } else {
      await main();
    }
  } catch (error) {
    fail(`unexpected gate error: ${String(error?.stack ?? error)}`);
  }
}
