// Tests for what the Coding Workbench live-lab drivers do on the operator's behalf: the approval
// policy applied to the two gates of a run (shared by wb-run.mjs and wb-ui.mjs), the poll loop of
// wb-run.mjs and the buttons of wb-ui.mjs (permissions, the package-script trust pause and the
// change review of Ask for approval) against fakes, the checkout every run starts with (the lab
// copy is registered as a project, selected as the workspace, and a run never starts when the dev
// server refuses it), and the pairing helpers of lab-common.mjs (a minted attestation is checked
// with the product's own pairing port, and the HTTP session against a stubbed fetch). Nothing here
// talks to a dev server: its two checkout routes are modelled by `devServer` below.

import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import * as sessionContracts from "../../packages/keiko-contracts/dist/coding-app-session.js";
import * as launcherPairing from "../../packages/keiko-server/dist/coding-app-session/launcherSessionPairingPort.js";
import * as sessionCookies from "../../packages/keiko-server/dist/coding-app-session/sessionCookie.js";
import {
  CSRF_HEADERS,
  OWN_CONNECTION,
  OWN_CONNECTION_CSRF_HEADERS,
  LAB_COMMANDS,
  LAB_REPOSITORY_NAME,
  LabRequestDeadlineError,
  MODES,
  REPO_ROOT,
  UsageError,
  gateActions,
  importBuilt,
  mintPairing,
  openApiSession,
  runMain,
} from "../testing/coding-workbench-lab/lab-common.mjs";
import { applyTrust } from "../testing/coding-workbench-lab/wb-trust.mjs";
import {
  operateRun as operateApiRun,
  selectCheckout as selectApiCheckout,
  watchRun,
  watchRunWithCleanup,
} from "../testing/coding-workbench-lab/wb-run.mjs";
import {
  answerGates,
  SCRIPT_TRUST_BUTTON,
  chooseOption,
  describeSchedules,
  isWhollyVisible,
  operateRun as operateUiRun,
  readSchedules,
  seedWorkbenchWindow,
  scheduleOptions,
  selectCheckout as selectUiCheckout,
  startRun as startUiRun,
  switchJiraPodOn,
} from "../testing/coding-workbench-lab/wb-ui.mjs";

const TEMP_PATHS = [];

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  process.exitCode = undefined;
  while (TEMP_PATHS.length > 0) {
    rmSync(TEMP_PATHS.pop(), { recursive: true, force: true });
  }
});

const RUNNING = { state: "running", revision: 1 };
const awaiting = (requestId, revision = 2) => ({
  state: "awaiting-approval",
  revision,
  pendingPermission: { requestId, kind: "command-execution" },
});
const PAUSED = { state: "paused", revision: 3 };
const DONE = { state: "succeeded", revision: 9 };

describe("gateActions: the approval policy applied to the gates of a run", () => {
  it("answers nothing under ask, whatever the run waits for", () => {
    const decided = new Set();
    for (const snapshot of [RUNNING, PAUSED, awaiting("permission-1"), DONE]) {
      expect(gateActions(snapshot, "ask", decided)).toEqual([]);
    }
    expect(decided.size).toBe(0);
  });

  it("approves a pending permission once under all, and allows package scripts only then", () => {
    const decided = new Set();
    expect(gateActions(awaiting("permission-1"), "all", decided)).toEqual([
      { kind: "permission", requestId: "permission-1", decision: "approved" },
    ]);
    expect(gateActions(PAUSED, "all", decided)).toEqual([{ kind: "allow-package-scripts" }]);
  });

  it("denies a pending permission under none and never allows package scripts", () => {
    const decided = new Set();
    expect(gateActions(awaiting("permission-1"), "none", decided)).toEqual([
      { kind: "permission", requestId: "permission-1", decision: "denied" },
    ]);
    expect(gateActions(PAUSED, "none", decided)).toEqual([]);
  });

  it("answers each permission request once, and a new request again", () => {
    const decided = new Set();
    expect(gateActions(awaiting("permission-1"), "all", decided)).toHaveLength(1);
    expect(gateActions(awaiting("permission-1", 4), "all", decided)).toEqual([]);
    expect(gateActions(awaiting("permission-2", 5), "all", decided)).toHaveLength(1);
    expect([...decided]).toEqual(["permission-1", "permission-2"]);
  });

  it("does nothing for a run that is running, done, or waiting without a request", () => {
    const decided = new Set();
    for (const snapshot of [
      RUNNING,
      DONE,
      { state: "awaiting-approval", revision: 2 },
      { state: "running", revision: 2, pendingPermission: { requestId: "permission-1" } },
    ]) {
      expect(gateActions(snapshot, "all", decided)).toEqual([]);
    }
  });
});

/** A dev-server session that answers the polls of a run from a script and records every call. */
function scriptedSession(snapshots) {
  const calls = [];
  let poll = 0;
  return {
    calls,
    request(method, path, body) {
      calls.push({ method, path, body });
      if (method === "GET" && path.endsWith("/runs/run-1")) {
        const snapshot = snapshots[Math.min(poll, snapshots.length - 1)];
        poll += 1;
        return Promise.resolve({ status: 200, json: { snapshot } });
      }
      if (path.endsWith("/approval-review")) {
        return Promise.resolve({ status: 200, json: { command: {}, diff: {} } });
      }
      if (path.endsWith("/approvals")) return Promise.resolve({ status: 200, json: {} });
      return Promise.reject(new Error(`unexpected request ${method} ${path}`));
    },
  };
}

const posts = (session) => session.calls.filter((call) => call.method === "POST");

