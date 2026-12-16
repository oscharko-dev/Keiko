import {
  attestPortableSidecarTreeSync,
  computePortableSidecarPayloadTreeDigest,
  type PortableSidecarTreeAttestation,
} from "@oscharko-dev/keiko-security/portable-tree-attestation";
import { bindSecurityLogCorrelation } from "@oscharko-dev/keiko-security";
import type { OpenCodeRuntimeApprovalTrustedKey } from "@oscharko-dev/keiko-security/opencode-runtime-approval-trust";
import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import { createHash, randomUUID } from "node:crypto";
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join, relative, resolve, sep } from "node:path";

import type { LongLivedRuntimeQualification } from "@oscharko-dev/keiko-contracts/runtime/runtime-qualification";

import {
  DEFAULT_SERVER_DIAGNOSTIC_SUMMARY,
  emitServerDiagnostic,
  serverDiagnosticFromError,
  type ServerDiagnosticSink,
} from "../diagnostics-log.js";
import { productionUpdateFacts } from "../update-install-mode.js";
import { processServerLogSink } from "../process-log-sink.js";
import { UNKNOWN_CORRELATION_ID } from "../correlation.js";
import type { PortableSidecarRuntimeVerification } from "../update-portable-sidecar-verification.js";
import {
  OPENCODE_PINNED_VERSION,
  forgetSignedOpenCodeRuntimes,
  openCodeRuntimeVersionPin,
  type OpenCodeRuntimeVersionPin,
} from "./opencodeRuntimeVersions.js";
import {
  isNewerOpenCodeVersion,
  npmLaneApprovalForPackage,
  settleSignedRuntimeAdmission,
  type NpmLanePackageApproval,
  type OpenCodeRuntimeAdmissionRefusal,
  type SignedRuntimePackageVerdict,
} from "./opencodeRuntimeAdmission.js";
import {
  NPM_LANE_RETIRED_EXECUTABLE_TREES,
  NPM_LANE_RUNTIME_APPROVALS,
  type NpmLaneRuntimeApproval,
  type NpmLaneRuntimeSupervisorApproval,
  type NpmLaneStepNodeApproval,
} from "./npmLaneRuntimeApprovals.js";
import { isRealDirectory, resolveStepNode } from "../editor/windowsStepNode.js";
import { ripgrepBinaryName, ripgrepTargetKeyForPortableTarget } from "./ripgrepRuntime.js";
import { SECURE_WORKSPACE_TEXT_READ_MAX_BYTES } from "./secureWorkspaceTextReadProtocol.js";
import { OPEN_CODE_V2_PROTOCOL_SURFACE_ALGORITHM } from "./opencodeProtocolSurface.js";
import {
  secureWorkspaceReadNativeProtocol,
  type SecureWorkspaceTextReadArtifact,
} from "./secureWorkspaceTextReadArtifact.js";
import { sha256FileSync } from "../file-sha256.js";

export const KEIKO_CODING_RUNTIME_DEV_LANE_ENV = "KEIKO_CODING_RUNTIME_DEV_LANE";
export const DEV_LANE_STAGED_PAYLOADS_DIR = ".portable-sidecar-payloads";
export const DEV_LANE_MANIFEST_FILE = "dev-lane-manifest.json";
export const DEV_LANE_HELPER_RELATIVE_PATH = "native/keiko-secure-workspace-read";
export const DEV_LANE_RUNTIME_SUPERVISOR_RELATIVE_PATH = "native/keiko-runtime-supervisor";

const APPROVALS_CATALOG_FILE = "portable-runtime-approvals.json";
const SIDECAR_NAME = "opencode-compatible";
const HELPER_SOURCE_DIR = "native/secure-workspace-read";
const ENABLE_TOKENS = new Set(["1", "true", "on", "yes", "enabled"]);
const SHA256 = /^[a-f0-9]{64}$/u;
const COMMIT = /^[a-f0-9]{40}$/u;
const admittedRuntimeSupervisorDigests = new Map<string, string>();

export type DevLaneOpenCodeTarget = "windows-x64" | "macos-arm64" | "macos-x64";

export type DevLaneOpenCodeRefusalReason =
  | "platform-unsupported"
  | "packaged-install-present"
  | "not-a-dev-checkout"
  | "payload-missing"
  | "payload-unapproved"
  | "payload-tampered"
  // A payload of a retired OpenCode (#4359): Keiko runs exactly one, so the person updates Keiko.
  | "payload-outdated"
  | "native-helper-directory-untrusted"
  | "secure-read-helper-missing"
  | "secure-read-helper-stale"
  // An npm copy whose OpenCode or secure-read helper lacks its execute permission (macOS, Linux).
  | "payload-not-executable";

/** Which digest-verified, unsigned lane activated the runtime: a checkout, or an npm runtime package. */
export type DevLaneName = "dev-checkout" | "npm-runtime-package";

export interface DevLaneSecureReadBinding {
  readonly helperPath: string;
  readonly helperSizeBytes: number;
  readonly artifact: SecureWorkspaceTextReadArtifact;
}

/**
 * Development-lane stand-in for a platform-qualified portable OpenCode runtime (#2475). The
 * payload is verified byte-for-byte against the review-approved redistribution catalog, but the
 * lane deliberately carries no platform signature chain and no supervisor qualification —
 * `evidenceClass` and the honest availability booleans record exactly that posture (ADR-0140).
 */
export interface DevLanePortableOpenCodeRuntime {
  readonly evidenceClass: "functional-not-platform-qualified";
  readonly lane: DevLaneName;
  readonly installRoot: string;
  readonly target: DevLaneOpenCodeTarget;
  readonly sidecar: PortableSidecarRuntimeVerification;
  readonly qualification: LongLivedRuntimeQualification;
  readonly secureRead: DevLaneSecureReadBinding;
  /** Present on Windows, where the native Job Object supervisor is part of the dev-lane layout. */
  readonly nativeHelperPath?: string | undefined;
  /** The verified Windows supervisor digest is re-checked immediately before every spawn. */
  readonly nativeHelperSha256?: string | undefined;
}

export type DevLaneOpenCodeDiscovery =
  | { readonly outcome: "inactive" }
  | { readonly outcome: "refused"; readonly reason: DevLaneOpenCodeRefusalReason }
  | { readonly outcome: "activated"; readonly runtime: DevLanePortableOpenCodeRuntime };

export interface DevLaneOpenCodeDiscoveryInput {
  readonly env: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform | undefined;
  readonly arch?: string | undefined;
  /** The trusted launcher probes before native regeneration without establishing process authority. */
  readonly admitRuntimeSupervisor?: boolean | undefined;
  /** Receives the redacted diagnostic of a verification that failed unexpectedly. */
  readonly diagnostics?: ServerDiagnosticSink | undefined;
  /** The logical operation a discovery failure belongs to; absent, the failure line gets its own id. */
  readonly correlationId?: string | undefined;
  /** Hermetic test seam; production callers never supply the npm lane's trust anchor. */
  readonly npmLaneApprovals?: Readonly<Partial<Record<string, NpmLaneRuntimeApproval>>> | undefined;
  /** Hermetic test seam for the retired executable trees a refusal names as outdated. */
  readonly npmLaneRetiredTrees?: ReadonlySet<string> | undefined;
  /** Hermetic test seam for the keys a signed runtime approval must carry (#4679). */
  readonly runtimeApprovalTrustedKeys?: readonly OpenCodeRuntimeApprovalTrustedKey[] | undefined;
  /** Where a signed runtime approval's admission or refusal is recorded; the process sink by default. */
  readonly activityLog?: ServerLogSink | undefined;
}

export function devLaneEnvEnabled(value: string | undefined): boolean {
  return value !== undefined && ENABLE_TOKENS.has(value.trim().toLowerCase());
}

/**
 * Explicit, opt-in discovery of a locally staged, review-approved OpenCode payload on a supported
 * repository checkout. Structural confinement is evaluated before any payload trust: a package
 * root that carries a packaged-install manifest, or that is not a repository checkout, refuses
 * the lane regardless of what is staged. Packaged installs never reach the verification steps.
 */
