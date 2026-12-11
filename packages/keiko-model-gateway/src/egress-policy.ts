import { isIP } from "node:net";
import type { OutboundHttpEgressConfig } from "./types.js";

export type OutboundTargetClass =
  "public" | "loopback" | "private" | "link-local" | "metadata" | "multicast" | "unspecified";

export function normalizeHost(hostname: string): string {
  return hostname.toLowerCase().replace(/^\[/u, "").replace(/\]$/u, "");
}

function parseIpv4(hostname: string): readonly [number, number, number, number] | undefined {
  if (isIP(hostname) !== 4) return undefined;
  const parts = hostname.split(".").map((part) => Number.parseInt(part, 10));
  if (
    parts.length !== 4 ||
    parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)
  ) {
    return undefined;
  }
  return parts as [number, number, number, number];
}

function isLoopbackIpv4(parts: readonly [number, number, number, number]): boolean {
  const [a] = parts;
  return a === 127;
}

function isMetadataIpv4(parts: readonly [number, number, number, number]): boolean {
  const [a, b, c, d] = parts;
  return a === 169 && b === 254 && c === 169 && d === 254;
}

function isLinkLocalIpv4(parts: readonly [number, number, number, number]): boolean {
  const [a, b] = parts;
  return a === 169 && b === 254;
}

function isRfc1918TenIpv4(parts: readonly [number, number, number, number]): boolean {
  const [a] = parts;
  return a === 10;
}

function isRfc1918OneSeventyTwoIpv4(parts: readonly [number, number, number, number]): boolean {
  const [a, b] = parts;
  return a === 172 && b >= 16 && b <= 31;
}

function isRfc1918OneNinetyTwoIpv4(parts: readonly [number, number, number, number]): boolean {
  const [a, b] = parts;
  return a === 192 && b === 168;
}

function isCarrierGradeNatIpv4(parts: readonly [number, number, number, number]): boolean {
  const [a, b] = parts;
  return a === 100 && b >= 64 && b <= 127;
}

function isMulticastOrReservedHighIpv4(parts: readonly [number, number, number, number]): boolean {
  const [a] = parts;
  return a >= 224;
}

function isUnspecifiedIpv4(parts: readonly [number, number, number, number]): boolean {
  return parts.every((part) => part === 0);
}

function isZeroNetworkIpv4(parts: readonly [number, number, number, number]): boolean {
  const [a] = parts;
  return a === 0;
}

function isIetfProtocolAssignmentIpv4(parts: readonly [number, number, number, number]): boolean {
  const [a, b, c] = parts;
  return a === 192 && b === 0 && c === 0;
}

function isBenchmarkingIpv4(parts: readonly [number, number, number, number]): boolean {
  const [a, b] = parts;
  return a === 198 && (b === 18 || b === 19);
}

interface Ipv4ClassificationRule {
  readonly targetClass: OutboundTargetClass;
  readonly matches: (parts: readonly [number, number, number, number]) => boolean;
}

// Explicit, named network ranges keep SSRF/private-address policy auditable. Order matters only
// where ranges overlap: the /32 cloud-metadata address is a subset of the /16 link-local block,
// so it must be checked first to win the more specific classification.
function ipv4ClassificationRules(): readonly Ipv4ClassificationRule[] {
  return [
    { targetClass: "unspecified", matches: isUnspecifiedIpv4 },
    { targetClass: "loopback", matches: isLoopbackIpv4 },
    { targetClass: "metadata", matches: isMetadataIpv4 },
    { targetClass: "link-local", matches: isLinkLocalIpv4 },
    { targetClass: "multicast", matches: isMulticastOrReservedHighIpv4 },
    { targetClass: "private", matches: isRfc1918TenIpv4 },
    { targetClass: "private", matches: isRfc1918OneSeventyTwoIpv4 },
    { targetClass: "private", matches: isRfc1918OneNinetyTwoIpv4 },
    { targetClass: "private", matches: isCarrierGradeNatIpv4 },
    { targetClass: "private", matches: isZeroNetworkIpv4 },
    { targetClass: "private", matches: isIetfProtocolAssignmentIpv4 },
    { targetClass: "private", matches: isBenchmarkingIpv4 },
  ];
}

