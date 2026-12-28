import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

import {
  DISPOSABLE_ACCOUNT_VARIABLE,
  EXPECTED_WORKSPACE_SINCE,
  FORMS,
  FormsRefusal,
  MARKED_OUTCOMES,
  NODE_FOLDER,
  NODE_USER_INSTALL_LINES,
  accountFacts,
  assertDisposableHome,
  browserDownloadMark,
  buildFormsEvidence,
  desktopSession,
  gatekeeperState,
  markedEntryCount,
  markedOutcome,
  nodeUserInstallScript,
  parseFormsArgs,
  standaloneAssetUrls,
  startStatesRepository,
} from "../testing/qualify-macos-standard-account-forms.mjs";
import { startRun } from "../testing/coding-workbench-lab/wb-run.mjs";

// #4520: the three macOS delivery forms, installed and started as a standard account. These pins
// keep the qualification a proof that can fail: it certifies only a standard account without sudo,
// every form and the download-mark record, and the guide prints the Node.js commands it runs.
const root = resolve(import.meta.dirname, "..", "..");
const read = (path) => readFileSync(resolve(root, path), "utf8");

const STANDARD = { groups: ["staff", "everyone"], administrator: false, sudo: "refused" };
const ADMINISTRATOR = { groups: ["staff", "admin"], administrator: true, sudo: "refused" };
const OPTIONS = {
  version: "1.5.6",
  nodeVersion: "26.13.1",
  expectMarked: "record",
  account: "standard",
};

function passedForms() {
  const checks = [{ name: "coding-run-succeeded", result: "pass", durationMs: 1 }];
  return FORMS.map((form) => ({ form, passed: true, checks }));
}

const MARKED = {
  gatekeeper: "enabled",
  desktopSession: true,
  markedEntryCount: 12,
  startExit: 1,
  outcome: "start-refused",
};

function fakeRun(outputs) {
  return (command, args) => outputs[`${command} ${args.join(" ")}`] ?? { status: 1, stdout: "" };
}

describe("the start request speaks the protocol of the version under proof", () => {
  it("states the repository from the first version that requires it", () => {
    expect(EXPECTED_WORKSPACE_SINCE).toBe("1.5.11");
    expect(startStatesRepository("1.5.11")).toBe(true);
    expect(startStatesRepository("1.5.12")).toBe(true);
    expect(startStatesRepository("1.6.0")).toBe(true);
    expect(startStatesRepository("2.0.0")).toBe(true);
  });

  it("leaves the field out for a published release that refuses it", () => {
    expect(startStatesRepository("1.5.10")).toBe(false);
    expect(startStatesRepository("1.4.9")).toBe(false);
    expect(startStatesRepository("0.9.99")).toBe(false);
  });

  const recordingSession = () => {
    const bodies = [];
    return {
      bodies,
      request: (_method, _path, body) => {
        bodies.push(body);
        return Promise.resolve({ status: 201, json: { runId: "run-1" }, correlationId: "c" });
      },
    };
  };
  const task = { text: "t", mode: { id: "governed-assist", label: "Ask" }, model: "m" };

  it("states the repository by default and refuses a current start without one", async () => {
    const session = recordingSession();
    await startRun(session, { ...task, repository: "/repo" });
    expect(session.bodies[0].expectedWorkspace).toEqual({ root: "/repo" });
    await expect(startRun(session, task)).rejects.toThrow("must state its repository");
  });

  it("sends no repository field to an older release", async () => {
    const session = recordingSession();
    await startRun(session, { ...task, repository: "/repo", statesRepository: false });
    expect(Object.keys(session.bodies[0])).not.toContain("expectedWorkspace");
  });
});

