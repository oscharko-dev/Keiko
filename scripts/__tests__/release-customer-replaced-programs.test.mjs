import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { searchDefect, searchPlan } from "../testing/release-lab/customer-coding-task.mjs";
import {
  attemptsIn,
  countByProgram,
  lacksGuard,
  noticeDefect,
  openConsentDefect,
  refusedApprovalDefect,
  replacedVerdict,
  runtimeChains,
} from "../testing/release-lab/customer-replaced-programs.mjs";

describe("programs that protection software replaces", () => {
  it("counts every start by program and neither ends nor torn lines", () => {
    const text = [
      "2026-12-22T14:00:00.0000000Z started keiko-runtime-supervisor.exe",
      "2026-12-22T14:00:30.0000000Z ended keiko-runtime-supervisor.exe",
      "2026-12-22T14:00:31.0000000Z started KEIKO-RUNTIME-SUPERVISOR.EXE",
      "2026-12-22T14:00:32.0000000Z started rg.exe",
      "2026-12-22T14:0",
      "",
    ].join("\r\n");
    expect(countByProgram(attemptsIn(text))).toEqual({
      "keiko-runtime-supervisor.exe": 2,
      "rg.exe": 1,
    });
  });

  it("shows by which programs the runtime was started", () => {
    const entry = (pid, parent, name) => ({ pid, parent, name, created: "1" });
    const table = [entry(1, 0, "node.exe"), entry(2, 1, "keiko-runtime-supervisor.exe")];
    expect(runtimeChains(table)).toEqual([]);
    expect(
      runtimeChains([...table, entry(3, 2, "OpenCode.exe"), entry(4, 1, "opencode.exe")]),
    ).toEqual([
      "node.exe > keiko-runtime-supervisor.exe > opencode.exe",
      "node.exe > opencode.exe",
    ]);
  });

  const done = { state: "succeeded", told: "{}" };
  const coded = { ...done, verdict: "task-completed" };
  const START = { button: "Start coding run", inSight: true };
  const asked = { ...coded, buttons: [START, { button: "1 Approve once", inSight: true }] };
  const all = {
    ...{ first: done, second: done, refused: done, found: done, later: done, window: done },
    coding: [coded, coded, asked, coded, coded, coded],
    maven: [done, done],
    consent: done,
  };

  it("names the first thing a person could not do", () => {
    expect(replacedVerdict(all)).toBe("works-without-programs");
    const failed = { state: "failed", told: "{}" };
    expect(replacedVerdict({ ...all, first: failed })).toBe("first-task-failed");
    expect(replacedVerdict({ ...all, second: { broke: "x" } })).toBe("second-task-broke");
    const refused = { ...done, verdict: "edits-refused" };
    expect(replacedVerdict({ ...all, coding: [coded, refused] })).toBe(
      "local-full-access-edits-refused",
    );
    expect(replacedVerdict({ ...all, coding: [coded, coded, asked, {}] })).toBe(
      "worktree-ask-first-broke",
    );
    expect(replacedVerdict({ ...all, coding: [{ ...coded, state: "failed" }] })).toBe(
      "worktree-full-access-failed",
    );
    const red = { ...done, defect: "failed" };
    expect(replacedVerdict({ ...all, maven: [red, done] })).toBe(
      "maven-worktree-full-access-failed",
    );
    expect(replacedVerdict({ ...all, maven: [done, { broke: "x" }] })).toBe(
      "maven-local-full-access-broke",
    );
    // The person's own Maven failed too, so nobody asked Keiko for it.
    expect(replacedVerdict({ ...all, maven: undefined })).toBe("maven-not-measured");
    expect(replacedVerdict({ ...all, found: { ...done, defect: "search-without-the-hit" } })).toBe(
      "search-without-the-hit",
    );
    expect(replacedVerdict({ ...all, found: { broke: "x" } })).toBe("search-broke");
    expect(replacedVerdict({ ...all, consent: undefined })).toBe("open-consent-broke");
    expect(replacedVerdict({ ...all, refused: { broke: "x" } })).toBe("refused-approval-broke");
    expect(replacedVerdict({ ...all, later: { ...done, state: "no-end" } })).toBe(
      "later-task-no-end",
    );
  });

  it("requires every button on the screen, and measures them on the small one", () => {
    const buttons = [START, { button: "Apply change", inSight: false }];
    const coding = (small, wide = coded) => ({
      ...all,
      coding: [wide, coded, small, coded, coded],
    });
    expect(replacedVerdict(coding({ ...coded, buttons }))).toBe(
      "local-ask-first-button-out-of-sight",
    );
    expect(replacedVerdict(coding({ ...coded, buttons: [START] }))).toBe(
      "local-ask-first-buttons-not-measured",
    );
    expect(replacedVerdict(coding(asked, { ...coded, buttons }))).toBe(
      "worktree-full-access-button-out-of-sight",
    );
  });

  const NOT_NEEDED = { needed: false, shown: false, closable: false, gone: false };
  const CLOSED = { needed: true, shown: true, closable: true, gone: true };
  const QUIET = { ...NOT_NEEDED, needed: true };

  it.each([
    ["no window at all", [], undefined],
    ["a guarded run without it", [NOT_NEEDED, NOT_NEEDED], undefined],
    ["the first that needs it, then silence", [NOT_NEEDED, CLOSED, QUIET, QUIET], undefined],
    ["a window that broke before the first", [undefined, CLOSED, undefined, QUIET], undefined],
    ["none where one is needed", [QUIET], "notice-missing"],
    ["one without a close icon", [{ ...CLOSED, closable: false }], "notice-not-closable"],
    ["one that stays after the click", [{ ...CLOSED, gone: false }], "notice-stayed"],
    ["one that returns with the next task", [CLOSED, QUIET, CLOSED], "notice-came-back"],
    ["one for a guarded run", [{ ...CLOSED, needed: false }], "notice-without-a-reason"],
  ])("judges the notice about a missing guard: %s", (_name, notices, defect) => {
    expect(noticeDefect(notices, false)).toBe(defect);
  });

  it("does not take silence for a pass on a machine that lacks the guard", () => {
    expect(noticeDefect([undefined], true)).toBe("notice-not-measured");
    expect(noticeDefect([NOT_NEEDED, undefined], true)).toBe("missing-guard-not-named");
    expect(noticeDefect([NOT_NEEDED, CLOSED, QUIET], true)).toBeUndefined();
    expect(replacedVerdict({ ...all, guardMissing: true })).toBe("notice-not-measured");
    expect(["closed-with-0", "refused", "libraries-refused"].every(lacksGuard)).toBe(true);
    expect(["nothing", "step-node-open", "quarantined", undefined].some(lacksGuard)).toBe(false);
  });

  it("expects the notice once before and once again after a restart", () => {
    const [first, ...others] = all.coding;
    const coding = [
      { ...first, notice: CLOSED },
      ...others.map((way) => ({ ...way, notice: QUIET })),
    ];
    const window = (notice) => ({ ...all, coding, window: { ...done, notice } });
    expect(replacedVerdict(window(CLOSED))).toBe("works-without-programs");
    expect(replacedVerdict(window(QUIET))).toBe("notice-missing");
    const maven = [{ ...done, notice: CLOSED }, done];
    expect(replacedVerdict({ ...window(CLOSED), maven })).toBe("notice-came-back");
    expect(replacedVerdict({ ...all, window: { broke: "x" } })).toBe("window-after-restart-broke");
  });

  it("needs an answer to tell that a refused approval was kept", () => {
    expect(refusedApprovalDefect(undefined)).toBe("refused-approval-not-measured");
    expect(refusedApprovalDefect({ status: "denied" })).toBeUndefined();
    expect(refusedApprovalDefect({ status: "completed" })).toBe("ran-after-a-refused-approval");
  });

  it("believes the file a script left, not the question, about an open consent", () => {
    const verdict = (facts) =>
      openConsentDefect({
        seen: true,
        guarded: false,
        ran: false,
        asked: true,
        answered: false,
        ...facts,
      });
    expect(verdict({})).toBeUndefined();
    expect(verdict({ ran: true })).toBe("ran-without-consent");
    expect(verdict({ asked: false, answered: true })).toBe("consent-not-asked");
    expect(verdict({ asked: false })).toBe("open-consent-not-measured");
    expect(verdict({ asked: false, ran: true })).toBe("ran-without-consent");
    expect(verdict({ guarded: true })).toBeUndefined();
    expect(verdict({ seen: false, guarded: true })).toBe("open-consent-not-measured");
    // A run that ended on its own proved nothing, although nothing says that it had no guard.
    expect(verdict({ guarded: true, asked: false })).toBe("open-consent-not-measured");
    // In the sandbox the scripts may run without a question in Full access.
    expect(verdict({ guarded: true, ran: true, asked: false, answered: true })).toBeUndefined();
  });

  it("takes an empty search for a text that is there as a defect", () => {
    const answered = (content) => {
      const plan = searchPlan();
      expect(plan.next(undefined, {}).name).toBe("keiko_repository_search");
      expect(plan.next(undefined, { content })).toBeUndefined();
      return searchDefect(plan);
    };
    expect(answered('{"hits":[{"path":"src/sum.js"}]}')).toBeUndefined();
    expect(answered('{"hits":[]}')).toBe("search-without-the-hit");
    expect(searchDefect(searchPlan())).toBe("search-not-measured");
  });

  it("measures every answer the job script knows, and no other", () => {
    const workflow = readFileSync(".github/workflows/coding-workbench-customer-shape.yml", "utf8");
    const script = readFileSync("scripts/testing/release-lab/customer-applocker.ps1", "utf8");
    const [line] = /^ {8}answer: .*$/mu.exec(workflow);
    const measured = [...line.matchAll(/'(\[[^']+\])'/gu)]
      .flatMap(([, list]) => JSON.parse(list))
      .map((name) => name.split(".")[0]);
    const [, known] = /\[ValidateSet\(([^)]*)\)\]\[string\]\$Replaced/u.exec(script);
    expect([...new Set(measured)].toSorted()).toEqual(
      [...known.matchAll(/'([^']+)'/gu)].map(([, name]) => name).toSorted(),
    );
  });
});
