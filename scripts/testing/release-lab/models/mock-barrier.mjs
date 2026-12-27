import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { connect } from "node:net";
import { isAbsolute, join, resolve } from "node:path";
import { URL } from "node:url";
import { startModel } from "../desktop/installed-desktop.mjs";
import { check, withCaseCleanup } from "../desktop/proof.mjs";
import { readJson } from "../qualification/installed.mjs";

function forward(incoming, outgoing, port) {
  const upstream = request(
    {
      hostname: "127.0.0.1",
      port,
      path: incoming.url,
      method: incoming.method,
      headers: { ...incoming.headers, host: "127.0.0.1:" + String(port) },
    },
    (response) => {
      outgoing.writeHead(response.statusCode, response.headers);
      response.pipe(outgoing);
    },
  );
  upstream.on("error", () => outgoing.destroy());
  incoming.on("error", () => upstream.destroy());
  outgoing.on("close", () => upstream.destroy());
  incoming.pipe(upstream);
}

function holdOne(port, intercept) {
  const state = { held: false, arrived: false, count: 0 };
  const release = Promise.withResolvers();
  const server = createServer((incoming, outgoing) => {
    const chat = incoming.method === "POST" && incoming.url === "/v1/chat/completions";
    if (chat) state.count++;
    const send = () => forward(incoming, outgoing, port);
    if (chat && intercept?.(incoming, outgoing)) return;
    if (!chat || !state.held) return send();
    state.arrived = true;
    void release.promise.then(send);
  });
  return { state, server, release: () => release.resolve() };
}

// Only the dedicated, freshly generated E2E mock configuration enters this helper. The upstream
// address is fixed to loopback and cannot be selected by the request or a user's model profile.
export async function mockBarrier(root, intercept, { outputTokens } = {}) {
  const model = await startModel(join(root, "mock"));
  try {
    const config = readJson(model.configPath);
    check(config.providers.length === 1, "mock-profile");
    const [provider] = config.providers;
    if (outputTokens !== undefined) {
      const capability = config.capabilities.find(
        ({ id, kind }) => provider.modelId === id && kind === "chat",
      );
      check(
        capability &&
          Number.isSafeInteger(outputTokens) &&
          outputTokens > 0 &&
          outputTokens <= capability.maxOutputTokens,
        "mock-output-capability",
      );
      capability.maxOutputTokens = outputTokens;
    }
    const upstream = new URL(provider.baseUrl);
    check(upstream.hostname === "127.0.0.1" && upstream.port, "mock-host");
    const barrier = holdOne(Number(upstream.port), intercept);
    const { server } = barrier;
    try {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      provider.baseUrl = "http://127.0.0.1:" + String(server.address().port) + "/v1";
      const configPath = join(root, "barrier.json");
      writeFileSync(configPath, JSON.stringify(config), { flag: "wx", mode: 0o600 });
      return {
        ...barrier,
        configPath,
        modelId: provider.modelId,
        stop: async () => {
          barrier.release();
          server.close();
          server.closeAllConnections();
          await model.stop();
        },
      };
    } catch (error) {
      server.close();
      throw error;
    }
  } catch (error) {
    return withCaseCleanup(Promise.reject(error), () => model.stop());
  }
}

export function sendFixtureChatAnswer(response, body, text) {
  const envelope = { id: "release-lab-fixture", model: body.model, created: 0 };
  const usage = { prompt_tokens: 80, completion_tokens: 20, total_tokens: 100 };
  const message = { role: "assistant", content: text };
  if (body.stream === true) {
    response.writeHead(200, { "content-type": "text/event-stream" });
    const reply = {
      ...envelope,
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: message, finish_reason: "stop" }],
      usage,
    };
    response.end("data: " + JSON.stringify(reply) + "\n\ndata: [DONE]\n\n");
  } else {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        ...envelope,
        object: "chat.completion",
        choices: [{ index: 0, message, finish_reason: "stop" }],
        usage,
      }),
    );
  }
}

