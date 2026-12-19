// Shared by the e2e model mocks: how a mock recognises Keiko's salience-extraction call and answers
// it the way a model that follows the production prompt would (#4212). The prompt is imported from
// the producer, so rewording it cannot silently stop a mock from recognising the capture call.

import { SALIENCE_SYSTEM_PROMPT } from "../../../packages/keiko-memory-capture/dist/salience.js";

// The learner reads numbered turns (#4844): "Turn N, <date>", "User said:", the person's words, then
// the assistant's answer as context. Known facts and the previous message come first.
const TURN_BLOCK =
  /^Turn (\d+)[^\n]*\nUser said:\n([\s\S]*?)(?=\nAssistant answered|\n\nTurn \d+|$(?![\s\S]))/gmu;
const SENTENCE_BOUNDARY = /(?<=[.!?])\s+/u;

export function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", () => resolve(""));
  });
}

export function isSalienceRequest(messages) {
  return messages.some(
    (message) =>
      message?.role === "system" &&
      typeof message.content === "string" &&
      message.content.startsWith(SALIENCE_SYSTEM_PROMPT),
  );
}

function windowTurns(messages) {
  const current = messages.at(-1);
  if (current?.role !== "user" || typeof current.content !== "string") return [];
  return [...current.content.matchAll(TURN_BLOCK)].map(([, turn, said]) => ({
    turn: Number(turn),
    said: said ?? "",
  }));
}

// A marker is a string (the model labels the sentence a fact) or { marker, type } for the label a
// model gives a sentence of that kind, such as a preference.
function markerOf(candidate) {
  return typeof candidate === "string" ? { marker: candidate, type: "fact" } : candidate;
}

// Extraction learns only the person's own words: a fact is the sentence of a turn's words that
// carries one of the markers, verbatim, named by its turn. Known facts, the previous message and
// the assistant's answers are never a source.
export function salienceReply(messages, markers) {
  const items = [];
  for (const { turn, said } of windowTurns(messages)) {
    const found = markers.map(markerOf).find(({ marker }) => said.includes(marker));
    const fact =
      found === undefined
        ? undefined
        : said.split(SENTENCE_BOUNDARY).find((part) => part.includes(found.marker));
    if (found === undefined || fact === undefined) continue;
    items.push({
      turn,
      body: fact,
      evidence: fact,
      about: "self",
      type: found.type,
      relation: "new",
      related: null,
      kind: "lasting",
      relevance: "high",
      earlier: null,
      state: null,
      decision: null,
    });
  }
  return JSON.stringify({ items });
}
