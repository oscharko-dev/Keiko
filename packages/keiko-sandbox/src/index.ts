// @oscharko-dev/keiko-sandbox — the reusable OS/container egress-isolation strategy (ADR-0043).
//
// keiko-sandbox decides HOW isolated commands are wrapped. Disposable `network: "none"` runs keep
// their single spawn boundary in keiko-tools' exec.ts. Gateway-confined Linux runs use this package's
// internal launcher to own the namespace/relay lifecycle; callers still receive one wrapped command.
// The disposable path remains the shared isolated-execution boundary for the #1202 assured pre-filter
// and the #1204 post-apply verification.

export {
  buildWrappedCommand,
  buildGatewaySeatbeltCommand,
  executionRootSeatbeltEnvironment,
  SEATBELT_DENY_EGRESS_PROFILE,
  DEFAULT_CONTAINER_IMAGE,
  WINDOWS_STEP_SUPERVISOR_COMMAND,
  WINDOWS_STEP_SUPERVISOR_MODE,
} from "./backends.js";
export type { WrappedCommand } from "./backends.js";
export { selectEnforcingBackend, selectGatewayBackend } from "./select.js";
export {
  NATIVE_HOME_DENIED_LOCATIONS,
  NATIVE_OPENSSL_ENV_NAMES,
  nativeHomeDeniedReadRoots,
  nativeOpenSslNodeOptions,
  nativeOpenSslReadRoots,
  nativeToolchainReadRoots,
  NATIVE_BUILD_ENV_NAMES,
  nativeBuildCacheReadRoots,
  nativeBuildCertificateFiles,
  nativeBuildInheritedEnvNames,
  nativeBuildToolReadRoots,
  nativeBuildWrapperReadRoots,
  nativeDeveloperDirectoryReadRoots,
  type NativeBuildCertificateFiles,
  type NativeDeveloperDirectoryDisposition,
  type NativeDeveloperDirectoryRoots,
} from "./native-toolchain-roots.js";
export {
  NATIVE_LINKED_FILES_MAX,
  NATIVE_LINKED_FILE_SCAN_ENTRIES_MAX,
  scanNativeLinkedFiles,
  type NativeLinkedFileScan,
  type NativeLinkedFileScanLimits,
} from "./native-linked-files.js";
export { planIsolatedRun, GATEWAY_UNSUPPORTED_ON_HOST_REASON } from "./plan.js";
export {
  DEBUG_CAPSULE_RUNTIME_MOUNT,
  planStrictDebugCapsule,
  StrictDebugCapsulePlanError,
  type StrictDebugCapsuleInput,
  type StrictDebugCapsulePlan,
  type DebugCapsuleImmutableMount,
} from "./debug-capsule.js";
export { probeBackends, currentPlatform, isExecutableOnPath } from "./probe.js";
export {
  resolveLocalDockerEndpoint,
  LocalDockerEndpointUnavailableError,
  type LocalDockerEndpoint,
} from "./local-docker-endpoint.js";
export {
  attestDarwinGitExecutable,
  resolveDarwinGitExecutable,
  type AttestedDarwinGitExecutable,
} from "./darwin-git.js";
export {
  createRuntimeGatewayConfinement,
  copyRuntimeGatewayConfinement,
  isRuntimeGatewayConfinement,
  buildRuntimeGatewaySeatbeltCommand,
  type RuntimeGatewayConfinement,
  type RuntimeGatewayConfinementInput,
} from "./runtime-gateway.js";
export {
  CLOSED_RUNTIME_LAUNCH_PROFILE,
  LINUX_GATEWAY_DIAGNOSTIC_FD,
  LINUX_GATEWAY_DIAGNOSTIC_FD_ENV,
  PRODUCTION_RUNTIME_QUALIFICATIONS,
  parseLinuxGatewayDiagnosticLine,
  qualificationFromReceipt,
  qualifyLongLivedRuntime,
} from "./runtime.js";
export {
  longLivedRuntimeEgressPolicyDigest,
  planLongLivedRuntimeSandbox,
  planWindowsGatewayRuntimeSandbox,
  verifyLongLivedRuntimeSandboxAttestation,
} from "./runtime-egress.js";
export type {
  LongLivedRuntimeEgressPolicy,
  LongLivedRuntimeSandboxAttestation,
  LongLivedRuntimeSandboxDecision,
  LongLivedRuntimeSandboxRequest,
} from "./runtime-egress.js";
export type {
  LongLivedRuntimeArchitecture,
  LongLivedRuntimeBackend,
  LongLivedRuntimePlatform,
  LongLivedRuntimeQualification,
  RuntimeQualificationReceipt,
  RuntimeQualificationReceiptBinding,
  RuntimeQualificationReceiptResult,
  RuntimeQualificationSidecarDigest,
  RuntimeQualificationTarget,
} from "@oscharko-dev/keiko-contracts/runtime/runtime-qualification";
export type { ClosedRuntimeLaunchProfile, LongLivedRuntimeQualificationResult } from "./runtime.js";
export type {
  BackendAvailability,
  IsolatedRunDecision,
  IsolatedRunNetworkPolicy,
  IsolatedRunPlan,
  NetworkGatewayPolicy,
  NetworkPolicy,
  SandboxAttestation,
  SandboxBackend,
  RuntimeGatewayEgress,
  RuntimeGatewayFilesystem,
  RuntimeGatewayProfile,
} from "./types.js";

export {
  LINUX_GATEWAY_SERVICE_ENV,
  parseRuntimeLoopbackServiceEndpoint,
} from "./runtime-service.js";
export {
  createSandboxMembership,
  sandboxMemberLaunch,
  SANDBOX_MEMBER_FD,
  SANDBOX_MEMBER_SHELL,
  SandboxMembershipUnavailableError,
  type ResourceSamplingSandboxMembership,
  type SandboxMember,
  type SandboxMemberSelf,
  type SandboxMembership,
  type SandboxResourceSample,
} from "./darwin-sandbox-membership.js";
export {
  darwinProcessIdsReader,
  darwinProcessTableReader,
  darwinVerificationProcesses,
  type DarwinVerificationReading,
  parseProcessTable,
  type DarwinProcessIdsReader,
  type ProcessRecord,
  type ProcessTable,
  type ProcessTableExec,
  type ProcessTableReader,
} from "./darwin-process-table.js";
export {
  DescendantSweeper,
  sweepProvesEnd,
  tablesProveNoMember,
  type DescendantSweep,
  type DescendantSweepOptions,
  type DescendantSweepOutcome,
} from "./darwin-descendant-sweep.js";