export function discoverDevLaneOpenCode(
  input: DevLaneOpenCodeDiscoveryInput,
): DevLaneOpenCodeDiscovery {
  if (!devLaneEnvEnabled(input.env[KEIKO_CODING_RUNTIME_DEV_LANE_ENV])) {
    return { outcome: "inactive" };
  }
  try {
    return discoverEnabledLane(input);
  } catch {
    return refused("payload-tampered");
  }
}

function discoverEnabledLane(input: DevLaneOpenCodeDiscoveryInput): DevLaneOpenCodeDiscovery {
  const target = targetFromDiscoveryInput(input);
  if (target === undefined) return refused("platform-unsupported");
  const checkoutRoot = devCheckoutRoot(input.env);
  if (checkoutRoot.refusal !== undefined) return refused(checkoutRoot.refusal);
  const approved = approvedSidecar(checkoutRoot.root, target);
  if (approved === undefined) return refused("payload-unapproved");
  const stagedTargetRoot = join(checkoutRoot.root, DEV_LANE_STAGED_PAYLOADS_DIR, target);
  const payload = verifiedPayload(join(stagedTargetRoot, SIDECAR_NAME), target, approved);
  if (!payload.ok) return refused(payload.refusal);
  const secureRead = verifiedSecureRead(checkoutRoot.root, stagedTargetRoot, target);
  if (!secureRead.ok) return refused(secureRead.refusal);
  const runtimeSupervisor = verifiedRuntimeSupervisor(
    checkoutRoot.root,
    stagedTargetRoot,
    target,
    input.admitRuntimeSupervisor ?? true,
  );
  if (target === "windows-x64" && runtimeSupervisor === undefined)
    return refused("payload-missing");
  if (!trustedNativeHelperDirectory(stagedTargetRoot, target)) {
    return refused("native-helper-directory-untrusted");
  }
  return activatedDevLaneRuntime(
    "dev-checkout",
    target,
    stagedTargetRoot,
    payload.sidecar,
    secureRead.binding,
    runtimeSupervisor,
  );
}

const NPM_LANE_RUNTIME_DIR = "runtime";

/**
 * The npm lane (#3577): an npm-installed Keiko carries no coding engine, so without this lane it
 * lists its coding models and can never start a run. A customer who cannot install a desktop
 * package installs `@oscharko-dev/keiko-coding-runtime-<platform>` next to Keiko instead, and this
 * discovers it through ordinary module resolution from Keiko's own package root.
 *
 * It is the dev lane's verification with a different trust anchor, never a weaker one: the OpenCode
 * executable tree, its license and its SBOM must match the review-approved digests, the helper must
 * match the digest of the binary Keiko built, and the native directory may hold nothing else. All of
 * those digests are compiled into this server (npmLaneRuntimeApprovals.ts), so a runtime package
 * cannot vouch for itself and a planted package of the same name verifies or is refused. No opt-in
 * is asked: installing the package is the operator's decision. `inactive` means no package is
 * installed; a present package that fails verification is `refused` and logged.
 */
export function discoverNpmLaneOpenCode(
  input: DevLaneOpenCodeDiscoveryInput,
): DevLaneOpenCodeDiscovery {
  // The latest discovery decides: a version admitted earlier stays approved only while the
  // package that carries it still verifies, so every discovery, a missing package's included,
  // starts from the compiled pin alone.
  forgetSignedOpenCodeRuntimes();
  const target = targetFromDiscoveryInput(input);
  if (target === undefined) return { outcome: "inactive" };
  const approval = (input.npmLaneApprovals ?? NPM_LANE_RUNTIME_APPROVALS)[target];
  if (approval === undefined) return { outcome: "inactive" };
  const log = input.activityLog ?? processServerLogSink();
  const correlationId = input.correlationId ?? randomUUID();
  try {
    const packageRoots = npmLaneRuntimePackageRoots(input, approval.packageName);
    const judged = judgedInRankOrder(
      packageRoots.map((packageRoot, nearness) =>
        approvedCandidate(
          {
            runtimeRoot: join(packageRoot, NPM_LANE_RUNTIME_DIR),
            target,
            compiled: approval,
            log,
            correlationId,
            diagnostics: input.diagnostics,
            trustedKeys: input.runtimeApprovalTrustedKeys,
            retiredTrees: input.npmLaneRetiredTrees,
          },
          nearness,
        ),
      ),
    );
    const selected = selectedNpmLanePackage(judged);
    if (selected === undefined) return { outcome: "inactive" };
    settleSignedAdmissions(judged, selected, { log, target, correlationId });
    return selected.discovery;
  } catch (error) {
    // A verification that cannot be completed (an unreadable file, a directory that changed under
    // the walk) is a refusal, and the reason it could not be completed is evidence of its own.
    emitServerDiagnostic(
      input.diagnostics,
      serverDiagnosticFromError({
        correlationId,
        operation: "coding.runtime.discover",
        source: "coding.runtime.discovery",
        error,
        redact: () => DEFAULT_SERVER_DIAGNOSTIC_SUMMARY,
      }),
    );
    return refused("payload-tampered");
  }
}

/**
 * The Windows supervisor of the installed npm runtime package: the first installed copy whose
 * layout is admitted and whose bytes match the compiled pin. The verification caller may defer
 * that check for a single installed copy because it already attests the bytes at the time of use.
 * A verification step runs only this supervisor, so it needs neither the OpenCode payload tree
 * nor the secure-read helper, which the sidecar's own launch path attests (#4491).
 */
interface NpmLaneSupervisorCandidate {
  readonly supervisorPath: string;
  readonly sha256: string;
  readonly sizeBytes: number;
}

export type NpmLaneSupervisorDiscovery =
  | { readonly outcome: "inactive" | "refused" }
  | ({ readonly outcome: "found" } & NpmLaneSupervisorCandidate);

/** Whether the file's bytes are the compiled supervisor pin: its size first, then its digest. */
function supervisorMatchesPin(path: string, pin: NpmLaneRuntimeSupervisorApproval): boolean {
  return statSync(path).size === pin.sizeBytes && sha256FileSync(path) === pin.sha256;
}

function admittedSupervisorPath(
  runtimeRoot: string,
  target: DevLaneOpenCodeTarget,
  pin: NpmLaneRuntimeSupervisorApproval | undefined,
): string | undefined {
  const path = join(runtimeRoot, runtimeSupervisorRelativePath(target));
  const admitted =
    isRegularFile(path) &&
    trustedNativeHelperDirectory(runtimeRoot, target, [npmLaneRipgrepName(target)]) &&
    (pin === undefined || supervisorMatchesPin(path, pin));
  return admitted ? path : undefined;
}

/**
 * Every copy's supervisor that is admitted, nearest first. A copy whose check cannot read (a
 * permission error, a file removed while it was judged) is not a match: it is reported body-free
 * and the next copy is judged.
 */
function* matchingSupervisors(
  input: DevLaneOpenCodeDiscoveryInput,
  packageRoots: readonly string[],
  target: DevLaneOpenCodeTarget,
  pin: NpmLaneRuntimeSupervisorApproval | undefined,
): Generator<string, undefined> {
  for (const packageRoot of packageRoots) {
    try {
      const path = admittedSupervisorPath(join(packageRoot, NPM_LANE_RUNTIME_DIR), target, pin);
      if (path !== undefined) yield path;
    } catch (error) {
      reportDiscoveryFailure(input, error);
    }
  }
  return undefined;
}

/**
 * The supervisor that serves: when the approval pins a step Node.js and more than one copy's
 * supervisor is admitted, the nearest copy whose step Node.js also passes the same attestation the
 * step path makes ({@link resolveStepNode}), so a copy with an incomplete `step-node/` never masks
 * one that carries both pinned binaries (#4698 review). Without such a copy the nearest admitted
 * supervisor serves, and steps run as they did without the patched Node.js. The probe hashes each
 * candidate's step Node.js because only the digest proves the pinned build, and it runs only when
 * there is a choice to make; a step Node.js that cannot be read is reported, which is true evidence
 * whichever copy serves.
 */
