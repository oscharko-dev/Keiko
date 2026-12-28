import { createHash } from "node:crypto";
import { fixtureManifest } from "../testing/windows-run-choice/fixture.mjs";
import { expect, it } from "vitest";
import { plan, reply } from "../testing/windows-run-choice/model.mjs";
import { classifyRules } from "../testing/windows-run-choice/conditions.mjs";
import { accountType, validateHost } from "../testing/windows-run-choice/host.mjs";
import { receipt, cases } from "../testing/windows-run-choice/proof.mjs";
import { verifyPrompts } from "../testing/windows-run-choice/run.mjs";

const desktop = {
  account: "filtered-admin",
  elevated: false,
  adminOptIn: false,
  machine: "Undefined",
  user: "Undefined",
  process: "Undefined",
  currentUser: "Undefined",
  localMachine: "Undefined",
  effective: "Restricted",
  shell: 5,
  policy: "off",
};
it("requires explicit consent for a filtered token and rejects elevation even with consent", () => {
  expect(() => validateHost(desktop, "Undefined")).toThrow();
  expect(() => validateHost({ ...desktop, adminOptIn: true }, "Undefined")).not.toThrow();
  expect(() =>
    validateHost({ ...desktop, adminOptIn: true, elevated: true }, "Undefined"),
  ).toThrow();
});
it("refuses a partial baseline and requires a real MachinePolicy for AllSigned", () => {
  const ordinary = { ...desktop, account: "standard" };
  expect(() => validateHost(ordinary, "Undefined")).not.toThrow();
  expect(() => validateHost({ ...ordinary, process: "Bypass" }, "Undefined")).toThrow();
  expect(() =>
    validateHost({ ...ordinary, localMachine: "AllSigned", effective: "AllSigned" }, "AllSigned"),
  ).toThrow();
  expect(() =>
    validateHost({ ...ordinary, machine: "AllSigned", effective: "AllSigned" }, "AllSigned"),
  ).not.toThrow();
});
it("gives npm the actual command before using the matching command file under company policy", () => {
  const commands = (policy) =>
    plan("repair", policy)
      .calls.map((call) => call.args.command)
      .filter(Boolean);
  expect(commands("Undefined")).toEqual(["npm test", "npm test"]);
  expect(commands("AllSigned")).toEqual(["npm test", "npm.cmd test", "npm.cmd test"]);
});
it("requires both the model instruction and the observed script refusal", () => {
  const current = plan("repair", "AllSigned");
  const index = current.calls.findIndex((call) => call.args.command === "npm test");
  const messages = [
    { role: "user", content: current.text },
    ...current.calls.slice(0, index + 1).map((call, i) => ({
      role: "tool",
      tool_call_id: "call-choice-" + i,
      content: call.marker ?? "ok",
    })),
  ];
  const body = { messages, tools: [{ function: { name: "shell" } }] };
  expect(() => reply(body, current)).toThrow();
  messages.at(-1).content = "npm.ps1 PSSecurityException";
  expect(() => reply(body, current)).toThrow();
  messages.unshift({ role: "system", content: "npm.cmd npx.cmd" });
  expect(reply(body, current).args.command).toBe("npm.cmd test");
});
it("rejects one corrupted reading per live case and never promotes missing observations", () => {
  const report = receipt();
  for (const [key, rule] of Object.entries(cases)) {
    expect(report.results[key].actual).toBe("not run");
    expect(rule.accept(rule.fault(rule.good))).toBe(false);
    report.check(key, rule.good);
  }
  expect(report.complete()).toBe(true);
});

it("never counts an unverified AppLocker case as enforced or clear", () => {
  for (const lane of ["helper", "ripgrep"]) {
    expect(() => classifyRules(lane, "unverified")).toThrow();
    expect(() => classifyRules(lane, "no-rules")).toThrow();
    expect(() => classifyRules(lane, "enforced")).not.toThrow();
  }
  expect(() => classifyRules("plain", "enforced")).toThrow();
  expect(() => classifyRules("upgrade", "unknown")).toThrow();
  expect(() => classifyRules("plain", "no-rules")).not.toThrow();
});

it("requires the Workbench shell to identify both the policy and the launched host", () => {
  const shell = plan("policy", "AllSigned", 7).calls[0];
  expect(shell.marker).toBe("WORKBENCH_7_AllSigned_RemoteSigned_AllSigned");
  const task = plan("policy");
  expect(task.calls[0].marker).toBe("WORKBENCH_5_Undefined_RemoteSigned_RemoteSigned");
  const body = {
    messages: [
      { role: "user", content: task.text },
      {
        role: "tool",
        tool_call_id: "call-choice-0",
        content: "WORKBENCH_5_Undefined_Bypass_Bypass",
      },
    ],
  };
  expect(() => reply(body, task)).toThrow("tool-result");
});

it("compares the effective authority on all three turns even if the request was approved", () => {
  const mode = { id: "governed-assist" };
  const row = receipt({ mode, windows: true, upgrade: false });
  expect(() => row.check("mode", [mode.id, "supervised-coding", mode.id])).toThrow("mode");
  expect(row.complete()).toBe(false);
  expect(row.results.policy.actual).toBe("not run");
});

it("recognizes the filtered group by SID independently of desktop language", () => {
  expect(accountType('"Benutzer","S-1-5-32-545"')).toBe("standard");
  expect(accountType('"S-1-5-32-545", "S-1-5-32-544","S-1-16-8192"')).toBe("filtered-admin");
  expect(() => accountType("S-1-5-32-544 S-1-16-12288")).toThrow("Users token");
});

it.each(["governed-assist", "autonomous-delivery"])(
  "rejects a repository trust grant unrelated to %s",
  async (id) => {
    const mode = { id };
    const guarded = receipt({ mode });
    const turns = ["repair", "interrupt", "again"].map((key) => ({
      id: key,
      prompts: 0,
      trustBefore: 0,
    }));
    verifyPrompts(turns, [], guarded.check, mode);
    expect(guarded.results.trust.actual).toBe("passed");
    expect(() =>
      verifyPrompts(
        turns,
        [{ op: "workspace-script-trust.granted" }],
        receipt({ mode }).check,
        mode,
      ),
    ).toThrow("trust");
  },
);

it("requires a single supervised project trust prompt with a matching first check", async () => {
  const mode = { id: "supervised-coding" };
  const report = receipt({ mode });
  const turns = ["repair", "interrupt", "again"].map((key, i) => ({
    id: key,
    prompts: Number(i === 0),
    trustBefore: Number(i === 0),
  }));
  const signals = [
    {
      op: "coding-runtime.run.operator-decision",
      runId: "repair",
      decision: "workspace-script-trust",
      state: "waiting",
    },
    {
      op: "workspace-script-trust.granted",
      manifestDigest: createHash("sha256").update(fixtureManifest).digest("hex"),
    },
  ];
  verifyPrompts(turns, signals, report.check, mode);
  expect(report.results.trust.actual).toBe("passed");
  expect(() =>
    verifyPrompts(turns, [...signals, signals[0]], receipt({ mode }).check, mode),
  ).toThrow("trust");
});
