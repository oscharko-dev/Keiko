// Unit tests for the upgrade lab's workspace driver (scripts/testing/upgrade-lab/adapters/
// workspace-ui.mjs, #4956). A recording fake stands in for the Playwright page: every locator chain
// becomes a readable path such as `region:Settings > button:Editor`, and the test answers the
// counts, texts and values the driver reads. The real driver runs against real Keiko versions in
// the bench's own runs; these tests pin what it concludes from what a window shows.
import { describe, expect, it, vi } from "vitest";

import * as localKnowledge from "../testing/upgrade-lab/adapters/local-knowledge-ui.mjs";
import * as modelCard from "../testing/upgrade-lab/adapters/model-card-ui.mjs";
import * as ui from "../testing/upgrade-lab/adapters/workspace-ui.mjs";

const label = (value) => (value instanceof RegExp ? value.source : String(value ?? ""));

function describeStep(method, args) {
  if (method === "getByRole") return `${args[0]}:${label(args[1]?.name)}`;
  if (method === "getByText") return `text:${label(args[0])}`;
  if (method === "filter") return `filter:${label(args[0]?.hasText)}`;
  if (method === "nth") return `nth:${String(args[0])}`;
  return method;
}

/** What Playwright throws when a wait runs out. */
function timedOut(message) {
  return Object.assign(new Error(message), { name: "TimeoutError" });
}

const TERMINAL = new Set([
  "reload",
  "click",
  "fill",
  "press",
  "focus",
  "waitFor",
  "count",
  "innerText",
  "inputValue",
  "isEnabled",
  "getAttribute",
  "evaluate",
  "evaluateAll",
]);

/** What the fake answers when the test does not: one match, no window to close, the filled value. */
/**
 * A Git window shows its picker, its Recent entries are enabled: the connect panel's heading shows
 * only when a test says so.
 */
function gitDefault(method, path) {
  if (method === "waitFor" && path.includes("heading:No repository connected"))
    return timedOut("no connect panel");
  return method === "isEnabled" ? true : undefined;
}

function defaultAnswer(method, path, args, filled) {
  if (method === "count") return path.includes("button:^Close .+ window$") ? 0 : 1;
  if (method === "inputValue") return filled ?? "0";
  if (method === "getAttribute" && path.endsWith("button:^Branch: ")) return "Branch: main";
  if (method === "getAttribute" && args[0] === "aria-selected") return "true";
  return ["innerText", "getAttribute"].includes(method) ? "" : undefined;
}

/**
 * A fake page. `answer(method, path)` returns what a terminal call resolves to; `undefined` falls
 * back to the defaults: one match for `count` (none for window close buttons), empty text.
 */
/** Runs `action` on a fake clock that a `passTime` page moves on with every wait. */
async function withPassingTime(action) {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    return await action();
  } finally {
    vi.useRealTimers();
  }
}

function fakePage(answer = () => undefined, { passTime = false } = {}) {
  const log = [];
  // A field keeps what was filled in, as the product's fields show the accepted value.
  const values = new Map();
  const resolveTerminal = (method, path, args) => {
    log.push(
      `${method} ${path}${args.length > 0 && typeof args[0] !== "object" ? ` = ${String(args[0])}` : ""}`,
    );
    const field = path.split(" > ").at(-1);
    if (method === "fill") values.set(field, args[0]);
    const given = answer(method, path, args);
    if (given instanceof Error) return Promise.reject(given);
    if (given !== undefined) return Promise.resolve(given);
    const fallback =
      gitDefault(method, path) ?? defaultAnswer(method, path, args, values.get(field));
    return fallback instanceof Error ? Promise.reject(fallback) : Promise.resolve(fallback);
  };
  let waits = 0;
  const locator = (path) =>
    new Proxy(
      {},
      {
        get: (_target, method) => {
          if (method === "then") return undefined;
          return (...args) => {
            if (TERMINAL.has(method)) return resolveTerminal(method, path, args);
            const step = describeStep(method, args);
            return locator(path === "" ? step : `${path} > ${step}`);
          };
        },
      },
    );
  const root = locator("");
  const chooser = { files: undefined, setFiles: async (files) => (chooser.files = files) };
  const page = new Proxy(
    {},
    {
      get: (_target, method) => {
        if (method === "waitForEvent") return async () => chooser;
        if (method === "keyboard") return { press: async (key) => log.push(`key ${key}`) };
        if (method === "waitForTimeout") {
          return async (ms) => {
            // A test of a wait that runs out lets the fake clock pass instead of the real one.
            if (passTime) return vi.setSystemTime(Date.now() + ms);
            waits += 1;
            // A poll that never settles fails the test at once instead of spinning for a minute.
            if (waits > 500) throw new Error("the fake page never settled");
          };
        }
        if (method === "evaluate") return (...args) => resolveTerminal("evaluate", "page", args);
        return root[method];
      },
    },
  );
  return { page, log, chooser };
}

const has = (log, fragment) => log.some((line) => line.includes(fragment));

