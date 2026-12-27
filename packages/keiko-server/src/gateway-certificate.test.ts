import { readFileSync, realpathSync, rmSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { ServerResponse, type IncomingMessage } from "node:http";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { beforeEach, describe, expect, it } from "vitest";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";
import { resetServerLogger } from "../../../tests/support/activity-log-test-support.js";
import {
  TEST_CA_CERT,
  TEST_CA_LEAF_CERT,
  TEST_CA_LEAF_KEY,
  TEST_UNRELATED_CA_CERT,
} from "../../../tests/support/testCertificateAuthority.js";
import { buildUiHandlerDeps, type UiHandlerDeps } from "./deps.js";
import { handleGatewayCertificate } from "./gateway-certificate-route.js";
import { discoverGatewayRerankers, handleGatewaySetup } from "./gateway-setup.js";
import { createServerLogger, setServerLogger } from "./observability/index.js";
import type { RouteContext, RouteResult } from "./routes.js";
import { resetServerShuttingDownForTests } from "./sse-write.js";

function chatAnswer(stream: boolean): { type: string; body: string } {
  const message = { role: "assistant", content: "OK" };
  if (!stream) {
    const body = { choices: [{ index: 0, message, finish_reason: "stop" }] };
    return { type: "application/json", body: JSON.stringify(body) };
  }
  const chunk = { choices: [{ index: 0, delta: message, finish_reason: "stop" }] };
  return { type: "text/event-stream", body: `data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n` };
}

function answerGateway(req: IncomingMessage, res: ServerResponse): void {
  let received = "";
  req.on("data", (part: Buffer) => (received += part.toString("utf8")));
  req.on("end", () => {
    if (req.url?.endsWith("/chat/completions") === true) {
      const answer = chatAnswer((JSON.parse(received) as { stream?: boolean }).stream === true);
      res.writeHead(200, { "content-type": answer.type }).end(answer.body);
      return;
    }
    if (req.url === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "company-chat" }] }));
      return;
    }
    res.writeHead(404).end();
  });
}

function gatewayServer(): Server {
  return createServer({ cert: TEST_CA_LEAF_CERT, key: TEST_CA_LEAF_KEY }, answerGateway);
}

function ctx(body: unknown): RouteContext {
  const req = Readable.from([Buffer.from(JSON.stringify(body), "utf8")]) as IncomingMessage;
  req.complete = true;
  const url = new URL("http://127.0.0.1/api/gateway/setup");
  return { req, res: new ServerResponse(req), params: {}, url, correlationId: undefined };
}

