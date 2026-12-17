import type { ToolInvocationBinding } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-bridge";
import {
  foldToolOperationName,
  type CatalogJsonObject,
  type CompiledCatalogTool,
  type CompiledToolProjection,
  type ToolRef,
} from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import type {
  BoundToolInvocation,
  OfferedToolSet,
} from "@oscharko-dev/keiko-contracts/runtime/governed-tool-lifecycle";
import { deepFreeze, isDeepFrozen } from "@oscharko-dev/keiko-contracts/runtime/deep-freeze";
import { canonicalise } from "@oscharko-dev/keiko-security/hashing";
import { compileToolProjection } from "./projection.js";
import { lookupCatalogTool, verifyToolCatalogSnapshot } from "./catalog.js";
import { validateToolArguments } from "./arguments.js";
import { assertCompatibilityTime } from "./compatibility.js";
import { catalogDigest, toolRefFrom, toolRefKey, versionRefFrom } from "./identity.js";
import {
  catalogArray,
  catalogObject,
  catalogString,
  copyCatalogJson,
  copyCatalogBinding,
  exactCatalogKeys,
} from "./json.js";
import { requireCatalog } from "./errors.js";

/**
 * What a name a model wrote means against one round's catalog: an exact offered alias, the one
 * offered alias it equals after the single spelling fold, several (refused, never the first), an
 * alias of a tool the catalog has but this round did not offer, or nothing known.
 */
export type ToolNameResolution =
  | { readonly kind: "exact"; readonly alias: string }
  | { readonly kind: "folded"; readonly alias: string }
  | { readonly kind: "ambiguous" }
  | { readonly kind: "not-offered" }
  | { readonly kind: "unknown" };

/** Pure so the rule is pinned without a catalog: offered aliases, every projected alias, a name. */
export function resolveToolName(
  offered: readonly string[],
  projected: readonly string[],
  name: string,
): ToolNameResolution {
  if (offered.includes(name)) return { kind: "exact", alias: name };
  const key = foldToolOperationName(name);
  const folded = offered.filter((alias) => foldToolOperationName(alias) === key);
  const [only] = folded;
  if (folded.length === 1 && only !== undefined) return { kind: "folded", alias: only };
  if (folded.length > 1) return { kind: "ambiguous" };
  return projected.some((alias) => foldToolOperationName(alias) === key)
    ? { kind: "not-offered" }
    : { kind: "unknown" };
}