function classifyIpv4(parts: readonly [number, number, number, number]): OutboundTargetClass {
  const rule = ipv4ClassificationRules().find((candidate) => candidate.matches(parts));
  return rule?.targetClass ?? "public";
}

function ipv6HexLiteral(hostname: string): string {
  const literal = hostname.split("%", 1)[0] ?? hostname;
  const separator = literal.lastIndexOf(":");
  const tail = parseIpv4(literal.slice(separator + 1));
  if (tail === undefined) return literal;
  const high = (tail[0] << 8) | tail[1];
  const low = (tail[2] << 8) | tail[3];
  return `${literal.slice(0, separator + 1)}${high.toString(16)}:${low.toString(16)}`;
}

const IPV6_HEXTET_COUNT = 8;

// Fully expand a compressed or already-expanded IPv6 literal into its 8 hextets, so embedded-IPv4
// forms (IPv4-mapped, NAT64) can be decoded regardless of how the "::" run happens to fall. Returns
// undefined for anything that is not a plain hex-group literal. A validated dotted IPv4 tail
// and any scope suffix are normalized by ipv6HexLiteral before expansion.
function expandIpv6Hextets(hostname: string): readonly number[] | undefined {
  const compressedAt = hostname.indexOf("::");
  const headText = compressedAt === -1 ? hostname : hostname.slice(0, compressedAt);
  const tailText = compressedAt === -1 ? "" : hostname.slice(compressedAt + 2);
  const headGroups = headText.length === 0 ? [] : headText.split(":");
  const tailGroups = tailText.length === 0 ? [] : tailText.split(":");
  const missing = IPV6_HEXTET_COUNT - headGroups.length - tailGroups.length;
  if (compressedAt === -1 ? missing !== 0 : missing < 0) return undefined;
  const zeroFill = compressedAt === -1 ? [] : Array.from({ length: missing }, () => "0");
  const groups = [...headGroups, ...zeroFill, ...tailGroups];
  if (groups.length !== IPV6_HEXTET_COUNT) return undefined;
  const hextets = groups.map((group) => Number.parseInt(group, 16));
  return hextets.every((value) => Number.isInteger(value) && value >= 0 && value <= 0xffff)
    ? hextets
    : undefined;
}

function hextetPairToIpv4(
  high: number | undefined,
  low: number | undefined,
): readonly [number, number, number, number] | undefined {
  if (high === undefined || low === undefined) return undefined;
  return [(high >> 8) & 0xff, high & 0xff, (low >> 8) & 0xff, low & 0xff];
}

// RFC 4291 IPv4-mapped address (::ffff:0:0/96) in fully-expanded hextet form, e.g. the loopback
// alias `0:0:0:0:0:ffff:7f00:1`. Decode every spelling before deciding its address class.
function mappedIpv4FromHextets(
  hextets: readonly number[],
): readonly [number, number, number, number] | undefined {
  const isMapped = hextets.slice(0, 5).every((value) => value === 0) && hextets[5] === 0xffff;
  return isMapped ? hextetPairToIpv4(hextets[6], hextets[7]) : undefined;
}

// RFC 6052 NAT64 well-known prefix (64:ff9b::/96) embeds an IPv4 address in the low 32 bits, so a
// blocked address (e.g. the 169.254.169.254 metadata address) reachable via its NAT64 alias must
// classify the same as the literal IPv4 form.
function nat64EmbeddedIpv4(
  hextets: readonly number[],
): readonly [number, number, number, number] | undefined {
  const isNat64Prefix =
    hextets[0] === 0x64 &&
    hextets[1] === 0xff9b &&
    hextets[2] === 0 &&
    hextets[3] === 0 &&
    hextets[4] === 0 &&
    hextets[5] === 0;
  return isNat64Prefix ? hextetPairToIpv4(hextets[6], hextets[7]) : undefined;
}

