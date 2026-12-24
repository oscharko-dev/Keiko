import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { isAbsolute, join } from "node:path";
import { performance } from "node:perf_hooks";
import { StringDecoder } from "node:string_decoder";
import { URL } from "node:url";
import { check } from "../desktop/proof.mjs";

const hopByHop = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

const profileSections = new Set(["schemaVersion", "providers", "capabilities", "circuitBreaker"]);
const providerFields = new Set([
  "modelId",
  "baseUrl",
  "apiKey",
  "apiKeyHeaderName",
  "apiKeySecretRef",
  "catalogOrigin",
  "credentialOrigin",
  "deploymentIdentitySha256",
  "tokenCounter",
  "timeoutMs",
  "timeoutNamed",
  "maxRetries",
  "retryBaseDelayMs",
  "capability",
  "circuitBreaker",
  "endpointStyle",
  "apiVersion",
  "realtimeAuthMode",
  "outputTokenParameter",
  "reasoningContinuation",
  "reasoningHistory",
  "reasoningHistoryField",
  "voiceProfiles",
]);
const plaintextFields = new Set([
  "apikey",
  "xapikey",
  "authorization",
  "proxyauthorization",
  "clientsecret",
  "secret",
  "accesskey",
  "secretaccesskey",
  "credential",
  "password",
  "token",
  "accesstoken",
  "refreshtoken",
  "bearertoken",
  "credentials",
  "privatekey",
  "cookie",
  "setcookie",
]);

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function requireNoPlaintext(value) {
  if (value === null || typeof value !== "object") return;
  for (const [field, child] of Object.entries(value)) {
    const key = field.toLowerCase().replace(/[^a-z0-9]/gu, "");
    check(
      !plaintextFields.has(key) || child === undefined || child === null || child === "",
      "lab-proxy-profile-contains-plaintext-credentials",
    );
    requireNoPlaintext(child);
  }
}

function loopbackUrl(value) {
  check(typeof value === "string" && URL.canParse(value), "lab-proxy-invalid-profile");
  const url = new URL(value);
  check(
    !url.username && !url.password && !url.search && !url.hash,
    "lab-proxy-profile-contains-plaintext-credentials",
  );
  check(
    ["http:", "https:"].includes(url.protocol) &&
      ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname),
    "lab-proxy-profile-must-use-loopback",
  );
  return url;
}

function modelToken(modelId) {
  return modelId.replace(/[^A-Za-z0-9]/g, "_").toUpperCase();
}

export function takeModelCredentials(environment) {
  const credentials = {};
  for (const [name, value] of Object.entries(environment)) {
    const key = name.toUpperCase();
    if (!/^KEIKO_MODEL_[A-Z0-9_]+_API_KEY$/u.test(key)) continue;
    check(!Object.hasOwn(credentials, key), "lab-proxy-ambiguous-model-environment");
    check(Reflect.deleteProperty(environment, name), "lab-proxy-could-not-isolate-credentials");
    credentials[key] = value;
  }
  return credentials;
}

function requireLocalProviders(providers) {
  const tokens = new Set();
  for (const provider of providers) {
    check(
      isRecord(provider) && typeof provider.modelId === "string" && provider.modelId.length,
      "lab-proxy-invalid-profile",
    );
    check(
      Object.keys(provider).every((key) => providerFields.has(key)),
      "lab-proxy-unsupported-profile",
    );
    const token = modelToken(provider.modelId);
    check(!tokens.has(token), "lab-proxy-ambiguous-model-environment");
    tokens.add(token);
    loopbackUrl(provider.baseUrl);
  }
}

function readProfile(path, credentialValues) {
  let source;
  let profile;
  try {
    source = readFileSync(path, "utf8");
    profile = JSON.parse(source);
  } catch {
    check(false, "lab-proxy-invalid-profile");
  }
  check(isRecord(profile), "lab-proxy-invalid-profile");
  requireNoPlaintext(profile);
  check(
    Object.keys(profile).every((key) => profileSections.has(key)),
    "lab-proxy-unsupported-profile",
  );
  check(
    Array.isArray(profile.providers) && Array.isArray(profile.capabilities),
    "lab-proxy-invalid-profile",
  );
  requireLocalProviders(profile.providers);
  assertCredentialFreeProfile(source, profile, credentialValues);
  return { source, profile };
}

