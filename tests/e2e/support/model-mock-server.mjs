#!/usr/bin/env node
// GEN-TEST-RELEASE-GATE-002 / GEN-TEST-E2E-006 — deterministic local OpenAI-compatible model
// provider for the chat send/streaming release smoke.
//
// The e2e fixture (tests/e2e/fixtures/keiko.e2e.config.json) points the chat model at
// https://provider.invalid/v1 "so the smoke never calls the provider" — which is exactly why the
// central product flow (composer -> POST /api/desktop/chat/stream -> BFF -> gateway -> provider SSE
// -> streamed render -> persistence) had ZERO browser coverage. playwright.config.ts rewrites the
// runtime provider baseUrl to this loopback server (the gateway egress policy explicitly allows
// loopback; the config schema allows http:// for loopback hosts), so a real chat send exercises the
// whole path against a byte-deterministic answer instead of a real model.
//
// It speaks just enough of the OpenAI Chat Completions contract that keiko-model-gateway's
// openai-adapter accepts it: streaming emits `choices[0].delta.content` chunks + a final
// finish_reason/usage chunk + `data: [DONE]`; the buffered path returns a single completion. Both
// carry the same request-selected answer, as a real provider's would: the gateway reads a buffered
// call over the stream whenever the route can stream (ADR-0003), so an answer that depended on
// `stream` would test the transport instead of the product.

import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { setTimeout } from "node:timers";
import {
  GROUNDED_SYSTEM_PROMPT,
  GROUNDED_SYSTEM_PROMPT_PRESERVING,
} from "../../../packages/keiko-server/dist/grounded-prompt.js";
import {
  CONVERSATION_PROFILE_FENCE_END,
  CONVERSATION_PROFILE_FENCE_START,
} from "../../../packages/keiko-server/dist/conversation-prompt.js";
import { groundingAccountingWitness } from "./grounding-accounting-witness.mjs";
import { isSalienceRequest, readBody, salienceReply } from "./salience-model-mock.mjs";

const PORT = Number(process.env.KEIKO_E2E_MODEL_PORT ?? "32186");
const HOST = "127.0.0.1";

// Byte-deterministic answer. The marker is asserted verbatim by chat-send.smoke.spec.ts, so a
// wiring regression (SSE framing dropped, gateway not dispatching, render not consuming deltas)
// changes what the browser shows and reddens the smoke.
const REPLY_MARKER = "KEIKO_E2E_STREAM_OK";
const JOURNAL_CAPTURE_MARKER = "KEIKO_E2E_JOURNAL_CAPTURE";
// A sentence the model labels a preference, as it would "I prefer linen aprons".
const JOURNAL_PREFERENCE_MARKER = "KEIKO_E2E_JOURNAL_PREFERENCE";
// Which of the two the server sends follows KEIKO_CONTENT_REDACTION; either is a grounded request.
const GROUNDED_PROMPT_MARKERS = [GROUNDED_SYSTEM_PROMPT, GROUNDED_SYSTEM_PROMPT_PRESERVING].map(
  (prompt) => JSON.stringify(prompt).slice(1, -1),
);
const isGroundedRequest = (raw) => GROUNDED_PROMPT_MARKERS.some((marker) => raw.includes(marker));
const PR_DESCRIPTION_PROMPT_MARKER = "Write a factual pull-request description";
const GROUNDING_PARITY_EVIDENCE_MARKER = "KEIKO_E2E_GROUNDING_PARITY";
const GROUNDING_PARITY_REPLY =
  "repositoryParityStatus is defined in the repository fixture [src/repository-parity.ts:2].";
