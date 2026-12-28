import { statSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import {
  environmentVariableNames,
  environmentVariableValue,
} from "@oscharko-dev/keiko-contracts/runtime/process-environment";

import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";

import {
  RIPGREP_OVERRIDE_ENV,
  RIPGREP_RUNTIME_MANIFEST,
  resolveVerifiedRipgrep,
  ripgrepActivationDigest,
  ripgrepRuntimeApproval,
  ripgrepTargetKeyForPortableTarget,
  verifyRipgrepExecutable,
  type RipgrepPortableTarget,
  type RipgrepRuntimeManifest,
  type RipgrepRuntimeTargetKey,
  type RipgrepVerification,
} from "./ripgrepRuntime.js";

// OpenCode's glob and grep tools and its file finder run ripgrep. The runtime looks for `rg` on its
// PATH, then in its own cache, and otherwise DOWNLOADS an archive from GitHub (Epic #3897). Keiko
// never lets the runtime reach that third step: at every launch it resolves the one pinned
// executable through the verifier, and only a verified executable's directory is put on the child
// PATH. An unverified one leaves the run starting with search degraded, and the closed reason is
// recorded on the Activity Log (never a path). A degraded native launch also loses every inherited
// PATH entry that provides an `rg`: an unverified host ripgrep (Homebrew, a workspace-planted one)
// is never executed in the pinned one's place. The pinned OpenCode runtime has no switch that turns
// its own ripgrep download off; below Full access the loopback-only egress refuses it.

/** The closed vocabulary of why a launch has no verified ripgrep. */
export const OPENCODE_RIPGREP_UNVERIFIED_REASONS = [
  "unsupported-target",
  "missing",
  "not-regular-file",
  "untrusted-parent",
  "untrusted-owner-or-mode",
  "oversized",
  "unreadable",
  "changed-during-verification",
  "digest-mismatch",
  "no-location",
  "unsafe-directory",
] as const;

export type OpenCodeRipgrepUnverifiedReason = (typeof OPENCODE_RIPGREP_UNVERIFIED_REASONS)[number];

const RIPGREP_RESOLVED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-runtime.ripgrep.resolved",
  category: "process",
  owner: "keiko-server",
  emitter: "coding-runtime.opencodeRipgrepLaunch.recordOpenCodeRipgrepResolution",
  fields: {
    targetKey: {
      type: "string",
      dataClass: "safe-platform-class",
      required: true,
      values: [
        "darwin-arm64",
        "darwin-x64",
        "linux-arm64",
        "linux-x64",
        "win32-arm64",
        "win32-x64",
      ],
    },
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["verified", "unverified", "skipped"],
    },
    layout: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["portable", "provisioned", "npm-package", "override", "none"],
    },
    toolProfile: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["native", "mapped"],
    },
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [...OPENCODE_RIPGREP_UNVERIFIED_REASONS, "keiko-search"],
    },
    overrideReason: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: OPENCODE_RIPGREP_UNVERIFIED_REASONS,
    },
    digestSource: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["pinned", "activation-bound"],
    },
    version: { type: "string", dataClass: "safe-version", required: false, maxLength: 64 },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "capability",
  diagnosticWhen: [{ field: "outcome", values: ["unverified"] }],
  failureClasses: ["coding-runtime-ripgrep-unavailable"],
  proofIds: ["coding-runtime.ripgrep.resolved.emitted-line"],
  releaseImpact: "patch",
});

export type OpenCodeRipgrepLayout = "portable" | "provisioned" | "npm-package" | "override";

export type OpenCodeRipgrepResolution =
  | {
      readonly outcome: "verified";
      readonly targetKey: RipgrepRuntimeTargetKey;
      readonly layout: OpenCodeRipgrepLayout;
      readonly version: string;
      /** `pinned` is the upstream digest; `activation-bound` is the digest a platform signature left. */
      readonly digestSource: "pinned" | "activation-bound";
      /** The ONLY directory the launch puts on the child PATH. Never logged. */
      readonly directory: string;
      readonly overrideReason?: OpenCodeRipgrepUnverifiedReason | undefined;
    }
  | {
      readonly outcome: "unverified";
      readonly targetKey: RipgrepRuntimeTargetKey;
      readonly layout: OpenCodeRipgrepLayout | "none";
      readonly reason: OpenCodeRipgrepUnverifiedReason;
      readonly overrideReason?: OpenCodeRipgrepUnverifiedReason | undefined;
    }
  // The run searches with Keiko's own tools (Windows): no ripgrep is looked for or offered.
  | {
      readonly outcome: "skipped";
      readonly targetKey: RipgrepRuntimeTargetKey;
      readonly layout: "none";
      readonly reason: "keiko-search";
      readonly overrideReason?: undefined;
    };

