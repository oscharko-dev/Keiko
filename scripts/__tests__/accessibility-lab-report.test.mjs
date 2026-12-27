// Accessibility lab (#4958): result file, exit codes, report, command line, the hand-over between
// runner and suite, and the condition plan.
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CONTRAST_MODES,
  LANGUAGES,
  THEMES,
  ZOOMS,
  conditionsOf,
  returnsFocus,
  runPlan,
} from "../testing/accessibility-lab/conditions.mjs";
import { LAB_ENV, readLabEnv } from "../testing/accessibility-lab/lab-env.mjs";
import { runPlanOver } from "../testing/accessibility-lab/bench-run.mjs";
import { criterionOfRule } from "../testing/accessibility-lab/measure-axe.mjs";
import {
  EXIT,
  benchFailures,
  buildResult,
  exitCodeOf,
  renderReport,
  statusLine,
} from "../testing/accessibility-lab/report.mjs";
import { performStep, requestVerdict, sameSurface } from "../testing/accessibility-lab/surface.mjs";
import { privatePaths } from "../testing/accessibility-lab/lab-env.mjs";
import { fixtureIntact } from "../testing/accessibility-lab/lab-fixtures.mjs";
import { CONTROL_PLAN } from "../testing/accessibility-lab/negative-control.mjs";
import { targetElement } from "../testing/accessibility-lab/measure-axe.mjs";
import {
  leftModal,
  measureFocusReturn,
  measureWalk,
  visibilityVerdict,
} from "../testing/accessibility-lab/measure-keyboard.mjs";
import {
  missingBuild,
  parseArgs,
  applyComparison,
  readComparison,
  runId,
  runtimeConfig,
} from "../testing/accessibility-lab/run.mjs";

const passedControl = {
  verdict: {
    passed: true,
    cases: [{ id: "motion", measurement: "reduced-motion", found: true }],
    missed: [],
    falseFindings: [],
  },
  errors: [],
};
const coverage = {
  rows: [{ id: "launcher", label: "desktop launcher shell", surface: "shell" }],
  missing: [],
};
const surfaces = [
  {
    key: "shell",
    name: "Workspace shell",
    kind: "shell",
    path: [],
    languages: ["de", "en"],
    emptyState: true,
  },
];
const editor = {
  key: "window:editor",
  name: "Editor — D:\\lab\\fixtures\\project",
  kind: "window",
  windowType: "editor",
  languages: ["en"],
  emptyState: false,
  path: [{ action: "click", role: "button", name: "Editor", opens: "surface" }],
};
const condition = { theme: "dark", contrast: "baseline", lang: "en", zoom: 100 };
const observation = {
  measurement: "focus-visible",
  criterion: "2.4.7",
  outcome: "finding",
  signature: { role: "button", tag: "button", classes: ["x"], parentClasses: [], anchor: "" },
  label: "Close",
  detail: "identical",
  surface: "window:editor",
  condition,
  screenshot: { file: "screenshots/k.png", sha256: "0".repeat(64) },
};
const meta = {
  runId: "r1",
  mode: "standard",
  keikoVersion: "1.7.2",
  commit: "abc",
  durationMs: 120_000,
  playwrightExit: 0,
};
const plan = runPlan("standard");

/** A Keiko raw file with every part, as the bench writes it. */
function keikoRaw(parts = {}) {
  return {
    coverage: { rows: [], missing: [] },
    surfaces: [],
    oneLanguage: [],
    skipped: [],
    observations: [],
    errors: [],
    blocked: { external: 0, destructive: [] },
    ...parts,
  };
}

function result(raw) {
  return buildResult({
    raw,
    meta,
    plan,
    conditions: conditionsOf(plan),
    paths: ["D:\\lab\\fixtures"],
  });
}

describe("accessibility lab exit codes", () => {
  it("exits 0 when complete and clean, 1 with findings, 2 when the bench failed", () => {
    expect(exitCodeOf([], [])).toBe(EXIT.clean);
    expect(exitCodeOf([], [{}])).toBe(EXIT.findings);
    expect(exitCodeOf(["x"], [])).toBe(EXIT.benchFailed);
  });

  it("names every reason a run does not count", () => {
    const failed = { passed: false, missed: ["motion"], falseFindings: ["axe:label"] };
    const reasons = benchFailures({
      control: failed,
      coverage: { missing: ["editor"] },
      errors: [{}],
      raw: { control: {}, keiko: undefined },
    });
    expect(reasons).toEqual([
      "the negative control missed: motion",
      "the clean control page has findings: axe:label",
      "the Keiko measurement produced no result",
      "discovery missed contract surfaces: editor",
      "1 measurement or replay errors",
    ]);
    expect(benchFailures({ control: undefined, coverage: undefined, errors: [], raw: {} })).toEqual(
      ["the negative control produced no result", "the Keiko measurement produced no result"],
    );
  });
});