function canonicalProfile(path) {
  try {
    return realpathSync(path);
  } catch {
    check(false, "lab-proxy-invalid-profile");
  }
}

function observedOrigin(profile) {
  const models = profile.capabilities.filter(
    (item) => isRecord(item) && item.kind === "chat" && item.streaming === true,
  );
  check(models.length === 1, "lab-proxy-requires-one-streaming-model");
  const provider = profile.providers.find((item) => item.modelId === models[0].id);
  check(provider, "lab-proxy-invalid-profile");
  const origin = loopbackUrl(provider.baseUrl);
  check(
    origin.protocol === "http:" && origin.hostname === "127.0.0.1",
    "lab-proxy-requires-an-http-loopback-model",
  );
  return { origin, modelId: provider.modelId, token: modelToken(provider.modelId) };
}

function scopedCredentials(providers, source) {
  const environment = {};
  for (const provider of providers) {
    const name = `KEIKO_MODEL_${modelToken(provider.modelId)}_API_KEY`;
    const value = source[name];
    check(
      typeof value === "string" &&
        value.trim().length > 0 &&
        !value.includes("\0") &&
        !/[\r\n]/u.test(value),
      "lab-proxy-requires-per-model-environment-credentials",
    );
    environment[name] = value;
  }
  return environment;
}

function assertHasNoKey(text, keys) {
  const found = keys.some(
    (key) => text.includes(key) || text.includes(JSON.stringify(key).slice(1, -1)),
  );
  check(!found, "lab-proxy-profile-contains-plaintext-credentials");
}

function decodedProviderUrl(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    check(false, "lab-proxy-invalid-profile");
  }
}

function assertCredentialFreeProfile(source, profile, keys) {
  assertHasNoKey(source, keys);
  assertHasNoKey(JSON.stringify(profile), keys);
  for (const provider of profile.providers)
    assertHasNoKey(decodedProviderUrl(provider.baseUrl), keys);
}

function loadLabProfile(path, supplied) {
  check(typeof path === "string" && isAbsolute(path), "lab-proxy-invalid-profile");
  const original = canonicalProfile(path);
  const known = Object.values(supplied).filter(
    (value) => typeof value === "string" && value.length > 0,
  );
  const { source, profile } = readProfile(original, known);
  const credentials = scopedCredentials(profile.providers, supplied);
  return { original, source, profile, known, credentials };
}

function profileCredentials(path, supplied = {}) {
  return loadLabProfile(path, supplied).credentials;
}

export function privateModelProfile(path, root, supplied = {}) {
  const { profile, known, credentials } = loadLabProfile(path, supplied);
  const { configPath } = disposableProfile(root, profile, known);
  return { configPath, credentials };
}

const warmupResponseBytes = 16_384;

function hasWarmupCompletion(payload) {
  const choice = payload?.choices?.[0];
  const message = choice?.message;
  if (message?.role !== "assistant") return false;
  const { content, reasoning_content: reasoningContent, reasoning } = message;
  const parts = Array.isArray(content) ? content.map((part) => part?.text) : [];
  const generated = [content, reasoningContent, reasoning, ...parts];
  return (
    ["stop", "length"].includes(choice.finish_reason) &&
    generated.some((value) => typeof value === "string" && value.trim().length > 0)
  );
}

