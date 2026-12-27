// PURE planning entry point. Given a run plan, the probed availability, and the platform, decide how
// the command is executed: passthrough (inherited network), wrapped (enforced egress), or fail-closed
// (egress requested but unenforceable). The attestation it returns is recorded on the CommandResult so
// keiko-verification can report an HONEST `enforced` network flag (ADR-0043).

import { copyNetworkGatewayPolicy } from "@oscharko-dev/keiko-contracts/runtime/tools";
import { buildWrappedCommand } from "./backends.js";
import { selectEnforcingBackend, selectGatewayBackend } from "./select.js";
import { copyRuntimeGatewayFilesystem } from "./seatbelt-execution-root.js";
import type {
  BackendAvailability,
  IsolatedRunDecision,
  IsolatedRunPlan,
  NetworkGatewayPolicy,
} from "./types.js";

const FAIL_CLOSED_REASON =
  'execution isolation was requested (network: "none" or filesystem: "execution-root") but no compatible sandbox backend ' +
  "is available on this host. Network-only runs need bubblewrap or unshare on Linux, sandbox-exec " +
  "on macOS, or docker/podman; execution-root runs need strict bubblewrap on Linux, sandbox-exec " +
  "with the OS's own /usr/bin/perl on macOS, the verified step supervisor on Windows, or " +
  "docker/podman. An installed Docker or Podman counts only while it is running. " +
  "Untrusted code is not executed.";

// Shared with keiko-server's native runtime backend (nativeRuntimeProcessBackend.ts) so a Windows
// (or any other unsupported-host) gateway launch reports the identical closed reason this planner
// would produce, instead of a second, independently-worded string (AGENTS.md #7).
export const GATEWAY_UNSUPPORTED_ON_HOST_REASON =
  "unsupported-on-this-host: gateway-allowlist isolation was requested but no backend on this " +
  "platform can bind a child process to exactly the configured loopback gateway destination. " +
  "Linux needs bubblewrap or unshare with the packaged gateway bridge, macOS needs Seatbelt, and " +
  "Windows needs its native WFP enforcement path. Containers are not a substitute because they " +
  "have no qualifying host-gateway bridge. Falling back to a weaker isolation tier or an " +
  "unconfined spawn is not acceptable. Untrusted network access is not granted.";

export const INVALID_NETWORK_POLICY_REASON =
  'invalid-network-policy: isolation requires exactly "inherit", "none", or a data-only gateway ' +
  "policy containing one loopback host and one in-range port. Accessors, extra fields, and " +
  "malformed values are rejected. Untrusted code is not executed.";

function noneEnforcedAttestation(platform: NodeJS.Platform): IsolatedRunDecision["attestation"] {
  return { backend: "none", networkEnforced: false, filesystemEnforced: false, platform };
}

function validFilesystemPolicy(value: unknown): boolean {
  return value === "inherit" || value === "execution-root";
}

function gatewayFilesystemIsAdmissible(
  plan: IsolatedRunPlan,
  gateway: NetworkGatewayPolicy | undefined,
  platform: NodeJS.Platform,
): boolean {
  // The native profile is only ever confined by an accepted filesystem: no filesystem means the
  // host would be exposed, so it is refused on every platform (#3897).
  if (plan.gatewayProfile === "keiko-native" && plan.gatewayFilesystem === undefined) return false;
  if (plan.gatewayFilesystem === undefined) return true;
  // Only macOS confines a gateway filesystem (Seatbelt). The native profile has no qualified Linux
  // boundary (#3897 audit: a bubblewrap mount plan still let a shell read a workspace `.env`), and
  // the gateway profile's Linux bridge launcher has no filesystem.
  const platformConfines = platform === "darwin";
  return (
    gateway !== undefined &&
    platformConfines &&
    copyRuntimeGatewayFilesystem(plan.gatewayFilesystem) !== undefined
  );
}

export function planIsolatedRun(
  plan: IsolatedRunPlan,
  availability: BackendAvailability,
  platform: NodeJS.Platform,
): IsolatedRunDecision {
  const network = plan.network;
  const filesystem = plan.filesystem ?? "inherit";
  if (!validFilesystemPolicy(filesystem)) {
    return {
      kind: "fail-closed",
      reason: "invalid-filesystem-policy",
      attestation: noneEnforcedAttestation(platform),
    };
  }
  const gateway = copyNetworkGatewayPolicy(network);
  if (!gatewayFilesystemIsAdmissible(plan, gateway, platform)) {
    return {
      kind: "fail-closed",
      reason: "gateway-filesystem-isolation-unsupported",
      attestation: noneEnforcedAttestation(platform),
    };
  }
  if (network === "inherit" && filesystem === "inherit") {
    return {
      kind: "passthrough",
      command: plan.command,
      args: plan.args,
      attestation: noneEnforcedAttestation(platform),
    };
  }
  if (gateway !== undefined) {
    if (filesystem === "execution-root") {
      return {
        kind: "fail-closed",
        reason: "gateway-filesystem-isolation-unsupported",
        attestation: noneEnforcedAttestation(platform),
      };
    }
    return planGatewayRun({ ...plan, network: gateway }, availability, platform);
  }
  if (network !== "none" && network !== "inherit") {
    return {
      kind: "fail-closed",
      reason: INVALID_NETWORK_POLICY_REASON,
      attestation: noneEnforcedAttestation(platform),
    };
  }
  return planEnforcedRun(plan, availability, platform);
}

function planEnforcedRun(
  plan: IsolatedRunPlan,
  availability: BackendAvailability,
  platform: NodeJS.Platform,
): IsolatedRunDecision {
  const filesystem = plan.filesystem ?? "inherit";
  const backend = selectEnforcingBackend(platform, availability, filesystem);
  const wrapped = buildWrappedCommand(backend, plan);
  if (backend === "none" || wrapped === undefined) {
    return {
      kind: "fail-closed",
      reason: FAIL_CLOSED_REASON,
      attestation: noneEnforcedAttestation(platform),
    };
  }
  return {
    kind: "wrapped",
    command: wrapped.command,
    args: wrapped.args,
    attestation: {
      backend,
      networkEnforced: plan.network === "none",
      filesystemEnforced: filesystem === "execution-root",
      platform,
    },
  };
}

function planGatewayRun(
  plan: IsolatedRunPlan,
  availability: BackendAvailability,
  platform: NodeJS.Platform,
): IsolatedRunDecision {
  const backend = selectGatewayBackend(platform, availability);
  // The native profile is qualified on macOS only; elsewhere it is refused before any wrapper.
  const qualified = plan.gatewayProfile !== "keiko-native" || platform === "darwin";
  const wrapped = qualified ? buildWrappedCommand(backend, plan) : undefined;
  if (backend === "none" || wrapped === undefined) {
    return {
      kind: "fail-closed",
      reason: GATEWAY_UNSUPPORTED_ON_HOST_REASON,
      attestation: noneEnforcedAttestation(platform),
    };
  }
  return {
    kind: "wrapped",
    command: wrapped.command,
    args: wrapped.args,
    attestation: {
      backend,
      // The native profile (#3897) enforces loopback-only egress below Full access; at Full access
      // egress is inherited and governed per action, not by the process wrapper.
      networkEnforced:
        plan.gatewayProfile !== "keiko-native" ||
        (plan.gatewayEgress ?? "loopback-only") === "loopback-only",
      filesystemEnforced: plan.gatewayFilesystem !== undefined,
      platform,
    },
  };
}
