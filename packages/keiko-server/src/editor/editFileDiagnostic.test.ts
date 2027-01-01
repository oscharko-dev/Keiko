import { describe, expect, it } from "vitest";
import { serverDiagnosticFromError, type ServerDiagnosticRecord } from "../diagnostics-log.js";

const privateText = "unpublished-folder-name";
const denied = Object.assign(new Error(privateText), {
  code: "EACCES",
  syscall: "open",
  path: privateText,
  dest: privateText,
});

function diagnostic(
  error: unknown,
  operation = "editor.agent.applyChangeset",
): ServerDiagnosticRecord {
  return serverDiagnosticFromError({
    correlationId: "edit-action",
    operation,
    source: "editor.agent.commitChangeset",
    error,
    redact: () => privateText,
  });
}

describe("workspace edit diagnostics", () => {
  it.each([
    ["editor.agent.applyChangeset", "rename", "EBUSY"],
    ["editor.agent.applyPatch", "open", "EACCES"],
    ["coding-runtime.editor-changeset", "write", "ENOSPC"],
    ["editor.agent.applyChangeset", "mkdir", "EROFS"],
    ["editor.agent.applyChangeset", "rmdir", "ENOTEMPTY"],
    ["editor.agent.applyChangeset", "unlink", "EPERM"],
  ])("keeps the closed %s %s failure %s through patch wrappers", (operation, syscall, code) => {
    const cause = Object.assign(new Error(privateText), { path: denied.path, code, syscall });
    const error = new Error(privateText, { cause: new Error(privateText, { cause }) });
    const result = diagnostic(error, operation);
    expect(result).toMatchObject({ operation, code: `${syscall}.${code}` });
    expect(JSON.stringify(result)).not.toContain(privateText);
  });

  it("uses only the recognized parts from one link in the chain", () => {
    expect(diagnostic({ syscall: "write", cause: denied })).toMatchObject({ code: "open.EACCES" });
    expect(diagnostic({ syscall: privateText, code: "ENOSPC" })).toMatchObject({ code: "ENOSPC" });
    expect(diagnostic({ syscall: "open", code: privateText })).not.toHaveProperty("code");
    expect(diagnostic({ code: privateText, cause: denied })).toMatchObject({ code: "open.EACCES" });
  });

  it("preserves the timeout and unavailable classifications", () => {
    for (const code of ["ETIMEDOUT", "EPIPE", "ENOTFOUND", "UND_ERR_CLOSED", "EAI_AGAIN"]) {
      expect(diagnostic({ syscall: "open", code })).toMatchObject({ code });
    }
  });

  it("terminates on hostile getters and cyclic causes and leaves unrelated operations alone", () => {
    const error = Object.defineProperty(new Error(privateText), "syscall", {
      get(): never {
        throw new Error(privateText);
      },
    });
    Object.assign(error, { cause: error });
    expect(diagnostic(error)).not.toHaveProperty("code");
    expect(diagnostic(denied, "other.operation")).toMatchObject({ code: "EACCES" });
  });
});
