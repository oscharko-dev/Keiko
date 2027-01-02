// Public barrel for @oscharko-dev/keiko-security. Re-exports every shared primitive so callers
// can `import { redact, GatewayError, assertValidRunId, sha256Hex } from "@oscharko-dev/keiko-security"`
// without knowing which sub-module owns the symbol. Subpath imports (`./errors/gateway`, etc.) are
// available for callers who want to pull in a narrower surface — both flat and subpath imports
// resolve to the same module instance.

export { KEIKO_SECURITY_VERSION } from "./version.js";

export {
  CONTENT_REDACTION_ENV,
  redactContent,
  resolveContentRedactionPolicy,
  type ContentRedactionSetting,
  type ResolvedContentRedactionPolicy,
} from "./content-redaction.js";

export {
  bindProcessScope,
  createProcessScope,
  currentProcessId,
  currentProcessScopeKind,
  currentProcessScopeObservation,
  fileDescriptorOwnerUid,
  isProcessId,
  isProcessAlive,
  processFileOwnerUid,
  processLiveness,
  readProcessNamespaceIds,
} from "./process-scope.js";
export type {
  ProcessLiveness,
  ProcessScope,
  ProcessScopeKind,
  ProcessScopePort,
  ProcessScopeObservation,
} from "./process-scope.js";
export { createNativeProcessScope } from "./native-process-scope.js";

export {
  redact,
  containsCredentialShape,
  createAuditRedactor,
  deepRedactStrings,
  distinctiveSecrets,
  type DeepRedactOptions,
  isCredentialKeyName,
  objectContainsCredentialKey,
  REDACTION_PLACEHOLDER,
  redactCredentialShapes,
  redactSecretLiterals,
} from "./redaction.js";
export {
  createSecretSpellingStreamRedactor,
  SecretSpellingOverflowError,
  UnsupportedSecretSpellingError,
  type SecretSpellingStreamRedactor,
} from "./redaction-spelling.js";

export { assertValidRunId } from "./runid.js";

export type { EnvSource } from "./secrets.js";
export { isKeikoApiKeyEnvName, keikoApiKeySecretValues } from "./secrets.js";

export { canonicalise, sha256Hex, sha256Base64 } from "./hashing.js";

export { sealString, openString, sealBytes, openBytes, isSealed } from "./secretbox.js";

// Shared filesystem-hardening primitives (0o700 dirs / 0o600 files) — one owner for the store/vault
// packages that previously each carried a private copy [GEN-MAINT-COUPLING-005].
export type {
  OpenSafeArtifactFileOptions,
  ReplaceSafeArtifactFileOptions,
  SafeArtifactClass,
  SafeArtifactArchiveResult,
  SafeArtifactDirectoryEntryOptions,
  SafeArtifactFileFailureKind,
  SafeArtifactOpenMode,
  SafeArtifactContainmentAssurance,
  SafeArtifactDurabilityAssurance,
  SafeArtifactPermissionAssurance,
  SafeArtifactPublicationEntry,
  SafeArtifactPublicationOptions,
  SafeArtifactPublicationResult,
  SafeArtifactRecoveryOptions,
  SafeArtifactRecoveryResult,
  SafeArtifactReceiptOptions,
} from "./fs-hardening.js";
export {
  DIR_MODE,
  FILE_MODE,
  MAX_SAFE_ARTIFACT_RECOVERY_ENTRY_BYTES,
  MAX_SAFE_ARTIFACT_RECOVERY_PUBLICATION_BYTES,
  SAFE_ARTIFACT_CLASSES,
  SAFE_ARTIFACT_FILE_FAILURE_KINDS,
  SafeArtifactFileError,
  archiveSafeArtifactFile,
  acknowledgeSafeArtifactFileSet,
  ensureDirHardened,
  chmodIfPresent,
  openSafeArtifactFile,
  publishSafeArtifactFileSet,
  recoverSafeArtifactFileSet,
  removeSafeArtifactFile,
  replaceSafeArtifactFile,
  safeArtifactContainmentAssurance,
  safeArtifactPermissionAssurance,
  safeArtifactPublicationSlot,
  verifySafeArtifactFileDescriptor,
} from "./fs-hardening.js";

