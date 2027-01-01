// Package-root boundary: the root package is an intentional facade over workspace package
// surfaces. The SDK now lives in @oscharko-dev/keiko-sdk, so the root keeps only the minimal
// 0.2.0 product facade plus the installed CLI entrypoint under src/cli/index.ts.
export {
  SDK_VERSION,
  runAgent,
  type SdkAgentConfig,
  type SdkEvidenceOptions,
} from "@oscharko-dev/keiko-sdk";
export * from "@oscharko-dev/keiko-harness";
export * from "@oscharko-dev/keiko-model-gateway";
export * from "@oscharko-dev/keiko-workspace";
// Publish only the verification API that belongs to the root SDK contract.
// The workspace owns the canonical summarizeForAudit name.
export { summarizeForAudit } from "@oscharko-dev/keiko-workspace";
export {
  DEFAULT_VERIFICATION_LIMITS,
  EmptyPlanError,
  ISOLATION_UNAVAILABLE_DENIAL_PREFIX,
  NATIVE_SHELL_SKIP_PREFIX,
  SCRIPTS_CHANGED_DENIAL_PREFIX,
  SCRIPTS_UNBOUND_DENIAL_PREFIX,
  SCRIPT_BINDING_OUTCOMES,
  UNUSABLE_SCOPE_REGISTRY,
  VERIFICATION_CODES,
  VerificationError,
  buildAppliedLimits,
  buildVerificationPlan,
  buildVerificationSummary,
  classifyOutcome,
  classifyScripts,
  detectPackageManager,
  detectScripts,
  isMavenProject,
  isPythonProject,
  mavenTestArguments,
  nodeResourceMonitor,
  npmTrustEnvironment,
  npmTrustedCertificates,
  planDirectTargetedTests,
  planMavenSteps,
  planPackageTargetedTests,
  planPythonSteps,
  previewLifecycleScripts,
  readProcessTreeRssBytes,
  renderMarkdownSummary,
  resolveStepNetwork,
  resolveTargetedTests,
  resolveVerificationPackage,
  runVerification,
  scriptTableDigest,
  summarizeForAudit as summarizeVerificationForAudit,
  verificationVerdictText,
  type AbortReason,
  type AuditResultEntry,
  type BoundScriptRefusal,
  type BreachedDimension,
  type DependencyRegistry,
  type MavenStepHost,
  type NetworkEnforcementMode,
  type OutcomeInput,
  type PackageRefusalReason,
  type PackageRequest,
  type PackageResolution,
  type PlanOptions,
  type PreviewLifecycleScripts,
  type PythonPackageSource,
  type ResourceDimension,
  type ResourceLimitDecision,
  type ResourceMonitor,
  type ScopedDependencyRegistry,
  type ScriptBindingOutcome,
  type ScriptCatalog,
  type ScriptMapping,
  type VerificationAuditSummary,
  type VerificationCode,
  type VerificationDeps,
  type VerificationKind,
  type VerificationPackage,
  type VerificationPackageManager,
  type VerificationPlan,
  type VerificationReport,
  type VerificationResourceLimits,
  type VerificationResult,
  type VerificationResultSummary,
  type VerificationStatus,
  type VerificationStep,
  type VerificationStepOutput,
  type VerificationSummary,
} from "@oscharko-dev/keiko-verification";

// Reviewable developer-assist workflows (ADR-0008). Exported explicitly rather than via `export *`
// because the workflow event family reuses the harness event-type NAMES (ModelCallStartedEvent,
// ModelCallCompletedEvent) by structural convention — a star re-export would collide with the
// harness ones already surfaced above. The WorkflowEvent union is surfaced; the two name-colliding
// member interfaces are reachable via that union.
export {
  generateUnitTests,
  renderMarkdownReport as renderUnitTestReport,
  UNIT_TEST_WORKFLOW_DESCRIPTOR,
  DEFAULT_WORKFLOW_LIMITS,
  detectConventions,
  isTestPath,
  type AddedTestFile,
  type FileNamingStyle,
  type TestConventions,
  type UnitTestTarget,
  type UnitTestWorkflowDeps,
  type UnitTestWorkflowInput,
  type UnitTestWorkflowReport,
  type WorkflowDescriptor,
  type WorkflowEvent,
  type WorkflowEventSink,
  type WorkflowInputSpec,
  type WorkflowLimits,
  type WorkflowStatus,
} from "@oscharko-dev/keiko-workflows";

