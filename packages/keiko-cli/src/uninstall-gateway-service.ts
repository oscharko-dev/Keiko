import { managedOutsideApp } from "./portable-management.js";
import type { CliIo } from "./runner.js";

export type GatewayServiceRetention = "ownership-unverified" | "managed-outside";

export interface GatewayServiceRetentionInput {
  readonly platform: NodeJS.Platform;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly io: CliIo;
}

const UNVERIFIED_MESSAGE =
  "keiko uninstall: this Keiko cannot verify ownership of the Windows runtime gateway. Any installed gateway service stays in place.\n";
const MANAGED_OUTSIDE_MESSAGE =
  "keiko uninstall: the Windows runtime gateway is managed outside this Keiko. Any installed gateway service stays in place.\n";

/**
 * The machine-wide helper records a shared binary and service name. Neither binds the service
 * to this app installation. The installation's uninstaller therefore never requests elevation
 * for it. The operator's separate gateway-service command remains available.
 */
export function reportWindowsGatewayServiceRetention(
  input: GatewayServiceRetentionInput,
): GatewayServiceRetention | undefined {
  if (input.platform !== "win32") return undefined;
  if (managedOutsideApp(input.env)) {
    input.io.out(MANAGED_OUTSIDE_MESSAGE);
    return "managed-outside";
  }
  input.io.out(UNVERIFIED_MESSAGE);
  return "ownership-unverified";
}
