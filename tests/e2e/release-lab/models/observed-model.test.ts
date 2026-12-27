import { Buffer } from "node:buffer";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createDefaultChatCapability } from "@oscharko-dev/keiko-model-gateway";
import { it, expect } from "vitest";
// Load the drivers with the suite. A first import inside a case would count against its time limit.
import "../../../../scripts/testing/release-lab/models/transport.mjs";
import {
  markerScanner,
  observedModel,
  prepareModelWarmup,
  privateModelProfile,
  takeModelCredentials,
} from "../../../../scripts/testing/release-lab/models/observed-model.mjs";

const modelId = "canary-chat";
const secret = "synthetic-release-lab-credential-23881";
const credentialName = "KEIKO_MODEL_CANARY_CHAT_API_KEY";

function fixture(baseUrl: string): {
  providers: { modelId: string; baseUrl: string }[];
  capabilities: { id: string; kind: string; streaming: boolean }[];
} {
  return {
    providers: [{ modelId, baseUrl }],
    capabilities: [{ id: modelId, kind: "chat", streaming: true }],
  };
}

function assertClean(directory: string): void {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.name.includes(secret)) throw new Error("credential found in temporary files");
    if (entry.isDirectory()) assertClean(path);
    else if (entry.isFile() && readFileSync(path).includes(secret))
      throw new Error("credential found in temporary files");
  }
}