function preferredSupervisor(
  input: DevLaneOpenCodeDiscoveryInput,
  admitted: readonly string[],
  stepNodePin: NpmLaneStepNodeApproval | undefined,
): string | undefined {
  if (stepNodePin === undefined || admitted.length < 2) return admitted[0];
  const complete = admitted.find(
    (supervisorPath) =>
      resolveStepNode({
        supervisorPath,
        pin: stepNodePin,
        isDirectory: isRealDirectory,
        correlationId: input.correlationId,
      }).outcome === "patched",
  );
  return complete ?? admitted[0];
}

function reportDiscoveryFailure(
  input: Pick<DevLaneOpenCodeDiscoveryInput, "diagnostics" | "correlationId">,
  error: unknown,
): void {
  emitServerDiagnostic(
    input.diagnostics,
    serverDiagnosticFromError({
      correlationId: input.correlationId ?? randomUUID(),
      operation: "coding.runtime.discover",
      source: "coding.runtime.discovery",
      error,
      redact: () => DEFAULT_SERVER_DIAGNOSTIC_SUMMARY,
    }),
  );
}

type NpmLaneSupervisorOptions =
  | { readonly purpose: "gateway-service"; readonly deferAttestationForSingleCopy?: never }
  | { readonly purpose?: "editor-verification"; readonly deferAttestationForSingleCopy?: boolean };

function npmLaneSupervisorPlan(input: DevLaneOpenCodeDiscoveryInput):
  | { readonly outcome: "inactive" | "refused" }
  | {
      readonly outcome: "found";
      readonly packageRoots: readonly string[];
      readonly pin: NpmLaneRuntimeSupervisorApproval;
      readonly stepNode: NpmLaneStepNodeApproval | undefined;
    } {
  const target = targetFromDiscoveryInput(input);
  if (target !== "windows-x64") return { outcome: "inactive" };
  const approval = (input.npmLaneApprovals ?? NPM_LANE_RUNTIME_APPROVALS)[target];
  if (approval === undefined) return { outcome: "inactive" };
  const packageRoots = npmLaneRuntimePackageRoots(input, approval.packageName);
  if (packageRoots.length === 0) return { outcome: "inactive" };
  const pin = approval.runtimeSupervisor;
  if (pin === undefined) return { outcome: "refused" };
  return { outcome: "found", packageRoots, pin, stepNode: approval.stepNode };
}

/** Nearest first, with the same structural checks the synchronous locator applies. */
export function discoverNpmLaneSupervisorCandidates(
  input: DevLaneOpenCodeDiscoveryInput,
): readonly NpmLaneSupervisorCandidate[] {
  try {
    const plan = npmLaneSupervisorPlan(input);
    if (plan.outcome !== "found") return [];
    const { packageRoots, pin } = plan;
    return Array.from(
      matchingSupervisors(input, packageRoots, "windows-x64", undefined),
      (supervisorPath) => ({ supervisorPath, sha256: pin.sha256, sizeBytes: pin.sizeBytes }),
    );
  } catch (error) {
    reportDiscoveryFailure(input, error);
    return [];
  }
}

export function discoverNpmLaneRuntimeSupervisor(
  input: DevLaneOpenCodeDiscoveryInput,
  options: NpmLaneSupervisorOptions = {},
): NpmLaneSupervisorDiscovery {
  try {
    const plan = npmLaneSupervisorPlan(input);
    if (plan.outcome !== "found") return plan;
    const { packageRoots, pin } = plan;
    // With only one copy, the verification caller can judge the bytes and report a precise refusal.
    const rankingPin =
      options.deferAttestationForSingleCopy === true && packageRoots.length === 1 ? undefined : pin;
    const admitted = matchingSupervisors(input, packageRoots, "windows-x64", rankingPin);
    const path =
      options.purpose === "gateway-service"
        ? admitted.next().value
        : preferredSupervisor(input, [...admitted], plan.stepNode);
    return path === undefined
      ? { outcome: "refused" }
      : { outcome: "found", supervisorPath: path, sha256: pin.sha256, sizeBytes: pin.sizeBytes };
  } catch (error) {
    reportDiscoveryFailure(input, error);
    return { outcome: "refused" };
  }
}

/**
 * Whether this is an npm installation of Keiko on a computer that has an approved runtime package,
 * whose package is simply not installed (#4068): Keiko's own package root sits inside a
 * `node_modules` directory. A checkout or an unsupported platform answers false, and the Workbench
 * keeps its generic sentence. Structural only: nothing is read or trusted.
 */
export function npmLaneRuntimePackageExpected(
  input: Pick<DevLaneOpenCodeDiscoveryInput, "env" | "platform" | "arch" | "npmLaneApprovals">,
): boolean {
  const target = targetFromDiscoveryInput(input);
  if (target === undefined) return false;
  if ((input.npmLaneApprovals ?? NPM_LANE_RUNTIME_APPROVALS)[target] === undefined) return false;
  const keikoRoot = productionUpdateFacts(input.env).packageRoot;
  return keikoRoot?.split(/[\\/]+/u).includes("node_modules") === true;
}

/**
 * Every installed copy of the runtime package, in Node's own lookup order from Keiko's package root
 * (nearest first), walked by hand: "not installed" is the ordinary state of an npm installation and
 * is an empty result here, not an exception to swallow. npm may keep the release Keiko was built
 * against under Keiko's own `node_modules` while the operator installs a newer, owner-signed release
 * beside Keiko; both are found, and each is judged on its own (#4698 review).
 */
function npmLaneRuntimePackageRoots(
  input: DevLaneOpenCodeDiscoveryInput,
  packageName: string,
): readonly string[] {
  const keikoRoot = productionUpdateFacts(input.env).packageRoot;
  if (keikoRoot === undefined) return [];
  const lookup = createRequire(join(keikoRoot, "package.json")).resolve.paths(packageName) ?? [];
  const roots: string[] = [];
  for (const directory of lookup) {
    const root = installedPackageRoot(input, join(directory, packageName));
    if (root !== undefined && !roots.includes(root)) roots.push(root);
  }
  return roots;
}

/**
 * One lookup candidate's real package root, or none. Existence and the real path are two reads, so
 * npm may remove or replace a copy between them: a copy that is absent or vanished (`ENOENT`,
 * `ENOTDIR`) is simply not installed, and any other failure, a permission error on the manifest
 * included, is reported body-free while the remaining copies are still judged (#4698 review).
 */
function installedPackageRoot(
  input: DevLaneOpenCodeDiscoveryInput,
  candidate: string,
): string | undefined {
  try {
    // A stat, not `existsSync`: an unreadable manifest is an install that is present but cannot be
    // judged, which is evidence, never the same answer as a missing package (#4698 review).
    statSync(join(candidate, "package.json"));
    return realpathSync(candidate);
  } catch (error) {
    if (!isNotFoundError(error)) reportDiscoveryFailure(input, error);
    return undefined;
  }
}

function isNotFoundError(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error.code === "ENOENT" || error.code === "ENOTDIR")
  );
}

/** How one installed runtime package was judged, and the signed pin its approval carried. */
export interface NpmLanePackageJudgement {
  readonly discovery: DevLaneOpenCodeDiscovery;
  /** Present when the package carried an owner-signed approval that held. */
  readonly signedPin: OpenCodeRuntimeVersionPin | undefined;
  /** The key whose signature held, taken from the bytes that were verified. */
  readonly signedKeyId?: string | undefined;
  /** The SHA-256 of the approval file's bytes whose signature held. */
  readonly approvalSha256?: string | undefined;
  /**
   * Whether the copy's payload was verified. A copy ranked below the one that runs is never read
   * (`false`), so its outcome says nothing about its bytes.
   */
  readonly verified: boolean;
  /** Why an approval file the package carried does not hold; the compiled approval judged it. */
  readonly approvalRefusal?: OpenCodeRuntimeAdmissionRefusal | undefined;
}

export interface NpmLanePackageJudgementInput {
  readonly runtimeRoot: string;
  readonly target: DevLaneOpenCodeTarget;
  readonly compiled: NpmLaneRuntimeApproval;
  readonly log: ServerLogSink;
  readonly correlationId?: string | undefined;
  readonly diagnostics?: ServerDiagnosticSink | undefined;
  /** Hermetic test seam; production trusts the keys compiled into keiko-security. */
  readonly trustedKeys?: readonly OpenCodeRuntimeApprovalTrustedKey[] | undefined;
  readonly retiredTrees?: ReadonlySet<string> | undefined;
}

