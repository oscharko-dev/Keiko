import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runModelsCli } from "./models.js";
import type { CliIo } from "./runner.js";
import {
  serializeGatewayConfig,
  FIXTURE_API_KEY,
  PROVIDER_CREDENTIALS_KEY,
  REAL_TMPDIR,
  writeReferenceOnlyGatewayConfig,
} from "./test-support/gateway-config-fixture.js";

interface Captured {
  readonly io: CliIo;
  readonly out: () => string;
  readonly err: () => string;
}

function makeIo(): Captured {
  const outChunks: string[] = [];
  const errChunks: string[] = [];
  return {
    io: {
      out: (t: string): void => void outChunks.push(t),
      err: (t: string): void => void errChunks.push(t),
    },
    out: (): string => outChunks.join(""),
    err: (): string => errChunks.join(""),
  };
}

const API_KEY_PATTERN = /\b(?:sk-[A-Za-z0-9_-]{16,}|example-test-token-[A-Za-z0-9_-]{8,})/;

// Keeps the pre-refactor shape (no capability block, no maxRetries: 0) so tests that assert
// against the built-in capability registry rather than a per-provider capability keep passing.
function validConfig(): string {
  return JSON.stringify({
    providers: [
      {
        modelId: "example-chat-model",
        baseUrl: "https://host.example/v1",
        apiKey: FIXTURE_API_KEY,
        timeoutMs: 30000,
        maxRetries: 3,
        retryBaseDelayMs: 500,
      },
    ],
    circuitBreaker: { failureThreshold: 5, cooldownMs: 30000, halfOpenProbes: 2 },
  });
}

describe("runModelsCli list", () => {
  it("lists only the header when no built-in models are shipped", async () => {
    const c = makeIo();
    const code = await runModelsCli(["list"], c.io, {});
    expect(code).toBe(0);
    expect(c.out().trim()).toBe("ID\tKIND\tCOST\tLATENCY\tTOOLS\tSTRUCT\tUSE-CASES");
  });

  it("emits no credential-like value in the list output", async () => {
    const c = makeIo();
    await runModelsCli(["list"], c.io, {});
    for (const line of c.out().split("\n")) {
      expect(API_KEY_PATTERN.test(line)).toBe(false);
    }
  });

  it("includes a header with capability columns", async () => {
    const c = makeIo();
    await runModelsCli(["list"], c.io, {});
    expect(c.out()).toContain("ID");
    expect(c.out()).toContain("COST");
    expect(c.out()).toContain("TOOLS");
  });
});

