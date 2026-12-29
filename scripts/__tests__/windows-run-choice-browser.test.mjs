import { mkdtempSync, rmSync } from "node:fs";
import { setImmediate as nextEventLoopTurn } from "node:timers/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { api, product } from "../testing/windows-run-choice/browser.mjs";

const ui = vi.hoisted(() => ({
  launch: vi.fn(),
  open: vi.fn(),
  cli: vi.fn(),
  ready: vi.fn(),
  activate: vi.fn(),
  reopen: vi.fn(),
}));
vi.mock("@playwright/test", () => ({
  chromium: { launch: ui.launch },
  expect: Object.assign(
    function assertion(value) {
      return {
        toBe: (expected) => expect(value).toBe(expected),
        toHaveCount: async (expected) => expect(await value.count()).toBe(expected),
        toBeVisible: () => expect(value.visible).toBe(true),
        toBeChecked: () => expect(value.checked).toBe(true),
        toBeHidden: () => expect(value.visible).toBe(false),
      };
    },
    { poll: (sample) => ({ toBeGreaterThan: (count) => expect(sample()).toBeGreaterThan(count) }) },
  ),
}));
vi.mock("../testing/release-lab/workbench/repository.mjs", () => ({
  openWorkbenchInformation: ui.open,
}));
vi.mock("../testing/coding-workbench-lab/wb-ui.mjs", () => ({
  openPairedWorkbench: vi.fn(),
  selectCheckout: vi.fn(),
  reopenWorkbench: ui.reopen,
}));
vi.mock("../testing/qualify-coding-workbench-customer-shape.mjs", () => ({
  reservePort: () => 12345,
  lifecycle: () => ui.cli,
  activateModel: ui.activate,
}));
vi.mock("../lib/customer-shape-evidence.mjs", () => ({
  activityLogLines: () => [],
  assertNpmRuntimeReadiness: ui.ready,
}));
vi.mock("../testing/coding-workbench-lab/lab-common.mjs", () => ({
  mintPairing: () => ({ fragment: "#paired" }),
  resolveMode: (id) => ({ id }),
  CSRF_HEADERS: {},
}));

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

function frame() {
  vi.stubGlobal("process", Object.create(process, { platform: { value: "darwin" } }));
  const radio = {
    checked: false,
    locator: () => ({
      click() {
        radio.checked = true;
      },
    }),
  };
  const group = { visible: true, getByRole: () => radio };
  const dialog = { getByRole: () => group };
  ui.open.mockResolvedValue(dialog);
  const response = { ok: () => true, json: () => ({ offered: true, choice: "standalone" }) };
  const page = {
    getByText: () => ({ count: () => 0 }),
    request: { fetch: vi.fn().mockResolvedValue(response) },
    locator: () => dialog,
    waitForResponse: () => response,
    on: vi.fn(),
    getByRole: () => ({ click: vi.fn() }),
    keyboard: {
      press() {
        group.visible = false;
      },
    },
  };
  return page;
}

it("rejects a retired public endpoint and preserves the HTTP status", async () => {
  const page = {
    request: { fetch: vi.fn().mockResolvedValue({ ok: () => false, status: () => 404 }) },
  };
  await expect(api(page, "GET", "/api/coding-workbench/windows-run-choice")).rejects.toThrow("404");
});

it("ties the supported run mode and the helper question to the launched page", async () => {
  const project = mkdtempSync(join(tmpdir(), "choice-page-"));
  const page = frame();
  const browser = { newPage: () => page, close: vi.fn() };
  ui.launch.mockResolvedValue(browser);
  try {
    const result = await product(
      {
        project,
        repo: "exercise",
        version: "2.6.7",
        mode: { id: "governed-assist" },
        stateDir: join(project, "state"),
      },
      async (ctx) => {
        const listeners = page.on.mock.calls.filter(([key]) => key === "response");
        const refusal = {
          url: () => "http://localhost/api/coding-workbench/runtime/runs",
          request: () => ({ method: () => "POST" }),
          ok: () => false,
          json: async () => ({ code: "unprotected-choice-required" }),
        };
        for (const [, listener] of listeners) listener(refusal);
        await Promise.resolve();
        return ctx.helperQuestions;
      },
    );
    expect(result.observed).toBe(1);
    expect(ui.activate).toHaveBeenCalledWith(page);
    expect(ui.ready).toHaveBeenCalled();
    expect(ui.cli.mock.calls).toEqual([["start"], ["stop"]]);
    expect(browser.close).toHaveBeenCalledOnce();
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});

async function restartWithClaim(read) {
  const project = mkdtempSync(join(tmpdir(), "choice-restart-"));
  const page = frame();
  page.getByTestId = () => ({ count: () => 0 });
  const listener = () => page.on.mock.calls[0][1];
  const claim = {
    url: () => "http://localhost/api/coding-workbench/protection-notice",
    request: () => ({ method: () => "PUT", postDataJSON: () => ({ shown: true }) }),
    ok: () => true,
  };
  ui.launch.mockResolvedValue({ newPage: () => page, close: vi.fn() });
  ui.activate.mockImplementationOnce(() => listener()({ ...claim, json: read }));
  ui.reopen.mockImplementationOnce(() =>
    listener()({ ...claim, json: async () => ({ show: false }) }),
  );
  try {
    vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
    await product(
      {
        project,
        repo: "lab",
        initial: false,
        version: "2.6.7",
        mode: { id: "governed-assist" },
        stateDir: join(project, "state"),
      },
      async () => true,
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

it("reads the restart claim before navigation can discard its body", async () => {
  const bodyRead = vi.fn();
  await restartWithClaim(async () => {
    await nextEventLoopTurn();
    bodyRead();
    return { show: false };
  });
  expect(bodyRead).toHaveBeenCalledBefore(ui.reopen);
});

it("fails closed when the notice body is lost", async () => {
  await expect(
    restartWithClaim(async () => {
      throw new Error("discarded");
    }),
  ).rejects.toThrow("notice result");
});
