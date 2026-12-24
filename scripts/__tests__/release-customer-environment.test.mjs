import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { dailyStartVerdict } from "../testing/release-lab/customer-daily-start.mjs";
import { installRequestedPackage } from "../testing/release-lab/customer-package.mjs";
import { failureTimeline, protectionRecords } from "../testing/release-lab/customer-product.mjs";
import {
  archiveVersion,
  assertCustomerReceipt,
  profileCases,
  profileDirectories,
  PROFILES,
  readCustomerProfile,
  selectedProfiles,
  summaryLane,
} from "../testing/release-lab/customer-receipts.mjs";
import {
  assertScriptsTrusted,
  endedAtRefusedSupervisor,
  onlyExpectedApprovals,
  refusedWithoutProgram,
  trustWhenAsked,
} from "../testing/release-lab/customer-workbench.mjs";

const HEX = "a".repeat(64);
const identity = {
  commit: "b".repeat(40),
  runId: "123",
  attempt: "2",
  labVersion: "1+c84e3df9e410",
};
const stage = { version: "2.0.0", sha256: HEX, buildCommit: "d".repeat(40) };
const windowsProfile = "windows-application-control";

function receipt({ condition: _condition, ...row }) {
  return {
    ...identity,
    schemaVersion: 1,
    profile: windowsProfile,
    ...row,
    tarballSha256: HEX,
    buildCommit: stage.buildCommit,
    elapsedMs: 120_000,
  };
}