describe("parseFormsArgs", () => {
  it("takes the version and the evidence folder and defaults the rest", () => {
    expect(parseFormsArgs(["--version", "1.5.6", "--out-dir", "out"], "26.13.1")).toEqual({
      version: "1.5.6",
      outDir: "out",
      nodeVersion: "26.13.1",
      expectMarked: "record",
      account: "standard",
      repository: "oscharko-dev/Keiko",
      forms: [...FORMS],
    });
  });

  it("leaves out one deferred form", () => {
    const argv = ["--version", "1.5.6", "--out-dir", "out", "--defer-form", "npm-folder"];
    expect(parseFormsArgs(argv, "26.13.1").forms).toEqual(["npm", "standalone"]);
  });

  it("refuses a malformed or missing value", () => {
    const refused = [
      ["--out-dir", "out"],
      ["--version", "1.5", "--out-dir", "out"],
      ["--version", "1.5.6"],
      ["--version", "1.5.6", "--out-dir", "out", "--node-version", "26"],
      ["--version", "1.5.6", "--out-dir", "out", "--expect-marked", "maybe"],
      ["--version", "1.5.6", "--out-dir", "out", "--account", "admin"],
      ["--version", "1.5.6", "--out-dir", "out", "--unknown", "x"],
      ["--version", "1.5.6", "--out-dir", "out", "--defer-form", "keiko-app"],
    ];
    for (const argv of refused) expect(() => parseFormsArgs(argv, "26.13.1")).toThrow(FormsRefusal);
  });

  it("accepts every marked outcome as an expectation", () => {
    for (const outcome of MARKED_OUTCOMES) {
      const argv = ["--version", "1.5.6", "--out-dir", "o", "--expect-marked", outcome];
      expect(parseFormsArgs(argv, "26.13.1").expectMarked).toBe(outcome);
    }
  });
});

describe("the Node.js a person unpacks in their own folder", () => {
  it("runs the documented lines with this run's versions and architecture", () => {
    const script = nodeUserInstallScript({
      nodeVersion: "26.14.0",
      nodeArch: "x64",
      keikoVersion: "1.5.6",
    }).split("\n");
    expect(script).toHaveLength(NODE_USER_INSTALL_LINES.length);
    expect(script).toContain("NODE_VERSION=26.14.0");
    expect(script).toContain("NODE_ARCH=x64");
    expect(script).toContain("  npm install -g @oscharko-dev/keiko@1.5.6");
    expect(script.filter((line) => !NODE_USER_INSTALL_LINES.includes(line))).toHaveLength(3);
  });

  it("installs below the home folder and never asks for sudo", () => {
    expect(NODE_USER_INSTALL_LINES.join("\n")).not.toMatch(/\bsudo\b/u);
    expect(NODE_USER_INSTALL_LINES).toContain(`  mkdir -p "$HOME/${NODE_FOLDER}" &&`);
  });

  it("unpacks and runs nothing when the checksum does not match", () => {
    const check = NODE_USER_INSTALL_LINES.findIndex((line) => line.includes("shasum -a 256 -c -"));
    const unpack = NODE_USER_INSTALL_LINES.findIndex((line) => line.includes("tar -xzf"));
    expect(check).toBeGreaterThan(-1);
    expect(check).toBeLessThan(unpack);
    const list = NODE_USER_INSTALL_LINES.slice(check);
    for (const line of list.slice(0, -1)) expect(line.endsWith(" &&")).toBe(true);
    for (const line of list.slice(1)) expect(line.startsWith("  ")).toBe(true);
  });

  it("is printed in docs/install-with-npm.md exactly as the qualification runs it", () => {
    const block = `\`\`\`bash\n${NODE_USER_INSTALL_LINES.join("\n")}\n\`\`\``;
    expect(read("docs/install-with-npm.md")).toContain(block);
  });
});

describe("accountFacts", () => {
  it("names a standard account that may not use sudo", () => {
    const run = fakeRun({
      "id -Gn": { status: 0, stdout: "staff everyone localaccounts\n" },
      "sudo -n true": { status: 1, stdout: "" },
    });
    expect(accountFacts(run)).toEqual({
      groups: ["staff", "everyone", "localaccounts"],
      administrator: false,
      sudo: "refused",
    });
  });

  it("names an administrator and an account that may use sudo", () => {
    const run = fakeRun({
      "id -Gn": { status: 0, stdout: "staff admin\n" },
      "sudo -n true": { status: 0, stdout: "" },
    });
    expect(accountFacts(run)).toMatchObject({ administrator: true, sudo: "available" });
  });

  it("refuses an account whose groups or sudo answer could not be read", () => {
    const refused = [
      { "id -Gn": { status: 1, stdout: "" }, "sudo -n true": { status: 1, stdout: "" } },
      { "id -Gn": { status: 0, stdout: "\n" }, "sudo -n true": { status: 1, stdout: "" } },
      {
        "id -Gn": { status: null, stdout: "", error: new Error("ENOENT") },
        "sudo -n true": { status: 1, stdout: "" },
      },
      {
        "id -Gn": { status: 0, stdout: "staff\n" },
        "sudo -n true": { status: null, stdout: "", error: new Error("ETIMEDOUT") },
      },
      { "id -Gn": { status: 0, stdout: "staff\n" }, "sudo -n true": { status: null, stdout: "" } },
    ];
    for (const outputs of refused)
      expect(() => accountFacts(fakeRun(outputs))).toThrow(FormsRefusal);
  });
});