async function acceptsWarmup(gateway, config, provider) {
  try {
    const response = await gateway.requestGatewayReadinessChatCompletion({
      config,
      provider,
      signal: globalThis.AbortSignal.timeout(provider.timeoutMs),
      body: {
        messages: [{ role: "user", content: `Reply with OK. Fixture reference ${randomUUID()}.` }],
      },
      maxOutputTokens: 32,
      maxResponseBytes: warmupResponseBytes,
    });
    if (response.ok) {
      const completion = await gateway.readGatewayReadinessChatCompletionResponse(
        response,
        warmupResponseBytes,
      );
      return hasWarmupCompletion(completion);
    }
    await response.body?.cancel();
  } catch {
    // Transport errors and provider output stay outside the receipt and installed Activity Log.
    return false;
  }
  return false;
}

export async function prepareModelWarmup(path, credentialEnv) {
  const keys = profileCredentials(path, credentialEnv);
  const gateway = await import("@oscharko-dev/keiko-model-gateway");
  const profile = gateway.loadConfigFromFile(path, keys);
  const config = { ...profile, egress: { requiredTargetClass: "loopback" } };
  const warmed = new Set();
  return {
    async beforeActivation(modelId) {
      check(!warmed.has(modelId), "model-warmup-duplicate");
      const provider = config.providers.find((item) => item.modelId === modelId);
      check(provider, "model-warmup-provider");
      loopbackUrl(provider.baseUrl);
      check(await acceptsWarmup(gateway, config, provider), "model-warmup-response");
      warmed.add(modelId);
    },
    requireComplete(modelIds) {
      const expected = new Set(modelIds);
      check(
        expected.size === modelIds.length &&
          warmed.size === expected.size &&
          warmed.size > 0 &&
          modelIds.every((id) => warmed.has(id)),
        "model-warmup-incomplete",
      );
    },
  };
}

function providerMetadata(provider) {
  const { apiKey, apiKeySecretRef, ...value } = provider;
  check(apiKey === undefined || apiKey === null || apiKey === "", "lab-proxy-invalid-profile");
  check(
    apiKeySecretRef === undefined || apiKeySecretRef === "cred:" + value.modelId,
    "lab-proxy-invalid-credential-reference",
  );
  return value;
}

function disposableProfile(root, profile, keys) {
  const providers = profile.providers.map(providerMetadata);
  const json = JSON.stringify({ ...profile, providers });
  assertHasNoKey(json, keys);
  const directory = mkdtempSync(join(realpathSync(root), "observed-profile-"));
  const configPath = join(directory, "gateway.json");
  try {
    writeFileSync(configPath, json, { mode: 0o600, flag: "wx" });
    return { directory, configPath };
  } catch {
    rmSync(directory, { recursive: true, force: true });
    throw new Error("lab-proxy-could-not-prepare-profile");
  }
}

function assertLaunchProfile(path, providers, keys, route) {
  check(canonicalProfile(path) === path, "lab-proxy-invalid-profile");
  const { profile } = readProfile(path, keys);
  check(profile.providers.length === providers.length, "lab-proxy-disposable-profile-changed");
  for (const [index, provider] of profile.providers.entries()) {
    const original = providers[index];
    const sameOrigin =
      provider.baseUrl === original.baseUrl ||
      (original.modelId === route.modelId && provider.baseUrl === route.url);
    check(
      provider.modelId === original.modelId && sameOrigin && provider.apiKeySecretRef === undefined,
      "lab-proxy-disposable-profile-changed",
    );
  }
}

function headers(source) {
  const excluded = new Set(
    String(source.connection ?? "")
      .toLowerCase()
      .split(",")
      .map((key) => key.trim()),
  );
  return Object.fromEntries(
    Object.entries(source).filter(([key]) => !hopByHop.has(key) && !excluded.has(key)),
  );
}

// Inspect only fixed, synthetic witnesses. Keep the longest needed overlap between chunks.
export function markerScanner(markers) {
  const found = markers.map(() => false);
  const overlap = Math.max(0, ...markers.map((value) => value.length - 1));
  let tail = "";
  return {
    found,
    accept(bytes) {
      const current = tail + bytes.toString("utf8");
      for (const [index, marker] of markers.entries()) found[index] ||= current.includes(marker);
      tail = overlap === 0 ? "" : current.slice(-overlap);
    },
  };
}

