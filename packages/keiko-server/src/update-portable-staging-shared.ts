import { createHash } from "node:crypto";
import type { EnvSource, GatewayConfig } from "@oscharko-dev/keiko-model-gateway";
import {
  type UpdateCandidateSnapshot,
  type UpdateInstallMode,
  type UpdatePortableSidecarSummary,
  type UpdatePortableStagingSummary,
  type UpdatePortableTarget,
  type UpdateSessionFailureReason,
} from "@oscharko-dev/keiko-contracts";
import type { SecurityLogSink } from "@oscharko-dev/keiko-security";
import type { PortableReleaseTrustedKey } from "@oscharko-dev/keiko-security/portable-release-trust";
import { isRecord } from "./update-preflight-registry.js";
import type { UpdateRuntimeFacts } from "./update-install-mode.js";
import type { UpdateLocalStateManager } from "./update-local-state.js";

export type GatewayEgressConfig = NonNullable<GatewayConfig["egress"]>;

export const RELEASE_URL = "https://api.github.com/repos/oscharko-dev/keiko/releases/latest";
export const PACKAGE_NAME = "@oscharko-dev/keiko";
export const PORTABLE_STAGE_DIR_PREFIX = ".keiko-portable-updates";
export const PORTABLE_PAYLOAD_ROOT = "Keiko";
export const MAX_RELEASE_METADATA_BYTES = 256_000;
export const MAX_PORTABLE_MANIFEST_BYTES = 1_048_576;
export const MAX_ARCHIVE_BYTES = 512 * 1024 * 1024;
// One file of the portable payload: the bound the payload's own attestation applies (#4495).
export { PORTABLE_MAX_FILE_BYTES as MAX_ENTRY_BYTES } from "@oscharko-dev/keiko-security/portable-tree-attestation";
export const MAX_UNCOMPRESSED_BYTES = 2 * 1024 * 1024 * 1024;
export const MAX_ARCHIVE_ENTRIES = 60_000;
export const MAX_INFLATE_RATIO = 100;
export const PORTABLE_OPERATION_TIMEOUT_MS = 15 * 60_000;
export const MIN_PORTABLE_DISK_MARGIN_BYTES = 512 * 1024 * 1024;
export const UPDATE_DOWNLOAD_TIMEOUT_MS = 5 * 60_000;
export const HEX_SHA256 = /^[a-f0-9]{64}$/u;
export const COMMIT_SHA = /^[a-f0-9]{40}$/u;

export interface GitHubAsset {
  readonly id: number;
  readonly name: string;
  readonly size: number;
  readonly downloadUrl: string;
}

export interface PortableRelease {
  readonly id: number;
  readonly targetVersion: string;
  readonly assets: readonly GitHubAsset[];
}

export interface TextAsset {
  readonly text: string;
  readonly sha256: string;
}

export interface PortableUpdateStageInput {
  readonly candidate: UpdateCandidateSnapshot;
  readonly sessionId: string;
  /** The update session's own id in the Activity Log; its `sessionId` stands in where it has none. */
  readonly correlationId?: string | undefined;
  readonly targetVersion: string;
  readonly installMode: UpdateInstallMode;
  readonly runtimeFacts?: UpdateRuntimeFacts | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly onProgress?: ((progress: PortableUpdateStageProgress) => void) | undefined;
}

export interface PortableUpdateStageProgress {
  readonly phase: "downloading" | "staging" | "verifying";
  readonly completedBytes: number;
  readonly totalBytes?: number | undefined;
}

export interface PortablePlatformVerificationInput {
  readonly target: UpdatePortableTarget;
  readonly stagedRoot: string;
  readonly launcherPath: string;
  readonly appBundlePath?: string | undefined;
  readonly currentLauncherPath?: string | undefined;
  readonly currentAppBundlePath?: string | undefined;
  readonly signal?: AbortSignal | undefined;
}

export type PortablePlatformVerifier = (input: PortablePlatformVerificationInput) => Promise<void>;