// Shared Windows-gated atomic-publish rename [issue #3352]. Same owner as fs-hardening so CLI,
// server, vault, and evidence cannot drift onto a private retry loop.
export type {
  AtomicPublishRenameFn,
  AtomicPublishRenameOptions,
  CwdOutsideTreeOptions,
} from "./fs-atomic-rename.js";
export {
  WINDOWS_ATOMIC_RENAME_BACKOFF_MS,
  WINDOWS_ATOMIC_RENAME_RETRY_CODES,
  WINDOWS_ATOMIC_RENAME_STATE_FILE_BACKOFF_MS,
  atomicPublishRename,
  atomicPublishTreeSwap,
  withCwdOutsideTree,
} from "./fs-atomic-rename.js";

// Shared, bounded macOS Keychain key tier — one owner for the vault surfaces that previously each
// carried a private copy of the same unbounded `security` spawn [GEN-MAINT-COUPLING-006].
export type { MacosKeychainOptions, MacosKeychainRead } from "./macos-keychain.js";
export {
  KEYCHAIN_SPAWN_TIMEOUT_MS,
  readMacosKeychainSecret,
  writeMacosKeychainSecret,
} from "./macos-keychain.js";

// Shared, fs-agnostic SQLite corruption classifier — the pure subset lifted out of the per-store db
// lifecycles [GEN-DUP-SEMANTIC-019 / GEN-DUP-NEAR-002].
export type { SqliteErrorLike, SqliteErrorUnwrap } from "./sqlite-corruption.js";
export { isStorageFullError, isStorageReadOnlyError } from "./storage-full.js";
export {
  SqliteQuickCheckError,
  sqliteErrorLike,
  sqliteErrorText,
  isSqliteCorruptionError,
  errorRecord,
} from "./sqlite-corruption.js";

// Content-free activity-log seam for this package (ADR-0019, w4a-security-log-port) — independent
// of `keiko-local-knowledge`'s `KnowledgeLogSink`. Wired into `readMacosKeychainSecret`,
// `createShardedLocalSecretVault`'s shard reads, and `LocalSecretVault.setMany`. The composition
// root supplies the real sink.
export type { SecurityLogEvent, SecurityLogSink } from "./log-port.js";
export {
  emitSecurityLogEvent,
  bindSecurityLogCorrelation,
  nullSecurityLogSink,
  unwiredSecurityLogSink,
  securityErrorKind,
  startSecurityLogTimer,
} from "./log-port.js";
// The bounded Java parser's worker starts and retirements (#4212); the server installs its sink,
// and the real launch starts the first worker once it listens.
export { installJavaParserLogSink, prewarmJavaParserWorker } from "./redaction-java-parser.js";

// Prompt Enhancer authoritative injection / unsafe-content detector (#1313, ADR-0044 §1/§5).
export type {
  PromptInjectionSignalCode,
  PromptInjectionSeverity,
  PromptInjectionSignal,
} from "./promptInjection.js";
export {
  PROMPT_INJECTION_SIGNAL_CODES,
  isPromptInjectionSignalCode,
  detectPromptInjectionSignals,
  containsRedactableSecret,
  hasCriticalInjectionSignal,
} from "./promptInjection.js";

// The rule-override floor memory capture applies before anything is stored (#4205 L5).
export { requestsRuleOverride } from "./rule-override-request.js";

export { environmentVariableNames, environmentVariableValue } from "./process-environment.js";

