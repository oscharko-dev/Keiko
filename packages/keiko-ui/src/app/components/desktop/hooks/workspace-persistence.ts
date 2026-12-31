"use client";

import { isWorkspaceId } from "@oscharko-dev/keiko-contracts/runtime/task-workspace-primitives";
import {
  pendingTaskPlaceOf,
  reportUnreadableTaskPlace,
  type PendingTaskPlace,
} from "./pendingTaskPlace";
import {
  isLiveConnectorKind,
  isLocalKnowledgeConnectorKind,
} from "@/app/local-knowledge/connector-drag";
import {
  GITHUB_ISSUE_NUMBER_MAX,
  isGitHubOwnerAndRepo,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime";
import { CLIENT_BINDING_WINDOW_REF_PATTERN } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import {
  isChatJiraPodId,
  isDesktopChatCreationRequestId,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import { isLocalAbsolutePath } from "@oscharko-dev/keiko-contracts/text-safety";
import { sanitizeEditorRootSessionsJson } from "@/lib/editor-root-sessions";
// KEIKO-0628: isSecretShapedString + its helpers live in a leaf module so tests/qa's cross-package
// parity test can consume them without pulling this file's WIN_TYPES/WIN_META imports into the
// root suite's stricter node16 tsconfig. looksLikeSecretShape (from keiko-contracts) is imported
// by the leaf, not here.
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { isSecretShapedAddress, isSecretShapedString } from "./isSecretShapedString";
import { chatCreationModelChoiceOf } from "./chatCreationModelChoice";
import { WIN_TYPES, type WindowType } from "../windows/WindowsRegistry";
import { isWindowTypeOffered } from "../windows/interfaceOffer";
import { WIN_META } from "../windows/descriptor-meta";
import { CHAT_TITLE_IS_DEFAULT_CFG_KEY } from "../windows/connectionUtils";
import type { AppWindow, Connection } from "../windows/types";
import { isSafeFigmaImageSrc } from "../figma-image-drag";
import { isConnectedScopeFingerprint } from "./workspaceScopeIdentity";
import {
  chatHandoffReferenceOf,
  codingWindowSlot,
  followedWorktreeOf,
  followedWorktreeText,
  isCodingWorkbenchSlot,
} from "./codingWorkbenchSlots";
import {
  EDITOR_SIDEBAR_DEFAULT_WIDTH,
  EDITOR_SIDEBAR_MIN_WIDTH,
  EDITOR_SIDEBAR_PERSISTED_MAX_WIDTH,
} from "../editorSidebarSizing";

type JsonScalar = string | number | boolean;

export const REDACTED_WORKSPACE_CONFIG_VALUE = "[REDACTED]";
// A chat window's one-way fingerprint of a chat id the heuristic redacts (#3557 review): the window
// finds its chat again by comparing it with the chats the server lists, and nothing expands it back
// into the id (widgets/chatReferenceFingerprint.ts).
export const CHAT_ID_FINGERPRINT_CFG_KEY = "chatIdFingerprint";
// A chat window bound to the chat the person chose for a redacted snapshot, which they have not kept
// yet (#3557 review): until they keep it, the window offers to withdraw it and choose again.
export const CHAT_ID_CHOSEN_CFG_KEY = "chatIdChosen";
// An RFC 9562 version-4 UUID, the shape of every server-issued id. Shape alone is never proof of
// origin, so no value of this shape is exempted from the secret heuristic, and no stored form works
// around it (#3557 review). The shared card-number rule reads the digits across a random UUID's
// last hyphen as a card number for about 2 in 10,000 ids, so the server issues every reference a
// window persists through `newReferenceId` (keiko-server), which never draws such an id.
const SERVER_ISSUED_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const MAX_REFERENCE_VALUE_LENGTH = 256;
const MAX_FIGMA_SELECTED_SCREEN_IDS = 16;
const MAX_FIGMA_SCREEN_NAME_LENGTH = 256;
const MAX_EDITOR_OPEN_FILES = 64;
const MAX_EDITOR_OPEN_FILE_LENGTH = 512;
const MAX_PDF_PREVIEW_LABEL_LENGTH = 240;
const MAX_PDF_PREVIEW_MESSAGE_LENGTH = 360;
const MAX_PDF_PREVIEW_PAGE = 100_000;
const MAX_PDF_PREVIEW_ZOOM = 2;
const MIN_PDF_PREVIEW_ZOOM = 0.5;
const MIN_WINDOW_CONTENT_ZOOM = 0.5;
const MAX_WINDOW_CONTENT_ZOOM = 2;
// Persisted input is hostile (AGENTS.md trust rule): geometry passed Number.isFinite
// but was never magnitude-bounded, so a tampered/corrupted snapshot with e.g.
// w: 1e15 or z: 1e18 survived sanitize and reached layout math (layout-thrash DoS;
// a z beyond safe-integer precision even breaks focus ordering permanently because
// zc.current + 1 stops changing the value). Clamp — not reject — so a slightly
// out-of-range state recovers usably, mirroring clampWindowContentZoom.
const MAX_WINDOW_COORD = 1_000_000;
const MAX_WINDOW_SIZE = 32_768;
const MIN_WINDOW_SIZE = 1;
const MAX_WINDOW_Z = 1_000_000_000;
// Generic text cfg fields (title/url/paths) previously had NO length cap in the
// fallback branch of sanitizeConfigValue — only figma/pdf/editor fields were
// bounded — so one field could carry a multi-hundred-KB string into localStorage
// (client-side unbounded) and toward the server PUT. Reject over-length values
// (reject-not-truncate: a truncated path/URL is silently wrong, #449 field-safety).
const MAX_GENERIC_CFG_TEXT_LENGTH = 2_048;
// A hostile layoutJson could nest split nodes arbitrarily deep — unbounded
// recursion in sanitizeEditorLayoutJson is a stack-overflow/hang candidate that
// re-triggers on every hydration and cross-tab storage replay. Fail closed.
const MAX_EDITOR_LAYOUT_SPLIT_DEPTH = 32;
// Mirror the server's snapshot bounds (workspace-state-handlers.ts
// MAX_WORKSPACE_WINDOWS/MAX_WORKSPACE_CONNECTIONS) on the client parse path: the
// localStorage route otherwise accepts unbounded arrays the server would reject,
// leaving local state permanently divergent from the server snapshot.
export const MAX_WORKSPACE_WINDOWS = 128;
export const MAX_PERSISTED_WINDOW_SCAN = MAX_WORKSPACE_WINDOWS * 16;
const MAX_PERSISTED_CONNECTIONS = 512;
export const MAX_PERSISTED_CONNECTION_SCAN = MAX_PERSISTED_CONNECTIONS * 16;

const CREDENTIAL_KEY_MARKERS = [
  "apikey",
  "accesskey",
  "clientsecret",
  "credential",
  "password",
  "privatekey",
  "secret",
  "token",
] as const;

// KEIKO-0628: CREDENTIAL_ASSIGNMENT_MARKERS and ENV_CREDENTIAL_FILENAMES moved to the leaf
// isSecretShapedString.ts module together with containsBearerSecret / containsUrlCredentials /
// containsCredentialPath, so tests/qa's cross-package parity test can consume the same detection
// logic without also compiling this file (which brings in keiko-ui's own bundler resolution).

const INTERNAL_CFG_KEYS: Readonly<Partial<Record<WindowType, readonly string[]>>> = {
  // 0.3.0 release audit — `titleIsDefault` is the structural, locale-independent record of "this
  // chat has not been named yet". It must survive the snapshot: a dropped marker would be
  // re-derived from the title TEXT on the next reload, which is the display-string dependency it
  // was introduced to remove.
  chat: [
    "chatId",
    "newChatRequestId",
    "newChatModelSelection",
    "newChatModelId",
    CHAT_ID_FINGERPRINT_CFG_KEY,
    CHAT_ID_CHOSEN_CFG_KEY,
    "memoryEnabled",
    "projectPath",
    "projectPathPrivacy",
    CHAT_TITLE_IS_DEFAULT_CFG_KEY,
  ],
  agents: ["runId", "workflow"],
  editor: ["openFiles", "layoutJson", "rootSessionsJson", "rootBinding"],
  files: ["activeFilePath", "activeDirectoryPath", "resolvedRoot", "selectionRoot", "rootBinding"],
  // The Coding Workbench can explicitly open the user-selected repository rather than an active
  // task worktree. Retain only this closed marker, never an arbitrary binding instruction.
  // `repositoryClosed` keeps a window whose repository the person closed on its start page.
  governedGit: ["rootBinding", "repositoryClosed"],
  // #4271: the Workbench's own repository, branch and location selection. Without it a reload left
  // the window to whichever of the shell's project and the active task binding loaded first. A
  // Coding History pick (`historySelection`) is consumed once and stays out.
  // `leftRunId` is the run the person left with New task, so a reload does not follow it back.
  // `repositoryPinned` marks a repository a run or a followed worktree pinned into the window (U-3);
  // without it a reload
  // would report the pin as the person's own pick.
  coding: [
    "repositoryPath",
    "repositoryAliasBinding",
    "repositoryPinned",
    "targetBranch",
    "targetBranchRoot",
    "executionLocation",
    "executionLocationRoot",
    // Where the window worked, by repository, and whether that record is complete since the window
    // was created: after a reload it never moves to the person's own checkout by itself (#4931).
    "workPlacesRecorded",
    "followedWorktreeRoots",
    // Which worktree that was: the repository alone would lead back to the branch's own.
    "followedWorktreeTasks",
    "localWorkRoots",
    "openWorkRoots",
    "leftRunId",
    "heldDraftTaskId",
    // A new task's worktree that is not bound yet: Start stays held after a reload (N153).
    "pendingTaskPlace",
    "taskSeedReference",
    // Parallel Coding Workbenches (owner decision 2026-12-12): the server slot the window owns, so a
    // reload reconnects each window to its own runs and active workspace.
    "workbenchSlot",
  ],
  // The pod page the window shows, by reference only; without one it shows the list. The pod itself
  // is read again after a reload, so a deleted pod is reported and never shown from the layout.
  localKnowledge: ["openPodId"],
  // Epic #3384 (#3401 "Review description"): the governed pull request window carries the exact
  // server-held retained description proposal it must review. Each key has a closed value shape
  // (owner/repo, positive integer, opaque reference, sha256 digest) so a reload restores the same
  // binding the Workbench opened and never a hostile or free-form value.
  governedPullRequest: [
    "descriptionOwnerAndRepo",
    "descriptionPrNumber",
    "descriptionProposalId",
    "descriptionSnapshotDigest",
  ],
  figma: ["snapshotRunId", "selectedScreenIdsJson", "selectedScreenName"],
  figmaView: ["snapshotRunId", "selectedScreenIdsJson", "selectedScreenName"],
  figmaJson: ["snapshotRunId", "screenId", "selectedScreenIdsJson", "selectedScreenName"],
  figmaImage: ["snapshotRunId", "screenId", "selectedScreenName", "imageSrc"],
  pdfCitationPreview: [
    "anchorQuality",
    "currentPage",
    "documentLabel",
    "failureMessage",
    "failureRetryable",
    "failureTitle",
    "pageLabel",
    "pageNumber",
    "rotation",
    "sourceLabel",
    "zoomMode",
    "zoomValue",
  ],
};

type ClosedConfigValueSanitizer = (value: unknown) => AppWindow["cfg"][string];

function sanitizeCodingRepositoryBinding(value: unknown): AppWindow["cfg"][string] {
  return value === "coding-repository" ? value : undefined;
}

function sanitizeCodingExecutionLocation(value: unknown): AppWindow["cfg"][string] {
  return value === "local" || value === "worktree" ? value : undefined;
}

const MAX_CODING_ROOT_LENGTH = 1_024;
const MAX_CODING_BRANCH_LENGTH = 256;

// The configuration keys that name a folder or file. Their values are addresses, not free text.
const ADDRESS_CFG_KEYS: ReadonlySet<string> = new Set([
  "projectPath",
  "root",
  "file",
  "headBranchName",
  "activeFilePath",
  "activeDirectoryPath",
  "resolvedRoot",
  "selectionRoot",
]);

// A Workbench selection is restored only as the exact value it was chosen as: a padded, oversized
// or secret-shaped value is dropped rather than redacted, because a placeholder root or branch
// would be offered to the person as if it were real.
function boundedSecretFreeText(value: unknown, maxLength: number): AppWindow["cfg"][string] {
  if (typeof value !== "string" || value.length === 0 || value.length > maxLength) return undefined;
  if (value.trim() !== value || isSecretShapedAddress(value)) return undefined;
  return value;
}

// eslint-disable-next-line no-control-regex -- C0 and DEL are exactly what is refused
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/u;

// A restored root is a local absolute path (POSIX or Windows drive): never relative, home-relative,
// a UNC share, a device path or a URL, and never carrying a control character.
function sanitizeCodingRoot(value: unknown): AppWindow["cfg"][string] {
  const text = boundedSecretFreeText(value, MAX_CODING_ROOT_LENGTH);
  if (typeof text !== "string" || CONTROL_CHARACTER.test(text)) return undefined;
  return isLocalAbsolutePath(text) ? text : undefined;
}

function sanitizeCodingRoots(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const roots = value
    .slice(0, 16)
    .map(sanitizeCodingRoot)
    .filter((root): root is string => typeof root === "string");
  return roots.length === 0 && value.length > 0 ? undefined : roots;
}

// An alias binding is one identity. Its components must survive together.
function sanitizeAliasBinding(value: unknown): string[] | undefined {
  const roots = sanitizeCodingRoots(value);
  return Array.isArray(value) && roots?.length === value.length ? roots : undefined;
}

// A restored branch keeps a git ref-name shape: no control character, space, `..`, leading `-`,
// or ref-forbidden character.
const GIT_REF_FORBIDDEN = /(?:[\s~^:?*[\\]|\.\.|@\{|\/\/|\.lock(?:\/|$)|[./]$)/u;

function sanitizeCodingBranch(value: unknown): AppWindow["cfg"][string] {
  const text = boundedSecretFreeText(value, MAX_CODING_BRANCH_LENGTH);
  if (typeof text !== "string" || CONTROL_CHARACTER.test(text)) return undefined;
  if (text.startsWith("-") || text.startsWith("/") || text.startsWith(".")) return undefined;
  return GIT_REF_FORBIDDEN.test(text) ? undefined : text;
}

// Local and worktree roots together: the record names no worktree of another repository.
const MAX_CODING_WORKTREES = 32;
const MAX_CODING_TASK_LENGTH = 512;

function sanitizeCodingWorktree(value: unknown): string | undefined {
  const worktree = followedWorktreeOf(value);
  if (worktree === undefined) return undefined;
  const { root, taskId, baseBranch } = worktree;
  const task = boundedSecretFreeText(taskId, MAX_CODING_TASK_LENGTH);
  const intact =
    typeof task === "string" &&
    !CONTROL_CHARACTER.test(task) &&
    sanitizeCodingRoot(root) !== undefined &&
    sanitizeCodingBranch(baseBranch) !== undefined;
  return intact ? followedWorktreeText(worktree) : undefined;
}

// Keep the presence of the newer record so a missing identity still needs confirmation.
function sanitizeCodingWorktrees(value: unknown): AppWindow["cfg"][string] {
  if (!Array.isArray(value)) return value === undefined ? undefined : [];
  return value
    .slice(0, MAX_CODING_WORKTREES)
    .map(sanitizeCodingWorktree)
    .filter((entry) => entry !== undefined);
}

const SHA256_HEX_DIGEST = /^[a-f0-9]{64}$/u;

// The owner/repo vocabulary and the issue/PR number ceiling are owned by keiko-contracts
// (`github-issue-reference.ts`); this boundary reuses them rather than restating either rule.
function sanitizeGitHubOwnerAndRepo(value: unknown): AppWindow["cfg"][string] {
  return typeof value === "string" && isGitHubOwnerAndRepo(value) ? value : undefined;
}

function sanitizePullRequestNumber(value: unknown): AppWindow["cfg"][string] {
  return typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    value <= GITHUB_ISSUE_NUMBER_MAX
    ? value
    : undefined;
}

function sanitizeOpaqueReferenceValue(value: unknown): AppWindow["cfg"][string] {
  return typeof value === "string" && isSafeOpaqueReference(value) ? value : undefined;
}

// The held place keeps Start shut after a reload, so it is saved whenever it can name the workspace it
// holds against. These ids are made by Keiko and held to their shape: the secret heuristic reads some
// random ids as card numbers.
const HELD_PLACE_ID = /^[A-Za-z0-9-]{1,128}$/u;

// The layout is saved again and again while a hold lasts, so its missing retry is said once per hold.
const SAID_WITHOUT_RETRY = new Set<string>();

function sayWithoutRetry(correlationId: string): void {
  if (SAID_WITHOUT_RETRY.has(correlationId)) return;
  if (SAID_WITHOUT_RETRY.size >= 100) SAID_WITHOUT_RETRY.clear();
  SAID_WITHOUT_RETRY.add(correlationId);
  reportClientDiagnostic("[keiko] coding task held workspace saved without retry", {
    correlationId,
  });
}

// The retry request follows the layout's own rules for a repository and a branch. What they refuse is
// not saved; the hold is, without its retry.
function savedRequest(place: PendingTaskPlace): PendingTaskPlace["request"] {
  const { request } = place;
  if (request === undefined) return undefined;
  const safe =
    sanitizeCodingRoot(request.root) === request.root &&
    sanitizeCodingBranch(request.baseBranch) === request.baseBranch &&
    HELD_PLACE_ID.test(request.taskId);
  if (!safe) sayWithoutRetry(place.correlationId);
  return safe ? request : undefined;
}

function sanitizePendingTaskPlace(value: unknown): AppWindow["cfg"][string] {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    reportUnreadableTaskPlace();
    return undefined;
  }
  // An entry the parser refuses is already said there.
  const place = pendingTaskPlaceOf(value);
  if (place === undefined) return undefined;
  if (!isWorkspaceId(place.previous) || !HELD_PLACE_ID.test(place.correlationId)) {
    reportUnreadableTaskPlace();
    return undefined;
  }
  const request = savedRequest(place);
  return JSON.stringify({
    ...(request === undefined ? {} : { request }),
    previous: place.previous,
    correlationId: place.correlationId,
  });
}

function sanitizeSha256Digest(value: unknown): AppWindow["cfg"][string] {
  return typeof value === "string" && SHA256_HEX_DIGEST.test(value) ? value : undefined;
}

// A Coding Workbench slot is a small closed integer; anything else falls back to the first Workbench.
function sanitizeWorkbenchSlot(value: unknown): AppWindow["cfg"][string] {
  return isCodingWorkbenchSlot(value) ? value : undefined;
}

// A marker that is either set or absent: only `true` persists.
function sanitizeSetMarker(value: unknown): AppWindow["cfg"][string] {
  return value === true ? true : undefined;
}

function sanitizeChatCreationRequestId(value: unknown): AppWindow["cfg"][string] {
  return isDesktopChatCreationRequestId(value) && !isSecretShapedString(value) ? value : undefined;
}

function sanitizeChatHandoffReference(value: unknown): string | undefined {
  const source = chatHandoffReferenceOf(value);
  if (source === undefined || sanitizeCodingRoot(source.projectPath) === undefined)
    return undefined;
  const identifiers = [source.id, source.chatId, source.messageId, source.turnUserMessageId];
  return identifiers.every((id) => id === undefined || isSafeOpaqueReference(id))
    ? JSON.stringify(source)
    : undefined;
}

const CLOSED_CONFIG_VALUE_SANITIZERS: Readonly<Record<string, ClosedConfigValueSanitizer>> = {
  "governedGit:rootBinding": sanitizeCodingRepositoryBinding,
  "governedGit:repositoryClosed": sanitizeSetMarker,
  "coding:repositoryPath": sanitizeCodingRoot,
  "coding:repositoryAliasBinding": sanitizeAliasBinding,
  "coding:repositoryPinned": sanitizeSetMarker,
  "coding:targetBranch": sanitizeCodingBranch,
  "coding:targetBranchRoot": sanitizeCodingRoot,
  "coding:executionLocation": sanitizeCodingExecutionLocation,
  "coding:executionLocationRoot": sanitizeCodingRoot,
  "coding:workPlacesRecorded": sanitizeSetMarker,
  "coding:followedWorktreeRoots": sanitizeCodingRoots,
  "coding:followedWorktreeTasks": sanitizeCodingWorktrees,
  "coding:localWorkRoots": sanitizeCodingRoots,
  "coding:openWorkRoots": sanitizeCodingRoots,
  "coding:leftRunId": sanitizeOpaqueReferenceValue,
  "coding:heldDraftTaskId": sanitizeOpaqueReferenceValue,
  "coding:pendingTaskPlace": sanitizePendingTaskPlace,
  "coding:workbenchSlot": sanitizeWorkbenchSlot,
  "coding:taskSeedReference": sanitizeChatHandoffReference,
  "files:rootBinding": sanitizeCodingRepositoryBinding,
  "editor:rootBinding": sanitizeCodingRepositoryBinding,
  "localKnowledge:openPodId": sanitizeOpaqueReferenceValue,
  "governedPullRequest:descriptionOwnerAndRepo": sanitizeGitHubOwnerAndRepo,
  "governedPullRequest:descriptionPrNumber": sanitizePullRequestNumber,
  "governedPullRequest:descriptionProposalId": sanitizeOpaqueReferenceValue,
  "governedPullRequest:descriptionSnapshotDigest": sanitizeSha256Digest,
  [`chat:${CHAT_ID_FINGERPRINT_CFG_KEY}`]: sanitizeSha256Digest,
  [`chat:${CHAT_ID_CHOSEN_CFG_KEY}`]: sanitizeSetMarker,
  "chat:newChatRequestId": sanitizeChatCreationRequestId,
};

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function clampWindowContentZoom(value: number): number {
  return Math.max(MIN_WINDOW_CONTENT_ZOOM, Math.min(MAX_WINDOW_CONTENT_ZOOM, value));
}

function clampWindowCoord(value: number): number {
  return Math.max(-MAX_WINDOW_COORD, Math.min(MAX_WINDOW_COORD, value));
}

function clampWindowSize(value: number): number {
  return Math.max(MIN_WINDOW_SIZE, Math.min(MAX_WINDOW_SIZE, value));
}

function clampWindowZ(value: number): number {
  return Math.max(1, Math.min(MAX_WINDOW_Z, value));
}

function isJsonScalar(value: unknown): value is JsonScalar {
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// F1/F1b — `value in WIN_TYPES` also matches inherited Object.prototype properties
// ("toString", "constructor", "__proto__", ...), so a persisted window record with one of
// those exact strings as its `type` was accepted as a real WindowType. The corrupted window
// then survived sanitizeWindow and later exploded wherever WIN_TYPES[type]/WIN_META[type]
// is dereferenced during render — outside any window-level error boundary — white-screening
// the whole desktop; when the same hostile record also carried a `cfg` object, the very same
// unvalidated type reached sanitizeCfgForPersistence, which throws while building
// allowedKeys (INTERNAL_CFG_KEYS[type]/WIN_TYPES[type].config resolve to the inherited,
// non-iterable Object.prototype member and the array-spread throws), and that throw is
// caught by parsePersistedWindows' outer try/catch — silently discarding the ENTIRE saved
// layout, not just the one bad record. Object.hasOwn only matches the registry's own declared
// window types, exactly like the already-fixed sibling check in workspaceClipboard.ts.
function hasWindowType(value: unknown): value is WindowType {
  return typeof value === "string" && Object.hasOwn(WIN_TYPES, value);
}

function alnumLower(value: string): string {
  let out = "";
  for (const char of value.toLowerCase()) {
    if ((char >= "a" && char <= "z") || (char >= "0" && char <= "9")) out += char;
  }
  return out;
}

function isCredentialKey(key: string): boolean {
  const normalized = alnumLower(key);
  return CREDENTIAL_KEY_MARKERS.some((marker) => normalized.includes(marker));
}

function looksLikeLocalPath(value: string): boolean {
  const trimmed = value.trim();
  const normalized = trimmed.replaceAll("\\", "/");
  return (
    /^file:/iu.test(trimmed) ||
    /^[A-Za-z]:\//u.test(normalized) ||
    normalized.startsWith("/") ||
    normalized.startsWith("~/") ||
    normalized.includes("/Users/") ||
    normalized.includes("/home/") ||
    normalized.includes("/Volumes/") ||
    normalized.includes("../")
  );
}

function containsTraversalSegment(value: string): boolean {
  return value.replaceAll("\\", "/").split("/").includes("..");
}

function isAllowedReferenceChar(char: string): boolean {
  const code = char.codePointAt(0) ?? 0;
  const isDigit = code >= 48 && code <= 57;
  const isUpper = code >= 65 && code <= 90;
  const isLower = code >= 97 && code <= 122;
  const isPunct = code === 46 || code === 95 || code === 45;
  return isDigit || isUpper || isLower || isPunct;
}

// Reports the SHAPE only; it grants nothing. Shape alone is never proof of origin (#3557 review).
function isServerIssuedUuidReference(value: string): boolean {
  return SERVER_ISSUED_UUID_PATTERN.test(value);
}

/**
 * The closed, body-free shape of a restored reference, for evidence: whether it was persisted as
 * the redaction marker, is a server-issued UUID, or is some other opaque value. Never the value.
 */
export function persistedReferenceShape(value: string): "redacted" | "uuid" | "opaque" {
  if (value === REDACTED_WORKSPACE_CONFIG_VALUE) return "redacted";
  return isServerIssuedUuidReference(value) ? "uuid" : "opaque";
}

/**
 * The body-free evidence of a bound reference (#3557): its closed shape, and whether it is a
 * server-issued UUID the shared secret heuristic reads as a card number. The server no longer
 * issues such ids, but an older chat can still carry one, and persistence redacts it, so a flagged
 * binding tells why a window will lose its target on reload (this evidence function is called with
 * a chat window's chatId only). Never the value.
 */
export function persistedReferenceEvidence(value: string): {
  readonly referenceShape: "redacted" | "uuid" | "opaque";
  readonly heuristicFlagged: boolean;
} {
  const referenceShape = persistedReferenceShape(value);
  return {
    referenceShape,
    heuristicFlagged: referenceShape === "uuid" && isSecretShapedString(value),
  };
}

// The generic opaque-reference check for every evidence-reference field with no dedicated
// sanitizer — review.runId, qiRun.runId, figma*.snapshotRunId, governedPullRequest's
// descriptionProposalId, and any future one. Deliberately carries NO UUID shortcut: #3557 review
// found that a v4-shaped value was accepted outright here regardless of field, so a user could type
// a v4-shaped, Luhn-valid-tail lookalike straight into the editable review.runId field and have it
// persist unredacted. Every value is judged on its content, in every field.
function isSafeOpaqueReference(value: string): boolean {
  if (value.length === 0 || value.length > MAX_REFERENCE_VALUE_LENGTH || value.startsWith("."))
    return false;
  if (value.trim() !== value || isSecretShapedString(value)) return false;
  for (const char of value) {
    if (!isAllowedReferenceChar(char)) return false;
  }
  return true;
}

function isSafeFigmaScreenId(value: string): boolean {
  if (value.length === 0 || value.length > MAX_REFERENCE_VALUE_LENGTH) return false;
  if (value.trim() !== value || isSecretShapedString(value)) return false;
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    const isDigit = code >= 48 && code <= 57;
    const isUpper = code >= 65 && code <= 90;
    const isLower = code >= 97 && code <= 122;
    const isPunct = code === 46 || code === 58 || code === 95 || code === 45;
    if (!isDigit && !isUpper && !isLower && !isPunct) return false;
  }
  return true;
}

function sanitizeFigmaSelectedScreenIdsJson(value: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return undefined;
  }
  if (
    !Array.isArray(parsed) ||
    parsed.length === 0 ||
    parsed.length > MAX_FIGMA_SELECTED_SCREEN_IDS
  ) {
    return undefined;
  }
  const screenIds: string[] = [];
  for (const item of parsed) {
    if (typeof item !== "string") return undefined;
    const screenId = item.trim();
    if (!isSafeFigmaScreenId(screenId)) return undefined;
    screenIds.push(screenId);
  }
  return JSON.stringify(screenIds);
}

function sanitizeFigmaConfigValue(key: string, value: unknown): JsonScalar | undefined {
  if (typeof value !== "string") return undefined;
  // snapshotRunId is app-written-only (updateCfg from a server build/list response in
  // FigmaSnapshotWindow.tsx) and absent from every figma* WIN_TYPES.config, so it is never
  // user-typed. The server issues it through `newReferenceId("fs-")` (figmaSnapshotRoutes.ts),
  // which never draws a value this check rejects.
  if (key === "snapshotRunId") return isSafeOpaqueReference(value) ? value : undefined;
  if (key === "screenId") return isSafeFigmaScreenId(value) ? value : undefined;
  if (key === "imageSrc") return isSafeFigmaImageSrc(value) ? value : undefined;
  if (key === "selectedScreenIdsJson") return sanitizeFigmaSelectedScreenIdsJson(value);
  if (key === "selectedScreenName") {
    if (value.length > MAX_FIGMA_SCREEN_NAME_LENGTH || isSecretShapedString(value)) {
      return undefined;
    }
    return value;
  }
  return undefined;
}

function safePdfPreviewText(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > maxLength ||
    isSecretShapedString(trimmed) ||
    looksLikeLocalPath(trimmed)
  ) {
    return undefined;
  }
  return trimmed;
}

function safePdfPreviewPage(value: unknown): number | undefined {
  if (!Number.isInteger(value) || typeof value !== "number") return undefined;
  return value > 0 && value <= MAX_PDF_PREVIEW_PAGE ? value : undefined;
}

function safePdfPreviewRotation(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return (((Math.round(value / 90) * 90) % 360) + 360) % 360;
}

function safePdfPreviewZoom(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return Math.min(
    MAX_PDF_PREVIEW_ZOOM,
    Math.max(MIN_PDF_PREVIEW_ZOOM, Math.round(value * 10) / 10),
  );
}

function sanitizePdfCitationPreviewConfigValue(
  key: string,
  value: unknown,
): JsonScalar | undefined {
  if (key === "documentLabel" || key === "pageLabel" || key === "sourceLabel") {
    return safePdfPreviewText(value, MAX_PDF_PREVIEW_LABEL_LENGTH);
  }
  if (key === "failureTitle" || key === "failureMessage") {
    return safePdfPreviewText(value, MAX_PDF_PREVIEW_MESSAGE_LENGTH);
  }
  if (key === "currentPage" || key === "pageNumber") return safePdfPreviewPage(value);
  if (key === "rotation") return safePdfPreviewRotation(value);
  if (key === "zoomValue") return safePdfPreviewZoom(value);
  if (key === "failureRetryable") return typeof value === "boolean" ? value : undefined;
  if (key === "anchorQuality") {
    return value === "page-only" || value === "approximate" || value === "unavailable"
      ? value
      : undefined;
  }
  if (key === "zoomMode") {
    return value === "fit-width" || value === "fit-page" || value === "manual" ? value : undefined;
  }
  return undefined;
}

function sanitizeEditorOpenFiles(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") return undefined;
    const path = item.trim().replaceAll("\\", "/").replace(/^\/+/u, "");
    if (
      path.length === 0 ||
      path.length > MAX_EDITOR_OPEN_FILE_LENGTH ||
      containsTraversalSegment(path) ||
      refusesAddress("file", path) ||
      out.includes(path)
    ) {
      continue;
    }
    out.push(path);
    if (out.length >= MAX_EDITOR_OPEN_FILES) break;
  }
  return out.length > 0 ? out : undefined;
}