/**
 * A package's approval, read and checked before any payload is hashed: the bounded approval file,
 * its signature and its eligibility, which is what ranks the copy. `failed` is an approval step that
 * threw; the copy is then judged refused without reading its payload.
 */
interface ApprovedCandidate {
  readonly input: NpmLanePackageJudgementInput;
  /** The copy's place in Node's lookup order: 0 is the nearest. */
  readonly nearness: number;
  readonly admitted: NpmLanePackageApproval | undefined;
}

function approvedCandidate(
  input: NpmLanePackageJudgementInput,
  nearness: number,
): ApprovedCandidate {
  try {
    return { input, nearness, admitted: npmLaneApprovalForPackage(input) };
  } catch (error) {
    reportDiscoveryFailure(input, error);
    return { input, nearness, admitted: undefined };
  }
}

/**
 * The one admission of a runtime package, shared by discovery and the owner's publication check
 * (scripts/opencode-runtime-approval.mjs): the approval it carries (signed or compiled), then every
 * check the shipping build makes on the package — payload, license, SBOM, the secure-read helper
 * and the Windows supervisor against their compiled pins, and the native directory. It approves
 * nothing by itself: the caller settles a signed pin ({@link settleSignedRuntimeAdmission}). A
 * verification that cannot be completed is a refusal, and why is evidence of its own.
 */
export function judgeNpmLaneRuntimePackage(
  input: NpmLanePackageJudgementInput,
): NpmLanePackageJudgement {
  return verifiedCandidate(approvedCandidate(input, 0));
}

/** The full verification of one ranked copy under the approval it was ranked by. */
function verifiedCandidate(candidate: ApprovedCandidate): NpmLanePackageJudgement {
  const { input, admitted } = candidate;
  if (admitted === undefined) {
    return { discovery: refused("payload-tampered"), signedPin: undefined, verified: true };
  }
  const identity = {
    signedPin: admitted.signedPin,
    signedKeyId: admitted.signedKeyId,
    approvalSha256: admitted.approvalSha256,
    approvalRefusal: admitted.approvalRefusal,
  };
  try {
    const discovery = discoverNpmLanePackage(
      input.runtimeRoot,
      input.target,
      admitted.approval,
      input.retiredTrees,
      admitted.signedPin,
    );
    return { discovery, ...identity, verified: true };
  } catch (error) {
    reportDiscoveryFailure(input, error);
    return { discovery: refused("payload-tampered"), ...identity, verified: true };
  }
}

function candidateVersion(candidate: ApprovedCandidate): string {
  return candidate.admitted?.signedPin?.version ?? OPENCODE_PINNED_VERSION;
}

/**
 * Every copy judged in rank order: the newest OpenCode release its approval names first, the
 * nearest copy on a tie. Copies are fully verified (payload, license, SBOM, helper, supervisor)
 * only until one verifies completely; every copy ranked below it is left unread and recorded as
 * `verified: false` (#4698 review: startup no longer hashes the payload tree of every installed
 * copy). Ranking uses only the authenticated approval, so a planted copy can rank first but never
 * run: it fails its own verification and the next copy is judged.
 */
function judgedInRankOrder(
  candidates: readonly ApprovedCandidate[],
): readonly (NpmLanePackageJudgement & { readonly nearness: number })[] {
  const ranked = [...candidates].sort(
    (left, right) =>
      Number(isNewerOpenCodeVersion(candidateVersion(right), candidateVersion(left))) -
        Number(isNewerOpenCodeVersion(candidateVersion(left), candidateVersion(right))) ||
      left.nearness - right.nearness,
  );
  const judged: (NpmLanePackageJudgement & { readonly nearness: number })[] = [];
  let running = false;
  for (const candidate of ranked) {
    if (running) {
      judged.push({
        discovery: refused("payload-unapproved"),
        signedPin: candidate.admitted?.signedPin,
        signedKeyId: candidate.admitted?.signedKeyId,
        approvalSha256: candidate.admitted?.approvalSha256,
        verified: false,
        nearness: candidate.nearness,
      });
      continue;
    }
    const verified = verifiedCandidate(candidate);
    running = verified.discovery.outcome === "activated";
    judged.push({ ...verified, nearness: candidate.nearness });
  }
  return judged;
}

/**
 * The copy that runs: the first in rank order that verified completely; without any, the nearest
 * copy's refusal. Only verified copies run, so a planted copy can never displace a verified one,
 * and a verified newer copy is never shadowed by the older release npm keeps beside Keiko.
 */
function selectedNpmLanePackage(
  judged: readonly (NpmLanePackageJudgement & { readonly nearness: number })[],
): NpmLanePackageJudgement | undefined {
  const running = judged.find((candidate) => candidate.discovery.outcome === "activated");
  if (running !== undefined) return running;
  return [...judged].sort((left, right) => left.nearness - right.nearness)[0];
}

// Only the copy that runs makes its signed version approved; every other signed copy is recorded
// with its own verdict and, when its signature held, the key and approval that verdict is about.
function settleSignedAdmissions(
  judged: readonly NpmLanePackageJudgement[],
  selected: NpmLanePackageJudgement,
  options: {
    readonly log: ServerLogSink;
    readonly target: DevLaneOpenCodeTarget;
    readonly correlationId: string;
  },
): void {
  const { log, target, correlationId } = options;
  for (const candidate of judged) {
    if (candidate.signedPin === undefined) continue;
    settleSignedRuntimeAdmission({
      log,
      correlationId,
      pin: candidate.signedPin,
      verdict: signedVerdict(candidate, selected),
      ...(candidate.signedKeyId === undefined || candidate.approvalSha256 === undefined
        ? {}
        : {
            approval: {
              keyId: candidate.signedKeyId,
              sha256: candidate.approvalSha256,
              target,
              upstreamVersion: candidate.signedPin.version,
            },
          }),
    });
  }
}

function signedVerdict(
  candidate: NpmLanePackageJudgement,
  selected: NpmLanePackageJudgement,
): SignedRuntimePackageVerdict {
  if (!candidate.verified) return "superseded";
  if (candidate.discovery.outcome !== "activated") return "unverified";
  return candidate === selected ? "selected" : "superseded";
}

function discoverNpmLanePackage(
  runtimeRoot: string,
  target: DevLaneOpenCodeTarget,
  approval: NpmLaneRuntimeApproval,
  retiredTrees?: ReadonlySet<string>,
  signedPin?: OpenCodeRuntimeVersionPin,
): DevLaneOpenCodeDiscovery {
  const selected = selectNpmLanePackage(runtimeRoot, target, approval, retiredTrees, signedPin);
  if (!selected.ok) return refused(selected.refusal);
  const { helper, helperPath, payload } = selected;
  // The supervisor belongs to the same coherent approval as the payload and helper it launches.
  const supervisor = npmLaneRuntimeSupervisor(runtimeRoot, target, helper);
  if (!supervisor.ok) return refused(supervisor.refusal);
  // The pinned ripgrep (#3897) ships beside the helper. Its name is admitted here; its bytes are
  // judged at launch against the pinned digest, which degrades search instead of refusing the lane.
  if (!trustedNativeHelperDirectory(runtimeRoot, target, [npmLaneRipgrepName(target)])) {
    return refused("native-helper-directory-untrusted");
  }
  const secureRead: DevLaneSecureReadBinding = {
    helperPath,
    helperSizeBytes: helper.helperSizeBytes,
    artifact: {
      target: secureReadTarget(target),
      installRelativePath: `runtime/${helperRelativePath(target)}`,
      sha256: helper.helperSha256,
      protocol: "KSR1/KSS1",
      sourceCommit: helper.helperSourceCommit,
      sourceTreeSha256: helper.helperSourceTreeSha256,
      byteCap: helper.helperMaxBytes ?? SECURE_WORKSPACE_TEXT_READ_MAX_BYTES,
      ...secureWorkspaceReadNativeProtocol(helper.helperSourceTreeSha256, secureReadTarget(target)),
      // Verified by its content digest against the server's own pin, never by a signature chain.
      signed: true,
    },
  };
  return activatedDevLaneRuntime(
    "npm-runtime-package",
    target,
    runtimeRoot,
    payload.sidecar,
    secureRead,
    supervisor.supervisor,
  );
}

