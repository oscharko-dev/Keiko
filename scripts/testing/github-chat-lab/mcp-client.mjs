import { Buffer } from "node:buffer";
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { clearTimeout, setTimeout } from "node:timers";
import { pathToFileURL } from "node:url";
import { MANAGED_MCP_PROTOCOL_VERSION } from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import { checkedLabEvidence } from "./lab-evidence.mjs";

export const GITHUB_LAB_MCP_REVISIONS = Object.freeze([
  MANAGED_MCP_PROTOCOL_VERSION,
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
  "2024-10-07",
]);
const CLIENT = { name: "keiko-github-lab", version: "1" };
const MAX_RPC_BYTES = 262_144;
const MAX_PROBE_MS = 15_000;

class McpLabError extends Error {
  constructor(code) {
    super(`GitHub lab MCP probe failed (${code})`);
    this.code = code;
  }
}

function object(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseFrame(line) {
  if (Buffer.byteLength(line) > MAX_RPC_BYTES) throw new McpLabError("frame-too-large");
  try {
    const value = JSON.parse(line);
    if (object(value) && value.jsonrpc === "2.0") return value;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  throw new McpLabError("bad-frame");
}

async function* framesOf(stdout) {
  let pending = "";
  for await (const chunk of stdout.setEncoding("utf8")) {
    const lines = (pending + chunk).split("\n");
    pending = lines.pop() ?? "";
    if (Buffer.byteLength(pending) > MAX_RPC_BYTES) throw new McpLabError("frame-too-large");
    for (const line of lines) yield parseFrame(line);
  }
  if (pending.length > 0) throw new McpLabError("bad-frame");
}

function childEnvironment() {
  return Object.fromEntries(
    ["PATH", "SystemRoot", "SYSTEMROOT", "WINDIR"].flatMap((key) => {
      const value = process.env[key];
      return value === undefined ? [] : [[key, value]];
    }),
  );
}

function writeRpc(stdin, frame) {
  const serialized = JSON.stringify({ jsonrpc: "2.0", ...frame });
  if (Buffer.byteLength(serialized) > MAX_RPC_BYTES) throw new McpLabError("frame-too-large");
  stdin.write(`${serialized}\n`);
}

function modernMetadata(revision) {
  return {
    "io.modelcontextprotocol/protocolVersion": revision,
    "io.modelcontextprotocol/clientCapabilities": {},
    "io.modelcontextprotocol/clientInfo": CLIENT,
  };
}

async function readReply(frames, id) {
  for (let skipped = 0; skipped < 32; skipped += 1) {
    const { done, value } = await frames.next();
    if (done) throw new McpLabError("server-closed");
    if (
      value.id === undefined &&
      typeof value.method === "string" &&
      value.method.startsWith("notifications/")
    )
      continue;
    if (value.id !== id || value.error !== undefined || !object(value.result))
      throw new McpLabError("request-refused");
    return value.result;
  }
  throw new McpLabError("unexpected-notifications");
}

function rpcClient(child, revision) {
  const frames = framesOf(child.stdout);
  const isModern = revision === MANAGED_MCP_PROTOCOL_VERSION;
  let nextId = 0;
  return {
    isModern,
    initialized: () => writeRpc(child.stdin, { method: "notifications/initialized" }),
    request(method, params = {}) {
      const id = (nextId += 1);
      writeRpc(child.stdin, {
        id,
        method,
        params: isModern ? { ...params, _meta: modernMetadata(revision) } : params,
      });
      return readReply(frames, id);
    },
  };
}

async function discover(client, revision) {
  if (client.isModern) {
    const result = await client.request("server/discover");
    if (!Array.isArray(result.supportedVersions) || !result.supportedVersions.includes(revision))
      throw new McpLabError("wrong-revision");
    return result;
  }
  const result = await client.request("initialize", {
    protocolVersion: revision,
    capabilities: {},
    clientInfo: CLIENT,
  });
  if (result.protocolVersion !== revision) throw new McpLabError("wrong-revision");
  if (!object(result.serverInfo)) throw new McpLabError("missing-discovery");
  client.initialized();
  return result;
}

async function probe(child, options) {
  const client = rpcClient(child, options.revision);
  const server = await discover(client, options.revision);
  if (!object(server.capabilities?.tools)) throw new McpLabError("missing-discovery");
  const listed = await client.request("tools/list");
  if (!Array.isArray(listed.tools) || !listed.tools.some((tool) => tool?.name === options.tool))
    throw new McpLabError("tool-not-listed");
  const result = await client.request("tools/call", {
    name: options.tool,
    arguments: options.arguments,
  });
  if (result.isError === true) throw new McpLabError("tool-refused");
  return {
    revision: options.revision,
    toolCount: listed.tools.length,
    toolCatalogBytes: Buffer.byteLength(JSON.stringify(listed.tools)),
    result,
  };
}

/** Drive one local, fixture-owned standalone server. Only the caller observes the result body. */
export async function runGitHubLabMcpProbe(options) {
  if (
    !GITHUB_LAB_MCP_REVISIONS.includes(options.revision) ||
    !isAbsolute(options.command) ||
    !object(options.arguments) ||
    !/^[a-zA-Z0-9._-]{1,128}$/u.test(options.tool)
  ) {
    throw new McpLabError("invalid-probe");
  }
  const child = spawn(options.command, options.args, {
    shell: false,
    env: childEnvironment(),
    stdio: ["pipe", "pipe", "ignore"],
  });
  let deadline;
  const closed = new Promise((resolve) => child.once("close", resolve));
  const failure = new Promise((_, reject) => {
    deadline = setTimeout(() => reject(new McpLabError("timeout")), MAX_PROBE_MS);
    const report = () => reject(new McpLabError("process-failed"));
    child.on("error", report);
    child.stdin.on("error", report);
  });
  try {
    return await Promise.race([probe(child, options), failure]);
  } finally {
    clearTimeout(deadline);
    child.stdin.destroy();
    child.stdout.destroy();
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await closed;
  }
}

async function main(values) {
  const [revision, tool, inputFile, separator, command, ...args] = values;
  if (separator !== "--" || command === undefined) throw new McpLabError("invalid-probe");
  const input = JSON.parse(await readFile(inputFile, "utf8"));
  const receipt = await runGitHubLabMcpProbe({ command, args, revision, tool, arguments: input });
  const { revision: reported, toolCount, toolCatalogBytes } = receipt;
  const facts = checkedLabEvidence(
    { revision: reported, toolCount, toolCatalogBytes, passed: true },
    [inputFile, command],
  );
  console.log(JSON.stringify(facts));
}

if (process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await main(process.argv.slice(2)).catch((error) => {
    const code = error instanceof McpLabError ? error.code : "invalid-probe";
    console.log(JSON.stringify(checkedLabEvidence({ passed: false, code })));
    process.exitCode = 1;
  });
}
