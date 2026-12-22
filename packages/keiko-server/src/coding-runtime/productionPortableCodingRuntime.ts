import { createHash, randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import {
  assertWindowsLocalVolume,
  windowsLocalVolumeVerdict,
} from "@oscharko-dev/keiko-security/windows-local-volume";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
  type Stats,
} from "node:fs";
import { dirname, join } from "node:path";

import type { UpdatePortableTarget } from "@oscharko-dev/keiko-contracts";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import { UNKNOWN_CORRELATION_ID } from "../correlation.js";
import { processServerLogSink, processServerLogSinkFor } from "../process-log-sink.js";
import type {
  LongLivedRuntimeQualification,
  RuntimeQualificationComponentDigest,
  RuntimeQualificationReceiptBinding,
} from "@oscharko-dev/keiko-contracts/runtime/runtime-qualification";
import { qualificationFromReceipt } from "@oscharko-dev/keiko-sandbox";

import { productionUpdateFacts } from "../update-install-mode.js";
import {
  DEFAULT_SERVER_DIAGNOSTIC_SUMMARY,
  emitServerDiagnostic,
  serverDiagnosticFromError,
  type ServerDiagnosticSink,
} from "../diagnostics-log.js";
import {
  evaluatePortableSidecarAvailability,
  verifyPortableAttestedSidecars,
  type PortableSidecarRuntimeVerification,
} from "../update-portable-sidecar-verification.js";
import {
  inspectStagedSidecarPayload,
  verifyStagedSidecarPayloads,
} from "../update-portable-sidecar-staging-verification.js";
import {
  WINDOWS_PORTABLE_RUNTIME_APPROVAL,
  type CodingRuntimeArtifactApproval,
} from "./npmLaneRuntimeApprovals.js";
import {
  macosDeveloperIdRequirement,
  macosReleaseTeamIdentifier,
  macosTeamIdentifierFromOutput,
} from "./macosPortableCodeIdentity.js";
import {
  discardVerifiedHelperCopy,
  verifiedHelperExecutionCopy,
  type HelperCopyRemovalDeps,
  type VerifiedHelperExecutionCopy,
} from "./nativeRuntimeProcessBackend.js";
import {
  unavailableHelperReason,
  type HelperUnavailable,
  type WorkbenchHelperStatus,
} from "./windowsHelperAvailability.js";
import { safeRealDirectory, safeRealFile } from "./nativeRuntimeProcessPaths.js";
import { declaredPortableRuntimeLane, type PortableRuntimeLane } from "./portableRuntimeLane.js";
import { verifyLinuxQualificationBundle } from "./linuxPortableSigstore.js";
import {
  windowsPublisherIdentityMatches,
  windowsSignerIdentity,
  windowsSystemEnvironment,
} from "./windowsPortableAuthenticode.js";
import {
  generationBindingMatchesPackageLayout,
  parseWindowsGenerationBinding,
  portablePackageLayout,
  resolveWindowsGenerationLayout,
  type PortablePackageLayout,
} from "../update-portable-windows-generation.js";
import { sha256FileSync } from "../file-sha256.js";

const ACTIVATION_PATH = ".portable/runtime-activation.json";
const QUALIFICATION_RECEIPT_PATH = ".portable/runtime-qualification.json";
const QUALIFICATION_SIGSTORE_BUNDLE_PATH = ".portable/runtime-qualification.sigstore.json";
const DIGEST = /^[a-f0-9]{64}$/u;
const MAX_ATTESTATION_BYTES = 65_536;
const MAX_WINDOWS_SETUP_BYTES = 64 * 1024;
const MAX_WINDOWS_LAUNCHER_BYTES = 64 * 1024 * 1024;
const WINDOWS_IDENTITY_READ_CHUNK_BYTES = 64 * 1024;
const WINDOWS_IDENTITY_READ_DEADLINE_MS = 5_000;
const MACOS_SYSTEM_EXTENSION_IDENTIFIER = "com.oscharko.keiko.runtime-monitor.systemextension";
const TARGETS = new Set<UpdatePortableTarget>([
  "linux-x64",
  "windows-x64",
  "macos-arm64",
  "macos-x64",
]);

export interface QualifiedPortableOpenCodeRuntime extends WorkbenchHelperStatus {
  readonly installRoot: string;
  readonly target: UpdatePortableTarget;
  readonly manifest: Readonly<Record<string, unknown>>;
  readonly sidecar: PortableSidecarRuntimeVerification;
  readonly qualification: LongLivedRuntimeQualification;
  readonly nativeHelperPath?: string | undefined;
  readonly nativeHelperSha256?: string | undefined;
  /** Set only after this complete evaluation artifact matches the server's independent pins. */
  readonly windowsGatewayHelperSha256?: string;
  /**
   * The lane this artifact DECLARES in its own activation document (ADR-0163 D9). The field is
   * deliberately not called `evidenceClass` or `lane`: both names are structural discriminators
   * elsewhere (`"evidenceClass" in portable` at productionOpenCodeActivation.ts and
   * `"lane" in portable` there and in productionOpenCodeBackend.ts), and either would silently
   * reroute every packaged runtime to a different code path with no diagnostic.
   */
  readonly platformAssurance: PortableRuntimeLane;
}

interface PortableRuntimeAttestationPort {
  readReceipt(input: {
    readonly installRoot: string;
    readonly resourceRoot: string;
    readonly target: UpdatePortableTarget;
  }): unknown;
}

export interface PortableRuntimeCommandOptions {
  readonly env: NodeJS.ProcessEnv;
  readonly maxBuffer?: number | undefined;
  readonly timeout: number;
  readonly windowsHide?: boolean | undefined;
}

export interface PortableRuntimeCommandResult {
  readonly status: number | null;
  readonly stderr: string;
  readonly stdout: string;
}

export type PortableRuntimeCommandRunner = (
  command: string,
  args: readonly string[],
  options: PortableRuntimeCommandOptions,
) => PortableRuntimeCommandResult;

export interface PortableOpenCodeDiscoveryInput {
  readonly workbench?: boolean | undefined;
  readonly env: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform | undefined;
  readonly arch?: string | undefined;
  /** Resource root injection for deterministic tests; production derives it from the package. */
  readonly installRoot?: string | undefined;
  readonly attestation?: PortableRuntimeAttestationPort | undefined;
  readonly diagnostics?: ServerDiagnosticSink | undefined;
  /** The logical operation a discovery failure belongs to; absent, the failure line gets its own id. */
  readonly correlationId?: string | undefined;
  readonly activityLog?: ServerLogSink | undefined;
  /** Test seam for the lane-downgrade probe; production spawns the real platform verifier. */
  readonly commandRunner?: PortableRuntimeCommandRunner | undefined;
  /** Hermetic artifact fixture seam; production never supplies its own approval. */
  readonly windowsPortableApproval?: CodingRuntimeArtifactApproval | undefined;
}

interface PortableRuntimeCandidate extends WorkbenchHelperStatus {
  readonly installRoot: string;
  readonly resourceRoot: string;
  readonly target: UpdatePortableTarget;
  readonly activation: Record<string, unknown>;
  readonly activationSha256: string;
  readonly sourceCommitSha: string;
  readonly supervisorSha256: string;
  readonly secureReadSha256: string;
  readonly runtimeComponents?: readonly RuntimeQualificationComponentDigest[];
  readonly sidecar: PortableSidecarRuntimeVerification;
  readonly platformAssurance: PortableRuntimeLane;
}

