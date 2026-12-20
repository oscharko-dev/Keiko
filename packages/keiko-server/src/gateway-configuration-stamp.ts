import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import type { GatewayConfig } from "@oscharko-dev/keiko-model-gateway";

import type { RuntimeGatewayConfig } from "./deps.js";

export interface GatewayConfigurationStamp {
  readonly current: GatewayConfig | undefined;
  readonly generation: number;
  readonly storageDigest: string | undefined;
}

export function captureGatewayConfiguration(
  holder: RuntimeGatewayConfig,
): GatewayConfigurationStamp {
  const { storagePath } = holder;
  return {
    current: holder.current(),
    generation: holder.generation(),
    storageDigest: existsSync(storagePath)
      ? createHash("sha256").update(readFileSync(storagePath)).digest("hex")
      : undefined,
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