function sanitizeEditorLayoutRoot(value: unknown): string {
  if (typeof value !== "string") return "";
  const root = value.trim();
  if (root.length === 0 || root.length > MAX_EDITOR_OPEN_FILE_LENGTH) return "";
  return refusesAddress("root", root) ? "" : root;
}

// Shared by every clamped numeric layout field (split ratios, sidebar width): parse an
// unknown value as a finite number, round it, and clamp to [min, max], falling back when
// the value isn't a finite number at all. Formula matches every call site this replaces.
function sanitizeBoundedNumber(value: unknown, min: number, max: number, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.min(max, Math.max(min, Math.round(value)))
    : fallback;
}

type EditorLayoutPaneV2 = {
  id: string;
  activeFile: string;
  openFiles: readonly string[];
  tabOrder: readonly string[];
};

function resolveEditorLayoutPaneV2(
  pane: Record<string, unknown>,
): Omit<EditorLayoutPaneV2, "id"> | undefined {
  const activeFiles =
    typeof pane["activeFile"] === "string"
      ? sanitizeEditorOpenFiles([pane["activeFile"]])
      : undefined;
  const activeFile = activeFiles?.[0];
  const openFiles = sanitizeEditorOpenFiles(pane["openFiles"]);
  const tabOrder = sanitizeEditorOpenFiles(pane["tabOrder"]) ?? openFiles;
  if (openFiles === undefined && activeFile === undefined) {
    const explicitEmptyPane =
      pane["activeFile"] === "" &&
      Array.isArray(pane["openFiles"]) &&
      pane["openFiles"].length === 0 &&
      Array.isArray(pane["tabOrder"]) &&
      pane["tabOrder"].length === 0;
    return explicitEmptyPane ? { activeFile: "", openFiles: [], tabOrder: [] } : undefined;
  }
  const files = openFiles ?? activeFiles;
  if (files === undefined) return undefined;
  const resolvedActiveFile =
    activeFile !== undefined && files.includes(activeFile) ? activeFile : files[0]!;
  return {
    activeFile: resolvedActiveFile,
    openFiles: files,
    tabOrder: tabOrder ?? files,
  };
}

