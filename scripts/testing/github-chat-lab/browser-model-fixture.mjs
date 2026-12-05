import { createServer } from "node:http";
import { Buffer } from "node:buffer";
import { once } from "node:events";
import {
  createDefaultChatCapability,
  parseGatewayConfig,
  toolCallingConfigurationFingerprint,
} from "@oscharko-dev/keiko-model-gateway";
import { probeGatewayToolCalling } from "../../../packages/keiko-server/dist/gateway-tool-calling-probe.js";
import { requireLab } from "./lab-session.mjs";

import { githubReadOperations } from "@oscharko-dev/keiko-connectors/github-provider";

const GITHUB_READ_TOOLS = new Set([
  "github_discover",
  "github_describe",
  "github_read",
  "github_stage_review",
  "github_review_templates",
  "github_review_summary",
  ...githubReadOperations().map(({ tool }) => tool.replaceAll(/[.-]/gu, "_")),
]);

function verifyGitHubOffering(names, scenario) {
  const wantsWrite = scenario.calls?.some(({ name }) => name === "github_write") === true;
  for (const name of names) {
    if (typeof name !== "string" || !/^github[._-]/u.test(name)) continue;
    requireLab(
      GITHUB_READ_TOOLS.has(name) || (wantsWrite && name === "github_write"),
      "unexpected-github-write-offered",
    );
  }
}

export const BROWSER_MODEL_ID = "github-browser-scripted";

async function parseRequest(req, credentials) {
  const segments = [];
  let length = 0;
  for await (const segment of req) {
    length += segment.length;
    requireLab(length <= 1_048_576, "browser-model-request-too-large");
    segments.push(segment);
  }
  const text = Buffer.concat(segments).toString("utf8");
  for (const token of credentials) {
    const credentialInHeaders = Object.values(req.headers).some(
      (value) => typeof value === "string" && value.includes(token),
    );
    requireLab(
      !text.includes(token) && !credentialInHeaders,
      "browser-model-credential-disclosure",
    );
  }
  return JSON.parse(text);
}

function lookupTurn(messages, scenarios) {
  const index = messages.findLastIndex((message) => message.role === "user");
  return { messages: messages.slice(index + 1), scenario: scenarios.get(messages[index]?.content) };
}

export function toolCall(name, args, index) {
  return {
    role: "assistant",
    content: null,
    tool_calls: [
      {
        id: `scripted-github-call-${String(index)}`,
        type: "function",
        function: { name, arguments: JSON.stringify(args) },
      },
    ],
  };
}

function scriptedReply(body, scenarios, facts) {
  const names = new Set((body.tools ?? []).map((item) => item.function?.name));
  const { messages, scenario } = lookupTurn(body.messages, scenarios);
  const completed = messages.filter((message) => message.role === "tool").length;
  if (names.has("report_readiness") && completed === 0)
    return toolCall("report_readiness", { status: "ok" }, 0);
  if (scenario === undefined) return { role: "assistant", content: "Ready." };
  verifyGitHubOffering(names, scenario);
  if (scenario.calls) {
    const call = scenario.calls[completed];
    if (!call) return { role: "assistant", content: scenario.reply };
    requireLab(names.has(call.name), "scenario-tool-not-offered");
    const args = typeof call.args === "function" ? call.args({ messages, body }) : call.args;
    facts.push({ expected: scenario.id, completed, toolCount: names.size });
    return toolCall(call.name, args, completed);
  }
  const operation = scenario.operations[completed];
  if (operation === undefined) return { role: "assistant", content: scenario.reply };
  requireLab(names.has("github_read"), "github-read-not-offered");
  facts.push({ expected: scenario.id, completed, toolCount: names.size });
  return toolCall("github_read", operation, completed);
}

function sendCompletion(res, body, message) {
  const finishReason = message.tool_calls === undefined ? "stop" : "tool_calls";
  const base = { id: "github-scripted-completion", created: 0, model: body.model };
  const usage = { prompt_tokens: 32, completion_tokens: 16, total_tokens: 48 };
  if (body.stream !== true) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        ...base,
        object: "chat.completion",
        choices: [{ index: 0, message, finish_reason: finishReason }],
        usage,
      }),
    );
    return;
  }
  const delta = {
    ...message,
    ...(message.tool_calls === undefined
      ? {}
      : {
          tool_calls: message.tool_calls.map((call, index) => ({ ...call, index })),
        }),
  };
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  res.write(
    `data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`,
  );
  res.write(
    `data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: finishReason }], usage })}\n\n`,
  );
  res.end("data: [DONE]\n\n");
}

async function reply(req, res, respond, token, observations) {
  if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
    res.writeHead(404);
    res.end();
    return;
  }
  const body = await parseRequest(req, Array.isArray(token) ? token : [token]);
  const message = await respond(body, observations.calls);
  sendCompletion(res, body, message);
}

async function configAt(port, verifyToolCalling, nativeWorkbench) {
  const provider = {
    modelId: BROWSER_MODEL_ID,
    baseUrl: `http://127.0.0.1:${String(port)}/v1`,
    apiKey: "fixture".repeat(4),
    timeoutMs: nativeWorkbench ? 120_000 : 15_000,
    maxRetries: 0,
    retryBaseDelayMs: 1,
  };
  const capability = {
    ...createDefaultChatCapability(provider.modelId),
    ...(nativeWorkbench ? { preferredUseCases: ["Chat", "Coding"] } : {}),
    toolCalling: verifyToolCalling,
    streaming: true,
    structuredOutput: true,
    supportsResponseFormat: true,
    contextWindow: 131072,
    maxOutputTokens: 2048,
  };
  const raw = { providers: [provider], capabilities: [capability] };
  if (!verifyToolCalling) return raw;
  const verdict = await probeGatewayToolCalling(parseGatewayConfig(raw), provider);
  requireLab(verdict === "verified", "scripted-browser-tool-probe-failed");
  raw.capabilities[0] = {
    ...capability,
    toolCallingVerification: {
      status: "verified",
      checkedAt: new Date().toISOString(),
      probe: "gateway-tool-calling-v1",
      configurationFingerprint: toolCallingConfigurationFingerprint(provider),
    },
  };
  return raw;
}

export async function withScriptedBrowserModel(
  scenarios,
  token,
  run,
  { verifyToolCalling = true } = {},
) {
  return withLoopbackModel(
    (body, calls) => scriptedReply(body, scenarios, calls),
    token,
    run,
    verifyToolCalling,
    false,
  );
}

export function withWorkbenchLabModel(respond, credentials, run) {
  return withLoopbackModel(respond, credentials, run, true, true);
}

async function withLoopbackModel(respond, token, run, verifyToolCalling, nativeWorkbench) {
  const observations = { calls: [], failures: 0 };
  const server = createServer((req, res) => {
    void reply(req, res, respond, token, observations).catch(() => {
      observations.failures += 1;
      res.writeHead(500);
      res.end();
    });
  });
  const ready = once(server, "listening");
  server.listen(0, "127.0.0.1");
  try {
    await ready;
    const raw = await configAt(server.address().port, verifyToolCalling, nativeWorkbench);
    return await run(raw, observations);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}