type NpmLaneSupervisorVerification =
  | { readonly ok: true; readonly supervisor: VerifiedRuntimeSupervisor | undefined }
  | { readonly ok: false; readonly refusal: DevLaneOpenCodeRefusalReason };

/**
 * The Windows package's Job Object supervisor, admitted only at the digest and size this server
 * compiled in (#4068). A package cannot vouch for it: an approval without a pin is unapproved, a
 * missing file is a missing payload, and any other bytes are tampering.
 */
function npmLaneRuntimeSupervisor(
  runtimeRoot: string,
  target: DevLaneOpenCodeTarget,
  approval: NpmLaneRuntimeApproval,
): NpmLaneSupervisorVerification {
  if (target !== "windows-x64") return { ok: true, supervisor: undefined };
  const pin = approval.runtimeSupervisor;
  if (pin === undefined) return { ok: false, refusal: "payload-unapproved" };
  const path = join(runtimeRoot, runtimeSupervisorRelativePath(target));
  if (!isRegularFile(path)) return { ok: false, refusal: "payload-missing" };
  if (!supervisorMatchesPin(path, pin)) return { ok: false, refusal: "payload-tampered" };
  return { ok: true, supervisor: { path, sha256: pin.sha256 } };
}

type SelectedNpmLanePackage =
  | {
      readonly ok: true;
      readonly payload: Extract<VerifiedDevLanePayload, { readonly ok: true }>;
      readonly helper: NpmLaneRuntimeApproval;
      readonly helperPath: string;
    }
  | { readonly ok: false; readonly refusal: DevLaneOpenCodeRefusalReason };

/**
 * An installed package is accepted only as the one approved identity: the current pin's payload AND
 * its helper digests (#4359: Keiko runs exactly one OpenCode, so no earlier package is admitted).
 */
function selectNpmLanePackage(
  runtimeRoot: string,
  target: DevLaneOpenCodeTarget,
  approval: NpmLaneRuntimeApproval,
  retiredTrees?: ReadonlySet<string>,
  signedPin?: OpenCodeRuntimeVersionPin,
): SelectedNpmLanePackage {
  const helperPath = join(runtimeRoot, helperRelativePath(target));
  const payload = verifiedPayload(
    join(runtimeRoot, SIDECAR_NAME),
    target,
    approval,
    retiredTrees,
    signedPin,
  );
  if (!payload.ok) return { ok: false, refusal: payload.refusal };
  if (!isRegularFile(helperPath)) return { ok: false, refusal: "secure-read-helper-missing" };
  const helperMatches =
    sha256FileSync(helperPath) === approval.helperSha256 &&
    statSync(helperPath).size === approval.helperSizeBytes;
  if (!helperMatches) return { ok: false, refusal: "secure-read-helper-stale" };
  const launched = [join(runtimeRoot, SIDECAR_NAME, payload.sidecar.executablePath), helperPath];
  const refusal = launchRefusal(target, launched);
  return refusal === undefined
    ? { ok: true, payload, helper: approval, helperPath }
    : { ok: false, refusal };
}

/**
 * Whether the files an npm copy runs in place can start: `undefined` when they can, else the
 * refusal. A digest says nothing about the mode: a copy restored with normalized modes keeps its
 * bytes but cannot start, so it must never win the selection over a copy that runs (#4698 review);
 * a `noexec` mount answers the same, rightly. A file removed after its digest was taken is missing,
 * never tampered. The packer already requires these bits (scripts/build-coding-runtime-npm-package.mjs);
 * Windows records none, so its rules are unchanged. The pinned ripgrep is judged at launch and
 * degrades search instead of refusing the lane, so it is not checked here.
 */
function launchRefusal(
  target: DevLaneOpenCodeTarget,
  paths: readonly string[],
): DevLaneOpenCodeRefusalReason | undefined {
  if (target === "windows-x64") return undefined;
  for (const path of paths) {
    try {
      accessSync(path, constants.X_OK);
    } catch (error) {
      if (isPermissionDenied(error)) return "payload-not-executable";
      if (isNotFoundError(error)) return "payload-missing";
      throw error;
    }
  }
  return undefined;
}

function isPermissionDenied(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "EACCES";
}

function targetFromDiscoveryInput(
  input: DevLaneOpenCodeDiscoveryInput,
): DevLaneOpenCodeTarget | undefined {
  return devLaneTarget(input.platform ?? process.platform, input.arch ?? process.arch);
}

function activatedDevLaneRuntime(
  lane: DevLaneName,
  target: DevLaneOpenCodeTarget,
  stagedTargetRoot: string,
  sidecar: PortableSidecarRuntimeVerification,
  secureRead: DevLaneSecureReadBinding,
  runtimeSupervisor: VerifiedRuntimeSupervisor | undefined,
): DevLaneOpenCodeDiscovery {
  const runtime = {
    evidenceClass: "functional-not-platform-qualified" as const,
    lane,
    installRoot: join(stagedTargetRoot, SIDECAR_NAME),
    target,
    sidecar,
    qualification: devLaneQualification(lane, target, sidecar, secureRead, runtimeSupervisor),
    secureRead,
  };
  if (runtimeSupervisor === undefined) return { outcome: "activated", runtime };
  return {
    outcome: "activated",
    runtime: {
      ...runtime,
      nativeHelperPath: runtimeSupervisor.path,
      nativeHelperSha256: runtimeSupervisor.sha256,
    },
  };
}

/**
 * The repository checkout a dev-checkout runtime was staged from, or `undefined` for any other lane.
 * Derived from the one place that composes `installRoot` (`activatedDevLaneRuntime`:
 * `<checkout>/.portable-sidecar-payloads/<target>/opencode-compatible`), so the layout stays with
 * its owner. The pinned ripgrep executable provisioned for development lives under this root.
 */
export function devLaneCheckoutRoot(
  runtime: Pick<DevLanePortableOpenCodeRuntime, "lane" | "installRoot">,
): string | undefined {
  if (runtime.lane !== "dev-checkout") return undefined;
  const stagedPayloads = dirname(dirname(runtime.installRoot));
  return basename(stagedPayloads) === DEV_LANE_STAGED_PAYLOADS_DIR
    ? dirname(stagedPayloads)
    : undefined;
}

/**
 * The broker pin of a Windows local lane (ADR-0043 D19, #4068): the digest of the runtime
 * supervisor discovery verified. For a dev checkout that is the supervisor it built, re-verified
 * against the source tree; for the npm runtime package it is the digest compiled into this server
 * (owner decision 2026-11-09). Either may install the D18 broker with it, so its runs are confined
 * like a release's. Their evidence stays `functional-not-platform-qualified`.
 */
export function localLaneWindowsGatewayHelperPin(
  runtime: Pick<DevLanePortableOpenCodeRuntime, "lane" | "target" | "nativeHelperSha256">,
): string | undefined {
  // Both local lanes (`dev-checkout`, `npm-runtime-package`) carry a pin; only Windows has a broker.
  return runtime.target === "windows-x64" ? runtime.nativeHelperSha256 : undefined;
}

interface WindowsGatewayHelper {
  readonly helperPath: string;
  readonly helperSha256: string;
}

function windowsGatewayHelperOf(
  discovery: DevLaneOpenCodeDiscovery,
): WindowsGatewayHelper | undefined {
  if (discovery.outcome !== "activated") return undefined;
  const helperSha256 = localLaneWindowsGatewayHelperPin(discovery.runtime);
  const helperPath = discovery.runtime.nativeHelperPath;
  return helperSha256 === undefined || helperPath === undefined
    ? undefined
    : { helperPath, helperSha256 };
}

/**
 * The helper `keiko gateway-service --dev-lane` hands to Windows: this checkout's verified runtime
 * supervisor. The flag is the human's opt-in, so the dev lane is enabled for this one discovery; a
 * checkout that does not verify yields nothing.
 */