function buildEditorLayoutPanesV2(
  rawPanes: Record<string, unknown>,
): Record<string, EditorLayoutPaneV2> {
  const panes: Record<string, EditorLayoutPaneV2> = {};
  for (const [paneId, pane] of Object.entries(rawPanes)) {
    if (!isRecord(pane)) continue;
    const fields = resolveEditorLayoutPaneV2(pane);
    if (fields === undefined) continue;
    const id = paneId.slice(0, 48);
    panes[id] = { id, ...fields };
  }
  return panes;
}

function isEditorLayoutPaneNode(
  node: Record<string, unknown>,
  paneIds: ReadonlySet<string>,
): node is Record<string, unknown> & { paneId: string } {
  return (
    node["type"] === "pane" && typeof node["paneId"] === "string" && paneIds.has(node["paneId"])
  );
}

function sanitizeEditorLayoutTreeNode(
  node: unknown,
  paneIds: ReadonlySet<string>,
  depth = 0,
): unknown {
  // Fail closed on absurd nesting: a null child collapses the whole split
  // chain, so an over-deep tree rejects the layout instead of recursing on.
  if (depth > MAX_EDITOR_LAYOUT_SPLIT_DEPTH || !isRecord(node)) return null;
  if (isEditorLayoutPaneNode(node, paneIds)) {
    return { type: "pane", paneId: node["paneId"] };
  }
  if (node["type"] !== "split") return null;
  const first = sanitizeEditorLayoutTreeNode(node["first"], paneIds, depth + 1);
  const second = sanitizeEditorLayoutTreeNode(node["second"], paneIds, depth + 1);
  if (first === null || second === null) return null;
  return {
    type: "split",
    id: typeof node["id"] === "string" ? node["id"].slice(0, 48) : "split-1",
    direction: node["direction"] === "column" ? "column" : "row",
    ratio: sanitizeBoundedNumber(node["ratio"], 15, 85, 50),
    first,
    second,
  };
}

