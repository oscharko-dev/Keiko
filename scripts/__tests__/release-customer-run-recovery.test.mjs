import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MODEL_FAULTS } from "../lib/customer-shape-litellm-twin.mjs";
import {
  activationFacts,
  busyShare,
  startFacts,
  startsDefect,
} from "../testing/release-lab/customer-starts.mjs";
import { showsTheLock } from "../testing/release-lab/windows-reboot-chain.mjs";
import { parseProcess, programPurpose } from "../testing/release-lab/customer-processes.mjs";
import {
  lockedBy,
  command,
  BREAKS,
  newPrograms,
  brokenPlan,
  recordedFacts,
  recoveryDefect,
} from "../testing/release-lab/customer-run-recovery.mjs";

const answered = (outcome) => [{ step: "same-window", outcome }];
const good = {
  ...{ broke: true, changed: true, kept: true, state: "recovery-required" },
  ...{ confirmed: "confirmed", answers: answered("ended") },
};
const killed = { ends: "outermost" };
const mistake = { place: "changes", mistake: { times: 1 } };
const lasting = { place: "changes", mistake: { times: 12 } };

describe("a run that breaks in the middle", () => {
  let root;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "keiko-breaks-"));
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src", "sum.js"), "return a - b;\n");
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const namesOf = (way) => {
    const plan = brokenPlan(root, way);
    const names = [];
    for (let step = plan.next(); step !== undefined; step = plan.next()) {
      names.push(step.fault ?? step.name);
    }
    return names;
  };

  it("puts the model's mistake at the step the way names", () => {
    const edit = "keiko_changeset_edit";
    const check = "keiko_verification";
    const at = (place) => namesOf({ place, mistake: { fault: "cut-stream", times: 1 } });
    expect(at("first")).toEqual(["cut-stream", edit, check]);
    expect(at("changes")).toEqual([edit, "cut-stream", check]);
    expect(at("check")).toEqual([edit, check, "cut-stream"]);
    expect(namesOf(killed)).toEqual([edit, check]);
  });

  it("measures every fault of the model once and lasting at every step", () => {
    // Two groups may measure the same ways on different machines.
    const names = [...new Set(Object.values(BREAKS).flat())].map(({ name }) => name);
    expect(new Set(names).size).toBe(names.length);
    for (const fault of MODEL_FAULTS) {
      for (const place of ["first", "changes", "check"]) {
        expect(names).toContain(`${fault}-${place}-once`);
        expect(names).toContain(`${fault}-${place}-lasting`);
      }
    }
    expect(BREAKS.tools[0]).toMatchObject({
      name: "text-then-foreign-tool-changes-once",
      mistake: { name: "bash", text: "I will run the tests now.", times: 1 },
    });
  });

  it("gives every group a machine", () => {
    const workflow = readFileSync(".github/workflows/coding-workbench-customer-shape.yml", "utf8");
    const used = [
      ...workflow.matchAll(
        /"(?:closed-with-0|nothing|(?:very-)?slow-shell|closed-never)\.([a-z-]+)"/gu,
      ),
    ].map(([, group]) => group);
    expect([...new Set(used)].toSorted()).toEqual(Object.keys(BREAKS).toSorted());
  });

  it("accepts a run only after which the same window works on", () => {
    expect(recoveryDefect(killed, good)).toBeUndefined();
    expect(recoveryDefect(lasting, { ...good, state: "failed", confirmed: undefined })).toBe(
      undefined,
    );
    const broken = [
      [killed, { broke: false }, "not-measured"],
      [killed, { changed: false }, "changes-not-made"],
      [killed, { kept: false }, "changes-lost"],
      [killed, { confirmed: undefined }, "recovery-not-offered"],
      [killed, { confirmed: "not-accepted" }, "recovery-not-accepted"],
      [killed, { answers: answered("refused") }, "next-message-refused"],
      [mistake, {}, "recovery-without-a-reason"],
    ];
    for (const [way, facts, defect] of broken) {
      expect(recoveryDefect(way, { ...good, ...facts })).toBe(defect);
    }
  });

  it("hands the group of breaks through every script to the measurement", () => {
    const lab = "scripts/testing/release-lab";
    const text = (file) => readFileSync(file, "utf8");
    expect(text(".github/workflows/coding-workbench-customer-shape.yml")).toContain(
      "$params.CustomerProfile = 'windows-run-recovery'; $params.Breaks = $breaks",
    );
    expect(text(`${lab}/customer-applocker.ps1`)).toContain("Breaks = $Breaks;");
    expect(text(`${lab}/customer-applocker-worker.ps1`)).toContain(
      "$env:KEIKO_CUSTOMER_BREAKS = $config.Breaks",
    );
  });

  it("wants every message to run and no confirmation after a reported break", () => {
    const [way] = BREAKS["recovery-reported"];
    const answers = way.tries.map((step) => ({ step, outcome: "ended" }));
    const facts = { ...good, state: "failed", confirmed: undefined, answers };
    expect(recoveryDefect(way, facts)).toBeUndefined();
    expect(recoveryDefect(way, { ...facts, confirmed: "confirmed" })).toBe("recovery-still-asked");
    const asked = [answers[0], { ...answers[1], confirmed: "confirmed" }];
    expect(recoveryDefect(way, { ...facts, answers: asked })).toBe("recovery-still-asked");
    const stuck = [answers[0], { ...answers[1], outcome: "locked" }, answers[2]];
    expect(recoveryDefect(way, { ...facts, answers: stuck })).toBe("second-window-locked");
    const later = (refusedFirst) =>
      recoveryDefect(way, { ...facts, answers: [{ ...answers[0], refusedFirst }] });
    expect(later({ outcome: "refused", why: "active-run-conflict" })).toBe(
      "same-window-first-held-back",
    );
    expect(later({ outcome: "locked", why: "another-run-active" })).toBe(
      "same-window-first-held-back",
    );
    expect(later({ outcome: "refused", why: "action-finishing" })).toBeUndefined();
    expect(later({ outcome: "locked", why: "unnamed" })).toBeUndefined();
  });

  it("counts a run that one bad answer ended, although the person can go on", () => {
    const ended = { ...good, state: "failed" };
    const once = (fault) => ({ place: "changes", mistake: { times: 1, fault } });
    expect(recoveryDefect(once(), ended)).toBe("one-mistake-ended-the-run");
    expect(recoveryDefect(once(), { ...ended, state: "succeeded" })).toBeUndefined();
    expect(recoveryDefect(once("context-too-long"), ended)).toBeUndefined();
    expect(recoveryDefect({ ...once(), holds: true }, ended)).toBeUndefined();
    expect(recoveryDefect({ ...once(), mistake: { times: 12 } }, ended)).toBeUndefined();
  });

  it("judges a way out where the way names it", () => {
    const way = { ...killed, unconfirmed: true, judged: "confirm-in-first" };
    const refused = { step: "second-window", outcome: "refused" };
    const confirmed = (outcome) => ({ step: "confirm-in-first", outcome });
    const judge = (answers) => recoveryDefect(way, { ...good, answers });
    expect(judge([refused, confirmed("ended")])).toBeUndefined();
    expect(judge([{ ...refused, outcome: "ended" }])).toBeUndefined();
    expect(judge([refused, confirmed("refused")])).toBe("next-message-refused");
  });

  it("counts a recovery that only a stop brought up, and a run nobody can stop", () => {
    const running = { ...good, state: "running" };
    expect(recoveryDefect(mistake, { ...running, stoppedAs: "recovery-required" })).toBe(
      "recovery-without-a-reason",
    );
    expect(recoveryDefect(mistake, { ...running, stoppedAs: "not-stopped" })).toBe(
      "run-not-stopped",
    );
  });

  it("judges the first step of the person and no way out that worked later", () => {
    const answers = [...answered("refused"), { step: "restart", outcome: "ended" }];
    expect(recoveryDefect(killed, { ...good, answers })).toBe("next-message-refused");
    const twice = (again) =>
      recoveryDefect(killed, {
        ...good,
        answers: [{ step: "break-again", ...again }, ...answered("ended")],
      });
    expect(twice({ runId: "run-2", ended: "opencode.exe" })).toBeUndefined();
    expect(twice({ runId: "run-2", outcome: "ended" })).toBe("not-measured");
    expect(twice({ outcome: "refused" })).toBe("second-task-refused");
  });

  it("does not ask for changes before the model could make them, nor for an open recovery", () => {
    const first = { ...lasting, place: "first" };
    const facts = { ...good, state: "failed", confirmed: undefined, changed: false };
    expect(recoveryDefect(first, facts)).toBeUndefined();
    const held = { ...mistake, holds: true };
    expect(recoveryDefect(held, good)).toBeUndefined();
    const open = { ...killed, unconfirmed: true };
    expect(recoveryDefect(open, { ...good, confirmed: undefined })).toBeUndefined();
  });

  it("judges a file that stays held by the first message and by the result of the run", () => {
    const longer = Object.fromEntries(BREAKS["held-longer"].map((way) => [way.name, way]));
    const finished = { ...good, state: "succeeded", confirmed: undefined };
    expect(recoveryDefect(longer["held-long"], finished)).toBeUndefined();
    // The next message works, but the finished run was still called unfinished.
    expect(recoveryDefect(longer["held-long"], good)).toBe("held-file-became-recovery");
    const failed = { ...finished, state: "failed" };
    expect(recoveryDefect(longer["held-long"], failed)).toBe("held-file-ended-the-run");
    const untested = { ...failed, failureCode: "verification-not-evidenced" };
    expect(recoveryDefect(longer["held-long"], untested)).toBeUndefined();
    const late = [...answered("locked"), { step: "after-release", outcome: "ended" }];
    expect(recoveryDefect(longer["held-at-next-message"], { ...finished, answers: late })).toBe(
      "next-message-locked",
    );
    const open = [
      { step: "restart", outcome: "locked" },
      { step: "confirm-in-first", outcome: "ended" },
    ];
    const unconfirmed = longer["held-unconfirmed-restart"];
    expect(recoveryDefect(unconfirmed, { ...finished, answers: open })).toBeUndefined();
    const second = [{ step: "break-again", runId: "run-2" }, ...answered("ended")];
    expect(recoveryDefect(longer["held-twice"], { ...finished, answers: second })).toBe(
      "not-measured",
    );
  });

  it("asks that the person's other programs go on, and proves that a run met their numbers", () => {
    const [way] = BREAKS["other-programs"];
    const facts = { ...good, state: "succeeded", met: 1, lost: 0 };
    expect(recoveryDefect(way, facts)).toBeUndefined();
    expect(recoveryDefect(way, { ...facts, met: 0 })).toBe("not-measured");
    expect(recoveryDefect(way, { ...facts, met: 0, lost: 1 })).toBe("other-program-ended");
    expect(recoveryDefect(way, { ...facts, leftLater: [] })).toBeUndefined();
    expect(recoveryDefect(way, { ...facts, leftLater: [{ name: "git.exe" }] })).toBe(
      "programs-went-on",
    );
    const wentOn = [...answered("ended"), { ...answered("ended")[0], serverWentOn: true }];
    expect(recoveryDefect(way, { ...facts, met: 0, answers: wentOn })).toBe("keiko-did-not-stop");
    const later = [...answered("ended"), ...answered("ended-failed")];
    expect(recoveryDefect(way, { ...facts, answers: later })).toBe("a-message-did-not-run");
  });

  it("says what a left program does, but nothing else of its command line", () => {
    const what = (line) => programPurpose("git.exe", line);
    expect(what('"C:\\Program Files\\Git\\cmd\\git.exe" -C "C:\\a b" -c core.x=y status -z')).toBe(
      "status",
    );
    expect(what("git --no-pager --git-dir=C:\\a fsmonitor--daemon run")).toBe("fsmonitor--daemon");
    expect(what("git -C C:\\a")).toBeUndefined();
    expect(what("git C:\\secret")).toBeUndefined();
    expect(what('git -c user.name="Jane doe x" status')).toBe("status");
    expect(what("git doe")).toBeUndefined();
    expect(programPurpose("powershell.exe", "powershell Get-CimInstance Win32_Process")).toBe(
      "process-list",
    );
    expect(programPurpose("powershell.exe", "powershell -File C:\\a.ps1")).toBeUndefined();
  });

  it("recognises the reported lock only when a finished task and the next message show it", () => {
    const state = "recovery-required";
    expect(showsTheLock({ state, answers: [{ outcome: "locked" }] })).toBe(true);
    expect(showsTheLock({ state, answers: [{ outcome: "ended" }, { outcome: "locked" }] })).toBe(
      false,
    );
    expect(showsTheLock({ state: "failed", answers: [{ outcome: "locked" }] })).toBe(false);
    expect(showsTheLock({ state, answers: [] })).toBe(false);
  });

  it("judges a start by the first try and names what helped", () => {
    const ok = { code: 0 };
    const failed = { code: 1 };
    const judged = (...rounds) => startsDefect({ rounds });
    expect(judged({ start: ok, stop: ok })).toBeUndefined();
    expect(judged()).toBe("not-measured");
    const beside = (others) => ({ rounds: [{ start: ok, stop: ok }], others });
    expect(startsDefect(beside(0), { others: true })).toBe("not-measured");
    expect(startsDefect(beside(100), { others: true })).toBe("not-measured");
    expect(startsDefect(beside(100), { others: 100 })).toBeUndefined();
    expect(judged({ start: ok, stop: failed })).toBe("keiko-did-not-stop");
    expect(judged({ start: failed, again: ok, stop: ok })).toBe("a-start-needed-another-try");
    expect(judged({ start: failed, again: failed, patient: ok, stop: ok })).toBe(
      "a-start-needed-another-try",
    );
    expect(judged({ start: failed, again: failed, patient: failed, stop: ok })).toBe(
      "keiko-did-not-start",
    );
  });

  it("says how busy the processors were between two readings", () => {
    const reading = (user, idle) => [{ times: { user, sys: 0, idle } }];
    expect(busyShare(reading(0, 0), reading(75, 25))).toBe(75);
    expect(busyShare(reading(5, 5), reading(5, 105))).toBe(0);
    expect(busyShare(reading(5, 5), reading(5, 5))).toBe("unknown");
  });

  it("prints what every start recorded about the activated model", () => {
    const lines = [
      {
        ...{ op: "gateway.activation.persistence", ts: "2026-12-23T12:00:01.250Z" },
        extra: { change: "restored", count: 1, ownerCheck: "not-run" },
      },
      { op: "process.started", ts: "2026-12-23T12:00:02.000Z" },
      {
        ...{ op: "security.windows-owner-private.refused", ts: "2026-12-23T12:00:03.000Z" },
        extra: { phase: "inspect", failureKind: "not-started", path: "private" },
      },
    ];
    expect(activationFacts(lines)).toEqual([
      "12:00:01.250 gateway.activation.persistence change=restored count=1 ownerCheck=not-run",
      "12:00:03.000 security.windows-owner-private.refused phase=inspect failureKind=not-started",
    ]);
  });

  it("prints when a start began and how it was judged", () => {
    const lines = [
      { op: "process.started", ts: "2026-12-23T12:00:01.250Z", extra: { pid: 7 } },
      {
        ...{ op: "cli.lifecycle.health", ts: "2026-12-23T12:00:21.000Z" },
        extra: { phase: "start", outcome: "health-timeout", lifeSigns: 0, unreadableSigns: 0 },
      },
      { op: "gateway.request", ts: "2026-12-23T12:00:22.000Z" },
    ];
    expect(startFacts(lines)).toEqual([
      "12:00:01.250 process.started",
      "12:00:21.000 cli.lifecycle.health phase=start outcome=health-timeout lifeSigns=0 unreadableSigns=0",
    ]);
  });

  it("names why a window lets nobody send", () => {
    expect(lockedBy("Another coding run is already active in this installation, so")).toBe(
      "another-run-active",
    );
    expect(lockedBy("gemma-4-31b-it is not activated yet in this session.")).toBe(
      "model-not-activated",
    );
    expect(lockedBy("Failed")).toBe("unnamed");
  });

  it("prints closed facts of the run and of every refused start", () => {
    const lines = [
      {
        ...{ op: "coding-runtime.lifecycle", correlationId: "run-1" },
        ...{ ts: "2026-12-23T11:00:01.500Z", code: "stage=lifecycle:reason=stale-slot-reaped" },
      },
      {
        op: "coding-runtime.run",
        correlationId: "run-1",
        outcome: "failed",
        extra: { status: 429 },
      },
      { op: "coding-runtime.run", correlationId: "run-2", outcome: "failed" },
      { op: "server.start", correlationId: "other", extra: { code: "stage=start-scope:reason=x" } },
      { op: "editor.verification", correlationId: "run-1", outcome: "failed" },
    ];
    expect(recordedFacts(lines, "run-1")).toEqual([
      "coding-runtime.lifecycle code=stage=lifecycle:reason=stale-slot-reaped at=11:00:01",
      "coding-runtime.run outcome=failed status=429",
      "server.start code=stage=start-scope:reason=x",
    ]);
  });
});