const REPLY_TOKENS = [REPLY_MARKER, " deterministic", " provider", " pong", " 4242."];
const REPLY_TEXT = REPLY_TOKENS.join("");
const MARKDOWN_SKILL_BODY = readFileSync(
  new URL("../fixtures/private-markdown-skill.md", import.meta.url),
  "utf8",
);
const MARKDOWN_SKILL_DRAFT = readFileSync(
  new URL("../fixtures/private-skill-draft.md", import.meta.url),
  "utf8",
);
// Code points per streamed delta of any answer other than the reply.
const STREAM_SLICE_LENGTH = 16;
const groundingAccounting = [];
let groundingCallCount = 0;

function completionUsage(content) {
  const completionTokens = streamTokens(content).length;
  return {
    prompt_tokens: 8,
    completion_tokens: completionTokens,
    total_tokens: 8 + completionTokens,
  };
}

function observeGroundingAccounting(raw) {
  if (!isGroundedRequest(raw) || !raw.includes(GROUNDING_PARITY_EVIDENCE_MARKER)) return;
  groundingCallCount += 1;
  groundingAccounting.push(
    groundingAccountingWitness(raw, completionUsage(completionContent(raw))),
  );
  if (groundingAccounting.length > 16) groundingAccounting.shift();
}

function chunkFrame(delta, finishReason) {
  const payload = {
    id: "chatcmpl-e2e",
    object: "chat.completion.chunk",
    created: 0,
    model: "e2e-chat-model",
    choices: [
      {
        index: 0,
        delta,
        finish_reason: finishReason ?? null,
      },
    ],
  };
  return `data: ${JSON.stringify(payload)}\n\n`;
}

// The answer as the deltas a provider streams: the reply keeps its fixed tokens, and any other
// answer arrives in fixed slices of code points, so the reader must reassemble it exactly.
function streamTokens(content) {
  if (content === REPLY_TEXT) return REPLY_TOKENS;
  const points = Array.from(content);
  const tokens = [];
  for (let index = 0; index < points.length; index += STREAM_SLICE_LENGTH) {
    tokens.push(points.slice(index, index + STREAM_SLICE_LENGTH).join(""));
  }
  return tokens;
}

// A model name a gateway does not serve: the setup journey needs one finding to read.
const MISSING_MODEL_MARKER = '"model":"keiko-e2e-missing';
// A paced answer for the slow-gateway journey (owner decision 2026-12-12): a request whose prompt
// carries `KEIKO_E2E_PACED delay=<ms> cps=<characters per second> chars=<count>` waits `delay` before
// its first token and then streams `chars` characters at `cps`, like a gateway at peak hours. A
// trailing ` paragraph=one` streams one long paragraph, which the BFF publishes only at its end.
const PACED_PATTERN = /KEIKO_E2E_PACED delay=(\d+) cps=(\d+) chars=(\d+)( paragraph=one)?/u;
// `KEIKO_E2E_BUSY id=<id> times=<n>` answers the first `n` requests of that id with 503 and a short
// Retry-After, as an overloaded gateway does, before it answers.
const BUSY_PATTERN = /KEIKO_E2E_BUSY id=(\w+) times=(\d+)/u;
const busyAnswers = new Map();
const PACED_SLICE_MS = 250;

// Only the person's own newest message selects a pace, never a side request that quotes it.
function lastUserText(rawRequest) {
  try {
    const { messages = [] } = JSON.parse(rawRequest || "{}");
    const last = messages.findLast((message) => message.role === "user");
    return typeof last?.content === "string" ? last.content : "";
  } catch {
    return "";
  }
}

function pacedRequest(rawRequest) {
  const match = PACED_PATTERN.exec(lastUserText(rawRequest));
  if (match === null) return undefined;
  return {
    delayMs: Number(match[1]),
    cps: Number(match[2]),
    chars: Number(match[3]),
    oneParagraph: match[4] !== undefined,
  };
}

function answersBusy(res, rawRequest) {
  const match = BUSY_PATTERN.exec(lastUserText(rawRequest));
  if (match === null) return false;
  const [, id, times] = match;
  const answered = busyAnswers.get(id) ?? 0;
  if (answered >= Number(times)) return false;
  busyAnswers.set(id, answered + 1);
  res.writeHead(503, { "content-type": "application/json", "retry-after": "2" });
  res.end(JSON.stringify({ error: { message: "Synthetic overload", type: "server_error" } }));
  return true;
}