describe("workspace windows", () => {
  it("answers the file dialog route with the bench's own files", async () => {
    const routes = new Map();
    const context = { route: async (pattern, handler) => routes.set(pattern, handler) };
    await ui.installNativeDialog(context, () => ["/w/a.md", "/w/b.md"]);
    const fulfilled = [];
    const route = { fulfill: (reply) => fulfilled.push(reply) };
    routes.get("**/api/native-file-dialog/capability")(route);
    routes.get("**/api/native-file-dialog/open")(route);
    expect(fulfilled).toEqual([
      { json: { supported: true } },
      {
        json: {
          cancelled: false,
          selections: [
            { path: "/w/a.md", kind: "file" },
            { path: "/w/b.md", kind: "file" },
          ],
        },
      },
    ]);
  });

  it("closes windows until none is left, retrying a window that moves", async () => {
    let open = 3;
    const { page, log } = fakePage((method, path) => {
      if (!path.includes("Close")) return undefined;
      if (method === "count") return open;
      if (method === "click") {
        open -= 1;
        return open === 1 ? new Error("element is not stable") : undefined;
      }
      return undefined;
    });
    await ui.closeAllWindows(page);
    expect(log.filter((line) => line.startsWith("click")).length).toBe(3);
  });

  it("closes the window on top first when a restored window lies below another", async () => {
    // Two windows restored from the last session: the first in page order is covered by the second.
    const open = new Set([0, 1]);
    const { page, log } = fakePage((method, path) => {
      if (!path.includes("Close")) return undefined;
      if (method === "count") return open.size;
      if (method !== "click") return undefined;
      const index = Number(/nth:(\d+)$/u.exec(path)?.[1]);
      if (index === 0 && open.has(1)) return new Error("another window intercepts pointer events");
      open.delete(open.size === 2 ? index : [...open][0]);
      return undefined;
    });
    await ui.closeAllWindows(page);
    expect(open.size).toBe(0);
    expect(log.filter((line) => line.startsWith("click")).map((line) => line.slice(-5))).toEqual([
      "nth:1",
      "nth:0",
    ]);
  });

  it("continues past a setup result that the dialog keeps on screen", async () => {
    let open = true;
    const { page, log } = fakePage((method, path, args) => {
      if (method === "click" && path.endsWith("button:Continue")) open = false;
      if (method === "waitFor" && args[0]?.state === "hidden" && open)
        return new Error("still open");
      return undefined;
    });
    await ui.setupGateway(page, { baseUrl: "http://127.0.0.1:9/v1", token: "t" });
    expect(has(log, "click dialog:Connect Keiko to your internal LLMs > button:Continue")).toBe(
      true,
    );
  });

  it("fills the gateway dialog and waits for the workspace", async () => {
    const { page, log } = fakePage();
    await ui.setupGateway(page, { baseUrl: "http://127.0.0.1:9/v1", token: "t" });
    await ui.waitForWorkspace(page);
    expect(
      has(
        log,
        "fill dialog:Connect Keiko to your internal LLMs > textbox:Base URL = http://127.0.0.1:9/v1",
      ),
    ).toBe(true);
    expect(has(log, "click dialog:Connect Keiko to your internal LLMs > button:Test & save")).toBe(
      true,
    );
    expect(has(log, "waitFor heading:Keiko workspace")).toBe(true);
  });
});

