import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runGenTestsCli } from "./gen-tests.js";
import type { CliIo } from "./runner.js";
import type { ModelPort } from "@oscharko-dev/keiko-harness";
import type { NormalizedResponse } from "@oscharko-dev/keiko-model-gateway";
import {
  FIXTURE_API_KEY,
  PROVIDER_CREDENTIALS_KEY,
  REAL_TMPDIR,
  serializeGatewayConfig,
  writeReferenceOnlyGatewayConfig as writeReferenceOnlyGatewayConfigFixture,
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

function modelReturning(content: string): ModelPort {
  const response: NormalizedResponse = {
    modelId: "m",
    content,
    finishReason: "stop",
    toolCalls: [],
    structuredOutput: null,
    usage: { requestId: "r", promptTokens: 1, completionTokens: 1, latencyMs: 1, costClass: "low" },
  };
  return { call: (): Promise<NormalizedResponse> => Promise.resolve(response) };
}

function gatewayConfig(modelIds: readonly string[]): string {
  return serializeGatewayConfig({ modelIds });
}

const VALID_DIFF =
  "--- /dev/null\n+++ b/tests/add.test.ts\n@@ -0,0 +1,2 @@\n" +
  "+import { add } from '../src/add';\n+test('adds', () => expect(add(1, 2)).toBe(3));\n";

const FENCED = ["```diff", VALID_DIFF.trimEnd(), "```"].join("\n");

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(REAL_TMPDIR, "keiko-gentests-cli-"));
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: "demo", devDependencies: { vitest: "^4" } }, null, 2),
    "utf8",
  );
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(
    join(dir, "src", "add.ts"),
    "export const add = (a: number, b: number) => a + b;\n",
    "utf8",
  );
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("runGenTestsCli — --help / -h (issue #640)", () => {
  it("exits 0 with usage on stdout for --help", async () => {
    const c = makeIo();
    const code = await runGenTestsCli(["--help"], c.io, {}, { model: modelReturning(FENCED) });
    expect(code).toBe(0);
    expect(c.out()).toContain("Usage:");
    expect(c.err()).toBe("");
  });

  it("exits 0 with usage on stdout for -h", async () => {
    const c = makeIo();
    const code = await runGenTestsCli(["-h"], c.io, {}, { model: modelReturning(FENCED) });
    expect(code).toBe(0);
    expect(c.out()).toContain("Usage:");
    expect(c.err()).toBe("");
  });
});

