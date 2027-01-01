// ADR-0013 — chats CRUD scoped to a project. Parameterized SQL only.

import type { DatabaseSync } from "node:sqlite";
import { isAbsolute } from "node:path";
import {
  SELECTED_SCOPE_KINDS,
  isValidScopePath,
  type SelectedScopeKind,
} from "@oscharko-dev/keiko-contracts/connected-context";
import {
  chatConnectedScopeIdentity,
  CHAT_GIT_CHANGE_DESCRIPTION_STATUSES,
  DEFAULT_GROUNDING_LIMITS,
  GROUNDING_LIMIT_CEILINGS,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import {
  isCodeTaskGitCommitSha,
  isCodeTaskSha256Digest,
} from "@oscharko-dev/keiko-contracts/runtime/code-task-acceptance";
import { isSafeGitRefName } from "@oscharko-dev/keiko-contracts/runtime/git-repository";
import { redact } from "@oscharko-dev/keiko-security";
import { pathIsDenied } from "../files-deny.js";
import type {
  Chat,
  ChatHistoryPage,
  ChatConnectedScope,
  ChatGitChangeDescriptionStatus,
  ChatGitChangeScope,
  ChatLocalKnowledgeScope,
  CreateChatOptions,
  UpdateChatOptions,
  UpdateChatPatch,
} from "./types.js";
import { invalidRequest, notFound, UiStoreError } from "./errors.js";
import { logChatScopeUpdate } from "../chat-scope-update-log.js";
import { ERASED_CHAT_IDS, eraseChats } from "./chatErasure.js";
import { deriveChatGroundingScopeIdentity } from "./chat-grounding-scope-identity.js";
import {
  decodeJiraChatState,
  jiraChatFields,
  updatedJiraChatState,
  invalidatedJiraChatState,
  assertJiraPodInvalidation,
} from "./chatJiraBinding.js";
import { isGitHubPodId } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import {
  decodeGitHubChatState,
  githubChatFields,
  invalidatedGitHubChatState,
  nextGitHubChatState,
} from "./chatGitHubBinding.js";
import { withImmediateTransaction } from "./transaction.js";

// Issue #3400 (epic #3384) — a chat rarely connects more than one Git comparison at a time; this
// cap is deliberately far below the combined-source cap (`combinedSourceCap`, which does not
// include this list — git-change scopes are not folder/connector "grounding sources").
export const MAX_GIT_CHANGE_SCOPES = 8;
const CHAT_GIT_CHANGE_DESCRIPTION_STATUS_SET: ReadonlySet<ChatGitChangeDescriptionStatus> = new Set(
  CHAT_GIT_CHANGE_DESCRIPTION_STATUSES,
);

const MAX_CONNECTED_SCOPE_PATHS = 50;
const SELECTED_SCOPE_KIND_SET: ReadonlySet<SelectedScopeKind> = new Set(SELECTED_SCOPE_KINDS);

// A chat title is a short human label for a conversation. The only previous bound was the
// 256 KB request-body cap, which is not a title bound at all.
export const MAX_CHAT_TITLE_LEN = 256;
export const MAX_CHAT_LIST_LIMIT = 200;

const MAX_SELECTED_MODEL_LEN = 160;
// A registry id may end in a gateway region qualifier. Keep email domains, URLs and
// repeated qualifiers outside this grammar; the BFF still requires a configured chat id.
const SELECTED_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._/\- ]*(?:@[A-Za-z0-9][A-Za-z0-9-]*)?$/;
const FORBIDDEN_SELECTED_MODEL_TERMS = [
  "apiKey",
  "api_key",
  "baseUrl",
  "base_url",
  "provider",
  "deployment",
  "endpoint",
  "secret",
  "token",
  "credential",
] as const;

interface ChatRow {
  readonly id: string;
  readonly project_path: string;
  readonly title: string;
  readonly selected_model: string;
  readonly branch_label: string | null;
  readonly status: string | null;
  readonly connected_scope_paths: string | null;
  readonly connected_scope_at: number | null;
  readonly local_knowledge_scope_json: string | null;
  readonly git_change_scope_json: string | null;
  readonly jira_state_json: string | null;
  readonly github_pod_state_json: string | null;
  readonly created_at: number;
  readonly updated_at: number;
}

interface DecodedScopePayload {
  readonly kind: SelectedScopeKind;
  readonly relativePaths: readonly string[];
  readonly root?: string;
  // Per-scope connectedAtMs lives inside the multi-source array; absent for legacy single-object
  // and #184 string-array rows, where the column-level connected_scope_at is authoritative.
  readonly connectedAtMs?: number;
}

function isSelectedScopeKind(value: unknown): value is SelectedScopeKind {
  return typeof value === "string" && SELECTED_SCOPE_KIND_SET.has(value as SelectedScopeKind);
}

function hasValidPathCount(kind: SelectedScopeKind, count: number): boolean {
  if (kind === "workspace-root") return count === 0;
  if (kind === "directory") return count === 1;
  return count > 0 && count <= MAX_CONNECTED_SCOPE_PATHS;
}

// Issue #184 — validates scope-path cardinality and path shape against SelectedScope semantics.
// Repository-root scopes intentionally carry an empty path array; directory scopes carry exactly
// one relative path; files scopes carry one or more workspace-relative entries.
function validateScopePathsForKind(
  kind: SelectedScopeKind,
  paths: readonly unknown[],
): readonly string[] | undefined {
  // Defense-in-depth (Copilot PR #254 finding): even though the BFF boundary validates every
  // entry via isValidScopePath before writing, a corrupted or tampered DB row must not be
  // able to re-introduce an absolute or traversal path on read. The same range cap also
  // applies — a corrupted row carrying 10_000 entries collapses to undefined.
  if (!hasValidPathCount(kind, paths.length)) {
    return undefined;
  }
  const items: string[] = [];
  for (const entry of paths) {
    if (typeof entry !== "string" || !isValidScopePath(entry, { mustBeRelative: true })) {
      return undefined;
    }
    items.push(entry);
  }
  return items;
}

function metadataIsSafe(value: string): boolean {
  const redacted = redact(value);
  return typeof redacted !== "string" || redacted === value;
}

function assertMetadataSafe(value: string, label: string): void {
  if (!metadataIsSafe(value)) {
    throw invalidRequest(`${label} must not contain credential-shaped metadata.`);
  }
}

function allMetadataSafe(values: readonly string[]): boolean {
  return values.every(metadataIsSafe);
}

// Epic #532 — the connected_scope_paths column now holds EITHER a single scope object (legacy)
// OR a JSON array of scope objects (multi-source). The Issue #184 legacy form (a bare array of
// path strings) is still tolerated as a single files scope. Disambiguation: an array whose first
// element is an object is the new multi-source list; an array of strings is the #184 legacy form.
// Epic #532 audit (L2) — defense-in-depth on read. The connectedScope root is fully validated at
// the BFF write path (realpath → deny-list → containment). On read from a possibly-tampered DB row
// we re-assert the SHAPE the writer guarantees: an absolute path. A `root` key that is present but
// not a non-empty absolute string is treated as tampering — the whole scope decode collapses to
// undefined (matching the "a malformed entry can never widen the result" invariant) rather than
// silently grounding against an attacker-chosen relative location.
function decodeScopeRoot(raw: unknown): { readonly ok: boolean; readonly root?: string } {
  if (raw === undefined) return { ok: true };
  if (
    typeof raw === "string" &&
    raw.length > 0 &&
    isAbsolute(raw) &&
    !pathIsDenied(raw) &&
    metadataIsSafe(raw)
  ) {
    return { ok: true, root: raw };
  }
  return { ok: false };
}