describe("wb-run.mjs: the poll loop", () => {
  const sequence = [
    RUNNING,
    awaiting("permission-1"),
    awaiting("permission-1"),
    awaiting("permission-2", 4),
    DONE,
  ];
  const options = (approve) => ({
    approve,
    deadline: Number.POSITIVE_INFINITY,
    wait: () => Promise.resolve(),
    now: () => 0,
  });

  it("approves each request once under all, with the revision it was shown at", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const session = scriptedSession(sequence);
    const last = await watchRun(session, "run-1", options("all"));
    expect(last).toBe(DONE);
    expect(posts(session).map((call) => call.body)).toEqual([
      { requestId: "permission-1", expectedRevision: 2, decision: "approved", grantScope: "once" },
      { requestId: "permission-2", expectedRevision: 4, decision: "approved", grantScope: "once" },
    ]);
    expect(posts(session).every((call) => call.path.endsWith("/runs/run-1/approvals"))).toBe(true);
  });

  it("denies under none", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const session = scriptedSession(sequence);
    await watchRun(session, "run-1", options("none"));
    // The server refuses a denial that names a scope, and the run then waits until its deadline.
    expect(posts(session).map((call) => call.body)).toEqual([
      { requestId: "permission-1", expectedRevision: 2, decision: "denied" },
      { requestId: "permission-2", expectedRevision: 4, decision: "denied" },
    ]);
  });

  it("reads the request and posts nothing under ask: a person decides", async () => {
    const print = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const session = scriptedSession(sequence);
    await watchRun(session, "run-1", options("ask"));
    expect(posts(session)).toEqual([]);
    const reviews = session.calls.filter((call) => call.path.endsWith("/approval-review"));
    expect(reviews).toHaveLength(2);
    const lines = print.mock.calls.map((call) => String(call[1]));
    expect(lines.filter((line) => line === "approval requested:")).toHaveLength(2);
  });

  it("says once that it cannot answer the package-script trust pause, and never grants it", async () => {
    const print = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const session = scriptedSession([RUNNING, PAUSED, PAUSED, PAUSED, DONE]);
    await watchRun(session, "run-1", options("all"));
    expect(posts(session)).toEqual([]);
    const notices = print.mock.calls.filter((call) => /cannot answer it/u.test(String(call[1])));
    expect(notices).toHaveLength(1);
  });

  it("stops at the deadline with the last snapshot it saw", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const session = scriptedSession([RUNNING]);
    const request = vi.spyOn(session, "request");
    let clock = 0;
    const last = await watchRun(session, "run-1", {
      approve: "none",
      deadline: 8_000,
      wait: (ms) => {
        clock += ms;
        return Promise.resolve();
      },
      now: () => clock,
    });
    expect(last).toBe(RUNNING);
    expect(session.calls.filter((call) => call.method === "GET")).toHaveLength(3);
    expect(request.mock.calls.map((call) => call[3]?.timeoutMs)).toEqual([8_000, 5_000, 2_000]);
  });

  it("returns nothing when the deadline has already passed", async () => {
    const session = scriptedSession([RUNNING]);
    await expect(
      watchRun(session, "run-1", {
        approve: "all",
        deadline: 0,
        wait: () => Promise.resolve(),
        now: () => 1,
      }),
    ).resolves.toBeUndefined();
    expect(session.calls).toEqual([]);
  });

  it("expires a status request in flight and ignores a late successful answer", async () => {
    vi.useFakeTimers();
    try {
      let respond;
      const session = {
        request: vi.fn(
          () =>
            new Promise((resolve) => {
              respond = resolve;
            }),
        ),
      };
      const then = vi.fn();
      const run = watchRun(session, "run-1", { approve: "none", deadline: Date.now() + 40 });
      void run.then(then);
      await vi.advanceTimersByTimeAsync(40);
      const settledAtExpiry = then.mock.calls.length;
      respond({ status: 200, json: { snapshot: DONE } });
      await expect(run).resolves.toBeUndefined();
      expect(settledAtExpiry).toBe(1);
      const options = session.request.mock.calls[0]?.[3];
      expect(options?.timeoutMs).toBe(40);
      expect(options?.signal.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("tries Stop after a stalled poll with its own deadline and never waits past it", async () => {
    vi.useFakeTimers();
    try {
      const session = { request: vi.fn(() => new Promise(() => undefined)) };
      const run = watchRunWithCleanup(session, "run-1", {
        approve: "none",
        deadline: Date.now() + 40,
      }).catch((error) => error);

      await vi.advanceTimersByTimeAsync(40);
      const [poll, stop] = session.request.mock.calls;
      expect(poll[3].signal.aborted).toBe(true);
      expect(stop).toEqual([
        "POST",
        "/api/coding-workbench/runtime/runs/run-1/stop",
        { requestId: "run-1" },
        { signal: expect.any(globalThis.AbortSignal), timeoutMs: 15_000 },
      ]);
      expect(stop[3].signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(await run).toBeInstanceOf(LabRequestDeadlineError);
      expect(stop[3].signal.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

/** A text has to match exactly; Playwright refuses a pattern with a single apostrophe at run time. */
function buttonName({ name, exact }) {
  if (typeof name === "string") {
    expect(exact).toBe(true);
    return name;
  }
  return name.source;
}

/**
 * A Playwright page that shows only the buttons named in `visible` (by the source of their pattern)
 * and whose change-review panel is as `review` says (`visible`, and `enabled` for its buttons).
 * `buttons` locks the named buttons (`enabled: false`) or lets every look at them fail (`error`).
 */
function fakePage(visible = [], review = {}, buttons = {}) {
  const clicks = [];
  const apiPosts = [];
  const panels = [];
  const reviewButtons = [];
  return {
    clicks,
    apiPosts,
    panels,
    reviewButtons,
    locator(selector) {
      panels.push(selector);
      return {
        isVisible: () => Promise.resolve(review.visible === true),
        getByRole: (role, options) => {
          reviewButtons.push({ role, ...options });
          return {
            isEnabled: () => Promise.resolve(review.enabled === true),
            evaluate: () => Promise.resolve(true),
            click: () => {
              clicks.push(options.name);
              return Promise.resolve();
            },
          };
        },
      };
    },
    getByRole(role, options) {
      expect(role).toBe("button");
      const name = buttonName(options);
      return {
        first: () => ({
          waitFor: () =>
            visible.includes(name) ? Promise.resolve() : Promise.reject(new Error("Timeout")),
          isVisible: () =>
            buttons.error ? Promise.reject(buttons.error) : Promise.resolve(visible.includes(name)),
          isEnabled: () =>
            buttons.error
              ? Promise.reject(buttons.error)
              : Promise.resolve(visible.includes(name) && buttons.enabled !== false),
          textContent: () => Promise.resolve(`button ${name}`),
          evaluate: () => Promise.resolve(true),
          click: () => {
            clicks.push(name);
            return Promise.resolve();
          },
        }),
      };
    },
    request: {
      post: (url, options) => {
        apiPosts.push({ url, options });
        return Promise.resolve({ status: () => 200 });
      },
    },
  };
}

describe("wb-ui.mjs: the gates of a run in the Workbench", () => {
  const gates = (approve) => ({ approve, decided: new Set() });
  const APPROVE = String.raw`^(Approve|Allow|Apply)`;
  const DENY = String.raw`^(Deny|Reject)`;
  const ALLOW_SCRIPTS = SCRIPT_TRUST_BUTTON;

  it("knows the name that the window gives the decision about package scripts", () => {
    const texts = readFileSync(
      "packages/keiko-ui/src/app/components/desktop/widgets/coding-workbench/coding-workbench-i18n.en.ts",
      "utf8",
    );
    const [, name] = /"codingWorkbench\.trust\.allow": "([^"]+)"/u.exec(texts);
    expect(name).toBe(SCRIPT_TRUST_BUTTON);
  });

  it("touches nothing under ask", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const page = fakePage([APPROVE, DENY, ALLOW_SCRIPTS]);
    await answerGates(page, "run-1", awaiting("permission-1"), gates("ask"));
    await answerGates(page, "run-1", PAUSED, gates("ask"));
    expect(page.clicks).toEqual([]);
    expect(page.apiPosts).toEqual([]);
  });

  it("clicks the approve button under all, and the one to allow package scripts while paused", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const page = fakePage([APPROVE, ALLOW_SCRIPTS]);
    await answerGates(page, "run-1", awaiting("permission-1"), gates("all"));
    await answerGates(page, "run-1", PAUSED, gates("all"));
    expect(page.clicks).toEqual([APPROVE, ALLOW_SCRIPTS]);
    expect(page.apiPosts).toEqual([]);
  });

  it("tells before each click whether a person saw the button, and names a missing one", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const look = vi.fn();
    const watched = { ...gates("all"), look };
    const page = fakePage([APPROVE, ALLOW_SCRIPTS]);
    look.mockImplementationOnce(() => expect(page.clicks).toEqual([]));
    await answerGates(page, "run-1", awaiting("permission-1"), watched);
    await answerGates(page, "run-1", PAUSED, watched);
    await answerGates(fakePage([]), "run-1", awaiting("permission-2"), watched);
    const review = { visible: true, enabled: true };
    await answerGates(fakePage([], review), "run-1", { state: "running" }, watched);
    expect(look.mock.calls.map(([seen]) => seen)).toEqual([
      { button: `button ${APPROVE}`, inSight: true },
      { button: `button ${ALLOW_SCRIPTS}`, inSight: true },
      { button: "none for the approval", inSight: false },
      { button: "Apply change", inSight: true },
    ]);
  });

  it("leaves the trust button alone while the window has it locked", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const page = fakePage([ALLOW_SCRIPTS], {}, { enabled: false });
    await answerGates(page, "run-1", PAUSED, gates("all"));
    expect(page.clicks).toEqual([]);
  });

  it("reads a window that is being replaced as empty, but never hides a name it cannot look for", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const replaced = fakePage([ALLOW_SCRIPTS], {}, { error: new Error("Target page was closed") });
    await answerGates(replaced, "run-1", PAUSED, gates("all"));
    expect(replaced.clicks).toEqual([]);
    const unreadable = new Error("Error while parsing selector `button[name=/^it's$/u]`");
    for (const snapshot of [PAUSED, awaiting("permission-1")]) {
      const page = fakePage([], {}, { error: unreadable });
      await expect(answerGates(page, "run-1", snapshot, gates("all"))).rejects.toThrow(unreadable);
    }
  });

  it("falls back to the API with the same decision when the button is not on screen", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const page = fakePage([]);
    await answerGates(page, "run-1", awaiting("permission-1", 7), gates("all"));
    expect(page.clicks).toEqual([]);
    expect(page.apiPosts).toEqual([
      {
        url: "/api/coding-workbench/runtime/runs/run-1/approvals",
        options: {
          headers: OWN_CONNECTION_CSRF_HEADERS,
          data: {
            requestId: "permission-1",
            expectedRevision: 7,
            decision: "approved",
            grantScope: "once",
          },
        },
      },
    ]);
  });

  it("clicks deny under none, never allows package scripts, and denies through the API without the button", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const page = fakePage([DENY, ALLOW_SCRIPTS]);
    await answerGates(page, "run-1", awaiting("permission-1"), gates("none"));
    await answerGates(page, "run-1", PAUSED, gates("none"));
    expect(page.clicks).toEqual([DENY]);
    const bare = fakePage([]);
    await answerGates(bare, "run-1", awaiting("permission-2"), gates("none"));
    expect(bare.apiPosts[0].options.data).toEqual({
      ...{ requestId: "permission-2", expectedRevision: 2, decision: "denied" },
    });
  });

  it("answers one request once even though the poll sees it again", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const page = fakePage([APPROVE]);
    const state = gates("all");
    await answerGates(page, "run-1", awaiting("permission-1"), state);
    await answerGates(page, "run-1", awaiting("permission-1", 3), state);
    expect(page.clicks).toEqual([APPROVE]);
  });
});