// Bug-investigation workflow (ADR-0009). Exported explicitly (not via `export *`) for the same
// reason as the unit-test workflow: the event family reuses harness event-type NAMES by structural
// convention, so a star re-export would collide with the harness ones surfaced above. The Markdown
// renderer is aliased to renderBugInvestigationReport (mirroring renderUnitTestReport) so the two
// workflow renderers do not collide at the package root.
export {
  investigateBug,
  renderBugMarkdownReport as renderBugInvestigationReport,
  BUG_INVESTIGATION_WORKFLOW_DESCRIPTOR,
  DEFAULT_BUG_WORKFLOW_LIMITS,
  isSensitivePath,
  isElevatedReviewPath,
  parseFailureEvidence,
  type BugInvestigationDeps,
  type BugInvestigationEvent,
  type BugInvestigationInput,
  type BugInvestigationReport,
  type BugReportInput,
  type BugWorkflowEventSink,
  type BugWorkflowLimits,
  type BugWorkflowStatus,
  type ChangedFile,
  type FailureEvidence,
  type FailureFrame,
  type Hypothesis,
  type VerifiedFindings,
} from "@oscharko-dev/keiko-workflows";

// Audit ledger / evidence manifests (ADR-0010). Exported explicitly (not via `export *`) to keep the
// public surface auditable, matching the workflow precedent above. None of these names collides with
// an existing root export; in particular the layer does NOT export a bare `summarizeForAudit` or
// `redact` (it composes them internally), so the canonical root `summarizeForAudit` is unaffected.
export {
  buildEvidenceManifest,
  persistEvidence,
  createAuditRedactor,
  createNodeEvidenceStore,
  createInMemoryEvidenceStore,
  aggregateUsage,
  listEvidence,
  loadEvidence,
  applyRetention,
  buildEvidenceReport,
  renderEvidenceReport,
  assertValidRunId,
  EVIDENCE_SCHEMA_VERSION,
  DEFAULT_RETENTION,
  type AuditRedactionConfig,
  type EvidenceBuildInput,
  type EvidenceCommandExecution,
  type EvidenceDeps,
  type EvidenceListEntry,
  type EvidenceManifest,
  type EvidenceModel,
  type EvidencePatch,
  type EvidenceReasoningEntry,
  type EvidenceReport,
  type EvidenceRunIdentity,
  type EvidenceStateTransition,
  type EvidenceStore,
  type EvidenceToolCall,
  type EvidenceUsageTotals,
  type EvidenceVerificationResult,
  type RetentionPolicy,
} from "@oscharko-dev/keiko-evidence";

// Cost-class resolver. Re-exported explicitly so the root package keeps a stable,
// auditable named export even if the model-gateway barrel changes later.
export { resolveCostClass } from "@oscharko-dev/keiko-model-gateway";

// Wave 1 evaluation harness (ADR-0012 D11). Exported explicitly (not via `export *`) to keep the
// public surface auditable, matching the workflow/audit precedent above. None of these names
// collides with an existing root export.
export {
  runEvaluationSuite,
  createScriptedModelPort,
  EVAL_SCORECARD_SCHEMA_VERSION,
  type ScriptedModelPort,
  type EvalScorecard,
  type EvaluationFixture,
  type EvaluationDimension,
  type EvaluationMode,
  type DimensionResult,
  type DimensionOutcome,
  type ScorecardEntry,
  type ScorecardSummary,
  type SurfaceParityResult,
  type FixtureRunResult,
  type FixtureOracle,
  type WorkflowKind,
} from "@oscharko-dev/keiko-evaluations";
