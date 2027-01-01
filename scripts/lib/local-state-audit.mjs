// Deterministic, read-only auditor for a local Keiko `.keiko` runtime-state tree (Issue #1325,
// Epic #1319). It proves, against the implemented local-at-rest contract
// (docs/local-runtime-state-contract.md), that:
//   - the gateway config holds secret REFERENCES, not secret values (no plaintext credentials);
//   - Keiko-owned files and directories carry owner-only POSIX modes (0o600 / 0o700);
//   - the Memory Vault and Local Knowledge stores seal reconstructive content at rest;
//   - Evidence / Quality-Intelligence artifacts are owner-only, redacted, and integrity-checked
//     where this dependency-light auditor can recompute the product hash.
//
// The auditor is intentionally DEPENDENCY-LIGHT: it imports only Node built-ins, so a maintainer can
// run it against a real `.keiko` directory WITHOUT building the workspace. It NEVER mutates the tree
// (SQLite stores open read-only) and NEVER decrypts content — every encryption check is satisfied by
// the on-disk sealed markers the product itself writes, so no vault key is required. The filename
// constants below are duplicated from
// `packages/keiko-cli/src/state-paths.ts` ON PURPOSE: a script takes no package-graph edge, and
// each constant cites its source of truth so drift stays auditable.

import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { URL } from "node:url";

// ── On-disk layout (source of truth: packages/keiko-cli/src/state-paths.ts) ────────────────
const GATEWAY_CONFIG = "keiko.config.json";
// The digest of the administrator-provisioned config adopted last (provisioned-config.ts). The
// provisioned file holds the team's key, so its digest is a check for a guessed key: private.
const PROVISIONED_CONFIG_MARKER = "provisioned-config.sha256";
const UI_SUBDIR = "ui";
const CREDENTIALS_SUBDIR = "credentials";
const PROVIDER_VAULT = "provider-credentials.vault";
const ATLASSIAN_VAULT = "atlassian-connector-credentials.vault";
const ATLASSIAN_KEYFILE = "atlassian-connector-credentials-vault.key";
const ATLASSIAN_METADATA = "atlassian-connector-credentials.metadata.json";
const PROVIDER_SECRET_REF_PREFIX = "cred:";
const RERANKER_SECRET_REF = "model-gateway:reranker";
const MEMORY_SUBDIR = "memory";
const MEMORY_DB = "keiko-memory.db";
const LOCAL_KNOWLEDGE_SUBDIR = "local-knowledge";
const CAPSULES_DB = "capsules.db";
const EVIDENCE_SUBDIR = "evidence";
const TOOL_RESULTS_SUBDIR = "tool-results";
const TOOL_RESULT_ARTIFACT_SUFFIX = ".tool-result.txt";
const UPDATE_SUBDIR = "updates";
const QI_SUBDIR = "qi";
const QI_RETENTION_AUDIT_FILE = "retention-deletion-audit.jsonl";
const QI_QUARANTINED_MANIFEST_MARKER = ".qi.json.corrupt.";
const FIGMA_SUBDIR = "figma";
const FIGMA_VAULT = "figma-token.vault";
const PE_SUBDIR = "pe";
const FIGMA_SNAPSHOT_SUBDIR = "figma-snapshots";
// Retired surface: releases before issue #2670 persisted the structural code-intelligence index as
// plaintext JSON under this subdirectory. The index is in-process only now, so anything found here
// is a leftover cleartext projection of the workspace (paths, symbol and DTO field names, endpoint
// routes) and is reported as residue to be deleted. The auditor never deletes it itself.
const RETIRED_CODE_INTELLIGENCE_SUBDIR = "code-intelligence";
const EDITOR_HOT_EXIT_SUBDIR = "editor-hot-exit";
const EDITOR_HOT_EXIT_VAULT = "snapshots.vault";
const EDITOR_HOT_EXIT_KEYFILE = "editor-hot-exit-vault.key";
// Source of truth: packages/keiko-contracts/src/support-incident.ts (#3533). The store holds one
// closed-grammar record per local incident candidate plus its cross-process dedup/quota claims;
// only `incident-*.json` carries a stated byte bound (MAX_SUPPORT_INCIDENT_RECORD_BYTES) -- a
// claim's whole content is one incidentId (32 hex characters), inherently small.
const SUPPORT_INCIDENT_SUBDIR = "support-incidents";
// Source of truth: packages/keiko-contracts/src/support-report.ts (#3534): the default export
// directory, its closed report name grammar and hard size ceiling. An interrupted publication can
// leave a private stage copy beside a report (isSafeArtifactStageFileName in
// packages/keiko-security/src/fs-hardening.ts); it is Keiko's own, never a report.
const SUPPORT_REPORT_SUBDIR = "support-reports";
const SUPPORT_REPORT_FILE_PATTERN =
  /^keiko-support-v[1-9]\d{0,3}-[a-f0-9]{12}-\d{4}-\d{2}-\d{2}\.json$/u;
const SUPPORT_REPORT_STAGE_PATTERN = /^\.keiko-publish-[0-9a-f]{24}-(?:0|[1-9]\d?)\.stage$/u;
const MAX_SUPPORT_REPORT_BYTES = 10 * 1024 * 1024;
// Source of truth: packages/keiko-contracts/src/activity-log-files.ts (ACTIVITY_LOG_DIRECTORY_NAME,
// #3530). Every file the Activity Log writes there is owner-only: active segments 0o600, sealed
// ones read-only, legacy files tightened on first contact.
const ACTIVITY_LOG_SUBDIR = "logs";
const SUPPORT_INCIDENT_FILE_PATTERN = /^incident-[a-f0-9]{32}\.json$/u;
const SUPPORT_INCIDENT_FINGERPRINT_CLAIM_PATTERN = /^fingerprint-[a-f0-9]{64}\.claim$/u;
// Standalone mirror of parseSupportIncidentSlotClaimFileName. Two digits minimum,
// canonical padding and a non-negative safe integer even for byte-policy quotas.
function isSlotClaim(name) {
  const match = /^slot-(\d{2,16})\.claim$/u.exec(name);
  if (match === null) return false;
  const index = Number(match[1]);
  return Number.isSafeInteger(index) && String(index).padStart(2, "0") === match[1];
}
const MAX_SUPPORT_INCIDENT_RECORD_BYTES = 4096;
// Source of truth: packages/keiko-activity-log/src/reader/support-segment-manifest-names.ts
// (grammar, #3531) and packages/keiko-activity-log/src/reader/support-segment-manifest.ts's
// MAX_SEGMENT_MANIFEST_BYTES (bound). The
// segment id shape mirrors keiko-contracts activity-log-files.ts's SEGMENT_ID_PATTERN.
const ACTIVITY_LOG_MANIFESTS_SUBDIR = "activity-log-manifests";
const ACTIVITY_LOG_MANIFEST_FILE_PATTERN =
  /^manifest-\d{8}T\d{9}Z-[1-9]\d{0,9}-[a-f0-9]{8}-\d{6,9}\.json$/u;