describe("settings", () => {
  it("seeds, reads and round-trips the server-stored editor settings", async () => {
    const { page, log } = fakePage();
    await ui.seedServerSettings(page, { fontSize: "17", tabSize: "4" });
    expect(has(log, "spinbutton:Font size = 17")).toBe(true);
    expect(await ui.readServerSettings(page)).toEqual({
      fontSize: { value: "17", scope: "user" },
      tabSize: { value: "4", scope: "user" },
    });
    expect(await ui.useServerSettings(page, { tabSize: "4" })).toBe(true);
    expect(has(log, "Tab size = 3")).toBe(true);
    expect(await ui.useServerSettings(page, { tabSize: "3" })).toBe(true);
    expect(has(log, "Tab size = 5")).toBe(true);
  });

  it("finds a store that no longer keeps the changed value", async () => {
    const { page } = fakePage((method, path) =>
      method === "inputValue" && path.includes("article:Tab size") ? "9" : undefined,
    );
    expect(await ui.useServerSettings(page, { tabSize: "4" })).toBe(false);
  });

  it("returns false when the probe is stored but restoring the seed fails", async () => {
    const filled = [];
    const readBack = [];
    const { page } = fakePage((method, path, args) => {
      if (!path.endsWith("spinbutton:Tab size")) return undefined;
      if (method === "fill") filled.push(args[0]);
      // Both edits appear in the field. The store keeps the probe when the seed is typed back.
      if (method === "inputValue" && path.includes("article:Tab size")) {
        readBack.push(filled.at(-1));
        return "3";
      }
      return undefined;
    });
    expect(await ui.useServerSettings(page, { tabSize: "4" })).toBe(false);
    expect(filled).toEqual(["3", "4"]);
    expect(readBack).toEqual(["3", "4"]);
  });

  it("puts the seeded value back even when the changed value was refused", async () => {
    const typed = [];
    const { page } = fakePage((method, path, args) => {
      if (method === "fill" && path.endsWith("spinbutton:Tab size")) typed.push(args[0]);
      // The store refuses the probe value 3 and keeps showing 4; the seeded 4 is accepted.
      if (method === "inputValue" && path.endsWith("spinbutton:Tab size")) return "4";
      return undefined;
    });
    await expect(ui.useServerSettings(page, { tabSize: "4" })).rejects.toThrow();
    expect(typed).toEqual(["3", "4"]);
  });

  it("fails when the field never shows the accepted value", async () => {
    const { page } = fakePage((method, path) =>
      method === "inputValue" && path.endsWith("spinbutton:Tab size") ? "1" : undefined,
    );
    await expect(ui.seedServerSettings(page, { fontSize: "17", tabSize: "4" })).rejects.toThrow();
  });

  it("reads a default scope when the user source is gone", async () => {
    const { page } = fakePage((method, path) =>
      method === "count" && path.includes("text:Source: user") ? 0 : undefined,
    );
    expect((await ui.readServerSettings(page)).fontSize.scope).toBe("default");
  });

  it("reloads the page and waits for the workspace before the next step", async () => {
    const { page, log } = fakePage();
    await ui.reloadWorkspace(page);
    const reload = log.findIndex((line) => line.startsWith("reload"));
    const ready = log.findIndex((line) => line.includes("heading:Keiko workspace"));
    expect(reload).toBeGreaterThanOrEqual(0);
    expect(ready).toBeGreaterThan(reload);
  });

  it("seeds and reads the browser-stored theme and grid strength", async () => {
    let light = false;
    let grid = 24;
    // Each key press moves the slider one step.
    const slider = (method) => {
      if (method === "press") grid += 4;
      return method === "inputValue" ? String(grid) : undefined;
    };
    const { page, log } = fakePage((method, path) => {
      if (path.endsWith("slider:Workspace grid strength")) return slider(method);
      if (method === "click" && path.endsWith("button:Light mode")) light = true;
      if (method === "count" && path.endsWith("button:Dark mode")) return light ? 1 : 0;
      if (method === "evaluate") return "theme-light light";
      return undefined;
    });
    await ui.seedBrowserSettings(page, { gridSteps: 2 });
    expect(
      log.filter((line) => line.startsWith("press") && line.includes("ArrowRight")),
    ).toHaveLength(2);
    expect(await ui.readBrowserSettings(page)).toEqual({ theme: "light", grid: "32" });
    expect(await ui.useBrowserSettings(page, { theme: "light" })).toBe(true);
    expect(await ui.useBrowserSettings(page, { theme: "dark" })).toBe(false);
  });

  it("fails the seed when the grid strength does not move from its default", async () => {
    const { page } = fakePage(
      (method, path) =>
        method === "inputValue" && path.endsWith("slider:Workspace grid strength")
          ? "100"
          : undefined,
      { passTime: true },
    );
    await withPassingTime(() =>
      expect(ui.seedBrowserSettings(page, { gridSteps: 4 })).rejects.toThrow(
        "the grid strength did not settle",
      ),
    );
  });

  it("reads the dark theme when no switch to dark is offered", async () => {
    const { page } = fakePage((method, path) =>
      method === "count" && path.endsWith("button:Dark mode") ? 0 : undefined,
    );
    expect((await ui.readBrowserSettings(page)).theme).toBe("dark");
  });
});

describe("model connection", () => {
  const row = "listitem: > filter:e2e-chat-model";

  it("reads a connected, active model that uses tools", async () => {
    const { page } = fakePage((method, path) =>
      method === "innerText" && path.includes(row)
        ? "e2e-chat-model\nUses tools  Active"
        : undefined,
    );
    expect(await ui.readModelConnection(page)).toEqual({
      connected: true,
      model: "e2e-chat-model",
      active: true,
      tools: true,
    });
  });

  it("reads an inactive model and a missing one", async () => {
    const inactive = fakePage((method, path) =>
      method === "innerText" && path.includes(row) ? "e2e-chat-model Not active" : undefined,
    );
    expect(await ui.readModelConnection(inactive.page)).toMatchObject({
      active: false,
      tools: false,
    });
    const none = fakePage((method, path) => {
      if (method === "waitFor" && path.includes(row)) return timedOut("not listed");
      if (method === "count" && path.includes("text:Connected")) return 0;
      return undefined;
    });
    expect(await ui.readModelConnection(none.page)).toEqual({
      connected: false,
      model: undefined,
      active: false,
      tools: false,
    });
  });

  it("waits for the Connected label, which follows the model list, and reads Configured as not connected", async () => {
    let rowRead = false;
    const late = fakePage((method, path) => {
      if (method === "innerText" && path.includes(row)) {
        rowRead = true;
        return "e2e-chat-model Uses tools Active";
      }
      // The section says "Configured" until models are listed and the readiness is known.
      if (method === "count" && path.includes("text:Connected")) return rowRead ? 1 : 0;
      if (method === "waitFor" && path.includes("text:Connected") && !rowRead)
        return timedOut("still Configured");
      return undefined;
    });
    expect((await ui.readModelConnection(late.page)).connected).toBe(true);
    const configured = fakePage((method, path) => {
      if (method === "innerText" && path.includes(row)) return "e2e-chat-model Uses tools Active";
      if (method === "waitFor" && path.includes("text:Connected")) return timedOut("Configured");
      return undefined;
    });
    expect((await ui.readModelConnection(configured.page)).connected).toBe(false);
  });

  it("activates the model again only when the button is offered", async () => {
    const offered = fakePage();
    await ui.activateModel(offered.page);
    expect(has(offered.log, "click region:^Settings(?: —|$) > first > region:Models")).toBe(true);
    const active = fakePage((method, path) =>
      method === "count" && path.includes("button:^(Activate|Check again)") ? 0 : undefined,
    );
    await ui.activateModel(active.page);
    expect(has(active.log, "Activate|Check again) > first")).toBe(false);
  });
});

