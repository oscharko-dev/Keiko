import { classifyOutboundHost, type OutboundTargetClass } from "@oscharko-dev/keiko-security";
import type { OutboundHttpEgressConfig } from "./types.js";

export {
  classifyOutboundHost,
  normalizeHost,
  type OutboundTargetClass,
} from "@oscharko-dev/keiko-security";

// "multicast" and "unspecified" have no legitimate override and stay blocked
// unconditionally. "metadata"/"link-local" stay blocked for the generic `allowPrivateNetwork`
// opt-in (a scoped opt-in for the "private" class only -- it must never re-permit cloud-metadata
// or link-local addresses, AUDIT-SEC-002) but MAY be re-permitted by the much narrower
// `allowLinkLocalAndMetadata` opt-in, which only the model-gateway setup route ever sets, and
// only after its own dedicated env-flag-gated check already approved the exact submitted URL.
const ALWAYS_BLOCKED_TARGET_CLASSES: ReadonlySet<OutboundTargetClass> = new Set([
  "multicast",
  "unspecified",
]);
const PRIVATE_NETWORK_OVERRIDABLE_TARGET_CLASSES: ReadonlySet<OutboundTargetClass> = new Set([
  "metadata",
  "link-local",
]);

function isTargetClassBlocked(
  targetClass: OutboundTargetClass,
  egress: OutboundHttpEgressConfig = {},
): boolean {
  if (egress.requiredTargetClass !== undefined && targetClass !== egress.requiredTargetClass)
    return true;
  if (targetClass === "public") return false;
  if (targetClass === "loopback") return egress.denyLoopback === true;
  if (ALWAYS_BLOCKED_TARGET_CLASSES.has(targetClass)) return true;
  if (PRIVATE_NETWORK_OVERRIDABLE_TARGET_CLASSES.has(targetClass)) {
    return egress.allowLinkLocalAndMetadata !== true;
  }
  return egress.allowPrivateNetwork !== true;
}

export function outboundTargetBlockedReason(
  url: URL,
  egress: OutboundHttpEgressConfig | undefined,
): string | undefined {
  const targetClass = classifyOutboundHost(url.hostname);
  if (
    isDeniedListener(
      targetClass,
      Number(url.port || (url.protocol === "https:" ? 443 : 80)),
      egress,
    )
  )
    return "active loopback listener";
  if (targetClass === undefined || !isTargetClassBlocked(targetClass, egress)) return undefined;
  return `${targetClass} address`;
}

export function outboundAddressBlockedReason(
  address: string,
  egress: OutboundHttpEgressConfig | undefined,
  port?: number,
): string | undefined {
  const targetClass = classifyOutboundHost(address);
  if (isDeniedListener(targetClass, port, egress)) return "active loopback listener";
  if (targetClass === undefined && egress?.requiredTargetClass !== undefined)
    return "unclassified address";
  if (targetClass === undefined || !isTargetClassBlocked(targetClass, egress)) return undefined;
  return `${targetClass} address`;
}

function isDeniedListener(
  targetClass: OutboundTargetClass | undefined,
  port: number | undefined,
  egress: OutboundHttpEgressConfig | undefined,
): boolean {
  return (
    targetClass === "loopback" &&
    port !== undefined &&
    egress?.deniedLoopbackPorts?.includes(port) === true
  );
}
