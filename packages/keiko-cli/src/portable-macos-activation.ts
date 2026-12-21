import { execFile } from "node:child_process";
import { lstatSync } from "node:fs";
import { dirname, join } from "node:path";
// GEN-PERF-CLI-001 — server/evidence graphs load at dispatch; module scope stays type-only.
import { loadServer } from "./lazy-modules.js";
import type { PortableLayout, PortableTarget } from "./portable-shared.js";

const MAX_ACTIVATION_OUTPUT_BYTES = 1_024;
// System Settings may leave activation pending. The launcher owns a short availability check,
// while the operating system owns the approval request.
const ACTIVATION_WAIT_MS = 8_000;

/**
 * The launch-time activation result for the optional macOS process guard.
 *
 * - `active`: the activation manager reported that the extension is active.
 * - `waived-unsigned`: the install carries no release signature, so the Endpoint Security
 *   extension can never load — the platform itself, not the artifact, rules containment out.
 *   Launch proceeds without it and says so (ADR-0163 D9).
 * - `guard-unavailable`: the manager cannot safely run here or activation did not succeed.
 *   The Workbench checks confinement independently for each run.
 * - `unavailable`: signature detection or activation-manager path validation failed.
 */
export type MacosRuntimeActivation =
  "active" | "waived-unsigned" | "guard-unavailable" | "unavailable";

export type MacosRuntimeActivationFn = (
  layout: PortableLayout,
  target: PortableTarget,
) => Promise<MacosRuntimeActivation>;

interface ActivationManagerResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
}

interface MacosActivationDeps {
  readonly runManager?:
    ((path: string, cwd: string) => Promise<ActivationManagerResult>) | undefined;
  /** Ownership seam for tests; production requires an immutable root-owned app path. */
  readonly verifyImmutableOwnership?: ((appRoot: string, manager: string) => boolean) | undefined;
  /**
   * Signature-anchor seam for tests; production asks the platform verifier. The anchor must stay
   * outside the artifact: a probe that reads any file the install can rewrite would let that file
   * switch off the very activation requirement that detects the rewrite. The probe takes the
   * RESOURCE root (`Contents/Resources`), the same shape the server's lane-downgrade guard uses —
   * handing it the bundle path would make it derive the wrong app root, never find signable code,
   * and silently classify even a release-signed install as unsigned.
   */
  readonly carriesReleaseSignature?:
    ((resourceRoot: string, target: PortableTarget) => boolean | Promise<boolean>) | undefined;
}

async function platformCarriesReleaseSignature(
  resourceRoot: string,
  target: PortableTarget,
): Promise<boolean> {
  const { portableInstallCarriesReleaseSignature } = await loadServer();
  return portableInstallCarriesReleaseSignature(resourceRoot, target);
}

function activationManagerPath(
  layout: PortableLayout,
  verifyImmutableOwnership: (appRoot: string, manager: string) => boolean,
): string | undefined {
  const path = join(layout.installRoot, "Contents", "MacOS", "KeikoSystemExtensionManager");
  const entry = lstatSync(path);
  if (!entry.isFile() || entry.isSymbolicLink() || entry.nlink !== 1) {
    throw new Error("macOS runtime activation manager is invalid");
  }
  return verifyImmutableOwnership(layout.installRoot, path) ? path : undefined;
}

function immutableRootOwnedActivationPath(appRoot: string, manager: string): boolean {
  const paths = [
    dirname(appRoot),
    appRoot,
    join(appRoot, "Contents"),
    join(appRoot, "Contents", "MacOS"),
    manager,
  ];
  return paths.every((path, index) => {
    const entry = lstatSync(path);
    const leaf = index === paths.length - 1;
    return (
      !entry.isSymbolicLink() &&
      entry.uid === 0 &&
      (entry.mode & 0o022) === 0 &&
      (leaf ? entry.isFile() && entry.nlink === 1 : entry.isDirectory())
    );
  });
}

function runActivationManager(path: string, cwd: string): Promise<ActivationManagerResult> {
  const deadline = AbortSignal.timeout(ACTIVATION_WAIT_MS);
  return new Promise((resolve) => {
    const unavailable = (): void => {
      resolve({ ok: false, stdout: "", stderr: "" });
    };
    deadline.addEventListener("abort", unavailable, { once: true });
    execFile(
      path,
      ["--activate"],
      {
        cwd,
        encoding: "utf8",
        env: {},
        killSignal: "SIGKILL",
        maxBuffer: MAX_ACTIVATION_OUTPUT_BYTES,
        shell: false,
        signal: deadline,
      },
      (error, stdout, stderr) => {
        deadline.removeEventListener("abort", unavailable);
        resolve({ ok: error === null, stdout, stderr });
      },
    );
  });
}

export async function activateMacosPortableRuntime(
  layout: PortableLayout,
  target: PortableTarget,
  deps: MacosActivationDeps = {},
): Promise<MacosRuntimeActivation> {
  const carriesReleaseSignature = deps.carriesReleaseSignature ?? platformCarriesReleaseSignature;
  let manager: string | undefined;
  try {
    // Inside the try on purpose: a rejected probe (or a failed lazy server load) must resolve to
    // the fail-closed "unavailable", never escape the MacosRuntimeActivation contract as a
    // rejection.
    if (!(await carriesReleaseSignature(layout.resourceRoot, target))) return "waived-unsigned";
    manager = activationManagerPath(
      layout,
      deps.verifyImmutableOwnership ?? immutableRootOwnedActivationPath,
    );
  } catch {
    return "unavailable";
  }
  if (manager === undefined) return "guard-unavailable";
  return requestMacosGuardActivation(
    manager,
    layout.installRoot,
    deps.runManager ?? runActivationManager,
  );
}

async function requestMacosGuardActivation(
  manager: string,
  cwd: string,
  launch: NonNullable<MacosActivationDeps["runManager"]>,
): Promise<MacosRuntimeActivation> {
  try {
    const result = await launch(manager, cwd);
    const active = result.ok && result.stdout.trim() === "active" && result.stderr === "";
    return active ? "active" : "guard-unavailable";
  } catch {
    return "guard-unavailable";
  }
}
