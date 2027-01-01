import { randomUUID } from "node:crypto";
import type { ServerLogEvent } from "@oscharko-dev/keiko-activity-log";
import { InputError } from "@oscharko-dev/keiko-security/owner-private-state";
import { recordEdge } from "./activity.js";
import { issuePageLink, readServingProcess } from "./capabilities.js";
import type { Configuration } from "./config.js";
import { rotateHttpSecret } from "./credentials.js";
import { createLocalRequests, type LocalRequests } from "./requests.js";
import { verifyServing } from "./serving-proof.js";
import { openLocalState, type LocalState } from "./state.js";
import { displayQuestion, readTerminalAnswer, type Terminal } from "./terminal.js";

export type LocalCommand =
  | { readonly name: "list" }
  | { readonly name: "rotate-secret" }
  | { readonly name: "answer"; readonly requestId: string };

async function list(state: LocalState, requests: LocalRequests, terminal: Terminal): Promise<void> {
  const serving = readServingProcess(state.db);
  const pageReady = serving !== undefined && (await verifyServing(serving));
  const open = await requests.listOpen();
  if (open.length === 0) terminal.write("There are no open Ask Human requests.\n");
  for (const request of open) {
    terminal.write(displayQuestion(request));
    const link =
      serving === undefined || !pageReady
        ? undefined
        : issuePageLink(state.db, serving, request.requestId, Date.now());
    if (link !== undefined) terminal.write(`Open this link to answer: ${link}\n`);
    terminal.write("\n");
  }
}

async function answer(
  requests: LocalRequests,
  terminal: Terminal,
  requestId: string,
): Promise<void> {
  const open = await requests.readOpen(requestId);
  if (open === undefined) throw new InputError("This Ask Human request is no longer open.");
  const response = await readTerminalAnswer(terminal, open);
  if (response === undefined) return;
  const outcome = await requests.respond(requestId, response);
  if (outcome.accepted) terminal.write("Your response was recorded.\n");
  else if (outcome.reason === "already_settled")
    throw new InputError("This Ask Human request was settled in another window.");
  else
    throw new InputError(
      "Your response was not accepted. The request can still be answered from the list.",
    );
}

export async function executeLocalCommand(
  command: LocalCommand,
  config: Configuration,
  terminal: Terminal,
  correlationId: string = randomUUID(),
  report?: (event: ServerLogEvent) => void,
): Promise<void> {
  if (!terminal.interactive)
    throw new InputError(
      "Run this Ask Human command in an interactive terminal with input and output attached.",
    );
  const state = openLocalState(config.stateDir, correlationId, report);
  try {
    if (command.name === "rotate-secret") {
      const secret = rotateHttpSecret(state.db);
      recordEdge(state.log, { phase: "rotated", correlationId });
      terminal.write(`New MCP HTTP bearer: ${secret}\n`);
      return;
    }
    const requests = createLocalRequests(state, config.requestsPerRun);
    if (command.name === "list") await list(state, requests, terminal);
    else await answer(requests, terminal, command.requestId);
  } catch (error) {
    if (!(error instanceof InputError))
      recordEdge(state.log, {
        phase: "failed",
        reason: command.name,
        correlationId,
        errorKind: "unavailable",
        error,
      });
    throw error;
  } finally {
    state.close();
  }
}
