// Public barrel for the verification orchestrator layer (ADR-0007 / ADR-0019). Verification reuses
// the keiko-tools command boundary unchanged; this layer adds plan construction, per-command
// resource limits, best-effort memory monitoring, classified+redacted evidence, and audit/CLI/
// Markdown surfaces. Explicit named re-exports, `type` keyword for type-only, double quotes, `.js`.
//
// Asymmetric-surface invariant: package internals that were NOT in the pre-move
// src/verification/index.ts (notably `VERIFICATION_COMMAND_RULES` in orchestrator.ts) stay OFF
// the barrel — consumers either re-host the constant inside the package's own tests via the
// relative path, or compose runVerification, which already wires the rule set. Mirrors the
// keiko-tools (Browser CDP) and keiko-workspace (`nodeWorkspaceFs`) asymmetry pattern.

export type {
  ResourceDimension,
  ResourceLimitDecision,
  ScriptCatalog,
  ScriptMapping,
  VerificationKind,
  VerificationPackageManager,
  VerificationPlan,
  VerificationReport,
  VerificationResourceLimits,
  VerificationResult,
  VerificationStatus,
  VerificationStep,
} from "./types.js";

export { DEFAULT_VERIFICATION_LIMITS } from "./types.js";

export { VERIFICATION_CODES, VerificationError, EmptyPlanError } from "./errors.js";
export type { VerificationCode } from "./errors.js";

export { classifyScripts, detectScripts, scriptTableDigest } from "./detect.js";
export {
  SCRIPT_BINDING_OUTCOMES,
  SCRIPTS_UNBOUND_DENIAL_PREFIX,
  previewLifecycleScripts,
} from "./boundScript.js";
export type {
  BoundScriptRefusal,
  PreviewLifecycleScripts,
  ScriptBindingOutcome,
} from "./boundScript.js";

export { verificationVerdictText } from "@oscharko-dev/keiko-contracts/runtime/verification";

export { classifyOutcome } from "./classify.js";
export type { AbortReason, OutcomeInput } from "./classify.js";

export {
  buildVerificationPlan,
  resolveTargetedTests,
  planDirectTargetedTests,
  planPackageTargetedTests,
  NATIVE_SHELL_SKIP_PREFIX,
  ISOLATION_UNAVAILABLE_DENIAL_PREFIX,
} from "./plan.js";
export type { PlanOptions } from "./plan.js";
export { isMavenProject, mavenTestArguments, planMavenSteps } from "./maven.js";
export type { MavenStepHost } from "./maven.js";
export { isPythonProject, planPythonSteps } from "./python.js";
export type { PythonPackageSource } from "./python-fetch.js";

export { detectPackageManager, resolveVerificationPackage } from "./package-dir.js";
export type {
  PackageRefusalReason,
  PackageRequest,
  PackageResolution,
  VerificationPackage,
} from "./package-dir.js";

export { nodeResourceMonitor, readProcessTreeRssBytes } from "./monitor.js";
export type { ResourceMonitor } from "./monitor.js";

export { buildAppliedLimits } from "./limits.js";
export type { BreachedDimension } from "./limits.js";

export {
  resolveStepNetwork,
  runVerification,
  SCRIPTS_CHANGED_DENIAL_PREFIX,
} from "./orchestrator.js";
export type {
  NetworkEnforcementMode,
  VerificationDeps,
  VerificationStepOutput,
} from "./orchestrator.js";

export { buildVerificationSummary, renderMarkdownSummary, summarizeForAudit } from "./summary.js";
export type {
  AuditResultEntry,
  VerificationAuditSummary,
  VerificationResultSummary,
  VerificationSummary,
} from "./summary.js";
export { npmTrustedCertificates, npmTrustEnvironment } from "./npmTrust.js";
export {
  HTTPS_REQUIRED_SCOPE_REGISTRY,
  UNUSABLE_SCOPE_REGISTRY,
  type DependencyRegistry,
  type ScopedDependencyRegistry,
} from "./registryEgress.js";
export type { DependencyRegistryResolution } from "./dependencies.js";