describe("wb-ui.mjs: switching the Jira Pod on in the Connectors menu (#4359)", () => {
  // The Connectors menu replaced the "Jira Pod for this run" select: one switch per Pod, found by
  // the Pod's own name. The fake models exactly that menu.
  function connectorsPage(pods) {
    const state = new Map(pods.map(({ name, on }) => [name, on]));
    const events = [];
    const toggleOf = (xpath) => {
      const name = /normalize-space\(text\(\)\)="([^"]*)"/u.exec(xpath)?.[1];
      return {
        first: () => ({
          count: async () => (state.has(name) ? 1 : 0),
          getAttribute: async () => String(state.get(name)),
          click: async () => {
            state.set(name, !state.get(name));
            events.push(`toggle ${name}`);
          },
        }),
      };
    };
    const page = {
      locator: (selector) =>
        selector.startsWith("button")
          ? {
              last: () => ({
                click: async () => {
                  events.push("open");
                },
              }),
            }
          : { locator: (xpath) => toggleOf(xpath) },
      keyboard: {
        press: async (key) => {
          events.push(key);
        },
      },
    };
    return { page, events, state };
  }

  it("opens Connectors, turns the named Pod on and closes the menu", async () => {
    const { page, events, state } = connectorsPage([
      { name: "Lab Pod", on: false },
      { name: "Lab Pod 2", on: false },
    ]);
    await switchJiraPodOn(page, "Lab Pod");
    expect(events).toEqual(["open", "toggle Lab Pod", "Escape"]);
    expect(state.get("Lab Pod")).toBe(true);
    expect(state.get("Lab Pod 2")).toBe(false);
  });

  it("leaves a Pod that is already on alone", async () => {
    const { page, events } = connectorsPage([{ name: "Lab Pod", on: true }]);
    await switchJiraPodOn(page, "Lab Pod");
    expect(events).toEqual(["open", "Escape"]);
  });

  it("stops the lab when no Pod carries the name, instead of running without Jira", async () => {
    const { page, events } = connectorsPage([{ name: "Another Pod", on: false }]);
    await expect(switchJiraPodOn(page, "Lab Pod")).rejects.toThrow(
      /no Jira Pod is named "Lab Pod"/u,
    );
    expect(events).toEqual(["open"]);
  });
});