describe("runModelsCli validate", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(REAL_TMPDIR, "keiko-cli-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("lists both configured models without printing the provider endpoint", async () => {
    const path = join(dir, "models.json");
    writeFileSync(
      path,
      serializeGatewayConfig({ modelIds: ["example-chat-model", "second-model"] }),
    );
    const c = makeIo();
    expect(await runModelsCli(["list"], c.io, { KEIKO_CONFIG_FILE: path })).toBe(0);
    expect(c.out()).toContain("example-chat-model");
    expect(c.out()).toContain("second-model");
    expect(c.out()).not.toContain("provider.example");
    expect(c.out()).not.toContain(FIXTURE_API_KEY);
  });

  it("honours explicit listing config and fails closed on invalid input", async () => {
    const path = join(dir, "bad.json");
    writeFileSync(path, "{}");
    const c = makeIo();
    expect(await runModelsCli(["list", "--config"], c.io, {})).toBe(2);
    expect(await runModelsCli(["list", "--config", path], c.io, {})).toBe(1);
    expect(c.err()).toContain("GATEWAY_CONFIG_INVALID");
    expect(c.out()).toBe("");
  });

  it("escapes untrusted capability labels on the terminal", async () => {
    const path = join(dir, "labels.json");
    const config = serializeGatewayConfig({ modelIds: ["synthetic"] }).replace(
      '"Test"',
      '"label\\u001b[2J", "Bearer synthetic-token-value"',
    );
    writeFileSync(path, config);
    const c = makeIo();
    expect(await runModelsCli(["list", "--config", path], c.io, {})).toBe(0);
    expect(c.out()).toContain("label");
    expect(c.out()).not.toContain("\u001b");
    expect(c.out()).not.toContain("synthetic-token-value");
  });

  it("reports a valid config and exits 0", async () => {
    const path = join(dir, "ok.json");
    writeFileSync(path, validConfig(), "utf8");
    const c = makeIo();
    const code = await runModelsCli(["validate", "--config", path], c.io, {});
    expect(code).toBe(0);
    expect(c.out()).toContain("valid");
    expect(c.out()).toContain("1");
  });

  it("validates a migrated reference-only config by resolving the local credential vault", async () => {
    const path = writeReferenceOnlyGatewayConfig(dir, {
      modelIds: ["example-chat-model"],
      baseUrl: "https://host.example/v1",
      apiKey: FIXTURE_API_KEY,
      filename: "vaulted.json",
    });
    const c = makeIo();
    const code = await runModelsCli(["validate", "--config", path], c.io, {
      KEIKO_PROVIDER_CREDENTIALS_KEY: PROVIDER_CREDENTIALS_KEY,
    });
    expect(code).toBe(0);
    expect(c.out()).toContain("valid");
    expect(c.out() + c.err()).not.toContain(FIXTURE_API_KEY);
  });

  it("reports an invalid config on stderr with the error code and exits 1", async () => {
    const path = join(dir, "bad.json");
    writeFileSync(path, JSON.stringify({ providers: [] }), "utf8");
    const c = makeIo();
    const code = await runModelsCli(["validate", "--config", path], c.io, {});
    expect(code).toBe(1);
    expect(c.err()).toContain("GATEWAY_CONFIG_INVALID");
  });

  it("accepts a config whose modelId is absent from the built-in capability registry", async () => {
    const path = join(dir, "unknown-model.json");
    const parsed = JSON.parse(validConfig()) as {
      providers: { modelId: string }[];
    };
    const provider = parsed.providers[0];
    if (provider === undefined) {
      throw new Error("test fixture must include one provider");
    }
    provider.modelId = "not-in-registry";
    writeFileSync(path, JSON.stringify(parsed), "utf8");
    const c = makeIo();
    const code = await runModelsCli(["validate", "--config", path], c.io, {});
    expect(code).toBe(0);
    expect(c.out()).toContain("valid");
  });

  it("accepts a config whose unregistered modelId declares local capability metadata", async () => {
    const path = join(dir, "custom-model.json");
    const parsed = JSON.parse(validConfig()) as {
      providers: Record<string, unknown>[];
    };
    const provider = parsed.providers[0];
    if (provider === undefined) {
      throw new Error("test fixture must include one provider");
    }
    provider.modelId = "example-private-chat";
    provider.capability = {
      kind: "chat",
      // KEIKO-0520: kind:"chat" requires contextWindow > 0.
      contextWindow: 4096,
      toolCalling: true,
      structuredOutput: true,
      costClass: "medium",
      latencyClass: "standard",
    };
    writeFileSync(path, JSON.stringify(parsed), "utf8");
    const c = makeIo();
    const code = await runModelsCli(["validate", "--config", path], c.io, {});
    expect(code).toBe(0);
    expect(c.out()).toContain("valid");
  });

  it("never prints a credential value when reporting a validation error", async () => {
    const path = join(dir, "leak.json");
    const apiKey = ["sk-", "leaky-1234567890abcdef"].join("");
    writeFileSync(
      path,
      JSON.stringify({
        providers: [
          {
            modelId: "example-chat-model",
            baseUrl: "https://h/v1",
            apiKey,
            timeoutMs: -1,
          },
        ],
        circuitBreaker: {},
      }),
      "utf8",
    );
    const c = makeIo();
    const code = await runModelsCli(["validate", "--config", path], c.io, {});
    expect(code).toBe(1);
    expect(c.out() + c.err()).not.toContain(apiKey);
  });

  it("exits 1 when no config source is available", async () => {
    const c = makeIo();
    const code = await runModelsCli(["validate"], c.io, {});
    expect(code).toBe(1);
    expect(c.err()).toContain("GATEWAY_CONFIG_INVALID");
  });

  it("reads the config path from KEIKO_CONFIG_FILE when no flag is given", async () => {
    const path = join(dir, "env.json");
    writeFileSync(path, validConfig(), "utf8");
    const c = makeIo();
    const code = await runModelsCli(["validate"], c.io, { KEIKO_CONFIG_FILE: path });
    expect(code).toBe(0);
    expect(c.out()).toContain("valid");
  });

  it("exits 2 for an unknown sub-command", async () => {
    const c = makeIo();
    const code = await runModelsCli(["frobnicate"], c.io, {});
    expect(code).toBe(2);
    expect(c.err().length).toBeGreaterThan(0);
  });

  it("exits 2 when no sub-command is given", async () => {
    const c = makeIo();
    const code = await runModelsCli([], c.io, {});
    expect(code).toBe(2);
    expect(c.err()).toContain("Usage");
  });

  it("exits 2 when --config is supplied without a value", async () => {
    const c = makeIo();
    const code = await runModelsCli(["validate", "--config"], c.io, {});
    expect(code).toBe(2);
  });
});