export function discoverDevCheckoutWindowsGatewayHelper(
  input: Pick<DevLaneOpenCodeDiscoveryInput, "env" | "platform" | "arch">,
): WindowsGatewayHelper | undefined {
  return windowsGatewayHelperOf(
    discoverDevLaneOpenCode({
      ...input,
      env: { ...input.env, [KEIKO_CODING_RUNTIME_DEV_LANE_ENV]: "1" },
    }),
  );
}

/**
 * The helper `keiko gateway-service` hands to Windows when no release helper exists (#4068).
 * The nearest npm supervisor with the approved layout and compiled digest serves. The operator's
 * command attests its private copy again before running it.
 */
export function discoverNpmRuntimeWindowsGatewayHelper(
  input: Pick<DevLaneOpenCodeDiscoveryInput, "env" | "platform" | "arch" | "diagnostics">,
): WindowsGatewayHelper | undefined {
  const supervisor = discoverNpmLaneRuntimeSupervisor(input, { purpose: "gateway-service" });
  return supervisor.outcome === "found"
    ? { helperPath: supervisor.supervisorPath, helperSha256: supervisor.sha256 }
    : undefined;
}

/**
 * The installed npm runtime package a runtime was activated from, or `undefined` for any other lane.
 * Derived from the one place that composes `installRoot` (`discoverNpmLaneOpenCode`:
 * `<package>/runtime/opencode-compatible`), so the layout stays with its owner. The pinned ripgrep
 * executable the package ships lives under this root, at `runtime/native/rg`.
 */
export function npmLanePackageRoot(
  runtime: Pick<DevLanePortableOpenCodeRuntime, "lane" | "installRoot">,
): string | undefined {
  if (runtime.lane !== "npm-runtime-package") return undefined;
  const runtimeRoot = dirname(runtime.installRoot);
  return basename(runtimeRoot) === NPM_LANE_RUNTIME_DIR ? dirname(runtimeRoot) : undefined;
}

function npmLaneRipgrepName(target: DevLaneOpenCodeTarget): string {
  return ripgrepBinaryName(ripgrepTargetKeyForPortableTarget(target));
}

function refused(reason: DevLaneOpenCodeRefusalReason): DevLaneOpenCodeDiscovery {
  return { outcome: "refused", reason };
}

function devLaneTarget(platform: NodeJS.Platform, arch: string): DevLaneOpenCodeTarget | undefined {
  if (platform === "win32" && arch === "x64") return "windows-x64";
  if (platform !== "darwin") return undefined;
  if (arch === "arm64") return "macos-arm64";
  return arch === "x64" ? "macos-x64" : undefined;
}

interface DevCheckoutRoot {
  readonly root: string;
  readonly refusal?: DevLaneOpenCodeRefusalReason | undefined;
}

function devCheckoutRoot(env: NodeJS.ProcessEnv): DevCheckoutRoot {
  const root = productionUpdateFacts(env).packageRoot;
  if (root === undefined) return { root: "", refusal: "not-a-dev-checkout" };
  const packagedManifests = [
    join(root, ".portable", "update-portable-manifest.json"),
    join(root, ".portable", "setup-manifest.json"),
  ];
  if (packagedManifests.some((path) => existsSync(path))) {
    return { root, refusal: "packaged-install-present" };
  }
  const checkoutMarkers = [join(root, ".git"), join(root, "tsconfig.packages.json")];
  if (!checkoutMarkers.some((path) => existsSync(path))) {
    return { root, refusal: "not-a-dev-checkout" };
  }
  return { root };
}

interface ApprovedDevLaneSidecar {
  readonly upstreamVersion: string;
  readonly adapterName: string;
  readonly adapterVersion: string;
  readonly executableTreeSha256: string;
  readonly licenseSha256: string;
  readonly protocolSchemaSha256: string;
  // KEIKO-0763/KEIKO-0763-r3: catalog-approved SBOM digest for this target. verifiedPayload
  // compares it against the SBOM file's freshly-hashed contents so a tampered SBOM cannot slip
  // past the dev lane's payload-verification step. Sourced from the catalog's runtime.archives
  // [target] entry alongside executableTreeSha256. REQUIRED, not optional: an earlier revision
  // let a catalog entry that omitted sbomSha256 skip the comparison entirely, so a modified SBOM
  // was silently accepted (its freshly-computed digest reported back as if it had been verified).
  // A target
  // whose catalog entry has no sbomSha256 now fails approvedSidecarShape and is treated exactly
  // like any other incomplete catalog entry -- refused "payload-unapproved" by the existing
  // `approved === undefined` check in discoverDevLaneOpenCode, never silently downgraded to
  // "compare what we can". Restoring the dev lane on the real catalog requires a human,
  // PR-reviewed addition of the real upstream SBOM digest to portable-runtime-approvals.json (see
  // that file's own header: digest changes there are the release-approval act).
  readonly sbomSha256: string;
}

/** The checked-in redistribution catalog is the dev lane's review-approved trust anchor. */
function approvedSidecar(
  root: string,
  target: DevLaneOpenCodeTarget,
): ApprovedDevLaneSidecar | undefined {
  const runtime = approvedCatalogRuntime(join(root, APPROVALS_CATALOG_FILE));
  if (runtime === undefined) return undefined;
  const candidate = candidateSidecarFromCatalog(runtime, target);
  return approvedSidecarShape(candidate) ? candidate : undefined;
}

/**
 * Reads the per-target candidate sidecar fields out of the catalog's runtime record. Each field
 * is read via optional chaining through possibly-absent nested records, so a missing or malformed
 * catalog entry surfaces here as `undefined` rather than a throw; approvedSidecarShape is the one
 * place that decides whether the result is complete enough to trust.
 */
function candidateSidecarFromCatalog(
  runtime: Record<string, unknown>,
  target: DevLaneOpenCodeTarget,
): Partial<Record<keyof ApprovedDevLaneSidecar, unknown>> {
  const adapter = record(runtime.adapterCompatibility);
  const archiveEntry = record(record(runtime.archives)?.[target]);
  return {
    upstreamVersion: record(runtime.upstream)?.version,
    adapterName: adapter?.adapterName,
    adapterVersion: adapter?.adapterVersion,
    executableTreeSha256: archiveEntry?.executableTreeSha256,
    licenseSha256: record(runtime.license)?.sha256,
    protocolSchemaSha256: record(runtime.protocolSchema)?.sha256,
    sbomSha256: archiveEntry?.sbomSha256,
  };
}

function approvedSidecarShape(
  candidate: Partial<Record<keyof ApprovedDevLaneSidecar, unknown>>,
): candidate is ApprovedDevLaneSidecar {
  return (
    typeof candidate.upstreamVersion === "string" &&
    typeof candidate.adapterName === "string" &&
    typeof candidate.adapterVersion === "string" &&
    isSha256(candidate.executableTreeSha256) &&
    isSha256(candidate.licenseSha256) &&
    isSha256(candidate.protocolSchemaSha256) &&
    isSha256(candidate.sbomSha256)
  );
}

function approvedCatalogRuntime(catalogPath: string): Record<string, unknown> | undefined {
  const runtimes = readRecord(catalogPath)?.sidecarRuntimes;
  if (!Array.isArray(runtimes)) return undefined;
  const runtime = runtimes.map(record).find((entry) => entry?.name === SIDECAR_NAME);
  if (runtime?.kind !== "coding-runtime") return undefined;
  const redistribution = record(record(runtime.releaseApproval)?.redistribution);
  return redistribution?.status === "approved" ? runtime : undefined;
}

type VerifiedDevLanePayload =
  | { readonly ok: true; readonly sidecar: PortableSidecarRuntimeVerification }
  | { readonly ok: false; readonly refusal: DevLaneOpenCodeRefusalReason };

/**
 * What a payload whose digests are not the approved ones is called: a retired runtime package
 * (#4359) the person updates, or tampered bytes.
 */
function payloadDigestRefusal(
  approved: ApprovedDevLaneSidecar,
  evidence: DiscoveryEvidence,
  executableTreeSha256: string,
  retiredTrees: ReadonlySet<string>,
): DevLaneOpenCodeRefusalReason | undefined {
  const matches =
    executableTreeSha256 === approved.executableTreeSha256 &&
    evidence.licenseEvidenceSha256 === approved.licenseSha256 &&
    evidence.sbomEvidenceSha256 === approved.sbomSha256;
  if (matches) return undefined;
  return retiredTrees.has(executableTreeSha256) ? "payload-outdated" : "payload-tampered";
}

