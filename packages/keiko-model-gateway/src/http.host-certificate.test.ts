import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  TEST_CA_CERT,
  TEST_CA_LEAF_CERT,
  TEST_CA_LEAF_KEY,
  TEST_UNRELATED_CA_CERT,
} from "../../../tests/support/testCertificateAuthority.js";
import { unloggedGatewayFetch } from "./__fixtures__/unloggedGatewayFetch.js";
import { _resetRememberedCaBundleOriginsForTests, _resetWarnedCaBundlePaths } from "./http.js";

describe("a company certificate added for one gateway address", () => {
  let server: Server;
  let directory: string;
  let url: string;
  let authority: string;

  beforeAll(async () => {
    directory = mkdtempSync(join(tmpdir(), "keiko-host-ca-"));
    writeFileSync(join(directory, "company.pem"), TEST_CA_CERT);
    writeFileSync(join(directory, "other.pem"), TEST_UNRELATED_CA_CERT);
    server = createServer({ cert: TEST_CA_LEAF_CERT, key: TEST_CA_LEAF_KEY }, (_req, res) => {
      res.end("answered");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    authority = `127.0.0.1:${String(port)}`;
    url = `https://${authority}/v1/models`;
  });

  beforeEach(() => {
    _resetRememberedCaBundleOriginsForTests();
    _resetWarnedCaBundlePaths();
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
    rmSync(directory, { recursive: true, force: true });
  });

  function fetchWith(entry?: { authority: string; file: string }): Promise<Response> {
    return unloggedGatewayFetch(url, {
      egress:
        entry === undefined
          ? {}
          : {
              hostCertificates: [
                { authority: entry.authority, caPath: join(directory, entry.file) },
              ],
            },
    });
  }

  it("is refused without it", async () => {
    await expect(fetchWith()).rejects.toMatchObject({ code: "TLS_CA_FAILURE" });
  });

  it("is reached once the certificate is added for exactly this host and port", async () => {
    const response = await fetchWith({ authority, file: "company.pem" });
    await expect(response.text()).resolves.toBe("answered");
  });

  it.each(["127.0.0.1:1", "localhost:443"])("is not trusted for %s", async (elsewhere) => {
    await expect(fetchWith({ authority: elsewhere, file: "company.pem" })).rejects.toMatchObject({
      code: "TLS_CA_FAILURE",
    });
  });

  it("is never used for the hop to a proxy", async () => {
    let tunnels = 0;
    const proxy = createServer({ cert: TEST_CA_LEAF_CERT, key: TEST_CA_LEAF_KEY });
    proxy.on("connect", (_req, socket) => {
      tunnels += 1;
      socket.destroy();
    });
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    const { port } = proxy.address() as AddressInfo;
    try {
      const request = unloggedGatewayFetch("https://gateway.example.test/v1/models", {
        egress: {
          httpsProxy: `https://127.0.0.1:${String(port)}`,
          hostCertificates: [
            { authority: "gateway.example.test:443", caPath: join(directory, "company.pem") },
          ],
        },
      });
      await expect(request).rejects.toThrow();
      expect(tunnels).toBe(0);
    } finally {
      await new Promise((resolve) => proxy.close(resolve));
    }
  });

  it("stays refused when the certificate belongs to another chain", async () => {
    await expect(fetchWith({ authority, file: "other.pem" })).rejects.toMatchObject({
      code: "TLS_CA_FAILURE",
    });
  });
});
