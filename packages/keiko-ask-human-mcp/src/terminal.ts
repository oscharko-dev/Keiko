import { createInterface } from "node:readline/promises";
import type { Readable, Writable } from "node:stream";
import type { AskHumanRequestRecord } from "@oscharko-dev/keiko-ask-human";
import type { AskHumanResponse } from "@oscharko-dev/keiko-contracts/runtime/ask-human";
import { InputError } from "@oscharko-dev/keiko-security/owner-private-state";

export interface Terminal {
  readonly interactive: boolean;
  readonly write: (text: string) => void;
  readonly read: (prompt: string) => Promise<string | undefined>;
}

export function createTerminal(
  input: Readable & { readonly isTTY?: boolean },
  output: Writable & { readonly isTTY?: boolean },
): Terminal {
  const interactive = input.isTTY === true && output.isTTY === true;
  return {
    interactive,
    write: (text): void => {
      output.write(text);
    },
    read: (prompt): Promise<string | undefined> =>
      interactive ? readLine(input, output, prompt) : Promise.resolve(undefined),
  };
}

async function readLine(
  input: Readable,
  output: Writable,
  prompt: string,
): Promise<string | undefined> {
  const lines = createInterface({ input, output, terminal: true });
  const closed = new AbortController();
  const onClose = (): void => {
    closed.abort();
  };
  lines.once("close", onClose);
  try {
    return await lines.question(prompt, { signal: closed.signal });
  } catch (error) {
    if (closed.signal.aborted) return undefined;
    throw error;
  } finally {
    lines.off("close", onClose);
    lines.close();
  }
}

function quoted(text: string): string {
  return text
    .replaceAll("\r\n", "\n")
    .replaceAll("\r", "\n")
    .split("\n")
    .map((line) => `  │ ${line}`)
    .join("\n");
}

export function displayQuestion(request: AskHumanRequestRecord): string {
  const lines = [
    `Request ${request.requestId} (${request.kind})`,
    "Question",
    quoted(request.question),
    "Why",
    quoted(request.why),
  ];
  if (request.reference !== undefined) lines.push("Reference", quoted(request.reference));
  if (request.asker?.clientLabel !== undefined)
    lines.push("Asking client", quoted(request.asker.clientLabel));
  return `${lines.join("\n")}\n`;
}

export async function readTerminalAnswer(
  terminal: Terminal,
  request: AskHumanRequestRecord,
): Promise<AskHumanResponse | undefined> {
  if (!terminal.interactive)
    throw new InputError("Open an interactive terminal to answer Ask Human.");
  terminal.write(displayQuestion(request));
  terminal.write("Keep passwords, keys and tokens out of your answer.\n");
  const answer = await terminal.read("Information (or enter /refuse or /stop-asking): ");
  if (answer === undefined) return undefined;
  if (answer === "/refuse") return { action: "decline" };
  if (answer === "/stop-asking") return { action: "stop_asking" };
  return { action: "answer", text: answer };
}