function sanitizeEditorLayoutJsonV2(record: Record<string, unknown>): string | undefined {
  const rawPanes = isRecord(record["panes"]) ? record["panes"] : {};
  const panes = buildEditorLayoutPanesV2(rawPanes);
  if (
    Object.keys(panes).length > 1 &&
    Object.values(panes).some((pane) => pane.openFiles.length === 0)
  ) {
    return undefined;
  }
  const paneIds = new Set(Object.keys(panes));
  const tree = sanitizeEditorLayoutTreeNode(record["tree"], paneIds);
  const firstPaneId = Object.keys(panes)[0];
  if (tree === null || firstPaneId === undefined) return undefined;
  const activePaneId =
    typeof record["activePaneId"] === "string" && paneIds.has(record["activePaneId"])
      ? record["activePaneId"]
      : firstPaneId;
  return JSON.stringify({
    schemaVersion: 2,
    root: sanitizeEditorLayoutRoot(record["root"]),
    activePaneId,
    tree,
    panes,
    sidebarWidth: sanitizeBoundedNumber(
      record["sidebarWidth"],
      EDITOR_SIDEBAR_MIN_WIDTH,
      EDITOR_SIDEBAR_PERSISTED_MAX_WIDTH,
      EDITOR_SIDEBAR_DEFAULT_WIDTH,
    ),
    sidebarCollapsed: record["sidebarCollapsed"] === true,
    outlinePanelVisible: record["outlinePanelVisible"] !== false,
  });
}

