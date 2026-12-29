import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  inspectWindowsOwnerPrivateFiles,
  windowsOwnerPrivateVerdict,
} from "@oscharko-dev/keiko-security/windows-owner-private";
import { expect, it, vi } from "vitest";
import { assertPrivateWindowsDatabase } from "./state.js";

vi.mock("@oscharko-dev/keiko-security/windows-owner-private", () => ({
  inspectWindowsOwnerPrivateFiles: vi.fn(),
  windowsOwnerPrivateVerdict: vi.fn(),
}));

const unavailable = { kind: "unavailable", cause: "missing" } as const;
const sid = "S-1-5-21-1-2-3-1000";
const principal = { userSid: sid, tokenOwnerSid: sid };

it("requires the Windows confidentiality policy for the durable Ask Human database", () => {
  const temp = mkdtempSync(join(tmpdir(), "ask-human-custody-"));
  try {
    writeFileSync(join(temp, "ask-human.sqlite"), "");
    vi.mocked(inspectWindowsOwnerPrivateFiles).mockReturnValue({ principal, files: [unavailable] });
    vi.mocked(windowsOwnerPrivateVerdict).mockImplementation(
      (_facts, _principal, _identity, policy) =>
        policy === "none" ? { kind: "refused", reason: "unavailable" } : { kind: "owner-private" },
    );
    expect(() => {
      assertPrivateWindowsDatabase(temp, () => undefined);
    }).toThrow("private access");
    expect(windowsOwnerPrivateVerdict).toHaveBeenLastCalledWith(
      unavailable,
      principal,
      expect.anything(),
      "none",
    );
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

it("allows a transient sidecar to disappear during the Windows custody check", () => {
  const temp = mkdtempSync(join(tmpdir(), "ask-human-custody-"));
  const journal = join(temp, "ask-human.sqlite-journal");
  try {
    writeFileSync(join(temp, "ask-human.sqlite"), "");
    writeFileSync(journal, "");
    vi.mocked(inspectWindowsOwnerPrivateFiles).mockImplementation(() => {
      unlinkSync(journal);
      return { principal, files: [{ kind: "unavailable" }, unavailable] };
    });
    vi.mocked(windowsOwnerPrivateVerdict).mockImplementation((facts) =>
      facts === unavailable
        ? { kind: "refused", reason: "unavailable" }
        : { kind: "owner-private" },
    );
    expect(() => {
      assertPrivateWindowsDatabase(temp, () => undefined);
    }).not.toThrow();
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