/** Where this launch may look for the pinned executable. */
export type OpenCodeRipgrepLocation =
  /** A packaged runtime: `<resourceRoot>/runtime/native/rg`, bound by its attested activation record. */
  | { readonly kind: "packaged"; readonly resourceRoot: string; readonly activation: unknown }
  /** A development checkout: `<checkoutRoot>/.ripgrep/<version>/<target>/rg`. */
  | { readonly kind: "checkout"; readonly checkoutRoot: string }
  /**
   * An npm runtime package (`@oscharko-dev/keiko-coding-runtime-<target>`):
   * `<packageRoot>/runtime/native/rg`, the unmodified upstream bytes, so only the pinned upstream
   * digest applies and no signature rebinds it. A package published before ripgrep shipped in it
   * simply has no file there.
   */
  | { readonly kind: "npm-package"; readonly packageRoot: string }
  /** No fixed place (functional harness): only an explicit override. */
  | { readonly kind: "override-only" };

export interface OpenCodeRipgrepRequest {
  readonly target: RipgrepPortableTarget;
  readonly location: OpenCodeRipgrepLocation;
  /** The server environment; read only for the explicit override, never forwarded by this module. */
  readonly env: NodeJS.ProcessEnv | undefined;
  /** Hermetic seams of the verifier. Production supplies neither. */
  readonly manifest?: Readonly<RipgrepRuntimeManifest> | undefined;
  readonly currentUid?: number | undefined;
}

type Attempt =
  | {
      readonly layout: OpenCodeRipgrepLayout;
      readonly ok: true;
      readonly path: string;
      readonly sha256: string;
      readonly version: string;
    }
  | {
      readonly layout: OpenCodeRipgrepLayout;
      readonly ok: false;
      readonly reason: OpenCodeRipgrepUnverifiedReason;
    };

function directoryIsSafeForPath(directory: string): boolean {
  return isAbsolute(directory) && !directory.includes(delimiter) && !/[\0\r\n]/u.test(directory);
}

// A verified file in a directory that cannot be named on a PATH is not usable; say so truthfully
// instead of claiming a verification the child could not act on.
function attemptFrom(layout: OpenCodeRipgrepLayout, result: RipgrepVerification): Attempt {
  if (!result.ok) return { layout, ok: false, reason: result.reason };
  return directoryIsSafeForPath(dirname(result.path))
    ? { layout, ok: true, path: result.path, sha256: result.sha256, version: result.version }
    : { layout, ok: false, reason: "unsafe-directory" };
}

function verifierOptions(
  request: OpenCodeRipgrepRequest,
): Pick<NonNullable<Parameters<typeof resolveVerifiedRipgrep>[2]>, "manifest" | "currentUid"> {
  return {
    ...(request.manifest === undefined ? {} : { manifest: request.manifest }),
    ...(request.currentUid === undefined ? {} : { currentUid: request.currentUid }),
  };
}

// A packaged release-qualified runtime runs only its attested payload, so the environment cannot
// redirect it; every other lane may be pointed at a file that must still verify.
function overrideAttempt(
  request: OpenCodeRipgrepRequest,
  targetKey: RipgrepRuntimeTargetKey,
): Attempt | undefined {
  if (request.location.kind === "packaged") return undefined;
  const path = request.env?.[RIPGREP_OVERRIDE_ENV];
  if (path === undefined || path.length === 0) return undefined;
  if (!isAbsolute(path)) return { layout: "override", ok: false, reason: "missing" };
  return attemptFrom(
    "override",
    verifyRipgrepExecutable(path, targetKey, verifierOptions(request)),
  );
}

