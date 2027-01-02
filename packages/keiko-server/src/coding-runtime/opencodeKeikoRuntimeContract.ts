import { createHash } from "node:crypto";

import { canonicalise } from "@oscharko-dev/keiko-security";

import { OPENCODE_V2_APPROVED_ENDPOINTS } from "./opencodeProtocolSurface.js";
import {
  OPENCODE_CLI_DISPOSITIONS,
  OPENCODE_CONFIGURATION_DISPOSITIONS,
  OPENCODE_PLUGIN_DISPOSITIONS,
  OPENCODE_SERVICE_DISPOSITIONS,
} from "./opencodeServiceInventory.js";
import { RETAINED_SESSION_LIMITS } from "./opencodeSessionRetention.js";

/**
 * The revision of how Keiko drives an OpenCode runtime beyond what the inventories below declare:
 * how it launches the runtime (arguments, environment, generated configuration), the readiness
 * and private HTTP request lifecycle, the hooks and plugins it installs, and how it copies, scrubs
 * and restores a retained session. Raise it in the same change that alters any of these: every
 * owner-signed runtime approval qualified under the earlier contract then stops admitting, and
 * the newer release is qualified again (#4698 review).
 */
const KEIKO_RUNTIME_CONTRACT_REVISION = 14;

/**
 * The stable digest of the Keiko contract a signed OpenCode update is qualified under: the revision
 * above with the declared HTTP endpoints, CLI, configuration and plugin dispositions, and the
 * retained-session bounds. A Keiko change elsewhere leaves it unchanged, so an unrelated release
 * keeps admitting the update, and a change to the contract never silently widens a qualification.
 */
export const OPENCODE_KEIKO_RUNTIME_CONTRACT_SHA256: string = createHash("sha256")
  .update(
    canonicalise({
      revision: KEIKO_RUNTIME_CONTRACT_REVISION,
      endpoints: OPENCODE_V2_APPROVED_ENDPOINTS,
      service: OPENCODE_SERVICE_DISPOSITIONS,
      cli: OPENCODE_CLI_DISPOSITIONS,
      configuration: OPENCODE_CONFIGURATION_DISPOSITIONS,
      plugins: OPENCODE_PLUGIN_DISPOSITIONS,
      retention: RETAINED_SESSION_LIMITS,
    }),
  )
  .digest("hex");
