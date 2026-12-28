import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Script } from "node:vm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  openCodeNativeResultFilterSource,
  parseOpenCodeNativeResultPaths,
} from "./opencodeNativeExcludedResults.js";
import { openCodeNativeReadRefused } from "./opencodeNativePolicy.js";

/**
 * The plugin's own filter against the server's own read rule: what a search, a file listing or a
 * directory read returns reaches the model only without the files a `read` would refuse.
 */

interface ResultEvent {
  readonly tool: string;
  readonly sessionID: string;
  readonly status: "completed";
  readonly input: Record<string, unknown>;
  result: {
    output?: unknown;
    content?: string;
    metadata?: Record<string, unknown>;
  };
}

let workspace = "";

beforeAll(() => {
  workspace = realpathSync(mkdtempSync(join(tmpdir(), "keiko-native-results-")));
  mkdirSync(join(workspace, "src"));
  writeFileSync(join(workspace, "src", "app.ts"), "export const name = 1;\n");
  writeFileSync(join(workspace, ".env"), "NAME=MARKER\n");
});
afterAll(() => {
  rmSync(workspace, { recursive: true, force: true });
});

type Filter = (context: unknown, event: ResultEvent) => Promise<void>;

function filter(facade: "policy" | "unavailable"): Filter {
  const facadeFetch = (_url: string, init: { body: string }): Promise<Response> => {
    if (facade === "unavailable") return Promise.resolve(new Response("", { status: 503 }));
    const asked = parseOpenCodeNativeResultPaths(JSON.parse(init.body));
    if (asked === undefined) return Promise.resolve(new Response("", { status: 400 }));
    const excluded = asked.paths.flatMap((path, index) =>
      openCodeNativeReadRefused(
        { mode: "autonomous-delivery", workspaceRoot: workspace, nowMs: 0 },
        path,
        asked.sessionID,
      )
        ? [index]
        : [],
    );
    return Promise.resolve(new Response(JSON.stringify({ excluded }), { status: 200 }));
  };
  const value: unknown = new Script(
    openCodeNativeResultFilterSource().join("\n") + "\nfilterResult;",
  ).runInNewContext({
    facadeFetch,
    resolvePath: resolve,
    endpoint: "http://127.0.0.1:9/facade",
    capability: "capability",
    runId: "run-results",
    WAIT_MS: 1_000,
    AbortSignal,
    TextEncoder,
    Math,
    JSON,
    Set,
    Array,
    String,
  });
  return value as Filter;
}

async function filtered(
  tool: string,
  result: ResultEvent["result"],
  input: Record<string, unknown> = {},
  facade: "policy" | "unavailable" = "policy",
): Promise<ResultEvent["result"]> {
  const event: ResultEvent = {
    tool,
    sessionID: "ses_results",
    status: "completed",
    input,
    result,
  };
  await filter(facade)({ location: { directory: workspace } }, event);
  return event.result;
}

const match = (path: string, text: string): Record<string, unknown> => ({
  entry: { path, type: "file" },
  line: 1,
  text,
});

describe("what a tool returns on its own", () => {
  it("drops the matches of an excluded file from a search, in the text and the data", async () => {
    const result = await filtered("grep", {
      output: [match(".env", "NAME=MARKER"), match("src/app.ts", "export const name = 1;")],
      content: "Found 2 matches\n.env:\n  Line 1: NAME=MARKER",
      metadata: { matches: 2 },
    });
    expect(result.content).toContain("Found 1 matches");
    expect(result.content).toContain("export const name = 1;");
    expect(JSON.stringify(result)).not.toContain("MARKER");
  });

  it("keeps the truncation notice when every search match in the page is excluded", async () => {
    const result = await filtered("grep", {
      output: [match(".env", "NAME=MARKER")],
      content: "Found 1 match",
      metadata: { truncated: true },
    });
    expect(result.output).toEqual([]);
    expect(result.content).toContain("No matches found");
    expect(result.content).toContain("Results are truncated: showing first 0 results");
  });

  it("drops an excluded name from a file listing and keeps the truncation notice", async () => {
    const result = await filtered("glob", {
      output: [{ path: ".env" }, { path: "src/app.ts" }],
      content: "…",
      metadata: { truncated: true },
    });
    expect(result.content).toContain(join(workspace, "src", "app.ts"));
    expect(result.content).toContain("truncated");
    expect(JSON.stringify(result)).not.toContain(".env");
  });

  it("drops an excluded name from a directory read", async () => {
    const result = await filtered(
      "read",
      { output: { type: "directory", entries: [".env", "src/"] }, content: "…" },
      { path: "." },
    );
    expect(result.content).toBe("Read directory, 1 entries\nsrc/");
  });

  it("keeps a rebuilt search text within the length the tool rendered", async () => {
    const line = "x".repeat(2_000);
    const many = Array.from({ length: 60 }, (_, index) =>
      match("src/app.ts", `${line}${String(index)}`),
    );
    const content = "y".repeat(20_000);
    const result = await filtered("grep", {
      output: [match(".env", "NAME=MARKER"), ...many],
      content,
    });
    expect(result.content?.length).toBeLessThan(content.length + 200);
    expect(result.content).toContain("Results are truncated: showing first ");
  });

  it("keeps the offset a shortened directory page continues at", async () => {
    const result = await filtered(
      "read",
      { output: { type: "directory", entries: [".env", "src/"], next: 3 }, content: "…" },
      { path: "." },
    );
    expect(result.content).toContain("Continue reading with offset: 3");
  });

  it("leaves a result alone that names no excluded file", async () => {
    const original = { output: [match("src/app.ts", "x")], content: "Found 1 matches\nupstream" };
    await expect(filtered("grep", original)).resolves.toBe(original);
  });

  it("leaves a file read to its permission question", async () => {
    const original = { output: { type: "text-page", content: "x" }, content: "x" };
    await expect(filtered("read", original)).resolves.toBe(original);
  });

  it.each(["grep", "glob"])("withholds a %s result it cannot check", async (tool) => {
    const result = await filtered(
      tool,
      { output: [match(".env", "NAME=MARKER")], content: "NAME=MARKER" },
      {},
      "unavailable",
    );
    expect(result.content).toContain("withheld");
    expect(JSON.stringify(result)).not.toContain("MARKER");
  });

  it("withholds a search result of a shape it does not know", async () => {
    const result = await filtered("grep", { output: "NAME=MARKER", content: "NAME=MARKER" });
    expect(JSON.stringify(result)).not.toContain("MARKER");
  });

  it.each([
    ["another action", { action: "native-policy" }],
    ["too many paths", { paths: Array.from({ length: 65 }, () => "a") }],
    ["an empty path", { paths: [""] }],
    ["a foreign session id", { sessionID: "x" }],
  ])("refuses a question with %s", (_label, change) => {
    const question = {
      action: "native-result-paths",
      runId: "r",
      sessionID: "ses_a",
      paths: ["a"],
    };
    expect(parseOpenCodeNativeResultPaths({ ...question, ...change })).toBeUndefined();
  });
});