export interface ToolInvocationNormalizer {
  readonly binding: ToolInvocationBinding;
  readonly tools: (referenceTimeMs: number) => readonly CompiledCatalogTool[];
  readonly resolveName: (name: string, referenceTimeMs: number) => ToolNameResolution;
  readonly normalize: (input: unknown, referenceTimeMs: number) => BoundToolInvocation;
  /** Provider aliases are mapped only through the exact server-supplied advertised projection. */
  readonly bindAlias: (
    alias: string,
    argumentsValue: unknown,
    referenceTimeMs: number,
  ) => BoundToolInvocation;
}
const ID = /^[A-Za-z0-9_.-]{1,128}$/u;
function instant(value: unknown): number {
  requireCatalog(typeof value === "string", "invalid-shape");
  const parsed = Date.parse(value);
  requireCatalog(
    Number.isFinite(parsed) && new Date(parsed).toISOString() === value,
    "invalid-shape",
  );
  return parsed;
}
function identifier(value: unknown): string {
  requireCatalog(typeof value === "string" && ID.test(value), "invalid-shape");
  return value;
}
function same(left: unknown, right: unknown): boolean {
  return canonicalise(left) === canonicalise(right);
}
function offeredRefs(
  value: CatalogJsonObject,
  projection: CompiledToolProjection,
): readonly ToolRef[] {
  const refs = catalogArray(value.toolRefs).map(toolRefFrom);
  const keys = refs.map(toolRefKey);
  requireCatalog(new Set(keys).size === keys.length, "duplicate-identity");
  requireCatalog(
    refs.every((ref) => projection.tools.some((tool) => same(tool.toolRef, ref))),
    "invalid-identity",
  );
  return refs;
}
function captureOffer(value: unknown, projection: CompiledToolProjection): OfferedToolSet {
  const offer = catalogObject(copyCatalogJson(value));
  exactCatalogKeys(offer, ["binding", "offerId", "toolRefs", "expiresAt"]);
  const binding = catalogObject(offer.binding);
  exactCatalogKeys(binding, [
    "catalogRevision",
    "profile",
    "projectionDigest",
    "handlerSetDigest",
    "readiness",
  ]);
  requireCatalog(
    binding.catalogRevision === projection.catalogRevision &&
      binding.projectionDigest === projection.projectionDigest &&
      same(binding.profile, projection.profile),
    "invalid-identity",
  );
  const refs = offeredRefs(offer, projection);
  requireCatalog(
    binding.readiness === "ready" ||
      (binding.readiness === "unavailable" && refs.length < projection.tools.length) ||
      (refs.length === 0 &&
        ["unavailable", "dry-run", "unsupported", "mismatch"].includes(
          catalogString(binding.readiness),
        )),
    "invalid-identity",
  );
  catalogDigest(binding.handlerSetDigest);
  identifier(offer.offerId);
  instant(offer.expiresAt);
  return deepFreeze({ ...offer, toolRefs: refs }) as unknown as OfferedToolSet;
}
// Catalog and projection objects already captured, keyed by the supplied objects. Only deeply frozen
// inputs are remembered: the same frozen object cannot have changed, so a later binding over it needs
// no copy, re-verification and recompilation of the whole catalog. A Chat tool turn binds every round
// to the same catalog and projection with a fresh offer, and that capture made each round re-hash
// every descriptor. The offer itself is always captured anew.
const CAPTURED = new WeakMap<object, WeakMap<object, CapturedCatalog>>();
type CapturedCatalog = Pick<ToolInvocationBinding, "catalog" | "projection">;

function dataValue(object: object, key: string): unknown {
  const property = Object.getOwnPropertyDescriptor(object, key);
  return property !== undefined && "value" in property ? property.value : undefined;
}
function remembered(input: unknown): CapturedCatalog | undefined {
  if (typeof input !== "object" || input === null || Reflect.ownKeys(input).length !== 3)
    return undefined;
  const catalog = dataValue(input, "catalog");
  const projection = dataValue(input, "projection");
  if (typeof catalog !== "object" || catalog === null) return undefined;
  if (typeof projection !== "object" || projection === null) return undefined;
  return CAPTURED.get(catalog)?.get(projection);
}
function remember(input: ToolInvocationBinding, captured: CapturedCatalog): void {
  if (!isDeepFrozen(input.catalog) || !isDeepFrozen(input.projection)) return;
  const projections = CAPTURED.get(input.catalog) ?? new WeakMap<object, CapturedCatalog>();
  projections.set(input.projection, captured);
  CAPTURED.set(input.catalog, projections);
}
function captureBinding(input: ToolInvocationBinding): ToolInvocationBinding {
  const known = remembered(input);
  if (known !== undefined) {
    const offered = captureOffer(dataValue(input, "offered"), known.projection);
    return deepFreeze({ ...known, offered });
  }
  const object = catalogObject(copyCatalogBinding(input));
  exactCatalogKeys(object, ["catalog", "projection", "offered"]);
  const catalog = verifyToolCatalogSnapshot(object.catalog);
  const supplied = catalogObject(object.projection);
  const projection = compileToolProjection(catalog, versionRefFrom(supplied.profile));
  requireCatalog(same(supplied, projection), "invalid-identity");
  const binding = deepFreeze({
    catalog,
    projection,
    offered: captureOffer(object.offered, projection),
  });
  remember(input, binding);
  return binding;
}
interface InvocationReferenceTime {
  readonly offerMs: number;
  readonly catalogMs: number;
}