const MAX_SEGMENT_MANIFEST_BYTES = 256 * 1024;
const LOCAL_SECRET_VAULT_VERSION = 1;
const HOT_EXIT_REF_PATTERN = /^hot-exit:[a-f0-9]{64}$/u;
const ATLASSIAN_SCHEMA_VERSION = "1";
const ATLASSIAN_AUTH_REF_PATTERN = /^atlassian-cred:[A-Za-z0-9_-]{22}$/u;
// Dependency-light mirrors of the leaf contract in
// packages/keiko-contracts/src/atlassian-connectors.ts. The audit intentionally runs without a
// workspace build; parity tests bind these values and validators back to the canonical exports.
const ATLASSIAN_CONNECTOR_PROVIDERS = Object.freeze(["confluence", "jira"]);
const ATLASSIAN_CONNECTOR_PROVIDER_SET = new Set(ATLASSIAN_CONNECTOR_PROVIDERS);
const ATLASSIAN_METADATA_KEYS = new Set([
  "schemaVersion",
  "authRef",
  "provider",
  "displayName",
  "baseUrl",
  "authScheme",
  "createdAt",
]);
const ATLASSIAN_POSIX_ABSOLUTE_PATH_PATTERN =
  /(^|[^A-Za-z0-9._~:/-])\/(?!\/)(?=[^\n\r"'\x60<>]*\/)[^\n\r"'\x60<>]+/u;
const ATLASSIAN_WINDOWS_DRIVE_ABSOLUTE_PATH_PATTERN =
  /(^|[^A-Za-z0-9._~:/-])[A-Za-z]:[\\/](?=[^\n\r"'\x60<>]*[\\/])[^\n\r"'\x60<>]+/u;
const ATLASSIAN_WINDOWS_UNC_ABSOLUTE_PATH_PATTERN =
  /(^|[^A-Za-z0-9._~:/-])(?:\\\\|\/\/)(?=[^\n\r"'\x60<>]*[\\/])[^\n\r"'\x60<>]+/u;
const ATLASSIAN_DIRECT_ROLE_MARKER_PATTERN = /^[ \t\f\v]*(?:user|assistant|system)[ \t\f\v]*:/iu;
const ATLASSIAN_NAMED_ROLE_MARKER_PATTERN =
  /^[ \t\f\v]*role[ \t\f\v]*:[ \t\f\v]*(?:user|assistant|system)(?:\W|$)/iu;

// ── Sealed-envelope markers (source of truth: packages/keiko-security/src/secretbox.ts) ─────
const SEALED_STRING_PREFIX = "kv1."; // AES-256-GCM string envelope
const SEALED_BINARY_VERSION = 0x01; // AES-256-GCM binary (BLOB) envelope first byte

// Local Knowledge content-encryption markers (source of truth:
// packages/keiko-local-knowledge/src/store-content-encryption.ts).
const LK_ENC_MARKER_KEY = "content_encryption";
const LK_ENC_MARKER_VALUE = "aes-256-gcm/v1";
const LK_ENC_PROBE_KEY = "content_encryption_probe";
const LK_ENC_SCOPE_KEY = "content_encryption_scope";
const LK_ENC_SCOPE_VALUE = "reconstructive-columns/v3";

// Secret SHAPES and key/value assignments that must never appear in cleartext in a redacted
// artifact. These mirror packages/keiko-security/src/redaction.ts. Value-assignment checks explicitly
// allow the product placeholder so correctly redacted `"token": "[REDACTED]"` artifacts pass.
const REDACTED_PLACEHOLDER = "[REDACTED]";
const NPM_TOKEN_LABEL = "npm access token";
const SECRET_SHAPE_PATTERNS = [
  { label: "OpenAI-style API key", re: /\bsk-[A-Za-z0-9_-]{16,}/g },
  { label: "GitHub token", re: /\bgh[pousr]_[A-Za-z0-9]{20,}/g },
  { label: "GitHub fine-grained token", re: /\bgithub_pat_\w{20,}/g },
  { label: NPM_TOKEN_LABEL, re: /npm_[A-Za-z0-9]{36,}/g },
  // A shorter one needs a capital letter and a digit, so that npm's own variable names stay out.
  {
    label: NPM_TOKEN_LABEL,
    re: /npm_(?=[a-z0-9]{0,19}[A-Z])(?=[A-Za-z]{0,19}\d)[A-Za-z0-9]{20,}/g,
  },
  { label: "GitLab access token", re: /glpat-(?=[a-z_-]{0,19}[A-Z0-9])[A-Za-z0-9_-]{20,}/g },
  { label: "AWS access key id", re: /\bAKIA[0-9A-Z]{16}\b/g },
  { label: "Slack token", re: /\bxox[baprs]-[A-Za-z0-9-]{10,}/g },
  { label: "Google API key", re: /\bAIza[0-9A-Za-z_-]{20,}/g },
  { label: "Stripe key", re: /\b[rs]k_(?:live|test)_[A-Za-z0-9]{16,}/g },
  { label: "Figma token", re: /\bfigd_[A-Za-z0-9_-]{16,}/g },
  { label: "Bearer token", re: /\bBearer\s+[\w.\-+/=]+/gi },
  { label: "Basic auth token", re: /\bBasic\s+[\w.\-+/=]+/gi },
  { label: "PEM private key", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g },
  { label: "URL credentials", re: /\b[a-z][a-z0-9+.-]*:\/\/[^\s:@/]+:[^\s:@/]+@/gi },
];

const SECRET_VALUE_PATTERNS = [
  { label: "x-api-key header", res: [/\b(x-api-key\s*:\s*)["']?([^\s"'`,;}]+)/gi] },
  {
    label: "api key assignment",
    res: [/\b(api[_-]?key\s*[=:]\s*)["']?([^\s"'`,;&}]+)/gi],
  },
  {
    label: "secret key assignment",
    res: [
      /\b(passwd|password|api_?token|token|secret_key|secret|client_secret)(["']?\s*[:=]\s*["']?)([^\s"'`,;&}]+)/gi,
      /\b(refresh_token|access_token|id_token|private_key|aws_secret_access_key)(["']?\s*[:=]\s*["']?)([^\s"'`,;&}]+)/gi,
      /\b(secret_access_key|sas_token|jwt_secret|db_password|connection_?string|credential)(["']?\s*[:=]\s*["']?)([^\s"'`,;&}]+)/gi,
    ],
    valueGroup: 3,
  },
];

// A regular file is "sensitive" (must be owner-only) when it is a Keiko-owned runtime artifact.
// Anything else under the tree (e.g. an unrelated customer file a maintainer dropped in) is only
// reported as informational, never a failure — the auditor must not punish files it does not own.
const SENSITIVE_FILE_NAMES = new Set([
  GATEWAY_CONFIG,
  PROVISIONED_CONFIG_MARKER,
  "ui.pid",
  "ui.log",
  "launcher-state.json",
]);
const SENSITIVE_TOP_DIRS = new Set([
  CREDENTIALS_SUBDIR,
  MEMORY_SUBDIR,
  LOCAL_KNOWLEDGE_SUBDIR,
  EVIDENCE_SUBDIR,
  UPDATE_SUBDIR,
  EDITOR_HOT_EXIT_SUBDIR,
  SUPPORT_INCIDENT_SUBDIR,
  SUPPORT_REPORT_SUBDIR,
  ACTIVITY_LOG_SUBDIR,
  ACTIVITY_LOG_MANIFESTS_SUBDIR,
]);

function isSensitiveFile(relPath, name) {
  if (SENSITIVE_FILE_NAMES.has(name)) return true;
  if (name.endsWith(".vault") || name.endsWith(".key")) return true;
  if (/\.db($|-wal|-shm|\.corrupt\.)/.test(name)) return true;
  return SENSITIVE_TOP_DIRS.has(relPath.split("/")[0]);
}

function looseMode(absPath) {
  // True when any group/other permission bit is set — i.e. not owner-only.
  return (statSync(absPath).mode & 0o077) !== 0;
}

function firstSymlinkInPath(stateDir, relPath) {
  let current = stateDir;
  for (const part of relPath.split("/").filter(Boolean)) {
    current = join(current, part);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (stat === undefined) return undefined;
    if (stat.isSymbolicLink()) return current;
  }
  return undefined;
}

function symlinkFinding(stateDir, absPath) {
  return `${relative(stateDir, absPath)} is a symbolic link (refusing to read Keiko-owned artifact)`;
}

function octal(absPath) {
  return `0o${(statSync(absPath).mode & 0o777).toString(8)}`;
}

function looseModeFromStat(stat) {
  return (stat.mode & 0o077) !== 0;
}

function octalFromStat(stat) {
  return `0o${(stat.mode & 0o777).toString(8)}`;
}

function pass(id, title, findings = []) {
  return { id, title, status: "pass", findings };
}
function fail(id, title, findings) {
  return { id, title, status: "fail", findings };
}
function skip(id, title, reason) {
  return { id, title, status: "skip", findings: [reason] };
}

// Opens a SQLite database strictly read-only so the audit never mutates a store or creates a WAL
// sidecar. Returns undefined if the file cannot be opened as a database.
function openReadOnly(dbPath) {
  try {
    return new DatabaseSync(dbPath, { readOnly: true });
  } catch {
    return undefined;
  }
}

function tableExists(db, name) {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(name);
  return row !== undefined;
}

function quoteIdent(identifier) {
  if (!/^[A-Za-z_]\w*$/.test(identifier)) {
    throw new Error(`unsupported SQLite identifier: ${identifier}`);
  }
  return `"${identifier}"`;
}

function columnExists(db, table, column) {
  if (!tableExists(db, table)) return false;
  return db
    .prepare(`PRAGMA table_info(${quoteIdent(table)})`)
    .all()
    .some((row) => row.name === column);
}

// ── Class 1: no plaintext credentials ──────────────────────────────────────────────────────
function readJsonFile(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

// Mirrors keiko-server's hasPlaintextGatewayCredentials: any provider/reranker carrying a plaintext
// apiKey, or a figma block carrying a plaintext accessToken, is an unmigrated/leaked credential.
// eslint-disable-next-line complexity -- mirrors the product credential leak predicate across provider, figma, and reranker config.
function hasPlaintextCredentials(config) {
  if (typeof config !== "object" || config === null) return false;
  const providers = Array.isArray(config.providers) ? config.providers : [];
  const providerLeak = providers.some(
    (p) =>
      typeof p === "object" && p !== null && typeof p.apiKey === "string" && p.apiKey.length > 0,
  );
  const figma = config.figma;
  const figmaLeak =
    typeof figma === "object" &&
    figma !== null &&
    typeof figma.accessToken === "string" &&
    figma.accessToken.trim().length > 0;
  const reranker = config.reranker;
  const rerankerLeak =
    typeof reranker === "object" &&
    reranker !== null &&
    typeof reranker.apiKey === "string" &&
    reranker.apiKey.length > 0;
  return providerLeak || figmaLeak || rerankerLeak;
}

function credentialLocations(stateDir) {
  return [
    {
      configPath: join(stateDir, GATEWAY_CONFIG),
      configRel: GATEWAY_CONFIG,
      credentialsRel: CREDENTIALS_SUBDIR,
    },
    {
      configPath: join(stateDir, UI_SUBDIR, GATEWAY_CONFIG),
      configRel: `${UI_SUBDIR}/${GATEWAY_CONFIG}`,
      credentialsRel: `${UI_SUBDIR}/${CREDENTIALS_SUBDIR}`,
    },
  ];
}

function existsWithoutFollowing(path) {
  return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
}

function locationIsPresent(stateDir, location) {
  return (
    existsWithoutFollowing(location.configPath) ||
    existsWithoutFollowing(join(stateDir, location.credentialsRel))
  );
}

function auditCredentialConfig(stateDir, location, findings) {
  if (!existsWithoutFollowing(location.configPath)) return [];
  const configSymlink = firstSymlinkInPath(stateDir, location.configRel);
  if (configSymlink !== undefined) {
    findings.push(symlinkFinding(stateDir, configSymlink));
    return [];
  }
  const config = readJsonFile(location.configPath);
  if (config === undefined) {
    findings.push(`${location.configRel} is not valid JSON`);
    return [];
  }
  if (hasPlaintextCredentials(config)) {
    findings.push(
      `${location.configRel} contains a plaintext apiKey/accessToken (must be a secret reference)`,
    );
  }
  const { refs, findings: refFindings } = collectCredentialRefs(config);
  findings.push(...refFindings);
  return refs;
}

function auditCredentialLocation(stateDir, location, findings) {
  const refs = auditCredentialConfig(stateDir, location, findings);
  const credentialsSymlink = firstSymlinkInPath(stateDir, location.credentialsRel);
  if (credentialsSymlink !== undefined) {
    findings.push(symlinkFinding(stateDir, credentialsSymlink));
    return refs.length;
  }
  const vaultRel = `${location.credentialsRel}/${PROVIDER_VAULT}`;
  auditProviderVaultPath(stateDir, join(stateDir, vaultRel), vaultRel, refs, findings);
  auditAtlassianCredentialFiles(stateDir, location.credentialsRel, findings);
  return refs.length;
}

function auditCredentials(stateDir) {
  const id = "credentials";
  const title = "No plaintext credentials";
  const locations = credentialLocations(stateDir).filter((location) =>
    locationIsPresent(stateDir, location),
  );
  if (locations.length === 0) return skip(id, title, "no credential state present");
  const findings = [];
  const refCount = locations.reduce(
    (count, location) => count + auditCredentialLocation(stateDir, location, findings),
    0,
  );
  if (findings.length > 0) return fail(id, title, findings);
  return pass(id, title, [
    refCount > 0
      ? `config exposes ${refCount} secret reference(s); credential vaults are sealed`
      : "config carries no credential material",
  ]);
}

function collectCredentialRefs(config) {
  const refs = [];
  const findings = [];
  const providers = Array.isArray(config.providers) ? config.providers : [];
  providers.forEach((provider, index) => {
    if (typeof provider !== "object" || provider === null) return;
    if (!Object.hasOwn(provider, "apiKeySecretRef")) return;
    collectOneProviderCredentialRef(provider, index, refs, findings);
  });
  collectRerankerCredentialRef(config, refs, findings);
  return { refs, findings };
}

function collectOneProviderCredentialRef(provider, index, refs, findings) {
  const label = `credential reference #${index + 1}`;
  const ref = provider.apiKeySecretRef;
  if (typeof ref !== "string" || ref.length === 0) {
    findings.push(`${label} is not a non-empty provider credential reference`);
    return;
  }
  const modelId = provider.modelId;
  if (typeof modelId !== "string" || modelId.length === 0) {
    findings.push(`${label} cannot be validated because provider modelId is missing`);
    return;
  }
  if (ref !== `${PROVIDER_SECRET_REF_PREFIX}${modelId}`) {
    findings.push(`${label} does not match the provider credential reference scheme`);
    return;
  }
  refs.push(ref);
}

function collectRerankerCredentialRef(config, refs, findings) {
  const reranker = config.reranker;
  if (typeof reranker !== "object" || reranker === null) return;
  if (!Object.hasOwn(reranker, "apiKeySecretRef")) return;
  const ref = reranker.apiKeySecretRef;
  if (typeof ref !== "string" || ref.length === 0) {
    findings.push("reranker credential reference is not a non-empty string");
    return;
  }
  if (ref !== RERANKER_SECRET_REF) {
    findings.push("reranker credential reference does not match the reranker reference scheme");
    return;
  }
  refs.push(ref);
}

function auditProviderVaultPath(stateDir, vaultPath, vaultRel, refs, findings) {
  if (!existsSync(vaultPath)) {
    if (refs.length > 0) {
      findings.push(
        `config references ${refs.length} sealed credential(s) but ${vaultRel} is missing`,
      );
    }
    return;
  }
  const vaultSymlink = firstSymlinkInPath(stateDir, vaultRel);
  if (vaultSymlink !== undefined) {
    findings.push(symlinkFinding(stateDir, vaultSymlink));
    return;
  }
  findings.push(...validateProviderVault(vaultPath, vaultRel, refs));
}

function validateProviderVault(vaultPath, vaultRel, refs) {
  const vault = readJsonFile(vaultPath);
  if (vault === undefined) {
    return [`${vaultRel} is not valid JSON`];
  }
  if (typeof vault !== "object" || vault === null || Array.isArray(vault)) {
    return [`${vaultRel} is not an object`];
  }
  if (vault.version !== LOCAL_SECRET_VAULT_VERSION) {
    return [`${vaultRel} has an unsupported schema version`];
  }
  const entries = vault.entries;
  if (typeof entries !== "object" || entries === null || Array.isArray(entries)) {
    return [`${vaultRel} is missing an entries object`];
  }
  return validateProviderVaultEntries(entries, refs);
}

function checkPrivateCredentialFile(stateDir, rel, findings) {
  const path = join(stateDir, rel);
  if (!existsWithoutFollowing(path)) return false;
  const symlink = firstSymlinkInPath(stateDir, rel);
  if (symlink !== undefined) {
    findings.push(symlinkFinding(stateDir, symlink));
    return false;
  }
  const stat = lstatSync(path);
  if (!stat.isFile()) {
    findings.push(`${rel} is not a regular file`);
    return false;
  }
  if (process.platform !== "win32" && looseModeFromStat(stat)) {
    findings.push(`${rel} is ${octalFromStat(stat)} (expected 0o600)`);
  }
  return true;
}

function objectRecord(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  return value;
}

function atlassianMetadataEntries(value) {
  const metadata = objectRecord(value);
  if (metadata?.version !== 1) return undefined;
  return objectRecord(metadata.credentials);
}

function isBidiOrZeroWidthCodePoint(codePoint) {
  return (
    codePoint === 0x061c ||
    (codePoint >= 0x200b && codePoint <= 0x200f) ||
    (codePoint >= 0x202a && codePoint <= 0x202e) ||
    (codePoint >= 0x2060 && codePoint <= 0x206f) ||
    codePoint === 0xfeff
  );
}

function isUnsafeControlCodePoint(codePoint) {
  if (codePoint === 0x09 || codePoint === 0x0a || codePoint === 0x0d) return false;
  return codePoint <= 0x1f || (codePoint >= 0x7f && codePoint <= 0x9f);
}

function hasUnsafeFormatCharacter(value) {
  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 0;
    if (isBidiOrZeroWidthCodePoint(codePoint) || isUnsafeControlCodePoint(codePoint)) return true;
  }
  return false;
}

function hasAtlassianDisplayMarker(value) {
  return value.includes("@") || value.includes("?") || value.includes("#") || value.includes("://");
}

function containsAtlassianAbsolutePath(value) {
  return (
    ATLASSIAN_POSIX_ABSOLUTE_PATH_PATTERN.test(value) ||
    ATLASSIAN_WINDOWS_DRIVE_ABSOLUTE_PATH_PATTERN.test(value) ||
    ATLASSIAN_WINDOWS_UNC_ABSOLUTE_PATH_PATTERN.test(value)
  );
}

function containsAtlassianPseudoRoleMarker(value) {
  return value
    .split(/\r\n?|\n/u)
    .some(
      (line) =>
        ATLASSIAN_DIRECT_ROLE_MARKER_PATTERN.test(line) ||
        ATLASSIAN_NAMED_ROLE_MARKER_PATTERN.test(line),
    );
}

function safeAtlassianDisplayName(value) {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 100 &&
    value.trim() === value &&
    !hasUnsafeFormatCharacter(value) &&
    !containsAtlassianAbsolutePath(value) &&
    !containsAtlassianPseudoRoleMarker(value) &&
    !hasAtlassianDisplayMarker(value)
  );
}

function isAtlassianConnectorProvider(value) {
  return ATLASSIAN_CONNECTOR_PROVIDER_SET.has(value);
}

function safeParsedAtlassianBaseUrl(url, source) {
  return (
    url.protocol === "https:" &&
    url.username.length === 0 &&
    url.password.length === 0 &&
    url.search.length === 0 &&
    url.hash.length === 0 &&
    !source.includes("@") &&
    !source.includes("?") &&
    !source.includes("#")
  );
}

function safeAtlassianBaseUrl(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > 2048 || /\s/u.test(value)) {
    return false;
  }
  try {
    const url = new URL(value);
    return safeParsedAtlassianBaseUrl(url, value);
  } catch {
    return false;
  }
}

function hasCompleteAtlassianMetadataKeys(record) {
  const keys = Object.keys(record);
  return (
    keys.length === ATLASSIAN_METADATA_KEYS.size &&
    keys.every((key) => ATLASSIAN_METADATA_KEYS.has(key))
  );
}

function hasValidAtlassianMetadataIdentity(reference, record) {
  return (
    ATLASSIAN_AUTH_REF_PATTERN.test(reference) &&
    record.schemaVersion === ATLASSIAN_SCHEMA_VERSION &&
    record.authRef === reference &&
    isAtlassianConnectorProvider(record.provider)
  );
}

function hasValidAtlassianMetadataDetails(record) {
  return (
    safeAtlassianDisplayName(record.displayName) &&
    safeAtlassianBaseUrl(record.baseUrl) &&
    record.authScheme === "basic-api-token"
  );
}

function validAtlassianCreatedAt(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function validAtlassianMetadataEntry(reference, entry) {
  const record = objectRecord(entry);
  return (
    record !== undefined &&
    hasCompleteAtlassianMetadataKeys(record) &&
    hasValidAtlassianMetadataIdentity(reference, record) &&
    hasValidAtlassianMetadataDetails(record) &&
    validAtlassianCreatedAt(record.createdAt)
  );
}

function readAtlassianMetadataRefs(stateDir, metadataRel, findings) {
  const metadataPath = join(stateDir, metadataRel);
  if (!checkPrivateCredentialFile(stateDir, metadataRel, findings)) return [];
  const entries = atlassianMetadataEntries(readJsonFile(metadataPath));
  if (entries === undefined) {
    findings.push("Atlassian credential metadata is not a supported JSON envelope");
    return [];
  }
  const refs = [];
  for (const [reference, entry] of Object.entries(entries)) {
    if (!validAtlassianMetadataEntry(reference, entry)) {
      findings.push("Atlassian credential metadata contains a malformed reference");
      continue;
    }
    refs.push(reference);
  }
  return refs;
}

function atlassianVaultEntries(value) {
  const vault = objectRecord(value);
  if (vault?.version !== LOCAL_SECRET_VAULT_VERSION) return undefined;
  return objectRecord(vault.entries);
}

function readAtlassianVaultRefs(stateDir, vaultRel, findings) {
  const vaultPath = join(stateDir, vaultRel);
  if (!checkPrivateCredentialFile(stateDir, vaultRel, findings)) return [];
  const vault = readJsonFile(vaultPath);
  if (vault === undefined) {
    findings.push("Atlassian credential vault is not valid JSON");
    return [];
  }
  const entries = atlassianVaultEntries(vault);
  if (entries === undefined) {
    findings.push("Atlassian credential vault has an unsupported schema");
    return [];
  }
  const refs = [];
  for (const [index, [reference, value]] of Object.entries(entries).entries()) {
    const finding = sealedEntryFinding(`Atlassian vault entry #${index + 1}`, value);
    if (finding !== undefined) findings.push(finding);
    refs.push(reference);
  }
  return refs;
}

function checkAtlassianKeyfile(stateDir, keyfileRel, findings) {
  const keyfilePath = join(stateDir, keyfileRel);
  if (!checkPrivateCredentialFile(stateDir, keyfileRel, findings)) return;
  if (!isBase64Key(readFileSync(keyfilePath, "utf8"))) {
    findings.push("Atlassian credential keyfile is not a base64-encoded 32-byte key");
  }
}

function countReferenceMismatch(left, right) {
  const rightSet = new Set(right);
  return left.filter((reference) => !rightSet.has(reference)).length;
}

function auditAtlassianCredentialFiles(stateDir, credentialsRel, findings) {
  const vaultRel = `${credentialsRel}/${ATLASSIAN_VAULT}`;
  const keyfileRel = `${credentialsRel}/${ATLASSIAN_KEYFILE}`;
  const metadataRel = `${credentialsRel}/${ATLASSIAN_METADATA}`;
  const present = [vaultRel, keyfileRel, metadataRel].map((rel) =>
    existsWithoutFollowing(join(stateDir, rel)),
  );
  if (!present.some(Boolean)) return;
  const metadataRefs = readAtlassianMetadataRefs(stateDir, metadataRel, findings);
  const vaultRefs = readAtlassianVaultRefs(stateDir, vaultRel, findings);
  checkAtlassianKeyfile(stateDir, keyfileRel, findings);
  const mismatches =
    countReferenceMismatch(metadataRefs, vaultRefs) +
    countReferenceMismatch(vaultRefs, metadataRefs);
  if (mismatches > 0) {
    findings.push(`${mismatches} Atlassian credential reference(s) are orphaned`);
  }
  if (present[1] && !present[0]) findings.push("Atlassian credential keyfile has no vault");
}

function sealedEntryFinding(label, value) {
  return typeof value === "string" && value.startsWith(SEALED_STRING_PREFIX)
    ? undefined
    : `${label} is not sealed as a kv1. envelope`;
}

function validateProviderVaultEntries(entries, refs) {
  const findings = [];
  for (const [index, ref] of refs.entries()) {
    const label = `credential reference #${index + 1}`;
    if (!Object.hasOwn(entries, ref)) {
      findings.push(`${label} is missing from the provider vault`);
      continue;
    }
    const finding = sealedEntryFinding(label, entries[ref]);
    if (finding !== undefined) findings.push(finding);
  }
  for (const [index, [, value]] of Object.entries(entries).entries()) {
    const finding = sealedEntryFinding(`provider vault entry #${index + 1}`, value);
    if (finding !== undefined) findings.push(finding);
  }
  return findings;
}

// ── Class 2: encrypted editor hot-exit recovery snapshots ───────────────────────────────────
function isBase64Key(value) {
  try {
    return Buffer.from(value.trim(), "base64").length === 32;
  } catch {
    return false;
  }
}

// eslint-disable-next-line complexity -- hot-exit vault audit keeps schema, sealed-entry, and plaintext-field checks together.
function validateHotExitVault(stateDir, vaultPath) {
  const rel = relative(stateDir, vaultPath);
  const raw = readFileSync(vaultPath, "utf8");
  const vault = readJsonFile(vaultPath);
  if (vault === undefined) return [`${rel} is not valid JSON`];
  if (typeof vault !== "object" || vault === null || Array.isArray(vault)) {
    return [`${rel} is not an object`];
  }
  if (vault.version !== LOCAL_SECRET_VAULT_VERSION) {
    return [`${rel} has an unsupported schema version`];
  }
  const entries = vault.entries;
  if (typeof entries !== "object" || entries === null || Array.isArray(entries)) {
    return [`${rel} is missing an entries object`];
  }
  const findings = [];
  for (const [ref, value] of Object.entries(entries)) {
    if (!HOT_EXIT_REF_PATTERN.test(ref)) {
      findings.push(`${rel} contains a non-hot-exit snapshot reference`);
    }
    const sealedFinding = sealedEntryFinding(`${rel} entry ${ref}`, value);
    if (sealedFinding !== undefined) findings.push(sealedFinding);
  }
  if (
    /\b(?:workspaceRoot|relativePath|contentHash|savedContentHash|paneId|windowId)\b/u.test(raw)
  ) {
    findings.push(`${rel} contains plaintext hot-exit snapshot fields`);
  }
  return findings;
}

function checkHotExitKeyfile(stateDir, findings) {
  const rel = `${EDITOR_HOT_EXIT_SUBDIR}/${EDITOR_HOT_EXIT_KEYFILE}`;
  const keyfile = join(stateDir, rel);
  if (!existsSync(keyfile)) return;
  const symlink = firstSymlinkInPath(stateDir, rel);
  if (symlink !== undefined) {
    findings.push(symlinkFinding(stateDir, symlink));
    return;
  }
  const stat = lstatSync(keyfile);
  if (!stat.isFile()) {
    findings.push(`${rel} is not a regular file`);
    return;
  }
  if (process.platform !== "win32" && looseModeFromStat(stat)) {
    findings.push(`${rel} is ${octalFromStat(stat)} (expected 0o600)`);
  }
  if (!isBase64Key(readFileSync(keyfile, "utf8"))) {
    findings.push(`${rel} is not a base64-encoded 32-byte hot-exit vault key`);
  }
}

// eslint-disable-next-line complexity -- hot-exit audit must handle absent, partial, symlinked, and sealed vault states distinctly.
function auditEditorHotExit(stateDir) {
  const id = "editor-hot-exit";
  const title = "Encrypted editor hot-exit recovery snapshots";
  const dirRel = EDITOR_HOT_EXIT_SUBDIR;
  const vaultRel = `${EDITOR_HOT_EXIT_SUBDIR}/${EDITOR_HOT_EXIT_VAULT}`;
  const dir = join(stateDir, dirRel);
  const vaultPath = join(stateDir, vaultRel);
  if (!existsSync(dir)) return skip(id, title, "no editor hot-exit recovery store present");
  const dirSymlink = firstSymlinkInPath(stateDir, dirRel);
  if (dirSymlink !== undefined) return fail(id, title, [symlinkFinding(stateDir, dirSymlink)]);
  if (
    !existsSync(vaultPath) &&
    !existsSync(join(stateDir, EDITOR_HOT_EXIT_SUBDIR, EDITOR_HOT_EXIT_KEYFILE))
  ) {
    return skip(id, title, "editor hot-exit directory is present but has no recovery vault");
  }
  const findings = [];
  const vaultSymlink = firstSymlinkInPath(stateDir, vaultRel);
  if (vaultSymlink !== undefined) {
    findings.push(symlinkFinding(stateDir, vaultSymlink));
  } else if (existsSync(vaultPath)) {
    if (!checkArtifactProtection(stateDir, vaultPath, findings)) {
      // Protection errors are already recorded; avoid parsing non-regular files.
    } else {
      findings.push(...validateHotExitVault(stateDir, vaultPath));
    }
  }
  checkHotExitKeyfile(stateDir, findings);
  if (findings.length > 0) return fail(id, title, findings);
  if (!existsSync(vaultPath)) {
    return pass(id, title, ["hot-exit key material is owner-only; no recovery snapshots present"]);
  }
  const vault = readJsonFile(vaultPath);
  const entries =
    typeof vault === "object" &&
    vault !== null &&
    typeof vault.entries === "object" &&
    vault.entries !== null
      ? Object.keys(vault.entries).length
      : 0;
  return pass(id, title, [
    `${entries} editor recovery snapshot(s) are stored only as sealed hot-exit vault entries`,
  ]);
}

// ── Class 3: private file modes ──────────────────────────────────────────────────────────────
function walk(absDir, relDir, onFile, onDir) {
  for (const name of readdirSync(absDir)) {
    const abs = join(absDir, name);
    const rel = relDir === "" ? name : `${relDir}/${name}`;
    const stat = lstatSync(abs);
    if (stat.isSymbolicLink()) continue; // never follow a symlink
    if (stat.isDirectory()) {
      onDir(abs, rel);
      walk(abs, rel, onFile, onDir);
    } else if (stat.isFile()) {
      onFile(abs, rel, name);
    }
  }
}

function auditFileModes(stateDir) {
  const id = "file-modes";
  const title = "Private file and directory modes";
  if (process.platform === "win32") {
    return skip(id, title, "POSIX mode check not applicable on Windows (NTFS ACLs govern access)");
  }
  const failures = [];
  const notes = [];
  if (looseMode(stateDir)) failures.push(`state directory is ${octal(stateDir)} (expected 0o700)`);
  walk(
    stateDir,
    "",
    (abs, rel, name) => {
      if (!looseMode(abs)) return;
      if (isSensitiveFile(rel, name)) failures.push(`${rel} is ${octal(abs)} (expected 0o600)`);
      else notes.push(`${rel} is ${octal(abs)} (non-Keiko file; informational)`);
    },
    (abs, rel) => {
      if (looseMode(abs)) failures.push(`${rel}/ is ${octal(abs)} (expected 0o700)`);
    },
  );
  if (failures.length > 0) return fail(id, title, [...failures, ...notes]);
  return pass(id, title, [
    "all Keiko-owned files and directories are owner-only (0o600 / 0o700)",
    ...notes,
  ]);
}

// ── Class 4: encrypted Memory Vault content ──────────────────────────────────────────────────
const MEMORY_TEXT_TARGETS = [
  { table: "memories", column: "body" },
  { table: "memories", column: "payload_json" },
  { table: "memories", column: "tags_json" },
  { table: "memories", column: "capture_rationale" },
  { table: "memories", column: "stale_reason" },
  { table: "memory_edges", column: "provenance_summary" },
  { table: "memory_tombstones", column: "reason" },
];

function sampleColumnSealed(db, table, column) {
  // Returns { rows, sealed } for a TEXT content column: sealed is true only when EVERY non-null
  // sampled value is a kv1. envelope. An empty table yields rows: 0 (nothing to contradict).
  if (!columnExists(db, table, column)) return { rows: 0, sealed: true };
  const values = db
    .prepare(
      `SELECT ${quoteIdent(column)} AS v FROM ${quoteIdent(table)} WHERE ${quoteIdent(column)} IS NOT NULL`,
    )
    .all();
  const sealed = values.every(
    (r) => typeof r.v === "string" && r.v.startsWith(SEALED_STRING_PREFIX),
  );
  return { rows: values.length, sealed };
}

function blobColumnSealed(db, table, column) {
  if (!columnExists(db, table, column)) return { rows: 0, sealed: true };
  const values = db
    .prepare(
      `SELECT ${quoteIdent(column)} AS v FROM ${quoteIdent(table)} WHERE ${quoteIdent(column)} IS NOT NULL`,
    )
    .all();
  const sealed = values.every(
    (r) => r.v != null && r.v.length > 0 && r.v[0] === SEALED_BINARY_VERSION,
  );
  return { rows: values.length, sealed };
}

function auditMemoryEncryption(stateDir) {
  const id = "memory-encryption";
  const title = "Encrypted Memory Vault content";
  const dbPath = join(stateDir, MEMORY_SUBDIR, MEMORY_DB);
  if (!existsSync(dbPath)) return skip(id, title, "no memory vault present");
  const db = openReadOnly(dbPath);
  if (db === undefined) return fail(id, title, ["memory vault is present but could not be opened"]);
  try {
    const findings = [];
    let contentRows = 0;
    for (const { table, column } of MEMORY_TEXT_TARGETS) {
      const { rows, sealed } = sampleColumnSealed(db, table, column);
      contentRows += rows;
      if (!sealed)
        findings.push(`${table}.${column} contains cleartext content (expected kv1. envelopes)`);
    }
    const vec = blobColumnSealed(db, "memory_embeddings", "vector");
    if (!vec.sealed)
      findings.push(
        "memory_embeddings.vector contains a cleartext embedding (expected a sealed binary envelope)",
      );
    if (findings.length > 0) return fail(id, title, findings);
    if (contentRows === 0 && vec.rows === 0) {
      return skip(id, title, "memory vault present but holds no content rows to verify");
    }
    return pass(id, title, [
      `${contentRows} memory text value(s) across ${MEMORY_TEXT_TARGETS.length} audited column(s) and ${vec.rows} embedding(s) are sealed at rest`,
    ]);
  } finally {
    db.close();
  }
}

// ── Class 5: encrypted Local Knowledge content ───────────────────────────────────────────────
const LOCAL_KNOWLEDGE_TEXT_TARGETS = [
  { table: "document_texts", column: "normalized_text" },
  { table: "document_text_windows", column: "normalized_text" },
  { table: "sections", column: "section_path_json" },
  { table: "parsed_units", column: "section_path_json" },
  { table: "parsed_units", column: "heading_path_json" },
  { table: "parsed_units", column: "anchor_id" },
];

function listKnowledgeDbs(stateDir) {
  const root = join(stateDir, LOCAL_KNOWLEDGE_SUBDIR);
  if (!existsSync(root)) return [];
  const dbs = [];
  for (const ns of readdirSync(root)) {
    const candidate = join(root, ns, CAPSULES_DB);
    if (existsSync(candidate) && lstatSync(candidate).isFile()) {
      dbs.push({ namespace: ns, dbPath: candidate });
    }
  }
  return dbs;
}

function readSchemaMeta(db, key) {
  if (!tableExists(db, "schema_meta")) return undefined;
  const row = db.prepare("SELECT value FROM schema_meta WHERE key = ?").get(key);
  return row === undefined ? undefined : row.value;
}

function auditOneKnowledgeStore(namespace, dbPath) {
  const db = openReadOnly(dbPath);
  if (db === undefined) return [`${namespace}: store could not be opened`];
  try {
    const findings = [];
    if (readSchemaMeta(db, LK_ENC_MARKER_KEY) !== LK_ENC_MARKER_VALUE) {
      findings.push(
        `${namespace}: store is not marked encrypted (missing ${LK_ENC_MARKER_KEY}=${LK_ENC_MARKER_VALUE})`,
      );
    }
    const probe = readSchemaMeta(db, LK_ENC_PROBE_KEY);
    if (typeof probe !== "string" || !probe.startsWith(SEALED_STRING_PREFIX)) {
      findings.push(`${namespace}: key-verification probe is missing or not sealed`);
    }
    if (readSchemaMeta(db, LK_ENC_SCOPE_KEY) !== LK_ENC_SCOPE_VALUE) {
      findings.push(
        `${namespace}: encryption scope marker is missing or unsupported (expected ${LK_ENC_SCOPE_KEY}=${LK_ENC_SCOPE_VALUE})`,
      );
    }
    for (const { table, column } of LOCAL_KNOWLEDGE_TEXT_TARGETS) {
      const text = sampleColumnSealed(db, table, column);
      if (!text.sealed) findings.push(`${namespace}: ${table}.${column} contains cleartext`);
    }
    const vec = blobColumnSealed(db, "vectors", "embedding");
    if (!vec.sealed) findings.push(`${namespace}: vectors.embedding contains a cleartext vector`);
    findings.push(...auditKnowledgeLexicalProjection(db, namespace));
    return findings;
  } finally {
    db.close();
  }
}

function auditKnowledgeLexicalProjection(db, namespace) {
  if (!tableExists(db, "chunk_lexical_index")) return [];
  const findings = [];
  const columns = ["text", "exact_text"].filter((column) =>
    columnExists(db, "chunk_lexical_index", column),
  );
  if (columns.length === 0) return findings;
  const rows = db
    .prepare(
      `SELECT ${columns.map((column) => quoteIdent(column)).join(", ")} FROM chunk_lexical_index`,
    )
    .all();
  for (const column of columns) {
    const secretLabels = new Set();
    for (const row of rows) {
      const value = row[column];
      if (typeof value !== "string" || value.length === 0) continue;
      for (const label of scanForSecretFindings(value)) secretLabels.add(label);
    }
    if (secretLabels.size > 0) {
      findings.push(
        `${namespace}: chunk_lexical_index.${column} contains unredacted secret material (${[
          ...secretLabels,
        ].join(", ")})`,
      );
    }
  }
  return findings;
}

function auditKnowledgeEncryption(stateDir) {
  const id = "local-knowledge-encryption";
  const title = "Encrypted Local Knowledge content";
  const stores = listKnowledgeDbs(stateDir);
  if (stores.length === 0) return skip(id, title, "no Local Knowledge store present");
  const findings = stores.flatMap((s) => auditOneKnowledgeStore(s.namespace, s.dbPath));
  if (findings.length > 0) return fail(id, title, findings);
  return pass(id, title, [
    `${stores.length} Local Knowledge store(s) seal configured content columns at rest (marker + sealed key probe + scope verified); plaintext lexical FTS projection remains reconstructive residual data and was scanned for secret-shaped material`,
  ]);
}

// ── Class 6: protected Evidence / Quality-Intelligence artifacts ──────────────────────────────
const TRAILING_PLACEHOLDER_PUNCTUATION = new Set([".", ",", ";", ")", "}"]);

// Strips trailing punctuation one character at a time instead of via `/[.,;)}]+$/` (SonarCloud
// S8786): that pattern is unanchored at the start, so on a long run of matching characters that
// never reaches the true end of the string (e.g. a secret value followed by other content), the
// engine backtracks the run one character at a time from every position within it, giving O(n²)
// work. A manual scan from the end can't backtrack at all and is O(n).
function stripTrailingPlaceholderPunctuation(value) {
  let end = value.length;
  while (end > 0 && TRAILING_PLACEHOLDER_PUNCTUATION.has(value[end - 1])) end--;
  return value.slice(0, end);
}

function isPlaceholderSafe(value) {
  const trimmed = stripTrailingPlaceholderPunctuation(value.trim());
  return trimmed === REDACTED_PLACEHOLDER || /^(?:true|false|null|\d+)$/iu.test(trimmed);
}

function scanForSecretFindings(text) {
  const findings = [];
  for (const { label, re } of SECRET_SHAPE_PATTERNS) {
    re.lastIndex = 0;
    if (re.test(text)) findings.push(label);
  }
  for (const pattern of SECRET_VALUE_PATTERNS) {
    for (const re of pattern.res) {
      re.lastIndex = 0;
      for (const match of text.matchAll(re)) {
        const value = match[pattern.valueGroup ?? 2];
        if (typeof value === "string" && !isPlaceholderSafe(value)) findings.push(pattern.label);
      }
    }
  }
  return [...new Set(findings)];
}

function isTextArtifact(path) {
  return /\.(?:json|jsonl|txt|vault)$/u.test(path) || path.includes(QI_QUARANTINED_MANIFEST_MARKER);
}

function scanForSecrets(path) {
  const text = readFileSync(path, "utf8");
  return scanForSecretFindings(text);
}

function collectArtifacts(stateDir) {
  const evidenceDir = join(stateDir, EVIDENCE_SUBDIR);
  const artifacts = {
    evidence: [],
    toolResults: [],
    qi: [],
    qiQuarantined: [],
    qiRetentionAudit: [],
    candidates: [],
    qiCompanions: [],
    pe: [],
    figmaSnapshots: [],
    figmaManagement: [],
    figmaSideFiles: [],
    figmaVault: undefined,
    symlinks: [],
  };
  if (!existsSync(evidenceDir)) return artifacts;
  const evidenceSymlink = firstSymlinkInPath(stateDir, EVIDENCE_SUBDIR);
  if (evidenceSymlink !== undefined) {
    artifacts.symlinks.push(evidenceSymlink);
    return artifacts;
  }
  collectEvidenceTree(evidenceDir, EVIDENCE_SUBDIR, artifacts);
  collectKnownSubtree(
    join(evidenceDir, TOOL_RESULTS_SUBDIR),
    `${EVIDENCE_SUBDIR}/${TOOL_RESULTS_SUBDIR}`,
    artifacts,
    collectToolResultTree,
  );
  collectKnownSubtree(
    join(evidenceDir, PE_SUBDIR),
    `${EVIDENCE_SUBDIR}/${PE_SUBDIR}`,
    artifacts,
    collectPeTree,
  );
  collectKnownSubtree(
    join(evidenceDir, QI_SUBDIR),
    `${EVIDENCE_SUBDIR}/${QI_SUBDIR}`,
    artifacts,
    collectQiTree,
  );
  collectFigmaVault(stateDir, artifacts);
  return artifacts;
}

function collectFigmaVault(stateDir, artifacts) {
  const figmaVaultRel = `${EVIDENCE_SUBDIR}/${FIGMA_SUBDIR}/${FIGMA_VAULT}`;
  const figmaVault = join(stateDir, figmaVaultRel);
  const symlink = firstSymlinkInPath(stateDir, figmaVaultRel);
  if (symlink !== undefined) {
    artifacts.symlinks.push(symlink);
  } else if (existsSync(figmaVault)) {
    artifacts.figmaVault = figmaVault;
  }
}

function collectKnownSubtree(abs, rel, artifacts, collector) {
  if (!existsSync(abs)) return;
  const stat = lstatSync(abs);
  if (stat.isSymbolicLink()) {
    artifacts.symlinks.push(abs);
    return;
  }
  if (stat.isDirectory()) collector(abs, rel, artifacts);
}

function collectEvidenceTree(dir, relDir, artifacts) {
  for (const name of readdirSync(dir)) {
    const abs = join(dir, name);
    const stat = lstatSync(abs);
    if (stat.isSymbolicLink()) {
      artifacts.symlinks.push(abs);
      continue;
    }
    if (stat.isDirectory()) continue;
    if (
      stat.isFile() &&
      relDir === EVIDENCE_SUBDIR &&
      name.endsWith(".json") &&
      !name.endsWith(".lock")
    ) {
      artifacts.evidence.push(abs);
    }
  }
}

function collectPeTree(dir, relDir, artifacts) {
  for (const name of readdirSync(dir)) {
    const abs = join(dir, name);
    const stat = lstatSync(abs);
    if (stat.isSymbolicLink()) {
      artifacts.symlinks.push(abs);
      continue;
    }
    if (stat.isFile() && name.endsWith(".pe.json")) artifacts.pe.push(abs);
    else if (stat.isDirectory()) collectPeTree(abs, `${relDir}/${name}`, artifacts);
  }
}

function collectToolResultTree(dir, relDir, artifacts) {
  for (const name of readdirSync(dir)) {
    const abs = join(dir, name);
    const stat = lstatSync(abs);
    if (stat.isSymbolicLink()) {
      artifacts.symlinks.push(abs);
      continue;
    }
    if (stat.isDirectory()) collectToolResultTree(abs, `${relDir}/${name}`, artifacts);
    else if (stat.isFile() && name.endsWith(TOOL_RESULT_ARTIFACT_SUFFIX)) {
      artifacts.toolResults.push(abs);
    }
  }
}

function collectQiTree(dir, relDir, artifacts) {
  for (const name of readdirSync(dir)) {
    const abs = join(dir, name);
    const stat = lstatSync(abs);
    if (stat.isSymbolicLink()) {
      artifacts.symlinks.push(abs);
      continue;
    }
    if (stat.isDirectory()) collectQiDirectory(name, abs, relDir, artifacts);
    else if (stat.isFile()) collectQiFile(name, abs, artifacts);
  }
}

function collectQiDirectory(name, abs, relDir, artifacts) {
  if (name === FIGMA_SNAPSHOT_SUBDIR || relDir.includes(`/${FIGMA_SNAPSHOT_SUBDIR}`)) {
    collectFigmaSideFiles(abs, `${relDir}/${name}`, artifacts);
  }
}

function collectQiFile(name, abs, artifacts) {
  if (name.endsWith(".figma-snapshot.management.json")) artifacts.figmaManagement.push(abs);
  else if (name.endsWith(".figma-snapshot.json")) artifacts.figmaSnapshots.push(abs);
  else if (name.includes(QI_QUARANTINED_MANIFEST_MARKER)) artifacts.qiQuarantined.push(abs);
  else if (name === QI_RETENTION_AUDIT_FILE) artifacts.qiRetentionAudit.push(abs);
  else if (name.endsWith(".qi.json")) artifacts.qi.push(abs);
  else if (name.endsWith(".candidates.json")) artifacts.candidates.push(abs);
  else if (name.endsWith(".json")) artifacts.qiCompanions.push(abs);
}

function collectFigmaSideFiles(dir, relDir, artifacts) {
  for (const name of readdirSync(dir)) {
    const abs = join(dir, name);
    const stat = lstatSync(abs);
    if (stat.isSymbolicLink()) {
      artifacts.symlinks.push(abs);
      continue;
    }
    if (stat.isDirectory()) collectFigmaSideFiles(abs, `${relDir}/${name}`, artifacts);
    else if (stat.isFile()) artifacts.figmaSideFiles.push(abs);
  }
}

function checkArtifactProtection(stateDir, path, findings) {
  const rel = relative(stateDir, path);
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) {
    findings.push(`${rel} is a symbolic link (refusing to read Keiko-owned artifact)`);
    return false;
  }
  if (!stat.isFile()) {
    findings.push(`${rel} is not a regular file`);
    return false;
  }
  if (process.platform !== "win32" && looseModeFromStat(stat)) {
    findings.push(`${rel} is ${octalFromStat(stat)} (expected 0o600)`);
  }
  if (isTextArtifact(path)) {
    const leaks = scanForSecrets(path);
    if (leaks.length > 0)
      findings.push(`${rel} contains unredacted secret material (${leaks.join(", ")})`);
  }
  return true;
}

function sha256OfJson(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function sha256OfBytes(value) {
  return createHash("sha256").update(value).digest("hex");
}

function canonical(value) {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const entries = Object.keys(value)
    .sort((left, right) => left.localeCompare(right))
    .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`);
  return `{${entries.join(",")}}`;
}

function sha256OfCanonicalJson(value) {
  return createHash("sha256").update(canonical(value), "utf8").digest("hex");
}

function checkQiTamperEvidence(stateDir, qiPaths, findings) {
  for (const path of qiPaths) {
    findings.push(...qiIntegrityFindings(stateDir, path));
  }
}

function qiIntegrityFindings(stateDir, path) {
  const manifest = readJsonFile(path);
  const rel = relative(stateDir, path);
  if (manifest === undefined) return [`${rel} is not valid JSON`];
  if (typeof manifest.integrityHashes !== "object" || manifest.integrityHashes === null) {
    return [`${rel} is missing integrity hashes`];
  }
  return [...requiredQiHashFindings(rel, manifest), ...optionalQiHashFindings(rel, manifest)];
}

function requiredQiHashFindings(rel, manifest) {
  return ["findings", "exports", "evidenceRefs"].flatMap((field) => {
    const expected = sha256OfJson(Array.isArray(manifest[field]) ? manifest[field] : []);
    return manifest.integrityHashes[field] === expected
      ? []
      : [`${rel} integrity hash mismatch for ${field}`];
  });
}

function optionalQiHashFindings(rel, manifest) {
  return ["atomFingerprints", "coverageMatrix", "sourceFingerprints"].flatMap((field) => {
    if (manifest[field] === undefined) return [];
    const expected = sha256OfJson(manifest[field]);
    return manifest.integrityHashes[field] === expected
      ? []
      : [`${rel} integrity hash mismatch for ${field}`];
  });
}

function checkPromptEnhancementIntegrity(stateDir, pePaths, findings) {
  for (const path of pePaths) {
    const manifest = readJsonFile(path);
    const rel = relative(stateDir, path);
    if (manifest === undefined) {
      findings.push(`${rel} is not valid JSON`);
      continue;
    }
    if (typeof manifest.integrityHashes !== "object" || manifest.integrityHashes === null) {
      findings.push(`${rel} is missing integrity hashes`);
      continue;
    }
    const record = { ...manifest };
    delete record.integrityHashes;
    const expected = {
      enhancedOutput: sha256OfJson({
        enhancedPromptId: manifest.enhancedPromptId,
        enhancedPromptTextRedacted: manifest.enhancedPromptTextRedacted,
      }),
      appliedRules: sha256OfJson({
        appliedSafetyRules: manifest.appliedSafetyRules,
        appliedGroundingDirectives: manifest.appliedGroundingDirectives,
        assumptions: manifest.assumptions,
      }),
      candidateScores: sha256OfJson(manifest.candidateScores),
      candidateRejections: sha256OfJson(manifest.candidateRejections),
      record: sha256OfJson(record),
    };
    for (const [field, hash] of Object.entries(expected)) {
      if (manifest.integrityHashes[field] !== hash) {
        findings.push(`${rel} integrity hash mismatch for ${field}`);
      }
    }
  }
}

function isSafeRelativePath(value) {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    !value.startsWith("/") &&
    !value.split(/[\\/]/u).includes("..")
  );
}

function checkFigmaSnapshotIntegrity(stateDir, snapshotPaths, findings) {
  for (const path of snapshotPaths) {
    findings.push(...figmaSnapshotFindings(stateDir, path));
  }
}

function figmaSnapshotFindings(stateDir, path) {
  const rel = relative(stateDir, path);
  const manifest = readJsonFile(path);
  if (manifest === undefined) return [`${rel} is not valid JSON`];
  const runId = typeof manifest.runId === "string" ? manifest.runId : undefined;
  if (runId === undefined) return [`${rel} is missing runId`];
  return [
    ...figmaSnapshotMetadataFindings(rel, manifest),
    ...figmaScreenFindings(stateDir, rel, runId, manifest.screens),
    ...figmaArtifactHashFindings(rel, manifest),
  ];
}

function figmaSnapshotMetadataFindings(rel, manifest) {
  return typeof manifest.integrityHash === "string" && manifest.integrityHash.length > 0
    ? []
    : [`${rel} is missing snapshot integrity metadata`];
}

function figmaScreenFindings(stateDir, rel, runId, screens) {
  if (!Array.isArray(screens)) return [];
  return screens.flatMap((screen) =>
    typeof screen === "object" && screen !== null
      ? oneFigmaScreenFindings(stateDir, rel, runId, screen)
      : [],
  );
}

function oneFigmaScreenFindings(stateDir, rel, runId, screen) {
  const findings = [];
  if (typeof screen.integrityHash !== "string" || screen.integrityHash.length === 0) {
    findings.push(`${rel} screen ${String(screen.screenId ?? "?")} is missing integrity metadata`);
  }
  if (typeof screen.image === "object" && screen.image !== null) {
    findings.push(...figmaImageFindings(stateDir, rel, runId, screen));
  }
  return findings;
}

function figmaImageFindings(stateDir, rel, runId, screen) {
  const image = screen.image;
  const imageRelativePath = image.relativePath ?? image.path;
  if (!isSafeRelativePath(imageRelativePath)) {
    return [`${rel} screen ${String(screen.screenId ?? "?")} has an unsafe image side-file path`];
  }
  const imageRelPath = `${EVIDENCE_SUBDIR}/${QI_SUBDIR}/${FIGMA_SNAPSHOT_SUBDIR}/${runId}/${imageRelativePath}`;
  const symlink = firstSymlinkInPath(stateDir, imageRelPath);
  if (symlink !== undefined) return [symlinkFinding(stateDir, symlink)];
  const imagePath = join(stateDir, imageRelPath);
  return imageFileFindings(stateDir, imagePath, image);
}

function imageFileFindings(stateDir, imagePath, image) {
  const rel = relative(stateDir, imagePath);
  const stat = lstatSync(imagePath, { throwIfNoEntry: false });
  if (stat === undefined) return [`${rel} is missing`];
  if (stat.isSymbolicLink()) {
    return [symlinkFinding(stateDir, imagePath)];
  }
  if (!stat.isFile()) return [`${rel} is not a regular file`];
  const bytes = readFileSync(imagePath);
  return [
    ...(typeof image.byteLength === "number" && bytes.byteLength !== image.byteLength
      ? [`${rel} byteLength does not match snapshot metadata`]
      : []),
    ...(typeof image.sha256 === "string" && sha256OfBytes(bytes) !== image.sha256
      ? [`${rel} sha256 does not match snapshot metadata`]
      : []),
  ];
}

function figmaArtifactHashFindings(rel, manifest) {
  const artifactHashes =
    typeof manifest.artifactHashes === "object" && manifest.artifactHashes !== null
      ? manifest.artifactHashes
      : {};
  return ["links", "tokens", "metrics"].flatMap((field) =>
    figmaOneArtifactHashFindings(rel, manifest, artifactHashes, field),
  );
}

function figmaOneArtifactHashFindings(rel, manifest, artifactHashes, field) {
  if (manifest[field] === undefined) return [];
  if (artifactHashes[field] === undefined) {
    return [`${rel} ${field} artifact is present without its artifact hash`];
  }
  return artifactHashes[field] === sha256OfCanonicalJson(manifest[field])
    ? []
    : [`${rel} ${field} artifact hash mismatch`];
}

function checkFigmaVault(stateDir, figmaVault, findings) {
  const rel = relative(stateDir, figmaVault);
  const stat = lstatSync(figmaVault);
  if (stat.isSymbolicLink()) {
    findings.push(`${rel} is a symbolic link (refusing to read Keiko-owned artifact)`);
    return;
  }
  if (process.platform !== "win32" && looseModeFromStat(stat)) {
    findings.push(`${rel} is ${octalFromStat(stat)} (expected 0o600)`);
  }
  if (!readFileSync(figmaVault, "utf8").trim().startsWith(SEALED_STRING_PREFIX)) {
    findings.push(`${rel} is not a sealed Figma token envelope`);
  }
}

function auditEvidence(stateDir) {
  const id = "evidence-qi";
  const title = "Protected Evidence / Quality-Intelligence artifacts";
  const a = collectArtifacts(stateDir);
  const total =
    a.evidence.length +
    a.toolResults.length +
    a.qi.length +
    a.qiQuarantined.length +
    a.qiRetentionAudit.length +
    a.candidates.length +
    a.qiCompanions.length +
    a.pe.length +
    a.figmaSnapshots.length +
    a.figmaManagement.length +
    a.figmaSideFiles.length +
    a.symlinks.length +
    (a.figmaVault ? 1 : 0);
  if (total === 0) return skip(id, title, "no Evidence / QI artifacts present");
  const findings = [];
  for (const path of a.symlinks) {
    findings.push(
      `${relative(stateDir, path)} is a symbolic link (refusing to read Keiko-owned artifact)`,
    );
  }
  for (const path of [
    ...a.evidence,
    ...a.toolResults,
    ...a.qi,
    ...a.qiQuarantined,
    ...a.qiRetentionAudit,
    ...a.candidates,
    ...a.qiCompanions,
    ...a.pe,
    ...a.figmaSnapshots,
    ...a.figmaManagement,
    ...a.figmaSideFiles,
  ]) {
    checkArtifactProtection(stateDir, path, findings);
  }
  checkQiTamperEvidence(stateDir, a.qi, findings);
  checkPromptEnhancementIntegrity(stateDir, a.pe, findings);
  checkFigmaSnapshotIntegrity(stateDir, a.figmaSnapshots, findings);
  if (a.figmaVault) checkFigmaVault(stateDir, a.figmaVault, findings);
  if (findings.length > 0) return fail(id, title, findings);
  return pass(id, title, [
    `${a.evidence.length} evidence manifest(s), ${a.toolResults.length} tool-result artifact(s), ${a.qi.length} QI manifest(s), ${a.qiQuarantined.length} quarantined QI manifest(s), ${a.qiRetentionAudit.length} QI retention audit file(s), ${a.candidates.length} candidate artifact(s), ${a.pe.length} PE manifest(s), ${a.figmaSnapshots.length} Figma snapshot record(s), ${a.figmaSideFiles.length} Figma side-file(s)` +
      `${a.figmaVault ? ", 1 sealed Figma token vault" : ""} are owner-only and redacted where text-bearing; QI/PE hashes and Figma image side-file hashes were verified`,
  ]);
}

function collectRuntimeIntegrityResidue(stateDir) {
  const findings = [];
  walk(
    stateDir,
    "",
    (_abs, rel, name) => {
      if (/\.db(?:-wal|-shm)?\.corrupt\./u.test(name)) {
        findings.push(`${rel} is an unresolved quarantined SQLite artifact`);
      }
      if (name.endsWith(".diagnostic.json") && /\.db(?:-wal|-shm)?\.corrupt\./u.test(name)) {
        findings.push(`${rel} is a SQLite quarantine diagnostic record`);
      }
      if (name.includes(QI_QUARANTINED_MANIFEST_MARKER)) {
        findings.push(`${rel} is an unresolved quarantined QI manifest`);
      }
      if (rel.startsWith(`${RETIRED_CODE_INTELLIGENCE_SUBDIR}/`)) {
        findings.push(
          `${rel} is a retired plaintext code-intelligence index artifact (delete it; the index is in-process only)`,
        );
      }
    },
    () => undefined,
  );
  return findings;
}

function auditRuntimeIntegrity(stateDir) {
  const id = "runtime-integrity";
  const title = "Runtime store integrity residue";
  const findings = collectRuntimeIntegrityResidue(stateDir);
  if (findings.length > 0) return fail(id, title, findings);
  return pass(id, title, ["no unresolved DB or QI quarantine artifacts were found"]);
}

// ── Class 8: closed-grammar, bounded support and Activity Log manifest stores ───────────────────
// Every store is a body-free artifact over the Activity Log (control state, a canonical support
// report, derived metadata), never a copy of raw event content, so — like the rest of this
// auditor, which never decrypts content — this class checks SHAPE (closed file-name grammar) and
// BOUND (the contract's own stated byte ceiling) rather than content. `rules` is tried in order;
// the first matching pattern's maxBytes applies (undefined means the grammar states no bound for
// that file kind, e.g. a claim).
const SUPPORT_INCIDENT_RULES = [
  { pattern: SUPPORT_INCIDENT_FILE_PATTERN, maxBytes: MAX_SUPPORT_INCIDENT_RECORD_BYTES },
  { pattern: SUPPORT_INCIDENT_FINGERPRINT_CLAIM_PATTERN, maxBytes: undefined },
  { pattern: { test: isSlotClaim }, maxBytes: undefined },
];
const SUPPORT_REPORT_RULES = [
  { pattern: SUPPORT_REPORT_FILE_PATTERN, maxBytes: MAX_SUPPORT_REPORT_BYTES },
  { pattern: SUPPORT_REPORT_STAGE_PATTERN, maxBytes: MAX_SUPPORT_REPORT_BYTES },
];
const ACTIVITY_LOG_MANIFEST_RULES = [
  { pattern: ACTIVITY_LOG_MANIFEST_FILE_PATTERN, maxBytes: MAX_SEGMENT_MANIFEST_BYTES },
];

function matchingGrammarRule(name, rules) {
  return rules.find((rule) => rule.pattern.test(name));
}

function auditClosedGrammarStore(stateDir, subdir, rules, findings) {
  const dir = join(stateDir, subdir);
  if (!existsSync(dir)) return;
  const symlink = firstSymlinkInPath(stateDir, subdir);
  if (symlink !== undefined) {
    findings.push(symlinkFinding(stateDir, symlink));
    return;
  }
  for (const name of readdirSync(dir)) {
    const abs = join(dir, name);
    const rel = `${subdir}/${name}`;
    const stat = lstatSync(abs);
    if (stat.isSymbolicLink()) {
      findings.push(symlinkFinding(stateDir, abs));
      continue;
    }
    if (!stat.isFile()) {
      findings.push(`${rel} is not a regular file`);
      continue;
    }
    const rule = matchingGrammarRule(name, rules);
    if (rule === undefined) {
      findings.push(`${rel} does not match the closed grammar (foreign or malformed file name)`);
      continue;
    }
    if (rule.maxBytes !== undefined && stat.size > rule.maxBytes) {
      findings.push(`${rel} is ${stat.size} bytes (expected at most ${rule.maxBytes})`);
    }
  }
}

function auditObservabilityStores(stateDir) {
  const id = "observability-stores";
  const title = "Support incidents, support reports and Activity Log manifests";
  const stores = [SUPPORT_INCIDENT_SUBDIR, SUPPORT_REPORT_SUBDIR, ACTIVITY_LOG_MANIFESTS_SUBDIR];
  if (!stores.some((subdir) => existsSync(join(stateDir, subdir)))) {
    return skip(id, title, "no store is present");
  }
  const findings = [];
  auditClosedGrammarStore(stateDir, SUPPORT_INCIDENT_SUBDIR, SUPPORT_INCIDENT_RULES, findings);
  auditClosedGrammarStore(stateDir, SUPPORT_REPORT_SUBDIR, SUPPORT_REPORT_RULES, findings);
  auditClosedGrammarStore(
    stateDir,
    ACTIVITY_LOG_MANIFESTS_SUBDIR,
    ACTIVITY_LOG_MANIFEST_RULES,
    findings,
  );
  if (findings.length > 0) return fail(id, title, findings);
  return pass(id, title, ["every file matches its store's closed grammar and stated byte bound"]);
}

// Runs every confidentiality-class check over `stateDir`. The overall result is ok unless a class
// fails; a skipped class (an absent store) never fails the audit.
export function auditLocalState(stateDir) {
  if (!existsSync(stateDir) || !lstatSync(stateDir).isDirectory()) {
    return {
      ok: false,
      stateDir,
      classes: [fail("state-directory", "State directory", [`not a directory: ${stateDir}`])],
    };
  }
  const classes = [
    auditCredentials(stateDir),
    auditFileModes(stateDir),
    auditEditorHotExit(stateDir),
    auditMemoryEncryption(stateDir),
    auditKnowledgeEncryption(stateDir),
    auditEvidence(stateDir),
    auditRuntimeIntegrity(stateDir),
    auditObservabilityStores(stateDir),
  ];
  return { ok: classes.every((c) => c.status !== "fail"), stateDir, classes };
}

// Exported solely for direct, fast regression and canonical-parity tests — not part of the
// module's operational surface.
export const _testables = Object.freeze({
  isAtlassianConnectorProvider,
  isPlaceholderSafe,
  safeAtlassianDisplayName,
});