describe("download mark", () => {
  it("counts the marked entries find lists", () => {
    const run = () => ({ status: 0, stdout: "/a\n/a/b\n\n" });
    expect(markedEntryCount("/a", run)).toBe(2);
    expect(markedEntryCount("/a", () => ({ status: 0, stdout: "" }))).toBe(0);
    expect(() => markedEntryCount("/a", () => ({ status: 1, stdout: "" }))).toThrow(FormsRefusal);
  });

  it("writes the shape of a browser's mark", () => {
    expect(browserDownloadMark(0x65_00_00_00 * 1000, "ID")).toBe("0083;65000000;Safari;ID");
    expect(browserDownloadMark()).toMatch(/^0083;[0-9a-f]+;Safari;[0-9A-F-]{36}$/u);
  });

  it("names the outcome from what the start and the run showed", () => {
    expect(markedOutcome({ healthy: false, codingRun: "not-run" })).toBe("start-refused");
    expect(markedOutcome({ healthy: true, codingRun: "failed" })).toBe("started-coding-run-failed");
    expect(markedOutcome({ healthy: true, codingRun: "succeeded" })).toBe(
      "started-coding-run-succeeded",
    );
  });
});

describe("buildFormsEvidence", () => {
  const runner = { os: "darwin", arch: "arm64", osRelease: "25.0.0" };

  it("certifies a standard account whose three forms passed and whose mark was recorded", () => {
    const evidence = buildFormsEvidence({
      options: OPTIONS,
      account: STANDARD,
      forms: passedForms(),
      marked: MARKED,
      runner,
    });
    expect(evidence).toMatchObject({ passed: true, certifies: true, version: "1.5.6" });
  });

  it("passes a run that deferred a form, names it and certifies nothing", () => {
    const options = { ...OPTIONS, forms: ["npm", "standalone"] };
    const forms = passedForms().filter((entry) => entry.form !== "npm-folder");
    const evidence = buildFormsEvidence({
      options,
      account: STANDARD,
      forms,
      marked: MARKED,
      runner,
    });
    expect(evidence).toMatchObject({
      passed: true,
      certifies: false,
      formsDeferred: ["npm-folder"],
    });
    // A form that ran and failed still fails the run, deferral or not.
    const failed = forms.map((entry) => ({ ...entry, passed: entry.form !== "npm" }));
    expect(
      buildFormsEvidence({ options, account: STANDARD, forms: failed, marked: MARKED, runner }),
    ).toMatchObject({ passed: false, certifies: false });
  });

  it("never certifies a rehearsal under --account any, even of a standard account", () => {
    const evidence = buildFormsEvidence({
      options: { ...OPTIONS, account: "any" },
      account: STANDARD,
      forms: passedForms(),
      marked: MARKED,
      runner,
    });
    expect(evidence).toMatchObject({ passed: true, certifies: false, accountMode: "any" });
  });

  it("never certifies an administrator or an account that may use sudo", () => {
    for (const account of [ADMINISTRATOR, { ...STANDARD, sudo: "available" }]) {
      const evidence = buildFormsEvidence({
        options: OPTIONS,
        account,
        forms: passedForms(),
        marked: MARKED,
        runner,
      });
      expect(evidence).toMatchObject({ passed: true, certifies: false });
    }
  });

  it("fails when a form failed, is missing, or the mark was not recorded", () => {
    const failed = passedForms().map((entry) =>
      entry.form === "standalone" ? { ...entry, passed: false } : entry,
    );
    const noCodingRun = passedForms().map((entry) =>
      entry.form === "npm" ? { ...entry, checks: [] } : entry,
    );
    const cases = [
      { forms: failed, marked: MARKED },
      { forms: passedForms().slice(0, 2), marked: MARKED },
      { forms: noCodingRun, marked: MARKED },
      { forms: passedForms(), marked: undefined },
      { forms: passedForms(), marked: { ...MARKED, markedEntryCount: 0 } },
    ];
    for (const { forms, marked } of cases) {
      const evidence = buildFormsEvidence({
        options: OPTIONS,
        account: STANDARD,
        forms,
        marked,
        runner,
      });
      expect(evidence).toMatchObject({ passed: false, certifies: false });
    }
  });

  it("fails when the recorded outcome differs from the expected one", () => {
    const options = { ...OPTIONS, expectMarked: "started-coding-run-succeeded" };
    const evidence = buildFormsEvidence({
      options,
      account: STANDARD,
      forms: passedForms(),
      marked: MARKED,
      runner,
    });
    expect(evidence.passed).toBe(false);
  });

  it("holds a pinned outcome only in the account's desktop session", () => {
    const options = { ...OPTIONS, expectMarked: MARKED.outcome };
    const evidence = (marked) =>
      buildFormsEvidence({ options, account: STANDARD, forms: passedForms(), marked, runner });
    expect(evidence(MARKED).passed).toBe(true);
    expect(evidence({ ...MARKED, desktopSession: false }).passed).toBe(false);
    // Recording observes whatever the start showed, also without a desktop session.
    const recorded = buildFormsEvidence({
      options: OPTIONS,
      account: STANDARD,
      forms: passedForms(),
      marked: { ...MARKED, desktopSession: false, outcome: "started-coding-run-succeeded" },
      runner,
    });
    expect(recorded.passed).toBe(true);
  });
});