type LegacyEditorLayoutPane = { id: string; file: string; openFiles: readonly string[] };

function resolveLegacyEditorLayoutPane(
  paneRecord: Record<string, unknown>,
  index: number,
): LegacyEditorLayoutPane | undefined {
  const file = typeof paneRecord["file"] === "string" ? paneRecord["file"].trim() : "";
  const openFiles = sanitizeEditorOpenFiles(paneRecord["openFiles"]);
  if (file.length > MAX_EDITOR_OPEN_FILE_LENGTH || refusesAddress("file", file)) return undefined;
  const nextOpenFiles =
    openFiles ?? (file.length > 0 ? sanitizeEditorOpenFiles([file]) : undefined);
  if (nextOpenFiles === undefined) return undefined;
  return {
    id:
      typeof paneRecord["id"] === "string" && paneRecord["id"].trim().length > 0
        ? paneRecord["id"].trim().slice(0, 32)
        : `pane-${index + 1}`,
    file: file.length > 0 ? file.replaceAll("\\", "/").replace(/^\/+/u, "") : nextOpenFiles[0]!,
    openFiles: nextOpenFiles,
  };
}

function buildEditorLayoutPanesLegacy(
  rawPanes: readonly unknown[],
): LegacyEditorLayoutPane[] | undefined {
  const panes: LegacyEditorLayoutPane[] = [];
  for (const [index, pane] of rawPanes.entries()) {
    if (typeof pane !== "object" || pane === null || Array.isArray(pane)) return undefined;
    const resolved = resolveLegacyEditorLayoutPane(pane as Record<string, unknown>, index);
    if (resolved === undefined) continue;
    panes.push(resolved);
  }
  return panes;
}

function sanitizeEditorLayoutJsonLegacy(record: Record<string, unknown>): string | undefined {
  const rawPanes = Array.isArray(record["panes"]) ? record["panes"].slice(0, 2) : [];
  const panes = buildEditorLayoutPanesLegacy(rawPanes);
  if (panes === undefined || panes.length === 0) return undefined;
  const direction = record["direction"] === "column" ? "column" : "row";
  const activePaneId =
    typeof record["activePaneId"] === "string" &&
    panes.some((pane) => pane.id === record["activePaneId"])
      ? record["activePaneId"]
      : panes[0]!.id;
  return JSON.stringify({
    version: 1,
    panes,
    activePaneId,
    direction,
    splitRatio: sanitizeBoundedNumber(record["splitRatio"], 25, 75, 50),
    sidebarWidth: sanitizeBoundedNumber(
      record["sidebarWidth"],
      EDITOR_SIDEBAR_MIN_WIDTH,
      EDITOR_SIDEBAR_PERSISTED_MAX_WIDTH,
      EDITOR_SIDEBAR_DEFAULT_WIDTH,
    ),
    sidebarCollapsed: record["sidebarCollapsed"] === true,
  });
}

function sanitizeEditorLayoutJson(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const record = parsed as Record<string, unknown>;
  if (record["schemaVersion"] === 2 || record["version"] === 2) {
    return sanitizeEditorLayoutJsonV2(record);
  }
  return sanitizeEditorLayoutJsonLegacy(record);
}

function sanitizeEditorConfigValue(key: string, value: unknown): AppWindow["cfg"][string] {
  if (key === "openFiles") return sanitizeEditorOpenFiles(value);
  if (key === "layoutJson") return sanitizeEditorLayoutJson(value);
  if (key === "rootSessionsJson") {
    return sanitizeEditorRootSessionsJson(value, sanitizeEditorLayoutJson);
  }
  return sanitizeGenericConfigValue("editor", key, value);
}