interface TrustedPortableRoots {
  readonly installRoot: string;
  readonly resourceRoot: string;
  readonly packageLayout?: PortablePackageLayout | undefined;
}

interface BoundActivation {
  readonly activation: Record<string, unknown>;
  readonly activationPath: string;
  readonly sourceCommitSha: string;
}

interface CandidateRuntimeBindings extends WorkbenchHelperStatus {
  readonly supervisorSha256: string;
  readonly secureReadSha256: string;
  readonly runtimeComponents?: readonly RuntimeQualificationComponentDigest[];
  readonly sidecar: PortableSidecarRuntimeVerification;
}

/**
 * Discovers the packaged portable OpenCode runtime. An absent installation — no install root or
 * no `.portable/setup-manifest.json` presence marker, the expected state on dev machines — is a
 * silent "not found" that returns undefined. Only a PRESENT installation that fails verification
 * (unreadable or malformed manifests, partial tree, attestation errors) emits the redacted
 * discovery diagnostic (audit finding F-12c).
 */
export function releasedWindowsGatewayHelperPin(runtime: {
  readonly target: UpdatePortableTarget;
  readonly platformAssurance: PortableRuntimeLane;
  readonly nativeHelperSha256?: string | undefined;
  readonly windowsGatewayHelperSha256?: string;
}): string | undefined {
  if (runtime.target !== "windows-x64") return undefined;
  if (runtime.platformAssurance === "release-qualified") return runtime.nativeHelperSha256;
  return runtime.windowsGatewayHelperSha256 === runtime.nativeHelperSha256
    ? runtime.windowsGatewayHelperSha256
    : undefined;
}

// A status read that could not run the verified helper, or could not remove its private copy,
// leaves one body-free diagnostic; the read itself still answers null, the unknown state (#4068).
function recordGatewayStatusFailure(operation: string, error: unknown): void {
  emitServerDiagnostic(
    undefined,
    serverDiagnosticFromError({
      correlationId: randomUUID(),
      operation,
      source: "coding.runtime.windows-gateway-service",
      error,
      redact: () => DEFAULT_SERVER_DIAGNOSTIC_SUMMARY,
    }),
  );
}

function verifiedStatusHelper(
  helperPath: string,
  helperSha256: string,
  removal: HelperCopyRemovalDeps,
): VerifiedHelperExecutionCopy | undefined {
  try {
    return verifiedHelperExecutionCopy(helperPath, helperSha256, removal);
  } catch (error) {
    recordGatewayStatusFailure("coding.runtime.windows-gateway-service.verify", error);
    return undefined;
  }
}

/**
 * Asks the attested helper for the broker state without blocking the event loop; resolves to null
 * when it did not run to an exit, including a refused digest, a spawn failure or the 2 s timeout
 * (#4068). It never rejects, and the private copy is removed on every path.
 */
export function readWindowsGatewayServiceStatus(
  helperPath: string,
  helperSha256: string,
): Promise<number | null> {
  return runVerifiedWindowsGatewayHelper(
    helperPath,
    helperSha256,
    ["--gateway-service-status", helperSha256],
    2_000,
  );
}

// A UAC approval waits on the human; past this bound the request ends as failed, never as ready.
const GATEWAY_INSTALL_TIMEOUT_MS = 15 * 60_000;

/**
 * The Workbench's Repair: the same idempotent `--gateway-service-install` command `keiko
 * gateway-service repair` runs. The helper raises the one UAC prompt itself and re-verifies its own
 * bytes against the pin before anything is copied; Node never runs elevated. Resolves to the exit
 * code, or null when it did not run to an exit.
 */
export function installWindowsGatewayService(
  helperPath: string,
  helperSha256: string,
): Promise<number | null> {
  return runVerifiedWindowsGatewayHelper(
    helperPath,
    helperSha256,
    ["--gateway-service-install", helperSha256],
    GATEWAY_INSTALL_TIMEOUT_MS,
  );
}

/**
 * Runs one `--gateway-service-*` command of the attested helper: the digest is checked and a
 * private copy of the verified bytes runs, never the path that could be swapped after discovery.
 * Resolves to the exit code, or null when it did not run to an exit (a refused digest, a spawn
 * failure or the timeout). It never rejects, and the private copy is removed on every path. The
 * Workbench, `keiko gateway-service` and the automatic setup after `keiko start` share it.
 */
export function runVerifiedWindowsGatewayHelper(
  helperPath: string,
  helperSha256: string,
  args: readonly string[],
  timeoutMs: number,
  removal: HelperCopyRemovalDeps = {},
): Promise<number | null> {
  return new Promise((resolve) => {
    // The same digest check a launch applies: bytes that do not match the pin never execute, and the
    // helper that runs is a private copy of the verified bytes, not the path that could be swapped.
    const copy = verifiedStatusHelper(helperPath, helperSha256, removal);
    if (copy === undefined) {
      resolve(null);
      return;
    }
    let settled = false;
    const finish = (code: number | null): void => {
      if (settled) return;
      settled = true;
      // The answer waits for the copy's removal, so a short-lived CLI does not leave it behind. The
      // helper has exited by now; Windows may still hold its file for a moment, which the bounded
      // retry absorbs without a diagnostic. Only a copy that stays is recorded.
      void discardVerifiedHelperCopy(copy, {
        operation: "coding.runtime.windows-gateway-service.cleanup",
        source: "coding.runtime.windows-gateway-service",
      }).then(() => {
        resolve(code);
      });
    };
    try {
      const child = spawn(copy.path, [...args], {
        stdio: "ignore",
        windowsHide: true,
        shell: false,
        timeout: timeoutMs,
      });
      child.once("error", (error) => {
        recordGatewayStatusFailure("coding.runtime.windows-gateway-service.spawn", error);
        finish(null);
      });
      child.once("close", finish);
    } catch (error) {
      recordGatewayStatusFailure("coding.runtime.windows-gateway-service.spawn", error);
      finish(null);
    }
  });
}

/** The helper `keiko gateway-service` may install: only the bytes a launch would accept (#4068). */
export function discoverReleasedWindowsGatewayHelper(input: PortableOpenCodeDiscoveryInput):
  | {
      readonly helperPath: string;
      readonly helperSha256: string;
      readonly lane: "release-qualified" | "portable-evaluation";
    }
  | undefined {
  const runtime = discoverQualifiedPortableOpenCode({ ...input, workbench: false });
  const helperSha256 = runtime === undefined ? undefined : releasedWindowsGatewayHelperPin(runtime);
  return runtime?.nativeHelperPath === undefined || helperSha256 === undefined
    ? undefined
    : {
        helperPath: runtime.nativeHelperPath,
        helperSha256,
        lane:
          runtime.platformAssurance === "release-qualified"
            ? "release-qualified"
            : "portable-evaluation",
      };
}

/**
 * Whether this Keiko runs from a desktop (portable) package layout at all, whatever its runtime
 * verified to: a runtime that failed verification is then the desktop package's, not a missing
 * npm package (the Workbench names the right step). Structural only: no file is read or trusted.
 */
export function portableInstallLayoutPresent(input: PortableOpenCodeDiscoveryInput): boolean {
  const target = runtimeTarget(input.platform ?? process.platform, input.arch ?? process.arch);
  if (target === undefined) return false;
  // An injected resource root is a portable fixture by construction.
  if (input.installRoot !== undefined) return true;
  return portablePackageLayout(target, productionUpdateFacts(input.env).packageRoot) !== undefined;
}