// The ONE trusted Windows system-directory decision, shared with keiko-tools (PR #3354 review):
// keiko-tools depends on keiko-security, never the reverse, so this is the only layer both the
// cscript/powershell helpers here and the cmd.exe/taskkill.exe resolution there can reach.
export {
  DEFAULT_WINDOWS_SYSTEM_ROOT,
  WINDOWS_CMD_METACHARACTER_SOURCE,
  resolveWindowsPowerShellExecutable,
  resolveWindowsSystemBinary,
  resolveWindowsSystemDirectory,
  resolveWindowsSystemExecutable,
  sameWindowsSystemDirectoryIdentity,
  WindowsSystemBinaryMissingError,
  WindowsSystemDirectoryError,
} from "./windows-system-directory.js";
export type {
  WindowsBinaryExistsCheck,
  WindowsSystemDirectoryIdentityCheck,
} from "./windows-system-directory.js";
// Windows facts and actions that need the inbox PowerShell host, each bounded as a host start plus
// its own work (#4358): the tracked UI's command line, and the command that opens a browser.
export {
  WINDOWS_PROCESS_IDENTITY_TIMEOUT_MS,
  readWindowsProcessCommandLine,
} from "./windows-process-identity.js";
export type { WindowsProcessIdentityOptions } from "./windows-process-identity.js";
export { readAppContainerDirectories } from "./windows-appcontainer-directory-read.js";
export {
  resolveWindowsUrlOpener,
  WINDOWS_URL_OPENER_SUCCESS_STATUS,
  WINDOWS_URL_OPENER_TIMEOUT_MS,
} from "./windows-url-opener.js";
export {
  BROWSER_HANDOFF_DIRECTORY_NAME,
  BrowserOpenerError,
  startBrowserOpener,
  browserOpenerExitFailure,
  browserHandoffUrl,
  deliverBrowserHandoff,
  BROWSER_HANDOFF_PAGE_TTL_MS,
  isBrowserHandoffPageName,
  startBrowserHandoffSweeper,
  sweepBrowserHandoffPages,
  writeBrowserHandoffPage,
  type BrowserHandoffPageOptions,
  type BrowserOpenerFailure,
} from "./browser-handoff-page.js";
export {
  MACOS_URL_OPENER_TIMEOUT_MS,
  resolveMacUrlOpener,
  type MacBrowserApp,
  type MacUrlOpener,
} from "./macos-url-opener.js";
export {
  currentWindowsVaultCustody,
  secureWindowsVaultDirectory,
} from "./windows-vault-custody.js";
export type { WindowsVaultCustodyOutcome } from "./windows-vault-custody.js";
export {
  windowsCreationUnavailable,
  windowsHostResourcesExhausted,
} from "./windows-process-creation.js";
export {
  askWindowsPowerShellAgain,
  forgetWindowsPowerShellForTest,
  windowsPowerShellHost,
  type WindowsPowerShellHost,
} from "./windows-powershell-host.js";
export {
  emitWindowsProgramUnavailable,
  NO_POWERSHELL_MODULE_SEARCH,
  runBoundedPowerShellProgram,
  runBoundedPowerShellProgramAsync,
  setWindowsProgramObserver,
  watchSilentWindowsPowerShell,
  windowsModuleImport,
  windowsProgramDidNotRun,
  windowsHostNeverAnswered,
  windowsHostStillStarting,
  WindowsProgramHostStartError,
  WindowsProgramNotRunError,
  WindowsProgramWorkTimeoutError,
} from "./windows-powershell-program.js";
export type {
  BoundedPowerShellResult,
  BoundedPowerShellRun,
  ConstrainedPowerShellProgram,
  WindowsProgramObserver,
} from "./windows-powershell-program.js";
export {
  detachUnconfirmedWindowsProgram,
  waitForWindowsProgramStart,
  WINDOWS_PROGRAM_START_MS,
  type WindowsProgramStart,
} from "./windows-program-start.js";
export type { WindowsBrowserApp, WindowsUrlOpener } from "./windows-url-opener.js";
export type {
  WindowsShortcutCommandOptions,
  WindowsShortcutDefinition,
  WindowsShortcutSpawnFn,
} from "./windows-shortcuts.js";
export {
  WINDOWS_SHORTCUT_MAX_BYTES,
  WINDOWS_SHORTCUT_TIMEOUT_MS,
  equivalentWindowsShortcutPath,
  windowsSystemRoot,
  parseWindowsShortcutFallback,
  readWindowsShortcutDefinition,
  runWindowsShortcutCommand,
  windowsShortcutFallbackContent,
  writeWindowsShortcutDefinition,
} from "./windows-shortcuts.js";

export * from "./errors/index.js";
export {
  startTempRecovery,
  tempHandoffFailures,
  makeGitSocketDirectory,
  sweepNpmCopies,
  makeTempDirectory,
  prepareTempDirectory,
  lendTempDirectories,
  forgetTempDirectory,
} from "./temp-ownership.js";
export {
  assertQuickCheckOk,
  duringDataUpgrade,
  setStoredDataObserver,
  type StoredDataObserver,
  type StoredDataWork,
} from "./data-upgrade-notice.js";

export {
  classifyOutboundHost,
  normalizeHost,
  type OutboundTargetClass,
} from "./outbound-address.js";
export {
  checkRegistryLogin,
  registryLoginTransport,
  RegistryLoginRefusal,
  type RegistryLoginNoticeKind,
  type RegistryLoginObserver,
} from "./registry-login.js";