describe("runGenTestsCli (AC #1)", () => {
  it("exits 2 and prints usage when neither --file nor --dir is given", async () => {
    const c = makeIo();
    expect(await runGenTestsCli([], c.io, {}, { model: modelReturning(FENCED) })).toBe(2);
    expect(c.err()).toContain("Usage");
  });

  it("exits 2 when BOTH --file and --dir are given (mutual exclusion)", async () => {
    const c = makeIo();
    const code = await runGenTestsCli(
      ["--file", "src/add.ts", "--dir", "src", "--dir-root", dir],
      c.io,
      {},
      { model: modelReturning(FENCED) },
    );
    expect(code).toBe(2);
    expect(c.err()).toContain("Usage");
  });

  it("exits 2 when --file is supplied without a value", async () => {
    const c = makeIo();
    expect(await runGenTestsCli(["--file"], c.io, {}, { model: modelReturning(FENCED) })).toBe(2);
  });

  it("rejects a missing file before asking the model", async () => {
    const c = makeIo();
    let calls = 0;
    const model = modelReturning(FENCED);
    const code = await runGenTestsCli(
      ["--file", "src/missing.ts", "--dir-root", dir],
      c.io,
      {},
      {
        model: {
          call: (request, signal) => {
            calls += 1;
            return model.call(request, signal);
          },
        },
      },
    );
    expect(calls).toBe(0);
    expect(code).toBe(1);
    expect(c.out()).toContain("src/missing.ts");
  });

  it("dry-runs and prints the proposed diff and validation summary on stdout (exit 0)", async () => {
    const c = makeIo();
    const code = await runGenTestsCli(
      ["--file", "src/add.ts", "--dir-root", dir],
      c.io,
      {},
      { model: modelReturning(FENCED) },
    );
    expect(code).toBe(0);
    expect(c.out()).toContain("PATCH OK");
    expect(c.out()).toContain("proposed test patch");
    expect(c.out()).toContain("tests/add.test.ts");
  });

  it("emits the full report as JSON with --json (exit 0)", async () => {
    const c = makeIo();
    const code = await runGenTestsCli(
      ["--file", "src/add.ts", "--dir-root", dir, "--json"],
      c.io,
      {},
      { model: modelReturning(FENCED) },
    );
    expect(code).toBe(0);
    const parsed = JSON.parse(c.out()) as { status: string; proposedDiff: string };
    expect(parsed.status).toBe("dry-run");
    expect(parsed.proposedDiff).toContain("tests/add.test.ts");
  });

  it("exits 1 when the model produces only out-of-scope (source) patches", async () => {
    const sourceDiff = "--- /dev/null\n+++ b/src/extra.ts\n@@ -0,0 +1,1 @@\n+export const x = 1;\n";
    const c = makeIo();
    const code = await runGenTestsCli(
      ["--file", "src/add.ts", "--dir-root", dir, "--json"],
      c.io,
      {},
      { model: modelReturning(sourceDiff) },
    );
    expect(code).toBe(1);
    const parsed = JSON.parse(c.out()) as { status: string };
    expect(parsed.status).toBe("rejected");
  });

  it("drops empty entries from --changed (C2: trailing/consecutive commas)", async () => {
    writeFileSync(join(dir, "a.ts"), "export const a = 1;");
    writeFileSync(join(dir, "b.ts"), "export const b = 2;");
    const c = makeIo();
    const code = await runGenTestsCli(
      ["--file", "src/add.ts", "--dir-root", dir, "--changed", "a.ts,,b.ts,"],
      c.io,
      {},
      { model: modelReturning(FENCED) },
    );
    // Should succeed (treats --changed a.ts,b.ts as the target, not a usage error)
    expect(code).toBe(0);
  });

  it("treats --changed with only commas as absent, falling back to --file target (C2)", async () => {
    const c = makeIo();
    const code = await runGenTestsCli(
      ["--file", "src/add.ts", "--dir-root", dir, "--changed", ",,"],
      c.io,
      {},
      { model: modelReturning(FENCED) },
    );
    // Falls back to --file target, no usage error
    expect(code).toBe(0);
    expect(c.err()).toBe("");
  });

  it("exits 1 with a specific error message when no gateway config is found (C3)", async () => {
    const c = makeIo();
    // No deps.model injected — buildModel runs and throws ConfigInvalidError (a GatewayError)
    const code = await runGenTestsCli(["--file", "src/add.ts", "--dir-root", dir], c.io, {}, {});
    expect(code).toBe(1);
    expect(c.err()).toContain("model gateway configuration problem");
    expect(c.err()).toContain("--config PATH");
  });

  it("selects the cheapest configured capable model when --model is omitted", async () => {
    const configPath = join(dir, "gateway.json");
    writeFileSync(
      configPath,
      gatewayConfig(["example-chat-model", "example-chat-model-fast"]),
      "utf8",
    );
    let seenModelId: string | undefined;
    const model: ModelPort = {
      call: (request): Promise<NormalizedResponse> => {
        seenModelId = request.modelId;
        return Promise.resolve(modelReturning(FENCED).call(request, new AbortController().signal));
      },
    };
    const c = makeIo();
    const code = await runGenTestsCli(
      ["--file", "src/add.ts", "--dir-root", dir, "--config", configPath],
      c.io,
      {},
      { model },
    );
    expect(code).toBe(0);
    expect(seenModelId).toBe("example-chat-model-fast");
  });

  it("loads a reference-only config when selecting the injected model", async () => {
    const configPath = writeReferenceOnlyGatewayConfigFixture(dir, {
      modelIds: ["example-chat-model-fast"],
      filename: "gateway-reference-only.json",
    });
    let seenModelId: string | undefined;
    const model: ModelPort = {
      call: (request): Promise<NormalizedResponse> => {
        seenModelId = request.modelId;
        return Promise.resolve(modelReturning(FENCED).call(request, new AbortController().signal));
      },
    };
    const c = makeIo();
    const code = await runGenTestsCli(
      ["--file", "src/add.ts", "--dir-root", dir, "--config", configPath],
      c.io,
      { KEIKO_PROVIDER_CREDENTIALS_KEY: PROVIDER_CREDENTIALS_KEY },
      { model },
    );
    expect(code).toBe(0);
    expect(seenModelId).toBe("example-chat-model-fast");
    expect(c.out() + c.err()).not.toContain(FIXTURE_API_KEY);
    // KEIKO-0130 (PR-review follow-up): the vault-master-key travels through the CLI env
    // (KEIKO_PROVIDER_CREDENTIALS_KEY). It must NEVER surface in either stream — a leak
    // would be more serious than the plaintext-apiKey leak this test already guards.
    expect(c.out() + c.err()).not.toContain(PROVIDER_CREDENTIALS_KEY);
  });

  it("does not default to a configured chat model without structured output", async () => {
    const configPath = join(dir, "gateway.json");
    writeFileSync(configPath, gatewayConfig(["example-chat-model-unstructured"]), "utf8");
    let seenModelId: string | undefined;
    const model: ModelPort = {
      call: (request): Promise<NormalizedResponse> => {
        seenModelId = request.modelId;
        return Promise.resolve(modelReturning(FENCED).call(request, new AbortController().signal));
      },
    };
    const c = makeIo();
    const code = await runGenTestsCli(
      ["--file", "src/add.ts", "--dir-root", dir, "--config", configPath],
      c.io,
      {},
      { model },
    );
    expect(code).toBe(1);
    expect(seenModelId).toBeUndefined();
    expect(c.err()).toContain("workflow-capable chat model");
  });

  it("allows an explicit configured chat model even when it does not advertise structured output", async () => {
    const configPath = join(dir, "gateway.json");
    writeFileSync(configPath, gatewayConfig(["example-chat-model-unstructured"]), "utf8");
    let seenModelId: string | undefined;
    const model: ModelPort = {
      call: (request): Promise<NormalizedResponse> => {
        seenModelId = request.modelId;
        return Promise.resolve(modelReturning(FENCED).call(request, new AbortController().signal));
      },
    };
    const c = makeIo();
    const code = await runGenTestsCli(
      [
        "--file",
        "src/add.ts",
        "--dir-root",
        dir,
        "--config",
        configPath,
        "--model",
        "example-chat-model-unstructured",
      ],
      c.io,
      {},
      { model },
    );
    expect(code).toBe(0);
    expect(seenModelId).toBe("example-chat-model-unstructured");
  });
});