describe("wb-ui.mjs: choosing an option of a Workbench select", () => {
  // A KeikoSelect option renders its label and its description in separate elements; the accessible
  // name joins them, so a prefix match on the name could choose a longer near-match.
  function selectPage(labels, { offeredFrom = 0, emptyReads = 0 } = {}) {
    const clicked = [];
    const escapes = [];
    let opened = 0;
    let reads = 0;
    const option = (label) => ({
      locator: () => ({ allTextContents: async () => [label] }),
      click: async () => {
        clicked.push(label);
      },
    });
    // The requested labels are offered only from the `offeredFrom`-th opening on (0 = at once), as
    // a model returns to the select after its readiness re-probe.
    // The first `emptyReads` counts after each opening see the list the picker empties while it
    // re-reads the catalog.
    const offered = () => (opened > offeredFrom ? labels : labels.slice(0, 1));
    const counted = () => {
      reads += 1;
      return reads <= emptyReads ? 0 : offered().length;
    };
    const page = {
      getByRole: (role) =>
        role === "combobox"
          ? {
              click: async () => {
                opened += 1;
                reads = 0;
              },
            }
          : { count: async () => counted(), nth: (index) => option(offered()[index]) },
      keyboard: {
        press: async (key) => {
          escapes.push(key);
        },
      },
    };
    return { page, clicked, escapes, opened: () => opened };
  }

  it("chooses the option whose label is exactly the requested one", async () => {
    const { page, clicked } = selectPage(["Jira: none", "Jira: Lab Pod 2", "Jira: Lab Pod"]);
    await chooseOption(page, "Jira Pod for this run", "Jira: Lab Pod");
    expect(clicked).toEqual(["Jira: Lab Pod"]);
  });

  it("refuses a Pod that is offered only as a longer near-match, at once and clicking nothing", async () => {
    const { page, clicked, opened } = selectPage(["Jira: none", "Jira: Lab Podcast"]);
    await expect(chooseOption(page, "Jira Pod for this run", "Jira: Lab Pod")).rejects.toThrow(
      /no option is labelled "Jira: Lab Pod"/u,
    );
    expect(clicked).toEqual([]);
    // Only the model select waits for a readiness re-probe; this select was opened exactly once.
    expect(opened()).toBe(1);
  });

  it("waits for a model that returns to the select after its readiness re-probe", async () => {
    const { page, clicked, escapes } = selectPage(["Model: none", "gemma-4-31b-it"], {
      offeredFrom: 2,
    });
    await chooseOption(page, "Coding model", "gemma-4-31b-it", { waitMs: 60_000, retryMs: 0 });
    expect(clicked).toEqual(["gemma-4-31b-it"]);
    expect(escapes).toEqual(["Escape", "Escape"]);
  });

  it("reads the model select only once its re-read catalog has landed", async () => {
    const { page, clicked, escapes, opened } = selectPage(["Model: none", "gemma-4-31b-it"], {
      emptyReads: 2,
    });
    await chooseOption(page, "Coding model", "gemma-4-31b-it", {
      waitMs: 60_000,
      retryMs: 0,
      pollMs: 1,
    });
    expect(clicked).toEqual(["gemma-4-31b-it"]);
    expect(escapes).toEqual([]);
    expect(opened()).toBe(1);
  });

  it("refuses the model once the readiness wait has run out", async () => {
    let clock = 0;
    const { page, clicked } = selectPage(["Model: none", "gemma-4-31b-it"], {
      offeredFrom: Number.POSITIVE_INFINITY,
    });
    const now = () => {
      clock += 20_000;
      return clock;
    };
    await expect(
      chooseOption(page, "Coding model", "gemma-4-31b-it", { waitMs: 60_000, retryMs: 0, now }),
    ).rejects.toThrow(/no option is labelled "gemma-4-31b-it"/u);
    expect(clicked).toEqual([]);
  });
});

describe("wb-ui.mjs: whether a person sees a button", () => {
  /** A button of 100 by 30 at `left`, `top`; `hit` answers what lies on top of a point. */
  function shown({ left = 500, top = 300 }, hit = () => "inside") {
    const button = {
      getBoundingClientRect: () => ({ left, top, right: left + 100, bottom: top + 30 }),
      contains: (node) => node === "inside",
    };
    vi.stubGlobal("innerWidth", 1280);
    vi.stubGlobal("innerHeight", 720);
    vi.stubGlobal("document", { elementFromPoint: hit });
    try {
      return isWhollyVisible(button);
    } finally {
      vi.unstubAllGlobals();
    }
  }

  it("sees one that is whole on the screen, up to its edge", () => {
    expect(shown({})).toBe(true);
    expect(shown({ left: 1180, top: 690 })).toBe(true);
  });

  it.each([
    ["below the screen", { top: 691 }],
    ["above the screen", { top: -1 }],
    ["beyond the right edge", { left: 1181 }],
    ["beyond the left edge", { left: -1 }],
  ])("does not see one that is partly %s", (_name, place) => {
    expect(shown(place)).toBe(false);
  });

  it("does not see one that something covers or cuts off, even at one edge", () => {
    expect(shown({}, () => "another element")).toBe(false);
    expect(shown({}, () => null)).toBe(false);
    expect(shown({}, (_x, y) => (y > 320 ? "composer" : "inside"))).toBe(false);
  });
});

describe("wb-ui.mjs: where a run works", () => {
  const task = { text: "Run the tests.", mode: MODES[0], model: "gemma-4-31b-it" };
  // Each control ends the start with its own name, so the error says which one was used first.
  const page = {
    getByRole: (role, { name }) => ({
      isVisible: async () => true,
      click: async () => {
        throw new Error(`clicked ${role} ${name}`);
      },
    }),
  };

  it("leaves the last task first, which gives a task in a worktree a new one", async () => {
    await expect(startUiRun(page, undefined, task)).rejects.toThrow("clicked button New task");
  });

  it("stays in the worktree that the caller selected for a fresh window", async () => {
    await expect(startUiRun(page, undefined, { ...task, inSelectedPlace: true })).rejects.toThrow(
      "clicked combobox Coding model",
    );
  });
});