const record = { turns: ["question", "answer", "next", "reply"] };

describe("chat", () => {
  it("creates a chat, attaches the file and sends every turn", async () => {
    let articles = 0;
    const { page, log, chooser } = fakePage((method, path) => {
      if (method === "count" && path.endsWith("log:Conversation > article:")) return articles;
      if (method === "click" && path.endsWith("button:Send message")) articles += 2;
      return undefined;
    });
    await ui.seedChat(page, {
      title: "Lab chat",
      attachment: "/w/notes.txt",
      turns: ["one", "two"],
      beforeFirstTurn: () => log.push("before first turn"),
    });
    // The count before the first turn is taken once the file shows as attached.
    const attached = log.findIndex(
      (line) => line.startsWith("waitFor") && line.includes("upgrade-lab-notes"),
    );
    const counted = log.indexOf("before first turn");
    const firstFill = log.findIndex(
      (line) => line.startsWith("fill") && line.includes("Chat message"),
    );
    expect(attached).toBeGreaterThan(-1);
    expect(attached).toBeLessThan(counted);
    expect(counted).toBeLessThan(firstFill);
    expect(chooser.files).toBe("/w/notes.txt");
    expect(
      log
        .filter((line) => line.startsWith("fill") && line.includes("textbox:Chat message"))
        .map((line) => line.split(" = ")[1]),
    ).toEqual(["one", "two"]);
    // Each turn waits for "Copy answer", then for the send button to read "Send message" again:
    // the answer has stopped streaming before the next turn or the window's close.
    const steps = log
      .map((line) => {
        if (line.startsWith("fill") && line.includes("textbox:Chat message")) return "fill";
        if (line.startsWith("waitFor") && line.endsWith("button:Copy answer")) return "copy";
        if (line.startsWith("waitFor") && line.endsWith("button:Send message")) return "idle";
        return undefined;
      })
      .filter(Boolean);
    expect(steps).toEqual(["fill", "copy", "idle", "fill", "copy", "idle"]);
    expect(
      has(
        log,
        "waitFor region:^Chat — Lab chat(?: —|$) > first > log:Conversation > article: > nth:3 > button:Copy answer",
      ),
    ).toBe(true);
  });

  it("reads a chat from the history and continues it", async () => {
    const after = { turns: [...record.turns, "continue", "pong"] };
    let sent = false;
    const { page } = fakePage((method, path) => {
      if (method === "evaluate" && path.endsWith("log:Conversation")) return sent ? after : record;
      if (method === "click" && path.endsWith("button:Send message")) sent = true;
      return undefined;
    });
    expect(await ui.readChat(page, { title: "Lab chat" })).toEqual({
      title: "Lab chat",
      ...record,
    });
    expect(await ui.useChat(page, { title: "Lab chat", text: "continue" })).toEqual({
      title: "Lab chat",
      ...after,
    });
  });

  it("reports a chat missing from the history, and a turn without an answer", async () => {
    const missing = fakePage((method, path) =>
      method === "waitFor" && path.includes("button:^Lab chat\\b") ? timedOut("absent") : undefined,
    );
    expect(await ui.readChat(missing.page, { title: "Lab chat" })).toBeUndefined();
    expect(await ui.useChat(missing.page, { title: "Lab chat", text: "x" })).toBeUndefined();
    const silent = fakePage((method, path) =>
      method === "evaluate" && path.endsWith("log:Conversation") ? record : undefined,
    );
    expect(await ui.useChat(silent.page, { title: "Lab chat", text: "continue" })).toBeUndefined();
  });

  it("reads a chat whose messages are gone as a chat without turns", async () => {
    const empty = fakePage((method, path) => {
      if (method === "waitFor" && path.endsWith("article: > first")) return timedOut("no turn");
      if (method === "evaluate" && path.endsWith("log:Conversation")) return { turns: [] };
      return undefined;
    });
    expect(await ui.readChat(empty.page, { title: "Lab chat" })).toEqual({
      title: "Lab chat",
      turns: [],
    });
  });

  it("proves the model connection with an answered turn in a fresh chat", async () => {
    const answered = fakePage((method) =>
      method === "evaluate" ? { turns: ["probe", "pong"] } : undefined,
    );
    expect(await ui.useModelConnection(answered.page, { title: "Probe", text: "probe" })).toBe(
      true,
    );
    const silent = fakePage((method) =>
      method === "evaluate" ? { turns: ["probe", ""] } : undefined,
    );
    expect(await ui.useModelConnection(silent.page, { title: "Probe", text: "probe" })).toBe(false);
  });
});