// Short paragraphs: the BFF publishes streamed text at paragraph boundaries, so a slow stream
// must cross one every second or so for the visible answer (and the speed meter) to move.
function pacedText(chars, oneParagraph) {
  const paragraph = oneParagraph ? "Keiko waits. " : "Keiko waits.\n\n";
  return paragraph.repeat(Math.ceil(chars / paragraph.length)).slice(0, chars);
}

function streamPacedCompletion(res, paced) {
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });
  res.write(chunkFrame({ role: "assistant", content: "" }));
  const text = pacedText(paced.chars, paced.oneParagraph);
  const slice = Math.max(1, Math.round((paced.cps * PACED_SLICE_MS) / 1000));
  let offset = 0;
  const sendSlice = () => {
    if (res.destroyed) return;
    if (offset >= text.length) {
      res.write(chunkFrame({}, "stop"));
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    res.write(chunkFrame({ content: text.slice(offset, offset + slice) }));
    offset += slice;
    setTimeout(sendSlice, PACED_SLICE_MS);
  };
  setTimeout(sendSlice, paced.delayMs);
}

function streamCompletion(res, rawRequest) {
  const paced = pacedRequest(rawRequest);
  if (paced !== undefined) {
    streamPacedCompletion(res, paced);
    return;
  }
  const tokens = streamTokens(completionContent(rawRequest));
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });
  // Role announcement chunk, then one content delta per token (proves streaming, not one blob).
  res.write(chunkFrame({ role: "assistant", content: "" }));
  for (const token of tokens) {
    res.write(chunkFrame({ content: token }));
  }
  // Terminal chunk: finish_reason + usage (adapter requests stream_options.include_usage).
  const usageFrame = {
    id: "chatcmpl-e2e",
    object: "chat.completion.chunk",
    created: 0,
    model: "e2e-chat-model",
    choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    usage: completionUsage(completionContent(rawRequest)),
  };
  res.write(`data: ${JSON.stringify(usageFrame)}\n\n`);
  res.write("data: [DONE]\n\n");
  res.end();
}

// Witnesses that exist only in real source content the server read (a source excerpt, a PDF's text
// layer), never in the person's fixture question, so the reply proves the content reached the model.
const SOURCE_WITNESS_REPLIES = [
  // uf-4757 (#4857): only a PDF reader can see this text, which sits in a Flate-compressed stream.
  ["KEIKO_E2E_SINGLE_PDF_WITNESS", "The selected PDF carries the file witness [manual.pdf]."],
  ["KEIKO_E2E_PDF_WITNESS", "The handbook PDF was read: it carries the PDF witness."],
  [
    "KEIKO_E2E_READ_METADATA",
    "The supplied files include src/read.ts and src/cited.ts [src/cited.ts:1]. src/excluded.ts was not supplied.",
  ],
];

function completionContent(rawRequest) {
  if (
    rawRequest.includes("Prepare one standalone Markdown skill") &&
    rawRequest.includes("SYNTHETIC_GARDEN_SOURCE_COMPLETE")
  )
    return MARKDOWN_SKILL_DRAFT;
  const skill = markdownSkillWitness(rawRequest);
  if (skill !== undefined) return skill;
  const description = prDescriptionCandidate(rawRequest);
  if (description !== undefined) return description;
  if (isGroundedRequest(rawRequest) && rawRequest.includes(GROUNDING_PARITY_EVIDENCE_MARKER)) {
    return GROUNDING_PARITY_REPLY;
  }
  const witness = SOURCE_WITNESS_REPLIES.find(([marker]) => rawRequest.includes(marker));
  if (witness !== undefined) return witness[1];
  const { messages = [] } = JSON.parse(rawRequest);
  return isSalienceRequest(messages)
    ? salienceReply(messages, [
        JOURNAL_CAPTURE_MARKER,
        { marker: JOURNAL_PREFERENCE_MARKER, type: "preference" },
      ])
    : profileDispatchWitness(messages);
}

