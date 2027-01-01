import { mkdtempSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it, vi } from "vitest";
import { startRun } from "../testing/coding-workbench-lab/wb-ui.mjs";
import { task, journey, reverse } from "../testing/windows-run-choice/journey.mjs";
import { api, freshBrowser } from "../testing/windows-run-choice/browser.mjs";
import { alive, running, seed } from "../testing/windows-run-choice/fixture.mjs";
import { receipt } from "../testing/windows-run-choice/proof.mjs";
import { plan, scriptedModel } from "../testing/windows-run-choice/model.mjs";

vi.mock("@playwright/test", async (importOriginal) => {
  const original = await importOriginal();
  const expectElement = Object.assign(
    (locator) => ({ toBeVisible: () => expect(locator.visible).toBe(true) }),
    { poll: original.expect.poll },
  );
  return { ...original, expect: expectElement };
});
vi.mock("../testing/coding-workbench-lab/wb-ui.mjs", () => ({ startRun: vi.fn() }));
vi.mock("../testing/windows-run-choice/browser.mjs", () => ({
  api: vi.fn(),
  freshBrowser: vi.fn(),
  model: "test",
}));
vi.mock("../testing/windows-run-choice/fixture.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  alive: vi.fn(),
  running: vi.fn(),
}));

function context(repo) {
  const control = {
    visible: true,
    count: () => 1,
    first() {
      return this;
    },
    isVisible: () => false,
  };
  const page = { getByRole: () => control, getByText: () => control };
  const lines = () => [
    {
      op: "runtime.process-guard.unavailable",
      correlationId: "repair",
      reason: "chosen-standalone",
    },
    { op: "runtime.process-guard.unguarded-reap", correlationId: "interrupt", outcome: "proven" },
  ];
  return {
    mode: { id: "supervised-coding", label: "Supervised workspace" },
    script: scriptedModel(),
    page,
    lines,
    repo,
    helperQuestions: 0,
  };
}

function runFixture(ctx) {
  const { repo, script } = ctx;
  const original = readFileSync(join(repo, "sum.cjs"));
  const note = join(repo, "note.txt");
  const file = join(repo, "sum.cjs");
  const record = join(repo, ".git", "checks");
  let restored;
  let stopped = false;
  running.mockReturnValue([12, 34]);
  alive.mockImplementation(() => !stopped);
  freshBrowser.mockResolvedValue("declined");
  startRun.mockImplementation((_page, _frame, { text }) => {
    const id = ["repair", "interrupt", "again"].find((key) => plan(key).text === text);
    if (!id) throw new Error("unplanned turn");
    const body = {
      messages: [
        ...(process.platform === "win32" ? [{ role: "system", content: "npm.cmd npx.cmd" }] : []),
        { role: "user", content: text },
      ],
      tools: ["read", "write", "edit", "shell", "keiko_repository_search"].map((name) => ({
        function: { name },
      })),
    };
    for (let call = script.nextTool(body); call !== undefined; call = script.nextTool(body)) {
      if (call.name === "write") writeFileSync(join(repo, call.args.path), call.args.content);
      if (call.name === "edit")
        writeFileSync(file, original.toString().replace(call.args.oldString, call.args.newString));
      if (call.marker === "CHOICE_RED") writeFileSync(record, "R");
      if (call.marker === "CHOICE_GREEN") writeFileSync(record, "G", { flag: "a" });
      if (id === "interrupt") break;
      body.messages.push({ role: "tool", tool_call_id: call.id, content: call.marker ?? "ok" });
    }
    return id;
  });
  api.mockImplementation((_page, _method, path, data) => {
    if (path.endsWith("/stop")) stopped = true;
    if (data?.action === "undo") {
      restored = [readFileSync(file), readFileSync(note)];
      writeFileSync(file, original);
      rmSync(note);
    }
    if (data?.action === "restore") {
      writeFileSync(file, restored[0]);
      writeFileSync(note, restored[1]);
    }
    const holding = path.endsWith("interrupt");
    const state = holding ? (stopped ? "cancelled" : "running") : "succeeded";
    return {
      state,
      revision: 3,
      effectiveMode: "supervised-coding",
      windowsSandboxDeclined: process.platform === "win32",
      processGuardUnavailable: process.platform === "win32",
    };
  });
}

