import { Buffer } from "node:buffer";
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import {
  apiKeyHeaderValue,
  toolCallingConfigurationFingerprint,
} from "../../packages/keiko-model-gateway/dist/index.js";
// The governed tool shim renders results for the model; its owner also owns the decoder (#3873).
import { decodeGovernedToolModelContent } from "../../packages/keiko-server/dist/coding-runtime/governedToolModelContent.js";

export const CUSTOMER_SHAPE_MODEL = "gemma-4-31b-it";
const EMBEDDING_MODEL = "synthetic-pod-embedding";
export const CUSTOMER_SHAPE_RECOVERY_MODEL = "synthetic-recovery-chat";
export const CUSTOMER_SHAPE_REPLY = "Synthetic Workbench reply.";
export const CUSTOMER_SHAPE_API_KEY = "synthetic-local-key";

/**
 * Writes the gateway configuration a Keiko under qualification uses to reach this twin: one chat
 * model whose tool calling is recorded as verified for exactly this provider shape. The key is not
 * in the file; the server reads it from `KEIKO_DEFAULT_API_KEY` (`CUSTOMER_SHAPE_API_KEY`).
 */
export function writeCustomerShapeGatewayConfig(
  path,
  baseUrl,
  { pod = false, recovery = false } = {},
) {
  const provider = {
    modelId: CUSTOMER_SHAPE_MODEL,
    baseUrl,
    apiKeyHeaderName: "x-litellm-key",
    timeoutMs: 30_000,
    maxRetries: 0,
    retryBaseDelayMs: 1,
    apiKeySecretRef: `cred:${CUSTOMER_SHAPE_MODEL}`,
  };
  const config = {
    schemaVersion: 2,
    providers: [provider],
    circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
    capabilities: [
      {
        id: CUSTOMER_SHAPE_MODEL,
        kind: "chat",
        contextWindow: 32_000,
        maxOutputTokens: 4_096,
        toolCalling: true,
        toolCallingVerification: {
          status: "verified",
          checkedAt: new Date().toISOString(),
          probe: "gateway-tool-calling-v1",
          configurationFingerprint: toolCallingConfigurationFingerprint(provider),
        },
        structuredOutput: true,
        streaming: true,
        supportsImageInput: false,
        supportsDocumentInput: false,
        workflowEligible: true,
        costClass: "low",
        latencyClass: "standard",
        throughputHint: "synthetic",
        preferredUseCases: ["Coding"],
        knownLimitations: [],
      },
    ],
  };
  if (pod) configurePodEmbedding(config, provider);
  if (recovery) configureRecoveryModel(config, provider);
  writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
}

function configurePodEmbedding(config, provider) {
  config.providers.push({ ...provider, modelId: EMBEDDING_MODEL });
  config.capabilities.push({
    ...config.capabilities[0],
    id: EMBEDDING_MODEL,
    kind: "embedding",
    maxOutputTokens: 0,
    toolCalling: false,
    toolCallingVerification: undefined,
    structuredOutput: false,
    streaming: false,
    workflowEligible: false,
  });
}

function configureRecoveryModel(config, provider) {
  config.providers.push({ ...provider, modelId: CUSTOMER_SHAPE_RECOVERY_MODEL });
  config.capabilities.push({
    ...config.capabilities[0],
    id: CUSTOMER_SHAPE_RECOVERY_MODEL,
    toolCallingVerification: undefined,
  });
}

async function answerPodEmbedding(request, response) {
  try {
    const body = await requestBody(request);
    if (body.model !== EMBEDDING_MODEL) throw new Error("unexpected embedding alias");
    const inputs = Array.isArray(body.input) ? body.input : [body.input];
    sendJson(response, {
      object: "list",
      model: EMBEDDING_MODEL,
      data: inputs.map((value, index) => {
        if (typeof value !== "string") throw new Error("unexpected embedding input");
        return { object: "embedding", index, embedding: [1, 0, 0, 0, 0, 0, 0, 0] };
      }),
      usage: { prompt_tokens: inputs.length, total_tokens: inputs.length },
    });
  } catch {
    sendJson(response, { error: { type: "invalid_request_error" } }, 400);
  }
}