describe("wb-ui.mjs: the change review of Ask for approval", () => {
  const gates = (approve) => ({ approve, decided: new Set() });
  const READY = { visible: true, enabled: true };
  const silent = () => vi.spyOn(console, "log").mockImplementation(() => undefined);
  const UI = join(
    REPO_ROOT,
    "packages",
    "keiko-ui",
    "src",
    "app",
    "components",
    "desktop",
    "widgets",
    "coding-workbench",
  );

  it("applies the review under all and rejects it under none, while the run stays running", async () => {
    const print = silent();
    const apply = fakePage([], READY);
    await answerGates(apply, "run-1", RUNNING, gates("all"));
    expect(apply.clicks).toEqual(["Apply change"]);
    expect(apply.apiPosts).toEqual([]);
    const reject = fakePage([], READY);
    await answerGates(reject, "run-1", RUNNING, gates("none"));
    expect(reject.clicks).toEqual(["Reject change"]);
    expect(print.mock.calls.map((call) => String(call[1]))).toEqual([
      "change review via UI:",
      "change review via UI:",
    ]);
  });

  it("leaves the review to a person under ask: the panel is not even looked at", async () => {
    silent();
    const page = fakePage([], READY);
    await answerGates(page, "run-1", RUNNING, gates("ask"));
    expect(page.panels).toEqual([]);
    expect(page.clicks).toEqual([]);
  });

  it("does nothing while the panel is hidden, and never decides one review twice (its buttons are disabled)", async () => {
    silent();
    const hidden = fakePage([], { visible: false, enabled: true });
    await answerGates(hidden, "run-1", RUNNING, gates("all"));
    expect(hidden.reviewButtons).toEqual([]);
    const decided = fakePage([], { visible: true, enabled: false });
    await answerGates(decided, "run-1", RUNNING, gates("all"));
    expect(decided.reviewButtons).toHaveLength(1);
    expect(decided.clicks).toEqual([]);
  });

  it("watches the panel only while the run is running, not while it waits for a permission or the trust decision", async () => {
    silent();
    const page = fakePage([], READY);
    await answerGates(page, "run-1", awaiting("permission-1"), gates("all"));
    await answerGates(page, "run-1", PAUSED, gates("all"));
    await answerGates(page, "run-1", DONE, gates("all"));
    expect(page.panels).toEqual([]);
  });

  it("asks for the exact button of the panel", async () => {
    silent();
    const page = fakePage([], READY);
    await answerGates(page, "run-1", RUNNING, gates("all"));
    expect(page.reviewButtons).toEqual([{ role: "button", name: "Apply change", exact: true }]);
  });

  it("uses a panel selector and button names that exist in the Workbench UI source", async () => {
    silent();
    const window = readFileSync(join(UI, "CodingWorkbenchWindow.tsx"), "utf8");
    const labels = readFileSync(join(UI, "coding-workbench-i18n.en.ts"), "utf8");
    const apply = fakePage([], READY);
    await answerGates(apply, "run-1", RUNNING, gates("all"));
    const reject = fakePage([], READY);
    await answerGates(reject, "run-1", RUNNING, gates("none"));
    const headingId = /aria-labelledby="([^"]+)"/u.exec(apply.panels[0])?.[1];
    expect(headingId).toBeDefined();
    // The lab drives the first Workbench, whose DOM ids are the unscoped ones; the source names the
    // section's heading through WorkbenchSection, which scopes it for further Workbenches (#4681).
    expect(window).toContain(`labelledBy="${String(headingId)}"`);
    expect(window).toContain(`id="${String(headingId)}"`);
    expect(labels).toContain(
      `"codingWorkbench.changesetReview.approve": "${apply.reviewButtons[0].name}"`,
    );
    expect(labels).toContain(
      `"codingWorkbench.changesetReview.deny": "${reject.reviewButtons[0].name}"`,
    );
  });
});

/** A lab copy and a symlink to it: the dev server only knows a repository by its real path. */
// A lab copy is a Git checkout unless `git: false`: the drivers bind a copy without `.git` as an
// ordinary folder, as the UI does (T14-T16).
function labRepository({ git = true } = {}) {
  const real = realpathSync(mkdtempSync(join(tmpdir(), "keiko-lab-drivers-")));
  const alias = `${real}-alias`;
  symlinkSync(real, alias);
  TEMP_PATHS.push(real, alias);
  writeFileSync(join(real, "package.json"), JSON.stringify({ name: LAB_REPOSITORY_NAME }));
  if (git) mkdirSync(join(real, ".git"));
  return { real, alias };
}

const MISSING_REPOSITORY = {
  status: 400,
  json: { error: { code: "MISSING_REPOSITORY", message: "Select a registered repository." } },
};
const LOCK_CONTENTION = {
  status: 409,
  json: { error: { code: "LOCK_CONTENTION", message: "A coding run is still active." } },
};
const INVALID_BASE_BRANCH = {
  status: 400,
  json: { error: { code: "INVALID_BASE_BRANCH", message: "Select an existing local branch." } },
};
const REFUSALS = [
  [MISSING_REPOSITORY, "HTTP 400 MISSING_REPOSITORY: Select a registered repository."],
  [LOCK_CONTENTION, "HTTP 409 LOCK_CONTENTION: A coding run is still active."],
  [INVALID_BASE_BRANCH, "HTTP 400 INVALID_BASE_BRANCH: Select an existing local branch."],
];

/**
 * The two routes of a checkout as the dev server answers them. POST /api/projects registers the path
 * it is given (an upsert: a repeat answers 201 again, as the store does) and POST
 * /api/task-workspaces/local refuses a root that no registered project has as its path, with the
 * server's own error envelope (task-workspace/local-checkout.ts). `refuse` makes it refuse
 * whatever was registered, as a busy server or a missing branch does.
 */
function devServer({ refuse, registration } = {}) {
  const projects = new Set();
  return {
    projects,
    handle(path, body) {
      if (path === "/api/projects") {
        if (registration !== undefined) return registration;
        projects.add(body.path);
        return { status: 201, json: { project: { path: body.path } } };
      }
      if (path === "/api/task-workspaces/folder/attempt") {
        return projects.has(body.root)
          ? { status: 201, json: { attemptToken: "a".repeat(43) } }
          : MISSING_REPOSITORY;
      }
      if (path === "/api/task-workspaces/folder") {
        expect(body.attemptToken).toBe("a".repeat(43));
        return projects.has(body.root) ? { status: 200, json: { active: {} } } : MISSING_REPOSITORY;
      }
      if (path !== "/api/task-workspaces/local") return undefined;
      if (refuse !== undefined) return refuse;
      return projects.has(realpathSync(body.root))
        ? { status: 200, json: { active: {} } }
        : MISSING_REPOSITORY;
    },
  };
}

/** An API session on `server` that also answers one short run to its end, and records every call. */
function runSession(server, snapshots = [DONE]) {
  const calls = [];
  let poll = 0;
  return {
    calls,
    request(method, path, body) {
      calls.push({ method, path, body });
      const answered = server.handle(path, body);
      if (answered !== undefined) return Promise.resolve(answered);
      if (method === "POST" && path === "/api/coding-workbench/runtime/runs") {
        return Promise.resolve({ status: 202, json: { runId: "run-1", state: "running" } });
      }
      if (method === "GET" && path === "/api/coding-workbench/runtime/runs/run-1") {
        const snapshot = snapshots[Math.min(poll, snapshots.length - 1)];
        poll += 1;
        return Promise.resolve({ status: 200, json: { snapshot } });
      }
      if (path === "/api/coding-workbench/app-session/channel") {
        return Promise.resolve({ status: 200, json: { content: { feed: { turns: [] } } } });
      }
      return Promise.reject(new Error(`unexpected request ${method} ${path}`));
    },
  };
}