describe("repository", () => {
  it("adds a repository by its path", async () => {
    const { page, log } = fakePage();
    await ui.seedRepository(page, { path: "/w/sample-repo" });
    expect(has(log, "click option:Add repository")).toBe(true);
    expect(has(log, "textbox:Local repository path = /w/sample-repo")).toBe(true);
  });

  it("reads its branch and head commit and opens its file", async () => {
    const { page } = fakePage((method, path) => {
      if (method === "getAttribute" && path.endsWith("button:^Branch: ")) return "Branch: main";
      if (method === "innerText" && path.includes("list:Commit history"))
        return "init abc1234 Upgrade Lab 2026-01-01";
      return undefined;
    });
    expect(await ui.readRepository(page, { name: "sample-repo" })).toEqual({
      name: "sample-repo",
      branch: "main",
      head: "init abc1234",
    });
    expect(
      await ui.useRepository(page, { name: "sample-repo", file: "src/marker.txt", marker: "MARK" }),
    ).toBe(true);
  });

  it("reads the branch once it has loaded, and a branch that never loads as changed", async () => {
    let reads = 0;
    const loading = fakePage((method, path) => {
      if (method === "getAttribute" && path.endsWith("button:^Branch: ")) {
        reads += 1;
        return reads < 3 ? "Branch: Loading branches" : "Branch: main";
      }
      if (method === "innerText" && path.includes("list:Commit history"))
        return "init abc1234 Upgrade Lab 2026-01-01";
      return undefined;
    });
    expect(await ui.readRepository(loading.page, { name: "sample-repo" })).toMatchObject({
      branch: "main",
    });
    expect(reads).toBe(3);
    const stuck = fakePage(
      (method, path) => {
        if (method === "getAttribute" && path.endsWith("button:^Branch: "))
          return "Branch: Loading branches";
        if (method === "innerText" && path.includes("list:Commit history"))
          return "init abc1234 Upgrade Lab 2026-01-01";
        return undefined;
      },
      { passTime: true },
    );
    expect(
      await withPassingTime(() => ui.readRepository(stuck.page, { name: "sample-repo" })),
    ).toMatchObject({ branch: "Loading branches" });
  });

  it("reads a repository whose history never lists a commit as one without a head", async () => {
    const { page } = fakePage(
      (method, path) => {
        if (method === "getAttribute" && path.endsWith("button:^Branch: ")) return "Branch: main";
        if (method === "getAttribute" && path.endsWith("tab:History")) return "true";
        if (method === "waitFor" && path.includes("list:Commit history")) return timedOut("empty");
        return undefined;
      },
      { passTime: true },
    );
    expect(await withPassingTime(() => ui.readRepository(page, { name: "sample-repo" }))).toEqual({
      name: "sample-repo",
      branch: "main",
      head: "",
    });
  });

  it("reports a repository missing from the list, and a file without its marker", async () => {
    const missing = fakePage((method, path) =>
      method === "waitFor" && path.includes("option:^sample-repo,")
        ? timedOut("absent")
        : undefined,
    );
    expect(await ui.readRepository(missing.page, { name: "sample-repo" })).toBeUndefined();
    expect(
      await ui.useRepository(missing.page, {
        name: "sample-repo",
        file: "src/marker.txt",
        marker: "MARK",
      }),
    ).toBe(false);
    expect(has(missing.log, "key Escape")).toBe(true);
    const unmarked = fakePage((method, path) =>
      method === "waitFor" && path.includes("text:MARK") ? timedOut("absent") : undefined,
    );
    expect(
      await ui.useRepository(unmarked.page, {
        name: "sample-repo",
        file: "src/marker.txt",
        marker: "MARK",
      }),
    ).toBe(false);
  });
});