describe("accessibility lab incomplete evidence", () => {
  const verdict = { passed: true, missed: [], falseFindings: [] };

  it("does not count a Keiko file that lacks parts", () => {
    const built = result({ control: { verdict }, keiko: {} });
    expect(built.exitCode).toBe(EXIT.benchFailed);
    expect(built.complete).toBe(false);
    expect(built.failures).toEqual([
      "the Keiko result is incomplete: surfaces, oneLanguage, skipped, observations, errors, coverage, blocked",
    ]);
    expect(renderReport(built)).toContain("The run does not count");
  });

  it("names the unexpected reviews of the clean page, as the reason and in the report", () => {
    const control = { verdict: { ...passedControl.verdict, passed: false } };
    control.verdict.unexpectedReviews = ["keyboard-reach:2.1.1"];
    const built = result({ control: { ...control, errors: [] }, keiko: keikoRaw() });
    expect(built.failures).toContain(
      "unexpected reviews on the clean control page: keyboard-reach:2.1.1",
    );
    expect(built.failures).not.toContain("the negative control did not pass");
    expect(renderReport(built)).toContain(
      "Unexpected reviews on the clean page: keyboard-reach:2.1.1.",
    );
  });

  it("does not count a failed control verdict without any diagnostics", () => {
    for (const control of [{}, { verdict: { passed: false } }]) {
      const built = result({ control, keiko: undefined });
      expect(built.failures).toContain("the negative control did not pass");
      expect(built.exitCode).toBe(EXIT.benchFailed);
    }
  });
});