function sendJson(response, payload, status = 200) {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(payload));
}

function forcedToolName(body) {
  const choice = body.tool_choice;
  return typeof choice?.function?.name === "string" ? choice.function.name : undefined;
}

function answerText(body) {
  const messages = JSON.stringify(body);
  if (messages.includes("The laboratory sample is named Cobalt."))
    return "The sample is named Cobalt.";
  return messages.includes("KEIKO_LONG_CONTEXT_SENTINEL")
    ? "KEIKO_LONG_CONTEXT_SENTINEL"
    : CUSTOMER_SHAPE_REPLY;
}

function writeFrame(response, delta, finishReason = null) {
  response.write(
    `data: ${JSON.stringify({
      id: "chatcmpl-customer-shape",
      object: "chat.completion.chunk",
      model: CUSTOMER_SHAPE_MODEL,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    })}\n\n`,
  );
}

function answerStream(response, body, plannedTool) {
  const toolName = plannedTool?.name ?? forcedToolName(body);
  const toolArguments = plannedTool?.arguments ?? '{"status":"ok"}';
  response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  writeFrame(response, { role: "assistant", content: null });
  response.write(": ping\n\n");
  // A model may say what it is about to do before it calls a tool.
  if (plannedTool?.text !== undefined) writeFrame(response, { content: plannedTool.text });
  if (toolName !== undefined) {
    writeFrame(response, {
      tool_calls: [
        {
          index: 0,
          id: plannedTool?.id ?? "call-twin",
          type: "function",
          function: { name: toolName, arguments: "" },
        },
      ],
    });
    writeFrame(response, {
      tool_calls: [{ index: 0, function: { arguments: toolArguments } }],
    });
    writeFrame(response, {}, "tool_calls");
  } else {
    writeFrame(response, { content: answerText(body) });
    writeFrame(response, {}, "stop");
  }
  response.end("data: [DONE]\n\n");
}

function truncatedStream(response) {
  response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  writeFrame(response, { content: "Synthetic partial reply." });
  response.end();
}

// The shipped Workbench runs OpenCode's own tools (#3897), so the twin's discovery call names the
// native `glob` tool when a run offers it; the mapped `keiko_workspace_discover` call stays for
// the governed profiles. Either way the model asks for README.md and the next request must carry
// the completed result of that one call.
const NATIVE_DISCOVERY_TOOL = "glob";
const MAPPED_DISCOVERY_TOOL = "keiko_workspace_discover";

function offeredToolNames(body) {
  return Array.isArray(body.tools)
    ? new Set(
        body.tools.map((tool) => tool?.function?.name).filter((name) => typeof name === "string"),
      )
    : new Set();
}

/** Everything the product tells its model about itself: the system text and the tools' own texts. */
function instructionsOf(body) {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const system = messages.filter(({ role }) => role === "system" || role === "developer");
  return JSON.stringify([system.map(({ content }) => content), body.tools]);
}

function plannedWorkspaceDiscovery(body, behavior) {
  if (!behavior.workspaceDiscoveryPending || forcedToolName(body) !== undefined) return undefined;
  const offered = offeredToolNames(body);
  if (offered.has(MAPPED_DISCOVERY_TOOL)) {
    behavior.workspaceDiscoveryPending = false;
    return {
      name: MAPPED_DISCOVERY_TOOL,
      arguments: '{"mode":"keywords","directory":"","query":"README.md","maxResults":5}',
    };
  }
  if (offered.has(NATIVE_DISCOVERY_TOOL)) {
    behavior.workspaceDiscoveryPending = false;
    return { name: NATIVE_DISCOVERY_TOOL, arguments: '{"pattern":"README.md"}' };
  }
  return undefined;
}