// Only the profile in the current system message qualifies. The fact may also occur in history
// or relevance-based recall after unpinning, neither of which describes the standing profile.
function profileDispatchWitness(messages) {
  const latest = messages.findLast(({ role }) => role === "user");
  if (!latest?.content?.includes("Profile dispatch probe: calculate twelve squared.")) {
    return REPLY_TEXT;
  }
  const systemText = messages
    .filter(({ role, content }) => role === "system" && typeof content === "string")
    .map(({ content }) => content)
    .join("\n");
  const start = systemText.indexOf(CONVERSATION_PROFILE_FENCE_START);
  const end = systemText.indexOf(CONVERSATION_PROFILE_FENCE_END, start);
  if (start === -1 && end === -1) return `${REPLY_MARKER} profile: empty`;
  if (start === -1 || end === -1) throw new Error("Unbalanced standing profile fence");
  const profile = systemText.slice(start + CONVERSATION_PROFILE_FENCE_START.length, end).trim();
  const facts = profile.split("\n").map((line) => line.replace(/^- /u, ""));
  return `${REPLY_MARKER} profile: ${facts.join(" | ")}`;
}

function markdownSkillWitness(rawRequest) {
  const { messages = [] } = JSON.parse(rawRequest);
  const text = messages
    .map((message) => (typeof message.content === "string" ? message.content : ""))
    .join("\n");
  if (!text.includes("KEIKO_SYNTHETIC_SKILL_COMPLETE")) return undefined;
  return text.split(MARKDOWN_SKILL_BODY).length === 2
    ? "KEIKO_SKILL_ONCE_OK"
    : "KEIKO_SKILL_BODY_INVALID";
}