async function closeGatewayFixture(
  directory: string,
  server: Server | undefined,
  deps: UiHandlerDeps | undefined,
): Promise<void> {
  try {
    await deps?.dispose?.();
  } finally {
    resetServerShuttingDownForTests();
    try {
      if (server !== undefined) {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }
}

describe("adding a company certificate in model setup", () => {
  let deps: UiHandlerDeps;
  let baseUrl: string;
  let authority: string;

  beforeEach(async ({ onTestFinished }) => {
    const directory = await mkdtemp(join(realpathSync(tmpdir()), "keiko-gw-cert-"));
    const fixture: { server?: Server; deps?: UiHandlerDeps } = {};
    onTestFinished(() => closeGatewayFixture(directory, fixture.server, fixture.deps));
    const server = gatewayServer();
    fixture.server = server;
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    authority = `127.0.0.1:${String((server.address() as AddressInfo).port)}`;
    baseUrl = `https://${authority}/v1`;
    fixture.deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: join(directory, "evidence"),
      env: {
        KEIKO_CONFIG_VAULT_KEY: Buffer.alloc(32, 7).toString("base64"),
        KEIKO_OS_KEYCHAIN: "off",
      },
      uiDbPath: join(directory, "keiko-ui.db"),
    });
    deps = fixture.deps;
  });

  function check(certificate: string, address = baseUrl): Promise<RouteResult> {
    const content = Buffer.from(certificate).toString("base64");
    return handleGatewayCertificate(ctx({ baseUrl: address, certificate: content }), deps);
  }

  function setup(extra: Record<string, unknown> = {}): Promise<RouteResult> {
    const body = { baseUrl, apiKey: "example-secret-token", deploymentNames: ["company-chat"] };
    return handleGatewaySetup(ctx({ ...body, ...extra }), deps);
  }

  it("names the untrusted certificate with its own code", async () => {
    const result = await setup();
    expect(result.body).toMatchObject({ error: { code: "GATEWAY_CERTIFICATE_UNTRUSTED" } });
  });

  function running(): readonly string[] {
    const provider = deps.gatewayConfig?.current()?.providers[0];
    return (provider?.egress?.hostCertificates ?? []).map((entry) => entry.authority);
  }

  async function confirmed(): Promise<string> {
    return ((await check(TEST_CA_CERT)).body as { certificateId: string }).certificateId;
  }

  async function installTrustedCertificate(): Promise<void> {
    const result = await setup({ gatewayCertificate: await confirmed() });
    expect(result.status).toBe(200);
  }

  it("shows what would be trusted, and for which address, before anything is", async () => {
    const result = await check(TEST_CA_CERT);
    expect(result.body).toMatchObject({
      verdict: "fits",
      authority,
      certificates: [{ issuer: "O=Keiko Test, CN=Keiko Test Company CA" }],
    });
    expect((await setup()).status).toBe(502);
  });

  it("records the check without the certificate, its issuer or the address", async () => {
    const events: Record<string, unknown>[] = [];
    const sink = {
      write: (event: unknown): void => void events.push(event as Record<string, unknown>),
    };
    setServerLogger(createServerLogger({ sink, level: "info" }));
    try {
      await check(TEST_CA_CERT);
    } finally {
      resetServerLogger();
    }
    const checked = events.filter((candidate) => candidate.op === "gateway.certificate.checked");
    const line = formatActivityLogProofLine(checked.at(-1) ?? {});
    expect(expectActivityLogProof("gateway.certificate.checked.line", line)).toMatchObject({
      stage: "result",
      verdict: "fits",
      certificateCount: 1,
    });
    expect(JSON.stringify(checked)).not.toContain("Keiko Test");
    expect(JSON.stringify(checked)).not.toContain(authority);
  });

  it("says when the file belongs to another chain, and keeps no copy to confirm", async () => {
    const body = (await check(TEST_UNRELATED_CA_CERT)).body;
    expect(body).toMatchObject({ verdict: "does-not-fit" });
    expect(body).not.toHaveProperty("certificateId");
  });

  it("refuses a private key and a file that is no certificate", async () => {
    const withKey = await check(`${TEST_CA_CERT}\n${TEST_CA_LEAF_KEY}`);
    expect(withKey.body).toEqual({ verdict: "private-key" });
    expect((await check("not a certificate")).body).toEqual({ verdict: "not-a-certificate" });
  });

  it("refuses a certificate that was checked for another address", async () => {
    const id = await confirmed();
    const elsewhere = `https://localhost:${authority.split(":")[1] ?? ""}/v1`;
    const result = await setup({ baseUrl: elsewhere, gatewayCertificate: id });
    expect(result.status).toBe(400);
  });

  it("connects with the confirmed certificate and keeps it for model calls only", async () => {
    const result = await setup({ gatewayCertificate: await confirmed() });

    expect(result.status).toBe(200);
    const stored = JSON.parse(readFileSync(deps.gatewayConfig?.storagePath ?? "", "utf8")) as {
      gatewayCertificates: { authority: string }[];
    };
    expect(stored.gatewayCertificates).toMatchObject([{ authority }]);
    expect(running()).toEqual([authority]);
    // Every other outbound tool reads the general egress, which never carries an added certificate.
    expect(deps.gatewayConfig?.current()?.egress?.hostCertificates).toBeUndefined();
  });

  it("connects when the models are discovered, without typed deployment names", async () => {
    const result = await setup({ deploymentNames: [], gatewayCertificate: await confirmed() });
    expect(result.status).toBe(200);
    expect(running()).toEqual([authority]);
  });

  it("uses it when the gateway is asked for its rerankers", async () => {
    await installTrustedCertificate();
    const provider = deps.gatewayConfig?.current()?.providers[0];
    if (provider === undefined) throw new Error("no provider");
    const asked: (readonly string[])[] = [];
    const spied: UiHandlerDeps = {
      ...deps,
      gatewayModelDiscovery: (_url, _key, _header, egress) => {
        asked.push((egress?.hostCertificates ?? []).map((entry) => entry.authority));
        return Promise.resolve([]);
      },
    };
    await discoverGatewayRerankers(
      spied,
      provider,
      "test-correlation",
      new AbortController().signal,
    );
    expect(asked).toEqual([[authority]]);
  });

  it("uses it for the tool check of the model too", async () => {
    await installTrustedCertificate();
    const capability = deps.gatewayConfig?.current()?.capabilities?.[0];
    expect(capability?.toolCallingVerification?.status).toBe("unsupported");
  });

  it("adds it to a running configuration that already has a certificate block", async () => {
    await installTrustedCertificate();
    await installTrustedCertificate();
    expect(running()).toEqual([authority]);
  });

  it("is already trusted once added", async () => {
    await installTrustedCertificate();
    expect((await check(TEST_CA_CERT)).body).toMatchObject({ verdict: "fits" });
  });

  it("does not remove it for a save that fails", async () => {
    await installTrustedCertificate();
    expect((await setup({ gatewayCertificate: null })).status).toBe(502);
    expect(running()).toEqual([authority]);
  });

  it("removes it without having to reach the gateway", async () => {
    await installTrustedCertificate();
    const events: Record<string, unknown>[] = [];
    const sink = {
      write: (event: unknown): void => void events.push(event as Record<string, unknown>),
    };
    setServerLogger(createServerLogger({ sink, level: "info" }));
    let result: RouteResult;
    try {
      const removal = { preserveExisting: true, gatewayCertificate: null };
      result = await handleGatewaySetup(ctx(removal), deps);
    } finally {
      resetServerLogger();
    }
    const saved = events.find((line) => line.op === "gateway.certificate.checked");
    expect(formatActivityLogProofLine(saved ?? {})).toContain("removed");
    expect(result.status).toBe(200);
    expect(running()).toEqual([]);
    const stored = JSON.parse(readFileSync(deps.gatewayConfig?.storagePath ?? "", "utf8")) as {
      gatewayCertificates?: unknown[];
    };
    expect(stored.gatewayCertificates ?? []).toEqual([]);
  });
});