/**
 * The next call of a planned tool sequence (`codingTaskPlan`). A call is repeated until its result
 * arrived, because a client may ask the same turn again; a title or summary request offers no tool
 * and never takes a step.
 */
function plannedSequenceCall(body, behavior) {
  const sequence = behavior.toolSequence;
  if (sequence === undefined || sequence.ended || forcedToolName(body) !== undefined) {
    return undefined;
  }
  const offered = offeredToolNames(body);
  if (offered.size === 0) return undefined;
  const instructions = instructionsOf(body);
  if (sequence.current !== undefined) {
    const content = toolResultContent(body, sequence.current.id);
    if (repeatsStep(sequence, content)) return deliverStep(sequence);
    if (answeredByAnother(body, sequence.current)) return stopOnStaleAnswer(sequence, behavior);
    const result = content === undefined ? undefined : decodedToolResult(content);
    advanceSequence(sequence, result, { offered, instructions, content }, takenCallIds(body));
  } else advanceSequence(sequence, undefined, { offered, instructions }, takenCallIds(body));
  return deliverStep(sequence);
}

/**
 * A usual step is asked again until its result is there. One with `times` is answered that often,
 * whatever comes back: once as a passing mistake of the model, more often as a lasting one.
 */
function repeatsStep({ current, delivered }, content) {
  return current.times === undefined ? content === undefined : delivered < current.times;
}

function deliverStep(sequence) {
  if (sequence.current !== undefined) sequence.delivered += 1;
  return sequence.current;
}

function advanceSequence(sequence, result, request, taken) {
  const call = sequence.plan.next(result, request);
  sequence.step += 1;
  sequence.delivered = 0;
  sequence.ended = call === undefined;
  sequence.current =
    call === undefined
      ? undefined
      : { ...call, id: unusedCallId(`call-twin-${sequence.step}`, taken) };
}

/**
 * A model never names two calls alike in one conversation. The conversation outlives a plan and,
 * across a restart, the twin itself, so only its history says which names are taken. A name used
 * twice would answer a later step with the earlier task's result.
 */
function unusedCallId(name, taken) {
  let id = name;
  for (let count = 2; taken.has(id); count += 1) id = `${name}-${count}`;
  return id;
}

function takenCallIds({ messages }) {
  const all = Array.isArray(messages) ? messages : [];
  return new Set(
    all.flatMap((entry) => [
      entry?.tool_call_id,
      ...(entry?.tool_calls ?? []).map((call) => call.id),
    ]),
  );
}

/**
 * One call has one result. A second one under its name means that the plan would read what an
 * earlier call was told, so nothing measured from here on is a verdict. A step that is answered
 * `times` over is meant to collect several.
 */
function answeredByAnother({ messages }, { id, times }) {
  if (times !== undefined || !Array.isArray(messages)) return false;
  return messages.filter((entry) => entry?.role === "tool" && entry.tool_call_id === id).length > 1;
}

function stopOnStaleAnswer(sequence, behavior) {
  behavior.staleAnswer = sequence.current.id;
  sequence.ended = true;
  sequence.current = undefined;
  return undefined;
}

function toolResultContent(body, callId) {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  return messages.find((entry) => entry?.role === "tool" && entry.tool_call_id === callId)?.content;
}

function decodedToolResult(content) {
  try {
    return decodeGovernedToolModelContent(content);
  } catch {
    return undefined; // The plan records a result it cannot read as unreadable.
  }
}

// A native tool result is the runtime's own text; it names the matched file. A governed result
// is the decoded completed read of the same file.
function completedDiscoveryResult(content, expectedPath) {
  if (typeof content !== "string") return false;
  try {
    const result = decodeGovernedToolModelContent(content);
    return (
      result?.status === "completed" &&
      typeof result.read?.text === "string" &&
      result.read.text.split("\n").includes("README.md")
    );
  } catch {
    return nativeDiscoveryPath(content.trim(), expectedPath);
  }
}