function observeRequest(incoming, observe, chat) {
  const scan = markerScanner(['"stream":true', ...observe.markers]);
  incoming.on("data", (chunk) => scan.accept(chunk));
  incoming.once("end", () => {
    const [stream, ...found] = scan.found;
    observe.finished.push({ chat, stream: chat && stream, found });
  });
}

const refusalStatus = { "rate-limit": 429, unavailable: 503, rejected: 400 };

function refusesBeforeForwarding(kind) {
  return Object.hasOwn(refusalStatus, kind) || kind === "reset-before-headers";
}

function refuseRequest(incoming, reply, attempt) {
  incoming.once("error", () => reply.destroy());
  incoming.once("end", () => {
    attempt.sentAt = performance.now();
    if (attempt.kind === "reset-before-headers") return reply.destroy();
    const responseHeaders = { "content-type": "application/json" };
    if (attempt.kind === "rate-limit") responseHeaders["retry-after"] = "1";
    return reply
      .writeHead(refusalStatus[attempt.kind], responseHeaders)
      .end(JSON.stringify({ error: { message: "Release lab transport response" } }));
  });
  incoming.resume();
}

function terminalLine(line) {
  if (!line.startsWith("data:")) return false;
  const data = line.slice(5).trim();
  if (!data) return false;
  if (data === "[DONE]") return true;
  return JSON.parse(data).choices?.some((choice) => choice.finish_reason != null) === true;
}

async function writeBeforeTerminal(lines, reply, attempt) {
  for (const line of lines) {
    if (terminalLine(line)) {
      attempt.terminalHeld = true;
      return;
    }
    if (!reply.write(line + "\n")) await once(reply, "drain", { signal: attempt.signal });
  }
}

async function withholdTerminal(response, reply, attempt) {
  const decoder = new StringDecoder("utf8");
  let tail = "";
  try {
    for await (const chunk of response) {
      if (attempt.terminalHeld) continue;
      const lines = (tail + decoder.write(chunk)).split(/\r\n|\r|\n/u);
      tail = lines.pop();
      check(tail.length <= 262144, "lab-proxy-fault-frame-too-large");
      await writeBeforeTerminal(lines, reply, attempt);
    }
    if (!attempt.terminalHeld) await writeBeforeTerminal([tail + decoder.end()], reply, attempt);
    check(attempt.terminalHeld, "lab-proxy-fault-missing-terminal");
  } catch {
    reply.destroy();
  }
}

function forward(origin, incoming, reply, attempt) {
  const outgoingHeaders = { ...headers(incoming.headers), host: origin.host };
  if (attempt?.kind === "reset-after-content") outgoingHeaders["accept-encoding"] = "identity";
  const target = request({
    hostname: origin.hostname,
    port: origin.port,
    path: incoming.url,
    method: incoming.method,
    headers: outgoingHeaders,
  });
  target.once("response", (response) => {
    response.once("error", () => reply.destroy());
    reply.writeHead(response.statusCode, headers(response.headers));
    if (
      attempt?.kind === "reset-after-content" &&
      response.statusCode === 200 &&
      response.headers["content-type"]?.startsWith("text/event-stream")
    ) {
      void withholdTerminal(response, reply, attempt);
      return;
    }
    response.pipe(reply);
  });
  target.once("error", () => {
    // After the headers a clean end would turn the provider's reset into a complete answer.
    if (reply.headersSent) return void reply.destroy();
    reply.writeHead(502);
    reply.end();
  });
  reply.once("close", () => target.destroy());
  incoming.once("error", () => target.destroy());
  incoming.pipe(target);
}