function fixtureOpenSsl(env) {
  if (process.platform !== "win32") return "openssl";
  const found = spawnSync("git", ["--exec-path"], {
    env,
    encoding: "utf8",
    timeout: 5000,
    maxBuffer: 4096,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const gitExec = found.status === 0 ? found.stdout.trim() : "";
  if (!isAbsolute(gitExec)) return "openssl";
  const bundled = resolve(gitExec, "../../../usr/bin/openssl.exe");
  return existsSync(bundled) ? bundled : "openssl";
}

export function loopbackTlsIdentity() {
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot };
  const generated = spawnSync(
    fixtureOpenSsl(env),
    [
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=127.0.0.1",
      "-addext",
      "subjectAltName=IP:127.0.0.1",
      "-keyout",
      "-",
      "-out",
      "-",
    ],
    {
      encoding: "utf8",
      timeout: 5000,
      maxBuffer: 16384,
      stdio: ["ignore", "pipe", "pipe"],
      env,
    },
  );
  check(generated.status === 0 && !generated.error, "setup-tls-fixture-openssl-unavailable");
  const key = generated.stdout.match(
    /-----BEGIN PRIVATE KEY-----[^-]+-----END PRIVATE KEY-----/u,
  )?.[0];
  const cert = generated.stdout.match(
    /-----BEGIN CERTIFICATE-----[^-]+-----END CERTIFICATE-----/u,
  )?.[0];
  check(key && cert, "setup-tls-fixture-identity");
  return { key, cert };
}

function watchSocket(sockets, socket) {
  sockets.add(socket);
  socket.once("close", () => sockets.delete(socket));
}

function inspectConnectHeaders(request, fixtureToken, state) {
  const found = Object.entries(request.headers).some(
    ([name, value]) =>
      ["authorization", "proxy-authorization", "api-key", "x-api-key", "cookie"].includes(name) ||
      String(value).includes(fixtureToken),
  );
  if (found) state.credentialForwards++;
  return found;
}

function bridgeFixtureTunnel(client, head, { destination, state, localPorts, sockets }) {
  let proxyPeer;
  const upstream = connect({ host: "127.0.0.1", port: Number(destination.port) }, () => {
    state.connected++;
    proxyPeer = upstream.localPort;
    localPorts.add(proxyPeer);
    client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length > 0) upstream.write(head);
    client.pipe(upstream);
    upstream.pipe(client);
  });
  watchSocket(sockets, upstream);
  upstream.on("error", () => client.destroy());
  client.once("close", () => upstream.destroy());
  upstream.once("close", (failed) => {
    localPorts.delete(proxyPeer);
    if (failed) client.destroy();
  });
}

export async function loopbackConnectFixture(target, fixtureToken) {
  const destination = new URL(target);
  check(
    destination.origin === target &&
      destination.protocol === "https:" &&
      destination.hostname === "127.0.0.1" &&
      destination.port &&
      typeof fixtureToken === "string" &&
      fixtureToken.length > 0,
    "setup-tls-fixture-target",
  );
  const sockets = new Set();
  const localPorts = new Set();
  const state = { connected: 0, credentialForwards: 0 };
  const server = createServer((incoming, outgoing) => {
    inspectConnectHeaders(incoming, fixtureToken, state);
    incoming.resume();
    outgoing.writeHead(403, { connection: "close" }).end();
  });
  server.on("connection", (socket) => watchSocket(sockets, socket));
  server.on("connect", (incoming, client, head) => {
    client.on("error", () => client.destroy());
    const forwardedCredentials = inspectConnectHeaders(incoming, fixtureToken, state);
    if (incoming.url !== destination.host || forwardedCredentials) {
      client.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }
    bridgeFixtureTunnel(client, head, { destination, state, localPorts, sockets });
  });
  const listening = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await listening;
  return {
    port: server.address().port,
    localPorts,
    state,
    async stop() {
      const closed = once(server, "close");
      server.close();
      for (const socket of sockets) socket.destroy();
      await closed;
    },
  };
}