/** Why a Windows portable install cannot offer its bundled runtime although it is one (#4358). */
export type PortableInstallVolumeRefusal = "install-volume-not-local" | "install-volume-unverified";

interface PortableVolumeRefused {
  readonly volumeRefusal: PortableInstallVolumeRefusal;
}

/** The bundled runtime, the closed reason its install folder forbids it, or nothing to offer. */
export type PortableOpenCodeDiscovery =
  | { readonly runtime: QualifiedPortableOpenCodeRuntime }
  | { readonly unavailableReason: PortableInstallVolumeRefusal }
  | undefined;

export function discoverQualifiedPortableOpenCode(
  input: PortableOpenCodeDiscoveryInput,
): QualifiedPortableOpenCodeRuntime | undefined {
  const discovery = discoverPortableOpenCode(input);
  return discovery !== undefined && "runtime" in discovery ? discovery.runtime : undefined;
}

export function discoverPortableOpenCode(
  input: PortableOpenCodeDiscoveryInput,
): PortableOpenCodeDiscovery {
  try {
    const candidate = portableRuntimeCandidate(input);
    if (candidate === undefined) return undefined;
    if ("volumeRefusal" in candidate) return { unavailableReason: candidate.volumeRefusal };
    const runtime = qualifiedRuntime(
      candidate,
      input.attestation,
      input.windowsPortableApproval ?? WINDOWS_PORTABLE_RUNTIME_APPROVAL,
    );
    if (runtime !== undefined) recordNativeLinuxHelper(input, candidate, runtime);
    return runtime === undefined ? undefined : { runtime };
  } catch (error) {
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
    return undefined;
  }
}

const NATIVE_LINUX_HELPER_BOUND_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "portable.runtime.native-helper-bound",
  category: "process",
  owner: "keiko-server",
  emitter: "coding-runtime.productionPortableCodingRuntime.recordNativeLinuxHelper",
  fields: {
    target: {
      type: "string",
      dataClass: "safe-platform-class",
      required: true,
      values: ["linux-x64"],
    },
    helperSha256: { type: "string", dataClass: "digest", required: true, maxLength: 64 },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "process-lifecycle",
  failureClasses: ["portable-native-helper-binding"],
  proofIds: ["portable.runtime.native-helper-bound.emitted-line"],
  releaseImpact: "patch",
});

function recordNativeLinuxHelper(
  input: PortableOpenCodeDiscoveryInput,
  candidate: PortableRuntimeCandidate,
  runtime: QualifiedPortableOpenCodeRuntime,
): void {
  if (
    runtime.target !== "linux-x64" ||
    !runtime.nativeHelperPath?.endsWith("/runtime/native/keiko-runtime-supervisor")
  )
    return;
  (input.activityLog ?? processServerLogSink()).write(
    activityLogEvent(
      NATIVE_LINUX_HELPER_BOUND_OPERATION,
      { correlationId: randomUUID() },
      { target: "linux-x64", helperSha256: candidate.supervisorSha256 },
    ),
  );
}

function portableRuntimeCandidate(
  input: PortableOpenCodeDiscoveryInput,
): PortableRuntimeCandidate | PortableVolumeRefused | undefined {
  const target = runtimeTarget(input.platform ?? process.platform, input.arch ?? process.arch);
  if (target === undefined) return undefined;
  const roots = trustedPortableRoots(input, target);
  if (roots === undefined || "volumeRefusal" in roots) return roots;
  const selectedRoots = setupBoundRoots(roots, target);
  if (selectedRoots === undefined) return undefined;
  const bound = boundActivation(selectedRoots.resourceRoot, target);
  if (bound === undefined) return undefined;
  const platformAssurance = honouredLane(bound.activation, selectedRoots, target, input);
  if (platformAssurance === undefined) return undefined;
  const bindings = candidateRuntimeBindings(
    selectedRoots.resourceRoot,
    bound.activation,
    target,
    platformAssurance,
    input.workbench === true,
  );
  if (bindings === undefined) return undefined;
  return {
    ...selectedRoots,
    target,
    activation: bound.activation,
    activationSha256: sha256FileSync(bound.activationPath),
    sourceCommitSha: bound.sourceCommitSha,
    ...bindings,
    platformAssurance,
  };
}

function candidateRuntimeBindings(
  root: string,
  activation: Record<string, unknown>,
  target: UpdatePortableTarget,
  lane: PortableRuntimeLane,
  workbench: boolean,
): CandidateRuntimeBindings | undefined {
  const helpers = boundHelperDigests(root, activation, target, workbench);
  if (helpers === undefined) return undefined;
  const sidecar = qualifiedSidecar(root, activation, target, lane);
  if (sidecar === undefined) return undefined;
  const runtimeComponents = boundRuntimeComponents(root, activation, target);
  if (target === "linux-x64" && runtimeComponents === undefined) {
    throw new Error("runtime-component-binding-invalid");
  }
  return {
    ...helpers,
    ...(runtimeComponents === undefined ? {} : { runtimeComponents }),
    sidecar,
  };
}

/**
 * The lane this artifact declares, once it is safe to honour. The evaluation lane is refused on an
 * install that carries a release signature — see releaseSignedInstall for why that anchor is the
 * only one an artifact cannot forge from inside itself.
 */
function honouredLane(
  activation: Record<string, unknown>,
  roots: TrustedPortableRoots,
  target: UpdatePortableTarget,
  input: PortableOpenCodeDiscoveryInput,
): PortableRuntimeLane | undefined {
  const declared = artifactDeclaredLane(activation);
  if (declared === undefined) return undefined;
  if (target === "linux-x64" && declared !== "release-qualified") return undefined;
  if (
    declared === "evaluation-unqualified" &&
    releaseSignedInstall(roots.installRoot, roots.resourceRoot, target, input.commandRunner)
  ) {
    return undefined;
  }
  return declared;
}

/**
 * Public form of the release-signature anchor for other launch surfaces. The portable launcher
 * uses it to decide whether platform runtime containment can exist at all: an install that carries
 * no release signature can never load its Endpoint Security extension, so the launcher skips
 * the activation attempt there. A probe that cannot answer reports "signed", keeping the
 * release-signature checks in force.
 */
export function portableInstallCarriesReleaseSignature(
  root: string,
  target: UpdatePortableTarget,
  commandRunner?: PortableRuntimeCommandRunner,
): boolean {
  return releaseSignedInstall(root, root, target, commandRunner);
}

/**
 * Refuses a LANE DOWNGRADE. The evaluation lane is a property of an artifact that was never signed,
 * and honouring it is what turns off `codesign --verify --deep` / the Authenticode publisher match
 * further down. But the declaration lives in `.portable/runtime-activation.json`, inside the
 * resource root — so without this check, anyone able to rewrite that one file could switch off the
 * very seal that would have detected the rewrite, and every surviving predicate would still pass
 * because they are all recomputed against the manifest the attacker now owns.
 *
 * The anchor therefore has to be something the artifact cannot forge from inside itself: the
 * platform's own answer to "is this install signed?". A release-signed macOS bundle reports a real
 * `TeamIdentifier`; an unsigned or ad-hoc one reports `not set` (measured). A release-signed Windows
 * launcher yields a signer thumbprint; an unsigned one yields none. So an unsigned evaluation build
 * is unaffected, and a signed install can never be talked out of its own verification.
 *
 * A probe that cannot answer is treated as "signed" — the fail-closed direction, since the only
 * thing this predicate may do is REFUSE the weaker lane.
 */