function verifiedPayload(
  installRoot: string,
  target: DevLaneOpenCodeTarget,
  approved: ApprovedDevLaneSidecar,
  retiredTrees: ReadonlySet<string> = NPM_LANE_RETIRED_EXECUTABLE_TREES,
  signedPin?: OpenCodeRuntimeVersionPin,
): VerifiedDevLanePayload {
  const executablePath = `payload/bin/${target === "windows-x64" ? "opencode.exe" : "opencode"}`;
  const licensePath = "payload/evidence/LICENSE";
  const sbomPath = "payload/evidence/sbom.cdx.json";
  const files = [executablePath, licensePath, sbomPath].map((file) => join(installRoot, file));
  if (!files.every(isRegularFile)) return { ok: false, refusal: "payload-missing" };
  // KEIKO-0763/KEIKO-0763-r3: verify the SBOM's on-disk contents against the catalog-approved
  // digest the same way the executable-tree and license checks work. approved.sbomSha256 is
  // REQUIRED (approvedSidecarShape refuses "payload-unapproved" before this function is ever
  // reached without one), so this comparison always runs -- a drift-only SBOM (identical binary,
  // mutated provenance) can no longer flow through as "verified" by skipping the comparison.
  const selectedRelativePath = `bin/${target === "windows-x64" ? "opencode.exe" : "opencode"}`;
  const attestation = discoveryPayloadAttestation(installRoot, selectedRelativePath);
  const evidence = discoveryEvidence(attestation);
  if (evidence === undefined) return { ok: false, refusal: "payload-missing" };
  const { executableSha256, licenseEvidenceSha256, sbomEvidenceSha256 } = evidence;
  const executableTreeSha256 = computePortableSidecarPayloadTreeDigest([
    { relativePath: selectedRelativePath, sha256: executableSha256 },
  ]);
  const mismatch = payloadDigestRefusal(approved, evidence, executableTreeSha256, retiredTrees);
  if (mismatch !== undefined) return { ok: false, refusal: mismatch };
  // The approved version selects its own producer-derived handshake identity (#3908); the raw
  // schema digest stays the catalog's, which the approvals validator pins to the same version.
  // A signed candidate counts only for the version it names; everything else is the lookup's.
  const pin =
    signedPin?.version === approved.upstreamVersion
      ? signedPin
      : openCodeRuntimeVersionPin(approved.upstreamVersion);
  if (pin === undefined) return { ok: false, refusal: "payload-unapproved" };
  return {
    ok: true,
    sidecar: {
      payloadRootPath: "payload",
      executablePath,
      shippedExecutableSha256: executableSha256,
      executableTreeSha256,
      licenseEvidencePath: licensePath,
      licenseEvidenceSha256,
      sbomEvidencePath: sbomPath,
      sbomEvidenceSha256,
      ...verifiedProtocolIdentity(approved, pin.protocolSurfaceSha256),
      availability: devLaneAvailability(),
      summary: devLaneSummary(
        target,
        approved,
        attestation.treeSha256,
        join(installRoot, executablePath),
      ),
    },
  };
}

function verifiedProtocolIdentity(
  approved: ApprovedDevLaneSidecar,
  protocolHandshakeDigest: string,
): Pick<
  PortableSidecarRuntimeVerification,
  "protocolSchemaRawSha256" | "protocolHandshakeDigest" | "protocolHandshakeAlgorithm"
> {
  return {
    protocolSchemaRawSha256: approved.protocolSchemaSha256,
    protocolHandshakeDigest,
    protocolHandshakeAlgorithm: OPEN_CODE_V2_PROTOCOL_SURFACE_ALGORITHM,
  };
}

interface DiscoveryEvidence {
  readonly executableSha256: string;
  readonly licenseEvidenceSha256: string;
  readonly sbomEvidenceSha256: string;
}

function discoveryEvidence(
  attestation: PortableSidecarTreeAttestation,
): DiscoveryEvidence | undefined {
  const executableSha256 = attestation.selectedFileSha256;
  const sbomEvidenceSha256 = attestation.selectedFileSha256ByPath?.["evidence/sbom.cdx.json"];
  const licenseEvidenceSha256 = attestation.selectedFileSha256ByPath?.["evidence/LICENSE"];
  if (
    executableSha256 === undefined ||
    sbomEvidenceSha256 === undefined ||
    licenseEvidenceSha256 === undefined
  ) {
    return undefined;
  }
  return { executableSha256, licenseEvidenceSha256, sbomEvidenceSha256 };
}

function discoveryPayloadAttestation(
  installRoot: string,
  selectedRelativePath: string,
): PortableSidecarTreeAttestation {
  // Discovery has no wall-clock launch window; preserve that boundary while retaining tree bounds.
  return attestPortableSidecarTreeSync(
    join(installRoot, "payload"),
    selectedRelativePath,
    Number.MAX_SAFE_INTEGER,
    bindSecurityLogCorrelation(processServerLogSink(), UNKNOWN_CORRELATION_ID),
    [selectedRelativePath, "evidence/LICENSE", "evidence/sbom.cdx.json"],
  );
}

/**
 * Honest availability record: only checks the dev lane actually performs are marked verified.
 * Platform signature chains and supervisor qualification are deliberately absent on this lane
 * (ADR-0140); recording them as verified would forge packaged-grade evidence.
 */
function devLaneAvailability(): PortableSidecarRuntimeVerification["availability"] {
  return {
    redistributionApproved: true,
    payloadPresent: true,
    archiveDigestVerified: true,
    executableTreeDigestVerified: true,
    runtimeVersionVerified: true,
    protocolSchemaVerified: true,
    signatureVerified: false,
    qualificationVerified: false,
  };
}

function devLaneSummary(
  target: DevLaneOpenCodeTarget,
  approved: ApprovedDevLaneSidecar,
  payloadSha256: string,
  executable: string,
): PortableSidecarRuntimeVerification["summary"] {
  return {
    name: SIDECAR_NAME,
    kind: "coding-runtime",
    upstreamName: "opencode",
    upstreamVersion: approved.upstreamVersion,
    adapterName: approved.adapterName,
    adapterVersion: approved.adapterVersion,
    protocolVersion: "http-sse",
    platformTarget: target,
    payloadSha256,
    payloadSha256Prefix: payloadSha256.slice(0, 12),
    sizeBytes: statSync(executable).size,
    status: "verified",
  };
}

type VerifiedDevLaneSecureRead =
  | { readonly ok: true; readonly binding: DevLaneSecureReadBinding }
  | { readonly ok: false; readonly refusal: DevLaneOpenCodeRefusalReason };

function verifiedSecureRead(
  checkoutRoot: string,
  stagedTargetRoot: string,
  target: DevLaneOpenCodeTarget,
): VerifiedDevLaneSecureRead {
  const helperPath = join(stagedTargetRoot, helperRelativePath(target));
  const manifest = devLaneManifestHelper(join(stagedTargetRoot, DEV_LANE_MANIFEST_FILE), target);
  if (manifest === undefined || !isRegularFile(helperPath)) {
    return { ok: false, refusal: "secure-read-helper-missing" };
  }
  const helperStat = statSync(helperPath);
  if (
    sha256FileSync(helperPath) !== manifest.sha256 ||
    helperStat.size !== manifest.sizeBytes ||
    hashHelperSourceTree(join(checkoutRoot, HELPER_SOURCE_DIR)) !== manifest.sourceTreeSha256
  ) {
    return { ok: false, refusal: "secure-read-helper-stale" };
  }
  return {
    ok: true,
    binding: {
      helperPath,
      helperSizeBytes: manifest.sizeBytes,
      artifact: {
        target: secureReadTarget(target),
        installRelativePath: `runtime/${helperRelativePath(target)}`,
        sha256: manifest.sha256,
        protocol: "KSR1/KSS1",
        sourceCommit: manifest.sourceCommit,
        sourceTreeSha256: manifest.sourceTreeSha256,
        ...secureWorkspaceReadNativeProtocol(manifest.sourceTreeSha256, secureReadTarget(target)),
        // The dev-lane helper is verified by its content digest, never by a release signature chain.
        signed: true,
      },
    },
  };
}

