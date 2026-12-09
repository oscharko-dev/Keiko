import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { DatabaseSync } from "node:sqlite";
import { setImmediate } from "node:timers/promises";
import type { ServerLogEvent } from "@oscharko-dev/keiko-activity-log";
import { ConnectorDrainDeadlineError, serveConnectorStdio } from "@oscharko-dev/keiko-mcp";
import { SafeArtifactFileError } from "@oscharko-dev/keiko-security/fs-hardening";
import { afterEach, expect, it, vi, type Mock } from "vitest";
import { runConnector, type ApplicationPorts, type ConnectorApplication } from "./application.js";
import { composeJira } from "./jira-provider.js";
import { InputError, jiraConfig, loadConfiguration, type JiraConfig } from "./config.js";
import { openConnectorState, type ConnectorState } from "./state.js";
import {
  expectActivityLogProof,
  persistedActivityLogLines,
  readPersistedActivityLog,
} from "../../../tests/support/activity-log-proof.js";

vi.mock("@oscharko-dev/keiko-mcp", { spy: true });
vi.mock("./config.js", { spy: true });
vi.mock("./state.js", { spy: true });
const terminalStderr = vi.hoisted(() => vi.fn<(text: string) => void>());
const terminalStdout = vi.hoisted(() => vi.fn<(text: string) => void>());
const terminalExit = vi.hoisted(() => vi.fn<(code: number) => void>());
vi.mock("node:process", async () => {
  const { EventEmitter } = await import("node:events");
  return {
    default: Object.assign(new EventEmitter(), {
      argv: ["node", "keiko-jira-mcp", "--config", "fixture.json"],
      stdin: new EventEmitter(),
      stderr: { write: terminalStderr },
      stdout: { write: terminalStdout },
      exit: terminalExit,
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
  process.argv.splice(2, process.argv.length, "--config", "fixture.json");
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
          mode: "serve",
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
  [new InputError("Choose a configuration file."), "config-invalid. Choose a configuration file."],
  [
    new SafeArtifactFileError("connector-configuration", "permission-unsafe"),
    "config-permission. Limit the configuration and credential files to their owner and try again.",
  ],
  [
    new SafeArtifactFileError("connector-configuration", "open-failed"),
    "config-unreadable. Choose a readable configuration file.",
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

it("reports an unavailable state directory without starting stdio", async () => {
  vi.mocked(loadConfiguration).mockReturnValue(CONFIG);
  vi.mocked(openConnectorState).mockImplementationOnce(() => {
    throw new InputError("The connector state directory is already in use.");
  });
  await runConnector("jira", jiraConfig, () => APP);
  expect(serveConnectorStdio).not.toHaveBeenCalled();
  expect(terminalStderr).toHaveBeenCalledWith(
    "Keiko connector: state-unavailable. The connector state directory is already in use.\n",
  );
  expect(process.exitCode).toBe(1);
});

it.each(["credential-unusable", "target-verification"] as const)(
  "records %s on the startup event before closing state",
  async (reason) => {
    const state = fixtureState();
    vi.stubEnv(KEY, reason === "credential-unusable" ? undefined : SECRET);
    vi.mocked(loadConfiguration).mockReturnValue(CONFIG);
    vi.mocked(openConnectorState).mockReturnValue(state);
    try {
      await runConnector("jira", jiraConfig, () => {
        throw new InputError("The provider rejected the synthetic connection.");
      });
      expect(serveConnectorStdio).not.toHaveBeenCalled();
      expect(state.log.write).toHaveBeenCalledWith(
        expect.objectContaining({
          extra: expect.objectContaining({
            phase: "startup",
            mode: "serve",
            startupReason: reason,
          }) as unknown,
        }),
      );
      expect(state.close).toHaveBeenCalledOnce();
    } finally {
      if (state.db.isOpen) state.db.close();
    }
  },
);

it("closes state and records a body-free failure if composition stops", async () => {
  const state = fixtureState();
  vi.stubEnv(KEY, SECRET);
  vi.mocked(loadConfiguration).mockReturnValue(CONFIG);
  vi.mocked(openConnectorState).mockReturnValue(state);
  try {
    await runConnector("jira", jiraConfig, () => {
      throw new Error(SECRET, { cause: new TypeError(SECRET) });
    });
    expect(serveConnectorStdio).not.toHaveBeenCalled();
    expect(state.close).toHaveBeenCalledOnce();
    expect(terminalStderr).toHaveBeenCalledWith(
      "Keiko connector: internal. Startup failed. Check the configuration and access to its local files.\n",
    );
    expect(state.log.write).toHaveBeenCalledWith(
      expect.objectContaining({
        extra: expect.objectContaining({
          phase: "startup",
          mode: "serve",
          outcome: "failed",
          startupReason: "internal",
          causeChain: ["Error", "TypeError"],
        }) as unknown,
      }),
    );
    expect(JSON.stringify(state.log.write.mock.calls)).not.toContain(SECRET);
    expect(process.exitCode).toBe(1);
  } finally {
    if (state.db.isOpen) state.db.close();
  }
});

it("persists a correlated, content-free template failure through the Activity Log writer", async () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "keiko-template-observability-"));
  const directory = join(root, "state");
  const actual = await vi.importActual<typeof import("./state.js")>("./state.js");
  const state = actual.openConnectorState(directory, "jira");
  vi.stubEnv(KEY, SECRET);
  vi.mocked(loadConfiguration).mockReturnValue({ ...CONFIG, stateDirectory: directory });
  vi.mocked(openConnectorState).mockReturnValue(state);
  vi.mocked(serveConnectorStdio).mockReturnValue({ close: () => Promise.resolve() });
  try {
    await runConnector("jira", jiraConfig, () => APP);
    const options = vi.mocked(serveConnectorStdio).mock.calls[0]?.[0];
    if (options?.onTemplateFailure === undefined)
      throw new Error("Missing template diagnostic port");
    options.onTemplateFailure("template-correlation", "credential-floor", new TypeError(SECRET));
    const record = persistedActivityLogLines(
      readPersistedActivityLog(directory),
      "connector.standalone.lifecycle",
    ).find((line) => line.includes('"phase":"template"'));
    if (record === undefined) throw new Error("Missing persisted template failure");
    expect(expectActivityLogProof("connector.standalone.lifecycle.line", record)).toMatchObject({
      correlationId: "template-correlation",
      phase: "template",
      outcome: "refused",
      templateFailure: "credential-floor",
      causeChain: ["TypeError"],
    });
    expect(record).not.toContain(SECRET);
  } finally {
    state.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("releases the state even when stdio shutdown fails", async () => {
  const state = fixtureState();
  vi.stubEnv(KEY, SECRET);
  vi.mocked(loadConfiguration).mockReturnValue(CONFIG);
  vi.mocked(openConnectorState).mockReturnValue(state);
  const close = vi.fn(() => Promise.reject(new Error("Synthetic shutdown failure")));
  vi.mocked(serveConnectorStdio).mockReturnValue({ close });
  try {
    await runConnector("jira", jiraConfig, () => APP);
    process.stdin.emit("end");
    await setImmediate();
    expect(close).toHaveBeenCalledOnce();
    expect(state.close).toHaveBeenCalledOnce();
    expect(state.db.isOpen).toBe(false);
    expect(process.exitCode).toBe(1);
    expect(terminalStderr).toHaveBeenCalledWith(
      "Keiko connector: Shutdown was incomplete. Check the standalone state directory.\n",
    );
  } finally {
    if (state.db.isOpen) state.db.close();
  }
});

function shutdownReceipt(directory: string): Record<string, unknown> {
  const records = persistedActivityLogLines(
    readPersistedActivityLog(directory),
    "connector.standalone.lifecycle",
  ).filter((line) => line.includes('"shutdownReason"'));
  expect(records).toHaveLength(1);
  const [receipt] = records;
  if (receipt === undefined) throw new Error("Missing incomplete shutdown receipt");
  expect(receipt).not.toContain(SECRET);
  const proof = expectActivityLogProof("connector.standalone.lifecycle.line", receipt);
  expect(proof).toMatchObject({
    phase: "stdio",
    outcome: "failed",
    errorKind: "timeout",
    shutdownReason: "drain-deadline",
    unsettledInvocations: 3,
  });
  return proof;
}

function expectCleanupNotice(notices: readonly string[], correlationId: unknown): void {
  expect(terminalStderr).toHaveBeenCalledWith(
    `Keiko connector: State cleanup was incomplete. Correlation ${String(correlationId)}. Check the standalone state directory.\n`,
  );
  expect(notices).toHaveLength(1);
  const notice = notices[0] ?? "";
  expect(JSON.parse(notice) as unknown).toMatchObject({
    op: "server-log.write-failed",
    failedOp: "connector.standalone.lifecycle",
    correlationId,
    errorKind: "internal",
    loss: "event-location-unknown",
    writerCapability: "unavailable",
  });
  expect(notice).not.toContain(SECRET);
}

it.each([false, true])(
  "exits after a drain deadline even if state cleanup fails (%s)",
  async (cleanupFails) => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), "keiko-shutdown-observability-"));
    const directory = join(root, "state");
    const actual = await vi.importActual<typeof import("./state.js")>("./state.js");
    const state = actual.openConnectorState(directory, "jira");
    vi.stubEnv(KEY, SECRET);
    vi.mocked(loadConfiguration).mockReturnValue({ ...CONFIG, stateDirectory: directory });
    const cleanup = vi.fn(() => {
      state.close();
      if (cleanupFails) throw new Error(SECRET);
    });
    vi.mocked(openConnectorState).mockReturnValue({ ...state, close: cleanup });
    const close = vi.fn(() => Promise.reject(new ConnectorDrainDeadlineError(3)));
    vi.mocked(serveConnectorStdio).mockReturnValue({ close });
    let openAtExit = true;
    terminalExit.mockImplementationOnce(() => {
      openAtExit = state.db.isOpen;
    });
    const nativeStderr = vi.spyOn(globalThis.process.stderr, "write").mockReturnValue(true);
    try {
      await runConnector("jira", jiraConfig, () => APP);
      process.stdin.emit("end");
      process.emit("SIGTERM");
      await setImmediate();
      expect(close).toHaveBeenCalledOnce();
      expect(cleanup).toHaveBeenCalledOnce();
      expect(terminalExit).toHaveBeenCalledExactlyOnceWith(1);
      expect(openAtExit).toBe(false);
      const { correlationId } = shutdownReceipt(directory);
      const notices = nativeStderr.mock.calls.map(([chunk]) => String(chunk));
      if (cleanupFails) expectCleanupNotice(notices, correlationId);
      else expect(notices).toHaveLength(0);
      expect(JSON.stringify(terminalStderr.mock.calls)).not.toContain(SECRET);
    } finally {
      nativeStderr.mockRestore();
      state.close();
      rmSync(root, { recursive: true, force: true });
    }
  },
);

it("reports the unsettled count and correlation if the Activity Log refuses the drain receipt", async () => {
  const state = fixtureState();
  vi.stubEnv(KEY, SECRET);
  vi.mocked(loadConfiguration).mockReturnValue(CONFIG);
  vi.mocked(openConnectorState).mockReturnValue(state);
  vi.mocked(serveConnectorStdio).mockReturnValue({
    close: () => Promise.reject(new ConnectorDrainDeadlineError(3)),
  });
  state.log.write.mockImplementation((event) => {
    if (event.extra?.shutdownReason === "drain-deadline") throw new Error(SECRET);
  });
  try {
    await runConnector("jira", jiraConfig, () => APP);
    process.stdin.emit("end");
    await setImmediate();
    const receipt = state.log.write.mock.calls.find(
      ([event]) => event.extra?.shutdownReason === "drain-deadline",
    )?.[0];
    expect(receipt?.correlationId).toMatch(/^[a-f0-9-]{36}$/u);
    expect(terminalStderr).toHaveBeenCalledWith(
      `Keiko connector: Shutdown drain deadline elapsed. Unsettled invocations 3. Correlation ${String(receipt?.correlationId)}. Check the standalone state directory.\n`,
    );
    expect(JSON.stringify(terminalStderr.mock.calls)).not.toContain(SECRET);
    expect(state.db.isOpen).toBe(false);
    expect(terminalExit).toHaveBeenCalledExactlyOnceWith(1);
  } finally {
    if (state.db.isOpen) state.db.close();
  }
});

it("prints help and the version on stdout without loading any configuration", async () => {
  for (const flag of ["--help", "--version"]) {
    process.argv.splice(2, process.argv.length, flag);
    await runConnector("jira", jiraConfig, () => APP);
  }
  const printed = terminalStdout.mock.calls.map(([text]) => text).join("");
  expect(printed).toContain("keiko-jira-mcp --check --config");
  expect(printed).toContain("\n1.");
  expect(loadConfiguration).not.toHaveBeenCalled();
  expect(openConnectorState).not.toHaveBeenCalled();
  expect(serveConnectorStdio).not.toHaveBeenCalled();
});

it("checks the connection, prints one verdict and never serves", async () => {
  const state = fixtureState();
  vi.stubEnv(KEY, SECRET);
  process.argv.splice(2, process.argv.length, "--check", "--config", "/fixture.json");
  vi.mocked(loadConfiguration).mockReturnValue(CONFIG);
  vi.mocked(openConnectorState).mockReturnValue(state);
  await runConnector("jira", jiraConfig, () => APP);
  expect(vi.mocked(loadConfiguration).mock.calls[0]?.[0]).toEqual(["--config", "/fixture.json"]);
  expect(serveConnectorStdio).not.toHaveBeenCalled();
  expect(state.close).toHaveBeenCalledOnce();
  expect(terminalStdout.mock.calls.join("")).toMatch(/check passed/u);
  expect(terminalStdout.mock.calls.join("")).not.toContain(SECRET);
  expect(process.exitCode).toBe(0);
});

it("opens the state in check mode for --check and in serve mode otherwise", async () => {
  vi.stubEnv(KEY, SECRET);
  vi.mocked(loadConfiguration).mockReturnValue(CONFIG);
  const check = fixtureState();
  vi.mocked(openConnectorState).mockReturnValue(check);
  process.argv.splice(2, process.argv.length, "--check", "--config", "/fixture.json");
  await runConnector("jira", jiraConfig, () => APP);
  expect(vi.mocked(openConnectorState).mock.calls[0]?.[2]).toBe("check");
  const serve = fixtureState();
  vi.mocked(openConnectorState).mockReturnValue(serve);
  vi.mocked(serveConnectorStdio).mockReturnValue({ close: vi.fn(() => Promise.resolve()) });
  process.argv.splice(2, process.argv.length, "--config", "/fixture.json");
  await runConnector("jira", jiraConfig, () => APP);
  expect(vi.mocked(openConnectorState).mock.calls[1]?.[2]).toBeUndefined();
  process.stdin.emit("end");
});

it("fails the check with a non-zero exit code and no token in any output", async () => {
  const state = fixtureState();
  vi.stubEnv(KEY, SECRET);
  process.argv.splice(2, process.argv.length, "--check", "--config", "/fixture.json");
  vi.mocked(loadConfiguration).mockReturnValue(CONFIG);
  vi.mocked(openConnectorState).mockReturnValue(state);
  await runConnector("jira", jiraConfig, () => {
    throw new InputError("Jira verification failed. Check the URL, token access and TLS trust.");
  });
  expect(process.exitCode).toBe(1);
  expect(terminalStdout).not.toHaveBeenCalled();
  const reported = terminalStderr.mock.calls.join("");
  expect(reported).toMatch(/verification failed/u);
  expect(reported).toMatch(/not ready/u);
  expect(reported.trimEnd().split("\n")).toHaveLength(1);
  expect(reported).not.toContain(SECRET);
  expect(state.close).toHaveBeenCalledOnce();
});

it("tells the composition it is checking and records the outcome without a body", async () => {
  const state = fixtureState();
  vi.stubEnv(KEY, SECRET);
  process.argv.splice(2, process.argv.length, "--check", "--config", "/fixture.json");
  vi.mocked(loadConfiguration).mockReturnValue(CONFIG);
  vi.mocked(openConnectorState).mockReturnValue(state);
  const compose = vi.fn((_config: JiraConfig, _ports: ApplicationPorts) => APP);
  await runConnector("jira", jiraConfig, compose);
  expect(compose.mock.calls[0]?.[1]).toMatchObject({ check: true });
  expect(state.log.write.mock.calls.map(([event]: unknown[]) => event)).toEqual([
    expect.objectContaining({
      correlationId: expect.any(String) as unknown,
      extra: expect.objectContaining({
        phase: "startup",
        mode: "check",
        outcome: "ready",
      }) as unknown,
    }),
  ]);
  expect(JSON.stringify(state.log.write.mock.calls)).not.toContain(SECRET);
});

it.each([
  ["caBundle", "/nonexistent/keiko-ca.pem"],
  ["templateDirectory", "/nonexistent/keiko-templates"],
])("fails the check on a missing %s before any request, in one line", async (key, path) => {
  const state = fixtureState();
  vi.stubEnv(KEY, SECRET);
  process.argv.splice(2, process.argv.length, "--check", "--config", "/fixture.json");
  vi.mocked(loadConfiguration).mockReturnValue({ ...CONFIG, [key]: path });
  vi.mocked(openConnectorState).mockReturnValue(state);
  const compose = vi.fn(() => APP);
  await runConnector("jira", jiraConfig, compose);
  expect(compose).not.toHaveBeenCalled();
  expect(process.exitCode).toBe(1);
  const reported = terminalStderr.mock.calls.join("");
  expect(reported.trimEnd().split("\n")).toHaveLength(1);
  expect(reported).toMatch(/config-invalid\./u);
  expect(reported).not.toContain(path);
  expect(state.log.write.mock.calls.map(([event]: unknown[]) => event)).toEqual([
    expect.objectContaining({
      extra: expect.objectContaining({
        phase: "startup",
        mode: "check",
        outcome: "failed",
        startupReason: "config-invalid",
      }) as unknown,
    }),
  ]);
});

// The checks above stand in for the composition; these run the real Jira verification of `--check`
// against a synthetic server on a real state database, so a refused identity is what fails the check
// and a served identity is what passes it.
async function realCheck(
  identity: () => Promise<Response>,
): Promise<{ readonly log: Mock<(event: ServerLogEvent) => void>; readonly cleanup: () => void }> {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "keiko-real-check-"));
  const directory = join(root, "state");
  const actual = await vi.importActual<typeof import("./state.js")>("./state.js");
  const opened = actual.openConnectorState(directory, "jira");
  const log = vi.fn<(event: ServerLogEvent) => void>();
  const state: ConnectorState = { ...opened, log: { write: log } };
  vi.stubEnv(KEY, SECRET);
  process.argv.splice(2, process.argv.length, "--check", "--config", "/fixture.json");
  vi.mocked(loadConfiguration).mockReturnValue({
    ...CONFIG,
    url: "https://127.0.0.1",
    stateDirectory: directory,
  });
  vi.mocked(openConnectorState).mockReturnValue(state);
  const fetchImpl = vi.fn<typeof fetch>(identity);
  await runConnector("jira", jiraConfig, (config, ports) => composeJira(config, ports, fetchImpl));
  return {
    log,
    cleanup: (): void => {
      if (opened.db.isOpen) opened.db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

it("passes the check only when the real Jira identity verification succeeds", async () => {
  const run = await realCheck(() =>
    Promise.resolve(Response.json({ key: "synthetic", active: true })),
  );
  try {
    expect(terminalStderr.mock.calls.join("")).toBe("");
    expect(process.exitCode).toBe(0);
    expect(terminalStdout.mock.calls.join("")).toMatch(/check passed/u);
    expect(run.log).toHaveBeenCalledWith(
      expect.objectContaining({
        extra: expect.objectContaining({
          phase: "startup",
          mode: "check",
          outcome: "ready",
        }) as unknown,
      }),
    );
  } finally {
    run.cleanup();
  }
});

it("fails the check when the real Jira identity verification is refused, and says it was a check", async () => {
  const run = await realCheck(() => Promise.resolve(Response.json({}, { status: 401 })));
  try {
    expect(process.exitCode).toBe(1);
    expect(terminalStdout).not.toHaveBeenCalled();
    const reported = terminalStderr.mock.calls.join("");
    expect(reported).toMatch(/not ready/u);
    expect(reported).not.toContain(SECRET);
    expect(run.log).toHaveBeenCalledWith(
      expect.objectContaining({
        extra: expect.objectContaining({
          phase: "startup",
          mode: "check",
          outcome: "failed",
          startupReason: "target-verification",
        }) as unknown,
      }),
    );
  } finally {
    run.cleanup();
  }
});