function assertLive(binding: ToolInvocationBinding, time: InvocationReferenceTime): void {
  requireCatalog(Number.isSafeInteger(time.offerMs) && time.offerMs >= 0, "invalid-compatibility");
  requireCatalog(instant(binding.offered.expiresAt) > time.offerMs, "expired-compatibility");
  const profile = binding.catalog.profiles.find((item) =>
    same(item.profile, binding.projection.profile),
  );
  requireCatalog(profile !== undefined, "invalid-identity");
  for (const entry of profile.compatibility) assertCompatibilityTime(entry, time.catalogMs);
}
function selectedTools(
  binding: ToolInvocationBinding,
  time: InvocationReferenceTime,
): readonly CompiledCatalogTool[] {
  assertLive(binding, time);
  return Object.freeze(
    binding.projection.tools.filter((tool) =>
      binding.offered.toolRefs.some((ref) => same(ref, tool.toolRef)),
    ),
  );
}
function invocation(
  binding: ToolInvocationBinding,
  ref: ToolRef,
  args: unknown,
  time: InvocationReferenceTime,
): BoundToolInvocation {
  requireCatalog(
    selectedTools(binding, time).some((tool) => same(tool.toolRef, ref)),
    "invalid-identity",
  );
  const descriptor = lookupCatalogTool(binding.catalog, ref);
  requireCatalog(descriptor !== undefined, "invalid-identity");
  return deepFreeze({
    kind: "bound",
    toolRef: descriptor.toolRef,
    projectionDigest: binding.projection.projectionDigest,
    offerId: binding.offered.offerId,
    arguments: validateToolArguments(args, descriptor),
  });
}
function aliasInvocation(
  binding: ToolInvocationBinding,
  alias: string,
  args: unknown,
  time: InvocationReferenceTime,
): BoundToolInvocation {
  const tool = selectedTools(binding, time).find((entry) => entry.alias === alias);
  requireCatalog(tool !== undefined, "invalid-identity");
  return invocation(binding, tool.toolRef, args, time);
}
function normalize(
  binding: ToolInvocationBinding,
  input: unknown,
  time: InvocationReferenceTime,
): BoundToolInvocation {
  const value = catalogObject(copyCatalogJson(input));
  assertLive(binding, time);
  exactCatalogKeys(value, ["kind", "toolRef", "projectionDigest", "offerId", "arguments"]);
  requireCatalog(
    value.kind === "bound" &&
      value.projectionDigest === binding.projection.projectionDigest &&
      value.offerId === binding.offered.offerId,
    "invalid-identity",
  );
  return invocation(binding, toolRefFrom(value.toolRef), value.arguments, time);
}
/** Captures immutable content, not authority; runtime dispatch still re-enters the binding owner. */
export function createToolInvocationNormalizer(
  input: ToolInvocationBinding,
  catalogWallNow?: () => number,
): ToolInvocationNormalizer {
  const binding = captureBinding(input);
  const reference = (offerMs: number): InvocationReferenceTime => ({
    offerMs,
    catalogMs: catalogWallNow?.() ?? offerMs,
  });
  return Object.freeze({
    binding,
    tools: (now: number): readonly CompiledCatalogTool[] => selectedTools(binding, reference(now)),
    resolveName: (name: string, now: number): ToolNameResolution =>
      resolveToolName(
        selectedTools(binding, reference(now)).map((tool) => tool.alias),
        binding.projection.tools.map((tool) => tool.alias),
        name,
      ),
    normalize: (value: unknown, now: number): BoundToolInvocation =>
      normalize(binding, value, reference(now)),
    bindAlias: (alias: string, args: unknown, now: number): BoundToolInvocation =>
      aliasInvocation(binding, alias, args, reference(now)),
  });
}