const silent = () => vi.spyOn(console, "log").mockImplementation(() => undefined);
const startsRun = (call) => call.path === "/api/coding-workbench/runtime/runs";

describe("wb-run.mjs: the lab copy is registered and selected before a run starts", () => {
  const run = (repo, extra = {}) => ({
    approve: "none",
    repo,
    branch: "main",
    task: { text: "List the modules in src/.", mode: MODES[0] },
    model: "gemma-4-31b-it",
    timeoutMs: 60_000,
    ...extra,
  });

  it("registers the copy under its real path, without any selection intent, then selects it", async () => {
    silent();
    const { real, alias } = labRepository();
    const session = runSession(devServer());
    await selectApiCheckout(session, alias, "main");
    // `toEqual` pins the body of the registration: `selectionIntent: "explicit-folder-selection"`
    // would grant package-script trust on the first registration and consume the trust pause.
    expect(session.calls).toEqual([
      { method: "POST", path: "/api/projects", body: { path: real } },
      {
        method: "POST",
        path: "/api/task-workspaces/local",
        body: { root: real, branch: "main", requestedBy: "studio-operator", placeChosen: true },
      },
    ]);
  });

  it("binds a copy without .git as a folder workspace, with no branch", async () => {
    silent();
    const { real, alias } = labRepository({ git: false });
    const session = runSession(devServer());
    await selectApiCheckout(session, alias, "main");
    expect(session.calls).toEqual([
      { method: "POST", path: "/api/projects", body: { path: real } },
      {
        method: "POST",
        path: "/api/task-workspaces/folder/attempt",
        body: { root: real, requestedBy: "studio-operator", placeChosen: true },
      },
      {
        method: "POST",
        path: "/api/task-workspaces/folder",
        body: {
          root: real,
          requestedBy: "studio-operator",
          placeChosen: true,
          attemptToken: "a".repeat(43),
        },
      },
    ]);
  });

  it("does not fail the run when the copy is already registered", async () => {
    silent();
    const { alias } = labRepository();
    const server = devServer();
    await selectApiCheckout(runSession(server), alias, "main");
    await expect(selectApiCheckout(runSession(server), alias, "main")).resolves.toBeUndefined();
    expect(server.projects.size).toBe(1);
  });

  it.each(REFUSALS)(
    "refuses a checkout the server refused, with its own code and message (%#)",
    async (refusal, reason) => {
      silent();
      const { alias } = labRepository();
      const session = runSession(devServer({ refuse: refusal }));
      const failure = await selectApiCheckout(session, alias, "main").catch((error) => error);
      expect(failure.message).toContain(reason);
      expect(failure.message).toContain("not starting a run");
    },
  );

  it("stops at a refused registration, with the server's reason, before it selects anything", async () => {
    silent();
    const { alias } = labRepository();
    const denied = {
      status: 403,
      json: { error: { code: "DENIED", message: "The project path is excluded." } },
    };
    const session = runSession(devServer({ registration: denied }));
    const failure = await selectApiCheckout(session, alias, "main").catch((error) => error);
    expect(failure.message).toContain("HTTP 403 DENIED: The project path is excluded.");
    expect(session.calls.map((call) => call.path)).toEqual(["/api/projects"]);
  });

  it("never starts a run when the dev server refused the checkout", async () => {
    silent();
    const { alias } = labRepository();
    const session = runSession(devServer({ refuse: MISSING_REPOSITORY }));
    await expect(operateApiRun(session, run(alias))).rejects.toThrow(/MISSING_REPOSITORY/u);
    expect(session.calls.some(startsRun)).toBe(false);
  });

  it("registers, selects, then starts the run, in that order, and follows it to its end", async () => {
    const print = silent();
    const { alias, real } = labRepository();
    const session = runSession(devServer());
    await expect(operateApiRun(session, run(alias))).resolves.toBe(0);
    // The start states the repository the checkout selection registered, or the server refuses it.
    expect(session.calls.find(startsRun)?.body).toMatchObject({
      expectedWorkspace: { root: real },
    });
    expect(session.calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      "POST /api/projects",
      "POST /api/task-workspaces/local",
      "POST /api/coding-workbench/runtime/runs",
      "GET /api/coding-workbench/runtime/runs/run-1",
      "GET /api/coding-workbench/app-session/channel",
    ]);
    expect(print.mock.calls.map((call) => String(call[0]))).toContain("----- run run-1 -----");
  });
});

/** An APIResponse of Playwright's `page.request`: the status and the body are read through calls. */
const apiResponse = ({ status, json }) => ({
  status: () => status,
  json: () => Promise.resolve(json),
});

/**
 * A page that answers `page.request.post` as the dev server does and counts reloads. Anything the
 * Workbench's own controls would be reached through throws: it is how a run that started
 * although the checkout was refused shows up.
 */
function serverPage(server) {
  const posts = [];
  const reached = (name) => () => {
    throw new Error(`${name} reached: the run was started`);
  };
  return {
    posts,
    reloads: 0,
    request: {
      post(url, options) {
        posts.push({ url, options });
        return Promise.resolve(
          apiResponse(server.handle(url, options.data) ?? { status: 404, json: {} }),
        );
      },
    },
    reload() {
      this.reloads += 1;
      return Promise.resolve();
    },
    getByRole: reached("getByRole"),
    locator: reached("locator"),
  };
}

describe("wb-ui.mjs: the lab copy is registered and selected before a run starts", () => {
  const run = (repo) => ({
    approve: "none",
    repo,
    branch: "main",
    timeoutMs: 60_000,
    task: { text: "List the modules in src/.", mode: MODES[0], model: "gemma-4-31b-it" },
  });

  it("registers the copy under its real path, without any selection intent, then selects it", async () => {
    silent();
    const { real, alias } = labRepository();
    const page = serverPage(devServer());
    await selectUiCheckout(page, alias, "main");
    expect(page.posts).toEqual([
      {
        url: "/api/projects",
        options: { headers: OWN_CONNECTION_CSRF_HEADERS, data: { path: real } },
      },
      {
        url: "/api/task-workspaces/local",
        options: {
          headers: OWN_CONNECTION_CSRF_HEADERS,
          data: { root: real, branch: "main", requestedBy: "studio-operator", placeChosen: true },
        },
      },
    ]);
  });

  it("does not fail the run when the copy is already registered", async () => {
    silent();
    const { alias } = labRepository();
    const server = devServer();
    await selectUiCheckout(serverPage(server), alias, "main");
    await expect(selectUiCheckout(serverPage(server), alias, "main")).resolves.toBeUndefined();
    expect(server.projects.size).toBe(1);
  });

  it.each(REFUSALS)(
    "refuses a checkout the server refused, with its own code and message (%#)",
    async (refusal, reason) => {
      silent();
      const { alias } = labRepository();
      const page = serverPage(devServer({ refuse: refusal }));
      const failure = await selectUiCheckout(page, alias, "main").catch((error) => error);
      expect(failure.message).toContain(reason);
      expect(failure.message).toContain("not starting a run");
    },
  );

  it("never reloads the Workbench or touches its controls when the checkout was refused", async () => {
    silent();
    const { alias } = labRepository();
    const page = serverPage(devServer({ refuse: LOCK_CONTENTION }));
    await expect(operateUiRun(page, run(alias))).rejects.toThrow(/LOCK_CONTENTION/u);
    expect(page.reloads).toBe(0);
    expect(page.posts.map((post) => post.url)).toEqual([
      "/api/projects",
      "/api/task-workspaces/local",
    ]);
  });
});

