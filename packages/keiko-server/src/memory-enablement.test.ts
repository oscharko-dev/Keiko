import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";
import { createBufferedServerLogSink } from "../../../tests/support/buffered-server-log.js";
import { mockRequest, mockResponse } from "./_support.js";
import { isMemoriaVivaOffered } from "@oscharko-dev/keiko-contracts/bff-wire";
import { buildUiHandlerDeps } from "./deps.js";
import {
  handleGetMemoryEnablement,
  handlePutMemoryEnablement,
} from "./memory-enablement-handlers.js";
import {
  memoryEnablement,
  memoryLearningState,
  memoryTurnEnabled,
  memoryEffectivelyEnabled,
  resolveMemoryOperatorSwitch,
} from "./memory-enablement.js";
import {
  codingRuntimeProjectMemoryScopes,
  type CodingRuntimeProjectMemoryPort,
} from "./coding-runtime/codingRuntimeProjectMemory.js";
import {
  addProjectFact,
  PROJECT_FACT_BODY,
  PROJECT_FACT_ID,
} from "./coding-runtime/test-support/projectMemory.js";
import type { RouteContext } from "./routes.js";
import { withMemoryAllowed } from "./test-support/memory-on-store.js";
import { ORDINARY_MESSAGE_HISTORY } from "./coding-runtime/test-support/messageHistory.js";

const directories: string[] = [];

afterEach(() => {
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function stateDirectory(): string {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "keiko-memory-enablement-"));
  directories.push(dir);
  return dir;
}

function enablementRequest(body = "", query = ""): RouteContext {
  return {
    req: mockRequest({ body }),
    res: mockResponse().res,
    params: {},
    correlationId: "test-memory-enablement",
    url: new URL(`http://localhost/api/memory/enablement${query}`),
  };
}

function writeOrdinaryHistory(deps: ReturnType<typeof buildUiHandlerDeps>): void {
  const root = stateDirectory();
  deps.store.createProject(root, "History");
  const chatId = deps.store.createChat(root, "History", "fixture").id;
  ORDINARY_MESSAGE_HISTORY.forEach((content, index) => {
    deps.store.createMessage({
      chatId,
      role: "user",
      content,
      timestamp: index + 1,
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    });
  });
}

// The tests below prove the person's and the operator's decisions with MemoriaViva offered; the
// release default without an operator value is proved on its own.
function start(
  dir: string,
  value: string | undefined = "on",
): {
  readonly deps: ReturnType<typeof buildUiHandlerDeps>;
  readonly log: ReturnType<typeof createBufferedServerLogSink>;
} {
  const log = createBufferedServerLogSink();
  return {
    log,
    deps: buildUiHandlerDeps({
      env: { KEIKO_STATE_DIR: dir, KEIKO_OS_KEYCHAIN: "off", KEIKO_MEMORY: value },
      uiDbPath: join(dir, "ui.sqlite"),
      evidenceDir: join(dir, "evidence"),
      configPath: undefined,
      activityLog: log,
    }),
  };
}

function codingProjectMemory(
  deps: ReturnType<typeof buildUiHandlerDeps>,
): CodingRuntimeProjectMemoryPort {
  const port = (
    deps.codingRuntimeOrchestrator as unknown as {
      deps: { projectMemory?: CodingRuntimeProjectMemoryPort };
    }
  ).deps.projectMemory;
  if (port === undefined) throw new Error("Missing project memory port");
  return port;
}