function decodeSingleScopeObject(raw: Record<string, unknown>): DecodedScopePayload | undefined {
  if (!isSelectedScopeKind(raw.kind) || !Array.isArray(raw.relativePaths)) return undefined;
  const relativePaths = validateScopePathsForKind(raw.kind, raw.relativePaths);
  if (relativePaths === undefined) return undefined;
  if (!allMetadataSafe(relativePaths)) return undefined;
  const decodedRoot = decodeScopeRoot(raw.root);
  if (!decodedRoot.ok) return undefined;
  const root = decodedRoot.root;
  const connectedAtMs =
    Number.isInteger(raw.connectedAtMs) && (raw.connectedAtMs as number) >= 0
      ? (raw.connectedAtMs as number)
      : undefined;
  return {
    kind: raw.kind,
    relativePaths,
    ...(root !== undefined ? { root } : {}),
    ...(connectedAtMs !== undefined ? { connectedAtMs } : {}),
  };
}

function decodeLegacyFilesArray(parsed: readonly unknown[]): DecodedScopePayload | undefined {
  const relativePaths = validateScopePathsForKind("files", parsed);
  if (relativePaths === undefined || !allMetadataSafe(relativePaths)) return undefined;
  return { kind: "files", relativePaths };
}

function decodeScopeObjectArray(
  entries: readonly unknown[],
): readonly DecodedScopePayload[] | undefined {
  if (entries.length > GROUNDING_LIMIT_CEILINGS.maxConnectedSources) return undefined;
  const payloads: DecodedScopePayload[] = [];
  for (const entry of entries) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return undefined;
    const decoded = decodeSingleScopeObject(entry as Record<string, unknown>);
    if (decoded === undefined) return undefined;
    payloads.push(decoded);
  }
  return payloads;
}

function decodeArrayPayload(
  parsed: readonly unknown[],
): readonly DecodedScopePayload[] | undefined {
  if (parsed.length === 0) return undefined;
  if (parsed.every((entry) => typeof entry === "string")) {
    const legacy = decodeLegacyFilesArray(parsed);
    return legacy === undefined ? undefined : [legacy];
  }
  return decodeScopeObjectArray(parsed);
}

// Decodes the column payload into an ORDERED list of scope payloads. A single object yields a
// 1-element list; an array of objects yields one entry per element. The #184 legacy string-array
// form yields a single files scope. A tampered row can never widen the result: any malformed
// entry collapses the whole decode to undefined. Returns undefined when nothing valid was found.
function decodeConnectedScopePayloads(parsed: unknown): readonly DecodedScopePayload[] | undefined {
  if (Array.isArray(parsed)) return decodeArrayPayload(parsed);
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const single = decodeSingleScopeObject(parsed as Record<string, unknown>);
  return single === undefined ? undefined : [single];
}

function distinctConnectedScopes(
  scopes: readonly ChatConnectedScope[],
): readonly ChatConnectedScope[] {
  const result: ChatConnectedScope[] = [];
  const indices = new Map<string, number>();
  for (const scope of scopes) {
    const identity = chatConnectedScopeIdentity(scope);
    const existing = identity === null ? undefined : indices.get(identity);
    if (existing !== undefined) result[existing] = scope;
    else {
      if (identity !== null) indices.set(identity, result.length);
      result.push(scope);
    }
  }
  return result;
}

function decodeConnectedScopes(
  paths: string | null,
  connectedAt: number | null,
): readonly ChatConnectedScope[] | undefined {
  if (paths === null || connectedAt === null) return undefined;
  if (!Number.isInteger(connectedAt) || connectedAt < 0) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(paths);
  } catch {
    return undefined;
  }
  const payloads = decodeConnectedScopePayloads(parsed);
  if (payloads === undefined) return undefined;
  return distinctConnectedScopes(
    payloads.map((payload) => ({
      kind: payload.kind,
      relativePaths: payload.relativePaths,
      // The newest connectedAtMs lives in the column; per-scope connectedAtMs is carried inside the
      // array (decoded below). Legacy single-object/string-array rows have no per-scope value, so the
      // column timestamp is the authoritative one for every entry in that 1-element list.
      connectedAtMs: payload.connectedAtMs ?? connectedAt,
      ...(payload.root !== undefined ? { root: payload.root } : {}),
    })),
  );
}

function decodeLocalKnowledgeScopeObject(raw: unknown): ChatLocalKnowledgeScope | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const scope = raw as Record<string, unknown>;
  const connectedAtMs = decodeNonNegativeInteger(scope.connectedAtMs);
  if (connectedAtMs === undefined) return undefined;
  return decodeLocalKnowledgeScopePayload(scope, connectedAtMs);
}

// Epic #189 — the local_knowledge_scope_json column now holds EITHER a single scope object (legacy)
// OR a JSON array of scope objects (multi-source). Mirrors decodeConnectedScopes: a single object
// yields a 1-element list; an array yields one entry per element. A tampered row can never widen
// the result — any malformed entry collapses the whole decode to undefined. Returns undefined when
// nothing valid was found (column null, parse error, or any invalid entry).
function decodeLocalKnowledgeScopes(
  raw: string | null,
): readonly ChatLocalKnowledgeScope[] | undefined {
  if (raw === null) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (Array.isArray(parsed)) return decodeLocalKnowledgeScopeArray(parsed);
  const single = decodeLocalKnowledgeScopeObject(parsed);
  return single === undefined ? undefined : [single];
}

function decodeLocalKnowledgeScopeArray(
  entries: readonly unknown[],
): readonly ChatLocalKnowledgeScope[] | undefined {
  if (entries.length === 0 || entries.length > GROUNDING_LIMIT_CEILINGS.maxLocalKnowledgeSources) {
    return undefined;
  }
  const scopes: ChatLocalKnowledgeScope[] = [];
  for (const entry of entries) {
    const decoded = decodeLocalKnowledgeScopeObject(entry);
    if (decoded === undefined) return undefined;
    scopes.push(decoded);
  }
  return scopes;
}

function decodeNonNegativeInteger(value: unknown): number | undefined {
  return Number.isInteger(value) && (value as number) >= 0 ? (value as number) : undefined;
}

function decodeLocalKnowledgeScopePayload(
  scope: Record<string, unknown>,
  connectedAtMs: number,
): ChatLocalKnowledgeScope | undefined {
  if (
    scope.kind === "capsule" &&
    typeof scope.capsuleId === "string" &&
    scope.capsuleId.trim().length > 0
  ) {
    return {
      kind: "capsule",
      capsuleId: scope.capsuleId.trim() as Extract<
        ChatLocalKnowledgeScope,
        { readonly kind: "capsule" }
      >["capsuleId"],
      connectedAtMs,
    };
  }
  if (
    scope.kind === "capsule-set" &&
    typeof scope.capsuleSetId === "string" &&
    scope.capsuleSetId.trim().length > 0
  ) {
    return {
      kind: "capsule-set",
      capsuleSetId: scope.capsuleSetId.trim() as Extract<
        ChatLocalKnowledgeScope,
        { readonly kind: "capsule-set" }
      >["capsuleSetId"],
      connectedAtMs,
    };
  }
  return undefined;
}

