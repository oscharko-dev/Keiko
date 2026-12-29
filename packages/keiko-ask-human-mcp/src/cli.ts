import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { Readable, Writable } from "node:stream";
import { formatServerLogLine, type ServerLogEvent } from "@oscharko-dev/keiko-activity-log";
import { InputError } from "@oscharko-dev/keiko-security/owner-private-state";
import { edgeEvent } from "./activity.js";
import { serveStandalone } from "./application.js";
import { executeLocalCommand, type LocalCommand } from "./commands.js";
import { loadConfiguration, type Configuration } from "./config.js";
import { createTerminal } from "./terminal.js";

const USAGE = `Ask Human standalone MCP
  keiko-mcp-ask-human --config <absolute-config-path>
  keiko-mcp-ask-human list --config <absolute-config-path>
  keiko-mcp-ask-human answer <request-id> --config <absolute-config-path>
  keiko-mcp-ask-human rotate-secret --config <absolute-config-path>
`;

export interface CliStreams {
  readonly input: Readable & { readonly isTTY?: boolean };
  readonly output: Writable & { readonly isTTY?: boolean };
  readonly diagnostic: Writable;
}

interface Invocation {
  readonly command: "serve" | LocalCommand;
  readonly args: readonly string[];
}

function parseInvocation(args: readonly string[]): Invocation {
  const first = args[0];
  if (first === "--config") return { command: "serve", args };
  if (first === "list" || first === "rotate-secret")
    return { command: { name: first }, args: args.slice(1) };
  if (first === "answer" && args[1] !== undefined && /^[A-Za-z0-9-]{1,128}$/u.test(args[1]))
    return { command: { name: first, requestId: args[1] }, args: args.slice(2) };
  throw new InputError("Use --help to see the Ask Human commands.");
}

async function waitForStop(
  config: Configuration,
  version: string,
  streams: CliStreams,
  correlationId: string,
  report: (event: ServerLogEvent) => void,
): Promise<void> {
  const stop = new AbortController();
  const stopped = once(stop.signal, "abort");
  const stopNow = (): void => {
    stop.abort();
  };
  process.once("SIGINT", stopNow);
  process.once("SIGTERM", stopNow);
  try {
    const service = await serveStandalone({ config, version, correlationId, streams, report });
    if (config.transport === "http")
      streams.diagnostic.write(
        `Ask Human MCP ready at http://127.0.0.1:${String(service.port)}/mcp\n`,
      );
    try {
      await Promise.race([stopped, service.inputClosed]);
    } finally {
      await service.close();
    }
  } finally {
    process.off("SIGINT", stopNow);
    process.off("SIGTERM", stopNow);
  }
}

export async function runCli(
  args: readonly string[],
  version: string,
  streams: CliStreams,
): Promise<number> {
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
    streams.output.write(USAGE);
    return 0;
  }
  const correlationId = randomUUID();
  const report = (event: ServerLogEvent): void => {
    streams.diagnostic.write(formatServerLogLine(event));
  };
  try {
    const { command, args: configuration } = parseInvocation(args);
    const terminal = createTerminal(streams.input, streams.output);
    if (command !== "serve" && !terminal.interactive) {
      streams.diagnostic.write(
        formatServerLogLine(
          edgeEvent({ phase: "refused", reason: "terminal-required", correlationId }),
        ),
      );
      throw new InputError(
        "Run this Ask Human command in an interactive terminal with input and output attached.",
      );
    }
    const config = loadConfiguration(configuration);
    if (command === "serve") await waitForStop(config, version, streams, correlationId, report);
    else await executeLocalCommand(command, config, terminal, correlationId, report);
    return 0;
  } catch (error) {
    const guidance =
      error instanceof InputError ? error.guidance : "Ask Human could not complete the command.";
    streams.diagnostic.write(`${guidance} (${correlationId})\n`);
    return 1;
  }
}