describe("wb-trust.mjs: trust is granted to the registered lab copy", () => {
  const TRUST = "/api/editor/verification/trust";
  const NOT_FOUND = {
    status: 404,
    json: { error: { code: "PROJECT_NOT_FOUND", message: "The project is not registered." } },
  };
  // The trust route names a registered project only, as the server does (workspace-script-trust.ts).
  const trustServer = ({ refuse } = {}) => {
    const server = devServer();
    return {
      ...server,
      handle(path, body) {
        if (path !== TRUST) return server.handle(path, body);
        if (refuse !== undefined) return refuse;
        return server.projects.has(body.projectId) ? { status: 200, json: {} } : NOT_FOUND;
      },
    };
  };

  it("registers the copy first and names it by its real path, so a fresh state can be granted", async () => {
    silent();
    const { real, alias } = labRepository();
    const session = runSession(trustServer());
    await expect(applyTrust(session, "grant", alias)).resolves.toBe(0);
    expect(session.calls).toEqual([
      { method: "POST", path: "/api/projects", body: { path: real } },
      { method: "POST", path: TRUST, body: { projectId: real } },
    ]);
  });

  it("revokes with DELETE on the same project", async () => {
    silent();
    const { real, alias } = labRepository();
    const session = runSession(trustServer());
    await expect(applyTrust(session, "revoke", alias)).resolves.toBe(0);
    expect(session.calls.at(-1)).toEqual({
      method: "DELETE",
      path: TRUST,
      body: { projectId: real },
    });
  });

  it("exits 1 when the server refuses the grant", async () => {
    silent();
    const { alias } = labRepository();
    const denied = { status: 403, json: { error: { code: "DENIED", message: "Refused." } } };
    await expect(
      applyTrust(runSession(trustServer({ refuse: denied })), "grant", alias),
    ).resolves.toBe(1);
  });
});

describe("runMain", () => {
  it("turns what main returns into the exit code, 0 when it returns nothing", async () => {
    runMain(() => Promise.resolve(3));
    await vi.waitFor(() => expect(process.exitCode).toBe(3));
    runMain(() => Promise.resolve(undefined));
    await vi.waitFor(() => expect(process.exitCode).toBe(0));
  });

  it("prints a usage error as it is and exits 2", async () => {
    const print = vi.spyOn(console, "error").mockImplementation(() => undefined);
    runMain(() => Promise.reject(new UsageError("pass --approve")));
    await vi.waitFor(() => expect(process.exitCode).toBe(2));
    expect(print).toHaveBeenCalledWith("pass --approve");
  });

  it("prefixes any other failure with the lab and exits 1", async () => {
    const print = vi.spyOn(console, "error").mockImplementation(() => undefined);
    runMain(() => Promise.reject(new Error("boom")));
    await vi.waitFor(() => expect(process.exitCode).toBe(1));
    expect(print).toHaveBeenCalledWith("lab: boom");
    runMain(() => Promise.reject("plain text"));
    await vi.waitFor(() => expect(print).toHaveBeenCalledWith("lab: plain text"));
  });
});

describe("importBuilt", () => {
  it("loads a module of a built workspace package", async () => {
    const built = await importBuilt("keiko-contracts", "coding-app-session.js");
    expect(built.CODING_APP_SESSION_LAUNCHER_SECRET_ENV).toBe(
      sessionContracts.CODING_APP_SESSION_LAUNCHER_SECRET_ENV,
    );
  });

  it("tells the operator to build the packages when the module is not there", async () => {
    let failure;
    try {
      await importBuilt("keiko-contracts", "not-built-yet.js");
    } catch (error) {
      failure = error;
    }
    expect(failure.message).toMatch(
      /cannot load keiko-contracts\/dist\/not-built-yet\.js: run "npm run build:packages"/u,
    );
    expect(failure.cause.code).toBe("ERR_MODULE_NOT_FOUND");
  });
});

