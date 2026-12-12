// #4673: the CLI trusts the operator capability file only as an owner-private, single-link,
// bounded regular file in its one schema; an absent file is the ordinary "none published".
import { execFileSync } from "node:child_process";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  OPERATOR_CAPABILITY_FILE_MAX_BYTES,
  operatorCapabilityFileName,
} from "@oscharko-dev/keiko-contracts/runtime/coding-app-session";
import {
  OperatorCapabilityCustodyError,
  readOperatorCapability,
} from "./operator-capability-file.js";

const PORT = 41_777;
const TOKEN = "B".repeat(43);
const roots: string[] = [];
const posix = process.platform !== "win32";

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function stateDir(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-cli-capability-")));
  roots.push(root);
  return root;
}

function capabilityPath(root: string): string {
  return join(root, operatorCapabilityFileName(PORT));
}

function write(root: string, body: string, mode = 0o600): void {
  writeFileSync(capabilityPath(root), body, { mode });
}

function refusal(root: string): string | undefined {
  try {
    readOperatorCapability(root, PORT);
    return undefined;
  } catch (error) {
    expect(error).toBeInstanceOf(OperatorCapabilityCustodyError);
    return (error as OperatorCapabilityCustodyError).reason;
  }
}

describe("readOperatorCapability (#4673)", () => {
  it("returns the published token and nothing for an absent file", () => {
    const root = stateDir();
    expect(readOperatorCapability(root, PORT)).toBeUndefined();
    write(root, JSON.stringify({ schemaVersion: 1, token: TOKEN }));
    expect(readOperatorCapability(root, PORT)).toBe(TOKEN);
  });

  it("refuses an unsupported schema version and a malformed document", () => {
    const root = stateDir();
    write(root, JSON.stringify({ schemaVersion: 2, token: TOKEN }));
    expect(refusal(root)).toBe("unsupported-version");
    write(root, JSON.stringify({ token: TOKEN }));
    expect(refusal(root)).toBe("unsupported-version");
    write(root, JSON.stringify({ schemaVersion: 1, token: "short" }));
    expect(refusal(root)).toBe("malformed");
    write(root, "{not json");
    expect(refusal(root)).toBe("malformed");
  });

  it("refuses an oversized file before reading it", () => {
    const root = stateDir();
    write(root, " ".repeat(OPERATOR_CAPABILITY_FILE_MAX_BYTES + 1));
    expect(refusal(root)).toBe("too-large");
  });

  it("refuses a directory, a hard link and a symbolic link", () => {
    const directory = stateDir();
    mkdirSync(capabilityPath(directory));
    expect(refusal(directory)).toBe("not-regular");

    const hardLinked = stateDir();
    const source = join(hardLinked, "elsewhere.json");
    writeFileSync(source, JSON.stringify({ schemaVersion: 1, token: TOKEN }), { mode: 0o600 });
    linkSync(source, capabilityPath(hardLinked));
    expect(refusal(hardLinked)).toBe("not-regular");

    const symlinked = stateDir();
    const target = join(symlinked, "target.json");
    writeFileSync(target, JSON.stringify({ schemaVersion: 1, token: TOKEN }), { mode: 0o600 });
    symlinkSync(target, capabilityPath(symlinked));
    expect(refusal(symlinked)).toBe("link");
  });

  it.runIf(posix)("refuses a file other accounts can read and a FIFO without blocking", () => {
    const shared = stateDir();
    write(shared, JSON.stringify({ schemaVersion: 1, token: TOKEN }), 0o644);
    expect(refusal(shared)).toBe("not-owner-private");

    const fifo = stateDir();
    execFileSync("mkfifo", ["-m", "600", capabilityPath(fifo)]);
    expect(refusal(fifo)).toBe("not-regular");
  });
});