function nativeDiscoveryPath(line, expectedPath) {
  // Native glob returns paths as text. A diagnostic ending in a basename is never a match.
  if (line.includes("\n") || line.includes("\r")) return false;
  if (expectedPath !== undefined) return line === "README.md" || line === expectedPath;
  return (
    line === "README.md" || (/^(?:[A-Za-z]:[\\/]|\/)/u.test(line) && /[\\/]README\.md$/u.test(line))
  );
}

function hasCompletedWorkspaceDiscoveryResult(body, expectedPath) {
  return (
    Array.isArray(body.messages) &&
    body.messages.some(
      (message) =>
        message?.role === "tool" &&
        message.tool_call_id === "call-twin" &&
        completedDiscoveryResult(message.content, expectedPath),
    )
  );
}

function answerBuffered(response, body) {
  const toolName = forcedToolName(body);
  sendJson(response, {
    id: "chatcmpl-customer-shape",
    object: "chat.completion",
    model: CUSTOMER_SHAPE_MODEL,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: answerText(body),
          ...(toolName === undefined
            ? {}
            : {
                tool_calls: [
                  {
                    id: "call-twin",
                    type: "function",
                    function: { name: toolName, arguments: '{"status":"ok"}' },
                  },
                ],
              }),
        },
        finish_reason: toolName === undefined ? "stop" : "tool_calls",
      },
    ],
    usage: { prompt_tokens: 3, completion_tokens: 3 },
  });
}