interface VerifiedRuntimeSupervisor {
  readonly path: string;
  readonly sha256: string;
}

function verifiedRuntimeSupervisor(
  checkoutRoot: string,
  stagedTargetRoot: string,
  target: DevLaneOpenCodeTarget,
  admit: boolean,
): VerifiedRuntimeSupervisor | undefined {
  if (target !== "windows-x64") return undefined;
  const path = join(stagedTargetRoot, runtimeSupervisorRelativePath(target));
  const manifest = devLaneManifestRuntimeSupervisor(
    join(stagedTargetRoot, DEV_LANE_MANIFEST_FILE),
    target,
  );
  if (manifest === undefined || !isRegularFile(path)) return undefined;
  const sha256 = sha256FileSync(path);
  const valid =
    sha256 === manifest.sha256 &&
    statSync(path).size === manifest.sizeBytes &&
    hashHelperSourceTree(join(checkoutRoot, "native", "runtime-supervisor", "windows")) ===
      manifest.sourceTreeSha256;
  if (!valid) return undefined;
  if (!admit) return { path, sha256 };
  // `dev:start` regenerates this locally compiled helper before the BFF launches. After this
  // process admits that fresh digest, neither a rewritten staged manifest nor a replacement
  // executable may alter the execution authority for the lifetime of the server process.
  const admitted = admittedRuntimeSupervisorDigests.get(path);
  if (admitted !== undefined && admitted !== sha256) return undefined;
  admittedRuntimeSupervisorDigests.set(path, sha256);
  return { path, sha256 };
}

function trustedNativeHelperDirectory(
  stagedTargetRoot: string,
  target: DevLaneOpenCodeTarget,
  optionalNames: readonly string[] = [],
): boolean {
  const nativeDirectory = join(stagedTargetRoot, "native");
  const expected = new Set([basename(helperRelativePath(target))]);
  if (target === "windows-x64") expected.add(basename(runtimeSupervisorRelativePath(target)));
  try {
    const entries = new Set(readdirSync(nativeDirectory));
    return (
      [...expected].every((name) => entries.has(name)) &&
      [...entries].every((entry) =>
        expected.has(entry)
          ? isRegularFile(join(nativeDirectory, entry))
          : optionalNames.includes(entry),
      )
    );
  } catch {
    return false;
  }
}

interface DevLaneHelperManifest {
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly sourceCommit: string;
  readonly sourceTreeSha256: string;
}

function devLaneManifestHelper(
  manifestPath: string,
  target: DevLaneOpenCodeTarget,
): DevLaneHelperManifest | undefined {
  const manifest = readRecord(manifestPath);
  if (manifest?.schemaVersion !== 1 || manifest.target !== target) return undefined;
  return validDevLaneHelperManifest(record(manifest.helper));
}

function devLaneManifestRuntimeSupervisor(
  manifestPath: string,
  target: DevLaneOpenCodeTarget,
): DevLaneHelperManifest | undefined {
  if (target !== "windows-x64") return undefined;
  const manifest = readRecord(manifestPath);
  if (manifest?.schemaVersion !== 1 || manifest.target !== target) return undefined;
  return validDevLaneHelperManifest(record(manifest.runtimeSupervisor));
}

function validDevLaneHelperManifest(
  helper: Record<string, unknown> | undefined,
): DevLaneHelperManifest | undefined {
  if (helper === undefined || !isSha256(helper.sha256) || !isSha256(helper.sourceTreeSha256)) {
    return undefined;
  }
  if (!positiveSafeInteger(helper.sizeBytes) || !isCommitSha(helper.sourceCommit)) {
    return undefined;
  }
  return {
    sha256: helper.sha256,
    sizeBytes: helper.sizeBytes,
    sourceCommit: helper.sourceCommit,
    sourceTreeSha256: helper.sourceTreeSha256,
  };
}

function positiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isCommitSha(value: unknown): value is string {
  return typeof value === "string" && COMMIT.test(value);
}

/**
 * A deterministic receipt over the dev-lane admission facts. It satisfies the structural
 * qualification identity the supervisor requires; it is not a platform qualification receipt.
 */
function devLaneQualification(
  lane: DevLaneName,
  target: DevLaneOpenCodeTarget,
  sidecar: PortableSidecarRuntimeVerification,
  secureRead: DevLaneSecureReadBinding,
  runtimeSupervisor: VerifiedRuntimeSupervisor | undefined,
): LongLivedRuntimeQualification {
  const binding = JSON.stringify({
    lane,
    target,
    executableTreeSha256: sidecar.executableTreeSha256,
    helperSha256: secureRead.artifact.sha256,
    runtimeSupervisorSha256: runtimeSupervisor?.sha256,
  });
  return {
    platform: target === "windows-x64" ? "win32" : "darwin",
    arch: target === "macos-arm64" ? "arm64" : "x64",
    backend: target === "windows-x64" ? "windows-job-object" : "macos-app-sandbox",
    releaseReceipt: `sha256:${digestText(binding)}`,
  };
}

function helperRelativePath(target: DevLaneOpenCodeTarget): string {
  return `${DEV_LANE_HELPER_RELATIVE_PATH}${target === "windows-x64" ? ".exe" : ""}`;
}

function runtimeSupervisorRelativePath(target: DevLaneOpenCodeTarget): string {
  return `${DEV_LANE_RUNTIME_SUPERVISOR_RELATIVE_PATH}${target === "windows-x64" ? ".exe" : ""}`;
}

function secureReadTarget(
  target: DevLaneOpenCodeTarget,
): "win32-x64" | "darwin-arm64" | "darwin-x64" {
  if (target === "windows-x64") return "win32-x64";
  return target === "macos-arm64" ? "darwin-arm64" : "darwin-x64";
}

/** One lstat call: regular, non-symlink, single hard link — mirrors the hardened path helpers. */
function isRegularFile(path: string): boolean {
  try {
    const status = lstatSync(path, { bigint: true });
    return status.isFile() && !status.isSymbolicLink() && status.nlink === 1n;
  } catch {
    return false;
  }
}

function digestText(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/**
 * KEIKO-0180 (and #3099 P2 follow-up): SINGLE canonical formula shared by the production tree
 * walker, the discovery pipeline, and tests. Given a set of `(relativePath, sha256)` pairs,
 * produces the tree digest — locale-sorted (the payload lane matches `localeCompare`). The
 * production directory walker `hashDirectoryTree` DELEGATES to this function so a formula
 * change touches one place and every consumer (including the manager test fixture) moves with
 * it. A test that hand-restated the concatenation could formerly drift silently; that path is
 * now closed.
 */
export { computePortableSidecarPayloadTreeDigest } from "@oscharko-dev/keiko-security/portable-tree-attestation";

/**
 * Cross-process helper-source digest. The staging script records `sourceTreeSha256` in one
 * process and discovery re-derives it in another; a locale-dependent collation could diverge
 * between those processes and report a false stale helper, so this ordering is plain
 * code-unit comparison — locale-independent by construction. The staging script mirrors it.
 */
export function hashHelperSourceTree(root: string): string {
  return hashTree(root, compareCodeUnits);
}

function compareCodeUnits(left: string, right: string): number {
  if (left < right) return -1;
  return left > right ? 1 : 0;
}

function hashTree(root: string, order: (left: string, right: string) => number): string {
  const hash = createHash("sha256");
  for (const file of listFiles(root, order)) {
    const rel = relative(root, file).split(sep).join("/");
    hash.update(`${rel}\0${sha256FileSync(file)}\0`);
  }
  return hash.digest("hex");
}

function listFiles(
  root: string,
  order: (left: string, right: string) => number,
): readonly string[] {
  const out: string[] = [];
  if (!existsSync(root)) return out;
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const full = join(root, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full, order));
    else if (entry.isFile()) out.push(resolve(full));
  }
  return out.sort(order);
}

function readRecord(path: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    return record(parsed);
  } catch {
    return undefined;
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function isSha256(value: unknown): value is string {
  return typeof value === "string" && SHA256.test(value);
}
