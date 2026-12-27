// The one order in which an installation's coding runtime is found (#4491, ADR-0043 D21): the
// packaged release, then the trusted dev launcher's checkout lane, then the npm runtime package.
// The Coding activation and the Windows verification step supervisor both resolve the runtime
// through it, so a lane the Workbench starts a run from is a lane a verification step is governed
// by, and the two never disagree about which installation they are standing in.

import {
  discoverDevLaneOpenCode,
  discoverNpmLaneSupervisorCandidates,
  discoverNpmLaneOpenCode,
  discoverNpmLaneRuntimeSupervisor,
  type DevLaneOpenCodeDiscovery,
  type DevLaneOpenCodeDiscoveryInput,
} from "./devLanePortableCodingRuntime.js";
import {
  discoverPortableOpenCode,
  portableInstallLayoutPresent,
  type PortableOpenCodeDiscovery,
  type PortableOpenCodeDiscoveryInput,
} from "./productionPortableCodingRuntime.js";
import type { ResolvedPortableOpenCodeRuntime } from "./productionOpenCodeBackend.js";

type PresentLane = Exclude<DevLaneOpenCodeDiscovery, { readonly outcome: "inactive" }>;

export type RuntimeLaneDiscovery =
  | { readonly lane: "packaged"; readonly discovery: NonNullable<PortableOpenCodeDiscovery> }
  // A desktop package whose runtime did not verify: present, refused, and never a reason to look
  // at the dev checkout or the npm runtime package (ADR-0043 D21).
  | { readonly lane: "packaged-refused" }
  | { readonly lane: "dev-checkout" | "npm-runtime-package"; readonly discovery: PresentLane };

function present(
  lane: "dev-checkout" | "npm-runtime-package",
  discovery: DevLaneOpenCodeDiscovery,
): RuntimeLaneDiscovery | undefined {
  return discovery.outcome === "inactive" ? undefined : { lane, discovery };
}

/**
 * The first lane that holds an installed runtime, its refusal included, or `undefined` when no lane
 * is present. A present-but-refused lane stops the walk: it is the installation's own outcome and
 * must not fall through to a lane left over from another installation.
 */
export function discoverRuntimeLane(
  host: PortableOpenCodeDiscoveryInput & DevLaneOpenCodeDiscoveryInput,
): RuntimeLaneDiscovery | undefined {
  const packaged = discoverPortableOpenCode(host);
  if (packaged !== undefined) return { lane: "packaged", discovery: packaged };
  if (portableInstallLayoutPresent(host)) return { lane: "packaged-refused" };
  return (
    present("dev-checkout", discoverDevLaneOpenCode(host)) ??
    present("npm-runtime-package", discoverNpmLaneOpenCode(host))
  );
}

/** The activated runtime of the first present lane, or `undefined` when it is absent or refused. */
export function discoverActivatedRuntime(
  host: PortableOpenCodeDiscoveryInput & DevLaneOpenCodeDiscoveryInput,
): ResolvedPortableOpenCodeRuntime | undefined {
  const found = discoverRuntimeLane(host);
  if (found === undefined || found.lane === "packaged-refused") return undefined;
  if (found.lane === "packaged") {
    return "runtime" in found.discovery ? found.discovery.runtime : undefined;
  }
  return found.discovery.outcome === "activated" ? found.discovery.runtime : undefined;
}

/**
 * What a Windows verification step needs of the installed runtime: the activated runtime of the
 * packaged or dev-checkout lane, or, on the npm lane, only the supervisor's location and its
 * compiled pin. The caller attests the supervisor bytes itself, so the OpenCode payload tree is
 * never hashed for a verification (the sidecar is attested on its own launch path, #4491).
 */
export type SupervisorRuntimeDiscovery =
  | { readonly kind: "activated-runtime"; readonly runtime: ResolvedPortableOpenCodeRuntime }
  | {
      readonly kind: "npm-supervisor";
      readonly supervisorPath: string;
      readonly sha256: string;
      readonly sizeBytes: number;
    };

type RuntimeLaneHost = PortableOpenCodeDiscoveryInput & DevLaneOpenCodeDiscoveryInput;

// Step discovery shares the Workbench reader policy on Windows. The step still
// needs its own pinned supervisor, checked again by the verification owner.
function stepHost(host: RuntimeLaneHost): RuntimeLaneHost {
  return (host.platform ?? process.platform) === "win32" ? { ...host, workbench: true } : host;
}

function supervisorBeforeNpm(
  host: RuntimeLaneHost,
): SupervisorRuntimeDiscovery | "npm" | undefined {
  const packaged = discoverPortableOpenCode(host);
  if (packaged !== undefined) {
    return "runtime" in packaged
      ? { kind: "activated-runtime", runtime: packaged.runtime }
      : undefined;
  }
  // A present desktop package whose runtime failed verification is refused, not absent: it never
  // yields to a dev checkout or an npm supervisor left from another installation.
  if (portableInstallLayoutPresent(host)) return undefined;
  const dev = discoverDevLaneOpenCode(host);
  if (dev.outcome !== "inactive") {
    return dev.outcome === "activated"
      ? { kind: "activated-runtime", runtime: dev.runtime }
      : undefined;
  }
  return "npm";
}

/** The same lane order as `discoverRuntimeLane`, with the npm lane narrowed to its supervisor. */
export function discoverSupervisorRuntime(
  input: RuntimeLaneHost,
): SupervisorRuntimeDiscovery | undefined {
  const host = stepHost(input);
  const installed = supervisorBeforeNpm(host);
  if (installed !== "npm") return installed;
  const npm = discoverNpmLaneRuntimeSupervisor(host, { deferAttestationForSingleCopy: true });
  if (npm.outcome !== "found") return undefined;
  const { supervisorPath, sha256, sizeBytes } = npm;
  return { kind: "npm-supervisor", supervisorPath, sha256, sizeBytes };
}

/** The verification request owns all npm supervisor and step Node.js byte checks. */
export function discoverSupervisorRuntimeCandidates(
  input: RuntimeLaneHost,
): readonly SupervisorRuntimeDiscovery[] {
  const host = stepHost(input);
  const installed = supervisorBeforeNpm(host);
  if (installed === undefined) return [];
  if (installed !== "npm") return [installed];
  return discoverNpmLaneSupervisorCandidates(host).map((candidate) => ({
    kind: "npm-supervisor",
    ...candidate,
  }));
}