async function useChildEnvironment(
  directory: string,
  path: string,
  env: Record<string, string>,
): Promise<void> {
  const child = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
import { readFileSync, writeFileSync } from "node:fs";
const path = process.env.KEIKO_CONFIG_FILE;
const config = JSON.parse(readFileSync(path, "utf8"));
if (Object.hasOwn(config.providers[0], "apiKeySecretRef")) process.exit(2);
const url = process.env.KEIKO_MODEL_CANARY_CHAT_BASE_URL;
config.providers[0].baseUrl = url;
config.capabilities[0].contextWindow = 8192;
writeFileSync(path, JSON.stringify(config));
const key = process.env.KEIKO_MODEL_CANARY_CHAT_API_KEY;
for (const [path, stream] of [["/utils/token_counter", false], ["/chat/completions", false], ["/chat/completions", true]]) {
  const response = await fetch(url + path, {
    method: "POST",
    headers: { authorization: "Bearer " + key },
    body: JSON.stringify({stream, prompt: "inventory"}),
    signal: AbortSignal.timeout(3000),
  });
  if (!response.ok) process.exitCode = 1;
}
`,
    ],
    {
      cwd: directory,
      env: {
        ...env,
        KEIKO_CONFIG_FILE: path,
        SystemRoot: process.env.SystemRoot,
        TMPDIR: directory,
        TEMP: directory,
        TMP: directory,
      },
      stdio: "ignore",
    },
  );
  const [status] = (await once(child, "close")) as [number | null];
  expect(status).toBe(0);
}

it("detects synthetic fact boundaries in a streamed request without keeping the request body", () => {
  const isolated = markerScanner(["LOT42", "LOT97"]);
  isolated.accept(Buffer.from("Inventory LO"));
  isolated.accept(Buffer.from("T"));
  isolated.accept(Buffer.from("42 was counted."));
  expect(isolated.found).toEqual([true, false]);
  const crossed = markerScanner(["LOT42", "LOT97"]);
  crossed.accept(Buffer.from("LOT42 was counted. LOT97 was not."));
  expect(crossed.found).toEqual([true, true]);
});

it("LAB-0060 checks the failed dispatch reservation and measured retry within the original grant", async () => {
  const pack = {
    usage: { modelInputTokens: 90, modelOutputTokens: 95 },
    budget: { modelInputTokensMax: 200, modelOutputTokensMax: 100 },
  };
  const { assertGroundedOutputUsage } =
    (await import("../../../../scripts/testing/release-lab/models/transport.mjs")) as unknown as {
      assertGroundedOutputUsage: (evidence: typeof pack, rows: readonly object[]) => void;
    };
  const first = { op: "chat.request.dispatch", maxOutputTokens: 80 };
  const second = { op: "chat.request.dispatch", maxOutputTokens: 97 };
  const measured = { op: "gateway.chat.completed", promptTokens: 50, completionTokens: 12 };
  const answer = {
    op: "search.connected-context.answer-details",
    synthesisReservedOutputTokens: 80,
  };
  const retrieval = {
    op: "search.connected-context.completed",
    activityDetailStatus: "complete",
    usageModelInputTokens: 7,
    usageModelOutputTokens: 3,
  };
  const measuredRows = [retrieval, first, second, measured, answer];
  const capped = { ...pack, usage: { ...pack.usage, modelOutputTokens: 100 } };
  const cappedRows = [
    retrieval,
    second,
    second,
    measured,
    { ...answer, synthesisReservedOutputTokens: 97 },
  ];
  expect(() => {
    assertGroundedOutputUsage(pack, measuredRows);
    assertGroundedOutputUsage(capped, cappedRows);
  }).not.toThrow();
  expect(() => {
    assertGroundedOutputUsage(pack, [retrieval, second, first, measured, answer]);
  }).toThrow("gateway-grounded-retry-reservation");
  expect(() => {
    assertGroundedOutputUsage(pack, measuredRows.slice(1));
  }).toThrow("gateway-grounded-usage-evidence");
  expect(() => {
    assertGroundedOutputUsage(pack, [first, second, measured, answer, retrieval]);
  }).toThrow("gateway-grounded-usage-evidence");
  expect(() => {
    assertGroundedOutputUsage(pack, [
      { ...retrieval, usageModelOutputTokens: 4 },
      ...measuredRows.slice(1),
    ]);
  }).toThrow("gateway-grounded-retry-reservation");
  expect(() => {
    assertGroundedOutputUsage(
      { ...pack, usage: { ...pack.usage, modelInputTokens: 56 } },
      measuredRows,
    );
  }).toThrow("gateway-grounded-prompt-usage");
  expect(() => {
    assertGroundedOutputUsage(
      { ...pack, usage: { ...pack.usage, modelOutputTokens: 92 } },
      measuredRows,
    );
  }).toThrow("gateway-grounded-output-usage");
  for (const modelOutputTokens of [12, 104, 112]) {
    const changed = { ...pack, usage: { ...pack.usage, modelOutputTokens } };
    expect(() => {
      assertGroundedOutputUsage(changed, measuredRows);
    }).toThrow("gateway-grounded-output-usage");
  }
});

it("removes model keys from the launcher before handing them to the isolated child", () => {
  const environment = { [credentialName]: secret, SHELL: "test-shell" };
  const credentials = takeModelCredentials(environment);
  expect(environment).toEqual({ SHELL: "test-shell" });
  expect(Object.keys(credentials)).toEqual([credentialName]);
  expect(credentials[credentialName] === secret).toBe(true); // NOSONAR typescript:S5906 -- a failure must not print the value
});

it("refuses ambiguous variable spellings for a single provider", () => {
  const environment = {
    [credentialName]: secret,
    [credentialName.toLowerCase()]: "other-synthetic-value",
  };
  expect(() => takeModelCredentials(environment)).toThrow("lab-proxy-ambiguous-model-environment");
});

it("passes the synthetic key only in the child environment and keeps temporary files clean", async () => {
  const directory = mkdtempSync(join(tmpdir(), "keiko-proxy-test-"));
  const childState = join(directory, "child");
  mkdirSync(childState);
  const server = createServer((incoming, reply) => {
    const accepted = incoming.headers.authorization === "Bearer " + secret;
    incoming.resume();
    reply.writeHead(accepted ? 204 : 401).end();
  });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no test listener");
    const path = join(directory, "profile.json");
    const config = fixture(`http://127.0.0.1:${String(address.port)}/v1`);
    const source = JSON.stringify({
      ...config,
      providers: [{ ...config.providers[0], apiKeySecretRef: "cred:" + modelId }],
    });
    writeFileSync(path, source);
    const proxy = await observedModel(path, childState, {
      [credentialName]: secret,
      KEIKO_MODEL_OTHER_CHAT_API_KEY: "unrelated-synthetic-credential",
    });
    try {
      const env = proxy.childEnvironment();
      expect(Object.keys(env).sort()).toEqual([credentialName, "KEIKO_MODEL_CANARY_CHAT_BASE_URL"]);
      expect(dirname(dirname(proxy.configPath))).toBe(realpathSync(childState));
      const observed = proxy.arm(["inventory"]);
      await useChildEnvironment(childState, proxy.configPath, env);
      expect(observed).toEqual([
        { chat: false, stream: false, found: [true] },
        { chat: true, stream: false, found: [true] },
        { chat: true, stream: true, found: [true] },
      ]);
      assertClean(directory);
      expect(readFileSync(path, "utf8") === source).toBe(true); // NOSONAR typescript:S5906 -- a failure must not print the value
      await useChildEnvironment(childState, proxy.configPath, proxy.childEnvironment());
      writeFileSync(path, source + "\n");
      expect(() => proxy.childEnvironment()).toThrow("lab-proxy-profile-changed");
      writeFileSync(path, source);
    } finally {
      await proxy.stop();
    }
    assertClean(directory);
    expect(() => proxy.childEnvironment()).toThrow("lab-proxy-stopped");
    expect(readdirSync(childState)).toEqual([]);
    const nested = join(directory, "state", ".cache");
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(nested, "capture"), secret);
    expect(() => {
      assertClean(directory);
    }).toThrow("credential found in temporary files");
  } finally {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
    rmSync(directory, { recursive: true, force: true });
  }
});