function sanitizeConfigValue(
  type: WindowType,
  key: string,
  value: unknown,
): AppWindow["cfg"][string] {
  if (type === "chat" && key === "projectPathPrivacy") {
    return value === "omit" ? value : undefined;
  }
  if (type === "editor") return sanitizeEditorConfigValue(key, value);
  if (type === "pdfCitationPreview") {
    return sanitizePdfCitationPreviewConfigValue(key, value);
  }
  if (type === "figma" || type === "figmaView" || type === "figmaJson" || type === "figmaImage") {
    return sanitizeFigmaConfigValue(key, value);
  }
  return sanitizeGenericConfigValue(type, key, value);
}

function sanitizeWindowConfigValue(
  type: WindowType,
  key: string,
  value: unknown,
): AppWindow["cfg"][string] {
  const sanitizer = CLOSED_CONFIG_VALUE_SANITIZERS[`${type}:${key}`];
  return sanitizer === undefined ? sanitizeConfigValue(type, key, value) : sanitizer(value);
}

// An address is kept as it is or dropped: a placeholder names nothing. An earlier version saved the
// placeholder for a path with a card-shaped number; dropped here, a chat window finds its chat by
// the chat id it holds.
const UNC_ROOT = /^\\\\\w/u;

// The address rule applies only to a value that has the shape of its field. Other text in a folder
// or branch field, and a URL in a file field, is judged as free text, card numbers included.
function hasAddressShape(key: string, value: string): boolean {
  if (key === "headBranchName") return !GIT_REF_FORBIDDEN.test(value);
  if (key === "file" || key.startsWith("active")) return !value.includes("://");
  return isLocalAbsolutePath(value) || UNC_ROOT.test(value);
}

// Whether a saved address is refused.
function refusesAddress(key: string, value: string): boolean {
  return hasAddressShape(key, value) ? isSecretShapedAddress(value) : isSecretShapedString(value);
}

function sanitizeAddress(key: string, value: string, persistence: string): string | undefined {
  if (value !== REDACTED_WORKSPACE_CONFIG_VALUE && !refusesAddress(key, value)) return value;
  return persistence === "durable.ui" ? REDACTED_WORKSPACE_CONFIG_VALUE : undefined;
}

let placeholderReported = false;

// This version saves the placeholder only for a credential, so a chat window that holds it and a
// chat id most likely comes from a version that took a folder's number for a card. Without the
// path the window finds that chat by its id. A window with no chat id keeps the placeholder:
// without it, a new chat would be created in whichever project is open.
function dropPlaceholderProjectPath(
  saved: Readonly<Record<string, unknown>>,
  cfg: AppWindow["cfg"],
): void {
  if (saved["projectPath"] !== REDACTED_WORKSPACE_CONFIG_VALUE) return;
  if (typeof cfg["chatId"] !== "string" || cfg["chatId"].length === 0) return;
  delete cfg["projectPath"];
  if (placeholderReported) return;
  placeholderReported = true;
  reportClientDiagnostic(
    "Saved folder path was a placeholder; dropped, the chat is found by its id.",
    {
      kind: "other",
      errorKind: "validation-failed",
    },
  );
}

function sanitizeGenericConfigValue(
  type: WindowType,
  key: string,
  value: unknown,
): AppWindow["cfg"][string] {
  if (!isJsonScalar(value) || isCredentialKey(key)) return undefined;
  if (typeof value !== "string") return value;
  // Length gate BEFORE the secret-shape scan: it bounds the persisted payload and
  // keeps the O(n) scan off multi-hundred-KB strings.
  if (value.length > MAX_GENERIC_CFG_TEXT_LENGTH) return undefined;
  const persistence = WIN_META[type].persistence;
  if (persistence === "evidence-reference") {
    return isSafeOpaqueReference(value) ? value : undefined;
  }
  if (ADDRESS_CFG_KEYS.has(key)) return sanitizeAddress(key, value, persistence);
  if (!isSecretShapedString(value)) return value;
  return persistence === "durable.ui" ? REDACTED_WORKSPACE_CONFIG_VALUE : undefined;
}

function blockInvalidChatCreationModel(
  type: WindowType,
  original: Record<string, unknown>,
  sanitized: AppWindow["cfg"],
): void {
  if (type !== "chat" || chatCreationModelChoiceOf(original) !== null) return;
  sanitized["newChatModelSelection"] = "unavailable";
  delete sanitized["newChatModelId"];
}

function sanitizeConnectorSelection(cfg: Record<string, unknown>): AppWindow["cfg"] {
  const kind = cfg["selectedKind"];
  const id = cfg["selectedId"];
  if (!isLocalKnowledgeConnectorKind(kind)) return {};
  if (typeof id !== "string" || !isSafeOpaqueReference(id)) return {};
  if (isLiveConnectorKind(kind) && !isChatJiraPodId(id)) return {};
  // Selection is a display reference only. Labels, readiness, credentials and authority are
  // fetched from the current owned catalog after reload, never trusted from the layout.
  return {
    selectedKind: kind,
    selectedId: id,
    ...(cfg["presentation"] === "node" ? { presentation: "node" } : {}),
  };
}

function persistableConfigKeys(type: WindowType): ReadonlySet<string> {
  return new Set([
    ...(WIN_TYPES[type].config ?? []).map((field) => field.key),
    ...(INTERNAL_CFG_KEYS[type] ?? []),
  ]);
}

// A missing root cannot establish that the window never left the person's own checkout.
function dropUnprovenWorkPlaces(
  type: WindowType,
  cfg: Record<string, unknown>,
  saved: AppWindow["cfg"],
): void {
  if (type !== "coding") return;
  const lost = ["followedWorktreeRoots", "openWorkRoots", "localWorkRoots"].some((key) => {
    const original = cfg[key];
    const roots = saved[key];
    return Array.isArray(original) && (!Array.isArray(roots) || roots.length !== original.length);
  });
  if (lost) delete saved["workPlacesRecorded"];
}

function sanitizeCfgForPersistence(type: WindowType, cfg: unknown): AppWindow["cfg"] {
  if (!isRecord(cfg)) return {};
  const persistence = WIN_META[type].persistence;
  if (persistence === "durable.config") return {};
  if (type === "connector") return sanitizeConnectorSelection(cfg);
  const allowedKeys = persistableConfigKeys(type);
  const out: AppWindow["cfg"] = {};
  for (const [key, value] of Object.entries(cfg)) {
    if (!allowedKeys.has(key)) continue;
    const next = sanitizeWindowConfigValue(type, key, value);
    if (next !== undefined) out[key] = next;
  }
  if (type === "chat") {
    if (out["projectPathPrivacy"] === "omit") delete out["projectPath"];
    dropPlaceholderProjectPath(cfg, out);
  }
  dropUnprovenWorkPlaces(type, cfg, out);
  blockInvalidChatCreationModel(type, cfg, out);
  return out;
}

function sanitizePrev(prev: unknown): AppWindow["prev"] | undefined {
  if (!isRecord(prev)) return undefined;
  if (
    !isFiniteNumber(prev["x"]) ||
    !isFiniteNumber(prev["y"]) ||
    !isFiniteNumber(prev["w"]) ||
    !isFiniteNumber(prev["h"])
  ) {
    return undefined;
  }
  return {
    x: clampWindowCoord(prev["x"]),
    y: clampWindowCoord(prev["y"]),
    w: clampWindowSize(prev["w"]),
    h: clampWindowSize(prev["h"]),
  };
}

// The canvas a frame was placed on (workspaceArrangement.ts). Every shown frame is divided by it, so
// anything but a plausible size is dropped and the frame counts as placed on the current canvas.
function sanitizeCanvas(canvas: unknown): AppWindow["canvas"] | undefined {
  if (!isRecord(canvas)) return undefined;
  const { w, h } = canvas;
  if (!isFiniteNumber(w) || !isFiniteNumber(h)) return undefined;
  if (w !== clampWindowSize(w) || h !== clampWindowSize(h)) return undefined;
  return { w, h };
}

// A window id reaches DOM attributes, connection ids and the binding evidence, so a restored one is
// held to the closed shape the app itself mints (`type` or `type-<base36>…`); a window with any
// other id is dropped rather than repaired (#3557 review).
function isPersistableWindowId(value: unknown): value is string {
  return typeof value === "string" && CLIENT_BINDING_WINDOW_REF_PATTERN.test(value);
}