describe("pairing as the local operator", () => {
  it("forwards ordinary request cancellation through the paired API session", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        new globalThis.Response(null, {
          status: 204,
          headers: { "set-cookie": `${sessionCookies.APP_SESSION_COOKIE_NAME}=fixture; HttpOnly` },
        }),
      )
      .mockResolvedValueOnce(globalThis.Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetch);
    const session = await openApiSession("http://127.0.0.1:1983", env);
    const controller = new globalThis.AbortController();
    await session.request("GET", "/api/health", undefined, { signal: controller.signal });
    expect(fetch.mock.calls.at(-1)?.[1].signal).toBe(controller.signal);
  });

  const { CODING_APP_SESSION_LAUNCHER_SECRET_ENV: SECRET_ENV } = sessionContracts;
  const secret = "s".repeat(sessionContracts.CODING_APP_SESSION_LAUNCHER_SECRET_MIN_CHARS);
  const env = { [SECRET_ENV]: secret };

  it("mints one attestation the product's own pairing port approves, once, and only for this secret", async () => {
    const { attestation, fragment } = await mintPairing(env);
    expect(sessionContracts.isWellFormedCodingAppSessionPairingAttestation(attestation)).toBe(true);
    expect(attestation.requestId).toMatch(/^lab-/u);
    expect(sessionContracts.decodeCodingAppSessionPairingFragment(fragment)).toEqual(attestation);
    const port = launcherPairing.createLauncherSessionPairingPort({ secret });
    expect(port.attest(attestation).outcome).toBe("approved");
    expect(port.attest(attestation).outcome).not.toBe("approved");
    const other = launcherPairing.createLauncherSessionPairingPort({
      secret: "t".repeat(secret.length),
    });
    expect(other.attest((await mintPairing(env)).attestation).outcome).not.toBe("approved");
  });

  it("refuses a missing or short secret, naming the variable and the README step", async () => {
    for (const bad of [{}, { [SECRET_ENV]: "short" }, { [SECRET_ENV]: 42 }]) {
      await expect(mintPairing(bad)).rejects.toThrow(UsageError);
      await expect(mintPairing(bad)).rejects.toThrow(new RegExp(SECRET_ENV, "u"));
      await expect(mintPairing(bad)).rejects.toThrow(new RegExp(LAB_COMMANDS, "u"));
    }
  });

  it("pairs over HTTP and sends every request with the session cookie and the CSRF header", async () => {
    const seen = [];
    vi.stubGlobal("fetch", (url, init) => {
      seen.push({ url, init });
      if (url.endsWith("/api/coding-workbench/app-session/pair")) {
        return Promise.resolve(
          new globalThis.Response(null, {
            status: 204,
            headers: {
              "set-cookie": [`${sessionCookies.APP_SESSION_COOKIE_NAME}=abc123; Path=/; HttpOnly`],
            },
          }),
        );
      }
      return Promise.resolve(
        globalThis.Response.json({ ok: true }, { headers: { "x-keiko-correlation-id": "corr-1" } }),
      );
    });
    const session = await openApiSession("http://127.0.0.1:1983", env);
    const answer = await session.request("POST", "/api/thing", { a: 1 });
    expect(answer).toEqual({ status: 200, json: { ok: true }, correlationId: "corr-1" });
    expect(seen[0].url).toBe("http://127.0.0.1:1983/api/coding-workbench/app-session/pair");
    expect(seen[0].init.headers).toEqual(CSRF_HEADERS);
    expect(
      sessionContracts.isWellFormedCodingAppSessionPairingAttestation(
        JSON.parse(seen[0].init.body),
      ),
    ).toBe(true);
    expect(seen[1].url).toBe("http://127.0.0.1:1983/api/thing");
    expect(seen[1].init.method).toBe("POST");
    expect(seen[1].init.body).toBe('{"a":1}');
    expect(seen[1].init.headers).toEqual({
      ...CSRF_HEADERS,
      cookie: `${sessionCookies.APP_SESSION_COOKIE_NAME}=abc123`,
    });
  });

  it("keeps a short, body-free excerpt of an answer that is not JSON, and sends no body for a GET", async () => {
    const seen = [];
    vi.stubGlobal("fetch", (url, init) => {
      seen.push({ url, init });
      if (url.endsWith("/pair")) {
        return Promise.resolve(
          new globalThis.Response(null, {
            headers: { "set-cookie": `${sessionCookies.APP_SESSION_COOKIE_NAME}=c; Path=/` },
          }),
        );
      }
      return Promise.resolve(new globalThis.Response("x".repeat(500), { status: 502 }));
    });
    const session = await openApiSession("http://127.0.0.1:1983", env);
    const answer = await session.request("GET", "/api/down");
    expect(answer.status).toBe(502);
    expect(answer.json).toEqual({ raw: "x".repeat(300) });
    expect(answer.correlationId).toBeNull();
    expect(seen[1].init.body).toBeUndefined();
  });

  it("fails with the status when the dev server does not issue a session", async () => {
    vi.stubGlobal("fetch", () => Promise.resolve(new globalThis.Response(null, { status: 401 })));
    await expect(openApiSession("http://127.0.0.1:1983", env)).rejects.toThrow(
      /pairing failed \(HTTP 401\); is the dev server running with the same launcher secret\?/u,
    );
  });
});

/** Each call of `page.request` with the lines around it, where its options stand. */
function requestsOfPlaywright(source) {
  const lines = source.split("\n");
  return lines.flatMap((line, index) =>
    /\brequest\.(get|post|put|patch|delete|fetch)\(/u.test(line)
      ? [lines.slice(Math.max(0, index - 1), index + 5).join("\n")]
      : [],
  );
}

describe("wb-ui.mjs: a task's scheduled continuations (T33 to T36)", () => {
  it("takes no schedule step unless asked, and defaults the wake wait to ten minutes", () => {
    expect(scheduleOptions({})).toBeUndefined();
    expect(scheduleOptions({ "await-wake": "4" })).toEqual({ awaitWakeMs: 240_000 });
    expect(scheduleOptions({ "schedule-control": "pause-delete" })).toEqual({
      awaitWakeMs: 600_000,
      control: "pause-delete",
    });
  });

  it("refuses a schedule control it does not know", () => {
    expect(() => scheduleOptions({ "schedule-control": "delete" })).toThrow(UsageError);
  });

  it("describes schedules by status, cadence, runs and wait, never by their prompt", () => {
    expect(describeSchedules([])).toBe("schedules: none");
    expect(
      describeSchedules([
        { id: "sch_a", status: "active", cadence: "in", runCount: 0, wait: "run-active" },
        { id: "sch_b", status: "paused", cadence: "every", runCount: 2 },
      ]),
    ).toBe("schedules: active in runs=0 run-active; paused every runs=2");
  });

  it("reads the task's schedules through the Workbench route", async () => {
    const requested = [];
    const page = {
      request: {
        get: async (url) => {
          requested.push(url);
          return {
            status: () => 200,
            json: async () => ({ taskId: "task 1", schedules: [{ id: "sch_a" }] }),
          };
        },
      },
    };

    await expect(readSchedules(page, "task 1")).resolves.toEqual([{ id: "sch_a" }]);
    expect(requested).toEqual(["/api/coding-workbench/runtime/schedules?taskId=task%201"]);
  });

  it("sends each request of Playwright's client on a connection of its own", () => {
    expect(OWN_CONNECTION).toEqual({ connection: "close" });
    expect(OWN_CONNECTION_CSRF_HEADERS).toEqual({ ...CSRF_HEADERS, connection: "close" });
    // One request without the header leaves a connection behind that the next one may use.
    const calls = ["coding-workbench-lab", "release-lab"].flatMap((lab) => {
      const folder = join(import.meta.dirname, "../testing", lab);
      return readdirSync(folder)
        .filter((name) => name.endsWith(".mjs"))
        .flatMap((name) => requestsOfPlaywright(readFileSync(join(folder, name), "utf8")));
    });
    expect(calls.length).toBeGreaterThanOrEqual(7);
    expect(calls.filter((call) => !call.includes("OWN_CONNECTION"))).toEqual([]);
  });

  it("reads the storage names on a connection of its own as well", async () => {
    const asked = [];
    const page = {
      addInitScript: async () => undefined,
      viewportSize: () => null,
      request: {
        get: async (url, options) => {
          asked.push({ url, options });
          const workspace = { storageId: "a".repeat(64) };
          return { ok: () => true, json: async () => ({ workspace }) };
        },
      },
    };
    await seedWorkbenchWindow(page, tmpdir());
    expect(asked).toEqual([
      { url: "/api/workspace/state", options: { headers: { connection: "close" } } },
    ]);
  });

  it("fails loudly when the schedule route refuses", async () => {
    const page = { request: { get: async () => ({ status: () => 403, json: async () => ({}) }) } };

    await expect(readSchedules(page, "task-1")).rejects.toThrow("schedules: HTTP 403");
  });
});