function prDescriptionCandidate(rawRequest) {
  if (!rawRequest.includes(PR_DESCRIPTION_PROMPT_MARKER)) return undefined;
  let parsed;
  try {
    parsed = JSON.parse(rawRequest);
  } catch {
    return undefined;
  }
  const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
  const text = messages
    .map((message) => (typeof message?.content === "string" ? message.content : ""))
    .join("\n");
  const evidenceIds = [
    ...new Set([...text.matchAll(/"evidenceId":"([^"]+)"/gu)].map((match) => match[1])),
  ];
  if (evidenceIds.length === 0) return undefined;
  const refinement = text.includes("Second connected refinement")
    ? "Second connected refinement is visible in the exact held pull-request body."
    : "First connected refinement is retained for the next Chat turn.";
  const statement = { text: refinement, evidenceIds };
  return JSON.stringify({
    summary: [statement],
    keyChanges: [statement],
    risks: [],
    reviewerFocus: [],
  });
}

function bufferedCompletion(res, rawRequest) {
  const content = completionContent(rawRequest);
  const body = {
    id: "chatcmpl-e2e",
    object: "chat.completion",
    created: 0,
    model: "e2e-chat-model",
    choices: [
      {
        index: 0,
        message: { role: "assistant", content },
        finish_reason: "stop",
      },
    ],
    usage: completionUsage(content),
  };
  res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

// Deterministic OpenAI-compatible embeddings (Issue #2556). Local Knowledge cannot create a capsule
// at all without an embedding-capable model, so without this the repository-pod flow could only be
// proven a layer at a time and never as the product a user actually drives. Pointing the gateway at
// this loopback server exercises the whole path — capsule, connect, index, retrieve — through the
// real model gateway, with a byte-reproducible vector instead of a provider call: same input always
// yields the same vector, so cosine similarity stays meaningful and the run is repeatable on any
// host without credentials.
// Validated, not just coerced: Number("") is 0, Number("abc") is NaN, and either one turns
// `new Array(EMBEDDING_DIMENSIONS)` into an empty array or a RangeError far from the typo that
// caused it. A verification aid that misconfigures itself silently is worse than one that refuses.
const EMBEDDING_DIMENSIONS = (() => {
  const raw = process.env.KEIKO_E2E_EMBEDDING_DIMENSIONS;
  if (raw === undefined || raw === "") return 16;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 4096) {
    throw new Error(`KEIKO_E2E_EMBEDDING_DIMENSIONS must be an integer in 1..4096, got ${raw}`);
  }
  return parsed;
})();

function deterministicEmbedding(input) {
  const vector = new Array(EMBEDDING_DIMENSIONS).fill(0);
  for (let index = 0; index < input.length; index += 1) {
    const code = input.charCodeAt(index);
    const slot = (code + index) % EMBEDDING_DIMENSIONS;
    vector[slot] = (vector[slot] ?? 0) + ((code % 31) + 1) / 32;
  }
  const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
  if (norm === 0) return vector.map(() => 1 / Math.sqrt(EMBEDDING_DIMENSIONS));
  return vector.map((value) => value / norm);
}

function embeddingsResponse(res, raw) {
  let parsed = {};
  try {
    const value = JSON.parse(raw || "{}");
    // JSON.parse succeeds on "null", "42" and "[]" too, and reading .input off null throws. Only
    // a plain object can carry the request fields; anything else falls through to the empty body.
    if (typeof value === "object" && value !== null && !Array.isArray(value)) parsed = value;
  } catch {
    // Malformed body → treat as one empty input so the response shape stays valid.
  }
  const inputs = Array.isArray(parsed.input) ? parsed.input : [String(parsed.input ?? "")];
  res.writeHead(200, { "content-type": "application/json" });
  res.end(
    JSON.stringify({
      object: "list",
      model: String(parsed.model ?? "keiko-e2e-embedding"),
      data: inputs.map((value, index) => ({
        object: "embedding",
        index,
        embedding: deterministicEmbedding(String(value)),
      })),
      usage: { prompt_tokens: inputs.length, total_tokens: inputs.length },
    }),
  );
}

const server = createServer((req, res) => {
  const url = new URL(req.url ?? "/", `http://${HOST}:${String(PORT)}`);
  if (req.method === "GET" && url.pathname === "/healthz") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: "ok" }));
    return;
  }
  if (req.method === "GET" && url.pathname === "/grounding-accounting") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ totalCalls: groundingCallCount, witnesses: groundingAccounting }));
    return;
  }
  if (req.method === "POST" && url.pathname.endsWith("/chat/completions")) {
    void readBody(req).then((raw) => {
      observeGroundingAccounting(raw);
      if (raw.includes("KEIKO_E2E_SUPPORT_FAILURE")) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            error: { message: "Synthetic support download failure", type: "invalid_request_error" },
          }),
        );
        return;
      }
      if (raw.includes(MISSING_MODEL_MARKER)) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "model not found", code: "404" } }));
        return;
      }
      if (answersBusy(res, raw)) return;
      let wantsStream = false;
      try {
        wantsStream = JSON.parse(raw || "{}").stream === true;
      } catch {
        // Malformed body → fall back to the buffered (non-stream) completion.
      }
      if (wantsStream) {
        streamCompletion(res, raw);
      } else {
        bufferedCompletion(res, raw);
      }
    });
    return;
  }
  if (req.method === "POST" && url.pathname.endsWith("/embeddings")) {
    void readBody(req).then((raw) => embeddingsResponse(res, raw));
    return;
  }
  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: { message: "not found", type: "invalid_request_error" } }));
});

server.listen(PORT, HOST, () => {
  // webServer readiness signal for Playwright.
  console.log(`[e2e-model-mock] listening on http://${HOST}:${String(PORT)}`);
});