function attemptFor(faultPath, incoming, reply) {
  const controller = new globalThis.AbortController();
  const record = {
    kind: faultPath.queue.shift() ?? "forward",
    receivedAt: performance.now(),
    signal: controller.signal,
    terminalHeld: false,
    cutApplied: false,
    matchedRequest: false,
    cut() {
      check(record.terminalHeld, "lab-proxy-fault-cut-before-terminal");
      check(
        reply.socket && !reply.socket.destroyed && !reply.destroyed && !reply.writableEnded,
        "lab-proxy-fault-socket-closed",
      );
      record.cutApplied = true;
      reply.destroy();
    },
  };
  const marker = markerScanner([faultPath.witness]);
  incoming.on("data", (chunk) => marker.accept(chunk));
  incoming.once("end", () => {
    record.matchedRequest = marker.found[0];
  });
  reply.once("close", () => controller.abort());
  faultPath.attempts.push(record);
  return record;
}

function faultGate() {
  let active;
  return {
    arm(queue, witness) {
      check(queue.length > 0 && queue.every(isTransportFault), "lab-proxy-unknown-fault");
      check(typeof witness === "string" && witness.length > 0, "lab-proxy-fault-missing-witness");
      check(!active, "lab-proxy-fault-already-armed");
      const capture = { queue: [...queue], witness, attempts: [] };
      active = capture;
      return {
        attempts: capture.attempts,
        finish() {
          check(active === capture && capture.queue.length === 0, "lab-proxy-fault-not-consumed");
          check(
            capture.attempts.every((item) => item.matchedRequest),
            "lab-proxy-fault-wrong-request",
          );
          active = undefined;
        },
      };
    },
    observe(incoming, reply) {
      return active && attemptFor(active, incoming, reply);
    },
    clear() {
      active = undefined;
    },
  };
}

function serve(origin, incoming, reply, observation, faults) {
  if (!incoming.url?.startsWith("/") || incoming.url.startsWith("//")) {
    reply.writeHead(400).end();
    return;
  }
  const chat =
    incoming.method === "POST" && incoming.url.split("?", 1)[0].endsWith("/chat/completions");
  if (observation && incoming.method === "POST") observeRequest(incoming, observation, chat);
  const attempt = chat ? faults.observe(incoming, reply) : undefined;
  if (refusesBeforeForwarding(attempt?.kind)) refuseRequest(incoming, reply, attempt);
  else forward(origin, incoming, reply, attempt);
}

// The installed gateway owns its disposable configuration. Environment overrides route the
// selected deployment through this listener and pass the configured per-model keys in memory.
export async function observedModel(configPath, root, credentialEnv = {}) {
  const loaded = loadLabProfile(configPath, credentialEnv);
  const { original, source, profile } = loaded;
  const { origin, modelId, token } = observedOrigin(profile);
  let credentialScope = { known: loaded.known, credentials: loaded.credentials };
  const privateProfile = disposableProfile(root, profile, credentialScope.known);
  let observation;
  const faults = faultGate();
  const server = createServer((incoming, reply) =>
    serve(origin, incoming, reply, observation, faults),
  );
  try {
    await once(server.listen(0, "127.0.0.1"), "listening");
  } catch {
    rmSync(privateProfile.directory, { recursive: true, force: true });
    throw new Error("lab-proxy-listener-failed");
  }
  const address = new URL(origin);
  address.port = String(server.address().port);
  const route = { modelId, url: address.href };
  return {
    configPath: privateProfile.configPath,
    childEnvironment() {
      check(credentialScope, "lab-proxy-stopped");
      const { known, credentials } = credentialScope;
      check(readProfile(original, known).source === source, "lab-proxy-profile-changed");
      assertLaunchProfile(privateProfile.configPath, profile.providers, known, route);
      return { ...credentials, [`KEIKO_MODEL_${token}_BASE_URL`]: route.url };
    },
    arm(markers) {
      const capture = { markers, finished: [] };
      observation = capture;
      return capture.finished;
    },
    faultNextChat: faults.arm,
    async stop() {
      credentialScope = undefined;
      observation = undefined;
      faults.clear();
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      try {
        await closed;
      } finally {
        rmSync(privateProfile.directory, { recursive: true, force: true });
      }
    },
  };
}

function isTransportFault(value) {
  return refusesBeforeForwarding(value) || value === "reset-after-content";
}