describe("repository on the connect panel", () => {
  // A window whose remembered repository cannot be opened shows the connect panel, no picker.
  const connectPanel = (more) => (method, path) => {
    if (method === "waitFor" && path.includes("combobox:Repository")) return timedOut("no picker");
    if (method === "waitFor" && path.includes("heading:No repository connected")) return true;
    return more(method, path);
  };
  it("adds a repository from the connect panel when the repository list is empty", async () => {
    const { page, log } = fakePage(connectPanel(() => undefined));
    await ui.seedRepository(page, { path: "/w/sample-repo" });
    expect(has(log, "click region:^Git(?: —|$) > first > button:Connect repository")).toBe(true);
    expect(has(log, "textbox:Local repository path = /w/sample-repo")).toBe(true);
    expect(has(log, "click dialog:Add repository > button:Open repository")).toBe(true);
    expect(has(log, "click option:Add repository")).toBe(false);
  });

  it("adds the repository through the picker if it replaces the panel during seeding", async () => {
    let pickerWaits = 0;
    let fallbackTimeout;
    let wallTime = 500_000;
    const wallClock = vi.spyOn(Date, "now").mockImplementation(() => wallTime);
    const { page, log } = fakePage((method, path, args) => {
      if (method === "waitFor" && path.includes("heading:No repository connected")) return true;
      if (method === "waitFor" && path.includes("combobox:Repository")) {
        pickerWaits += 1;
        if (pickerWaits <= 2) return timedOut("picker still absent");
        fallbackTimeout = args[0].timeout;
      }
      if (method === "click" && path.includes("button:Connect repository")) {
        wallTime -= 120_000;
        return timedOut("the picker replaced the connect panel");
      }
      return undefined;
    });
    try {
      await ui.seedRepository(page, { path: "/w/sample-repo" });
      expect(fallbackTimeout).toBeLessThanOrEqual(60_000);
    } finally {
      wallClock.mockRestore();
    }
    expect(has(log, "click option:Add repository")).toBe(true);
    expect(has(log, "click dialog:Add repository > button:Open repository")).toBe(true);
  });

  it("takes the picker that replaces the panel a fresh window shows while it loads", async () => {
    const timer = vi.spyOn(globalThis, "setTimeout");
    const picker = Promise.withResolvers();
    const waitingAfterLoad = Promise.withResolvers();
    let listLoaded = false;
    const { page, log } = fakePage((method, path) => {
      if (method === "waitFor" && path.includes("heading:No repository connected")) return true;
      if (method === "waitFor" && path.includes("text:Loading repositories…")) {
        listLoaded = true;
        return true;
      }
      if (method === "waitFor" && path.includes("combobox:Repository")) {
        if (listLoaded) waitingAfterLoad.resolve();
        return picker.promise;
      }
      if (method === "innerText" && path.includes("list:Commit history"))
        return "init abc1234 Upgrade Lab 2026-01-01";
      return undefined;
    });
    const clicked = (fragment) =>
      log.some((line) => line.startsWith("click ") && line.includes(fragment));
    try {
      const read = ui.readRepository(page, { name: "sample-repo" });
      await Promise.race([waitingAfterLoad.promise, read]);
      const clickedEarly = clicked("combobox:Repository");
      picker.resolve(true);
      await expect(read).resolves.toEqual({
        name: "sample-repo",
        branch: "main",
        head: "init abc1234",
      });
      expect(clickedEarly).toBe(false);
      expect(timer).not.toHaveBeenCalled();
    } finally {
      timer.mockRestore();
    }
    expect(clicked("combobox:Repository")).toBe(true);
    expect(clicked("button:^sample-repo")).toBe(false);
    expect(has(log, "waitFor region:^Git(?: —|$) > first > text:Loading repositories…")).toBe(true);
  });

  it("opens the repository from the Recent list and reads it", async () => {
    const { page, log } = fakePage(
      connectPanel((method, path) => {
        if (method === "innerText" && path.includes("list:Commit history"))
          return "init abc1234 Upgrade Lab 2026-01-01";
        return undefined;
      }),
    );
    expect(await ui.readRepository(page, { name: "sample-repo" })).toEqual({
      name: "sample-repo",
      branch: "main",
      head: "init abc1234",
    });
    const clicked = (fragment) =>
      log.some((line) => line.startsWith("click ") && line.includes(fragment));
    expect(clicked("button:^sample-repo\\s")).toBe(true);
    expect(clicked("combobox:Repository")).toBe(false);
  });

  it("reports a repository the Recent list lacks, or that does not open, as missing", async () => {
    const absent = fakePage(
      connectPanel((method, path) =>
        method === "waitFor" && path.includes("button:^sample-repo")
          ? timedOut("absent")
          : undefined,
      ),
    );
    expect(await ui.readRepository(absent.page, { name: "sample-repo" })).toBeUndefined();
    const unavailable = fakePage(
      connectPanel((method, path) =>
        method === "waitFor" && path.endsWith("button:^Branch: ") ? timedOut("closed") : undefined,
      ),
    );
    expect(await ui.readRepository(unavailable.page, { name: "sample-repo" })).toBeUndefined();
    // An unavailable entry is a disabled button: Playwright's click would wait for it until timeout.
    const disabled = fakePage(
      connectPanel((method, path) => {
        if (method === "isEnabled" && path.includes("button:^sample-repo")) return false;
        if (method === "click" && path.includes("button:^sample-repo"))
          return new Error("the click waits for an enabled button");
        return undefined;
      }),
    );
    expect(await ui.readRepository(disabled.page, { name: "sample-repo" })).toBeUndefined();
  });

  it("reports a repository the picker lists as unavailable as missing, without clicking it", async () => {
    const { page, log } = fakePage((method, path) => {
      if (method === "isEnabled" && path.includes("option:^sample-repo,")) return false;
      if (method === "click" && path.includes("option:^sample-repo,"))
        return new Error("the click waits for an enabled option");
      return undefined;
    });
    expect(await ui.readRepository(page, { name: "sample-repo" })).toBeUndefined();
    expect(log).toContain("key Escape");
  });

  it("cannot read a Git window that shows neither the picker nor the connect panel", async () => {
    const { page } = fakePage((method, path) =>
      method === "waitFor" && /combobox:Repository|heading:No repository connected/u.test(path)
        ? timedOut("nothing")
        : undefined,
    );
    await expect(ui.readRepository(page, { name: "sample-repo" })).rejects.toThrow();
  });
});