function releaseSignedInstall(
  installRoot: string,
  resourceRoot: string,
  target: UpdatePortableTarget,
  commandRunner: PortableRuntimeCommandRunner | undefined,
): boolean {
  // Linux has no platform code-signing seal equivalent to Authenticode or Developer ID. Its
  // production runtime is admitted only through the OIDC-attested qualification lane, so Linux
  // may never self-declare the weaker evaluation lane.
  if (target === "linux-x64") return true;
  const signedCode = releaseSignedCodePath(installRoot, resourceRoot, target);
  // No signable code where a real install always has some: there is no release seal to downgrade
  // FROM, so this is not the attack this predicate guards. Discovery's own checks still apply.
  if (signedCode === undefined) return false;
  try {
    const run = commandRunner ?? runPortableRuntimeCommand;
    if (target === "windows-x64") {
      return (
        windowsSignerIdentity(signedCode, (command, args, options) =>
          run(command, args, { env: options.env, timeout: options.timeout }),
        ) !== undefined
      );
    }
    const result = run("/usr/bin/codesign", ["-d", "--verbose=4", signedCode], {
      env: { PATH: "/usr/bin:/usr/sbin" },
      timeout: 15_000,
    });
    if (result.status !== 0) return false;
    return macosTeamIdentifierFromOutput(`${result.stdout}\n${result.stderr}`) !== undefined;
  } catch {
    // The probe itself failed on code that IS present. Refusing the weaker lane is the only
    // fail-closed direction available here.
    return true;
  }
}

/** The signed artifact for the target, or undefined when the install carries none. */
function releaseSignedCodePath(
  installRoot: string,
  resourceRoot: string,
  target: UpdatePortableTarget,
): string | undefined {
  try {
    return target === "windows-x64"
      ? safeRealFile(join(installRoot, "Keiko.exe"))
      : macosRuntimeCodePaths(resourceRoot).appRoot;
  } catch {
    return undefined;
  }
}

/**
 * The lane is a fact the artifact declares about ITSELF, never an argument a caller supplies, and
 * it must be declared coherently artifact-wide. A staging or pull-request artifact resolves to
 * `undefined` and is refused here, before any other work; a hand-edited manifest that declares one
 * lane at the top level and another in a sidecar or native-helper signing block is a refusal, not
 * a partial waiver.
 */
function artifactDeclaredLane(
  activation: Record<string, unknown>,
): PortableRuntimeLane | undefined {
  const declared = declaredPortableRuntimeLane(record(activation.security));
  if (declared === undefined) return undefined;
  const blocks = [
    ...signingBlocks(activation.sidecarRuntimes),
    ...signingBlocks(activation.nativeHelpers),
  ];
  if (blocks.length === 0) return undefined;
  return blocks.every((block) => blockDeclaresLane(block, declared)) ? declared : undefined;
}

function signingBlocks(entries: unknown): readonly (Record<string, unknown> | undefined)[] {
  return Array.isArray(entries) ? entries.map((entry) => record(record(entry)?.signing)) : [];
}

/**
 * The native-helper signing block carries `verificationStatus` but no `verificationPolicy`, so the
 * lane is matched on the status alone for those; sidecar blocks carry the full declared pair.
 */
function blockDeclaresLane(
  block: Record<string, unknown> | undefined,
  lane: PortableRuntimeLane,
): boolean {
  if (block === undefined) return false;
  if (block.verificationPolicy !== undefined) return declaredPortableRuntimeLane(block) === lane;
  return (
    block.verificationStatus ===
    (lane === "release-qualified" ? "verified-production" : "evaluation-unqualified")
  );
}

function boundActivation(root: string, target: UpdatePortableTarget): BoundActivation | undefined {
  const activationPath = safeRealFile(join(root, ...ACTIVATION_PATH.split("/")));
  const activation = readRecord(activationPath);
  if (activation === undefined || activationTarget(activation) !== target) return undefined;
  const sourceCommitSha = stringField(activation, "sourceCommitSha", /^[a-f0-9]{40}$/u);
  return sourceCommitSha === undefined
    ? undefined
    : { activation, activationPath, sourceCommitSha };
}

function qualifiedRuntime(
  candidate: PortableRuntimeCandidate,
  port: PortableRuntimeAttestationPort | undefined,
  windowsApproval: CodingRuntimeArtifactApproval,
): QualifiedPortableOpenCodeRuntime | undefined {
  const binding = receiptBinding(candidate);
  const qualification =
    candidate.platformAssurance === "evaluation-unqualified"
      ? evaluationQualification(candidate, binding)
      : platformQualification(candidate, binding, port);
  if (qualification === undefined) return undefined;
  const gatewayPin = approvedWindowsEvaluationHelper(candidate, windowsApproval);
  if (unapprovedPartialRuntime(candidate, gatewayPin)) return undefined;
  return {
    // This legacy field is consumed as the immutable resource root by the backend and secure-read
    // pipeline. Keep that contract while using candidate.installRoot for root-level authorities.
    installRoot: candidate.resourceRoot,
    target: candidate.target,
    manifest: candidate.activation,
    sidecar: candidate.sidecar,
    qualification,
    ...(candidate.readerUnavailable ? { readerUnavailable: candidate.readerUnavailable } : {}),
    ...(candidate.windowsSupervisorUnavailable
      ? { windowsSupervisorUnavailable: candidate.windowsSupervisorUnavailable }
      : {
          nativeHelperSha256: candidate.supervisorSha256,
          ...(gatewayPin === undefined ? {} : { windowsGatewayHelperSha256: gatewayPin }),
          nativeHelperPath: helperPath(
            candidate.resourceRoot,
            candidate.target,
            "keiko-runtime-supervisor",
            candidate.activation,
          ),
        }),
    platformAssurance: candidate.platformAssurance,
  };
}

// A Windows evaluation manifest alone cannot authorize an absent image.
function unapprovedPartialRuntime(
  candidate: PortableRuntimeCandidate,
  gatewayPin: string | undefined,
): boolean {
  return (
    candidate.target === "windows-x64" &&
    candidate.platformAssurance === "evaluation-unqualified" &&
    (candidate.windowsSupervisorUnavailable !== undefined ||
      candidate.readerUnavailable !== undefined) &&
    gatewayPin === undefined
  );
}

/** A coherent, independently pinned artifact may use the existing broker, never a manifest's claim. */
function approvedWindowsEvaluationHelper(
  candidate: PortableRuntimeCandidate,
  approval: CodingRuntimeArtifactApproval,
): string | undefined {
  if (
    candidate.target !== "windows-x64" ||
    candidate.platformAssurance !== "evaluation-unqualified"
  )
    return undefined;
  const supervisor = approval.runtimeSupervisor;
  if (
    supervisor === undefined ||
    !approvedHelper(
      candidate,
      "keiko-runtime-supervisor",
      supervisor.sha256,
      supervisor.sizeBytes,
    ) ||
    !approvedHelper(
      candidate,
      "keiko-secure-workspace-read",
      approval.helperSha256,
      approval.helperSizeBytes,
    ) ||
    !approvedSidecar(candidate.sidecar, approval)
  )
    return undefined;
  // Discovery already rehashes the executable/tree. This also binds the actual license and SBOM
  // files to their approved digests, so matching metadata cannot vouch for different evidence.
  verifyStagedSidecarPayloads({
    resourceRoot: candidate.resourceRoot,
    sidecars: [candidate.sidecar],
  });
  return candidate.supervisorSha256;
}

