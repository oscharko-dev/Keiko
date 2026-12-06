import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ChatToolExchange } from "@oscharko-dev/keiko-contracts/bff-wire";
import { foldToolOperationName } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import { createToolRef } from "@oscharko-dev/keiko-tool-catalog";
import {
  CONNECTED_GIT_READ_TOOL_ALIAS,
  CONNECTED_GIT_READ_TOOL_ID,
  CONNECTED_GIT_TOOL_CONTRACT_VERSION,
  CONNECTED_GIT_WRITE_TOOL_ALIAS,
  CONNECTED_GIT_WRITE_TOOL_ID,
  connectedGitTool,
  connectedGitToolOutcomeView,
} from "./connected-git-tool-presentation";
import { receiptToolLabel } from "./turnEndText";

describe("connected Git tool identity", () => {
  // The UI cannot import the server, so it restates the identity; this pin reads the declaration.
  const source = (file: string): string =>
    readFileSync(join(import.meta.dirname, "../../../../../keiko-server/src", file), "utf8");
  const capture = (text: string, pattern: RegExp): string => {
    const value = pattern.exec(text)?.[1];
    if (value === undefined)
      throw new TypeError(`The server no longer declares ${String(pattern)}`);
    return value;
  };

  it.each([
    ["READ", CONNECTED_GIT_READ_TOOL_ALIAS, CONNECTED_GIT_READ_TOOL_ID, "chatGitRead.ts"],
    ["WRITE", CONNECTED_GIT_WRITE_TOOL_ALIAS, CONNECTED_GIT_WRITE_TOOL_ID, "chatGitWrite.ts"],
  ] as const)(
    "carries the %s alias, id and contract version the server declares",
    (kind, alias, id, file) => {
      const name = capture(
        source("connectedFolderToolName.ts"),
        new RegExp(`CONNECTED_FOLDER_GIT_${kind}_TOOL = "([^"]+)"`, "u"),
      );
      expect(alias).toBe(foldToolOperationName(name));
      const declared = source(`gitDelivery/${file}`);
      expect(id).toBe(capture(declared, /createToolRef\("([^"]+)", \d+\)/u));
      expect(String(CONNECTED_GIT_TOOL_CONTRACT_VERSION)).toBe(
        capture(declared, /createToolRef\("[^"]+", (\d+)\)/u),
      );
    },
  );
});

describe("what counts as a Git call", () => {
  const call = { id: "x", name: CONNECTED_GIT_WRITE_TOOL_ALIAS, arguments: {} };
  const result = (canonicalId: string, version: number): ChatToolExchange["result"] =>
    ({
      schemaVersion: 1,
      invocationId: "r",
      projectionDigest: null,
      effectStarted: false,
      metrics: { inputBytes: 1, outputBytes: 1, resultCount: 1, durationMs: 1 },
      toolRef: createToolRef(canonicalId, version),
      status: "completed",
      reason: "none",
      page: { truncated: false, reason: "none", cursor: null },
      data: { operation: "git.push", outcome: "completed", pathCount: 0 },
    }) as NonNullable<ChatToolExchange["result"]>;

  it("reads the alias alone while a call has no result", () => {
    expect(connectedGitTool({ call })).toBe("write");
    expect(connectedGitTool({ call: { ...call, name: CONNECTED_GIT_READ_TOOL_ALIAS } })).toBe(
      "read",
    );
    expect(connectedGitTool({ call: { ...call, name: "git_writes" } })).toBeUndefined();
  });

  it("refuses a result another tool or another contract version returned under the alias", () => {
    const foreign = { call, result: result("keiko.folder.files", 1) };
    const newer = { call, result: result(CONNECTED_GIT_WRITE_TOOL_ID, 2) };
    expect(connectedGitTool(foreign)).toBeUndefined();
    expect(connectedGitToolOutcomeView(foreign)).toBeUndefined();
    expect(connectedGitTool(newer)).toBeUndefined();
    const own = { call, result: result(CONNECTED_GIT_WRITE_TOOL_ID, 1) };
    expect(connectedGitToolOutcomeView(own)?.failure).toBeUndefined();
  });

  it("names an early-ended turn's Git receipt as a Git change, never a Jira action", () => {
    const label = receiptToolLabel(CONNECTED_GIT_WRITE_TOOL_ALIAS, (key) => key);
    expect(label).toBe("chat.git.write.tool");
  });
});