describe("gatekeeperState", () => {
  const answer =
    (stdout, status = 0) =>
    () => ({ stdout, stderr: "", status });

  it("reads whether Gatekeeper assesses programs", () => {
    expect(gatekeeperState(answer("assessments enabled\n"))).toBe("enabled");
    expect(gatekeeperState(answer("assessments disabled\n", 1))).toBe("disabled");
  });

  it("names anything else unknown, never enabled", () => {
    expect(gatekeeperState(answer(""))).toBe("unknown");
    expect(gatekeeperState(() => ({ error: new Error("ENOENT") }))).toBe("unknown");
  });
});

describe("desktopSession", () => {
  const owner =
    (stdout, status = 0) =>
    () => ({ stdout, stderr: "", status });

  it("is the account's own only where it owns the console", () => {
    expect(desktopSession("keikoqa", owner("keikoqa\n"))).toBe(true);
    expect(desktopSession("keikoqa", owner("runner\n"))).toBe(false);
    expect(desktopSession("keikoqa", owner("keikoqa\n", 1))).toBe(false);
    expect(desktopSession("keikoqa", () => ({ error: new Error("ENOENT") }))).toBe(false);
  });
});

describe("assertDisposableHome", () => {
  it("runs as a standard account only in the CI job that created it", () => {
    const standard = { account: "standard" };
    const job = { CI: "true", [DISPOSABLE_ACCOUNT_VARIABLE]: "1" };
    expect(() => assertDisposableHome(standard, "/Users/q", job, "/Users/q")).not.toThrow();
    for (const env of [{}, { CI: "true" }, { [DISPOSABLE_ACCOUNT_VARIABLE]: "1" }]) {
      expect(() => assertDisposableHome(standard, "/Users/q", env, "/Users/q")).toThrow(
        FormsRefusal,
      );
    }
  });

  it("rehearses only in a home of its own, never the account's real home", () => {
    const any = { account: "any" };
    expect(() => assertDisposableHome(any, "/lab/home", {}, "/Users/me")).not.toThrow();
    expect(() => assertDisposableHome(any, "/Users/me/", {}, "/Users/me")).toThrow(FormsRefusal);
  });

  it("refuses a rehearsal home that is a link to the real home", () => {
    const root = mkdtempSync(join(tmpdir(), "forms-home-"));
    try {
      const real = join(root, "real");
      const separate = join(root, "separate");
      mkdirSync(real);
      mkdirSync(separate);
      symlinkSync(real, join(root, "link"));
      const any = { account: "any" };
      expect(() => assertDisposableHome(any, join(root, "link"), {}, real)).toThrow(FormsRefusal);
      expect(() => assertDisposableHome(any, separate, {}, real)).not.toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("release assets", () => {
  it("reads the standalone archive and its checksum from the public release", () => {
    expect(
      standaloneAssetUrls({ repository: "o/r", version: "1.5.6", target: "macos-arm64" }),
    ).toEqual({
      archive: "https://github.com/o/r/releases/download/v1.5.6/keiko-macos-arm64.standalone.zip",
      checksum:
        "https://github.com/o/r/releases/download/v1.5.6/keiko-macos-arm64.standalone.zip.sha256",
    });
  });
});

describe("the standard-account job (#4520)", () => {
  const workflow = parse(read(".github/workflows/npm-folder-qualify.yml"));
  const job = workflow.jobs["standard-account-forms"];
  const step = (name) => job.steps.find((entry) => entry.name === name);

  it("qualifies the resolved published version on Apple silicon", () => {
    expect(job.needs).toBe("resolve");
    expect(job.if).toBe("needs.resolve.outputs.publishable == 'true'");
    expect(job["runs-on"]).toBe("macos-26");
  });

  it("installs and starts the forms as the standard account and checks its footprint as root", () => {
    const names = job.steps.map((entry) => entry.name);
    const created = names.indexOf("Create the standard account the forms are installed as");
    const marked = names.indexOf("Mark the moment before the standard account acts");
    const forms = names.indexOf("Install and start the forms as the standard account");
    const footprint = names.indexOf(
      "Check that nothing outside the account's own folders was created or changed",
    );
    expect(created).toBeGreaterThan(-1);
    expect([created, marked, forms, footprint]).toEqual(
      [...[created, marked, forms, footprint]].sort((a, b) => a - b),
    );
    expect(job.steps[created].uses).toBe("./.github/actions/macos-standard-account");
    const run = step("Install and start the forms as the standard account").run;
    expect(run).toContain("sudo -u keikoqa -H /usr/bin/env -i");
    expect(run).toContain("CI=true");
    expect(run).toContain(`${DISPOSABLE_ACCOUNT_VARIABLE}=1`);
    expect(run).toContain("node scripts/testing/qualify-macos-standard-account-forms.mjs");
    expect(run).not.toContain("--account any");
    // Every start now qualifies all three published forms.
    expect(
      step("Install and start the forms as the standard account").env.KEIKO_QUALIFY_DEFER,
    ).toBe("");
    expect(run).toContain('${KEIKO_QUALIFY_DEFER:+--defer-form "$KEIKO_QUALIFY_DEFER"}');
    expect(run).not.toMatch(/--defer-form npm-folder/u);
    const check = step(
      "Check that nothing outside the account's own folders was created or changed",
    );
    expect(check.if).toBe("${{ !cancelled() }}");
    expect(check.run).toContain(
      'sudo "$(command -v node)" scripts/testing/standard-account-footprint.mjs',
    );
    expect(check.run).toContain("--account keikoqa");
  });

  // Only the manual publisher invokes this workflow for publication.
  it("is called for publication only from a manual dispatch", () => {
    const publish = parse(read(".github/workflows/npm-folder-publish.yml"));
    expect(Object.keys(publish.on)).toEqual(["workflow_dispatch"]);
    const callers = Object.values(publish.jobs).filter((entry) =>
      String(entry.uses ?? "").endsWith("npm-folder-qualify.yml"),
    );
    expect(callers).toHaveLength(1);
  });

  it("binds every nightly or requested qualification to the triggering commit", () => {
    expect(job.steps[0].with.ref).toBe("${{ github.sha }}");
    expect(job.steps[0].with["persist-credentials"]).toBe(false);
    const exact = step("Verify checked-out commit");
    expect(exact.if).toBeUndefined();
    expect(exact.run).toBe('test "$(git rev-parse HEAD)" = "$GITHUB_SHA"');
    expect(job.steps.indexOf(exact)).toBe(1);
    expect(job.steps.filter((entry) => entry.if?.includes("pull_request"))).toEqual([]);
  });

  it("keeps its evidence apart from the npm folder ZIPs the publication collects", () => {
    const upload = step("Upload the evidence");
    expect(upload.with.name).toBe("macos-delivery-forms-standard-account");
    expect(upload.with.name.startsWith("npm-folder-")).toBe(false);
  });

  it("measures every changed form nightly on dev, on request and before publication", () => {
    expect(Object.keys(workflow.on).sort()).toEqual(
      ["schedule", "workflow_dispatch", "workflow_call"].sort(),
    );
    expect(workflow.on.schedule).toEqual([{ cron: "47 14 * * *" }]);
    expect(workflow.jobs["standard-account-forms"]["runs-on"]).toBe("macos-26");
    expect(workflow.jobs["standard-account-forms"].if).toBe(
      "needs.resolve.outputs.publishable == 'true'",
    );
    expect(workflow.jobs.qualify.strategy.matrix.include.map((row) => row.target)).toContain(
      "macos-arm64",
    );
  });
});