function withReceipts(visit) {
  const dir = mkdtempSync(join(tmpdir(), "customer-receipt-test-"));
  try {
    for (const row of profileCases(windowsProfile, stage.version)) {
      writeFileSync(join(dir, `${row.file}.json`), JSON.stringify(receipt(row)));
    }
    visit(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("customer environment verdict", () => {
  it("requires the historical product failure and gives Windows availability no sandbox verdict", () => {
    expect(profileCases(windowsProfile)).toEqual([
      { file: "negative", version: "1.7.2", verdict: "supervisor-blocked" },
      {
        file: "negative-container-stopped",
        condition: "container-stopped",
        version: "1.7.2",
        verdict: "supervisor-blocked",
      },
      {
        file: "negative-helper-missing",
        condition: "helper-missing",
        version: "1.7.2",
        verdict: "runtime-unavailable",
      },
      {
        file: "negative-script-rules",
        condition: "script-rules",
        version: "1.7.2",
        verdict: "supervisor-blocked",
      },
      {
        file: "negative-programs-allowed",
        condition: "programs-allowed",
        version: "1.7.2",
        verdict: "edits-refused",
      },
      {
        file: "negative-reader-missing",
        condition: "reader-missing",
        version: "1.7.2",
        verdict: "runtime-unavailable",
      },
    ]);
    expect(profileCases("macos-seatbelt")).toEqual([
      { file: "reference", version: "1.7.2", verdict: "seatbelt" },
    ]);
    const staged = profileCases(windowsProfile, "2.0.0");
    expect(staged.map(({ file }) => file)).toEqual([
      "staged",
      "staged-container-stopped",
      "staged-helper-missing",
      "staged-script-rules",
      "staged-programs-allowed",
      "staged-reader-missing",
    ]);
    for (const { file, version, verdict } of staged) {
      expect(version).toBe("2.0.0");
      expect(verdict).toBe(
        /-(?:programs-allowed|reader-missing)$/u.test(file)
          ? "process-guard-active"
          : "process-guard-unavailable",
      );
    }
    expect(profileCases("workbench-memory")[0]).toEqual({
      file: "negative",
      version: "1.7.0",
      verdict: "memory-admission-wait",
    });
    for (const profile of ["workbench-recovery", "pod-turns"]) {
      expect(profileCases(profile)[0]).toMatchObject({ file: "negative", version: "1.7.1" });
    }
  });

  it("expects npm 1.7.2 to fail on an ordinary PC only for want of the shared folder", () => {
    const profile = "windows-ordinary-pc";
    expect(profileCases(profile)).toEqual([
      { file: "negative", version: "1.7.2", verdict: "publish-full-access-checks-unavailable" },
      {
        file: "negative-shared-node",
        condition: "shared-node",
        version: "1.7.2",
        verdict: "commit-on-server",
      },
    ]);
    expect(profileCases(profile, "2.0.0").map(({ verdict }) => verdict)).toEqual([
      "commit-on-server",
      "commit-on-server",
    ]);
  });

  it("runs the same Windows controls in the AppLocker job as the receipts expect", () => {
    const script = readFileSync("scripts/testing/release-lab/customer-applocker.ps1", "utf8");
    for (const profile of [
      windowsProfile,
      "windows-daily-start",
      "windows-publish",
      "windows-ordinary-pc",
      "windows-replaced-programs",
      "windows-run-recovery",
    ]) {
      const [, names] = new RegExp(`'${profile}' = ('.*')`, "u").exec(script);
      const controls = names.split(",").map((name) => name.trim().replaceAll("'", ""));
      expect(controls.toSorted()).toEqual(
        profileCases(profile)
          .map(({ file }) => file)
          .toSorted(),
      );
      const staged = controls.map((name) => name.replace(/^(?:negative|reference)/u, "staged"));
      expect(staged.toSorted()).toEqual(
        profileCases(profile, stage.version)
          .map(({ file }) => file)
          .toSorted(),
      );
    }
  });

  it("judges every step of a daily start", () => {
    const step = (refusal, passed) => ({ refusal, passed });
    expect(dailyStartVerdict([step("start-refused", true), step("stop-refused", true)])).toBe(
      "daily-start-complete",
    );
    expect(
      dailyStartVerdict([
        step("start-refused", true),
        step("browser-not-opened", false),
        step("stop-refused", false),
      ]),
    ).toBe("browser-not-opened+stop-refused");
    expect(profileCases("windows-daily-start", "2.0.0").map(({ verdict }) => verdict)).toEqual([
      "daily-start-complete",
      "daily-start-complete",
    ]);
  });

  it("reads the version a packed root archive carries", () => {
    const dir = mkdtempSync(join(tmpdir(), "customer-archive-test-"));
    try {
      mkdirSync(join(dir, "package"));
      writeFileSync(join(dir, "package", "package.json"), JSON.stringify({ version: "9.8.7" }));
      execFileSync("tar", ["-czf", "root.tgz", "package"], { cwd: dir });
      expect(archiveVersion(join(dir, "root.tgz"))).toBe("9.8.7");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("selects one calibration profile or the complete release set", () => {
    expect(selectedProfiles("all")).toEqual(Object.keys(PROFILES));
    expect(selectedProfiles(windowsProfile)).toEqual([windowsProfile]);
    expect([...selectedProfiles("windows-and-linux"), ...selectedProfiles("macos")].sort()).toEqual(
      Object.keys(PROFILES).sort(),
    );
    expect(selectedProfiles("macos")).toEqual([
      "macos-seatbelt",
      "macos-daily-start",
      "workbench-recovery",
    ]);
    for (const selection of [undefined, "", "none", "toString"]) {
      expect(() => selectedProfiles(selection)).toThrow("unknown customer environment profile");
    }
  });

  it("requires the exact receipt set and the nominated release archive", () => {
    withReceipts((dir) => {
      expect(readCustomerProfile(dir, windowsProfile, identity, stage)).toHaveLength(
        profileCases(windowsProfile, stage.version).length,
      );
      expect(() =>
        readCustomerProfile(dir, windowsProfile, identity, { ...stage, sha256: "f".repeat(64) }),
      ).toThrow("invalid or unexpected");
      rmSync(join(dir, "staged.json"));
      expect(() => readCustomerProfile(dir, windowsProfile, identity, stage)).toThrow(
        "missing or extra",
      );
    });
  });

  it("rejects the receipt of any case that ran on another package or commit", () => {
    withReceipts((dir) => {
      for (const row of profileCases(windowsProfile, stage.version)) {
        const path = join(dir, `${row.file}.json`);
        for (const other of [
          { tarballSha256: "f".repeat(64) },
          { buildCommit: "e".repeat(40) },
          { buildCommit: "published" },
        ]) {
          writeFileSync(path, JSON.stringify({ ...receipt(row), ...other }));
          expect(() => readCustomerProfile(dir, windowsProfile, identity, stage)).toThrow(
            "invalid or unexpected",
          );
        }
        writeFileSync(path, JSON.stringify(receipt(row)));
      }
      expect(readCustomerProfile(dir, windowsProfile, identity, stage)).not.toHaveLength(0);
    });
  });

  it("rejects extra or duplicate receipts", () => {
    withReceipts((dir) => {
      writeFileSync(join(dir, "staged-copy.json"), readFileSync(join(dir, "staged.json")));
      expect(() => readCustomerProfile(dir, windowsProfile, identity, stage)).toThrow(
        "missing or extra",
      );
    });
  });

  it.each([
    { verdict: "skipped" },
    { verdict: "sandbox-green" },
    { verdict: "setup-failed" },
    { attempt: "1" },
    { labVersion: "0+unknown" },
    { tarballSha256: [HEX] },
    { elapsedMs: 0 },
    { unreviewed: true },
  ])("rejects an invalid receipt %j", (change) => {
    const [row] = profileCases(windowsProfile, stage.version);
    const expected = {
      ...identity,
      profile: windowsProfile,
      schemaVersion: 1,
      ...row,
      buildCommit: stage.buildCommit,
      stagedSha256: HEX,
    };
    expect(() => assertCustomerReceipt({ ...receipt(row), ...change }, expected)).toThrow(
      "invalid or unexpected",
    );
  });
});

const candidate = {
  stagedSha256: HEX,
  candidateCommit: "c".repeat(40),
  selection: windowsProfile,
  refType: "branch",
};

describe("customer case package", () => {
  // The archive under test and the last release carry the same version, as a real candidate does.
  const archive = { ...stage, archive: "/lab/keiko-root.tgz" };
  const installs = (from, sha256) => {
    const asked = [];
    const prepare = (options) => {
      asked.push(options);
      return { from, productVersion: stage.version, tarballSha256: sha256 };
    };
    return { asked, prepare };
  };

  it("installs the archive under test in every case of a staged run", () => {
    for (const profile of Object.keys(PROFILES)) {
      for (const row of profileCases(profile, stage.version)) {
        const { asked, prepare } = installs("tarball", HEX);
        installRequestedPackage("/lab/out", row, archive, prepare);
        expect(asked, row.file).toEqual([
          { out: "/lab/out", from: "tarball", source: archive.archive, sha256: HEX },
        ]);
      }
    }
  });

  it("installs the published release in every control", () => {
    for (const row of Object.keys(PROFILES).flatMap((profile) => profileCases(profile))) {
      const { asked, prepare } = installs("npm", HEX);
      const install = () => installRequestedPackage("/lab/out", row, undefined, prepare);
      // A stand-in that answers with another version is refused for the same reason.
      expect(install, row.file).toThrow("not measured");
      expect(asked).toEqual([{ out: "/lab/out", from: "npm", source: row.version }]);
    }
  });

  it.each([
    ["the published release of the same version", "npm", "f".repeat(64), archive],
    ["another archive of the same version", "tarball", "f".repeat(64), archive],
    ["an archive without its commit", "tarball", HEX, { ...archive, buildCommit: "" }],
  ])("does not measure %s", (_name, from, sha256, requested) => {
    for (const row of profileCases(windowsProfile, stage.version)) {
      const { prepare } = installs(from, sha256);
      expect(() => installRequestedPackage("/lab/out", row, requested, prepare)).toThrow(
        "not measured",
      );
    }
  });
});

describe("customer environment summary lane", () => {
  it("never lets a candidate stand for a release archive", () => {
    expect(summaryLane(candidate).lane).toBe("candidate");
    for (const wrong of [
      { refType: "tag" },
      { stagedSha256: "" },
      { candidateCommit: "main" },
      { selection: "all", refType: undefined },
    ]) {
      expect(() => summaryLane({ ...candidate, ...wrong })).toThrow("candidate archive");
    }
  });

  it("approves a release archive only with every profile", () => {
    const release = { ...candidate, candidateCommit: "", selection: "all", refType: "tag" };
    expect(summaryLane(release).lane).toBe("staged");
    expect(() => summaryLane({ ...release, selection: windowsProfile })).toThrow("every customer");
    expect(summaryLane({ ...release, stagedSha256: "" }).lane).toBe("controls");
  });

  it("names the calling job of every lane as the workflows do", () => {
    const jobsOf = (file) => parse(readFileSync(`.github/workflows/${file}`, "utf8")).jobs;
    const portable = jobsOf("portable-assets.yml");
    const manual = jobsOf("coding-workbench-customer-shape.yml");
    const release = { ...candidate, candidateCommit: "", selection: "all", refType: "tag" };
    const controls = { ...release, stagedSha256: "" };
    expect(summaryLane(release).caller).toBe(portable["customer-environment"].name);
    expect(summaryLane(controls).caller).toBe(portable["customer-controls"].name);
    expect(summaryLane({ ...controls, refType: "branch" }).caller).toBe(
      manual["calibrate-customer-environment"].name,
    );
  });
});

describe("customer environment profile artifacts", () => {
  function withDirectory(folders, visit) {
    const dir = mkdtempSync(join(tmpdir(), "customer-artifacts-test-"));
    try {
      for (const folder of folders) mkdirSync(join(dir, folder));
      visit(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const profiles = Object.keys(PROFILES);
  const complete = profiles.map((profile) => `customer-controls-2-${profile}`);

  it("reads a single downloaded artifact from the target itself", () => {
    withDirectory([], (dir) => {
      expect(profileDirectories(dir, [windowsProfile], "controls", "2")).toEqual([dir]);
    });
  });

  it("requires one folder per profile for the complete set", () => {
    withDirectory(complete, (dir) => {
      expect(profileDirectories(dir, profiles, "controls", "2")).toEqual(
        complete.map((folder) => join(dir, folder)),
      );
      expect(() => profileDirectories(dir, profiles, "staged", "2")).toThrow("missing or extra");
    });
    for (const folders of [complete.slice(1), [...complete, "extra"]]) {
      withDirectory(folders, (dir) => {
        expect(() => profileDirectories(dir, profiles, "controls", "2")).toThrow(
          "missing or extra",
        );
      });
    }
  });
});

describe("missing Windows helper control", () => {
  const refusal = { status: 503, json: { error: { code: "CODING_RUNTIME_UNAVAILABLE" } } };
  const line = {
    op: "coding-runtime.dev-lane.refused",
    extra: { reason: "payload-missing" },
  };

  it("accepts only the refusal that names the incomplete runtime", () => {
    const reader = { ...line, extra: { reason: "secure-read-helper-missing" } };
    const other = { ...line, extra: { reason: "digest-mismatch" } };
    expect(refusedWithoutProgram(refusal, [line], "helper-missing")).toBe(true);
    expect(refusedWithoutProgram(refusal, [reader], "reader-missing")).toBe(true);
    // Each machine lost one program, so the answer for the other one is no proof.
    expect(refusedWithoutProgram(refusal, [reader], "helper-missing")).toBe(false);
    expect(refusedWithoutProgram(refusal, [line], "reader-missing")).toBe(false);
    expect(refusedWithoutProgram(refusal, [line], undefined)).toBe(false);
    expect(refusedWithoutProgram(refusal, [], "helper-missing")).toBe(false);
    expect(refusedWithoutProgram(refusal, [other], "helper-missing")).toBe(false);
    expect(refusedWithoutProgram({ status: 202, json: {} }, [line], "helper-missing")).toBe(false);
  });
});

describe("refused Windows supervisor control", () => {
  const refused = {
    op: "runtime.confinement.failed",
    correlationId: "run-1",
    errorKind: "internal",
    frames: ["packages/keiko-server/dist/coding-runtime/windowsUnguardedRuntime.js:33:9"],
  };
  const otherFrame = "packages/keiko-server/dist/coding-runtime/nativeRuntimeProcessBackend.js:1:1";

  it("accepts the refusal that escaped the start probe", () => {
    expect(endedAtRefusedSupervisor([refused], "run-1")).toBe(true);
  });

  it.each([
    ["another run", [{ ...refused, correlationId: "run-2" }]],
    ["another failure", [{ ...refused, frames: [otherFrame] }]],
    ["a failure without frames", [{ ...refused, frames: undefined }]],
    ["another error kind", [{ ...refused, errorKind: "conflict" }]],
    [
      "a run that had already fallen back",
      [refused, { op: "runtime.process-guard.unavailable", correlationId: "run-1" }],
    ],
    ["no failure at all", []],
  ])("rejects %s", (_name, lines) => {
    expect(endedAtRefusedSupervisor(lines, "run-1")).toBe(false);
  });
});

describe("records of the isolation of checks", () => {
  it("keeps counts, flags and closed words of successful lines and no other text", () => {
    const lines = [
      {
        op: "editor.verification.windows-step-refused",
        level: "info",
        pid: 4711,
        seq: 12,
        phase: "before-launch",
        refusalCode: 5,
        note: "C:\\Users\\person\\file",
      },
      {
        op: "coding-runtime.verification",
        level: "warn",
        steps: ["test:denied", "a person's text"],
        runDigest: "abcdef",
      },
      { op: "http.request", level: "error", status: 500 },
    ];
    expect(protectionRecords(lines).map((line) => JSON.parse(line))).toEqual([
      {
        op: "editor.verification.windows-step-refused",
        phase: "before-launch",
        refusalCode: 5,
      },
      { op: "coding-runtime.verification", steps: ["test:denied"] },
    ]);
  });
});

describe("the failures of a case's own server", () => {
  const observed = (diagnosticOperation, code) => ({
    op: "server.diagnostic.observation",
    level: "info",
    extra: { diagnosticOperation, code },
  });
  const read = (code) => observed("coding-runtime.workspace-read", code);

  it("keeps the first failure of a long case and counts what repeats", () => {
    const refused = { op: "coding-runtime.workspace-read", level: "warn", reason: "unstable" };
    const busy = { op: "task-workspace.lifecycle", level: "warn", failureKind: "RUN_ACTIVE" };
    const shown = failureTimeline([refused, ...Array.from({ length: 300 }, () => busy)]);
    expect(shown).toHaveLength(2);
    expect(shown[0]).toContain('"reason":"unstable"');
    expect(shown[1]).toMatch(/^300x .*"failureKind":"RUN_ACTIVE"/u);
  });

  it("shows why a file was not read, also from a routine line, and no file that was", () => {
    const lines = [read("TEXT_READ"), read("TEXT_REFUSED_EBUSY"), { op: "http.request" }];
    expect(failureTimeline(lines).map((line) => JSON.parse(line).code)).toEqual([
      "TEXT_REFUSED_EBUSY",
    ]);
  });

  it("shows a program file that Windows touched while it decided about a start", () => {
    const check = (code) => observed("coding-runtime.windows-program-probe", code);
    const shown = failureTimeline([check("PROBE_ANSWERED"), check("SAME_PROGRAM_NEW_TIME")]);
    expect(shown.map((line) => JSON.parse(line).code)).toEqual(["SAME_PROGRAM_NEW_TIME"]);
  });
});

describe("customer environment release workflow", () => {
  it("qualifies the one npm stage on the portable tag build's parallel path", () => {
    const { jobs } = parse(readFileSync(".github/workflows/portable-assets.yml", "utf8"));
    const {
      ["stage-npm-root"]: stage,
      ["customer-environment"]: gate,
      ["customer-controls"]: controls,
    } = jobs;
    expect(stage.needs).toBe("release-inputs");
    expect(controls.needs).toBe("release-inputs");
    expect(controls.if).toBe(stage.if);
    expect(controls.with).toEqual({ qualify_stage: false, tag_controls: true });
    expect(controls.uses).toBe(gate.uses);
    expect(gate).toMatchObject({
      needs: ["release-inputs", "stage-npm-root"],
      uses: "./.github/workflows/customer-environment-release-gate.yml",
      with: {
        qualify_stage: true,
        staged_root_artifact_id: "${{ needs.stage-npm-root.outputs.artifact-id }}",
        staged_root_sha256: "${{ needs.stage-npm-root.outputs.sha256 }}",
      },
    });
    expect(gate.if).toBe(
      stage.if.replace(" }}", " && needs.stage-npm-root.result == 'success' }}"),
    );
    for (const field of ["staged_root_artifact_id", "staged_root_sha256"]) {
      expect(gate.with[field]).toBe(jobs["qualify-npm-runtime"].with[field]);
    }
    const release = parse(readFileSync(".github/workflows/release.yml", "utf8"));
    for (const id of ["stage-npm-root", "qualify-npm-runtime", "customer-environment"]) {
      expect(release.jobs[id]).toBeUndefined();
    }
  });

  it("approves only what a step of the coding task may ask a person", () => {
    const sent = [];
    const session = { origin: "loopback", request: (...args) => sent.push(args) };
    let asks = false;
    const guarded = onlyExpectedApprovals(session, { mayAsk: () => asks });
    const approvals = "/api/coding-workbench/runtime/runs/run-1/approvals";
    expect(guarded.origin).toBe("loopback");
    guarded.request("GET", approvals);
    expect(() => guarded.request("POST", approvals, {})).toThrow(/governed step/u);
    asks = true;
    guarded.request("POST", approvals, {}, { timeout: 1 });
    expect(sent).toEqual([
      ["GET", approvals],
      ["POST", approvals, {}, { timeout: 1 }],
    ]);
  });

  it("allows the project's scripts once for every time the run stops to ask, never before", async () => {
    const waiting = { state: "paused", pauseReason: "workspace-script-trust" };
    const answers = [{ state: "running" }, { state: "paused" }, waiting, waiting];
    const sent = [];
    const person = trustWhenAsked(
      {
        request: (method, path, body) => {
          sent.push([method, path, body]);
          return Promise.resolve({
            status: 200,
            json: method === "GET" ? { snapshot: answers.shift() } : {},
          });
        },
      },
      "project-1",
    );
    await person.session.request("GET", "/run");
    await person.session.request("GET", "/run");
    expect(person.asked()).toBe(false);
    await person.session.request("GET", "/run");
    await person.session.request("GET", "/run");
    expect(person.asked()).toBe(true);
    const decision = ["POST", "/api/editor/verification/trust", { projectId: "project-1" }];
    const decisions = () => sent.filter(([method]) => method === "POST");
    expect(decisions()).toEqual([decision]);
    // A changed package.json makes Keiko ask again.
    answers.push({ state: "running" }, waiting, waiting);
    for (let read = 0; read < 3; read += 1) await person.session.request("GET", "/run");
    expect(decisions()).toEqual([decision, decision]);
    // It can also ask again before the lab reads the run in between.
    answers.push({ ...waiting, revision: 7 }, { ...waiting, revision: 7 });
    for (let read = 0; read < 2; read += 1) await person.session.request("GET", "/run");
    expect(decisions()).toEqual([decision, decision, decision]);
  });

  it("refuses a task whose project scripts ran unasked", () => {
    const task = (result, tools = "governed") => ({ tools, results: [result] });
    const ran = { proves: "failing-test", usable: true };
    expect(() => assertScriptsTrusted(task(ran), false)).toThrow("no person was asked");
    expect(() =>
      assertScriptsTrusted(task({ proves: "checks-alone", usable: true }), false),
    ).toThrow("no person was asked");
    assertScriptsTrusted(task(ran), true);
    assertScriptsTrusted(task({ ...ran, usable: false }), false);
    assertScriptsTrusted(task({ ...ran, via: "shell" }), false);
    assertScriptsTrusted(task(ran, "native"), false);
    assertScriptsTrusted(task({ proves: "read", usable: true }), false);
  });

  it("dispatches calibration from the existing workflow on the feature branch only", () => {
    const workflow = parse(
      readFileSync(".github/workflows/coding-workbench-customer-shape.yml", "utf8"),
    );
    const { jobs } = workflow;
    const { "calibrate-customer-environment": calibration, ...qualification } = jobs;
    expect(workflow.on.workflow_dispatch.inputs.calibrate_customer_environment).toMatchObject({
      type: "boolean",
      default: false,
    });
    expect(workflow.on.workflow_dispatch.inputs.customer_published_candidate).toMatchObject({
      type: "boolean",
      default: false,
    });
    expect(jobs["refuse-published-without-commit"].steps[0].run).toContain("exit 1");
    expect(calibration).toMatchObject({
      if: "github.event_name == 'workflow_dispatch' && github.ref_type == 'branch' && inputs.calibrate_customer_environment && inputs.customer_profile != 'update' && inputs.customer_profile != 'host-facts' && !startsWith(inputs.customer_profile, 'guard') && inputs.customer_profile != 'update-window' && inputs.customer_profile != 'published' && !startsWith(inputs.customer_profile, 'publish-') && inputs.customer_profile != 'artifact-gateway' && !startsWith(inputs.customer_profile, 'replaced-programs') && inputs.customer_profile != 'cold-starts' && inputs.customer_profile != 'large-project' && inputs.customer_profile != 'workbench-day' && inputs.customer_profile != 'little-memory' && inputs.customer_profile != 'process-numbers' && inputs.customer_profile != 'stop-timing' && !startsWith(inputs.customer_profile, 'cleanup') && inputs.customer_candidate == ''",
      uses: "./.github/workflows/customer-environment-release-gate.yml",
      with: { qualify_stage: false, profile: "${{ inputs.customer_profile }}" },
    });
    expect(workflow.on.workflow_dispatch.inputs.customer_profile).toMatchObject({
      type: "choice",
      options: [
        "all",
        "windows-and-linux",
        "macos",
        ...Object.keys(PROFILES),
        "update",
        "update-window",
        "published",
        "cleanup",
        "cleanup-busy",
        "cleanup-macos",
        "host-facts",
        "guard",
        "guard-script-rules",
        "artifact-gateway",
        "replaced-programs",
        "replaced-programs-more",
        "replaced-programs-refused",
        "replaced-programs-other",
        "replaced-programs-short",
        "replaced-programs-reported",
        "replaced-programs-breaks",
        "replaced-programs-held",
        "replaced-programs-local",
        "replaced-programs-surroundings",
        "replaced-programs-slow",
        "replaced-programs-stop",
        "replaced-programs-busy",
        "replaced-programs-starts",
        "replaced-programs-faults",
        "publish-repeated",
        "publish-busy-folder",
        "cold-starts",
        "large-project",
        "workbench-day",
        "little-memory",
        "process-numbers",
        "stop-timing",
      ],
      default: "all",
    });
    expect(
      Object.fromEntries(Object.entries(qualification).map(([id, job]) => [id, job.if])),
    ).toEqual({
      "published-install":
        "github.event_name == 'workflow_dispatch' && inputs.published_install && !inputs.qualify_npm_runtime && !inputs.calibrate_customer_environment",
      qualify:
        "${{ !inputs.qualify_npm_runtime && !inputs.npm_runtime_candidate && !inputs.calibrate_customer_environment }}",
      "repository-relay":
        "${{ !inputs.qualify_npm_runtime && !inputs.npm_runtime_candidate && !inputs.calibrate_customer_environment }}",
      "qualify-npm-runtime":
        "${{ (inputs.qualify_npm_runtime || inputs.npm_runtime_candidate) && !inputs.calibrate_customer_environment }}",
      "stage-customer-candidate":
        "github.event_name == 'workflow_dispatch' && github.ref_type == 'branch' && inputs.calibrate_customer_environment && inputs.customer_profile != 'update' && inputs.customer_profile != 'host-facts' && inputs.customer_profile != 'process-numbers' && inputs.customer_profile != 'stop-timing' && inputs.customer_candidate != ''",
      "customer-candidate":
        "${{ !startsWith(inputs.customer_profile, 'cleanup') && !startsWith(inputs.customer_profile, 'guard') && inputs.customer_profile != 'update-window' && inputs.customer_profile != 'published' && !startsWith(inputs.customer_profile, 'publish-') && inputs.customer_profile != 'artifact-gateway' && !startsWith(inputs.customer_profile, 'replaced-programs') && inputs.customer_profile != 'cold-starts' && inputs.customer_profile != 'large-project' && inputs.customer_profile != 'workbench-day' && inputs.customer_profile != 'little-memory' && inputs.customer_profile != 'process-numbers' && inputs.customer_profile != 'stop-timing' }}",
      "measure-cleanup":
        "${{ !cancelled() && github.event_name == 'workflow_dispatch' && github.ref_type == 'branch' && inputs.calibrate_customer_environment && (inputs.customer_profile == 'cleanup' || inputs.customer_profile == 'cleanup-busy') && (needs.stage-customer-candidate.result == 'success' || (needs.stage-customer-candidate.result == 'skipped' && inputs.customer_candidate == '')) }}",
      "measure-guard":
        "${{ !cancelled() && github.event_name == 'workflow_dispatch' && github.ref_type == 'branch' && inputs.calibrate_customer_environment && startsWith(inputs.customer_profile, 'guard') && (needs.stage-customer-candidate.result == 'success' || (needs.stage-customer-candidate.result == 'skipped' && inputs.customer_candidate == '')) }}",
      "measure-repeated-publish":
        "${{ !cancelled() && github.event_name == 'workflow_dispatch' && github.ref_type == 'branch' && inputs.calibrate_customer_environment && startsWith(inputs.customer_profile, 'publish-') && (needs.stage-customer-candidate.result == 'success' || (needs.stage-customer-candidate.result == 'skipped' && inputs.customer_candidate == '')) }}",
      "measure-replaced-programs":
        "${{ !cancelled() && github.event_name == 'workflow_dispatch' && github.ref_type == 'branch' && inputs.calibrate_customer_environment && startsWith(inputs.customer_profile, 'replaced-programs') && (needs.stage-customer-candidate.result == 'success' || (needs.stage-customer-candidate.result == 'skipped' && inputs.customer_candidate == '')) }}",
      "refuse-published-without-commit":
        "github.event_name == 'workflow_dispatch' && inputs.customer_published_candidate && inputs.customer_candidate == ''",
      "measure-cold-starts":
        "${{ !cancelled() && github.event_name == 'workflow_dispatch' && github.ref_type == 'branch' && inputs.calibrate_customer_environment && inputs.customer_profile == 'cold-starts' && (needs.stage-customer-candidate.result == 'success' || (needs.stage-customer-candidate.result == 'skipped' && inputs.customer_candidate == '')) }}",
      "measure-large-project":
        "${{ !cancelled() && github.event_name == 'workflow_dispatch' && github.ref_type == 'branch' && inputs.calibrate_customer_environment && inputs.customer_profile == 'large-project' && (needs.stage-customer-candidate.result == 'success' || (needs.stage-customer-candidate.result == 'skipped' && inputs.customer_candidate == '')) }}",
      "measure-workbench-day":
        "${{ !cancelled() && github.event_name == 'workflow_dispatch' && github.ref_type == 'branch' && inputs.calibrate_customer_environment && inputs.customer_profile == 'workbench-day' && (needs.stage-customer-candidate.result == 'success' || (needs.stage-customer-candidate.result == 'skipped' && inputs.customer_candidate == '')) }}",
      "measure-stop-timing":
        "github.event_name == 'workflow_dispatch' && github.ref_type == 'branch' && inputs.calibrate_customer_environment && inputs.customer_profile == 'stop-timing' && inputs.customer_candidate == ''",
      "measure-start-timing-mac":
        "github.event_name == 'workflow_dispatch' && github.ref_type == 'branch' && inputs.calibrate_customer_environment && inputs.customer_profile == 'stop-timing' && inputs.customer_candidate == ''",
      "measure-process-numbers":
        "github.event_name == 'workflow_dispatch' && github.ref_type == 'branch' && inputs.calibrate_customer_environment && inputs.customer_profile == 'process-numbers' && inputs.customer_candidate == ''",
      "measure-little-memory":
        "${{ !cancelled() && github.event_name == 'workflow_dispatch' && github.ref_type == 'branch' && inputs.calibrate_customer_environment && inputs.customer_profile == 'little-memory' && (needs.stage-customer-candidate.result == 'success' || (needs.stage-customer-candidate.result == 'skipped' && inputs.customer_candidate == '')) }}",
      "measure-artifact-gateway":
        "${{ !cancelled() && github.event_name == 'workflow_dispatch' && github.ref_type == 'branch' && inputs.calibrate_customer_environment && inputs.customer_profile == 'artifact-gateway' && (needs.stage-customer-candidate.result == 'success' || (needs.stage-customer-candidate.result == 'skipped' && inputs.customer_candidate == '')) }}",
      "measure-host-facts":
        "github.event_name == 'workflow_dispatch' && github.ref_type == 'branch' && inputs.calibrate_customer_environment && inputs.customer_profile == 'host-facts' && inputs.customer_candidate == ''",
      "measure-cleanup-macos":
        "${{ !cancelled() && github.event_name == 'workflow_dispatch' && github.ref_type == 'branch' && inputs.calibrate_customer_environment && inputs.customer_profile == 'cleanup-macos' && (needs.stage-customer-candidate.result == 'success' || (needs.stage-customer-candidate.result == 'skipped' && inputs.customer_candidate == '')) }}",
      "measure-update":
        "github.event_name == 'workflow_dispatch' && github.ref_type == 'branch' && inputs.calibrate_customer_environment && inputs.customer_profile == 'update'",
      "measure-published":
        "github.event_name == 'workflow_dispatch' && github.ref_type == 'branch' && inputs.calibrate_customer_environment && inputs.customer_profile == 'published'",
      "measure-published-mac":
        "github.event_name == 'workflow_dispatch' && github.ref_type == 'branch' && inputs.calibrate_customer_environment && inputs.customer_profile == 'published'",
      "measure-update-window":
        "${{ github.event_name == 'workflow_dispatch' && github.ref_type == 'branch' && inputs.calibrate_customer_environment && inputs.customer_profile == 'update-window' && needs.stage-customer-candidate.result == 'success' }}",
    });
    // Published releases reach their fallback only with an intercepted helper; a candidate must
    // pass with the blocked one.
    expect(qualification["measure-cleanup"].strategy.matrix).toEqual({
      helper: `\${{ fromJSON(inputs.customer_candidate == '' && '["allowed","intercepted"]' || '["allowed","blocked"]') }}`,
      case: `\${{ fromJSON(inputs.customer_profile == 'cleanup-busy' && '["stopped-under-load","killed-under-load"]' || '["finished","stopped","killed","lost-at-start"]') }}`,
    });
    expect(qualification["measure-cleanup-macos"].strategy.matrix).toEqual({
      case: ["finished", "stopped", "killed"],
    });
    // The update measures published releases only, so a candidate must not look measured by it.
    expect(qualification["measure-update"].steps[0]).toMatchObject({
      env: { CANDIDATE: "${{ inputs.customer_candidate }}" },
      run: 'test -z "$CANDIDATE"',
    });
    const measurement = qualification["measure-update"];
    expect(measurement.permissions).toEqual({ contents: "read" });
    const portable = parse(readFileSync(".github/workflows/portable-assets.yml", "utf8"));
    expect(portable.jobs["qualify-npm-runtime"].permissions).toEqual({
      actions: "read",
      contents: "read",
    });
    expect(calibration.permissions).toEqual({ actions: "read", contents: "read" });
  });

  it("packs a candidate commit as the tag build does, or takes its published bytes", () => {
    const { jobs } = parse(
      readFileSync(".github/workflows/coding-workbench-customer-shape.yml", "utf8"),
    );
    const portable = parse(readFileSync(".github/workflows/portable-assets.yml", "utf8"));
    const commands = (job) => job.steps.map(({ run }) => run).filter((run) => run !== undefined);
    const candidateRun = commands(jobs["stage-customer-candidate"]).join("\n");
    const packing = commands(portable.jobs["stage-npm-root"])
      .slice(1)
      .flatMap((run) => run.split("\n"))
      .filter((line) => /^(?:npm|node|sha256=)/u.test(line));
    expect(packing.length).toBeGreaterThan(3);
    for (const line of packing) expect(candidateRun).toContain(line);
    expect(jobs["stage-customer-candidate"].steps).toContainEqual(
      expect.objectContaining({
        id: "stage",
        env: {
          KEIKO_SMOKE_PACK_IGNORE_SCRIPTS: "1",
          CANDIDATE: "${{ inputs.customer_candidate }}",
          PUBLISHED: "${{ inputs.customer_published_candidate }}",
        },
      }),
    );
    // Published bytes are taken only for the commit that release was tagged on.
    expect(candidateRun).toContain('test "$(git rev-list -n 1 "v$release")" = "$CANDIDATE"');
    expect(candidateRun).toContain('if [ "$PUBLISHED" = true ]; then');
    // The summary says where the judged bytes came from.
    const gate = parse(
      readFileSync(".github/workflows/customer-environment-release-gate.yml", "utf8"),
    );
    expect(gate.jobs.required.steps.at(-2).env).toMatchObject({
      CUSTOMER_CANDIDATE_PUBLISHED: "${{ inputs.candidate_published }}",
    });
    const summary = readFileSync("scripts/testing/release-lab/customer-summary.mjs", "utf8");
    expect(summary).toMatch(
      /CUSTOMER_CANDIDATE_PUBLISHED === "true"\s+\? "Bytes published by npm for release commit"\s+: "Packed by this run from commit"/u,
    );
    expect(candidateRun).toContain('npm pack "@oscharko-dev/keiko@$release"');
    for (const name of ["Install dependencies", "Build and verify the governed package"]) {
      expect(jobs["stage-customer-candidate"].steps.find((step) => step.name === name).if).toBe(
        "${{ !inputs.customer_published_candidate }}",
      );
    }
    expect(jobs["customer-candidate"]).toMatchObject({
      name: summaryLane({ ...candidate, stagedSha256: HEX }).caller,
      needs: "stage-customer-candidate",
      uses: "./.github/workflows/customer-environment-release-gate.yml",
      with: {
        qualify_stage: true,
        candidate_commit: "${{ needs.stage-customer-candidate.outputs.commit }}",
        candidate_published: "${{ inputs.customer_published_candidate }}",
        staged_root_artifact_id: "${{ needs.stage-customer-candidate.outputs.artifact-id }}",
        staged_root_sha256: "${{ needs.stage-customer-candidate.outputs.sha256 }}",
        candidate_version: "${{ needs.stage-customer-candidate.outputs.version }}",
      },
    });
  });

  it("hands the archive's digest and commit to every case on its way through the jobs", () => {
    const text = (file) => readFileSync(file, "utf8");
    const lab = "scripts/testing/release-lab";
    const gate = parse(text(".github/workflows/customer-environment-release-gate.yml"));
    const shape = parse(text(".github/workflows/coding-workbench-customer-shape.yml"));
    expect(gate.jobs.exercise.env).toMatchObject({
      STAGED_SHA256: "${{ inputs.staged_root_sha256 }}",
      KEIKO_CUSTOMER_BUILD_COMMIT: "${{ inputs.candidate_commit || github.sha }}",
    });
    for (const job of ["measure-cleanup", "measure-cleanup-macos"]) {
      expect(shape.jobs[job].steps.map(({ env }) => env)).toContainEqual(
        expect.objectContaining({
          CANDIDATE_SHA256: "${{ needs.stage-customer-candidate.outputs.sha256 }}",
          KEIKO_CUSTOMER_BUILD_COMMIT: "${{ needs.stage-customer-candidate.outputs.commit }}",
        }),
      );
    }
    expect(text(`${lab}/run-as-macos-account.sh`)).toContain(
      'KEIKO_CUSTOMER_BUILD_COMMIT="${KEIKO_CUSTOMER_BUILD_COMMIT:-}"',
    );
    expect(text(`${lab}/customer-applocker.ps1`)).toContain(
      "BuildCommit = $env:KEIKO_CUSTOMER_BUILD_COMMIT",
    );
    expect(text(`${lab}/customer-applocker-worker.ps1`)).toContain(
      "$env:KEIKO_CUSTOMER_BUILD_COMMIT = $config.BuildCommit",
    );
    // Nothing else may choose a package: the archive check sits in the one shared installer.
    const installers = {
      "customer-environment.mjs": "installRequestedPackage(",
      "customer-cleanup.mjs": "installFrom(",
      "customer-large-project.mjs": "installFrom(",
      "windows-cold-start.mjs": "installFrom(",
    };
    for (const [script, installer] of Object.entries(installers)) {
      expect(text(`${lab}/${script}`)).toContain(installer);
      expect(text(`${lab}/${script}`)).not.toContain("prepareArtifact");
    }
  });

  it("requires the complete standard runner profile set without optional lane failures", () => {
    const { jobs, on } = parse(
      readFileSync(".github/workflows/customer-environment-release-gate.yml", "utf8"),
    );
    const { exercise, required } = jobs;
    expect(on.workflow_call.inputs.profile.default).toBe("all");
    const [, profiles] = /inputs\.profile == 'all' && '(\[[^']*\])' \|\|/u.exec(
      exercise.strategy.matrix.profile,
    );
    expect(JSON.parse(profiles)).toEqual(Object.keys(PROFILES));
    // The matrix and the summary must name the same profiles, or a group run reports a missing one.
    for (const group of ["windows-and-linux", "macos"]) {
      const [, part] = new RegExp(`inputs\\.profile == '${group}' && '(\\[[^']*\\])'`, "u").exec(
        exercise.strategy.matrix.profile,
      );
      expect(JSON.parse(part)).toEqual(selectedProfiles(group));
    }
    const [, runners] = /^\$\{\{ fromJSON\('(\{[^']*\})'\)\[matrix\.profile\] \}\}$/u.exec(
      exercise["runs-on"],
    );
    expect(Object.entries(JSON.parse(runners))).toEqual([
      ["windows-application-control", "windows-2025"],
      ["windows-daily-start", "windows-2025"],
      ["windows-publish", "windows-2025"],
      ["windows-ordinary-pc", "windows-2025"],
      ["macos-seatbelt", "macos-15-intel"],
      ["macos-daily-start", "macos-15-intel"],
      ["workbench-recovery", "macos-15-intel"],
      ["pod-turns", "ubuntu-24.04"],
      ["workbench-memory", "windows-2025"],
    ]);
    expect(JSON.stringify(jobs)).not.toContain("continue-on-error");
    const requireStage = exercise.steps.find(
      ({ name }) => name === "Require the stage identity on a release",
    );
    expect(requireStage.if).toBe(
      "inputs.qualify_stage || (startsWith(github.ref, 'refs/tags/') && !inputs.tag_controls)",
    );
    expect(requireStage.run).toContain(
      "throw 'The release must qualify its exact staged npm tarball'",
    );
    expect(required.needs).toBe("exercise");
    expect(required.steps[0].run).toBe('test "$PROFILE_JOBS" = success');
    const summary = required.steps.find(
      ({ name }) => name === "Verify the exact result set and report runner minutes",
    );
    expect(summary.run).toContain("customer-summary.mjs");
    expect(summary.env.CUSTOMER_PROFILE_SELECTION).toBe("${{ inputs.profile }}");
    expect(required.steps.at(-1)).toMatchObject({
      name: "Retain the tag-build approval of the staged npm root",
      if: "startsWith(github.ref, 'refs/tags/') && !inputs.tag_controls",
      with: {
        name: "customer-qualified-npm-root-${{ inputs.staged_root_artifact_id }}-${{ github.run_attempt }}",
      },
    });
    const checkout = exercise.steps.find(({ uses }) =>
      String(uses).startsWith("actions/checkout@"),
    );
    expect(checkout.with.ref).toBe("${{ github.sha }}");
  });
});
