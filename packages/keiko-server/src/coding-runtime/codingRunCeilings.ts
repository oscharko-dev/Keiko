import { MAX_PARALLEL_SESSION_LIMIT } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import { MCP_SERVER_MAX } from "@oscharko-dev/keiko-contracts/runtime/mcp-servers";

/**
 * The one derivation of how many coding runs and MCP relays the process may hold at once (#4698
 * review). Every bound that admits a run's resources reads these values, so a raised session
 * ceiling or MCP server limit can never leave an allowed setup refused by a smaller fixed number.
 */

/**
 * Twice the most runs the parallel-session ceiling can hold at once: a slot may hold a stopping run
 * beside the run that replaced it, so a raised ceiling never denies a live run its resources; the
 * bound still stops a leak of unreleased ones.
 */
export const CODING_MAX_LIVE_RUNS = MAX_PARALLEL_SESSION_LIMIT * 2;

/**
 * The servers Keiko adds to a run beside the person's own registry (`mcpServersFor` in
 * `productionOpenCodeBackend.ts`): the Jira, GitHub, Knowledge and Memory Pods.
 */
export const CODING_RUN_KEIKO_MCP_SERVER_MAX = 4;

/** The most MCP servers one run can name: the person's registry plus Keiko's Pod servers. */
export const CODING_RUN_MCP_SERVER_MAX = MCP_SERVER_MAX + CODING_RUN_KEIKO_MCP_SERVER_MAX;

/**
 * The MCP relay's binding bound: every live run with every server it may name, so the relay's
 * all-or-nothing reservation never refuses a setup the limits allow.
 */
export const CODING_MCP_RELAY_MAX_BINDINGS = CODING_MAX_LIVE_RUNS * CODING_RUN_MCP_SERVER_MAX;
