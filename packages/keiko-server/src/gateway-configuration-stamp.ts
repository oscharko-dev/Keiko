import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { GatewayConfig } from "@oscharko-dev/keiko-model-gateway";

import type { RuntimeGatewayConfig } from "./deps.js";

export interface GatewayConfigurationStamp {
  readonly current: GatewayConfig | undefined;
  readonly generation: number;
  readonly storageDigest: string | undefined;
}

export function readGatewayConfigurationStorage(
  storagePath: string,
): { readonly bytes: Buffer; readonly digest: string } | undefined {
  try {
    const bytes = readFileSync(storagePath);
    return { bytes, digest: createHash("sha256").update(bytes).digest("hex") };
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

export function gatewayConfigurationStorageDigest(storagePath: string): string | undefined {
  return readGatewayConfigurationStorage(storagePath)?.digest;
}

export function captureGatewayConfiguration(
  holder: RuntimeGatewayConfig,
): GatewayConfigurationStamp {
  return {
    current: holder.current(),
    generation: holder.generation(),
    storageDigest: gatewayConfigurationStorageDigest(holder.storagePath),
  };
}

export function isCurrentGatewayConfiguration(
  holder: RuntimeGatewayConfig,
  expected: GatewayConfigurationStamp,
): boolean {
  if (holder.current() !== expected.current || holder.generation() !== expected.generation)
    return false;
  return captureGatewayConfiguration(holder).storageDigest === expected.storageDigest;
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