describe("Knowledge Pod", () => {
  it("creates a pod and adds its documents through the file dialog", async () => {
    const { page, log } = fakePage();
    await ui.seedPod(page, { name: "Lab pod", documents: 3 });
    expect(has(log, "textbox:^(Name|Knowledge Pod display name)$ = Lab pod")).toBe(true);
    expect(has(log, "click menuitem:Files…")).toBe(true);
    expect(has(log, "text:^Ready · 3 documents")).toBe(true);
  });

  it("reads how many documents are ready and asks it in a chat", async () => {
    const { page, log } = fakePage((method, path) => {
      if (method === "innerText" && path.includes("text:^(Ready|Empty|Needs)"))
        return "Ready · 3 documents · processed today";
      if (method === "innerText" && path.includes("filter:Knowledge evidence"))
        return "Knowledge evidence 0 citations · 3 / 16 references";
      return undefined;
    });
    expect(await ui.readPod(page, { name: "Lab pod" })).toEqual({ name: "Lab pod", documents: 3 });
    expect(await ui.usePod(page, { name: "Lab pod", question: "q" })).toEqual({
      answered: true,
      references: 3,
    });
    // The question goes out only once the Pod's pill offers to disconnect it from the chat.
    const pill = log.findIndex(
      (line) => line.startsWith("waitFor") && line.includes("button:Disconnect Lab pod from chat"),
    );
    const question = log.findIndex(
      (line) => line.startsWith("fill") && line.includes("textbox:Chat message"),
    );
    expect(pill).toBeGreaterThan(-1);
    expect(pill).toBeLessThan(question);
  });

  it("counts no documents for a pod that is not ready", async () => {
    const { page } = fakePage((method, path) =>
      method === "innerText" && path.includes("text:^(Ready|Empty|Needs)")
        ? "Needs attention · 2 failed"
        : undefined,
    );
    expect(await ui.readPod(page, { name: "Lab pod" })).toEqual({ name: "Lab pod", documents: 0 });
  });

  it("counts no documents for a pod that never settles", async () => {
    const { page } = fakePage((method, path) =>
      method === "waitFor" && path.includes("text:^(Ready|Empty|Needs)")
        ? timedOut("still processing")
        : undefined,
    );
    expect(await ui.readPod(page, { name: "Lab pod" })).toEqual({ name: "Lab pod", documents: 0 });
  });

  it("reports a missing pod and an answer without evidence", async () => {
    const missing = fakePage((method, path) =>
      method === "waitFor" && path.endsWith("button:Open Knowledge Pod Lab pod")
        ? timedOut("not listed")
        : undefined,
    );
    expect(await ui.readPod(missing.page, { name: "Lab pod" })).toBeUndefined();
    expect(await ui.usePod(missing.page, { name: "Lab pod", question: "q" })).toEqual({
      answered: false,
      references: 0,
    });
    // The evidence would name references, but it never appears: the answer has none.
    const bare = fakePage((method, path) => {
      if (method === "waitFor" && path.includes("filter:Knowledge evidence"))
        return timedOut("none");
      if (method === "innerText" && path.includes("filter:Knowledge evidence"))
        return "Knowledge evidence 0 citations · 3 / 16 references";
      return undefined;
    });
    expect(await ui.usePod(bare.page, { name: "Lab pod", question: "q" })).toEqual({
      answered: true,
      references: 0,
    });
    // Evidence that names no references counts none either.
    const unnamed = fakePage((method, path) =>
      method === "innerText" && path.includes("filter:Knowledge evidence")
        ? "Knowledge evidence 2 citations"
        : undefined,
    );
    expect(await ui.usePod(unnamed.page, { name: "Lab pod", question: "q" })).toEqual({
      answered: true,
      references: 0,
    });
  });
});