it("rejects plaintext credentials before opening the proxy", async () => {
  const directory = mkdtempSync(join(tmpdir(), "keiko-proxy-profile-test-"));
  const path = join(directory, "supplied-profile.json");
  try {
    const base = fixture("http://127.0.0.1:8000/v1");
    for (const unsafe of [
      { ...base, providers: [{ ...base.providers[0], apiKey: secret }] },
      { ...base, reranker: { apiKey: secret } },
      { ...base, headers: { Authorization: secret } },
      fixture(`http://user:${secret}@127.0.0.1:8000/v1`),
      fixture(`http://127.0.0.1:8000/v1?api_key=${secret}`),
    ]) {
      writeFileSync(path, JSON.stringify(unsafe));
      await expect(observedModel(path, directory, {})).rejects.toThrow(
        "lab-proxy-profile-contains-plaintext-credentials",
      );
      expect(readdirSync(directory)).toEqual(["supplied-profile.json"]);
    }
    writeFileSync(path, JSON.stringify(base));
    await expect(observedModel(path, directory, {})).rejects.toThrow(
      "lab-proxy-requires-per-model-environment-credentials",
    );
    writeFileSync(
      path,
      JSON.stringify({
        ...base,
        capabilities: [{ ...base.capabilities[0], knownLimitations: [secret] }],
      }),
    );
    await expect(observedModel(path, directory, { [credentialName]: secret })).rejects.toThrow(
      "lab-proxy-profile-contains-plaintext-credentials",
    );
    expect(readdirSync(directory)).toEqual(["supplied-profile.json"]);

    const unrelated = "separate synthetic provider credential";
    const supplied = { [credentialName]: secret, KEIKO_MODEL_OTHER_CHAT_API_KEY: unrelated };
    for (const unsafe of [
      { ...base, capabilities: [{ ...base.capabilities[0], knownLimitations: [unrelated] }] },
      fixture(`http://127.0.0.1:8000/v1/${encodeURIComponent(unrelated)}`),
    ]) {
      writeFileSync(path, JSON.stringify(unsafe));
      expect(() => privateModelProfile(path, directory, supplied)).toThrow(
        "lab-proxy-profile-contains-plaintext-credentials",
      );
      await expect(observedModel(path, directory, supplied)).rejects.toThrow(
        "lab-proxy-profile-contains-plaintext-credentials",
      );
      expect(readdirSync(directory)).toEqual(["supplied-profile.json"]);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it.each(["closes", "resets"])(
  "breaks a handed-off response when the upstream %s after headers",
  async (end) => {
    const directory = mkdtempSync(join(tmpdir(), "keiko-proxy-disconnect-test-"));
    let upstream: ServerResponse | undefined;
    const server = createServer((incoming, reply) => {
      incoming.resume();
      upstream = reply;
      reply.writeHead(200, { "content-type": "text/event-stream" });
      reply.write("data: first\n\n");
    });
    try {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("no test listener");
      const path = join(directory, "profile.json");
      writeFileSync(path, JSON.stringify(fixture(`http://127.0.0.1:${String(address.port)}/v1`)));
      const proxy = await observedModel(path, directory, { [credentialName]: secret });
      try {
        const { KEIKO_MODEL_CANARY_CHAT_BASE_URL: url } = proxy.childEnvironment();
        if (!url) throw new Error("missing proxy URL");
        const response = await fetch(url, { signal: AbortSignal.timeout(3000) });
        const reader = response.body?.getReader();
        if (!reader || !upstream) throw new Error("missing response stream");
        expect(await reader.read()).toEqual({
          done: false,
          value: new Uint8Array(Buffer.from("data: first\n\n")),
        });
        if (end === "resets") upstream.socket?.resetAndDestroy();
        else upstream.destroy();
        await expect(reader.read()).rejects.toThrow(TypeError);
      } finally {
        await proxy.stop();
      }
    } finally {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
      rmSync(directory, { recursive: true, force: true });
    }
  },
);

const peerId = "canary-peer";
const peerKey = "synthetic-release-lab-peer-23881";

function warmupFixture(url: string): string {
  return JSON.stringify({
    providers: [
      { modelId, baseUrl: `${url}/first/v1` },
      { modelId: peerId, baseUrl: `${url}/second/v1`, apiKeyHeaderName: "api-key" },
    ],
    capabilities: [modelId, peerId].map(createDefaultChatCapability),
  });
}

function warmupReply(reply: ServerResponse, generated: boolean): void {
  reply.writeHead(200, { "content-type": "application/json" }).end(
    JSON.stringify({
      choices: [
        { finish_reason: "stop", message: { role: "assistant", content: generated ? "OK" : "" } },
      ],
    }),
  );
}

it("requires a separate successful warmup for each selected deployment", async () => {
  const directory = mkdtempSync(join(tmpdir(), "keiko-model-warmup-"));
  const attempts: string[] = [];
  let peerReady = false;
  const server = createServer((incoming, reply) => {
    let body = "";
    incoming.setEncoding("utf8");
    incoming.on("data", (part: string) => {
      body += part;
    });
    incoming.once("end", () => {
      const { model, max_tokens: limit } = JSON.parse(body) as {
        model: string;
        max_tokens: number;
      };
      const primary = model === modelId && incoming.url === "/first/v1/chat/completions";
      const peer = model === peerId && incoming.url === "/second/v1/chat/completions";
      const valid =
        (primary && incoming.headers.authorization === `Bearer ${secret}`) ||
        (peer && incoming.headers["api-key"] === peerKey);
      attempts.push(model);
      if (!valid || limit !== 32) reply.writeHead(401).end();
      else warmupReply(reply, primary || peerReady);
    });
  });
  try {
    await once(server.listen(0, "127.0.0.1"), "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no test listener");
    const path = join(directory, "profile.json");
    const source = warmupFixture(`http://127.0.0.1:${String(address.port)}`);
    writeFileSync(path, source);
    const warmup = await prepareModelWarmup(path, {
      [credentialName]: secret,
      KEIKO_MODEL_CANARY_PEER_API_KEY: peerKey,
    });
    await warmup.beforeActivation(modelId);
    expect(() => {
      warmup.requireComplete([modelId, peerId]);
    }).toThrow("model-warmup-incomplete");
    await expect(warmup.beforeActivation(peerId)).rejects.toThrow("model-warmup-response");
    expect(() => {
      warmup.requireComplete([modelId, peerId]);
    }).toThrow("model-warmup-incomplete");
    peerReady = true;
    await warmup.beforeActivation(peerId);
    warmup.requireComplete([modelId, peerId]);
    expect(attempts).toEqual([modelId, peerId, peerId]);
    expect(readFileSync(path, "utf8") === source).toBe(true); // NOSONAR typescript:S5906 -- a failure must not print the value
    expect(readdirSync(directory)).toEqual(["profile.json"]);
  } finally {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
    rmSync(directory, { recursive: true, force: true });
  }
});