function approvedHelper(
  candidate: PortableRuntimeCandidate,
  name: string,
  sha256: string,
  sizeBytes: number,
): boolean {
  // The binding already checked each declared helper and the bytes of every available file.
  const helpers = candidate.activation.nativeHelpers;
  if (!Array.isArray(helpers)) return false;
  const helper = helpers.map(record).find((entry) => entry?.name === name);
  return helper?.shippedSha256 === sha256 && helper.sizeBytes === sizeBytes;
}

function approvedSidecar(
  sidecar: PortableSidecarRuntimeVerification,
  approval: CodingRuntimeArtifactApproval,
): boolean {
  return (
    sidecar.summary.upstreamVersion === approval.upstreamVersion &&
    sidecar.summary.adapterName === approval.adapterName &&
    sidecar.summary.adapterVersion === approval.adapterVersion &&
    sidecar.executableTreeSha256 === approval.executableTreeSha256 &&
    sidecar.licenseEvidenceSha256 === approval.licenseSha256 &&
    sidecar.sbomEvidenceSha256 === approval.sbomSha256 &&
    sidecar.protocolSchemaRawSha256 === approval.protocolSchemaSha256
  );
}

function receiptBinding(candidate: PortableRuntimeCandidate): RuntimeQualificationReceiptBinding {
  return {
    platformTarget: candidate.target,
    sourceCommitSha: candidate.sourceCommitSha,
    activationManifestSha256: candidate.activationSha256,
    supervisorSha256: candidate.supervisorSha256,
    secureReadSha256: candidate.secureReadSha256,
    sidecars: [
      { name: candidate.sidecar.summary.name, sha256: candidate.sidecar.summary.payloadSha256 },
    ],
    ...(candidate.runtimeComponents === undefined
      ? {}
      : { runtimeComponents: candidate.runtimeComponents }),
  };
}

function platformQualification(
  candidate: PortableRuntimeCandidate,
  binding: RuntimeQualificationReceiptBinding,
  port: PortableRuntimeAttestationPort | undefined,
): LongLivedRuntimeQualification | undefined {
  const receipt = (port ?? PLATFORM_ATTESTATION).readReceipt({
    installRoot: candidate.installRoot,
    resourceRoot: candidate.resourceRoot,
    target: candidate.target,
  });
  const result = qualificationFromReceipt(receipt, binding);
  if (!result.ok) throw new Error("runtime-qualification-binding-invalid");
  return result.qualification;
}

/**
 * THE ONE PLACE THE PLATFORM-ATTESTATION WAIVER LIVES (ADR-0163 D9). On the declared evaluation
 * lane the codesign/spctl/system-extension chain and the Authenticode carrier probe are skipped
 * STRUCTURALLY — never attempted and tolerated on failure — and the qualification is synthesized
 * from the same binding the platform receipt would have had to match.
 *
 * It cannot be routed through `qualificationFromReceipt`: `backendMatchesTarget` forces
 * `macos-endpoint-security` for macOS receipts, and an unsigned build has no Endpoint Security
 * system extension, so a synthetic receipt would have to FORGE a containment claim. The declared
 * backend here is the containment the build actually has — a Job Object on Windows, the app
 * sandbox on macOS.
 *
 * The receipt is computed over the COMPLETE binding, so the activation-manifest digest, both
 * native-helper digests and the sidecar payload digest all stay load-bearing for the runtime
 * identity: a swapped supervisor binary still changes the receipt.
 */
function evaluationQualification(
  candidate: PortableRuntimeCandidate,
  binding: RuntimeQualificationReceiptBinding,
): LongLivedRuntimeQualification {
  const windows = candidate.target === "windows-x64";
  return {
    platform: windows ? "win32" : "darwin",
    // macos-arm64 is the only Apple Silicon target; the other two are x64.
    arch: candidate.target === "macos-arm64" ? "arm64" : "x64",
    backend: windows ? "windows-job-object" : "macos-app-sandbox",
    releaseReceipt: `sha256:${sha256Text(
      JSON.stringify({ lane: "evaluation-unqualified", ...binding }),
    )}`,
  };
}

const PLATFORM_ATTESTATION: PortableRuntimeAttestationPort = Object.freeze({
  readReceipt: ({
    installRoot,
    resourceRoot,
    target,
  }: {
    readonly installRoot: string;
    readonly resourceRoot: string;
    readonly target: UpdatePortableTarget;
  }): unknown => readPlatformAttestation(installRoot, resourceRoot, target),
});

function readPlatformAttestation(
  installRoot: string,
  resourceRoot: string,
  target: UpdatePortableTarget,
): unknown {
  if (target === "windows-x64") {
    return readWindowsAttestation(resourceRoot, runPortableRuntimeCommand, installRoot);
  }
  if (target === "linux-x64") return readLinuxAttestation(resourceRoot);
  return readMacosAttestation(resourceRoot, target);
}

export function readLinuxAttestation(resourceRoot: string): unknown {
  const receiptPath = safeRealFile(join(resourceRoot, ...QUALIFICATION_RECEIPT_PATH.split("/")));
  const bundlePath = safeRealFile(
    join(resourceRoot, ...QUALIFICATION_SIGSTORE_BUNDLE_PATH.split("/")),
  );
  const receipt = readBoundedFile(receiptPath);
  const bundle = JSON.parse(readBoundedFile(bundlePath).toString("utf8")) as unknown;
  verifyLinuxQualificationBundle(receipt, bundle);
  const parsed: unknown = JSON.parse(receipt.toString("utf8"));
  return record(parsed);
}

function readBoundedFile(path: string): Buffer {
  const size = statSync(path).size;
  if (size <= 0 || size > MAX_ATTESTATION_BYTES) {
    throw new Error("runtime-attestation-size-invalid");
  }
  return readFileSync(path);
}

export function readWindowsAttestation(
  resourceRoot: string,
  run: PortableRuntimeCommandRunner = runPortableRuntimeCommand,
  installRoot: string = resourceRoot,
): unknown {
  const executable = safeRealFile(
    join(resourceRoot, "runtime", "native", "keiko-runtime-attestation.exe"),
  );
  const launcher = safeRealFile(join(installRoot, "Keiko.exe"));
  verifyWindowsSignature(launcher, executable, run);
  const result = run(executable, ["--emit"], {
    env: windowsSystemEnvironment(),
    windowsHide: true,
    timeout: 10_000,
    maxBuffer: MAX_ATTESTATION_BYTES,
  });
  if (result.status !== 0 || result.stderr !== "" || Buffer.byteLength(result.stdout) === 0) {
    throw new Error("runtime-attestation-unavailable");
  }
  return JSON.parse(result.stdout);
}

function verifyWindowsSignature(
  launcher: string,
  executable: string,
  run: PortableRuntimeCommandRunner,
): void {
  if (!windowsPublisherIdentityMatches(launcher, executable, run)) {
    throw new Error("runtime-attestation-signature-invalid");
  }
}