describe("memory enablement", () => {
  it.each([
    [undefined, "off"],
    [" ON ", "on"],
    [" OFF ", "off"],
    ["", "invalid"],
    ["0", "invalid"],
    ["enabled", "invalid"],
  ] as const)("resolves %s to %s", (raw, expected) => {
    expect(resolveMemoryOperatorSwitch(raw)).toBe(expected);
  });

  it("reports invalid operator configuration at startup and keeps the person subordinate", async () => {
    const raw = "invalid-synthetic-operator-value";
    const { deps, log } = start(stateDirectory(), raw);
    try {
      expect(handleGetMemoryEnablement(enablementRequest("", "?chat=on"), deps)).toMatchObject({
        status: 200,
        body: {
          operator: "invalid",
          person: false,
          chat: true,
          effective: false,
          decidedBy: "operator",
        },
      });
      const event = log.events.find((line) => line.op === "memory.switch.operator.resolved");
      expect(event).toMatchObject({ level: "warn", extra: { state: "invalid" } });
      if (event === undefined) throw new Error("Missing operator Activity Log row");
      const line = formatActivityLogProofLine(event);
      expectActivityLogProof("memory.switch.operator.resolved.line", line);
      expect(line).not.toContain(raw);
      expect(
        (await handlePutMemoryEnablement(enablementRequest('{"enabled":true}'), deps)).body,
      ).toMatchObject({ person: true, effective: false, decidedBy: "operator" });
    } finally {
      await deps.dispose?.();
    }
  });

  it("keeps queued learning when the operator switch is unreadable, and drops it only when off", () => {
    const off = start(stateDirectory(), "off");
    const invalid = start(stateDirectory(), "enabled");
    const on = start(stateDirectory());
    for (const { deps } of [off, invalid, on]) withMemoryAllowed(deps.store);
    try {
      expect(memoryLearningState(off.deps)).toBe("off");
      expect(memoryLearningState(invalid.deps)).toBe("operator-invalid");
      expect(memoryEnablement(invalid.deps).effective).toBe(false);
      expect(memoryLearningState(on.deps)).toBe("on");
    } finally {
      for (const { deps } of [off, invalid, on]) deps.store.close();
    }
  });

  // Owner decision 2026-12-18 (#4846): while the release does not offer MemoriaViva, no path recalls
  // or learns memory without an operator value, also for a person who had allowed it earlier.
  it("keeps memory off on every path while the release does not offer MemoriaViva", async () => {
    expect(isMemoriaVivaOffered()).toBe(false);
    const dir = stateDirectory();
    const deps = buildUiHandlerDeps({
      env: { KEIKO_STATE_DIR: dir, KEIKO_OS_KEYCHAIN: "off" },
      uiDbPath: join(dir, "ui.sqlite"),
      evidenceDir: join(dir, "evidence"),
      configPath: undefined,
      activityLog: createBufferedServerLogSink(),
    });
    try {
      withMemoryAllowed(deps.store);
      const coding = codingProjectMemory(deps);
      expect(handleGetMemoryEnablement(enablementRequest(), deps).body).toMatchObject({
        operator: "off",
        person: true,
        effective: false,
        decidedBy: "operator",
      });
      expect(memoryEffectivelyEnabled(deps)).toBe(false);
      expect(memoryTurnEnabled(deps, { enabled: true })).toBe(false);
      expect(coding.isEnabled?.()).toBe(false);
      expect(memoryLearningState(deps)).toBe("off");
    } finally {
      await deps.dispose?.();
    }
  });

  // Owner decision 2026-12-17: an installation whose person never decided runs without memory, also
  // in Coding, whose runs ask for memory on their own. One stored decision opens every path.
  it("keeps memory off on every path of an untouched installation", async () => {
    const { deps } = start(stateDirectory());
    try {
      const coding = codingProjectMemory(deps);
      expect(handleGetMemoryEnablement(enablementRequest(), deps).body).toMatchObject({
        operator: "on",
        person: false,
        effective: false,
        decidedBy: "person",
      });
      expect(memoryTurnEnabled(deps, { enabled: true })).toBe(false);
      expect(coding.isEnabled?.()).toBe(false);
      expect(memoryLearningState(deps)).toBe("off");

      await handlePutMemoryEnablement(enablementRequest('{"enabled":true}'), deps);
      expect(memoryTurnEnabled(deps, { enabled: true })).toBe(true);
      expect(memoryTurnEnabled(deps, { enabled: false })).toBe(false);
      expect(coding.isEnabled?.()).toBe(true);
      expect(memoryLearningState(deps)).toBe("on");
    } finally {
      await deps.dispose?.();
    }
  });

  // The proof through the product's own wiring: a stored fact reaches a Coding run only once allowed.
  it("gives a Coding run no stored memory until the person allows it", async () => {
    const { deps } = start(stateDirectory());
    const counts = vi.spyOn(deps.store, "messageWordCounts");
    try {
      if (deps.memoryVault === undefined) throw new Error("Missing memory vault");
      addProjectFact(deps.memoryVault, "/repo", PROJECT_FACT_ID, PROJECT_FACT_BODY);
      // A Coding recall weighs words by the person's own messages; a new installation has too few
      // for a word to count (#4841), so the person has written an ordinary history first.
      writeOrdinaryHistory(deps);
      const coding = codingProjectMemory(deps);
      const request = {
        runId: "run-undecided",
        taskIntent: "format the repository with Prettier",
        scopes: codingRuntimeProjectMemoryScopes("/repo"),
      };
      const nothing = { text: "", includedMemoryIds: [] };
      expect(await coding.getContextForRun(request)).toEqual(nothing);
      expect(await coding.recallForRun?.(request)).toEqual(nothing);
      expect(counts).not.toHaveBeenCalled();

      await handlePutMemoryEnablement(enablementRequest('{"enabled":true}'), deps);
      expect((await coding.getContextForRun(request)).includedMemoryIds).toEqual([PROJECT_FACT_ID]);
      expect(counts).not.toHaveBeenCalled();
      expect((await coding.recallForRun?.(request))?.includedMemoryIds).toEqual([PROJECT_FACT_ID]);
      expect(counts).toHaveBeenCalledOnce();
    } finally {
      counts.mockRestore();
      await deps.dispose?.();
    }
  });

  it("persists the person's decision across a restart and records the committed change", async () => {
    const dir = stateDirectory();
    const { deps, log } = start(dir);
    withMemoryAllowed(deps.store);
    try {
      expect(
        handleGetMemoryEnablement(enablementRequest("", "?chat=off"), deps).body,
      ).toMatchObject({ effective: false, decidedBy: "chat" });
      expect(
        (await handlePutMemoryEnablement(enablementRequest('{"enabled":"false"}'), deps)).status,
      ).toBe(400);
      expect(memoryEnablement(deps).person).toBe(true);
      expect(
        (await handlePutMemoryEnablement(enablementRequest('{"enabled":false}'), deps)).body,
      ).toMatchObject({ person: false, effective: false, decidedBy: "person" });
      const event = log.events.find((line) => line.op === "memory.switch.person.changed");
      expect(event).toMatchObject({
        extra: { previous: true, current: false },
        correlationId: "test-memory-enablement",
      });
      if (event === undefined) throw new Error("Missing person Activity Log row");
      expectActivityLogProof(
        "memory.switch.person.changed.line",
        formatActivityLogProofLine(event),
      );
    } finally {
      await deps.dispose?.();
    }
    const reopened = start(dir);
    try {
      expect(memoryEnablement(reopened.deps).person).toBe(false);
    } finally {
      await reopened.deps.dispose?.();
    }
  });
});