// Issue #3400 (epic #3384) — the git_change_scope_json column holds a JSON array of server-issued
// Git-change scope entries (contract correction 2). Unlike connected/local-knowledge scopes there
// is no legacy single-object form: this scope kind was never overloaded onto an earlier shape, so
// only the array form is ever decoded. A tampered or malformed entry collapses the WHOLE decode to
// undefined, matching the sibling decoders' "never widen on read" invariant.
function isBoundedNonEmptyString(value: unknown, maxLength: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maxLength;
}

function decodePullRequestNumber(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  return Number.isInteger(value) && (value as number) >= 1 && (value as number) <= 1_000_000_000
    ? (value as number)
    : undefined;
}

function decodeGitChangeCount(value: unknown): number | undefined {
  return Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 1_000_000
    ? (value as number)
    : undefined;
}

function isChatGitChangeDescriptionStatus(value: unknown): value is ChatGitChangeDescriptionStatus {
  return (
    typeof value === "string" &&
    CHAT_GIT_CHANGE_DESCRIPTION_STATUS_SET.has(value as ChatGitChangeDescriptionStatus)
  );
}

interface DecodedGitChangeCounts {
  readonly connectedAtMs: number;
  readonly fileCount: number;
  readonly totalFiles: number;
  readonly omittedFiles: number;
  readonly truncatedFiles: number;
}

function decodeGitChangeScopeCounts(
  scope: Record<string, unknown>,
): DecodedGitChangeCounts | undefined {
  const connectedAtMs = decodeNonNegativeInteger(scope.connectedAtMs);
  const fileCount = decodeGitChangeCount(scope.fileCount);
  const totalFiles = decodeGitChangeCount(scope.totalFiles);
  const omittedFiles = decodeGitChangeCount(scope.omittedFiles);
  const truncatedFiles = decodeGitChangeCount(scope.truncatedFiles);
  if (
    connectedAtMs === undefined ||
    fileCount === undefined ||
    totalFiles === undefined ||
    omittedFiles === undefined ||
    truncatedFiles === undefined
  ) {
    return undefined;
  }
  return { connectedAtMs, fileCount, totalFiles, omittedFiles, truncatedFiles };
}

interface GitChangeIdentityFields {
  readonly relationshipId: string;
  readonly remoteDigest: string;
  readonly comparisonLabel: string;
  readonly baseRef: string;
  readonly headRef: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly mergeBaseSha: string;
  readonly snapshotDigest: string;
  readonly descriptionStatus: ChatGitChangeDescriptionStatus;
}

function hasValidGitChangeRefFields(scope: Record<string, unknown>): boolean {
  return (
    isBoundedNonEmptyString(scope.comparisonLabel, 240) &&
    isBoundedNonEmptyString(scope.baseRef, 512) &&
    isBoundedNonEmptyString(scope.headRef, 512) &&
    isSafeGitRefName(scope.baseRef) &&
    isSafeGitRefName(scope.headRef)
  );
}

function hasValidGitChangeDigestFields(scope: Record<string, unknown>): boolean {
  return (
    isBoundedNonEmptyString(scope.relationshipId, 256) &&
    isCodeTaskSha256Digest(scope.remoteDigest) &&
    isCodeTaskGitCommitSha(scope.baseSha) &&
    isCodeTaskGitCommitSha(scope.headSha) &&
    isCodeTaskGitCommitSha(scope.mergeBaseSha) &&
    isCodeTaskSha256Digest(scope.snapshotDigest) &&
    isChatGitChangeDescriptionStatus(scope.descriptionStatus)
  );
}

// Every field is an independent, flat shape guard against a hostile or corrupted row; a single
// failure collapses the whole decode (never a partially-trusted scope). A genuine type predicate
// (not a plain boolean) so the caller narrows `scope` instead of re-casting each field below.
function hasValidGitChangeIdentityFields(
  scope: Record<string, unknown>,
): scope is Record<string, unknown> & GitChangeIdentityFields {
  return hasValidGitChangeRefFields(scope) && hasValidGitChangeDigestFields(scope);
}

export function parseChatGitChangeScope(raw: unknown): ChatGitChangeScope | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const scope = raw as Record<string, unknown>;
  if (scope.kind !== "git-change" || !hasValidGitChangeIdentityFields(scope)) return undefined;
  const counts = decodeGitChangeScopeCounts(scope);
  if (counts === undefined) return undefined;
  const optional = decodeGitChangeOptionalFields(scope);
  if (optional === undefined) return undefined;
  return {
    kind: "git-change",
    relationshipId: scope.relationshipId,
    remoteDigest: scope.remoteDigest,
    comparisonLabel: scope.comparisonLabel,
    baseRef: scope.baseRef,
    headRef: scope.headRef,
    baseSha: scope.baseSha,
    headSha: scope.headSha,
    mergeBaseSha: scope.mergeBaseSha,
    snapshotDigest: scope.snapshotDigest,
    ...optional,
    ...counts,
    descriptionStatus: scope.descriptionStatus,
  };
}

function decodeGitChangeOptionalFields(
  scope: Record<string, unknown>,
): Pick<ChatGitChangeScope, "pullRequestNumber" | "descriptionProposalId"> | undefined {
  const pullRequestNumber = decodePullRequestNumber(scope.pullRequestNumber);
  if (scope.pullRequestNumber !== undefined && pullRequestNumber === undefined) return undefined;
  const proposalId = scope.descriptionProposalId;
  if (proposalId !== undefined && !isBoundedNonEmptyString(proposalId, 128)) return undefined;
  return {
    ...(pullRequestNumber === undefined ? {} : { pullRequestNumber }),
    ...(proposalId === undefined ? {} : { descriptionProposalId: proposalId }),
  };
}

function decodeGitChangeScopes(raw: string | null): readonly ChatGitChangeScope[] | undefined {
  if (raw === null) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > MAX_GIT_CHANGE_SCOPES) {
    return undefined;
  }
  const scopes: ChatGitChangeScope[] = [];
  for (const entry of parsed) {
    const decoded = parseChatGitChangeScope(entry);
    if (decoded === undefined) return undefined;
    scopes.push(decoded);
  }
  return scopes;
}