function layoutAttempt(
  request: OpenCodeRipgrepRequest,
  targetKey: RipgrepRuntimeTargetKey,
): Attempt | undefined {
  const { location } = request;
  const options = verifierOptions(request);
  switch (location.kind) {
    case "override-only":
      return undefined;
    case "checkout":
      return attemptFrom(
        "provisioned",
        resolveVerifiedRipgrep(location.checkoutRoot, targetKey, {
          ...options,
          layout: "provisioned",
        }),
      );
    case "npm-package":
      // The package ships the upstream bytes untouched: the portable path, the pinned digest alone.
      return attemptFrom(
        "npm-package",
        resolveVerifiedRipgrep(location.packageRoot, targetKey, { ...options, layout: "portable" }),
      );
    case "packaged": {
      const bound = ripgrepActivationDigest(location.activation, targetKey, request.manifest);
      return attemptFrom(
        "portable",
        resolveVerifiedRipgrep(location.resourceRoot, targetKey, {
          ...options,
          layout: "portable",
          ...(bound === undefined ? {} : { acceptedSha256: [bound] }),
        }),
      );
    }
  }
}

function rejectionOf(attempt: Attempt | undefined): OpenCodeRipgrepUnverifiedReason | undefined {
  return attempt === undefined || attempt.ok ? undefined : attempt.reason;
}

function verifiedResolution(
  attempt: Extract<Attempt, { readonly ok: true }>,
  targetKey: RipgrepRuntimeTargetKey,
  request: OpenCodeRipgrepRequest,
  overrideReason: OpenCodeRipgrepUnverifiedReason | undefined,
): OpenCodeRipgrepResolution {
  const pinned = ripgrepRuntimeApproval(targetKey, request.manifest ?? RIPGREP_RUNTIME_MANIFEST);
  return {
    outcome: "verified",
    targetKey,
    layout: attempt.layout,
    version: attempt.version,
    digestSource: attempt.sha256 === pinned?.binarySha256 ? "pinned" : "activation-bound",
    directory: dirname(attempt.path),
    ...(overrideReason === undefined ? {} : { overrideReason }),
  };
}

/**
 * Resolves, once per launch, the one ripgrep executable the run may use. An explicit override is
 * tried first (outside a packaged runtime), then the lane's own location; the first that verifies
 * wins. Nothing here reads the inherited PATH: a `rg` that merely happens to be on it is neither
 * relied on nor reported as verified.
 */
export function resolveOpenCodeRipgrep(request: OpenCodeRipgrepRequest): OpenCodeRipgrepResolution {
  const targetKey = ripgrepTargetKeyForPortableTarget(request.target);
  const override = overrideAttempt(request, targetKey);
  if (override?.ok === true) return verifiedResolution(override, targetKey, request, undefined);
  const overrideReason = rejectionOf(override);
  const layout = layoutAttempt(request, targetKey);
  if (layout?.ok === true) {
    return verifiedResolution(layout, targetKey, request, overrideReason);
  }
  const failed = layout ?? override;
  return {
    outcome: "unverified",
    targetKey,
    layout: failed?.layout ?? "none",
    reason: rejectionOf(failed) ?? "no-location",
    ...(overrideReason === undefined ? {} : { overrideReason }),
  };
}

/** The resolution of a run that searches with Keiko: nothing is read, verified or started. */
export function keikoSearchRipgrepResolution(
  target: OpenCodeRipgrepRequest["target"],
): OpenCodeRipgrepResolution {
  return {
    outcome: "skipped",
    targetKey: ripgrepTargetKeyForPortableTarget(target),
    layout: "none",
    reason: "keiko-search",
  };
}

/** `directory` first, then every inherited entry except a repeat of it. */
function prependDirectory(directory: string, path: string | undefined): string {
  const inherited =
    path === undefined || path.length === 0
      ? []
      : path.split(delimiter).filter((entry) => entry !== directory);
  return [directory, ...inherited].join(delimiter);
}

const RIPGREP_EXECUTABLE_NAMES: readonly string[] =
  process.platform === "win32" ? ["rg.exe", "rg.com", "rg.bat", "rg.cmd"] : ["rg"];

function isAbsentError(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error.code === "ENOENT" || error.code === "ENOTDIR")
  );
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch (error) {
    // Only a missing path proves the file is absent; any other failure cannot prove it, so the
    // directory is treated as a possible provider (fail closed).
    return !isAbsentError(error);
  }
}

// An empty or relative entry resolves against the child's working directory, the workspace, which
// can plant an `rg`; it cannot be proven free of one from here.
function mayProvideRipgrep(entry: string): boolean {
  if (!isAbsolute(entry)) return true;
  return RIPGREP_EXECUTABLE_NAMES.some((name) => isFile(join(entry, name)));
}