async function requestBody(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function rejectsStreaming(body, behavior) {
  return (
    body.stream === true &&
    ("stream_options" in body || behavior.rejectAllStreams || behavior.reinsertStreamOptions)
  );
}

function streamRejection(behavior) {
  return behavior.reinsertStreamOptions && !behavior.rejectAllStreams
    ? { code: "unsupported_parameter", param: "stream_options" }
    : { code: "unsupported_parameter" };
}

const failedStatus = (status, type, message) => (response) =>
  sendJson(response, { error: { message, type, param: null, code: String(status) } }, status);

function partOfAnAnswer(response) {
  response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  writeFrame(response, { role: "assistant", content: "Synthetic partial reply." });
}

/** What a model behind a gateway answers instead of a usable step; `no-answer` keeps the line open. */
const FAULTS = Object.freeze({
  "rate-limited": failedStatus(429, "throttling_error", "Synthetic rate limit reached."),
  "server-error": failedStatus(500, "internal_server_error", "Synthetic provider failure."),
  "bad-gateway": failedStatus(502, "bad_gateway", "Synthetic upstream failure."),
  "context-too-long": failedStatus(
    ...[400, "invalid_request_error"],
    "ContextWindowExceededError: This model's maximum context length is exceeded.",
  ),
  "cut-stream": (response) => {
    partOfAnAnswer(response);
    response.end();
  },
  "lost-connection": (response) => {
    partOfAnAnswer(response);
    // The part has to reach the caller before the line drops.
    response.write(": ping\n\n", () => response.destroy());
  },
  "empty-answer": (response) => {
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    writeFrame(response, { role: "assistant", content: "" });
    writeFrame(response, {}, "stop");
    response.end("data: [DONE]\n\n");
  },
  "malformed-answer": (response) => {
    partOfAnAnswer(response);
    response.end('data: {"choices": [{"index": 0, "delta"\n\ndata: [DONE]\n\n');
  },
  "no-answer": () => undefined,
});
export const MODEL_FAULTS = Object.freeze(Object.keys(FAULTS));

function answerFault(response, fault) {
  if (!Object.hasOwn(FAULTS, fault)) throw new Error("unknown model fault");
  FAULTS[fault](response);
}

async function answerStreaming(response, body, behavior, observed) {
  if (behavior.truncateNextAcceptedStream) {
    behavior.truncateNextAcceptedStream = false;
    observed.truncated = true;
    truncatedStream(response);
    return;
  }
  if (behavior.acceptedStreamDelayMs > 0 && forcedToolName(body) === undefined) {
    observed.delayed = true;
    await delay(behavior.acceptedStreamDelayMs);
  }
  const plannedTool =
    plannedSequenceCall(body, behavior) ?? plannedWorkspaceDiscovery(body, behavior);
  // A plan names the steps the model gets wrong, by an unusable answer or a wrong call.
  observed.mistake = plannedTool?.times !== undefined;
  if (plannedTool?.fault !== undefined) {
    answerFault(response, plannedTool.fault);
    return;
  }
  observed.deliveredToolCall = plannedTool !== undefined;
  answerStream(response, body, plannedTool);
}

async function handleTwinChat(request, response, requests, behavior) {
  try {
    const body = await requestBody(request);
    behavior.onChatRequest?.(body);
    const observed = {
      stream: body.stream === true,
      hasStreamOptions: "stream_options" in body,
      delayed: false,
      truncated: false,
      deliveredToolCall: false,
      completedDiscoveryResult: hasCompletedWorkspaceDiscoveryResult(
        body,
        behavior.expectedDiscoveryPath,
      ),
    };
    requests.push(observed);
    response.once("finish", () => {
      observed.answeredAt = Date.now();
    });
    if (rejectsStreaming(body, behavior)) {
      sendJson(response, { error: streamRejection(behavior) }, 400);
      return;
    }
    await holdModelRequest(behavior, body.model);
    if (body.stream === true) await answerStreaming(response, body, behavior, observed);
    else answerBuffered(response, body);
  } catch {
    sendJson(response, { error: { type: "invalid_request_error" } }, 400);
  }
}

async function holdModelRequest(behavior, model) {
  const held = behavior.held;
  if (held === undefined || held.model !== model) return;
  held.entered = true;
  await held.resume;
}

function holdNextModelRequest(behavior, model) {
  if (behavior.held !== undefined) throw new Error("the synthetic gateway already holds a model");
  const { promise: resume, resolve } = Promise.withResolvers();
  const hold = { model, resume, entered: false };
  behavior.held = hold;
  return {
    entered: () => hold.entered,
    release: () => {
      if (behavior.held === hold) behavior.held = undefined;
      resolve();
    },
  };
}

const TRANSPORT_CASES = new Set([
  "immediate",
  "delay35",
  "pause35",
  "retry429",
  "retry503",
  "partial",
]);

async function transportStreamMode(request) {
  const body = await requestBody(request);
  return body?.stream === true;
}

function transportCase(request) {
  const candidate = (request.url ?? "").split("/")[1];
  return TRANSPORT_CASES.has(candidate) ? candidate : undefined;
}

function transportModels(response) {
  sendJson(response, {
    data: [
      {
        id: CUSTOMER_SHAPE_MODEL,
        object: "model",
        model_name: CUSTOMER_SHAPE_MODEL,
        litellm_params: { custom_llm_provider: "hosted_vllm" },
        model_info: { max_input_tokens: 128_000, max_output_tokens: 4096 },
      },
    ],
  });
}

function transportReply(response, stream, text = "Synthetic gateway transport test completed.") {
  if (!stream) {
    sendJson(response, {
      model: CUSTOMER_SHAPE_MODEL,
      choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 8 },
    });
    return;
  }
  if (!response.headersSent) response.writeHead(200, { "content-type": "text/event-stream" });
  writeFrame(response, { content: text });
  writeFrame(response, {}, "stop");
  response.end("data: [DONE]\n\n");
}

function waitForTransportDeadline(deadline, signal) {
  return new Promise((resolve, reject) => {
    const rearm = () => {
      const remaining = deadline - performance.now();
      if (Number.isNaN(remaining) || remaining <= 0) {
        resolve();
        return;
      }
      // Early timer wakeups rearm one wait against the same monotonic deadline. The callback
      // returns no successor promise, so completed timers do not form a retained chain.
      void delay(Math.ceil(remaining), undefined, { signal }).then(rearm, reject);
    };
    rearm();
  });
}