export interface PortableUpdateStager {
  readonly stage: (input: PortableUpdateStageInput) => Promise<UpdatePortableStagingSummary>;
}

export interface PortableUpdateStagerOptions {
  readonly env: EnvSource;
  readonly localState?: UpdateLocalStateManager | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly egress?: (() => GatewayEgressConfig | undefined) | undefined;
  readonly platformVerifier?: PortablePlatformVerifier | undefined;
  readonly securityLogSink?: SecurityLogSink | undefined;
  readonly availableDiskBytes?: ((path: string) => number) | undefined;
  readonly releaseTrustedKeys?: readonly PortableReleaseTrustedKey[] | undefined;
  readonly now?: (() => number) | undefined;
}

export class PortableUpdateStagingError extends Error {
  public constructor(
    public readonly reason: UpdateSessionFailureReason,
    message: string,
  ) {
    super(message);
    this.name = "PortableUpdateStagingError";
  }
}

export function sha256Bytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function stageIdFor(sessionId: string, targetVersion: string, sha256: string): string {
  return createHash("sha256")
    .update(`${sessionId}:${targetVersion}:${sha256}`)
    .digest("hex")
    .slice(0, 32);
}

export function runtimeFor(target: UpdatePortableTarget): {
  readonly platform: string;
  readonly arch: string;
} {
  if (target === "windows-x64") return { platform: "win32", arch: "x64" };
  if (target === "linux-x64") return { platform: "linux", arch: "x64" };
  if (target === "macos-arm64") return { platform: "darwin", arch: "arm64" };
  return { platform: "darwin", arch: "x64" };
}

export function primaryLauncher(target: UpdatePortableTarget): string {
  if (target === "windows-x64") return "Keiko.exe";
  return target === "linux-x64" ? "Keiko" : "Keiko.app";
}

export function signatureKind(target: UpdatePortableTarget): string {
  if (target === "windows-x64") return "authenticode";
  return target === "linux-x64" ? "github-oidc-attested" : "developer-id-notarized";
}

export function recordAt(
  record: Record<string, unknown> | undefined,
  key: string,
): Record<string, unknown> | undefined {
  const value = record?.[key];
  return isRecord(value) ? value : undefined;
}

export function fieldEquals(
  record: Record<string, unknown> | undefined,
  key: string,
  expected: unknown,
): boolean {
  return record?.[key] === expected;
}

export function digestField(
  record: Record<string, unknown> | undefined,
  key: string,
): string | undefined {
  const value = record?.[key];
  return typeof value === "string" && HEX_SHA256.test(value) ? value : undefined;
}

export function parseJsonRecord(text: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export function manifestArchiveSha(manifest: Record<string, unknown>): string | undefined {
  return digestField(recordAt(manifest, "artifact"), "sha256");
}

export function assertAbort(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw new PortableUpdateStagingError("cancelled", "cancelled");
}

export function reportPortableProgress(
  input: PortableUpdateStageInput,
  progress: PortableUpdateStageProgress,
): void {
  input.onProgress?.(progress);
}

export function portableStageSummary(input: {
  readonly stageId: string;
  readonly release: PortableRelease;
  readonly archive: GitHubAsset;
  readonly target: UpdatePortableTarget;
  readonly sha256: string;
  readonly manifestSha256: string;
  readonly sidecarRuntimes: readonly UpdatePortableSidecarSummary[];
}): UpdatePortableStagingSummary {
  return {
    stageId: input.stageId,
    status: "staged",
    target: input.target,
    packageVersion: input.release.targetVersion,
    assetName: input.archive.name,
    assetId: input.archive.id,
    releaseId: input.release.id,
    sizeBytes: input.archive.size,
    sha256: input.sha256,
    manifestSha256: input.manifestSha256,
    ...(input.sidecarRuntimes.length > 0 ? { sidecarRuntimes: input.sidecarRuntimes } : {}),
  };
}