/** The inherited PATH without any entry that provides an `rg`; every other entry keeps its order. */
function withoutRipgrepProviders(path: string): string {
  return path
    .split(delimiter)
    .filter((entry) => !mayProvideRipgrep(entry))
    .join(delimiter);
}

/**
 * The inherited PATH of a run that offers no grep and no glob: every real directory stays, so the
 * person's shell finds what it finds standalone. An empty or relative entry is removed, because it
 * resolves against the workspace.
 */
function absoluteEntries(path: string): string {
  return path
    .split(delimiter)
    .filter((entry) => isAbsolute(entry))
    .join(delimiter);
}

function unverifiedPath(
  path: string | undefined,
  resolution: OpenCodeRipgrepResolution,
): string | undefined {
  if (path === undefined) return undefined;
  return resolution.outcome === "skipped" ? absoluteEntries(path) : withoutRipgrepProviders(path);
}

/**
 * The PATH the native profile's child and its kernel read allowlist share. A verified executable's
 * directory goes in front of what the launcher already had. An unverified one removes every entry
 * that provides a host `rg`, so search degrades instead of running an unverified executable; the
 * read allowlist follows the same PATH. `undefined` only when the launcher had no PATH.
 */
export function ripgrepNativePath(
  launcherPath: string | undefined,
  resolution: OpenCodeRipgrepResolution,
): string | undefined {
  return resolution.outcome === "verified"
    ? prependDirectory(resolution.directory, launcherPath)
    : unverifiedPath(launcherPath, resolution);
}

/**
 * The environment the manager copies the launch's allowlisted names from. The native profile
 * inherits the launcher's PATH, so its child PATH is the verified directory followed by that PATH,
 * or, for an unverified ripgrep, that PATH without any `rg` provider. The mapped profiles inherit
 * nothing else, so theirs is the verified directory alone, or no PATH at all when unverified; no
 * entry of the launcher's PATH is ever relied on to find ripgrep.
 */
export function ripgrepLaunchEnvironment(
  processEnv: NodeJS.ProcessEnv | undefined,
  resolution: OpenCodeRipgrepResolution,
  native: boolean,
): NodeJS.ProcessEnv | undefined {
  const inheritedPath = environmentVariableValue(processEnv ?? {}, "PATH");
  if (resolution.outcome !== "verified") {
    if (!native || inheritedPath === undefined) return processEnv;
    return withLaunchPath(processEnv, unverifiedPath(inheritedPath, resolution));
  }
  const path = native
    ? prependDirectory(resolution.directory, inheritedPath)
    : resolution.directory;
  return withLaunchPath(processEnv, path);
}

function withLaunchPath(
  processEnv: NodeJS.ProcessEnv | undefined,
  path: string | undefined,
): NodeJS.ProcessEnv {
  const env = { ...processEnv };
  for (const alias of environmentVariableNames(env, "PATH")) Reflect.deleteProperty(env, alias);
  return { ...env, PATH: path };
}

/** The mapped profiles inherit no names; they inherit PATH only to carry the verified directory. */
export function ripgrepMappedInheritedEnvNames(
  resolution: OpenCodeRipgrepResolution,
): readonly string[] {
  return resolution.outcome === "verified" ? ["PATH"] : [];
}

/** One body-free line per launch. Never the path, only closed words, the version and the target. */
export function recordOpenCodeRipgrepResolution(
  sink: ServerLogSink,
  runId: string,
  native: boolean,
  resolution: OpenCodeRipgrepResolution,
): void {
  sink.write(
    activityLogEvent(
      RIPGREP_RESOLVED_OPERATION,
      { level: resolution.outcome === "unverified" ? "warn" : "info", correlationId: runId },
      {
        targetKey: resolution.targetKey,
        outcome: resolution.outcome,
        layout: resolution.layout,
        toolProfile: native ? "native" : "mapped",
        ...(resolution.outcome === "verified" ? {} : { reason: resolution.reason }),
        ...(resolution.overrideReason === undefined
          ? {}
          : { overrideReason: resolution.overrideReason }),
        ...(resolution.outcome === "verified"
          ? { digestSource: resolution.digestSource, version: resolution.version }
          : {}),
      },
    ),
  );
}