export async function transportWait(response, milliseconds) {
  if (response.destroyed) return false;
  const controller = new globalThis.AbortController();
  const cancel = () => controller.abort();
  response.once("close", cancel);
  try {
    await waitForTransportDeadline(performance.now() + milliseconds, controller.signal);
    return !response.destroyed;
  } catch (error) {
    if (error?.name === "AbortError") return false;
    throw error;
  } finally {
    response.off("close", cancel);
  }
}

function transportCooldown(response, scenario, options) {
  const status = scenario === "retry429" ? 429 : 503;
  response.writeHead(status, {
    "content-type": "application/json",
    "retry-after": String(options.retryAfterSeconds),
  });
  response.end('{"error":{"type":"synthetic_overload"}}');
  return status;
}

function isDelayedTransport(scenario) {
  return scenario === "delay35" || scenario === "pause35";
}

async function transportChat(request, response, requests, options, scenario) {
  const stream = await transportStreamMode(request);
  const startedAt = performance.now();
  const observed = {
    scenario,
    stream,
    startedAtMs: Date.now(),
    status: 0,
    elapsedMs: 0,
    closed: false,
    completed: false,
  };
  requests.push(observed);
  response.once("close", () => {
    observed.closed = true;
    observed.elapsedMs = Math.ceil(performance.now() - startedAt);
  });
  if (scenario.startsWith("retry")) {
    const readyAt = options.readyAt.get(scenario) ?? Date.now() + options.retryAfterSeconds * 1000;
    options.readyAt.set(scenario, readyAt);
    if (Date.now() < readyAt) {
      observed.status = transportCooldown(response, scenario, options);
      return;
    }
  }
  if (scenario === "partial" && stream) {
    observed.status = 200;
    truncatedStream(response);
    return;
  }
  if (scenario === "pause35" && stream) {
    observed.status = 200;
    response.writeHead(200, { "content-type": "text/event-stream" });
    writeFrame(response, { content: "Synthetic gateway stream started. " });
  }
  if (isDelayedTransport(scenario) && !(await transportWait(response, options.delayMs))) return;
  observed.status = 200;
  transportReply(response, stream);
  observed.completed = true;
}

function handleTransportControl(request, response, requests, options) {
  if (request.method === "GET" && request.url === "/metrics") {
    sendJson(response, { requestCount: requests.length, requests });
    return true;
  }
  if (request.method === "POST" && request.url === "/reset") {
    request.resume();
    requests.length = 0;
    options.readyAt.clear();
    sendJson(response, { reset: true });
    return true;
  }
  return false;
}

export function failTransportResponse(response) {
  if (response.destroyed) return;
  if (response.headersSent) response.destroy();
  else sendJson(response, { error: { type: "invalid_request_error" } }, 400);
}

function handleTransportRequest(request, response, requests, options) {
  if (handleTransportControl(request, response, requests, options)) return;
  const scenario = transportCase(request);
  if (scenario === undefined) {
    request.resume();
    sendJson(response, { error: { type: "not_found" } }, 404);
    return;
  }
  if (request.method === "GET" && /\/(models|model\/info)$/.test(request.url ?? "")) {
    transportModels(response);
    return;
  }
  if (request.method === "POST" && (request.url ?? "").endsWith("/chat/completions")) {
    if (!acceptChatAuthentication(request, response)) return;
    void transportChat(request, response, requests, options, scenario).catch(() => {
      failTransportResponse(response);
    });
    return;
  }
  request.resume();
  sendJson(response, { error: { type: "not_found" } }, 404);
}

function acceptChatAuthentication(request, response) {
  if (
    request.headers["x-litellm-key"] === apiKeyHeaderValue("x-litellm-key", CUSTOMER_SHAPE_API_KEY)
  )
    return true;
  request.resume();
  sendJson(response, { error: { type: "authentication_error" } }, 401);
  return false;
}

