import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  parseGatewayConfig,
  type OutboundHttpEgressConfig,
} from "@oscharko-dev/keiko-model-gateway";
import * as http from "@oscharko-dev/keiko-model-gateway/internal/http";
import { buildUiHandlerDeps, type UiHandlerDeps } from "./deps.js";
import * as authorization from "./mcp/mcpAuthorization.js";
import * as connections from "./mcp/mcpConfiguredConnections.js";
import * as mcp from "./mcp/mcpCredentialRelay.js";
import * as repository from "./repository-relay/repositoryCredentialRelay.js";
import { createInMemoryUiStore } from "./store/index.js";

type ReadEgress = () => OutboundHttpEgressConfig | undefined;
const ca = { caBundlePath: "company-root.pem" };
const proxy = { httpsProxy: "http://company-proxy.invalid:8443/" };
const provider = {
  modelId: "test-chat",
  baseUrl: "https://models.example.invalid/v1",
  apiKey: "test-key",
  timeoutMs: 1000,
  maxRetries: 0,
  retryBaseDelayMs: 1,
};

function readers(): Record<string, () => ReadEgress | undefined> {
  const authorize = vi.spyOn(authorization, "createMcpAuthorization");
  const connect = vi.spyOn(connections, "createConfiguredMcpConnections");
  const mcpRelay = vi.spyOn(mcp, "egressMcpRelayUpstream");
  const repositoryRelay = vi.spyOn(repository, "egressRepositoryRelayUpstream");
  return {
    "MCP sign-in": () => authorize.mock.lastCall?.[0].egress,
    "configured MCP transport": () => connect.mock.lastCall?.[0].egress,
    "MCP relay": () => mcpRelay.mock.lastCall?.[0],
    "repository relay": () => repositoryRelay.mock.lastCall?.[0],
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

interface EgressFixture {
  readonly ports: ReturnType<typeof readers>;
  readonly gateway: UiHandlerDeps["gatewayConfig"];
  readonly mcpRelay: UiHandlerDeps["mcpRelay"];
  readonly repositoryRelay: UiHandlerDeps["repositoryRelay"];
  close(): Promise<void>;
}

function fixture(
  file: OutboundHttpEgressConfig | undefined,
  env: NodeJS.ProcessEnv = {},
): EgressFixture {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "keiko-live-egress-"));
  const configPath = join(root, "keiko.config.json");
  if (file !== undefined) writeFileSync(configPath, JSON.stringify({ egress: file }));
  const ports = readers();
  const deps = buildUiHandlerDeps({
    configPath,
    evidenceDir: join(root, "evidence"),
    env: { ...env, KEIKO_STATE_DIR: root, KEIKO_OS_KEYCHAIN: "off" },
    store: createInMemoryUiStore(),
  });
  return {
    ports,
    gateway: deps.gatewayConfig,
    mcpRelay: deps.mcpRelay,
    repositoryRelay: deps.repositoryRelay,
    async close(): Promise<void> {
      await deps.dispose?.();
      rmSync(root, { force: true, recursive: true });
    },
  };
}

describe.each(["MCP sign-in", "configured MCP transport", "MCP relay", "repository relay"])(
  "%s egress",
  (owner) => {
    it.each([
      ["CA bundle", ca],
      ["HTTPS proxy", proxy],
    ] as const)("reads a file-only %s even without a model", async (_label, egress) => {
      const app = fixture(egress);
      try {
        expect(app.gateway?.current()).toBeUndefined();
        expect(app.ports[owner]?.()?.()).toEqual(egress);
      } finally {
        await app.close();
      }
    });

    it("reads each saved change and drops removed settings on the same connection owner", async () => {
      const app = fixture(ca);
      try {
        const read = app.ports[owner]?.();
        expect(read).toBeTypeOf("function");
        app.gateway?.set(parseGatewayConfig({ providers: [provider], egress: proxy }), true);
        expect(read?.()).toEqual(proxy);
        app.gateway?.set(parseGatewayConfig({ providers: [provider], egress: ca }), true);
        expect(read?.()).toEqual(ca);
        app.gateway?.set(parseGatewayConfig({ providers: [provider] }), true);
        expect(read?.()).toBeUndefined();
      } finally {
        await app.close();
      }
    });

    it("retains the configured model's CA without extending trust to a connector", async () => {
      const app = fixture(proxy);
      try {
        const gatewayCertificates = [
          { authority: "models.example.invalid:443", caPath: "model-only.pem" },
        ];
        const config = parseGatewayConfig({
          providers: [provider],
          egress: { ...ca, allowPrivateNetwork: true },
          gatewayCertificates,
        });
        app.gateway?.set(config, true);
        expect(config.providers[0]?.egress?.hostCertificates).toEqual(gatewayCertificates);
        expect(app.ports[owner]?.()?.()).toEqual(ca);
      } finally {
        await app.close();
      }
    });

    it("keeps the existing environment fallback with no file", async () => {
      const app = fixture(undefined, {
        KEIKO_CA_BUNDLE_PATH: ca.caBundlePath,
        KEIKO_HTTPS_PROXY: proxy.httpsProxy,
        KEIKO_NO_PROXY: "localhost,127.0.0.1",
      });
      try {
        expect(app.ports[owner]?.()?.()).toEqual({
          ...ca,
          ...proxy,
          noProxy: ["localhost", "127.0.0.1"],
        });
      } finally {
        await app.close();
      }
    });
  },
);