export function readMacosAttestation(
  resourceRoot: string,
  target: Extract<UpdatePortableTarget, "macos-arm64" | "macos-x64">,
  run: PortableRuntimeCommandRunner = runPortableRuntimeCommand,
  expectedTeamIdentifier: string | undefined = macosReleaseTeamIdentifier(),
): unknown {
  const paths = macosRuntimeCodePaths(resourceRoot);
  const teamIdentifier = readMacosTeamIdentifier(paths.appRoot, run);
  if (expectedTeamIdentifier === undefined || teamIdentifier !== expectedTeamIdentifier) {
    throw new Error("runtime-app-seal-invalid");
  }
  const bundleIdentifier = `dev.oscharko.keiko.${target}`;
  runMacosVerifier(
    "/usr/bin/codesign",
    [
      "--verify",
      "--deep",
      "--strict",
      `-R=${macosDeveloperIdRequirement(expectedTeamIdentifier, bundleIdentifier)}`,
      paths.appRoot,
    ],
    run,
  );
  runMacosVerifier("/usr/sbin/spctl", ["--assess", "--type", "execute", paths.appRoot], run);
  verifyMacosNestedCode(paths.manager, macosDeveloperIdRequirement(expectedTeamIdentifier), run);
  verifyMacosNestedCode(
    paths.systemExtension,
    macosDeveloperIdRequirement(expectedTeamIdentifier, MACOS_SYSTEM_EXTENSION_IDENTIFIER),
    run,
  );
  // The receipt binds the release artifact. The native supervisor proves monitor availability
  // when it starts a run; discovery never needs to execute the extension manager.
  return readRecord(safeRealFile(join(resourceRoot, ...QUALIFICATION_RECEIPT_PATH.split("/"))));
}

function macosRuntimeCodePaths(resourceRoot: string): {
  readonly appRoot: string;
  readonly manager: string;
  readonly systemExtension: string;
} {
  const appRoot = safeRealDirectory(dirname(dirname(resourceRoot)));
  return {
    appRoot,
    manager: safeRealFile(join(appRoot, "Contents", "MacOS", "KeikoSystemExtensionManager")),
    systemExtension: safeRealDirectory(
      join(appRoot, "Contents", "Library", "SystemExtensions", MACOS_SYSTEM_EXTENSION_IDENTIFIER),
    ),
  };
}

function readMacosTeamIdentifier(appRoot: string, run: PortableRuntimeCommandRunner): string {
  const result = run("/usr/bin/codesign", ["-d", "--verbose=4", appRoot], {
    env: { PATH: "/usr/bin:/usr/sbin" },
    timeout: 15_000,
  });
  const identifier =
    result.status === 0
      ? macosTeamIdentifierFromOutput(`${result.stdout}\n${result.stderr}`)
      : undefined;
  if (identifier === undefined) throw new Error("runtime-app-seal-invalid");
  return identifier;
}

function verifyMacosNestedCode(
  path: string,
  requirement: string,
  run: PortableRuntimeCommandRunner,
): void {
  runMacosVerifier(
    "/usr/bin/codesign",
    ["--verify", "--deep", "--strict", `-R=${requirement}`, path],
    run,
  );
}

function runMacosVerifier(
  command: string,
  args: readonly string[],
  run: PortableRuntimeCommandRunner,
): void {
  const result = run(command, args, {
    env: { PATH: "/usr/bin:/usr/sbin" },
    timeout: 15_000,
  });
  if (result.status !== 0) throw new Error("runtime-app-seal-invalid");
}

function runPortableRuntimeCommand(
  command: string,
  args: readonly string[],
  options: PortableRuntimeCommandOptions,
): PortableRuntimeCommandResult {
  return spawnSync(command, [...args], {
    encoding: "utf8",
    env: options.env,
    maxBuffer: options.maxBuffer,
    shell: false,
    timeout: options.timeout,
    windowsHide: options.windowsHide,
  });
}

function trustedPortableRoots(
  input: PortableOpenCodeDiscoveryInput,
  target: UpdatePortableTarget,
): TrustedPortableRoots | PortableVolumeRefused | undefined {
  const packageLayout =
    input.installRoot === undefined
      ? portablePackageLayout(target, productionUpdateFacts(input.env).packageRoot)
      : undefined;
  if (target === "windows-x64") {
    const lexicalInstallRoot = input.installRoot ?? packageLayout?.installRoot;
    if (lexicalInstallRoot === undefined) return undefined;
    try {
      // This must precede realpathSync: a canonical path is evidence, not locality authority.
      // The runtime is started from these roots, so the check runs fresh every time: a pass that a
      // passive read remembers is never consulted here.
      assertWindowsLocalVolume(lexicalInstallRoot, {
        securityLogSink: processServerLogSinkFor(UNKNOWN_CORRELATION_ID),
      });
    } catch (error) {
      // The check wrote its refusal line; its verdict becomes the reason the Workbench shows.
      return {
        volumeRefusal:
          windowsLocalVolumeVerdict(error) === "not-local"
            ? "install-volume-not-local"
            : "install-volume-unverified",
      };
    }
  }
  return realPortableRoots(input.installRoot, packageLayout);
}

function realPortableRoots(
  injectedRoot: string | undefined,
  packageLayout: PortablePackageLayout | undefined,
): TrustedPortableRoots | undefined {
  const installCandidate = injectedRoot ?? packageLayout?.installRoot;
  const resourceCandidate = injectedRoot ?? packageLayout?.resourceRoot;
  if (installCandidate === undefined || resourceCandidate === undefined) return undefined;
  try {
    const installRoot = realpathSync(installCandidate);
    const resourceRoot = realpathSync(resourceCandidate);
    if (![installRoot, resourceRoot].every((path) => statSync(path).isDirectory())) {
      return undefined;
    }
    return { installRoot, resourceRoot, packageLayout };
  } catch (error) {
    if (isAbsentPathError(error)) return undefined;
    throw error;
  }
}

// ONLY a genuinely missing path is an expected absence. ENOTDIR deliberately does NOT belong here:
// it means a path component exists but is the wrong kind (e.g. `.portable` is a regular file), which
// is a malformed installation and must keep reaching the corruption diagnostic (#2843 review).
// Windows reports that same case as ENOENT, so an ENOENT whose nearest existing ancestor is not a
// directory is classified as malformed too (#4068).
function isAbsentPathError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const { code, path } = error as NodeJS.ErrnoException;
  return code === "ENOENT" && (path === undefined || !blockedByNonDirectoryAncestor(path));
}

function blockedByNonDirectoryAncestor(path: string): boolean {
  for (let current = dirname(path); ; current = dirname(current)) {
    const entry = lstatSync(current, { throwIfNoEntry: false });
    if (entry !== undefined) return !entry.isDirectory() && !entry.isSymbolicLink();
    if (dirname(current) === current) return false;
  }
}

function runtimeTarget(platform: NodeJS.Platform, arch: string): UpdatePortableTarget | undefined {
  if (platform === "linux" && arch === "x64") return "linux-x64";
  if (platform === "win32" && arch === "x64") return "windows-x64";
  if (platform === "darwin" && arch === "arm64") return "macos-arm64";
  if (platform === "darwin" && arch === "x64") return "macos-x64";
  return undefined;
}

function setupBoundRoots(
  roots: TrustedPortableRoots,
  target: UpdatePortableTarget,
): TrustedPortableRoots | undefined {
  const setupRoot = target === "windows-x64" ? roots.installRoot : roots.resourceRoot;
  const setupPath = join(setupRoot, ".portable", "setup-manifest.json");
  const setup = readSetupForTarget(setupPath, target);
  if (setup?.platformTarget !== target || setup.stable !== true) return undefined;
  if (target !== "windows-x64") return setup.schemaVersion === 1 ? roots : undefined;
  if (setup.schemaVersion === 1) {
    return roots.packageLayout?.kind === "windows-generation-v1" ? undefined : roots;
  }
  return windowsSetupBoundRoots(roots, setup);
}