function sanitizeWindow(win: unknown): AppWindow | null {
  if (!isRecord(win) || !hasWindowType(win["type"])) return null;
  const type = win["type"];
  if (WIN_META[type].persistence === "transient") return null;
  if (
    !isPersistableWindowId(win["id"]) ||
    !isFiniteNumber(win["x"]) ||
    !isFiniteNumber(win["y"]) ||
    !isFiniteNumber(win["w"]) ||
    !isFiniteNumber(win["h"]) ||
    !isFiniteNumber(win["z"]) ||
    typeof win["max"] !== "boolean"
  ) {
    return null;
  }
  const cfg = sanitizeCfgForPersistence(type, win["cfg"]);
  // Old preset-only window records have no run to restore.
  if (type === "agents" && cfg["runId"] === undefined) return null;
  const next: AppWindow = {
    id: win["id"],
    type,
    x: clampWindowCoord(win["x"]),
    y: clampWindowCoord(win["y"]),
    w: clampWindowSize(win["w"]),
    h: clampWindowSize(win["h"]),
    z: clampWindowZ(win["z"]),
    cfg,
    max: win["max"],
  };
  const prev = sanitizePrev(win["prev"]);
  const canvas = sanitizeCanvas(win["canvas"]);
  return {
    ...next,
    ...(win["minimized"] === true ? { minimized: true } : {}),
    ...(win["parked"] === true ? { parked: true } : {}),
    ...(prev !== undefined ? { prev } : {}),
    ...(isFiniteNumber(win["zoom"]) ? { zoom: clampWindowContentZoom(win["zoom"]) } : {}),
    ...(canvas !== undefined ? { canvas } : {}),
  };
}

function firstSelectedFigmaScreenId(cfg: Record<string, unknown>): string | undefined {
  const raw = cfg["selectedScreenIdsJson"];
  if (typeof raw !== "string") return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return undefined;
    const first = parsed[0];
    return typeof first === "string" && first.length > 0 ? first : undefined;
  } catch {
    return undefined;
  }
}

function migrateLegacyFigmaWindow(win: AppWindow): AppWindow {
  if (win.type !== "figma") return win;
  if (firstSelectedFigmaScreenId(win.cfg) === undefined) return win;
  return {
    ...win,
    type: "figmaView",
    cfg: {
      ...win.cfg,
    },
  };
}

export function workspaceWindowIdentity(win: AppWindow): string | undefined {
  // Each Coding Workbench window owns one server slot: two windows only collide on the same slot.
  if (win.type === "coding") return `singleton:coding:${String(codingWindowSlot(win))}`;
  if (WIN_TYPES[win.type].singleton === true) return `singleton:${win.type}`;
  let identity: unknown;
  if (win.type === "chat") identity = win.cfg["chatId"];
  else if (win.type === "qiRun") identity = win.cfg["runId"];
  return typeof identity === "string" && identity.length > 0
    ? `${win.type}:${identity}`
    : undefined;
}

// An open window outranks a parked one of the same identity (a parked Chat whose Chat is open again
// has nothing left to bring back); otherwise the topmost wins.
function outranks(win: AppWindow, current: AppWindow): boolean {
  const winParked = win.parked === true;
  if (winParked !== (current.parked === true)) return !winParked;
  return win.z > current.z;
}

function keepTopmostWindowByIdentity(
  wins: AppWindow[],
  identityFor: (win: AppWindow) => string | undefined,
): AppWindow[] {
  const keepers = new Map<string, AppWindow>();
  for (const win of wins) {
    const identity = identityFor(win);
    if (identity === undefined) continue;
    const current = keepers.get(identity);
    if (current === undefined || outranks(win, current)) keepers.set(identity, win);
  }
  return wins.filter((win) => {
    const identity = identityFor(win);
    return identity === undefined || keepers.get(identity) === win;
  });
}

export function enforceWorkspaceWindowInvariants(wins: AppWindow[]): AppWindow[] {
  const physical = keepTopmostWindowByIdentity(wins, (win) => win.id);
  const filtered = keepTopmostWindowByIdentity(physical, workspaceWindowIdentity);
  if (filtered.length === wins.length && wins.length <= MAX_WORKSPACE_WINDOWS) return wins;
  return filtered.slice(0, MAX_WORKSPACE_WINDOWS);
}

interface SanitizedWorkspaceWindows {
  readonly wins: AppWindow[];
  readonly aliases: ReadonlyMap<string, string>;
}

function survivingWindow(
  removed: AppWindow,
  retained: readonly AppWindow[],
): AppWindow | undefined {
  const physical = retained.find((candidate) => candidate.id === removed.id);
  if (physical !== undefined) return physical;
  const identity = workspaceWindowIdentity(removed);
  return identity === undefined
    ? undefined
    : retained.find((candidate) => workspaceWindowIdentity(candidate) === identity);
}

function recordWindowAlias(aliases: Map<string, string>, removedId: string, keptId: string): void {
  if (removedId === keptId) return;
  for (const [alias, target] of aliases) {
    if (target === removedId) aliases.set(alias, keptId);
  }
  aliases.set(removedId, keptId);
}

function collectPersistedWindows(
  wins: readonly unknown[],
  onScanLimitReached?: (() => void) | undefined,
): SanitizedWorkspaceWindows {
  let retained: AppWindow[] = [];
  const aliases = new Map<string, string>();
  let scanned = 0;
  for (const win of wins) {
    if (scanned >= MAX_PERSISTED_WINDOW_SCAN) {
      onScanLimitReached?.();
      break;
    }
    scanned += 1;
    const next = sanitizeWindow(win);
    if (next === null) continue;
    const candidates = [...retained, migrateLegacyFigmaWindow(next)];
    const filtered = enforceWorkspaceWindowInvariants(candidates);
    for (const removed of candidates) {
      if (filtered.includes(removed)) continue;
      const survivor = survivingWindow(removed, filtered);
      if (survivor !== undefined) recordWindowAlias(aliases, removed.id, survivor.id);
    }
    retained = filtered;
    // Count the identities that can actually survive, not hostile/legacy duplicates. This keeps
    // scanning until the bounded snapshot contains MAX_WORKSPACE_WINDOWS distinct windows.
    if (retained.length >= MAX_WORKSPACE_WINDOWS) break;
  }
  return { wins: retained, aliases };
}

// Only windows the interface offers (#4846): the restore and clipboard paths.
export function sanitizePersistedWindows(wins: readonly unknown[]): AppWindow[] {
  return collectPersistedWindows(wins).wins.filter((win) => isWindowTypeOffered(win.type));
}

export function parsePersistedWindows(raw: string | null): AppWindow[] | null {
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length === 0) return null;
    const wins = sanitizePersistedWindows(parsed);
    return wins.length > 0 ? wins : null;
  } catch {
    return null;
  }
}

function remapWindowId(windowId: string, aliases: ReadonlyMap<string, string>): string {
  return aliases.get(windowId) ?? windowId;
}