function rowToChat(row: ChatRow): Chat {
  const status = row.status === null ? undefined : (row.status as "open" | "closed");
  const connectedScopes = decodeConnectedScopes(row.connected_scope_paths, row.connected_scope_at);
  const localKnowledgeScopes = decodeLocalKnowledgeScopes(row.local_knowledge_scope_json);
  const gitChangeScopes = decodeGitChangeScopes(row.git_change_scope_json);
  const chat: Chat = {
    ...jiraChatFields(decodeJiraChatState(row.jira_state_json)),
    ...githubChatFields(decodeGitHubChatState(row.github_pod_state_json)),
    id: row.id,
    projectPath: row.project_path,
    title: row.title,
    selectedModel: row.selected_model,
    branchLabel: row.branch_label ?? undefined,
    status,
    // Epic #532 — populate BOTH the canonical list and the back-compat single field
    // (= list[0]). Absent binding → both undefined.
    ...(connectedScopes !== undefined && connectedScopes.length > 0
      ? { connectedScopes, connectedScope: connectedScopes[0] }
      : { connectedScope: undefined }),
    // Epic #189 — populate BOTH the canonical connector list and the back-compat single field
    // (= list[0]). Absent binding → both undefined.
    ...(localKnowledgeScopes !== undefined && localKnowledgeScopes.length > 0
      ? { localKnowledgeScopes, localKnowledgeScope: localKnowledgeScopes[0] }
      : { localKnowledgeScope: undefined }),
    // Issue #3400 — no legacy single-object field for this scope kind.
    ...(gitChangeScopes !== undefined && gitChangeScopes.length > 0 ? { gitChangeScopes } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  return { ...chat, groundingScopeIdentity: deriveChatGroundingScopeIdentity(chat) };
}

const SELECT_COLUMNS =
  "id, project_path, title, selected_model, branch_label, status, " +
  "connected_scope_paths, connected_scope_at, local_knowledge_scope_json, " +
  "git_change_scope_json, jira_state_json, github_pod_state_json, created_at, updated_at";

const NOT_ERASED = `chats.id NOT IN ${ERASED_CHAT_IDS}`;
const ORDINARY_CHAT = `${NOT_ERASED} AND NOT EXISTS (SELECT 1 FROM coding_history_tasks WHERE chat_id = chats.id)`;
const SQL_LIST = `SELECT ${SELECT_COLUMNS} FROM chats WHERE project_path = ? AND ${ORDINARY_CHAT} ORDER BY created_at ASC`;
// 0.3.0 release audit — the LIMITED page decides which conversations the product can show and
// which one a session resumes: every production reader passes a limit (Chat History, the chat
// sidebar, and the create/send envelope). Reusing SQL_LIST's `created_at ASC` here returned the
// OLDEST page, so past the limit a conversation the user had just created was absent from the
// list and bootstrap resumed an ancient chat instead. The window is therefore ordered by
// recency. `rowid` is the insertion sequence and breaks an equal-`updated_at` tie (two chats
// created within the same millisecond) deterministically, newest first — a UUID primary key
// would order the tie at random.
const SQL_LIST_LIMITED =
  `SELECT ${SELECT_COLUMNS} FROM chats WHERE project_path = ? AND ${ORDINARY_CHAT} ` +
  "ORDER BY updated_at DESC, rowid DESC LIMIT ?";
// SQLite's project index ends in rowid. A strict seek survives boundary deletion and edits
// to unread rows, including a change to updated_at. The client sorts the full history by recency.
const SQL_HISTORY_COLUMNS = `SELECT rowid AS position, ${SELECT_COLUMNS} FROM chats `;
const SQL_HISTORY = `${SQL_HISTORY_COLUMNS}WHERE project_path = ? AND ${ORDINARY_CHAT} `;
// Keep the reverse rowid seek for cross-folder pages. A project-index lookup per visible
// folder would sort the full history into a temporary tree before applying the page limit.
const SQL_HISTORY_ALL = `${SQL_HISTORY_COLUMNS}NOT INDEXED WHERE ${ORDINARY_CHAT} `;
const SQL_HISTORY_ORDER = "ORDER BY rowid DESC LIMIT ?";
// Epic #177 audit: grounded-ask and chat PATCH paths used a project-scan + chat-scan helper that
// fired O(projects × chats) row fetches per request. The chat id is unique across projects (the
// schema enforces it via the chats.id primary key), so a single-row lookup is correct and bounded.
const SQL_FIND_BY_ID = `SELECT ${SELECT_COLUMNS} FROM chats WHERE id = ? AND ${NOT_ERASED} LIMIT 1`;
const SQL_INSERT = `
INSERT INTO chats (id, project_path, title, selected_model, branch_label, status,
  connected_scope_paths, connected_scope_at, local_knowledge_scope_json, git_change_scope_json,
  created_at, updated_at)
VALUES (?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, ?, ?)
RETURNING ${SELECT_COLUMNS}
`;
// Issue #184 — the trailing CASE WHEN ? = 1 ... ELSE col END pattern lets the caller signal three
// states without polluting the existing four COALESCE columns: apply_scope = 0 → leave both
// scope columns untouched (patch.connectedScope === undefined); apply_scope = 1 → write the two
// scope parameters verbatim (writing NULL into both clears the binding when patch.connectedScope
// === null; writing JSON+ms sets it). The statement contains TWO separate `CASE WHEN ? = 1`
// guards (one per column) so the same apply_scope value is passed twice. The local-knowledge and
// (Issue #3400) git-change scopes use the same 3-state encoding against a single JSON column.
// Parameter order: title, model, branch, status, updated_at, apply_scope, scope_paths,
// apply_scope, scope_at, apply_local_scope, local_scope_json, apply_git_change_scope,
// git_change_scope_json, apply_jira_state, jira_state_json, apply_github_state, github_pod_state_json, id.
const SQL_UPDATE = `
UPDATE chats SET
  title = COALESCE(?, title),
  selected_model = COALESCE(?, selected_model),
  branch_label = COALESCE(?, branch_label),
  status = COALESCE(?, status),
  updated_at = ?,
  connected_scope_paths = CASE WHEN ? = 1 THEN ? ELSE connected_scope_paths END,
  connected_scope_at    = CASE WHEN ? = 1 THEN ? ELSE connected_scope_at END,
  local_knowledge_scope_json = CASE WHEN ? = 1 THEN ? ELSE local_knowledge_scope_json END,
  git_change_scope_json = CASE WHEN ? = 1 THEN ? ELSE git_change_scope_json END,
  jira_state_json = CASE WHEN ? = 1 THEN ? ELSE jira_state_json END,
  github_pod_state_json = CASE WHEN ? = 1 THEN ? ELSE github_pod_state_json END
WHERE id = ?
RETURNING ${SELECT_COLUMNS}
`;
const SQL_DELETE = "DELETE FROM chats WHERE id = ?";
const SQL_PROJECT_EXISTS = "SELECT 1 FROM projects WHERE path = ?";
const SQL_TOUCH = "UPDATE chats SET updated_at = ? WHERE id = ?";

// 0.3.0 release audit — the emptiness guard lived inline in insertChat, so PATCH /api/chats
// could persist `""` (the update statement's `title = COALESCE(?, title)` treats an empty string
// as a value) and neither path bounded the length. The column is owned here, so the guard is
// enforced here for every writer instead of being mirrored per route.
function validateChatTitle(value: string): void {
  if (value.length === 0) throw invalidRequest("Title is required.");
  if (value.length > MAX_CHAT_TITLE_LEN) {
    throw invalidRequest(`Title must be at most ${String(MAX_CHAT_TITLE_LEN)} characters.`);
  }
}

function validateSelectedModel(value: string): void {
  if (value.length === 0) throw invalidRequest("selectedModel is required.");
  if (value.length > MAX_SELECTED_MODEL_LEN || !SELECTED_MODEL_RE.test(value)) {
    throw invalidRequest("selectedModel must be a registry id.");
  }
  const lower = value.toLowerCase();
  if (
    value.includes("://") ||
    value.trim().startsWith("{") ||
    FORBIDDEN_SELECTED_MODEL_TERMS.some((term) => lower.includes(term.toLowerCase()))
  ) {
    throw invalidRequest("selectedModel must be a registry id.");
  }
}

export function listChats(db: DatabaseSync, projectPath: string): readonly Chat[] {
  return (db.prepare(SQL_LIST).all(projectPath) as unknown as ChatRow[]).map(rowToChat);
}

export function listChatsLimited(
  db: DatabaseSync,
  projectPath: string,
  limit: number,
): readonly Chat[] {
  if (!Number.isInteger(limit) || limit <= 0) {
    throw invalidRequest("limit must be a positive integer.");
  }
  return (db.prepare(SQL_LIST_LIMITED).all(projectPath, limit) as unknown as ChatRow[]).map(
    rowToChat,
  );
}

function historyScope(
  projectPath: string | undefined,
  visibleProjects?: readonly string[],
): {
  readonly history: string;
  readonly project: readonly string[];
} {
  if (visibleProjects !== undefined && projectPath === undefined) {
    return {
      history: SQL_HISTORY_ALL + "AND project_path IN (SELECT value FROM json_each(?)) ",
      project: [JSON.stringify(visibleProjects)],
    };
  }
  return projectPath === undefined
    ? { history: SQL_HISTORY_ALL, project: [] }
    : { history: SQL_HISTORY, project: [projectPath] };
}

function validateHistoryPage(limit: number, cursor: number | undefined): void {
  if (!Number.isSafeInteger(limit) || limit <= 0 || limit > MAX_CHAT_LIST_LIMIT)
    throw invalidRequest("History requires a bounded positive page size.");
  if (cursor !== undefined && (!Number.isSafeInteger(cursor) || cursor <= 0))
    throw invalidRequest("History requires a positive cursor.");
}

export function listChatHistory(
  db: DatabaseSync,
  projectPath: string | undefined,
  limit: number,
  cursor?: number,
  visibleProjects?: readonly string[],
): ChatHistoryPage & { readonly withheldChatCount?: number } {
  validateHistoryPage(limit, cursor);
  const { history, project } = historyScope(projectPath, visibleProjects);
  const rows = (cursor === undefined
    ? db.prepare(history + SQL_HISTORY_ORDER).all(...project, limit + 1)
    : db
        .prepare(history + "AND rowid < ? " + SQL_HISTORY_ORDER)
        .all(...project, cursor, limit + 1)) as unknown as (ChatRow & { position: number })[];
  const page = rows.slice(0, limit);
  const chats = page.map(rowToChat);
  const last = page.at(-1);
  const next = last !== undefined && rows.length > limit ? last.position : undefined;
  const result = next === undefined ? { chats } : { chats, nextCursor: String(next) };
  if (visibleProjects === undefined || projectPath !== undefined) return result;
  const total = consumedHistoryCount(db, cursor, next);
  return { ...result, withheldChatCount: total - chats.length };
}

// Count ordinary rows skipped in the consumed range, without loading hidden chat content.
function consumedHistoryCount(
  db: DatabaseSync,
  cursor: number | undefined,
  next: number | undefined,
): number {
  const range = cursor === undefined ? "" : "AND rowid < ? ";
  const count = db
    .prepare(`SELECT count(*) AS total FROM chats WHERE ${ORDINARY_CHAT} AND rowid >= ? ${range}`)
    .get(next ?? 0, ...(cursor === undefined ? [] : [cursor]));
  return Number(count?.total);
}

export function findChatById(db: DatabaseSync, id: string): Chat | undefined {
  const row = db.prepare(SQL_FIND_BY_ID).get(id) as unknown as ChatRow | undefined;
  return row === undefined ? undefined : rowToChat(row);
}

export function insertChat(
  db: DatabaseSync,
  args: {
    readonly id: string;
    readonly projectPath: string;
    readonly title: string;
    readonly selectedModel: string;
    readonly opts: CreateChatOptions | undefined;
    readonly now: number;
  },
): Chat {
  validateChatTitle(args.title);
  validateSelectedModel(args.selectedModel);
  const projectExists = db.prepare(SQL_PROJECT_EXISTS).get(args.projectPath) !== undefined;
  if (!projectExists) throw notFound("Project");
  const branch = args.opts?.branchLabel ?? null;
  const row = db
    .prepare(SQL_INSERT)
    .get(
      args.id,
      args.projectPath,
      args.title,
      args.selectedModel,
      branch,
      args.now,
      args.now,
    ) as unknown as ChatRow;
  return rowToChat(row);
}

const VALID_CHAT_STATUSES: ReadonlySet<string> = new Set(["open", "closed"]);

// Issue #184 — defense-in-depth at the store boundary. The BFF handler is the AUTHORITATIVE
// gate (path validation via isValidScopePath, range guard, finite-integer guard); these checks
// are a runtime safety net for in-process callers that bypass HTTP, and for the cast from
// `unknown`. They must never weaken the BFF rules: the criteria here are strict-subset.

function validateConnectedScopeShape(scope: ChatConnectedScope): void {
  if (!isSelectedScopeKind(scope.kind)) {
    throw invalidRequest("connectedScope.kind must be a recognized scope kind.");
  }
  if (!Array.isArray(scope.relativePaths)) {
    throw invalidRequest("connectedScope.relativePaths must be an array.");
  }
  const relativePaths = validateScopePathsForKind(scope.kind, scope.relativePaths);
  if (relativePaths === undefined) {
    throw invalidRequest(
      "connectedScope.relativePaths must match connectedScope.kind and contain valid workspace-relative paths.",
    );
  }
  validateConnectedScopeTimestamp(scope);
  validateConnectedScopeMetadata(relativePaths, scope.root);
}

function validateConnectedScopeMetadata(
  relativePaths: readonly string[],
  root: string | undefined,
): void {
  if (root !== undefined && pathIsDenied(root)) {
    throw invalidRequest("connectedScope.root must not reference a deny-listed path.");
  }
  for (const relativePath of relativePaths) {
    assertMetadataSafe(relativePath, "connectedScope.relativePaths");
  }
  if (root !== undefined) {
    assertMetadataSafe(root, "connectedScope.root");
  }
}

function validateConnectedScopeTimestamp(scope: ChatConnectedScope): void {
  if (
    typeof scope.connectedAtMs !== "number" ||
    !Number.isInteger(scope.connectedAtMs) ||
    scope.connectedAtMs < 0
  ) {
    throw invalidRequest("connectedScope.connectedAtMs must be a finite non-negative integer.");
  }
}

function validateLocalKnowledgeScopeShape(scope: ChatLocalKnowledgeScope): void {
  if (
    typeof scope.connectedAtMs !== "number" ||
    !Number.isInteger(scope.connectedAtMs) ||
    scope.connectedAtMs < 0
  ) {
    throw invalidRequest(
      "localKnowledgeScope.connectedAtMs must be a finite non-negative integer.",
    );
  }
  switch (scope.kind) {
    case "capsule":
      if (typeof scope.capsuleId !== "string" || scope.capsuleId.trim().length === 0) {
        throw invalidRequest("localKnowledgeScope.capsuleId must be a non-empty string.");
      }
      return;
    case "capsule-set":
      if (typeof scope.capsuleSetId !== "string" || scope.capsuleSetId.trim().length === 0) {
        throw invalidRequest("localKnowledgeScope.capsuleSetId must be a non-empty string.");
      }
      return;
    default:
      throw invalidRequest("localKnowledgeScope.kind must be capsule or capsule-set.");
  }
}

function validatePatchScope(scope: unknown): void {
  if (scope === undefined || scope === null) return;
  if (typeof scope !== "object" || Array.isArray(scope)) {
    throw invalidRequest("connectedScope must be an object or null.");
  }
  validateConnectedScopeShape(scope as ChatConnectedScope);
}

// Epic #532 — validate the multi-source list. Each entry runs the same defense-in-depth shape
// check as the single field; the list is bounded by maxSources (defaults to
// DEFAULT_GROUNDING_LIMITS.maxConnectedSources — a strict subset of the BFF gate). Callers may
// supply a lower operator-configured cap; the store stays self-defending when no limit is passed.
// undefined/null are pass-through (leave-unchanged / clear-all).
function validatePatchScopes(
  scopes: unknown,
  maxSources: number = DEFAULT_GROUNDING_LIMITS.maxConnectedSources,
): void {
  if (scopes === undefined || scopes === null) return;
  if (!Array.isArray(scopes)) {
    throw invalidRequest("connectedScopes must be an array or null.");
  }
  if (scopes.length > maxSources) {
    throw invalidRequest(`connectedScopes must contain at most ${String(maxSources)} sources.`);
  }
  for (const scope of scopes) {
    if (typeof scope !== "object" || scope === null || Array.isArray(scope)) {
      throw invalidRequest("connectedScopes entries must be objects.");
    }
    validateConnectedScopeShape(scope as ChatConnectedScope);
  }
}

function validatePatchLocalKnowledgeScope(scope: unknown): void {
  if (scope === undefined || scope === null) return;
  if (typeof scope !== "object" || Array.isArray(scope)) {
    throw invalidRequest("localKnowledgeScope must be an object or null.");
  }
  validateLocalKnowledgeScopeShape(scope as ChatLocalKnowledgeScope);
}

// Epic #189 — validate the multi-source connector list. Each entry runs the same defense-in-depth
// shape check as the single field; the list is bounded by maxSources (defaults to
// DEFAULT_GROUNDING_LIMITS.maxLocalKnowledgeSources — a strict subset of the BFF gate). Callers
// may supply a lower operator-configured cap; the store stays self-defending when no limit is
// passed. undefined/null are pass-through (leave-unchanged / clear-all).
function validatePatchLocalKnowledgeScopes(
  scopes: unknown,
  maxSources: number = DEFAULT_GROUNDING_LIMITS.maxLocalKnowledgeSources,
): void {
  if (scopes === undefined || scopes === null) return;
  if (!Array.isArray(scopes)) {
    throw invalidRequest("localKnowledgeScopes must be an array or null.");
  }
  if (scopes.length > maxSources) {
    throw invalidRequest(
      `localKnowledgeScopes must contain at most ${String(maxSources)} sources.`,
    );
  }
  for (const scope of scopes) {
    if (typeof scope !== "object" || scope === null || Array.isArray(scope)) {
      throw invalidRequest("localKnowledgeScopes entries must be objects.");
    }
    validateLocalKnowledgeScopeShape(scope as ChatLocalKnowledgeScope);
  }
}

function validateChatPatch(patch: UpdateChatPatch, limits?: UpdateChatOptions): void {
  // Runtime defense: handlers may pass widened (unknown) input cast to UpdateChatPatch.
  const raw: unknown = patch.status;
  if (raw !== undefined && (typeof raw !== "string" || !VALID_CHAT_STATUSES.has(raw))) {
    throw invalidRequest("Invalid status.");
  }
  validatePatchScope(patch.connectedScope);
  validatePatchScopes(patch.connectedScopes, limits?.maxConnectedSources);
  validatePatchLocalKnowledgeScope(patch.localKnowledgeScope);
  validatePatchLocalKnowledgeScopes(patch.localKnowledgeScopes, limits?.maxLocalKnowledgeSources);
  validatePatchGitChangeScopes(patch.gitChangeScopes);
}

// Issue #3400 — every entry is server-issued by gitChangeRoutes.ts; this is defense-in-depth
// against a tampered or hand-crafted PATCH body, mirroring validatePatchLocalKnowledgeScopes.
function validatePatchGitChangeScopes(
  scopes: readonly ChatGitChangeScope[] | null | undefined,
): void {
  if (scopes === undefined || scopes === null) return;
  if (!Array.isArray(scopes)) {
    throw invalidRequest("gitChangeScopes must be an array or null.");
  }
  if (scopes.length > MAX_GIT_CHANGE_SCOPES) {
    throw invalidRequest(
      `gitChangeScopes must contain at most ${String(MAX_GIT_CHANGE_SCOPES)} entries.`,
    );
  }
  for (const scope of scopes) {
    if (parseChatGitChangeScope(scope) === undefined) {
      throw invalidRequest("gitChangeScopes entries must be well-formed git-change scope objects.");
    }
  }
}

// Epic #532 — resolve the effective scope-patch intent. `connectedScopes` SUPERSEDES the legacy
// single `connectedScope`: when the list field is present (including null), it wins. A single
// `connectedScope` object is normalized to a 1-element list. Returns undefined (leave unchanged),
// null (clear all), or the ordered list to persist.
function resolveScopePatch(
  patch: UpdateChatPatch,
): readonly ChatConnectedScope[] | null | undefined {
  if (patch.connectedScopes !== undefined) {
    if (patch.connectedScopes === null || patch.connectedScopes.length === 0) return null;
    return patch.connectedScopes;
  }
  if (patch.connectedScope === undefined) return undefined;
  if (patch.connectedScope === null) return null;
  return [patch.connectedScope];
}

// Issue #184 — three-state encoding of the scope patch for SQL parameter binding.
// `apply = 0` means leave both columns alone; `apply = 1` writes both values verbatim.
interface ScopeUpdateParams {
  readonly apply: 0 | 1;
  readonly pathsJson: string | null;
  readonly connectedAtMs: number | null;
}

function encodeScopeObject(value: ChatConnectedScope): Record<string, unknown> {
  return {
    kind: value.kind,
    relativePaths: value.relativePaths,
    // Epic #532 — persist the optional scope root (a folder outside the chat's project) inside the
    // existing connected_scope_paths JSON column, so no schema migration is needed.
    ...(value.root !== undefined ? { root: value.root } : {}),
    // Per-scope connectedAtMs is carried inside the array so each source keeps its own connect time;
    // the column-level connected_scope_at holds the newest value (for legacy single-object readers).
    connectedAtMs: value.connectedAtMs,
  };
}

// Epic #532 — encode the resolved scope-patch intent. A single source encodes as the legacy single
// object (byte-identical to the pre-#532 single-source form, so back-compat decode is unchanged); a
// multi-source list encodes as a JSON array. connected_scope_at = newest per-scope connectedAtMs.
function scopeUpdateParams(
  value: readonly ChatConnectedScope[] | null | undefined,
): ScopeUpdateParams {
  if (value === undefined) return { apply: 0, pathsJson: null, connectedAtMs: null };
  if (value === null || value.length === 0) {
    return { apply: 1, pathsJson: null, connectedAtMs: null };
  }
  const newestConnectedAtMs = value.reduce((max, scope) => Math.max(max, scope.connectedAtMs), 0);
  const first = value[0];
  if (value.length === 1 && first !== undefined) {
    const single = encodeScopeObject(first);
    delete single.connectedAtMs;
    return { apply: 1, pathsJson: JSON.stringify(single), connectedAtMs: first.connectedAtMs };
  }
  return {
    apply: 1,
    pathsJson: JSON.stringify(value.map(encodeScopeObject)),
    connectedAtMs: newestConnectedAtMs,
  };
}

interface LocalKnowledgeScopeUpdateParams {
  readonly apply: 0 | 1;
  readonly json: string | null;
}

function encodeLocalKnowledgeScopeObject(value: ChatLocalKnowledgeScope): Record<string, unknown> {
  return value.kind === "capsule"
    ? { kind: "capsule", capsuleId: value.capsuleId.trim(), connectedAtMs: value.connectedAtMs }
    : {
        kind: "capsule-set",
        capsuleSetId: value.capsuleSetId.trim(),
        connectedAtMs: value.connectedAtMs,
      };
}

// Epic #189 — resolve the effective connector-patch intent. `localKnowledgeScopes` (plural)
// SUPERSEDES the legacy single `localKnowledgeScope`: when the list field is present (including
// null), it wins. A single object normalizes to a 1-element list. Returns undefined (leave
// unchanged), null (clear), or the ordered list to persist. Mirrors resolveScopePatch (#532).
function resolveLocalKnowledgeScopePatch(
  patch: UpdateChatPatch,
): readonly ChatLocalKnowledgeScope[] | null | undefined {
  if (patch.localKnowledgeScopes !== undefined) {
    if (patch.localKnowledgeScopes === null || patch.localKnowledgeScopes.length === 0) return null;
    return patch.localKnowledgeScopes;
  }
  if (patch.localKnowledgeScope === undefined) return undefined;
  if (patch.localKnowledgeScope === null) return null;
  return [patch.localKnowledgeScope];
}

// Epic #189 — encode the resolved connector-patch intent into the single local_knowledge_scope_json
// column. A single source encodes as the legacy single object (byte-identical to the pre-#189 form,
// so back-compat decode is unchanged); a multi-source list encodes as a JSON array. Mirrors
// scopeUpdateParams (#532); per-scope connectedAtMs lives inside each object.
function localKnowledgeScopesUpdateParams(
  value: readonly ChatLocalKnowledgeScope[] | null | undefined,
): LocalKnowledgeScopeUpdateParams {
  if (value === undefined) return { apply: 0, json: null };
  if (value === null || value.length === 0) return { apply: 1, json: null };
  const first = value[0];
  if (value.length === 1 && first !== undefined) {
    return { apply: 1, json: JSON.stringify(encodeLocalKnowledgeScopeObject(first)) };
  }
  return { apply: 1, json: JSON.stringify(value.map(encodeLocalKnowledgeScopeObject)) };
}

// Issue #3400 — resolve the effective git-change scope-patch intent. No legacy single field
// exists for this scope kind (mirrors resolveLocalKnowledgeScopePatch's plural-list shape, minus
// the singular back-compat branch).
function resolveGitChangeScopePatch(
  patch: UpdateChatPatch,
): readonly ChatGitChangeScope[] | null | undefined {
  if (patch.gitChangeScopes === undefined) return undefined;
  if (patch.gitChangeScopes === null || patch.gitChangeScopes.length === 0) return null;
  return patch.gitChangeScopes;
}

function encodeGitChangeScopeObject(value: ChatGitChangeScope): Record<string, unknown> {
  return {
    kind: "git-change",
    relationshipId: value.relationshipId,
    remoteDigest: value.remoteDigest,
    comparisonLabel: value.comparisonLabel,
    baseRef: value.baseRef,
    headRef: value.headRef,
    baseSha: value.baseSha,
    headSha: value.headSha,
    mergeBaseSha: value.mergeBaseSha,
    snapshotDigest: value.snapshotDigest,
    ...(value.pullRequestNumber === undefined
      ? {}
      : { pullRequestNumber: value.pullRequestNumber }),
    fileCount: value.fileCount,
    totalFiles: value.totalFiles,
    omittedFiles: value.omittedFiles,
    truncatedFiles: value.truncatedFiles,
    descriptionStatus: value.descriptionStatus,
    ...(value.descriptionProposalId === undefined
      ? {}
      : { descriptionProposalId: value.descriptionProposalId }),
    connectedAtMs: value.connectedAtMs,
  };
}

interface GitChangeScopeUpdateParams {
  readonly apply: 0 | 1;
  readonly json: string | null;
}

function gitChangeScopesUpdateParams(
  value: readonly ChatGitChangeScope[] | null | undefined,
): GitChangeScopeUpdateParams {
  if (value === undefined) return { apply: 0, json: null };
  if (value === null || value.length === 0) return { apply: 1, json: null };
  return { apply: 1, json: JSON.stringify(value.map(encodeGitChangeScopeObject)) };
}

// Release 0.2.0 — combined source cap. "Up to 16 sources" is a TOTAL across both lists
// (folders/files/repos in connectedScopes + knowledge connectors in localKnowledgeScopes),
// mirroring the QI ingestion total cap (MAX_QI_SOURCES = 16) so "16 sources" means the same
// thing everywhere. The cap is max(maxConnectedSources, maxLocalKnowledgeSources): never
// smaller than either per-list limit, so each list's own cap stays reachable. Growth-only:
// a pre-existing over-cap chat may shrink or hold its lists (no migration lock-out), but no
// patch may grow the combined total past the cap.
// Effective count after applying a resolved list patch: undefined = unchanged, null = cleared.
function patchedCount(resolved: readonly unknown[] | null | undefined, prev: number): number {
  if (resolved === undefined) return prev;
  return resolved === null ? 0 : resolved.length;
}

function combinedSourceCap(options?: UpdateChatOptions): number {
  return Math.max(
    options?.maxConnectedSources ?? DEFAULT_GROUNDING_LIMITS.maxConnectedSources,
    options?.maxLocalKnowledgeSources ?? DEFAULT_GROUNDING_LIMITS.maxLocalKnowledgeSources,
  );
}

function validateTotalSourceCap(
  existing: Chat | undefined,
  patch: UpdateChatPatch,
  options?: UpdateChatOptions,
): void {
  const nextConnected = resolveScopePatch(patch);
  const nextLk = resolveLocalKnowledgeScopePatch(patch);
  if (nextConnected === undefined && nextLk === undefined) return;
  if (existing === undefined) return; // the UPDATE below raises notFound
  const prevConnected =
    existing.connectedScopes ??
    (existing.connectedScope !== undefined ? [existing.connectedScope] : []);
  const prevLk =
    existing.localKnowledgeScopes ??
    (existing.localKnowledgeScope !== undefined ? [existing.localKnowledgeScope] : []);
  const total =
    patchedCount(nextConnected, prevConnected.length) + patchedCount(nextLk, prevLk.length);
  const prevTotal = prevConnected.length + prevLk.length;
  const cap = combinedSourceCap(options);
  if (total > cap && total > prevTotal) {
    throw invalidRequest(
      `A chat may connect at most ${String(cap)} sources in total (folders, files, repositories, and knowledge connectors combined).`,
    );
  }
}

/** Validate without writing, so source changes can interrupt a turn before acquiring its gate. */
export function previewChatScopeUpdate(
  existing: Chat,
  patch: UpdateChatPatch,
  options?: UpdateChatOptions,
): Chat {
  validateChatUpdate(existing, patch, options);
  const connected = resolveScopePatch(patch);
  const local = resolveLocalKnowledgeScopePatch(patch);
  const git = resolveGitChangeScopePatch(patch);
  const jira = updatedJiraChatState(existing, patch, options, existing.updatedAt);
  const github = nextGitHubChatState(existing, patch, options, existing.updatedAt);
  // Explicit empty lists supersede legacy singular fields in the canonical identity.
  return {
    ...existing,
    ...(connected === undefined ? {} : { connectedScopes: connected ?? [] }),
    ...(local === undefined ? {} : { localKnowledgeScopes: local ?? [] }),
    ...(git === undefined ? {} : { gitChangeScopes: git ?? [] }),
    ...(jira === undefined ? {} : jiraChatFields(jira)),
    ...githubChatFields(github),
  };
}

function validateChatUpdate(
  existing: Chat | undefined,
  patch: UpdateChatPatch,
  options?: UpdateChatOptions,
): void {
  validateChatPatch(patch, options);
  validateTotalSourceCap(existing, patch, options);
  if (patch.title !== undefined) validateChatTitle(patch.title);
  if (patch.selectedModel !== undefined) validateSelectedModel(patch.selectedModel);
}

/**
 * Applies a git-change scope mutation against the row as it is AT WRITE TIME, inside one
 * transaction. #3384 review: both route call sites captured `chat.gitChangeScopes` before a
 * multi-second await (a git subprocess, and for pull-request mode a provider round trip) and then
 * wrote `[...captured, entry]` back. The column has no etag, so two concurrent connects for one
 * chat both read the same array and the later write silently dropped the earlier scope, leaving
 * its relationship edge behind with nothing pointing at it. The caller now supplies the intent and
 * the store re-reads the current list, so a stale snapshot cannot be written back.
 */
export function mutateGitChangeScopes(
  db: DatabaseSync,
  id: string,
  mutate: (current: readonly ChatGitChangeScope[]) => readonly ChatGitChangeScope[],
  now: number,
  options?: UpdateChatOptions,
): Chat {
  db.exec("BEGIN IMMEDIATE");
  try {
    const current = findChatById(db, id);
    if (current === undefined) throw notFound("Chat not found");
    const next = mutate(current.gitChangeScopes ?? []);
    const chat = updateChat(
      db,
      id,
      { gitChangeScopes: next.length === 0 ? null : next },
      now,
      options,
    );
    db.exec("COMMIT");
    return chat;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function updateChat(
  db: DatabaseSync,
  id: string,
  patch: UpdateChatPatch,
  now: number,
  options?: UpdateChatOptions,
): Chat {
  const result = withImmediateTransaction(db, () => {
    const existing = findChatById(db, id);
    if (existing === undefined) throw notFound("Chat");
    assertCurrentScope(existing, patch, options);
    return { existing, chat: updateChatRow(db, existing, patch, now, options) };
  });
  if (result.existing.jiraBindingGeneration !== result.chat.jiraBindingGeneration) {
    logChatScopeUpdate("applied", result.existing, result.chat, patch, options?.correlationId);
  }
  return result.chat;
}

function assertCurrentScope(
  existing: Chat,
  patch: UpdateChatPatch,
  options?: UpdateChatOptions,
): void {
  if (
    patch.expectedGroundingScopeIdentity === undefined ||
    patch.expectedGroundingScopeIdentity === deriveChatGroundingScopeIdentity(existing)
  )
    return;
  logChatScopeUpdate("conflict", existing, existing, patch, options?.correlationId);
  throw new UiStoreError(
    "GROUNDING_SCOPE_CHANGED",
    "The connected sources changed before this update could run.",
    409,
  );
}

function updateChatRow(
  db: DatabaseSync,
  existing: Chat,
  patch: UpdateChatPatch,
  now: number,
  options?: UpdateChatOptions,
): Chat {
  validateChatUpdate(existing, patch, options);
  const jira = updatedJiraChatState(existing, patch, options, now);
  const github = nextGitHubChatState(existing, patch, options, now);
  const titleParam = patch.title ?? null;
  const modelParam = patch.selectedModel ?? null;
  const branchParam = patch.branchLabel ?? null;
  const statusParam = patch.status ?? null;
  const scope = scopeUpdateParams(resolveScopePatch(patch));
  const localScope = localKnowledgeScopesUpdateParams(resolveLocalKnowledgeScopePatch(patch));
  const gitChangeScope = gitChangeScopesUpdateParams(resolveGitChangeScopePatch(patch));
  const row = db
    .prepare(SQL_UPDATE)
    .get(
      titleParam,
      modelParam,
      branchParam,
      statusParam,
      now,
      scope.apply,
      scope.pathsJson,
      scope.apply,
      scope.connectedAtMs,
      localScope.apply,
      localScope.json,
      gitChangeScope.apply,
      gitChangeScope.json,
      Number(jira !== undefined),
      jira === undefined ? null : JSON.stringify(jira),
      Number(patch.githubPodId !== undefined),
      github === undefined ? null : JSON.stringify(github),
      existing.id,
    ) as unknown as ChatRow | undefined;
  if (row === undefined) throw notFound("Chat");
  return rowToChat(row);
}

export function deleteChat(db: DatabaseSync, id: string, correlationId?: string): void {
  eraseChats(
    db,
    [id],
    () => {
      const info = db.prepare(SQL_DELETE).run(id);
      if (info.changes === 0) throw notFound("Chat");
    },
    correlationId,
  );
}

export function touchChat(db: DatabaseSync, id: string, now: number): void {
  const info = db.prepare(SQL_TOUCH).run(now, id);
  if (info.changes === 0) throw notFound("Chat");
}

export function invalidateJiraPod(
  db: DatabaseSync,
  podId: string,
  authenticationGeneration: number | null,
  now: number,
  correlationId?: string,
): readonly { readonly previous: Chat; readonly current: Chat }[] {
  assertJiraPodInvalidation(podId, authenticationGeneration);
  return invalidatePodBindings(db, "jira_state_json", podId, now, correlationId, (chat) =>
    invalidatedJiraChatState(chat, podId, authenticationGeneration),
  );
}

export function invalidateGitHubPod(
  db: DatabaseSync,
  podId: string,
  now: number,
  correlationId?: string,
): readonly { readonly previous: Chat; readonly current: Chat }[] {
  if (!isGitHubPodId(podId)) throw invalidRequest("Invalid GitHub Pod lifecycle state.");
  return invalidatePodBindings(db, "github_pod_state_json", podId, now, correlationId, (chat) =>
    invalidatedGitHubChatState(chat, podId),
  );
}

function invalidatePodBindings(
  db: DatabaseSync,
  column: "jira_state_json" | "github_pod_state_json",
  podId: string,
  now: number,
  correlationId: string | undefined,
  invalidate: (previous: Chat) => object | undefined,
): readonly { readonly previous: Chat; readonly current: Chat }[] {
  const changes = withImmediateTransaction(db, () => {
    const rows = db
      .prepare(
        `SELECT ${SELECT_COLUMNS} FROM chats WHERE CASE WHEN json_valid(${column}) THEN json_extract(${column}, '$.binding.podId') END = ?`,
      )
      .all(podId) as unknown as ChatRow[];
    const changed: { previous: Chat; current: Chat }[] = [];
    for (const row of rows) {
      const previous = rowToChat(row);
      const state = invalidate(previous);
      if (state === undefined) continue;
      const json = JSON.stringify(state);
      db.prepare(`UPDATE chats SET ${column} = ?, updated_at = ? WHERE id = ?`).run(
        json,
        now,
        previous.id,
      );
      changed.push({ previous, current: rowToChat({ ...row, [column]: json, updated_at: now }) });
    }
    return changed;
  });
  for (const change of changes)
    logChatScopeUpdate("applied", change.previous, change.current, {}, correlationId);
  return changes;
}