it("rehearses the driver against scripted API transitions without issuing Windows evidence", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "choice-journey-"));
  try {
    const repo = join(scratch, "fixture");
    seed(repo);
    const ctx = context(repo);
    runFixture(ctx);
    const report = receipt({ mode: ctx.mode });
    const result = await journey(ctx, report);
    expect(result.browser).toEqual([
      true,
      process.platform === "win32" ? "declined" : undefined,
      process.platform === "win32",
    ]);
    expect(result.trust.map((turn) => turn.id)).toEqual(["repair", "interrupt", "again"]);
    expect(report.results.mode.actual).toBe("passed");
    expect(report.results.trust.actual).toBe("not run");
    expect(report.complete()).toBe(false);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

it("approves one decision per revision and confirms build trust before the first check", async () => {
  const ctx = context("lab");
  const prompt = { requestId: "permission" };
  const gate = { state: "awaiting-approval", revision: 4, pendingPermission: prompt };
  const waiting = { state: "paused", pauseReason: "workspace-script-trust" };
  const actions = { click: vi.fn(), waitFor: vi.fn() };
  ctx.page.getByRole = () => actions;
  ctx.page.locator = () => ({ getByRole: () => ({ isVisible: () => false }) });
  ctx.page.request = { post: vi.fn().mockResolvedValue({ ok: () => true }) };
  const run = { ...plan("repair"), completed: 2, finished: false, shell: [] };
  ctx.script.begin = () => run;
  startRun.mockResolvedValue("repair");
  api
    .mockResolvedValueOnce(gate)
    .mockResolvedValueOnce(gate)
    .mockResolvedValueOnce(waiting)
    .mockResolvedValueOnce({ state: "running" })
    .mockImplementation(() => {
      run.completed = run.calls.length;
      run.finished = true;
      return { state: "succeeded" };
    });
  const result = await task(ctx, "repair");
  expect(result.prompts).toBe(1);
  expect(result.trustBefore).toBe(1);
  expect(actions.click).toHaveBeenCalledOnce();
  expect(ctx.page.request.post).toHaveBeenCalledExactlyOnceWith(
    "/api/coding-workbench/runtime/runs/repair/approvals",
    expect.objectContaining({
      data: {
        requestId: "permission",
        expectedRevision: 4,
        decision: "approved",
        grantScope: "once",
      },
    }),
  );
});

it.each([
  [{ state: "paused", pauseReason: "other" }, "trust"],
  [{ state: "awaiting-approval" }, "ambiguous permission"],
  [{ state: "failed" }, "early terminal"],
  [{ state: "succeeded" }, "tool sequence"],
])("stops a turn at an invalid transition %j", async (snapshot, error) => {
  startRun.mockResolvedValue("repair");
  api.mockResolvedValue(snapshot);
  await expect(task(context("lab"), "repair")).rejects.toThrow(error);
});

it("refuses a revert that did not settle on the observed revision", async () => {
  const page = {};
  api.mockResolvedValueOnce({ snapshot: { revision: 7 } });
  api.mockResolvedValueOnce({ snapshot: { state: "failed" } });
  await expect(reverse({ page }, "current", "undo")).rejects.toThrow("revert did not settle");
  expect(api).toHaveBeenLastCalledWith(
    page,
    "POST",
    "/api/coding-workbench/runtime/runs/current/revert",
    { requestId: expect.any(String), expectedRevision: 7, action: "undo" },
  );
});

it("keeps the twin's rejection when it arrives during the final snapshot", async () => {
  const ctx = context("lab");
  ctx.record = {};
  const turn = ctx.script.begin("policy");
  ctx.script.begin = () => turn;
  startRun.mockResolvedValue("policy");
  api.mockImplementation(() => {
    turn.failed = new Error("tool-result");
    return { state: "succeeded" };
  });
  await expect(task(ctx, "policy")).rejects.toThrow("tool-result");
  expect(ctx.record.probeState).toEqual({
    state: "succeeded",
    completed: 0,
    finished: false,
    approvals: 0,
  });
});
