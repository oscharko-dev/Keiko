import process from "node:process";
import { DatabaseSync } from "node:sqlite";
import { setImmediate } from "node:timers/promises";
import type { ServerLogEvent } from "@oscharko-dev/keiko-activity-log";
import { serveConnectorStdio } from "@oscharko-dev/keiko-mcp";
import { SafeArtifactFileError } from "@oscharko-dev/keiko-security/fs-hardening";
import { afterEach, expect, it, vi, type Mock } from "vitest";
import { runConnector, type ConnectorApplication } from "./application.js";
import { InputError, jiraConfig, loadConfiguration, type JiraConfig } from "./config.js";
import { openConnectorState, type ConnectorState } from "./state.js";

vi.mock("@oscharko-dev/keiko-mcp", { spy: true });
vi.mock("./config.js", { spy: true });
vi.mock("./state.js", { spy: true });
const terminalStderr = vi.hoisted(() => vi.fn<(text: string) => void>());
vi.mock("node:process", async () => {
  const { EventEmitter } = await import("node:events");
  return {
    default: Object.assign(new EventEmitter(), {
      argv: ["node", "keiko-jira-mcp", "--config", "fixture.json"],
      stdin: new EventEmitter(),
      stderr: { write: terminalStderr },
      exitCode: 0,
    }),
  };
});

const KEY = "KEIKO_STANDALONE_TEST_CREDENTIAL";
const SECRET = "synthetic-standalone-auth-value";
const CONFIG: JiraConfig = {
  stateDirectory: "synthetic-state",
  url: "https://jira.example.test",
  credential: { kind: "environment", name: KEY },
  writesEnabled: false,
  unconfirmedWrites: false,
};
const APP: ConnectorApplication = {
  provider: { id: "fixture", tools: () => [] },
  instructions: "Read synthetic issues.",
  templates: () => Promise.resolve([]),
};

function fixtureState(): ConnectorState & {
  log: { write: Mock<(event: ServerLogEvent) => void> };
} {
  const db = new DatabaseSync(":memory:");
  return {
    db,
    log: { write: vi.fn<(event: ServerLogEvent) => void>() },
    journal: (): never => {
      throw new Error("Startup reached the mutation journal");
    },
    guardJiraWrite: () => undefined,
    close: vi.fn(() => {
      db.close();
    }),
  };
}

afterEach(() => {
  process.removeAllListeners();
  process.stdin.removeAllListeners();
  process.exitCode = 0;
  vi.resetAllMocks();
  vi.unstubAllEnvs();
});

it("keeps credential custody in the composition and closes state once at stdio shutdown", async () => {
  const state = fixtureState();
  vi.stubEnv(KEY, SECRET);
  vi.mocked(loadConfiguration).mockReturnValue(CONFIG);
  vi.mocked(openConnectorState).mockReturnValue(state);
  const close = vi.fn(() => Promise.resolve());
  vi.mocked(serveConnectorStdio).mockReturnValue({ close });
  try {
    await runConnector("jira", jiraConfig, (_config, ports) => {
      expect(ports.credential.resolve()).toBe(SECRET);
      return APP;
    });
    const options = vi.mocked(serveConnectorStdio).mock.calls[0]?.[0];
    expect(options).toMatchObject({ writesEnabled: false, provider: APP.provider });
    options?.onProtocolError();
    expect(state.log.write.mock.calls.map(([event]: unknown[]) => event)).toEqual([
      expect.objectContaining({
        extra: expect.objectContaining({
          phase: "startup",
          outcome: "ready",
          unconfirmedWrites: false,
        }) as unknown,
      }),
      expect.objectContaining({
        extra: expect.objectContaining({ phase: "stdio", outcome: "failed" }) as unknown,
      }),
    ]);
    process.stdin.emit("end");
    process.emit("SIGTERM", "SIGTERM");
    await setImmediate();
    expect(close).toHaveBeenCalledOnce();
    expect(state.close).toHaveBeenCalledOnce();
    expect(process.exitCode).toBe(0);
    expect(JSON.stringify(state.log.write.mock.calls)).not.toContain(SECRET);
  } finally {
    if (state.db.isOpen) state.db.close();
  }
});

it.each([
  [new InputError("Choose a configuration file."), "Choose a configuration file."],
  [
    new SafeArtifactFileError("connector-configuration", "permission-unsafe"),
    "Limit the configuration and credential files to their owner and try again.",
  ],
])("reports closed startup guidance for %s before opening state", async (failure, message) => {
  vi.mocked(loadConfiguration).mockImplementationOnce(() => {
    throw failure;
  });
  await runConnector("jira", jiraConfig, () => APP);
  expect(openConnectorState).not.toHaveBeenCalled();
  expect(terminalStderr).toHaveBeenCalledWith(`Keiko connector: ${message}\n`);
  expect(process.exitCode).toBe(1);
});

it("closes state and records a body-free failure if composition stops", async () => {
  const state = fixtureState();
  vi.stubEnv(KEY, SECRET);
  vi.mocked(loadConfiguration).mockReturnValue(CONFIG);
  vi.mocked(openConnectorState).mockReturnValue(state);
  try {
    await runConnector("jira", jiraConfig, () => {
      throw new Error(SECRET);
    });
    expect(serveConnectorStdio).not.toHaveBeenCalled();
    expect(state.close).toHaveBeenCalledOnce();
    expect(terminalStderr).toHaveBeenCalledWith(
      "Keiko connector: Startup failed. Check the configuration and access to its local files.\n",
    );
    expect(state.log.write).toHaveBeenCalledWith(
      expect.objectContaining({
        extra: expect.objectContaining({ phase: "startup", outcome: "failed" }) as unknown,
      }),
    );
    expect(JSON.stringify(state.log.write.mock.calls)).not.toContain(SECRET);
    expect(process.exitCode).toBe(1);
  } finally {
    if (state.db.isOpen) state.db.close();
  }
});