function handleTwinRequest(request, response, requests, behavior) {
  if (behavior.transport !== undefined) {
    handleTransportRequest(request, response, requests, behavior.transport);
    return;
  }
  if (request.method === "GET" && answerTwinMetadata(request, response, behavior.aliases)) return;
  if (request.method === "POST" && handleTwinPost(request, response, requests, behavior)) return;
  sendJson(response, { error: { type: "not_found" } }, 404);
}

function answerTwinMetadata(request, response, aliases) {
  const url = request.url ?? "";
  if (url.endsWith("/model/info")) {
    sendJson(response, {
      data: [
        {
          model_name: CUSTOMER_SHAPE_MODEL,
          litellm_params: { custom_llm_provider: "hosted_vllm" },
          model_info: {},
        },
      ],
    });
    return true;
  }
  if (!url.endsWith("/models")) return false;
  sendJson(response, { data: aliases.map((id) => ({ id, object: "model" })) });
  return true;
}

function handleTwinPost(request, response, requests, behavior) {
  const url = request.url ?? "";
  if (behavior.pod && url.endsWith("/embeddings")) {
    if (acceptChatAuthentication(request, response)) void answerPodEmbedding(request, response);
    return true;
  }
  if (!url.endsWith("/chat/completions")) return false;
  if (acceptChatAuthentication(request, response))
    void handleTwinChat(request, response, requests, behavior);
  return true;
}

function twinBehavior(options) {
  return {
    pod: options.pod === true,
    aliases: [
      CUSTOMER_SHAPE_MODEL,
      ...(options.pod ? [EMBEDDING_MODEL] : []),
      ...(options.recovery ? [CUSTOMER_SHAPE_RECOVERY_MODEL] : []),
    ],
    rejectAllStreams: false,
    reinsertStreamOptions: false,
    acceptedStreamDelayMs: 0,
    workspaceDiscoveryPending: false,
    // Sees each decoded chat request; the twin itself keeps no content.
    onChatRequest: options.onChatRequest,
    truncateNextAcceptedStream: false,
    ...(options.transportOnly
      ? {
          transport: {
            delayMs: options.delayMs ?? 35_000,
            retryAfterSeconds: options.retryAfterSeconds ?? 120,
            readyAt: new Map(),
          },
        }
      : {}),
  };
}

export async function startCustomerShapeLiteLlmTwin(options = {}) {
  const requests = [];
  const behavior = twinBehavior(options);
  const server = createServer((request, response) =>
    handleTwinRequest(request, response, requests, behavior),
  );
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (typeof address !== "object" || address === null) throw new Error("twin did not bind");
  return twinControls(server, requests, behavior, address.port);
}

function twinControls(server, requests, behavior, port) {
  return {
    baseUrl: `http://127.0.0.1:${String(port)}${behavior.transport ? "/immediate" : ""}/v1`,
    requests,
    holdNextModelRequest: (model) => holdNextModelRequest(behavior, model),
    rejectAllStreaming: () => {
      behavior.rejectAllStreams = true;
    },
    simulateProxyStreamOptionReinsertion: () => {
      behavior.reinsertStreamOptions = true;
    },
    stopProxyStreamOptionReinsertion: () => {
      behavior.reinsertStreamOptions = false;
    },
    delayAcceptedStreamingBy: (milliseconds) => {
      behavior.acceptedStreamDelayMs = milliseconds;
    },
    planSingleWorkspaceDiscovery: (expectedPath) => {
      behavior.expectedDiscoveryPath = expectedPath;
      behavior.workspaceDiscoveryPending = true;
    },
    /** The name of a call that found an earlier result, or undefined. It never clears. */
    staleAnswer: () => behavior.staleAnswer,
    planToolSequence: (plan) => {
      behavior.toolSequence = { plan, step: 0, current: undefined, ended: false };
    },
    truncateNextAcceptedStream: () => {
      behavior.truncateNextAcceptedStream = true;
    },
    close: () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      }),
  };
}
