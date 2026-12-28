import { apiKeyHeaderValue } from "../../packages/keiko-model-gateway/dist/index.js";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { observeRules } from "../testing/windows-run-choice/conditions.mjs";
import { failureCause } from "../testing/windows-run-choice/entry.mjs";
import { fixtureManifest } from "../testing/windows-run-choice/fixture.mjs";
import { receipt } from "../testing/windows-run-choice/proof.mjs";
import { verifyPrompts } from "../testing/windows-run-choice/run.mjs";
import {
  CUSTOMER_SHAPE_API_KEY,
  startCustomerShapeLiteLlmTwin,
} from "../lib/customer-shape-litellm-twin.mjs";

const roots = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});
const digestOf = (text) => createHash("sha256").update(text).digest("hex");

function installation() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cw38-evidence-")));
  roots.push(root);
  mkdirSync(join(root, "runtime", "native"), { recursive: true });
  const helper = join(root, "runtime", "native", "keiko-runtime-supervisor.exe");
  const rg = join(root, "runtime", "native", "rg.exe");
  writeFileSync(helper, "helper bytes");
  writeFileSync(rg, "rg bytes");
  return {
    helper,
    rg,
    expected: {
      installed: root,
      helperDigest: digestOf("helper bytes"),
      ripgrepDigest: digestOf("rg bytes"),
    },
  };
}

// The lab machine: an enforced executable rule, and the events its own log holds.
function lab(blockedPaths) {
  const started = [];
  return {
    started,
    spawn: (file) => {
      started.push(file);
      return { error: { code: "EPERM" } };
    },
    ps: (command, variables = {}) => {
      if (command.includes("-Effective -Xml"))
        return '<AppLockerPolicy><RuleCollection Type="Exe" EnforcementMode="Enabled"><FilePathRule /></RuleCollection></AppLockerPolicy>';
      if (command.includes("AppIDSvc")) return "Running";
      if (command.includes("Test-AppLockerPolicy")) return "Denied";
      if (command.includes("Id=8004")) {
        expect(Date.parse(variables.CW38_SINCE)).not.toBeNaN();
        return JSON.stringify(blockedPaths);
      }
      throw new Error("unexpected command");
    },
  };
}

it.each([
  ["helper", "helper"],
  ["ripgrep", "rg"],
])("proves the %s block on the installed file and its own event", (lane, key) => {
  const target = installation();
  const machine = lab([target[key].toUpperCase()]);
  const observed = observeRules(lane, target.expected, machine);
  expect(machine.started).toEqual([target[key]]);
  expect(observed).toMatchObject({ conditions: "enforced", decision: "Denied", event: 8004 });
  expect(observed.installed).toEqual({
    helper: target.expected.helperDigest,
    ripgrep: target.expected.ripgrepDigest,
  });
  expect(JSON.stringify(observed)).not.toContain(target.expected.installed);
});

it("fails when the only block event names a copy elsewhere", () => {
  const target = installation();
  const machine = lab(["C:\\lab\\probes\\rg.exe"]);
  expect(() => observeRules("ripgrep", target.expected, machine)).toThrow("block event missing");
});

it("fails when an installed file is not the reviewed one", () => {
  const target = installation();
  writeFileSync(target.rg, "other bytes");
  expect(() => observeRules("helper", target.expected, lab([target.helper]))).toThrow(
    "installed executable mismatch",
  );
});

it("keeps a closed failure cause and no foreign text", () => {
  expect(failureCause(new Error("company-policy"))).toBe("company-policy");
  expect(failureCause(Object.assign(new Error("open C:\\Users\\a"), { code: "ENOENT" }))).toBe(
    "ENOENT",
  );
  expect(failureCause(Object.assign(new Error("Command failed: x"), { status: 3 }))).toBe("exit-3");
  expect(failureCause(new Error("C:\\Users\\someone\\secret"))).toBe("unclassified");
});

it("accepts a trust grant only for the manifest of the fixture", () => {
  const mode = { id: "supervised-coding" };
  const turns = ["repair", "interrupt", "again"].map((id, i) => ({
    id,
    prompts: Number(i === 0),
    trustBefore: Number(i === 0),
  }));
  const wait = {
    op: "coding-runtime.run.operator-decision",
    runId: "repair",
    decision: "workspace-script-trust",
    state: "waiting",
  };
  const grant = (manifestDigest) => ({ op: "workspace-script-trust.granted", manifestDigest });
  const good = receipt({ mode });
  verifyPrompts(turns, [wait, grant(digestOf(fixtureManifest))], good.check, mode);
  expect(good.results.trust.actual).toBe("passed");
  expect(() =>
    verifyPrompts(turns, [wait, grant(digestOf("{}"))], receipt({ mode }).check, mode),
  ).toThrow("trust");
});

it("records a scripted tool call delivered without streaming", async () => {
  const twin = await startCustomerShapeLiteLlmTwin({
    nextTool: () => ({ name: "read", arguments: "{}" }),
  });
  try {
    await globalThis.fetch(`${twin.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-litellm-key": apiKeyHeaderValue("x-litellm-key", CUSTOMER_SHAPE_API_KEY),
      },
      body: JSON.stringify({ model: "m", messages: [] }),
    });
    expect(twin.requests.at(-1)).toMatchObject({ stream: false, deliveredToolCall: true });
  } finally {
    await twin.close();
  }
});

it("reads AppLocker's variables in an event path", () => {
  const target = installation();
  const drive = dirname(target.expected.installed);
  const reported = target.rg.replace(drive, "%OSDRIVE%");
  expect(reported).toContain("%OSDRIVE%");
  const machine = { ...lab([reported]), env: { SystemDrive: drive } };
  expect(observeRules("ripgrep", target.expected, machine)).toMatchObject({ event: 8004 });
});

it("names a log it cannot read instead of a missing event", () => {
  const target = installation();
  expect(() => observeRules("ripgrep", target.expected, lab("unreadable"))).toThrow(
    "block log unreadable",
  );
});