function readSetupForTarget(
  path: string,
  target: UpdatePortableTarget,
): Record<string, unknown> | undefined {
  return target === "windows-x64" ? readWindowsSetupMarker(path) : readSetupMarker(path);
}

function windowsSetupBoundRoots(
  roots: TrustedPortableRoots,
  setup: Record<string, unknown>,
): TrustedPortableRoots | undefined {
  if (!windowsSetupIdentityValid(setup)) return undefined;
  const binding = parseWindowsGenerationBinding(setup.windowsGeneration);
  if (binding === undefined) return undefined;
  if (
    roots.packageLayout !== undefined &&
    !generationBindingMatchesPackageLayout(binding, roots.packageLayout)
  ) {
    return undefined;
  }
  const generation = resolveWindowsGenerationLayout(roots.installRoot, binding);
  const resourceRoot = existingRealDirectory(generation.resourceRoot);
  if (resourceRoot === undefined) return undefined;
  if (resourceRoot !== roots.resourceRoot && roots.packageLayout !== undefined) return undefined;
  const packageManifest = readRecord(safeRealFile(join(resourceRoot, "app", "package.json")));
  if (!windowsPackageMatchesSetup(packageManifest, setup)) return undefined;
  if (!windowsLauncherMatchesBinding(generation.rootLauncherPath, binding.launcherSha256)) {
    return undefined;
  }
  return { ...roots, resourceRoot };
}

function windowsSetupIdentityValid(setup: Record<string, unknown>): boolean {
  const runtime = record(setup.runtime);
  return [
    setup.schemaVersion === 2,
    setup.packageName === "@oscharko-dev/keiko",
    typeof setup.packageVersion === "string",
    setup.primaryLauncher === "Keiko.exe",
    setup.bootstrapUpdateEligible === false,
    runtime?.nodePlatform === "win32",
    runtime?.nodeArchitecture === "x64",
  ].every(Boolean);
}

function existingRealDirectory(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch (error) {
    if (isAbsentPathError(error)) return undefined;
    throw error;
  }
}

function windowsPackageMatchesSetup(
  packageManifest: Record<string, unknown> | undefined,
  setup: Record<string, unknown>,
): boolean {
  return [
    packageManifest?.name === setup.packageName,
    packageManifest?.version === setup.packageVersion,
  ].every(Boolean);
}

function windowsLauncherMatchesBinding(path: string, expectedSha256: string): boolean {
  return hashSecureWindowsFile(path, MAX_WINDOWS_LAUNCHER_BYTES) === expectedSha256;
}

function windowsFileIsUnsafe(stat: Stats, maxBytes: number): boolean {
  return !stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > maxBytes;
}

function windowsFileIdentityChanged(before: Stats, after: Stats, total: number): boolean {
  return [
    windowsFileIsUnsafe(after, before.size),
    after.dev !== before.dev,
    after.ino !== before.ino,
    after.size !== before.size,
    after.mtimeMs !== before.mtimeMs,
    after.ctimeMs !== before.ctimeMs,
    total !== before.size,
  ].some(Boolean);
}

function windowsNamedFileChanged(opened: Stats, named: Stats): boolean {
  return [
    windowsFileIsUnsafe(named, opened.size),
    named.dev !== opened.dev,
    named.ino !== opened.ino,
    named.size !== opened.size,
    named.mtimeMs !== opened.mtimeMs,
    named.ctimeMs !== opened.ctimeMs,
  ].some(Boolean);
}

function withSecureWindowsFile<T>(
  path: string,
  maxBytes: number,
  read: (descriptor: number, deadline: number) => { readonly result: T; readonly total: number },
): T {
  const namedBefore = lstatSync(path);
  if (windowsFileIsUnsafe(namedBefore, maxBytes)) {
    throw new Error("portable Windows identity file is unsafe or oversized");
  }
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const opened = fstatSync(descriptor);
    if (windowsFileIsUnsafe(opened, maxBytes) || windowsNamedFileChanged(opened, namedBefore)) {
      throw new Error("portable Windows identity path changed before it was read");
    }
    const { result, total } = read(descriptor, Date.now() + WINDOWS_IDENTITY_READ_DEADLINE_MS);
    if (
      windowsFileIdentityChanged(opened, fstatSync(descriptor), total) ||
      windowsNamedFileChanged(opened, lstatSync(path))
    ) {
      throw new Error("portable Windows identity file changed while it was read");
    }
    return result;
  } finally {
    closeSync(descriptor);
  }
}

function readSecureWindowsFile(path: string, maxBytes: number): Buffer {
  return withSecureWindowsFile(path, maxBytes, (descriptor, deadline) => {
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      if (Date.now() > deadline) throw new Error("portable Windows identity read timed out");
      const chunk = Buffer.allocUnsafe(
        Math.min(WINDOWS_IDENTITY_READ_CHUNK_BYTES, maxBytes - total + 1),
      );
      const count = readSync(descriptor, chunk, 0, chunk.length, null);
      if (count === 0) return { result: Buffer.concat(chunks, total), total };
      total += count;
      if (total > maxBytes) throw new Error("portable Windows identity file is oversized");
      chunks.push(chunk.subarray(0, count));
    }
  });
}

function hashSecureWindowsFile(path: string, maxBytes: number): string {
  return withSecureWindowsFile(path, maxBytes, (descriptor, deadline) => {
    const hash = createHash("sha256");
    const chunk = Buffer.allocUnsafe(WINDOWS_IDENTITY_READ_CHUNK_BYTES);
    let total = 0;
    for (;;) {
      if (Date.now() > deadline) throw new Error("portable Windows identity read timed out");
      const count = readSync(descriptor, chunk, 0, chunk.length, null);
      if (count === 0) return { result: hash.digest("hex"), total };
      total += count;
      if (total > maxBytes) throw new Error("portable Windows identity file is oversized");
      hash.update(chunk.subarray(0, count));
    }
  });
}

function readWindowsSetupMarker(path: string): Record<string, unknown> | undefined {
  let raw: string;
  try {
    raw = new TextDecoder("utf-8", { fatal: true }).decode(
      readSecureWindowsFile(path, MAX_WINDOWS_SETUP_BYTES),
    );
  } catch (error) {
    if (isAbsentPathError(error)) return undefined;
    throw error;
  }
  const parsed = record(JSON.parse(raw));
  if (parsed === undefined) {
    throw new Error("portable setup marker is present but is not a JSON object");
  }
  return parsed;
}

/**
 * Reads the portable presence marker. An absent marker means no portable installation — the
 * expected state on dev machines — and reports "not installed" silently; a marker that is
 * present but unreadable or malformed (including valid JSON that is not an object, such as `null`
 * or `[]`) still throws so discovery emits its corruption diagnostic (#2843 review).
 */
function readSetupMarker(path: string): Record<string, unknown> | undefined {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    if (isAbsentPathError(error)) return undefined;
    throw error;
  }
  const parsed = record(JSON.parse(raw));
  if (parsed === undefined) {
    throw new Error("portable setup marker is present but is not a JSON object");
  }
  return parsed;
}

