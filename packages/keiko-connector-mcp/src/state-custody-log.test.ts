// The custody check of ADR-0182 D5, reused for the connector's state directory: a directory that
// Windows cannot inspect is accepted, but visibly. The Activity Log lives in that same directory,
// so the lines of the check are written once the directory has been accepted.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  activityLogLossCounters,
  resetActivityLogLossCountersForTests,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { secureWindowsVaultDirectory } from "@oscharko-dev/keiko-security";
import { recordStandalone } from "./activity.js";
import { assertPrivateDirectory, InputError } from "./config.js";
import { openConnectorState } from "./state.js";

vi.mock("./config.js", { spy: true });

let directory: string;

beforeEach(() => {
  resetActivityLogLossCountersForTests();
  directory = mkdtempSync(join(realpathSync(tmpdir()), "keiko-connector-custody-"));
  // The production Windows custody on a computer where the inspection cannot run.
  vi.mocked(assertPrivateDirectory).mockImplementationOnce((path, log) => {
    secureWindowsVaultDirectory(
      { directory: path, sink: log },
      {
        inspect: () => {
          throw new Error("windows-owner-private-unavailable");
        },
      },
    );
  });
});

afterEach(() => {
  vi.mocked(assertPrivateDirectory).mockReset();
  vi.unstubAllEnvs();
  resetActivityLogLossCountersForTests();
  rmSync(directory, { recursive: true, force: true });
});

function loggedLines(op: string): readonly Record<string, unknown>[] {
  const logs = join(directory, "logs");
  if (!existsSync(logs)) return [];
  return readdirSync(logs, { recursive: true, encoding: "utf8" })
    .filter((name) => name.endsWith(".jsonl"))
    .flatMap((name) => readFileSync(join(logs, name), "utf8").split("\n"))
    .filter((line) => line.includes(`"op":"${op}`))
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe.each(["serve", "check"] as const)("an uninspectable state directory on %s", (mode) => {
  it.each(["info", "warn"])("is recorded once at log level %s", (level) => {
    vi.stubEnv("KEIKO_LOG_LEVEL", level);
    openConnectorState(directory, "jira", mode).close();
    const lines = loggedLines("security.vault.custody");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ level: "warn", errorKind: "unavailable" });
    expect(JSON.stringify(lines[0])).toContain('"outcome":"unattested"');
    expect(JSON.stringify(lines[0])).not.toContain(directory);
    expect(activityLogLossCounters()["port-sink-failed"]).toBe(0);
  });

  it("is not a loss when the log level leaves warnings out", () => {
    vi.stubEnv("KEIKO_LOG_LEVEL", "error");
    openConnectorState(directory, "jira", mode).close();
    expect(loggedLines("security.vault.custody")).toEqual([]);
    expect(activityLogLossCounters()["port-sink-failed"]).toBe(0);
  });

  it("is recorded when the state itself cannot be opened", () => {
    writeFileSync(join(directory, "github.sqlite"), "");
    expect(() => openConnectorState(directory, "jira", mode)).toThrow(InputError);
    expect(loggedLines("security.vault.custody")).toHaveLength(1);
  });

  it("writes nothing into a directory the check refuses", () => {
    vi.mocked(assertPrivateDirectory).mockReset();
    vi.mocked(assertPrivateDirectory).mockImplementationOnce((path, log) => {
      log.write({ category: "security", op: "security.vault.custody", level: "error" });
      throw new InputError(`refused ${String(path.length)}`, "permission");
    });
    const refused = join(directory, "refused");
    mkdirSync(refused);
    expect(() => openConnectorState(refused, "jira", mode)).toThrow(InputError);
    expect(readdirSync(refused)).toEqual([]);
  });
});

// `serve` needs a writable log for its own lines, so only `check` can get past this point.
it("still opens a check, and reports the lost line, when the log cannot be written", () => {
  const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  try {
    writeFileSync(join(directory, "logs"), "not a directory");
    openConnectorState(directory, "jira", "check").close();
    const notice = stderr.mock.calls.map(([text]) => String(text)).join("");
    expect(notice).toContain("security.vault.custody");
    expect(notice).not.toContain(directory);
    expect(activityLogLossCounters()["port-sink-failed"]).toBe(1);
  } finally {
    stderr.mockRestore();
  }
});

it("records the startup failure of a check at log level warn", () => {
  vi.stubEnv("KEIKO_LOG_LEVEL", "warn");
  const state = openConnectorState(directory, "jira", "check");
  recordStandalone(state.log, "jira", "startup-correlation", "startup", "failed");
  state.close();
  expect(loggedLines("connector.standalone.lifecycle")).toHaveLength(1);
});
