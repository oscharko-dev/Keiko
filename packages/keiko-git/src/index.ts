// @oscharko-dev/keiko-git — shared git core primitives (ADR: governed git core consolidation).
// One hardened process runner + env, one repository-membership resolution, one failure
// classification. keiko-server consumes these instead of keeping private copies that drift
// apart. keiko-tools imports only the remote-failure classification (its own governed spawn
// surface is a Non-goal per ADR-0115) and keiko-workspace stays spawn-free by design.

export { KEIKO_GIT_VERSION } from "./version.js";

export { machineGitTransport } from "./runner.js";
export type { MachineGitTransport, GitTransportSource } from "./machine-transport.js";
export { gitEnv, networkGitEnv } from "./env.js";
export { HOOKS_OFF_ARGS, HOOKS_OFF_SETTINGS } from "./hooks-off.js";
export { resolveGitExecutable } from "./git-executable.js";
export { HOST_CREDENTIAL_CONFIG_QUERY, hostCredentialConfigArgs } from "./network-credentials.js";
export {
  ambiguousRemoteAuthority,
  classifyWorkspaceRemoteHost,
  isAdmittedPushDestination,
  isHostedGitHubHostname,
  type WorkspaceRemoteHost,
} from "./workspace-remote-host.js";
export {
  GIT_BASE_ARGS,
  createGitConnectorCheckoutRunner,
  createGitConnectorCloneRunner,
  createGitConnectorFetchRunner,
  createGitProcessRunner,
  defaultGitProcessRunner,
  isDefaultGitProcessRunner,
  defaultGitNetworkProcessRunner,
  endGitProcessTreesWith,
  GIT_CHILD_DETACHED,
  ownGitProcessGroup,
  signalGitTree,
  gitFileOnlySyncRunner,
  gitWorktreeWriteRunner,
  gitConnectorTransportSettings,
  gitSubcommand,
} from "./runner.js";
export type {
  GitConnectorTransport,
  GitConnectorTransportSettings,
  GitProcessSpawn,
  GitRunEndReason,
} from "./runner.js";
export type {
  GitProcessOptions,
  GitProcessResult,
  GitProcessRunner,
  GitRefusalClass,
} from "./types.js";
export {
  comparablePath,
  containsPath,
  isSafeGitPositional,
  resolveGitMembership,
  type GitMembershipFailure,
  type GitMembershipResolution,
  type GitMembershipSuccess,
  type GitRepositoryMembership,
} from "./resolve.js";
export {
  GIT_REMOTE_FAILURE_REASONS,
  classifyGitFailure,
  classifyGitRemoteFailure,
  type GitFailureReason,
  type GitRemoteFailureReason,
} from "./classify.js";
export { withoutSignIn } from "./effective-destination.js";