describe("accessibility lab run status", () => {
  const clean = {
    control: { passed: true, missed: [], falseFindings: [] },
    coverage: { missing: [] },
    errors: [],
    raw: { control: {}, keiko: keikoRaw() },
  };

  it("names a Playwright failure no other reason explains", () => {
    expect(benchFailures({ ...clean, playwrightExit: 0 })).toEqual([]);
    expect(benchFailures({ ...clean, playwrightExit: undefined })).toEqual([]);
    expect(benchFailures({ ...clean, playwrightExit: 3 })).toEqual([
      "Playwright exited with code 3",
    ]);
    expect(benchFailures({ ...clean, errors: [{ message: "x" }], playwrightExit: 1 })).toEqual([
      "1 measurement or replay errors",
    ]);
  });

  it("says partial for a quick run instead of complete", () => {
    expect(statusLine({ exitCode: EXIT.clean, complete: true, mode: "standard" })).toBe(
      "Complete, no findings.",
    );
    expect(statusLine({ exitCode: EXIT.findings, complete: true, mode: "standard" })).toBe(
      "Complete, with findings.",
    );
    expect(statusLine({ exitCode: EXIT.clean, complete: false, mode: "quick" })).toMatch(
      /^\*\*Partial run\*\* \(mode `quick`.*no findings in what it measured\.$/u,
    );
    expect(statusLine({ exitCode: EXIT.benchFailed, complete: false, mode: "quick" })).toMatch(
      /does not count/u,
    );
  });
});

describe("accessibility lab focus return targets", () => {
  it("measures focus return on dialogs reached by a step, not on windows or the shell", () => {
    const step = { action: "click" };
    expect(returnsFocus({ kind: "dialog", path: [step] })).toBe(true);
    expect(returnsFocus({ kind: "dialog", path: [] })).toBe(false);
    expect(returnsFocus({ kind: "window", path: [step] })).toBe(false);
    expect(returnsFocus({ kind: "view", path: [step, step] })).toBe(false);
  });
});

describe("accessibility lab surface probe", () => {
  it("reports a probe that fails as a bench error, never as a surface closed by zoom", async () => {
    const layoutFacts = {
      root: {
        role: "region",
        tag: "section",
        classes: [],
        parentClasses: [],
        anchor: "",
        label: "",
        rect: { x: 0, y: 0, width: 800, height: 600 },
      },
      laidOut: [],
      hidden: [],
      lost: [],
      clipped: [],
      pageScrollsX: false,
      scrollersX: [],
      twoD: false,
      scale: 1,
    };
    const page = {
      setViewportSize: vi.fn(),
      emulateMedia: vi.fn(),
      evaluate: vi.fn((script) =>
        typeof script === "function" && String(script).includes("isVisible")
          ? Promise.reject(new Error("probe failed"))
          : Promise.resolve(layoutFacts),
      ),
      waitForFunction: vi.fn(),
      waitForLoadState: vi.fn(),
      waitForTimeout: vi.fn(),
      addScriptTag: vi.fn(),
    };
    const context = {
      close: vi.fn(),
      newCDPSession: vi.fn(() => Promise.resolve({ send: vi.fn(), detach: vi.fn() })),
    };
    page.context = () => context;
    const recorder = { record: vi.fn() };
    const errors = [];
    const plan = {
      sessions: [
        {
          theme: "dark",
          lang: "en",
          steps: [{ contrast: "baseline", zoom: 200, measurements: ["resize-text"] }],
        },
      ],
      focusReturn: [],
      motion: [],
    };
    const target = { surface: { key: "s", kind: "window" }, open: () => ({ context, page }) };
    await runPlanOver(plan, () => [target], recorder, errors);
    expect(errors.map((entry) => entry.message)).toEqual(["probe failed"]);
    expect(recorder.record).not.toHaveBeenCalled();
  });
});

describe("accessibility lab storage", () => {
  it("keeps storage overrides of the shell inside the throwaway folder", async () => {
    const stateDir = join(tmpdir(), "a11y-lab-state");
    const outside = join(tmpdir(), "developer-own");
    const names = [
      "KEIKO_UI_DB",
      "KEIKO_EVIDENCE_DIR",
      "KEIKO_UPDATE_STATE_DIR",
      "KEIKO_WORKSPACE_INDEX_DIR",
      "KEIKO_DEV_PID_FILE",
      "KEIKO_QUALIFICATION_SPEND_LEDGER_PATH",
    ];
    for (const name of names) vi.stubEnv(name, outside);
    for (const [index, name] of Object.values(LAB_ENV).entries()) {
      vi.stubEnv(name, name.endsWith("PORT") ? String(20_000 + index) : join(tmpdir(), name));
    }
    vi.stubEnv(LAB_ENV.secret, "s".repeat(43));
    vi.stubEnv(LAB_ENV.mode, "standard");
    vi.stubEnv(LAB_ENV.stateDir, stateDir);
    try {
      const { default: config } =
        await import("../testing/accessibility-lab/playwright.config.mjs");
      const env = config.webServer.at(-1).env;
      for (const name of names) expect(env[name].startsWith(stateDir + sep), name).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("accessibility lab keyboard opener", () => {
  const step = { action: "click", opens: "surface", scope: "page", role: "button", name: "Open" };

  const nextFrame = (run) => globalThis.requestAnimationFrame(run);

  /**
   * A page whose opener takes the focus or refuses it, and may lose it again two frames later ("soon")
   * or as the key is pressed ("late"). A key goes to whatever holds the focus; the ones that reach an
   * element unhindered are listed.
   */
  function fakePage(takesFocus, losesFocus) {
    const { document: shown, window: view } = globalThis;
    const button = shown.activeElement;
    const back = () => (shown.activeElement = button);
    const element = {
      name: "opener",
      focus: vi.fn(() => {
        if (takesFocus) shown.activeElement = element;
        if (losesFocus === "soon") nextFrame(() => nextFrame(back));
      }),
    };
    const reached = [];
    const press = vi.fn(async (key) => {
      if (losesFocus === "late") back();
      const event = {
        target: shown.activeElement,
        preventDefault: vi.fn(),
        stopImmediatePropagation: vi.fn(),
      };
      for (const [, listener] of view.addEventListener.mock.calls) listener(event);
      // Without the first the browser acts on the key, without the second the page's own listeners do.
      const stopped = [event.preventDefault, event.stopImmediatePropagation].every(
        (stop) => stop.mock.calls.length > 0,
      );
      if (!stopped) reached.push([key, event.target.name]);
    });
    const opener = {
      evaluate: async (inPage) => inPage(element),
      click: vi.fn(async () => undefined),
    };
    const page = {
      evaluate: async (inPage, argument) => inPage(argument),
      locator: () => ({ getByRole: () => ({ nth: () => opener }) }),
      keyboard: { press },
      waitForFunction: async () => ({ jsonValue: async () => "dialog" }),
    };
    return { page, element, opener, press, reached };
  }

  // The default button of the open dialog holds the focus.
  beforeEach(() => {
    vi.stubGlobal("document", {
      activeElement: { name: "default button" },
      querySelectorAll: () => [],
    });
    vi.stubGlobal("window", { __a11yLab: {}, addEventListener: vi.fn() });
    vi.stubGlobal("requestAnimationFrame", (frame) => globalThis.setImmediate(frame));
  });
  afterEach(() => vi.unstubAllGlobals());

  it("clicks unless the step is to use the keyboard", async () => {
    const { page, opener, press } = fakePage(true);
    await expect(performStep(page, step)).resolves.toBe("dialog");
    expect(opener.click).toHaveBeenCalledOnce();
    expect(press).not.toHaveBeenCalled();
  });

  it("presses Enter only when the opener holds the focus", async () => {
    const focused = fakePage(true);
    await expect(performStep(focused.page, step, { keyboard: true })).resolves.toBe("dialog");
    expect(focused.reached).toEqual([["Enter", "opener"]]);
    expect(globalThis.window.addEventListener.mock.calls).toEqual([
      ["keydown", expect.any(Function), { capture: true, once: true }],
    ]);
    globalThis.document.activeElement = { name: "default button" };
    const elsewhere = fakePage(false);
    await expect(performStep(elsewhere.page, step, { keyboard: true })).resolves.toBe("unfocused");
    expect(elsewhere.element.focus).toHaveBeenCalledOnce();
    expect(elsewhere.press).not.toHaveBeenCalled();
  });

  it("does not press Enter when the opener loses the focus two frames later", async () => {
    const { page, press } = fakePage(true, "soon");
    await expect(performStep(page, step, { keyboard: true })).resolves.toBe("unfocused");
    expect(press).not.toHaveBeenCalled();
  });

  it("lets Enter reach nothing when the focus moves away as the key is pressed", async () => {
    const { page, press, reached } = fakePage(true, "late");
    await expect(performStep(page, step, { keyboard: true })).resolves.toBe("unfocused");
    expect(press).toHaveBeenCalledOnce();
    expect(reached).toEqual([]);
  });

  it("lists an opener that takes no focus for review instead of pressing a key", async () => {
    const { page, press } = fakePage(false);
    const close = vi.fn(async () => undefined);
    const record = vi.fn(async () => undefined);
    const surface = { key: "window:files>dialog:x", kind: "dialog", path: [step] };
    await measureFocusReturn(
      async () => ({ page, context: { close } }),
      surface,
      { theme: "dark", lang: "en" },
      () => ({ page, record }),
    );
    expect(record.mock.calls).toEqual([
      [
        expect.objectContaining({
          measurement: "focus-return",
          outcome: "review",
          element: expect.objectContaining({ anchor: "window:files>dialog:x#unfocused" }),
          detail: "The opener does not take or keep keyboard focus, so Enter did not reach it.",
        }),
      ],
    ]);
    expect(press).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
  });
});

describe("accessibility lab Tab walk", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("puts the scroll positions back when the walk fails, and keeps its error", async () => {
    const lab = { keepScroll: vi.fn(), restoreScroll: vi.fn() };
    vi.stubGlobal("window", { __a11yLab: lab });
    const page = (replaced) => ({
      mouse: { move: async () => undefined },
      evaluate: async (inPage, argument) => {
        if (argument === undefined) return inPage();
        // The walk's first own step.
        if (replaced) delete globalThis.window.__a11yLab;
        throw new Error("the walk failed");
      },
    });
    await expect(measureWalk({ page: page(false) })).rejects.toThrow("the walk failed");
    expect(lab.keepScroll).toHaveBeenCalledOnce();
    expect(lab.restoreScroll).toHaveBeenCalledOnce();
    // A document replaced during the walk has no positions to put back.
    await expect(measureWalk({ page: page(true) })).rejects.toThrow("the walk failed");
    expect(lab.restoreScroll).toHaveBeenCalledOnce();
  });
});

describe("accessibility lab focus visibility verdict", () => {
  it("finds identical pixels, reviews caret-only fields and focus that came back", () => {
    expect(visibilityVerdict(true, "button")).toBeUndefined();
    expect(visibilityVerdict(undefined, "button")).toBeUndefined();
    expect(visibilityVerdict(false, "button")).toMatchObject({ outcome: "finding" });
    expect(visibilityVerdict(false, "textbox")).toMatchObject({ outcome: "review" });
    expect(visibilityVerdict("kept", "button")).toMatchObject({
      outcome: "review",
      detail: expect.stringMatching(/came straight back/u),
    });
  });
});

describe("accessibility lab modal walk end", () => {
  it.each([
    [true, false],
    [false, true],
  ])("judges modality at the exit when it changes from %s to %s", (before, atExit) => {
    expect(
      leftModal({
        end: "left",
        stops: [{ rootModal: before }],
        info: { onBody: true, rootOpen: true, rootModal: atExit },
      }),
    ).toBe(atExit);
  });

  it("finds Tab leaving a modal also when the first Tab already left it", () => {
    const outside = { onBody: false, rootModal: true };
    expect(leftModal({ end: "left", stops: [], info: outside })).toBe(true);
    expect(leftModal({ end: "left", stops: [{ rootModal: true }], info: outside })).toBe(true);
    expect(leftModal({ end: "left", stops: [], info: { onBody: true, rootModal: true } })).toBe(
      true,
    );
    expect(leftModal({ end: "left", stops: [], info: { onBody: true, rootModal: false } })).toBe(
      false,
    );
    expect(leftModal({ end: "left", stops: [], info: { onBody: false, rootModal: false } })).toBe(
      false,
    );
    expect(leftModal({ end: "cycled", stops: [], info: outside })).toBe(false);
  });
});

describe("accessibility lab step order and fixture guard", () => {
  it("runs the key-pressing walk last in every step of every plan", () => {
    const plans = [runPlan("standard"), runPlan("quick"), runPlan("full"), CONTROL_PLAN];
    const steps = plans.flatMap((each) => each.sessions.flatMap((session) => session.steps));
    expect(steps.length).toBeGreaterThan(10);
    for (const step of steps) {
      const at = step.measurements.indexOf("walk");
      if (at >= 0) expect(at).toBe(step.measurements.length - 1);
    }
  });

  it("finds the fixture intact only with its file and its uncommitted change", () => {
    const root = mkdtempSync(join(tmpdir(), "a11y-lab-fixture-"));
    try {
      expectFixtureGuard(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

function expectFixtureGuard(root) {
  const project = join(root, "project");
  mkdirSync(join(project, "src"), { recursive: true });
  expect(fixtureIntact(root)).toBe(false);
  writeFileSync(join(project, "README.md"), "# Lab project\n");
  expect(fixtureIntact(root)).toBe(false);
  writeFileSync(join(project, "src", "app.ts"), "export const fixtureValue = 1;\n");
  expect(fixtureIntact(root)).toBe(false);
  writeFileSync(join(project, "src", "app.ts"), "export const fixtureValue = 2;\n");
  expect(fixtureIntact(root)).toBe(true);
  rmSync(join(project, "README.md"));
  expect(fixtureIntact(root)).toBe(false);
}

describe("accessibility lab replay check", () => {
  it("accepts only the kind, window type and dialog classes discovery recorded", () => {
    const chat = { kind: "window", windowType: "chat" };
    expect(sameSurface({ kind: "window", windowId: "chat-ab12", classes: [] }, chat)).toBe(true);
    expect(sameSurface({ kind: "window", windowId: "files", classes: [] }, chat)).toBe(false);
    expect(sameSurface({ kind: "dialog", windowId: null, classes: [] }, chat)).toBe(false);
    expect(sameSurface(null, chat)).toBe(false);
    const confirm = { kind: "dialog", windowType: "files", classes: ["confirm"] };
    expect(
      sameSurface({ kind: "dialog", windowId: null, classes: ["confirm", "x"] }, confirm),
    ).toBe(true);
    expect(sameSurface({ kind: "dialog", windowId: null, classes: ["error"] }, confirm)).toBe(
      false,
    );
    expect(sameSurface({ kind: "window", windowId: "files", classes: ["confirm"] }, confirm)).toBe(
      false,
    );
    expect(sameSurface({ kind: "dialog", windowId: null, classes: [] }, { kind: "dialog" })).toBe(
      true,
    );
  });
});

describe("accessibility lab request guard", () => {
  it("lets local and loopback reads through", () => {
    expect(requestVerdict("http://localhost:41983/api/chats", "GET")).toBe("allow");
    expect(requestVerdict("http://127.0.0.1:1/x", "POST")).toBe("allow");
    expect(requestVerdict("http://[::1]:1/x", "GET")).toBe("allow");
    expect(requestVerdict("file:///D:/lab/clean.html", "GET")).toBe("allow");
    expect(requestVerdict("data:text/plain,x", "GET")).toBe("allow");
  });

  it("stops everything beyond loopback and anything that deletes", () => {
    expect(requestVerdict("https://example.com/font.woff2", "GET")).toBe("external");
    expect(requestVerdict("not a url", "GET")).toBe("external");
    expect(requestVerdict("http://localhost:1/api/chats/x", "DELETE")).toBe("destructive");
    expect(requestVerdict("http://localhost:1/api/files/delete", "POST")).toBe("destructive");
    expect(requestVerdict("http://localhost:1/api/chats/deleted-chat", "POST")).toBe("destructive");
    expect(requestVerdict("http://localhost:1/api/x/remove?id=1", "PUT")).toBe("destructive");
    expect(requestVerdict("http://localhost:1/api/files/delete", "GET")).toBe("allow");
    expect(requestVerdict("http://localhost:1/api/deleteable-things", "POST")).toBe("allow");
    expect(requestVerdict("http://localhost:1/api/memory/m1/forget", "POST")).toBe("destructive");
    expect(requestVerdict("http://localhost:1/api/x/authorization/revoke", "POST")).toBe(
      "destructive",
    );
  });

  it("answers the native picker as unsupported and stops any attempt to open it", () => {
    expect(requestVerdict("http://localhost:1/api/native-file-dialog/capability", "GET")).toBe(
      "no-native-dialog",
    );
    expect(requestVerdict("http://localhost:1/api/native-file-dialog/open", "POST")).toBe(
      "native-dialog",
    );
  });
});

describe("accessibility lab private paths and axe stand-ins", () => {
  it("lists the state, fixture, checkout and home folders, longest first", () => {
    const paths = privatePaths({ stateDir: "D:\\lab\\state-long-name", fixtureDir: "D:\\lab\\fx" });
    expect(paths).toContain("D:\\lab\\fx");
    expect(paths.length).toBeGreaterThanOrEqual(3);
    for (let index = 1; index < paths.length; index += 1) {
      expect(paths[index - 1].length).toBeGreaterThanOrEqual(paths[index].length);
    }
  });

  it("keys an axe node it cannot find again by rule and target", () => {
    const element = targetElement("color-contrast", [["my-host", ".x"]]);
    expect(element.anchor).toBe('axe-target=color-contrast:[["my-host",".x"]]');
    expect(element.label).toBe("");
  });
});

describe("accessibility lab result and report", () => {
  it("builds a complete result with findings and exit 1", () => {
    const out = result({
      control: passedControl,
      keiko: keikoRaw({ surfaces: [...surfaces, editor], coverage, observations: [observation] }),
    });
    expect(out.exitCode).toBe(EXIT.findings);
    expect(out.complete).toBe(true);
    expect(out.counts).toEqual({ surfaces: 2, findings: 1, review: 0 });
    expect(out.surfaces[1].name).toBe("Editor — <fixture>\\project");
    expect(JSON.stringify(out)).not.toContain("D:\\lab");
  });

  it("does not count a run without the control, the Keiko part or with errors", () => {
    expect(result({}).exitCode).toBe(EXIT.benchFailed);
    const withErrors = result({
      control: passedControl,
      keiko: keikoRaw({
        surfaces,
        coverage,
        errors: [{ surface: "shell", measurement: "axe", message: "at C:\\x\\y" }],
      }),
    });
    expect(withErrors.exitCode).toBe(EXIT.benchFailed);
    expect(withErrors.complete).toBe(false);
    expect(withErrors.errors[0].message).toBe("at <path>");
  });

  it("marks a quick run as not complete even when it is clean", () => {
    const quick = runPlan("quick");
    const out = buildResult({
      raw: { control: passedControl, keiko: keikoRaw({ surfaces, coverage }) },
      meta: { ...meta, mode: "quick" },
      plan: quick,
      conditions: conditionsOf(quick),
      paths: [],
    });
    expect(out.exitCode).toBe(EXIT.clean);
    expect(out.complete).toBe(false);
    expect(renderReport(out)).toContain("**Partial run**");
  });

  it("renders the table by window and criterion, each finding with its clause and the review list", () => {
    const review = {
      ...observation,
      outcome: "review",
      measurement: "reflow",
      criterion: "1.4.10",
      detail: "exemption | candidate",
    };
    const out = result({
      control: passedControl,
      keiko: {
        surfaces: [...surfaces, editor],
        coverage,
        observations: [observation, review],
        errors: [],
        skipped: [{ parent: "shell", control: "Light mode", reason: "changes a preference" }],
      },
    });
    const report = renderReport(out);
    expect(report).toContain("| Window | 2.4.7 |");
    expect(report).toContain("| Editor — <fixture>\\project | 1 |");
    expect(report).toContain("### F1 · 2.4.7 Focus Visible (AA) · Focus not visible");
    expect(report).toContain("- EN 301 549: 9.2.4.7");
    expect(report).toContain("screenshots/k.png");
    expect(report).toContain("exemption \\| candidate");
    expect(report).toContain("Light mode in Workspace shell: changes a preference");
    expect(report).toContain("never claims conformity");
    expect(report).toContain("## What a machine cannot judge");
  });

  it("says plainly when nothing was found and when the run does not count", () => {
    const clean = renderReport(
      result({
        control: passedControl,
        keiko: keikoRaw({ surfaces, coverage }),
      }),
    );
    expect(clean).toContain("Complete, no findings.");
    expect(clean).toContain("No findings.");
    const failed = renderReport(
      result({
        control: {
          verdict: { passed: false, cases: [], missed: ["motion"], falseFindings: [] },
          errors: [],
        },
        keiko: keikoRaw({ surfaces, coverage }),
      }),
    );
    expect(failed).toContain("**The run does not count**");
    expect(failed).toContain("- the negative control missed: motion");
  });

  it("lists surfaces reached in one language for review and fails on a stopped delete request", () => {
    const out = buildResult({
      raw: {
        control: passedControl,
        keiko: keikoRaw({
          surfaces,
          coverage,
          observations: [],
          errors: [],
          oneLanguage: [{ key: surfaces[0].key, languages: ["en"] }],
          blocked: {
            external: 2,
            destructive: [{ method: "POST", path: "/api/files/delete", count: 1 }],
          },
        }),
      },
      meta,
      plan: runPlan("standard"),
      conditions: conditionsOf(runPlan("standard")),
      paths: [],
    });
    expect(out.exitCode).toBe(EXIT.benchFailed);
    expect(out.failures).toContain(
      "the bench stopped 1 delete or native-picker requests a control sent",
    );
    const text = renderReport(out);
    expect(text).toContain("Surfaces reached in one language only");
    expect(text).toContain(": en only");
    expect(text).toContain("- 2 requests beyond loopback");
    expect(text).toContain("- POST /api/files/delete: 1 times");
  });
});

describe("accessibility lab command line", () => {
  const dirs = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("parses the modes, compare and keep, and refuses the rest", () => {
    expect(parseArgs([])).toEqual({
      mode: "standard",
      compare: undefined,
      keep: false,
      help: false,
    });
    expect(parseArgs(["--quick", "--keep"])).toMatchObject({ mode: "quick", keep: true });
    expect(parseArgs(["--full", "--compare", "a/result.json"])).toMatchObject({
      mode: "full",
      compare: "a/result.json",
    });
    expect(parseArgs(["-h"]).help).toBe(true);
    expect(() => parseArgs(["--quick", "--full"])).toThrow(/exclude/u);
    expect(() => parseArgs(["--compare"])).toThrow(/needs the path/u);
    expect(() => parseArgs(["--compare", "--keep"])).toThrow(/needs the path/u);
    expect(() => parseArgs(["--fast"])).toThrow(/Unknown option/u);
  });

  it("names the build outputs a run needs", () => {
    const root = mkdtempSync(join(tmpdir(), "a11y-lab-build-"));
    dirs.push(root);
    expect(missingBuild(root)).toHaveLength(3);
    mkdirSync(join(root, "dist", "ui", "static"), { recursive: true });
    writeFileSync(join(root, "dist", "ui", "static", "index.html"), "");
    expect(missingBuild(root)).toEqual([
      join("packages", "keiko-server", "dist", "index.js"),
      join("packages", "keiko-contracts", "dist", "index.js"),
    ]);
  });

  it("reads the --compare file up front and refuses a missing, malformed or foreign one", () => {
    const root = mkdtempSync(join(tmpdir(), "a11y-lab-compare-"));
    dirs.push(root);
    const file = (name, text) => {
      writeFileSync(join(root, name), text);
      return join(root, name);
    };
    expect(readComparison(join(root, "missing.json")).reason).toMatch(/no result file/u);
    expect(readComparison(file("bad.json", "{")).reason).toMatch(/is not JSON/u);
    expect(readComparison(file("null.json", "null")).reason).toMatch(
      /not an accessibility-lab result/u,
    );
    expect(readComparison(file("other.json", '{"a":1}')).reason).toMatch(
      /not an accessibility-lab/u,
    );
    for (const entry of ["null", "1", "{}", '{"key":""}', '{"key":7}']) {
      const path = file("entry.json", `{"mode":"standard","findings":[${entry}]}`);
      expect(readComparison(path).reason, entry).toMatch(/not an accessibility-lab result/u);
    }
    for (const exit of ["", ',"exitCode":2']) {
      const path = file("failed.json", `{"mode":"standard","findings":[{"key":"a"}]${exit}}`);
      expect(readComparison(path).reason, exit).toMatch(/does not count/u);
    }
    const good = readComparison(
      file("good.json", '{"mode":"standard","findings":[],"exitCode":1}'),
    );
    expect(good).toEqual({ previous: { mode: "standard", findings: [], exitCode: 1 } });
  });

  it("marks a compared run incomplete when the mode or the findings differ", () => {
    const run = (mode, keys) => ({
      mode,
      exitCode: 1,
      complete: true,
      failures: [],
      findings: keys.map((key) => ({ key, outcome: "finding" })),
    });
    const same = run("standard", ["a"]);
    expect(applyComparison(same, run("standard", ["a"]))).toBe(1);
    expect(same.complete).toBe(true);
    const otherMode = run("standard", ["a"]);
    expect(applyComparison(otherMode, run("quick", ["a"]))).toBe(2);
    expect(otherMode).toMatchObject({ complete: false, exitCode: 2 });
    expect(otherMode.failures).toEqual(["the earlier run used mode quick"]);
    const differs = run("standard", ["a"]);
    expect(applyComparison(differs, run("standard", ["b"]))).toBe(2);
    expect(differs.failures).toEqual(["two runs differ in their findings"]);
    expect(applyComparison(run("standard", []), undefined)).toBe(1);
  });

  it("points the only provider at the loopback mock and names runs by time", () => {
    const config = runtimeConfig(40123);
    expect(config.providers).toEqual([
      expect.objectContaining({ baseUrl: "http://127.0.0.1:40123/v1", maxRetries: 0 }),
    ]);
    expect(config.capabilities[0].id).toBe(config.providers[0].modelId);
    expect(runId(new Date("2026-12-23T14:05:06.789Z"), "abcdef")).toBe("20261223T140506Z-abcdef");
  });
});

describe("accessibility lab hand-over to the suite", () => {
  const env = {
    [LAB_ENV.uiPort]: "40001",
    [LAB_ENV.bffPort]: "40002",
    [LAB_ENV.nextPort]: "40003",
    [LAB_ENV.modelPort]: "40004",
    [LAB_ENV.secret]: "s".repeat(43),
    [LAB_ENV.stateDir]: join(tmpdir(), "state"),
    [LAB_ENV.fixtureDir]: join(tmpdir(), "fixtures"),
    [LAB_ENV.runtimeConfig]: join(tmpdir(), "state", "c.json"),
    [LAB_ENV.outDir]: join(tmpdir(), "out"),
  };

  it("reads a valid run and defaults to the standard mode", () => {
    expect(readLabEnv(env)).toMatchObject({ ports: { ui: 40001, model: 40004 }, mode: "standard" });
  });

  it("refuses missing, malformed or shared values", () => {
    expect(() => readLabEnv({})).toThrow(/SECRET/u);
    expect(() => readLabEnv({ ...env, [LAB_ENV.secret]: "short" })).toThrow(/too short/u);
    expect(() => readLabEnv({ ...env, [LAB_ENV.uiPort]: "80" })).toThrow(/UI_PORT/u);
    expect(() => readLabEnv({ ...env, [LAB_ENV.uiPort]: "4x001" })).toThrow(/UI_PORT/u);
    expect(() => readLabEnv({ ...env, [LAB_ENV.bffPort]: "40001" })).toThrow(
      /four different ports/u,
    );
    expect(() => readLabEnv({ ...env, [LAB_ENV.stateDir]: "relative/state" })).toThrow(/absolute/u);
    expect(() => readLabEnv({ ...env, [LAB_ENV.mode]: "turbo" })).toThrow(/MODE/u);
  });
});

describe("accessibility lab condition plan", () => {
  it("measures both themes and languages, three contrast modes and three zoom levels in a standard run", () => {
    expect(plan.complete).toBe(true);
    expect(plan.sessions).toHaveLength(THEMES.length * LANGUAGES.length);
    const conditions = conditionsOf(plan);
    for (const mode of CONTRAST_MODES)
      expect(conditions.some((entry) => entry.includes(`/${mode}/`))).toBe(true);
    for (const zoom of Object.keys(ZOOMS))
      expect(conditions.some((entry) => entry.endsWith(`/${zoom}%`))).toBe(true);
    expect(conditions).toContain("light/baseline/en/100%/reduced-motion");
  });

  it("runs theme-independent measurements once per language", () => {
    const steps = (theme, lang) =>
      plan.sessions
        .find((session) => session.theme === theme && session.lang === lang)
        .steps.flatMap((step) => step.measurements);
    expect(steps("dark", "de")).toContain("target-size");
    expect(steps("light", "de")).not.toContain("target-size");
  });

  it("covers the full product of conditions in a full run and one condition in a quick run", () => {
    const full = runPlan("full");
    expect(conditionsOf(full).filter((entry) => !entry.endsWith("reduced-motion"))).toHaveLength(
      36,
    );
    const quick = runPlan("quick");
    expect(quick.complete).toBe(false);
    expect(conditionsOf(quick)).toEqual([
      "dark/baseline/en/100%",
      "dark/baseline/en/100%/reduced-motion",
    ]);
  });
});

describe("accessibility lab axe mapping", () => {
  it("takes the first success-criterion tag of a rule", () => {
    expect(criterionOfRule(["cat.forms", "wcag2a", "wcag412", "wcag131"])).toBe("4.1.2");
    expect(criterionOfRule(["best-practice"])).toBeUndefined();
    expect(criterionOfRule([])).toBeUndefined();
  });
});
