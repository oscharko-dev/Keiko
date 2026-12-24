import { readFileSync, realpathSync, rmSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { ServerResponse, type IncomingMessage } from "node:http";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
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
import { handleGatewaySetup } from "./gateway-setup.js";
import { createServerLogger, setServerLogger } from "./observability/index.js";
import type { RouteContext, RouteResult } from "./routes.js";

function chatAnswer(stream: boolean): { type: string; body: string } {
  const message = { role: "assistant", content: "OK" };
  if (!stream) {
    const body = { choices: [{ index: 0, message, finish_reason: "stop" }] };
    return { type: "application/json", body: JSON.stringify(body) };
  }
  const chunk = { choices: [{ index: 0, delta: message, finish_reason: "stop" }] };
  return { type: "text/event-stream", body: `data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n` };
}

function gatewayServer(): Server {
  return createServer({ cert: TEST_CA_LEAF_CERT, key: TEST_CA_LEAF_KEY }, (req, res) => {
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
  });
}

function ctx(body: unknown): RouteContext {
  const req = Readable.from([Buffer.from(JSON.stringify(body), "utf8")]) as IncomingMessage;
  req.complete = true;
  const url = new URL("http://127.0.0.1/api/gateway/setup");
  return { req, res: new ServerResponse(req), params: {}, url, correlationId: undefined };
}

describe("adding a company certificate in model setup", () => {
  let server: Server;
  let directory: string;
  let deps: UiHandlerDeps;
  let baseUrl: string;
  let authority: string;

  beforeAll(async () => {
    directory = await mkdtemp(join(realpathSync(tmpdir()), "keiko-gw-cert-"));
    server = gatewayServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    authority = `127.0.0.1:${String((server.address() as AddressInfo).port)}`;
    baseUrl = `https://${authority}/v1`;
    deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: join(directory, "evidence"),
      env: {
        KEIKO_CONFIG_VAULT_KEY: Buffer.alloc(32, 7).toString("base64"),
        KEIKO_OS_KEYCHAIN: "off",
      },
      uiDbPath: join(directory, "keiko-ui.db"),
    });
  });

  afterAll(async () => {
    await deps.dispose?.();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    rmSync(directory, { recursive: true, force: true });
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
    const event = events.find((candidate) => candidate.op === "gateway.certificate.checked");
    const line = formatActivityLogProofLine(event ?? {});
    expect(expectActivityLogProof("gateway.certificate.checked.line", line)).toMatchObject({
      verdict: "fits",
      certificateCount: 1,
    });
    expect(line).not.toContain("Keiko Test");
    expect(line).not.toContain(authority);
  });

  it("says when the file belongs to another chain", async () => {
    expect((await check(TEST_UNRELATED_CA_CERT)).body).toMatchObject({ verdict: "does-not-fit" });
  });

  it("refuses a private key and a file that is no certificate", async () => {
    expect((await check(`${TEST_CA_CERT}\n${TEST_CA_LEAF_KEY}`)).status).toBe(400);
    expect((await check("not a certificate")).status).toBe(400);
  });

  it("connects with the confirmed certificate and keeps it for this address only", async () => {
    const checked = (await check(TEST_CA_CERT)).body as { certificateId: string };
    const result = await setup({ gatewayCertificate: checked.certificateId });

    expect(result.status).toBe(200);
    const stored = JSON.parse(readFileSync(deps.gatewayConfig?.storagePath ?? "", "utf8")) as {
      egress: { hostCertificates: { authority: string }[] };
    };
    expect(stored.egress.hostCertificates).toMatchObject([{ authority }]);
  });

  it("removes it again", async () => {
    const result = await setup({ gatewayCertificate: null });
    expect(result.body).toMatchObject({ error: { code: "GATEWAY_CERTIFICATE_UNTRUSTED" } });
  });
});