it("keeps other file fields when the environment overrides only the proxy", async () => {
  const app = fixture(
    { ...ca, httpsProxy: "http://file.invalid:8000/" },
    {
      KEIKO_HTTPS_PROXY: proxy.httpsProxy,
    },
  );
  try {
    for (const [owner, port] of Object.entries(app.ports)) {
      expect(port()?.(), owner).toEqual({ ...ca, ...proxy });
    }
  } finally {
    await app.close();
  }
});

it("forgets an egress-only file when the gateway is cleared", async () => {
  const app = fixture(ca);
  try {
    app.gateway?.set(undefined, false);
    for (const [owner, port] of Object.entries(app.ports)) {
      expect(port()?.(), owner).toBeUndefined();
    }
  } finally {
    await app.close();
  }
});

it("keeps environment-only resolution at the assembly's documented fallback owners", () => {
  const source = ts.createSourceFile(
    "deps.ts",
    readFileSync(new URL("./deps.ts", import.meta.url), "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
  const owners: string[] = [];
  function visit(node: ts.Node): void {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "resolveOutboundHttpEgressConfig"
    ) {
      const owner = ts.findAncestor(node, ts.isFunctionDeclaration);
      owners.push(owner?.name?.text ?? "unowned");
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  expect(owners.sort()).toEqual(["buildRedactor", "liveEgressReader", "resolveConfiguredEgress"]);
});

it("keeps a file CA alongside a provider and a proxy from the environment", async () => {
  const app = fixture(ca, {
    KEIKO_MODEL_EXAMPLE_CHAT_MODEL_BASE_URL: provider.baseUrl,
    KEIKO_MODEL_EXAMPLE_CHAT_MODEL_API_KEY: provider.apiKey,
    KEIKO_HTTPS_PROXY: proxy.httpsProxy,
  });
  try {
    expect(app.gateway?.current()?.providers).toHaveLength(1);
    for (const [owner, port] of Object.entries(app.ports)) {
      expect.soft(port()?.(), owner).toEqual({ ...ca, ...proxy });
    }
  } finally {
    await app.close();
  }
});

it("forwards the live CA and proxy as far as the two HTTP relay requests", async () => {
  const app = fixture(ca);
  const fetch = vi.spyOn(http, "gatewayFetch").mockResolvedValue(new Response(null));
  try {
    const request = {
      method: "GET",
      headers: {},
      signal: new AbortController().signal,
      correlationId: "company-egress-fixture",
    } as const;
    await app.mcpRelay?.upstream("https://mcp.example.invalid/tools", request);
    expect(fetch.mock.lastCall?.[1].egress).toMatchObject({
      ...ca,
      denyLoopback: true,
      pinProxiedConnectTarget: true,
    });
    app.gateway?.set(
      parseGatewayConfig({ providers: [provider], egress: { ...ca, ...proxy } }),
      true,
    );
    await app.repositoryRelay?.upstream("https://repository.example.invalid/a.pom", {
      ...request,
      deniedLoopbackPorts: [1983],
      allowLoopback: false,
      allowPrivateNetwork: false,
    });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.lastCall?.[1].egress).toMatchObject({
      ...ca,
      ...proxy,
      denyLoopback: true,
      allowPrivateNetwork: false,
      deniedLoopbackPorts: [1983],
      pinProxiedConnectTarget: true,
    });
  } finally {
    await app.close();
  }
});