function qualifiedSidecar(
  root: string,
  activation: Record<string, unknown>,
  target: UpdatePortableTarget,
  lane: PortableRuntimeLane,
): PortableSidecarRuntimeVerification | undefined {
  const sidecars = verifyPortableAttestedSidecars(activation, target, lane).sidecars;
  if (sidecars.length !== 1 || sidecars[0]?.summary.name !== "opencode-compatible") {
    return undefined;
  }
  const sidecar = sidecars[0];
  const disk = inspectStagedSidecarPayload(root, sidecar);
  const availability = evaluatePortableSidecarAvailability(sidecar, {
    target,
    platformAttested: lane === "release-qualified",
    ...disk,
  });
  return availability.available ? sidecar : undefined;
}

function boundHelperDigests(
  root: string,
  activation: Record<string, unknown>,
  target: UpdatePortableTarget,
  workbench: boolean,
): Omit<CandidateRuntimeBindings, "sidecar"> | undefined {
  const helpers = Array.isArray(activation.nativeHelpers) ? activation.nativeHelpers : [];
  if (helpers.length !== 2) return undefined;
  const supervisor = boundHelperDigest(
    root,
    helpers,
    target,
    "keiko-runtime-supervisor",
    workbench && target === "windows-x64",
  );
  const secureRead = boundHelperDigest(
    root,
    helpers,
    target,
    "keiko-secure-workspace-read",
    workbench && target !== "linux-x64",
  );
  if (supervisor === undefined || secureRead === undefined) return undefined;
  // Receipt verification always binds both declared digests. Execution pins are emitted
  // separately and only for a file whose actual bytes were verified.
  return {
    supervisorSha256: supervisor.digest,
    secureReadSha256: secureRead.digest,
    windowsSupervisorUnavailable: supervisor.unavailable,
    readerUnavailable: secureRead.unavailable,
  };
}

function boundRuntimeComponents(
  root: string,
  activation: Record<string, unknown>,
  target: UpdatePortableTarget,
): readonly RuntimeQualificationComponentDigest[] | undefined {
  if (target !== "linux-x64") return undefined;
  const launcher = installedFileDigest(root, "Keiko");
  const node = installedFileDigest(root, "runtime/node/bin/node");
  const usearch = boundUsearchDigest(root, activation);
  if (launcher === undefined || node === undefined || usearch === undefined) return undefined;
  return [
    { name: "primary-launcher", sha256: launcher },
    { name: "node-runtime", sha256: node },
    { name: "usearch", sha256: usearch },
  ];
}

function installedFileDigest(root: string, relativePath: string): string | undefined {
  const path = safeRealFile(join(root, ...relativePath.split("/")));
  return statSync(path).size > 0 ? sha256FileSync(path) : undefined;
}

function boundUsearchDigest(root: string, activation: Record<string, unknown>): string | undefined {
  const addons = Array.isArray(activation.nativeAddons) ? activation.nativeAddons : [];
  const matches = addons.map(record).filter((addon) => addon?.name === "usearch");
  if (matches.length !== 1) return undefined;
  const addon = matches[0];
  const expectedSize = addon?.sizeBytes;
  const expectedDigest = stringField(addon, "shippedSha256", DIGEST);
  if (!usearchBindingIsValid(addon, expectedSize, expectedDigest)) return undefined;
  const path = safeRealFile(join(root, "runtime", "native", "usearch.node"));
  const entry = statSync(path);
  return entry.size === expectedSize && sha256FileSync(path) === expectedDigest
    ? expectedDigest
    : undefined;
}

function usearchBindingIsValid(
  addon: Record<string, unknown> | undefined,
  expectedSize: unknown,
  expectedDigest: string | undefined,
): expectedSize is number {
  return (
    addon?.platformTarget === "linux-x64" &&
    addon.executablePath === "runtime/native/usearch.node" &&
    typeof expectedSize === "number" &&
    Number.isSafeInteger(expectedSize) &&
    expectedSize > 0 &&
    expectedDigest !== undefined
  );
}

function boundHelperDigest(
  root: string,
  helpers: readonly unknown[],
  target: UpdatePortableTarget,
  name: "keiko-runtime-supervisor" | "keiko-secure-workspace-read",
  optional: boolean,
): { digest: string; unavailable?: HelperUnavailable } | undefined {
  const matches = helpers.map(record).filter((helper) => helper?.name === name);
  if (matches.length !== 1) return undefined;
  const helper = matches[0];
  const expectedPath = helperRelativePath(target, name, helper);
  const expectedDigest = stringField(helper, "shippedSha256", DIGEST);
  const expectedSize = helper?.sizeBytes;
  if (
    expectedDigest === undefined ||
    !helperBindingIsValid(helper, target, expectedPath, expectedSize)
  )
    return undefined;
  const path = join(root, ...expectedPath.split("/"));
  return checkedHelperImage(path, expectedDigest, expectedSize, optional);
}

function checkedHelperImage(
  path: string,
  expectedDigest: string,
  expectedSize: number,
  optional: boolean,
): { digest: string; unavailable?: HelperUnavailable } | undefined {
  try {
    const entry = lstatSync(path);
    if (
      !entry.isFile() ||
      entry.isSymbolicLink() ||
      entry.nlink !== 1 ||
      entry.size !== expectedSize
    )
      return undefined;
    return sha256FileSync(safeRealFile(path)) === expectedDigest
      ? { digest: expectedDigest }
      : undefined;
  } catch (error) {
    const unavailable = optional ? unavailableHelperReason(error) : undefined;
    if (unavailable === undefined) throw error;
    return { digest: expectedDigest, unavailable };
  }
}

function helperBindingIsValid(
  helper: Record<string, unknown> | undefined,
  target: UpdatePortableTarget,
  expectedPath: string,
  expectedSize: unknown,
): expectedSize is number {
  return (
    helper?.platformTarget === target &&
    helper.executablePath === expectedPath &&
    Number.isSafeInteger(expectedSize) &&
    Number(expectedSize) > 0
  );
}

function helperPath(
  root: string,
  target: UpdatePortableTarget,
  name: "keiko-runtime-supervisor" | "keiko-secure-workspace-read",
  activation: Record<string, unknown>,
): string {
  const helpers = Array.isArray(activation.nativeHelpers) ? activation.nativeHelpers : [];
  const helper = helpers.map(record).find((entry) => entry?.name === name);
  return safeRealFile(join(root, ...helperRelativePath(target, name, helper).split("/")));
}

function helperRelativePath(
  target: UpdatePortableTarget,
  name: "keiko-runtime-supervisor" | "keiko-secure-workspace-read",
  helper: Record<string, unknown> | undefined,
): string {
  if (
    target === "linux-x64" &&
    name === "keiko-runtime-supervisor" &&
    helper?.executablePath === "app/node_modules/@oscharko-dev/keiko-sandbox/dist/runtime.js"
  ) {
    return "app/node_modules/@oscharko-dev/keiko-sandbox/dist/runtime.js";
  }
  return `runtime/native/${name}${target === "windows-x64" ? ".exe" : ""}`;
}

function readRecord(path: string): Record<string, unknown> | undefined {
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
  return record(parsed);
}

function activationTarget(manifest: Record<string, unknown>): UpdatePortableTarget | undefined {
  const value = manifest.platformTarget;
  return typeof value === "string" && TARGETS.has(value as UpdatePortableTarget)
    ? (value as UpdatePortableTarget)
    : undefined;
}

function stringField(
  value: Record<string, unknown> | undefined,
  key: string,
  pattern: RegExp,
): string | undefined {
  const candidate = value?.[key];
  return typeof candidate === "string" && pattern.test(candidate) ? candidate : undefined;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function sha256Text(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}