// RFC 3056 6to4 (2002::/16) carries an IPv4 address in hextets 1 and 2, and the deprecated RFC 4291
// IPv4-compatible form (::a.b.c.d) in the low 32 bits; both classify as the address they embed
// (#4673). `::` and `::1` are decided before this, as unspecified and loopback.
function sixToFourOrCompatibleIpv4(
  hextets: readonly number[],
): readonly [number, number, number, number] | undefined {
  if (hextets[0] === 0x2002) return hextetPairToIpv4(hextets[1], hextets[2]);
  const isCompatible = hextets.slice(0, 6).every((value) => value === 0);
  return isCompatible ? hextetPairToIpv4(hextets[6], hextets[7]) : undefined;
}

function embeddedIpv4FromHextets(
  hextets: readonly number[],
): readonly [number, number, number, number] | undefined {
  return (
    mappedIpv4FromHextets(hextets) ??
    nat64EmbeddedIpv4(hextets) ??
    sixToFourOrCompatibleIpv4(hextets)
  );
}

// RFC 8215 local-use IPv4/IPv6 translation (64:ff9b:1::/48) is not globally reachable and its
// embedding depends on a site's own translator, which Keiko does not configure. It is never public:
// a non-public IPv4 in the common /96 position keeps that address's own class, so a metadata or
// link-local alias stays as blocked as its literal form, and anything else is private (#4673).
function localUseTranslationClass(hextets: readonly number[]): OutboundTargetClass | undefined {
  if (hextets[0] !== 0x64 || hextets[1] !== 0xff9b || hextets[2] !== 1) return undefined;
  const embedded = hextetPairToIpv4(hextets[6], hextets[7]);
  const embeddedClass = embedded === undefined ? "private" : classifyIpv4(embedded);
  return embeddedClass === "public" || embeddedClass === "loopback" ? "private" : embeddedClass;
}

function isIpv6Multicast(hextets: readonly number[]): boolean {
  return (hextets[0] ?? 0) >= 0xff00;
}

// Classification that only the fully-expanded hextet form can answer (embedded-IPv4 decoding,
// multicast); undefined means "not decided here, fall back to the prefix-only classifier".
function classifyIpv6ByHextets(hextets: readonly number[]): OutboundTargetClass | undefined {
  const embeddedIpv4 = embeddedIpv4FromHextets(hextets);
  if (embeddedIpv4 !== undefined) return classifyIpv4(embeddedIpv4);
  const localUse = localUseTranslationClass(hextets);
  if (localUse !== undefined) return localUse;
  return isIpv6Multicast(hextets) ? "multicast" : undefined;
}

function classifyIpv6ByPrefix(hextets: readonly number[]): OutboundTargetClass {
  const first = hextets[0] ?? 0;
  if (Number.isInteger(first) && first >= 0xfe80 && first <= 0xfebf) return "link-local";
  if (Number.isInteger(first) && (first & 0xfe00) === 0xfc00) return "private";
  return "public";
}

function classifyIpv6(hostname: string): OutboundTargetClass {
  const hextets = expandIpv6Hextets(ipv6HexLiteral(hostname));
  if (hextets === undefined) throw new TypeError("Invalid IPv6 address");
  if (hextets.every((value) => value === 0)) return "unspecified";
  if (hextets.slice(0, 7).every((value) => value === 0) && hextets[7] === 1) return "loopback";
  return classifyIpv6ByHextets(hextets) ?? classifyIpv6ByPrefix(hextets);
}

export function classifyOutboundHost(hostname: string): OutboundTargetClass | undefined {
  const normalized = normalizeHost(hostname);
  if (normalized === "localhost") return "loopback";
  const ipv4 = parseIpv4(normalized);
  if (ipv4 !== undefined) return classifyIpv4(ipv4);
  if (isIP(normalized) === 6) return classifyIpv6(normalized);
  return undefined;
}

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
