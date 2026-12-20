import { timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import type { GatewayConfig } from "@oscharko-dev/keiko-model-gateway";

import type { RuntimeGatewayConfig } from "./deps.js";

/** An exact storage snapshot with private bytes and a comparison-only interface. */
export class GatewayStorageRevision {
  readonly #bytes: Buffer;

  constructor(bytes: Buffer) {
    this.#bytes = Buffer.from(bytes);
  }

  matches(other: GatewayStorageRevision): boolean {
    return this.#bytes.length === other.#bytes.length && timingSafeEqual(this.#bytes, other.#bytes);
  }
}

export function sameGatewayStorageRevision(
  left: GatewayStorageRevision | null | undefined,
  right: GatewayStorageRevision | null | undefined,
): boolean {
  return left === right || (left != null && right != null && left.matches(right));
}

export interface GatewayConfigurationStamp {
  readonly current: GatewayConfig | undefined;
  readonly generation: number;
  readonly storageRevision: GatewayStorageRevision | undefined;
}

export function readGatewayConfigurationStorage(
  storagePath: string,
): { readonly bytes: Buffer; readonly revision: GatewayStorageRevision } | undefined {
  try {
    const bytes = readFileSync(storagePath);
    return { bytes, revision: new GatewayStorageRevision(bytes) };
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

export function readGatewayStorageRevision(
  storagePath: string,
): GatewayStorageRevision | undefined {
  return readGatewayConfigurationStorage(storagePath)?.revision;
}

export function captureGatewayConfiguration(
  holder: RuntimeGatewayConfig,
): GatewayConfigurationStamp {
  const current = holder.current();
  const generation = holder.generation();
  const observed = readGatewayStorageRevision(holder.storagePath);
  const accepted = holder.storedConfigurationRevision?.();
  // An unchanged file shares its accepted snapshot with pending previews.
  const storageRevision =
    accepted != null && sameGatewayStorageRevision(accepted, observed) ? accepted : observed;
  return { current, generation, storageRevision };
}

export function isCurrentGatewayConfiguration(
  holder: RuntimeGatewayConfig,
  expected: GatewayConfigurationStamp,
): boolean {
  if (holder.current() !== expected.current || holder.generation() !== expected.generation)
    return false;
  return sameGatewayStorageRevision(
    readGatewayStorageRevision(holder.storagePath),
    expected.storageRevision,
  );
}

/** Projects a configured-source update through the runtime's retained active catalog. */
export function projectConfiguredGateway(
  current: GatewayConfig | undefined,
  accepted: GatewayConfig | undefined,
  next: GatewayConfig,
): GatewayConfig {
  const activeIds = new Set(current?.providers.map(({ modelId }) => modelId));
  const inactive = new Set(
    accepted?.providers.map(({ modelId }) => modelId).filter((modelId) => !activeIds.has(modelId)),
  );
  const providers = next.providers.filter(({ modelId }) => !inactive.has(modelId));
  const nextActiveIds = new Set(providers.map(({ modelId }) => modelId));
  return {
    ...next,
    providers,
    ...(next.capabilities === undefined
      ? {}
      : { capabilities: next.capabilities.filter(({ id }) => nextActiveIds.has(id)) }),
  };
}