describe("Knowledge Pod in the Local Knowledge window (1.5.15 to 1.6.x)", () => {
  const INDEX = "region:Index status";

  it("creates a pod, connects its folder and waits until every document is indexed", async () => {
    let polls = 0;
    const { page, log } = fakePage((method, path) => {
      if (method === "count" && path.endsWith("button:Back to Knowledge Pods")) return 1;
      if (method === "innerText" && path.endsWith(INDEX)) {
        polls += 1;
        return polls < 3 ? "Indexed documents 1 / 3" : "Indexed documents 3 / 3";
      }
      return undefined;
    });
    await localKnowledge.seedPod(page, { name: "Lab pod", documents: 3, folder: "D:\\w\\pods" });
    expect(
      has(log, "click region:^Local Knowledge(?: —|$) > first > button:Back to Knowledge Pods"),
    ).toBe(true);
    expect(has(log, "textbox:Knowledge Pod display name = Lab pod")).toBe(true);
    expect(has(log, "textbox:Source path = D:\\w\\pods")).toBe(true);
    expect(has(log, "first > button:Index this Knowledge Pod now")).toBe(true);
    expect(polls).toBe(3);
  });

  it("reads how many documents the pod has indexed from its details", async () => {
    let shown = false;
    const { page, log } = fakePage((method, path) => {
      if (method === "count" && path.endsWith("button:Back to Knowledge Pods")) return 0;
      if (method === "count" && path.endsWith(INDEX)) {
        const answer = shown ? 1 : 0;
        shown = true;
        return answer;
      }
      if (method === "innerText" && path.endsWith(INDEX))
        return "Latest run Indexed documents 3 / 3";
      return undefined;
    });
    expect(await localKnowledge.readPod(page, { name: "Lab pod" })).toEqual({
      name: "Lab pod",
      documents: 3,
    });
    expect(has(log, "click menuitem:Open details for Knowledge Pod Lab pod")).toBe(true);
  });

  it("keeps polling while the index status shows no count, and reports a missing pod", async () => {
    let reads = 0;
    const { page } = fakePage((method, path) => {
      if (method === "count" && path.endsWith("button:Back to Knowledge Pods")) return 0;
      if (method === "innerText" && path.endsWith(INDEX)) {
        reads += 1;
        return reads === 1 ? "No job recorded" : "Indexed documents 2 / 3";
      }
      return undefined;
    });
    expect(await localKnowledge.readPod(page, { name: "Lab pod" })).toEqual({
      name: "Lab pod",
      documents: 2,
    });
    const missing = fakePage((method, path) => {
      if (method === "count" && path.endsWith("button:Back to Knowledge Pods")) return 0;
      if (method === "waitFor" && path.endsWith("button:Actions for Knowledge Pod Lab pod"))
        return timedOut("not listed");
      return undefined;
    });
    expect(await localKnowledge.readPod(missing.page, { name: "Lab pod" })).toBeUndefined();
  });
});

describe("gateway setup", () => {
  it("sees the setup dialog, and nothing when it does not show", async () => {
    expect(await ui.gatewaySetupShown(fakePage(() => undefined).page)).toBe(true);
    const workspace = fakePage((method, path) =>
      method === "waitFor" && path.includes("dialog:") ? timedOut("no dialog") : undefined,
    );
    expect(await ui.gatewaySetupShown(workspace.page)).toBe(false);
  });
});

describe("presence", () => {
  it("answers false when the wait runs out and throws when the page broke", async () => {
    const locator = (error) => ({ waitFor: async () => Promise.reject(error) });
    expect(await ui.appears(locator(timedOut("absent")))).toBe(false);
    expect(await ui.appears({ waitFor: async () => undefined })).toBe(true);
    await expect(ui.appears(locator(new Error("Target page has been closed")))).rejects.toThrow(
      "Target page has been closed",
    );
  });
});

describe("model connection on the gateway card (1.5.15)", () => {
  it("reads connected, the chat model, its activation and its tools from the card", async () => {
    const { page, log } = fakePage();
    expect(await modelCard.readModelConnection(page)).toEqual({
      connected: true,
      model: "e2e-chat-model",
      active: true,
      tools: true,
    });
    expect(has(log, "click region:^Settings(?: —|$) > first > button:Models")).toBe(true);
    expect(
      has(
        log,
        "waitFor region:^Settings(?: —|$) > first > status:Model eligibility: Activated > first",
      ),
    ).toBe(true);
  });

  it("reads a card without the chat model, and an inactive model without tools", async () => {
    const without = fakePage((method, path) =>
      method === "waitFor" && path.includes("text:e2e-chat-model") ? timedOut("absent") : undefined,
    );
    expect(await modelCard.readModelConnection(without.page)).toEqual({
      connected: true,
      model: undefined,
      active: false,
      tools: false,
    });
    const inactive = fakePage((method, path) => {
      if (method !== "waitFor") return undefined;
      if (path.includes("status:Model eligibility: Activated")) return timedOut("absent");
      if (path.includes("text:^tools yes\\b")) return timedOut("absent");
      if (path.includes("text:^Gateway connected$")) return timedOut("absent");
      return undefined;
    });
    expect(await modelCard.readModelConnection(inactive.page)).toEqual({
      connected: false,
      model: "e2e-chat-model",
      active: false,
      tools: false,
    });
  });
});