function connectionEndpointKey(a: string, b: string): string {
  return a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`;
}

function collapsedConnectionKey(connection: Connection): string {
  return JSON.stringify([
    connectionEndpointKey(connection.a, connection.b),
    connection.boundChatWindowId ?? null,
    connection.boundScopeElided === true,
    connection.boundScopeFingerprint ?? null,
    connection.boundConnectorKind ?? null,
    connection.boundConnectorId ?? null,
  ]);
}

function remappedBoundChatWindowId(
  conn: Readonly<Record<string, unknown>>,
  aliases: ReadonlyMap<string, string>,
  windowIds: ReadonlySet<string>,
): string | undefined {
  if (typeof conn.boundChatWindowId !== "string" || conn.boundChatWindowId.length === 0) {
    return undefined;
  }
  const remapped = remapWindowId(conn.boundChatWindowId, aliases);
  return windowIds.has(remapped) ? remapped : undefined;
}

interface SanitizedConnection {
  readonly connection: Connection;
  readonly endpointRemapped: boolean;
}

interface SanitizedConnectionEndpoints {
  readonly a: string;
  readonly b: string;
  readonly remapped: boolean;
}

function sanitizedConnectionEndpoints(
  conn: Readonly<Record<string, unknown>>,
  aliases: ReadonlyMap<string, string>,
  windowIds: ReadonlySet<string>,
): SanitizedConnectionEndpoints | null {
  if (typeof conn.a !== "string" || typeof conn.b !== "string") return null;
  const a = remapWindowId(conn.a, aliases);
  const b = remapWindowId(conn.b, aliases);
  return windowIds.has(a) && windowIds.has(b)
    ? { a, b, remapped: a !== conn.a || b !== conn.b }
    : null;
}

function hasElidedScopeSnapshot(conn: Readonly<Record<string, unknown>>): boolean {
  return (
    conn.boundScopeElided === true ||
    isConnectedScopeFingerprint(conn.boundScopeFingerprint) ||
    typeof conn.boundRoot === "string" ||
    typeof conn.boundScopeKind === "string" ||
    typeof conn.boundRelativePath === "string"
  );
}

function sanitizedBoundConnector(
  conn: Readonly<Record<string, unknown>>,
): Pick<Connection, "boundConnectorKind" | "boundConnectorId"> | undefined {
  const kind = conn.boundConnectorKind;
  if (!isLocalKnowledgeConnectorKind(kind)) return undefined;
  if (typeof conn.boundConnectorId !== "string" || conn.boundConnectorId.length === 0) {
    return undefined;
  }
  return { boundConnectorKind: kind, boundConnectorId: conn.boundConnectorId };
}

// #3506 review — the Git↔Chat bind's server-side relationship id must survive a reload. Without
// it, `removeConn` cannot unbind the remote relationship (it falls through to "no unbind work"),
// and the operator's disconnect click leaks the relationship. The two ref fields are the pair
// snapshot the relationship was minted from, so the whole triplet is either kept or dropped.
function sanitizedBoundGitChange(
  conn: Readonly<Record<string, unknown>>,
): Pick<
  Connection,
  "boundGitChangeBaseRef" | "boundGitChangeHeadRef" | "boundGitChangeRelationshipId"
> {
  const baseRef = conn.boundGitChangeBaseRef;
  const headRef = conn.boundGitChangeHeadRef;
  const relationshipId = conn.boundGitChangeRelationshipId;
  return {
    ...(typeof baseRef === "string" && baseRef.length > 0
      ? { boundGitChangeBaseRef: baseRef }
      : {}),
    ...(typeof headRef === "string" && headRef.length > 0
      ? { boundGitChangeHeadRef: headRef }
      : {}),
    ...(typeof relationshipId === "string" && relationshipId.length > 0
      ? { boundGitChangeRelationshipId: relationshipId }
      : {}),
  };
}

function sanitizeConnection(
  conn: unknown,
  aliases: ReadonlyMap<string, string>,
  windowIds: ReadonlySet<string>,
): SanitizedConnection | null {
  if (!isRecord(conn) || typeof conn.id !== "string") return null;
  const endpoints = sanitizedConnectionEndpoints(conn, aliases, windowIds);
  if (endpoints === null) return null;
  const boundChatWindowId = remappedBoundChatWindowId(conn, aliases, windowIds);
  const boundConnector = sanitizedBoundConnector(conn);
  const boundGitChange = sanitizedBoundGitChange(conn);
  return {
    endpointRemapped: endpoints.remapped,
    connection: {
      id: conn.id,
      a: endpoints.a,
      b: endpoints.b,
      ...(boundChatWindowId === undefined ? {} : { boundChatWindowId }),
      ...(hasElidedScopeSnapshot(conn) ? { boundScopeElided: true } : {}),
      ...(isConnectedScopeFingerprint(conn.boundScopeFingerprint)
        ? { boundScopeFingerprint: conn.boundScopeFingerprint }
        : {}),
      ...boundConnector,
      ...boundGitChange,
    },
  };
}

function sanitizeConnections(
  conns: readonly unknown[],
  wins: readonly AppWindow[],
  aliases: ReadonlyMap<string, string>,
  onScanLimitReached?: (() => void) | undefined,
): Connection[] {
  const windowIds = new Set(wins.map((win) => win.id));
  const connectionIds = new Set<string>();
  const connectionKeys = new Set<string>();
  const collapsedConnectionKeys = new Set<string>();
  const out: Connection[] = [];
  let scanned = 0;
  for (const conn of conns) {
    if (scanned >= MAX_PERSISTED_CONNECTION_SCAN) {
      onScanLimitReached?.();
      break;
    }
    scanned += 1;
    const sanitized = sanitizeConnection(conn, aliases, windowIds);
    if (sanitized === null) continue;
    const connection = sanitized.connection;
    if (connectionIds.has(connection.id)) continue;
    const connectionKey = collapsedConnectionKey(connection);
    if (sanitized.endpointRemapped) collapsedConnectionKeys.add(connectionKey);
    if (connectionKeys.has(connectionKey) && collapsedConnectionKeys.has(connectionKey)) {
      continue;
    }
    out.push(connection);
    connectionIds.add(connection.id);
    connectionKeys.add(connectionKey);
    // Mirror the server's MAX_WORKSPACE_CONNECTIONS bound (see sanitizePersistedWindows).
    if (out.length >= MAX_PERSISTED_CONNECTIONS) break;
  }
  return out;
}

export function sanitizePersistedConnections(
  conns: readonly unknown[],
  wins: readonly AppWindow[],
  onScanLimitReached?: (() => void) | undefined,
): Connection[] {
  return sanitizeConnections(conns, wins, new Map(), onScanLimitReached);
}

export interface PersistedWorkspaceSanitizerOptions {
  readonly onWindowScanLimitReached?: (() => void) | undefined;
  readonly onConnectionScanLimitReached?: (() => void) | undefined;
}

export function sanitizePersistedWorkspace(
  wins: readonly unknown[],
  conns: readonly unknown[],
  options: PersistedWorkspaceSanitizerOptions = {},
): { readonly wins: AppWindow[]; readonly conns: Connection[] } {
  const sanitized = collectPersistedWindows(wins, options.onWindowScanLimitReached);
  return {
    wins: sanitized.wins,
    conns: sanitizeConnections(
      conns,
      sanitized.wins,
      sanitized.aliases,
      options.onConnectionScanLimitReached,
    ),
  };
}

export interface WorkspaceLayout {
  readonly wins: AppWindow[];
  readonly conns: Connection[];
}

export const NO_HIDDEN_WINDOWS: WorkspaceLayout = { wins: [], conns: [] };

/**
 * Splits a layout into what the interface shows and what it only keeps: a window of a type it does
 * not offer (#4846), and every link to one, stay stored until the type is offered again (#4887).
 */
export function splitHiddenWindows(layout: WorkspaceLayout): {
  readonly shown: WorkspaceLayout;
  readonly hidden: WorkspaceLayout;
} {
  const hiddenWins = layout.wins.filter((win) => !isWindowTypeOffered(win.type));
  if (hiddenWins.length === 0) return { shown: layout, hidden: NO_HIDDEN_WINDOWS };
  const ids = new Set(hiddenWins.map((win) => win.id));
  const linked = (conn: Connection): boolean => ids.has(conn.a) || ids.has(conn.b);
  return {
    shown: {
      wins: layout.wins.filter((win) => !ids.has(win.id)),
      conns: layout.conns.filter((conn) => !linked(conn)),
    },
    hidden: { wins: hiddenWins, conns: layout.conns.filter(linked) },
  };
}

/**
 * What is kept after a layout is applied. Nothing in the interface can close a window it does not
 * show, so one that a newer layout leaves out (a browser or server that never had it) is kept.
 */
export function keepHiddenWindows(
  held: WorkspaceLayout,
  incoming: WorkspaceLayout,
): WorkspaceLayout {
  const winIds = new Set(incoming.wins.map((win) => win.id));
  const connIds = new Set(incoming.conns.map((conn) => conn.id));
  return {
    wins: [...incoming.wins, ...held.wins.filter((win) => !winIds.has(win.id))],
    conns: [...incoming.conns, ...held.conns.filter((conn) => !connIds.has(conn.id))],
  };
}

/** The layout a save writes: the shown one, then what is only kept. */
export function withHiddenWindows(
  shown: WorkspaceLayout,
  hidden: WorkspaceLayout,
): WorkspaceLayout {
  if (hidden.wins.length === 0) return shown;
  return { wins: [...shown.wins, ...hidden.wins], conns: [...shown.conns, ...hidden.conns] };
}

export function parsePersistedConnections(
  raw: string | null,
  wins: readonly AppWindow[],
): Connection[] {
  if (raw === null) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return sanitizePersistedConnections(parsed, wins);
  } catch {
    return [];
  }
}
