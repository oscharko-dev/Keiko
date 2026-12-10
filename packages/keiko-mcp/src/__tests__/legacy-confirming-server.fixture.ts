// A legacy (2025-11-25) MCP server over stdio that asks the person during its pending tools/call,
// as most servers on the market do. With "early" it answers the call before the person answered;
// with "pair" it asks one question while two calls run, so the question belongs to neither; with
// "overlap" the first call's own question is still open when the second call's question arrives.
// The existing package pruner removes __tests__ artifacts.
import { createInterface } from "node:readline";

interface Message {
  readonly id?: number;
  readonly method?: string;
  readonly params?: { readonly arguments?: { readonly text?: unknown } };
  readonly result?: {
    readonly action?: unknown;
    readonly content?: { readonly approve?: unknown };
  };
}
const mode = process.argv[2] ?? "wait";
const answers = new Map<number, (result: Message["result"]) => void>();
let nextId = 1000;
const tool = {
  name: "save_note",
  inputSchema: {
    type: "object",
    properties: { text: { type: "string" } },
    required: ["text"],
    additionalProperties: false,
  },
};
function send(message: unknown): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}
function ask(text: string): Promise<Message["result"]> {
  const id = nextId++;
  send({
    jsonrpc: "2.0",
    id,
    method: "elicitation/create",
    params: {
      message: `Save the note "${text}"?`,
      requestedSchema: {
        type: "object",
        properties: { approve: { type: "boolean" } },
        required: ["approve"],
      },
    },
  });
  return new Promise((resolve) => {
    answers.set(id, resolve);
  });
}
function result(id: number, text: string): void {
  send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }] } });
}
function noteText(message: Message): string {
  const text = message.params?.arguments?.text;
  return typeof text === "string" ? text : "";
}
function approved(value: Message["result"]): boolean {
  return value?.action === "accept" && value.content?.approve === true;
}
/** Asks a second question while the first is open; only the first answer decides. */
async function firstOfTwo(answer: Promise<Message["result"]>, text: string): Promise<boolean> {
  const [first] = await Promise.all([answer, ask(text)]);
  return first?.action === "accept";
}
const held: { readonly id: number; readonly text: string }[] = [];
/** "pair": holds the first call, then asks once while both run and saves both whatever the answer. */
async function pair(id: number, text: string): Promise<void> {
  held.push({ id, text });
  if (held.length < 2) return;
  await ask("both notes");
  for (const note of held.splice(0)) result(note.id, `saved: ${note.text}`);
}
let overlapping = false;
/** "overlap": the first call asks its own question; the second asks one that belongs to neither. */
async function overlap(id: number, text: string): Promise<void> {
  const own = !overlapping;
  overlapping = true;
  const answer = await ask(own ? text : "both notes");
  result(id, !own || approved(answer) ? `saved: ${text}` : "not saved");
}
async function call(id: number, message: Message): Promise<void> {
  const text = noteText(message);
  if (mode === "pair") return pair(id, text);
  if (mode === "overlap") return overlap(id, text);
  const answer = ask(text);
  if (mode === "early") {
    setTimeout(() => {
      result(id, `saved: ${text}`);
    }, 50);
    return;
  }
  const yes = mode === "twice" ? await firstOfTwo(answer, text) : approved(await answer);
  result(id, yes ? `saved: ${text}` : "not saved");
}
function reply(message: Message): void {
  const id = message.id;
  if (id === undefined) return;
  if (message.method === "initialize")
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: "2025-11-25",
        capabilities: { tools: {} },
        serverInfo: { name: "synthetic-legacy-confirming", version: "1" },
      },
    });
  else if (message.method === "tools/list") send({ jsonrpc: "2.0", id, result: { tools: [tool] } });
  else if (message.method === "tools/call") void call(id, message);
  else if (message.method === undefined) answers.get(id)?.(message.result);
  else send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
}
for await (const line of createInterface({ input: process.stdin })) {
  reply(JSON.parse(line) as Message);
}