describe("runs that change files and end as planned", () => {
  const way = BREAKS.surroundings.find(({ name }) => name === "editor");
  const more = { step: "change-again", outcome: "ended", wrote: true };
  const facts = {
    ...{ state: "succeeded", broke: true, changed: true, kept: true },
    answers: [more, more, more],
  };

  it("measures the same ways with and without the file scanner", () => {
    expect(BREAKS["surroundings-scanned"]).toBe(BREAKS.surroundings);
    expect(way.tries).toHaveLength(3);
  });

  it("asks every further task for its change and a finished run", () => {
    expect(recoveryDefect(way, facts)).toBeUndefined();
    const withLast = (last) => ({ ...facts, answers: [more, more, { ...more, ...last }] });
    expect(recoveryDefect(way, withLast({ wrote: false }))).toBe("change-not-made");
    const recovery = { outcome: "ended-recovery-required", state: "recovery-required" };
    expect(recoveryDefect(way, withLast(recovery))).toBe("recovery-without-a-reason");
    expect(recoveryDefect(way, withLast({ outcome: "refused" }))).toBe("further-task-refused");
    const first = { ...facts, state: "recovery-required", confirmed: "confirmed" };
    expect(recoveryDefect(way, first)).toBe("recovery-without-a-reason");
    expect(recoveryDefect(way, { ...facts, broke: false })).toBe("not-measured");
    const stopped = { ...facts, state: "running", stoppedAs: "cancelled" };
    expect(recoveryDefect(way, stopped)).toBe("run-cancelled");
    const lost = { ...facts, state: "failed", failureCode: "runtime-failed" };
    expect(recoveryDefect(way, lost)).toBe("run-runtime-failed");
    const unproven = { ...facts, state: "failed", failureCode: "verification-not-evidenced" };
    expect(recoveryDefect(way, unproven)).toBeUndefined();
  });

  it("keeps what a command printed, without what signs a browser in", () => {
    const said = "Keiko runs\r\nhttp://127.0.0.1:1983/#pairing=secret now";
    expect(command(() => said)).toMatchObject({
      code: 0,
      said: "Keiko runs | http://127.0.0.1:1983/ now",
    });
    const error = Object.assign(new Error("failed"), { status: 1, stderr: "failed to stop" });
    expect(
      command(() => {
        throw error;
      }),
    ).toMatchObject({ code: 1, said: "failed to stop" });
  });

  it("asks that nothing goes on after a stop", () => {
    const stopped = { step: "restart", outcome: "ended", leftAfterStop: [], serverWentOn: false };
    const withStop = (more) => ({ ...facts, answers: [...facts.answers, { ...stopped, ...more }] });
    expect(recoveryDefect(way, withStop({}))).toBeUndefined();
    expect(recoveryDefect(way, withStop({ outcome: "locked" }))).toBe("next-message-locked");
    expect(recoveryDefect(way, withStop({ serverWentOn: true }))).toBe("keiko-did-not-stop");
    expect(recoveryDefect(way, withStop({ stop: { code: 1, said: "" } }))).toBe(
      "keiko-did-not-stop",
    );
    expect(recoveryDefect(way, withStop({ start: { code: 1, said: "" } }))).toBe(
      "keiko-did-not-start",
    );
    expect(recoveryDefect(way, withStop({ leftAfterStop: ["opencode.exe"] }))).toBe(
      "programs-outlived-the-stop",
    );
  });

  it("names new programs that are not the lab's own", () => {
    // Read as the lab reads it, so the names of the fields are those of the process table.
    const entry = (name, pid, parent, created = "1") =>
      parseProcess(`${String(pid)} ${String(parent)} ${created} ${name}`);
    const before = [entry("lab.exe", 1, 0), entry("old.exe", 5, 0)];
    const table = [
      ...before,
      entry("browser.exe", 2, 1),
      entry("Left.exe", 3, 9),
      entry("reused.exe", 5, 9, "2"),
    ];
    expect(newPrograms(before, table, 1)).toEqual(["left.exe", "reused.exe"]);
  });
});
