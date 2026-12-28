import { spawnSync, execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename } from "node:path";
import { ripgrepRuntimeApproval } from "../../../packages/keiko-server/dist/coding-runtime/ripgrepRuntime.js";
import { createHash } from "node:crypto";

// The VM owner prepares the rule set. Merely failing to start a program cannot
// distinguish a broken executable from an application-control refusal.
export function classifyRules(lane, conditions) {
  if (lane === "plain" || lane === "upgrade") {
    if (conditions !== "no-rules") throw new Error("baseline rules");
    return;
  }
  if (!["helper", "ripgrep"].includes(lane) || conditions !== "enforced")
    throw new Error("enforcement unavailable");
}
function ps(command, variables = {}) {
  return execFileSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", "$ErrorActionPreference='Stop'; " + command],
    { encoding: "utf8", env: { ...process.env, ...variables } },
  ).trim();
}

function policyState() {
  const rules = ps("Get-AppLockerPolicy -Effective -Xml");
  if (!rules.includes("<AppLockerPolicy")) throw new Error("policy unavailable");
  if (!/<[^>]+Rule\s/iu.test(rules)) return "no-rules";
  if (
    /<RuleCollection[^>]*Type="Exe"[^>]*EnforcementMode="Enabled"|<RuleCollection[^>]*EnforcementMode="Enabled"[^>]*Type="Exe"/u.test(
      rules,
    ) &&
    ps("(Get-Service AppIDSvc).Status") === "Running"
  )
    return "enforced";
  return "unverified";
}

export function observeRules(lane, helperDigest) {
  const conditions = policyState();
  classifyRules(lane, conditions);
  if (conditions === "no-rules") return { conditions };
  return verifyDenial(lane === "helper", helperDigest, conditions);
}

function proveBlock(file) {
  const decision = ps(
    "$p=Get-AppLockerPolicy -Effective; ($p | Test-AppLockerPolicy -Path $env:CW38_FILE -User (whoami.exe)).PolicyDecision",
    { CW38_FILE: file },
  );
  if (!["Denied", "DeniedByDefault"].includes(decision)) throw new Error("rule did not deny");
  const probe = spawnSync(file, ["--version"], { stdio: "ignore" });
  if (!["EACCES", "EPERM", "UNKNOWN"].includes(probe.error?.code))
    throw new Error("execution refusal missing");
  return { decision, probe };
}

function verifyDenial(helper, helperDigest, conditions) {
  const supplied = helper ? process.env.KEIKO_TEST_HELPER : process.env.KEIKO_TEST_RG;
  if (!supplied || !existsSync(supplied)) throw new Error("missing probe");
  const file = realpathSync(supplied);
  const expected = helper ? "keiko-runtime-supervisor.exe" : "rg.exe";
  if (basename(file).toLowerCase() !== expected) throw new Error("unexpected executable");
  const sha256 = createHash("sha256").update(readFileSync(file)).digest("hex");
  const digest = helper ? helperDigest : ripgrepRuntimeApproval("win32-x64").binarySha256;
  if (sha256 !== digest) throw new Error("reviewed executable mismatch");
  const { decision, probe } = proveBlock(file);
  return {
    conditions,
    decision,
    program: expected,
    sha256,
    refusal: probe.error.code,
  };
}
